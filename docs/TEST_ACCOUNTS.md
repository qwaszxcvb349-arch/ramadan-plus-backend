# Test accounts: how a walk-through signs in, and how to clean up after it

A device walk signs in with a throwaway number, which creates a real account on the production
worker every run. Those accounts are flagged, listed, and deletable. Nothing else is.

## Setting the flag

The flag is set only by a request that carries the shared secret the worker holds. Two things have
to exist:

1. The worker secret, once:
   `npx wrangler secret put TEST_ACCOUNT_SECRET`
2. On the sign-in call, the same value in a header:
   ```
   POST /v1/auth/phone/verify
   x-test-account-key: <the same value>
   {"phone": "+201000000000", "code": "..."}
   ```

The flag is applied only when that call creates the account. A sign-in to an existing account does
not turn it into a test account, and a call without the header creates an ordinary account that the
admin routes will refuse to delete.

## Listing and deleting

Both routes exist only while `TEST_ACCOUNT_SECRET` is set. Without it they answer 404, like a route
that was never written. With it, they need `x-admin-key` matching the same secret; a wrong key is a
403.

- `GET /v1/admin/test-accounts` - every flagged account with its number and creation time, newest
  first, up to 200.
- `DELETE /v1/admin/test-accounts/{id}` - deletes that account and everything that hangs off it
  (dependent rows cascade). An account that is not flagged is refused with
  `400 not_a_test_account`, so this route can never delete a person's account by mistake.

## What the walk should do

Sign in with the header, run the walk, then `DELETE` the account id it was given. If the walk is
abandoned, `GET` the list and delete what it left; every entry there is safe to delete by
construction.
