import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { schema } from "@famesurge/db";
import { addTopicsSchema, autopilotSettingsSchema, type AutopilotResponse, type AutopilotTopic } from "@famesurge/shared";
import type { AppEnv } from "../env";
import { audit } from "../lib/audit";
import { approvalTime, plan, validTimeZone } from "../lib/autopilot";
import { newId } from "../lib/crypto";
import { notReadyReason } from "../lib/golive";
import { body, iso, requirePermission } from "../lib/http";

/** Mounted at /workspaces/:workspaceId/sites/:siteId/autopilot. */
export const autopilotRoutes = new Hono<AppEnv>();

type Row = typeof schema.autopilot.$inferSelect;
type TopicRow = typeof schema.autopilotTopics.$inferSelect;

const DEFAULTS = { enabled: false, mode: "review" as const, days: [2, 4], time: "09:00", timezone: "UTC", wordCount: 1200, images: true, autoTopics: true };

async function site(c: Context<AppEnv>) {
  const [s] = await c
    .get("db")
    .select()
    .from(schema.sites)
    .where(and(eq(schema.sites.id, c.req.param("siteId") ?? ""), eq(schema.sites.workspaceId, c.get("workspaceId"))))
    .limit(1);
  if (!s) throw new HTTPException(404, { message: "Site not found" });
  return s;
}

const presentTopic = (t: TopicRow): AutopilotTopic => ({
  id: t.id,
  keyword: t.keyword,
  notes: t.notes,
  source: t.source,
  status: t.status,
  postId: t.postId,
  slotAt: t.slotAt ? iso(t.slotAt) : null,
  error: t.error,
});

async function respond(c: Context<AppEnv>, siteId: string) {
  const db = c.get("db");
  const [ap] = await db.select().from(schema.autopilot).where(eq(schema.autopilot.siteId, siteId)).limit(1);
  const queue = await db
    .select()
    .from(schema.autopilotTopics)
    .where(and(eq(schema.autopilotTopics.siteId, siteId), inArray(schema.autopilotTopics.status, ["queued", "writing"])))
    .orderBy(asc(schema.autopilotTopics.position));
  const history = await db
    .select()
    .from(schema.autopilotTopics)
    .where(and(eq(schema.autopilotTopics.siteId, siteId), inArray(schema.autopilotTopics.status, ["written", "failed"])))
    .orderBy(desc(schema.autopilotTopics.slotAt), desc(schema.autopilotTopics.createdAt))
    .limit(30);
  const res: AutopilotResponse = {
    settings: ap ? { enabled: ap.enabled, mode: ap.mode, days: ap.days, time: ap.time, timezone: ap.timezone, wordCount: ap.wordCount, images: ap.images, autoTopics: ap.autoTopics } : DEFAULTS,
    nextSlotAt: ap?.nextSlotAt ? iso(ap.nextSlotAt) : null,
    nextWriteAt: ap?.nextWriteAt ? iso(ap.nextWriteAt) : null,
    lastError: ap?.lastError ?? null,
    queue: queue.map(presentTopic),
    history: history.map(presentTopic),
  };
  return c.json(res);
}

autopilotRoutes.get("/", async (c) => respond(c, (await site(c)).id));

autopilotRoutes.put("/", async (c) => {
  requirePermission(c, "sites.manage");
  const input = await body(c, autopilotSettingsSchema);
  if (!validTimeZone(input.timezone)) throw new HTTPException(400, { message: "Unknown time zone" });
  const s = await site(c);
  const db = c.get("db");
  const days = [...new Set(input.days)].sort();
  const row: Row = {
    siteId: s.id,
    workspaceId: c.get("workspaceId"),
    ...input,
    days,
    ...plan({ ...input, days }, Date.now()),
    lastError: null,
    updatedBy: c.get("user").id,
    updatedAt: Date.now(),
  };
  const [before] = await db.select({ enabled: schema.autopilot.enabled }).from(schema.autopilot).where(eq(schema.autopilot.siteId, s.id)).limit(1);
  await db.insert(schema.autopilot).values(row).onConflictDoUpdate({ target: schema.autopilot.siteId, set: { ...row, siteId: undefined } });
  if ((before?.enabled ?? false) !== input.enabled) {
    await audit(db, c.get("workspaceId"), c.get("user").id, input.enabled ? "autopilot.on" : "autopilot.off", `Turned Autopilot ${input.enabled ? "on" : "off"} for ${s.name}${input.enabled ? ` (${input.mode === "auto" ? "publishes on its own" : "drafts wait for review"})` : ""}`);
  }
  return respond(c, s.id);
});

autopilotRoutes.post("/topics", async (c) => {
  requirePermission(c, "posts.write");
  const { topics } = await body(c, addTopicsSchema);
  const s = await site(c);
  const db = c.get("db");
  const [{ max } = { max: 0 }] = await db.select({ max: sql<number>`coalesce(max(${schema.autopilotTopics.position}), 0)` }).from(schema.autopilotTopics).where(eq(schema.autopilotTopics.siteId, s.id));
  const [{ n } = { n: 0 }] = await db.select({ n: sql<number>`count(*)` }).from(schema.autopilotTopics).where(and(eq(schema.autopilotTopics.siteId, s.id), eq(schema.autopilotTopics.status, "queued")));
  if (Number(n) + topics.length > 200) throw new HTTPException(400, { message: "The queue holds up to 200 topics." });
  let pos = Number(max);
  for (const t of topics) {
    await db.insert(schema.autopilotTopics).values({ id: newId(), siteId: s.id, keyword: t.keyword, notes: t.notes ?? "", source: "manual", status: "queued", position: ++pos, createdAt: Date.now() });
  }
  return respond(c, s.id);
});

/** Reorder: the queued topic IDs in their new order. */
autopilotRoutes.post("/topics/order", async (c) => {
  requirePermission(c, "posts.write");
  const s = await site(c);
  const { ids } = (await c.req.json().catch(() => ({}))) as { ids?: unknown };
  if (!Array.isArray(ids) || ids.some((x) => typeof x !== "string") || ids.length > 200) throw new HTTPException(400, { message: "Send { ids: [...] }" });
  const db = c.get("db");
  for (const [i, id] of (ids as string[]).entries()) {
    await db.update(schema.autopilotTopics).set({ position: i + 1 }).where(and(eq(schema.autopilotTopics.id, id), eq(schema.autopilotTopics.siteId, s.id)));
  }
  return respond(c, s.id);
});

/** Put a failed topic back in the queue. */
autopilotRoutes.post("/topics/:topicId/retry", async (c) => {
  requirePermission(c, "posts.write");
  const s = await site(c);
  const db = c.get("db");
  const [{ min } = { min: 1 }] = await db.select({ min: sql<number>`coalesce(min(${schema.autopilotTopics.position}), 1)` }).from(schema.autopilotTopics).where(eq(schema.autopilotTopics.siteId, s.id));
  const r = await db
    .update(schema.autopilotTopics)
    .set({ status: "queued", error: null, slotAt: null, position: Number(min) - 1 })
    .where(and(eq(schema.autopilotTopics.id, c.req.param("topicId")), eq(schema.autopilotTopics.siteId, s.id), eq(schema.autopilotTopics.status, "failed")))
    .returning({ id: schema.autopilotTopics.id });
  if (!r[0]) throw new HTTPException(404, { message: "Topic not found" });
  return respond(c, s.id);
});

autopilotRoutes.delete("/topics/:topicId", async (c) => {
  requirePermission(c, "posts.write");
  const s = await site(c);
  await c
    .get("db")
    .delete(schema.autopilotTopics)
    .where(and(eq(schema.autopilotTopics.id, c.req.param("topicId")), eq(schema.autopilotTopics.siteId, s.id), inArray(schema.autopilotTopics.status, ["queued", "failed"])));
  return respond(c, s.id);
});

/** Approve a reviewed draft: it's scheduled for its slot. */
autopilotRoutes.post("/topics/:topicId/approve", async (c) => {
  requirePermission(c, "posts.publish");
  const s = await site(c);
  const db = c.get("db");
  const [t] = await db.select().from(schema.autopilotTopics).where(and(eq(schema.autopilotTopics.id, c.req.param("topicId")), eq(schema.autopilotTopics.siteId, s.id))).limit(1);
  if (!t?.postId) throw new HTTPException(404, { message: "There's no draft for this topic." });
  const [post] = await db.select().from(schema.posts).where(eq(schema.posts.id, t.postId)).limit(1);
  if (!post) throw new HTTPException(404, { message: "The draft was deleted." });
  if (post.status === "published" || post.status === "scheduled") throw new HTTPException(409, { message: post.status === "published" ? "It's already live." : "It's already scheduled." });
  const reason = notReadyReason(post);
  if (reason) throw new HTTPException(400, { message: reason });
  const at = approvalTime(t.slotAt);
  await db.update(schema.posts).set({ status: "scheduled", scheduledAt: at, scheduledBy: c.get("user").id, scheduleError: null, updatedAt: Date.now() }).where(eq(schema.posts.id, post.id));
  await audit(db, c.get("workspaceId"), c.get("user").id, "post.scheduled", `Approved Autopilot's “${post.title}” for ${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`);
  return respond(c, s.id);
});

/** Write the next slot's article now instead of waiting. */
autopilotRoutes.post("/run", async (c) => {
  requirePermission(c, "sites.manage");
  const s = await site(c);
  const db = c.get("db");
  const [ap] = await db.select().from(schema.autopilot).where(eq(schema.autopilot.siteId, s.id)).limit(1);
  if (!ap?.enabled || !ap.nextSlotAt) throw new HTTPException(409, { message: "Turn Autopilot on first." });
  const busy = await db.select({ id: schema.autopilotTopics.id }).from(schema.autopilotTopics).where(and(eq(schema.autopilotTopics.siteId, s.id), eq(schema.autopilotTopics.status, "writing"))).limit(1);
  if (busy[0]) throw new HTTPException(409, { message: "An article is being written right now. Check back in a few minutes." });
  await db.update(schema.autopilot).set({ nextWriteAt: Date.now() + 60 * 60_000 }).where(eq(schema.autopilot.siteId, s.id));
  await c.env.GSC_QUEUE.send({ siteId: s.id, date: "", autopilot: true, slotAt: ap.nextSlotAt });
  return respond(c, s.id);
});
