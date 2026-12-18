import type { Env } from "../env";
import { newId } from "../lib/ids";
import { nowIso } from "../lib/http";

/** Server constants. The app never sends an amount; it names an event kind. */
export const POINT_VALUES: Record<string, number> = {
  quran_page: 5,
  morning_adhkar: 10,
  evening_adhkar: 10,
  daily_deed: 15,
  wird_complete: 20,
  fajr_record: 25,
  khatma_complete: 200,
  // A day of tasbih, counted once however many times the phone replays it.
  tasbih_daily: 5,
};

export const LEVELS = [0, 100, 300, 600, 1000, 1500, 2200, 3000, 4000, 5200, 6600, 8200, 10000];

export const LEVEL_NAMES_AR = [
  "بداية الطريق",
  "نور",
  "بركة",
  "إخلاص",
  "صبر",
  "تقوى",
  "إحسان",
  "خشوع",
  "ثبات",
  "همة",
  "أثر",
  "ختمة",
  "رضا",
];

export function levelFor(balance: number): number {
  let level = 1;
  for (let i = 0; i < LEVELS.length; i++) {
    if (balance >= LEVELS[i]!) level = i + 1;
  }
  return level;
}

export function nextLevelAt(balance: number): number | null {
  for (const threshold of LEVELS) {
    if (threshold > balance) return threshold;
  }
  return null;
}

export interface AwardResult {
  awarded: number;
  balance: number;
  duplicate: boolean;
  level: number;
}

/**
 * Awards points for one event. Idempotent on (user_id, kind, source_id): replaying the same
 * pair credits nothing and returns duplicate: true. The amount comes from POINT_VALUES only.
 */
export async function awardPoints(
  env: Env,
  userId: string,
  kind: string,
  sourceId: string,
): Promise<AwardResult> {
  const amount = POINT_VALUES[kind];
  if (amount === undefined) throw new Error(`unknown point kind: ${kind}`);

  const eventId = newId();
  const txId = newId();
  const now = nowIso();

  const results = await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO point_events (id, user_id, kind, source_id, amount, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(eventId, userId, kind, sourceId, amount, now),
    env.DB.prepare(
      `INSERT INTO point_accounts (user_id, balance, level, updated_at) VALUES (?, 0, 1, ?)
       ON CONFLICT(user_id) DO NOTHING`,
    ).bind(userId, now),
    env.DB.prepare(
      `UPDATE point_accounts
          SET balance = balance + COALESCE((SELECT amount FROM point_events WHERE id = ?1), 0),
              updated_at = ?2
        WHERE user_id = ?3
          AND EXISTS (SELECT 1 FROM point_events WHERE id = ?1)`,
    ).bind(eventId, now, userId),
    env.DB.prepare(
      `INSERT INTO point_transactions (id, user_id, kind, amount, balance_after, source_id, created_at)
       SELECT ?1, ?2, ?3, pe.amount,
              (SELECT balance FROM point_accounts WHERE user_id = ?2), ?4, ?5
         FROM point_events pe WHERE pe.id = ?6`,
    ).bind(txId, userId, kind, sourceId, now, eventId),
  ]);

  const inserted = (results[0]?.meta?.changes ?? 0) > 0;
  const account = await env.DB.prepare(`SELECT balance, level FROM point_accounts WHERE user_id = ?`)
    .bind(userId)
    .first<{ balance: number; level: number }>();
  const balance = account?.balance ?? 0;
  const level = levelFor(balance);
  if (account && account.level !== level) {
    await env.DB.prepare(`UPDATE point_accounts SET level = ? WHERE user_id = ?`).bind(level, userId).run();
  }
  return { awarded: inserted ? amount : 0, balance, duplicate: !inserted, level };
}

export async function getPointsSummary(env: Env, userId: string) {
  const account = await env.DB.prepare(`SELECT balance, level FROM point_accounts WHERE user_id = ?`)
    .bind(userId)
    .first<{ balance: number; level: number }>();
  const balance = account?.balance ?? 0;
  const level = levelFor(balance);
  return {
    balance,
    level,
    level_name_ar: LEVEL_NAMES_AR[level - 1] ?? LEVEL_NAMES_AR[0],
    next_level_at: nextLevelAt(balance),
    points_to_next_level: nextLevelAt(balance) === null ? 0 : nextLevelAt(balance)! - balance,
  };
}

interface BadgeRule {
  id: string;
  kind: "points" | "fajr_days" | "khatma_complete";
  value: number;
}

const BADGE_RULES: BadgeRule[] = [
  { id: "points_100", kind: "points", value: 100 },
  { id: "points_500", kind: "points", value: 500 },
  { id: "points_1000", kind: "points", value: 1000 },
  { id: "fajr_3", kind: "fajr_days", value: 3 },
  { id: "fajr_7", kind: "fajr_days", value: 7 },
  { id: "fajr_15", kind: "fajr_days", value: 15 },
  { id: "fajr_30", kind: "fajr_days", value: 30 },
  { id: "khatma_complete", kind: "khatma_complete", value: 1 },
];

/** Grants any badge whose rule the user now satisfies. Idempotent. */
export async function evaluateBadges(env: Env, userId: string): Promise<string[]> {
  const [account, fajr, khatma] = await Promise.all([
    env.DB.prepare(`SELECT balance FROM point_accounts WHERE user_id = ?`).bind(userId).first<{ balance: number }>(),
    env.DB.prepare(`SELECT COUNT(*) AS days FROM fajr_records WHERE user_id = ?`).bind(userId).first<{ days: number }>(),
    env.DB.prepare(`SELECT COUNT(*) AS done FROM khatma_plans WHERE user_id = ? AND status = 'completed'`)
      .bind(userId)
      .first<{ done: number }>(),
  ]);
  const stats = {
    points: account?.balance ?? 0,
    fajr_days: fajr?.days ?? 0,
    khatma_complete: khatma?.done ?? 0,
  };
  const earned: string[] = [];
  const now = nowIso();
  for (const rule of BADGE_RULES) {
    if (stats[rule.kind] < rule.value) continue;
    const res = await env.DB.prepare(
      `INSERT OR IGNORE INTO user_badges (user_id, badge_id, earned_at) VALUES (?, ?, ?)`,
    )
      .bind(userId, rule.id, now)
      .run();
    if ((res.meta?.changes ?? 0) > 0) earned.push(rule.id);
  }
  return earned;
}
