/**
 * Which day of Ramadan a date is.
 *
 * One copy, because a second copy drifts: the daily deeds, the group khatma's daily target and
 * anything else that says "day 9" must all agree on what day it is.
 */
export const RAMADAN_START = "2027-02-18";
export const RAMADAN_DAYS = 30;

export function todayInCairo(): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo" }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

export function ramadanDayFor(date: string): number {
  const start = Date.parse(`${RAMADAN_START}T00:00:00Z`);
  const target = Date.parse(`${date}T00:00:00Z`);
  const day = Math.floor((target - start) / 86400000) + 1;
  return Math.min(RAMADAN_DAYS, Math.max(1, day));
}

/** Days left in Ramadan including today. Never 0: a target divided by zero is not a target. */
export function daysLeftInRamadan(date: string): number {
  return Math.max(1, RAMADAN_DAYS - ramadanDayFor(date) + 1);
}
