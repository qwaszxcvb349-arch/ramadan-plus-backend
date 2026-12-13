# Channels: the contract

This is section 6c of API_SPECIFICATION.md, published on its own because that file is now large
enough that some readers truncate it. Both copies are the same text; if they ever disagree, the
big file is the one that is generated from the code review and this one is stale.

## 6c. Channels

A channel is a broadcast: one owner posts, anyone who follows reads. It is not a conversation and it
has no members, no messages and no read receipts. The screen is the channel; the record is here.

`Channel` object, returned by every route below:

```json
{
  "id": "...", "name": "قناة التذكير اليومي", "handle": "daily_reminder",
  "description": "آية وحديث كل صباح", "avatar_url": null,
  "owner": { "user_id": "...", "display_name": "أحمد", "avatar_url": null },
  "follower_count": 128, "post_count": 34,
  "my_role": "owner" | "follower" | "none",
  "following": true, "muted": false,
  "share_url": "https://ramadan-plus-backend.hmoo-al-king.workers.dev/c/daily_reminder",
  "link_path": "/c/daily_reminder",
  "created_at": "ISO", "updated_at": "ISO"
}
```

`handle` is the channel's identity: unique, 3 to 30 characters of `a-z`, `0-9` and `_`, lowercased.
It is what a copy-link shares, and it never changes unless the owner changes it.

`share_url` is the whole link, served by this Worker: `https://<worker host>/c/<handle>`. Opening it
returns a small HTML page with the channel's name, description, follower and post counts and its
handle, so a copied link opens something real today. A private channel's page answers `404`, the same
answer the API gives, so a link is not a way to learn that a private channel exists. The page needs
no session and holds nothing private.

`link_path` is the same path on its own, for an app that would rather build its own deep link. `my_role` is `owner` for the creator, `follower` for someone who follows it, `none` otherwise.
`muted` is that person's own setting and is `false` for someone who does not follow it.

- `POST /channels` `{ "name": "...", "handle"?: "...", "description"?: "...", "avatar_media_id"?: "..." }`
  → `201 Channel`. The creator becomes the owner and is not a follower. `handle` is generated when
  omitted. `409` when the handle is taken ("That handle is already in use."), `400` when it does not
  match the pattern. 5 a day per person.
- `GET /channels` → `{ "items": [Channel], "next_cursor": null }`: the channels I own and the ones I
  follow, owned first, then most recently followed.
- `GET /channels/{id}` → `Channel`. Anyone signed in may read a public channel; a private one
  answers `404` unless the caller owns or follows it.
- `PATCH /channels/{id}` `{ "name"?, "handle"?, "description"?, "avatar_media_id"? }` → `200 Channel`.
  Owner only, `403` otherwise. Changing the handle frees the old one immediately.
- `DELETE /channels/{id}` → `204`, owner only. Followers and posts go with it.
- `GET /channels/by-handle/{handle}` → `Channel`, the route a copied link resolves to. `404` when
  there is no such handle, or when a private channel's caller is neither owner nor follower.
- `POST /channels/{id}/follow` → `201 { "following": true, "follower_count": 128 }`, or `200` with the
  same body if the caller already follows it. Following your own channel answers `409`. A private
  channel can only be followed after the link is known, same rule as reading it.
- `DELETE /channels/{id}/follow` → `204`. Idempotent.
- `PATCH /channels/{id}/follow` `{ "muted": true }` → `200 { "following": true, "muted": true }`.
  Mute is per follower: it stops notifications for new posts and nothing else. `404` if the caller
  does not follow the channel, because there is no setting to change.
- `POST /channels/{id}/report` `{ "reason": "spam" | "abuse" | "misinformation" | "other", "note"?: "..." }`
  → `201 { "id", "status": "received" }`. One report per person per channel; a second one answers
  `200` with the first report's id rather than a duplicate row. 5 a day per person.

### Channel posts

A post is one broadcast: text, one media item, or both. Only the owner may post.

`ChannelPost` object:

```json
{
  "id": "...", "channel_id": "...", "body": "نص المنشور",
  "media": { "id": "...", "url": "...", "kind": "image", "mime_type": "image/jpeg" } | null,
  "view_count": 412,
  "reactions": [{ "emoji": "🤲", "count": 12, "mine": false }],
  "author": { "user_id": "...", "display_name": "أحمد", "avatar_url": null },
  "created_at": "ISO", "edited_at": null, "deleted_at": null
}
```

- `POST /channels/{id}/posts` `{ "body"?: "...", "media_id"?: "..." }` → `201 ChannelPost`.
  Owner only, `403` otherwise. At least one of `body` and `media_id` is required (`400` otherwise).
  The body is trimmed and capped at 4000 characters. A new post notifies the followers who have not
  muted the channel, as the socket event `channel.post`.
- `GET /channels/{id}/posts?limit=20&cursor=` → `{ "items": [ChannelPost], "next_cursor": null }`,
  newest first. Visible to the owner, to followers, and to anyone signed in for a public channel.
- `POST /channels/{id}/posts/{post_id}/view` → `200 { "view_count": 412, "counted": true }`. A view is
  counted once per person per post, ever: the second call answers `200 { "view_count": 412,
  "counted": false }`. The counter is a stored column, not a count over a table, so reading a post
  never has to count anything.
- `PUT /channels/{id}/posts/{post_id}/reactions` `{ "emoji": "🤲" }` → `200 { "post_id", "reactions" }`.
  One reaction per person per post; a second emoji replaces the first. `DELETE` on the same path
  removes the caller's reaction and answers the same shape. Reacting requires following the channel
  or owning it.
- `DELETE /channels/{id}/posts/{post_id}` → `204`, owner only. The post becomes a tombstone with the
  body cleared, so the reaction row and the view count keep their place in a follower's feed.

- `GET /c/{handle}` (no `/v1`, no session) → the page a copied link opens: `text/html`, the channel's
  name, description, follower and post counts and its handle. `404` for an unknown handle and for a
  private channel.

Nothing here is a stub: every route above writes or reads a row. A control the screen offers must map
to one of these, and if it maps to nothing, it is a control that does nothing and should not ship.
