import { Hono } from "hono";
import { z } from "zod";
import type { App } from "../types";
import type { Env } from "../env";
import { ApiError, errors, nowIso, parseJson } from "../lib/http";
import { randomToken } from "../lib/ids";
import { sha256Hex } from "../lib/crypto";
import { auth, createUser, issueTokens, requireAuth, serializeMe, upsertDevice } from "../lib/auth";
import { enforceRateLimit } from "../lib/ratelimit";
import { codeMessage, sendSms, smsConfigured } from "../lib/sms";

/**
 * Signing in with a phone number.
 *
 * The shape is the one every app has: a code goes to the number, the code comes back, and a session
 * opens. A number that already has an account signs that account in - sign-up and sign-in are the
 * same flow, which is why there is no "this number is taken" answer to leak.
 *
 * What is deliberately careful:
 *  - the code is stored as a hash, never in the clear, and never in a log;
 *  - wrong guesses are counted per code and the code dies after five;
 *  - a code expires after ten minutes, and a resend is a new code on the same row, with a cooldown
 *    and a cap, so a number cannot be flooded;
 *  - delivery is confirmed before anybody is told "sent". When no sender is configured the answer
 *    is `503 sms_not_configured` and no code is stored, because a code nobody receives is worse
 *    than a clear refusal.
 */
const phoneRoutes = new Hono<App>();

export const CODE_TTL_SECONDS = 600;
export const RESEND_COOLDOWN_SECONDS = 60;
export const MAX_ATTEMPTS = 5;
export const MAX_SENDS = 5;

const phoneSchema = z
  .string()
  .trim()
  .regex(/^\+[1-9]\d{7,14}$/, "A phone number in E.164 form, like +201041688525.");

function clientIp(c: any): string {
  return c.req.header("cf-connecting-ip") ?? c.req.header("x-forwarded-for") ?? "unknown";
}

/** Six digits, from the platform's own random source, never a counter and never a timestamp. */
function newCode(): string {
  const bytes = new Uint32Array(1);
  crypto.getRandomValues(bytes);
  return String(bytes[0]! % 1000000).padStart(6, "0");
}

/**
 * The hash binds the code to the number it was sent to: a code for one number cannot be replayed
 * against another, even if the hash leaked, because the number is part of the input.
 */
async function hashCode(env: any, phone: string, code: string): Promise<string> {
  const pepper = String((env as any).PHONE_CODE_PEPPER ?? "");
  return sha256Hex(`${phone}:${code}:${pepper}`);
}

interface VerificationRow {
  id: string;
  phone: string;
  purpose: string;
  user_id: string | null;
  code_hash: string;
  attempts: number;
  sends: number;
  created_at: string;
  expires_at: string;
  last_sent_at: string;
  consumed_at: string | null;
  delivery_state: string;
}

function refuseIfNoSender(c: any): void {
  if (smsConfigured(c.env)) return;
  throw new ApiError(
    "sms_not_configured",
    503,
    "The server has no way to send a code to a phone yet, so no code was sent. Nothing was charged and nothing is waiting.",
  );
}

/** Send a code and record it. The row is written only after the sender confirms delivery. */
async function sendCode(
  c: any,
  phone: string,
  purpose: "signup" | "change",
  userId: string | null,
  existing?: VerificationRow,
): Promise<{ expires_at: string; resend_after_seconds: number }> {
  const code = newCode();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + CODE_TTL_SECONDS * 1000).toISOString();
  const sent = await sendSms(c.env, {
    to: phone,
    text: codeMessage(code, Math.round(CODE_TTL_SECONDS / 60)),
    code,
    purpose,
    expires_at: expiresAt,
  });
  if (!sent.ok) {
    if (sent.failure === "not_configured") refuseIfNoSender(c);
    throw new ApiError(
      "sms_delivery_failed",
      502,
      "The code could not be sent to that number. Nothing was charged. Try again in a moment.",
      { failure: sent.failure, status: sent.status ?? null },
    );
  }
  const hash = await hashCode(c.env, phone, code);
  if (existing) {
    await c.env.DB.prepare(
      `UPDATE phone_verifications
          SET code_hash = ?, expires_at = ?, last_sent_at = ?, sends = sends + 1, attempts = 0,
              delivery_state = 'sent', delivery_error = NULL
        WHERE id = ?`,
    )
      .bind(hash, expiresAt, now.toISOString(), existing.id)
      .run();
  } else {
    await c.env.DB.prepare(
      `INSERT INTO phone_verifications (id, phone, purpose, user_id, code_hash, created_at, expires_at, last_sent_at, sends, delivery_state)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'sent')`,
    )
      .bind(`pv-${randomToken(8)}`, phone, purpose, userId, hash, now.toISOString(), expiresAt, now.toISOString())
      .run();
  }
  return { expires_at: expiresAt, resend_after_seconds: RESEND_COOLDOWN_SECONDS };
}

async function latestCode(env: Env, phone: string, purpose: string): Promise<VerificationRow | null> {
  return env.DB.prepare(
    `SELECT * FROM phone_verifications
      WHERE phone = ? AND purpose = ? AND consumed_at IS NULL
      ORDER BY created_at DESC LIMIT 1`,
  )
    .bind(phone, purpose)
    .first<VerificationRow>();
}

/** Step one: send a code to a number. Sign-up and sign-in are the same call. */
phoneRoutes.post("/phone/start", async (c) => {
  await enforceRateLimit(c.env, "phone-start-ip", clientIp(c), 10, 60);
  const body = await parseJson(c, z.object({ phone: phoneSchema }));
  // Per number as well as per address: one IP asking for codes for a hundred numbers is the shape
  // of an SMS-pumping attack, and one number asked for ten times is a person being flooded.
  await enforceRateLimit(c.env, "phone-start-number", body.phone, 3, 3600);
  refuseIfNoSender(c);
  const sent = await sendCode(c, body.phone, "signup", null);
  return c.json({ status: "code_sent", phone: body.phone, ...sent }, 202);
});

/** Step two: the code comes back, and a session opens. */
phoneRoutes.post("/phone/verify", async (c) => {
  await enforceRateLimit(c.env, "phone-verify-ip", clientIp(c), 30, 60);
  const body = await parseJson(
    c,
    z.object({
      phone: phoneSchema,
      code: z.string().regex(/^\d{6}$/, "The code is six digits."),
      device_id: z.string().min(1).max(200),
      device_name: z.string().max(120).optional(),
      platform: z.string().max(40).optional(),
    }),
  );
  const row = await latestCode(c.env, body.phone, "signup");
  if (!row) throw new ApiError("code_not_found", 404, "There is no code waiting for that number. Ask for one.");
  if (row.expires_at <= nowIso()) throw new ApiError("code_expired", 410, "That code has expired. Ask for a new one.");
  if (row.attempts >= MAX_ATTEMPTS) {
    throw new ApiError("code_attempts_exhausted", 429, "Too many wrong attempts. Ask for a new code.");
  }
  const attempted = await hashCode(c.env, body.phone, body.code);
  if (attempted !== row.code_hash) {
    await c.env.DB.prepare(`UPDATE phone_verifications SET attempts = attempts + 1 WHERE id = ?`).bind(row.id).run();
    const left = MAX_ATTEMPTS - (row.attempts + 1);
    throw new ApiError("code_rejected", 401, "That code is not right.", { attempts_left: Math.max(0, left) });
  }

  const now = nowIso();
  await c.env.DB.prepare(`UPDATE phone_verifications SET consumed_at = ? WHERE id = ?`).bind(now, row.id).run();

  const known = await c.env.DB.prepare(`SELECT user_id FROM phone_numbers WHERE phone = ?`)
    .bind(body.phone)
    .first<{ user_id: string }>();
  let userId = known?.user_id ?? null;
  let created = false;
  if (!userId) {
    const user = await createUser(c.env, { accountType: "anonymous", displayName: `عضو ${body.phone.slice(-4)}` });
    await c.env.DB.prepare(`INSERT INTO phone_numbers (phone, user_id, verified_at, created_at) VALUES (?, ?, ?, ?)`)
      .bind(body.phone, user.id, now, now)
      .run();
    userId = user.id;
    created = true;
  }
  const deviceId = await upsertDevice(c.env, userId, body.device_id, body.device_name, body.platform);
  const tokens = await issueTokens(c.env, userId, deviceId);
  const fresh = await c.env.DB.prepare(`SELECT * FROM users WHERE id = ?`).bind(userId).first<any>();
  return c.json({ user: await serializeMe(c, c.env, fresh), tokens, created, phone: body.phone }, created ? 201 : 200);
});

/** Another code for a number that already asked, with a cooldown and a cap. */
phoneRoutes.post("/phone/resend", async (c) => {
  await enforceRateLimit(c.env, "phone-resend-ip", clientIp(c), 10, 60);
  const body = await parseJson(c, z.object({ phone: phoneSchema }));
  await enforceRateLimit(c.env, "phone-resend-number", body.phone, 5, 3600);
  refuseIfNoSender(c);
  const row = await latestCode(c.env, body.phone, "signup");
  if (!row) throw new ApiError("code_not_found", 404, "There is no code waiting for that number. Start again.");
  const waited = (Date.now() - new Date(row.last_sent_at).getTime()) / 1000;
  if (waited < RESEND_COOLDOWN_SECONDS) {
    const retry = Math.ceil(RESEND_COOLDOWN_SECONDS - waited);
    throw new ApiError("resend_too_soon", 429, `Wait ${retry} seconds before asking for another code.`, {
      retry_after_seconds: retry,
    });
  }
  if (row.sends >= MAX_SENDS) {
    throw new ApiError("resend_limit_reached", 429, "That number has had its codes for now. Try again later.");
  }
  const sent = await sendCode(c, body.phone, "signup", null, row);
  return c.json({ status: "code_sent", phone: body.phone, ...sent }, 202);
});

export default phoneRoutes;
