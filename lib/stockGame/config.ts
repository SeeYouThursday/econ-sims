// All money values in this module are integer cents (AGENTS.md §3).
// 1_000_000 cents = $10,000 default starting cash.
export const STARTING_CASH = 1_000_000;
export const DEFAULT_CLASSROOM_DURATION_DAYS = 30;
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
export const LEADERBOARD_TTL_MS = 60 * 1000;
export const LEADERBOARD_KEY_PREFIX = 'econ-sims:stock-game:leaderboard';

// Default interval is 12h: the Polygon plan in use returns end-of-day data
// only, so intraday refreshes are wasted quota. Calls are throttled to stay
// under the 5-calls/minute limit (~13s between symbol fetches).
export const DEFAULT_PRICE_REFRESH_INTERVAL_MS = 12 * 60 * 60 * 1000;
export const DEFAULT_PRICE_REFRESH_THROTTLE_MS = 13_000;

function readPositiveNumberEnv(name: string, fallback: number) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return parsed;
}

export function getPriceRefreshIntervalMs() {
  return readPositiveNumberEnv(
    'STOCK_PRICE_REFRESH_INTERVAL_MS',
    DEFAULT_PRICE_REFRESH_INTERVAL_MS,
  );
}

export function getPriceRefreshThrottleMs() {
  return readPositiveNumberEnv(
    'STOCK_PRICE_REFRESH_THROTTLE_MS',
    DEFAULT_PRICE_REFRESH_THROTTLE_MS,
  );
}
