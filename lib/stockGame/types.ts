export type TradeSide = 'buy' | 'sell';

export type Classroom = {
  code: string;
  teacherPasscodeHash?: string;
  ownerTeacherId?: string;
  title?: string;
  startingCash?: number;
  durationDays?: number;
  createdAt: string;
};

// Identity, status, and the student's immutable opening endowment. Cash and
// positions are NOT stored here — they are derived from the `trades` ledger
// (AGENTS.md §3: balances must come from a transactions table, never an
// editable balance column). See StudentBalance.
//
// `startingCash` is copied from the classroom when the student is created and
// never changes afterwards. It is the seed of the derivation, not a balance:
// keeping it per-student is what stops a later edit to the classroom's
// starting cash from retroactively rewriting (or negating) the balances of
// students who have already traded.
export type Student = {
  id: string;
  classroomCode: string;
  username: string;
  passcodeHash: string;
  isActive?: boolean;
  startingCash: number;
  createdAt: string;
};

// A student's balance as computed from their own opening endowment plus their
// trade ledger. Always derived, never persisted.
export type StudentBalance = {
  startingCash: number;
  cash: number;
  positions: Record<string, number>;
};

// The subset of a student needed to label a portfolio snapshot. Lets callers
// that only resolved a session (not a full student row) build one.
export type StudentIdentity = Pick<
  Student,
  'id' | 'classroomCode' | 'username'
>;

export type Session = {
  token: string;
  studentId: string;
  classroomCode: string;
  expiresAt: number;
};

export type Trade = {
  id: string;
  classroomCode: string;
  studentId: string;
  symbol: string;
  side: TradeSide;
  shares: number;
  price: number;
  quoteAsOf: string;
  executedAt: string;
};

export type StudentTradeHistoryEntry = {
  id: string;
  symbol: string;
  side: TradeSide;
  shares: number;
  price: number;
  quoteAsOf: string;
  executedAt: string;
};

export type StudentTradeHistoryResponse = {
  classroomCode: string;
  username: string;
  asOf: string;
  trades: StudentTradeHistoryEntry[];
};

export type PortfolioSnapshot = {
  studentId: string;
  classroomCode: string;
  username: string;
  classroomActive: boolean;
  classroomEndsAt: string | null;
  cash: number;
  positions: Record<string, number>;
  holdingsValue: number;
  totalValue: number;
  pnlValue: number;
  pnlPercent: number;
};

export type LeaderboardEntry = {
  rank: number;
  username: string;
  cash: number;
  holdingsValue: number;
  totalValue: number;
};

export type LeaderboardResponse = {
  classroomCode: string;
  asOf: string;
  source: 'computed' | 'cache';
  entries: LeaderboardEntry[];
};

export type PersistedState = {
  classrooms: Record<string, Classroom>;
  students: Record<string, Student>;
  studentsByClassAndName: Record<string, string>;
  sessions: Record<string, Session>;
  trades: Trade[];
  marketPricesByClass: Record<string, Record<string, number>>;
};

export type LeaderboardCacheEntry = {
  expiresAt: number;
  data: LeaderboardResponse;
};

export type CreateStudentInput = {
  classroomCode: string;
  teacherPasscode?: string;
  teacherUserId?: string;
  username: string;
  studentPasscode: string;
};

export type CreateStudentsBatchInput = {
  classroomCode: string;
  teacherPasscode?: string;
  teacherUserId?: string;
  students: Array<{
    username: string;
    studentPasscode: string;
  }>;
};

export type LoginInput = {
  classroomCode: string;
  username: string;
  studentPasscode: string;
};

export type PlaceTradeInput = {
  token: string;
  symbol: string;
  side: TradeSide;
  shares: number;
  price: number;
  quoteAsOf?: string;
};

export type DeleteStudentInput = {
  classroomCode: string;
  teacherPasscode?: string;
  teacherUserId?: string;
  username: string;
};

export type TeacherAuditInput = {
  classroomCode: string;
  teacherPasscode?: string;
  teacherUserId?: string;
};

export type ListStudentsInput = {
  classroomCode: string;
  teacherPasscode?: string;
  teacherUserId?: string;
};

export type ClassroomStudentSummary = {
  studentId: string;
  username: string;
  createdAt: string;
  isActive: boolean;
  cash: number;
  holdingsValue: number;
  totalValue: number;
  hasActiveSession: boolean;
};

export type ManageStudentInput = {
  classroomCode: string;
  teacherPasscode?: string;
  teacherUserId?: string;
  username: string;
  action: 'reset' | 'deactivate' | 'activate';
};

export type ManageClassroomStudentsInput = {
  classroomCode: string;
  teacherPasscode?: string;
  teacherUserId?: string;
  action: 'reset-all' | 'restart-game';
};

export class StockGameError extends Error {
  status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

declare global {
  var __stockGameState: PersistedState | undefined;
  var __stockGameLeaderboardCache:
    | Map<string, LeaderboardCacheEntry>
    | undefined;
}
