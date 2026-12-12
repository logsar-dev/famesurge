import { Fragment, useCallback, useEffect, useState } from "react";
import { AI_ENGINES, can, type AiAnswer, type AiEngineId, type AiVisibilityResponse, type LlmsTxtResponse, type MeResponse, type SiteResponse } from "@famesurge/shared";
import { api } from "./api";

type Workspace = MeResponse["workspaces"][number];
const errText = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);
const engineName = (id: string) => AI_ENGINES.find((e) => e.id === id)?.name ?? id;
const shortDate = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" });
const host = (u: string) => {
  try {
    return new URL(u).hostname.replace(/^www\./, "");
  } catch {
    return u;
  }
};

/** One engine's verdict on one question: cited (strongest), mentioned, or neither. */
function Verdict({ a, before }: { a: AiAnswer | undefined; before: boolean | undefined }) {
  if (!a) return <span className="verdict none">Not checked</span>;
  if (a.error) return <span className="verdict err" title={a.error}>No answer</span>;
  const label = a.cited ? "Cites you" : a.mentioned ? "Mentions you" : "Not there";
  const change = before === undefined || before === a.cited ? null : a.cited ? "new" : "lost";
  return (
    <span className={`verdict ${a.cited ? "cited" : a.mentioned ? "named" : "none"}`}>
      {label}
      {change && <em className={change === "new" ? "up" : "down"}> {change === "new" ? "▲ new" : "▼ lost"}</em>}
    </span>
  );
}

export function AiVisibilityView({ ws, site }: { ws: Workspace; site: SiteResponse }) {
  const [data, setData] = useState<AiVisibilityResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<{ engines: AiEngineId[]; brand: string; country: string } | null>(null);
  const write = can(ws.role, "posts.write");
  const manage = can(ws.role, "sites.manage");

  const refresh = useCallback(async () => {
    try {
      const d = await api.aiVisibility(ws.id, site.id);
      setData(d);
      setForm((f) => f ?? { engines: d.settings.engines, brand: d.settings.brand, country: d.settings.country ?? "" });
    } catch (e) {
      setError(errText(e, "Couldn't load AI visibility."));
    }
  }, [ws.id, site.id]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const act = async (fn: () => Promise<unknown>, ok?: string) => {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await fn();
      if (ok) setNotice(ok);
      await refresh();
      return true;
    } catch (e) {
      setError(errText(e, "That didn't work."));
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (!data || !form) return error ? <p className="notice" role="alert">{error}</p> : <p className="muted">Loading…</p>;
  const engines = data.settings.engines;
  const answers = data.prompts.flatMap((p) => p.answers.filter((a) => engines.includes(a.engine) && !a.error));
  const cited = answers.filter((a) => a.cited).length;
  const named = answers.filter((a) => a.mentioned).length;

  return (
    <div className="aiv">
      {!data.enabled && <p className="notice warn" role="status">AI checks start once DataForSEO is connected. You can add questions now; the first answers arrive the day after it's set up.</p>}
      {error && <p className="notice" role="alert">{error}</p>}
      {notice && <p className="notice ok" role="status">{notice}</p>}

      <section className="card">
        <div className="row-between">
          <h2>Do AI assistants recommend {site.name}?</h2>
          {manage && data.prompts.length > 0 && data.enabled && (
            <button className="btn quiet small" disabled={busy} onClick={() => void act(() => api.runAiChecks(ws.id, site.id), "Asking now. Answers appear here within a few minutes.")}>Check now</button>
          )}
        </div>
        <p className="fine">
          Each week FameSurge asks {engines.map(engineName).join(", ").replace(/, ([^,]*)$/, " and $1")} your questions with web search on, and records whether the answer names or links to {host(site.url)}.
          {data.lastRunAt ? ` Last checked ${shortDate.format(new Date(data.lastRunAt))}${data.nextRunAt ? `, next ${shortDate.format(new Date(data.nextRunAt))}` : ""}.` : ""}
          {data.spentThisMonth > 0 ? ` Spent this month: $${data.spentThisMonth.toFixed(2)}.` : ""}
        </p>
        {answers.length > 0 && (
          <dl className="aiv-stats">
            <div>
              <dt>Answers citing you</dt>
              <dd>{cited}<small> of {answers.length}</small></dd>
            </div>
            <div>
              <dt>Answers naming you</dt>
              <dd>{named}<small> of {answers.length}</small></dd>
            </div>
            <div>
              <dt>Google AI Overviews citing you</dt>
              <dd>{data.overview.cited}<small> of {data.overview.shown} shown</small></dd>
            </div>
          </dl>
        )}

        {data.prompts.length > 0 && (
          <div className="table-wrap">
            <table className="table perf aiv-table">
              <thead>
                <tr>
                  <th scope="col">Question</th>
                  {engines.map((e) => <th key={e} scope="col">{engineName(e)}</th>)}
                  {write && <th scope="col"><span className="sr">Actions</span></th>}
                </tr>
              </thead>
              <tbody>
                {data.prompts.map((p) => (
                  <Fragment key={p.id}>
                    <tr>
                      <td className="key">
                        <button className="link q" aria-expanded={open === p.id} onClick={() => setOpen(open === p.id ? null : p.id)}>{p.prompt}</button>
                      </td>
                      {engines.map((e) => <td key={e}><Verdict a={p.answers.find((a) => a.engine === e)} before={p.before[e]} /></td>)}
                      {write && (
                        <td className="right">
                          <button className="link small danger" onClick={() => confirm("Stop tracking this question? Its answers are deleted.") && void act(() => api.removeAiPrompt(ws.id, site.id, p.id))}>Remove</button>
                        </td>
                      )}
                    </tr>
                    {open === p.id && (
                      <tr className="aiv-detail">
                        <td colSpan={engines.length + (write ? 2 : 1)}>
                          {p.answers.length === 0 && <p className="muted small">No answers yet.</p>}
                          {engines.map((e) => p.answers.find((a) => a.engine === e)).filter((a): a is AiAnswer => !!a).map((a) => (
                            <article key={a.engine} className="aiv-answer">
                              <h3>{engineName(a.engine)} <small>{shortDate.format(new Date(a.date))}</small></h3>
                              {a.error ? <p className="notice warn">{a.error}</p> : <p>{a.answer || "No text returned."}</p>}
                              {a.competitors.length > 0 && <p className="fine">Competitors in this answer: {a.competitors.join(", ")}</p>}
                              {a.sources.length > 0 && (
                                <ol className="aiv-sources">
                                  {a.sources.map((s) => (
                                    <li key={s.url} className={a.citedUrls.includes(s.url) ? "mine" : undefined}>
                                      <a href={s.url} target="_blank" rel="noreferrer noopener">{s.title}</a> <small>{host(s.url)}</small>
                                    </li>
                                  ))}
                                </ol>
                              )}
                            </article>
                          ))}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {write && (
          <form
            className="row-form"
            onSubmit={async (e) => {
              e.preventDefault();
              const prompts = draft.split("\n").map((x) => x.trim()).filter((x) => x.length >= 8);
              if (prompts.length && (await act(() => api.addAiPrompts(ws.id, site.id, prompts), `Added ${prompts.length} question${prompts.length > 1 ? "s" : ""}. They're asked with the next weekly check.`))) setDraft("");
            }}
          >
            <label className="field grow">
              <span className="row-between">
                Questions people ask AI assistants, one per line
                <button
                  type="button"
                  className="link small"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    setError(null);
                    try {
                      const r = await api.suggestAiPrompts(ws.id, site.id);
                      setDraft(r.prompts.join("\n"));
                    } catch (e) {
                      setError(errText(e, "Couldn't suggest questions."));
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  {busy ? "Thinking…" : "Suggest questions with AI"}
                </button>
              </span>
              <textarea rows={4} value={draft} onChange={(e) => setDraft(e.target.value)} placeholder={"What's the best soil for a snake plant in Lagos?\nHow often should I water a fiddle leaf fig?"} />
            </label>
            <button className="btn" disabled={!draft.trim() || busy}>Add questions</button>
          </form>
        )}
      </section>

      <section className="card">
        <h2>Google AI Overviews</h2>
        <p className="fine">From the daily rank checks of searches tracked on the Rankings tab: whether Google showed an AI Overview, and whether it linked to you.</p>
        {data.overview.tracked === 0 ? (
          <p className="muted">Track searches on the Rankings tab to see this.</p>
        ) : data.overview.shown === 0 ? (
          <p className="muted">None of your {data.overview.tracked} tracked searches showed an AI Overview in the last check.</p>
        ) : (
          <ul className="aio-list">
            {data.overview.rows.map((r) => (
              <li key={r.keyword}>
                <strong>{r.keyword}</strong>
                <span className={`verdict ${r.cited ? "cited" : "none"}`}>{r.cited ? "Cites you" : "Not cited"}</span>
                {r.url && <a href={r.url} target="_blank" rel="noreferrer noopener" className="small">{new URL(r.url).pathname}</a>}
                {r.competitors.length > 0 && <small>Also cited: {r.competitors.join(", ")}</small>}
              </li>
            ))}
          </ul>
        )}
      </section>

      {manage && (
        <section className="card">
          <h2>Settings</h2>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              void act(() => api.aiSettings(ws.id, site.id, { engines: form.engines, brand: form.brand.trim() || null, country: form.country.trim() || null }), "Saved.");
            }}
          >
            <fieldset className="field">
              <legend>Assistants to ask</legend>
              <div className="chips">
                {AI_ENGINES.map((e) => (
                  <label key={e.id} className="check">
                    <input
                      type="checkbox"
                      checked={form.engines.includes(e.id)}
                      onChange={(ev) => setForm({ ...form, engines: ev.target.checked ? [...form.engines, e.id] : form.engines.filter((x) => x !== e.id) })}
                    />
                    {e.name}
                  </label>
                ))}
              </div>
              <small>Each answer costs about 1–4 US cents on DataForSEO, so 10 questions on 2 assistants is roughly $1–3 a month.</small>
            </fieldset>
            <div className="row-form plain">
              <label className="field grow">
                <span>Brand name to look for</span>
                <input value={form.brand} onChange={(e) => setForm({ ...form, brand: e.target.value })} maxLength={60} />
              </label>
              <label className="field">
                <span>Search from country</span>
                <input value={form.country} onChange={(e) => setForm({ ...form, country: e.target.value.toUpperCase() })} maxLength={2} placeholder="NG" className="w-short" />
              </label>
            </div>
            <div>
              <button className="btn" disabled={busy || form.engines.length === 0}>Save settings</button>
            </div>
          </form>
        </section>
      )}

      <LlmsTxtCard ws={ws} site={site} />
    </div>
  );
}

function LlmsTxtCard({ ws, site }: { ws: Workspace; site: SiteResponse }) {
  const [data, setData] = useState<LlmsTxtResponse | null>(null);
  const [intro, setIntro] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const manage = can(ws.role, "sites.manage");
  const load = useCallback(async () => {
    const d = await api.llmsTxt(ws.id, site.id);
    setData(d);
    setIntro(d.intro);
  }, [ws.id, site.id]);
  useEffect(() => {
    void load().catch(() => undefined);
  }, [load]);
  if (!data) return null;
  return (
    <section className="card">
      <h2>llms.txt</h2>
      <p className="fine">
        A plain-text guide to your site for AI assistants, from <a href="https://llmstxt.org" target="_blank" rel="noreferrer">llmstxt.org</a>. Put it at {host(site.url)}/llms.txt. It lists {data.articles} published article{data.articles === 1 ? "" : "s"}
        {data.missingUrls > 0 ? ` (${data.missingUrls} more are published but FameSurge doesn't know their address yet)` : ""}, and updates as you publish. Sites on the Content API can serve it from <code>GET /v1/llms.txt</code>.
      </p>
      {manage && (
        <form
          className="stack"
          onSubmit={async (e) => {
            e.preventDefault();
            setMsg(null);
            try {
              await api.saveLlmsIntro(ws.id, site.id, intro);
              await load();
              setMsg("Saved.");
            } catch (err) {
              setMsg(errText(err, "Couldn't save."));
            }
          }}
        >
          <label className="field">
            <span>Introduction (optional)</span>
            <textarea rows={3} value={intro} onChange={(e) => setIntro(e.target.value)} maxLength={2000} placeholder="Who writes the site, what it covers, and what readers should know." />
          </label>
          <div className="row-gap">
            <button className="btn quiet small" disabled={intro === data.intro}>Save introduction</button>
            {msg && <span className="small muted" role="status">{msg}</span>}
          </div>
        </form>
      )}
      <pre className="llms">{data.text}</pre>
      <div className="row-gap">
        <button className="btn small" onClick={() => void navigator.clipboard.writeText(data.text).then(() => setMsg("Copied."))}>Copy</button>
        <a className="btn quiet small" download="llms.txt" href={`data:text/plain;charset=utf-8,${encodeURIComponent(data.text)}`}>Download llms.txt</a>
      </div>
    </section>
  );
}
