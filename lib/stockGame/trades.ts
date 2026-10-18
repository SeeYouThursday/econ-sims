import { randomUUID } from 'crypto';
import { isNeonConfigured } from '../neon';
import { clearCachedLeaderboard } from './leaderboardCache';
import {
  buildPortfolioSnapshot,
  computeMemoryStudentBalance,
  getMemoryActiveSession,
  getMemoryPortfolioSnapshot,
  loadMemoryState,
} from './memoryState';
import {
  decodeNeonClassroom,
  fetchNeonClassroom,
  fetchNeonMarketPrices,
  fetchNeonStudentBalance,
  fetchNeonStudentById,
  getInitializedNeonSql,
  withDurableNeon,
} from './neonSchema';
import { refreshClassroomMarketPricesIfStale } from './priceRefresh';
import {
  StockGameError,
  type PlaceTradeInput,
  type StudentTradeHistoryResponse,
  type TradeSide,
} from './types';
import {
  assertClassroomIsActive,
  assertPositivePrice,
  assertPositiveShares,
  assertSymbolFormat,
  assertTradeSide,
  isStudentActive,
  normalizeSymbol,
  nowIso,
} from './validation';

// =============================================================================
// PUBLIC API
// =============================================================================

export async function assertCanAttemptStudentTrade(tokenInput: string) {
  const token = tokenInput.trim();
  if (!token) {
    throw new StockGameError('Session token is required.', 401);
  }

  if (isNeonConfigured()) {
    return withDurableNeon(async () => {
      const sql = await getInitializedNeonSql();
      const rows = (await sql`
        SELECT s.token, s.student_id, s.classroom_code, s.expires_at,
               st.username, st.is_active,
               c.code AS classroom_code_actual,
               c.teacher_passcode_hash AS classroom_teacher_passcode_hash,
               c.owner_teacher_id AS classroom_owner_teacher_id,
               c.title AS classroom_title,
               c.starting_cash AS classroom_starting_cash,
               c.duration_days AS classroom_duration_days,
               c.created_at AS classroom_created_at
        FROM sessions s
        JOIN students st ON st.id = s.student_id
        JOIN classrooms c ON c.code = s.classroom_code
        WHERE s.token = ${token}
        LIMIT 1
      `) as Array<Record<string, unknown>>;
      const row = rows[0];
      if (!row) {
        throw new StockGameError('Invalid session token.', 401);
      }
      const expiresAt = Number(row.expires_at);
      if (expiresAt < Date.now()) {
        await sql`DELETE FROM sessions WHERE token = ${token}`;
        throw new StockGameError('Session expired. Please sign in again.', 401);
      }
      const classroom = decodeNeonClassroom({
        code: row.classroom_code_actual,
        teacher_passcode_hash: row.classroom_teacher_passcode_hash,
        owner_teacher_id: row.classroom_owner_teacher_id,
        title: row.classroom_title,
        starting_cash: row.classroom_starting_cash,
        duration_days: row.classroom_duration_days,
        created_at: row.classroom_created_at,
      });
      assertClassroomIsActive(classroom);
      if (row.is_active != null && !Boolean(row.is_active)) {
        throw new StockGameError('Student account is inactive.', 403);
      }
      return {
        classroomCode: String(row.classroom_code),
        studentId: String(row.student_id),
        username: String(row.username),
        classroom,
      };
    });
  }

  const state = loadMemoryState();
  const session = getMemoryActiveSession(state, token);
  const student = state.students[session.studentId];
  if (!student) {
    throw new StockGameError('Student account was not found.', 404);
  }
  const classroom = state.classrooms[session.classroomCode];
  if (!classroom) {
    throw new StockGameError('Classroom was not found.', 404);
  }
  assertClassroomIsActive(classroom);
  if (!isStudentActive(student)) {
    throw new StockGameError('Student account is inactive.', 403);
  }

  return {
    classroomCode: session.classroomCode,
    studentId: student.id,
    username: student.username,
    classroom,
  };
}

/**
 * Executes a buy or sell against the student's portfolio.
 *
 * SECURITY CONTRACT: `input.price` MUST be sourced server-side from a trusted
 * market quote (Polygon.io via app/api/stock-game/trades/route.ts). The current
 * API route honors this; if you add a new caller, do the same. The function
 * persists `input.price` into `market_prices`, so a client-controlled price
 * would let one student mutate the classroom's quote for everyone.
 */
export async function placeTrade(input: PlaceTradeInput) {
  const token = input.token.trim();
  if (!token) {
    throw new StockGameError('Session token is required.', 401);
  }

  const symbol = normalizeSymbol(input.symbol);
  assertSymbolFormat(symbol);
  assertTradeSide(input.side);
  assertPositiveShares(input.shares);
  assertPositivePrice(input.price);

  // Both input.shares (int) and input.price (cents) are integers, so cost is
  // an exact integer cents value. No rounding/toFixed needed.
  const cost = input.shares * input.price;
  const price = input.price;
  const executedAt = nowIso();
  const quoteAsOf = input.quoteAsOf?.trim() || executedAt.slice(0, 10);

  if (isNeonConfigured()) {
    return withDurableNeon(async () => {
      const sql = await getInitializedNeonSql();

      // Resolve session → student → classroom in one round-trip; the JOIN in
      // assertCanAttemptStudentTrade already validates token + classroom active
      // and hands back the full Classroom row, so we don't refetch it here.
      const meta = await assertCanAttemptStudentTrade(token);
      const classroom = meta.classroom;

      const tradeId = randomUUID();

      // Cash and positions are derived from the `trades` ledger, so the
      // affordability gate can no longer ride on a conditional UPDATE of a
      // balance column. Instead: lock the student row, THEN aggregate the
      // ledger and insert only if the aggregate covers the order.
      //
      // These MUST be two statements inside one transaction. Every CTE of a
      // single statement shares one snapshot, so a FOR UPDATE in one CTE would
      // NOT make a SUM() over `trades` in a sibling CTE re-read rows committed
      // by whoever held the lock — a blocked-then-unblocked caller would
      // compute a stale balance and could overdraw. Two statements under READ
      // COMMITTED each take their own snapshot, so statement 2 begins after
      // the lock is granted and sees the previous holder's committed trade.
      //
      // Do NOT pass an `isolationMode` here. Under RepeatableRead or
      // Serializable the snapshot is fixed for the whole transaction and that
      // stale-read bug comes straight back.
      const results = await sql.transaction([
        sql`SELECT id FROM students WHERE id = ${meta.studentId} FOR UPDATE`,
        sql`
          WITH balance AS (
            SELECT
              s.starting_cash
                + COALESCE(SUM(
                    CASE WHEN t.side = 'buy'
                      THEN -(t.shares::bigint * t.price)
                      ELSE t.shares::bigint * t.price
                    END
                  ), 0) AS cash,
              COALESCE(SUM(
                CASE WHEN t.symbol = ${symbol}
                  THEN (CASE WHEN t.side = 'buy' THEN t.shares ELSE -t.shares END)
                  ELSE 0
                END
              ), 0) AS symbol_shares
            FROM students s
            LEFT JOIN trades t ON t.student_id = s.id
            WHERE s.id = ${meta.studentId}
            GROUP BY s.starting_cash
          ),
          trade_inserted AS (
            INSERT INTO trades (
              id, classroom_code, student_id, symbol, side,
              shares, price, quote_as_of, executed_at
            )
            SELECT
              ${tradeId}, ${meta.classroomCode}, ${meta.studentId}, ${symbol}, ${input.side},
              ${input.shares}, ${price}, ${quoteAsOf}, ${executedAt}
            FROM balance
            WHERE CASE
              WHEN ${input.side}::text = 'buy' THEN balance.cash >= ${cost}
              ELSE balance.symbol_shares >= ${input.shares}
            END
            RETURNING id
          ),
          price_upserted AS (
            INSERT INTO market_prices (classroom_code, symbol, price, updated_at)
            SELECT ${meta.classroomCode}, ${symbol}, ${price}, NOW()
            FROM trade_inserted
            ON CONFLICT (classroom_code, symbol) DO UPDATE SET
              price = EXCLUDED.price,
              updated_at = NOW()
            RETURNING price
          )
          SELECT id FROM trade_inserted
        `,
      ]);

      const insertedRows = (results[1] ?? []) as Array<Record<string, unknown>>;
      if (insertedRows.length === 0) {
        if (input.side === 'buy') {
          throw new StockGameError('Insufficient cash to place buy order.');
        }
        throw new StockGameError('Insufficient shares to place sell order.');
      }

      const balance = await fetchNeonStudentBalance(meta.studentId);
      if (!balance) {
        throw new StockGameError('Student account was not found.', 404);
      }
      const marketPrices = await fetchNeonMarketPrices(meta.classroomCode);
      const portfolio = buildPortfolioSnapshot(
        classroom,
        {
          id: meta.studentId,
          classroomCode: meta.classroomCode,
          username: meta.username,
        },
        balance,
        marketPrices,
      );

      await clearCachedLeaderboard(meta.classroomCode);

      return {
        portfolio,
        latestPrice: price,
        quoteAsOf,
        executedAt,
        storage: 'neon' as const,
      };
    });
  }

  // Memory mode
  const state = loadMemoryState();
  const session = getMemoryActiveSession(state, token);
  const student = state.students[session.studentId];
  if (!student) {
    throw new StockGameError('Student account was not found.', 404);
  }
  const classroom = state.classrooms[session.classroomCode];
  if (!classroom) {
    throw new StockGameError('Classroom was not found.', 404);
  }
  assertClassroomIsActive(classroom);

  // Same ledger the Neon path aggregates over, derived in JS. No `await`
  // between this check and the push below, so on Node's single thread the
  // balance cannot shift underneath us — no lock needed here.
  const balance = computeMemoryStudentBalance(state, student);
  const currentShares = balance.positions[symbol] ?? 0;
  if (input.side === 'buy') {
    if (balance.cash < cost) {
      throw new StockGameError('Insufficient cash to place buy order.');
    }
  } else if (currentShares < input.shares) {
    throw new StockGameError('Insufficient shares to place sell order.');
  }

  state.marketPricesByClass[session.classroomCode] ??= {};
  state.marketPricesByClass[session.classroomCode][symbol] = price;

  state.trades.push({
    id: randomUUID(),
    classroomCode: session.classroomCode,
    studentId: student.id,
    symbol,
    side: input.side,
    shares: input.shares,
    price,
    quoteAsOf,
    executedAt,
  });

  await clearCachedLeaderboard(session.classroomCode);

  return {
    portfolio: getMemoryPortfolioSnapshot(state, student),
    latestPrice: price,
    quoteAsOf,
    executedAt,
    storage: 'memory' as const,
  };
}

export async function listStudentTrades(
  tokenInput: string,
  limitInput = 20,
): Promise<StudentTradeHistoryResponse> {
  const token = tokenInput.trim();
  if (!token) {
    throw new StockGameError('Session token is required.', 401);
  }
  const limit = Number.isFinite(limitInput)
    ? Math.max(1, Math.min(100, Math.trunc(limitInput)))
    : 20;

  if (isNeonConfigured()) {
    return withDurableNeon(async () => {
      const sql = await getInitializedNeonSql();
      const sessionRows = (await sql`
        SELECT s.student_id, s.classroom_code, s.expires_at, st.username
        FROM sessions s
        JOIN students st ON st.id = s.student_id
        WHERE s.token = ${token}
        LIMIT 1
      `) as Array<Record<string, unknown>>;
      const session = sessionRows[0];
      if (!session) {
        throw new StockGameError('Invalid session token.', 401);
      }
      if (Number(session.expires_at) < Date.now()) {
        await sql`DELETE FROM sessions WHERE token = ${token}`;
        throw new StockGameError('Session expired. Please sign in again.', 401);
      }
      const tradeRows = (await sql`
        SELECT id, symbol, side, shares, price, quote_as_of, executed_at
        FROM trades
        WHERE student_id = ${String(session.student_id)}
        ORDER BY executed_at DESC
        LIMIT ${limit}
      `) as Array<Record<string, unknown>>;

      return {
        classroomCode: String(session.classroom_code),
        username: String(session.username),
        asOf: nowIso(),
        trades: tradeRows.map((row) => ({
          id: String(row.id),
          symbol: String(row.symbol),
          side: row.side as TradeSide,
          shares: Number(row.shares),
          price: Number(row.price),
          quoteAsOf: String(row.quote_as_of),
          executedAt: new Date(String(row.executed_at)).toISOString(),
        })),
      };
    });
  }

  const state = loadMemoryState();
  const session = getMemoryActiveSession(state, token);
  const student = state.students[session.studentId];
  if (!student) {
    throw new StockGameError('Student account was not found.', 404);
  }
  const trades = state.trades
    .filter((trade) => trade.studentId === student.id)
    .sort((a, b) => Date.parse(b.executedAt) - Date.parse(a.executedAt))
    .slice(0, limit)
    .map((trade) => ({
      id: trade.id,
      symbol: trade.symbol,
      side: trade.side,
      shares: trade.shares,
      price: trade.price,
      quoteAsOf: trade.quoteAsOf,
      executedAt: trade.executedAt,
    }));

  return {
    classroomCode: session.classroomCode,
    username: student.username,
    asOf: nowIso(),
    trades,
  };
}

export async function getPortfolio(token: string) {
  const trimmedToken = token.trim();
  if (!trimmedToken) {
    throw new StockGameError('Session token is required.', 401);
  }

  if (isNeonConfigured()) {
    return withDurableNeon(async () => {
      const sql = await getInitializedNeonSql();
      const sessionRows = (await sql`
        SELECT student_id, classroom_code, expires_at
        FROM sessions
        WHERE token = ${trimmedToken}
        LIMIT 1
      `) as Array<Record<string, unknown>>;
      const session = sessionRows[0];
      if (!session) {
        throw new StockGameError('Invalid session token.', 401);
      }
      if (Number(session.expires_at) < Date.now()) {
        await sql`DELETE FROM sessions WHERE token = ${trimmedToken}`;
        throw new StockGameError('Session expired. Please sign in again.', 401);
      }
      const student = await fetchNeonStudentById(String(session.student_id));
      if (!student) {
        throw new StockGameError('Student account was not found.', 404);
      }
      const classroom = await fetchNeonClassroom(student.classroomCode);
      void refreshClassroomMarketPricesIfStale(student.classroomCode);
      const balance = await fetchNeonStudentBalance(student.id);
      if (!balance) {
        throw new StockGameError('Student account was not found.', 404);
      }
      const marketPrices = await fetchNeonMarketPrices(student.classroomCode);
      return buildPortfolioSnapshot(classroom, student, balance, marketPrices);
    });
  }

  const state = loadMemoryState();
  const session = getMemoryActiveSession(state, trimmedToken);
  const student = state.students[session.studentId];
  if (!student) {
    throw new StockGameError('Student account was not found.', 404);
  }
  return getMemoryPortfolioSnapshot(state, student);
}
