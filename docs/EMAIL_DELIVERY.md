# Email delivery: what was tested and why it is not live

The sign-in code is meant to arrive by email. It does not, because no free transactional sender
was available to this project. This note exists so the search is not run again from scratch.

## The constraints it had to meet

- **No card, ever.** The project owner will not put a payment method on an account.
- **No phone number.** The agent running the search had no number that could receive a code, and
  would not use the owner's number for a provider signup.
- **Must send to arbitrary recipients without buying a domain.** Sign-in codes go to whatever
  address a new user gives us.
- **Must have an HTTP send API.** Cloudflare Workers cannot open an SMTP connection, so SMTP-only
  providers are out no matter how generous the free tier is.

## What each provider failed on

| Provider | Free tier, no card | Phone needed | Sends without a bought domain | Outcome |
| --- | --- | --- | --- | --- |
| Brevo | Yes, 300/day, no card | **Yes.** Creating an API key requires phone verification: "Add a phone number - Verifying your account by phone so you can: ... Create an API key" | Yes (single sender) | Account created and email-confirmed, no API key |
| SMTP2GO | Yes, 1,000/month, 200/day, "No credit card required" | **Yes.** Signup form asks for "Enter SMS Verification Code - Please enter the 5 digit code sent to your phone" | Yes (single sender email, 5 on free plan) | No account |
| Mailjet | Free tier exists | No phone field on the signup form | Not established | Signup page returned its own error page ("Something went wrong on our end"); no account created |

Conclusion: free transactional sending without a card and without a phone is not reliably
available. Do not shop for another provider without first checking whether the plan now needs a
phone at or before API key creation, because that is where both of the ones that got furthest
stopped.

## What would change this

- **One phone verification, once.** Brevo's account already exists and is email-confirmed; only the
  phone step stands between it and a live sender. That needs the owner's own phone and his code.
- **A domain we control.** Domain authentication replaces the phone step at several providers. It
  costs money and DNS work, so it is not a same-night option.

## Where that leaves the product

- Tonight: the on-screen code is the sign-in path. It is real - the account it creates is a real
  account - but the code is shown on the screen and says so, in Arabic and in English, in the
  response body (`delivery: "screen"`).
- The moment a sender exists (`BREVO_API_KEY` and `EMAIL_FROM` set, or any replacement), a request
  that names no address stops printing a code and answers `400 email_required`. That is the switch
  in `src/routes/phone-auth.ts`, and it is the change that must be deployed together with the
  sender.
- **A build for anyone but the owner needs email live first.** A code on a screen is fine for the
  person testing their own build; it is not a sign-in flow for other people.
