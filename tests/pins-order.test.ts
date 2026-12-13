import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { api, befriend, newUser } from "./helpers";

describe("pinned messages: order and permissions", () => {
  it("lists the newest pin first, and re-pinning an older message moves it to the front", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { conversationId } = await befriend(a, b);
    const first = await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "pin-order-1", type: "text", body: "الأولى" },
    });
    const second = await api(`/conversations/${conversationId}/messages`, {
      token: b.token,
      body: { client_id: "pin-order-2", type: "text", body: "الثانية" },
    });
    await api(`/conversations/${conversationId}/pins`, { method: "POST", token: a.token, body: { message_id: first.body.id } });
    await new Promise((r) => setTimeout(r, 20));
    await api(`/conversations/${conversationId}/pins`, { method: "POST", token: b.token, body: { message_id: second.body.id } });

    const listed = await api(`/conversations/${conversationId}/pins`, { token: a.token });
    expect(listed.status).toBe(200);
    expect(listed.body.items.map((i: any) => i.message.body)).toEqual(["الثانية", "الأولى"]);

    // Re-pin the older one: it becomes the newest pin.
    await new Promise((r) => setTimeout(r, 20));
    await api(`/conversations/${conversationId}/pins`, { method: "POST", token: b.token, body: { message_id: first.body.id } });
    const again = await api(`/conversations/${conversationId}/pins`, { token: a.token });
    expect(again.body.items[0].message.body).toBe("الأولى");
  });

  it("lets either participant unpin in a direct chat, and refuses a plain member in a group", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { conversationId } = await befriend(a, b);
    const msg = await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "unpin-direct-1", type: "text", body: "ثبّتها أ" },
    });
    await api(`/conversations/${conversationId}/pins`, { method: "POST", token: a.token, body: { message_id: msg.body.id } });
    // The other participant removes a pin they did not make.
    const removed = await api(`/conversations/${conversationId}/pins/${msg.body.id}`, { method: "DELETE", token: b.token });
    expect(removed.status).toBe(204);

    // Group: a plain member may not unpin.
    const owner = await newUser("مالك");
    const member = await newUser("عضو");
    const group = await api("/groups", { method: "POST", token: owner.token, body: { name: "مجموعة التثبيت" } });
    const groupId = group.body.id as string;
    await befriend(owner, member);
    const invite = await api(`/groups/${groupId}/invites`, { method: "POST", token: owner.token, body: { user_ids: [member.id] } });
    await api(`/groups/invites/${invite.body.created[0]}/accept`, { method: "POST", token: member.token, body: {} });
    const groupConversation = await api(`/groups/${groupId}`, { token: owner.token });
    const conversation = groupConversation.body.conversation_id;
    const groupMsg = await api(`/conversations/${conversation}/messages`, {
      token: owner.token,
      body: { client_id: "unpin-group-1", type: "text", body: "رسالة مثبتة" },
    });
    await api(`/conversations/${conversation}/pins`, { method: "POST", token: owner.token, body: { message_id: groupMsg.body.id } });
    const refused = await api(`/conversations/${conversation}/pins/${groupMsg.body.id}`, { method: "DELETE", token: member.token });
    expect(refused.status).toBe(403);
    // The owner can.
    const allowed = await api(`/conversations/${conversation}/pins/${groupMsg.body.id}`, { method: "DELETE", token: owner.token });
    expect(allowed.status).toBe(204);
  });

  it("refuses a fourth live pin in one chat", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { conversationId } = await befriend(a, b);
    for (let i = 0; i < 4; i += 1) {
      const msg = await api(`/conversations/${conversationId}/messages`, {
        token: a.token,
        body: { client_id: `pin-limit-${i}-x`, type: "text", body: `رسالة ${i}` },
      });
      const pinned = await api(`/conversations/${conversationId}/pins`, { method: "POST", token: a.token, body: { message_id: msg.body.id } });
      if (i < 3) expect(pinned.status).toBe(201);
      else {
        expect(pinned.status).toBe(409);
        expect(pinned.body.error.message).toContain("3");
      }
    }
  });
});
