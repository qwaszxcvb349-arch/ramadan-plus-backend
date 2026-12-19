import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { api, newUser } from "./helpers";

const db = () => env.DB;
const now = () => new Date().toISOString();

/** A user with a little of everything worth backing up. */
async function seeded() {
  const user = await newUser("صاحب النسخة");
  const tag = Math.random().toString(36).slice(2, 8);
  await db()
    .prepare(`INSERT INTO quran_progress (user_id, surah, ayah, page, juz, client_updated_at, updated_at) VALUES (?, 2, 255, 42, 3, ?, ?)`)
    .bind(user.id, "2026-12-01T00:00:00.000Z", now())
    .run();
  await db()
    .prepare(`INSERT INTO quran_bookmarks (id, user_id, surah, ayah, page, label, created_at) VALUES (?, ?, 2, 255, 42, 'آية الكرسي', ?)`)
    .bind(`bm-${tag}`, user.id, "2026-12-02T00:00:00.000Z")
    .run();
  await db()
    .prepare(`INSERT INTO quran_notes (id, user_id, surah, ayah, body, created_at, updated_at) VALUES (?, ?, 1, 1, 'ملاحظة', ?, ?)`)
    .bind(`note-${tag}`, user.id, now(), now())
    .run();
  await db().prepare(`INSERT INTO fajr_records (user_id, date, created_at) VALUES (?, '2026-12-03', ?)`).bind(user.id, now()).run();
  await db()
    .prepare(`INSERT INTO daily_assignments (id, user_id, ramadan_day, date, deed_id, position, completed_at, created_at) VALUES (?, ?, 1, '2026-12-04', 'deed-a', 0, ?, ?)`)
    .bind(`asg-${tag}`, user.id, now(), now())
    .run();
  await db()
    .prepare(`INSERT INTO khatma_plans (id, user_id, pages_per_day, start_date, status, created_at) VALUES (?, ?, 4, '2026-12-01', 'active', ?)`)
    .bind(`plan-${tag}`, user.id, now())
    .run();
  await db()
    .prepare(`INSERT INTO khatma_progress (plan_id, date, pages_read, updated_at) VALUES (?, '2026-12-02', 4, ?)`)
    .bind(`plan-${tag}`, now())
    .run();
  return user;
}

describe("the backup file", () => {
  it("holds the account's own data and no credential of any kind", async () => {
    const user = await seeded();
    const res = await api("/backup", { token: user.token });
    expect(res.status).toBe(200);
    expect(res.body.schema_version).toBe(1);
    expect(res.body.progress.quran.ayah).toBe(255);
    expect(res.body.bookmarks).toHaveLength(1);
    expect(res.body.notes).toHaveLength(1);
    expect(res.body.progress.fajr).toHaveLength(1);
    expect(res.body.progress.deeds).toHaveLength(1);
    expect(res.body.progress.khatma.days).toHaveLength(1);
    // Nothing that authenticates anybody, and nothing that could be replayed.
    const text = JSON.stringify(res.body);
    expect(text).not.toMatch(/password|refresh_token|access_token|jwt|secret/i);
    expect((await api("/backup")).status).toBe(401);
  });
});

describe("restoring into another account", () => {
  it("brings the progress across, and a second restore changes nothing", async () => {
    const source = await seeded();
    const file = (await api("/backup", { token: source.token })).body;
    const target = await newUser("جهاز جديد");

    const first = await api("/backup/restore", { token: target.token, body: file });
    expect(first.status).toBe(200);
    expect(first.body.mode).toBe("merge");
    expect(first.body.restored.bookmarks.restored).toBe(1);
    expect(first.body.restored.notes.restored).toBe(1);
    expect(first.body.restored.fajr.restored).toBe(1);
    expect(first.body.restored.khatma_days.restored).toBe(1);

    const progress = await api("/quran/progress", { token: target.token });
    expect(progress.body.ayah).toBe(255);

    const second = await api("/backup/restore", { token: target.token, body: file });
    expect(second.status).toBe(200);
    // Already there is skipped, not an error and not a duplicate.
    expect(second.body.restored.bookmarks).toEqual({ restored: 0, skipped: 1 });
    const count = await db().prepare(`SELECT COUNT(*) AS n FROM quran_bookmarks WHERE user_id = ?`).bind(target.id).first<{ n: number }>();
    expect(count?.n).toBe(1);
  });

  it("never rewinds a reading position with an older file, and takes a newer one", async () => {
    const user = await newUser("قارئ");
    await db()
      .prepare(`INSERT INTO quran_progress (user_id, surah, ayah, page, juz, client_updated_at, updated_at) VALUES (?, 5, 10, 100, 6, ?, ?)`)
      .bind(user.id, "2026-12-10T00:00:00.000Z", now())
      .run();
    const older = {
      schema_version: 1,
      progress: { quran: { surah: 1, ayah: 1, page: 1, juz: 1, client_updated_at: "2026-12-01T00:00:00.000Z" } },
    };
    const skipped = await api("/backup/restore", { token: user.token, body: older });
    expect(skipped.body.restored.quran_progress).toEqual({ restored: 0, skipped: 1 });
    expect((await api("/quran/progress", { token: user.token })).body.surah).toBe(5);

    const newer = {
      schema_version: 1,
      progress: { quran: { surah: 7, ayah: 3, page: 5, juz: 2, client_updated_at: "2026-12-20T00:00:00.000Z" } },
    };
    const taken = await api("/backup/restore", { token: user.token, body: newer });
    expect(taken.body.restored.quran_progress.restored).toBe(1);
    expect((await api("/quran/progress", { token: user.token })).body.surah).toBe(7);
  });

  it("refuses to take points, badges or identity from a file", async () => {
    const user = await newUser("طامع");
    const forged = {
      schema_version: 1,
      account: { display_name: "شخص آخر" },
      phones: [{ phone: "+201041688525" }],
      earned: { points: 999999, level: 99 },
      progress: { quran: null },
    };
    const res = await api("/backup/restore", { token: user.token, body: forged });
    expect(res.status).toBe(200);
    expect(res.body.ignored).toContain("points");
    const me = await api("/me", { token: user.token });
    expect(me.body.display_name).toBe("طامع");
    const points = await api("/points", { token: user.token });
    expect(points.body.balance).toBe(0);
    const phones = await db().prepare(`SELECT COUNT(*) AS n FROM phone_numbers WHERE user_id = ?`).bind(user.id).first<{ n: number }>();
    expect(phones?.n).toBe(0);
  });

  it("replace clears the worship rows and rebuilds them, and still leaves points alone", async () => {
    const source = await seeded();
    const file = (await api("/backup", { token: source.token })).body;
    const target = await newUser("مستبدل");
    await db().prepare(`INSERT INTO fajr_records (user_id, date, created_at) VALUES (?, '2026-11-01', ?)`).bind(target.id, now()).run();

    const res = await api("/backup/restore?mode=replace", { token: target.token, body: file });
    expect(res.status).toBe(200);
    expect(res.body.mode).toBe("replace");
    const rows = await db().prepare(`SELECT date FROM fajr_records WHERE user_id = ? ORDER BY date`).bind(target.id).all<{ date: string }>();
    // The row that was not in the file is gone: replace means replace.
    expect((rows.results ?? []).map((r) => r.date)).toEqual(["2026-12-03"]);
    expect(res.body.ignored).toContain("badges");
  });

  it("rejects a file it cannot restore, and says why", async () => {
    const user = await newUser();
    expect((await api("/backup/restore", { token: user.token, body: { schema_version: 99 } })).status).toBe(400);
    // A JSON document that is not a backup document is refused with the reason, not a 500.
    const wrongShape = await api("/backup/restore", { token: user.token, body: { hello: "world" } });
    expect(wrongShape.status).toBe(400);
    expect(wrongShape.body.error.code).toBe("validation_failed");
  });
});

describe("export and import, the pair the app calls", () => {
  it("exports the account, and imports it back on a fresh one without minting points", async () => {
    const user = await newUser("سالم");
    // Real activity: a deed and a Quran page, so the balance is earned, not claimed.
    const day = await api("/daily/today", { token: user.token });
    await api("/sync", {
      method: "POST",
      token: user.token,
      body: { events: [{ kind: "daily_deed", date: day.body.date, deed_id: day.body.items[0].deed_id }] },
    });
    await api("/sync", { method: "POST", token: user.token, body: { events: [{ kind: "quran_page", date: day.body.date, page: 7 }] } });
    await api("/quran/bookmarks", { method: "POST", token: user.token, body: { surah: 2, ayah: 255, page: 42, label: "الكرسي" } });

    const exported = await api("/me/export", { token: user.token });
    expect(exported.status).toBe(200);
    expect(exported.body.points.balance).toBe(20);
    expect(exported.body.points.events).toHaveLength(2);
    expect(exported.body.bookmarks).toHaveLength(1);
    expect(exported.body.account.display_name).toBe("سالم");

    // A brand-new account imports the file. Its worship rows come back, and its points are earned
    // again by replaying the events - never copied from the file's balance.
    const fresh = await newUser("جديد");
    const imported = await api("/me/import", { method: "POST", token: fresh.token, body: exported.body });
    expect(imported.status).toBe(200);
    expect(imported.body.points.replayed).toBe(2);
    expect(imported.body.points.balance).toBe(20);
    const freshPoints = await api("/points", { token: fresh.token });
    expect(freshPoints.body.balance).toBe(20);

    // Importing the same file again is a no-op, not a second helping.
    const twice = await api("/me/import", { method: "POST", token: fresh.token, body: exported.body });
    expect(twice.body.points.replayed).toBe(0);
    expect(twice.body.points.already_there).toBe(2);
    expect(twice.body.points.balance).toBe(20);
  });

  it("ignores a balance somebody typed into the file", async () => {
    const user = await newUser("سالم");
    const exported = await api("/me/export", { token: user.token });
    const forged = {
      ...exported.body,
      points: { balance: 999999, level: 13, events: [{ kind: "fajr_record", source_id: "2026-12-01" }] },
    };
    const imported = await api("/me/import", { method: "POST", token: user.token, body: forged });
    expect(imported.status).toBe(200);
    // The one honest event is worth 25; the 999999 in the file bought nothing.
    expect(imported.body.points.balance).toBe(25);
    expect(imported.body.points.replayed).toBe(1);
  });

  it("refuses a file that is not a backup, and works for a guest account", async () => {
    const guest = await api("/auth/anonymous", { method: "POST", body: { device_id: "guest-export-1", platform: "android" } });
    const token = guest.body.tokens.access_token as string;
    const exported = await api("/me/export", { token });
    expect(exported.status).toBe(200);
    expect(exported.body.points.balance).toBe(0);
    expect(exported.body.points.events).toEqual([]);

    const junk = await api("/me/import", { method: "POST", token, body: { hello: "world" } });
    expect(junk.status).toBe(400);
    const noToken = await api("/me/export");
    expect(noToken.status).toBe(401);
  });
});
