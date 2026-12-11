import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { and, asc, between, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { schema } from "@famesurge/db";
import {
  createSiteSchema,
  linkGscSchema,
  updateSiteSchema,
  type CannibalizationResponse,
  type PagePerformance,
  type SitePerformance,
  type SiteResponse,
} from "@famesurge/shared";
import type { AppEnv, Db } from "../env";
import { newId } from "../lib/crypto";
import { body, iso, requirePermission } from "../lib/http";
import { getGoogleConnection, propertiesFor } from "../lib/connections";
import { backfillDates, enqueueDays } from "../lib/sync";
import { cannibalization, newestDate, pageSeries, pageTotals, queriesForPage, rangeEnding, topPages, topQueries, totalsFor, totalsSeries } from "../lib/performance";
import { parseDays } from "./performance";
import { postRoutes } from "./posts";
import { deleteImageObjects } from "./images";
import { publishingRoutes } from "./publishing";
import type { IdeaResponse, TrendRow, TrendsResponse } from "@famesurge/shared";
import { audit } from "../lib/audit";
import { runHealthCheck } from "../lib/health";

/** Mounted at /workspaces/:workspaceId/sites. */
export const siteRoutes = new Hono<AppEnv>();

type SiteRow = typeof schema.sites.$inferSelect;

async function present(db: Db, sites: SiteRow[]): Promise<SiteResponse[]> {
  if (sites.length === 0) return [];
  const ids = sites.map((s) => s.id);
  const stats = await db
    .select({
      siteId: schema.gscTotals.siteId,
      days: sql<number>`count(*)`,
      oldest: sql<string | null>`min(${schema.gscTotals.date})`,
      newest: sql<string | null>`max(${schema.gscTotals.date})`,
    })
    .from(schema.gscTotals)
    .where(inArray(schema.gscTotals.siteId, ids))
    .groupBy(schema.gscTotals.siteId);
  const byId = new Map(stats.map((s) => [s.siteId, s]));

  const recent = new Map<string, { clicks: number; impressions: number }>();
  for (const s of stats) {
    if (!s.newest) continue;
    const from = new Date(Date.parse(`${s.newest}T00:00:00Z`) - 27 * 86_400_000).toISOString().slice(0, 10);
    const sum = await db
      .select({ clicks: sql<number>`coalesce(sum(${schema.gscTotals.clicks}), 0)`, impressions: sql<number>`coalesce(sum(${schema.gscTotals.impressions}), 0)` })
      .from(schema.gscTotals)
      .where(and(eq(schema.gscTotals.siteId, s.siteId), gte(schema.gscTotals.date, from)));
    recent.set(s.siteId, { clicks: Number(sum[0]?.clicks ?? 0), impressions: Number(sum[0]?.impressions ?? 0) });
  }

  return sites.map((s) => {
    const st = byId.get(s.id);
    return {
      id: s.id,
      name: s.name,
      url: s.url,
      niche: s.niche,
      voiceProfile: s.voiceProfile ?? null,
      gscProperty: s.gscProperty,
      gscConnectionId: s.gscConnectionId,
      sync: {
        status: s.syncStatus,
        error: s.syncError,
        lastSyncedAt: s.lastSyncedAt ? iso(s.lastSyncedAt) : null,
        daysStored: Number(st?.days ?? 0),
        oldestDate: st?.oldest ?? null,
        newestDate: st?.newest ?? null,
      },
      last28Days: recent.get(s.id) ?? null,
      health: s.health && s.healthCheckedAt ? { ...s.health, checkedAt: iso(s.healthCheckedAt) } : null,
      createdAt: iso(s.createdAt),
    };
  });
}

async function loadSite(db: Db, workspaceId: string, siteId: string): Promise<SiteRow> {
  const rows = await db
    .select()
    .from(schema.sites)
    .where(and(eq(schema.sites.id, siteId), eq(schema.sites.workspaceId, workspaceId)))
    .limit(1);
  if (!rows[0]) throw new HTTPException(404, { message: "Site not found" });
  return rows[0];
}

siteRoutes.get("/", async (c) => {
  const db = c.get("db");
  const rows = await db.select().from(schema.sites).where(eq(schema.sites.workspaceId, c.get("workspaceId"))).orderBy(asc(schema.sites.name));
  return c.json(await present(db, rows));
});

siteRoutes.post("/", async (c) => {
  requirePermission(c, "sites.manage");
  const input = await body(c, createSiteSchema);
  const db = c.get("db");
  const dup = await db
    .select({ id: schema.sites.id })
    .from(schema.sites)
    .where(and(eq(schema.sites.workspaceId, c.get("workspaceId")), eq(schema.sites.url, input.url)))
    .limit(1);
  if (dup[0]) throw new HTTPException(409, { message: "This workspace already has a site with that address" });
  const id = newId();
  await db.insert(schema.sites).values({
    id,
    workspaceId: c.get("workspaceId"),
    name: input.name,
    url: input.url,
    niche: input.niche || null,
    voiceProfile: input.voiceProfile ?? null,
    createdAt: Date.now(),
  });
  const [site] = await present(db, [await loadSite(db, c.get("workspaceId"), id)]);
  await audit(db, c.get("workspaceId"), c.get("user").id, "site.added", `Added the site ${input.name} (${input.url})`);
  // First health check in the background, so the Health tab has something to show.
  try {
    c.executionCtx.waitUntil(runHealthCheck(c.env, db, id, c.get("fetcher")).catch(() => undefined));
  } catch {
    /* no execution context (tests): skip */
  }
  return c.json(site, 201);
});

siteRoutes.get("/:siteId", async (c) => {
  const db = c.get("db");
  const [site] = await present(db, [await loadSite(db, c.get("workspaceId"), c.req.param("siteId"))]);
  return c.json(site);
});

siteRoutes.patch("/:siteId", async (c) => {
  requirePermission(c, "sites.manage");
  const input = await body(c, updateSiteSchema);
  const db = c.get("db");
  const site = await loadSite(db, c.get("workspaceId"), c.req.param("siteId"));
  await db
    .update(schema.sites)
    .set({
      ...(input.name !== undefined && { name: input.name }),
      ...(input.url !== undefined && { url: input.url }),
      ...(input.niche !== undefined && { niche: input.niche || null }),
      ...(input.voiceProfile !== undefined && { voiceProfile: input.voiceProfile }),
    })
    .where(eq(schema.sites.id, site.id));
  const [res] = await present(db, [await loadSite(db, c.get("workspaceId"), site.id)]);
  return c.json(res);
});

siteRoutes.delete("/:siteId", async (c) => {
  requirePermission(c, "sites.manage");
  const db = c.get("db");
  const site = await loadSite(db, c.get("workspaceId"), c.req.param("siteId"));
  const imgs = await db.select({ key: schema.images.key }).from(schema.images).where(eq(schema.images.siteId, site.id));
  await db.delete(schema.sites).where(eq(schema.sites.id, site.id));
  await deleteImageObjects(c.env, imgs.map((i) => i.key));
  await audit(db, c.get("workspaceId"), c.get("user").id, "site.deleted", `Deleted the site ${site.name} (${site.url})`);
  return c.json({ ok: true });
});

/** Links a Search Console property and starts the 16-month backfill. */
siteRoutes.put("/:siteId/gsc", async (c) => {
  requirePermission(c, "sites.manage");
  const input = await body(c, linkGscSchema);
  const db = c.get("db");
  const site = await loadSite(db, c.get("workspaceId"), c.req.param("siteId"));
  const conn = await getGoogleConnection(db, c.get("workspaceId"), input.connectionId);
  const props = await propertiesFor(c.env, db, conn, c.get("fetcher"));
  if (!props.some((p) => p.property === input.property)) {
    throw new HTTPException(400, { message: "That Google account can't read this Search Console property" });
  }
  const changed = site.gscProperty !== input.property;
  if (changed) {
    await db.delete(schema.gscRows).where(eq(schema.gscRows.siteId, site.id));
    await db.delete(schema.gscTotals).where(eq(schema.gscTotals.siteId, site.id));
  }
  await db
    .update(schema.sites)
    .set({ gscConnectionId: conn.id, gscProperty: input.property, syncStatus: changed ? "backfilling" : site.syncStatus === "error" ? "backfilling" : site.syncStatus, syncError: null })
    .where(eq(schema.sites.id, site.id));
  if (changed || site.syncStatus === "error") await enqueueDays(c.env.GSC_QUEUE, site.id, backfillDates());
  const [res] = await present(db, [await loadSite(db, c.get("workspaceId"), site.id)]);
  return c.json(res);
});

siteRoutes.delete("/:siteId/gsc", async (c) => {
  requirePermission(c, "sites.manage");
  const db = c.get("db");
  const site = await loadSite(db, c.get("workspaceId"), c.req.param("siteId"));
  await db.delete(schema.gscRows).where(eq(schema.gscRows.siteId, site.id));
  await db.delete(schema.gscTotals).where(eq(schema.gscTotals.siteId, site.id));
  await db
    .update(schema.sites)
    .set({ gscConnectionId: null, gscProperty: null, syncStatus: "idle", syncError: null, lastSyncedAt: null })
    .where(eq(schema.sites.id, site.id));
  return c.json({ ok: true });
});

// --- Performance ----------------------------------------------------------

const EMPTY = { clicks: 0, impressions: 0, ctr: 0, position: null };
const toKey = (r: { key: string; clicks: number; impressions: number; ctr: number; position: number | null }) => r;

siteRoutes.get("/:siteId/performance", async (c) => {
  const days = parseDays(c.req.query("days"));
  const db = c.get("db");
  const site = await loadSite(db, c.get("workspaceId"), c.req.param("siteId"));
  const end = await newestDate(db, [site.id]);
  if (!end) {
    const res: SitePerformance = { range: null, current: EMPTY, previous: EMPTY, series: [], topPages: [], topQueries: [] };
    return c.json(res);
  }
  const range = rangeEnding(end, days);
  const [current, previous, series, pages, queries] = await Promise.all([
    totalsFor(db, [site.id], range.start, range.end),
    totalsFor(db, [site.id], range.prevStart, range.prevEnd),
    totalsSeries(db, [site.id], range),
    topPages(db, site.id, range),
    topQueries(db, site.id, range),
  ]);
  const res: SitePerformance = { range, current, previous, series, topPages: pages.map(toKey), topQueries: queries.map(toKey) };
  return c.json(res);
});

siteRoutes.get("/:siteId/page", async (c) => {
  const days = parseDays(c.req.query("days"));
  const page = c.req.query("url");
  if (!page) throw new HTTPException(400, { message: "Say which page with ?url=" });
  const db = c.get("db");
  const site = await loadSite(db, c.get("workspaceId"), c.req.param("siteId"));
  const end = await newestDate(db, [site.id]);
  if (!end) {
    const res: PagePerformance = { page, range: null, current: EMPTY, previous: EMPTY, series: [], queries: [] };
    return c.json(res);
  }
  const range = rangeEnding(end, days);
  const [current, previous, series, queries] = await Promise.all([
    pageTotals(db, site.id, page, range.start, range.end),
    pageTotals(db, site.id, page, range.prevStart, range.prevEnd),
    pageSeries(db, site.id, page, range),
    queriesForPage(db, site.id, page, range),
  ]);
  const res: PagePerformance = { page, range, current, previous, series, queries: queries.map(toKey) };
  return c.json(res);
});

siteRoutes.get("/:siteId/cannibalization", async (c) => {
  const days = parseDays(c.req.query("days") ?? "90");
  const db = c.get("db");
  const site = await loadSite(db, c.get("workspaceId"), c.req.param("siteId"));
  const end = await newestDate(db, [site.id]);
  const range = end ? rangeEnding(end, days) : null;
  const res: CannibalizationResponse = { range, queries: range ? await cannibalization(db, site.id, range) : [] };
  return c.json(res);
});

// --- Health -------------------------------------------------------------------

/** Runs the health check now. At most once a minute per site. */
siteRoutes.post("/:siteId/health", async (c) => {
  requirePermission(c, "posts.write");
  const db = c.get("db");
  const site = await loadSite(db, c.get("workspaceId"), c.req.param("siteId"));
  if (site.healthCheckedAt && Date.now() - site.healthCheckedAt < 60_000) throw new HTTPException(429, { message: "The check just ran. Try again in a minute." });
  await runHealthCheck(c.env, db, site.id, c.get("fetcher"));
  const [res] = await present(db, [await loadSite(db, c.get("workspaceId"), site.id)]);
  return c.json(res);
});

// --- Trend Radar --------------------------------------------------------------

/** New and rising searches over the last 14 days, from Search Console. */
siteRoutes.get("/:siteId/trends", async (c) => {
  const db = c.get("db");
  const site = await loadSite(db, c.get("workspaceId"), c.req.param("siteId"));
  const end = await newestDate(db, [site.id]);
  if (!end) return c.json({ start: null, end: null, newQueries: [], rising: [] } satisfies TrendsResponse);
  const cur = rangeEnding(end, 14);
  const before = rangeEnding(cur.prevEnd, 14);
  const history = rangeEnding(cur.prevEnd, 90);
  const R = schema.gscRows;
  const agg = {
    query: R.query,
    clicks: sql<number>`sum(${R.clicks})`,
    impressions: sql<number>`sum(${R.impressions})`,
    position: sql<number>`sum(${R.position} * ${R.impressions}) * 1.0 / max(sum(${R.impressions}), 1)`,
  };
  const now = await db.select(agg).from(R).where(and(eq(R.siteId, site.id), between(R.date, cur.start, cur.end))).groupBy(R.query).having(sql`sum(${R.impressions}) >= 3`);
  const prev = await db
    .select({ query: R.query, impressions: sql<number>`sum(${R.impressions})` })
    .from(R)
    .where(and(eq(R.siteId, site.id), between(R.date, before.start, before.end)))
    .groupBy(R.query);
  const seen = await db
    .selectDistinct({ query: R.query })
    .from(R)
    .where(and(eq(R.siteId, site.id), between(R.date, history.start, history.end)));
  const prevMap = new Map(prev.map((p) => [p.query, Number(p.impressions)]));
  const seenSet = new Set(seen.map((s) => s.query));
  const row = (x: (typeof now)[number]): TrendRow => ({
    query: x.query,
    clicks: Number(x.clicks),
    impressions: Number(x.impressions),
    previousImpressions: prevMap.get(x.query) ?? 0,
    position: Math.round(Number(x.position) * 10) / 10,
    page: null,
  });
  const newQueries = now.filter((x) => !seenSet.has(x.query)).map(row).sort((a, b) => b.impressions - a.impressions).slice(0, 25);
  const rising = now
    .map(row)
    .filter((x) => seenSet.has(x.query) && x.previousImpressions >= 5 && x.impressions >= 20 && x.impressions >= x.previousImpressions * 1.5)
    .sort((a, b) => b.impressions - b.previousImpressions - (a.impressions - a.previousImpressions))
    .slice(0, 25);
  const wanted = [...newQueries, ...rising].map((x) => x.query);
  if (wanted.length) {
    const pages = await db
      .select({ query: R.query, page: R.page, n: sql<number>`sum(${R.impressions})` })
      .from(R)
      .where(and(eq(R.siteId, site.id), between(R.date, cur.start, cur.end), inArray(R.query, wanted)))
      .groupBy(R.query, R.page);
    const top = new Map<string, { page: string; n: number }>();
    for (const p of pages) if (!top.has(p.query) || Number(p.n) > top.get(p.query)!.n) top.set(p.query, { page: p.page, n: Number(p.n) });
    for (const x of [...newQueries, ...rising]) x.page = top.get(x.query)?.page ?? null;
  }
  const res: TrendsResponse = { start: cur.start, end: cur.end, newQueries, rising };
  return c.json(res);
});

// --- Article ideas ----------------------------------------------------------

/**
 * Searches the site already appears for over the last 28 days, but outside the top results (average
 * position 8 to 30): the quickest wins for a new or improved article.
 */
siteRoutes.get("/:siteId/ideas", async (c) => {
  const db = c.get("db");
  const site = await loadSite(db, c.get("workspaceId"), c.req.param("siteId"));
  const end = await newestDate(db, [site.id]);
  if (!end) return c.json([] satisfies IdeaResponse[]);
  const r = rangeEnding(end, 28);
  const R = schema.gscRows;
  const where = and(eq(R.siteId, site.id), between(R.date, r.start, r.end));
  const rows = await db
    .select({
      query: R.query,
      impressions: sql<number>`sum(${R.impressions})`,
      clicks: sql<number>`sum(${R.clicks})`,
      position: sql<number>`sum(${R.position} * ${R.impressions}) * 1.0 / sum(${R.impressions})`,
    })
    .from(R)
    .where(where)
    .groupBy(R.query)
    .having(sql`sum(${R.impressions}) >= 10 and sum(${R.position} * ${R.impressions}) * 1.0 / sum(${R.impressions}) between 8 and 30`)
    .orderBy(desc(sql`sum(${R.impressions})`))
    .limit(60);
  // Searches for the site's own name are brand traffic, not article topics.
  const squash = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const brands = [new URL(site.url).hostname.replace(/^www\./, "").split(".")[0] ?? "", squash(site.name)].filter((b) => b.length >= 4);
  const topical = rows.filter((x) => !brands.some((b) => squash(x.query).includes(b))).slice(0, 20);
  rows.length = 0;
  rows.push(...topical);
  if (rows.length === 0) return c.json([] satisfies IdeaResponse[]);
  const pages = await db
    .select({ query: R.query, page: R.page, impressions: sql<number>`sum(${R.impressions})` })
    .from(R)
    .where(and(where, inArray(R.query, rows.map((x) => x.query))))
    .groupBy(R.query, R.page);
  const top = new Map<string, { page: string; n: number }>();
  for (const p of pages) {
    const cur = top.get(p.query);
    if (!cur || Number(p.impressions) > cur.n) top.set(p.query, { page: p.page, n: Number(p.impressions) });
  }
  const res: IdeaResponse[] = rows.map((x) => ({
    query: x.query,
    impressions: Number(x.impressions),
    clicks: Number(x.clicks),
    position: Number(x.position),
    page: top.get(x.query)?.page ?? "",
  }));
  return c.json(res);
});

siteRoutes.route("/:siteId/posts", postRoutes);
siteRoutes.route("/:siteId/publishing", publishingRoutes);
