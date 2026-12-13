import { Hono } from "hono";
import { z } from "zod";
import type { App } from "../types";
import { auth, requireAuth } from "../lib/auth";
import { type PushMessage, sendPush, tokenSuffix } from "../lib/fcm";
import { errors, nowIso, parseJson } from "../lib/http";
import { enforceRateLimit } from "../lib/ratelimit";

/**
 * Push notifications: registering a phone, and sending one notification to it.
 *
 * The token is not a secret but it is the address of one phone, so it is only ever listed to its
 * owner, and the send path reports what FCM actually said. A notification that did not arrive is
 * never reported as sent: the answer carries FCM's own status, and a token FCM has retired is
 * disabled on the spot instead of being retried forever.
 *
 * Sending to *another* person (a message, a gift, a group invite) goes through `pushToUser` below,
 * which is called by the features that need it. This route exposes only the self-send, which is the
 * one that needs no permission decision and is what proves the pipe works end to end.
 */

const pushRoutes = new Hono<App>();

const TOKEN_LIMIT = 4096;

pushRoutes.post("/push/tokens", requireAuth, async (c) => {
  const { user } = auth(c);
  await enforceRateLimit(c.env, "push-register", user.id, 20, 3600);
  const body = await parseJson(
    c,
    z.object({
      token: z.string().min(10).max(TOKEN_LIMIT),
      platform: z.enum(["android", "ios", "web"]).optional(),
      device_id: z.string().max(120).optional(),
      app_version: z.string().max(40).optional(),
    }),
  );
  const now = nowIso();
  const existing = await c.env.DB.prepare(`SELECT user_id FROM push_tokens WHERE token = ?`)
    .bind(body.token)
    .first<{ user_id: string }>();
  if (existing && existing.user_id !== user.id) {
    // The same phone signing into a second account: the token follows the account that is using it
    // now, because a notification addressed to the old one would land on the new person's phone.
    await c.env.DB.prepare(`UPDATE push_tokens SET user_id = ?, updated_at = ?, disabled_at = NULL WHERE token = ?`)
      .bind(user.id, now, body.token)
      .run();
    return c.json({ token: body.token, registered: true, reassigned: true }, 200);
  }
  await c.env.DB.prepare(
    `INSERT INTO push_tokens (token, user_id, platform, device_id, app_version, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
     ON CONFLICT(token) DO UPDATE SET
       platform = ?3, device_id = COALESCE(?4, device_id), app_version = COALESCE(?5, app_version),
       updated_at = ?6, disabled_at = NULL`,
  )
    .bind(body.token, user.id, body.platform ?? "android", body.device_id ?? null, body.app_version ?? null, now)
    .run();
  return c.json({ token: body.token, registered: true, reassigned: false }, existing ? 200 : 201);
});

pushRoutes.delete("/push/tokens/:token", requireAuth, async (c) => {
  const { user } = auth(c);
  const result = await c.env.DB.prepare(`DELETE FROM push_tokens WHERE token = ? AND user_id = ?`)
    .bind(c.req.param("token"), user.id)
    .run();
  if ((result.meta?.changes ?? 0) === 0) throw errors.notFound();
  return c.body(null, 204);
});

pushRoutes.get("/push/tokens", requireAuth, async (c) => {
  const { user } = auth(c);
  const rows = await c.env.DB.prepare(
    // `last_failure` is the field that turns "the attempt failed" into a diagnosis: the first time a
    // phone does not ring, this says whether FCM rejected the token, the credential is missing, or
    // the network dropped it. It is the caller's own device, so there is nothing to withhold.
    `SELECT token, platform, device_id, app_version, created_at, updated_at, last_sent_at, failure_count, last_failure, disabled_at
       FROM push_tokens WHERE user_id = ? ORDER BY updated_at DESC`,
  )
    .bind(user.id)
    .all<any>();
  return c.json({
    items: (rows.results ?? []).map((row) => ({ ...row, token: tokenSuffix(row.token) })),
    next_cursor: null,
  });
});

/**
 * The cheap poll: what arrived since the last answer. No secret, no push, and read-only.
 *
 * This is the path that works today, without the FCM credential: the app asks every fifteen minutes
 * and gets only the rows newer than the cursor it holds. It reads the rows it returns and nothing
 * else, and it writes nothing at all, because a poll that touched a row would spend the daily write
 * budget once per device per poll.
 */
pushRoutes.get("/push/poll", requireAuth, async (c) => {
  const { user } = auth(c);
  const since = c.req.query("since") ?? "1970-01-01T00:00:00.000Z";
  const rows = await c.env.DB.prepare(
    `SELECT id, type, title_ar, body_ar, data, read_at, created_at
       FROM notifications
      WHERE user_id = ?1 AND created_at > ?2
      ORDER BY created_at ASC LIMIT 20`,
  )
    .bind(user.id, since)
    .all<any>();
  const unread = await c.env.DB.prepare(
    `SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL`,
  )
    .bind(user.id)
    .first<{ n: number }>();
  const items = (rows.results ?? []).map((row: any) => ({
    id: row.id,
    type: row.type,
    title_ar: row.title_ar,
    body_ar: row.body_ar,
    data: row.data ? JSON.parse(row.data) : {},
    read_at: row.read_at,
    created_at: row.created_at,
  }));
  const now = nowIso();
  return c.json({
    // The next cursor is the server's own clock, not the newest row's time: a row written by another
    // request in the same millisecond must not be skipped.
    server_time: now,
    cursor: now,
    unread: unread?.n ?? 0,
    items,
  });
});

/**
 * Send a notification to my own devices. This is the proof path: it answers with what FCM said for
 * each token, so "did it work" is a fact in the response rather than a hope.
 */
pushRoutes.post("/push/test", requireAuth, async (c) => {
  const { user } = auth(c);
  await enforceRateLimit(c.env, "push-test", user.id, 10, 3600);
  const body = await parseJson(
    c,
    z.object({
      title: z.string().min(1).max(120).optional(),
      body: z.string().min(1).max(400).optional(),
      route: z.string().max(120).optional(),
    }),
  );
  const rows = await c.env.DB.prepare(
    `SELECT token FROM push_tokens WHERE user_id = ? AND disabled_at IS NULL ORDER BY updated_at DESC LIMIT 5`,
  )
    .bind(user.id)
    .all<{ token: string }>();
  const tokens = (rows.results ?? []).map((row) => row.token);
  if (tokens.length === 0) {
    throw errors.conflict("No push token is registered for this account.");
  }

  const results = [];
  for (const token of tokens) {
    const result = await sendPush(c.env, token, {
      title: body.title ?? "رمضان بلس",
      body: body.body ?? "الإشعارات شغالة.",
      route: body.route,
    });
    await recordOutcome(c.env, token, result);
    results.push({ token: tokenSuffix(token), ...result });
  }
  const sent = results.filter((result) => result.ok).length;
  return c.json({ sent, failed: results.length - sent, results }, sent > 0 ? 200 : 503);
});

/** What FCM said, kept on the row: a token that is dead is disabled, one that failed is counted. */
async function recordOutcome(
  env: App["Bindings"],
  token: string,
  result: { ok: boolean; failure?: string; error_status?: string },
): Promise<void> {
  const now = nowIso();
  if (result.ok) {
    await env.DB.prepare(`UPDATE push_tokens SET last_sent_at = ?, failure_count = 0, last_failure = NULL WHERE token = ?`)
      .bind(now, token)
      .run();
    return;
  }
  const dead = result.failure === "token_unregistered" || result.failure === "token_invalid";
  await env.DB.prepare(
    `UPDATE push_tokens
        SET failure_count = failure_count + 1, last_failure = ?, disabled_at = CASE WHEN ? THEN ? ELSE disabled_at END
      WHERE token = ?`,
  )
    .bind(result.failure ?? "unknown", dead ? 1 : 0, dead ? now : null, token)
    .run();
}

/**
 * Send to every live device of one account. Used by the features that notify (a new message, a
 * gift, a group invite); never exposed as a route of its own, because who may be notified is the
 * feature's decision, not the caller's.
 */
export async function pushToUser(
  env: App["Bindings"],
  userId: string,
  message: PushMessage,
): Promise<{ sent: number; failed: number }> {
  const rows = await env.DB.prepare(
    `SELECT token FROM push_tokens WHERE user_id = ? AND disabled_at IS NULL ORDER BY updated_at DESC LIMIT 10`,
  )
    .bind(userId)
    .all<{ token: string }>();
  let sent = 0;
  let failed = 0;
  for (const row of rows.results ?? []) {
    const result = await sendPush(env, row.token, message);
    await recordOutcome(env, row.token, result);
    if (result.ok) sent += 1;
    else failed += 1;
  }
  return { sent, failed };
}

export default pushRoutes;
