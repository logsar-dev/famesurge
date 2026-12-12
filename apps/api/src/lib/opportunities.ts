import { and, between, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { schema } from "@famesurge/db";
import { expectedCtr, type OpportunitiesResponse, type Opportunity } from "@famesurge/shared";
import type { Db } from "../env";
import { newestDate, rangeEnding } from "./performance";

const norm = (u: string) => u.replace(/^https?:\/\/(www\.)?/, "").replace(/[?#].*$/, "").replace(/\/+$/, "").toLowerCase();

/** Search Console opportunities for one site, over the 28 days ending on the newest day with data. */
export async function findOpportunities(db: Db, site: { id: string; url: string; name: string }): Promise<OpportunitiesResponse> {
  const end = await newestDate(db, [site.id]);
  if (!end) return { start: null, end: null, striking: [], lowCtr: [], decay: [], missing: [] };
  const cur = rangeEnding(end, 28);
  const prev = rangeEnding(cur.prevEnd, 28);
  const R = schema.gscRows;
  const inCur = and(eq(R.siteId, site.id), between(R.date, cur.start, cur.end));
  const agg = {
    clicks: sql<number>`sum(${R.clicks})`,
    impressions: sql<number>`sum(${R.impressions})`,
    position: sql<number>`sum(${R.position} * ${R.impressions}) * 1.0 / max(sum(${R.impressions}), 1)`,
  };

  // FameSurge articles by their live URL, so an opportunity can open the article itself.
  const posts = await db
    .select({ id: schema.posts.id, liveUrl: schema.posts.liveUrl })
    .from(schema.posts)
    .where(and(eq(schema.posts.siteId, site.id), isNotNull(schema.posts.liveUrl)));
  const postByPage = new Map(posts.map((p) => [norm(p.liveUrl!), p.id]));
  const postFor = (page: string | null) => (page ? (postByPage.get(norm(page)) ?? null) : null);

  // Brand searches aren't article topics.
  const squash = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const brands = [new URL(site.url).hostname.replace(/^www\./, "").split(".")[0] ?? "", squash(site.name)].filter((b) => b.length >= 4);
  const isBrand = (q: string) => brands.some((b) => squash(q).includes(b));

  const op = (x: { query?: string | null; page?: string | null; clicks: number; impressions: number; position: number }): Opportunity => {
    const clicks = Number(x.clicks);
    const impressions = Number(x.impressions);
    return {
      query: x.query ?? null,
      page: x.page ?? null,
      clicks,
      impressions,
      ctr: impressions ? clicks / impressions : 0,
      position: Math.round(Number(x.position) * 10) / 10,
      postId: postFor(x.page ?? null),
    };
  };

  // Queries: striking distance and missing content.
  const queries = await db
    .select({ query: R.query, ...agg })
    .from(R)
    .where(inCur)
    .groupBy(R.query)
    .having(sql`sum(${R.impressions}) >= 20`)
    .orderBy(desc(sql`sum(${R.impressions})`))
    .limit(400);
  const topical = queries.filter((q) => !isBrand(q.query));
  const strikingQ = topical.filter((q) => Number(q.position) >= 8 && Number(q.position) <= 20).slice(0, 25);
  const missingQ = topical.filter((q) => Number(q.position) > 20 && Number(q.impressions) >= 30).slice(0, 25);
  const wanted = [...strikingQ, ...missingQ].map((q) => q.query);
  const topPage = new Map<string, string>();
  if (wanted.length) {
    const pages = await db
      .select({ query: R.query, page: R.page, n: sql<number>`sum(${R.impressions})` })
      .from(R)
      .where(and(inCur, inArray(R.query, wanted)))
      .groupBy(R.query, R.page);
    const best = new Map<string, number>();
    for (const p of pages) {
      if (Number(p.n) > (best.get(p.query) ?? -1)) {
        best.set(p.query, Number(p.n));
        topPage.set(p.query, p.page);
      }
    }
  }

  // Pages: low click rate and decay.
  const pagesNow = await db.select({ page: R.page, ...agg }).from(R).where(inCur).groupBy(R.page);
  const pagesBefore = await db
    .select({ page: R.page, clicks: sql<number>`sum(${R.clicks})` })
    .from(R)
    .where(and(eq(R.siteId, site.id), between(R.date, prev.start, prev.end)))
    .groupBy(R.page);
  const nowMap = new Map(pagesNow.map((p) => [p.page, p]));

  const lowCtr = pagesNow
    .map((p) => ({ ...op(p), expectedCtr: expectedCtr(Number(p.position)) }))
    .filter((p) => p.position <= 10 && p.impressions >= 100 && p.ctr < p.expectedCtr * 0.5)
    .sort((a, b) => b.impressions * (b.expectedCtr - b.ctr) - a.impressions * (a.expectedCtr - a.ctr))
    .slice(0, 20);

  const decay = pagesBefore
    .filter((b) => Number(b.clicks) >= 20)
    .map((b) => {
      const n = nowMap.get(b.page);
      return { ...op(n ?? { page: b.page, clicks: 0, impressions: 0, position: 0 }), page: b.page, postId: postFor(b.page), previousClicks: Number(b.clicks) };
    })
    .filter((p) => p.clicks <= p.previousClicks! * 0.7)
    .sort((a, b) => b.previousClicks! - b.clicks - (a.previousClicks! - a.clicks))
    .slice(0, 20);

  return {
    start: cur.start,
    end: cur.end,
    striking: strikingQ.map((q) => op({ ...q, page: topPage.get(q.query) ?? null })),
    lowCtr,
    decay,
    missing: missingQ.map((q) => op({ ...q, page: topPage.get(q.query) ?? null })),
  };
}

/** The searches a page gets most impressions for, for title suggestions. */
export async function topQueriesForPage(db: Db, siteId: string, page: string, limit = 8): Promise<string[]> {
  const end = await newestDate(db, [siteId]);
  if (!end) return [];
  const r = rangeEnding(end, 28);
  const R = schema.gscRows;
  const rows = await db
    .select({ query: R.query })
    .from(R)
    .where(and(eq(R.siteId, siteId), eq(R.page, page), between(R.date, r.start, r.end)))
    .groupBy(R.query)
    .orderBy(desc(sql`sum(${R.impressions})`))
    .limit(limit);
  return rows.map((x) => x.query);
}
