import { Hono } from "hono";
import type { App } from "../types";
import { auth, mediaUrl, requireAuth } from "../lib/auth";
import { errors } from "../lib/http";
import { newId } from "../lib/ids";
import { notify } from "../lib/notify";
import { enforceRateLimit } from "../lib/ratelimit";
import { conversationMember, conversationMemberIds } from "../lib/social";
import { deleteMedia, getMedia, putMedia } from "../lib/storage";

const mediaRoutes = new Hono<App>();

/** A status lives 24 hours; the file behind it lives exactly as long. */
export const STATUS_TTL_SECONDS = 24 * 60 * 60;

const ALLOWED: Record<string, { mime: string[]; limitKey: string }> = {
  // An iPhone sends HEIC by default, so a list without it refuses every photo an iPhone user takes.
  image: {
    mime: ["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"],
    limitKey: "MEDIA_MAX_IMAGE_BYTES",
  },
  // What a phone's own recorder produces. Android and iOS both write voice into an MP4 container, so
  // the container cannot decide: `sniffMime` looks for a real video track and calls it audio when
  // there is none. Refusing `video/mp4` outright is what broke every voice note.
  voice: {
    mime: ["audio/mp4", "audio/x-m4a", "audio/aac", "audio/mpeg", "audio/ogg", "audio/wav", "audio/webm", "audio/opus"],
    limitKey: "MEDIA_MAX_VOICE_BYTES",
  },
  sticker: { mime: ["image/webp", "image/png"], limitKey: "MEDIA_MAX_STICKER_BYTES" },
  // Video, so that a view-once video has something to seal. QuickTime is included because the
  // Android picker hands .mov files through unchanged.
  video: { mime: ["video/mp4", "video/quicktime"], limitKey: "MEDIA_MAX_VIDEO_BYTES" },
  // A document is any file the phone's picker hands over that we can name and bound. The list is an
  // allow-list on purpose: an unknown type is refused rather than stored and served back.
  document: {
    mime: [
      "application/pdf",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "application/zip",
      "text/plain",
    ],
    limitKey: "MEDIA_MAX_DOCUMENT_BYTES",
  },
};


/**
 * Which media tracks a container actually holds.
 *
 * The brand in the first bytes says what wrote the file, not what is inside it: Android's recorder
 * writes `mp42` for a voice note, and iOS writes `M4A ` for one. The only honest answer is to look
 * for a track header (`hdlr`) whose handler type is `vide` or `soun`. A file with a real video track
 * is video; a file with only a sound track is a voice note, whatever it is called.
 */
export function containerTracks(bytes: Uint8Array): { video: boolean; audio: boolean } {
  const ascii = (at: number) =>
    String.fromCharCode(bytes[at] ?? 0, bytes[at + 1] ?? 0, bytes[at + 2] ?? 0, bytes[at + 3] ?? 0);
  let video = false;
  let audio = false;
  // The header sits in `moov`, which is normally near the front but can be at the end of a file the
  // recorder finished writing. Scan what was uploaded; the cap keeps a huge file from costing more
  // than one pass.
  const end = Math.min(bytes.length - 16, 4 * 1024 * 1024);
  for (let i = 0; i < end; i += 1) {
    if (bytes[i] !== 0x68 || bytes[i + 1] !== 0x64 || bytes[i + 2] !== 0x6c || bytes[i + 3] !== 0x72) continue;
    // hdlr: size(4) 'hdlr'(4) version+flags(4) pre_defined(4) handler_type(4)
    const handler = ascii(i + 12);
    if (handler === "vide") video = true;
    else if (handler === "soun") audio = true;
    if (video) break;
  }
  return { video, audio };
}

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
  // Documents. A PDF says so in its first bytes; every OOXML file is a zip; and a file that is
  // valid UTF-8 without control characters is text.
  if (startsWith(0x25, 0x50, 0x44, 0x46)) return "application/pdf";
  if (startsWith(0x50, 0x4b, 0x03, 0x04)) return "application/zip";
  if (startsWith(0x49, 0x44, 0x33)) return "audio/mpeg";
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    // A `ftyp` box: MP4, M4A, QuickTime or HEIF, and the brand is only a claim about the container.
    const brand = String.fromCharCode(bytes[8] ?? 0, bytes[9] ?? 0, bytes[10] ?? 0, bytes[11] ?? 0);
    // HEIF/HEIC is what an iPhone camera produces.
    if (["heic", "heix", "hevc", "heim", "heis", "hevm", "hevs"].includes(brand)) return "image/heic";
    if (["mif1", "msf1"].includes(brand)) return "image/heif";
    const tracks = containerTracks(bytes);
    if (tracks.video) return brand === "qt  " ? "video/quicktime" : "video/mp4";
    // No video track at all: this is a voice note in an MP4 wrapper, whichever brand wrote it.
    if (tracks.audio) return "audio/mp4";
    if (brand === "qt  ") return "video/quicktime";
    if (brand.startsWith("M4A") || brand.startsWith("mp4a")) return "audio/mp4";
    return "video/mp4";
  }
  if (startsWith(0xff, 0xfb) || startsWith(0xff, 0xf3) || startsWith(0xff, 0xf2)) return "audio/mpeg";
  if (startsWith(0xff, 0xf1) || startsWith(0xff, 0xf9)) return "audio/aac";
  // Last: plain text. Checked after every binary signature so a text file that happens to start with
  // "PK" is not mistaken for an archive.
  if (looksLikeText(bytes)) return "text/plain";
  return null;
}

/** UTF-8 without NUL or control characters other than tab and newline. */
export function looksLikeText(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;
  let control = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i] as number;
    if (byte === 0) return false;
    if (byte < 9 || (byte > 13 && byte < 32)) control += 1;
  }
  if (control > bytes.length * 0.01) return false;
  try {
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
    return true;
  } catch {
    return false;
  }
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
  const requestedKind = String(form.get("kind") ?? "");
  // `image_once` / `video_once` name the same file as `image` / `video` with the seal set at birth.
  // The client that names the purpose that way does not have to also send `view_once=true`, and the
  // media row keeps the plain kind because that is what decides the mime allow-list and serving.
  const onceKind =
    requestedKind === "image_once" ? "image" : requestedKind === "video_once" ? "video" : null;
  const kind = onceKind ?? requestedKind;
  // `purpose=status` means this file belongs to a status: it is written with a 24-hour TTL and the
  // row records when it goes, so it cannot later be attached to a message that would outlive it.
  const purpose = String(form.get("purpose") ?? "message");
  if (!["message", "status"].includes(purpose)) {
    throw errors.validation({ purpose: "purpose must be message or status." });
  }
  // A view-once upload is sealed at birth: from this moment the bytes are reachable only through a
  // single-use grant, and never through this route again.
  const viewOnce = onceKind !== null || String(form.get("view_once") ?? "false") === "true";
  if (viewOnce && !["image", "video"].includes(kind)) {
    throw errors.coded("view_once_unsupported_type", 422, "Only an image or a video can be sealed as view-once.");
  }
  if (viewOnce && purpose !== "message") {
    throw errors.validation({ view_once: "A status cannot be view-once." });
  }
  const rule = ALLOWED[kind];
  if (!rule) {
    throw errors.validation({ kind: "kind must be image, video, image_once, video_once, voice, sticker or document." });
  }
  const raw = form.get("file");
  if (!raw || typeof raw === "string") throw errors.validation({ file: "Missing file." });
  const file = raw as unknown as { size: number; arrayBuffer(): Promise<ArrayBuffer>; name?: string };
  // The name the sender's picker gave it. Trimmed to a sane length and stripped of any path, so a
  // filename can never become a path on the way back out.
  const filename = kind === "document" ? (file.name ?? "").split("/").pop()?.split("\\").pop()?.slice(0, 120) || null : null;
  if (kind === "document" && !filename) throw errors.validation({ file: "A document needs a file name." });

  const limit = Number((c.env as any)[rule.limitKey] ?? 8 * 1024 * 1024);
  if (file.size > limit) {
    throw errors.tooLarge(
      `الملف أكبر من المسموح (${Math.floor(limit / (1024 * 1024))} ميجا). جرّب ملف أصغر.`,
    );
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  const mime = sniffMime(bytes);
  if (!mime) {
    throw errors.unsupportedType("مش عارفين نوع الملف ده. جرّب صورة أو تسجيل صوتي عادي.");
  }
  if (!rule.mime.includes(mime)) {
    // Say what is wrong in words a person can act on, not a mime type they cannot read.
    const tracks = containerTracks(bytes);
    if (kind === "voice" && tracks.video) {
      throw errors.unsupportedType("ده فيديو فيه صورة، مش تسجيل صوتي. ابعت الفيديو من زر الصورة، أو سجّل الصوت تاني.");
    }
    if (kind === "image" && mime.startsWith("audio/")) {
      throw errors.unsupportedType("ده ملف صوت، مش صورة.");
    }
    throw errors.unsupportedType("النوع ده مش مسموح هنا. جرّب صيغة تانية (صورة JPG أو PNG، أو تسجيل صوتي).");
  }

  // Per-user quota. The free plan gives 1 GB of KV for the whole project, and one person with a
  // loop could fill it, so the limit is on the account rather than on the request: total bytes and
  // total objects, both freed by DELETE /media/{id}.
  const quotaBytes = Number((c.env as any).MEDIA_USER_QUOTA_BYTES ?? 20 * 1024 * 1024);
  const quotaItems = Number((c.env as any).MEDIA_USER_QUOTA_ITEMS ?? 200);
  const used = await c.env.DB.prepare(
    `SELECT COALESCE(SUM(byte_size), 0) AS bytes, COUNT(*) AS items FROM media WHERE owner_id = ?`,
  )
    .bind(user.id)
    .first<{ bytes: number; items: number }>();
  const usedBytes = used?.bytes ?? 0;
  const usedItems = used?.items ?? 0;
  if (usedItems + 1 > quotaItems) {
    throw errors.tooLarge(
      `This account can keep ${quotaItems} files. Delete one first, or set a new profile picture and remove the old one.`,
    );
  }
  if (usedBytes + bytes.byteLength > quotaBytes) {
    throw errors.tooLarge(
      `This account has ${Math.floor((quotaBytes - usedBytes) / 1024)} KB of its ${Math.floor(quotaBytes / (1024 * 1024))} MB left. Delete a file first.`,
    );
  }

  // The whole project shares 1 GB of KV on the free plan. Per-account limits do not protect the
  // wall, so the wall itself is checked and reported as what it is rather than as a failed upload.
  const total = await c.env.DB.prepare(`SELECT COALESCE(SUM(byte_size), 0) AS bytes FROM media`).first<{ bytes: number }>();
  const STORAGE_CEILING_BYTES = Number((c.env as any).MEDIA_TOTAL_CEILING_BYTES ?? 1024 * 1024 * 1024);
  if ((total?.bytes ?? 0) + bytes.byteLength > STORAGE_CEILING_BYTES) {
    throw errors.coded(
      "storage_full",
      507,
      `The server has reached its ${Math.round(STORAGE_CEILING_BYTES / (1024 * 1024))} MB storage limit. Delete some files, or try again later.`,
    );
  }

  const id = newId();
  const key = `media/${user.id}/${id}`;
  const now = new Date().toISOString();
  const expiresAt = purpose === "status" ? new Date(Date.now() + STATUS_TTL_SECONDS * 1000).toISOString() : null;
  await putMedia(c.env, key, bytes, mime, purpose === "status" ? STATUS_TTL_SECONDS : undefined);
  await c.env.DB.prepare(
    `INSERT INTO media (id, owner_id, kind, mime_type, byte_size, r2_key, created_at, expires_at, view_once_state, filename)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, user.id, kind, mime, bytes.byteLength, key, now, expiresAt, viewOnce ? "sealed" : null, filename)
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
      // A sealed file has no usable url: the only way in is a grant minted by opening the message.
      url: viewOnce ? null : mediaUrl(c, id),
      filename: filename ?? null,
      view_once: viewOnce,
      created_at: now,
      expires_at: expiresAt,
    },
    201,
  );
});

mediaRoutes.get("/media/:mediaId", requireAuth, async (c) => {
  const { user } = auth(c);
  const id = c.req.param("mediaId");
  const row = await c.env.DB.prepare(`SELECT * FROM media WHERE id = ?`).bind(id).first<any>();
  if (!row) throw errors.notFound();
  // Sealed, opened or expired: this route never serves view-once bytes, to anybody, the owner
  // included. If it did, "opened" would be a label rather than a fact.
  if (row.view_once_state) {
    throw errors.coded(
      "view_once_no_direct_access",
      403,
      "View-once media is served only through the single-use link from opening its message.",
    );
  }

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
    // A starred file stays readable to the person who starred it, even after the message that
    // carried it is gone. That is the promise a star makes.
    const starred = await c.env.DB.prepare(`SELECT 1 AS ok FROM starred_messages WHERE media_id = ? AND user_id = ? LIMIT 1`)
      .bind(id, user.id)
      .first();
    allowed = !!starred;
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
  if (row.kind === "document" && row.filename) {
    // A document downloads with the name it was sent under, and never renders inline. The name is
    // Arabic more often than not, and an HTTP header is bytes: the ASCII fallback keeps old clients
    // working and RFC 5987 `filename*` is what actually carries the Arabic name through.
    const safe = row.filename.replace(/["\\\r\n]/g, "");
    const ascii = safe.replace(/[^\x20-\x7e]/g, "_");
    const response = new Response(object.body, object);
    response.headers.set(
      "Content-Disposition",
      `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`,
    );
    return response;
  }
  return object;
});

/**
 * Delete one of my uploads. Owner only, and only when nothing points at it: a picture that is in a
 * message is part of that conversation, so removing the bytes would leave a broken image in
 * someone else's thread. An avatar is different - it is the owner's own decoration, so the
 * reference is cleared in the same batch and the bytes go.
 *
 * This is the other half of the upload path: without it a person has no way to reclaim their quota
 * and no way to take a picture down.
 */
mediaRoutes.delete("/media/:mediaId", requireAuth, async (c) => {
  const { user } = auth(c);
  const id = c.req.param("mediaId");
  const row = await c.env.DB.prepare(`SELECT * FROM media WHERE id = ? AND owner_id = ?`)
    .bind(id, user.id)
    .first<{ id: string; r2_key: string; mime_type: string }>();
  if (!row) throw errors.notFound();

  const inMessage = await c.env.DB.prepare(
    `SELECT 1 AS ok FROM messages WHERE media_id = ? AND deleted_at IS NULL LIMIT 1`,
  )
    .bind(id)
    .first();
  if (inMessage) {
    throw errors.conflict("That file is in a message. Delete the message first.");
  }

  // The avatar references are cleared first: a user row or group row pointing at a deleted id is a
  // broken picture nobody can fix from the client.
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE users SET avatar_media_id = NULL, updated_at = ? WHERE avatar_media_id = ?`).bind(
      new Date().toISOString(),
      id,
    ),
    c.env.DB.prepare(`UPDATE groups SET avatar_media_id = NULL, updated_at = ? WHERE avatar_media_id = ?`).bind(
      new Date().toISOString(),
      id,
    ),
    c.env.DB.prepare(`DELETE FROM media WHERE id = ?`).bind(id),
  ]);
  await deleteMedia(c.env, row.r2_key);
  return c.body(null, 204);
});

export default mediaRoutes;
