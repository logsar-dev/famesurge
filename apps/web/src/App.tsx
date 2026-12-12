import { lazy, Suspense, useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { can, type AuditEntry, type InviteResponse, type MeResponse, type MemberResponse, type Role } from "@famesurge/shared";
import { api, ApiRequestError } from "./api";
import { EmailLinkLanding, InviteLanding, SignIn, nextParam } from "./auth";
import { SiteList, SitePage } from "./sites";
import { navigate, usePath } from "./router";

type Workspace = MeResponse["workspaces"][number];

const CalendarView = lazy(() => import("./calendar").then((m) => ({ default: m.CalendarView })));
const ClientsView = lazy(() => import("./report").then((m) => ({ default: m.ClientsView })));
const PublicReport = lazy(() => import("./report").then((m) => ({ default: m.PublicReport })));
const BrandSettings = lazy(() => import("./report").then((m) => ({ default: m.BrandSettings })));

const LAST_WS = "fs:lastWorkspace";
const store = {
  get: () => {
    try {
      return localStorage.getItem(LAST_WS);
    } catch {
      return null;
    }
  },
  set: (v: string) => {
    try {
      localStorage.setItem(LAST_WS, v);
    } catch {
      /* storage unavailable */
    }
  },
};

const SIGN_IN_ERRORS: Record<string, string> = {
  cancelled: "Sign-in was cancelled. Try again when you're ready.",
  expired: "That sign-in link expired. Start again.",
  google: "Google didn't complete the sign-in. Try again in a moment.",
  unverified: "Your Google email isn't verified yet. Verify it with Google, then sign in.",
};

export function App() {
  const [me, setMe] = useState<MeResponse | null>(null);
  const [state, setState] = useState<"loading" | "signed-out" | "ready" | "offline">("loading");
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await api.me();
      setMe(data);
      setState("ready");
      if (window.location.pathname === "/sign-in") window.history.replaceState(null, "", "/");
    } catch (e) {
      if (e instanceof ApiRequestError && e.status === 401) setState("signed-out");
      else {
        setError(e instanceof Error ? e.message : "Something went wrong.");
        setState("offline");
      }
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const route = window.location.pathname;
  if (route === "/sign-in/email") return <EmailLinkLanding />;
  const shared = /^\/r\/(rp_[\w-]+)$/.exec(route);
  if (shared) return <Suspense fallback={null}><PublicReport token={shared[1]!} /></Suspense>;
  if (state === "loading") return <div className="splash" aria-busy="true"><img src="/brand/famesurge-mark.svg" alt="" width={40} height={40} /></div>;
  if (route === "/invite" && state !== "offline") return <InviteLanding me={state === "ready" ? me : null} />;
  if (state === "offline") return <SignIn message={error} />;
  if (state === "signed-out" || !me) return <SignIn message={SIGN_IN_ERRORS[new URLSearchParams(window.location.search).get("error") ?? ""] ?? null} next={nextParam()} />;
  if (me.workspaces.length === 0) return <FirstWorkspace me={me} onCreated={load} />;
  return <Shell me={me} reload={load} />;
}

function FirstWorkspace({ me, onCreated }: { me: MeResponse; onCreated: () => void }) {
  return (
    <main className="auth">
      <img className="auth-logo" src="/brand/famesurge-logo.svg" alt="FameSurge" height={34} />
      <h1>Name your workspace</h1>
      <p className="muted">A workspace holds your sites, posts and team. Most people use their company or brand name. You can change it later.</p>
      <WorkspaceForm
        submitLabel="Create workspace"
        onDone={(ws) => {
          store.set(ws);
          onCreated();
        }}
      />
      <p className="fine">
        Signed in as {me.user.email}. <SignOutLink />
      </p>
    </main>
  );
}

function WorkspaceForm({ submitLabel, onDone }: { submitLabel: string; onDone: (id: string) => void }) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const ws = await api.createWorkspace(name);
      onDone(ws.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't create the workspace.");
      setBusy(false);
    }
  };
  return (
    <form className="stack" onSubmit={submit}>
      <label className="field">
        <span>Workspace name</span>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Acme Media" maxLength={60} required autoFocus aria-invalid={!!error} />
      </label>
      {error && <p className="field-error" role="alert">{error}</p>}
      <button className="btn" disabled={busy || name.trim().length < 2}>{busy ? "Creating…" : submitLabel}</button>
    </form>
  );
}

function Shell({ me, reload }: { me: MeResponse; reload: () => Promise<void> }) {
  const pick = () => {
    const saved = store.get();
    return me.workspaces.find((w) => w.id === saved) ?? me.workspaces[0]!;
  };
  const [current, setCurrent] = useState<Workspace>(pick);
  const full = usePath();
  const path = full.split("?")[0]!;
  const siteMatch = /^\/sites\/([\w-]+)(?:\/(settings|page|posts|publishing|trends|health|opportunities|autopilot|rankings|ai|links|report)(?:\/([\w-]+))?)?/.exec(path);
  const view = siteMatch ? "sites" : path.startsWith("/clients") ? "clients" : path.startsWith("/team") ? "members" : path.startsWith("/settings") ? "settings" : path.startsWith("/calendar") ? "calendar" : "sites";
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    setCurrent(pick());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me]);

  const switchTo = (id: string) => {
    if (id === "__new") return setCreating(true);
    const ws = me.workspaces.find((w) => w.id === id);
    if (ws) {
      store.set(ws.id);
      setCurrent(ws);
      navigate("/");
    }
  };

  return (
    <div className="shell">
      <aside className="side">
        <img className="side-logo" src="/brand/famesurge-logo.svg" alt="FameSurge" height={26} />
        <label className="field compact">
          <span>Workspace</span>
          <select value={current.id} onChange={(e) => switchTo(e.target.value)}>
            {me.workspaces.map((w) => (
              <option key={w.id} value={w.id}>{w.name}</option>
            ))}
            <option value="__new">+ New workspace…</option>
          </select>
        </label>
        <nav aria-label="Workspace">
          {([["sites", "/", "Sites"], ["calendar", "/calendar", "Calendar"], ["clients", "/clients", "Clients"], ["members", "/team", "Team"], ["settings", "/settings", "Settings"]] as const).map(([v, to, label]) => (
            <a
              key={v}
              href={to}
              className={view === v ? "nav on" : "nav"}
              aria-current={view === v ? "page" : undefined}
              onClick={(e) => {
                e.preventDefault();
                setCreating(false);
                navigate(to);
              }}
            >
              {label}
            </a>
          ))}
        </nav>
        <div className="side-foot">
          <div className="who">
            {me.user.avatarUrl ? <img src={me.user.avatarUrl} alt="" width={28} height={28} referrerPolicy="no-referrer" /> : <span className="avatar">{(me.user.name ?? me.user.email)[0]?.toUpperCase()}</span>}
            <span>
              <strong>{me.user.name ?? me.user.email}</strong>
              <small>{roleLabel(current.role)}</small>
            </span>
          </div>
          <SignOutLink />
        </div>
      </aside>

      <main className="main">
        {creating ? (
          <Panel title="New workspace" lede="Each workspace has its own sites, posts, team and billing.">
            <WorkspaceForm
              submitLabel="Create workspace"
              onDone={async (id) => {
                store.set(id);
                setCreating(false);
                await reload();
              }}
            />
            <button className="link" onClick={() => setCreating(false)}>Cancel</button>
          </Panel>
        ) : siteMatch ? (
          <SitePage
            key={`${current.id}:${siteMatch[1]}`}
            ws={current}
            siteId={siteMatch[1]!}
            view={
              siteMatch[2] === "page"
                ? { page: new URLSearchParams(full.split("?")[1] ?? "").get("url") ?? "" }
                : siteMatch[2] === "posts"
                  ? siteMatch[3]
                    ? { post: siteMatch[3] }
                    : "posts"
                  : siteMatch[2] === "settings" || siteMatch[2] === "publishing" || siteMatch[2] === "trends" || siteMatch[2] === "health" || siteMatch[2] === "opportunities" || siteMatch[2] === "autopilot" || siteMatch[2] === "rankings" || siteMatch[2] === "ai" || siteMatch[2] === "links" || siteMatch[2] === "report"
                    ? siteMatch[2]
                    : "performance"
            }
          />
        ) : view === "sites" ? (
          <SiteList key={current.id} ws={current} />
        ) : view === "calendar" ? (
          <Suspense fallback={<p className="muted">Loading…</p>}>
            <CalendarView ws={current} />
          </Suspense>
        ) : view === "clients" ? (
          <Suspense fallback={<p className="muted">Loading…</p>}>
            <ClientsView
              onOpen={(id) => {
                switchTo(id);
                navigate("/");
              }}
            />
          </Suspense>
        ) : view === "members" ? (
          <Members ws={current} me={me} />
        ) : (
          <Settings ws={current} me={me} reload={reload} />
        )}
      </main>
    </div>
  );
}

export function Panel({ title, lede, children }: { title: string; lede?: string; children: ReactNode }) {
  return (
    <section className="panel">
      <h1>{title}</h1>
      {lede && <p className="muted lede">{lede}</p>}
      {children}
    </section>
  );
}

const ROLE_HELP: Record<Role, string> = {
  owner: "Everything, including billing and the team",
  editor: "Manages sites and publishes posts",
  writer: "Writes and edits drafts",
  viewer: "Reads reports",
};
export const roleLabel = (r: Role) => (r === "viewer" ? "Viewer (client access)" : r[0]!.toUpperCase() + r.slice(1));

function Members({ ws, me }: { ws: Workspace; me: MeResponse }) {
  const [members, setMembers] = useState<MemberResponse[] | null>(null);
  const [invites, setInvites] = useState<InviteResponse[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const manage = can(ws.role, "members.manage");

  const refresh = useCallback(async () => {
    try {
      setMembers(await api.members(ws.id));
      if (manage) setInvites(await api.invites(ws.id));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't load the team.");
    }
  }, [ws.id, manage]);
  useEffect(() => {
    setMembers(null);
    void refresh();
  }, [refresh]);

  const act = async (fn: () => Promise<unknown>, ok?: string) => {
    setError(null);
    setNotice(null);
    try {
      await fn();
      if (ok) setNotice(ok);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "That didn't work.");
    }
  };

  return (
    <Panel title="Team" lede="People in this workspace and what they can do.">
      {error && <p className="notice" role="alert">{error}</p>}
      {notice && <p className="notice ok" role="status">{notice}</p>}
      {manage && <InviteForm onInvite={(email, role) => act(() => api.invite(ws.id, email, role), `Invite sent to ${email}.`)} />}
      {!members ? (
        <p className="muted">Loading team…</p>
      ) : (
        <table className="table">
          <thead>
            <tr><th scope="col">Person</th><th scope="col">Role</th><th scope="col"><span className="sr">Actions</span></th></tr>
          </thead>
          <tbody>
            {members.map((m) => (
              <tr key={m.userId}>
                <td>
                  <strong>{m.name ?? m.email}</strong>
                  {m.userId === me.user.id && <span className="tag">You</span>}
                  <small>{m.email}</small>
                </td>
                <td>
                  {manage ? (
                    <select aria-label={`Role for ${m.email}`} value={m.role} onChange={(e) => act(() => api.changeRole(ws.id, m.userId, e.target.value as Role))}>
                      {(["owner", "editor", "writer", "viewer"] as const).map((r) => <option key={r} value={r}>{roleLabel(r)}</option>)}
                    </select>
                  ) : (
                    roleLabel(m.role)
                  )}
                  <small>{ROLE_HELP[m.role]}</small>
                </td>
                <td className="right">
                  {manage && m.userId !== me.user.id && (
                    <button className="link danger" onClick={() => confirm(`Remove ${m.email} from ${ws.name}?`) && act(() => api.removeMember(ws.id, m.userId))}>Remove</button>
                  )}
                </td>
              </tr>
            ))}
            {invites.map((i) => (
              <tr key={i.id} className="pending">
                <td>
                  <strong>{i.email}</strong>
                  <span className="tag">Invited</span>
                  <small>Sent by {i.invitedBy ?? "a former member"} · expires {new Date(i.expiresAt).toLocaleDateString("en", { month: "short", day: "numeric" })}</small>
                </td>
                <td>
                  {roleLabel(i.role)}
                  <small>{ROLE_HELP[i.role]}</small>
                </td>
                <td className="right nowrap">
                  <button className="link" onClick={() => act(() => api.resendInvite(ws.id, i.id), `Sent the invite to ${i.email} again.`)}>Resend</button>{" "}
                  <button className="link danger" onClick={() => confirm(`Cancel the invite for ${i.email}?`) && act(() => api.cancelInvite(ws.id, i.id))}>Cancel</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Panel>
  );
}

function InviteForm({ onInvite }: { onInvite: (email: string, role: Exclude<Role, "owner">) => Promise<void> }) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Exclude<Role, "owner">>("writer");
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="row-form"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        await onInvite(email.trim(), role);
        setEmail("");
        setBusy(false);
      }}
    >
      <label className="field grow">
        <span>Email</span>
        <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="teammate@company.com" required />
      </label>
      <label className="field">
        <span>Role</span>
        <select value={role} onChange={(e) => setRole(e.target.value as Exclude<Role, "owner">)}>
          <option value="editor">Editor</option>
          <option value="writer">Writer</option>
          <option value="viewer">Viewer</option>
        </select>
      </label>
      <button className="btn" disabled={busy}>{busy ? "Sending…" : "Send invite"}</button>
      <p className="fine full">They get an email with a link to join. It works for 7 days, with Google or an email sign-in link.</p>
    </form>
  );
}

function Settings({ ws, me, reload }: { ws: Workspace; me: MeResponse; reload: () => Promise<void> }) {
  const [name, setName] = useState(ws.name);
  const [msg, setMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  useEffect(() => setName(ws.name), [ws]);
  const owner = can(ws.role, "workspace.update");

  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setMsg(null);
    try {
      await fn();
      setMsg({ kind: "ok", text: ok });
      await reload();
    } catch (e) {
      setMsg({ kind: "err", text: e instanceof Error ? e.message : "That didn't work." });
    }
  };

  return (
    <Panel title="Settings">
      {msg && <p className={msg.kind === "ok" ? "notice ok" : "notice"} role="status">{msg.text}</p>}
      <form className="stack narrow" onSubmit={(e) => { e.preventDefault(); void run(() => api.renameWorkspace(ws.id, name), "Workspace renamed"); }}>
        <label className="field">
          <span>Workspace name</span>
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} disabled={!owner} />
        </label>
        {owner && <button className="btn" disabled={name.trim() === ws.name || name.trim().length < 2}>Rename workspace</button>}
      </form>

      {owner && (
        <Suspense fallback={null}>
          <BrandSettings ws={ws} />
        </Suspense>
      )}

      <section className="settings-block">
        <h2>Email alerts</h2>
        <label className="check">
          <input
            type="checkbox"
            checked={me.emailAlerts}
            onChange={(e) => void run(() => api.updateMe({ emailAlerts: e.target.checked }), e.target.checked ? "Email alerts are on" : "Email alerts are off")}
          />
          <span>
            Email me when publishing fails, a Search Console sync breaks, or a site fails its nightly health check
            <small>{me.user.email}. Only owners and editors get these, in every workspace they belong to.</small>
          </span>
        </label>
      </section>

      {owner && <Activity ws={ws} />}

      <div className="danger-zone">
        <h2>Leave or delete</h2>
        <p className="muted">Leaving removes your access. Deleting removes the workspace and everything in it for everyone, and can't be undone.</p>
        <div className="actions">
          <button className="btn quiet" onClick={() => confirm(`Leave ${ws.name}?`) && run(() => api.removeMember(ws.id, me.user.id), "You left the workspace")}>Leave workspace</button>
          {owner && (
            <button
              className="btn danger"
              onClick={() => prompt(`Type the workspace name to delete it permanently:\n${ws.name}`) === ws.name && run(() => api.deleteWorkspace(ws.id), "Workspace deleted")}
            >
              Delete workspace
            </button>
          )}
        </div>
      </div>
    </Panel>
  );
}

function Activity({ ws }: { ws: Workspace }) {
  const [log, setLog] = useState<AuditEntry[] | null>(null);
  useEffect(() => {
    api.audit(ws.id).then(setLog, () => setLog([]));
  }, [ws.id]);
  return (
    <section className="settings-block">
      <h2>Activity</h2>
      <p className="muted">Who changed the team, published or removed articles, and managed keys and destinations. The latest 100 entries.</p>
      {!log ? (
        <p className="muted">Loading…</p>
      ) : log.length === 0 ? (
        <p className="muted">Nothing yet. Team changes and publishing show here.</p>
      ) : (
        <ol className="activity">
          {log.map((e) => (
            <li key={e.id}>
              <span>{e.summary}</span>
              <small>{e.actor ?? "FameSurge"} · {new Date(e.createdAt).toLocaleString("en", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</small>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function SignOutLink() {
  return (
    <button
      className="link"
      onClick={async () => {
        await api.signOut().catch(() => undefined);
        window.location.href = "/sign-in";
      }}
    >
      Sign out
    </button>
  );
}
