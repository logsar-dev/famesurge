import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { schema } from "@famesurge/db";
import { APP_URL, setup } from "./helpers";
import { HISTORY_DAYS, MAX_ROWS_PER_DAY, backfillDates, latestFinalDate, scheduleDailySync, syncDay } from "../src/lib/sync";

const json = (data: unknown) => JSON.stringify(data);

/** A stand-in for Google's OAuth and Search Console endpoints. */
function fakeGoogle(opts: { refreshFails?: boolean; scopes?: string; detailRows?: number; analyticsStatus?: number } = {}) {
  const calls: Array<{ url: string; body?: unknown }> = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body instanceof URLSearchParams ? Object.fromEntries(init.body) : undefined;
    calls.push({ url, body });
    if (url.includes("oauth2.googleapis.com/token")) {
      const b = body as Record<string, string>;
      if (b.grant_type === "refresh_token") {
        return opts.refreshFails ? Response.json({ error: "invalid_grant" }, { status: 400 }) : Response.json({ access_token: "fresh" });
      }
      return Response.json({
        access_token: "at",
        refresh_token: "rt-secret",
        scope: opts.scopes ?? "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/webmasters.readonly",
      });
    }
    if (url.includes("userinfo")) return Response.json({ sub: "g-1", email: "owner@x.com", email_verified: true, name: "Owner" });
    if (url.includes("oauth2.googleapis.com/revoke")) return new Response("");
    if (url.endsWith("/webmasters/v3/sites")) {
      return Response.json({
        siteEntry: [
          { siteUrl: "sc-domain:example.com", permissionLevel: "siteOwner" },
          { siteUrl: "https://other.com/", permissionLevel: "siteUnverifiedUser" },
        ],
      });
    }
    if (url.includes("searchAnalytics/query")) {
      if (opts.analyticsStatus) return Response.json({ error: { message: "nope" } }, { status: opts.analyticsStatus });
      const b = body as { dimensions: string[]; startRow?: number; rowLimit?: number };
      if (b.dimensions.join() === "date") return Response.json({ rows: [{ keys: [], clicks: 12, impressions: 400, ctr: 0.03, position: 8.2 }] });
      const total = opts.detailRows ?? 3;
      const start = b.startRow ?? 0;
      const n = Math.max(0, Math.min(b.rowLimit ?? 25000, total - start));
      return Response.json({
        rows: Array.from({ length: n }, (_, i) => ({ keys: [`https://example.com/p${start + i}`, `query ${start + i}`], clicks: 1, impressions: 10, ctr: 0.1, position: 5 })),
      });
    }
    return new Response("not mocked", { status: 500 });
  }) as typeof fetch;
  return { fetcher, calls };
}

async function withSite(g = fakeGoogle()) {
  const t = setup(g.fetcher);
  const owner = await t.signIn("owner@x.com");
  const ws = (await (await t.request("/workspaces", { method: "POST", cookie: owner.cookie, body: json({ name: "Acme" }) })).json()) as { id: string };
  const created = await t.request(`/workspaces/${ws.id}/sites`, {
    method: "POST",
    cookie: owner.cookie,
    body: json({ name: "Example", url: "https://Example.com/blog/", niche: "Gardening", voiceProfile: { tone: "Friendly" } }),
  });
  expect(created.status).toBe(201);
  const site = (await created.json()) as { id: string; url: string };
  return { ...t, g, owner, ws, site };
}

/** Runs the connect flow through the callback and returns the new connection id. */
async function connectGoogle(t: Awaited<ReturnType<typeof withSite>>) {
  const start = await t.request(`/auth/google/connect?workspace=${t.ws.id}&site=${t.site.id}`, { cookie: t.owner.cookie });
  expect(start.status).toBe(302);
  const url = new URL(start.headers.get("location")!);
  expect(url.searchParams.get("scope")).toContain("webmasters.readonly");
  expect(url.searchParams.get("access_type")).toBe("offline");
  const oauth = start.headers.get("set-cookie")!.split(";")[0]!;
  const cb = await t.request(`/auth/google/callback?code=c&state=${url.searchParams.get("state")}`, { cookie: `${oauth}; ${t.owner.cookie}` });
  return cb;
}

describe("sites", () => {
  it("creates a site with a normalised address and rejects duplicates", async () => {
    const t = await withSite();
    expect(t.site.url).toBe("https://example.com/blog");
    const dup = await t.request(`/workspaces/${t.ws.id}/sites`, { method: "POST", cookie: t.owner.cookie, body: json({ name: "Again", url: "https://example.com/blog" }) });
    expect(dup.status).toBe(409);
    const bad = await t.request(`/workspaces/${t.ws.id}/sites`, { method: "POST", cookie: t.owner.cookie, body: json({ name: "Bad", url: "example.com" }) });
    expect(bad.status).toBe(400);
  });

  it("updates and deletes a site; writers can read but not change", async () => {
    const t = await withSite();
    const writer = await t.signIn("writer@x.com");
    await t.request(`/workspaces/${t.ws.id}/members`, { method: "POST", cookie: t.owner.cookie, body: json({ email: "writer@x.com", role: "writer" }) });
    expect((await t.request(`/workspaces/${t.ws.id}/sites`, { cookie: writer.cookie })).status).toBe(200);
    expect((await t.request(`/workspaces/${t.ws.id}/sites/${t.site.id}`, { method: "PATCH", cookie: writer.cookie, body: json({ name: "Mine" }) })).status).toBe(403);

    const upd = await t.request(`/workspaces/${t.ws.id}/sites/${t.site.id}`, { method: "PATCH", cookie: t.owner.cookie, body: json({ niche: "Home", voiceProfile: { audience: "New gardeners" } }) });
    const got = (await upd.json()) as { niche: string; voiceProfile: { audience: string } };
    expect(got.niche).toBe("Home");
    expect(got.voiceProfile.audience).toBe("New gardeners");
    expect((await t.request(`/workspaces/${t.ws.id}/sites/${t.site.id}`, { method: "DELETE", cookie: t.owner.cookie })).status).toBe(200);
    expect((await t.request(`/workspaces/${t.ws.id}/sites/${t.site.id}`, { cookie: t.owner.cookie })).status).toBe(404);
  });

  it("keeps sites inside their workspace", async () => {
    const t = await withSite();
    const other = await t.signIn("other@x.com");
    const ws2 = (await (await t.request("/workspaces", { method: "POST", cookie: other.cookie, body: json({ name: "Other" }) })).json()) as { id: string };
    expect((await t.request(`/workspaces/${ws2.id}/sites/${t.site.id}`, { cookie: other.cookie })).status).toBe(404);
  });
});

describe("connecting Google", () => {
  it("stores an encrypted refresh token and never returns it", async () => {
    const t = await withSite();
    const cb = await connectGoogle(t);
    expect(cb.headers.get("location")).toBe(`${APP_URL}/sites/${t.site.id}?google=connected`);
    const rows = await t.db.select().from(schema.connections);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.secretCiphertext).not.toContain("rt-secret");
    const list = await t.request(`/workspaces/${t.ws.id}/google/connections`, { cookie: t.owner.cookie });
    const text = await list.text();
    expect(text).toContain("owner@x.com");
    expect(text).not.toContain("rt-secret");
    expect(text).not.toContain(rows[0]!.secretCiphertext);
  });

  it("reconnecting the same account updates the existing connection", async () => {
    const t = await withSite();
    await connectGoogle(t);
    await connectGoogle(t);
    expect(await t.db.select().from(schema.connections)).toHaveLength(1);
  });

  it("refuses when the Search Console box was unticked", async () => {
    const t = await withSite(fakeGoogle({ scopes: "openid email" }));
    const cb = await connectGoogle(t);
    expect(cb.headers.get("location")).toBe(`${APP_URL}/sites/${t.site.id}?google=scope`);
    expect(await t.db.select().from(schema.connections)).toHaveLength(0);
  });

  it("requires sites.manage to connect", async () => {
    const t = await withSite();
    const viewer = await t.signIn("viewer@x.com");
    await t.request(`/workspaces/${t.ws.id}/members`, { method: "POST", cookie: t.owner.cookie, body: json({ email: "viewer@x.com", role: "viewer" }) });
    const start = await t.request(`/auth/google/connect?workspace=${t.ws.id}`, { cookie: viewer.cookie });
    expect(start.headers.get("location")).toBe(`${APP_URL}/?google=forbidden`);
  });

  it("lists readable properties, links one and queues the 16-month backfill", async () => {
    const t = await withSite();
    await connectGoogle(t);
    const [conn] = await t.db.select().from(schema.connections);
    const props = (await (await t.request(`/workspaces/${t.ws.id}/google/connections/${conn!.id}/properties`, { cookie: t.owner.cookie })).json()) as Array<{ property: string }>;
    expect(props.map((p) => p.property)).toEqual(["sc-domain:example.com"]);

    const wrong = await t.request(`/workspaces/${t.ws.id}/sites/${t.site.id}/gsc`, { method: "PUT", cookie: t.owner.cookie, body: json({ connectionId: conn!.id, property: "https://other.com/" }) });
    expect(wrong.status).toBe(400);

    const linked = await t.request(`/workspaces/${t.ws.id}/sites/${t.site.id}/gsc`, { method: "PUT", cookie: t.owner.cookie, body: json({ connectionId: conn!.id, property: "sc-domain:example.com" }) });
    expect(linked.status).toBe(200);
    expect(((await linked.json()) as { sync: { status: string } }).sync.status).toBe("backfilling");
    expect(t.sent).toHaveLength(HISTORY_DAYS);
    expect(t.sent[0]).toEqual({ siteId: t.site.id, date: latestFinalDate() });
  });

  it("disconnecting revokes, deletes, and unlinks sites", async () => {
    const t = await withSite();
    await connectGoogle(t);
    const [conn] = await t.db.select().from(schema.connections);
    await t.request(`/workspaces/${t.ws.id}/sites/${t.site.id}/gsc`, { method: "PUT", cookie: t.owner.cookie, body: json({ connectionId: conn!.id, property: "sc-domain:example.com" }) });
    expect((await t.request(`/workspaces/${t.ws.id}/google/connections/${conn!.id}`, { method: "DELETE", cookie: t.owner.cookie })).status).toBe(200);
    expect(t.g.calls.some((c) => c.url.includes("/revoke"))).toBe(true);
    const site = (await (await t.request(`/workspaces/${t.ws.id}/sites/${t.site.id}`, { cookie: t.owner.cookie })).json()) as { gscProperty: string | null; sync: { status: string } };
    expect(site.gscProperty).toBeNull();
    expect(site.sync.status).toBe("idle");
  });
});

describe("sync", () => {
  async function linked(g = fakeGoogle()) {
    const t = await withSite(g);
    await connectGoogle(t);
    const [conn] = await t.db.select().from(schema.connections);
    await t.request(`/workspaces/${t.ws.id}/sites/${t.site.id}/gsc`, { method: "PUT", cookie: t.owner.cookie, body: json({ connectionId: conn!.id, property: "sc-domain:example.com" }) });
    return t;
  }

  it("stores totals and page+query rows for a day, replacing earlier data", async () => {
    const t = await linked();
    const date = t.sent[0]!.date;
    expect(await syncDay(t.env, t.db, { siteId: t.site.id, date }, { fetcher: t.g.fetcher })).toBe("done");
    expect(await syncDay(t.env, t.db, { siteId: t.site.id, date }, { fetcher: t.g.fetcher })).toBe("done");
    const rows = await t.db.select().from(schema.gscRows).where(eq(schema.gscRows.siteId, t.site.id));
    expect(rows).toHaveLength(3);
    const site = (await (await t.request(`/workspaces/${t.ws.id}/sites/${t.site.id}`, { cookie: t.owner.cookie })).json()) as {
      sync: { status: string; daysStored: number; newestDate: string };
      last28Days: { clicks: number; impressions: number };
    };
    expect(site.sync).toMatchObject({ status: "backfilling", daysStored: 1, newestDate: date });
    expect(site.last28Days).toEqual({ clicks: 12, impressions: 400 });
  });

  it("pages through large days and stops at the cap", async () => {
    const t = await linked(fakeGoogle({ detailRows: MAX_ROWS_PER_DAY + 500 }));
    await syncDay(t.env, t.db, t.sent[0]!, { fetcher: t.g.fetcher });
    const rows = await t.db.select().from(schema.gscRows);
    expect(rows).toHaveLength(MAX_ROWS_PER_DAY);
  });

  it("marks the site ok once every day is stored", async () => {
    const t = await linked();
    for (const m of t.sent) await syncDay(t.env, t.db, m, { fetcher: t.g.fetcher, tokenCache: new Map([["x", "y"]]) });
    const [site] = await t.db.select().from(schema.sites);
    expect(site!.syncStatus).toBe("ok");
  }, 30_000);

  it("asks for a retry on rate limits and server errors", async () => {
    const t = await linked(fakeGoogle({ analyticsStatus: 429 }));
    expect(await syncDay(t.env, t.db, t.sent[0]!, { fetcher: t.g.fetcher })).toBe("retry");
  });

  it("flags the connection and site when Google access is revoked", async () => {
    const t = await linked();
    const broken = fakeGoogle({ refreshFails: true });
    expect(await syncDay(t.env, t.db, t.sent[0]!, { fetcher: broken.fetcher })).toBe("dropped");
    const [conn] = await t.db.select().from(schema.connections);
    const [site] = await t.db.select().from(schema.sites);
    expect(conn!.status).toBe("error");
    expect(site!.syncStatus).toBe("error");
    expect(site!.syncError).toMatch(/Reconnect Google/);
  });

  it("the daily job queues the last week for linked sites only", async () => {
    const t = await linked();
    await t.request(`/workspaces/${t.ws.id}/sites`, { method: "POST", cookie: t.owner.cookie, body: json({ name: "Unlinked", url: "https://b.com" }) });
    t.sent.length = 0;
    expect(await scheduleDailySync(t.env, t.db)).toBe(1);
    expect(t.sent).toHaveLength(7);
    expect(new Set(t.sent.map((m) => m.siteId))).toEqual(new Set([t.site.id]));
  });

  it("backfill covers 16 months ending three days ago", () => {
    const now = Date.parse("2026-12-11T12:00:00Z");
    const dates = backfillDates(now);
    expect(dates[0]).toBe("2026-12-08");
    expect(dates).toHaveLength(HISTORY_DAYS);
    expect(dates.at(-1)).toBe("2025-08-10");
  });
});
