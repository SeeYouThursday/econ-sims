import { createHash } from 'crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createNormalizedNeonMock } from './_helpers/normalized-neon-mock';

const CLASSROOM = 'TRD101';
const TEACHER_PASSCODE = 'teacher-trd';
const STUDENT_PASSCODE = 'pass1234';
// Money values throughout are integer cents (AGENTS.md §3).
// 1_000_000 cents = $10,000 default starting cash.
const STARTING_CASH = 1_000_000;

// Relative to now, not a fixed date: a classroom expires
// DEFAULT_CLASSROOM_DURATION_DAYS (30) after created_at, so a hardcoded date
// turns these tests into time bombs that start failing a month after they were
// written (which is exactly what happened before).
const CLASSROOM_CREATED_AT = new Date(
  Date.now() - 24 * 60 * 60 * 1000,
).toISOString();

function seededClassroomMock() {
  return createNormalizedNeonMock({
    classrooms: new Map([
      [
        CLASSROOM,
        {
          code: CLASSROOM,
          teacher_passcode_hash: createHash('sha256')
            .update(TEACHER_PASSCODE)
            .digest('hex'),
          owner_teacher_id: null,
          title: null,
          starting_cash: null,
          duration_days: null,
          created_at: CLASSROOM_CREATED_AT,
          updated_at: CLASSROOM_CREATED_AT,
        },
      ],
    ]),
  });
}

describe('placeTrade against normalized mock', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.stubEnv('DATABASE_URL', 'postgres://example.test/db');
    vi.stubEnv('STOCK_GAME_PASSCODE_ENCRYPTION_KEY', 'trade-test-key');
  });

  it('buys, then sells, debiting and crediting cash with no precision drift', async () => {
    const { sql, store: neonStore } = seededClassroomMock();
    vi.doMock('../lib/neon', () => ({
      isNeonConfigured: () => true,
      getNeonSql: () => sql,
    }));

    const { createStudent, loginStudent, placeTrade, getPortfolio } =
      await import('../lib/stockGameStore');

    const { studentId } = await createStudent({
      classroomCode: CLASSROOM,
      teacherPasscode: TEACHER_PASSCODE,
      username: 'trader_01',
      studentPasscode: STUDENT_PASSCODE,
    });

    const { token } = await loginStudent({
      classroomCode: CLASSROOM,
      username: 'trader_01',
      studentPasscode: STUDENT_PASSCODE,
    });

    // 10 shares @ $100 = 10 * 10_000 cents = 100_000 cents debited.
    const buyResult = await placeTrade({
      token,
      symbol: 'AAPL',
      side: 'buy',
      shares: 10,
      price: 10_000,
      quoteAsOf: '2026-05-01',
    });

    expect(buyResult.storage).toBe('neon');
    expect(buyResult.portfolio.cash).toBe(STARTING_CASH - 100_000);
    expect(buyResult.portfolio.positions.AAPL).toBe(10);

    // The ledger is the source of truth — there is no stored cash/positions
    // column to inspect. Assert the recorded trade, then re-derive the balance
    // through the public read path.
    expect(neonStore.trades).toHaveLength(1);
    expect(neonStore.trades[0]).toMatchObject({
      student_id: studentId,
      symbol: 'AAPL',
      side: 'buy',
      shares: 10,
      price: 10_000,
    });

    const portfolioAfterBuy = await getPortfolio(token);
    expect(portfolioAfterBuy.cash).toBe(STARTING_CASH - 100_000);
    expect(portfolioAfterBuy.positions.AAPL).toBe(10);

    // 4 shares @ $110 = 4 * 11_000 cents = 44_000 cents credited.
    const sellResult = await placeTrade({
      token,
      symbol: 'AAPL',
      side: 'sell',
      shares: 4,
      price: 11_000,
      quoteAsOf: '2026-05-02',
    });

    expect(sellResult.portfolio.cash).toBe(STARTING_CASH - 100_000 + 44_000);
    expect(sellResult.portfolio.positions.AAPL).toBe(6);

    expect(neonStore.trades).toHaveLength(2);
    expect(neonStore.trades.map((t) => t.side)).toEqual(['buy', 'sell']);

    const aaplPrice = neonStore.marketPrices.get(CLASSROOM)?.get('AAPL');
    expect(Number(aaplPrice?.price)).toBe(11_000);
  });

  it('rejects a buy that exceeds cash without mutating cash or positions', async () => {
    const { sql, store: neonStore } = seededClassroomMock();
    vi.doMock('../lib/neon', () => ({
      isNeonConfigured: () => true,
      getNeonSql: () => sql,
    }));

    const { createStudent, loginStudent, placeTrade, getPortfolio } =
      await import('../lib/stockGameStore');

    await createStudent({
      classroomCode: CLASSROOM,
      teacherPasscode: TEACHER_PASSCODE,
      username: 'broke_01',
      studentPasscode: STUDENT_PASSCODE,
    });
    const { token } = await loginStudent({
      classroomCode: CLASSROOM,
      username: 'broke_01',
      studentPasscode: STUDENT_PASSCODE,
    });

    // 999 shares @ $100 = 9_990_000 cents, far exceeds 1_000_000 starting.
    await expect(
      placeTrade({
        token,
        symbol: 'AAPL',
        side: 'buy',
        shares: 999,
        price: 10_000,
        quoteAsOf: '2026-05-01',
      }),
    ).rejects.toThrow('Insufficient cash');

    // A rejected trade must leave no ledger entry, so the derived balance is
    // untouched.
    expect(neonStore.trades).toHaveLength(0);
    const portfolio = await getPortfolio(token);
    expect(portfolio.cash).toBe(STARTING_CASH);
    expect(portfolio.positions).toEqual({});
  });

  it('rejects a sell when shares are not held', async () => {
    const { sql } = seededClassroomMock();
    vi.doMock('../lib/neon', () => ({
      isNeonConfigured: () => true,
      getNeonSql: () => sql,
    }));

    const { createStudent, loginStudent, placeTrade } = await import(
      '../lib/stockGameStore'
    );

    await createStudent({
      classroomCode: CLASSROOM,
      teacherPasscode: TEACHER_PASSCODE,
      username: 'long_01',
      studentPasscode: STUDENT_PASSCODE,
    });
    const { token } = await loginStudent({
      classroomCode: CLASSROOM,
      username: 'long_01',
      studentPasscode: STUDENT_PASSCODE,
    });

    await expect(
      placeTrade({
        token,
        symbol: 'AAPL',
        side: 'sell',
        shares: 1,
        price: 10_000,
        quoteAsOf: '2026-05-01',
      }),
    ).rejects.toThrow('Insufficient shares');
  });

  it('does not rewrite an existing student’s balance when the classroom’s starting cash is edited', async () => {
    const { sql } = seededClassroomMock();
    vi.doMock('../lib/neon', () => ({
      isNeonConfigured: () => true,
      getNeonSql: () => sql,
    }));

    const {
      createStudent,
      loginStudent,
      placeTrade,
      getPortfolio,
      ensureTeacherClassroom,
    } = await import('../lib/stockGameStore');

    await createStudent({
      classroomCode: CLASSROOM,
      teacherPasscode: TEACHER_PASSCODE,
      username: 'seeded_01',
      studentPasscode: STUDENT_PASSCODE,
    });
    const { token } = await loginStudent({
      classroomCode: CLASSROOM,
      username: 'seeded_01',
      studentPasscode: STUDENT_PASSCODE,
    });

    // 10 shares @ $100 = 100_000 cents debited.
    await placeTrade({
      token,
      symbol: 'AAPL',
      side: 'buy',
      shares: 10,
      price: 10_000,
      quoteAsOf: '2026-05-01',
    });
    expect((await getPortfolio(token)).cash).toBe(STARTING_CASH - 100_000);

    // Halve the classroom's starting cash after the student has traded. The
    // endowment is snapshotted per student, so this must affect only students
    // created afterwards. If the balance derivation ever reads
    // classrooms.starting_cash again, this student's cash silently becomes
    // 500_000 - 100_000 = 400_000 (and a bigger trade would go negative).
    await ensureTeacherClassroom({
      classroomCode: CLASSROOM,
      teacherUserId: 'teacher_owner_1',
      startingCash: 500_000,
    });

    const portfolio = await getPortfolio(token);
    expect(portfolio.cash).toBe(STARTING_CASH - 100_000);
    expect(portfolio.positions.AAPL).toBe(10);
    // P&L is measured against the same endowment the cash derives from.
    expect(portfolio.pnlValue).toBe(portfolio.totalValue - STARTING_CASH);
  });
});

describe('manageStudent against normalized mock', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.stubEnv('DATABASE_URL', 'postgres://example.test/db');
    vi.stubEnv('STOCK_GAME_PASSCODE_ENCRYPTION_KEY', 'manage-test-key');
  });

  it('deactivates and reactivates a student', async () => {
    const { sql, store: neonStore } = seededClassroomMock();
    vi.doMock('../lib/neon', () => ({
      isNeonConfigured: () => true,
      getNeonSql: () => sql,
    }));

    const { createStudent, manageStudent } = await import(
      '../lib/stockGameStore'
    );

    const { studentId } = await createStudent({
      classroomCode: CLASSROOM,
      teacherPasscode: TEACHER_PASSCODE,
      username: 'managed_01',
      studentPasscode: STUDENT_PASSCODE,
    });

    const deactivated = await manageStudent({
      classroomCode: CLASSROOM,
      teacherPasscode: TEACHER_PASSCODE,
      username: 'managed_01',
      action: 'deactivate',
    });
    expect(deactivated.isActive).toBe(false);
    expect(neonStore.studentsById.get(studentId)?.is_active).toBe(false);

    const activated = await manageStudent({
      classroomCode: CLASSROOM,
      teacherPasscode: TEACHER_PASSCODE,
      username: 'managed_01',
      action: 'activate',
    });
    expect(activated.isActive).toBe(true);
    expect(neonStore.studentsById.get(studentId)?.is_active).toBe(true);
  });

  it('resets a student back to starting cash and empty positions', async () => {
    const { sql, store: neonStore } = seededClassroomMock();
    vi.doMock('../lib/neon', () => ({
      isNeonConfigured: () => true,
      getNeonSql: () => sql,
    }));

    const {
      createStudent,
      loginStudent,
      placeTrade,
      manageStudent,
      getPortfolio,
    } = await import('../lib/stockGameStore');

    const { studentId } = await createStudent({
      classroomCode: CLASSROOM,
      teacherPasscode: TEACHER_PASSCODE,
      username: 'reset_01',
      studentPasscode: STUDENT_PASSCODE,
    });
    const { token } = await loginStudent({
      classroomCode: CLASSROOM,
      username: 'reset_01',
      studentPasscode: STUDENT_PASSCODE,
    });
    // 5 shares @ $100 = 50_000 cents debited.
    await placeTrade({
      token,
      symbol: 'AAPL',
      side: 'buy',
      shares: 5,
      price: 10_000,
      quoteAsOf: '2026-05-01',
    });

    const portfolioBeforeReset = await getPortfolio(token);
    expect(portfolioBeforeReset.cash).toBe(STARTING_CASH - 50_000);
    expect(portfolioBeforeReset.positions.AAPL).toBe(5);

    await manageStudent({
      classroomCode: CLASSROOM,
      teacherPasscode: TEACHER_PASSCODE,
      username: 'reset_01',
      action: 'reset',
    });

    // Clearing the ledger IS the reset: with no trades left, the derived
    // balance falls back to the classroom's starting cash.
    expect(neonStore.trades.filter((t) => t.student_id === studentId)).toEqual(
      [],
    );

    // The reset also revokes sessions, so read the balance back through a
    // fresh login rather than the now-dead token.
    const { token: tokenAfterReset } = await loginStudent({
      classroomCode: CLASSROOM,
      username: 'reset_01',
      studentPasscode: STUDENT_PASSCODE,
    });
    const portfolioAfterReset = await getPortfolio(tokenAfterReset);
    expect(portfolioAfterReset.cash).toBe(STARTING_CASH);
    expect(portfolioAfterReset.positions).toEqual({});
  });
});
