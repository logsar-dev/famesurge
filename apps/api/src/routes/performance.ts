import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { asc, eq } from "drizzle-orm";
import { schema } from "@famesurge/db";
import { rangeSchema, type WorkspacePerformance } from "@famesurge/shared";
import type { AppEnv } from "../env";
import { clicksBySite, newestDate, rangeEnding, totalsFor, totalsSeries } from "../lib/performance";

export function parseDays(raw: string | undefined): number {
  const r = rangeSchema.safeParse(raw ?? undefined);
  if (!r.success) throw new HTTPException(400, { message: "Choose 7, 28, 90, 180 or 486 days" });
  return r.data;
}

/** Mounted at /workspaces/:workspaceId/performance: every site in the workspace together. */
export const performanceRoutes = new Hono<AppEnv>().get("/", async (c) => {
  const days = parseDays(c.req.query("days"));
  const db = c.get("db");
  const sites = await db
    .select({ id: schema.sites.id, name: schema.sites.name, url: schema.sites.url })
    .from(schema.sites)
    .where(eq(schema.sites.workspaceId, c.get("workspaceId")))
    .orderBy(asc(schema.sites.name));
  const ids = sites.map((s) => s.id);
  const end = await newestDate(db, ids);
  if (!end) {
    const empty = { clicks: 0, impressions: 0, ctr: 0, position: null };
    const res: WorkspacePerformance = { range: null, current: empty, previous: empty, series: [], sites: sites.map((s) => ({ ...s, current: empty, previous: empty, clicks: [] })) };
    return c.json(res);
  }
  const range = rangeEnding(end, days);
  const [current, previous, series, spark] = await Promise.all([
    totalsFor(db, ids, range.start, range.end),
    totalsFor(db, ids, range.prevStart, range.prevEnd),
    totalsSeries(db, ids, range),
    clicksBySite(db, ids, range),
  ]);
  const perSite = await Promise.all(
    sites.map(async (s) => ({
      ...s,
      current: await totalsFor(db, [s.id], range.start, range.end),
      previous: await totalsFor(db, [s.id], range.prevStart, range.prevEnd),
      clicks: spark.get(s.id) ?? [],
    })),
  );
  const res: WorkspacePerformance = { range, current, previous, series, sites: perSite };
  return c.json(res);
});
