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

## Deployed build

The worker at https://ramadan-plus-backend.hmoo-al-king.workers.dev runs the code at
commit **54a0421** (deployed 2026-12-11 09:25 EET, version id
`713714a2-ac41-4b48-b3d6-df6761130864`). It carries the Google sign-in 503, the
all-or-nothing group invites, the trimmed message bodies, a working assistant with a daily
budget, per-user conversation memory and an answer cache. `schema/migrations/0002_assistant_cache.sql`
is applied on that database; without it the assistant returns 500, so apply migrations before
deploying code that needs them.

Secrets on the service: `JWT_SECRET`, `GOOGLE_CLIENT_ID` (still the placeholder until an
OAuth client exists), `GROQ_API_KEY` (the ARTEMIS Groq key, used with Ahmed's agreement on
2026-12-11 for the time being). `ASSISTANT_MODEL` is a plain var, currently
`qwen/qwen3.8-27b`, because the shared key does not have access to
`llama-3.3-70b-versatile`; check `GET https://api.groq.com/openai/v1/models` with that key
before changing it.

The key is shared with ARTEMIS, so the two services share one rate-limit budget. RAMADAN+
therefore stops itself first: `ASSISTANT_GLOBAL_DAILY_LIMIT` (a var, 200 by default) counts every
assistant request for the whole service in `rate_limits` under the key `assistant-global`, and
past that number the endpoint answers `503 assistant_unavailable` with an Arabic message that
tells the person to try tomorrow. Raise or lower it by editing the var and redeploying; it needs
no secret and no code change.

Underneath that, the provider's per-model limits are the real ceiling. The
provider's own headers for this key on this model report `x-ratelimit-limit-requests: 1000`
and `x-ratelimit-limit-tokens: 8000` with the windows the provider sets, so a burst in one
service can slow the other. RAMADAN+ caps each user at `ASSISTANT_DAILY_LIMIT` (30) requests
a day, which bounds the app's share but does not reserve any of it.

Check which build is live with
`node scripts/contract.mjs https://ramadan-plus-backend.hmoo-al-king.workers.dev/v1`: the
contract asserts the invite refusals, the blank-message refusal, the Google 503 and a real
assistant answer, so a stale or unkeyed build fails it. On a host with no model key, run it
with `CONTRACT_ASSISTANT=unconfigured` to assert the 503 path instead.

The deploy used a scoped token created for the deploy and deleted straight afterwards; the
account keeps no standing deploy token. Create one per deploy (Workers Scripts, D1, KV,
Account Settings Read, scoped to the account), export it as `CLOUDFLARE_API_TOKEN`, run
`npx wrangler deploy`, then delete it and confirm the deletion against
`https://api.cloudflare.com/client/v4/user/tokens/verify` (401 means gone).

## Contract check

`node scripts/contract.mjs <base-url>` drives the whole contract against a live host and
exits non-zero on the first divergence, printing the request and response. Point it at the
deployed host or a local `wrangler dev`. It creates two throwaway accounts per run.

### Migrations

`schema/schema.sql` is the whole schema and is safe to re-run. Changes to an existing database
ship as a file in `schema/migrations/` and are applied once, before the deploy that needs them:

```bash
npx wrangler d1 execute ramadan-plus --remote --file schema/migrations/0002_assistant_cache.sql
```

`0002_assistant_cache.sql` adds the answer cache the assistant uses for repeated questions.
