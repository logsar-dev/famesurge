import { eq } from "drizzle-orm";
import { schema, type PublishedSnapshot } from "@famesurge/db";
import { htmlToText } from "@famesurge/shared";
import type { Bindings, Db } from "../env";
import { htmlToMarkdown } from "./htmlmd";
import { mediaUrl } from "./images";

type Post = typeof schema.posts.$inferSelect;
type Site = typeof schema.sites.$inferSelect;

/** The post object of the public Publishing API (webhooks and Content API), with snake_case fields. */
export interface PublicPost {
  id: string;
  slug: string;
  title: string;
  meta_title: string;
  meta_description: string;
  body_html: string;
  body_markdown: string;
  excerpt: string;
  featured_image: { url: string; alt: string; width: number | null; height: number | null } | null;
  categories: string[];
  tags: string[];
  author: { name: string; bio: string | null; avatar_url: string | null };
  schema_jsonld: Record<string, unknown>;
  canonical_url: string | null;
  language: string;
  status: "published" | "scheduled" | "draft";
  url: string | null;
  published_at: string | null;
  updated_at: string;
}

const iso = (ms: number) => new Date(ms).toISOString();

function excerpt(snap: PublishedSnapshot): string {
  if (snap.metaDescription.trim()) return snap.metaDescription.trim();
  const text = htmlToText(snap.content).replace(/\s+/g, " ");
  return text.length > 200 ? `${text.slice(0, 197).replace(/\s+\S*$/, "")}…` : text;
}

/** Builds the public post from what's live (the snapshot), never from unsaved editor state. */
export async function publicPost(env: Bindings, db: Db, post: Post, site: Site): Promise<PublicPost | null> {
  const snap = post.published;
  if (!snap) return null;
  const [img] = snap.featuredImageId ? await db.select().from(schema.images).where(eq(schema.images.id, snap.featuredImageId)).limit(1) : [];
  const [author] = await db.select({ name: schema.users.name, avatar: schema.users.avatarUrl }).from(schema.users).where(eq(schema.users.id, post.createdBy)).limit(1);
  const featured = img ? { url: mediaUrl(env, img.key), alt: img.alt, width: img.width, height: img.height } : null;
  const url = post.liveUrl;
  const authorName = author?.name ?? site.name;
  const jsonld: Record<string, unknown> = {
    "@context": "https://schema.org",
    "@type": "Article",
    headline: snap.title,
    description: snap.metaDescription || undefined,
    image: featured ? [featured.url] : undefined,
    datePublished: post.publishedAt ? iso(post.publishedAt) : undefined,
    dateModified: iso(snap.updatedAt),
    author: { "@type": "Person", name: authorName },
    publisher: { "@type": "Organization", name: site.name, url: site.url },
    mainEntityOfPage: url ?? undefined,
    inLanguage: site.language,
  };
  return {
    id: post.id,
    slug: snap.slug,
    title: snap.title,
    meta_title: snap.title,
    meta_description: snap.metaDescription,
    body_html: snap.content,
    body_markdown: htmlToMarkdown(snap.content),
    excerpt: excerpt(snap),
    featured_image: featured,
    categories: snap.categories,
    tags: snap.tags,
    author: { name: authorName, bio: null, avatar_url: author?.avatar ?? null },
    schema_jsonld: JSON.parse(JSON.stringify(jsonld)) as Record<string, unknown>,
    canonical_url: null,
    language: site.language,
    status: "published",
    url,
    published_at: post.publishedAt ? iso(post.publishedAt) : null,
    updated_at: iso(snap.updatedAt),
  };
}
