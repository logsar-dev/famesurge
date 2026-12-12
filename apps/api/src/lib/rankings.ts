/**
 * Rank tracking through DataForSEO's SERP API (standard queue: post tasks once a day, collect them when ready),
 * and competitor watching from sitemaps and page fetches (free, no third party).
 */
import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import { schema } from "@famesurge/db";
import { RANK_LOCATIONS } from "@famesurge/shared";
import type { AioResult } from "@famesurge/db";
import type { Bindings, Db } from "../env";
import { alert } from "./alerts";
import { newId, sha256Hex } from "./crypto";
import { get as fetchPublic, parseRobots } from "./health";
import { isPublicHttpsUrl } from "./outbound";

const DFS = "https://api.dataforseo.com/v3/serp/google/organic";
export const rankDepth = (env: Bindings) => Math.min(100, Math.max(10, Number(env.RANK_DEPTH) || 30));
export const rankingEnabled = (env: Bindings) => !!(env.DATAFORSEO_LOGIN && env.DATAFORSEO_PASSWORD);
const auth = (env: Bindings) => `Basic ${btoa(`${env.DATAFORSEO_LOGIN}:${env.DATAFORSEO_PASSWORD}`)}`;
const today = (now: number) => new Date(now).toISOString().slice(0, 10);
export const bareHost = (u: string) => {
  try {
    return new URL(u.includes("://") ? u : `https://${u}`).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
};

// ---------------------------------------------------------------- posting tasks (daily)

/** Posts one task per tracked keyword not yet checked today. Returns how many were posted. */
export async function postRankTasks(env: Bindings, db: Db, fetcher: typeof fetch = (...a) => fetch(...a), now = Date.now()): Promise<number> {
  if (!rankingEnabled(env)) return 0;
  const date = today(now);
  const kws = await db
    .select({ kw: schema.trackedKeywords })
    .from(schema.trackedKeywords)
    .leftJoin(schema.rankChecks, and(eq(schema.rankChecks.keywordId, schema.trackedKeywords.id), eq(schema.rankChecks.date, date)))
    .leftJoin(schema.rankTasks, and(eq(schema.rankTasks.keywordId, schema.trackedKeywords.id), eq(schema.rankTasks.date, date)))
    .where(and(sql`${schema.rankChecks.keywordId} is null`, sql`${schema.rankTasks.taskId} is null`))
    .limit(2000);
  let posted = 0;
  for (let i = 0; i < kws.length; i += 100) {
    const batch = kws.slice(i, i + 100).map((r) => r.kw);
    const res = await fetcher(`${DFS}/task_post`, {
      method: "POST",
      headers: { authorization: auth(env), "content-type": "application/json" },
      body: JSON.stringify(
        batch.map((k) => ({
          keyword: k.keyword,
          location_code: k.locationCode,
          language_code: k.languageCode,
          device: k.device,
          depth: rankDepth(env),
          tag: `${k.id}|${date}`,
          // Some AI Overviews load after the page; fetching those costs one more results page. Off unless AIO_ASYNC is "true".
          ...(env.AIO_ASYNC === "true" && { load_async_ai_overview: true }),
        })),
      ),
    }).catch(() => null);
    if (!res?.ok) {
      console.error("dataforseo task_post failed", res?.status);
      break;
    }
    const body = (await res.json()) as { tasks?: Array<{ id: string; status_code: number; status_message?: string; data?: { tag?: string } }> };
    for (const t of body.tasks ?? []) {
      const kwId = t.data?.tag?.split("|")[0];
      if (t.status_code !== 20100 || !kwId) {
        console.error("dataforseo task refused", t.status_code, t.status_message);
        continue;
      }
      await db.insert(schema.rankTasks).values({ taskId: t.id, keywordId: kwId, date, postedAt: now }).onConflictDoNothing();
      posted++;
    }
  }
  return posted;
}

// ---------------------------------------------------------------- collecting results (every 5 minutes)

interface SerpItem {
  type: string;
  rank_group?: number;
  rank_absolute?: number;
  domain?: string;
  url?: string;
  /** ai_overview items: the pages Google's AI cited. */
  references?: Array<{ domain?: string; url?: string }> | null;
}

/** Google's AI Overview in one results page: whether it showed, and which of our domains it cited. */
export function readAiOverview(items: SerpItem[], own: string, competitors: string[]): AioResult | null {
  const aio = items.find((i) => i.type === "ai_overview");
  if (!aio) return null;
  const refs = (aio.references ?? []).filter((r) => r.domain || r.url);
  const host = (r: { domain?: string; url?: string }) => bareHost(r.domain ?? r.url ?? "");
  const mine = refs.find((r) => host(r) === own);
  return { shown: true, url: mine ? (mine.url ?? `https://${own}/`) : null, competitors: competitors.filter((c) => refs.some((r) => host(r) === c)) };
}

/** Fetches finished tasks, stores positions, and emails about big drops. Returns how many were collected. */
export async function collectRankResults(env: Bindings, db: Db, fetcher: typeof fetch = (...a) => fetch(...a), now = Date.now()): Promise<number> {
  if (!rankingEnabled(env)) return 0;
  const pending = await db.select({ n: sql<number>`count(*)` }).from(schema.rankTasks);
  if (!Number(pending[0]?.n)) return 0;
  const ready = await fetcher(`${DFS}/tasks_ready`, { headers: { authorization: auth(env) } }).catch(() => null);
  if (!ready?.ok) return 0;
  const ids = (((await ready.json()) as { tasks?: Array<{ result?: Array<{ id: string }> | null }> }).tasks ?? []).flatMap((t) => t.result ?? []).map((r) => r.id);
  if (!ids.length) return 0;
  const ours = await db.select().from(schema.rankTasks).where(inArray(schema.rankTasks.taskId, ids.slice(0, 500)));
  const touchedSites = new Set<string>();
  let n = 0;
  for (const task of ours) {
    const res = await fetcher(`${DFS}/task_get/advanced/${task.taskId}`, { headers: { authorization: auth(env) } }).catch(() => null);
    if (!res?.ok) continue;
    const body = (await res.json()) as { tasks?: Array<{ status_code: number; result?: Array<{ items?: SerpItem[] | null }> | null }> };
    const t = body.tasks?.[0];
    if (!t || t.status_code !== 20000) {
      await db.delete(schema.rankTasks).where(eq(schema.rankTasks.taskId, task.taskId));
      continue;
    }
    const [kw] = await db
      .select({ kw: schema.trackedKeywords, siteUrl: schema.sites.url, siteId: schema.sites.id })
      .from(schema.trackedKeywords)
      .innerJoin(schema.sites, eq(schema.sites.id, schema.trackedKeywords.siteId))
      .where(eq(schema.trackedKeywords.id, task.keywordId))
      .limit(1);
    if (!kw) {
      await db.delete(schema.rankTasks).where(eq(schema.rankTasks.taskId, task.taskId));
      continue;
    }
    const comps = await db.select({ domain: schema.competitors.domain }).from(schema.competitors).where(eq(schema.competitors.siteId, kw.siteId));
    const all = t.result?.[0]?.items ?? [];
    const items = all.filter((i) => i.type === "organic" && i.domain);
    const own = bareHost(kw.siteUrl);
    const aio = readAiOverview(all, own, comps.map((c) => c.domain));
    const mine = items.find((i) => bareHost(i.domain!) === own);
    const competitorsAt: Record<string, number> = {};
    for (const c of comps) {
      const hit = items.find((i) => bareHost(i.domain!) === c.domain);
      if (hit?.rank_group) competitorsAt[c.domain] = hit.rank_group;
    }
    await db
      .insert(schema.rankChecks)
      .values({ keywordId: kw.kw.id, date: task.date, position: mine?.rank_group ?? null, url: mine?.url ?? null, competitors: competitorsAt, aio, checkedAt: now })
      .onConflictDoUpdate({ target: [schema.rankChecks.keywordId, schema.rankChecks.date], set: { position: mine?.rank_group ?? null, url: mine?.url ?? null, competitors: competitorsAt, aio, checkedAt: now } });
    await db.delete(schema.rankTasks).where(eq(schema.rankTasks.taskId, task.taskId));
    touchedSites.add(kw.siteId);
    n++;
  }
  // Tasks DataForSEO never finished within two days are dropped; tomorrow's run posts fresh ones.
  await db.delete(schema.rankTasks).where(lt(schema.rankTasks.postedAt, now - 2 * 86_400_000));
  for (const siteId of touchedSites) await rankDropAlert(env, db, siteId, today(now));
  return n;
}

/** A drop of 5+ places within the top 20, or falling out of the top 10, against the previous check. One email per site per day. */
export async function rankDropAlert(env: Bindings, db: Db, siteId: string, date: string) {
  const [site] = await db.select().from(schema.sites).where(eq(schema.sites.id, siteId)).limit(1);
  if (!site) return;
  const sent = await db
    .select({ id: schema.auditLog.id })
    .from(schema.auditLog)
    .where(and(eq(schema.auditLog.workspaceId, site.workspaceId), eq(schema.auditLog.action, "rank.drop_alert"), sql`${schema.auditLog.summary} like ${`%${siteId}%${date}%`}`))
    .limit(1);
  if (sent[0]) return;
  const kws = await db.select().from(schema.trackedKeywords).where(eq(schema.trackedKeywords.siteId, siteId));
  const drops: string[] = [];
  for (const k of kws) {
    const [now, before] = await db.select().from(schema.rankChecks).where(eq(schema.rankChecks.keywordId, k.id)).orderBy(desc(schema.rankChecks.date)).limit(2);
    if (!now || now.date !== date || !before?.position) continue;
    const was = before.position;
    const is = now.position;
    if ((is === null && was <= 10) || (is !== null && was <= 20 && is - was >= 5) || (is !== null && was <= 10 && is > 10)) {
      drops.push(`“${k.keyword}”: ${was} → ${is ?? "not in the top results"}`);
    }
  }
  if (!drops.length) return;
  await alert(env, db, site.workspaceId, {
    subject: `Rankings dropped on ${site.name}`,
    lines: [`${drops.length === 1 ? "One tracked search" : `${drops.length} tracked searches`} fell since the last check:`, ...drops.slice(0, 15), "Open Rankings to see which pages and competitors moved."],
    path: `/sites/${site.id}/rankings`,
  });
  await db.insert(schema.auditLog).values({ id: newId(), workspaceId: site.workspaceId, actorId: null, action: "rank.drop_alert", summary: `Rank drop alert for ${site.name} [${siteId} ${date}]`, createdAt: Date.now() });
}

export const locationName = (code: number) => RANK_LOCATIONS.find((l) => l.code === code)?.name ?? String(code);

// ---------------------------------------------------------------- competitors

const decode = (s: string) => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/\s+/g, " ").trim();

/** The URLs in a site's sitemap, following a sitemap index into up to 5 child sitemaps (posts first). */
export async function sitemapUrls(fetcher: typeof fetch, domain: string): Promise<{ urls: string[]; error: string | null }> {
  const origin = `https://${domain}`;
  const robots = await fetchPublic(fetcher, `${origin}/robots.txt`);
  const listed = robots.status === 200 ? parseRobots(robots.text).sitemaps.filter((u) => isPublicHttpsUrl(u)) : [];
  const start = listed[0] ?? `${origin}/sitemap.xml`;
  const first = await fetchPublic(fetcher, start);
  if (first.status !== 200) return { urls: [], error: `No sitemap at ${start} (${first.error ?? `HTTP ${first.status}`}).` };
  const locs = (xml: string) => [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => decode(m[1]!));
  if (/<sitemapindex[\s>]/i.test(first.text)) {
    const children = locs(first.text)
      .filter((u) => isPublicHttpsUrl(u))
      .sort((a, b) => Number(/post|blog|article|news/i.test(b)) - Number(/post|blog|article|news/i.test(a)))
      .slice(0, 5);
    const urls: string[] = [];
    for (const child of children) {
      const r = await fetchPublic(fetcher, child);
      if (r.status === 200) urls.push(...locs(r.text));
    }
    return { urls: [...new Set(urls)].slice(0, 5000), error: null };
  }
  return { urls: [...new Set(locs(first.text))].slice(0, 5000), error: null };
}

/** Title, H1, word count and a hash of the readable text, to spot changes. */
export async function pageFacts(fetcher: typeof fetch, url: string) {
  const r = await fetchPublic(fetcher, url);
  if (r.status !== 200) return null;
  const html = r.text;
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1];
  const main = /<(article|main)\b[\s\S]*?<\/\1>/i.exec(html)?.[0] ?? html;
  const text = decode(main.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<nav[\s\S]*?<\/nav>|<footer[\s\S]*?<\/footer>/gi, " ").replace(/<[^>]+>/g, " "));
  return { title: title ? decode(title.replace(/<[^>]+>/g, "")) : null, h1: h1 ? decode(h1.replace(/<[^>]+>/g, "")) : null, wordCount: text.split(/\s+/).filter(Boolean).length, hash: await sha256Hex(text) };
}

/** Daily: new posts from the sitemap, and changes on watched pages. */
export async function checkCompetitor(db: Db, competitorId: string, fetcher: typeof fetch = (...a) => fetch(...a), now = Date.now()) {
  const [c] = await db.select().from(schema.competitors).where(eq(schema.competitors.id, competitorId)).limit(1);
  if (!c) return;
  const { urls, error } = await sitemapUrls(fetcher, c.domain);
  const firstScan = !c.lastCheckedAt;
  if (urls.length) {
    const known = new Set((await db.select({ url: schema.competitorPages.url }).from(schema.competitorPages).where(eq(schema.competitorPages.competitorId, c.id))).map((p) => p.url));
    const fresh = urls.filter((u) => !known.has(u));
    for (const url of fresh.slice(0, 1000)) {
      await db.insert(schema.competitorPages).values({ id: newId(), competitorId: c.id, url, isNew: !firstScan, firstSeenAt: now }).onConflictDoNothing();
    }
    // Titles for new posts, so the list reads well (a few per day).
    if (!firstScan) {
      for (const url of fresh.slice(0, 10)) {
        const f = await pageFacts(fetcher, url);
        if (f) await db.update(schema.competitorPages).set({ title: f.title ?? f.h1, wordCount: f.wordCount }).where(and(eq(schema.competitorPages.competitorId, c.id), eq(schema.competitorPages.url, url)));
      }
    }
  }
  const watched = await db.select().from(schema.competitorPages).where(and(eq(schema.competitorPages.competitorId, c.id), eq(schema.competitorPages.watched, true))).limit(25);
  for (const p of watched) {
    const f = await pageFacts(fetcher, p.url);
    if (!f) continue;
    const changes: string[] = [];
    if (p.contentHash && p.title !== f.title) changes.push("title changed");
    if (p.contentHash && p.h1 !== f.h1) changes.push("main heading changed");
    if (p.contentHash && p.contentHash !== f.hash) {
      const diff = (f.wordCount ?? 0) - (p.wordCount ?? 0);
      changes.push(diff ? `${diff > 0 ? "+" : "−"}${Math.abs(diff)} words` : "text edited");
    }
    await db
      .update(schema.competitorPages)
      .set({ title: f.title, h1: f.h1, wordCount: f.wordCount, contentHash: f.hash, ...(changes.length && { lastChange: changes.join("; ").replace(/^./, (x) => x.toUpperCase()), lastChangedAt: now }) })
      .where(eq(schema.competitorPages.id, p.id));
  }
  await db.update(schema.competitors).set({ lastCheckedAt: now, lastError: urls.length ? null : error }).where(eq(schema.competitors.id, c.id));
}
