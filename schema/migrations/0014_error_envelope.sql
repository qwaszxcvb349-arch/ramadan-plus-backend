-- The client's own envelope, stored as rows.
--
-- The app posts one object: {client, install, device, events:[{at, kind, message, count, detail}]}.
-- `install` is the only thing that tells two phones apart, and `count` is the app's collapse of
-- repeats inside ten minutes: it is the only record of how often a failure actually happened, so it
-- gets a column of its own rather than being folded into the text.

ALTER TABLE client_errors ADD COLUMN install_id TEXT;
ALTER TABLE client_errors ADD COLUMN client_name TEXT;
ALTER TABLE client_errors ADD COLUMN occurrence_count INTEGER NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS ix_client_errors_install ON client_errors(install_id, received_at DESC);
