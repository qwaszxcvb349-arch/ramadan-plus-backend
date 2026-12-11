-- The deed catalogue is replaced: 45 new deeds under ids `deed-NN`, and the 45 that shipped
-- before them retired under ids `deed_NN`. The catalogue itself lives in code (src/domain/deeds.ts)
-- so a test can hash its words; this file holds only the part the database has to know: which old
-- id is the same act as which new id, and why that was asserted.
--
-- The reason column is the point. `new_id` alone would let a future reader believe that every
-- mapping is a match of equals, so each row says in words what made the two lines the same act.
-- A row is never added for a merely similar deed: «غض البصر» is not «ترك معصية تعرفها» and has no
-- successor, and neither do the other 24 retired deeds without a counterpart.
--
-- The last statement moves rows written under the old ids onto their successor, so a person who
-- was assigned «الوتر» before the change is not left holding a retired deed today. It only moves a
-- row when the same person does not already hold the new id on that date; the unique index
-- ux_daily_assignments(user_id, date, deed_id) would otherwise reject the update, and a row that
-- cannot move is fine: it still renders, retired, with its successor id beside it.

CREATE TABLE IF NOT EXISTS deed_successors (
  old_id       TEXT PRIMARY KEY,
  new_id       TEXT NOT NULL,
  old_title_ar TEXT NOT NULL,
  new_title_ar TEXT NOT NULL,
  reason       TEXT NOT NULL,
  decided_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_deed_successors_new ON deed_successors(new_id);

INSERT OR REPLACE INTO deed_successors (old_id, new_id, old_title_ar, new_title_ar, reason, decided_at) VALUES
  ('deed_01', 'deed-01', 'قراءة صفحة من القرآن', 'قراءة صفحة من القرآن', 'Same title in the live catalogue: one act, only the id format changed.', '2026-12-11T11:40:00Z'),
  ('deed_02', 'deed-19', 'أذكار الصباح', 'أذكار الصباح', 'Same title in the live catalogue: one act, only the id format changed.', '2026-12-11T11:40:00Z'),
  ('deed_03', 'deed-20', 'أذكار المساء', 'أذكار المساء', 'Same title in the live catalogue: one act, only the id format changed.', '2026-12-11T11:40:00Z'),
  ('deed_05', 'deed-02', 'الاستغفار مئة مرة', 'الاستغفار مئة مرة', 'Same title in the live catalogue: one act, only the id format changed.', '2026-12-11T11:40:00Z'),
  ('deed_06', 'deed-03', 'الصلاة على النبي ﷺ مئة مرة', 'الصلاة على النبي ﷺ مئة مرة', 'Same title in the live catalogue: one act, only the id format changed.', '2026-12-11T11:40:00Z'),
  ('deed_08', 'deed-06', 'صدقة اليوم', 'صدقة اليوم', 'Same title in the live catalogue: one act, only the id format changed.', '2026-12-11T11:40:00Z'),
  ('deed_10', 'deed-29', 'بر الوالدين', 'بر الوالدين', 'Same title in the live catalogue: one act, only the id format changed.', '2026-12-11T11:40:00Z'),
  ('deed_12', 'deed-15', 'حفظ آية جديدة', 'حفظ آية جديدة', 'Same title in the live catalogue: one act, only the id format changed.', '2026-12-11T11:40:00Z'),
  ('deed_14', 'deed-13', 'قيام الليل', 'قيام الليل', 'Same title in the live catalogue: one act, only the id format changed.', '2026-12-11T11:40:00Z'),
  ('deed_15', 'deed-17', 'الوتر', 'صلاة الوتر', 'Same act: the new line names the prayer («صلاة الوتر») that the old line left as «الوتر».', '2026-12-11T11:40:00Z'),
  ('deed_16', 'deed-12', 'الضحى', 'صلاة الضحى', 'Same act: the new line names the prayer («صلاة الضحى») that the old line left as «الضحى».', '2026-12-11T11:40:00Z'),
  ('deed_17', 'deed-18', 'السنن الرواتب', 'السنن الرواتب', 'Same title in the live catalogue: one act, only the id format changed.', '2026-12-11T11:40:00Z'),
  ('deed_18', 'deed-07', 'إفطار صائم', 'إفطار صائم', 'Same title in the live catalogue: one act, only the id format changed.', '2026-12-11T11:40:00Z'),
  ('deed_23', 'deed-23', 'إصلاح بين الناس', 'إصلاح بين متخاصمين', 'Same act: «إصلاح بين متخاصمين» is «إصلاح بين الناس» with its object made explicit.', '2026-12-11T11:40:00Z'),
  ('deed_24', 'deed-11', 'زيارة مريض', 'زيارة مريض', 'Same title in the live catalogue: one act, only the id format changed.', '2026-12-11T11:40:00Z'),
  ('deed_25', 'deed-10', 'قضاء حاجة محتاج', 'مساعدة محتاج', 'Same act of practical help: a need met («قضاء حاجة محتاج») against a person helped («مساعدة محتاج»).', '2026-12-11T11:40:00Z'),
  ('deed_27', 'deed-30', 'الدعاء للمسلمين', 'الدعاء للمسلمين', 'Same title in the live catalogue: one act, only the id format changed.', '2026-12-11T11:40:00Z'),
  ('deed_35', 'deed-36', 'صلاة الجماعة', 'صلاة في جماعة', 'Same act, word order only: «صلاة الجماعة» and «صلاة في جماعة».', '2026-12-11T11:40:00Z'),
  ('deed_38', 'deed-09', 'إماطة الأذى', 'إماطة الأذى', 'Same title in the live catalogue: one act, only the id format changed.', '2026-12-11T11:40:00Z'),
  ('deed_41', 'deed-34', 'تخفيف استخدام الهاتف', 'ساعة بلا هاتف', 'Same intention, and the new line gives it a measure: «تخفيف استخدام الهاتف» against «ساعة بلا هاتف».', '2026-12-11T11:40:00Z'),
  ('deed_43', 'deed-04', 'دعاء لوالديك', 'الدعاء للوالدين', 'Same act: «دعاء لوالديك» and «الدعاء للوالدين».', '2026-12-11T11:40:00Z');

UPDATE daily_assignments AS a
   SET deed_id = m.new_id
  FROM deed_successors AS m
 WHERE a.deed_id = m.old_id
   AND NOT EXISTS (
     SELECT 1 FROM daily_assignments AS b
      WHERE b.user_id = a.user_id AND b.date = a.date AND b.deed_id = m.new_id
   );
