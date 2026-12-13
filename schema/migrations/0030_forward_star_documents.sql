-- Three things the long-press menu and the composer need, in one migration.

-- Forwarding. A forwarded message carries the marker on the row, so the label is the server's fact
-- and not something a client paints on. The count is WhatsApp's "forwarded many times".
ALTER TABLE messages ADD COLUMN forwarded INTEGER NOT NULL DEFAULT 0;
ALTER TABLE messages ADD COLUMN forwarded_from TEXT;
ALTER TABLE messages ADD COLUMN forward_count INTEGER NOT NULL DEFAULT 0;

-- Documents. A file needs a name that survives the round trip, and a size the client can show before
-- it downloads.
ALTER TABLE media ADD COLUMN filename TEXT;

-- Starred messages. The star keeps its own copy of what was starred, so the starred list still
-- renders after the message is deleted; `retained_media_id` is what stops the bytes being swept while
-- a star points at them.
CREATE TABLE IF NOT EXISTS starred_messages (
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message_id   TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  -- Kept so the star can still serve the file after the message is gone.
  media_id     TEXT,
  snapshot     TEXT NOT NULL,
  starred_at   TEXT NOT NULL,
  PRIMARY KEY (user_id, message_id)
);
CREATE INDEX IF NOT EXISTS ix_starred_user ON starred_messages(user_id, starred_at);
CREATE INDEX IF NOT EXISTS ix_starred_message ON starred_messages(message_id);
