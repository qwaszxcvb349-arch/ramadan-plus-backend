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
