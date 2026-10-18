import { isNeonConfigured } from '../neon';
import { loadMemoryState } from './memoryState';
import { fetchNeonClassroom, getInitializedNeonSql, withDurableNeon } from './neonSchema';
import { StockGameError, type TeacherAuditInput } from './types';
import { authorizeTeacher, nowIso, validateClassroomCode, validatePasscode } from './validation';

// =============================================================================
// PUBLIC API
// =============================================================================

export async function getTeacherAudit(input: TeacherAuditInput) {
  const classroomCode = validateClassroomCode(input.classroomCode);
  const teacherPasscode = input.teacherPasscode
    ? validatePasscode(input.teacherPasscode, 'Teacher passcode')
    : undefined;

  if (isNeonConfigured()) {
    return withDurableNeon(async () => {
      const sql = await getInitializedNeonSql();
      const classroom = await fetchNeonClassroom(classroomCode);
      if (!classroom) {
        throw new StockGameError('Classroom was not found.', 404);
      }
      authorizeTeacher(classroom, teacherPasscode, input.teacherUserId);

      const studentCountRows = (await sql`
        SELECT COUNT(*)::int AS count FROM students WHERE classroom_code = ${classroomCode}
      `) as Array<{ count: number }>;
      const sessionCountRows = (await sql`
        SELECT COUNT(*)::int AS count FROM sessions
        WHERE classroom_code = ${classroomCode} AND expires_at >= ${Date.now()}
      `) as Array<{ count: number }>;
      const tradeAggRows = (await sql`
        SELECT
          COUNT(*)::int AS total_trades,
          SUM(CASE WHEN side = 'buy' THEN 1 ELSE 0 END)::int AS buys,
          SUM(CASE WHEN side = 'sell' THEN 1 ELSE 0 END)::int AS sells
        FROM trades
        WHERE classroom_code = ${classroomCode}
      `) as Array<{
        total_trades: number;
        buys: number | null;
        sells: number | null;
      }>;
      const topSymbolRows = (await sql`
        SELECT symbol, COUNT(*)::int AS trades
        FROM trades
        WHERE classroom_code = ${classroomCode}
        GROUP BY symbol
        ORDER BY trades DESC, symbol ASC
        LIMIT 5
      `) as Array<{ symbol: string; trades: number }>;

      return {
        classroomCode,
        asOf: nowIso(),
        studentCount: studentCountRows[0]?.count ?? 0,
        activeSessionCount: sessionCountRows[0]?.count ?? 0,
        tradeCount: tradeAggRows[0]?.total_trades ?? 0,
        buyCount: tradeAggRows[0]?.buys ?? 0,
        sellCount: tradeAggRows[0]?.sells ?? 0,
        topSymbols: topSymbolRows.map((row) => ({
          symbol: row.symbol,
          trades: row.trades,
        })),
        storage: 'neon' as const,
        piiIncluded: false,
      };
    });
  }

  const state = loadMemoryState();
  const classroom = state.classrooms[classroomCode];
  if (!classroom) {
    throw new StockGameError('Classroom was not found.', 404);
  }
  authorizeTeacher(classroom, teacherPasscode, input.teacherUserId);

  const students = Object.values(state.students).filter(
    (student) => student.classroomCode === classroomCode,
  );
  const activeSessionCount = Object.values(state.sessions).filter(
    (session) =>
      session.classroomCode === classroomCode &&
      session.expiresAt >= Date.now(),
  ).length;
  const classroomTrades = state.trades.filter(
    (trade) => trade.classroomCode === classroomCode,
  );

  let buyCount = 0;
  let sellCount = 0;
  const symbolActivity: Record<string, number> = {};
  for (const trade of classroomTrades) {
    if (trade.side === 'buy') {
      buyCount += 1;
    } else {
      sellCount += 1;
    }
    symbolActivity[trade.symbol] = (symbolActivity[trade.symbol] ?? 0) + 1;
  }
  const topSymbols = Object.entries(symbolActivity)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([symbol, trades]) => ({ symbol, trades }));

  return {
    classroomCode,
    asOf: nowIso(),
    studentCount: students.length,
    activeSessionCount,
    tradeCount: classroomTrades.length,
    buyCount,
    sellCount,
    topSymbols,
    storage: 'memory' as const,
    piiIncluded: false,
  };
}
