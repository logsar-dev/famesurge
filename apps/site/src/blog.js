// famesurge.com/blog, published from FameSurge itself through the Content API.
// Needs the secret CONTENT_API_KEY (a site API key with content:read and content:write).

const API = "https://api.famesurge.com/v1";
const SITE = "https://famesurge.com";
const CACHE_SECONDS = 300;

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const day = (iso) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

async function api(env, path, init = {}) {
  const res = await fetch(`${env.CONTENT_API_URL || API}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${env.CONTENT_API_KEY}`, "content-type": "application/json", ...(init.headers || {}) },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Content API ${res.status}`);
  return res.json();
}

async function allPosts(env) {
  const posts = [];
  let cursor = "";
  for (let i = 0; i < 10; i++) {
    const page = await api(env, `/posts?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    if (!page) break;
    posts.push(...page.data);
    if (!page.next_cursor) break;
    cursor = page.next_cursor;
  }
  return posts;
}

function page({ title, description, canonical, body, head = "", type = "website", image = null }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(title)}</title>
  <meta name="description" content="${esc(description)}">
  <link rel="canonical" href="${esc(canonical)}">
  <meta property="og:type" content="${type}">
  <meta property="og:title" content="${esc(title)}">
  <meta property="og:description" content="${esc(description)}">
  <meta property="og:url" content="${esc(canonical)}">
  ${image ? `<meta property="og:image" content="${esc(image)}"><meta name="twitter:card" content="summary_large_image">` : ""}
  <link rel="alternate" type="application/rss+xml" title="FameSurge blog" href="${SITE}/blog/feed.xml">
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,600;12..96,700&family=Instrument+Sans:wght@400;500;600&display=swap">
  <link rel="stylesheet" href="/styles.css">
  ${head}
</head>
<body>
  <a class="skip" href="#main">Skip to content</a>
  <header class="top">
    <div class="wrap">
      <a class="brand" href="/"><img src="/brand/famesurge-logo.svg" alt="FameSurge" width="160" height="34"></a>
      <nav class="links" aria-label="Main">
        <a href="/#features">Features</a>
        <a href="/blog/">Blog</a>
        <a class="button" href="mailto:support@famesurge.com?subject=FameSurge%20early%20access">Get early access</a>
      </nav>
    </div>
  </header>
  <main id="main" class="blog">
    <div class="wrap">${body}</div>
  </main>
  <footer class="foot">
    <div class="wrap">
      <span>&copy; ${new Date().getUTCFullYear()} FameSurge, a product of logstar.dev</span>
      <nav aria-label="Footer">
        <a href="/blog/">Blog</a>
        <a href="/privacy/">Privacy policy</a>
        <a href="/terms/">Terms of service</a>
        <a href="mailto:support@famesurge.com">support@famesurge.com</a>
      </nav>
    </div>
  </footer>
</body>
</html>`;
}

function listPage(posts) {
  const items = posts
    .map(
      (p) => `<li>
  <a href="/blog/${esc(p.slug)}/">
    ${p.featured_image ? `<img src="${esc(p.featured_image.url)}" alt="" width="${p.featured_image.width ?? 1216}" height="${p.featured_image.height ?? 640}" loading="lazy">` : ""}
    <span class="post-meta">${day(p.published_at ?? p.updated_at)}${p.categories?.[0] ? ` · ${esc(p.categories[0])}` : ""}</span>
    <h2>${esc(p.title)}</h2>
    <p>${esc(p.excerpt || p.meta_description)}</p>
  </a>
</li>`,
    )
    .join("\n");
  return page({
    title: "Blog | FameSurge",
    description: "Guides on growing websites with search: content, Search Console, publishing and AI search, from the FameSurge team.",
    canonical: `${SITE}/blog/`,
    body: `<header class="blog-head"><h1>Blog</h1><p>Guides on growing websites with search, written and published with FameSurge.</p></header>
${posts.length ? `<ul class="post-list">${items}</ul>` : `<p class="blog-empty">The first articles are on their way.</p>`}`,
  });
}

function postPage(p) {
  const canonical = `${SITE}/blog/${p.slug}/`;
  const jsonld = { ...(p.schema_jsonld || {}), mainEntityOfPage: canonical, url: canonical };
  return page({
    title: `${p.meta_title || p.title} | FameSurge`,
    description: p.meta_description || p.excerpt || "",
    canonical,
    type: "article",
    image: p.featured_image?.url ?? null,
    head: `<meta property="article:published_time" content="${esc(p.published_at ?? p.updated_at)}">
  <script type="application/ld+json">${JSON.stringify(jsonld).replace(/</g, "\\u003c")}</script>`,
    body: `<article class="post">
  <p class="crumb"><a href="/blog/">Blog</a></p>
  <h1>${esc(p.title)}</h1>
  <p class="post-meta">${p.author?.name ? `${esc(p.author.name)} · ` : ""}${day(p.published_at ?? p.updated_at)}</p>
  ${p.featured_image ? `<figure class="hero"><img src="${esc(p.featured_image.url)}" alt="${esc(p.featured_image.alt)}" width="${p.featured_image.width ?? 1216}" height="${p.featured_image.height ?? 640}"></figure>` : ""}
  <div class="prose">${p.body_html}</div>
  ${p.tags?.length ? `<p class="tags">${p.tags.map((t) => `<span>${esc(t)}</span>`).join(" ")}</p>` : ""}
</article>`,
  });
}

function feed(posts) {
  const items = posts
    .slice(0, 30)
    .map((p) => `<item><title>${esc(p.title)}</title><link>${SITE}/blog/${esc(p.slug)}/</link><guid isPermaLink="true">${SITE}/blog/${esc(p.slug)}/</guid><pubDate>${new Date(p.published_at ?? p.updated_at).toUTCString()}</pubDate><description>${esc(p.excerpt || p.meta_description)}</description></item>`)
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>FameSurge blog</title><link>${SITE}/blog/</link><description>Guides on growing websites with search.</description>${items}</channel></rss>`;
}

/** The static sitemap plus every blog post. */
export async function sitemap(env, staticXml) {
  if (!env.CONTENT_API_KEY) return staticXml;
  try {
    const posts = await allPosts(env);
    const urls = [`<url><loc>${SITE}/blog/</loc></url>`, ...posts.map((p) => `<url><loc>${SITE}/blog/${esc(p.slug)}/</loc><lastmod>${p.updated_at.slice(0, 10)}</lastmod></url>`)].join("\n  ");
    return staticXml.replace("</urlset>", `  ${urls}\n</urlset>`);
  } catch {
    return staticXml;
  }
}

/** Handles /blog/... or returns null. */
export async function blog(request, env, ctx, headers) {
  const url = new URL(request.url);
  if (url.pathname !== "/blog" && !url.pathname.startsWith("/blog/")) return null;
  if (url.pathname === "/blog") return Response.redirect(`${SITE}/blog/`, 301);
  const cache = caches.default;
  const key = new Request(`${SITE}${url.pathname}`);
  const hit = await cache.match(key);
  if (hit) return hit;

  const html = (body, status = 200, type = "text/html; charset=utf-8") =>
    new Response(request.method === "HEAD" ? null : body, { status, headers: { ...headers, "Content-Type": type, "Cache-Control": `public, max-age=${CACHE_SECONDS}` } });
  let res;
  try {
    if (!env.CONTENT_API_KEY) res = html(listPage([]));
    else if (url.pathname === "/blog/") res = html(listPage(await allPosts(env)));
    else if (url.pathname === "/blog/feed.xml") res = html(feed(await allPosts(env)), 200, "application/rss+xml; charset=utf-8");
    else {
      const m = /^\/blog\/([a-z0-9-]+)\/?$/.exec(url.pathname);
      if (!m) return null;
      if (!url.pathname.endsWith("/")) return Response.redirect(`${SITE}/blog/${m[1]}/`, 301);
      const post = await api(env, `/posts/by-slug/${m[1]}`);
      if (!post) return null;
      res = html(postPage(post));
      // Tell FameSurge where the article lives, once.
      const canonical = `${SITE}/blog/${post.slug}/`;
      if (post.url !== canonical) ctx.waitUntil(api(env, `/posts/${post.id}/live-url`, { method: "POST", body: JSON.stringify({ url: canonical }) }).catch(() => undefined));
    }
  } catch (err) {
    console.error("blog failed", err);
    return new Response("The blog is having trouble loading. Try again in a minute.", { status: 503, headers: { ...headers, "Content-Type": "text/plain; charset=utf-8", "Retry-After": "60" } });
  }
  ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}
