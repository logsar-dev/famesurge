import { schema } from "@famesurge/db";
import type { Db } from "../env";
import { newId } from "./crypto";

/** Records who did what. Never throws: a failed audit write must not undo the action. */
export async function audit(db: Db, workspaceId: string, actorId: string | null, action: string, summary: string): Promise<void> {
  try {
    await db.insert(schema.auditLog).values({ id: newId(), workspaceId, actorId, action, summary: summary.slice(0, 300), createdAt: Date.now() });
  } catch (err) {
    console.error("audit write failed", action, err);
  }
}
