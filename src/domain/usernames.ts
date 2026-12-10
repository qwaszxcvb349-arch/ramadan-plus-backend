/** Reserved so nobody can pass themselves off as the app, its support, or a religious authority. */
export const RESERVED_USERNAMES = new Set([
  "admin", "administrator", "root", "support", "help", "official", "ramadan", "ramadanplus",
  "ramadan_plus", "ramadanplusapp", "quran", "quranplus", "system", "moderator", "mod", "staff",
  "team", "instinct", "security", "info", "contact", "about", "settings", "me", "you", "null",
  "undefined", "test", "user", "ahmed", "mohamed", "muhammad", "allah", "islam", "fatwa", "sheikh",
  "sharia", "imam", "azhar", "haramain", "makkah", "madinah", "kaaba",
]);

export const USERNAME_PATTERN = /^[a-z0-9_]{3,20}$/;

export function normalizeUsername(input: string): string {
  return input.trim().toLowerCase();
}

export type UsernameProblem = "pattern" | "reserved" | null;

export function validateUsername(input: string): UsernameProblem {
  const name = normalizeUsername(input);
  if (!USERNAME_PATTERN.test(name)) return "pattern";
  if (RESERVED_USERNAMES.has(name)) return "reserved";
  // No all-digit names: they look like phone numbers and invite impersonation.
  if (/^\d+$/.test(name)) return "pattern";
  return null;
}
