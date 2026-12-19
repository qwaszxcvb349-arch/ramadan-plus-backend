import { Hono } from "hono";
import type { Context } from "hono";
import type { UserRow } from "../lib/auth";
import { z } from "zod";
import type { App } from "../types";
import { auth, mapSettings, requireAuth } from "../lib/auth";
import { errors, nowIso, parseJson } from "../lib/http";
import { enforceRateLimit } from "../lib/ratelimit";
import { POINT_VALUES, awardPoints, getPointsSummary } from "../domain/points";

/**
 * One file that holds everything the account owns, and one call that puts it back.
 *
 * What a restore will and will not do is written down here rather than discovered by experiment:
 *
 * - **Never restored:** identity (name, phone numbers, devices), points, badges, titles, frames,
 *   certificates. Identity belongs to whoever is signed in; the earned things are derived from
 *   activity, and a hand-edited file must not be able to mint them.
 * - **merge** (default): fills gaps. Collections are inserted only where the row does not exist,
 *   so restoring twice is not an error and never overwrites. Quran progress moves only when the
 *   file's `client_updated_at` is newer than the server's. A khatma plan is created only when the
 *   account has no plan.
 * - **replace**: deletes this account's worship rows (Quran progress, bookmarks, notes, khatma
 *   plans and their days, fajr records, deed completions) and rebuilds them from the file. It
 *   still never touches identity, points or anything earned.
 *
 * Media is not in the file: a status or a message attachment is a file in KV with its own expiry,
 * and a backup that claimed to hold it would be lying about what it restores.
 */
const backupRoutes = new Hono<App>();

const SCHEMA_VERSION = 1;
/** A backup that needs more than this is not a backup of a phone's worth of progress. */
const MAX_BODY_BYTES = 2 * 1024 * 1024;
/** Per collection, so a crafted file cannot ask the worker to do unbounded work. */
const MAX_ROWS = 5000;

type Collection = { restored: number; skipped: number };

/** The id from the file when it is free or already ours, a fresh one when it belongs to somebody else. */
async function freeId(
  env: App["Bindings"],
  table: "quran_bookmarks" | "quran_notes" | "khatma_plans",
  id: string,
  userId: string,
): Promise<string> {
  const row = await env.DB.prepare(`SELECT user_id FROM ${table} WHERE id = ?`).bind(id).first<{ user_id: string }>();
  if (!row || row.user_id === userId) return id;
  return crypto.randomUUID();
}


async function buildExport(c: Context<App>, user: UserRow) {

  const one = (sql: string) => c.env.DB.prepare(sql).bind(user.id).first<any>();
  const all = (sql: string) => c.env.DB.prepare(sql).bind(user.id).all<any>();

  const [settings, progress, khatma, fajr, deeds, bookmarks, notes, phones, devices, earned, social] =
    await Promise.all([
      one(`SELECT * FROM user_settings WHERE user_id = ?`),
      one(`SELECT surah, ayah, page, juz, client_updated_at, updated_at FROM quran_progress WHERE user_id = ?`),
      one(`SELECT id, pages_per_day, start_date, status, completed_at, created_at FROM khatma_plans WHERE user_id = ? ORDER BY created_at DESC LIMIT 1`),
      all(`SELECT date, created_at FROM fajr_records WHERE user_id = ? ORDER BY date`),
      all(`SELECT date, deed_id, completed_at FROM daily_assignments WHERE user_id = ? AND completed_at IS NOT NULL ORDER BY date`),
      all(`SELECT id, surah, ayah, page, label, created_at FROM quran_bookmarks WHERE user_id = ? ORDER BY created_at`),
      all(`SELECT id, surah, ayah, body, created_at, updated_at FROM quran_notes WHERE user_id = ? ORDER BY created_at`),
      all(`SELECT phone, verified_at FROM phone_numbers WHERE user_id = ?`),
      all(`SELECT name, platform, locale, last_seen_at, created_at FROM devices WHERE user_id = ? ORDER BY created_at`),
      one(`SELECT (SELECT balance FROM point_accounts WHERE user_id = ?1) AS points,
                  (SELECT level FROM point_accounts WHERE user_id = ?1) AS level,
                  (SELECT COUNT(*) FROM user_badges WHERE user_id = ?1) AS badges,
                  (SELECT COUNT(*) FROM user_titles WHERE user_id = ?1) AS titles,
                  (SELECT COUNT(*) FROM user_frames WHERE user_id = ?1) AS frames,
                  (SELECT COUNT(*) FROM certificates WHERE user_id = ?1) AS certificates`),
      one(`SELECT (SELECT COUNT(*) FROM friends WHERE user_id = ?1 OR friend_id = ?1) AS friends,
                  (SELECT COUNT(*) FROM group_members WHERE user_id = ?1) AS groups`),
    ]);

  const khatmaDays = khatma
    ? await c.env.DB.prepare(`SELECT date, pages_read, updated_at FROM khatma_progress WHERE plan_id = ? ORDER BY date`)
        .bind(khatma.id)
        .all<any>()
    : { results: [] as any[] };

  return {
    schema_version: SCHEMA_VERSION,
    exported_at: nowIso(),
    account: {
      display_name: user.display_name,
      username: user.username ?? null,
      bio: user.bio ?? null,
      country: user.country ?? null,
      timezone: user.timezone ?? null,
      created_at: user.created_at,
    },
    settings: settings ? mapSettings(settings) : null,
    phones: (phones.results ?? []).map((p: any) => ({ phone: p.phone, verified_at: p.verified_at })),
    devices: (devices.results ?? []).map((d: any) => ({
      name: d.name,
      platform: d.platform,
      locale: d.locale,
      last_seen_at: d.last_seen_at,
      created_at: d.created_at,
    })),
    progress: {
      quran: progress ?? null,
      khatma: khatma ? { ...khatma, days: khatmaDays.results ?? [] } : null,
      fajr: (fajr.results ?? []).map((f: any) => ({ date: f.date, created_at: f.created_at })),
      deeds: deeds.results ?? [],
    },
    bookmarks: bookmarks.results ?? [],
    notes: notes.results ?? [],
    counts: { friends: social?.friends ?? 0, groups: social?.groups ?? 0 },
    // Read-only, for the person reading the file: a restore never takes these from it.
    earned: earned ?? null,
  };
}

backupRoutes.get("/backup", requireAuth, async (c) => {
  const { user } = auth(c);
  await enforceRateLimit(c.env, "backup-export", user.id, 10, 3600);
  return c.json(await buildExport(c, user));
});

/**
 * The same file, plus the points that earned the balance.
 *
 * `GET /backup` says what the account owns and deliberately leaves the points out, because a
 * restore must not be able to hand them back from a file somebody edited. This route is the one a
 * person reads: it carries the balance and the events behind it, so a phone can show "you have 45,
 * and here is what made them". `POST /me/import` re-earns those events rather than trusting the
 * number - see the replay there.
 */
backupRoutes.get("/me/export", requireAuth, async (c) => {
  const { user } = auth(c);
  await enforceRateLimit(c.env, "backup-export", user.id, 10, 3600);
  const doc = await buildExport(c, user);
  const events = await c.env.DB.prepare(
    `SELECT kind, source_id, amount, created_at FROM point_events WHERE user_id = ? ORDER BY created_at`,
  )
    .bind(user.id)
    .all<any>();
  return c.json({
    ...doc,
    points: {
      balance: doc.earned?.points ?? 0,
      level: doc.earned?.level ?? 1,
      // The evidence, not the total: an import replays these through the server's own table.
      events: (events.results ?? []).map((e: any) => ({
        kind: e.kind,
        source_id: e.source_id,
        amount: e.amount,
        created_at: e.created_at,
      })),
    },
  });
});

const BackupDoc = z.object({
  schema_version: z.number().int(),
  account: z.any().optional(),
  settings: z.any().optional(),
  phones: z.array(z.any()).max(MAX_ROWS).optional(),
  devices: z.array(z.any()).max(MAX_ROWS).optional(),
  progress: z
    .object({
      quran: z.any().nullable().optional(),
      khatma: z.any().nullable().optional(),
      fajr: z.array(z.any()).max(MAX_ROWS).optional(),
      deeds: z.array(z.any()).max(MAX_ROWS).optional(),
    })
    .optional(),
  bookmarks: z.array(z.any()).max(MAX_ROWS).optional(),
  notes: z.array(z.any()).max(MAX_ROWS).optional(),
  counts: z.any().optional(),
  earned: z.any().optional(),
  // Only `/me/export` writes this. A restore replays the events; the balance in it is never trusted.
  points: z
    .object({
      balance: z.number().optional(),
      level: z.number().optional(),
      events: z
        .array(z.object({ kind: z.string().max(40), source_id: z.string().max(120) }).passthrough())
        .max(MAX_ROWS)
        .optional(),
    })
    .optional(),
});

async function readBackupDoc(c: Context<App>) {
  const raw = await c.req.text();
  if (raw.length > MAX_BODY_BYTES) {
    throw errors.validation({ body: "That file is larger than 2 MB, which is not a RAMADAN+ backup." });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw errors.validation({ body: "That is not JSON." });
  }
  const checked = BackupDoc.safeParse(parsed);
  if (!checked.success) {
    // The shape is wrong in a way the file itself describes: say which field, do not 500.
    const first = checked.error.issues[0];
    throw errors.validation({ [String(first?.path.join(".") || "body")]: first?.message ?? "That is not a backup file." });
  }
  const doc = checked.data;
  if (doc.schema_version !== SCHEMA_VERSION) {
    throw errors.validation({
      schema_version: `This build restores schema_version ${SCHEMA_VERSION}, and that file says ${doc.schema_version}.`,
    });
  }
  return doc;
}

async function applyRestore(c: Context<App>, user: UserRow, doc: z.infer<typeof BackupDoc>, mode: "merge" | "replace") {
  const now = nowIso();
  const restored: Record<string, Collection> = {};
  const bump = (key: string, ok: boolean) => {
    restored[key] ??= { restored: 0, skipped: 0 };
    if (ok) restored[key].restored += 1;
    else restored[key].skipped += 1;
  };

  if (mode === "replace") {
    // Worship only. Identity, points and anything earned are never deleted by a restore.
    const planIds = await c.env.DB.prepare(`SELECT id FROM khatma_plans WHERE user_id = ?`).bind(user.id).all<{ id: string }>();
    for (const plan of planIds.results ?? []) {
      await c.env.DB.prepare(`DELETE FROM khatma_progress WHERE plan_id = ?`).bind(plan.id).run();
    }
    await c.env.DB.batch([
      c.env.DB.prepare(`DELETE FROM khatma_plans WHERE user_id = ?`).bind(user.id),
      c.env.DB.prepare(`DELETE FROM quran_progress WHERE user_id = ?`).bind(user.id),
      c.env.DB.prepare(`DELETE FROM quran_bookmarks WHERE user_id = ?`).bind(user.id),
      c.env.DB.prepare(`DELETE FROM quran_notes WHERE user_id = ?`).bind(user.id),
      c.env.DB.prepare(`DELETE FROM fajr_records WHERE user_id = ?`).bind(user.id),
      c.env.DB.prepare(`UPDATE daily_assignments SET completed_at = NULL WHERE user_id = ?`).bind(user.id),
    ]);
  }

  const quran = doc.progress?.quran ?? null;
  if (quran && typeof quran.surah === "number" && typeof quran.ayah === "number") {
    const current = await c.env.DB.prepare(`SELECT client_updated_at FROM quran_progress WHERE user_id = ?`)
      .bind(user.id)
      .first<{ client_updated_at: string }>();
    const incoming = String(quran.client_updated_at ?? now);
    // In merge, the newer reading wins. A file older than what the account already has is skipped
    // rather than rewinding somebody's place in the Quran.
    // Equal timestamps are not a change: only a strictly newer reading moves the position, so a
    // second restore of the same file honestly reports "skipped" instead of claiming work.
    const takeIt = mode === "replace" || !current || incoming > current.client_updated_at;
    if (takeIt) {
      await c.env.DB.prepare(
        `INSERT INTO quran_progress (user_id, surah, ayah, page, juz, client_updated_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET surah = excluded.surah, ayah = excluded.ayah, page = excluded.page,
           juz = excluded.juz, client_updated_at = excluded.client_updated_at, updated_at = excluded.updated_at`,
      )
        .bind(user.id, quran.surah, quran.ayah, Number(quran.page ?? 1), Number(quran.juz ?? 1), incoming, now)
        .run();
    }
    bump("quran_progress", takeIt);
  }

  for (const b of doc.bookmarks ?? []) {
    if (typeof b?.id !== "string" || typeof b?.surah !== "number" || typeof b?.ayah !== "number") {
      bump("bookmarks", false);
      continue;
    }
    // Already here is skipped by what the row means, not only by its id: the same file restored
    // twice must not grow the list, even when its ids belonged to another account.
    const same = await c.env.DB.prepare(
      `SELECT 1 AS ok FROM quran_bookmarks WHERE user_id = ? AND surah = ? AND ayah = ? AND IFNULL(label, '') = IFNULL(?, '') AND created_at = ?`,
    )
      .bind(user.id, b.surah, b.ayah, b.label ?? null, String(b.created_at ?? now))
      .first<{ ok: number }>();
    if (same) {
      bump("bookmarks", false);
      continue;
    }
    // An id that already belongs to somebody else is not ours to write over: the row is restored
    // under a fresh id instead, so a file from another account still comes across intact.
    const id = await freeId(c.env, "quran_bookmarks", b.id, user.id);
    const res = await c.env.DB.prepare(
      `INSERT OR IGNORE INTO quran_bookmarks (id, user_id, surah, ayah, page, label, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(id, user.id, b.surah, b.ayah, Number(b.page ?? 1), b.label ?? null, String(b.created_at ?? now))
      .run();
    bump("bookmarks", (res.meta?.changes ?? 0) > 0);
  }

  for (const n of doc.notes ?? []) {
    if (typeof n?.id !== "string" || typeof n?.surah !== "number" || typeof n?.ayah !== "number" || typeof n?.body !== "string") {
      bump("notes", false);
      continue;
    }
    const same = await c.env.DB.prepare(
      `SELECT 1 AS ok FROM quran_notes WHERE user_id = ? AND surah = ? AND ayah = ? AND body = ? AND created_at = ?`,
    )
      .bind(user.id, n.surah, n.ayah, n.body, String(n.created_at ?? now))
      .first<{ ok: number }>();
    if (same) {
      bump("notes", false);
      continue;
    }
    const id = await freeId(c.env, "quran_notes", n.id, user.id);
    const res = await c.env.DB.prepare(
      `INSERT OR IGNORE INTO quran_notes (id, user_id, surah, ayah, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(id, user.id, n.surah, n.ayah, n.body, String(n.created_at ?? now), String(n.updated_at ?? now))
      .run();
    bump("notes", (res.meta?.changes ?? 0) > 0);
  }

  for (const f of doc.progress?.fajr ?? []) {
    if (typeof f?.date !== "string") {
      bump("fajr", false);
      continue;
    }
    const res = await c.env.DB.prepare(
      `INSERT OR IGNORE INTO fajr_records (user_id, date, created_at) VALUES (?, ?, ?)`,
    )
      .bind(user.id, f.date, String(f.created_at ?? now))
      .run();
    bump("fajr", (res.meta?.changes ?? 0) > 0);
  }

  // Deeds are only marked complete where the day already holds that assignment: a backup cannot
  // invent a plan the server never made, and it must not rewrite the plan either.
  for (const d of doc.progress?.deeds ?? []) {
    if (typeof d?.date !== "string" || typeof d?.deed_id !== "string") {
      bump("deeds", false);
      continue;
    }
    const res = await c.env.DB.prepare(
      `UPDATE daily_assignments SET completed_at = COALESCE(completed_at, ?) WHERE user_id = ? AND date = ? AND deed_id = ?`,
    )
      .bind(String(d.completed_at ?? now), user.id, d.date, d.deed_id)
      .run();
    bump("deeds", (res.meta?.changes ?? 0) > 0);
  }

  const khatma = doc.progress?.khatma ?? null;
  if (khatma && typeof khatma.pages_per_day === "number") {
    const existing = await c.env.DB.prepare(`SELECT id FROM khatma_plans WHERE user_id = ? ORDER BY created_at DESC LIMIT 1`)
      .bind(user.id)
      .first<{ id: string }>();
    let planId = existing?.id ?? null;
    if (!planId) {
      planId =
        typeof khatma.id === "string" ? await freeId(c.env, "khatma_plans", khatma.id, user.id) : crypto.randomUUID();
      await c.env.DB.prepare(
        `INSERT INTO khatma_plans (id, user_id, pages_per_day, start_date, status, completed_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          planId,
          user.id,
          khatma.pages_per_day,
          String(khatma.start_date ?? now.slice(0, 10)),
          String(khatma.status ?? "active"),
          khatma.completed_at ?? null,
          String(khatma.created_at ?? now),
        )
        .run();
      bump("khatma_plan", true);
    } else {
      bump("khatma_plan", false);
    }
    for (const day of khatma.days ?? []) {
      if (typeof day?.date !== "string") {
        bump("khatma_days", false);
        continue;
      }
      const res = await c.env.DB.prepare(
        `INSERT INTO khatma_progress (plan_id, date, pages_read, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(plan_id, date) DO UPDATE SET pages_read = excluded.pages_read, updated_at = excluded.updated_at
         WHERE excluded.pages_read > khatma_progress.pages_read`,
      )
        .bind(planId, day.date, Number(day.pages_read ?? 0), String(day.updated_at ?? now))
        .run();
      bump("khatma_days", (res.meta?.changes ?? 0) > 0);
    }
  }

  if (doc.settings && mode === "replace") {
    // Settings travel only on a replace: a merge that quietly changed somebody's privacy settings
    // would be the worst kind of surprise.
    await c.env.DB.prepare(
      `UPDATE user_settings SET phone_visible_to_friends = ?, read_receipts = ?, status_visibility = ?,
         locale = ?, theme = ?, updated_at = ? WHERE user_id = ?`,
    )
      .bind(
        doc.settings.phone_visible_to_friends ? 1 : 0,
        doc.settings.read_receipts ? 1 : 0,
        typeof doc.settings.status_visibility === "string" ? doc.settings.status_visibility : "friends",
        typeof doc.settings.locale === "string" ? doc.settings.locale : "ar",
        doc.settings.theme === "light" ? "light" : "dark",
        now,
        user.id,
      )
      .run();
    bump("settings", true);
  }

  return {
    mode,
    restored,
    // Named so the answer is explicit rather than silent about what a file cannot put back.
    ignored: ["account", "phones", "devices", "points", "badges", "titles", "frames", "certificates", "friends", "groups"],
    at: now,
  };
}

backupRoutes.post("/backup/restore", requireAuth, async (c) => {
  const { user } = auth(c);
  await enforceRateLimit(c.env, "backup-restore", user.id, 5, 3600);
  const doc = await readBackupDoc(c);
  const mode = (c.req.query("mode") ?? "merge") === "replace" ? "replace" : "merge";
  return c.json(await applyRestore(c, user, doc, mode));
});

/**
 * `POST /me/import`: the file from `GET /me/export`, put back.
 *
 * The worship half is the same restore as `/backup/restore` - one implementation, one set of merge
 * rules. The points half is a **replay**: each event in the file is awarded again through the same
 * table and the same `(user, kind, source_id)` uniqueness the live app uses, so importing a file
 * twice awards nothing twice, and a hand-edited file cannot mint a balance - the worst it can do is
 * claim an event, and the server decides what that event is worth. Any `balance` number in the file
 * is ignored.
 */
backupRoutes.post("/me/import", requireAuth, async (c) => {
  const { user } = auth(c);
  await enforceRateLimit(c.env, "backup-restore", user.id, 5, 3600);
  const doc = await readBackupDoc(c);
  const mode = (c.req.query("mode") ?? "merge") === "replace" ? "replace" : "merge";
  const result = await applyRestore(c, user, doc, mode);

  const events: { kind: string; source_id: string }[] = Array.isArray((doc as any).points?.events)
    ? (doc as any).points.events
    : [];
  let replayed = 0;
  let alreadyThere = 0;
  let refused = 0;
  for (const event of events.slice(0, 5000)) {
    if (typeof event?.kind !== "string" || typeof event?.source_id !== "string") {
      refused += 1;
      continue;
    }
    if (!(event.kind in POINT_VALUES)) {
      refused += 1;
      continue;
    }
    const award = await awardPoints(c.env, user.id, event.kind, event.source_id);
    if (award.duplicate) alreadyThere += 1;
    else replayed += 1;
  }
  const points = await getPointsSummary(c.env, user.id);
  return c.json({
    ...result,
    points: {
      replayed,
      already_there: alreadyThere,
      refused,
      balance: points.balance,
      level: points.level,
      level_name_ar: points.level_name_ar,
    },
  });
});

export default backupRoutes;
