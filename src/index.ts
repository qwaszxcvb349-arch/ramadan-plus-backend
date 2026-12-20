import { Hono } from "hono";
import type { App } from "./types";
import type { Env } from "./env";
import { errorResponse, errors } from "./lib/http";
import { auth, requireAuth, serializeMe } from "./lib/auth";
import { verifyJwt } from "./lib/crypto";
import authRoutes from "./routes/auth";
import phoneAuthRoutes from "./routes/phone-auth";
import whatsappRoutes from "./routes/whatsapp";
import meRoutes from "./routes/me";
import socialRoutes from "./routes/social";
import chatRoutes from "./routes/chat";
import callRoutes, { expireStaleCalls } from "./routes/calls";
import mediaRoutes from "./routes/media";
import giftRoutes from "./routes/gifts";
import pointRoutes from "./routes/points";
import groupRoutes, { fireDueGroupReminders } from "./routes/groups";
import worshipRoutes from "./routes/worship";
import radioRoutes from "./routes/radio";
import notificationRoutes from "./routes/notifications";
import assistantRoutes, { askOnce, workersAiModels } from "./routes/assistant";
import referenceRoutes from "./routes/references";
import selfHealRoutes from "./routes/selfheal";
import statusRoutes from "./routes/statuses";
import errorRoutes, { purgeOldClientErrors } from "./routes/errors";
import { purgeExpiredMessages, purgeExpiredPins, purgeExpiredViewOnce } from "./routes/chat";
import pushRoutes from "./routes/push";
import channelRoutes, { channelLandingPage } from "./routes/channels";
import adminRoutes from "./routes/admin";
import contactsRoutes from "./routes/contacts";
import backupRoutes from "./routes/backup";
import { purgeExpiredStatuses } from "./routes/statuses";
import { POINT_VALUES, awardPoints, evaluateBadges, getPointsSummary } from "./domain/points";
import { evaluateRewards } from "./domain/rewards";
import { DEED_BY_ID } from "./domain/deeds";
import { ensureAssignments } from "./routes/worship";
import { parseJson } from "./lib/http";
import { z } from "zod";
import { enforceRateLimit } from "./lib/ratelimit";
import { notify } from "./lib/notify";

export { Inbox } from "./durable/inbox";
export { CallRelay } from "./durable/call-relay";

const app = new Hono<App>();

app.onError((err, c) => errorResponse(c, err));

/**
 * CORS, because the app is a page on its own host and the API is on another.
 *
 * Only the origins named here are answered, and the answer echoes the origin back rather than
 * sending `*`: a token in the wrong page's hands is still the user's token, so the API does not
 * invite every site on the internet to call it. Bearer tokens, no cookies, so no credentials flag.
 */
const DEFAULT_APP_ORIGINS = [
  "https://ramadan-plus.hmoo-al-king.workers.dev",
  "http://localhost:8080",
  "http://127.0.0.1:8080",
];

/**
 * The account's own workers.dev space is allowed as a whole, because the app and the API are
 * siblings there and a preview build gets its own hostname. Everything else must be named.
 */
function originPermitted(origin: string, allowed: Set<string>): boolean {
  if (allowed.has(origin)) return true;
  try {
    const host = new URL(origin).hostname;
    return host === "hmoo-al-king.workers.dev" || host.endsWith(".hmoo-al-king.workers.dev");
  } catch {
    return false;
  }
}

app.use("/v1/*", async (c, next) => {
  return corsAndContinue(c, next);
});

app.use("/api/*", async (c, next) => {
  return corsAndContinue(c, next);
});

async function corsAndContinue(c: any, next: any) {
  const origin = c.req.header("origin");
  const extra = (c.env.APP_ORIGINS ?? "").split(",").map((o: string) => o.trim()).filter(Boolean);
  const allowed = new Set([...DEFAULT_APP_ORIGINS, ...extra]);
  const permit = origin !== undefined && originPermitted(origin, allowed);
  const corsHeaders = (h: Headers) => {
    if (!permit) return;
    h.set("access-control-allow-origin", origin!);
    h.set("vary", "Origin");
    h.set("access-control-allow-methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
    h.set("access-control-allow-headers", "authorization,content-type");
    h.set("access-control-max-age", "86400");
  };
  // A preflight carries no token and no body: answer it here, with its own response.
  //
  // Except for the radio relay, which is public on purpose and answers its own preflight with
  // `access-control-allow-origin: *`. This middleware only permits the app's own origins, so left
  // to it a player loading the stream from anywhere else would get a preflight with no permission
  // in it and stop before the first byte.
  if (c.req.method === "OPTIONS" && !c.req.path.startsWith("/v1/radio/")) {
    const headers = new Headers();
    corsHeaders(headers);
    return new Response(null, { status: 204, headers });
  }
  await next();
  // Set on the finished response rather than on the context, so nothing downstream can drop them.
  corsHeaders(c.res.headers);
}

// Which build is answering matters: a report of "it says 503" is unusable if nobody can tell the
// running code apart from the last deploy. The commit comes from the deploy, the version id from
// Cloudflare itself, and neither is ever absent in a way that could be mistaken for a build name.
/**
 * The page's own door to the assistant.
 *
 * It has called `/api/assist` since before this server had an assistant, and it is the path it falls
 * back to when `/v1/assistant/ask` fails. Two names for one handler, so a client on either gets the
 * same answer, the same refusals and the same 429 - and no third implementation to keep in step.
 */
app.post("/api/assist", requireAuth, askOnce);

app.get("/v1/health", (c) =>
  c.json({
    status: "ok",
    version: "1.0.0",
    commit: c.env.COMMIT_SHA ?? "unknown",
    worker_version: c.env.CF_VERSION_METADATA?.id ?? null,
    time: new Date().toISOString(),
    environment: c.env.ENVIRONMENT,
    // Which providers the assistant actually has at runtime. A fallback that is configured but not
    // bound is worse than none: it reads as redundancy in the code and does nothing in production.
    assistant: {
      primary: c.env.ASSISTANT_MODEL ?? null,
      fallback: c.env.AI ? workersAiModels(c.env)[0] ?? null : null,
    },
  }),
);

app.get("/v1/config", (c) =>
  c.json({
    assistant_enabled: true,
    gifts_catalog_version: "1",
    // One source for the numbers the app shows and enforces. If the server's limit and the app's
    // differ, the app refuses a file the server would have taken, or sends one it refuses.
    max_media_bytes: {
      image: Number(c.env.MEDIA_MAX_IMAGE_BYTES ?? 8388608),
      voice: Number(c.env.MEDIA_MAX_VOICE_BYTES ?? 5242880),
      sticker: Number(c.env.MEDIA_MAX_STICKER_BYTES ?? 1048576),
      video: Number(c.env.MEDIA_MAX_VIDEO_BYTES ?? 26214400),
      document: Number(c.env.MEDIA_MAX_DOCUMENT_BYTES ?? 10485760),
    },
    media_quota: {
      bytes: Number(c.env.MEDIA_USER_QUOTA_BYTES ?? 20971520),
      items: Number(c.env.MEDIA_USER_QUOTA_ITEMS ?? 200),
    },
    media_types: {
      image: ["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"],
      voice: ["audio/mp4", "audio/x-m4a", "audio/aac", "audio/mpeg", "audio/ogg", "audio/wav", "audio/webm", "audio/opus"],
      sticker: ["image/webp", "image/png"],
      video: ["video/mp4", "video/quicktime"],
    },
    realtime: "websocket",
  }),
);

app.route("/v1/auth", authRoutes);
// Phone sign-in lives under the same prefix; it is its own file because the delivery rules and the
// attempt counting are a different subject from passwords and Google.
app.route("/v1/auth", phoneAuthRoutes);
// Test-account housekeeping. Absent unless the worker holds TEST_ACCOUNT_SECRET.
app.route("/v1", adminRoutes);
app.route("/v1", contactsRoutes);
app.route("/v1", backupRoutes);
// The Cloud API webhook: the inbound half of phone sign-in, and the only part that is free.
app.route("/v1", whatsappRoutes);
app.route("/v1", meRoutes);
app.route("/v1", socialRoutes);
app.route("/v1", chatRoutes);
app.route("/v1", callRoutes);
app.route("/v1", mediaRoutes);
app.route("/v1", giftRoutes);
app.route("/v1", pointRoutes);
app.route("/v1", groupRoutes);
app.route("/v1", worshipRoutes);
// Public on purpose: a radio stream is not an account's data, and the player needs it before any
// session exists.
app.route("/v1", radioRoutes);
app.route("/v1", notificationRoutes);
app.route("/v1", assistantRoutes);
app.route("/v1", referenceRoutes);
app.route("/v1", selfHealRoutes);
app.route("/v1", statusRoutes);
app.route("/v1", errorRoutes);
app.route("/v1", pushRoutes);
app.route("/v1", channelRoutes);
// The page a copied channel link opens. Outside /v1 on purpose: it is a web page, not the API.
app.get("/c/:handle", channelLandingPage);

/**
 * Everything a second device needs to look like the first one, in one call.
 *
 * The data was always on the server - points, deeds, the khatma plan, the reading position,
 * bookmarks, notes, fajr days, settings - but a new phone had to make eight calls to find that
 * out, and an app that does not make them shows an empty account. Nothing here is new state; it is
 * one read of what is already stored, so no schema change was needed to make a second device
 * agree with the first.
 *
 * Bookmarks are paged: the newest 20 and a total, with `GET /quran/bookmarks` for the rest.
 */

/**
 * The write half of sync: the state a phone has been keeping on its own, sent up in one call.
 *
 * Points are never sent by a client - it names what happened ("I read page 42 today") and the server
 * decides what that is worth, from its own table. The source of each award is built here from the
 * event's own facts, never from the client's id, so the same deed on the same day is one award no
 * matter how many times the phone replays it or what `client_id` it makes up next time.
 *
 * Nothing in the batch is all-or-nothing: one unknown kind does not lose the other nine events. Each
 * result says whether it was applied or refused, and why.
 */
const syncEventSchema = z.object({
  client_id: z.string().min(1).max(64).optional(),
  kind: z.enum([
    "daily_deed",
    "fajr_record",
    "quran_page",
    "morning_adhkar",
    "evening_adhkar",
    "wird_complete",
    "tasbih_daily",
  ]),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  deed_id: z.string().max(40).optional(),
  page: z.number().int().min(1).max(604).optional(),
});

app.post("/v1/sync", requireAuth, async (c) => {
  const { user } = auth(c);
  await enforceRateLimit(c.env, "sync-write", user.id, 120, 60);
  const body = await parseJson(c, z.object({ events: z.array(syncEventSchema).min(1).max(200) }));
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo" }).format(new Date());

  const applied: any[] = [];
  const refused: any[] = [];
  let badges: string[] = [];

  for (const event of body.events) {
    const date = event.date ?? today;
    if (date > today) {
      refused.push({ client_id: event.client_id ?? null, kind: event.kind, reason: "future_date" });
      continue;
    }
    // The identity of the award: what happened, and when. The client's own id is deliberately not
    // part of it, because a replay is a new request carrying a new id.
    let sourceId: string | null = null;
    if (event.kind === "daily_deed") {
      if (!event.deed_id) {
        refused.push({ client_id: event.client_id ?? null, kind: event.kind, reason: "deed_id_required" });
        continue;
      }
      const assignments = await ensureAssignments(c.env, user.id, date);
      const assignment = assignments.find((a: any) => a.deed_id === event.deed_id);
      if (!assignment) {
        refused.push({ client_id: event.client_id ?? null, kind: event.kind, reason: "not_assigned" });
        continue;
      }
      // Marking the deed done is what the deeds screen reads, so it moves with the award.
      await c.env.DB.prepare(`UPDATE daily_assignments SET completed_at = COALESCE(completed_at, ?) WHERE id = ?`)
        .bind(new Date().toISOString(), assignment.id)
        .run();
      sourceId = `${date}:${event.deed_id}`;
    } else if (event.kind === "fajr_record") {
      await c.env.DB.prepare(`INSERT OR IGNORE INTO fajr_records (user_id, date, created_at) VALUES (?, ?, ?)`)
        .bind(user.id, date, new Date().toISOString())
        .run();
      sourceId = date;
    } else if (event.kind === "quran_page") {
      if (!event.page) {
        refused.push({ client_id: event.client_id ?? null, kind: event.kind, reason: "page_required" });
        continue;
      }
      sourceId = `${date}:${event.page}`;
    } else {
      // Once-a-day kinds: adhkar in the morning or the evening, the wird, and a day of tasbih.
      sourceId = `${date}:${event.kind === "morning_adhkar" || event.kind === "evening_adhkar" ? event.kind : "day"}`;
    }

    const result = await awardPoints(c.env, user.id, event.kind, sourceId);
    applied.push({
      client_id: event.client_id ?? null,
      kind: event.kind,
      source_id: sourceId,
      points_awarded: result.awarded,
      duplicate: result.duplicate,
    });
    if (!result.duplicate) badges = await evaluateBadges(c.env, user.id);
  }

  const awarded = applied.reduce((sum, row) => sum + row.points_awarded, 0);
  if (awarded > 0) {
    await evaluateRewards(c.env, user.id);
    const summary = await getPointsSummary(c.env, user.id);
    notify(c, c.env, [user.id], "points.awarded", { amount: awarded, balance: summary.balance, kind: "sync" });
  }
  const summary = await getPointsSummary(c.env, user.id);
  return c.json({
    applied,
    refused,
    points_awarded: awarded,
    balance: summary.balance,
    level: summary.level,
    level_name_ar: summary.level_name_ar,
    badges_unlocked: badges,
    // What a client should compare against: the same numbers `GET /sync` reads back.
    synced_at: new Date().toISOString(),
    point_values: POINT_VALUES,
  });
});

app.get("/v1/sync", requireAuth, async (c) => {
  const { user } = auth(c);
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo" }).format(new Date());
  const [points, settings, progress, bookmarks, bookmarkCount, khatma, fajr, deeds, rewards] = await Promise.all([
    getPointsSummary(c.env, user.id),
    c.env.DB.prepare(`SELECT * FROM user_settings WHERE user_id = ?`).bind(user.id).first<any>(),
    c.env.DB.prepare(`SELECT * FROM quran_progress WHERE user_id = ?`).bind(user.id).first<any>(),
    c.env.DB.prepare(
      `SELECT id, surah, ayah, page, label, created_at FROM quran_bookmarks WHERE user_id = ? ORDER BY created_at DESC LIMIT 20`,
    )
      .bind(user.id)
      .all<any>(),
    c.env.DB.prepare(`SELECT COUNT(*) AS n FROM quran_bookmarks WHERE user_id = ?`)
      .bind(user.id)
      .first<{ n: number }>(),
    c.env.DB.prepare(`SELECT * FROM khatma_plans WHERE user_id = ? ORDER BY created_at DESC LIMIT 1`)
      .bind(user.id)
      .first<any>(),
    // The days themselves, not only how many: a second phone needs the streak, and the streak is
    // which days, not a number somebody kept locally.
    c.env.DB.prepare(`SELECT date FROM fajr_records WHERE user_id = ? ORDER BY date DESC LIMIT 400`)
      .bind(user.id)
      .all<{ date: string }>(),
    // Materialised here as well as in /daily/today: a second device's first call must not show an
    // empty deed list for a day the server has simply not been asked about yet.
    ensureAssignments(c.env, user.id, date),
    c.env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM user_badges WHERE user_id = ?) AS badges,
              (SELECT COUNT(*) FROM user_titles WHERE user_id = ?) AS titles,
              (SELECT COUNT(*) FROM user_frames WHERE user_id = ?) AS frames,
              (SELECT COUNT(*) FROM certificates WHERE user_id = ?) AS certificates`,
    )
      .bind(user.id, user.id, user.id, user.id)
      .first<any>(),
  ]);
  const fajrDates = (fajr?.results ?? []).map((r: any) => r.date as string);

  return c.json({
    server_time: new Date().toISOString(),
    synced_at: new Date().toISOString(),
    me: await serializeMe(c, c.env, user),
    points,
    settings: settings ?? null,
    quran: {
      progress: progress ?? null,
      bookmarks: bookmarks.results ?? [],
      bookmarks_total: bookmarkCount?.n ?? 0,
      khatma: khatma ?? null,
    },
    // Who this account is, said plainly, so a fresh install knows it is the same person and not a
    // lookalike. The id is the identity; a device id never was.
    identity: {
      user_id: user.id,
      account_type: user.account_type,
      email: user.email ?? null,
      username: user.username ?? null,
      display_name: user.display_name,
    },
    fajr_days: fajrDates.length,
    fajr: { total_days: fajrDates.length, streak_days: fajrStreak(fajrDates), dates: fajrDates.slice(0, 30) },
    daily: { date, items: (deeds ?? []).map(deedViewForSync) },
    rewards: rewards ?? { badges: 0, titles: 0, frames: 0, certificates: 0 },
    friends_changed: true,
    cursor: new Date().toISOString(),
  });
});

/** Consecutive days up to the newest one. One definition, shared by the fajr screen and sync. */
function fajrStreak(datesNewestFirst: string[]): number {
  if (datesNewestFirst.length === 0) return 0;
  const set = new Set(datesNewestFirst);
  let cursor = new Date(`${datesNewestFirst[0]}T00:00:00Z`);
  let streak = 0;
  for (;;) {
    const key = cursor.toISOString().slice(0, 10);
    if (!set.has(key)) break;
    streak += 1;
    cursor = new Date(cursor.getTime() - 86400000);
  }
  return streak;
}

/** The same shape /daily/today returns, so a client parses one deed shape wherever it sees one. */
function deedViewForSync(row: any) {
  const deed = DEED_BY_ID.get(row.deed_id);
  return {
    assignment_id: row.id,
    deed_id: row.deed_id,
    title_ar: deed?.title_ar ?? "",
    description_ar: deed?.description_ar ?? "",
    points: 15,
    completed_at: row.completed_at,
    retired: deed ? deed.retired : true,
    successor_id: deed?.successor_id ?? null,
  };
}

/** WebSocket upgrade. The token is verified here; the socket itself lives in the user's Inbox object. */
app.get("/v1/ws", async (c) => {
  const url = new URL(c.req.url);
  const header = c.req.header("authorization") ?? "";
  const token = url.searchParams.get("token") ?? (header.toLowerCase().startsWith("bearer ") ? header.slice(7) : "");
  if (!token) throw errors.unauthorized();
  const payload = await verifyJwt(token, c.env.JWT_SECRET);
  if (!payload || payload.exp * 1000 < Date.now()) throw errors.unauthorized("Invalid or expired token.");
  if (c.req.header("upgrade") !== "websocket") throw errors.validation({ upgrade: "Expected a WebSocket upgrade." });
  const stub = c.env.INBOX.get(c.env.INBOX.idFromName(payload.sub));
  return stub.fetch(new Request("https://inbox/ws", { headers: c.req.raw.headers }));
});

/**
 * The relay socket for a call that ICE could not connect.
 *
 * The client only calls this after its own ICE has failed, and the server records the wait it
 * declared (see POST /v1/calls/{id}/relay). Same token handling as /v1/ws: verified here, and the
 * socket itself lives in the CallRelay object for that call.
 */
app.get("/v1/calls/:id/relay/ws", async (c) => {
  const url = new URL(c.req.url);
  const header = c.req.header("authorization") ?? "";
  const token = url.searchParams.get("token") ?? (header.toLowerCase().startsWith("bearer ") ? header.slice(7) : "");
  if (!token) throw errors.unauthorized();
  const payload = await verifyJwt(token, c.env.JWT_SECRET);
  if (!payload || payload.exp * 1000 < Date.now()) throw errors.unauthorized("Invalid or expired token.");
  if (c.req.header("upgrade") !== "websocket") throw errors.validation({ upgrade: "Expected a WebSocket upgrade." });

  const callId = c.req.param("id");
  const call = await c.env.DB.prepare(`SELECT id, caller_id, callee_id, state, relay_used FROM calls WHERE id = ?`)
    .bind(callId)
    .first<{ id: string; caller_id: string; callee_id: string; state: string; relay_used: number }>();
  if (!call || (call.caller_id !== payload.sub && call.callee_id !== payload.sub)) throw errors.notFound();
  if (call.state !== "answered") throw errors.coded("call_not_active", 409, "The relay is only for a call in progress.");
  if (call.relay_used !== 1) throw errors.coded("relay_not_enabled", 409, "Ask for the relay first.");

  const stub = c.env.CALL_RELAY.get(c.env.CALL_RELAY.idFromName(callId));
  return stub.fetch(
    new Request("https://relay/ws", {
      headers: { upgrade: "websocket", "x-user-id": payload.sub },
    }),
  );
});

app.notFound((c) => c.json({ error: { code: "not_found", message: "No such endpoint." } }, 404));

export default {
  fetch: app.fetch,
  /**
   * The daily cleanup. A status expires by comparison on every read, so this is not what makes it
   * disappear; it is what stops expired rows and their media rows from accumulating forever. The
   * bytes are already gone: an image status is written to KV with a 24-hour expirationTtl.
   */
  async scheduled(_event: ScheduledController, env: Env, _ctx: ExecutionContext) {
    const purged = await purgeExpiredStatuses(env);
    console.log(JSON.stringify({ event: "statuses_purged", purged }));
    // Thirty days of the app's error log, minus the last row of any failure still recurring.
    const errorsPurged = await purgeOldClientErrors(env, 30);
    console.log(JSON.stringify({ event: "client_errors_purged", purged: errorsPurged }));
    // Disappearing messages: the reads already hide an expired one, this removes the rows and bytes.
    const messagesPurged = await purgeExpiredMessages(env);
    console.log(JSON.stringify({ event: "messages_purged", purged: messagesPurged }));
    const pinsPurged = await purgeExpiredPins(env);
    console.log(JSON.stringify({ event: "pins_purged", purged: pinsPurged }));
    // Group reminders, on the ten-minute tick rather than once a day: a reminder that arrives hours
    // late is not a reminder.
    const reminders = await fireDueGroupReminders(env);
    console.log(JSON.stringify({ event: "group_reminders", ...reminders }));
    // View-once: unopened items past 14 days lose their bytes; so do sealed uploads never sent.
    const viewOnce = await purgeExpiredViewOnce(env);
    console.log(JSON.stringify({ event: "view_once_purged", ...viewOnce }));
    // A call that is still ringing long after it should have is a missed call, not a live one.
    const missedCalls = await expireStaleCalls(env);
    console.log(JSON.stringify({ event: "calls_expired", missed: missedCalls }));
  },
};
