---
title: IndexNow
slug: indexnow
description: Tell Bing and other IndexNow search engines about new and changed articles straight away.
---

# IndexNow

IndexNow lets a site tell search engines a URL changed, instead of waiting to be crawled. Bing, Yandex, Seznam, Naver and others use it. Google doesn't: it finds new pages through your sitemap.

## Set it up

1. In FameSurge, open **the site → Publishing → IndexNow**. It shows your site's key.
2. Create a text file named `<key>.txt` that contains only the key, and upload it so it opens at `https://your-site.com/<key>.txt`.
3. Click **Verify**.

## What FameSurge sends

Once verified, FameSurge submits a post's live URL when it's published, updated, unpublished or deleted. Only URLs on the site's own domain are submitted, and only after your site, WordPress or the Content API has reported the live URL.
