/**
 * When a view-once item may be opened, and what a caller is allowed to know about it.
 *
 * The two questions are deliberately separate. `state` is the server's truth about the bytes: once
 * opened, they are gone and no route serves them. `receipt` is what the sender may know, and it
 * exists only when the person who opened the item has read receipts turned on. A sender whose
 * recipient keeps receipts off sees a row that never flips, which is what the real client does.
 */

export const VIEW_ONCE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const VIEW_ONCE_GRANT_TTL_MS = 120 * 1000;

export type ViewOnceState = "sealed" | "opened" | "expired";

/**
 * Message types that can be view-once. A sticker cannot: the client has no such type.
 *
 * `image_once` and `video_once` are the same message as `image` and `video` with the seal set, and
 * they are here so the type the client sends is the type the thread reads back: the bubble kind is
 * copied from `type`, and a sealed photo that arrived as a plain `image` would draw as a normal one.
 */
export const VIEW_ONCE_MESSAGE_TYPES = ["image", "video", "image_once", "video_once"] as const;

export function isViewOnceType(type: string): boolean {
  return (VIEW_ONCE_MESSAGE_TYPES as readonly string[]).includes(type);
}

/** What a caller sees on a message that carries the flag. */
export interface ViewOnceView {
  state: "unopened" | "opened" | "expired";
  expires_at: string | null;
  receipt: { opened_at: string; opened_by: string[] } | null;
  can_open: boolean;
}

interface ViewOnceRow {
  view_once_state: string | null;
  view_once_expires_at: string | null;
  view_once_opened_at: string | null;
  view_once_opened_by: string | null;
  sender_id: string | null;
}

/**
 * The object on a message.
 *
 * `opener` is the caller's own opening, when they are the person who opened it: their own action is
 * always theirs to know. `receipt` is built by the caller from the openings that are allowed to be
 * disclosed, which is why it is passed in rather than read off the row.
 */
export function viewOnceView(
  row: ViewOnceRow,
  callerId: string,
  now: Date,
  receipt: { opened_at: string; opened_by: string[] } | null,
): ViewOnceView {
  const expired = !!row.view_once_expires_at && new Date(row.view_once_expires_at).getTime() <= now.getTime();
  const isSender = row.sender_id === callerId;
  const state: ViewOnceView["state"] =
    row.view_once_state === "opened"
      ? isSender
        ? // The sender is told only what the receipt tells them.
          receipt
          ? "opened"
          : "unopened"
        : "opened"
      : row.view_once_state === "expired" || expired
        ? "expired"
        : "unopened";
  return {
    state,
    expires_at: row.view_once_expires_at ?? null,
    receipt: isSender ? receipt : null,
    can_open:
      !isSender && row.view_once_state === "sealed" && !expired,
  };
}
