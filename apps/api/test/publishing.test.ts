import { createHmac, timingSafeEqual } from "node:crypto";
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { schema } from "@famesurge/db";
import type { ApiKeyCreated, DeliveryResponse, DestinationCreated, PostResponse, PublishResult } from "@famesurge/shared";
import { setup } from "./helpers";
import { RETRY_DELAYS, processDelivery } from "../src/lib/publish";
import { isPublicHttpsUrl } from "../src/lib/outbound";
import { htmlToMarkdown } from "../src/lib/htmlmd";

const json = (d: unknown) => JSON.stringify(d);

/** The verifier from the public docs, run against what FameSurge sends. */
function verify(rawBody: string, header: string, secret: string, now = Date.now()): boolean {
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=")));
  const t = Number(parts.t);
  if (!t || Math.abs(now / 1000 - t) > 300) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex");
  if (!parts.v1 || parts.v1.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(parts.v1));
}

interface Hit {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

/** Stand-ins for a customer's webhook endpoint, a WordPress site, IndexNow and the site's key file. */
function fakeWeb(opts: { webhookStatus?: number; webhookUrl?: string | null; redirect?: boolean; keyFile?: string; wpFails?: boolean } = {}) {
  const hits: Hit[] = [];
  let wpNext = 41;
  const wpPosts = new Map<number, Record<string, unknown>>();
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? init.body : init?.body instanceof ArrayBuffer ? `<${init.body.byteLength} bytes>` : "";
    hits.push({ url, method, headers: new Headers(init?.headers), body });
    if (url.startsWith("https://hooks.example.com/")) {
      if (opts.redirect) return new Response(null, { status: 302, headers: { location: "https://elsewhere.example.com" } });
      const status = opts.webhookStatus ?? 200;
      if (status !== 200) return new Response("nope", { status });
      return opts.webhookUrl === null ? new Response("ok") : Response.json({ url: opts.webhookUrl ?? "https://greenthumb.ng/blog/repot-snake-plant" });
    }
    if (url.startsWith("https://wp.example.com/wp-json/wp/v2/")) {
      const path = url.slice("https://wp.example.com/wp-json/wp/v2/".length);
      if (opts.wpFails) return new Response("down", { status: 503 });
      if (path.startsWith("users/me")) {
        // WordPress shows application passwords with spaces; FameSurge sends them without.
        const ok = new Headers(init?.headers).get("authorization") === `Basic ${btoa("editor:abcdefghijklmnop")}`;
        return ok ? Response.json({ id: 1, capabilities: { publish_posts: true } }) : Response.json({ code: "rest_not_logged_in" }, { status: 401 });
      }
      if (path === "media" && method === "POST") return Response.json({ id: 900 }, { status: 201 });
      if (path.startsWith("media/")) return Response.json({ id: 900 });
      if (path.startsWith("categories?search=")) return Response.json(decodeURIComponent(path).includes("Care") ? [{ id: 7, name: "Care" }] : []);
      if (path === "categories" || path === "tags") return Response.json({ id: 50 }, { status: 201 });
      if (path.startsWith("tags?search=")) return Response.json([]);
      if (path === "posts" && method === "POST") {
        const id = ++wpNext;
        wpPosts.set(id, JSON.parse(body));
        return Response.json({ id, link: `https://wp.example.com/${JSON.parse(body).slug}/` }, { status: 201 });
      }
      const m = /^posts\/(\d+)/.exec(path);
      if (m) {
        const id = Number(m[1]);
        if (!wpPosts.has(id)) return Response.json({ code: "rest_post_invalid_id" }, { status: 404 });
        if (method === "DELETE") {
          wpPosts.delete(id);
          return Response.json({ deleted: true });
        }
        wpPosts.set(id, { ...wpPosts.get(id), ...JSON.parse(body) });
        return Response.json({ id, link: `https://wp.example.com/${String(wpPosts.get(id)!.slug)}/` });
      }
    }
    if (url === "https://api.indexnow.org/indexnow") return new Response(null, { status: 200 });
    if (url.startsWith("https://greenthumb.ng/") && url.endsWith(".txt")) return new Response(opts.keyFile ?? "", { status: opts.keyFile ? 200 : 404 });
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
  return { fetcher, hits, wpPosts };
}

async function world(web = fakeWeb()) {
  const t = setup(web.fetcher);
  const owner = await t.signIn("owner@x.com");
  const ws = (await (await t.request("/workspaces", { method: "POST", cookie: owner.cookie, body: json({ name: "Acme" }) })).json()) as { id: string };
  const site = (await (await t.request(`/workspaces/${ws.id}/sites`, { method: "POST", cookie: owner.cookie, body: json({ name: "Green Thumb", url: "https://greenthumb.ng" }) })).json()) as { id: string };
  const siteBase = `/workspaces/${ws.id}/sites/${site.id}`;
  const newPost = async (keyword: string, extra: Record<string, unknown> = {}) => {
    const p = (await (await t.request(`${siteBase}/posts`, { method: "POST", cookie: owner.cookie, body: json({ brief: { keyword } }) })).json()) as PostResponse;
    await t.request(`${siteBase}/posts/${p.id}`, {
      method: "PATCH",
      cookie: owner.cookie,
      body: json({ title: `All about ${keyword}`, metaDescription: `A guide to ${keyword}.`, content: `<h2>Why ${keyword}</h2><p>Because.</p>`, categories: ["Care"], tags: ["roots"], ...extra }),
    });
    return p;
  };
  const publish = async (id: string) => (await (await t.request(`${siteBase}/posts/${id}/publish`, { method: "POST", cookie: owner.cookie })).json()) as PublishResult;
  const addWebhook = async () => (await (await t.request(`${siteBase}/publishing/destinations`, { method: "POST", cookie: owner.cookie, body: json({ kind: "webhook", url: "https://hooks.example.com/content" }) })).json()) as DestinationCreated;
  const deliverAll = async (now?: number) => {
    const queued = [...t.deliveries];
    t.deliveries.length = 0;
    const out = [];
    for (const m of queued) out.push(await processDelivery(t.env, t.db, m.body, { fetcher: web.fetcher, now }));
    return out;
  };
  const apiKey = async (scopes = ["content:read", "content:write"]) =>
    (await (await t.request(`${siteBase}/publishing/api-keys`, { method: "POST", cookie: owner.cookie, body: json({ name: "Website", scopes }) })).json()) as ApiKeyCreated;
  const v1 = (path: string, key: string, init: RequestInit = {}) => t.request(`/v1${path}`, { ...init, headers: { authorization: `Bearer ${key}`, ...(init.headers ?? {}) } });
  return { ...t, web, owner, ws, site, siteBase, newPost, publish, addWebhook, deliverAll, apiKey, v1 };
}

describe("addresses we send to", () => {
  it("only allows public https hosts", () => {
    expect(isPublicHttpsUrl("https://hooks.example.com/x")).toBe(true);
    for (const bad of ["http://hooks.example.com", "https://localhost/x", "https://127.0.0.1/", "https://10.0.0.5/", "https://[::1]/", "https://intranet/x", "https://a:b@hooks.example.com", "https://x.internal"]) {
      expect(isPublicHttpsUrl(bad), bad).toBe(false);
    }
  });
});

describe("webhooks", () => {
  it("shows the signing secret once and refuses private addresses", async () => {
    const w = await world();
    const d = await w.addWebhook();
    expect(d.signingSecret).toMatch(/^whsec_/);
    const list = await (await w.request(`${w.siteBase}/publishing/destinations`, { cookie: w.owner.cookie })).text();
    expect(list).not.toContain(d.signingSecret!);
    const bad = await w.request(`${w.siteBase}/publishing/destinations`, { method: "POST", cookie: w.owner.cookie, body: json({ kind: "webhook", url: "https://192.168.1.10/hook" }) });
    expect(bad.status).toBe(400);
  });

  it("publishes with a signed request the documented verifier accepts, and records the live URL", async () => {
    const w = await world();
    const dest = await w.addWebhook();
    const p = await w.newPost("repot snake plant");
    const r = await w.publish(p.id);
    expect(r.post.status).toBe("published");
    expect(r.deliveries).toHaveLength(1);
    expect(await w.deliverAll()).toEqual(["sent"]);

    const hit = w.web.hits.find((h) => h.url === "https://hooks.example.com/content")!;
    expect(hit.headers.get("x-event-type")).toBe("post.published");
    expect(hit.headers.get("x-event-id")).toMatch(/^evt_/);
    expect(verify(hit.body, hit.headers.get("x-signature")!, dest.signingSecret!)).toBe(true);
    expect(verify(hit.body, hit.headers.get("x-signature")!, "whsec_wrong")).toBe(false);
    expect(verify(hit.body, hit.headers.get("x-signature")!, dest.signingSecret!, Date.now() + 301_000)).toBe(false);

    const payload = JSON.parse(hit.body);
    expect(payload).toMatchObject({ type: "post.published", site_id: w.site.id, data: { post: { id: p.id, slug: "repot-snake-plant", title: "All about repot snake plant", categories: ["Care"], tags: ["roots"] } } });
    expect(payload.data.post.body_markdown).toBe("## Why repot snake plant\n\nBecause.");
    expect(payload.data.post.schema_jsonld["@type"]).toBe("Article");

    const post = (await (await w.request(`${w.siteBase}/posts/${p.id}`, { cookie: w.owner.cookie })).json()) as PostResponse;
    expect(post.liveUrl).toBe("https://greenthumb.ng/blog/repot-snake-plant");
  });

  it("keeps edits off the live site until Update, then sends post.updated", async () => {
    const w = await world();
    await w.addWebhook();
    const p = await w.newPost("repot snake plant");
    await w.publish(p.id);
    await w.deliverAll();
    await w.request(`${w.siteBase}/posts/${p.id}`, { method: "PATCH", cookie: w.owner.cookie, body: json({ content: "<p>Half-finished edit</p>" }) });
    const mid = (await (await w.request(`${w.siteBase}/posts/${p.id}`, { cookie: w.owner.cookie })).json()) as PostResponse;
    expect(mid.hasUnpublishedChanges).toBe(true);
    expect(w.deliveries).toHaveLength(0);
    const r = await w.publish(p.id);
    expect(r.post.hasUnpublishedChanges).toBe(false);
    await w.deliverAll();
    const last = w.web.hits.filter((h) => h.url.startsWith("https://hooks")).at(-1)!;
    expect(last.headers.get("x-event-type")).toBe("post.updated");
    expect(JSON.parse(last.body).data.post.body_html).toBe("<p>Half-finished edit</p>");
  });

  it("retries on the documented schedule with the same event ID, then gives up", async () => {
    const w = await world(fakeWeb({ webhookStatus: 500 }));
    await w.addWebhook();
    const p = await w.newPost("x y");
    await w.publish(p.id);
    let now = Date.now();
    const results: string[] = [];
    for (let i = 0; i <= RETRY_DELAYS.length; i++) {
      const [m] = w.deliveries.splice(0);
      results.push(await processDelivery(w.env, w.db, m!.body, { fetcher: w.web.fetcher, now }));
      if (i < RETRY_DELAYS.length) {
        expect(w.deliveries[0]!.delaySeconds).toBe(Math.min(RETRY_DELAYS[i]!, 43_200));
        now += RETRY_DELAYS[i]! * 1000;
        // A 24-hour wait arrives after 12 hours first, and is put back for the rest.
        if (RETRY_DELAYS[i]! > 43_200) {
          const [early] = w.deliveries.splice(0);
          expect(await processDelivery(w.env, w.db, early!.body, { fetcher: w.web.fetcher, now: now - 43_200_000 })).toBe("waiting");
          expect(w.deliveries[0]!.delaySeconds).toBe(43_200);
        }
      }
    }
    expect(results).toEqual(["retrying", "retrying", "retrying", "retrying", "retrying", "retrying", "failed"]);
    const ids = new Set(w.web.hits.filter((h) => h.url.startsWith("https://hooks")).map((h) => h.headers.get("x-event-id")));
    expect(ids.size).toBe(1);
    const log = (await (await w.request(`${w.siteBase}/publishing/deliveries`, { cookie: w.owner.cookie })).json()) as DeliveryResponse[];
    expect(log[0]).toMatchObject({ status: "failed", attempts: 7, lastStatus: 500, lastError: "Responded 500", postTitle: "All about x y" });

    // "Retry now" sends it again with the same event ID.
    await w.request(`${w.siteBase}/publishing/deliveries/${log[0]!.id}/retry`, { method: "POST", cookie: w.owner.cookie });
    expect(w.deliveries).toHaveLength(1);
  });

  it("doesn't follow redirects, and doesn't retry test pings", async () => {
    const w = await world(fakeWeb({ redirect: true }));
    const dest = await w.addWebhook();
    const ping = (await (await w.request(`${w.siteBase}/publishing/destinations/${dest.id}/test`, { method: "POST", cookie: w.owner.cookie })).json()) as DeliveryResponse;
    expect(ping.eventType).toBe("ping");
    expect(await w.deliverAll()).toEqual(["failed"]);
    const log = (await (await w.request(`${w.siteBase}/publishing/deliveries`, { cookie: w.owner.cookie })).json()) as DeliveryResponse[];
    expect(log[0]!.lastError).toMatch(/Redirected/);
    expect(w.web.hits.some((h) => h.url.includes("elsewhere"))).toBe(false);
  });

  it("rotates the secret and only editors and owners manage destinations", async () => {
    const w = await world();
    const dest = await w.addWebhook();
    const r = (await (await w.request(`${w.siteBase}/publishing/destinations/${dest.id}/rotate`, { method: "POST", cookie: w.owner.cookie })).json()) as { signingSecret: string };
    expect(r.signingSecret).not.toBe(dest.signingSecret);
    const writer = await w.signIn("writer@x.com");
    await w.request(`/workspaces/${w.ws.id}/members`, { method: "POST", cookie: w.owner.cookie, body: json({ email: "writer@x.com", role: "writer" }) });
    expect((await w.request(`${w.siteBase}/publishing/destinations`, { method: "POST", cookie: writer.cookie, body: json({ kind: "webhook", url: "https://hooks.example.com/b" }) })).status).toBe(403);
  });

  it("sends post.unpublished and post.deleted", async () => {
    const w = await world();
    await w.addWebhook();
    const a = await w.newPost("one one");
    const b = await w.newPost("two two");
    await w.publish(a.id);
    await w.publish(b.id);
    await w.deliverAll();
    await w.request(`${w.siteBase}/posts/${a.id}/unpublish`, { method: "POST", cookie: w.owner.cookie });
    await w.request(`${w.siteBase}/posts/${b.id}`, { method: "DELETE", cookie: w.owner.cookie });
    await w.deliverAll();
    const types = w.web.hits.filter((h) => h.url.startsWith("https://hooks")).map((h) => h.headers.get("x-event-type"));
    expect(types).toEqual(["post.published", "post.published", "post.unpublished", "post.deleted"]);
    const deleted = JSON.parse(w.web.hits.filter((h) => h.url.startsWith("https://hooks")).at(-1)!.body);
    expect(deleted.data.post).toEqual({ id: b.id, slug: "two-two", url: "https://greenthumb.ng/blog/repot-snake-plant" });
  });
});

describe("WordPress", () => {
  async function wp(web = fakeWeb()) {
    const w = await world(web);
    const res = await w.request(`${w.siteBase}/publishing/destinations`, {
      method: "POST",
      cookie: w.owner.cookie,
      body: json({ kind: "wordpress", url: "https://wp.example.com/", username: "editor", applicationPassword: "abcd efgh ijkl mnop" }),
    });
    return { w, res };
  }

  it("checks the credentials when connecting", async () => {
    const w = await world();
    const bad = await w.request(`${w.siteBase}/publishing/destinations`, {
      method: "POST",
      cookie: w.owner.cookie,
      body: json({ kind: "wordpress", url: "https://wp.example.com", username: "editor", applicationPassword: "wrong wrong wrong wrong" }),
    });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: { message: string } }).error.message).toMatch(/refused/);
  });

  it("creates, updates, unpublishes and deletes the WordPress post", async () => {
    const { w, res } = await wp();
    expect(res.status).toBe(201);
    const p = await w.newPost("repot snake plant");
    await w.publish(p.id);
    expect(await w.deliverAll()).toEqual(["sent"]);
    const created = w.web.wpPosts.get(42)!;
    expect(created).toMatchObject({ title: "All about repot snake plant", slug: "repot-snake-plant", status: "publish", categories: [7], tags: [50], excerpt: "A guide to repot snake plant." });
    let post = (await (await w.request(`${w.siteBase}/posts/${p.id}`, { cookie: w.owner.cookie })).json()) as PostResponse;
    expect(post.liveUrl).toBe("https://wp.example.com/repot-snake-plant/");

    await w.request(`${w.siteBase}/posts/${p.id}`, { method: "PATCH", cookie: w.owner.cookie, body: json({ title: "Repotting, updated" }) });
    await w.publish(p.id);
    await w.deliverAll();
    expect(w.web.wpPosts.size).toBe(1);
    expect(w.web.wpPosts.get(42)!.title).toBe("Repotting, updated");

    await w.request(`${w.siteBase}/posts/${p.id}/unpublish`, { method: "POST", cookie: w.owner.cookie });
    await w.deliverAll();
    expect(w.web.wpPosts.get(42)!.status).toBe("draft");

    await w.publish(p.id);
    await w.deliverAll();
    post = (await (await w.request(`${w.siteBase}/posts/${p.id}`, { cookie: w.owner.cookie })).json()) as PostResponse;
    await w.request(`${w.siteBase}/posts/${p.id}`, { method: "DELETE", cookie: w.owner.cookie });
    expect(await w.deliverAll()).toEqual(["sent"]);
    expect(w.web.wpPosts.size).toBe(0);
  });

  it("retries when WordPress is down", async () => {
    const { w } = await wp();
    const p = await w.newPost("a b");
    await w.db.update(schema.destinations).set({ url: "https://wp.example.com" });
    const down = fakeWeb({ wpFails: true });
    await w.publish(p.id);
    const [m] = w.deliveries.splice(0);
    expect(await processDelivery(w.env, w.db, m!.body, { fetcher: down.fetcher })).toBe("retrying");
  });
});

describe("Content API", () => {
  async function withPosts() {
    const w = await world();
    const ids: string[] = [];
    for (const k of ["alpha one", "beta two", "gamma three"]) {
      const p = await w.newPost(k);
      await w.publish(p.id);
      ids.push(p.id);
      await new Promise((r) => setTimeout(r, 5));
    }
    const draft = await w.newPost("draft only");
    const key = await w.apiKey();
    return { w, ids, draft, key: key.key };
  }

  it("needs a valid key and keeps sites apart", async () => {
    const { w, key } = await withPosts();
    expect((await w.request("/v1/posts")).status).toBe(401);
    const bad = await w.v1("/posts", "sk_live_nope");
    expect(bad.status).toBe(401);
    expect(await bad.json()).toEqual({ error: { code: "unauthorized", message: "This API key is wrong or has been revoked." } });
    expect((await w.v1("/posts", key)).status).toBe(200);

    const other = (await (await w.request(`/workspaces/${w.ws.id}/sites`, { method: "POST", cookie: w.owner.cookie, body: json({ name: "Other", url: "https://other.com" }) })).json()) as { id: string };
    const otherKey = (await (await w.request(`/workspaces/${w.ws.id}/sites/${other.id}/publishing/api-keys`, { method: "POST", cookie: w.owner.cookie, body: json({ name: "x", scopes: ["content:read"] }) })).json()) as ApiKeyCreated;
    const page = (await (await w.v1("/posts", otherKey.key)).json()) as { data: unknown[] };
    expect(page.data).toEqual([]);
  });

  it("pages newest first with cursors, filters by updated_since, and supports ETags", async () => {
    const { w, ids, key } = await withPosts();
    const first = (await (await w.v1("/posts?limit=2", key)).json()) as { data: Array<{ id: string }>; next_cursor: string | null };
    expect(first.data.map((p) => p.id)).toEqual([ids[2], ids[1]]);
    expect(first.next_cursor).toBeTruthy();
    const second = (await (await w.v1(`/posts?limit=2&cursor=${first.next_cursor}`, key)).json()) as { data: Array<{ id: string }>; next_cursor: string | null };
    expect(second.data.map((p) => p.id)).toEqual([ids[0]]);
    expect(second.next_cursor).toBeNull();

    const all = (await (await w.v1("/posts", key)).json()) as { data: Array<{ id: string; updated_at: string }> };
    const since = all.data[1]!.updated_at;
    const newer = (await (await w.v1(`/posts?updated_since=${encodeURIComponent(since)}`, key)).json()) as { data: Array<{ id: string }> };
    expect(newer.data.map((p) => p.id)).toEqual([ids[2]]);

    const res = await w.v1("/posts", key);
    const etag = res.headers.get("etag")!;
    expect((await w.v1("/posts", key, { headers: { "if-none-match": etag } })).status).toBe(304);
    expect((await w.v1("/posts?limit=500", key)).status).toBe(400);
  });

  it("returns one post by id or slug, never drafts, plus categories and authors", async () => {
    const { w, ids, draft, key } = await withPosts();
    const one = (await (await w.v1(`/posts/${ids[0]}`, key)).json()) as { slug: string; status: string };
    expect(one).toMatchObject({ slug: "alpha-one", status: "published" });
    expect((await w.v1("/posts/by-slug/beta-two", key)).status).toBe(200);
    expect((await w.v1(`/posts/${draft.id}`, key)).status).toBe(404);
    expect(await (await w.v1("/categories", key)).json()).toEqual({ data: [{ name: "Care", slug: "care", post_count: 3 }], next_cursor: null });
    const authors = (await (await w.v1("/authors", key)).json()) as { data: Array<{ name: string }> };
    expect(authors.data.map((a) => a.name)).toEqual(["owner"]);
  });

  it("reports live URLs with content:write and checks scopes", async () => {
    const { w, ids, key } = await withPosts();
    const readOnly = await w.apiKey(["content:read"]);
    const denied = await w.v1(`/posts/${ids[0]}/live-url`, readOnly.key, { method: "POST", headers: { "content-type": "application/json" }, body: json({ url: "https://greenthumb.ng/blog/alpha-one" }) });
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { error: { code: string } }).error.code).toBe("forbidden");
    const ok = await w.v1(`/posts/${ids[0]}/live-url`, key, { method: "POST", headers: { "content-type": "application/json" }, body: json({ url: "https://greenthumb.ng/blog/alpha-one" }) });
    expect(ok.status).toBe(200);
    const post = (await (await w.request(`${w.siteBase}/posts/${ids[0]}`, { cookie: w.owner.cookie })).json()) as PostResponse;
    expect(post.liveUrl).toBe("https://greenthumb.ng/blog/alpha-one");
  });

  it("revoked keys stop working and keys are never listed in full", async () => {
    const { w } = await withPosts();
    const k = await w.apiKey();
    const list = await (await w.request(`${w.siteBase}/publishing/api-keys`, { cookie: w.owner.cookie })).text();
    expect(list).not.toContain(k.key);
    expect(list).toContain(k.prefix);
    await w.request(`${w.siteBase}/publishing/api-keys/${k.id}`, { method: "DELETE", cookie: w.owner.cookie });
    expect((await w.v1("/posts", k.key)).status).toBe(401);
  });
});

describe("IndexNow", () => {
  it("creates a key, verifies the hosted file, and pings on live URLs", async () => {
    const web0 = fakeWeb();
    const w = await world(web0);
    const k = (await (await w.request(`${w.siteBase}/publishing/indexnow`, { cookie: w.owner.cookie })).json()) as { key: string; keyFileUrl: string };
    expect(k.key).toMatch(/^[0-9a-f]{32}$/);
    expect(k.keyFileUrl).toBe(`https://greenthumb.ng/${k.key}.txt`);
    const missing = await w.request(`${w.siteBase}/publishing/indexnow/verify`, { method: "POST", cookie: w.owner.cookie });
    expect(missing.status).toBe(400);

    // Serve the right key file and verify.
    const web = fakeWeb({ keyFile: `${k.key}\n` });
    const w2 = { ...w, web };
    const app2 = (await import("../src/app")).createApp({ getDb: () => w.db, fetcher: web.fetcher });
    const verified = await app2.request(`${w.siteBase}/publishing/indexnow/verify`, { method: "POST", headers: { cookie: w.owner.cookie } }, w.env);
    expect(verified.status).toBe(200);

    await w2.addWebhook();
    const p = await w2.newPost("repot snake plant");
    await app2.request(`${w.siteBase}/posts/${p.id}/publish`, { method: "POST", headers: { cookie: w.owner.cookie } }, w.env);
    for (const m of w.deliveries.splice(0)) await processDelivery(w.env, w.db, m.body, { fetcher: web.fetcher });
    const ping = web.hits.find((h) => h.url === "https://api.indexnow.org/indexnow")!;
    expect(JSON.parse(ping.body)).toEqual({ host: "greenthumb.ng", key: k.key, keyLocation: k.keyFileUrl, urlList: ["https://greenthumb.ng/blog/repot-snake-plant"] });
  });
});

describe("HTML to Markdown", () => {
  it("converts the editor's output", () => {
    const html =
      '<h2>Steps</h2><p>Use <strong>gritty</strong> soil and <em>water</em> <a href="https://x.com/a">less</a>.</p><ul><li><p>One</p></li><li><p>Two</p></li></ul><ol><li><p>First</p></li></ol><blockquote><p>Quote</p></blockquote><img src="https://i.com/a.jpg" alt="Roots"><table><tbody><tr><th><p>Pot</p></th><th><p>Use</p></th></tr><tr><td><p>Clay</p></td><td><p>Dry fast</p></td></tr></tbody></table>';
    expect(htmlToMarkdown(html)).toBe(
      "## Steps\n\nUse **gritty** soil and *water* [less](https://x.com/a).\n\n- One\n- Two\n\n1. First\n\n> Quote\n\n![Roots](https://i.com/a.jpg)\n\n| Pot | Use |\n| --- | --- |\n| Clay | Dry fast |",
    );
  });
});

describe("publishing rules", () => {
  it("needs a title and content, and live posts can't be set back to draft by editing", async () => {
    const w = await world();
    const p = (await (await w.request(`${w.siteBase}/posts`, { method: "POST", cookie: w.owner.cookie, body: json({ brief: { keyword: "empty one" } }) })).json()) as PostResponse;
    expect((await w.request(`${w.siteBase}/posts/${p.id}/publish`, { method: "POST", cookie: w.owner.cookie })).status).toBe(400);
    const q = await w.newPost("full one");
    await w.publish(q.id);
    expect((await w.request(`${w.siteBase}/posts/${q.id}`, { method: "PATCH", cookie: w.owner.cookie, body: json({ status: "draft" }) })).status).toBe(409);
    const [row] = await w.db.select().from(schema.posts).where(eq(schema.posts.id, q.id));
    expect(row!.status).toBe("published");
  });
});
