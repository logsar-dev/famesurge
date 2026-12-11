import { and, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { schema } from "@famesurge/db";
import type { Bindings, Db } from "../env";
import { tryDecryptSecret } from "./crypto";
import { GoogleApiError, listGscProperties, refreshAccessToken } from "./google";

/** Loads a Google connection that belongs to the workspace, or 404s. */
export async function getGoogleConnection(db: Db, workspaceId: string, connectionId: string) {
  const rows = await db
    .select()
    .from(schema.connections)
    .where(and(eq(schema.connections.id, connectionId), eq(schema.connections.workspaceId, workspaceId), eq(schema.connections.kind, "google")))
    .limit(1);
  if (!rows[0]) throw new HTTPException(404, { message: "That Google connection doesn't exist" });
  return rows[0];
}

/** Lists the Search Console properties a connection can read. Marks the connection broken if Google refuses. */
export async function propertiesFor(env: Bindings, db: Db, conn: { id: string; secretCiphertext: string }, fetcher: typeof fetch) {
  try {
    const refreshToken = await tryDecryptSecret(conn.secretCiphertext, env.TOKEN_ENCRYPTION_KEY);
      if (!refreshToken) throw new GoogleApiError(400, "Stored Google access can't be read. Reconnect Google.", true);
    const token = await refreshAccessToken({ clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, refreshToken }, fetcher);
    const props = await listGscProperties(token, fetcher);
    await db.update(schema.connections).set({ status: "active", lastOkAt: Date.now() }).where(eq(schema.connections.id, conn.id));
    return props;
  } catch (err) {
    if (err instanceof GoogleApiError && err.reauth) {
      await db.update(schema.connections).set({ status: "error" }).where(eq(schema.connections.id, conn.id));
      throw new HTTPException(409, { message: "Google access for this account expired or was removed. Reconnect Google." });
    }
    if (err instanceof GoogleApiError) throw new HTTPException(502, { message: "Search Console didn't answer. Try again in a minute." });
    throw err;
  }
}
