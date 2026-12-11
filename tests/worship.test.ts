import { describe, expect, it } from "vitest";
import { api, newUser } from "./helpers";

describe("daily deeds", () => {
  it("materialises 30 deeds for today, stable across calls", async () => {
    const user = await newUser("أ");
    const first = await api("/daily/today", { token: user.token });
    expect(first.status).toBe(200);
    expect(first.body.items.length).toBe(30);
    const second = await api("/daily/today", { token: user.token });
    expect(second.body.items.map((i: any) => i.deed_id)).toEqual(first.body.items.map((i: any) => i.deed_id));
  });

  it("credits a completed deed once", async () => {
    const user = await newUser("أ");
    const today = await api("/daily/today", { token: user.token });
    const assignmentId = today.body.items[0].assignment_id;
    const first = await api(`/daily/${assignmentId}/complete`, { method: "POST", token: user.token, body: {} });
    expect(first.body.points_awarded).toBe(15);
    const second = await api(`/daily/${assignmentId}/complete`, { method: "POST", token: user.token, body: {} });
    expect(second.body.points_awarded).toBe(0);
    const summary = await api("/points", { token: user.token });
    expect(summary.body.balance).toBe(15);
  });

  it("swaps an unfinished deed for one that is not in today's set", async () => {
    const user = await newUser("أ");
    const today = await api("/daily/today", { token: user.token });
    const before = today.body.items.map((i: any) => i.deed_id);
    const swapped = await api("/daily/request-extra", { method: "POST", token: user.token, body: {} });
    expect(swapped.status).toBe(200);
    expect(before.includes(swapped.body.deed_id)).toBe(false);
  });
});

describe("Fajr records", () => {
  it("records one day once, awards 25 points, and reports a streak", async () => {
    const user = await newUser("أ");
    // Two consecutive past days, computed so the test cannot collide with a hardcoded date.
    const day = (offset: number) => new Date(Date.now() - offset * 86400000).toISOString().slice(0, 10);
    const yesterday = day(1);
    const dayBefore = day(2);
    const first = await api("/fajr/records", { token: user.token, body: { date: dayBefore } });
    expect(first.status).toBe(201);
    expect(first.body.points_awarded).toBe(25);
    const again = await api("/fajr/records", { token: user.token, body: { date: dayBefore } });
    expect(again.body.duplicate).toBe(true);
    expect(again.body.points_awarded).toBe(0);

    await api("/fajr/records", { token: user.token, body: { date: yesterday } });
    const summary = await api("/fajr/summary", { token: user.token });
    expect(summary.body.total_days).toBeGreaterThanOrEqual(2);
    expect(summary.body.streak_days).toBeGreaterThanOrEqual(2);
  });

  it("refuses a future date", async () => {
    const user = await newUser("أ");
    const res = await api("/fajr/records", { token: user.token, body: { date: "2099-01-01" } });
    expect(res.status).toBe(400);
  });
});

describe("Quran progress", () => {
  it("keeps the newest client timestamp and ignores a stale device", async () => {
    const user = await newUser("أ");
    await api("/quran/progress", {
      method: "PUT",
      token: user.token,
      body: { surah: 2, ayah: 255, page: 42, juz: 3, client_updated_at: "2026-12-10T20:00:00.000Z" },
    });
    const stale = await api("/quran/progress", {
      method: "PUT",
      token: user.token,
      body: { surah: 1, ayah: 1, page: 1, juz: 1, client_updated_at: "2026-12-10T19:00:00.000Z" },
    });
    expect(stale.body.stale).toBe(true);
    const current = await api("/quran/progress", { token: user.token });
    expect(current.body.page).toBe(42);
  });

  it("issues a certificate when the khatma reaches 604 pages", async () => {
    const user = await newUser("أ");
    await api("/quran/khatma", { token: user.token, body: { pages_per_day: 20, start_date: "2026-12-01" } });
    const partial = await api("/quran/khatma/progress", { token: user.token, body: { pages_read: 600 } });
    expect(partial.body.completed).toBe(false);
    const done = await api("/quran/khatma/progress", { token: user.token, body: { pages_read: 604 } });
    expect(done.body.completed).toBe(true);
    const certificates = await api("/me/certificates", { token: user.token });
    expect(certificates.body.items.length).toBe(1);
    expect(certificates.body.items[0].type).toBe("khatma");
    const points = await api("/points", { token: user.token });
    expect(points.body.balance).toBe(200);
  });
});

describe("Gifts", () => {
  it("sends a gift between friends and refuses a stranger", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const stranger = await newUser("ج");
    const { befriend } = await import("./helpers");
    await befriend(a, b);
    const sent = await api("/gifts", { token: a.token, body: { to_user_id: b.id, gift_id: "gift_lantern" } });
    expect(sent.status).toBe(201);
    const received = await api("/gifts/received", { token: b.token });
    expect(received.body.items.length).toBe(1);
    expect(received.body.items[0].gift.id).toBe("gift_lantern");

    const refused = await api("/gifts", { token: a.token, body: { to_user_id: stranger.id, gift_id: "gift_lantern" } });
    expect(refused.status).toBe(403);
  });
});
