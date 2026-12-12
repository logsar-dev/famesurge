import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { marked } from "marked";
import {
  can,
  seoChecks,
  contentScore,
  type ContentScore,
  slugify,
  wordCount,
  type AiUsageResponse,
  type Brief,
  type IdeaResponse,
  type MeResponse,
  type PostResponse,
  type PostStatus,
  type PostSummary,
  type SiteResponse,
  type UpdatePostInput,
  type VersionSummary,
} from "@famesurge/shared";
import { api, streamGeneration } from "./api";
import { ArticleEditor, ReadOnlyArticle, type ImageRequest } from "./editor";
import { FeaturedImage, ImageDialog } from "./images";
import { navigate } from "./router";

type Workspace = MeResponse["workspaces"][number];

const errText = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);
const when = new Intl.DateTimeFormat("en", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
const STATUS_LABEL: Record<PostStatus, string> = { draft: "Draft", ready: "Ready to publish", scheduled: "Scheduled", published: "Published" };
const go = (to: string) => (e: React.MouseEvent) => {
  e.preventDefault();
  navigate(to);
};

function UsageNote({ usage }: { usage: AiUsageResponse | null }) {
  if (!usage) return null;
  const left = Math.max(0, usage.limit - usage.used);
  return <span className={left === 0 ? "usage out" : "usage"}>{left} of {usage.limit} AI generations left today</span>;
}

function ScoreCard({ score }: { score: ContentScore }) {
  const tone = score.score >= 70 ? "pass" : score.score >= 50 ? "warn" : "fail";
  return (
    <section className="card score-card" aria-label="Content score">
      <div className="score-head">
        <div className={`score-ring ${tone}`} style={{ ["--p" as string]: score.score }} role="img" aria-label={`Content score ${score.score} out of 100`}>
          <span>{score.score}</span>
        </div>
        <div>
          <h2>Content score</h2>
          <p className="fine">{score.grade}. Search basics, readability, how easily AI assistants can quote it, and images.</p>
        </div>
      </div>
      {score.groups.map((g) => {
        const weak = g.checks.filter((c) => c.status !== "pass").length;
        return (
          <details key={g.id} className="score-group" open={g.points < g.max * 0.75}>
            <summary>
              <span className="g-label">{g.label}</span>
              <span className="g-meter" aria-hidden="true"><span style={{ width: `${(g.points / g.max) * 100}%` }} /></span>
              <span className="g-points">{g.points}/{g.max}</span>
              {weak > 0 && <span className="sr"> {weak} to fix</span>}
            </summary>
            <ul className="checks">
              {g.checks.map((c) => (
                <li key={c.id} className={c.status}>
                  <span className="mark" aria-hidden="true">{c.status === "pass" ? "✓" : c.status === "warn" ? "!" : "✕"}</span>
                  <span>
                    <strong>{c.label}</strong>
                    <span className="sr">{c.status === "pass" ? " (passed)" : c.status === "warn" ? " (warning)" : " (problem)"}</span>
                    <small>{c.detail}</small>
                  </span>
                </li>
              ))}
            </ul>
          </details>
        );
      })}
    </section>
  );
}

const whenLong = new Intl.DateTimeFormat("en", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** Tomorrow at 9:00 local time, as a datetime-local value. */
function defaultSlot(): string {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  d.setHours(9, 0, 0, 0);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function ScheduleForm({ busy, onCancel, onSchedule }: { busy: boolean; onCancel: () => void; onSchedule: (local: string) => void }) {
  const [value, setValue] = useState(defaultSlot);
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return (
    <form className="schedule-form card" onSubmit={(e) => { e.preventDefault(); onSchedule(value); }}>
      <label className="field">
        <span>Publish on</span>
        <input type="datetime-local" value={value} onChange={(e) => setValue(e.target.value)} required />
      </label>
      <p className="fine">Your time zone ({tz}). FameSurge publishes within 5 minutes of this time and sends it to every destination.</p>
      <div className="actions">
        <button className="btn small" disabled={busy}>{busy ? "Scheduling…" : "Schedule"}</button>
        <button type="button" className="link small" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------- posts list

export function PostsView({ ws, site }: { ws: Workspace; site: SiteResponse }) {
  const [posts, setPosts] = useState<PostSummary[] | null>(null);
  const [ideas, setIdeas] = useState<IdeaResponse[] | null>(null);
  const [usage, setUsage] = useState<AiUsageResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [keyword, setKeyword] = useState<string | null>(null);
  const write = can(ws.role, "posts.write");

  useEffect(() => {
    api.posts(ws.id, site.id).then(setPosts, (e) => setError(errText(e, "Couldn't load articles.")));
    api.ideas(ws.id, site.id).then(setIdeas, () => setIdeas([]));
    api.aiUsage(ws.id).then(setUsage, () => undefined);
  }, [ws.id, site.id]);

  return (
    <>
      {error && <p className="notice" role="alert">{error}</p>}
      <div className="posts-grid">
        <div>
          <div className="row-between">
            <h2>Articles</h2>
            {write && keyword === null && <button className="btn" onClick={() => setKeyword("")}>New article</button>}
          </div>
          {keyword !== null && (
            <BriefForm
              initialKeyword={keyword}
              usage={usage}
              onCancel={() => setKeyword(null)}
              onCreate={async (brief, title) => {
                const p = await api.createPost(ws.id, site.id, brief, title);
                navigate(`/sites/${site.id}/posts/${p.id}`);
              }}
            />
          )}
          {!posts ? (
            <p className="muted">Loading…</p>
          ) : posts.length === 0 ? (
            keyword === null && (
              <div className="empty">
                <h2>No articles yet</h2>
                <p className="muted">Start from a search you want to rank for. FameSurge plans an outline in this site's voice, writes a draft, and checks the basics before you publish.</p>
                {write && <button className="btn" onClick={() => setKeyword("")}>Write the first article</button>}
              </div>
            )
          ) : (
            <div className="table-wrap">
              <table className="table perf">
                <thead>
                  <tr><th scope="col">Article</th><th scope="col">Status</th><th scope="col" className="num">Words</th><th scope="col">Updated</th></tr>
                </thead>
                <tbody>
                  {posts.map((p) => (
                    <tr key={p.id} className="clickable" onClick={() => navigate(`/sites/${site.id}/posts/${p.id}`)}>
                      <td className="key">
                        <a href={`/sites/${site.id}/posts/${p.id}`} onClick={(e) => { e.stopPropagation(); go(`/sites/${site.id}/posts/${p.id}`)(e); }}>
                          <strong>{p.title || "Untitled"}</strong>
                        </a>
                        <small>{p.keyword}</small>
                      </td>
                      <td>
                        <span className={`chip ${p.status === "ready" ? "good" : p.status === "scheduled" ? "sched" : ""}`}>{STATUS_LABEL[p.status]}</span>
                        {p.scheduledAt && <small>{whenLong.format(new Date(p.scheduledAt))}</small>}
                      </td>
                      <td className="num">{p.words.toLocaleString("en")}</td>
                      <td>{when.format(new Date(p.updatedAt))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <aside className="ideas card">
          <h2>Ideas from Search Console</h2>
          <p className="fine">Searches where this site already appears, but below the top results. A focused article can move these up.</p>
          {!site.gscProperty ? (
            <p className="muted">Connect Search Console in Settings to get ideas.</p>
          ) : ideas === null ? (
            <p className="muted">Loading…</p>
          ) : ideas.length === 0 ? (
            <p className="muted">No ideas yet. They appear once the site has a few weeks of searches.</p>
          ) : (
            <ul className="idea-list">
              {ideas.slice(0, 12).map((i) => (
                <li key={i.query}>
                  <div>
                    <strong>{i.query}</strong>
                    <small>Position {i.position.toFixed(1)} · {i.impressions.toLocaleString("en")} impressions in 28 days</small>
                  </div>
                  {write && (
                    <button className="link small" onClick={() => { setKeyword(i.query); window.scrollTo({ top: 0, behavior: "smooth" }); }}>
                      Write about this
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </aside>
      </div>
    </>
  );
}

function BriefForm({ initialKeyword, usage, onCreate, onCancel }: { initialKeyword: string; usage: AiUsageResponse | null; onCreate: (b: Brief, title: string) => Promise<void>; onCancel: () => void }) {
  const [keyword, setKeyword] = useState(initialKeyword);
  const [title, setTitle] = useState("");
  const [audience, setAudience] = useState("");
  const [angle, setAngle] = useState("");
  const [words, setWords] = useState(1200);
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setKeyword(initialKeyword), [initialKeyword]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onCreate({ keyword, audience: audience || undefined, angle: angle || undefined, notes: notes || undefined, wordCount: words }, title);
    } catch (err) {
      setError(errText(err, "Couldn't create the article."));
      setBusy(false);
    }
  };

  return (
    <form className="card stack brief" onSubmit={submit}>
      <div className="row-between">
        <h2>New article</h2>
        <UsageNote usage={usage} />
      </div>
      <label className="field">
        <span>Search to rank for</span>
        <input value={keyword} onChange={(e) => setKeyword(e.target.value)} placeholder="how to repot a snake plant" required minLength={2} maxLength={120} autoFocus />
        <small>The phrase people type into Google. The article is planned around answering it.</small>
      </label>
      <div className="grid2">
        <label className="field">
          <span>Working title <em>(optional)</em></span>
          <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} placeholder="Leave empty to let AI suggest one" />
        </label>
        <label className="field">
          <span>Length</span>
          <select value={words} onChange={(e) => setWords(Number(e.target.value))}>
            <option value={600}>Short, about 600 words</option>
            <option value={1200}>Standard, about 1,200 words</option>
            <option value={1800}>Long, about 1,800 words</option>
            <option value={2500}>In-depth, about 2,500 words</option>
          </select>
        </label>
      </div>
      <div className="grid2">
        <label className="field">
          <span>Who it's for <em>(optional)</em></span>
          <input value={audience} onChange={(e) => setAudience(e.target.value)} maxLength={200} placeholder="Uses the site's audience if empty" />
        </label>
        <label className="field">
          <span>Angle <em>(optional)</em></span>
          <input value={angle} onChange={(e) => setAngle(e.target.value)} maxLength={300} placeholder="For small apartments with little light" />
        </label>
      </div>
      <label className="field">
        <span>Notes for the writer <em>(optional)</em></span>
        <textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={3} maxLength={3000} placeholder="Points to cover, products to mention, things to avoid" />
      </label>
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="actions">
        <button className="btn" disabled={busy || keyword.trim().length < 2}>{busy ? "Creating…" : "Create article"}</button>
        <button type="button" className="btn quiet" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------- writer

type SaveState = "saved" | "saving" | "unsaved" | "error";

export function Writer({ ws, site, postId }: { ws: Workspace; site: SiteResponse; postId: string }) {
  const [post, setPost] = useState<PostResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [save, setSave] = useState<SaveState>("saved");
  const [usage, setUsage] = useState<AiUsageResponse | null>(null);
  const [versions, setVersions] = useState<VersionSummary[]>([]);
  const [streaming, setStreaming] = useState<null | "outline" | "draft">(null);
  const [live, setLive] = useState("");
  const [aiError, setAiError] = useState<string | null>(null);
  const [showOutline, setShowOutline] = useState(false);
  const [preview, setPreview] = useState<{ title: string; content: string; when: string } | null>(null);
  const [imageReq, setImageReq] = useState<ImageRequest | null>(null);
  const pending = useRef<UpdatePostInput>({});
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const write = can(ws.role, "posts.write");
  const publisher = can(ws.role, "posts.publish");
  const [publishing, setPublishing] = useState(false);
  const [published, setPublished] = useState<string | null>(null);
  const [scheduling, setScheduling] = useState(false);
  const base = `/workspaces/${ws.id}/sites/${site.id}/posts/${postId}`;

  const refreshSide = useCallback(() => {
    api.versions(ws.id, site.id, postId).then(setVersions, () => undefined);
    api.aiUsage(ws.id).then(setUsage, () => undefined);
  }, [ws.id, site.id, postId]);

  useEffect(() => {
    api.post(ws.id, site.id, postId).then(
      (p) => {
        setPost(p);
        setShowOutline(!p.content);
      },
      (e) => setError(errText(e, "Couldn't load the article.")),
    );
    refreshSide();
  }, [ws.id, site.id, postId, refreshSide]);

  const flush = useCallback(async () => {
    clearTimeout(timer.current);
    const body = pending.current;
    if (Object.keys(body).length === 0) return;
    pending.current = {};
    setSave("saving");
    try {
      await api.updatePost(ws.id, site.id, postId, body);
      setSave(Object.keys(pending.current).length ? "unsaved" : "saved");
    } catch (e) {
      pending.current = { ...body, ...pending.current };
      setSave("error");
      setError(errText(e, "Couldn't save."));
    }
  }, [ws.id, site.id, postId]);

  // Save on leave, and warn if something hasn't reached the server.
  useEffect(() => {
    const beforeUnload = (e: BeforeUnloadEvent) => {
      if (Object.keys(pending.current).length) e.preventDefault();
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => {
      window.removeEventListener("beforeunload", beforeUnload);
      void flush();
    };
  }, [flush]);

  const edit = (patch: UpdatePostInput) => {
    setPost((p) => (p ? { ...p, ...patch } as PostResponse : p));
    pending.current = { ...pending.current, ...patch };
    setSave("unsaved");
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void flush(), 1200);
  };

  const generate = async (kind: "outline" | "draft") => {
    if (!post) return;
    if (kind === "draft" && post.content && !confirm("Write a new draft? Your current text is kept as a version you can restore.")) return;
    await flush();
    setAiError(null);
    setLive("");
    setStreaming(kind);
    let text = "";
    try {
      await streamGeneration(`${base}/${kind}`, (t) => {
        text += t;
        setLive(text);
      });
      const fresh = await api.post(ws.id, site.id, postId);
      setPost(fresh);
      if (kind === "draft") setShowOutline(false);
    } catch (e) {
      setAiError(errText(e, "Writing stopped. Try again."));
    } finally {
      setStreaming(null);
      setLive("");
      refreshSide();
    }
  };

  const publish = async () => {
    if (!post) return;
    const failing = seoChecks(post, site.url).filter((c) => c.status === "fail");
    if (failing.length && !confirm(`${failing.length} SEO check${failing.length > 1 ? "s" : ""} failed (${failing.map((f) => f.label).join(", ")}). Publish anyway?`)) return;
    if (post.status !== "published" && !confirm(`Publish “${post.title || "Untitled"}” to ${site.name}?`)) return;
    await flush();
    setPublishing(true);
    setError(null);
    try {
      const r = await api.publish(ws.id, site.id, postId);
      setPost(r.post);
      setPublished(
        r.deliveries.length === 0
          ? "Published. Sites using the Content API will pick it up on their next sync."
          : `Published. Sending to ${r.deliveries.length} destination${r.deliveries.length > 1 ? "s" : ""}; see Publishing for the delivery log.`,
      );
      // The live URL arrives when the site answers; check back shortly.
      setTimeout(() => api.post(ws.id, site.id, postId).then(setPost, () => undefined), 4000);
    } catch (e) {
      setError(errText(e, "Couldn't publish."));
    } finally {
      setPublishing(false);
    }
  };

  const schedule = async (local: string) => {
    if (!post) return;
    const at = new Date(local);
    if (Number.isNaN(at.getTime())) return setError("Pick a date and time.");
    const failing = seoChecks(post, site.url).filter((c) => c.status === "fail");
    if (failing.length && !confirm(`${failing.length} SEO check${failing.length > 1 ? "s" : ""} failed (${failing.map((f) => f.label).join(", ")}). Schedule anyway?`)) return;
    await flush();
    setPublishing(true);
    setError(null);
    try {
      const p = await api.schedule(ws.id, site.id, postId, at.toISOString());
      setPost(p);
      setScheduling(false);
      setPublished(`Scheduled for ${whenLong.format(at)}. Edits until then go out with it.`);
    } catch (e) {
      setError(errText(e, "Couldn't schedule."));
    } finally {
      setPublishing(false);
    }
  };

  const unschedule = async () => {
    setPublishing(true);
    try {
      setPost(await api.unschedule(ws.id, site.id, postId));
      setPublished("Schedule cancelled. The article is back in Ready to publish.");
    } catch (e) {
      setError(errText(e, "Couldn't cancel the schedule."));
    } finally {
      setPublishing(false);
    }
  };

  const unpublish = async () => {
    if (!confirm("Take this article off the site? It stays here as a draft.")) return;
    setPublishing(true);
    try {
      const r = await api.unpublish(ws.id, site.id, postId);
      setPost(r.post);
      setPublished("Unpublished. The site has been told to take it down.");
    } catch (e) {
      setError(errText(e, "Couldn't unpublish."));
    } finally {
      setPublishing(false);
    }
  };

  const score = useMemo(() => (post ? contentScore(post, site.url) : null), [post, site.url]);
  if (error && !post) return <p className="notice" role="alert">{error}</p>;
  if (!post) return <p className="muted">Loading…</p>;

  const words = wordCount(post.content);
  const outOfAi = usage ? usage.used >= usage.limit : false;

  return (
    <div className="writer">
      <div className="writer-bar">
        <a className="back" href={`/sites/${site.id}/posts`} onClick={go(`/sites/${site.id}/posts`)}>← Articles</a>
        <div className="writer-bar-right">
          <span className={`save-state ${save}`} role="status">
            {save === "saved" ? "Saved" : save === "saving" ? "Saving…" : save === "unsaved" ? "Unsaved changes" : "Not saved"}
          </span>
          {post.status !== "published" && post.status !== "scheduled" && (
            <select aria-label="Status" value={post.status} disabled={!write} onChange={(e) => edit({ status: e.target.value as "draft" | "ready" })}>
              <option value="draft">Draft</option>
              <option value="ready">Ready to publish</option>
            </select>
          )}
          {post.status === "scheduled" && post.scheduledAt && (
            <span className="chip sched">◷ {whenLong.format(new Date(post.scheduledAt))}</span>
          )}
          {publisher && post.status === "scheduled" && (
            <button className="link small" disabled={publishing} onClick={unschedule}>Cancel schedule</button>
          )}
          {publisher && post.status !== "published" && post.status !== "scheduled" && (
            <button className="btn quiet small" disabled={publishing || !!streaming} onClick={() => setScheduling((v) => !v)} aria-expanded={scheduling}>Schedule</button>
          )}
          {post.status === "published" && (
            <span className="chip good">
              ● Live{post.liveUrl ? <> · <a href={post.liveUrl} target="_blank" rel="noreferrer">view</a></> : null}
            </span>
          )}
          {publisher && post.status === "published" && (
            <button className="link small danger" disabled={publishing} onClick={unpublish}>Unpublish</button>
          )}
          {publisher && (post.status !== "published" || post.hasUnpublishedChanges) && (
            <button className="btn small" disabled={publishing || !!streaming} onClick={publish}>
              {publishing ? "Sending…" : post.status === "published" ? "Update live article" : post.status === "scheduled" ? "Publish now" : "Publish"}
            </button>
          )}
        </div>
      </div>
      {scheduling && post.status !== "published" && post.status !== "scheduled" && <ScheduleForm busy={publishing} onCancel={() => setScheduling(false)} onSchedule={schedule} />}
      {error && <p className="notice" role="alert">{error}</p>}
      {published && <p className="notice ok" role="status">{published}</p>}
      {post.scheduleError && post.status !== "scheduled" && post.status !== "published" && (
        <p className="notice warn" role="status">The scheduled publish didn't happen: {post.scheduleError} Fix it, then publish or schedule again.</p>
      )}
      {post.status === "published" && post.hasUnpublishedChanges && (
        <p className="notice warn" role="status">You have changes that aren't on the site yet. Click “Update live article” to send them.</p>
      )}

      <div className="writer-grid">
        <div className="writer-main">
          <label className="field title-field">
            <span className="sr">Title</span>
            <textarea
              className="title-input"
              rows={1}
              value={post.title}
              onChange={(e) => edit({ title: e.target.value.replace(/\n/g, " ") })}
              onKeyDown={(e) => e.key === "Enter" && e.preventDefault()}
              placeholder="Article title"
              maxLength={200}
              disabled={!write}
            />
          </label>
          <div className="grid2">
            <label className="field">
              <span>URL slug</span>
              <div className="slug-input">
                <span>/</span>
                <input
                  value={post.slug}
                  onChange={(e) => edit({ slug: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-{2,}/g, "-") })}
                  onBlur={(e) => edit({ slug: slugify(e.target.value) })}
                  maxLength={120}
                  disabled={!write}
                />
              </div>
            </label>
            <label className="field">
              <span>Meta description <em className={post.metaDescription.length > 160 ? "over" : ""}>{post.metaDescription.length}/160</em></span>
              <textarea rows={3} value={post.metaDescription} onChange={(e) => edit({ metaDescription: e.target.value })} maxLength={400} disabled={!write} placeholder="The summary shown under the title in search results" />
            </label>
          </div>

          <section className={`card outline-card${showOutline ? "" : " collapsed"}`}>
            <div className="row-between">
              <button className="disclose" aria-expanded={showOutline} onClick={() => setShowOutline((v) => !v)}>
                <span aria-hidden="true">{showOutline ? "▾" : "▸"}</span> Outline
                {!showOutline && post.outline && <small> · {post.outline.split("\n").filter((l) => l.startsWith("## ")).length} sections</small>}
              </button>
              <UsageNote usage={usage} />
            </div>
            {showOutline && (
              <>
                <p className="fine">Plan the sections, then write the draft. Edit the outline freely: the draft follows it.</p>
                {streaming === "outline" ? (
                  <pre className="live-outline" aria-live="polite">{live || "Planning…"}</pre>
                ) : (
                  <textarea
                    className="outline-text"
                    rows={Math.min(18, Math.max(6, post.outline.split("\n").length + 1))}
                    value={post.outline}
                    onChange={(e) => edit({ outline: e.target.value })}
                    placeholder={"## First section\n- What it covers\n## Second section\n- What it covers"}
                    disabled={!write}
                  />
                )}
                {write && (
                  <div className="actions">
                    <button className="btn quiet" disabled={!!streaming || outOfAi} onClick={() => generate("outline")}>
                      {streaming === "outline" ? "Planning…" : post.outline ? "Plan again" : "Generate outline"}
                    </button>
                    <button className="btn" disabled={!!streaming || outOfAi} onClick={() => generate("draft")}>
                      {streaming === "draft" ? "Writing…" : post.content ? "Write a new draft" : "Write draft"}
                    </button>
                  </div>
                )}
              </>
            )}
            {!showOutline && write && (
              <div className="actions">
                <button className="btn quiet" disabled={!!streaming || outOfAi} onClick={() => setShowOutline(true)}>Edit outline or redraft</button>
              </div>
            )}
          </section>
          {aiError && <p className="notice" role="alert">{aiError}</p>}

          {streaming === "draft" ? (
            <div className="card live-draft" aria-live="polite" aria-busy="true">
              <p className="fine writing-label">Writing… The finished draft replaces the text below and is saved as a version.</p>
              <ReadOnlyArticle html={liveDraftHtml(live)} />
            </div>
          ) : (
            <ArticleEditor html={post.content} onChange={(html) => edit({ content: html })} editable={write} onImage={setImageReq} />
          )}
          <p className="fine">{words.toLocaleString("en")} words{post.brief.wordCount ? ` · brief asks for about ${post.brief.wordCount.toLocaleString("en")}` : ""}</p>
        </div>

        <aside className="writer-side">
          <FeaturedImage
            ctx={{ ws: ws.id, site: site.id, post: postId }}
            image={post.featuredImage}
            write={write}
            usage={usage}
            onChange={async (img) => {
              setPost((p) => (p ? { ...p, featuredImage: img } : p));
              if (!img) await api.updatePost(ws.id, site.id, postId, { featuredImageId: null }).catch(() => undefined);
              else if (img.id !== post.featuredImage?.id) await api.updatePost(ws.id, site.id, postId, { featuredImageId: img.id }).catch(() => undefined);
              refreshSide();
            }}
          />
          {score && <ScoreCard score={score} />}

          <section className="card">
            <h2>Categories and tags</h2>
            <label className="field">
              <span>Categories</span>
              <input
                defaultValue={post.categories.join(", ")}
                key={`c-${post.id}`}
                disabled={!write}
                placeholder="Plant care, Guides"
                onBlur={(e) => edit({ categories: splitList(e.target.value, 10) })}
              />
            </label>
            <label className="field">
              <span>Tags</span>
              <input
                defaultValue={post.tags.join(", ")}
                key={`t-${post.id}`}
                disabled={!write}
                placeholder="snake plant, repotting"
                onBlur={(e) => edit({ tags: splitList(e.target.value, 20) })}
              />
              <small>Separate with commas. They're matched to the site's own categories and tags when published.</small>
            </label>
          </section>

          <section className="card">
            <h2>Brief</h2>
            <dl className="facts one">
              <div><dt>Search</dt><dd>{post.brief.keyword}</dd></div>
              {post.brief.audience && <div><dt>For</dt><dd>{post.brief.audience}</dd></div>}
              {post.brief.angle && <div><dt>Angle</dt><dd>{post.brief.angle}</dd></div>}
              {post.brief.notes && <div><dt>Notes</dt><dd className="pre">{post.brief.notes}</dd></div>}
            </dl>
          </section>

          <section className="card">
            <div className="row-between">
              <h2>Versions</h2>
              {write && (
                <button
                  className="link small"
                  disabled={!post.content}
                  onClick={async () => {
                    await flush();
                    const r = await api.saveVersion(ws.id, site.id, postId);
                    if (!r.saved) setError(null);
                    refreshSide();
                  }}
                >
                  Save version
                </button>
              )}
            </div>
            {versions.length === 0 ? (
              <p className="fine">Versions are saved when AI writes a draft, when you click “Save version”, and before a restore.</p>
            ) : (
              <ul className="versions">
                {versions.map((v) => (
                  <li key={v.id}>
                    <span>
                      <strong>{v.source === "ai_draft" ? "AI draft" : v.source === "restore" ? "Before restore" : "Saved"}</strong>
                      <small>{when.format(new Date(v.createdAt))} · {v.words.toLocaleString("en")} words{v.createdBy ? ` · ${v.createdBy}` : ""}</small>
                    </span>
                    <span className="v-actions">
                      <button
                        className="link small"
                        onClick={async () => {
                          const full = await api.version(ws.id, site.id, postId, v.id);
                          setPreview({ title: full.title, content: full.content, when: when.format(new Date(full.createdAt)) });
                        }}
                      >
                        View
                      </button>
                      {write && (
                        <button
                          className="link small"
                          onClick={async () => {
                            if (!confirm("Restore this version? What's in the editor now is kept as a version first.")) return;
                            await flush();
                            setPost(await api.restoreVersion(ws.id, site.id, postId, v.id));
                            refreshSide();
                          }}
                        >
                          Restore
                        </button>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {write && (
            <button
              className="link danger small"
              onClick={async () => {
                if (!confirm("Delete this article and all its versions? This can't be undone.")) return;
                await api.deletePost(ws.id, site.id, postId);
                navigate(`/sites/${site.id}/posts`);
              }}
            >
              Delete article
            </button>
          )}
        </aside>
      </div>

      {imageReq && (
        <ImageDialog
          ctx={{ ws: ws.id, site: site.id, post: postId }}
          section={imageReq.section}
          usage={usage}
          onInsert={imageReq.insert}
          onClose={() => setImageReq(null)}
          onUsed={refreshSide}
        />
      )}

      {preview && (
        <div className="overlay" role="dialog" aria-modal="true" aria-label={`Version from ${preview.when}`} onClick={() => setPreview(null)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <div className="row-between">
              <small className="fine">Version from {preview.when}</small>
              <button className="btn quiet" onClick={() => setPreview(null)} autoFocus>Close</button>
            </div>
            <h1 className="preview-title">{preview.title || "Untitled"}</h1>
            <ReadOnlyArticle html={preview.content} />
          </div>
        </div>
      )}
    </div>
  );
}

/** The streamed draft starts with a front-matter block; show only the article. */
function liveDraftHtml(text: string): string {
  const body = text.replace(/^\s*---[\s\S]*?(\n---\s*\n|$)/, "");
  return marked.parse(body, { async: false }) as string;
}

const splitList = (v: string, max: number) =>
  [...new Set(v.split(",").map((x) => x.trim()).filter(Boolean))].slice(0, max).map((x) => x.slice(0, 60));
