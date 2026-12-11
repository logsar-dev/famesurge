import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { and, desc, eq } from "drizzle-orm";
import { schema } from "@famesurge/db";
import { MAX_UPLOAD_BYTES, generateImageSchema, htmlToText, updateImageSchema, type ImageResponse } from "@famesurge/shared";
import type { AppEnv, Bindings, Db } from "../env";
import { newId } from "../lib/crypto";
import { body, iso, requirePermission } from "../lib/http";
import { ImageGenError, drawImage, extFor, fileSlug, imageSize, mediaUrl, sniffType, writeImageBrief } from "../lib/images";
import { LlmError } from "../lib/llm";
import { recordUsage, releaseImage, reserveImage } from "../lib/usage";

type ImageRow = typeof schema.images.$inferSelect;

export const presentImage = (env: Bindings, i: ImageRow): ImageResponse => ({
  id: i.id,
  url: mediaUrl(env, i.key),
  alt: i.alt,
  prompt: i.prompt,
  source: i.source,
  width: i.width,
  height: i.height,
  createdAt: iso(i.createdAt),
});

export async function loadImage(db: Db, workspaceId: string, siteId: string, imageId: string): Promise<ImageRow | null> {
  const rows = await db
    .select()
    .from(schema.images)
    .where(and(eq(schema.images.id, imageId), eq(schema.images.siteId, siteId), eq(schema.images.workspaceId, workspaceId)))
    .limit(1);
  return rows[0] ?? null;
}

/** Deletes the stored files for a set of images. Rows are removed by the caller or by cascade. */
export async function deleteImageObjects(env: Bindings, keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += 1000) await env.IMAGES.delete(keys.slice(i, i + 1000));
}

/** Mounted at /workspaces/:workspaceId/sites/:siteId/posts/:postId/images. */
export const imageRoutes = new Hono<AppEnv>();

async function context(c: Context<AppEnv>) {
  const db = c.get("db");
  const rows = await db
    .select({ post: schema.posts, site: schema.sites })
    .from(schema.posts)
    .innerJoin(schema.sites, eq(schema.sites.id, schema.posts.siteId))
    .where(
      and(
        eq(schema.posts.id, c.req.param("postId") ?? ""),
        eq(schema.posts.siteId, c.req.param("siteId") ?? ""),
        eq(schema.posts.workspaceId, c.get("workspaceId")),
      ),
    )
    .limit(1);
  if (!rows[0]) throw new HTTPException(404, { message: "Post not found" });
  return { db, ...rows[0] };
}

async function store(
  c: Context<AppEnv>,
  x: { siteId: string; postId: string; bytes: Uint8Array; filename: string; alt: string; prompt: string; source: "ai" | "upload" },
): Promise<ImageRow> {
  const type = sniffType(x.bytes);
  if (!type) throw new HTTPException(400, { message: "That file isn't a JPEG, PNG, WebP or GIF image." });
  const id = newId();
  const key = `${c.get("workspaceId")}/${x.siteId}/${id.slice(0, 8)}-${fileSlug(x.filename)}.${extFor(type)}`;
  await c.env.IMAGES.put(key, x.bytes, { httpMetadata: { contentType: type, cacheControl: "public, max-age=31536000, immutable" } });
  const size = imageSize(x.bytes, type);
  const row: ImageRow = {
    id,
    workspaceId: c.get("workspaceId"),
    siteId: x.siteId,
    postId: x.postId,
    key,
    contentType: type,
    bytes: x.bytes.byteLength,
    width: size?.width ?? null,
    height: size?.height ?? null,
    alt: x.alt,
    prompt: x.prompt,
    source: x.source,
    createdBy: c.get("user").id,
    createdAt: Date.now(),
  };
  await c.get("db").insert(schema.images).values(row);
  return row;
}

imageRoutes.get("/", async (c) => {
  const { db, post } = await context(c);
  const rows = await db.select().from(schema.images).where(eq(schema.images.postId, post.id)).orderBy(desc(schema.images.createdAt)).limit(100);
  return c.json(rows.map((r) => presentImage(c.env, r)));
});

imageRoutes.post("/generate", async (c) => {
  requirePermission(c, "posts.write");
  const input = await body(c, generateImageSchema);
  const { db, post, site } = await context(c);
  if (!input.prompt && !c.env.LLM_API_KEY) throw new HTTPException(503, { message: "AI writing isn't set up yet: an admin needs to add LLM_API_KEY." });
  await reserveImage(db, c.get("workspaceId"));
  try {
    let brief = input.prompt ? { prompt: input.prompt, alt: "", filename: fileSlug(post.title || post.brief.keyword) } : null;
    if (!brief) {
      const r = await writeImageBrief(
        c.env,
        {
          siteName: site.name,
          niche: site.niche,
          imageStyle: site.voiceProfile?.imageStyle,
          title: post.title,
          keyword: post.brief.keyword,
          excerpt: htmlToText(post.content).slice(0, 700),
          section: input.purpose === "inline" ? input.section : undefined,
        },
        c.get("fetcher"),
      );
      brief = r.brief;
      await recordUsage(db, c.get("workspaceId"), r.usage);
    }
    const bytes = await drawImage(c.env, brief.prompt, input.purpose, c.get("fetcher"));
    const row = await store(c, { siteId: site.id, postId: post.id, bytes, filename: brief.filename, alt: brief.alt, prompt: brief.prompt, source: "ai" });
    if (input.purpose === "featured") {
      await db.update(schema.posts).set({ featuredImageId: row.id, updatedAt: Date.now() }).where(eq(schema.posts.id, post.id));
    }
    return c.json(presentImage(c.env, row), 201);
  } catch (err) {
    await releaseImage(db, c.get("workspaceId"));
    if (err instanceof LlmError || err instanceof ImageGenError) throw new HTTPException(502, { message: err.message });
    throw err;
  }
});

imageRoutes.post("/upload", async (c) => {
  requirePermission(c, "posts.write");
  const { post, site } = await context(c);
  const len = Number(c.req.header("content-length") ?? 0);
  if (len > MAX_UPLOAD_BYTES + 64 * 1024) throw new HTTPException(413, { message: "Images can be up to 8 MB." });
  const form = await c.req.formData().catch(() => null);
  const file = form?.get("file");
  if (!file || typeof file === "string") throw new HTTPException(400, { message: "Choose an image file to upload." });
  if (file.size > MAX_UPLOAD_BYTES) throw new HTTPException(413, { message: "Images can be up to 8 MB." });
  const bytes = new Uint8Array(await file.arrayBuffer());
  const alt = String(form?.get("alt") ?? "").trim().slice(0, 300);
  const purpose = String(form?.get("purpose") ?? "inline");
  const row = await store(c, { siteId: site.id, postId: post.id, bytes, filename: file.name.replace(/\.[a-z0-9]+$/i, ""), alt, prompt: "", source: "upload" });
  if (purpose === "featured") {
    await c.get("db").update(schema.posts).set({ featuredImageId: row.id, updatedAt: Date.now() }).where(eq(schema.posts.id, post.id));
  }
  return c.json(presentImage(c.env, row), 201);
});

imageRoutes.patch("/:imageId", async (c) => {
  requirePermission(c, "posts.write");
  const input = await body(c, updateImageSchema);
  const { db, site } = await context(c);
  const img = await loadImage(db, c.get("workspaceId"), site.id, c.req.param("imageId"));
  if (!img) throw new HTTPException(404, { message: "Image not found" });
  await db.update(schema.images).set({ alt: input.alt }).where(eq(schema.images.id, img.id));
  return c.json(presentImage(c.env, { ...img, alt: input.alt }));
});

imageRoutes.delete("/:imageId", async (c) => {
  requirePermission(c, "posts.write");
  const { db, site } = await context(c);
  const img = await loadImage(db, c.get("workspaceId"), site.id, c.req.param("imageId"));
  if (!img) throw new HTTPException(404, { message: "Image not found" });
  await db.update(schema.posts).set({ featuredImageId: null }).where(eq(schema.posts.featuredImageId, img.id));
  await db.delete(schema.images).where(eq(schema.images.id, img.id));
  await deleteImageObjects(c.env, [img.key]);
  return c.json({ ok: true });
});
