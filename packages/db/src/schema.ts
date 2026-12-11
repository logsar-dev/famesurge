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
    /** idle: no property linked; backfilling: first 16 months loading; ok; error: see sync_error. */
    syncStatus: text("sync_status", { enum: ["idle", "backfilling", "ok", "error"] }).notNull().default("idle"),
    syncError: text("sync_error"),
    lastSyncedAt: integer("last_synced_at"),
    createdAt: createdAt(),
  },
  (t) => ({ workspaceIdx: index("sites_workspace_idx").on(t.workspaceId) }),
);

export interface VoiceProfile {
  tone?: string;
  audience?: string;
  notes?: string;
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
