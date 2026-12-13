-- Pinned messages: up to four per conversation, each with the moment it unpins itself.
--
-- expires_at is always written; a pin with no duration is stored far in the future rather than as
-- NULL, so the read filter and the purge have one shape to reason about and a "no expiry" pin is
-- still a value, not a special case.
CREATE TABLE IF NOT EXISTS pinned_messages (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  message_id      TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  pinned_by       TEXT REFERENCES users(id) ON DELETE SET NULL,
  pinned_at       TEXT NOT NULL,
  expires_at      TEXT NOT NULL,
  PRIMARY KEY (conversation_id, message_id)
);

-- The banner reads one conversation's live pins, and the purge reads by expiry.
CREATE INDEX IF NOT EXISTS ix_pinned_messages_conversation ON pinned_messages(conversation_id, expires_at);
CREATE INDEX IF NOT EXISTS ix_pinned_messages_expires ON pinned_messages(expires_at);
