---
title: Ghost, Webflow and GitHub
slug: more-platforms
description: Publish FameSurge articles straight to Ghost, a Webflow CMS collection, or a Git-based static site.
---

# Ghost, Webflow and GitHub

Besides webhooks and WordPress, FameSurge can publish to three more platforms with no code on your side. Connect them on the site's **Publishing** tab. FameSurge checks the details before saving and stores every key encrypted.

Each one follows the same rules as WordPress: **Publish** creates the article, **Update live article** updates it, **Unpublish** takes it down, and deleting the article removes it. Failed sends retry for about a day and show in the delivery log.

## Ghost

1. In Ghost, open **Settings → Integrations → Add custom integration** and name it "FameSurge".
2. Copy the **Admin API key** (it looks like `64f1…:a3b9…`).
3. In FameSurge, choose **Ghost**, enter your Ghost site's address and paste the key.

| FameSurge | Ghost |
| --- | --- |
| Title, slug, body | Title, slug, content |
| Meta description | Meta description and excerpt |
| Featured image and alt text | Feature image and its alt text |
| Categories and tags | Tags (categories first, so the first becomes the primary tag) |

Unpublish turns the Ghost post back into a draft. Ghost reports the article's address, so the live link appears in FameSurge on its own.

## Webflow

1. In Webflow, open **Site settings → Apps & integrations → API access** and generate a site token with **CMS read and write** access.
2. Open your blog collection's settings in the Designer and copy its **collection ID**.
3. In FameSurge, choose **Webflow**, paste both, and name the fields to fill:

| Setting | Default | Filled with |
| --- | --- | --- |
| Body field | `post-body` | The article as rich text |
| Summary field | `post-summary` | The meta description |
| Image field | `main-image` | The featured image and alt text |

FameSurge checks that the collection has those fields when you connect. Items are published live straight away. Unpublish takes the item off the live site and keeps it in the CMS.

Webflow doesn't report where an item lives, so enter the **article address** with `{slug}`, for example `https://example.com/blog/{slug}`. FameSurge uses it for the live link and IndexNow.

## GitHub (static sites)

For Hugo, Astro, Jekyll, Eleventy, Next.js and other sites built from a Git repository.

1. Create a [fine-grained token](https://github.com/settings/personal-access-tokens/new) for the one repository, with **Contents: Read and write**.
2. In FameSurge, choose **GitHub** and enter the repository (`owner/name`), branch, file path and token.

Each article becomes one Markdown file, by default at `content/posts/{slug}.md`:

```markdown
---
title: "How to Repot a Snake Plant"
description: "Learn how to repot a snake plant step by step…"
slug: "how-to-repot-a-snake-plant"
date: "2026-12-10T09:00:00.000Z"
lastmod: "2026-12-12T08:30:00.000Z"
categories: ["Care"]
tags: ["repotting", "snake plant"]
image: "https://cdn.famesurge.com/…/repot.webp"
image_alt: "Snake plant being lifted from its pot"
draft: false
---

Repotting a snake plant is easy once you know the signs…
```

Every publish is a commit, so your normal build (GitHub Actions, Netlify, Vercel or Cloudflare Pages) deploys it. **Unpublish** sets `draft: true`; deleting the article deletes the file. If you change an article's slug, FameSurge moves the file.
