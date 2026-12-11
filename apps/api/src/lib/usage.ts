import { and, eq, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { schema } from "@famesurge/db";
import type { Db } from "../env";
import type { Usage } from "./llm";

/** AI generations (outlines and drafts) a workspace may start per UTC day. */
export const DAILY_AI_LIMIT = 40;
/** AI images a workspace may generate per UTC day. */
export const DAILY_IMAGE_LIMIT = 30;

export const today = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);
const U = schema.aiUsage;

/** Counts one generation against today's limit, or refuses with 429 when the limit is reached. */
export async function reserveGeneration(db: Db, workspaceId: string, now = Date.now()): Promise<void> {
  const day = today(now);
  const rows = await db
    .insert(U)
    .values({ workspaceId, day, generations: 1 })
    .onConflictDoUpdate({ target: [U.workspaceId, U.day], set: { generations: sql`${U.generations} + 1` } })
    .returning({ n: U.generations });
  if ((rows[0]?.n ?? 0) > DAILY_AI_LIMIT) {
    await releaseGeneration(db, workspaceId, now);
    throw new HTTPException(429, { message: `This workspace has used today's ${DAILY_AI_LIMIT} AI generations. The limit resets at midnight UTC.` });
  }
}

/** Gives back a generation that failed before producing anything. */
export async function releaseGeneration(db: Db, workspaceId: string, now = Date.now()): Promise<void> {
  await db
    .update(U)
    .set({ generations: sql`max(${U.generations} - 1, 0)` })
    .where(and(eq(U.workspaceId, workspaceId), eq(U.day, today(now))));
}

export async function recordUsage(db: Db, workspaceId: string, usage: Usage, now = Date.now()): Promise<void> {
  await db
    .update(U)
    .set({ inputTokens: sql`${U.inputTokens} + ${usage.inputTokens}`, outputTokens: sql`${U.outputTokens} + ${usage.outputTokens}` })
    .where(and(eq(U.workspaceId, workspaceId), eq(U.day, today(now))));
}

export async function usedToday(db: Db, workspaceId: string, now = Date.now()): Promise<number> {
  const rows = await db.select({ n: U.generations }).from(U).where(and(eq(U.workspaceId, workspaceId), eq(U.day, today(now)))).limit(1);
  return rows[0]?.n ?? 0;
}

/** Counts one image against today's image limit, or refuses with 429. */
export async function reserveImage(db: Db, workspaceId: string, now = Date.now()): Promise<void> {
  const day = today(now);
  const rows = await db
    .insert(U)
    .values({ workspaceId, day, images: 1 })
    .onConflictDoUpdate({ target: [U.workspaceId, U.day], set: { images: sql`${U.images} + 1` } })
    .returning({ n: U.images });
  if ((rows[0]?.n ?? 0) > DAILY_IMAGE_LIMIT) {
    await releaseImage(db, workspaceId, now);
    throw new HTTPException(429, { message: `This workspace has used today's ${DAILY_IMAGE_LIMIT} AI images. The limit resets at midnight UTC.` });
  }
}

export async function releaseImage(db: Db, workspaceId: string, now = Date.now()): Promise<void> {
  await db
    .update(U)
    .set({ images: sql`max(${U.images} - 1, 0)` })
    .where(and(eq(U.workspaceId, workspaceId), eq(U.day, today(now))));
}

export async function imagesToday(db: Db, workspaceId: string, now = Date.now()): Promise<number> {
  const rows = await db.select({ n: U.images }).from(U).where(and(eq(U.workspaceId, workspaceId), eq(U.day, today(now)))).limit(1);
  return rows[0]?.n ?? 0;
}
