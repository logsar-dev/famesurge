import { useEffect, useMemo, useState } from "react";
import { can, type AutopilotResponse, type AutopilotSettings, type MeResponse, type SiteResponse } from "@famesurge/shared";
import { api } from "./api";
import { navigate } from "./router";

type Workspace = MeResponse["workspaces"][number];
const errText = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const ORDER = [1, 2, 3, 4, 5, 6, 0];

function zones(): string[] {
  try {
    return (Intl as unknown as { supportedValuesOf(k: string): string[] }).supportedValuesOf("timeZone");
  } catch {
    return ["UTC", "Africa/Lagos", "Europe/London", "America/New_York"];
  }
}

export function AutopilotView({ ws, site }: { ws: Workspace; site: SiteResponse }) {
  const [data, setData] = useState<AutopilotResponse | null>(null);
  const [form, setForm] = useState<AutopilotSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [topics, setTopics] = useState("");
  const manage = can(ws.role, "sites.manage");
  const write = can(ws.role, "posts.write");
  const publish = can(ws.role, "posts.publish");
  const tzList = useMemo(zones, []);

  const load = (r: AutopilotResponse) => {
    setData(r);
    setForm((f) =>
      f ?? (r.settings.enabled ? r.settings : { ...r.settings, timezone: r.settings.timezone === "UTC" ? Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC" : r.settings.timezone }),
    );
  };
  useEffect(() => {
    api.autopilot(ws.id, site.id).then(load, (e) => setError(errText(e, "Couldn't load Autopilot.")));
  }, [ws.id, site.id]);

  const act = async (fn: () => Promise<AutopilotResponse>, ok?: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const r = await fn();
      setData(r);
      if (ok) setNotice(ok);
      return r;
    } catch (e) {
      setError(errText(e, "That didn't work."));
    } finally {
      setBusy(false);
    }
  };

  if (!data || !form) return error ? <p className="notice" role="alert">{error}</p> : <p className="muted">Loading…</p>;
  const fmt = (iso: string) =>
    new Date(iso).toLocaleString("en-GB", { timeZone: form.timezone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const set = <K extends keyof AutopilotSettings>(k: K, v: AutopilotSettings[K]) => setForm({ ...form, [k]: v });
  const perWeek = form.days.length;

  return (
    <div className="autopilot">
      <p className="muted">
        Autopilot writes articles for this site on a weekly schedule, from your topic list or, when that's empty, from the site's Opportunities. Each article uses 2 of the workspace's daily AI generations{form.images ? ", plus one image" : ""}.
      </p>
      {error && <p className="notice" role="alert">{error}</p>}
      {notice && <p className="notice ok" role="status">{notice}</p>}
      {data.lastError && data.settings.enabled && <p className="notice warn" role="status">{data.lastError}</p>}

      <section className="card">
        <div className="row-between">
          <h2>Schedule</h2>
          <span className={`chip ${data.settings.enabled ? "good" : ""}`}>{data.settings.enabled ? "On" : "Off"}</span>
        </div>
        {data.settings.enabled && data.nextSlotAt && (
          <p className="fine">
            Next article: <strong>{fmt(data.nextSlotAt)}</strong>
            {data.nextWriteAt && <> · written {new Date(data.nextWriteAt) <= new Date() ? "shortly" : fmt(data.nextWriteAt)}</>}
          </p>
        )}
        <form
          className="stack ap-form"
          onSubmit={async (e) => {
            e.preventDefault();
            const r = await act(() => api.saveAutopilot(ws.id, site.id, form), form.enabled ? "Saved. Autopilot is on." : "Saved. Autopilot is off.");
            if (r) setForm(r.settings);
          }}
        >
          <label className="check">
            <input type="checkbox" checked={form.enabled} disabled={!manage} onChange={(e) => set("enabled", e.target.checked)} />
            <span>Turn Autopilot on for {site.name}</span>
          </label>

          <fieldset className="field" disabled={!manage}>
            <legend>When an article is ready</legend>
            <label className="check">
              <input type="radio" name="mode" checked={form.mode === "review"} onChange={() => set("mode", "review")} />
              <span>
                Wait for review
                <small>Written two days ahead. Owners and editors get an email; it's published only after someone approves it.</small>
              </span>
            </label>
            <label className="check">
              <input type="radio" name="mode" checked={form.mode === "auto"} onChange={() => set("mode", "auto")} />
              <span>
                Publish on schedule
                <small>Written six hours ahead and scheduled straight away. You can still edit or cancel it before it goes live.</small>
              </span>
            </label>
          </fieldset>

          <fieldset className="field" disabled={!manage}>
            <legend>Days ({perWeek} a week)</legend>
            <div className="day-picks">
              {ORDER.map((d) => (
                <label key={d} className={`day ${form.days.includes(d) ? "on" : ""}`}>
                  <input
                    type="checkbox"
                    checked={form.days.includes(d)}
                    onChange={(e) => set("days", e.target.checked ? [...form.days, d] : form.days.filter((x) => x !== d))}
                  />
                  {DAYS[d]}
                </label>
              ))}
            </div>
          </fieldset>

          <div className="grid3">
            <label className="field">
              <span>Time</span>
              <input type="time" value={form.time} disabled={!manage} onChange={(e) => set("time", e.target.value)} required />
            </label>
            <label className="field">
              <span>Time zone</span>
              <select value={form.timezone} disabled={!manage} onChange={(e) => set("timezone", e.target.value)}>
                {(tzList.includes(form.timezone) ? tzList : [form.timezone, ...tzList]).map((z) => (
                  <option key={z} value={z}>{z.replace(/_/g, " ")}</option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>Length</span>
              <select value={form.wordCount} disabled={!manage} onChange={(e) => set("wordCount", Number(e.target.value))}>
                {[800, 1200, 1600, 2000, 2500].map((n) => (
                  <option key={n} value={n}>About {n} words</option>
                ))}
              </select>
            </label>
          </div>

          <label className="check">
            <input type="checkbox" checked={form.images} disabled={!manage} onChange={(e) => set("images", e.target.checked)} />
            <span>Create a featured image for each article</span>
          </label>
          <label className="check">
            <input type="checkbox" checked={form.autoTopics} disabled={!manage} onChange={(e) => set("autoTopics", e.target.checked)} />
            <span>
              When the topic list is empty, pick from Opportunities
              <small>Missing content first, then searches almost on page one. Searches the site already has an article for are skipped.</small>
            </span>
          </label>

          {manage && (
            <div className="actions">
              <button className="btn" disabled={busy || form.days.length === 0}>{busy ? "Saving…" : "Save schedule"}</button>
              {data.settings.enabled && (
                <button type="button" className="btn quiet" disabled={busy} onClick={() => void act(() => api.runAutopilot(ws.id, site.id), "Writing the next article now. It takes a few minutes; you'll get an email when it's ready.")}>
                  Write the next one now
                </button>
              )}
            </div>
          )}
        </form>
      </section>

      <section className="card">
        <h2>Topics <span className="count">{data.queue.length}</span></h2>
        <p className="fine">Written in this order, one per slot. Enter the search each article should rank for.</p>
        {write && (
          <form
            className="row-form"
            onSubmit={async (e) => {
              e.preventDefault();
              const list = topics.split("\n").map((t) => t.trim()).filter((t) => t.length >= 2).slice(0, 50);
              if (!list.length) return;
              const r = await act(() => api.addTopics(ws.id, site.id, list.map((keyword) => ({ keyword: keyword.slice(0, 120) }))), `Added ${list.length} topic${list.length > 1 ? "s" : ""}.`);
              if (r) setTopics("");
            }}
          >
            <label className="field grow">
              <span>Add topics, one per line</span>
              <textarea rows={3} value={topics} onChange={(e) => setTopics(e.target.value)} placeholder={"how to repot a snake plant\nbest soil for succulents"} />
            </label>
            <button className="btn" disabled={busy || !topics.trim()}>Add</button>
          </form>
        )}
        {data.queue.length === 0 ? (
          <p className="muted">{form.autoTopics ? "Empty: Autopilot picks from Opportunities." : "Empty. Add a few topics, or let Autopilot pick from Opportunities."}</p>
        ) : (
          <ol className="topic-list">
            {data.queue.map((t, i) => (
              <li key={t.id}>
                <span>
                  <strong>{t.keyword}</strong>
                  {t.status === "writing" && <span className="chip sched">Writing…</span>}
                  {t.source === "opportunity" && <small>From Opportunities</small>}
                </span>
                {write && t.status === "queued" && (
                  <span className="topic-actions">
                    <button className="link small" disabled={i === 0 || busy} aria-label={`Move ${t.keyword} up`} onClick={() => {
                      const ids = data.queue.map((q) => q.id);
                      [ids[i - 1], ids[i]] = [ids[i]!, ids[i - 1]!];
                      void act(() => api.orderTopics(ws.id, site.id, ids));
                    }}>↑</button>
                    <button className="link small" disabled={i === data.queue.length - 1 || busy} aria-label={`Move ${t.keyword} down`} onClick={() => {
                      const ids = data.queue.map((q) => q.id);
                      [ids[i + 1], ids[i]] = [ids[i]!, ids[i + 1]!];
                      void act(() => api.orderTopics(ws.id, site.id, ids));
                    }}>↓</button>
                    <button className="link small danger" disabled={busy} onClick={() => void act(() => api.deleteTopic(ws.id, site.id, t.id))}>Remove</button>
                  </span>
                )}
              </li>
            ))}
          </ol>
        )}
      </section>

      <section className="card">
        <h2>Written</h2>
        {data.history.length === 0 ? (
          <p className="muted">Nothing yet. Articles Autopilot writes show here.</p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr><th scope="col">Topic</th><th scope="col">For</th><th scope="col">Result</th><th scope="col"><span className="sr">Actions</span></th></tr>
              </thead>
              <tbody>
                {data.history.map((t) => (
                  <tr key={t.id}>
                    <td className="key"><strong>{t.keyword}</strong></td>
                    <td>{t.slotAt ? fmt(t.slotAt) : "—"}</td>
                    <td>{t.status === "written" ? <span className="chip good">Written</span> : <><span className="chip warn">Failed</span><small>{t.error}</small></>}</td>
                    <td className="right nowrap">
                      {t.postId && <button className="link small" onClick={() => navigate(`/sites/${site.id}/posts/${t.postId}`)}>Open</button>}{" "}
                      {t.postId && publish && data.settings.mode === "review" && (
                        <button className="link small" disabled={busy} onClick={() => void act(() => api.approveTopic(ws.id, site.id, t.id), "Approved and scheduled.")}>Approve</button>
                      )}
                      {t.status === "failed" && write && <button className="link small" disabled={busy} onClick={() => void act(() => api.retryTopic(ws.id, site.id, t.id), "Back in the queue, at the top.")}>Try again</button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
