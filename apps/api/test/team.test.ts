import { describe, expect, it } from "vitest";
import { schema } from "@famesurge/db";
import type { AuditEntry, InvitePreview, InviteResponse, MeResponse } from "@famesurge/shared";
import { linkIn, setup } from "./helpers";

const json = (d: unknown) => JSON.stringify(d);
const tokenFrom = (url: string) => new URL(url).searchParams.get("token")!;
const cookieFrom = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0]!;

describe("email sign-in", () => {
  it("emails a one-time link that signs in and creates the account", async () => {
    const t = setup();
    const start = await t.request("/auth/email/start", { method: "POST", body: json({ email: "  Ada@Example.com ", next: "/invite?token=abc" }) });
    expect(start.status).toBe(200);
    expect(await start.json()).toEqual({ ok: true });
    expect(t.mail).toHaveLength(1);
    expect(t.mail[0]!.to).toBe("ada@example.com");
    const link = linkIn(t.mail[0]!.text);
    expect(link.startsWith("http://localhost:5173/sign-in/email?token=")).toBe(true);
    expect(new URL(link).searchParams.get("next")).toBe("/invite?token=abc");
    expect(t.mail[0]!.html).toContain("Sign in to FameSurge");

    const verify = await t.request("/auth/email/verify", { method: "POST", body: json({ token: tokenFrom(link) }) });
    expect(verify.status).toBe(200);
    const cookie = cookieFrom(verify);
    const me = (await (await t.request("/me", { cookie })).json()) as MeResponse;
    expect(me.user.email).toBe("ada@example.com");
    expect(me.emailAlerts).toBe(true);

    // The link works once.
    const again = await t.request("/auth/email/verify", { method: "POST", body: json({ token: tokenFrom(link) }) });
    expect(again.status).toBe(400);
    // Only a hash of the token is stored.
    const [row] = await t.db.select().from(schema.emailTokens);
    expect(row!.tokenHash).not.toContain(tokenFrom(link));
  });

  it("signs an existing Google user into the same account, whatever the letter case", async () => {
    const t = setup();
    const ada = await t.signIn("Ada@example.com");
    await t.request("/auth/email/start", { method: "POST", body: json({ email: "ada@example.com" }) });
    const res = await t.request("/auth/email/verify", { method: "POST", body: json({ token: tokenFrom(linkIn(t.mail[0]!.text)) }) });
    const me = (await (await t.request("/me", { cookie: cookieFrom(res) })).json()) as MeResponse;
    expect(me.user.id).toBe(ada.id);
    expect(await t.db.select().from(schema.users)).toHaveLength(1);
  });

  it("refuses expired links, bad addresses, unsafe return paths and too many emails", async () => {
    const t = setup();
    expect((await t.request("/auth/email/start", { method: "POST", body: json({ email: "nope" }) })).status).toBe(400);
    expect((await t.request("/auth/email/start", { method: "POST", body: json({ email: "a@b.co", next: "//evil.com" }) })).status).toBe(400);
    expect((await t.request("/auth/email/start", { method: "POST", body: json({ email: "a@b.co", next: "https://evil.com" }) })).status).toBe(400);
    for (let i = 0; i < 5; i++) expect((await t.request("/auth/email/start", { method: "POST", body: json({ email: "a@b.co" }) })).status).toBe(200);
    expect((await t.request("/auth/email/start", { method: "POST", body: json({ email: "a@b.co" }) })).status).toBe(429);

    await t.db.update(schema.emailTokens).set({ expiresAt: Date.now() - 1 });
    const res = await t.request("/auth/email/verify", { method: "POST", body: json({ token: tokenFrom(linkIn(t.mail[0]!.text)) }) });
    expect(res.status).toBe(400);
  });

  it("rejects sign-in requests from other websites", async () => {
    const t = setup();
    const res = await t.request("/auth/email/start", { method: "POST", headers: { origin: "https://evil.example" }, body: json({ email: "a@b.co" }) });
    expect(res.status).toBe(403);
    expect(t.mail).toHaveLength(0);
  });

  it("lets people turn email alerts off", async () => {
    const t = setup();
    const u = await t.signIn("u@x.com");
    expect((await t.request("/me", { method: "PATCH", cookie: u.cookie, body: json({ emailAlerts: false }) })).status).toBe(200);
    const me = (await (await t.request("/me", { cookie: u.cookie })).json()) as MeResponse;
    expect(me.emailAlerts).toBe(false);
  });
});

async function team() {
  const t = setup();
  const owner = await t.signIn("owner@x.com");
  const ws = (await (await t.request("/workspaces", { method: "POST", cookie: owner.cookie, body: json({ name: "Acme" }) })).json()) as { id: string };
  return { ...t, owner, ws, base: `/workspaces/${ws.id}` };
}

describe("invites", () => {
  it("emails an invite that the right person can accept", async () => {
    const t = await team();
    const res = await t.request(`${t.base}/invites`, { method: "POST", cookie: t.owner.cookie, body: json({ email: "New@Writer.com", role: "writer" }) });
    expect(res.status).toBe(201);
    const invite = (await res.json()) as InviteResponse;
    expect(invite).toMatchObject({ email: "new@writer.com", role: "writer", invitedBy: "owner" });
    expect(t.mail[0]!.subject).toBe("owner invited you to Acme on FameSurge");
    const link = linkIn(t.mail[0]!.text);
    expect(link.startsWith("http://localhost:5173/invite?token=")).toBe(true);

    // Anyone holding the link can see what it's for.
    const preview = (await (await t.request(`/invites/${tokenFrom(link)}`)).json()) as InvitePreview;
    expect(preview).toEqual({ workspaceName: "Acme", email: "new@writer.com", role: "writer", invitedBy: "owner", status: "pending" });

    // Someone else signed in can't use it.
    const other = await t.signIn("other@x.com");
    const wrong = await t.request("/invite/accept", { method: "POST", cookie: other.cookie, body: json({ token: tokenFrom(link) }) });
    expect(wrong.status).toBe(403);
    expect(JSON.stringify(await wrong.json())).toContain("new@writer.com");

    const writer = await t.signIn("new@writer.com");
    const ok = await t.request("/invite/accept", { method: "POST", cookie: writer.cookie, body: json({ token: tokenFrom(link) }) });
    expect(await ok.json()).toEqual({ workspaceId: t.ws.id });
    const me = (await (await t.request("/me", { cookie: writer.cookie })).json()) as MeResponse;
    expect(me.workspaces).toEqual([{ id: t.ws.id, name: "Acme", role: "writer" }]);
    // Accepting twice is harmless; the pending list is empty.
    expect((await t.request("/invite/accept", { method: "POST", cookie: writer.cookie, body: json({ token: tokenFrom(link) }) })).status).toBe(200);
    expect(await (await t.request(`${t.base}/invites`, { cookie: t.owner.cookie })).json()).toEqual([]);
  });

  it("refuses expired invites, members already on the team, and people who can't manage the team", async () => {
    const t = await team();
    expect((await t.request(`${t.base}/invites`, { method: "POST", cookie: t.owner.cookie, body: json({ email: "owner@x.com", role: "editor" }) })).status).toBe(409);
    await t.request(`${t.base}/invites`, { method: "POST", cookie: t.owner.cookie, body: json({ email: "late@x.com", role: "viewer" }) });
    await t.db.update(schema.invites).set({ expiresAt: Date.now() - 1 });
    const late = await t.signIn("late@x.com");
    const token = tokenFrom(linkIn(t.mail[0]!.text));
    expect(((await (await t.request(`/invites/${token}`)).json()) as InvitePreview).status).toBe("expired");
    expect((await t.request("/invite/accept", { method: "POST", cookie: late.cookie, body: json({ token }) })).status).toBe(410);

    const editor = await t.signIn("ed@x.com");
    await t.db.insert(schema.memberships).values({ workspaceId: t.ws.id, userId: editor.id, role: "editor", createdAt: Date.now() });
    expect((await t.request(`${t.base}/invites`, { method: "POST", cookie: editor.cookie, body: json({ email: "z@x.com", role: "viewer" }) })).status).toBe(403);
    expect((await t.request("/invites/not-a-real-token-at-all-123")).status).toBe(404);
  });

  it("resends with a new link and cancels", async () => {
    const t = await team();
    const inv = (await (await t.request(`${t.base}/invites`, { method: "POST", cookie: t.owner.cookie, body: json({ email: "a@x.com", role: "editor" }) })).json()) as InviteResponse;
    const first = tokenFrom(linkIn(t.mail[0]!.text));
    expect((await t.request(`${t.base}/invites/${inv.id}/resend`, { method: "POST", cookie: t.owner.cookie })).status).toBe(200);
    expect(t.mail).toHaveLength(2);
    expect((await t.request(`/invites/${first}`)).status).toBe(404);
    expect((await t.request(`${t.base}/invites/${inv.id}`, { method: "DELETE", cookie: t.owner.cookie })).status).toBe(200);
    expect((await t.request(`/invites/${tokenFrom(linkIn(t.mail[1]!.text))}`)).status).toBe(404);
  });

  it("keeps nothing if the email can't be sent", async () => {
    const t = await team();
    t.env.EMAIL = { send: async () => { throw Object.assign(new Error("not verified"), { code: "E_SENDER" }); } };
    const res = await t.request(`${t.base}/invites`, { method: "POST", cookie: t.owner.cookie, body: json({ email: "a@x.com", role: "editor" }) });
    expect(res.status).toBe(502);
    expect(await t.db.select().from(schema.invites)).toHaveLength(0);
  });
});

describe("audit log", () => {
  it("records team changes for owners to read", async () => {
    const t = await team();
    await t.request(`${t.base}/invites`, { method: "POST", cookie: t.owner.cookie, body: json({ email: "a@x.com", role: "editor" }) });
    const a = await t.signIn("a@x.com");
    await t.request("/invite/accept", { method: "POST", cookie: a.cookie, body: json({ token: tokenFrom(linkIn(t.mail[0]!.text)) }) });
    await t.request(`${t.base}/members/${a.id}`, { method: "PATCH", cookie: t.owner.cookie, body: json({ role: "viewer" }) });
    await t.request(`${t.base}`, { method: "PATCH", cookie: t.owner.cookie, body: json({ name: "Acme Media" }) });
    const log = (await (await t.request(`${t.base}/audit`, { cookie: t.owner.cookie })).json()) as AuditEntry[];
    expect(log.map((e) => e.action)).toEqual(["workspace.renamed", "member.role_changed", "member.joined", "member.invited"]);
    expect(log[1]!.summary).toBe("Changed a@x.com from editor to viewer");
    expect(log[0]!.actor).toBe("owner");
    expect((await t.request(`${t.base}/audit`, { cookie: a.cookie })).status).toBe(403);
  });
});
