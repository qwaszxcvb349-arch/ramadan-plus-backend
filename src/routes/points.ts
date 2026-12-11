import { Hono } from "hono";
import { z } from "zod";
import type { App } from "../types";
import { auth, requireAuth } from "../lib/auth";
import { decodeCursor, encodeCursor, errors, nowIso, parseJson } from "../lib/http";
import { notify } from "../lib/notify";
import { enforceRateLimit } from "../lib/ratelimit";
import { awardPoints, evaluateBadges, getPointsSummary, POINT_VALUES } from "../domain/points";
import { chooseRewards, evaluateRewards, rewardsView } from "../domain/rewards";

const pointRoutes = new Hono<App>();

pointRoutes.get("/points", requireAuth, async (c) => {
  const { user } = auth(c);
  const summary = await getPointsSummary(c.env, user.id);
  const today = nowIso().slice(0, 10);
  const earnedToday = await c.env.DB.prepare(
    `SELECT COALESCE(SUM(amount), 0) AS total FROM point_transactions WHERE user_id = ? AND substr(created_at, 1, 10) = ?`,
  )
    .bind(user.id, today)
    .first<{ total: number }>();
  return c.json({ ...summary, earned_today: earnedToday?.total ?? 0 });
});

pointRoutes.get("/points/transactions", requireAuth, async (c) => {
  const { user } = auth(c);
  const limit = Math.min(Number(c.req.query("limit") ?? 30) || 30, 100);
  const cursor = decodeCursor(c.req.query("cursor"));
  const rows = await c.env.DB.prepare(
    `SELECT * FROM point_transactions WHERE user_id = ? AND created_at < ? ORDER BY created_at DESC LIMIT ?`,
  )
    .bind(user.id, cursor?.created_at ?? "9999", limit + 1)
    .all<any>();
  const items = rows.results.slice(0, limit).map((row: any) => ({
    id: row.id,
    kind: row.kind,
    amount: row.amount,
    balance_after: row.balance_after,
    source_id: row.source_id,
    created_at: row.created_at,
  }));
  const hasMore = rows.results.length > limit;
  return c.json({ items, next_cursor: hasMore ? encodeCursor({ created_at: items[items.length - 1]?.created_at }) : null });
});

pointRoutes.post("/points/events", requireAuth, async (c) => {
  const { user } = auth(c);
  await enforceRateLimit(c.env, "points-events", user.id, 120, 60);
  // Note the shape: kind + source_id only. An "amount" field, if a client sends one, is ignored.
  const body = await parseJson(
    c,
    z.object({
      kind: z.string().max(40),
      source_id: z.string().min(1).max(120),
      metadata: z.record(z.any()).optional(),
    }),
  );
  if (!(body.kind in POINT_VALUES)) {
    throw errors.validation({ kind: `Unknown kind. Allowed: ${Object.keys(POINT_VALUES).join(", ")}` });
  }
  const result = await awardPoints(c.env, user.id, body.kind, body.source_id);
  if (!result.duplicate) {
    const badges = await evaluateBadges(c.env, user.id);
    // Titles, frames and certificates are granted here as well as in the worship routes, so a
    // reward lands on the event that earned it instead of waiting for the rewards screen.
    await evaluateRewards(c.env, user.id);
    notify(c, c.env, [user.id], "points.awarded", {
      amount: result.awarded,
      balance: result.balance,
      kind: body.kind,
      badges_unlocked: badges,
    });
    return c.json({ awarded: result.awarded, balance: result.balance, duplicate: false, badges_unlocked: badges });
  }
  return c.json({ awarded: 0, balance: result.balance, duplicate: true, badges_unlocked: [] });
});

pointRoutes.get("/badges", requireAuth, async (c) => {
  const rows = await c.env.DB.prepare(`SELECT id, name_ar, icon FROM badges ORDER BY id`).all();
  return c.json({ items: rows.results, next_cursor: null });
});

pointRoutes.get("/me/badges", requireAuth, async (c) => {
  const { user } = auth(c);
  const rows = await c.env.DB.prepare(
    `SELECT b.id, b.name_ar, b.icon, ub.earned_at FROM user_badges ub JOIN badges b ON b.id = ub.badge_id
      WHERE ub.user_id = ? ORDER BY ub.earned_at DESC`,
  )
    .bind(user.id)
    .all();
  return c.json({ items: rows.results, next_cursor: null });
});

pointRoutes.get("/me/certificates", requireAuth, async (c) => {
  const { user } = auth(c);
  const rows = await c.env.DB.prepare(
    `SELECT id, type, title_ar, serial, issued_at FROM certificates WHERE user_id = ? ORDER BY issued_at DESC`,
  )
    .bind(user.id)
    .all();
  return c.json({ items: rows.results, next_cursor: null });
});

/**
 * Everything the rewards screen draws in one answer: the points summary, the badge catalogue with
 * what is earned, the titles and frames with what is earned, the certificates, and the selection.
 *
 * It evaluates first. A person who qualified for a title through an older path should see it when
 * they open the screen, not only after their next award; evaluation is idempotent, so reading this
 * endpoint cannot grant anything twice.
 */
pointRoutes.get("/me/rewards", requireAuth, async (c) => {
  const { user } = auth(c);
  await evaluateRewards(c.env, user.id);
  return c.json(await rewardsView(c.env, user.id));
});

/**
 * Sets the title and/or the frame the person shows. A reward that was not earned is refused with
 * 403 - the client cannot grant itself a title by asking for it - and `null` clears the choice.
 */
pointRoutes.put("/me/rewards", requireAuth, async (c) => {
  const { user } = auth(c);
  // The selection is one row per person, so this is not a flood risk, but it is a write and every
  // other write route carries a limiter. 30 a minute is far above a human tapping through frames.
  await enforceRateLimit(c.env, "rewards-choose", user.id, 30, 60);
  // Evaluate before validating: the rewards a person has are the server's rows, and a rule that
  // needs no action ("none") is granted by this call rather than assumed by the route.
  await evaluateRewards(c.env, user.id);
  const body = await parseJson(
    c,
    z.object({
      title_id: z.string().max(40).nullable().optional(),
      frame_id: z.string().max(40).nullable().optional(),
    }),
  );
  try {
    await chooseRewards(c.env, user.id, body);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message === "title_not_earned") throw errors.forbidden("That title has not been earned.");
    if (message === "frame_not_earned") throw errors.forbidden("That frame has not been earned.");
    throw error;
  }
  return c.json(await rewardsView(c.env, user.id));
});

export default pointRoutes;
