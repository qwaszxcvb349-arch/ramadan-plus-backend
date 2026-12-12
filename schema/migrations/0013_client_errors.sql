-- The app's own error log: what the phone saw, stored where the app already talks.
--
-- The app keeps a bounded queue on the phone (capped, repeats collapsed, credentials redacted,
-- query strings dropped) and posts it here. This table is the server's copy: one row per queued
-- report, with the body the app actually sent kept in `raw`, so a field the client adds later is
-- stored even before this route knows about it.
--
-- Why not Crashlytics: it needs the Google Services plugin, a google-services.json and a Firebase
-- project, and app/build.gradle.kts is not this side's file. This is one more route on a Worker and
-- a D1 database that already exist on the free tier, with no card and no new dependency.
--
-- `dedupe_key` is sha256("<user or anon>:<client row id>"), so a retry of the same queue after a
-- network failure stores nothing twice. It is nullable because a row without a client id cannot be
-- deduplicated, and NULL is distinct in a SQLite unique index, which is exactly what we want.
--
-- `ip_hash` is sha256 of the connecting IP with the JWT secret as salt: enough to tell "one phone
-- retrying" from "many phones", and not enough to keep anyone's address.
--
-- Rows go with the account: an error report is the person's data like anything else they wrote.

CREATE TABLE IF NOT EXISTS client_errors (
  id          TEXT PRIMARY KEY,
  user_id     TEXT REFERENCES users(id) ON DELETE CASCADE,
  client_id   TEXT,
  dedupe_key  TEXT,
  kind        TEXT NOT NULL,
  message     TEXT,
  detail      TEXT,
  app_version TEXT,
  platform    TEXT,
  device      TEXT,
  client_ts   TEXT,
  ip_hash     TEXT,
  raw         TEXT,
  received_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_client_errors_dedupe ON client_errors(dedupe_key);
CREATE INDEX IF NOT EXISTS ix_client_errors_received ON client_errors(received_at DESC);
CREATE INDEX IF NOT EXISTS ix_client_errors_kind ON client_errors(kind, received_at DESC);
