import type { ApiError, MeResponse, MemberResponse, Role, WorkspaceResponse } from "@famesurge/shared";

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
};

export const signInUrl = `${API_URL}/auth/google/start`;
