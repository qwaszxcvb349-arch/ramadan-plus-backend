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
