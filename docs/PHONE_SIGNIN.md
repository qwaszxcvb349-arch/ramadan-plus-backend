# Phone sign-in: why it is closed, and what opens it

**Closed by default.** `PHONE_SIGNIN` is `"off"` in `wrangler.toml`, and anything other than `"on"`
- including the variable being absent - leaves the route refusing:

```
POST /v1/auth/phone/start   -> 403 {"error":{"code":"signin_disabled","message":"الدخول بالرقم متوقف مؤقتًا ..."}}
POST /v1/auth/phone/verify  -> 403 signin_disabled
POST /v1/auth/phone/resend  -> 403 signin_disabled
```

No row is written, so a closed door leaves nothing behind.

## Why

While no SMS or email sender is connected, the code is shown on the screen. Whoever types a number
is then signed in as that number. That is full impersonation of any phone in the app, and it becomes
a real danger the moment the link is shared - which it is.

The app does not need it: every device gets a real account from `POST /v1/auth/anonymous`, and a
family is joined by its code. Phone sign-in buys nothing until the code can reach the phone's owner.

## What opens it

Two things, in this order:

1. **A sender.** Either an SMS provider or an email provider, on a free plan with no card.
   The email route is already built: set `BREVO_API_KEY` and `EMAIL_FROM` as Worker secrets and the
   server emails the code instead of printing it. That path is documented in `docs/EMAIL_DELIVERY.md`
   along with the three providers that were tried and refused (Brevo wants a phone to create an API
   key, SMTP2GO wants an SMS code at signup, Mailjet's signup page failed).
2. **The switch:** `PHONE_SIGNIN=on`, as a plain variable or a Worker secret.

Until both are true, the route answers 403 and the app runs on the device account.

## The test that proves it reached the owner

Not "the request was accepted" - that proves nothing. The proof is:

1. `POST /v1/auth/phone/start {"phone": "<a number whose inbox you can read>", "email": "<that inbox>"}`
   answers `202` with `channel: "email"` and **no code in the body**.
2. The message is found in that inbox, and the six digits in it are read from there.
3. `POST /v1/auth/phone/verify` with those digits answers `201` and `GET /v1/me` shows
   `email_verified: true`.
4. A second start for a *different* address that is not the number's owner must not let somebody
   else in: the code is bound to the number it was issued for, and a code issued to another address
   is refused.

Step 2 is the one that cannot be faked, and it is the one that has never been done for this project.
