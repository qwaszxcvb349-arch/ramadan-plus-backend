import { Hono } from "hono";
import { z } from "zod";
import type { App } from "../types";
import { errors, parseJson } from "../lib/http";
import { auth, requireAuth } from "../lib/auth";
import { enforceRateLimit } from "../lib/ratelimit";

/**
 * Matching an address book against the numbers that have accounts.
 *
 * Plain numbers, never hashes: a SHA-256 of an E.164 number is reversible by enumerating the number
 * space, so a hash would buy no privacy while adding a contract two codebases have to keep in sync.
 * The client holds the plain number anyway, and this route only answers which of them have accounts.
 */
const contacts = new Hono<App>();

/** A real address book is a few hundred entries; one call should cover it. */
const MAX_PHONES = 300;
/** D1 accepts 100 bound parameters per statement, so chunks stay below that with the extra binds. */
const CHUNK = 90;
/** Six calls a minute covers a first sync plus a re-sync and retries, and caps the route at 1,800 numbers a minute. */
const CALLS_PER_MINUTE = 6;
/** Reported rejections are capped so a malformed body cannot make a large response. */
const MAX_REPORTED_REJECTIONS = 50;

const E164 = /^\+[1-9]\d{7,14}$/;

contacts.post("/contacts/match", requireAuth, async (c) => {
  const { user } = auth(c);
  await enforceRateLimit(c.env, "contacts-match", user.id, CALLS_PER_MINUTE, 60);
  const body = await parseJson(c, z.object({ phones: z.array(z.unknown()).min(1).max(MAX_PHONES) }));

  const rejected: { index: number; reason: string }[] = [];
  const seen = new Set<string>();
  const wanted: string[] = [];
  body.phones.forEach((raw, index) => {
    if (typeof raw !== "string" || !E164.test(raw.trim())) {
      rejected.push({ index, reason: "not_e164" });
      return;
    }
    const phone = raw.trim();
    if (seen.has(phone)) return; // A duplicate is not an error; it would just be the same answer twice.
    seen.add(phone);
    wanted.push(phone);
  });

  const matches: {
    phone: string;
    user_id: string;
    display_name: string;
    is_self: boolean;
    is_friend: boolean;
  }[] = [];

  for (let i = 0; i < wanted.length; i += CHUNK) {
    const chunk = wanted.slice(i, i + CHUNK);
    const marks = chunk.map(() => "?").join(",");
    const found = await c.env.DB.prepare(
      `SELECT pn.phone, pn.user_id, u.display_name, u.is_suspended
         FROM phone_numbers pn JOIN users u ON u.id = pn.user_id
        WHERE pn.phone IN (${marks})`,
    )
      .bind(...chunk)
      .all<{ phone: string; user_id: string; display_name: string; is_suspended: number }>();

    const rows = found.results.filter((r) => r.is_suspended !== 1);
    if (rows.length === 0) continue;
    const ids = rows.map((r) => r.user_id);

    // Blocks answer exactly as an unknown number does, the same rule the single lookup follows.
    const ids_marks = ids.map(() => "?").join(",");
    const blocked = await c.env.DB.batch([
      c.env.DB.prepare(`SELECT blocked_id AS id FROM blocks WHERE user_id = ? AND blocked_id IN (${ids_marks})`).bind(
        user.id,
        ...ids,
      ),
      c.env.DB.prepare(`SELECT user_id AS id FROM blocks WHERE blocked_id = ? AND user_id IN (${ids_marks})`).bind(
        user.id,
        ...ids,
      ),
    ]);
    const blockedIds = new Set<string>();
    for (const result of blocked) {
      for (const row of (result.results ?? []) as { id: string }[]) blockedIds.add(row.id);
    }

    // friends stores each pair once, ordered by id, so the caller can be on either side.
    const friends = await c.env.DB.batch([
      c.env.DB.prepare(`SELECT friend_id AS id FROM friends WHERE user_id = ? AND friend_id IN (${ids_marks})`).bind(
        user.id,
        ...ids,
      ),
      c.env.DB.prepare(`SELECT user_id AS id FROM friends WHERE friend_id = ? AND user_id IN (${ids_marks})`).bind(
        user.id,
        ...ids,
      ),
    ]);
    const friendIds = new Set<string>();
    for (const result of friends) {
      for (const row of (result.results ?? []) as { id: string }[]) friendIds.add(row.id);
    }

    for (const row of rows) {
      if (row.user_id !== user.id && blockedIds.has(row.user_id)) continue;
      matches.push({
        phone: row.phone,
        user_id: row.user_id,
        display_name: row.display_name,
        is_self: row.user_id === user.id,
        is_friend: row.user_id === user.id ? false : friendIds.has(row.user_id),
      });
    }
  }

  // The order of the answer follows the order of the request, so the client can map back by index
  // without trusting us to preserve anything.
  const order = new Map(wanted.map((phone, i) => [phone, i]));
  matches.sort((a, b) => (order.get(a.phone) ?? 0) - (order.get(b.phone) ?? 0));

  return c.json({
    checked: wanted.length,
    matched: matches.length,
    matches,
    rejected: rejected.slice(0, MAX_REPORTED_REJECTIONS),
    rejected_count: rejected.length,
  });
});

export default contacts;
