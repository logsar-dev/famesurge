import type { Brief } from "@famesurge/shared";

export interface SiteContext {
  name: string;
  url: string;
  niche: string | null;
  voice: { tone?: string; audience?: string; notes?: string } | null;
}

export interface LinkCandidate {
  url: string;
  topic: string;
}

function siteBlock(site: SiteContext): string {
  const v = site.voice ?? {};
  return [
    `Site: ${site.name} (${site.url})`,
    site.niche ? `Niche: ${site.niche}` : null,
    v.tone ? `Tone of voice: ${v.tone}` : null,
    v.audience ? `Readers: ${v.audience}` : null,
    v.notes ? `House rules from the editor:\n${v.notes}` : null,
  ]
    .filter(Boolean)
    .join("\n");
}

function briefBlock(brief: Brief, title?: string): string {
  return [
    `Target search: "${brief.keyword}"`,
    title ? `Working title: ${title}` : null,
    brief.audience ? `Audience for this article: ${brief.audience}` : null,
    brief.angle ? `Angle: ${brief.angle}` : null,
    `Length: about ${brief.wordCount ?? 1200} words`,
    brief.notes ? `Notes from the editor:\n${brief.notes}` : null,
  ]
    .filter(Boolean)
    .join("\n");
}

const COMMON_RULES = `Rules:
- Write for people first: answer the search directly, then go deeper. Plain words, short paragraphs.
- Never invent statistics, studies, quotes, prices, dates or product specifications. If a figure would help but you can't be sure of it, say it varies and explain what it depends on.
- Do not mention that you are an AI, and do not add notes to the editor inside the article.`;

export function outlinePrompt(site: SiteContext, brief: Brief, title?: string) {
  return {
    system: `You are a senior editor planning a search-focused article for a website.\n\n${siteBlock(site)}\n\n${COMMON_RULES}`,
    prompt: `${briefBlock(brief, title)}

Write an outline for this article in Markdown:
- Use "## " for each section and "### " for sub-sections. Do not use "# ".
- Under each heading, add one or two "- " bullets saying what that part covers.
- Cover what someone searching "${brief.keyword}" needs, in the order they need it.
- Include the target search, or a close variant, in at least one heading.
- Plan about ${sectionsFor(brief)} "## " sections, so each can be covered properly in about 250 words.
Reply with the outline only.`,
    maxTokens: 1500,
  };
}

/** About one "## " section per 250 words, between 3 and 10. */
export function sectionsFor(brief: Brief): number {
  return Math.min(10, Math.max(3, Math.round((brief.wordCount ?? 1200) / 250)));
}

/** Word target, the minimum we ask for, and a per-section budget based on the outline. */
export function lengthPlan(brief: Brief, outline: string) {
  const target = brief.wordCount ?? 1200;
  const sections = Math.max(1, outline.split("\n").filter((l) => /^##\s/.test(l.trim())).length || sectionsFor(brief));
  return { target, min: Math.round(target * 0.9), max: Math.round(target * 1.2), sections, perSection: Math.round((target * 0.9) / sections) };
}

export function draftPrompt(site: SiteContext, brief: Brief, outline: string, links: LinkCandidate[], title?: string) {
  const len = lengthPlan(brief, outline);
  const linkList = links.length
    ? `Pages on this site you may link to (use these exact URLs, only where genuinely relevant, 2 to 5 links in total, as Markdown links with natural anchor text):\n${links.map((l) => `- ${l.url} — about: ${l.topic}`).join("\n")}`
    : "There are no known pages on this site to link to yet, so add no internal links.";
  return {
    system: `You are an experienced writer producing a publish-ready article for a website.\n\n${siteBlock(site)}\n\n${COMMON_RULES}
- Never link to a page on this site that is not in the list you are given. Do not add links to other websites.`,
    prompt: `${briefBlock(brief, title)}

Outline to follow (you may improve the wording, but keep its structure):
${outline.trim() || "(No outline: plan a sensible structure yourself.)"}

${linkList}

Start your reply with exactly this block, filled in:
---
title: <a title of 30 to 60 characters that includes the target search or a close variant>
meta: <a meta description of 120 to 160 characters that includes the target search>
slug: <a short URL slug in lowercase-with-hyphens>
---

Then write the full article in Markdown.

Length matters: the article must be between ${len.min} and ${len.max} words (not counting the block above). With ${len.sections} sections, give each one about ${len.perSection} words, plus a short introduction and conclusion. Cover each section in depth with practical detail and examples rather than stopping early; do not pad with repetition.

Format:
- Do not repeat the title as a heading. Use "## " for sections and "### " for sub-sections, never "# ".
- Mention the target search naturally in the first 100 words.
- Use lists where they make things easier to scan, and a Markdown table where comparing options side by side helps.
- End with a short, useful conclusion, not a sales pitch.`,
    // About 1.5 tokens per word, plus room for Markdown and the front matter.
    maxTokens: Math.min(12_000, Math.round(len.max * 1.6) + 800),
  };
}

/** Splits the draft's leading front matter from its Markdown body. */
export function parseDraft(text: string): { title: string; meta: string; slug: string; body: string } {
  const m = /^\s*---\s*\n([\s\S]*?)\n---\s*\n?/.exec(text);
  if (!m) return { title: "", meta: "", slug: "", body: text.trim() };
  const fields: Record<string, string> = {};
  for (const line of (m[1] ?? "").split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) fields[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim().replace(/^["']|["']$/g, "");
  }
  return { title: fields.title ?? "", meta: fields.meta ?? "", slug: fields.slug ?? "", body: text.slice(m[0].length).trim() };
}
