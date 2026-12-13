-- The four group-level switches a plain member's abilities depend on.
--
-- WhatsApp's model: each is "all members" or "only admins", and the default is all members. The
-- per-admin rights from 0018 stay as a refinement on top of these, and the owner is never limited
-- by either layer.
--
-- Consequence worth knowing: before this, only the owner and admins could edit a group's info or
-- rotate its invite link. With members_can_edit_info and members_can_invite_by_link defaulting to
-- 1, members may now do both, which is WhatsApp's behaviour. Setting either to 0 restores the old
-- rule for a group.
ALTER TABLE groups ADD COLUMN members_can_send INTEGER NOT NULL DEFAULT 1;
ALTER TABLE groups ADD COLUMN members_can_edit_info INTEGER NOT NULL DEFAULT 1;
ALTER TABLE groups ADD COLUMN members_can_add_members INTEGER NOT NULL DEFAULT 1;
ALTER TABLE groups ADD COLUMN members_can_invite_by_link INTEGER NOT NULL DEFAULT 1;
