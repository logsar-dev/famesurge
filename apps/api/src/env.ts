import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import type { schema } from "@famesurge/db";
import type { Role } from "@famesurge/shared";

export interface Bindings {
  DB: D1Database;
  APP_URL: string;
  API_URL: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  TOKEN_ENCRYPTION_KEY: string;
  SESSION_SECRET: string;
  COOKIE_SECURE: string;
  LLM_API_KEY?: string;
}

/** Works with D1 in production and better-sqlite3 in tests. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Db = BaseSQLiteDatabase<"sync" | "async", any, typeof schema>;

export interface AuthedUser {
  id: string;
  email: string;
  name: string | null;
  avatarUrl: string | null;
}

export interface Variables {
  db: Db;
  user: AuthedUser;
  workspaceId: string;
  role: Role;
}

export type AppEnv = { Bindings: Bindings; Variables: Variables };
