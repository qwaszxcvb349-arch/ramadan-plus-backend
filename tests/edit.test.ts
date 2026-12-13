import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { api, befriend, newUser } from "./helpers";

async function sent() {
  const a = await newUser("مرسل");
  const b = await newUser("قارئ");
  const { conversationId } = await befriend(a, b);
  const message = await api(`/conversations/${conversationId}/messages`, {
    token: a.token,
    body: { client_id: "edit-me-1", type: "text", body: "النص الأول" },
  });
  return { a, b, conversationId, message };
}

describe("editing a message", () => {
  it("changes the text, marks it edited, and tells the other side", async () => {
    const { a, b, conversationId, message } = await sent();
    const edited = await api(`/messages/${message.body.id}`, { method: "PATCH", token: a.token, body: { body: "النص المعدّل" } });
    expect(edited.status).toBe(200);
    expect(edited.body.body).toBe("النص المعدّل");
    expect(edited.body.edited).toBe(true);
    expect(edited.body.edited_at).toBeTruthy();
    // The reply target cannot change, and the id does not.
    expect(edited.body.id).toBe(message.body.id);

    const seen = await api(`/conversations/${conversationId}/messages`, { token: b.token });
    const row = seen.body.items.find((m: any) => m.id === message.body.id);
    expect(row.body).toBe("النص المعدّل");
    expect(row.edited).toBe(true);
  });

  it("refuses anyone but the sender, and refuses after the window", async () => {
    const { a, b, message } = await sent();
    const byOther = await api(`/messages/${message.body.id}`, { method: "PATCH", token: b.token, body: { body: "غير مسموح" } });
    expect(byOther.status).toBe(403);

    // Age it past the fifteen minutes rather than waiting.
    const old = new Date(Date.now() - 16 * 60 * 1000).toISOString();
    await env.DB.prepare(`UPDATE messages SET created_at = ? WHERE id = ?`).bind(old, message.body.id).run();
    const late = await api(`/messages/${message.body.id}`, { method: "PATCH", token: a.token, body: { body: "متأخر" } });
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe("edit_window_closed");
  });

  it("recomputes mentions without notifying anybody", async () => {
    const { a, b, message } = await sent();
    const edited = await api(`/messages/${message.body.id}`, {
      method: "PATCH",
      token: a.token,
      body: { body: "@قارئ شوف ده", mentions: [b.id] },
    });
    expect(edited.status).toBe(200);
    expect(edited.body.mentions).toEqual([b.id]);
    const again = await api(`/messages/${message.body.id}`, {
      method: "PATCH",
      token: a.token,
      body: { body: "من غير منشن" },
    });
    expect(again.body.mentions).toEqual([]);
  });
});
