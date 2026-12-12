import { describe, expect, it } from "vitest";
import { schema } from "@famesurge/db";
import type { OpportunitiesResponse, PostResponse, SiteResponse, TitleSuggestionsResponse } from "@famesurge/shared";
import { fakeServices, setup } from "./helpers";

const json = (d: unknown) => JSON.stringify(d);
export const day = (n: number) => new Date(Date.UTC(2026, 11, 1) - n * 86_400_000).toISOString().slice(0, 10);

export async function growthWorld(services = fakeServices()) {
  const t = setup(services.fetcher);
  t.env.LLM_API_KEY = "sk-ant-test";
  const owner = await t.signIn("owner@x.com");
  const ws = (await (await t.request("/workspaces", { method: "POST", cookie: owner.cookie, body: json({ name: "Acme" }) })).json()) as { id: string };
  const site = (await (await t.request(`/workspaces/${ws.id}/sites`, { method: "POST", cookie: owner.cookie, body: json({ name: "Green Thumb", url: "https://greenthumb.ng" }) })).json()) as SiteResponse;
  return { ...t, services, owner, ws, site, base: `/workspaces/${ws.id}/sites/${site.id}` };
}

/** Writes a day of Search Console rows. */
function rows(siteId: string, list: Array<[query: string, page: string, from: number, to: number, perDay: { i: number; c: number; p: number }]>) {
  const out: Array<typeof schema.gscRows.$inferInsert> = [];
  for (const [query, page, from, to, d] of list) for (let n = from; n <= to; n++) out.push({ siteId, date: day(n), query, page: `https://greenthumb.ng${page}`, impressions: d.i, clicks: d.c, position: d.p });
  return out;
}

describe("opportunities", () => {
  it("finds striking-distance, low-CTR, decaying and missing content, and links our own articles", async () => {
    const t = await growthWorld();
    const data = rows(t.site.id, [
      ["repot snake plant", "/repot", 0, 27, { i: 12, c: 0, p: 12 }], // striking: 336 impressions at 12
      ["snake plant care", "/care", 0, 27, { i: 20, c: 0, p: 3 }], // low CTR: 560 impressions at position 3, no clicks
      ["watering schedule", "/water", 28, 55, { i: 10, c: 2, p: 4 }], // decay: 56 clicks before…
      ["watering schedule", "/water", 0, 27, { i: 10, c: 0, p: 9 }], // …0 now
      ["self watering pots", "/", 0, 27, { i: 3, c: 0, p: 45 }], // missing: 84 impressions, nothing ranks
      ["green thumb", "/", 0, 27, { i: 50, c: 10, p: 12 }], // brand search: ignored
    ]);
    for (let i = 0; i < data.length; i += 50) await t.db.insert(schema.gscRows).values(data.slice(i, i + 50));
    await t.db.insert(schema.gscTotals).values({ siteId: t.site.id, date: day(0), clicks: 0, impressions: 0, ctr: 0, position: 0, fetchedAt: Date.now() });
    // A FameSurge article lives at /care.
    const post = (await (await t.request(`${t.base}/posts`, { method: "POST", cookie: t.owner.cookie, body: json({ brief: { keyword: "snake plant care" } }) })).json()) as PostResponse;
    await t.db.update(schema.posts).set({ liveUrl: "https://greenthumb.ng/care/" });

    const res = (await (await t.request(`${t.base}/opportunities`, { cookie: t.owner.cookie })).json()) as OpportunitiesResponse;
    expect(res.end).toBe(day(0));
    expect(res.striking.map((o) => o.query)).toEqual(["repot snake plant", "watering schedule"]);
    expect(res.striking[0]).toMatchObject({ page: "https://greenthumb.ng/repot", impressions: 336, position: 12, postId: null });
    expect(res.lowCtr.map((o) => o.page)).toEqual(["https://greenthumb.ng/care", "https://greenthumb.ng/water"]);
    expect(res.lowCtr[0]).toMatchObject({ ctr: 0, expectedCtr: 0.11, postId: post.id });
    expect(res.decay.map((o) => o.page)).toEqual(["https://greenthumb.ng/water"]);
    expect(res.decay[0]).toMatchObject({ clicks: 0, previousClicks: 56 });
    expect(res.missing.map((o) => o.query)).toEqual(["self watering pots"]);
  });

  it("returns empty lists before any data arrives", async () => {
    const t = await growthWorld();
    expect(await (await t.request(`${t.base}/opportunities`, { cookie: t.owner.cookie })).json()).toEqual({ start: null, end: null, striking: [], lowCtr: [], decay: [], missing: [] });
  });
});

describe("title suggestions", () => {
  it("reads the live page, asks Claude, and counts one AI generation", async () => {
    const services = fakeServices({
      pages: { "https://greenthumb.ng/care": { body: '<html><head><title>Care &amp; Feeding</title><meta name="description" content="All about plants."></head></html>' } },
      claude: () => 'Here you go:\n[{"title":"Snake Plant Care: Light, Water and Soil","metaDescription":"Keep a snake plant thriving with the right light, a simple watering routine and fast-draining soil. Signs of trouble and fixes, explained simply.","why":"Names the three things people search for."},{"title":"x"}]',
    });
    const t = await growthWorld(services);
    await t.db.insert(schema.gscRows).values({ siteId: t.site.id, date: day(0), query: "snake plant care", page: "https://greenthumb.ng/care", impressions: 100, clicks: 0, position: 3 });
    await t.db.insert(schema.gscTotals).values({ siteId: t.site.id, date: day(0), clicks: 0, impressions: 0, ctr: 0, position: 0, fetchedAt: Date.now() });
    const res = await t.request(`${t.base}/opportunities/titles`, { method: "POST", cookie: t.owner.cookie, body: json({ page: "https://greenthumb.ng/care" }) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as TitleSuggestionsResponse;
    expect(body.current).toEqual({ title: "Care & Feeding", metaDescription: "All about plants." });
    expect(body.queries).toEqual(["snake plant care"]);
    expect(body.suggestions).toHaveLength(1);
    expect(body.suggestions[0]!.title).toBe("Snake Plant Care: Light, Water and Soil");
    expect(services.prompts[0]!.prompt).toContain('"snake plant care"');
    expect(services.prompts[0]!.prompt).toContain("Care & Feeding");
    const [u] = await t.db.select().from(schema.aiUsage);
    expect(u!.generations).toBe(1);
  });

  it("refuses pages on other sites", async () => {
    const t = await growthWorld();
    const res = await t.request(`${t.base}/opportunities/titles`, { method: "POST", cookie: t.owner.cookie, body: json({ page: "https://evil.example/x" }) });
    expect(res.status).toBe(400);
  });
});

import { optimizeImage } from "../src/lib/images";

const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), (ch) => ch.charCodeAt(0));

describe("image SEO", () => {
  it("converts to WebP when the Images binding makes the file smaller, and keeps the original otherwise", async () => {
    const big = new Uint8Array(5000);
    big.set(PNG);
    const calls: unknown[] = [];
    const tools = (out: Uint8Array) =>
      ({
        input: () => ({
          transform: (t: unknown) => {
            calls.push(t);
            return { output: (o: unknown) => (calls.push(o), Promise.resolve({ response: () => new Response(out as Uint8Array<ArrayBuffer>) })) };
          },
        }),
      }) as unknown as ImagesBinding;
    const env = { IMAGE_TOOLS: tools(new Uint8Array(300)) } as never;
    const r = await optimizeImage(env, big, "image/png");
    expect(r).toMatchObject({ type: "image/webp" });
    expect(r.bytes.byteLength).toBe(300);
    expect(calls).toEqual([{ width: 1600, fit: "scale-down" }, { format: "image/webp", quality: 82 }]);
    expect((await optimizeImage({ IMAGE_TOOLS: tools(new Uint8Array(9000)) } as never, big, "image/png")).type).toBe("image/png");
    expect((await optimizeImage({} as never, big, "image/png")).type).toBe("image/png");
    expect((await optimizeImage(env, big, "image/gif")).type).toBe("image/gif");
  });

  it("writes alt text by looking at the image, and reports size and format", async () => {
    const services = fakeServices({ claude: (p) => (p.includes("[image]") ? "A snake plant in a terracotta pot on a sunny windowsill" : "no") });
    const t = await growthWorld(services);
    const post = (await (await t.request(`${t.base}/posts`, { method: "POST", cookie: t.owner.cookie, body: json({ brief: { keyword: "snake plant" } }) })).json()) as PostResponse;
    const form = new FormData();
    form.set("file", new File([PNG as Uint8Array<ArrayBuffer>], "plant.png", { type: "image/png" }));
    const up = await t.request(`${t.base}/posts/${post.id}/images/upload`, { method: "POST", cookie: t.owner.cookie, body: form });
    expect(up.status).toBe(201);
    const img = (await up.json()) as { id: string; alt: string; bytes: number; contentType: string };
    expect(img).toMatchObject({ alt: "", bytes: PNG.byteLength, contentType: "image/png" });
    const res = await t.request(`${t.base}/posts/${post.id}/images/${img.id}/describe`, { method: "POST", cookie: t.owner.cookie });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { alt: string }).alt).toBe("A snake plant in a terracotta pot on a sunny windowsill");
    const sent = JSON.parse(services.calls.find((c) => c.url.startsWith("https://api.anthropic.com"))!.body) as { messages: Array<{ content: Array<{ type: string; source?: { media_type: string; data: string } }> }> };
    expect(sent.messages[0]!.content[0]).toMatchObject({ type: "image", source: { media_type: "image/png", data: btoa(String.fromCharCode(...PNG)) } });
    const [u] = await t.db.select().from(schema.aiUsage);
    expect(u!.generations).toBe(1);
  });
});
