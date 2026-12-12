import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { schema, type DestinationConfig } from "@famesurge/db";
import { testGhost, testGitHub, testWebflow } from "../lib/connectors";
import { audit } from "../lib/audit";
import {
  createApiKeySchema,
  createDestinationSchema,
  type ApiKeyCreated,
  type ApiKeyResponse,
  type ApiScope,
  type DeliveryResponse,
  type DestinationCreated,
  type DestinationResponse,
  type IndexNowResponse,
} from "@famesurge/shared";
import type { AppEnv } from "../env";
import { encryptSecret, newId, randomToken, sha256Hex } from "../lib/crypto";
import { body, iso, requirePermission } from "../lib/http";
import { isPublicHttpsUrl } from "../lib/outbound";
import { destinationLabel, emitEvent, keyFileUrl, newIndexNowKey, retryNow, testWordPress, verifyIndexNow } from "../lib/publish";

type Delivery = typeof schema.deliveries.$inferSelect;
type Destination = typeof schema.destinations.$inferSelect;

export const presentDelivery = (d: Delivery, postTitle: string | null = null): DeliveryResponse => ({
  id: d.id,
  destinationId: d.destinationId,
  eventId: d.eventId,
  eventType: d.eventType,
  postId: d.postId,
  postTitle,
  status: d.status,
  attempts: d.attempts,
  lastStatus: d.lastStatus,
  lastError: d.lastError,
  responseMs: d.responseMs,
  nextAttemptAt: d.status === "pending" && d.nextAttemptAt ? iso(d.nextAttemptAt) : null,
  createdAt: iso(d.createdAt),
  updatedAt: iso(d.updatedAt),
});

/** Mounted at /workspaces/:workspaceId/sites/:siteId/publishing. */
export const publishingRoutes = new Hono<AppEnv>();

async function site(c: Context<AppEnv>) {
  const rows = await c
    .get("db")
    .select()
    .from(schema.sites)
    .where(and(eq(schema.sites.id, c.req.param("siteId") ?? ""), eq(schema.sites.workspaceId, c.get("workspaceId"))))
    .limit(1);
  if (!rows[0]) throw new HTTPException(404, { message: "Site not found" });
  return rows[0];
}

async function destination(c: Context<AppEnv>, siteId: string): Promise<Destination> {
  const rows = await c
    .get("db")
    .select()
    .from(schema.destinations)
    .where(and(eq(schema.destinations.id, c.req.param("destinationId") ?? ""), eq(schema.destinations.siteId, siteId)))
    .limit(1);
  if (!rows[0]) throw new HTTPException(404, { message: "Destination not found" });
  return rows[0];
}

/** One line describing where a destination sends articles. */
function destinationDetail(d: Pick<Destination, "kind" | "url" | "username" | "config">): string {
  if (d.kind === "github") return [d.config.repo, d.config.branch, d.config.path].filter(Boolean).join(" · ");
  if (d.kind === "webflow") return [`Collection ${d.config.collectionId}`, d.config.urlPattern].filter(Boolean).join(" · ");
  if (d.kind === "wordpress") return `${d.url} · ${d.username}`;
  return d.url;
}

// --- Destinations --------------------------------------------------------

publishingRoutes.get("/destinations", async (c) => {
  const s = await site(c);
  const db = c.get("db");
  const dests = await db.select().from(schema.destinations).where(eq(schema.destinations.siteId, s.id)).orderBy(schema.destinations.createdAt);
  const res: DestinationResponse[] = [];
  for (const d of dests) {
    const [last] = await db
      .select({ status: schema.deliveries.status, at: schema.deliveries.updatedAt })
      .from(schema.deliveries)
      .where(eq(schema.deliveries.destinationId, d.id))
      .orderBy(desc(schema.deliveries.createdAt))
      .limit(1);
    res.push({ id: d.id, kind: d.kind, detail: destinationDetail(d), url: d.url, username: d.username, active: d.active, createdAt: iso(d.createdAt), lastDelivery: last ? { status: last.status, at: iso(last.at) } : null });
  }
  return c.json(res);
});

publishingRoutes.post("/destinations", async (c) => {
  requirePermission(c, "sites.manage");
  const input = await body(c, createDestinationSchema);
  const s = await site(c);
  let secret: string;
  let username = "";
  let url: string;
  let config: DestinationConfig = {};
  const fetcher = c.get("fetcher");
  const check = (problem: string | null) => {
    if (problem) throw new HTTPException(400, { message: problem });
  };
  switch (input.kind) {
    case "webhook":
      if (!isPublicHttpsUrl(input.url)) throw new HTTPException(400, { message: "Use a public https:// address, not localhost or an IP address." });
      secret = `whsec_${randomToken(24)}`;
      url = input.url;
      break;
    case "wordpress":
      check(await testWordPress(input.url, input.username, input.applicationPassword, fetcher));
      secret = input.applicationPassword.replace(/\s+/g, "");
      username = input.username;
      url = input.url.replace(/\/+$/, "");
      break;
    case "ghost":
      check(await testGhost(input.url, input.adminApiKey, fetcher));
      secret = input.adminApiKey;
      url = input.url.replace(/\/+$/, "");
      break;
    case "webflow":
      config = { collectionId: input.collectionId, bodyField: input.bodyField || undefined, summaryField: input.summaryField || undefined, imageField: input.imageField || undefined, urlPattern: input.urlPattern || undefined };
      check(await testWebflow(config, input.apiToken, fetcher));
      secret = input.apiToken;
      url = input.urlPattern ? new URL(input.urlPattern.replace("{slug}", "")).origin : `https://webflow.com/collections/${input.collectionId}`;
      break;
    case "github":
      config = { repo: input.repo, branch: input.branch || "main", path: input.path || "content/posts/{slug}.md", urlPattern: input.urlPattern || undefined };
      check(await testGitHub(config, input.token, fetcher));
      secret = input.token;
      url = `https://github.com/${input.repo}`;
      break;
  }
  const row: Destination = {
    id: newId(),
    workspaceId: c.get("workspaceId"),
    siteId: s.id,
    kind: input.kind,
    url,
    username,
    config,
    secretCiphertext: await encryptSecret(secret, c.env.TOKEN_ENCRYPTION_KEY),
    active: true,
    createdAt: Date.now(),
  };
  await c.get("db").insert(schema.destinations).values(row);
  await audit(c.get("db"), c.get("workspaceId"), c.get("user").id, "destination.added", `Connected ${destinationLabel(row)} to ${s.name}`);
  const res: DestinationCreated = {
    id: row.id,
    kind: row.kind,
    detail: destinationDetail(row),
    url: row.url,
    username,
    active: true,
    createdAt: iso(row.createdAt),
    lastDelivery: null,
    ...(input.kind === "webhook" && { signingSecret: secret }),
  };
  return c.json(res, 201);
});

publishingRoutes.patch("/destinations/:destinationId", async (c) => {
  requirePermission(c, "sites.manage");
  const s = await site(c);
  const d = await destination(c, s.id);
  const { active } = (await c.req.json().catch(() => ({}))) as { active?: unknown };
  if (typeof active !== "boolean") throw new HTTPException(400, { message: "Send { active: true | false }" });
  await c.get("db").update(schema.destinations).set({ active }).where(eq(schema.destinations.id, d.id));
  await audit(c.get("db"), c.get("workspaceId"), c.get("user").id, active ? "destination.enabled" : "destination.disabled", `Turned ${active ? "on" : "off"} publishing to ${destinationLabel(d)}`);
  return c.json({ ok: true });
});

publishingRoutes.post("/destinations/:destinationId/rotate", async (c) => {
  requirePermission(c, "sites.manage");
  const s = await site(c);
  const d = await destination(c, s.id);
  if (d.kind !== "webhook") throw new HTTPException(400, { message: "Only webhooks have a signing secret to rotate." });
  const secret = `whsec_${randomToken(24)}`;
  await c
    .get("db")
    .update(schema.destinations)
    .set({ secretCiphertext: await encryptSecret(secret, c.env.TOKEN_ENCRYPTION_KEY) })
    .where(eq(schema.destinations.id, d.id));
  await audit(c.get("db"), c.get("workspaceId"), c.get("user").id, "destination.secret_rotated", `Made a new signing secret for the webhook at ${new URL(d.url).host}`);
  return c.json({ signingSecret: secret });
});

publishingRoutes.delete("/destinations/:destinationId", async (c) => {
  requirePermission(c, "sites.manage");
  const s = await site(c);
  const d = await destination(c, s.id);
  await c.get("db").delete(schema.destinations).where(eq(schema.destinations.id, d.id));
  await audit(c.get("db"), c.get("workspaceId"), c.get("user").id, "destination.removed", `Removed ${destinationLabel(d)} from ${s.name}`);
  return c.json({ ok: true });
});

publishingRoutes.post("/destinations/:destinationId/test", async (c) => {
  requirePermission(c, "sites.manage");
  const s = await site(c);
  const d = await destination(c, s.id);
  const [row] = await emitEvent(c.env, c.get("db"), s, null, "ping", d.id);
  if (!row) throw new HTTPException(409, { message: "Turn this destination on to send a test." });
  return c.json(presentDelivery(row), 201);
});

// --- Delivery log --------------------------------------------------------

publishingRoutes.get("/deliveries", async (c) => {
  const s = await site(c);
  const db = c.get("db");
  const limit = Math.min(100, Math.max(1, Number(c.req.query("limit") ?? 50) || 50));
  const rows = await db.select().from(schema.deliveries).where(eq(schema.deliveries.siteId, s.id)).orderBy(desc(schema.deliveries.createdAt)).limit(limit);
  const ids = [...new Set(rows.map((r) => r.postId).filter((x): x is string => !!x))];
  const titles = ids.length ? await db.select({ id: schema.posts.id, title: schema.posts.title }).from(schema.posts).where(inArray(schema.posts.id, ids)) : [];
  const byId = new Map(titles.map((t) => [t.id, t.title]));
  return c.json(rows.map((r) => presentDelivery(r, r.postId ? (byId.get(r.postId) ?? null) : null)));
});

publishingRoutes.post("/deliveries/:deliveryId/retry", async (c) => {
  requirePermission(c, "sites.manage");
  const s = await site(c);
  const [d] = await c
    .get("db")
    .select()
    .from(schema.deliveries)
    .where(and(eq(schema.deliveries.id, c.req.param("deliveryId")), eq(schema.deliveries.siteId, s.id)))
    .limit(1);
  if (!d) throw new HTTPException(404, { message: "Delivery not found" });
  if (d.status === "succeeded") throw new HTTPException(409, { message: "This delivery already succeeded." });
  await retryNow(c.env, c.get("db"), d);
  return c.json({ ok: true });
});

// --- API keys -------------------------------------------------------------

const presentKey = (k: typeof schema.apiKeys.$inferSelect): ApiKeyResponse => ({
  id: k.id,
  name: k.name,
  prefix: k.prefix,
  scopes: k.scopes as ApiScope[],
  lastUsedAt: k.lastUsedAt ? iso(k.lastUsedAt) : null,
  createdAt: iso(k.createdAt),
});

publishingRoutes.get("/api-keys", async (c) => {
  requirePermission(c, "sites.manage");
  const s = await site(c);
  const rows = await c
    .get("db")
    .select()
    .from(schema.apiKeys)
    .where(and(eq(schema.apiKeys.siteId, s.id), isNull(schema.apiKeys.revokedAt)))
    .orderBy(desc(schema.apiKeys.createdAt));
  return c.json(rows.map(presentKey));
});

publishingRoutes.post("/api-keys", async (c) => {
  requirePermission(c, "sites.manage");
  const input = await body(c, createApiKeySchema);
  const s = await site(c);
  const key = `sk_live_${randomToken(32)}`;
  const row = {
    id: newId(),
    workspaceId: c.get("workspaceId"),
    siteId: s.id,
    name: input.name,
    prefix: key.slice(0, 14),
    hash: await sha256Hex(key),
    scopes: [...new Set(input.scopes)],
    lastUsedAt: null,
    revokedAt: null,
    createdBy: c.get("user").id,
    createdAt: Date.now(),
  };
  await c.get("db").insert(schema.apiKeys).values(row);
  await audit(c.get("db"), c.get("workspaceId"), c.get("user").id, "api_key.created", `Created the API key “${row.name}” (${row.prefix}…) for ${s.name}`);
  const res: ApiKeyCreated = { ...presentKey(row), key };
  return c.json(res, 201);
});

publishingRoutes.delete("/api-keys/:keyId", async (c) => {
  requirePermission(c, "sites.manage");
  const s = await site(c);
  await c
    .get("db")
    .update(schema.apiKeys)
    .set({ revokedAt: Date.now() })
    .where(and(eq(schema.apiKeys.id, c.req.param("keyId")), eq(schema.apiKeys.siteId, s.id), isNull(schema.apiKeys.revokedAt)));
  const [k] = await c.get("db").select({ name: schema.apiKeys.name, prefix: schema.apiKeys.prefix }).from(schema.apiKeys).where(and(eq(schema.apiKeys.id, c.req.param("keyId")), eq(schema.apiKeys.siteId, s.id)));
  if (k) await audit(c.get("db"), c.get("workspaceId"), c.get("user").id, "api_key.revoked", `Revoked the API key “${k.name}” (${k.prefix}…) for ${s.name}`);
  return c.json({ ok: true });
});

// --- IndexNow -------------------------------------------------------------

publishingRoutes.get("/indexnow", async (c) => {
  const s = await site(c);
  let key = s.indexnowKey;
  if (!key) {
    key = newIndexNowKey();
    await c.get("db").update(schema.sites).set({ indexnowKey: key }).where(eq(schema.sites.id, s.id));
  }
  const res: IndexNowResponse = { key, keyFileUrl: keyFileUrl(s, key), verifiedAt: s.indexnowVerifiedAt ? iso(s.indexnowVerifiedAt) : null };
  return c.json(res);
});

publishingRoutes.post("/indexnow/verify", async (c) => {
  requirePermission(c, "sites.manage");
  const s = await site(c);
  const problem = await verifyIndexNow(s, c.get("fetcher"));
  const verifiedAt = problem ? null : Date.now();
  await c.get("db").update(schema.sites).set({ indexnowVerifiedAt: verifiedAt }).where(eq(schema.sites.id, s.id));
  if (problem) throw new HTTPException(400, { message: problem });
  return c.json({ key: s.indexnowKey!, keyFileUrl: keyFileUrl(s, s.indexnowKey!), verifiedAt: iso(verifiedAt!) } satisfies IndexNowResponse);
});
