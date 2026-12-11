-- Answers now carry a status: "grounded" when the server copied a stored source into the answer,
-- "declined" when it did not have one. A decline is a correct answer, not an error, so it is
-- stored like any other and replayed from the cache the same way.
ALTER TABLE assistant_messages ADD COLUMN status TEXT NOT NULL DEFAULT 'grounded';
ALTER TABLE assistant_messages ADD COLUMN decline_reason TEXT;
ALTER TABLE assistant_cache ADD COLUMN status TEXT NOT NULL DEFAULT 'grounded';
ALTER TABLE assistant_cache ADD COLUMN decline_reason TEXT;
