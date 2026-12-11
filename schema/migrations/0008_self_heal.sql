-- Self-heal: incidents reported by the app, and the record of what was done about them.
--
-- The app fingerprints its own failures and reports the fingerprint, so this table holds one row
-- per bug rather than one per crash. Nothing personal is stored: the exception's own words with
-- the varying parts stripped, the frame it came from, the app version and the device model.
--
-- `first_reported_by` is nullable and ON DELETE SET NULL because deleting an account must not take
-- the record of a bug with it: the defect outlives whoever hit it.
--
-- Status is the loop: open -> escalated -> fixing -> fixed | wontfix. A report arriving after
-- 'fixed' reopens the row; the route does that, not a trigger, so the transition is visible in the
-- code that decides it.

CREATE TABLE IF NOT EXISTS self_heal_incidents (
  fingerprint       TEXT PRIMARY KEY,
  exception_type    TEXT NOT NULL,
  message           TEXT NOT NULL DEFAULT '',
  top_frame         TEXT NOT NULL DEFAULT '',
  app_version       TEXT NOT NULL DEFAULT '',
  device            TEXT NOT NULL DEFAULT '',
  status            TEXT NOT NULL DEFAULT 'open'
                    CHECK (status IN ('open','escalated','fixing','fixed','wontfix')),
  playbook_id       TEXT,
  note              TEXT NOT NULL DEFAULT '',
  report_count      INTEGER NOT NULL DEFAULT 1,
  first_seen        TEXT NOT NULL,
  last_seen         TEXT NOT NULL,
  first_reported_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  triage_run_at     TEXT,
  pull_request_url  TEXT,
  updated_at        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_self_heal_status ON self_heal_incidents(status, last_seen DESC);

CREATE TABLE IF NOT EXISTS self_heal_events (
  id          TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL REFERENCES self_heal_incidents(fingerprint) ON DELETE CASCADE,
  at          TEXT NOT NULL,
  actor       TEXT NOT NULL,
  kind        TEXT NOT NULL,
  detail      TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS ix_self_heal_events ON self_heal_events(fingerprint, at);
