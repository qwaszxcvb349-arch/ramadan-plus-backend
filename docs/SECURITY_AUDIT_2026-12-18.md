# Audit: what the open phone-signin window left behind

**Date:** 2026-12-18, 02:38 UTC+2. **Against:** the production D1 database, not an estimate.

## Why

Phone sign-in was open from the day it was built until `PHONE_SIGNIN=off` was deployed on
2026-12-17 at 19:54 UTC+2 (17:54 UTC). While it was open, the code was shown on the screen, so
anyone who typed a number could sign in as that number. Closing the endpoint stops new sign-ins. It
does not end sessions that were already issued, and it does not unmake accounts that were created.

## What the database says

| Question | Answer |
| --- | --- |
| Accounts bound to a phone number | **12** |
| Refresh sessions belonging to those accounts | **44**, created between 2026-12-14 09:19 and 2026-12-17 18:45 UTC+2 |
| Phone verifications ever completed | 51 (65 rows in total, 14 still pending and unused) |
| Messages sent by those accounts | 18 |
| Group memberships held by those accounts | 5 |

Every one of the 12 accounts was created inside the open window; there are no older ones. Eleven of
the twelve numbers are in an obvious test range. One is not in the test range, and it was created on 2026-12-14 - the
first day the route worked.

**That one is identified: it was our own test, not an outsider.** The transcript of this project's
own session at 2026-12-14 09:19:14 UTC+2 records the live check of the phone route with that number,
and the answer it got back (`code_undelivered`, a six-digit code, `test: true`). The account is the
row that check created. Nothing came in through the open window from outside that we can find.

The lesson is worth keeping: a live check against production creates real rows, and an audit six days
later cannot tell a probe from an intruder unless the probe was written down. That is why
`docs/PROBE_ACCOUNTS.md` exists and why new probes should carry the test-account header.

## What was done

- **The 44 refresh sessions were deleted.** Those accounts can no longer renew a session. Their
  accounts, messages, group memberships and progress are untouched - nothing was deleted except the
  sessions, and no guest account was touched (572 guest accounts remain).
- **Access tokens are not revoked by this.** They are signed tokens with a 30-minute life, so any
  access token issued before the deletion stops working within half an hour on its own. There is no
  token blacklist, and building one for a 30-minute window is not worth the read on every request.
- The route itself stays closed: `PHONE_SIGNIN=off` is the deploy default, and anything other than
  `"on"` answers `403 signin_disabled`.

## What this does not fix, and the rule for later

The accounts themselves are still there, bound to numbers nobody proved they own. They are harmless
while the route is closed, and deleting them would delete real messages that other accounts can see.
When phone sign-in is turned back on, those accounts must be treated as unverified: their numbers
were never proven, and a returning person claiming one should have to prove it again.

The twelve, by account id, so the list is checkable without putting anybody's number in a file:

```
01M9SPPZ6J26M3ETDWDA62EQ3X   01MA2DV763M8A0JVWBRHKQ3B3F
01M9VXMQZBFZEFKMGJAKB32EQ3   01MA2DW324CRWQC59506Y9PRTV
01MA2DCRGZS3C76VS86BHSP7HN   01MA2E43CZBETAX78TQTP9X852
01MA2DEK957J4M36VYR60SMHBE   01MA2E75S9W0CK6S0JYXMBE73R
01MA2DQA01HXHEAJ36SPFDQ16B   01MA2E7JV1NKMVG8RFF9ZN6T5Q
                             01MA2E88Q9BJEGSMDZ21VWYQ7P
                             01MA2E982FEH9XAC53XJHVBSK0
```

**The rule for the release gate, written down because it is the mistake that opened this:** an OTP
delivered by **email proves control of that email address, not of the phone number** it is typed
next to. A flow that asks for a number and then emails a code to any address the caller supplies
proves nothing about the number, and it lets the caller choose which inbox receives the code. Real
phone sign-in needs a sender that reaches the number itself (SMS), or a number that was already
verified by such a sender. See `docs/PHONE_SIGNIN.md` for the gate and the test that proves delivery.
