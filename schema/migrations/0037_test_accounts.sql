-- A walk-through account is a real account, and it must be findable and deletable afterwards.
-- The flag is set only when the request carries the shared secret the worker holds, so no ordinary
-- sign-up can mark itself a test account, and nothing else in the API reads this column.
ALTER TABLE users ADD COLUMN test_account INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_users_test_account ON users(test_account);
