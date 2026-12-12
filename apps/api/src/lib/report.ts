import { and, asc, between, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { schema } from "@famesurge/db";
import type { Metrics, ReportResponse, WorkspaceBrand } from "@famesurge/shared";
import type { Bindings, Db } from "../env";
import { mediaUrl } from "./images";
import { datesIn, newestDate, topPages, topQueries, totalsFor, totalsSeries } from "./performance";

type Site = typeof schema.sites.$inferSelect;
type Workspace = typeof schema.workspaces.$inferSelect;

export const brandOf = (env: Bindings, w: Pick<Workspace, "brandName" | "brandColor" | "brandLogoKey">): WorkspaceBrand => ({
  name: w.brandName,
  color: w.brandColor,
  logoUrl: w.brandLogoKey ? mediaUrl(env, w.brandLogoKey) : null,
});

/** "2026-11" → the month's first and last day, and the month before it. */
export function monthRange(month: string) {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
  return {
    start: iso(Date.UTC(y, m - 1, 1)),
    end: iso(Date.UTC(y, m, 0)),
    prevStart: iso(Date.UTC(y, m - 2, 1)),
    prevEnd: iso(Date.UTC(y, m - 1, 0)),
    startMs: Date.UTC(y, m - 1, 1),
    endMs: Date.UTC(y, m, 1) - 1,
  };
}

export const isMonth = (s: string | undefined): s is string => !!s && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);
export const lastMonth = (now = Date.now()) => new Date(Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth() - 1, 1)).toISOString().slice(0, 7);

const avg = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : null);

/** Everything a monthly client report shows, for one site and one calendar month. */
export async function buildReport(env: Bindings, db: Db, site: Site, workspace: Workspace, month: string): Promise<ReportResponse> {
  const r = monthRange(month);
  // A month still in progress stops at the newest Search Console day and is compared with the same days of the month before.
  const newest = await newestDate(db, [site.id]);
  if (newest && newest >= r.start && newest < r.end) {
    r.end = newest;
    const n = datesIn({ start: r.start, end: r.end }).length;
    const capped = new Date(Date.parse(`${r.prevStart}T00:00:00Z`) + (n - 1) * 86_400_000).toISOString().slice(0, 10);
    if (capped < r.prevEnd) r.prevEnd = capped;
  }
  const days = datesIn(r).length;
  const range = { days, start: r.start, end: r.end, prevStart: r.prevStart, prevEnd: r.prevEnd };
  const rows = (xs: Array<{ key: string } & Metrics>) => xs.map((x) => ({ key: x.key, clicks: x.clicks, impressions: x.impressions, position: x.position === null ? null : Math.round(x.position * 10) / 10 }));

  const published = await db
    .select({ title: schema.posts.title, liveUrl: schema.posts.liveUrl, publishedAt: schema.posts.publishedAt })
    .from(schema.posts)
    .where(and(eq(schema.posts.siteId, site.id), eq(schema.posts.status, "published"), between(schema.posts.publishedAt, r.startMs, r.endMs)))
    .orderBy(asc(schema.posts.publishedAt));

  // Rankings: first and last check inside the month for each tracked search.
  const kws = await db.select().from(schema.trackedKeywords).where(eq(schema.trackedKeywords.siteId, site.id));
  const checks = kws.length
    ? await db
        .select()
        .from(schema.rankChecks)
        .where(and(inArray(schema.rankChecks.keywordId, kws.map((k) => k.id)), gte(schema.rankChecks.date, r.start), lte(schema.rankChecks.date, r.end)))
        .orderBy(asc(schema.rankChecks.date))
    : [];
  const per = kws
    .map((k) => {
      const mine = checks.filter((x) => x.keywordId === k.id);
      return { keyword: k.keyword, from: mine[0]?.position ?? null, to: mine.at(-1)?.position ?? null, any: mine.length > 0, aio: mine.at(-1)?.aio ?? null };
    })
    .filter((x) => x.any);
  const movers = per
    .map((x) => ({ ...x, delta: (x.from ?? 101) - (x.to ?? 101) }))
    .filter((x) => x.delta !== 0)
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
    .slice(0, 8)
    .map(({ keyword, from, to }) => ({ keyword, from, to }));

  // AI answers checked during the month.
  const ai = await db
    .select({ cited: schema.aiChecks.cited, mentioned: schema.aiChecks.mentioned })
    .from(schema.aiChecks)
    .innerJoin(schema.aiPrompts, eq(schema.aiPrompts.id, schema.aiChecks.promptId))
    .where(and(eq(schema.aiPrompts.siteId, site.id), gte(schema.aiChecks.date, r.start), lte(schema.aiChecks.date, r.end), sql`${schema.aiChecks.error} is null`));

  const [gained] = await db
    .select({ n: sql<number>`count(*)` })
    .from(schema.linkPlacements)
    .where(and(eq(schema.linkPlacements.toSiteId, site.id), between(schema.linkPlacements.liveAt, r.startMs, r.endMs)));
  const [live] = await db
    .select({ n: sql<number>`count(*)` })
    .from(schema.linkPlacements)
    .where(and(eq(schema.linkPlacements.toSiteId, site.id), eq(schema.linkPlacements.status, "live")));

  const connected = !!site.gscProperty;
  return {
    month,
    period: { start: r.start, end: r.end, prevStart: r.prevStart, prevEnd: r.prevEnd },
    brand: brandOf(env, workspace),
    site: { id: site.id, name: site.name, url: site.url },
    search: {
      connected,
      now: await totalsFor(db, [site.id], r.start, r.end),
      before: await totalsFor(db, [site.id], r.prevStart, r.prevEnd),
      daily: (await totalsSeries(db, [site.id], range)).map((p) => ({ date: p.date, clicks: p.clicks, impressions: p.impressions })),
      pages: rows(await topPages(db, site.id, range, 10)),
      queries: rows(await topQueries(db, site.id, range, 10)),
    },
    published: published.map((p) => ({ title: p.title, url: p.liveUrl, publishedAt: new Date(p.publishedAt!).toISOString() })),
    rankings: {
      tracked: per.length,
      top3: per.filter((x) => x.to !== null && x.to <= 3).length,
      top10: per.filter((x) => x.to !== null && x.to <= 10).length,
      avgNow: avg(per.map((x) => x.to).filter((x): x is number => x !== null)),
      avgBefore: avg(per.map((x) => x.from).filter((x): x is number => x !== null)),
      movers,
    },
    ai: {
      answers: ai.length,
      cited: ai.filter((x) => x.cited).length,
      mentioned: ai.filter((x) => x.mentioned).length,
      overviewShown: per.filter((x) => x.aio?.shown).length,
      overviewCited: per.filter((x) => x.aio?.url).length,
    },
    links: { gained: Number(gained?.n ?? 0), live: Number(live?.n ?? 0) },
    generatedAt: new Date().toISOString(),
  };
}

export const latestMonths = (n: number, now = Date.now()) =>
  Array.from({ length: n }, (_, i) => new Date(Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth() - i, 1)).toISOString().slice(0, 7));

export { desc };
