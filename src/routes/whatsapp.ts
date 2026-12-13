import { Hono } from "hono";
import type { App } from "../types";
import { nowIso } from "../lib/http";
import { hashCode, hashToken, newCode, type VerificationRow, CODE_TTL_SECONDS, PREFILLED_WORD } from "./phone-auth";
import { codeMessage, sendWhatsAppText, verifyWebhookSignature } from "../lib/whatsapp";

/**
 * The WhatsApp Cloud API webhook: the half of the phone sign-in that costs nothing.
 *
 * Meta calls this when somebody messages the business number. The person opened the window by
 * messaging, so the reply is a service message and is free inside the monthly allowance - which is
 * why the flow is shaped this way at all.
 *
 * Three things it refuses to do:
 *  - answer a call that is not signed with the app secret (anybody could otherwise mint codes);
 *  - answer a message that matches no pending verification (no code, no reply, and the sender learns
 *    nothing about which numbers are waiting);
 *  - claim delivery when the send failed. A code that was not delivered leaves the row `awaiting`,
 *    with the reason recorded, and `POST /auth/phone/verify` keeps answering `code_not_delivered`.
 */
const whatsappRoutes = new Hono<App>();

/** Meta's subscription handshake. Echo the challenge only for the token we configured. */
whatsappRoutes.get("/whatsapp/webhook", (c) => {
  const mode = c.req.query("hub.mode");
  const token = c.req.query("hub.verify_token");
  const challenge = c.req.query("hub.challenge") ?? "";
  const expected = String((c.env as any).WHATSAPP_VERIFY_TOKEN ?? "");
  if (mode !== "subscribe" || !expected || token !== expected) {
    return c.json({ error: { code: "verification_failed", message: "Webhook verification failed." } }, 403);
  }
  return c.text(challenge, 200);
});

interface InboundMessage {
  from: string;
  text: string;
  message_id: string | null;
}

/** Pull the text messages out of Meta's envelope, ignoring everything else it sends. */
export function inboundMessages(payload: any): InboundMessage[] {
  const out: InboundMessage[] = [];
  for (const entry of payload?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      for (const message of change?.value?.messages ?? []) {
        const text = message?.text?.body ?? message?.button?.text ?? "";
        if (typeof message?.from !== "string" || !text) continue;
        out.push({ from: message.from, text: String(text), message_id: message.id ?? null });
      }
    }
  }
  return out;
}

/** WhatsApp reports numbers without the plus; the database stores E.164 with it. */
export function toE164(digits: string): string {
  return digits.startsWith("+") ? digits : `+${digits}`;
}

whatsappRoutes.post("/whatsapp/webhook", async (c) => {
  const raw = await c.req.text();
  const secret = String((c.env as any).WHATSAPP_APP_SECRET ?? "");
  const signature = c.req.header("x-hub-signature-256");
  // No secret configured is not "trust everybody": an unsigned webhook cannot be distinguished from
  // an attacker's, so it is refused like a bad signature.
  if (!secret || !(await verifyWebhookSignature(secret, raw, signature))) {
    return c.json({ error: { code: "invalid_signature", message: "Webhook signature check failed." } }, 401);
  }
  let payload: any = null;
  try {
    payload = JSON.parse(raw);
  } catch {
    return c.json({ received: true, handled: 0 });
  }

  let handled = 0;
  for (const message of inboundMessages(payload)) {
    const sender = toE164(message.from);
    // The token in the prefilled text is what ties the message to the row the app created; the
    // sender's number alone would also work, but the token survives a person typing from a second
    // phone, and it is what makes a forwarded link useless to anybody else.
    const match = message.text.match(new RegExp(`${PREFILLED_WORD}\\s+([A-Za-z0-9_-]{10,})`));
    const row = match
      ? await c.env.DB.prepare(
          `SELECT * FROM phone_verifications WHERE verify_token_hash = ? AND state = 'awaiting' ORDER BY created_at DESC LIMIT 1`,
        )
          .bind(await hashToken(c.env, match[1]!))
          .first<VerificationRow>()
      : await c.env.DB.prepare(
          `SELECT * FROM phone_verifications WHERE phone = ? AND state = 'awaiting' ORDER BY created_at DESC LIMIT 1`,
        )
          .bind(sender)
          .first<VerificationRow>();
    if (!row || row.expires_at <= nowIso()) continue;

    const code = newCode();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + CODE_TTL_SECONDS * 1000).toISOString();
    const sent = await sendWhatsAppText(c.env, sender, codeMessage(code, Math.round(CODE_TTL_SECONDS / 60)));
    if (!sent.ok) {
      // The window may not be open, or the token may be wrong. Either way the person gets no code,
      // and the row says so instead of pretending.
      await c.env.DB.prepare(`UPDATE phone_verifications SET delivery_error = ? WHERE id = ?`)
        .bind(`${sent.failure}${sent.status ? `:${sent.status}` : ""}`, row.id)
        .run();
      continue;
    }
    await c.env.DB.prepare(
      `UPDATE phone_verifications
          SET code_hash = ?, state = 'sent', wa_sender = ?, expires_at = ?, last_sent_at = ?, sends = sends + 1,
              delivery_error = NULL
        WHERE id = ?`,
    )
      .bind(await hashCode(c.env, row.phone, code), sender, expiresAt, now.toISOString(), row.id)
      .run();
    handled += 1;
  }
  // Always 200 to Meta: a non-2xx makes it retry the same delivery for hours.
  return c.json({ received: true, handled });
});

export default whatsappRoutes;
