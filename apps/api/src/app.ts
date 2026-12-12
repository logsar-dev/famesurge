import { Hono, type Context } from "hono";
import { and, eq } from "drizzle-orm";
import { can, nextPathSchema, type Role } from "@famesurge/shared";
import { cors } from "hono/cors";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { secureHeaders } from "hono/secure-headers";
import { drizzle } from "drizzle-orm/d1";
import { HTTPException } from "hono/http-exception";
import { schema } from "@famesurge/db";
import type { AppEnv, Bindings, Db } from "./env";
import { encryptSecret, fromBase64Url, newId, randomToken, sha256Base64Url, sign, toBase64Url, verify } from "./lib/crypto";
import { GSC_SCOPES, SIGN_IN_SCOPES, buildAuthUrl, exchangeCode } from "./lib/google";
import { SESSION_COOKIE, SESSION_TTL_MS, createSession, deleteSession, getSessionUser } from "./lib/session";
import { workspaceRoutes } from "./routes/workspaces";
import { meRoute } from "./routes/me";
import { V1Error, v1Routes } from "./routes/v1";
import { upsertGoogleUser } from "./lib/users";
import { emailAuthRoutes } from "./routes/email-auth";
import { acceptInviteRoute, publicInviteRoutes } from "./routes/invites";
import { publicReportRoutes } from "./routes/reports";

const OAUTH_COOKIE = "fs_oauth";
const OAUTH_TTL_S = 600;

async function membershipRole(db: Db, workspaceId: string, userId: string): Promise<Role | null> {
  const rows = await db
    .select({ role: schema.memberships.role })
    .from(schema.memberships)
    .where(and(eq(schema.memberships.workspaceId, workspaceId), eq(schema.memberships.userId, userId)))
    .limit(1);
  return rows[0]?.role ?? null;
}

export interface AppDeps {
  /** Override the database (tests use better-sqlite3). */
  getDb?: (env: Bindings) => Db;
  /** Override fetch for calls to Google (tests). */
  fetcher?: typeof fetch;
}

export function createApp(deps: AppDeps = {}) {
  const getDb = deps.getDb ?? ((env: Bindings) => drizzle(env.DB, { schema }) as unknown as Db);
  const fetcher = deps.fetcher ?? ((...args: Parameters<typeof fetch>) => fetch(...args));

  const app = new Hono<AppEnv>();

  // Public article images, served straight from R2 with long caching. Registered before the security
  // headers middleware so its same-origin resource policy doesn't stop other sites showing them.
  app.get("/media/*", async (c) => {
    const key = decodeURIComponent(c.req.path.slice("/media/".length));
    if (!/^[\w-]+\/[\w-]+\/[\w.-]+$/.test(key)) return c.json({ error: { code: "not_found", message: "Image not found" } }, 404);
    const obj = await c.env.IMAGES.get(key);
    if (!obj) return c.json({ error: { code: "not_found", message: "Image not found" } }, 404);
    return new Response(obj.body, {
      headers: {
        "content-type": obj.httpMetadata?.contentType ?? "application/octet-stream",
        "cache-control": "public, max-age=31536000, immutable",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
        "cross-origin-resource-policy": "cross-origin",
        etag: obj.httpEtag,
      },
    });
  });

  app.use("*", secureHeaders());
  app.use("*", (c, next) =>
    cors({
      origin: (origin) => (origin === c.env.APP_URL ? origin : null),
      credentials: true,
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowHeaders: ["content-type"],
      maxAge: 600,
    })(c, next),
  );

  // CSRF: state-changing requests from a browser must come from the dashboard origin.
  app.use("*", async (c, next) => {
    if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method)) {
      const origin = c.req.header("origin");
      if (origin && origin !== c.env.APP_URL) throw new HTTPException(403, { message: "Request origin is not allowed" });
    }
    await next();
  });

  app.use("*", async (c, next) => {
    c.set("db", getDb(c.env));
    c.set("fetcher", fetcher);
    await next();
  });

  app.get("/health", (c) => c.json({ ok: true }));

  /** Browser errors from the dashboard, written to Workers Logs. */
  app.post("/client-errors", async (c) => {
    if (c.env.AUTH_LIMITER && !(await c.env.AUTH_LIMITER.limit({ key: `client-error:${c.req.header("cf-connecting-ip") ?? ""}` })).success) return c.json({ ok: true });
    const raw = await c.req.text();
    if (raw.length > 8000) return c.json({ ok: true });
    let e: { message?: unknown; stack?: unknown; url?: unknown } = {};
    try {
      e = JSON.parse(raw);
    } catch {
      /* not JSON */
    }
    console.error("client error", JSON.stringify({ message: String(e.message ?? "").slice(0, 500), stack: String(e.stack ?? "").slice(0, 3000), url: String(e.url ?? "").slice(0, 300), ua: c.req.header("user-agent") }));
    return c.json({ ok: true });
  });

  const cookieOpts = (env: Bindings) => ({
    httpOnly: true,
    secure: env.COOKIE_SECURE !== "false",
    sameSite: "Lax" as const,
    path: "/",
  });

  // --- Google sign-in, and connecting Google for Search Console -------
  // Both use the one registered redirect URI. The signed state cookie says which flow it is:
  //   "<state>.<verifier>.s"                         sign in
  //   "<state>.<verifier>.c.<workspaceId>.<siteId?>" connect Search Console to a workspace
  const startOAuth = async (c: Context<AppEnv>, payloadTail: string, scopes: string[], offline: boolean, loginHint?: string) => {
    const state = randomToken(16);
    const verifier = randomToken(32);
    setCookie(c, OAUTH_COOKIE, await sign(`${state}.${verifier}.${payloadTail}`, c.env.SESSION_SECRET), {
      ...cookieOpts(c.env),
      maxAge: OAUTH_TTL_S,
      path: "/auth/google",
    });
    return c.redirect(
      buildAuthUrl({
        clientId: c.env.GOOGLE_CLIENT_ID,
        redirectUri: `${c.env.API_URL}/auth/google/callback`,
        state,
        codeChallenge: await sha256Base64Url(verifier),
        scopes,
        offline,
        loginHint,
      }),
    );
  };

  // `next` (a dashboard path, e.g. an invite link) rides in the signed cookie and is checked again on return.
  app.get("/auth/google/start", (c) => {
    const next = nextPathSchema.safeParse(c.req.query("next"));
    const tail = next.success && next.data ? `s.${toBase64Url(new TextEncoder().encode(next.data))}` : "s";
    return startOAuth(c, tail, SIGN_IN_SCOPES, false);
  });

  app.get("/auth/google/connect", async (c) => {
    const back = (q: string) => c.redirect(`${c.env.APP_URL}/?${q}`);
    const token = getCookie(c, SESSION_COOKIE);
    const user = token ? await getSessionUser(c.get("db"), token) : null;
    if (!user) return c.redirect(`${c.env.APP_URL}/sign-in`);
    const workspaceId = c.req.query("workspace") ?? "";
    const siteId = c.req.query("site") ?? "";
    if (!/^[\w-]{1,64}$/.test(workspaceId) || !/^[\w-]{0,64}$/.test(siteId)) return back("google=error");
    const role = await membershipRole(c.get("db"), workspaceId, user.id);
    if (!role || !can(role, "sites.manage")) return back("google=forbidden");
    return startOAuth(c, `c.${workspaceId}.${siteId}`, GSC_SCOPES, true, user.email);
  });

  app.get("/auth/google/callback", async (c) => {
    const raw = getCookie(c, OAUTH_COOKIE);
    deleteCookie(c, OAUTH_COOKIE, { path: "/auth/google" });
    const payload = raw ? await verify(raw, c.env.SESSION_SECRET) : null;
    const [expectedState, verifier, mode, workspaceId, siteId] = (payload ?? "").split(".");
    const connecting = mode === "c";
    const fail = (reason: string) =>
      connecting
        ? c.redirect(`${c.env.APP_URL}/${siteId ? `sites/${siteId}` : ""}?google=${encodeURIComponent(reason)}`)
        : c.redirect(`${c.env.APP_URL}/sign-in?error=${encodeURIComponent(reason)}`);

    if (c.req.query("error")) return fail("cancelled");
    const code = c.req.query("code");
    if (!code || !payload || !verifier || c.req.query("state") !== expectedState) return fail("expired");

    let result;
    try {
      result = await exchangeCode(
        { clientId: c.env.GOOGLE_CLIENT_ID, clientSecret: c.env.GOOGLE_CLIENT_SECRET, redirectUri: `${c.env.API_URL}/auth/google/callback`, code, codeVerifier: verifier },
        fetcher,
      );
    } catch (err) {
      console.error("google oauth failed", err);
      return fail("google");
    }
    const db = c.get("db");

    if (!connecting) {
      if (!result.profile.emailVerified) return fail("unverified");
      const user = await upsertGoogleUser(db, result.profile);
      const token = await createSession(db, user.id, c.req.header("user-agent") ?? null);
      setCookie(c, SESSION_COOKIE, token, { ...cookieOpts(c.env), maxAge: SESSION_TTL_MS / 1000 });
      let next = "/";
      try {
        const parsed = workspaceId ? nextPathSchema.safeParse(new TextDecoder().decode(fromBase64Url(workspaceId))) : null;
        if (parsed?.success && parsed.data) next = parsed.data;
      } catch {
        /* ignore a malformed next */
      }
      return c.redirect(`${c.env.APP_URL}${next}`);
    }

    // Connecting: the person must still be signed in and allowed to manage sites.
    const session = getCookie(c, SESSION_COOKIE);
    const user = session ? await getSessionUser(db, session) : null;
    if (!user || !workspaceId) return fail("expired");
    const role = await membershipRole(db, workspaceId, user.id);
    if (!role || !can(role, "sites.manage")) return fail("forbidden");
    if (!result.scopes.includes(GSC_SCOPES[2]!)) return fail("scope");
    if (!result.refreshToken) return fail("google");

    const secretCiphertext = await encryptSecret(result.refreshToken, c.env.TOKEN_ENCRYPTION_KEY);
    const existing = await db
      .select({ id: schema.connections.id })
      .from(schema.connections)
      .where(and(eq(schema.connections.workspaceId, workspaceId), eq(schema.connections.kind, "google"), eq(schema.connections.accountLabel, result.profile.email)))
      .limit(1);
    if (existing[0]) {
      await db
        .update(schema.connections)
        .set({ secretCiphertext, status: "active", scopes: result.scopes.join(" "), lastOkAt: Date.now() })
        .where(eq(schema.connections.id, existing[0].id));
      // Sites that broke because the old grant expired can sync again.
      await db.update(schema.sites).set({ syncStatus: "ok", syncError: null }).where(and(eq(schema.sites.gscConnectionId, existing[0].id), eq(schema.sites.syncStatus, "error")));
    } else {
      await db.insert(schema.connections).values({
        id: newId(),
        workspaceId,
        kind: "google",
        accountLabel: result.profile.email,
        secretCiphertext,
        scopes: result.scopes.join(" "),
        status: "active",
        lastOkAt: Date.now(),
        createdAt: Date.now(),
      });
    }
    return c.redirect(`${c.env.APP_URL}/${siteId ? `sites/${siteId}` : ""}?google=connected`);
  });

  app.post("/auth/sign-out", async (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    if (token) await deleteSession(c.get("db"), token);
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.json({ ok: true });
  });

  // --- Email sign-in links and invite previews (no session yet) --------
  app.route("/auth/email", emailAuthRoutes);
  app.route("/invites", publicInviteRoutes);
  app.route("/reports", publicReportRoutes);

  // --- Content API v1: API keys, not sessions -------------------------
  app.route("/v1", v1Routes as unknown as Hono<AppEnv>);

  // --- Everything below needs a signed-in user -------------------------
  const authed = new Hono<AppEnv>();
  authed.use("*", async (c, next) => {
    const token = getCookie(c, SESSION_COOKIE);
    const user = token ? await getSessionUser(c.get("db"), token) : null;
    if (!user) throw new HTTPException(401, { message: "Sign in to continue" });
    c.set("user", user);
    await next();
  });
  authed.route("/me", meRoute);
  authed.route("/invite", acceptInviteRoute);
  authed.route("/workspaces", workspaceRoutes);
  app.route("/", authed);

  app.notFound((c) => c.json({ error: { code: "not_found", message: "This endpoint doesn't exist" } }, 404));
  app.onError((err, c) => {
    // The public Publishing API has its own documented error codes.
    if (c.req.path.startsWith("/v1/")) {
      if (err instanceof V1Error) return c.json({ error: { code: err.code, message: err.message } }, err.status);
      if (err instanceof HTTPException && err.status < 500) return c.json({ error: { code: "invalid_request", message: err.message } }, err.status);
      console.error(err);
      return c.json({ error: { code: "server_error", message: "Something went wrong on our side. It's safe to retry." } }, 500);
    }
    if (err instanceof HTTPException) {
      const codes: Record<number, string> = { 400: "bad_request", 401: "unauthenticated", 403: "forbidden", 404: "not_found", 409: "conflict", 502: "upstream" };
      const code = codes[err.status] ?? "error";
      return c.json({ error: { code, message: err.message } }, err.status);
    }
    console.error(err);
    return c.json({ error: { code: "internal", message: "Something went wrong on our side. Try again." } }, 500);
  });

  return app;
}
