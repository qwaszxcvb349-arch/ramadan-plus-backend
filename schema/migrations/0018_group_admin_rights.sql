-- What each admin of a group is allowed to do.
--
-- The owner is never listed here and can always do everything. A row exists only for a promoted
-- admin, and the row is deleted the moment that person is demoted, so "admin without a row" cannot
-- linger with stale powers. All four rights default to 1, which is exactly what an admin could do
-- before this table existed, so a group that never touches the screen behaves as it always did.
CREATE TABLE IF NOT EXISTS group_admin_rights (
  group_id           TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  user_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  can_send_messages  INTEGER NOT NULL DEFAULT 1,
  can_edit_info      INTEGER NOT NULL DEFAULT 1,
  can_add_members    INTEGER NOT NULL DEFAULT 1,
  can_invite_by_link INTEGER NOT NULL DEFAULT 1,
  granted_at         TEXT NOT NULL,
  PRIMARY KEY (group_id, user_id)
);
