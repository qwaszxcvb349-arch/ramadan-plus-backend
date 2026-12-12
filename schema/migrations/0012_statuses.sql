-- Statuses: a picture or a line of text that lives 24 hours.
--
-- The expiry is stored on the row rather than computed at read time, so "is it still there" is one
-- comparison and the daily cleanup has something to delete on. The media behind an image status is
-- also written to KV with a 24-hour expirationTtl, so the bytes go even if the cron never runs: the
-- row is the record, the TTL is the guarantee.
--
-- status_views is who has seen what, one row per (status, viewer). It is what makes "unseen" a
-- number the client can draw a ring from, and it cascades with the status.

CREATE TABLE IF NOT EXISTS statuses (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('text','image')),
  body       TEXT,
  media_id   TEXT REFERENCES media(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_statuses_live ON statuses(expires_at);
CREATE INDEX IF NOT EXISTS ix_statuses_user ON statuses(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS status_views (
  status_id TEXT NOT NULL REFERENCES statuses(id) ON DELETE CASCADE,
  viewer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  seen_at   TEXT NOT NULL,
  PRIMARY KEY (status_id, viewer_id)
);

-- Media uploaded for a status carries the moment it disappears, so a message cannot be made to
-- point at bytes that are about to vanish.
ALTER TABLE media ADD COLUMN expires_at TEXT;
