/** Ghost, Webflow and GitHub destinations. Each returns the same AttemptResult as webhooks and WordPress. */
import { eq } from "drizzle-orm";
import { schema, type DestinationConfig } from "@famesurge/db";
import type { Bindings, Db } from "../env";
import { decryptSecret } from "./crypto";
import { isPublicHttpsUrl, timedFetch } from "./outbound";

type Destination = typeof schema.destinations.$inferSelect;
type Delivery = typeof schema.deliveries.$inferSelect;

export interface AttemptResult {
  ok: boolean;
  status: number | null;
  error: string | null;
  ms: number;
  liveUrl?: string;
  externalId?: string;
}

interface PublicPost {
  id: string;
  title: string;
  slug: string;
  body_html: string;
  body_markdown: string;
  meta_description: string;
  excerpt: string;
  featured_image: { url: string; alt: string } | null;
  categories: string[];
  tags: string[];
  published_at: string | null;
  updated_at: string;
}

const fail = (r: { res: Response | null; error: string | null; ms: number }, who: string, what: string): AttemptResult => ({
  ok: false,
  status: r.res?.status ?? null,
  error: r.res ? `${who} answered ${r.res.status} when ${what}` : `${r.error} (${what})`,
  ms: r.ms,
});
const done = (r: { res: Response | null; ms: number }, extra: Partial<AttemptResult> = {}): AttemptResult => ({ ok: true, status: r.res?.status ?? 200, error: null, ms: r.ms, ...extra });

/** The post data in the payload, and the ID this destination gave the post last time. */
async function context(db: Db, dest: Destination, d: Delivery) {
  const payload = JSON.parse(d.payload) as { data: { post: PublicPost & { url?: string | null } }; external_id?: string };
  const row = d.postId ? (await db.select({ externalIds: schema.posts.externalIds }).from(schema.posts).where(eq(schema.posts.id, d.postId)).limit(1))[0] : undefined;
  return { post: payload.data.post, externalId: row?.externalIds[dest.id] ?? payload.external_id };
}

export const fillPattern = (pattern: string | undefined, slug: string) => (pattern ? pattern.replace("{slug}", encodeURIComponent(slug)) : undefined);

const enc = new TextEncoder();
function b64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
const b64url = (bytes: Uint8Array) => b64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// ================================================================ Ghost

export const ghostBase = (url: string) => `${url.replace(/\/+$/, "")}/ghost/api/admin`;

/** A 5-minute Admin API token from an "id:secret" key, as Ghost documents. */
export async function ghostToken(adminKey: string, now = Date.now()): Promise<string> {
  const [id, secret] = adminKey.split(":");
  const hex = Uint8Array.from((secret ?? "").match(/.{2}/g)!.map((h) => parseInt(h, 16)));
  const header = b64url(enc.encode(JSON.stringify({ alg: "HS256", typ: "JWT", kid: id })));
  const iat = Math.floor(now / 1000);
  const body = b64url(enc.encode(JSON.stringify({ iat, exp: iat + 300, aud: "/admin/" })));
  const key = await crypto.subtle.importKey("raw", hex, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`${header}.${body}`)));
  return `${header}.${body}.${b64url(sig)}`;
}

const ghostHeaders = async (key: string) => ({ authorization: `Ghost ${await ghostToken(key)}`, "accept-version": "v5.0", "content-type": "application/json" });

export async function testGhost(url: string, adminKey: string, fetcher: typeof fetch): Promise<string | null> {
  if (!isPublicHttpsUrl(url)) return "Use the site's public https:// address.";
  const r = await timedFetch(fetcher, `${ghostBase(url)}/posts/?limit=1&fields=id`, { headers: await ghostHeaders(adminKey) });
  if (!r.res) return `Couldn't reach ${new URL(url).host}: ${r.error}.`;
  if (r.res.status === 401 || r.res.status === 403) return "Ghost refused the Admin API key. Copy it again from Settings → Integrations.";
  if (r.res.status === 404) return "No Ghost Admin API at this address. Use the address of your Ghost site, e.g. https://yoursite.ghost.io.";
  if (!r.res.ok) return `Ghost answered ${r.res.status}.`;
  return null;
}

export async function sendGhost(env: Bindings, db: Db, dest: Destination, d: Delivery, fetcher: typeof fetch): Promise<AttemptResult> {
  const key = await decryptSecret(dest.secretCiphertext, env.TOKEN_ENCRYPTION_KEY);
  if (d.eventType === "ping") {
    const err = await testGhost(dest.url, key, fetcher);
    return { ok: !err, status: err ? null : 200, error: err, ms: 0 };
  }
  const base = ghostBase(dest.url);
  const { post, externalId } = await context(db, dest, d);
  const current = async () => {
    if (!externalId) return null;
    const r = await timedFetch(fetcher, `${base}/posts/${externalId}/?fields=id,updated_at`, { headers: await ghostHeaders(key) });
    return r.res?.ok ? ((await r.res.json()) as { posts: Array<{ id: string; updated_at: string }> }).posts[0] ?? null : null;
  };

  if (d.eventType === "post.deleted") {
    if (!externalId) return { ok: true, status: 200, error: null, ms: 0 };
    const r = await timedFetch(fetcher, `${base}/posts/${externalId}/`, { method: "DELETE", headers: await ghostHeaders(key) });
    return r.res?.ok || r.res?.status === 404 ? done(r) : fail(r, "Ghost", "deleting the post");
  }
  if (d.eventType === "post.unpublished") {
    const cur = await current();
    if (!cur) return { ok: true, status: 200, error: null, ms: 0 };
    const r = await timedFetch(fetcher, `${base}/posts/${cur.id}/`, { method: "PUT", headers: await ghostHeaders(key), body: JSON.stringify({ posts: [{ status: "draft", updated_at: cur.updated_at }] }) });
    return r.res?.ok ? done(r) : fail(r, "Ghost", "unpublishing the post");
  }

  const names = [...new Set([...post.categories, ...post.tags])];
  const data = {
    title: post.title,
    slug: post.slug,
    html: post.body_html,
    status: "published",
    meta_description: post.meta_description.slice(0, 500),
    custom_excerpt: (post.excerpt || post.meta_description).slice(0, 300),
    feature_image: post.featured_image?.url ?? null,
    feature_image_alt: post.featured_image?.alt.slice(0, 191) ?? null,
    tags: names.map((name) => ({ name })),
  };
  const cur = await current();
  const r = cur
    ? await timedFetch(fetcher, `${base}/posts/${cur.id}/?source=html`, { method: "PUT", headers: await ghostHeaders(key), body: JSON.stringify({ posts: [{ ...data, updated_at: cur.updated_at }] }) }, 20_000)
    : await timedFetch(fetcher, `${base}/posts/?source=html`, { method: "POST", headers: await ghostHeaders(key), body: JSON.stringify({ posts: [{ ...data, published_at: post.published_at }] }) }, 20_000);
  if (!r.res?.ok) return fail(r, "Ghost", "saving the post");
  const saved = ((await r.res.json()) as { posts: Array<{ id: string; url?: string }> }).posts[0]!;
  return done(r, { externalId: saved.id, liveUrl: saved.url });
}

// ================================================================ Webflow

const WEBFLOW = "https://api.webflow.com/v2";
export const webflowFields = (c: DestinationConfig) => ({ body: c.bodyField || "post-body", summary: c.summaryField || "post-summary", image: c.imageField || "main-image" });
const wfHeaders = (token: string) => ({ authorization: `Bearer ${token}`, accept: "application/json", "content-type": "application/json" });

/** Checks the token can read the collection and that the body field exists. */
export async function testWebflow(config: DestinationConfig, token: string, fetcher: typeof fetch): Promise<string | null> {
  const r = await timedFetch(fetcher, `${WEBFLOW}/collections/${encodeURIComponent(config.collectionId ?? "")}`, { headers: wfHeaders(token) });
  if (!r.res) return `Couldn't reach Webflow: ${r.error}.`;
  if (r.res.status === 401 || r.res.status === 403) return "Webflow refused the API token. It needs CMS read and write access to this site.";
  if (r.res.status === 404) return "No collection with that ID. Copy it from the collection's settings in the Webflow Designer.";
  if (!r.res.ok) return `Webflow answered ${r.res.status}.`;
  const col = (await r.res.json()) as { fields?: Array<{ slug: string }> };
  const slugs = new Set((col.fields ?? []).map((f) => f.slug));
  const f = webflowFields(config);
  const missing = [f.body, ...(config.summaryField ? [f.summary] : []), ...(config.imageField ? [f.image] : [])].filter((x) => !slugs.has(x));
  if (missing.length) return `The collection has no field called ${missing.map((m) => `“${m}”`).join(" or ")}. Its fields are: ${[...slugs].join(", ")}.`;
  return null;
}

export async function sendWebflow(env: Bindings, db: Db, dest: Destination, d: Delivery, fetcher: typeof fetch): Promise<AttemptResult> {
  const token = await decryptSecret(dest.secretCiphertext, env.TOKEN_ENCRYPTION_KEY);
  const c = dest.config;
  if (d.eventType === "ping") {
    const err = await testWebflow(c, token, fetcher);
    return { ok: !err, status: err ? null : 200, error: err, ms: 0 };
  }
  const col = `${WEBFLOW}/collections/${encodeURIComponent(c.collectionId ?? "")}/items`;
  const { post, externalId } = await context(db, dest, d);
  if (d.eventType === "post.deleted" || d.eventType === "post.unpublished") {
    if (!externalId) return { ok: true, status: 200, error: null, ms: 0 };
    const r = await timedFetch(fetcher, d.eventType === "post.deleted" ? `${col}/${externalId}` : `${col}/${externalId}/live`, { method: "DELETE", headers: wfHeaders(token) });
    return r.res?.ok || r.res?.status === 404 ? done(r) : fail(r, "Webflow", d.eventType === "post.deleted" ? "deleting the item" : "unpublishing the item");
  }
  const f = webflowFields(c);
  const fieldData: Record<string, unknown> = { name: post.title, slug: post.slug, [f.body]: post.body_html };
  if (c.summaryField !== "") fieldData[f.summary] = post.meta_description;
  if (c.imageField !== "" && post.featured_image) fieldData[f.image] = { url: post.featured_image.url, alt: post.featured_image.alt };
  const body = JSON.stringify({ isArchived: false, isDraft: false, fieldData });
  let r = externalId ? await timedFetch(fetcher, `${col}/${externalId}/live`, { method: "PATCH", headers: wfHeaders(token), body }, 20_000) : null;
  if (!r || r.res?.status === 404) r = await timedFetch(fetcher, `${col}/live`, { method: "POST", headers: wfHeaders(token), body }, 20_000);
  if (!r.res?.ok) {
    const detail = r.res ? ((await r.res.json().catch(() => ({}))) as { message?: string }).message : undefined;
    return { ...fail(r, "Webflow", "saving the item"), ...(detail && { error: `Webflow answered ${r.res!.status}: ${detail}` }) };
  }
  const saved = (await r.res.json()) as { id: string };
  return done(r, { externalId: saved.id, liveUrl: fillPattern(c.urlPattern, post.slug) });
}

// ================================================================ GitHub

const GITHUB = "https://api.github.com";
const ghHeaders = (token: string) => ({
  authorization: `Bearer ${token}`,
  accept: "application/vnd.github+json",
  "x-github-api-version": "2022-11-28",
  "user-agent": "FameSurge (+https://famesurge.com)",
  "content-type": "application/json",
});
export const githubPath = (c: DestinationConfig, slug: string) => (c.path || "content/posts/{slug}.md").replace("{slug}", slug);

const yaml = (v: unknown): string => (Array.isArray(v) ? `[${v.map((x) => yaml(x)).join(", ")}]` : typeof v === "boolean" ? String(v) : JSON.stringify(v ?? ""));

/** Markdown with front matter that Hugo, Astro, Jekyll, Eleventy and Next.js blogs can all read. */
export function githubFile(post: PublicPost, draft: boolean): string {
  const fm: Array<[string, unknown]> = [
    ["title", post.title],
    ["description", post.meta_description],
    ["slug", post.slug],
    ["date", post.published_at ?? post.updated_at],
    ["lastmod", post.updated_at],
    ["categories", post.categories],
    ["tags", post.tags],
    ...(post.featured_image ? ([["image", post.featured_image.url], ["image_alt", post.featured_image.alt]] as Array<[string, unknown]>) : []),
    ["draft", draft],
  ];
  return `---\n${fm.map(([k, v]) => `${k}: ${yaml(v)}`).join("\n")}\n---\n\n${post.body_markdown.trim()}\n`;
}

export async function testGitHub(config: DestinationConfig, token: string, fetcher: typeof fetch): Promise<string | null> {
  if (!/^[\w.-]+\/[\w.-]+$/.test(config.repo ?? "")) return "Enter the repository as owner/name.";
  const r = await timedFetch(fetcher, `${GITHUB}/repos/${config.repo}`, { headers: ghHeaders(token) });
  if (!r.res) return `Couldn't reach GitHub: ${r.error}.`;
  if (r.res.status === 401) return "GitHub refused the token.";
  if (r.res.status === 404) return `GitHub can't find ${config.repo} with this token. Check the name, and that the token has access to the repository.`;
  if (!r.res.ok) return `GitHub answered ${r.res.status}.`;
  const repo = (await r.res.json()) as { permissions?: { push?: boolean } };
  if (repo.permissions && !repo.permissions.push) return "This token can read the repository but not write to it. Give it Contents: Read and write.";
  const b = await timedFetch(fetcher, `${GITHUB}/repos/${config.repo}/branches/${encodeURIComponent(config.branch || "main")}`, { headers: ghHeaders(token) });
  if (b.res?.status === 404) return `There's no branch called “${config.branch || "main"}”.`;
  return null;
}

export async function sendGitHub(env: Bindings, db: Db, dest: Destination, d: Delivery, fetcher: typeof fetch): Promise<AttemptResult> {
  const token = await decryptSecret(dest.secretCiphertext, env.TOKEN_ENCRYPTION_KEY);
  const c = dest.config;
  if (d.eventType === "ping") {
    const err = await testGitHub(c, token, fetcher);
    return { ok: !err, status: err ? null : 200, error: err, ms: 0 };
  }
  const branch = c.branch || "main";
  const { post, externalId } = await context(db, dest, d);
  const contents = (path: string) => `${GITHUB}/repos/${c.repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}`;
  const shaOf = async (path: string) => {
    const r = await timedFetch(fetcher, `${contents(path)}?ref=${encodeURIComponent(branch)}`, { headers: ghHeaders(token) });
    return r.res?.ok ? ((await r.res.json()) as { sha: string }).sha : null;
  };
  const remove = async (path: string, message: string) => {
    const sha = await shaOf(path);
    if (!sha) return null;
    return timedFetch(fetcher, contents(path), { method: "DELETE", headers: ghHeaders(token), body: JSON.stringify({ message, sha, branch }) });
  };

  if (d.eventType === "post.deleted") {
    if (!externalId) return { ok: true, status: 200, error: null, ms: 0 };
    const r = await remove(externalId, `Delete ${externalId} (FameSurge)`);
    return !r || r.res?.ok || r.res?.status === 404 ? { ok: true, status: r?.res?.status ?? 200, error: null, ms: r?.ms ?? 0 } : fail(r, "GitHub", "deleting the file");
  }

  const path = d.eventType === "post.unpublished" ? (externalId ?? githubPath(c, post.slug)) : githubPath(c, post.slug);
  if (d.eventType === "post.unpublished") {
    // The payload for an unpublish holds only id and slug, so mark the existing file as a draft.
    const sha = await shaOf(path);
    if (!sha) return { ok: true, status: 200, error: null, ms: 0 };
    const cur = await timedFetch(fetcher, `${contents(path)}?ref=${encodeURIComponent(branch)}`, { headers: { ...ghHeaders(token), accept: "application/vnd.github.raw+json" } });
    const text = cur.res?.ok ? await cur.res.text() : "";
    const next = /^---\n[\s\S]*?\ndraft: (true|false)\n/.test(text) ? text.replace(/\ndraft: (true|false)\n/, "\ndraft: true\n") : text;
    const r = await timedFetch(fetcher, contents(path), { method: "PUT", headers: ghHeaders(token), body: JSON.stringify({ message: `Unpublish ${path} (FameSurge)`, content: b64(enc.encode(next)), sha, branch }) });
    return r.res?.ok ? done(r) : fail(r, "GitHub", "unpublishing the file");
  }

  const sha = await shaOf(path);
  const r = await timedFetch(
    fetcher,
    contents(path),
    {
      method: "PUT",
      headers: ghHeaders(token),
      body: JSON.stringify({ message: `${sha ? "Update" : "Publish"} “${post.title}” (FameSurge)`, content: b64(enc.encode(githubFile(post, false))), branch, ...(sha && { sha }) }),
    },
    20_000,
  );
  if (!r.res?.ok) return fail(r, "GitHub", "saving the file");
  // The slug changed: remove the old file so the site doesn't keep two copies.
  if (externalId && externalId !== path) await remove(externalId, `Move ${externalId} to ${path} (FameSurge)`);
  return done(r, { externalId: path, liveUrl: fillPattern(c.urlPattern, post.slug) });
}
