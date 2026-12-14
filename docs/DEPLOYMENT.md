# Deployment

Deployed: https://ramadan-plus-backend.hmoo-al-king.workers.dev
Base path for the app: `https://ramadan-plus-backend.hmoo-al-king.workers.dev/v1`

## Cloudflare account and resources (free plan, no card)

| resource | name | notes |
|---|---|---|
| Worker | `ramadan-plus-backend` | TypeScript, Hono |
| D1 | `ramadan-plus` (`ceb5402e-9dcf-47fb-be03-1c05d14b50ba`) | 49 tables, FTS5 indexes on messages and on the grounding corpus |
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

## The grounding corpus

The Quran text and the hadith the assistant may cite live in D1, written once by
`scripts/ingest-corpus.mjs` from the files in `corpus/` (see `corpus/SOURCES.md` for where they
came from and the terms they are used under). Order matters, and this order is the one that
caused an outage when it was skipped:

```bash
export CLOUDFLARE_API_TOKEN=...      # needs D1: Edit for the migration and the ingest
node scripts/apply-migration.mjs schema/migrations/0003_grounding.sql
node scripts/ingest-corpus.mjs       # 6,236 ayat + 1,840 hadith, about 30 seconds
# verify before deploying code that reads it
```

Re-running the ingest is safe: every row is keyed by its own id, and the search index is rebuilt.

### The vectors (once, after the corpus)

```bash
export CLOUDFLARE_API_TOKEN=...      # needs Workers AI: Read, D1: Edit
npx wrangler d1 execute ramadan-plus --remote --file schema/migrations/0006_grounding_vectors.sql
node scripts/embed-corpus.mjs --skip-existing
# measured on 2026-12-11: 8,076 vectors, 1,903,847 input tokens, 2,045.85 Neurons
# (about a fifth of the 10,000/day free allowance). Re-check the count with:
#   node scripts/retrieval-probe.mjs "ما حكم صيام المريض في رمضان؟"
```

`--skip-existing` makes the pass resumable: it embeds only the documents that have no vector yet,
so a run cut short costs nothing to continue and nothing is paid for twice. The script batches by
document count times the longest document in the batch, because bge-m3 pads every text to the
longest one and caps a request at 60,000 tokens and a single text at 8,192 (about 9,500 Arabic
characters, so a longer hadith is embedded in parts and the parts averaged).

The worker needs the `[ai]` binding (`wrangler.toml`) for this. `wrangler.test.toml` is the same
file without it, because the test runtime cannot resolve the external AI worker; `tests/config.test.ts`
is the drift guard that keeps the two from diverging.
To refresh the corpus itself, `node scripts/fetch-corpus.mjs` downloads both sources again, filters
the hadith, and rewrites `corpus/SOURCES.md` with the counts it kept and dropped.

## To redeploy

```bash
export CLOUDFLARE_API_TOKEN=...   # scoped token: Workers Scripts, D1, KV, Account Settings Read
export CLOUDFLARE_ACCOUNT_ID=ae236b405c985104507afdd1bf593563
npx wrangler deploy --var "COMMIT_SHA:$(git rev-parse --short HEAD)"
```

The `--var` matters: `/v1/health` reports that commit, and a deploy without it leaves the worker
saying `"commit": "unknown"`, which is exactly the ambiguity the field exists to remove.

## Outstanding

- `GOOGLE_CLIENT_ID` currently holds a placeholder. Google Sign-In will reject every token until
  the app's OAuth client ID (package name + SHA-1 registered in Google Cloud) is set.
- `GROQ_API_KEY` is set to the ARTEMIS key, on Ahmed's instruction («استخدم مفتاح ارتميس حاليا»).
  It is shared, and its real ceiling is per-model tokens per minute, so the two projects compete.
  A second free key is his decision.
- The fasting question grounds on 2:185 and 2:183 is back in the sources the model is shown, but
  the answer itself is sometimes refused: with twelve sources a side, the model quoted 2:184's
  words while citing another verse and the guard refused it (`quote_not_in_corpus`). Either the
  prompt cap comes down or the guard re-attributes a verbatim quote to the offered source that
  contains it. That decision is Ahmed's.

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
`0009_deed_catalogue.sql` retires the first deed catalogue: it records which old id is the same act
as which live id, with the reason, and moves existing assignments onto their successor. Apply it
before deploying the code that ships the new catalogue, otherwise the mapping table is missing
(the routes still render, because the catalogue itself lives in `src/domain/deeds.ts`).
`0010_rewards.sql` adds the titles, frames and reward-choice tables and seeds both catalogues; it is
numbered 0010 because `0009_deed_catalogue.sql` landed first. Applying two files under the same
number would leave the second silently unapplied.
