---
title: Content API
slug: content-api
description: Fetch published articles with an API key, page through them, and report live URLs.
---

# Content API

Base URL: `https://api.famesurge.com/v1`

## Authentication

Each site has its own API keys, created in **the site → Publishing → API keys**. A key is shown once; revoke it and create a new one at any time. Send it as a bearer token:

```http
Authorization: Bearer sk_live_8f2c...
```

| Scope | Allows |
| --- | --- |
| `content:read` | Read posts, categories and authors |
| `content:write` | Report live URLs back to FameSurge |

Keys belong to one site and only ever see that site's articles. Keep them on the server: never put a key in browser code.

## Endpoints

| Method | Path | Returns |
| --- | --- | --- |
| GET | `/posts?status=published&updated_since=&limit=&cursor=` | A page of live posts, most recently updated first |
| GET | `/posts/{id}` | One live post |
| GET | `/posts/by-slug/{slug}` | One live post, looked up by slug |
| GET | `/categories` | Categories used by live posts, with counts |
| GET | `/authors` | Authors of live posts |
| POST | `/posts/{id}/live-url` | Tell FameSurge where the post went live (scope `content:write`) |

Drafts and unpublished articles are never returned.

## Paging and syncing

List responses look like `{ "data": [...], "next_cursor": "MTc2NTI..." }`. Pass `cursor` to get the next page; `next_cursor` is `null` on the last page.

- `limit`: 1 to 100, default 20.
- `updated_since`: an ISO 8601 date-time. Returns only posts whose live version changed after it. Store the newest `updated_at` you've seen and pass it next time.

```ts
let cursor: string | null = null;
do {
  const url = new URL("https://api.famesurge.com/v1/posts");
  url.searchParams.set("limit", "50");
  if (lastSync) url.searchParams.set("updated_since", lastSync);
  if (cursor) url.searchParams.set("cursor", cursor);
  const res = await fetch(url, { headers: { Authorization: `Bearer ${process.env.CONTENT_API_KEY}` } });
  const page = await res.json();
  for (const post of page.data) await upsert(post);
  cursor = page.next_cursor;
} while (cursor);
```

## Report the live URL

```http
POST /v1/posts/{id}/live-url
Content-Type: application/json

{ "url": "https://your-site.com/blog/how-to-repot-a-snake-plant" }
```

FameSurge shows the URL in the dashboard and submits it to IndexNow if the site has set that up.

## Limits and caching

- 600 requests a minute per key. Over that you get `429` with a `Retry-After` header.
- Responses carry an `ETag`. Send it back in `If-None-Match` and you'll get `304 Not Modified` when nothing changed.

## Example: Next.js

```ts
const res = await fetch("https://api.famesurge.com/v1/posts?limit=20", {
  headers: { Authorization: `Bearer ${process.env.CONTENT_API_KEY}` },
  next: { revalidate: 3600 },
});
const { data: posts, next_cursor } = await res.json();
```

For instant updates, also add a `post.published` webhook that calls your framework's revalidate route.

## Errors

Errors return JSON: `{ "error": { "code": "not_found", "message": "Post not found" } }`.

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `invalid_request` | A parameter is missing or malformed |
| 401 | `unauthorized` | The key is missing, wrong or revoked |
| 403 | `forbidden` | The key lacks the scope this call needs |
| 404 | `not_found` | No such post |
| 429 | `rate_limited` | Too many requests; wait for the seconds in `Retry-After` |
| 500 | `server_error` | Our fault; safe to retry |
