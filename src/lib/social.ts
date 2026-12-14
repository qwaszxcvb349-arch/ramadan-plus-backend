import type { Env } from "../env";
import { newId } from "./ids";
import { nowIso } from "./http";

export function pairKey(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

export async function areFriends(env: Env, a: string, b: string): Promise<boolean> {
  const [x, y] = pairKey(a, b);
  const row = await env.DB.prepare(`SELECT 1 AS ok FROM friends WHERE user_id = ? AND friend_id = ?`)
    .bind(x, y)
    .first<{ ok: number }>();
  return !!row;
}

export async function isBlockedEitherWay(env: Env, a: string, b: string): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 AS ok FROM blocks WHERE (user_id = ?1 AND blocked_id = ?2) OR (user_id = ?2 AND blocked_id = ?1) LIMIT 1`,
  )
    .bind(a, b)
    .first<{ ok: number }>();
  return !!row;
}

export async function addFriendship(env: Env, a: string, b: string): Promise<void> {
  const [x, y] = pairKey(a, b);
  const now = nowIso();
  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO friends (user_id, friend_id, created_at) VALUES (?, ?, ?)`).bind(x, y, now),
    env.DB.prepare(`INSERT OR IGNORE INTO friends (user_id, friend_id, created_at) VALUES (?, ?, ?)`).bind(y, x, now),
  ]);
}

export async function removeFriendship(env: Env, a: string, b: string): Promise<void> {
  const [x, y] = pairKey(a, b);
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM friends WHERE user_id = ? AND friend_id = ?`).bind(x, y),
    env.DB.prepare(`DELETE FROM friends WHERE user_id = ? AND friend_id = ?`).bind(y, x),
  ]);
}

/** One direct conversation per pair, created on demand. The key is order-independent. */
export async function ensureDirectConversation(env: Env, a: string, b: string): Promise<string> {
  const [x, y] = pairKey(a, b);
  const key = `direct:${x}:${y}`;
  const existing = await env.DB.prepare(`SELECT id FROM conversations WHERE direct_key = ?`).bind(key).first<{ id: string }>();
  if (existing) return existing.id;
  const id = newId();
  const now = nowIso();
  // A chat with yourself is one member row, not two: the pair key collapses to one id, and inserting
  // the same member twice would fail the primary key. It is a real conversation - it holds messages
  // and it shows up in the list - which is what makes "message your own number" work end to end.
  const members = a === b ? [x] : [x, y];
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO conversations (id, type, group_id, direct_key, created_at) VALUES (?, 'direct', NULL, ?, ?)`)
      .bind(id, key, now),
    ...members.map((memberId) =>
      env.DB.prepare(`INSERT INTO conversation_members (conversation_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)`).bind(
        id,
        memberId,
        now,
      ),
    ),
  ]);
  return id;
}

export async function conversationMember(
  env: Env,
  conversationId: string,
  userId: string,
): Promise<{ conversation_id: string; user_id: string; last_read_seq: number; role: string } | null> {
  return env.DB.prepare(
    `SELECT conversation_id, user_id, last_read_seq, role FROM conversation_members WHERE conversation_id = ? AND user_id = ?`,
  )
    .bind(conversationId, userId)
    .first<any>();
}

export async function conversationMemberIds(env: Env, conversationId: string): Promise<string[]> {
  const rows = await env.DB.prepare(`SELECT user_id FROM conversation_members WHERE conversation_id = ?`)
    .bind(conversationId)
    .all<{ user_id: string }>();
  return rows.results.map((r) => r.user_id);
}
