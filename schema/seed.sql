-- Static catalogue rows. Idempotent.

INSERT OR IGNORE INTO badges (id, name_ar, icon, rule_kind, rule_value) VALUES
  ('points_100', 'بداية', '🌱', 'points', 100),
  ('points_500', 'مواصل', '🌿', 'points', 500),
  ('points_1000', 'مثابر', '🌟', 'points', 1000),
  ('fajr_3', 'رجال الفجر ٣', '🌅', 'fajr_days', 3),
  ('fajr_7', 'رجال الفجر ٧', '🌄', 'fajr_days', 7),
  ('fajr_15', 'رجال الفجر ١٥', '🕌', 'fajr_days', 15),
  ('fajr_30', 'رجال الفجر ٣٠', '🏅', 'fajr_days', 30),
  ('khatma_complete', 'ختمة كاملة', '📖', 'khatma_complete', 1);

-- Titles (ألقاب) and frames (إطارات شخصية). Same shape as badges: the rule is data, so a title
-- can be added or retuned without an app release. `none` means everyone has it from the start.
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

INSERT OR IGNORE INTO gifts (id, name_ar, emoji, description_ar, category) VALUES
  ('gift_lantern', 'فانوس رمضان', '🏮', 'فانوس يضيء المحادثة.', 'classic'),
  ('gift_dates', 'تمر الإفطار', '🌴', 'طبق تمر للإفطار.', 'iftar'),
  ('gift_water', 'كوب ماء', '💧', 'ماء بارد على الإفطار.', 'iftar'),
  ('gift_coffee', 'قهوة السحور', '☕', 'فنجان قهوة للسحور.', 'suhoor'),
  ('gift_moon', 'هلال', '🌙', 'هلال رمضان.', 'classic'),
  ('gift_star', 'نجمة', '⭐', 'نجمة في سماء رمضان.', 'classic'),
  ('gift_quran', 'مصحف', '📖', 'مصحف هدية.', 'quran'),
  ('gift_beads', 'سبحة', '📿', 'سبحة للذكر.', 'worship'),
  ('gift_prayer_mat', 'سجادة صلاة', '🕌', 'سجادة صلاة.', 'worship'),
  ('gift_roses', 'ورد', '🌹', 'وردة تهنئة.', 'greeting'),
  ('gift_dua', 'دعوة', '🤲', 'دعوة صادقة.', 'greeting'),
  ('gift_heart', 'قلب', '💚', 'محبة في الله.', 'greeting'),
  ('gift_sweet', 'حلوى العيد', '🍬', 'حلوى العيد.', 'eid'),
  ('gift_fireworks', 'فرحة العيد', '🎉', 'فرحة العيد.', 'eid'),
  ('gift_kahk', 'كحك العيد', '🥮', 'كحك العيد.', 'eid');
