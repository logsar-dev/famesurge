import { sql } from "drizzle-orm";
import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

// Every timestamp is milliseconds since the Unix epoch (UTC).
const createdAt = () => integer("created_at").notNull().default(sql`(unixepoch() * 1000)`);

/** A person who can sign in. */
export const users = sqliteTable(
  "users",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    name: text("name"),
    avatarUrl: text("avatar_url"),
    googleSub: text("google_sub"),
    /** Email alerts for failed publishes, syncs and health checks. */
    emailAlerts: integer("email_alerts", { mode: "boolean" }).notNull().default(true),
    createdAt: createdAt(),
    lastLoginAt: integer("last_login_at"),
  },
  (t) => ({ emailIdx: uniqueIndex("users_email_idx").on(t.email), googleSubIdx: uniqueIndex("users_google_sub_idx").on(t.googleSub) }),
);

/** The tenant. Every other business table is scoped by workspace_id. */
export const workspaces = sqliteTable("workspaces", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  plan: text("plan", { enum: ["free", "pro", "agency"] }).notNull().default("free"),
  /** White-label reports: the name, colour and logo (R2 key) shown instead of FameSurge. */
  brandName: text("brand_name"),
  brandColor: text("brand_color"),
  brandLogoKey: text("brand_logo_key"),
  createdBy: text("created_by").notNull().references(() => users.id),
  createdAt: createdAt(),
});

export const memberships = sqliteTable(
  "memberships",
  {
    workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["owner", "editor", "writer", "viewer"] }).notNull(),
    createdAt: createdAt(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.workspaceId, t.userId] }), userIdx: index("memberships_user_idx").on(t.userId) }),
);

/** Sign-in sessions. Only a SHA-256 hash of the cookie token is stored. */
export const sessions = sqliteTable(
  "sessions",
  {
    tokenHash: text("token_hash").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    expiresAt: integer("expires_at").notNull(),
    createdAt: createdAt(),
    userAgent: text("user_agent"),
  },
  (t) => ({ userIdx: index("sessions_user_idx").on(t.userId) }),
);

/** A website the workspace manages. */
export const sites = sqliteTable(
  "sites",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    url: text("url").notNull(),
    niche: text("niche"),
    cmsType: text("cms_type", { enum: ["webhook", "content_api", "wordpress", "git", "ghost", "webflow", "shopify"] }),
    gscProperty: text("gsc_property"),
    voiceProfile: text("voice_profile", { mode: "json" }).$type<VoiceProfile>(),
    /** The Google connection used to read this site's Search Console data. */
    gscConnectionId: text("gsc_connection_id"),
    /** IndexNow key; the site must serve it at /<key>.txt. */
    indexnowKey: text("indexnow_key"),
    indexnowVerifiedAt: integer("indexnow_verified_at"),
    language: text("language").notNull().default("en"),
    /** idle: no property linked; backfilling: first 16 months loading; ok; error: see sync_error. */
    syncStatus: text("sync_status", { enum: ["idle", "backfilling", "ok", "error"] }).notNull().default("idle"),
    syncError: text("sync_error"),
    lastSyncedAt: integer("last_synced_at"),
    /** Latest nightly health check: sitemap, robots.txt, AI crawler access. */
    health: text("health", { mode: "json" }).$type<HealthReport>(),
    healthCheckedAt: integer("health_checked_at"),
    createdAt: createdAt(),
  },
  (t) => ({ workspaceIdx: index("sites_workspace_idx").on(t.workspaceId) }),
);

export interface HealthCheckResult {
  id: string;
  label: string;
  status: "pass" | "warn" | "fail";
  detail: string;
}
export interface HealthReport {
  status: "pass" | "warn" | "fail";
  checks: HealthCheckResult[];
  /** AI crawlers and whether robots.txt lets them read the home page. */
  crawlers: Array<{ name: string; owner: string; allowed: boolean }>;
  sitemapUrl: string | null;
  sitemapUrls: number | null;
}

export interface VoiceProfile {
  tone?: string;
  audience?: string;
  notes?: string;
  /** How generated images should look, e.g. "bright natural-light photography". */
  imageStyle?: string;
}

/** One row per site per day: Search Console totals with only the date dimension (includes anonymized queries). */
export const gscTotals = sqliteTable(
  "gsc_totals",
  {
    siteId: text("site_id").notNull().references(() => sites.id, { onDelete: "cascade" }),
    date: text("date").notNull(), // YYYY-MM-DD
    clicks: integer("clicks").notNull(),
    impressions: integer("impressions").notNull(),
    ctr: real("ctr").notNull(),
    position: real("position").notNull(),
    fetchedAt: integer("fetched_at").notNull(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.siteId, t.date] }) }),
);

/** Page + query rows per site per day. Anonymized queries are not included by Google. */
export const gscRows = sqliteTable(
  "gsc_rows",
  {
    siteId: text("site_id").notNull().references(() => sites.id, { onDelete: "cascade" }),
    date: text("date").notNull(),
    page: text("page").notNull(),
    query: text("query").notNull(),
    clicks: integer("clicks").notNull(),
    impressions: integer("impressions").notNull(),
    position: real("position").notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.siteId, t.date, t.page, t.query] }),
    sitePageIdx: index("gsc_rows_site_page_idx").on(t.siteId, t.page),
    siteQueryIdx: index("gsc_rows_site_query_idx").on(t.siteId, t.query),
  }),
);

/**
 * Credentials for outside services (Google, a CMS). `secretCiphertext` is
 * AES-GCM encrypted with TOKEN_ENCRYPTION_KEY and never sent to the browser.
 */
export const connections = sqliteTable(
  "connections",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    siteId: text("site_id").references(() => sites.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["google", "cms"] }).notNull(),
    accountLabel: text("account_label"),
    secretCiphertext: text("secret_ciphertext").notNull(),
    scopes: text("scopes"),
    status: text("status", { enum: ["active", "error", "revoked"] }).notNull().default("active"),
    lastOkAt: integer("last_ok_at"),
    createdAt: createdAt(),
  },
  (t) => ({ workspaceIdx: index("connections_workspace_idx").on(t.workspaceId) }),
);

/** Audit trail for background work (syncs, publishes, AI jobs). */
export const jobs = sqliteTable(
  "jobs",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    siteId: text("site_id").references(() => sites.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    status: text("status", { enum: ["queued", "running", "done", "failed"] }).notNull().default("queued"),
    attempts: integer("attempts").notNull().default(0),
    error: text("error"),
    runAt: integer("run_at"),
    createdAt: createdAt(),
  },
  (t) => ({ workspaceIdx: index("jobs_workspace_idx").on(t.workspaceId), statusIdx: index("jobs_status_idx").on(t.status) }),
);

export interface PublishedSnapshot {
  title: string;
  slug: string;
  metaDescription: string;
  content: string;
  featuredImageId: string | null;
  categories: string[];
  tags: string[];
  /** Milliseconds; when this version went live. */
  updatedAt: number;
}

export interface PostBrief {
  keyword: string;
  audience?: string;
  angle?: string;
  notes?: string;
  wordCount?: number;
}

/** An article for one site. `content` is HTML from the editor; the AI writes Markdown that the browser converts. */
export const posts = sqliteTable(
  "posts",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    siteId: text("site_id").notNull().references(() => sites.id, { onDelete: "cascade" }),
    title: text("title").notNull().default(""),
    slug: text("slug").notNull().default(""),
    metaDescription: text("meta_description").notNull().default(""),
    brief: text("brief", { mode: "json" }).$type<PostBrief>().notNull(),
    outline: text("outline").notNull().default(""),
    content: text("content").notNull().default(""),
    status: text("status", { enum: ["draft", "ready", "scheduled", "published"] }).notNull().default("draft"),
    featuredImageId: text("featured_image_id"),
    categories: text("categories", { mode: "json" }).$type<string[]>().notNull().default(sql`'[]'`),
    tags: text("tags", { mode: "json" }).$type<string[]>().notNull().default(sql`'[]'`),
    /** What's live: frozen at publish and at "Update live article", so autosaves never leak out. */
    published: text("published", { mode: "json" }).$type<PublishedSnapshot>(),
    publishedAt: integer("published_at"),
    /** Where the article lives on the site, reported by a webhook reply, the Content API or WordPress. */
    liveUrl: text("live_url"),
    /** The post's ID in an outside CMS such as WordPress. */
    externalIds: text("external_ids", { mode: "json" }).$type<Record<string, string>>().notNull().default(sql`'{}'`),
    /** When a scheduled post goes live; set while status is "scheduled". */
    scheduledAt: integer("scheduled_at"),
    scheduledBy: text("scheduled_by"),
    /** Why the last scheduled publish didn't happen, if it didn't. */
    scheduleError: text("schedule_error"),
    createdBy: text("created_by").notNull().references(() => users.id),
    createdAt: createdAt(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => ({
    siteIdx: index("posts_site_idx").on(t.siteId, t.updatedAt),
    workspaceIdx: index("posts_workspace_idx").on(t.workspaceId),
    scheduledIdx: index("posts_scheduled_idx").on(t.status, t.scheduledAt),
  }),
);

/** Saved snapshots of a post. */
export const postVersions = sqliteTable(
  "post_versions",
  {
    id: text("id").primaryKey(),
    postId: text("post_id").notNull().references(() => posts.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    metaDescription: text("meta_description").notNull(),
    content: text("content").notNull(),
    /** ai_draft: written by the AI; manual: saved by a person; restore: saved before restoring another version. */
    source: text("source", { enum: ["ai_draft", "manual", "restore"] }).notNull(),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => ({ postIdx: index("post_versions_post_idx").on(t.postId, t.createdAt) }),
);

/** AI generations per workspace per UTC day, for the daily cap and cost tracking. */
export const aiUsage = sqliteTable(
  "ai_usage",
  {
    workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    day: text("day").notNull(),
    generations: integer("generations").notNull().default(0),
    images: integer("images").notNull().default(0),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
  },
  (t) => ({ pk: primaryKey({ columns: [t.workspaceId, t.day] }) }),
);

/** An image stored in R2: generated by AI or uploaded. `key` is the R2 object key. */
export const images = sqliteTable(
  "images",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    siteId: text("site_id").notNull().references(() => sites.id, { onDelete: "cascade" }),
    postId: text("post_id").references(() => posts.id, { onDelete: "set null" }),
    key: text("key").notNull(),
    contentType: text("content_type").notNull(),
    bytes: integer("bytes").notNull(),
    width: integer("width"),
    height: integer("height"),
    alt: text("alt").notNull().default(""),
    /** The prompt used to generate it; empty for uploads. */
    prompt: text("prompt").notNull().default(""),
    source: text("source", { enum: ["ai", "upload"] }).notNull(),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => ({ postIdx: index("images_post_idx").on(t.postId), siteIdx: index("images_site_idx").on(t.siteId), keyIdx: uniqueIndex("images_key_idx").on(t.key) }),
);

/**
 * Where a site's articles go when published: a signed webhook or a WordPress site.
 * `secretCiphertext` holds the webhook signing secret or the WordPress application password, AES-GCM encrypted.
 */
export const destinations = sqliteTable(
  "destinations",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    siteId: text("site_id").notNull().references(() => sites.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["webhook", "wordpress", "ghost", "webflow", "github"] }).notNull(),
    url: text("url").notNull(),
    /** WordPress username; empty for other kinds. */
    username: text("username").notNull().default(""),
    /** Settings for Webflow (collection and field names) and GitHub (repo, branch, path); empty otherwise. */
    config: text("config", { mode: "json" }).$type<DestinationConfig>().notNull().default(sql`'{}'`),
    secretCiphertext: text("secret_ciphertext").notNull(),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => ({ siteIdx: index("destinations_site_idx").on(t.siteId) }),
);

export interface DestinationConfig {
  /** Webflow */
  collectionId?: string;
  bodyField?: string;
  summaryField?: string;
  imageField?: string;
  /** GitHub */
  repo?: string;
  branch?: string;
  path?: string;
  /** Where articles end up, e.g. https://example.com/blog/{slug}; for Webflow and GitHub, which don't report it. */
  urlPattern?: string;
}

/** One attempt-tracked send of one event to one destination. Retries reuse the row and the event ID. */
export const deliveries = sqliteTable(
  "deliveries",
  {
    id: text("id").primaryKey(),
    siteId: text("site_id").notNull().references(() => sites.id, { onDelete: "cascade" }),
    destinationId: text("destination_id").notNull().references(() => destinations.id, { onDelete: "cascade" }),
    postId: text("post_id"),
    eventId: text("event_id").notNull(),
    eventType: text("event_type", { enum: ["post.published", "post.updated", "post.unpublished", "post.deleted", "ping"] }).notNull(),
    payload: text("payload").notNull(),
    status: text("status", { enum: ["pending", "succeeded", "failed"] }).notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    lastStatus: integer("last_status"),
    lastError: text("last_error"),
    responseMs: integer("response_ms"),
    nextAttemptAt: integer("next_attempt_at"),
    createdAt: createdAt(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => ({ siteIdx: index("deliveries_site_idx").on(t.siteId, t.createdAt), destIdx: index("deliveries_destination_idx").on(t.destinationId) }),
);

/** Content API keys. Only a SHA-256 hash is stored; the key is shown once. */
export const apiKeys = sqliteTable(
  "api_keys",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    siteId: text("site_id").notNull().references(() => sites.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** The first characters, shown so people can tell keys apart. */
    prefix: text("prefix").notNull(),
    hash: text("hash").notNull(),
    scopes: text("scopes", { mode: "json" }).$type<string[]>().notNull(),
    lastUsedAt: integer("last_used_at"),
    revokedAt: integer("revoked_at"),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => ({ hashIdx: uniqueIndex("api_keys_hash_idx").on(t.hash), siteIdx: index("api_keys_site_idx").on(t.siteId) }),
);

/** One-time sign-in links sent by email. Only a hash of the token is stored. */
export const emailTokens = sqliteTable(
  "email_tokens",
  {
    tokenHash: text("token_hash").primaryKey(),
    email: text("email").notNull(),
    expiresAt: integer("expires_at").notNull(),
    usedAt: integer("used_at"),
    createdAt: createdAt(),
  },
  (t) => ({ emailIdx: index("email_tokens_email_idx").on(t.email, t.createdAt) }),
);

/** Invitations to join a workspace, accepted through a link in an email. */
export const invites = sqliteTable(
  "invites",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    role: text("role", { enum: ["editor", "writer", "viewer"] }).notNull(),
    tokenHash: text("token_hash").notNull(),
    invitedBy: text("invited_by").references(() => users.id, { onDelete: "set null" }),
    expiresAt: integer("expires_at").notNull(),
    acceptedAt: integer("accepted_at"),
    createdAt: createdAt(),
  },
  (t) => ({ tokenIdx: uniqueIndex("invites_token_idx").on(t.tokenHash), workspaceIdx: index("invites_workspace_idx").on(t.workspaceId) }),
);

/** Who did what in a workspace: team changes, publishing, keys and destinations. */
export const auditLog = sqliteTable(
  "audit_log",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    actorId: text("actor_id").references(() => users.id, { onDelete: "set null" }),
    /** e.g. "member.invited", "post.published", "api_key.created". */
    action: text("action").notNull(),
    /** A short, human-readable description, e.g. the article title or the email invited. */
    summary: text("summary").notNull(),
    createdAt: createdAt(),
  },
  (t) => ({ workspaceIdx: index("audit_log_workspace_idx").on(t.workspaceId, t.createdAt) }),
);

/** Autopilot: a weekly posting plan for one site. */
export const autopilot = sqliteTable("autopilot", {
  siteId: text("site_id").primaryKey().references(() => sites.id, { onDelete: "cascade" }),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(false),
  /** review: drafts wait for someone to approve; auto: drafts are scheduled for their slot. */
  mode: text("mode", { enum: ["review", "auto"] }).notNull().default("review"),
  /** Weekdays to publish on, 0 = Sunday. */
  days: text("days", { mode: "json" }).$type<number[]>().notNull().default(sql`'[2,4]'`),
  /** Local time of day, "HH:MM". */
  time: text("time").notNull().default("09:00"),
  timezone: text("timezone").notNull().default("UTC"),
  wordCount: integer("word_count").notNull().default(1200),
  /** Generate a featured image for each article. */
  images: integer("images", { mode: "boolean" }).notNull().default(true),
  /** When the queue is empty, take topics from Opportunities. */
  autoTopics: integer("auto_topics", { mode: "boolean" }).notNull().default(true),
  /** When the next article should be written (ahead of its slot). */
  nextWriteAt: integer("next_write_at"),
  nextSlotAt: integer("next_slot_at"),
  lastError: text("last_error"),
  updatedBy: text("updated_by").references(() => users.id, { onDelete: "set null" }),
  updatedAt: integer("updated_at").notNull(),
});

/** Topics waiting for Autopilot, in order. */
export const autopilotTopics = sqliteTable(
  "autopilot_topics",
  {
    id: text("id").primaryKey(),
    siteId: text("site_id").notNull().references(() => sites.id, { onDelete: "cascade" }),
    keyword: text("keyword").notNull(),
    notes: text("notes").notNull().default(""),
    source: text("source", { enum: ["manual", "opportunity"] }).notNull().default("manual"),
    status: text("status", { enum: ["queued", "writing", "written", "failed"] }).notNull().default("queued"),
    position: integer("position").notNull(),
    postId: text("post_id").references(() => posts.id, { onDelete: "set null" }),
    slotAt: integer("slot_at"),
    error: text("error"),
    createdAt: createdAt(),
  },
  (t) => ({ siteIdx: index("autopilot_topics_site_idx").on(t.siteId, t.status, t.position) }),
);

/** Searches whose Google position is checked every day (through DataForSEO). */
export const trackedKeywords = sqliteTable(
  "tracked_keywords",
  {
    id: text("id").primaryKey(),
    siteId: text("site_id").notNull().references(() => sites.id, { onDelete: "cascade" }),
    keyword: text("keyword").notNull(),
    /** DataForSEO location code, e.g. 2566 Nigeria, 2840 United States. */
    locationCode: integer("location_code").notNull(),
    languageCode: text("language_code").notNull().default("en"),
    device: text("device", { enum: ["desktop", "mobile"] }).notNull().default("desktop"),
    createdAt: createdAt(),
  },
  (t) => ({ siteIdx: index("tracked_keywords_site_idx").on(t.siteId), uniq: uniqueIndex("tracked_keywords_uniq").on(t.siteId, t.keyword, t.locationCode, t.device) }),
);

/** One day's position for a tracked search, plus where competitors ranked in the same results. */
export const rankChecks = sqliteTable(
  "rank_checks",
  {
    keywordId: text("keyword_id").notNull().references(() => trackedKeywords.id, { onDelete: "cascade" }),
    date: text("date").notNull(),
    /** Null when the site isn't in the results checked. */
    position: integer("position"),
    url: text("url"),
    competitors: text("competitors", { mode: "json" }).$type<Record<string, number>>().notNull().default(sql`'{}'`),
    /** Google's AI Overview in the same results: shown, and whether it cited this site or competitors. */
    aio: text("aio", { mode: "json" }).$type<AioResult>(),
    checkedAt: integer("checked_at").notNull(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.keywordId, t.date] }) }),
);

export interface AioResult {
  shown: boolean;
  /** The first cited page from this site, if any. */
  url: string | null;
  competitors: string[];
}

/** DataForSEO tasks posted and not yet collected. */
export const rankTasks = sqliteTable("rank_tasks", {
  taskId: text("task_id").primaryKey(),
  keywordId: text("keyword_id").notNull().references(() => trackedKeywords.id, { onDelete: "cascade" }),
  date: text("date").notNull(),
  postedAt: integer("posted_at").notNull(),
});

/** Competitor sites to watch for new posts, changed pages and rankings. */
export const competitors = sqliteTable(
  "competitors",
  {
    id: text("id").primaryKey(),
    siteId: text("site_id").notNull().references(() => sites.id, { onDelete: "cascade" }),
    domain: text("domain").notNull(),
    lastCheckedAt: integer("last_checked_at"),
    lastError: text("last_error"),
    createdAt: createdAt(),
  },
  (t) => ({ siteIdx: index("competitors_site_idx").on(t.siteId), uniq: uniqueIndex("competitors_uniq").on(t.siteId, t.domain) }),
);

/** Pages seen in a competitor's sitemap; watched ones are fetched daily for changes. */
export const competitorPages = sqliteTable(
  "competitor_pages",
  {
    id: text("id").primaryKey(),
    competitorId: text("competitor_id").notNull().references(() => competitors.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    /** First seen after the first scan, so it's new. */
    isNew: integer("is_new", { mode: "boolean" }).notNull().default(false),
    watched: integer("watched", { mode: "boolean" }).notNull().default(false),
    title: text("title"),
    h1: text("h1"),
    wordCount: integer("word_count"),
    contentHash: text("content_hash"),
    /** What changed at the last change, e.g. "Title changed; +240 words". */
    lastChange: text("last_change"),
    lastChangedAt: integer("last_changed_at"),
    firstSeenAt: integer("first_seen_at").notNull(),
  },
  (t) => ({ compIdx: index("competitor_pages_comp_idx").on(t.competitorId, t.firstSeenAt), uniq: uniqueIndex("competitor_pages_uniq").on(t.competitorId, t.url) }),
);

// ---------------------------------------------------------------- Phase 3

/** AI visibility settings per site, plus the llms.txt introduction. */
export const aiSettings = sqliteTable("ai_settings", {
  siteId: text("site_id").primaryKey().references(() => sites.id, { onDelete: "cascade" }),
  /** DataForSEO LLM Responses engines: chat_gpt, perplexity, gemini. */
  engines: text("engines", { mode: "json" }).$type<string[]>().notNull().default(sql`'["chat_gpt","perplexity"]'`),
  /** The brand name to look for in answers; defaults to the site name. */
  brand: text("brand"),
  /** ISO country for the AI's web search, e.g. NG. */
  country: text("country"),
  lastRunAt: integer("last_run_at"),
  llmsIntro: text("llms_intro"),
  updatedAt: integer("updated_at").notNull(),
});

/** Questions people ask AI assistants, checked weekly for mentions and citations of the site. */
export const aiPrompts = sqliteTable(
  "ai_prompts",
  {
    id: text("id").primaryKey(),
    siteId: text("site_id").notNull().references(() => sites.id, { onDelete: "cascade" }),
    prompt: text("prompt").notNull(),
    createdAt: createdAt(),
  },
  (t) => ({ siteIdx: index("ai_prompts_site_idx").on(t.siteId), uniq: uniqueIndex("ai_prompts_uniq").on(t.siteId, t.prompt) }),
);

export interface AiSource {
  title: string;
  url: string;
}

/** One engine's answer to one prompt on one day. */
export const aiChecks = sqliteTable(
  "ai_checks",
  {
    promptId: text("prompt_id").notNull().references(() => aiPrompts.id, { onDelete: "cascade" }),
    date: text("date").notNull(),
    engine: text("engine").notNull(),
    mentioned: integer("mentioned", { mode: "boolean" }).notNull().default(false),
    cited: integer("cited", { mode: "boolean" }).notNull().default(false),
    citedUrls: text("cited_urls", { mode: "json" }).$type<string[]>().notNull().default(sql`'[]'`),
    competitors: text("competitors", { mode: "json" }).$type<string[]>().notNull().default(sql`'[]'`),
    sources: text("sources", { mode: "json" }).$type<AiSource[]>().notNull().default(sql`'[]'`),
    answer: text("answer").notNull().default(""),
    /** US dollars charged by DataForSEO and the AI provider. */
    cost: real("cost").notNull().default(0),
    error: text("error"),
    checkedAt: integer("checked_at").notNull(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.promptId, t.date, t.engine] }) }),
);

/** A site's Link Exchange membership. Links are tagged (sponsored) unless the owner accepts the risk of followed links. */
export const linkExchange = sqliteTable("link_exchange", {
  siteId: text("site_id").primaryKey().references(() => sites.id, { onDelete: "cascade" }),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(false),
  topics: text("topics", { mode: "json" }).$type<string[]>().notNull().default(sql`'[]'`),
  rel: text("rel", { enum: ["sponsored", "nofollow", "follow"] }).notNull().default("sponsored"),
  followAcceptedAt: integer("follow_accepted_at"),
  /** Most links this site will place for others per calendar month. */
  givePerMonth: integer("give_per_month").notNull().default(4),
  updatedBy: text("updated_by").references(() => users.id, { onDelete: "set null" }),
  updatedAt: integer("updated_at").notNull(),
});

/** One link from an article on one site (the giver) to a page on another (the receiver). */
export const linkPlacements = sqliteTable(
  "link_placements",
  {
    id: text("id").primaryKey(),
    fromSiteId: text("from_site_id").notNull().references(() => sites.id, { onDelete: "cascade" }),
    fromPostId: text("from_post_id").references(() => posts.id, { onDelete: "set null" }),
    toSiteId: text("to_site_id").notNull().references(() => sites.id, { onDelete: "cascade" }),
    toUrl: text("to_url").notNull(),
    anchor: text("anchor").notNull(),
    /** The sentence to add, with the anchor text in it. */
    sentence: text("sentence").notNull(),
    /** Which paragraph the sentence goes after (0 = the first). */
    afterParagraph: integer("after_paragraph").notNull().default(0),
    rel: text("rel", { enum: ["sponsored", "nofollow", "follow"] }).notNull(),
    /** requested → placed (in the article) → live (seen on the page) | missing; or declined, cancelled, removed. */
    status: text("status", { enum: ["requested", "placed", "live", "missing", "declined", "cancelled", "removed"] }).notNull().default("requested"),
    requestedBy: text("requested_by").references(() => users.id, { onDelete: "set null" }),
    decidedBy: text("decided_by").references(() => users.id, { onDelete: "set null" }),
    decidedAt: integer("decided_at"),
    liveAt: integer("live_at"),
    lastCheckedAt: integer("last_checked_at"),
    checkError: text("check_error"),
    createdAt: createdAt(),
  },
  (t) => ({ fromIdx: index("link_placements_from_idx").on(t.fromSiteId, t.status), toIdx: index("link_placements_to_idx").on(t.toSiteId, t.status) }),
);

/** Links that let a client open a site report without an account. Only a hash of the token is stored. */
export const reportShares = sqliteTable(
  "report_shares",
  {
    id: text("id").primaryKey(),
    siteId: text("site_id").notNull().references(() => sites.id, { onDelete: "cascade" }),
    month: text("month").notNull(),
    tokenHash: text("token_hash").notNull(),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    expiresAt: integer("expires_at").notNull(),
    revokedAt: integer("revoked_at"),
    createdAt: createdAt(),
  },
  (t) => ({ tokenIdx: uniqueIndex("report_shares_token_idx").on(t.tokenHash), siteIdx: index("report_shares_site_idx").on(t.siteId) }),
);
