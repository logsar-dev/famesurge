import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { schema } from "@famesurge/db";
import type { AuditEntry, CalendarEntry, PostResponse, SiteResponse, TrendsResponse } from "@famesurge/shared";
import { setup } from "./helpers";
import { runScheduled } from "../src/lib/golive";
import { checkSite, isAllowed, parseRobots, runHealthCheck } from "../src/lib/health";
import { processDelivery } from "../src/lib/publish";

const json = (d: unknown) => JSON.stringify(d);

/** A small fake web: the customer's site and a webhook endpoint. */
function fakeWeb(site: Record<string, { status?: number; body?: string; location?: string }> = {}) {
  const hits: string[] = [];
  const webhook = { status: 200 };
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = String(input);
    hits.push(url);
    if (url.startsWith("https://hooks.example.com/")) return new Response("ok", { status: webhook.status });
    const page = site[url];
    if (!page) return new Response("not found", { status: 404 });
    return new Response(page.body ?? "", { status: page.status ?? 200, headers: page.location ? { location: page.location } : {} });
  }) as typeof fetch;
  return { fetcher, hits, webhook };
}

async function world(web = fakeWeb()) {
  const t = setup(web.fetcher);
  const owner = await t.signIn("owner@x.com");
  const ws = (await (await t.request("/workspaces", { method: "POST", cookie: owner.cookie, body: json({ name: "Acme" }) })).json()) as { id: string };
  const site = (await (await t.request(`/workspaces/${ws.id}/sites`, { method: "POST", cookie: owner.cookie, body: json({ name: "Green Thumb", url: "https://greenthumb.ng" }) })).json()) as SiteResponse;
  const siteBase = `/workspaces/${ws.id}/sites/${site.id}`;
  const newPost = async (title = "Repotting snake plants") => {
    const p = (await (await t.request(`${siteBase}/posts`, { method: "POST", cookie: owner.cookie, body: json({ brief: { keyword: "repot snake plant" } }) })).json()) as PostResponse;
    await t.request(`${siteBase}/posts/${p.id}`, { method: "PATCH", cookie: owner.cookie, body: json({ title, content: "<p>Body.</p>" }) });
    return p;
  };
  return { ...t, web, owner, ws, site, siteBase, newPost };
}

const inMinutes = (m: number) => new Date(Date.now() + m * 60_000).toISOString();

describe("scheduling", () => {
  it("schedules, shows on the calendar, and publishes when due", async () => {
    const t = await world();
    await t.request(`${t.siteBase}/publishing/destinations`, { method: "POST", cookie: t.owner.cookie, body: json({ kind: "webhook", url: "https://hooks.example.com/in" }) });
    const p = await t.newPost();
    const at = inMinutes(90);
    const res = await t.request(`${t.siteBase}/posts/${p.id}/schedule`, { method: "POST", cookie: t.owner.cookie, body: json({ at }) });
    expect(res.status).toBe(200);
    const scheduled = (await res.json()) as PostResponse;
    expect(scheduled).toMatchObject({ status: "scheduled", scheduledAt: at, scheduleError: null });

    // Edits are still allowed; the status can't be changed under the schedule.
    expect((await t.request(`${t.siteBase}/posts/${p.id}`, { method: "PATCH", cookie: t.owner.cookie, body: json({ content: "<p>Final words.</p>" }) })).status).toBe(200);
    expect((await t.request(`${t.siteBase}/posts/${p.id}`, { method: "PATCH", cookie: t.owner.cookie, body: json({ status: "draft" }) })).status).toBe(409);

    const day = at.slice(0, 10);
    const cal = (await (await t.request(`/workspaces/${t.ws.id}/calendar?from=${day}&to=${day}`, { cookie: t.owner.cookie })).json()) as CalendarEntry[];
    expect(cal).toEqual([{ id: p.id, siteId: t.site.id, siteName: "Green Thumb", title: "Repotting snake plants", status: "scheduled", at }]);

    // Not due yet.
    expect(await runScheduled(t.env, t.db, t.web.fetcher)).toEqual({ published: 0, failed: 0 });
    // Due: goes live with the text it has now, and webhooks are queued.
    expect(await runScheduled(t.env, t.db, t.web.fetcher, Date.now() + 91 * 60_000)).toEqual({ published: 1, failed: 0 });
    const live = (await (await t.request(`${t.siteBase}/posts/${p.id}`, { cookie: t.owner.cookie })).json()) as PostResponse;
    expect(live).toMatchObject({ status: "published", scheduledAt: null });
    const [row] = await t.db.select().from(schema.posts).where(eq(schema.posts.id, p.id));
    expect(row!.published!.content).toBe("<p>Final words.</p>");
    expect(t.deliveries).toHaveLength(1);
    // A second run doesn't publish it again.
    expect(await runScheduled(t.env, t.db, t.web.fetcher, Date.now() + 100 * 60_000)).toEqual({ published: 0, failed: 0 });

    const log = (await (await t.request(`/workspaces/${t.ws.id}/audit`, { cookie: t.owner.cookie })).json()) as AuditEntry[];
    expect(log.slice(0, 2).map((e) => e.action)).toEqual(["post.published", "post.scheduled"]);
    expect(log[0]!.actor).toBe("owner");
  });

  it("refuses past times, unfinished articles and writers, and can be cancelled", async () => {
    const t = await world();
    const p = await t.newPost();
    expect((await t.request(`${t.siteBase}/posts/${p.id}/schedule`, { method: "POST", cookie: t.owner.cookie, body: json({ at: inMinutes(-5) }) })).status).toBe(400);
    expect((await t.request(`${t.siteBase}/posts/${p.id}/schedule`, { method: "POST", cookie: t.owner.cookie, body: json({ at: "tomorrow" }) })).status).toBe(400);
    const empty = (await (await t.request(`${t.siteBase}/posts`, { method: "POST", cookie: t.owner.cookie, body: json({ brief: { keyword: "empty one" } }) })).json()) as PostResponse;
    expect((await t.request(`${t.siteBase}/posts/${empty.id}/schedule`, { method: "POST", cookie: t.owner.cookie, body: json({ at: inMinutes(60) }) })).status).toBe(400);

    const writer = await t.signIn("w@x.com");
    await t.db.insert(schema.memberships).values({ workspaceId: t.ws.id, userId: writer.id, role: "writer", createdAt: Date.now() });
    expect((await t.request(`${t.siteBase}/posts/${p.id}/schedule`, { method: "POST", cookie: writer.cookie, body: json({ at: inMinutes(60) }) })).status).toBe(403);

    await t.request(`${t.siteBase}/posts/${p.id}/schedule`, { method: "POST", cookie: t.owner.cookie, body: json({ at: inMinutes(60) }) });
    const back = (await (await t.request(`${t.siteBase}/posts/${p.id}/schedule`, { method: "DELETE", cookie: t.owner.cookie })).json()) as PostResponse;
    expect(back).toMatchObject({ status: "ready", scheduledAt: null });
  });

  it("puts an article back in Ready and emails the team when a scheduled publish can't happen", async () => {
    const t = await world();
    const p = await t.newPost();
    await t.request(`${t.siteBase}/posts/${p.id}/schedule`, { method: "POST", cookie: t.owner.cookie, body: json({ at: inMinutes(10) }) });
    // Someone empties the article after scheduling it.
    await t.db.update(schema.posts).set({ content: "" }).where(eq(schema.posts.id, p.id));
    expect(await runScheduled(t.env, t.db, t.web.fetcher, Date.now() + 11 * 60_000)).toEqual({ published: 0, failed: 1 });
    const back = (await (await t.request(`${t.siteBase}/posts/${p.id}`, { cookie: t.owner.cookie })).json()) as PostResponse;
    expect(back).toMatchObject({ status: "ready", scheduleError: "The article is empty." });
    const mail = t.mail.find((m) => m.subject.startsWith("Scheduled article didn't publish"));
    expect(mail?.to).toBe("owner@x.com");
    expect(mail?.text).toContain(`/sites/${t.site.id}/posts/${p.id}`);
  });
});

describe("alerts", () => {
  it("emails owners and editors when a webhook keeps failing, unless they turned alerts off", async () => {
    const web = fakeWeb();
    web.webhook.status = 500;
    const t = await world(web);
    const editor = await t.signIn("ed@x.com");
    const quiet = await t.signIn("quiet@x.com");
    const viewer = await t.signIn("view@x.com");
    for (const [u, role] of [[editor, "editor"], [quiet, "editor"], [viewer, "viewer"]] as const) {
      await t.db.insert(schema.memberships).values({ workspaceId: t.ws.id, userId: u.id, role, createdAt: Date.now() });
    }
    await t.request("/me", { method: "PATCH", cookie: quiet.cookie, body: json({ emailAlerts: false }) });
    await t.request(`${t.siteBase}/publishing/destinations`, { method: "POST", cookie: t.owner.cookie, body: json({ kind: "webhook", url: "https://hooks.example.com/in" }) });
    const p = await t.newPost();
    await t.request(`${t.siteBase}/posts/${p.id}/publish`, { method: "POST", cookie: t.owner.cookie });
    const id = t.deliveries[0]!.body.deliveryId;
    let now = Date.now();
    for (let i = 0; i < 7; i++) {
      await processDelivery(t.env, t.db, { deliveryId: id }, { fetcher: web.fetcher, now });
      now += 2 * 86_400_000;
    }
    const subjects = t.mail.map((m) => `${m.to}: ${m.subject}`).sort();
    expect(subjects).toEqual([
      "ed@x.com: Publishing failed on Green Thumb",
      "ed@x.com: Publishing to Green Thumb keeps failing",
      "owner@x.com: Publishing failed on Green Thumb",
      "owner@x.com: Publishing to Green Thumb keeps failing",
    ]);
  });
});

describe("health check", () => {
  it("reads robots.txt the way crawlers do", () => {
    const r = parseRobots(`User-agent: *\nDisallow: /admin\nAllow: /admin/public$\n\nUser-agent: GPTBot\nUser-agent: CCBot\nDisallow: /\n\nUser-agent: ClaudeBot\nDisallow:\n\nSitemap: https://x.com/sitemap_index.xml`);
    expect(isAllowed(r, "Googlebot", "/")).toBe(true);
    expect(isAllowed(r, "Googlebot", "/admin/x")).toBe(false);
    expect(isAllowed(r, "Googlebot", "/admin/public")).toBe(true);
    expect(isAllowed(r, "GPTBot", "/")).toBe(false);
    expect(isAllowed(r, "ccbot", "/")).toBe(false);
    expect(isAllowed(r, "ClaudeBot", "/admin")).toBe(true);
    expect(r.sitemaps).toEqual(["https://x.com/sitemap_index.xml"]);
  });

  it("checks the home page, robots.txt, sitemap and AI crawlers", async () => {
    const web = fakeWeb({
      "https://greenthumb.ng": { status: 301, location: "https://www.greenthumb.ng/" },
      "https://www.greenthumb.ng/": { body: "<html><head><title>Green Thumb</title></head></html>" },
      "https://greenthumb.ng/robots.txt": { body: "User-agent: *\nAllow: /\n\nUser-agent: GPTBot\nDisallow: /\n\nSitemap: https://greenthumb.ng/sitemap.xml" },
      "https://greenthumb.ng/sitemap.xml": { body: "<?xml version='1.0'?><urlset><url><loc>https://greenthumb.ng/a</loc></url><url><loc>https://greenthumb.ng/b</loc></url></urlset>" },
    });
    const report = await checkSite({ url: "https://greenthumb.ng" }, web.fetcher);
    expect(report.status).toBe("warn");
    expect(Object.fromEntries(report.checks.map((c) => [c.id, c.status]))).toEqual({ home: "pass", robots: "pass", sitemap: "pass", ai: "warn" });
    expect(report.sitemapUrls).toBe(2);
    expect(report.crawlers.find((c) => c.name === "GPTBot")!.allowed).toBe(false);
    expect(report.checks.find((c) => c.id === "ai")!.detail).toContain("GPTBot");
  });

  it("fails on noindex, a broken robots.txt or a missing sitemap, and emails once", async () => {
    const web = fakeWeb({
      "https://greenthumb.ng": { body: '<meta name="robots" content="noindex,follow">' },
      "https://greenthumb.ng/robots.txt": { status: 503 },
    });
    const t = await world(web);
    const report = await runHealthCheck(t.env, t.db, t.site.id, web.fetcher);
    expect(Object.fromEntries(report!.checks.map((c) => [c.id, c.status]))).toMatchObject({ home: "fail", robots: "fail", sitemap: "fail" });
    expect(t.mail.filter((m) => m.subject === "Health check failed for Green Thumb")).toHaveLength(1);
    await runHealthCheck(t.env, t.db, t.site.id, web.fetcher);
    expect(t.mail.filter((m) => m.subject === "Health check failed for Green Thumb")).toHaveLength(1);
    const site = (await (await t.request(t.siteBase, { cookie: t.owner.cookie })).json()) as SiteResponse;
    expect(site.health?.status).toBe("fail");
    expect(site.health?.checkedAt).toBeTruthy();
  });

  it("never fetches private addresses, even through a redirect", async () => {
    const web = fakeWeb({ "https://greenthumb.ng": { status: 302, location: "https://127.0.0.1/admin" } });
    const report = await checkSite({ url: "https://greenthumb.ng" }, web.fetcher);
    expect(report.checks[0]).toMatchObject({ id: "home", status: "fail" });
    expect(web.hits).not.toContain("https://127.0.0.1/admin");
  });

  it("runs on demand at most once a minute", async () => {
    const t = await world(fakeWeb({ "https://greenthumb.ng": { body: "ok" } }));
    expect((await t.request(`${t.siteBase}/health`, { method: "POST", cookie: t.owner.cookie })).status).toBe(200);
    expect((await t.request(`${t.siteBase}/health`, { method: "POST", cookie: t.owner.cookie })).status).toBe(429);
  });
});

describe("Trend Radar", () => {
  it("finds searches that are new in the last 14 days and ones that are rising", async () => {
    const t = await world();
    const day = (n: number) => new Date(Date.UTC(2026, 11, 1) - n * 86_400_000).toISOString().slice(0, 10);
    const rows: Array<typeof schema.gscRows.$inferInsert> = [];
    const add = (query: string, d: number, impressions: number, page = "https://greenthumb.ng/a") =>
      rows.push({ siteId: t.site.id, date: day(d), page, query, clicks: Math.floor(impressions / 10), impressions, position: 9 });
    for (let d = 0; d < 14; d++) add("snake plant yellow leaves", d, 4, "https://greenthumb.ng/yellow"); // new: 56
    for (let d = 0; d < 14; d++) add("repot snake plant", d, 10); // rising: 140 vs 28
    for (let d = 14; d < 28; d++) add("repot snake plant", d, 2);
    for (let d = 0; d < 60; d++) add("snake plant care", d, 5); // steady
    add("one-off search", 2, 1); // too small
    await t.db.insert(schema.gscRows).values(rows);
    await t.db.insert(schema.gscTotals).values({ siteId: t.site.id, date: day(0), clicks: 0, impressions: 0, ctr: 0, position: 0, fetchedAt: Date.now() });
    const res = (await (await t.request(`${t.siteBase}/trends`, { cookie: t.owner.cookie })).json()) as TrendsResponse;
    expect(res.end).toBe(day(0));
    expect(res.newQueries.map((q) => q.query)).toEqual(["snake plant yellow leaves"]);
    expect(res.newQueries[0]).toMatchObject({ impressions: 56, previousImpressions: 0, page: "https://greenthumb.ng/yellow" });
    expect(res.rising.map((q) => q.query)).toEqual(["repot snake plant"]);
    expect(res.rising[0]).toMatchObject({ impressions: 140, previousImpressions: 28 });
  });
});
