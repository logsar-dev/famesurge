import { Hono, type Context, type MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { schema } from "@famesurge/db";
import type { ApiScope } from "@famesurge/shared";
import type { AppEnv, Bindings, Db } from "../env";
import { sha256Base64Url, sha256Hex } from "../lib/crypto";
import { publicPost } from "../lib/content";
import { setLiveUrl } from "../lib/publish";
import { buildLlmsTxt } from "../lib/llmstxt";

type Site = typeof schema.sites.$inferSelect;
type V1Env = { Bindings: Bindings; Variables: AppEnv["Variables"] & { site: Site; scopes: ApiScope[]; keyId: string } };

/** Errors in the Publishing API's own format and codes. */
export class V1Error extends HTTPException {
  constructor(
    status: 400 | 401 | 403 | 404 | 429,
    public code: "invalid_request" | "unauthorized" | "forbidden" | "not_found" | "rate_limited",
    message: string,
  ) {
    super(status, { message });
  }
}

const auth: MiddlewareHandler<V1Env> = async (c, next) => {
  const header = c.req.header("authorization") ?? "";
  const key = /^Bearer\s+(sk_live_[\w-]+)$/.exec(header)?.[1];
  if (!key) throw new V1Error(401, "unauthorized", "Send your API key as: Authorization: Bearer sk_live_...");
  const db = c.get("db");
  const [row] = await db
    .select({ key: schema.apiKeys, site: schema.sites })
    .from(schema.apiKeys)
    .innerJoin(schema.sites, eq(schema.sites.id, schema.apiKeys.siteId))
    .where(and(eq(schema.apiKeys.hash, await sha256Hex(key)), isNull(schema.apiKeys.revokedAt)))
    .limit(1);
  if (!row) throw new V1Error(401, "unauthorized", "This API key is wrong or has been revoked.");
  if (c.env.RATE_LIMITER) {
    const { success } = await c.env.RATE_LIMITER.limit({ key: row.key.id });
    if (!success) {
      c.header("Retry-After", "60");
      throw new V1Error(429, "rate_limited", "Too many requests. Wait for the seconds in Retry-After.");
    }
  }
  // Record use at most once a minute, so busy keys don't write on every request.
  if (!row.key.lastUsedAt || Date.now() - row.key.lastUsedAt > 60_000) {
    await db.update(schema.apiKeys).set({ lastUsedAt: Date.now() }).where(eq(schema.apiKeys.id, row.key.id));
  }
  c.set("site", row.site);
  c.set("scopes", row.key.scopes as ApiScope[]);
  c.set("keyId", row.key.id);
  await next();
};

const need = (c: Context<V1Env>, scope: ApiScope) => {
  if (!c.get("scopes").includes(scope)) throw new V1Error(403, "forbidden", `This API key needs the ${scope} scope for this call.`);
};

/** JSON with an ETag; answers 304 when the client already has this exact response. */
async function cached(c: Context<V1Env>, data: unknown) {
  const body = JSON.stringify(data);
  const etag = `W/"${(await sha256Base64Url(body)).slice(0, 27)}"`;
  c.header("ETag", etag);
  c.header("Cache-Control", "private, no-cache");
  if (c.req.header("if-none-match") === etag) return c.body(null, 304);
  return c.body(body, 200, { "content-type": "application/json; charset=utf-8" });
}

const live = (db: Db, siteId: string) =>
  db
    .select()
    .from(schema.posts)
    .where(and(eq(schema.posts.siteId, siteId), eq(schema.posts.status, "published")));

const liveUpdatedAt = sql<number>`json_extract(${schema.posts.published}, '$.updatedAt')`;

export const v1Routes = new Hono<V1Env>();
v1Routes.use("*", auth);

/** Cursors encode the position after the last post on the page: its updated time and id. */
const encodeCursor = (updatedAt: number, id: string) => btoa(`${updatedAt}|${id}`).replace(/=+$/, "");
function decodeCursor(raw: string): { updatedAt: number; id: string } {
  try {
    const [t, id] = atob(raw).split("|");
    const updatedAt = Number(t);
    if (!id || !Number.isFinite(updatedAt)) throw new Error();
    return { updatedAt, id };
  } catch {
    throw new V1Error(400, "invalid_request", "cursor isn't valid. Pass next_cursor from the previous page exactly.");
  }
}

v1Routes.get("/posts", async (c) => {
  need(c, "content:read");
  const status = c.req.query("status") ?? "published";
  if (status !== "published") throw new V1Error(400, "invalid_request", "status must be published. Scheduled posts arrive in a later version.");
  const limit = Number(c.req.query("limit") ?? 20);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new V1Error(400, "invalid_request", "limit must be a whole number from 1 to 100.");
  const since = c.req.query("updated_since");
  const sinceMs = since ? Date.parse(since) : null;
  if (since && !Number.isFinite(sinceMs)) throw new V1Error(400, "invalid_request", "updated_since must be an ISO 8601 date-time, e.g. 2026-12-01T00:00:00Z.");
  const cursor = c.req.query("cursor") ? decodeCursor(c.req.query("cursor")!) : null;

  const db = c.get("db");
  const site = c.get("site");
  const conds = [eq(schema.posts.siteId, site.id), eq(schema.posts.status, "published")];
  if (sinceMs !== null) conds.push(sql`${liveUpdatedAt} > ${sinceMs}`);
  if (cursor) conds.push(sql`(${liveUpdatedAt} < ${cursor.updatedAt} or (${liveUpdatedAt} = ${cursor.updatedAt} and ${schema.posts.id} < ${cursor.id}))`);
  const rows = await db
    .select()
    .from(schema.posts)
    .where(and(...conds))
    .orderBy(desc(liveUpdatedAt), desc(schema.posts.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  const data = [];
  for (const p of page) data.push(await publicPost(c.env, db, p, site));
  const last = page.at(-1);
  return cached(c, { data, next_cursor: rows.length > limit && last?.published ? encodeCursor(last.published.updatedAt, last.id) : null });
});

async function onePost(c: Context<V1Env>, where: "id" | "slug", value: string) {
  need(c, "content:read");
  const db = c.get("db");
  const site = c.get("site");
  const rows = await live(db, site.id);
  const post = rows.find((p) => (where === "id" ? p.id === value : p.published?.slug === value));
  if (!post) throw new V1Error(404, "not_found", "Post not found");
  return cached(c, await publicPost(c.env, db, post, site));
}

v1Routes.get("/posts/by-slug/:slug", (c) => onePost(c, "slug", c.req.param("slug")));
v1Routes.get("/posts/:id", (c) => onePost(c, "id", c.req.param("id")));

/** The site's llms.txt (llmstxt.org), for the site to serve at /llms.txt. */
v1Routes.get("/llms.txt", async (c) => {
  need(c, "content:read");
  const site = c.get("site");
  const [settings] = await c.get("db").select({ intro: schema.aiSettings.llmsIntro }).from(schema.aiSettings).where(eq(schema.aiSettings.siteId, site.id)).limit(1);
  const { text } = await buildLlmsTxt(c.get("db"), site, settings?.intro ?? null);
  c.header("Cache-Control", "public, max-age=3600");
  return c.text(text, 200, { "content-type": "text/plain; charset=utf-8" });
});

v1Routes.get("/categories", async (c) => {
  need(c, "content:read");
  const counts = new Map<string, number>();
  for (const p of await live(c.get("db"), c.get("site").id)) for (const name of p.published?.categories ?? []) counts.set(name, (counts.get(name) ?? 0) + 1);
  const data = [...counts].map(([name, post_count]) => ({ name, slug: name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""), post_count })).sort((a, b) => a.name.localeCompare(b.name));
  return cached(c, { data, next_cursor: null });
});

v1Routes.get("/authors", async (c) => {
  need(c, "content:read");
  const db = c.get("db");
  const ids = [...new Set((await live(db, c.get("site").id)).map((p) => p.createdBy))];
  const data = [];
  for (const id of ids) {
    const [u] = await db.select({ name: schema.users.name, avatar: schema.users.avatarUrl }).from(schema.users).where(eq(schema.users.id, id)).limit(1);
    if (u) data.push({ id, name: u.name ?? c.get("site").name, bio: null, avatar_url: u.avatar });
  }
  return cached(c, { data, next_cursor: null });
});

v1Routes.post("/posts/:id/live-url", async (c) => {
  need(c, "content:write");
  const { url } = (await c.req.json().catch(() => ({}))) as { url?: unknown };
  if (typeof url !== "string" || !/^https?:\/\/[^\s]+$/.test(url) || url.length > 2000) {
    throw new V1Error(400, "invalid_request", 'Send JSON { "url": "https://your-site.com/blog/the-post" }.');
  }
  const db = c.get("db");
  const site = c.get("site");
  const [post] = await db
    .select({ id: schema.posts.id })
    .from(schema.posts)
    .where(and(eq(schema.posts.id, c.req.param("id")), eq(schema.posts.siteId, site.id)))
    .limit(1);
  if (!post) throw new V1Error(404, "not_found", "Post not found");
  await setLiveUrl(c.env, db, post.id, url, c.get("fetcher"));
  return c.json({ ok: true });
});
