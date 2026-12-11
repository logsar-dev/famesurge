import { useEffect, useState } from "react";
import { can, type HealthResponse, type MeResponse, type SiteResponse, type TrendRow, type TrendsResponse } from "@famesurge/shared";
import { api } from "./api";
import { navigate } from "./router";

type Workspace = MeResponse["workspaces"][number];
const nf = new Intl.NumberFormat("en");
const shortDate = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" });
const errText = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);
const path = (url: string | null) => {
  if (!url) return "";
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
};

// ---------------------------------------------------------------- Trend Radar

export function TrendsView({ ws, site }: { ws: Workspace; site: SiteResponse }) {
  const [data, setData] = useState<TrendsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const write = can(ws.role, "posts.write");

  useEffect(() => {
    api.trends(ws.id, site.id).then(setData, (e) => setError(errText(e, "Couldn't load trends.")));
  }, [ws.id, site.id]);

  const writeAbout = async (q: string) => {
    try {
      const p = await api.createPost(ws.id, site.id, { keyword: q });
      navigate(`/sites/${site.id}/posts/${p.id}`);
    } catch (e) {
      setError(errText(e, "Couldn't start the article."));
    }
  };

  if (!site.gscProperty) return <div className="empty"><h2>Connect Search Console first</h2><p className="muted">Trend Radar compares the searches people use to find this site, week by week. Link a Search Console property in Settings.</p></div>;
  if (error) return <p className="notice" role="alert">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  if (!data.end) return <div className="empty"><h2>No searches yet</h2><p className="muted">Trends appear once Search Console data has arrived.</p></div>;

  const period = `${shortDate.format(new Date(`${data.start}T12:00:00Z`))} – ${shortDate.format(new Date(`${data.end}T12:00:00Z`))}`;
  const table = (rows: TrendRow[], kind: "new" | "rising") => (
    <div className="table-wrap">
      <table className="table perf">
        <thead>
          <tr>
            <th scope="col">Search</th>
            <th scope="col" className="num">Impressions</th>
            <th scope="col" className="num">{kind === "rising" ? "Before" : "Clicks"}</th>
            <th scope="col" className="num">Position</th>
            {write && <th scope="col"><span className="sr">Actions</span></th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.query}>
              <td className="key">
                <strong>{r.query}</strong>
                {r.page && <small>Shows {path(r.page)}</small>}
              </td>
              <td className="num">
                {nf.format(r.impressions)}
                {kind === "rising" && r.previousImpressions > 0 && <small className="up">+{Math.round((r.impressions / r.previousImpressions - 1) * 100)}%</small>}
              </td>
              <td className="num">{nf.format(kind === "rising" ? r.previousImpressions : r.clicks)}</td>
              <td className="num">{r.position.toFixed(1)}</td>
              {write && <td className="right"><button className="link small" onClick={() => void writeAbout(r.query)}>Write about this</button></td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  return (
    <div className="radar">
      <p className="muted">Searches from Search Console for {period}, compared with the 14 days before. New searches haven't shown up in the 90 days before that.</p>
      <section className="card">
        <h2>New searches <span className="count">{data.newQueries.length}</span></h2>
        <p className="fine">People started finding the site with these. A dedicated article often wins them while competition is thin.</p>
        {data.newQueries.length ? table(data.newQueries, "new") : <p className="muted">No new searches in the last 14 days.</p>}
      </section>
      <section className="card">
        <h2>Rising searches <span className="count">{data.rising.length}</span></h2>
        <p className="fine">At least 50% more impressions than the 14 days before. Refresh the page that shows for them, or write a closer match.</p>
        {data.rising.length ? table(data.rising, "rising") : <p className="muted">Nothing rising sharply right now.</p>}
      </section>
      <p className="fine">Search volumes from a keyword data provider come with Phase 2.</p>
    </div>
  );
}

// ---------------------------------------------------------------- Health

const ICON: Record<string, string> = { pass: "✓", warn: "!", fail: "✕" };
const WORD: Record<string, string> = { pass: "Healthy", warn: "Needs a look", fail: "Problems found" };

export function HealthView({ ws, site, onChange }: { ws: Workspace; site: SiteResponse; onChange: (s: SiteResponse) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const h: HealthResponse | null = site.health;
  const canRun = can(ws.role, "posts.write");

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      onChange(await api.runHealthCheck(ws.id, site.id));
    } catch (e) {
      setError(errText(e, "The check didn't run."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="health">
      <div className="row-between">
        <p className="muted">
          FameSurge checks {site.url.replace(/^https?:\/\//, "")} every night: the home page, robots.txt, the sitemap, and which AI assistants can read the site.
          {h && ` Last checked ${new Date(h.checkedAt).toLocaleString("en", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}.`}
        </p>
        {canRun && <button className="btn quiet small" onClick={run} disabled={busy}>{busy ? "Checking…" : "Check now"}</button>}
      </div>
      {error && <p className="notice" role="alert">{error}</p>}
      {!h ? (
        <div className="empty">
          <h2>Not checked yet</h2>
          <p className="muted">The first check runs tonight{canRun ? ", or run it now" : ""}.</p>
        </div>
      ) : (
        <>
          <p className={`health-sum ${h.status}`}><span aria-hidden="true">{ICON[h.status]}</span> {WORD[h.status]}</p>
          <ul className="checks big">
            {h.checks.map((c) => (
              <li key={c.id} className={c.status}>
                <span className="mark" aria-label={c.status}>{ICON[c.status]}</span>
                <div>
                  <strong>{c.label}</strong>
                  <small>{c.detail}</small>
                </div>
              </li>
            ))}
          </ul>
          <section className="card">
            <h2>AI crawlers</h2>
            <p className="fine">What the site's robots.txt says to the crawlers behind AI assistants. Allowed crawlers can read your articles and cite them in answers.</p>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr><th scope="col">Crawler</th><th scope="col">Run by</th><th scope="col">robots.txt</th></tr>
                </thead>
                <tbody>
                  {h.crawlers.map((c) => (
                    <tr key={c.name}>
                      <td><code>{c.name}</code></td>
                      <td>{c.owner}</td>
                      <td><span className={`chip ${c.allowed ? "good" : "warn"}`}>{c.allowed ? "Allowed" : "Blocked"}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
