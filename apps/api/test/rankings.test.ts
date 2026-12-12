import { describe, expect, it } from "vitest";
import { schema } from "@famesurge/db";
import type { CompetitorResponse, RankingsResponse, SiteResponse } from "@famesurge/shared";
import { fakeServices, setup } from "./helpers";
import { checkCompetitor, collectRankResults, postRankTasks } from "../src/lib/rankings";

const json = (d: unknown) => JSON.stringify(d);

async function world(pages: NonNullable<Parameters<typeof fakeServices>[0]>["pages"] = {}) {
  const services = fakeServices({ pages });
  const t = setup(services.fetcher);
  t.env.DATAFORSEO_LOGIN = "me@x.com";
  t.env.DATAFORSEO_PASSWORD = "pw";
  const owner = await t.signIn("owner@x.com");
  const ws = (await (await t.request("/workspaces", { method: "POST", cookie: owner.cookie, body: json({ name: "Acme" }) })).json()) as { id: string };
  const site = (await (await t.request(`/workspaces/${ws.id}/sites`, { method: "POST", cookie: owner.cookie, body: json({ name: "Green Thumb", url: "https://www.greenthumb.ng" }) })).json()) as SiteResponse;
  return { ...t, services, owner, ws, site, base: `/workspaces/${ws.id}/sites/${site.id}` };
}

describe("rank tracking", () => {
  it("posts one DataForSEO task per search, collects positions with competitors, and emails on a big drop", async () => {
    let n = 0;
    const serp = (pos: number | null) => ({
      tasks: [
        {
          status_code: 20000,
          result: [
            {
              items: [
                { type: "featured_snippet", domain: "plantsrus.com", rank_group: 1 },
                { type: "organic", domain: "plantsrus.com", rank_group: 1, url: "https://plantsrus.com/x" },
                ...(pos ? [{ type: "organic", domain: "greenthumb.ng", rank_group: pos, url: "https://greenthumb.ng/repot" }] : []),
              ],
            },
          ],
        },
      ],
    });
    let position: number | null = 3;
    const t = await world({
      "https://api.dataforseo.com/v3/serp/google/organic/task_post": (init) => {
        const tasks = JSON.parse(String(init!.body)) as Array<{ tag: string; location_code: number; depth: number }>;
        return Response.json({ tasks: tasks.map((x) => ({ id: `task${++n}`, status_code: 20100, data: { tag: x.tag } })) });
      },
      "https://api.dataforseo.com/v3/serp/google/organic/tasks_ready": () => Response.json({ tasks: [{ result: [{ id: `task${n}` }] }] }),
      "https://api.dataforseo.com/v3/serp/google/organic/task_get/advanced/*": () => Response.json(serp(position)),
    });
    await t.request(`${t.base}/competitors`, { method: "POST", cookie: t.owner.cookie, body: json({ domain: "https://www.PlantsRUs.com/blog" }) });
    expect((await t.request(`${t.base}/rankings/keywords`, { method: "POST", cookie: t.owner.cookie, body: json({ keywords: ["Repot Snake Plant", "repot snake plant"], locationCode: 2566 }) })).status).toBe(201);
    expect((await t.request(`${t.base}/rankings/keywords`, { method: "POST", cookie: t.owner.cookie, body: json({ keywords: ["x y"], locationCode: 1 }) })).status).toBe(400);

    const day1 = Date.UTC(2026, 11, 10, 4);
    expect(await postRankTasks(t.env, t.db, t.services.fetcher, day1)).toBe(1);
    expect(await postRankTasks(t.env, t.db, t.services.fetcher, day1)).toBe(0); // not twice a day
    const sent = JSON.parse(t.services.calls.find((c) => c.url.endsWith("task_post"))!.body);
    expect(sent[0]).toMatchObject({ keyword: "repot snake plant", location_code: 2566, language_code: "en", device: "desktop", depth: 30 });
    expect(t.services.calls[0]!.headers.get("authorization")).toBe(`Basic ${btoa("me@x.com:pw")}`);
    expect(await collectRankResults(t.env, t.db, t.services.fetcher, day1 + 600_000)).toBe(1);

    let res = (await (await t.request(`${t.base}/rankings`, { cookie: t.owner.cookie })).json()) as RankingsResponse;
    expect(res).toMatchObject({ enabled: true, depth: 30, competitors: ["plantsrus.com"] });
    expect(res.keywords[0]).toMatchObject({ keyword: "repot snake plant", location: "Nigeria", position: 3, url: "https://greenthumb.ng/repot", competitors: { "plantsrus.com": 1 } });

    // Next day it falls out of the results: one email.
    position = null;
    const day2 = day1 + 86_400_000;
    await postRankTasks(t.env, t.db, t.services.fetcher, day2);
    await collectRankResults(t.env, t.db, t.services.fetcher, day2 + 600_000);
    res = (await (await t.request(`${t.base}/rankings`, { cookie: t.owner.cookie })).json()) as RankingsResponse;
    expect(res.keywords[0]!.history.map((h) => h.position)).toEqual([3, null]);
    const drops = t.mail.filter((m) => m.subject === "Rankings dropped on Green Thumb");
    expect(drops).toHaveLength(1);
    expect(drops[0]!.text).toContain("“repot snake plant”: 3 → not in the top results");
  });

  it("does nothing until DataForSEO is connected, but keywords can be added", async () => {
    const t = await world();
    t.env.DATAFORSEO_LOGIN = undefined;
    await t.request(`${t.base}/rankings/keywords`, { method: "POST", cookie: t.owner.cookie, body: json({ keywords: ["snake plant"], locationCode: 2840 }) });
    expect(await postRankTasks(t.env, t.db, t.services.fetcher)).toBe(0);
    const res = (await (await t.request(`${t.base}/rankings`, { cookie: t.owner.cookie })).json()) as RankingsResponse;
    expect(res.enabled).toBe(false);
    expect(res.keywords[0]).toMatchObject({ keyword: "snake plant", position: null, location: "United States" });
  });
});

describe("competitor monitoring", () => {
  it("records the sitemap on the first scan, then flags new posts and changes on watched pages", async () => {
    let urls = ["https://plantsrus.com/a", "https://plantsrus.com/b"];
    let body = "<html><title>Repotting guide</title><h1>Repot</h1><article>One two three</article></html>";
    const t = await world({
      "https://plantsrus.com/robots.txt": { body: "User-agent: *\nAllow: /\nSitemap: https://plantsrus.com/sitemap_index.xml" },
      "https://plantsrus.com/sitemap_index.xml": () => new Response(`<sitemapindex><sitemap><loc>https://plantsrus.com/page-sitemap.xml</loc></sitemap><sitemap><loc>https://plantsrus.com/post-sitemap.xml</loc></sitemap></sitemapindex>`),
      "https://plantsrus.com/post-sitemap.xml": () => new Response(`<urlset>${urls.map((u) => `<url><loc>${u}</loc></url>`).join("")}</urlset>`),
      "https://plantsrus.com/page-sitemap.xml": () => new Response("<urlset><url><loc>https://plantsrus.com/about</loc></url></urlset>"),
      "https://plantsrus.com/*": () => new Response(body),
    });
    const added = (await (await t.request(`${t.base}/competitors`, { method: "POST", cookie: t.owner.cookie, body: json({ domain: "plantsrus.com" }) })).json()) as { id: string };
    await checkCompetitor(t.db, added.id, t.services.fetcher, Date.now());
    let list = (await (await t.request(`${t.base}/competitors`, { cookie: t.owner.cookie })).json()) as CompetitorResponse[];
    expect(list[0]).toMatchObject({ domain: "plantsrus.com", pages: 3, newPages: [] });

    await t.request(`${t.base}/competitors/${added.id}/watch`, { method: "POST", cookie: t.owner.cookie, body: json({ url: "https://plantsrus.com/a" }) });
    expect((await t.request(`${t.base}/competitors/${added.id}/watch`, { method: "POST", cookie: t.owner.cookie, body: json({ url: "https://evil.com/a" }) })).status).toBe(400);
    await checkCompetitor(t.db, added.id, t.services.fetcher, Date.now() + 1000); // baseline for the watched page

    urls = [...urls, "https://plantsrus.com/c"];
    body = "<html><title>Repotting guide 2026</title><h1>Repot</h1><article>One two three four five</article></html>";
    await checkCompetitor(t.db, added.id, t.services.fetcher, Date.now() + 86_400_000);
    list = (await (await t.request(`${t.base}/competitors`, { cookie: t.owner.cookie })).json()) as CompetitorResponse[];
    expect(list[0]!.newPages.map((p) => [p.url, p.title])).toEqual([["https://plantsrus.com/c", "Repotting guide 2026"]]);
    expect(list[0]!.watched[0]).toMatchObject({ url: "https://plantsrus.com/a", lastChange: "Title changed; +2 words" });
  });

  it("refuses private addresses, its own site, and duplicates", async () => {
    const t = await world();
    for (const domain of ["localhost", "10.0.0.1", "greenthumb.ng"]) {
      expect((await t.request(`${t.base}/competitors`, { method: "POST", cookie: t.owner.cookie, body: json({ domain }) })).status).toBe(400);
    }
    await t.request(`${t.base}/competitors`, { method: "POST", cookie: t.owner.cookie, body: json({ domain: "a.com" }) });
    expect((await t.request(`${t.base}/competitors`, { method: "POST", cookie: t.owner.cookie, body: json({ domain: "www.a.com" }) })).status).toBe(409);
    expect(await t.db.select().from(schema.competitors)).toHaveLength(1);
  });
});
