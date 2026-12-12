import { useCallback, useEffect, useState } from "react";
import { can, type ClientOverview, type MeResponse, type Metrics, type ReportResponse, type SiteResponse, type WorkspaceResponse } from "@famesurge/shared";
import { api } from "./api";
import { LineChart, delta, formatMetric, type MetricKey } from "./charts";
import { navigate } from "./router";

type Workspace = MeResponse["workspaces"][number];
const errText = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);
const monthName = (m: string) => new Intl.DateTimeFormat("en", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${m}-01T00:00:00Z`));
const dayFmt = new Intl.DateTimeFormat("en", { day: "numeric", month: "short", timeZone: "UTC" });
const nf = new Intl.NumberFormat("en");
const months = (n: number) => Array.from({ length: n }, (_, i) => new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - i, 1)).toISOString().slice(0, 7));
const path = (u: string) => {
  try {
    const x = new URL(u);
    return x.pathname === "/" ? x.hostname : x.pathname;
  } catch {
    return u;
  }
};

/** The report itself: the same for the dashboard, the printed PDF and the client's link. */
export function Report({ r }: { r: ReportResponse }) {
  const brandName = r.brand.name || "FameSurge";
  const accent = r.brand.color || "#1f6b4a";
  const kpis: MetricKey[] = ["clicks", "impressions", "ctr", "position"];
  const label: Record<MetricKey, string> = { clicks: "Clicks from Google", impressions: "Times shown in Google", ctr: "Click rate", position: "Average position" };
  const series = r.search.daily.map((d) => ({ date: d.date, clicks: d.clicks, impressions: d.impressions, ctr: d.impressions ? d.clicks / d.impressions : 0, position: null }));
  const rankChange = r.rankings.avgNow !== null && r.rankings.avgBefore !== null ? r.rankings.avgBefore - r.rankings.avgNow : null;
  return (
    <article className="report" style={{ ["--accent" as string]: accent }}>
      <header className="report-head">
        <div className="report-brand">
          {r.brand.logoUrl ? <img src={r.brand.logoUrl} alt={brandName} /> : <strong>{brandName}</strong>}
        </div>
        <div>
          <h1>{r.site.name}</h1>
          <p>
            {monthName(r.month)} report · <a href={r.site.url}>{r.site.url.replace(/^https?:\/\//, "")}</a>
          </p>
        </div>
      </header>

      <section className="report-sec">
        <h2>Search traffic</h2>
        {!r.search.connected ? (
          <p className="muted">Search Console isn't connected for this site, so there's no search data.</p>
        ) : (
          <>
            <div className="report-kpis">
              {kpis.map((k) => {
                const d = delta(k, r.search.now, r.search.before);
                return (
                  <div key={k}>
                    <span>{label[k]}</span>
                    <strong>{formatMetric(k, r.search.now[k as keyof Metrics] as number | null)}</strong>
                    <small className={d?.good === true ? "up" : d?.good === false ? "down" : undefined}>{d ? `${d.text} vs ${monthName(r.period.prevStart.slice(0, 7)).split(" ")[0]}` : "—"}</small>
                  </div>
                );
              })}
            </div>
            {series.length > 1 && (
              <div className="report-chart">
                <LineChart series={series} metric="clicks" height={200} />
              </div>
            )}
            <div className="report-cols">
              <div>
                <h3>Top pages</h3>
                <table className="report-table">
                  <thead>
                    <tr><th scope="col">Page</th><th scope="col" className="num">Clicks</th><th scope="col" className="num">Position</th></tr>
                  </thead>
                  <tbody>
                    {r.search.pages.map((p) => (
                      <tr key={p.key}><td>{path(p.key)}</td><td className="num">{nf.format(p.clicks)}</td><td className="num">{p.position ?? "—"}</td></tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div>
                <h3>Top searches</h3>
                <table className="report-table">
                  <thead>
                    <tr><th scope="col">Search</th><th scope="col" className="num">Clicks</th><th scope="col" className="num">Position</th></tr>
                  </thead>
                  <tbody>
                    {r.search.queries.map((q) => (
                      <tr key={q.key}><td>{q.key}</td><td className="num">{nf.format(q.clicks)}</td><td className="num">{q.position ?? "—"}</td></tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </>
        )}
      </section>

      <section className="report-sec">
        <h2>Published this month</h2>
        {r.published.length === 0 ? (
          <p className="muted">No new articles this month.</p>
        ) : (
          <ul className="report-list">
            {r.published.map((p) => (
              <li key={p.title + p.publishedAt}>
                <span>{dayFmt.format(new Date(p.publishedAt))}</span>
                {p.url ? <a href={p.url}>{p.title}</a> : p.title}
              </li>
            ))}
          </ul>
        )}
      </section>

      {r.rankings.tracked > 0 && (
        <section className="report-sec">
          <h2>Google rankings</h2>
          <div className="report-kpis three">
            <div><span>Searches tracked</span><strong>{r.rankings.tracked}</strong></div>
            <div><span>On page one</span><strong>{r.rankings.top10}</strong><small>{r.rankings.top3} in the top 3</small></div>
            <div>
              <span>Average position</span>
              <strong>{r.rankings.avgNow ?? "—"}</strong>
              {rankChange !== null && Math.abs(rankChange) >= 0.1 && <small className={rankChange > 0 ? "up" : "down"}>{rankChange > 0 ? "↑" : "↓"} {Math.abs(rankChange).toFixed(1)} since the start of the month</small>}
            </div>
          </div>
          {r.rankings.movers.length > 0 && (
            <table className="report-table">
              <thead>
                <tr><th scope="col">Biggest moves</th><th scope="col" className="num">Start</th><th scope="col" className="num">End</th></tr>
              </thead>
              <tbody>
                {r.rankings.movers.map((m) => (
                  <tr key={m.keyword}><td>{m.keyword}</td><td className="num">{m.from ?? "—"}</td><td className={`num ${(m.from ?? 101) > (m.to ?? 101) ? "up" : "down"}`}>{m.to ?? "—"}</td></tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}

      {(r.ai.answers > 0 || r.ai.overviewShown > 0 || r.links.gained > 0 || r.links.live > 0) && (
        <section className="report-sec">
          <h2>AI search and links</h2>
          <div className="report-kpis three">
            {r.ai.answers > 0 && <div><span>AI answers citing the site</span><strong>{r.ai.cited}</strong><small>of {r.ai.answers} checked; named in {r.ai.mentioned}</small></div>}
            {r.ai.overviewShown > 0 && <div><span>Google AI Overviews citing the site</span><strong>{r.ai.overviewCited}</strong><small>of {r.ai.overviewShown} shown</small></div>}
            {(r.links.gained > 0 || r.links.live > 0) && <div><span>New links this month</span><strong>{r.links.gained}</strong><small>{r.links.live} live in total</small></div>}
          </div>
        </section>
      )}

      <footer className="report-foot">
        Prepared by {brandName} · Search data from Google Search Console, {dayFmt.format(new Date(`${r.period.start}T00:00:00Z`))}–{dayFmt.format(new Date(`${r.period.end}T00:00:00Z`))}
      </footer>
    </article>
  );
}

/** In the dashboard: pick a month, download as PDF, or share a link with the client. */
export function ReportPage({ ws, site }: { ws: Workspace; site: SiteResponse }) {
  const params = new URLSearchParams(window.location.search);
  const [month, setMonth] = useState(params.get("month") ?? months(2)[1]!);
  const [r, setR] = useState<ReportResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [shares, setShares] = useState<Array<{ id: string; month: string; expiresAt: string }>>([]);
  const [link, setLink] = useState<string | null>(null);
  const share = can(ws.role, "posts.publish");

  const load = useCallback(async () => {
    setR(null);
    setError(null);
    try {
      setR(await api.report(ws.id, site.id, month));
      setShares(await api.reportShares(ws.id, site.id));
    } catch (e) {
      setError(errText(e, "Couldn't build the report."));
    }
  }, [ws.id, site.id, month]);
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <section className="panel wide report-page">
      <div className="report-tools no-print">
        <a href={`/sites/${site.id}`} onClick={(e) => (e.preventDefault(), navigate(`/sites/${site.id}`))}>← {site.name}</a>
        <label className="field compact">
          <span>Month</span>
          <select
            value={month}
            onChange={(e) => {
              setMonth(e.target.value);
              setLink(null);
              window.history.replaceState(null, "", `?month=${e.target.value}`);
            }}
          >
            {months(13).map((m) => <option key={m} value={m}>{monthName(m)}{m === months(1)[0] ? " (so far)" : ""}</option>)}
          </select>
        </label>
        <button className="btn" disabled={!r} onClick={() => window.print()}>Download PDF</button>
        {share && (
          <button
            className="btn quiet"
            disabled={!r}
            onClick={async () => {
              try {
                const s = await api.shareReport(ws.id, site.id, month);
                setLink(s.url);
                await navigator.clipboard.writeText(s.url).catch(() => undefined);
                setShares(await api.reportShares(ws.id, site.id));
              } catch (e) {
                setError(errText(e, "Couldn't create the link."));
              }
            }}
          >
            Share with client
          </button>
        )}
      </div>
      {link && (
        <p className="notice ok no-print" role="status">
          Link copied. Anyone with it can view this report for 90 days, without an account: <a href={link}>{link}</a>
        </p>
      )}
      {error && <p className="notice" role="alert">{error}</p>}
      {!r && !error && <p className="muted">Building the report…</p>}
      {r && <Report r={r} />}
      {share && shares.length > 0 && (
        <details className="no-print shares">
          <summary>Shared links ({shares.length})</summary>
          <ul>
            {shares.map((s) => (
              <li key={s.id}>
                {monthName(s.month)} · expires {dayFmt.format(new Date(s.expiresAt))}{" "}
                <button className="link small danger" onClick={async () => (await api.revokeReportShare(ws.id, site.id, s.id), setShares(await api.reportShares(ws.id, site.id)))}>Turn off</button>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

/** What a client sees from a share link: the report and nothing else. */
export function PublicReport({ token }: { token: string }) {
  const [r, setR] = useState<ReportResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void api.publicReport(token).then(setR, (e) => setError(errText(e, "This report link doesn't work.")));
  }, [token]);
  useEffect(() => {
    if (r) document.title = `${r.site.name} · ${monthName(r.month)} report`;
  }, [r]);
  return (
    <main className="public-report">
      {error && <p className="notice" role="alert">{error}</p>}
      {!r && !error && <p className="muted">Loading the report…</p>}
      {r && (
        <>
          <div className="report-tools no-print">
            <button className="btn quiet" onClick={() => window.print()}>Download PDF</button>
          </div>
          <Report r={r} />
        </>
      )}
    </main>
  );
}

/** All the workspaces this person runs, for agencies with a workspace per client. */
export function ClientsView({ onOpen }: { onOpen: (workspaceId: string) => void }) {
  const [list, setList] = useState<ClientOverview[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void api.clients().then(setList, (e) => setError(errText(e, "Couldn't load clients.")));
  }, []);
  return (
    <section className="panel">
      <h1>Clients</h1>
      <p className="muted lede">Every workspace you own or edit. Agencies usually keep one workspace per client and invite the client as a viewer.</p>
      {error && <p className="notice" role="alert">{error}</p>}
      {!list && !error && <p className="muted">Loading…</p>}
      {list && (
        <div className="table-wrap">
          <table className="table perf">
            <thead>
              <tr>
                <th scope="col">Workspace</th>
                <th scope="col" className="num">Sites</th>
                <th scope="col" className="num">Clicks, 28 days</th>
                <th scope="col" className="num">Published, 30 days</th>
                <th scope="col">Needs you</th>
              </tr>
            </thead>
            <tbody>
              {list.map((c) => {
                const change = c.clicksBefore ? Math.round(((c.clicks - c.clicksBefore) / c.clicksBefore) * 100) : null;
                return (
                  <tr key={c.workspaceId}>
                    <td className="key">
                      <button className="link" onClick={() => onOpen(c.workspaceId)}><strong>{c.name}</strong></button>
                      <small>{c.role === "owner" ? "Owner" : "Editor"} · {c.plan[0]!.toUpperCase() + c.plan.slice(1)} plan</small>
                    </td>
                    <td className="num">{c.sites}</td>
                    <td className="num">
                      {nf.format(c.clicks)}
                      {change !== null && change !== 0 && <small className={change > 0 ? "up" : "down"}>{change > 0 ? "↑" : "↓"} {Math.abs(change)}%</small>}
                    </td>
                    <td className="num">{c.published30}</td>
                    <td>
                      {c.awaitingReview > 0 && <span className="pill requested">{c.awaitingReview} to review</span>}
                      {c.needsAttention > 0 && <span className="pill missing">{c.needsAttention} site{c.needsAttention > 1 ? "s" : ""} with problems</span>}
                      {!c.awaitingReview && !c.needsAttention && <span className="muted small">Nothing</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/** Settings → Report branding (owners). */
export function BrandSettings({ ws }: { ws: Workspace }) {
  const [w, setW] = useState<WorkspaceResponse | null>(null);
  const [name, setName] = useState("");
  const [color, setColor] = useState("#1f6b4a");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const load = useCallback(async () => {
    const x = await api.workspace(ws.id);
    setW(x);
    setName(x.brand.name ?? "");
    setColor(x.brand.color ?? "#1f6b4a");
  }, [ws.id]);
  useEffect(() => {
    void load().catch(() => undefined);
  }, [load]);
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setMsg(null);
    try {
      await fn();
      await load();
      setMsg({ ok: true, text: ok });
    } catch (e) {
      setMsg({ ok: false, text: errText(e, "That didn't work.") });
    }
  };
  if (!w) return null;
  return (
    <section className="settings-block">
      <h2>Report branding</h2>
      <p className="muted">Client reports show your name, colour and logo instead of FameSurge.</p>
      {msg && <p className={msg.ok ? "notice ok" : "notice"} role="status">{msg.text}</p>}
      <form className="stack narrow" onSubmit={(e) => (e.preventDefault(), void run(() => api.saveBrand(ws.id, { name: name.trim() || null, color }), "Branding saved."))}>
        <label className="field">
          <span>Agency or brand name</span>
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} placeholder="Logstar Media" />
        </label>
        <label className="field">
          <span>Accent colour</span>
          <span className="row-gap">
            <input type="color" value={color} onChange={(e) => setColor(e.target.value)} aria-label="Accent colour" />
            <code>{color}</code>
          </span>
        </label>
        <div>
          <button className="btn">Save branding</button>
        </div>
      </form>
      <div className="brand-logo">
        {w.brand.logoUrl ? <img src={w.brand.logoUrl} alt="Your logo" /> : <span className="muted small">No logo yet</span>}
        <label className="btn quiet small">
          {w.brand.logoUrl ? "Replace logo" : "Upload logo"}
          <input
            type="file"
            accept="image/png,image/jpeg,image/webp"
            className="sr"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void run(() => api.uploadBrandLogo(ws.id, f), "Logo uploaded.");
              e.target.value = "";
            }}
          />
        </label>
        {w.brand.logoUrl && <button className="link small danger" onClick={() => void run(() => api.removeBrandLogo(ws.id), "Logo removed.")}>Remove</button>}
      </div>
      <p className="fine">PNG, JPEG or WebP, up to 500 KB. A wide logo on a transparent background prints best.</p>
    </section>
  );
}
