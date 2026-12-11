---
title: Webhooks
slug: webhooks
description: Receive signed article events at your own endpoint, verify them, and respond.
---

# Webhooks

In the dashboard, open **the site → Publishing → Add webhook** and enter your endpoint's URL. It must be a public `https://` address. FameSurge doesn't follow redirects, so use the final address. You'll see a signing secret (`whsec_...`) once: store it as an environment variable, for example `CONTENT_WEBHOOK_SECRET`.

## Events

| Event | Sent when | `data` |
| --- | --- | --- |
| `post.published` | An article goes live | `{ "post": <post object> }` |
| `post.updated` | A live article is changed and someone clicks **Update live article** | `{ "post": <post object> }` |
| `post.unpublished` | An article is taken down but kept as a draft | `{ "post": { "id", "slug", "url" } }` |
| `post.deleted` | A live article is deleted | `{ "post": { "id", "slug", "url" } }` |
| `ping` | Someone clicks **Send test** | `{}` |

Editing an article in FameSurge never changes what's live until someone clicks **Update live article**.

## Request

```http
POST https://your-site.com/hooks/content
Content-Type: application/json
User-Agent: FameSurge-Webhooks/1 (+https://famesurge.com)
X-Event-Id: evt_X3k9...
X-Event-Type: post.published
X-Signature: t=1765274400,v1=5f2b9c...
```

```json
{
  "id": "evt_X3k9...",
  "type": "post.published",
  "created_at": "2026-12-09T10:00:00.000Z",
  "site_id": "6b8540dd-...",
  "data": {
    "post": {
      "id": "1c2f...",
      "slug": "how-to-repot-a-snake-plant",
      "title": "How to Repot a Snake Plant Without Hurting It",
      "meta_description": "Learn how to repot a snake plant step by step...",
      "body_html": "<p>...</p>",
      "featured_image": { "url": "https://api.famesurge.com/media/...jpg", "alt": "Snake plant lifted out of its pot", "width": 1216, "height": 640 },
      "categories": ["Plant care"],
      "published_at": "2026-12-09T10:00:00.000Z"
    }
  }
}
```

The full list of post fields is in [The post object](/post-object/).

## Verify the signature

`v1` is an HMAC-SHA256 of `<t>.<raw body>`, keyed with your signing secret, in hex. Read the raw body before parsing JSON, compare in constant time, and reject requests more than 5 minutes old.

```ts
import crypto from "node:crypto";

export function verify(rawBody: string, header: string, secret: string): boolean {
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=")));
  const t = Number(parts.t);
  if (!t || Math.abs(Date.now() / 1000 - t) > 300) return false;
  const expected = crypto.createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex");
  if (!parts.v1 || parts.v1.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(parts.v1));
}
```

```python
import hmac, hashlib, time

def verify(raw_body: bytes, header: str, secret: str) -> bool:
    parts = dict(p.split("=", 1) for p in header.split(","))
    t = int(parts.get("t", "0"))
    if not t or abs(time.time() - t) > 300:
        return False
    expected = hmac.new(secret.encode(), f"{t}.".encode() + raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, parts.get("v1", ""))
```

```php
function verify(string $rawBody, string $header, string $secret): bool {
    parse_str(str_replace(',', '&', $header), $parts);
    $t = (int)($parts['t'] ?? 0);
    if (!$t || abs(time() - $t) > 300) return false;
    $expected = hash_hmac('sha256', $t . '.' . $rawBody, $secret);
    return hash_equals($expected, $parts['v1'] ?? '');
}
```

## Respond

- Return any `2xx` within 10 seconds. Do slow work after you respond.
- Optional: return `{ "url": "https://your-site.com/blog/how-to-repot-a-snake-plant" }`. FameSurge stores it as the live URL, shows it in the dashboard, and submits it to IndexNow if the site has set that up.
- Anything else (another status, a redirect, a timeout) counts as a failure.

## Retries

Failed deliveries are retried after **1 minute, 5 minutes, 30 minutes, 2 hours, 6 hours and 24 hours**, then marked failed. Every retry keeps the same `X-Event-Id`, so store the IDs you've handled and ignore repeats. Test pings aren't retried.

The dashboard shows every attempt under **the site → Publishing → Delivery log**, with the status code, error and timing, and a **Retry now** button.

## Rotating the secret

**Publishing → New secret** replaces the signing secret immediately. Update your environment variable right after.
