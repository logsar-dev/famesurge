import { and, between, desc, eq, inArray, sql } from "drizzle-orm";
import { schema } from "@famesurge/db";
import type { Metrics, PerfRange, SeriesPoint } from "@famesurge/shared";
import type { Db } from "../env";

const DAY_MS = 86_400_000;
const toMs = (d: string) => Date.parse(`${d}T00:00:00Z`);
const toIso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function rangeEnding(end: string, days: number): PerfRange {
  const e = toMs(end);
  const start = toIso(e - (days - 1) * DAY_MS);
  return { days, start, end, prevStart: toIso(e - (2 * days - 1) * DAY_MS), prevEnd: toIso(e - days * DAY_MS) };
}

export function datesIn(r: { start: string; end: string }): string[] {
  const out: string[] = [];
  for (let t = toMs(r.start); t <= toMs(r.end); t += DAY_MS) out.push(toIso(t));
  return out;
}

const EMPTY: Metrics = { clicks: 0, impressions: 0, ctr: 0, position: null };

function metrics(clicks: unknown, impressions: unknown, posWeighted: unknown): Metrics {
  const c = Number(clicks ?? 0);
  const i = Number(impressions ?? 0);
  return { clicks: c, impressions: i, ctr: i > 0 ? c / i : 0, position: i > 0 ? Number(posWeighted ?? 0) / i : null };
}

// --- Site totals (gsc_totals: includes anonymized queries) ---------------

const T = schema.gscTotals;
const tSum = {
  clicks: sql<number>`sum(${T.clicks})`,
  impressions: sql<number>`sum(${T.impressions})`,
  pos: sql<number>`sum(${T.position} * ${T.impressions})`,
};

export async function newestDate(db: Db, siteIds: string[]): Promise<string | null> {
  if (siteIds.length === 0) return null;
  const r = await db.select({ d: sql<string | null>`max(${T.date})` }).from(T).where(inArray(T.siteId, siteIds));
  return r[0]?.d ?? null;
}

export async function totalsFor(db: Db, siteIds: string[], start: string, end: string): Promise<Metrics> {
  if (siteIds.length === 0) return EMPTY;
  const r = await db.select(tSum).from(T).where(and(inArray(T.siteId, siteIds), between(T.date, start, end)));
  return metrics(r[0]?.clicks, r[0]?.impressions, r[0]?.pos);
}

export async function totalsSeries(db: Db, siteIds: string[], range: PerfRange): Promise<SeriesPoint[]> {
  const rows = siteIds.length
    ? await db
        .select({ date: T.date, ...tSum })
        .from(T)
        .where(and(inArray(T.siteId, siteIds), between(T.date, range.start, range.end)))
        .groupBy(T.date)
    : [];
  const byDate = new Map(rows.map((r) => [r.date, r]));
  return datesIn(range).map((date) => {
    const r = byDate.get(date);
    return { date, ...metrics(r?.clicks, r?.impressions, r?.pos) };
  });
}

/** Clicks per day for each site, for sparklines. */
export async function clicksBySite(db: Db, siteIds: string[], range: PerfRange): Promise<Map<string, number[]>> {
  const out = new Map(siteIds.map((id) => [id, datesIn(range).map(() => 0)]));
  if (siteIds.length === 0) return out;
  const start = toMs(range.start);
  const rows = await db
    .select({ siteId: T.siteId, date: T.date, clicks: T.clicks })
    .from(T)
    .where(and(inArray(T.siteId, siteIds), between(T.date, range.start, range.end)));
  for (const r of rows) {
    const arr = out.get(r.siteId);
    const i = Math.round((toMs(r.date) - start) / DAY_MS);
    if (arr && i >= 0 && i < arr.length) arr[i] = r.clicks;
  }
  return out;
}

// --- Page + query rows (gsc_rows: anonymized queries excluded) ------------

const R = schema.gscRows;
const rSum = {
  clicks: sql<number>`sum(${R.clicks})`,
  impressions: sql<number>`sum(${R.impressions})`,
  pos: sql<number>`sum(${R.position} * ${R.impressions})`,
};
const inRange = (siteId: string, start: string, end: string) => and(eq(R.siteId, siteId), between(R.date, start, end));

export interface Ranked extends Metrics {
  key: string;
}

async function ranked(db: Db, by: typeof R.page | typeof R.query, where: ReturnType<typeof and>, limit: number): Promise<Ranked[]> {
  const rows = await db
    .select({ key: by, ...rSum })
    .from(R)
    .where(where)
    .groupBy(by)
    .orderBy(desc(sql`sum(${R.clicks})`), desc(sql`sum(${R.impressions})`))
    .limit(limit);
  return rows.map((r) => ({ key: r.key, ...metrics(r.clicks, r.impressions, r.pos) }));
}

export const topPages = (db: Db, siteId: string, r: PerfRange, limit = 50) => ranked(db, R.page, inRange(siteId, r.start, r.end), limit);
export const topQueries = (db: Db, siteId: string, r: PerfRange, limit = 50) => ranked(db, R.query, inRange(siteId, r.start, r.end), limit);
export const queriesForPage = (db: Db, siteId: string, page: string, r: PerfRange, limit = 100) =>
  ranked(db, R.query, and(inRange(siteId, r.start, r.end), eq(R.page, page)), limit);

export async function pageTotals(db: Db, siteId: string, page: string, start: string, end: string): Promise<Metrics> {
  const r = await db.select(rSum).from(R).where(and(inRange(siteId, start, end), eq(R.page, page)));
  return metrics(r[0]?.clicks, r[0]?.impressions, r[0]?.pos);
}

export async function pageSeries(db: Db, siteId: string, page: string, range: PerfRange): Promise<SeriesPoint[]> {
  const rows = await db
    .select({ date: R.date, ...rSum })
    .from(R)
    .where(and(inRange(siteId, range.start, range.end), eq(R.page, page)))
    .groupBy(R.date);
  const byDate = new Map(rows.map((r) => [r.date, r]));
  return datesIn(range).map((date) => {
    const r = byDate.get(date);
    return { date, ...metrics(r?.clicks, r?.impressions, r?.pos) };
  });
}

// --- Cannibalization -------------------------------------------------------

export interface CannibalPage extends Metrics {
  page: string;
  /** This page's share of the query's impressions, 0-1. */
  share: number;
}
export interface CannibalQuery extends Metrics {
  query: string;
  pages: CannibalPage[];
}

/**
 * Queries where two or more of the site's pages each earn a real share of impressions.
 * Thresholds: query >= minQueryImpr impressions; a page counts when it has >= 10% of them and >= 3 impressions.
 */
export async function cannibalization(db: Db, siteId: string, range: PerfRange, opts = { minQueryImpr: 10, minShare: 0.1, limit: 50 }) {
  const rows = await db
    .select({ query: R.query, page: R.page, ...rSum })
    .from(R)
    .where(inRange(siteId, range.start, range.end))
    .groupBy(R.query, R.page)
    .having(sql`sum(${R.impressions}) >= 3`);

  const byQuery = new Map<string, Array<{ page: string; clicks: number; impressions: number; pos: number }>>();
  for (const r of rows) {
    const list = byQuery.get(r.query) ?? [];
    list.push({ page: r.page, clicks: Number(r.clicks), impressions: Number(r.impressions), pos: Number(r.pos) });
    byQuery.set(r.query, list);
  }

  const out: CannibalQuery[] = [];
  for (const [query, list] of byQuery) {
    if (list.length < 2) continue;
    const impr = list.reduce((a, p) => a + p.impressions, 0);
    if (impr < opts.minQueryImpr) continue;
    const pages = list
      .map((p) => ({ page: p.page, share: p.impressions / impr, ...metrics(p.clicks, p.impressions, p.pos) }))
      .filter((p) => p.share >= opts.minShare)
      .sort((a, b) => b.impressions - a.impressions);
    if (pages.length < 2) continue;
    const clicks = list.reduce((a, p) => a + p.clicks, 0);
    const pos = list.reduce((a, p) => a + p.pos, 0);
    out.push({ query, pages, ...metrics(clicks, impr, pos) });
  }
  return out.sort((a, b) => b.impressions - a.impressions).slice(0, opts.limit);
}
