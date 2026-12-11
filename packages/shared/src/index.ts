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
}

export interface WorkspaceResponse {
  id: string;
  name: string;
  role: Role;
  createdAt: string;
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
  createdAt: string;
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
