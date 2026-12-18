import { Hono } from "hono";
import { z } from "zod";
import type { App } from "../types";
import type { Env } from "../env";
import { auth, requireAuth } from "../lib/auth";
import { errors, nowIso, parseJson } from "../lib/http";
import { newId } from "../lib/ids";
import { notify } from "../lib/notify";
import { enforceRateLimit } from "../lib/ratelimit";
import { POINT_VALUES, awardPoints, evaluateBadges } from "../domain/points";
import { DEED_BY_ID, LIVE_DEEDS, deedsForDay } from "../domain/deeds";
import { areFriends, ensureDirectConversation, isBlockedEitherWay } from "../lib/social";
import { ramadanDayFor, todayInCairo } from "../lib/ramadan";

const worship = new Hono<App>();


function isValidDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}

// ---- daily deeds -----------------------------------------------------------

/** Exported for GET /sync, which must show the same 30 deeds /daily/today would create. */
export async function ensureAssignments(env: Env, userId: string, date: string) {
  const existing = await env.DB.prepare(
    `SELECT * FROM daily_assignments WHERE user_id = ? AND date = ? ORDER BY position ASC`,
  )
    .bind(userId, date)
    .all<any>();
  if (existing.results.length > 0) return existing.results;
  const day = ramadanDayFor(date);
  const deedIds = deedsForDay(userId, day);
  const now = nowIso();
  const statements = deedIds.map((deedId, index) =>
    env.DB.prepare(
      `INSERT OR IGNORE INTO daily_assignments (id, user_id, ramadan_day, date, deed_id, position, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(newId(), userId, day, date, deedId, index, now),
  );
  await env.DB.batch(statements);
  const rows = await env.DB.prepare(`SELECT * FROM daily_assignments WHERE user_id = ? AND date = ? ORDER BY position ASC`)
    .bind(userId, date)
    .all<any>();
  return rows.results;
}

function deedView(row: any) {
  const deed = DEED_BY_ID.get(row.deed_id);
  return {
    assignment_id: row.id,
    deed_id: row.deed_id,
    title_ar: deed?.title_ar ?? "",
    description_ar: deed?.description_ar ?? "",
    points: 15,
    completed_at: row.completed_at,
    // Both fields on every item, so the client parses one shape and never has to ask whether a
    // deed is live. `successor_id` is the same act under a new id, never a similar deed; see
    // docs/API_SPECIFICATION.md at the field.
    // An id the catalogue cannot name is reported as retired: the words are gone, so no client
    // should offer a completion action for it.
    retired: deed ? deed.retired : true,
    successor_id: deed?.successor_id ?? null,
  };
}

worship.get("/daily/today", requireAuth, async (c) => {
  const { user } = auth(c);
  const date = todayInCairo();
  const rows = await ensureAssignments(c.env, user.id, date);
  return c.json({ date, ramadan_day: ramadanDayFor(date), items: rows.map(deedView) });
});

/**
 * The whole catalogue, for a screen that lists the deeds rather than only today's thirty.
 *
 * The app shows what the server assigns, so it needs the server's names - a second list in the app
 * with its own wording is how a deed ends up displayed under one name and scored under another.
 * Read-only: nothing here decides an assignment or a point.
 */
worship.get("/deeds/catalog", requireAuth, async (c) => {
  return c.json({
    items: LIVE_DEEDS.map((deed) => ({
      deed_id: deed.id,
      title_ar: deed.title_ar,
      description_ar: deed.description_ar,
      points: POINT_VALUES.daily_deed ?? 15,
    })),
    total: LIVE_DEEDS.length,
    // Fixed for now: the ids are stable, so a client can cache the list and only refresh on a bump.
    version: "1",
  });
});

worship.post("/daily/:assignmentId/complete", requireAuth, async (c) => {
  const { user } = auth(c);
  const assignment = await c.env.DB.prepare(`SELECT * FROM daily_assignments WHERE id = ? AND user_id = ?`)
    .bind(c.req.param("assignmentId"), user.id)
    .first<any>();
  if (!assignment) throw errors.notFound();
  if (assignment.completed_at) {
    return c.json({ completed_at: assignment.completed_at, points_awarded: 0, duplicate: true });
  }
  const now = nowIso();
  await c.env.DB.prepare(`UPDATE daily_assignments SET completed_at = ? WHERE id = ?`).bind(now, assignment.id).run();
  const award = await awardPoints(c.env, user.id, "daily_deed", assignment.id);
  const badges = await evaluateBadges(c.env, user.id);
  notify(c, c.env, [user.id], "points.awarded", { amount: award.awarded, balance: award.balance, kind: "daily_deed" });
  return c.json({ completed_at: now, points_awarded: award.awarded, balance: award.balance, badges_unlocked: badges });
});

worship.post("/daily/request-extra", requireAuth, async (c) => {
  const { user } = auth(c);
  await enforceRateLimit(c.env, "daily-extra", user.id, 10, 3600);
  const date = todayInCairo();
  const rows = await ensureAssignments(c.env, user.id, date);
  const used = new Set(rows.map((r: any) => r.deed_id));
  const target = rows.find((r: any) => !r.completed_at);
  if (!target) throw errors.conflict("Every deed today is already completed.");
  const replacement = LIVE_DEEDS.find((d) => !used.has(d.id));
  if (!replacement) throw errors.conflict("No unused deed left in the pool.");
  await c.env.DB.prepare(`UPDATE daily_assignments SET deed_id = ? WHERE id = ?`).bind(replacement.id, target.id).run();
  return c.json(deedView({ ...target, deed_id: replacement.id }));
});

worship.get("/daily/history", requireAuth, async (c) => {
  const { user } = auth(c);
  const from = c.req.query("from") ?? "0000-01-01";
  const to = c.req.query("to") ?? "9999-12-31";
  const rows = await c.env.DB.prepare(
    `SELECT date, COUNT(*) AS total, SUM(CASE WHEN completed_at IS NOT NULL THEN 1 ELSE 0 END) AS done
       FROM daily_assignments WHERE user_id = ? AND date >= ? AND date <= ?
      GROUP BY date ORDER BY date DESC LIMIT 60`,
  )
    .bind(user.id, from, to)
    .all<any>();
  return c.json({
    items: rows.results.map((r: any) => ({ date: r.date, total: r.total, completed: r.done })),
    next_cursor: null,
  });
});

// ---- Fajr ------------------------------------------------------------------

async function fajrSummary(env: Env, userId: string) {
  const rows = await env.DB.prepare(`SELECT date FROM fajr_records WHERE user_id = ? ORDER BY date DESC LIMIT 400`)
    .bind(userId)
    .all<{ date: string }>();
  const dates = rows.results.map((r: { date: string }) => r.date);
  let streak = 0;
  if (dates.length > 0) {
    let cursor = new Date(`${dates[0]}T00:00:00Z`);
    const set = new Set(dates);
    for (;;) {
      const key = cursor.toISOString().slice(0, 10);
      if (!set.has(key)) break;
      streak++;
      cursor = new Date(cursor.getTime() - 86400000);
    }
  }
  return { total_days: dates.length, streak_days: streak };
}

worship.post("/fajr/records", requireAuth, async (c) => {
  const { user } = auth(c);
  const body = await parseJson(c, z.object({ date: z.string().max(10).optional() }));
  const date = body.date ?? todayInCairo();
  if (!isValidDate(date)) throw errors.validation({ date: "Expected YYYY-MM-DD." });
  if (date > todayInCairo()) throw errors.validation({ date: "Cannot record a future day." });

  const insert = await c.env.DB.prepare(
    `INSERT OR IGNORE INTO fajr_records (user_id, date, created_at) VALUES (?, ?, ?)`,
  )
    .bind(user.id, date, nowIso())
    .run();
  const duplicate = (insert.meta?.changes ?? 0) === 0;
  const award = duplicate ? { awarded: 0, balance: 0 } : await awardPoints(c.env, user.id, "fajr_record", date);
  const badges = await evaluateBadges(c.env, user.id);
  const summary = await fajrSummary(c.env, user.id);
  return c.json(
    {
      date,
      duplicate,
      points_awarded: award.awarded,
      streak_days: summary.streak_days,
      total_days: summary.total_days,
      badges_unlocked: badges,
    },
    201,
  );
});

worship.get("/fajr/records", requireAuth, async (c) => {
  const { user } = auth(c);
  const from = c.req.query("from") ?? "0000-01-01";
  const to = c.req.query("to") ?? "9999-12-31";
  const rows = await c.env.DB.prepare(
    `SELECT date, created_at FROM fajr_records WHERE user_id = ? AND date >= ? AND date <= ? ORDER BY date DESC LIMIT 400`,
  )
    .bind(user.id, from, to)
    .all();
  return c.json({ items: rows.results, next_cursor: null });
});

worship.get("/fajr/summary", requireAuth, async (c) => {
  const { user } = auth(c);
  const summary = await fajrSummary(c.env, user.id);
  const milestones = [3, 7, 15, 30];
  const next = milestones.find((m) => m > summary.total_days) ?? null;
  return c.json({ ...summary, next_badge_at: next });
});

// ---- Quran -----------------------------------------------------------------

worship.put("/quran/progress", requireAuth, async (c) => {
  const { user } = auth(c);
  const body = await parseJson(
    c,
    z.object({
      surah: z.number().int().min(1).max(114),
      ayah: z.number().int().min(1).max(286),
      page: z.number().int().min(1).max(604),
      juz: z.number().int().min(1).max(30),
      client_updated_at: z.string().min(10).max(40),
    }),
  );
  const existing = await c.env.DB.prepare(`SELECT * FROM quran_progress WHERE user_id = ?`).bind(user.id).first<any>();
  if (existing && existing.client_updated_at > body.client_updated_at) {
    return c.json({ ...existing, stale: true });
  }
  await c.env.DB.prepare(
    `INSERT INTO quran_progress (user_id, surah, ayah, page, juz, client_updated_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
     ON CONFLICT(user_id) DO UPDATE SET surah = ?2, ayah = ?3, page = ?4, juz = ?5,
       client_updated_at = ?6, updated_at = ?7`,
  )
    .bind(user.id, body.surah, body.ayah, body.page, body.juz, body.client_updated_at, nowIso())
    .run();
  return c.json({ ...body, updated_at: nowIso(), stale: false });
});

worship.get("/quran/progress", requireAuth, async (c) => {
  const { user } = auth(c);
  const row = await c.env.DB.prepare(`SELECT * FROM quran_progress WHERE user_id = ?`).bind(user.id).first<any>();
  if (!row) return c.json({ surah: null, ayah: null, page: null, juz: null, client_updated_at: null });
  return c.json(row);
});

worship.post("/quran/bookmarks", requireAuth, async (c) => {
  const { user } = auth(c);
  const body = await parseJson(
    c,
    z.object({
      surah: z.number().int().min(1).max(114),
      ayah: z.number().int().min(1).max(286),
      page: z.number().int().min(1).max(604),
      label: z.string().max(100).optional(),
    }),
  );
  const id = newId();
  const now = nowIso();
  await c.env.DB.prepare(
    `INSERT INTO quran_bookmarks (id, user_id, surah, ayah, page, label, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, user.id, body.surah, body.ayah, body.page, body.label ?? null, now)
    .run();
  return c.json({ id, ...body, created_at: now }, 201);
});

worship.get("/quran/bookmarks", requireAuth, async (c) => {
  const { user } = auth(c);
  const rows = await c.env.DB.prepare(`SELECT * FROM quran_bookmarks WHERE user_id = ? ORDER BY created_at DESC LIMIT 200`)
    .bind(user.id)
    .all();
  return c.json({ items: rows.results, next_cursor: null });
});

worship.delete("/quran/bookmarks/:id", requireAuth, async (c) => {
  const { user } = auth(c);
  const res = await c.env.DB.prepare(`DELETE FROM quran_bookmarks WHERE id = ? AND user_id = ?`)
    .bind(c.req.param("id"), user.id)
    .run();
  if ((res.meta?.changes ?? 0) === 0) throw errors.notFound();
  return c.body(null, 204);
});

worship.post("/quran/notes", requireAuth, async (c) => {
  const { user } = auth(c);
  const body = await parseJson(
    c,
    z.object({
      surah: z.number().int().min(1).max(114),
      ayah: z.number().int().min(1).max(286),
      body: z.string().min(1).max(2000),
    }),
  );
  const id = newId();
  const now = nowIso();
  await c.env.DB.prepare(
    `INSERT INTO quran_notes (id, user_id, surah, ayah, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, user.id, body.surah, body.ayah, body.body, now, now)
    .run();
  return c.json({ id, ...body, created_at: now, updated_at: now }, 201);
});

worship.get("/quran/notes", requireAuth, async (c) => {
  const { user } = auth(c);
  const rows = await c.env.DB.prepare(`SELECT * FROM quran_notes WHERE user_id = ? ORDER BY created_at DESC LIMIT 200`)
    .bind(user.id)
    .all();
  return c.json({ items: rows.results, next_cursor: null });
});

worship.patch("/quran/notes/:id", requireAuth, async (c) => {
  const { user } = auth(c);
  const body = await parseJson(c, z.object({ body: z.string().min(1).max(2000) }));
  const res = await c.env.DB.prepare(`UPDATE quran_notes SET body = ?, updated_at = ? WHERE id = ? AND user_id = ?`)
    .bind(body.body, nowIso(), c.req.param("id"), user.id)
    .run();
  if ((res.meta?.changes ?? 0) === 0) throw errors.notFound();
  const row = await c.env.DB.prepare(`SELECT * FROM quran_notes WHERE id = ?`).bind(c.req.param("id")).first();
  return c.json(row);
});

worship.delete("/quran/notes/:id", requireAuth, async (c) => {
  const { user } = auth(c);
  const res = await c.env.DB.prepare(`DELETE FROM quran_notes WHERE id = ? AND user_id = ?`)
    .bind(c.req.param("id"), user.id)
    .run();
  if ((res.meta?.changes ?? 0) === 0) throw errors.notFound();
  return c.body(null, 204);
});

worship.post("/quran/khatma", requireAuth, async (c) => {
  const { user } = auth(c);
  const body = await parseJson(
    c,
    z.object({ pages_per_day: z.number().int().min(1).max(604), start_date: z.string().max(10).optional() }),
  );
  const id = newId();
  const start = body.start_date ?? todayInCairo();
  if (!isValidDate(start)) throw errors.validation({ start_date: "Expected YYYY-MM-DD." });
  const now = nowIso();
  await c.env.DB.prepare(
    `UPDATE khatma_plans SET status = 'abandoned' WHERE user_id = ? AND status = 'active'`,
  )
    .bind(user.id)
    .run();
  await c.env.DB.prepare(
    `INSERT INTO khatma_plans (id, user_id, pages_per_day, start_date, status, created_at) VALUES (?, ?, ?, ?, 'active', ?)`,
  )
    .bind(id, user.id, body.pages_per_day, start, now)
    .run();
  return c.json({ id, pages_per_day: body.pages_per_day, start_date: start, status: "active", total_pages: 604 }, 201);
});

worship.get("/quran/khatma", requireAuth, async (c) => {
  const { user } = auth(c);
  const plan = await c.env.DB.prepare(`SELECT * FROM khatma_plans WHERE user_id = ? ORDER BY created_at DESC LIMIT 1`)
    .bind(user.id)
    .first<any>();
  if (!plan) return c.json({ plan: null, pages_read: 0, total_pages: 604 });
  const read = await c.env.DB.prepare(`SELECT COALESCE(SUM(pages_read), 0) AS total FROM khatma_progress WHERE plan_id = ?`)
    .bind(plan.id)
    .first<{ total: number }>();
  return c.json({ plan, pages_read: read?.total ?? 0, total_pages: 604 });
});

worship.post("/quran/khatma/progress", requireAuth, async (c) => {
  const { user } = auth(c);
  const body = await parseJson(
    c,
    z.object({ pages_read: z.number().int().min(0).max(604), date: z.string().max(10).optional() }),
  );
  const date = body.date ?? todayInCairo();
  if (!isValidDate(date)) throw errors.validation({ date: "Expected YYYY-MM-DD." });
  const plan = await c.env.DB.prepare(`SELECT * FROM khatma_plans WHERE user_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1`)
    .bind(user.id)
    .first<any>();
  if (!plan) throw errors.notFound("No active khatma plan.");
  await c.env.DB.prepare(
    `INSERT INTO khatma_progress (plan_id, date, pages_read, updated_at) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(plan_id, date) DO UPDATE SET pages_read = ?3, updated_at = ?4`,
  )
    .bind(plan.id, date, body.pages_read, nowIso())
    .run();
  const total = await c.env.DB.prepare(`SELECT COALESCE(SUM(pages_read), 0) AS total FROM khatma_progress WHERE plan_id = ?`)
    .bind(plan.id)
    .first<{ total: number }>();
  const pagesRead = total?.total ?? 0;
  let completed = false;
  if (pagesRead >= 604 && plan.status === "active") {
    completed = true;
    await c.env.DB.prepare(`UPDATE khatma_plans SET status = 'completed', completed_at = ? WHERE id = ?`)
      .bind(nowIso(), plan.id)
      .run();
    await awardPoints(c.env, user.id, "khatma_complete", plan.id);
    const serial = `KH-${plan.id.slice(-8)}`;
    await c.env.DB.prepare(
      `INSERT OR IGNORE INTO certificates (id, user_id, type, title_ar, serial, issued_at) VALUES (?, ?, 'khatma', 'شهادة إتمام الختمة', ?, ?)`,
    )
      .bind(newId(), user.id, serial, nowIso())
      .run();
    await evaluateBadges(c.env, user.id);
  }
  return c.json({ plan_id: plan.id, pages_read: pagesRead, total_pages: 604, completed });
});

worship.post("/quran/share", requireAuth, async (c) => {
  const { user } = auth(c);
  const body = await parseJson(
    c,
    z.object({
      to_user_id: z.string().max(40).optional(),
      group_id: z.string().max(40).optional(),
      surah: z.number().int().min(1).max(114),
      ayah: z.number().int().min(1).max(286),
    }),
  );
  let conversationId: string;
  if (body.to_user_id) {
    if (await isBlockedEitherWay(c.env, user.id, body.to_user_id)) throw errors.forbidden("Not available.");
    if (!(await areFriends(c.env, user.id, body.to_user_id))) throw errors.forbidden("Sharing is for friends only.");
    conversationId = await ensureDirectConversation(c.env, user.id, body.to_user_id);
  } else if (body.group_id) {
    const member = await c.env.DB.prepare(`SELECT 1 AS ok FROM group_members WHERE group_id = ? AND user_id = ?`)
      .bind(body.group_id, user.id)
      .first();
    if (!member) throw errors.notFound();
    const conversation = await c.env.DB.prepare(`SELECT id FROM conversations WHERE group_id = ?`)
      .bind(body.group_id)
      .first<{ id: string }>();
    if (!conversation) throw errors.notFound();
    conversationId = conversation.id;
  } else {
    throw errors.validation({ target: "Provide to_user_id or group_id." });
  }
  const id = newId();
  const now = nowIso();
  await c.env.DB.prepare(
    `INSERT INTO messages (id, conversation_id, seq, sender_id, type, body, metadata, client_id, created_at)
     SELECT ?1, ?2, COALESCE(MAX(seq), 0) + 1, ?3, 'quran_position', NULL, ?4, ?5, ?6
       FROM messages WHERE conversation_id = ?2`,
  )
    .bind(id, conversationId, user.id, JSON.stringify({ surah: body.surah, ayah: body.ayah }), `share-${id}`, now)
    .run();
  await c.env.DB.prepare(`UPDATE conversations SET last_message_at = ? WHERE id = ?`).bind(now, conversationId).run();
  return c.json({ message_id: id, conversation_id: conversationId }, 201);
});

export default worship;
