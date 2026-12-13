import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import type { App } from "../types";
import type { Env } from "../env";
import { auth, mediaUrl, requireAuth } from "../lib/auth";
import { errors, nowIso, parseJson } from "../lib/http";
import { newId } from "../lib/ids";
import { notify, notifyUsers } from "../lib/notify";
import { pushToUser } from "./push";
import { enforceRateLimit } from "../lib/ratelimit";
import { areFriends, conversationMember, isBlockedEitherWay } from "../lib/social";

const callRoutes = new Hono<App>();

/**
 * How long a call rings before it is a missed call.
 *
 * The server decides this, not the caller's phone: a call that is still "ringing" because the
 * caller's app was killed must not stay ringing forever, and the person who missed it should see
 * "missed" and not "no answer" invented by a client.
 */
export const RING_TIMEOUT_SECONDS = 45;

/**
 * How long the client must have waited for ICE before it may ask for the relay. Three seconds is
 * roughly one ICE gathering cycle on a mobile network; asking before that means it never really
 * tried.
 */
export const RELAY_MIN_WAIT_MS = 3000;

/** A call that has been ringing past its timeout is missed, and one that is answered too long ago
 *  is over. Called on every read and from the cron, so the log is right without a per-call timer. */
export async function expireStaleCalls(env: Env, now = new Date()): Promise<number> {
  const ringingBefore = new Date(now.getTime() - RING_TIMEOUT_SECONDS * 1000).toISOString();
  const stale = await env.DB.prepare(
    `SELECT id, caller_id, callee_id, conversation_id FROM calls
      WHERE state = 'ringing' AND started_at <= ? LIMIT 200`,
  )
    .bind(ringingBefore)
    .all<any>();
  const rows = stale.results ?? [];
  if (rows.length === 0) return 0;
  const nowIsoValue = now.toISOString();
  await env.DB.batch(
    rows.map((row) =>
      env.DB.prepare(
        `UPDATE calls SET state = 'missed', ended_at = ?, end_reason = 'missed' WHERE id = ? AND state = 'ringing'`,
      ).bind(nowIsoValue, row.id),
    ),
  );
  for (const row of rows) {
    await notifyUsers(env, [row.caller_id, row.callee_id], "call.missed", {
      call_id: row.id,
      conversation_id: row.conversation_id,
      ended_at: nowIsoValue,
    });
  }
  return rows.length;
}

interface CallRow {
  id: string;
  conversation_id: string;
  caller_id: string;
  callee_id: string;
  kind: string;
  state: string;
  started_at: string;
  answered_at: string | null;
  ended_at: string | null;
  ended_by: string | null;
  end_reason: string | null;
}

function serializeCall(c: any, row: CallRow, viewerId: string, peerName?: string | null) {
  const incoming = row.callee_id === viewerId;
  const other = incoming ? row.caller_id : row.callee_id;
  return {
    id: row.id,
    conversation_id: row.conversation_id,
    kind: row.kind,
    state: row.state,
    direction: incoming ? "incoming" : "outgoing",
    peer: { user_id: other, display_name: peerName ?? null },
    started_at: row.started_at,
    answered_at: row.answered_at ?? null,
    ended_at: row.ended_at ?? null,
    ended_by: row.ended_by ?? null,
    end_reason: row.end_reason ?? null,
    // How long it rang or talked, so the client does not have to do date arithmetic to draw it.
    duration_seconds:
      row.answered_at && row.ended_at
        ? Math.max(0, Math.round((new Date(row.ended_at).getTime() - new Date(row.answered_at).getTime()) / 1000))
        : 0,
    ring_seconds: Math.max(
      0,
      Math.round(
        (new Date(row.ended_at ?? row.answered_at ?? new Date().toISOString()).getTime() -
          new Date(row.started_at).getTime()) /
          1000,
      ),
    ),
  };
}

/** One query for the names of the peers on a page of calls. */
async function peerNames(env: Env, rows: CallRow[], viewerId: string): Promise<Map<string, string | null>> {
  const ids = [...new Set(rows.map((row) => (row.callee_id === viewerId ? row.caller_id : row.callee_id)))];
  const map = new Map<string, string | null>();
  if (ids.length === 0) return map;
  const placeholders = ids.map(() => "?").join(",");
  const found = await env.DB.prepare(`SELECT id, display_name FROM users WHERE id IN (${placeholders})`)
    .bind(...ids)
    .all<{ id: string; display_name: string | null }>();
  for (const row of found.results ?? []) map.set(row.id, row.display_name ?? null);
  return map;
}


/** Close the relay object for a finished call, if one was opened. Fire-and-forget. */
function closeRelay(c: any, callId: string) {
  try {
    const stub = c.env.CALL_RELAY.get(c.env.CALL_RELAY.idFromName(callId));
    c.executionCtx.waitUntil(stub.fetch(new Request("https://relay/close", { method: "POST" })).catch(() => undefined));
  } catch {
    // No relay was ever opened, or the runtime is gone: nothing to close.
  }
}

/** The call, if this person is one of its two participants. Anyone else gets 404, not 403. */
async function requireParticipant(c: Context<App>, id: string) {
  const { user } = auth(c);
  const row = await c.env.DB.prepare(`SELECT * FROM calls WHERE id = ?`).bind(id).first<CallRow>();
  if (!row) throw errors.notFound();
  if (row.caller_id !== user.id && row.callee_id !== user.id) throw errors.notFound();
  return { user, call: row };
}

/**
 * Start a call. Direct conversations only, for now, and the server says so plainly rather than
 * ringing a group and letting the client guess who is meant to answer.
 */
callRoutes.post("/calls", requireAuth, async (c) => {
  const { user } = auth(c);
  await enforceRateLimit(c.env, "call-start", user.id, 20, 600);
  const body = await parseJson(c, z.object({ conversation_id: z.string().min(1).max(40), kind: z.enum(["audio", "video"]) }));

  const conversation = await c.env.DB.prepare(`SELECT id, type FROM conversations WHERE id = ?`)
    .bind(body.conversation_id)
    .first<{ id: string; type: string }>();
  if (!conversation || !(await conversationMember(c.env, conversation.id, user.id))) throw errors.notFound();
  if (conversation.type !== "direct") {
    throw errors.coded("calls_not_supported_in_groups", 422, "A call is between two people. Group calls are not built.");
  }
  const peer = await c.env.DB.prepare(`SELECT user_id FROM conversation_members WHERE conversation_id = ? AND user_id != ?`)
    .bind(conversation.id, user.id)
    .first<{ user_id: string }>();
  if (!peer) throw errors.notFound();
  if (await isBlockedEitherWay(c.env, user.id, peer.user_id)) throw errors.forbidden("Not available.");
  if (!(await areFriends(c.env, user.id, peer.user_id))) throw errors.forbidden("You can only call accepted friends.");

  // Nobody is in two calls at once. Checked on both sides, because a person can be the callee of one
  // call and the caller of another.
  const busy = await c.env.DB.prepare(
    `SELECT id FROM calls WHERE state IN ('ringing', 'answered') AND (caller_id IN (?, ?) OR callee_id IN (?, ?)) LIMIT 1`,
  )
    .bind(user.id, peer.user_id, user.id, peer.user_id)
    .first<{ id: string }>();
  if (busy) throw errors.coded("call_already_in_progress", 409, "One of you is already on a call.");

  const id = newId();
  const now = nowIso();
  await c.env.DB.prepare(
    `INSERT INTO calls (id, conversation_id, caller_id, callee_id, kind, state, started_at)
     VALUES (?, ?, ?, ?, ?, 'ringing', ?)`,
  )
    .bind(id, conversation.id, user.id, peer.user_id, body.kind, now)
    .run();

  const stored = await c.env.DB.prepare(`SELECT * FROM calls WHERE id = ?`).bind(id).first<CallRow>();
  // The person being called needs to see who is calling, in the ringing screen, before any fetch.
  const callerName = await c.env.DB.prepare(`SELECT display_name FROM users WHERE id = ?`)
    .bind(user.id)
    .first<{ display_name: string | null }>();
  const names = await peerNames(c.env, [stored!], user.id);
  notify(
    c,
    c.env,
    [peer.user_id],
    "call.ringing",
    serializeCall(c, stored!, peer.user_id, callerName?.display_name ?? null),
  );
  // The socket only reaches a phone that is running and connected. A call that cannot ring on a
  // phone with the screen off is not a call feature, so the same ring also goes out as a push.
  //
  // Two deliberate details: the TTL is the ring window, so a push that could not be delivered in
  // time is dropped by FCM instead of ringing for a call that is already over; and the payload is a
  // pointer, not the ring itself - the app must read GET /v1/calls/{call_id} before drawing a
  // ringing screen, because the call may have been declined or missed while the push was in flight.
  c.executionCtx.waitUntil(
    pushToUser(c.env, peer.user_id, {
      title: "مكالمة واردة",
      body: `${callerName?.display_name ?? "صديق"} بيتصل بك`,
      route: `call/${id}`,
      data: {
        type: "call_ringing",
        call_id: id,
        conversation_id: conversation.id,
        call_kind: body.kind,
        started_at: now,
      },
      ttl_seconds: RING_TIMEOUT_SECONDS,
      collapse_key: `call_${id}`,
      channel_id: "ramadan_plus_calls",
    }).catch(() => undefined),
  );
  return c.json(serializeCall(c, stored!, user.id, names.get(peer.user_id) ?? null), 201);
});

/** Answer. Only the person being called, only while it is ringing. */
callRoutes.post("/calls/:id/answer", requireAuth, async (c) => {
  const { user, call } = await requireParticipant(c, c.req.param("id"));
  if (call.callee_id !== user.id) throw errors.forbidden("Only the person being called can answer.");
  const now = nowIso();
  const claimed = await c.env.DB.prepare(
    `UPDATE calls SET state = 'answered', answered_at = ? WHERE id = ? AND state = 'ringing'`,
  )
    .bind(now, call.id)
    .run();
  if ((claimed.meta?.changes ?? 0) !== 1) {
    throw errors.coded("call_not_ringing", 409, "This call is no longer ringing.");
  }
  notify(c, c.env, [call.caller_id], "call.answered", { call_id: call.id, conversation_id: call.conversation_id, answered_at: now });
  return c.json({ id: call.id, state: "answered", answered_at: now });
});

/** Decline, or hang up. One route, because from the server's side they are the same transition. */
callRoutes.post("/calls/:id/decline", requireAuth, async (c) => {
  const { user, call } = await requireParticipant(c, c.req.param("id"));
  if (call.state === "ringing") {
    if (call.callee_id !== user.id) throw errors.forbidden("Only the person being called can decline.");
  } else if (call.state !== "answered") {
    throw errors.coded("call_not_active", 409, "This call is already over.");
  }
  const now = nowIso();
  const state = call.state === "ringing" ? "declined" : "ended";
  const reason = call.state === "ringing" ? "declined" : "hangup";
  const claimed = await c.env.DB.prepare(
    `UPDATE calls SET state = ?, ended_at = ?, ended_by = ?, end_reason = ? WHERE id = ? AND state = ?`,
  )
    .bind(state, now, user.id, reason, call.id, call.state)
    .run();
  if ((claimed.meta?.changes ?? 0) !== 1) throw errors.coded("call_not_active", 409, "This call is already over.");
  closeRelay(c, call.id);
  const other = call.caller_id === user.id ? call.callee_id : call.caller_id;
  notify(c, c.env, [other], state === "declined" ? "call.declined" : "call.ended", {
    call_id: call.id,
    conversation_id: call.conversation_id,
    state,
    ended_at: now,
    ended_by: user.id,
  });
  return c.json({ id: call.id, state, ended_at: now });
});

/** Hang up an answered call. Separate name, same transition as decline once answered. */
callRoutes.post("/calls/:id/end", requireAuth, async (c) => {
  const { user, call } = await requireParticipant(c, c.req.param("id"));
  if (call.state !== "answered") {
    if (call.state === "ringing" && call.caller_id === user.id) {
      // The caller cancelling before an answer: not a missed call, a cancelled one.
      const now = nowIso();
      await c.env.DB.prepare(
        `UPDATE calls SET state = 'ended', ended_at = ?, ended_by = ?, end_reason = 'hangup' WHERE id = ? AND state = 'ringing'`,
      )
        .bind(now, user.id, call.id)
        .run();
      closeRelay(c, call.id);
      notify(c, c.env, [call.callee_id], "call.ended", {
        call_id: call.id,
        conversation_id: call.conversation_id,
        state: "ended",
        ended_at: now,
        ended_by: user.id,
      });
      return c.json({ id: call.id, state: "ended", ended_at: now });
    }
    throw errors.coded("call_not_active", 409, "This call is already over.");
  }
  const now = nowIso();
  const claimed = await c.env.DB.prepare(
    `UPDATE calls SET state = 'ended', ended_at = ?, ended_by = ?, end_reason = 'hangup' WHERE id = ? AND state = 'answered'`,
  )
    .bind(now, user.id, call.id)
    .run();
  if ((claimed.meta?.changes ?? 0) !== 1) throw errors.coded("call_not_active", 409, "This call is already over.");
  closeRelay(c, call.id);
  const other = call.caller_id === user.id ? call.callee_id : call.caller_id;
  notify(c, c.env, [other], "call.ended", {
    call_id: call.id,
    conversation_id: call.conversation_id,
    state: "ended",
    ended_at: now,
    ended_by: user.id,
  });
  return c.json({ id: call.id, state: "ended", ended_at: now });
});

/**
 * Relay one signalling message to the other side: the SDP offer, the SDP answer, or one ICE
 * candidate. Nothing is stored. The Worker is a pipe here, and it is a pipe only between the two
 * participants of a call that is actually ringing or answered.
 */
callRoutes.post("/calls/:id/signal", requireAuth, async (c) => {
  const { user, call } = await requireParticipant(c, c.req.param("id"));
  const body = await parseJson(
    c,
    z.object({
      type: z.enum(["offer", "answer", "candidate"]),
      payload: z.record(z.any()),
    }),
  );
  if (!["ringing", "answered"].includes(call.state)) {
    throw errors.coded("call_not_active", 409, "This call is already over.");
  }
  if (body.type === "answer" && call.callee_id !== user.id) {
    throw errors.forbidden("Only the person being called sends the answer.");
  }
  const other = call.caller_id === user.id ? call.callee_id : call.caller_id;
  notify(c, c.env, [other], "call.signal", {
    call_id: call.id,
    conversation_id: call.conversation_id,
    from: user.id,
    type: body.type,
    payload: body.payload,
  });
  return c.body(null, 204);
});

/**
 * Ask for the relay, after ICE has failed.
 *
 * The engagement condition lives on the client - only it knows that its own ICE found no working
 * pair - and the server cannot prove it. What the server can do is refuse an instant request, record
 * what the client declared, and count how often the fallback happens. A request that arrives before
 * the minimum wait is refused rather than quietly accepted: the relay is the fallback, not a
 * shortcut around connecting properly.
 */
callRoutes.post("/calls/:id/relay", requireAuth, async (c) => {
  const { user, call } = await requireParticipant(c, c.req.param("id"));
  const body = await parseJson(
    c,
    z.object({
      reason: z.enum(["ice_failed"]),
      waited_ms: z.number().int().min(0).max(120000),
    }),
  );
  if (call.state !== "answered") {
    throw errors.coded("call_not_active", 409, "The relay is only for a call in progress.");
  }
  if (body.waited_ms < RELAY_MIN_WAIT_MS) {
    throw errors.coded(
      "relay_too_soon",
      409,
      `The relay is a fallback. Give ICE at least ${Math.round(RELAY_MIN_WAIT_MS / 1000)} seconds before asking for it.`,
    );
  }
  const now = nowIso();
  await c.env.DB.prepare(`UPDATE calls SET relay_used = 1, relay_waited_ms = ? WHERE id = ? AND state = 'answered'`)
    .bind(body.waited_ms, call.id)
    .run();
  // Tell the other side, so both phones move to the relay together instead of one of them waiting.
  const other = call.caller_id === user.id ? call.callee_id : call.caller_id;
  notify(c, c.env, [other], "call.relay", { call_id: call.id, conversation_id: call.conversation_id, by: user.id });
  return c.json({
    relay_used: true,
    waited_ms: body.waited_ms,
    recorded_at: now,
    relay_path: `/v1/calls/${call.id}/relay/ws`,
    note: "Connect with your access token as the token query parameter. Audio only on this path.",
  });
});

/** One call, for a client that reconnects mid-call and needs to know where it stands. */
callRoutes.get("/calls/:id", requireAuth, async (c) => {
  await expireStaleCalls(c.env);
  const { user } = auth(c);
  const row = await c.env.DB.prepare(`SELECT * FROM calls WHERE id = ?`).bind(c.req.param("id")).first<CallRow>();
  if (!row || (row.caller_id !== user.id && row.callee_id !== user.id)) throw errors.notFound();
  const names = await peerNames(c.env, [row], user.id);
  const peerId = row.callee_id === user.id ? row.caller_id : row.callee_id;
  return c.json(serializeCall(c, row, user.id, names.get(peerId) ?? null));
});

/** The call log: every call this person was part of, newest first. */
callRoutes.get("/calls", requireAuth, async (c) => {
  await expireStaleCalls(c.env);
  const { user } = auth(c);
  const limit = Math.min(Number(c.req.query("limit") ?? 50), 100);
  const rows = await c.env.DB.prepare(
    `SELECT * FROM calls WHERE caller_id = ? OR callee_id = ? ORDER BY started_at DESC LIMIT ?`,
  )
    .bind(user.id, user.id, limit)
    .all<CallRow>();
  const list = rows.results ?? [];
  const names = await peerNames(c.env, list, user.id);
  const items = list.map((row) => {
    const peerId = row.callee_id === user.id ? row.caller_id : row.callee_id;
    return serializeCall(c, row, user.id, names.get(peerId) ?? null);
  });
  return c.json({ items, next_cursor: null });
});

export default callRoutes;
