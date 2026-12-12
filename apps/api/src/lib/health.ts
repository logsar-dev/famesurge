import { eq } from "drizzle-orm";
import { schema, type HealthCheckResult, type HealthReport } from "@famesurge/db";
import type { Bindings, Db } from "../env";
import { alert } from "./alerts";
import { isPublicHttpsUrl, timedFetch } from "./outbound";

type Site = typeof schema.sites.$inferSelect;

/** AI crawlers worth knowing about, and who runs them. */
export const AI_CRAWLERS = [
  { name: "GPTBot", owner: "OpenAI (training)" },
  { name: "OAI-SearchBot", owner: "OpenAI (ChatGPT search)" },
  { name: "ClaudeBot", owner: "Anthropic" },
  { name: "PerplexityBot", owner: "Perplexity" },
  { name: "Google-Extended", owner: "Google (Gemini)" },
  { name: "Applebot-Extended", owner: "Apple Intelligence" },
  { name: "CCBot", owner: "Common Crawl" },
] as const;

const UA = "FameSurgeHealthCheck/1.0 (+https://famesurge.com)";

// ---------------------------------------------------------------- robots.txt (RFC 9309)

interface Group {
  agents: string[];
  rules: Array<{ allow: boolean; path: string }>;
}

export interface Robots {
  groups: Group[];
  sitemaps: string[];
}

export function parseRobots(text: string): Robots {
  const groups: Group[] = [];
  const sitemaps: string[] = [];
  let current: Group | null = null;
  let lastWasAgent = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1]!.toLowerCase();
    const value = m[2]!.trim();
    if (key === "sitemap") {
      if (value) sitemaps.push(value);
      continue;
    }
    if (key === "user-agent") {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!current) continue;
    if (key === "allow" || key === "disallow") {
      // An empty Disallow allows everything; it adds no rule.
      if (value) current.rules.push({ allow: key === "allow", path: value });
    }
  }
  return { groups, sitemaps };
}

function ruleMatches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const body = (anchored ? pattern.slice(0, -1) : pattern).replace(/[.+?^{}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${body}${anchored ? "$" : ""}`).test(path);
}

/** Whether a crawler may fetch a path: its own group if it has one, else "*"; the longest matching rule wins, Allow on ties. */
export function isAllowed(robots: Robots, agent: string, path = "/"): boolean {
  const a = agent.toLowerCase();
  const own = robots.groups.filter((g) => g.agents.includes(a));
  const groups = own.length ? own : robots.groups.filter((g) => g.agents.includes("*"));
  let best: { allow: boolean; len: number } | null = null;
  for (const g of groups) {
    for (const r of g.rules) {
      if (!ruleMatches(r.path, path)) continue;
      const len = r.path.length;
      if (!best || len > best.len || (len === best.len && r.allow)) best = { allow: r.allow, len };
    }
  }
  return best ? best.allow : true;
}

// ---------------------------------------------------------------- fetching

interface Fetched {
  url: string;
  status: number | null;
  text: string;
  error: string | null;
}

/** GET with up to 4 redirects, each hop checked as a public https address. Reads at most 3 MB. */
export async function get(fetcher: typeof fetch, url: string): Promise<Fetched> {
  let current = url;
  for (let hop = 0; hop < 5; hop++) {
    if (!isPublicHttpsUrl(current)) return { url: current, status: null, text: "", error: current.startsWith("http:") ? "redirects to a page without https" : "isn't a public https address" };
    const { res, error } = await timedFetch(fetcher, current, { headers: { "user-agent": UA, accept: "text/html,application/xml,text/plain;q=0.9,*/*;q=0.5" } }, 10_000);
    if (!res) return { url: current, status: null, text: "", error };
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      current = new URL(res.headers.get("location")!, current).toString();
      continue;
    }
    const reader = res.body?.getReader();
    let text = "";
    if (reader) {
      const dec = new TextDecoder();
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        text += dec.decode(value, { stream: true });
        if (size > 3_000_000) {
          await reader.cancel();
          break;
        }
      }
    }
    return { url: current, status: res.status, text, error: null };
  }
  return { url: current, status: null, text: "", error: "redirects too many times" };
}

// ---------------------------------------------------------------- the check

const lc = (s: string | null) => (s ? s[0]!.toLowerCase() + s.slice(1) : "");

const worst = (xs: Array<"pass" | "warn" | "fail">) => (xs.includes("fail") ? "fail" : xs.includes("warn") ? "warn" : "pass");

export async function checkSite(site: Pick<Site, "url">, fetcher: typeof fetch): Promise<HealthReport> {
  const checks: HealthCheckResult[] = [];
  const origin = new URL(site.url).origin;

  // Home page
  const home = await get(fetcher, site.url);
  if (home.error || home.status === null) checks.push({ id: "home", label: "Home page", status: "fail", detail: `The home page didn't load: ${lc(home.error) || "no response"}.` });
  else if (home.status >= 400) checks.push({ id: "home", label: "Home page", status: "fail", detail: `The home page returns HTTP ${home.status}.` });
  else {
    const noindex = /<meta[^>]+name=["']robots["'][^>]+content=["'][^"']*noindex/i.test(home.text);
    checks.push(
      noindex
        ? { id: "home", label: "Home page", status: "fail", detail: "The home page tells search engines not to index it (noindex)." }
        : { id: "home", label: "Home page", status: "pass", detail: `Loads over https${home.url !== site.url ? ` (redirects to ${home.url})` : ""}.` },
    );
  }

  // robots.txt
  const rob = await get(fetcher, `${origin}/robots.txt`);
  let robots: Robots = { groups: [], sitemaps: [] };
  if (rob.status === 200) {
    robots = parseRobots(rob.text);
    const googleOk = isAllowed(robots, "Googlebot", "/");
    checks.push(
      googleOk
        ? { id: "robots", label: "robots.txt", status: "pass", detail: "Found, and it lets Google crawl the site." }
        : { id: "robots", label: "robots.txt", status: "fail", detail: "robots.txt blocks Google from crawling the site." },
    );
  } else if (rob.status !== null && rob.status >= 400 && rob.status < 500) {
    checks.push({ id: "robots", label: "robots.txt", status: "warn", detail: `No robots.txt (HTTP ${rob.status}). Crawlers treat the whole site as allowed, but a robots.txt can point them to your sitemap.` });
  } else {
    checks.push({ id: "robots", label: "robots.txt", status: "fail", detail: `robots.txt didn't load (${rob.error ? lc(rob.error) : `HTTP ${rob.status}`}). Google stops crawling while robots.txt errors.` });
  }

  // Sitemap
  const sitemapUrl = robots.sitemaps.find((u) => isPublicHttpsUrl(u)) ?? `${origin}/sitemap.xml`;
  const sm = await get(fetcher, sitemapUrl);
  let sitemapUrls: number | null = null;
  if (sm.status === 200 && /<(urlset|sitemapindex)[\s>]/i.test(sm.text)) {
    sitemapUrls = (sm.text.match(/<loc>/gi) ?? []).length;
    const isIndex = /<sitemapindex[\s>]/i.test(sm.text);
    checks.push(
      sitemapUrls > 0
        ? { id: "sitemap", label: "Sitemap", status: "pass", detail: `${isIndex ? "Sitemap index" : "Sitemap"} lists ${sitemapUrls} ${isIndex ? "sitemaps" : "URLs"}.` }
        : { id: "sitemap", label: "Sitemap", status: "warn", detail: "The sitemap is empty." },
    );
    if (!robots.sitemaps.length) checks.push({ id: "sitemap-robots", label: "Sitemap in robots.txt", status: "warn", detail: "Add a Sitemap: line to robots.txt so every crawler finds it." });
  } else {
    checks.push({
      id: "sitemap",
      label: "Sitemap",
      status: "fail",
      detail: sm.status === 200 ? `${sitemapUrl} isn't a sitemap.` : `No sitemap at ${sitemapUrl} (${sm.error ? lc(sm.error) : `HTTP ${sm.status}`}).`,
    });
  }

  // AI crawlers
  const crawlers = AI_CRAWLERS.map((c) => ({ ...c, allowed: isAllowed(robots, c.name, "/") }));
  const blocked = crawlers.filter((c) => !c.allowed);
  const robotsUnknown = rob.status === null || rob.status >= 500;
  checks.push(
    robotsUnknown
      ? { id: "ai", label: "AI crawlers", status: "warn", detail: "Couldn't read robots.txt, so it's unclear which AI assistants may read the site." }
      : blocked.length === 0
      ? { id: "ai", label: "AI crawlers", status: "pass", detail: "AI assistants can read the site, so they can cite your articles." }
      : { id: "ai", label: "AI crawlers", status: "warn", detail: `robots.txt blocks ${blocked.map((c) => c.name).join(", ")}. Blocked assistants can't read or cite your articles. That may be on purpose.` },
  );

  return { status: worst(checks.map((c) => c.status)), checks, crawlers, sitemapUrl: sm.status === 200 ? sitemapUrl : null, sitemapUrls };
}

/** Runs the check, saves it, and emails the team when the site newly fails. */
export async function runHealthCheck(env: Bindings, db: Db, siteId: string, fetcher: typeof fetch = (...a) => fetch(...a)): Promise<HealthReport | null> {
  const [site] = await db.select().from(schema.sites).where(eq(schema.sites.id, siteId)).limit(1);
  if (!site) return null;
  const report = await checkSite(site, fetcher);
  await db.update(schema.sites).set({ health: report, healthCheckedAt: Date.now() }).where(eq(schema.sites.id, site.id));
  if (report.status === "fail" && site.health?.status !== "fail") {
    const failed = report.checks.filter((c) => c.status === "fail");
    await alert(env, db, site.workspaceId, {
      subject: `Health check failed for ${site.name}`,
      lines: [`FameSurge's nightly check found ${failed.length === 1 ? "a problem" : `${failed.length} problems`} on ${site.url}:`, ...failed.map((c) => `${c.label}: ${c.detail}`)],
      path: `/sites/${site.id}/health`,
    });
  }
  return report;
}
