import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { api, befriend, newUser } from "./helpers";
import { expireStaleCalls, RING_TIMEOUT_SECONDS } from "../src/routes/calls";

describe("calls", () => {
  it("rings, answers, relays signalling both ways, and ends", async () => {
    const caller = await newUser("متصل");
    const callee = await newUser("مُتصل به");
    const { conversationId } = await befriend(caller, callee);

    const started = await api("/calls", { method: "POST", token: caller.token, body: { conversation_id: conversationId, kind: "video" } });
    expect(started.status).toBe(201);
    expect(started.body.state).toBe("ringing");
    expect(started.body.direction).toBe("outgoing");
    expect(started.body.peer.user_id).toBe(callee.id);
    const callId = started.body.id as string;

    // The callee sees it as incoming, with the caller's name.
    const seen = await api(`/calls/${callId}`, { token: callee.token });
    expect(seen.body.direction).toBe("incoming");
    expect(seen.body.peer.display_name).toBe("متصل");

    // The caller cannot answer their own call.
    const wrongAnswer = await api(`/calls/${callId}/answer`, { method: "POST", token: caller.token, body: {} });
    expect(wrongAnswer.status).toBe(403);

    const answered = await api(`/calls/${callId}/answer`, { method: "POST", token: callee.token, body: {} });
    expect(answered.status).toBe(200);
    expect(answered.body.state).toBe("answered");

    // Signalling passes between the two participants and nowhere else.
    const offer = await api(`/calls/${callId}/signal`, {
      method: "POST",
      token: caller.token,
      body: { type: "offer", payload: { sdp: "v=0..." } },
    });
    expect(offer.status).toBe(204);
    const answer = await api(`/calls/${callId}/signal`, {
      method: "POST",
      token: callee.token,
      body: { type: "answer", payload: { sdp: "v=0..." } },
    });
    expect(answer.status).toBe(204);
    const candidate = await api(`/calls/${callId}/signal`, {
      method: "POST",
      token: callee.token,
      body: { type: "candidate", payload: { candidate: "candidate:1 1 UDP 2122260223 192.168.1.2 54400 typ host" } },
    });
    expect(candidate.status).toBe(204);

    // An outsider cannot see or signal the call.
    const outsider = await newUser("غريب");
    expect((await api(`/calls/${callId}`, { token: outsider.token })).status).toBe(404);
    expect(
      (await api(`/calls/${callId}/signal`, { method: "POST", token: outsider.token, body: { type: "offer", payload: {} } }))
        .status,
    ).toBe(404);

    const ended = await api(`/calls/${callId}/end`, { method: "POST", token: caller.token, body: {} });
    expect(ended.status).toBe(200);
    expect(ended.body.state).toBe("ended");
    // And once it is over, signalling stops.
    expect(
      (await api(`/calls/${callId}/signal`, { method: "POST", token: callee.token, body: { type: "candidate", payload: {} } }))
        .status,
    ).toBe(409);
  });

  it("declines, and both sides see the same outcome", async () => {
    const caller = await newUser("أ");
    const callee = await newUser("ب");
    const { conversationId } = await befriend(caller, callee);
    const started = await api("/calls", { method: "POST", token: caller.token, body: { conversation_id: conversationId, kind: "audio" } });
    const callId = started.body.id as string;
    const declined = await api(`/calls/${callId}/decline`, { method: "POST", token: callee.token, body: {} });
    expect(declined.status).toBe(200);
    expect(declined.body.state).toBe("declined");
    const forCaller = await api(`/calls/${callId}`, { token: caller.token });
    expect(forCaller.body.state).toBe("declined");
    expect(forCaller.body.end_reason).toBe("declined");
  });

  it("turns a call nobody answered into a missed call, visible to the person who missed it", async () => {
    const caller = await newUser("متصل");
    const callee = await newUser("غايب");
    const { conversationId } = await befriend(caller, callee);
    const started = await api("/calls", { method: "POST", token: caller.token, body: { conversation_id: conversationId, kind: "audio" } });
    const callId = started.body.id as string;

    // Age it past the ring timeout rather than waiting 45 seconds.
    const old = new Date(Date.now() - (RING_TIMEOUT_SECONDS + 5) * 1000).toISOString();
    await env.DB.prepare(`UPDATE calls SET started_at = ? WHERE id = ?`).bind(old, callId).run();
    const missedCount = await expireStaleCalls(env);
    expect(missedCount).toBeGreaterThanOrEqual(1);

    const calleeLog = await api("/calls", { token: callee.token });
    const missed = calleeLog.body.items.find((c: any) => c.id === callId);
    expect(missed.state).toBe("missed");
    expect(missed.direction).toBe("incoming");

    const callerLog = await api("/calls", { token: caller.token });
    const outgoing = callerLog.body.items.find((c: any) => c.id === callId);
    expect(outgoing.state).toBe("missed");
    expect(outgoing.direction).toBe("outgoing");
  });

  it("refuses a group call, a second simultaneous call, and a call to a blocked person", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { conversationId } = await befriend(a, b);
    const group = await api("/groups", { method: "POST", token: a.token, body: { name: "مجموعة" } });
    const groupCall = await api("/calls", { method: "POST", token: a.token, body: { conversation_id: group.body.conversation_id ?? group.body.id, kind: "audio" } });
    expect(groupCall.status).toBe(422);
    expect(groupCall.body.error.code).toBe("calls_not_supported_in_groups");

    const first = await api("/calls", { method: "POST", token: a.token, body: { conversation_id: conversationId, kind: "audio" } });
    expect(first.status).toBe(201);
    const second = await api("/calls", { method: "POST", token: a.token, body: { conversation_id: conversationId, kind: "audio" } });
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe("call_already_in_progress");

    await api(`/calls/${first.body.id}/end`, { method: "POST", token: a.token, body: {} });
    await api("/blocks", { method: "POST", token: b.token, body: { user_id: a.id } });
    const blocked = await api("/calls", { method: "POST", token: a.token, body: { conversation_id: conversationId, kind: "audio" } });
    expect(blocked.status).toBe(403);
  });
});
