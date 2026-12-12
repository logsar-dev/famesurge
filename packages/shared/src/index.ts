import { z } from "zod";

/** Workspace roles, from most to least powerful. */
export const ROLES = ["owner", "editor", "writer", "viewer"] as const;
export type Role = (typeof ROLES)[number];

const RANK: Record<Role, number> = { owner: 4, editor: 3, writer: 2, viewer: 1 };

/** True when `actual` is at least as powerful as `required`. */
export function hasRole(actual: Role, required: Role): boolean {
  return RANK[actual] >= RANK[required];
}

/** What each role may do. Checked on the server for every request. */
export const PERMISSIONS = {
  "workspace.update": "owner",
  "workspace.delete": "owner",
  "members.manage": "owner",
  "sites.manage": "editor",
  "posts.publish": "editor",
  "posts.write": "writer",
  "workspace.read": "viewer",
} as const satisfies Record<string, Role>;
export type Permission = keyof typeof PERMISSIONS;

export function can(role: Role, permission: Permission): boolean {
  return hasRole(role, PERMISSIONS[permission]);
}

export const workspaceNameSchema = z.string().trim().min(2, "Use at least 2 characters").max(60, "Use 60 characters or fewer");

export const createWorkspaceSchema = z.object({ name: workspaceNameSchema });
export type CreateWorkspaceInput = z.infer<typeof createWorkspaceSchema>;

export const updateWorkspaceSchema = z.object({ name: workspaceNameSchema });

export const addMemberSchema = z.object({
  email: z.string().trim().toLowerCase().email("Enter a valid email address"),
  role: z.enum(["editor", "writer", "viewer"]),
});
export type AddMemberInput = z.infer<typeof addMemberSchema>;

export const updateMemberSchema = z.object({ role: z.enum(ROLES) });

/** Shapes the API returns. */
export interface MeResponse {
  user: { id: string; email: string; name: string | null; avatarUrl: string | null };
  workspaces: Array<{ id: string; name: string; role: Role }>;
  /** Emails about failed publishes, syncs and health checks. */
  emailAlerts: boolean;
}

export const updateMeSchema = z.object({ emailAlerts: z.boolean().optional(), name: z.string().trim().min(1).max(80).optional() });

// ---------------------------------------------------------------- Email sign-in and invites
export const emailSchema = z.string().trim().toLowerCase().max(254).email("Enter a valid email address");
/** A path inside the dashboard to return to after signing in. */
export const nextPathSchema = z
  .string()
  .max(300)
  .regex(/^\/(?!\/)[\w\-./?=&%]*$/, "Invalid return path")
  .optional();
export const emailSignInSchema = z.object({ email: emailSchema, next: nextPathSchema });
export const tokenSchema = z.object({ token: z.string().min(20).max(100) });

export const createInviteSchema = z.object({ email: emailSchema, role: z.enum(["editor", "writer", "viewer"]) });
export interface InviteResponse {
  id: string;
  email: string;
  role: Exclude<Role, "owner">;
  invitedBy: string | null;
  createdAt: string;
  expiresAt: string;
}
export interface InvitePreview {
  workspaceName: string;
  email: string;
  role: Exclude<Role, "owner">;
  invitedBy: string | null;
  status: "pending" | "expired" | "accepted";
}

// ---------------------------------------------------------------- Opportunities

/** Typical click-through rate for Google positions 1 to 10, used to spot titles that underperform. */
export const EXPECTED_CTR = [0.28, 0.16, 0.11, 0.08, 0.065, 0.05, 0.04, 0.033, 0.028, 0.025];
export const expectedCtr = (position: number) => EXPECTED_CTR[Math.min(9, Math.max(0, Math.round(position) - 1))]!;

export interface Opportunity {
  query: string | null;
  page: string | null;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
  /** Decay: clicks in the 28 days before. */
  previousClicks?: number;
  /** Low CTR: the click rate pages at this position usually get. */
  expectedCtr?: number;
  /** The FameSurge article published at this page, if there is one. */
  postId: string | null;
}
export interface OpportunitiesResponse {
  start: string | null;
  end: string | null;
  /** Searches at positions 8 to 20: a better article can reach page one. */
  striking: Opportunity[];
  /** Pages on page one whose click rate is under half the usual for their position. */
  lowCtr: Opportunity[];
  /** Pages that lost at least 30% of their clicks against the 28 days before. */
  decay: Opportunity[];
  /** Searches with real demand where no page ranks in the top 20. */
  missing: Opportunity[];
}
export interface TitleSuggestion {
  title: string;
  metaDescription: string;
  why: string;
}
export interface TitleSuggestionsResponse {
  current: { title: string | null; metaDescription: string | null };
  queries: string[];
  suggestions: TitleSuggestion[];
}
export const titleSuggestionsSchema = z.object({ page: z.string().url().max(2000) });

// ---------------------------------------------------------------- Autopilot

export const autopilotSettingsSchema = z.object({
  enabled: z.boolean(),
  mode: z.enum(["review", "auto"]),
  days: z.array(z.number().int().min(0).max(6)).min(1, "Pick at least one day").max(7),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM"),
  timezone: z.string().min(1).max(64),
  wordCount: z.coerce.number().int().min(600).max(3000),
  images: z.boolean(),
  autoTopics: z.boolean(),
});
export type AutopilotSettings = z.infer<typeof autopilotSettingsSchema>;
export interface AutopilotTopic {
  id: string;
  keyword: string;
  notes: string;
  source: "manual" | "opportunity";
  status: "queued" | "writing" | "written" | "failed";
  postId: string | null;
  slotAt: string | null;
  error: string | null;
}
export interface AutopilotResponse {
  settings: AutopilotSettings;
  nextSlotAt: string | null;
  nextWriteAt: string | null;
  lastError: string | null;
  queue: AutopilotTopic[];
  /** Recently written, newest first. */
  history: AutopilotTopic[];
}
export const addTopicsSchema = z.object({
  topics: z.array(z.object({ keyword: z.string().trim().min(2, "Enter a search to write about").max(120), notes: z.string().trim().max(1000).optional() })).min(1).max(50),
});

// ---------------------------------------------------------------- Rankings and competitors

/** Countries for rank tracking, as DataForSEO location codes. */
export const RANK_LOCATIONS: Array<{ code: number; name: string }> = [
  { code: 2566, name: "Nigeria" },
  { code: 2288, name: "Ghana" },
  { code: 2404, name: "Kenya" },
  { code: 2710, name: "South Africa" },
  { code: 2840, name: "United States" },
  { code: 2826, name: "United Kingdom" },
  { code: 2124, name: "Canada" },
  { code: 2036, name: "Australia" },
  { code: 2356, name: "India" },
];
export const MAX_TRACKED_KEYWORDS = 100;
export const MAX_COMPETITORS = 10;

export const addKeywordsSchema = z.object({
  keywords: z.array(z.string().trim().min(2).max(120)).min(1).max(MAX_TRACKED_KEYWORDS),
  locationCode: z.number().int().refine((c) => RANK_LOCATIONS.some((l) => l.code === c), "Pick a country"),
  device: z.enum(["desktop", "mobile"]).default("desktop"),
});
export interface RankRow {
  id: string;
  keyword: string;
  location: string;
  device: "desktop" | "mobile";
  /** Today's (latest) position, null if not in the results checked. */
  position: number | null;
  /** Position 7 days before the latest check. */
  previous: number | null;
  url: string | null;
  /** Latest positions of each competitor domain. */
  competitors: Record<string, number>;
  /** Up to 30 days, oldest first. */
  history: Array<{ date: string; position: number | null }>;
  /** Google's AI Overview at the latest check: null when none was shown. */
  aiOverview: { cited: boolean; url: string | null; competitors: string[] } | null;
  checkedAt: string | null;
}
export interface RankingsResponse {
  /** False until an admin adds DataForSEO's login. */
  enabled: boolean;
  depth: number;
  competitors: string[];
  keywords: RankRow[];
}

export const addCompetitorSchema = z.object({ domain: z.string().trim().min(3).max(200) });
export interface CompetitorPage {
  id: string;
  url: string;
  title: string | null;
  isNew: boolean;
  watched: boolean;
  wordCount: number | null;
  lastChange: string | null;
  lastChangedAt: string | null;
  firstSeenAt: string;
}
export interface CompetitorResponse {
  id: string;
  domain: string;
  lastCheckedAt: string | null;
  lastError: string | null;
  pages: number;
  /** New posts, newest first (last 60 days). */
  newPages: CompetitorPage[];
  watched: CompetitorPage[];
}

export interface OnboardingResponse {
  site: boolean;
  searchConsole: boolean;
  article: boolean;
  publishing: boolean;
  published: boolean;
  team: boolean;
}

export interface AuditEntry {
  id: string;
  action: string;
  summary: string;
  actor: string | null;
  createdAt: string;
}

export interface WorkspaceResponse {
  id: string;
  name: string;
  role: Role;
  createdAt: string;
  plan: "free" | "pro" | "agency";
  brand: WorkspaceBrand;
}

export interface MemberResponse {
  userId: string;
  email: string;
  name: string | null;
  role: Role;
  joinedAt: string;
}

export interface ApiError {
  error: { code: string; message: string };
}

// ---------------------------------------------------------------- Sites

const httpUrl = z
  .string()
  .trim()
  .url("Enter the full address, starting with https://")
  .refine((u) => /^https?:\/\//i.test(u), "Enter the full address, starting with https://")
  .transform((u) => {
    const url = new URL(u);
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
  });

export const voiceProfileSchema = z.object({
  tone: z.string().trim().max(200).optional(),
  audience: z.string().trim().max(200).optional(),
  notes: z.string().trim().max(2000).optional(),
  imageStyle: z.string().trim().max(300).optional(),
});
export type VoiceProfileInput = z.infer<typeof voiceProfileSchema>;

export const createSiteSchema = z.object({
  name: z.string().trim().min(1, "Give the site a name").max(80, "Use 80 characters or fewer"),
  url: httpUrl,
  niche: z.string().trim().max(80).optional(),
  voiceProfile: voiceProfileSchema.optional(),
});
export type CreateSiteInput = z.infer<typeof createSiteSchema>;

export const updateSiteSchema = createSiteSchema.partial();

export const linkGscSchema = z.object({
  connectionId: z.string().min(1),
  property: z.string().min(1, "Choose a Search Console property"),
});

export type SyncStatus = "idle" | "backfilling" | "ok" | "error";

export interface SiteResponse {
  id: string;
  name: string;
  url: string;
  niche: string | null;
  voiceProfile: VoiceProfileInput | null;
  gscProperty: string | null;
  gscConnectionId: string | null;
  sync: {
    status: SyncStatus;
    error: string | null;
    lastSyncedAt: string | null;
    /** Days with data stored, of the days Search Console keeps (about 486). */
    daysStored: number;
    oldestDate: string | null;
    newestDate: string | null;
  };
  last28Days: { clicks: number; impressions: number } | null;
  /** The latest nightly health check, or null before the first one. */
  health: HealthResponse | null;
  createdAt: string;
}

export interface HealthResponse {
  status: CheckStatus;
  checkedAt: string;
  checks: Array<{ id: string; label: string; status: CheckStatus; detail: string }>;
  crawlers: Array<{ name: string; owner: string; allowed: boolean }>;
  sitemapUrl: string | null;
  sitemapUrls: number | null;
}

/** A search on the Trend Radar. */
export interface TrendRow {
  query: string;
  clicks: number;
  impressions: number;
  /** Impressions in the 14 days before, for rising searches. */
  previousImpressions: number;
  position: number;
  /** The site's page that shows most for it. */
  page: string | null;
}
export interface TrendsResponse {
  /** The 14 days compared, ending on the newest day with data. */
  start: string | null;
  end: string | null;
  /** Searches the site started showing for in the last 14 days. */
  newQueries: TrendRow[];
  /** Searches whose impressions grew most against the 14 days before. */
  rising: TrendRow[];
}

export interface GoogleConnectionResponse {
  id: string;
  email: string | null;
  status: "active" | "error" | "revoked";
  createdAt: string;
}

export interface GscPropertyResponse {
  property: string;
  permission: string;
}

// ---------------------------------------------------------------- Performance

/** Range lengths the dashboard offers: 7 days, 28 days, 3, 6 and 16 months. */
export const RANGE_DAYS = [7, 28, 90, 180, 486] as const;
export type RangeDays = (typeof RANGE_DAYS)[number];
export const rangeSchema = z.coerce
  .number()
  .int()
  .refine((n): n is RangeDays => (RANGE_DAYS as readonly number[]).includes(n), "Unsupported range")
  .default(28);

export interface Metrics {
  clicks: number;
  impressions: number;
  /** clicks / impressions, 0-1 */
  ctr: number;
  /** Impression-weighted average position; null when there were no impressions. */
  position: number | null;
}

export interface PerfRange {
  days: number;
  start: string;
  end: string;
  prevStart: string;
  prevEnd: string;
}

export interface SeriesPoint extends Metrics {
  date: string;
}

export interface RankedRow extends Metrics {
  key: string;
}

export interface WorkspacePerformance {
  range: PerfRange | null;
  current: Metrics;
  previous: Metrics;
  series: SeriesPoint[];
  sites: Array<{ id: string; name: string; url: string; current: Metrics; previous: Metrics; clicks: number[] }>;
}

export interface SitePerformance {
  range: PerfRange | null;
  current: Metrics;
  previous: Metrics;
  series: SeriesPoint[];
  topPages: RankedRow[];
  topQueries: RankedRow[];
}

export interface PagePerformance {
  page: string;
  range: PerfRange | null;
  current: Metrics;
  previous: Metrics;
  series: SeriesPoint[];
  queries: RankedRow[];
}

export interface CannibalizationResponse {
  range: PerfRange | null;
  queries: Array<Metrics & { query: string; pages: Array<Metrics & { page: string; share: number }> }>;
}

// ---------------------------------------------------------------- Posts and the AI writer

export const POST_STATUSES = ["draft", "ready", "scheduled", "published"] as const;
export type PostStatus = (typeof POST_STATUSES)[number];

export const briefSchema = z.object({
  keyword: z.string().trim().min(2, "Enter the search the article should rank for").max(120),
  audience: z.string().trim().max(200).optional(),
  angle: z.string().trim().max(300).optional(),
  notes: z.string().trim().max(3000).optional(),
  wordCount: z.coerce.number().int().min(300).max(4000).optional(),
});
export type Brief = z.infer<typeof briefSchema>;

export const createPostSchema = z.object({ brief: briefSchema, title: z.string().trim().max(200).optional() });

export const updatePostSchema = z.object({
  title: z.string().max(200).optional(),
  slug: z
    .string()
    .trim()
    .max(120)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$|^$/, "Use lowercase letters, numbers and hyphens")
    .optional(),
  metaDescription: z.string().max(400).optional(),
  outline: z.string().max(20_000).optional(),
  content: z.string().max(400_000).optional(),
  /** Publishing goes through the publish endpoints; a PATCH only moves between draft and ready. */
  status: z.enum(["draft", "ready"]).optional(),
  brief: briefSchema.optional(),
  featuredImageId: z.string().min(1).nullable().optional(),
  categories: z.array(z.string().trim().min(1).max(60)).max(10).optional(),
  tags: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
});
export type UpdatePostInput = z.infer<typeof updatePostSchema>;

export interface PostSummary {
  id: string;
  siteId: string;
  title: string;
  keyword: string;
  status: PostStatus;
  words: number;
  updatedAt: string;
  /** Set while the article is scheduled. */
  scheduledAt: string | null;
}

export interface PostResponse {
  id: string;
  siteId: string;
  title: string;
  slug: string;
  metaDescription: string;
  brief: Brief;
  outline: string;
  content: string;
  status: PostStatus;
  featuredImage: ImageResponse | null;
  categories: string[];
  tags: string[];
  /** Set while the article is live. */
  publishedAt: string | null;
  liveUrl: string | null;
  /** True when the article is live and the editor holds changes not yet sent to the site. */
  hasUnpublishedChanges: boolean;
  /** Set while the article is scheduled. */
  scheduledAt: string | null;
  /** Why the last scheduled publish didn't happen. */
  scheduleError: string | null;
  createdAt: string;
  updatedAt: string;
}

export const scheduleSchema = z.object({ at: z.string().datetime({ offset: true, message: "Pick a date and time" }) });

/** One article on the content calendar. */
export interface CalendarEntry {
  id: string;
  siteId: string;
  siteName: string;
  title: string;
  status: "scheduled" | "published";
  /** When it's scheduled for, or when it went live. */
  at: string;
}

export interface ImageResponse {
  id: string;
  url: string;
  alt: string;
  prompt: string;
  source: "ai" | "upload";
  width: number | null;
  height: number | null;
  /** File size in bytes and format, for image SEO checks. */
  bytes: number;
  contentType: string;
  createdAt: string;
}

/** Images over this size slow pages down; the content score flags them. */
export const IMAGE_SIZE_BUDGET = 300 * 1024;

export const generateImageSchema = z.object({
  /** featured: the article's main image; inline: an image for one section. */
  purpose: z.enum(["featured", "inline"]),
  /** The heading (and nearby text) the inline image illustrates. */
  section: z.string().trim().max(2000).optional(),
  /** Use this description instead of asking Claude to write one. */
  prompt: z.string().trim().min(10, "Describe the image in a few more words").max(1500).optional(),
});
export type GenerateImageInput = z.infer<typeof generateImageSchema>;

export const updateImageSchema = z.object({ alt: z.string().trim().max(300) });

/** Uploads FameSurge accepts. SVG is excluded: it can carry scripts. */
export const UPLOAD_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"] as const;
export const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

export interface VersionSummary {
  id: string;
  source: "ai_draft" | "manual" | "restore";
  title: string;
  words: number;
  createdAt: string;
  createdBy: string | null;
}

/** A search the site already shows for, but not near the top: a good article topic. */
export interface IdeaResponse {
  query: string;
  impressions: number;
  clicks: number;
  position: number;
  page: string;
}

export interface AiUsageResponse {
  used: number;
  limit: number;
  images: number;
  imageLimit: number;
}

/** Events in the outline and draft streams, one JSON object per line. */
export type StreamEvent = { t: string } | { done: true; versionId?: string } | { error: string };

export function slugify(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
}

// ---------------------------------------------------------------- SEO checks

export type CheckStatus = "pass" | "warn" | "fail";
export interface SeoCheck {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
}

const decode = (s: string) =>
  s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");

export function htmlToText(html: string): string {
  return decode(html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<\/(p|h[1-6]|li|blockquote|div)>/gi, "\n").replace(/<[^>]+>/g, " "))
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s+/g, "\n")
    .trim();
}

export function wordCount(html: string): number {
  const text = htmlToText(html);
  return text ? text.split(/\s+/).filter(Boolean).length : 0;
}

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const containsPhrase = (hay: string, needle: string) => {
  const n = norm(needle);
  return n.length > 0 && ` ${norm(hay)} `.includes(` ${n} `);
};

/**
 * Checks a post against on-page SEO basics. Pure: works on the server, in the browser and in tests.
 * `siteUrl` decides which links count as internal.
 */
export function seoChecks(
  post: { title: string; slug: string; metaDescription: string; content: string; brief: Brief; featuredImage?: { alt: string } | null },
  siteUrl: string,
): SeoCheck[] {
  const kw = post.brief.keyword;
  const out: SeoCheck[] = [];
  const add = (id: string, label: string, status: CheckStatus, detail: string) => out.push({ id, label, status, detail });

  const t = post.title.trim();
  if (!t) add("title", "Title", "fail", "Add a title.");
  else if (t.length < 30) add("title", "Title", "warn", `${t.length} characters. Aim for 30–60 so it fills the search result.`);
  else if (t.length > 60) add("title", "Title", "warn", `${t.length} characters. Google usually cuts titles after about 60.`);
  else add("title", "Title", "pass", `${t.length} characters.`);
  add(
    "title-keyword",
    "Keyword in title",
    !t ? "fail" : containsPhrase(t, kw) ? "pass" : "warn",
    containsPhrase(t, kw) ? `Includes “${kw}”.` : `Try to include “${kw}”.`,
  );

  const m = post.metaDescription.trim();
  if (!m) add("meta", "Meta description", "fail", "Add a meta description: it's the text under the title in search results.");
  else if (m.length < 120) add("meta", "Meta description", "warn", `${m.length} characters. Aim for 120–160.`);
  else if (m.length > 160) add("meta", "Meta description", "warn", `${m.length} characters. Google usually cuts it after about 160.`);
  else add("meta", "Meta description", "pass", `${m.length} characters.`);
  if (m) add("meta-keyword", "Keyword in meta description", containsPhrase(m, kw) ? "pass" : "warn", containsPhrase(m, kw) ? "Included." : `Mention “${kw}”.`);

  const slug = post.slug.trim();
  if (!slug) add("slug", "URL slug", "fail", "Add a slug.");
  else if (slug.length > 60) add("slug", "URL slug", "warn", `${slug.length} characters. Shorter slugs are easier to share.`);
  else add("slug", "URL slug", "pass", `/${slug}`);

  const headings = [...post.content.matchAll(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi)].map((h) => ({ level: Number(h[1]), text: htmlToText(h[2] ?? "") }));
  const h1s = headings.filter((h) => h.level === 1).length;
  const h2s = headings.filter((h) => h.level === 2).length;
  if (h1s > 0) add("h1", "Headings", "warn", "The title is the page's main heading. Use H2 and H3 inside the article, not H1.");
  else if (h2s < 2) add("h1", "Headings", "warn", `${h2s} section heading${h2s === 1 ? "" : "s"}. Break the article into at least 2 H2 sections.`);
  else add("h1", "Headings", "pass", `${h2s} sections.`);
  let skipped = false;
  let prev = 1;
  for (const h of headings) {
    if (h.level > prev + 1) skipped = true;
    prev = h.level;
  }
  if (headings.length) add("heading-order", "Heading order", skipped ? "warn" : "pass", skipped ? "A heading skips a level (for example H2 straight to H4)." : "No skipped levels.");
  add(
    "heading-keyword",
    "Keyword in a heading",
    headings.some((h) => containsPhrase(h.text, kw)) ? "pass" : "warn",
    headings.some((h) => containsPhrase(h.text, kw)) ? "Included." : `Use “${kw}” or a close variant in at least one heading.`,
  );

  const text = htmlToText(post.content);
  const words = text ? text.split(/\s+/).filter(Boolean) : [];
  const first100 = words.slice(0, 100).join(" ");
  add("intro-keyword", "Keyword early", containsPhrase(first100, kw) ? "pass" : "warn", containsPhrase(first100, kw) ? "In the first 100 words." : "Mention it in the first 100 words.");
  const target = post.brief.wordCount;
  if (words.length === 0) add("length", "Length", "fail", "No body text yet.");
  else if (target && words.length < target * 0.8) add("length", "Length", "warn", `${words.length} words; the brief asks for about ${target}.`);
  else add("length", "Length", "pass", `${words.length} words${target ? ` (brief: about ${target})` : ""}.`);

  let host = "";
  try {
    host = new URL(siteUrl).host.replace(/^www\./, "");
  } catch {
    /* leave empty */
  }
  const hrefs = [...post.content.matchAll(/<a\b[^>]*href="([^"]*)"/gi)].map((a) => decode(a[1] ?? ""));
  const internal = hrefs.filter((h) => {
    if (h.startsWith("/") && !h.startsWith("//")) return true;
    try {
      return new URL(h).host.replace(/^www\./, "") === host;
    } catch {
      return false;
    }
  });
  add(
    "internal-links",
    "Links to your own pages",
    internal.length >= 2 ? "pass" : "warn",
    internal.length >= 2 ? `${internal.length} internal links.` : `${internal.length} internal link${internal.length === 1 ? "" : "s"}. Add at least 2 to related pages on this site.`,
  );

  if (post.featuredImage !== undefined) {
    if (!post.featuredImage) add("featured", "Featured image", "warn", "Add one: it shows when the article is shared and in some search results.");
    else if (!post.featuredImage.alt.trim()) add("featured", "Featured image", "warn", "Describe the featured image in its alt text.");
    else add("featured", "Featured image", "pass", "Set, with alt text.");
  }

  const imgs = [...post.content.matchAll(/<img\b[^>]*>/gi)].map((m) => m[0]);
  if (imgs.length) {
    const missing = imgs.filter((i) => !/\balt="[^"]+"/i.test(i)).length;
    add("alt", "Image alt text", missing ? "warn" : "pass", missing ? `${missing} of ${imgs.length} images have no alt text.` : `All ${imgs.length} images described.`);
  }
  return out;
}

// ---------------------------------------------------------------- Publishing

export const API_SCOPES = ["content:read", "content:write"] as const;
export type ApiScope = (typeof API_SCOPES)[number];

const httpsUrl = z
  .string()
  .trim()
  .url("Enter the full address, starting with https://")
  .refine((u) => u.startsWith("https://"), "Use an https:// address");

const urlPattern = z
  .string()
  .trim()
  .max(300)
  .refine((u) => u === "" || (/^https:\/\//.test(u) && u.includes("{slug}")), "Use an https:// address with {slug} where the article's slug goes")
  .optional();

export const createDestinationSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("webhook"), url: httpsUrl }),
  z.object({
    kind: z.literal("ghost"),
    url: httpsUrl,
    adminApiKey: z
      .string()
      .trim()
      .regex(/^[a-f0-9]{24}:[a-f0-9]{64}$/, "Paste the Admin API key from Ghost: Settings → Integrations → Add custom integration"),
  }),
  z.object({
    kind: z.literal("webflow"),
    collectionId: z.string().trim().regex(/^[a-f0-9]{24}$/, "Paste the collection ID from the collection's settings in Webflow"),
    apiToken: z.string().trim().min(20, "Paste a Webflow site API token with CMS read and write access").max(300),
    bodyField: z.string().trim().max(80).optional(),
    summaryField: z.string().trim().max(80).optional(),
    imageField: z.string().trim().max(80).optional(),
    urlPattern,
  }),
  z.object({
    kind: z.literal("github"),
    repo: z.string().trim().regex(/^[\w.-]+\/[\w.-]+$/, "Enter the repository as owner/name"),
    branch: z.string().trim().max(100).optional(),
    path: z
      .string()
      .trim()
      .max(200)
      .refine((p) => p === "" || (p.includes("{slug}") && !p.startsWith("/") && !p.includes("..")), "Include {slug}, e.g. content/posts/{slug}.md")
      .optional(),
    token: z.string().trim().min(20, "Paste a fine-grained GitHub token with Contents: Read and write").max(300),
    urlPattern,
  }),
  z.object({
    kind: z.literal("wordpress"),
    url: httpsUrl,
    username: z.string().trim().min(1, "Enter the WordPress username").max(120),
    applicationPassword: z
      .string()
      .trim()
      .min(16, "Paste the application password from WordPress: Users → Profile → Application Passwords")
      .max(200),
  }),
]);
export type CreateDestinationInput = z.infer<typeof createDestinationSchema>;

export type DestinationKind = "webhook" | "wordpress" | "ghost" | "webflow" | "github";
export interface DestinationResponse {
  id: string;
  kind: DestinationKind;
  /** A short description of where it goes, e.g. "owner/repo · main · content/posts/{slug}.md". */
  detail: string;
  url: string;
  username: string;
  active: boolean;
  createdAt: string;
  lastDelivery: { status: "pending" | "succeeded" | "failed"; at: string } | null;
}

/** Returned once, when a webhook is created or its secret is rotated. */
export interface DestinationCreated extends DestinationResponse {
  signingSecret?: string;
}

export interface DeliveryResponse {
  id: string;
  destinationId: string;
  eventId: string;
  eventType: string;
  postId: string | null;
  postTitle: string | null;
  status: "pending" | "succeeded" | "failed";
  attempts: number;
  lastStatus: number | null;
  lastError: string | null;
  responseMs: number | null;
  nextAttemptAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export const createApiKeySchema = z.object({
  name: z.string().trim().min(1, "Give the key a name").max(60),
  scopes: z.array(z.enum(API_SCOPES)).min(1, "Choose at least one scope"),
});

export interface ApiKeyResponse {
  id: string;
  name: string;
  prefix: string;
  scopes: ApiScope[];
  lastUsedAt: string | null;
  createdAt: string;
}

export interface ApiKeyCreated extends ApiKeyResponse {
  /** The full key. Shown once. */
  key: string;
}

export interface PublishResult {
  post: PostResponse;
  /** One per active destination; empty when the site only uses the Content API. */
  deliveries: DeliveryResponse[];
}

export interface IndexNowResponse {
  key: string;
  keyFileUrl: string;
  verifiedAt: string | null;
}
export * from "./agent-prompt";
export * from "./content-score";

// ---------------------------------------------------------------- Phase 3: AI visibility

export const AI_ENGINES = [
  { id: "chat_gpt", name: "ChatGPT", model: "gpt-4.1-mini" },
  { id: "perplexity", name: "Perplexity", model: "sonar" },
  { id: "gemini", name: "Gemini", model: "gemini-2.5-flash" },
] as const;
export type AiEngineId = (typeof AI_ENGINES)[number]["id"];
export const MAX_AI_PROMPTS = 25;

export const aiSettingsSchema = z.object({
  engines: z.array(z.enum(["chat_gpt", "perplexity", "gemini"])).min(1, "Choose at least one assistant").max(3),
  brand: z.string().trim().max(60).nullable().optional(),
  country: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{2}$/, "Use a two-letter country code, e.g. NG")
    .nullable()
    .optional(),
});
export const addAiPromptsSchema = z.object({
  prompts: z.array(z.string().trim().min(8, "Write each question in full").max(300)).min(1).max(MAX_AI_PROMPTS),
});

export interface AiAnswer {
  engine: AiEngineId;
  date: string;
  mentioned: boolean;
  cited: boolean;
  citedUrls: string[];
  competitors: string[];
  sources: Array<{ title: string; url: string }>;
  answer: string;
  error: string | null;
}
export interface AiPromptRow {
  id: string;
  prompt: string;
  /** The latest answer from each engine. */
  answers: AiAnswer[];
  /** Whether each engine cited the site in the run before, for the change arrow. */
  before: Partial<Record<AiEngineId, boolean>>;
}
export interface AiVisibilityResponse {
  enabled: boolean;
  settings: { engines: AiEngineId[]; brand: string; country: string | null };
  lastRunAt: string | null;
  nextRunAt: string | null;
  /** DataForSEO spend on AI checks for this site this month, in US dollars. */
  spentThisMonth: number;
  prompts: AiPromptRow[];
  /** From the daily rank checks: Google's AI Overview on tracked searches. */
  overview: {
    tracked: number;
    shown: number;
    cited: number;
    rows: Array<{ keyword: string; cited: boolean; url: string | null; competitors: string[]; date: string }>;
  };
}

export interface LlmsTxtResponse {
  text: string;
  intro: string;
  articles: number;
  /** Published articles left out because FameSurge doesn't know their live URL. */
  missingUrls: number;
}

// ---------------------------------------------------------------- Phase 3: Link Exchange

export const LINK_RELS = ["sponsored", "nofollow", "follow"] as const;
export type LinkRel = (typeof LINK_RELS)[number];
/** Links a site can receive per calendar month, by plan. */
export const LINK_PLAN_CAPS = { free: 2, pro: 8, agency: 30 } as const;
/** Every member starts with this many links it can receive before it has given any. */
export const LINK_STARTING_CREDIT = 2;

export const linkSettingsSchema = z.object({
  enabled: z.boolean(),
  topics: z.array(z.string().trim().toLowerCase().min(2).max(40)).min(1, "Add at least one topic").max(8),
  rel: z.enum(LINK_RELS),
  /** Must be true to choose followed links. */
  acceptFollowRisk: z.boolean().optional(),
  givePerMonth: z.number().int().min(0).max(20),
});
export const linkRequestSchema = z.object({
  targetPostId: z.string().min(1),
  fromPostId: z.string().min(1),
  anchor: z.string().trim().min(2).max(60),
});
export const linkDecisionSchema = z.object({
  /** The giver may reword the sentence; it must still contain the anchor text. */
  sentence: z.string().trim().min(10).max(400).optional(),
});

export type LinkStatus = "requested" | "placed" | "live" | "missing" | "declined" | "cancelled" | "removed";
export interface LinkPlacement {
  id: string;
  status: LinkStatus;
  from: { siteId: string; siteName: string; siteUrl: string; postId: string | null; postTitle: string; postUrl: string | null };
  to: { siteId: string; siteName: string; siteUrl: string; url: string };
  anchor: string;
  sentence: string;
  rel: LinkRel;
  createdAt: string;
  liveAt: string | null;
  lastCheckedAt: string | null;
  checkError: string | null;
}
export interface LinkMatch {
  siteId: string;
  siteName: string;
  siteUrl: string;
  topics: string[];
  postId: string;
  postTitle: string;
  postUrl: string;
  rel: LinkRel;
  /** 0–1: how closely the article fits the page to link to. */
  fit: number;
}
export interface LinkExchangeResponse {
  settings: { enabled: boolean; topics: string[]; rel: LinkRel; followAccepted: boolean; givePerMonth: number };
  /** Links given minus received, plus the starting credit. A site needs at least 1 to ask for a link. */
  balance: number;
  received: number;
  given: number;
  /** Requests this month against the plan's cap. */
  requestedThisMonth: number;
  monthlyCap: number;
  placedThisMonth: number;
  incoming: LinkPlacement[];
  outgoing: LinkPlacement[];
  giving: LinkPlacement[];
}

// ---------------------------------------------------------------- Phase 3: agencies

export interface WorkspaceBrand {
  name: string | null;
  color: string | null;
  logoUrl: string | null;
}
export const brandSchema = z.object({
  name: z.string().trim().max(60).nullable(),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, "Use a hex colour like #1f6f4a")
    .nullable(),
});

export interface ReportResponse {
  month: string;
  period: { start: string; end: string; prevStart: string; prevEnd: string };
  brand: WorkspaceBrand;
  site: { id: string; name: string; url: string };
  search: {
    connected: boolean;
    now: Metrics;
    before: Metrics;
    daily: Array<{ date: string; clicks: number; impressions: number }>;
    pages: Array<{ key: string; clicks: number; impressions: number; position: number | null }>;
    queries: Array<{ key: string; clicks: number; impressions: number; position: number | null }>;
  };
  published: Array<{ title: string; url: string | null; publishedAt: string }>;
  rankings: {
    tracked: number;
    top3: number;
    top10: number;
    avgNow: number | null;
    avgBefore: number | null;
    movers: Array<{ keyword: string; from: number | null; to: number | null }>;
  };
  ai: { answers: number; cited: number; mentioned: number; overviewShown: number; overviewCited: number };
  links: { gained: number; live: number };
  generatedAt: string;
}

export interface ClientOverview {
  workspaceId: string;
  name: string;
  role: Role;
  plan: "free" | "pro" | "agency";
  sites: number;
  clicks: number;
  clicksBefore: number;
  published30: number;
  awaitingReview: number;
  needsAttention: number;
}
