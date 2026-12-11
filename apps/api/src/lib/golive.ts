import { and, eq, lte } from "drizzle-orm";
import { schema } from "@famesurge/db";
import type { Bindings, Db } from "../env";
import { alert } from "./alerts";
import { audit } from "./audit";
import { emitEvent, pingIndexNow } from "./publish";

type Site = typeof schema.sites.$inferSelect;
type Post = typeof schema.posts.$inferSelect;

/** The cron schedule that publishes scheduled articles (every five minutes). Must match wrangler.jsonc. */
export const SCHEDULER_CRON = "*/5 * * * *";

/** Why a post can't go live yet, or null when it's ready. */
export function notReadyReason(post: Pick<Post, "title" | "slug" | "content">): string | null {
  if (!post.title.trim()) return "Add a title before publishing.";
  if (!post.slug.trim()) return "Add a URL slug before publishing.";
  if (!post.content.trim()) return "The article is empty.";
  return null;
}

/** Freezes what's live, sends it to every destination, and pings IndexNow for updates. */
export async function publishPost(env: Bindings, db: Db, site: Site, post: Post, fetcher: typeof fetch) {
  const wasLive = post.status === "published" && !!post.published;
  const now = Date.now();
  const snapshot = {
    title: post.title.trim(),
    slug: post.slug,
    metaDescription: post.metaDescription.trim(),
    content: post.content,
    featuredImageId: post.featuredImageId,
    categories: post.categories,
    tags: post.tags,
    updatedAt: now,
  };
  await db
    .update(schema.posts)
    .set({ status: "published", published: snapshot, publishedAt: wasLive ? post.publishedAt : now, scheduledAt: null, scheduleError: null, updatedAt: now })
    .where(eq(schema.posts.id, post.id));
  const fresh = (await db.select().from(schema.posts).where(eq(schema.posts.id, post.id)))[0]!;
  const rows = await emitEvent(env, db, site, fresh, wasLive ? "post.updated" : "post.published");
  if (wasLive && fresh.liveUrl) await pingIndexNow(site, [fresh.liveUrl], fetcher);
  return { post: fresh, rows, wasLive };
}

/** Publishes every scheduled post that's due. Runs every 5 minutes from the cron trigger. */
export async function runScheduled(env: Bindings, db: Db, fetcher: typeof fetch = (...a) => fetch(...a), now = Date.now()): Promise<{ published: number; failed: number }> {
  const due = await db
    .select({ post: schema.posts, site: schema.sites })
    .from(schema.posts)
    .innerJoin(schema.sites, eq(schema.sites.id, schema.posts.siteId))
    .where(and(eq(schema.posts.status, "scheduled"), lte(schema.posts.scheduledAt, now)))
    .limit(50);
  let published = 0;
  let failed = 0;
  for (const { post, site } of due) {
    // Claim the post so an overlapping run can't publish it twice.
    const claimed = await db
      .update(schema.posts)
      .set({ status: "ready" })
      .where(and(eq(schema.posts.id, post.id), eq(schema.posts.status, "scheduled")))
      .returning({ id: schema.posts.id });
    if (!claimed[0]) continue;
    const reason = notReadyReason(post);
    try {
      if (reason) throw new Error(reason);
      await publishPost(env, db, site, { ...post, status: "ready" }, fetcher);
      await audit(db, post.workspaceId, post.scheduledBy, "post.published", `Published “${post.title}” on schedule`);
      published++;
    } catch (err) {
      failed++;
      const message = err instanceof Error ? err.message : "Publishing failed";
      console.error("scheduled publish failed", post.id, err);
      await db.update(schema.posts).set({ status: "ready", scheduleError: message, updatedAt: Date.now() }).where(eq(schema.posts.id, post.id));
      await alert(env, db, post.workspaceId, {
        subject: `Scheduled article didn't publish: ${post.title || "Untitled"}`,
        lines: [`“${post.title || "Untitled"}” on ${site.name} was scheduled to go live, but it didn't: ${message}`, "It's back in Ready. Fix it, then publish or schedule it again."],
        path: `/sites/${site.id}/posts/${post.id}`,
      });
    }
  }
  return { published, failed };
}
