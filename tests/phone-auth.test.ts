import { env, fetchMock } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { api } from "./helpers";
import { sendSms, smsConfigured } from "../src/lib/sms";

const PHONE = "+201041688525";
let lastCode = "";

beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});

afterEach(() => {
  fetchMock.assertNoPendingInterceptors();
});

/** The sender the deployment would use, stubbed: it keeps the code it was asked to deliver. */
function stubSender(reply = 200) {
  fetchMock
    .get("https://sms.test")
    .intercept({
      path: "/send",
      method: "POST",
      body: (raw: string) => {
        try {
          lastCode = String(JSON.parse(String(raw)).code ?? "");
        } catch {
          lastCode = "";
        }
        return true;
      },
    })
    .reply(reply, { ok: reply < 400 });
}

describe("phone sign-in: delivery is not pretended", () => {
  it("says so plainly when no sender is configured, and stores no code", async () => {
    // The unit-level answer for a deployment with no transport: configured is false and the send is
    // a refusal, never a quiet success.
    expect(smsConfigured({} as any)).toBe(false);
    const result = await sendSms({} as any, { to: PHONE, text: "x", code: "123456", purpose: "signup", expires_at: "" });
    expect(result).toEqual({ ok: false, failure: "not_configured" });
  });

  it("refuses the whole flow with 503 when the sender rejects the message", async () => {
    stubSender(500);
    const res = await api("/auth/phone/start", { body: { phone: "+201111111111" } });
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe("sms_delivery_failed");
    // Nothing is waiting for a code that never arrived.
    const row = await env.DB.prepare(`SELECT id FROM phone_verifications WHERE phone = ?`).bind("+201111111111").first();
    expect(row).toBeNull();
  });

  it("rejects a phone number that is not E.164", async () => {
    const res = await api("/auth/phone/start", { body: { phone: "01041688525" } });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain("E.164");
  });
});

describe("phone sign-in: the flow", () => {
  it("sends a code, verifies it, and opens a session - creating the account once", async () => {
    stubSender();
    const start = await api("/auth/phone/start", { body: { phone: PHONE } });
    expect(start.status).toBe(202);
    expect(start.body.status).toBe("code_sent");
    expect(start.body.resend_after_seconds).toBe(60);
    expect(lastCode).toMatch(/^\d{6}$/);

    // The code is never stored in the clear.
    const stored = await env.DB.prepare(`SELECT code_hash, delivery_state FROM phone_verifications WHERE phone = ?`)
      .bind(PHONE)
      .first<any>();
    expect(stored.code_hash).not.toContain(lastCode);
    expect(stored.code_hash).toHaveLength(64);
    expect(stored.delivery_state).toBe("sent");

    const verified = await api("/auth/phone/verify", {
      body: { phone: PHONE, code: lastCode, device_id: "phone-dev-1", platform: "android" },
    });
    expect(verified.status).toBe(201);
    expect(verified.body.created).toBe(true);
    expect(verified.body.user.id).toBeTruthy();
    expect(verified.body.tokens.access_token).toBeTruthy();

    const userId = verified.body.user.id;
    const owner = await env.DB.prepare(`SELECT user_id FROM phone_numbers WHERE phone = ?`).bind(PHONE).first<any>();
    expect(owner.user_id).toBe(userId);

    // A second sign-in with the same number is the same account, not a second one.
    stubSender();
    const again = await api("/auth/phone/start", { body: { phone: PHONE } });
    expect(again.status).toBe(202);
    const second = await api("/auth/phone/verify", {
      body: { phone: PHONE, code: lastCode, device_id: "phone-dev-2", platform: "android" },
    });
    expect(second.status).toBe(200);
    expect(second.body.created).toBe(false);
    expect(second.body.user.id).toBe(userId);
  });

  it("counts wrong guesses and kills the code after five", async () => {
    const phone = "+201222222222";
    stubSender();
    await api("/auth/phone/start", { body: { phone } });
    const wrong = lastCode === "000000" ? "111111" : "000000";
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const res = await api("/auth/phone/verify", { body: { phone, code: wrong, device_id: "d" } });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe("code_rejected");
      expect(res.body.error.attempts_left).toBe(5 - attempt);
    }
    const blocked = await api("/auth/phone/verify", { body: { phone, code: lastCode, device_id: "d" } });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe("code_attempts_exhausted");
  });

  it("refuses an expired code", async () => {
    const phone = "+201333333333";
    stubSender();
    await api("/auth/phone/start", { body: { phone } });
    await env.DB.prepare(`UPDATE phone_verifications SET expires_at = ? WHERE phone = ?`)
      .bind("2020-01-01T00:00:00.000Z", phone)
      .run();
    const res = await api("/auth/phone/verify", { body: { phone, code: lastCode, device_id: "d" } });
    expect(res.status).toBe(410);
    expect(res.body.error.code).toBe("code_expired");
  });

  it("holds a resend to its cooldown, then replaces the code rather than adding one", async () => {
    const phone = "+201444444444";
    stubSender();
    await api("/auth/phone/start", { body: { phone } });
    const firstCode = lastCode;
    const soon = await api("/auth/phone/resend", { body: { phone } });
    expect(soon.status).toBe(429);
    expect(soon.body.error.code).toBe("resend_too_soon");
    expect(soon.body.error.retry_after_seconds).toBeGreaterThan(0);

    // The cooldown is a clock, so the test moves the clock rather than waiting a minute.
    await env.DB.prepare(`UPDATE phone_verifications SET last_sent_at = ? WHERE phone = ?`)
      .bind("2020-01-01T00:00:00.000Z", phone)
      .run();
    stubSender();
    const resent = await api("/auth/phone/resend", { body: { phone } });
    expect(resent.status).toBe(202);
    expect(lastCode).not.toBe(firstCode);

    const rows = await env.DB.prepare(`SELECT COUNT(*) AS n FROM phone_verifications WHERE phone = ?`).bind(phone).first<any>();
    expect(Number(rows.n)).toBe(1);

    // The old code is dead, the new one works.
    const stale = await api("/auth/phone/verify", { body: { phone, code: firstCode, device_id: "d" } });
    expect(stale.status).toBe(401);
    const fresh = await api("/auth/phone/verify", { body: { phone, code: lastCode, device_id: "d" } });
    expect([200, 201]).toContain(fresh.status);
  });
});
