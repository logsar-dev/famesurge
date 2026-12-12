---
title: Serve llms.txt
slug: llms-txt
description: Serve an always-current llms.txt file for AI assistants from the Content API.
---

# Serve llms.txt

[llms.txt](https://llmstxt.org) is a short Markdown file at the root of a site that tells AI assistants what the site covers and which pages matter. FameSurge builds one for each site from its published articles, grouped by their first category, with an optional introduction you write on the site's **AI visibility** tab.

You can copy or download the file there. If your site already reads articles from the Content API, serve it from the API instead, so it updates every time you publish:

```http
GET https://api.famesurge.com/v1/llms.txt
Authorization: Bearer sk_live_...
```

The key needs the `content:read` scope. The reply is `text/plain` and can be cached for an hour.

## Next.js

```ts
// app/llms.txt/route.ts
export const revalidate = 3600;

export async function GET() {
  const res = await fetch("https://api.famesurge.com/v1/llms.txt", {
    headers: { Authorization: `Bearer ${process.env.FAMESURGE_API_KEY}` },
    next: { revalidate: 3600 },
  });
  return new Response(await res.text(), { headers: { "content-type": "text/plain; charset=utf-8" } });
}
```

## Express

```js
app.get("/llms.txt", async (_req, res) => {
  const r = await fetch("https://api.famesurge.com/v1/llms.txt", { headers: { Authorization: `Bearer ${process.env.FAMESURGE_API_KEY}` } });
  res.type("text/plain").set("Cache-Control", "public, max-age=3600").send(await r.text());
});
```

Only articles FameSurge knows the live address of are listed. An article gets its address when a webhook reply, WordPress, Ghost, or a `POST /v1/posts/{id}/live-url` call reports it.
