/** Builds docs.famesurge.com: HTML pages, llms-full.txt and openapi.json, from content/*.md. */
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Marked } from "marked";
import { agentPrompt } from "@famesurge/shared";
import { openapi } from "./openapi";

const ROOT = new URL(".", import.meta.url).pathname;
const OUT = join(ROOT, "dist");
const SITE = "https://docs.famesurge.com";

interface Page {
  title: string;
  slug: string;
  description: string;
  markdown: string;
}

function readPage(file: string): Page {
  const raw = readFileSync(join(ROOT, "content", file), "utf8");
  const m = /^---\n([\s\S]*?)\n---\n/.exec(raw);
  const meta: Record<string, string> = {};
  for (const line of (m?.[1] ?? "").split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^"|"$/g, "");
  }
  return { title: meta.title ?? file, slug: meta.slug ?? "", description: meta.description ?? "", markdown: raw.slice(m?.[0].length ?? 0).trim() };
}

const pages = readdirSync(join(ROOT, "content"))
  .filter((f) => f.endsWith(".md"))
  .sort()
  .map(readPage);

pages.splice(1, 0, {
  title: "Build with AI",
  slug: "build-with-ai",
  description: "A prompt for coding agents that builds the whole integration into your website.",
  markdown: `# Build with AI

Copy this prompt into a coding agent (Claude Code, Cursor, GitHub Copilot, Windsurf or similar) opened in your website's project. It inspects the project, asks before changing anything, and builds the integration with tests.

The dashboard's version (**the site → Publishing → Build with AI**) fills in your site ID and method for you. It never contains keys: put those in your environment variables yourself.

\`\`\`text
${agentPrompt({ siteId: "<your site ID>", method: "webhook" })}
\`\`\``,
});

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const slugify = (s: string) => s.toLowerCase().replace(/<[^>]+>/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

const md = new Marked({
  gfm: true,
  renderer: {
    heading({ tokens, depth }) {
      const text = this.parser.parseInline(tokens);
      const id = slugify(text);
      return depth === 1 ? `<h1>${text}</h1>\n` : `<h${depth} id="${id}"><a class="anchor" href="#${id}" aria-hidden="true">#</a>${text}</h${depth}>\n`;
    },
    code({ text, lang }) {
      return `<div class="code"><div class="code-bar"><span>${esc(lang ?? "")}</span><button type="button" class="copy-code">Copy</button></div><pre><code>${esc(text)}</code></pre></div>\n`;
    },
  },
});

const nav = (current: string) =>
  pages.map((p) => `<li><a href="/${p.slug ? `${p.slug}/` : ""}"${p.slug === current ? ' aria-current="page"' : ""}>${esc(p.title)}</a></li>`).join("");

const layout = (p: Page, body: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(p.slug ? `${p.title} · FameSurge docs` : "FameSurge Publishing API docs")}</title>
<meta name="description" content="${esc(p.description)}">
<link rel="canonical" href="${SITE}/${p.slug ? `${p.slug}/` : ""}">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="alternate" type="text/plain" href="/llms-full.txt" title="Full docs as plain text">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,600;12..96,700&family=Instrument+Sans:wght@400;500;600&display=swap" rel="stylesheet">
<link rel="stylesheet" href="/docs.css">
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="top"><div class="wrap">
  <a class="brand" href="/"><img src="/brand/famesurge-logo.svg" alt="FameSurge" height="26"><span>Docs</span></a>
  <nav class="top-links"><a href="/llms-full.txt">llms-full.txt</a><a href="/openapi.json">openapi.json</a><a href="https://app.famesurge.com">Dashboard</a></nav>
</div></header>
<div class="wrap layout">
  <nav class="side" aria-label="Docs"><ul>${nav(p.slug)}</ul></nav>
  <main id="main">
    <div class="page-tools"><button type="button" id="copy-md" class="btn-quiet">Copy as Markdown</button></div>
    <article class="doc">${body}</article>
  </main>
</div>
<script type="text/markdown" id="page-md">${esc(p.markdown)}</script>
<script>
const copy = async (text, btn) => { try { await navigator.clipboard.writeText(text); const t = btn.textContent; btn.textContent = "Copied"; setTimeout(() => (btn.textContent = t), 1500); } catch {} };
document.getElementById("copy-md").addEventListener("click", (e) => {
  const raw = document.getElementById("page-md").textContent;
  const t = document.createElement("textarea"); t.innerHTML = raw; copy(t.value, e.currentTarget);
});
document.querySelectorAll(".copy-code").forEach((b) => b.addEventListener("click", () => copy(b.closest(".code").querySelector("code").textContent, b)));
</script>
</body>
</html>
`;

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
cpSync(join(ROOT, "public"), OUT, { recursive: true });

for (const p of pages) {
  const dir = p.slug ? join(OUT, p.slug) : OUT;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.html"), layout(p, md.parse(p.markdown, { async: false }) as string));
}

writeFileSync(
  join(OUT, "404.html"),
  layout({ title: "Not found", slug: "404", description: "", markdown: "" }, "<h1>Page not found</h1><p>Try the <a href=\"/\">docs home</a>.</p>"),
);

const llms = [
  "# FameSurge Publishing API: full reference",
  "",
  "> FameSurge is a content dashboard that writes, schedules and publishes articles to websites. This file contains every page of the Publishing API docs, for coding agents.",
  "",
  ...pages.map((p) => `${p.markdown.replace(/^# /, "## ").replace(/\n## /g, "\n### ")}\n`),
  "## OpenAPI",
  "",
  `The machine-readable spec is at ${SITE}/openapi.json.`,
].join("\n");
writeFileSync(join(OUT, "llms-full.txt"), llms);
writeFileSync(
  join(OUT, "llms.txt"),
  `# FameSurge Publishing API\n\n> Docs for getting FameSurge articles onto any website.\n\n${pages.map((p) => `- [${p.title}](${SITE}/${p.slug ? `${p.slug}/` : ""}): ${p.description}`).join("\n")}\n- [Full reference as one file](${SITE}/llms-full.txt)\n- [OpenAPI spec](${SITE}/openapi.json)\n`,
);
writeFileSync(join(OUT, "openapi.json"), JSON.stringify(openapi, null, 2));
writeFileSync(join(OUT, "robots.txt"), `User-agent: *\nAllow: /\nSitemap: ${SITE}/sitemap.xml\n`);
writeFileSync(
  join(OUT, "sitemap.xml"),
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${pages.map((p) => `  <url><loc>${SITE}/${p.slug ? `${p.slug}/` : ""}</loc></url>`).join("\n")}\n</urlset>\n`,
);
console.log(`Built ${pages.length} pages, llms-full.txt (${(llms.length / 1024).toFixed(1)} KB) and openapi.json into dist/`);
