import { Hono } from "hono";
import { z } from "zod";
import type { Context } from "hono";
import type { Env } from "../env";
import type { App } from "../types";
import { auth, mediaUrl, publicUser, requireAuth } from "../lib/auth";
import { decodeCursor, encodeCursor, errors, nowIso, parseJson } from "../lib/http";
import { newId } from "../lib/ids";
import { notify } from "../lib/notify";
import { enforceRateLimit } from "../lib/ratelimit";
import { deleteMedia, getMedia } from "../lib/storage";
import { VIEW_ONCE_GRANT_TTL_MS, VIEW_ONCE_TTL_MS, isViewOnceType, viewOnceView } from "../domain/viewOnce";
import {
  areFriends,
  conversationMember,
  conversationMemberIds,
  ensureDirectConversation,
  isBlockedEitherWay,
} from "../lib/social";

const chat = new Hono<App>();

interface ReactionSummary {
  emoji: string;
  count: number;
  mine: boolean;
}

/** Every reaction on a page of messages, in one query rather than one per message. */
async function reactionsFor(env: Env, messageIds: string[], userId: string): Promise<Map<string, ReactionSummary[]>> {
  const byMessage = new Map<string, ReactionSummary[]>();
  if (messageIds.length === 0) return byMessage;
  const placeholders = messageIds.map(() => "?").join(",");
  const rows = await env.DB.prepare(
    `SELECT message_id, emoji, COUNT(*) AS n, MAX(CASE WHEN user_id = ? THEN 1 ELSE 0 END) AS mine
       FROM message_reactions WHERE message_id IN (${placeholders})
      GROUP BY message_id, emoji ORDER BY MIN(created_at) ASC`,
  )
    .bind(userId, ...messageIds)
    .all<any>();
  for (const row of rows.results ?? []) {
    const list = byMessage.get(row.message_id) ?? [];
    list.push({ emoji: row.emoji, count: row.n, mine: row.mine === 1 });
    byMessage.set(row.message_id, list);
  }
  return byMessage;
}

export interface MentionUser {
  user_id: string;
  display_name: string | null;
  avatar_url: string | null;
}

/** The ids each message on this page mentions, in one query. */
export async function mentionsFor(env: Env, messageIds: string[]): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  const ids = messageIds.filter(Boolean).slice(0, 200);
  if (ids.length === 0) return map;
  const placeholders = ids.map(() => "?").join(",");
  const rows = await env.DB.prepare(
    `SELECT message_id, user_id FROM message_mentions WHERE message_id IN (${placeholders}) ORDER BY created_at ASC`,
  )
    .bind(...ids)
    .all<{ message_id: string; user_id: string }>();
  for (const row of rows.results ?? []) {
    const list = map.get(row.message_id) ?? [];
    list.push(row.user_id);
    map.set(row.message_id, list);
  }
  return map;
}

/**
 * The people a whole page of messages mentions, named, in one query.
 *
 * Resolving each message separately would be one query per message, and D1 allows 50 queries per
 * invocation on the free plan. This is called once per page and costs nothing when no message on
 * the page mentions anybody.
 */
async function loadMentionUsers(
  c: Context<App>,
  env: Env,
  mentions: Map<string, string[]>,
): Promise<Map<string, MentionUser>> {
  const ids = new Set<string>();
  for (const list of mentions.values()) for (const id of list) ids.add(id);
  const map = new Map<string, MentionUser>();
  if (ids.size === 0) return map;
  const list = [...ids].slice(0, 100);
  const placeholders = list.map(() => "?").join(",");
  const found = await env.DB.prepare(
    `SELECT id, display_name, avatar_media_id FROM users WHERE id IN (${placeholders})`,
  )
    .bind(...list)
    .all<any>();
  for (const row of found.results ?? []) {
    map.set(row.id, { user_id: row.id, display_name: row.display_name, avatar_url: mediaUrl(c, row.avatar_media_id) });
  }
  return map;
}

/** What serializeMessage needs to render one or a few messages' mentions: two queries, not two per message. */
async function mentionContext(
  c: Context<App>,
  env: Env,
  rows: any[],
): Promise<[Map<string, string[]>, Map<string, MentionUser>]> {
  const mentions = await mentionsFor(env, rows.map((row) => row.id));
  return [mentions, await loadMentionUsers(c, env, mentions)];
}

/**
 * The Opened receipt the sender is allowed to see, for a page of messages.
 *
 * Only messages this caller sent are asked about, because only the sender is told anything. An
 * opener whose read receipts are off is dropped here, which is what keeps the sender from learning
 * who opened the file when that person asked not to be disclosed. One query for the page.
 */
async function viewOnceReceipts(
  env: Env,
  rows: any[],
  callerId: string,
): Promise<Map<string, { opened_at: string; opened_by: string[] }>> {
  const map = new Map<string, { opened_at: string; opened_by: string[] }>();
  const ids = rows.filter((row) => row.view_once === 1 && row.sender_id === callerId).map((row) => row.id);
  if (ids.length === 0) return map;
  const placeholders = ids.map(() => "?").join(",");
  const openings = await env.DB.prepare(
    `SELECT o.message_id, o.user_id, o.opened_at, COALESCE(s.read_receipts, 1) AS read_receipts
       FROM view_once_openings o
       LEFT JOIN user_settings s ON s.user_id = o.user_id
      WHERE o.message_id IN (${placeholders})
      ORDER BY o.opened_at ASC`,
  )
    .bind(...ids)
    .all<any>();
  for (const row of openings.results ?? []) {
    if (row.read_receipts === 0) continue;
    const current = map.get(row.message_id);
    if (current) current.opened_by.push(row.user_id);
    else map.set(row.message_id, { opened_at: row.opened_at, opened_by: [row.user_id] });
  }
  return map;
}

/**
 * The message each reply on this page quotes, in one query.
 *
 * A quote of a view-once message is stripped before it leaves here: no media id, no url, only the
 * caption, the dimensions, the mime type and the flag. A quote is a reference to a message, not a
 * second copy of the file, and that has to hold even after the bytes are gone.
 */
async function quoteContext(c: Context<App>, env: Env, rows: any[]): Promise<Map<string, any>> {
  const map = new Map<string, any>();
  const ids = [...new Set(rows.map((row) => row.reply_to_message_id).filter(Boolean))].slice(0, 100);
  if (ids.length === 0) return map;
  const placeholders = ids.map(() => "?").join(",");
  const quoted = await env.DB.prepare(
    `SELECT m.id, m.type, m.body, m.sender_id, m.deleted_at, m.view_once, u.display_name,
            md.id AS media_id, md.kind AS media_kind, md.mime_type AS media_mime,
            md.width AS media_width, md.height AS media_height
       FROM messages m
       LEFT JOIN users u ON u.id = m.sender_id
       LEFT JOIN media md ON md.id = m.media_id
      WHERE m.id IN (${placeholders})`,
  )
    .bind(...ids)
    .all<any>();
  for (const row of quoted.results ?? []) {
    if (row.deleted_at) continue;
    const viewOnce = row.view_once === 1;
    map.set(row.id, {
      message_id: row.id,
      type: row.type,
      sender: { user_id: row.sender_id ?? null, display_name: row.sender_id ? (row.display_name ?? null) : null },
      body: row.body ?? null,
      view_once: viewOnce,
      media: row.media_id
        ? viewOnce
          ? {
              kind: row.media_kind,
              mime_type: row.media_mime,
              width: row.media_width ?? null,
              height: row.media_height ?? null,
            }
          : {
              id: row.media_id,
              url: mediaUrl(c, row.media_id),
              kind: row.media_kind,
              mime_type: row.media_mime,
              width: row.media_width ?? null,
              height: row.media_height ?? null,
            }
        : null,
    });
  }
  return map;
}

/** Everything serializeMessage needs about a page of rows, in two queries at most. */
/** Which of these messages this person has starred. One query for the whole page, never one each. */
async function starredIds(env: Env, rows: any[], userId: string): Promise<Set<string>> {
  const ids = rows.map((row) => row.id);
  if (!ids.length) return new Set();
  const placeholders = ids.map(() => "?").join(",");
  const found = await env.DB.prepare(
    `SELECT message_id FROM starred_messages WHERE user_id = ? AND message_id IN (${placeholders})`,
  )
    .bind(userId, ...ids)
    .all<{ message_id: string }>();
  return new Set((found.results ?? []).map((row) => row.message_id));
}

async function messageExtras(c: Context<App>, env: Env, rows: any[]) {
  const userId = auth(c).user.id;
  return {
    viewOnce: await viewOnceReceipts(env, rows, userId),
    quotes: await quoteContext(c, env, rows),
    stars: await starredIds(env, rows, userId),
  };
}

async function serializeMessage(
  c: Context<App>,
  env: Env,
  row: any,
  reactions?: Map<string, ReactionSummary[]>,
  mentions?: Map<string, string[]>,
  mentionUsers?: Map<string, MentionUser>,
  extras?: {
    viewOnce?: Map<string, { opened_at: string; opened_by: string[] }>;
    quotes?: Map<string, any>;
    stars?: Set<string>;
  },
) {
  return {
    id: row.id,
    conversation_id: row.conversation_id,
    seq: row.seq,
    // A deleted sender is a UI state, not a person: the id and the name are null and the app
    // draws its own Arabic label. Sending a placeholder name here would be a name for someone
    // who no longer exists, and the app would ignore it anyway.
    sender: {
      user_id: row.sender_deleted === 1 || row.sender_id === null ? null : row.sender_id,
      display_name: row.sender_deleted === 1 || row.sender_id === null ? null : (row.display_name ?? null),
      // A guest label is not a name somebody chose; the app shows its own fallback for those.
      display_name_is_default: row.sender_deleted !== 1 && row.display_name_auto === 1,
      avatar_url: row.sender_deleted === 1 || row.sender_id === null ? null : mediaUrl(c, row.avatar_media_id),
      deleted: row.sender_deleted === 1 || row.sender_id === null,
    },
    type: row.type,
    body: row.body,
    media: row.media_id
      ? {
          id: row.media_id,
          // A view-once file has no url on the message: the only way in is opening it. Handing out a
          // link that answers 403 would invite the client to try it and show a broken image.
          url: row.view_once === 1 ? null : mediaUrl(c, row.media_id),
          kind: row.media_kind,
          mime_type: row.media_mime,
          filename: row.media_filename ?? null,
          byte_size: row.media_byte_size ?? null,
        }
      : null,
    metadata: row.metadata ? JSON.parse(row.metadata) : {},
    reply_to_message_id: row.reply_to_message_id,
    // The quote itself, resolved for a whole page in one query. A quote of a view-once message
    // carries the caption, dimensions and the flag and never a way to fetch the file.
    reply_to: row.reply_to_message_id ? (extras?.quotes?.get(row.reply_to_message_id) ?? null) : null,
    // Null unless this message carries the view-once flag. The state is the server's truth about
    // the bytes; the receipt inside it is what the sender is allowed to know.
    view_once:
      row.view_once === 1
        ? viewOnceView(
            row,
            auth(c).user.id,
            new Date(),
            extras?.viewOnce?.get(row.id) ?? null,
          )
        : null,
    // The ids, from message_mentions. A mention is a link to a person, so it survives a rename of
    // that person or of the group; the words the person typed are in `body` and are untouched.
    mentions: mentions?.get(row.id) ?? [],
    // The same ids with the names as they are now, so the bubble does not have to resolve them and
    // a rename shows through. An id whose account is gone keeps its place with a null name: the
    // mention happened, the person is just no longer there to name.
    mention_users: (mentions?.get(row.id) ?? []).map(
      (id) => mentionUsers?.get(id) ?? { user_id: id, display_name: null, avatar_url: null },
    ),
    // Null when the message does not disappear. A client that shows a timer reads this, not the
    // group's current setting, because this is the lifetime the message actually has.
    expires_at: row.expires_at ?? null,
    state: row.state ?? "sent",
    created_at: row.created_at,
    // A forward is the server's fact, not a label the client paints on: the row carries it.
    forwarded: row.forwarded === 1,
    forward_count: row.forward_count ?? 0,
    edited_at: row.edited_at ?? null,
    // A marker the client draws without having to compare two dates.
    edited: !!row.edited_at,
    // Whether *this* person starred this message. A star is private: the field is computed for the
    // caller, and another member of the group reading the same message gets false. Without it the
    // long-press sheet has to ask per message, which is a round trip per bubble.
    starred: extras?.stars?.has(row.id) ?? false,
    deleted_at: row.deleted_at,
    reactions: reactions?.get(row.id) ?? [],
  };
}

// LEFT JOIN, not JOIN: a message whose author deleted their account is a tombstone, and it has to
// stay in the thread. An inner join silently removed it and the friend saw their own replies to
// nothing, which is the exact failure this table was rebuilt to prevent.
const MESSAGE_SELECT = `
  SELECT m.*, u.display_name, u.display_name_auto, u.avatar_media_id,
         md.kind AS media_kind, md.mime_type AS media_mime, md.filename AS media_filename,
         md.byte_size AS media_byte_size,
         md.view_once_state, md.view_once_expires_at, md.view_once_opened_at, md.view_once_opened_by
    FROM messages m
    LEFT JOIN users u ON u.id = m.sender_id
    LEFT JOIN media md ON md.id = m.media_id
`;

/**
 * Delete the messages whose group timer has run out, and the media they carried.
 *
 * The reads already hide an expired message, so this is not what makes it disappear; it is what
 * stops the rows and their bytes from accumulating forever. Mentions, receipts and reactions go
 * with the message through their foreign keys.
 */
/** Pins that have run their course. The read filter already hides them; this removes the rows. */
export async function purgeExpiredPins(env: Env): Promise<number> {
  const result = await env.DB.prepare(`DELETE FROM pinned_messages WHERE expires_at <= ?`).bind(nowIso()).run();
  return result.meta?.changes ?? 0;
}

export async function purgeExpiredMessages(env: Env): Promise<number> {
  const now = nowIso();
  const expired = await env.DB.prepare(
    `SELECT id, media_id FROM messages WHERE expires_at IS NOT NULL AND expires_at <= ? LIMIT 500`,
  )
    .bind(now)
    .all<{ id: string; media_id: string | null }>();
  const rows = expired.results ?? [];
  if (rows.length === 0) return 0;
  for (const row of rows) {
    if (row.media_id) {
      // A star keeps its file: the message goes, the bytes stay while somebody still holds a copy.
      const starred = await env.DB.prepare(`SELECT 1 AS ok FROM starred_messages WHERE media_id = ? LIMIT 1`)
        .bind(row.media_id)
        .first();
      if (!starred) {
        const media = await env.DB.prepare(`SELECT r2_key FROM media WHERE id = ?`)
          .bind(row.media_id)
          .first<{ r2_key: string }>();
        if (media) await deleteMedia(env, media.r2_key);
        await env.DB.prepare(`DELETE FROM media WHERE id = ?`).bind(row.media_id).run();
      }
    }
    await env.DB.prepare(`DELETE FROM messages WHERE id = ?`).bind(row.id).run();
  }
  return rows.length;
}

/**
 * What this person may do in each of these groups, already resolved.
 *
 * The client needs one answer, "may I send in this conversation right now", not the three layers
 * that produce it. Resolving it here means the precedence lives in one place: the owner can do
 * everything, an admin gets their stored rights, a member gets the group's switches, and a direct
 * chat has none of this at all.
 *
 * Two queries for a whole page of conversations, not two per conversation: D1 counts queries per
 * request and a long conversation list would otherwise spend the budget on this.
 */
async function groupPermissionsFor(
  env: Env,
  userId: string,
  groupIds: string[],
): Promise<Map<string, any>> {
  const map = new Map<string, any>();
  const ids = [...new Set(groupIds.filter(Boolean))].slice(0, 100);
  if (ids.length === 0) return map;
  const placeholders = ids.map(() => "?").join(",");
  const groups = await env.DB.prepare(
    `SELECT id, members_can_send, members_can_edit_info, members_can_add_members, members_can_invite_by_link
       FROM groups WHERE id IN (${placeholders})`,
  )
    .bind(...ids)
    .all<any>();
  const mine = await env.DB.prepare(
    `SELECT gm.group_id, gm.role, r.can_send_messages, r.can_edit_info, r.can_add_members, r.can_invite_by_link
       FROM group_members gm
       LEFT JOIN group_admin_rights r ON r.group_id = gm.group_id AND r.user_id = gm.user_id
      WHERE gm.user_id = ? AND gm.group_id IN (${placeholders})`,
  )
    .bind(userId, ...ids)
    .all<any>();
  const byGroup = new Map((mine.results ?? []).map((row: any) => [row.group_id, row]));
  for (const group of groups.results ?? []) {
    const membership = byGroup.get(group.id);
    if (!membership) continue;
    const role = membership.role as "owner" | "admin" | "member";
    const adminRight = (key: string) => (membership as any)[key] !== 0;
    const switched = (key: string) => group[key] !== 0;
    const effective = (right: string, memberSwitch: string) =>
      role === "owner" ? true : role === "admin" ? adminRight(right) : switched(memberSwitch);
    map.set(group.id, {
      my_role: role,
      members_can_send: switched("members_can_send"),
      members_can_edit_info: switched("members_can_edit_info"),
      members_can_add_members: switched("members_can_add_members"),
      members_can_invite_by_link: switched("members_can_invite_by_link"),
      can_send_messages: effective("can_send_messages", "members_can_send"),
      can_edit_info: effective("can_edit_info", "members_can_edit_info"),
      can_add_members: effective("can_add_members", "members_can_add_members"),
      can_invite_by_link: effective("can_invite_by_link", "members_can_invite_by_link"),
    });
  }
  return map;
}

/** Membership is the only key to a conversation. A removed member gets 404, never a partial view. */
async function requireMember(c: Context<App>, conversationId: string) {
  const { user } = auth(c);
  const member = await conversationMember(c.env, conversationId, user.id);
  if (!member) throw errors.notFound();
  const conversation = await c.env.DB.prepare(`SELECT * FROM conversations WHERE id = ?`)
    .bind(conversationId)
    .first<any>();
  if (!conversation) throw errors.notFound();
  return { user, member, conversation };
}

/**
 * Open a chat with somebody, by id or by their verified number.
 *
 * Deliberately **not** friends-only. This app is modelled on WhatsApp, where knowing somebody's number
 * is enough to message them, and a "+" that refuses until a request has been accepted and approved
 * leaves two controls in the client that mean nothing. Friendship stays a separate, explicit thing
 * (a label and a filter), and blocking is the control that actually stops a conversation.
 *
 * A chat with yourself is allowed: it is a real conversation with one member, which is how a person
 * messages their own number and sees it arrive on their other device.
 */
chat.post("/conversations/direct", requireAuth, async (c) => {
  const { user } = auth(c);
  const body = await parseJson(
    c,
    z.object({
      user_id: z.string().max(40).optional(),
      phone: z
        .string()
        .trim()
        .regex(/^\+[1-9]\d{7,14}$/, "A phone number in E.164 form, like +201041688525.")
        .optional(),
    }),
  );
  let peerId = body.user_id ?? null;
  if (!peerId && body.phone) {
    const owner = await c.env.DB.prepare(`SELECT user_id FROM phone_numbers WHERE phone = ?`)
      .bind(body.phone)
      .first<{ user_id: string }>();
    if (!owner) throw errors.notFound("No account has that number.");
    peerId = owner.user_id;
  }
  if (!peerId) throw errors.validation({ user_id: "Send a user_id or a phone number." });
  const peer = await c.env.DB.prepare(`SELECT id, is_suspended FROM users WHERE id = ?`).bind(peerId).first<any>();
  if (!peer || peer.is_suspended === 1) throw errors.notFound("No account has that number.");
  if (peerId !== user.id && (await isBlockedEitherWay(c.env, user.id, peerId))) throw errors.forbidden("Not available.");

  /**
   * Who may open a conversation with whom.
   *
   * This is a family-and-friends app, not a directory: without a check, anybody who makes an account
   * can open a thread with anybody whose id they can guess and start sending. A thread needs one of
   * three things behind it - a friendship, a conversation that already exists (so an old thread still
   * opens after an unfriend), or a group the two of you are both in. A chat with yourself needs none.
   *
   * If "message somebody by number" ever comes back, it comes back with the other side's consent,
   * not by removing this.
   */
  if (peerId !== user.id) {
    const existing = await c.env.DB.prepare(
      `SELECT c.id FROM conversations c
         JOIN conversation_members a ON a.conversation_id = c.id AND a.user_id = ?1
         JOIN conversation_members b ON b.conversation_id = c.id AND b.user_id = ?2
        WHERE c.group_id IS NULL LIMIT 1`,
    )
      .bind(user.id, peerId)
      .first<{ id: string }>();
    if (!existing) {
      const friends = await areFriends(c.env, user.id, peerId);
      if (!friends) {
        const shared = await c.env.DB.prepare(
          `SELECT 1 AS ok FROM group_members mine
             JOIN group_members theirs ON theirs.group_id = mine.group_id
            WHERE mine.user_id = ? AND theirs.user_id = ? LIMIT 1`,
        )
          .bind(user.id, peerId)
          .first<{ ok: number }>();
        if (!shared) {
          throw errors.coded(
            "not_connected",
            403,
            "مفيش بينكم صداقة ولا جروب مشترك، فمش ممكن تبدأ محادثة. ابعت طلب صداقة الأول.",
          );
        }
      }
    }
  }
  const id = await ensureDirectConversation(c.env, user.id, peerId);
  return c.json(await conversationView(c, id));
});

chat.post("/conversations/group", requireAuth, async (c) => {
  const { user } = auth(c);
  const body = await parseJson(c, z.object({ group_id: z.string().max(40) }));
  const membership = await c.env.DB.prepare(`SELECT role FROM group_members WHERE group_id = ? AND user_id = ?`)
    .bind(body.group_id, user.id)
    .first();
  if (!membership) throw errors.notFound();
  const conversation = await c.env.DB.prepare(`SELECT id FROM conversations WHERE group_id = ?`)
    .bind(body.group_id)
    .first<{ id: string }>();
  if (!conversation) throw errors.notFound();
  return c.json(await conversationView(c, conversation.id));
});

/**
 * Remove a conversation from my list. Not a delete: the messages stay, the other person's list is
 * untouched, the thread still opens if either of us taps it, and the next message puts it back.
 */
chat.delete("/conversations/:id", requireAuth, async (c) => {
  const { user } = auth(c);
  const id = c.req.param("id");
  const membership = await c.env.DB.prepare(
    `SELECT conversation_id FROM conversation_members WHERE conversation_id = ? AND user_id = ?`,
  )
    .bind(id, user.id)
    .first<{ conversation_id: string }>();
  if (!membership) throw errors.notFound();
  await c.env.DB.prepare(`UPDATE conversation_members SET hidden_at = ? WHERE conversation_id = ? AND user_id = ?`)
    .bind(nowIso(), id, user.id)
    .run();
  return c.body(null, 204);
});

/**
 * My own view of one conversation: muted, archived, pinned, in one PATCH because the long-press menu
 * sets them together and three routes would be three chances to get half a change.
 */
chat.patch("/conversations/:id/settings", requireAuth, async (c) => {
  const { user } = auth(c);
  const id = c.req.param("id");
  const body = await parseJson(
    c,
    z.object({
      muted: z.boolean().optional(),
      archived: z.boolean().optional(),
      pinned: z.boolean().optional(),
    }),
  );
  const membership = await c.env.DB.prepare(
    `SELECT muted, archived_at, pinned_at FROM conversation_members WHERE conversation_id = ? AND user_id = ?`,
  )
    .bind(id, user.id)
    .first<{ muted: number; archived_at: string | null; pinned_at: string | null }>();
  if (!membership) throw errors.notFound();
  const now = nowIso();
  const muted = body.muted === undefined ? membership.muted : body.muted ? 1 : 0;
  const archivedAt = body.archived === undefined ? membership.archived_at : body.archived ? (membership.archived_at ?? now) : null;
  const pinnedAt = body.pinned === undefined ? membership.pinned_at : body.pinned ? (membership.pinned_at ?? now) : null;
  await c.env.DB.prepare(
    `UPDATE conversation_members SET muted = ?, archived_at = ?, pinned_at = ? WHERE conversation_id = ? AND user_id = ?`,
  )
    .bind(muted, archivedAt, pinnedAt, id, user.id)
    .run();
  return c.json({ conversation_id: id, muted: muted === 1, archived: archivedAt !== null, pinned: pinnedAt !== null });
});

/**
 * Mark a conversation unread for me. There is no "unread" flag to keep in step with the messages:
 * the read cursor is moved back one message, so the count the app already draws is one, and reading
 * it again clears it exactly as before.
 */
chat.post("/conversations/:id/unread", requireAuth, async (c) => {
  const { user } = auth(c);
  const id = c.req.param("id");
  const membership = await c.env.DB.prepare(
    `SELECT last_read_seq FROM conversation_members WHERE conversation_id = ? AND user_id = ?`,
  )
    .bind(id, user.id)
    .first<{ last_read_seq: number }>();
  if (!membership) throw errors.notFound();
  const newest = await c.env.DB.prepare(`SELECT MAX(seq) AS seq FROM messages WHERE conversation_id = ?`)
    .bind(id)
    .first<{ seq: number | null }>();
  const seq = newest?.seq ?? 0;
  if (seq === 0) return c.json({ conversation_id: id, unread_count: 0 });
  const target = Math.max(0, seq - 1);
  await c.env.DB.prepare(`UPDATE conversation_members SET last_read_seq = ? WHERE conversation_id = ? AND user_id = ?`)
    .bind(target, id, user.id)
    .run();
  return c.json({ conversation_id: id, unread_count: seq - target });
});

/** React to a message. One reaction per person: a second emoji replaces the first. */
chat.put("/messages/:id/reactions", requireAuth, async (c) => {
  const { user } = auth(c);
  const body = await parseJson(c, z.object({ emoji: z.string().min(1).max(16) }));
  const message = await c.env.DB.prepare(`SELECT id, conversation_id FROM messages WHERE id = ?`)
    .bind(c.req.param("id"))
    .first<{ id: string; conversation_id: string }>();
  if (!message) throw errors.notFound();
  await requireMember(c, message.conversation_id);
  await c.env.DB.prepare(
    `INSERT INTO message_reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(message_id, user_id) DO UPDATE SET emoji = excluded.emoji, created_at = excluded.created_at`,
  )
    .bind(message.id, user.id, body.emoji, nowIso())
    .run();
  const reactions = await reactionsFor(c.env, [message.id], user.id);
  const aggregate = reactions.get(message.id) ?? [];
  // A tally that moved is worth a socket event: the other side is looking at the bubble, not the API.
  const memberIds = await conversationMemberIds(c.env, message.conversation_id);
  notify(
    c,
    c.env,
    memberIds.filter((memberId) => memberId !== user.id),
    "message.reaction",
    { conversation_id: message.conversation_id, message_id: message.id, user_id: user.id, emoji: body.emoji, reactions: aggregate },
  );
  return c.json({ message_id: message.id, reactions: aggregate });
});

chat.delete("/messages/:id/reactions", requireAuth, async (c) => {
  const { user } = auth(c);
  const message = await c.env.DB.prepare(`SELECT id, conversation_id FROM messages WHERE id = ?`)
    .bind(c.req.param("id"))
    .first<{ id: string; conversation_id: string }>();
  if (!message) throw errors.notFound();
  await requireMember(c, message.conversation_id);
  await c.env.DB.prepare(`DELETE FROM message_reactions WHERE message_id = ? AND user_id = ?`)
    .bind(message.id, user.id)
    .run();
  const reactions = await reactionsFor(c.env, [message.id], user.id);
  const aggregate = reactions.get(message.id) ?? [];
  const memberIds = await conversationMemberIds(c.env, message.conversation_id);
  notify(
    c,
    c.env,
    memberIds.filter((memberId) => memberId !== user.id),
    "message.reaction",
    { conversation_id: message.conversation_id, message_id: message.id, user_id: user.id, emoji: null, reactions: aggregate },
  );
  return c.json({ message_id: message.id, reactions: aggregate });
});

chat.get("/conversations", requireAuth, async (c) => {
  const { user } = auth(c);
  // The archived section asks for itself: `?archived=1` returns the archived conversations, and
  // `?include_archived=1` returns both. Without either, the list is the unarchived ones, and a
  // hidden conversation stays out of all three until something newer arrives.
  const archivedParam = (c.req.query("archived") ?? "").toLowerCase();
  const includeArchived = ["1", "true", "yes"].includes((c.req.query("include_archived") ?? "").toLowerCase());
  const archivedView = ["1", "true", "yes"].includes(archivedParam) ? "only" : includeArchived ? "include" : "exclude";
  const rows = await c.env.DB.prepare(
    // A conversation this person hid is not in their list, until something newer than the moment
    // they hid it arrives. The membership row stays, so the thread still opens and nothing is lost.
    `SELECT c.*, cm.last_read_seq, cm.muted, cm.archived_at, cm.pinned_at FROM conversations c
       JOIN conversation_members cm ON cm.conversation_id = c.id AND cm.user_id = ?1
      WHERE (cm.hidden_at IS NULL
             OR (c.last_message_at IS NOT NULL AND c.last_message_at > cm.hidden_at))
        AND (CASE ?2 WHEN 'only' THEN cm.archived_at IS NOT NULL
                     WHEN 'include' THEN 1
                     ELSE cm.archived_at IS NULL END)
      ORDER BY cm.pinned_at IS NOT NULL DESC, COALESCE(c.last_message_at, c.created_at) DESC
      LIMIT 50`,
  )
    .bind(user.id, archivedView)
    .all<any>();
  const permissions = await groupPermissionsFor(
    c.env,
    user.id,
    rows.results.filter((row: any) => row.type === "group" && row.group_id).map((row: any) => row.group_id),
  );
  const items = [];
  for (const row of rows.results) {
    const unread = await c.env.DB.prepare(
      `SELECT COUNT(*) AS n FROM messages
        WHERE conversation_id = ? AND seq > ? AND sender_id != ? AND (expires_at IS NULL OR expires_at > ?)`,
    )
      .bind(row.id, row.last_read_seq, user.id, nowIso())
      .first<{ n: number }>();
    const last = await c.env.DB.prepare(
      `${MESSAGE_SELECT} WHERE m.conversation_id = ? AND (m.expires_at IS NULL OR m.expires_at > ?)
        ORDER BY m.seq DESC LIMIT 1`,
    )
      .bind(row.id, nowIso())
      .first<any>();
    items.push({
      id: row.id,
      type: row.type,
      group_id: row.group_id,
      peer: row.type === "direct" ? await directPeer(c, row.id, user.id) : null,
      group: row.type === "group" ? await groupSummary(c, row.group_id) : null,
      // The caller's own rights in this group, already resolved; null in a direct chat, which has
      // no group and no roles.
      group_permissions: row.type === "group" && row.group_id ? permissions.get(row.group_id) ?? null : null,
      last_message: last ? await serializeMessage(c, c.env, last, undefined, ...(await mentionContext(c, c.env, [last])), await messageExtras(c, c.env, [last])) : null,
      unread_count: unread?.n ?? 0,
      my_last_read_seq: row.last_read_seq,
      muted: (row.muted ?? 0) === 1,
      archived: row.archived_at != null,
      pinned: row.pinned_at != null,
      last_message_at: row.last_message_at,
      created_at: row.created_at,
    });
  }
  return c.json({ items, next_cursor: null });
});

async function directPeer(c: Context<App>, conversationId: string, userId: string) {
  const row = await c.env.DB.prepare(
    `SELECT user_id FROM conversation_members WHERE conversation_id = ? AND user_id != ? LIMIT 1`,
  )
    .bind(conversationId, userId)
    .first<{ user_id: string }>();
  if (row) return publicUser(c, c.env, row.user_id);
  // No other member: this is the chat with yourself, and the peer is you. `is_self` says so, because
  // the app draws that thread differently (it does not offer "block" or "call" on your own name).
  return publicUser(c, c.env, userId, { is_self: true });
}

async function groupSummary(c: Context<App>, groupId: string | null) {
  if (!groupId) return null;
  const row = await c.env.DB.prepare(`SELECT id, name, avatar_media_id FROM groups WHERE id = ?`)
    .bind(groupId)
    .first<any>();
  if (!row) return null;
  return { id: row.id, name: row.name, avatar_url: mediaUrl(c, row.avatar_media_id) };
}

async function conversationView(c: Context<App>, conversationId: string) {
  const { user } = auth(c);
  const conversation = await c.env.DB.prepare(`SELECT * FROM conversations WHERE id = ?`)
    .bind(conversationId)
    .first<any>();
  if (!conversation) throw errors.notFound();
  const members = await c.env.DB.prepare(
    `SELECT cm.user_id, cm.role, u.display_name, u.avatar_media_id
       FROM conversation_members cm JOIN users u ON u.id = cm.user_id
      WHERE cm.conversation_id = ? ORDER BY cm.joined_at ASC`,
  )
    .bind(conversationId)
    .all<any>();
  const mine = await c.env.DB.prepare(
    `SELECT last_read_seq, muted, archived_at, pinned_at FROM conversation_members WHERE conversation_id = ? AND user_id = ?`,
  )
    .bind(conversationId, user.id)
    .first<{ last_read_seq: number; muted: number; archived_at: string | null; pinned_at: string | null }>();
  return {
    id: conversation.id,
    type: conversation.type,
    group_id: conversation.group_id,
    peer: conversation.type === "direct" ? await directPeer(c, conversation.id, user.id) : null,
    group: conversation.type === "group" ? await groupSummary(c, conversation.group_id) : null,
    // Same shape as a row of the list, so the thread screen and the list never disagree.
    group_permissions:
      conversation.type === "group" && conversation.group_id
        ? (await groupPermissionsFor(c.env, user.id, [conversation.group_id])).get(conversation.group_id) ?? null
        : null,
    members: members.results.map((m: any) => ({
      user_id: m.user_id,
      display_name: m.display_name,
      avatar_url: mediaUrl(c, m.avatar_media_id),
      role: m.role,
    })),
    last_message: null,
    // The banner: the live pins, so opening a chat does not need a second call.
    pins: await pinsFor(c, c.env, conversation.id, user.id),
    unread_count: 0,
    my_last_read_seq: mine?.last_read_seq ?? 0,
    // This member's own view of the conversation, always booleans: the app draws a state it can
    // reload, and a row that predates the columns reads as false rather than null.
    muted: (mine?.muted ?? 0) === 1,
    archived: mine?.archived_at != null,
    pinned: mine?.pinned_at != null,
    created_at: conversation.created_at,
  };
}

chat.get("/conversations/:id", requireAuth, async (c) => {
  const { conversation } = await requireMember(c, c.req.param("id"));
  return c.json(await conversationView(c, conversation.id));
});

chat.get("/conversations/:id/messages", requireAuth, async (c) => {
  const { user } = auth(c);
  const { conversation } = await requireMember(c, c.req.param("id"));
  const limit = Math.min(Number(c.req.query("limit") ?? 50) || 50, 100);
  const cursor = decodeCursor(c.req.query("cursor"));

  /**
   * Catch-up after a dropped socket: everything after a sequence number, oldest first.
   *
   * A phone loses its socket constantly - sleep, a tunnel, a restart - and re-fetching the newest
   * page and sorting it by hand is both extra work and a place for a duplicate or a skipped message
   * to hide. With `since_seq` the client says where it got to and the server answers what came after,
   * in the order it happened, so appending is all the client does. `has_more` says whether to ask
   * again with the last seq it received.
   */
  const sinceRaw = c.req.query("since_seq");
  if (sinceRaw !== undefined) {
    const since = Number(sinceRaw);
    if (!Number.isFinite(since) || since < 0) throw errors.validation({ since_seq: "A sequence number, 0 or more." });
    const rows = await c.env.DB.prepare(
      `${MESSAGE_SELECT} WHERE m.conversation_id = ? AND m.seq > ? AND (m.expires_at IS NULL OR m.expires_at > ?)
        ORDER BY m.seq ASC LIMIT ?`,
    )
      .bind(conversation.id, Math.floor(since), nowIso(), limit + 1)
      .all<any>();
    const page = rows.results.slice(0, limit);
    const reactions = await reactionsFor(c.env, page.map((row: any) => row.id), user.id);
    const mentions = await mentionsFor(c.env, page.map((row: any) => row.id));
    const mentionUsers = await loadMentionUsers(c, c.env, mentions);
    const items = [];
    const pageExtras = await messageExtras(c, c.env, page);
    for (const row of page) items.push(await serializeMessage(c, c.env, row, reactions, mentions, mentionUsers, pageExtras));
    return c.json({
      items,
      next_cursor: null,
      has_more: rows.results.length > limit,
      last_seq: items.length > 0 ? (items[items.length - 1] as { seq: number }).seq : Math.floor(since),
    });
  }

  const beforeSeq = cursor?.seq ?? Number.MAX_SAFE_INTEGER;
  // A message past its group timer is gone: not returned, not paged to, not counted. The row is
  // still there until the daily purge, which is what keeps a read cheap.
  const rows = await c.env.DB.prepare(
    `${MESSAGE_SELECT} WHERE m.conversation_id = ? AND m.seq < ? AND (m.expires_at IS NULL OR m.expires_at > ?)
      ORDER BY m.seq DESC LIMIT ?`,
  )
    .bind(conversation.id, beforeSeq, nowIso(), limit + 1)
    .all<any>();
  const page = rows.results.slice(0, limit);
  const reactions = await reactionsFor(c.env, page.map((row: any) => row.id), user.id);
  const mentions = await mentionsFor(c.env, page.map((row: any) => row.id));
  const mentionUsers = await loadMentionUsers(c, c.env, mentions);
  const items = [];
  const pageExtras = await messageExtras(c, c.env, page);
  for (const row of page) items.push(await serializeMessage(c, c.env, row, reactions, mentions, mentionUsers, pageExtras));
  const hasMore = rows.results.length > limit;
  return c.json({
    items,
    next_cursor: hasMore ? encodeCursor({ seq: items[items.length - 1]?.seq }) : null,
    has_more: hasMore,
  });
});

/** How long a pin lasts. 0 means until it is unpinned, stored as a far-off date. */
const PIN_DURATIONS = [0, 86400, 604800, 2592000] as const;
/**
 * Three live pins per chat, which is what the client's banner expects: the newest is ١ and the list
 * pages down from there. It was four, which nobody had designed for; the number now matches the rule
 * the design side is drawing rather than the other way round.
 */
const PIN_LIMIT = 3;
const PIN_FOREVER = "9999-12-31T23:59:59.000Z";

/** The live pins of a conversation, newest pin first, with the message each one holds. */
async function pinsFor(c: Context<App>, env: Env, conversationId: string, userId: string): Promise<any[]> {
  const rows = await env.DB.prepare(
    `SELECT p.message_id, p.pinned_at, p.expires_at, u.display_name AS pinned_by_name
       FROM pinned_messages p
       LEFT JOIN users u ON u.id = p.pinned_by
      WHERE p.conversation_id = ? AND p.expires_at > ?
      ORDER BY p.pinned_at DESC`,
  )
    .bind(conversationId, nowIso())
    .all<any>();
  const items = [];
  for (const row of rows.results ?? []) {
    const message = await env.DB.prepare(
      `${MESSAGE_SELECT} WHERE m.id = ? AND (m.expires_at IS NULL OR m.expires_at > ?)`,
    )
      .bind(row.message_id, nowIso())
      .first<any>();
    // A pinned message that has since disappeared or been deleted drops out of the banner rather
    // than showing as an empty card.
    if (!message) continue;
    items.push({
      message: await serializeMessage(c, env, message, undefined, ...(await mentionContext(c, env, [message])), await messageExtras(c, env, [message])),
      pinned_at: row.pinned_at,
      expires_at: row.expires_at,
      pinned_by: row.pinned_by_name ?? null,
    });
  }
  return items;
}

/**
 * Pin a message. Up to four live pins per conversation; the fifth is refused rather than silently
 * pushing the oldest one out, because a pin somebody chose should not vanish without being told.
 */
chat.post("/conversations/:id/pins", requireAuth, async (c) => {
  const { user } = auth(c);
  const { conversation } = await requireMember(c, c.req.param("id"));
  // In a group the banner is for everyone, so pinning is an admin act. A direct chat has no admins.
  if (conversation.type === "group" && conversation.group_id) {
    const found = await c.env.DB.prepare(
      `SELECT gm.role, r.can_edit_info FROM group_members gm
         LEFT JOIN group_admin_rights r ON r.group_id = gm.group_id AND r.user_id = gm.user_id
        WHERE gm.group_id = ? AND gm.user_id = ?`,
    )
      .bind(conversation.group_id, user.id)
      .first<{ role: string; can_edit_info: number | null }>();
    const mayPin =
      found?.role === "owner" || (found?.role === "admin" && (found?.can_edit_info ?? 1) !== 0);
    if (!mayPin) throw errors.forbidden("Only the owner or an admin can pin a message in this group.");
  }
  const body = await parseJson(
    c,
    z.object({
      message_id: z.string().min(1).max(40),
      duration_seconds: z.union([z.literal(0), z.literal(86400), z.literal(604800), z.literal(2592000)]).optional(),
    }),
  );
  const message = await c.env.DB.prepare(
    `SELECT id FROM messages WHERE id = ? AND conversation_id = ? AND deleted_at IS NULL
        AND (expires_at IS NULL OR expires_at > ?)`,
  )
    .bind(body.message_id, conversation.id, nowIso())
    .first<{ id: string }>();
  if (!message) throw errors.notFound();

  const live = await c.env.DB.prepare(
    `SELECT COUNT(*) AS n FROM pinned_messages WHERE conversation_id = ? AND expires_at > ?`,
  )
    .bind(conversation.id, nowIso())
    .first<{ n: number }>();
  const already = await c.env.DB.prepare(
    `SELECT 1 AS ok FROM pinned_messages WHERE conversation_id = ? AND message_id = ? AND expires_at > ?`,
  )
    .bind(conversation.id, message.id, nowIso())
    .first();
  if (!already && (live?.n ?? 0) >= PIN_LIMIT) {
    throw errors.conflict(`A chat can hold ${PIN_LIMIT} pinned messages. Unpin one first.`);
  }

  const seconds = body.duration_seconds ?? 604800;
  const now = nowIso();
  const expiresAt = seconds === 0 ? PIN_FOREVER : new Date(Date.now() + seconds * 1000).toISOString();
  await c.env.DB.prepare(
    `INSERT INTO pinned_messages (conversation_id, message_id, pinned_by, pinned_at, expires_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(conversation_id, message_id) DO UPDATE SET
       pinned_by = excluded.pinned_by, pinned_at = excluded.pinned_at, expires_at = excluded.expires_at`,
  )
    .bind(conversation.id, message.id, user.id, now, expiresAt)
    .run();
  notify(c, c.env, await conversationMemberIds(c.env, conversation.id), "conversation.pins", {
    conversation_id: conversation.id,
    message_id: message.id,
    pinned: true,
  });
  return c.json({ conversation_id: conversation.id, message_id: message.id, pinned_at: now, expires_at: expiresAt }, 201);
});

/** The banner's data: the live pins, newest first. */
chat.get("/conversations/:id/pins", requireAuth, async (c) => {
  const { conversation } = await requireMember(c, c.req.param("id"));
  const items = await pinsFor(c, c.env, conversation.id, auth(c).user.id);
  return c.json({ items, limit: PIN_LIMIT, next_cursor: null });
});

chat.delete("/conversations/:id/pins/:messageId", requireAuth, async (c) => {
  const { user } = auth(c);
  const { conversation } = await requireMember(c, c.req.param("id"));
  if (conversation.type === "group" && conversation.group_id) {
    const found = await c.env.DB.prepare(
      `SELECT gm.role, r.can_edit_info FROM group_members gm
         LEFT JOIN group_admin_rights r ON r.group_id = gm.group_id AND r.user_id = gm.user_id
        WHERE gm.group_id = ? AND gm.user_id = ?`,
    )
      .bind(conversation.group_id, user.id)
      .first<{ role: string; can_edit_info: number | null }>();
    const mayPin = found?.role === "owner" || (found?.role === "admin" && (found?.can_edit_info ?? 1) !== 0);
    if (!mayPin) throw errors.forbidden("Only the owner or an admin can unpin a message in this group.");
  }
  const result = await c.env.DB.prepare(`DELETE FROM pinned_messages WHERE conversation_id = ? AND message_id = ?`)
    .bind(conversation.id, c.req.param("messageId"))
    .run();
  if ((result.meta?.changes ?? 0) === 0) throw errors.notFound();
  notify(c, c.env, await conversationMemberIds(c.env, conversation.id), "conversation.pins", {
    conversation_id: conversation.id,
    message_id: c.req.param("messageId"),
    pinned: false,
  });
  return c.body(null, 204);
});

/**
 * Search every conversation this person is in, in one call.
 *
 * The per-conversation search answers "where in this thread"; this answers "which thread", which is
 * the question somebody actually has when they remember a word and not where they read it. The
 * index is the same one: messages_fts, FTS5 over messages.body, kept in step by triggers. Nothing
 * new had to be indexed.
 *
 * Membership is the filter, not a post-check: the join to conversation_members is what keeps a
 * conversation the caller left, or was removed from, out of the results. An expired message is not
 * a hit, for the same reason it is not in the thread.
 */
chat.get("/search/messages", requireAuth, async (c) => {
  const { user } = auth(c);
  await enforceRateLimit(c.env, "message-search", user.id, 20, 60);
  const q = (c.req.query("q") ?? "").trim();
  const limit = Math.min(Number(c.req.query("limit") ?? 20) || 20, 50);
  if (q.length < 2) return c.json({ items: [], next_cursor: null });
  const cursor = decodeCursor(c.req.query("cursor"));
  const before = cursor?.at ?? null;
  const beforeId = cursor?.id ?? null;

  const rows = await c.env.DB.prepare(
    `SELECT m.*, u.display_name, u.avatar_media_id, md.kind AS media_kind, md.mime_type AS media_mime,
            snippet(messages_fts, 0, '[', ']', '…', 12) AS snippet
       FROM messages_fts f
       JOIN messages m ON m.rowid = f.rowid
       JOIN conversation_members cm ON cm.conversation_id = m.conversation_id AND cm.user_id = ?1
       LEFT JOIN users u ON u.id = m.sender_id
       LEFT JOIN media md ON md.id = m.media_id
      WHERE f.body MATCH ?2
        AND m.deleted_at IS NULL
        AND (m.expires_at IS NULL OR m.expires_at > ?3)
        AND (?4 IS NULL OR m.created_at < ?4 OR (m.created_at = ?4 AND m.id < ?5))
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT ?6`,
  )
    .bind(user.id, q, nowIso(), before, beforeId, limit + 1)
    .all<any>();
  const page = (rows.results ?? []).slice(0, limit);

  // One query for every conversation on the page, so a hit can say where it came from without a
  // query per hit.
  const conversationIds = [...new Set(page.map((row: any) => row.conversation_id))];
  const conversations = new Map<string, any>();
  if (conversationIds.length > 0) {
    const placeholders = conversationIds.map(() => "?").join(",");
    const found = await c.env.DB.prepare(
      `SELECT c.id, c.type, c.group_id, g.name AS group_name, g.avatar_media_id AS group_avatar
         FROM conversations c LEFT JOIN groups g ON g.id = c.group_id
        WHERE c.id IN (${placeholders})`,
    )
      .bind(...conversationIds)
      .all<any>();
    for (const row of found.results ?? []) conversations.set(row.id, row);
  }

  const mentions = await mentionsFor(c.env, page.map((row: any) => row.id));
  const mentionUsers = await loadMentionUsers(c, c.env, mentions);
  const items = [];
  for (const row of page) {
    const conversation = conversations.get(row.conversation_id);
    let name: string | null = conversation?.group_name ?? null;
    if (conversation?.type === "direct") {
      const peer = await directPeer(c, row.conversation_id, user.id);
      name = peer?.display_name ?? null;
    }
    items.push({
      // The same Message object the thread returns, so one row model renders both.
      ...(await serializeMessage(c, c.env, row, undefined, mentions, mentionUsers, await messageExtras(c, c.env, [row]))),
      // Where it was found, and the matched words with [] around them.
      conversation: {
        id: row.conversation_id,
        type: conversation?.type ?? "direct",
        name,
        avatar_url: mediaUrl(c, conversation?.group_avatar ?? null),
      },
      snippet: row.snippet ?? null,
    });
  }
  const hasMore = (rows.results ?? []).length > limit;
  const last = items[items.length - 1];
  return c.json({
    items,
    next_cursor: hasMore && last ? encodeCursor({ at: last.created_at, id: last.id }) : null,
  });
});

chat.get("/conversations/:id/search", requireAuth, async (c) => {
  const { conversation } = await requireMember(c, c.req.param("id"));
  const q = (c.req.query("q") ?? "").trim();
  if (q.length < 2) return c.json({ items: [], next_cursor: null });
  const rows = await c.env.DB.prepare(
    `SELECT m.*, u.display_name, u.avatar_media_id, md.kind AS media_kind, md.mime_type AS media_mime
       FROM messages_fts f
       JOIN messages m ON m.rowid = f.rowid
       JOIN users u ON u.id = m.sender_id
       LEFT JOIN media md ON md.id = m.media_id
      WHERE f.body MATCH ? AND m.conversation_id = ? AND m.deleted_at IS NULL
        AND (m.expires_at IS NULL OR m.expires_at > ?)
      ORDER BY m.seq DESC LIMIT 50`,
  )
    .bind(q, conversation.id, nowIso())
    .all<any>();
  const mentions = await mentionsFor(c.env, rows.results.map((row: any) => row.id));
  const mentionUsers = await loadMentionUsers(c, c.env, mentions);
  const items = [];
  const searchExtras = await messageExtras(c, c.env, rows.results);
  for (const row of rows.results) items.push(await serializeMessage(c, c.env, row, undefined, mentions, mentionUsers, searchExtras));
  return c.json({ items, next_cursor: null });
});

chat.post("/conversations/:id/messages", requireAuth, async (c) => {
  const { user } = auth(c);
  const { conversation } = await requireMember(c, c.req.param("id"));
  await enforceRateLimit(c.env, "message-send", user.id, 60, 60);
  await enforceRateLimit(c.env, "message-send-conv", `${user.id}:${conversation.id}`, 20, 60);

  const body = await parseJson(
    c,
    z.object({
      client_id: z.string().min(8).max(64),
      type: z.enum([
        "text",
        "image",
        "video",
        // The same two kinds with the seal set. The stored `type` is what the client sent, because
        // the thread copies it into the bubble kind; `view_once` is derived below.
        "image_once",
        "video_once",
        "voice",
        "sticker",
        "document",
        "gift",
        "card",
        "achievement",
        "quran_position",
        "khatma_share",
      ]),
      body: z.string().max(4000).optional(),
      media_id: z.string().max(40).optional(),
      metadata: z.record(z.any()).optional(),
      reply_to_message_id: z.string().max(40).optional(),
      // The people this message @mentions, as ids. Optional, so an older app that knows nothing
      // about mentions keeps sending exactly what it sent before.
      mentions: z.array(z.string().min(1).max(40)).max(50).optional(),
      // Seal the media: openable exactly once by a recipient, never by the sender, gone after that.
      view_once: z.boolean().optional(),
    }),
  );

  // Two layers decide whether this person may post: the group switch for a member ("only admins can
  // send"), and the per-admin right for an admin. The owner is never stopped.
  if (conversation.type === "group" && conversation.group_id) {
    const found = await c.env.DB.prepare(
      `SELECT gm.role, g.members_can_send, r.can_send_messages
         FROM group_members gm
         JOIN groups g ON g.id = gm.group_id
         LEFT JOIN group_admin_rights r ON r.group_id = gm.group_id AND r.user_id = gm.user_id
        WHERE gm.group_id = ? AND gm.user_id = ?`,
    )
      .bind(conversation.group_id, user.id)
      .first<{ role: string; members_can_send: number; can_send_messages: number | null }>();
    if (found?.role === "admin" && found.can_send_messages === 0) {
      throw errors.forbidden("This admin does not have the send-messages permission in this group.");
    }
    if (found?.role === "member" && found.members_can_send === 0) {
      throw errors.forbidden("Only admins can send messages in this group.");
    }
  }
  if (conversation.type === "direct") {
    const peer = await c.env.DB.prepare(`SELECT user_id FROM conversation_members WHERE conversation_id = ? AND user_id != ?`)
      .bind(conversation.id, user.id)
      .first<{ user_id: string }>();
    // No peer means this is the chat with yourself: there is nobody to be blocked by, and nothing to
    // be friends with, so the checks that protect a conversation with another person do not apply.
    if (peer) {
      if (await isBlockedEitherWay(c.env, user.id, peer.user_id)) throw errors.forbidden("Not available.");
    }
  }
  // `image_once` / `video_once` are `image` / `video` with the seal set. The flag is derived here so
  // an app that still sends `type: "image"` plus `view_once: true` keeps working unchanged, and an
  // app that only knows the once-types never has to send the flag at all.
  const onceType = body.type === "image_once" ? "image" : body.type === "video_once" ? "video" : null;
  if (onceType) body.view_once = true;
  if (typeof body.body === "string") body.body = body.body.trim();
  if (body.type === "text" && !body.body) throw errors.validation({ body: "Text messages need a body." });
  if ((["image", "video", "voice", "sticker", "document"].includes(body.type) || onceType) && !body.media_id) {
    throw errors.validation({ media_id: "This message type needs media_id." });
  }
  if (body.media_id) {
    const media = await c.env.DB.prepare(`SELECT id, owner_id, kind, view_once_state FROM media WHERE id = ?`)
      .bind(body.media_id)
      .first<{ id: string; owner_id: string; kind: string; view_once_state: string | null }>();
    if (!media || media.owner_id !== user.id) throw errors.validation({ media_id: "Unknown media." });

    // The seal and the flag have to agree, in both directions. A file uploaded as view-once but
    // sent as an ordinary message would have been readable through the normal media route, which
    // makes the seal a lie; an ordinary file sent as view-once has bytes the sender could still
    // fetch.
    if (body.view_once) {
      // The once-type and the file have to agree: `image_once` around a sealed video would draw a
      // bubble that lies about what opens.
      if (onceType && media.kind !== onceType) {
        throw errors.coded(
          "view_once_type_mismatch",
          422,
          `A ${body.type} message needs a ${onceType} file, and that file is a ${media.kind}.`,
        );
      }
      if (!isViewOnceType(body.type)) {
        throw errors.coded(
          "view_once_unsupported_type",
          422,
          "Only an image or a video can be sent as view-once.",
        );
      }
      if (media.view_once_state !== "sealed") {
        throw errors.coded(
          "view_once_media_not_sealed",
          422,
          "That file was not uploaded as view-once, so its bytes are already readable.",
        );
      }
      const alreadySent = await c.env.DB.prepare(`SELECT 1 AS ok FROM messages WHERE media_id = ? LIMIT 1`)
        .bind(media.id)
        .first();
      if (alreadySent) {
        throw errors.coded(
          "view_once_media_already_sent",
          409,
          "A view-once file belongs to one message. Upload it again to send it again.",
        );
      }
    } else if (media.view_once_state === "sealed") {
      throw errors.coded(
        "view_once_required",
        422,
        "That file was uploaded as view-once. Send it with view_once true, or upload it again.",
      );
    }
  }
  if (body.view_once && !body.media_id) {
    throw errors.coded("view_once_unsupported_type", 422, "A view-once message needs a file.");
  }

  // Mentions are resolved against the conversation's members before anything is stored, so a
  // mention can never point at someone who was never in the thread. An id that is not a member now
  // is dropped rather than linked: the words the person typed stay exactly as typed, and the
  // response carries the ids that were kept, so the client can see what landed.
  let mentions: string[] = [];
  if (body.mentions && body.mentions.length > 0) {
    const wanted = [...new Set(body.mentions)].slice(0, 20);
    const placeholders = wanted.map(() => "?").join(",");
    const members = await c.env.DB.prepare(
      `SELECT user_id FROM conversation_members WHERE conversation_id = ? AND user_id IN (${placeholders})`,
    )
      .bind(conversation.id, ...wanted)
      .all<{ user_id: string }>();
    const allowed = new Set((members.results ?? []).map((row) => row.user_id));
    mentions = wanted.filter((id) => allowed.has(id));
  }

  // Idempotency: the same client_id from the same sender returns the first stored message.
  const existing = await c.env.DB.prepare(`${MESSAGE_SELECT} WHERE m.conversation_id = ? AND m.sender_id = ? AND m.client_id = ?`)
    .bind(conversation.id, user.id, body.client_id)
    .first<any>();
  if (existing) {
    return c.json(await serializeMessage(c, c.env, existing, undefined, ...(await mentionContext(c, c.env, [existing])), await messageExtras(c, c.env, [existing])));
  }

  const id = newId();
  const now = nowIso();
  // The timer in force right now, frozen onto this message. Changing the group's timer later does
  // not reach back: a message keeps the lifetime it was sent under.
  let expiresAt: string | null = null;
  if (conversation.type === "group" && conversation.group_id) {
    const timer = await c.env.DB.prepare(`SELECT disappearing_seconds FROM groups WHERE id = ?`)
      .bind(conversation.group_id)
      .first<{ disappearing_seconds: number }>();
    const seconds = timer?.disappearing_seconds ?? 0;
    if (seconds > 0) expiresAt = new Date(Date.now() + seconds * 1000).toISOString();
  }
  // seq is assigned by the database in one statement, so two senders can never take the same slot.
  // The message and its mention rows go in one batch, which D1 runs as one transaction: a message
  // is never stored without the mentions it carries.
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO messages (id, conversation_id, seq, sender_id, type, body, media_id, metadata,
                             reply_to_message_id, client_id, created_at, expires_at, view_once)
       SELECT ?1, ?2, COALESCE(MAX(seq), 0) + 1, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12
         FROM messages WHERE conversation_id = ?2`,
    ).bind(
      id,
      conversation.id,
      user.id,
      body.type,
      body.body ?? null,
      body.media_id ?? null,
      JSON.stringify(body.metadata ?? {}),
      body.reply_to_message_id ?? null,
      body.client_id,
      now,
      expiresAt,
      body.view_once ? 1 : 0,
    ),
    // The 14 days run from the moment of sending, not from the upload: an item that sat unsent for
    // a week still gets its full fortnight in the recipient's thread.
    ...(body.view_once && body.media_id
      ? [
          c.env.DB.prepare(`UPDATE media SET view_once_expires_at = ? WHERE id = ?`).bind(
            new Date(Date.now() + VIEW_ONCE_TTL_MS).toISOString(),
            body.media_id,
          ),
        ]
      : []),
    ...mentions.map((mentionedId) =>
      c.env.DB.prepare(
        `INSERT OR IGNORE INTO message_mentions (message_id, user_id, conversation_id, created_at)
         VALUES (?, ?, ?, ?)`,
      ).bind(id, mentionedId, conversation.id, now),
    ),
  ]);

  const stored = await c.env.DB.prepare(`${MESSAGE_SELECT} WHERE m.id = ?`).bind(id).first<any>();
  if (!stored) throw errors.internal();

  await c.env.DB.prepare(`UPDATE conversations SET last_message_at = ? WHERE id = ?`).bind(now, conversation.id).run();

  const message = await serializeMessage(c, c.env, stored, undefined, ...(await mentionContext(c, c.env, [stored])), await messageExtras(c, c.env, [stored]));
  const memberIds = await conversationMemberIds(c.env, conversation.id);
  notify(c, c.env, memberIds, "message.new", message);
  return c.json(message, 201);
});

/**
 * Open a view-once item: the only call that mints a way to the bytes.
 *
 * The claim is a conditional UPDATE on the media row, so two devices racing produce one winner and
 * one 410 - the database decides, not the order the requests happened to arrive in.
 */
chat.post("/messages/:id/view-once/open", requireAuth, async (c) => {
  const { user } = auth(c);
  const id = c.req.param("id");
  const row = await c.env.DB.prepare(
    `SELECT m.id, m.conversation_id, m.sender_id, m.view_once,
            md.id AS media_id, md.kind, md.mime_type, md.byte_size, md.r2_key,
            md.view_once_state, md.view_once_expires_at
       FROM messages m LEFT JOIN media md ON md.id = m.media_id
      WHERE m.id = ?`,
  )
    .bind(id)
    .first<any>();
  if (!row || row.view_once !== 1 || !row.media_id) throw errors.notFound();
  if (!(await conversationMember(c.env, row.conversation_id, user.id))) throw errors.notFound();
  if (row.sender_id === user.id) {
    throw errors.coded(
      "view_once_sender_cannot_open",
      403,
      "You cannot open view-once media you sent. Upload it again to send it again.",
    );
  }
  const now = nowIso();
  if (row.view_once_state === "opened") {
    throw errors.coded("view_once_already_opened", 410, "This view-once item has already been opened.");
  }
  const pastDue = !!row.view_once_expires_at && row.view_once_expires_at <= now;
  if (row.view_once_state === "expired" || pastDue) {
    if (pastDue && row.view_once_state === "sealed") {
      // The sweep may not have reached it yet. Expire it here rather than serve a stale item.
      await deleteMedia(c.env, row.r2_key);
      await c.env.DB.prepare(`UPDATE media SET view_once_state = 'expired' WHERE id = ? AND view_once_state = 'sealed'`)
        .bind(row.media_id)
        .run();
    }
    throw errors.coded("view_once_expired", 410, "This view-once item expired before it was opened.");
  }

  const claimed = await c.env.DB.prepare(
    `UPDATE media SET view_once_state = 'opened', view_once_opened_at = ?, view_once_opened_by = ?
      WHERE id = ? AND view_once_state = 'sealed'`,
  )
    .bind(now, user.id, row.media_id)
    .run();
  if ((claimed.meta?.changes ?? 0) !== 1) {
    throw errors.coded("view_once_already_opened", 410, "This view-once item has already been opened.");
  }

  const grant = newId();
  const grantExpiresAt = new Date(Date.now() + VIEW_ONCE_GRANT_TTL_MS).toISOString();
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO view_once_grants (id, message_id, media_id, user_id, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(grant, row.id, row.media_id, user.id, now, grantExpiresAt),
    c.env.DB.prepare(`INSERT OR IGNORE INTO view_once_openings (message_id, user_id, opened_at) VALUES (?, ?, ?)`).bind(
      row.id,
      user.id,
      now,
    ),
  ]);

  // The Opened receipt, and the same read-receipts rule the rest of chat uses: an opener who has
  // receipts off is not disclosed to anybody.
  const settings = await c.env.DB.prepare(`SELECT read_receipts FROM user_settings WHERE user_id = ?`)
    .bind(user.id)
    .first<{ read_receipts: number }>();
  if (settings?.read_receipts !== 0) {
    const memberIds = await conversationMemberIds(c.env, row.conversation_id);
    notify(
      c,
      c.env,
      memberIds.filter((memberId) => memberId !== user.id),
      "message.view_once_opened",
      { conversation_id: row.conversation_id, message_id: row.id, user_id: user.id, opened_at: now },
    );
  }

  return c.json({
    grant,
    url: `${new URL(c.req.url).origin}/v1/view-once/${grant}`,
    kind: row.kind,
    mime_type: row.mime_type,
    byte_size: row.byte_size,
    expires_at: grantExpiresAt,
    opened_at: now,
  });
});

/**
 * Redeem a grant: the one route that serves view-once bytes.
 *
 * No bearer token, because the grant is the credential and the client hands the URL straight to its
 * media player. The redemption is claimed with a conditional UPDATE before a single byte is written,
 * and the bytes are deleted before the response goes out: whoever gets them gets them once.
 */
chat.get("/view-once/:grant", async (c) => {
  const grantId = c.req.param("grant");
  const row = await c.env.DB.prepare(
    `SELECT g.id, g.redeemed_at, g.expires_at AS grant_expires_at,
            md.r2_key, md.mime_type, md.view_once_state, md.view_once_expires_at
       FROM view_once_grants g JOIN media md ON md.id = g.media_id
      WHERE g.id = ?`,
  )
    .bind(grantId)
    .first<any>();
  if (!row) throw errors.notFound();
  const now = nowIso();
  if (row.redeemed_at) {
    throw errors.coded("view_once_grant_used", 410, "This view-once link has already been used.");
  }
  if (row.grant_expires_at <= now) {
    throw errors.coded("view_once_grant_expired", 410, "This view-once link expired before it was used.");
  }
  if (row.view_once_state === "expired" || (row.view_once_expires_at && row.view_once_expires_at <= now)) {
    throw errors.coded("view_once_expired", 410, "This view-once item expired before it was opened.");
  }
  const claimed = await c.env.DB.prepare(
    `UPDATE view_once_grants SET redeemed_at = ? WHERE id = ? AND redeemed_at IS NULL`,
  )
    .bind(now, row.id)
    .run();
  if ((claimed.meta?.changes ?? 0) !== 1) {
    throw errors.coded("view_once_grant_used", 410, "This view-once link has already been used.");
  }
  const object = await getMedia(c.env, row.r2_key, row.mime_type);
  if (!object) {
    throw errors.coded("view_once_expired", 410, "This view-once item is no longer available.");
  }
  await deleteMedia(c.env, row.r2_key);
  const response = new Response(object.body, object);
  response.headers.set("Cache-Control", "no-store");
  return response;
});

/** Unopened items past their 14 days, and unsent sealed uploads, lose their bytes. */
export async function purgeExpiredViewOnce(env: Env): Promise<{ expired: number; unsent: number; grants: number }> {
  const now = nowIso();
  let expired = 0;
  let unsent = 0;
  const due = await env.DB.prepare(
    `SELECT id, r2_key FROM media
      WHERE view_once_state = 'sealed' AND view_once_expires_at IS NOT NULL AND view_once_expires_at <= ?
      LIMIT 200`,
  )
    .bind(now)
    .all<{ id: string; r2_key: string }>();
  for (const row of due.results ?? []) {
    await deleteMedia(env, row.r2_key);
    await env.DB.prepare(`UPDATE media SET view_once_state = 'expired' WHERE id = ? AND view_once_state = 'sealed'`)
      .bind(row.id)
      .run();
    expired += 1;
  }
  // An upload that was sealed and never sent has no message to keep it honest: the bytes and the
  // row both go, which also gives the owner their quota back.
  const abandoned = await env.DB.prepare(
    `SELECT id, r2_key FROM media
      WHERE view_once_state = 'sealed' AND view_once_expires_at IS NULL AND created_at <= ?
        AND id NOT IN (SELECT media_id FROM messages WHERE media_id IS NOT NULL)
      LIMIT 200`,
  )
    .bind(new Date(Date.now() - VIEW_ONCE_TTL_MS).toISOString())
    .all<{ id: string; r2_key: string }>();
  for (const row of abandoned.results ?? []) {
    await deleteMedia(env, row.r2_key);
    await env.DB.prepare(`DELETE FROM media WHERE id = ?`).bind(row.id).run();
    unsent += 1;
  }
  const grants = await env.DB.prepare(`DELETE FROM view_once_grants WHERE expires_at <= ?`).bind(now).run();
  return { expired, unsent, grants: grants.meta?.changes ?? 0 };
}

/**
 * Forward a message into one or more conversations.
 *
 * The marker is stored on the new row (`forwarded`, `forwarded_from`, `forward_count`), so a client
 * that draws "forwarded" is drawing a fact. A view-once message cannot be forwarded: forwarding it
 * would be a second copy of a one-time file, which is the one thing the flag exists to prevent.
 * Media is reused rather than re-uploaded, and the file stays readable by the members of every
 * conversation it appears in.
 */
chat.post("/messages/:id/forward", requireAuth, async (c) => {
  const { user } = auth(c);
  await enforceRateLimit(c.env, "message-forward", user.id, 30, 3600);
  const body = await parseJson(
    c,
    z.object({ conversation_ids: z.array(z.string().min(1).max(40)).min(1).max(10) }),
  );
  const source = await c.env.DB.prepare(`SELECT * FROM messages WHERE id = ?`).bind(c.req.param("id")).first<any>();
  if (!source || source.deleted_at) throw errors.notFound();
  if (!(await conversationMember(c.env, source.conversation_id, user.id))) throw errors.notFound();
  if (source.expires_at && source.expires_at <= nowIso()) throw errors.notFound();
  if (source.view_once === 1) {
    throw errors.coded(
      "view_once_not_forwardable",
      409,
      "A view-once message cannot be forwarded: that would be a second copy of a one-time file.",
    );
  }

  const created: { conversation_id: string; message_id: string }[] = [];
  for (const conversationId of [...new Set(body.conversation_ids)]) {
    const conversation = await c.env.DB.prepare(`SELECT id, type, group_id FROM conversations WHERE id = ?`)
      .bind(conversationId)
      .first<any>();
    if (!conversation || !(await conversationMember(c.env, conversation.id, user.id))) throw errors.notFound();

    // The same send rules apply as for a new message: a group where only admins may speak is not
    // bypassed by forwarding.
    if (conversation.type === "group" && conversation.group_id) {
      const found = await c.env.DB.prepare(
        `SELECT gm.role, g.members_can_send, r.can_send_messages
           FROM group_members gm JOIN groups g ON g.id = gm.group_id
           LEFT JOIN group_admin_rights r ON r.group_id = gm.group_id AND r.user_id = gm.user_id
          WHERE gm.group_id = ? AND gm.user_id = ?`,
      )
        .bind(conversation.group_id, user.id)
        .first<{ role: string; members_can_send: number; can_send_messages: number | null }>();
      if (found?.role === "admin" && found.can_send_messages === 0) {
        throw errors.forbidden("This admin does not have the send-messages permission in this group.");
      }
      if (found?.role === "member" && found.members_can_send === 0) {
        throw errors.forbidden("Only admins can send messages in this group.");
      }
    }

    const id = newId();
    const now = nowIso();
    const forwardCount = Math.min(99, (source.forward_count ?? 0) + 1);
    await c.env.DB.prepare(
      `INSERT INTO messages (id, conversation_id, seq, sender_id, type, body, media_id, metadata,
                             client_id, created_at, forwarded, forwarded_from, forward_count)
       SELECT ?1, ?2, COALESCE(MAX(seq), 0) + 1, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 1, ?10, ?11
         FROM messages WHERE conversation_id = ?2`,
    )
      .bind(
        id,
        conversation.id,
        user.id,
        source.type,
        source.body ?? null,
        source.media_id ?? null,
        source.metadata ?? null,
        `forward-${id}`,
        now,
        source.id,
        forwardCount,
      )
      .run();
    // The original learns how far it travelled.
    await c.env.DB.prepare(`UPDATE messages SET forward_count = ? WHERE id = ?`)
      .bind(forwardCount, source.id)
      .run();
    const stored = await c.env.DB.prepare(`${MESSAGE_SELECT} WHERE m.id = ?`).bind(id).first<any>();
    const message = await serializeMessage(
      c,
      c.env,
      stored,
      undefined,
      ...(await mentionContext(c, c.env, [stored])),
      await messageExtras(c, c.env, [stored]),
    );
    notify(c, c.env, await conversationMemberIds(c.env, conversation.id), "message.new", message);
    created.push({ conversation_id: conversation.id, message_id: id });
  }
  return c.json({ forwarded: created }, 201);
});

/**
 * Star a message.
 *
 * The star keeps its own copy: the text, the sender's name, the media reference and the kind. A
 * message deleted afterwards still shows in the starred list, and its file is not swept while a star
 * points at it, which is what makes the star worth having.
 */
/**
 * Whether this person starred this message. The answer the long-press sheet needs before it draws
 * the star as filled or hollow, in one small call rather than by scanning `GET /stars`.
 *
 * A star is private to the person who made it, so the answer is computed for the caller only, and a
 * non-member gets the same 404 as a message that does not exist.
 */
chat.get("/messages/:id/star", requireAuth, async (c) => {
  const { user } = auth(c);
  const messageId = c.req.param("id");
  const row = await c.env.DB.prepare(`SELECT id, conversation_id, deleted_at FROM messages WHERE id = ?`)
    .bind(messageId)
    .first<any>();
  if (!row || row.deleted_at) throw errors.notFound();
  if (!(await conversationMember(c.env, row.conversation_id, user.id))) throw errors.notFound();
  const star = await c.env.DB.prepare(
    `SELECT starred_at FROM starred_messages WHERE user_id = ? AND message_id = ?`,
  )
    .bind(user.id, messageId)
    .first<{ starred_at: string }>();
  return c.json({ message_id: messageId, starred: Boolean(star), starred_at: star?.starred_at ?? null });
});

chat.put("/messages/:id/star", requireAuth, async (c) => {
  const { user } = auth(c);
  const row = await c.env.DB.prepare(
    `SELECT m.*, u.display_name, md.kind AS media_kind, md.mime_type AS media_mime, md.filename AS media_filename
       FROM messages m LEFT JOIN users u ON u.id = m.sender_id LEFT JOIN media md ON md.id = m.media_id
      WHERE m.id = ?`,
  )
    .bind(c.req.param("id"))
    .first<any>();
  if (!row || row.deleted_at) throw errors.notFound();
  if (!(await conversationMember(c.env, row.conversation_id, user.id))) throw errors.notFound();
  const snapshot = JSON.stringify({
    message_id: row.id,
    conversation_id: row.conversation_id,
    sender_id: row.sender_id,
    sender_name: row.display_name ?? null,
    type: row.type,
    body: row.body ?? null,
    media_kind: row.media_kind ?? null,
    mime_type: row.media_mime ?? null,
    filename: row.media_filename ?? null,
    sent_at: row.created_at,
  });
  await c.env.DB.prepare(
    `INSERT INTO starred_messages (user_id, message_id, conversation_id, media_id, snapshot, starred_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, message_id) DO UPDATE SET snapshot = excluded.snapshot, starred_at = excluded.starred_at`,
  )
    .bind(user.id, row.id, row.conversation_id, row.media_id ?? null, snapshot, nowIso())
    .run();
  return c.json({ message_id: row.id, starred: true });
});

chat.delete("/messages/:id/star", requireAuth, async (c) => {
  const { user } = auth(c);
  const result = await c.env.DB.prepare(`DELETE FROM starred_messages WHERE user_id = ? AND message_id = ?`)
    .bind(user.id, c.req.param("id"))
    .run();
  if ((result.meta?.changes ?? 0) === 0) throw errors.notFound();
  return c.body(null, 204);
});

/** Everything this person starred, newest first, rendered from the snapshot. */
chat.get("/stars", requireAuth, async (c) => {
  const { user } = auth(c);
  const rows = await c.env.DB.prepare(
    `SELECT * FROM starred_messages WHERE user_id = ? ORDER BY starred_at DESC LIMIT 200`,
  )
    .bind(user.id)
    .all<any>();
  const items = (rows.results ?? []).map((row) => {
    const snapshot = JSON.parse(row.snapshot);
    return {
      ...snapshot,
      starred_at: row.starred_at,
      // Whether the original still exists: a starred message outlives its message, and the client
      // can offer "go to message" only when there is one to go to.
      message_exists: false,
      media_url: row.media_id ? mediaUrl(c, row.media_id) : null,
    };
  });
  if (items.length > 0) {
    const ids = items.map((item) => item.message_id);
    const placeholders = ids.map(() => "?").join(",");
    const alive = await c.env.DB.prepare(
      `SELECT id FROM messages WHERE id IN (${placeholders}) AND deleted_at IS NULL`,
    )
      .bind(...ids)
      .all<{ id: string }>();
    const live = new Set((alive.results ?? []).map((row) => row.id));
    for (const item of items) item.message_exists = live.has(item.message_id);
  }
  return c.json({ items, next_cursor: null });
});

/**
 * Edit a message. The sender only, within fifteen minutes, and only the words.
 *
 * An edit changes the text and nothing else: the quote it answers (`reply_to`) is immutable, because
 * changing what a message replies to would rewrite the thread around it. Mentions are recomputed
 * from the mentions the client sends, so the payload matches what the message now says, but an edit
 * never sends a notification: nobody is pinged by a correction.
 */
export const EDIT_WINDOW_MS = 15 * 60 * 1000;

chat.patch("/messages/:id", requireAuth, async (c) => {
  const { user } = auth(c);
  const row = await c.env.DB.prepare(`SELECT * FROM messages WHERE id = ?`).bind(c.req.param("id")).first<any>();
  if (!row) throw errors.notFound();
  await requireMember(c, row.conversation_id);
  if (row.sender_id !== user.id) throw errors.forbidden("Only the sender can edit a message.");
  if (row.deleted_at) throw errors.notFound();
  if (row.expires_at && row.expires_at <= nowIso()) throw errors.notFound();
  if (Date.now() - new Date(row.created_at).getTime() > EDIT_WINDOW_MS) {
    throw errors.coded("edit_window_closed", 409, "A message can only be edited within fifteen minutes of sending.");
  }
  const body = await parseJson(
    c,
    z.object({
      body: z.string().min(1).max(4000),
      mentions: z.array(z.string().min(1).max(40)).max(50).optional(),
    }),
  );
  const text = body.body.trim();
  if (!text) throw errors.validation({ body: "An edit needs text." });

  // Mentions are re-resolved against the members of the conversation, exactly as at send time, so an
  // edit can never link to somebody who is not in the thread.
  let mentions: string[] = [];
  if (body.mentions && body.mentions.length > 0) {
    const wanted = [...new Set(body.mentions)].slice(0, 20);
    const placeholders = wanted.map(() => "?").join(",");
    const members = await c.env.DB.prepare(
      `SELECT user_id FROM conversation_members WHERE conversation_id = ? AND user_id IN (${placeholders})`,
    )
      .bind(row.conversation_id, ...wanted)
      .all<{ user_id: string }>();
    const allowed = new Set((members.results ?? []).map((member) => member.user_id));
    mentions = wanted.filter((id) => allowed.has(id));
  }

  const now = nowIso();
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE messages SET body = ?, edited_at = ? WHERE id = ? AND sender_id = ?`).bind(
      text,
      now,
      row.id,
      user.id,
    ),
    c.env.DB.prepare(`DELETE FROM message_mentions WHERE message_id = ?`).bind(row.id),
    ...mentions.map((mentionedId) =>
      c.env.DB.prepare(
        `INSERT OR IGNORE INTO message_mentions (message_id, user_id, conversation_id, created_at) VALUES (?, ?, ?, ?)`,
      ).bind(row.id, mentionedId, row.conversation_id, now),
    ),
  ]);

  const stored = await c.env.DB.prepare(`${MESSAGE_SELECT} WHERE m.id = ?`).bind(row.id).first<any>();
  const message = await serializeMessage(
    c,
    c.env,
    stored,
    undefined,
    ...(await mentionContext(c, c.env, [stored])),
    await messageExtras(c, c.env, [stored]),
  );
  const memberIds = await conversationMemberIds(c.env, row.conversation_id);
  notify(
    c,
    c.env,
    memberIds.filter((memberId) => memberId !== user.id),
    "message.edited",
    message,
  );
  return c.json(message);
});

chat.post("/conversations/:id/read", requireAuth, async (c) => {
  const { user, conversation } = await requireMember(c, c.req.param("id"));
  const body = await parseJson(c, z.object({ up_to_seq: z.number().int().min(0) }));
  await c.env.DB.prepare(
    `UPDATE conversation_members SET last_read_seq = MAX(last_read_seq, ?) WHERE conversation_id = ? AND user_id = ?`,
  )
    .bind(body.up_to_seq, conversation.id, user.id)
    .run();
  const memberIds = await conversationMemberIds(c.env, conversation.id);
  const others = memberIds.filter((id) => id !== user.id);
  const settings = await c.env.DB.prepare(`SELECT read_receipts FROM user_settings WHERE user_id = ?`)
    .bind(user.id)
    .first<{ read_receipts: number }>();
  if (settings?.read_receipts !== 0) {
    notify(c, c.env, others, "message.read", {
      conversation_id: conversation.id,
      user_id: user.id,
      up_to_seq: body.up_to_seq,
    });
  }
  return c.body(null, 204);
});

chat.post("/conversations/:id/delivered", requireAuth, async (c) => {
  const { user, conversation } = await requireMember(c, c.req.param("id"));
  const body = await parseJson(c, z.object({ message_ids: z.array(z.string().max(40)).max(200) }));
  const now = nowIso();
  for (const messageId of body.message_ids) {
    await c.env.DB.prepare(`INSERT OR IGNORE INTO message_receipts (message_id, user_id, state, at) VALUES (?, ?, 'delivered', ?)`)
      .bind(messageId, user.id, now)
      .run();
  }
  return c.body(null, 204);
});

chat.post("/conversations/:id/typing", requireAuth, async (c) => {
  const { user, conversation } = await requireMember(c, c.req.param("id"));
  await enforceRateLimit(c.env, "typing", `${user.id}:${conversation.id}`, 20, 60);
  const body = await parseJson(c, z.object({ state: z.enum(["start", "stop"]) }));
  const memberIds = (await conversationMemberIds(c.env, conversation.id)).filter((id) => id !== user.id);
  notify(c, c.env, memberIds, "typing", { conversation_id: conversation.id, user_id: user.id, state: body.state });
  return c.body(null, 204);
});

chat.delete("/messages/:messageId", requireAuth, async (c) => {
  const { user } = auth(c);
  const message = await c.env.DB.prepare(`SELECT * FROM messages WHERE id = ?`)
    .bind(c.req.param("messageId"))
    .first<any>();
  if (!message) throw errors.notFound();
  if (message.sender_id !== user.id) throw errors.forbidden("You can only delete your own messages.");
  const member = await conversationMember(c.env, message.conversation_id, user.id);
  if (!member) throw errors.notFound();
  if (Date.now() - new Date(message.created_at).getTime() > 24 * 3600 * 1000) {
    throw errors.forbidden("Messages can only be deleted within 24 hours.");
  }
  // The mention rows go with the words: a link into a message that no longer says anything is not
  // something the mentioned person should still be sent to.
  await c.env.DB.batch([
    c.env.DB.prepare(`DELETE FROM message_mentions WHERE message_id = ?`).bind(message.id),
    c.env.DB.prepare(`UPDATE messages SET body = NULL, metadata = '{}', deleted_at = ? WHERE id = ?`).bind(
      nowIso(),
      message.id,
    ),
  ]);
  const memberIds = await conversationMemberIds(c.env, message.conversation_id);
  notify(c, c.env, memberIds, "message.deleted", {
    conversation_id: message.conversation_id,
    message_id: message.id,
  });
  return c.body(null, 204);
});


/**
 * Append a message the server writes on a person's behalf, and deliver it like any other message.
 *
 * A gift is a row in `user_gifts` *and* a line in the thread: the sender and the recipient expect to
 * see it in the chat, and a gift that only exists in `/gifts/received` is a gift nobody talks about.
 * This is the same insert the send route uses - the same `seq` assignment, the same group timer
 * frozen onto the row, the same duplicate guard on `client_id` - so a gift message and a typed
 * message are indistinguishable to a reader, which is the point.
 */
export async function appendServerMessage(
  c: Context<App>,
  env: Env,
  input: {
    conversationId: string;
    senderId: string;
    type: "gift" | "card" | "achievement" | "text";
    body?: string | null;
    metadata?: Record<string, unknown>;
    clientId: string;
  },
): Promise<{ message: any; created: boolean }> {
  // A retry with the same client_id finds the first message and returns it: the caller can be
  // retried by a phone on a bad connection without the thread growing a second copy.
  const existing = await env.DB.prepare(
    `${MESSAGE_SELECT} WHERE m.conversation_id = ? AND m.sender_id = ? AND m.client_id = ?`,
  )
    .bind(input.conversationId, input.senderId, input.clientId)
    .first<any>();
  if (existing) {
    const message = await serializeMessage(
      c,
      env,
      existing,
      undefined,
      ...(await mentionContext(c, env, [existing])),
      await messageExtras(c, env, [existing]),
    );
    return { message, created: false };
  }

  const id = newId();
  const now = nowIso();
  let expiresAt: string | null = null;
  const conversation = await env.DB.prepare(`SELECT type, group_id FROM conversations WHERE id = ?`)
    .bind(input.conversationId)
    .first<{ type: string; group_id: string | null }>();
  if (conversation?.type === "group" && conversation.group_id) {
    const timer = await env.DB.prepare(`SELECT disappearing_seconds FROM groups WHERE id = ?`)
      .bind(conversation.group_id)
      .first<{ disappearing_seconds: number }>();
    const seconds = timer?.disappearing_seconds ?? 0;
    if (seconds > 0) expiresAt = new Date(Date.now() + seconds * 1000).toISOString();
  }

  await env.DB.prepare(
    `INSERT INTO messages (id, conversation_id, seq, sender_id, type, body, media_id, metadata,
                           reply_to_message_id, client_id, created_at, expires_at, view_once)
     SELECT ?1, ?2, COALESCE(MAX(seq), 0) + 1, ?3, ?4, ?5, NULL, ?6, NULL, ?7, ?8, ?9, 0
       FROM messages WHERE conversation_id = ?2`,
  )
    .bind(
      id,
      input.conversationId,
      input.senderId,
      input.type,
      input.body ?? null,
      JSON.stringify(input.metadata ?? {}),
      input.clientId,
      now,
      expiresAt,
    )
    .run();
  await env.DB.prepare(`UPDATE conversations SET last_message_at = ? WHERE id = ?`).bind(now, input.conversationId).run();

  const stored = await env.DB.prepare(`${MESSAGE_SELECT} WHERE m.id = ?`).bind(id).first<any>();
  if (!stored) throw errors.internal();
  const message = await serializeMessage(
    c,
    env,
    stored,
    undefined,
    ...(await mentionContext(c, env, [stored])),
    await messageExtras(c, env, [stored]),
  );
  // The same event a typed message produces, so the bubble appears without a refresh and without
  // the app needing a second code path for gifts.
  notify(c, env, await conversationMemberIds(env, input.conversationId), "message.new", message);
  return { message, created: true };
}

export default chat;
export { conversationView };
