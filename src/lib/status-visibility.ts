import type { Env } from "../env";
import { areFriends, isBlockedEitherWay } from "./social";

/**
 * Who may see a person's statuses.
 *
 * `friends` is the default, `nobody` means nobody but the owner, `friends_except` is friends minus a
 * stored exclusion list, and `only` is a stored allow list and nothing else. A block always wins,
 * whatever the list says, and a person is never hidden from themselves.
 */
export type StatusVisibility = "friends" | "nobody" | "friends_except" | "only";

export async function statusVisibilityOf(env: Env, ownerId: string): Promise<StatusVisibility> {
  const row = await env.DB.prepare(`SELECT status_visibility FROM user_settings WHERE user_id = ?`)
    .bind(ownerId)
    .first<{ status_visibility: string }>();
  const value = row?.status_visibility ?? "friends";
  return (["friends", "nobody", "friends_except", "only"] as const).includes(value as StatusVisibility)
    ? (value as StatusVisibility)
    : "friends";
}

async function listed(env: Env, ownerId: string, viewerId: string, kind: "allow" | "exclude"): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 AS ok FROM status_visibility_entries WHERE owner_id = ? AND user_id = ? AND kind = ?`,
  )
    .bind(ownerId, viewerId, kind)
    .first<{ ok: number }>();
  return !!row;
}

/** One answer for every read of a status, so the list and the single read can never disagree. */
export async function canSeeStatuses(env: Env, viewerId: string, ownerId: string): Promise<boolean> {
  if (viewerId === ownerId) return true;
  if (await isBlockedEitherWay(env, viewerId, ownerId)) return false;
  const visibility = await statusVisibilityOf(env, ownerId);
  if (visibility === "nobody") return false;
  if (visibility === "only") return listed(env, ownerId, viewerId, "allow");
  if (!(await areFriends(env, viewerId, ownerId))) return false;
  if (visibility === "friends_except") return !(await listed(env, ownerId, viewerId, "exclude"));
  return true;
}
