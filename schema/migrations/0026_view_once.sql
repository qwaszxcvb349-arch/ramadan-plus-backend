-- View-once media: a file that can be opened exactly once per recipient account.
--
-- The state lives on the media row, not the message row, because the thing that stops being
-- available is the bytes. `view_once_state` is NULL for ordinary media, so every existing row keeps
-- working and every existing query keeps its meaning.
--
--   sealed   uploaded as view-once, sent or not, bytes still present
--   opened   a recipient opened it; bytes are gone and no route serves them
--   expired  14 days passed without an opening; bytes are gone
--
-- `view_once_expires_at` is set when the message is sent (14 days), so an upload that is never sent
-- is swept on the same window rather than sitting in storage forever.
ALTER TABLE media ADD COLUMN view_once_state TEXT;
ALTER TABLE media ADD COLUMN view_once_expires_at TEXT;
ALTER TABLE media ADD COLUMN view_once_opened_at TEXT;
ALTER TABLE media ADD COLUMN view_once_opened_by TEXT;

-- The message carries the flag so a thread can render it without joining media, and so a reply can
-- quote it after the bytes are gone.
ALTER TABLE messages ADD COLUMN view_once INTEGER NOT NULL DEFAULT 0;

-- One grant per opening. The grant is the credential: it is handed to the client's media player,
-- which is why it needs no bearer token, and why it is single-use and short-lived.
CREATE TABLE IF NOT EXISTS view_once_grants (
  id          TEXT PRIMARY KEY,
  message_id  TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  media_id    TEXT NOT NULL,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  redeemed_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_view_once_grants_message ON view_once_grants(message_id);

-- The sweep asks for sealed media past its expiry, and for grants past their two minutes.
CREATE INDEX IF NOT EXISTS ix_media_view_once ON media(view_once_state, view_once_expires_at);

-- Who opened what. The receipt the sender sees is built from these rows, filtered by each opener's
-- read-receipts setting at the moment of the read, so a person who keeps receipts off leaves no
-- disclosure behind even though the row exists.
CREATE TABLE IF NOT EXISTS view_once_openings (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  opened_at  TEXT NOT NULL,
  PRIMARY KEY (message_id, user_id)
);
