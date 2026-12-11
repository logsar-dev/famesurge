import { describe, expect, it } from "vitest";
import { schema } from "@famesurge/db";
import type { CannibalizationResponse, PagePerformance, SitePerformance, WorkspacePerformance } from "@famesurge/shared";
import { setup } from "./helpers";
import { rangeEnding } from "../src/lib/performance";

const json = (d: unknown) => JSON.stringify(d);
const END = "2026-12-08";
const day = (offset: number) => new Date(Date.parse(`${END}T00:00:00Z`) - offset * 86_400_000).toISOString().slice(0, 10);

async function seeded() {
  const t = setup();
  const owner = await t.signIn("owner@x.com");
  const ws = (await (await t.request("/workspaces", { method: "POST", cookie: owner.cookie, body: json({ name: "Acme" }) })).json()) as { id: string };
  const mk = async (name: string, url: string) =>
    ((await (await t.request(`/workspaces/${ws.id}/sites`, { method: "POST", cookie: owner.cookie, body: json({ name, url }) })).json()) as { id: string }).id;
  const a = await mk("Alpha", "https://alpha.com");
  const b = await mk("Beta", "https://beta.com");

  // Alpha: 10 clicks / 100 impressions at position 4 every day for 56 days; days 28-55 are the previous period.
  for (let i = 0; i < 56; i++) {
    const recent = i < 28;
    await t.db.insert(schema.gscTotals).values({ siteId: a, date: day(i), clicks: recent ? 10 : 5, impressions: 100, ctr: 0.1, position: recent ? 4 : 8, fetchedAt: 0 });
  }
  // Beta: one day only.
  await t.db.insert(schema.gscTotals).values({ siteId: b, date: day(0), clicks: 2, impressions: 300, ctr: 2 / 300, position: 20, fetchedAt: 0 });

  // Alpha rows: two pages compete for "repot snake plant"; one page owns "fiddle leaf".
  const row = (date: string, page: string, query: string, clicks: number, impressions: number, position: number) =>
    t.db.insert(schema.gscRows).values({ siteId: a, date, page, query, clicks, impressions, position });
  for (let i = 0; i < 10; i++) {
    await row(day(i), "https://alpha.com/repot-snake-plant", "repot snake plant", 2, 20, 5);
    await row(day(i), "https://alpha.com/snake-plant-care", "repot snake plant", 1, 15, 9);
    await row(day(i), "https://alpha.com/snake-plant-care", "snake plant care", 3, 30, 3);
    await row(day(i), "https://alpha.com/fiddle-leaf", "fiddle leaf", 4, 40, 2);
    await row(day(i), "https://alpha.com/tiny", "repot snake plant", 0, 1, 40); // too small to count
  }
  return { ...t, owner, ws, a, b };
}

describe("performance", () => {
  it("builds ranges with an equal previous period", () => {
    expect(rangeEnding("2026-12-08", 28)).toEqual({ days: 28, start: "2026-11-11", end: "2026-12-08", prevStart: "2026-10-14", prevEnd: "2026-11-10" });
  });

  it("totals a site, compares to the previous period, and weights position by impressions", async () => {
    const t = await seeded();
    const res = (await (await t.request(`/workspaces/${t.ws.id}/sites/${t.a}/performance?days=28`, { cookie: t.owner.cookie })).json()) as SitePerformance;
    expect(res.range).toMatchObject({ start: day(27), end: END });
    expect(res.current).toEqual({ clicks: 280, impressions: 2800, ctr: 0.1, position: 4 });
    expect(res.previous).toEqual({ clicks: 140, impressions: 2800, ctr: 0.05, position: 8 });
    expect(res.series).toHaveLength(28);
    expect(res.series.at(-1)).toMatchObject({ date: END, clicks: 10 });
    // Tied on clicks (40 each): more impressions wins.
    expect(res.topPages.slice(0, 2).map((p) => p.key)).toEqual(["https://alpha.com/snake-plant-care", "https://alpha.com/fiddle-leaf"]);
    const repot = res.topQueries.find((q) => q.key === "repot snake plant")!;
    // (20*5 + 15*9 + 1*40) per day / 36 impressions per day
    expect(repot.position).toBeCloseTo((20 * 5 + 15 * 9 + 1 * 40) / 36, 6);
  });

  it("adds sites together on the workspace overview and fills sparklines", async () => {
    const t = await seeded();
    const res = (await (await t.request(`/workspaces/${t.ws.id}/performance?days=7`, { cookie: t.owner.cookie })).json()) as WorkspacePerformance;
    expect(res.current.clicks).toBe(70 + 2);
    expect(res.current.impressions).toBe(700 + 300);
    expect(res.current.position).toBeCloseTo((700 * 4 + 300 * 20) / 1000, 6);
    expect(res.series.at(-1)).toMatchObject({ clicks: 12, impressions: 400 });
    const beta = res.sites.find((s) => s.name === "Beta")!;
    expect(beta.clicks).toEqual([0, 0, 0, 0, 0, 0, 2]);
    expect(beta.previous.impressions).toBe(0);
    expect(beta.previous.position).toBeNull();
  });

  it("returns a page's series and its queries", async () => {
    const t = await seeded();
    const url = encodeURIComponent("https://alpha.com/snake-plant-care");
    const res = (await (await t.request(`/workspaces/${t.ws.id}/sites/${t.a}/page?url=${url}&days=28`, { cookie: t.owner.cookie })).json()) as PagePerformance;
    expect(res.current).toMatchObject({ clicks: 40, impressions: 450 });
    expect(res.series.filter((p) => p.impressions > 0)).toHaveLength(10);
    expect(res.series[0]!.position).toBeNull();
    expect(res.queries.map((q) => q.key)).toEqual(["snake plant care", "repot snake plant"]);
  });

  it("finds queries split across pages and ignores pages with a tiny share", async () => {
    const t = await seeded();
    const res = (await (await t.request(`/workspaces/${t.ws.id}/sites/${t.a}/cannibalization`, { cookie: t.owner.cookie })).json()) as CannibalizationResponse;
    expect(res.range?.days).toBe(90);
    expect(res.queries).toHaveLength(1);
    const q = res.queries[0]!;
    expect(q.query).toBe("repot snake plant");
    expect(q.pages.map((p) => p.page)).toEqual(["https://alpha.com/repot-snake-plant", "https://alpha.com/snake-plant-care"]);
    expect(q.pages[0]!.share).toBeCloseTo(200 / 360, 6);
  });

  it("handles sites with no data and rejects unknown ranges", async () => {
    const t = await seeded();
    const res = (await (await t.request(`/workspaces/${t.ws.id}/sites/${t.b}/performance?days=28`, { cookie: t.owner.cookie })).json()) as SitePerformance;
    expect(res.topPages).toEqual([]);
    expect((await t.request(`/workspaces/${t.ws.id}/performance?days=30`, { cookie: t.owner.cookie })).status).toBe(400);
  });

  it("keeps performance inside the workspace", async () => {
    const t = await seeded();
    const other = await t.signIn("other@x.com");
    expect((await t.request(`/workspaces/${t.ws.id}/performance`, { cookie: other.cookie })).status).toBe(404);
    const ws2 = (await (await t.request("/workspaces", { method: "POST", cookie: other.cookie, body: json({ name: "Other" }) })).json()) as { id: string };
    expect((await t.request(`/workspaces/${ws2.id}/sites/${t.a}/performance`, { cookie: other.cookie })).status).toBe(404);
  });
});
