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
    `SELECT f.friend_id, f.created_at FROM friends f
       JOIN users u ON u.id = f.friend_id
      WHERE f.user_id = ? AND u.is_suspended = 0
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
  const id = newId();
  await c.env.DB.prepare(
    `INSERT INTO reports (id, reporter_id, target_user_id, target_type, target_id, reason, note, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, user.id, body.target_user_id, body.target_type, body.target_id ?? null, body.reason, body.note ?? null, nowIso())
    .run();
  return c.json({ report_id: id }, 201);
});

// ---- statuses --------------------------------------------------------------

social.post("/statuses", requireAuth, async (c) => {
  const { user } = auth(c);
  await enforceRateLimit(c.env, "statuses", user.id, 20, 86400);
  const body = await parseJson(
    c,
    z.object({
      type: z.enum(["text", "quran_position", "achievement"]),
      body: z.string().max(300).optional(),
      metadata: z.record(z.any()).optional(),
      expires_in_hours: z.number().min(1).max(72).optional(),
    }),
  );
  const id = newId();
  const now = nowIso();
  const expires = new Date(Date.now() + (body.expires_in_hours ?? 24) * 3600 * 1000).toISOString();
  await c.env.DB.prepare(
    `INSERT INTO statuses (id, user_id, type, body, metadata, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, user.id, body.type, body.body ?? null, JSON.stringify(body.metadata ?? {}), expires, now)
    .run();
  return c.json({ id, type: body.type, body: body.body ?? null, metadata: body.metadata ?? {}, expires_at: expires, created_at: now }, 201);
});

social.get("/statuses/friends", requireAuth, async (c) => {
  const { user } = auth(c);
  const rows = await c.env.DB.prepare(
    `SELECT s.* FROM statuses s
       JOIN friends f ON f.friend_id = s.user_id AND f.user_id = ?1
       JOIN user_settings us ON us.user_id = s.user_id
      WHERE s.expires_at > ?2 AND us.status_visibility = 'friends'
      ORDER BY s.created_at DESC LIMIT 100`,
  )
    .bind(user.id, nowIso())
    .all<any>();
  const items = [];
  for (const row of rows.results) {
    items.push({
      id: row.id,
      user: await publicUser(c, c.env, row.user_id),
      type: row.type,
      body: row.body,
      metadata: JSON.parse(row.metadata ?? "{}"),
      expires_at: row.expires_at,
      created_at: row.created_at,
    });
  }
  return c.json({ items, next_cursor: null });
});

social.delete("/statuses/:id", requireAuth, async (c) => {
  const { user } = auth(c);
  const result = await c.env.DB.prepare(`DELETE FROM statuses WHERE id = ? AND user_id = ?`)
    .bind(c.req.param("id"), user.id)
    .run();
  if ((result.meta?.changes ?? 0) === 0) throw errors.notFound();
  return c.body(null, 204);
});

export default social;
