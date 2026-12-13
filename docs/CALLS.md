# Calls: the contract

This is section 6f of API_SPECIFICATION.md, published on its own because that file is large enough
that some readers truncate it.

The server signals a call. It never carries the media. Two phones exchange an offer, an answer and
ICE candidates through the Worker's socket, then talk to each other directly over WebRTC.

## 6f.1 The honest limit, first

There is no free TURN relay available to us. Metered's Open Relay, the usual free answer, now
resolves to `192.0.2.1` (a documentation address that routes nowhere) and its alternate host does not
answer; `freeturn.net` no longer resolves at all; Cloudflare's own TURN has a 1,000 GB free tier but
turning it on requires a payment method, which this project does not have.

So a call connects when the two networks allow a direct path, and does not connect when they do not.
STUN (free, no account) is used to find that path:

```json
"ice_servers": [
  { "urls": "stun:stun.l.google.com:19302" },
  { "urls": "stun:stun.cloudflare.com:3478" }
]
```

The relay fallback is a second stage, built on Durable Objects on the free plan, and it engages only
after ICE has genuinely failed to find a working candidate pair - never as the default path. When it
does engage, the media goes over a WebSocket, which on a mobile network means an audio-only call at
reduced quality. The app says so once, in its own words, before a call on a difficult network; it
does not dress the limitation up.

## 6f.2 Routes

A call belongs to a direct conversation. Group calls are refused rather than half-built.

| route | what it does |
| --- | --- |
| `POST /v1/calls` | `{conversation_id, kind: "audio"\|"video"}` starts a call and rings the other person |
| `POST /v1/calls/{id}/answer` | the person being called accepts |
| `POST /v1/calls/{id}/decline` | the person being called refuses, or either side hangs up an answered call |
| `POST /v1/calls/{id}/end` | either side hangs up |
| `POST /v1/calls/{id}/signal` | `{type: "offer"\|"answer"\|"candidate", payload}` relayed to the other side, nothing stored |
| `GET /v1/calls/{id}` | one call, for a client that reconnects mid-call |
| `GET /v1/calls` | this person's call log, newest first |

The `Call` object:

```json
{
  "id": "...", "conversation_id": "...", "kind": "audio" | "video",
  "state": "ringing" | "answered" | "declined" | "missed" | "ended",
  "direction": "incoming" | "outgoing",
  "peer": { "user_id": "...", "display_name": "أحمد" },
  "started_at": "...", "answered_at": null, "ended_at": null,
  "ended_by": null, "end_reason": null,
  "duration_seconds": 0, "ring_seconds": 0
}
```

`end_reason` is one of `hangup`, `declined`, `missed`. `duration_seconds` counts from the answer,
`ring_seconds` from the start, so the log line is drawn from numbers rather than date arithmetic on
the client.

## 6f.3 Refusals

| case | response |
| --- | --- |
| a group conversation | `422 calls_not_supported_in_groups` |
| either side already ringing or talking | `409 call_already_in_progress` |
| the other person blocked the caller, or either blocked the other | `403 forbidden` |
| not accepted friends | `403 forbidden` |
| answering a call that is no longer ringing | `409 call_not_ringing` |
| declining or ending a call that is already over | `409 call_not_active` |
| the caller answering their own call | `403 forbidden` |
| signalling on a finished call | `409 call_not_active` |
| a caller who is not a participant | `404 not_found`, never 403 - membership is not disclosed |

## 6f.4 A missed call is the server's decision

A call that is still `ringing` after **45 seconds** is a missed call. The transition is made by the
server, on the next read of the call or the log and on the ten-minute cron, not by the caller's phone
going quiet. This matters because the caller's app can be killed mid-ring, and because the person who
missed the call has to see it as missed.

The missed call appears in **both** logs: `outgoing` with `state: "missed"` for the caller,
`incoming` with `state: "missed"` for the person who did not answer. A call the caller cancels before
an answer is `ended` with `end_reason: "hangup"`, not missed - the difference between "they gave up"
and "nobody was there".

## 6f.5 Socket events

| event | to | payload |
| --- | --- | --- |
| `call.ringing` | the person being called | the `Call` object, `direction: "incoming"` |
| `call.answered` | the caller | `{call_id, conversation_id, answered_at}` |
| `call.declined` | the other side | `{call_id, conversation_id, state, ended_at, ended_by}` |
| `call.ended` | the other side | the same shape |
| `call.missed` | both sides | `{call_id, conversation_id, ended_at}` |
| `call.signal` | the other side | `{call_id, conversation_id, from, type, payload}` |

`call.signal` is the relay: the offer, the answer and every ICE candidate go over it and are not
stored anywhere. The server is a pipe between the two participants of a call that is ringing or
answered, and it stops being a pipe the moment the call ends.

## 6f.6 What is stored

The `calls` row: who called whom, in which conversation, audio or video, the four timestamps, the
state, and who ended it and why. Nothing else. No SDP, no candidates, no media, no addresses.

## 6f.7 The relay, when ICE cannot connect

`POST /v1/calls/{id}/relay` with `{reason: "ice_failed", waited_ms}` is the fallback. It is only
accepted for a call that is **answered**, and only after the client has waited at least **3 seconds**
for its own ICE; a request before that is `409 relay_too_soon`. The wait is recorded on the call
(`relay_used`, `relay_waited_ms`), so the fallback can be counted instead of assumed.

The engagement condition lives on the client: only it knows that its own ICE found no working
candidate pair, and the server cannot verify that. What the server does is refuse an instant request
and keep the number, rather than let the relay become the default path.

Both participants then connect to `GET /v1/calls/{id}/relay/ws?token=...` (the same token handling as
the main socket). The Durable Object holds at most two sockets, forwards whatever one sends to the
other, stores nothing, and cannot read the media: the phones' end-to-end DTLS-SRTP encryption runs
through it exactly as it would through a TURN server. Frames over 16 KB are refused and the socket
closed, so the path cannot be turned into a file transfer.

**What this path costs.** It is TCP through one more hop, so a lost packet delays everything behind
it. That is why the contract says audio only: a voice call at roughly 30-60 kbit/s survives this, and
video does not. The app says this once, plainly, before a call on a difficult network, and does not
dress it up.

When the call ends, the relay is closed: the sockets are closed by the server, not left waiting for a
client that may never come back.

### Implementing the relay on a phone

Unambiguous, so a phone developer does not have to ask:

1. Both phones are already in the call. One of them (either one) posts
   `POST /v1/calls/{callId}/relay` with `{"reason": "ice_failed", "waited_ms": <ms its own ICE
   waited>}`. It gets `200` with `relay_path`, or `409 relay_too_soon` if it asked too early. The
   other phone is told by the socket event `call.relay` (`{call_id, conversation_id, by}`) and does
   **not** post the request itself.
2. Both phones open a WebSocket to
   `wss://<worker>/v1/calls/{callId}/relay/ws?token=<that phone's own access token>`. Both get `101`.
   The server refuses anyone who is not one of the two participants (`404`) and refuses a call that
   is not `answered` or has not had the relay requested (`409`).
3. What a phone sends: **binary frames** of its own encoded audio (for example 20 ms Opus frames from
   its WebRTC stack), and nothing else. What it receives: the other phone's frames, byte for byte.
   The server does not parse, reorder, acknowledge or store them. A phone that wants to send control
   data can send a text frame; it is relayed the same way.
4. A frame larger than 16 KB closes the socket (`1009`). One socket per participant: reconnecting
   replaces the old one rather than opening a third.
5. When either phone hangs up, the server closes both relay sockets and marks the call ended. A phone
   should treat a closed relay socket as the call being over, not as a network error to retry.
6. The relay carries the same end-to-end encryption the phones would use directly; the server sees
   ciphertext and cannot decode it.
