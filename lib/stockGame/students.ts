import { randomUUID } from 'crypto';
import { isNeonConfigured } from '../neon';
import { SESSION_TTL_MS } from './config';
import { clearCachedLeaderboard } from './leaderboardCache';
import { getMemoryPortfolioSnapshot, loadMemoryState } from './memoryState';
import {
  fetchNeonClassroom,
  fetchNeonStudentByClassAndName,
  getInitializedNeonSql,
  recoverMissingStudentsFromAliasStoreNeon,
  withDurableNeon,
} from './neonSchema';
import {
  StockGameError,
  type ClassroomStudentSummary,
  type CreateStudentInput,
  type CreateStudentsBatchInput,
  type DeleteStudentInput,
  type ListStudentsInput,
  type ManageClassroomStudentsInput,
  type ManageStudentInput,
  type LoginInput,
  type Student,
} from './types';
import {
  assertClassroomIsActive,
  authorizeTeacher,
  getClassStartingCash,
  hashSecret,
  isStudentActive,
  makeClassAndUserKey,
  normalizeUsername,
  nowIso,
  validateClassroomCode,
  validatePasscode,
  validateUsername,
} from './validation';

// =============================================================================
// PUBLIC API
// =============================================================================

export async function createStudent(input: CreateStudentInput) {
  const classroomCode = validateClassroomCode(input.classroomCode);
  const teacherPasscode = input.teacherPasscode
    ? validatePasscode(input.teacherPasscode, 'Teacher passcode')
    : undefined;
  const username = validateUsername(input.username);
  const studentPasscode = validatePasscode(
    input.studentPasscode,
    'Student passcode',
  );
  const normalizedUser = normalizeUsername(username);

  if (isNeonConfigured()) {
    return withDurableNeon(async () => {
      const sql = await getInitializedNeonSql();
      const classroom = await fetchNeonClassroom(classroomCode);
      if (!classroom) {
        throw new StockGameError('Classroom was not found.', 404);
      }
      authorizeTeacher(classroom, teacherPasscode, input.teacherUserId);

      const classStartingCash = getClassStartingCash(classroom);
      const id = randomUUID();
      const createdAt = nowIso();

      try {
        await sql`
          INSERT INTO students (
            id, classroom_code, username, passcode_hash,
            is_active, starting_cash, created_at
          ) VALUES (
            ${id},
            ${classroomCode},
            ${normalizedUser},
            ${hashSecret(studentPasscode)},
            TRUE,
            ${classStartingCash},
            ${createdAt}
          )
        `;
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        if (message.includes('duplicate') || message.includes('unique')) {
          throw new StockGameError(
            'Username is already assigned in this classroom.',
            409,
          );
        }
        throw error;
      }

      await clearCachedLeaderboard(classroomCode);
      return {
        studentId: id,
        classroomCode,
        username: normalizedUser,
        studentPasscode,
        startingCash: classStartingCash,
        createdAt,
        storage: 'neon' as const,
      };
    });
  }

  const state = loadMemoryState();
  const classroom = state.classrooms[classroomCode];
  if (!classroom) {
    throw new StockGameError('Classroom was not found.', 404);
  }
  authorizeTeacher(classroom, teacherPasscode, input.teacherUserId);

  const classStartingCash = getClassStartingCash(classroom);
  const key = makeClassAndUserKey(classroomCode, username);
  if (state.studentsByClassAndName[key]) {
    throw new StockGameError(
      'Username is already assigned in this classroom.',
      409,
    );
  }

  const id = randomUUID();
  const student: Student = {
    id,
    classroomCode,
    username: normalizedUser,
    passcodeHash: hashSecret(studentPasscode),
    isActive: true,
    startingCash: classStartingCash,
    createdAt: nowIso(),
  };
  state.students[id] = student;
  state.studentsByClassAndName[key] = id;

  await clearCachedLeaderboard(classroomCode);
  return {
    studentId: id,
    classroomCode,
    username: normalizedUser,
    studentPasscode,
    startingCash: classStartingCash,
    createdAt: student.createdAt,
    storage: 'memory' as const,
  };
}

export async function createStudentsBatch(input: CreateStudentsBatchInput) {
  const classroomCode = validateClassroomCode(input.classroomCode);
  const teacherPasscode = input.teacherPasscode
    ? validatePasscode(input.teacherPasscode, 'Teacher passcode')
    : undefined;

  if (!Array.isArray(input.students) || input.students.length === 0) {
    throw new StockGameError('At least one student is required.');
  }
  if (input.students.length > 35) {
    throw new StockGameError('You can create up to 35 students at once.');
  }

  const normalizedStudents = input.students.map((entry) => ({
    username: validateUsername(entry.username),
    studentPasscode: validatePasscode(
      entry.studentPasscode,
      'Student passcode',
    ),
  }));

  const seenUsernames = new Set<string>();
  for (const entry of normalizedStudents) {
    if (seenUsernames.has(entry.username)) {
      throw new StockGameError(
        `Duplicate alias in bulk request: ${entry.username}`,
        409,
      );
    }
    seenUsernames.add(entry.username);
  }

  if (isNeonConfigured()) {
    return withDurableNeon(async () => {
      const sql = await getInitializedNeonSql();
      const classroom = await fetchNeonClassroom(classroomCode);
      if (!classroom) {
        throw new StockGameError('Classroom was not found.', 404);
      }
      authorizeTeacher(classroom, teacherPasscode, input.teacherUserId);

      const classStartingCash = getClassStartingCash(classroom);

      // Pre-check duplicates against existing rows.
      const existingRows = (await sql`
        SELECT username FROM students WHERE classroom_code = ${classroomCode}
      `) as Array<{ username: string }>;
      const existingUsernames = new Set(
        existingRows.map((r) => normalizeUsername(r.username)),
      );
      for (const entry of normalizedStudents) {
        if (existingUsernames.has(normalizeUsername(entry.username))) {
          throw new StockGameError(
            `Username is already assigned in this classroom: ${entry.username}`,
            409,
          );
        }
      }

      const createdAt = nowIso();
      const createdStudents = normalizedStudents.map((entry) => ({
        studentId: randomUUID(),
        classroomCode,
        username: normalizeUsername(entry.username),
        studentPasscode: entry.studentPasscode,
        startingCash: classStartingCash,
        createdAt,
      }));

      // Bulk insert via UNNEST.
      const ids = createdStudents.map((s) => s.studentId);
      const usernames = createdStudents.map((s) => s.username);
      const passcodeHashes = createdStudents.map((s) =>
        hashSecret(s.studentPasscode),
      );
      await sql`
        INSERT INTO students (
          id, classroom_code, username, passcode_hash,
          is_active, starting_cash, created_at
        )
        SELECT
          id, ${classroomCode}, username, passcode_hash,
          TRUE, ${classStartingCash}, ${createdAt}
        FROM UNNEST(
          ${ids}::text[],
          ${usernames}::text[],
          ${passcodeHashes}::text[]
        ) AS t(id, username, passcode_hash)
      `;

      await clearCachedLeaderboard(classroomCode);
      return {
        classroomCode,
        createdCount: createdStudents.length,
        students: createdStudents,
        storage: 'neon' as const,
      };
    });
  }

  const state = loadMemoryState();
  const classroom = state.classrooms[classroomCode];
  if (!classroom) {
    throw new StockGameError('Classroom was not found.', 404);
  }
  authorizeTeacher(classroom, teacherPasscode, input.teacherUserId);

  const classStartingCash = getClassStartingCash(classroom);
  for (const entry of normalizedStudents) {
    const key = makeClassAndUserKey(classroomCode, entry.username);
    if (state.studentsByClassAndName[key]) {
      throw new StockGameError(
        `Username is already assigned in this classroom: ${entry.username}`,
        409,
      );
    }
  }

  const createdAt = nowIso();
  const createdStudents = normalizedStudents.map((entry) => {
    const studentId = randomUUID();
    const student: Student = {
      id: studentId,
      classroomCode,
      username: normalizeUsername(entry.username),
      passcodeHash: hashSecret(entry.studentPasscode),
      isActive: true,
      startingCash: classStartingCash,
      createdAt,
    };
    state.students[studentId] = student;
    state.studentsByClassAndName[
      makeClassAndUserKey(classroomCode, entry.username)
    ] = studentId;
    return {
      studentId,
      classroomCode,
      username: normalizeUsername(entry.username),
      studentPasscode: entry.studentPasscode,
      startingCash: classStartingCash,
      createdAt,
    };
  });

  await clearCachedLeaderboard(classroomCode);
  return {
    classroomCode,
    createdCount: createdStudents.length,
    students: createdStudents,
    storage: 'memory' as const,
  };
}

export async function loginStudent(input: LoginInput) {
  const classroomCode = validateClassroomCode(input.classroomCode);
  const username = validateUsername(input.username);
  const studentPasscode = validatePasscode(
    input.studentPasscode,
    'Student passcode',
  );
  const normalizedUser = normalizeUsername(username);
  const expectedHash = hashSecret(studentPasscode);

  if (isNeonConfigured()) {
    return withDurableNeon(async () => {
      const sql = await getInitializedNeonSql();
      const classroom = await fetchNeonClassroom(classroomCode);
      if (!classroom) {
        throw new StockGameError('Classroom was not found.', 404);
      }
      assertClassroomIsActive(classroom);

      let student = await fetchNeonStudentByClassAndName(
        classroomCode,
        normalizedUser,
      );
      if (!student) {
        // Attempt recovery from the alias store, then retry once.
        await recoverMissingStudentsFromAliasStoreNeon(classroomCode);
        student = await fetchNeonStudentByClassAndName(
          classroomCode,
          normalizedUser,
        );
      }
      if (!student) {
        throw new StockGameError('Student account was not found.', 404);
      }
      if (student.passcodeHash !== expectedHash) {
        throw new StockGameError('Invalid username or passcode.', 401);
      }
      if (!isStudentActive(student)) {
        throw new StockGameError('Student account is inactive.', 403);
      }

      const token = randomUUID();
      const expiresAt = Date.now() + SESSION_TTL_MS;
      await sql`
        INSERT INTO sessions (token, student_id, classroom_code, expires_at)
        VALUES (${token}, ${student.id}, ${classroomCode}, ${expiresAt})
      `;

      return {
        token,
        expiresAt: new Date(expiresAt).toISOString(),
        studentId: student.id,
        classroomCode,
        username: student.username,
        storage: 'neon' as const,
      };
    });
  }

  const state = loadMemoryState();
  const key = makeClassAndUserKey(classroomCode, username);
  const studentId = state.studentsByClassAndName[key];
  if (!studentId) {
    throw new StockGameError('Student account was not found.', 404);
  }
  const student = state.students[studentId];
  if (!student || student.passcodeHash !== expectedHash) {
    throw new StockGameError('Invalid username or passcode.', 401);
  }
  const classroom = state.classrooms[classroomCode];
  if (!classroom) {
    throw new StockGameError('Classroom was not found.', 404);
  }
  assertClassroomIsActive(classroom);
  if (!isStudentActive(student)) {
    throw new StockGameError('Student account is inactive.', 403);
  }

  const token = randomUUID();
  state.sessions[token] = {
    token,
    studentId,
    classroomCode,
    expiresAt: Date.now() + SESSION_TTL_MS,
  };

  return {
    token,
    expiresAt: new Date(Date.now() + SESSION_TTL_MS).toISOString(),
    studentId,
    classroomCode,
    username: student.username,
    storage: 'memory' as const,
  };
}

export async function deleteStudent(input: DeleteStudentInput) {
  const classroomCode = validateClassroomCode(input.classroomCode);
  const teacherPasscode = input.teacherPasscode
    ? validatePasscode(input.teacherPasscode, 'Teacher passcode')
    : undefined;
  const username = validateUsername(input.username);
  const normalizedUser = normalizeUsername(username);

  if (isNeonConfigured()) {
    return withDurableNeon(async () => {
      const sql = await getInitializedNeonSql();
      const classroom = await fetchNeonClassroom(classroomCode);
      if (!classroom) {
        throw new StockGameError('Classroom was not found.', 404);
      }
      authorizeTeacher(classroom, teacherPasscode, input.teacherUserId);

      const rows = (await sql`
        DELETE FROM students
        WHERE classroom_code = ${classroomCode} AND username = ${normalizedUser}
        RETURNING id
      `) as Array<{ id: string }>;
      if (rows.length === 0) {
        throw new StockGameError('Student account was not found.', 404);
      }
      // Sessions and trades cascade via FK ON DELETE CASCADE.

      await clearCachedLeaderboard(classroomCode);
      return {
        classroomCode,
        username: normalizedUser,
        deleted: true,
        storage: 'neon' as const,
      };
    });
  }

  const state = loadMemoryState();
  const classroom = state.classrooms[classroomCode];
  if (!classroom) {
    throw new StockGameError('Classroom was not found.', 404);
  }
  authorizeTeacher(classroom, teacherPasscode, input.teacherUserId);

  const key = makeClassAndUserKey(classroomCode, username);
  const studentId = state.studentsByClassAndName[key];
  if (!studentId) {
    throw new StockGameError('Student account was not found.', 404);
  }
  delete state.studentsByClassAndName[key];
  delete state.students[studentId];
  for (const [token, session] of Object.entries(state.sessions)) {
    if (session.studentId === studentId) {
      delete state.sessions[token];
    }
  }
  state.trades = state.trades.filter((trade) => trade.studentId !== studentId);

  await clearCachedLeaderboard(classroomCode);
  return {
    classroomCode,
    username: normalizedUser,
    deleted: true,
    storage: 'memory' as const,
  };
}

export async function listStudentsForClassroom(input: ListStudentsInput) {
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

      // Cash and holdings both derive from the `trades` ledger added to each
      // student's own starting_cash (AGENTS.md §3). cash_deltas sums each
      // trade's signed cost, net_positions nets shares per symbol, and
      // holdings values the surviving positions at the classroom's last-known
      // market prices. All integer cents.
      //
      // Trades are scoped by student_id (via the students join), matching
      // fetchNeonStudentBalance and the trade gate. Scoping by
      // trades.classroom_code instead would rely on trades.classroom_code
      // always equalling students.classroom_code — true today, but enforced by
      // nothing, and a drift would make this roster disagree with the
      // student's own portfolio screen.
      const rows = (await sql`
        WITH classroom_students AS (
          SELECT id, username, is_active, starting_cash, created_at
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
        ),
        active_sessions AS (
          SELECT DISTINCT student_id FROM sessions
          WHERE classroom_code = ${classroomCode} AND expires_at >= ${Date.now()}
        )
        SELECT
          cs.id, cs.username, cs.is_active, cs.created_at,
          (cs.starting_cash + COALESCE(cd.delta, 0)) AS cash,
          COALESCE(h.holdings_value, 0) AS holdings_value,
          (cs.starting_cash + COALESCE(cd.delta, 0)
            + COALESCE(h.holdings_value, 0)) AS total_value,
          (a.student_id IS NOT NULL) AS has_active_session
        FROM classroom_students cs
        LEFT JOIN cash_deltas cd ON cd.student_id = cs.id
        LEFT JOIN holdings h ON h.student_id = cs.id
        LEFT JOIN active_sessions a ON a.student_id = cs.id
        ORDER BY cs.username ASC
      `) as Array<{
        id: string;
        username: string;
        is_active: boolean;
        cash: string | number;
        created_at: string;
        holdings_value: string | number;
        total_value: string | number;
        has_active_session: boolean;
      }>;

      const students: ClassroomStudentSummary[] = rows.map((row) => ({
        studentId: row.id,
        username: row.username,
        createdAt: new Date(row.created_at).toISOString(),
        isActive: Boolean(row.is_active),
        cash: Number(row.cash),
        holdingsValue: Number(row.holdings_value),
        totalValue: Number(row.total_value),
        hasActiveSession: Boolean(row.has_active_session),
      }));

      return {
        classroomCode,
        asOf: nowIso(),
        studentCount: students.length,
        students,
        piiIncluded: true,
        storage: 'neon' as const,
      };
    });
  }

  const state = loadMemoryState();
  const classroom = state.classrooms[classroomCode];
  if (!classroom) {
    throw new StockGameError('Classroom was not found.', 404);
  }
  authorizeTeacher(classroom, teacherPasscode, input.teacherUserId);

  const activeStudentIds = new Set(
    Object.values(state.sessions)
      .filter(
        (session) =>
          session.classroomCode === classroomCode &&
          session.expiresAt >= Date.now(),
      )
      .map((session) => session.studentId),
  );

  const students: ClassroomStudentSummary[] = Object.values(state.students)
    .filter((student) => student.classroomCode === classroomCode)
    .map((student) => {
      const portfolio = getMemoryPortfolioSnapshot(state, student);
      return {
        studentId: student.id,
        username: student.username,
        createdAt: student.createdAt,
        isActive: isStudentActive(student),
        cash: portfolio.cash,
        holdingsValue: portfolio.holdingsValue,
        totalValue: portfolio.totalValue,
        hasActiveSession: activeStudentIds.has(student.id),
      };
    })
    .sort((a, b) => a.username.localeCompare(b.username));

  return {
    classroomCode,
    asOf: nowIso(),
    studentCount: students.length,
    students,
    piiIncluded: true,
    storage: 'memory' as const,
  };
}

export async function manageStudent(input: ManageStudentInput) {
  const classroomCode = validateClassroomCode(input.classroomCode);
  const teacherPasscode = input.teacherPasscode
    ? validatePasscode(input.teacherPasscode, 'Teacher passcode')
    : undefined;
  const username = validateUsername(input.username);
  const normalizedUser = normalizeUsername(username);

  if (isNeonConfigured()) {
    return withDurableNeon(async () => {
      const sql = await getInitializedNeonSql();
      const classroom = await fetchNeonClassroom(classroomCode);
      if (!classroom) {
        throw new StockGameError('Classroom was not found.', 404);
      }
      authorizeTeacher(classroom, teacherPasscode, input.teacherUserId);

      const studentRows = (await sql`
        SELECT id, is_active FROM students
        WHERE classroom_code = ${classroomCode} AND username = ${normalizedUser}
        LIMIT 1
      `) as Array<{ id: string; is_active: boolean }>;
      const studentRow = studentRows[0];
      if (!studentRow) {
        throw new StockGameError('Student account was not found.', 404);
      }
      const studentId = studentRow.id;

      let isActive = Boolean(studentRow.is_active);

      if (input.action === 'reset') {
        // Clearing the ledger IS the reset: with no trades, each student's
        // derived balance returns to their own starting_cash snapshot.
        await sql`DELETE FROM sessions WHERE student_id = ${studentId}`;
        await sql`DELETE FROM trades WHERE student_id = ${studentId}`;
      } else if (input.action === 'deactivate') {
        await sql`
          UPDATE students SET is_active = FALSE, updated_at = NOW()
          WHERE id = ${studentId}
        `;
        await sql`DELETE FROM sessions WHERE student_id = ${studentId}`;
        isActive = false;
      } else if (input.action === 'activate') {
        await sql`
          UPDATE students SET is_active = TRUE, updated_at = NOW()
          WHERE id = ${studentId}
        `;
        isActive = true;
      }

      await clearCachedLeaderboard(classroomCode);
      return {
        classroomCode,
        username: normalizedUser,
        action: input.action,
        isActive,
        storage: 'neon' as const,
      };
    });
  }

  const state = loadMemoryState();
  const classroom = state.classrooms[classroomCode];
  if (!classroom) {
    throw new StockGameError('Classroom was not found.', 404);
  }
  authorizeTeacher(classroom, teacherPasscode, input.teacherUserId);

  const key = makeClassAndUserKey(classroomCode, username);
  const studentId = state.studentsByClassAndName[key];
  if (!studentId) {
    throw new StockGameError('Student account was not found.', 404);
  }
  const student = state.students[studentId];
  if (!student) {
    throw new StockGameError('Student account was not found.', 404);
  }

  if (input.action === 'reset') {
    // Clearing the ledger IS the reset — see the Neon branch above.
    for (const [token, session] of Object.entries(state.sessions)) {
      if (session.studentId === studentId) {
        delete state.sessions[token];
      }
    }
    state.trades = state.trades.filter(
      (trade) => trade.studentId !== studentId,
    );
  } else if (input.action === 'deactivate') {
    student.isActive = false;
    for (const [token, session] of Object.entries(state.sessions)) {
      if (session.studentId === studentId) {
        delete state.sessions[token];
      }
    }
  } else if (input.action === 'activate') {
    student.isActive = true;
  }

  await clearCachedLeaderboard(classroomCode);
  return {
    classroomCode,
    username: normalizedUser,
    action: input.action,
    isActive: isStudentActive(student),
    storage: 'memory' as const,
  };
}

export async function manageClassroomStudents(
  input: ManageClassroomStudentsInput,
) {
  const classroomCode = validateClassroomCode(input.classroomCode);
  const teacherPasscode = input.teacherPasscode
    ? validatePasscode(input.teacherPasscode, 'Teacher passcode')
    : undefined;
  if (input.action !== 'reset-all' && input.action !== 'restart-game') {
    throw new StockGameError('Unsupported classroom action.');
  }

  if (isNeonConfigured()) {
    return withDurableNeon(async () => {
      const sql = await getInitializedNeonSql();
      const classroom = await fetchNeonClassroom(classroomCode);
      if (!classroom) {
        throw new StockGameError('Classroom was not found.', 404);
      }
      authorizeTeacher(classroom, teacherPasscode, input.teacherUserId);

      // The classroom's CONFIGURED starting cash — i.e. what students created
      // from now on will be endowed with. It is not a claim about what any
      // existing student's balance now is: each student derives from their own
      // starting_cash snapshot, so after a mid-game edit to this setting the
      // two legitimately differ.
      const startingCash = getClassStartingCash(classroom);

      const studentCountRows = (await sql`
        SELECT COUNT(*)::int AS count FROM students WHERE classroom_code = ${classroomCode}
      `) as Array<{ count: number }>;
      const studentCount = studentCountRows[0]?.count ?? 0;

      // Clearing the ledger IS the reset: with no trades, every student's
      // derived balance returns to their own starting_cash snapshot.
      await sql`DELETE FROM sessions WHERE classroom_code = ${classroomCode}`;
      await sql`DELETE FROM trades WHERE classroom_code = ${classroomCode}`;

      let restartedAt: string | undefined;
      if (input.action === 'restart-game') {
        const newCreatedAt = nowIso();
        await sql`
          UPDATE classrooms
          SET created_at = ${newCreatedAt}, updated_at = NOW()
          WHERE code = ${classroomCode}
        `;
        await sql`DELETE FROM market_prices WHERE classroom_code = ${classroomCode}`;
        restartedAt = newCreatedAt;
      }

      await clearCachedLeaderboard(classroomCode);

      return {
        classroomCode,
        action: input.action,
        studentCount,
        startingCash,
        restartedAt,
        storage: 'neon' as const,
      };
    });
  }

  const state = loadMemoryState();
  const classroom = state.classrooms[classroomCode];
  if (!classroom) {
    throw new StockGameError('Classroom was not found.', 404);
  }
  authorizeTeacher(classroom, teacherPasscode, input.teacherUserId);

  // See the Neon branch: this is the classroom's configured starting cash,
  // not a statement about existing students' balances.
  const startingCash = getClassStartingCash(classroom);
  const studentIdsToReset = Object.values(state.students)
    .filter((student) => student.classroomCode === classroomCode)
    .map((student) => student.id);

  // Clearing the ledger IS the reset — see the Neon branch above.
  for (const [token, session] of Object.entries(state.sessions)) {
    if (session.classroomCode === classroomCode) {
      delete state.sessions[token];
    }
  }
  state.trades = state.trades.filter(
    (trade) => trade.classroomCode !== classroomCode,
  );

  let restartedAt: string | undefined;
  if (input.action === 'restart-game') {
    classroom.createdAt = nowIso();
    delete state.marketPricesByClass[classroomCode];
    restartedAt = classroom.createdAt;
  }

  await clearCachedLeaderboard(classroomCode);
  return {
    classroomCode,
    action: input.action,
    studentCount: studentIdsToReset.length,
    startingCash,
    restartedAt,
    storage: 'memory' as const,
  };
}
