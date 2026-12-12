import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { and, between, desc, eq, inArray, sql } from "drizzle-orm";
import { schema } from "@famesurge/db";
import {
  createPostSchema,
  scheduleSchema,
  slugify,
  updatePostSchema,
  wordCount,
  type Brief,
  type PostResponse,
  type PostSummary,
  type StreamEvent,
  type VersionSummary,
} from "@famesurge/shared";
import type { AppEnv, Db } from "../env";
import { newId } from "../lib/crypto";
import { body, iso, requirePermission } from "../lib/http";
import { LlmError, streamText, type Usage } from "../lib/llm";
import { markdownToHtml } from "../lib/markdown";
import { draftPrompt, outlinePrompt, parseDraft, type LinkCandidate, type SiteContext } from "../lib/prompts";
import { newestDate, rangeEnding } from "../lib/performance";
import { recordUsage, releaseGeneration, reserveGeneration } from "../lib/usage";
import { deleteImageObjects, imageRoutes, loadImage, presentImage } from "./images";
import { emitEvent, pingIndexNow } from "../lib/publish";
import { notReadyReason, publishPost } from "../lib/golive";
import { audit } from "../lib/audit";
import { presentDelivery } from "./publishing";
import type { PublishResult } from "@famesurge/shared";

/** Mounted at /workspaces/:workspaceId/sites/:siteId/posts. */
export const postRoutes = new Hono<AppEnv>();

type PostRow = typeof schema.posts.$inferSelect;

async function loadSite(c: Context<AppEnv>) {
  const rows = await c
    .get("db")
    .select()
    .from(schema.sites)
    .where(and(eq(schema.sites.id, c.req.param("siteId") ?? ""), eq(schema.sites.workspaceId, c.get("workspaceId"))))
    .limit(1);
  if (!rows[0]) throw new HTTPException(404, { message: "Site not found" });
  return rows[0];
}

async function loadPost(c: Context<AppEnv>, siteId: string): Promise<PostRow> {
  const rows = await c
    .get("db")
    .select()
    .from(schema.posts)
    .where(and(eq(schema.posts.id, c.req.param("postId") ?? ""), eq(schema.posts.siteId, siteId), eq(schema.posts.workspaceId, c.get("workspaceId"))))
    .limit(1);
  if (!rows[0]) throw new HTTPException(404, { message: "Post not found" });
  return rows[0];
}

async function present(c: Context<AppEnv>, p: PostRow): Promise<PostResponse> {
  const img = p.featuredImageId ? await loadImage(c.get("db"), p.workspaceId, p.siteId, p.featuredImageId) : null;
  return { ...base(p), featuredImage: img ? presentImage(c.env, img) : null };
}

/** True when the editor holds changes that the live version doesn't have yet. */
function unpublishedChanges(p: PostRow): boolean {
  const s = p.published;
  if (!s || p.status !== "published") return false;
  return (
    s.title !== p.title ||
    s.slug !== p.slug ||
    s.metaDescription !== p.metaDescription ||
    s.content !== p.content ||
    s.featuredImageId !== p.featuredImageId ||
    JSON.stringify(s.categories) !== JSON.stringify(p.categories) ||
    JSON.stringify(s.tags) !== JSON.stringify(p.tags)
  );
}

const base = (p: PostRow): Omit<PostResponse, "featuredImage"> => ({
  id: p.id,
  categories: p.categories,
  tags: p.tags,
  publishedAt: p.status === "published" && p.publishedAt ? iso(p.publishedAt) : null,
  scheduledAt: p.status === "scheduled" && p.scheduledAt ? iso(p.scheduledAt) : null,
  scheduleError: p.scheduleError,
  liveUrl: p.status === "published" ? p.liveUrl : null,
  hasUnpublishedChanges: unpublishedChanges(p),
  siteId: p.siteId,
  title: p.title,
  slug: p.slug,
  metaDescription: p.metaDescription,
  brief: p.brief,
  outline: p.outline,
  content: p.content,
  status: p.status,
  createdAt: iso(p.createdAt),
  updatedAt: iso(p.updatedAt),
});

postRoutes.get("/", async (c) => {
  const site = await loadSite(c);
  const rows = await c
    .get("db")
    .select()
    .from(schema.posts)
    .where(eq(schema.posts.siteId, site.id))
    .orderBy(desc(schema.posts.updatedAt))
    .limit(200);
  const res: PostSummary[] = rows.map((p) => ({
    id: p.id,
    siteId: p.siteId,
    title: p.title,
    keyword: p.brief.keyword,
    status: p.status,
    words: wordCount(p.content),
    updatedAt: iso(p.updatedAt),
    scheduledAt: p.status === "scheduled" && p.scheduledAt ? iso(p.scheduledAt) : null,
  }));
  return c.json(res);
});

postRoutes.post("/", async (c) => {
  requirePermission(c, "posts.write");
  const input = await body(c, createPostSchema);
  const site = await loadSite(c);
  const now = Date.now();
  const id = newId();
  const title = input.title ?? "";
  await c
    .get("db")
    .insert(schema.posts)
    .values({
      id,
      workspaceId: c.get("workspaceId"),
      siteId: site.id,
      title,
      slug: slugify(title || input.brief.keyword),
      brief: input.brief,
      createdBy: c.get("user").id,
      createdAt: now,
      updatedAt: now,
    });
  return c.json(await present(c, (await c.get("db").select().from(schema.posts).where(eq(schema.posts.id, id)))[0]!), 201);
});

postRoutes.get("/:postId", async (c) => {
  const site = await loadSite(c);
  return c.json(await present(c, await loadPost(c, site.id)));
});

postRoutes.patch("/:postId", async (c) => {
  requirePermission(c, "posts.write");
  const input = await body(c, updatePostSchema);
  const site = await loadSite(c);
  const post = await loadPost(c, site.id);
  if (post.status === "published" && input.status) {
    throw new HTTPException(409, { message: "This article is live. Unpublish it first to move it back to draft." });
  }
  if (post.status === "scheduled" && input.status) {
    throw new HTTPException(409, { message: "This article is scheduled. Cancel the schedule first." });
  }
  if (input.featuredImageId && !(await loadImage(c.get("db"), c.get("workspaceId"), site.id, input.featuredImageId))) {
    throw new HTTPException(400, { message: "That image doesn't belong to this site" });
  }
  const patch = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined));
  await c
    .get("db")
    .update(schema.posts)
    .set({ ...patch, updatedAt: Date.now() })
    .where(eq(schema.posts.id, post.id));
  return c.json(await present(c, await loadPost(c, site.id)));
});

postRoutes.delete("/:postId", async (c) => {
  requirePermission(c, "posts.write");
  const site = await loadSite(c);
  const post = await loadPost(c, site.id);
  if (post.status === "published") {
    requirePermission(c, "posts.publish");
    await emitEvent(c.env, c.get("db"), site, post, "post.deleted");
    if (post.liveUrl) await pingIndexNow(site, [post.liveUrl], c.get("fetcher"));
  } else if (Object.keys(post.externalIds).some((k) => !k.includes(":"))) {
    // Unpublished, but a copy still sits on a destination as a draft: remove that too.
    await emitEvent(c.env, c.get("db"), site, post, "post.deleted");
  }
  await audit(c.get("db"), c.get("workspaceId"), c.get("user").id, "post.deleted", `Deleted “${post.title || "Untitled"}”${post.status === "published" ? " (it was live)" : ""}`);
  // The article's images go with it.
  const imgs = await c.get("db").select({ key: schema.images.key }).from(schema.images).where(eq(schema.images.postId, post.id));
  await c.get("db").delete(schema.images).where(eq(schema.images.postId, post.id));
  await c.get("db").delete(schema.posts).where(eq(schema.posts.id, post.id));
  await deleteImageObjects(c.env, imgs.map((i) => i.key));
  return c.json({ ok: true });
});

// --- Versions -----------------------------------------------------------------

async function saveVersion(db: Db, post: Pick<PostRow, "id" | "title" | "metaDescription" | "content">, source: "ai_draft" | "manual" | "restore", userId: string | null) {
  const id = newId();
  await db.insert(schema.postVersions).values({ id, postId: post.id, title: post.title, metaDescription: post.metaDescription, content: post.content, source, createdBy: userId, createdAt: Date.now() });
  return id;
}

/** Saves the post's current text as a version unless the newest version already holds exactly that. */
async function snapshotIfChanged(db: Db, post: PostRow, source: "manual" | "restore", userId: string | null) {
  if (!post.content.trim()) return null;
  const latest = await db
    .select({ content: schema.postVersions.content, title: schema.postVersions.title })
    .from(schema.postVersions)
    .where(eq(schema.postVersions.postId, post.id))
    .orderBy(desc(schema.postVersions.createdAt))
    .limit(1);
  if (latest[0] && latest[0].content === post.content && latest[0].title === post.title) return null;
  return saveVersion(db, post, source, userId);
}

postRoutes.get("/:postId/versions", async (c) => {
  const site = await loadSite(c);
  const post = await loadPost(c, site.id);
  const rows = await c
    .get("db")
    .select({
      id: schema.postVersions.id,
      source: schema.postVersions.source,
      title: schema.postVersions.title,
      content: schema.postVersions.content,
      createdAt: schema.postVersions.createdAt,
      createdBy: schema.users.name,
    })
    .from(schema.postVersions)
    .leftJoin(schema.users, eq(schema.users.id, schema.postVersions.createdBy))
    .where(eq(schema.postVersions.postId, post.id))
    .orderBy(desc(schema.postVersions.createdAt))
    .limit(50);
  const res: VersionSummary[] = rows.map((r) => ({ id: r.id, source: r.source, title: r.title, words: wordCount(r.content), createdAt: iso(r.createdAt), createdBy: r.createdBy }));
  return c.json(res);
});

postRoutes.post("/:postId/versions", async (c) => {
  requirePermission(c, "posts.write");
  const site = await loadSite(c);
  const post = await loadPost(c, site.id);
  const id = await snapshotIfChanged(c.get("db"), post, "manual", c.get("user").id);
  return c.json({ id, saved: id !== null }, id ? 201 : 200);
});

postRoutes.get("/:postId/versions/:versionId", async (c) => {
  const site = await loadSite(c);
  const post = await loadPost(c, site.id);
  const rows = await c
    .get("db")
    .select()
    .from(schema.postVersions)
    .where(and(eq(schema.postVersions.id, c.req.param("versionId")), eq(schema.postVersions.postId, post.id)))
    .limit(1);
  if (!rows[0]) throw new HTTPException(404, { message: "Version not found" });
  const v = rows[0];
  return c.json({ id: v.id, title: v.title, metaDescription: v.metaDescription, content: v.content, source: v.source, createdAt: iso(v.createdAt) });
});

postRoutes.post("/:postId/versions/:versionId/restore", async (c) => {
  requirePermission(c, "posts.write");
  const db = c.get("db");
  const site = await loadSite(c);
  const post = await loadPost(c, site.id);
  const rows = await db
    .select()
    .from(schema.postVersions)
    .where(and(eq(schema.postVersions.id, c.req.param("versionId")), eq(schema.postVersions.postId, post.id)))
    .limit(1);
  if (!rows[0]) throw new HTTPException(404, { message: "Version not found" });
  // Keep what's there now, so restoring can itself be undone.
  await snapshotIfChanged(db, post, "restore", c.get("user").id);
  await db
    .update(schema.posts)
    .set({ title: rows[0].title, metaDescription: rows[0].metaDescription, content: rows[0].content, updatedAt: Date.now() })
    .where(eq(schema.posts.id, post.id));
  return c.json(await present(c, await loadPost(c, site.id)));
});

// --- AI: outline and draft, streamed as one JSON object per line ------------

function siteContext(site: typeof schema.sites.$inferSelect): SiteContext {
  return { name: site.name, url: site.url, niche: site.niche, voice: site.voiceProfile ?? null };
}

/** The site's own pages that get the most search impressions, with the search each is best known for. */
async function linkCandidates(db: Db, siteId: string, excludeSlug: string): Promise<LinkCandidate[]> {
  const end = await newestDate(db, [siteId]);
  if (!end) return [];
  const r = rangeEnding(end, 90);
  const R = schema.gscRows;
  const pages = await db
    .select({ page: R.page, impressions: sql<number>`sum(${R.impressions})` })
    .from(R)
    .where(and(eq(R.siteId, siteId), between(R.date, r.start, r.end)))
    .groupBy(R.page)
    .orderBy(desc(sql`sum(${R.impressions})`))
    .limit(25);
  if (pages.length === 0) return [];
  const tops = await db
    .select({ page: R.page, query: R.query, impressions: sql<number>`sum(${R.impressions})` })
    .from(R)
    .where(and(eq(R.siteId, siteId), between(R.date, r.start, r.end), inArray(R.page, pages.map((p) => p.page))))
    .groupBy(R.page, R.query);
  const best = new Map<string, { query: string; impressions: number }>();
  for (const t of tops) {
    const cur = best.get(t.page);
    if (!cur || Number(t.impressions) > cur.impressions) best.set(t.page, { query: t.query, impressions: Number(t.impressions) });
  }
  return pages
    .filter((p) => !excludeSlug || !p.page.replace(/\/$/, "").endsWith(`/${excludeSlug}`))
    .map((p) => ({ url: p.page, topic: best.get(p.page)?.query ?? "" }));
}

function streamResponse(c: Context<AppEnv>, work: (send: (ev: StreamEvent) => Promise<void>) => Promise<void>): Response {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const enc = new TextEncoder();
  let open = true;
  const send = async (ev: StreamEvent) => {
    if (!open) return;
    try {
      await writer.write(enc.encode(`${JSON.stringify(ev)}\n`));
    } catch {
      open = false; // The browser went away; keep going so the result is still saved.
    }
  };
  const task = work(send).finally(() => writer.close().catch(() => undefined));
  try {
    c.executionCtx.waitUntil(task);
  } catch {
    /* No execution context in tests; the reader drives the stream. */
  }
  return new Response(readable, {
    headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
}

async function startGeneration(c: Context<AppEnv>) {
  requirePermission(c, "posts.write");
  if (!c.env.LLM_API_KEY) throw new HTTPException(503, { message: "AI writing isn't set up yet: an admin needs to add LLM_API_KEY." });
  await reserveGeneration(c.get("db"), c.get("workspaceId"));
}

async function runModel(
  c: Context<AppEnv>,
  prompt: { system: string; prompt: string; maxTokens: number },
  send: (ev: StreamEvent) => Promise<void>,
): Promise<{ text: string; usage: Usage } | null> {
  let text = "";
  try {
    const gen = streamText({ apiKey: c.env.LLM_API_KEY!, model: c.env.LLM_MODEL, baseUrl: c.env.LLM_BASE_URL, ...prompt }, c.get("fetcher"));
    for (;;) {
      const r = await gen.next();
      if (r.done) {
        await recordUsage(c.get("db"), c.get("workspaceId"), r.value);
        return { text, usage: r.value };
      }
      text += r.value;
      await send({ t: r.value });
    }
  } catch (err) {
    if (!text) await releaseGeneration(c.get("db"), c.get("workspaceId"));
    await send({ error: err instanceof LlmError ? err.message : "Writing stopped unexpectedly. Try again." });
    if (!(err instanceof LlmError)) console.error("generation failed", err);
    return null;
  }
}

postRoutes.post("/:postId/outline", async (c) => {
  const site = await loadSite(c);
  const post = await loadPost(c, site.id);
  await startGeneration(c);
  const p = outlinePrompt(siteContext(site), post.brief as Brief, post.title || undefined);
  return streamResponse(c, async (send) => {
    const r = await runModel(c, p, send);
    if (!r) return;
    await c.get("db").update(schema.posts).set({ outline: r.text.trim(), updatedAt: Date.now() }).where(eq(schema.posts.id, post.id));
    await send({ done: true });
  });
});

postRoutes.post("/:postId/draft", async (c) => {
  const site = await loadSite(c);
  const post = await loadPost(c, site.id);
  await startGeneration(c);
  const db = c.get("db");
  const links = await linkCandidates(db, site.id, post.slug);
  const p = draftPrompt(siteContext(site), post.brief as Brief, post.outline, links, post.title || undefined);
  const userId = c.get("user").id;
  return streamResponse(c, async (send) => {
    const r = await runModel(c, p, send);
    if (!r) return;
    const d = parseDraft(r.text);
    // Keep the current text as a version first, so a new draft never loses work.
    const fresh = (await db.select().from(schema.posts).where(eq(schema.posts.id, post.id)))[0] ?? post;
    await snapshotIfChanged(db, fresh, "manual", userId);
    const next = {
      title: fresh.title.trim() || d.title,
      metaDescription: fresh.metaDescription.trim() || d.meta,
      slug: fresh.slug.trim() || slugify(d.slug || d.title || post.brief.keyword),
      content: markdownToHtml(d.body),
    };
    await db.update(schema.posts).set({ ...next, updatedAt: Date.now() }).where(eq(schema.posts.id, post.id));
    const versionId = await saveVersion(db, { id: post.id, ...next }, "ai_draft", userId);
    await send({ done: true, versionId });
  });
});

// --- Publishing ------------------------------------------------------------

/**
 * Publishes the article, or sends the editor's latest version if it's already live. Freezes a snapshot,
 * so later autosaves don't reach the site until this is called again.
 */
postRoutes.post("/:postId/publish", async (c) => {
  requirePermission(c, "posts.publish");
  const db = c.get("db");
  const site = await loadSite(c);
  const post = await loadPost(c, site.id);
  const reason = notReadyReason(post);
  if (reason) throw new HTTPException(400, { message: reason });
  const { post: fresh, rows, wasLive } = await publishPost(c.env, db, site, post, c.get("fetcher"));
  await audit(db, c.get("workspaceId"), c.get("user").id, wasLive ? "post.updated" : "post.published", `${wasLive ? "Updated" : "Published"} “${fresh.title}” on ${site.name}`);
  const res: PublishResult = { post: await present(c, fresh), deliveries: rows.map((r) => presentDelivery(r, fresh.title)) };
  return c.json(res);
});

/** Publishes later. The article's text at that moment is what goes live. */
postRoutes.post("/:postId/schedule", async (c) => {
  requirePermission(c, "posts.publish");
  const { at } = await body(c, scheduleSchema);
  const db = c.get("db");
  const site = await loadSite(c);
  const post = await loadPost(c, site.id);
  if (post.status === "published") throw new HTTPException(409, { message: "This article is already live. Use “Update live article” to change it." });
  const reason = notReadyReason(post);
  if (reason) throw new HTTPException(400, { message: reason });
  const when = Date.parse(at);
  if (when < Date.now() + 60_000) throw new HTTPException(400, { message: "Pick a time at least a minute from now." });
  if (when > Date.now() + 366 * 24 * 60 * 60 * 1000) throw new HTTPException(400, { message: "Pick a time within the next year." });
  await db
    .update(schema.posts)
    .set({ status: "scheduled", scheduledAt: when, scheduledBy: c.get("user").id, scheduleError: null, updatedAt: Date.now() })
    .where(eq(schema.posts.id, post.id));
  await audit(db, c.get("workspaceId"), c.get("user").id, "post.scheduled", `Scheduled “${post.title}” on ${site.name} for ${new Date(when).toISOString().slice(0, 16).replace("T", " ")} UTC`);
  return c.json(await present(c, await loadPost(c, site.id)));
});

postRoutes.delete("/:postId/schedule", async (c) => {
  requirePermission(c, "posts.publish");
  const db = c.get("db");
  const site = await loadSite(c);
  const post = await loadPost(c, site.id);
  if (post.status !== "scheduled") throw new HTTPException(409, { message: "This article isn't scheduled." });
  await db.update(schema.posts).set({ status: "ready", scheduledAt: null, updatedAt: Date.now() }).where(eq(schema.posts.id, post.id));
  await audit(db, c.get("workspaceId"), c.get("user").id, "post.unscheduled", `Cancelled the schedule for “${post.title}”`);
  return c.json(await present(c, await loadPost(c, site.id)));
});

postRoutes.post("/:postId/unpublish", async (c) => {
  requirePermission(c, "posts.publish");
  const db = c.get("db");
  const site = await loadSite(c);
  const post = await loadPost(c, site.id);
  if (post.status !== "published") throw new HTTPException(409, { message: "This article isn't live." });
  const rows = await emitEvent(c.env, db, site, post, "post.unpublished");
  await audit(db, c.get("workspaceId"), c.get("user").id, "post.unpublished", `Unpublished “${post.title}” on ${site.name}`);
  if (post.liveUrl) await pingIndexNow(site, [post.liveUrl], c.get("fetcher"));
  await db.update(schema.posts).set({ status: "draft", published: null, updatedAt: Date.now() }).where(eq(schema.posts.id, post.id));
  const fresh = await loadPost(c, site.id);
  const res: PublishResult = { post: await present(c, fresh), deliveries: rows.map((r) => presentDelivery(r, fresh.title)) };
  return c.json(res);
});

postRoutes.route("/:postId/images", imageRoutes);
