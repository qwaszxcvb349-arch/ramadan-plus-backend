-- Channels: a broadcast one owner posts to and anyone else follows.
--
-- Not a conversation: no messages table, no read receipts, no membership. A channel has an owner, a
-- handle that a copied link resolves to, posts, one view row per person per post, and one reaction
-- row per person per post. view_count is stored on the post so reading a post never counts rows.
CREATE TABLE IF NOT EXISTS channels (
  id              TEXT PRIMARY KEY,
  owner_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name            TEXT NOT NULL,
  handle          TEXT NOT NULL,
  description     TEXT,
  avatar_media_id TEXT,
  visibility      TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public','private')),
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_channels_handle ON channels(handle);
CREATE INDEX IF NOT EXISTS ix_channels_owner ON channels(owner_id, created_at DESC);

CREATE TABLE IF NOT EXISTS channel_followers (
  channel_id  TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  muted       INTEGER NOT NULL DEFAULT 0,
  followed_at TEXT NOT NULL,
  PRIMARY KEY (channel_id, user_id)
);
CREATE INDEX IF NOT EXISTS ix_channel_followers_user ON channel_followers(user_id, followed_at DESC);

CREATE TABLE IF NOT EXISTS channel_posts (
  id         TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  author_id  TEXT REFERENCES users(id) ON DELETE SET NULL,
  body       TEXT,
  media_id   TEXT REFERENCES media(id) ON DELETE SET NULL,
  view_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  edited_at  TEXT,
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_channel_posts_channel ON channel_posts(channel_id, created_at DESC);

-- One view per person per post, ever. The row is the guard; view_count is the cheap read.
CREATE TABLE IF NOT EXISTS channel_post_views (
  post_id   TEXT NOT NULL REFERENCES channel_posts(id) ON DELETE CASCADE,
  user_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  viewed_at TEXT NOT NULL,
  PRIMARY KEY (post_id, user_id)
);

CREATE TABLE IF NOT EXISTS channel_post_reactions (
  post_id    TEXT NOT NULL REFERENCES channel_posts(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  emoji      TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (post_id, user_id)
);

-- One report per person per channel; a second one answers with the first.
CREATE TABLE IF NOT EXISTS channel_reports (
  id          TEXT PRIMARY KEY,
  channel_id  TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  reporter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason      TEXT NOT NULL,
  note        TEXT,
  created_at  TEXT NOT NULL,
  UNIQUE (channel_id, reporter_id)
);
