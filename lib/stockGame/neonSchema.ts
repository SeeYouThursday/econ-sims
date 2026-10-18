import { randomUUID } from 'crypto';
import { getNeonSql, isNeonConfigured } from '../neon';
import { decryptRecoverablePasscode } from '../passcodeCipher';
import { STARTING_CASH } from './config';
import {
  StockGameError,
  type Classroom,
  type Student,
  type StudentBalance,
} from './types';
import { hashSecret, normalizeClassroomCode, normalizeUsername, nowIso } from './validation';

// Module-scoped so vi.resetModules() resets it for tests; serverless cold
// starts re-init it naturally.
let neonInitialized = false;
let hasLoggedNeonFallback = false;

function logNeonFallback(message: string, error?: unknown) {
  if (hasLoggedNeonFallback) {
    return;
  }

  hasLoggedNeonFallback = true;
  if (error) {
    console.error(message, error);
    return;
  }

  console.error(message);
}

// =============================================================================
// NEON MODE — normalized tables, targeted queries
// =============================================================================

export async function ensureNormalizedTables() {
  if (neonInitialized) {
    return;
  }

  const sql = getNeonSql();

  // Keep in sync with migrations/001-initial-schema.sql, which is the same
  // schema in reviewable form. Money columns are BIGINT cents (AGENTS.md §3).
  await sql`
    CREATE TABLE IF NOT EXISTS classrooms (
      code TEXT PRIMARY KEY,
      teacher_passcode_hash TEXT,
      owner_teacher_id TEXT,
      title TEXT,
      starting_cash BIGINT,
      duration_days INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;

  // No cash/positions columns — balances are derived from the `trades` ledger
  // (AGENTS.md §3); see fetchNeonStudentBalance(). `starting_cash` is the
  // student's opening endowment, copied from the classroom at creation and
  // never updated: it seeds the derivation, so editing the classroom's
  // starting cash later must not rewrite existing students' balances.
  await sql`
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
    )
  `;

  // CREATE TABLE IF NOT EXISTS cannot add a column to a table that already
  // exists, so a database created before starting_cash existed would be
  // missing it — and every balance query would then fail as an opaque 503 via
  // withDurableNeon. Add it explicitly, idempotently. Pre-existing students
  // are backfilled from their classroom (the best available value, same
  // choice recoverMissingStudentsFromAliasStoreNeon makes), then the column
  // is tightened to NOT NULL. All three statements are no-ops once applied.
  await sql`ALTER TABLE students ADD COLUMN IF NOT EXISTS starting_cash BIGINT`;
  await sql`
    UPDATE students s
    SET starting_cash = COALESCE(c.starting_cash, ${STARTING_CASH})
    FROM classrooms c
    WHERE c.code = s.classroom_code AND s.starting_cash IS NULL
  `;
  await sql`ALTER TABLE students ALTER COLUMN starting_cash SET NOT NULL`;

  await sql`
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      classroom_code TEXT NOT NULL REFERENCES classrooms(code) ON DELETE CASCADE,
      expires_at BIGINT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;

  await sql`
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
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS market_prices (
      classroom_code TEXT NOT NULL REFERENCES classrooms(code) ON DELETE CASCADE,
      symbol TEXT NOT NULL,
      price BIGINT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (classroom_code, symbol)
    )
  `;

  await sql`CREATE INDEX IF NOT EXISTS idx_students_classroom ON students(classroom_code)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_sessions_student ON sessions(student_id)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_sessions_classroom ON sessions(classroom_code)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_trades_classroom_executed ON trades(classroom_code, executed_at DESC)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_trades_student_executed ON trades(student_id, executed_at DESC)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_trades_classroom_symbol ON trades(classroom_code, symbol)`;
  // Serves the balance aggregates: the roster and leaderboard queries scan one
  // classroom's trades grouped by student, which keeps those scans
  // per-classroom rather than table-wide as concurrent classrooms grow.
  await sql`CREATE INDEX IF NOT EXISTS idx_trades_classroom_student ON trades(classroom_code, student_id)`;

  await ensureSeedClassroomNeon();
  await purgeExpiredNeonData();

  neonInitialized = true;
}

async function ensureSeedClassroomNeon() {
  const code = normalizeClassroomCode(
    process.env.STOCK_GAME_CLASSROOM_CODE ?? 'DEMO101',
  );
  const teacherPasscode =
    process.env.STOCK_GAME_TEACHER_PASSCODE ?? 'teacher-demo';

  const sql = getNeonSql();
  await sql`
    INSERT INTO classrooms (code, teacher_passcode_hash, created_at)
    VALUES (${code}, ${hashSecret(teacherPasscode)}, NOW())
    ON CONFLICT (code) DO NOTHING
  `;
}

async function purgeExpiredNeonData() {
  const now = Date.now();
  const sql = getNeonSql();
  // Only expired sessions are purged. Trades are never deleted by age: they
  // are the ledger every balance is derived from, so dropping old rows would
  // silently rewrite students' cash and positions.
  await sql`DELETE FROM sessions WHERE expires_at < ${now}`;
}

export async function recoverMissingStudentsFromAliasStoreNeon(
  classroomCode: string,
) {
  // Only invoked when a student is unexpectedly missing — rebuilds from
  // stock_game_student_aliases (which holds encrypted recoverable passcodes).
  const sql = getNeonSql();

  let aliasRows: Array<Record<string, unknown>> = [];
  try {
    aliasRows = (await sql`
      SELECT classroom_code, username, student_passcode_encrypted, is_active, created_at
      FROM stock_game_student_aliases
      WHERE classroom_code = ${classroomCode}
    `) as Array<Record<string, unknown>>;
  } catch {
    return;
  }

  if (aliasRows.length === 0) return;

  // A recovered student gets the classroom's current starting cash as their
  // endowment — the best available value, since their original one is gone
  // with the student row we are rebuilding.
  const classroomRows = (await sql`
    SELECT starting_cash FROM classrooms WHERE code = ${classroomCode} LIMIT 1
  `) as Array<{ starting_cash: number | null }>;
  const startingCash = classroomRows[0]?.starting_cash ?? STARTING_CASH;

  for (const row of aliasRows) {
    const username =
      typeof row.username === 'string' ? normalizeUsername(row.username) : '';
    const encryptedPasscode =
      typeof row.student_passcode_encrypted === 'string'
        ? row.student_passcode_encrypted
        : null;
    const createdAt =
      typeof row.created_at === 'string'
        ? row.created_at
        : new Date(String(row.created_at ?? nowIso())).toISOString();
    const isActive = Boolean(row.is_active);

    if (!username || !encryptedPasscode) continue;

    const passcode = decryptRecoverablePasscode(encryptedPasscode);
    if (!passcode) continue;

    // A recovered student starts with no trades, which derives to their
    // starting cash and empty positions.
    await sql`
      INSERT INTO students (
        id, classroom_code, username, passcode_hash, is_active,
        starting_cash, created_at
      ) VALUES (
        ${randomUUID()},
        ${classroomCode},
        ${username},
        ${hashSecret(passcode)},
        ${isActive},
        ${startingCash},
        ${createdAt}
      )
      ON CONFLICT (classroom_code, username) DO NOTHING
    `;
  }
}

// ---- Neon row decoders ----

export function decodeNeonClassroom(row: Record<string, unknown>): Classroom {
  return {
    code: String(row.code),
    teacherPasscodeHash:
      row.teacher_passcode_hash == null
        ? undefined
        : String(row.teacher_passcode_hash),
    ownerTeacherId:
      row.owner_teacher_id == null ? undefined : String(row.owner_teacher_id),
    title: row.title == null ? undefined : String(row.title),
    startingCash:
      row.starting_cash == null ? undefined : Number(row.starting_cash),
    durationDays:
      row.duration_days == null ? undefined : Number(row.duration_days),
    createdAt: new Date(String(row.created_at)).toISOString(),
  };
}

export function decodeNeonStudent(row: Record<string, unknown>): Student {
  return {
    id: String(row.id),
    classroomCode: String(row.classroom_code),
    username: String(row.username),
    passcodeHash: String(row.passcode_hash),
    isActive: row.is_active == null ? true : Boolean(row.is_active),
    startingCash: Number(row.starting_cash),
    createdAt: new Date(String(row.created_at)).toISOString(),
  };
}

/**
 * Decodes the balance aggregate below. Positions arrive as a JSONB object (or
 * a JSON string, depending on driver settings); zero/negative holdings are
 * already filtered out in SQL, but we re-apply the guard so a hand-written
 * caller can't reintroduce them.
 */
function decodeNeonBalance(row: Record<string, unknown>): StudentBalance {
  const positionsRaw = row.positions;
  let positions: Record<string, number> = {};
  if (typeof positionsRaw === 'string') {
    try {
      positions = JSON.parse(positionsRaw) as Record<string, number>;
    } catch {
      positions = {};
    }
  } else if (positionsRaw && typeof positionsRaw === 'object') {
    positions = positionsRaw as Record<string, number>;
  }

  const normalized: Record<string, number> = {};
  for (const [symbol, shares] of Object.entries(positions)) {
    const count = Number(shares);
    if (Number.isFinite(count) && count > 0) {
      normalized[symbol] = count;
    }
  }

  return {
    startingCash: Number(row.starting_cash),
    cash: Number(row.cash),
    positions: normalized,
  };
}

/**
 * Derives one student's cash and positions from their own opening endowment
 * plus the `trades` ledger (AGENTS.md §3 — balances are never stored). Returns
 * null when the student row does not exist.
 *
 * Everything stays integer cents: shares (INT) * price (BIGINT cents) is
 * exact, and starting_cash is BIGINT cents. Note this reads
 * students.starting_cash, NOT classrooms.starting_cash — see the Student type
 * for why the endowment is snapshotted per student.
 */
export async function fetchNeonStudentBalance(
  studentId: string,
): Promise<StudentBalance | null> {
  const sql = getNeonSql();
  const rows = (await sql`
    WITH cash_total AS (
      SELECT s.starting_cash,
             s.starting_cash
               + COALESCE(SUM(
                   CASE WHEN t.side = 'buy'
                     THEN -(t.shares::bigint * t.price)
                     ELSE t.shares::bigint * t.price
                   END
                 ), 0) AS cash
      FROM students s
      LEFT JOIN trades t ON t.student_id = s.id
      WHERE s.id = ${studentId}
      GROUP BY s.starting_cash
    ),
    net_positions AS (
      SELECT symbol,
             SUM(CASE WHEN side = 'buy' THEN shares ELSE -shares END) AS net_shares
      FROM trades
      WHERE student_id = ${studentId}
      GROUP BY symbol
    )
    SELECT
      (SELECT starting_cash FROM cash_total) AS starting_cash,
      (SELECT cash FROM cash_total) AS cash,
      COALESCE(
        (SELECT jsonb_object_agg(symbol, net_shares)
         FROM net_positions WHERE net_shares > 0),
        '{}'::jsonb
      ) AS positions
  `) as Array<Record<string, unknown>>;

  // cash is NULL only when the student row is missing (cash_total is empty).
  if (!rows[0] || rows[0].cash == null) {
    return null;
  }

  return decodeNeonBalance(rows[0]);
}

export async function fetchNeonClassroom(
  classroomCode: string,
): Promise<Classroom | null> {
  const sql = getNeonSql();
  const rows = (await sql`
    SELECT code, teacher_passcode_hash, owner_teacher_id, title,
           starting_cash, duration_days, created_at
    FROM classrooms
    WHERE code = ${classroomCode}
    LIMIT 1
  `) as Array<Record<string, unknown>>;
  return rows[0] ? decodeNeonClassroom(rows[0]) : null;
}

export async function fetchNeonStudentById(
  studentId: string,
): Promise<Student | null> {
  const sql = getNeonSql();
  const rows = (await sql`
    SELECT id, classroom_code, username, passcode_hash, is_active,
           starting_cash, created_at
    FROM students
    WHERE id = ${studentId}
    LIMIT 1
  `) as Array<Record<string, unknown>>;
  return rows[0] ? decodeNeonStudent(rows[0]) : null;
}

export async function fetchNeonStudentByClassAndName(
  classroomCode: string,
  username: string,
): Promise<Student | null> {
  const sql = getNeonSql();
  const rows = (await sql`
    SELECT id, classroom_code, username, passcode_hash, is_active,
           starting_cash, created_at
    FROM students
    WHERE classroom_code = ${classroomCode} AND username = ${username}
    LIMIT 1
  `) as Array<Record<string, unknown>>;
  return rows[0] ? decodeNeonStudent(rows[0]) : null;
}

export async function fetchNeonMarketPrices(
  classroomCode: string,
): Promise<Record<string, number>> {
  const sql = getNeonSql();
  const rows = (await sql`
    SELECT symbol, price FROM market_prices
    WHERE classroom_code = ${classroomCode}
  `) as Array<{ symbol: string; price: string | number }>;
  const result: Record<string, number> = {};
  for (const row of rows) {
    result[row.symbol] = Number(row.price);
  }
  return result;
}

export async function getInitializedNeonSql() {
  await ensureNormalizedTables();
  return getNeonSql();
}

export async function withDurableNeon<T>(
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof StockGameError) {
      throw error;
    }
    logNeonFallback('Neon operation failed', error);
    throw new StockGameError(
      'Persistent stock game storage is unavailable. Please try again shortly.',
      503,
    );
  }
}

export async function resetNeonSchemaState() {
  neonInitialized = false;
  hasLoggedNeonFallback = false;

  if (!isNeonConfigured()) {
    return;
  }

  try {
    const sql = getNeonSql();
    await sql`DELETE FROM trades`;
    await sql`DELETE FROM sessions`;
    await sql`DELETE FROM market_prices`;
    await sql`DELETE FROM students`;
    await sql`DELETE FROM classrooms`;
  } catch {
    // Ignore reset failures in tests/dev.
  }
}
