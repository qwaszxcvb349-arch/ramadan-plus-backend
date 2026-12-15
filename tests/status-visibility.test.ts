import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { api, befriend, newUser } from "./helpers";

const db = () => env.DB;
const now = () => new Date().toISOString();

async function post(user: { token: string }, text = "حالة") {
  const res = await api("/statuses", { token: user.token, body: { kind: "text", body: text } });
  expect(res.status).toBe(201);
  return res.body as { id: string };
}

async function setVisibility(user: { token: string }, visibility: string, list?: string[]) {
  const res = await api("/me/settings", {
    method: "PATCH",
    token: user.token,
    body: list ? { status_visibility: visibility, status_visibility_list: list } : { status_visibility: visibility },
  });
  expect(res.status).toBe(200);
  return res.body;
}

describe("who may see a status", () => {
  it("keeps friends working, and makes nobody mean nobody", async () => {
    const owner = await newUser("صاحب");
    const friend = await newUser("صديق");
    await befriend(owner, friend);
    await post(owner);

    const visible = await api("/statuses", { token: friend.token });
    expect(visible.body.items.some((i: any) => i.user.id === owner.id)).toBe(true);

    // "nobody" was stored but never enforced; a friend saw the status anyway. Now it is enforced.
    await setVisibility(owner, "nobody");
    const hidden = await api("/statuses", { token: friend.token });
    expect(hidden.body.items.some((i: any) => i.user.id === owner.id)).toBe(false);
    const direct = await api(`/statuses/${owner.id}`, { token: friend.token });
    expect(direct.status).toBe(404);
    // The owner still sees their own.
    const mine = await api("/statuses", { token: owner.token });
    expect(mine.body.items.some((i: any) => i.user.id === owner.id)).toBe(true);
  });

  it("friends_except hides from the excluded friend and nobody else", async () => {
    const owner = await newUser("صاحب");
    const kept = await newUser("مقبول");
    const excluded = await newUser("مستثنى");
    await befriend(owner, kept);
    await befriend(owner, excluded);
    const status = await post(owner);

    const saved = await setVisibility(owner, "friends_except", [excluded.id]);
    expect(saved.status_visibility).toBe("friends_except");
    expect(saved.status_visibility_list).toEqual([excluded.id]);

    const keptList = await api("/statuses", { token: kept.token });
    expect(keptList.body.items.some((i: any) => i.user.id === owner.id)).toBe(true);

    const excludedList = await api("/statuses", { token: excluded.token });
    expect(excludedList.body.items.some((i: any) => i.user.id === owner.id)).toBe(false);
    // The excluded person cannot reach it directly either, and cannot record a view on it.
    expect((await api(`/statuses/${owner.id}`, { token: excluded.token })).status).toBe(404);
    expect((await api(`/statuses/${status.id}/seen`, { method: "POST", token: excluded.token })).status).toBe(404);
  });

  it("only shows the allow list, including people who are not friends", async () => {
    const owner = await newUser("صاحب");
    const allowedStranger = await newUser("مسموح");
    const friend = await newUser("صديق");
    await befriend(owner, friend);
    await post(owner);
    await setVisibility(owner, "only", [allowedStranger.id]);

    const stranger = await api("/statuses", { token: allowedStranger.token });
    expect(stranger.body.items.some((i: any) => i.user.id === owner.id)).toBe(true);

    const friendList = await api("/statuses", { token: friend.token });
    expect(friendList.body.items.some((i: any) => i.user.id === owner.id)).toBe(false);
    expect((await api(`/statuses/${owner.id}`, { token: friend.token })).status).toBe(404);
  });

  it("clears the list when the mode stops being a list mode, and drops ids that are not accounts", async () => {
    const owner = await newUser("صاحب");
    const other = await newUser("آخر");
    const withList = await setVisibility(owner, "only", [other.id, "not-a-user"]);
    // A typo is not a 500: an id that is not an account simply is not on the list.
    expect(withList.status_visibility_list).toEqual([other.id]);
    const cleared = await setVisibility(owner, "friends");
    expect(cleared.status_visibility_list).toEqual([]);
    const read = await api("/me/settings", { token: owner.token });
    expect(read.body.status_visibility).toBe("friends");
    expect(read.body.status_visibility_list).toEqual([]);
  });
});

describe("who saw my status", () => {
  it("lists viewers newest first, only for the owner, and pages with a cursor", async () => {
    const owner = await newUser("صاحب");
    const a = await newUser("أ");
    const b = await newUser("ب");
    const c = await newUser("ج");
    for (const u of [a, b, c]) await befriend(owner, u);
    const status = await post(owner);
    // Views written directly so their times are controlled: the route's order is what is under test.
    const times = ["2026-12-15T08:00:00.000Z", "2026-12-15T08:01:00.000Z", "2026-12-15T08:02:00.000Z"];
    for (const [i, u] of [a, b, c].entries()) {
      await db()
        .prepare(`INSERT INTO status_views (status_id, viewer_id, seen_at) VALUES (?, ?, ?)`)
        .bind(status.id, u.id, times[i])
        .run();
    }

    const first = await api(`/statuses/${status.id}/viewers?limit=2`, { token: owner.token });
    expect(first.status).toBe(200);
    expect(first.body.items.map((i: any) => i.user.id)).toEqual([c.id, b.id]);
    expect(first.body.items[0].seen_at).toBe(times[2]);
    expect(first.body.next_cursor).toBeTruthy();

    const second = await api(`/statuses/${status.id}/viewers?limit=2&cursor=${encodeURIComponent(first.body.next_cursor)}`, {
      token: owner.token,
    });
    expect(second.body.items.map((i: any) => i.user.id)).toEqual([a.id]);
    expect(second.body.next_cursor).toBeNull();

    // Nobody else may read the audience, and a bad cursor is refused rather than silently ignored.
    expect((await api(`/statuses/${status.id}/viewers`, { token: a.token })).status).toBe(404);
    expect((await api(`/statuses/${status.id}/viewers?cursor=notacursor`, { token: owner.token })).status).toBe(400);
  });

  it("is a 404 for a status that has expired, and does not count the owner as a viewer", async () => {
    const owner = await newUser("صاحب");
    const friend = await newUser("صديق");
    await befriend(owner, friend);
    const status = await post(owner);
    await api(`/statuses/${status.id}/seen`, { method: "POST", token: friend.token });
    await api(`/statuses/${status.id}/seen`, { method: "POST", token: owner.token });

    const viewers = await api(`/statuses/${status.id}/viewers`, { token: owner.token });
    expect(viewers.body.items.map((i: any) => i.user.id)).toEqual([friend.id]);

    await db().prepare(`UPDATE statuses SET expires_at = ? WHERE id = ?`).bind("2000-01-01T00:00:00.000Z", status.id).run();
    const gone = await api(`/statuses/${status.id}/viewers`, { token: owner.token });
    expect(gone.status).toBe(404);
  });
});
