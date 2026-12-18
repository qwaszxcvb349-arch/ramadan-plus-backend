-- Whether the name on an account is one the server made up for a guest, or one the person chose.
-- Without this the app cannot tell "ضيف xcQ" (nobody named this account yet) from a name somebody
-- actually typed, so it kept showing the guest label in the chat after the person had set their
-- name locally and never sent it.
ALTER TABLE users ADD COLUMN display_name_auto INTEGER NOT NULL DEFAULT 0;
-- Every account created before this column existed was named by the server at sign-up.
UPDATE users SET display_name_auto = 1 WHERE account_type = 'anonymous' AND display_name LIKE 'ضيف %';
