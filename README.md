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

## Accounts, email and the team

- Sign in with Google or a one-time email link (20 minutes, single use, only a hash stored). No passwords.
- Email goes through Cloudflare Email Service (`send_email` binding `EMAIL`, sender `EMAIL_FROM`). Without the binding (local dev) the sign-in link is returned as `devLink` and printed to the log.
- Invites: owners invite by email; the link works for 7 days and only for the invited address. `AUTH_LIMITER` caps sign-in and invite emails at 10 a minute per IP, plus 5 sign-in emails an hour per address.
- Alerts: owners and editors get emails when a delivery keeps failing (3rd attempt and final), a scheduled publish fails, a Search Console sync breaks, or a site newly fails its health check. Each person can turn them off in Settings.
- Activity log (`audit_log`): team changes, publishing, schedules, destinations and API keys. Owners read it in Settings.

## Scheduling, Trends and Health

- Schedule from the writer; the `*/5 * * * *` cron publishes due posts (`lib/golive.ts`), claiming each row first so overlapping runs can't double-publish.
- Calendar: `/workspaces/:id/calendar?from&to` across sites.
- Trend Radar: new searches (none in the 90 days before) and rising searches (≥50% more impressions) over 14 days, from `gsc_rows`.
- Health: nightly (queued with the daily sync) and on demand. Home page and noindex, robots.txt (RFC 9309 matching), sitemap, and AI crawler access. Every fetch is a public https address; redirects are followed by hand and checked at each hop.

## famesurge.com blog

`apps/site` serves `/blog/`, `/blog/<slug>/`, `/blog/feed.xml` and adds posts to `/sitemap.xml`, all read from the Content API with the secret `CONTENT_API_KEY` (a famesurge.com API key with both scopes), cached for 5 minutes. Each post reports its URL back to FameSurge once.

## Phase 2

- **Opportunities** (`lib/opportunities.ts`): striking distance (positions 8–20), low CTR against a typical CTR curve, decay (−30% clicks vs the 28 days before) and missing content (no page in the top 20). Title ideas for low-CTR pages use one AI generation.
- **Content score** (`packages/shared/src/content-score.ts`): 100 points across search basics, readability, AI citability and images, computed in the browser.
- **Image SEO**: the `IMAGE_TOOLS` Images binding turns JPEG/PNG into WebP at most 1600 px wide when that's smaller; alt text can be written by Claude from the image itself.
- **More destinations** (`lib/connectors.ts`): Ghost Admin API, Webflow CMS v2 (live items) and GitHub (Markdown with front matter). Settings live in `destinations.config`.
- **Autopilot** (`lib/autopilot.ts`): the 5-minute cron queues sites whose next article is due; the queue consumer writes outline, draft and image. Review mode writes 48 h ahead and waits for approval; auto mode writes 6 h ahead and schedules.
- **Rankings** (`lib/rankings.ts`): DataForSEO standard queue. The daily cron posts one task per tracked search (`RANK_DEPTH`, default 30 results); the 5-minute cron collects ready tasks and emails rank drops. Needs the secrets `DATAFORSEO_LOGIN` and `DATAFORSEO_PASSWORD`.
- **Competitors**: nightly sitemap scans for new posts and fetches of watched pages for changes; no third party.

## Phase 3

- **AI visibility** (`lib/aivisibility.ts`): each site's questions go to ChatGPT, Perplexity and Gemini once a week through DataForSEO's LLM Responses API (live mode, web search on), one queue message per question per assistant. Answers record whether the site is named or cited, and which competitors are. Google AI Overviews come free with the daily rank check (`task_get/advanced`); set `AIO_ASYNC=true` to also fetch the ones Google loads late (one more results page per check). Override models with `AI_ENGINE_MODELS`, e.g. `{"chat_gpt":"gpt-4.1-mini"}`.
- **llms.txt** (`lib/llmstxt.ts`): built from published articles; copy or download it in the dashboard, or serve `GET /v1/llms.txt`.
- **Link Exchange** (`lib/links.ts`): members who share a topic ask each other for one sentence with a link. Links are `rel="sponsored"` unless the giver accepts the risk notice for followed links. Rules: no links within a workspace or between sites with the same owner, no swaps, no three-site loops, a balance (2 to start, +1 per link given, −1 per link received), a monthly request cap by plan and a monthly give cap per site. Accepting edits the draft and the live version of the article and sends `post.updated`; links are checked on the live page daily until confirmed, then weekly, and both sides get an email when one goes missing.
- **Agencies**: report branding per workspace (name, colour, logo in R2 under `brand/`), a monthly report per site (`GET …/report?month=YYYY-MM`) that prints to PDF from the browser, share links for clients (`/r/<token>`, 90 days, hash stored), the viewer role labelled as client access, and a Clients page listing every workspace you own or edit.
