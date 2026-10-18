-- Migration: 001-initial-schema.sql
--
-- The authoritative schema for the stock-game tables. This file replaces the
-- earlier 001-normalize-stock-game-state / 002-money-as-cents pair: those
-- existed to carry a legacy single-JSONB-row database forward (dollars ->
-- cents, JSONB -> normalized tables). No deployment needs that path any more,
-- so the intermediate states are gone and this is the end state.
--
-- Idempotent and safe to re-run: every statement is CREATE ... IF NOT EXISTS.
-- The application also creates these tables lazily on first Neon connection
-- (see ensureNormalizedTables() in lib/stockGame/neonSchema.ts), so applying
-- this file is optional — it exists so the schema can be reviewed and created
-- in one place without booting the app.
--
-- IMPORTANT, IF YOU ADD A COLUMN LATER: `CREATE TABLE IF NOT EXISTS` is a
-- no-op against a table that already exists, so neither this file nor the lazy
-- DDL can evolve a deployed schema. A database created before the new column
-- will simply lack it, and the resulting insert error is swallowed by
-- withDurableNeon() and surfaced as a generic 503 "Persistent stock game
-- storage is unavailable" — easy to misdiagnose. Adding a column therefore
-- needs an explicit ALTER applied by hand (there is no migration runner in
-- this repo), or a drop-and-recreate of the affected tables.
--
-- TWO INVARIANTS THIS SCHEMA ENCODES
--
-- 1. Money is integer cents, never floating point (AGENTS.md section 3).
--    Every monetary column is BIGINT holding cents: 1000000 = $10,000.00.
--
-- 2. Student balances are DERIVED from the `trades` ledger, never stored
--    (AGENTS.md section 3: "Portfolio balances must be derived from a
--    transactions table. Do not use a single editable balance column.").
--    There is deliberately no students.cash or students.positions column:
--
--      cash      = students.starting_cash
--                  + SUM(buy ? -(shares * price) : shares * price)
--      positions = per-symbol SUM(buy ? shares : -shares), dropping <= 0
--
--    Note the endowment comes from students.starting_cash, NOT
--    classrooms.starting_cash. The per-student copy is written once at
--    creation and never updated. If the derivation read the classroom's
--    current value instead, a teacher editing a classroom's starting cash
--    would retroactively rewrite the balances of students who had already
--    traded, and could drive them negative.
--
--    The canonical single-student query is fetchNeonStudentBalance() in
--    lib/stockGame/neonSchema.ts; computeMemoryStudentBalance() in
--    lib/stockGame/memoryState.ts is the in-memory mirror of the same math.
--
--    COROLLARY: `trades` rows must never be deleted by age. Pruning the ledger
--    would silently rewrite students' cash and positions. Only expired
--    `sessions` are purged (see purgeExpiredNeonData()). Deleting a student's
--    trades is exactly how a teacher-initiated "reset" works, which is why
--    reset needs no balance write of its own.
--
-- Teacher-side tables (stock_game_teachers, stock_game_classrooms) and the
-- student alias table (stock_game_student_aliases) are NOT defined here; they
-- are created lazily by lib/teacherStore.ts and lib/studentAliasStore.ts,
-- which own their schemas.

CREATE TABLE IF NOT EXISTS classrooms (
  code TEXT PRIMARY KEY,
  teacher_passcode_hash TEXT,
  owner_teacher_id TEXT,
  title TEXT,
  starting_cash BIGINT,
  duration_days INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Identity, status, and the opening endowment. See invariant 2 above: no
-- cash, no positions. starting_cash is write-once at creation.
CREATE TABLE IF NOT EXISTS students (
  id TEXT PRIMARY KEY,
  classroom_code TEXT NOT NULL REFERENCES classrooms(code) ON DELETE CASCADE,
  username TEXT NOT NULL,
  passcode_hash TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  starting_cash BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (classroom_code, username)
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  classroom_code TEXT NOT NULL REFERENCES classrooms(code) ON DELETE CASCADE,
  expires_at BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- The ledger. Append-only in normal operation: the only deletes are a
-- teacher reset (per student or per classroom) and FK cascades.
CREATE TABLE IF NOT EXISTS trades (
  id TEXT PRIMARY KEY,
  classroom_code TEXT NOT NULL REFERENCES classrooms(code) ON DELETE CASCADE,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  shares INTEGER NOT NULL,
  price BIGINT NOT NULL,
  quote_as_of TEXT NOT NULL,
  executed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS market_prices (
  classroom_code TEXT NOT NULL REFERENCES classrooms(code) ON DELETE CASCADE,
  symbol TEXT NOT NULL,
  price BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (classroom_code, symbol)
);

-- Brings a database created before students.starting_cash existed up to the
-- shape above; a no-op otherwise. CREATE TABLE IF NOT EXISTS cannot add a
-- column to an existing table, and without this every balance query on such a
-- database fails as an opaque 503. Pre-existing students are backfilled from
-- their classroom's configured starting cash before the column is tightened.
ALTER TABLE students ADD COLUMN IF NOT EXISTS starting_cash BIGINT;
UPDATE students s
  SET starting_cash = COALESCE(c.starting_cash, 1000000)
  FROM classrooms c
  WHERE c.code = s.classroom_code AND s.starting_cash IS NULL;
ALTER TABLE students ALTER COLUMN starting_cash SET NOT NULL;

CREATE INDEX IF NOT EXISTS idx_students_classroom ON students(classroom_code);
CREATE INDEX IF NOT EXISTS idx_sessions_student ON sessions(student_id);
CREATE INDEX IF NOT EXISTS idx_sessions_classroom ON sessions(classroom_code);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_trades_classroom_executed ON trades(classroom_code, executed_at DESC);
CREATE INDEX IF NOT EXISTS idx_trades_student_executed ON trades(student_id, executed_at DESC);
CREATE INDEX IF NOT EXISTS idx_trades_classroom_symbol ON trades(classroom_code, symbol);

-- Serves the balance aggregates: the roster and leaderboard queries scan one
-- classroom's trades grouped by student, and the per-student balance query
-- filters on student_id. Keeps those scans per-classroom rather than
-- table-wide as the number of concurrent classrooms grows.
CREATE INDEX IF NOT EXISTS idx_trades_classroom_student ON trades(classroom_code, student_id);
