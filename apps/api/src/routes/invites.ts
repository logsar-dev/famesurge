import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import { schema } from "@famesurge/db";
import { createInviteSchema, tokenSchema, type InvitePreview, type InviteResponse } from "@famesurge/shared";
import type { AppEnv, Bindings, Db } from "../env";
import { audit } from "../lib/audit";
import { newId, randomToken, sha256Hex } from "../lib/crypto";
import { EmailError, sendEmail } from "../lib/email";
import { body, iso, requirePermission } from "../lib/http";
import { limitByIp } from "./email-auth";

export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

type InviteRow = typeof schema.invites.$inferSelect;

async function sendInvite(env: Bindings, invite: { email: string; role: string }, token: string, workspaceName: string, inviter: string) {
  try {
    await sendEmail(env, {
      to: invite.email,
      subject: `${inviter} invited you to ${workspaceName} on FameSurge`,
      lines: [
        `${inviter} invited you to join the ${workspaceName} workspace on FameSurge as ${invite.role === "editor" ? "an editor" : `a ${invite.role}`}.`,
        "FameSurge is where the team writes, publishes and tracks articles across its websites.",
      ],
      action: { label: `Join ${workspaceName}`, url: `${env.APP_URL}/invite?token=${token}` },
      footer: `The invite is for ${invite.email} and expires in 7 days. If you weren't expecting it, ignore this email.`,
    });
  } catch (err) {
    if (err instanceof EmailError) throw new HTTPException(502, { message: err.message });
    throw err;
  }
}

/** /workspaces/:workspaceId/invites — the team's pending invites. */
export const workspaceInviteRoutes = new Hono<AppEnv>();

const present = (r: InviteRow & { inviter: string | null }): InviteResponse => ({
  id: r.id,
  email: r.email,
  role: r.role,
  invitedBy: r.inviter,
  createdAt: iso(r.createdAt),
  expiresAt: iso(r.expiresAt),
});

workspaceInviteRoutes.get("/", async (c) => {
  requirePermission(c, "members.manage");
  const rows = await c
    .get("db")
    .select({ invite: schema.invites, inviter: sql<string | null>`coalesce(${schema.users.name}, ${schema.users.email})` })
    .from(schema.invites)
    .leftJoin(schema.users, eq(schema.users.id, schema.invites.invitedBy))
    .where(and(eq(schema.invites.workspaceId, c.get("workspaceId")), isNull(schema.invites.acceptedAt), gt(schema.invites.expiresAt, Date.now())))
    .orderBy(desc(schema.invites.createdAt));
  return c.json(rows.map((r) => present({ ...r.invite, inviter: r.inviter })));
});

workspaceInviteRoutes.post("/", async (c) => {
  requirePermission(c, "members.manage");
  await limitByIp(c.env, c.req.header("cf-connecting-ip"), "invite");
  const input = await body(c, createInviteSchema);
  const db = c.get("db");
  const workspaceId = c.get("workspaceId");
  const member = await db
    .select({ id: schema.users.id })
    .from(schema.memberships)
    .innerJoin(schema.users, eq(schema.users.id, schema.memberships.userId))
    .where(and(eq(schema.memberships.workspaceId, workspaceId), sql`lower(${schema.users.email}) = ${input.email}`))
    .limit(1);
  if (member[0]) throw new HTTPException(409, { message: `${input.email} is already on the team.` });
  const pending = await db.select({ n: sql<number>`count(*)` }).from(schema.invites).where(and(eq(schema.invites.workspaceId, workspaceId), isNull(schema.invites.acceptedAt), gt(schema.invites.expiresAt, Date.now())));
  if ((pending[0]?.n ?? 0) >= 50) throw new HTTPException(429, { message: "This workspace has 50 pending invites. Cancel some before sending more." });
  // A new invite replaces an older pending one for the same address.
  await db.delete(schema.invites).where(and(eq(schema.invites.workspaceId, workspaceId), eq(schema.invites.email, input.email), isNull(schema.invites.acceptedAt)));
  const ws = await db.select({ name: schema.workspaces.name }).from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).limit(1);
  const token = randomToken(32);
  const now = Date.now();
  const row: InviteRow = { id: newId(), workspaceId, email: input.email, role: input.role, tokenHash: await sha256Hex(token), invitedBy: c.get("user").id, expiresAt: now + INVITE_TTL_MS, acceptedAt: null, createdAt: now };
  await db.insert(schema.invites).values(row);
  const inviter = c.get("user").name ?? c.get("user").email;
  try {
    await sendInvite(c.env, row, token, ws[0]!.name, inviter);
  } catch (err) {
    await db.delete(schema.invites).where(eq(schema.invites.id, row.id));
    throw err;
  }
  await audit(db, workspaceId, c.get("user").id, "member.invited", `Invited ${input.email} as ${input.role}`);
  return c.json(present({ ...row, inviter }), 201);
});

workspaceInviteRoutes.post("/:inviteId/resend", async (c) => {
  requirePermission(c, "members.manage");
  await limitByIp(c.env, c.req.header("cf-connecting-ip"), "invite");
  const db = c.get("db");
  const found = await db.select().from(schema.invites).where(and(eq(schema.invites.id, c.req.param("inviteId")), eq(schema.invites.workspaceId, c.get("workspaceId")), isNull(schema.invites.acceptedAt))).limit(1);
  if (!found[0]) throw new HTTPException(404, { message: "Invite not found" });
  const token = randomToken(32);
  const now = Date.now();
  await db.update(schema.invites).set({ tokenHash: await sha256Hex(token), expiresAt: now + INVITE_TTL_MS, createdAt: now }).where(eq(schema.invites.id, found[0].id));
  const ws = await db.select({ name: schema.workspaces.name }).from(schema.workspaces).where(eq(schema.workspaces.id, c.get("workspaceId"))).limit(1);
  await sendInvite(c.env, found[0], token, ws[0]!.name, c.get("user").name ?? c.get("user").email);
  return c.json({ ok: true });
});

workspaceInviteRoutes.delete("/:inviteId", async (c) => {
  requirePermission(c, "members.manage");
  const db = c.get("db");
  const gone = await db
    .delete(schema.invites)
    .where(and(eq(schema.invites.id, c.req.param("inviteId")), eq(schema.invites.workspaceId, c.get("workspaceId")), isNull(schema.invites.acceptedAt)))
    .returning({ email: schema.invites.email });
  if (!gone[0]) throw new HTTPException(404, { message: "Invite not found" });
  await audit(db, c.get("workspaceId"), c.get("user").id, "member.invite_cancelled", `Cancelled the invite for ${gone[0].email}`);
  return c.json({ ok: true });
});

async function findByToken(db: Db, token: string) {
  const rows = await db
    .select({ invite: schema.invites, workspaceName: schema.workspaces.name, inviter: sql<string | null>`coalesce(${schema.users.name}, ${schema.users.email})` })
    .from(schema.invites)
    .innerJoin(schema.workspaces, eq(schema.workspaces.id, schema.invites.workspaceId))
    .leftJoin(schema.users, eq(schema.users.id, schema.invites.invitedBy))
    .where(eq(schema.invites.tokenHash, await sha256Hex(token)))
    .limit(1);
  return rows[0] ?? null;
}

/** Public: what an invite link is for, so the page can show it before sign-in. Only the link holder can call it. */
export const publicInviteRoutes = new Hono<AppEnv>().get("/:token", async (c) => {
  await limitByIp(c.env, c.req.header("cf-connecting-ip"), "invite-view");
  const token = c.req.param("token");
  if (!/^[\w-]{20,100}$/.test(token)) throw new HTTPException(404, { message: "This invite link isn't valid." });
  const r = await findByToken(c.get("db"), token);
  if (!r) throw new HTTPException(404, { message: "This invite link isn't valid. It may have been cancelled or replaced by a newer one." });
  const res: InvitePreview = {
    workspaceName: r.workspaceName,
    email: r.invite.email,
    role: r.invite.role,
    invitedBy: r.inviter,
    status: r.invite.acceptedAt ? "accepted" : r.invite.expiresAt < Date.now() ? "expired" : "pending",
  };
  return c.json(res);
});

/** Signed in: accept an invite addressed to your email. */
export const acceptInviteRoute = new Hono<AppEnv>().post("/accept", async (c) => {
  const { token } = await body(c, tokenSchema);
  const r = await findByToken(c.get("db"), token);
  if (!r) throw new HTTPException(404, { message: "This invite link isn't valid. It may have been cancelled or replaced by a newer one." });
  const user = c.get("user");
  if (user.email.toLowerCase() !== r.invite.email) {
    throw new HTTPException(403, { message: `This invite is for ${r.invite.email}. Sign out, then sign in with that address to accept it.` });
  }
  const db = c.get("db");
  const existing = await db
    .select({ role: schema.memberships.role })
    .from(schema.memberships)
    .where(and(eq(schema.memberships.workspaceId, r.invite.workspaceId), eq(schema.memberships.userId, user.id)))
    .limit(1);
  if (!existing[0]) {
    if (r.invite.acceptedAt) throw new HTTPException(409, { message: "This invite was already used." });
    if (r.invite.expiresAt < Date.now()) throw new HTTPException(410, { message: "This invite has expired. Ask the person who sent it for a new one." });
    await db.insert(schema.memberships).values({ workspaceId: r.invite.workspaceId, userId: user.id, role: r.invite.role, createdAt: Date.now() });
    await audit(db, r.invite.workspaceId, user.id, "member.joined", `${user.email} joined as ${r.invite.role}`);
  }
  await db.update(schema.invites).set({ acceptedAt: r.invite.acceptedAt ?? Date.now() }).where(eq(schema.invites.id, r.invite.id));
  return c.json({ workspaceId: r.invite.workspaceId });
});
