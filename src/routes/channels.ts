import { Hono } from "hono";
import { z } from "zod";
import type { Context } from "hono";
import type { App } from "../types";
import type { Env } from "../env";
import { auth, mediaUrl, publicUser, requireAuth } from "../lib/auth";
import { decodeCursor, encodeCursor, errors, nowIso, parseJson } from "../lib/http";
import { newCode, newId } from "../lib/ids";
import { notify } from "../lib/notify";
import { enforceRateLimit } from "../lib/ratelimit";

/**
 * Channels: a broadcast one owner posts to and anyone else follows.
 *
 * A channel is not a conversation. There are no messages, no members and no read receipts; a post is
 * a row of its own, a view is one row per person per post, and the follower count is a count of the
 * follower rows. Everything the screen shows is a fact from one of these tables.
 */
const channelRoutes = new Hono<App>();

const HANDLE = /^[a-z0-9_]{3,30}$/;

/** A handle nobody holds. Short, unambiguous, lowercase. */
async function freeHandle(env: Env): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = newCode(6).toLowerCase();
    const taken = await env.DB.prepare(`SELECT 1 AS ok FROM channels WHERE handle = ?`).bind(candidate).first();
    if (!taken) return candidate;
  }
  return `c${newId().toLowerCase().slice(-8)}`;
}

/** The channel as this caller sees it: their role, whether they follow it, and their mute. */
async function channelView(c: Context<App>, env: Env, row: any, userId: string) {
  const [followers, posts, mine] = await Promise.all([
    env.DB.prepare(`SELECT COUNT(*) AS n FROM channel_followers WHERE channel_id = ?`).bind(row.id).first<{ n: number }>(),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM channel_posts WHERE channel_id = ? AND deleted_at IS NULL`)
      .bind(row.id)
      .first<{ n: number }>(),
    env.DB.prepare(`SELECT muted FROM channel_followers WHERE channel_id = ? AND user_id = ?`)
      .bind(row.id, userId)
      .first<{ muted: number }>(),
  ]);
  const isOwner = row.owner_id === userId;
  return {
    id: row.id,
    name: row.name,
    handle: row.handle,
    description: row.description ?? null,
    avatar_url: mediaUrl(c, row.avatar_media_id),
    owner: await publicUser(c, env, row.owner_id),
    follower_count: followers?.n ?? 0,
    post_count: posts?.n ?? 0,
    my_role: isOwner ? "owner" : mine ? "follower" : "none",
    following: !!mine,
    // A mute is that person's own setting; somebody who does not follow has none to report.
    muted: mine ? mine.muted === 1 : false,
    // The full URL, served by this Worker, so a copied link opens something real today. The path
    // is also returned on its own for a client that wants to build its own deep link.
    share_url: `${new URL(c.req.url).origin}/c/${row.handle}`,
    link_path: `/c/${row.handle}`,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** Owner, follower, or neither. Private channels answer 404 to the last of those. */
async function requireChannel(c: Context<App>, idOrHandle: { id?: string; handle?: string }) {
  const { user } = auth(c);
  const row = idOrHandle.id
    ? await c.env.DB.prepare(`SELECT * FROM channels WHERE id = ?`).bind(idOrHandle.id).first<any>()
    : await c.env.DB.prepare(`SELECT * FROM channels WHERE handle = ?`).bind(idOrHandle.handle).first<any>();
  if (!row) throw errors.notFound();
  const follower = await c.env.DB.prepare(`SELECT muted FROM channel_followers WHERE channel_id = ? AND user_id = ?`)
    .bind(row.id, user.id)
    .first<{ muted: number }>();
  const isOwner = row.owner_id === user.id;
  if (row.visibility === "private" && !isOwner && !follower) throw errors.notFound();
  return { user, channel: row, isOwner, follower: !!follower };
}

async function requireOwner(c: Context<App>, id: string) {
  const { user } = auth(c);
  const row = await c.env.DB.prepare(`SELECT * FROM channels WHERE id = ?`).bind(id).first<any>();
  if (!row) throw errors.notFound();
  if (row.owner_id !== user.id) throw errors.forbidden("Only the channel's owner can do that.");
  return { user, channel: row };
}

channelRoutes.post("/channels", requireAuth, async (c) => {
  const { user } = auth(c);
  await enforceRateLimit(c.env, "channels-create", user.id, 5, 86400);
  const body = await parseJson(
    c,
    z.object({
      name: z.string().min(2).max(60),
      handle: z.string().min(3).max(30).optional(),
      description: z.string().max(300).optional(),
      avatar_media_id: z.string().max(40).optional(),
      visibility: z.enum(["public", "private"]).optional(),
    }),
  );
  const handle = body.handle ? body.handle.toLowerCase() : await freeHandle(c.env);
  if (!HANDLE.test(handle)) {
    throw errors.validation({ handle: "A handle is 3 to 30 characters of a-z, 0-9 and _." });
  }
  const taken = await c.env.DB.prepare(`SELECT 1 AS ok FROM channels WHERE handle = ?`).bind(handle).first();
  if (taken) throw errors.conflict("That handle is already in use.");
  const id = newId();
  const now = nowIso();
  await c.env.DB.prepare(
    `INSERT INTO channels (id, owner_id, name, handle, description, avatar_media_id, visibility, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, user.id, body.name, handle, body.description ?? null, body.avatar_media_id ?? null, body.visibility ?? "public", now, now)
    .run();
  const row = await c.env.DB.prepare(`SELECT * FROM channels WHERE id = ?`).bind(id).first<any>();
  return c.json(await channelView(c, c.env, row, user.id), 201);
});

channelRoutes.get("/channels", requireAuth, async (c) => {
  const { user } = auth(c);
  // Owned first, then the ones followed, most recently followed first. A person can follow their own
  // channel in the database only if a route allowed it, and none does.
  const rows = await c.env.DB.prepare(
    `SELECT ch.* FROM channels ch
      WHERE ch.owner_id = ?1
         OR EXISTS (SELECT 1 FROM channel_followers f WHERE f.channel_id = ch.id AND f.user_id = ?1)
      ORDER BY (ch.owner_id = ?1) DESC,
               COALESCE((SELECT f.followed_at FROM channel_followers f WHERE f.channel_id = ch.id AND f.user_id = ?1), ch.created_at) DESC
      LIMIT 100`,
  )
    .bind(user.id)
    .all<any>();
  const items = [];
  for (const row of rows.results ?? []) items.push(await channelView(c, c.env, row, user.id));
  return c.json({ items, next_cursor: null });
});

channelRoutes.get("/channels/by-handle/:handle", requireAuth, async (c) => {
  const { user, channel } = await requireChannel(c, { handle: c.req.param("handle").toLowerCase() });
  return c.json(await channelView(c, c.env, channel, user.id));
});

channelRoutes.get("/channels/:id", requireAuth, async (c) => {
  const { user, channel } = await requireChannel(c, { id: c.req.param("id") });
  return c.json(await channelView(c, c.env, channel, user.id));
});

channelRoutes.patch("/channels/:id", requireAuth, async (c) => {
  const { user, channel } = await requireOwner(c, c.req.param("id"));
  const body = await parseJson(
    c,
    z.object({
      name: z.string().min(2).max(60).optional(),
      handle: z.string().min(3).max(30).optional(),
      description: z.string().max(300).optional(),
      avatar_media_id: z.string().max(40).optional(),
      visibility: z.enum(["public", "private"]).optional(),
    }),
  );
  const handle = body.handle ? body.handle.toLowerCase() : null;
  if (handle && !HANDLE.test(handle)) {
    throw errors.validation({ handle: "A handle is 3 to 30 characters of a-z, 0-9 and _." });
  }
  if (handle && handle !== channel.handle) {
    const taken = await c.env.DB.prepare(`SELECT 1 AS ok FROM channels WHERE handle = ?`).bind(handle).first();
    if (taken) throw errors.conflict("That handle is already in use.");
  }
  await c.env.DB.prepare(
    `UPDATE channels SET name = COALESCE(?, name), handle = COALESCE(?, handle),
            description = COALESCE(?, description), avatar_media_id = COALESCE(?, avatar_media_id),
            visibility = COALESCE(?, visibility), updated_at = ?
      WHERE id = ?`,
  )
    .bind(body.name ?? null, handle, body.description ?? null, body.avatar_media_id ?? null, body.visibility ?? null, nowIso(), channel.id)
    .run();
  const row = await c.env.DB.prepare(`SELECT * FROM channels WHERE id = ?`).bind(channel.id).first<any>();
  return c.json(await channelView(c, c.env, row, user.id));
});

channelRoutes.delete("/channels/:id", requireAuth, async (c) => {
  const { channel } = await requireOwner(c, c.req.param("id"));
  await c.env.DB.prepare(`DELETE FROM channels WHERE id = ?`).bind(channel.id).run();
  return c.body(null, 204);
});

channelRoutes.post("/channels/:id/follow", requireAuth, async (c) => {
  const { user, channel, isOwner, follower } = await requireChannel(c, { id: c.req.param("id") });
  if (isOwner) throw errors.conflict("You own this channel.");
  if (follower) {
    const count = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM channel_followers WHERE channel_id = ?`)
      .bind(channel.id)
      .first<{ n: number }>();
    return c.json({ following: true, follower_count: count?.n ?? 0 }, 200);
  }
  await c.env.DB.prepare(`INSERT OR IGNORE INTO channel_followers (channel_id, user_id, muted, followed_at) VALUES (?, ?, 0, ?)`)
    .bind(channel.id, user.id, nowIso())
    .run();
  const count = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM channel_followers WHERE channel_id = ?`)
    .bind(channel.id)
    .first<{ n: number }>();
  return c.json({ following: true, follower_count: count?.n ?? 0 }, 201);
});

channelRoutes.delete("/channels/:id/follow", requireAuth, async (c) => {
  const { user } = auth(c);
  const channel = await c.env.DB.prepare(`SELECT id FROM channels WHERE id = ?`).bind(c.req.param("id")).first<{ id: string }>();
  if (!channel) throw errors.notFound();
  await c.env.DB.prepare(`DELETE FROM channel_followers WHERE channel_id = ? AND user_id = ?`).bind(channel.id, user.id).run();
  return c.body(null, 204);
});

channelRoutes.patch("/channels/:id/follow", requireAuth, async (c) => {
  const { user } = auth(c);
  const body = await parseJson(c, z.object({ muted: z.boolean() }));
  const channel = await c.env.DB.prepare(`SELECT id FROM channels WHERE id = ?`).bind(c.req.param("id")).first<{ id: string }>();
  if (!channel) throw errors.notFound();
  const follower = await c.env.DB.prepare(`SELECT muted FROM channel_followers WHERE channel_id = ? AND user_id = ?`)
    .bind(channel.id, user.id)
    .first<{ muted: number }>();
  if (!follower) throw errors.notFound();
  await c.env.DB.prepare(`UPDATE channel_followers SET muted = ? WHERE channel_id = ? AND user_id = ?`)
    .bind(body.muted ? 1 : 0, channel.id, user.id)
    .run();
  return c.json({ following: true, muted: body.muted });
});

channelRoutes.post("/channels/:id/report", requireAuth, async (c) => {
  const { user, channel } = await requireChannel(c, { id: c.req.param("id") });
  await enforceRateLimit(c.env, "channels-report", user.id, 5, 86400);
  const body = await parseJson(
    c,
    z.object({
      reason: z.enum(["spam", "abuse", "misinformation", "other"]),
      note: z.string().max(500).optional(),
    }),
  );
  const existing = await c.env.DB.prepare(`SELECT id FROM channel_reports WHERE channel_id = ? AND reporter_id = ?`)
    .bind(channel.id, user.id)
    .first<{ id: string }>();
  if (existing) return c.json({ id: existing.id, status: "received" }, 200);
  const id = newId();
  await c.env.DB.prepare(
    `INSERT INTO channel_reports (id, channel_id, reporter_id, reason, note, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, channel.id, user.id, body.reason, body.note ?? null, nowIso())
    .run();
  return c.json({ id, status: "received" }, 201);
});

/** A post, with its reactions and its stored view count. */
async function postView(c: Context<App>, env: Env, row: any, userId: string) {
  const reactions = await env.DB.prepare(
    `SELECT emoji, COUNT(*) AS n, MAX(CASE WHEN user_id = ? THEN 1 ELSE 0 END) AS mine
       FROM channel_post_reactions WHERE post_id = ? GROUP BY emoji ORDER BY MIN(created_at) ASC`,
  )
    .bind(userId, row.id)
    .all<any>();
  const media = row.media_id
    ? await env.DB.prepare(`SELECT id, kind, mime_type FROM media WHERE id = ?`).bind(row.media_id).first<any>()
    : null;
  return {
    id: row.id,
    channel_id: row.channel_id,
    body: row.body,
    media: media
      ? { id: media.id, url: mediaUrl(c, media.id), kind: media.kind, mime_type: media.mime_type }
      : null,
    view_count: row.view_count ?? 0,
    reactions: (reactions.results ?? []).map((r: any) => ({ emoji: r.emoji, count: r.n, mine: r.mine === 1 })),
    author: row.author_id ? await publicUser(c, env, row.author_id) : null,
    created_at: row.created_at,
    edited_at: row.edited_at ?? null,
    deleted_at: row.deleted_at ?? null,
  };
}

channelRoutes.post("/channels/:id/posts", requireAuth, async (c) => {
  const { user, channel } = await requireOwner(c, c.req.param("id"));
  await enforceRateLimit(c.env, "channel-post", user.id, 30, 3600);
  const body = await parseJson(
    c,
    z.object({ body: z.string().max(4000).optional(), media_id: z.string().max(40).optional() }),
  );
  const text = typeof body.body === "string" ? body.body.trim() : null;
  if (!text && !body.media_id) throw errors.validation({ body: "A post needs text, media, or both." });
  if (body.media_id) {
    const media = await c.env.DB.prepare(`SELECT id, owner_id FROM media WHERE id = ?`).bind(body.media_id).first<any>();
    if (!media || media.owner_id !== user.id) throw errors.validation({ media_id: "Unknown media." });
  }
  const id = newId();
  const now = nowIso();
  await c.env.DB.prepare(
    `INSERT INTO channel_posts (id, channel_id, author_id, body, media_id, view_count, created_at)
     VALUES (?, ?, ?, ?, ?, 0, ?)`,
  )
    .bind(id, channel.id, user.id, text, body.media_id ?? null, now)
    .run();
  // Followers hear about it, except the ones who muted this channel.
  const followers = await c.env.DB.prepare(
    `SELECT user_id FROM channel_followers WHERE channel_id = ? AND muted = 0`,
  )
    .bind(channel.id)
    .all<{ user_id: string }>();
  const row = await c.env.DB.prepare(`SELECT * FROM channel_posts WHERE id = ?`).bind(id).first<any>();
  const post = await postView(c, c.env, row, user.id);
  notify(c, c.env, (followers.results ?? []).map((f) => f.user_id), "channel.post", {
    channel_id: channel.id,
    channel_name: channel.name,
    post,
  });
  return c.json(post, 201);
});

channelRoutes.get("/channels/:id/posts", requireAuth, async (c) => {
  const { user, channel } = await requireChannel(c, { id: c.req.param("id") });
  const limit = Math.min(Number(c.req.query("limit") ?? 20) || 20, 50);
  const cursor = decodeCursor(c.req.query("cursor"));
  const before = cursor?.at ?? null;
  const beforeId = cursor?.id ?? null;
  const rows = await c.env.DB.prepare(
    `SELECT * FROM channel_posts
      WHERE channel_id = ?
        AND (?2 IS NULL OR created_at < ?2 OR (created_at = ?2 AND id < ?3))
      ORDER BY created_at DESC, id DESC LIMIT ?4`,
  )
    .bind(channel.id, before, beforeId, limit + 1)
    .all<any>();
  const page = (rows.results ?? []).slice(0, limit);
  const items = [];
  for (const row of page) items.push(await postView(c, c.env, row, user.id));
  const hasMore = (rows.results ?? []).length > limit;
  const last = items[items.length - 1];
  return c.json({ items, next_cursor: hasMore && last ? encodeCursor({ at: last.created_at, id: last.id }) : null });
});

channelRoutes.post("/channels/:id/posts/:postId/view", requireAuth, async (c) => {
  const { user, channel } = await requireChannel(c, { id: c.req.param("id") });
  const post = await c.env.DB.prepare(`SELECT id, view_count FROM channel_posts WHERE id = ? AND channel_id = ?`)
    .bind(c.req.param("postId"), channel.id)
    .first<{ id: string; view_count: number }>();
  if (!post) throw errors.notFound();
  // The insert is the guard: one view per person per post, ever. The column moves only when the row
  // was actually created, so a refresh does not inflate it.
  const inserted = await c.env.DB.prepare(
    `INSERT OR IGNORE INTO channel_post_views (post_id, user_id, viewed_at) VALUES (?, ?, ?)`,
  )
    .bind(post.id, user.id, nowIso())
    .run();
  const counted = (inserted.meta?.changes ?? 0) > 0;
  if (counted) {
    await c.env.DB.prepare(`UPDATE channel_posts SET view_count = view_count + 1 WHERE id = ?`).bind(post.id).run();
  }
  const row = await c.env.DB.prepare(`SELECT view_count FROM channel_posts WHERE id = ?`).bind(post.id).first<{ view_count: number }>();
  return c.json({ view_count: row?.view_count ?? post.view_count, counted });
});

channelRoutes.put("/channels/:id/posts/:postId/reactions", requireAuth, async (c) => {
  const { user, channel, isOwner, follower } = await requireChannel(c, { id: c.req.param("id") });
  const body = await parseJson(c, z.object({ emoji: z.string().min(1).max(16) }));
  if (!isOwner && !follower) throw errors.forbidden("Follow the channel to react.");
  const post = await c.env.DB.prepare(`SELECT id FROM channel_posts WHERE id = ? AND channel_id = ?`)
    .bind(c.req.param("postId"), channel.id)
    .first<{ id: string }>();
  if (!post) throw errors.notFound();
  await c.env.DB.prepare(
    `INSERT INTO channel_post_reactions (post_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(post_id, user_id) DO UPDATE SET emoji = excluded.emoji, created_at = excluded.created_at`,
  )
    .bind(post.id, user.id, body.emoji, nowIso())
    .run();
  const row = await c.env.DB.prepare(`SELECT * FROM channel_posts WHERE id = ?`).bind(post.id).first<any>();
  const view = await postView(c, c.env, row, user.id);
  return c.json({ post_id: post.id, reactions: view.reactions });
});

channelRoutes.delete("/channels/:id/posts/:postId/reactions", requireAuth, async (c) => {
  const { user, channel } = await requireChannel(c, { id: c.req.param("id") });
  const post = await c.env.DB.prepare(`SELECT id FROM channel_posts WHERE id = ? AND channel_id = ?`)
    .bind(c.req.param("postId"), channel.id)
    .first<{ id: string }>();
  if (!post) throw errors.notFound();
  await c.env.DB.prepare(`DELETE FROM channel_post_reactions WHERE post_id = ? AND user_id = ?`)
    .bind(post.id, user.id)
    .run();
  const row = await c.env.DB.prepare(`SELECT * FROM channel_posts WHERE id = ?`).bind(post.id).first<any>();
  const view = await postView(c, c.env, row, user.id);
  return c.json({ post_id: post.id, reactions: view.reactions });
});

channelRoutes.delete("/channels/:id/posts/:postId", requireAuth, async (c) => {
  const { channel } = await requireOwner(c, c.req.param("id"));
  // A tombstone, not a hole: the reaction row and the view count keep their place in a follower's
  // feed, and the text is gone.
  const result = await c.env.DB.prepare(
    `UPDATE channel_posts SET body = NULL, media_id = NULL, deleted_at = ? WHERE id = ? AND channel_id = ?`,
  )
    .bind(nowIso(), c.req.param("postId"), channel.id)
    .run();
  if ((result.meta?.changes ?? 0) === 0) throw errors.notFound();
  return c.body(null, 204);
});

/**
 * The page a copied link opens. No JavaScript, no session, nothing private: the channel's name, what
 * it is about, how many people follow it, and the handle to search for in the app.
 *
 * Private channels answer 404 here, exactly as they do everywhere else, so a link to one is not a
 * way to learn that it exists.
 */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export async function channelLandingPage(c: Context<App>) {
  const handle = (c.req.param("handle") ?? "").toLowerCase();
  const channel = await c.env.DB.prepare(
    `SELECT id, name, description, handle, visibility FROM channels WHERE handle = ?`,
  )
    .bind(handle)
    .first<any>();
  const head = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(channel?.name ?? "قناة غير موجودة")} · رمضان بلس</title>
<style>
 body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#0b1220;color:#e8eef8;
      margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center}
 main{max-width:26rem;padding:2rem;text-align:center}
 h1{font-size:1.5rem;margin:0 0 .5rem}
 p{line-height:1.7;color:#a9b6c9;margin:.4rem 0}
 code{background:#16233a;padding:.15rem .4rem;border-radius:.35rem;color:#e8eef8}
</style></head><body><main>`;
  if (!channel || channel.visibility !== "public") {
    return c.html(
      `${head}<h1>القناة غير موجودة</h1><p>هذا الرابط لا يفتح قناة متاحة.</p></main></body></html>`,
      404,
    );
  }
  const followers = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM channel_followers WHERE channel_id = ?`)
    .bind(channel.id)
    .first<{ n: number }>();
  const posts = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM channel_posts WHERE channel_id = ? AND deleted_at IS NULL`)
    .bind(channel.id)
    .first<{ n: number }>();
  return c.html(
    `${head}
<h1>${escapeHtml(channel.name)}</h1>
${channel.description ? `<p>${escapeHtml(channel.description)}</p>` : ""}
<p>${followers?.n ?? 0} متابع · ${posts?.n ?? 0} منشور</p>
<p>افتح رمضان بلس وابحث عن القناة بالمعرّف <code>${escapeHtml(channel.handle)}</code></p>
</main></body></html>`,
    200,
  );
}

export default channelRoutes;
