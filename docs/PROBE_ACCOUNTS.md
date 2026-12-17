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
