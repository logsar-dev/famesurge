import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  agentPrompt,
  can,
  type ApiKeyCreated,
  type ApiKeyResponse,
  type DeliveryResponse,
  type DestinationResponse,
  type IndexNowResponse,
  type IntegrationMethod,
  type MeResponse,
  type SiteResponse,
} from "@famesurge/shared";
import type { DestinationKind } from "@famesurge/shared";
import { api, API_URL } from "./api";

type Workspace = MeResponse["workspaces"][number];
const errText = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);
const when = new Intl.DateTimeFormat("en", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="btn quiet small"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          setTimeout(() => setDone(false), 1800);
        } catch {
          /* clipboard blocked: the text is selectable */
        }
      }}
    >
      {done ? "Copied" : label}
    </button>
  );
}

/** A secret shown once, with a clear warning. */
function OneTimeSecret({ title, value, note, onDone }: { title: string; value: string; note: string; onDone: () => void }) {
  return (
    <div className="secret card" role="alert">
      <h3>{title}</h3>
      <p className="muted">{note}</p>
      <div className="secret-row">
        <code>{value}</code>
        <CopyButton text={value} />
      </div>
      <button className="btn small" onClick={onDone}>I've saved it</button>
    </div>
  );
}

export function PublishingView({ ws, site }: { ws: Workspace; site: SiteResponse }) {
  const manage = can(ws.role, "sites.manage");
  const [dests, setDests] = useState<DestinationResponse[] | null>(null);
  const [log, setLog] = useState<DeliveryResponse[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState<null | DestinationKind>(null);
  const [secret, setSecret] = useState<{ title: string; value: string; note: string } | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [d, l] = await Promise.all([api.destinations(ws.id, site.id), api.deliveries(ws.id, site.id)]);
      setDests(d);
      setLog(l);
    } catch (e) {
      setError(errText(e, "Couldn't load publishing settings."));
    }
  }, [ws.id, site.id]);
  useEffect(() => void refresh(), [refresh]);

  // While anything is still sending, check again every 4 seconds.
  useEffect(() => {
    if (!log?.some((d) => d.status === "pending" && (!d.nextAttemptAt || Date.parse(d.nextAttemptAt) - Date.now() < 60_000))) return;
    const t = setInterval(() => void refresh(), 4000);
    return () => clearInterval(t);
  }, [log, refresh]);

  const act = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      await refresh();
    } catch (e) {
      setError(errText(e, "That didn't work."));
    }
  };

  return (
    <div className="publishing">
      {error && <p className="notice" role="alert">{error}</p>}
      {secret && <OneTimeSecret {...secret} onDone={() => setSecret(null)} />}

      <section className="card">
        <div className="row-between">
          <div>
            <h2>Where articles go</h2>
            <p className="muted">When you publish, FameSurge sends the article to each of these. You can also let the site fetch articles itself with an API key (below).</p>
          </div>
        </div>
        {!dests ? (
          <p className="muted">Loading…</p>
        ) : dests.length === 0 && !adding ? (
          <p className="muted pad">No destinations yet.</p>
        ) : (
          <ul className="dest-list">
            {dests.map((d) => (
              <li key={d.id} className={d.active ? "" : "off"}>
                <div>
                  <strong>{KIND_LABEL[d.kind]}</strong>
                  <small className="mono">{d.detail}</small>
                  <small>
                    {d.lastDelivery
                      ? `Last delivery ${d.lastDelivery.status === "succeeded" ? "succeeded" : d.lastDelivery.status === "failed" ? "failed" : "is sending"} · ${when.format(new Date(d.lastDelivery.at))}`
                      : "Nothing sent yet"}
                    {!d.active && " · Turned off"}
                  </small>
                </div>
                {manage && (
                  <div className="dest-actions">
                    <button className="link small" disabled={!d.active} onClick={() => act(() => api.testDestination(ws.id, site.id, d.id))}>Send test</button>
                    {d.kind === "webhook" && (
                      <button
                        className="link small"
                        onClick={async () => {
                          if (!confirm("Create a new signing secret? The old one stops working immediately, so update the website right after.")) return;
                          try {
                            const r = await api.rotateSecret(ws.id, site.id, d.id);
                            setSecret({ title: "New signing secret", value: r.signingSecret, note: "Put this in the website's CONTENT_WEBHOOK_SECRET. It won't be shown again." });
                          } catch (e) {
                            setError(errText(e, "Couldn't rotate the secret."));
                          }
                        }}
                      >
                        New secret
                      </button>
                    )}
                    <button className="link small" onClick={() => act(() => api.setDestinationActive(ws.id, site.id, d.id, !d.active))}>{d.active ? "Turn off" : "Turn on"}</button>
                    <button className="link small danger" onClick={() => confirm("Remove this destination? Published articles stay on the site.") && act(() => api.deleteDestination(ws.id, site.id, d.id))}>Remove</button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        {manage && !adding && (
          <div className="actions">
            <span className="fine">Connect:</span>
            {(["wordpress", "ghost", "webflow", "github", "webhook"] as const).map((k) => (
              <button key={k} className="btn quiet small" onClick={() => setAdding(k)}>{KIND_LABEL[k]}</button>
            ))}
          </div>
        )}
        {adding && (
          <AddDestination
            kind={adding}
            siteUrl={site.url}
            onCancel={() => setAdding(null)}
            onAdd={async (input) => {
              const created = await api.addDestination(ws.id, site.id, input);
              setAdding(null);
              if (created.signingSecret) {
                setSecret({ title: "Webhook signing secret", value: created.signingSecret, note: "Put this in the website's CONTENT_WEBHOOK_SECRET environment variable. It won't be shown again." });
              }
              await refresh();
            }}
          />
        )}
      </section>

      <section className="card">
        <h2>Delivery log</h2>
        <p className="muted">Every send, with retries after 1 min, 5 min, 30 min, 2 h, 6 h and 24 h. Retries keep the same event ID.</p>
        {!log ? (
          <p className="muted">Loading…</p>
        ) : log.length === 0 ? (
          <p className="muted pad">Nothing sent yet. Use “Send test” or publish an article.</p>
        ) : (
          <div className="table-wrap">
            <table className="table compact">
              <thead>
                <tr><th scope="col">Event</th><th scope="col">Article</th><th scope="col">Result</th><th scope="col">When</th><th scope="col"><span className="sr">Actions</span></th></tr>
              </thead>
              <tbody>
                {log.map((d) => {
                  const dest = dests?.find((x) => x.id === d.destinationId);
                  return (
                    <tr key={d.id}>
                      <td>
                        <code>{d.eventType}</code>
                        <small>{dest ? KIND_LABEL[dest.kind] : "Removed destination"}</small>
                      </td>
                      <td className="key">{d.postTitle ?? "—"}</td>
                      <td>
                        <span className={`chip ${d.status === "succeeded" ? "good" : d.status === "failed" ? "bad" : "busy"}`}>
                          {d.status === "succeeded" ? "✓ Delivered" : d.status === "failed" ? "✕ Failed" : d.attempts ? "Retrying" : "Sending"}
                        </span>
                        <small>
                          {[d.lastStatus ? `HTTP ${d.lastStatus}` : null, d.lastError, d.responseMs !== null ? `${d.responseMs} ms` : null, d.attempts > 1 ? `${d.attempts} attempts` : null].filter(Boolean).join(" · ")}
                          {d.nextAttemptAt ? ` · next try ${when.format(new Date(d.nextAttemptAt))}` : ""}
                        </small>
                      </td>
                      <td>{when.format(new Date(d.createdAt))}</td>
                      <td className="right">
                        {manage && d.status !== "succeeded" && (
                          <button className="link small" onClick={() => act(() => api.retryDelivery(ws.id, site.id, d.id))}>Retry now</button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {manage && <ApiKeys ws={ws} site={site} onSecret={setSecret} />}
      <IndexNow ws={ws} site={site} manage={manage} />
      <BuildWithAi site={site} />
    </div>
  );
}

const KIND_LABEL: Record<DestinationKind, string> = { webhook: "Webhook", wordpress: "WordPress", ghost: "Ghost", webflow: "Webflow", github: "GitHub" };

const HELP: Record<DestinationKind, React.ReactNode> = {
  webhook: <>FameSurge POSTs each article to your endpoint, signed with a secret. See the <a href="https://docs.famesurge.com/webhooks/" target="_blank" rel="noreferrer">webhook guide</a>.</>,
  wordpress: <>In WordPress, go to <strong>Users → Profile → Application Passwords</strong>, enter “FameSurge”, and click <strong>Add New Application Password</strong>. Use an Author, Editor or Administrator account.</>,
  ghost: <>In Ghost, go to <strong>Settings → Integrations → Add custom integration</strong>, name it “FameSurge”, and copy the <strong>Admin API key</strong>.</>,
  webflow: <>In Webflow, open <strong>Site settings → Apps &amp; integrations → API access</strong> and generate a token with CMS read and write access. The collection ID is in the collection's settings in the Designer.</>,
  github: <>Create a <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noreferrer">fine-grained token</a> for the one repository, with <strong>Contents: Read and write</strong>. Each article becomes a Markdown file with front matter, which Hugo, Astro, Jekyll, Eleventy and Next.js blogs can build.</>,
};

function AddDestination({
  kind,
  siteUrl,
  onAdd,
  onCancel,
}: {
  kind: DestinationKind;
  siteUrl: string;
  onAdd: (input: Parameters<typeof api.addDestination>[2]) => Promise<void>;
  onCancel: () => void;
}) {
  const [f, setF] = useState<Record<string, string>>({
    url: kind === "webhook" ? `${siteUrl}/hooks/content` : kind === "wordpress" || kind === "ghost" ? siteUrl : "",
    branch: "main",
    path: "content/posts/{slug}.md",
    bodyField: "post-body",
    urlPattern: kind === "webflow" || kind === "github" ? `${siteUrl.replace(/\/$/, "")}/blog/{slug}` : "",
  });
  const set = (k: string) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onAdd(
        kind === "webhook"
          ? { kind, url: f.url! }
          : kind === "wordpress"
            ? { kind, url: f.url!, username: f.username ?? "", applicationPassword: f.secret ?? "" }
            : kind === "ghost"
              ? { kind, url: f.url!, adminApiKey: (f.secret ?? "").trim() }
              : kind === "webflow"
                ? { kind, collectionId: (f.collectionId ?? "").trim(), apiToken: (f.secret ?? "").trim(), bodyField: f.bodyField, summaryField: f.summaryField || undefined, imageField: f.imageField || undefined, urlPattern: f.urlPattern }
                : { kind, repo: (f.repo ?? "").trim(), branch: f.branch, path: f.path, token: (f.secret ?? "").trim(), urlPattern: f.urlPattern },
      );
    } catch (err) {
      setError(errText(err, "Couldn't connect it."));
      setBusy(false);
    }
  };
  const field = (k: string, label: string, props: React.InputHTMLAttributes<HTMLInputElement> = {}, hint?: string) => (
    <label className="field">
      <span>{label}</span>
      <input value={f[k] ?? ""} onChange={set(k)} autoComplete="off" {...props} />
      {hint && <small>{hint}</small>}
    </label>
  );
  const secret = (label: string, placeholder?: string) => field("secret", label, { type: "password", required: true, autoComplete: "new-password", placeholder });
  return (
    <form className="stack add-dest" onSubmit={submit}>
      <h3>{kind === "webhook" ? "Add a webhook" : `Connect ${KIND_LABEL[kind]}`}</h3>
      <p className="fine">{HELP[kind]}</p>
      {kind === "webhook" && field("url", "Endpoint URL", { type: "url", required: true, placeholder: "https://" }, "Must be public https. FameSurge doesn't follow redirects, so use the final address.")}
      {kind === "wordpress" && (
        <>
          {field("url", "WordPress site address", { type: "url", required: true })}
          <div className="grid2">
            {field("username", "Username", { required: true })}
            {secret("Application password", "xxxx xxxx xxxx xxxx xxxx xxxx")}
          </div>
        </>
      )}
      {kind === "ghost" && (
        <>
          {field("url", "Ghost site address", { type: "url", required: true }, "For example https://yoursite.ghost.io or your own domain.")}
          {secret("Admin API key", "64f1…:a3b9…")}
        </>
      )}
      {kind === "webflow" && (
        <>
          <div className="grid2">
            {field("collectionId", "Collection ID", { required: true, placeholder: "24 letters and numbers" })}
            {secret("API token")}
          </div>
          <div className="grid2">
            {field("bodyField", "Body field", {}, "The rich text field for the article, by its slug.")}
            {field("summaryField", "Summary field (optional)", { placeholder: "post-summary" })}
          </div>
          {field("imageField", "Image field (optional)", { placeholder: "main-image" })}
          {field("urlPattern", "Article address", { placeholder: "https://example.com/blog/{slug}" }, "Where an article ends up, with {slug}. Used for the live link and IndexNow.")}
        </>
      )}
      {kind === "github" && (
        <>
          <div className="grid2">
            {field("repo", "Repository", { required: true, placeholder: "owner/name" })}
            {field("branch", "Branch")}
          </div>
          {field("path", "File path", {}, "Where each article goes, with {slug}.")}
          {secret("Token", "github_pat_…")}
          {field("urlPattern", "Article address", { placeholder: "https://example.com/blog/{slug}" }, "Where an article ends up once the site rebuilds, with {slug}.")}
        </>
      )}
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="actions">
        <button className="btn" disabled={busy}>{busy ? (kind === "webhook" ? "Adding…" : "Checking…") : kind === "webhook" ? "Add webhook" : "Connect"}</button>
        <button type="button" className="btn quiet" onClick={onCancel}>Cancel</button>
      </div>
      {kind !== "webhook" && <p className="fine">FameSurge checks the details before saving, and stores the {kind === "wordpress" ? "password" : kind === "ghost" ? "key" : "token"} encrypted. It's never shown again.</p>}
    </form>
  );
}

function ApiKeys({ ws, site, onSecret }: { ws: Workspace; site: SiteResponse; onSecret: (s: { title: string; value: string; note: string }) => void }) {
  const [keys, setKeys] = useState<ApiKeyResponse[] | null>(null);
  const [name, setName] = useState("Website");
  const [write, setWrite] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => api.apiKeys(ws.id, site.id).then(setKeys, (e) => setError(errText(e, "Couldn't load keys."))), [ws.id, site.id]);
  useEffect(() => void load(), [load]);
  return (
    <section className="card">
      <h2>API keys</h2>
      <p className="muted">For sites that fetch articles from the Content API at <code>{API_URL}/v1</code>. A key belongs to this site only.</p>
      {keys && keys.length > 0 && (
        <ul className="dest-list">
          {keys.map((k) => (
            <li key={k.id}>
              <div>
                <strong>{k.name}</strong>
                <small className="mono">{k.prefix}…</small>
                <small>{k.scopes.join(", ")} · {k.lastUsedAt ? `last used ${when.format(new Date(k.lastUsedAt))}` : "never used"}</small>
              </div>
              <button
                className="link small danger"
                onClick={async () => {
                  if (!confirm(`Revoke “${k.name}”? Anything using it stops working immediately.`)) return;
                  await api.revokeApiKey(ws.id, site.id, k.id);
                  void load();
                }}
              >
                Revoke
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="row-form"
        onSubmit={async (e) => {
          e.preventDefault();
          setError(null);
          try {
            const k: ApiKeyCreated = await api.createApiKey(ws.id, site.id, name, write ? ["content:read", "content:write"] : ["content:read"]);
            onSecret({ title: `API key “${k.name}”`, value: k.key, note: "Put this in the website's CONTENT_API_KEY environment variable. It won't be shown again." });
            void load();
          } catch (err) {
            setError(errText(err, "Couldn't create the key."));
          }
        }}
      >
        <label className="field grow">
          <span>Name</span>
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} required />
        </label>
        <label className="check">
          <input type="checkbox" checked={write} onChange={(e) => setWrite(e.target.checked)} />
          <span>Can report live URLs (content:write)</span>
        </label>
        <button className="btn">Create key</button>
        {error && <p className="field-error full" role="alert">{error}</p>}
      </form>
    </section>
  );
}

function IndexNow({ ws, site, manage }: { ws: Workspace; site: SiteResponse; manage: boolean }) {
  const [info, setInfo] = useState<IndexNowResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    api.indexNow(ws.id, site.id).then(setInfo, () => undefined);
  }, [ws.id, site.id]);
  if (!info) return null;
  return (
    <section className="card">
      <div className="row-between">
        <h2>IndexNow</h2>
        {info.verifiedAt ? <span className="chip good">✓ Verified</span> : <span className="chip">Not set up</span>}
      </div>
      <p className="muted">Tells Bing, Yandex and other IndexNow search engines the moment an article is published, updated or removed. (Google doesn't use IndexNow; it finds pages through your sitemap.)</p>
      <ol className="steps">
        <li>
          Create a text file named <code>{info.key}.txt</code> containing only <code>{info.key}</code>. <CopyButton text={info.key} label="Copy key" />
        </li>
        <li>
          Upload it so it opens at <a href={info.keyFileUrl} target="_blank" rel="noreferrer">{info.keyFileUrl}</a>. On WordPress, a plugin such as “IndexNow” can serve it, or upload it to the site's root folder.
        </li>
        <li>Click Verify.</li>
      </ol>
      {msg && <p className={msg.ok ? "notice ok" : "notice"} role="status">{msg.text}</p>}
      {manage && (
        <button
          className="btn quiet small"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setMsg(null);
            try {
              setInfo(await api.verifyIndexNow(ws.id, site.id));
              setMsg({ ok: true, text: "Verified. Published articles will be submitted automatically." });
            } catch (e) {
              setMsg({ ok: false, text: errText(e, "Couldn't verify.") });
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? "Checking…" : info.verifiedAt ? "Check again" : "Verify"}
        </button>
      )}
    </section>
  );
}

function BuildWithAi({ site }: { site: SiteResponse }) {
  const [method, setMethod] = useState<IntegrationMethod>("webhook");
  const prompt = agentPrompt({ siteId: site.id, method, apiBase: `${API_URL}/v1` });
  return (
    <section className="card">
      <div className="row-between">
        <h2>Build with AI</h2>
        <CopyButton text={prompt} label="Copy prompt" />
      </div>
      <p className="muted">
        Building the website yourself? Paste this into a coding agent (Claude Code, Cursor, Copilot or similar) opened in the site's project, and it will build the integration. It contains no keys: put those in the site's environment variables.
      </p>
      <div className="seg" role="radiogroup" aria-label="Method">
        {(["webhook", "content-api", "both"] as const).map((m) => (
          <button key={m} role="radio" aria-checked={method === m} className={method === m ? "on" : ""} onClick={() => setMethod(m)}>
            {m === "webhook" ? "Webhooks (push)" : m === "content-api" ? "Content API (pull)" : "Both"}
          </button>
        ))}
      </div>
      <pre className="prompt">{prompt}</pre>
      <p className="fine">
        Full reference: <a href="https://docs.famesurge.com" target="_blank" rel="noreferrer">docs.famesurge.com</a>
      </p>
    </section>
  );
}
