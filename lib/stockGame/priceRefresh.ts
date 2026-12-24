import { getNeonSql } from '../neon';
import { fetchLatestClosePriceCents } from '../polygonPrices';
import { getPriceRefreshIntervalMs, getPriceRefreshThrottleMs } from './config';

// Per-classroom timestamp of the last market_prices refresh from Polygon.
// `placeTrade` writes a fresh price for the traded symbol, but holdings in
// other symbols would otherwise display whatever was last persisted. The
// refresh below pulls the current quote for every symbol stored in
// `market_prices` for the classroom, gated on this timestamp so the work runs
// at most every PRICE_REFRESH_INTERVAL_MS. `inFlightPriceRefresh` dedupes
// concurrent refreshes for the same classroom.
const lastPriceRefreshAt = new Map<string, number>();
const inFlightPriceRefresh = new Map<string, Promise<void>>();

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/**
 * Refreshes `market_prices` for every symbol stored against `classroomCode`,
 * gated by an in-memory TTL so the work runs at most once per
 * STOCK_PRICE_REFRESH_INTERVAL_MS (default 12h, matching Polygon end-of-day
 * data). Concurrent callers for the same classroom share a single in-flight
 * Promise. Polygon calls are issued sequentially with a throttle
 * (STOCK_PRICE_REFRESH_THROTTLE_MS, default 13s) so an N-symbol classroom
 * cannot burst past the 5-calls/minute plan limit.
 *
 * Callers should NOT `await` this — kicking off the refresh from a read path
 * must not block the response. The TTL is set only on successful completion,
 * so a function instance that dies mid-refresh will simply re-attempt on the
 * next read instead of returning silently-stale data forever.
 *
 * Failures are swallowed: a missing key, a Polygon outage, or a transient
 * fetch error must not break the read path — readers fall back to the stored
 * price.
 */
export async function refreshClassroomMarketPricesIfStale(
  classroomCode: string,
) {
  const interval = getPriceRefreshIntervalMs();
  if (interval === 0) return;

  const last = lastPriceRefreshAt.get(classroomCode) ?? 0;
  if (Date.now() - last < interval) return;

  // Dedupe gate. The `get` here and the `set` below must run synchronously
  // before any `await` in this function — otherwise two concurrent callers
  // could both clear this check and start parallel refreshes, doubling
  // Polygon usage and breaching the 5/min rate limit. Keep them in the same
  // sync block.
  const inFlight = inFlightPriceRefresh.get(classroomCode);
  if (inFlight) {
    await inFlight;
    return;
  }

  const throttleMs = getPriceRefreshThrottleMs();

  const work = (async () => {
    try {
      const sql = getNeonSql();
      const rows = (await sql`
        SELECT symbol FROM market_prices WHERE classroom_code = ${classroomCode}
      `) as Array<{ symbol: string }>;

      for (let i = 0; i < rows.length; i++) {
        // Throttle between (not before) calls so a one-symbol classroom
        // refresh completes immediately.
        if (i > 0 && throttleMs > 0) await sleep(throttleMs);

        const quote = await fetchLatestClosePriceCents(rows[i].symbol);
        if (!quote) continue;

        await sql`
          INSERT INTO market_prices (classroom_code, symbol, price, updated_at)
          VALUES (${classroomCode}, ${rows[i].symbol}, ${quote.price}, NOW())
          ON CONFLICT (classroom_code, symbol) DO UPDATE SET
            price = EXCLUDED.price,
            updated_at = NOW()
        `;
      }

      lastPriceRefreshAt.set(classroomCode, Date.now());
    } catch (error) {
      console.warn('Market price refresh failed', { classroomCode, error });
    } finally {
      inFlightPriceRefresh.delete(classroomCode);
    }
  })();

  inFlightPriceRefresh.set(classroomCode, work);
}

/**
 * Test-only: await any in-flight market-price refresh. Production code never
 * awaits the refresh (it is fired off `void`-style from the read path); tests
 * use this to deterministically observe its side effects.
 */
export async function __waitForPendingPriceRefresh(classroomCode?: string) {
  if (classroomCode) {
    const work = inFlightPriceRefresh.get(classroomCode);
    if (work) await work;
    return;
  }
  await Promise.all(Array.from(inFlightPriceRefresh.values()));
}

export function resetPriceRefreshState() {
  lastPriceRefreshAt.clear();
  inFlightPriceRefresh.clear();
}
