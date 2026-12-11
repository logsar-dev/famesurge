import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { setCookie } from "hono/cookie";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { schema } from "@famesurge/db";
import { emailSignInSchema, tokenSchema } from "@famesurge/shared";
import type { AppEnv, Bindings, Db } from "../env";
import { newId, randomToken, sha256Hex } from "../lib/crypto";
import { EmailError, sendEmail } from "../lib/email";
import { body } from "../lib/http";
import { SESSION_COOKIE, SESSION_TTL_MS, createSession } from "../lib/session";

export const SIGN_IN_LINK_TTL_MS = 20 * 60 * 1000;
/** Sign-in emails per address per hour. */
export const SIGN_IN_EMAILS_PER_HOUR = 5;

export const cookieOpts = (env: Bindings) => ({ httpOnly: true, secure: env.COOKIE_SECURE !== "false", sameSite: "Lax" as const, path: "/" });

/** Per-IP limit through the optional AUTH_LIMITER binding. */
export async function limitByIp(env: Bindings, ip: string | undefined, what: string): Promise<void> {
  if (!env.AUTH_LIMITER) return;
  const { success } = await env.AUTH_LIMITER.limit({ key: `${what}:${ip ?? "unknown"}` });
  if (!success) throw new HTTPException(429, { message: "Too many requests. Wait a minute and try again." });
}

/** Finds a user by email (any letter case) or creates one. */
export async function userForEmail(db: Db, email: string, now = Date.now()): Promise<{ id: string }> {
  const found = await db.select({ id: schema.users.id }).from(schema.users).where(sql`lower(${schema.users.email}) = ${email}`).limit(1);
  if (found[0]) {
    await db.update(schema.users).set({ lastLoginAt: now }).where(eq(schema.users.id, found[0].id));
    return found[0];
  }
  const id = newId();
  await db.insert(schema.users).values({ id, email, createdAt: now, lastLoginAt: now });
  return { id };
}

export const emailAuthRoutes = new Hono<AppEnv>();

/** Emails a one-time sign-in link. Says the same thing whether or not the address has an account. */
emailAuthRoutes.post("/start", async (c) => {
  await limitByIp(c.env, c.req.header("cf-connecting-ip"), "signin");
  const input = await body(c, emailSignInSchema);
  const db = c.get("db");
  const now = Date.now();
  const recent = await db
    .select({ n: sql<number>`count(*)` })
    .from(schema.emailTokens)
    .where(and(eq(schema.emailTokens.email, input.email), gt(schema.emailTokens.createdAt, now - 60 * 60 * 1000)));
  if ((recent[0]?.n ?? 0) >= SIGN_IN_EMAILS_PER_HOUR) {
    throw new HTTPException(429, { message: "We've sent several links to this address in the last hour. Use the newest one, or try again later." });
  }
  const token = randomToken(32);
  await db.insert(schema.emailTokens).values({ tokenHash: await sha256Hex(token), email: input.email, expiresAt: now + SIGN_IN_LINK_TTL_MS, createdAt: now });
  const link = `${c.env.APP_URL}/sign-in/email?token=${token}${input.next ? `&next=${encodeURIComponent(input.next)}` : ""}`;
  try {
    await sendEmail(c.env, {
      to: input.email,
      subject: "Your FameSurge sign-in link",
      lines: ["Click the button to sign in to FameSurge. The link works once and expires in 20 minutes."],
      action: { label: "Sign in to FameSurge", url: link },
      footer: "If you didn't ask to sign in, ignore this email. Nobody can get in without this link.",
    });
  } catch (err) {
    if (err instanceof EmailError) throw new HTTPException(502, { message: err.message });
    throw err;
  }
  // Local development has no email service, so the link is returned instead.
  return c.json(c.env.EMAIL ? { ok: true } : { ok: true, devLink: link });
});

/** Uses the link: one time, within 20 minutes. Creates the account on first use. */
emailAuthRoutes.post("/verify", async (c) => {
  await limitByIp(c.env, c.req.header("cf-connecting-ip"), "verify");
  const { token } = await body(c, tokenSchema);
  const db = c.get("db");
  const now = Date.now();
  const used = await db
    .update(schema.emailTokens)
    .set({ usedAt: now })
    .where(and(eq(schema.emailTokens.tokenHash, await sha256Hex(token)), isNull(schema.emailTokens.usedAt), gt(schema.emailTokens.expiresAt, now)))
    .returning({ email: schema.emailTokens.email });
  if (!used[0]) throw new HTTPException(400, { message: "This sign-in link has expired or was already used. Ask for a new one." });
  const user = await userForEmail(db, used[0].email, now);
  const session = await createSession(db, user.id, c.req.header("user-agent") ?? null);
  setCookie(c, SESSION_COOKIE, session, { ...cookieOpts(c.env), maxAge: SESSION_TTL_MS / 1000 });
  return c.json({ ok: true });
});
