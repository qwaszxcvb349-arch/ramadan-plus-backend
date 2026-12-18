-- A group khatma records how many pages each member has read, but not *when*, so a screen cannot
-- say "today you read 5 of your 12". Every read is a row here: the day it happened, how many pages,
-- and the client's own id so a retried request cannot count the same pages twice.
CREATE TABLE IF NOT EXISTS group_khatma_reads (
  id         TEXT PRIMARY KEY,
  khatma_id  TEXT NOT NULL REFERENCES group_khatmas(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL,
  pages      INTEGER NOT NULL,
  read_on    TEXT NOT NULL,
  client_id  TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_group_khatma_reads_day ON group_khatma_reads(khatma_id, user_id, read_on);
CREATE UNIQUE INDEX IF NOT EXISTS ux_group_khatma_reads_client
  ON group_khatma_reads(khatma_id, user_id, client_id) WHERE client_id IS NOT NULL;

-- When a member finished their share. Null while they are still reading.
ALTER TABLE group_khatma_assignments ADD COLUMN done_at TEXT;
