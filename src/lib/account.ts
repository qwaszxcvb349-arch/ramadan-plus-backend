import type { Env } from "../env";
import { newId } from "./ids";
import { nowIso } from "./http";

/**
 * Deleting an account, in one transaction.
 *
 * The database decides social questions badly when it decides them by cascade: deleting a person
 * used to delete every message they ever sent, from their friend's copy of the conversation too,
 * and took any group they owned with it, silently, for every member. So the things that belong to
 * other people are settled here first, in the same batch that deletes the person:
 *
 * - A message becomes a tombstone: the row stays with its seq and its created_at so the thread
 *   keeps its shape, and loses its words, its media and its sender.
 * - A gift someone received stays with them; only the sender side is tombstoned.
 * - A group the person owned is handed to the earliest-joined admin, else the earliest-joined
 *   member, and the group is told in a system message. A group with nobody else in it is deleted.
 *
 * All of it is one `batch`, which D1 runs as one transaction: if any statement fails, nothing is
 * deleted and the account is intact. That is the property that matters most - a half-deleted
 * account is worse than a failed request.
 */
export interface DeletionSummary {
  messages_tombstoned: number;
  gifts_tombstoned: number;
  groups_transferred: number;
  groups_deleted: number;
}

export async function deleteAccount(env: Env, userId: string): Promise<DeletionSummary> {
  const now = nowIso();
  const owned = await env.DB.prepare(`SELECT id, name FROM groups WHERE owner_id = ?`)
    .bind(userId)
    .all<{ id: string; name: string }>();

  const statements: D1PreparedStatement[] = [];
  let groupsTransferred = 0;
  let groupsDeleted = 0;

  for (const group of owned.results ?? []) {
    // Earliest-joined admin first, then earliest-joined member: the person most likely to be
    // trusted with it, and a deterministic answer rather than whoever the database happens to
    // return first.
    const heir = await env.DB.prepare(
      `SELECT user_id FROM group_members
       WHERE group_id = ? AND user_id <> ?
       ORDER BY CASE role WHEN 'admin' THEN 0 ELSE 1 END, joined_at ASC
       LIMIT 1`,
    )
      .bind(group.id, userId)
      .first<{ user_id: string }>();

    if (!heir) {
      statements.push(env.DB.prepare(`DELETE FROM groups WHERE id = ?`).bind(group.id));
      groupsDeleted += 1;
      continue;
    }

    statements.push(
      env.DB.prepare(`UPDATE groups SET owner_id = ?, updated_at = ? WHERE id = ?`).bind(heir.user_id, now, group.id),
    );
    statements.push(
      env.DB.prepare(`UPDATE group_members SET role = 'owner' WHERE group_id = ? AND user_id = ?`).bind(
        group.id,
        heir.user_id,
      ),
    );
    // The members learn it in the app rather than by the group going quiet.
    // The notice's seq comes from the messages that are actually there, not from
    // `conversations.last_seq`: only this file ever wrote that column, so for any conversation
    // with messages in it the stored value is stale, and `last_seq + 1` collided with a real
    // message and failed the whole delete. `MAX(seq) + 1` is the same rule the send path uses.
    statements.push(
      env.DB.prepare(
        `INSERT INTO messages (id, conversation_id, seq, sender_id, sender_deleted, type, body, metadata, client_id, created_at)
         SELECT ?, c.id,
                COALESCE((SELECT MAX(m.seq) FROM messages m WHERE m.conversation_id = c.id), 0) + 1,
                NULL, 1, 'system', ?, '{}', ?, ?
         FROM conversations c WHERE c.group_id = ?`,
      ).bind(newId(), SYSTEM_NOTICE, newId(), now, group.id),
    );
    statements.push(
      env.DB.prepare(
        `UPDATE conversations
            SET last_seq = (SELECT COALESCE(MAX(m.seq), 0) FROM messages m WHERE m.conversation_id = conversations.id),
                last_message_at = ?
          WHERE group_id = ?`,
      ).bind(now, group.id),
    );
    groupsTransferred += 1;
  }

  statements.push(
    env.DB.prepare(
      `UPDATE messages
       SET body = NULL, metadata = '{}', media_id = NULL, deleted_at = ?, sender_deleted = 1, sender_id = NULL
       WHERE sender_id = ?`,
    ).bind(now, userId),
  );
  statements.push(
    env.DB.prepare(`UPDATE user_gifts SET sender_deleted = 1, from_user_id = NULL WHERE from_user_id = ?`).bind(userId),
  );
  // Last: everything else hangs off this row by cascade, and that is correct for a person's own
  // data - memberships, friends, sessions, devices, points, fajr records, notifications.
  statements.push(env.DB.prepare(`DELETE FROM users WHERE id = ?`).bind(userId));

  const results = await env.DB.batch(statements);
  const tombstoned = Number(results[results.length - 3]?.meta?.changes ?? 0);
  const giftsTombstoned = Number(results[results.length - 2]?.meta?.changes ?? 0);

  return {
    messages_tombstoned: tombstoned,
    gifts_tombstoned: giftsTombstoned,
    groups_transferred: groupsTransferred,
    groups_deleted: groupsDeleted,
  };
}

/** What the group is told. Server-owned Arabic, like every other message the server writes. */
export const SYSTEM_NOTICE = "صاحب الجروب حذف حسابه، فانتقلت الإدارة لعضو آخر. الرسائل اللي كتبها اتشالت.";
