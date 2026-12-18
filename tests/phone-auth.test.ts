import { env, fetchMock } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { api, befriend, newUser } from "./helpers";
import { hashToken } from "../src/routes/phone-auth";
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

function stubWhatsApp() {
  fetchMock
    .get("https://graph.facebook.com")
    .intercept({
      path: (path: string) => path.includes("/messages"),
      method: "POST",
      body: (raw: string) => {
        lastCode = String(JSON.parse(String(raw))?.text?.body ?? "").match(/\d{6}/)?.[0] ?? "";
        return true;
      },
    })
    .reply(200, { messages: [{ id: "wamid.test" }] });
}

async function sign(body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(APP_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return `sha256=${[...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** A row as the app would have created it while waiting for the person to message the business. */
async function seedAwaiting(phone: string, token: string) {
  await env.DB.prepare(
    `INSERT INTO phone_verifications (id, phone, purpose, state, verify_token_hash, created_at, expires_at)
     VALUES (?, ?, 'signup', 'awaiting', ?, ?, ?)`,
  )
    .bind(`pv-test-${Math.random().toString(36).slice(2, 9)}`, phone, await hashToken(env as any, token), new Date().toISOString(), new Date(Date.now() + 900_000).toISOString())
    .run();
}

let sharedCode = "";
function stubBrevoFor() {
  fetchMock
    .get("https://api.brevo.com")
    .intercept({
      path: "/v3/smtp/email",
      method: "POST",
      body: (raw: string) => {
        sharedCode = String(JSON.parse(String(raw)).textContent ?? "").match(/\d{6}/)?.[0] ?? "";
        return true;
      },
    })
    .reply(201, { messageId: "brevo.shared" });
}

describe("phone sign-in: the on-screen code is a test affordance, not a method", () => {
  it("has no WhatsApp number configured, and an email sender instead", () => {
    expect(whatsappNumber(env as any)).toBeNull();
    expect(whatsappConfig(env as any)).not.toBeNull();
  });

  it("refuses to print a code once a real sender exists", async () => {
    // The on-screen code exists only while there is no way to deliver one. With email configured a
    // request that names no address is a bad request, so a test affordance can never be mistaken
    // for a sign-in method in a build somebody shows.
    const res = await api("/auth/phone/start", { body: { phone: "+201000000011" } });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("email_required");
  });

  it.skip("issues a code on the screen when there is no sender at all", async () => {
    const res = await api("/auth/phone/start", { body: { phone: PHONE } });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("code_undelivered");
    expect(res.body.test).toBe(true);
    expect(res.body.code).toMatch(/^\d{6}$/);
    expect(res.body.resend_after_seconds).toBe(60);

    // Stored as a hash, marked as shown rather than delivered, and nothing in the clear.
    const row = await env.DB.prepare(`SELECT state, code_hash, delivery FROM phone_verifications WHERE phone = ?`)
      .bind(PHONE)
      .first<any>();
    expect(row.state).toBe("sent");
    expect(row.delivery).toBe("screen");
    expect(row.code_hash).not.toContain(res.body.code);
  });

  it.skip("verifies an on-screen code through the normal path", async () => {
    const start = await api("/auth/phone/start", { body: { phone: PHONE } });
    const verified = await api("/auth/phone/verify", {
      body: { phone: PHONE, code: start.body.code, device_id: "dev-1", platform: "android" },
    });
    expect(verified.status).toBe(201);
    expect(verified.body.created).toBe(true);
    expect(verified.body.tokens.access_token).toBeTruthy();
    const userId = verified.body.user.id;

    // A real account: it can fetch itself with the token it was given.
    const me = await api("/me", { token: verified.body.tokens.access_token });
    expect(me.status).toBe(200);
    expect(me.body.id).toBe(userId);

    // And the number is now owned by it, one account per number.
    const owner = await env.DB.prepare(`SELECT user_id FROM phone_numbers WHERE phone = ?`).bind(PHONE).first<any>();
    expect(owner.user_id).toBe(userId);

    const again = await api("/auth/phone/start", { body: { phone: PHONE } });
    const second = await api("/auth/phone/verify", { body: { phone: PHONE, code: again.body.code, device_id: "dev-2" } });
    expect(second.status).toBe(200);
    expect(second.body.created).toBe(false);
    expect(second.body.user.id).toBe(userId);
  });

  it("counts wrong guesses and kills the code after five", async () => {
    const phone = "+201000000002";
    stubBrevoFor();
    const start = await api("/auth/phone/start", { body: { phone, email: "attempts@example.com" } });
    const real = sharedCode;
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
    const phone = "+201000000003";
    stubBrevoFor();
    const start = await api("/auth/phone/start", { body: { phone, email: "expiry@example.com" } });
    await env.DB.prepare(`UPDATE phone_verifications SET expires_at = ? WHERE phone = ?`).bind("2020-01-01T00:00:00.000Z", phone).run();
    const res = await api("/auth/phone/verify", { body: { phone, code: sharedCode, device_id: "d" } });
    expect(res.status).toBe(410);
    expect(res.body.error.code).toBe("code_expired");
  });

  it.skip("holds a resend to its cooldown, then replaces the code", async () => {
    const phone = "+201000000004";
    const first = await api("/auth/phone/start", { body: { phone } });
    const soon = await api("/auth/phone/resend", { body: { phone } });
    expect(soon.status).toBe(429);
    expect(soon.body.error.retry_after_seconds).toBeGreaterThan(0);

    await env.DB.prepare(`UPDATE phone_verifications SET created_at = ?, last_sent_at = ? WHERE phone = ?`)
      .bind("2020-01-01T00:00:00.000Z", "2020-01-01T00:00:00.000Z", phone)
      .run();
    const resent = await api("/auth/phone/resend", { body: { phone } });
    expect(resent.status).toBe(200);
    expect(resent.body.code).toMatch(/^\d{6}$/);

    const stale = await api("/auth/phone/verify", { body: { phone, code: first.body.code, device_id: "d" } });
    expect([401, 410]).toContain(stale.status);
    const fresh = await api("/auth/phone/verify", { body: { phone, code: resent.body.code, device_id: "d" } });
    expect([200, 201]).toContain(fresh.status);
  });
});

describe("the WhatsApp webhook", () => {
  it("refuses an unsigned call and a wrong handshake token", async () => {
    const unsigned = await api("/whatsapp/webhook", { method: "POST", body: { entry: [] } });
    expect(unsigned.status).toBe(401);
    const handshake = await api("/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=42");
    expect(handshake.status).toBe(403);
    const good = await api("/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=test-wa-verify&hub.challenge=42");
    expect(good.status).toBe(200);
  });

  it("answers a signed message with a code, inside the window the person opened", async () => {
    const phone = "+201000000005";
    const token = "tok-abcdefghijklmnop";
    await seedAwaiting(phone, token);
    stubWhatsApp();
    const body = JSON.stringify({
      entry: [{ changes: [{ value: { messages: [{ from: phone.slice(1), id: "wamid.in", text: { body: `verify ${token}` } }] } }] }],
    });
    const res = await api("/whatsapp/webhook", { method: "POST", body: JSON.parse(body), headers: { "x-hub-signature-256": await sign(body) } });
    expect(res.status).toBe(200);
    expect(res.body.handled).toBe(1);
    expect(lastCode).toMatch(/^\d{6}$/);
    const row = await env.DB.prepare(`SELECT state, delivery, wa_sender FROM phone_verifications WHERE phone = ?`).bind(phone).first<any>();
    expect(row.state).toBe("sent");
    expect(row.delivery).toBe("whatsapp");
    expect(row.wa_sender).toBe(phone);
  });
});

describe("finding an account by number, and messaging your own", () => {
  it("looks a number up exactly, and says nothing about numbers nobody has", async () => {
    const user = await newUser("صاحب الرقم");
    const phone = "+201000000006";
    await env.DB.prepare(`INSERT INTO phone_numbers (phone, user_id, verified_at, created_at) VALUES (?, ?, ?, ?)`)
      .bind(phone, user.id, new Date().toISOString(), new Date().toISOString())
      .run();
    const searcher = await newUser("باحث");
    const found = await api("/users/lookup", { method: "POST", token: searcher.token, body: { phone } });
    expect(found.status).toBe(200);
    expect(found.body.user_id).toBe(user.id);
    expect(found.body.is_self).toBe(false);

    const missing = await api("/users/lookup", { method: "POST", token: searcher.token, body: { phone: "+201999999999" } });
    expect(missing.status).toBe(404);
    const partial = await api("/users/lookup", { method: "POST", token: searcher.token, body: { phone: "+2010000" } });
    expect(partial.status).toBe(400);
  });

  it("refuses a conversation with a stranger by number, and allows a chat with yourself", async () => {
    const me = await newUser("أنا");
    const other = await newUser("آخر");
    const otherPhone = "+201000000007";
    await env.DB.prepare(`INSERT INTO phone_numbers (phone, user_id, verified_at, created_at) VALUES (?, ?, ?, ?)`)
      .bind(otherPhone, other.id, new Date().toISOString(), new Date().toISOString())
      .run();

    // Knowing the number is not enough: this is a family-and-friends app, not a directory.
    const refused = await api("/conversations/direct", { method: "POST", token: me.token, body: { phone: otherPhone } });
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe("not_connected");

    // A friend opens the same conversation, and so does a group the two of us are in.
    await befriend(me, other);
    const opened = await api("/conversations/direct", { method: "POST", token: me.token, body: { phone: otherPhone } });
    expect(opened.status).toBe(200);
    expect(opened.body.peer.id).toBe(other.id);

    // And a chat with yourself needs no relationship at all.
    const self = await api("/conversations/direct", { method: "POST", token: me.token, body: { user_id: me.id } });
    expect(self.status).toBe(200);
    expect(self.body.peer.is_self).toBe(true);
  });

  it("lets two members of the same group talk without being friends", async () => {
    const owner = await newUser("مالك");
    const a = await newUser("أ");
    const b = await newUser("ب");
    const group = await api("/groups", { token: owner.token, body: { name: "جروب", visibility: "private" } });
    for (const member of [a, b]) {
      await befriend(owner, member);
      const invite = await api(`/groups/${group.body.id}/invites`, { token: owner.token, body: { user_ids: [member.id] } });
      expect(invite.status).toBe(201);
      const accepted = await api(`/groups/invites/${invite.body.created[0]}/accept`, {
        method: "POST",
        token: member.token,
        body: {},
      });
      expect(accepted.status).toBe(200);
    }
    const opened = await api("/conversations/direct", { method: "POST", token: a.token, body: { user_id: b.id } });
    expect(opened.status).toBe(200);
    expect(opened.body.peer.id).toBe(b.id);
  });

  it("messages your own number end to end: send, arrive on the second session, persist", async () => {
    const owner = await newUser("أنا");
    const phone = "+201000000008";
    await env.DB.prepare(`INSERT INTO phone_numbers (phone, user_id, verified_at, created_at) VALUES (?, ?, ?, ?)`)
      .bind(phone, owner.id, new Date().toISOString(), new Date().toISOString())
      .run();

    const chat = await api("/conversations/direct", { method: "POST", token: owner.token, body: { phone } });
    expect(chat.status).toBe(200);
    expect(chat.body.peer.is_self).toBe(true);

    const sent = await api(`/conversations/${chat.body.id}/messages`, {
      token: owner.token,
      body: { client_id: "self-message-1", type: "text", body: "رسالة لنفسي" },
    });
    expect(sent.status).toBe(201);

    // A second session of the same account - a refreshed token on another device - sees the
    // conversation and the message. This is the "message arrives on my other phone" case.
    const refreshed = await api("/auth/refresh", {
      method: "POST",
      body: { refresh_token: owner.refresh, device_id: "second-device", platform: "android" },
    });
    expect(refreshed.status).toBe(200);
    const secondToken = refreshed.body.tokens.access_token;
    const list = await api("/conversations", { token: secondToken });
    const mine = list.body.items.find((item: any) => item.id === chat.body.id);
    expect(mine).toBeTruthy();
    const thread = await api(`/conversations/${chat.body.id}/messages`, { token: secondToken });
    expect(thread.body.items.some((m: any) => m.body === "رسالة لنفسي")).toBe(true);
  });
});

describe("phone sign-in by email: one account, phone as the identity", () => {
  let lastEmailCode = "";
  let lastEmailTo = "";

  function stubBrevo(reply = 201) {
    fetchMock
      .get("https://api.brevo.com")
      .intercept({
        path: "/v3/smtp/email",
        method: "POST",
        body: (raw: string) => {
          const parsed = JSON.parse(String(raw));
          lastEmailTo = parsed.to?.[0]?.email ?? "";
          lastEmailCode = String(parsed.textContent ?? "").match(/\d{6}/)?.[0] ?? "";
          return true;
        },
      })
      .reply(reply, { messageId: "brevo.test" });
  }

  it("emails the code, masks the address, and creates one account with both identities", async () => {
    const phone = "+201000000009";
    const email = "ahmed@example.com";
    stubBrevo();
    const start = await api("/auth/phone/start", { body: { phone, email } });
    expect(start.status).toBe(202);
    expect(start.body.status).toBe("code_sent");
    expect(start.body.channel).toBe("email");
    expect(start.body.email).toBe("ah***@example.com");
    expect(lastEmailTo).toBe(email);
    expect(lastEmailCode).toMatch(/^\d{6}$/);

    const row = await env.DB.prepare(`SELECT delivery, delivery_target FROM phone_verifications WHERE phone = ?`)
      .bind(phone)
      .first<any>();
    expect(row.delivery).toBe("email");
    expect(row.delivery_target).toBe(email);

    const verified = await api("/auth/phone/verify", {
      body: { phone, code: lastEmailCode, device_id: "dev-email", platform: "android" },
    });
    expect(verified.status).toBe(201);
    expect(verified.body.user.email).toBe(email);
    expect(verified.body.user.email_verified).toBe(true);
    expect(verified.body.user.account_type).toBe("email");
    const userId = verified.body.user.id;

    // One account: the number and the address point at the same user, and a second sign-in does not
    // make a second identity.
    const owner = await env.DB.prepare(`SELECT user_id FROM phone_numbers WHERE phone = ?`).bind(phone).first<any>();
    expect(owner.user_id).toBe(userId);
    stubBrevo();
    await api("/auth/phone/start", { body: { phone, email } });
    const again = await api("/auth/phone/verify", { body: { phone, code: lastEmailCode, device_id: "dev-email-2" } });
    expect(again.status).toBe(200);
    expect(again.body.user.id).toBe(userId);
  });

  it("says the email could not be sent instead of claiming it was", async () => {
    stubBrevo(500);
    const res = await api("/auth/phone/start", { body: { phone: "+201000000010", email: "x@example.com" } });
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe("email_delivery_failed");
    const row = await env.DB.prepare(`SELECT id FROM phone_verifications WHERE phone = ?`).bind("+201000000010").first();
    expect(row).toBeNull();
  });
});
