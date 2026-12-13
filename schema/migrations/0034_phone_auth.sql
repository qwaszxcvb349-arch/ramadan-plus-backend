-- Phone sign-in over WhatsApp, opt-in by the person, free by construction.
--
-- Nobody pushes a code at a number here. The app shows a link that opens WhatsApp to the business
-- number with a word already typed; the person sends it, which opens the 24-hour service window, and
-- the bot answers with the code inside that window. Meta charges per authentication template but not
-- for service messages inside a window the user opened (first 1,000 a month), and a business with no
-- payment method still gets that allowance - which is the only shape of this that costs nothing.
--
-- Two tables: the lasting claim that a number belongs to an account, and the disposable verification
-- that carries a code from "waiting for the person to message us" to "used".
CREATE TABLE IF NOT EXISTS phone_numbers (
  phone       TEXT PRIMARY KEY,           -- E.164: '+201041688525'. The one canonical form.
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  verified_at TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_phone_numbers_user ON phone_numbers(user_id);

CREATE TABLE IF NOT EXISTS phone_verifications (
  id                TEXT PRIMARY KEY,
  phone             TEXT NOT NULL,
  purpose           TEXT NOT NULL CHECK (purpose IN ('signup', 'change')),
  user_id           TEXT REFERENCES users(id) ON DELETE CASCADE,
  -- 'awaiting' means the person has been given a link and nothing has been sent; the code does not
  -- exist yet. 'sent' means the bot answered inside a window the person opened. Only a 'sent' code
  -- can be verified, which is what stops "code sent" from ever meaning "queued and forgotten".
  state             TEXT NOT NULL CHECK (state IN ('awaiting', 'sent', 'consumed', 'expired')),
  -- The token in the prefilled message, stored only as a hash. It is what ties the person's WhatsApp
  -- message back to the row the app created, even when the number they typed is not the number they
  -- message from.
  verify_token_hash TEXT NOT NULL,
  code_hash         TEXT,
  attempts          INTEGER NOT NULL DEFAULT 0,
  sends             INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL,
  expires_at        TEXT NOT NULL,
  last_sent_at      TEXT,
  consumed_at       TEXT,
  -- The number the person actually messaged from, as WhatsApp reports it. It must be the number they
  -- typed, or the proof is of a different number than the one being claimed.
  wa_sender         TEXT,
  delivery_error    TEXT
);
CREATE INDEX IF NOT EXISTS ix_phone_verifications_lookup ON phone_verifications(phone, purpose, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_phone_verifications_state ON phone_verifications(state, created_at DESC);
