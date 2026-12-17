# Wiring the app to the server

The client is `client/api-client.js`. Copy it into the app as-is. It has no dependencies, it never
throws, and every function answers `{ ok, data }` or `{ ok, error }`.

The only line to change is `BASE_URL` at the top if the worker moves.

**The rule that keeps the app offline-first:** call these functions from a screen when it opens, and
treat `{ ok: false }` as "not synced right now" - never as a reason to block the Quran, a deed, or
anything stored on the device. Nothing here is required to read, log, or use the app.

## Signing in - the family screen, first run

```js
const started = await signInWithPhone(phone, { deviceId, deviceName });
// started.data.delivery === "screen"  → show started.data.code on the screen, with the note
// started.data.delivery === "email"   → ask for the code that arrived, nothing to show
const done = await signInWithPhone(phone, { code, deviceId, deviceName });
// done.data.user, done.data.tokens; the client keeps the session itself
```
`signInWithPhone` with no code sends one. With a code it completes the sign-in and stores the
tokens. `isSignedIn()` tells a screen whether to ask at all.

While `delivery === "screen"`, the copy must say the code is temporary and shown on the screen - it
was not sent anywhere. That is the server's own wording in `note_ar`; use it rather than inventing
one.

## Family / group - "انضم بكود"

```js
const joined = await joinGroupByCode("4F7K2Q");
// ok and data.status === "member"   → the group is joined; open it
// ok and data.status === "pending"  → the group asks the owner first; say "طلبك وصل"
// error.code === "not_found"        → "مفيش جروب بالكود ده"
// error.code === "conflict"         → already a member; just open it
```

## Home screen - one call for everything

```js
const state = await sync();
// data.points, data.settings, data.quran.progress, data.daily, data.rewards, data.fajr_days
```
Use it when the screen opens and after a sign-in on a new device. On `{ ok: false }` render from
local storage exactly as today.

## Backup - the settings screen

```js
const file = await backup();       // file.data is the whole account, as JSON
await saveAsFile(file.data, "ramadan-plus-backup.json");

const back = await restore(file.data, { mode: "merge" });   // or "replace"
// back.data.restored.bookmarks === { restored: 12, skipped: 0 }
// back.data.ignored lists what a file cannot put back: points, badges, identity, devices
```
Say plainly what a restore does not do: it never touches points, badges, the account name, phone
numbers or devices, and `merge` never overwrites what is already there. `replace` clears and rebuilds
only the worship rows (Quran progress, bookmarks, notes, khatma, fajr, deed completions).

## Assistant

```js
const answer = await askAssistant("كم صفحة أقرأ قبل العشاء؟");
// answer.data.answer (text), answer.data.sources, answer.data.credits
```
The model key is on the server. Nothing in the app should hold a key of any kind - if a key is still
in the app build, that is a bug to fix on the app side, not something this client needs.

## Errors worth handling by name

| `error.code` | What the screen says |
| --- | --- |
| `offline` | «مفيش نت دلوقتي» and keep going offline |
| `email_required` | the server can email the code now: ask for the address |
| `not_found` | «مفيش حاجة بالكود ده» (group code, or a status that is gone) |
| `conflict` | already done; open it instead of asking again |
| `validation_failed` | a field is wrong; `error.fields` names which |
| `rate_limited` | «حاول بعد شوية» |
