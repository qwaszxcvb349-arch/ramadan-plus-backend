# Test report

Command: `npm test` (vitest with `@cloudflare/vitest-pool-workers`).
Runtime: the real Workers runtime (workerd) with a real D1 database. Not mocks, not Node.
Result at the time of writing: **52 passed, 0 failed** (9 files).

| file | covers |
|---|---|
| `tests/security.test.ts` (15) | conversation access, non-member 404, removed group member loses history, admin cannot remove owner, only sender deletes, blocks, search hiding, reserved/taken usernames, points amount ignored + replay, unknown points kind, media type/size/authorization, token rejection, refresh reuse revocation |
| `tests/chat.test.ts` (7) | per-conversation seq, newest-first listing, idempotent resend, unread counts, cursor pagination, per-conversation search, foreign media rejected |
| `tests/auth.test.ts` (7) | Google ID token: valid, wrong key, wrong audience, expired; email register/login/wrong password; no hash or salt in any profile response |
| `tests/worship.test.ts` (8) | 30 stable deeds per day, single credit per deed, extra-deed swap, Fajr once per day + streak, future date refused, Quran progress last-write-wins, khatma completion issues a certificate, gifts only between friends |
| `tests/points.test.ts` (4) | award table, level thresholds, accumulation with transaction log, khatma bonus once per plan |
| `tests/deeds.test.ts` (5) | 45 deeds, 30 per day, deterministic, all 45 covered in 3 days, different per user |
| `tests/assistant.test.ts` (2) | model proxied, key never returned to the client, provider failure returns 503 instead of a fake answer |
| `tests/groups.test.ts` (2) | inviting a stranger is refused with 403 and creates nothing; a second pending invite and an invite to an existing member are both 409 |
| `tests/realtime.test.ts` (2) | WebSocket upgrade refused without a valid token; a message sent over REST reaches the other member's open socket as `message.new` |

## Live checks against the deployed service

Run against `https://ramadan-plus-backend.hmoo-al-king.workers.dev` on 2026-12-10:

- `GET /v1/health` → 200.
- Two anonymous accounts, friend request, accept, conversation created.
- Message sent by one account read back by the other: `["السلام عليكم"]`, `seq` 1.
- `POST /v1/points/events` with `amount: 9999` → `{"awarded":5,"balance":5,"duplicate":false}`.
- A third account reading that conversation → `404`.
- Email registration with PBKDF2 at 100,000 iterations → `201` (so the CPU budget holds).

Note: storage isolation is off in `vitest.config.ts` because a Durable Object socket outlives a test and cannot be snapshotted. The suite is written to tolerate shared storage (unique ids per test, idempotent schema).

## What these tests do not prove

- Nothing was tested on a real phone or a real network. Latency, background behaviour, and
  Android-specific token storage are untested from this side.
- No load or concurrency testing: two senders writing at the same instant are handled by a
  single SQL statement that assigns `seq`, but that has not been hammered.
- Push notifications, media in production KV (write quota), and the assistant with a real
  provider key are untested.
