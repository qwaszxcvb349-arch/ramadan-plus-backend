# What is proven, and how

One row per feature on the server side, with the strongest evidence that exists for it. Three values,
and only three:

- **live** - a real request or real socket event against the deployed worker, with the response
  recorded in a report to the app side.
- **sandbox** - the test suite and the local runtime only. The code may be right; nobody has watched
  it work on the real worker.
- **not proven** - written, or designed, and nothing has exercised it.

A test suite passing is not a substitute for a live call, and this file never pretends otherwise.

| feature | status | evidence |
| --- | --- | --- |
| accounts, devices, anonymous auth, refresh | live | two-account proof run against the worker |
| profile, settings, read-receipts toggle | live | used by the view-once receipt proof |
| friends, requests, blocks | live | used by every two-account proof since |
| direct conversations | live | used by every two-account proof since |
| groups: create, invite, accept, leave, remove | live | two-account group proof |
| group admin rights and the four member switches | live | per-switch live run |
| group join requests | live | live run with system lines |
| group invite link and reset | live | live run |
| messages: text, image, voice, sticker, video | live | view-once proof (image, video), media tests |
| media upload, download, delete, quota | live | view-once proof |
| mentions | live | live run |
| replies and the quote object | live | view-once proof, step 17 |
| pinned messages | live | live run (pin, list, unpin, expiry) |
| pins: newest-first order, three-pin limit | live | live run: order `[رسالة 3, رسالة 2, رسالة 1]`, fourth pin 409 |
| pins: who may unpin (direct: either side; group: owner or admin) | live | live run: other participant 204, plain member 403 |
| disappearing messages | live | live run with two accounts |
| reactions (store, one per person, aggregate) | live | live run: add, replace, remove, aggregate |
| `message.reaction` socket event | live | same run, event received on the other socket |
| cross-conversation search | live | live run |
| channels: 15 routes plus the landing page | live | per-route live run, 19 checks |
| group reminders: delivery, stale, daily | live | two cron ticks, notifications read back |
| view-once: open, grant, refusals, expiry, receipt | live | 17 numbered live calls |
| view-once: the media path after the grant | live | bytes served once, 12 bytes, then 410 |
| once-types `image_once` / `video_once` end to end | live | live run: upload `kind=image_once` → `kind: image`, `view_once: true`, `url: null`; `kind=video_once` → `kind: video`, sealed; send `type: image_once` → 201 with `type: image_once`, state `unopened`, sender `can_open: false`; the recipient's thread reads `image_once` with `can_open: true`; open 200, second open 410 `view_once_already_opened`; the sender's row then reads `opened` with the receipt; `video_once` around an image file 422 `view_once_type_mismatch`; a plain `video` message still 201 |
| view-once: a blurred preview of a sealed row | not proven, and not planned | there is no image pipeline in the worker, so no blurred thumbnail is produced; the sealed row carries no preview and no media url |
| calls: ring, answer, decline, end, signal relay | live | 17 numbered live calls |
| calls: the contract in spec 6f, response shapes verbatim | live | re-run against the deployed worker: ring 201 with the Call object, answer 200 `{id, state, answered_at}`, signal 204, relay 200 with `relay_path`, end 200, read 200 with `direction: incoming` for the callee, answer again 409 `call_not_ringing`, answer from the caller 403, relay before 3s 409 `relay_too_soon`, second call 409 `call_already_in_progress`, group call 422 `calls_not_supported_in_groups`, a stranger 404 |
| calls: missed-call timeout, both logs | live | same run, steps 13-16 |
| calls: media between two phones | **not proven** | no WebRTC stack in the sandbox and one egress address; the SDP and ICE in the proof were hand-written payloads the server relayed |
| calls: relay fallback over Durable Objects | live | live run: too-soon refused, 6-second request recorded, a frame crossed each way, an outsider refused, both sockets closed on hangup |
| calls: the relay carrying real audio | not proven | the frames in the live run were strings, not an Opus stream from a phone |
| message edit | live | live run: sender's edit 200 with `edited` and mentions, somebody else 403 |
| forward with a forwarded marker | live | live run: forwarded to a third account, `forwarded: true`, `forward_count: 1` |
| starred messages | live | live run: star survived the sender's delete, listed from the snapshot with `message_exists: false` |
| star: per-message `starred` flag and `GET /messages/{id}/star` | live | live run: flag false before, true for the person who starred, false for the sender on the same message; the single-message route answered `starred: true` with a timestamp, then false after unstar; an outsider got 404 |
| reports: a repeat report by the same person is the same report | live | live run: first report 201 `duplicate: false`, the repeat 200 `duplicate: true` with the same `report_id`; an outsider reporting the same message got 404. Migration 0033 removed 2 duplicate rows that were already in the live table |
| documents and a general file kind | live | live run: PDF uploaded with its Arabic name, sent, downloaded as an attachment; over-size 413; unlisted type 415 |
| documents: the 1 GB project wall | sandbox | the check exists and is tested, but reaching 1 GB live was not attempted |
| reports: snapshot of the reported message | live | 9 numbered live calls; the snapshot survived the sender deleting the message |
| reports: owner-only queue, status change | live | same run: owner 200, everybody else 404, `actioned` recorded with who and when |
| reports: queue disabled when no owner is set | live | same run, step 1: `503 reports_queue_disabled` |
| push: FCM credential accepted | live | Google answered `UNREGISTERED` for a fake token, which only a valid credential produces |
| push: a real notification on a real phone | **not proven** | no phone has ever registered a token; `push_tokens` has had zero rows |
| push: the ring of an incoming call reaches FCM | live | a call was started for a callee with a registered fake token; `GET /push/tokens` then read `failure_count: 1`, `last_failure: "token_invalid"`, `disabled_at` set - FCM's own rejection of that token, which is only possible if the server really called FCM with it |
| push: a backgrounded phone actually ringing | **not proven** | needs a real device token; the push is sent and FCM answers, but no phone has ever received one |
| AI assistant: answers, declines, cap | live | 12-question live run: 5 grounded, 7 declined, 0 errors |
| AI assistant: a refusal never labelled grounded | live | live run: the Fajr-in-Cairo question now returns declined/limited, not grounded/high |
| AI assistant: provider failure rate | live | the 503s were provider rate limits, named in the log with the provider's own message |
| AI assistant: the Workers AI fallback answers when the primary is rate-limited | live | 12 questions 3 s apart, version 5cd4dce1: 11 grounded, 1 declined, **0 busy, 0 503**. Before the fix on the same 12: 4 grounded, 8 busy. Median 1.8 s on an unspent minute, 4.5 s once the Groq minute was spent and the fallback took over |
| AI assistant: the fallback's model id | live | it had been dead since 2026-05-30 (`5028: @cf/meta/infire-llama-3.1-8b-instruct was deprecated`) and answered nothing for months; the id is now `@cf/meta/llama-3.3-70b-instruct-fp8-fast`, with `@cf/meta/llama-4-scout-17b-16e-instruct` behind it. `/v1/health` names the fallback that is actually bound |
| AI assistant: a general question is answered, not refused | live | «ايه عاصمة مصر؟» → 200 `status: general`, `sourced: false`, `sources: []`, answer «عاصمة مصر هي القاهرة.», `disclaimer_ar` = «السؤال ده مش سؤال شرعي، فالإجابة دي من معرفة عامة ومش من مصدر شرعي.» (version c6784c39) |
| AI assistant: a religious question still needs a source | live | «ما حكم صيام الحامل في رمضان؟» → 200 grounded, cites `f:00647`, `sourced: true` |
| AI assistant: «ما هو أفضل وقت للسحور؟» | live, fixed | 200 `grounded`, `sourced: true`, cites **`f:00622` and `q:2:187`** (version 5be44250). Three things were in the way, in this order: the guard refused the answer twice because the model put a single word in quotation marks («مفضلا») that is in no source; the verse was retrieved but ranked seventh, behind six fiqh passages; and when it was shown last the model did not use it. Now a retrieved verse takes the first slot in the prompt, and a one-word quotation is unwrapped instead of failing the answer |
| AI assistant: 5 sources instead of 7 | live, rejected | 12-question run with `MAX_PROMPT_SOURCES = 5`: 8 grounded, 4 declined, and «ما حكم صيام المسافر؟» went back to declined. Reverted to 7, which measures 11 grounded / 1 declined |
| AI assistant: surah facts (114 rows, verse counts, longest surah) | live | live run: «كم عدد آيات سورة البقرة؟» → grounded, cites `s:2`, "عدد آيات سورة البقرة 286 آية"; «ما أطول سورة في القرآن الكريم؟» → grounded, cites `s:2`, البقرة, 286 |
| AI assistant: a stored decline is not replayed | live | the same two questions declined from the cache before the fix, with the declined rows still in `assistant_cache`, and answered after it |
| AI assistant: fiqh corpus ingested | live | 2,089 passages of بداية المجتهد in D1, 2,089 rows in the index (counted live after the import) |
| AI assistant: a fiqh question answered with attributed positions | live | 10 of the 12 measured questions re-asked after the ingest: «ما هو دعاء القنوت؟» → grounded citing `f:00279`, «ما وقت صلاة العشاء؟» → `f:00200`, «ما حكم من أفطر متعمدًا…» → `f:00649`, «كفارة إفطار رمضان» → `f:00657`; all four were declines before |
| AI assistant: the twelve-question coverage | live | after the ingest: 8 grounded, 4 declined of all 12; declines left are عدد أيام رمضان, فضل صيام رمضان, الفجر في القاهرة, صيام المريض (the last one `unverified`, not `insufficient`) |
| AI assistant: «ما حكم من جامع أهله في نهار رمضان؟» after the ingest | live | grounded, cites `f:00649` and `f:00652`, confidence limited, answer opens «ذكر المصدر أن الجمهور على أن الواجب… القضاء والكفارة» |
| radio relay: the stream plays over https | live | `GET /v1/radio/cairo` → `200`, `content-type: audio/mpeg`, `access-control-allow-origin: *`, `cache-control: no-store`, and the bytes are real audio (`file`: MPEG ADTS, layer III, 64 kbps, 44.1 kHz). Version 7794c9d8 |
| radio relay: the http hop is gone | live | the station answers https with `302` to `http://n02.radiojar.com/...`; the worker follows it on the server, so the browser only ever sees the https relay |
| radio relay: Range and preflight | live, with a measured limit | `OPTIONS` → `204` with `access-control-allow-headers: range`; a `Range` header is forwarded. The station serves **no ranges at all**, so the relay answers `200` and advertises `accept-ranges: none` on a HEAD rather than promising a seek it cannot do - a `206` is passed through if the station ever sends one |
| radio relay: a dead stream is not a silent player | sandbox | a non-2xx upstream answers `502 radio_unavailable`, covered by `tests/radio.test.ts` |
| self-heal intake | sandbox | test suite only |
| phone sign-in: start, webhook, verify, resend | sandbox | 9 tests with a stubbed Cloud API: the link, the signed webhook minting a code, verification opening a session, the same number signing in twice as one account, a mismatched sender refused, five wrong guesses, an expired code, the resend cooldown |
| phone sign-in: the routes on the deployed worker | live | `POST /auth/phone/start` → 503 `whatsapp_not_configured` with nothing stored; the webhook → 401 `invalid_signature` unsigned and 403 on a wrong handshake token; a non-E.164 number → 400 with the E.164 message. Version db5cd53f, migration 0034 applied |
| phone sign-in: a real code reaching a real phone | **not proven** | needs a Meta business number and an app; the Cloud API calls in the tests are stubbed |
| phone sign-in: a code on the screen when no sender exists | sandbox | 200 `code_undelivered` with the code and `test: true`, stored hashed with `delivery: 'screen'`, and verify opens a real session with it |
| phone sign-in by email, one account for both halves | sandbox | Brevo HTTP API stubbed: the code emailed to the address, the address masked in the response, `delivery: 'email'` with the address recorded, and verify creating one account with `account_type: 'email'`, the verified email and the phone row, a second sign-in landing on the same account |
| phone sign-in by email: a real email to a real address | **not proven** | needs a Brevo account and a verified sender; every send so far was stubbed |
| finding an account by verified number, and messaging your own | sandbox | exact lookup 200/404, a direct conversation with a non-friend opens, and a self-chat message persists and is read by a refreshed second session |
| phone sign-in: the webhook's signature check | sandbox | an unsigned webhook is refused with 401 and mints nothing |

Anything not in this table has not been claimed anywhere.
