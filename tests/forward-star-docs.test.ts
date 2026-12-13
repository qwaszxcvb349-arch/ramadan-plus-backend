import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { api, befriend, newUser } from "./helpers";

const pdf = () => new TextEncoder().encode("%PDF-1.7\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n");
const png = () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

async function documentUpload(token: string, name = "تقرير.pdf", bytes = pdf()) {
  const form = new FormData();
  form.append("kind", "document");
  form.append("file", new File([bytes], name, { type: "application/pdf" }));
  return api("/media", { token, form });
}

describe("forwarding", () => {
  it("marks the copy as forwarded and records where it came from", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const c = await newUser("ج");
    const { conversationId } = await befriend(a, b);
    const other = await befriend(a, c);
    const original = await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "fwd-source-1", type: "text", body: "كلام يستحق النقل" },
    });
    // b forwards a's message to their own chat with c.
    const target = await befriend(b, c);
    const forwarded = await api(`/messages/${original.body.id}/forward`, {
      method: "POST",
      token: b.token,
      body: { conversation_ids: [target.conversationId] },
    });
    expect(forwarded.status).toBe(201);
    const newId = forwarded.body.forwarded[0].message_id;
    const thread = await api(`/conversations/${target.conversationId}/messages`, { token: c.token });
    const copy = thread.body.items.find((m: any) => m.id === newId);
    expect(copy.forwarded).toBe(true);
    expect(copy.body).toBe("كلام يستحق النقل");
    expect(copy.forward_count).toBe(1);
    expect(other.conversationId).toBeTruthy();
  });

  it("refuses to forward a view-once message, and refuses a target the caller is not in", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const outsider = await newUser("غريب");
    const { conversationId } = await befriend(a, b);
    const form = new FormData();
    form.append("kind", "image");
    form.append("view_once", "true");
    form.append("file", new File([png()], "s.png", { type: "image/png" }));
    const sealed = await api("/media", { token: a.token, form });
    const sent = await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "fwd-viewonce-1", type: "image", media_id: sealed.body.id, view_once: true },
    });
    const refused = await api(`/messages/${sent.body.id}/forward`, {
      method: "POST",
      token: a.token,
      body: { conversation_ids: [conversationId] },
    });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("view_once_not_forwardable");

    const text = await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "fwd-text-1", type: "text", body: "عادي" },
    });
    const toOutsider = await befriend(a, outsider);
    void toOutsider;
    const stranger = await newUser("آخر");
    const strangerChat = await befriend(stranger, await newUser("آخر٢"));
    const refusedTarget = await api(`/messages/${text.body.id}/forward`, {
      method: "POST",
      token: a.token,
      body: { conversation_ids: [strangerChat.conversationId] },
    });
    expect(refusedTarget.status).toBe(404);
  });
});

describe("starred messages", () => {
  it("outlives the message, keeps the file readable, and lists from the snapshot", async () => {
    const a = await newUser("مرسل");
    const b = await newUser("نجم");
    const { conversationId } = await befriend(a, b);
    const form = new FormData();
    form.append("kind", "image");
    form.append("file", new File([png()], "p.png", { type: "image/png" }));
    const up = await api("/media", { token: a.token, form });
    const sent = await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "star-source-1", type: "image", media_id: up.body.id, body: "صورة" },
    });
    const starred = await api(`/messages/${sent.body.id}/star`, { method: "PUT", token: b.token });
    expect(starred.status).toBe(200);

    // The sender deletes it for themselves; the star still lists it and still serves the file.
    await api(`/messages/${sent.body.id}`, { method: "DELETE", token: a.token });
    const stars = await api("/stars", { token: b.token });
    expect(stars.status).toBe(200);
    const item = stars.body.items.find((s: any) => s.message_id === sent.body.id);
    expect(item.body).toBe("صورة");
    expect(item.media_url).toContain(up.body.id);
    expect((await api(`/media/${up.body.id}`, { token: b.token })).status).toBe(200);

    // Unstar, and it leaves the list.
    expect((await api(`/messages/${sent.body.id}/star`, { method: "DELETE", token: b.token })).status).toBe(204);
    const after = await api("/stars", { token: b.token });
    expect(after.body.items.find((s: any) => s.message_id === sent.body.id)).toBeUndefined();
  });
});

describe("documents", () => {
  it("uploads a PDF with its name, sends it, and downloads it as an attachment", async () => {
    const a = await newUser("مرسل");
    const b = await newUser("مستلم");
    const { conversationId } = await befriend(a, b);
    const up = await documentUpload(a.token, "تقرير.pdf");
    expect(up.status).toBe(201);
    expect(up.body.kind).toBe("document");
    expect(up.body.mime_type).toBe("application/pdf");
    expect(up.body.filename).toBe("تقرير.pdf");

    const sent = await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "doc-send-1", type: "document", media_id: up.body.id, body: "التقرير" },
    });
    expect(sent.status).toBe(201);
    expect(sent.body.media.filename).toBe("تقرير.pdf");

    const download = await api(`/media/${up.body.id}`, { token: b.token });
    expect(download.status).toBe(200);
  });

  it("refuses a document that is too big, and a document with no name", async () => {
    const a = await newUser("أ");
    const big = new Uint8Array(10 * 1024 * 1024 + 1);
    big.set([0x25, 0x50, 0x44, 0x46]);
    const tooBig = await documentUpload(a.token, "كبير.pdf", big);
    expect(tooBig.status).toBe(413);

    const form = new FormData();
    form.append("kind", "document");
    form.append("file", new File([pdf()], "", { type: "application/pdf" }));
    const noName = await api("/media", { token: a.token, form });
    expect(noName.status).toBe(400);
  });

  it("refuses a type that is not on the list", async () => {
    const a = await newUser("أ");
    const form = new FormData();
    form.append("kind", "document");
    form.append("file", new File([new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0x00, 0x00])], "binary", { type: "application/octet-stream" }));
    const refused = await api("/media", { token: a.token, form });
    expect(refused.status).toBe(415);
  });
});
