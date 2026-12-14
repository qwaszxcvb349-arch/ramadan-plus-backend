-- How a code reached the person, recorded so nothing has to guess.
--
-- Until a WhatsApp business number exists, the code is shown on the screen the person is already
-- looking at: the account it creates is real - a real user row, a real session, real messages - and
-- the only provisional part is that the code was read rather than received. That distinction is
-- recorded here, in one column nothing else trusts, instead of being implied by an empty field.
ALTER TABLE phone_verifications ADD COLUMN delivery TEXT NOT NULL DEFAULT 'whatsapp';
