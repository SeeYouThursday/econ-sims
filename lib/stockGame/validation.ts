import { createHash } from 'crypto';
import { STARTING_CASH, DEFAULT_CLASSROOM_DURATION_DAYS } from './config';
import { StockGameError, type Classroom, type Student, type TradeSide } from './types';

export function nowIso() {
  return new Date().toISOString();
}

export function hashSecret(secret: string) {
  return createHash('sha256').update(secret).digest('hex');
}

export function normalizeClassroomCode(value: string) {
  return value.trim().toUpperCase();
}

export function normalizeUsername(value: string) {
  return value.trim().toLowerCase();
}

export function normalizeSymbol(value: string) {
  return value.trim().toUpperCase();
}

export function makeClassAndUserKey(classroomCode: string, username: string) {
  return `${classroomCode}::${normalizeUsername(username)}`;
}

export function isStudentActive(student: Student) {
  return student.isActive !== false;
}

export function validateUsername(username: string) {
  const trimmed = username.trim();
  if (trimmed.length < 3 || trimmed.length > 24) {
    throw new StockGameError('Username must be between 3 and 24 characters.');
  }

  if (!/^[a-zA-Z0-9_-]+$/.test(trimmed)) {
    throw new StockGameError(
      'Username can only include letters, numbers, underscores, and hyphens.',
    );
  }

  // FERPA/COPPA data minimization: enforce alias-like usernames, not real names.
  if (!/[0-9]/.test(trimmed)) {
    throw new StockGameError(
      'Use a student alias that includes at least one number (for example: student_01).',
    );
  }

  return trimmed;
}

export function validatePasscode(passcode: string, label: string) {
  const trimmed = passcode.trim();
  if (trimmed.length < 4 || trimmed.length > 64) {
    throw new StockGameError(`${label} must be between 4 and 64 characters.`);
  }
  return trimmed;
}

export function validateClassroomCode(code: string) {
  const normalized = normalizeClassroomCode(code);
  if (normalized.length < 3 || normalized.length > 16) {
    throw new StockGameError(
      'Classroom code must be between 3 and 16 characters.',
    );
  }

  if (!/^[A-Z0-9_-]+$/.test(normalized)) {
    throw new StockGameError(
      'Classroom code can only include letters, numbers, underscores, and hyphens.',
    );
  }

  return normalized;
}

export function getClassStartingCash(classroom?: Classroom | null) {
  return classroom?.startingCash ?? STARTING_CASH;
}

export function getClassDurationDays(classroom?: Classroom | null) {
  const durationDays = classroom?.durationDays;
  if (typeof durationDays !== 'number' || !Number.isFinite(durationDays)) {
    return DEFAULT_CLASSROOM_DURATION_DAYS;
  }

  return Math.max(1, Math.trunc(durationDays));
}

export function getClassroomEndsAtMs(classroom: Classroom) {
  const createdAtMs = Date.parse(classroom.createdAt);
  if (!Number.isFinite(createdAtMs)) {
    return null;
  }

  return createdAtMs + getClassDurationDays(classroom) * 24 * 60 * 60 * 1000;
}

export function assertClassroomIsActive(classroom: Classroom) {
  const endsAtMs = getClassroomEndsAtMs(classroom);
  if (endsAtMs !== null && endsAtMs <= Date.now()) {
    throw new StockGameError(
      'This classroom game has ended. Ask your teacher for help.',
      403,
    );
  }
}

export function assertSymbolFormat(symbol: string) {
  if (!/^[A-Z.\-]{1,10}$/.test(symbol)) {
    throw new StockGameError('Symbol format is invalid.');
  }
}

export function assertTradeSide(side: unknown): asserts side is TradeSide {
  if (side !== 'buy' && side !== 'sell') {
    throw new StockGameError('Trade side must be buy or sell.');
  }
}

export function assertPositiveShares(shares: number) {
  if (
    !Number.isFinite(shares) ||
    shares <= 0 ||
    !Number.isInteger(shares)
  ) {
    throw new StockGameError('Shares must be a positive whole number.');
  }
}

export function assertPositivePrice(price: number) {
  if (!Number.isFinite(price) || price <= 0 || !Number.isInteger(price)) {
    throw new StockGameError('Price must be a positive whole-cent value.');
  }
}

export function authorizeTeacher(
  classroom: Classroom,
  teacherPasscode?: string,
  teacherUserId?: string,
) {
  if (classroom.ownerTeacherId) {
    if (teacherUserId === classroom.ownerTeacherId) {
      return;
    }
    throw new StockGameError(
      'Teacher is not authorized for this classroom.',
      403,
    );
  }

  if (
    !teacherPasscode ||
    classroom.teacherPasscodeHash !== hashSecret(teacherPasscode)
  ) {
    throw new StockGameError('Invalid teacher passcode.', 401);
  }
}
