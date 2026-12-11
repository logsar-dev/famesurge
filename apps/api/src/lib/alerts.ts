import { and, eq, inArray } from "drizzle-orm";
import { schema } from "@famesurge/db";
import type { Bindings, Db } from "../env";
import { sendEmail } from "./email";

/** Emails a workspace's owners and editors who haven't turned alerts off. Never throws. */
export async function alert(env: Bindings, db: Db, workspaceId: string, a: { subject: string; lines: string[]; path: string }): Promise<number> {
  try {
    const people = await db
      .select({ email: schema.users.email })
      .from(schema.memberships)
      .innerJoin(schema.users, eq(schema.users.id, schema.memberships.userId))
      .where(and(eq(schema.memberships.workspaceId, workspaceId), inArray(schema.memberships.role, ["owner", "editor"]), eq(schema.users.emailAlerts, true)));
    for (const p of people) {
      await sendEmail(env, {
        to: p.email,
        subject: a.subject,
        lines: a.lines,
        action: { label: "Open FameSurge", url: `${env.APP_URL}${a.path}` },
        footer: "You get these because you're an owner or editor. Turn them off in FameSurge under Settings → Email alerts.",
      }).catch((err) => console.error("alert email failed", err));
    }
    return people.length;
  } catch (err) {
    console.error("alert failed", err);
    return 0;
  }
}
