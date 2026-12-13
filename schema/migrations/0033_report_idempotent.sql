-- A second report of the same thing by the same person is the same report.
--
-- Before this, a person tapping «بلّغ» twice - or retrying after a dropped response - wrote two
-- rows, and the owner's queue showed the same message twice. The row is what a moderator reads, so
-- a duplicate is not harmless noise: it inflates one person's complaint and makes the queue lie
-- about how many people reported something.
--
-- The rule is per reporter, per target: the same person reporting the same message again gets the
-- row that already exists. A different person reporting the same message is a new row, which is the
-- number that matters. Reports with no target id (a user report carries target_user_id instead) are
-- left alone by the partial index.
DELETE FROM reports
 WHERE target_id IS NOT NULL
   AND rowid NOT IN (
     SELECT MIN(rowid) FROM reports WHERE target_id IS NOT NULL GROUP BY reporter_id, target_type, target_id
   );
CREATE UNIQUE INDEX IF NOT EXISTS ux_reports_reporter_target
  ON reports(reporter_id, target_type, target_id)
  WHERE target_id IS NOT NULL;
