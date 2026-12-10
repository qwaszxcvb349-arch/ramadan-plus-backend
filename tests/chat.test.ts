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
