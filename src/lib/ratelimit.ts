import type { Env } from "../env";
import { errors } from "./http";

/**
 * Fixed-window request counters, kept in the Cache API rather than in D1.
 *
 * The reason is the free plan's arithmetic: D1 allows 100,000 rows written a day, and a counter
 * that lives in a table is one row write per request. That makes the API's daily request budget and
 * the database's write budget the same number, so a day of corpus work leaves nothing for the app
 * and every request fails. A cache write costs none of it.
 *
 * What is given up: the Cache API is per data centre, so a limit is per colo rather than global. A
 * single person's requests almost always land in one colo, so the per-user limits (6 a minute, 30 a
 * day) still mean what they say; only a determined attacker spread across colos could exceed them,
 * and the limits exist to stop hammering, not to enforce a quota. The one limit that must be global
 * is the assistant's daily cap, because it protects a shared model key, and that one stays in D1
 * (`enforceAssistantDailyCap`): it is written only on an assistant call, which is 200 rows a day at
 * most, and that path already costs real money.
 *
 * If the cache is unavailable the counter falls back to D1, so a request is never silently allowed
 * without being counted; that path costs a row write, which is why it is the exception.
 */
export async function enforceRateLimit(
  env: Env,
  bucket: string,
  subject: string,
  limit: number,
  windowSeconds = 60,
): Promise<void> {
  const windowStart = Math.floor(Date.now() / 1000 / windowSeconds) * windowSeconds;
  const retryAfter = windowStart + windowSeconds - Math.floor(Date.now() / 1000);
  const key = `${bucket}:${subject}`;
  // The test runtime starts a fresh cache for every request, so a counter kept there would read 1
  // every time and the limits would never fire. The suite counts in D1 to exercise the limits
  // themselves; the cache path is covered by a direct test that runs inside one request.
  const count =
    (env as unknown as { RATE_LIMIT_STORE?: string }).RATE_LIMIT_STORE === "d1"
      ? await bumpCounterInD1(env, key, windowStart)
      : await bumpCounter(env, key, windowStart, windowSeconds);
  if (count > limit) throw errors.rateLimited(retryAfter);
}

/** One increment of one fixed window. Returns the count after the increment. */
async function bumpCounter(env: Env, key: string, windowStart: number, windowSeconds: number): Promise<number> {
  try {
    const cache = caches.default;
    const url = `https://rate-limit.invalid/${encodeURIComponent(key)}/${windowStart}`;
    const hit = await cache.match(url);
    const previous = hit ? Number(await hit.text()) : 0;
    const count = (Number.isFinite(previous) ? previous : 0) + 1;
    // The stored value expires with its window, so an old window can never be read again even if
    // the key is reused, and the cache evicting it only means the window starts over early.
    await cache.put(
      url,
      new Response(String(count), {
        headers: { "cache-control": `max-age=${windowSeconds}`, "content-type": "text/plain" },
      }),
    );
    // Read it back: where the cache does not persist a write (the test runtime does not, and a colo
    // evicting under pressure would not), a counter that silently stays at 1 would disable the
    // limit altogether. Counting in D1 instead costs a row write, which is the lesser evil.
    const stored = await cache.match(url);
    if (!stored || Number(await stored.text()) !== count) {
      console.error("rate_limit_cache_not_persisted", key);
      return bumpCounterInD1(env, key, windowStart);
    }
    return count;
  } catch (error) {
    console.error("rate_limit_cache_failed", error instanceof Error ? error.message : "unknown");
    return bumpCounterInD1(env, key, windowStart);
  }
}

async function bumpCounterInD1(env: Env, key: string, windowStart: number): Promise<number> {
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1)
     ON CONFLICT(key, window_start) DO UPDATE SET count = count + 1
     RETURNING count`,
  )
    .bind(key, windowStart)
    .first<{ count: number }>();
  return row?.count ?? 1;
}
