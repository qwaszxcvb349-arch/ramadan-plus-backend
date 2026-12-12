import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { api, befriend, newUser } from "./helpers";

const png = () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

async function upload(token: string) {
  const form = new FormData();
  form.append("kind", "image");
  form.append("file", new File([png()], "avatar.png", { type: "image/png" }));
  return api("/media", { token, form });
}

describe("a profile picture, end to end", () => {
  it("uploads, sets it, serves it, and takes it down again", async () => {
    const user = await newUser("أ");
    const upload1 = await upload(user.token);
    expect(upload1.status).toBe(201);
    const mediaId = upload1.body.id as string;

    const set = await api("/me", { method: "PATCH", token: user.token, body: { avatar_media_id: mediaId } });
    expect(set.status).toBe(200);
    expect(set.body.avatar_url).toContain(mediaId);
    expect((await api(`/media/${mediaId}`, { token: user.token })).status).toBe(200);

    const removed = await api(`/media/${mediaId}`, { method: "DELETE", token: user.token });
    expect(removed.status).toBe(204);

    // The picture is gone from storage and the profile no longer points at it.
    expect((await api(`/media/${mediaId}`, { token: user.token })).status).toBe(404);
    const me = await api("/me", { token: user.token });
    expect(me.body.avatar_url).toBeNull();
  });

  it("refuses to delete a file that is part of a message", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { conversationId } = await befriend(a, b);
    const up = await upload(a.token);
    const mediaId = up.body.id as string;
    await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "media-message-1", type: "image", media_id: mediaId },
    });
    const removed = await api(`/media/${mediaId}`, { method: "DELETE", token: a.token });
    expect(removed.status).toBe(409);
    expect((await api(`/media/${mediaId}`, { token: b.token })).status).toBe(200);
  });

  it("will not let one person delete another's file", async () => {
    const owner = await newUser("مالك");
    const other = await newUser("آخر");
    const up = await upload(owner.token);
    const removed = await api(`/media/${up.body.id}`, { method: "DELETE", token: other.token });
    expect(removed.status).toBe(404);
  });

  it("stops an account at its file count, and freeing one lets it upload again", async () => {
    const user = await newUser("أ");
    const now = new Date().toISOString();
    // The quota is 200 files by default; fill it directly so the test does not upload 200 times.
    const statements = Array.from({ length: 200 }, (_, i) =>
      env.DB.prepare(
        `INSERT INTO media (id, owner_id, kind, mime_type, byte_size, r2_key, created_at) VALUES (?, ?, 'image', 'image/png', 16, ?, ?)`,
      ).bind(`quota-${user.id}-${i}`, user.id, `media/${user.id}/quota-${i}`, now),
    );
    await env.DB.batch(statements);

    const blocked = await upload(user.token);
    expect(blocked.status).toBe(413);

    await env.DB.prepare(`DELETE FROM media WHERE id = ?`).bind(`quota-${user.id}-0`).run();
    const allowed = await upload(user.token);
    expect(allowed.status).toBe(201);
  });
});
