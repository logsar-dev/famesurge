import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { and, asc, eq } from "drizzle-orm";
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
import type { AiUsageResponse } from "@famesurge/shared";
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
  const res: WorkspaceResponse = { id, name: input.name, role: "owner", createdAt: iso(now) };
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
  const res: WorkspaceResponse = { id: w.id, name: w.name, role: c.get("role"), createdAt: iso(w.createdAt) };
  return c.json(res);
});

workspaceRoutes.patch("/:workspaceId", async (c) => {
  requirePermission(c, "workspace.update");
  const input = await body(c, updateWorkspaceSchema);
  await c.get("db").update(schema.workspaces).set({ name: input.name }).where(eq(schema.workspaces.id, c.get("workspaceId")));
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
  const found = await db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, input.email)).limit(1);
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
  return c.json({ ok: true }, 201);
});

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
  return c.json({ ok: true });
});
