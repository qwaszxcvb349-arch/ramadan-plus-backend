# RAMADAN+ Backend API Specification

Version: v1 (2026-12-10)
Owner: backend service repo `ramadan-plus-backend` (separate from the Android app repo).
Status: contract frozen for the app side. Anything not in this document does not exist yet.

This is the contract the Android app calls. It is written so the app can be built against it
before the service is finished. Field names, paths and error codes here are stable for v1.

---

## 1. Basics

- Base URL: `https://<backend-host>/v1` (the deployed host is announced separately; every path
  below is relative to `/v1`).
- Transport: HTTPS only. JSON in, JSON out, UTF-8. `Content-Type: application/json`.
- Media upload is the only multipart endpoint (`POST /media`).
- All times are ISO-8601 UTC with milliseconds, e.g. `2026-12-11T02:15:31.412Z`. Server time
  is authoritative; client clocks are never trusted for ordering or points.
- IDs are opaque strings (ULID-style, 26 chars). Never parse them.
- Pagination is cursor based. A list response is
  `{ "items": [...], "next_cursor": "..." | null }`. Pass `?cursor=` back for the next page and
  `?limit=` (default 30, max 100) for page size.

### Response envelope

Success: the resource itself, with HTTP 200/201/204.

Error:

```json
{ "error": { "code": "forbidden", "message": "You can only message accepted friends." } }
```

Error codes used by v1:

| code | HTTP | meaning |
|---|---|---|
| `validation_failed` | 400 | body or query failed validation; `fields` map is included |
| `unauthorized` | 401 | missing/expired/invalid access token |
| `token_expired` | 401 | access token expired; refresh it |
| `forbidden` | 403 | authenticated but not allowed (not a friend, not a member, blocked) |
| `not_found` | 404 | object does not exist **or** you may not see it (deliberately indistinguishable) |
| `conflict` | 409 | username taken, friend request already pending, group code already used |
| `rate_limited` | 429 | `retry_after_seconds` sits inside the `error` object: `{"error":{"code":"rate_limited","message":"Too many requests.","retry_after_seconds":N}}` |
| `payload_too_large` | 413 | media over the size limit |
| `unsupported_media_type` | 415 | media type not allowed |
| `assistant_unavailable` | 503 | the assistant has no model key configured, or the provider failed; safe to retry once. Show the `message` as-is |
| `internal` | 500 | unexpected; never leaks stack traces or SQL |

### Auth headers

- `Authorization: Bearer <access_token>` on every authenticated call.
- `X-Device-Id: <device_id>` on auth calls and media upload (links the session to a device row).
- `Idempotency-Key` is a **body field** (`client_id`) on message send, not a header.

### Rate limits (per user, per minute, unless stated)

| bucket | limit |
|---|---|
| general authenticated calls | 120 |
| `POST /auth/*` | 10 per IP per minute, 30 per hour per IP |
| username check + user search | 20 |
| message send | 60 (plus 20 per conversation per minute) |
| friend requests | 20 per day |
| reports | 10 per day |
| media upload | 20 per hour, 100 MB per day |
| assistant | 30 per day (server-configured) |

Exceeding a bucket returns 429 with `retry_after_seconds`.

---

## 2. Auth

Three ways in. Every account has an internal `user_id`; anonymous accounts can be upgraded
to Google or email without losing data.

### POST /auth/anonymous
Guest account so the app works before sign-in.

```json
{ "device_id": "string", "device_name": "OPPO A78", "platform": "android" }
```
→ `201 { "user": User, "tokens": Tokens }`

**Call this exactly once per install and never again: a second call with the same `device_id`
creates a second account and abandons the first, with its points, friends and messages. Measured,
not assumed, and covered by a test and by the contract check.** Persist the flag before the call, not
after it, and treat a stored account as the only reason not to call it.

A 503 with `code: "storage_exhausted"` is not a failure of this endpoint: it carries `retry_at` and
`retryable: true`, and it means the database's daily write allowance is spent. Show it as its own
state with the time to come back, never as a generic error with a retry button that will fail again.

### DELETE /accounts/me
Delete the account the token belongs to. **No user id in the path or the body: the token is the
only identifier**, so it is not possible to delete someone else by guessing an id.

```
DELETE /v1/accounts/me        Authorization: Bearer <access token>
```
→ `204` and the account is gone. `401` when the session is already gone, which the app treats as
already deleted. `503 storage_exhausted` when the write cannot happen, same body as everywhere else.

What happens to other people's data, decided here rather than by the database:

- **Their messages** become tombstones. The row keeps its `seq` and `created_at` so the thread keeps
  its shape, and loses its words, its media and its sender. A friend reading the conversation sees
  «this message was deleted» where the words were, and their own messages untouched. Message items
  carry `sender.deleted: true` for those, with `sender.user_id`, `sender.display_name` and
  `sender.avatar_url` all **null**.

  That null is deliberate and it is the opposite of the rule for deeds and scripture: content comes
  from the source or does not appear, but a label for a UI state belongs to the client. The app draws
  «حساب محذوف» itself, because that sentence describes the screen and not the person, and it should
  be changeable without a server deploy. The server never substitutes a placeholder name.
- **A group they owned** is handed to the earliest-joined admin, else the earliest-joined member,
  and a `system` message in the group says so. A group where they were the only member is deleted.
- **A gift they sent** stays with whoever received it; only the sender side is tombstoned
  (`sender_deleted: true`, `from: null`, and the app draws its own label for the sender).
- Everything else that hangs off them - devices, sessions, memberships, friends, points, Fajr
  records, notifications - is deleted with them.

The whole deletion is one transaction: if any part fails, nothing is deleted and the account is
intact. A second call with the dead token returns `401`, never a 500.

### GET /sync

One call a second device makes on first launch so it lands where the first one is. Everything here
is already stored server-side; the call is a read of it, not new state.

```json
{ "server_time": "2026-12-12T06:00:00.000Z", "me": User, "points": { "balance", "level" },
  "settings": { } | null,
  "quran": { "progress": { } | null, "bookmarks": [ "20 newest" ], "bookmarks_total": 42,
             "khatma": { } | null },
  "fajr_days": 7,
  "daily": { "date": "2026-12-12", "items": [ "same shape as GET /daily/today" ] },
  "rewards": { "badges": 3, "titles": 2, "frames": 1, "certificates": 1 },
  "friends_changed": true, "cursor": "ISO" }
```
Bookmarks are paged here (20 newest plus a total); `GET /quran/bookmarks?cursor=` has the rest.

### POST /auth/email/recover

Password recovery without a mail provider. No transactional email service on this project can send
to an arbitrary address without a verified domain, and a domain needs a card, so a reset link would
be a button that does nothing. Instead the account gets a code at signup.

- `POST /auth/email/register` → `201 { user, tokens, recovery_code: "ABCD-EFGH-JKMN" }`. That is the
  only time the code is shown; the server keeps a SHA-256 hash, never the code.
- `POST /auth/email/recover` `{ "email", "recovery_code", "password" }` → `200 { user, tokens,
  recovery_code }`. Sets the new password, ends every existing session (access tokens included, so
  a token already in someone's hands stops working), and returns a fresh code because the old one
  is spent. A wrong code and an unknown email answer identically: `401 recovery_code_rejected`.
- `POST /auth/email/recovery-code` (signed in) → `200 { recovery_code }`. `409` on an account that
  signs in with Google, which has no password to recover.

The code is 12 characters from an alphabet without I, L, O or U, so it cannot be misread off a
screen. `POST /password/reset/request` and `/confirm` stay in place for the day a provider is
wired; today they answer `202` and send nothing.

### POST /auth/google
Android Google Sign-In: send the ID token from `GoogleSignInAccount.idToken`.

```json
{ "id_token": "eyJ...", "device_id": "string", "device_name": "OPPO A78" }
```
→ `200 { "user": User, "tokens": Tokens, "created": true|false }`

The ID token is verified against Google's published keys and against this server's own client id
(`GOOGLE_CLIENT_ID`, a Worker secret), and refusals say which check failed rather than collapsing
into one message:

| `error.code` | meaning |
|---|---|
| `google_audience_mismatch` | the token is genuine but was minted for another app: the app is pointed at a different OAuth client id than this server |
| `google_token_expired` | the token's `exp` has passed; sign in again for a fresh one |
| `google_token_not_yet_valid` | `iat` is in the future; usually a device clock |
| `google_token_invalid` | not a well-formed Google ID token, wrong issuer, or a signature that is not Google's |
| `google_sign_in_unavailable` | `503`; no client id is configured on this deployment yet |

While the Google Cloud consent screen is in **Testing**, only the accounts listed as test users can
complete sign-in at all; everyone else is stopped inside Google before the app ever gets a token.
That is a console setting, not something this endpoint can see.

Server verifies the ID token signature against Google's JWKS, checks `aud` equals the app's
OAuth client ID, checks `exp`, and keys the account on `sub` (never on email alone).

### POST /auth/email/register
```json
{ "email": "a@b.com", "password": "min 8 chars", "display_name": "أحمد", "device_id": "string" }
```
→ `201 { "user": User, "tokens": Tokens }` (email verification is a later phase; the field
`email_verified` is returned and starts `false`)

### POST /auth/email/login
```json
{ "email": "a@b.com", "password": "...", "device_id": "string" }
```
→ `200 { "user": User, "tokens": Tokens }`

### POST /auth/link/google  (authenticated)
Attaches a Google identity to the current (anonymous or email) account.

```json
{ "id_token": "eyJ..." }
```
→ `200 { "user": User }`. `409 conflict` if that Google identity already belongs to another account.

### POST /auth/refresh
```json
{ "refresh_token": "..." }
```
→ `200 { "tokens": Tokens }`. Refresh tokens rotate on every use; reusing a rotated token
revokes the whole device session (`401 unauthorized`).

### POST /auth/logout  (authenticated)
`{ "refresh_token": "...", "all_devices": false }` → `204`.

### POST /auth/password/reset/request
`{ "email": "a@b.com" }` → `202 {}` always (no account enumeration).

### POST /auth/password/reset/confirm
`{ "token": "...", "password": "..." }` → `200 {}`.

### GET /auth/devices  (authenticated)
→ `{ "items": [Device], "next_cursor": null }`; `DELETE /auth/devices/{device_id}` → `204`.

### Objects

```json
Tokens = {
  "access_token": "jwt", "access_expires_at": "ISO",
  "refresh_token": "opaque", "refresh_expires_at": "ISO", "token_type": "Bearer"
}

User = {
  "id": "string",
  "display_name": "أحمد",
  "username": "ahmed_92" | null,
  "avatar_url": "https://..." | null,
  "bio": "string" | null,
  "level": 4, "points": 1250, "points_to_next_level": 250,
  "badges_count": 3,
  "friend_code": "RM7K2Q",          // shown only on /me
  "account_type": "anonymous" | "google" | "email",
  "created_at": "ISO"
}
```

### Signing in with a phone number, over WhatsApp

There is no SMS. No free SMS gateway exists that does not want a card on the account, and this
project does not put a card on anything. The code goes out on WhatsApp instead, and the flow is
shaped so that it costs nothing: **the server never initiates a message.** A business may send a
free-form message only inside a 24-hour window that the person opens by messaging first; outside it,
only an approved template can be sent, and authentication templates are charged per message. So the
app gives the person a link, the person sends the word, and the reply happens inside the window they
opened (the first 1,000 service messages per business number per month are free, and a business with
no payment method still gets that allowance).

- `POST /auth/phone/start` `{ "phone": "+201041688525", "email": "you@example.com" }` → `202
  { "status": "code_sent", "channel": "email", "phone", "email": "yo***@example.com", "expires_at",
  "resend_after_seconds": 60 }`. **This is the path that works today**: the code goes to the email
  address, and `verify` creates one account carrying both the phone (the identity you sign in with)
  and the verified email (the address that received the code, and the recovery identity). The address
  is masked in the response. If the sender rejects the message the answer is `502
  email_delivery_failed` and nothing is stored.
- The sender is **Brevo's free plan**: 300 emails a day, transactional included, no card ("The Free
  plan is completely free forever. No credit card required, no time limit", Brevo's pricing help
  page), and it verifies a single sender address, so codes can go to any recipient without owning a
  domain. Resend is not usable here: without a verified domain it only delivers to your own account's
  address. Configure `BREVO_API_KEY` and `EMAIL_FROM` (the verified sender).
- Without an email or without a configured sender, the older shape still answers, and only then:
  `POST /auth/phone/start` `{ "phone": "+201041688525" }` → `202`
  ```json
  {
    "status": "awaiting_whatsapp",
    "phone": "+201041688525",
    "whatsapp_number": "+15550001111",
    "wa_link": "https://wa.me/15550001111?text=verify%20K3J...",
    "prefilled_text": "verify K3J...",
    "verify_token": "K3J...",
    "expires_at": "2026-12-13T19:10:00.000Z",
    "instructions_ar": "افتح واتساب من الزرار، وابعت الرسالة اللي مكتوبة زي ما هي. هيجيلك الرمز على نفس المحادثة."
  }
  ```
  **With no business number configured, the code comes back in the body instead** (`200`):
  ```json
  { "status": "code_undelivered", "code": "123456", "test": true, "phone": "+201041688525",
    "expires_at": "2026-12-13T19:10:00.000Z", "resend_after_seconds": 60,
    "note_ar": "مفيش رقم واتساب للأرقام لسه، فالرمز ظاهر هنا على الشاشة. الحساب حقيقي والرسايل بتتحفظ." }
  ```
  The account it creates is a **real** account - a real user row, a real session, real messages - and
  `POST /auth/phone/verify` takes that code through the same path as a delivered one. The only
  provisional thing is the delivery: the code is read off the screen instead of received. The server
  records that in `phone_verifications.delivery` (`screen` vs `whatsapp`), a column nothing else
  trusts; nothing anywhere claims a message was delivered. A sender that exists but fails is still a
  real error, and answers `502 sms_delivery_failed`.

  **Nothing is sent by this call.** The app opens `wa_link` (or copies `prefilled_text` into a chat
  with `whatsapp_number`); the person sends it. The token lives 15 minutes and is stored only as a
  hash. `503 whatsapp_not_configured` means the deployment has no business number yet - no link, no
  pending row, nothing waiting.
- The WhatsApp Cloud API webhook receives that message and replies with the code. `GET
  /whatsapp/webhook` is Meta's subscription handshake (echoes `hub.challenge` only for the configured
  `hub.verify_token`); `POST /whatsapp/webhook` is the inbound message, and it refuses any call whose
  `X-Hub-Signature-256` does not match the app secret (`401 invalid_signature`). It answers `200` to
  Meta even when nothing matched, because a non-2xx makes Meta retry for hours.
- `POST /auth/phone/verify` `{ "phone", "code", "device_id", "device_name"?, "platform"? }` → `201 { user, tokens, created: true, phone }` for a number with no account, `200` with `created: false` for one that has one. Sign-up and sign-in are the same flow.
- `POST /auth/phone/resend` `{ "phone" }` → `202` with a fresh link and token. Cooldown 60 seconds
  (`429 resend_too_soon` with `retry_after_seconds`), and the previous pending link is closed rather
  than left open.

Refusals, each meaning something different and none of them pretending:

| status | code | meaning |
| --- | --- | --- |
| `503` | `whatsapp_not_configured` | no business number on this deployment; nothing was stored |
| `409` | `code_not_delivered` | the link was never used, so no code exists yet - the person has to send the message |
| `409` | `number_mismatch` | the WhatsApp message came from a different number than the one being claimed |
| `404` | `code_not_found` | no pending verification for that number |
| `410` | `code_expired` | the code is older than 10 minutes |
| `401` | `code_rejected` | wrong code, with `attempts_left` |
| `429` | `code_attempts_exhausted` | five wrong guesses; the code is dead |
| `429` | `resend_too_soon` / `resend_limit_reached` | the cooldown, and five sends an hour |

What the server keeps, and what it never keeps: the code as a SHA-256 hash bound to the number, the
token as a hash, an attempt counter per code, and one row per verification. A number belongs to one
account at a time (`phone_numbers.phone` is the primary key). The code is never logged and never
returned by any route; only the WhatsApp reply carries it.

An account created this way is `account_type: "anonymous"` with a verified row in `phone_numbers`,
because the users table's type check does not have a `phone` value yet; the app should treat "has a
verified phone" as a real account. That is a small migration to revisit before launch.

---

## 3. Profile, username, settings

- `GET /me` → `User` plus `settings` and `counters` (`friends`, `fajr_days`, `khatma_pages`).
- `PATCH /me` → `{ display_name?, bio?, avatar_media_id?, country?, timezone? }` → `200 User`.
- `PUT /me/username` → `{ "username": "ahmed_92" }` → `200 User`.
  Rules: 3–20 chars, `^[a-z0-9_]+$`, lowercase-normalised, not reserved
  (`admin`, `ramadan`, `support`, `quran`, `ramadanplus`, … full list in `src/domain/usernames.ts`),
  not already taken. `409 conflict` when taken, `400` when invalid. Max 3 changes per 30 days.
- `GET /usernames/check?username=ahmed_92` → `{ "available": true, "reason": null }` (unauthenticated-safe, rate limited).
- `GET /me/friend-code` → `{ "friend_code": "RM7K2Q" }`; `POST /me/friend-code/rotate` → new code.
- `GET /me/settings` → `Settings`; `PATCH /me/settings` → partial update.

```json
Settings = {
  "phone_visible_to_friends": false,
  "read_receipts": true,
  "status_visibility": "friends" | "nobody",
  "notifications": {
    "prayer": true, "suhoor": true, "iftar": true, "adhkar": true, "wird": true,
    "fajr": true, "daily_deed": true, "messages": true, "gifts": true, "groups": true
  },
  "quiet_hours": { "from": "23:00", "to": "04:30", "enabled": false },
  "locale": "ar", "theme": "dark"
}
```

Phone numbers are never returned by any endpoint. `phone` exists only as a private field the
user may add, and no endpoint exposes it in v1.

---

## 4. Users, friends, blocks, reports

- `GET /users/{user_id}` → public view: `id, display_name, username, avatar_url, bio, level, badges[], is_friend, friend_request_state`.
  Never includes email, phone, settings, or points transactions.
- `GET /users/search?q=` → matches username prefix or display name (min 2 chars). Returns public views only. Blocked users are excluded both ways.
- `POST /friends/requests` → `{ "username": "..." } | { "friend_code": "..." } | { "user_id": "..." }`, optional `"message"`.
  → `201 FriendRequest`. `403 forbidden` if blocked either way, `409 conflict` if already friends or already pending.
- `GET /friends/requests?direction=incoming|outgoing` → list.
- `POST /friends/requests/{request_id}/accept` → `200 { "friend": PublicUser, "conversation_id": "..." }` (a direct conversation is created on accept).
- `POST /friends/requests/{request_id}/decline` → `204`.
- `GET /friends` → `{ items: [PublicUser], next_cursor }`.
- `DELETE /friends/{user_id}` → `204` (removes friendship; existing conversation stays but sending is blocked until re-friended).
- `POST /blocks` `{ "user_id": "..." }` → `201`; `DELETE /blocks/{user_id}` → `204`; `GET /blocks` → list.
  Blocking removes friendship, pending requests, and hides both users' statuses and messages.
- `POST /reports` → `{ "target_user_id", "target_type": "user"|"message"|"group"|"status", "target_id", "reason": "abuse"|"spam"|"harassment"|"other", "note" }` → `201 { "report_id": "...", "status": "open", "stored": true, "duplicate": false }`.
  A **message** report is accepted only from someone who can see that message; anyone else gets
  `404`, and the snapshot stored with the report is taken from the database, never from the request
  body.
  **A second report of the same target by the same person is the same report**: it answers
  `200 { "report_id": <the first one>, "status": ..., "duplicate": true }` and writes no new row.
  The first report's `reason` and `note` stand; a repeat never overwrites them. A *different*
  person reporting the same message is a new row, because "how many people reported this" is the
  number that matters. Rate limit 10 reports a day per user.
### Statuses (24 hours)

A status is one line of text or one picture that stops existing 24 hours after it is posted.
Visibility is friends only, and a block wins over a friendship in both directions.

- `POST /media` with `purpose=status` first, for an image status: the bytes are stored with a
  24-hour expiry and the response carries `expires_at`. A file uploaded without `purpose=status`
  cannot be posted as a status (`400`).
- `POST /statuses` `{ "kind": "text", "body": "..." }` (max 700 chars) or
  `{ "kind": "image", "media_id": "..." }` → `201 Status`.
  `400 validation_error` when a text status has no body or an image status has no `media_id`.
- `GET /statuses` → `{ "items": [ { "user": PublicUser, "statuses": [Status], "unseen_count": 2,
  "latest_at": "..." } ], "next_cursor": null }`. My own statuses come first, then whoever posted
  most recently. `unseen_count` counts a friend's statuses I have not marked seen; my own are
  never counted.
- `GET /statuses/{user_id}` → `{ "user": PublicUser, "items": [Status] }`, oldest first. Only if the
  owner's visibility setting admits me (see 6i): `404` otherwise, and `404` when either of us has
  blocked the other. The same rule governs `GET /statuses` and `POST /statuses/{id}/seen`, so a
  status I may not see cannot be reached, listed, or marked seen.
- `GET /statuses/{status_id}/viewers?limit=50&cursor=` → who saw one of my statuses.
  `{ "items": [ { "user": PublicUser, "seen_at": "..." } ], "next_cursor": null }`.
  - **Newest first** (`seen_at` descending, `viewer_id` descending as the tie-break). The sheet
    opens at the top, where the interesting rows are.
  - **Owner only.** Anyone else gets `404`, and an expired status gets `404` too - the sheet cannot
    be used to read somebody else's audience, and an expired status is gone.
  - `limit` defaults to 50 and is capped at 200. `next_cursor` is a keyset cursor on
    `(seen_at, viewer_id)`, so a view arriving while somebody pages cannot make a row repeat or
    vanish. A cursor this route did not make is `400`.
  - The owner is never listed, even if their own view was recorded.
- `POST /statuses/{status_id}/seen` → `204`. Idempotent; a second call changes nothing. Looking at
  my own status is allowed and does not count me as a viewer.
- `DELETE /statuses/{status_id}` → `204` (own only, `404` otherwise). Deletes the row and, for an
  image status, the file behind it, freeing the quota immediately.

`Status` = `{ id, user_id, kind: "text"|"image", body, media_id, media_url, created_at, expires_at,
seen, seen_count }`. `expires_at` is always `created_at + 24h`, written on the row at creation.

Expiry is a comparison on every read, so a status disappears on time even if the cleanup never
runs. A daily cron (`0 3 * * *`) deletes expired rows and their media rows; the bytes themselves
are already gone because KV holds them with a 24-hour TTL.

---

### The app's error log

The app keeps a bounded queue of its own failures on the phone and posts it here, in one envelope.

- `POST /errors` — no authentication required; a bearer token is used when it is present and valid
  to attach the account, and an expired one does not refuse the row.
  Headers: `Content-Type: application/json`, `X-Error-Client: ramadan-plus-android`,
  `X-Error-Install: <random per install>`.
  ```json
  {
    "client": "ramadan-plus-android",
    "install": "b1f0…-uuid",
    "device": "android 14 (sdk 34) · samsung SM-A155F · app 0.9",
    "events": [
      {"at": 1765572000000, "kind": "playback", "message": "…", "count": 3, "detail": "surah=2 ayah=255 …"}
    ]
  }
  ```
  Each event becomes one row. `kind` and `message` are stored verbatim (they are the app's row
  identity, `kind + "|" + message`), `count` is stored in `occurrence_count` because it is the app's
  collapse of repeats and the only record of how often something failed, `install` in `install_id`,
  and `at` in `client_ts` (as an ISO time) and echoed back as sent.

  → `202`
  ```json
  {
    "accepted": 2, "duplicates": 0, "coerced": 0, "dropped": 0,
    "ids": ["row-7f3a", "row-9c1b"],
    "ack": [
      {"id": "row-7f3a", "signature": "playback|…", "at": 1765572000000}
    ]
  }
  ```
  **The app must drop only the rows listed in `ack`, never a whole 2xx.** `ack[].id` is the event's
  own `id` when it sent one, echoed verbatim, because that is what the app matches on; `signature`
  is the fallback handle for a build that sends no id. `ack` carries one entry per
  row the server now holds, including a row that was already stored from an earlier attempt
  (`duplicates`), so a lost response costs nothing. `id` is the client's own id when it sent one and
  the `kind|message` signature otherwise.

  `coerced` counts the stored rows whose `kind` was missing and had to be stored as `other`; those
  rows are still stored, and are flagged in `ack`. `accepted` means stored, not well formed.

  Limits: 200 rows and 128 KB a request, 30 requests an hour per address, 5,000 rows a day in total.
  Past the daily cap the answer is still `202` with `"reason": "daily_cap"` and nothing stored, so
  the phone keeps its rows. An envelope whose events carry neither a message nor a detail is a
  `400` — the rows stay on the phone rather than being deleted for nothing.

  The three earlier shapes (a bare array, `{ "items": [...] }`, one row object) still work, and their
  rows come back with their `client_id`.

- `GET /errors?limit=&kind=&since=` → `{ items, by_kind, limit }`, newest first, with `by_kind`
  carrying rows, total hits (`SUM(occurrence_count)`) and distinct installs. Developer side only: it
  needs the self-heal service token (`SELF_HEAL_TOKEN`), and no app holds it.

### A database over its budget

When D1 refuses a query because it is momentarily over its ten-second resource budget, the answer is
`503` with `{ "error": { "code": "database_busy", "retry_after_seconds": 2, "retryable": true } }`
and a `Retry-After: 2` header, never a `500`. Proven at 800 and 1,200 simultaneous connections; see
`docs/TEST_REPORT.md`. The client should back off and retry, not show an error.

## 5. Groups

- `POST /groups` `{ "name", "description"?, "avatar_media_id"?, "visibility": "private" }` → `201 Group` (creator is `owner`; a `join_code` and the group conversation are created).
- `GET /groups` → my groups with `member_count`, `my_role`, `last_message_at`.
- `GET /groups/{group_id}` → `Group` (members only).
- `PATCH /groups/{group_id}` `{ name?, description?, avatar_media_id?, join_code_rotate?: true }` → admin/owner only.
  All four are optional and independent; only the fields present change. `description` is capped at
  300 characters and an empty string clears it. `join_code_rotate: true` issues a new join code in
  the same statement, so the old one stops working at the same moment. Returns the full `Group`.
- `POST /groups/{group_id}/invites/reset` → `200 { "group_id", "join_code", "rotated_at" }`.
  Owner or admin only; a plain member gets `403`, a non-member `404`. Issues a new 6-character join
  code and kills the old one in the same `UPDATE`, so there is no window where both work. The
  returned code is the one to show on the invite screen. This is the dedicated route; the
  `join_code_rotate` field above does the same thing inside a rename.
- `POST /groups/join` `{ "join_code": "..." }` → `200 Group`; `409` if already a member.
- `GET /groups/invites` → the invites addressed to me that I have not answered:
  `{ "items": [{ "id", "group": { "id", "name", "avatar_url", "member_count" },
  "inviter": { "id", "display_name", "avatar_url" }, "created_at" }], "next_cursor": null }`.
  Newest first, answered invites gone from the list. This is the list a client reads before
  `POST /groups/invites/{invite_id}/accept`; a notification is not a place to read state from.
- `POST /groups/{group_id}/invites` `{ "user_ids": ["..."] }` → `201 { "created": ["invite_id", ...] }`
  (invites appear as `group_invite` notifications; invited user accepts with
  `POST /groups/invites/{invite_id}/accept`).
  The request is all-or-nothing: every id is checked before any invite is written, so a
  `201` always means every named person was invited. Refusals:
  `403 forbidden` when a target is not an accepted friend of the sender ("You can only invite
  accepted friends."), `409 conflict` when a target is already a member ("That person is
  already in the group.") or already has a pending invite ("That person already has a pending
  invite."). Never treat a `201` with an empty `created` as "invited".
- `GET /groups/{group_id}/members?cursor=` → members with `role`, `joined_at`, `points`, and
  `permissions`: an object for an `admin`, `null` for the owner and for a plain member.
- `PATCH /groups/{group_id}/members/{user_id}` `{ "role": "admin"|"member", "permissions"?: {...} }` → owner only.
  `permissions` is only read when promoting, and answers
  `{ "user_id", "role", "permissions": { ... } | null }`.
- `GET /groups/{group_id}` also carries `my_permissions`: the four booleans for the caller, so a
  client does not have to infer what it may do from `my_role`.

### The caller's rights on a conversation

Every group conversation carries `group_permissions`, on `GET /conversations` rows and on
`GET /conversations/{id}` alike, so the thread screen can disable the composer without a second call
to `GET /groups/{id}`:

```json
"group_permissions": {
  "my_role": "owner" | "admin" | "member",
  "members_can_send": true, "members_can_edit_info": false,
  "members_can_add_members": true, "members_can_invite_by_link": false,
  "can_send_messages": true, "can_edit_info": false,
  "can_add_members": true, "can_invite_by_link": false
}
```

The `members_can_*` fields are the group's raw switches. The `can_*` fields are the caller's
effective rights, already resolved through all three layers, and they are what the client should
read: `can_send_messages` answers "may this person post in this conversation right now", with the
owner always true, an admin following their stored rights, and a member following the group switch.

In a direct chat `group_permissions` is `null`: there is no group, no roles and nothing to resolve.
It is never absent and never an empty object, so `if (conversation.group_permissions?.can_send_messages
=== false)` is the whole client-side check.

### Group switches: what a plain member may do

Four switches on the group, WhatsApp's model, both layers enforced on the routes that name them.
Three of the four default to `true` and `members_can_invite_by_link` defaults to `false`, so a
group that never opens the screen behaves as it always did, with one exception worth knowing: before these existed, only the owner and admins could edit a group's
info. With `members_can_edit_info` on by default, members may now do that, which is WhatsApp's
behaviour; `members_can_invite_by_link` stays off, so the link remains admins-only. Set either
switch to restore whichever rule a group wants.

| Switch | Default | What it gates for a plain member, and the refusal |
| --- | --- | --- |
| `members_can_send` | `true` | `POST /conversations/{id}/messages` in the group conversation: `403` ("Only admins can send messages in this group."). Reading is unaffected. |
| `members_can_edit_info` | `true` | `PATCH /groups/{id}` for name, description, avatar: `403` ("Only admins can edit this group's info.") |
| `members_can_add_members` | `true` | `POST /groups/{id}/invites`: `403` ("Only admins can add members to this group.") |
| `members_can_invite_by_link` | **`false`** | `POST /groups/{id}/invites/reset`: `403` ("Only admins can use this group's invite link.") The link is an admin thing, as it is in WhatsApp: a member cannot reset it or hand out a new one unless the owner opens it up. |

The switches themselves are not a member's to change: `PATCH /groups/{id}` with any of the four
answers `403` ("Only the owner or an admin can change this group's permissions.") even when
`members_can_edit_info` is on, because otherwise a member could grant themselves the power.

`GET /groups/{id}` returns all four as booleans, plus `my_role` and `my_permissions`, so a composer
can disable itself for a member who may not post. The owner is never limited by either layer.

### Pinned messages

Up to four live pins per conversation. Each pin carries its own expiry; the banner reads the live
ones.

- `POST /conversations/{id}/pins` `{ "message_id": "...", "duration_seconds"?: 604800 }` →
  `201 {"conversation_id","message_id","pinned_at","expires_at"}`.
  `duration_seconds` is `0` (until unpinned), `86400` (24 hours), `604800` (7 days, the default when
  omitted) or `2592000` (30 days); anything else is `400`. Pinning the same message again replaces
  its pin and its expiry rather than adding a second.
  A fifth live pin → `409` ("A chat can hold 4 pinned messages. Unpin one first."). The oldest is
  never pushed out silently: the client has to unpin something.
  A message that does not exist, was deleted, or has already disappeared → `404`.
- `GET /conversations/{id}/pins` → `{"items":[{"message": Message, "pinned_at", "expires_at", "pinned_by"}],"limit":4,"next_cursor":null}`,
  newest pin first. A pin whose message has disappeared or been deleted drops out rather than
  showing as an empty card.
- `DELETE /conversations/{id}/pins/{message_id}` → `204`.
- `GET /conversations/{id}` also carries `pins` in the same shape, so opening a chat fills the
  banner without a second call.

Who may pin: any member of a direct chat; in a group, the owner or an admin with `can_edit_info`,
because the banner is for everyone. A plain member gets `403` ("Only the owner or an admin can pin a
message in this group."). Unpinning follows the same rule. A pin whose `expires_at` has passed is
gone from the banner, and the 03:00 UTC cron deletes the row.

Every pin and unpin emits a `conversation.pins` event to the conversation members with
`{conversation_id, message_id, pinned}`.

### Disappearing messages

A per-group timer, `disappearing_seconds`, default `0` (off). The only accepted values are `0`,
`86400` (24 hours), `604800` (7 days) and `7776000` (90 days); anything else is `400
validation_failed` rather than silently rounded. Set it with `PATCH /groups/{id}
{"disappearing_seconds": 86400}` (owner, or admin with `can_edit_info`); `GET /groups/{id}` returns
it.

A message takes the timer that was in force when it was sent, frozen onto the message as
`expires_at` and returned on every message. Changing the group's timer later does not reach back:
it neither resurrects old messages nor kills ones already sent. `expires_at` is `null` when the
message does not disappear.

Once `expires_at` has passed the message is gone from every read: the thread
(`GET /conversations/{id}/messages`), search (`GET /conversations/{id}/search`), the `last_message`
of a conversation row, and the unread count. It is not returned as a tombstone and its text is not
searchable. A client showing a countdown reads `expires_at`, not the group's current setting.

The 03:00 UTC cron deletes expired message rows and their media, so nothing accumulates; reads
already hide them before that runs.

### Join requests

A per-group flag, `join_requests_enabled`, default `false`: a valid join code puts you in at once,
exactly as before. With the flag on, the same code files a request instead of adding you.

- `POST /groups/join` `{ "join_code": "..." }` with the flag on → `201 {"status":"pending","request_id":"...","group":{"id","name"},"created_at"}`.
  Asking again while a request is waiting → `200` with the same `request_id`, never a second request.
  Already a member → `409` ("Already a member."), as before.
- `GET /groups/{id}/join-requests` → `{"items":[{"id","user":{"user_id","display_name","avatar_url"},"created_at"}],"next_cursor":null}`,
  oldest first, pending only. Whoever may add members may read it: the owner, an admin with
  `can_add_members`, or a member while `members_can_add_members` is on. Otherwise `403`, and a
  non-member `404`.
- `POST /groups/{id}/join-requests/{request_id}/approve` → `200 {"request_id","status":"approved","user","approved_by","system_message_id","member_count"}`.
  Adds the member and their conversation membership, and writes the system line.
- `POST /groups/{id}/join-requests/{request_id}/reject` → `200 {"request_id","status":"rejected","user"}`.
  Nothing is written to the chat. A rejected person may ask again; an answered request answers `409`
  ("That request has already been answered.").

The system line is an ordinary message in the group conversation with `type: "system"`, `body: null`,
`sender` all null with `deleted: true`, and the facts in `metadata`:

```json
{ "kind": "member_joined", "via": "join_request",
  "user": { "user_id", "display_name", "avatar_url" },
  "approved_by": { "user_id", "display_name", "avatar_url" } }
```

It arrives through the same `message.new` socket event and the same paging as any other message. The
client renders it from `metadata.kind` and ignores the sender block. An owner or admin who is told
about a new request gets a `group.join_request` notification with `{group_id, request_id, user}`.

### Admin permissions

Four rights, stored per admin in `group_admin_rights`. The owner is never listed and always has all
four. A right left out of a promotion keeps its previous value, and a first promotion with no
`permissions` at all grants all four, which is exactly what an admin could do before this existed.
Demoting to `member` deletes the rights row, so a later promotion starts clean.

| Right | Default | What it gates, and the answer without it |
| --- | --- | --- |
| `can_send_messages` | `true` | `POST /conversations/{id}/messages` in the group conversation: `403 forbidden` ("This admin does not have the send-messages permission in this group."). Reading, reacting and receipts are unaffected. Plain members are not affected by this right at all. |
| `can_edit_info` | `true` | `PATCH /groups/{id}` (name, description, avatar): `403 forbidden` ("This admin does not have that permission in this group."). |
| `can_add_members` | `true` | `POST /groups/{id}/invites`: `403`. Plain members may still invite, as before. |
| `can_invite_by_link` | `true` | `POST /groups/{id}/invites/reset`: `403`. |

The owner passes every check. A plain member is refused on the admin-only routes with `403`, and a
non-member gets `404` from all of them, so the routes never confirm that a group exists.
- `DELETE /groups/{group_id}/members/{user_id}` → kick (admin; admins cannot kick the owner).
- `POST /groups/{group_id}/leave` → `204` (owner must transfer ownership or delete first).
- `DELETE /groups/{group_id}` → owner only, `204`.
- `POST /groups/{group_id}/reminders` `{ "text", "scheduled_at", "repeat": "none"|"daily" }` → admin only.
- `GET /groups/{group_id}/leaderboard` → members ordered by points earned inside the group window.
- `GET /groups/{group_id}/challenges` → `{ "items": [Challenge & { "participant_count", "joined" }], "next_cursor": null }`
  for any member, newest first. `joined` is whether the caller is a participant, so one call draws
  the whole challenges screen. A non-member gets `404`, not an empty list.
- `POST /groups/{group_id}/challenges` `{ "title", "description", "target_type": "quran_pages"|"fajr_days"|"deeds"|"adhkar", "target_value", "starts_at", "ends_at" }` → `201 Challenge` (admin).
- `POST /challenges/{challenge_id}/join` → `201`; `GET /challenges/{challenge_id}` → progress of all participants.
- Group khatma: `POST /groups/{group_id}/khatma` `{ "pages_per_member"?: number }` → splits the 604 pages across members and returns each member's range; `GET /groups/{group_id}/khatma` → progress.

---

## 6. RAMADAN CHAT

### Conversations

- `POST /conversations/direct` `{ "user_id": "..." }` **or** `{ "phone": "+20..." }` → `200 Conversation`
  (idempotent). **Friendship is not required**: knowing somebody's number is enough to start a chat,
  the way WhatsApp works, and a block is the control that stops it (`403`). Friendship stays a
  separate label and filter, so the client has no control that means nothing. A phone number that no
  verified account owns answers `404`, the same as a blocked one, so the route cannot be used to
  learn who is on the app.
- **A chat with yourself works.** `{ "phone": "<your own number>" }` (or your own `user_id`) returns a
  real direct conversation with one member, `peer.is_self: true`, and messages sent in it persist and
  reach your other sessions - that is what "message your own number" means.
- `POST /users/lookup` `{ "phone": "+20..." }` → `200 { "user_id", "display_name", "is_self",
  "is_friend" }` for an exact match on a verified number, `404` when nobody owns it. Exact match only,
  no prefix or partial search, so it cannot be walked to enumerate numbers.
- `POST /contacts/match` `{ "phones": ["+20...", ...] }` → which of an address book's numbers have
  accounts. Up to **300 numbers per call**, and **6 calls a minute per user** (a ceiling of 1,800
  numbers a minute: one sync for a full address book, room for a re-sync and retries, and still far
  too slow to walk a number space). Plain numbers, never hashes - a SHA-256 of an E.164 number is
  reversible by enumerating the number space, and the client holds the plain number anyway.
  ```json
  {
    "checked": 3,
    "matched": 2,
    "matches": [
      { "phone": "+201041688525", "user_id": "usr_...", "display_name": "أحمد",
        "is_self": false, "is_friend": true }
    ],
    "rejected": [{ "index": 1, "reason": "not_e164" }],
    "rejected_count": 1
  }
  ```
  - Each entry is validated on its own against `^\+[1-9]\d{7,14}$`. A bad entry is listed in
    `rejected` by its index in the submitted array and the rest of the call still answers; only an
    empty list or more than 300 numbers fails the whole request with `400`.
  - `matches` follows the order of the request, so the client can map back by position.
  - A number nobody owns is **absent** from `matches`, never a null row and never an error. A blocked
    pair answers the same way, exactly as `POST /users/lookup` does.
  - A duplicate number is not an error: it is checked once and `checked` counts distinct numbers.
  - A suspended account never matches. Your own number matches you, with `is_self: true`.
- `POST /conversations/group` `{ "group_id": "..." }` → `200 Conversation` (members only).
- `POST /conversations/direct` `{ "user_id": "..." }` or `{ "phone": "+20..." }` → `200 Conversation`.
  **Who may open one:** yourself (always), a friend, somebody you already have a conversation with
  (so an old thread still opens after an unfriend), or somebody you share a group with. Anything else
  is `403 not_connected` with an Arabic sentence. Knowing a number is not enough - this is a family
  and friends app, not a directory, and without this check any new account could open a thread with
  anybody and start sending.

- `GET /conversations?cursor=` → list ordered by `last_message_at` desc, each with `last_message` (trimmed), `unread_count`, `peer` (for direct) or `group` (for group).
- `GET /conversations/{conversation_id}` → `Conversation` with members.
- `GET /conversations/{conversation_id}/messages?cursor=&limit=50` → newest first; `cursor` pages backwards in time. The answer carries `has_more`.
- `GET /conversations/{conversation_id}/messages?since_seq=N&limit=50` → **catch-up after a dropped
  socket**: every message after sequence `N`, **oldest first**, with `has_more` and `last_seq`. Pass
  the `last_seq` you received as the next `since_seq` until `has_more` is false. A client that wakes
  up with a new socket asks this once instead of re-fetching a page and sorting it, which is where a
  duplicate or a skipped message hides. `since_seq` that is not a number is `400`.
- `GET /conversations/{conversation_id}/search?q=` → full-text search inside that conversation (FTS5), members only.

```json
Conversation = {
  "id": "string", "type": "direct" | "group", "group_id": "string" | null,
  "peer": PublicUser | null, "group": { "id", "name", "avatar_url" } | null,
  "members": [{ "user_id", "display_name", "avatar_url", "role" }],
  "last_message": Message | null, "unread_count": 0,
  "my_last_read_seq": 41, "created_at": "ISO"
}
```

### Messages

`POST /conversations/{conversation_id}/messages`

```json
{
  "client_id": "uuid-v4 from the app, idempotency key",
  "type": "text" | "image" | "video" | "image_once" | "video_once" | "voice" | "sticker" | "document" | "gift" | "card" | "achievement" | "quran_position" | "khatma_share",
  "body": "text for type=text",
  "media_id": "string for image/voice/sticker",
  "metadata": { "any": "type specific" },
  "reply_to_message_id": "string | null",
  "mentions": ["user_id", "..."],
  "view_once": true
}
```

`image_once` and `video_once` are the sealed forms of `image` and `video`: the server sets
`view_once` for them, stores `type` exactly as sent so the thread's bubble kind reads back correctly,
and refuses a once-type wrapped around the other kind of file with `422 view_once_type_mismatch`.
`POST /v1/media` accepts the same two as `kind` and seals the file at upload, so a client that prefers
one field to two does not have to send `view_once` anywhere. Both spellings work at once. The full
view-once contract is section 6d and `docs/VIEW_ONCE.md`.
`mentions` is optional and may be omitted. Each id must be a member of the conversation at send
time; an id that is not a member is dropped rather than rejecting the send, so a stale picker can
never fail a message. At most 50 ids are accepted and the first 20 are kept, with duplicates
collapsed. The response's `mentions` is what was actually kept.
→ `201 Message`. Sending the same `client_id` twice returns the first message with `200` (never a duplicate).
`body` is trimmed before it is stored, and a `text` message whose body is empty or only
whitespace is refused with `400 validation_failed` (`fields.body`), not stored.

`Message`:
```json
{
  "id": "string", "conversation_id": "string", "seq": 42,
  "sender": { "user_id", "display_name", "avatar_url" },
  "type": "text", "body": "...", "media": Media | null, "metadata": {},
  "reply_to_message_id": null,
  "mentions": ["user_id", "..."],
  "mention_users": [{ "user_id": "...", "display_name": "مريم", "avatar_url": null }],
  "reactions": [{ "emoji": "🤲", "count": 1, "mine": false }],
  "state": "sent" | "delivered" | "read",
  "created_at": "ISO", "edited_at": null, "deleted_at": null
}
```

`seq` is a per-conversation, gap-free, server-assigned integer. Order by `seq`, never by clock.

`mentions` is always an array, empty when nobody is mentioned. The ids are stored with the message,
so a rename never breaks a mention; `mention_users` carries the names as they are now, resolved at
read time. Both fields appear on every message the server returns: the thread, search results, the
`last_message` of a conversation row, the send response, and the `message.new` socket event. An id
whose account is gone keeps its place with `display_name: null`.

- `PATCH /conversations/{conversation_id}/settings`

```json
{ "muted": true, "archived": false, "pinned": true }
```

  → `200 { "conversation_id": "...", "muted": true, "archived": false, "pinned": true }`

  Three optional boolean fields, and nothing else. Exact meaning of each case:

  | What the client sends | What happens |
  | --- | --- |
  | field left out | that setting keeps its current value, untouched |
  | `"pinned": true` | pinned now; pinning an already pinned conversation keeps its original pin time |
  | `"pinned": false` | **unpins.** `false` clears the setting; it is never ignored |
  | `"pinned": null` | `400 validation_failed` with `fields.pinned`. `null` is not accepted: it is not a boolean, so the request is refused rather than silently treated as "keep" or as "clear" |
  | `{}` (empty body) | `200`, all three unchanged |

  So: omit to leave alone, `false` to clear, `true` to set. There is no null case to handle.
  My own view of the conversation only, in one call because the long-press menu sets the three
  together. Members only (`404` otherwise). Always answers with all three as booleans, never null.
  The same three booleans are on every row of `GET /conversations` and on `GET /conversations/{id}`.
- `GET /conversations?archived=1` → only the conversations I archived; `?include_archived=1` → both.
  Without either, archived conversations are left out. A conversation I hid is out of all three
  until a message newer than the moment I hid it arrives.
- `DELETE /conversations/{conversation_id}` → `204`. "Delete for me" only: it sets `hidden_at` on my
  own membership row. The messages are kept for everyone, the other person sees nothing change, and
  the thread comes back to my list when a new message arrives. Nothing is deleted for everyone.
- `POST /conversations/{conversation_id}/unread` → `200 { "conversation_id", "unread_count" }`. Moves
  my read cursor back one message, so the count the app already draws is 1 and reading it again
  clears it.
- `PUT /messages/{message_id}/reactions` `{ "emoji": "🤲" }` → `200 { "message_id", "reactions" }`.
  One reaction per person: a second emoji replaces the first. `DELETE /messages/{message_id}/reactions`
  removes mine and answers the same shape.
- `POST /conversations/{conversation_id}/read` `{ "up_to_seq": 42 }` → `204`. Marks read and emits receipts to the sender if `read_receipts` is on.
- `POST /conversations/{conversation_id}/delivered` `{ "message_ids": ["..."] }` → `204`.
- `DELETE /messages/{message_id}` → soft delete, own message only, within 24h; body is cleared and `deleted_at` set.
- `POST /conversations/{conversation_id}/typing` `{ "state": "start"|"stop" }` → `204` (rate limited to 1 per 3s).

Permissions enforced server-side, all covered by tests:
1. Sending in a direct conversation requires an accepted friendship that is not blocked in either direction.
2. Sending in a group conversation requires current group membership.
3. Reading a conversation requires membership; a non-member gets `404`, never `403` with details.
4. A message can only be deleted by its sender.
5. Group admins cannot read a direct conversation they are not part of.

### GET /search/messages  (search across every conversation)

`GET /search/messages?q=&limit=20&cursor=` → `{"items":[...],"next_cursor":null}`

Searches the message text of every conversation the caller is a member of, in one call, which is
the question somebody has when they remember a word and not which chat it was in. Same FTS5 index
as the per-conversation search (`messages_fts` over `messages.body`, kept in step by triggers), so
no index change was needed.

Each item is a full `Message`, identical to the one the thread returns so one row model renders
both, with two extra keys:

```json
{ "...Message fields": "...",
  "conversation": { "id": "...", "type": "direct" | "group", "name": "مريم" | "مجموعة", "avatar_url": null },
  "snippet": "نتكلم عن [الصبر] اليوم" }
```

- `q` is required to be at least 2 characters; shorter answers `{"items":[]}` rather than a 400.
- `limit` defaults to 20, maximum 50.
- `cursor` is `next_cursor` from the previous page; results are newest first by message time.
- `conversation.name` is the group's name for a group and the other person's display name for a
  direct chat.
- `snippet` is the message body with the matched words in square brackets and an ellipsis where the
  text was cut. It is `null` if the index cannot produce one.

Membership is the filter, not a post-check: the query joins `conversation_members` for the caller,
so a conversation they left, were removed from, or were never in is not searched and cannot appear.
A message past its group's disappearing timer is not a hit, and a deleted message is not a hit.
Rate limited to 20 a minute per person.

### Media

- `POST /media` — `multipart/form-data` with `file`, plus `kind=image|voice|sticker`, and
  optionally `purpose=message|status` (default `message`). `purpose=status` gives the file a
  24-hour life and returns `expires_at`; that is the only kind of file a status can be built on.
  Limits: image 8 MB (`image/jpeg`, `image/png`, `image/webp`), voice 5 MB (`audio/m4a`, `audio/aac`, `audio/mpeg`, `audio/ogg`), sticker 1 MB (`image/webp`, `image/png`).
  Server verifies the real content type from magic bytes, not the client's header.
  → `201 Media { id, kind, mime_type, byte_size, width, height, duration_ms, url, created_at, expires_at }`
  (`expires_at` is `null` unless the upload carried `purpose=status`).
- `DELETE /media/{media_id}` → `204`, owner only. Refused with `409` while a message points at it
  (delete the message first), and it clears any profile or group avatar that referenced it in the
  same transaction. This is the only way a person reclaims quota.
- `GET /media/{media_id}` → `302` to a short-lived signed URL (5 min), or the bytes directly.
  Authorization: owner, a member of a conversation that contains a message referencing it, anyone
  signed in for a user avatar, or a member of the group for a group avatar. A removed group member
  loses the group avatar in the same request that removes them from the roster.
- Media over the limit: `413`. Wrong type: `415`. Daily quota exceeded: `429`.
  **Per-account quota**: 200 files and 20 MB in total, both freed by `DELETE /media/{id}`; over
  either, an upload answers `413` with the number that was hit. The project has 1 GB of KV on the
  free plan, so the cap is per person, not per request.
  **A profile picture, in three calls** (no endpoint was missing):
  1. `POST /media` with `kind=image` and the file → `201 { id, url, ... }`.
  2. `PATCH /me { "avatar_media_id": "<id>" }` → the profile now carries `avatar_url`. A group
     picture is the same call on `/groups/{id}` (admin or owner).
  3. To change it, upload the new one and patch the id again, then `DELETE /media/{old_id}` to get
     the quota back. `PATCH /me { "avatar_media_id": null }` clears it without deleting the file.

### The name an account starts with

`POST /auth/anonymous` takes an optional `display_name` (1-60 characters, no control characters). The
app collects the person's name during setup, so it sends it there and the account is named from the
first second - no second request to remember, and no window where the name on file is the guest label.

`POST /groups` and `POST /groups/join` also take an optional `display_name`, and adopt it **only when
the account is still carrying the generated guest label** - a name somebody chose is never
overwritten. That is the second door the name can come through, so creating a family or joining one
with a code cannot leave the owner or the member as `ضيف xcQ`.

`display_name_is_default` is on `/me`, on every member in `GET /groups/{id}/members`, and on every
message's `sender`, so a screen can draw its own Arabic fallback instead of a name nobody chose.

`/me` carries `display_name_is_default`: `true` while the name is the one the server generated
(`ضيف xcQ`), `false` once the person chose it, by sign-in or by `PATCH /me { display_name }`. **This is
the flag that fixes "the name turns into ضيف after the first message":** an app that finds it `true`
should send the name it already has instead of leaving the guest label on every message it writes.

### Export and import: `GET /v1/me/export`, `POST /v1/me/import`

The same document `GET /v1/backup` produces, plus the points that earned the balance. Works for a
guest account with a device token exactly as it does for an email account.

```json
GET /v1/me/export →
{ "schema_version": 1, "exported_at": "…",
  "account": { "display_name": "…", "username": "…", "bio": null, "country": null, "timezone": "Africa/Cairo", … },
  "settings": { … }, "phones": [], "devices": [ … ],
  "progress": { "quran": {…}, "khatma": {…}, "fajr": [{"date": "…"}], "deeds": [{"date": "…", "deed_id": "deed-07", "completed_at": "…"}] },
  "bookmarks": [ … ], "notes": [ … ],
  "counts": { "friends": 0, "groups": 0 },
  "earned": { "points": 45, "level": 1, "badges": 2, "titles": 0, "frames": 0, "certificates": 0 },
  "points": { "balance": 45, "level": 1,
              "events": [{ "kind": "daily_deed", "source_id": "2026-12-18:deed-33", "amount": 15, "created_at": "…" }] } }
```

`POST /v1/me/import` takes that file back, with the same merge rules as `POST /backup/restore`
(`?mode=merge` by default, `?mode=replace` to rebuild the worship rows first), and returns the restore
report plus what the points did:

```json
200 { "mode": "merge", "restored": { "quran": {…}, "bookmarks": {…}, … },
      "ignored": ["account", "phones", "devices", "points", …],
      "points": { "replayed": 2, "already_there": 0, "refused": 0, "balance": 20, "level": 1,
                  "level_name_ar": "بداية الطريق" }, "at": "…" }
```

**The points half is a replay, not a copy.** Each event in the file is awarded again through the same
table and the same `(user, kind, source_id)` uniqueness the live app uses: importing the same file
twice awards nothing twice (`already_there`), and a balance typed into the file buys nothing - the
worst a forged file can do is claim an event, and the server decides what that event is worth. An
unknown `kind` is counted in `refused` instead of failing the whole import.

### One person, several phones

**The identity is `user.id`.** It is issued at sign-in, it is the same number on every device, and
nothing else identifies a person. A `device_id` is a label the app sends so the server can address
one installation for push and sessions - it is never an identity, and no route looks an account up
by it. Every authenticated call carries a token for that `user.id`.

`GET /v1/sync` returns it first, so a fresh install can say who it is instead of guessing:

```json
"identity": { "user_id": "01MA…", "account_type": "email", "email": "…", "username": "salem_22",
              "display_name": "سالم" }
```

**Getting the second phone onto the same account.** Guest sign-in creates an account with no way in
from anywhere else - its only handle is the device it started on. `POST /v1/auth/upgrade`
(authenticated) puts an email and a password on **the same user id**, so nothing is lost and the new
phone can sign in:

```json
POST /v1/auth/upgrade   { "email": "…", "password": "…", "display_name": "سالم"? }
200 { "user": { … }, "recovery_code": "ABCD-EFGH-JKMN" }
```
Then on the new phone: `POST /v1/auth/email/login { email, password, device_id, platform }` → the same
`user.id`, a second row in `GET /v1/auth/devices`, and its own token. `POST /v1/auth/upgrade` answers
`409` if the account already signs in with an email or Google, or if that email belongs to somebody
else. The recovery code is issued here for the same reason it is at registration: with no mail
provider, it is the only way back in if the password is lost.

**Merging after a week offline.** The rule is one line: **the server owns totals; a phone owns events.**
A phone that was offline pushes its backlog with `POST /v1/sync` and then reads `GET /v1/sync`.

- An event that the account already has comes back `duplicate: true` with `points_awarded: 0`; the
  phone treats that as success, because the work is recorded either way.
- An event the account did not have is applied, and the balance in the same response is the truth to
  show. A phone never sends a balance, so a stale local number cannot overwrite a real one.
- Pushing the same backlog twice changes nothing: the award's source is the event's own facts, not
  the client's id.
- Nothing is deleted by a push. A phone with an empty local state is an empty phone, not a reset.

`GET /v1/sync` is the one read a fresh install needs - identity, points, level, settings, Quran
position and bookmarks, khatma, the fajr days and streak, today's deeds, rewards - and the write side
is `POST /v1/sync`. No install needs ten calls.

### Writing progress up: `POST /v1/sync`

The read half (`GET /v1/sync`) already existed. This is the write half: the state a phone has been
keeping on its own, sent up in one call, with the account's token.

```json
POST /v1/sync
{ "events": [
  { "client_id": "…", "kind": "daily_deed",     "date": "2026-12-18", "deed_id": "deed-33" },
  { "client_id": "…", "kind": "fajr_record",    "date": "2026-12-18" },
  { "client_id": "…", "kind": "quran_page",     "date": "2026-12-18", "page": 42 },
  { "client_id": "…", "kind": "morning_adhkar", "date": "2026-12-18" },
  { "client_id": "…", "kind": "evening_adhkar", "date": "2026-12-18" },
  { "client_id": "…", "kind": "wird_complete",  "date": "2026-12-18" },
  { "client_id": "…", "kind": "tasbih_daily",   "date": "2026-12-18" }
] }
```

**A client never sends points.** It names what happened; the server decides what it is worth from its
own table (`quran_page` 5, `morning_adhkar`/`evening_adhkar` 10, `daily_deed` 15, `wird_complete` 20,
`fajr_record` 25, `tasbih_daily` 5). An `amount` or `points` field in the body is ignored.

**The same action cannot be counted twice.** Each award's source is built from the event's own facts -
`{date}:{deed_id}`, `{date}:{page}`, `{date}:{kind}` - and never from the client's id, so a replay is
the same award however many times the phone sends it and whatever `client_id` it makes up next. The
unique index on `(user_id, kind, source_id)` is what enforces it, not the order the requests arrive in.

```json
200 { "applied": [{ "client_id": "…", "kind": "daily_deed", "source_id": "2026-12-18:deed-33",
                    "points_awarded": 15, "duplicate": false }],
      "refused": [{ "client_id": "…", "kind": "daily_deed", "reason": "not_assigned" }],
      "points_awarded": 15, "balance": 15, "level": 1, "level_name_ar": "بداية الطريق",
      "badges_unlocked": [], "synced_at": "2026-12-18T15:20:00.000Z", "point_values": { … } }
```

One bad event does not lose the others: `refused` says which and why (`not_assigned`,
`deed_id_required`, `page_required`, `future_date`). A `kind` outside the list is a `400`. Without a
token the call is `401` - and so is every write in the app; the per-feature routes
(`POST /daily/{id}/complete`, `POST /fajr/records`, `POST /points/events`, `POST /groups/{id}/khatma/read`)
stay, and this is the one call that does all of them at once.

### The username

One unique handle per account, stored lowercase so uniqueness does not depend on how it was typed.
Nullable: every account that existed before this keeps `username: null` until it picks one.

- `PATCH /me { "username": "abd_ullah_7" }` and `PUT /me/username { "username": "…" }` are the same
  door, one implementation. `200` returns the full `/me`.
- Rules: 3-20 characters, `a-z0-9_` only, not all digits, and not a reserved word (`admin`,
  `support`, `ramadan`, `quran`, `allah`, `sheikh`, … - the list lives in `domain/usernames.ts`).
- A rule that is broken answers **400** `error.code: "username_invalid"` with an Arabic sentence in
  `error.message`, the same sentence in `error.fields.username`, and `error.reason`
  (`pattern` | `reserved`) for the app to branch on.
- A name somebody already holds answers **409** `error.code: "conflict"`, `error.reason: "taken"`,
  and the Arabic sentence «الاسم ده متاخد. جرّب اسم تاني.» The unique index is the real judge, so two
  claims in the same instant produce one winner and one 409, never two owners.
- Three changes a month: past that, **403** `username_change_limit`.
- `GET /usernames/{name}/available` → `{ "username": "salim_9", "available": true, "reason": null }`.
  Case-insensitive, no account and unauthenticated, and the answer carries **only** the name, the yes
  or no, and the reason - never an id or a hint about who holds it, so it cannot be used to look
  people up. `GET /usernames/check?username=` is the same answer under the older shape.

### The owner can leave

`POST /groups/{id}/leave` (and `DELETE /groups/{id}/members/me`, the same thing under the member-list
path) lets **anyone in the group** walk out, the owner included:

- a member leaves; the group carries on.
- the owner leaves while others remain: the group needs an owner first, so the call answers
  `409` with `error.code: "owner_must_transfer"` and `error.candidates` (the member ids to choose
  from). Repeating the call with `?transfer_to={user_id}` hands the group over and leaves.
- the owner is the last one in it: leaving deletes the group, and the answer says
  `{"left": true, "group_deleted": true}`.

Leaving also drops the conversation membership, so the old member cannot read the history afterwards.

### Group member count

`member_count` counts every row in the group's membership, **the owner included**: a group that only
its owner has created is `1`, not `0`. It is on `GET /groups`, `GET /groups/{id}`, the create and join
responses, and now on `GET /groups/{id}/members` too, counted from the same rows as the list it
returns, so a header and a list cannot disagree.

### The assistant, from outside the app

The assistant lives at **`POST /v1/assistant/ask`** (and `POST /v1/assistant/ask/stream`), and at
**`POST /api/assist`**, which is the same handler under the name the page has always called - one
implementation, two doors, so a client on either gets the same answer, the same refusals and the same
429. Both need the account's token, and both are answered with CORS for the app's origin. The model key never leaves the
server; a client that calls a public AI endpoint directly is calling somebody else's service, with
its own limits (the one the web used answered `402 Free limit reached: 1 reply every 45 seconds per
network`, and `400 Invalid model` for the model it named).

```json
POST /v1/assistant/ask        Authorization: Bearer <token>
{ "question": "ما حكم صيام المسافر؟", "locale": "ar" }

200 { "status": "grounded", "answer": "…", "sourced": true,
      "sources": [{ "id": "q:2:183", "reference_ar": "…" }],
      "confidence": "high", "disclaimer_ar": "…", "request_id": "…", "cached": false }
200 { "status": "general", "answer": "القاهرة هي عاصمة مصر.", "sourced": false,
      "sources": [], "credits": [], "decline_reason": null, "retrieval_found": 0,
      "disclaimer_ar": "السؤال ده مش سؤال شرعي، فالإجابة دي من معرفة عامة ومش من مصدر شرعي." }
200 { "status": "declined", "answer": "مش قادر أجاوب على السؤال ده من مصدر موثوق. …",
      "sourced": false, "sources": [], "decline_reason": "insufficient", "retrieval_found": 33, … }
503 { "error": { "code": "assistant_unavailable", "message": "…", "last_failure": "…" } }
```

**Three outcomes, and the app can tell them apart without reading the text.**

| `status` | `sourced` | `sources` | what it means |
| --- | --- | --- | --- |
| `grounded` | `true` | non-empty | a religious question answered from the corpus; every source is a verse, a hadith, a surah fact or a fiqh passage the server holds |
| `general` | `false` | `[]` | the question was not a religious one; the answer comes from the model's own knowledge and the server says so in `disclaimer_ar` |
| `declined` | `false` | `[]` | the server would not answer |

**A general answer never carries a source, and a religious answer never comes without one.** The
server classifies the question itself (`kind` in the model's own reply) and also checks the wording:
a question that names worship, a ruling, the Qur'an or the Prophet is answered from the corpus or
declined, and the model cannot route it to general knowledge. If a general answer so much as names a
surah, a hadith collection or a source id, the server refuses to send it as general and returns a
decline instead.

`decline_reason` says why a decline happened, and the three are different problems:
`no_source` (the corpus has nothing at all on a question that is plainly religious), `insufficient`
(the corpus has material on the subject but nothing that answers it), `unverified` (the model's
answer could not be tied to the source it cited). A general question is never declined for lack of a
religious source - it is not a religious question.

Only a `grounded` answer is cached. A general answer and a decline are recomputed each time.

When the provider's minute is spent the answer is **429 `assistant_busy`** with
`retry_after_seconds: 20` and an Arabic sentence to show as a countdown - the assistant is not
broken, it is busy - and a call that still fails answers `503 assistant_unavailable`. The first
provider is a free Groq model with a per-minute token ceiling shared by every user of the app; when
that ceiling is hit, **Workers AI on the same Cloudflare account** answers instead (no second key, no
card, its own free daily allowance).

A decline is a **200 with `status: "declined"`**: "we do not know" is not "something broke", and the
app shows the Arabic sentence as it is. The whole call is bounded - one attempt may take 6 seconds,
the call as a whole 10 - so a person gets an answer or a clear failure well inside the fifteen
seconds a screen can wait, instead of watching "بفكر…" forever. A provider that returns a body the
worker cannot read is treated as one more retryable failure, not as a crash with an empty response.

### The radio stream

`GET /v1/radio/cairo` relays the Qur'an radio station through the worker. Public, no token: a
player needs it before any session exists, and a stream is not an account's data.

The reason it exists: the station answers `https` with a `302` to a **plain-http** host
(`http://n02.radiojar.com/...`), and a WebView refuses to load that inside an https page - mixed
content - so the player never starts. The worker follows the redirect on the server and returns the
bytes over https, so the page never sees the http hop.

- `Content-Type: audio/mpeg`, `Cache-Control: no-store`, `Access-Control-Allow-Origin: *`.
- A `Range` header is passed to the station, and a `206` with `Content-Range`/`Accept-Ranges` comes
  back as a `206`. The station currently advertises no ranges; nothing is invented when it does not.
- The body is streamed, never buffered: it is a live stream with no end.
- `HEAD` is answered by the worker (`200` + headers), because the station rejects `HEAD` with a 404.
- `OPTIONS` returns the CORS headers a player's preflight asks for, including `range`.
- Upstream down or not `2xx` → `502 {"error":{"code":"radio_unavailable", …}}`, not an empty player.
- It is not a general proxy: the upstream is a constant, there is no url parameter, and a caller
  cannot make it fetch anything else.

### The deed catalogue

`GET /v1/deeds/catalog` → the 45 live deeds, in order, read-only:

```json
{ "items": [{ "deed_id": "deed-01", "title_ar": "قراءة صفحة من القرآن",
              "description_ar": "اقرأ صفحة كاملة بترتيل، ولو على مهل.", "points": 15 }, …],
  "total": 45, "version": "1" }
```

The app shows the server's names instead of keeping its own list: a second list with its own wording
is how a deed gets displayed under one name and scored under another. `version` only changes if the
catalogue does, so a client can cache it. Nothing here decides an assignment or a point - today's
thirty still come from `GET /v1/daily/today`.

### Group khatma (رفيق الختمة)

The plan is the server's, so two screens showing the same plan cannot disagree. 604 pages, split
across the group's members; the split is stable - it never moves because somebody read.

- `PUT /v1/groups/{id}/khatma` → `201` on the first call, `200` after that. With no body it splits
  the book evenly: everyone gets `floor(604 / members)` pages and the **last member carries the
  remainder** (`604 = 201 + 201 + 202` for three people). The owner (or an admin) may send a body
  `{ assignments: [{ user_id, from_page, to_page }] }` to place shares by hand; a plain member may
  send only their own single entry, and only that - anyone else's share, or a whole-plan split, is
  `403`. Overlapping shares are `400`. Re-drawing an existing plan keeps its id and its read counts
  (a share that shrinks caps the count and recomputes `done_at`).
- `GET /v1/groups/{id}/khatma` → `404` before a plan exists, otherwise:
  ```json
  { "id": "…", "group_id": "…", "pages_total": 604, "pages_read": 402,
    "distribution": [{ "user_id": "…", "display_name": "…", "from_page": 1, "to_page": 201,
                       "read_pages": 201, "done_at": "2026-12-18T07:20:00.000Z" }],
    "my_range": { "from": 202, "to": 402 },
    "day": { "date": "2026-12-18", "read": 5, "target": 12 } }
  ```
  `distribution` (also repeated as `assignments` for the earlier shape) is ordered by page, so it
  reads like the book. `day.read` is what this person read today in Cairo time; `day.target` is what
  today asks of them - their remaining pages spread over Ramadan's remaining days - and `0` once
  their share is finished.
- `POST /v1/groups/{id}/khatma/read` `{ "pages": 5, "client_id"?: "…" }` → the same view. It counts
  what is left of the share, never past it, so the group total cannot pass 604. `client_id` makes it
  duplicate-safe: the same id twice is the same five pages. Finishing a share sets `done_at` and
  sends `group.update { kind: "khatma_member_done" }` to the group's conversation.
- `GET /v1/groups/{id}/members` carries `points`, `level` and `level_name_ar` per member, from the
  same balance the rest of the app shows.

All of it is members only: someone outside the group gets `404`, the same answer as a group that
does not exist.

### Gifts

- `GET /gifts/catalog` → `{ items: [{ id, name_ar, emoji, description_ar, category }] }` (server-owned list, رمضانية; symbolic, not currency).
- `POST /gifts` `{ "to_user_id", "gift_id", "message"?, "conversation_id"?, "client_id"? }` → `201 UserGift`; also lands as a `gift` message when `conversation_id` is given. Friends only, 20 per day.
  The message is a real row in the thread, with `metadata: { gift_id, name_ar, emoji, category, user_gift_id, from_user_id, to_user_id }`, and it is broadcast as `message.new` to every member's socket exactly like a typed message. `body` is the sender's own words, or `null` - the gift itself is drawn from `metadata`, never parsed out of a sentence. `client_id` is optional; without it the gift row's id is used, so a retried request can never add the message twice. The `201` response carries the message it created as `chat_message` (null when there was no conversation).
- `GET /gifts/received`, `GET /gifts/sent` → paginated.
- `POST /gifts/{gift_id}/thank` → `204`; a `card` message with `metadata: { card_type: "thank_you", gift_id, name_ar, emoji, user_gift_id }` lands in the thread the gift was sent in, and `gift.thanked` goes to the sender. Idempotent: a second thank-you adds nothing.

---

## 6b. Socket events

One WebSocket per user: `GET /v1/ws?token=<access token>` (or the bearer header), upgrade required.
The server keeps the sockets in a per-user Durable Object and delivers events to whichever sockets
that user has open on any device. Delivery is fire-and-forget: **the database is the record**, and a
client that misses an event catches up over REST (`GET /conversations`, `GET /conversations/{id}/messages`).
That is why ignoring an event the client does not know is safe, and why the events below are a
notification layer, not a source of truth.

Every frame is `{"event": "<name>", "data": {...}}`. The client may send only `{"event":"ping"}`;
the server answers `pong` on that socket. Every write goes through the REST API, never the socket.

| Event | Fires when | Payload | Who receives |
| --- | --- | --- | --- |
| `pong` | the client sends `{"event":"ping"}` | `{}` | the socket that pinged |
| `message.new` | `POST /conversations/{id}/messages` succeeds | the full `Message`, including `mentions`, `mention_users`, `reactions` and `expires_at` | every member of the conversation, the sender included (so their other devices see it) |
| `message.read` | `POST /conversations/{id}/read`, and only if that reader has `read_receipts` on | `{conversation_id, user_id, up_to_seq}` | every other member of the conversation |
| `message.deleted` | `DELETE /messages/{id}` | `{conversation_id, message_id}` | every member of the conversation |
| `typing` | `POST /conversations/{id}/typing` | `{conversation_id, user_id, state}` where `state` is `start` or `stop` | every member of the conversation, the sender included |
| `conversation.pins` | a message is pinned or unpinned | `{conversation_id, message_id, pinned}` (`pinned` is true or false) | every member of the conversation |
| `group.update` | a group changes: rename or other info edit (`kind: "renamed"`), someone joins by code (`member_joined`), a join request is approved (`member_joined`), someone is removed or leaves (`member_left`), a challenge is created (`challenge_created`), a khatma starts (`khatma_started`) | `{group_id, kind, ...}` plus `user` for the join kinds, `user_id` for `member_left`, `challenge_id` or `khatma_id` for those two | every member of the group conversation |
| `group.join_request` | someone joins a group that has join requests on | `{group_id, request_id, user}` | every member of the group conversation (the requester is not a member yet, so not among them) |
| `group.invite` | `POST /groups/{id}/invites` | `{invite_id, group, from}` where `group` is the full group object as the inviter sees it | the invitee only |
| `friend.request` | `POST /friends/requests` | `{id, from, message, created_at}` | the person asked |
| `friend.accepted` | `POST /friends/requests/{id}/accept` | `{user, conversation_id}` | the person who asked |
| `friend.removed` | `DELETE /friends/{user_id}` | `{user_id}` | the other person |
| `gift.new` | `POST /gifts` | `{id, gift, from, to, message, conversation_id, created_at}` | the recipient |
| `gift.thanked` | `POST /gifts/{id}/thank` | `{gift_id, from_user_id}` | the sender of the gift |
| `points.awarded` | a points event is credited, from `POST /points/events` or a daily deed | `{amount, balance, kind}` and, from the points route only, `badges_unlocked` | the person credited, on their own devices |

Events that serve routes the app may not have built yet, listed so nothing is silently dropped:
`challenge_created` and `khatma_started` (group challenges and the group khatma), `gift.thanked`,
`friend.removed`, `group.invite`. They cost nothing to ignore: the same facts are readable over REST,
and every one of them is a notification, not a state the client has to reconstruct.

The app currently parses `message.new`, `message.read`, `message.deleted`, `typing`, `pong` and
`conversation.pins`. Everything else it discards, which is safe for the reason above, and the list
above is what it is discarding.

## 6c. Channels

> Published on its own as [docs/CHANNELS.md](CHANNELS.md) as well, for readers that truncate
> large files. Same text, both places.

A channel is a broadcast: one owner posts, anyone who follows reads. It is not a conversation and it
has no members, no messages and no read receipts. The screen is the channel; the record is here.

`Channel` object, returned by every route below:

```json
{
  "id": "...", "name": "قناة التذكير اليومي", "handle": "daily_reminder",
  "description": "آية وحديث كل صباح", "avatar_url": null,
  "owner": { "user_id": "...", "display_name": "أحمد", "avatar_url": null },
  "follower_count": 128, "post_count": 34,
  "my_role": "owner" | "follower" | "none",
  "following": true, "muted": false,
  "share_url": "https://ramadan-plus-backend.hmoo-al-king.workers.dev/c/daily_reminder",
  "link_path": "/c/daily_reminder",
  "created_at": "ISO", "updated_at": "ISO"
}
```

`handle` is the channel's identity: unique, 3 to 30 characters of `a-z`, `0-9` and `_`, lowercased.
It is what a copy-link shares, and it never changes unless the owner changes it.

`share_url` is the whole link, served by this Worker: `https://<worker host>/c/<handle>`. Opening it
returns a small HTML page with the channel's name, description, follower and post counts and its
handle, so a copied link opens something real today. A private channel's page answers `404`, the same
answer the API gives, so a link is not a way to learn that a private channel exists. The page needs
no session and holds nothing private.

`link_path` is the same path on its own, for an app that would rather build its own deep link. `my_role` is `owner` for the creator, `follower` for someone who follows it, `none` otherwise.
`muted` is that person's own setting and is `false` for someone who does not follow it.

- `POST /channels` `{ "name": "...", "handle"?: "...", "description"?: "...", "avatar_media_id"?: "..." }`
  → `201 Channel`. The creator becomes the owner and is not a follower. `handle` is generated when
  omitted. `409` when the handle is taken ("That handle is already in use."), `400` when it does not
  match the pattern. 5 a day per person.
- `GET /channels` → `{ "items": [Channel], "next_cursor": null }`: the channels I own and the ones I
  follow, owned first, then most recently followed.
- `GET /channels/{id}` → `Channel`. Anyone signed in may read a public channel; a private one
  answers `404` unless the caller owns or follows it.
- `PATCH /channels/{id}` `{ "name"?, "handle"?, "description"?, "avatar_media_id"? }` → `200 Channel`.
  Owner only, `403` otherwise. Changing the handle frees the old one immediately.
- `DELETE /channels/{id}` → `204`, owner only. Followers and posts go with it.
- `GET /channels/by-handle/{handle}` → `Channel`, the route a copied link resolves to. `404` when
  there is no such handle, or when a private channel's caller is neither owner nor follower.
- `POST /channels/{id}/follow` → `201 { "following": true, "follower_count": 128 }`, or `200` with the
  same body if the caller already follows it. Following your own channel answers `409`. A private
  channel can only be followed after the link is known, same rule as reading it.
- `DELETE /channels/{id}/follow` → `204`. Idempotent.
- `PATCH /channels/{id}/follow` `{ "muted": true }` → `200 { "following": true, "muted": true }`.
  Mute is per follower: it stops notifications for new posts and nothing else. `404` if the caller
  does not follow the channel, because there is no setting to change.
- `POST /channels/{id}/report` `{ "reason": "spam" | "abuse" | "misinformation" | "other", "note"?: "..." }`
  → `201 { "id", "status": "received" }`. One report per person per channel; a second one answers
  `200` with the first report's id rather than a duplicate row. 5 a day per person.

### Channel posts

A post is one broadcast: text, one media item, or both. Only the owner may post.

`ChannelPost` object:

```json
{
  "id": "...", "channel_id": "...", "body": "نص المنشور",
  "media": { "id": "...", "url": "...", "kind": "image", "mime_type": "image/jpeg" } | null,
  "view_count": 412,
  "reactions": [{ "emoji": "🤲", "count": 12, "mine": false }],
  "author": { "user_id": "...", "display_name": "أحمد", "avatar_url": null },
  "created_at": "ISO", "edited_at": null, "deleted_at": null
}
```

- `POST /channels/{id}/posts` `{ "body"?: "...", "media_id"?: "..." }` → `201 ChannelPost`.
  Owner only, `403` otherwise. At least one of `body` and `media_id` is required (`400` otherwise).
  The body is trimmed and capped at 4000 characters. A new post notifies the followers who have not
  muted the channel, as the socket event `channel.post`.
- `GET /channels/{id}/posts?limit=20&cursor=` → `{ "items": [ChannelPost], "next_cursor": null }`,
  newest first. Visible to the owner, to followers, and to anyone signed in for a public channel.
- `POST /channels/{id}/posts/{post_id}/view` → `200 { "view_count": 412, "counted": true }`. A view is
  counted once per person per post, ever: the second call answers `200 { "view_count": 412,
  "counted": false }`. The counter is a stored column, not a count over a table, so reading a post
  never has to count anything.
- `PUT /channels/{id}/posts/{post_id}/reactions` `{ "emoji": "🤲" }` → `200 { "post_id", "reactions" }`.
  One reaction per person per post; a second emoji replaces the first. `DELETE` on the same path
  removes the caller's reaction and answers the same shape. Reacting requires following the channel
  or owning it.
- `DELETE /channels/{id}/posts/{post_id}` → `204`, owner only. The post becomes a tombstone with the
  body cleared, so the reaction row and the view count keep their place in a follower's feed.

- `GET /c/{handle}` (no `/v1`, no session) → the page a copied link opens: `text/html`, the channel's
  name, description, follower and post counts and its handle. `404` for an unknown handle and for a
  private channel.

Nothing here is a stub: every route above writes or reads a row. A control the screen offers must map
to one of these, and if it maps to nothing, it is a control that does nothing and should not ship.

## 6d. Media in chat: image, video, sticker, and view-once

Published on its own as [docs/VIEW_ONCE.md](VIEW_ONCE.md), because this file is now large enough that
some readers truncate it. Video becomes a media kind; a view-once item is openable exactly once per
recipient account, is refused to the sender, expires unopened after 14 days, is never reachable
through the normal media route, is quoted without its media, and produces an Opened receipt only when
the opener has read receipts on, and that receipt is a separate field from the server's own state: with receipts off the
sender's row does not flip even though the bytes are gone. The full contract, including every refusal code, is in that file.

## 6d.1 Which files the server takes

The type is read from the bytes, never from the client's `Content-Type`, and the answer is what a
phone actually produces:

| kind | accepted | limit |
| --- | --- | --- |
| `image` | `image/jpeg`, `image/png`, `image/webp`, **`image/heic`, `image/heif`** (what an iPhone camera writes) | 8 MB |
| `voice` | `audio/mp4`, `audio/x-m4a`, `audio/aac`, `audio/mpeg`, `audio/ogg`, `audio/wav`, `audio/webm`, `audio/opus` | 5 MB |
| `sticker` | `image/webp`, `image/png` | 1 MB |
| `video` | `video/mp4`, `video/quicktime` | 25 MB |
| `document` | PDF, DOCX, XLSX, PPTX, ZIP, plain text | 10 MB |

**A voice note in an MP4 container is audio, and the container does not decide it.** Android's
recorder writes `mp42`, iOS writes `M4A `, and both wrap a sound track in an MP4 file. The server
reads the track headers: a file with a real `vide` track is video, a file with only a `soun` track is
a voice note, whatever the brand says. This is what used to refuse every voice note with
`video/mp4 is not allowed for voice`.

Nothing executable is accepted, and a file whose contents are not recognised is refused. **Every
refusal is an Arabic sentence a person can act on** - "ده فيديو فيه صورة، مش تسجيل صوتي" for a video
sent as voice, "الملف أكبر من المسموح (٨ ميجا)" for size - never a mime type on its own.

`GET /v1/config` publishes the same numbers and the same accepted types under `max_media_bytes`,
`media_quota` and `media_types`, so the app reads them instead of hardcoding a second copy that can
drift. The account quota is 50 MB and 200 files, freed by `DELETE /media/{id}`.

## 6e. Group reminder delivery

`POST /v1/groups/{id}/reminders` stores a reminder; delivery is the server's, on a ten-minute cron,
not the app's. Each member of the group gets one row in `GET /v1/notifications` with
`type: "group_reminders"`, `title_ar` = the group's name, `body_ar` = the reminder's text, and
`data: { group_id, reminder_id, scheduled_at }`. The app's own key for this notification type is
`group_reminders`, so no translation table is needed on either side.

The rules, which the app may rely on:

- A reminder due more than an hour ago is **marked, not delivered**. Yesterday's "iftar in ten
  minutes" arriving today is worse than not arriving at all.
- A `repeat: "daily"` reminder moves to the next day at its own clock time, counted from its
  schedule and never from when the cron ran, so 07:00 stays 07:00. If the cron was down for several
  days it catches up in one step instead of firing every missed day in a burst.
- A reminder is delivered once per occurrence: it is claimed and moved in the same pass, so a second
  tick in the same window finds nothing.
- Members are read at delivery time, so someone who joined after the reminder was created still
  receives it, and someone who left does not.

## 6f. Calls

Published on its own as [docs/CALLS.md](CALLS.md) for the media story. The Worker signals a call and
never carries the media: offer, answer and ICE candidates are relayed over the socket and stored
nowhere. There is no free TURN relay available to this project, so a call connects peer to peer over
STUN, and the relay fallback (audio only, engaged only after ICE fails) is the second stage. A call
still ringing after 45 seconds is a missed call by the server's decision and shows as missed in both
people's logs. When ICE cannot connect the peers, `POST /v1/calls/{id}/relay` opens the fallback: a
Durable Object forwards audio frames between the two sockets, audio only, engaged only after at least
three seconds of failed ICE, and recorded on the call.

### 6f.a The signalling routes

Every call is identified by **`call_id`** (the `id` field). A call is created from a **direct
conversation** (`conversation_id`), never from a `user_id`: the server resolves the other participant
itself, which is what stops a client from ringing somebody it is not allowed to ring. The two people
on a call are `caller_id` and `callee_id`, and only those two may touch it - anybody else gets `404`,
not `403`, so a call's existence is not advertised.

| step | method and path | who may call it | request body | response |
| --- | --- | --- | --- | --- |
| ring | `POST /v1/calls` | either member of the direct conversation | `{ "conversation_id": "...", "kind": "audio" \| "video" }` | `201 Call` |
| answer | `POST /v1/calls/{call_id}/answer` | the callee, while `ringing` | *(no body)* | `200 { "id", "state": "answered", "answered_at" }` |
| decline | `POST /v1/calls/{call_id}/decline` | the callee while `ringing`; either side once `answered` (this is the hangup for an answered call) | *(no body)* | `200 { "id", "state": "declined" \| "ended", "ended_at" }` |
| hangup | `POST /v1/calls/{call_id}/end` | either participant; the caller may cancel while it is still ringing | *(no body)* | `200 { "id", "state": "ended", "ended_at" }` |
| SDP offer / answer, ICE candidate | `POST /v1/calls/{call_id}/signal` | either participant, while `ringing` or `answered`; an `answer` only from the callee | `{ "type": "offer" \| "answer" \| "candidate", "payload": { ... } }` | `204` *(no body)* |
| relay request | `POST /v1/calls/{call_id}/relay` | either participant, only while `answered` | `{ "reason": "ice_failed", "waited_ms": 3000 }` | `200 { "relay_used": true, "waited_ms", "recorded_at", "relay_path", "note" }` |
| read one | `GET /v1/calls/{call_id}` | either participant | - | `200 Call` |
| call log | `GET /v1/calls?limit=50` | the signed-in user | - | `200 { "items": [Call], "next_cursor": null }` |
| socket | `GET /v1/ws?token=<access token>` with `Upgrade: websocket` | the signed-in user | - | the event stream, below |
| relay socket | `GET /v1/calls/{call_id}/relay/ws?token=<access token>` with `Upgrade: websocket` | either participant of an `answered` call | - | audio frames |

**The missed call has no route.** The server turns a call that is still `ringing` 45 seconds after it
started into `state: "missed"` (`end_reason: "missed"`). It does that on every read of a call or the
log, and on the ten-minute cron, so the log is right without a per-call timer. Both participants get
`call.missed` when it happens, and the callee sees it as a missed call in `GET /v1/calls` even if
their phone was off. A client must not decide "missed" itself: a call that is still `ringing` in the
log is still ringing.

### 6f.b The `Call` object, verbatim

```json
{
  "id": "01M9QT7BENZ6SNZJ620M18JHA5",
  "conversation_id": "01M9QT7BENZ6SNZJ620M18JHA6",
  "kind": "audio",
  "state": "ringing",
  "direction": "incoming",
  "peer": { "user_id": "01M9QT7BENZ6SNZJ620M18JHA7", "display_name": "أحمد" },
  "started_at": "2026-12-13T14:02:30.371Z",
  "answered_at": null,
  "ended_at": null,
  "ended_by": null,
  "end_reason": null,
  "duration_seconds": 0,
  "ring_seconds": 4
}
```

`state` is one of `ringing`, `answered`, `declined`, `ended`, `missed`. `direction` is `incoming` or
`outgoing` **for the caller of the route** - the same call is `incoming` for the callee and
`outgoing` for the caller. `peer` is always the other person. `ended_by` is a `user_id`.
`end_reason` is `declined`, `hangup` or `missed`. `duration_seconds` counts from `answered_at` to
`ended_at` and is `0` until both exist; `ring_seconds` counts from `started_at` to `ended_at`,
`answered_at` or now, whichever comes first, so the client never does date arithmetic for the
"rang for" line.

### 6f.c How a client learns about an incoming call, an SDP, or an ICE candidate

**One WebSocket, and it is the only realtime path.** `GET /v1/ws?token=<access token>` with
`Upgrade: websocket` (the token may also be sent as `Authorization: Bearer`). The server pushes these
events to the *other* participant of the call:

| event | when | payload |
| --- | --- | --- |
| `call.ringing` | `POST /v1/calls` | the full `Call` object, with `direction: "incoming"` |
| `call.answered` | the callee answers | `{ "call_id", "conversation_id", "answered_at" }` |
| `call.signal` | each offer, answer or candidate | `{ "call_id", "conversation_id", "from": "<user_id>", "type": "offer"\|"answer"\|"candidate", "payload": { ... } }` |
| `call.declined` | the callee declines | `{ "call_id", "conversation_id", "state": "declined", "ended_at", "ended_by" }` |
| `call.ended` | either side hangs up, or the caller cancels | `{ "call_id", "conversation_id", "state": "ended", "ended_at", "ended_by" }` |
| `call.missed` | the 45-second timeout | `{ "call_id", "conversation_id", "ended_at" }` |
| `call.relay` | the other side asked for the relay | `{ "call_id", "conversation_id", "by": "<user_id>" }` |

So an incoming call arrives as `call.ringing` on the socket, and nothing has to be polled while the
socket is up.

**The ring also goes out as an FCM push**, because the socket only reaches a phone that is running and
connected, and a call that cannot ring on a phone with the screen off is not a call feature. The push
is sent to the callee's registered devices at the same moment as `call.ringing`:

```json
{
  "notification": { "title": "مكالمة واردة", "body": "<اسم المتصل> بيتصل بك" },
  "data": {
    "type": "call_ringing",
    "call_id": "01M9…",
    "conversation_id": "01M9…",
    "call_kind": "audio",
    "started_at": "2026-12-13T14:04:03.120Z",
    "route": "call/01M9…"
  },
  "android": { "priority": "high", "ttl": "45s", "collapse_key": "call_01M9…", "channel_id": "ramadan_plus_calls" }
}
```

Three rules the client must follow, and the reasons they exist:

- **The push is a pointer, not the ring.** The app must call `GET /v1/calls/{call_id}` before drawing
  a ringing screen. The call may have been declined, cancelled or missed while the push was in
  flight, and a ringing screen for a dead call is worse than no notification at all. The same fetch
  tells the app `state` and how long ago it started (`ring_seconds`).
- **The TTL is the ring window (45 seconds).** A push FCM could not deliver inside that window is
  dropped instead of arriving late, so a phone that was offline for a minute does not ring for a
  call that is over. What that phone gets instead is the missed call in `GET /v1/calls` when it next
  opens the app.
- **`channel_id` is `ramadan_plus_calls`**, separate from the ordinary `ramadan_plus` channel, so the
  app can give calls their own ringtone and importance. A channel that does not exist yet on the
  device falls back to the default one; creating it is the app's job.
- No push is sent when the call ends, is declined or is missed: the TTL and the state fetch cover
  those, and a "call ended" notification would be noise.

**When a phone does not ring, the reason is readable.** `GET /v1/push/tokens` returns each of the
caller's own devices with `last_sent_at`, `failure_count`, `last_failure` and `disabled_at`.
`last_failure` is one of: `not_configured` (the server has no FCM credential), `token_unregistered`
(FCM says the token is dead, e.g. the app was uninstalled), `token_invalid` (FCM rejected the token
as malformed or belonging to another sender), `credential_rejected` (the server's own FCM credential
is wrong), `network` (the call to FCM failed), `fcm_unavailable` (FCM answered 429 or 5xx), and
`fcm_rejected` for anything else. A send that succeeds clears it and sets `last_sent_at`.
`token_unregistered` and `token_invalid` also set `disabled_at`, so the server stops trying that
device. That field is what to read first when somebody reports a call that did not ring, before
assuming the client is at fault.

### 6f.d Refusals, so the screens can say the right sentence

| status | code | message |
| --- | --- | --- |
| `409` | `call_already_in_progress` | `One of you is already on a call.` |
| `422` | `calls_not_supported_in_groups` | `A call is between two people. Group calls are not built.` |
| `409` | `call_not_ringing` | `This call is no longer ringing.` |
| `409` | `call_not_active` | `This call is already over.` |
| `409` | `relay_too_soon` | `The relay is a fallback. Give ICE at least 3 seconds before asking for it.` |
| `403` | - | `Only the person being called can answer.` |
| `403` | - | `Only the person being called can decline.` |
| `403` | - | `Only the person being called sends the answer.` |
| `403` | - | `You can only call accepted friends.` |
| `403` | - | `Not available.` (one of the two blocked the other) |
| `404` | - | the call does not exist, or the caller is not one of its two participants |

Error bodies are the standard envelope: `{ "error": { "code": "...", "message": "..." } }`, with
`fields` added for a `400` validation failure.

### 6f.e Auth

Ordinary `Authorization: Bearer <access token>` on every route in this section, the same token the
rest of the API takes. There is **no `X-Device-Id` header**: the device is a claim inside the access
token (`did`), and the server uses it for push targeting, not for authorisation. The two WebSocket
routes take the token as the `token` query parameter, because a browser or an OkHttp socket cannot
always set a header on the upgrade request; the header works there too. Rate limit: 20 call starts
per user per 10 minutes.

## 6f.1 Pins: order and who may unpin

`GET /v1/conversations/{id}/pins` returns `items` **newest-pinned first**: the pin at index 0 is the
one the banner shows as ١, and the list pages down from there. Ordering is by `pinned_at` descending,
so re-pinning an older message moves it to the front. A chat holds at most three live pins, each with
its own `expires_at`, and a pin whose message has since been deleted or has expired drops out of the
list rather than appearing as an empty card.

Who may pin and unpin:

| conversation | pin | unpin |
| --- | --- | --- |
| direct | either participant | either participant |
| group | the owner, or an admin whose `can_edit_info` right is on | the same people |

A group member who is neither owner nor admin is refused with `403`. In a direct chat the banner
belongs to both people, so either may remove a pin: restricting unpin to whoever pinned it would let
one person leave a pin the other cannot take down. The design side should draw the unpin control for
both participants in a direct chat and for owner and admins in a group, and hide it for a plain
member.

## 6g. Reports, and the queue behind them

`POST /v1/reports` accepts `target_type` of `user`, `message`, `group` or `status`. A message report
stores a **snapshot** of the message as it was - sender, sender name, type, body, whether it carried
media, and when it was sent - taken from the database, not from the reporter's request. The snapshot
is why a report survives the message being deleted a minute later.

A message report is refused with `404` to anyone who is not in that conversation: reporting is not a
way to learn that a message exists.

`GET /v1/reports` and `PATCH /v1/reports/{id}` are the queue. Both are **owner only**: the one
account named in the `REPORTS_OWNER_USER_ID` Worker variable can read them, and everybody else gets
`404`, so the queue does not advertise itself. With that variable empty the queue answers
`503 reports_queue_disabled` and the app should not show a review promise at all.

Report `status` is `open`, `reviewed` or `actioned`. This project has no moderation team, and the API
does not pretend otherwise: the reporter is told the report was stored (`{report_id, status: "open",
stored: true}`), never that it was reviewed.

What is proven and how: [docs/PROOF_STATUS.md](PROOF_STATUS.md), one row per feature with the
strongest evidence that exists - live against the deployed worker, sandbox only, or not proven.

## 6h. Edit, forward, stars and documents

**Edit.** `PATCH /v1/messages/{id}` with `{body, mentions?}`. Sender only, within fifteen minutes of
sending (`409 edit_window_closed` after that), not on a deleted or expired message. The edit changes
the words and the mentions and nothing else: `reply_to` is immutable, because changing what a message
answers would rewrite the thread around it. Mentions are re-resolved against the conversation's
members, so an edit can never link to somebody outside the thread, and **an edit notifies nobody** -
no mention alert, no push. The payload carries `edited: true` and `edited_at`, and the other side is
told by the socket event `message.edited`.

**Forward.** `POST /v1/messages/{id}/forward` with `{conversation_ids: [...]}` (up to ten). The copy
carries `forwarded: true`, `forwarded_from` (the original's id) and `forward_count`, all stored on the
row, so the label is the server's fact rather than something a client paints on. Media is reused, not
re-uploaded. Refused: forwarding a **view-once** message (`409 view_once_not_forwardable`, since that
would be a second copy of a one-time file), a target conversation the caller is not in (`404`), and a
group where the caller may not speak (the same send rules as a new message).

**Stars.** `PUT /v1/messages/{id}/star`, `DELETE /v1/messages/{id}/star`, `GET /v1/stars`, and
`GET /v1/messages/{id}/star`. The star keeps its **own snapshot** - text, sender name, type, media
kind, filename, when it was sent - so the starred list still renders after the message is deleted,
and a file a star points at is not swept while the star exists. `GET /v1/stars` returns
`message_exists` per item, so the client offers "go to message" only when there is a message to go to.

- `GET /v1/messages/{id}/star` → `200 { "message_id": "...", "starred": true|false, "starred_at":
  "ISO"|null }`. It is the one call the long-press sheet needs before drawing the star filled or
  hollow, and it answers for the caller only.
- **Every message object carries `starred`** (`true`/`false`, never absent), computed for the caller:
  the same message is `starred: false` for everyone else in the conversation. A star is private to
  the person who made it, so the client must not use this field to infer anybody else's stars.
- Both the flag and the route are member-only: a non-member, or a message that does not exist or was
  deleted, answers `404`, the same as everywhere else in the chat routes. Unstarring a message that
  is not starred answers `404`, not `204`.
- A star survives the message and the file. It does not survive the person: deleting the account
  removes their stars with it.

**Documents.** `POST /v1/media` with `kind=document` and the file's own name. Allow-list:
`application/pdf`, the three OOXML types (which sniff as zip), `application/zip` and `text/plain`;
anything else is `415`. Caps, from the free tier rather than from taste: **10 MB per file**
(`MEDIA_MAX_DOCUMENT_BYTES`), **50 MB per account** (`MEDIA_USER_QUOTA_BYTES`), and a **1 GB wall for
the whole project** which answers `507 storage_full` with the number in the message rather than
failing silently. The upload response carries `filename` and `byte_size`; a download sends
`Content-Disposition: attachment` with the name it was sent under, so a document never renders inline.
Message type `document` requires `media_id`, and the message payload carries `media.filename` and
`media.byte_size` so the bubble can show both before anyone downloads anything.

## 6h.1 Phone sign-in is closed by default

`POST /auth/phone/start`, `/auth/phone/verify` and `/auth/phone/resend` answer
`403 signin_disabled` unless the deployment sets `PHONE_SIGNIN=on`. The reason, what opens it and
the test that proves a code reached its owner are in `docs/PHONE_SIGNIN.md`.

The device account is unaffected: `POST /auth/anonymous` creates a real account per install, and
that is what the app uses while the phone route is closed.

## 6i. Who may see a status

`status_visibility` lives on the account's settings and applies to every status that account posts.
It has four values, and the server enforces all four at read time - a person outside the list never
receives the status at all, rather than receiving it and hiding it:

| value | who sees it |
| --- | --- |
| `friends` (default) | friends, minus anyone blocked in either direction |
| `nobody` | nobody but the owner |
| `friends_except` | friends, minus the stored exclusion list |
| `only` | the stored allow list, and nobody else - friends who are not on the list included |

A block always wins over any list, and a person is never hidden from themselves.

The lists are read and written on the same settings call, and are **replaced whole**, never merged,
so the app sends the list it wants and cannot leave a stale entry behind:

```json
PATCH /me/settings
{ "status_visibility": "only", "status_visibility_list": ["usr_a", "usr_b"] }
```
```json
200 { "status_visibility": "only", "status_visibility_list": ["usr_a", "usr_b"], ... }
```

- `GET /me/settings` returns `status_visibility_list` alongside the rest of the settings.
- The list is used as the allow list for `only` and as the exclusion list for `friends_except`. One
  list per account, so switching between the two modes never carries entries across by accident.
- Up to 500 entries. A PATCH that does not carry `status_visibility_list` and does not move the mode
  to `friends` or `nobody` leaves the list untouched; moving to either of those clears it.
- An id that is not an account is dropped rather than failing the call, and your own id is ignored.
- `only` with an empty list means nobody but you, which is the honest reading of it.

## 6j. Backup and restore

One file holds everything the account owns, and one call puts it back.

- `GET /backup` → the whole account as one JSON document: `schema_version: 1`, `exported_at`,
  `account` (name, username, bio, country, timezone), `settings`, `phones`, `devices`, `progress`
  (quran, khatma with its days, fajr, deed completions), `bookmarks`, `notes`, `counts`, and
  `earned` (points, level, counts of badges, titles, frames, certificates).
  **No credential is in the file** - no tokens, no hashes, no secrets - and media is not in it
  either: a status or an attachment is a file in KV with its own expiry, and a backup that claimed
  to carry it would be lying about what it restores.
- `POST /backup/restore?mode=merge|replace` with that document as the body (max 2 MB, max 5,000
  rows per collection) → `{ "mode", "restored": { "<collection>": { "restored": n, "skipped": n } },
  "ignored": [...], "at" }`.

**The conflict rule, stated once:**

| Mode | What it does |
| --- | --- |
| `merge` (default) | Fills gaps. Bookmarks and notes are skipped when the account already holds the same row (by content, not only by id); Quran progress moves only when the file's `client_updated_at` is newer; a khatma plan is created only when the account has none; deed completions only mark days the server already assigned. Restoring twice changes nothing. |
| `replace` | Clears this account's worship rows (Quran progress, bookmarks, notes, khatma plans and days, fajr records, deed completions) and rebuilds them from the file. Also applies `settings`. |

**Never restored, in either mode:** the account identity (name, username, phone numbers, devices),
points, levels, badges, titles, frames and certificates. Identity belongs to whoever is signed in,
and the earned things are derived from activity - a hand-edited file must not be able to mint them.
The response names all of these in `ignored` so a screen can say so.

An id in the file that already belongs to another account is restored under a fresh id rather than
written over, so a file can be moved between accounts without touching anybody else's rows.

## 7. Points, levels, badges, certificates

Points are **server-authoritative**. The app never sends an amount. It reports an event; the
server decides whether it counts and how much it is worth.

- `GET /points` → `{ "balance": 1250, "level": 4, "level_name_ar": "…", "next_level_at": 1500, "earned_today": 45, "streak_days": 6 }`.
- `GET /points/transactions?cursor=` → `{ items: [{ id, kind, amount, balance_after, created_at, source_id }] }`.
- `POST /points/events`

```json
{ "kind": "quran_page" | "morning_adhkar" | "evening_adhkar" | "daily_deed" | "wird_complete" | "fajr_record" | "khatma_complete",
  "source_id": "stable id of the thing credited, e.g. 2026-12-11 or page:42",
  "metadata": {} }
```
→ `200 { "awarded": 5, "balance": 1255, "duplicate": false }`. Replaying the same
`kind + source_id` returns `{ "awarded": 0, "duplicate": true }` and never double-credits.
Unknown `kind` → `400`. Attempting to post an amount field has no effect.

Award table (server constants, `src/domain/points.ts`):

| kind | points | extra rule |
|---|---|---|
| `quran_page` | 5 | max 604 per plan, one credit per page per day |
| `morning_adhkar` | 10 | once per local day |
| `evening_adhkar` | 10 | once per local day |
| `daily_deed` | 15 | once per assigned deed |
| `wird_complete` | 20 | once per local day |
| `fajr_record` | 25 | once per local day |
| `khatma_complete` | 200 | once per completed khatma plan |

Levels: thresholds `[0, 100, 300, 600, 1000, 1500, 2200, 3000, 4000, 5200, 6600, 8200, 10000]`.

- `GET /badges` → catalogue; `GET /me/badges` → earned with `earned_at`.
- `GET /me/certificates` → certificates earned (khatma, fajr 30, ramadan complete); each has `id, type, title_ar, issued_at, serial`.
- `GET /me/rewards` → everything the rewards screen draws in one answer:

```json
{
  "points": { "balance": 1250, "level": 4, "level_name_ar": "إخلاص", "next_level_at": 1500,
              "points_to_next_level": 250, "earned_today": 45 },
  "badges":       [{ "id", "name_ar", "icon", "rule_kind", "rule_value", "earned_at" }],
  "titles":       [{ "id", "name_ar", "icon", "rule_kind", "rule_value", "earned_at" }],
  "frames":       [{ "id", "name_ar", "icon", "rule_kind", "rule_value", "earned_at" }],
  "certificates": [{ "id", "type", "title_ar", "serial", "issued_at" }],
  "selected":     { "title_id": "title_beginner", "frame_id": null },
  "counts":       { "badges_earned": 1, "badges_total": 8, "titles_earned": 1, "titles_total": 6,
                    "frames_earned": 1, "frames_total": 5, "certificates": 1 }
}
```

  The catalogues are complete and `earned_at` is the only thing that says whether a reward is
  held: `null` means not earned. `rule_kind` is one of `none | points | fajr_days |
  khatma_complete | deed_days`, and the app writes the sentence; the server never sends prose for
  a rule. Reading this endpoint evaluates the rules first, so a reward earned through any path
  appears without waiting for another event, and evaluation is idempotent.
- `PUT /me/rewards` `{ "title_id"?: string|null, "frame_id"?: string|null }` → the same body as
  `GET /me/rewards`. An omitted field is left as it is; an explicit `null` clears the choice; a
  reward that was not earned → `403 forbidden`, and nothing changes. The selection is what the
  person shows, never what they own: ownership stays in `user_titles` / `user_frames`.

Titles and frames are server-owned catalogues seeded in `schema/seed.sql`, the same shape as
badges, so a new title is a row and not an app release. Certificates are issued once per account
per type (`khatma`, `fajr_30`, `ramadan_complete`), with a serial the server derives; the unique
index on `(user_id, type, serial)` is what makes a second issue impossible.

---

## 8. Daily deeds, Fajr, Quran progress

- `GET /daily/today` → `{ "date": "2026-12-11", "items": [{ "assignment_id", "deed_id", "title_ar", "description_ar", "points", "completed_at", "retired", "successor_id" }] }`
  The server picks 30 deeds per user per Ramadan day with a fair rotation: no deed repeats until
  the pool is exhausted, assignment is deterministic per `(user, day)` and stable across devices.
  Every item carries `retired` and `successor_id`, on live deeds too, so the client parses one
  shape: a live deed is `"retired": false, "successor_id": null`.
  `successor_id` means **the same act under a new id**, never a similar deed. It is set on a deed
  from the retired catalogue that the current catalogue states in different words (`deed_15`
  «الوتر» → `deed-17` «صلاة الوتر»), and it is null where no such counterpart exists. The server
  sends the title and description of a retired deed as they were, so the client only needs
  `retired` to decide presentation (a small «من الخطة السابقة» label, no completion action) and
  must never map ids itself. The mapping and the reason for each row live in
  `schema/migrations/0009_deed_catalogue.sql`.
- `POST /daily/{assignment_id}/complete` → `200 { "completed_at", "points_awarded", "balance" }`.
- `POST /daily/request-extra` → swaps one uncompleted assignment for an unused deed from the live
  catalogue → `200 item` (same fields, `retired: false`).
- `GET /daily/history?from=&to=` → per-day completion.
- `POST /fajr/records` `{ "date": "2026-12-11" }` → `201 { "streak_days", "total_days", "badges_unlocked": [] }`.
  Idempotent per day. Self-reported by design; the API never claims it verified the prayer.
- `GET /fajr/records?from=&to=`, `GET /fajr/summary` → `{ total_days, streak_days, next_badge_at }`.
- `PUT /quran/progress` `{ "surah": 2, "ayah": 255, "page": 42, "juz": 3, "client_updated_at": "ISO" }` → `200`.
  Last-write-wins by `client_updated_at`, so two devices converge.
- `GET /quran/progress` → the saved position.
- `POST /quran/bookmarks` `{ "surah", "ayah", "page", "label"? }`, `GET /quran/bookmarks`, `DELETE /quran/bookmarks/{id}`.
- `POST /quran/notes` `{ "surah", "ayah", "body" }`, `GET /quran/notes?cursor=`, `PATCH /quran/notes/{id}`, `DELETE /quran/notes/{id}` (private to the owner, always).
- `POST /quran/khatma` `{ "pages_per_day": 20, "start_date": "2026-12-11" }` → plan with daily targets.
- `GET /quran/khatma`, `POST /quran/khatma/progress` `{ "pages_read": 42, "date": "..." }`.
- `POST /quran/share` `{ "to_user_id" | "group_id", "surah", "ayah" }` → sends a `quran_position` message.

---

## 9. Notifications

- `POST /devices` `{ "fcm_token", "platform": "android", "device_id", "locale": "ar" }` → `201 Device`.
- `DELETE /devices/{device_id}` → `204`.
- `GET /notifications?cursor=` → in-app inbox (`type`, `title_ar`, `body_ar`, `data`, `read_at`).
- `POST /notifications/read` `{ "ids": ["..."] }` → `204`.
- Per-type push preferences live in `Settings.notifications`; the server never pushes a type the user turned off.

Local prayer/adhkar notifications are scheduled on the device; the server only pushes what needs
a server (messages, gifts, friend requests, group activity, group reminders).

---

## 10. AI assistant

- `POST /assistant/ask` `{ "question": "ما حكم من نسي الصيام؟", "locale": "ar", "context": { "screen": "quran" } }`
  → `200 { "status": "grounded"|"general"|"declined", "answer": "...", "sourced": true|false,
  "sources": [...], "credits": [...], "confidence": "high"|"limited",
  "decline_reason": null|"no_source"|"insufficient"|"unverified",
  "retrieval_found": 0..24,
  "disclaimer_ar": "...", "request_id": "...", "cached": true|false, "context_turns": 0..6 }`.
- `status` is the field the app branches on, and it is not the same thing as an error:
  - `"general"`: the question was not a religious one («ايه عاصمة مصر؟»), so it is answered from the
    model's own knowledge. `sources` and `credits` are empty, `sourced` is `false`, and
    `disclaimer_ar` is the fixed sentence
    `السؤال ده مش سؤال شرعي، فالإجابة دي من معرفة عامة ومش من مصدر شرعي.`
    **Render that sentence with the answer**; an unsourced answer shown without it looks exactly
    like a grounded one. Do not show a source row, and do not call it a refusal.
  - `"grounded"` / `"declined"`: as below. `sourced` is `true` only for `grounded`.
  - `"grounded"`: `sources` is non-empty and every source is a verse or a hadith the server
    copied out of its stored corpus. The model chose *which* one; it never wrote the text.
  - `"declined"`: we had no source we could stand behind, so `answer` is one of two fixed Arabic
    sentences and `sources` is empty. When the corpus has nothing on the subject at all:
    `مالقيتش عندي مصدر للسؤال ده. جرّب تسأل عن موضوع تاني، أو اسأل عالم.`
    When sources were found but none of them answered the question:
    `مش قادر أجاوب على السؤال ده من مصدر موثوق. جرّب تسأل صيغة تانية، أو اسأل عالم.`
    Render whichever arrives; do not choose between them yourself. **This is a correct answer, not a failure.** Render it as an answer, in
    the same place and style as a grounded one, and do not show a retry button or an error icon.
  - An HTTP error (`503 assistant_unavailable`, `429 rate_limited`, `400`) means something is
    broken or the person is going too fast. That is the only case to show as a problem.
  - `decline_reason` is diagnostic: `no_source` means retrieval found nothing at all (the model
    was never called), `insufficient` means the retrieved sources did not answer the question,
    and `unverified` means the model's answer did not survive the check. All three show the same
    sentence, so the client may ignore the field.
  - **`retrieval_found` is how many sources retrieval offered**, and it is the field that makes the
    two kinds of decline distinguishable, because `sources` is always empty on a decline - a decline
    cites nothing, which is the point. `retrieval_found: 0` with `insufficient` means the corpus has
    nothing on the subject; a positive number means it has material and the answer still could not be
    built from it. (Before this field existed, every decline reported zero sources and the two cases
    were indistinguishable from the client.)
  - **A refusal is never dressed as an answer.** If the model writes that it could not find the
    answer in the sources - even while citing one - the server turns that into `status: "declined"`,
    `confidence: "limited"`, `sources: []`. The app will never receive a refusal inside a grounded
    answer, and a grounded answer is never `confidence: "limited"` unless the server itself put a
    "this needs a scholar" phrase in it.
- **Fiqh passages are a fourth kind of source**, and they are the one that answers «ما حكم كذا». Each
  is the book's own words, and its object is `{ "type": "fiqh", "id": "f:00016", "book": "بداية
  المجتهد ونهاية المقتصد", "author": "ابن رشد الحفيد…", "died": 595, "school": "مقارن: يعرض مذاهب
  الفقهاء وأدلتهم", "section": "كتاب الوضوء / الباب الثاني", "reference_ar": "بداية المجتهد… —
  كتاب الوضوء / الباب الثاني", "text": "...", "source": "OpenITI", "source_url":
  "https://openiti.org", "notice": "...", "matched": 2 }` with the same `credit` object. `died` is
  the author's death year in AH. **The app must render `author` and `book` wherever the text
  appears**: the licence (CC BY-NC-SA 4.0) requires attribution, and a position is meaningless
  without the person who held it. `section` is the chapter the passage sits in, as the book's own
  headings read.
- **Surah facts are a third kind of source**, and they answer the "how many verses" and "which
  surah is longest" questions that no verse text can answer. When one is retrieved it comes first in
  the list, because the fact *is* the answer and the verses around it are noise. Its object is
  `{ "type": "surah", "id": "s:2", "surah": 2, "surah_name": "البقرة", "ayas": 286, "text": "...",
  "source": "Tanzil Project", "source_url": "https://tanzil.net", "notice": "...", "matched": 2 }`,
  with the same `credit` object as a verse. `text` is a sentence the server wrote from the stored
  numbers, not a quotation: render it as the answer's own text, and still render `notice` and link
  `source_url`, because the numbers come from Tanzil. `ayas` is the number of verses, and the app
  should use the field rather than parsing the sentence.
- A source is the same object the references endpoint returns (see section 10.1): `id`,
  `reference_ar`, `text`, `credit`, and for a hadith `collection`, `number`, `grade`,
  `attribution`, `explanation`. `text` must be rendered exactly as received. `credit` must be
  rendered with the source: `credit.label` as the name and `credit.url` as the link.
  `credits` repeats the distinct credits for the whole answer, for a single footer.
- The verse and hadith text comes back vocalised exactly as the source published it. Do not strip
  the diacritics, do not re-wrap it, and do not paraphrase it in the same block.
  The server remembers the conversation: up to the last 6 exchanges (about 1,500 characters of
  context) go back to the model with each question, so a follow-up like «وما الثاني؟» means
  something. `context_turns` says how many past exchanges were sent, so the app can show that
  the answer used them. `cached: true` means the same question was already answered in the same
  context within 30 days and the stored answer came back without spending a model call.
  **Only a grounded answer is ever cached.** A decline is never stored, because the corpus grows:
  a stored refusal would keep telling people "nothing here" for a month after the surah table or a
  fiqh book landed. A decline therefore costs one index lookup and no model call, and the same
  question can be answered the day the corpus catches up. `cached: true` on a decline never
  happens.
  The server owns the system prompt: answers only from grounded Islamic sources, refuses to issue
  fatwas, and always says when a question needs a qualified scholar. The model key never reaches the app.
- **What the assistant does with a fiqh passage is report positions, not issue a ruling.** The
  prompt's rule reads: «إذا كانت المصادر تحوي نصوصًا فقهية (معرّفاتها تبدأ بـ f:) فاعرض الأقوال التي
  يذكرها النص نفسه: لكل قول صاحبه كما سمّاه… ولا تنسب إلى مذهب قولًا لم يذكره النص». So a question
  like «ما حكم من أفطر متعمدًا» comes back as what the book records - who said what, where they
  differ - with the book and the author named, and a closing line that a personal case needs a
  scholar. It is `confidence: "limited"` because the answer is a survey, not a verdict.
- **The refusal to issue rulings is deliberate, and it is a product decision, not a bug.** The
  prompt's fifth rule reads: «لا تصدر فتوى، ولا تحكم حكمًا شرعيًا على مسألة شخصية. اشرح ما هو معروف عند
  أهل العلم، وانسب الأقوال لأصحابها بوصف عام، وقل بوضوح إن المسألة تحتاج سؤال عالم متخصص.» So a
  question like "is my fast valid if I did X" gets an explanation of what is known and a direction to
  a scholar, never a verdict. If that is not what he wants, it is a decision to change here, in one
  string, and not a defect to hunt.
- `POST /assistant/ask/stream` → `text/event-stream` of `{ "delta": "..." }` chunks, then `{ "done": true, "sources": [...] }`.
- `GET /assistant/history?cursor=` → `200 { "items": [...], "next_cursor": null }`, the user's own past
  questions. Note the asymmetry while the assistant is unconfigured: `ask` answers
  `503 assistant_unavailable` but `history` still answers `200` with an empty list, so a screen
  that only reads history looks healthy and then fails on the first question. Treat a `503`
  from `ask` as "assistant not available yet", not as a network error, and do not infer
  availability from `history`.
- Rate limit 30/day per user; `503 assistant_unavailable` when the upstream provider fails.
- The model is configured server-side (`ASSISTANT_MODEL`, currently `qwen/qwen3.8-27b`) and the key
  is a server secret; neither reaches the app.
- The service also has one budget for everybody (`ASSISTANT_GLOBAL_DAILY_LIMIT`, a server var,
  200 a day by default) because the model key is shared with another project. When it is spent,
  everyone gets `503` with the code `assistant_unavailable` and the text below until midnight UTC.
- Every `503` from this endpoint carries the code `assistant_unavailable` and one of three Arabic
  texts, all meant to be shown as-is, so the client needs one branch. The states are:
  no model key configured (below), the daily budget spent
  (`المساعد مشغول دلوقتي، جرّب تاني بكرة.`), and the provider failing
  (`المساعد الذكي مش متاح دلوقتي` / `في مشكلة مؤقتة عندنا. جرّب تاني بعدين.`).
- While no model key is configured, `POST /assistant/ask` answers `503` with the code
  `assistant_unavailable` and this exact Arabic text, meant to be shown as-is:

  ```
  المساعد الذكي مش متاح دلوقتي
  لسه بيتفعّل، ومش مشكلة في تليفونك. جرّب تاني بعدين.
  ```

  Do not reword it into an apology or a promise of a date, and do not retry in a loop.
  The same text comes back when the provider itself fails, so the client needs one branch, not two.

### References (the grounding corpus, no model involved)

- `GET /references/search?q=<question>&kind=all|quran|hadith|surah`
  → `200 { "query", "tokens": ["صيام","المريض"], "counts": { "quran": 8, "hadith": 8, "surah": 1 },
  "quran": [...], "hadith": [...], "surah": [...], "notices": { "quran": "...", "hadith": "..." } }`.
  Public, read-only, no auth. `q` is 2 to 300 characters. When the corpus has nothing relevant
  both lists are empty and `counts` are zero: that is the answer, not an error, and the client
  must not treat it as a failure.
- A quran item is `{ "type": "quran", "id": "q:2:183", "surah": 2, "ayah": 183, "surah_name":
  "البقرة", "text": "...", "source": "Tanzil Project", "source_url": "https://tanzil.net",
  "notice": "...", "matched": 2 }`.
- A hadith item is `{ "type": "hadith", "id": "h:65272", "collection": "صحيح البخاري", "number":
  "1915", "grade": "صحيح", "attribution": "...", "text": "...", "explanation": "..." | null,
  "source": "HadeethEnc.com", "source_url": "https://hadeethenc.com", "notice": "...",
  "matched": 2 }`.
- `text` is the source's own text, copied on the server and never written by the model. The app
  must render `notice` and link `source_url` wherever that text appears: the Tanzil terms require
  the credit and the link, and HadeethEnc requires the credit.
- `explanation` is the source's explanation. Show it, if at all, under the hadith and labelled as
  the source's explanation. It is never the answer.
- A surah item is `{ "type": "surah", "id": "s:2", "surah": 2, "surah_name": "البقرة", "ayas": 286,
  "text": "...", "source": "Tanzil Project", "source_url": "https://tanzil.net", "notice": "...",
  "matched": 1 }`. It is a fact row, not a verse: there is no `ayah` and no `reference_ar` verse
  citation.
- `GET /references/<id>` (`q:<surah>:<ayah>`, `h:<hadeeth-id>` or `s:<surah-number>`) → `200` with the same object,
  `404` when it is not stored.
- Every source carries `credit: { "required": true, "label": "Tanzil Project", "url":
  "https://tanzil.net", "notice": "..." }`. It is not decoration: both licences require the source
  to be named, and Tanzil requires the link, wherever the text appears. The response also lists
  the distinct `credits` for the whole result.
- `reference_ar` is the reference as a person reads it: «سورة البقرة، الآية 183» or
  «صحيح البخاري، حديث 1915».
- Rate limit: 120 requests a minute per IP address, shared by both endpoints. Over that the
  answer is `429` with `retry_after_seconds`. A person tapping through references will not reach
  it; a script pulling the corpus will.

---

## 11. Realtime (WebSocket)

`GET /ws?token=<access_token>` (or `Authorization: Bearer` header) upgrades to a WebSocket.
One socket per device. Server closes idle sockets after 5 minutes; client reconnects with backoff
and then calls the REST catch-up endpoints (`GET /conversations?cursor=` and
`GET /conversations/{id}/messages?cursor=`) to fill the gap. Messages are never only in the socket.

Server → client events:

```json
{ "event": "message.new",   "data": Message }
{ "event": "message.read",  "data": { "conversation_id", "user_id", "up_to_seq" } }
{ "event": "message.deleted","data": { "conversation_id", "message_id" } }
{ "event": "typing",        "data": { "conversation_id", "user_id", "state": "start"|"stop" } }
{ "event": "presence",      "data": { "user_id", "online": true } }
{ "event": "friend.request", "data": FriendRequest }
{ "event": "friend.accepted","data": { "user": PublicUser, "conversation_id" } }
{ "event": "gift.new",      "data": UserGift }
{ "event": "group.update",  "data": { "group_id", "kind": "member_joined"|"member_left"|"role_changed"|"renamed" } }
{ "event": "notification.new", "data": Notification }
{ "event": "points.awarded", "data": { "amount", "balance", "kind" } }
{ "event": "error", "data": { "code", "message" } }
```

Client → server:

```json
{ "event": "ping" }
{ "event": "typing", "data": { "conversation_id": "...", "state": "start" } }
{ "event": "subscribe", "data": { "conversation_ids": ["..."] } }
```

---

## 12. Sync and health

- `GET /sync?since=<ISO>` → `{ "server_time", "me": User, "points": {...}, "friends_changed": bool, "daily": {...}, "cursor": "..." }`
  for cheap multi-device reconciliation after reconnect.
- `GET /health` → `{ "status": "ok", "version", "time" }` (unauthenticated, no secrets).
- `GET /config` → public client config the app may need: assistant enabled, max media sizes, gift catalogue version. No secrets.

---

## 13. What the app must not assume

- No end-to-end encryption in v1. Transport is TLS; message bodies are encrypted at rest by the
  provider. Do not label the chat E2EE in the UI.
- No offline send queue on the server: if the POST fails, the app retries with the same `client_id`.
- No phone-number sharing, no contact-book upload, no location on the server.
- No feature that the app shows must exist without a matching endpoint here.

---

## 14. Self-heal (app crash intake)

The app repairs the failures it can verify on its own (`:core:selfheal` in the app repo) and
escalates the rest. This section is the server side of that loop: where an escalated incident goes,
and how a developer agent picks it up and closes it.

An incident is one bug, not one crash. The app fingerprints a failure (exception class + top frame
inside the app + the message with numbers, ids and quoted values stripped) and reports the
fingerprint, so a crash loop is one row with a `report_count`. A report carries the exception's own
words, the frame, the app version and the device model. It never carries screen content, a message
body, a token, a location, or who reported it.

### `POST /self-heal/incidents` (session required)

Body:

```json
{
  "fingerprint": "0123456789abcdef",
  "exception_type": "java.lang.IllegalArgumentException",
  "message": "no channel found for pkg com.ramadanplus, channelid=adhan",
  "top_frame": "com.ramadanplus.prayer.AdhanNotifier.show",
  "app_version": "0.1.0-scaffold",
  "device": "OPPO CPH / API 34",
  "occurred_at": "2026-12-11T10:00:00.000Z",
  "count": 1,
  "status": "escalated",
  "playbook_id": null,
  "note": "no playbook matches"
}
```

`fingerprint` is 16 lowercase hex characters; anything else is `400 validation_failed`. `message`
and `top_frame` are stored truncated to 300 characters rather than rejected, so a long message
never costs a report. `status` accepts `open` or `escalated` here; `fixing`, `fixed` and `wontfix`
belong to the service endpoints.

The response is the incident as stored. Idempotent per fingerprint: a second report increments
`report_count` and moves `last_seen`. A report arriving after `fixed` reopens the incident as
`open`, because a crash that comes back is not fixed. `fixing` and `wontfix` are left alone.

Rate limit: 10 reports a minute per account.

### `GET /self-heal/incidents?status=escalated&limit=20` (service token)

Returns `{ "items": [...] }`, newest `last_seen` first, `limit` 1-50. `status` accepts any status
or `all`.

### `POST /self-heal/incidents/{fingerprint}/result` (service token)

Body: `{ "status": "fixing" | "fixed" | "wontfix", "pull_request_url": "https://github.com/...", "note": "..." }`.
`pull_request_url` must be a github.com URL. Each call writes a row to `self_heal_events`. An
unknown fingerprint is `404`.

### The service token

`SELF_HEAL_TOKEN` is a Worker secret, sent as `Authorization: Bearer <token>`. A user session is
**not** accepted on those two endpoints, and an unset `SELF_HEAL_TOKEN` makes them answer
`503 self_heal_disabled` rather than letting anyone through.

### What the loop may do

The developer agent may open a pull request, run the tests, and report `fixing` / `fixed` /
`wontfix` here. It may never merge, deploy, or touch a release. The loop ends at a pull request a
person or the build agent reviews.
