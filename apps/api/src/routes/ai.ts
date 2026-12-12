import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { and, asc, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { schema } from "@famesurge/db";
import {
  MAX_AI_PROMPTS,
  addAiPromptsSchema,
  aiSettingsSchema,
  type AiAnswer,
  type AiEngineId,
  type AiPromptRow,
  type AiVisibilityResponse,
  type LlmsTxtResponse,
} from "@famesurge/shared";
import { z } from "zod";
import type { AppEnv } from "../env";
import { audit } from "../lib/audit";
import { newId } from "../lib/crypto";
import { body, iso, requirePermission } from "../lib/http";
import { aiEnabled, latestChecks, nextRunAt, queueSite, spentSince } from "../lib/aivisibility";
import { ask, jsonIn } from "../lib/ask";
import { buildLlmsTxt } from "../lib/llmstxt";
import { rangeEnding, newestDate, topQueries } from "../lib/performance";

/** Mounted at /workspaces/:workspaceId/sites/:siteId. */
export const aiRoutes = new Hono<AppEnv>();

async function site(c: Context<AppEnv>) {
  const [s] = await c
    .get("db")
    .select()
    .from(schema.sites)
    .where(and(eq(schema.sites.id, c.req.param("siteId") ?? ""), eq(schema.sites.workspaceId, c.get("workspaceId"))))
    .limit(1);
  if (!s) throw new HTTPException(404, { message: "Site not found" });
  return s;
}

const monthStart = (now = Date.now()) => Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1);

// --- AI visibility ----------------------------------------------------------

aiRoutes.get("/ai-visibility", async (c) => {
  const s = await site(c);
  const db = c.get("db");
  const [settings] = await db.select().from(schema.aiSettings).where(eq(schema.aiSettings.siteId, s.id)).limit(1);
  const prompts = await db.select().from(schema.aiPrompts).where(eq(schema.aiPrompts.siteId, s.id)).orderBy(asc(schema.aiPrompts.createdAt));
  const checks = await latestChecks(db, prompts.map((p) => p.id), Date.now() - 70 * 86_400_000);
  const rows: AiPromptRow[] = prompts.map((p) => {
    const mine = checks.filter((x) => x.promptId === p.id);
    const answers: AiAnswer[] = [];
    const before: AiPromptRow["before"] = {};
    for (const engine of new Set(mine.map((x) => x.engine))) {
      const runs = mine.filter((x) => x.engine === engine); // newest first
      const last = runs[0]!;
      answers.push({ engine: engine as AiEngineId, date: last.date, mentioned: last.mentioned, cited: last.cited, citedUrls: last.citedUrls, competitors: last.competitors, sources: last.sources, answer: last.answer, error: last.error });
      const prev = runs.find((r) => r.date !== last.date && !r.error);
      if (prev) before[engine as AiEngineId] = prev.cited;
    }
    return { id: p.id, prompt: p.prompt, answers, before };
  });

  // Google AI Overviews, from the latest daily rank check of each tracked search.
  const kws = await db.select().from(schema.trackedKeywords).where(eq(schema.trackedKeywords.siteId, s.id));
  const recent = kws.length
    ? await db
        .select()
        .from(schema.rankChecks)
        .where(and(inArray(schema.rankChecks.keywordId, kws.map((k) => k.id)), gte(schema.rankChecks.date, new Date(Date.now() - 8 * 86_400_000).toISOString().slice(0, 10))))
        .orderBy(desc(schema.rankChecks.date))
    : [];
  const latest = kws.map((k) => ({ k, check: recent.find((r) => r.keywordId === k.id) })).filter((x) => x.check);
  const shown = latest.filter((x) => x.check!.aio?.shown);
  const res: AiVisibilityResponse = {
    enabled: aiEnabled(c.env),
    settings: { engines: (settings?.engines ?? ["chat_gpt", "perplexity"]) as AiEngineId[], brand: settings?.brand ?? s.name, country: settings?.country ?? null },
    lastRunAt: settings?.lastRunAt ? iso(settings.lastRunAt) : null,
    nextRunAt: settings?.lastRunAt && prompts.length ? iso(nextRunAt(settings.lastRunAt)!) : null,
    spentThisMonth: Math.round((await spentSince(db, s.id, monthStart())) * 100) / 100,
    prompts: rows,
    overview: {
      tracked: latest.length,
      shown: shown.length,
      cited: shown.filter((x) => x.check!.aio!.url).length,
      rows: shown.map((x) => ({ keyword: x.k.keyword, cited: !!x.check!.aio!.url, url: x.check!.aio!.url, competitors: x.check!.aio!.competitors, date: x.check!.date })),
    },
  };
  return c.json(res);
});

aiRoutes.put("/ai-visibility/settings", async (c) => {
  requirePermission(c, "sites.manage");
  const input = await body(c, aiSettingsSchema);
  const s = await site(c);
  const now = Date.now();
  const set = { engines: [...new Set(input.engines)], brand: input.brand?.trim() || null, country: input.country ?? null, updatedAt: now };
  await c.get("db").insert(schema.aiSettings).values({ siteId: s.id, ...set }).onConflictDoUpdate({ target: schema.aiSettings.siteId, set });
  return c.json({ ok: true });
});

aiRoutes.post("/ai-visibility/prompts", async (c) => {
  requirePermission(c, "posts.write");
  const input = await body(c, addAiPromptsSchema);
  const s = await site(c);
  const db = c.get("db");
  const [{ n } = { n: 0 }] = await db.select({ n: sql<number>`count(*)` }).from(schema.aiPrompts).where(eq(schema.aiPrompts.siteId, s.id));
  const unique = [...new Set(input.prompts.map((p) => p.replace(/\s+/g, " ")))];
  if (Number(n) + unique.length > MAX_AI_PROMPTS) throw new HTTPException(400, { message: `A site can track up to ${MAX_AI_PROMPTS} questions; this would make ${Number(n) + unique.length}.` });
  for (const prompt of unique) await db.insert(schema.aiPrompts).values({ id: newId(), siteId: s.id, prompt, createdAt: Date.now() }).onConflictDoNothing();
  await audit(db, c.get("workspaceId"), c.get("user").id, "ai.prompts_added", `Added ${unique.length} AI visibility question${unique.length > 1 ? "s" : ""} for ${s.name}`);
  return c.json({ ok: true }, 201);
});

aiRoutes.delete("/ai-visibility/prompts/:promptId", async (c) => {
  requirePermission(c, "posts.write");
  const s = await site(c);
  await c.get("db").delete(schema.aiPrompts).where(and(eq(schema.aiPrompts.id, c.req.param("promptId")), eq(schema.aiPrompts.siteId, s.id)));
  return c.json({ ok: true });
});

/** Questions a reader might ask an AI assistant, drafted from the site's top searches. One AI generation. */
aiRoutes.post("/ai-visibility/suggest", async (c) => {
  requirePermission(c, "posts.write");
  const s = await site(c);
  const db = c.get("db");
  const end = await newestDate(db, [s.id]);
  const queries = end ? (await topQueries(db, s.id, rangeEnding(end, 28), 25)).map((q) => q.key) : [];
  const existing = (await db.select({ p: schema.aiPrompts.prompt }).from(schema.aiPrompts).where(eq(schema.aiPrompts.siteId, s.id))).map((r) => r.p);
  const text = await ask(c, {
    system: "You help website owners see whether AI assistants recommend them. You write the questions real people type into ChatGPT or Perplexity.",
    prompt: `Site: ${s.name} (${s.url})${s.niche ? `, about ${s.niche}` : ""}.
${queries.length ? `Searches it gets Google traffic for: ${queries.map((q) => `"${q}"`).join(", ")}.` : "No search data yet."}
${existing.length ? `Already tracked (don't repeat): ${existing.map((q) => `"${q}"`).join(", ")}.` : ""}

Write 8 questions a person might ask an AI assistant where a good answer could recommend or cite this site. Write them as full, natural questions (8 to 20 words), mixing "best …" recommendations, how-to questions and comparisons. Don't name the site.

Reply with a JSON array of strings only.`,
  });
  const list = (jsonIn<unknown[]>(text, "[") ?? []).filter((x): x is string => typeof x === "string" && x.trim().length >= 8).map((x) => x.trim().slice(0, 300));
  if (!list.length) throw new HTTPException(502, { message: "The AI reply couldn't be read. Try again." });
  return c.json({ prompts: list.slice(0, 8) });
});

aiRoutes.post("/ai-visibility/run", async (c) => {
  requirePermission(c, "sites.manage");
  const s = await site(c);
  const db = c.get("db");
  if (!aiEnabled(c.env)) throw new HTTPException(409, { message: "AI checks start once DataForSEO is connected." });
  const [settings] = await db.select().from(schema.aiSettings).where(eq(schema.aiSettings.siteId, s.id)).limit(1);
  if (settings?.lastRunAt && Date.now() - settings.lastRunAt < 86_400_000) throw new HTTPException(409, { message: "These questions were checked in the last 24 hours. Answers are on their way." });
  const n = await queueSite(c.env, db, s.id);
  if (!n) throw new HTTPException(400, { message: "Add a question first." });
  await audit(db, c.get("workspaceId"), c.get("user").id, "ai.run", `Checked ${n} AI visibility question${n > 1 ? "s" : ""} for ${s.name}`);
  return c.json({ queued: n });
});

// --- llms.txt ---------------------------------------------------------------

aiRoutes.get("/llms-txt", async (c) => {
  const s = await site(c);
  const db = c.get("db");
  const [settings] = await db.select().from(schema.aiSettings).where(eq(schema.aiSettings.siteId, s.id)).limit(1);
  const built = await buildLlmsTxt(db, s, settings?.llmsIntro ?? null);
  const res: LlmsTxtResponse = { ...built, intro: settings?.llmsIntro ?? "" };
  return c.json(res);
});

aiRoutes.put("/llms-txt", async (c) => {
  requirePermission(c, "sites.manage");
  const { intro } = await body(c, z.object({ intro: z.string().max(2000) }));
  const s = await site(c);
  const now = Date.now();
  await c
    .get("db")
    .insert(schema.aiSettings)
    .values({ siteId: s.id, llmsIntro: intro.trim() || null, updatedAt: now })
    .onConflictDoUpdate({ target: schema.aiSettings.siteId, set: { llmsIntro: intro.trim() || null, updatedAt: now } });
  return c.json({ ok: true });
});
