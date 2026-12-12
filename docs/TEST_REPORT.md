# Test report

Command: `npm test` (vitest with `@cloudflare/vitest-pool-workers`).
Runtime: the real Workers runtime (workerd) with a real D1 database. Not mocks, not Node.
Result at the time of writing: **185 passed, 0 failed** (19 files).

| file | covers |
|---|---|
| `tests/security.test.ts` (16) | conversation access, non-member 404, removed group member loses history, admin cannot remove owner, only sender deletes, blocks, search hiding, reserved/taken usernames, points amount ignored + replay, unknown points kind, media type/size/authorization, a group avatar served to members and taken away from a removed one, token rejection, refresh reuse revocation |
| `tests/chat.test.ts` (7) | per-conversation seq, newest-first listing, idempotent resend, unread counts, cursor pagination, per-conversation search, foreign media rejected |
| `tests/auth.test.ts` (7) | Google ID token: valid, wrong key, wrong audience, expired; email register/login/wrong password; no hash or salt in any profile response |
| `tests/worship.test.ts` (12) | 30 stable deeds per day, single credit per deed, extra-deed swap, Fajr once per day + streak, future date refused, Quran progress last-write-wins, khatma completion issues a certificate, gifts only between friends; retired deeds: both fields on every item, a retired deed renders its own words and its successor, no swap into a retired deed, and the 0009 reseed moves what it can and leaves the rest |
| `tests/points.test.ts` (4) | award table, level thresholds, accumulation with transaction log, khatma bonus once per plan |
| `tests/deeds.test.ts` (15) | 45 live deeds, the catalogue hashed byte for byte against the plan, 45 retired deeds, no id in both, every successor points at a live deed with a reason, exactly 21 successors and 24 none, the code mapping equals migration 0009 row for row, lookup marks live against retired, 30 per day, only live ids assigned, deterministic, all 45 covered in 3 days, different per user |
| `tests/assistant.test.ts` (9) | a grounded answer carries the stored text and its credit; the retrieved sources are in the prompt; a fabricated hadith is refused and comes back as a decline; nothing retrieved means no model call at all; provider failure returns 503, not a fake answer; the daily cap; memory across a follow-up; the cache; a decline is stored in history as a decline |
| `tests/groups.test.ts` (4) | inviting a stranger is refused with 403 and creates nothing; a second pending invite and an invite to an existing member are both 409; the pending-invite list shows the invite with its group and inviter and drops it once answered; a group challenge created on one phone is listed to every member with participant count and joined flag, and 404s for an outsider |
| `tests/grounding.test.ts` (20) | the worker and the ingest script normalise identically; retrieval finds the fasting ayat for a question about fasting while ill and returns the stored text byte for byte with its grade and credit; an unrelated question returns nothing at all; the references endpoint carries the Tanzil and HadeethEnc notices; **a fabricated hadith with a real reference is refused** (`quote_not_in_corpus`), as are an unknown id, an id retrieval never offered, an answer with no citations and a malformed answer; a grounded answer passes and its source text is the corpus's own; the per-IP limit on the references endpoints |
| `tests/accounts.test.ts` (8) | deleting an account removes it and its sessions and devices; a second delete answers 401 rather than 404; a group is handed to the earliest-joined member with the server's own notice; a group whose owner was the only member is deleted; **a group whose conversation already has messages still hands over, and the notice takes the next seq** (this one answered 500 before the fix, so the account could not be deleted at all); a gift the recipient received survives with the sender tombstoned; the deletion is one transaction so a mid-request failure leaves the account intact; **a friendship is listed to both people, whichever id sorts first** |
| `tests/recovery.test.ts` (6) | the recovery code is shown once at signup in a shape that cannot be misread; it sets a new password, ends the old sessions and issues a fresh code; the spent code is refused the second time; a wrong code and an unknown email answer identically; a signed-in account can rotate its own code and the old one stops working; a Google account is told it has no code |
| `tests/sync.test.ts` (2) | one call carries the profile, points, settings, reading position, bookmarks with a total, khatma plan, fajr days, today's deeds in the same shape as `/daily/today`, and reward counts; a brand-new account gets an empty but complete answer rather than a 404 |
| `tests/media-lifecycle.test.ts` (4) | upload, set as the profile picture, read it back, then delete it and find the profile no longer points at it; a file in a message is refused with 409 and stays readable to the other member; another account cannot delete it; the per-account file count stops an upload at 413 and freeing one lets it through |
| `tests/rewards.test.ts` (6) | a fresh account has only the rewards whose rule is "none"; a points total grants the badge, title and frame once and re-reading keeps the first earned_at; the Fajr 30 certificate is issued once with a server-derived serial and cannot be issued twice; one person's titles and certificates stay out of another's view; a chosen title and frame are stored, a null clears the choice without taking the reward away, and an unearned one is 403 |
| `tests/statuses.test.ts` (14) | a text status is stored trimmed with its own 24-hour expiry; an empty one and an image status with no media are both 400; an image status is built on a file uploaded with `purpose=status` (which carries an expiry) and refused on a message upload with the reason; a friend sees the author once with an unseen count and a stranger sees nothing, cannot read the author's list and cannot mark it seen; a block hides both ways; my own statuses come first and are never counted unseen for me; seen is 204 twice and counts one viewer; the owner looking at their own status is not a viewer; delete is own-only, takes the picture with it and frees the quota; an expired row stops showing immediately and cannot be marked seen; the purge removes expired rows and their media rows and leaves live ones alone |
| `tests/realtime.test.ts` (2) | WebSocket upgrade refused without a valid token; a message sent over REST reaches the other member's open socket as `message.new` |

## Live checks against the deployed service

Run against `https://ramadan-plus-backend.hmoo-al-king.workers.dev` on 2026-12-10:

- `GET /v1/health` → 200.
- Two anonymous accounts, friend request, accept, conversation created.
- Message sent by one account read back by the other: `["السلام عليكم"]`, `seq` 1.
- `POST /v1/points/events` with `amount: 9999` → `{"awarded":5,"balance":5,"duplicate":false}`.
- A third account reading that conversation → `404`.
- Email registration with PBKDF2 at 100,000 iterations → `201` (so the CPU budget holds).

Run against the same host on 2026-12-11, after the corpus was ingested:

- `GET /v1/references/search?q=ما حكم صيام المريض في رمضان` → 200, 8 ayat and 8 hadith, top verse
  `q:2:185` (شهر رمضان ... فمن كان مريضا), top hadith `h:65517` (صحيح البخاري 1969).
- `GET /v1/references/search?q=كيف أبرمج تطبيق أندرويد بالكوتلن` → 200, `{"quran":0,"hadith":0}`.
- `GET /v1/references/q:2:183` → 200, text length 129, `source: "Tanzil Project"`, notice present.

And the answer path, same host, 2026-12-11:

- `POST /v1/assistant/ask` «ما حكم صيام المريض في رمضان؟» → 200, `status: "grounded"`, three
  sources (2:183, 2:184, 2:185), each with the Tanzil credit and the verse text verbatim; a repeat
  of the same question came back `cached: true` with the sources intact.
- «ما أجر من صام رمضان إيمانا واحتسابا؟» → 200, grounded on `h:4196` (صحيح البخاري 38, صحيح),
  credit HadeethEnc.com.
- «ما حكم صيام المسافر في رمضان؟» → 200, grounded on 2:185.
- «كيف أتعلم البرمجة من الصفر؟» → 200, `status: "declined"`, `decline_reason: "no_source"`, no
  model call, empty sources.
- «ما حكم من أفطر ناسيا في رمضان؟» → 200, declined: the hadith that answers it (Bukhari 1933)
  is in the corpus but the wording «ناسيا» does not match «نسي», so retrieval never offered it.
  That is the lexical-ranking limit in the design doc, and a decline is the correct outcome.

Note: storage isolation is off in `vitest.config.ts` because a Durable Object socket outlives a test and cannot be snapshotted. The suite is written to tolerate shared storage (unique ids per test, idempotent schema).

## What these tests do not prove

- Nothing was tested on a real phone or a real network. Latency, background behaviour, and
  Android-specific token storage are untested from this side.
- No load or concurrency testing: two senders writing at the same instant are handled by a
  single SQL statement that assigns `seq`, but that has not been hammered.
- Push notifications, media in production KV (write quota), and the assistant with a real
  provider key are untested.

## The vector stage, deployed 2026-12-11 (version ae261825, commit 29770f0)

- `npx vitest run` → 11 files, 90 tests, green.
- One-time embedding pass: 8,076 vectors (6,236 ayat + 1,840 hadith), 1,903,847 input tokens,
  2,045.85 Neurons, 223 requests, measured from Cloudflare's analytics for the account.
- `POST /v1/assistant/ask` «ما حكم من أفطر ناسيًا في رمضان؟» → 200, `grounded`, one source
  `h:4525` ("صحيح البخاري، حديث 1933"). It was 8th of the ten hadith shown.
- `POST /v1/assistant/ask` «ما حكم صيام المريض في رمضان؟» → 200, `declined`
  (`decline_reason: "unverified"`). Retrieval now shows `q:2:185` at position 2 and `q:2:183` at
  position 5, which is what the vector stage had to fix; the refusal is the guard rejecting the
  model's answer, which quoted 2:184's words («فمن كان منكم مريضا او علي سفر فعده من ايام اخر»)
  under a different citation. Open, and Ahmed's decision: bring the prompt cap back to eight a
  side, or let the guard re-attribute a verbatim quote to the offered source that contains it.
- The `assistant_retrieval` log line carries the question, the ids shown, the status and the
  decline reason on every path (read from `wrangler tail` for both questions above).
- Degradation: two tests cover it. An embedder that throws returns the lexical result including
  2:183; a corpus with no vectors at all returns the lexical result. The worker logs
  `grounding_embedding_failed` and answers anyway.

## Quotation substitution, deployed 2026-12-11 (version 8887f12c)

- `npx vitest run` → 11 files, 96 tests, green.
- `POST /v1/assistant/ask` «ما حكم من أفطر ناسيًا في رمضان؟» → 200, `grounded`, source `h:4525`
  ("صحيح البخاري، حديث 1933"). It is the twelfth of twelve hadith shown: the index's eight, plus
  four from the meaning stage.
- `POST /v1/assistant/ask` «ما حكم صيام المريض في رمضان؟» → 200, `grounded`, sources `q:2:185` and
  `q:2:184`; `q:2:183` is the fifth of twelve ayat shown. Both answers now carry the corpus's own
  diacritics inside the quotation marks, which is the visible proof that the model's rendering was
  replaced by D1's bytes before the response was built.
- The guard still refuses the invented hadith with a real Bukhari id, with every source offered.
- A quotation that resolves to no offered source refuses; one that resolves to exactly one is
  substituted; one that is a source's text missing a word is repaired to that source.
- Cosmetic, not correctness: a hadith whose own text contains «...» produces nested quote marks
  after substitution.

## Statuses, deployed 2026-12-12 (version 91c9ead1, commit 4c88dfa)

- `npx vitest run` → 18 files, 170 tests, green; `npx tsc --noEmit` clean.
- Migration `0012_statuses.sql` applied to the live database. The `statuses` table there was still
  the original sketch (type/metadata, no media) and held 0 rows, so it was dropped and recreated;
  `status_views` was created and `media.expires_at` added. Verified in the D1 console afterwards by
  reading `sqlite_master` and `pragma_table_info('media')`.
- Live run against `https://ramadan-plus-backend.hmoo-al-king.workers.dev/v1` with three real
  accounts (two friends and a stranger), all deleted at the end (204 each):
  - friend request → accept; `GET /friends` now lists the other person **from both sides**, and
    `GET /me` shows `counters.friends: 1` for both. Before this deploy one of the two saw an empty
    friend list, because `friends` stores the pair once, in id order.
  - `POST /statuses {kind:text}` → 201, body trimmed, `expires_at - created_at` exactly 24 hours.
  - `POST /statuses {kind:text, body:"   "}` → 400.
  - `POST /media` without `purpose` → 201 with `expires_at: null`; posting that file as a status →
    400 `media_id: "Upload the file with purpose=status before posting it as a status."`
  - `POST /media` with `purpose=status` → 201 with `expires_at` 24 hours out; `POST /statuses
    {kind:image, media_id}` → 201; the picture served (200).
  - Friend's `GET /statuses` → one entry for the author with 2 statuses and `unseen_count: 2`;
    stranger's → `items: []`, `GET /statuses/{author}` → 404, seen → 404.
  - `POST /statuses/{id}/seen` → 204, then 204 again; the author sees `seen_count: 1`; the friend's
    `unseen_count` drops to 1.
  - The other account deleting the status → 404; the owner → 204; the picture then 404; only the
    text status remains.
- Not proven live: the cron itself. The deploy reports `schedule: 0 3 * * *`, and the purge it runs
  is covered by tests, but no scheduled run has fired yet; the first is 03:00 UTC on 2026-12-13.

## The error log and the concurrency ceiling, deployed 2026-12-12 (version 571aa0b8)

- `npx vitest run` -> 19 files, 179 tests, green; `npx tsc --noEmit` clean. New: `tests/errors.test.ts`
  (7) for the error route, plus two in `tests/security.test.ts` for the overload guard.
- Migration `0013_client_errors.sql` applied to the live D1 database (table plus three indexes),
  verified afterwards by reading `sqlite_master` in the console.
- `POST /v1/errors` live, 8 checks: one report accepted with its id echoed, the same row again is a
  duplicate and still echoed, an array of two and `{items:[...]}` both accepted, bad JSON 400, a row
  with no message stores nothing, and `GET /v1/errors` without the service token is 401 (so the route
  is deployed and closed). The GET path was not exercised with the real service token: its value is
  not in this agent's hands.

### Where the 500s at high concurrency came from, and what fixed them

- Reproduced from one machine against the live service: `GET /v1/me` at 800 simultaneous connections
  gave 500s in seven of nine rounds (307 to 730 of 800 per round), every one of them this service's
  own envelope `{"error":{"code":"internal",...}}`.
- The worker's log during the burst (`wrangler tail`) carries, on the failing requests,
  `unhandled D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.`
  That is D1's per-database resource budget, not the edge, not the isolate and not the caller's
  sockets: the same 800 connections against a route with no database work are all clean, and a
  `curl --http2` run with 400 parallel transfers multiplexed over a few connections is clean too.
- Fix, in three parts: that message now answers `503` with `code: database_busy`,
  `retry_after_seconds: 2`, `retryable: true` and a `Retry-After: 2` header; one jittered retry
  (60-200 ms) is made where a rejection is cheapest to absorb, the account lookup every authenticated
  request starts with and the two reads `/me` makes, and only for this error; and `/me` makes one
  query fewer, with the points balance riding along with the counters.
- After the fix, the same load: six rounds at 800 concurrent gave 800/800 clean in five rounds and one
  round of 666 clean with 134 `503` and **zero 500s**; four rounds at 1,200 concurrent gave 1,200
  clean in one and 155-307 `503` in the other three, again **zero 500s**.
- What this does not do: it does not raise D1's ceiling. A crowd beyond the database's ten-second
  budget gets a truthful 503 to retry instead of a lie about a server bug, and the retry absorbs the
  tail. Raising the ceiling means fewer queries per request or a paid D1, and the free tier is the
  project's rule.

### The client's own envelope, 2026-12-12 (version 4ff7ef77, commit 432349d)

- Found before a phone shipped it: the app posts one object,
  `{client, install, device, events:[{at, kind, message, count, detail}]}`, which the first version of
  the route treated as a single row, found no message in, stored nothing, and still answered 202. The
  app deletes every row it posted on any 2xx, so every error it reported would have been dropped on
  the phone. The client files were then supplied and the route was rewritten against them.
- Migration `0014_error_envelope.sql` applied live: `install_id`, `client_name`,
  `occurrence_count`, and an index on install.
- Live checks against production with the exact body `ErrorLog.json()` builds, 5 of 5: two events
  stored with `accepted: 2` and `ack` carrying `kind|message` plus `at`; the same batch again gives
  `accepted: 0, duplicates: 2` and the same `ack`; an envelope whose events carry nothing is `400`;
  the older array shape still returns its `client_id`. Read back in the console, the playback row
  carries `occurrence_count = 3`, which is the app's collapsed repeat count.
- The test rows from those checks were deleted; the table is empty.
- Not exercised: `GET /errors` with the real service token (its value is not in this agent's hands;
  without it the route answers 401, which was checked).

### The ack contract, 2026-12-12 (versions c79bdfe3 and 440e20c6)

- The client generates a random `id` per queued row and acknowledges only rows whose own id comes
  back. The ack was echoing `kind|message`, so a stored row came back unacknowledged and the phone
  re-posted the batch forever. An event's `id` is now its client id, echoed verbatim in `ids` and
  `ack[].id`, with `signature` kept as the fallback for a build that sends no id.
- Live, with the exact client body and ids `row-3f9c1d7a` / `row-b84e2f10`: 6 of 6 checks, including
  that both ids appear quoted in the raw response and that a re-post acks the same ids with
  `duplicates: 2`.
- `coerced`: a row with no kind is stored as `other` and counted, so `accepted` stays honest about
  what it means. Live: two events, one without a kind, gave `accepted: 2, coerced: 1` and the
  coerced row flagged in `ack`, with both client ids echoed.
- The build agent's own three client-shaped batches landed and were acked from its side.
- Every probe row from these checks was deleted; the table holds nothing that is not a real report.

### Retention, 2026-12-12 (version ab42dbe5, commit 8abc07b)

- The daily handler now also prunes `client_errors`: rows older than 30 days go, except that the
  newest row of any `kind`+`message` survives however old it is, so a failure that has been recurring
  for two months keeps its last evidence. It logs `client_errors_purged` next to `statuses_purged`,
  so the number is visible rather than assumed.
- Test: four rows, one recurring failure with an old and a recent row, one quiet failure with only an
  old row, one fresh row. The purge deletes exactly the old recurring row and returns 1; the three
  others remain.
- Not yet observed live: the scheduled run itself fires at 03:00 UTC, and the table is empty, so the
  first real figure will come from the log after the first night that has rows older than 30 days.
