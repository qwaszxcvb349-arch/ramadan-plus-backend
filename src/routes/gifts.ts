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
import { appendServerMessage } from "./chat";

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
      // Optional: the app's own duplicate guard. Without one, the gift row's id is used, which is
      // already unique, so a retried request can never add the message to the thread twice.
      client_id: z.string().min(8).max(64).optional(),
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

  // A gift sent in a conversation is also a line in that conversation. Without this it lives only
  // in `/gifts/received`, and neither person sees it where they were talking.
  let chatMessage: any = null;
  if (body.conversation_id) {
    const appended = await appendServerMessage(c, c.env, {
      conversationId: body.conversation_id,
      senderId: user.id,
      type: "gift",
      // The words the sender wrote, or nothing. The gift itself is drawn from `metadata`, so the
      // app never has to parse a name out of a sentence.
      body: body.message ?? null,
      metadata: {
        gift_id: gift.id,
        name_ar: gift.name_ar,
        emoji: gift.emoji,
        category: gift.category,
        user_gift_id: id,
        from_user_id: user.id,
        to_user_id: body.to_user_id,
      },
      clientId: body.client_id ?? `gift-${id}`,
    });
    chatMessage = appended.message;
  }

  const payload = {
    id,
    gift,
    from: await publicUser(c, c.env, user.id),
    to: await publicUser(c, c.env, body.to_user_id),
    message: body.message ?? null,
    conversation_id: body.conversation_id ?? null,
    created_at: now,
    // The message that landed in the thread, so the sender's own screen can show it at once.
    chat_message: chatMessage,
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
  // A thank-you is a card in the thread the gift was sent in, which is what the person who sent the
  // gift sees - not only an event their app has to translate into a message itself.
  if (gift.conversation_id) {
    const fromGift = GIFT_BY_ID.get(gift.gift_id);
    await appendServerMessage(c, c.env, {
      conversationId: gift.conversation_id,
      senderId: user.id,
      type: "card",
      body: null,
      metadata: {
        card_type: "thank_you",
        gift_id: gift.gift_id,
        name_ar: fromGift?.name_ar ?? null,
        emoji: fromGift?.emoji ?? null,
        user_gift_id: gift.id,
      },
      clientId: `thank-${gift.id}`,
    });
  }
  notify(c, c.env, [gift.from_user_id], "gift.thanked", { gift_id: gift.id, from_user_id: user.id });
  return c.body(null, 204);
});

export default giftRoutes;
