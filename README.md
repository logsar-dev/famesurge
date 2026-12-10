# FameSurge

Run content on every site you own from one dashboard. Operated by logstar.dev.

| Path | What it is | Deploys to |
| --- | --- | --- |
| `apps/site` | Marketing site (static, bundled into a Worker) | famesurge.com |
| `apps/web` | Dashboard (React + Vite, Workers Static Assets) | app.famesurge.com |
| `apps/api` | API (Hono on Workers, D1) | api.famesurge.com |
| `packages/db` | Drizzle schema; migrations are written to `apps/api/migrations` | |
| `packages/shared` | Roles, permissions, Zod schemas and API types used by both apps | |

## Run it locally

Needs Node 22 and pnpm 9.

```sh
pnpm install
cp apps/api/.dev.vars.example apps/api/.dev.vars   # then fill it in (see below)
pnpm db:migrate:local
pnpm dev                                            # API on :8787, dashboard on :5173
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
4. `pnpm --filter @famesurge/api db:migrate:production && pnpm --filter @famesurge/api deploy && pnpm --filter @famesurge/web deploy`

After that, pushes to `main` deploy through GitHub Actions once `DEPLOY_ENABLED`, `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are set on the repository.

## Security rules

- Sessions: the cookie holds a random token; the database stores only its SHA-256 hash.
- OAuth and CMS tokens are AES-GCM encrypted with `TOKEN_ENCRYPTION_KEY` and never sent to the browser.
- Every workspace query is scoped by membership; non-members get 404.
- State-changing requests must come from the dashboard origin.
