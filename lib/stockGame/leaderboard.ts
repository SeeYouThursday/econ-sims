import { isNeonConfigured } from '../neon';
import { getCachedLeaderboard, setCachedLeaderboard } from './leaderboardCache';
import { getMemoryPortfolioSnapshot, loadMemoryState } from './memoryState';
import { fetchNeonClassroom, getInitializedNeonSql, withDurableNeon } from './neonSchema';
import { refreshClassroomMarketPricesIfStale } from './priceRefresh';
import { StockGameError, type LeaderboardEntry, type LeaderboardResponse } from './types';
import { nowIso, validateClassroomCode } from './validation';

// =============================================================================
// PUBLIC API
// =============================================================================

export async function getLeaderboard(
  classroomCodeInput: string,
): Promise<LeaderboardResponse> {
  const classroomCode = validateClassroomCode(classroomCodeInput);

  const cached = await getCachedLeaderboard(classroomCode);
  if (cached) {
    return cached;
  }

  if (isNeonConfigured()) {
    return withDurableNeon(async () => {
      const sql = await getInitializedNeonSql();
      const classroom = await fetchNeonClassroom(classroomCode);
      if (!classroom) {
        throw new StockGameError('Classroom was not found.', 404);
      }

      void refreshClassroomMarketPricesIfStale(classroomCode);

      // Single SQL aggregation over the `trades` ledger → per-student totals
      // (AGENTS.md §3: balances are derived, never stored). cash_deltas sums
      // each trade's signed cost, net_positions nets shares per symbol, and
      // holdings values the surviving positions at last-known market prices.
      // All money columns are BIGINT cents — shares (INT) × price (BIGINT) and
      // cash + holdings_value stay integer; result comes back as a JS number
      // or numeric-string from the driver and is coerced once with Number().
      // Trades are scoped by student_id (via the students join), matching
      // fetchNeonStudentBalance, the roster query and the trade gate — see the
      // note in students.ts listStudentsForClassroom for why.
      const rows = (await sql`
        WITH classroom_students AS (
          SELECT id, username, starting_cash
          FROM students
          WHERE classroom_code = ${classroomCode}
        ),
        cash_deltas AS (
          SELECT t.student_id,
                 SUM(
                   CASE WHEN t.side = 'buy'
                     THEN -(t.shares::bigint * t.price)
                     ELSE t.shares::bigint * t.price
                   END
                 ) AS delta
          FROM trades t
          JOIN classroom_students cs ON cs.id = t.student_id
          GROUP BY t.student_id
        ),
        net_positions AS (
          SELECT t.student_id, t.symbol,
                 SUM(CASE WHEN t.side = 'buy' THEN t.shares ELSE -t.shares END) AS net_shares
          FROM trades t
          JOIN classroom_students cs ON cs.id = t.student_id
          GROUP BY t.student_id, t.symbol
        ),
        holdings AS (
          SELECT np.student_id,
                 COALESCE(SUM(np.net_shares::bigint * COALESCE(mp.price, 0)), 0) AS holdings_value
          FROM net_positions np
          LEFT JOIN market_prices mp
            ON mp.classroom_code = ${classroomCode} AND mp.symbol = np.symbol
          WHERE np.net_shares > 0
          GROUP BY np.student_id
        )
        SELECT
          cs.username,
          (cs.starting_cash + COALESCE(cd.delta, 0)) AS cash,
          COALESCE(h.holdings_value, 0) AS holdings_value,
          (cs.starting_cash + COALESCE(cd.delta, 0)
            + COALESCE(h.holdings_value, 0)) AS total_value
        FROM classroom_students cs
        LEFT JOIN cash_deltas cd ON cd.student_id = cs.id
        LEFT JOIN holdings h ON h.student_id = cs.id
        ORDER BY total_value DESC, cs.username ASC
      `) as Array<{
        username: string;
        cash: string | number;
        holdings_value: string | number;
        total_value: string | number;
      }>;

      const entries: LeaderboardEntry[] = rows.map((row, index) => ({
        rank: index + 1,
        username: row.username,
        cash: Number(row.cash),
        holdingsValue: Number(row.holdings_value),
        totalValue: Number(row.total_value),
      }));

      const response: LeaderboardResponse = {
        classroomCode,
        asOf: nowIso(),
        source: 'computed',
        entries,
      };
      await setCachedLeaderboard(response);
      return response;
    });
  }

  const state = loadMemoryState();
  if (!state.classrooms[classroomCode]) {
    throw new StockGameError('Classroom was not found.', 404);
  }

  const portfolios = Object.values(state.students)
    .filter((student) => student.classroomCode === classroomCode)
    .map((student) => getMemoryPortfolioSnapshot(state, student))
    .sort((a, b) => b.totalValue - a.totalValue);

  const entries = portfolios.map((portfolio, index) => ({
    rank: index + 1,
    username: portfolio.username,
    cash: portfolio.cash,
    holdingsValue: portfolio.holdingsValue,
    totalValue: portfolio.totalValue,
  }));

  const response: LeaderboardResponse = {
    classroomCode,
    asOf: nowIso(),
    source: 'computed',
    entries,
  };
  await setCachedLeaderboard(response);
  return response;
}
