import { describe, expect, it } from "vitest";
import { addMemberSchema, can, createWorkspaceSchema, hasRole } from "./index";

describe("roles", () => {
  it("ranks owner above everyone", () => {
    expect(hasRole("owner", "viewer")).toBe(true);
    expect(hasRole("owner", "owner")).toBe(true);
  });

  it("does not let lower roles act as higher ones", () => {
    expect(hasRole("viewer", "writer")).toBe(false);
    expect(hasRole("editor", "owner")).toBe(false);
  });

  it("maps permissions to roles", () => {
    expect(can("writer", "posts.write")).toBe(true);
    expect(can("writer", "posts.publish")).toBe(false);
    expect(can("editor", "sites.manage")).toBe(true);
    expect(can("editor", "members.manage")).toBe(false);
    expect(can("viewer", "workspace.read")).toBe(true);
  });
});

describe("validation", () => {
  it("trims and checks workspace names", () => {
    expect(createWorkspaceSchema.parse({ name: "  Acme  " }).name).toBe("Acme");
    expect(createWorkspaceSchema.safeParse({ name: "A" }).success).toBe(false);
  });

  it("lowercases member emails and blocks inviting a second owner", () => {
    expect(addMemberSchema.parse({ email: "Ada@Example.com", role: "writer" }).email).toBe("ada@example.com");
    expect(addMemberSchema.safeParse({ email: "ada@example.com", role: "owner" }).success).toBe(false);
  });
});
