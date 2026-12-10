import { Hono } from "hono";
import { z } from "zod";
import type { App } from "../types";
import { auth, requireAuth, upsertDevice } from "../lib/auth";
import { errors, nowIso, parseJson } from "../lib/http";
import { newId } from "../lib/ids";

const notificationRoutes = new Hono<App>();

notificationRoutes.post("/devices", requireAuth, async (c) => {
  const { user } = auth(c);
  const body = await parseJson(
    c,
    z.object({
      fcm_token: z.string().min(10).max(4096),
      platform: z.string().max(40).optional(),
      device_id: z.string().min(1).max(200),
      locale: z.string().max(10).optional(),
    }),
  );
  const deviceId = await upsertDevice(c.env, user.id, body.device_id, undefined, body.platform);
  await c.env.DB.prepare(`UPDATE devices SET fcm_token = ?, locale = COALESCE(?, locale), last_seen_at = ? WHERE id = ?`)
    .bind(body.fcm_token, body.locale ?? null, nowIso(), deviceId)
    .run();
  return c.json({ id: deviceId, platform: body.platform ?? null, locale: body.locale ?? "ar" }, 201);
});

notificationRoutes.delete("/devices/:deviceId", requireAuth, async (c) => {
  const { user } = auth(c);
  const res = await c.env.DB.prepare(`DELETE FROM devices WHERE id = ? AND user_id = ?`)
    .bind(c.req.param("deviceId"), user.id)
    .run();
  if ((res.meta?.changes ?? 0) === 0) throw errors.notFound();
  return c.body(null, 204);
});

notificationRoutes.get("/notifications", requireAuth, async (c) => {
  const { user } = auth(c);
  const rows = await c.env.DB.prepare(
    `SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 100`,
  )
    .bind(user.id)
    .all<any>();
  return c.json({
    items: rows.results.map((row: any) => ({
      id: row.id,
      type: row.type,
      title_ar: row.title_ar,
      body_ar: row.body_ar,
      data: row.data ? JSON.parse(row.data) : {},
      read_at: row.read_at,
      created_at: row.created_at,
    })),
    next_cursor: null,
  });
});

notificationRoutes.post("/notifications/read", requireAuth, async (c) => {
  const { user } = auth(c);
  const body = await parseJson(c, z.object({ ids: z.array(z.string().max(40)).max(200) }));
  const now = nowIso();
  for (const id of body.ids) {
    await c.env.DB.prepare(`UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ? AND read_at IS NULL`)
      .bind(now, id, user.id)
      .run();
  }
  return c.body(null, 204);
});

export default notificationRoutes;

/** Server-side push would live here. It is deliberately not faked: no FCM service account exists yet. */
export async function queueNotification(
  env: any,
  userId: string,
  type: string,
  titleAr: string,
  bodyAr: string,
  data: Record<string, unknown> = {},
) {
  await env.DB.prepare(
    `INSERT INTO notifications (id, user_id, type, title_ar, body_ar, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(newId(), userId, type, titleAr, bodyAr, JSON.stringify(data), nowIso())
    .run();
}
