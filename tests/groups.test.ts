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
