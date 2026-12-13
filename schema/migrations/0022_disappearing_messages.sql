-- Disappearing messages, per group.
--
-- The timer lives on the group: 0 (off), 24 hours, 7 days or 90 days. A message takes the timer that
-- was in force when it was sent, stored as its own expires_at, so changing the timer later neither
-- resurrects old messages nor kills ones already sent. Every read filters on expires_at, and the
-- daily cron deletes the rows that have expired so they do not accumulate.
ALTER TABLE groups ADD COLUMN disappearing_seconds INTEGER NOT NULL DEFAULT 0;
ALTER TABLE messages ADD COLUMN expires_at TEXT;

-- The read filter and the purge both want this.
CREATE INDEX IF NOT EXISTS ix_messages_expires ON messages(expires_at) WHERE expires_at IS NOT NULL;
