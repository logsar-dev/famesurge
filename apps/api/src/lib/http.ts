import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { z } from "zod";
import { can, type Permission } from "@famesurge/shared";
import type { AppEnv } from "../env";

export async function body<T extends z.ZodTypeAny>(c: Context<AppEnv>, s: T): Promise<z.infer<T>> {
  const json = await c.req.json().catch(() => {
    throw new HTTPException(400, { message: "Send a JSON body" });
  });
  const parsed = s.safeParse(json);
  if (!parsed.success) throw new HTTPException(400, { message: parsed.error.issues[0]?.message ?? "Invalid request" });
  return parsed.data;
}

export function requirePermission(c: Context<AppEnv>, permission: Permission) {
  if (!can(c.get("role"), permission)) throw new HTTPException(403, { message: "Your role in this workspace can't do that" });
}

export const iso = (ms: number) => new Date(ms).toISOString();
