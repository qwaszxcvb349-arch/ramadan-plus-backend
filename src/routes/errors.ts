import { Hono } from "hono";
import type { Context } from "hono";
import type { App } from "../types";
import { getUserById } from "../lib/auth";
import { sha256Hex, verifyJwt } from "../lib/crypto";
import { errors, nowIso } from "../lib/http";
import { newId } from "../lib/ids";
import { enforceRateLimit } from "../lib/ratelimit";

/**
 * The app's error log.
 *
 * The phone keeps a bounded queue (capped, repeats collapsed, credentials redacted, query strings
 * dropped) and posts it here. This route is deliberately forgiving about the shape, because the
 * only thing worse than an error nobody stored is a phone that cannot hand one over:
 *
 * - it takes a bare array, `{ "items": [...] }`, or one row on its own;
 * - it reads the field names the client uses and a few obvious synonyms, and keeps the whole body
 *   it was given in `raw`, so a field added later is stored before this route knows about it;
 * - it answers 202 with the client row ids it has taken, which is what lets the queue drop exactly
 *   what landed and keep the rest.
 *
 * It is open by design: the error worth having most is the one before sign-in. A bearer token is
 * used when it is there and valid, to attach the account, and never required.
 *
 * What keeps that from being a hole in the free tier's write budget: 200 rows a request, 128 KB a
 * request, 30 requests an hour per address, and a hard 5,000 rows a day across the whole table. Past
 * the daily cap the route still answers 202 and simply stores nothing, so the phone keeps its rows
 * and tries again later instead of losing them or showing the person an error about an error.
 */

const errorRoutes = new Hono<App>();

const MAX_ROWS = 200;
const MAX_BODY_BYTES = 128 * 1024;
const DAILY_ROW_CAP = 5_000;
const MESSAGE_LIMIT = 2_000;
const DETAIL_LIMIT = 8_000;
const SHORT_LIMIT = 120;
const RAW_LIMIT = 4_000;
const KINDS = new Set(["crash", "playback", "network", "other"]);

interface IncomingRow {
  kind: string;
  message: string | null;
  detail: string | null;
  app_version: string | null;
  platform: string | null;
  device: string | null;
  client_ts: string | null;
  client_id: string | null;
}

/** Cut to a limit rather than reject: an error must not be lost because its message was long. */
function clip(value: unknown, limit: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text) return null;
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function pick(row: Record<string, unknown>, names: string[]): unknown {
  for (const name of names) {
    const value = row[name];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return undefined;
}

/** A device is often an object; store it as text without caring about its keys. */
function asText(value: unknown, limit: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return clip(value, limit);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return clip(JSON.stringify(value), limit);
  } catch {
    return null;
  }
}

interface PreparedRow extends IncomingRow {
  /** The row exactly as the client sent it, so a field this route does not know is still kept. */
  raw: string;
}

function normaliseRow(raw: unknown): PreparedRow | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const kindText = (clip(pick(row, ["kind", "type", "category"]), SHORT_LIMIT) ?? "other").toLowerCase();
  const message =
    clip(pick(row, ["message", "title", "error", "exception"]), MESSAGE_LIMIT) ??
    clip(pick(row, ["detail", "stack", "trace", "stacktrace"]), MESSAGE_LIMIT);
  const detail = clip(pick(row, ["detail", "stack", "trace", "stacktrace", "context"]), DETAIL_LIMIT);
  const clientId = asText(pick(row, ["client_id", "clientId", "row_id", "local_id", "id"]), SHORT_LIMIT);
  // A row with neither a message nor anything else identifying is not worth a row write.
  if (!message && !detail) return null;
  return {
    raw: JSON.stringify(raw).slice(0, RAW_LIMIT),
    kind: KINDS.has(kindText) ? kindText : "other",
    message,
    detail,
    app_version: clip(pick(row, ["app_version", "appVersion", "version"]), SHORT_LIMIT),
    platform: clip(pick(row, ["platform", "os"]), SHORT_LIMIT),
    device: asText(pick(row, ["device", "device_model", "deviceModel"]), SHORT_LIMIT * 2),
    client_ts: clip(pick(row, ["client_ts", "clientTs", "timestamp", "ts", "occurred_at"]), 40),
    client_id: clientId,
  };
}

/**
 * The account, when the request carries a usable token. Never a reason to refuse the report: an
 * expired token is exactly the kind of state a person is in when something breaks.
 */
async function optionalUser(c: Context<App>): Promise<string | null> {
  const header = c.req.header("authorization") ?? "";
  if (!header.toLowerCase().startsWith("bearer ")) return null;
  const token = header.slice(7).trim();
  if (!token) return null;
  const payload = await verifyJwt(token, c.env.JWT_SECRET);
  if (!payload || payload.exp * 1000 < Date.now()) return null;
  const user = await getUserById(c.env, payload.sub);
  return user && !user.is_suspended ? user.id : null;
}

/** Hash of the address, salted with the deployment secret: tells phones apart, keeps no address. */
async function hashIp(c: Context<App>): Promise<string | null> {
  const ip = c.req.header("cf-connecting-ip");
  if (!ip) return null;
  return (await sha256Hex(`${ip}:${c.env.JWT_SECRET}`)).slice(0, 32);
}

errorRoutes.post("/errors", async (c) => {
  const declared = Number(c.req.header("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw errors.tooLarge("Error reports are limited to 128 KB a request.");
  }
  const text = await c.req.text();
  if (text.length > MAX_BODY_BYTES) throw errors.tooLarge("Error reports are limited to 128 KB a request.");

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw errors.validation({ body: "Body must be valid JSON." });
  }

  const list: unknown[] = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as any).items)
      ? ((parsed as any).items as unknown[])
      : [parsed];

  const rows = list.map(normaliseRow).filter((row): row is PreparedRow => row !== null).slice(0, MAX_ROWS);
  const overLimit = Math.max(0, list.length - MAX_ROWS);

  const userId = await optionalUser(c);
  const ipHash = await hashIp(c);
  await enforceRateLimit(c.env, "client-errors", ipHash ?? userId ?? "unknown", 30, 3600);

  if (rows.length === 0) {
    return c.json({ accepted: 0, duplicates: 0, dropped: overLimit, ids: [] as string[] }, 202);
  }

  const now = nowIso();
  const dayStart = new Date(Math.floor(Date.now() / 86_400_000) * 86_400_000).toISOString();
  const stored = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM client_errors WHERE received_at >= ?`)
    .bind(dayStart)
    .first<{ n: number }>();
  const room = DAILY_ROW_CAP - (stored?.n ?? 0);
  if (room <= 0) {
    // Deliberately not an error: the phone must keep its queue and try later, not lose it.
    return c.json(
      {
        accepted: 0,
        duplicates: 0,
        dropped: rows.length + overLimit,
        ids: [] as string[],
        reason: "daily_cap",
      },
      202,
    );
  }

  const taken = rows.slice(0, room);

  const keys = await Promise.all(
    taken.map(async (row) => (row.client_id ? await sha256Hex(`${userId ?? "anon"}:${row.client_id}`) : null)),
  );

  const batch = taken.map((row, index) =>
    c.env.DB.prepare(
      `INSERT OR IGNORE INTO client_errors
         (id, user_id, client_id, dedupe_key, kind, message, detail, app_version, platform, device,
          client_ts, ip_hash, raw, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      newId(),
      userId,
      row.client_id,
      keys[index],
      row.kind,
      row.message,
      row.detail,
      row.app_version,
      row.platform,
      row.device,
      row.client_ts,
      ipHash,
      row.raw,
      now,
    ),
  );

  const results = await c.env.DB.batch(batch);
  const accepted = results.reduce((sum, result) => sum + (result.meta?.changes ?? 0), 0);
  const duplicates = taken.length - accepted;

  // Every row id the client sent is echoed back, whether it was new or already stored: from the
  // queue's side both mean "this one landed, drop it".
  return c.json(
    {
      accepted,
      duplicates,
      dropped: overLimit + (rows.length - taken.length),
      ids: taken.map((row) => row.client_id).filter((id): id is string => !!id),
    },
    202,
  );
});

/**
 * Reading them back, for the developer side only, with the same service token the self-heal routes
 * use. No app holds it, so no app can read anybody's errors.
 */
errorRoutes.get("/errors", async (c) => {
  const expected = c.env.SELF_HEAL_TOKEN;
  if (!expected) throw errors.unavailable("error_log_disabled", "The error log is not readable on this deployment.");
  const header = c.req.header("authorization") ?? "";
  const provided = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  if (!provided || provided !== expected) throw errors.unauthorized("Invalid service token.");

  const limit = Math.min(Math.max(Number(c.req.query("limit") ?? "50") || 50, 1), 200);
  const kind = c.req.query("kind");
  const since = c.req.query("since");
  const filters: string[] = [];
  const values: unknown[] = [];
  if (kind) {
    filters.push("kind = ?");
    values.push(kind);
  }
  if (since) {
    filters.push("received_at >= ?");
    values.push(since);
  }
  const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
  const rows = await c.env.DB.prepare(
    `SELECT id, user_id, kind, message, detail, app_version, platform, device, client_ts, received_at
       FROM client_errors ${where} ORDER BY received_at DESC LIMIT ?`,
  )
    .bind(...values, limit)
    .all<any>();

  const counts = await c.env.DB.prepare(
    `SELECT kind, COUNT(*) AS n FROM client_errors ${where} GROUP BY kind ORDER BY n DESC`,
  )
    .bind(...values)
    .all<any>();

  return c.json({ items: rows.results ?? [], by_kind: counts.results ?? [], limit });
});

export default errorRoutes;
