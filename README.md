# FameSurge

Run content on every site you own from one dashboard. Operated by logstar.dev.

| Path | What it is | Deploys to |
| --- | --- | --- |
| `apps/site` | Marketing site (static, bundled into a Worker) | famesurge.com |
| `apps/web` | Dashboard (React + Vite, Workers Static Assets) | app.famesurge.com |
| `apps/api` | API (Hono on Workers, D1) and the public Content API at `/v1` | api.famesurge.com |
| `apps/docs` | Publishing API docs, `llms-full.txt`, `openapi.json` | docs.famesurge.com |
| `packages/db` | Drizzle schema; migrations are written to `apps/api/migrations` | |
| `packages/shared` | Roles, permissions, Zod schemas and API types used by both apps | |

## Run it locally

Needs Node 22 and pnpm 9.

```sh
pnpm install
cp apps/api/.dev.vars.example apps/api/.dev.vars   # then fill it in (see below)
pnpm db:migrate:local
pnpm dev                                            # API on :8787, dashboard on :5173
# Trigger the daily sync locally: npx wrangler dev --test-scheduled, then open /__scheduled
```

In `apps/api/.dev.vars`, set `TOKEN_ENCRYPTION_KEY` and `SESSION_SECRET` to the output of `openssl rand -base64 32`, and set `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` from the "FameSurge Web" OAuth client in the `famesurge-app` Google Cloud project. `.dev.vars` is git-ignored; never commit it.

## Checks

```sh
pnpm typecheck && pnpm test && pnpm build
```

## Changing the database

Edit `packages/db/src/schema.ts`, then `pnpm db:generate` and commit the new SQL file in `apps/api/migrations`. Migrations only ever move forward.

## First production deploy

1. `cd apps/api && npx wrangler d1 create famesurge-prod` (and `famesurge-staging`), then paste each `database_id` into `apps/api/wrangler.jsonc`.
2. Put the real `GOOGLE_CLIENT_ID` in the `vars` of `apps/api/wrangler.jsonc` (it is public; the secret is not).
3. Set secrets, once per environment:
   ```sh
   npx wrangler secret put GOOGLE_CLIENT_SECRET
   npx wrangler secret put TOKEN_ENCRYPTION_KEY   # openssl rand -base64 32
   npx wrangler secret put SESSION_SECRET         # openssl rand -base64 32
   ```
4. Create the queues and image bucket once: `npx wrangler queues create famesurge-gsc-sync`, `npx wrangler queues create famesurge-deliveries` and `npx wrangler r2 bucket create famesurge-images` (plus the `-staging` versions).
5. `pnpm --filter @famesurge/api db:migrate:production && pnpm --filter @famesurge/api deploy && pnpm --filter @famesurge/web deploy`

## Search Console sync

- Connecting Google asks only for `webmasters.readonly`. The refresh token is encrypted and stored in `connections`.
- Linking a property queues one message per day for the last 486 days (Search Console's 16 months). The daily cron (04:17 UTC) re-queues the last 7 days for every linked site.
- Each message stores that day's totals (`gsc_totals`) and up to 10,000 page + query rows (`gsc_rows`), replacing what was there.
- Rate limits and Google outages retry with backoff. A revoked or expired grant marks the site "Needs attention" until someone reconnects.
- While the Google app is in **Testing** mode, Google expires refresh tokens after 7 days. Publish the app to keep syncs running.

After that, pushes to `main` deploy through GitHub Actions once `DEPLOY_ENABLED`, `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are set on the repository.

## Security rules

- Sessions: the cookie holds a random token; the database stores only its SHA-256 hash.
- OAuth and CMS tokens are AES-GCM encrypted with `TOKEN_ENCRYPTION_KEY` and never sent to the browser.
- Every workspace query is scoped by membership; non-members get 404.
- State-changing requests must come from the dashboard origin.

## Images

- Claude writes the image description, alt text and file name. The Gemini API draws it (`IMAGE_PROVIDER=gemini`, `GEMINI_API_KEY` secret, `GEMINI_IMAGE_MODEL`, default Nano Banana); without the key, Workers AI draws it (`IMAGE_MODEL`, default FLUX.2 [klein]).
- Files live in the `famesurge-images` R2 bucket and are served at `API_URL/media/...` (set `CDN_URL` to serve them from `cdn.famesurge.com` instead).
- Uploads are checked by their bytes (JPEG, PNG, WebP, GIF; no SVG) and capped at 8 MB.
- Each workspace can generate 30 AI images a day, counted separately from text.
- Workers AI has no local mode, so `pnpm dev` runs the API with `--env local` and `IMAGE_PROVIDER=placeholder` in `.dev.vars` draws a flat image.

## Publishing

- **Publish** freezes a snapshot (`posts.published`); autosaves never reach sites until **Update live article**.
- Each active destination gets a `deliveries` row and a message on `famesurge-deliveries`. Webhooks are signed `t=<s>,v1=HMAC-SHA256("<t>.<body>")`; redirects aren't followed and only public https hosts are allowed.
- Failures retry after 1m, 5m, 30m, 2h, 6h, 24h with the same event ID. Waits over the queue's 12-hour delay limit are re-queued for the rest.
- WordPress uses an application password (encrypted) and the REST API; the WordPress post ID is kept in `posts.external_ids`.
- Content API keys are stored as SHA-256 hashes; `RATE_LIMITER` allows 600 requests a minute per key.
- IndexNow pings go out only after the site serves `/<key>.txt` and someone clicks Verify.
- Docs: `pnpm --filter @famesurge/docs build`. The "Build with AI" prompt lives in `packages/shared/src/agent-prompt.ts` and is used by both the dashboard and the docs.
