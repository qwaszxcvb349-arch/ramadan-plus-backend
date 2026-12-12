import { Hono } from "hono";
import type { Context } from "hono";
import type { App } from "../types";
import type { Env } from "../env";
import { getUserById } from "../lib/auth";
import { sha256Hex, verifyJwt } from "../lib/crypto";
import { errors, nowIso } from "../lib/http";
import { newId } from "../lib/ids";
import { enforceRateLimit } from "../lib/ratelimit";

/**
 * The app's error log.
 *
 * The phone keeps a bounded queue of its own failures and posts it here. The shape the app actually
 * sends is the one this route is built around:
 *
 *   { "client": "ramadan-plus-android", "install": "<uuid>", "device": "android 14 · ...",
 *     "events": [ { "at": 1765572000000, "kind": "playback", "message": "…", "count": 3,
 *                   "detail": "surah=2 ayah=255 …" } ] }
 *
 * and two things about it decide the contract:
 *
 * - `count` is the app's collapse of repeats inside ten minutes. It is the only record of how often
 *   something actually failed, so it is stored, not folded into the text.
 * - an event carries no id. The app's own identity for a row is `kind + "|" + message`, which is
 *   unique inside its queue because repeats collapse. That is the key it gets back, so it can drop
 *   exactly the rows the server has and keep the rest.
 *
 * The route still takes a bare array, `{ "items": [...] }` or one row on its own, because those were
 * the first shapes written for it and a phone in the field may be running an older build.
 *
 * It is open by design: the error worth having most is the one from before sign-in. A bearer token
 * is used when it is there and valid, to attach the account, and never required.
 *
 * What keeps that from being a hole in the free tier's write budget: 200 rows and 128 KB a request,
 * 30 requests an hour per address, and a hard 5,000 rows a day across the table. Past the daily cap
 * the route still answers 202 and stores nothing, so the phone keeps its rows and tries again later.
 *
 * A retry of the same event stores nothing twice: the dedupe key is the install, the signature and
 * the event's own timestamp. A later recurrence has a later timestamp, so it becomes its own row and
 * the history stays.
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

interface PreparedRow {
  /** The row exactly as the client sent it, so a field this route does not know is still kept. */
  raw: string;
  client_id: string | null;
  kind: string;
  message: string | null;
  detail: string | null;
  app_version: string | null;
  platform: string | null;
  device: string | null;
  client_ts: string | null;
  /** The value to echo back for this row, in the client's own terms. */
  at: string | number | null;
  count: number;
  /** `kind|message`, the app's own row identity. */
  signature: string | null;
  /** True when the row arrived with no usable kind and was stored as `other` rather than refused. */
  coerced: boolean;
  install_id: string | null;
  client_name: string | null;
}

function clip(value: unknown, limit: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text) return null;
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

/** Keeps the client's exact words: the signature it acknowledges by is built from them. */
function verbatim(value: unknown, limit: number): string | null {
  if (typeof value !== "string") return null;
  if (!value) return null;
  return value.length > limit ? value.slice(0, limit) : value;
}

function pick(row: Record<string, unknown>, names: string[]): unknown {
  for (const name of names) {
    const value = row[name];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return undefined;
}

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

function signatureOf(kind: string, message: string | null): string | null {
  if (!message) return null;
  return `${kind}|${message}`;
}

/** One element of the app's `events` array, kept as the app means it. */
function fromEvent(event: unknown, envelope: { install: string | null; client: string | null; device: string | null }): PreparedRow | null {
  if (!event || typeof event !== "object" || Array.isArray(event)) return null;
  const row = event as Record<string, unknown>;
  const rawKind = verbatim(pick(row, ["kind", "type"]), 40);
  // A malformed client must not lose its data, so a missing kind is stored as `other` - and counted
  // as coerced in the answer, so `accepted` keeps meaning what it says.
  const kind = rawKind ?? "other";
  const message = verbatim(pick(row, ["message", "title", "error"]), MESSAGE_LIMIT);
  const detail = verbatim(pick(row, ["detail", "stack", "trace", "stacktrace", "context"]), DETAIL_LIMIT);
  if (!message && !detail) return null;
  const atValue = pick(row, ["at", "timestamp", "ts"]);
  const at = typeof atValue === "number" ? atValue : typeof atValue === "string" ? atValue : null;
  const count = Math.min(Math.max(Math.trunc(Number(pick(row, ["count", "occurrences", "hits"]) ?? 1)) || 1, 1), 100_000);
  return {
    raw: JSON.stringify(event).slice(0, RAW_LIMIT),
    // The app generates a random id per row and acknowledges only rows whose own id comes back.
    // It is echoed exactly as sent; only an absurdly long one is cut, and a real one is a uuid.
    client_id: asText(pick(row, ["id", "client_id", "clientId", "row_id"]), 200),
    kind,
    message,
    detail,
    app_version: null,
    platform: null,
    device: envelope.device,
    client_ts: typeof at === "number" ? new Date(at).toISOString() : typeof at === "string" ? at : null,
    at,
    count,
    signature: signatureOf(kind, message),
    coerced: rawKind === null,
    install_id: envelope.install,
    client_name: envelope.client,
  };
}

/** A row in one of the other shapes: a bare array, `{items:[...]}`, or a single row object. */
function fromLooseRow(raw: unknown): PreparedRow | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const kindText = (clip(pick(row, ["kind", "type", "category"]), SHORT_LIMIT) ?? "other").toLowerCase();
  const kind = KINDS.has(kindText) ? kindText : "other";
  const coerced = !KINDS.has(kindText);
  const message = clip(pick(row, ["message", "title", "error", "exception"]), MESSAGE_LIMIT) ?? clip(pick(row, ["detail", "stack", "trace", "stacktrace"]), MESSAGE_LIMIT);
  const detail = clip(pick(row, ["detail", "stack", "trace", "stacktrace", "context"]), DETAIL_LIMIT);
  if (!message && !detail) return null;
  const clientId = asText(pick(row, ["client_id", "clientId", "row_id", "local_id", "id"]), SHORT_LIMIT);
  const atValue = pick(row, ["client_ts", "clientTs", "timestamp", "ts", "occurred_at"]);
  return {
    raw: JSON.stringify(row).slice(0, RAW_LIMIT),
    client_id: clientId,
    kind,
    message,
    detail,
    app_version: clip(pick(row, ["app_version", "appVersion", "version"]), SHORT_LIMIT),
    platform: clip(pick(row, ["platform", "os"]), SHORT_LIMIT),
    device: asText(pick(row, ["device", "device_model", "deviceModel"]), SHORT_LIMIT * 2),
    client_ts: clip(atValue, 40),
    at: typeof atValue === "number" || typeof atValue === "string" ? atValue : null,
    count: 1,
    signature: signatureOf(kind, message),
    coerced,
    install_id: clip(pick(row, ["install", "install_id", "installId"]), 64),
    client_name: clip(pick(row, ["client"]), SHORT_LIMIT),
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

  const body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  const isEnvelope = !!body && Array.isArray(body.events);
  const list: unknown[] = Array.isArray(parsed)
    ? parsed
    : body && Array.isArray(body.items)
      ? (body.items as unknown[])
      : isEnvelope
        ? (body!.events as unknown[])
        : [parsed];

  const headerInstall = c.req.header("x-error-install") ?? null;
  const envelope = {
    install: clip(body?.install, 64) ?? clip(headerInstall, 64),
    client: clip(body?.client, SHORT_LIMIT) ?? clip(c.req.header("x-error-client"), SHORT_LIMIT),
    device: clip(body?.device, SHORT_LIMIT * 2),
  };

  const mapped = list
    .slice(0, MAX_ROWS)
    .map((item) => (isEnvelope ? fromEvent(item, envelope) : fromLooseRow(item)));
  const rows = mapped.filter((row): row is PreparedRow => row !== null);
  const overLimit = Math.max(0, list.length - MAX_ROWS);

  // An envelope whose events all failed to parse is a contract mismatch, not an empty batch. Saying
  // 400 keeps the rows on the phone; answering 2xx would let the app delete errors it never stored.
  if (isEnvelope && list.length > 0 && rows.length === 0) {
    throw errors.validation({ events: "No event in this batch carried a message or a detail." });
  }

  const userId = await optionalUser(c);
  const ipHash = await hashIp(c);
  await enforceRateLimit(c.env, "client-errors", ipHash ?? userId ?? "unknown", 30, 3600);

  if (rows.length === 0) {
    return c.json({ accepted: 0, duplicates: 0, coerced: 0, dropped: overLimit, ids: [] as string[], ack: [] as unknown[] }, 202);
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
      { accepted: 0, duplicates: 0, coerced: 0, dropped: rows.length + overLimit, ids: [] as string[], ack: [] as unknown[], reason: "daily_cap" },
      202,
    );
  }

  const taken = rows.slice(0, room);
  // The same event again is the same row: install, the app's own signature, and the event's time.
  // A recurrence later carries a later time, so it is its own row and the history survives.
  const keys = await Promise.all(
    taken.map(async (row) => {
      // One event, one row, whichever way the client identifies it: per install when the app sent
      // its own row id (a retry of a lost response must not double-store), otherwise the signature
      // and the event's time.
      if (row.install_id) {
        return sha256Hex(`${row.install_id}:${row.client_id ?? `${row.signature ?? row.message ?? ""}:${row.at ?? "noat"}`}`);
      }
      if (row.client_id) return sha256Hex(`${userId ?? "anon"}:${row.client_id}`);
      return sha256Hex(`${row.signature ?? row.message ?? ""}:${row.at ?? "noat"}`);
    }),
  );

  const batch = taken.map((row, index) =>
    c.env.DB.prepare(
      `INSERT OR IGNORE INTO client_errors
         (id, user_id, client_id, dedupe_key, install_id, client_name, kind, message, detail,
          app_version, platform, device, client_ts, occurrence_count, ip_hash, raw, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      newId(),
      userId,
      row.client_id,
      keys[index],
      row.install_id,
      row.client_name,
      row.kind,
      row.message,
      row.detail,
      row.app_version,
      row.platform,
      row.device,
      row.client_ts,
      row.count,
      ipHash,
      row.raw,
      now,
    ),
  );

  const results = await c.env.DB.batch(batch);
  const accepted = results.reduce((sum, result) => sum + (result.meta?.changes ?? 0), 0);
  const duplicates = taken.length - accepted;

  // Everything the server now holds, in the client's own terms. The app drops exactly these and
  // keeps the rest: a row that did not land (over the limit, past the daily cap) is not in here.
  // The id the client sent, when it sent one; otherwise the app's own kind|message key.
  const ack = taken.map((row) => ({
    id: row.client_id ?? row.signature,
    signature: row.signature,
    at: row.at,
    ...(row.coerced ? { coerced: true } : {}),
  }));
  return c.json(
    {
      accepted,
      duplicates,
      // Rows stored with a kind this route had to substitute. Accepted is still the count stored;
      // this is how many of them were not well formed.
      coerced: taken.filter((row) => row.coerced).length,
      dropped: overLimit + (rows.length - taken.length),
      ids: ack.map((item) => item.id).filter((value): value is string => !!value),
      ack,
    },
    202,
  );
});

/**
 * Keep 30 days of the error log, but never delete the last row of a failure that is still happening.
 *
 * The rows that matter are the ones still arriving: a bug that has been failing every day for two
 * months is the one worth having, and a plain "older than 30 days" delete would take its oldest
 * evidence while leaving a signature the app no longer sends. So an old row goes only when a newer
 * row with the same `kind` and `message` exists. That leaves exactly one row per signature, forever,
 * and prunes the rest.
 *
 * Runs from the scheduled handler; returns how many rows went, so the number is logged rather than
 * assumed.
 */
export async function purgeOldClientErrors(env: Env, days = 30): Promise<number> {
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
  const result = await env.DB.prepare(
    `DELETE FROM client_errors
      WHERE received_at < ?1
        AND EXISTS (
          SELECT 1 FROM client_errors newer
           WHERE newer.kind = client_errors.kind
             AND COALESCE(newer.message, '') = COALESCE(client_errors.message, '')
             AND newer.received_at > client_errors.received_at
        )`,
  )
    .bind(cutoff)
    .run();
  return result.meta?.changes ?? 0;
}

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
    `SELECT id, user_id, install_id, client_name, kind, message, detail, app_version, platform,
            device, client_ts, occurrence_count, received_at
       FROM client_errors ${where} ORDER BY received_at DESC LIMIT ?`,
  )
    .bind(...values, limit)
    .all<any>();

  const counts = await c.env.DB.prepare(
    `SELECT kind, COUNT(*) AS rows, SUM(occurrence_count) AS hits, COUNT(DISTINCT install_id) AS installs
       FROM client_errors ${where} GROUP BY kind ORDER BY hits DESC`,
  )
    .bind(...values)
    .all<any>();

  return c.json({ items: rows.results ?? [], by_kind: counts.results ?? [], limit });
});

export default errorRoutes;
