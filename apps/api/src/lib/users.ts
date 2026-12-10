import { eq } from "drizzle-orm";
import { schema } from "@famesurge/db";
import type { AuthedUser, Db } from "../env";
import type { GoogleProfile } from "./google";
import { newId } from "./crypto";

/** Finds the user by Google sub, then by email (linking the Google account), or creates one. */
export async function upsertGoogleUser(db: Db, p: GoogleProfile, now = Date.now()): Promise<AuthedUser> {
  const bySub = await db.select().from(schema.users).where(eq(schema.users.googleSub, p.sub)).limit(1);
  const byEmail = bySub[0] ? [] : await db.select().from(schema.users).where(eq(schema.users.email, p.email)).limit(1);
  const existing = bySub[0] ?? byEmail[0];

  if (existing) {
    await db
      .update(schema.users)
      .set({ googleSub: p.sub, email: p.email, name: p.name ?? existing.name, avatarUrl: p.picture ?? existing.avatarUrl, lastLoginAt: now })
      .where(eq(schema.users.id, existing.id));
    return { id: existing.id, email: p.email, name: p.name ?? existing.name, avatarUrl: p.picture ?? existing.avatarUrl };
  }

  const id = newId();
  await db.insert(schema.users).values({ id, email: p.email, name: p.name, avatarUrl: p.picture, googleSub: p.sub, createdAt: now, lastLoginAt: now });
  return { id, email: p.email, name: p.name, avatarUrl: p.picture };
}
