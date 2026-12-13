-- Device tokens for push notifications.
--
-- One row per device token, bound to the account that registered it. A token is not a secret, but it
-- is the address of one phone, so a row is only ever read by its owner or by the service token.
--
-- FCM can retire a token at any time (app uninstalled, data cleared, token rotated). When it says
-- UNREGISTERED the row is disabled rather than deleted: the person's history stays, the row stops
-- being used, and a fresh registration from the same phone replaces it.

CREATE TABLE IF NOT EXISTS push_tokens (
  token        TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform     TEXT NOT NULL DEFAULT 'android',
  device_id    TEXT,
  app_version  TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  last_sent_at TEXT,
  failure_count INTEGER NOT NULL DEFAULT 0,
  last_failure TEXT,
  disabled_at  TEXT
);
CREATE INDEX IF NOT EXISTS ix_push_tokens_user ON push_tokens(user_id, updated_at DESC);
