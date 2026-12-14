import { Hono } from "hono";
import { z } from "zod";
import type { App } from "../types";
import { auth, mediaUrl, publicUser, requireAuth } from "../lib/auth";
import { errors, nowIso, parseJson } from "../lib/http";
import { newId } from "../lib/ids";
import { notify } from "../lib/notify";
import { enforceRateLimit } from "../lib/ratelimit";
import {
  addFriendship,
  areFriends,
  ensureDirectConversation,
  isBlockedEitherWay,
  removeFriendship,
} from "../lib/social";

const social = new Hono<App>();

// ---- users -----------------------------------------------------------------

social.get("/users/search", requireAuth, async (c) => {
  const { user } = auth(c);
  await enforceRateLimit(c.env, "user-search", user.id, 20, 60);
  const q = (c.req.query("q") ?? "").trim().toLowerCase();
  if (q.length < 2) return c.json({ items: [], next_cursor: null });
  const rows = await c.env.DB.prepare(
    `SELECT u.id FROM users u
      WHERE u.id != ?1
        AND u.is_suspended = 0
        AND (LOWER(u.username) LIKE ?2 OR LOWER(u.display_name) LIKE ?2)
        AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.user_id = ?1 AND b.blocked_id = u.id) OR (b.user_id = u.id AND b.blocked_id = ?1))
      ORDER BY (LOWER(u.username) = ?3) DESC, u.created_at ASC
      LIMIT 20`,
  )
    .bind(user.id, `${q}%`, q)
    .all<{ id: string }>();
  const items = [];
  for (const row of rows.results) {
    items.push(await publicUser(c, c.env, row.id, { is_friend: await areFriends(c.env, user.id, row.id) }));
  }
  return c.json({ items, next_cursor: null });
});

/**
 * Find an account by its verified phone number, exactly.
 *
 * Exact match only: no prefix search, no partial, nothing that could be walked to find out who has
 * an account. A number nobody has verified answers 404, and so does a number belonging to somebody
 * who blocked the caller - the answer is the same either way, so the route cannot be used to learn
 * whether a given number is on the app or merely blocked.
 */
social.post("/users/lookup", requireAuth, async (c) => {
  const { user } = auth(c);
  await enforceRateLimit(c.env, "user-lookup", user.id, 30, 60);
  const body = await parseJson(
    c,
    z.object({ phone: z.string().trim().regex(/^\+[1-9]\d{7,14}$/, "A phone number in E.164 form, like +201041688525.") }),
  );
  const row = await c.env.DB.prepare(
    `SELECT pn.user_id, u.display_name, u.is_suspended
       FROM phone_numbers pn JOIN users u ON u.id = pn.user_id
      WHERE pn.phone = ?`,
  )
    .bind(body.phone)
    .first<{ user_id: string; display_name: string; is_suspended: number }>();
  if (!row || row.is_suspended === 1) throw errors.notFound("No account has that number.");
  if (row.user_id !== user.id && (await isBlockedEitherWay(c.env, user.id, row.user_id))) {
    throw errors.notFound("No account has that number.");
  }
  return c.json({
    user_id: row.user_id,
    display_name: row.display_name,
    is_self: row.user_id === user.id,
    is_friend: row.user_id === user.id ? false : await areFriends(c.env, user.id, row.user_id),
  });
});

social.get("/users/:userId", requireAuth, async (c) => {
  const { user } = auth(c);
  const targetId = c.req.param("userId");
  if (await isBlockedEitherWay(c.env, user.id, targetId)) throw errors.notFound();
  const pending = await c.env.DB.prepare(
    `SELECT status FROM friend_requests
      WHERE status = 'pending' AND ((from_user_id = ?1 AND to_user_id = ?2) OR (from_user_id = ?2 AND to_user_id = ?1))
      LIMIT 1`,
  )
    .bind(user.id, targetId)
    .first<{ status: string }>();
  const profile = await publicUser(c, c.env, targetId, {
    is_friend: await areFriends(c.env, user.id, targetId),
    friend_request_state: pending ? "pending" : null,
  });
  if (!profile) throw errors.notFound();
  return c.json(profile);
});

// ---- friend requests -------------------------------------------------------

social.post("/friends/requests", requireAuth, async (c) => {
  const { user } = auth(c);
  await enforceRateLimit(c.env, "friend-request", user.id, 20, 86400);
  const body = await parseJson(
    c,
    z.object({
      username: z.string().max(40).optional(),
      friend_code: z.string().max(12).optional(),
      user_id: z.string().max(40).optional(),
      message: z.string().max(200).optional(),
    }),
  );

  let target: { id: string } | null = null;
  if (body.user_id) {
    target = await c.env.DB.prepare(`SELECT id FROM users WHERE id = ?`).bind(body.user_id).first<{ id: string }>();
  } else if (body.username) {
    target = await c.env.DB.prepare(`SELECT id FROM users WHERE username = ?`)
      .bind(body.username.trim().toLowerCase())
      .first<{ id: string }>();
  } else if (body.friend_code) {
    target = await c.env.DB.prepare(`SELECT id FROM users WHERE friend_code = ?`)
      .bind(body.friend_code.trim().toUpperCase())
      .first<{ id: string }>();
  } else {
    throw errors.validation({ target: "Provide username, friend_code or user_id." });
  }
  if (!target) throw errors.notFound("No such user.");
  if (target.id === user.id) throw errors.validation({ target: "You cannot add yourself." });
  if (await isBlockedEitherWay(c.env, user.id, target.id)) throw errors.forbidden("Not available.");
  if (await areFriends(c.env, user.id, target.id)) throw errors.conflict("Already friends.");

  const existing = await c.env.DB.prepare(
    `SELECT id, from_user_id FROM friend_requests WHERE status = 'pending'
       AND ((from_user_id = ?1 AND to_user_id = ?2) OR (from_user_id = ?2 AND to_user_id = ?1))`,
  )
    .bind(user.id, target.id)
    .first<{ id: string; from_user_id: string }>();
  if (existing) throw errors.conflict("A friend request is already pending.");

  const id = newId();
  const now = nowIso();
  await c.env.DB.prepare(
    `INSERT INTO friend_requests (id, from_user_id, to_user_id, message, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)`,
  )
    .bind(id, user.id, target.id, body.message ?? null, now)
    .run();
  notify(c, c.env, [target.id], "friend.request", {
    id,
    from: await publicUser(c, c.env, user.id),
    message: body.message ?? null,
    created_at: now,
  });
  return c.json(
    { id, from_user_id: user.id, to_user_id: target.id, status: "pending", message: body.message ?? null, created_at: now },
    201,
  );
});

social.get("/friends/requests", requireAuth, async (c) => {
  const { user } = auth(c);
  const direction = c.req.query("direction") === "outgoing" ? "outgoing" : "incoming";
  const column = direction === "incoming" ? "to_user_id" : "from_user_id";
  const other = direction === "incoming" ? "from_user_id" : "to_user_id";
  const rows = await c.env.DB.prepare(
    `SELECT * FROM friend_requests WHERE ${column} = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 100`,
  )
    .bind(user.id)
    .all<any>();
  const items = [];
  for (const row of rows.results) {
    items.push({
      id: row.id,
      direction,
      user: await publicUser(c, c.env, row[other]),
      message: row.message,
      created_at: row.created_at,
    });
  }
  return c.json({ items, next_cursor: null });
});

social.post("/friends/requests/:id/accept", requireAuth, async (c) => {
  const { user } = auth(c);
  const id = c.req.param("id");
  const request = await c.env.DB.prepare(`SELECT * FROM friend_requests WHERE id = ?`)
    .bind(id)
    .first<{ id: string; from_user_id: string; to_user_id: string; status: string }>();
  if (!request || request.to_user_id !== user.id) throw errors.notFound();
  if (request.status !== "pending") throw errors.conflict("Request is no longer pending.");
  if (await isBlockedEitherWay(c.env, user.id, request.from_user_id)) throw errors.forbidden("Not available.");

  await c.env.DB.prepare(`UPDATE friend_requests SET status = 'accepted', responded_at = ? WHERE id = ?`)
    .bind(nowIso(), id)
    .run();
  await addFriendship(c.env, user.id, request.from_user_id);
  const conversationId = await ensureDirectConversation(c.env, user.id, request.from_user_id);
  const meView = await publicUser(c, c.env, user.id);
  notify(c, c.env, [request.from_user_id], "friend.accepted", { user: meView, conversation_id: conversationId });
  return c.json({ friend: meView, conversation_id: conversationId });
});

social.post("/friends/requests/:id/decline", requireAuth, async (c) => {
  const { user } = auth(c);
  const id = c.req.param("id");
  const request = await c.env.DB.prepare(`SELECT * FROM friend_requests WHERE id = ?`)
    .bind(id)
    .first<{ to_user_id: string; status: string }>();
  if (!request || request.to_user_id !== user.id) throw errors.notFound();
  if (request.status !== "pending") throw errors.conflict("Request is no longer pending.");
  await c.env.DB.prepare(`UPDATE friend_requests SET status = 'declined', responded_at = ? WHERE id = ?`)
    .bind(nowIso(), id)
    .run();
  return c.body(null, 204);
});

social.get("/friends", requireAuth, async (c) => {
  const { user } = auth(c);
  const rows = await c.env.DB.prepare(
    // A friendship is one row holding the pair in id order (friends has CHECK user_id < friend_id),
    // so the other person is whichever column is not me.
    `SELECT CASE WHEN f.user_id = ?1 THEN f.friend_id ELSE f.user_id END AS friend_id, f.created_at
       FROM friends f
      WHERE (f.user_id = ?1 OR f.friend_id = ?1)
        AND NOT EXISTS (
          SELECT 1 FROM users u
           WHERE u.id = CASE WHEN f.user_id = ?1 THEN f.friend_id ELSE f.user_id END AND u.is_suspended = 1
        )
      ORDER BY f.created_at DESC LIMIT 200`,
  )
    .bind(user.id)
    .all<{ friend_id: string; created_at: string }>();
  const items = [];
  for (const row of rows.results) {
    items.push(await publicUser(c, c.env, row.friend_id, { friends_since: row.created_at }));
  }
  return c.json({ items, next_cursor: null });
});

social.delete("/friends/:userId", requireAuth, async (c) => {
  const { user } = auth(c);
  const other = c.req.param("userId");
  if (!(await areFriends(c.env, user.id, other))) throw errors.notFound();
  await removeFriendship(c.env, user.id, other);
  notify(c, c.env, [other], "friend.removed", { user_id: user.id });
  return c.body(null, 204);
});

// ---- blocks and reports ----------------------------------------------------

social.post("/blocks", requireAuth, async (c) => {
  const { user } = auth(c);
  const body = await parseJson(c, z.object({ user_id: z.string().max(40) }));
  if (body.user_id === user.id) throw errors.validation({ user_id: "You cannot block yourself." });
  const target = await c.env.DB.prepare(`SELECT id FROM users WHERE id = ?`).bind(body.user_id).first();
  if (!target) throw errors.notFound();
  await c.env.DB.prepare(`INSERT OR IGNORE INTO blocks (user_id, blocked_id, created_at) VALUES (?, ?, ?)`)
    .bind(user.id, body.user_id, nowIso())
    .run();
  await removeFriendship(c.env, user.id, body.user_id);
  await c.env.DB.prepare(
    `UPDATE friend_requests SET status = 'cancelled', responded_at = ?3 WHERE status = 'pending'
       AND ((from_user_id = ?1 AND to_user_id = ?2) OR (from_user_id = ?2 AND to_user_id = ?1))`,
  )
    .bind(user.id, body.user_id, nowIso())
    .run();
  return c.body(null, 201);
});

social.get("/blocks", requireAuth, async (c) => {
  const { user } = auth(c);
  const rows = await c.env.DB.prepare(`SELECT blocked_id, created_at FROM blocks WHERE user_id = ? ORDER BY created_at DESC`)
    .bind(user.id)
    .all<{ blocked_id: string; created_at: string }>();
  const items = [];
  for (const row of rows.results) {
    items.push(await publicUser(c, c.env, row.blocked_id, { blocked_at: row.created_at }));
  }
  return c.json({ items, next_cursor: null });
});

social.delete("/blocks/:userId", requireAuth, async (c) => {
  const { user } = auth(c);
  await c.env.DB.prepare(`DELETE FROM blocks WHERE user_id = ? AND blocked_id = ?`)
    .bind(user.id, c.req.param("userId"))
    .run();
  return c.body(null, 204);
});

/**
 * Report something. The row keeps a copy of what was reported, because the point of a report is
 * that it outlives the message: the sender can delete it a minute later and the evidence has to
 * still exist.
 *
 * A message report is only accepted from someone who can actually see the message, and the
 * snapshot is taken from the database rather than from the request body: a reporter's copy of the
 * text is not evidence, the server's copy is.
 */
social.post("/reports", requireAuth, async (c) => {
  const { user } = auth(c);
  await enforceRateLimit(c.env, "reports", user.id, 10, 86400);
  const body = await parseJson(
    c,
    z.object({
      target_user_id: z.string().max(40),
      target_type: z.enum(["user", "message", "group", "status"]),
      target_id: z.string().max(60).optional(),
      reason: z.enum(["abuse", "spam", "harassment", "other"]),
      note: z.string().max(1000).optional(),
    }),
  );

  let snapshot: string | null = null;
  if (body.target_type === "message") {
    if (!body.target_id) throw errors.validation({ target_id: "A message report needs the message id." });
    const message = await c.env.DB.prepare(
      `SELECT m.id, m.conversation_id, m.sender_id, m.type, m.body, m.media_id, m.created_at, u.display_name
         FROM messages m LEFT JOIN users u ON u.id = m.sender_id
        WHERE m.id = ?`,
    )
      .bind(body.target_id)
      .first<any>();
    if (!message) throw errors.notFound();
    const member = await c.env.DB.prepare(`SELECT 1 AS ok FROM conversation_members WHERE conversation_id = ? AND user_id = ?`)
      .bind(message.conversation_id, user.id)
      .first();
    if (!member) throw errors.notFound();
    snapshot = JSON.stringify({
      message_id: message.id,
      conversation_id: message.conversation_id,
      sender_id: message.sender_id,
      sender_name: message.display_name ?? null,
      type: message.type,
      body: message.body ?? null,
      has_media: !!message.media_id,
      sent_at: message.created_at,
      snapshot_at: nowIso(),
    });
  } else if (body.target_type === "status" || body.target_type === "group") {
    if (!body.target_id) throw errors.validation({ target_id: "This report needs a target id." });
  }

  const id = newId();
  // A second report of the same thing by the same person is the same report, not a second row: the
  // queue is what a person reads, and two identical rows would inflate one complaint into two. The
  // unique index (migration 0033) is what makes this true under a double tap as well, so the insert
  // is OR IGNORE and the existing row is read back when it did nothing.
  const inserted = await c.env.DB.prepare(
    `INSERT OR IGNORE INTO reports (id, reporter_id, target_user_id, target_type, target_id, reason, note, created_at, snapshot)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      user.id,
      body.target_user_id,
      body.target_type,
      body.target_id ?? null,
      body.reason,
      body.note ?? null,
      nowIso(),
      snapshot,
    )
    .run();
  if ((inserted.meta?.changes ?? 0) === 0 && body.target_id) {
    const existing = await c.env.DB.prepare(
      `SELECT id, status, created_at FROM reports WHERE reporter_id = ? AND target_type = ? AND target_id = ?`,
    )
      .bind(user.id, body.target_type, body.target_id)
      .first<{ id: string; status: string; created_at: string }>();
    if (existing) {
      // The first report's reason stands: a repeat does not overwrite what the person said the
      // first time, and the reporter is told plainly that this is the report already on file.
      return c.json(
        { report_id: existing.id, status: existing.status, stored: true, duplicate: true, created_at: existing.created_at },
        200,
      );
    }
  }
  // What the reporter is told is what actually happens: the report is saved, and this app has one
  // person who reads them, not a moderation team. Saying "our team will review" would be a lie.
  return c.json({ report_id: id, status: "open", stored: true, duplicate: false }, 201);
});

/** The one account allowed to read the queue. Unset means the queue does not exist. */
function requireQueueOwner(c: any) {
  const { user } = auth(c);
  const owner = c.env.REPORTS_OWNER_USER_ID;
  if (!owner) {
    throw errors.coded("reports_queue_disabled", 503, "The report queue is not configured on this server.");
  }
  if (user.id !== owner) throw errors.notFound();
  return user;
}

/**
 * The queue. Owner only, and it answers 404 to anybody else so its existence is not advertised.
 *
 * This is the honest version of "report": a report is stored with a snapshot, it sits in `open`
 * until a person changes it, and the only person who can change it is the account named in
 * REPORTS_OWNER_USER_ID. There is no team behind this, and nothing in the API pretends there is.
 */
social.get("/reports", requireAuth, async (c) => {
  requireQueueOwner(c);
  const status = c.req.query("status");
  const where = status ? `WHERE status = ?` : "";
  const limit = Math.min(Number(c.req.query("limit") ?? 50), 200);
  const statement = c.env.DB.prepare(
    `SELECT * FROM reports ${where} ORDER BY created_at DESC LIMIT ?`,
  );
  const rows = status
    ? await statement.bind(status, limit).all<any>()
    : await statement.bind(limit).all<any>();
  const items = (rows.results ?? []).map((row) => ({
    id: row.id,
    reporter_id: row.reporter_id,
    target_type: row.target_type,
    target_id: row.target_id,
    target_user_id: row.target_user_id,
    reason: row.reason,
    note: row.note,
    status: row.status,
    snapshot: row.snapshot ? JSON.parse(row.snapshot) : null,
    created_at: row.created_at,
    reviewed_at: row.reviewed_at ?? null,
    reviewed_by: row.reviewed_by ?? null,
  }));
  return c.json({ items, next_cursor: null });
});

/** Move a report along. Owner only. `actioned` means something was actually done about it. */
social.patch("/reports/:id", requireAuth, async (c) => {
  const owner = requireQueueOwner(c);
  const body = await parseJson(c, z.object({ status: z.enum(["open", "reviewed", "actioned"]) }));
  const now = nowIso();
  const result = await c.env.DB.prepare(`UPDATE reports SET status = ?, reviewed_at = ?, reviewed_by = ? WHERE id = ?`)
    .bind(body.status, now, owner.id, c.req.param("id"))
    .run();
  if ((result.meta?.changes ?? 0) !== 1) throw errors.notFound();
  return c.json({ id: c.req.param("id"), status: body.status, reviewed_at: now, reviewed_by: owner.id });
});

export default social;
