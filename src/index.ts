import { Hono } from "hono";
import type { App } from "./types";
import { errorResponse, errors } from "./lib/http";
import { auth, requireAuth, serializeMe } from "./lib/auth";
import { verifyJwt } from "./lib/crypto";
import authRoutes from "./routes/auth";
import meRoutes from "./routes/me";
import socialRoutes from "./routes/social";
import chatRoutes from "./routes/chat";
import mediaRoutes from "./routes/media";
import giftRoutes from "./routes/gifts";
import pointRoutes from "./routes/points";
import groupRoutes from "./routes/groups";
import worshipRoutes from "./routes/worship";
import notificationRoutes from "./routes/notifications";
import assistantRoutes from "./routes/assistant";
import referenceRoutes from "./routes/references";
import selfHealRoutes from "./routes/selfheal";
import { getPointsSummary } from "./domain/points";

export { Inbox } from "./durable/inbox";

const app = new Hono<App>();

app.onError((err, c) => errorResponse(c, err));

app.get("/v1/health", (c) =>
  c.json({ status: "ok", version: "1.0.0", time: new Date().toISOString(), environment: c.env.ENVIRONMENT }),
);

app.get("/v1/config", (c) =>
  c.json({
    assistant_enabled: true,
    gifts_catalog_version: "1",
    max_media_bytes: {
      image: Number(c.env.MEDIA_MAX_IMAGE_BYTES ?? 8388608),
      voice: Number(c.env.MEDIA_MAX_VOICE_BYTES ?? 5242880),
      sticker: Number(c.env.MEDIA_MAX_STICKER_BYTES ?? 1048576),
    },
    realtime: "websocket",
  }),
);

app.route("/v1/auth", authRoutes);
app.route("/v1", meRoutes);
app.route("/v1", socialRoutes);
app.route("/v1", chatRoutes);
app.route("/v1", mediaRoutes);
app.route("/v1", giftRoutes);
app.route("/v1", pointRoutes);
app.route("/v1", groupRoutes);
app.route("/v1", worshipRoutes);
app.route("/v1", notificationRoutes);
app.route("/v1", assistantRoutes);
app.route("/v1", referenceRoutes);
app.route("/v1", selfHealRoutes);

app.get("/v1/sync", requireAuth, async (c) => {
  const { user } = auth(c);
  const points = await getPointsSummary(c.env, user.id);
  return c.json({
    server_time: new Date().toISOString(),
    me: await serializeMe(c, c.env, user),
    points,
    friends_changed: true,
    cursor: new Date().toISOString(),
  });
});

/** WebSocket upgrade. The token is verified here; the socket itself lives in the user's Inbox object. */
app.get("/v1/ws", async (c) => {
  const url = new URL(c.req.url);
  const header = c.req.header("authorization") ?? "";
  const token = url.searchParams.get("token") ?? (header.toLowerCase().startsWith("bearer ") ? header.slice(7) : "");
  if (!token) throw errors.unauthorized();
  const payload = await verifyJwt(token, c.env.JWT_SECRET);
  if (!payload || payload.exp * 1000 < Date.now()) throw errors.unauthorized("Invalid or expired token.");
  if (c.req.header("upgrade") !== "websocket") throw errors.validation({ upgrade: "Expected a WebSocket upgrade." });
  const stub = c.env.INBOX.get(c.env.INBOX.idFromName(payload.sub));
  return stub.fetch(new Request("https://inbox/ws", { headers: c.req.raw.headers }));
});

app.notFound((c) => c.json({ error: { code: "not_found", message: "No such endpoint." } }, 404));

export default app;
