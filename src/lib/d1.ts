import { ApiError } from "./http";

/**
 * D1's own overload guard, and the one retry worth making against it.
 *
 * Measured, not guessed: at 800 simultaneous connections to a database-backed route the worker's
 * log carries `D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second
 * window.` on every failure, while the same 800 connections against a route that touches no
 * database are all clean. So the ceiling is the database's per-10-second resource budget, not the
 * edge, not the isolate, and not the caller's sockets.
 *
 * Two things follow, and they are different:
 *
 * - a rejection is not a server bug, so it must not answer 500. It answers 503 with a time to come
 *   back, which a client can act on (see `errorResponse`).
 * - a rejection means the query never ran, so retrying it costs the database nothing it had not
 *   already refused. One retry, jittered, turns the tail of a burst into a success; more than one
 *   would spend the budget we are trying to protect.
 */
const OVERLOAD = /D1 DB is overloaded|too many resources consumed|database is overloaded/i;

export function isD1Overload(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return OVERLOAD.test(message);
}

/** One jittered retry. Deliberately short: the guard's window is ten seconds, and a client waiting
 *  that long should get the 503 and decide for itself. */
export async function retryOnOverload<T>(fn: () => Promise<T>, attempts = 2): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (!isD1Overload(error) || attempt === attempts - 1) throw error;
      const jitter = 60 + Math.floor(Math.random() * 140);
      await new Promise((resolve) => setTimeout(resolve, jitter));
    }
  }
  throw lastError;
}

/** The answer for a database that is momentarily over its budget. */
export function databaseBusy(retryAfterSeconds = 2): ApiError {
  return new ApiError("database_busy", 503, "السيرفر مشغول دلوقتي. جرّب تاني بعد لحظة.", {
    retry_after_seconds: retryAfterSeconds,
    retryable: true,
  });
}
