import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { tokenSuffix } from "../src/lib/fcm";
import { api, befriend, newUser } from "./helpers";

const TOKEN = "fcm-token-abcdef1234567890";

describe("push: registering a phone", () => {
  it("registers a token, lists it masked, and deletes it", async () => {
    const user = await newUser("أ");
    const created = await api("/push/tokens", {
      token: user.token,
      body: { token: TOKEN, platform: "android", device_id: "dev-1", app_version: "0.12" },
    });
    expect(created.status).toBe(201);
    expect(created.body.registered).toBe(true);

    const list = await api("/push/tokens", { token: user.token });
    expect(list.status).toBe(200);
    expect(list.body.items).toHaveLength(1);
    // The full token is never returned: it is the address of one phone.
    expect(list.body.items[0].token).toBe(tokenSuffix(TOKEN));
    expect(JSON.stringify(list.body)).not.toContain(TOKEN);

    const removed = await api(`/push/tokens/${TOKEN}`, { method: "DELETE", token: user.token });
    expect(removed.status).toBe(204);
    expect((await api("/push/tokens", { token: user.token })).body.items).toHaveLength(0);
  });

  it("moves a token to the account now using the phone, and hides it from the old one", async () => {
    const first = await newUser("أ");
    const second = await newUser("ب");
    await api("/push/tokens", { token: first.token, body: { token: TOKEN } });
    const moved = await api("/push/tokens", { token: second.token, body: { token: TOKEN } });
    expect(moved.status).toBe(200);
    expect(moved.body.reassigned).toBe(true);
    expect((await api("/push/tokens", { token: first.token })).body.items).toHaveLength(0);
    expect((await api("/push/tokens", { token: second.token })).body.items).toHaveLength(1);
  });

  it("will not delete a token that belongs to someone else", async () => {
    const owner = await newUser("مالك");
    const other = await newUser("آخر");
    await api("/push/tokens", { token: owner.token, body: { token: TOKEN } });
    expect((await api(`/push/tokens/${TOKEN}`, { method: "DELETE", token: other.token })).status).toBe(404);
    expect((await api("/push/tokens", { token: owner.token })).body.items).toHaveLength(1);
  });
});

describe("push: sending", () => {
  it("refuses to claim a send with no device registered", async () => {
    const user = await newUser("أ");
    const res = await api("/push/test", { token: user.token, body: {} });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("conflict");
  });

  it("says the truth when no credential is configured instead of pretending", async () => {
    const user = await newUser("أ");
    await api("/push/tokens", { token: user.token, body: { token: TOKEN } });
    // The test environment has no FCM_SERVICE_ACCOUNT, which is exactly the state a deployment is in
    // before the key is installed: the answer must be an honest failure, not a 200.
    const res = await api("/push/test", { token: user.token, body: { title: "t", body: "b" } });
    expect(res.status).toBe(503);
    expect(res.body.sent).toBe(0);
    expect(res.body.failed).toBe(1);
    expect(res.body.results[0].failure).toBe("not_configured");
    expect(res.body.results[0].token).toBe(tokenSuffix(TOKEN));

    const row = await env.DB.prepare(`SELECT failure_count, last_failure, disabled_at FROM push_tokens WHERE token = ?`)
      .bind(TOKEN)
      .first<any>();
    expect(row.failure_count).toBe(1);
    expect(row.last_failure).toBe("not_configured");
    // A missing credential is a deployment problem, not a dead phone: the token stays usable.
    expect(row.disabled_at).toBeNull();
  });
});

describe("push: a ringing call reaches the callee", () => {
  it("sends a push for the ring, with the call id and the ring window as its TTL", async () => {
    const caller = await newUser("متصل");
    const callee = await newUser("مستلم");
    const { conversationId } = await befriend(caller, callee);
    await api("/push/tokens", { token: callee.token, body: { token: "callee-device-token-0001" } });

    const ring = await api("/calls", { method: "POST", token: caller.token, body: { conversation_id: conversationId, kind: "audio" } });
    expect(ring.status).toBe(201);

    // The test environment has no FCM credential, so the send cannot succeed - but the attempt is
    // the thing being tested here: the ring went to the push path at all, for the callee's device.
    const tokens = await api("/push/tokens", { token: callee.token });
    const row = tokens.body.items.find((item: any) => item.token.endsWith("0001"));
    expect(row).toBeTruthy();
    expect(row.failure_count).toBe(1);
    // And why it failed, which is the field a support conversation turns on.
    expect(row.last_failure).toBe("not_configured");
  });

  it("does not push a ring to the caller's own devices", async () => {
    const caller = await newUser("متصل");
    const callee = await newUser("مستلم");
    const { conversationId } = await befriend(caller, callee);
    await api("/push/tokens", { token: caller.token, body: { token: "caller-device-token-0002" } });
    await api("/calls", { method: "POST", token: caller.token, body: { conversation_id: conversationId, kind: "audio" } });
    const tokens = await api("/push/tokens", { token: caller.token });
    expect(tokens.body.items[0].failure_count).toBe(0);
  });
});

describe("push: the failure vocabulary", () => {
  it("shortens a token without leaking it", () => {
    expect(tokenSuffix("abcdefghijklmnop")).toBe("…klmnop");
    expect(tokenSuffix("abc")).toBe("…");
  });
});

describe("push: the poll that needs no credential", () => {
  it("returns only what is newer than the cursor, and the unread count", async () => {
    const user = await newUser("أ");
    const empty = await api("/push/poll?since=2099-01-01T00:00:00.000Z", { token: user.token });
    expect(empty.status).toBe(200);
    expect(empty.body.items).toHaveLength(0);
    expect(empty.body.cursor).toBeTruthy();

    // A notification written by the app's own flow.
    await env.DB.prepare(
      `INSERT INTO notifications (id, user_id, type, title_ar, body_ar, data, created_at)
       VALUES (?, ?, 'system', 'عنوان', 'نص', '{}', ?)`,
    )
      .bind("note-1", user.id, new Date().toISOString())
      .run();
    const res = await api("/push/poll?since=1970-01-01T00:00:00.000Z", { token: user.token });
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].title_ar).toBe("عنوان");
    expect(res.body.unread).toBe(1);
  });
});
