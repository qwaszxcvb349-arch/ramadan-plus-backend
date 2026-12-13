import { env, fetchMock } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { api } from "./helpers";
import { whatsappConfig, whatsappNumber } from "../src/lib/whatsapp";

const PHONE = "+201041688525";
const APP_SECRET = "test-wa-secret";
let lastCode = "";

beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});

afterEach(() => {
  fetchMock.assertNoPendingInterceptors();
});

/** The Cloud API reply, stubbed: it keeps the code the bot was asked to deliver. */
function stubWhatsApp(reply = 200) {
  fetchMock
    .get("https://graph.facebook.com")
    .intercept({
      path: (path: string) => path.includes("/messages"),
      method: "POST",
      body: (raw: string) => {
        try {
          lastCode = String(JSON.parse(String(raw))?.text?.body ?? "").match(/\d{6}/)?.[0] ?? "";
        } catch {
          lastCode = "";
        }
        return true;
      },
    })
    .reply(reply, { messages: [{ id: "wamid.test" }] });
}

async function sign(body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(APP_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return `sha256=${[...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** What Meta posts when the person sends the prefilled word. */
async function postWebhook(fromDigits: string, text: string) {
  const body = JSON.stringify({
    entry: [{ changes: [{ value: { messages: [{ from: fromDigits, id: "wamid.in", text: { body: text } }] } }] }],
  });
  return api("/whatsapp/webhook", { method: "POST", body: JSON.parse(body), headers: { "x-hub-signature-256": await sign(body) } });
}

describe("phone sign-in: no code is promised before it exists", () => {
  it("has no sender until a business number is configured, and says so", () => {
    expect(whatsappConfig({} as any)).toBeNull();
    expect(whatsappNumber({} as any)).toBeNull();
    expect(whatsappNumber({ WHATSAPP_NUMBER: "+20 104 168 8525" } as any)).toBe("201041688525");
  });

  it("refuses a number that is not E.164", async () => {
    const res = await api("/auth/phone/start", { body: { phone: "01041688525" } });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain("E.164");
  });

  it("answers code_not_delivered while the person has not messaged yet", async () => {
    const start = await api("/auth/phone/start", { body: { phone: PHONE } });
    expect(start.status).toBe(202);
    expect(start.body.status).toBe("awaiting_whatsapp");
    const res = await api("/auth/phone/verify", { body: { phone: PHONE, code: "123456", device_id: "d" } });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("code_not_delivered");
  });

  it("refuses an unsigned webhook and mints nothing", async () => {
    const start = await api("/auth/phone/start", { body: { phone: "+201555000111" } });
    const res = await api("/whatsapp/webhook", {
      method: "POST",
      body: { entry: [{ changes: [{ value: { messages: [{ from: "201555000111", text: { body: `verify ${start.body.verify_token}` } }] } }] }] },
      headers: { "x-hub-signature-256": "sha256=deadbeef" },
    });
    expect(res.status).toBe(401);
    const row = await env.DB.prepare(`SELECT state FROM phone_verifications WHERE phone = ?`).bind("+201555000111").first<any>();
    expect(row.state).toBe("awaiting");
  });
});

describe("phone sign-in: the flow, end to end", () => {
  it("gives a link, takes the message, answers with a code, and opens a session once", async () => {
    const start = await api("/auth/phone/start", { body: { phone: PHONE } });
    expect(start.status).toBe(202);
    expect(start.body.wa_link).toContain("https://wa.me/15550001111?text=");
    expect(start.body.prefilled_text).toBe(`verify ${start.body.verify_token}`);
    expect(start.body.whatsapp_number).toBe("+15550001111");

    stubWhatsApp();
    const hook = await postWebhook("201041688525", start.body.prefilled_text);
    expect(hook.status).toBe(200);
    expect(hook.body.handled).toBe(1);
    expect(lastCode).toMatch(/^\d{6}$/);

    // The code is stored hashed, the row knows the number that proved itself, and nothing is in the clear.
    const row = await env.DB.prepare(`SELECT state, code_hash, wa_sender FROM phone_verifications WHERE phone = ?`)
      .bind(PHONE)
      .first<any>();
    expect(row.state).toBe("sent");
    expect(row.wa_sender).toBe(PHONE);
    expect(row.code_hash).not.toContain(lastCode);

    const verified = await api("/auth/phone/verify", {
      body: { phone: PHONE, code: lastCode, device_id: "phone-dev-1", platform: "android" },
    });
    expect(verified.status).toBe(201);
    expect(verified.body.created).toBe(true);
    expect(verified.body.tokens.access_token).toBeTruthy();
    const userId = verified.body.user.id;

    // The same number again is the same account.
    const second = await api("/auth/phone/start", { body: { phone: PHONE } });
    stubWhatsApp();
    await postWebhook("201041688525", second.body.prefilled_text);
    const again = await api("/auth/phone/verify", {
      body: { phone: PHONE, code: lastCode, device_id: "phone-dev-2", platform: "android" },
    });
    expect(again.status).toBe(200);
    expect(again.body.created).toBe(false);
    expect(again.body.user.id).toBe(userId);
  });

  it("stops a code that came from a different number than the one claimed", async () => {
    const phone = "+201666000222";
    const start = await api("/auth/phone/start", { body: { phone } });
    stubWhatsApp();
    // Somebody typed a friend's number and messaged from their own.
    await postWebhook("201777000333", start.body.prefilled_text);
    const res = await api("/auth/phone/verify", { body: { phone, code: lastCode, device_id: "d" } });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("number_mismatch");
  });

  it("counts wrong guesses and kills the code after five", async () => {
    const phone = "+201888000444";
    const start = await api("/auth/phone/start", { body: { phone } });
    stubWhatsApp();
    await postWebhook("201888000444", start.body.prefilled_text);
    const real = lastCode;
    const wrong = real === "000000" ? "111111" : "000000";
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const res = await api("/auth/phone/verify", { body: { phone, code: wrong, device_id: "d" } });
      expect(res.status).toBe(401);
      expect(res.body.error.attempts_left).toBe(5 - attempt);
    }
    const blocked = await api("/auth/phone/verify", { body: { phone, code: real, device_id: "d" } });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe("code_attempts_exhausted");
  });

  it("refuses an expired code", async () => {
    const phone = "+201999000555";
    const start = await api("/auth/phone/start", { body: { phone } });
    stubWhatsApp();
    await postWebhook("201999000555", start.body.prefilled_text);
    await env.DB.prepare(`UPDATE phone_verifications SET expires_at = ? WHERE phone = ?`)
      .bind("2020-01-01T00:00:00.000Z", phone)
      .run();
    const res = await api("/auth/phone/verify", { body: { phone, code: lastCode, device_id: "d" } });
    expect(res.status).toBe(410);
    expect(res.body.error.code).toBe("code_expired");
  });

  it("holds a resend to its cooldown and closes the old link", async () => {
    const phone = "+201222000666";
    await api("/auth/phone/start", { body: { phone } });
    const soon = await api("/auth/phone/resend", { body: { phone } });
    expect(soon.status).toBe(429);
    expect(soon.body.error.code).toBe("resend_too_soon");
    expect(soon.body.error.retry_after_seconds).toBeGreaterThan(0);

    await env.DB.prepare(`UPDATE phone_verifications SET created_at = ? WHERE phone = ?`)
      .bind("2020-01-01T00:00:00.000Z", phone)
      .run();
    const resent = await api("/auth/phone/resend", { body: { phone } });
    expect(resent.status).toBe(202);
    expect(resent.body.verify_token).not.toBeUndefined();
    const open = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM phone_verifications WHERE phone = ? AND state = 'awaiting'`,
    )
      .bind(phone)
      .first<any>();
    expect(Number(open.n)).toBe(1);
  });
});
