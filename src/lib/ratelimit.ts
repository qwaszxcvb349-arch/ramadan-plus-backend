import type { Env } from "../env";
import { errors } from "./http";

/**
 * Fixed-window counter in D1. Cheap, atomic per statement, and honest about its limits:
 * it is per window, not a leaky bucket, so a burst at a window edge can reach 2x the limit.
 */
export async function enforceRateLimit(
  env: Env,
  bucket: string,
  subject: string,
  limit: number,
  windowSeconds = 60,
): Promise<void> {
  const windowStart = Math.floor(Date.now() / 1000 / windowSeconds) * windowSeconds;
  const key = `${bucket}:${subject}`;
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1)
     ON CONFLICT(key, window_start) DO UPDATE SET count = count + 1
     RETURNING count`,
  )
    .bind(key, windowStart)
    .first<{ count: number }>();
  const count = row?.count ?? 1;
  if (count > limit) throw errors.rateLimited(windowStart + windowSeconds - Math.floor(Date.now() / 1000));
}
