# Media in chat: image, video, sticker, and view-once

This is section 6d of API_SPECIFICATION.md, published on its own because that file is now large
enough that some readers truncate it. Both copies are the same text; if they ever disagree, the big
file is the one that is generated from the code review and this one is stale.

The behaviour below is designed against what the Android client and WhatsApp's own documentation
say a view-once item does, not against an impression of it. The client-side facts (the label after
opening, the deleted local file, the four-item viewer menu, FLAG_SECURE, the quote stripping, the
absence of a view-once sticker type) come from the reverse-engineering findings handed to us; the
strings a person reads come from WhatsApp's Help Center. What the server owes the client is in this
file.

## 6d.1 Video joins image and sticker

`POST /v1/media` accepts `kind=video` from now on, with `video/mp4` and `video/quicktime` only, up to
`MEDIA_MAX_VIDEO_BYTES` (25 MB default). The type is sniffed from the bytes (`ftyp` box at offset 4),
never taken from the request's Content-Type, exactly as images and audio already are.

`POST /v1/conversations/{id}/messages` accepts `type: "video"` with a `media_id` of kind `video`.
A video message without `media_id` is a 422, the same as an image without one.

## 6d.2 What makes a message view-once

Two fields, and they have to agree:

- On upload: `POST /v1/media` with `kind=image|video` and `view_once=true` seals the file. A sealed
  file is not downloadable by anyone through `GET /v1/media/{id}` (see 6d.5).
- On send: `POST /v1/conversations/{id}/messages` with `view_once=true`.

**Or one field, for a client that would rather say it once.** `kind=image_once|video_once` on the
upload and `type: "image_once"|"video_once"` on the send are the same thing with the flag derived
server-side: the upload is sealed at birth, and the message is stored with the type the client sent
and `view_once: 1`. The stored `type` is deliberately the once-type, because the thread copies `type`
into the bubble kind - a sealed photo that came back as `type: "image"` would draw as an ordinary
photo. The media row keeps the plain kind (`image` / `video`), because that is what decides the mime
allow-list and how the bytes are served.

Both spellings are accepted at once and are not exclusive; an app that sends `type: "image"` with
`view_once: true` keeps working unchanged. What is refused is a once-type wrapped around the other
kind of file: `type: "video_once"` with a sealed `image` answers `422 view_once_type_mismatch`, so a
bubble can never claim to open something it is not.

The server refuses these combinations with `422 view_once_unsupported_type`:

| case | why |
| --- | --- |
| `view_once=true` on a `sticker` message | there is no view-once sticker type in the client, and a sticker is drawn inline, so sealing it would leave a bubble with nothing in it |
| `view_once=true` on `voice` | the app has no view-once audio viewer; the client's own types are image and video |
| `view_once=true` on any text-like type | nothing to seal |
| `view_once=true` with a media file uploaded without `view_once=true` | the bytes were already readable through the normal route, so the seal would be a lie |
| `view_once=true` without `media_id` | nothing to open |
| the same sealed `media_id` sent twice | a view-once file belongs to exactly one message; a second send would hand a second recipient the same one-time item |
| a sealed file sent **without** `view_once=true` | the bytes were sealed at upload, so sending it as an ordinary message would leave a bubble whose file nobody can fetch; the server answers `422 view_once_required` |

View-once is independent of disappearing messages. A message may carry both: `view_once` seals the
media and keeps the row after opening, `expires_at` removes the whole message when its timer runs
out. Neither flag turns the other on.

## 6d.3 The `view_once` object on a message

Every message that carries the flag returns this object. It is `null` on every other message.

```json
"view_once": {
  "state": "unopened" | "opened" | "expired",
  "expires_at": "2026-12-27T10:00:00.000Z",
  "receipt": null,
  "can_open": true
}
```

`receipt`, when it exists, is `{ "opened_at": "...", "opened_by": ["<user_id>", ...] }`.

- `state` is the account's state, not the device's. Opening is recorded once for the recipient's
  account, and every device signed into that account sees `opened` from then on. This is the server
  half of the client's `view_once` read/write tokens: the socket event in 6d.7 is how the device that
  opened tells the account's other devices.
- `expires_at` is 14 days after the message was sent. Unopened items expire; opened ones are already
  gone.
- **The receipt is separate from the state, and the sender only ever sees the receipt.** The state
  is the server's own truth about the bytes: once an item is opened the bytes are gone and no route
  will serve them, whatever the sender is told. The receipt is what the sender is allowed to know,
  and it exists **only** for the sender, and **only** when the person who opened it has read
  receipts turned on (`user_settings.read_receipts = 1`). With receipts off the sender is told
  nothing: `receipt` is `null`, the opener's id appears nowhere, and the sender's `state` stays
  `unopened` (or `expired` once the 14 days pass). The row does not flip. This matches the real
  client: with read receipts off there is no Opened receipt at all, and the sender has nothing to
  tap anyway because the sender can never open their own media.
- In a group, `receipt.opened_by` is the list the Message Info screen shows, and it names only the
  members who have receipts on. `receipt.opened_at` is the first such opening.
- `can_open` is true only for a recipient of the message, while the state is `unopened` and before
  `expires_at`. It is false for the sender, always, and false once opened or expired. It is the
  client's only instruction about whether to offer a tap.

On a view-once message the `media` object still names the file's `kind` and `mime_type`, but its
`url` is `null`: a link that answers 403 would only invite the client to show a broken image. The
sender's own copy: `can_open` is false and `GET /v1/media/{id}` refuses the file. The server
keeps the bytes until the recipient opens the item or it expires, and serves them to nobody in the
meantime except through the single-use grant in 6d.4.

## 6d.4 Opening it: one grant, one download

`POST /v1/messages/{id}/view-once/open`

| case | response |
| --- | --- |
| caller is not a member of the conversation | `404 not_found` (membership is the only key, as everywhere in chat) |
| caller is the sender | `403 view_once_sender_cannot_open` |
| the item is already opened | `410 view_once_already_opened` |
| the item has expired | `410 view_once_expired` |
| two devices of the same account race | exactly one gets `200`; the other gets `410 view_once_already_opened` |

`200`:

```json
{
  "grant": "01M9QF...",
  "url": "https://ramadan-plus-backend.hmoo-al-king.workers.dev/v1/view-once/01M9QF...",
  "kind": "image", "mime_type": "image/jpeg", "byte_size": 812345,
  "expires_at": "2026-12-13T10:52:00.000Z",
  "opened_at": "2026-12-13T10:50:00.000Z"
}
```

The grant is single-use and lives 120 seconds. The state changes to `opened` in the same statement
that mints it, so a second `open` call cannot mint a second grant.

`GET /v1/view-once/{grant}` — the only way to reach the bytes. It needs no bearer token: the grant
is the credential, which is what lets the client hand the URL straight to its media player. First
call: `200` with the bytes and the stored content type, `Cache-Control: no-store`. The bytes are
deleted from storage before the response is returned, and the grant is marked redeemed. Every later
call: `410 view_once_grant_used`, whether or not the first one succeeded in reaching the device. An
expired grant: `410 view_once_grant_expired`. A grant id that was never minted (or was swept away with
the other expired grants): `404 not_found`. A grant minted for a message that has since expired:
`410 view_once_expired`.

After that the message row stays in the thread with `state: "opened"`. The client relabels it
("View once photo, opened"); the server has nothing left to serve, which is the point.

## 6d.5 Direct access is refused

`GET /v1/media/{id}` returns `403 view_once_no_direct_access` for any sealed, opened or expired
view-once file, for every caller including the owner and including conversation members. A sealed
file is reachable only through a grant. This is deliberate and is the refusal that makes the promise
real: if the normal media route still served the file, "opened" would be a label and not a fact.

## 6d.6 Quoting one strips the media

`reply_to_message_id` may point at a view-once message. The reply's payload carries a `reply_to`
object with the quote, and the quote of a view-once message never contains a way to fetch the media:

```json
"reply_to": {
  "message_id": "...", "type": "image", "sender": { "user_id": "...", "display_name": "..." },
  "body": "شوف دي", "view_once": true,
  "media": { "kind": "image", "mime_type": "image/jpeg", "width": 1080, "height": 1440 }
}
```

No `media.id`, no `url`. Caption, dimensions, mime type and the flag stay, because a quote is a
reference to a message and not a second copy of the file. `reply_to` is `null` for replies to a
message that has been deleted.

## 6d.7 The receipt

When an item is opened, the members of the conversation other than the opener are sent
`message.view_once_opened`:

```json
{ "conversation_id": "...", "message_id": "...", "user_id": "<opener>", "opened_at": "..." }
```

It is sent **only** if the opener has read receipts on. With receipts off the event is not sent at
all, and the sender's next read of the message shows `receipt: null` and a `state` that never left
`unopened`: the file is gone and cannot be fetched by anyone, but the sender is not told that it was
opened, when, or by whom. That is the same rule that already governs `message.read`.

The client draws the "View once photo, opened" label from the receipt, not from `state`, so a sender
whose recipient keeps receipts off sees the row it saw before, while a second download is still
refused. Nothing in the payload lets the sender recover what the receipt withholds.

## 6d.8 Expiry

`state` becomes `expired` and the bytes are deleted 14 days after sending, if nobody opened it. The
sweep runs on the ten-minute cron (`purgeExpiredViewOnce`): unopened items past `expires_at` are
marked and their bytes deleted, and sealed media that was uploaded and never sent is dropped on the
same 14-day window so an unsent upload cannot sit in storage forever. The message row stays, with
`state: "expired"`, so the thread keeps its shape ("View once photo, expired").

## 6d.9 What the server does not do, and says so

- **No thumbnail is generated.** The server does not decode images or video. If the app shows a
  blurred placeholder before opening, it draws it from the message's own metadata. A client that
  wants a real thumbnail uploads one as its own media file and puts its id in
  `metadata.thumbnail_media_id`; that file is served through the normal route and is not sealed.
- **No screenshot detection.** The client sets FLAG_SECURE on the viewer, which is the only defence
  there is; nothing on the server can tell that a screen was photographed by another device.
- **No forward, save or copy rule to enforce.** Those controls are the client's. The server's part is
  that the bytes stop existing after one open, which is what makes a saved copy impossible after the
  fact.
- **No per-device state.** `opened` is per account. A second device that was offline when the item
  was opened learns it from the socket event or from the next fetch, and can never open it again.
