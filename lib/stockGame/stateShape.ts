import { STARTING_CASH } from './config';
import { makeClassAndUserKey } from './validation';
import type { PersistedState, Student } from './types';

export function createEmptyState(): PersistedState {
  return {
    classrooms: {},
    students: {},
    studentsByClassAndName: {},
    sessions: {},
    trades: [],
    marketPricesByClass: {},
  };
}

export function ensureStockGameStateShape(state: PersistedState) {
  if (!state.classrooms) state.classrooms = {};
  if (!state.students) state.students = {};
  if (!state.studentsByClassAndName) state.studentsByClassAndName = {};
  if (!state.sessions) state.sessions = {};
  if (!state.trades) state.trades = [];
  if (!state.marketPricesByClass) state.marketPricesByClass = {};

  const rebuiltIndex: Record<string, string> = {};
  for (const student of Object.values(state.students)) {
    if (!student?.id || !student?.username || !student?.classroomCode) {
      continue;
    }
    rebuiltIndex[makeClassAndUserKey(student.classroomCode, student.username)] =
      student.id;
    // State held on globalThis survives module reloads, so a student created
    // before startingCash existed would derive NaN cash. Repair it here.
    if (typeof student.startingCash !== 'number') {
      student.startingCash = STARTING_CASH;
    }
  }
  state.studentsByClassAndName = rebuiltIndex;
}

export function stripLegacyStudentPasscodes(state: PersistedState) {
  for (const student of Object.values(state.students)) {
    if ('studentPasscode' in student) {
      delete (student as Student & { studentPasscode?: string })
        .studentPasscode;
    }
  }
}
