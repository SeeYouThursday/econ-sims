import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Proves the trade gate in placeTrade actually holds under concurrency.
 *
 * This CANNOT be tested with tests/_helpers/normalized-neon-mock.ts: that mock
 * is a hand-rolled SQL string matcher with no MVCC, no snapshots and no row
 * locks, so it will happily "pass" a broken gate. Only a real Postgres can
 * show whether the SELECT ... FOR UPDATE plus second-statement snapshot in
 * placeTrade serializes two simultaneous trades for the same student.
 *
 * Skipped unless LEDGER_CONCURRENCY_TEST_DATABASE_URL is set, so it never
 * touches a database by accident. Point it at a throwaway database — a Neon
 * dev branch or a local Postgres — NOT at anything you care about: the test
 * creates and drops its own classroom, and the app's lazy DDL will create the
 * stock-game tables if they are absent.
 *
 *   LEDGER_CONCURRENCY_TEST_DATABASE_URL="postgres://..." npx vitest run tests/ledger-concurrency.integration.test.ts
 */
const TEST_DATABASE_URL = process.env.LEDGER_CONCURRENCY_TEST_DATABASE_URL;

// Unique per run so repeat runs and parallel runs never collide.
const CLASSROOM = `CC${Date.now().toString(36).toUpperCase().slice(-6)}`;
const TEACHER_ID = 'teacher_concurrency_test';
const STUDENT = 'racer_01';
const STUDENT_PASSCODE = 'pass1234';

// 1_000_000 cents = $10,000 default starting cash. A 60-share order at $100.00
// costs 600_000: exactly one fits, any two together do not.
const STARTING_CASH = 1_000_000;
const SHARES = 60;
const PRICE = 10_000;
const COST = SHARES * PRICE;
const CONCURRENT_ORDERS = 5;

describe.skipIf(!TEST_DATABASE_URL)('ledger concurrency (real Postgres)', () => {
  let store: typeof import('../lib/stockGameStore');
  let token: string;

  beforeAll(async () => {
    vi.stubEnv('DATABASE_URL', TEST_DATABASE_URL!);
    vi.stubEnv('STOCK_GAME_PASSCODE_ENCRYPTION_KEY', 'concurrency-test-key');
    // Drop any Neon client cached from an earlier module graph so it picks up
    // the URL stubbed above.
    delete (globalThis as Record<string, unknown>).__econSimsNeonSql;
    vi.resetModules();

    store = await import('../lib/stockGameStore');

    await store.ensureTeacherClassroom({
      classroomCode: CLASSROOM,
      teacherUserId: TEACHER_ID,
      startingCash: STARTING_CASH,
    });
    await store.createStudent({
      classroomCode: CLASSROOM,
      teacherUserId: TEACHER_ID,
      username: STUDENT,
      studentPasscode: STUDENT_PASSCODE,
    });

    const session = await store.loginStudent({
      classroomCode: CLASSROOM,
      username: STUDENT,
      studentPasscode: STUDENT_PASSCODE,
    });
    token = session.token;
  }, 120_000);

  afterAll(async () => {
    if (!store) return;
    // Classroom delete cascades to students, sessions, trades, market_prices.
    const { getNeonSql } = await import('../lib/neon');
    try {
      await getNeonSql()`DELETE FROM classrooms WHERE code = ${CLASSROOM}`;
    } catch {
      // Leave cleanup failures alone; this is a throwaway database.
    }
  }, 120_000);

  it(
    'lets only one of several simultaneous buys through when just one is affordable',
    async () => {
      const order = {
        token,
        symbol: 'AAPL',
        side: 'buy' as const,
        shares: SHARES,
        price: PRICE,
      };

      // Fire more than two: if the requests happened to serialize by luck, a
      // broken (unlocked) gate would still look correct with just two. With
      // CONCURRENT_ORDERS in flight, accidental serialization is unlikely to
      // mask a missing lock.
      const results = await Promise.allSettled(
        Array.from({ length: CONCURRENT_ORDERS }, () =>
          store.placeTrade({ ...order }),
        ),
      );

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');

      // The whole point: every trade after the first must be refused, not
      // silently allowed to overdraw the account.
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(CONCURRENT_ORDERS - 1);
      for (const failure of rejected) {
        expect(String((failure as PromiseRejectedResult).reason)).toContain(
          'Insufficient cash',
        );
      }

      // Guards against the whole test silently proving nothing: without a real
      // DATABASE_URL the store falls back to in-memory mode, where the gate is
      // trivially safe and no Postgres locking is exercised at all.
      expect(
        (fulfilled[0] as PromiseFulfilledResult<{ storage: string }>).value
          .storage,
      ).toBe('neon');

      // Exactly one ledger row, and the derived balance reflects one trade.
      const portfolio = await store.getPortfolio(token);
      expect(portfolio.cash).toBe(STARTING_CASH - COST);
      expect(portfolio.positions.AAPL).toBe(SHARES);

      const history = await store.listStudentTrades(token, 100);
      expect(history.trades).toHaveLength(1);
    },
    120_000,
  );

  it(
    'derives cash from the student’s own endowment, not the classroom’s current setting',
    async () => {
      // The mock-based test for this asserts against a JS mirror of the
      // balance SQL. This one runs the real query, so it is what actually
      // proves the SQL reads students.starting_cash rather than
      // classrooms.starting_cash.
      await store.createStudent({
        classroomCode: CLASSROOM,
        teacherUserId: TEACHER_ID,
        username: 'endowed_01',
        studentPasscode: STUDENT_PASSCODE,
      });
      const { token: ownToken } = await store.loginStudent({
        classroomCode: CLASSROOM,
        username: 'endowed_01',
        studentPasscode: STUDENT_PASSCODE,
      });

      await store.placeTrade({
        token: ownToken,
        symbol: 'MSFT',
        side: 'buy',
        shares: 10,
        price: PRICE,
      });
      const before = await store.getPortfolio(ownToken);
      expect(before.cash).toBe(STARTING_CASH - 10 * PRICE);

      // Halve the classroom's starting cash after the student has traded.
      await store.ensureTeacherClassroom({
        classroomCode: CLASSROOM,
        teacherUserId: TEACHER_ID,
        startingCash: STARTING_CASH / 2,
      });

      const after = await store.getPortfolio(ownToken);
      expect(after.cash).toBe(STARTING_CASH - 10 * PRICE);
      expect(after.pnlValue).toBe(after.totalValue - STARTING_CASH);

      // The teacher roster and leaderboard derive balances with their own
      // separate aggregates; all three must agree on this student's cash.
      const roster = await store.listStudentsForClassroom({
        classroomCode: CLASSROOM,
        teacherUserId: TEACHER_ID,
      });
      expect(
        roster.students.find((s) => s.username === 'endowed_01')?.cash,
      ).toBe(after.cash);

      const leaderboard = await store.getLeaderboard(CLASSROOM);
      expect(
        leaderboard.entries.find((e) => e.username === 'endowed_01')?.cash,
      ).toBe(after.cash);
    },
    120_000,
  );
});
