import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { api, befriend, newUser } from "./helpers";

async function makeGroup(token: string, name: string) {
  const res = await api("/groups", { token, body: { name } });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

describe("group invites", () => {
  it("refuses to invite a stranger instead of answering 201 with nothing created", async () => {
    const owner = await newUser("مالك");
    const stranger = await newUser("غريب");
    const groupId = await makeGroup(owner.token, "مجموعة");

    const res = await api(`/groups/${groupId}/invites`, { token: owner.token, body: { user_ids: [stranger.id] } });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("forbidden");
    expect(res.body.error.message).toMatch(/friends/i);

    const members = await api(`/groups/${groupId}/members`, { token: owner.token });
    expect(members.body.items.length).toBe(1);
  });

  it("refuses a second pending invite and an invite to someone already in the group", async () => {
    const owner = await newUser("مالك");
    const friend = await newUser("صديق");
    await befriend(owner, friend);
    const groupId = await makeGroup(owner.token, "مجموعة");

    const first = await api(`/groups/${groupId}/invites`, { token: owner.token, body: { user_ids: [friend.id] } });
    expect(first.status).toBe(201);
    expect(first.body.created.length).toBe(1);

    const again = await api(`/groups/${groupId}/invites`, { token: owner.token, body: { user_ids: [friend.id] } });
    expect(again.status).toBe(409);

    const accepted = await api(`/groups/invites/${first.body.created[0]}/accept`, { method: "POST", token: friend.token, body: {} });
    expect(accepted.status).toBe(200);

    const afterJoin = await api(`/groups/${groupId}/invites`, { token: owner.token, body: { user_ids: [friend.id] } });
    expect(afterJoin.status).toBe(409);
    expect(afterJoin.body.error.message).toMatch(/already in the group/i);
  });
});

async function addMemberTo(groupId: string, ownerToken: string, friendToken: string, friendId: string) {
  const invite = await api(`/groups/${groupId}/invites`, { token: ownerToken, body: { user_ids: [friendId] } });
  expect(invite.status).toBe(201);
  const accepted = await api(`/groups/invites/${invite.body.created[0]}/accept`, {
    method: "POST",
    token: friendToken,
    body: {},
  });
  expect(accepted.status).toBe(200);
}

describe("pending group invites", () => {
  it("lists the invite with its group and inviter, and drops it once answered", async () => {
    const owner = await newUser("مالك");
    const friend = await newUser("صديق");
    const other = await newUser("آخر");
    await befriend(owner, friend);
    const groupId = await makeGroup(owner.token, "مجموعة الدعوات");
    const invite = await api(`/groups/${groupId}/invites`, { token: owner.token, body: { user_ids: [friend.id] } });
    const inviteId = invite.body.created[0] as string;

    const mine = await api("/groups/invites", { token: friend.token });
    expect(mine.status).toBe(200);
    expect(mine.body.items.length).toBe(1);
    expect(mine.body.items[0]).toMatchObject({
      id: inviteId,
      group: { id: groupId, name: "مجموعة الدعوات", member_count: 1 },
      inviter: { id: owner.id },
    });

    // Somebody else's list is theirs alone.
    const theirs = await api("/groups/invites", { token: other.token });
    expect(theirs.body.items).toEqual([]);

    await api(`/groups/invites/${inviteId}/accept`, { method: "POST", token: friend.token, body: {} });
    const after = await api("/groups/invites", { token: friend.token });
    expect(after.body.items).toEqual([]);
  });
});

describe("group challenges", () => {
  it("lists a group's challenges to every member and to nobody outside it", async () => {
    const owner = await newUser("مالك");
    const friend = await newUser("صديق");
    const outsider = await newUser("غريب");
    await befriend(owner, friend);
    const groupId = await makeGroup(owner.token, "مجموعة التحديات");
    await addMemberTo(groupId, owner.token, friend.token, friend.id);

    const created = await api(`/groups/${groupId}/challenges`, {
      token: owner.token,
      body: {
        title: "ختمة الجماعة",
        target_type: "quran_pages",
        target_value: 604,
        starts_at: "2027-02-18",
        ends_at: "2027-03-19",
      },
    });
    expect(created.status).toBe(201);

    // The member's phone did not create this challenge and can still see it.
    const asMember = await api(`/groups/${groupId}/challenges`, { token: friend.token });
    expect(asMember.status).toBe(200);
    expect(asMember.body.items.length).toBe(1);
    expect(asMember.body.items[0]).toMatchObject({
      id: created.body.id,
      title: "ختمة الجماعة",
      target_type: "quran_pages",
      participant_count: 0,
      joined: false,
    });

    await api(`/challenges/${created.body.id}/join`, { method: "POST", token: friend.token, body: {} });
    const afterJoining = await api(`/groups/${groupId}/challenges`, { token: friend.token });
    expect(afterJoining.body.items[0]).toMatchObject({ participant_count: 1, joined: true });

    const asOutsider = await api(`/groups/${groupId}/challenges`, { token: outsider.token });
    expect(asOutsider.status).toBe(404);
  });
});

describe("resetting the invite code", () => {
  it("issues a new code, kills the old one, and only the owner or an admin can do it", async () => {
    const owner = await newUser("مالك");
    const admin = await newUser("مشرف");
    const member = await newUser("عضو");
    const joiner = await newUser("داخل");
    const groupId = await makeGroup(owner.token, "مجموعة الرمز");

    for (const person of [admin, member]) {
      await befriend(owner, person);
      const invite = await api(`/groups/${groupId}/invites`, { token: owner.token, body: { user_ids: [person.id] } });
      expect(invite.status).toBe(201);
      await api(`/groups/invites/${invite.body.created[0]}/accept`, { method: "POST", token: person.token, body: {} });
    }
    const promoted = await api(`/groups/${groupId}/members/${admin.id}`, {
      method: "PATCH",
      token: owner.token,
      body: { role: "admin" },
    });
    expect(promoted.status).toBe(200);

    const before = await api(`/groups/${groupId}`, { token: owner.token });
    const oldCode = before.body.join_code as string;

    const reset = await api(`/groups/${groupId}/invites/reset`, { method: "POST", token: admin.token, body: {} });
    expect(reset.status).toBe(200);
    const newCodeValue = reset.body.join_code as string;
    expect(newCodeValue).not.toBe(oldCode);
    expect(newCodeValue.length).toBe(6);

    // The old code is dead at once, the new one works.
    const withOld = await api("/groups/join", { token: joiner.token, body: { join_code: oldCode } });
    expect(withOld.status).toBe(404);
    const withNew = await api("/groups/join", { token: joiner.token, body: { join_code: newCodeValue } });
    expect(withNew.status).toBe(200);

    // The invite link is admins-only by default, so a plain member is refused with no switch flipped;
    // a stranger gets the same 404 any non-member gets.
    const byMember = await api(`/groups/${groupId}/invites/reset`, { method: "POST", token: member.token, body: {} });
    expect(byMember.status).toBe(403);
    const stranger = await newUser("غريب");
    const byStranger = await api(`/groups/${groupId}/invites/reset`, { method: "POST", token: stranger.token, body: {} });
    expect(byStranger.status).toBe(404);
  });
});

describe("admin permissions", () => {
  async function groupWithAdmin(permissions?: Record<string, boolean>) {
    const owner = await newUser("مالك");
    const admin = await newUser("مشرف");
    const member = await newUser("عضو");
    const groupId = await makeGroup(owner.token, "مجموعة الصلاحيات");
    for (const person of [admin, member]) {
      await befriend(owner, person);
      const invite = await api(`/groups/${groupId}/invites`, { token: owner.token, body: { user_ids: [person.id] } });
      await api(`/groups/invites/${invite.body.created[0]}/accept`, { method: "POST", token: person.token, body: {} });
    }
    const promoted = await api(`/groups/${groupId}/members/${admin.id}`, {
      method: "PATCH",
      token: owner.token,
      body: permissions ? { role: "admin", permissions } : { role: "admin" },
    });
    expect(promoted.status).toBe(200);
    const view = await api(`/groups/${groupId}`, { token: owner.token });
    return { owner, admin, member, groupId, conversationId: view.body.conversation_id as string, promoted };
  }

  it("grants all four rights on a plain promotion, and reports them back", async () => {
    const { promoted, admin, groupId } = await groupWithAdmin();
    expect(promoted.body.permissions).toEqual({
      can_send_messages: true,
      can_edit_info: true,
      can_add_members: true,
      can_invite_by_link: true,
    });
    const view = await api(`/groups/${groupId}`, { token: admin.token });
    expect(view.body.my_role).toBe("admin");
    expect(view.body.my_permissions.can_send_messages).toBe(true);
  });

  it("stops an admin without the send right from posting, while members keep posting", async () => {
    const { admin, member, conversationId } = await groupWithAdmin({ can_send_messages: false });
    const byAdmin = await api(`/conversations/${conversationId}/messages`, {
      token: admin.token,
      body: { client_id: "perm-send-admin-1", type: "text", body: "من المشرف" },
    });
    expect(byAdmin.status).toBe(403);
    const byMember = await api(`/conversations/${conversationId}/messages`, {
      token: member.token,
      body: { client_id: "perm-send-member-1", type: "text", body: "من العضو" },
    });
    expect(byMember.status).toBe(201);
    // Reading is unaffected: the right is about sending, not about membership.
    const read = await api(`/conversations/${conversationId}/messages`, { token: admin.token });
    expect(read.status).toBe(200);
  });

  it("gates editing the group info on can_edit_info", async () => {
    const { admin, groupId } = await groupWithAdmin({ can_edit_info: false });
    const refused = await api(`/groups/${groupId}`, { method: "PATCH", token: admin.token, body: { name: "اسم جديد" } });
    expect(refused.status).toBe(403);
    const owner = await api(`/groups/${groupId}`, { method: "PATCH", token: (await newUser("مالك آخر")).token, body: { name: "x" } });
    expect(owner.status).toBe(404); // a stranger, not a member
  });

  it("lets an admin with can_edit_info rename the group", async () => {
    const { admin, groupId } = await groupWithAdmin({ can_edit_info: true });
    const renamed = await api(`/groups/${groupId}`, { method: "PATCH", token: admin.token, body: { name: "اسم من المشرف" } });
    expect(renamed.status).toBe(200);
    expect(renamed.body.name).toBe("اسم من المشرف");
  });

  it("gates inviting and the invite link on their own rights", async () => {
    const { owner, admin, groupId } = await groupWithAdmin({ can_add_members: false, can_invite_by_link: false });
    const stranger = await newUser("غريب");
    const invite = await api(`/groups/${groupId}/invites`, { token: admin.token, body: { user_ids: [stranger.id] } });
    expect(invite.status).toBe(403);
    const reset = await api(`/groups/${groupId}/invites/reset`, { method: "POST", token: admin.token, body: {} });
    expect(reset.status).toBe(403);
    // The owner is never limited by an admin's rights.
    const ownerReset = await api(`/groups/${groupId}/invites/reset`, { method: "POST", token: owner.token, body: {} });
    expect(ownerReset.status).toBe(200);
  });

  it("takes the rights away on demotion, and a fresh promotion starts from all four", async () => {
    const { owner, admin, groupId } = await groupWithAdmin({ can_send_messages: false, can_edit_info: false });
    const demoted = await api(`/groups/${groupId}/members/${admin.id}`, {
      method: "PATCH",
      token: owner.token,
      body: { role: "member" },
    });
    expect(demoted.status).toBe(200);
    expect(demoted.body.permissions).toBe(null);
    const rows = await env.DB.prepare(`SELECT 1 AS ok FROM group_admin_rights WHERE group_id = ? AND user_id = ?`)
      .bind(groupId, admin.id)
      .all();
    expect(rows.results.length).toBe(0);
    const again = await api(`/groups/${groupId}/members/${admin.id}`, {
      method: "PATCH",
      token: owner.token,
      body: { role: "admin" },
    });
    expect(again.body.permissions.can_send_messages).toBe(true);
  });

  it("lists permissions on the member picker, for admins only", async () => {
    const { admin, member, groupId } = await groupWithAdmin({ can_add_members: false });
    const list = await api(`/groups/${groupId}/members`, { token: admin.token });
    expect(list.status).toBe(200);
    const adminRow = list.body.items.find((m: any) => m.user_id === admin.id);
    const memberRow = list.body.items.find((m: any) => m.user_id === member.id);
    expect(adminRow.permissions).toEqual({
      can_send_messages: true,
      can_edit_info: true,
      can_add_members: false,
      can_invite_by_link: true,
    });
    expect(memberRow.permissions).toBe(null);
  });
});

describe("the group-level switches", () => {
  async function groupOfThree() {
    const owner = await newUser("مالك");
    const member = await newUser("عضو");
    const stranger = await newUser("غريب");
    const groupId = await makeGroup(owner.token, "مجموعة المفاتيح");
    await befriend(owner, member);
    const invite = await api(`/groups/${groupId}/invites`, { token: owner.token, body: { user_ids: [member.id] } });
    await api(`/groups/invites/${invite.body.created[0]}/accept`, { method: "POST", token: member.token, body: {} });
    const view = await api(`/groups/${groupId}`, { token: owner.token });
    return { owner, member, stranger, groupId, conversationId: view.body.conversation_id as string, view };
  }

  it("defaults send, edit info and add members to true, and the invite link to admins only", async () => {
    const { view } = await groupOfThree();
    expect(view.body.members_can_send).toBe(true);
    expect(view.body.members_can_edit_info).toBe(true);
    expect(view.body.members_can_add_members).toBe(true);
    expect(view.body.members_can_invite_by_link).toBe(false);
  });

  it("turns the group into admins-only posting, and refuses a member in the same shape as an admin", async () => {
    const { owner, member, groupId, conversationId } = await groupOfThree();
    const patched = await api(`/groups/${groupId}`, {
      method: "PATCH",
      token: owner.token,
      body: { members_can_send: false },
    });
    expect(patched.status).toBe(200);
    expect(patched.body.members_can_send).toBe(false);

    const byMember = await api(`/conversations/${conversationId}/messages`, {
      token: member.token,
      body: { client_id: "switch-send-1", type: "text", body: "هل أستطيع" },
    });
    expect(byMember.status).toBe(403);
    expect(byMember.body.error.message).toBe("Only admins can send messages in this group.");

    const byOwner = await api(`/conversations/${conversationId}/messages`, {
      token: owner.token,
      body: { client_id: "switch-send-2", type: "text", body: "أنا المالك" },
    });
    expect(byOwner.status).toBe(201);
  });

  it("lets a member edit the info by default, and stops them when the switch is off", async () => {
    const { owner, member, groupId } = await groupOfThree();
    const byMember = await api(`/groups/${groupId}`, { method: "PATCH", token: member.token, body: { name: "اسم من العضو" } });
    expect(byMember.status).toBe(200);

    await api(`/groups/${groupId}`, { method: "PATCH", token: owner.token, body: { members_can_edit_info: false } });
    const refused = await api(`/groups/${groupId}`, { method: "PATCH", token: member.token, body: { name: "مرة أخرى" } });
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toBe("Only admins can edit this group's info.");
  });

  it("will not let a member change the switches themselves", async () => {
    const { member, groupId } = await groupOfThree();
    const attempt = await api(`/groups/${groupId}`, {
      method: "PATCH",
      token: member.token,
      body: { members_can_send: false },
    });
    expect(attempt.status).toBe(403);
    expect(attempt.body.error.message).toBe("Only the owner or an admin can change this group's permissions.");
  });

  it("gates adding members and the invite link on their switches", async () => {
    const { owner, member, stranger, groupId } = await groupOfThree();
    // The invite rule is unchanged: the target must be an accepted friend of whoever invites.
    await befriend(member, stranger);
    const before = await api(`/groups/${groupId}/invites`, { token: member.token, body: { user_ids: [stranger.id] } });
    expect(before.status).toBe(201); // allowed by default

    await api(`/groups/${groupId}`, {
      method: "PATCH",
      token: owner.token,
      body: { members_can_add_members: false, members_can_invite_by_link: false },
    });
    const after = await api(`/groups/${groupId}/invites`, { token: member.token, body: { user_ids: [stranger.id] } });
    expect(after.status).toBe(403);
    const reset = await api(`/groups/${groupId}/invites/reset`, { method: "POST", token: member.token, body: {} });
    expect(reset.status).toBe(403);
    expect(reset.body.error.message).toBe("Only admins can use this group's invite link.");

    // And when the owner opens the link to members, the member can rotate it.
    await api(`/groups/${groupId}`, { method: "PATCH", token: owner.token, body: { members_can_invite_by_link: true } });
    const allowed = await api(`/groups/${groupId}/invites/reset`, { method: "POST", token: member.token, body: {} });
    expect(allowed.status).toBe(200);
  });

  it("reports the switches to a member too, so the composer can disable itself", async () => {
    const { owner, member, groupId } = await groupOfThree();
    await api(`/groups/${groupId}`, { method: "PATCH", token: owner.token, body: { members_can_send: false } });
    const view = await api(`/groups/${groupId}`, { token: member.token });
    expect(view.body.my_role).toBe("member");
    expect(view.body.members_can_send).toBe(false);
    expect(view.body.my_permissions.can_send_messages).toBe(false);
  });
});

describe("join requests", () => {
  it("files a request instead of adding the member, then lets them in with a system line", async () => {
    const owner = await newUser("مالك");
    const joiner = await newUser("طالب");
    const groupId = await makeGroup(owner.token, "مجموعة الطلبات");
    const code = (await api(`/groups/${groupId}`, { token: owner.token })).body.join_code as string;

    // Off by default: the code still adds at once, as before.
    const direct = await api("/groups/join", { token: joiner.token, body: { join_code: code } });
    expect(direct.status).toBe(200);
    const left = await api(`/groups/${groupId}/leave`, { method: "POST", token: joiner.token, body: {} });
    // Leaving answers with what happened, because "left" and "the group is gone" differ to a screen.
    expect(left.status).toBe(200);
    expect(left.body).toMatchObject({ left: true, group_deleted: false });

    const on = await api(`/groups/${groupId}`, { method: "PATCH", token: owner.token, body: { join_requests_enabled: true } });
    expect(on.body.join_requests_enabled).toBe(true);

    const asked = await api("/groups/join", { token: joiner.token, body: { join_code: code } });
    expect(asked.status).toBe(201);
    expect(asked.body.status).toBe("pending");
    const requestId = asked.body.request_id as string;

    // Asking twice answers with the same request instead of a second one.
    const again = await api("/groups/join", { token: joiner.token, body: { join_code: code } });
    expect(again.status).toBe(200);
    expect(again.body.request_id).toBe(requestId);

    // The joiner is not a member yet.
    const notYet = await api(`/groups/${groupId}`, { token: joiner.token });
    expect(notYet.status).toBe(404);

    const list = await api(`/groups/${groupId}/join-requests`, { token: owner.token });
    expect(list.status).toBe(200);
    expect(list.body.items.map((i: any) => i.id)).toEqual([requestId]);
    expect(list.body.items[0].user.display_name).toBe("طالب");

    const approved = await api(`/groups/${groupId}/join-requests/${requestId}/approve`, { method: "POST", token: owner.token, body: {} });
    expect(approved.status).toBe(200);
    expect(approved.body.status).toBe("approved");
    expect(approved.body.member_count).toBe(2);

    // The system line is a real message in the thread, with the facts in metadata.
    const conversationId = approved.body.system_message_id ? (await api(`/groups/${groupId}`, { token: owner.token })).body.conversation_id : null;
    const thread = await api(`/conversations/${conversationId}/messages`, { token: owner.token });
    const system = thread.body.items.find((m: any) => m.id === approved.body.system_message_id);
    expect(system.type).toBe("system");
    expect(system.body).toBe(null);
    expect(system.metadata.kind).toBe("member_joined");
    expect(system.metadata.user.display_name).toBe("طالب");
    expect(system.sender.deleted).toBe(true);

    // Now a member, and the request cannot be answered twice.
    const inside = await api(`/groups/${groupId}`, { token: joiner.token });
    expect(inside.status).toBe(200);
    const twice = await api(`/groups/${groupId}/join-requests/${requestId}/approve`, { method: "POST", token: owner.token, body: {} });
    expect(twice.status).toBe(409);
  });

  it("rejects a request without writing anything to the chat", async () => {
    const owner = await newUser("مالك");
    const joiner = await newUser("طالب");
    const groupId = await makeGroup(owner.token, "مجموعة الرفض");
    const code = (await api(`/groups/${groupId}`, { token: owner.token })).body.join_code as string;
    await api(`/groups/${groupId}`, { method: "PATCH", token: owner.token, body: { join_requests_enabled: true } });

    const asked = await api("/groups/join", { token: joiner.token, body: { join_code: code } });
    const requestId = asked.body.request_id as string;
    const before = await api(`/groups/${groupId}`, { token: owner.token });
    const rejected = await api(`/groups/${groupId}/join-requests/${requestId}/reject`, { method: "POST", token: owner.token, body: {} });
    expect(rejected.status).toBe(200);
    expect(rejected.body.status).toBe("rejected");
    const thread = await api(`/conversations/${before.body.conversation_id}/messages`, { token: owner.token });
    expect(thread.body.items.length).toBe(0);
    const stillOut = await api(`/groups/${groupId}`, { token: joiner.token });
    expect(stillOut.status).toBe(404);
    // And they may ask again after a rejection.
    const again = await api("/groups/join", { token: joiner.token, body: { join_code: code } });
    expect(again.status).toBe(201);
  });

  it("keeps the pending list to people who may add members", async () => {
    const owner = await newUser("مالك");
    const member = await newUser("عضو");
    const joiner = await newUser("طالب");
    const groupId = await makeGroup(owner.token, "مجموعة النظر");
    const code = (await api(`/groups/${groupId}`, { token: owner.token })).body.join_code as string;
    await befriend(owner, member);
    const invite = await api(`/groups/${groupId}/invites`, { token: owner.token, body: { user_ids: [member.id] } });
    await api(`/groups/invites/${invite.body.created[0]}/accept`, { method: "POST", token: member.token, body: {} });
    await api(`/groups/${groupId}`, { method: "PATCH", token: owner.token, body: { join_requests_enabled: true } });
    await api("/groups/join", { token: joiner.token, body: { join_code: code } });

    const asMember = await api(`/groups/${groupId}/join-requests`, { token: member.token });
    expect(asMember.status).toBe(200); // members may add members by default
    await api(`/groups/${groupId}`, { method: "PATCH", token: owner.token, body: { members_can_add_members: false } });
    const afterSwitch = await api(`/groups/${groupId}/join-requests`, { token: member.token });
    expect(afterSwitch.status).toBe(403);
    const stranger = await newUser("غريب");
    const asStranger = await api(`/groups/${groupId}/join-requests`, { token: stranger.token });
    expect(asStranger.status).toBe(404);
  });
});
