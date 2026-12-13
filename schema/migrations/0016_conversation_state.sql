-- The per-conversation state one person keeps for themselves, and reactions on a message.
--
-- Everything here is one member's view of a shared thing: hiding it from my list, archiving it,
-- pinning it, muting it. None of it touches the other person's list, and none of it deletes a
-- message. A hidden or archived conversation still opens, still receives, and comes back to the
-- list by comparison when something newer arrives.

ALTER TABLE conversation_members ADD COLUMN hidden_at TEXT;
ALTER TABLE conversation_members ADD COLUMN archived_at TEXT;
ALTER TABLE conversation_members ADD COLUMN pinned_at TEXT;

-- One reaction per person per message, so tapping a second emoji replaces the first rather than
-- stacking. The table is small and read by message id, which is the primary key's first column.
CREATE TABLE IF NOT EXISTS message_reactions (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  emoji      TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (message_id, user_id)
);
