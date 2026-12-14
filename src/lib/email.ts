import type { Env } from "../env";

/**
 * Sending one email, through a sender that costs nothing and needs no card.
 *
 * The choice, and why: **Brevo's free plan** - 300 emails a day, transactional email included,
 * "completely free forever, no credit card required" per Brevo's own pricing page. What made it the
 * one that fits: it will verify a *single sender address* (you add the address, they email it a
 * confirmation link) so a code can go to any recipient without owning a domain. Resend was ruled
 * out because without a verified domain it only delivers to your own account's address ("You can
 * only send testing emails to your own email address... To send emails to other recipients, please
 * verify a domain"). Mailgun's sandbox is the same shape - authorised recipients only. An SMTP relay
 * needs a mailbox and an app password and cannot be opened from this runtime without a TCP dance
 * that is not worth owning.
 *
 * Two settings, neither needing a card: `BREVO_API_KEY` and `EMAIL_FROM` (the verified sender).
 */
export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
}

export type EmailResult =
  | { ok: true; message_id: string | null }
  | { ok: false; failure: "not_configured" | "network" | "rejected"; status?: number };

export function emailConfigured(env: Env): boolean {
  return Boolean((env as any).BREVO_API_KEY && (env as any).EMAIL_FROM);
}

/** Never throws: a delivery that failed is a value, because the caller has to tell the person. */
export async function sendEmail(env: Env, message: EmailMessage): Promise<EmailResult> {
  const key = (env as any).BREVO_API_KEY as string | undefined;
  const from = (env as any).EMAIL_FROM as string | undefined;
  if (!key || !from) return { ok: false, failure: "not_configured" };
  let response: Response;
  try {
    response = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": key, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        sender: { email: from, name: "رمضان بلس" },
        to: [{ email: message.to }],
        subject: message.subject,
        textContent: message.text,
      }),
    });
  } catch (error) {
    return { ok: false, failure: "network" };
  }
  if (!response.ok) return { ok: false, failure: "rejected", status: response.status };
  const body = (await response.json().catch(() => ({}))) as { messageId?: string };
  return { ok: true, message_id: body.messageId ?? null };
}

export function codeEmailText(code: string, minutes: number): string {
  return `رمز التحقق بتاعك في رمضان بلس: ${code}\n\nصالح لمدة ${minutes} دقيقة. لو مش انت اللي طلبته، اتجاهل الرسالة دي.`;
}
