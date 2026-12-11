/** The "Build with AI" prompt: paste into a coding agent opened in the website's project. Never contains secrets. */

export type IntegrationMethod = "webhook" | "content-api" | "both";

export const API_BASE = "https://api.famesurge.com/v1";
export const DOCS_LLMS_URL = "https://docs.famesurge.com/llms-full.txt";

export function agentPrompt(opts: { siteId?: string; method?: IntegrationMethod; apiBase?: string; docsUrl?: string } = {}): string {
  const siteId = opts.siteId ?? "{{SITE_ID}}";
  const method = opts.method ?? "{{METHOD}}";
  const apiBase = opts.apiBase ?? API_BASE;
  const docsUrl = opts.docsUrl ?? DOCS_LLMS_URL;
  return `You are adding automatic article publishing to this website. Articles are written and scheduled in FameSurge, an external content dashboard, and must appear on this site automatically through its Publishing API.

Site ID: ${siteId}
API base URL: ${apiBase}
Method: ${method}   (one of: webhook, content-api, both)

SECRETS - read them from environment variables. Never hard-code, log or commit them:
- CONTENT_API_KEY: API key with scopes content:read and content:write
- CONTENT_WEBHOOK_SECRET: webhook signing secret, starts with whsec_
Add both names to the project's example env file with empty values.

STEP 1 - INSPECT FIRST
Find the framework, language, router, how pages and any existing blog posts are stored (database, Markdown files, CMS), and how the site is deployed. Reuse the existing blog, layout and styles if there is one. Tell me what you found and your plan, and wait for my OK before changing code.

STEP 2 - STORE POSTS
Create or reuse a posts store with these fields: id (from the API, unique key), slug, title, meta_title, meta_description, body_html, excerpt, featured_image (url, alt, width, height), categories, tags, author (name, bio, avatar_url), schema_jsonld, canonical_url, language, status, published_at, updated_at.

STEP 3A - WEBHOOK (if method is webhook or both)
Add a POST route, for example /hooks/content.
- Read the raw request body before any JSON parsing.
- Verify the X-Signature header, format t=<unix seconds>,v1=<hex>. Compute HMAC-SHA256 of "<t>.<raw body>" with CONTENT_WEBHOOK_SECRET as the key. Compare it with v1 using a constant-time comparison. Reject if t is more than 300 seconds from now. Respond 401 when verification fails.
- Store each X-Event-Id you process and ignore repeats: retries reuse the same ID.
- Events: post.published and post.updated -> upsert the post by id. post.unpublished -> mark it draft and hide it. post.deleted -> remove it, and return 410 at its old URL. ping -> do nothing.
- Respond 200 within 10 seconds with JSON {"url": "<full public URL of the post>"}. Do slow work after responding where the platform allows it.
- Do not redirect the webhook route (FameSurge doesn't follow redirects).

STEP 3B - CONTENT API (if method is content-api or both)
- GET /posts?status=published&updated_since=<last sync time>&limit=50 with header Authorization: Bearer <CONTENT_API_KEY>. Follow next_cursor until it is null.
- Server-rendered sites: sync every 15 minutes. Static sites: fetch at build time.
- If method is both, the webhook only triggers revalidation or a rebuild of the affected pages; the content comes from the API.
- Send If-None-Match with the last ETag. On 429, wait for the seconds in Retry-After.
- When a post is live, call POST /posts/{id}/live-url with {"url": "<full public URL>"}.

STEP 4 - RENDER EACH POST at /blog/<slug>, or the site's existing blog path
- <title> from meta_title (fall back to title). <meta name="description"> from meta_description.
- Render body_html after removing scripts, but keep every link's href and rel attributes exactly as delivered. Never add nofollow and never remove sponsored.
- Featured image with alt, width and height. Lazy-load images below the fold.
- Output schema_jsonld in a <script type="application/ld+json"> tag.
- Canonical link: canonical_url if set, otherwise the post's own URL.
- Show the author name and the published and updated dates.
- Add posts to the blog index, category pages, RSS feed and sitemap.xml, with lastmod = updated_at.

STEP 5 - TEST
- Write automated tests for signature checks (valid, wrong secret, expired timestamp, missing header) and for every event type, including a repeated event ID.
- Tell me to press "Send test" in FameSurge -> the site -> Publishing, and confirm the delivery log shows it succeeded.
- Tell me to publish one test post from FameSurge, then confirm it appears at its URL and in the sitemap, and that FameSurge shows its live URL.

DONE WHEN
- Bad or old signatures are rejected, and repeated events are ignored
- Posts appear, update, unpublish and delete correctly
- Link rel attributes are unchanged
- Posts are in the sitemap and RSS feed
- The live URL is reported back
- No secrets are in the code or the repository

Full API reference: ${docsUrl}`;
}
