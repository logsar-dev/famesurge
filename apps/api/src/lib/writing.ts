import { and, between, desc, eq, inArray, sql } from "drizzle-orm";
import { schema } from "@famesurge/db";
import type { Db } from "../env";
import { newestDate, rangeEnding } from "./performance";
import type { LinkCandidate, SiteContext } from "./prompts";

export function siteContext(site: typeof schema.sites.$inferSelect): SiteContext {
  return { name: site.name, url: site.url, niche: site.niche, voice: site.voiceProfile ?? null };
}

/** The site's own pages that get the most search impressions, with the search each is best known for. */
export async function linkCandidates(db: Db, siteId: string, excludeSlug: string): Promise<LinkCandidate[]> {
  const end = await newestDate(db, [siteId]);
  if (!end) return [];
  const r = rangeEnding(end, 90);
  const R = schema.gscRows;
  const pages = await db
    .select({ page: R.page, impressions: sql<number>`sum(${R.impressions})` })
    .from(R)
    .where(and(eq(R.siteId, siteId), between(R.date, r.start, r.end)))
    .groupBy(R.page)
    .orderBy(desc(sql`sum(${R.impressions})`))
    .limit(25);
  if (pages.length === 0) return [];
  const tops = await db
    .select({ page: R.page, query: R.query, impressions: sql<number>`sum(${R.impressions})` })
    .from(R)
    .where(and(eq(R.siteId, siteId), between(R.date, r.start, r.end), inArray(R.page, pages.map((p) => p.page))))
    .groupBy(R.page, R.query);
  const best = new Map<string, { query: string; impressions: number }>();
  for (const t of tops) {
    const cur = best.get(t.page);
    if (!cur || Number(t.impressions) > cur.impressions) best.set(t.page, { query: t.query, impressions: Number(t.impressions) });
  }
  return pages
    .filter((p) => !excludeSlug || !p.page.replace(/\/$/, "").endsWith(`/${excludeSlug}`))
    .map((p) => ({ url: p.page, topic: best.get(p.page)?.query ?? "" }));
}

