# Deployment

Deployed: https://ramadan-plus-backend.hmoo-al-king.workers.dev
Base path for the app: `https://ramadan-plus-backend.hmoo-al-king.workers.dev/v1`

## Cloudflare account and resources (free plan, no card)

| resource | name | notes |
|---|---|---|
| Worker | `ramadan-plus-backend` | TypeScript, Hono |
| D1 | `ramadan-plus` (`ceb5402e-9dcf-47fb-be03-1c05d14b50ba`) | 46 tables, FTS5 index on messages |
| KV | `MEDIA_KV` (`c5e703c77f074a9f9d4555e6c8f09a21`) | media bytes; R2 is not used because enabling it requires a payment method |
| Durable Object | `Inbox` (SQLite-backed class) | one per user, holds that user's WebSockets |

Worker secrets (set with `wrangler secret put`, never in the repo):
`JWT_SECRET`, `GOOGLE_CLIENT_ID`, and `GROQ_API_KEY` when the assistant is enabled.

## Free-plan limits that matter

- 100,000 requests/day, 10 ms CPU per request. PBKDF2 at 100k iterations fits, measured live.
- D1: 5 GB storage, 100k rows written/day.
- KV: 1 GB storage, **1,000 writes/day**, 100k reads/day. Media uploads share that budget.
- Durable Objects: SQLite-backed classes are available on the free plan.
- A Worker on `workers.dev` took about 30 seconds to become reachable after the first deploy.

## To redeploy

```bash
export CLOUDFLARE_API_TOKEN=...   # scoped token: Workers Scripts, D1, KV, Account Settings Read
export CLOUDFLARE_ACCOUNT_ID=ae236b405c985104507afdd1bf593563
npx wrangler deploy
```

## Outstanding

- `GOOGLE_CLIENT_ID` currently holds a placeholder. Google Sign-In will reject every token until
  the app's OAuth client ID (package name + SHA-1 registered in Google Cloud) is set.
- `GROQ_API_KEY` is not set, so `/v1/assistant/ask` returns `503 assistant_unavailable` instead
  of a fake answer.

## Known gap: the deployed worker is one build behind

The worker at https://ramadan-plus-backend.hmoo-al-king.workers.dev is running commit
**d016f05**. The repo is ahead of it (see `git log`). One behaviour differs, and only one:

- `POST /v1/auth/google` on the live host still answers `401 unauthorized` ("Google token
  rejected") because it predates the configuration check.
- The repo answers `503 google_sign_in_unavailable` with a plain message, which is what
  `docs/API_SPECIFICATION.md` now documents. This is the behaviour the app should expect
  once deployed.

Nothing else differs. The fix is one deploy:

```bash
export CLOUDFLARE_API_TOKEN=...   # scoped: Workers Scripts, D1, KV, Account Settings Read
npx wrangler deploy
```

Do it with a token created for the deploy and revoked right after; the account has no
standing deploy token and should not keep one. Verify the change with
`curl -s -o /dev/null -w '%{http_code}' -X POST https://ramadan-plus-backend.hmoo-al-king.workers.dev/v1/auth/google`
(503 means deployed, 401 means still behind).

## Contract check

`node scripts/contract.mjs <base-url>` drives the whole contract against a live host and
exits non-zero on the first divergence, printing the request and response. Point it at the
deployed host or a local `wrangler dev`. It creates two throwaway accounts per run.
