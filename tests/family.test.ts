import { describe, expect, it } from "vitest";
import { api } from "./helpers";

/** Two people who signed up the way the app does: name given at sign-in, in one call. */
async function person(name: string, device: string) {
  const res = await api("/auth/anonymous", {
    method: "POST",
    body: { device_id: device, platform: "android", display_name: name },
  });
  expect(res.status).toBe(201);
  return { id: res.body.user.id as string, token: res.body.tokens.access_token as string, name };
}

describe("a family group, from the owner's side", () => {
  it("counts the owner, keeps the member's name, and stores their very first message", async () => {
    const owner = await person("أحمد", "family-owner-1");
    const member = await person("منى", "family-member-1");

    const made = await api("/groups", { token: owner.token, body: { name: "العيلة", visibility: "private" } });
    expect(made.status).toBe(201);
    // A group with only its owner in it is a group of one, not a group of zero.
    expect(made.body.member_count).toBe(1);
    const groupId = made.body.id as string;
    const conversationId = made.body.conversation_id as string;

    const joined = await api("/groups/join", { token: member.token, body: { join_code: made.body.join_code } });
    expect(joined.status).toBe(200);
    expect(joined.body.member_count).toBe(2);
    expect(joined.body.conversation_id).toBe(conversationId);

    // The first message, sent the moment they are in. It must land, and it must carry their name.
    const first = await api(`/conversations/${conversationId}/messages`, {
      token: member.token,
      body: { client_id: "family-first-0001", type: "text", body: "السلام عليكم" },
    });
    expect(first.status).toBe(201);
    expect(first.body.sender.display_name).toBe("منى");

    const thread = await api(`/conversations/${conversationId}/messages`, { token: owner.token });
    expect(thread.body.items).toHaveLength(1);
    expect(thread.body.items[0].body).toBe("السلام عليكم");
    expect(thread.body.items[0].sender.display_name).toBe("منى");

    const members = await api(`/groups/${groupId}/members`, { token: owner.token });
    expect(members.body.member_count).toBe(2);
    expect(members.body.items.map((m: any) => m.display_name).sort()).toEqual(["أحمد", "منى"].sort());
    expect(members.body.items.find((m: any) => m.role === "owner")).toBeTruthy();

    // The owner's view of the group agrees with the list.
    const view = await api(`/groups/${groupId}`, { token: owner.token });
    expect(view.body.member_count).toBe(2);
  });
});

describe("leaving a group", () => {
  it("lets a member walk out, and makes the owner hand the group over first", async () => {
    const owner = await person("أحمد", "leave-owner-1");
    const member = await person("منى", "leave-member-1");
    const made = await api("/groups", { token: owner.token, body: { name: "العيلة", visibility: "private" } });
    const groupId = made.body.id as string;
    await api("/groups/join", { token: member.token, body: { join_code: made.body.join_code } });

    // The owner cannot leave a group that still has people in it without saying who takes over.
    const stuck = await api(`/groups/${groupId}/members/me`, { method: "DELETE", token: owner.token });
    expect(stuck.status).toBe(409);
    expect(stuck.body.error.code).toBe("owner_must_transfer");
    expect(stuck.body.error.candidates).toContain(member.id);

    // Handing it over works, and the new owner is the person named.
    const handed = await api(`/groups/${groupId}/members/me?transfer_to=${member.id}`, {
      method: "DELETE",
      token: owner.token,
    });
    expect(handed.status).toBe(200);
    expect(handed.body).toMatchObject({ left: true, group_deleted: false, owner_id: member.id });

    const view = await api(`/groups/${groupId}`, { token: member.token });
    expect(view.body.my_role).toBe("owner");
    expect(view.body.member_count).toBe(1);
    // The old owner is out of the conversation too, not only out of the roster.
    const thread = await api(`/conversations/${made.body.conversation_id}/messages`, { token: owner.token });
    expect(thread.status).toBe(404);
  });

  it("deletes the group when the last person leaves", async () => {
    const owner = await person("أحمد", "last-owner-1");
    const made = await api("/groups", { token: owner.token, body: { name: "وحيد", visibility: "private" } });
    const gone = await api(`/groups/${made.body.id}/leave`, { method: "POST", token: owner.token, body: {} });
    expect(gone.status).toBe(200);
    expect(gone.body.group_deleted).toBe(true);
    const after = await api(`/groups/${made.body.id}`, { token: owner.token });
    expect(after.status).toBe(404);
  });
});

describe("the name at the door", () => {
  it("takes the name the app knows when somebody creates or joins a group", async () => {
    // Both accounts start as guests: the app has the names, the server does not.
    const owner = await api("/auth/anonymous", { method: "POST", body: { device_id: "door-owner-1" } });
    const member = await api("/auth/anonymous", { method: "POST", body: { device_id: "door-member-1" } });
    const ownerToken = owner.body.tokens.access_token as string;
    const memberToken = member.body.tokens.access_token as string;
    expect(owner.body.user.display_name_is_default).toBe(true);

    const made = await api("/groups", {
      token: ownerToken,
      body: { name: "العيلة", visibility: "private", display_name: "أحمد" },
    });
    expect(made.status).toBe(201);
    const joined = await api("/groups/join", {
      token: memberToken,
      body: { join_code: made.body.join_code, display_name: "منى" },
    });
    expect(joined.status).toBe(200);

    const members = await api(`/groups/${made.body.id}/members`, { token: ownerToken });
    expect(members.body.items.map((m: any) => m.display_name).sort()).toEqual(["أحمد", "منى"].sort());
    expect(members.body.items.every((m: any) => m.display_name_is_default === false)).toBe(true);

    const me = await api("/me", { token: memberToken });
    expect(me.body.display_name).toBe("منى");
    expect(me.body.display_name_is_default).toBe(false);

    const message = await api(`/conversations/${made.body.conversation_id}/messages`, {
      token: memberToken,
      body: { client_id: "door-first-0001", type: "text", body: "أهلاً" },
    });
    expect(message.body.sender.display_name).toBe("منى");
    expect(message.body.sender.display_name_is_default).toBe(false);
  });

  it("never overwrites a name somebody already chose", async () => {
    const owner = await api("/auth/anonymous", {
      method: "POST",
      body: { device_id: "keep-name-1", display_name: "الاسم الصح" },
    });
    const token = owner.body.tokens.access_token as string;
    await api("/groups", { token, body: { name: "جروب", visibility: "private", display_name: "اسم تاني" } });
    const me = await api("/me", { token });
    expect(me.body.display_name).toBe("الاسم الصح");
  });
});
