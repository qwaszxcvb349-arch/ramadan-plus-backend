-- A report that goes nowhere is worse than a refusal, so a report now carries a snapshot of what
-- was reported and who reviewed it. The row already had `status` ('open' by default): that is the
-- state, and it is not duplicated here.
--
-- The snapshot is a copy on purpose: the whole point of a report is that it survives the message
-- being deleted by whoever sent it.
ALTER TABLE reports ADD COLUMN snapshot TEXT;
ALTER TABLE reports ADD COLUMN reviewed_at TEXT;
ALTER TABLE reports ADD COLUMN reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS ix_reports_status ON reports(status, created_at);
