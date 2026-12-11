import type { Env } from "../env";
import { nowIso } from "../lib/http";
import { newId } from "../lib/ids";
import { getPointsSummary } from "./points";

/**
 * Badges, titles (ألقاب), frames (إطارات شخصية) and certificates (شهادات).
 *
 * Everything here is server-owned. The app displays what these functions return and chooses a
 * title or a frame by id; it never decides that something was earned and it never sends a name,
 * a date or a serial. A row that is not in `user_titles` / `user_frames` / `user_badges` /
 * `certificates` is a reward the person does not have, whatever a client says.
 *
 * The catalogues live in the database (seeded in `schema/seed.sql`) so a title can be added or a
 * rule retuned without shipping an app update, and so the rules have one home instead of being
 * copied into the client.
 */

export type RuleKind = "points" | "fajr_days" | "khatma_complete" | "deed_days" | "none";

interface RewardRow {
  id: string;
  name_ar: string;
  rule_kind: RuleKind | null;
  rule_value: number | null;
}

export interface RewardStats {
  points: number;
  fajr_days: number;
  khatma_complete: number;
  deed_days: number;
}

/** The four numbers every reward rule reads. Read once, so all rules see the same snapshot. */
export async function rewardStats(env: Env, userId: string): Promise<RewardStats> {
  const [account, fajr, khatma, deeds] = await Promise.all([
    env.DB.prepare(`SELECT balance FROM point_accounts WHERE user_id = ?`)
      .bind(userId)
      .first<{ balance: number }>(),
    env.DB.prepare(`SELECT COUNT(*) AS days FROM fajr_records WHERE user_id = ?`)
      .bind(userId)
      .first<{ days: number }>(),
    env.DB.prepare(
      `SELECT COUNT(*) AS done FROM khatma_plans WHERE user_id = ? AND status = 'completed'`,
    )
      .bind(userId)
      .first<{ done: number }>(),
    env.DB.prepare(
      `SELECT COUNT(DISTINCT date) AS days FROM daily_assignments WHERE user_id = ? AND completed_at IS NOT NULL`,
    )
      .bind(userId)
      .first<{ days: number }>(),
  ]);
  return {
    points: account?.balance ?? 0,
    fajr_days: fajr?.days ?? 0,
    khatma_complete: khatma?.done ?? 0,
    deed_days: deeds?.days ?? 0,
  };
}

export function ruleSatisfied(rule: { rule_kind: string | null; rule_value: number | null }, stats: RewardStats): boolean {
  const kind = (rule.rule_kind ?? "none") as RuleKind;
  const value = rule.rule_value ?? 0;
  switch (kind) {
    case "none":
      return true;
    case "points":
      return stats.points >= value;
    case "fajr_days":
      return stats.fajr_days >= value;
    case "khatma_complete":
      return stats.khatma_complete >= value;
    case "deed_days":
      return stats.deed_days >= value;
    default:
      return false;
  }
}

/** Certificates this account qualifies for, and the row each one is written with. */
export interface CertificateRule {
  type: string;
  title_ar: string;
  serialPrefix: string;
  satisfied: (stats: RewardStats, khatmaPlanId: string | null) => boolean;
}

export const CERTIFICATE_RULES: CertificateRule[] = [
  {
    type: "khatma",
    title_ar: "شهادة إتمام الختمة",
    serialPrefix: "KH",
    satisfied: (stats) => stats.khatma_complete >= 1,
  },
  {
    type: "fajr_30",
    title_ar: "شهادة رجال الفجر ٣٠ يومًا",
    serialPrefix: "FJ30",
    satisfied: (stats) => stats.fajr_days >= 30,
  },
  {
    type: "ramadan_complete",
    title_ar: "شهادة إتمام رمضان",
    serialPrefix: "RM",
    satisfied: (stats) => stats.deed_days >= 30,
  },
];

/**
 * The table and column names are interpolated because SQLite cannot bind an identifier. Every
 * caller passes one of two literals, so nothing here is ever built from a request.
 */
async function grantCatalogue(
  env: Env,
  table: "user_titles" | "user_frames",
  column: "title_id" | "frame_id",
  catalogue: "titles" | "frames",
  userId: string,
  stats: RewardStats,
): Promise<string[]> {
  const rows = await env.DB.prepare(`SELECT id, name_ar, rule_kind, rule_value FROM ${catalogue}`).all<RewardRow>();
  const earned: string[] = [];
  const now = nowIso();
  for (const row of rows.results) {
    if (!ruleSatisfied(row, stats)) continue;
    const result = await env.DB.prepare(
      `INSERT OR IGNORE INTO ${table} (user_id, ${column}, earned_at) VALUES (?, ?, ?)`,
    )
      .bind(userId, row.id, now)
      .run();
    if ((result.meta?.changes ?? 0) > 0) earned.push(row.id);
  }
  return earned;
}

/**
 * Issues every certificate the account qualifies for. Idempotent twice over: the serial is
 * derived from the account (and the khatma plan for a khatma certificate), and the unique index
 * on `(user_id, type, serial)` refuses a second row for the same one.
 */
export async function evaluateCertificates(env: Env, userId: string, stats?: RewardStats): Promise<string[]> {
  const resolved = stats ?? (await rewardStats(env, userId));
  const plan = await env.DB.prepare(
    `SELECT id FROM khatma_plans WHERE user_id = ? AND status = 'completed' ORDER BY completed_at DESC LIMIT 1`,
  )
    .bind(userId)
    .first<{ id: string }>();
  const shortId = userId.slice(-8);
  const issued: string[] = [];
  const now = nowIso();
  for (const rule of CERTIFICATE_RULES) {
    if (!rule.satisfied(resolved, plan?.id ?? null)) continue;
    const serial =
      rule.type === "khatma" && plan?.id ? `${rule.serialPrefix}-${plan.id.slice(-8)}` : `${rule.serialPrefix}-${shortId}`;
    const result = await env.DB.prepare(
      `INSERT OR IGNORE INTO certificates (id, user_id, type, title_ar, serial, issued_at) VALUES (?, ?, ?, ?, ?, ?)`,
    )
      .bind(newId(), userId, rule.type, rule.title_ar, serial, now)
      .run();
    if ((result.meta?.changes ?? 0) > 0) issued.push(rule.type);
  }
  return issued;
}

export interface RewardsEvaluation {
  titles: string[];
  frames: string[];
  certificates: string[];
}

/**
 * Grants every title, frame and certificate the account now qualifies for.
 *
 * Called from the points and worship paths, which already run on every award, so a reward can
 * never depend on the app opening the rewards screen. The certificate half is deliberately also
 * reachable on its own (`GET /me/rewards` calls it) because a khatma can be finished by a path
 * that predates this function.
 */
export async function evaluateRewards(env: Env, userId: string): Promise<RewardsEvaluation> {
  const stats = await rewardStats(env, userId);
  const titles = await grantCatalogue(env, "user_titles", "title_id", "titles", userId, stats);
  const frames = await grantCatalogue(env, "user_frames", "frame_id", "frames", userId, stats);
  const certificates = await evaluateCertificates(env, userId, stats);
  return { titles, frames, certificates };
}

interface CatalogueItem {
  id: string;
  name_ar: string;
  icon: string | null;
  rule_kind: string | null;
  rule_value: number | null;
  earned_at: string | null;
}

async function catalogueWithEarned(
  env: Env,
  catalogue: "titles" | "frames",
  joinTable: "user_titles" | "user_frames",
  joinColumn: "title_id" | "frame_id",
  userId: string,
): Promise<CatalogueItem[]> {
  const rows = await env.DB.prepare(
    `SELECT c.id, c.name_ar, c.icon, c.rule_kind, c.rule_value, e.earned_at
       FROM ${catalogue} c
       LEFT JOIN ${joinTable} e ON e.${joinColumn} = c.id AND e.user_id = ?
      ORDER BY c.rule_value ASC, c.id ASC`,
  )
    .bind(userId)
    .all<CatalogueItem>();
  return rows.results.map((row) => ({
    id: row.id,
    name_ar: row.name_ar,
    icon: row.icon ?? null,
    rule_kind: row.rule_kind ?? "none",
    rule_value: row.rule_value ?? 0,
    earned_at: row.earned_at ?? null,
  }));
}

export async function selectedRewards(env: Env, userId: string) {
  const row = await env.DB.prepare(`SELECT title_id, frame_id FROM reward_choices WHERE user_id = ?`)
    .bind(userId)
    .first<{ title_id: string | null; frame_id: string | null }>();
  return { title_id: row?.title_id ?? null, frame_id: row?.frame_id ?? null };
}

/** Everything the rewards screen draws, in one answer. Every value here is the server's. */
export async function rewardsView(env: Env, userId: string) {
  const today = nowIso().slice(0, 10);
  const [summary, earnedToday, badges, titles, frames, certificates, selected] = await Promise.all([
    getPointsSummary(env, userId),
    // The same figure `GET /points` reports, so the rewards screen and the points screen can never
    // show two different "today" numbers.
    env.DB.prepare(
      `SELECT COALESCE(SUM(amount), 0) AS total FROM point_transactions WHERE user_id = ? AND substr(created_at, 1, 10) = ?`,
    )
      .bind(userId, today)
      .first<{ total: number }>(),
    env.DB.prepare(
      `SELECT b.id, b.name_ar, b.icon, b.rule_kind, b.rule_value, ub.earned_at
         FROM badges b LEFT JOIN user_badges ub ON ub.badge_id = b.id AND ub.user_id = ?
        ORDER BY b.rule_value ASC, b.id ASC`,
    )
      .bind(userId)
      .all<CatalogueItem>(),
    catalogueWithEarned(env, "titles", "user_titles", "title_id", userId),
    catalogueWithEarned(env, "frames", "user_frames", "frame_id", userId),
    env.DB.prepare(
      `SELECT id, type, title_ar, serial, issued_at FROM certificates WHERE user_id = ? ORDER BY issued_at DESC`,
    )
      .bind(userId)
      .all<any>(),
    selectedRewards(env, userId),
  ]);

  const badgeItems: CatalogueItem[] = badges.results.map((row) => ({
    id: row.id,
    name_ar: row.name_ar,
    icon: row.icon ?? null,
    rule_kind: row.rule_kind ?? "none",
    rule_value: row.rule_value ?? 0,
    earned_at: row.earned_at ?? null,
  }));
  const certificateItems = certificates.results.map((row: any) => ({
    id: row.id,
    type: row.type,
    title_ar: row.title_ar,
    serial: row.serial,
    issued_at: row.issued_at,
  }));

  return {
    points: { ...summary, earned_today: earnedToday?.total ?? 0 },
    badges: badgeItems,
    titles,
    frames,
    certificates: certificateItems,
    selected,
    counts: {
      badges_earned: badgeItems.filter((b) => b.earned_at).length,
      badges_total: badgeItems.length,
      titles_earned: titles.filter((t) => t.earned_at).length,
      titles_total: titles.length,
      frames_earned: frames.filter((f) => f.earned_at).length,
      frames_total: frames.length,
      certificates: certificateItems.length,
    },
  };
}

/**
 * Sets the title and/or frame the person shows. A reward that was not earned is refused, not
 * quietly accepted: the client cannot grant itself a title by asking for it.
 */
export async function chooseRewards(
  env: Env,
  userId: string,
  choice: { title_id?: string | null; frame_id?: string | null },
): Promise<{ title_id: string | null; frame_id: string | null }> {
  const current = await selectedRewards(env, userId);
  const nextTitle = choice.title_id === undefined ? current.title_id : choice.title_id;
  const nextFrame = choice.frame_id === undefined ? current.frame_id : choice.frame_id;

  if (nextTitle) {
    const owned = await env.DB.prepare(`SELECT 1 AS ok FROM user_titles WHERE user_id = ? AND title_id = ?`)
      .bind(userId, nextTitle)
      .first();
    if (!owned) throw new Error("title_not_earned");
  }
  if (nextFrame) {
    const owned = await env.DB.prepare(`SELECT 1 AS ok FROM user_frames WHERE user_id = ? AND frame_id = ?`)
      .bind(userId, nextFrame)
      .first();
    if (!owned) throw new Error("frame_not_earned");
  }

  await env.DB.prepare(
    `INSERT INTO reward_choices (user_id, title_id, frame_id, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET title_id = ?2, frame_id = ?3, updated_at = ?4`,
  )
    .bind(userId, nextTitle, nextFrame, nowIso())
    .run();
  return { title_id: nextTitle, frame_id: nextFrame };
}
