import { Hono } from "hono";
import type { App } from "../types";
import { auth, mediaUrl, requireAuth } from "../lib/auth";
import { errors } from "../lib/http";
import { newId } from "../lib/ids";
import { notify } from "../lib/notify";
import { enforceRateLimit } from "../lib/ratelimit";
import { conversationMember, conversationMemberIds } from "../lib/social";
import { getMedia, putMedia } from "../lib/storage";

const mediaRoutes = new Hono<App>();

const ALLOWED: Record<string, { mime: string[]; limitKey: string }> = {
  image: { mime: ["image/jpeg", "image/png", "image/webp"], limitKey: "MEDIA_MAX_IMAGE_BYTES" },
  voice: { mime: ["audio/mp4", "audio/m4a", "audio/aac", "audio/mpeg", "audio/ogg"], limitKey: "MEDIA_MAX_VOICE_BYTES" },
  sticker: { mime: ["image/webp", "image/png"], limitKey: "MEDIA_MAX_STICKER_BYTES" },
};

/** Sniff the real type from magic bytes. The client's Content-Type is a claim, not evidence. */
export function sniffMime(bytes: Uint8Array): string | null {
  const startsWith = (...sig: number[]) => sig.every((b, i) => bytes[i] === b);
  if (startsWith(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (
    startsWith(0x52, 0x49, 0x46, 0x46) &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (startsWith(0x4f, 0x67, 0x67, 0x53)) return "audio/ogg";
  if (startsWith(0x49, 0x44, 0x33)) return "audio/mpeg";
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return "audio/mp4";
  if (startsWith(0xff, 0xfb) || startsWith(0xff, 0xf3) || startsWith(0xff, 0xf2)) return "audio/mpeg";
  if (startsWith(0xff, 0xf1) || startsWith(0xff, 0xf9)) return "audio/aac";
  return null;
}

mediaRoutes.post("/media", requireAuth, async (c) => {
  const { user } = auth(c);
  await enforceRateLimit(c.env, "media-upload", user.id, 20, 3600);

  let form: FormData;
  try {
    form = await c.req.formData();
  } catch {
    throw errors.validation({ body: "Expected multipart/form-data." });
  }
  const kind = String(form.get("kind") ?? "");
  const rule = ALLOWED[kind];
  if (!rule) throw errors.validation({ kind: "kind must be image, voice or sticker." });
  const raw = form.get("file");
  if (!raw || typeof raw === "string") throw errors.validation({ file: "Missing file." });
  const file = raw as unknown as { size: number; arrayBuffer(): Promise<ArrayBuffer> };

  const limit = Number((c.env as any)[rule.limitKey] ?? 8 * 1024 * 1024);
  if (file.size > limit) throw errors.tooLarge(`File exceeds ${limit} bytes.`);

  const bytes = new Uint8Array(await file.arrayBuffer());
  const mime = sniffMime(bytes);
  if (!mime) throw errors.unsupportedType("Unrecognised file contents.");
  if (!rule.mime.includes(mime)) throw errors.unsupportedType(`${mime} is not allowed for ${kind}.`);

  const id = newId();
  const key = `media/${user.id}/${id}`;
  await putMedia(c.env, key, bytes, mime);
  const now = new Date().toISOString();
  await c.env.DB.prepare(
    `INSERT INTO media (id, owner_id, kind, mime_type, byte_size, r2_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, user.id, kind, mime, bytes.byteLength, key, now)
    .run();

  return c.json(
    {
      id,
      kind,
      mime_type: mime,
      byte_size: bytes.byteLength,
      width: null,
      height: null,
      duration_ms: null,
      url: mediaUrl(c, id),
      created_at: now,
    },
    201,
  );
});

mediaRoutes.get("/media/:mediaId", requireAuth, async (c) => {
  const { user } = auth(c);
  const id = c.req.param("mediaId");
  const row = await c.env.DB.prepare(`SELECT * FROM media WHERE id = ?`).bind(id).first<any>();
  if (!row) throw errors.notFound();

  let allowed = row.owner_id === user.id;
  if (!allowed) {
    // Shared media is readable only by members of a conversation it was sent in.
    const usage = await c.env.DB.prepare(
      `SELECT conversation_id FROM messages WHERE media_id = ? AND deleted_at IS NULL LIMIT 1`,
    )
      .bind(id)
      .first<{ conversation_id: string }>();
    if (usage) {
      const member = await conversationMember(c.env, usage.conversation_id, user.id);
      allowed = !!member;
    }
  }
  if (!allowed) {
    // Avatar images are readable by anyone signed in; nothing else is.
    const avatar = await c.env.DB.prepare(`SELECT 1 AS ok FROM users WHERE avatar_media_id = ? LIMIT 1`).bind(id).first();
    allowed = !!avatar;
  }
  if (!allowed) {
    // A group avatar belongs to the group, not to whoever uploaded it: every member has to see it,
    // and nobody outside the group does.
    const group = await c.env.DB.prepare(`SELECT id FROM groups WHERE avatar_media_id = ? LIMIT 1`)
      .bind(id)
      .first<{ id: string }>();
    if (group) {
      const member = await c.env.DB.prepare(`SELECT 1 AS ok FROM group_members WHERE group_id = ? AND user_id = ?`)
        .bind(group.id, user.id)
        .first();
      allowed = !!member;
    }
  }
  if (!allowed) throw errors.notFound();

  const object = await getMedia(c.env, row.r2_key, row.mime_type);
  if (!object) throw errors.notFound();
  return object;
});

export default mediaRoutes;
