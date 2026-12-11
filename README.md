# RAMADAN+ backend

Server side of RAMADAN+ (رمضان بلس): accounts, profiles and usernames, friends, groups,
RAMADAN CHAT, gifts, the server-authoritative points engine, daily deeds, Fajr records,
Quran progress, notifications, and the assistant endpoint.

This repo is separate from the Android app repo on purpose: the app's CI runs on every push to
`ramadan-plus`, and a backend push landing there could cancel an app build.

## Checks

`./scripts/ci.sh` runs what CI must prove: install from the lockfile, typecheck
(`tsc --noEmit`), then the suite (`vitest run`, real workerd + real D1, no mocks).
The same three steps belong in a CI workflow; they live in `scripts/ci.sh` because
the workflow file could not be pushed with the credential available at the time.

Run the suite with `./scripts/ci.sh`, and drive the contract against a live host with
`node scripts/contract.mjs https://<host>/v1` (exits non-zero on the first divergence and
prints the request and response that disagreed). Two things to know before adding tests:
storage isolation is off (`vitest.config.ts`) because a Durable Object WebSocket
outlives a test and cannot be snapshotted, so tests must use unique ids and must
not depend on another test's leftovers; and everything runs in real workerd
against real D1, so a slow test is slow for a real reason.

## Deployed

- Base URL: https://ramadan-plus-backend.hmoo-al-king.workers.dev/v1
- Health: https://ramadan-plus-backend.hmoo-al-king.workers.dev/v1/health

## Layout

```
schema/schema.sql     D1 (SQLite) schema, idempotent
schema/seed.sql       static catalogues (badges, gifts)
src/index.ts          routing, /health, /config, /sync, WebSocket upgrade
src/routes/*.ts       one file per area of the API contract
src/domain/*.ts       points table and levels, deed rotation, gift catalogue, usernames
src/durable/inbox.ts  one Durable Object per user: holds live sockets, fans events out
tests/*.test.ts       run inside the real Workers runtime against a real D1
corpus/               the Quran text and the hadith, with their sources and terms
scripts/              corpus fetch and ingest, the end-to-end contract, the CI steps
docs/                 API contract, security model, test report, grounding design
```

## Run it

```bash
npm install
npm test                      # 115 tests, real workerd + real D1
npx wrangler dev              # local server on :8787
```

## Deploy

```bash
npx wrangler d1 create ramadan-plus            # put the id in wrangler.toml
npx wrangler d1 execute ramadan-plus --remote --file=./schema/schema.sql
npx wrangler d1 execute ramadan-plus --remote --file=./schema/seed.sql
npx wrangler secret put JWT_SECRET
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GROQ_API_KEY           # optional; assistant returns 503 without it
node scripts/apply-migration.mjs schema/migrations/0003_grounding.sql
node scripts/ingest-corpus.mjs                 # the Quran text and the hadith, ~30s
npx wrangler deploy
```

Secrets are Worker secrets. They are never written into this repo, into `wrangler.toml`, or
into logs.

## Honest limits

- No end-to-end encryption. Transport is TLS; message bodies are encrypted at rest by the
  storage provider. The app must not label the chat E2EE.
- Push notifications are stored in an in-app inbox; sending through FCM needs a service
  account that does not exist yet, so nothing pretends to push.
- Password hashing is PBKDF2-SHA256 with a per-user salt; the iteration count is a Worker
  variable so it can be raised, and it is reported in docs/SECURITY.md.
- The assistant is a hosted language model behind a strict system prompt. It is not a fatwa
  service and it says so in every answer.
