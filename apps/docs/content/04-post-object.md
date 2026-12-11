---
title: The post object
slug: post-object
description: Every field of an article, as sent in webhooks and returned by the Content API.
---

# The post object

Webhooks and the Content API send the same object. It always describes the **live** version: changes in the editor don't appear until someone clicks **Update live article**.

| Field | Type | Notes |
| --- | --- | --- |
| `id` | string | Stable ID. Use it as your unique key. |
| `slug` | string | Suggested URL slug |
| `title` | string | The article's title |
| `meta_title` | string | Title for the `<title>` tag; currently the same as `title` |
| `meta_description` | string | For `<meta name="description">` |
| `body_html` | string | The article. Scripts are never included; links keep their `rel` attributes |
| `body_markdown` | string | The same content as Markdown |
| `excerpt` | string | Short summary for listings |
| `featured_image` | object or null | `url`, `alt`, `width`, `height`. Hosted by FameSurge |
| `categories`, `tags` | string[] | Names. Match them to your own lists |
| `author` | object | `name`, `bio`, `avatar_url` |
| `schema_jsonld` | object | Article structured data, ready for a `<script type="application/ld+json">` tag |
| `canonical_url` | string or null | Set only for republished content |
| `language` | string | For example `en` |
| `status` | string | `published` |
| `url` | string or null | The live URL, once your site or WordPress has reported it |
| `published_at`, `updated_at` | string | ISO 8601, UTC. `updated_at` changes when the live version changes |

## Rendering checklist

- `<title>` from `meta_title`, falling back to `title`.
- Render `body_html` without changing any link's `href` or `rel`. Never add `nofollow` and never remove `sponsored`.
- Show the featured image with its `alt`, `width` and `height`.
- Output `schema_jsonld` in a `<script type="application/ld+json">` tag.
- Add posts to your sitemap with `lastmod` set to `updated_at`.
