import { useCallback, useEffect, useState } from "react";
import { can, type LinkExchangeResponse, type LinkMatch, type LinkPlacement, type LinkRel, type MeResponse, type PostSummary, type SiteResponse } from "@famesurge/shared";
import { api } from "./api";

type Workspace = MeResponse["workspaces"][number];
const errText = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);
const shortDate = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" });
const host = (u: string) => u.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");

const STATUS: Record<LinkPlacement["status"], string> = {
  requested: "Waiting for an answer",
  placed: "Placed, checking the page",
  live: "Live",
  missing: "Missing from the page",
  declined: "Declined",
  cancelled: "Cancelled",
  removed: "Removed",
};
const REL_LABEL: Record<LinkRel, string> = { sponsored: "Sponsored (recommended)", nofollow: "Nofollow", follow: "Followed" };

function Sentence({ l }: { l: Pick<LinkPlacement, "sentence" | "anchor"> }) {
  const i = l.sentence.toLowerCase().indexOf(l.anchor.toLowerCase());
  if (i < 0) return <>{l.sentence}</>;
  return (
    <>
      {l.sentence.slice(0, i)}
      <mark className="anchor">{l.sentence.slice(i, i + l.anchor.length)}</mark>
      {l.sentence.slice(i + l.anchor.length)}
    </>
  );
}

export function LinksView({ ws, site }: { ws: Workspace; site: SiteResponse }) {
  const [data, setData] = useState<LinkExchangeResponse | null>(null);
  const [posts, setPosts] = useState<PostSummary[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<{ enabled: boolean; topics: string; rel: LinkRel; givePerMonth: number; risk: boolean } | null>(null);
  const [target, setTarget] = useState("");
  const [matches, setMatches] = useState<LinkMatch[] | null>(null);
  const [anchor, setAnchor] = useState<Record<string, string>>({});
  const [edits, setEdits] = useState<Record<string, string>>({});
  const manage = can(ws.role, "sites.manage");
  const write = can(ws.role, "posts.write");
  const publish = can(ws.role, "posts.publish");

  const refresh = useCallback(async () => {
    try {
      const d = await api.links(ws.id, site.id);
      setData(d);
      setForm((f) => f ?? { enabled: d.settings.enabled, topics: d.settings.topics.join(", "), rel: d.settings.rel, givePerMonth: d.settings.givePerMonth, risk: d.settings.followAccepted });
    } catch (e) {
      setError(errText(e, "Couldn't load Link Exchange."));
    }
  }, [ws.id, site.id]);
  useEffect(() => {
    void refresh();
    void api.posts(ws.id, site.id).then((p) => setPosts(p.filter((x) => x.status === "published")), () => undefined);
  }, [refresh, ws.id, site.id]);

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
  const on = data.settings.enabled;
  const capLeft = data.monthlyCap - data.requestedThisMonth;

  return (
    <div className="links">
      {error && <p className="notice" role="alert">{error}</p>}
      {notice && <p className="notice ok" role="status">{notice}</p>}

      <section className="card links-intro">
        <h2>Link Exchange</h2>
        <p className="fine">
          Members with related topics add one useful sentence linking to each other's articles. Links are tagged <code>rel="sponsored"</code> unless you choose otherwise, there are no swaps or loops, and sites with the same owner never trade. Each link you place lets you ask for one.
        </p>
        {on && (
          <dl className="aiv-stats">
            <div>
              <dt>Links you can ask for</dt>
              <dd>{Math.max(0, data.balance)}</dd>
            </div>
            <div>
              <dt>Given · received</dt>
              <dd>{data.given}<small> · {data.received}</small></dd>
            </div>
            <div>
              <dt>Requests this month</dt>
              <dd>{data.requestedThisMonth}<small> of {data.monthlyCap} on your plan</small></dd>
            </div>
          </dl>
        )}
      </section>

      {on && data.incoming.length > 0 && (
        <section className="card">
          <h2>Requests for {site.name} <span className="count">{data.incoming.length}</span></h2>
          <p className="fine">Accepting adds the sentence to your article and updates it everywhere it's published.</p>
          {data.incoming.map((l) => (
            <article key={l.id} className="link-req">
              <p className="small muted">
                {l.to.siteName} ({host(l.to.siteUrl)}) asks for a link from <a href={l.from.postUrl ?? "#"} target="_blank" rel="noreferrer">{l.from.postTitle}</a> to <a href={l.to.url} target="_blank" rel="noreferrer noopener">{host(l.to.url)}</a>
              </p>
              {publish ? (
                <label className="field">
                  <span>Sentence to add (keep “{l.anchor}” in it)</span>
                  <textarea rows={2} value={edits[l.id] ?? l.sentence} onChange={(e) => setEdits({ ...edits, [l.id]: e.target.value })} />
                </label>
              ) : (
                <blockquote>
                  <Sentence l={l} />
                </blockquote>
              )}
              {publish && (
                <div className="row-gap">
                  <button className="btn small" disabled={busy} onClick={() => void act(() => api.linkAction(ws.id, site.id, l.id, "accept", edits[l.id] && edits[l.id] !== l.sentence ? { sentence: edits[l.id] } : {}), "Link placed. The article was updated.")}>
                    Accept and add to article
                  </button>
                  <button className="btn quiet small" disabled={busy} onClick={() => void act(() => api.linkAction(ws.id, site.id, l.id, "decline"), "Declined.")}>Decline</button>
                </div>
              )}
            </article>
          ))}
        </section>
      )}

      {on && write && (
        <section className="card">
          <h2>Ask for a link</h2>
          {data.balance < 1 ? (
            <p className="muted">Accept a request from another member first: each link you give lets you ask for one.</p>
          ) : capLeft <= 0 ? (
            <p className="muted">You've used this month's {data.monthlyCap} requests.</p>
          ) : posts.length === 0 ? (
            <p className="muted">Publish an article first. Links point to your published articles.</p>
          ) : (
            <>
              <label className="field">
                <span>Your article to link to</span>
                <select
                  value={target}
                  onChange={async (e) => {
                    setTarget(e.target.value);
                    setMatches(null);
                    if (!e.target.value) return;
                    try {
                      setMatches(await api.linkMatches(ws.id, site.id, e.target.value));
                    } catch (err) {
                      setError(errText(err, "Couldn't find matches."));
                    }
                  }}
                >
                  <option value="">Choose an article…</option>
                  {posts.map((p) => <option key={p.id} value={p.id}>{p.title || p.keyword}</option>)}
                </select>
              </label>
              {target && !matches && <p className="muted">Finding related articles…</p>}
              {matches?.length === 0 && <p className="muted">No member has a related article right now. New members join every week; try another article or add topics.</p>}
              {matches && matches.length > 0 && (
                <ul className="match-list">
                  {matches.map((m) => (
                    <li key={m.postId}>
                      <div>
                        <a href={m.postUrl} target="_blank" rel="noreferrer noopener"><strong>{m.postTitle}</strong></a>
                        <small>{m.siteName} · {host(m.siteUrl)} · {m.topics.join(", ")} · links tagged {m.rel === "follow" ? "followed" : m.rel}</small>
                      </div>
                      <form
                        className="row-gap"
                        onSubmit={(e) => {
                          e.preventDefault();
                          void act(async () => {
                            await api.requestLink(ws.id, site.id, { targetPostId: target, fromPostId: m.postId, anchor: anchor[m.postId] ?? "" });
                            setMatches((xs) => xs?.filter((x) => x.siteId !== m.siteId) ?? null);
                          }, `Asked ${m.siteName}. You'll get an email when they answer.`);
                        }}
                      >
                        <label className="field compact">
                          <span className="sr">Link text</span>
                          <input value={anchor[m.postId] ?? ""} onChange={(e) => setAnchor({ ...anchor, [m.postId]: e.target.value })} placeholder="Link text, e.g. repotting a snake plant" minLength={2} maxLength={60} required />
                        </label>
                        <button className="btn small" disabled={busy}>{busy ? "Writing…" : "Ask for a link"}</button>
                      </form>
                    </li>
                  ))}
                </ul>
              )}
              <p className="fine">Asking uses one AI generation to write a sentence that fits their article. They can edit it before accepting.</p>
            </>
          )}
        </section>
      )}

      {on && (data.outgoing.length > 0 || data.giving.length > 0) && (
        <section className="card">
          <h2>Links</h2>
          <div className="table-wrap">
            <table className="table perf">
              <thead>
                <tr>
                  <th scope="col">Link</th>
                  <th scope="col">Direction</th>
                  <th scope="col">Status</th>
                  <th scope="col"><span className="sr">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {[...data.outgoing.map((l) => ({ l, dir: "to you" as const })), ...data.giving.map((l) => ({ l, dir: "from you" as const }))]
                  .sort((a, b) => b.l.createdAt.localeCompare(a.l.createdAt))
                  .map(({ l, dir }) => (
                    <tr key={l.id}>
                      <td className="key">
                        <strong>“{l.anchor}”</strong>
                        <small>
                          {l.from.postUrl ? <a href={l.from.postUrl} target="_blank" rel="noreferrer">{l.from.postTitle}</a> : l.from.postTitle} → {host(l.to.url)}
                        </small>
                      </td>
                      <td>{dir === "to you" ? `From ${l.from.siteName}` : `To ${l.to.siteName}`}</td>
                      <td>
                        <span className={`pill ${l.status}`}>{STATUS[l.status]}</span>
                        {l.checkError && l.status === "missing" && <small>{l.checkError}</small>}
                        {l.lastCheckedAt && <small>Checked {shortDate.format(new Date(l.lastCheckedAt))}</small>}
                      </td>
                      <td className="right">
                        {dir === "to you" && l.status === "requested" && write && <button className="link small" onClick={() => void act(() => api.linkAction(ws.id, site.id, l.id, "cancel"), "Request cancelled.")}>Cancel</button>}
                        {["placed", "live", "missing"].includes(l.status) && write && <button className="link small" onClick={() => void act(() => api.linkAction(ws.id, site.id, l.id, "check"), "Checked the page.")}>Check now</button>}
                        {dir === "from you" && ["placed", "live", "missing"].includes(l.status) && publish && (
                          <button className="link small danger" onClick={() => confirm(`Take this link out of “${l.from.postTitle}”? Your balance goes down by one.`) && void act(() => api.linkAction(ws.id, site.id, l.id, "remove"), "Removed from the article.")}>Remove</button>
                        )}
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {manage ? (
        <section className="card">
          <h2>{on ? "Settings" : `Join with ${site.name}`}</h2>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              const topics = form.topics.split(",").map((t) => t.trim().toLowerCase()).filter((t) => t.length >= 2);
              void act(
                () => api.linkSettings(ws.id, site.id, { enabled: on ? form.enabled : true, topics, rel: form.rel, givePerMonth: form.givePerMonth, ...(form.rel === "follow" && { acceptFollowRisk: form.risk }) }),
                on ? "Saved." : `${site.name} joined Link Exchange.`,
              );
              if (!on) setForm({ ...form, enabled: true });
            }}
          >
            <label className="field">
              <span>Topics, separated by commas</span>
              <input value={form.topics} onChange={(e) => setForm({ ...form, topics: e.target.value })} placeholder="indoor plants, gardening, houseplant care" />
              <small>Only members who share a topic see each other.</small>
            </label>
            <fieldset className="field">
              <legend>How links from your articles are tagged</legend>
              {(["sponsored", "nofollow", "follow"] as const).map((r) => (
                <label key={r} className="check">
                  <input type="radio" name="rel" checked={form.rel === r} onChange={() => setForm({ ...form, rel: r })} />
                  {REL_LABEL[r]}
                </label>
              ))}
              {form.rel === "follow" && (
                <div className="notice warn">
                  <p>
                    Followed links pass ranking credit. Google's spam policies treat links exchanged for links as a link scheme, and a penalty can hit every site involved. FameSurge recommends tagged links.
                  </p>
                  <label className="check">
                    <input type="checkbox" checked={form.risk} onChange={(e) => setForm({ ...form, risk: e.target.checked })} />I understand the risk and want followed links
                  </label>
                </div>
              )}
            </fieldset>
            <label className="field">
              <span>Most links {site.name} places for others each month</span>
              <input type="number" min={0} max={20} value={form.givePerMonth} onChange={(e) => setForm({ ...form, givePerMonth: Number(e.target.value) })} className="w-short" />
            </label>
            {on && (
              <label className="check">
                <input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
                Take part in Link Exchange (turning this off keeps links already placed)
              </label>
            )}
            <div>
              <button className="btn" disabled={busy || (form.rel === "follow" && !form.risk)}>{on ? "Save settings" : "Join Link Exchange"}</button>
            </div>
          </form>
        </section>
      ) : (
        !on && <p className="muted">An owner or editor can add {site.name} to Link Exchange.</p>
      )}
    </div>
  );
}
