import { useCallback, useEffect, useState } from "react";
import { RANK_LOCATIONS, can, type CompetitorResponse, type MeResponse, type RankRow, type RankingsResponse, type SiteResponse } from "@famesurge/shared";
import { api } from "./api";

type Workspace = MeResponse["workspaces"][number];
const errText = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);
const shortDate = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" });
const path = (url: string | null) => {
  if (!url) return "";
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
};

/** A tiny position chart: higher on the chart is better (position 1 at the top). */
function Spark({ history, depth }: { history: RankRow["history"]; depth: number }) {
  if (history.length < 2) return <span className="muted small">—</span>;
  const w = 96;
  const h = 26;
  const y = (p: number | null) => (p === null ? h - 2 : 2 + ((Math.min(p, depth) - 1) / Math.max(1, depth - 1)) * (h - 4));
  const pts = history.map((d, i) => `${((i / (history.length - 1)) * (w - 4) + 2).toFixed(1)},${y(d.position).toFixed(1)}`).join(" ");
  return (
    <svg className="spark" width={w} height={h} viewBox={`0 0 ${w} ${h}`} role="img" aria-label={`Last ${history.length} checks, from ${history[0]!.position ?? "unranked"} to ${history.at(-1)!.position ?? "unranked"}`}>
      <polyline points={pts} fill="none" stroke="var(--moss)" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

function Change({ now, before }: { now: number | null; before: number | null }) {
  if (now === null || before === null) return <span className="muted">—</span>;
  const d = before - now;
  if (d === 0) return <span className="muted">0</span>;
  return <span className={d > 0 ? "up" : "down"}>{d > 0 ? `▲ ${d}` : `▼ ${-d}`}</span>;
}

export function RankingsView({ ws, site }: { ws: Workspace; site: SiteResponse }) {
  const [data, setData] = useState<RankingsResponse | null>(null);
  const [comps, setComps] = useState<CompetitorResponse[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [kw, setKw] = useState("");
  const [loc, setLoc] = useState(2566);
  const [device, setDevice] = useState<"desktop" | "mobile">("desktop");
  const [domain, setDomain] = useState("");
  const [watchUrl, setWatchUrl] = useState<Record<string, string>>({});
  const write = can(ws.role, "posts.write");
  const manage = can(ws.role, "sites.manage");

  const refresh = useCallback(async () => {
    try {
      const [r, c] = await Promise.all([api.rankings(ws.id, site.id), api.competitors(ws.id, site.id)]);
      setData(r);
      setComps(c);
    } catch (e) {
      setError(errText(e, "Couldn't load rankings."));
    }
  }, [ws.id, site.id]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const act = async (fn: () => Promise<unknown>, ok?: string) => {
    setError(null);
    setNotice(null);
    try {
      await fn();
      if (ok) setNotice(ok);
      await refresh();
      return true;
    } catch (e) {
      setError(errText(e, "That didn't work."));
      return false;
    }
  };

  const suggest = async () => {
    try {
      const ideas = await api.ideas(ws.id, site.id);
      const tracked = new Set(data?.keywords.map((k) => k.keyword) ?? []);
      setKw(ideas.map((i) => i.query).filter((q) => !tracked.has(q)).slice(0, 10).join("\n"));
    } catch {
      /* ignore */
    }
  };

  if (!data || !comps) return error ? <p className="notice" role="alert">{error}</p> : <p className="muted">Loading…</p>;
  const domains = data.competitors;

  return (
    <div className="rankings">
      {!data.enabled && (
        <p className="notice warn" role="status">
          Daily rank checks start once DataForSEO is connected. You can add searches now; their positions appear the day after it's set up.
        </p>
      )}
      {error && <p className="notice" role="alert">{error}</p>}
      {notice && <p className="notice ok" role="status">{notice}</p>}

      <section className="card">
        <h2>Tracked searches <span className="count">{data.keywords.length}</span></h2>
        <p className="fine">Google's top {data.depth} results, checked once a day. Owners and editors get an email when a search drops 5 or more places, or falls off the first page.</p>
        {data.keywords.length > 0 && (
          <div className="table-wrap">
            <table className="table perf">
              <thead>
                <tr>
                  <th scope="col">Search</th>
                  <th scope="col" className="num">Position</th>
                  <th scope="col" className="num">7 days</th>
                  <th scope="col">Trend</th>
                  {domains.map((d) => <th key={d} scope="col" className="num comp-col">{d}</th>)}
                  {write && <th scope="col"><span className="sr">Actions</span></th>}
                </tr>
              </thead>
              <tbody>
                {data.keywords.map((k) => (
                  <tr key={k.id}>
                    <td className="key">
                      <strong>{k.keyword}</strong>
                      <small>{k.location}{k.device === "mobile" ? " · mobile" : ""}{k.url ? ` · ${path(k.url)}` : ""}</small>
                    </td>
                    <td className="num big-num">{k.checkedAt ? (k.position ?? `>${data.depth}`) : "…"}</td>
                    <td className="num"><Change now={k.position} before={k.previous} /></td>
                    <td><Spark history={k.history} depth={data.depth} /></td>
                    {domains.map((d) => <td key={d} className="num">{k.competitors[d] ?? (k.checkedAt ? "—" : "")}</td>)}
                    {write && (
                      <td className="right">
                        <button className="link small danger" onClick={() => confirm(`Stop tracking “${k.keyword}”? Its history is deleted.`) && void act(() => api.removeKeyword(ws.id, site.id, k.id))}>Remove</button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {write && (
          <form
            className="row-form rank-add"
            onSubmit={async (e) => {
              e.preventDefault();
              const keywords = kw.split("\n").map((x) => x.trim()).filter((x) => x.length >= 2);
              if (!keywords.length) return;
              if (await act(() => api.trackKeywords(ws.id, site.id, keywords, loc, device), `Tracking ${keywords.length} search${keywords.length > 1 ? "es" : ""}. The first positions appear after tomorrow's check.`)) setKw("");
            }}
          >
            <label className="field grow">
              <span className="row-between">
                Searches to track, one per line
                {site.gscProperty && <button type="button" className="link small" onClick={() => void suggest()}>Suggest from Search Console</button>}
              </span>
              <textarea rows={3} value={kw} onChange={(e) => setKw(e.target.value)} placeholder={"repot snake plant\nbest indoor plants nigeria"} />
            </label>
            <label className="field">
              <span>Country</span>
              <select value={loc} onChange={(e) => setLoc(Number(e.target.value))}>
                {RANK_LOCATIONS.map((l) => <option key={l.code} value={l.code}>{l.name}</option>)}
              </select>
            </label>
            <label className="field">
              <span>Device</span>
              <select value={device} onChange={(e) => setDevice(e.target.value as "desktop" | "mobile")}>
                <option value="desktop">Desktop</option>
                <option value="mobile">Mobile</option>
              </select>
            </label>
            <button className="btn" disabled={!kw.trim()}>Track</button>
          </form>
        )}
      </section>

      <section className="card">
        <h2>Competitors <span className="count">{comps.length}</span></h2>
        <p className="fine">FameSurge reads each competitor's sitemap every night to spot new posts, re-checks the pages you watch for changes, and shows their positions next to yours above.</p>
        {manage && (
          <form className="row-form" onSubmit={async (e) => {
            e.preventDefault();
            if (await act(() => api.addCompetitor(ws.id, site.id, domain), `Watching ${domain}. The first scan records what's there today; new posts show from tomorrow.`)) setDomain("");
          }}>
            <label className="field grow">
              <span>Competitor website</span>
              <input value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="competitor.com" required />
            </label>
            <button className="btn">Add</button>
          </form>
        )}
        {comps.length === 0 ? (
          <p className="muted">No competitors yet. Add the sites that outrank you for your main searches.</p>
        ) : (
          <div className="comp-list">
            {comps.map((c) => (
              <article key={c.id} className="comp">
                <header className="row-between">
                  <div>
                    <h3>{c.domain}</h3>
                    <small className="muted">
                      {c.lastCheckedAt ? `${c.pages} pages in the sitemap · checked ${shortDate.format(new Date(c.lastCheckedAt))}` : "First scan running…"}
                    </small>
                  </div>
                  {manage && <button className="link small danger" onClick={() => confirm(`Stop watching ${c.domain}?`) && void act(() => api.removeCompetitor(ws.id, site.id, c.id))}>Remove</button>}
                </header>
                {c.lastError && <p className="notice warn">{c.lastError}</p>}
                <h4>New posts</h4>
                {c.newPages.length === 0 ? (
                  <p className="muted small">None in the last 60 days.</p>
                ) : (
                  <ul className="comp-pages">
                    {c.newPages.map((p) => (
                      <li key={p.id}>
                        <a href={p.url} target="_blank" rel="noreferrer noopener">{p.title ?? path(p.url)}</a>
                        <small>{shortDate.format(new Date(p.firstSeenAt))}{p.wordCount ? ` · ${p.wordCount.toLocaleString()} words` : ""}</small>
                      </li>
                    ))}
                  </ul>
                )}
                <h4>Watched pages</h4>
                {c.watched.length === 0 ? (
                  <p className="muted small">Watch a page that ranks above you to see when they change it.</p>
                ) : (
                  <ul className="comp-pages">
                    {c.watched.map((p) => (
                      <li key={p.id}>
                        <a href={p.url} target="_blank" rel="noreferrer noopener">{p.title ?? path(p.url)}</a>
                        <small>{p.lastChange ? `${p.lastChange} · ${shortDate.format(new Date(p.lastChangedAt!))}` : "No changes seen yet"}</small>
                        {write && <button className="link small" onClick={() => void act(() => api.watchPage(ws.id, site.id, c.id, p.url, false))}>Stop watching</button>}
                      </li>
                    ))}
                  </ul>
                )}
                {write && (
                  <form className="row-form" onSubmit={async (e) => {
                    e.preventDefault();
                    if (await act(() => api.watchPage(ws.id, site.id, c.id, watchUrl[c.id] ?? "", true), "Watching it. Changes show after the next nightly check.")) setWatchUrl({ ...watchUrl, [c.id]: "" });
                  }}>
                    <label className="field grow">
                      <span className="sr">Page to watch</span>
                      <input type="url" value={watchUrl[c.id] ?? ""} onChange={(e) => setWatchUrl({ ...watchUrl, [c.id]: e.target.value })} placeholder={`https://${c.domain}/a-page`} required />
                    </label>
                    <button className="btn quiet small">Watch page</button>
                  </form>
                )}
              </article>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
