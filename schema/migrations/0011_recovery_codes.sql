-- Password recovery for email accounts, without a mail provider.
--
-- There is no transactional email service on this project (every one that can send to an arbitrary
-- address wants a verified domain, and a domain wants a card), so a reset link has nowhere to go.
-- The free path that actually works is a code generated when the account is made: shown to the
-- person once, stored here only as a SHA-256 hash, single use, and rotated every time it is used
-- or reissued. It is the same shape as the password itself: if the database leaks, the codes in it
-- are not usable.
--
-- The emailed-code endpoints (/password/reset/request and /confirm) stay in place for the day a
-- provider exists; until then they answer 202 and send nothing.

ALTER TABLE users ADD COLUMN recovery_code_hash TEXT;
ALTER TABLE users ADD COLUMN recovery_code_issued_at TEXT;

-- Access tokens are signed JWTs, so revoking a refresh session is not enough: a token already in
-- someone's hands keeps working until it expires. A recovery is usually a response to exactly that,
-- so it also moves this line, and requireAuth refuses anything issued before it.
ALTER TABLE users ADD COLUMN tokens_valid_after TEXT;
-- The epoch is what actually enforces it: a token carries the epoch it was minted with.
ALTER TABLE users ADD COLUMN token_epoch INTEGER NOT NULL DEFAULT 0;
