import { __resetStudentAliasStore } from '../studentAliasStore';
import { resetNeonSchemaState } from './neonSchema';
import { getMemoryLeaderboardCache } from './leaderboardCache';
import { resetPriceRefreshState } from './priceRefresh';
import { createEmptyState, ensureStockGameStateShape, stripLegacyStudentPasscodes } from './stateShape';
import {
  StockGameError,
  type Classroom,
  type PersistedState,
  type PortfolioSnapshot,
  type Student,
  type StudentBalance,
  type StudentIdentity,
} from './types';
import { getClassroomEndsAtMs, hashSecret, normalizeClassroomCode, nowIso } from './validation';

// =============================================================================
// MEMORY MODE — used in dev/test when DATABASE_URL is not configured
// =============================================================================

function ensureSeedClassroom(state: PersistedState) {
  const code = normalizeClassroomCode(
    process.env.STOCK_GAME_CLASSROOM_CODE ?? 'DEMO101',
  );
  const teacherPasscode =
    process.env.STOCK_GAME_TEACHER_PASSCODE ?? 'teacher-demo';

  if (!state.classrooms[code]) {
    state.classrooms[code] = {
      code,
      teacherPasscodeHash: hashSecret(teacherPasscode),
      createdAt: nowIso(),
    };
  }
}

function purgeExpiredMemoryData(state: PersistedState) {
  const now = Date.now();
  // Only expired sessions are purged — mirrors purgeExpiredNeonData(). Trades
  // are the ledger every balance derives from, so pruning them by age would
  // silently rewrite students' cash and positions.
  for (const [token, session] of Object.entries(state.sessions)) {
    if (session.expiresAt < now) {
      delete state.sessions[token];
    }
  }
}

export function loadMemoryState(): PersistedState {
  if (!globalThis.__stockGameState) {
    globalThis.__stockGameState = createEmptyState();
    ensureSeedClassroom(globalThis.__stockGameState);
  }

  const state = globalThis.__stockGameState;
  ensureStockGameStateShape(state);
  stripLegacyStudentPasscodes(state);
  purgeExpiredMemoryData(state);
  return state;
}

export function getMemoryActiveSession(state: PersistedState, token: string) {
  const session = state.sessions[token];
  if (!session) {
    throw new StockGameError('Invalid session token.', 401);
  }
  if (session.expiresAt < Date.now()) {
    delete state.sessions[token];
    throw new StockGameError('Session expired. Please sign in again.', 401);
  }
  return session;
}

/**
 * Derives a student's cash and positions from the in-memory trade ledger —
 * the JS mirror of fetchNeonStudentBalance()'s SQL. The two must stay in
 * agreement: buys debit cash and add shares, sells credit cash and remove
 * them, and non-positive holdings are dropped. All values are integer cents
 * (shares and price are both integers, so the products stay exact).
 */
export function computeMemoryStudentBalance(
  state: PersistedState,
  student: Student,
): StudentBalance {
  // The student's own endowment, not the classroom's current setting — see the
  // Student type for why these must not be the same value.
  const startingCash = student.startingCash;
  let cash = startingCash;
  const netShares: Record<string, number> = {};

  for (const trade of state.trades) {
    if (trade.studentId !== student.id) continue;

    const value = trade.shares * trade.price;
    if (trade.side === 'buy') {
      cash -= value;
      netShares[trade.symbol] = (netShares[trade.symbol] ?? 0) + trade.shares;
    } else {
      cash += value;
      netShares[trade.symbol] = (netShares[trade.symbol] ?? 0) - trade.shares;
    }
  }

  const positions: Record<string, number> = {};
  for (const [symbol, shares] of Object.entries(netShares)) {
    if (shares > 0) {
      positions[symbol] = shares;
    }
  }

  return { startingCash, cash, positions };
}

export function buildPortfolioSnapshot(
  classroom: Classroom | null,
  student: StudentIdentity,
  balance: StudentBalance,
  marketPrices: Record<string, number>,
): PortfolioSnapshot {
  // P&L is measured against the student's own endowment, the same value the
  // balance was derived from. Using the classroom's current starting cash here
  // would make P&L disagree with cash the moment a teacher edits that setting.
  const baseline = balance.startingCash;
  const classroomEndsAtMs = classroom ? getClassroomEndsAtMs(classroom) : null;

  const holdingsValue = Object.entries(balance.positions).reduce(
    (sum, [symbol, shares]) => sum + shares * (marketPrices[symbol] ?? 0),
    0,
  );

  const totalValue = balance.cash + holdingsValue;
  const pnlValue = totalValue - baseline;
  const pnlPercent =
    baseline > 0 ? Math.round((pnlValue / baseline) * 10000) / 100 : 0;

  return {
    studentId: student.id,
    classroomCode: student.classroomCode,
    username: student.username,
    classroomActive:
      classroomEndsAtMs === null || classroomEndsAtMs > Date.now(),
    classroomEndsAt:
      classroomEndsAtMs === null
        ? null
        : new Date(classroomEndsAtMs).toISOString(),
    cash: balance.cash,
    positions: { ...balance.positions },
    holdingsValue,
    totalValue,
    pnlValue,
    pnlPercent,
  };
}

export function getMemoryPortfolioSnapshot(
  state: PersistedState,
  student: Student,
): PortfolioSnapshot {
  const classroom = state.classrooms[student.classroomCode] ?? null;
  const marketPrices = state.marketPricesByClass[student.classroomCode] ?? {};
  return buildPortfolioSnapshot(
    classroom,
    student,
    computeMemoryStudentBalance(state, student),
    marketPrices,
  );
}

export async function __resetStockGameState() {
  delete globalThis.__stockGameState;
  resetPriceRefreshState();
  getMemoryLeaderboardCache().clear();
  __resetStudentAliasStore();
  await resetNeonSchemaState();
}
