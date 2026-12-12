import { schema } from "@famesurge/db";
import type { Bindings, Db } from "../env";
import { newId } from "./crypto";
import { DEFAULT_MODEL, LlmError, streamText, type Usage } from "./llm";

/** FLUX.2 [klein] 9B: wide images, about 1.5 cents each. FLUX.1 [schnell] is cheaper but square only. */
export const DEFAULT_IMAGE_MODEL = "@cf/black-forest-labs/flux-2-klein-9b";

/** Featured images near the 1.91:1 social-card shape; images inside articles at 16:10. Multiples of 32. */
export const IMAGE_SIZES = { featured: { width: 1216, height: 640 }, inline: { width: 1024, height: 640 } } as const;

export type Kind = "image/jpeg" | "image/png" | "image/webp" | "image/gif";
const EXT: Record<Kind, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" };

/** Identifies an image by its first bytes, ignoring whatever type the browser claimed. SVG and others return null. */
export function sniffType(b: Uint8Array): Kind | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return "image/gif";
  if (b.length >= 12 && String.fromCharCode(...b.slice(0, 4)) === "RIFF" && String.fromCharCode(...b.slice(8, 12)) === "WEBP") return "image/webp";
  return null;
}

export const extFor = (t: Kind) => EXT[t];

/** Width and height from the file header, or null when the format variant isn't recognised. */
export function imageSize(b: Uint8Array, type: Kind): { width: number; height: number } | null {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  try {
    if (type === "image/png") return { width: dv.getUint32(16), height: dv.getUint32(20) };
    if (type === "image/gif") return { width: dv.getUint16(6, true), height: dv.getUint16(8, true) };
    if (type === "image/webp") {
      const chunk = String.fromCharCode(...b.slice(12, 16));
      if (chunk === "VP8X") return { width: 1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16)), height: 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16)) };
      if (chunk === "VP8 ") return { width: dv.getUint16(26, true) & 0x3fff, height: dv.getUint16(28, true) & 0x3fff };
      if (chunk === "VP8L") {
        const bits = dv.getUint32(21, true);
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
      }
      return null;
    }
    // JPEG: walk the segments to the first start-of-frame marker.
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return null;
      const marker = b[i + 1]!;
      const len = dv.getUint16(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: dv.getUint16(i + 7), height: dv.getUint16(i + 5) };
      }
      i += 2 + len;
    }
  } catch {
    /* truncated file */
  }
  return null;
}

export function mediaUrl(env: Bindings, key: string): string {
  const base = (env.CDN_URL || `${env.API_URL}/media`).replace(/\/$/, "");
  return `${base}/${key.split("/").map(encodeURIComponent).join("/")}`;
}

export function fileSlug(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .split("-")
      .slice(0, 8)
      .join("-")
      .slice(0, 60) || "image"
  );
}

// ---------------------------------------------------------------- the brief

export interface ImageBrief {
  prompt: string;
  alt: string;
  filename: string;
}

const DEFAULT_STYLE = "clean, natural-light editorial photography with a shallow depth of field";

/** Asks Claude for an image description, alt text and file name. Not streamed: the reply is short JSON. */
export async function writeImageBrief(
  env: Bindings,
  ctx: { siteName: string; niche: string | null; imageStyle?: string; title: string; keyword: string; excerpt: string; section?: string },
  fetcher: typeof fetch,
): Promise<{ brief: ImageBrief; usage: Usage }> {
  const style = ctx.imageStyle?.trim() || DEFAULT_STYLE;
  const system = `You are the art director for ${ctx.siteName}${ctx.niche ? `, a website about ${ctx.niche}` : ""}. You describe one image for an article so an image model can draw it.

The site's image style: ${style}.

Rules for the description:
- One clear scene that fits the article, in the site's style. Say what is in the frame, the setting, the light and the composition.
- No words, letters, numbers, signs, labels, logos, watermarks or brand names anywhere in the image.
- No real, identifiable people and no celebrities. Hands or people seen from behind are fine.
- Nothing graphic, unsafe or misleading.

Alt text: what the image shows, for someone who can't see it, in at most 125 characters. Don't start with "Image of".
File name: 3 to 6 lowercase words joined by hyphens, describing the image.

Reply with JSON only, exactly: {"prompt": "...", "alt": "...", "filename": "..."}`;
  const prompt = `Article title: ${ctx.title || "(untitled)"}
Target search: ${ctx.keyword}
${ctx.section ? `The image illustrates this part of the article:\n${ctx.section}` : `This is the article's featured image. Opening of the article:\n${ctx.excerpt || "(not written yet)"}`}`;

  let text = "";
  const gen = streamText({ apiKey: env.LLM_API_KEY!, model: env.LLM_MODEL, baseUrl: env.LLM_BASE_URL, system, prompt, maxTokens: 600 }, fetcher);
  let usage: Usage = { inputTokens: 0, outputTokens: 0 };
  for (;;) {
    const r = await gen.next();
    if (r.done) {
      usage = r.value;
      break;
    }
    text += r.value;
  }
  const json = /\{[\s\S]*\}/.exec(text)?.[0];
  let parsed: Partial<ImageBrief> = {};
  try {
    parsed = json ? (JSON.parse(json) as Partial<ImageBrief>) : {};
  } catch {
    /* handled below */
  }
  if (!parsed.prompt || typeof parsed.prompt !== "string") throw new LlmError("The AI didn't return an image description. Try again.");
  return {
    brief: {
      prompt: `${parsed.prompt.trim()} Style: ${style}. No text or logos.`,
      alt: String(parsed.alt ?? "").trim().slice(0, 300),
      filename: fileSlug(String(parsed.filename ?? parsed.alt ?? "image")),
    },
    usage,
  };
}

// ---------------------------------------------------------------- drawing

/** A flat 1024x576 PNG in the brand green, for local development without Workers AI. */
const PLACEHOLDER_PNG =
  "iVBORw0KGgoAAAANSUhEUgAABAAAAAJACAIAAACc94OCAAAJ8UlEQVR42u3XMQ0AAAgEsXeCH6zgf0cHoUkV3HapaQAA4IlIAAAABgAAADAAAACAAQAAAAwAAABgAAAAAAMAAAAYAAAAwAAAAAAGAAAAMAAAAIABAAAAAwAAABgAAADAAAAAAAYAAAAwAAAAgAEAAAAMAAAAYAAAAAADAAAAGAAAAMAAAACAAQAAAAwAAABgAAAAAAMAAAAYAAAAwAAAAAAGAAAAMAAAAIABAAAADAAAAGAAAADAAAAAAAYAAAAwAAAAgAEAAAAMAAAAYAAAAAADAAAAGAAAAMAAAAAABgAAADAAAABgAAAAAAMAAAAYAAAAwAAAAAAGAAAAMAAAAIABAAAADAAAAGAAAAAAAwAAABgAAADAAAAAgAEAAAAMAAAAYAAAAAADAAAAGAAAAMAAAAAABgAAADAAAACAAQAAAAwAAABgAAAAwAAAAAAGAAAAMAAAAIABAAAADAAAAGAAAAAAAwAAABgAAADAAAAAAAYAAAAwAAAAYAAAAAADAAAAGAAAAMAAAAAABgAAADAAAACAAQAAAAwAAABgAAAAAAMAAAAYAAAAMAAAAIABAAAADAAAAGAAAAAAAwAAABgAAADAAAAAAAYAAAAwAAAAgAEAAAAMAAAAGAAVAADAAAAAAAYAAAAwAAAAgAEAAAAMAAAAYAAAAAADAAAAGAAAAMAAAAAABgAAADAAAABgAAAAAAMAAAAYAAAAwAAAAAAGAAAAMAAAAIABAAAADAAAAGAAAAAAAwAAABgAAAAwAAAAgAEAAAAMAAAAYAAAAAADAAAAGAAAAMAAAAAABgAAADAAAACAAQAAAAwAAAAYAAAAwAAAAAAGAAAAMAAAAIABAAAADAAAAGAAAAAAAwAAABgAAADAAAAAAAYAAAAMAAAAYAAAAAADAAAAGAAAAMAAAAAABgAAADAAAACAAQAAAAwAAABgAAAAAAMAAAAYAAAAMAAAAIABAAAADAAAAGAAAAAAAwAAABgAAADAAAAAAAYAAAAwAAAAgAEAAAAMAAAAGAAAAMAAAAAABgAAADAAAACAAQAAAAwAAABgAAAAAAMAAAAYAAAAwAAAAAAGAAAADAAAAGAAAAAAAwAAABgAAADAAAAAAAYAAAAwAAAAgAEAAAAMAAAAYAAAAAADAAAABgAAADAAAACAAQAAAAwAAABgAAAAAAMAAAAYAAAAwAAAAAAGAAAAMAAAAIABAAAAA6ACAAAYAAAAwAAAAAAGAAAAMAAAAIABAAAADAAAAGAAAAAAAwAAABgAAADAAAAAAAYAAAAMAAAAYAAAAAADAAAAGAAAAMAAAAAABgAAADAAAACAAQAAAAwAAABgAAAAAAMAAAAGAAAAMAAAAIABAAAADAAAAGAAAAAAAwAAABgAAADAAAAAAAYAAAAwAAAAgAEAAAADAAAAGAAAAMAAAAAABgAAADAAAACAAQAAAAwAAABgAAAAAAMAAAAYAAAAwAAAAIABAAAADAAAAGAAAAAAAwAAABgAAADAAAAAAAYAAAAwAAAAgAEAAAAMAAAAYAAAAMAASAAAAAYAAAAwAAAAgAEAAAAMAAAAYAAAAAADAAAAGAAAAMAAAAAABgAAADAAAACAAQAAAAMAAAAYAAAAwAAAAAAGAAAAMAAAAIABAAAADAAAAGAAAAAAAwAAABgAAADAAAAAgAEAAAAMAAAAYAAAAAADAAAAGAAAAMAAAAAABgAAADAAAACAAQAAAAwAAABgAAAAwAAAAAAGAAAAMAAAAIABAAAADAAAAGAAAAAAAwAAABgAAADAAAAAAAYAAAAwAAAAYAAAAAADAAAAGAAAAMAAAAAABgAAADAAAACAAQAAAAwAAABgAAAAAAMAAAAYAAAAwAAAAIABAAAADAAAAGAAAAAAAwAAABgAAADAAAAAAAYAAAAwAAAAgAEAAAAMAAAAYAAAAMAAAAAABgAAADAAAACAAQAAAAwAAABgAAAAAAMAAAAYAAAAwAAAAAAGAAAAMAAAAGAAAAAAAwAAABgAAADAAAAAAAYAAAAwAAAAgAEAAAAMAAAAYAAAAAADAAAAGAAAADAAAACAAQAAAAwAAABgAAAAAAMAAAAYAAAAwAAAAAAGAAAAMAAAAIABAAAADAAAABgAFQAAwAAAAAAGAAAAMAAAAIABAAAADAAAAGAAAAAAAwAAABgAAADAAAAAAAYAAAAwAAAAYAAAAAADAAAAGAAAAMAAAAAABgAAADAAAACAAQAAAAwAAABgAAAAAAMAAAAYAAAAMAAAAIABAAAADAAAAGAAAAAAAwAAABgAAADAAAAAAAYAAAAwAAAAgAEAAAAMAAAAGAAAAMAAAAAABgAAADAAAACAAQAAAAwAAABgAAAAAAMAAAAYAAAAwAAAAAAGAAAADAAAAGAAAAAAAwAAABgAAADAAAAAAAYAAAAwAAAAgAEAAAAMAAAAYAAAAAADAAAAGAAAADAAAACAAQAAAAwAAABgAAAAAAMAAAAYAAAAwAAAAAAGAAAAMAAAAIABAAAADAAAABgAAADAAAAAAAYAAAAwAAAAgAEAAAAMAAAAYAAAAAADAAAAGAAAAMAAAAAABgAAAAwAAABgAAAAAAMAAAAYAAAAwAAAAAAGAAAAMAAAAIABAAAADAAAAGAAAAAAAwAAAAYAAAAwAAAAgAEAAAAMAAAAYAAAAAADAAAAGAAAAMAAAAAABgAAADAAAACAAQAAAAOgAgAAGAAAAMAAAAAABgAAADAAAACAAQAAAAwAAABgAAAAAAMAAAAYAAAAwAAAAAAGAAAADAAAAGAAAAAAAwAAABgAAADAAAAAAAYAAAAwAAAAgAEAAAAMAAAAYAAAAAADAAAABgAAADAAAACAAQAAAAwAAABgAAAAAAMAAAAYAAAAwAAAAAAGAAAAMAAAAIABAAAAAwAAABgAAADAAAAAAAYAAAAwAAAAgAEAAAAMAAAAYAAAAAADAAAAGAAAAMAAAACAAQAAAAwAAABgAAAAAAMAAAAYAAAAwAAAAAAGAAAAMAAAAIABAAAADAAAAGAAAADAAEgAAAAGAAAAMAAAAIABAAAADAAAAGAAAAAAAwAAABgAAADAAAAAAAYAAAAwAAAAgAEAAAADAAAAGAAAAMAAAAAABgAAADAAAACAAQAAAAwAAABgAAAAAAMAAAAYAAAAwAAAAIABAAAADAAAAGAAAAAAAwAAABgAAADAAAAAAAYAAAAwAAAAgAEAAAAMAAAAYAAAAMAAAAAABgAAADAAAACAAQAAAAwAAABgAAAAAAMAAAAYAAAAwAAAAAAGAAAAMAAAAGAAAAAAAwAAABgAAADAAAAAAAYAAAAwAAAAgAEAAAAMAAAAYAAAAAADAAAAGAAAAMAAAACAAQAAAAwAAABw2wIuEG/NT8xJvgAAAABJRU5ErkJggg==";

export class ImageGenError extends Error {}

/** Draws the image with Workers AI. Returns JPEG or PNG bytes. */
/** Google's Nano Banana line through the Gemini API. About 4 cents an image; better at lettering inside images. */
export const DEFAULT_GEMINI_IMAGE_MODEL = "gemini-nano-banana-2.1";
const GEMINI_ASPECT = { featured: "16:9", inline: "3:2" } as const;

const fromBase64 = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

/** Finds the first base64 image in a Gemini response: Interactions API (output_image or steps) or generateContent (inlineData). */
export function geminiImageData(body: unknown): string | null {
  const b = body as Record<string, any> | null;
  if (!b || typeof b !== "object") return null;
  if (typeof b.output_image?.data === "string") return b.output_image.data;
  for (const step of Array.isArray(b.steps) ? b.steps : []) {
    for (const block of Array.isArray(step?.content) ? step.content : []) {
      if (block?.type === "image" && typeof block.data === "string") return block.data;
    }
  }
  for (const cand of Array.isArray(b.candidates) ? b.candidates : []) {
    for (const part of cand?.content?.parts ?? []) {
      const d = part?.inlineData?.data ?? part?.inline_data?.data;
      if (typeof d === "string") return d;
    }
  }
  return null;
}

async function drawWithGemini(env: Bindings, prompt: string, purpose: keyof typeof IMAGE_SIZES, fetcher: typeof fetch): Promise<Uint8Array> {
  let res: Response;
  try {
    res = await fetcher(`${env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com/v1beta"}/interactions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY ?? "" },
      body: JSON.stringify({
        model: env.GEMINI_IMAGE_MODEL || DEFAULT_GEMINI_IMAGE_MODEL,
        input: prompt.slice(0, 4000),
        response_format: { type: "image", mime_type: "image/jpeg", aspect_ratio: GEMINI_ASPECT[purpose], image_size: "1K" },
      }),
      signal: AbortSignal.timeout(90_000),
    });
  } catch (err) {
    console.error("gemini image request failed", err);
    throw new ImageGenError("The image service didn't respond. Try again in a moment.");
  }
  if (!res.ok) {
    console.error("gemini image error", res.status, (await res.text()).slice(0, 500));
    if (res.status === 429) throw new ImageGenError("The image service is busy. Try again in a minute.");
    if (res.status === 400) throw new ImageGenError("The image service turned down this description. Try a different one.");
    throw new ImageGenError("The image service didn't respond. Try again in a moment.");
  }
  const data = geminiImageData(await res.json().catch(() => null));
  if (!data) throw new ImageGenError("The image service returned no image. Try a different description.");
  return fromBase64(data);
}

export async function drawImage(
  env: Bindings,
  prompt: string,
  purpose: keyof typeof IMAGE_SIZES = "featured",
  fetcher: typeof fetch = (...a) => fetch(...a),
): Promise<Uint8Array> {
  if (env.IMAGE_PROVIDER === "placeholder") return fromBase64(PLACEHOLDER_PNG);
  // Gemini when chosen and its key is set; otherwise Workers AI, so a missing key never stops images.
  if (env.IMAGE_PROVIDER === "gemini" && env.GEMINI_API_KEY) return drawWithGemini(env, prompt, purpose, fetcher);
  if (!env.AI) throw new ImageGenError("Image generation isn't set up: the Workers AI binding is missing.");
  const model = env.IMAGE_MODEL || DEFAULT_IMAGE_MODEL;
  const size = IMAGE_SIZES[purpose];
  let out: { image?: string };
  try {
    if (model.includes("flux-2")) {
      // FLUX.2 models take a multipart form. Steps are fixed by the model.
      const form = new FormData();
      form.append("prompt", prompt.slice(0, 2048));
      form.append("width", String(size.width));
      form.append("height", String(size.height));
      const encoded = new Response(form);
      out = (await env.AI.run(model as Parameters<Ai["run"]>[0], {
        multipart: { body: encoded.body, contentType: encoded.headers.get("content-type") ?? "multipart/form-data" },
      } as never)) as { image?: string };
    } else {
      // FLUX.1 [schnell] and similar: JSON input, square output.
      out = (await env.AI.run(model as Parameters<Ai["run"]>[0], { prompt: prompt.slice(0, 2048), steps: 6 } as never)) as { image?: string };
    }
  } catch (err) {
    console.error("workers ai image failed", err);
    throw new ImageGenError("The image service didn't respond. Try again in a moment.");
  }
  if (!out?.image) throw new ImageGenError("The image service returned nothing. Try a different description.");
  return fromBase64(out.image);
}

// ---------------------------------------------------------------- image SEO

/** WebP at most 1600 px wide, if the Images binding is set up and the result is smaller. Never throws. */
export async function optimizeImage(env: Bindings, bytes: Uint8Array, type: Kind): Promise<{ bytes: Uint8Array; type: Kind }> {
  if (!env.IMAGE_TOOLS || (type !== "image/jpeg" && type !== "image/png")) return { bytes, type };
  try {
    const out = await env.IMAGE_TOOLS.input(new Blob([bytes as Uint8Array<ArrayBuffer>]).stream())
      .transform({ width: 1600, fit: "scale-down" })
      .output({ format: "image/webp", quality: 82 });
    const webp = new Uint8Array(await out.response().arrayBuffer());
    return webp.byteLength > 0 && webp.byteLength < bytes.byteLength ? { bytes: webp, type: "image/webp" as const } : { bytes, type };
  } catch (err) {
    console.error("image optimization failed", err);
    return { bytes, type };
  }
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Alt text written by Claude from the image itself. */
export async function describeImage(
  env: Bindings,
  bytes: Uint8Array,
  contentType: string,
  ctx: { title: string; keyword: string },
  fetcher: typeof fetch,
): Promise<{ alt: string; usage: Usage }> {
  let res: Response;
  try {
    res = await fetcher(`${(env.LLM_BASE_URL || "https://api.anthropic.com").replace(/\/$/, "")}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": env.LLM_API_KEY!, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: env.LLM_MODEL || DEFAULT_MODEL,
        max_tokens: 200,
        system:
          "You write alt text for images on websites. Describe what the image shows for someone who can't see it, in one sentence of at most 125 characters. Be specific and plain. Don't start with \"Image of\" or \"Picture of\". Mention the article's topic only if the image actually shows it. Reply with the alt text only.",
        messages: [
          {
            role: "user",
            content: [
              { type: "image", source: { type: "base64", media_type: contentType, data: toBase64(bytes) } },
              { type: "text", text: `Article: ${ctx.title || "(untitled)"} (about "${ctx.keyword}"). Write the alt text.` },
            ],
          },
        ],
      }),
    });
  } catch {
    throw new LlmError("Couldn't reach the AI service. Try again in a moment.");
  }
  if (!res.ok) {
    if (res.status === 429 || res.status === 529) throw new LlmError("The AI service is busy. Try again in a minute.", 503);
    throw new LlmError(`AI service error (${res.status})`);
  }
  const data = (await res.json()) as { content?: Array<{ type: string; text?: string }>; usage?: { input_tokens?: number; output_tokens?: number } };
  const alt = (data.content ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join("").trim().replace(/^["']|["']$/g, "").slice(0, 160);
  if (!alt) throw new LlmError("The AI didn't describe the image. Try again.");
  return { alt, usage: { inputTokens: data.usage?.input_tokens ?? 0, outputTokens: data.usage?.output_tokens ?? 0 } };
}

export class ImageTypeError extends Error {}

/** Optimizes, stores in R2 and records an image. Used by uploads, generation and Autopilot. */
export async function saveImage(
  env: Bindings,
  db: Db,
  x: { workspaceId: string; siteId: string; postId: string; bytes: Uint8Array; filename: string; alt: string; prompt: string; source: "ai" | "upload"; createdBy: string | null },
) {
  const sniffed = sniffType(x.bytes);
  if (!sniffed) throw new ImageTypeError("That file isn't a JPEG, PNG, WebP or GIF image.");
  const optimized = await optimizeImage(env, x.bytes, sniffed);
  const id = newId();
  const key = `${x.workspaceId}/${x.siteId}/${id.slice(0, 8)}-${fileSlug(x.filename)}.${extFor(optimized.type)}`;
  await env.IMAGES.put(key, optimized.bytes, { httpMetadata: { contentType: optimized.type, cacheControl: "public, max-age=31536000, immutable" } });
  const size = imageSize(optimized.bytes, optimized.type);
  const row: typeof schema.images.$inferSelect = {
    id,
    workspaceId: x.workspaceId,
    siteId: x.siteId,
    postId: x.postId,
    key,
    contentType: optimized.type,
    bytes: optimized.bytes.byteLength,
    width: size?.width ?? null,
    height: size?.height ?? null,
    alt: x.alt,
    prompt: x.prompt,
    source: x.source,
    createdBy: x.createdBy,
    createdAt: Date.now(),
  };
  await db.insert(schema.images).values(row);
  return row;
}
