import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { api, befriend, newUser } from "./helpers";

const png = () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

async function uploadSealed(token: string, viewOnce = true, kind = "image") {
  const form = new FormData();
  form.append("kind", kind);
  if (viewOnce) form.append("view_once", "true");
  form.append("file", new File([png()], "shot.png", { type: "image/png" }));
  return api("/media", { token, form });
}

/** Two friends, a sealed photo sent by `sender`, and the message id. */
async function sealedMessage() {
  const sender = await newUser("مرسل");
  const recipient = await newUser("مستلم");
  const { conversationId } = await befriend(sender, recipient);
  const up = await uploadSealed(sender.token);
  expect(up.status).toBe(201);
  expect(up.body.url).toBe(null);
  const sent = await api(`/conversations/${conversationId}/messages`, {
    token: sender.token,
    body: { client_id: `vo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, type: "image", media_id: up.body.id, view_once: true },
  });
  return { sender, recipient, conversationId, mediaId: up.body.id as string, message: sent };
}

describe("the once-types", () => {
  it("seals at upload from the kind alone, with no view_once flag", async () => {
    const sender = await newUser("مرسل");
    const up = await uploadSealed(sender.token, false, "image_once");
    expect(up.status).toBe(201);
    expect(up.body.view_once).toBe(true);
    expect(up.body.kind).toBe("image");
    expect(up.body.url).toBe(null);
    const row = await env.DB.prepare(`SELECT view_once_state, kind FROM media WHERE id = ?`).bind(up.body.id).first<any>();
    expect(row.view_once_state).toBe("sealed");
    expect(row.kind).toBe("image");
  });

  it("carries the type through the thread, so the bubble kind is the sealed kind", async () => {
    const sender = await newUser("مرسل");
    const recipient = await newUser("مستلم");
    const { conversationId } = await befriend(sender, recipient);
    const up = await uploadSealed(sender.token, false, "image_once");
    const sent = await api(`/conversations/${conversationId}/messages`, {
      token: sender.token,
      body: { client_id: "once-type-1", type: "image_once", media_id: up.body.id },
    });
    expect(sent.status).toBe(201);
    expect(sent.body.type).toBe("image_once");
    expect(sent.body.view_once.state).toBe("unopened");

    // The recipient's copy of the thread says the same thing: type copied, not re-labelled.
    const thread = await api(`/conversations/${conversationId}/messages`, { token: recipient.token });
    const seen = thread.body.items.find((m: any) => m.id === sent.body.id);
    expect(seen.type).toBe("image_once");
    expect(seen.view_once.can_open).toBe(true);

    // And opening it still goes through the one grant, then the bytes are gone.
    const opened = await api(`/messages/${sent.body.id}/view-once/open`, { method: "POST", token: recipient.token });
    expect(opened.status).toBe(200);
    expect((await api(`/messages/${sent.body.id}/view-once/open`, { method: "POST", token: recipient.token })).status).toBe(410);
  });

  it("refuses an once-type wrapped around the other kind of file", async () => {
    const sender = await newUser("مرسل");
    const recipient = await newUser("مستلم");
    const { conversationId } = await befriend(sender, recipient);
    const up = await uploadSealed(sender.token, false, "image_once");
    const sent = await api(`/conversations/${conversationId}/messages`, {
      token: sender.token,
      body: { client_id: "once-mismatch-1", type: "video_once", media_id: up.body.id },
    });
    expect(sent.status).toBe(422);
    expect(sent.body.error.code).toBe("view_once_type_mismatch");
  });
});

describe("view-once media", () => {
  it("sends, and the message carries the flag with a 14-day expiry", async () => {
    const { message, recipient, conversationId } = await sealedMessage();
    expect(message.status).toBe(201);
    expect(message.body.view_once.state).toBe("unopened");
    expect(message.body.view_once.can_open).toBe(false); // the sender may never open their own
    expect(message.body.view_once.receipt).toBe(null);
    const days = (new Date(message.body.view_once.expires_at).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(13.9);
    expect(days).toBeLessThan(14.1);

    // The recipient sees it as openable, and the file itself is not on the normal route.
    const read = await api(`/conversations/${conversationId}/messages`, { token: recipient.token });
    const mine = read.body.items.find((m: any) => m.id === message.body.id);
    expect(mine.view_once.can_open).toBe(true);
    // A sealed message carries no media url at all: the grant from opening it is the only way in,
    // and handing out a normal link would be a second way in that the seal does not cover.
    expect(mine.media.url).toBe(null);
  });

  it("refuses the sender's own open, and serves the recipient exactly once", async () => {
    const { sender, recipient, mediaId, message } = await sealedMessage();

    const mine = await api(`/messages/${message.body.id}/view-once/open`, { method: "POST", token: sender.token, body: {} });
    expect(mine.status).toBe(403);
    expect(mine.body.error.code).toBe("view_once_sender_cannot_open");

    const opened = await api(`/messages/${message.body.id}/view-once/open`, { method: "POST", token: recipient.token, body: {} });
    expect(opened.status).toBe(200);
    expect(opened.body.url).toContain(`/v1/view-once/${opened.body.grant}`);

    // The normal route never serves it, for the recipient or the owner.
    expect((await api(`/media/${mediaId}`, { token: recipient.token })).body.error.code).toBe("view_once_no_direct_access");
    expect((await api(`/media/${mediaId}`, { token: sender.token })).body.error.code).toBe("view_once_no_direct_access");

    const bytes = await api(`/view-once/${opened.body.grant}`);
    expect(bytes.status).toBe(200);
    const again = await api(`/view-once/${opened.body.grant}`);
    expect(again.status).toBe(410);
    expect(again.body.error.code).toBe("view_once_grant_used");

    // And a second open of the message mints nothing.
    const second = await api(`/messages/${message.body.id}/view-once/open`, { method: "POST", token: recipient.token, body: {} });
    expect(second.status).toBe(410);
    expect(second.body.error.code).toBe("view_once_already_opened");
  });

  it("tells the sender it was opened when receipts are on, and nothing when they are off", async () => {
    const { sender, recipient, conversationId, message } = await sealedMessage();
    await api(`/messages/${message.body.id}/view-once/open`, { method: "POST", token: recipient.token, body: {} });

    const shown = await api(`/conversations/${conversationId}/messages`, { token: sender.token });
    const opened = shown.body.items.find((m: any) => m.id === message.body.id);
    expect(opened.view_once.state).toBe("opened");
    expect(opened.view_once.receipt.opened_by).toEqual([recipient.id]);

    // Same opening, but this time the recipient keeps receipts off: the file is still gone, and the
    // sender's row does not flip.
    const second = await sealedMessage();
    await api("/me/settings", { method: "PATCH", token: second.recipient.token, body: { read_receipts: false } });
    const open = await api(`/messages/${second.message.body.id}/view-once/open`, {
      method: "POST",
      token: second.recipient.token,
      body: {},
    });
    expect(open.status).toBe(200);
    const quiet = await api(`/conversations/${second.conversationId}/messages`, { token: second.sender.token });
    const row = quiet.body.items.find((m: any) => m.id === second.message.body.id);
    expect(row.view_once.state).toBe("unopened");
    expect(row.view_once.receipt).toBe(null);
    // The bytes are gone all the same.
    expect((await api(`/media/${second.mediaId}`, { token: second.recipient.token })).body.error.code).toBe(
      "view_once_no_direct_access",
    );
  });

  it("refuses an expired item, and the sweep marks it", async () => {
    const { recipient, message, mediaId } = await sealedMessage();
    const past = new Date(Date.now() - 60_000).toISOString();
    await env.DB.prepare(`UPDATE media SET view_once_expires_at = ? WHERE id = ?`).bind(past, mediaId).run();

    const open = await api(`/messages/${message.body.id}/view-once/open`, { method: "POST", token: recipient.token, body: {} });
    expect(open.status).toBe(410);
    expect(open.body.error.code).toBe("view_once_expired");
    const state = await env.DB.prepare(`SELECT view_once_state FROM media WHERE id = ?`).bind(mediaId).first<any>();
    expect(state.view_once_state).toBe("expired");
  });

  it("refuses a sticker, a file that was not sealed, and a sealed file sent as ordinary", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { conversationId } = await befriend(a, b);

    const sticker = await uploadSealed(a.token, true, "sticker");
    expect(sticker.status).toBe(422);
    expect(sticker.body.error.code).toBe("view_once_unsupported_type");

    const plain = await uploadSealed(a.token, false);
    const asViewOnce = await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "vo-plain-1", type: "image", media_id: plain.body.id, view_once: true },
    });
    expect(asViewOnce.status).toBe(422);
    expect(asViewOnce.body.error.code).toBe("view_once_media_not_sealed");

    const sealed = await uploadSealed(a.token, true);
    const asOrdinary = await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "vo-sealed-1", type: "image", media_id: sealed.body.id },
    });
    expect(asOrdinary.status).toBe(422);
    expect(asOrdinary.body.error.code).toBe("view_once_required");
  });

  it("strips the media from a quote of a view-once message", async () => {
    const { sender, recipient, conversationId, message } = await sealedMessage();
    await api(`/messages/${message.body.id}/view-once/open`, { method: "POST", token: recipient.token, body: {} });
    const reply = await api(`/conversations/${conversationId}/messages`, {
      token: recipient.token,
      body: { client_id: "vo-reply-1", type: "text", body: "شوفت الصورة", reply_to_message_id: message.body.id },
    });
    expect(reply.status).toBe(201);
    expect(reply.body.reply_to.view_once).toBe(true);
    expect(reply.body.reply_to.media.id).toBeUndefined();
    expect(reply.body.reply_to.media.url).toBeUndefined();
    expect(reply.body.reply_to.media.mime_type).toBe("image/png");
  });
});
