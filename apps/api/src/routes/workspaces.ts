import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { and, asc, between, desc, eq, isNotNull, lt, or, sql } from "drizzle-orm";
import { schema } from "@famesurge/db";
import {
  addMemberSchema,
  can,
  createWorkspaceSchema,
  updateMemberSchema,
  updateWorkspaceSchema,
  type MemberResponse,
  type WorkspaceResponse,
} from "@famesurge/shared";
import type { AppEnv } from "../env";
import { newId } from "../lib/crypto";
import { body, iso, requirePermission } from "../lib/http";
import { siteRoutes } from "./sites";
import { googleRoutes } from "./google";
import { performanceRoutes } from "./performance";
import { DAILY_AI_LIMIT, DAILY_IMAGE_LIMIT, imagesToday, usedToday } from "../lib/usage";
import type { AiUsageResponse, AuditEntry, CalendarEntry, OnboardingResponse } from "@famesurge/shared";
import { workspaceInviteRoutes } from "./invites";
import { audit } from "../lib/audit";
import { brandOf } from "../lib/report";
import { brandSchema } from "@famesurge/shared";
import type { Context, MiddlewareHandler } from "hono";


export const workspaceRoutes = new Hono<AppEnv>();

workspaceRoutes.post("/", async (c) => {
  const input = await body(c, createWorkspaceSchema);
  const user = c.get("user");
  const db = c.get("db");
  const id = newId();
  const now = Date.now();
  await db.insert(schema.workspaces).values({ id, name: input.name, createdBy: user.id, createdAt: now });
  try {
    await db.insert(schema.memberships).values({ workspaceId: id, userId: user.id, role: "owner", createdAt: now });
  } catch (err) {
    await db.delete(schema.workspaces).where(eq(schema.workspaces.id, id));
    throw err;
  }
  const res: WorkspaceResponse = { id, name: input.name, role: "owner", createdAt: iso(now), plan: "free", brand: { name: null, color: null, logoUrl: null } };
  return c.json(res, 201);
});

// Load the caller's membership for every /:workspaceId route. Non-members get 404 so ids don't leak.
const loadMembership: MiddlewareHandler<AppEnv> = async (c, next) => {
  const workspaceId = c.req.param("workspaceId") ?? "";
  const rows = await c
    .get("db")
    .select({ role: schema.memberships.role })
    .from(schema.memberships)
    .where(and(eq(schema.memberships.workspaceId, workspaceId), eq(schema.memberships.userId, c.get("user").id)))
    .limit(1);
  if (!rows[0]) throw new HTTPException(404, { message: "Workspace not found" });
  c.set("workspaceId", workspaceId);
  c.set("role", rows[0].role);
  await next();
};
workspaceRoutes.use("/:workspaceId", loadMembership);
workspaceRoutes.use("/:workspaceId/*", loadMembership);
workspaceRoutes.route("/:workspaceId/sites", siteRoutes);
workspaceRoutes.route("/:workspaceId/invites", workspaceInviteRoutes);

/** What a new workspace has done so far, for the getting-started checklist. */
workspaceRoutes.get("/:workspaceId/onboarding", async (c) => {
  const db = c.get("db");
  const ws = c.get("workspaceId");
  const one = async (q: Promise<unknown[]>) => (await q).length > 0;
  const res: OnboardingResponse = {
    site: await one(db.select({ id: schema.sites.id }).from(schema.sites).where(eq(schema.sites.workspaceId, ws)).limit(1)),
    searchConsole: await one(db.select({ id: schema.sites.id }).from(schema.sites).where(and(eq(schema.sites.workspaceId, ws), isNotNull(schema.sites.gscProperty))).limit(1)),
    article: await one(db.select({ id: schema.posts.id }).from(schema.posts).where(eq(schema.posts.workspaceId, ws)).limit(1)),
    publishing: await one(
      db.select({ id: schema.destinations.id }).from(schema.destinations).innerJoin(schema.sites, eq(schema.sites.id, schema.destinations.siteId)).where(eq(schema.sites.workspaceId, ws)).limit(1),
    ) || await one(db.select({ id: schema.apiKeys.id }).from(schema.apiKeys).where(eq(schema.apiKeys.workspaceId, ws)).limit(1)),
    published: await one(db.select({ id: schema.posts.id }).from(schema.posts).where(and(eq(schema.posts.workspaceId, ws), eq(schema.posts.status, "published"))).limit(1)),
    team: (await db.select({ id: schema.memberships.userId }).from(schema.memberships).where(eq(schema.memberships.workspaceId, ws)).limit(2)).length > 1
      || await one(db.select({ id: schema.invites.id }).from(schema.invites).where(eq(schema.invites.workspaceId, ws)).limit(1)),
  };
  return c.json(res);
});

/** Scheduled and published articles across every site, for the content calendar. */
workspaceRoutes.get("/:workspaceId/calendar", async (c) => {
  const from = Date.parse(`${c.req.query("from") ?? ""}T00:00:00Z`);
  const to = Date.parse(`${c.req.query("to") ?? ""}T23:59:59Z`);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from || to - from > 93 * 86_400_000) {
    throw new HTTPException(400, { message: "Pass from and to as YYYY-MM-DD, at most 3 months apart" });
  }
  const p = schema.posts;
  const rows = await c
    .get("db")
    .select({ id: p.id, siteId: p.siteId, siteName: schema.sites.name, title: p.title, status: p.status, scheduledAt: p.scheduledAt, publishedAt: p.publishedAt })
    .from(p)
    .innerJoin(schema.sites, eq(schema.sites.id, p.siteId))
    .where(
      and(
        eq(p.workspaceId, c.get("workspaceId")),
        or(and(eq(p.status, "scheduled"), between(p.scheduledAt, from, to)), and(eq(p.status, "published"), between(p.publishedAt, from, to))),
      ),
    )
    .limit(1000);
  const res: CalendarEntry[] = rows
    .map((r) => ({ id: r.id, siteId: r.siteId, siteName: r.siteName, title: r.title || "Untitled", status: r.status as "scheduled" | "published", at: iso((r.status === "scheduled" ? r.scheduledAt : r.publishedAt)!) }))
    .sort((a, b) => a.at.localeCompare(b.at));
  return c.json(res);
});

workspaceRoutes.get("/:workspaceId/audit", async (c) => {
  requirePermission(c, "members.manage");
  const before = Number(c.req.query("before")) || Number.MAX_SAFE_INTEGER;
  const rows = await c
    .get("db")
    .select({ e: schema.auditLog, actor: sql<string | null>`coalesce(${schema.users.name}, ${schema.users.email})` })
    .from(schema.auditLog)
    .leftJoin(schema.users, eq(schema.users.id, schema.auditLog.actorId))
    .where(and(eq(schema.auditLog.workspaceId, c.get("workspaceId")), lt(schema.auditLog.createdAt, before)))
    .orderBy(desc(schema.auditLog.createdAt), desc(sql`audit_log.rowid`))
    .limit(100);
  const res: AuditEntry[] = rows.map((r) => ({ id: r.e.id, action: r.e.action, summary: r.e.summary, actor: r.actor, createdAt: iso(r.e.createdAt) }));
  return c.json(res);
});
workspaceRoutes.route("/:workspaceId/google", googleRoutes);
workspaceRoutes.route("/:workspaceId/performance", performanceRoutes);
workspaceRoutes.get("/:workspaceId/ai-usage", async (c) => {
  const db = c.get("db");
  const res: AiUsageResponse = {
    used: await usedToday(db, c.get("workspaceId")),
    limit: DAILY_AI_LIMIT,
    images: await imagesToday(db, c.get("workspaceId")),
    imageLimit: DAILY_IMAGE_LIMIT,
  };
  return c.json(res);
});

workspaceRoutes.get("/:workspaceId", async (c) => {
  const ws = await c.get("db").select().from(schema.workspaces).where(eq(schema.workspaces.id, c.get("workspaceId"))).limit(1);
  const w = ws[0];
  if (!w) throw new HTTPException(404, { message: "Workspace not found" });
  const res: WorkspaceResponse = { id: w.id, name: w.name, role: c.get("role"), createdAt: iso(w.createdAt), plan: w.plan, brand: brandOf(c.env, w) };
  return c.json(res);
});

/** White-label reports: the agency's name and colour. */
workspaceRoutes.put("/:workspaceId/brand", async (c) => {
  requirePermission(c, "workspace.update");
  const input = await body(c, brandSchema);
  await c.get("db").update(schema.workspaces).set({ brandName: input.name?.trim() || null, brandColor: input.color }).where(eq(schema.workspaces.id, c.get("workspaceId")));
  return c.json({ ok: true });
});

/** The logo for reports: PNG, JPEG or WebP up to 500 KB, sent as the request body. */
workspaceRoutes.put("/:workspaceId/brand/logo", async (c) => {
  requirePermission(c, "workspace.update");
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (!bytes.length || bytes.length > 500_000) throw new HTTPException(400, { message: "Use an image up to 500 KB." });
  const sig = (xs: number[], at = 0) => xs.every((b, i) => bytes[at + i] === b);
  const type = sig([0x89, 0x50, 0x4e, 0x47]) ? "png" : sig([0xff, 0xd8, 0xff]) ? "jpeg" : sig([0x52, 0x49, 0x46, 0x46]) && sig([0x57, 0x45, 0x42, 0x50], 8) ? "webp" : null;
  if (!type) throw new HTTPException(400, { message: "Use a PNG, JPEG or WebP image." });
  const db = c.get("db");
  const [w] = await db.select().from(schema.workspaces).where(eq(schema.workspaces.id, c.get("workspaceId"))).limit(1);
  const key = `brand/${c.get("workspaceId")}/${newId()}.${type === "jpeg" ? "jpg" : type}`;
  await c.env.IMAGES.put(key, bytes, { httpMetadata: { contentType: `image/${type}` } });
  await db.update(schema.workspaces).set({ brandLogoKey: key }).where(eq(schema.workspaces.id, c.get("workspaceId")));
  if (w?.brandLogoKey) await c.env.IMAGES.delete(w.brandLogoKey).catch(() => undefined);
  return c.json({ logoUrl: brandOf(c.env, { brandName: null, brandColor: null, brandLogoKey: key }).logoUrl });
});

workspaceRoutes.delete("/:workspaceId/brand/logo", async (c) => {
  requirePermission(c, "workspace.update");
  const db = c.get("db");
  const [w] = await db.select().from(schema.workspaces).where(eq(schema.workspaces.id, c.get("workspaceId"))).limit(1);
  if (w?.brandLogoKey) {
    await c.env.IMAGES.delete(w.brandLogoKey).catch(() => undefined);
    await db.update(schema.workspaces).set({ brandLogoKey: null }).where(eq(schema.workspaces.id, w.id));
  }
  return c.json({ ok: true });
});

workspaceRoutes.patch("/:workspaceId", async (c) => {
  requirePermission(c, "workspace.update");
  const input = await body(c, updateWorkspaceSchema);
  await c.get("db").update(schema.workspaces).set({ name: input.name }).where(eq(schema.workspaces.id, c.get("workspaceId")));
  await audit(c.get("db"), c.get("workspaceId"), c.get("user").id, "workspace.renamed", `Renamed the workspace to ${input.name}`);
  return c.json({ ok: true });
});

workspaceRoutes.delete("/:workspaceId", async (c) => {
  requirePermission(c, "workspace.delete");
  await c.get("db").delete(schema.workspaces).where(eq(schema.workspaces.id, c.get("workspaceId")));
  return c.json({ ok: true });
});

workspaceRoutes.get("/:workspaceId/members", async (c) => {
  const rows = await c
    .get("db")
    .select({
      userId: schema.users.id,
      email: schema.users.email,
      name: schema.users.name,
      role: schema.memberships.role,
      joinedAt: schema.memberships.createdAt,
    })
    .from(schema.memberships)
    .innerJoin(schema.users, eq(schema.users.id, schema.memberships.userId))
    .where(eq(schema.memberships.workspaceId, c.get("workspaceId")))
    .orderBy(asc(schema.users.email));
  const res: MemberResponse[] = rows.map((r) => ({ ...r, joinedAt: iso(r.joinedAt) }));
  return c.json(res);
});

workspaceRoutes.post("/:workspaceId/members", async (c) => {
  requirePermission(c, "members.manage");
  const input = await body(c, addMemberSchema);
  const db = c.get("db");
  const found = await db.select({ id: schema.users.id }).from(schema.users).where(sql`lower(${schema.users.email}) = ${input.email}`).limit(1);
  if (!found[0]) {
    throw new HTTPException(404, { message: "No FameSurge account uses that email yet. Ask them to sign in once, then add them." });
  }
  const existing = await db
    .select({ role: schema.memberships.role })
    .from(schema.memberships)
    .where(and(eq(schema.memberships.workspaceId, c.get("workspaceId")), eq(schema.memberships.userId, found[0].id)))
    .limit(1);
  if (existing[0]) throw new HTTPException(409, { message: "That person is already in this workspace" });
  await db.insert(schema.memberships).values({ workspaceId: c.get("workspaceId"), userId: found[0].id, role: input.role, createdAt: Date.now() });
  await audit(db, c.get("workspaceId"), c.get("user").id, "member.added", `Added ${input.email} as ${input.role}`);
  return c.json({ ok: true }, 201);
});

async function emailOf(c: Context<AppEnv>, userId: string): Promise<string> {
  const rows = await c.get("db").select({ email: schema.users.email }).from(schema.users).where(eq(schema.users.id, userId)).limit(1);
  return rows[0]?.email ?? "a former member";
}

async function ownerCount(c: Context<AppEnv>): Promise<number> {
  const rows = await c
    .get("db")
    .select({ userId: schema.memberships.userId })
    .from(schema.memberships)
    .where(and(eq(schema.memberships.workspaceId, c.get("workspaceId")), eq(schema.memberships.role, "owner")));
  return rows.length;
}

async function targetRole(c: Context<AppEnv>, userId: string) {
  const rows = await c
    .get("db")
    .select({ role: schema.memberships.role })
    .from(schema.memberships)
    .where(and(eq(schema.memberships.workspaceId, c.get("workspaceId")), eq(schema.memberships.userId, userId)))
    .limit(1);
  if (!rows[0]) throw new HTTPException(404, { message: "That person isn't in this workspace" });
  return rows[0].role;
}

workspaceRoutes.patch("/:workspaceId/members/:userId", async (c) => {
  requirePermission(c, "members.manage");
  const input = await body(c, updateMemberSchema);
  const userId = c.req.param("userId");
  const current = await targetRole(c, userId);
  if (current === "owner" && input.role !== "owner" && (await ownerCount(c)) <= 1) {
    throw new HTTPException(409, { message: "A workspace needs at least one owner. Make someone else an owner first." });
  }
  await c
    .get("db")
    .update(schema.memberships)
    .set({ role: input.role })
    .where(and(eq(schema.memberships.workspaceId, c.get("workspaceId")), eq(schema.memberships.userId, userId)));
  if (current !== input.role) await audit(c.get("db"), c.get("workspaceId"), c.get("user").id, "member.role_changed", `Changed ${await emailOf(c, userId)} from ${current} to ${input.role}`);
  return c.json({ ok: true });
});

workspaceRoutes.delete("/:workspaceId/members/:userId", async (c) => {
  const userId = c.req.param("userId");
  const self = userId === c.get("user").id;
  if (!self) requirePermission(c, "members.manage");
  const current = await targetRole(c, userId);
  if (current === "owner" && (await ownerCount(c)) <= 1) {
    throw new HTTPException(409, { message: "A workspace needs at least one owner. Make someone else an owner first." });
  }
  await c
    .get("db")
    .delete(schema.memberships)
    .where(and(eq(schema.memberships.workspaceId, c.get("workspaceId")), eq(schema.memberships.userId, userId)));
  await audit(c.get("db"), c.get("workspaceId"), c.get("user").id, self ? "member.left" : "member.removed", self ? `${c.get("user").email} left the workspace` : `Removed ${await emailOf(c, userId)}`);
  return c.json({ ok: true });
});
