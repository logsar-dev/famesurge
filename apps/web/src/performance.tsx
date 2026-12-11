import { useEffect, useState } from "react";
import type {
  CannibalizationResponse,
  MeResponse,
  PagePerformance,
  RankedRow,
  SitePerformance,
  SiteResponse,
  WorkspacePerformance,
} from "@famesurge/shared";
import { api } from "./api";
import { LineChart, MetricTiles, RangePicker, Sparkline, delta, formatMetric, useRange, type MetricKey } from "./charts";
import { navigate } from "./router";

type Workspace = MeResponse["workspaces"][number];

const errText = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);
const shortUrl = (u: string) => u.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "") || "/";
const pathOf = (u: string) => {
  try {
    const p = new URL(u).pathname;
    return p === "/" ? "Home page" : decodeURI(p);
  } catch {
    return u;
  }
};

function useLoad<T>(fn: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setError(null);
    fn().then(
      (d) => live && setData(d),
      (e) => live && setError(errText(e, "Couldn't load performance data.")),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return { data, error };
}

function Delta({ metric, cur, prev }: { metric: MetricKey; cur: Parameters<typeof delta>[1]; prev: Parameters<typeof delta>[2] }) {
  const dl = delta(metric, cur, prev);
  if (!dl) return null;
  return <small className={`delta ${dl.good === true ? "up" : dl.good === false ? "down" : ""}`}>{dl.text}</small>;
}

// ---------------------------------------------------------------- workspace overview

export function WorkspaceOverview({ ws, sites }: { ws: Workspace; sites: SiteResponse[] }) {
  const [days, setDays] = useRange();
  const [metric, setMetric] = useState<MetricKey>("clicks");
  const { data, error } = useLoad(() => api.workspacePerformance(ws.id, days), [ws.id, days]);

  if (error) return <p className="notice" role="alert">{error}</p>;
  if (!data) return <p className="muted">Loading performance…</p>;
  if (!data.range) return null;

  const bySite = new Map(sites.map((s) => [s.id, s]));
  return (
    <>
      <RangePicker days={days} onChange={setDays} end={data.range.end} />
      <MetricTiles current={data.current} previous={data.previous} selected={metric} onSelect={setMetric} />
      <LineChart series={data.series} metric={metric} />
      <SitesTable data={data} metric={metric} bySite={bySite} />
    </>
  );
}

function SitesTable({ data, metric, bySite }: { data: WorkspacePerformance; metric: MetricKey; bySite: Map<string, SiteResponse> }) {
  const rows = [...data.sites].sort((a, b) => b.current.clicks - a.current.clicks || a.name.localeCompare(b.name));
  return (
    <div className="table-wrap">
      <table className="table perf">
        <thead>
          <tr>
            <th scope="col">Site</th>
            <th scope="col" className="num">Clicks</th>
            <th scope="col" className="num">Impressions</th>
            <th scope="col" className="num">CTR</th>
            <th scope="col" className="num">Position</th>
            <th scope="col">Clicks trend</th>
            <th scope="col"><span className="sr">Status</span></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((s) => {
            const site = bySite.get(s.id);
            return (
              <tr key={s.id} className="clickable" onClick={() => navigate(`/sites/${s.id}`)}>
                <td>
                  <a
                    href={`/sites/${s.id}`}
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      navigate(`/sites/${s.id}`);
                    }}
                  >
                    <strong>{s.name}</strong>
                  </a>
                  <small>{shortUrl(s.url)}</small>
                </td>
                {(["clicks", "impressions", "ctr", "position"] as const).map((k) => (
                  <td key={k} className={`num${k === metric ? " sel" : ""}`}>
                    {site?.gscProperty ? (
                      <>
                        {formatMetric(k, s.current[k])}
                        <Delta metric={k} cur={s.current} prev={s.previous} />
                      </>
                    ) : (
                      <span className="muted-dash">—</span>
                    )}
                  </td>
                ))}
                <td>{site?.gscProperty ? <Sparkline values={s.clicks} label={`${s.name}: clicks per day`} /> : null}</td>
                <td>{site && <StatusChip site={site} />}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function StatusChip({ site }: { site: SiteResponse }) {
  const s = site.sync;
  if (!site.gscProperty) return <span className="chip">Not connected</span>;
  if (s.status === "error") return <span className="chip bad">⚠ Needs attention</span>;
  if (s.status === "backfilling") return <span className="chip busy">Importing {Math.min(100, Math.round((s.daysStored / 486) * 100))}%</span>;
  return <span className="chip good">✓ Syncing daily</span>;
}

// ---------------------------------------------------------------- site performance

export function SitePerformanceView({ ws, site }: { ws: Workspace; site: SiteResponse }) {
  const [days, setDays] = useRange();
  const [metric, setMetric] = useState<MetricKey>("clicks");
  const [tab, setTab] = useState<"pages" | "queries">("pages");
  const { data, error } = useLoad(() => api.sitePerformance(ws.id, site.id, days), [ws.id, site.id, days, site.sync.daysStored > 0]);

  if (!site.gscProperty) {
    return (
      <div className="empty">
        <h2>Connect Search Console to see performance</h2>
        <p className="muted">Clicks, impressions, rankings and the pages and searches behind them appear here once this site is linked to its Search Console property.</p>
        <a
          className="btn"
          href={`/sites/${site.id}/settings`}
          onClick={(e) => {
            e.preventDefault();
            navigate(`/sites/${site.id}/settings`);
          }}
        >
          Connect Search Console
        </a>
      </div>
    );
  }
  if (error) return <p className="notice" role="alert">{error}</p>;
  if (!data) return <p className="muted">Loading performance…</p>;
  if (!data.range) return <p className="muted">The first days of data are still importing. Check back in a minute.</p>;

  return (
    <>
      <RangePicker days={days} onChange={setDays} end={data.range.end} />
      <MetricTiles current={data.current} previous={data.previous} selected={metric} onSelect={setMetric} />
      <LineChart series={data.series} metric={metric} />

      <div className="subtabs" role="tablist" aria-label="Breakdown">
        <button role="tab" aria-selected={tab === "pages"} className={tab === "pages" ? "on" : ""} onClick={() => setTab("pages")}>Top pages</button>
        <button role="tab" aria-selected={tab === "queries"} className={tab === "queries" ? "on" : ""} onClick={() => setTab("queries")}>Top searches</button>
      </div>
      {tab === "pages" ? (
        <RankedTable
          rows={data.topPages}
          keyLabel="Page"
          render={(r) => (
            <a
              href={pageHref(site.id, r.key)}
              onClick={(e) => {
                e.preventDefault();
                navigate(pageHref(site.id, r.key));
              }}
              title={r.key}
            >
              {pathOf(r.key)}
            </a>
          )}
          empty="No page data in this range yet."
        />
      ) : (
        <RankedTable rows={data.topQueries} keyLabel="Search" render={(r) => <span>{r.key}</span>} empty="No search data in this range yet." />
      )}
      <p className="fine note">
        Page and search figures leave out searches Google keeps private for privacy, so they add up to less than the site totals above.
      </p>

      <Cannibalization ws={ws} site={site} />
    </>
  );
}

const pageHref = (siteId: string, url: string) => `/sites/${siteId}/page?url=${encodeURIComponent(url)}`;

function RankedTable({ rows, keyLabel, render, empty }: { rows: RankedRow[]; keyLabel: string; render: (r: RankedRow) => React.ReactNode; empty: string }) {
  if (rows.length === 0) return <p className="muted pad">{empty}</p>;
  return (
    <div className="table-wrap">
      <table className="table perf">
        <thead>
          <tr>
            <th scope="col">{keyLabel}</th>
            <th scope="col" className="num">Clicks</th>
            <th scope="col" className="num">Impressions</th>
            <th scope="col" className="num">CTR</th>
            <th scope="col" className="num">Position</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key}>
              <td className="key">{render(r)}</td>
              <td className="num">{formatMetric("clicks", r.clicks)}</td>
              <td className="num">{formatMetric("impressions", r.impressions)}</td>
              <td className="num">{formatMetric("ctr", r.ctr)}</td>
              <td className="num">{formatMetric("position", r.position)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------- cannibalization

function Cannibalization({ ws, site }: { ws: Workspace; site: SiteResponse }) {
  const { data, error } = useLoad<CannibalizationResponse>(() => api.cannibalization(ws.id, site.id), [ws.id, site.id]);
  return (
    <section className="card cannibal">
      <h2>Pages competing for the same search</h2>
      <p className="muted">
        Searches, over the last 3 months, where two or more of your pages each get at least 10% of the impressions. Google may swap between them, so neither ranks as well as one strong page would. Merge them, or make each page's topic clearly different.
      </p>
      {error && <p className="notice" role="alert">{error}</p>}
      {!data ? (
        <p className="muted">Checking…</p>
      ) : data.queries.length === 0 ? (
        <p className="ok-line">✓ No competing pages found. Each search mostly goes to one page.</p>
      ) : (
        <ul className="cannibal-list">
          {data.queries.map((q) => (
            <li key={q.query}>
              <div className="cq-head">
                <strong>“{q.query}”</strong>
                <small>{formatMetric("impressions", q.impressions)} impressions · {q.pages.length} pages</small>
              </div>
              <div className="table-wrap tight">
              <table className="table compact">
                <thead>
                  <tr>
                    <th scope="col">Page</th>
                    <th scope="col" className="num">Share</th>
                    <th scope="col" className="num">Clicks</th>
                    <th scope="col" className="num">Position</th>
                  </tr>
                </thead>
                <tbody>
                  {q.pages.map((p) => (
                    <tr key={p.page}>
                      <td className="key">
                        <a
                          href={pageHref(site.id, p.page)}
                          onClick={(e) => {
                            e.preventDefault();
                            navigate(pageHref(site.id, p.page));
                          }}
                          title={p.page}
                        >
                          {pathOf(p.page)}
                        </a>
                      </td>
                      <td className="num">
                        <span className="share"><span style={{ width: `${Math.round(p.share * 100)}%` }} /></span>
                        {Math.round(p.share * 100)}%
                      </td>
                      <td className="num">{formatMetric("clicks", p.clicks)}</td>
                      <td className="num">{formatMetric("position", p.position)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- page detail

export function PageDetail({ ws, site, url }: { ws: Workspace; site: SiteResponse; url: string }) {
  const [days, setDays] = useRange();
  const [metric, setMetric] = useState<MetricKey>("clicks");
  const { data, error } = useLoad<PagePerformance>(() => api.pagePerformance(ws.id, site.id, url, days), [ws.id, site.id, url, days]);

  return (
    <section className="panel">
      <a
        className="back"
        href={`/sites/${site.id}`}
        onClick={(e) => {
          e.preventDefault();
          navigate(`/sites/${site.id}`);
        }}
      >
        ← {site.name}
      </a>
      <h1 className="page-title">{pathOf(url)}</h1>
      <p className="muted lede">
        <a href={url} target="_blank" rel="noreferrer">{shortUrl(url)}</a>
      </p>
      {error && <p className="notice" role="alert">{error}</p>}
      {!data ? (
        <p className="muted">Loading…</p>
      ) : !data.range ? (
        <p className="muted">No data yet.</p>
      ) : (
        <>
          <RangePicker days={days} onChange={setDays} end={data.range.end} />
          <MetricTiles current={data.current} previous={data.previous} selected={metric} onSelect={setMetric} />
          <LineChart series={data.series} metric={metric} />
          <h2 className="section-h">Searches that show this page</h2>
          <RankedTable rows={data.queries} keyLabel="Search" render={(r) => <span>{r.key}</span>} empty="No searches for this page in this range." />
          <p className="fine note">Leaves out searches Google keeps private, so these add up to less than the page's real total.</p>
        </>
      )}
    </section>
  );
}
