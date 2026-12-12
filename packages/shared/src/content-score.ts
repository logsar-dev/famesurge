import { IMAGE_SIZE_BUDGET, htmlToText, seoChecks, type Brief, type CheckStatus, type SeoCheck } from "./index";

/**
 * A 0–100 content score for the writer, in four parts: search basics, readability, how easily AI assistants can
 * quote the article (citability), and images. Every part is a list of checks with a plain-language fix.
 */
export interface ScoreGroup {
  id: "search" | "readability" | "citability" | "media";
  label: string;
  points: number;
  max: number;
  checks: SeoCheck[];
}
export interface ContentScore {
  score: number;
  grade: "Needs work" | "Getting there" | "Good" | "Excellent";
  groups: ScoreGroup[];
}

type Post = {
  title: string;
  slug: string;
  metaDescription: string;
  content: string;
  brief: Brief;
  featuredImage?: { alt: string; bytes?: number; contentType?: string } | null;
};

const credit = (s: CheckStatus) => (s === "pass" ? 1 : s === "warn" ? 0.5 : 0);
const sentencesOf = (text: string) => text.split(/(?<=[.!?])\s+(?=[A-Z0-9“"(])/).map((s) => s.trim()).filter((s) => s.split(/\s+/).length >= 3);
const wordsOf = (text: string) => text.split(/\s+/).filter(Boolean);

function blocks(html: string) {
  const out: Array<{ tag: string; text: string }> = [];
  for (const m of html.matchAll(/<(h[1-6]|p|ul|ol|table|blockquote|figure)\b[^>]*>([\s\S]*?)<\/\1>/gi)) out.push({ tag: m[1]!.toLowerCase(), text: htmlToText(m[2] ?? "") });
  return out;
}

function group(id: ScoreGroup["id"], label: string, max: number, checks: SeoCheck[]): ScoreGroup {
  const share = checks.length ? checks.reduce((n, c) => n + credit(c.status), 0) / checks.length : 0;
  return { id, label, max, points: Math.round(share * max), checks };
}

export function contentScore(post: Post, siteUrl: string): ContentScore {
  const seo = seoChecks(post, siteUrl);
  const media = seo.filter((c) => c.id === "featured" || c.id === "alt");
  const fi = post.featuredImage;
  if (fi && fi.bytes) {
    media.push(
      fi.bytes <= IMAGE_SIZE_BUDGET
        ? { id: "image-size", label: "Image file size", status: "pass", detail: `Featured image is ${Math.round(fi.bytes / 1024)} KB.` }
        : { id: "image-size", label: "Image file size", status: "warn", detail: `Featured image is ${Math.round(fi.bytes / 1024)} KB. Under ${IMAGE_SIZE_BUDGET / 1024} KB keeps the page fast.` },
    );
  }
  if (fi && fi.contentType) {
    const modern = fi.contentType === "image/webp" || fi.contentType === "image/avif";
    media.push({ id: "image-format", label: "Image format", status: modern ? "pass" : "warn", detail: modern ? "Featured image is WebP." : `Featured image is ${fi.contentType.replace("image/", "").toUpperCase()}. WebP is usually a third smaller.` });
  }
  const search = seo.filter((c) => c.id !== "featured" && c.id !== "alt");
  const html = post.content;
  const text = htmlToText(html);
  const bl = blocks(html);
  const paras = bl.filter((b) => b.tag === "p" && b.text);

  // ---------------- readability
  const read: SeoCheck[] = [];
  const add = (list: SeoCheck[], id: string, label: string, status: CheckStatus, detail: string) => list.push({ id, label, status, detail });
  const sentences = sentencesOf(text);
  const avg = sentences.length ? wordsOf(text).length / sentences.length : 0;
  if (!sentences.length) add(read, "sentences", "Sentence length", "fail", "No sentences yet.");
  else add(read, "sentences", "Sentence length", avg <= 20 ? "pass" : avg <= 26 ? "warn" : "fail", `About ${Math.round(avg)} words a sentence.${avg > 20 ? " Under 20 reads more easily." : ""}`);
  const longSentences = sentences.filter((s) => wordsOf(s).length > 35).length;
  if (sentences.length) add(read, "long-sentences", "Very long sentences", longSentences === 0 ? "pass" : longSentences <= 2 ? "warn" : "fail", longSentences ? `${longSentences} sentence${longSentences > 1 ? "s" : ""} over 35 words. Split ${longSentences > 1 ? "them" : "it"}.` : "None over 35 words.");
  const longParas = paras.filter((p) => wordsOf(p.text).length > 120).length;
  if (paras.length) add(read, "paragraphs", "Paragraph length", longParas === 0 ? "pass" : longParas <= 2 ? "warn" : "fail", longParas ? `${longParas} paragraph${longParas > 1 ? "s" : ""} over 120 words. Break ${longParas > 1 ? "them" : "it"} up.` : "Short, scannable paragraphs.");
  const sections = bl.filter((b) => b.tag === "h2").length;
  const words = wordsOf(text).length;
  if (words) add(read, "wall", "Sections", sections && words / (sections + 1) <= 400 ? "pass" : "warn", sections ? `About ${Math.round(words / (sections + 1))} words between headings.` : "Add headings so readers can skim.");

  // ---------------- citability: can an AI assistant lift a clear, self-contained answer?
  const cite: SeoCheck[] = [];
  const first = paras[0]?.text ?? "";
  const firstWords = wordsOf(first).length;
  const kwWords = post.brief.keyword.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
  const mentions = (s: string) => kwWords.length > 0 && kwWords.filter((w) => s.toLowerCase().includes(w)).length >= Math.ceil(kwWords.length * 0.6);
  add(
    cite,
    "direct-answer",
    "Direct answer up front",
    first && firstWords >= 25 && firstWords <= 90 && mentions(first) ? "pass" : first ? "warn" : "fail",
    !first ? "Open with a short paragraph that answers the search." : firstWords > 90 ? `The opening paragraph is ${firstWords} words. Answer the search in 40–80 words first, then expand.` : firstWords < 25 ? "Make the opening paragraph a complete answer of 40–80 words." : mentions(first) ? "The opening paragraph answers the search in a quotable length." : "The opening paragraph doesn't mention the topic. State the answer to the search directly.",
  );
  const heads = bl.filter((b) => b.tag === "h2" || b.tag === "h3").map((b) => b.text);
  const questions = heads.filter((h) => /\?$|^(how|what|why|when|where|which|who|can|should|is|are|do|does)\b/i.test(h)).length;
  add(cite, "questions", "Question headings", questions >= 2 ? "pass" : questions === 1 ? "warn" : "fail", questions ? `${questions} heading${questions > 1 ? "s" : ""} phrased as the questions people ask.` : "Phrase a few headings as the questions people ask, e.g. “How often should you water…?”.");
  // A section that starts "It…" or "This…" depends on what came before, so it's hard to quote on its own.
  let dependent = 0;
  let checked = 0;
  bl.forEach((b, i) => {
    if (b.tag !== "h2" && b.tag !== "h3") return;
    const next = bl[i + 1];
    if (!next || next.tag !== "p") return;
    checked++;
    if (/^(it|this|that|these|those|they|he|she|also|however|but|and|so)\b/i.test(next.text)) dependent++;
  });
  if (checked) add(cite, "self-contained", "Sections stand alone", dependent === 0 ? "pass" : dependent <= 1 ? "warn" : "fail", dependent ? `${dependent} section${dependent > 1 ? "s start" : " starts"} with “it”, “this” or similar. Name the subject so each section makes sense on its own.` : "Each section names its subject, so it can be quoted on its own.");
  const structured = bl.filter((b) => b.tag === "ul" || b.tag === "ol" || b.tag === "table").length;
  add(cite, "structure", "Lists or tables", structured >= 2 ? "pass" : structured === 1 ? "warn" : "fail", structured ? `${structured} list${structured > 1 ? "s or tables" : " or table"}.` : "Add a list of steps or a comparison table; assistants quote them often.");
  const specifics = (text.match(/\b\d+(?:[.,]\d+)?\s*(%|percent|cm|mm|m|km|kg|g|ml|l|°[cf]?|degrees|days?|weeks?|months?|years?|hours?|minutes?|inches|inch|ft|feet|times|steps?|₦|\$)?/gi) ?? []).length;
  add(cite, "specifics", "Concrete details", specifics >= 5 ? "pass" : specifics >= 2 ? "warn" : "fail", `${specifics} specific number${specifics === 1 ? "" : "s"} (amounts, times, sizes, steps).${specifics < 5 ? " Precise, checkable details make an answer worth quoting. Don't invent figures." : ""}`);

  const groups = [
    group("search", "Search basics", 35, search),
    group("readability", "Readability", 20, read),
    group("citability", "AI citability", 30, cite),
    group("media", "Images", 15, media.length ? media : [{ id: "images", label: "Images", status: "warn", detail: "Add a featured image with alt text." }]),
  ];
  const score = groups.reduce((n, g) => n + g.points, 0);
  return { score, grade: score >= 85 ? "Excellent" : score >= 70 ? "Good" : score >= 50 ? "Getting there" : "Needs work", groups };
}
