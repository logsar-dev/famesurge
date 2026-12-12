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
      return {
        body: new Blob([o.bytes as Uint8Array<ArrayBuffer>]).stream(),
        arrayBuffer: async () => o.bytes.slice().buffer,
        httpMetadata: { contentType: o.contentType },
        httpEtag: '"etag"',
      };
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

/**
 * A fake web for Phase 2 tests: Claude's streaming API answers `claude(prompt)`, and any other URL is looked up in `pages`.
 */
export function fakeServices(opts: { claude?: (prompt: string, system: string) => string; pages?: Record<string, { status?: number; body?: string; headers?: Record<string, string> } | ((init?: RequestInit) => Response | Promise<Response>)> } = {}) {
  const calls: Array<{ url: string; method: string; body: string; headers: Headers }> = [];
  const prompts: Array<{ system: string; prompt: string }> = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : "", headers: new Headers(init?.headers) });
    if (url.startsWith("https://api.anthropic.com")) {
      const b = JSON.parse(String(init?.body)) as { system: string; stream?: boolean; messages: Array<{ content: string | Array<{ type: string; text?: string }> }> };
      const c0 = b.messages[0]!.content;
      const promptText = typeof c0 === "string" ? c0 : c0.map((x) => (x.type === "text" ? x.text : `[${x.type}]`)).join("\n");
      prompts.push({ system: b.system, prompt: promptText });
      const text = opts.claude ? opts.claude(promptText, b.system) : "ok";
      if (!b.stream) return Response.json({ content: [{ type: "text", text }], usage: { input_tokens: 100, output_tokens: 20 } });
      const events = [
        { type: "message_start", message: { usage: { input_tokens: 100, output_tokens: 1 } } },
        ...(text.match(/[\s\S]{1,50}/g) ?? []).map((t) => ({ type: "content_block_delta", delta: { type: "text_delta", text: t } })),
        { type: "message_delta", usage: { output_tokens: 200 } },
      ];
      return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    }
    const key = Object.keys(opts.pages ?? {}).find((k) => (k.endsWith("*") ? url.startsWith(k.slice(0, -1)) : url === k));
    const page = key ? opts.pages![key] : undefined;
    if (!page) return new Response("not found", { status: 404 });
    if (typeof page === "function") return page(init);
    return new Response(page.body ?? "", { status: page.status ?? 200, headers: page.headers });
  }) as typeof fetch;
  return { fetcher, calls, prompts };
}
