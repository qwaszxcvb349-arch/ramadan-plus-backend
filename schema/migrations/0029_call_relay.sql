-- Whether a call fell back to the relay, and how long the client waited for ICE before it asked.
-- Recorded so the fallback can be measured rather than assumed: a call that used the relay is a
-- call that would otherwise have failed.
ALTER TABLE calls ADD COLUMN relay_used INTEGER NOT NULL DEFAULT 0;
ALTER TABLE calls ADD COLUMN relay_waited_ms INTEGER;
