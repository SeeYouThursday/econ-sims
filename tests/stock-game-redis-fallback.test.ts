import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createNormalizedNeonMock } from './_helpers/normalized-neon-mock';

const CLASSROOM = process.env.STOCK_GAME_CLASSROOM_CODE ?? 'DEMO101';
const TEACHER_PASSCODE =
  process.env.STOCK_GAME_TEACHER_PASSCODE ?? 'teacher-demo';

describe('stock game Neon failure handling', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.doUnmock('@/lib/neon');
    vi.doUnmock('@/lib/redis');
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it('does not report student creation success when persistent storage is unavailable', async () => {
    vi.stubEnv('DATABASE_URL', 'postgres://example.test/db');
    vi.stubEnv('STOCK_GAME_PASSCODE_ENCRYPTION_KEY', 'test-passcode-secret');
    vi.stubEnv('POLYGON_API_KEY', 'test-key');

    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ results: [{ c: 100 }] }),
    } as Response);

    vi.doMock('@/lib/neon', () => ({
      isNeonConfigured: () => true,
      getNeonSql: vi.fn(() => {
        throw new Error('neon unavailable');
      }),
    }));

    const store = await import('../lib/stockGameStore');
    await store.__resetStockGameState();

    const studentsRoute = await import('../app/api/stock-game/students/route');
    const createRes = await studentsRoute.POST(
      new Request('http://localhost/api/stock-game/students', {
        method: 'POST',
        body: JSON.stringify({
          classroomCode: CLASSROOM,
          teacherPasscode: TEACHER_PASSCODE,
          username: 'fallback_01',
          studentPasscode: 'pass1234',
        }),
      }),
    );
    expect(createRes.status).toBe(503);
    await expect(createRes.json()).resolves.toEqual({
      error:
        'Persistent stock game storage is unavailable. Please try again shortly.',
    });
  });

  it('uses Neon for durable student creation and login even when Redis is unavailable', async () => {
    vi.stubEnv('DATABASE_URL', 'postgres://example.test/db');

    const { sql } = createNormalizedNeonMock();

    vi.doMock('@/lib/neon', () => ({
      isNeonConfigured: () => true,
      getNeonSql: vi.fn(() => sql),
    }));

    vi.doMock('@/lib/redis', () => ({
      isRedisConfigured: () => true,
      getRedisClient: vi.fn(async () => {
        throw new Error('redis unavailable');
      }),
    }));

    const store = await import('../lib/stockGameStore');
    await store.__resetStockGameState();

    const created = await store.createStudent({
      classroomCode: CLASSROOM,
      teacherPasscode: TEACHER_PASSCODE,
      username: 'neon_first_1',
      studentPasscode: 'pass1234',
    });
    expect(created.storage).toBe('neon');

    delete (globalThis as Record<string, unknown>).__stockGameState;

    const session = await store.loginStudent({
      classroomCode: CLASSROOM,
      username: 'neon_first_1',
      studentPasscode: 'pass1234',
    });

    expect(session.storage).toBe('neon');
    expect(session.username).toBe('neon_first_1');
    expect(session.token).toBeTypeOf('string');
  });
});
