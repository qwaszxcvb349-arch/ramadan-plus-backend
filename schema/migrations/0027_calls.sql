-- Calls: signalling only. The Worker records that a call happened and relays the offer, the answer
-- and the ICE candidates; the media never touches it.
--
-- There is no free TURN relay left (Metered's Open Relay resolves to a documentation address and
-- freeturn.net no longer exists), so the client connects peer to peer over STUN. The call log here
-- records the outcome either way, which is what makes "missed" and "declined" honest instead of
-- guessed by the client.
CREATE TABLE IF NOT EXISTS calls (
  id              TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  caller_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  callee_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL,           -- 'audio' | 'video'
  state           TEXT NOT NULL,           -- 'ringing' | 'answered' | 'declined' | 'missed' | 'ended'
  started_at      TEXT NOT NULL,
  answered_at     TEXT,
  ended_at        TEXT,
  ended_by        TEXT REFERENCES users(id) ON DELETE SET NULL,
  end_reason      TEXT                     -- 'hangup' | 'declined' | 'missed' | 'busy' | 'failed'
);
CREATE INDEX IF NOT EXISTS ix_calls_conversation ON calls(conversation_id, started_at);
CREATE INDEX IF NOT EXISTS ix_calls_open ON calls(state, started_at);
CREATE INDEX IF NOT EXISTS ix_calls_caller ON calls(caller_id, started_at);
CREATE INDEX IF NOT EXISTS ix_calls_callee ON calls(callee_id, started_at);
