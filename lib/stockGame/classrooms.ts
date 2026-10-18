import { isNeonConfigured } from '../neon';
import { DEFAULT_CLASSROOM_DURATION_DAYS, STARTING_CASH } from './config';
import { loadMemoryState } from './memoryState';
import {
  decodeNeonClassroom,
  fetchNeonClassroom,
  getInitializedNeonSql,
  withDurableNeon,
} from './neonSchema';
import { StockGameError } from './types';
import {
  getClassDurationDays,
  getClassStartingCash,
  nowIso,
  validateClassroomCode,
} from './validation';

// =============================================================================
// PUBLIC API
// =============================================================================

export async function ensureTeacherClassroom({
  classroomCode,
  teacherUserId,
  title,
  startingCash,
  durationDays,
}: {
  classroomCode: string;
  teacherUserId: string;
  title?: string;
  startingCash?: number;
  durationDays?: number;
}) {
  const normalizedCode = validateClassroomCode(classroomCode);

  if (isNeonConfigured()) {
    return withDurableNeon(async () => {
      const sql = await getInitializedNeonSql();

      const existing = await fetchNeonClassroom(normalizedCode);
      if (existing) {
        if (
          existing.ownerTeacherId &&
          existing.ownerTeacherId !== teacherUserId
        ) {
          throw new StockGameError(
            'Teacher is not authorized for this classroom.',
            403,
          );
        }

        const newStartingCash = startingCash ?? getClassStartingCash(existing);
        const newDurationDays = durationDays ?? getClassDurationDays(existing);
        const newTitle = title ?? existing.title ?? null;

        const rows = (await sql`
          UPDATE classrooms SET
            owner_teacher_id = ${teacherUserId},
            title = ${newTitle},
            starting_cash = ${newStartingCash},
            duration_days = ${newDurationDays},
            updated_at = NOW()
          WHERE code = ${normalizedCode}
          RETURNING code, teacher_passcode_hash, owner_teacher_id, title,
                    starting_cash, duration_days, created_at
        `) as Array<Record<string, unknown>>;
        return decodeNeonClassroom(rows[0]);
      }

      const rows = (await sql`
        INSERT INTO classrooms (
          code, owner_teacher_id, title, starting_cash, duration_days, created_at
        ) VALUES (
          ${normalizedCode},
          ${teacherUserId},
          ${title ?? null},
          ${startingCash ?? STARTING_CASH},
          ${durationDays ?? DEFAULT_CLASSROOM_DURATION_DAYS},
          NOW()
        )
        RETURNING code, teacher_passcode_hash, owner_teacher_id, title,
                  starting_cash, duration_days, created_at
      `) as Array<Record<string, unknown>>;
      return decodeNeonClassroom(rows[0]);
    });
  }

  // Memory mode
  const state = loadMemoryState();
  const existing = state.classrooms[normalizedCode];

  if (existing) {
    if (existing.ownerTeacherId && existing.ownerTeacherId !== teacherUserId) {
      throw new StockGameError(
        'Teacher is not authorized for this classroom.',
        403,
      );
    }

    state.classrooms[normalizedCode] = {
      ...existing,
      ownerTeacherId: teacherUserId,
      title: title ?? existing.title,
      startingCash: startingCash ?? getClassStartingCash(existing),
      durationDays: durationDays ?? getClassDurationDays(existing),
    };
    return state.classrooms[normalizedCode];
  }

  state.classrooms[normalizedCode] = {
    code: normalizedCode,
    ownerTeacherId: teacherUserId,
    title,
    startingCash: startingCash ?? STARTING_CASH,
    durationDays: durationDays ?? DEFAULT_CLASSROOM_DURATION_DAYS,
    createdAt: nowIso(),
  };
  return state.classrooms[normalizedCode];
}
