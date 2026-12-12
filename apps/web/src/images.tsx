import { useEffect, useRef, useState } from "react";
import { IMAGE_SIZE_BUDGET, MAX_UPLOAD_BYTES, UPLOAD_TYPES, type AiUsageResponse, type ImageResponse } from "@famesurge/shared";
import { api } from "./api";

const kb = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const fmt = (t: string) => t.replace("image/", "").toUpperCase().replace("JPEG", "JPG");

const errText = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);

interface Ctx {
  ws: string;
  site: string;
  post: string;
}

function checkFile(f: File): string | null {
  if (!(UPLOAD_TYPES as readonly string[]).includes(f.type)) return "Choose a JPEG, PNG, WebP or GIF image.";
  if (f.size > MAX_UPLOAD_BYTES) return "Images can be up to 8 MB.";
  return null;
}

// ---------------------------------------------------------------- featured image

export function FeaturedImage({
  ctx,
  image,
  write,
  usage,
  onChange,
}: {
  ctx: Ctx;
  image: ImageResponse | null;
  write: boolean;
  usage: AiUsageResponse | null;
  onChange: (img: ImageResponse | null) => void;
}) {
  const [busy, setBusy] = useState<null | "generate" | "upload" | "describe">(null);
  const [error, setError] = useState<string | null>(null);
  const [alt, setAlt] = useState(image?.alt ?? "");
  const file = useRef<HTMLInputElement>(null);
  useEffect(() => setAlt(image?.alt ?? ""), [image?.id, image?.alt]);
  const outOfImages = usage ? usage.images >= usage.imageLimit : false;

  const run = async (kind: "generate" | "upload", fn: () => Promise<ImageResponse>) => {
    setBusy(kind);
    setError(null);
    try {
      onChange(await fn());
    } catch (e) {
      setError(errText(e, "That didn't work. Try again."));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="card featured">
      <div className="row-between">
        <h2>Featured image</h2>
        {usage && <span className={outOfImages ? "usage out" : "usage"}>{Math.max(0, usage.imageLimit - usage.images)} AI images left today</span>}
      </div>
      {busy === "generate" ? (
        <div className="img-slot busy" aria-busy="true">Drawing… about 10 seconds</div>
      ) : image ? (
        <img className="img-slot" src={image.url} alt={image.alt} width={image.width ?? undefined} height={image.height ?? undefined} />
      ) : (
        <div className="img-slot empty">No featured image yet</div>
      )}
      {image && (
        <p className="img-facts">
          <span className={image.bytes > IMAGE_SIZE_BUDGET ? "warn" : ""}>{kb(image.bytes)}</span> · {fmt(image.contentType)}
          {image.width && image.height ? ` · ${image.width}×${image.height}` : ""}
          {image.bytes > IMAGE_SIZE_BUDGET && <small> Over {kb(IMAGE_SIZE_BUDGET)}: it may slow the page down.</small>}
        </p>
      )}
      {image && (
        <label className="field">
          <span className="row-between">
            Alt text
            {write && (
              <button
                type="button"
                className="link small"
                disabled={!!busy}
                onClick={async () => {
                  setBusy("describe");
                  setError(null);
                  try {
                    const next = await api.describeImage(ctx.ws, ctx.site, ctx.post, image.id);
                    setAlt(next.alt);
                    onChange(next);
                  } catch (e) {
                    setError(errText(e, "Couldn't describe the image."));
                  } finally {
                    setBusy(null);
                  }
                }}
              >
                {busy === "describe" ? "Looking…" : alt ? "Rewrite with AI" : "Write with AI"}
              </button>
            )}
          </span>
          <input
            value={alt}
            maxLength={300}
            disabled={!write}
            onChange={(e) => setAlt(e.target.value)}
            onBlur={async () => {
              if (alt === image.alt) return;
              try {
                onChange(await api.updateImage(ctx.ws, ctx.site, ctx.post, image.id, alt));
              } catch (e) {
                setError(errText(e, "Couldn't save the alt text."));
              }
            }}
            placeholder="What the image shows"
          />
        </label>
      )}
      {error && <p className="field-error" role="alert">{error}</p>}
      {write && (
        <div className="actions">
          <button className="btn quiet small" disabled={!!busy || outOfImages} onClick={() => run("generate", () => api.generateImage(ctx.ws, ctx.site, ctx.post, { purpose: "featured" }))}>
            {image ? "Generate another" : "Generate with AI"}
          </button>
          <button className="link small" disabled={!!busy} onClick={() => file.current?.click()}>
            {busy === "upload" ? "Uploading…" : "Upload"}
          </button>
          {image && (
            <button className="link small danger" disabled={!!busy} onClick={() => onChange(null)}>
              Remove
            </button>
          )}
          <input
            ref={file}
            type="file"
            accept={UPLOAD_TYPES.join(",")}
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (!f) return;
              const bad = checkFile(f);
              if (bad) return setError(bad);
              void run("upload", () => api.uploadImage(ctx.ws, ctx.site, ctx.post, f, "", "featured"));
            }}
          />
        </div>
      )}
      {image?.source === "ai" && <p className="fine">AI-generated. Check it looks right before publishing.</p>}
    </section>
  );
}

// ---------------------------------------------------------------- dialog for images in the article

export function ImageDialog({
  ctx,
  section,
  usage,
  onInsert,
  onClose,
  onUsed,
}: {
  ctx: Ctx;
  section: string;
  usage: AiUsageResponse | null;
  onInsert: (img: { src: string; alt: string }) => void;
  onClose: () => void;
  onUsed: () => void;
}) {
  const [tab, setTab] = useState<"generate" | "upload" | "library">("generate");
  const [prompt, setPrompt] = useState("");
  const [result, setResult] = useState<ImageResponse | null>(null);
  const [alt, setAlt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [library, setLibrary] = useState<ImageResponse[] | null>(null);
  const heading = section.split("\n")[0] ?? "";
  const outOfImages = usage ? usage.images >= usage.imageLimit : false;

  useEffect(() => {
    if (tab === "library" && !library) api.images(ctx.ws, ctx.site, ctx.post).then(setLibrary, () => setLibrary([]));
  }, [tab, library, ctx]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const done = (img: ImageResponse) => {
    setResult(img);
    setAlt(img.alt);
  };

  const insert = async () => {
    if (!result) return;
    if (alt !== result.alt) await api.updateImage(ctx.ws, ctx.site, ctx.post, result.id, alt).catch(() => undefined);
    onInsert({ src: result.url, alt });
    onClose();
  };

  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-label="Add an image" onClick={onClose}>
      <div className="sheet img-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="row-between">
          <h2>Add an image{heading ? <small> · {heading}</small> : null}</h2>
          <button className="btn quiet small" onClick={onClose}>Close</button>
        </div>
        <div className="subtabs" role="tablist">
          {(["generate", "upload", "library"] as const).map((k) => (
            <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? "on" : ""} onClick={() => { setTab(k); setError(null); }}>
              {k === "generate" ? "Generate with AI" : k === "upload" ? "Upload" : "This article's images"}
            </button>
          ))}
        </div>

        {result ? (
          <div className="stack">
            <img className="img-preview" src={result.url} alt={alt} />
            <label className="field">
              <span>Alt text</span>
              <input value={alt} onChange={(e) => setAlt(e.target.value)} maxLength={300} placeholder="What the image shows" autoFocus />
              <small>Read aloud by screen readers and used by search engines.</small>
            </label>
            <div className="actions">
              <button className="btn" onClick={insert} disabled={!alt.trim()}>Insert image</button>
              <button className="btn quiet" onClick={() => setResult(null)}>Back</button>
            </div>
          </div>
        ) : tab === "generate" ? (
          <form
            className="stack"
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy(true);
              setError(null);
              try {
                done(await api.generateImage(ctx.ws, ctx.site, ctx.post, { purpose: "inline", section, prompt: prompt.trim() || undefined }));
                onUsed();
              } catch (err) {
                setError(errText(err, "Couldn't generate the image."));
              } finally {
                setBusy(false);
              }
            }}
          >
            <label className="field">
              <span>Description <em>(optional)</em></span>
              <textarea rows={3} value={prompt} onChange={(e) => setPrompt(e.target.value)} maxLength={1500} placeholder="Leave empty and AI will describe an image that fits this section, in the site's image style." />
            </label>
            {error && <p className="field-error" role="alert">{error}</p>}
            <div className="actions">
              <button className="btn" disabled={busy || outOfImages}>{busy ? "Drawing… about 10 seconds" : "Generate"}</button>
              {usage && <span className={outOfImages ? "usage out" : "usage"}>{Math.max(0, usage.imageLimit - usage.images)} AI images left today</span>}
            </div>
          </form>
        ) : tab === "upload" ? (
          <div className="stack">
            <label className="drop">
              <input
                type="file"
                accept={UPLOAD_TYPES.join(",")}
                onChange={async (e) => {
                  const f = e.target.files?.[0];
                  e.target.value = "";
                  if (!f) return;
                  const bad = checkFile(f);
                  if (bad) return setError(bad);
                  setBusy(true);
                  setError(null);
                  try {
                    done(await api.uploadImage(ctx.ws, ctx.site, ctx.post, f, "", "inline"));
                  } catch (err) {
                    setError(errText(err, "Couldn't upload the image."));
                  } finally {
                    setBusy(false);
                  }
                }}
              />
              <strong>{busy ? "Uploading…" : "Choose an image"}</strong>
              <small>JPEG, PNG, WebP or GIF, up to 8 MB</small>
            </label>
            {error && <p className="field-error" role="alert">{error}</p>}
          </div>
        ) : !library ? (
          <p className="muted">Loading…</p>
        ) : library.length === 0 ? (
          <p className="muted">No images in this article yet.</p>
        ) : (
          <ul className="img-grid">
            {library.map((img) => (
              <li key={img.id}>
                <button onClick={() => done(img)} title={img.alt || "Use this image"}>
                  <img src={img.url} alt={img.alt} loading="lazy" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
