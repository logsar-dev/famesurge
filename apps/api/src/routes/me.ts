import { Hono } from "hono";
import { asc, eq } from "drizzle-orm";
import { schema } from "@famesurge/db";
import type { MeResponse } from "@famesurge/shared";
import type { AppEnv } from "../env";

export const meRoute = new Hono<AppEnv>().get("/", async (c) => {
  const user = c.get("user");
  const rows = await c
    .get("db")
    .select({ id: schema.workspaces.id, name: schema.workspaces.name, role: schema.memberships.role })
    .from(schema.memberships)
    .innerJoin(schema.workspaces, eq(schema.workspaces.id, schema.memberships.workspaceId))
    .where(eq(schema.memberships.userId, user.id))
    .orderBy(asc(schema.workspaces.name));
  const body: MeResponse = { user, workspaces: rows };
  return c.json(body);
});
