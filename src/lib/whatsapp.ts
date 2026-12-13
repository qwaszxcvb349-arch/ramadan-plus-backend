import type { Env } from "../env";

/**
 * WhatsApp as the delivery path for a one-time code, without a payment method.
 *
 * The rule Meta enforces, and the reason this file is shaped the way it is: a business may send a
 * free-form message only inside a 24-hour window that the *person* opened by messaging first. Outside
 * that window the only thing that can be sent is an approved template, and authentication templates
 * are charged per message - which this project will not pay for. So the server never initiates: it
 * gives the person a link, they send a word, and the reply happens inside the window they opened.
 *
 * Two configuration values, both free to obtain and neither needing a card:
 *   WHATSAPP_PHONE_NUMBER_ID  the business number's id in the Cloud API
 *   WHATSAPP_ACCESS_TOKEN     a token for that app, which can send messages
 * The app secret used to verify Meta's webhook signature is WHATSAPP_APP_SECRET.
 */
export interface WhatsAppConfig {
  phoneNumberId: string;
  accessToken: string;
}

export function whatsappConfig(env: Env): WhatsAppConfig | null {
  const phoneNumberId = (env as any).WHATSAPP_PHONE_NUMBER_ID as string | undefined;
  const accessToken = (env as any).WHATSAPP_ACCESS_TOKEN as string | undefined;
  if (!phoneNumberId || !accessToken) return null;
  return { phoneNumberId, accessToken };
}

/** The number a person can message, in the form wa.me wants: digits only, no plus. */
export function whatsappNumber(env: Env): string | null {
  const number = (env as any).WHATSAPP_NUMBER as string | undefined;
  if (!number) return null;
  return number.replace(/[^\d]/g, "");
}

/**
 * Meta signs every webhook call with HMAC-SHA256 over the raw body, keyed by the app secret. Without
 * this check anybody could post "the code is 123456" to the webhook and sign in as anybody.
 */
export async function verifyWebhookSignature(
  appSecret: string,
  rawBody: string,
  header: string | undefined,
): Promise<boolean> {
  if (!header || !header.startsWith("sha256=")) return false;
  const provided = header.slice("sha256=".length);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(appSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody));
  const expected = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  // Constant-time-ish: compare every character, never bail early on the first difference.
  if (expected.length !== provided.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) diff |= expected.charCodeAt(i) ^ provided.charCodeAt(i);
  return diff === 0;
}

export type WhatsAppSendResult =
  | { ok: true; message_id: string | null }
  | { ok: false; failure: "not_configured" | "network" | "rejected"; status?: number };

/** One free-form reply, inside a window the person opened. Never throws. */
export async function sendWhatsAppText(
  env: Env,
  to: string,
  text: string,
): Promise<WhatsAppSendResult> {
  const config = whatsappConfig(env);
  if (!config) return { ok: false, failure: "not_configured" };
  let response: Response;
  try {
    response = await fetch(`https://graph.facebook.com/v21.0/${config.phoneNumberId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${config.accessToken}` },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: to.replace(/[^\d]/g, ""),
        type: "text",
        text: { preview_url: false, body: text },
      }),
    });
  } catch (error) {
    return { ok: false, failure: "network" };
  }
  if (!response.ok) return { ok: false, failure: "rejected", status: response.status };
  const body = (await response.json().catch(() => ({}))) as { messages?: { id?: string }[] };
  return { ok: true, message_id: body.messages?.[0]?.id ?? null };
}

/** The message a person reads. Short: it is a WhatsApp message. */
export function codeMessage(code: string, minutes: number): string {
  return `رمز التحقق بتاعك في رمضان بلس: ${code}\nصالح لمدة ${minutes} دقيقة. متديهوش لحد.`;
}
