import { Hono } from "hono";
import { cors } from "hono/cors";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { secureHeaders } from "hono/secure-headers";
import { drizzle } from "drizzle-orm/d1";
import { HTTPException } from "hono/http-exception";
import { schema } from "@famesurge/db";
import type { AppEnv, Bindings, Db } from "./env";
import { randomToken, sha256Base64Url, sign, verify } from "./lib/crypto";
import { buildAuthUrl, exchangeCode } from "./lib/google";
import { SESSION_COOKIE, SESSION_TTL_MS, createSession, deleteSession, getSessionUser } from "./lib/session";
import { workspaceRoutes } from "./routes/workspaces";
import { meRoute } from "./routes/me";
import { upsertGoogleUser } from "./lib/users";

const OAUTH_COOKIE = "fs_oauth";
const OAUTH_TTL_S = 600;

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

  app.use("*", secureHeaders());
  app.use("*", (c, next) =>
    cors({
      origin: (origin) => (origin === c.env.APP_URL ? origin : null),
      credentials: true,
      allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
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
    await next();
  });

  app.get("/health", (c) => c.json({ ok: true }));

  const cookieOpts = (env: Bindings) => ({
    httpOnly: true,
    secure: env.COOKIE_SECURE !== "false",
    sameSite: "Lax" as const,
    path: "/",
  });

  // --- Google sign-in ---------------------------------------------------
  app.get("/auth/google/start", async (c) => {
    const state = randomToken(16);
    const verifier = randomToken(32);
    setCookie(c, OAUTH_COOKIE, await sign(`${state}.${verifier}`, c.env.SESSION_SECRET), {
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
      }),
    );
  });

  app.get("/auth/google/callback", async (c) => {
    const fail = (reason: string) => c.redirect(`${c.env.APP_URL}/sign-in?error=${encodeURIComponent(reason)}`);
    const raw = getCookie(c, OAUTH_COOKIE);
    deleteCookie(c, OAUTH_COOKIE, { path: "/auth/google" });
    if (c.req.query("error")) return fail("cancelled");
    const code = c.req.query("code");
    const state = c.req.query("state");
    const payload = raw ? await verify(raw, c.env.SESSION_SECRET) : null;
    if (!code || !state || !payload) return fail("expired");
    const [expectedState, verifier] = payload.split(".");
    if (state !== expectedState || !verifier) return fail("expired");

    let profile;
    try {
      profile = await exchangeCode(
        {
          clientId: c.env.GOOGLE_CLIENT_ID,
          clientSecret: c.env.GOOGLE_CLIENT_SECRET,
          redirectUri: `${c.env.API_URL}/auth/google/callback`,
          code,
          codeVerifier: verifier,
        },
        fetcher,
      );
    } catch (err) {
      console.error("google sign-in failed", err);
      return fail("google");
    }
    if (!profile.emailVerified) return fail("unverified");

    const db = c.get("db");
    const user = await upsertGoogleUser(db, profile);
    const token = await createSession(db, user.id, c.req.header("user-agent") ?? null);
    setCookie(c, SESSION_COOKIE, token, { ...cookieOpts(c.env), maxAge: SESSION_TTL_MS / 1000 });
    return c.redirect(`${c.env.APP_URL}/`);
  });

  app.post("/auth/sign-out", async (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    if (token) await deleteSession(c.get("db"), token);
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.json({ ok: true });
  });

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
  authed.route("/workspaces", workspaceRoutes);
  app.route("/", authed);

  app.notFound((c) => c.json({ error: { code: "not_found", message: "This endpoint doesn't exist" } }, 404));
  app.onError((err, c) => {
    if (err instanceof HTTPException) {
      const codes: Record<number, string> = { 400: "bad_request", 401: "unauthenticated", 403: "forbidden", 404: "not_found", 409: "conflict" };
      const code = codes[err.status] ?? "error";
      return c.json({ error: { code, message: err.message } }, err.status);
    }
    console.error(err);
    return c.json({ error: { code: "internal", message: "Something went wrong on our side. Try again." } }, 500);
  });

  return app;
}
