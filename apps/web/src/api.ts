import type {
  ApiError,
  CreateSiteInput,
  GoogleConnectionResponse,
  AiUsageResponse,
  ApiKeyCreated,
  ApiKeyResponse,
  CreateDestinationInput,
  DeliveryResponse,
  DestinationCreated,
  DestinationResponse,
  IndexNowResponse,
  PublishResult,
  Brief,
  CannibalizationResponse,
  GenerateImageInput,
  IdeaResponse,
  ImageResponse,
  PostResponse,
  PostSummary,
  StreamEvent,
  UpdatePostInput,
  VersionSummary,
  GscPropertyResponse,
  PagePerformance,
  SitePerformance,
  WorkspacePerformance,
  MeResponse,
  MemberResponse,
  Role,
  SiteResponse,
  WorkspaceResponse,
} from "@famesurge/shared";

export const API_URL: string = import.meta.env.VITE_API_URL ?? "http://localhost:8787";

export class ApiRequestError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      ...init,
      credentials: "include",
      headers: typeof init.body === "string" ? { "content-type": "application/json", ...init.headers } : init.headers,
    });
  } catch {
    throw new ApiRequestError(0, "network", "Can't reach FameSurge. Check your connection and try again.");
  }
  if (!res.ok) {
    const err = (await res.json().catch(() => null)) as ApiError | null;
    throw new ApiRequestError(res.status, err?.error.code ?? "error", err?.error.message ?? "Something went wrong. Try again.");
  }
  return (await res.json()) as T;
}

const send = (method: string, data?: unknown): RequestInit => ({ method, body: data === undefined ? undefined : JSON.stringify(data) });

export const api = {
  me: () => call<MeResponse>("/me"),
  signOut: () => call<{ ok: true }>("/auth/sign-out", send("POST")),
  createWorkspace: (name: string) => call<WorkspaceResponse>("/workspaces", send("POST", { name })),
  renameWorkspace: (id: string, name: string) => call<{ ok: true }>(`/workspaces/${id}`, send("PATCH", { name })),
  deleteWorkspace: (id: string) => call<{ ok: true }>(`/workspaces/${id}`, send("DELETE")),
  members: (id: string) => call<MemberResponse[]>(`/workspaces/${id}/members`),
  addMember: (id: string, email: string, role: Exclude<Role, "owner">) => call<{ ok: true }>(`/workspaces/${id}/members`, send("POST", { email, role })),
  changeRole: (id: string, userId: string, role: Role) => call<{ ok: true }>(`/workspaces/${id}/members/${userId}`, send("PATCH", { role })),
  removeMember: (id: string, userId: string) => call<{ ok: true }>(`/workspaces/${id}/members/${userId}`, send("DELETE")),

  sites: (ws: string) => call<SiteResponse[]>(`/workspaces/${ws}/sites`),
  site: (ws: string, id: string) => call<SiteResponse>(`/workspaces/${ws}/sites/${id}`),
  createSite: (ws: string, input: CreateSiteInput) => call<SiteResponse>(`/workspaces/${ws}/sites`, send("POST", input)),
  updateSite: (ws: string, id: string, input: Partial<CreateSiteInput>) => call<SiteResponse>(`/workspaces/${ws}/sites/${id}`, send("PATCH", input)),
  deleteSite: (ws: string, id: string) => call<{ ok: true }>(`/workspaces/${ws}/sites/${id}`, send("DELETE")),
  linkGsc: (ws: string, id: string, connectionId: string, property: string) =>
    call<SiteResponse>(`/workspaces/${ws}/sites/${id}/gsc`, send("PUT", { connectionId, property })),
  unlinkGsc: (ws: string, id: string) => call<{ ok: true }>(`/workspaces/${ws}/sites/${id}/gsc`, send("DELETE")),

  workspacePerformance: (ws: string, days: number) => call<WorkspacePerformance>(`/workspaces/${ws}/performance?days=${days}`),
  sitePerformance: (ws: string, id: string, days: number) => call<SitePerformance>(`/workspaces/${ws}/sites/${id}/performance?days=${days}`),
  pagePerformance: (ws: string, id: string, url: string, days: number) =>
    call<PagePerformance>(`/workspaces/${ws}/sites/${id}/page?url=${encodeURIComponent(url)}&days=${days}`),
  cannibalization: (ws: string, id: string) => call<CannibalizationResponse>(`/workspaces/${ws}/sites/${id}/cannibalization?days=90`),

  ideas: (ws: string, site: string) => call<IdeaResponse[]>(`/workspaces/${ws}/sites/${site}/ideas`),
  aiUsage: (ws: string) => call<AiUsageResponse>(`/workspaces/${ws}/ai-usage`),
  posts: (ws: string, site: string) => call<PostSummary[]>(`/workspaces/${ws}/sites/${site}/posts`),
  createPost: (ws: string, site: string, brief: Brief, title?: string) =>
    call<PostResponse>(`/workspaces/${ws}/sites/${site}/posts`, send("POST", { brief, title: title || undefined })),
  post: (ws: string, site: string, id: string) => call<PostResponse>(`/workspaces/${ws}/sites/${site}/posts/${id}`),
  updatePost: (ws: string, site: string, id: string, input: UpdatePostInput) =>
    call<PostResponse>(`/workspaces/${ws}/sites/${site}/posts/${id}`, send("PATCH", input)),
  deletePost: (ws: string, site: string, id: string) => call<{ ok: true }>(`/workspaces/${ws}/sites/${site}/posts/${id}`, send("DELETE")),
  versions: (ws: string, site: string, id: string) => call<VersionSummary[]>(`/workspaces/${ws}/sites/${site}/posts/${id}/versions`),
  saveVersion: (ws: string, site: string, id: string) => call<{ saved: boolean }>(`/workspaces/${ws}/sites/${site}/posts/${id}/versions`, send("POST")),
  version: (ws: string, site: string, id: string, v: string) =>
    call<{ id: string; title: string; metaDescription: string; content: string; createdAt: string }>(`/workspaces/${ws}/sites/${site}/posts/${id}/versions/${v}`),
  restoreVersion: (ws: string, site: string, id: string, v: string) =>
    call<PostResponse>(`/workspaces/${ws}/sites/${site}/posts/${id}/versions/${v}/restore`, send("POST")),

  images: (ws: string, site: string, post: string) => call<ImageResponse[]>(`/workspaces/${ws}/sites/${site}/posts/${post}/images`),
  generateImage: (ws: string, site: string, post: string, input: GenerateImageInput) =>
    call<ImageResponse>(`/workspaces/${ws}/sites/${site}/posts/${post}/images/generate`, send("POST", input)),
  uploadImage: (ws: string, site: string, post: string, file: File, alt: string, purpose: "featured" | "inline") => {
    const fd = new FormData();
    fd.set("file", file);
    fd.set("alt", alt);
    fd.set("purpose", purpose);
    return call<ImageResponse>(`/workspaces/${ws}/sites/${site}/posts/${post}/images/upload`, { method: "POST", body: fd });
  },
  updateImage: (ws: string, site: string, post: string, id: string, alt: string) =>
    call<ImageResponse>(`/workspaces/${ws}/sites/${site}/posts/${post}/images/${id}`, send("PATCH", { alt })),
  deleteImage: (ws: string, site: string, post: string, id: string) =>
    call<{ ok: true }>(`/workspaces/${ws}/sites/${site}/posts/${post}/images/${id}`, send("DELETE")),

  publish: (ws: string, site: string, post: string) => call<PublishResult>(`/workspaces/${ws}/sites/${site}/posts/${post}/publish`, send("POST")),
  unpublish: (ws: string, site: string, post: string) => call<PublishResult>(`/workspaces/${ws}/sites/${site}/posts/${post}/unpublish`, send("POST")),
  destinations: (ws: string, site: string) => call<DestinationResponse[]>(`/workspaces/${ws}/sites/${site}/publishing/destinations`),
  addDestination: (ws: string, site: string, input: CreateDestinationInput) =>
    call<DestinationCreated>(`/workspaces/${ws}/sites/${site}/publishing/destinations`, send("POST", input)),
  setDestinationActive: (ws: string, site: string, id: string, active: boolean) =>
    call<{ ok: true }>(`/workspaces/${ws}/sites/${site}/publishing/destinations/${id}`, send("PATCH", { active })),
  rotateSecret: (ws: string, site: string, id: string) =>
    call<{ signingSecret: string }>(`/workspaces/${ws}/sites/${site}/publishing/destinations/${id}/rotate`, send("POST")),
  deleteDestination: (ws: string, site: string, id: string) => call<{ ok: true }>(`/workspaces/${ws}/sites/${site}/publishing/destinations/${id}`, send("DELETE")),
  testDestination: (ws: string, site: string, id: string) =>
    call<DeliveryResponse>(`/workspaces/${ws}/sites/${site}/publishing/destinations/${id}/test`, send("POST")),
  deliveries: (ws: string, site: string) => call<DeliveryResponse[]>(`/workspaces/${ws}/sites/${site}/publishing/deliveries`),
  retryDelivery: (ws: string, site: string, id: string) => call<{ ok: true }>(`/workspaces/${ws}/sites/${site}/publishing/deliveries/${id}/retry`, send("POST")),
  apiKeys: (ws: string, site: string) => call<ApiKeyResponse[]>(`/workspaces/${ws}/sites/${site}/publishing/api-keys`),
  createApiKey: (ws: string, site: string, name: string, scopes: string[]) =>
    call<ApiKeyCreated>(`/workspaces/${ws}/sites/${site}/publishing/api-keys`, send("POST", { name, scopes })),
  revokeApiKey: (ws: string, site: string, id: string) => call<{ ok: true }>(`/workspaces/${ws}/sites/${site}/publishing/api-keys/${id}`, send("DELETE")),
  indexNow: (ws: string, site: string) => call<IndexNowResponse>(`/workspaces/${ws}/sites/${site}/publishing/indexnow`),
  verifyIndexNow: (ws: string, site: string) => call<IndexNowResponse>(`/workspaces/${ws}/sites/${site}/publishing/indexnow/verify`, send("POST")),

  googleConnections: (ws: string) => call<GoogleConnectionResponse[]>(`/workspaces/${ws}/google/connections`),
  gscProperties: (ws: string, connectionId: string) => call<GscPropertyResponse[]>(`/workspaces/${ws}/google/connections/${connectionId}/properties`),
  disconnectGoogle: (ws: string, connectionId: string) => call<{ ok: true }>(`/workspaces/${ws}/google/connections/${connectionId}`, send("DELETE")),
};

export const connectGoogleUrl = (ws: string, siteId?: string) =>
  `${API_URL}/auth/google/connect?workspace=${encodeURIComponent(ws)}${siteId ? `&site=${encodeURIComponent(siteId)}` : ""}`;

export const signInUrl = `${API_URL}/auth/google/start`;

/**
 * Starts an outline or draft and calls `onText` with each piece as it arrives.
 * Resolves when the server reports it's done; rejects with the server's message on error.
 */
export async function streamGeneration(path: string, onText: (t: string) => void): Promise<{ versionId?: string }> {
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, { method: "POST", credentials: "include" });
  } catch {
    throw new ApiRequestError(0, "network", "Can't reach FameSurge. Check your connection and try again.");
  }
  if (!res.ok || !res.body) {
    const err = (await res.json().catch(() => null)) as ApiError | null;
    throw new ApiRequestError(res.status, err?.error.code ?? "error", err?.error.message ?? "Couldn't start writing. Try again.");
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value;
    let i: number;
    while ((i = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      const ev = JSON.parse(line) as StreamEvent;
      if ("t" in ev) onText(ev.t);
      else if ("error" in ev) throw new ApiRequestError(502, "ai", ev.error);
      else if ("done" in ev) return { versionId: ev.versionId };
    }
  }
  throw new ApiRequestError(0, "network", "The connection dropped while writing. Your text may still be saved: reload the page in a minute.");
}
