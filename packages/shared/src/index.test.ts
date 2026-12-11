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

import { seoChecks, slugify, wordCount } from "./index";

describe("seo checks", () => {
  const good = {
    title: "How to Repot a Snake Plant Without Hurting It",
    slug: "repot-snake-plant",
    metaDescription:
      "Learn how to repot a snake plant step by step: when to do it, which pot and soil to use, and how to keep the roots healthy so it grows back fast.",
    content:
      "<p>Knowing how to repot a snake plant keeps it healthy for years.</p><h2>When to repot a snake plant</h2><p>Every two years. See <a href=\"https://www.greenthumb.ng/snake-plant-care\">care</a> and <a href=\"/soil\">soil</a>.</p><h2>Steps</h2><h3>Water first</h3><p>Then lift.</p><img src=\"a.jpg\" alt=\"Snake plant roots\">",
    brief: { keyword: "repot a snake plant" },
  };
  const byId = (checks: ReturnType<typeof seoChecks>) => Object.fromEntries(checks.map((c) => [c.id, c.status]));

  it("passes a well-formed article", () => {
    const r = byId(seoChecks(good, "https://greenthumb.ng"));
    expect(r).toMatchObject({ title: "pass", "title-keyword": "pass", meta: "pass", "meta-keyword": "pass", slug: "pass", h1: "pass", "heading-order": "pass", "heading-keyword": "pass", "intro-keyword": "pass", "internal-links": "pass", alt: "pass" });
  });

  it("flags common problems", () => {
    const r = byId(
      seoChecks(
        { ...good, title: "Plants", metaDescription: "", slug: "", content: "<h1>Hi</h1><h4>Skip</h4><p>text <a href=\"https://other.com\">x</a></p><img src=\"b.jpg\">", brief: { keyword: "repot a snake plant", wordCount: 1000 } },
        "https://greenthumb.ng",
      ),
    );
    expect(r).toMatchObject({ title: "warn", "title-keyword": "warn", meta: "fail", slug: "fail", h1: "warn", "heading-order": "warn", "internal-links": "warn", alt: "warn", length: "warn" });
  });

  it("checks the featured image only when the post has that field", () => {
    expect(byId(seoChecks(good, "https://greenthumb.ng")).featured).toBeUndefined();
    expect(byId(seoChecks({ ...good, featuredImage: null }, "https://greenthumb.ng")).featured).toBe("warn");
    expect(byId(seoChecks({ ...good, featuredImage: { alt: "" } }, "https://greenthumb.ng")).featured).toBe("warn");
    expect(byId(seoChecks({ ...good, featuredImage: { alt: "Roots" } }, "https://greenthumb.ng")).featured).toBe("pass");
  });

  it("matches the keyword as a phrase, not a substring", () => {
    const r = byId(seoChecks({ ...good, title: "Repotting snake plants made easy for every home", brief: { keyword: "pot" } }, "https://greenthumb.ng"));
    expect(r["title-keyword"]).toBe("warn");
  });

  it("slugifies and counts words", () => {
    expect(slugify("  How to Repot a Snake Plant — Ọ̀yọ́ edition! ")).toBe("how-to-repot-a-snake-plant-oyo-edition");
    expect(wordCount("<p>One two</p><h2>Three</h2><ul><li>four</li></ul>")).toBe(4);
  });
});
