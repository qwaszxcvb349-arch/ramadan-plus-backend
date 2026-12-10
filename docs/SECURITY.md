# Security model (v1)

## Identity

- Three ways in: anonymous device account, Google Sign-In, email + password. An anonymous
  account can be upgraded to Google with `POST /auth/link/google` without losing data.
- Access tokens are HS256 JWTs signed with a Worker secret, 30 minutes. Refresh tokens are
  32 random bytes, stored only as a SHA-256 hash, 60 days, and **rotate on every use**. Reusing
  a rotated token revokes every session on that device, so a stolen token cannot be replayed
  alongside the real client.
- Google ID tokens are verified for real: RS256 signature against Google's published JWKS,
  `aud` must equal the app's OAuth client ID, `iss` must be Google, `exp`/`iat` are checked.
  Accounts are keyed on the Google `sub`, never on an email address.
- Passwords are PBKDF2-SHA256 with a per-user 16-byte salt and 100,000 iterations
  (`PBKDF2_ITERATIONS`, a Worker variable). This is lower than OWASP's current recommendation
  for SHA-256 and is a deliberate, documented trade-off for the Workers free CPU budget; the
  Google path is the primary one and has no such limit. Raise the variable on a paid plan.

## Authorization rules the server enforces (each has a test)

1. A direct conversation is created only between accepted friends.
2. Sending in a direct conversation re-checks friendship and blocks on every message, not only
   at conversation creation.
3. Sending in a group conversation requires current membership.
4. Reading a conversation requires membership. A non-member gets `404`, never `403` with
   detail, so the API does not confirm that a conversation exists.
5. Removing a member from a group deletes the roster row **and** the conversation membership in
   one batch, so the removed member loses the history immediately, not just the ability to post.
6. Only the sender can delete a message, and only within 24 hours.
7. A block removes the friendship, cancels pending requests, hides both users from search, and
   refuses new requests and messages in both directions.
8. Points are awarded only by server rules. The client sends an event `kind` and a stable
   `source_id`; an `amount` field is ignored, and the same `(user, kind, source_id)` credits
   nothing the second time.
9. Usernames are unique, restricted to `^[a-z0-9_]{3,20}$`, checked against a reserved list
   (`admin`, `support`, `ramadan`, `quran`, `sheikh`, …) and rate limited.
10. Media is authorized on read: the owner, or a member of a conversation where the media was
    sent, or an avatar. Everything else is `404`.
11. Media type is decided from magic bytes, not from the client's `Content-Type`, and each kind
    has its own size ceiling.
12. Phone numbers are not collected and no endpoint returns one. Profile views never include
    email, settings, or point transactions.
13. Rate limits are per user per window (messages, friend requests, reports, uploads, assistant)
    plus per-IP on the auth endpoints.

## Known gaps, stated plainly

- **No end-to-end encryption.** TLS in transit, encryption at rest by the provider. The app must
  not claim E2EE.
- Refresh tokens are hashed, but sessions are not bound to a device fingerprint.
- The rate limiter is a fixed window in D1: a burst at a window edge can reach 2× the limit.
- Password reset has no mail provider wired yet, so in production `POST /auth/password/reset/request`
  returns `202` and does nothing. Outside production it returns the token so the flow is testable.
- No audit log table yet. Reports are stored and readable only by operators with database access.
- Server-side push (FCM) is not implemented: notifications are stored in an in-app inbox.
