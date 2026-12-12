/** Streaming text generation with Anthropic's Messages API. */

export const DEFAULT_MODEL = "claude-sonnet-5-5";

export interface GenerateOptions {
  apiKey: string;
  /** Defaults to Anthropic; can point at Cloudflare AI Gateway or a local fake. */
  baseUrl?: string;
  model?: string;
  system: string;
  prompt: string;
  maxTokens: number;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

export class LlmError extends Error {
  constructor(
    message: string,
    public status = 502,
  ) {
    super(message);
  }
}

/**
 * Calls Claude with streaming on and yields text as it arrives.
 * Returns token usage when the stream ends.
 */
export async function* streamText(opts: GenerateOptions, fetcher: typeof fetch = fetch): AsyncGenerator<string, Usage> {
  let res: Response;
  try {
    res = await fetcher(`${(opts.baseUrl || "https://api.anthropic.com").replace(/\/$/, "")}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": opts.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: opts.model || DEFAULT_MODEL,
        max_tokens: opts.maxTokens,
        system: opts.system,
        messages: [{ role: "user", content: opts.prompt }],
        stream: true,
      }),
    });
  } catch {
    throw new LlmError("Couldn't reach the AI service. Try again in a moment.");
  }
  if (!res.ok || !res.body) {
    const body = (await res.json().catch(() => ({}))) as { error?: { type?: string; message?: string } };
    if (res.status === 401) throw new LlmError("The AI service rejected FameSurge's API key. An admin needs to check LLM_API_KEY.", 503);
    if (res.status === 429 || res.status === 529) throw new LlmError("The AI service is busy. Try again in a minute.", 503);
    throw new LlmError(body.error?.message ? `AI service error: ${body.error.message}` : `AI service error (${res.status})`);
  }

  const usage: Usage = { inputTokens: 0, outputTokens: 0 };
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value;
    let cut: number;
    while ((cut = buf.indexOf("\n\n")) !== -1) {
      const block = buf.slice(0, cut);
      buf = buf.slice(cut + 2);
      const data = block
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .join("");
      if (!data) continue;
      let ev: {
        type?: string;
        delta?: { type?: string; text?: string };
        message?: { usage?: { input_tokens?: number; output_tokens?: number } };
        usage?: { output_tokens?: number };
        error?: { message?: string };
      };
      try {
        ev = JSON.parse(data);
      } catch {
        continue;
      }
      if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta" && ev.delta.text) yield ev.delta.text;
      else if (ev.type === "message_start") {
        usage.inputTokens = ev.message?.usage?.input_tokens ?? 0;
        usage.outputTokens = ev.message?.usage?.output_tokens ?? 0;
      } else if (ev.type === "message_delta" && ev.usage?.output_tokens !== undefined) usage.outputTokens = ev.usage.output_tokens;
      else if (ev.type === "error") throw new LlmError(`AI service error: ${ev.error?.message ?? "stream failed"}`);
    }
  }
  return usage;
}

/** The whole reply at once, for work that isn't streamed to a browser (title ideas, Autopilot drafts). */
export async function generateText(opts: GenerateOptions, fetcher: typeof fetch = fetch): Promise<{ text: string; usage: Usage }> {
  const gen = streamText(opts, fetcher);
  let text = "";
  for (;;) {
    const r = await gen.next();
    if (r.done) return { text, usage: r.value };
    text += r.value;
  }
}
