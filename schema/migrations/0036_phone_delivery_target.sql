-- Where the code went, when it went by email.
--
-- The account created by phone sign-in keeps the address the code was emailed to, because that is
-- the recovery identity for the account. Storing it on the verification row keeps the route honest:
-- the address attached to the account is the address that actually received the code, not one the
-- client claimed afterwards.
ALTER TABLE phone_verifications ADD COLUMN delivery_target TEXT;
