import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import type { schema } from "@famesurge/db";
import type { Role } from "@famesurge/shared";

export interface Bindings {
  DB: D1Database;
  APP_URL: string;
  API_URL: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  TOKEN_ENCRYPTION_KEY: string;
  SESSION_SECRET: string;
  COOKIE_SECURE: string;
  LLM_API_KEY?: string;
  /** Anthropic model id; defaults to DEFAULT_MODEL in lib/llm.ts. */
  LLM_MODEL?: string;
  /** Optional: send AI requests through Cloudflare AI Gateway instead of straight to Anthropic. */
  LLM_BASE_URL?: string;
  GSC_QUEUE: Queue<SyncMessage>;
  /** Webhook and WordPress deliveries. */
  DELIVERY_QUEUE: Queue<{ deliveryId: string }>;
  /** Optional Workers rate limiter for the Content API (600 requests a minute per key). */
  RATE_LIMITER?: RateLimit;
  /** Article images. */
  IMAGES: R2Bucket;
  /** Workers AI, for drawing images. */
  AI?: Ai;
  /** Workers AI model id for images; defaults to FLUX.2 [klein] 9B. */
  IMAGE_MODEL?: string;
  /** Who draws images: unset = Workers AI, "gemini" = Gemini API, "placeholder" = a flat image (local development). */
  IMAGE_PROVIDER?: string;
  /** Gemini API key (secret), needed when IMAGE_PROVIDER is "gemini". */
  GEMINI_API_KEY?: string;
  /** Gemini image model; defaults to Nano Banana. */
  GEMINI_IMAGE_MODEL?: string;
  /** Override for the Gemini API base URL (tests). */
  GEMINI_BASE_URL?: string;
  /** Public base URL for images; defaults to API_URL + "/media". */
  CDN_URL?: string;
  /** DataForSEO API login and password (secrets), for rank tracking. */
  DATAFORSEO_LOGIN?: string;
  DATAFORSEO_PASSWORD?: string;
  /** How many Google results to check per search (10–100). Deeper costs more. */
  RANK_DEPTH?: string;
  /** "true" also fetches AI Overviews that Google loads late (one extra results page per check). */
  AIO_ASYNC?: string;
  /** Optional JSON map of AI engine to model name, e.g. {"chat_gpt":"gpt-4.1-mini"}. */
  AI_ENGINE_MODELS?: string;
  /** Cloudflare Images binding: converts uploads and generated images to WebP. Optional. */
  IMAGE_TOOLS?: ImagesBinding;
  /** Cloudflare Email Service binding for sign-in links, invites and alerts. */
  EMAIL?: EmailSender;
  /** Sender, e.g. "FameSurge <no-reply@mail.famesurge.com>". */
  EMAIL_FROM?: string;
  /** Rate limiter for sign-in and invite emails (per IP). */
  AUTH_LIMITER?: RateLimit;
}

/** The part of Cloudflare's send_email binding that FameSurge uses. */
export interface EmailSender {
  send(message: {
    to: string | { email: string; name?: string };
    from: string | { email: string; name?: string };
    subject: string;
    text: string;
    html?: string;
    replyTo?: string;
  }): Promise<{ messageId: string }>;
}

/** One Search Console day to fetch for one site, or (with health) the nightly health check for a site. */
export interface SyncMessage {
  siteId: string;
  date: string; // YYYY-MM-DD
  health?: true;
  /** Check this competitor's sitemap and watched pages. */
  competitorId?: string;
  /** Write the Autopilot article for this slot. */
  autopilot?: true;
  slotAt?: number;
  /** Ask the AI assistants this AI-visibility question. */
  aiPromptId?: string;
  /** Only this engine (one message per question per engine). */
  aiEngine?: string;
  /** Check that this Link Exchange link is on the page. */
  linkId?: string;
}

/** Works with D1 in production and better-sqlite3 in tests. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Db = BaseSQLiteDatabase<"sync" | "async", any, typeof schema>;

export interface AuthedUser {
  id: string;
  email: string;
  name: string | null;
  avatarUrl: string | null;
}

export interface Variables {
  db: Db;
  user: AuthedUser;
  workspaceId: string;
  role: Role;
  fetcher: typeof fetch;
}

export type AppEnv = { Bindings: Bindings; Variables: Variables };
