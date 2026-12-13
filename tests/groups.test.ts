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

    // A plain member cannot rotate it, and neither can a stranger.
    const byMember = await api(`/groups/${groupId}/invites/reset`, { method: "POST", token: member.token, body: {} });
    expect(byMember.status).toBe(403);
    const stranger = await newUser("غريب");
    const byStranger = await api(`/groups/${groupId}/invites/reset`, { method: "POST", token: stranger.token, body: {} });
    expect(byStranger.status).toBe(404);
  });
});
