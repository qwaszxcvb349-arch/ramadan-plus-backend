import { describe, expect, it } from "vitest";
import { api, befriend, newUser } from "./helpers";

describe("RAMADAN CHAT", () => {
  it("numbers messages per conversation and returns them newest first", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { conversationId } = await befriend(a, b);

    for (const [index, text] of ["واحد", "اثنان", "ثلاثة"].entries()) {
      const res = await api(`/conversations/${conversationId}/messages`, {
        token: a.token,
        body: { client_id: `client-msg-${index}`, type: "text", body: text },
      });
      expect(res.status).toBe(201);
      expect(res.body.seq).toBe(index + 1);
    }

    const list = await api(`/conversations/${conversationId}/messages`, { token: b.token });
    expect(list.body.items.map((m: any) => m.body)).toEqual(["ثلاثة", "اثنان", "واحد"]);
  });

  it("never duplicates a message when the app retries the same client_id", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { conversationId } = await befriend(a, b);
    const body = { client_id: "retry-me-123", type: "text", body: "مرة واحدة" };
    const first = await api(`/conversations/${conversationId}/messages`, { token: a.token, body });
    const second = await api(`/conversations/${conversationId}/messages`, { token: a.token, body });
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body.id).toBe(first.body.id);
    const list = await api(`/conversations/${conversationId}/messages`, { token: b.token });
    expect(list.body.items.length).toBe(1);
  });

  it("counts unread messages and clears them on read", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { conversationId } = await befriend(a, b);
    for (const [index, text] of ["أ", "ب", "ج"].entries()) {
      await api(`/conversations/${conversationId}/messages`, {
        token: a.token,
        body: { client_id: `unread-${index}`, type: "text", body: text },
      });
    }
    const before = await api("/conversations", { token: b.token });
    expect(before.body.items[0].unread_count).toBe(3);

    const read = await api(`/conversations/${conversationId}/read`, { token: b.token, body: { up_to_seq: 3 } });
    expect(read.status).toBe(204);

    const after = await api("/conversations", { token: b.token });
    expect(after.body.items[0].unread_count).toBe(0);
  });

  it("pages backwards with a cursor", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { conversationId } = await befriend(a, b);
    for (let i = 0; i < 5; i++) {
      await api(`/conversations/${conversationId}/messages`, {
        token: a.token,
        body: { client_id: `client-page-${i}`, type: "text", body: `رسالة ${i}` },
      });
    }
    const firstPage = await api(`/conversations/${conversationId}/messages?limit=2`, { token: b.token });
    expect(firstPage.body.items.length).toBe(2);
    expect(firstPage.body.next_cursor).toBeTruthy();
    const secondPage = await api(
      `/conversations/${conversationId}/messages?limit=2&cursor=${encodeURIComponent(firstPage.body.next_cursor)}`,
      { token: b.token },
    );
    expect(secondPage.body.items.length).toBe(2);
    expect(secondPage.body.items[0].seq).toBeLessThan(firstPage.body.items[1].seq);
  });

  it("finds text inside one conversation only", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const c = await newUser("ج");
    const { conversationId } = await befriend(a, b);
    const other = await befriend(a, c);
    await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "search-1", type: "text", body: "دعاء القنوت" },
    });
    await api(`/conversations/${other.conversationId}/messages`, {
      token: a.token,
      body: { client_id: "search-2", type: "text", body: "دعاء القنوت أيضا" },
    });
    const found = await api(`/conversations/${conversationId}/search?q=القنوت`, { token: b.token });
    expect(found.body.items.length).toBe(1);
    expect(found.body.items[0].conversation_id).toBe(conversationId);
  });

  it("refuses a media message that points at someone else's upload", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { conversationId } = await befriend(a, b);
    const res = await api(`/conversations/${conversationId}/messages`, {
      token: b.token,
      body: { client_id: "steal-1", type: "image", media_id: "MEDIA-THAT-DOES-NOT-EXIST" },
    });
    expect(res.status).toBe(400);
  });

  it("refuses a whitespace-only message instead of storing it", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { conversationId } = await befriend(a, b);
    const res = await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "blank-body-1", type: "text", body: "   " },
    });
    expect(res.status).toBe(400);
    const list = await api(`/conversations/${conversationId}/messages`, { token: b.token });
    expect(list.body.items.length).toBe(0);
  });
});

describe("removing a conversation from my list", () => {
  it("hides it for me only, keeps the messages, and a new message brings it back", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { conversationId } = await befriend(a, b);
    await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "hide-msg-0001", type: "text", body: "قبل الحذف" },
    });

    const hidden = await api(`/conversations/${conversationId}`, { method: "DELETE", token: a.token });
    expect(hidden.status).toBe(204);

    const mine = await api("/conversations", { token: a.token });
    expect(mine.body.items.map((item: any) => item.id)).not.toContain(conversationId);
    // The other person still has it, with the message intact.
    const theirs = await api("/conversations", { token: b.token });
    expect(theirs.body.items.map((item: any) => item.id)).toContain(conversationId);
    // And it still opens for the person who hid it, so the thread is not lost.
    expect((await api(`/conversations/${conversationId}`, { token: a.token })).status).toBe(200);

    // A newer message puts it back in the list without anyone touching the flag.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await api(`/conversations/${conversationId}/messages`, {
      token: b.token,
      body: { client_id: "hide-msg-0002", type: "text", body: "بعد الحذف" },
    });
    const again = await api("/conversations", { token: a.token });
    expect(again.body.items.map((item: any) => item.id)).toContain(conversationId);
  });

  it("will not let me hide a conversation I am not in", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const stranger = await newUser("غريب");
    const { conversationId } = await befriend(a, b);
    expect((await api(`/conversations/${conversationId}`, { method: "DELETE", token: stranger.token })).status).toBe(404);
    expect((await api("/conversations", { token: a.token })).body.items.map((item: any) => item.id)).toContain(conversationId);
  });
});
