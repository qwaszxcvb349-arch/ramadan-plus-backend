-- Account deletion: a message and a gift must be able to outlive their author.
--
-- Deleting a person used to delete every message they ever sent, from their friend's copy of the
-- conversation too, so the friend was left reading their own replies to nothing. The message row
-- now stays, keeps its seq and its created_at so the thread keeps its shape, and loses its words,
-- its media and its sender. Same for a gift: what someone received is theirs, so the sender side
-- becomes a tombstone instead of taking the gift with it.
--
-- SQLite cannot drop a NOT NULL in place, so both tables are rebuilt in the standard
-- create-copy-drop-rename way. Every row is copied, the indexes and the search triggers are
-- recreated, and the message search index is rebuilt from the copied rows.

PRAGMA defer_foreign_keys = true;

-- Dropping the old messages table runs its cascades, which would take the delivery and read
-- receipts with it. They are lifted out first, into a table with no foreign keys, and put back
-- after the rebuild: a migration must not cost anyone a read receipt.
CREATE TABLE message_receipts_backup AS SELECT * FROM message_receipts;
DROP TABLE message_receipts;

CREATE TABLE messages_rebuilt (
  id                  TEXT PRIMARY KEY,
  conversation_id     TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  seq                 INTEGER NOT NULL,
  sender_id           TEXT REFERENCES users(id) ON DELETE SET NULL,
  sender_deleted      INTEGER NOT NULL DEFAULT 0,
  type                TEXT NOT NULL,
  body                TEXT,
  media_id            TEXT REFERENCES media(id) ON DELETE SET NULL,
  metadata            TEXT,
  reply_to_message_id TEXT,
  client_id           TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  edited_at           TEXT,
  deleted_at          TEXT
);

INSERT INTO messages_rebuilt
  (id, conversation_id, seq, sender_id, sender_deleted, type, body, media_id, metadata,
   reply_to_message_id, client_id, created_at, edited_at, deleted_at)
SELECT
   id, conversation_id, seq, sender_id, 0, type, body, media_id, metadata,
   reply_to_message_id, client_id, created_at, edited_at, deleted_at
FROM messages;

DROP TABLE messages;
ALTER TABLE messages_rebuilt RENAME TO messages;

CREATE UNIQUE INDEX IF NOT EXISTS ux_messages_seq ON messages(conversation_id, seq);
CREATE UNIQUE INDEX IF NOT EXISTS ux_messages_client ON messages(conversation_id, sender_id, client_id);
CREATE INDEX IF NOT EXISTS ix_messages_conversation ON messages(conversation_id, seq DESC);

CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, body) VALUES (new.rowid, COALESCE(new.body,''));
END;
CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, body) VALUES('delete', old.rowid, COALESCE(old.body,''));
END;
CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, body) VALUES('delete', old.rowid, COALESCE(old.body,''));
  INSERT INTO messages_fts(rowid, body) VALUES (new.rowid, COALESCE(new.body,''));
END;

-- Rebuild the external-content index from the copied rows, so search never answers from a
-- half-written index after the swap.
INSERT INTO messages_fts(messages_fts) VALUES('rebuild');

CREATE TABLE message_receipts (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  state      TEXT NOT NULL CHECK (state IN ('delivered','read')),
  at         TEXT NOT NULL,
  PRIMARY KEY (message_id, user_id, state)
);
INSERT INTO message_receipts (message_id, user_id, state, at)
SELECT message_id, user_id, state, at FROM message_receipts_backup;
DROP TABLE message_receipts_backup;

CREATE TABLE user_gifts_rebuilt (
  id              TEXT PRIMARY KEY,
  gift_id         TEXT NOT NULL REFERENCES gifts(id),
  from_user_id    TEXT REFERENCES users(id) ON DELETE SET NULL,
  sender_deleted  INTEGER NOT NULL DEFAULT 0,
  to_user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message         TEXT,
  conversation_id TEXT,
  created_at      TEXT NOT NULL,
  thanked_at      TEXT
);

INSERT INTO user_gifts_rebuilt
  (id, gift_id, from_user_id, sender_deleted, to_user_id, message, conversation_id, created_at, thanked_at)
SELECT id, gift_id, from_user_id, 0, to_user_id, message, conversation_id, created_at, thanked_at
FROM user_gifts;

DROP TABLE user_gifts;
ALTER TABLE user_gifts_rebuilt RENAME TO user_gifts;

CREATE INDEX IF NOT EXISTS ix_user_gifts_to ON user_gifts(to_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_user_gifts_from ON user_gifts(from_user_id);
