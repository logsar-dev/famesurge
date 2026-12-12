import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { and, asc, between, desc, eq, gte, inArray, isNotNull, sql } from "drizzle-orm";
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
import { autopilotRoutes } from "./autopilot";
import { rankingRoutes } from "./rankings";
import { aiRoutes } from "./ai";
import { linkRoutes } from "./links";
import { reportRoutes } from "./reports";
import { titleSuggestionsSchema, type IdeaResponse, type TitleSuggestion, type TitleSuggestionsResponse, type TrendRow, type TrendsResponse } from "@famesurge/shared";
import { findOpportunities, topQueriesForPage } from "../lib/opportunities";
import { generateText, LlmError } from "../lib/llm";
import { recordUsage, releaseGeneration, reserveGeneration } from "../lib/usage";
import { get as fetchPage } from "../lib/health";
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

// --- Opportunities ------------------------------------------------------------

siteRoutes.get("/:siteId/opportunities", async (c) => {
  const db = c.get("db");
  const site = await loadSite(db, c.get("workspaceId"), c.req.param("siteId"));
  return c.json(await findOpportunities(db, site));
});

const decode = (s: string) => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/\s+/g, " ").trim();

/** Three title and meta description ideas for a page that's on page one but rarely clicked. Uses one AI generation. */
siteRoutes.post("/:siteId/opportunities/titles", async (c) => {
  requirePermission(c, "posts.write");
  const db = c.get("db");
  const site = await loadSite(db, c.get("workspaceId"), c.req.param("siteId"));
  const { page } = await body(c, titleSuggestionsSchema);
  const host = (u: string) => new URL(u).hostname.replace(/^www\./, "");
  if (host(page) !== host(site.url)) throw new HTTPException(400, { message: "That page isn't on this site." });
  if (!c.env.LLM_API_KEY) throw new HTTPException(503, { message: "AI writing isn't set up yet: an admin needs to add LLM_API_KEY." });
  const queries = await topQueriesForPage(db, site.id, page);
  if (!queries.length) throw new HTTPException(404, { message: "No Search Console data for that page yet." });

  // The page's current title and description: from FameSurge if it's our article, else from the live page.
  const norm = (u: string) => u.replace(/^https?:\/\/(www\.)?/, "").replace(/\/+$/, "").toLowerCase();
  const own = (await db.select().from(schema.posts).where(and(eq(schema.posts.siteId, site.id), isNotNull(schema.posts.liveUrl)))).find((p) => norm(p.liveUrl!) === norm(page));
  let current: { title: string | null; metaDescription: string | null } = { title: own?.title ?? null, metaDescription: own?.metaDescription ?? null };
  if (!own) {
    const res = await fetchPage(c.get("fetcher"), page);
    const head = res.text.slice(0, 200_000);
    current = {
      title: /<title[^>]*>([\s\S]*?)<\/title>/i.exec(head)?.[1] ? decode(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(head)![1]!) : null,
      metaDescription: /<meta[^>]+name=["']description["'][^>]*content=["']([^"']*)["']/i.exec(head)?.[1] ? decode(/<meta[^>]+name=["']description["'][^>]*content=["']([^"']*)["']/i.exec(head)![1]!) : null,
    };
  }

  await reserveGeneration(db, c.get("workspaceId"));
  let text: string;
  try {
    const r = await generateText(
      {
        apiKey: c.env.LLM_API_KEY,
        model: c.env.LLM_MODEL,
        baseUrl: c.env.LLM_BASE_URL,
        maxTokens: 900,
        system: `You write search result titles and meta descriptions that earn clicks honestly. Site: ${site.name} (${site.url})${site.niche ? `, about ${site.niche}` : ""}. Never promise what the page may not deliver, never invent numbers, and avoid clickbait.`,
        prompt: `This page shows on Google's first page but few searchers click it.

Page: ${page}
Current title: ${current.title ?? "(unknown)"}
Current meta description: ${current.metaDescription ?? "(unknown)"}
Searches it shows for, most first: ${queries.map((q) => `"${q}"`).join(", ")}

Write 3 alternatives. Each title 30 to 60 characters and containing the main search or a close variant; each meta description 120 to 155 characters. Make them clearly different from each other (for example: a direct answer, a benefit, a specific angle).

Reply with JSON only, in this shape:
[{"title": "...", "metaDescription": "...", "why": "one short sentence on what this version does better"}]`,
      },
      c.get("fetcher"),
    );
    await recordUsage(db, c.get("workspaceId"), r.usage);
    text = r.text;
  } catch (err) {
    await releaseGeneration(db, c.get("workspaceId"));
    if (err instanceof LlmError) throw new HTTPException(err.status as 502 | 503, { message: err.message });
    throw err;
  }
  let suggestions: TitleSuggestion[] = [];
  try {
    const raw = JSON.parse(text.slice(text.indexOf("["), text.lastIndexOf("]") + 1)) as Array<Partial<TitleSuggestion>>;
    suggestions = raw
      .filter((s) => typeof s.title === "string" && typeof s.metaDescription === "string")
      .map((s) => ({ title: s.title!.trim(), metaDescription: s.metaDescription!.trim(), why: (s.why ?? "").trim() }))
      .slice(0, 3);
  } catch {
    /* handled below */
  }
  if (!suggestions.length) throw new HTTPException(502, { message: "The AI reply couldn't be read. Try again." });
  const res: TitleSuggestionsResponse = { current, queries, suggestions };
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
siteRoutes.route("/:siteId/autopilot", autopilotRoutes);
siteRoutes.route("/:siteId", rankingRoutes);
siteRoutes.route("/:siteId", aiRoutes);
siteRoutes.route("/:siteId", linkRoutes);
siteRoutes.route("/:siteId", reportRoutes);
