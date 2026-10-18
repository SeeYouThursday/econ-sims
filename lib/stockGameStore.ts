// Thin re-export barrel. The implementation lives in ./stockGame/*, split by
// domain (classrooms, students, trades, leaderboard, audit) with shared
// infra (types, config, validation, memory/Neon storage, caching, price
// refresh) factored out underneath. Keep this file export-only so existing
// import sites (routes, components, tests) don't need to change.

export { StockGameError } from './stockGame/types';

export { ensureTeacherClassroom } from './stockGame/classrooms';

export {
  createStudent,
  createStudentsBatch,
  deleteStudent,
  listStudentsForClassroom,
  loginStudent,
  manageClassroomStudents,
  manageStudent,
} from './stockGame/students';

export {
  assertCanAttemptStudentTrade,
  getPortfolio,
  listStudentTrades,
  placeTrade,
} from './stockGame/trades';

export { getLeaderboard } from './stockGame/leaderboard';

export { getTeacherAudit } from './stockGame/audit';

export { __waitForPendingPriceRefresh } from './stockGame/priceRefresh';

export { __resetStockGameState } from './stockGame/memoryState';
