import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { schema } from "@famesurge/db";
import type { PostResponse, StreamEvent, VersionSummary, IdeaResponse } from "@famesurge/shared";
import { env as baseEnv, setup } from "./helpers";
import { DAILY_AI_LIMIT, today } from "../src/lib/usage";
import { parseDraft } from "../src/lib/prompts";

const json = (d: unknown) => JSON.stringify(d);

/** A fake Anthropic Messages API that streams `text` in small chunks as server-sent events. */
function fakeClaude(text: string, opts: { status?: number; failMidway?: boolean } = {}) {
  const requests: Array<{ system: string; prompt: string; model: string; key: string | null }> = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).includes("api.anthropic.com")) return new Response("unexpected", { status: 500 });
    const body = JSON.parse(String(init?.body)) as { system: string; model: string; messages: Array<{ content: string }> };
    requests.push({ system: body.system, prompt: body.messages[0]!.content, model: body.model, key: new Headers(init?.headers).get("x-api-key") });
    if (opts.status) return Response.json({ error: { message: "nope" } }, { status: opts.status });
    const chunks = text.match(/[\s\S]{1,40}/g) ?? [];
    const events = [
      { type: "message_start", message: { usage: { input_tokens: 321, output_tokens: 1 } } },
      ...chunks.map((t) => ({ type: "content_block_delta", delta: { type: "text_delta", text: t } })),
      ...(opts.failMidway ? [{ type: "error", error: { message: "overloaded" } }] : []),
      { type: "message_delta", usage: { output_tokens: 654 } },
      { type: "message_stop" },
    ];
    const sse = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
    return new Response(sse, { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  return { fetcher, requests };
}

const DRAFT = `---
title: How to Repot a Snake Plant Without Hurting It
meta: Learn how to repot a snake plant step by step: when to do it, the right pot and soil, and how to keep the roots healthy afterwards.
slug: repot-snake-plant-guide
---

Repotting a snake plant is easy once you know the signs.

## When to repot a snake plant

Every two years. See our [care guide](https://greenthumb.ng/snake-plant-care).

<script>alert(1)</script>

## Steps

1. Water a day before.
2. Lift gently.`;

async function withPost(claude = fakeClaude(DRAFT), withKey = true) {
  const t = setup(claude.fetcher);
  if (withKey) t.env.LLM_API_KEY = "sk-test";
  t.env.LLM_MODEL = "claude-test";
  const owner = await t.signIn("owner@x.com");
  const ws = (await (await t.request("/workspaces", { method: "POST", cookie: owner.cookie, body: json({ name: "Acme" }) })).json()) as { id: string };
  const site = (await (
    await t.request(`/workspaces/${ws.id}/sites`, {
      method: "POST",
      cookie: owner.cookie,
      body: json({ name: "Green Thumb", url: "https://greenthumb.ng", niche: "Indoor gardening", voiceProfile: { tone: "Warm and practical", notes: "Use metric units." } }),
    })
  ).json()) as { id: string };
  const base = `/workspaces/${ws.id}/sites/${site.id}/posts`;
  const created = await t.request(base, { method: "POST", cookie: owner.cookie, body: json({ brief: { keyword: "repot snake plant", wordCount: 900, angle: "For apartments" } }) });
  expect(created.status).toBe(201);
  const post = (await created.json()) as PostResponse;
  return { ...t, claude, owner, ws, site, base, post };
}

async function readStream(res: Response): Promise<StreamEvent[]> {
  const text = await res.text();
  return text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as StreamEvent);
}

describe("posts", () => {
  it("creates a post with a slug from the keyword and lists it", async () => {
    const t = await withPost();
    expect(t.post.slug).toBe("repot-snake-plant");
    expect(t.post.status).toBe("draft");
    const list = (await (await t.request(t.base, { cookie: t.owner.cookie })).json()) as Array<{ keyword: string }>;
    expect(list.map((p) => p.keyword)).toEqual(["repot snake plant"]);
  });

  it("validates edits and keeps publishing for editors", async () => {
    const t = await withPost();
    const bad = await t.request(`${t.base}/${t.post.id}`, { method: "PATCH", cookie: t.owner.cookie, body: json({ slug: "Not A Slug" }) });
    expect(bad.status).toBe(400);
    const writer = await t.signIn("writer@x.com");
    await t.request(`/workspaces/${t.ws.id}/members`, { method: "POST", cookie: t.owner.cookie, body: json({ email: "writer@x.com", role: "writer" }) });
    expect((await t.request(`${t.base}/${t.post.id}`, { method: "PATCH", cookie: writer.cookie, body: json({ title: "Mine" }) })).status).toBe(200);
    expect((await t.request(`${t.base}/${t.post.id}`, { method: "PATCH", cookie: writer.cookie, body: json({ status: "published" }) })).status).toBe(400);
    expect((await t.request(`${t.base}/${t.post.id}/publish`, { method: "POST", cookie: writer.cookie })).status).toBe(403);
    const viewer = await t.signIn("viewer@x.com");
    await t.request(`/workspaces/${t.ws.id}/members`, { method: "POST", cookie: t.owner.cookie, body: json({ email: "viewer@x.com", role: "viewer" }) });
    expect((await t.request(`${t.base}/${t.post.id}`, { cookie: viewer.cookie })).status).toBe(200);
    expect((await t.request(`${t.base}/${t.post.id}`, { method: "PATCH", cookie: viewer.cookie, body: json({ title: "x" }) })).status).toBe(403);
  });

  it("keeps posts inside their site and workspace", async () => {
    const t = await withPost();
    const other = await t.signIn("other@x.com");
    const ws2 = (await (await t.request("/workspaces", { method: "POST", cookie: other.cookie, body: json({ name: "O" }) })).json()) as { id: string };
    expect((await t.request(`/workspaces/${ws2.id}/sites/${t.site.id}/posts/${t.post.id}`, { cookie: other.cookie })).status).toBe(404);
  });
});

describe("AI outline and draft", () => {
  it("streams an outline and saves it", async () => {
    const outline = "## When to repot\n- Signs it needs a bigger pot\n## Steps\n- Pot, soil, roots";
    const t = await withPost(fakeClaude(outline));
    const res = await t.request(`${t.base}/${t.post.id}/outline`, { method: "POST", cookie: t.owner.cookie });
    expect(res.headers.get("content-type")).toContain("ndjson");
    const events = await readStream(res);
    expect(events.filter((e) => "t" in e).map((e) => (e as { t: string }).t).join("")).toBe(outline);
    expect(events.at(-1)).toEqual({ done: true });
    const post = (await (await t.request(`${t.base}/${t.post.id}`, { cookie: t.owner.cookie })).json()) as PostResponse;
    expect(post.outline).toBe(outline);
    const req = t.claude.requests[0]!;
    expect(req.model).toBe("claude-test");
    expect(req.key).toBe("sk-test");
    expect(req.system).toContain("Warm and practical");
    expect(req.system).toContain("Use metric units.");
    expect(req.prompt).toContain('"repot snake plant"');
  });

  it("streams a draft, fills title, meta and content, renders safe HTML and saves a version", async () => {
    const t = await withPost();
    // Give the site a page in Search Console so it's offered for internal links.
    await t.db.insert(schema.gscTotals).values({ siteId: t.site.id, date: "2026-12-08", clicks: 1, impressions: 10, ctr: 0.1, position: 5, fetchedAt: 0 });
    await t.db.insert(schema.gscRows).values({ siteId: t.site.id, date: "2026-12-08", page: "https://greenthumb.ng/snake-plant-care", query: "snake plant care", clicks: 1, impressions: 10, position: 5 });

    const events = await readStream(await t.request(`${t.base}/${t.post.id}/draft`, { method: "POST", cookie: t.owner.cookie }));
    const done = events.at(-1) as { done: true; versionId: string };
    expect(done.done).toBe(true);
    expect(t.claude.requests[0]!.prompt).toContain("https://greenthumb.ng/snake-plant-care — about: snake plant care");

    const post = (await (await t.request(`${t.base}/${t.post.id}`, { cookie: t.owner.cookie })).json()) as PostResponse;
    expect(post.title).toBe("How to Repot a Snake Plant Without Hurting It");
    expect(post.metaDescription).toMatch(/^Learn how to repot/);
    expect(post.slug).toBe("repot-snake-plant"); // an existing slug is kept
    expect(post.content).toContain("<h2>When to repot a snake plant</h2>");
    expect(post.content).toContain('<a href="https://greenthumb.ng/snake-plant-care">care guide</a>');
    expect(post.content).not.toContain("<script>");
    expect(post.content).not.toContain("---");

    const versions = (await (await t.request(`${t.base}/${t.post.id}/versions`, { cookie: t.owner.cookie })).json()) as VersionSummary[];
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ id: done.versionId, source: "ai_draft" });

    const usage = await t.db.select().from(schema.aiUsage);
    expect(usage[0]).toMatchObject({ day: today(), generations: 1, inputTokens: 321, outputTokens: 654 });
  });

  it("keeps the writer's title and saves their text before redrafting", async () => {
    const t = await withPost();
    await t.request(`${t.base}/${t.post.id}`, { method: "PATCH", cookie: t.owner.cookie, body: json({ title: "My own title", content: "<p>My first attempt</p>" }) });
    await readStream(await t.request(`${t.base}/${t.post.id}/draft`, { method: "POST", cookie: t.owner.cookie }));
    const post = (await (await t.request(`${t.base}/${t.post.id}`, { cookie: t.owner.cookie })).json()) as PostResponse;
    expect(post.title).toBe("My own title");
    const versions = (await (await t.request(`${t.base}/${t.post.id}/versions`, { cookie: t.owner.cookie })).json()) as VersionSummary[];
    expect(versions.map((v) => v.source).sort()).toEqual(["ai_draft", "manual"]);

    // Restore the hand-written version. The AI draft is already the newest version, so nothing is duplicated.
    const manual = versions.find((v) => v.source === "manual")!;
    const restored = (await (await t.request(`${t.base}/${t.post.id}/versions/${manual.id}/restore`, { method: "POST", cookie: t.owner.cookie })).json()) as PostResponse;
    expect(restored.content).toBe("<p>My first attempt</p>");
    const after = (await (await t.request(`${t.base}/${t.post.id}/versions`, { cookie: t.owner.cookie })).json()) as VersionSummary[];
    expect(after).toHaveLength(2);

    // Edit, then restore the AI draft: the unsaved edit is kept as a "restore" version first.
    await t.request(`${t.base}/${t.post.id}`, { method: "PATCH", cookie: t.owner.cookie, body: json({ content: "<p>Edited after restoring</p>" }) });
    const ai = after.find((v) => v.source === "ai_draft")!;
    await t.request(`${t.base}/${t.post.id}/versions/${ai.id}/restore`, { method: "POST", cookie: t.owner.cookie });
    const last = (await (await t.request(`${t.base}/${t.post.id}/versions`, { cookie: t.owner.cookie })).json()) as VersionSummary[];
    expect(last).toHaveLength(3);
    expect(last.some((v) => v.source === "restore")).toBe(true);
  });

  it("saving a version twice without changes stores it once", async () => {
    const t = await withPost();
    await t.request(`${t.base}/${t.post.id}`, { method: "PATCH", cookie: t.owner.cookie, body: json({ content: "<p>Hello</p>" }) });
    expect(((await (await t.request(`${t.base}/${t.post.id}/versions`, { method: "POST", cookie: t.owner.cookie })).json()) as { saved: boolean }).saved).toBe(true);
    expect(((await (await t.request(`${t.base}/${t.post.id}/versions`, { method: "POST", cookie: t.owner.cookie })).json()) as { saved: boolean }).saved).toBe(false);
  });

  it("reports AI errors in the stream and gives the generation back", async () => {
    const t = await withPost(fakeClaude("", { status: 529 }));
    const events = await readStream(await t.request(`${t.base}/${t.post.id}/outline`, { method: "POST", cookie: t.owner.cookie }));
    expect(events).toEqual([{ error: "The AI service is busy. Try again in a minute." }]);
    const usage = await t.db.select().from(schema.aiUsage);
    expect(usage[0]!.generations).toBe(0);
  });

  it("stops a stream that fails midway without saving", async () => {
    const t = await withPost(fakeClaude("## Partial", { failMidway: true }));
    const events = await readStream(await t.request(`${t.base}/${t.post.id}/outline`, { method: "POST", cookie: t.owner.cookie }));
    expect(events.at(-1)).toEqual({ error: "AI service error: overloaded" });
    const [post] = await t.db.select().from(schema.posts).where(eq(schema.posts.id, t.post.id));
    expect(post!.outline).toBe("");
  });

  it("enforces the daily limit", async () => {
    const t = await withPost();
    await t.db.insert(schema.aiUsage).values({ workspaceId: t.ws.id, day: today(), generations: DAILY_AI_LIMIT });
    const res = await t.request(`${t.base}/${t.post.id}/outline`, { method: "POST", cookie: t.owner.cookie });
    expect(res.status).toBe(429);
    const u = (await (await t.request(`/workspaces/${t.ws.id}/ai-usage`, { cookie: t.owner.cookie })).json()) as { used: number; limit: number };
    expect(u).toMatchObject({ used: DAILY_AI_LIMIT, limit: DAILY_AI_LIMIT, images: 0 });
  });

  it("explains when no API key is configured", async () => {
    const t = await withPost(fakeClaude(""), false);
    expect(baseEnv.LLM_API_KEY).toBeUndefined();
    const res = await t.request(`${t.base}/${t.post.id}/draft`, { method: "POST", cookie: t.owner.cookie });
    expect(res.status).toBe(503);
  });

  it("viewers can't start a generation", async () => {
    const t = await withPost();
    const viewer = await t.signIn("viewer@x.com");
    await t.request(`/workspaces/${t.ws.id}/members`, { method: "POST", cookie: t.owner.cookie, body: json({ email: "viewer@x.com", role: "viewer" }) });
    expect((await t.request(`${t.base}/${t.post.id}/outline`, { method: "POST", cookie: viewer.cookie })).status).toBe(403);
    expect(t.claude.requests).toHaveLength(0);
  });
});

describe("ideas and parsing", () => {
  it("suggests searches the site shows for outside the top results", async () => {
    const t = await withPost();
    const add = (query: string, page: string, impressions: number, position: number) =>
      t.db.insert(schema.gscRows).values({ siteId: t.site.id, date: "2026-12-08", page, query, clicks: 0, impressions, position });
    await t.db.insert(schema.gscTotals).values({ siteId: t.site.id, date: "2026-12-08", clicks: 0, impressions: 1, ctr: 0, position: 1, fetchedAt: 0 });
    await add("snake plant soil", "https://greenthumb.ng/a", 50, 12);
    await add("snake plant soil", "https://greenthumb.ng/b", 5, 20);
    await add("already top", "https://greenthumb.ng/c", 80, 2);
    await add("too few", "https://greenthumb.ng/d", 3, 15);
    await add("greenthumb tips", "https://greenthumb.ng/", 90, 9);
    await add("green thumb blog", "https://greenthumb.ng/", 90, 9);
    const ideas = (await (await t.request(`/workspaces/${t.ws.id}/sites/${t.site.id}/ideas`, { cookie: t.owner.cookie })).json()) as IdeaResponse[];
    expect(ideas.map((i) => i.query)).toEqual(["snake plant soil"]);
    expect(ideas[0]!.page).toBe("https://greenthumb.ng/a");
    expect(ideas[0]!.position).toBeCloseTo((50 * 12 + 5 * 20) / 55, 6);
  });

  it("parses draft front matter and tolerates its absence", () => {
    expect(parseDraft(DRAFT)).toMatchObject({ title: "How to Repot a Snake Plant Without Hurting It", slug: "repot-snake-plant-guide" });
    expect(parseDraft("## Just body")).toEqual({ title: "", meta: "", slug: "", body: "## Just body" });
  });
});

import { draftPrompt, lengthPlan, outlinePrompt } from "../src/lib/prompts";
import { markdownToHtml } from "../src/lib/markdown";

describe("length and tables", () => {
  const site = { name: "Green Thumb", url: "https://greenthumb.ng", niche: null, voice: null };
  const outline = "## One\n- a\n## Two\n- b\n### Sub\n## Three\n## Four";

  it("budgets words per section from the outline", () => {
    expect(lengthPlan({ keyword: "x", wordCount: 1200 }, outline)).toEqual({ target: 1200, min: 1080, max: 1440, sections: 4, perSection: 270 });
    const p = draftPrompt(site, { keyword: "x", wordCount: 1200 }, outline, []);
    expect(p.prompt).toContain("between 1080 and 1440 words");
    expect(p.prompt).toContain("give each one about 270 words");
    expect(p.maxTokens).toBe(Math.round(1440 * 1.6) + 800);
  });

  it("plans more sections for longer articles", () => {
    expect(outlinePrompt(site, { keyword: "x", wordCount: 2500 }).prompt).toContain('about 10 "## " sections');
    expect(outlinePrompt(site, { keyword: "x", wordCount: 600 }).prompt).toContain('about 3 "## " sections');
  });

  it("keeps Markdown tables as HTML tables", () => {
    const html = markdownToHtml("| Pot | Best for |\n|---|---|\n| Terracotta | Drying out fast |");
    expect(html).toContain("<table>");
    expect(html).toContain("<th>Pot</th>");
    expect(html).toContain("<td>Terracotta</td>");
  });
});
