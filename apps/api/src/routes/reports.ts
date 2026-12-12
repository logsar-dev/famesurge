import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { and, desc, eq, gt, isNull } from "drizzle-orm";
import { schema } from "@famesurge/db";
import { z } from "zod";
import type { AppEnv } from "../env";
import { audit } from "../lib/audit";
import { newId, randomToken, sha256Hex } from "../lib/crypto";
import { body, iso, requirePermission } from "../lib/http";
import { buildReport, isMonth, lastMonth } from "../lib/report";

/** Mounted at /workspaces/:workspaceId/sites/:siteId. */
export const reportRoutes = new Hono<AppEnv>();

async function siteAndWorkspace(c: Context<AppEnv>) {
  const [row] = await c
    .get("db")
    .select({ site: schema.sites, ws: schema.workspaces })
    .from(schema.sites)
    .innerJoin(schema.workspaces, eq(schema.workspaces.id, schema.sites.workspaceId))
    .where(and(eq(schema.sites.id, c.req.param("siteId") ?? ""), eq(schema.sites.workspaceId, c.get("workspaceId"))))
    .limit(1);
  if (!row) throw new HTTPException(404, { message: "Site not found" });
  return row;
}

const SHARE_DAYS = 90;

reportRoutes.get("/report", async (c) => {
  const { site, ws } = await siteAndWorkspace(c);
  const month = c.req.query("month");
  return c.json(await buildReport(c.env, c.get("db"), site, ws, isMonth(month) ? month : lastMonth()));
});

reportRoutes.get("/report/shares", async (c) => {
  const { site } = await siteAndWorkspace(c);
  const rows = await c
    .get("db")
    .select()
    .from(schema.reportShares)
    .where(and(eq(schema.reportShares.siteId, site.id), isNull(schema.reportShares.revokedAt), gt(schema.reportShares.expiresAt, Date.now())))
    .orderBy(desc(schema.reportShares.createdAt));
  return c.json(rows.map((r) => ({ id: r.id, month: r.month, expiresAt: iso(r.expiresAt), createdAt: iso(r.createdAt) })));
});

/** A link a client can open without an account. The token is shown once; only its hash is kept. */
reportRoutes.post("/report/shares", async (c) => {
  requirePermission(c, "posts.publish");
  const { month } = await body(c, z.object({ month: z.string().refine(isMonth, "Use a month like 2026-11") }));
  const { site } = await siteAndWorkspace(c);
  const token = `rp_${randomToken(24)}`;
  const id = newId();
  const expiresAt = Date.now() + SHARE_DAYS * 86_400_000;
  await c.get("db").insert(schema.reportShares).values({ id, siteId: site.id, month, tokenHash: await sha256Hex(token), createdBy: c.get("user").id, expiresAt, createdAt: Date.now() });
  await audit(c.get("db"), c.get("workspaceId"), c.get("user").id, "report.shared", `Shared the ${month} report for ${site.name}`);
  return c.json({ id, url: `${c.env.APP_URL}/r/${token}`, expiresAt: iso(expiresAt) }, 201);
});

reportRoutes.delete("/report/shares/:shareId", async (c) => {
  requirePermission(c, "posts.publish");
  const { site } = await siteAndWorkspace(c);
  await c.get("db").update(schema.reportShares).set({ revokedAt: Date.now() }).where(and(eq(schema.reportShares.id, c.req.param("shareId")), eq(schema.reportShares.siteId, site.id)));
  return c.json({ ok: true });
});

/** Public: the report behind a share link. */
export const publicReportRoutes = new Hono<AppEnv>().get("/:token", async (c) => {
  const token = c.req.param("token");
  const notFound = () => new HTTPException(404, { message: "This report link has expired or was turned off. Ask for a new one." });
  if (!/^rp_[\w-]{20,}$/.test(token)) throw notFound();
  const db = c.get("db");
  const [row] = await db
    .select({ share: schema.reportShares, site: schema.sites, ws: schema.workspaces })
    .from(schema.reportShares)
    .innerJoin(schema.sites, eq(schema.sites.id, schema.reportShares.siteId))
    .innerJoin(schema.workspaces, eq(schema.workspaces.id, schema.sites.workspaceId))
    .where(and(eq(schema.reportShares.tokenHash, await sha256Hex(token)), isNull(schema.reportShares.revokedAt), gt(schema.reportShares.expiresAt, Date.now())))
    .limit(1);
  if (!row) throw notFound();
  c.header("Cache-Control", "private, no-store");
  c.header("X-Robots-Tag", "noindex");
  return c.json(await buildReport(c.env, db, row.site, row.ws, row.share.month));
});
