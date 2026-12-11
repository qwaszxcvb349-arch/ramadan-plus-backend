-- Rewards: titles (ألقاب) and frames (إطارات شخصية), plus the choice a person made.
--
-- Badges already lived in `badges` / `user_badges` and certificates in `certificates`; these are
-- the two reward kinds the prompt names that had no table. They follow the badge shape exactly,
-- rule included, because a reward's rule is data: adding a title must not need an app release,
-- and the client must never be the thing that decides a title was earned.
--
-- `reward_choices` is the selection, not the ownership. A row here says "this is the title I show";
-- `user_titles` says "this is a title I have". A selection of a reward that is not in the earned
-- table is refused by the route, and the null case means "none chosen", which is not "not earned".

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

CREATE TABLE IF NOT EXISTS reward_choices (
  user_id    TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  title_id   TEXT,
  frame_id   TEXT,
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO titles (id, name_ar, icon, rule_kind, rule_value) VALUES
  ('title_beginner', 'بداية الطريق', '🌱', 'none', 0),
  ('title_reader', 'رفيق الصفحة', '📖', 'points', 300),
  ('title_dawn', 'من رجال الفجر', '🌅', 'fajr_days', 7),
  ('title_steady', 'صاحب الثبات', '🕌', 'fajr_days', 30),
  ('title_khatma', 'خاتم الختمة', '📜', 'khatma_complete', 1),
  ('title_summit', 'أعلى المقام', '🏔️', 'points', 10000);

INSERT OR IGNORE INTO frames (id, name_ar, icon, rule_kind, rule_value) VALUES
  ('frame_plain', 'إطار بسيط', '⬜', 'none', 0),
  ('frame_crescent', 'إطار الهلال', '🌙', 'points', 100),
  ('frame_dawn', 'إطار الفجر', '🌄', 'fajr_days', 3),
  ('frame_khatma', 'إطار الختمة', '📗', 'khatma_complete', 1),
  ('frame_gold', 'إطار ذهبي', '🟨', 'points', 4000);
