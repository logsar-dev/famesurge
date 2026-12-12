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
  AuditEntry,
  CalendarEntry,
  InvitePreview,
  InviteResponse,
  TrendsResponse,
  OnboardingResponse,
  OpportunitiesResponse,
  TitleSuggestionsResponse,
  AutopilotResponse,
  AutopilotSettings,
  RankingsResponse,
  CompetitorResponse,
  AiVisibilityResponse,
  AiEngineId,
  LlmsTxtResponse,
  LinkExchangeResponse,
  LinkMatch,
  LinkPlacement,
  LinkRel,
  ReportResponse,
  ClientOverview,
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
  updateMe: (input: { emailAlerts?: boolean; name?: string }) => call<{ ok: true }>("/me", send("PATCH", input)),
  emailSignIn: (email: string, next?: string) => call<{ ok: true; devLink?: string }>("/auth/email/start", send("POST", { email, next })),
  verifyEmailLink: (token: string) => call<{ ok: true }>("/auth/email/verify", send("POST", { token })),
  invitePreview: (token: string) => call<InvitePreview>(`/invites/${encodeURIComponent(token)}`),
  acceptInvite: (token: string) => call<{ workspaceId: string }>("/invite/accept", send("POST", { token })),
  invites: (ws: string) => call<InviteResponse[]>(`/workspaces/${ws}/invites`),
  invite: (ws: string, email: string, role: Exclude<Role, "owner">) => call<InviteResponse>(`/workspaces/${ws}/invites`, send("POST", { email, role })),
  resendInvite: (ws: string, id: string) => call<{ ok: true }>(`/workspaces/${ws}/invites/${id}/resend`, send("POST")),
  cancelInvite: (ws: string, id: string) => call<{ ok: true }>(`/workspaces/${ws}/invites/${id}`, send("DELETE")),
  onboarding: (ws: string) => call<OnboardingResponse>(`/workspaces/${ws}/onboarding`),
  audit: (ws: string) => call<AuditEntry[]>(`/workspaces/${ws}/audit`),
  calendar: (ws: string, from: string, to: string) => call<CalendarEntry[]>(`/workspaces/${ws}/calendar?from=${from}&to=${to}`),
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

  aiVisibility: (ws: string, site: string) => call<AiVisibilityResponse>(`/workspaces/${ws}/sites/${site}/ai-visibility`),
  aiSettings: (ws: string, site: string, input: { engines: AiEngineId[]; brand: string | null; country: string | null }) => call<{ ok: true }>(`/workspaces/${ws}/sites/${site}/ai-visibility/settings`, send("PUT", input)),
  addAiPrompts: (ws: string, site: string, prompts: string[]) => call<{ ok: true }>(`/workspaces/${ws}/sites/${site}/ai-visibility/prompts`, send("POST", { prompts })),
  removeAiPrompt: (ws: string, site: string, id: string) => call<{ ok: true }>(`/workspaces/${ws}/sites/${site}/ai-visibility/prompts/${id}`, send("DELETE")),
  suggestAiPrompts: (ws: string, site: string) => call<{ prompts: string[] }>(`/workspaces/${ws}/sites/${site}/ai-visibility/suggest`, send("POST")),
  runAiChecks: (ws: string, site: string) => call<{ queued: number }>(`/workspaces/${ws}/sites/${site}/ai-visibility/run`, send("POST")),
  llmsTxt: (ws: string, site: string) => call<LlmsTxtResponse>(`/workspaces/${ws}/sites/${site}/llms-txt`),
  saveLlmsIntro: (ws: string, site: string, intro: string) => call<{ ok: true }>(`/workspaces/${ws}/sites/${site}/llms-txt`, send("PUT", { intro })),
  links: (ws: string, site: string) => call<LinkExchangeResponse>(`/workspaces/${ws}/sites/${site}/links`),
  linkSettings: (ws: string, site: string, input: { enabled: boolean; topics: string[]; rel: LinkRel; givePerMonth: number; acceptFollowRisk?: boolean }) =>
    call<{ ok: true }>(`/workspaces/${ws}/sites/${site}/links/settings`, send("PUT", input)),
  linkMatches: (ws: string, site: string, postId: string) => call<LinkMatch[]>(`/workspaces/${ws}/sites/${site}/links/matches?postId=${encodeURIComponent(postId)}`),
  requestLink: (ws: string, site: string, input: { targetPostId: string; fromPostId: string; anchor: string }) => call<LinkPlacement>(`/workspaces/${ws}/sites/${site}/links/requests`, send("POST", input)),
  linkAction: (ws: string, site: string, id: string, action: "accept" | "decline" | "cancel" | "remove" | "check", data?: { sentence?: string }) =>
    call<{ ok?: true; status?: string }>(`/workspaces/${ws}/sites/${site}/links/${id}/${action}`, send("POST", data ?? {})),
  report: (ws: string, site: string, month: string) => call<ReportResponse>(`/workspaces/${ws}/sites/${site}/report?month=${month}`),
  reportShares: (ws: string, site: string) => call<Array<{ id: string; month: string; expiresAt: string; createdAt: string }>>(`/workspaces/${ws}/sites/${site}/report/shares`),
  shareReport: (ws: string, site: string, month: string) => call<{ id: string; url: string; expiresAt: string }>(`/workspaces/${ws}/sites/${site}/report/shares`, send("POST", { month })),
  revokeReportShare: (ws: string, site: string, id: string) => call<{ ok: true }>(`/workspaces/${ws}/sites/${site}/report/shares/${id}`, send("DELETE")),
  publicReport: (token: string) => call<ReportResponse>(`/reports/${encodeURIComponent(token)}`),
  clients: () => call<ClientOverview[]>("/me/clients"),
  workspace: (ws: string) => call<WorkspaceResponse>(`/workspaces/${ws}`),
  saveBrand: (ws: string, input: { name: string | null; color: string | null }) => call<{ ok: true }>(`/workspaces/${ws}/brand`, send("PUT", input)),
  uploadBrandLogo: (ws: string, file: File) => call<{ logoUrl: string }>(`/workspaces/${ws}/brand/logo`, { method: "PUT", body: file, headers: { "content-type": file.type } }),
  removeBrandLogo: (ws: string) => call<{ ok: true }>(`/workspaces/${ws}/brand/logo`, send("DELETE")),
  rankings: (ws: string, site: string) => call<RankingsResponse>(`/workspaces/${ws}/sites/${site}/rankings`),
  trackKeywords: (ws: string, site: string, keywords: string[], locationCode: number, device: "desktop" | "mobile") =>
    call<{ ok: true }>(`/workspaces/${ws}/sites/${site}/rankings/keywords`, send("POST", { keywords, locationCode, device })),
  removeKeyword: (ws: string, site: string, id: string) => call<{ ok: true }>(`/workspaces/${ws}/sites/${site}/rankings/keywords/${id}`, send("DELETE")),
  competitors: (ws: string, site: string) => call<CompetitorResponse[]>(`/workspaces/${ws}/sites/${site}/competitors`),
  addCompetitor: (ws: string, site: string, domain: string) => call<{ id: string }>(`/workspaces/${ws}/sites/${site}/competitors`, send("POST", { domain })),
  removeCompetitor: (ws: string, site: string, id: string) => call<{ ok: true }>(`/workspaces/${ws}/sites/${site}/competitors/${id}`, send("DELETE")),
  watchPage: (ws: string, site: string, id: string, url: string, watched: boolean) => call<{ ok: true }>(`/workspaces/${ws}/sites/${site}/competitors/${id}/watch`, send("POST", { url, watched })),
  autopilot: (ws: string, site: string) => call<AutopilotResponse>(`/workspaces/${ws}/sites/${site}/autopilot`),
  saveAutopilot: (ws: string, site: string, s: AutopilotSettings) => call<AutopilotResponse>(`/workspaces/${ws}/sites/${site}/autopilot`, send("PUT", s)),
  runAutopilot: (ws: string, site: string) => call<AutopilotResponse>(`/workspaces/${ws}/sites/${site}/autopilot/run`, send("POST")),
  addTopics: (ws: string, site: string, topics: Array<{ keyword: string; notes?: string }>) => call<AutopilotResponse>(`/workspaces/${ws}/sites/${site}/autopilot/topics`, send("POST", { topics })),
  orderTopics: (ws: string, site: string, ids: string[]) => call<AutopilotResponse>(`/workspaces/${ws}/sites/${site}/autopilot/topics/order`, send("POST", { ids })),
  deleteTopic: (ws: string, site: string, id: string) => call<AutopilotResponse>(`/workspaces/${ws}/sites/${site}/autopilot/topics/${id}`, send("DELETE")),
  retryTopic: (ws: string, site: string, id: string) => call<AutopilotResponse>(`/workspaces/${ws}/sites/${site}/autopilot/topics/${id}/retry`, send("POST")),
  approveTopic: (ws: string, site: string, id: string) => call<AutopilotResponse>(`/workspaces/${ws}/sites/${site}/autopilot/topics/${id}/approve`, send("POST")),
  opportunities: (ws: string, site: string) => call<OpportunitiesResponse>(`/workspaces/${ws}/sites/${site}/opportunities`),
  titleSuggestions: (ws: string, site: string, page: string) => call<TitleSuggestionsResponse>(`/workspaces/${ws}/sites/${site}/opportunities/titles`, send("POST", { page })),
  trends: (ws: string, site: string) => call<TrendsResponse>(`/workspaces/${ws}/sites/${site}/trends`),
  runHealthCheck: (ws: string, site: string) => call<SiteResponse>(`/workspaces/${ws}/sites/${site}/health`, send("POST")),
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
  describeImage: (ws: string, site: string, post: string, image: string) => call<ImageResponse>(`/workspaces/${ws}/sites/${site}/posts/${post}/images/${image}/describe`, send("POST")),
  updateImage: (ws: string, site: string, post: string, id: string, alt: string) =>
    call<ImageResponse>(`/workspaces/${ws}/sites/${site}/posts/${post}/images/${id}`, send("PATCH", { alt })),
  deleteImage: (ws: string, site: string, post: string, id: string) =>
    call<{ ok: true }>(`/workspaces/${ws}/sites/${site}/posts/${post}/images/${id}`, send("DELETE")),

  publish: (ws: string, site: string, post: string) => call<PublishResult>(`/workspaces/${ws}/sites/${site}/posts/${post}/publish`, send("POST")),
  schedule: (ws: string, site: string, post: string, at: string) => call<PostResponse>(`/workspaces/${ws}/sites/${site}/posts/${post}/schedule`, send("POST", { at })),
  unschedule: (ws: string, site: string, post: string) => call<PostResponse>(`/workspaces/${ws}/sites/${site}/posts/${post}/schedule`, send("DELETE")),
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

/** Sends browser errors to the API, which writes them to Workers Logs. At most 5 a page load. */
export function reportErrors() {
  let sent = 0;
  const report = (message: string, stack?: string) => {
    if (sent++ >= 5) return;
    const body = JSON.stringify({ message, stack, url: window.location.pathname });
    try {
      void fetch(`${API_URL}/client-errors`, { method: "POST", body, headers: { "content-type": "text/plain" }, keepalive: true }).catch(() => undefined);
    } catch {
      /* ignore */
    }
  };
  window.addEventListener("error", (e) => report(e.message, e.error instanceof Error ? e.error.stack : undefined));
  window.addEventListener("unhandledrejection", (e) => {
    const r = e.reason;
    if (r instanceof ApiRequestError) return; // shown to the user already
    report(r instanceof Error ? r.message : String(r), r instanceof Error ? r.stack : undefined);
  });
}
