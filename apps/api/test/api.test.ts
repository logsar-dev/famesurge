import { describe, expect, it } from "vitest";
import { APP_URL, env, setup } from "./helpers";
import { decryptSecret, encryptSecret, sign, verify } from "../src/lib/crypto";

const json = (data: unknown) => JSON.stringify(data);

describe("crypto", () => {
  it("round-trips AES-GCM and rejects tampering", async () => {
    const ct = await encryptSecret("refresh-token-123", env.TOKEN_ENCRYPTION_KEY);
    expect(ct).not.toContain("refresh-token-123");
    expect(await decryptSecret(ct, env.TOKEN_ENCRYPTION_KEY)).toBe("refresh-token-123");
    const [iv, body] = ct.split(".");
    const c = body!.at(-2)!;
    const flipped = `${iv}.${body!.slice(0, -2)}${c === "A" ? "B" : "A"}${body!.slice(-1)}`;
    await expect(decryptSecret(flipped, env.TOKEN_ENCRYPTION_KEY)).rejects.toThrow();
  });

  it("verifies HMAC-signed values and rejects edits", async () => {
    const s = await sign("state.verifier", "k");
    expect(await verify(s, "k")).toBe("state.verifier");
    expect(await verify(s.replace("state", "stat3"), "k")).toBeNull();
    expect(await verify(s, "other")).toBeNull();
  });
});

describe("auth", () => {
  it("rejects requests without a session", async () => {
    const { request } = setup();
    const res = await request("/me");
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: { code: "unauthenticated", message: "Sign in to continue" } });
  });

  it("starts Google sign-in with PKCE and a signed state cookie", async () => {
    const { request } = setup();
    const res = await request("/auth/google/start");
    expect(res.status).toBe(302);
    const url = new URL(res.headers.get("location")!);
    expect(url.host).toBe("accounts.google.com");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("redirect_uri")).toBe("http://localhost:8787/auth/google/callback");
    expect(res.headers.get("set-cookie")).toMatch(/fs_oauth=.*HttpOnly/);
  });

  it("completes sign-in, creates the user and a session", async () => {
    const fakeGoogle = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.includes("oauth2.googleapis.com/token")) return Response.json({ access_token: "at" });
      return Response.json({ sub: "g-1", email: "Ada@Example.com", email_verified: true, name: "Ada" });
    }) as typeof fetch;
    const { request } = setup(fakeGoogle);
    const start = await request("/auth/google/start");
    const state = new URL(start.headers.get("location")!).searchParams.get("state");
    const oauthCookie = start.headers.get("set-cookie")!.split(";")[0]!;

    const cb = await request(`/auth/google/callback?code=abc&state=${state}`, { cookie: oauthCookie });
    expect(cb.status).toBe(302);
    expect(cb.headers.get("location")).toBe(`${APP_URL}/`);
    const session = cb.headers.getSetCookie().find((c) => c.startsWith("fs_session="))!;
    expect(session).toMatch(/HttpOnly/);

    const me = await request("/me", { cookie: session.split(";")[0] });
    expect(me.status).toBe(200);
    expect(((await me.json()) as { user: { email: string } }).user.email).toBe("ada@example.com");
  });

  it("refuses a callback whose state doesn't match", async () => {
    const { request } = setup();
    const start = await request("/auth/google/start");
    const oauthCookie = start.headers.get("set-cookie")!.split(";")[0]!;
    const cb = await request("/auth/google/callback?code=abc&state=wrong", { cookie: oauthCookie });
    expect(cb.headers.get("location")).toBe(`${APP_URL}/sign-in?error=expired`);
  });

  it("signs out and invalidates the session", async () => {
    const { request, signIn } = setup();
    const { cookie } = await signIn("a@x.com");
    expect((await request("/auth/sign-out", { method: "POST", cookie })).status).toBe(200);
    expect((await request("/me", { cookie })).status).toBe(401);
  });

  it("blocks state changes from other origins", async () => {
    const { request, signIn } = setup();
    const { cookie } = await signIn("a@x.com");
    const res = await request("/workspaces", { method: "POST", cookie, headers: { origin: "https://evil.example" }, body: json({ name: "Hack" }) });
    expect(res.status).toBe(403);
  });
});

describe("workspaces and roles", () => {
  async function withWorkspace() {
    const t = setup();
    const owner = await t.signIn("owner@x.com");
    const res = await t.request("/workspaces", { method: "POST", cookie: owner.cookie, body: json({ name: "Acme Media" }) });
    expect(res.status).toBe(201);
    const ws = (await res.json()) as { id: string; role: string };
    expect(ws.role).toBe("owner");
    return { ...t, owner, ws };
  }

  it("validates the name", async () => {
    const { request, signIn } = setup();
    const { cookie } = await signIn("a@x.com");
    const res = await request("/workspaces", { method: "POST", cookie, body: json({ name: "x" }) });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message).toBe("Use at least 2 characters");
  });

  it("lists the workspace in /me", async () => {
    const { request, owner, ws } = await withWorkspace();
    const me = (await (await request("/me", { cookie: owner.cookie })).json()) as { workspaces: unknown[] };
    expect(me.workspaces).toEqual([{ id: ws.id, name: "Acme Media", role: "owner" }]);
  });

  it("hides a workspace from non-members", async () => {
    const { request, signIn, ws } = await withWorkspace();
    const stranger = await signIn("stranger@x.com");
    expect((await request(`/workspaces/${ws.id}`, { cookie: stranger.cookie })).status).toBe(404);
    expect((await request(`/workspaces/${ws.id}/members`, { cookie: stranger.cookie })).status).toBe(404);
  });

  it("lets the owner add members and enforces roles", async () => {
    const { request, signIn, owner, ws } = await withWorkspace();
    const writer = await signIn("writer@x.com");

    const add = await request(`/workspaces/${ws.id}/members`, { method: "POST", cookie: owner.cookie, body: json({ email: "WRITER@x.com", role: "writer" }) });
    expect(add.status).toBe(201);
    const dup = await request(`/workspaces/${ws.id}/members`, { method: "POST", cookie: owner.cookie, body: json({ email: "writer@x.com", role: "viewer" }) });
    expect(dup.status).toBe(409);
    const unknown = await request(`/workspaces/${ws.id}/members`, { method: "POST", cookie: owner.cookie, body: json({ email: "nobody@x.com", role: "viewer" }) });
    expect(unknown.status).toBe(404);

    // A writer can read but not rename, delete, or manage members.
    expect((await request(`/workspaces/${ws.id}`, { cookie: writer.cookie })).status).toBe(200);
    expect((await request(`/workspaces/${ws.id}`, { method: "PATCH", cookie: writer.cookie, body: json({ name: "Mine" }) })).status).toBe(403);
    expect((await request(`/workspaces/${ws.id}`, { method: "DELETE", cookie: writer.cookie })).status).toBe(403);
    expect((await request(`/workspaces/${ws.id}/members/${owner.id}`, { method: "DELETE", cookie: writer.cookie })).status).toBe(403);

    // A writer may leave.
    expect((await request(`/workspaces/${ws.id}/members/${writer.id}`, { method: "DELETE", cookie: writer.cookie })).status).toBe(200);
    expect((await request(`/workspaces/${ws.id}`, { cookie: writer.cookie })).status).toBe(404);
  });

  it("never leaves a workspace without an owner", async () => {
    const { request, owner, ws } = await withWorkspace();
    const demote = await request(`/workspaces/${ws.id}/members/${owner.id}`, { method: "PATCH", cookie: owner.cookie, body: json({ role: "editor" }) });
    expect(demote.status).toBe(409);
    const leave = await request(`/workspaces/${ws.id}/members/${owner.id}`, { method: "DELETE", cookie: owner.cookie });
    expect(leave.status).toBe(409);
  });

  it("renames and deletes as owner", async () => {
    const { request, owner, ws } = await withWorkspace();
    expect((await request(`/workspaces/${ws.id}`, { method: "PATCH", cookie: owner.cookie, body: json({ name: "Acme Group" }) })).status).toBe(200);
    const got = (await (await request(`/workspaces/${ws.id}`, { cookie: owner.cookie })).json()) as { name: string };
    expect(got.name).toBe("Acme Group");
    expect((await request(`/workspaces/${ws.id}`, { method: "DELETE", cookie: owner.cookie })).status).toBe(200);
    expect((await request(`/workspaces/${ws.id}`, { cookie: owner.cookie })).status).toBe(404);
  });
});

describe("CORS", () => {
  it("allows every method the dashboard uses from the dashboard origin", async () => {
    const { request } = setup();
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
      const res = await request("/workspaces/x/sites/y/gsc", {
        method: "OPTIONS",
        headers: { origin: APP_URL, "access-control-request-method": method, "access-control-request-headers": "content-type" },
      });
      expect(res.headers.get("access-control-allow-origin")).toBe(APP_URL);
      expect(res.headers.get("access-control-allow-methods")).toContain(method);
      expect(res.headers.get("access-control-allow-credentials")).toBe("true");
    }
  });
});

describe("worker entry", () => {
  it("exports only the default handler (other named exports stop the Workers runtime from starting)", async () => {
    const mod = await import("../src/index");
    expect(Object.keys(mod)).toEqual(["default"]);
  });
});
