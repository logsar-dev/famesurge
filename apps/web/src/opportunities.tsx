import { Fragment, useEffect, useState } from "react";
import { can, type MeResponse, type Opportunity, type OpportunitiesResponse, type SiteResponse, type TitleSuggestionsResponse } from "@famesurge/shared";
import { api } from "./api";
import { navigate } from "./router";

type Workspace = MeResponse["workspaces"][number];
const nf = new Intl.NumberFormat("en");
const pct = (n: number) => `${(n * 100).toFixed(n < 0.1 ? 1 : 0)}%`;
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
/** "/how-to-water-plants/" → "how to water plants" */
const topicFromPath = (url: string) => decodeURIComponent(path(url)).split("/").filter(Boolean).pop()?.replace(/[-_]+/g, " ").replace(/\.\w+$/, "") || "";

type Section = "striking" | "lowCtr" | "decay" | "missing";
const SECTIONS: Array<{ key: Section; title: string; lede: string }> = [
  { key: "striking", title: "Almost on page one", lede: "Searches where the site ranks 8 to 20. A stronger, more focused article can move them onto the first page." },
  { key: "lowCtr", title: "Seen but not clicked", lede: "Pages on Google's first page whose click rate is under half the usual for their position. A better title and description usually fixes it." },
  { key: "decay", title: "Losing clicks", lede: "Pages with at least 30% fewer clicks than the 28 days before. Refresh the content, update dates and facts, and check what now ranks above them." },
  { key: "missing", title: "Missing content", lede: "Searches people use to find the site where no page ranks in the top 20. Each is a topic worth its own article." },
];

export function OpportunitiesView({ ws, site }: { ws: Workspace; site: SiteResponse }) {
  const [data, setData] = useState<OpportunitiesResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const write = can(ws.role, "posts.write");

  useEffect(() => {
    api.opportunities(ws.id, site.id).then(setData, (e) => setError(errText(e, "Couldn't load opportunities.")));
  }, [ws.id, site.id]);

  const startArticle = async (keyword: string, notes?: string) => {
    try {
      const p = await api.createPost(ws.id, site.id, { keyword: keyword.slice(0, 120), ...(notes ? { notes } : {}) });
      navigate(`/sites/${site.id}/posts/${p.id}`);
    } catch (e) {
      setError(errText(e, "Couldn't start the article."));
    }
  };

  if (!site.gscProperty)
    return (
      <div className="empty">
        <h2>Connect Search Console first</h2>
        <p className="muted">Opportunities come from the searches people use to find this site. Link a Search Console property in Settings.</p>
      </div>
    );
  if (error && !data) return <p className="notice" role="alert">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  if (!data.end) return <div className="empty"><h2>No searches yet</h2><p className="muted">Opportunities appear once Search Console data has arrived.</p></div>;

  const total = SECTIONS.reduce((n, s) => n + data[s.key].length, 0);
  const actions = (o: Opportunity, kind: Section) => {
    if (!write) return null;
    if (o.postId && kind !== "missing")
      return <button className="link small" onClick={() => navigate(`/sites/${site.id}/posts/${o.postId}`)}>Open article</button>;
    if (kind === "lowCtr") {
      const id = `t:${o.page}`;
      return <button className="link small" aria-expanded={open === id} onClick={() => setOpen(open === id ? null : id)}>Suggest titles</button>;
    }
    if (kind === "decay")
      return <button className="link small" onClick={() => void startArticle(topicFromPath(o.page ?? ""), `Refresh of ${o.page}. It lost clicks recently: update facts and dates, cover what readers now search for, and keep what still works.`)}>Write an update</button>;
    return <button className="link small" onClick={() => void startArticle(o.query ?? "")}>Write about this</button>;
  };

  return (
    <div className="radar">
      <p className="muted">
        From Search Console, {shortDate.format(new Date(`${data.start}T12:00:00Z`))} – {shortDate.format(new Date(`${data.end}T12:00:00Z`))}. {total ? `${total} found.` : "Nothing stands out right now."}
      </p>
      {error && <p className="notice" role="alert">{error}</p>}
      {notice && <p className="notice ok" role="status">{notice}</p>}
      {SECTIONS.map((s) => {
        const list = data[s.key];
        const byPage = s.key === "lowCtr" || s.key === "decay";
        return (
          <section className="card" key={s.key}>
            <h2>{s.title} <span className="count">{list.length}</span></h2>
            <p className="fine">{s.lede}</p>
            {list.length === 0 ? (
              <p className="muted">None right now.</p>
            ) : (
              <div className="table-wrap">
                <table className="table perf">
                  <thead>
                    <tr>
                      <th scope="col">{byPage ? "Page" : "Search"}</th>
                      <th scope="col" className="num">{s.key === "decay" ? "Clicks before" : "Impressions"}</th>
                      <th scope="col" className="num">{s.key === "decay" ? "Clicks now" : s.key === "lowCtr" ? "Click rate" : "Clicks"}</th>
                      <th scope="col" className="num">Position</th>
                      {write && <th scope="col"><span className="sr">Actions</span></th>}
                    </tr>
                  </thead>
                  <tbody>
                    {list.map((o) => {
                      const key = `${s.key}:${o.query ?? ""}:${o.page ?? ""}`;
                      return (
                        <Fragment key={key}>
                          <tr>
                            <td className="key">
                              <strong>{byPage ? path(o.page) || "/" : o.query}</strong>
                              {!byPage && o.page && <small>Shows {path(o.page)}</small>}
                              {o.postId && <small>A FameSurge article</small>}
                            </td>
                            <td className="num">{nf.format(s.key === "decay" ? (o.previousClicks ?? 0) : o.impressions)}</td>
                            <td className="num">
                              {s.key === "lowCtr" ? (
                                <>
                                  {pct(o.ctr)}
                                  <small>usually {pct(o.expectedCtr ?? 0)}</small>
                                </>
                              ) : s.key === "decay" ? (
                                <>
                                  {nf.format(o.clicks)}
                                  <small className="down">−{Math.round((1 - o.clicks / Math.max(1, o.previousClicks ?? 1)) * 100)}%</small>
                                </>
                              ) : (
                                nf.format(o.clicks)
                              )}
                            </td>
                            <td className="num">{o.position ? o.position.toFixed(1) : "—"}</td>
                            {write && <td className="right">{actions(o, s.key)}</td>}
                          </tr>
                          {open === `t:${o.page}` && o.page && (
                            <tr className="expand">
                              <td colSpan={5}>
                                <TitleIdeas ws={ws} site={site} page={o.page} postId={o.postId} onApplied={(m) => setNotice(m)} />
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}

function TitleIdeas({ ws, site, page, postId, onApplied }: { ws: Workspace; site: SiteResponse; page: string; postId: string | null; onApplied: (msg: string) => void }) {
  const [res, setRes] = useState<TitleSuggestionsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<number | null>(null);
  useEffect(() => {
    api.titleSuggestions(ws.id, site.id, page).then(setRes, (e) => setError(errText(e, "Couldn't suggest titles.")));
  }, [ws.id, site.id, page]);
  if (error) return <p className="notice" role="alert">{error}</p>;
  if (!res) return <p className="muted">Writing three options… This uses one of today's AI generations.</p>;
  return (
    <div className="titles">
      <p className="fine">
        Now: <strong>{res.current.title ?? "no title found"}</strong>
        {res.current.metaDescription && <> — {res.current.metaDescription}</>}
      </p>
      <ol>
        {res.suggestions.map((s, i) => (
          <li key={i}>
            <div className="serp">
              <span className="serp-title">{s.title}</span>
              <span className="serp-url">{page.replace(/^https?:\/\//, "")}</span>
              <span className="serp-desc">{s.metaDescription}</span>
            </div>
            <small>{s.why}</small>
            <div className="actions">
              {postId ? (
                <button
                  className="btn small"
                  onClick={async () => {
                    await api.updatePost(ws.id, site.id, postId, { title: s.title, metaDescription: s.metaDescription });
                    onApplied("Title and description saved. Open the article and click “Update live article” to send them to the site.");
                  }}
                >
                  Use this
                </button>
              ) : (
                <button
                  className="btn quiet small"
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(`${s.title}\n${s.metaDescription}`);
                      setCopied(i);
                    } catch {
                      /* clipboard blocked */
                    }
                  }}
                >
                  {copied === i ? "Copied" : "Copy"}
                </button>
              )}
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}
