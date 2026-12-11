-- Cache of answers for questions asked with no conversation context.
-- The key includes a hash of the normalised question, so the same question asked twice
-- (by anyone) is answered from storage instead of spending the shared model quota again.
CREATE TABLE IF NOT EXISTS assistant_cache (
  question_key TEXT PRIMARY KEY,
  answer       TEXT NOT NULL,
  sources      TEXT,
  confidence   TEXT,
  hits         INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_assistant_cache_created ON assistant_cache(created_at DESC);
