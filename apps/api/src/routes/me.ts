import { Hono } from "hono";
import { and, asc, eq, gte, inArray, sql } from "drizzle-orm";
import { schema } from "@famesurge/db";
import { updateMeSchema, type ClientOverview, type MeResponse } from "@famesurge/shared";
import { newestDate, rangeEnding, totalsFor } from "../lib/performance";
import type { AppEnv } from "../env";
import { body } from "../lib/http";

export const meRoute = new Hono<AppEnv>()
  .get("/", async (c) => {
    const user = c.get("user");
    const db = c.get("db");
    const rows = await db
      .select({ id: schema.workspaces.id, name: schema.workspaces.name, role: schema.memberships.role })
      .from(schema.memberships)
      .innerJoin(schema.workspaces, eq(schema.workspaces.id, schema.memberships.workspaceId))
      .where(eq(schema.memberships.userId, user.id))
      .orderBy(asc(schema.workspaces.name));
    const prefs = await db.select({ emailAlerts: schema.users.emailAlerts }).from(schema.users).where(eq(schema.users.id, user.id)).limit(1);
    const res: MeResponse = { user, workspaces: rows, emailAlerts: prefs[0]?.emailAlerts ?? true };
    return c.json(res);
  })
  /** Every workspace the user owns or edits, with headline numbers: the agency's client list. */
  .get("/clients", async (c) => {
    const db = c.get("db");
    const mine = await db
      .select({ ws: schema.workspaces, role: schema.memberships.role })
      .from(schema.memberships)
      .innerJoin(schema.workspaces, eq(schema.workspaces.id, schema.memberships.workspaceId))
      .where(and(eq(schema.memberships.userId, c.get("user").id), inArray(schema.memberships.role, ["owner", "editor"])))
      .orderBy(asc(schema.workspaces.name));
    const out: ClientOverview[] = [];
    for (const { ws, role } of mine) {
      const sites = await db.select().from(schema.sites).where(eq(schema.sites.workspaceId, ws.id));
      const ids = sites.map((s) => s.id);
      const end = await newestDate(db, ids);
      const range = end ? rangeEnding(end, 28) : null;
      const now = range ? await totalsFor(db, ids, range.start, range.end) : null;
      const before = range ? await totalsFor(db, ids, range.prevStart, range.prevEnd) : null;
      const count = async (where: ReturnType<typeof and>) => Number((await db.select({ n: sql<number>`count(*)` }).from(schema.posts).where(where))[0]?.n ?? 0);
      out.push({
        workspaceId: ws.id,
        name: ws.name,
        role,
        plan: ws.plan,
        sites: sites.length,
        clicks: now?.clicks ?? 0,
        clicksBefore: before?.clicks ?? 0,
        published30: await count(and(eq(schema.posts.workspaceId, ws.id), eq(schema.posts.status, "published"), gte(schema.posts.publishedAt, Date.now() - 30 * 86_400_000))),
        awaitingReview: await count(and(eq(schema.posts.workspaceId, ws.id), eq(schema.posts.status, "ready"))),
        needsAttention: sites.filter((s) => s.syncStatus === "error" || s.health?.status === "fail").length,
      });
    }
    return c.json(out);
  })
  .patch("/", async (c) => {
    const input = await body(c, updateMeSchema);
    const set: Partial<typeof schema.users.$inferInsert> = {};
    if (input.emailAlerts !== undefined) set.emailAlerts = input.emailAlerts;
    if (input.name !== undefined) set.name = input.name;
    if (Object.keys(set).length) await c.get("db").update(schema.users).set(set).where(eq(schema.users.id, c.get("user").id));
    return c.json({ ok: true });
  });
