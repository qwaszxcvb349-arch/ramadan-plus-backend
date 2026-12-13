-- Join requests: a group can be set so a valid join code files a request instead of letting you in.
--
-- The flag defaults to 0, which is the behaviour every existing group has: a valid code puts you in
-- at once. Turning it on turns the code into a request that an owner or admin answers.
ALTER TABLE groups ADD COLUMN join_requests_enabled INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS group_join_requests (
  id         TEXT PRIMARY KEY,
  group_id   TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  created_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT REFERENCES users(id) ON DELETE SET NULL
);

-- One open request per person per group: a second tap on the code answers with the first request.
CREATE UNIQUE INDEX IF NOT EXISTS ux_group_join_requests_pending
  ON group_join_requests(group_id, user_id) WHERE status = 'pending';
-- The list an owner or admin opens.
CREATE INDEX IF NOT EXISTS ix_group_join_requests_group ON group_join_requests(group_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_group_join_requests_user ON group_join_requests(user_id, created_at DESC);
