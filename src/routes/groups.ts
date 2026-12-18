import { Hono } from "hono";
import { z } from "zod";
import type { Context } from "hono";
import type { App } from "../types";
import type { Env } from "../env";
import { auth, mediaUrl, publicUser, requireAuth } from "../lib/auth";
import { errors, nowIso, parseJson } from "../lib/http";
import { newCode, newId } from "../lib/ids";
import { notify } from "../lib/notify";
import { enforceRateLimit } from "../lib/ratelimit";
import { areFriends, conversationMemberIds } from "../lib/social";
import { decide, nextOccurrence } from "../domain/groupReminders";
import { daysLeftInRamadan, todayInCairo } from "../lib/ramadan";
import { LEVEL_NAMES_AR, levelFor } from "../domain/points";

const groupRoutes = new Hono<App>();

async function groupView(c: Context<App>, groupId: string, userId: string) {
  const group = await c.env.DB.prepare(`SELECT * FROM groups WHERE id = ?`).bind(groupId).first<any>();
  if (!group) throw errors.notFound();
  const membership = await c.env.DB.prepare(`SELECT role FROM group_members WHERE group_id = ? AND user_id = ?`)
    .bind(groupId, userId)
    .first<{ role: string }>();
  if (!membership) throw errors.notFound();
  const count = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM group_members WHERE group_id = ?`)
    .bind(groupId)
    .first<{ n: number }>();
  const conversation = await c.env.DB.prepare(`SELECT id, last_message_at FROM conversations WHERE group_id = ?`)
    .bind(groupId)
    .first<{ id: string; last_message_at: string | null }>();
  return {
    id: group.id,
    name: group.name,
    description: group.description,
    avatar_url: mediaUrl(c, group.avatar_media_id),
    owner_id: group.owner_id,
    my_role: membership.role,
    // What the caller may actually do here, so the client does not have to guess from the role.
    my_permissions: (await groupRights(c.env, groupId, userId))?.rights ?? { ...NO_RIGHTS },
    // The group-level switches, so the settings screen can draw itself and the composer can disable
    // posting for a member who may not post.
    members_can_send: group.members_can_send !== 0,
    members_can_edit_info: group.members_can_edit_info !== 0,
    members_can_add_members: group.members_can_add_members !== 0,
    members_can_invite_by_link: group.members_can_invite_by_link !== 0,
    // When true, a valid join code files a request instead of adding the member.
    join_requests_enabled: group.join_requests_enabled === 1,
    // 0 = off, else the lifetime of a new message in seconds.
    disappearing_seconds: group.disappearing_seconds ?? 0,
    member_count: count?.n ?? 0,
    join_code: group.join_code,
    conversation_id: conversation?.id ?? null,
    last_message_at: conversation?.last_message_at ?? null,
    created_at: group.created_at,
  };
}

async function requireRole(c: Context<App>, groupId: string, roles: string[]) {
  const { user } = auth(c);
  const membership = await c.env.DB.prepare(`SELECT role FROM group_members WHERE group_id = ? AND user_id = ?`)
    .bind(groupId, user.id)
    .first<{ role: string }>();
  if (!membership) throw errors.notFound();
  if (!roles.includes(membership.role)) throw errors.forbidden("You do not have permission in this group.");
  return { user, role: membership.role };
}

/** The four things an admin can be given. The owner always has all of them. */
export const GROUP_RIGHTS = ["can_send_messages", "can_edit_info", "can_add_members", "can_invite_by_link"] as const;
export type GroupRight = (typeof GROUP_RIGHTS)[number];
export type GroupRights = Record<GroupRight, boolean>;

const ALL_RIGHTS: GroupRights = {
  can_send_messages: true,
  can_edit_info: true,
  can_add_members: true,
  can_invite_by_link: true,
};

const NO_RIGHTS: GroupRights = {
  can_send_messages: false,
  can_edit_info: false,
  can_add_members: false,
  can_invite_by_link: false,
};

/** What this person may do in this group, as it is stored right now. */
export async function groupRights(
  env: Env,
  groupId: string,
  userId: string,
): Promise<{ role: "owner" | "admin" | "member"; rights: GroupRights } | null> {
  const row = await env.DB.prepare(
    `SELECT gm.role, r.can_send_messages, r.can_edit_info, r.can_add_members, r.can_invite_by_link
       FROM group_members gm
       LEFT JOIN group_admin_rights r ON r.group_id = gm.group_id AND r.user_id = gm.user_id
      WHERE gm.group_id = ? AND gm.user_id = ?`,
  )
    .bind(groupId, userId)
    .first<any>();
  if (!row) return null;
  const role = row.role as "owner" | "admin" | "member";
  if (role === "owner") return { role, rights: { ...ALL_RIGHTS } };
  if (role !== "admin") return { role, rights: { ...NO_RIGHTS } };
  return {
    role,
    rights: {
      can_send_messages: row.can_send_messages === 1,
      can_edit_info: row.can_edit_info === 1,
      can_add_members: row.can_add_members === 1,
      can_invite_by_link: row.can_invite_by_link === 1,
    },
  };
}

/** Which group-level switch governs the same action for a plain member. */
const MEMBER_SWITCH: Record<GroupRight, keyof GroupSwitches> = {
  can_send_messages: "members_can_send",
  can_edit_info: "members_can_edit_info",
  can_add_members: "members_can_add_members",
  can_invite_by_link: "members_can_invite_by_link",
};

/** The group-level switches: what a plain member may do. */
export async function groupSwitches(env: Env, groupId: string): Promise<GroupSwitches | null> {
  const row = await env.DB.prepare(
    `SELECT members_can_send, members_can_edit_info, members_can_add_members, members_can_invite_by_link
       FROM groups WHERE id = ?`,
  )
    .bind(groupId)
    .first<any>();
  if (!row) return null;
  return {
    members_can_send: row.members_can_send !== 0,
    members_can_edit_info: row.members_can_edit_info !== 0,
    members_can_add_members: row.members_can_add_members !== 0,
    members_can_invite_by_link: row.members_can_invite_by_link !== 0,
  };
}

/**
 * One capability, checked against both layers: the group switch for a plain member, the per-admin
 * right for an admin, and neither for the owner. A stranger gets 404 rather than a hint that the
 * group exists.
 */
async function requireCapability(c: Context<App>, groupId: string, right: GroupRight) {
  const { user } = auth(c);
  const row = await c.env.DB.prepare(
    `SELECT gm.role, g.members_can_send, g.members_can_edit_info, g.members_can_add_members,
            g.members_can_invite_by_link,
            r.can_send_messages, r.can_edit_info, r.can_add_members, r.can_invite_by_link
       FROM group_members gm
       JOIN groups g ON g.id = gm.group_id
       LEFT JOIN group_admin_rights r ON r.group_id = gm.group_id AND r.user_id = gm.user_id
      WHERE gm.group_id = ? AND gm.user_id = ?`,
  )
    .bind(groupId, user.id)
    .first<any>();
  if (!row) throw errors.notFound();
  const role = row.role as "owner" | "admin" | "member";
  const adminRights: GroupRights = {
    can_send_messages: row.can_send_messages !== 0,
    can_edit_info: row.can_edit_info !== 0,
    can_add_members: row.can_add_members !== 0,
    can_invite_by_link: row.can_invite_by_link !== 0,
  };
  const switches: GroupSwitches = {
    members_can_send: row.members_can_send !== 0,
    members_can_edit_info: row.members_can_edit_info !== 0,
    members_can_add_members: row.members_can_add_members !== 0,
    members_can_invite_by_link: row.members_can_invite_by_link !== 0,
  };
  if (role === "owner") return { user, role, rights: { ...ALL_RIGHTS }, switches };
  if (role === "admin") {
    if (adminRights[right]) return { user, role, rights: adminRights, switches };
    throw errors.forbidden("This admin does not have that permission in this group.");
  }
  if (switches[MEMBER_SWITCH[right]]) return { user, role, rights: { ...NO_RIGHTS }, switches };
  throw errors.forbidden(switchRefusal(right));
}

/** The words a member sees when a group switch stops them. */
function switchRefusal(right: GroupRight): string {
  switch (right) {
    case "can_send_messages":
      return "Only admins can send messages in this group.";
    case "can_edit_info":
      return "Only admins can edit this group's info.";
    case "can_add_members":
      return "Only admins can add members to this group.";
    case "can_invite_by_link":
      return "Only admins can use this group's invite link.";
  }
}

export interface GroupSwitches {
  members_can_send: boolean;
  members_can_edit_info: boolean;
  members_can_add_members: boolean;
  members_can_invite_by_link: boolean;
}

/**
 * A line in the conversation that nobody wrote: "X joined the group", "Y approved Z".
 *
 * It is an ordinary message row with type "system", no sender, and the facts in metadata, so it
 * arrives through the same socket event and the same paging as everything else and needs no second
 * delivery path. The client renders it from metadata.kind and ignores the sender block.
 */
async function systemMessage(env: Env, conversationId: string, metadata: Record<string, unknown>): Promise<string> {
  const id = newId();
  const now = nowIso();
  const timer = await env.DB.prepare(
    `SELECT g.disappearing_seconds FROM conversations c JOIN groups g ON g.id = c.group_id WHERE c.id = ?`,
  )
    .bind(conversationId)
    .first<{ disappearing_seconds: number }>();
  const expiresAt =
    (timer?.disappearing_seconds ?? 0) > 0 ? new Date(Date.now() + (timer?.disappearing_seconds ?? 0) * 1000).toISOString() : null;
  await env.DB.prepare(
    `INSERT INTO messages (id, conversation_id, seq, sender_id, sender_deleted, type, body, metadata,
                           client_id, created_at, expires_at)
     SELECT ?1, ?2, COALESCE(MAX(seq), 0) + 1, NULL, 1, 'system', NULL, ?3, ?4, ?5, ?6
       FROM messages WHERE conversation_id = ?2`,
  )
    .bind(id, conversationId, JSON.stringify(metadata), `system:${id}`, now, expiresAt)
    .run();
  await env.DB.prepare(`UPDATE conversations SET last_message_at = ? WHERE id = ?`).bind(now, conversationId).run();
  return id;
}

/** The conversation of a group, or null. */
async function groupConversationId(env: Env, groupId: string): Promise<string | null> {
  const row = await env.DB.prepare(`SELECT id FROM conversations WHERE group_id = ?`)
    .bind(groupId)
    .first<{ id: string }>();
  return row?.id ?? null;
}

/** Adding a member touches both the group roster and its conversation in one batch. */

/**
 * Take the name the app already knows, when the account is still carrying the guest label.
 *
 * A guest account is created as "ضيف xcQ" and the app has the person's real name on the device. If
 * that name never reaches the server, the group list, the composer and every message show the guest
 * label - which is what happened. This adopts the name at the moment the person joins or creates a
 * group, and never overwrites a name somebody chose.
 */
async function adoptDisplayName(env: Env, userId: string, name?: string) {
  const chosen = name?.trim();
  if (!chosen || chosen.length === 0 || chosen.length > 60) return;
  if (/[\u0000-\u001f\u007f]/.test(chosen)) return;
  await env.DB.prepare(
    `UPDATE users SET display_name = ?, display_name_auto = 0, updated_at = ?
      WHERE id = ? AND display_name_auto = 1`,
  )
    .bind(chosen, nowIso(), userId)
    .run();
}

async function addMember(env: Env, groupId: string, userId: string, role: "owner" | "admin" | "member") {
  const conversation = await env.DB.prepare(`SELECT id FROM conversations WHERE group_id = ?`)
    .bind(groupId)
    .first<{ id: string }>();
  const now = nowIso();
  const statements = [
    env.DB.prepare(`INSERT OR IGNORE INTO group_members (group_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)`)
      .bind(groupId, userId, role, now),
  ];
  if (conversation) {
    statements.push(
      env.DB.prepare(`INSERT OR IGNORE INTO conversation_members (conversation_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)`)
        .bind(conversation.id, userId, now),
    );
  }
  await env.DB.batch(statements);
}

/** Removing a member must also drop the conversation membership, or the old history stays readable. */
async function removeMember(env: Env, groupId: string, userId: string) {
  const conversation = await env.DB.prepare(`SELECT id FROM conversations WHERE group_id = ?`)
    .bind(groupId)
    .first<{ id: string }>();
  const statements = [
    env.DB.prepare(`DELETE FROM group_members WHERE group_id = ? AND user_id = ?`).bind(groupId, userId),
  ];
  if (conversation) {
    statements.push(
      env.DB.prepare(`DELETE FROM conversation_members WHERE conversation_id = ? AND user_id = ?`)
        .bind(conversation.id, userId),
    );
  }
  await env.DB.batch(statements);
}

groupRoutes.post("/groups", requireAuth, async (c) => {
  const { user } = auth(c);
  const nameHint = c.req.query("display_name");
  await enforceRateLimit(c.env, "groups-create", user.id, 10, 86400);
  const body = await parseJson(
    c,
    z.object({
      name: z.string().min(2).max(60),
      description: z.string().max(300).optional(),
      avatar_media_id: z.string().max(40).optional(),
      // The name the app has for its own person, adopted when the account is still a guest label.
      display_name: z.string().trim().min(1).max(60).optional(),
    }),
  );
  await adoptDisplayName(c.env, user.id, body.display_name ?? nameHint);
  const groupId = newId();
  const conversationId = newId();
  const now = nowIso();
  await c.env.DB.batch([
    c.env.DB.prepare(
      // The invite link starts admins-only, as it is in WhatsApp; the owner can open it up in the
      // group's settings. Written explicitly so a database built from an older schema cannot hand a
      // new group a different default.
      `INSERT INTO groups (id, name, description, avatar_media_id, owner_id, join_code, created_at, updated_at,
                           members_can_invite_by_link)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    ).bind(groupId, body.name, body.description ?? null, body.avatar_media_id ?? null, user.id, newCode(6), now, now),
    c.env.DB.prepare(`INSERT INTO group_members (group_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)`)
      .bind(groupId, user.id, now),
    c.env.DB.prepare(`INSERT INTO conversations (id, type, group_id, created_at) VALUES (?, 'group', ?, ?)`)
      .bind(conversationId, groupId, now),
    c.env.DB.prepare(`INSERT INTO conversation_members (conversation_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)`)
      .bind(conversationId, user.id, now),
  ]);
  return c.json(await groupView(c, groupId, user.id), 201);
});

groupRoutes.get("/groups", requireAuth, async (c) => {
  const { user } = auth(c);
  const rows = await c.env.DB.prepare(
    `SELECT g.id FROM groups g JOIN group_members gm ON gm.group_id = g.id WHERE gm.user_id = ? ORDER BY g.created_at DESC LIMIT 100`,
  )
    .bind(user.id)
    .all<{ id: string }>();
  const items = [];
  for (const row of rows.results) items.push(await groupView(c, row.id, user.id));
  return c.json({ items, next_cursor: null });
});

/**
 * The invites this person has not answered yet.
 *
 * Without this an invite exists only as a notification, and a client with no notification centre
 * has nowhere to read it: the recipient cannot accept what it cannot list. Registered before
 * `/groups/:id`, or the router would read "invites" as a group id.
 */
groupRoutes.get("/groups/invites", requireAuth, async (c) => {
  const { user } = auth(c);
  const rows = await c.env.DB.prepare(
    `SELECT gi.id, gi.created_at, g.id AS group_id, g.name, g.avatar_media_id,
            u.id AS inviter_id, u.display_name AS inviter_name, u.avatar_media_id AS inviter_avatar_media_id,
            (SELECT COUNT(*) FROM group_members m WHERE m.group_id = g.id) AS member_count
       FROM group_invites gi
       JOIN groups g ON g.id = gi.group_id
       JOIN users u ON u.id = gi.inviter_id
      WHERE gi.invitee_id = ? AND gi.status = 'pending'
      ORDER BY gi.created_at DESC`,
  )
    .bind(user.id)
    .all<any>();
  return c.json({
    items: rows.results.map((row: any) => ({
      id: row.id,
      group: {
        id: row.group_id,
        name: row.name,
        avatar_url: mediaUrl(c, row.avatar_media_id),
        member_count: row.member_count,
      },
      inviter: {
        id: row.inviter_id,
        display_name: row.inviter_name,
        avatar_url: mediaUrl(c, row.inviter_avatar_media_id),
      },
      created_at: row.created_at,
    })),
    next_cursor: null,
  });
});

groupRoutes.get("/groups/:id", requireAuth, async (c) => {
  const { user } = auth(c);
  return c.json(await groupView(c, c.req.param("id"), user.id));
});

groupRoutes.patch("/groups/:id", requireAuth, async (c) => {
  const groupId = c.req.param("id");
  const { role } = await requireCapability(c, groupId, "can_edit_info");
  const body = await parseJson(
    c,
    z.object({
      name: z.string().min(2).max(60).optional(),
      description: z.string().max(300).optional(),
      avatar_media_id: z.string().max(40).optional(),
      join_code_rotate: z.boolean().optional(),
      members_can_send: z.boolean().optional(),
      members_can_edit_info: z.boolean().optional(),
      members_can_add_members: z.boolean().optional(),
      members_can_invite_by_link: z.boolean().optional(),
      join_requests_enabled: z.boolean().optional(),
      // Off, 24 hours, 7 days or 90 days. Anything else is refused rather than silently rounded.
      disappearing_seconds: z.union([z.literal(0), z.literal(86400), z.literal(604800), z.literal(7776000)]).optional(),
    }),
  );
  // A member who may edit the group's info may change its name, description and picture. The policy
  // switches are not theirs to flip: that would let them grant themselves the very power in question.
  const policy =
    body.members_can_send !== undefined ||
    body.members_can_edit_info !== undefined ||
    body.members_can_add_members !== undefined ||
    body.members_can_invite_by_link !== undefined ||
    body.join_requests_enabled !== undefined ||
    body.disappearing_seconds !== undefined;
  if (policy && role === "member") {
    throw errors.forbidden("Only the owner or an admin can change this group's permissions.");
  }
  const bit = (value: boolean | undefined) => (value === undefined ? null : value ? 1 : 0);
  const newJoinCode = body.join_code_rotate ? newCode(6) : null;
  await c.env.DB.prepare(
    `UPDATE groups SET name = COALESCE(?, name), description = COALESCE(?, description),
            avatar_media_id = COALESCE(?, avatar_media_id), join_code = COALESCE(?, join_code),
            members_can_send = COALESCE(?, members_can_send),
            members_can_edit_info = COALESCE(?, members_can_edit_info),
            members_can_add_members = COALESCE(?, members_can_add_members),
            members_can_invite_by_link = COALESCE(?, members_can_invite_by_link),
            join_requests_enabled = COALESCE(?, join_requests_enabled),
            disappearing_seconds = COALESCE(?, disappearing_seconds),
            updated_at = ?
      WHERE id = ?`,
  )
    .bind(
      body.name ?? null,
      body.description ?? null,
      body.avatar_media_id ?? null,
      newJoinCode,
      bit(body.members_can_send),
      bit(body.members_can_edit_info),
      bit(body.members_can_add_members),
      bit(body.members_can_invite_by_link),
      bit(body.join_requests_enabled),
      body.disappearing_seconds ?? null,
      nowIso(),
      groupId,
    )
    .run();
  const { user } = auth(c);
  const conversation = await c.env.DB.prepare(`SELECT id FROM conversations WHERE group_id = ?`).bind(groupId).first<{ id: string }>();
  if (conversation) {
    notify(c, c.env, await conversationMemberIds(c.env, conversation.id), "group.update", {
      group_id: groupId,
      kind: "renamed",
    });
  }
  return c.json(await groupView(c, groupId, user.id));
});

groupRoutes.post("/groups/join", requireAuth, async (c) => {
  const { user } = auth(c);
  await enforceRateLimit(c.env, "groups-join", user.id, 20, 3600);
  const body = await parseJson(
    c,
    z.object({
      join_code: z.string().min(4).max(12),
      // The name the app has for this person, so joining a family does not leave them as "ضيف".
      display_name: z.string().trim().min(1).max(60).optional(),
    }),
  );
  await adoptDisplayName(c.env, user.id, body.display_name);
  const group = await c.env.DB.prepare(`SELECT * FROM groups WHERE join_code = ?`)
    .bind(body.join_code.trim().toUpperCase())
    .first<any>();
  if (!group) throw errors.notFound("No group with that code.");
  const already = await c.env.DB.prepare(`SELECT 1 AS ok FROM group_members WHERE group_id = ? AND user_id = ?`)
    .bind(group.id, user.id)
    .first();
  if (already) throw errors.conflict("Already a member.");

  // Join requests: with the flag on, a valid code asks to be let in instead of letting you in.
  if (group.join_requests_enabled === 1) {
    const existing = await c.env.DB.prepare(
      `SELECT id FROM group_join_requests WHERE group_id = ? AND user_id = ? AND status = 'pending'`,
    )
      .bind(group.id, user.id)
      .first<{ id: string }>();
    if (existing) {
      return c.json(
        { status: "pending", request_id: existing.id, group: { id: group.id, name: group.name } },
        200,
      );
    }
    const requestId = newId();
    const now = nowIso();
    await c.env.DB.prepare(
      `INSERT INTO group_join_requests (id, group_id, user_id, status, created_at) VALUES (?, ?, ?, 'pending', ?)`,
    )
      .bind(requestId, group.id, user.id, now)
      .run();
    // The people who can let them in are told, once, in the app.
    const conversation = await groupConversationId(c.env, group.id);
    if (conversation) {
      notify(c, c.env, await conversationMemberIds(c.env, conversation), "group.join_request", {
        group_id: group.id,
        request_id: requestId,
        user: await publicUser(c, c.env, user.id),
      });
    }
    return c.json(
      {
        status: "pending",
        request_id: requestId,
        group: { id: group.id, name: group.name },
        created_at: now,
      },
      201,
    );
  }

  await addMember(c.env, group.id, user.id, "member");
  const conversation = await c.env.DB.prepare(`SELECT id FROM conversations WHERE group_id = ?`).bind(group.id).first<{ id: string }>();
  if (conversation) {
    notify(c, c.env, await conversationMemberIds(c.env, conversation.id), "group.update", {
      group_id: group.id,
      kind: "member_joined",
      user: await publicUser(c, c.env, user.id),
    });
  }
  return c.json(await groupView(c, group.id, user.id));
});

groupRoutes.post("/groups/:id/invites", requireAuth, async (c) => {
  const groupId = c.req.param("id");
  // Both layers apply: an admin needs the right, a member needs the group switch, the owner needs
  // neither.
  const { user } = await requireCapability(c, groupId, "can_add_members");
  const body = await parseJson(c, z.object({ user_ids: z.array(z.string().max(40)).min(1).max(50) }));
  // Validate every target before creating any invite, so a request either invites
  // everyone it named or refuses with a reason. Silently skipping a target and
  // answering 201 is a lie a client cannot see.
  const memberRows = await c.env.DB.prepare(`SELECT user_id FROM group_members WHERE group_id = ?`)
    .bind(groupId)
    .all<{ user_id: string }>();
  const members = new Set((memberRows.results ?? []).map((r) => r.user_id));
  for (const inviteeId of body.user_ids) {
    if (members.has(inviteeId)) throw errors.conflict("That person is already in the group.");
    if (!(await areFriends(c.env, user.id, inviteeId))) {
      throw errors.forbidden("You can only invite accepted friends.");
    }
    const pending = await c.env.DB.prepare(
      `SELECT id FROM group_invites WHERE group_id = ? AND invitee_id = ? AND status = 'pending'`,
    )
      .bind(groupId, inviteeId)
      .first();
    if (pending) throw errors.conflict("That person already has a pending invite.");
  }
  const created: string[] = [];
  for (const inviteeId of body.user_ids) {
    const id = newId();
    const res = await c.env.DB.prepare(
      `INSERT OR IGNORE INTO group_invites (id, group_id, inviter_id, invitee_id, created_at) VALUES (?, ?, ?, ?, ?)`,
    )
      .bind(id, groupId, user.id, inviteeId, nowIso())
      .run();
    if ((res.meta?.changes ?? 0) > 0) {
      created.push(id);
      notify(c, c.env, [inviteeId], "group.invite", {
        invite_id: id,
        group: await groupView(c, groupId, user.id),
        from: await publicUser(c, c.env, user.id),
      });
    }
  }
  return c.json({ created }, 201);
});

groupRoutes.post("/groups/invites/:inviteId/accept", requireAuth, async (c) => {
  const { user } = auth(c);
  const invite = await c.env.DB.prepare(`SELECT * FROM group_invites WHERE id = ?`)
    .bind(c.req.param("inviteId"))
    .first<any>();
  if (!invite || invite.invitee_id !== user.id) throw errors.notFound();
  if (invite.status !== "pending") throw errors.conflict("Invite already handled.");
  await c.env.DB.prepare(`UPDATE group_invites SET status = 'accepted' WHERE id = ?`).bind(invite.id).run();
  await addMember(c.env, invite.group_id, user.id, "member");
  return c.json(await groupView(c, invite.group_id, user.id));
});

/** The requests waiting for an answer. Whoever may add members may see them. */
groupRoutes.get("/groups/:id/join-requests", requireAuth, async (c) => {
  const groupId = c.req.param("id");
  await requireCapability(c, groupId, "can_add_members");
  const rows = await c.env.DB.prepare(
    `SELECT r.id, r.user_id, r.created_at, u.display_name, u.avatar_media_id
       FROM group_join_requests r
       JOIN users u ON u.id = r.user_id
      WHERE r.group_id = ? AND r.status = 'pending'
      ORDER BY r.created_at ASC LIMIT 200`,
  )
    .bind(groupId)
    .all<any>();
  return c.json({
    items: (rows.results ?? []).map((row: any) => ({
      id: row.id,
      user: { user_id: row.user_id, display_name: row.display_name, avatar_url: mediaUrl(c, row.avatar_media_id) },
      created_at: row.created_at,
    })),
    next_cursor: null,
  });
});

/** Let one person in. The roster, the conversation and the system line move together. */
groupRoutes.post("/groups/:id/join-requests/:requestId/approve", requireAuth, async (c) => {
  const groupId = c.req.param("id");
  const { user } = await requireCapability(c, groupId, "can_add_members");
  const requestId = c.req.param("requestId");
  const request = await c.env.DB.prepare(
    `SELECT id, user_id, status FROM group_join_requests WHERE id = ? AND group_id = ?`,
  )
    .bind(requestId, groupId)
    .first<{ id: string; user_id: string; status: string }>();
  if (!request) throw errors.notFound();
  if (request.status !== "pending") throw errors.conflict("That request has already been answered.");

  const now = nowIso();
  await addMember(c.env, groupId, request.user_id, "member");
  await c.env.DB.prepare(
    `UPDATE group_join_requests SET status = 'approved', decided_at = ?, decided_by = ? WHERE id = ?`,
  )
    .bind(now, user.id, requestId)
    .run();

  const conversation = await groupConversationId(c.env, groupId);
  const joined = await publicUser(c, c.env, request.user_id);
  const approver = await publicUser(c, c.env, user.id);
  let messageId: string | null = null;
  if (conversation) {
    messageId = await systemMessage(c.env, conversation, {
      kind: "member_joined",
      via: "join_request",
      user: joined,
      approved_by: approver,
    });
    notify(c, c.env, await conversationMemberIds(c.env, conversation), "group.update", {
      group_id: groupId,
      kind: "member_joined",
      user: joined,
    });
  }
  return c.json({
    request_id: requestId,
    status: "approved",
    user: joined,
    approved_by: approver,
    system_message_id: messageId,
    member_count: (await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM group_members WHERE group_id = ?`).bind(groupId).first<{ n: number }>())?.n ?? 0,
  });
});

/** Turn one person away. Nothing is written to the conversation. */
groupRoutes.post("/groups/:id/join-requests/:requestId/reject", requireAuth, async (c) => {
  const groupId = c.req.param("id");
  const { user } = await requireCapability(c, groupId, "can_add_members");
  const requestId = c.req.param("requestId");
  const request = await c.env.DB.prepare(
    `SELECT id, user_id, status FROM group_join_requests WHERE id = ? AND group_id = ?`,
  )
    .bind(requestId, groupId)
    .first<{ id: string; user_id: string; status: string }>();
  if (!request) throw errors.notFound();
  if (request.status !== "pending") throw errors.conflict("That request has already been answered.");
  await c.env.DB.prepare(
    `UPDATE group_join_requests SET status = 'rejected', decided_at = ?, decided_by = ? WHERE id = ?`,
  )
    .bind(nowIso(), user.id, requestId)
    .run();
  return c.json({ request_id: requestId, status: "rejected", user: await publicUser(c, c.env, request.user_id) });
});

/**
 * Rotate the group's join code: the old code dies in the same UPDATE that writes the new one, so
 * there is never a moment when both open the door. Owner or admin only, because the code is how
 * people get in; a plain member and a stranger both get 404, which is the same answer this API
 * gives for any group you are not in.
 *
 * This is the route the invite screen calls. PATCH /groups/{id} with {"join_code_rotate": true}
 * still works and does the same thing in the same transaction as a rename.
 */
groupRoutes.post("/groups/:id/invites/reset", requireAuth, async (c) => {
  const groupId = c.req.param("id");
  await requireCapability(c, groupId, "can_invite_by_link");
  const joinCode = newCode(6);
  const now = nowIso();
  const result = await c.env.DB.prepare(`UPDATE groups SET join_code = ?, updated_at = ? WHERE id = ?`)
    .bind(joinCode, now, groupId)
    .run();
  if ((result.meta?.changes ?? 0) === 0) throw errors.notFound();
  return c.json({ group_id: groupId, join_code: joinCode, rotated_at: now });
});

groupRoutes.get("/groups/:id/members", requireAuth, async (c) => {
  const { user } = auth(c);
  const groupId = c.req.param("id");
  const mine = await c.env.DB.prepare(`SELECT 1 AS ok FROM group_members WHERE group_id = ? AND user_id = ?`)
    .bind(groupId, user.id)
    .first();
  if (!mine) throw errors.notFound();
  const rows = await c.env.DB.prepare(
    `SELECT gm.user_id, gm.role, gm.joined_at, u.display_name, u.display_name_auto, u.avatar_media_id,
            COALESCE(pa.balance, 0) AS points,
            r.can_send_messages, r.can_edit_info, r.can_add_members, r.can_invite_by_link
       FROM group_members gm
       JOIN users u ON u.id = gm.user_id
       LEFT JOIN point_accounts pa ON pa.user_id = gm.user_id
       LEFT JOIN group_admin_rights r ON r.group_id = gm.group_id AND r.user_id = gm.user_id
      WHERE gm.group_id = ? ORDER BY gm.joined_at ASC LIMIT 200`,
  )
    .bind(groupId)
    .all<any>();
  return c.json({
    items: rows.results.map((r: any) => ({
      user_id: r.user_id,
      display_name: r.display_name,
      // True while the name is the guest label the server generated. The app draws its own Arabic
      // fallback for those instead of showing a name nobody chose.
      display_name_is_default: r.display_name_auto === 1,
      avatar_url: mediaUrl(c, r.avatar_media_id),
      role: r.role,
      // Only admins carry rights; the owner has all of them implicitly and a member has none.
      permissions:
        r.role === "admin"
          ? {
              can_send_messages: r.can_send_messages !== 0,
              can_edit_info: r.can_edit_info !== 0,
              can_add_members: r.can_add_members !== 0,
              can_invite_by_link: r.can_invite_by_link !== 0,
            }
          : null,
      joined_at: r.joined_at,
      // A member list is where people compare themselves; the level comes from the same balance the
      // rest of the app shows, computed here so no screen keeps its own copy of the thresholds.
      points: r.points,
      level: levelFor(r.points ?? 0),
      level_name_ar: LEVEL_NAMES_AR[levelFor(r.points ?? 0) - 1] ?? LEVEL_NAMES_AR[0],
    })),
    // The count rides along with the list, counted from the same rows the list is built from, so a
    // screen cannot show a list of three people and a header that says zero.
    member_count: rows.results.length,
    next_cursor: null,
  });
});

groupRoutes.patch("/groups/:id/members/:userId", requireAuth, async (c) => {
  const groupId = c.req.param("id");
  const { user } = await requireRole(c, groupId, ["owner"]);
  const targetId = c.req.param("userId");
  const body = await parseJson(
    c,
    z.object({
      role: z.enum(["admin", "member"]),
      // Only read when promoting. Every right omitted keeps the value it had, and a first promotion
      // with no permissions at all grants all four, which is what an admin could do before rights
      // existed. An explicit false takes the right away.
      permissions: z
        .object({
          can_send_messages: z.boolean().optional(),
          can_edit_info: z.boolean().optional(),
          can_add_members: z.boolean().optional(),
          can_invite_by_link: z.boolean().optional(),
        })
        .optional(),
    }),
  );
  if (targetId === user.id) throw errors.validation({ role: "You cannot change your own role." });
  const current = await c.env.DB.prepare(`SELECT role FROM group_members WHERE group_id = ? AND user_id = ?`)
    .bind(groupId, targetId)
    .first<{ role: string }>();
  if (!current) throw errors.notFound();

  const now = nowIso();
  const statements = [
    c.env.DB.prepare(`UPDATE group_members SET role = ? WHERE group_id = ? AND user_id = ?`).bind(
      body.role,
      groupId,
      targetId,
    ),
  ];
  if (body.role === "admin") {
    const existing = await c.env.DB.prepare(
      `SELECT can_send_messages, can_edit_info, can_add_members, can_invite_by_link
         FROM group_admin_rights WHERE group_id = ? AND user_id = ?`,
    )
      .bind(groupId, targetId)
      .first<any>();
    const wanted = body.permissions ?? {};
    const value = (key: GroupRight): number => {
      if (typeof wanted[key] === "boolean") return wanted[key] ? 1 : 0;
      if (existing) return existing[key] === 1 ? 1 : 0;
      return 1;
    };
    statements.push(
      c.env.DB.prepare(
        `INSERT INTO group_admin_rights
           (group_id, user_id, can_send_messages, can_edit_info, can_add_members, can_invite_by_link, granted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(group_id, user_id) DO UPDATE SET
           can_send_messages = excluded.can_send_messages, can_edit_info = excluded.can_edit_info,
           can_add_members = excluded.can_add_members, can_invite_by_link = excluded.can_invite_by_link`,
      ).bind(groupId, targetId, value("can_send_messages"), value("can_edit_info"), value("can_add_members"), value("can_invite_by_link"), now),
    );
  } else {
    // Demoting takes the rights with it. A row left behind would be a set of powers waiting for the
    // next promotion to come back unnoticed.
    statements.push(
      c.env.DB.prepare(`DELETE FROM group_admin_rights WHERE group_id = ? AND user_id = ?`).bind(groupId, targetId),
    );
  }
  await c.env.DB.batch(statements);
  const found = await groupRights(c.env, groupId, targetId);
  return c.json({ user_id: targetId, role: body.role, permissions: body.role === "admin" ? found?.rights ?? null : null });
});

groupRoutes.delete("/groups/:id/members/:userId", requireAuth, async (c) => {
  const groupId = c.req.param("id");
  const targetId = c.req.param("userId");
  // `me` is the caller leaving, which every member may do; anything else is one person removing
  // another, which needs the rights. Read before the role check, or leaving would look like a
  // removal and be refused to a plain member.
  if (targetId === "me") {
    return leaveGroup(c, groupId, c.req.query("transfer_to") ?? (await readOptionalJson(c))?.transfer_to);
  }
  const { user, role } = await requireRole(c, groupId, ["owner", "admin"]);
  if (targetId === user.id) throw errors.validation({ userId: "Use leave instead." });
  const target = await c.env.DB.prepare(`SELECT role FROM group_members WHERE group_id = ? AND user_id = ?`)
    .bind(groupId, targetId)
    .first<{ role: string }>();
  if (!target) throw errors.notFound();
  if (target.role === "owner") throw errors.forbidden("The owner cannot be removed.");
  if (target.role === "admin" && role !== "owner") throw errors.forbidden("Only the owner can remove an admin.");
  // Roster and conversation membership go together: the removed member loses history immediately.
  await removeMember(c.env, groupId, targetId);
  const conversation = await c.env.DB.prepare(`SELECT id FROM conversations WHERE group_id = ?`).bind(groupId).first<{ id: string }>();
  if (conversation) {
    notify(c, c.env, await conversationMemberIds(c.env, conversation.id), "group.update", {
      group_id: groupId,
      kind: "member_left",
      user_id: targetId,
    });
  }
  return c.body(null, 204);
});

groupRoutes.post("/groups/:id/leave", requireAuth, async (c) => {
  return leaveGroup(c, c.req.param("id"), c.req.query("transfer_to") ?? (await readOptionalJson(c))?.transfer_to);
});

/**
 * Leaving a group, for anyone in it.
 *
 * A member walks out. The owner cannot: the group would be left owned by somebody who is not in it,
 * so the owner either hands it to a member they name, or - when they are the only one left - leaves
 * and the group goes with them. Both answers say what happened, because "left" and "deleted the
 * group" are not the same thing to a screen.
 */
async function leaveGroup(c: Context<App>, groupId: string, transferTo?: string) {
  const { user, role } = await requireRole(c, groupId, ["owner", "admin", "member"]);
  const others = await c.env.DB.prepare(
    `SELECT user_id FROM group_members WHERE group_id = ? AND user_id != ? ORDER BY joined_at ASC`,
  )
    .bind(groupId, user.id)
    .all<{ user_id: string }>();

  if (role === "owner") {
    // The last person in a group is the group: leaving it deletes it, and nothing is left owned by
    // somebody who is not in it.
    if (others.results.length === 0) {
      await c.env.DB.prepare(`DELETE FROM groups WHERE id = ?`).bind(groupId).run();
      return c.json({ left: true, group_deleted: true });
    }
    // Otherwise the group needs an owner before this one walks out. The app picks who; a silent
    // hand-over to whoever happened to join first would make somebody an owner without asking.
    if (!transferTo) {
      throw errors.conflict("Choose who becomes the owner, or delete the group.", {
        code: "owner_must_transfer",
        candidates: others.results.map((r) => r.user_id),
      });
    }
    if (!others.results.some((r) => r.user_id === transferTo)) {
      throw errors.validation({ transfer_to: "That person is not in this group." });
    }
    const now = nowIso();
    await c.env.DB.batch([
      c.env.DB.prepare(`UPDATE groups SET owner_id = ?, updated_at = ? WHERE id = ?`).bind(transferTo, now, groupId),
      c.env.DB.prepare(`UPDATE group_members SET role = 'owner' WHERE group_id = ? AND user_id = ?`).bind(groupId, transferTo),
    ]);
    await removeMember(c.env, groupId, user.id);
    const conversation = await c.env.DB.prepare(`SELECT id FROM conversations WHERE group_id = ?`)
      .bind(groupId)
      .first<{ id: string }>();
    if (conversation) {
      notify(c, c.env, await conversationMemberIds(c.env, conversation.id), "group.update", {
        group_id: groupId,
        kind: "ownership_transferred",
        from_user_id: user.id,
        to_user_id: transferTo,
      });
    }
    return c.json({ left: true, group_deleted: false, owner_id: transferTo });
  }

  await removeMember(c.env, groupId, user.id);
  const conversation = await c.env.DB.prepare(`SELECT id FROM conversations WHERE group_id = ?`)
    .bind(groupId)
    .first<{ id: string }>();
  if (conversation) {
    notify(c, c.env, await conversationMemberIds(c.env, conversation.id), "group.update", {
      group_id: groupId,
      kind: "member_left",
      user_id: user.id,
    });
  }
  return c.json({ left: true, group_deleted: false });
}

/** A body that may be absent. Reading it must not throw, because most calls send none. */
async function readOptionalJson(c: Context<App>): Promise<any | null> {
  try {
    const text = await c.req.text();
    if (!text.trim()) return null;
    return JSON.parse(text);
  } catch {
    return null;
  }
}

groupRoutes.delete("/groups/:id", requireAuth, async (c) => {
  const groupId = c.req.param("id");
  await requireRole(c, groupId, ["owner"]);
  await c.env.DB.prepare(`DELETE FROM groups WHERE id = ?`).bind(groupId).run();
  return c.body(null, 204);
});

/**
 * Deliver the group reminders that are due.
 *
 * Runs on the ten-minute cron. One query finds what is due, one query fetches every affected group's
 * members, one batched statement writes a notifications row per member, and the reminder is moved
 * forward in the same pass. The type is `group_reminders`, which is the app's own key, so no
 * translation table is needed on either side.
 *
 * A reminder that was due more than an hour ago is marked, not delivered: yesterday's "iftar in ten
 * minutes" arriving today is worse than not arriving at all.
 */
export async function fireDueGroupReminders(env: Env, now = new Date()): Promise<{ fired: number; stale: number; skipped: number }> {
  const due = await env.DB.prepare(
    `SELECT id, group_id, text, scheduled_at, repeat_rule, last_fired_at
       FROM group_reminders WHERE scheduled_at <= ? ORDER BY scheduled_at ASC LIMIT 200`,
  )
    .bind(now.toISOString())
    .all<any>();
  let fired = 0;
  let stale = 0;
  let skipped = 0;
  const toFire: any[] = [];
  const toMark: string[] = [];
  for (const reminder of due.results ?? []) {
    const decision = decide(reminder, now);
    if (decision === "fire") toFire.push(reminder);
    else if (decision === "stale") toMark.push(reminder.id);
    else skipped += 1;
  }
  if (toMark.length > 0) {
    await env.DB.batch(
      toMark.map((id) =>
        env.DB.prepare(`UPDATE group_reminders SET last_fired_at = ? WHERE id = ?`).bind(now.toISOString(), id),
      ),
    );
    stale = toMark.length;
  }
  if (toFire.length === 0) return { fired: 0, stale, skipped };

  // Every member of every affected group, in one query.
  const groupIds = [...new Set(toFire.map((r) => r.group_id))];
  const placeholders = groupIds.map(() => "?").join(",");
  const members = await env.DB.prepare(
    `SELECT gm.group_id, gm.user_id, g.name AS group_name FROM group_members gm
       JOIN groups g ON g.id = gm.group_id
      WHERE gm.group_id IN (${placeholders})`,
  )
    .bind(...groupIds)
    .all<any>();
  const byGroup = new Map<string, any[]>();
  for (const row of members.results ?? []) {
    const list = byGroup.get(row.group_id) ?? [];
    list.push(row);
    byGroup.set(row.group_id, list);
  }

  const nowIsoValue = now.toISOString();
  const statements = [];
  const announced: { userIds: string[]; data: unknown }[] = [];
  for (const reminder of toFire) {
    const people = byGroup.get(reminder.group_id) ?? [];
    const groupName = people[0]?.group_name ?? "";
    for (const person of people) {
      statements.push(
        env.DB.prepare(
          `INSERT INTO notifications (id, user_id, type, title_ar, body_ar, data, created_at) VALUES (?, ?, 'group_reminders', ?, ?, ?, ?)`,
        ).bind(
          newId(),
          person.user_id,
          groupName,
          reminder.text,
          JSON.stringify({ group_id: reminder.group_id, reminder_id: reminder.id, scheduled_at: reminder.scheduled_at }),
          nowIsoValue,
        ),
      );
    }
    const next = nextOccurrence(reminder, now);
    statements.push(
      next
        ? env.DB.prepare(`UPDATE group_reminders SET scheduled_at = ?, last_fired_at = ? WHERE id = ?`).bind(next, nowIsoValue, reminder.id)
        : env.DB.prepare(`UPDATE group_reminders SET last_fired_at = ? WHERE id = ?`).bind(nowIsoValue, reminder.id),
    );
    announced.push({ userIds: people.map((p) => p.user_id), data: { group_id: reminder.group_id, reminder_id: reminder.id, text: reminder.text } });
    fired += 1;
  }
  if (statements.length > 0) await env.DB.batch(statements);
  return { fired, stale, skipped };
}

groupRoutes.post("/groups/:id/reminders", requireAuth, async (c) => {
  const groupId = c.req.param("id");
  const { user } = await requireRole(c, groupId, ["owner", "admin"]);
  const body = await parseJson(
    c,
    z.object({
      text: z.string().min(1).max(300),
      scheduled_at: z.string().min(10).max(40),
      repeat: z.enum(["none", "daily"]).optional(),
    }),
  );
  const id = newId();
  await c.env.DB.prepare(
    `INSERT INTO group_reminders (id, group_id, created_by, text, scheduled_at, repeat_rule, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, groupId, user.id, body.text, body.scheduled_at, body.repeat ?? "none", nowIso())
    .run();
  return c.json({ id, text: body.text, scheduled_at: body.scheduled_at, repeat: body.repeat ?? "none" }, 201);
});

groupRoutes.get("/groups/:id/leaderboard", requireAuth, async (c) => {
  const groupId = c.req.param("id");
  const { user } = await requireRole(c, groupId, ["owner", "admin", "member"]);
  const rows = await c.env.DB.prepare(
    `SELECT gm.user_id, u.display_name, u.avatar_media_id, COALESCE(pa.balance, 0) AS points
       FROM group_members gm JOIN users u ON u.id = gm.user_id
       LEFT JOIN point_accounts pa ON pa.user_id = gm.user_id
      WHERE gm.group_id = ? ORDER BY points DESC LIMIT 100`,
  )
    .bind(groupId)
    .all<any>();
  return c.json({
    items: rows.results.map((r: any) => ({
      user_id: r.user_id,
      display_name: r.display_name,
      avatar_url: mediaUrl(c, r.avatar_media_id),
      points: r.points,
    })),
    next_cursor: null,
  });
});

groupRoutes.post("/groups/:id/challenges", requireAuth, async (c) => {
  const groupId = c.req.param("id");
  const { user } = await requireRole(c, groupId, ["owner", "admin"]);
  const body = await parseJson(
    c,
    z.object({
      title: z.string().min(2).max(80),
      description: z.string().max(300).optional(),
      target_type: z.enum(["quran_pages", "fajr_days", "deeds", "adhkar"]),
      target_value: z.number().int().min(1).max(100000),
      starts_at: z.string().min(10).max(40),
      ends_at: z.string().min(10).max(40),
    }),
  );
  const id = newId();
  await c.env.DB.prepare(
    `INSERT INTO challenges (id, group_id, created_by, title, description, target_type, target_value, starts_at, ends_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, groupId, user.id, body.title, body.description ?? null, body.target_type, body.target_value, body.starts_at, body.ends_at, nowIso())
    .run();
  const conversation = await c.env.DB.prepare(`SELECT id FROM conversations WHERE group_id = ?`).bind(groupId).first<{ id: string }>();
  if (conversation) {
    notify(c, c.env, await conversationMemberIds(c.env, conversation.id), "group.update", {
      group_id: groupId,
      kind: "challenge_created",
      challenge_id: id,
    });
  }
  return c.json({ id, ...body }, 201);
});

/**
 * Every challenge this group has, newest first, for any member.
 *
 * Creating a challenge notified the group, but only the creator's phone could ever read it back:
 * `GET /challenges/{id}` needs the id, and nothing listed the ids. This is that list.
 */
groupRoutes.get("/groups/:id/challenges", requireAuth, async (c) => {
  const groupId = c.req.param("id");
  const { user } = await requireRole(c, groupId, ["owner", "admin", "member"]);
  const rows = await c.env.DB.prepare(
    `SELECT c.*,
            (SELECT COUNT(*) FROM challenge_participants p WHERE p.challenge_id = c.id) AS participant_count,
            EXISTS (
              SELECT 1 FROM challenge_participants mine
               WHERE mine.challenge_id = c.id AND mine.user_id = ?
            ) AS joined
       FROM challenges c
      WHERE c.group_id = ?
      ORDER BY c.created_at DESC`,
  )
    .bind(user.id, groupId)
    .all<any>();
  return c.json({
    items: rows.results.map((row: any) => ({
      id: row.id,
      group_id: row.group_id,
      created_by: row.created_by,
      title: row.title,
      description: row.description,
      target_type: row.target_type,
      target_value: row.target_value,
      starts_at: row.starts_at,
      ends_at: row.ends_at,
      created_at: row.created_at,
      participant_count: row.participant_count,
      joined: !!row.joined,
    })),
    next_cursor: null,
  });
});

groupRoutes.post("/challenges/:challengeId/join", requireAuth, async (c) => {
  const { user } = auth(c);
  const challenge = await c.env.DB.prepare(`SELECT * FROM challenges WHERE id = ?`)
    .bind(c.req.param("challengeId"))
    .first<any>();
  if (!challenge) throw errors.notFound();
  const membership = await c.env.DB.prepare(`SELECT 1 AS ok FROM group_members WHERE group_id = ? AND user_id = ?`)
    .bind(challenge.group_id, user.id)
    .first();
  if (!membership) throw errors.notFound();
  await c.env.DB.prepare(`INSERT OR IGNORE INTO challenge_participants (challenge_id, user_id, joined_at) VALUES (?, ?, ?)`)
    .bind(challenge.id, user.id, nowIso())
    .run();
  return c.body(null, 201);
});

groupRoutes.get("/challenges/:challengeId", requireAuth, async (c) => {
  const { user } = auth(c);
  const challenge = await c.env.DB.prepare(`SELECT * FROM challenges WHERE id = ?`)
    .bind(c.req.param("challengeId"))
    .first<any>();
  if (!challenge) throw errors.notFound();
  const membership = await c.env.DB.prepare(`SELECT 1 AS ok FROM group_members WHERE group_id = ? AND user_id = ?`)
    .bind(challenge.group_id, user.id)
    .first();
  if (!membership) throw errors.notFound();
  const rows = await c.env.DB.prepare(
    `SELECT cp.user_id, cp.progress, u.display_name, u.avatar_media_id
       FROM challenge_participants cp JOIN users u ON u.id = cp.user_id
      WHERE cp.challenge_id = ? ORDER BY cp.progress DESC`,
  )
    .bind(challenge.id)
    .all<any>();
  return c.json({
    ...challenge,
    participants: rows.results.map((r: any) => ({
      user_id: r.user_id,
      display_name: r.display_name,
      avatar_url: mediaUrl(c, r.avatar_media_id),
      progress: r.progress,
    })),
  });
});

groupRoutes.post("/groups/:id/khatma", requireAuth, async (c) => {
  const groupId = c.req.param("id");
  const { user } = await requireRole(c, groupId, ["owner", "admin"]);
  const members = await c.env.DB.prepare(`SELECT user_id FROM group_members WHERE group_id = ? ORDER BY joined_at ASC`)
    .bind(groupId)
    .all<{ user_id: string }>();
  if (members.results.length === 0) throw errors.validation({ group: "No members." });
  const khatmaId = newId();
  const total = 604;
  const per = Math.ceil(total / members.results.length);
  const now = nowIso();
  const statements = [
    c.env.DB.prepare(`INSERT INTO group_khatmas (id, group_id, total_pages, created_by, created_at) VALUES (?, ?, ?, ?, ?)`)
      .bind(khatmaId, groupId, total, user.id, now),
  ];
  members.results.forEach((m, index) => {
    const from = index * per + 1;
    const to = Math.min(total, (index + 1) * per);
    if (from > total) return;
    statements.push(
      c.env.DB.prepare(
        `INSERT INTO group_khatma_assignments (khatma_id, user_id, from_page, to_page, updated_at) VALUES (?, ?, ?, ?, ?)`,
      ).bind(khatmaId, m.user_id, from, to, now),
    );
  });
  await c.env.DB.batch(statements);
  const conversation = await c.env.DB.prepare(`SELECT id FROM conversations WHERE group_id = ?`).bind(groupId).first<{ id: string }>();
  if (conversation) {
    notify(c, c.env, await conversationMemberIds(c.env, conversation.id), "group.update", {
      group_id: groupId,
      kind: "khatma_started",
      khatma_id: khatmaId,
    });
  }
  return c.json(await khatmaView(c, khatmaId, user.id), 201);
});

async function khatmaView(c: Context<App>, khatmaId: string, userId: string) {
  const khatma = await c.env.DB.prepare(`SELECT * FROM group_khatmas WHERE id = ?`).bind(khatmaId).first<any>();
  if (!khatma) throw errors.notFound();
  const member = await c.env.DB.prepare(`SELECT 1 AS ok FROM group_members WHERE group_id = ? AND user_id = ?`)
    .bind(khatma.group_id, userId)
    .first();
  if (!member) throw errors.notFound();
  const rows = await c.env.DB.prepare(
    `SELECT a.*, u.display_name FROM group_khatma_assignments a JOIN users u ON u.id = a.user_id
      WHERE a.khatma_id = ? ORDER BY a.from_page ASC`,
  )
    .bind(khatmaId)
    .all<any>();
  const today = todayInCairo();
  const readToday = await c.env.DB.prepare(
    `SELECT COALESCE(SUM(pages), 0) AS pages FROM group_khatma_reads
      WHERE khatma_id = ? AND user_id = ? AND read_on = ?`,
  )
    .bind(khatmaId, userId, today)
    .first<{ pages: number }>();
  const mine = rows.results.find((r: any) => r.user_id === userId) ?? null;
  const mySize = mine ? mine.to_page - mine.from_page + 1 : 0;
  const myRead = mine ? Math.min(mine.pages_read, mySize) : 0;
  const remaining = Math.max(0, mySize - myRead);
  const distribution = rows.results.map((r: any) => ({
    user_id: r.user_id,
    display_name: r.display_name,
    from_page: r.from_page,
    to_page: r.to_page,
    read_pages: Math.min(r.pages_read, r.to_page - r.from_page + 1),
    done_at: r.done_at ?? null,
  }));
  return {
    id: khatma.id,
    group_id: khatma.group_id,
    pages_total: khatma.total_pages,
    pages_read: distribution.reduce((sum: number, r: any) => sum + r.read_pages, 0),
    distribution,
    // The same array under its old name, so a screen built against the earlier shape keeps working.
    assignments: distribution,
    my_range: mine ? { from: mine.from_page, to: mine.to_page } : null,
    // What today asks of me: the pages I have left, spread over the days Ramadan has left. Once my
    // share is finished the target is 0, not a number I can never reach.
    day: {
      date: today,
      read: Number(readToday?.pages ?? 0),
      target: remaining === 0 ? 0 : Math.max(1, Math.ceil(remaining / daysLeftInRamadan(today))),
    },
    created_at: khatma.created_at,
  };
}

/** An even split of the whole book: everyone gets the same, and the last member carries the rest. */
function evenSplit(total: number, memberIds: string[]): { user_id: string; from_page: number; to_page: number }[] {
  const n = memberIds.length;
  if (n === 0) return [];
  const base = Math.floor(total / n);
  const out: { user_id: string; from_page: number; to_page: number }[] = [];
  let from = 1;
  memberIds.forEach((user_id, index) => {
    const size = index === n - 1 ? total - base * (n - 1) : base;
    if (size <= 0) return;
    out.push({ user_id, from_page: from, to_page: from + size - 1 });
    from += size;
  });
  return out;
}

/** The newest khatma for a group, or null. A group has one plan at a time. */
async function currentKhatmaId(env: Env, groupId: string): Promise<string | null> {
  const row = await env.DB.prepare(`SELECT id FROM group_khatmas WHERE group_id = ? ORDER BY created_at DESC LIMIT 1`)
    .bind(groupId)
    .first<{ id: string }>();
  return row?.id ?? null;
}

async function memberIdsInOrder(env: Env, groupId: string): Promise<string[]> {
  const rows = await env.DB.prepare(`SELECT user_id FROM group_members WHERE group_id = ? ORDER BY joined_at ASC`)
    .bind(groupId)
    .all<{ user_id: string }>();
  return rows.results.map((r) => r.user_id);
}

groupRoutes.put("/groups/:id/khatma", requireAuth, async (c) => {
  const groupId = c.req.param("id");
  const { user, role } = await requireRole(c, groupId, ["owner", "admin", "member"]);
  const assignmentSchema = z.object({
    assignments: z
      .array(
        z.object({
          user_id: z.string().min(1).max(40),
          from_page: z.number().int().min(1).max(604),
          to_page: z.number().int().min(1).max(604),
        }),
      )
      .max(200)
      .optional(),
  });
  // No body at all is the common call: "split the book evenly". A body is only needed to move a
  // specific share, so an empty body is valid here rather than a validation error.
  const rawText = await c.req.text();
  let body: z.infer<typeof assignmentSchema> | undefined;
  if (rawText.trim()) {
    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(rawText);
    } catch {
      throw errors.validation({ body: "Body must be valid JSON." });
    }
    const result = assignmentSchema.safeParse(parsedRaw);
    if (!result.success) {
      const fields: Record<string, string> = {};
      for (const issue of result.error.issues) fields[issue.path.join(".") || "body"] = issue.message;
      throw errors.validation(fields);
    }
    body = result.data;
  }
  const members = await memberIdsInOrder(c.env, groupId);
  if (members.length === 0) throw errors.validation({ group: "No members." });
  const isOwner = role === "owner" || role === "admin";
  const requested = body?.assignments;

  if (!isOwner) {
    // A member may move their own share and nothing else: not somebody else's, and not the whole
    // plan. Anything else is a redistribution, and that is the owner's call.
    if (!requested || requested.length === 0) {
      throw errors.forbidden("Only the group owner can redistribute the khatma.");
    }
    const someoneElse = requested.find((a) => a.user_id !== user.id);
    if (someoneElse) throw errors.forbidden("You can only change your own share.");
  }

  const total = 604;
  const now = nowIso();
  const existingId = await currentKhatmaId(c.env, groupId);
  const plan = requested ?? evenSplit(total, members);
  for (const a of plan) {
    if (!members.includes(a.user_id)) throw errors.validation({ user_id: "Not a member of this group." });
    if (a.from_page > a.to_page) throw errors.validation({ from_page: "The range runs backwards." });
  }
  // Ranges must not overlap: two people cannot be responsible for the same page, or the plan's
  // progress adds up to more pages than the book has.
  const ordered = [...plan].sort((x, y) => x.from_page - y.from_page);
  for (let i = 1; i < ordered.length; i += 1) {
    if (ordered[i]!.from_page <= ordered[i - 1]!.to_page) {
      throw errors.validation({ assignments: "Two shares overlap." });
    }
  }

  if (!existingId) {
    const khatmaId = newId();
    await c.env.DB.batch([
      c.env.DB.prepare(`INSERT INTO group_khatmas (id, group_id, total_pages, created_by, created_at) VALUES (?, ?, ?, ?, ?)`)
        .bind(khatmaId, groupId, total, user.id, now),
      ...plan.map((a) =>
        c.env.DB.prepare(
          `INSERT INTO group_khatma_assignments (khatma_id, user_id, from_page, to_page, updated_at) VALUES (?, ?, ?, ?, ?)`,
        ).bind(khatmaId, a.user_id, a.from_page, a.to_page, now),
      ),
    ]);
    await announceKhatma(c, groupId, khatmaId, "khatma_started");
    return c.json(await khatmaView(c, khatmaId, user.id), 201);
  }

  // An existing plan keeps its read progress; only the ranges move. A share that shrinks below what
  // was already read keeps the read count honest by capping it, and `done_at` is recomputed.
  const statements = plan.map((a) =>
    c.env.DB.prepare(
      `INSERT INTO group_khatma_assignments (khatma_id, user_id, from_page, to_page, pages_read, updated_at)
       VALUES (?1, ?2, ?3, ?4, 0, ?5)
       ON CONFLICT(khatma_id, user_id) DO UPDATE SET
         from_page = ?3, to_page = ?4,
         pages_read = MIN(group_khatma_assignments.pages_read, ?4 - ?3 + 1),
         updated_at = ?5,
         done_at = CASE WHEN MIN(group_khatma_assignments.pages_read, ?4 - ?3 + 1) >= ?4 - ?3 + 1
                        THEN COALESCE(group_khatma_assignments.done_at, ?5) ELSE NULL END`,
    ).bind(existingId, a.user_id, a.from_page, a.to_page, now),
  );
  // A member who left keeps their row for history but stops holding pages; anyone who joined after
  // the plan was drawn is added by the even split the owner triggers.
  if (isOwner && !requested) {
    for (const id of members) {
      if (!plan.some((a) => a.user_id === id)) {
        statements.push(
          c.env.DB.prepare(
            `DELETE FROM group_khatma_assignments WHERE khatma_id = ? AND user_id = ?`,
          ).bind(existingId, id),
        );
      }
    }
  }
  await c.env.DB.batch(statements);
  await announceKhatma(c, groupId, existingId, "khatma_updated");
  return c.json(await khatmaView(c, existingId, user.id), 200);
});

/** Tell the group's conversation that the plan moved, so an open screen refreshes itself. */
async function announceKhatma(c: Context<App>, groupId: string, khatmaId: string, kind: string) {
  const conversation = await c.env.DB.prepare(`SELECT id FROM conversations WHERE group_id = ?`)
    .bind(groupId)
    .first<{ id: string }>();
  if (!conversation) return;
  notify(c, c.env, await conversationMemberIds(c.env, conversation.id), "group.update", {
    group_id: groupId,
    kind,
    khatma_id: khatmaId,
  });
}

groupRoutes.post("/groups/:id/khatma/read", requireAuth, async (c) => {
  const groupId = c.req.param("id");
  const { user } = await requireRole(c, groupId, ["owner", "admin", "member"]);
  const body = await parseJson(
    c,
    z.object({
      pages: z.number().int().min(1).max(604),
      // The client's own id: a retried request counts once, exactly like a retried message.
      client_id: z.string().min(8).max(64).optional(),
    }),
  );
  const khatmaId = await currentKhatmaId(c.env, groupId);
  if (!khatmaId) throw errors.notFound("No group khatma yet.");
  const assignment = await c.env.DB.prepare(`SELECT * FROM group_khatma_assignments WHERE khatma_id = ? AND user_id = ?`)
    .bind(khatmaId, user.id)
    .first<any>();
  if (!assignment) throw errors.notFound("You have no share in this khatma.");

  const today = todayInCairo();
  const now = nowIso();
  const size = assignment.to_page - assignment.from_page + 1;
  const already = await c.env.DB.prepare(`SELECT pages_read FROM group_khatma_assignments WHERE khatma_id = ? AND user_id = ?`)
    .bind(khatmaId, user.id)
    .first<{ pages_read: number }>();
  const readSoFar = Math.min(already?.pages_read ?? 0, size);
  // Reading past your share is not progress, it is a typo: the pages that land are the ones you have
  // left, so the group total can never pass 604.
  const applied = Math.min(body.pages, size - readSoFar);

  if (body.client_id) {
    const duplicate = await c.env.DB.prepare(
      `SELECT 1 AS ok FROM group_khatma_reads WHERE khatma_id = ? AND user_id = ? AND client_id = ?`,
    )
      .bind(khatmaId, user.id, body.client_id)
      .first();
    if (duplicate) return c.json(await khatmaView(c, khatmaId, user.id));
  }
  if (applied > 0) {
    const next = readSoFar + applied;
    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO group_khatma_reads (id, khatma_id, user_id, pages, read_on, client_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).bind(newId(), khatmaId, user.id, applied, today, body.client_id ?? null, now),
      c.env.DB.prepare(
        `UPDATE group_khatma_assignments SET pages_read = ?, updated_at = ?, done_at = ?
          WHERE khatma_id = ? AND user_id = ?`,
      ).bind(next, now, next >= size ? now : null, khatmaId, user.id),
    ]);
    if (next >= size) await announceKhatma(c, groupId, khatmaId, "khatma_member_done");
  }
  return c.json(await khatmaView(c, khatmaId, user.id));
});

groupRoutes.get("/groups/:id/khatma", requireAuth, async (c) => {
  const groupId = c.req.param("id");
  const { user } = await requireRole(c, groupId, ["owner", "admin", "member"]);
  const khatma = await c.env.DB.prepare(`SELECT id FROM group_khatmas WHERE group_id = ? ORDER BY created_at DESC LIMIT 1`)
    .bind(groupId)
    .first<{ id: string }>();
  if (!khatma) throw errors.notFound("No group khatma yet.");
  return c.json(await khatmaView(c, khatma.id, user.id));
});

groupRoutes.post("/groups/:id/khatma/progress", requireAuth, async (c) => {
  const groupId = c.req.param("id");
  const { user } = await requireRole(c, groupId, ["owner", "admin", "member"]);
  const body = await parseJson(c, z.object({ pages_read: z.number().int().min(0).max(604) }));
  const khatma = await c.env.DB.prepare(`SELECT id FROM group_khatmas WHERE group_id = ? ORDER BY created_at DESC LIMIT 1`)
    .bind(groupId)
    .first<{ id: string }>();
  if (!khatma) throw errors.notFound("No group khatma yet.");
  const assignment = await c.env.DB.prepare(`SELECT * FROM group_khatma_assignments WHERE khatma_id = ? AND user_id = ?`)
    .bind(khatma.id, user.id)
    .first<any>();
  if (!assignment) throw errors.notFound();
  const capped = Math.min(body.pages_read, assignment.to_page - assignment.from_page + 1);
  await c.env.DB.prepare(`UPDATE group_khatma_assignments SET pages_read = ?, updated_at = ? WHERE khatma_id = ? AND user_id = ?`)
    .bind(capped, nowIso(), khatma.id, user.id)
    .run();
  return c.json(await khatmaView(c, khatma.id, user.id));
});

export default groupRoutes;
