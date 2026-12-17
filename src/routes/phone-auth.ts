import { Hono } from "hono";
import { z } from "zod";
import type { App } from "../types";
import type { Env } from "../env";
import { ApiError, errors, nowIso, parseJson } from "../lib/http";
import { randomToken } from "../lib/ids";
import { sha256Hex } from "../lib/crypto";
import { createUser, issueTokens, serializeMe, upsertDevice } from "../lib/auth";
import { adminKeyMatches } from "./admin";
import { enforceRateLimit } from "../lib/ratelimit";
import { whatsappNumber } from "../lib/whatsapp";
import { codeEmailText, emailConfigured, sendEmail } from "../lib/email";

/**
 * Signing in with a phone number, over WhatsApp, without a payment method anywhere.
 *
 * The server never pushes a code. `POST /auth/phone/start` stores a pending verification and hands
 * back a link that opens WhatsApp to the business number with a word already typed; the person sends
 * it, which opens the 24-hour service window, and the webhook replies with the code inside that
 * window. That is the only shape of this that is free: an authentication template would be charged
 * per message and needs a card on the account.
 *
 * The consequence, and it is deliberate: until the person messages the business number there is no
 * code, so there is nothing to verify and the route says `code_not_delivered` rather than pretending
 * something was sent.
 */
const phoneRoutes = new Hono<App>();

/**
 * Phone sign-in is closed unless the deployment says otherwise.
 *
 * The reason is not caution for its own sake: while no SMS or email sender is connected, the code
 * is shown on the screen, so whoever types a number is signed in as that number. That is full
 * impersonation of any phone in the app, and it is a 403 rather than a quiet fallback because a
 * silent one is how it went unnoticed.
 */
export function phoneSigninEnabled(env: Env): boolean {
  return String((env as { PHONE_SIGNIN?: string }).PHONE_SIGNIN ?? "").toLowerCase() === "on";
}

function requirePhoneSignin(env: Env): void {
  if (phoneSigninEnabled(env)) return;
  throw new ApiError(
    "signin_disabled",
    403,
    "الدخول بالرقم متوقف مؤقتًا لحد ما يبقى فيه طريقة آمنة نتأكد بيها إن الرقم بتاعك فعلًا. التطبيق شغال بحساب الجهاز.",
  );
}



export const CODE_TTL_SECONDS = 600;
export const PENDING_TTL_SECONDS = 900;
export const RESEND_COOLDOWN_SECONDS = 60;
export const MAX_ATTEMPTS = 5;
export const MAX_SENDS = 5;
/** The word the person sends, plus the token that ties their message to the row. */
export const PREFILLED_WORD = "verify";

const phoneSchema = z
  .string()
  .trim()
  .regex(/^\+[1-9]\d{7,14}$/, "A phone number in E.164 form, like +201041688525.");

function clientIp(c: any): string {
  return c.req.header("cf-connecting-ip") ?? c.req.header("x-forwarded-for") ?? "unknown";
}

/** Six digits from the platform's random source: never a counter, never a timestamp. */
export function newCode(): string {
  const bytes = new Uint32Array(1);
  crypto.getRandomValues(bytes);
  return String(bytes[0]! % 1000000).padStart(6, "0");
}

/** The hash binds the code to the number: a code for one number cannot be replayed at another. */
export async function hashCode(env: Env, phone: string, code: string): Promise<string> {
  const pepper = String((env as any).PHONE_CODE_PEPPER ?? "");
  return sha256Hex(`${phone}:${code}:${pepper}`);
}

export async function hashToken(env: Env, token: string): Promise<string> {
  const pepper = String((env as any).PHONE_CODE_PEPPER ?? "");
  return sha256Hex(`token:${token}:${pepper}`);
}

export interface VerificationRow {
  id: string;
  phone: string;
  purpose: string;
  user_id: string | null;
  state: string;
  verify_token_hash: string;
  code_hash: string | null;
  attempts: number;
  sends: number;
  created_at: string;
  expires_at: string;
  last_sent_at: string | null;
  consumed_at: string | null;
  wa_sender: string | null;
  delivery_error: string | null;
}

/** The link that opens WhatsApp with the word already typed. Nothing is sent by opening it. */
export function waLink(number: string, token: string): string {
  const text = encodeURIComponent(`${PREFILLED_WORD} ${token}`);
  return `https://wa.me/${number}?text=${text}`;
}

/**
 * A code that is shown on the screen instead of being sent.
 *
 * This exists because the alternative is that nobody can create an account at all until a WhatsApp
 * business number exists. The code is generated, hashed and stored exactly like a delivered one, and
 * `POST /auth/phone/verify` accepts it through the same path - the account is a real account. What is
 * *not* real is the delivery, and `delivery: 'screen'` records that so no later code can mistake it
 * for proof that a message arrived.
 */
async function issueOnScreen(c: any, phone: string, purpose: "signup" | "change", userId: string | null) {
  const code = newCode();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + CODE_TTL_SECONDS * 1000).toISOString();
  await c.env.DB.prepare(
    `INSERT INTO phone_verifications (id, phone, purpose, user_id, state, verify_token_hash, code_hash,
                                      created_at, expires_at, last_sent_at, sends, delivery)
     VALUES (?, ?, ?, ?, 'sent', ?, ?, ?, ?, ?, 1, 'screen')`,
  )
    .bind(
      `pv-${randomToken(8)}`,
      phone,
      purpose,
      userId,
      await hashToken(c.env, randomToken(8)),
      await hashCode(c.env, phone, code),
      now.toISOString(),
      expiresAt,
      now.toISOString(),
    )
    .run();
  return { code, expires_at: expiresAt };
}

/** A code that goes out by email. Returns why it failed rather than pretending. */
async function issueByEmail(
  c: any,
  phone: string,
  email: string,
  purpose: "signup" | "change",
  userId: string | null,
): Promise<{ ok: true; expires_at: string } | { ok: false; failure: string; status?: number }> {
  const code = newCode();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + CODE_TTL_SECONDS * 1000).toISOString();
  const sent = await sendEmail(c.env, {
    to: email,
    subject: "رمز التحقق — رمضان بلس",
    text: codeEmailText(code, Math.round(CODE_TTL_SECONDS / 60)),
  });
  if (!sent.ok) return { ok: false, failure: sent.failure, status: sent.status };
  await c.env.DB.prepare(
    `INSERT INTO phone_verifications (id, phone, purpose, user_id, state, verify_token_hash, code_hash,
                                      created_at, expires_at, last_sent_at, sends, delivery, delivery_target)
     VALUES (?, ?, ?, ?, 'sent', ?, ?, ?, ?, ?, 1, 'email', ?)`,
  )
    .bind(
      `pv-${randomToken(8)}`,
      phone,
      purpose,
      userId,
      await hashToken(c.env, randomToken(8)),
      await hashCode(c.env, phone, code),
      now.toISOString(),
      expiresAt,
      now.toISOString(),
      email,
    )
    .run();
  return { ok: true, expires_at: expiresAt };
}

/** 'ah***@gmail.com': enough for the person to recognise the address, useless to anybody else. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at <= 0) return "***";
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  return `${local.slice(0, 2)}${"*".repeat(Math.max(1, local.length - 2))}@${domain}`;
}

/** A fresh pending verification, and the link that will make it real. */
async function createPending(c: any, phone: string, purpose: "signup" | "change", userId: string | null) {
  const token = randomToken(24);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + PENDING_TTL_SECONDS * 1000).toISOString();
  await c.env.DB.prepare(
    `INSERT INTO phone_verifications (id, phone, purpose, user_id, state, verify_token_hash, created_at, expires_at)
     VALUES (?, ?, ?, ?, 'awaiting', ?, ?, ?)`,
  )
    .bind(`pv-${randomToken(8)}`, phone, purpose, userId, await hashToken(c.env, token), now.toISOString(), expiresAt)
    .run();
  return { token, expires_at: expiresAt };
}

/**
 * Step one: say how to prove the number. Nothing is sent, and nothing is charged.
 *
 * `whatsapp_not_configured` is a 503 with the truth in it: the deployment has no business number yet,
 * so no link can be offered. No row is written in that case, because a pending verification nobody
 * can complete is a dead end dressed up as progress.
 */
phoneRoutes.post("/phone/start", async (c) => {
  requirePhoneSignin(c.env);
  await enforceRateLimit(c.env, "phone-start-ip", clientIp(c), 10, 60);
  const body = await parseJson(c, z.object({ phone: phoneSchema, email: z.string().trim().email().max(200).optional() }));
  await enforceRateLimit(c.env, "phone-start-number", body.phone, 5, 3600);

  // The code goes to an email address when one is given and a sender exists. That is the identity
  // Ahmed asked for: the phone is what you sign in with, the email is where the code lands, and one
  // account serves both halves of the app.
  if (body.email && emailConfigured(c.env)) {
    const sent = await issueByEmail(c, body.phone, body.email, "signup", null);
    if (sent.ok) {
      return c.json(
        {
          status: "code_sent",
          channel: "email",
          phone: body.phone,
          email: maskEmail(body.email),
          expires_at: sent.expires_at,
          resend_after_seconds: RESEND_COOLDOWN_SECONDS,
        },
        202,
      );
    }
    if (sent.failure === "rejected") {
      throw new ApiError("email_delivery_failed", 502, "The code could not be emailed to that address. Check it and try again.", {
        status: sent.status ?? null,
      });
    }
  }

  const number = whatsappNumber(c.env);
  if (!number) {
    // The on-screen code is a test affordance, not a sign-in method, so it is off the moment a real
    // sender exists: with email configured, a request that names no address is a bad request, not a
    // quiet fallback to printing a code on the screen.
    if (emailConfigured(c.env)) {
      throw new ApiError(
        "email_required",
        400,
        "Send the address the code should go to: the server can email it now, so it will not print a code on the screen.",
      );
    }
    // No transport at all yet: the code is shown on the screen instead of pretending to be sent. The
    // account it creates is real; only the delivery is provisional, and the response says so.
    const shown = await issueOnScreen(c, body.phone, "signup", null);
    return c.json(
      {
        status: "code_undelivered",
        code: shown.code,
        test: true,
        phone: body.phone,
        expires_at: shown.expires_at,
        resend_after_seconds: RESEND_COOLDOWN_SECONDS,
        delivery: "screen",
        note_ar:
          "الرمز ده مؤقت وظاهر هنا على الشاشة، ومتبعتش لا على واتساب ولا على إيميل - لسه مفيش خدمة إرسال متوصّلة. اكتبه زي ما هو عشان تكمل. حسابك حقيقي والرسايل بتتحفظ.",
        note_en:
          "This is a temporary code shown on the screen. It was not sent to you by WhatsApp or email, because no sender is connected yet. Type it as it is to continue. The account is real and your messages are kept.",
      },
      200,
    );
  }
  const pending = await createPending(c, body.phone, "signup", null);
  return c.json(
    {
      status: "awaiting_whatsapp",
      phone: body.phone,
      whatsapp_number: `+${number}`,
      wa_link: waLink(number, pending.token),
      prefilled_text: `${PREFILLED_WORD} ${pending.token}`,
      verify_token: pending.token,
      expires_at: pending.expires_at,
      instructions_ar: "افتح واتساب من الزرار، وابعت الرسالة اللي مكتوبة زي ما هي. هيجيلك الرمز على نفس المحادثة.",
    },
    202,
  );
});

/** Step two: the code the bot sent comes back, and a session opens. */
phoneRoutes.post("/phone/verify", async (c) => {
  requirePhoneSignin(c.env);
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
  const row = await c.env.DB.prepare(
    `SELECT * FROM phone_verifications
      WHERE phone = ? AND purpose = 'signup' AND consumed_at IS NULL
      ORDER BY created_at DESC LIMIT 1`,
  )
    .bind(body.phone)
    .first<VerificationRow>();
  if (!row) throw new ApiError("code_not_found", 404, "There is no verification waiting for that number. Start again.");
  // The distinction that matters: a link that was never opened is not a code that was lost.
  if (row.state === "awaiting") {
    throw new ApiError(
      "code_not_delivered",
      409,
      "No code has been sent yet: send the WhatsApp message from the link first, and the code comes back in that conversation.",
    );
  }
  if (row.expires_at <= nowIso()) throw new ApiError("code_expired", 410, "That code has expired. Ask for a new one.");
  if (row.attempts >= MAX_ATTEMPTS) {
    throw new ApiError("code_attempts_exhausted", 429, "Too many wrong attempts. Ask for a new code.");
  }
  // The number that proved itself is the number that messaged us. If somebody typed a friend's
  // number and messaged from their own, this is where it stops.
  if (row.wa_sender && row.wa_sender !== body.phone) {
    throw new ApiError(
      "number_mismatch",
      409,
      "The WhatsApp message came from a different number than the one being verified. Start again with your own number.",
    );
  }
  const attempted = await hashCode(c.env, body.phone, body.code);
  if (!row.code_hash || attempted !== row.code_hash) {
    await c.env.DB.prepare(`UPDATE phone_verifications SET attempts = attempts + 1 WHERE id = ?`).bind(row.id).run();
    throw new ApiError("code_rejected", 401, "That code is not right.", {
      attempts_left: Math.max(0, MAX_ATTEMPTS - (row.attempts + 1)),
    });
  }

  const now = nowIso();
  await c.env.DB.prepare(`UPDATE phone_verifications SET state = 'consumed', consumed_at = ? WHERE id = ?`)
    .bind(now, row.id)
    .run();

  const known = await c.env.DB.prepare(`SELECT user_id FROM phone_numbers WHERE phone = ?`)
    .bind(body.phone)
    .first<{ user_id: string }>();
  // The address the code was emailed to, if it went by email. It is attached to the account below,
  // which is the point of the whole shape: one account, phone as the identity, email for recovery.
  const delivered = await c.env.DB.prepare(
    `SELECT delivery, delivery_target FROM phone_verifications WHERE id = ?`,
  )
    .bind(row.id)
    .first<{ delivery: string; delivery_target: string | null }>();
  const email = delivered?.delivery === "email" ? delivered.delivery_target : null;
  let userId = known?.user_id ?? null;
  let created = false;
  if (!userId) {
    const user = await createUser(c.env, {
      accountType: email ? "email" : "anonymous",
      displayName: `عضو ${body.phone.slice(-4)}`,
      email: email ?? null,
      emailVerified: Boolean(email),
    });
    await c.env.DB.prepare(`INSERT INTO phone_numbers (phone, user_id, verified_at, created_at) VALUES (?, ?, ?, ?)`)
      .bind(body.phone, user.id, now, now)
      .run();
    userId = user.id;
    created = true;
  }
  // An address that arrives later is added to the same account rather than making a second one.
  if (email) {
    await c.env.DB.prepare(
      `UPDATE users SET email = ?, email_verified = 1, account_type = 'email', updated_at = ? WHERE id = ? AND (email IS NULL OR email = ?)`,
    )
      .bind(email, now, userId, email)
      .run();
  }
  // A walk-through signs in with a throwaway number, which makes a real account every run. The
  // header carries the worker's own secret, so only a caller holding it can create one, and the
  // account is then findable and deletable through the admin routes.
  if (created && adminKeyMatches(c.env, c.req.header("x-test-account-key"))) {
    await c.env.DB.prepare(`UPDATE users SET test_account = 1, updated_at = ? WHERE id = ?`).bind(now, userId).run();
  }
  const deviceId = await upsertDevice(c.env, userId, body.device_id, body.device_name, body.platform);
  const tokens = await issueTokens(c.env, userId, deviceId);
  const fresh = await c.env.DB.prepare(`SELECT * FROM users WHERE id = ?`).bind(userId).first<any>();
  return c.json({ user: await serializeMe(c, c.env, fresh), tokens, created, phone: body.phone }, created ? 201 : 200);
});

/**
 * Another link, with a cooldown. The old pending row is closed rather than left lying around: two
 * live tokens for one number is two chances for a stale one to be used.
 */
phoneRoutes.post("/phone/resend", async (c) => {
  requirePhoneSignin(c.env);
  await enforceRateLimit(c.env, "phone-resend-ip", clientIp(c), 10, 60);
  const body = await parseJson(c, z.object({ phone: phoneSchema }));
  await enforceRateLimit(c.env, "phone-resend-number", body.phone, 5, 3600);
  const number = whatsappNumber(c.env);
  const row = await c.env.DB.prepare(
    `SELECT * FROM phone_verifications WHERE phone = ? AND purpose = 'signup' AND consumed_at IS NULL
      ORDER BY created_at DESC LIMIT 1`,
  )
    .bind(body.phone)
    .first<VerificationRow>();
  if (!row) throw new ApiError("code_not_found", 404, "There is no verification waiting for that number. Start again.");
  const since = row.last_sent_at ?? row.created_at;
  const waited = (Date.now() - new Date(since).getTime()) / 1000;
  if (waited < RESEND_COOLDOWN_SECONDS) {
    const retry = Math.ceil(RESEND_COOLDOWN_SECONDS - waited);
    throw new ApiError("resend_too_soon", 429, `Wait ${retry} seconds before asking again.`, { retry_after_seconds: retry });
  }
  if (row.sends >= MAX_SENDS) {
    throw new ApiError("resend_limit_reached", 429, "That number has had its codes for now. Try again later.");
  }
  await c.env.DB.prepare(`UPDATE phone_verifications SET state = 'expired' WHERE id = ?`).bind(row.id).run();
  if (!number) {
    const shown = await issueOnScreen(c, body.phone, "signup", null);
    return c.json(
      {
        status: "code_undelivered",
        code: shown.code,
        test: true,
        phone: body.phone,
        expires_at: shown.expires_at,
        resend_after_seconds: RESEND_COOLDOWN_SECONDS,
        delivery: "screen",
        note_ar:
          "الرمز ده مؤقت وظاهر هنا على الشاشة، ومتبعتش لا على واتساب ولا على إيميل - لسه مفيش خدمة إرسال متوصّلة. اكتبه زي ما هو عشان تكمل. حسابك حقيقي والرسايل بتتحفظ.",
        note_en:
          "This is a temporary code shown on the screen. It was not sent to you by WhatsApp or email, because no sender is connected yet. Type it as it is to continue. The account is real and your messages are kept.",
      },
      200,
    );
  }
  const pending = await createPending(c, body.phone, "signup", null);
  return c.json(
    {
      status: "awaiting_whatsapp",
      phone: body.phone,
      whatsapp_number: `+${number}`,
      wa_link: waLink(number, pending.token),
      prefilled_text: `${PREFILLED_WORD} ${pending.token}`,
      verify_token: pending.token,
      expires_at: pending.expires_at,
    },
    202,
  );
});

export default phoneRoutes;
