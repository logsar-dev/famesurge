import type {
  ApiError,
  CreateSiteInput,
  GoogleConnectionResponse,
  CannibalizationResponse,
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
      headers: init.body ? { "content-type": "application/json", ...init.headers } : init.headers,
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

  googleConnections: (ws: string) => call<GoogleConnectionResponse[]>(`/workspaces/${ws}/google/connections`),
  gscProperties: (ws: string, connectionId: string) => call<GscPropertyResponse[]>(`/workspaces/${ws}/google/connections/${connectionId}/properties`),
  disconnectGoogle: (ws: string, connectionId: string) => call<{ ok: true }>(`/workspaces/${ws}/google/connections/${connectionId}`, send("DELETE")),
};

export const connectGoogleUrl = (ws: string, siteId?: string) =>
  `${API_URL}/auth/google/connect?workspace=${encodeURIComponent(ws)}${siteId ? `&site=${encodeURIComponent(siteId)}` : ""}`;

export const signInUrl = `${API_URL}/auth/google/start`;
