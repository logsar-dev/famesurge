import { Hono } from "hono";
import { asc, eq } from "drizzle-orm";
import { schema } from "@famesurge/db";
import type { GoogleConnectionResponse, GscPropertyResponse } from "@famesurge/shared";
import type { AppEnv } from "../env";
import { decryptSecret } from "../lib/crypto";
import { iso, requirePermission } from "../lib/http";
import { getGoogleConnection, propertiesFor } from "../lib/connections";
import { revokeToken } from "../lib/google";

/** Mounted at /workspaces/:workspaceId/google. Connecting happens at /auth/google/connect. */
export const googleRoutes = new Hono<AppEnv>();

googleRoutes.get("/connections", async (c) => {
  const rows = await c
    .get("db")
    .select({ id: schema.connections.id, email: schema.connections.accountLabel, status: schema.connections.status, createdAt: schema.connections.createdAt })
    .from(schema.connections)
    .where(eq(schema.connections.workspaceId, c.get("workspaceId")))
    .orderBy(asc(schema.connections.createdAt));
  const res: GoogleConnectionResponse[] = rows.map((r) => ({ ...r, createdAt: iso(r.createdAt) }));
  return c.json(res);
});

googleRoutes.get("/connections/:connectionId/properties", async (c) => {
  requirePermission(c, "sites.manage");
  const db = c.get("db");
  const conn = await getGoogleConnection(db, c.get("workspaceId"), c.req.param("connectionId"));
  const res: GscPropertyResponse[] = await propertiesFor(c.env, db, conn, c.get("fetcher"));
  return c.json(res);
});

googleRoutes.delete("/connections/:connectionId", async (c) => {
  requirePermission(c, "sites.manage");
  const db = c.get("db");
  const conn = await getGoogleConnection(db, c.get("workspaceId"), c.req.param("connectionId"));
  try {
    await revokeToken(await decryptSecret(conn.secretCiphertext, c.env.TOKEN_ENCRYPTION_KEY), c.get("fetcher"));
  } catch {
    /* Removing it here matters more than revoking at Google. */
  }
  await db
    .update(schema.sites)
    .set({ gscConnectionId: null, gscProperty: null, syncStatus: "idle", syncError: null })
    .where(eq(schema.sites.gscConnectionId, conn.id));
  await db.delete(schema.connections).where(eq(schema.connections.id, conn.id));
  return c.json({ ok: true });
});
