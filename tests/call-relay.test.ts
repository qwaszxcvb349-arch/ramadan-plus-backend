import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { api, befriend, newUser } from "./helpers";
import { RELAY_MIN_WAIT_MS } from "../src/routes/calls";

async function answeredCall() {
  const caller = await newUser("متصل");
  const callee = await newUser("مستقبل");
  const { conversationId } = await befriend(caller, callee);
  const started = await api("/calls", { method: "POST", token: caller.token, body: { conversation_id: conversationId, kind: "audio" } });
  await api(`/calls/${started.body.id}/answer`, { method: "POST", token: callee.token, body: {} });
  return { caller, callee, callId: started.body.id as string };
}

describe("the call relay", () => {
  it("refuses before the call is answered, and refuses a request that skipped the wait", async () => {
    const caller = await newUser("متصل");
    const callee = await newUser("مستقبل");
    const { conversationId } = await befriend(caller, callee);
    const started = await api("/calls", { method: "POST", token: caller.token, body: { conversation_id: conversationId, kind: "audio" } });

    const early = await api(`/calls/${started.body.id}/relay`, {
      method: "POST",
      token: caller.token,
      body: { reason: "ice_failed", waited_ms: 5000 },
    });
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe("call_not_active");

    await api(`/calls/${started.body.id}/answer`, { method: "POST", token: callee.token, body: {} });
    const tooSoon = await api(`/calls/${started.body.id}/relay`, {
      method: "POST",
      token: caller.token,
      body: { reason: "ice_failed", waited_ms: RELAY_MIN_WAIT_MS - 1 },
    });
    expect(tooSoon.status).toBe(409);
    expect(tooSoon.body.error.code).toBe("relay_too_soon");
  });

  it("records the fallback, tells the other side, and opens a socket for both participants", async () => {
    const { caller, callee, callId } = await answeredCall();
    const asked = await api(`/calls/${callId}/relay`, {
      method: "POST",
      token: caller.token,
      body: { reason: "ice_failed", waited_ms: RELAY_MIN_WAIT_MS + 2000 },
    });
    expect(asked.status).toBe(200);
    expect(asked.body.relay_used).toBe(true);
    expect(asked.body.relay_path).toBe(`/v1/calls/${callId}/relay/ws`);

    const row = await env.DB.prepare(`SELECT relay_used, relay_waited_ms FROM calls WHERE id = ?`).bind(callId).first<any>();
    expect(row.relay_used).toBe(1);
    expect(row.relay_waited_ms).toBe(RELAY_MIN_WAIT_MS + 2000);

    // Both participants can open the relay socket; a third person cannot.
    const open = (token: string) =>
      SELF.fetch(`https://api.test/v1/calls/${callId}/relay/ws?token=${encodeURIComponent(token)}`, {
        headers: { upgrade: "websocket" },
      });
    const asCaller = await open(caller.token);
    expect(asCaller.status).toBe(101);
    const callerSocket = asCaller.webSocket!;
    callerSocket.accept();
    const asCallee = await open(callee.token);
    expect(asCallee.status).toBe(101);
    const calleeSocket = asCallee.webSocket!;
    calleeSocket.accept();

    // A frame from one phone reaches the other, which is the whole job of the relay.
    const received = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no frame relayed")), 3000);
      calleeSocket.addEventListener("message", (event) => {
        clearTimeout(timer);
        resolve(String(event.data));
      }, { once: true });
    });
    callerSocket.send("audio-frame");
    expect(await received).toBe("audio-frame");

    const outsider = await newUser("غريب");
    const refused = await open(outsider.token);
    expect(refused.status).toBe(404);
  });
});
