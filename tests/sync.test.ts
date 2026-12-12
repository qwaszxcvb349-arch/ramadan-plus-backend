import { describe, expect, it } from "vitest";
import { api, newUser } from "./helpers";

describe("a second device finds the first one's progress", () => {
  it("answers everything one call needs to land on the same state", async () => {
    const user = await newUser("أ");
    // Work done on the first phone.
    const today = await api("/daily/today", { token: user.token });
    await api(`/daily/${today.body.items[0].assignment_id}/complete`, { method: "POST", token: user.token, body: {} });
    await api("/quran/progress", {
      method: "PUT",
      token: user.token,
      body: { surah: 2, ayah: 255, page: 42, juz: 3, client_updated_at: new Date().toISOString() },
    });
    await api("/quran/bookmarks", { token: user.token, body: { surah: 2, ayah: 255, page: 42, label: "آية الكرسي" } });
    await api("/quran/khatma", { token: user.token, body: { pages_per_day: 20, start_date: "2026-12-01" } });
    await api("/fajr/records", { token: user.token, body: { date: "2026-12-10" } });

    // The same person on a second phone: one call.
    const sync = await api("/sync", { token: user.token });
    expect(sync.status).toBe(200);
    expect(sync.body.me.id).toBe(user.id);
    expect(sync.body.points.balance).toBeGreaterThan(0);
    expect(sync.body.daily.items.length).toBe(30);
    expect(sync.body.daily.items.filter((i: any) => i.completed_at).length).toBe(1);
    expect(sync.body.daily.items[0]).toHaveProperty("retired");
    expect(sync.body.daily.items[0]).toHaveProperty("successor_id");
    expect(sync.body.quran.progress.page).toBe(42);
    expect(sync.body.quran.bookmarks.length).toBe(1);
    expect(sync.body.quran.bookmarks_total).toBe(1);
    expect(sync.body.quran.khatma.pages_per_day).toBe(20);
    expect(sync.body.fajr_days).toBe(1);
    expect(sync.body.rewards).toHaveProperty("badges");
    expect(sync.body.server_time).toBeTruthy();
  });

  it("gives a brand-new account a complete answer, with today's deeds already materialised", async () => {
    const user = await newUser("جديد");
    const sync = await api("/sync", { token: user.token });
    expect(sync.status).toBe(200);
    // The first call on a second phone must not show an empty deed list for a day the server has
    // simply not been asked about yet.
    expect(sync.body.daily.items.length).toBe(30);
    expect(sync.body.quran.progress).toBeNull();
    expect(sync.body.quran.bookmarks).toEqual([]);
    expect(sync.body.quran.bookmarks_total).toBe(0);
    expect(sync.body.quran.khatma).toBeNull();
    expect(sync.body.fajr_days).toBe(0);
    expect(sync.body.points.balance).toBe(0);
  });
});
