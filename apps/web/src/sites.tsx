import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { can, type GoogleConnectionResponse, type GscPropertyResponse, type MeResponse, type OnboardingResponse, type SiteResponse } from "@famesurge/shared";
import { api, connectGoogleUrl } from "./api";
import { Panel } from "./App";
import { clearFlag, navigate, peekFlag } from "./router";
import { PageDetail, SitePerformanceView, StatusChip, WorkspaceOverview } from "./performance";
import { lazy, Suspense } from "react";

// The editor is large; load it only when someone opens Articles.
const PostsView = lazy(() => import("./writer").then((m) => ({ default: m.PostsView })));
const Writer = lazy(() => import("./writer").then((m) => ({ default: m.Writer })));
const PublishingView = lazy(() => import("./publishing").then((m) => ({ default: m.PublishingView })));
const AiVisibilityView = lazy(() => import("./aivisibility").then((m) => ({ default: m.AiVisibilityView })));
const LinksView = lazy(() => import("./links").then((m) => ({ default: m.LinksView })));
const ReportPage = lazy(() => import("./report").then((m) => ({ default: m.ReportPage })));
const RankingsView = lazy(() => import("./rankings").then((m) => ({ default: m.RankingsView })));
const AutopilotView = lazy(() => import("./autopilot").then((m) => ({ default: m.AutopilotView })));
const OpportunitiesView = lazy(() => import("./opportunities").then((m) => ({ default: m.OpportunitiesView })));
const TrendsView = lazy(() => import("./radar").then((m) => ({ default: m.TrendsView })));
const HealthView = lazy(() => import("./radar").then((m) => ({ default: m.HealthView })));
const Loading = () => <p className="muted">Loading…</p>;

type Workspace = MeResponse["workspaces"][number];

/** Search Console keeps about 16 months: the backfill target. */
const HISTORY_DAYS = 486;

const GOOGLE_FLAGS: Record<string, { ok: boolean; text: string }> = {
  connected: { ok: true, text: "Google connected. Now choose the Search Console property for this site." },
  scope: { ok: false, text: "FameSurge needs to read Search Console. Connect again and leave the Search Console box ticked on Google's screen." },
  cancelled: { ok: false, text: "Google connection was cancelled." },
  expired: { ok: false, text: "That Google link expired. Try connecting again." },
  forbidden: { ok: false, text: "Only owners and editors can connect Google." },
  google: { ok: false, text: "Google didn't finish connecting. Try again in a moment." },
  error: { ok: false, text: "Something went wrong connecting Google. Try again." },
};

const nf = new Intl.NumberFormat("en");
const fmt = (n: number) => nf.format(n);
const errText = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);

function useGoogleFlag() {
  const [flag] = useState(() => {
    const v = peekFlag("google");
    return v ? (GOOGLE_FLAGS[v] ?? GOOGLE_FLAGS.error!) : null;
  });
  useEffect(() => clearFlag("google"), []);
  return flag;
}

// ------------------------------------------------------------------ list

export function SiteList({ ws }: { ws: Workspace }) {
  const [sites, setSites] = useState<SiteResponse[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const flag = useGoogleFlag();
  const manage = can(ws.role, "sites.manage");

  useEffect(() => {
    api.sites(ws.id).then(setSites, (e) => setError(errText(e, "Couldn't load sites.")));
  }, [ws.id]);

  return (
    <Panel title="Sites" lede={`Every website in ${ws.name}, with its Search Console numbers.`}>
      {flag && <p className={flag.ok ? "notice ok" : "notice"} role="status">{flag.text}</p>}
      {error && <p className="notice" role="alert">{error}</p>}
      {!sites ? (
        <p className="muted">Loading sites…</p>
      ) : sites.length === 0 && !adding ? (
        <div className="empty">
          <h2>Add your first site</h2>
          <p className="muted">Add a website, then connect its Search Console property to bring in 16 months of clicks and rankings.</p>
          {manage ? <button className="btn" onClick={() => setAdding(true)}>Add a site</button> : <p className="fine">Ask an owner or editor to add a site.</p>}
        </div>
      ) : (
        <>
          {manage && !adding && (
            <div className="toolbar">
              <button className="btn" onClick={() => setAdding(true)}>Add a site</button>
            </div>
          )}
          <GettingStarted ws={ws} sites={sites} />
          {sites.some((s) => s.sync.daysStored > 0) ? (
            <WorkspaceOverview ws={ws} sites={sites} />
          ) : sites.length > 0 && (
            <ul className="site-list">
              {sites.map((s) => (
                <li key={s.id}>
                  <a
                    href={`/sites/${s.id}`}
                    onClick={(e) => {
                      e.preventDefault();
                      navigate(`/sites/${s.id}`);
                    }}
                  >
                    <span className="site-main">
                      <strong>{s.name}</strong>
                      <small>{s.url.replace(/^https?:\/\//, "")}{s.niche ? ` · ${s.niche}` : ""}</small>
                    </span>
                    <span className="site-num">
                      {s.last28Days ? (
                        <>
                          <strong>{fmt(s.last28Days.clicks)}</strong>
                          <small>clicks, last 28 days</small>
                        </>
                      ) : (
                        <small>No data yet</small>
                      )}
                    </span>
                    <StatusChip site={s} />
                  </a>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {adding && (
        <SiteForm
          title="Add a site"
          submitLabel="Add site"
          onCancel={() => setAdding(false)}
          onSubmit={async (input) => {
            const site = await api.createSite(ws.id, input);
            navigate(`/sites/${site.id}`);
          }}
        />
      )}
    </Panel>
  );
}

// ------------------------------------------------------------------ getting started

const STEPS: Array<{ key: keyof OnboardingResponse; label: string; detail: string }> = [
  { key: "site", label: "Add a site", detail: "The website you want to grow." },
  { key: "searchConsole", label: "Connect Search Console", detail: "On the site's Settings tab. Brings in 16 months of searches." },
  { key: "article", label: "Write an article", detail: "Start from an idea on the Articles or Trends tab." },
  { key: "publishing", label: "Set up publishing", detail: "Connect WordPress, add a webhook, or create an API key on the Publishing tab." },
  { key: "published", label: "Publish or schedule it", detail: "Publish from the writer, or schedule it for later." },
  { key: "team", label: "Invite your team", detail: "Editors, writers and viewers, from the Team page." },
];

function GettingStarted({ ws, sites }: { ws: Workspace; sites: SiteResponse[] }) {
  const key = `fs:onboarding-hidden:${ws.id}`;
  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem(key) === "1";
    } catch {
      return false;
    }
  });
  const [done, setDone] = useState<OnboardingResponse | null>(null);
  useEffect(() => {
    if (!hidden) api.onboarding(ws.id).then(setDone, () => undefined);
  }, [ws.id, hidden, sites.length]);
  if (hidden || !done || ws.role === "viewer") return null;
  const count = STEPS.filter((s) => done[s.key]).length;
  if (count === STEPS.length) return null;
  const next = STEPS.find((s) => !done[s.key]);
  const hide = () => {
    try {
      localStorage.setItem(key, "1");
    } catch {
      /* storage unavailable */
    }
    setHidden(true);
  };
  return (
    <section className="card onboarding" aria-label="Getting started">
      <div className="row-between">
        <h2>Getting started <span className="count">{count} of {STEPS.length}</span></h2>
        <button className="link small" onClick={hide}>Hide</button>
      </div>
      <ol>
        {STEPS.map((s) => (
          <li key={s.key} className={done[s.key] ? "done" : s === next ? "next" : ""}>
            <span className="step-mark" aria-hidden="true">{done[s.key] ? "✓" : ""}</span>
            <div>
              <strong>{s.label}</strong>
              {s === next && <small>{s.detail}</small>}
            </div>
            <span className="sr">{done[s.key] ? "done" : "to do"}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

// ------------------------------------------------------------------ form

type SiteInput = { name: string; url: string; niche?: string; voiceProfile?: { tone?: string; audience?: string; notes?: string; imageStyle?: string } };

function SiteForm({
  title,
  submitLabel,
  initial,
  onSubmit,
  onCancel,
  disabled,
}: {
  title: string;
  submitLabel: string;
  initial?: SiteResponse;
  onSubmit: (input: SiteInput) => Promise<void>;
  onCancel?: () => void;
  disabled?: boolean;
}) {
  const [name, setName] = useState(initial?.name ?? "");
  const [url, setUrl] = useState(initial?.url ?? "https://");
  const [niche, setNiche] = useState(initial?.niche ?? "");
  const [tone, setTone] = useState(initial?.voiceProfile?.tone ?? "");
  const [audience, setAudience] = useState(initial?.voiceProfile?.audience ?? "");
  const [notes, setNotes] = useState(initial?.voiceProfile?.notes ?? "");
  const [imageStyle, setImageStyle] = useState(initial?.voiceProfile?.imageStyle ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      await onSubmit({ name, url, niche, voiceProfile: { tone, audience, notes, imageStyle } });
      setSaved(true);
    } catch (err) {
      setError(errText(err, "Couldn't save the site."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="card stack" onSubmit={submit}>
      <h2>{title}</h2>
      <div className="grid2">
        <label className="field">
          <span>Site name</span>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Green Thumb Journal" maxLength={80} required disabled={disabled} />
        </label>
        <label className="field">
          <span>Address</span>
          <input type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com" required disabled={disabled} />
        </label>
      </div>
      <label className="field">
        <span>Niche</span>
        <input value={niche} onChange={(e) => setNiche(e.target.value)} placeholder="Indoor gardening" maxLength={80} disabled={disabled} />
        <small>Used to find trending topics and to brief the AI writer.</small>
      </label>
      <fieldset className="voice">
        <legend>Voice</legend>
        <p className="fine">How articles for this site should sound. You can fill this in later.</p>
        <div className="grid2">
          <label className="field">
            <span>Tone</span>
            <input value={tone} onChange={(e) => setTone(e.target.value)} placeholder="Warm, practical, no jargon" maxLength={200} disabled={disabled} />
          </label>
          <label className="field">
            <span>Audience</span>
            <input value={audience} onChange={(e) => setAudience(e.target.value)} placeholder="First-time plant owners in apartments" maxLength={200} disabled={disabled} />
          </label>
        </div>
        <label className="field">
          <span>Notes for the writer</span>
          <textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={3} maxLength={2000} placeholder="Use metric units. Never recommend pesticides." disabled={disabled} />
        </label>
        <label className="field">
          <span>Image style</span>
          <input value={imageStyle} onChange={(e) => setImageStyle(e.target.value)} maxLength={300} placeholder="Bright natural-light photography, warm greens, plenty of space" disabled={disabled} />
          <small>How AI images for this site should look, so they're consistent across articles.</small>
        </label>
      </fieldset>
      {error && <p className="field-error" role="alert">{error}</p>}
      {!disabled && (
        <div className="actions">
          <button className="btn" disabled={busy}>{busy ? "Saving…" : submitLabel}</button>
          {onCancel && <button type="button" className="btn quiet" onClick={onCancel}>Cancel</button>}
          {saved && !onCancel && <span className="saved" role="status">Saved</span>}
        </div>
      )}
    </form>
  );
}

// ------------------------------------------------------------------ site page

export type SiteView = "performance" | "posts" | "publishing" | "settings" | "trends" | "health" | "opportunities" | "autopilot" | "rankings" | "ai" | "links" | "report" | { page: string } | { post: string };

export function SitePage({ ws, siteId, view }: { ws: Workspace; siteId: string; view: SiteView }) {
  const [site, setSite] = useState<SiteResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const flag = useGoogleFlag();
  const manage = can(ws.role, "sites.manage");

  const load = useCallback(async () => {
    try {
      setSite(await api.site(ws.id, siteId));
    } catch (e) {
      setError(errText(e, "Couldn't load this site."));
    }
  }, [ws.id, siteId]);

  useEffect(() => {
    void load();
  }, [load]);

  // While importing, refresh progress every 10 seconds.
  useEffect(() => {
    if (site?.sync.status !== "backfilling") return;
    const t = setInterval(() => void load(), 10_000);
    return () => clearInterval(t);
  }, [site?.sync.status, load]);

  if (error) return <Panel title="Site"><p className="notice" role="alert">{error}</p><BackLink /></Panel>;
  if (!site) return <Panel title="Site"><p className="muted">Loading…</p></Panel>;
  if (typeof view === "object" && "page" in view) return <PageDetail ws={ws} site={site} url={view.page} />;
  if (typeof view === "object") return <section className="panel wide"><Suspense fallback={<Loading />}><Writer key={view.post} ws={ws} site={site} postId={view.post} /></Suspense></section>;

  if (view === "report") return <Suspense fallback={<Loading />}><ReportPage ws={ws} site={site} /></Suspense>;

  // Coming back from Google lands on settings, where the Search Console card is.
  const tab = flag ? "settings" : view;
  const go = (to: string) => (e: React.MouseEvent) => {
    e.preventDefault();
    navigate(to);
  };

  return (
    <section className="panel">
      <BackLink />
      <h1>{site.name}</h1>
      <p className="muted lede">
        <a href={site.url} target="_blank" rel="noreferrer">{site.url.replace(/^https?:\/\//, "")}</a>
        {site.niche ? ` · ${site.niche}` : ""}
        {" · "}
        <a href={`/sites/${site.id}/report`} onClick={go(`/sites/${site.id}/report`)}>Client report</a>
      </p>
      <nav className="tabs" aria-label="Site" ref={(el) => {
        // On narrow screens the tabs scroll sideways; keep the current one in view.
        const cur = el?.querySelector<HTMLElement>('[aria-current="page"]');
        if (el && cur && (cur.offsetLeft < el.scrollLeft || cur.offsetLeft + cur.offsetWidth > el.scrollLeft + el.clientWidth)) el.scrollLeft = cur.offsetLeft - 16;
      }}>
        <a href={`/sites/${site.id}`} aria-current={tab === "performance" ? "page" : undefined} onClick={go(`/sites/${site.id}`)}>Performance</a>
        <a href={`/sites/${site.id}/opportunities`} aria-current={tab === "opportunities" ? "page" : undefined} onClick={go(`/sites/${site.id}/opportunities`)}>Opportunities</a>
        <a href={`/sites/${site.id}/rankings`} aria-current={tab === "rankings" ? "page" : undefined} onClick={go(`/sites/${site.id}/rankings`)}>Rankings</a>
        <a href={`/sites/${site.id}/ai`} aria-current={tab === "ai" ? "page" : undefined} onClick={go(`/sites/${site.id}/ai`)}>AI visibility</a>
        <a href={`/sites/${site.id}/trends`} aria-current={tab === "trends" ? "page" : undefined} onClick={go(`/sites/${site.id}/trends`)}>Trends</a>
        <a href={`/sites/${site.id}/posts`} aria-current={tab === "posts" ? "page" : undefined} onClick={go(`/sites/${site.id}/posts`)}>Articles</a>
        <a href={`/sites/${site.id}/autopilot`} aria-current={tab === "autopilot" ? "page" : undefined} onClick={go(`/sites/${site.id}/autopilot`)}>Autopilot</a>
        <a href={`/sites/${site.id}/links`} aria-current={tab === "links" ? "page" : undefined} onClick={go(`/sites/${site.id}/links`)}>Links</a>
        <a href={`/sites/${site.id}/publishing`} aria-current={tab === "publishing" ? "page" : undefined} onClick={go(`/sites/${site.id}/publishing`)}>Publishing</a>
        <a href={`/sites/${site.id}/health`} aria-current={tab === "health" ? "page" : undefined} onClick={go(`/sites/${site.id}/health`)}>
          Health{site.health && site.health.status !== "pass" && <span className={`dot ${site.health.status}`} aria-label={site.health.status === "fail" ? "problems found" : "needs a look"} />}
        </a>
        <a href={`/sites/${site.id}/settings`} aria-current={tab === "settings" ? "page" : undefined} onClick={go(`/sites/${site.id}/settings`)}>Settings</a>
      </nav>
      {flag && <p className={flag.ok ? "notice ok" : "notice"} role="status">{flag.text}</p>}

      {tab === "performance" ? <SitePerformanceView ws={ws} site={site} /> : tab === "rankings" ? <Suspense fallback={<Loading />}><RankingsView ws={ws} site={site} /></Suspense> : tab === "ai" ? <Suspense fallback={<Loading />}><AiVisibilityView ws={ws} site={site} /></Suspense> : tab === "links" ? <Suspense fallback={<Loading />}><LinksView ws={ws} site={site} /></Suspense> : tab === "autopilot" ? <Suspense fallback={<Loading />}><AutopilotView ws={ws} site={site} /></Suspense> : tab === "opportunities" ? <Suspense fallback={<Loading />}><OpportunitiesView ws={ws} site={site} /></Suspense> : tab === "trends" ? <Suspense fallback={<Loading />}><TrendsView ws={ws} site={site} /></Suspense> : tab === "health" ? <Suspense fallback={<Loading />}><HealthView ws={ws} site={site} onChange={setSite} /></Suspense> : tab === "posts" ? <Suspense fallback={<Loading />}><PostsView ws={ws} site={site} /></Suspense> : tab === "publishing" ? <Suspense fallback={<Loading />}><PublishingView ws={ws} site={site} /></Suspense> : <>
      <SearchConsoleCard ws={ws} site={site} manage={manage} onChange={setSite} reload={load} />

      <SiteForm
        title="Site details"
        submitLabel="Save changes"
        initial={site}
        disabled={!manage}
        onSubmit={async (input) => setSite(await api.updateSite(ws.id, site.id, input))}
      />

      {manage && (
        <div className="danger-zone">
          <h2>Delete site</h2>
          <p className="muted">Removes the site and its imported Search Console data from FameSurge. Nothing changes on the website or in Search Console.</p>
          <button
            className="btn danger"
            onClick={async () => {
              if (!confirm(`Delete ${site.name} from FameSurge?`)) return;
              try {
                await api.deleteSite(ws.id, site.id);
                navigate("/");
              } catch (e) {
                setError(errText(e, "Couldn't delete the site."));
              }
            }}
          >
            Delete site
          </button>
        </div>
      )}
      </>}
    </section>
  );
}

function BackLink() {
  return (
    <a
      className="back"
      href="/"
      onClick={(e) => {
        e.preventDefault();
        navigate("/");
      }}
    >
      ← All sites
    </a>
  );
}

function SearchConsoleCard({
  ws,
  site,
  manage,
  onChange,
  reload,
}: {
  ws: Workspace;
  site: SiteResponse;
  manage: boolean;
  onChange: (s: SiteResponse) => void;
  reload: () => Promise<void>;
}) {
  const [conns, setConns] = useState<GoogleConnectionResponse[] | null>(null);
  const [connId, setConnId] = useState<string>("");
  const [props, setProps] = useState<GscPropertyResponse[] | null>(null);
  const [property, setProperty] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [changing, setChanging] = useState(false);
  const loadedFor = useRef("");

  useEffect(() => {
    api.googleConnections(ws.id).then(
      (list) => {
        setConns(list);
        const preferred = list.find((c) => c.id === site.gscConnectionId) ?? list.find((c) => c.status === "active") ?? list[0];
        setConnId(preferred?.id ?? "");
      },
      (e) => setError(errText(e, "Couldn't load Google connections.")),
    );
  }, [ws.id, site.gscConnectionId]);

  const picking = manage && (!site.gscProperty || changing);

  useEffect(() => {
    if (!picking || !connId || loadedFor.current === connId) return;
    loadedFor.current = connId;
    setProps(null);
    setError(null);
    api.gscProperties(ws.id, connId).then(
      (list) => {
        setProps(list);
        setProperty(site.gscProperty && list.some((p) => p.property === site.gscProperty) ? site.gscProperty : suggest(site.url, list));
      },
      (e) => {
        setProps([]);
        setError(errText(e, "Couldn't load Search Console properties."));
      },
    );
  }, [picking, connId, ws.id, site.url, site.gscProperty]);

  const link = async () => {
    setBusy(true);
    setError(null);
    try {
      onChange(await api.linkGsc(ws.id, site.id, connId, property));
      setChanging(false);
    } catch (e) {
      setError(errText(e, "Couldn't link the property."));
    } finally {
      setBusy(false);
    }
  };

  const account = conns?.find((c) => c.id === site.gscConnectionId);
  const s = site.sync;

  return (
    <div className="card gsc">
      <div className="gsc-head">
        <h2>Search Console</h2>
        {site.gscProperty && <StatusChip site={site} />}
      </div>

      {site.gscProperty && !changing ? (
        <>
          <dl className="facts">
            <div><dt>Property</dt><dd>{site.gscProperty}</dd></div>
            <div><dt>Google account</dt><dd>{account?.email ?? "—"}</dd></div>
            <div><dt>Data stored</dt><dd>{s.daysStored ? `${fmt(s.daysStored)} days, ${s.oldestDate} to ${s.newestDate}` : "None yet"}</dd></div>
            <div>
              <dt>Last 28 days</dt>
              <dd>{site.last28Days ? `${fmt(site.last28Days.clicks)} clicks · ${fmt(site.last28Days.impressions)} impressions` : "—"}</dd>
            </div>
          </dl>
          {s.status === "backfilling" && (
            <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={HISTORY_DAYS} aria-valuenow={s.daysStored} aria-label="Import progress">
              <span style={{ width: `${Math.min(100, (s.daysStored / HISTORY_DAYS) * 100)}%` }} />
              <small>Importing 16 months of data. This usually takes a few minutes; you can leave this page.</small>
            </div>
          )}
          {s.status === "error" && (
            <div className="notice">
              {s.error ?? "The last sync failed."}{" "}
              {manage && <a href={connectGoogleUrl(ws.id, site.id)}>Reconnect Google</a>}
            </div>
          )}
          {manage && (
            <div className="actions">
              <button className="btn quiet" onClick={() => setChanging(true)}>Change property</button>
              <button
                className="link danger"
                onClick={async () => {
                  if (!confirm("Unlink Search Console? Imported data for this site will be removed.")) return;
                  await api.unlinkGsc(ws.id, site.id);
                  await reload();
                }}
              >
                Unlink
              </button>
            </div>
          )}
        </>
      ) : !manage ? (
        <p className="muted">Not connected yet. An owner or editor can connect Search Console.</p>
      ) : conns === null ? (
        <p className="muted">Loading…</p>
      ) : conns.length === 0 ? (
        <div className="stack">
          <p className="muted">
            Connect the Google account that has access to this site in Search Console. FameSurge only asks to <strong>read</strong> Search Console data; it can't change anything there.
          </p>
          <div><a className="btn" href={connectGoogleUrl(ws.id, site.id)}>Connect Google</a></div>
        </div>
      ) : (
        <div className="stack">
          <div className="grid2">
            <label className="field">
              <span>Google account</span>
              <select
                value={connId}
                onChange={(e) => {
                  loadedFor.current = "";
                  setConnId(e.target.value);
                }}
              >
                {conns.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.email ?? "Google account"}
                    {c.status !== "active" ? " (needs reconnecting)" : ""}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>Property</span>
              <select value={property} onChange={(e) => setProperty(e.target.value)} disabled={!props || props.length === 0}>
                {!props && <option>Loading properties…</option>}
                {props?.length === 0 && <option value="">{error ? "—" : "No properties on this account"}</option>}
                {props?.map((p) => <option key={p.property} value={p.property}>{p.property}</option>)}
              </select>
            </label>
          </div>
          {props?.length === 0 && !error && <p className="fine">This Google account has no verified Search Console properties. Connect a different account, or add the site in Search Console first.</p>}
          {error && <p className="field-error" role="alert">{error}</p>}
          <div className="actions">
            <button className="btn" onClick={link} disabled={busy || !property}>{busy ? "Linking…" : "Link property and import data"}</button>
            <a className="link" href={connectGoogleUrl(ws.id, site.id)}>Use another Google account</a>
            {changing && <button className="link" onClick={() => setChanging(false)}>Cancel</button>}
          </div>
        </div>
      )}
      {error && site.gscProperty && !changing && <p className="field-error" role="alert">{error}</p>}
    </div>
  );
}

/** Picks the property that matches the site's address: a Domain property first, then a URL-prefix one. */
function suggest(siteUrl: string, props: GscPropertyResponse[]): string {
  const host = new URL(siteUrl).host.replace(/^www\./, "");
  return (
    props.find((p) => p.property === `sc-domain:${host}`)?.property ??
    props.find((p) => p.property.startsWith("http") && new URL(p.property).host.replace(/^www\./, "") === host)?.property ??
    props[0]?.property ??
    ""
  );
}
