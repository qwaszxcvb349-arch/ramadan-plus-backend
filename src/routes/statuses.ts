import { Hono } from "hono";
import { z } from "zod";
import type { Context } from "hono";
import type { App } from "../types";
import type { Env } from "../env";
import { auth, mediaUrl, publicUser, requireAuth } from "../lib/auth";
import { errors, nowIso, parseJson } from "../lib/http";
import { newId } from "../lib/ids";
import { enforceRateLimit } from "../lib/ratelimit";
import { areFriends, isBlockedEitherWay } from "../lib/social";
import { canSeeStatuses } from "../lib/status-visibility";
import { deleteMedia } from "../lib/storage";

/**
 * Statuses: a picture or a line of text that lives 24 hours.
 *
 * The expiry is written on the row at creation, so "is it still there" is one comparison, and the
 * media behind an image status is uploaded with `purpose=status`, which puts a 24-hour TTL on the
 * bytes in KV as well. The row is the record; the TTL is what guarantees the bytes go even if the
 * cleanup never runs.
 *
 * Visibility is friends only, and blocking wins: someone you blocked does not see your statuses
 * and you do not see theirs, whatever the friend rows say.
 */
const statusRoutes = new Hono<App>();

const STATUS_TTL_MS = 24 * 60 * 60 * 1000;

interface StatusRow {
  id: string;
  user_id: string;
  kind: string;
  body: string | null;
  media_id: string | null;
  created_at: string;
  expires_at: string;
  seen_count?: number;
}

function statusView(c: Context<App>, row: StatusRow, seen = false) {
  return {
    id: row.id,
    user_id: row.user_id,
    kind: row.kind,
    body: row.body,
    media_id: row.media_id,
    media_url: mediaUrl(c, row.media_id),
    created_at: row.created_at,
    expires_at: row.expires_at,
    seen,
    seen_count: row.seen_count ?? 0,
  };
}

/**
 * Post a status. `kind=text` needs a body, `kind=image` needs a media id uploaded with
 * `purpose=status` so its bytes expire with it.
 */
statusRoutes.post("/statuses", requireAuth, async (c) => {
  const { user } = auth(c);
  await enforceRateLimit(c.env, "statuses", user.id, 30, 3600);
  const body = await parseJson(
    c,
    z.object({
      kind: z.enum(["text", "image"]),
      body: z.string().max(700).optional(),
      media_id: z.string().max(40).optional(),
    }),
  );

  if (body.kind === "text" && !body.body?.trim()) {
    throw errors.validation({ body: "A text status needs a body." });
  }
  if (body.kind === "image") {
    if (!body.media_id) throw errors.validation({ media_id: "An image status needs a media_id." });
    const media = await c.env.DB.prepare(`SELECT id, owner_id, expires_at FROM media WHERE id = ?`)
      .bind(body.media_id)
      .first<{ id: string; owner_id: string; expires_at: string | null }>();
    if (!media || media.owner_id !== user.id) throw errors.validation({ media_id: "Unknown media." });
    // A file uploaded for a message has no expiry and would outlive the status it is posted as.
    if (!media.expires_at) {
      throw errors.validation({ media_id: "Upload the file with purpose=status before posting it as a status." });
    }
  }

  const id = newId();
  const now = nowIso();
  const expiresAt = new Date(Date.now() + STATUS_TTL_MS).toISOString();
  await c.env.DB.prepare(
    `INSERT INTO statuses (id, user_id, kind, body, media_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, user.id, body.kind, body.body?.trim() ?? null, body.media_id ?? null, now, expiresAt)
    .run();

  return c.json(
    statusView(c, {
      id,
      user_id: user.id,
      kind: body.kind,
      body: body.body?.trim() ?? null,
      media_id: body.media_id ?? null,
      created_at: now,
      expires_at: expiresAt,
    }),
    201,
  );
});

/**
 * My own statuses plus my friends', newest first, grouped by author. This is the one call the
 * statuses screen makes: an author appears once, with `unseen_count` telling the client whether to
 * draw a ring.
 */
statusRoutes.get("/statuses", requireAuth, async (c) => {
  const { user } = auth(c);
  const now = nowIso();
  const rows = await c.env.DB.prepare(
    `SELECT s.id, s.user_id, s.kind, s.body, s.media_id, s.created_at, s.expires_at,
            (SELECT COUNT(*) FROM status_views v WHERE v.status_id = s.id) AS seen_count,
            EXISTS (SELECT 1 FROM status_views v2 WHERE v2.status_id = s.id AND v2.viewer_id = ?1) AS seen
       FROM statuses s
      WHERE s.expires_at > ?2
        AND (
          s.user_id = ?1
          OR EXISTS (
            -- A friendship is one row holding the pair in id order (friends has CHECK user_id <
            -- friend_id), so it has to be matched from either side.
            SELECT 1 FROM friends f
             WHERE (f.user_id = ?1 AND f.friend_id = s.user_id)
                OR (f.friend_id = ?1 AND f.user_id = s.user_id)
          )
          -- An allow list can name somebody who is not a friend, and that is the point of it.
          OR EXISTS (
            SELECT 1 FROM status_visibility_entries e
             WHERE e.owner_id = s.user_id AND e.user_id = ?1 AND e.kind = 'allow'
          )
        )
      ORDER BY s.created_at DESC`,
  )
    .bind(user.id, now)
    .all<any>();

  // One rule for every read: the same helper decides here, on a single author's page, and when a
  // viewer tries to mark something seen.
  const allowed = new Map<string, boolean>();
  for (const row of rows.results ?? []) {
    if (!allowed.has(row.user_id)) allowed.set(row.user_id, await canSeeStatuses(c.env, user.id, row.user_id));
  }

  const byAuthor = new Map<string, { user_id: string; statuses: any[]; unseen_count: number }>();
  for (const row of rows.results ?? []) {
    if (!allowed.get(row.user_id)) continue;
    let bucket = byAuthor.get(row.user_id);
    if (!bucket) {
      bucket = { user_id: row.user_id, statuses: [], unseen_count: 0 };
      byAuthor.set(row.user_id, bucket);
    }
    const seen = Boolean(row.seen);
    bucket.statuses.push(statusView(c, row as StatusRow, seen));
    if (!seen && row.user_id !== user.id) bucket.unseen_count += 1;
  }

  const items = [];
  for (const bucket of byAuthor.values()) {
    items.push({
      user: await publicUser(c, c.env, bucket.user_id),
      statuses: bucket.statuses,
      unseen_count: bucket.unseen_count,
      latest_at: bucket.statuses[0]?.created_at ?? null,
    });
  }
  // Mine first, then whoever posted most recently: the order a person expects to find them in.
  items.sort((a, b) => {
    const aMine = a.user?.id === user.id;
    const bMine = b.user?.id === user.id;
    if (aMine && !bMine) return -1;
    if (bMine && !aMine) return 1;
    return (b.latest_at ?? "").localeCompare(a.latest_at ?? "");
  });
  return c.json({ items, next_cursor: null });
});

/** One author's live statuses. Friends or me only; a blocked pair sees nothing. */
statusRoutes.get("/statuses/:userId", requireAuth, async (c) => {
  const { user } = auth(c);
  const target = c.req.param("userId");
  // Somebody outside an allow list, or excluded, or blocked, learns nothing: the same 404 a person
  // who does not exist gets.
  if (!(await canSeeStatuses(c.env, user.id, target))) throw errors.notFound();
  const rows = await c.env.DB.prepare(
    `SELECT s.id, s.user_id, s.kind, s.body, s.media_id, s.created_at, s.expires_at,
            (SELECT COUNT(*) FROM status_views v WHERE v.status_id = s.id) AS seen_count,
            EXISTS (SELECT 1 FROM status_views v2 WHERE v2.status_id = s.id AND v2.viewer_id = ?2) AS seen
       FROM statuses s WHERE s.user_id = ?1 AND s.expires_at > ?3 ORDER BY s.created_at ASC`,
  )
    .bind(target, user.id, nowIso())
    .all<any>();
  return c.json({
    user: await publicUser(c, c.env, target),
    items: (rows.results ?? []).map((row) => statusView(c, row as StatusRow, Boolean(row.seen))),
    next_cursor: null,
  });
});

/** Mark one status seen. Idempotent, and the owner is not counted as a viewer of their own. */
statusRoutes.post("/statuses/:statusId/seen", requireAuth, async (c) => {
  const { user } = auth(c);
  const row = await c.env.DB.prepare(`SELECT id, user_id, expires_at FROM statuses WHERE id = ?`)
    .bind(c.req.param("statusId"))
    .first<{ id: string; user_id: string; expires_at: string }>();
  if (!row || row.expires_at <= nowIso()) throw errors.notFound();
  if (row.user_id !== user.id) {
    if (!(await canSeeStatuses(c.env, user.id, row.user_id))) throw errors.notFound();
    await c.env.DB.prepare(
      `INSERT OR IGNORE INTO status_views (status_id, viewer_id, seen_at) VALUES (?, ?, ?)`,
    )
      .bind(row.id, user.id, nowIso())
      .run();
  }
  return c.body(null, 204);
});

/**
 * Who saw one of my statuses, newest first.
 *
 * Owner only, and an expired status is gone as far as this route is concerned: the same 404 a
 * status that never existed gets, so the sheet cannot be used to read somebody else's audience.
 * Newest first because the sheet opens at the top and the interesting rows are the recent ones;
 * paging is a keyset cursor on (seen_at, viewer_id), so a view arriving mid-page cannot make a row
 * repeat or vanish.
 */
statusRoutes.get("/statuses/:statusId/viewers", requireAuth, async (c) => {
  const { user } = auth(c);
  const row = await c.env.DB.prepare(`SELECT id, user_id, expires_at FROM statuses WHERE id = ?`)
    .bind(c.req.param("statusId"))
    .first<{ id: string; user_id: string; expires_at: string }>();
  if (!row || row.user_id !== user.id || row.expires_at <= nowIso()) throw errors.notFound();

  const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 50) || 50, 1), 200);
  const cursor = c.req.query("cursor");
  let after: { seen_at: string; viewer_id: string } | null = null;
  if (cursor) {
    try {
      const decoded = JSON.parse(atob(cursor)) as { seen_at?: string; viewer_id?: string };
      if (typeof decoded.seen_at === "string" && typeof decoded.viewer_id === "string") {
        after = { seen_at: decoded.seen_at, viewer_id: decoded.viewer_id };
      }
    } catch {
      throw errors.validation({ cursor: "That cursor is not one this route made." });
    }
    if (!after) throw errors.validation({ cursor: "That cursor is not one this route made." });
  }

  const rows = after
    ? await c.env.DB.prepare(
        `SELECT viewer_id, seen_at FROM status_views
          WHERE status_id = ?1 AND viewer_id != ?2
            AND (seen_at < ?3 OR (seen_at = ?3 AND viewer_id < ?4))
          ORDER BY seen_at DESC, viewer_id DESC LIMIT ?5`,
      )
        .bind(row.id, user.id, after.seen_at, after.viewer_id, limit + 1)
        .all<{ viewer_id: string; seen_at: string }>()
    : await c.env.DB.prepare(
        `SELECT viewer_id, seen_at FROM status_views
          WHERE status_id = ?1 AND viewer_id != ?2
          ORDER BY seen_at DESC, viewer_id DESC LIMIT ?3`,
      )
        .bind(row.id, user.id, limit + 1)
        .all<{ viewer_id: string; seen_at: string }>();

  const found = rows.results ?? [];
  const page = found.slice(0, limit);
  const last = page[page.length - 1];
  const items = await Promise.all(
    page.map(async (v) => ({ user: await publicUser(c, c.env, v.viewer_id), seen_at: v.seen_at })),
  );
  return c.json({
    items,
    next_cursor:
      found.length > limit && last ? btoa(JSON.stringify({ seen_at: last.seen_at, viewer_id: last.viewer_id })) : null,
  });
});

/** Delete my own status now rather than waiting for it to expire, and take its bytes with it. */
statusRoutes.delete("/statuses/:statusId", requireAuth, async (c) => {
  const { user } = auth(c);
  const row = await c.env.DB.prepare(`SELECT id, user_id, media_id FROM statuses WHERE id = ?`)
    .bind(c.req.param("statusId"))
    .first<{ id: string; user_id: string; media_id: string | null }>();
  if (!row || row.user_id !== user.id) throw errors.notFound();
  await c.env.DB.prepare(`DELETE FROM statuses WHERE id = ?`).bind(row.id).run();
  if (row.media_id) {
    const media = await c.env.DB.prepare(`SELECT r2_key FROM media WHERE id = ?`)
      .bind(row.media_id)
      .first<{ r2_key: string }>();
    await c.env.DB.prepare(`DELETE FROM media WHERE id = ?`).bind(row.media_id).run();
    if (media) await deleteMedia(c.env, media.r2_key);
  }
  return c.body(null, 204);
});

/**
 * Delete what has expired: the rows, their media rows, and the KV objects behind them.
 *
 * Runs from the scheduled handler (see src/index.ts). The KV TTL already makes the bytes go, so
 * this is about the database: without it, every status ever posted stays a row forever.
 */
export async function purgeExpiredStatuses(env: Env): Promise<number> {
  const now = nowIso();
  const expired = await env.DB.prepare(`SELECT id, media_id FROM statuses WHERE expires_at <= ? LIMIT 500`)
    .bind(now)
    .all<{ id: string; media_id: string | null }>();
  const rows = expired.results ?? [];
  if (rows.length === 0) return 0;
  for (const row of rows) {
    if (row.media_id) {
      const media = await env.DB.prepare(`SELECT r2_key FROM media WHERE id = ?`)
        .bind(row.media_id)
        .first<{ r2_key: string }>();
      if (media) await deleteMedia(env, media.r2_key);
      await env.DB.prepare(`DELETE FROM media WHERE id = ?`).bind(row.media_id).run();
    }
    await env.DB.prepare(`DELETE FROM statuses WHERE id = ?`).bind(row.id).run();
  }
  return rows.length;
}

export default statusRoutes;
