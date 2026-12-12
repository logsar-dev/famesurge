import { and, desc, eq } from "drizzle-orm";
import { schema } from "@famesurge/db";
import type { Db } from "../env";

type Site = typeof schema.sites.$inferSelect;

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const md = (s: string) => oneLine(s).replace(/([[\]])/g, "\\$1");

/**
 * An llms.txt file (llmstxt.org) for a site: a title, a one-line summary, an optional introduction,
 * and the site's published articles grouped by their first category.
 */
export async function buildLlmsTxt(db: Db, site: Site, intro: string | null) {
  const posts = await db
    .select()
    .from(schema.posts)
    .where(and(eq(schema.posts.siteId, site.id), eq(schema.posts.status, "published")))
    .orderBy(desc(schema.posts.publishedAt))
    .limit(500);
  const withUrl = posts.filter((p) => p.liveUrl && /^https?:\/\//.test(p.liveUrl));
  const groups = new Map<string, typeof withUrl>();
  for (const p of withUrl) {
    const g = (p.published?.categories ?? p.categories)[0]?.trim() || "Articles";
    groups.set(g, [...(groups.get(g) ?? []), p]);
  }
  const lines = [`# ${oneLine(site.name)}`, ""];
  lines.push(`> ${oneLine(site.niche ? `${site.name} publishes articles about ${site.niche}.` : `Articles from ${site.name}.`)} Website: ${site.url}`, "");
  if (intro?.trim()) lines.push(intro.trim(), "");
  const ordered = [...groups.entries()].sort((a, b) => (a[0] === "Articles" ? 1 : b[0] === "Articles" ? -1 : b[1].length - a[1].length));
  for (const [name, list] of ordered) {
    lines.push(`## ${oneLine(name)}`, "");
    for (const p of list) {
      const title = p.published?.title || p.title;
      const desc = oneLine(p.published?.metaDescription || p.metaDescription);
      lines.push(`- [${md(title)}](${p.liveUrl})${desc ? `: ${desc}` : ""}`);
    }
    lines.push("");
  }
  if (!withUrl.length) lines.push("## Articles", "", "- No published articles yet.", "");
  return { text: lines.join("\n").trimEnd() + "\n", articles: withUrl.length, missingUrls: posts.length - withUrl.length };
}
