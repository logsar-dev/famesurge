---
title: Publishing API
slug: ""
description: Get articles from FameSurge onto any website, with webhooks, the Content API, or WordPress.
---

# Publishing API

Any website can receive articles from FameSurge. FameSurge pushes each article to your server (**webhooks**), or your site fetches articles (**Content API**). You can use either, or both. WordPress sites can skip all of this and connect directly.

## Choose a method

| Method | How it works | Best for |
| --- | --- | --- |
| **Webhooks** (push) | FameSurge sends each article to your URL when it's published, updated, unpublished or deleted | Custom backends: Express, Laravel, Django, Rails, PHP |
| **Content API** (pull) | Your site fetches articles with an API key | Headless and static sites: Next.js, Astro, Nuxt, mobile apps |
| **Both** | A webhook tells your site to refresh; the site then fetches from the API | Static sites that rebuild or revalidate pages on demand |
| **WordPress** | Connect with an application password; no code | WordPress sites |

Set these up in the dashboard under **the site → Publishing**.

## Build it with an AI agent

You don't have to read the rest of these docs. In the dashboard, **the site → Publishing → Build with AI** gives you a prompt already filled in with your site ID and chosen method. Paste it into a coding agent (Claude Code, Cursor, GitHub Copilot, Windsurf or similar) opened in your website's project, and it builds the integration. See [Build with AI](/build-with-ai/) for the full prompt.

## For agents that read docs themselves

The whole reference is one plain-text file at [/llms-full.txt](/llms-full.txt), and the OpenAPI spec is at [/openapi.json](/openapi.json). Every page has a **Copy as Markdown** button.

## Base URL

```
https://api.famesurge.com/v1
```

The version is part of the path. New fields can appear at any time, so ignore fields you don't know. Breaking changes go into `/v2`, and `/v1` keeps working for at least 12 months after `/v2` ships.
