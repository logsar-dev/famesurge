import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { and, asc, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { schema } from "@famesurge/db";
import { MAX_COMPETITORS, MAX_TRACKED_KEYWORDS, addCompetitorSchema, addKeywordsSchema, type CompetitorPage, type CompetitorResponse, type RankRow, type RankingsResponse } from "@famesurge/shared";
import type { AppEnv } from "../env";
import { audit } from "../lib/audit";
import { newId } from "../lib/crypto";
import { body, iso, requirePermission } from "../lib/http";
import { bareHost, checkCompetitor, locationName, rankDepth, rankingEnabled } from "../lib/rankings";

/** Mounted at /workspaces/:workspaceId/sites/:siteId. */
export const rankingRoutes = new Hono<AppEnv>();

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

// --- Rankings ---------------------------------------------------------------

rankingRoutes.get("/rankings", async (c) => {
  const s = await site(c);
  const db = c.get("db");
  const kws = await db.select().from(schema.trackedKeywords).where(eq(schema.trackedKeywords.siteId, s.id)).orderBy(asc(schema.trackedKeywords.keyword));
  const comps = await db.select({ domain: schema.competitors.domain }).from(schema.competitors).where(eq(schema.competitors.siteId, s.id)).orderBy(asc(schema.competitors.domain));
  const since = new Date(Date.now() - 31 * 86_400_000).toISOString().slice(0, 10);
  const checks = kws.length
    ? await db.select().from(schema.rankChecks).where(and(inArray(schema.rankChecks.keywordId, kws.map((k) => k.id)), gte(schema.rankChecks.date, since))).orderBy(asc(schema.rankChecks.date))
    : [];
  const rows: RankRow[] = kws.map((k) => {
    const mine = checks.filter((x) => x.keywordId === k.id);
    const last = mine.at(-1);
    const weekAgo = last ? mine.filter((x) => x.date <= new Date(Date.parse(last.date) - 7 * 86_400_000).toISOString().slice(0, 10)).at(-1) : undefined;
    return {
      id: k.id,
      keyword: k.keyword,
      location: locationName(k.locationCode),
      device: k.device,
      position: last?.position ?? null,
      previous: weekAgo?.position ?? null,
      url: last?.url ?? null,
      competitors: last?.competitors ?? {},
      history: mine.map((x) => ({ date: x.date, position: x.position })),
      aiOverview: last?.aio?.shown ? { cited: !!last.aio.url, url: last.aio.url, competitors: last.aio.competitors } : null,
      checkedAt: last ? iso(last.checkedAt) : null,
    };
  });
  const res: RankingsResponse = { enabled: rankingEnabled(c.env), depth: rankDepth(c.env), competitors: comps.map((x) => x.domain), keywords: rows };
  return c.json(res);
});

rankingRoutes.post("/rankings/keywords", async (c) => {
  requirePermission(c, "posts.write");
  const input = await body(c, addKeywordsSchema);
  const s = await site(c);
  const db = c.get("db");
  const [{ n } = { n: 0 }] = await db.select({ n: sql<number>`count(*)` }).from(schema.trackedKeywords).where(eq(schema.trackedKeywords.siteId, s.id));
  const unique = [...new Set(input.keywords.map((k) => k.toLowerCase().replace(/\s+/g, " ")))];
  if (Number(n) + unique.length > MAX_TRACKED_KEYWORDS) throw new HTTPException(400, { message: `A site can track up to ${MAX_TRACKED_KEYWORDS} searches; this would make ${Number(n) + unique.length}.` });
  for (const keyword of unique) {
    await db.insert(schema.trackedKeywords).values({ id: newId(), siteId: s.id, keyword, locationCode: input.locationCode, languageCode: "en", device: input.device, createdAt: Date.now() }).onConflictDoNothing();
  }
  await audit(db, c.get("workspaceId"), c.get("user").id, "rank.keywords_added", `Started tracking ${unique.length} search${unique.length > 1 ? "es" : ""} for ${s.name} in ${locationName(input.locationCode)}`);
  return c.json({ ok: true }, 201);
});

rankingRoutes.delete("/rankings/keywords/:keywordId", async (c) => {
  requirePermission(c, "posts.write");
  const s = await site(c);
  await c.get("db").delete(schema.trackedKeywords).where(and(eq(schema.trackedKeywords.id, c.req.param("keywordId")), eq(schema.trackedKeywords.siteId, s.id)));
  return c.json({ ok: true });
});

// --- Competitors ------------------------------------------------------------

const presentPage = (p: typeof schema.competitorPages.$inferSelect): CompetitorPage => ({
  id: p.id,
  url: p.url,
  title: p.title,
  isNew: p.isNew,
  watched: p.watched,
  wordCount: p.wordCount,
  lastChange: p.lastChange,
  lastChangedAt: p.lastChangedAt ? iso(p.lastChangedAt) : null,
  firstSeenAt: iso(p.firstSeenAt),
});

rankingRoutes.get("/competitors", async (c) => {
  const s = await site(c);
  const db = c.get("db");
  const comps = await db.select().from(schema.competitors).where(eq(schema.competitors.siteId, s.id)).orderBy(asc(schema.competitors.domain));
  const res: CompetitorResponse[] = [];
  for (const x of comps) {
    const [{ n } = { n: 0 }] = await db.select({ n: sql<number>`count(*)` }).from(schema.competitorPages).where(eq(schema.competitorPages.competitorId, x.id));
    const fresh = await db
      .select()
      .from(schema.competitorPages)
      .where(and(eq(schema.competitorPages.competitorId, x.id), eq(schema.competitorPages.isNew, true), gte(schema.competitorPages.firstSeenAt, Date.now() - 60 * 86_400_000)))
      .orderBy(desc(schema.competitorPages.firstSeenAt))
      .limit(30);
    const watched = await db.select().from(schema.competitorPages).where(and(eq(schema.competitorPages.competitorId, x.id), eq(schema.competitorPages.watched, true)));
    res.push({ id: x.id, domain: x.domain, lastCheckedAt: x.lastCheckedAt ? iso(x.lastCheckedAt) : null, lastError: x.lastError, pages: Number(n), newPages: fresh.map(presentPage), watched: watched.map(presentPage) });
  }
  return c.json(res);
});

rankingRoutes.post("/competitors", async (c) => {
  requirePermission(c, "sites.manage");
  const { domain: raw } = await body(c, addCompetitorSchema);
  const s = await site(c);
  const domain = bareHost(raw);
  if (!domain || !domain.includes(".") || /^\d+\.\d+\.\d+\.\d+$/.test(domain) || domain === "localhost") throw new HTTPException(400, { message: "Enter a website, e.g. competitor.com" });
  if (domain === bareHost(s.url)) throw new HTTPException(400, { message: "That's this site." });
  const db = c.get("db");
  const [{ n } = { n: 0 }] = await db.select({ n: sql<number>`count(*)` }).from(schema.competitors).where(eq(schema.competitors.siteId, s.id));
  if (Number(n) >= MAX_COMPETITORS) throw new HTTPException(400, { message: `A site can watch up to ${MAX_COMPETITORS} competitors.` });
  const id = newId();
  const added = await db.insert(schema.competitors).values({ id, siteId: s.id, domain, createdAt: Date.now() }).onConflictDoNothing().returning({ id: schema.competitors.id });
  if (!added[0]) throw new HTTPException(409, { message: `${domain} is already on the list.` });
  await audit(db, c.get("workspaceId"), c.get("user").id, "competitor.added", `Started watching ${domain} for ${s.name}`);
  // The first scan records what exists today; posts after it count as new.
  try {
    c.executionCtx.waitUntil(checkCompetitor(db, id, c.get("fetcher")).catch(() => undefined));
  } catch {
    /* no execution context (tests) */
  }
  return c.json({ id, domain }, 201);
});

rankingRoutes.delete("/competitors/:competitorId", async (c) => {
  requirePermission(c, "sites.manage");
  const s = await site(c);
  const gone = await c.get("db").delete(schema.competitors).where(and(eq(schema.competitors.id, c.req.param("competitorId")), eq(schema.competitors.siteId, s.id))).returning({ domain: schema.competitors.domain });
  if (gone[0]) await audit(c.get("db"), c.get("workspaceId"), c.get("user").id, "competitor.removed", `Stopped watching ${gone[0].domain}`);
  return c.json({ ok: true });
});

/** Watch a competitor page for changes: by URL (added if new) or by page ID. */
rankingRoutes.post("/competitors/:competitorId/watch", async (c) => {
  requirePermission(c, "posts.write");
  const s = await site(c);
  const db = c.get("db");
  const [comp] = await db.select().from(schema.competitors).where(and(eq(schema.competitors.id, c.req.param("competitorId")), eq(schema.competitors.siteId, s.id))).limit(1);
  if (!comp) throw new HTTPException(404, { message: "Competitor not found" });
  const { url, watched = true } = (await c.req.json().catch(() => ({}))) as { url?: string; watched?: boolean };
  if (typeof url !== "string" || bareHost(url) !== comp.domain || !/^https:\/\//.test(url)) throw new HTTPException(400, { message: `Enter a https:// page on ${comp.domain}.` });
  const count = await db.select({ n: sql<number>`count(*)` }).from(schema.competitorPages).where(and(eq(schema.competitorPages.competitorId, comp.id), eq(schema.competitorPages.watched, true)));
  if (watched && Number(count[0]?.n) >= 25) throw new HTTPException(400, { message: "You can watch up to 25 pages per competitor." });
  await db.insert(schema.competitorPages).values({ id: newId(), competitorId: comp.id, url, firstSeenAt: Date.now(), watched }).onConflictDoUpdate({ target: [schema.competitorPages.competitorId, schema.competitorPages.url], set: { watched } });
  return c.json({ ok: true });
});
