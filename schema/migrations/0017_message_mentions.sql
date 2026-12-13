-- @mentions in group chat.
--
-- A mention is a link to a person, so it is stored as ids and never as names: renaming the person
-- or the group must not break it, and the words the person typed stay exactly as typed in
-- messages.body. This table is the link.
--
-- One row per (message, mentioned person). The member check happens in the route before anything
-- is written, so a row can only point at someone who was in the conversation when the message was
-- sent. conversation_id is carried here as well so "my mentions in this thread" is one index scan
-- and never a join back to messages.
--
-- Both cascades are the right ones: deleting a message (or the conversation, or the account) takes
-- its mention rows with it, and a mentioned account that is deleted takes its own rows.
CREATE TABLE IF NOT EXISTS message_mentions (
  message_id      TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  created_at      TEXT NOT NULL,
  PRIMARY KEY (message_id, user_id)
);

-- "find my mentions, newest first": one person's mentions across every thread.
CREATE INDEX IF NOT EXISTS ix_message_mentions_user ON message_mentions(user_id, created_at DESC);
-- "my mentions in this conversation": the per-thread view the client will want next.
CREATE INDEX IF NOT EXISTS ix_message_mentions_conversation ON message_mentions(conversation_id, user_id);
