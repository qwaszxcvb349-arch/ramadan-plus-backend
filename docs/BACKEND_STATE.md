# The backend, as it stands

Written 2026-12-13. Facts here were measured on the deployed service, not assumed; the evidence for
each number is named next to it.

## What is deployed

One Cloudflare Worker, `ramadan-plus-backend`, at
`https://ramadan-plus-backend.hmoo-al-king.workers.dev` (all routes under `/v1`), with one D1
database `ramadan-plus`, on the Workers Free plan. No card, no paid product, no trial. A daily cron
(`0 3 * * *`) purges expired statuses and 30-day-old error rows. Media lives in Workers KV, written
with a 24-hour TTL for status pictures and no expiry for avatars and message media.

Routes: accounts and devices, Google and email sign-in with recovery codes, friends, blocks,
reports, groups and invites, conversations and messages with a WebSocket, gifts, points, badges,
deeds, Fajr records, Quran progress/bookmarks/notes/khatma, statuses, the AI assistant with a
grounded corpus, self-heal incident intake, the app's error log, and one-call `/sync`.

## What it costs

Nothing per month, and it must stay that way. The ceilings that come with that, from Cloudflare's
own documentation (D1 pricing and limits pages, read 2026-12-13):

| Free ceiling | Value | Resets |
|---|---|---|
| D1 rows written | 100,000 per day | 00:00 UTC (02:00 Cairo) |
| D1 rows read | 5,000,000 per day | 00:00 UTC |
| D1 storage | 500 MB per database, 5 GB per account | never |
| D1 databases | 10 | n/a |
| Queries per Worker invocation | 50 | n/a |
| KV writes | 1,000 per day | 00:00 UTC |

## What breaks first, and what the person sees

**Writes, not reads, and not the Worker.** Measured with the GraphQL analytics API for this account:

| UTC day | rows read | rows written |
|---|---|---|
| 2026-12-11 | 923,616 | **104,783** |
| 2026-12-12 | 404,312 | 6,630 |
| 2026-12-13 (to 05:25) | 39,883 | 715 |

2026-12-11 crossed the 100,000 write ceiling, and that is what refused account creation that day.
D1's rule is that once the daily write limit is hit, queries are refused until the reset, so the
whole API answers `503 storage_exhausted` with `retry_at` at the next midnight UTC, and the app shows
its "the server cannot save right now, try again shortly" message. Nothing is lost; it comes back by
itself at 02:00 Cairo.

The ceiling is spent by building as much as by people: the corpus ingest (8,076 vectors) and test
runs are what pushed 2026-12-11 over. Ordinary app traffic is small by comparison: 715 rows written
in the first five hours of 2026-12-13, with a handful of test phones.

At roughly 40-60 rows written per active person per day (30 of them are that person's daily deed
list, written once), the write ceiling is about **2,000 daily active people**. Reads are not the
binding constraint: a `/sync` reads tens of rows, so 5M a day is tens of thousands of requests.

**The Worker itself has not failed.** Over 2026-12-11 00:00 to 2026-12-13 06:00 UTC the analytics API
records 2,051 invocations, 2,030 `success`, 21 `clientDisconnected`, and **0 errors**. The 500s that
appeared under a synthetic 800-connection load were D1's overload guard
(`D1 DB is overloaded. Too many resources consumed within a 10 second window.`), not a Worker defect;
they now answer `503 database_busy` with `Retry-After`, with one jittered retry on the account lookup
and on `/me`.

**A phone with no DNS is not the server.** The app's own error log (24 rows, 40 hits, 8 installs,
2026-12-12 21:06 to 2026-12-13 04:44 UTC) contains one cause only: `Unable to resolve host
"ramadan-plus-backend.hmoo-al-king.workers.dev": No address associated with hostname`, on `/me`,
`/friends` and `/friends/requests`. No request reached Cloudflare, no 4xx or 5xx was seen, and the
crash table is empty. That is the device's network, and the app reports it correctly.

## The one lever left, if the ceiling ever binds for real

The 30 deed rows per person per day are the largest single write cost. They exist so the day's list
is stable across devices. Deriving the assignment ids from the person and the date instead would
remove those 30 writes and leave only the completions, roughly a 6-30x cut in the dominant write
cost. It changes the shape of `assignment_id`, which the app stores, so it is a decision, not a
cleanup.

## @mentions in group chat

A message carries `mentions: string[]` (the mentioned user ids) and `mention_users`
(`{user_id, display_name, avatar_url}[]`, named as they are now). Both come back on every message
in a thread, on search results, on the last message of a conversation row, on the send response,
and in the `message.new` socket event.

Ids, not names: the mention is a link to a person, so renaming that person or the group does not
break it, and the words the person typed stay in `body` exactly as typed. Only ids that are members
of the conversation at send time are kept; an id that is not a member is dropped rather than
rejecting the send, so a stale picker cannot fail a message. The response shows what was kept.

`message_mentions(message_id, user_id, conversation_id, created_at)` is the table, one row per
mentioned person, written in the same D1 batch as the message. Deleting a message deletes its
mention rows. `ix_message_mentions_user` makes "my mentions, newest first" one index scan and
`ix_message_mentions_conversation` does the same per thread; the route that serves them is not
written yet.

The composer's picker uses `GET /groups/{id}/members`, which returns
`{items: [{user_id, display_name, avatar_url, role, joined_at, points}], next_cursor: null}` to a
member of the group and 404 to anyone else. That route predates mentions and needed no change.
