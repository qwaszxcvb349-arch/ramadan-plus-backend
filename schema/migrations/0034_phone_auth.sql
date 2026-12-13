-- Phone numbers as an identity, and the short-lived codes that prove one.
--
-- Two tables, because the two facts have different lifetimes. `phone_numbers` is the lasting claim:
-- this number belongs to this account, verified at this time, and a number belongs to exactly one
-- account at a time. `phone_verifications` is the disposable part: one row per code sent, the code
-- stored only as a hash, with an attempt counter and a send counter so a code cannot be guessed and
-- a number cannot be flooded.
CREATE TABLE IF NOT EXISTS phone_numbers (
  phone       TEXT PRIMARY KEY,           -- E.164: '+201041688525'. The one canonical form.
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  verified_at TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_phone_numbers_user ON phone_numbers(user_id);

CREATE TABLE IF NOT EXISTS phone_verifications (
  id             TEXT PRIMARY KEY,
  phone          TEXT NOT NULL,
  -- 'signup' is both sign-up and sign-in: a code sent to a number that already has an account signs
  -- that account in. 'change' is a signed-in account moving its number to a new one.
  purpose        TEXT NOT NULL CHECK (purpose IN ('signup', 'change')),
  user_id        TEXT REFERENCES users(id) ON DELETE CASCADE,
  code_hash      TEXT NOT NULL,
  attempts       INTEGER NOT NULL DEFAULT 0,   -- wrong guesses, capped
  sends          INTEGER NOT NULL DEFAULT 0,   -- codes sent for this row, capped per hour
  created_at     TEXT NOT NULL,
  expires_at     TEXT NOT NULL,
  last_sent_at   TEXT NOT NULL,
  consumed_at    TEXT,
  -- 'sent' only when the transport confirmed delivery. A code nobody received must never be counted
  -- as sent, because the person then waits for a message that is not coming.
  delivery_state TEXT NOT NULL CHECK (delivery_state IN ('sent', 'failed')),
  delivery_error TEXT
);
CREATE INDEX IF NOT EXISTS ix_phone_verifications_lookup ON phone_verifications(phone, purpose, created_at DESC);
