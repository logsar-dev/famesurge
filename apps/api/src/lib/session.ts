import { and, eq, gt } from "drizzle-orm";
import { schema } from "@famesurge/db";
import type { AuthedUser, Db } from "../env";
import { randomToken, sha256Hex } from "./crypto";

export const SESSION_COOKIE = "fs_session";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Creates a session and returns the raw token for the cookie. Only its SHA-256 hash is stored. */
export async function createSession(db: Db, userId: string, userAgent: string | null, now = Date.now()): Promise<string> {
  const token = randomToken(32);
  await db.insert(schema.sessions).values({
    tokenHash: await sha256Hex(token),
    userId,
    expiresAt: now + SESSION_TTL_MS,
    userAgent: userAgent?.slice(0, 255) ?? null,
    createdAt: now,
  });
  return token;
}

export async function getSessionUser(db: Db, token: string, now = Date.now()): Promise<AuthedUser | null> {
  const rows = await db
    .select({ id: schema.users.id, email: schema.users.email, name: schema.users.name, avatarUrl: schema.users.avatarUrl })
    .from(schema.sessions)
    .innerJoin(schema.users, eq(schema.users.id, schema.sessions.userId))
    .where(and(eq(schema.sessions.tokenHash, await sha256Hex(token)), gt(schema.sessions.expiresAt, now)))
    .limit(1);
  return rows[0] ?? null;
}

export async function deleteSession(db: Db, token: string): Promise<void> {
  await db.delete(schema.sessions).where(eq(schema.sessions.tokenHash, await sha256Hex(token)));
}
