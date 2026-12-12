import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { schema } from "@famesurge/db";
import type { AiVisibilityResponse, ClientOverview, LinkExchangeResponse, LinkMatch, LlmsTxtResponse, RankingsResponse, ReportResponse, SiteResponse, WorkspaceResponse } from "@famesurge/shared";
import { fakeServices, setup } from "./helpers";
import { checkPrompt, queueDueAiChecks } from "../src/lib/aivisibility";
import { collectRankResults, postRankTasks } from "../src/lib/rankings";
import { checkLink, findLink, insertLink, removeLink } from "../src/lib/links";
import { newId, sha256Hex } from "../src/lib/crypto";

const json = (d: unknown) => JSON.stringify(d);
type Pages = NonNullable<Parameters<typeof fakeServices>[0]>["pages"];

async function world(pages: Pages = {}, claude?: (p: string) => string) {
  const services = fakeServices({ pages, claude });
  const t = setup(services.fetcher);
  t.env.DATAFORSEO_LOGIN = "me@x.com";
  t.env.DATAFORSEO_PASSWORD = "pw";
  t.env.LLM_API_KEY = "sk-test";
  const owner = await t.signIn("owner@x.com");
  const mk = async (cookie: string, name: string, url: string, niche: string) => {
    const ws = (await (await t.request("/workspaces", { method: "POST", cookie, body: json({ name: `${name} team` }) })).json()) as WorkspaceResponse;
    const site = (await (await t.request(`/workspaces/${ws.id}/sites`, { method: "POST", cookie, body: json({ name, url, niche }) })).json()) as SiteResponse;
    return { ws, site, base: `/workspaces/${ws.id}/sites/${site.id}` };
  };
  const a = await mk(owner.cookie, "Green Thumb", "https://www.greenthumb.ng", "indoor plants");
  /** A published article with a live URL, straight into the database. */
  const publish = async (s: { ws: { id: string }; site: { id: string } }, userId: string, title: string, slug: string, liveUrl: string, content = "<p>One.</p><p>Two.</p><p>Three.</p>", categories: string[] = []) => {
    const id = newId();
    const now = Date.now();
    await t.db.insert(schema.posts).values({
      id,
      workspaceId: s.ws.id,
      siteId: s.site.id,
      title,
      slug,
      metaDescription: `About ${title.toLowerCase()}.`,
      brief: { keyword: title.toLowerCase() },
      content,
      categories,
      status: "published",
      published: { title, slug, metaDescription: `About ${title.toLowerCase()}.`, content, featuredImageId: null, categories, tags: [], updatedAt: now },
      publishedAt: now,
      liveUrl,
      createdBy: userId,
      updatedAt: now,
    });
    return id;
  };
  return { ...t, services, owner, a, mk, publish };
}

describe("AI visibility", () => {
  it("reads Google's AI Overview from the daily rank check", async () => {
    let n = 0;
    const t = await world({
      "https://api.dataforseo.com/v3/serp/google/organic/task_post": (init) =>
        Response.json({ tasks: (JSON.parse(String(init!.body)) as Array<{ tag: string }>).map((x) => ({ id: `t${++n}`, status_code: 20100, data: { tag: x.tag } })) }),
      "https://api.dataforseo.com/v3/serp/google/organic/tasks_ready": () => Response.json({ tasks: [{ result: [{ id: `t${n}` }] }] }),
      "https://api.dataforseo.com/v3/serp/google/organic/task_get/advanced/*": () =>
        Response.json({
          tasks: [
            {
              status_code: 20000,
              result: [
                {
                  items: [
                    { type: "ai_overview", references: [{ domain: "plantsrus.com", url: "https://plantsrus.com/x" }, { domain: "www.greenthumb.ng", url: "https://www.greenthumb.ng/repot" }] },
                    { type: "organic", domain: "greenthumb.ng", rank_group: 4, url: "https://greenthumb.ng/repot" },
                  ],
                },
              ],
            },
          ],
        }),
    });
    await t.request(`${t.a.base}/competitors`, { method: "POST", cookie: t.owner.cookie, body: json({ domain: "plantsrus.com" }) });
    await t.request(`${t.a.base}/rankings/keywords`, { method: "POST", cookie: t.owner.cookie, body: json({ keywords: ["repot snake plant"], locationCode: 2566 }) });
    await postRankTasks(t.env, t.db, t.services.fetcher);
    await collectRankResults(t.env, t.db, t.services.fetcher);
    const r = (await (await t.request(`${t.a.base}/rankings`, { cookie: t.owner.cookie })).json()) as RankingsResponse;
    expect(r.keywords[0]!.aiOverview).toEqual({ cited: true, url: "https://www.greenthumb.ng/repot", competitors: ["plantsrus.com"] });
    const v = (await (await t.request(`${t.a.base}/ai-visibility`, { cookie: t.owner.cookie })).json()) as AiVisibilityResponse;
    expect(v.overview).toMatchObject({ tracked: 1, shown: 1, cited: 1 });
  });

  it("asks each assistant weekly and records mentions, citations and competitors", async () => {
    const asked: Array<{ engine: string; body: Array<Record<string, unknown>> }> = [];
    const answer = (engine: string) => (init?: RequestInit) => {
      asked.push({ engine, body: JSON.parse(String(init!.body)) });
      return Response.json({
        tasks: [
          {
            status_code: 20000,
            result: [
              {
                money_spent: 0.004,
                items: [{ type: "message", sections: [{ type: "text", text: engine === "chat_gpt" ? "Try Green Thumb's guide or PlantsRUs." : "Water less in winter.", annotations: engine === "chat_gpt" ? [{ title: "Guide", url: "https://greenthumb.ng/repot" }, { title: "PRU", url: "https://plantsrus.com/a" }] : [] }] }],
                search_results: [{ title: "Other", url: "https://other.com/x" }],
              },
            ],
          },
        ],
      });
    };
    const t = await world({
      "https://api.dataforseo.com/v3/ai_optimization/chat_gpt/llm_responses/live": answer("chat_gpt"),
      "https://api.dataforseo.com/v3/ai_optimization/perplexity/llm_responses/live": answer("perplexity"),
    });
    await t.request(`${t.a.base}/competitors`, { method: "POST", cookie: t.owner.cookie, body: json({ domain: "plantsrus.com" }) });
    expect((await t.request(`${t.a.base}/ai-visibility/settings`, { method: "PUT", cookie: t.owner.cookie, body: json({ engines: ["chat_gpt", "perplexity"], brand: "Green Thumb", country: "ng" }) })).status).toBe(200);
    expect((await t.request(`${t.a.base}/ai-visibility/prompts`, { method: "POST", cookie: t.owner.cookie, body: json({ prompts: ["What is the best way to repot a snake plant?"] }) })).status).toBe(201);

    expect(await queueDueAiChecks(t.env, t.db)).toBe(1);
    const msgs = t.sent.filter((m) => m.aiPromptId);
    expect(msgs.map((m) => m.aiEngine)).toEqual(["chat_gpt", "perplexity"]);
    expect(await queueDueAiChecks(t.env, t.db)).toBe(0); // not again within the week
    for (const m of msgs) await checkPrompt(t.env, t.db, m.aiPromptId!, t.services.fetcher, Date.now(), m.aiEngine);
    expect(asked[0]!.body[0]).toMatchObject({ model_name: "gpt-4.1-mini", web_search: true, web_search_country_iso_code: "NG", user_prompt: "What is the best way to repot a snake plant?" });
    expect(t.services.calls.find((c) => c.url.includes("llm_responses"))!.headers.get("authorization")).toBe(`Basic ${btoa("me@x.com:pw")}`);

    const v = (await (await t.request(`${t.a.base}/ai-visibility`, { cookie: t.owner.cookie })).json()) as AiVisibilityResponse;
    const byEngine = Object.fromEntries(v.prompts[0]!.answers.map((a) => [a.engine, a]));
    expect(byEngine.chat_gpt).toMatchObject({ mentioned: true, cited: true, citedUrls: ["https://greenthumb.ng/repot"], competitors: ["plantsrus.com"] });
    expect(byEngine.perplexity).toMatchObject({ mentioned: false, cited: false, competitors: [] });
    expect(v.spentThisMonth).toBeCloseTo(0.01, 2);
    expect(v.settings).toEqual({ engines: ["chat_gpt", "perplexity"], brand: "Green Thumb", country: "NG" });
    expect((await t.request(`${t.a.base}/ai-visibility/run`, { method: "POST", cookie: t.owner.cookie })).status).toBe(409);
  });
});

describe("llms.txt", () => {
  it("lists published articles by category, in the dashboard and the Content API", async () => {
    const t = await world();
    await t.publish(t.a, t.owner.id, "Repot a snake plant", "repot", "https://greenthumb.ng/repot", undefined, ["Care guides"]);
    await t.publish(t.a, t.owner.id, "Best soil [2026]", "soil", "https://greenthumb.ng/soil");
    await t.request(`${t.a.base}/llms-txt`, { method: "PUT", cookie: t.owner.cookie, body: json({ intro: "Written by Lagos gardeners." }) });
    const r = (await (await t.request(`${t.a.base}/llms-txt`, { cookie: t.owner.cookie })).json()) as LlmsTxtResponse;
    expect(r.articles).toBe(2);
    expect(r.text).toContain("# Green Thumb\n\n> Green Thumb publishes articles about indoor plants.");
    expect(r.text).toContain("Written by Lagos gardeners.\n\n## Care guides\n\n- [Repot a snake plant](https://greenthumb.ng/repot): About repot a snake plant.");
    expect(r.text).toContain("## Articles\n\n- [Best soil \\[2026\\]](https://greenthumb.ng/soil)");

    const key = "sk_live_testkey123";
    await t.db.insert(schema.apiKeys).values({ id: newId(), workspaceId: t.a.ws.id, siteId: t.a.site.id, name: "k", prefix: "sk_live_te", hash: await sha256Hex(key), scopes: ["content:read"], createdAt: Date.now() });
    const res = await t.request("/v1/llms.txt", { headers: { authorization: `Bearer ${key}` } });
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(await res.text()).toBe(r.text);
  });
});

describe("Link Exchange", () => {
  const settings = (topics: string[], extra: Record<string, unknown> = {}) => json({ enabled: true, topics, rel: "sponsored", givePerMonth: 4, ...extra });

  async function twoSites(page: () => string = () => "") {
    const t = await world({ "https://soilsite.com/*": () => new Response(page()) }, () => JSON.stringify({ sentence: "If your plant has outgrown its pot, this guide to repotting a snake plant walks through it.", afterParagraph: 1 }));
    const other = await t.signIn("other@y.com");
    const b = await t.mk(other.cookie, "Soil Site", "https://soilsite.com", "gardening, soil");
    const target = await t.publish(t.a, t.owner.id, "How to repot a snake plant", "repot", "https://greenthumb.ng/repot");
    const host = await t.publish(b, other.id, "Choosing soil for a snake plant", "snake-soil", "https://soilsite.com/snake-soil");
    await t.publish(b, other.id, "Lawn care in the dry season", "lawn", "https://soilsite.com/lawn");
    return { ...t, other, b, target, host };
  }

  it("matches by topic, writes the sentence, places a tagged link on accept, and confirms it on the page", async () => {
    let live = "";
    const t = await twoSites(() => live);
    expect((await t.request(`${t.a.base}/links/settings`, { method: "PUT", cookie: t.owner.cookie, body: settings(["snake plant", "indoor plants"]) })).status).toBe(200);
    expect((await t.request(`${t.b.base}/links/settings`, { method: "PUT", cookie: t.other.cookie, body: settings(["soil", "snake plant"], { rel: "follow" }) })).status).toBe(400); // needs the risk confirmation
    await t.request(`${t.b.base}/links/settings`, { method: "PUT", cookie: t.other.cookie, body: settings(["soil", "snake plant"]) });

    const matches = (await (await t.request(`${t.a.base}/links/matches?postId=${t.target}`, { cookie: t.owner.cookie })).json()) as LinkMatch[];
    expect(matches.map((m) => [m.siteName, m.postTitle])).toEqual([["Soil Site", "Choosing soil for a snake plant"]]);

    const req = await t.request(`${t.a.base}/links/requests`, { method: "POST", cookie: t.owner.cookie, body: json({ targetPostId: t.target, fromPostId: t.host, anchor: "repotting a snake plant" }) });
    expect(req.status).toBe(201);
    expect(t.mail.find((m) => m.subject === "Link request for Soil Site")?.to).toBe("other@y.com");

    // The reverse would be a swap.
    const back = await t.publish(t.a, t.owner.id, "Snake plant soil mix", "mix", "https://greenthumb.ng/mix");
    void back;

    let mine = (await (await t.request(`${t.b.base}/links`, { cookie: t.other.cookie })).json()) as LinkExchangeResponse;
    expect(mine.incoming).toHaveLength(1);
    const id = mine.incoming[0]!.id;
    expect((await t.request(`${t.b.base}/links/${id}/accept`, { method: "POST", cookie: t.other.cookie, body: json({ sentence: "No anchor here at all, sorry." }) })).status).toBe(400);
    expect((await t.request(`${t.b.base}/links/${id}/accept`, { method: "POST", cookie: t.other.cookie, body: json({}) })).status).toBe(200);
    const [post] = await t.db.select().from(schema.posts).where(eq(schema.posts.id, t.host));
    expect(post!.published!.content).toBe(`<p>One.</p><p>Two.</p><p data-fs-link="${id}">If your plant has outgrown its pot, this guide to <a href="https://greenthumb.ng/repot" rel="sponsored noopener">repotting a snake plant</a> walks through it.</p><p>Three.</p>`);
    expect(post!.content).toBe(post!.published!.content);

    mine = (await (await t.request(`${t.b.base}/links`, { cookie: t.other.cookie })).json()) as LinkExchangeResponse;
    expect(mine).toMatchObject({ given: 1, balance: 3, placedThisMonth: 1 });
    const theirs = (await (await t.request(`${t.a.base}/links`, { cookie: t.owner.cookie })).json()) as LinkExchangeResponse;
    expect(theirs).toMatchObject({ received: 1, balance: 1, requestedThisMonth: 1, monthlyCap: 2 });
    expect(theirs.outgoing[0]).toMatchObject({ status: "placed", anchor: "repotting a snake plant" });

    // The live page has it: live. Then it disappears: missing, and both sides hear about it.
    live = `<html><body>${post!.published!.content}</body></html>`;
    expect(await checkLink(t.env, t.db, id, t.services.fetcher)).toBe("live");
    live = "<html><body><p>Gone.</p></body></html>";
    expect(await checkLink(t.env, t.db, id, t.services.fetcher)).toBe("missing");
    expect(t.mail.filter((m) => m.subject === "A Link Exchange link is missing on Soil Site")).toHaveLength(2);

    // Removing takes it out of the article.
    expect((await t.request(`${t.b.base}/links/${id}/remove`, { method: "POST", cookie: t.other.cookie })).status).toBe(200);
    const [after] = await t.db.select().from(schema.posts).where(eq(schema.posts.id, t.host));
    expect(after!.published!.content).toBe("<p>One.</p><p>Two.</p><p>Three.</p>");
  });

  it("refuses swaps, sites with the same owner, and requests past the balance", async () => {
    const t = await twoSites();
    await t.request(`${t.a.base}/links/settings`, { method: "PUT", cookie: t.owner.cookie, body: settings(["snake plant"]) });
    await t.request(`${t.b.base}/links/settings`, { method: "PUT", cookie: t.other.cookie, body: settings(["snake plant"]) });
    await t.request(`${t.a.base}/links/requests`, { method: "POST", cookie: t.owner.cookie, body: json({ targetPostId: t.target, fromPostId: t.host, anchor: "repotting a snake plant" }) });
    // B asking A for a link back would be a swap.
    const bTarget = t.host;
    const aHost = await t.publish(t.a, t.owner.id, "Snake plant care basics", "care", "https://greenthumb.ng/care");
    const swap = await t.request(`${t.b.base}/links/requests`, { method: "POST", cookie: t.other.cookie, body: json({ targetPostId: bTarget, fromPostId: aHost, anchor: "snake plant soil" }) });
    expect(swap.status).toBe(409);
    expect(((await swap.json()) as { error: { message: string } }).error.message).toContain("link swap");

    // A second site owned by the same person can't trade with the first.
    const twin = await t.mk(t.owner.cookie, "Twin", "https://twin.ng", "snake plants");
    await t.request(`${twin.base}/links/settings`, { method: "PUT", cookie: t.owner.cookie, body: settings(["snake plant"]) });
    const twinPost = await t.publish(twin, t.owner.id, "Snake plant pots", "pots", "https://twin.ng/pots");
    const same = await t.request(`${t.a.base}/links/requests`, { method: "POST", cookie: t.owner.cookie, body: json({ targetPostId: t.target, fromPostId: twinPost, anchor: "snake plant pots" }) });
    expect(same.status).toBe(409);
    expect(((await same.json()) as { error: { message: string } }).error.message).toContain("same person owns both");
  });

  it("puts the paragraph where asked and takes it out again", () => {
    const p = { id: "L1", sentence: "See <this> & that guide.", anchor: "that guide", toUrl: "https://x.com/a?b=1&c=2", rel: "nofollow" as const, afterParagraph: 5 };
    const html = insertLink("<p>A</p><p>B</p>", p);
    expect(html).toBe('<p>A</p><p>B</p><p data-fs-link="L1">See &lt;this&gt; &amp; <a href="https://x.com/a?b=1&amp;c=2" rel="nofollow noopener">that guide</a>.</p>');
    expect(insertLink(html, p)).toBe(html);
    expect(removeLink(html, "L1")).toBe("<p>A</p><p>B</p>");
    expect(findLink(`<a rel="nofollow" href="https://www.x.com/a?b=1&amp;c=2/">x</a>`, "https://x.com/a?b=1&c=2", "nofollow").ok).toBe(true); // www, &amp; and a trailing slash don't matter
    expect(findLink(`<a rel="nofollow" href="https://x.com/a?b=9">x</a>`, "https://x.com/a?b=1", "nofollow").ok).toBe(false);
    expect(findLink(`<a href="http://www.x.com/a/" rel="ugc">x</a>`, "https://x.com/a", "sponsored")).toEqual({ ok: false, problem: 'The link is there but lost its rel="sponsored" tag.' });
    expect(findLink(`<a href="http://www.x.com/a/" rel="sponsored">x</a>`, "https://x.com/a", "sponsored").ok).toBe(true);
  });
});

describe("agency reports", () => {
  it("builds a monthly report, shares it by link, and shows the agency's brand", async () => {
    const t = await world();
    const month = new Date().toISOString().slice(0, 7);
    await t.publish(t.a, t.owner.id, "Repot a snake plant", "repot", "https://greenthumb.ng/repot");
    await t.db.insert(schema.gscTotals).values({ siteId: t.a.site.id, date: `${month}-01`, clicks: 40, impressions: 900, ctr: 0.044, position: 9, fetchedAt: Date.now() });
    expect((await t.request(`/workspaces/${t.a.ws.id}/brand`, { method: "PUT", cookie: t.owner.cookie, body: json({ name: "Logstar Media", color: "#1f6f4a" }) })).status).toBe(200);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const logo = await t.request(`/workspaces/${t.a.ws.id}/brand/logo`, { method: "PUT", cookie: t.owner.cookie, body: png, headers: { "content-type": "image/png" } });
    expect(logo.status).toBe(200);
    expect((await t.request(`/workspaces/${t.a.ws.id}/brand/logo`, { method: "PUT", cookie: t.owner.cookie, body: new Uint8Array([60, 115, 118, 103]), headers: { "content-type": "image/svg+xml" } })).status).toBe(400);

    const report = (await (await t.request(`${t.a.base}/report?month=${month}`, { cookie: t.owner.cookie })).json()) as ReportResponse;
    expect(report.brand).toMatchObject({ name: "Logstar Media", color: "#1f6f4a" });
    expect(report.brand.logoUrl).toMatch(/\/media\/brand\//);
    expect(report.search.now.clicks).toBe(40);
    expect(report.published.map((p) => p.title)).toEqual(["Repot a snake plant"]);

    const share = (await (await t.request(`${t.a.base}/report/shares`, { method: "POST", cookie: t.owner.cookie, body: json({ month }) })).json()) as { id: string; url: string };
    const token = share.url.split("/r/")[1]!;
    const pub = await t.request(`/reports/${token}`);
    expect(pub.status).toBe(200);
    expect(((await pub.json()) as ReportResponse).site.name).toBe("Green Thumb");
    await t.request(`${t.a.base}/report/shares/${share.id}`, { method: "DELETE", cookie: t.owner.cookie });
    expect((await t.request(`/reports/${token}`)).status).toBe(404);

    const viewer = await t.signIn("client@z.com");
    await t.db.insert(schema.memberships).values({ workspaceId: t.a.ws.id, userId: viewer.id, role: "viewer", createdAt: Date.now() });
    expect((await t.request(`${t.a.base}/report/shares`, { method: "POST", cookie: viewer.cookie, body: json({ month }) })).status).toBe(403);
    expect((await t.request(`${t.a.base}/report?month=${month}`, { cookie: viewer.cookie })).status).toBe(200);
  });

  it("lists every client workspace with headline numbers", async () => {
    const t = await world();
    await t.mk(t.owner.cookie, "Second", "https://second.ng", "food");
    await t.publish(t.a, t.owner.id, "Repot a snake plant", "repot", "https://greenthumb.ng/repot");
    const list = (await (await t.request("/me/clients", { cookie: t.owner.cookie })).json()) as ClientOverview[];
    expect(list.map((c) => [c.name, c.sites, c.published30])).toEqual([
      ["Green Thumb team", 1, 1],
      ["Second team", 1, 0],
    ]);
  });
});
