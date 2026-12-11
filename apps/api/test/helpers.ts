import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { schema } from "@famesurge/db";
import { createApp } from "../src/app";
import type { Bindings, Db, SyncMessage } from "../src/env";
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
  GSC_QUEUE: undefined as unknown as Queue<SyncMessage>,
  IMAGES: undefined as unknown as R2Bucket,
  DELIVERY_QUEUE: undefined as unknown as Queue<{ deliveryId: string }>,
};

/** A queue that records messages and their delays. */
export function recordingQueue<T>() {
  const sent: Array<{ body: T; delaySeconds?: number }> = [];
  const queue = {
    send: async (body: T, opts?: { delaySeconds?: number }) => void sent.push({ body, delaySeconds: opts?.delaySeconds }),
    sendBatch: async (msgs: Iterable<{ body: T; delaySeconds?: number }>) => {
      for (const m of msgs) sent.push({ body: m.body, delaySeconds: m.delaySeconds });
    },
  } as unknown as Queue<T>;
  return { queue, sent };
}

/** An in-memory R2 bucket with the calls the API uses. */
export function fakeBucket() {
  const objects = new Map<string, { bytes: Uint8Array; contentType?: string }>();
  const bucket = {
    put: async (key: string, value: Uint8Array, opts?: { httpMetadata?: { contentType?: string } }) => {
      objects.set(key, { bytes: new Uint8Array(value), contentType: opts?.httpMetadata?.contentType });
      return {};
    },
    get: async (key: string) => {
      const o = objects.get(key);
      if (!o) return null;
      return { body: new Blob([o.bytes as Uint8Array<ArrayBuffer>]).stream(), httpMetadata: { contentType: o.contentType }, httpEtag: '"etag"' };
    },
    delete: async (keys: string | string[]) => {
      for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k);
    },
  } as unknown as R2Bucket;
  return { bucket, objects };
}

/** A queue that records what was sent. */
export function fakeQueue() {
  const sent: SyncMessage[] = [];
  const queue = {
    send: async (body: SyncMessage) => void sent.push(body),
    sendBatch: async (msgs: Iterable<{ body: SyncMessage }>) => {
      for (const m of msgs) sent.push(m.body);
    },
  } as unknown as Queue<SyncMessage>;
  return { queue, sent };
}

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

/** Records emails instead of sending them. */
export function fakeEmail() {
  const mail: Array<{ to: string; subject: string; text: string; html?: string; from: unknown }> = [];
  const sender = { send: async (m: { to: unknown; subject: string; text: string; html?: string; from: unknown }) => { mail.push({ ...m, to: String(m.to) }); return { messageId: `m${mail.length}` }; } };
  return { sender, mail };
}

/** The first link in an email's text. */
export const linkIn = (text: string) => /https?:\/\/\S+/.exec(text)?.[0] ?? "";

export function setup(fetcher?: typeof fetch) {
  const db = makeDb();
  const app = createApp({ getDb: () => db, fetcher });
  const { queue, sent } = fakeQueue();
  const { bucket, objects } = fakeBucket();
  const deliveries = recordingQueue<{ deliveryId: string }>();
  const email = fakeEmail();
  const testEnv: Bindings = { ...env, GSC_QUEUE: queue, IMAGES: bucket, DELIVERY_QUEUE: deliveries.queue, EMAIL: email.sender };
  const request = (path: string, init: RequestInit & { cookie?: string } = {}) => {
    const headers = new Headers(init.headers);
    if (init.cookie) headers.set("cookie", init.cookie);
    if (typeof init.body === "string" && !headers.has("content-type")) headers.set("content-type", "application/json");
    return app.request(path, { ...init, headers }, testEnv);
  };
  const signIn = async (email: string) => {
    const id = newId();
    await db.insert(schema.users).values({ id, email, name: email.split("@")[0] ?? null, createdAt: Date.now() });
    const token = await createSession(db, id, "vitest");
    return { id, cookie: `fs_session=${token}` };
  };
  return { db, app, request, signIn, sent, env: testEnv, objects, deliveries: deliveries.sent, mail: email.mail };
}
