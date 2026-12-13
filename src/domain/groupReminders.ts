/**
 * When a group reminder should fire, and what to do with one that is late.
 *
 * The decision is a pure function so the cron and the tests agree: a reminder that was due while the
 * cron was down is marked, not delivered, because yesterday's "iftar in ten minutes" arriving today
 * is worse than not arriving at all.
 */

export type ReminderDecision = "fire" | "skip" | "stale";

export interface ReminderRow {
  scheduled_at: string;
  repeat_rule: string;
  last_fired_at: string | null;
}

/** How late is too late: past this, the reminder is marked rather than sent. */
export const STALE_AFTER_MS = 60 * 60 * 1000;

/**
 * fire  - due now, within the window, and not already fired for this occurrence
 * skip  - not due yet, or already fired for this occurrence
 * stale - was due more than an hour ago: mark it and move on without notifying anybody
 */
export function decide(reminder: ReminderRow, now: Date): ReminderDecision {
  const due = new Date(reminder.scheduled_at).getTime();
  if (!Number.isFinite(due)) return "stale";
  if (reminder.last_fired_at && new Date(reminder.last_fired_at).getTime() >= due) return "skip";
  if (due > now.getTime()) return "skip";
  if (now.getTime() - due > STALE_AFTER_MS) return "stale";
  return "fire";
}

/**
 * The next occurrence of a repeating reminder, or null for a one-off.
 *
 * A daily reminder keeps the clock time it was set for: the next occurrence is the next whole day
 * after the one that just fired, counted from the reminder's own schedule, never from when the cron
 * happened to run. That is what stops a 10-minute cron from drifting a 07:00 reminder to 07:04 and
 * then 07:09.
 */
export function nextOccurrence(reminder: ReminderRow, now: Date): string | null {
  if (reminder.repeat_rule !== "daily") return null;
  const due = new Date(reminder.scheduled_at).getTime();
  if (!Number.isFinite(due)) return null;
  const day = 24 * 60 * 60 * 1000;
  let next = due + day;
  // If the cron was down for several days, catch up to the next future occurrence in one step
  // rather than firing every missed day in a burst.
  while (next <= now.getTime()) next += day;
  return new Date(next).toISOString();
}
