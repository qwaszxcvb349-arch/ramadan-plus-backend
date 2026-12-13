import type { Env } from "../env";

/**
 * Delivering a one-time code to a phone.
 *
 * There is no free SMS gateway that does not want a card on the account, and this project does not
 * put a card on anything. So delivery is not pretended: the server generates the code, hashes it,
 * and hands the plain code to whatever transport is configured, and if nothing is configured the
 * caller is told the truth - `sms_not_configured`, the code was not sent - instead of a cheerful
 * "code sent" for a message that will never arrive.
 *
 * The transport today is a webhook: `SMS_WEBHOOK_URL` plus `SMS_WEBHOOK_TOKEN`. The server POSTs
 * `{ to, text, code, purpose, expires_at }` with `Authorization: Bearer <token>` and treats any 2xx
 * as delivered. That fits the free path this project actually has - Ahmed's own WhatsApp bot, which
 * is already linked to a number and costs nothing per message - and it fits a paid SMS provider
 * later without changing a line of the OTP logic.
 */
export interface SmsMessage {
  to: string;
  text: string;
  code: string;
  purpose: string;
  expires_at: string;
}

export type SmsResult =
  | { ok: true }
  | { ok: false; failure: "not_configured" | "network" | "rejected"; status?: number; detail?: string };

export function smsConfigured(env: Env): boolean {
  return Boolean((env as any).SMS_WEBHOOK_URL);
}

/** Never throws: a delivery that failed is a value, because the route has to tell the person. */
export async function sendSms(env: Env, message: SmsMessage): Promise<SmsResult> {
  const url = (env as any).SMS_WEBHOOK_URL as string | undefined;
  if (!url) return { ok: false, failure: "not_configured" };
  const token = (env as any).SMS_WEBHOOK_TOKEN as string | undefined;
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(message),
    });
  } catch (error) {
    return { ok: false, failure: "network", detail: String((error as Error)?.name ?? error) };
  }
  if (response.ok) return { ok: true };
  // The sender's own status, kept for the log and for the person's error. The body is not echoed:
  // it can quote the code back.
  return { ok: false, failure: "rejected", status: response.status };
}

/** The message a person reads. Short on purpose: it is an SMS or a WhatsApp message. */
export function codeMessage(code: string, minutes: number): string {
  return `رمز التحقق بتاعك في رمضان بلس: ${code}\nصالح لمدة ${minutes} دقيقة. متديهوش لحد.`;
}
