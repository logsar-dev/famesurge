/**
 * Link Exchange: members place links to each other's articles, one sentence at a time, with tagged links by default
 * (rel="sponsored"), a give-and-get balance, plan caps, and checks that stop swaps, loops and links between sites with
 * the same owner. Placed links are re-checked on the live page every week.
 */
import { and, eq, gte, inArray, lt, ne, notInArray, or, sql } from "drizzle-orm";
import { schema } from "@famesurge/db";
import { LINK_STARTING_CREDIT, type LinkPlacement, type LinkRel } from "@famesurge/shared";
import type { Bindings, Db } from "../env";
import { alert } from "./alerts";
import { get as fetchPublic } from "./health";
import { emitEvent, pingIndexNow } from "./publish";

type Placement = typeof schema.linkPlacements.$inferSelect;
type Post = typeof schema.posts.$inferSelect;
type Site = typeof schema.sites.$inferSelect;

const DAY = 86_400_000;
/** Statuses that count as a link between two sites (asked for or in place). */
export const ACTIVE = ["requested", "placed", "live", "missing"] as const;
const IN_PLACE = ["placed", "live", "missing"] as const;

export const monthStart = (now = Date.now()) => Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1);

// ---------------------------------------------------------------- topic matching

const STOP = new Set(
  "the and for with your you how what why when where which best top guide tips into from that this are can does about over under more most than then them they their there have has was were will would should could not but all any our out get got use using make makes made a an to of in on at by is it be or as vs versus 2024 2025 2026 2027".split(" "),
);
export const words = (s: string) =>
  [...new Set(s.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}\s-]/gu, " ").split(/[\s-]+/).map((w) => w.replace(/(ies)$/, "y").replace(/([^s])s$/, "$1")).filter((w) => w.length >= 3 && !STOP.has(w)))];

/** 0–1: the share of the smaller set's words that the other set has. */
export function fit(a: string[], b: string[]) {
  if (!a.length || !b.length) return 0;
  const B = new Set(b);
  return a.filter((w) => B.has(w)).length / Math.min(a.length, b.length);
}
export const postWords = (p: Pick<Post, "title" | "brief" | "categories" | "tags">) => words([p.title, p.brief?.keyword ?? "", ...p.categories, ...p.tags].join(" "));
export const topicWords = (topics: string[]) => words(topics.join(" "));

// ---------------------------------------------------------------- rules

/** Why site `from` may not link to site `to`, or null when it may. */
export async function whyNot(db: Db, from: Site, to: Site): Promise<string | null> {
  if (from.id === to.id) return "A site can't link to itself.";
  if (from.workspaceId === to.workspaceId) return "Both sites are in the same workspace. Link Exchange only connects sites with different owners.";
  const owners = async (ws: string) =>
    new Set((await db.select({ u: schema.memberships.userId }).from(schema.memberships).where(and(eq(schema.memberships.workspaceId, ws), eq(schema.memberships.role, "owner")))).map((r) => r.u));
  const [a, b] = [await owners(from.workspaceId), await owners(to.workspaceId)];
  if ([...a].some((u) => b.has(u))) return "The same person owns both sites. Link Exchange only connects sites with different owners.";
  const active = (x: string, y: string) =>
    db
      .select({ id: schema.linkPlacements.id })
      .from(schema.linkPlacements)
      .where(and(eq(schema.linkPlacements.fromSiteId, x), eq(schema.linkPlacements.toSiteId, y), inArray(schema.linkPlacements.status, [...ACTIVE])))
      .limit(1);
  if ((await active(from.id, to.id))[0]) return `${from.name} already links (or has been asked to link) to ${to.name}.`;
  if ((await active(to.id, from.id))[0]) return `${to.name} already links to ${from.name}, so this would be a link swap.`;
  // A → B where B → C → A already exists would close a three-site loop.
  const onward = (
    await db
      .select({ c: schema.linkPlacements.toSiteId })
      .from(schema.linkPlacements)
      .where(and(eq(schema.linkPlacements.fromSiteId, to.id), inArray(schema.linkPlacements.status, [...ACTIVE])))
  ).map((r) => r.c);
  const loop = onward.length
    ? await db
        .select({ id: schema.linkPlacements.id })
        .from(schema.linkPlacements)
        .where(and(inArray(schema.linkPlacements.fromSiteId, onward), eq(schema.linkPlacements.toSiteId, from.id), inArray(schema.linkPlacements.status, [...ACTIVE])))
        .limit(1)
    : [];
  if (loop[0]) return "This link would close a loop between three sites, which search engines treat as a link scheme.";
  return null;
}

/** Links given (in place) and received (asked for or in place), and the balance a site can spend. */
export async function balanceOf(db: Db, siteId: string) {
  const count = async (col: typeof schema.linkPlacements.fromSiteId | typeof schema.linkPlacements.toSiteId, statuses: readonly string[]) =>
    Number(
      (await db.select({ n: sql<number>`count(*)` }).from(schema.linkPlacements).where(and(eq(col, siteId), inArray(schema.linkPlacements.status, [...statuses] as Placement["status"][]))))[0]?.n ?? 0,
    );
  const given = await count(schema.linkPlacements.fromSiteId, IN_PLACE);
  const received = await count(schema.linkPlacements.toSiteId, ACTIVE);
  return { given, received, balance: LINK_STARTING_CREDIT + given - received };
}

/** Requests a site made this month (cancelled ones don't count) and links it placed for others this month. */
export async function monthCounts(db: Db, siteId: string, now = Date.now()) {
  const start = monthStart(now);
  const [r] = await db
    .select({ n: sql<number>`count(*)` })
    .from(schema.linkPlacements)
    .where(and(eq(schema.linkPlacements.toSiteId, siteId), ne(schema.linkPlacements.status, "cancelled"), gte(schema.linkPlacements.createdAt, start)));
  const [g] = await db
    .select({ n: sql<number>`count(*)` })
    .from(schema.linkPlacements)
    .where(and(eq(schema.linkPlacements.fromSiteId, siteId), inArray(schema.linkPlacements.status, [...IN_PLACE, "removed"]), gte(schema.linkPlacements.decidedAt, start)));
  return { requested: Number(r?.n ?? 0), placed: Number(g?.n ?? 0) };
}

// ---------------------------------------------------------------- the link in the article

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
export const relAttr = (rel: LinkRel) => (rel === "follow" ? "noopener" : `${rel} noopener`);

/** The paragraph FameSurge adds: the sentence, with the anchor text linked. */
export function linkParagraph(p: Pick<Placement, "id" | "sentence" | "anchor" | "toUrl" | "rel">) {
  const text = esc(p.sentence.trim());
  const anchor = esc(p.anchor);
  const i = text.toLowerCase().indexOf(anchor.toLowerCase());
  const linked = i >= 0 ? `${text.slice(0, i)}<a href="${esc(p.toUrl)}" rel="${relAttr(p.rel)}">${text.slice(i, i + anchor.length)}</a>${text.slice(i + anchor.length)}` : `${text} <a href="${esc(p.toUrl)}" rel="${relAttr(p.rel)}">${anchor}</a>`;
  return `<p data-fs-link="${p.id}">${linked}</p>`;
}

/** Adds the paragraph after paragraph `after` (0 = the first); at the end when the article has fewer. */
export function insertLink(html: string, p: Parameters<typeof linkParagraph>[0] & { afterParagraph: number }) {
  if (html.includes(`data-fs-link="${p.id}"`)) return html;
  const para = linkParagraph(p);
  let seen = -1;
  let at = -1;
  const re = /<\/p>/gi;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    seen++;
    if (seen === p.afterParagraph) {
      at = m.index + m[0].length;
      break;
    }
  }
  return at < 0 ? `${html}${para}` : `${html.slice(0, at)}${para}${html.slice(at)}`;
}

export const removeLink = (html: string, id: string) => html.replace(new RegExp(`<p data-fs-link="${id}">[\\s\\S]*?</p>`, "g"), "");

/** The article's paragraphs as plain text, numbered from 0, for the AI to choose where the sentence fits. */
export const paragraphsOf = (html: string) =>
  [...html.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)].map((m) => m[1]!.replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim()).filter(Boolean);

/** Changes the article's draft and its live version the same way, then sends the update to its destinations. */
export async function editLiveArticle(env: Bindings, db: Db, site: Site, post: Post, change: (html: string) => string, fetcher: typeof fetch) {
  const now = Date.now();
  const published = post.published ? { ...post.published, content: change(post.published.content), updatedAt: now } : null;
  await db.update(schema.posts).set({ content: change(post.content), published, updatedAt: now }).where(eq(schema.posts.id, post.id));
  const fresh = (await db.select().from(schema.posts).where(eq(schema.posts.id, post.id)))[0]!;
  if (fresh.status === "published" && fresh.published) {
    await emitEvent(env, db, site, fresh, "post.updated");
    if (fresh.liveUrl) await pingIndexNow(site, [fresh.liveUrl], fetcher).catch(() => false);
  }
  return fresh;
}

// ---------------------------------------------------------------- weekly checks

const norm = (u: string) => u.replace(/^https?:\/\/(www\.)?/i, "").replace(/#.*$/, "").replace(/\/+$/, "").toLowerCase();

/** Whether the live page has the link, with the expected rel. */
export function findLink(html: string, toUrl: string, rel: LinkRel): { ok: boolean; problem: string | null } {
  const anchors = [...html.matchAll(/<a\b[^>]*>/gi)].map((m) => m[0]);
  const hit = anchors.find((a) => {
    const href = /href\s*=\s*["']([^"']+)["']/i.exec(a)?.[1];
    return href && norm(href.replace(/&amp;/g, "&")) === norm(toUrl);
  });
  if (!hit) return { ok: false, problem: "The link isn't on the page." };
  const r = (/rel\s*=\s*["']([^"']*)["']/i.exec(hit)?.[1] ?? "").toLowerCase().split(/\s+/);
  if (rel !== "follow" && !r.includes(rel) && !r.includes("sponsored") && !r.includes("nofollow")) return { ok: false, problem: `The link is there but lost its rel="${rel}" tag.` };
  return { ok: true, problem: null };
}

export async function checkLink(env: Bindings, db: Db, linkId: string, fetcher: typeof fetch = (...a) => fetch(...a), now = Date.now()) {
  const [row] = await db
    .select({ l: schema.linkPlacements, post: schema.posts })
    .from(schema.linkPlacements)
    .leftJoin(schema.posts, eq(schema.posts.id, schema.linkPlacements.fromPostId))
    .where(eq(schema.linkPlacements.id, linkId))
    .limit(1);
  if (!row || !IN_PLACE.includes(row.l.status as (typeof IN_PLACE)[number])) return null;
  const l = row.l;
  let ok = false;
  let problem: string | null;
  if (!row.post?.liveUrl) problem = row.post ? "The article doesn't have a live address yet." : "The article was deleted.";
  else {
    const page = await fetchPublic(fetcher, row.post.liveUrl);
    if (page.status !== 200) problem = `The article didn't load (${page.error ?? `HTTP ${page.status}`}).`;
    else ({ ok, problem } = findLink(page.text, l.toUrl, l.rel));
  }
  const status = ok ? "live" : l.status === "placed" && now - (l.decidedAt ?? now) < 3 * DAY ? "placed" : "missing";
  await db
    .update(schema.linkPlacements)
    .set({ status, lastCheckedAt: now, checkError: ok ? null : problem, ...(ok && !l.liveAt && { liveAt: now }) })
    .where(eq(schema.linkPlacements.id, l.id));
  if (status === "missing" && l.status !== "missing") {
    const sites = await db.select().from(schema.sites).where(inArray(schema.sites.id, [l.fromSiteId, l.toSiteId]));
    const from = sites.find((s) => s.id === l.fromSiteId);
    const to = sites.find((s) => s.id === l.toSiteId);
    if (from && to) {
      for (const [s, path] of [
        [to, `/sites/${to.id}/links`],
        [from, `/sites/${from.id}/links`],
      ] as const) {
        await alert(env, db, s.workspaceId, {
          subject: `A Link Exchange link is missing on ${from.name}`,
          lines: [`The link to ${l.toUrl} (“${l.anchor}”) wasn't found on ${row.post?.liveUrl ?? "the article"}.`, problem ?? "", "The balance doesn't count it until it's back. Open Link Exchange to see it."],
          path,
        });
      }
    }
  }
  return status;
}

/** Daily: queue placed links that aren't confirmed yet, and every live or missing link once a week. */
export async function queueLinkChecks(env: Bindings, db: Db, now = Date.now()) {
  const due = await db
    .select({ id: schema.linkPlacements.id, siteId: schema.linkPlacements.fromSiteId })
    .from(schema.linkPlacements)
    .where(
      or(
        eq(schema.linkPlacements.status, "placed"),
        and(inArray(schema.linkPlacements.status, ["live", "missing"]), or(sql`${schema.linkPlacements.lastCheckedAt} is null`, lt(schema.linkPlacements.lastCheckedAt, now - 7 * DAY + 3_600_000))),
      ),
    )
    .limit(1000);
  for (let i = 0; i < due.length; i += 100) await env.GSC_QUEUE.sendBatch(due.slice(i, i + 100).map((d) => ({ body: { siteId: d.siteId, date: "", linkId: d.id } })));
  return due.length;
}

// ---------------------------------------------------------------- presenting

export async function present(db: Db, rows: Placement[]): Promise<LinkPlacement[]> {
  if (!rows.length) return [];
  const siteIds = [...new Set(rows.flatMap((r) => [r.fromSiteId, r.toSiteId]))];
  const postIds = rows.map((r) => r.fromPostId).filter((x): x is string => !!x);
  const sites = new Map((await db.select().from(schema.sites).where(inArray(schema.sites.id, siteIds))).map((s) => [s.id, s]));
  const posts = new Map(postIds.length ? (await db.select({ id: schema.posts.id, title: schema.posts.title, liveUrl: schema.posts.liveUrl }).from(schema.posts).where(inArray(schema.posts.id, postIds))).map((p) => [p.id, p]) : []);
  const iso = (n: number | null) => (n ? new Date(n).toISOString() : null);
  return rows.map((r) => {
    const f = sites.get(r.fromSiteId);
    const t = sites.get(r.toSiteId);
    const p = r.fromPostId ? posts.get(r.fromPostId) : undefined;
    return {
      id: r.id,
      status: r.status,
      from: { siteId: r.fromSiteId, siteName: f?.name ?? "Deleted site", siteUrl: f?.url ?? "", postId: r.fromPostId, postTitle: p?.title ?? "Deleted article", postUrl: p?.liveUrl ?? null },
      to: { siteId: r.toSiteId, siteName: t?.name ?? "Deleted site", siteUrl: t?.url ?? "", url: r.toUrl },
      anchor: r.anchor,
      sentence: r.sentence,
      rel: r.rel,
      createdAt: new Date(r.createdAt).toISOString(),
      liveAt: iso(r.liveAt),
      lastCheckedAt: iso(r.lastCheckedAt),
      checkError: r.checkError,
    };
  });
}

export const notFinished = notInArray(schema.linkPlacements.status, ["declined", "cancelled", "removed"]);
