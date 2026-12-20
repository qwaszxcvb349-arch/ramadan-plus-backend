# Probe accounts left on the server, and how to remove them

Real accounts created by checks against the deployed worker, kept only because the deploy token had
already been revoked when they were made. They hold no data beyond the account row itself.

| Device key | Made | Why it exists |
| --- | --- | --- |
| `dev-final-a` | 2026-12-17, 19:55 UTC+2 | The last end-to-end check of device account → family group → join by code → message, run with phone sign-in closed |
| `dev-final-b` | 2026-12-17, 19:55 UTC+2 | The second device in that same check; it joined the group and read the message |
| `chat-test-1` | 2026-12-18, 00:39 UTC+2 | The chat facts check: conversation, message, client_id repeat, WebSocket delivery, username and friend code |
| `chat-test-2` | 2026-12-18, 00:39 UTC+2 | The second account in that check; it received the message over the socket and read it over REST |

Remove them with the next deploy token, in one statement:

```sql
DELETE FROM users
 WHERE id IN (SELECT user_id FROM devices
               WHERE device_key IN ('dev-final-a', 'dev-final-b', 'chat-test-1', 'chat-test-2'));
```

Then confirm:

```sql
SELECT COUNT(*) AS left_over FROM devices
 WHERE device_key IN ('dev-final-a', 'dev-final-b', 'chat-test-1', 'chat-test-2');
```

Every other probe account from that work was deleted the same way (57 rows on 2026-12-17, follow-up
count 0). New probe accounts should be created with the `x-test-account-key` header described in
`docs/TEST_ACCOUNTS.md` where the worker holds `TEST_ACCOUNT_SECRET`, so they are listable and
deletable without a D1 statement.

## 2026-12-19 — the QA audit's anonymous account

An external audit pass took the username `qa_audit_2210` on an anonymous account while it was
checking uniqueness, then lost the token. The name was released from production on 2026-12-19
08:51 UTC (`UPDATE users SET username = NULL`), and `GET /usernames/qa_audit_2210/available`
answers `available: true` again.

The account itself, `01MA6PZMBNSYJFBBSV5562NWJK` (`ضيف 7pQ`, created 08:34 UTC), was **kept**: it
holds one point event and a balance of 15, so it is not an empty shell, and deleting an account
with a balance is a decision for the owner, not a cleanup step. Nothing about it is public: no
messages, no groups, no friends, and now no username.

Same window, 18 other anonymous accounts (07:02-08:48 UTC) exist with nothing on them at all -
0 events, 0 points, 0 messages - from the walkthrough and hostile-tester passes. They were left
alone for the same reason: they are other agents' sessions, not this cleanup's.

## 2026-12-19 (evening) — the assistant capacity probes

Measuring how many questions a minute the assistant answers means spending the Groq minute, so each
burst creates one anonymous account. Six were made between 17:58 and 18:08 UTC, all with a
`device_id` starting `asst-cap-` (earlier bursts in this stream used `asst-live-`). They hold no
messages, no friends and no points: each asked between one and twelve questions, which is what the
measurement was for. Left in place rather than deleted, for the same reason the 2026-12-19 audit
accounts were: they are sessions that produced evidence, not junk, and the counts above are what
they produced.

## 2026-12-20 — the deed-details test account

Created for a client measurement, at main's request: one anonymous account with a display name that
says what it is (`حساب تجريبي (تفاصيل العمل)`), a completed deed, three point events (45 points,
level 1) and one day of history, so a screen that shows deed details can be measured against real
rows instead of fixtures.

- `user_id` `01MA8CKV0NZKPZ3C2KH3PC72WN`, `device_id` `test-details-1797725481825`.
- Not the owner's account, no real data, no messages, no friends.
- Its session was handed to the client agent on purpose. `DELETE /v1/accounts/me` with that session
  removes the account and everything on it, and that is the cleanup to run when the measurement is
  done.
