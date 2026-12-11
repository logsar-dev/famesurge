import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { can, type MeResponse, type MemberResponse, type Role } from "@famesurge/shared";
import { api, ApiRequestError, signInUrl } from "./api";
import { SiteList, SitePage } from "./sites";
import { navigate, usePath } from "./router";

type Workspace = MeResponse["workspaces"][number];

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
      if (window.location.pathname.startsWith("/sign-in")) window.history.replaceState(null, "", "/");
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

  if (state === "loading") return <div className="splash" aria-busy="true"><img src="/brand/famesurge-mark.svg" alt="" width={40} height={40} /></div>;
  if (state === "offline") return <SignIn message={error} />;
  if (state === "signed-out" || !me) return <SignIn message={SIGN_IN_ERRORS[new URLSearchParams(window.location.search).get("error") ?? ""] ?? null} />;
  if (me.workspaces.length === 0) return <FirstWorkspace me={me} onCreated={load} />;
  return <Shell me={me} reload={load} />;
}

function SignIn({ message }: { message: string | null }) {
  return (
    <main className="auth">
      <img className="auth-logo" src="/brand/famesurge-logo.svg" alt="FameSurge" height={34} />
      <h1>Sign in to your dashboard</h1>
      <p className="muted">Use the Google account you'll connect to Search Console. We only ask for your name and email to sign you in.</p>
      {message && <p className="notice" role="alert">{message}</p>}
      <a className="btn btn-google" href={signInUrl}>
        <GoogleG /> Continue with Google
      </a>
      <p className="fine">
        By continuing you agree to the <a href="https://famesurge.com/terms/">Terms</a> and <a href="https://famesurge.com/privacy/">Privacy Policy</a>.
      </p>
    </main>
  );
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
  const siteMatch = /^\/sites\/([\w-]+)(?:\/(settings|page|posts|publishing)(?:\/([\w-]+))?)?/.exec(path);
  const view = siteMatch ? "sites" : path.startsWith("/team") ? "members" : path.startsWith("/settings") ? "settings" : "sites";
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
          {([["sites", "/", "Sites"], ["members", "/team", "Team"], ["settings", "/settings", "Settings"]] as const).map(([v, to, label]) => (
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
                  : siteMatch[2] === "settings"
                    ? "settings"
                    : siteMatch[2] === "publishing"
                    ? "publishing"
                    : "performance"
            }
          />
        ) : view === "sites" ? (
          <SiteList key={current.id} ws={current} />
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
export const roleLabel = (r: Role) => r[0]!.toUpperCase() + r.slice(1);

function Members({ ws, me }: { ws: Workspace; me: MeResponse }) {
  const [members, setMembers] = useState<MemberResponse[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const manage = can(ws.role, "members.manage");

  const refresh = useCallback(async () => {
    try {
      setMembers(await api.members(ws.id));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't load the team.");
    }
  }, [ws.id]);
  useEffect(() => {
    setMembers(null);
    void refresh();
  }, [refresh]);

  const act = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "That didn't work.");
    }
  };

  return (
    <Panel title="Team" lede="People in this workspace and what they can do.">
      {error && <p className="notice" role="alert">{error}</p>}
      {manage && <AddMember onAdd={(email, role) => act(() => api.addMember(ws.id, email, role))} />}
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
          </tbody>
        </table>
      )}
    </Panel>
  );
}

function AddMember({ onAdd }: { onAdd: (email: string, role: Exclude<Role, "owner">) => Promise<void> }) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Exclude<Role, "owner">>("writer");
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="row-form"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        await onAdd(email, role);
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
      <button className="btn" disabled={busy}>{busy ? "Adding…" : "Add to team"}</button>
      <p className="fine full">They need to sign in to FameSurge once before you can add them. Email invites come later.</p>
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

function GoogleG() {
  return (
    <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z" />
      <path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
      <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z" />
      <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z" />
    </svg>
  );
}
