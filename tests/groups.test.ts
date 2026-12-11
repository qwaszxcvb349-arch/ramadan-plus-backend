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
