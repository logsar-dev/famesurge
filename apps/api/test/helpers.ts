import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { schema } from "@famesurge/db";
import { createApp } from "../src/app";
import type { Bindings, Db } from "../src/env";
import { createSession } from "../src/lib/session";
import { newId } from "../src/lib/crypto";

export const APP_URL = "http://localhost:5173";

export const env: Bindings = {
  DB: undefined as unknown as D1Database,
  APP_URL,
  API_URL: "http://localhost:8787",
  GOOGLE_CLIENT_ID: "test-client",
  GOOGLE_CLIENT_SECRET: "test-secret",
  TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  SESSION_SECRET: "test-session-secret",
  COOKIE_SECURE: "false",
};

/** A fresh in-memory database with every migration applied. */
export function makeDb(): Db {
  const sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON");
  const dir = join(__dirname, "..", "migrations");
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".sql")).sort()) {
    for (const stmt of readFileSync(join(dir, f), "utf8").split("--> statement-breakpoint")) {
      if (stmt.trim()) sqlite.exec(stmt);
    }
  }
  return drizzle(sqlite, { schema }) as unknown as Db;
}

export function setup(fetcher?: typeof fetch) {
  const db = makeDb();
  const app = createApp({ getDb: () => db, fetcher });
  const request = (path: string, init: RequestInit & { cookie?: string } = {}) => {
    const headers = new Headers(init.headers);
    if (init.cookie) headers.set("cookie", init.cookie);
    if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
    return app.request(path, { ...init, headers }, env);
  };
  const signIn = async (email: string) => {
    const id = newId();
    await db.insert(schema.users).values({ id, email, name: email.split("@")[0] ?? null, createdAt: Date.now() });
    const token = await createSession(db, id, "vitest");
    return { id, cookie: `fs_session=${token}` };
  };
  return { db, app, request, signIn };
}
