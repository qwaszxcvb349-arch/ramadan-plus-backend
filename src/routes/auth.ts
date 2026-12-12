import { Hono } from "hono";
import { z } from "zod";
import type { App } from "../types";
import { ApiError, errors, nowIso, parseJson } from "../lib/http";
import { newId, randomToken } from "../lib/ids";
import { hashPassword, sha256Hex, verifyGoogleIdToken, verifyPassword } from "../lib/crypto";
import {
  auth,
  createUser,
  getUserById,
  issueTokens,
  requireAuth,
  rotateRefreshToken,
  serializeMe,
  upsertDevice,
} from "../lib/auth";
import { enforceRateLimit } from "../lib/ratelimit";

const authRoutes = new Hono<App>();

const deviceSchema = z.object({
  device_id: z.string().min(1).max(200),
  device_name: z.string().max(120).optional(),
  platform: z.string().max(40).optional(),
});

function clientIp(c: any): string {
  return c.req.header("cf-connecting-ip") ?? c.req.header("x-forwarded-for") ?? "unknown";
}

authRoutes.post("/anonymous", async (c) => {
  await enforceRateLimit(c.env, "auth", clientIp(c), 10, 60);
  const body = await parseJson(c, deviceSchema);
  const user = await createUser(c.env, { accountType: "anonymous", displayName: `ضيف ${randomToken(2)}` });
  const deviceId = await upsertDevice(c.env, user.id, body.device_id, body.device_name, body.platform);
  const tokens = await issueTokens(c.env, user.id, deviceId);
  return c.json({ user: await serializeMe(c, c.env, user), tokens }, 201);
});

// Google sign-in is configured outside the code (a Google Cloud OAuth client id).
// Until it is set, say so plainly instead of rejecting every token as invalid.
export function requireGoogleConfigured(c: any) {
  const id = c.env.GOOGLE_CLIENT_ID as string | undefined;
  if (!id || id.startsWith("PENDING")) {
    throw errors.unavailable(
      "google_sign_in_unavailable",
      "Google sign-in is not configured on this server yet. Use email or guest sign-in for now.",
    );
  }
  return id;
}

// ---- password recovery without a mail provider ---------------------------------------------

/** Crockford's alphabet: no I, L, O or U, so a code read off a screen cannot be mistyped into another. */
const RECOVERY_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** 12 characters from 32 = 60 bits. Grouped 4-4-4 so it is readable and copyable. */
function newRecoveryCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const chars = [...bytes].map((b) => RECOVERY_ALPHABET[b % RECOVERY_ALPHABET.length]!);
  return `${chars.slice(0, 4).join("")}-${chars.slice(4, 8).join("")}-${chars.slice(8, 12).join("")}`;
}

const normalizeRecoveryCode = (raw: string) => raw.toUpperCase().replace(/[^0-9A-Z]/g, "");

/** Stores a fresh code for this account and returns the one to show the person, once. */
async function issueRecoveryCode(env: any, userId: string): Promise<string> {
  const code = newRecoveryCode();
  await env.DB.prepare(`UPDATE users SET recovery_code_hash = ?, recovery_code_issued_at = ? WHERE id = ?`)
    .bind(await sha256Hex(normalizeRecoveryCode(code)), nowIso(), userId)
    .run();
  return code;
}

/**
 * Turns a refused Google token into the answer the app should show. An audience mismatch is the
 * one worth naming: the token is genuine, it just belongs to another app, and that is a
 * configuration mistake someone has to see rather than a "Google sign-in is broken" shrug.
 */
export function googleIdentityOrThrow(result: Awaited<ReturnType<typeof verifyGoogleIdToken>>) {
  if (result.ok) return result.identity;
  switch (result.reason) {
    case "audience_mismatch":
      throw new ApiError(
        "google_audience_mismatch",
        401,
        "That Google token was issued for a different app than this one. The app must use the OAuth client id this server is configured with.",
      );
    case "expired":
      throw new ApiError("google_token_expired", 401, "That Google token has expired. Sign in again to get a fresh one.");
    case "not_yet_valid":
      throw new ApiError("google_token_not_yet_valid", 401, "That Google token is not valid yet. Check the device clock.");
    case "unknown_signing_key":
      throw new ApiError("google_token_invalid", 401, "Google token rejected: its signing key is not one of Google's current keys.");
    case "bad_signature":
      throw new ApiError("google_token_invalid", 401, "Google token rejected: its signature is not Google's.");
    case "wrong_issuer":
      throw new ApiError("google_token_invalid", 401, "Google token rejected: it was not issued by Google accounts.");
    case "no_subject":
    case "malformed_token":
    default:
      throw new ApiError("google_token_invalid", 401, "Google token rejected: it is not a well-formed Google ID token.");
  }
}

authRoutes.post("/google", async (c) => {
  await enforceRateLimit(c.env, "auth", clientIp(c), 10, 60);
  const clientId = requireGoogleConfigured(c);
  const body = await parseJson(c, deviceSchema.extend({ id_token: z.string().min(20) }));
  const identity = googleIdentityOrThrow(
    await verifyGoogleIdToken(
      body.id_token,
      clientId,
      c.env.GOOGLE_JWKS_URL ?? "https://www.googleapis.com/oauth2/v3/certs",
    ),
  );

  let user = await c.env.DB.prepare(`SELECT * FROM users WHERE google_sub = ?`).bind(identity.sub).first<any>();
  let created = false;
  if (!user) {
    user = await createUser(c.env, {
      accountType: "google",
      displayName: identity.name?.trim() || "مستخدم رمضان",
      email: identity.email ?? null,
      emailVerified: identity.emailVerified,
      googleSub: identity.sub,
    });
    created = true;
  } else if (user.is_suspended) {
    throw errors.forbidden("Account suspended.");
  }
  const deviceId = await upsertDevice(c.env, user.id, body.device_id, body.device_name, body.platform);
  const tokens = await issueTokens(c.env, user.id, deviceId);
  return c.json({ user: await serializeMe(c, c.env, user), tokens, created });
});

const emailSchema = z.string().email().max(254).transform((v) => v.toLowerCase().trim());
const passwordSchema = z.string().min(8).max(200);

authRoutes.post("/email/register", async (c) => {
  await enforceRateLimit(c.env, "auth", clientIp(c), 10, 60);
  const body = await parseJson(
    c,
    deviceSchema.extend({
      email: emailSchema,
      password: passwordSchema,
      display_name: z.string().min(1).max(60),
    }),
  );
  const existing = await c.env.DB.prepare(`SELECT id FROM users WHERE email = ?`).bind(body.email).first();
  if (existing) throw errors.conflict("Email already registered.");
  const iterations = Number(c.env.PBKDF2_ITERATIONS ?? 100000);
  const { hash, salt } = await hashPassword(body.password, iterations);
  const user = await createUser(c.env, {
    accountType: "email",
    displayName: body.display_name,
    email: body.email,
    passwordHash: hash,
    passwordSalt: salt,
  });
  const deviceId = await upsertDevice(c.env, user.id, body.device_id, body.device_name, body.platform);
  const tokens = await issueTokens(c.env, user.id, deviceId);
  // The one time this code is ever shown. There is no mail provider to send a reset link through,
  // so the person has to keep this; the app is expected to put it in front of them and say so.
  const recoveryCode = await issueRecoveryCode(c.env, user.id);
  return c.json({ user: await serializeMe(c, c.env, user), tokens, recovery_code: recoveryCode }, 201);
});

authRoutes.post("/email/login", async (c) => {
  await enforceRateLimit(c.env, "auth", clientIp(c), 10, 60);
  const body = await parseJson(c, deviceSchema.extend({ email: emailSchema, password: z.string().min(1).max(200) }));
  const user = await c.env.DB.prepare(`SELECT * FROM users WHERE email = ?`).bind(body.email).first<any>();
  const iterations = Number(c.env.PBKDF2_ITERATIONS ?? 100000);
  const ok =
    !!user?.password_hash &&
    !!user?.password_salt &&
    (await verifyPassword(body.password, user.password_hash, user.password_salt, iterations));
  if (!ok) throw errors.unauthorized("Wrong email or password.");
  if (user.is_suspended) throw errors.forbidden("Account suspended.");
  const deviceId = await upsertDevice(c.env, user.id, body.device_id, body.device_name, body.platform);
  const tokens = await issueTokens(c.env, user.id, deviceId);
  return c.json({ user: await serializeMe(c, c.env, user), tokens });
});

authRoutes.post("/link/google", requireAuth, async (c) => {
  const { user, deviceId } = auth(c);
  const clientId = requireGoogleConfigured(c);
  const body = await parseJson(c, z.object({ id_token: z.string().min(20) }));
  const identity = googleIdentityOrThrow(
    await verifyGoogleIdToken(
      body.id_token,
      clientId,
      c.env.GOOGLE_JWKS_URL ?? "https://www.googleapis.com/oauth2/v3/certs",
    ),
  );
  const owner = await c.env.DB.prepare(`SELECT id FROM users WHERE google_sub = ?`).bind(identity.sub).first<{ id: string }>();
  if (owner && owner.id !== user.id) throw errors.conflict("That Google account is already linked.");
  await c.env.DB.prepare(
    `UPDATE users SET google_sub = ?, account_type = CASE WHEN account_type = 'anonymous' THEN 'google' ELSE account_type END,
            email = COALESCE(email, ?), email_verified = ?, updated_at = ? WHERE id = ?`,
  )
    .bind(identity.sub, identity.email ?? null, identity.emailVerified ? 1 : 0, nowIso(), user.id)
    .run();
  const fresh = await getUserById(c.env, user.id);
  return c.json({ user: await serializeMe(c, c.env, fresh!), device_id: deviceId });
});

authRoutes.post("/refresh", async (c) => {
  await enforceRateLimit(c.env, "auth", clientIp(c), 30, 60);
  const body = await parseJson(c, z.object({ refresh_token: z.string().min(10) }));
  const tokens = await rotateRefreshToken(c.env, body.refresh_token);
  return c.json({ tokens });
});

authRoutes.post("/logout", requireAuth, async (c) => {
  const { user, deviceId } = auth(c);
  const body = await parseJson(c, z.object({ refresh_token: z.string().optional(), all_devices: z.boolean().optional() }));
  const now = nowIso();
  if (body.all_devices) {
    await c.env.DB.prepare(`UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`).bind(now, user.id).run();
  } else if (body.refresh_token) {
    const hash = await sha256Hex(body.refresh_token);
    await c.env.DB.prepare(`UPDATE sessions SET revoked_at = ? WHERE refresh_hash = ? AND user_id = ?`).bind(now, hash, user.id).run();
  } else {
    await c.env.DB.prepare(`UPDATE sessions SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL`).bind(now, deviceId).run();
  }
  return c.body(null, 204);
});

authRoutes.post("/password/reset/request", async (c) => {
  await enforceRateLimit(c.env, "auth", clientIp(c), 5, 60);
  const body = await parseJson(c, z.object({ email: emailSchema }));
  const user = await c.env.DB.prepare(`SELECT id FROM users WHERE email = ?`).bind(body.email).first<{ id: string }>();
  if (user) {
    const token = randomToken(24);
    await c.env.DB.prepare(`INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES (?, ?, ?)`)
      .bind(await sha256Hex(token), user.id, new Date(Date.now() + 30 * 60 * 1000).toISOString())
      .run();
    // No mail provider is wired yet. Outside production the token is returned so the flow can be
    // exercised end to end; in production the response stays empty.
    if (c.env.ENVIRONMENT !== "production") return c.json({ reset_token: token }, 202);
  }
  return c.json({}, 202);
});

authRoutes.post("/password/reset/confirm", async (c) => {
  await enforceRateLimit(c.env, "auth", clientIp(c), 10, 60);
  const body = await parseJson(c, z.object({ token: z.string().min(10), password: passwordSchema }));
  const hash = await sha256Hex(body.token);
  const row = await c.env.DB.prepare(`SELECT * FROM password_resets WHERE token_hash = ?`)
    .bind(hash)
    .first<{ token_hash: string; user_id: string; expires_at: string; used_at: string | null }>();
  if (!row || row.used_at || new Date(row.expires_at).getTime() < Date.now()) {
    throw errors.validation({ token: "Invalid or expired reset token." });
  }
  const iterations = Number(c.env.PBKDF2_ITERATIONS ?? 100000);
  const { hash: newHash, salt } = await hashPassword(body.password, iterations);
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE users SET password_hash = ?, password_salt = ?, updated_at = ? WHERE id = ?`)
      .bind(newHash, salt, nowIso(), row.user_id),
    c.env.DB.prepare(`UPDATE password_resets SET used_at = ? WHERE token_hash = ?`).bind(nowIso(), hash),
    c.env.DB.prepare(`UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`).bind(nowIso(), row.user_id),
    c.env.DB.prepare(`UPDATE users SET token_epoch = token_epoch + 1, tokens_valid_after = ? WHERE id = ?`).bind(
      nowIso(),
      row.user_id,
    ),
  ]);
  return c.json({});
});

/**
 * Set a new password with the recovery code shown at signup.
 *
 * Deliberately not a reset link: no mail provider on this project can send to an arbitrary address
 * without a verified domain, so a link would be a button that does nothing. The code is single use
 * and a fresh one comes back in the answer, so recovering does not leave the account with no way
 * back in the next time.
 */
authRoutes.post("/email/recover", async (c) => {
  await enforceRateLimit(c.env, "auth", clientIp(c), 5, 60);
  const body = await parseJson(
    c,
    z.object({ email: emailSchema, recovery_code: z.string().min(8).max(40), password: passwordSchema }),
  );
  const user = await c.env.DB.prepare(`SELECT id, recovery_code_hash FROM users WHERE email = ? AND account_type = 'email'`)
    .bind(body.email)
    .first<{ id: string; recovery_code_hash: string | null }>();
  const attempted = await sha256Hex(normalizeRecoveryCode(body.recovery_code));
  // The comparison runs whether or not the account exists, so the answer does not say which
  // emails are registered.
  const matches = Boolean(user?.recovery_code_hash) && user!.recovery_code_hash === attempted;
  if (!user || !matches) {
    throw new ApiError(
      "recovery_code_rejected",
      401,
      "That recovery code is not right for this account. It is the code shown once when the account was created.",
    );
  }
  const iterations = Number(c.env.PBKDF2_ITERATIONS ?? 100000);
  const { hash, salt } = await hashPassword(body.password, iterations);
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE users SET password_hash = ?, password_salt = ?, updated_at = ? WHERE id = ?`)
      .bind(hash, salt, nowIso(), user.id),
    // Whoever had the old password is signed out, access tokens included: a recovery is often a
    // response to a compromise, and a refresh token is not the only thing that opens the account.
    c.env.DB.prepare(`UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`).bind(
      nowIso(),
      user.id,
    ),
    // Ends every access token minted before now, and records when it happened.
    c.env.DB.prepare(`UPDATE users SET token_epoch = token_epoch + 1, tokens_valid_after = ? WHERE id = ?`).bind(
      nowIso(),
      user.id,
    ),
  ]);
  const recoveryCode = await issueRecoveryCode(c.env, user.id);
  const fresh = await c.env.DB.prepare(`SELECT * FROM users WHERE id = ?`).bind(user.id).first<any>();
  const deviceId = await upsertDevice(c.env, user.id, `recover-${randomToken(6)}`, "recovery", "android");
  const tokens = await issueTokens(c.env, user.id, deviceId);
  return c.json({ user: await serializeMe(c, c.env, fresh), tokens, recovery_code: recoveryCode });
});

/** A new code for the signed-in email account, replacing the old one. */
authRoutes.post("/email/recovery-code", requireAuth, async (c) => {
  const { user } = auth(c);
  await enforceRateLimit(c.env, "recovery-code", user.id, 5, 3600);
  if (user.account_type !== "email") {
    throw errors.conflict("Only email accounts use a recovery code. This account signs in with Google.");
  }
  return c.json({ recovery_code: await issueRecoveryCode(c.env, user.id) });
});

authRoutes.get("/devices", requireAuth, async (c) => {
  const { user } = auth(c);
  const rows = await c.env.DB.prepare(
    `SELECT id, name, platform, locale, last_seen_at, created_at FROM devices WHERE user_id = ? ORDER BY last_seen_at DESC`,
  )
    .bind(user.id)
    .all();
  return c.json({ items: rows.results, next_cursor: null });
});

authRoutes.delete("/devices/:deviceId", requireAuth, async (c) => {
  const { user } = auth(c);
  const deviceId = c.req.param("deviceId");
  const owned = await c.env.DB.prepare(`SELECT id FROM devices WHERE id = ? AND user_id = ?`).bind(deviceId, user.id).first();
  if (!owned) throw errors.notFound();
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE sessions SET revoked_at = ? WHERE device_id = ?`).bind(nowIso(), deviceId),
    c.env.DB.prepare(`DELETE FROM devices WHERE id = ?`).bind(deviceId),
  ]);
  return c.body(null, 204);
});

export default authRoutes;
