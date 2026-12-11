import { and, eq, isNotNull, sql } from "drizzle-orm";
import { schema } from "@famesurge/db";
import { alert } from "./alerts";
import type { Bindings, Db, SyncMessage } from "../env";
import { tryDecryptSecret } from "./crypto";
import { GSC_PAGE_SIZE, GoogleApiError, querySearchAnalytics, refreshAccessToken } from "./google";

/** Search Console keeps 16 months of data. */
export const HISTORY_DAYS = 486;
/** Final data usually lands 2-3 days after the day ends. */
export const LAG_DAYS = 3;
/** Most page+query rows stored per site per day (Google returns them by clicks, highest first). */
export const MAX_ROWS_PER_DAY = 10_000;

const DAY_MS = 86_400_000;

export const isoDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const dayMs = (date: string) => Date.parse(`${date}T00:00:00Z`);

/** The newest day with final Search Console data. */
export function latestFinalDate(now = Date.now()): string {
  return isoDate(now - LAG_DAYS * DAY_MS);
}

/** Every day Search Console still keeps, newest first. */
export function backfillDates(now = Date.now()): string[] {
  const newest = dayMs(latestFinalDate(now));
  return Array.from({ length: HISTORY_DAYS }, (_, i) => isoDate(newest - i * DAY_MS));
}

export async function enqueueDays(queue: Queue<SyncMessage>, siteId: string, dates: string[]): Promise<void> {
  for (let i = 0; i < dates.length; i += 100) {
    await queue.sendBatch(dates.slice(i, i + 100).map((date) => ({ body: { siteId, date } })));
  }
}

/** Runs queries in D1 batches when available (one round trip each), otherwise one by one (tests). */
async function runAll(db: Db, queries: unknown[]): Promise<void> {
  const batch = (db as unknown as { batch?: (q: unknown[]) => Promise<unknown> }).batch;
  if (typeof batch === "function") {
    for (let i = 0; i < queries.length; i += 100) await batch.call(db, queries.slice(i, i + 100));
  } else {
    for (const q of queries) await q;
  }
}

/** Daily cron: queue the recent days each linked site is missing. */
export async function scheduleDailySync(env: Bindings, db: Db, now = Date.now()): Promise<number> {
  const sites = await db
    .select({ id: schema.sites.id })
    .from(schema.sites)
    .innerJoin(schema.connections, eq(schema.connections.id, schema.sites.gscConnectionId))
    .where(and(isNotNull(schema.sites.gscProperty), eq(schema.connections.status, "active")));
  // Re-fetch the last week each day: cheap, and it fills any day a failed run missed.
  const dates = Array.from({ length: 7 }, (_, i) => isoDate(dayMs(latestFinalDate(now)) - i * DAY_MS));
  for (const s of sites) await enqueueDays(env.GSC_QUEUE, s.id, dates);
  return sites.length;
}

type Outcome = "done" | "retry" | "dropped";

/** Fetches one day for one site and replaces what's stored for that day. */
export async function syncDay(
  env: Bindings,
  db: Db,
  msg: SyncMessage,
  deps: { fetcher?: typeof fetch; tokenCache?: Map<string, string>; now?: number } = {},
): Promise<Outcome> {
  const fetcher = deps.fetcher ?? fetch;
  const now = deps.now ?? Date.now();
  const rows = await db
    .select({ site: schema.sites, conn: schema.connections })
    .from(schema.sites)
    .innerJoin(schema.connections, eq(schema.connections.id, schema.sites.gscConnectionId))
    .where(eq(schema.sites.id, msg.siteId))
    .limit(1);
  const found = rows[0];
  if (!found?.site.gscProperty || found.conn.status !== "active") return "dropped";
  const { site, conn } = found;

  try {
    let token = deps.tokenCache?.get(conn.id);
    if (!token) {
      const refreshToken = await tryDecryptSecret(conn.secretCiphertext, env.TOKEN_ENCRYPTION_KEY);
      if (!refreshToken) throw new GoogleApiError(400, "Stored Google access can't be read. Reconnect Google.", true);
      token = await refreshAccessToken({ clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, refreshToken }, fetcher);
      deps.tokenCache?.set(conn.id, token);
    }
    const range = { startDate: msg.date, endDate: msg.date };
    const totals = await querySearchAnalytics(token, site.gscProperty!, { ...range, dimensions: ["date"] }, fetcher);
    const detail: Awaited<ReturnType<typeof querySearchAnalytics>> = [];
    for (let startRow = 0; startRow < MAX_ROWS_PER_DAY; startRow += GSC_PAGE_SIZE) {
      const rowLimit = Math.min(GSC_PAGE_SIZE, MAX_ROWS_PER_DAY - startRow);
      const page = await querySearchAnalytics(token, site.gscProperty!, { ...range, dimensions: ["page", "query"], rowLimit, startRow }, fetcher);
      detail.push(...page);
      if (page.length < rowLimit) break;
    }

    const t = totals[0] ?? { clicks: 0, impressions: 0, ctr: 0, position: 0 };
    const queries: unknown[] = [
      db.delete(schema.gscRows).where(and(eq(schema.gscRows.siteId, site.id), eq(schema.gscRows.date, msg.date))),
      db
        .insert(schema.gscTotals)
        .values({ siteId: site.id, date: msg.date, clicks: t.clicks, impressions: t.impressions, ctr: t.ctr, position: t.position, fetchedAt: now })
        .onConflictDoUpdate({
          target: [schema.gscTotals.siteId, schema.gscTotals.date],
          set: { clicks: t.clicks, impressions: t.impressions, ctr: t.ctr, position: t.position, fetchedAt: now },
        }),
    ];
    // D1 allows 100 bound parameters per statement; each row uses 7.
    for (let i = 0; i < detail.length; i += 14) {
      queries.push(
        db.insert(schema.gscRows).values(
          detail.slice(i, i + 14).map((r) => ({
            siteId: site.id,
            date: msg.date,
            page: r.keys?.[0] ?? "",
            query: r.keys?.[1] ?? "",
            clicks: r.clicks,
            impressions: r.impressions,
            position: r.position,
          })),
        ),
      );
    }
    await runAll(db, queries);

    const stored = await db
      .select({ n: sql<number>`count(*)` })
      .from(schema.gscTotals)
      .where(eq(schema.gscTotals.siteId, site.id));
    const done = (stored[0]?.n ?? 0) >= HISTORY_DAYS;
    await db
      .update(schema.sites)
      .set({ lastSyncedAt: now, syncError: null, syncStatus: site.syncStatus === "backfilling" && !done ? "backfilling" : "ok" })
      .where(eq(schema.sites.id, site.id));
    return "done";
  } catch (err) {
    if (err instanceof GoogleApiError && err.reauth) {
      const wasOk = conn.status === "active";
      await db.update(schema.connections).set({ status: "error" }).where(eq(schema.connections.id, conn.id));
      await db.update(schema.sites).set({ syncStatus: "error", syncError: err.message }).where(eq(schema.sites.gscConnectionId, conn.id));
      if (wasOk) {
        await alert(env, db, site.workspaceId, {
          subject: "Search Console stopped syncing",
          lines: [`Google stopped letting FameSurge read Search Console for ${conn.accountLabel}: ${err.message}`, "Reconnect Google on the site's page to start syncing again. Nothing is lost; the missing days fill in after you reconnect."],
          path: `/sites/${site.id}`,
        });
      }
      return "dropped";
    }
    if (err instanceof GoogleApiError && err.retryable) return "retry";
    const message = err instanceof Error ? err.message : "Sync failed";
    await db.update(schema.sites).set({ syncStatus: "error", syncError: message }).where(eq(schema.sites.id, site.id));
    if (site.syncStatus !== "error") {
      await alert(env, db, site.workspaceId, {
        subject: `Search Console sync failed for ${site.name}`,
        lines: [`FameSurge couldn't fetch Search Console data for ${site.name}: ${message}`, "It tries again tomorrow. If it keeps failing, check the property is still linked on the site's Settings tab."],
        path: `/sites/${site.id}/settings`,
      });
    }
    console.error("gsc sync failed", msg, err);
    return "dropped";
  }
}
