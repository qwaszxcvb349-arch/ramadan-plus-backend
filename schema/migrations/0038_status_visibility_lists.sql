-- Two more ways to address a status: everybody except a few, and only a few.
--
-- The list lives in its own table rather than a JSON column, because the read that matters is
-- "may this viewer see this owner's statuses", and that is one indexed lookup per pair.
CREATE TABLE IF NOT EXISTS status_visibility_entries (
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind     TEXT NOT NULL CHECK (kind IN ('allow', 'exclude')),
  PRIMARY KEY (owner_id, user_id)
);

CREATE INDEX IF NOT EXISTS ix_status_visibility_owner ON status_visibility_entries(owner_id, kind);

-- The viewers sheet pages newest first, so the sort needs a key that matches it.
CREATE INDEX IF NOT EXISTS ix_status_views_status_seen ON status_views(status_id, seen_at DESC, viewer_id DESC);
