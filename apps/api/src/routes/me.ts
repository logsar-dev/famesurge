import { Hono } from "hono";
import { asc, eq } from "drizzle-orm";
import { schema } from "@famesurge/db";
import { updateMeSchema, type MeResponse } from "@famesurge/shared";
import type { AppEnv } from "../env";
import { body } from "../lib/http";

export const meRoute = new Hono<AppEnv>()
  .get("/", async (c) => {
    const user = c.get("user");
    const db = c.get("db");
    const rows = await db
      .select({ id: schema.workspaces.id, name: schema.workspaces.name, role: schema.memberships.role })
      .from(schema.memberships)
      .innerJoin(schema.workspaces, eq(schema.workspaces.id, schema.memberships.workspaceId))
      .where(eq(schema.memberships.userId, user.id))
      .orderBy(asc(schema.workspaces.name));
    const prefs = await db.select({ emailAlerts: schema.users.emailAlerts }).from(schema.users).where(eq(schema.users.id, user.id)).limit(1);
    const res: MeResponse = { user, workspaces: rows, emailAlerts: prefs[0]?.emailAlerts ?? true };
    return c.json(res);
  })
  .patch("/", async (c) => {
    const input = await body(c, updateMeSchema);
    const set: Partial<typeof schema.users.$inferInsert> = {};
    if (input.emailAlerts !== undefined) set.emailAlerts = input.emailAlerts;
    if (input.name !== undefined) set.name = input.name;
    if (Object.keys(set).length) await c.get("db").update(schema.users).set(set).where(eq(schema.users.id, c.get("user").id));
    return c.json({ ok: true });
  });
