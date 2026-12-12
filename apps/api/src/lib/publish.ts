import { and, eq } from "drizzle-orm";
import { schema } from "@famesurge/db";
import { alert } from "./alerts";
import type { Bindings, Db } from "../env";
import { decryptSecret, newId, randomToken } from "./crypto";
import { publicPost } from "./content";
import { isPublicHttpsUrl, signWebhook, timedFetch } from "./outbound";
import { sendGhost, sendGitHub, sendWebflow } from "./connectors";

type Post = typeof schema.posts.$inferSelect;
type Site = typeof schema.sites.$inferSelect;
type Destination = typeof schema.destinations.$inferSelect;
type Delivery = typeof schema.deliveries.$inferSelect;
export type EventType = Delivery["eventType"];

/** Seconds to wait after each failed attempt: 1 min, 5 min, 30 min, 2 h, 6 h, 24 h. Then it's marked failed. */
export const RETRY_DELAYS = [60, 300, 1800, 7200, 21_600, 86_400];
/** Cloudflare Queues can delay a message by at most 12 hours. */
const MAX_QUEUE_DELAY = 43_200;

export interface DeliveryMessage {
  deliveryId: string;
}

export const newEventId = () => `evt_${randomToken(12)}`;

/** The JSON body every destination receives for an event. */
export async function eventPayload(env: Bindings, db: Db, type: EventType, eventId: string, site: Site, post: Post | null, now = Date.now()) {
  let data: Record<string, unknown> = {};
  if (post && (type === "post.published" || type === "post.updated")) data = { post: await publicPost(env, db, post, site) };
  else if (post) data = { post: { id: post.id, slug: post.published?.slug ?? post.slug, url: post.liveUrl } };
  return { id: eventId, type, created_at: new Date(now).toISOString(), site_id: site.id, data };
}

/** Records one delivery per active destination and queues them. Returns the created rows. */
export async function emitEvent(env: Bindings, db: Db, site: Site, post: Post | null, type: EventType, only?: string): Promise<Delivery[]> {
  const dests = await db
    .select()
    .from(schema.destinations)
    .where(and(eq(schema.destinations.siteId, site.id), eq(schema.destinations.active, true)));
  const targets = only ? dests.filter((d) => d.id === only) : dests;
  if (targets.length === 0) return [];
  const now = Date.now();
  const eventId = newEventId();
  const body = await eventPayload(env, db, type, eventId, site, post, now);
  const payload = JSON.stringify(body);
  // A delete or unpublish may run after the post row is gone, so it carries the ID the destination gave the post.
  const payloadFor = (d: Destination) =>
    d.kind === "webhook" || !post?.externalIds[d.id]
      ? payload
      : JSON.stringify({ ...body, external_id: post.externalIds[d.id], ...(d.kind === "wordpress" && { wordpress_id: post.externalIds[d.id] }) });
  const rows: Delivery[] = targets.map((d) => ({
    id: newId(),
    siteId: site.id,
    destinationId: d.id,
    postId: post?.id ?? null,
    eventId,
    eventType: type,
    payload: payloadFor(d),
    status: "pending",
    attempts: 0,
    lastStatus: null,
    lastError: null,
    responseMs: null,
    nextAttemptAt: now,
    createdAt: now,
    updatedAt: now,
  }));
  for (const r of rows) await db.insert(schema.deliveries).values(r);
  await env.DELIVERY_QUEUE.sendBatch(rows.map((r) => ({ body: { deliveryId: r.id } })));
  return rows;
}

// ---------------------------------------------------------------- sending

interface AttemptResult {
  ok: boolean;
  status: number | null;
  error: string | null;
  ms: number;
  /** A live URL the destination reported. */
  liveUrl?: string;
  /** IDs to remember on the post, for example the WordPress post ID. */
  externalId?: string;
}

async function sendWebhook(env: Bindings, dest: Destination, d: Delivery, fetcher: typeof fetch): Promise<AttemptResult> {
  if (!isPublicHttpsUrl(dest.url)) return { ok: false, status: null, error: "The webhook address must be a public https:// URL", ms: 0 };
  const secret = await decryptSecret(dest.secretCiphertext, env.TOKEN_ENCRYPTION_KEY);
  const t = Math.floor(Date.now() / 1000);
  const r = await timedFetch(fetcher, dest.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": "FameSurge-Webhooks/1 (+https://famesurge.com)",
      "x-event-id": d.eventId,
      "x-event-type": d.eventType,
      "x-signature": await signWebhook(secret, d.payload, t),
    },
    body: d.payload,
  });
  if (!r.res) return { ok: false, status: null, error: r.error, ms: r.ms };
  const ok = r.res.status >= 200 && r.res.status < 300;
  let liveUrl: string | undefined;
  if (ok) {
    const body = (await r.res.json().catch(() => null)) as { url?: unknown } | null;
    if (typeof body?.url === "string" && /^https?:\/\//.test(body.url)) liveUrl = body.url.slice(0, 2000);
  } else await r.res.body?.cancel();
  const error = ok ? null : r.res.status >= 300 && r.res.status < 400 ? `Redirected (${r.res.status}); use the final address` : `Responded ${r.res.status}`;
  return { ok, status: r.res.status, error, ms: r.ms, liveUrl };
}

/** How a destination is named in messages, e.g. "Ghost at blog.example.com". */
export function destinationLabel(dest: Pick<Destination, "kind" | "url" | "config">): string {
  const host = (() => {
    try {
      return new URL(dest.url).host;
    } catch {
      return dest.url;
    }
  })();
  if (dest.kind === "wordpress") return `WordPress at ${host}`;
  if (dest.kind === "ghost") return `Ghost at ${host}`;
  if (dest.kind === "webflow") return `the Webflow collection ${dest.config.collectionId ?? ""}`.trim();
  if (dest.kind === "github") return `GitHub ${dest.config.repo ?? ""}`.trim();
  return `the webhook at ${host}`;
}

// ------------------------------------------------ WordPress

export function wpBase(url: string) {
  return `${url.replace(/\/+$/, "")}/wp-json/wp/v2`;
}

async function wpAuth(env: Bindings, dest: Destination) {
  const password = await decryptSecret(dest.secretCiphertext, env.TOKEN_ENCRYPTION_KEY);
  return `Basic ${btoa(`${dest.username}:${password.replace(/\s+/g, "")}`)}`;
}

/** Checks the credentials: the account must be able to publish posts. */
export async function testWordPress(url: string, username: string, password: string, fetcher: typeof fetch): Promise<string | null> {
  if (!isPublicHttpsUrl(url)) return "Use the site's public https:// address.";
  const r = await timedFetch(fetcher, `${wpBase(url)}/users/me?context=edit`, {
    headers: { authorization: `Basic ${btoa(`${username}:${password.replace(/\s+/g, "")}`)}`, accept: "application/json" },
  });
  if (!r.res) return `Couldn't reach ${new URL(url).host}: ${r.error}.`;
  if (r.res.status === 401 || r.res.status === 403) return "WordPress refused the username or application password.";
  if (r.res.status === 404) return "This site's REST API isn't available at /wp-json. Check the address, or whether a security plugin blocks it.";
  if (!r.res.ok) return `WordPress answered ${r.res.status}.`;
  const me = (await r.res.json().catch(() => ({}))) as { capabilities?: Record<string, boolean> };
  if (me.capabilities && !me.capabilities.publish_posts) return "This WordPress user can't publish posts. Use an Author, Editor or Administrator account.";
  return null;
}

async function wpTermIds(base: string, auth: string, taxonomy: "categories" | "tags", names: string[], fetcher: typeof fetch): Promise<number[]> {
  const ids: number[] = [];
  for (const name of names) {
    const found = await timedFetch(fetcher, `${base}/${taxonomy}?search=${encodeURIComponent(name)}&per_page=20`, { headers: { authorization: auth } });
    const list = found.res?.ok ? ((await found.res.json()) as Array<{ id: number; name: string }>) : [];
    const match = list.find((t) => t.name.toLowerCase() === name.toLowerCase());
    if (match) {
      ids.push(match.id);
      continue;
    }
    const made = await timedFetch(fetcher, `${base}/${taxonomy}`, { method: "POST", headers: { authorization: auth, "content-type": "application/json" }, body: JSON.stringify({ name }) });
    if (made.res?.ok) ids.push(((await made.res.json()) as { id: number }).id);
  }
  return ids;
}

async function sendWordPress(env: Bindings, db: Db, dest: Destination, d: Delivery, fetcher: typeof fetch): Promise<AttemptResult> {
  const auth = await wpAuth(env, dest);
  const base = wpBase(dest.url);
  const post = d.postId ? (await db.select().from(schema.posts).where(eq(schema.posts.id, d.postId)).limit(1))[0] : undefined;
  const wpId = post?.externalIds[dest.id] ?? (JSON.parse(d.payload) as { wordpress_id?: string }).wordpress_id;
  const json = (body: unknown): RequestInit => ({ method: "POST", headers: { authorization: auth, "content-type": "application/json" }, body: JSON.stringify(body) });
  const fail = (r: { res: Response | null; error: string | null; ms: number }, what: string): AttemptResult => ({
    ok: false,
    status: r.res?.status ?? null,
    error: r.res ? `WordPress answered ${r.res.status} when ${what}` : `${r.error} (${what})`,
    ms: r.ms,
  });

  if (d.eventType === "ping") {
    const err = await testWordPress(dest.url, dest.username, await decryptSecret(dest.secretCiphertext, env.TOKEN_ENCRYPTION_KEY), fetcher);
    return { ok: !err, status: err ? null : 200, error: err, ms: 0 };
  }
  if (d.eventType === "post.deleted" || d.eventType === "post.unpublished") {
    if (!wpId) return { ok: true, status: 200, error: null, ms: 0 };
    const r =
      d.eventType === "post.deleted"
        ? await timedFetch(fetcher, `${base}/posts/${wpId}?force=true`, { method: "DELETE", headers: { authorization: auth } })
        : await timedFetch(fetcher, `${base}/posts/${wpId}`, json({ status: "draft" }));
    if (r.res?.ok || r.res?.status === 404 || r.res?.status === 410) return { ok: true, status: r.res.status, error: null, ms: r.ms };
    return fail(r, d.eventType === "post.deleted" ? "deleting the post" : "unpublishing the post");
  }

  const payload = JSON.parse(d.payload) as { data: { post: { title: string; slug: string; body_html: string; meta_description: string; featured_image: { url: string; alt: string } | null; categories: string[]; tags: string[] } } };
  const p = payload.data.post;
  let featuredMedia: number | undefined;
  if (p.featured_image && post?.published?.featuredImageId) {
    const mediaKey = `${dest.id}:media:${post.published.featuredImageId}`;
    const known = post.externalIds[mediaKey];
    if (known) featuredMedia = Number(known);
    else {
      const [img] = await db.select().from(schema.images).where(eq(schema.images.id, post.published.featuredImageId)).limit(1);
      const obj = img ? await env.IMAGES.get(img.key) : null;
      if (img && obj) {
        const file = img.key.split("/").pop() ?? "image.jpg";
        const up = await timedFetch(
          fetcher,
          `${base}/media`,
          { method: "POST", headers: { authorization: auth, "content-type": img.contentType, "content-disposition": `attachment; filename="${file}"` }, body: await obj.arrayBuffer() },
          30_000,
        );
        if (!up.res?.ok) return fail(up, "uploading the featured image");
        featuredMedia = ((await up.res.json()) as { id: number }).id;
        await timedFetch(fetcher, `${base}/media/${featuredMedia}`, json({ alt_text: img.alt }));
        await rememberExternal(db, post.id, mediaKey, String(featuredMedia));
      }
    }
  }
  const body = {
    title: p.title,
    slug: p.slug,
    content: p.body_html,
    excerpt: p.meta_description,
    status: "publish",
    featured_media: featuredMedia ?? 0,
    categories: await wpTermIds(base, auth, "categories", p.categories, fetcher),
    tags: await wpTermIds(base, auth, "tags", p.tags, fetcher),
  };
  let r = await timedFetch(fetcher, wpId ? `${base}/posts/${wpId}` : `${base}/posts`, json(body), 20_000);
  if (wpId && r.res?.status === 404) r = await timedFetch(fetcher, `${base}/posts`, json(body), 20_000); // deleted in WordPress: create again
  if (!r.res?.ok) return fail(r, "saving the post");
  const saved = (await r.res.json()) as { id: number; link?: string };
  return { ok: true, status: r.res.status, error: null, ms: r.ms, liveUrl: saved.link, externalId: String(saved.id) };
}

async function rememberExternal(db: Db, postId: string, key: string, value: string) {
  const [p] = await db.select({ externalIds: schema.posts.externalIds }).from(schema.posts).where(eq(schema.posts.id, postId)).limit(1);
  if (!p) return;
  await db.update(schema.posts).set({ externalIds: { ...p.externalIds, [key]: value } }).where(eq(schema.posts.id, postId));
}

// ---------------------------------------------------------------- the consumer

/**
 * Handles one queued delivery. Messages that arrive before their retry time are re-queued for the
 * rest of the wait; this is how the 24-hour retry works within the queue's 12-hour delay limit.
 */
export async function processDelivery(env: Bindings, db: Db, msg: DeliveryMessage, deps: { fetcher?: typeof fetch; now?: number } = {}): Promise<"sent" | "retrying" | "failed" | "skipped" | "waiting"> {
  const fetcher = deps.fetcher ?? fetch;
  const now = deps.now ?? Date.now();
  const [d] = await db.select().from(schema.deliveries).where(eq(schema.deliveries.id, msg.deliveryId)).limit(1);
  if (!d || d.status !== "pending") return "skipped";
  if (d.nextAttemptAt && d.nextAttemptAt > now + 30_000) {
    await env.DELIVERY_QUEUE.send({ deliveryId: d.id }, { delaySeconds: Math.min(MAX_QUEUE_DELAY, Math.ceil((d.nextAttemptAt - now) / 1000)) });
    return "waiting";
  }
  const [dest] = await db.select().from(schema.destinations).where(eq(schema.destinations.id, d.destinationId)).limit(1);
  if (!dest) return "skipped";

  let r: AttemptResult;
  try {
    r =
      dest.kind === "wordpress"
        ? await sendWordPress(env, db, dest, d, fetcher)
        : dest.kind === "ghost"
          ? await sendGhost(env, db, dest, d, fetcher)
          : dest.kind === "webflow"
            ? await sendWebflow(env, db, dest, d, fetcher)
            : dest.kind === "github"
              ? await sendGitHub(env, db, dest, d, fetcher)
              : await sendWebhook(env, dest, d, fetcher);
  } catch (err) {
    console.error("delivery failed", d.id, err);
    r = { ok: false, status: null, error: "Something went wrong on our side while sending", ms: 0 };
  }
  const attempts = d.attempts + 1;
  if (r.ok) {
    await db
      .update(schema.deliveries)
      .set({ status: "succeeded", attempts, lastStatus: r.status, lastError: null, responseMs: r.ms, nextAttemptAt: null, updatedAt: now })
      .where(eq(schema.deliveries.id, d.id));
    if (d.postId && (r.liveUrl || r.externalId)) {
      if (r.externalId) await rememberExternal(db, d.postId, dest.id, r.externalId);
      if (r.liveUrl && (d.eventType === "post.published" || d.eventType === "post.updated")) await setLiveUrl(env, db, d.postId, r.liveUrl, fetcher);
    }
    return "sent";
  }
  const delay = RETRY_DELAYS[attempts - 1];
  const giveUp = delay === undefined || d.eventType === "ping";
  await db
    .update(schema.deliveries)
    .set({
      status: giveUp ? "failed" : "pending",
      attempts,
      lastStatus: r.status,
      lastError: r.error,
      responseMs: r.ms,
      nextAttemptAt: giveUp ? null : now + delay * 1000,
      updatedAt: now,
    })
    .where(eq(schema.deliveries.id, d.id));
  // Tell the team after the third failure (about 35 minutes in) and when FameSurge gives up. Test pings don't alert.
  if (d.eventType !== "ping" && (attempts === 3 || giveUp)) await deliveryAlert(env, db, d, dest, attempts, giveUp, r.error);
  if (giveUp) return "failed";
  await env.DELIVERY_QUEUE.send({ deliveryId: d.id }, { delaySeconds: Math.min(MAX_QUEUE_DELAY, delay) });
  return "retrying";
}

async function deliveryAlert(env: Bindings, db: Db, d: Delivery, dest: Destination, attempts: number, giveUp: boolean, error: string | null) {
  const [site] = await db.select().from(schema.sites).where(eq(schema.sites.id, d.siteId)).limit(1);
  if (!site) return;
  const [post] = d.postId ? await db.select({ title: schema.posts.title }).from(schema.posts).where(eq(schema.posts.id, d.postId)).limit(1) : [];
  const what = post ? `“${post.title || "Untitled"}”` : "An article";
  const where = destinationLabel(dest);
  await alert(env, db, site.workspaceId, {
    subject: giveUp ? `Publishing failed on ${site.name}` : `Publishing to ${site.name} keeps failing`,
    lines: [
      `${what} (${d.eventType}) couldn't be sent to ${where} after ${attempts} tries. The last error: ${error ?? "no response"}.`,
      giveUp ? "FameSurge has stopped retrying. Fix the problem on the site, then click Retry now in the delivery log." : "FameSurge keeps retrying for about a day. You can also fix the problem and click Retry now in the delivery log.",
    ],
    path: `/sites/${site.id}/publishing`,
  });
}

/** Sends a failed or waiting delivery again now, with the same event ID. */
export async function retryNow(env: Bindings, db: Db, delivery: Delivery) {
  await db
    .update(schema.deliveries)
    .set({ status: "pending", nextAttemptAt: Date.now(), updatedAt: Date.now() })
    .where(eq(schema.deliveries.id, delivery.id));
  await env.DELIVERY_QUEUE.send({ deliveryId: delivery.id });
}

// ---------------------------------------------------------------- live URL and IndexNow

/** Records where the post lives, then tells IndexNow if the site has verified its key. */
export async function setLiveUrl(env: Bindings, db: Db, postId: string, url: string, fetcher: typeof fetch = fetch) {
  const [row] = await db
    .select({ post: schema.posts, site: schema.sites })
    .from(schema.posts)
    .innerJoin(schema.sites, eq(schema.sites.id, schema.posts.siteId))
    .where(eq(schema.posts.id, postId))
    .limit(1);
  if (!row) return;
  await db.update(schema.posts).set({ liveUrl: url }).where(eq(schema.posts.id, postId));
  await pingIndexNow(row.site, [url], fetcher);
}

export const newIndexNowKey = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");

export function keyFileUrl(site: Pick<Site, "url">, key: string) {
  return `${new URL(site.url).origin}/${key}.txt`;
}

/** Fetches /<key>.txt from the site and checks it holds the key. */
export async function verifyIndexNow(site: Site, fetcher: typeof fetch = fetch): Promise<string | null> {
  if (!site.indexnowKey) return "No key yet.";
  const url = keyFileUrl(site, site.indexnowKey);
  if (!isPublicHttpsUrl(url)) return "The site needs a public https:// address.";
  const r = await timedFetch(fetcher, url, { headers: { accept: "text/plain" } });
  if (!r.res) return `Couldn't reach ${url}: ${r.error}.`;
  if (!r.res.ok) return `${url} answered ${r.res.status}. Upload the key file to the site's root folder.`;
  const text = (await r.res.text()).trim();
  return text === site.indexnowKey ? null : `${url} doesn't contain the key. It should contain only the key, nothing else.`;
}

/** Tells search engines that use IndexNow (Bing, Yandex, Seznam, Naver and others) about new or changed URLs. */
export async function pingIndexNow(site: Site, urls: string[], fetcher: typeof fetch = fetch): Promise<boolean> {
  if (!site.indexnowKey || !site.indexnowVerifiedAt) return false;
  const host = new URL(site.url).host;
  const list = urls.filter((u) => {
    try {
      return new URL(u).host === host;
    } catch {
      return false;
    }
  });
  if (list.length === 0) return false;
  const r = await timedFetch(fetcher, "https://api.indexnow.org/indexnow", {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({ host, key: site.indexnowKey, keyLocation: keyFileUrl(site, site.indexnowKey), urlList: list }),
  });
  return !!r.res && r.res.status < 300;
}
