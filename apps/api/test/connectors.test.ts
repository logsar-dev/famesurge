import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { schema } from "@famesurge/db";
import type { DestinationResponse, PostResponse, SiteResponse } from "@famesurge/shared";
import { fakeServices, setup } from "./helpers";
import { processDelivery } from "../src/lib/publish";
import { ghostToken, githubFile } from "../src/lib/connectors";

const json = (d: unknown) => JSON.stringify(d);
const GHOST_KEY = `${"a".repeat(24)}:${"0123456789abcdef".repeat(4)}`;
const WF_COLLECTION = "6512f0a1b2c3d4e5f6a7b8c9";

async function world(pages: NonNullable<Parameters<typeof fakeServices>[0]>["pages"]) {
  const services = fakeServices({ pages });
  const t = setup(services.fetcher);
  const owner = await t.signIn("owner@x.com");
  const ws = (await (await t.request("/workspaces", { method: "POST", cookie: owner.cookie, body: json({ name: "Acme" }) })).json()) as { id: string };
  const site = (await (await t.request(`/workspaces/${ws.id}/sites`, { method: "POST", cookie: owner.cookie, body: json({ name: "Green Thumb", url: "https://greenthumb.ng" }) })).json()) as SiteResponse;
  const base = `/workspaces/${ws.id}/sites/${site.id}`;
  const post = (await (await t.request(`${base}/posts`, { method: "POST", cookie: owner.cookie, body: json({ brief: { keyword: "repot snake plant" } }) })).json()) as PostResponse;
  await t.request(`${base}/posts/${post.id}`, { method: "PATCH", cookie: owner.cookie, body: json({ title: "Repot a Snake Plant", content: "<h2>Steps</h2><p>Use <strong>cactus</strong> soil.</p>", metaDescription: "How to repot.", categories: ["Care"], tags: ["roots"] }) });
  const deliver = async () => {
    for (const m of t.deliveries.splice(0)) await processDelivery(t.env, t.db, m.body, { fetcher: services.fetcher });
  };
  const publish = async () => {
    await t.request(`${base}/posts/${post.id}/publish`, { method: "POST", cookie: owner.cookie });
    await deliver();
  };
  return { ...t, services, owner, ws, site, base, post, deliver, publish };
}

const lastDelivery = async (t: Awaited<ReturnType<typeof world>>) => (await t.db.select().from(schema.deliveries)).sort((a, b) => b.createdAt - a.createdAt)[0]!;

describe("Ghost", () => {
  it("signs Admin API requests with a short-lived token", async () => {
    const tok = await ghostToken(GHOST_KEY, Date.UTC(2026, 0, 1));
    const [h, p] = tok.split(".").slice(0, 2).map((x) => JSON.parse(atob(x!.replace(/-/g, "+").replace(/_/g, "/"))));
    expect(h).toEqual({ alg: "HS256", typ: "JWT", kid: "a".repeat(24) });
    expect(p.aud).toBe("/admin/");
    expect(p.exp - p.iat).toBe(300);
  });

  it("checks the key, creates, updates, unpublishes and deletes the post", async () => {
    const ghost: Array<{ method: string; url: string; body: unknown }> = [];
    const record = (init?: RequestInit, url = "") => ghost.push({ method: init?.method ?? "GET", url, body: init?.body ? JSON.parse(String(init.body)) : null });
    const t = await world({
      "https://blog.example.com/ghost/api/admin/posts/?limit=1&fields=id": { body: json({ posts: [] }) },
      "https://blog.example.com/ghost/api/admin/posts/?source=html": (init) => (record(init, "create"), Response.json({ posts: [{ id: "g1", url: "https://blog.example.com/repot/" }] }, { status: 201 })),
      "https://blog.example.com/ghost/api/admin/posts/g1/?fields=id,updated_at": () => Response.json({ posts: [{ id: "g1", updated_at: "2026-12-01T00:00:00.000Z" }] }),
      "https://blog.example.com/ghost/api/admin/posts/g1/?source=html": (init) => (record(init, "update"), Response.json({ posts: [{ id: "g1", url: "https://blog.example.com/repot/" }] })),
      "https://blog.example.com/ghost/api/admin/posts/g1/": (init) => (record(init, init?.method === "DELETE" ? "delete" : "unpublish"), new Response(init?.method === "DELETE" ? null : "{}", { status: init?.method === "DELETE" ? 204 : 200 })),
    });
    const bad = await t.request(`${t.base}/publishing/destinations`, { method: "POST", cookie: t.owner.cookie, body: json({ kind: "ghost", url: "https://blog.example.com", adminApiKey: "nope" }) });
    expect(bad.status).toBe(400);
    const res = await t.request(`${t.base}/publishing/destinations`, { method: "POST", cookie: t.owner.cookie, body: json({ kind: "ghost", url: "https://blog.example.com/", adminApiKey: GHOST_KEY }) });
    expect(res.status).toBe(201);
    expect(((await res.json()) as DestinationResponse).detail).toBe("https://blog.example.com");
    expect(t.services.calls.find((c) => c.url.includes("limit=1"))!.headers.get("authorization")).toMatch(/^Ghost ey/);

    await t.publish();
    expect((await lastDelivery(t)).status).toBe("succeeded");
    expect(ghost[0]).toMatchObject({ url: "create", body: { posts: [{ title: "Repot a Snake Plant", slug: expect.any(String), status: "published", tags: [{ name: "Care" }, { name: "roots" }] }] } });
    const [p1] = await t.db.select().from(schema.posts).where(eq(schema.posts.id, t.post.id));
    expect(p1!.liveUrl).toBe("https://blog.example.com/repot/");

    await t.publish(); // "Update live article"
    expect(ghost[1]).toMatchObject({ url: "update", body: { posts: [{ updated_at: "2026-12-01T00:00:00.000Z" }] } });
    await t.request(`${t.base}/posts/${t.post.id}/unpublish`, { method: "POST", cookie: t.owner.cookie });
    await t.deliver();
    expect(ghost[2]).toMatchObject({ url: "unpublish", body: { posts: [{ status: "draft" }] } });
    await t.request(`${t.base}/posts/${t.post.id}`, { method: "DELETE", cookie: t.owner.cookie });
    await t.deliver();
    expect(ghost[3]!.url).toBe("delete");
  });
});

describe("Webflow", () => {
  it("checks the collection's fields, then publishes live items", async () => {
    const items: Array<{ method: string; url: string; body: { fieldData?: Record<string, unknown> } }> = [];
    const t = await world({
      [`https://api.webflow.com/v2/collections/${WF_COLLECTION}`]: { body: json({ fields: [{ slug: "name" }, { slug: "slug" }, { slug: "content" }, { slug: "post-summary" }] }) },
      [`https://api.webflow.com/v2/collections/${WF_COLLECTION}/items/live`]: (init) => (items.push({ method: "POST", url: "live", body: JSON.parse(String(init!.body)) }), Response.json({ id: "wf1" }, { status: 202 })),
      [`https://api.webflow.com/v2/collections/${WF_COLLECTION}/items/wf1/live`]: (init) => (items.push({ method: init!.method!, url: "wf1/live", body: init?.body ? JSON.parse(String(init.body)) : {} }), Response.json({ id: "wf1" })),
    });
    const missing = await t.request(`${t.base}/publishing/destinations`, { method: "POST", cookie: t.owner.cookie, body: json({ kind: "webflow", collectionId: WF_COLLECTION, apiToken: "x".repeat(40) }) });
    expect(missing.status).toBe(400);
    expect(JSON.stringify(await missing.json())).toContain("post-body");
    const ok = await t.request(`${t.base}/publishing/destinations`, {
      method: "POST",
      cookie: t.owner.cookie,
      body: json({ kind: "webflow", collectionId: WF_COLLECTION, apiToken: "x".repeat(40), bodyField: "content", urlPattern: "https://greenthumb.ng/blog/{slug}" }),
    });
    expect(ok.status).toBe(201);
    await t.publish();
    expect(items[0]).toMatchObject({ method: "POST", body: { fieldData: { name: "Repot a Snake Plant", content: expect.stringContaining("cactus") } } });
    expect(items[0]!.body.fieldData!["post-body"]).toBeUndefined();
    const [p1] = await t.db.select().from(schema.posts).where(eq(schema.posts.id, t.post.id));
    expect(p1!.liveUrl).toMatch(/^https:\/\/greenthumb\.ng\/blog\//);
    await t.publish();
    expect(items[1]).toMatchObject({ method: "PATCH", url: "wf1/live" });
    await t.request(`${t.base}/posts/${t.post.id}/unpublish`, { method: "POST", cookie: t.owner.cookie });
    await t.deliver();
    expect(items[2]).toMatchObject({ method: "DELETE", url: "wf1/live" });
  });
});

describe("GitHub", () => {
  it("writes a Markdown file with front matter, updates it with its sha, and marks it draft on unpublish", async () => {
    const files = new Map<string, { sha: string; content: string }>();
    const contentsUrl = "https://api.github.com/repos/alamin/site/contents/";
    const t = await world({
      "https://api.github.com/repos/alamin/site": { body: json({ permissions: { push: true } }) },
      "https://api.github.com/repos/alamin/site/branches/main": { body: json({ name: "main" }) },
      [`${contentsUrl}*`]: (init) => {
        const url = t.services.calls[t.services.calls.length - 1]!.url;
        const path = decodeURIComponent(url.slice(contentsUrl.length).split("?")[0]!);
        const method = init?.method ?? "GET";
        if (method === "GET") {
          const f = files.get(path);
          if (!f) return new Response("{}", { status: 404 });
          return new Headers(init?.headers).get("accept")?.includes("raw") ? new Response(f.content) : Response.json({ sha: f.sha });
        }
        const b = JSON.parse(String(init!.body)) as { content?: string; sha?: string; message: string };
        if (method === "DELETE") return files.delete(path), Response.json({});
        if (files.has(path) && b.sha !== files.get(path)!.sha) return new Response("{}", { status: 409 });
        files.set(path, { sha: `sha${files.size + Math.random()}`, content: new TextDecoder().decode(Uint8Array.from(atob(b.content!), (c) => c.charCodeAt(0))) });
        return Response.json({ content: { path } }, { status: 201 });
      },
    });
    const res = await t.request(`${t.base}/publishing/destinations`, { method: "POST", cookie: t.owner.cookie, body: json({ kind: "github", repo: "alamin/site", token: "github_pat_" + "x".repeat(30), urlPattern: "https://greenthumb.ng/blog/{slug}/" }) });
    expect(res.status).toBe(201);
    expect(((await res.json()) as DestinationResponse).detail).toBe("alamin/site · main · content/posts/{slug}.md");
    await t.publish();
    expect((await lastDelivery(t)).status).toBe("succeeded");
    const [path] = [...files.keys()];
    expect(path).toMatch(/^content\/posts\/[a-z0-9-]+\.md$/);
    const file = files.get(path!)!.content;
    expect(file).toMatch(/^---\ntitle: "Repot a Snake Plant"\ndescription: "How to repot."/);
    expect(file).toContain('categories: ["Care"]');
    expect(file).toContain("draft: false");
    expect(file).toContain("## Steps");
    expect(file).toContain("**cactus**");

    await t.publish(); // updating needs the current sha
    expect((await lastDelivery(t)).status).toBe("succeeded");
    await t.request(`${t.base}/posts/${t.post.id}/unpublish`, { method: "POST", cookie: t.owner.cookie });
    await t.deliver();
    expect(files.get(path!)!.content).toContain("draft: true");
    await t.request(`${t.base}/posts/${t.post.id}`, { method: "DELETE", cookie: t.owner.cookie });
    await t.deliver();
    expect(files.size).toBe(0);
  });

  it("refuses tokens that can't write, and unsafe paths", async () => {
    const t = await world({ "https://api.github.com/repos/alamin/site": { body: json({ permissions: { push: false } }) } });
    const res = await t.request(`${t.base}/publishing/destinations`, { method: "POST", cookie: t.owner.cookie, body: json({ kind: "github", repo: "alamin/site", token: "github_pat_" + "x".repeat(30) }) });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain("Read and write");
    const bad = await t.request(`${t.base}/publishing/destinations`, { method: "POST", cookie: t.owner.cookie, body: json({ kind: "github", repo: "alamin/site", path: "../{slug}.md", token: "github_pat_" + "x".repeat(30) }) });
    expect(bad.status).toBe(400);
  });

  it("writes front matter any static site generator can read", () => {
    const f = githubFile({ id: "1", title: 'Say "hi"', slug: "hi", body_html: "", body_markdown: "Hello", meta_description: "d", excerpt: "", featured_image: { url: "https://cdn.x/a.webp", alt: "A" }, categories: [], tags: ["a b"], published_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-02T00:00:00Z" }, false);
    expect(f).toBe('---\ntitle: "Say \\"hi\\""\ndescription: "d"\nslug: "hi"\ndate: "2026-12-01T00:00:00Z"\nlastmod: "2026-12-02T00:00:00Z"\ncategories: []\ntags: ["a b"]\nimage: "https://cdn.x/a.webp"\nimage_alt: "A"\ndraft: false\n---\n\nHello\n');
  });
});
