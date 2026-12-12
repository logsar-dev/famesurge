import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { AppEnv } from "../env";
import { LlmError, generateText } from "./llm";
import { recordUsage, releaseGeneration, reserveGeneration } from "./usage";

/** One non-streaming Claude call from a route, counted against the workspace's daily AI generations. */
export async function ask(c: Context<AppEnv>, opts: { system: string; prompt: string; maxTokens?: number; workspaceId?: string }): Promise<string> {
  if (!c.env.LLM_API_KEY) throw new HTTPException(503, { message: "AI writing isn't set up yet: an admin needs to add LLM_API_KEY." });
  const db = c.get("db");
  const ws = opts.workspaceId ?? c.get("workspaceId");
  await reserveGeneration(db, ws);
  try {
    const r = await generateText({ apiKey: c.env.LLM_API_KEY, model: c.env.LLM_MODEL, baseUrl: c.env.LLM_BASE_URL, maxTokens: opts.maxTokens ?? 800, system: opts.system, prompt: opts.prompt }, c.get("fetcher"));
    await recordUsage(db, ws, r.usage);
    return r.text;
  } catch (err) {
    await releaseGeneration(db, ws);
    if (err instanceof LlmError) throw new HTTPException(err.status as 502 | 503, { message: err.message });
    throw err;
  }
}

/** The first JSON value of the given kind in a reply, or null. */
export function jsonIn<T>(text: string, kind: "[" | "{"): T | null {
  const close = kind === "[" ? "]" : "}";
  const a = text.indexOf(kind);
  const b = text.lastIndexOf(close);
  if (a < 0 || b <= a) return null;
  try {
    return JSON.parse(text.slice(a, b + 1)) as T;
  } catch {
    return null;
  }
}
