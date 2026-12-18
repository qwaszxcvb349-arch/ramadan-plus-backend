-- RAMADAN+ backend schema (Cloudflare D1 / SQLite)
-- Applied with: wrangler d1 execute ramadan-plus --remote --file=./schema/schema.sql
-- Every statement is idempotent so a re-run is safe.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id                TEXT PRIMARY KEY,
  account_type      TEXT NOT NULL CHECK (account_type IN ('anonymous','google','email')),
  email             TEXT,
  email_verified    INTEGER NOT NULL DEFAULT 0,
  password_hash     TEXT,
  password_salt     TEXT,
  google_sub        TEXT,
  display_name      TEXT NOT NULL,
  -- 1 while the name is the guest label the server generated; 0 once the person chose one.
  display_name_auto INTEGER NOT NULL DEFAULT 0,
  username          TEXT,
  username_changed_at TEXT,
  username_change_count INTEGER NOT NULL DEFAULT 0,
  avatar_media_id   TEXT,
  bio               TEXT,
  country           TEXT,
  timezone          TEXT NOT NULL DEFAULT 'Africa/Cairo',
  friend_code       TEXT NOT NULL,
  -- Password recovery without a mail provider: a code shown once at signup, stored only as a hash.
  recovery_code_hash        TEXT,
  recovery_code_issued_at   TEXT,
  -- Access tokens issued before this instant stop working. Set when a password is recovered or
  -- reset, so a recovery also ends whatever session the old password had.
  tokens_valid_after        TEXT,
  -- Bumped whenever the password changes. Tokens carry the epoch they were minted with, so an old
  -- token is refused by comparison rather than by clock.
  token_epoch               INTEGER NOT NULL DEFAULT 0,
  test_account INTEGER NOT NULL DEFAULT 0,
  is_suspended      INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_users_username ON users(username) WHERE username IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_users_email ON users(email) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_users_google ON users(google_sub) WHERE google_sub IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_users_friend_code ON users(friend_code);

CREATE TABLE IF NOT EXISTS devices (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_key   TEXT NOT NULL,
  name         TEXT,
  platform     TEXT,
  fcm_token    TEXT,
  locale       TEXT NOT NULL DEFAULT 'ar',
  last_seen_at TEXT NOT NULL,
  created_at   TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_devices_user_key ON devices(user_id, device_key);

CREATE TABLE IF NOT EXISTS sessions (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id         TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  refresh_hash      TEXT NOT NULL UNIQUE,
  issued_at         TEXT NOT NULL,
  expires_at        TEXT NOT NULL,
  rotated_at        TEXT,
  revoked_at        TEXT,
  replaced_by       TEXT
);
CREATE INDEX IF NOT EXISTS ix_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS ix_sessions_device ON sessions(device_id);

CREATE TABLE IF NOT EXISTS password_resets (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  used_at    TEXT
);

CREATE TABLE IF NOT EXISTS user_settings (
  user_id            TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  phone_visible_to_friends INTEGER NOT NULL DEFAULT 0,
  read_receipts      INTEGER NOT NULL DEFAULT 1,
  status_visibility  TEXT NOT NULL DEFAULT 'friends',
  notif_prayer       INTEGER NOT NULL DEFAULT 1,
  notif_suhoor       INTEGER NOT NULL DEFAULT 1,
  notif_iftar        INTEGER NOT NULL DEFAULT 1,
  notif_adhkar       INTEGER NOT NULL DEFAULT 1,
  notif_wird         INTEGER NOT NULL DEFAULT 1,
  notif_fajr         INTEGER NOT NULL DEFAULT 1,
  notif_daily_deed   INTEGER NOT NULL DEFAULT 1,
  notif_messages     INTEGER NOT NULL DEFAULT 1,
  notif_gifts        INTEGER NOT NULL DEFAULT 1,
  notif_groups       INTEGER NOT NULL DEFAULT 1,
  quiet_hours_enabled INTEGER NOT NULL DEFAULT 0,
  quiet_from         TEXT,
  quiet_to           TEXT,
  locale             TEXT NOT NULL DEFAULT 'ar',
  theme              TEXT NOT NULL DEFAULT 'dark',
  updated_at         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS friend_requests (
  id           TEXT PRIMARY KEY,
  from_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_user_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message      TEXT,
  status       TEXT NOT NULL CHECK (status IN ('pending','accepted','declined','cancelled')),
  created_at   TEXT NOT NULL,
  responded_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_friend_requests_pending
  ON friend_requests(from_user_id, to_user_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS ix_friend_requests_to ON friend_requests(to_user_id, status);

CREATE TABLE IF NOT EXISTS friends (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  friend_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, friend_id),
  CHECK (user_id < friend_id)
);

CREATE TABLE IF NOT EXISTS blocks (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, blocked_id)
);

CREATE TABLE IF NOT EXISTS reports (
  id             TEXT PRIMARY KEY,
  reporter_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_user_id TEXT NOT NULL,
  target_type    TEXT NOT NULL,
  target_id      TEXT,
  reason         TEXT NOT NULL,
  note           TEXT,
  -- 'open' | 'reviewed' | 'actioned'. Set by the owner-only queue, never by the reporter.
  status         TEXT NOT NULL DEFAULT 'open',
  created_at     TEXT NOT NULL,
  -- The message as it was when it was reported, so a deletion cannot erase the evidence.
  snapshot       TEXT,
  reviewed_at    TEXT,
  reviewed_by    TEXT REFERENCES users(id) ON DELETE SET NULL
);

-- One report per person per target (migration 0033): a repeat is the same report, not a second one.
CREATE UNIQUE INDEX IF NOT EXISTS ux_reports_reporter_target
  ON reports(reporter_id, target_type, target_id)
  WHERE target_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS groups (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  description   TEXT,
  avatar_media_id TEXT,
  owner_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  join_code     TEXT NOT NULL,
  visibility    TEXT NOT NULL DEFAULT 'private',
  -- The four group-level switches. Defaults are WhatsApp's: everyone can post, edit the info, add
  -- members and use the link. See migrations/0019_group_member_switches.sql.
  members_can_send           INTEGER NOT NULL DEFAULT 1,
  members_can_edit_info      INTEGER NOT NULL DEFAULT 1,
  members_can_add_members    INTEGER NOT NULL DEFAULT 1,
  members_can_invite_by_link INTEGER NOT NULL DEFAULT 0,
  -- When 1, a valid join code files a request instead of adding the member.
  join_requests_enabled      INTEGER NOT NULL DEFAULT 0,
  -- 0 = off, else the lifetime of a message in seconds. See migrations/0022_disappearing_messages.sql.
  disappearing_seconds       INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_groups_join_code ON groups(join_code);

CREATE TABLE IF NOT EXISTS group_join_requests (
  id         TEXT PRIMARY KEY,
  group_id   TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  created_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT REFERENCES users(id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_group_join_requests_pending
  ON group_join_requests(group_id, user_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS ix_group_join_requests_group ON group_join_requests(group_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_group_join_requests_user ON group_join_requests(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS group_members (
  group_id  TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  user_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role      TEXT NOT NULL CHECK (role IN ('owner','admin','member')),
  joined_at TEXT NOT NULL,
  PRIMARY KEY (group_id, user_id)
);
-- Per-admin rights. The owner is never listed and can do everything; a row exists only for an
-- admin, and demoting deletes it. See migrations/0018_group_admin_rights.sql.
CREATE TABLE IF NOT EXISTS group_admin_rights (
  group_id           TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  user_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  can_send_messages  INTEGER NOT NULL DEFAULT 1,
  can_edit_info      INTEGER NOT NULL DEFAULT 1,
  can_add_members    INTEGER NOT NULL DEFAULT 1,
  can_invite_by_link INTEGER NOT NULL DEFAULT 1,
  granted_at         TEXT NOT NULL,
  PRIMARY KEY (group_id, user_id)
);
CREATE INDEX IF NOT EXISTS ix_group_members_user ON group_members(user_id);

CREATE TABLE IF NOT EXISTS group_invites (
  id           TEXT PRIMARY KEY,
  group_id     TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  inviter_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  invitee_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status       TEXT NOT NULL DEFAULT 'pending',
  created_at   TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_group_invites_pending
  ON group_invites(group_id, invitee_id) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS group_reminders (
  id           TEXT PRIMARY KEY,
  group_id     TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  created_by   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text         TEXT NOT NULL,
  scheduled_at TEXT NOT NULL,
  repeat_rule  TEXT NOT NULL DEFAULT 'none',
  created_at   TEXT NOT NULL,
  -- Set when the reminder is delivered or marked stale. See migrations/0025_group_reminder_delivery.sql.
  last_fired_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_group_reminders_due ON group_reminders(scheduled_at);



CREATE TABLE IF NOT EXISTS challenges (
  id            TEXT PRIMARY KEY,
  group_id      TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  created_by    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title         TEXT NOT NULL,
  description   TEXT,
  target_type   TEXT NOT NULL,
  target_value  INTEGER NOT NULL,
  starts_at     TEXT NOT NULL,
  ends_at       TEXT NOT NULL,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS challenge_participants (
  challenge_id TEXT NOT NULL REFERENCES challenges(id) ON DELETE CASCADE,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  progress     INTEGER NOT NULL DEFAULT 0,
  joined_at    TEXT NOT NULL,
  PRIMARY KEY (challenge_id, user_id)
);

CREATE TABLE IF NOT EXISTS group_khatmas (
  id          TEXT PRIMARY KEY,
  group_id    TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  total_pages INTEGER NOT NULL DEFAULT 604,
  created_by  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_group_khatmas_group ON group_khatmas(group_id, created_at DESC);

CREATE TABLE IF NOT EXISTS group_khatma_assignments (
  khatma_id       TEXT NOT NULL REFERENCES group_khatmas(id) ON DELETE CASCADE,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  from_page       INTEGER NOT NULL,
  to_page         INTEGER NOT NULL,
  pages_read      INTEGER NOT NULL DEFAULT 0,
  updated_at      TEXT NOT NULL,
  -- When this member finished their share. Null while they are still reading it.
  done_at         TEXT,
  PRIMARY KEY (khatma_id, user_id)
);

-- One row per reading session: how many pages, on which Cairo day, and the client's own id so a
-- retried request cannot count the same pages twice.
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

CREATE TABLE IF NOT EXISTS conversations (
  id              TEXT PRIMARY KEY,
  type            TEXT NOT NULL CHECK (type IN ('direct','group')),
  group_id        TEXT REFERENCES groups(id) ON DELETE CASCADE,
  direct_key      TEXT,
  created_at      TEXT NOT NULL,
  last_message_at TEXT,
  last_seq        INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_conversations_direct ON conversations(direct_key) WHERE direct_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_conversations_group ON conversations(group_id) WHERE group_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS conversation_members (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role            TEXT NOT NULL DEFAULT 'member',
  last_read_seq   INTEGER NOT NULL DEFAULT 0,
  muted           INTEGER NOT NULL DEFAULT 0,
  -- Set when this person removed the conversation from their own list. A newer message brings it
  -- back by comparison, so nothing is deleted and the other person never sees a change.
  hidden_at       TEXT,
  archived_at     TEXT,
  pinned_at       TEXT,
  joined_at       TEXT NOT NULL,
  PRIMARY KEY (conversation_id, user_id)
);
CREATE INDEX IF NOT EXISTS ix_conversation_members_user ON conversation_members(user_id);

CREATE TABLE IF NOT EXISTS statuses (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('text','image')),
  body       TEXT,
  media_id   TEXT REFERENCES media(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  -- Always created_at + 24 hours, written down rather than recomputed, so a read is one comparison.
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_statuses_live ON statuses(expires_at);
CREATE INDEX IF NOT EXISTS ix_statuses_user ON statuses(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS message_reactions (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  emoji      TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (message_id, user_id)
);

CREATE TABLE IF NOT EXISTS push_tokens (
  token        TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform     TEXT NOT NULL DEFAULT 'android',
  device_id    TEXT,
  app_version  TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  last_sent_at TEXT,
  failure_count INTEGER NOT NULL DEFAULT 0,
  last_failure TEXT,
  disabled_at  TEXT
);
CREATE INDEX IF NOT EXISTS ix_push_tokens_user ON push_tokens(user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS client_errors (
  id          TEXT PRIMARY KEY,
  user_id     TEXT REFERENCES users(id) ON DELETE CASCADE,
  client_id   TEXT,
  dedupe_key  TEXT,
  install_id  TEXT,
  client_name TEXT,
  occurrence_count INTEGER NOT NULL DEFAULT 1,
  kind        TEXT NOT NULL,
  message     TEXT,
  detail      TEXT,
  app_version TEXT,
  platform    TEXT,
  device      TEXT,
  client_ts   TEXT,
  ip_hash     TEXT,
  raw         TEXT,
  received_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_client_errors_dedupe ON client_errors(dedupe_key);
CREATE INDEX IF NOT EXISTS ix_client_errors_received ON client_errors(received_at DESC);
CREATE INDEX IF NOT EXISTS ix_client_errors_kind ON client_errors(kind, received_at DESC);
CREATE INDEX IF NOT EXISTS ix_client_errors_install ON client_errors(install_id, received_at DESC);

CREATE TABLE IF NOT EXISTS status_views (
  status_id TEXT NOT NULL REFERENCES statuses(id) ON DELETE CASCADE,
  viewer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  seen_at   TEXT NOT NULL,
  PRIMARY KEY (status_id, viewer_id)
);

CREATE TABLE IF NOT EXISTS status_visibility_entries (
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind     TEXT NOT NULL CHECK (kind IN ('allow', 'exclude')),
  PRIMARY KEY (owner_id, user_id)
);
CREATE INDEX IF NOT EXISTS ix_status_visibility_owner ON status_visibility_entries(owner_id, kind);
CREATE INDEX IF NOT EXISTS ix_status_views_status_seen ON status_views(status_id, seen_at DESC, viewer_id DESC);

CREATE TABLE IF NOT EXISTS media (
  id          TEXT PRIMARY KEY,
  owner_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,
  mime_type   TEXT NOT NULL,
  byte_size   INTEGER NOT NULL,
  width       INTEGER,
  height      INTEGER,
  duration_ms INTEGER,
  r2_key      TEXT NOT NULL,
  sha256      TEXT,
  -- Set for a status upload: the moment its bytes disappear from KV.
  expires_at  TEXT,
  created_at  TEXT NOT NULL,
  -- View-once: NULL for ordinary media, 'sealed' / 'opened' / 'expired' otherwise.
  -- See migrations/0026_view_once.sql.
  view_once_state       TEXT,
  view_once_expires_at  TEXT,
  view_once_opened_at   TEXT,
  view_once_opened_by   TEXT,
  -- The name a document was uploaded with, returned to the client and used on download.
  filename              TEXT
);

CREATE TABLE IF NOT EXISTS messages (
  id                  TEXT PRIMARY KEY,
  conversation_id     TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  seq                 INTEGER NOT NULL,
  -- Nullable so a message can outlive its author as a tombstone: the friend keeps the shape of
  -- the conversation, the words and the media are gone, and nothing points at a live account.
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
  deleted_at          TEXT,
  -- When this message stops existing, from the group timer in force when it was sent. NULL = never.
  expires_at          TEXT,
  -- 1 when the media may be opened exactly once. See migrations/0026_view_once.sql.
  view_once           INTEGER NOT NULL DEFAULT 0,
  -- Forwarding, recorded on the row so the label is a server fact. See migrations/0030.
  forwarded           INTEGER NOT NULL DEFAULT 0,
  forwarded_from      TEXT,
  forward_count       INTEGER NOT NULL DEFAULT 0
);

-- @mentions. One row per (message, mentioned person), ids only, so a rename does not break a
-- mention. See migrations/0017_message_mentions.sql.
CREATE TABLE IF NOT EXISTS message_mentions (
  message_id      TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  created_at      TEXT NOT NULL,
  PRIMARY KEY (message_id, user_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_messages_seq ON messages(conversation_id, seq);
CREATE UNIQUE INDEX IF NOT EXISTS ux_messages_client ON messages(conversation_id, sender_id, client_id);
CREATE INDEX IF NOT EXISTS ix_messages_conversation ON messages(conversation_id, seq DESC);
CREATE INDEX IF NOT EXISTS ix_messages_expires ON messages(expires_at) WHERE expires_at IS NOT NULL;

-- Pinned messages: up to four per conversation, each with the moment it unpins itself.
CREATE TABLE IF NOT EXISTS pinned_messages (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  message_id      TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  pinned_by       TEXT REFERENCES users(id) ON DELETE SET NULL,
  pinned_at       TEXT NOT NULL,
  expires_at      TEXT NOT NULL,
  PRIMARY KEY (conversation_id, message_id)
);
CREATE INDEX IF NOT EXISTS ix_pinned_messages_conversation ON pinned_messages(conversation_id, expires_at);
CREATE INDEX IF NOT EXISTS ix_pinned_messages_expires ON pinned_messages(expires_at);
-- My mentions, newest first, and my mentions in one thread.
CREATE INDEX IF NOT EXISTS ix_message_mentions_user ON message_mentions(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_message_mentions_conversation ON message_mentions(conversation_id, user_id);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  body, content='messages', content_rowid='rowid'
);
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

CREATE TABLE IF NOT EXISTS message_receipts (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  state      TEXT NOT NULL CHECK (state IN ('delivered','read')),
  at         TEXT NOT NULL,
  PRIMARY KEY (message_id, user_id, state)
);

CREATE TABLE IF NOT EXISTS gifts (
  id           TEXT PRIMARY KEY,
  name_ar      TEXT NOT NULL,
  emoji        TEXT NOT NULL,
  description_ar TEXT,
  category     TEXT NOT NULL,
  active       INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS user_gifts (
  id              TEXT PRIMARY KEY,
  gift_id         TEXT NOT NULL REFERENCES gifts(id),
  -- A gift someone received is theirs: the sender leaving un-gives nothing, so the sender side
  -- becomes a tombstone and the recipient keeps the gift.
  from_user_id    TEXT REFERENCES users(id) ON DELETE SET NULL,
  sender_deleted  INTEGER NOT NULL DEFAULT 0,
  to_user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message         TEXT,
  conversation_id TEXT,
  created_at      TEXT NOT NULL,
  thanked_at      TEXT
);
CREATE INDEX IF NOT EXISTS ix_user_gifts_to ON user_gifts(to_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS point_accounts (
  user_id     TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  balance     INTEGER NOT NULL DEFAULT 0,
  level       INTEGER NOT NULL DEFAULT 1,
  updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS point_events (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,
  source_id  TEXT NOT NULL,
  amount     INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_point_events ON point_events(user_id, kind, source_id);

CREATE TABLE IF NOT EXISTS point_transactions (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL,
  amount        INTEGER NOT NULL,
  balance_after INTEGER NOT NULL,
  source_id     TEXT,
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_point_transactions_user ON point_transactions(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS badges (
  id        TEXT PRIMARY KEY,
  name_ar   TEXT NOT NULL,
  icon      TEXT NOT NULL,
  rule_kind TEXT,
  rule_value INTEGER
);

CREATE TABLE IF NOT EXISTS user_badges (
  user_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  badge_id  TEXT NOT NULL REFERENCES badges(id),
  earned_at TEXT NOT NULL,
  PRIMARY KEY (user_id, badge_id)
);

CREATE TABLE IF NOT EXISTS certificates (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type       TEXT NOT NULL,
  title_ar   TEXT NOT NULL,
  serial     TEXT NOT NULL,
  issued_at  TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_certificates_user_type ON certificates(user_id, type, serial);

CREATE TABLE IF NOT EXISTS titles (
  id         TEXT PRIMARY KEY,
  name_ar    TEXT NOT NULL,
  icon       TEXT NOT NULL DEFAULT '🏷️',
  rule_kind  TEXT,
  rule_value INTEGER
);

CREATE TABLE IF NOT EXISTS user_titles (
  user_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title_id  TEXT NOT NULL REFERENCES titles(id),
  earned_at TEXT NOT NULL,
  PRIMARY KEY (user_id, title_id)
);

CREATE TABLE IF NOT EXISTS frames (
  id         TEXT PRIMARY KEY,
  name_ar    TEXT NOT NULL,
  icon       TEXT NOT NULL DEFAULT '🖼️',
  rule_kind  TEXT,
  rule_value INTEGER
);

CREATE TABLE IF NOT EXISTS user_frames (
  user_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  frame_id  TEXT NOT NULL REFERENCES frames(id),
  earned_at TEXT NOT NULL,
  PRIMARY KEY (user_id, frame_id)
);

-- The title and the frame a person chose to show. Null means "none chosen", which is different
-- from "not earned": the rows in user_titles / user_frames are what says whether it is earned.
CREATE TABLE IF NOT EXISTS reward_choices (
  user_id    TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  title_id   TEXT,
  frame_id   TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS daily_assignments (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ramadan_day INTEGER NOT NULL,
  date        TEXT NOT NULL,
  deed_id     TEXT NOT NULL,
  position    INTEGER NOT NULL,
  completed_at TEXT,
  created_at  TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_daily_assignments ON daily_assignments(user_id, date, deed_id);

-- Which retired deed id is the same act as which live id, and why. Filled by
-- schema/migrations/0009_deed_catalogue.sql; nothing reads it at request time. It exists so the
-- mapping is auditable in the database and not only in a code constant.
CREATE TABLE IF NOT EXISTS deed_successors (
  old_id       TEXT PRIMARY KEY,
  new_id       TEXT NOT NULL,
  old_title_ar TEXT NOT NULL,
  new_title_ar TEXT NOT NULL,
  reason       TEXT NOT NULL,
  decided_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_deed_successors_new ON deed_successors(new_id);
CREATE INDEX IF NOT EXISTS ix_daily_assignments_user_date ON daily_assignments(user_id, date);

CREATE TABLE IF NOT EXISTS fajr_records (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, date)
);

CREATE TABLE IF NOT EXISTS quran_progress (
  user_id           TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  surah             INTEGER NOT NULL,
  ayah              INTEGER NOT NULL,
  page              INTEGER NOT NULL,
  juz               INTEGER NOT NULL,
  client_updated_at TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS quran_bookmarks (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  surah      INTEGER NOT NULL,
  ayah       INTEGER NOT NULL,
  page       INTEGER NOT NULL,
  label      TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_quran_bookmarks_user ON quran_bookmarks(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS quran_notes (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  surah      INTEGER NOT NULL,
  ayah       INTEGER NOT NULL,
  body       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_quran_notes_user ON quran_notes(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS khatma_plans (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pages_per_day INTEGER NOT NULL,
  start_date    TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'active',
  completed_at  TEXT,
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_khatma_plans_user ON khatma_plans(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS khatma_progress (
  plan_id    TEXT NOT NULL REFERENCES khatma_plans(id) ON DELETE CASCADE,
  date       TEXT NOT NULL,
  pages_read INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (plan_id, date)
);

CREATE TABLE IF NOT EXISTS notifications (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type       TEXT NOT NULL,
  title_ar   TEXT NOT NULL,
  body_ar    TEXT,
  data       TEXT,
  read_at    TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_notifications_user ON notifications(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS assistant_messages (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  question       TEXT NOT NULL,
  answer         TEXT NOT NULL,
  sources        TEXT,
  confidence     TEXT,
  status         TEXT NOT NULL DEFAULT 'grounded',
  decline_reason TEXT,
  created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_assistant_messages_user ON assistant_messages(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS rate_limits (
  key          TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (key, window_start)
);

-- Answers cached for context-free questions, so an identical question is not paid for twice.
CREATE TABLE IF NOT EXISTS assistant_cache (
  question_key   TEXT PRIMARY KEY,
  answer         TEXT NOT NULL,
  sources        TEXT,
  confidence     TEXT,
  status         TEXT NOT NULL DEFAULT 'grounded',
  decline_reason TEXT,
  hits           INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_assistant_cache_created ON assistant_cache(created_at DESC);

-- ---------------------------------------------------------------------------
-- Grounding corpus (see schema/migrations/0003_grounding.sql and docs/ASSISTANT_GROUNDING_DESIGN.md)
-- The Quran text and the graded hadith the assistant may cite. Written by
-- scripts/ingest-corpus.mjs from corpus/, never by the model.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS grounding_quran (
  id          TEXT PRIMARY KEY,
  surah       INTEGER NOT NULL,
  ayah        INTEGER NOT NULL,
  surah_name  TEXT NOT NULL,
  text        TEXT NOT NULL,
  search_text TEXT NOT NULL,
  source      TEXT NOT NULL,
  source_url  TEXT NOT NULL,
  notice      TEXT NOT NULL,
  UNIQUE (surah, ayah)
);

CREATE TABLE IF NOT EXISTS grounding_hadith (
  id             TEXT PRIMARY KEY,
  hadeeth_enc_id TEXT NOT NULL,
  collection     TEXT NOT NULL,
  number         TEXT NOT NULL,
  grade          TEXT NOT NULL,
  attribution    TEXT NOT NULL DEFAULT '',
  text           TEXT NOT NULL,
  explanation    TEXT,
  search_text    TEXT NOT NULL,
  reference      TEXT NOT NULL DEFAULT '',
  source         TEXT NOT NULL,
  source_url     TEXT NOT NULL,
  notice         TEXT NOT NULL,
  UNIQUE (collection, number)
);

CREATE INDEX IF NOT EXISTS ix_grounding_hadith_collection ON grounding_hadith(collection, number);

CREATE VIRTUAL TABLE IF NOT EXISTS grounding_search USING fts5(
  doc  UNINDEXED,
  kind UNINDEXED,
  body,
  tokenize = 'unicode61 remove_diacritics 2'
);

-- Embeddings of every stored verse and hadith, from Workers AI bge-m3.
-- Written once by scripts/embed-corpus.mjs; int8 with a per-vector scale.
CREATE TABLE IF NOT EXISTS grounding_vectors (
  id    TEXT PRIMARY KEY,
  kind  TEXT NOT NULL,
  model TEXT NOT NULL,
  dims  INTEGER NOT NULL,
  scale REAL NOT NULL,
  vec   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_grounding_vectors_kind ON grounding_vectors(kind);

-- Self-heal incidents: the app's own crash reports, and the record of what was done about them.
--
-- A row here is one bug, not one crash: the app fingerprints a failure (exception + top frame +
-- message with the varying parts stripped) and reports the fingerprint, so a crash loop is one row
-- with a count. No screen content, no message body and no token reaches this table - the app sends
-- only the exception's own words, normalised, and the device model.
--
-- Status is the loop: open -> escalated (the app has no safe repair) -> fixing (a developer agent
-- opened a pull request) -> fixed | wontfix. A report that arrives after 'fixed' reopens the row,
-- because a crash that comes back after a fix is not fixed.
CREATE TABLE IF NOT EXISTS self_heal_incidents (
  fingerprint       TEXT PRIMARY KEY,
  exception_type    TEXT NOT NULL,
  message           TEXT NOT NULL DEFAULT '',
  top_frame         TEXT NOT NULL DEFAULT '',
  app_version       TEXT NOT NULL DEFAULT '',
  device            TEXT NOT NULL DEFAULT '',
  status            TEXT NOT NULL DEFAULT 'open'
                    CHECK (status IN ('open','escalated','fixing','fixed','wontfix')),
  playbook_id       TEXT,
  note              TEXT NOT NULL DEFAULT '',
  report_count      INTEGER NOT NULL DEFAULT 1,
  first_seen        TEXT NOT NULL,
  last_seen         TEXT NOT NULL,
  first_reported_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  triage_run_at     TEXT,
  pull_request_url  TEXT,
  updated_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_self_heal_status ON self_heal_incidents(status, last_seen DESC);

-- What the loop did, in order. Written by the service and by the developer agent, never by the app.
CREATE TABLE IF NOT EXISTS self_heal_events (
  id          TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL REFERENCES self_heal_incidents(fingerprint) ON DELETE CASCADE,
  at          TEXT NOT NULL,
  actor       TEXT NOT NULL,
  kind        TEXT NOT NULL,
  detail      TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS ix_self_heal_events ON self_heal_events(fingerprint, at);

-- Channels: a broadcast one owner posts to and anyone else follows. See migrations/0024_channels.sql.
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
CREATE TABLE IF NOT EXISTS channel_reports (
  id          TEXT PRIMARY KEY,
  channel_id  TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  reporter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason      TEXT NOT NULL,
  note        TEXT,
  created_at  TEXT NOT NULL,
  UNIQUE (channel_id, reporter_id)
);

-- Who opened a view-once item. The sender's receipt is built from these rows, filtered by each
-- opener's read-receipts setting, so an opener with receipts off leaves no disclosure behind.
CREATE TABLE IF NOT EXISTS view_once_openings (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  opened_at  TEXT NOT NULL,
  PRIMARY KEY (message_id, user_id)
);
CREATE TABLE IF NOT EXISTS view_once_grants (
  id          TEXT PRIMARY KEY,
  message_id  TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  media_id    TEXT NOT NULL,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  redeemed_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_view_once_grants_message ON view_once_grants(message_id);
CREATE INDEX IF NOT EXISTS ix_media_view_once ON media(view_once_state, view_once_expires_at);

-- Calls: signalling only, media peer to peer. See migrations/0027_calls.sql.
CREATE TABLE IF NOT EXISTS calls (
  id              TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  caller_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  callee_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL,
  state           TEXT NOT NULL,
  started_at      TEXT NOT NULL,
  answered_at     TEXT,
  ended_at        TEXT,
  ended_by        TEXT REFERENCES users(id) ON DELETE SET NULL,
  end_reason      TEXT,
  -- Set when the client asked for the relay after ICE failed, and how long it waited first.
  relay_used      INTEGER NOT NULL DEFAULT 0,
  relay_waited_ms INTEGER
);
CREATE INDEX IF NOT EXISTS ix_calls_conversation ON calls(conversation_id, started_at);
CREATE INDEX IF NOT EXISTS ix_calls_open ON calls(state, started_at);
CREATE INDEX IF NOT EXISTS ix_calls_caller ON calls(caller_id, started_at);
CREATE INDEX IF NOT EXISTS ix_calls_callee ON calls(callee_id, started_at);
CREATE INDEX IF NOT EXISTS ix_reports_status ON reports(status, created_at);

-- A star keeps its own copy of what was starred. See migrations/0030.
CREATE TABLE IF NOT EXISTS starred_messages (
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message_id      TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  -- Kept so the star can still serve the file after the message is gone.
  media_id        TEXT,
  snapshot        TEXT NOT NULL,
  starred_at      TEXT NOT NULL,
  PRIMARY KEY (user_id, message_id)
);
CREATE INDEX IF NOT EXISTS ix_starred_user ON starred_messages(user_id, starred_at);
CREATE INDEX IF NOT EXISTS ix_starred_message ON starred_messages(message_id);

-- Surah facts as a grounded source kind. See migrations/0031_surah_facts.sql.
CREATE TABLE IF NOT EXISTS grounding_surah (
  id          TEXT PRIMARY KEY,
  surah       INTEGER NOT NULL UNIQUE,
  name_ar     TEXT NOT NULL,
  ayas        INTEGER NOT NULL,
  place       TEXT NOT NULL DEFAULT '',
  text        TEXT NOT NULL,
  search_text TEXT NOT NULL,
  source      TEXT NOT NULL,
  source_url  TEXT NOT NULL,
  notice      TEXT NOT NULL
);

-- Fiqh passages (migration 0032). See schema/migrations/0032_fiqh.sql for why every row carries
-- the book, the author and the school: the licence requires attribution wherever the text appears.
CREATE TABLE IF NOT EXISTS grounding_fiqh (
  id          TEXT PRIMARY KEY,
  book        TEXT NOT NULL,
  author      TEXT NOT NULL,
  died        INTEGER,
  school      TEXT NOT NULL,
  section     TEXT NOT NULL,
  seq         INTEGER NOT NULL,
  text        TEXT NOT NULL,
  search_text TEXT NOT NULL,
  source      TEXT NOT NULL,
  source_url  TEXT NOT NULL,
  notice      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_fiqh_seq ON grounding_fiqh(seq);

-- Phone sign-in (migration 0034): the lasting claim that a number belongs to an account, and the
-- disposable codes that prove it. See schema/migrations/0034_phone_auth.sql.
CREATE TABLE IF NOT EXISTS phone_numbers (
  phone       TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  verified_at TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_phone_numbers_user ON phone_numbers(user_id);
CREATE TABLE IF NOT EXISTS phone_verifications (
  id                TEXT PRIMARY KEY,
  phone             TEXT NOT NULL,
  purpose           TEXT NOT NULL CHECK (purpose IN ('signup', 'change')),
  user_id           TEXT REFERENCES users(id) ON DELETE CASCADE,
  state             TEXT NOT NULL CHECK (state IN ('awaiting', 'sent', 'consumed', 'expired')),
  verify_token_hash TEXT NOT NULL,
  code_hash         TEXT,
  attempts          INTEGER NOT NULL DEFAULT 0,
  sends             INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL,
  expires_at        TEXT NOT NULL,
  last_sent_at      TEXT,
  consumed_at       TEXT,
  wa_sender         TEXT,
  delivery_error    TEXT,
  -- 'whatsapp' when a transport delivered it, 'screen' when it was shown because no transport
  -- exists. Nothing trusts this field to mean the number was proven; it only says how the code
  -- reached the person.
  delivery          TEXT NOT NULL DEFAULT 'whatsapp',
  -- The address the code was emailed to, when it went by email. That address is what gets attached
  -- to the account, so the account's email is the one that received the code.
  delivery_target   TEXT
);
CREATE INDEX IF NOT EXISTS ix_phone_verifications_lookup ON phone_verifications(phone, purpose, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_phone_verifications_state ON phone_verifications(state, created_at DESC);
