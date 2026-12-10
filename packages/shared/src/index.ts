import { z } from "zod";

/** Workspace roles, from most to least powerful. */
export const ROLES = ["owner", "editor", "writer", "viewer"] as const;
export type Role = (typeof ROLES)[number];

const RANK: Record<Role, number> = { owner: 4, editor: 3, writer: 2, viewer: 1 };

/** True when `actual` is at least as powerful as `required`. */
export function hasRole(actual: Role, required: Role): boolean {
  return RANK[actual] >= RANK[required];
}

/** What each role may do. Checked on the server for every request. */
export const PERMISSIONS = {
  "workspace.update": "owner",
  "workspace.delete": "owner",
  "members.manage": "owner",
  "sites.manage": "editor",
  "posts.publish": "editor",
  "posts.write": "writer",
  "workspace.read": "viewer",
} as const satisfies Record<string, Role>;
export type Permission = keyof typeof PERMISSIONS;

export function can(role: Role, permission: Permission): boolean {
  return hasRole(role, PERMISSIONS[permission]);
}

export const workspaceNameSchema = z.string().trim().min(2, "Use at least 2 characters").max(60, "Use 60 characters or fewer");

export const createWorkspaceSchema = z.object({ name: workspaceNameSchema });
export type CreateWorkspaceInput = z.infer<typeof createWorkspaceSchema>;

export const updateWorkspaceSchema = z.object({ name: workspaceNameSchema });

export const addMemberSchema = z.object({
  email: z.string().trim().toLowerCase().email("Enter a valid email address"),
  role: z.enum(["editor", "writer", "viewer"]),
});
export type AddMemberInput = z.infer<typeof addMemberSchema>;

export const updateMemberSchema = z.object({ role: z.enum(ROLES) });

/** Shapes the API returns. */
export interface MeResponse {
  user: { id: string; email: string; name: string | null; avatarUrl: string | null };
  workspaces: Array<{ id: string; name: string; role: Role }>;
}

export interface WorkspaceResponse {
  id: string;
  name: string;
  role: Role;
  createdAt: string;
}

export interface MemberResponse {
  userId: string;
  email: string;
  name: string | null;
  role: Role;
  joinedAt: string;
}

export interface ApiError {
  error: { code: string; message: string };
}
