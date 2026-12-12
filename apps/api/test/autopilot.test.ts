import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { schema } from "@famesurge/db";
import type { AutopilotResponse, PostResponse, SiteResponse } from "@famesurge/shared";
import { fakeServices, setup } from "./helpers";
import { nextSlot, plan, queueDueAutopilot, writeForSlot, zonedTime } from "../src/lib/autopilot";
import { runScheduled } from "../src/lib/golive";

const json = (d: unknown) => JSON.stringify(d);
const DRAFT = `---
title: How to Repot a Snake Plant Without Hurting It
meta: Learn how to repot a snake plant step by step: when to do it, the right pot and soil, and how to keep the roots healthy afterwards.
slug: repot-snake-plant
---

Repotting a snake plant takes about 20 minutes.

## When to repot

${"Every 2 to 3 years, or when roots push through the drainage holes and the pot starts to crack. ".repeat(30)}`;

async function world() {
  const services = fakeServices({ claude: (p) => (p.includes("Write an outline") ? "## When to repot\n- signs" : p.includes("Start your reply") ? DRAFT : '{"prompt":"a plant","alt":"A plant","filename":"plant"}') });
  const t = setup(services.fetcher);
  t.env.LLM_API_KEY = "sk-ant-test";
  t.env.IMAGE_PROVIDER = "placeholder";
  const owner = await t.signIn("owner@x.com");
  const ws = (await (await t.request("/workspaces", { method: "POST", cookie: owner.cookie, body: json({ name: "Acme" }) })).json()) as { id: string };
  const site = (await (await t.request(`/workspaces/${ws.id}/sites`, { method: "POST", cookie: owner.cookie, body: json({ name: "Green Thumb", url: "https://greenthumb.ng" }) })).json()) as SiteResponse;
  const base = `/workspaces/${ws.id}/sites/${site.id}/autopilot`;
  const settings = (over: Record<string, unknown> = {}) =>
    t.request(base, { method: "PUT", cookie: owner.cookie, body: json({ enabled: true, mode: "review", days: [1, 3, 5], time: "09:00", timezone: "Africa/Lagos", wordCount: 600, images: true, autoTopics: false, ...over }) });
  return { ...t, services, owner, ws, site, base, settings };
}

describe("Autopilot slots", () => {
  it("turns a local weekday and time into UTC, across time zones and daylight saving", () => {
    expect(new Date(zonedTime({ y: 2026, m: 12, d: 14 }, "09:00", "Africa/Lagos")).toISOString()).toBe("2026-12-14T08:00:00.000Z");
    expect(new Date(zonedTime({ y: 2026, m: 7, d: 1 }, "09:00", "Europe/London")).toISOString()).toBe("2026-07-01T08:00:00.000Z");
    expect(new Date(zonedTime({ y: 2026, m: 12, d: 1 }, "09:00", "America/New_York")).toISOString()).toBe("2026-12-01T14:00:00.000Z");
    // Friday 11 Dec 2026, 20:00 in Lagos → the next Mon/Wed/Fri 09:00 slot is Monday 14 Dec.
    const fri = Date.parse("2026-12-11T19:00:00Z");
    expect(new Date(nextSlot({ days: [1, 3, 5], time: "09:00", timezone: "Africa/Lagos" }, fri)!).toISOString()).toBe("2026-12-14T08:00:00.000Z");
    // Review mode writes two days ahead; auto mode six hours ahead.
    const p = plan({ days: [1], time: "09:00", timezone: "UTC", mode: "review", enabled: true }, fri, fri);
    expect(p.nextWriteAt! - p.nextSlotAt!).toBe(-48 * 3_600_000);
    expect(plan({ days: [1], time: "09:00", timezone: "UTC", mode: "auto", enabled: false }, fri, fri)).toEqual({ nextSlotAt: null, nextWriteAt: null });
  });
});

describe("Autopilot", () => {
  it("saves settings, queues topics, writes a draft for review, and schedules it on approval", async () => {
    const t = await world();
    const bad = await t.settings({ timezone: "Mars/Olympus" });
    expect(bad.status).toBe(400);
    const res = (await (await t.settings()).json()) as AutopilotResponse;
    expect(res.settings).toMatchObject({ enabled: true, days: [1, 3, 5], timezone: "Africa/Lagos" });
    expect(res.nextSlotAt).toBeTruthy();
    await t.request(`${t.base}/topics`, { method: "POST", cookie: t.owner.cookie, body: json({ topics: [{ keyword: "repot snake plant" }, { keyword: "snake plant soil" }] }) });

    // Due: the cron queues it once, and the queue consumer writes it.
    const [ap] = await t.db.select().from(schema.autopilot);
    expect(await queueDueAutopilot(t.env, t.db, ap!.nextWriteAt! + 1)).toBe(1);
    expect(await queueDueAutopilot(t.env, t.db, ap!.nextWriteAt! + 2)).toBe(0);
    const msg = t.sent.at(-1)! as { siteId: string; slotAt?: number; autopilot?: boolean };
    expect(msg).toMatchObject({ siteId: t.site.id, autopilot: true, slotAt: ap!.nextSlotAt });
    expect(await writeForSlot(t.env, t.db, t.site.id, msg.slotAt!, t.services.fetcher, ap!.nextWriteAt! + 5)).toBe("written");

    const [post] = await t.db.select().from(schema.posts);
    expect(post).toMatchObject({ title: "How to Repot a Snake Plant Without Hurting It", status: "ready", slug: "repot-snake-plant" });
    expect(post!.content).toContain("<h2>When to repot</h2>");
    expect(post!.featuredImageId).toBeTruthy();
    expect(t.mail.find((m) => m.subject.startsWith("Ready for review"))?.to).toBe("owner@x.com");
    const after = (await (await t.request(t.base, { cookie: t.owner.cookie })).json()) as AutopilotResponse;
    expect(after.queue.map((q) => q.keyword)).toEqual(["snake plant soil"]);
    expect(after.history[0]).toMatchObject({ keyword: "repot snake plant", status: "written", postId: post!.id });
    expect(Date.parse(after.nextSlotAt!)).toBeGreaterThan(ap!.nextSlotAt!);
    const [usage] = await t.db.select().from(schema.aiUsage);
    expect(usage!.generations).toBe(2);

    // Approve: scheduled for its slot, then published by the scheduler.
    await t.request(`${t.base}/topics/${after.history[0]!.id}/approve`, { method: "POST", cookie: t.owner.cookie });
    const [scheduled] = await t.db.select().from(schema.posts);
    expect(scheduled).toMatchObject({ status: "scheduled", scheduledAt: ap!.nextSlotAt });
    expect(await runScheduled(t.env, t.db, t.services.fetcher, ap!.nextSlotAt! + 1)).toEqual({ published: 1, failed: 0 });
  });

  it("schedules straight away in auto mode, and takes topics from Opportunities when the queue is empty", async () => {
    const t = await world();
    await t.db.insert(schema.gscRows).values({ siteId: t.site.id, date: "2026-12-01", query: "self watering pots", page: "https://greenthumb.ng/", impressions: 90, clicks: 0, position: 40 });
    await t.db.insert(schema.gscTotals).values({ siteId: t.site.id, date: "2026-12-01", clicks: 0, impressions: 0, ctr: 0, position: 0, fetchedAt: Date.now() });
    await t.settings({ mode: "auto", autoTopics: true, images: false });
    const [ap] = await t.db.select().from(schema.autopilot);
    expect(await writeForSlot(t.env, t.db, t.site.id, ap!.nextSlotAt!, t.services.fetcher)).toBe("written");
    const [post] = await t.db.select().from(schema.posts);
    expect(post).toMatchObject({ status: "scheduled", scheduledAt: ap!.nextSlotAt, featuredImageId: null });
    expect((post!.brief as { keyword: string }).keyword).toBe("self watering pots");
    const [topic] = await t.db.select().from(schema.autopilotTopics);
    expect(topic).toMatchObject({ source: "opportunity", status: "written" });
    // The next slot has nothing new to write about: it's skipped with a clear message and an email.
    const [ap2] = await t.db.select().from(schema.autopilot);
    expect(await writeForSlot(t.env, t.db, t.site.id, ap2!.nextSlotAt!, t.services.fetcher)).toBe("no-topic");
    const [ap3] = await t.db.select().from(schema.autopilot);
    expect(ap3!.lastError).toContain("No topic");
    expect(t.mail.some((m) => m.subject.startsWith("Autopilot has nothing to write"))).toBe(true);
  });

  it("marks a topic failed when the AI reply is unusable, and lets it be retried", async () => {
    const t = await world();
    t.services.prompts.length = 0;
    const broken = fakeServices({ claude: () => "sorry" });
    await t.settings({ images: false });
    await t.request(`${t.base}/topics`, { method: "POST", cookie: t.owner.cookie, body: json({ topics: [{ keyword: "repot snake plant" }] }) });
    const [ap] = await t.db.select().from(schema.autopilot);
    expect(await writeForSlot(t.env, t.db, t.site.id, ap!.nextSlotAt!, broken.fetcher)).toBe("failed");
    expect(await t.db.select().from(schema.posts)).toHaveLength(0);
    const res = (await (await t.request(t.base, { cookie: t.owner.cookie })).json()) as AutopilotResponse;
    expect(res.history[0]).toMatchObject({ status: "failed" });
    expect(res.history[0]!.error).toContain("incomplete");
    await t.request(`${t.base}/topics/${res.history[0]!.id}/retry`, { method: "POST", cookie: t.owner.cookie });
    const again = (await (await t.request(t.base, { cookie: t.owner.cookie })).json()) as AutopilotResponse;
    expect(again.queue.map((q) => q.keyword)).toEqual(["repot snake plant"]);
  });

  it("only lets people who manage the site change settings", async () => {
    const t = await world();
    const writer = await t.signIn("w@x.com");
    await t.db.insert(schema.memberships).values({ workspaceId: t.ws.id, userId: writer.id, role: "writer", createdAt: Date.now() });
    const res = await t.request(t.base, { method: "PUT", cookie: writer.cookie, body: json({ enabled: true, mode: "auto", days: [1], time: "09:00", timezone: "UTC", wordCount: 600, images: false, autoTopics: false }) });
    expect(res.status).toBe(403);
    expect((await t.request(`${t.base}/topics`, { method: "POST", cookie: writer.cookie, body: json({ topics: [{ keyword: "ideas" }] }) })).status).toBe(200);
  });
});
