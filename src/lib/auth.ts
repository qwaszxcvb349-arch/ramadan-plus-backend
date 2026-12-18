import type { Context, MiddlewareHandler } from "hono";
import type { Env } from "../env";
import { ApiError, errors, nowIso } from "./http";
import { newCode, newId, randomToken } from "./ids";
import { sha256Hex, signJwt, verifyJwt } from "./crypto";
import { retryOnOverload } from "./d1";

export interface UserRow {
  id: string;
  account_type: "anonymous" | "google" | "email";
  email: string | null;
  email_verified: number;
  password_hash: string | null;
  password_salt: string | null;
  google_sub: string | null;
  display_name: string;
  username: string | null;
  username_changed_at: string | null;
  username_change_count: number;
  avatar_media_id: string | null;
  bio: string | null;
  country: string | null;
  timezone: string;
  friend_code: string;
  is_suspended: number;
  created_at: string;
  updated_at: string;
}

export async function getUserById(env: Env, id: string): Promise<UserRow | null> {
  // Every authenticated request starts here, so this is the query a burst hits first. A rejection
  // from D1's overload guard means it never ran, and one jittered retry is worth making.
  return retryOnOverload(() => env.DB.prepare(`SELECT * FROM users WHERE id = ?`).bind(id).first<UserRow>());
}

export async function createUser(
  env: Env,
  input: {
    accountType: "anonymous" | "google" | "email";
    displayName: string;
    /** True when the server made the name up, so the app knows the person still has to send theirs. */
    displayNameAuto?: boolean;
    email?: string | null;
    emailVerified?: boolean;
    passwordHash?: string | null;
    passwordSalt?: string | null;
    googleSub?: string | null;
    timezone?: string;
  },
): Promise<UserRow> {
  const now = nowIso();
  const id = newId();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, account_type, email, email_verified, password_hash, password_salt, google_sub,
                          display_name, display_name_auto, username, avatar_media_id, bio, country, timezone,
                          friend_code, is_suspended, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, 0, ?, ?)`,
    ).bind(
      id,
      input.accountType,
      input.email ?? null,
      input.emailVerified ? 1 : 0,
      input.passwordHash ?? null,
      input.passwordSalt ?? null,
      input.googleSub ?? null,
      input.displayName,
      input.displayNameAuto ? 1 : 0,
      input.timezone ?? "Africa/Cairo",
      newCode(6),
      now,
      now,
    ),
    env.DB.prepare(
      `INSERT INTO user_settings (user_id, updated_at) VALUES (?, ?)`,
    ).bind(id, now),
    env.DB.prepare(
      `INSERT INTO point_accounts (user_id, balance, level, updated_at) VALUES (?, 0, 1, ?)`,
    ).bind(id, now),
  ]);
  const created = await getUserById(env, id);
  if (!created) throw errors.internal();
  return created;
}

export async function upsertDevice(
  env: Env,
  userId: string,
  deviceKey: string,
  name?: string,
  platform?: string,
): Promise<string> {
  const existing = await env.DB.prepare(`SELECT id FROM devices WHERE user_id = ? AND device_key = ?`)
    .bind(userId, deviceKey)
    .first<{ id: string }>();
  const now = nowIso();
  if (existing) {
    await env.DB.prepare(`UPDATE devices SET last_seen_at = ?, name = COALESCE(?, name), platform = COALESCE(?, platform) WHERE id = ?`)
      .bind(now, name ?? null, platform ?? null, existing.id)
      .run();
    return existing.id;
  }
  const id = newId();
  await env.DB.prepare(
    `INSERT INTO devices (id, user_id, device_key, name, platform, locale, last_seen_at, created_at)
     VALUES (?, ?, ?, ?, ?, 'ar', ?, ?)`,
  )
    .bind(id, userId, deviceKey, name ?? null, platform ?? null, now, now)
    .run();
  return id;
}

export interface Tokens {
  access_token: string;
  access_expires_at: string;
  refresh_token: string;
  refresh_expires_at: string;
  token_type: "Bearer";
}

export async function issueTokens(env: Env, userId: string, deviceId: string): Promise<Tokens> {
  const accessTtl = Number(env.ACCESS_TOKEN_TTL_SECONDS ?? 1800);
  const refreshTtl = Number(env.REFRESH_TOKEN_TTL_SECONDS ?? 5184000);
  const now = Math.floor(Date.now() / 1000);
  // The account's token epoch travels inside the token. Changing the password bumps the account's
  // epoch, which ends every token minted before it - no timestamps to compare, so a token issued in
  // the same second as the change is not caught by accident.
  const epochRow = await env.DB.prepare(`SELECT token_epoch FROM users WHERE id = ?`).bind(userId).first<{ token_epoch: number }>();
  const access = await signJwt(
    { sub: userId, did: deviceId, iat: now, exp: now + accessTtl, epoch: epochRow?.token_epoch ?? 0 },
    env.JWT_SECRET,
  );
  const refresh = randomToken(32);
  const refreshHash = await sha256Hex(refresh);
  const sessionId = newId();
  await env.DB.prepare(
    `INSERT INTO sessions (id, user_id, device_id, refresh_hash, issued_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      sessionId,
      userId,
      deviceId,
      refreshHash,
      nowIso(),
      new Date(Date.now() + refreshTtl * 1000).toISOString(),
    )
    .run();
  return {
    access_token: access,
    access_expires_at: new Date((now + accessTtl) * 1000).toISOString(),
    refresh_token: refresh,
    refresh_expires_at: new Date(Date.now() + refreshTtl * 1000).toISOString(),
    token_type: "Bearer",
  };
}

/**
 * Rotating refresh. A token that was already rotated is treated as stolen: the whole device
 * session is revoked, so a replay cannot ride along with the legitimate client.
 */
export async function rotateRefreshToken(env: Env, refreshToken: string): Promise<Tokens> {
  const hash = await sha256Hex(refreshToken);
  const session = await env.DB.prepare(`SELECT * FROM sessions WHERE refresh_hash = ?`)
    .bind(hash)
    .first<{ id: string; user_id: string; device_id: string; expires_at: string; rotated_at: string | null; revoked_at: string | null }>();
  if (!session) throw errors.unauthorized("Invalid refresh token.");
  if (session.revoked_at || session.rotated_at) {
    await env.DB.prepare(`UPDATE sessions SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL`)
      .bind(nowIso(), session.device_id)
      .run();
    throw errors.unauthorized("Refresh token reuse detected; session revoked.");
  }
  if (new Date(session.expires_at).getTime() < Date.now()) throw errors.unauthorized("Refresh token expired.");
  const user = await getUserById(env, session.user_id);
  if (!user || user.is_suspended) throw errors.unauthorized("Account unavailable.");

  const tokens = await issueTokens(env, session.user_id, session.device_id);
  const newHash = await sha256Hex(tokens.refresh_token);
  await env.DB.prepare(`UPDATE sessions SET rotated_at = ?, replaced_by = ? WHERE id = ?`)
    .bind(nowIso(), newHash, session.id)
    .run();
  return tokens;
}

export interface AuthContext {
  user: UserRow;
  deviceId: string;
}

export const requireAuth: MiddlewareHandler<{ Bindings: Env; Variables: { auth: AuthContext } }> = async (c, next) => {
  const header = c.req.header("authorization") ?? "";
  const token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  if (!token) throw errors.unauthorized();
  const payload = await verifyJwt(token, c.env.JWT_SECRET);
  if (!payload) throw errors.unauthorized("Invalid access token.");
  if (payload.exp * 1000 < Date.now()) throw errors.tokenExpired();
  const user = await getUserById(c.env, payload.sub);
  if (!user || user.is_suspended) throw errors.unauthorized("Account unavailable.");
  // A password recovery ends every session, including the access tokens already handed out: a JWT
  // carries no server-side state, so the account keeps the cut-off and this is where it is read.
  const cutoff = (user as any).tokens_valid_after as string | null | undefined;
  // A token minted before the account's current epoch ended when the password changed. Compared as
  // a counter rather than a timestamp: two events in the same second are still ordered.
  if ((payload.epoch ?? 0) !== ((user as any).token_epoch ?? 0)) {
    throw new ApiError("session_ended", 401, "This session ended when the password was changed. Sign in again.");
  }
  c.set("auth", { user, deviceId: payload.did });
  // Read by the error mapper: a foreign key that fails after this point means the account was
  // deleted while the request was in flight, which is a 401 and not an unexpected error.
  c.set("authenticated" as never, true as never);
  await next();
};

export function auth(c: Context<{ Bindings: Env; Variables: { auth: AuthContext } }>): AuthContext {
  const value = c.get("auth");
  if (!value) throw errors.unauthorized();
  return value;
}

export function mediaUrl(c: Context, mediaId: string | null): string | null {
  if (!mediaId) return null;
  return `${new URL(c.req.url).origin}/v1/media/${mediaId}`;
}

export async function publicUser(
  c: Context,
  env: Env,
  userId: string,
  extra: Record<string, unknown> = {},
) {
  const row = await env.DB.prepare(
    `SELECT u.id, u.display_name, u.display_name_auto, u.username, u.avatar_media_id, u.bio, u.created_at,
            COALESCE(pa.balance, 0) AS balance,
            (SELECT COUNT(*) FROM user_badges b WHERE b.user_id = u.id) AS badges_count
       FROM users u LEFT JOIN point_accounts pa ON pa.user_id = u.id
      WHERE u.id = ?`,
  )
    .bind(userId)
    .first<any>();
  if (!row) return null;
  const level = row.balance >= 10000 ? 13 : row.balance >= 8200 ? 12 : row.balance >= 6600 ? 11 : row.balance >= 5200 ? 10 : row.balance >= 4000 ? 9 : row.balance >= 3000 ? 8 : row.balance >= 2200 ? 7 : row.balance >= 1500 ? 6 : row.balance >= 1000 ? 5 : row.balance >= 600 ? 4 : row.balance >= 300 ? 3 : row.balance >= 100 ? 2 : 1;
  return {
    id: row.id,
    display_name: row.display_name,
    display_name_is_default: row.display_name_auto === 1,
    username: row.username,
    avatar_url: mediaUrl(c, row.avatar_media_id),
    bio: row.bio,
    level,
    badges_count: row.badges_count,
    ...extra,
  };
}

export async function serializeMe(c: Context, env: Env, user: UserRow) {
  const settings = await retryOnOverload(() =>
    env.DB.prepare(`SELECT * FROM user_settings WHERE user_id = ?`).bind(user.id).first<any>(),
  );
  // One statement instead of two: the balance rides along with the counters, because at 800
  // simultaneous connections each extra query is another chance to be refused.
  const counters = await retryOnOverload(() =>
    env.DB.prepare(
      `SELECT (SELECT balance FROM point_accounts WHERE user_id = ?1) AS balance,
              (SELECT COUNT(*) FROM friends WHERE user_id = ?1 OR friend_id = ?1) AS friends,
              (SELECT COUNT(*) FROM fajr_records WHERE user_id = ?1) AS fajr_days,
              (SELECT COUNT(*) FROM user_badges WHERE user_id = ?1) AS badges_count,
              (SELECT COUNT(*) FROM quran_bookmarks WHERE user_id = ?1) AS bookmarks`,
    )
      .bind(user.id)
      .first<any>(),
  );
  const balance = counters?.balance ?? 0;
  return {
    id: user.id,
    display_name: user.display_name,
    // A name the server invented is not a name the person chose. The app reads this to know it
    // still has to send the name it collected, instead of leaving "ضيف xcQ" in every message.
    display_name_is_default: (user as any).display_name_auto === 1,
    username: user.username,
    avatar_url: mediaUrl(c, user.avatar_media_id),
    bio: user.bio,
    level: levelFromBalance(balance),
    points: balance,
    points_to_next_level: pointsToNext(balance),
    badges_count: counters?.badges_count ?? 0,
    friend_code: user.friend_code,
    account_type: user.account_type,
    email: user.email,
    email_verified: user.email_verified === 1,
    created_at: user.created_at,
    counters: {
      friends: counters?.friends ?? 0,
      fajr_days: counters?.fajr_days ?? 0,
      bookmarks: counters?.bookmarks ?? 0,
    },
    settings: settings ? mapSettings(settings) : null,
  };
}

export function mapSettings(row: any) {
  return {
    phone_visible_to_friends: row.phone_visible_to_friends === 1,
    read_receipts: row.read_receipts === 1,
    status_visibility: row.status_visibility,
    notifications: {
      prayer: row.notif_prayer === 1,
      suhoor: row.notif_suhoor === 1,
      iftar: row.notif_iftar === 1,
      adhkar: row.notif_adhkar === 1,
      wird: row.notif_wird === 1,
      fajr: row.notif_fajr === 1,
      daily_deed: row.notif_daily_deed === 1,
      messages: row.notif_messages === 1,
      gifts: row.notif_gifts === 1,
      groups: row.notif_groups === 1,
    },
    quiet_hours: { from: row.quiet_from, to: row.quiet_to, enabled: row.quiet_hours_enabled === 1 },
    locale: row.locale,
    theme: row.theme,
  };
}

export function levelFromBalance(balance: number): number {
  const levels = [0, 100, 300, 600, 1000, 1500, 2200, 3000, 4000, 5200, 6600, 8200, 10000];
  let level = 1;
  for (let i = 0; i < levels.length; i++) if (balance >= levels[i]!) level = i + 1;
  return level;
}

export function pointsToNext(balance: number): number {
  const levels = [0, 100, 300, 600, 1000, 1500, 2200, 3000, 4000, 5200, 6600, 8200, 10000];
  for (const threshold of levels) if (threshold > balance) return threshold - balance;
  return 0;
}
