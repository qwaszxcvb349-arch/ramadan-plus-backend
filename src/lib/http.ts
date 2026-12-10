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
  conflict: (message = "Conflict.") => new ApiError("conflict", 409, message),
  rateLimited: (retryAfter: number) =>
    new ApiError("rate_limited", 429, "Too many requests.", { retry_after_seconds: retryAfter }),
  tooLarge: (message = "Payload too large.") => new ApiError("payload_too_large", 413, message),
  unsupportedType: (message = "Unsupported media type.") => new ApiError("unsupported_media_type", 415, message),
  internal: () => new ApiError("internal", 500, "Unexpected server error."),
  unavailable: (code: string, message: string) => new ApiError(code, 503, message),
};

export function errorResponse(c: Context, err: unknown) {
  if (err instanceof ApiError) {
    return c.json({ error: { code: err.code, message: err.message, ...err.extra } }, err.status as 400);
  }
  console.error("unhandled", err instanceof Error ? err.message : "unknown");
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
