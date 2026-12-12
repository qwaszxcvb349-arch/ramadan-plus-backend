import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { purgeExpiredStatuses } from "../src/routes/statuses";
import { api, befriend, newUser } from "./helpers";

const png = () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

async function upload(token: string, purpose?: "message" | "status") {
  const form = new FormData();
  form.append("kind", "image");
  if (purpose) form.append("purpose", purpose);
  form.append("file", new File([png()], "status.png", { type: "image/png" }));
  return api("/media", { token, form });
}

const db = () => (env as unknown as Env).DB;

describe("statuses: posting", () => {
  it("posts a text status and returns it with its own expiry", async () => {
    const user = await newUser("أ");
    const posted = await api("/statuses", { token: user.token, body: { kind: "text", body: "  جمعة مباركة  " } });
    expect(posted.status).toBe(201);
    expect(posted.body.kind).toBe("text");
    // Trimmed on the way in, so what is read back is what was meant.
    expect(posted.body.body).toBe("جمعة مباركة");
    expect(posted.body.media_id).toBeNull();
    const created = Date.parse(posted.body.created_at);
    const expires = Date.parse(posted.body.expires_at);
    expect(expires - created).toBe(24 * 60 * 60 * 1000);
  });

  it("refuses a text status with no body, and an image status with no media", async () => {
    const user = await newUser("أ");
    const empty = await api("/statuses", { token: user.token, body: { kind: "text", body: "   " } });
    expect(empty.status).toBe(400);
    const noMedia = await api("/statuses", { token: user.token, body: { kind: "image" } });
    expect(noMedia.status).toBe(400);
  });

  it("posts an image status from a file uploaded with purpose=status", async () => {
    const user = await newUser("أ");
    const up = await upload(user.token, "status");
    expect(up.status).toBe(201);
    // The upload itself is written with an expiry, which is what makes the bytes go with the status.
    expect(up.body.expires_at).toBeTruthy();

    const posted = await api("/statuses", {
      token: user.token,
      body: { kind: "image", media_id: up.body.id },
    });
    expect(posted.status).toBe(201);
    expect(posted.body.media_id).toBe(up.body.id);
    expect(posted.body.media_url).toContain(up.body.id);
  });

  it("refuses an image status built on a file uploaded for a message", async () => {
    const user = await newUser("أ");
    const up = await upload(user.token);
    expect(up.body.expires_at).toBeNull();
    const posted = await api("/statuses", {
      token: user.token,
      body: { kind: "image", media_id: up.body.id },
    });
    expect(posted.status).toBe(400);
    expect(posted.body.error.fields.media_id).toContain("purpose=status");
  });

  it("will not post someone else's file as a status", async () => {
    const owner = await newUser("مالك");
    const other = await newUser("آخر");
    const up = await upload(owner.token, "status");
    const posted = await api("/statuses", { token: other.token, body: { kind: "image", media_id: up.body.id } });
    expect(posted.status).toBe(400);
  });
});

describe("statuses: who sees them", () => {
  it("shows a friend's status to a friend and hides it from a stranger", async () => {
    const a = await newUser("أ");
    const friend = await newUser("صديق");
    const stranger = await newUser("غريب");
    await befriend(a, friend);
    const posted = await api("/statuses", { token: a.token, body: { kind: "text", body: "مرحبا" } });
    const id = posted.body.id as string;

    const friendFeed = await api("/statuses", { token: friend.token });
    expect(friendFeed.status).toBe(200);
    const mine = friendFeed.body.items.find((item: any) => item.user?.id === a.id);
    expect(mine).toBeTruthy();
    expect(mine.statuses.map((s: any) => s.id)).toContain(id);
    expect(mine.unseen_count).toBe(1);

    // A stranger sees nothing, and cannot read the author's list or the status itself.
    const strangerFeed = await api("/statuses", { token: stranger.token });
    expect(strangerFeed.body.items).toHaveLength(0);
    expect((await api(`/statuses/${a.id}`, { token: stranger.token })).status).toBe(404);
    expect((await api(`/statuses/${id}/seen`, { method: "POST", token: stranger.token, body: {} })).status).toBe(404);
  });

  it("hides a status once either side has blocked the other, friendship or not", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    await befriend(a, b);
    await api("/statuses", { token: a.token, body: { kind: "text", body: "قبل الحجب" } });
    expect((await api(`/statuses/${a.id}`, { token: b.token })).status).toBe(200);

    await api("/blocks", { token: a.token, body: { user_id: b.id } });
    expect((await api(`/statuses/${a.id}`, { token: b.token })).status).toBe(404);
    const feed = await api("/statuses", { token: b.token });
    expect(feed.body.items).toHaveLength(0);
  });

  it("puts my own statuses first in the feed", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    await befriend(a, b);
    await api("/statuses", { token: b.token, body: { kind: "text", body: "من ب" } });
    await api("/statuses", { token: a.token, body: { kind: "text", body: "من أ" } });
    const feed = await api("/statuses", { token: a.token });
    expect(feed.body.items[0].user.id).toBe(a.id);
    // My own status is never counted as unseen for me.
    expect(feed.body.items[0].unseen_count).toBe(0);
  });
});

describe("statuses: seen and delete", () => {
  it("counts a friend's view once, however many times they mark it", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    await befriend(a, b);
    const posted = await api("/statuses", { token: a.token, body: { kind: "text", body: "شاهدني" } });
    const id = posted.body.id as string;

    const first = await api(`/statuses/${id}/seen`, { method: "POST", token: b.token, body: {} });
    expect(first.status).toBe(204);
    const again = await api(`/statuses/${id}/seen`, { method: "POST", token: b.token, body: {} });
    expect(again.status).toBe(204);

    const mine = await api(`/statuses/${a.id}`, { token: a.token });
    expect(mine.body.items[0].seen_count).toBe(1);
    expect(mine.body.items[0].seen).toBe(false);

    const theirs = await api(`/statuses/${a.id}`, { token: b.token });
    expect(theirs.body.items[0].seen).toBe(true);
  });

  it("does not count the owner looking at their own status", async () => {
    const a = await newUser("أ");
    const posted = await api("/statuses", { token: a.token, body: { kind: "text", body: "أنا" } });
    await api(`/statuses/${posted.body.id}/seen`, { method: "POST", token: a.token, body: {} });
    const mine = await api(`/statuses/${a.id}`, { token: a.token });
    expect(mine.body.items[0].seen_count).toBe(0);
  });

  it("deletes my own status and its bytes, and refuses someone else's", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    await befriend(a, b);
    const up = await upload(a.token, "status");
    const posted = await api("/statuses", { token: a.token, body: { kind: "image", media_id: up.body.id } });
    const id = posted.body.id as string;

    expect((await api(`/statuses/${id}`, { method: "DELETE", token: b.token })).status).toBe(404);
    expect((await api(`/media/${up.body.id}`, { token: a.token })).status).toBe(200);

    expect((await api(`/statuses/${id}`, { method: "DELETE", token: a.token })).status).toBe(204);
    expect((await api(`/media/${up.body.id}`, { token: a.token })).status).toBe(404);
    const feed = await api(`/statuses/${a.id}`, { token: a.token });
    expect(feed.body.items).toHaveLength(0);
  });
});

describe("statuses: expiry", () => {
  async function insertExpired(userId: string) {
    const id = `expired-${Math.random().toString(36).slice(2)}`;
    const past = new Date(Date.now() - 60_000).toISOString();
    await db()
      .prepare(`INSERT INTO statuses (id, user_id, kind, body, media_id, created_at, expires_at) VALUES (?, ?, 'text', ?, NULL, ?, ?)`)
      .bind(id, userId, "قديم", past, past)
      .run();
    return id;
  }

  it("stops showing a status the moment it expires, without waiting for the cleanup", async () => {
    const a = await newUser("أ");
    const live = await api("/statuses", { token: a.token, body: { kind: "text", body: "الآن" } });
    const expired = await insertExpired(a.id);

    const feed = await api(`/statuses/${a.id}`, { token: a.token });
    const ids = feed.body.items.map((item: any) => item.id);
    expect(ids).toContain(live.body.id);
    expect(ids).not.toContain(expired);
    // And it is not something a friend can mark seen either.
    expect((await api(`/statuses/${expired}/seen`, { method: "POST", token: a.token, body: {} })).status).toBe(404);
  });

  it("purges expired rows and leaves the live ones alone", async () => {
    const a = await newUser("أ");
    const live = await api("/statuses", { token: a.token, body: { kind: "text", body: "باقي" } });
    const expired = await insertExpired(a.id);

    const purged = await purgeExpiredStatuses(env as unknown as Env);
    expect(purged).toBeGreaterThanOrEqual(1);

    const row = await db().prepare(`SELECT id FROM statuses WHERE id = ?`).bind(expired).first();
    expect(row).toBeNull();
    const kept = await db().prepare(`SELECT id FROM statuses WHERE id = ?`).bind(live.body.id).first();
    expect(kept).not.toBeNull();
  });

  it("takes the media row and the stored bytes of an expired image status", async () => {
    const a = await newUser("أ");
    const up = await upload(a.token, "status");
    const posted = await api("/statuses", { token: a.token, body: { kind: "image", media_id: up.body.id } });
    const id = posted.body.id as string;
    // Push it into the past rather than waiting a day.
    await db().prepare(`UPDATE statuses SET expires_at = ? WHERE id = ?`).bind(new Date(Date.now() - 1000).toISOString(), id).run();

    await purgeExpiredStatuses(env as unknown as Env);

    expect(await db().prepare(`SELECT id FROM statuses WHERE id = ?`).bind(id).first()).toBeNull();
    expect(await db().prepare(`SELECT id FROM media WHERE id = ?`).bind(up.body.id).first()).toBeNull();
    expect((await api(`/media/${up.body.id}`, { token: a.token })).status).toBe(404);
  });
});
