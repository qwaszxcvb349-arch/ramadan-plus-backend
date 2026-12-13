-- Group reminders are delivered now, not just stored.
--
-- last_fired_at is what makes delivery exactly-once per occurrence: the reminder is moved forward in
-- the same statement that claims it, so a second run in the same window finds nothing due.
ALTER TABLE group_reminders ADD COLUMN last_fired_at TEXT;

-- The delivery query asks for reminders due before now; without this it scans the table every ten
-- minutes forever.
CREATE INDEX IF NOT EXISTS ix_group_reminders_due ON group_reminders(scheduled_at);
