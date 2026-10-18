import { getRedisClient, isRedisConfigured } from '../redis';
import { LEADERBOARD_KEY_PREFIX, LEADERBOARD_TTL_MS } from './config';
import type { LeaderboardResponse } from './types';

export function getMemoryLeaderboardCache() {
  if (!globalThis.__stockGameLeaderboardCache) {
    globalThis.__stockGameLeaderboardCache = new Map();
  }

  return globalThis.__stockGameLeaderboardCache;
}

function leaderboardCacheKey(classroomCode: string) {
  return `${LEADERBOARD_KEY_PREFIX}:${classroomCode}`;
}

export async function getCachedLeaderboard(classroomCode: string) {
  if (!isRedisConfigured()) {
    const cached = getMemoryLeaderboardCache().get(classroomCode);
    if (cached && cached.expiresAt > Date.now()) {
      return { ...cached.data, source: 'cache' as const };
    }
    if (cached) {
      getMemoryLeaderboardCache().delete(classroomCode);
    }
    return null;
  }

  let redis = null;
  try {
    redis = await getRedisClient();
  } catch {
    redis = null;
  }
  if (!redis) return null;

  let raw: string | null = null;
  try {
    raw = await redis.get(leaderboardCacheKey(classroomCode));
  } catch {
    raw = null;
  }
  if (!raw) return null;

  try {
    const data = JSON.parse(raw) as LeaderboardResponse;
    return { ...data, source: 'cache' as const };
  } catch {
    return null;
  }
}

export async function setCachedLeaderboard(data: LeaderboardResponse) {
  if (!isRedisConfigured()) {
    getMemoryLeaderboardCache().set(data.classroomCode, {
      expiresAt: Date.now() + LEADERBOARD_TTL_MS,
      data,
    });
    return;
  }

  let redis = null;
  try {
    redis = await getRedisClient();
  } catch {
    redis = null;
  }
  if (!redis) return;

  try {
    await redis.setEx(
      leaderboardCacheKey(data.classroomCode),
      Math.ceil(LEADERBOARD_TTL_MS / 1000),
      JSON.stringify(data),
    );
  } catch {
    // Cache failure should not block the request path.
  }
}

export async function clearCachedLeaderboard(classroomCode: string) {
  if (!isRedisConfigured()) {
    getMemoryLeaderboardCache().delete(classroomCode);
    return;
  }

  let redis = null;
  try {
    redis = await getRedisClient();
  } catch {
    redis = null;
  }
  if (!redis) return;

  try {
    await redis.del(leaderboardCacheKey(classroomCode));
  } catch {
    // Cache invalidation failure should not block updates.
  }
}
