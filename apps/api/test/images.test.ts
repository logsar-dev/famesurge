import { describe, expect, it } from "vitest";
import { schema } from "@famesurge/db";
import type { ImageResponse, PostResponse } from "@famesurge/shared";
import { setup } from "./helpers";
import { DAILY_IMAGE_LIMIT, today } from "../src/lib/usage";
import { geminiImageData, imageSize, sniffType } from "../src/lib/images";

const json = (d: unknown) => JSON.stringify(d);

/** The header of a 768x512 JPEG: enough for type and size detection. */
const JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x00, 0x03, 0x00, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9,
]);
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const PNG_16x9 = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAABAAAAAJCAIAAAC0SDtlAAAAFklEQVR4nGOQl878TxJmGNUwqmEwaQAAU0WZ3/S9ZBkAAAAASUVORK5CYII="),
  (c) => c.charCodeAt(0),
);

function fakeServices(opts: { aiFails?: boolean; geminiStatus?: number } = {}) {
  const claude: Array<{ system: string; prompt: string }> = [];
  const gemini: Array<{ key: string | null; body: Record<string, any> }> = [];
  const drawn: string[] = [];
  const sizes: Array<{ model: string; width: string | null; height: string | null }> = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes("generativelanguage")) {
      gemini.push({ key: new Headers(init?.headers).get("x-goog-api-key"), body: JSON.parse(String(init?.body)) });
      if (opts.geminiStatus) return new Response("{}", { status: opts.geminiStatus });
      return Response.json({ id: "int_1", status: "completed", steps: [{ type: "model_output", content: [{ type: "image", mime_type: "image/jpeg", data: b64(JPEG) }] }] });
    }
    if (!String(input).includes("anthropic")) return new Response("no", { status: 500 });
    const body = JSON.parse(String(init?.body)) as { system: string; messages: Array<{ content: string }> };
    claude.push({ system: body.system, prompt: body.messages[0]!.content });
    const reply = 'Here you go: {"prompt": "A snake plant being lifted from a terracotta pot on a wooden table", "alt": "Snake plant lifted out of its pot, roots visible", "filename": "Snake Plant Repotting Roots!"}';
    const events = [
      { type: "message_start", message: { usage: { input_tokens: 200, output_tokens: 1 } } },
      { type: "content_block_delta", delta: { type: "text_delta", text: reply } },
      { type: "message_delta", usage: { output_tokens: 60 } },
    ];
    return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""));
  }) as typeof fetch;
  const ai = {
    run: async (model: string, input: { prompt?: string; multipart?: { body: ReadableStream; contentType: string } }) => {
      if (input.multipart) {
        const form = await new Response(input.multipart.body, { headers: { "content-type": input.multipart.contentType } }).formData();
        drawn.push(String(form.get("prompt")));
        sizes.push({ model, width: form.get("width") as string | null, height: form.get("height") as string | null });
      } else drawn.push(input.prompt ?? "");
      if (opts.aiFails) throw new Error("capacity");
      return { image: b64(JPEG) };
    },
  } as unknown as Ai;
  return { fetcher, ai, claude, drawn, sizes, gemini };
}

async function withPost(services = fakeServices()) {
  const t = setup(services.fetcher);
  t.env.LLM_API_KEY = "sk-test";
  t.env.AI = services.ai;
  const owner = await t.signIn("owner@x.com");
  const ws = (await (await t.request("/workspaces", { method: "POST", cookie: owner.cookie, body: json({ name: "Acme" }) })).json()) as { id: string };
  const site = (await (
    await t.request(`/workspaces/${ws.id}/sites`, {
      method: "POST",
      cookie: owner.cookie,
      body: json({ name: "Green Thumb", url: "https://greenthumb.ng", voiceProfile: { imageStyle: "soft watercolour illustration" } }),
    })
  ).json()) as { id: string };
  const posts = `/workspaces/${ws.id}/sites/${site.id}/posts`;
  const post = (await (await t.request(posts, { method: "POST", cookie: owner.cookie, body: json({ brief: { keyword: "repot snake plant" }, title: "Repotting" }) })).json()) as PostResponse;
  const base = `${posts}/${post.id}`;
  return { ...t, services, owner, ws, site, post, base, posts };
}

function upload(file: Blob, name: string, extra: Record<string, string> = {}) {
  const fd = new FormData();
  fd.set("file", new File([file], name));
  for (const [k, v] of Object.entries(extra)) fd.set(k, v);
  return fd;
}

describe("image files", () => {
  it("recognises formats by their bytes and reads sizes", () => {
    expect(sniffType(JPEG)).toBe("image/jpeg");
    expect(imageSize(JPEG, "image/jpeg")).toEqual({ width: 768, height: 512 });
    expect(sniffType(PNG_16x9)).toBe("image/png");
    expect(imageSize(PNG_16x9, "image/png")).toEqual({ width: 16, height: 9 });
    expect(sniffType(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'))).toBeNull();
  });
});

describe("generating images", () => {
  it("writes a brief with Claude, draws it, stores it, and sets the featured image", async () => {
    const t = await withPost();
    const res = await t.request(`${t.base}/images/generate`, { method: "POST", cookie: t.owner.cookie, body: json({ purpose: "featured" }) });
    expect(res.status).toBe(201);
    const img = (await res.json()) as ImageResponse;
    expect(img).toMatchObject({ alt: "Snake plant lifted out of its pot, roots visible", source: "ai", width: 768, height: 512 });
    expect(img.url).toMatch(/^http:\/\/localhost:8787\/media\/.+\/.+\/[0-9a-f]{8}-snake-plant-repotting-roots\.jpg$/);

    expect(t.services.claude[0]!.system).toContain("soft watercolour illustration");
    expect(t.services.claude[0]!.system).toContain("No words, letters");
    expect(t.services.drawn[0]).toContain("No text or logos");
    expect(t.services.sizes[0]).toEqual({ model: "@cf/black-forest-labs/flux-2-klein-9b", width: "1216", height: "640" });
    expect([...t.objects.values()][0]!.contentType).toBe("image/jpeg");

    const post = (await (await t.request(t.base, { cookie: t.owner.cookie })).json()) as PostResponse;
    expect(post.featuredImage?.id).toBe(img.id);
    const [u] = await t.db.select().from(schema.aiUsage);
    expect(u).toMatchObject({ day: today(), images: 1, generations: 0, inputTokens: 200, outputTokens: 60 });
  });

  it("uses the writer's own description without calling Claude", async () => {
    const t = await withPost();
    const res = await t.request(`${t.base}/images/generate`, {
      method: "POST",
      cookie: t.owner.cookie,
      body: json({ purpose: "inline", prompt: "Close-up of gritty cactus soil in a trowel" }),
    });
    expect(res.status).toBe(201);
    expect(t.services.claude).toHaveLength(0);
    expect(t.services.drawn[0]).toBe("Close-up of gritty cactus soil in a trowel");
    expect(t.services.sizes[0]).toMatchObject({ width: "1024", height: "640" });
    const post = (await (await t.request(t.base, { cookie: t.owner.cookie })).json()) as PostResponse;
    expect(post.featuredImage).toBeNull();
  });

  it("still supports square FLUX.1 models through IMAGE_MODEL", async () => {
    const t = await withPost();
    t.env.IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";
    expect((await t.request(`${t.base}/images/generate`, { method: "POST", cookie: t.owner.cookie, body: json({ purpose: "featured" }) })).status).toBe(201);
    expect(t.services.sizes).toHaveLength(0);
    expect(t.services.drawn).toHaveLength(1);
  });

  it("draws with the Gemini API when chosen and keyed", async () => {
    const t = await withPost();
    t.env.IMAGE_PROVIDER = "gemini";
    t.env.GEMINI_API_KEY = "gm-test";
    const res = await t.request(`${t.base}/images/generate`, { method: "POST", cookie: t.owner.cookie, body: json({ purpose: "featured" }) });
    expect(res.status).toBe(201);
    expect(t.services.drawn).toHaveLength(0);
    expect(t.services.gemini).toHaveLength(1);
    expect(t.services.gemini[0]!.key).toBe("gm-test");
    expect(t.services.gemini[0]!.body).toMatchObject({ model: "gemini-nano-banana-2.1", response_format: { type: "image", aspect_ratio: "16:9" } });
    expect(t.services.gemini[0]!.body.input).toContain("snake plant");
    const img = (await res.json()) as ImageResponse;
    expect(img).toMatchObject({ width: 768, height: 512 });
  });

  it("falls back to Workers AI while no Gemini key is set", async () => {
    const t = await withPost();
    t.env.IMAGE_PROVIDER = "gemini";
    expect((await t.request(`${t.base}/images/generate`, { method: "POST", cookie: t.owner.cookie, body: json({ purpose: "inline", prompt: "Close-up of gritty cactus soil" }) })).status).toBe(201);
    expect(t.services.gemini).toHaveLength(0);
    expect(t.services.drawn).toEqual(["Close-up of gritty cactus soil"]);
  });

  it("reports Gemini errors plainly and refunds the allowance", async () => {
    const t = await withPost(fakeServices({ geminiStatus: 429 }));
    t.env.IMAGE_PROVIDER = "gemini";
    t.env.GEMINI_API_KEY = "gm-test";
    const res = await t.request(`${t.base}/images/generate`, { method: "POST", cookie: t.owner.cookie, body: json({ purpose: "featured" }) });
    expect(res.status).toBe(502);
    expect(JSON.stringify(await res.json())).toContain("busy");
    const [u] = await t.db.select().from(schema.aiUsage);
    expect(u!.images).toBe(0);
  });

  it("reads images from every Gemini response shape", () => {
    expect(geminiImageData({ output_image: { data: "AAA" } })).toBe("AAA");
    expect(geminiImageData({ candidates: [{ content: { parts: [{ text: "hi" }, { inlineData: { data: "BBB" } }] } }] })).toBe("BBB");
    expect(geminiImageData({ steps: [{ type: "thought" }] })).toBeNull();
    expect(geminiImageData(null)).toBeNull();
  });

  it("gives the image back to the daily allowance when drawing fails", async () => {
    const t = await withPost(fakeServices({ aiFails: true }));
    const res = await t.request(`${t.base}/images/generate`, { method: "POST", cookie: t.owner.cookie, body: json({ purpose: "featured" }) });
    expect(res.status).toBe(502);
    const [u] = await t.db.select().from(schema.aiUsage);
    expect(u!.images).toBe(0);
    expect(t.objects.size).toBe(0);
  });

  it("enforces the daily image limit", async () => {
    const t = await withPost();
    await t.db.insert(schema.aiUsage).values({ workspaceId: t.ws.id, day: today(), images: DAILY_IMAGE_LIMIT });
    expect((await t.request(`${t.base}/images/generate`, { method: "POST", cookie: t.owner.cookie, body: json({ purpose: "featured" }) })).status).toBe(429);
  });

  it("viewers can't generate or upload", async () => {
    const t = await withPost();
    const viewer = await t.signIn("viewer@x.com");
    await t.request(`/workspaces/${t.ws.id}/members`, { method: "POST", cookie: t.owner.cookie, body: json({ email: "viewer@x.com", role: "viewer" }) });
    expect((await t.request(`${t.base}/images/generate`, { method: "POST", cookie: viewer.cookie, body: json({ purpose: "featured" }) })).status).toBe(403);
    expect((await t.request(`${t.base}/images/upload`, { method: "POST", cookie: viewer.cookie, body: upload(new Blob([PNG_16x9]), "a.png") })).status).toBe(403);
  });
});

describe("uploads, serving and deleting", () => {
  it("accepts a real image, serves it from /media with safe headers", async () => {
    const t = await withPost();
    const res = await t.request(`${t.base}/images/upload`, { method: "POST", cookie: t.owner.cookie, body: upload(new Blob([PNG_16x9]), "My Photo.PNG", { alt: "Roots", purpose: "featured" }) });
    expect(res.status).toBe(201);
    const img = (await res.json()) as ImageResponse;
    expect(img).toMatchObject({ alt: "Roots", source: "upload", width: 16, height: 9 });
    const path = new URL(img.url).pathname;
    const served = await t.request(path);
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("image/png");
    expect(served.headers.get("x-content-type-options")).toBe("nosniff");
    expect(served.headers.get("content-security-policy")).toContain("sandbox");
    expect(served.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(PNG_16x9);
    expect((await t.request("/media/..%2F..%2Fetc%2Fpasswd")).status).toBe(404);
    expect((await t.request("/media/a/b/missing.png")).status).toBe(404);
  });

  it("refuses files that aren't images, whatever their name", async () => {
    const t = await withPost();
    const svg = new Blob(['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'], { type: "image/png" });
    const res = await t.request(`${t.base}/images/upload`, { method: "POST", cookie: t.owner.cookie, body: upload(svg, "pretty.png") });
    expect(res.status).toBe(400);
    expect(t.objects.size).toBe(0);
  });

  it("refuses files over 8 MB", async () => {
    const t = await withPost();
    const big = new Uint8Array(8 * 1024 * 1024 + 10);
    big.set(PNG_16x9);
    const res = await t.request(`${t.base}/images/upload`, { method: "POST", cookie: t.owner.cookie, body: upload(new Blob([big]), "big.png") });
    expect(res.status).toBe(413);
  });

  it("updates alt text; deleting the featured image clears it and removes the file", async () => {
    const t = await withPost();
    const img = (await (await t.request(`${t.base}/images/generate`, { method: "POST", cookie: t.owner.cookie, body: json({ purpose: "featured" }) })).json()) as ImageResponse;
    const patched = (await (await t.request(`${t.base}/images/${img.id}`, { method: "PATCH", cookie: t.owner.cookie, body: json({ alt: "New alt" }) })).json()) as ImageResponse;
    expect(patched.alt).toBe("New alt");
    expect((await t.request(`${t.base}/images/${img.id}`, { method: "DELETE", cookie: t.owner.cookie })).status).toBe(200);
    expect(t.objects.size).toBe(0);
    const post = (await (await t.request(t.base, { cookie: t.owner.cookie })).json()) as PostResponse;
    expect(post.featuredImage).toBeNull();
  });

  it("deleting a post or site removes its image files", async () => {
    const t = await withPost();
    await t.request(`${t.base}/images/generate`, { method: "POST", cookie: t.owner.cookie, body: json({ purpose: "featured" }) });
    expect(t.objects.size).toBe(1);
    await t.request(t.base, { method: "DELETE", cookie: t.owner.cookie });
    expect(t.objects.size).toBe(0);

    const p2 = (await (await t.request(t.posts, { method: "POST", cookie: t.owner.cookie, body: json({ brief: { keyword: "x y" } }) })).json()) as PostResponse;
    await t.request(`${t.posts}/${p2.id}/images/upload`, { method: "POST", cookie: t.owner.cookie, body: upload(new Blob([PNG_16x9]), "a.png") });
    expect(t.objects.size).toBe(1);
    await t.request(`/workspaces/${t.ws.id}/sites/${t.site.id}`, { method: "DELETE", cookie: t.owner.cookie });
    expect(t.objects.size).toBe(0);
  });

  it("only accepts a featured image from the same site", async () => {
    const t = await withPost();
    const other = (await (await t.request(`/workspaces/${t.ws.id}/sites`, { method: "POST", cookie: t.owner.cookie, body: json({ name: "B", url: "https://b.com" }) })).json()) as { id: string };
    const op = (await (await t.request(`/workspaces/${t.ws.id}/sites/${other.id}/posts`, { method: "POST", cookie: t.owner.cookie, body: json({ brief: { keyword: "b b" } }) })).json()) as PostResponse;
    const img = (await (
      await t.request(`/workspaces/${t.ws.id}/sites/${other.id}/posts/${op.id}/images/upload`, { method: "POST", cookie: t.owner.cookie, body: upload(new Blob([PNG_16x9]), "a.png") })
    ).json()) as ImageResponse;
    expect((await t.request(t.base, { method: "PATCH", cookie: t.owner.cookie, body: json({ featuredImageId: img.id }) })).status).toBe(400);
  });
});
