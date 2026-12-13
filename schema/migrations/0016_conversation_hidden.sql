-- Hiding a conversation from one person's list, without deleting anything.
--
-- The row here is membership, so a hidden conversation stays a conversation: the messages are kept,
-- the other person's list is untouched, and the thread opens normally if they tap it. `hidden_at` is
-- only a "not in my list" marker, and a newer message brings it back by comparison rather than by a
-- write on every send.

ALTER TABLE conversation_members ADD COLUMN hidden_at TEXT;
