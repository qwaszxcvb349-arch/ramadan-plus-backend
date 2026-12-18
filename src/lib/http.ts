import type { Context } from "hono";
import type { ZodSchema } from "zod";

export class ApiError extends Error {
  constructor(
    public code: string,
    public status: number,
    message: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export const errors = {
  validation: (fields: Record<string, string> = {}) =>
    new ApiError("validation_failed", 400, "Request validation failed.", { fields }),
  unauthorized: (message = "Authentication required.") => new ApiError("unauthorized", 401, message),
  tokenExpired: () => new ApiError("token_expired", 401, "Access token expired."),
  forbidden: (message = "Not allowed.") => new ApiError("forbidden", 403, message),
  notFound: (message = "Not found.") => new ApiError("not_found", 404, message),
  /** A conflict the client can act on: `details` rides along so the app can offer the choices. */
  conflict: (message = "Conflict.", details?: Record<string, unknown>) => new ApiError("conflict", 409, message, details),
  rateLimited: (retryAfter: number) =>
    new ApiError("rate_limited", 429, "Too many requests.", { retry_after_seconds: retryAfter }),
  tooLarge: (message = "Payload too large.") => new ApiError("payload_too_large", 413, message),
  unsupportedType: (message = "Unsupported media type.") => new ApiError("unsupported_media_type", 415, message),
  internal: () => new ApiError("internal", 500, "Unexpected server error."),
  unavailable: (code: string, message: string) => new ApiError(code, 503, message),
  // A refusal whose code the client branches on. "Gone" is the honest status for a view-once item
  // that has been opened: the resource existed, it was consumed, and it will not come back.
  coded: (code: string, status: number, message: string) => new ApiError(code, status, message),
};

/**
 * The database refusing a write because the free plan's daily allowance is spent is not a bug in
 * the request and not something a client can fix by retrying immediately. It gets its own code and
 * a time to come back, so the app can say "try again later" instead of showing a crash, and so the
 * difference between this and a validation error is visible in the response rather than in the log.
 */
const D1_LIMIT = /exceeded D1'?s free tier|daily row (write|read) limit|database .* (size|limit)/i;

export function storageExhausted(message: string): { error: Record<string, unknown>; status: number } | null {
  if (!D1_LIMIT.test(message)) return null;
  const now = Date.now();
  const nextMidnightUtc = Math.ceil(now / 86_400_000) * 86_400_000;
  return {
    status: 503,
    error: {
      code: "storage_exhausted",
      message: "السيرفر مش قادر يسجّل دلوقتي. المشكلة مؤقتة وبترجع لوحدها، جرّب تاني بعد شوية.",
      retry_at: new Date(nextMidnightUtc).toISOString(),
      retryable: true,
    },
  };
}

export function errorResponse(c: Context, err: unknown) {
  if (err instanceof ApiError) {
    return c.json({ error: { code: err.code, message: err.message, ...err.extra } }, err.status as 400);
  }
  const message = err instanceof Error ? err.message : "unknown";
  // A write that fails its foreign key on an authenticated request means the account went away
  // between the lookup and the write: the account was deleted mid-request. That is "account
  // unavailable", not an unexpected server error, and the app already knows what to do with it.
  if (/FOREIGN KEY constraint failed/i.test(message) && c.get("authenticated" as never)) {
    console.error("account_gone_mid_request", message);
    return c.json({ error: { code: "unauthorized", message: "Account unavailable." } }, 401);
  }
  // The database refusing a query because it is momentarily over its ten-second budget is not a
  // server bug: it is a 503 with a time to come back, so a client backs off instead of showing an
  // error. Proven at 800 simultaneous connections, where every failure carried this message.
  if (/D1 DB is overloaded|too many resources consumed|database is overloaded/i.test(message)) {
    console.error("d1_overloaded", message);
    // Both forms: the standard header for anything that reads HTTP properly, and the field the app
    // already reads on every other retryable answer.
    return c.json(
      {
        error: {
          code: "database_busy",
          message: "السيرفر مشغول دلوقتي. جرّب تاني بعد لحظة.",
          retry_after_seconds: 2,
          retryable: true,
        },
      },
      503,
      { "retry-after": "2" },
    );
  }
  const exhausted = storageExhausted(message);
  if (exhausted) {
    console.error("d1_limit", message);
    return c.json({ error: exhausted.error }, exhausted.status as 503);
  }
  console.error("unhandled", message);
  return c.json({ error: { code: "internal", message: "Unexpected server error." } }, 500);
}

export async function parseJson<T>(c: Context, schema: ZodSchema<T>): Promise<T> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw errors.validation({ body: "Body must be valid JSON." });
  }
  const result = schema.safeParse(raw);
  if (!result.success) {
    const fields: Record<string, string> = {};
    for (const issue of result.error.issues) fields[issue.path.join(".") || "body"] = issue.message;
    throw errors.validation(fields);
  }
  return result.data;
}

export function parseQuery<T>(c: Context, schema: ZodSchema<T>): T {
  const raw = c.req.query();
  const result = schema.safeParse(raw);
  if (!result.success) {
    const fields: Record<string, string> = {};
    for (const issue of result.error.issues) fields[issue.path.join(".") || "query"] = issue.message;
    throw errors.validation(fields);
  }
  return result.data;
}

export interface Page<T> {
  items: T[];
  next_cursor: string | null;
}

export function encodeCursor(value: unknown): string {
  return btoa(JSON.stringify(value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeCursor(cursor: string | undefined): any | null {
  if (!cursor) return null;
  try {
    const padded = cursor.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((cursor.length + 3) % 4);
    return JSON.parse(atob(padded));
  } catch {
    throw errors.validation({ cursor: "Invalid cursor." });
  }
}

export const nowIso = () => new Date().toISOString();
export const isoAt = (ms: number) => new Date(ms).toISOString();
