import { Hono } from "hono";
import { z } from "zod";
import type { App } from "../types";
import { auth, publicUser, requireAuth } from "../lib/auth";
import { errors, nowIso, parseJson } from "../lib/http";
import { newId } from "../lib/ids";
import { notify } from "../lib/notify";
import { enforceRateLimit } from "../lib/ratelimit";
import { areFriends, conversationMember, isBlockedEitherWay } from "../lib/social";
import { GIFT_BY_ID, GIFTS } from "../domain/gifts";

const giftRoutes = new Hono<App>();

giftRoutes.get("/gifts/catalog", requireAuth, async (c) => {
  return c.json({ items: GIFTS, version: "1" });
});

giftRoutes.post("/gifts", requireAuth, async (c) => {
  const { user } = auth(c);
  await enforceRateLimit(c.env, "gifts", user.id, 20, 86400);
  const body = await parseJson(
    c,
    z.object({
      to_user_id: z.string().max(40),
      gift_id: z.string().max(40),
      message: z.string().max(200).optional(),
      conversation_id: z.string().max(40).optional(),
    }),
  );
  const gift = GIFT_BY_ID.get(body.gift_id);
  if (!gift) throw errors.validation({ gift_id: "Unknown gift." });
  if (body.to_user_id === user.id) throw errors.validation({ to_user_id: "Pick someone else." });
  if (await isBlockedEitherWay(c.env, user.id, body.to_user_id)) throw errors.forbidden("Not available.");
  if (!(await areFriends(c.env, user.id, body.to_user_id))) throw errors.forbidden("Gifts are for friends only.");
  if (body.conversation_id) {
    const member = await conversationMember(c.env, body.conversation_id, user.id);
    if (!member) throw errors.notFound();
  }

  const id = newId();
  const now = nowIso();
  await c.env.DB.prepare(
    `INSERT INTO user_gifts (id, gift_id, from_user_id, to_user_id, message, conversation_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, gift.id, user.id, body.to_user_id, body.message ?? null, body.conversation_id ?? null, now)
    .run();

  const payload = {
    id,
    gift,
    from: await publicUser(c, c.env, user.id),
    to: await publicUser(c, c.env, body.to_user_id),
    message: body.message ?? null,
    conversation_id: body.conversation_id ?? null,
    created_at: now,
  };
  notify(c, c.env, [body.to_user_id], "gift.new", payload);
  return c.json(payload, 201);
});

giftRoutes.get("/gifts/received", requireAuth, async (c) => {
  const { user } = auth(c);
  const rows = await c.env.DB.prepare(`SELECT * FROM user_gifts WHERE to_user_id = ? ORDER BY created_at DESC LIMIT 100`)
    .bind(user.id)
    .all<any>();
  const items = [];
  for (const row of rows.results) {
    items.push({
      id: row.id,
      gift: GIFT_BY_ID.get(row.gift_id) ?? null,
      // A gift someone received is theirs: the sender may be gone, the gift is not. When they are
      // gone, `from` is null and the app draws its own label - never a placeholder name.
      from: row.sender_deleted === 1 || row.from_user_id === null ? null : await publicUser(c, c.env, row.from_user_id),
      sender_deleted: row.sender_deleted === 1 || row.from_user_id === null,
      message: row.message,
      created_at: row.created_at,
      thanked_at: row.thanked_at,
    });
  }
  return c.json({ items, next_cursor: null });
});

giftRoutes.get("/gifts/sent", requireAuth, async (c) => {
  const { user } = auth(c);
  const rows = await c.env.DB.prepare(`SELECT * FROM user_gifts WHERE from_user_id = ? ORDER BY created_at DESC LIMIT 100`)
    .bind(user.id)
    .all<any>();
  const items = [];
  for (const row of rows.results) {
    items.push({
      id: row.id,
      gift: GIFT_BY_ID.get(row.gift_id) ?? null,
      to: await publicUser(c, c.env, row.to_user_id),
      message: row.message,
      created_at: row.created_at,
    });
  }
  return c.json({ items, next_cursor: null });
});

giftRoutes.post("/gifts/:giftId/thank", requireAuth, async (c) => {
  const { user } = auth(c);
  const gift = await c.env.DB.prepare(`SELECT * FROM user_gifts WHERE id = ?`)
    .bind(c.req.param("giftId"))
    .first<any>();
  if (!gift || gift.to_user_id !== user.id) throw errors.notFound();
  if (gift.thanked_at) return c.body(null, 204);
  await c.env.DB.prepare(`UPDATE user_gifts SET thanked_at = ? WHERE id = ?`).bind(nowIso(), gift.id).run();
  notify(c, c.env, [gift.from_user_id], "gift.thanked", { gift_id: gift.id, from_user_id: user.id });
  return c.body(null, 204);
});

export default giftRoutes;
