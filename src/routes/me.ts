import { Hono } from "hono";
import { z } from "zod";
import type { Context } from "hono";
import type { App } from "../types";
import { auth, getUserById, mapSettings, requireAuth, serializeMe } from "../lib/auth";
import type { UserRow } from "../lib/auth";
import { deleteAccount } from "../lib/account";
import { ApiError, errors, nowIso, parseJson } from "../lib/http";
import { newCode } from "../lib/ids";
import { enforceRateLimit } from "../lib/ratelimit";
import { normalizeUsername, validateUsername } from "../domain/usernames";

const me = new Hono<App>();

me.get("/me", requireAuth, async (c) => {
  const { user } = auth(c);
  return c.json(await serializeMe(c, c.env, user));
});

me.patch("/me", requireAuth, async (c) => {
  const { user } = auth(c);
  const body = await parseJson(
    c,
    z.object({
      display_name: z.string().min(1).max(60).optional(),
      // The unique handle, settable from the profile screen in the same call as the rest of it.
      username: z.string().min(1).max(40).optional(),
      bio: z.string().max(300).optional(),
      avatar_media_id: z.string().max(40).nullable().optional(),
      country: z.string().max(60).optional(),
      timezone: z.string().max(60).optional(),
    }),
  );
  if (body.username !== undefined) {
    await enforceRateLimit(c.env, "username", user.id, 5, 60);
    await setUsername(c, user, body.username);
  }
  if (body.avatar_media_id) {
    const owned = await c.env.DB.prepare(`SELECT id FROM media WHERE id = ? AND owner_id = ?`)
      .bind(body.avatar_media_id, user.id)
      .first();
    if (!owned) throw errors.validation({ avatar_media_id: "Unknown media." });
  }
  await c.env.DB.prepare(
    `UPDATE users SET display_name = COALESCE(?, display_name),
            display_name_auto = CASE WHEN ? IS NULL THEN display_name_auto ELSE 0 END,
            bio = COALESCE(?, bio),
            avatar_media_id = COALESCE(?, avatar_media_id), country = COALESCE(?, country),
            timezone = COALESCE(?, timezone), updated_at = ? WHERE id = ?`,
  )
    .bind(
      body.display_name ?? null,
      body.display_name ?? null,
      body.bio ?? null,
      body.avatar_media_id === undefined ? null : body.avatar_media_id,
      body.country ?? null,
      body.timezone ?? null,
      nowIso(),
      user.id,
    )
    .run();
  const fresh = await getUserById(c.env, user.id);
  return c.json(await serializeMe(c, c.env, fresh!));
});


/** The Arabic sentence for each reason a username cannot be used. The code travels beside it. */
const USERNAME_MESSAGES: Record<string, string> = {
  pattern: "الاسم لازم يكون من ٣ لـ٢٠ حرف: حروف إنجليزي صغيرة أو أرقام أو _ بس.",
  reserved: "الاسم ده محجوز. جرّب اسم تاني.",
  taken: "الاسم ده متاخد. جرّب اسم تاني.",
};

/**
 * Set the one username this account owns.
 *
 * Stored lowercase, so uniqueness is case-insensitive without a second index, and the rule is
 * checked here once for both doors - `PATCH /me` and `PUT /me/username` - so the two cannot drift.
 */
async function setUsername(c: Context<App>, user: UserRow, raw: string) {
  const name = normalizeUsername(raw);
  const problem = validateUsername(name);
  if (problem) {
    const message = USERNAME_MESSAGES[problem] ?? USERNAME_MESSAGES.pattern!;
    // The sentence is Arabic and top-level, because it is shown to a person; the field copy stays
    // for a client that already reads `fields`, and `reason` for one that branches on the rule.
    throw new ApiError("username_invalid", 400, message, { reason: problem, fields: { username: message } });
  }
  if (user.username === name) return user;

  const recent = user.username_changed_at ? Date.now() - new Date(user.username_changed_at).getTime() : Infinity;
  if (recent < 30 * 24 * 60 * 60 * 1000 && user.username_change_count >= 3) {
    throw new ApiError("username_change_limit", 403, "غيّرت اسمك كتير الشهر ده. جرّب تاني الشهر الجاي.");
  }

  const taken = await c.env.DB.prepare(`SELECT id FROM users WHERE username = ?`).bind(name).first<{ id: string }>();
  if (taken && taken.id !== user.id) {
    throw errors.conflict(USERNAME_MESSAGES.taken!, { reason: "taken", username: name });
  }
  try {
    await c.env.DB.prepare(
      `UPDATE users SET username = ?, username_changed_at = ?, username_change_count = username_change_count + 1, updated_at = ? WHERE id = ?`,
    )
      .bind(name, nowIso(), nowIso(), user.id)
      .run();
  } catch (err) {
    // Two people claiming the same name in the same instant: the unique index decides, and the one
    // who lost gets the same 409 the check above would have given them.
    if (/UNIQUE constraint failed/i.test(err instanceof Error ? err.message : String(err))) {
      throw errors.conflict(USERNAME_MESSAGES.taken!, { reason: "taken", username: name });
    }
    throw err;
  }
  const fresh = await getUserById(c.env, user.id);
  if (!fresh) throw errors.internal();
  return fresh;
}

me.put("/me/username", requireAuth, async (c) => {
  const { user } = auth(c);
  await enforceRateLimit(c.env, "username", user.id, 5, 60);
  const body = await parseJson(c, z.object({ username: z.string().min(1).max(40) }));
  return c.json(await serializeMe(c, c.env, await setUsername(c, user, body.username)));
});

me.get("/usernames/:name/available", async (c) => {
  await enforceRateLimit(c.env, "username-check", c.req.header("cf-connecting-ip") ?? "anon", 20, 60);
  const name = normalizeUsername(c.req.param("name"));
  const problem = validateUsername(name);
  if (problem) return c.json({ username: name, available: false, reason: problem });
  const taken = await c.env.DB.prepare(`SELECT id FROM users WHERE username = ?`).bind(name).first();
  // The answer is a yes or a no about a name somebody typed, and nothing else: no id, no hint about
  // who holds it, so this cannot be used to look people up.
  return c.json({ username: name, available: !taken, reason: taken ? "taken" : null });
});

me.get("/usernames/check", async (c) => {
  await enforceRateLimit(c.env, "username-check", c.req.header("cf-connecting-ip") ?? "anon", 20, 60);
  const raw = c.req.query("username") ?? "";
  const name = normalizeUsername(raw);
  const problem = validateUsername(name);
  if (problem) return c.json({ available: false, reason: problem });
  const taken = await c.env.DB.prepare(`SELECT id FROM users WHERE username = ?`).bind(name).first();
  return c.json({ available: !taken, reason: taken ? "taken" : null });
});

me.get("/me/friend-code", requireAuth, async (c) => {
  const { user } = auth(c);
  return c.json({ friend_code: user.friend_code });
});

me.post("/me/friend-code/rotate", requireAuth, async (c) => {
  const { user } = auth(c);
  await enforceRateLimit(c.env, "friend-code", user.id, 3, 3600);
  const code = newCode(6);
  await c.env.DB.prepare(`UPDATE users SET friend_code = ?, updated_at = ? WHERE id = ?`).bind(code, nowIso(), user.id).run();
  return c.json({ friend_code: code });
});

me.get("/me/settings", requireAuth, async (c) => {
  const { user } = auth(c);
  const row = await c.env.DB.prepare(`SELECT * FROM user_settings WHERE user_id = ?`).bind(user.id).first<any>();
  const list = await c.env.DB.prepare(
    `SELECT user_id FROM status_visibility_entries WHERE owner_id = ? ORDER BY user_id`,
  )
    .bind(user.id)
    .all<{ user_id: string }>();
  return c.json({ ...mapSettings(row ?? {}), status_visibility_list: (list.results ?? []).map((r) => r.user_id) });
});

me.patch("/me/settings", requireAuth, async (c) => {
  const { user } = auth(c);
  const body = await parseJson(
    c,
    z.object({
      phone_visible_to_friends: z.boolean().optional(),
      read_receipts: z.boolean().optional(),
      status_visibility: z.enum(["friends", "nobody", "friends_except", "only"]).optional(),
      // The list behind friends_except (excluded) and only (allowed). Replaced whole, never merged,
      // so the app sends the list it wants and cannot leave a stale entry behind.
      status_visibility_list: z.array(z.string().min(1).max(64)).max(500).optional(),
      notifications: z
        .object({
          prayer: z.boolean().optional(),
          suhoor: z.boolean().optional(),
          iftar: z.boolean().optional(),
          adhkar: z.boolean().optional(),
          wird: z.boolean().optional(),
          fajr: z.boolean().optional(),
          daily_deed: z.boolean().optional(),
          messages: z.boolean().optional(),
          gifts: z.boolean().optional(),
          groups: z.boolean().optional(),
        })
        .optional(),
      quiet_hours: z
        .object({ enabled: z.boolean(), from: z.string().max(5).optional(), to: z.string().max(5).optional() })
        .optional(),
      locale: z.string().max(10).optional(),
      theme: z.enum(["dark", "light"]).optional(),
    }),
  );
  const n = body.notifications ?? {};
  const q = body.quiet_hours;
  const bool = (v: boolean | undefined) => (v === undefined ? null : v ? 1 : 0);
  await c.env.DB.prepare(
    `UPDATE user_settings SET
       phone_visible_to_friends = COALESCE(?, phone_visible_to_friends),
       read_receipts = COALESCE(?, read_receipts),
       status_visibility = COALESCE(?, status_visibility),
       notif_prayer = COALESCE(?, notif_prayer),
       notif_suhoor = COALESCE(?, notif_suhoor),
       notif_iftar = COALESCE(?, notif_iftar),
       notif_adhkar = COALESCE(?, notif_adhkar),
       notif_wird = COALESCE(?, notif_wird),
       notif_fajr = COALESCE(?, notif_fajr),
       notif_daily_deed = COALESCE(?, notif_daily_deed),
       notif_messages = COALESCE(?, notif_messages),
       notif_gifts = COALESCE(?, notif_gifts),
       notif_groups = COALESCE(?, notif_groups),
       quiet_hours_enabled = COALESCE(?, quiet_hours_enabled),
       quiet_from = COALESCE(?, quiet_from),
       quiet_to = COALESCE(?, quiet_to),
       locale = COALESCE(?, locale),
       theme = COALESCE(?, theme),
       updated_at = ?
     WHERE user_id = ?`,
  )
    .bind(
      bool(body.phone_visible_to_friends),
      bool(body.read_receipts),
      body.status_visibility ?? null,
      bool(n.prayer),
      bool(n.suhoor),
      bool(n.iftar),
      bool(n.adhkar),
      bool(n.wird),
      bool(n.fajr),
      bool(n.daily_deed),
      bool(n.messages),
      bool(n.gifts),
      bool(n.groups),
      q ? (q.enabled ? 1 : 0) : null,
      q?.from ?? null,
      q?.to ?? null,
      body.locale ?? null,
      body.theme ?? null,
      nowIso(),
      user.id,
    )
    .run();
  // The list is replaced as a whole, and only when the request carries it or the mode moves to one
  // that has no list. That way a PATCH that only changes the theme never touches who can see what.
  if (
    body.status_visibility_list !== undefined ||
    body.status_visibility === "friends" ||
    body.status_visibility === "nobody"
  ) {
    const current = await c.env.DB.prepare(`SELECT status_visibility FROM user_settings WHERE user_id = ?`)
      .bind(user.id)
      .first<{ status_visibility: string }>();
    const mode = body.status_visibility ?? current?.status_visibility ?? "friends";
    const kind = mode === "only" ? "allow" : mode === "friends_except" ? "exclude" : null;
    const wanted = Array.from(new Set(body.status_visibility_list ?? [])).filter((id) => id !== user.id);
    await c.env.DB.prepare(`DELETE FROM status_visibility_entries WHERE owner_id = ?`).bind(user.id).run();
    if (kind && wanted.length > 0) {
      // Only ids that exist: an unknown id would otherwise fail the foreign key and turn a typo into
      // a 500. A number that is not an account simply is not on the list.
      const marks = wanted.map(() => "?").join(",");
      const known = await c.env.DB.prepare(`SELECT id FROM users WHERE id IN (${marks})`)
        .bind(...wanted)
        .all<{ id: string }>();
      const ids = (known.results ?? []).map((r) => r.id);
      for (let i = 0; i < ids.length; i += 30) {
        const chunk = ids.slice(i, i + 30);
        await c.env.DB.prepare(
          `INSERT INTO status_visibility_entries (owner_id, user_id, kind) VALUES ${chunk.map(() => "(?, ?, ?)").join(",")}`,
        )
          .bind(...chunk.flatMap((id) => [user.id, id, kind]))
          .run();
      }
    }
  }
  const row = await c.env.DB.prepare(`SELECT * FROM user_settings WHERE user_id = ?`).bind(user.id).first<any>();
  const list = await c.env.DB.prepare(
    `SELECT user_id FROM status_visibility_entries WHERE owner_id = ? ORDER BY user_id`,
  )
    .bind(user.id)
    .all<{ user_id: string }>();
  return c.json({ ...mapSettings(row ?? {}), status_visibility_list: (list.results ?? []).map((r) => r.user_id) });
});

export default me;

/**
 * Delete the account the token belongs to. There is no user id anywhere in the request: the token
 * is the only identifier, so it is not possible to delete someone else by guessing an id.
 *
 * 204 and the account is gone; anything else and the account is untouched, because the deletion is
 * one transaction. A second call gets 401 - the token stops authenticating the moment the user row
 * is gone - which the app treats as already deleted.
 */
me.delete("/accounts/me", requireAuth, async (c) => {
  const { user } = auth(c);
  const summary = await deleteAccount(c.env, user.id);
  console.log(JSON.stringify({ event: "account_deleted", user: user.id, ...summary }));
  try {
    const stub = c.env.INBOX.get(c.env.INBOX.idFromName(user.id));
    const closing = stub.fetch("https://inbox/close", { method: "POST" });
    try {
      c.executionCtx.waitUntil(closing);
    } catch {
      void closing;
    }
  } catch {
    // A closed socket is a courtesy; the account is already gone and the socket cannot write.
  }
  return c.body(null, 204);
});
