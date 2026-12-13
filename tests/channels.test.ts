import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { api, newUser } from "./helpers";

describe("channels", () => {
  it("creates a channel with a handle, and the owner is not a follower", async () => {
    const owner = await newUser("مالك");
    const created = await api("/channels", {
      token: owner.token,
      body: { name: "قناة التذكير", description: "آية كل صباح" },
    });
    expect(created.status).toBe(201);
    expect(created.body.my_role).toBe("owner");
    expect(created.body.following).toBe(false);
    expect(created.body.follower_count).toBe(0);
    expect(created.body.handle).toMatch(/^[a-z0-9_]{3,30}$/);
    expect(created.body.share_url).toContain(`/c/${created.body.handle}`);

    const named = await api("/channels", { token: owner.token, body: { name: "أخرى", handle: "daily" } });
    expect(named.status).toBe(201);
    expect(named.body.handle).toBe("daily");
    const again = await api("/channels", { token: owner.token, body: { name: "ثالثة", handle: "daily" } });
    expect(again.status).toBe(409);
    const bad = await api("/channels", { token: owner.token, body: { name: "رابعة", handle: "No Spaces" } });
    expect(bad.status).toBe(400);
  });

  it("follows, unfollows and mutes, and only the follower sees their own mute", async () => {
    const owner = await newUser("مالك");
    const reader = await newUser("قارئ");
    const created = await api("/channels", { token: owner.token, body: { name: "قناة", handle: "mute_me" } });
    const id = created.body.id;

    const own = await api(`/channels/${id}/follow`, { method: "POST", token: owner.token, body: {} });
    expect(own.status).toBe(409);

    const follow = await api(`/channels/${id}/follow`, { method: "POST", token: reader.token, body: {} });
    expect(follow.status).toBe(201);
    expect(follow.body).toEqual({ following: true, follower_count: 1 });
    const again = await api(`/channels/${id}/follow`, { method: "POST", token: reader.token, body: {} });
    expect(again.status).toBe(200);

    const mute = await api(`/channels/${id}/follow`, { method: "PATCH", token: reader.token, body: { muted: true } });
    expect(mute.status).toBe(200);
    expect(mute.body).toEqual({ following: true, muted: true });
    const asOwner = await api(`/channels/${id}`, { token: owner.token });
    expect(asOwner.body.muted).toBe(false); // the mute is the reader's own
    const asReader = await api(`/channels/${id}`, { token: reader.token });
    expect(asReader.body.muted).toBe(true);
    expect(asReader.body.my_role).toBe("follower");

    // Somebody who does not follow has no mute to set.
    const stranger = await newUser("غريب");
    const noFollow = await api(`/channels/${id}/follow`, { method: "PATCH", token: stranger.token, body: { muted: true } });
    expect(noFollow.status).toBe(404);

    const unfollow = await api(`/channels/${id}/follow`, { method: "DELETE", token: reader.token });
    expect(unfollow.status).toBe(204);
    const after = await api(`/channels/${id}`, { token: reader.token });
    expect(after.body.follower_count).toBe(0);
    expect(after.body.my_role).toBe("none");
  });

  it("resolves a handle to the channel, and hides a private one", async () => {
    const owner = await newUser("مالك");
    const stranger = await newUser("غريب");
    const created = await api("/channels", { token: owner.token, body: { name: "قناة", handle: "find_me" } });
    const byHandle = await api("/channels/by-handle/find_me", { token: stranger.token });
    expect(byHandle.status).toBe(200);
    expect(byHandle.body.id).toBe(created.body.id);

    await api(`/channels/${created.body.id}`, { method: "PATCH", token: owner.token, body: { visibility: "private" } });
    const hidden = await api("/channels/by-handle/find_me", { token: stranger.token });
    expect(hidden.status).toBe(404);
    const ownerStill = await api("/channels/by-handle/find_me", { token: owner.token });
    expect(ownerStill.status).toBe(200);
  });

  it("reports once per person, and answers a second report with the first id", async () => {
    const owner = await newUser("مالك");
    const reporter = await newUser("مبلّغ");
    const created = await api("/channels", { token: owner.token, body: { name: "قناة", handle: "report_me" } });
    const first = await api(`/channels/${created.body.id}/report`, {
      token: reporter.token,
      body: { reason: "spam", note: "منشورات مكررة" },
    });
    expect(first.status).toBe(201);
    expect(first.body.status).toBe("received");
    const second = await api(`/channels/${created.body.id}/report`, {
      token: reporter.token,
      body: { reason: "abuse" },
    });
    expect(second.status).toBe(200);
    expect(second.body.id).toBe(first.body.id);
    const rows = await env.DB.prepare(`SELECT COUNT(*) AS n FROM channel_reports WHERE channel_id = ?`)
      .bind(created.body.id)
      .first<{ n: number }>();
    expect(rows?.n).toBe(1);
  });

  it("posts, counts a view once per person, and reacts one emoji at a time", async () => {
    const owner = await newUser("مالك");
    const reader = await newUser("قارئ");
    const created = await api("/channels", { token: owner.token, body: { name: "قناة", handle: "post_here" } });
    const id = created.body.id;
    await api(`/channels/${id}/follow`, { method: "POST", token: reader.token, body: {} });

    const empty = await api(`/channels/${id}/posts`, { token: owner.token, body: {} });
    expect(empty.status).toBe(400);
    const byReader = await api(`/channels/${id}/posts`, { token: reader.token, body: { body: "من القارئ" } });
    expect(byReader.status).toBe(403);

    const post = await api(`/channels/${id}/posts`, { token: owner.token, body: { body: "السلام عليكم" } });
    expect(post.status).toBe(201);
    expect(post.body.view_count).toBe(0);
    expect(post.body.reactions).toEqual([]);

    const view1 = await api(`/channels/${id}/posts/${post.body.id}/view`, { method: "POST", token: reader.token, body: {} });
    expect(view1.body).toEqual({ view_count: 1, counted: true });
    const view2 = await api(`/channels/${id}/posts/${post.body.id}/view`, { method: "POST", token: reader.token, body: {} });
    expect(view2.body).toEqual({ view_count: 1, counted: false });
    const view3 = await api(`/channels/${id}/posts/${post.body.id}/view`, { method: "POST", token: owner.token, body: {} });
    expect(view3.body).toEqual({ view_count: 2, counted: true });

    const reacted = await api(`/channels/${id}/posts/${post.body.id}/reactions`, {
      method: "PUT",
      token: reader.token,
      body: { emoji: "🤲" },
    });
    expect(reacted.body.reactions).toEqual([{ emoji: "🤲", count: 1, mine: true }]);
    const changed = await api(`/channels/${id}/posts/${post.body.id}/reactions`, {
      method: "PUT",
      token: reader.token,
      body: { emoji: "❤️" },
    });
    expect(changed.body.reactions).toEqual([{ emoji: "❤️", count: 1, mine: true }]);
    const removed = await api(`/channels/${id}/posts/${post.body.id}/reactions`, { method: "DELETE", token: reader.token });
    expect(removed.body.reactions).toEqual([]);

    const feed = await api(`/channels/${id}/posts`, { token: reader.token });
    expect(feed.body.items.length).toBe(1);
    expect(feed.body.items[0].view_count).toBe(2);
  });

  it("lists my channels: owned first, then followed", async () => {
    const me = await newUser("أنا");
    const other = await newUser("آخر");
    const owned = await api("/channels", { token: me.token, body: { name: "قناتي", handle: "mine_one" } });
    const theirs = await api("/channels", { token: other.token, body: { name: "قناته", handle: "theirs_one" } });
    await api(`/channels/${theirs.body.id}/follow`, { method: "POST", token: me.token, body: {} });
    const list = await api("/channels", { token: me.token });
    expect(list.body.items.map((i: any) => i.id)).toEqual([owned.body.id, theirs.body.id]);
    expect(list.body.items[0].my_role).toBe("owner");
    expect(list.body.items[1].my_role).toBe("follower");
  });

  it("serves the page a copied link opens, and 404 for a private one", async () => {
    const owner = await newUser("مالك");
    const created = await api("/channels", { token: owner.token, body: { name: "قناة الرابط", handle: "link_page" } });
    const page = await SELF.fetch(`https://api.test/c/link_page`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("قناة الرابط");
    expect(html).toContain("link_page");
    const missing = await SELF.fetch(`https://api.test/c/nobody_here`);
    expect(missing.status).toBe(404);
    await api(`/channels/${created.body.id}`, { method: "PATCH", token: owner.token, body: { visibility: "private" } });
    const hidden = await SELF.fetch(`https://api.test/c/link_page`);
    expect(hidden.status).toBe(404);
  });
});
