/**
 * AI visibility: once a week, ask ChatGPT, Perplexity and Gemini each of a site's questions through DataForSEO's
 * LLM Responses API (live mode, with web search), and record whether the answer mentions or cites the site.
 */
import { and, desc, eq, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { schema, type AiSource } from "@famesurge/db";
import { AI_ENGINES, type AiEngineId } from "@famesurge/shared";
import type { Bindings, Db } from "../env";
import { bareHost, rankingEnabled } from "./rankings";

const DFS = "https://api.dataforseo.com/v3/ai_optimization";
const WEEK = 7 * 86_400_000;
const auth = (env: Bindings) => `Basic ${btoa(`${env.DATAFORSEO_LOGIN}:${env.DATAFORSEO_PASSWORD}`)}`;
const day = (now: number) => new Date(now).toISOString().slice(0, 10);

export const aiEnabled = rankingEnabled;

function modelFor(env: Bindings, engine: AiEngineId): string {
  try {
    const custom = env.AI_ENGINE_MODELS ? (JSON.parse(env.AI_ENGINE_MODELS) as Record<string, string>) : {};
    if (typeof custom[engine] === "string") return custom[engine];
  } catch {
    /* fall back to the default */
  }
  return AI_ENGINES.find((e) => e.id === engine)!.model;
}

export interface LlmResult {
  model_name?: string;
  money_spent?: number | null;
  items?: Array<{ type: string; sections?: Array<{ type: string; text?: string | null; annotations?: Array<{ title?: string | null; url?: string | null; direct_url?: string | null; text?: string | null }> | null }> | null }> | null;
  search_results?: Array<{ title?: string | null; url?: string | null }> | null;
}

/** What one answer says about the site: mentioned by name or domain, cited as a source, and which competitors were cited. */
export function readAnswer(r: LlmResult, own: { domain: string; brand: string }, competitors: string[]) {
  const sections = (r.items ?? []).filter((i) => i.type === "message").flatMap((i) => i.sections ?? []);
  const notes = sections.flatMap((s) => s.annotations ?? []);
  const text = sections.map((s) => s.text ?? "").join("\n").trim() || notes.map((a) => a.text ?? "").join(" ").trim();
  const sources: AiSource[] = [];
  const seen = new Set<string>();
  for (const a of [...notes.map((n) => ({ title: n.title, url: n.direct_url || n.url })), ...(r.search_results ?? [])]) {
    if (!a.url || !/^https?:\/\//.test(a.url) || seen.has(a.url)) continue;
    seen.add(a.url);
    sources.push({ title: (a.title || bareHost(a.url)).slice(0, 200), url: a.url });
  }
  const citedUrls = sources.map((s) => s.url).filter((u) => bareHost(u) === own.domain || bareHost(u).endsWith(`.${own.domain}`));
  const lower = text.toLowerCase();
  const mentioned = !!(own.brand && lower.includes(own.brand.toLowerCase())) || lower.includes(own.domain);
  return {
    answer: text.slice(0, 1500),
    sources: sources.slice(0, 12),
    citedUrls,
    cited: citedUrls.length > 0,
    mentioned: mentioned || citedUrls.length > 0,
    competitors: competitors.filter((c) => sources.some((s) => bareHost(s.url) === c) || lower.includes(c)),
    cost: Number(r.money_spent ?? 0) + 0.0006,
  };
}

/** Asks one question of every engine the site uses. Runs in the queue; each live call can take up to two minutes. */
export async function checkPrompt(env: Bindings, db: Db, promptId: string, fetcher: typeof fetch = (...a) => fetch(...a), now = Date.now(), only?: string) {
  if (!aiEnabled(env)) return 0;
  const [row] = await db
    .select({ prompt: schema.aiPrompts, site: schema.sites, settings: schema.aiSettings })
    .from(schema.aiPrompts)
    .innerJoin(schema.sites, eq(schema.sites.id, schema.aiPrompts.siteId))
    .leftJoin(schema.aiSettings, eq(schema.aiSettings.siteId, schema.aiPrompts.siteId))
    .where(eq(schema.aiPrompts.id, promptId))
    .limit(1);
  if (!row) return 0;
  const engines = ((row.settings?.engines ?? ["chat_gpt", "perplexity"]) as AiEngineId[]).filter((e) => !only || e === only);
  const comps = (await db.select({ domain: schema.competitors.domain }).from(schema.competitors).where(eq(schema.competitors.siteId, row.site.id))).map((c) => c.domain);
  const own = { domain: bareHost(row.site.url), brand: row.settings?.brand?.trim() || row.site.name };
  const date = day(now);
  let n = 0;
  for (const engine of engines) {
    const done = await db
      .select({ d: schema.aiChecks.date })
      .from(schema.aiChecks)
      .where(and(eq(schema.aiChecks.promptId, promptId), eq(schema.aiChecks.engine, engine), eq(schema.aiChecks.date, date), isNull(schema.aiChecks.error)))
      .limit(1);
    if (done[0]) continue;
    const task: Record<string, unknown> = { user_prompt: row.prompt.prompt.slice(0, 500), model_name: modelFor(env, engine), web_search: true, max_output_tokens: 1200, tag: `${promptId}|${engine}` };
    if (row.settings?.country && engine !== "gemini") task.web_search_country_iso_code = row.settings.country;
    let values: Partial<typeof schema.aiChecks.$inferInsert>;
    try {
      const res = await fetcher(`${DFS}/${engine}/llm_responses/live`, {
        method: "POST",
        headers: { authorization: auth(env), "content-type": "application/json" },
        body: JSON.stringify([task]),
      });
      const body = (await res.json().catch(() => ({}))) as { status_code?: number; status_message?: string; tasks?: Array<{ status_code: number; status_message?: string; result?: LlmResult[] | null }> };
      const t = body.tasks?.[0];
      if (!res.ok || !t || t.status_code !== 20000 || !t.result?.[0]) throw new Error(t?.status_message || body.status_message || `HTTP ${res.status}`);
      values = { ...readAnswer(t.result[0], own, comps), error: null };
    } catch (err) {
      values = { error: `Couldn't get an answer: ${err instanceof Error ? err.message : "unknown error"}`.slice(0, 300) };
    }
    const full = { promptId, date, engine, checkedAt: now, ...values };
    await db.insert(schema.aiChecks).values(full).onConflictDoUpdate({ target: [schema.aiChecks.promptId, schema.aiChecks.date, schema.aiChecks.engine], set: full });
    n++;
  }
  return n;
}

/** Daily: queue every question of sites whose last run was a week or more ago (or never). Returns how many were queued. */
export async function queueDueAiChecks(env: Bindings, db: Db, now = Date.now()): Promise<number> {
  if (!aiEnabled(env)) return 0;
  const sites = await db
    .selectDistinct({ siteId: schema.aiPrompts.siteId })
    .from(schema.aiPrompts)
    .leftJoin(schema.aiSettings, eq(schema.aiSettings.siteId, schema.aiPrompts.siteId))
    .where(or(isNull(schema.aiSettings.lastRunAt), lt(schema.aiSettings.lastRunAt, now - WEEK + 3_600_000)));
  let n = 0;
  for (const { siteId } of sites) n += await queueSite(env, db, siteId, now);
  return n;
}

export async function queueSite(env: Bindings, db: Db, siteId: string, now = Date.now()) {
  const prompts = await db.select({ id: schema.aiPrompts.id }).from(schema.aiPrompts).where(eq(schema.aiPrompts.siteId, siteId));
  if (!prompts.length) return 0;
  const [settings] = await db.select({ engines: schema.aiSettings.engines }).from(schema.aiSettings).where(eq(schema.aiSettings.siteId, siteId)).limit(1);
  const engines = settings?.engines ?? ["chat_gpt", "perplexity"];
  const msgs = prompts.flatMap((p) => engines.map((aiEngine) => ({ body: { siteId, date: "", aiPromptId: p.id, aiEngine } })));
  for (let i = 0; i < msgs.length; i += 100) await env.GSC_QUEUE.sendBatch(msgs.slice(i, i + 100));
  await db
    .insert(schema.aiSettings)
    .values({ siteId, lastRunAt: now, updatedAt: now })
    .onConflictDoUpdate({ target: schema.aiSettings.siteId, set: { lastRunAt: now } });
  return prompts.length;
}

export const nextRunAt = (lastRunAt: number | null) => (lastRunAt ? lastRunAt + WEEK : null);

/** The latest two runs of each prompt (per engine). */
export async function latestChecks(db: Db, promptIds: string[], since: number) {
  if (!promptIds.length) return [];
  return db
    .select()
    .from(schema.aiChecks)
    .where(and(inArray(schema.aiChecks.promptId, promptIds), gte(schema.aiChecks.checkedAt, since)))
    .orderBy(desc(schema.aiChecks.date));
}

export async function spentSince(db: Db, siteId: string, since: number) {
  const [r] = await db
    .select({ cost: sql<number>`coalesce(sum(${schema.aiChecks.cost}), 0)` })
    .from(schema.aiChecks)
    .innerJoin(schema.aiPrompts, eq(schema.aiPrompts.id, schema.aiChecks.promptId))
    .where(and(eq(schema.aiPrompts.siteId, siteId), gte(schema.aiChecks.checkedAt, since)));
  return Number(r?.cost ?? 0);
}
