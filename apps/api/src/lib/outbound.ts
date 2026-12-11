/** Rules for addresses FameSurge sends requests to on a customer's behalf (webhooks, WordPress, IndexNow checks). */

const PRIVATE_V4 = [/^10\./, /^127\./, /^169\.254\./, /^172\.(1[6-9]|2\d|3[01])\./, /^192\.168\./, /^0\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./];

/**
 * True for https URLs on a public host name. Refuses localhost, bare IP addresses, internal
 * names without a dot, and credentials in the URL, so a destination can't be aimed at
 * private infrastructure. Redirects are never followed when sending.
 */
export function isPublicHttpsUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  if (!host.includes(".") || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return false;
  if (host.startsWith("[") || /^[\d.]+$/.test(host)) return false; // IP literals
  if (PRIVATE_V4.some((r) => r.test(host))) return false;
  return true;
}

/** HMAC-SHA256 of "<t>.<body>", hex. The header is `t=<seconds>,v1=<hex>`. */
export async function signWebhook(secret: string, body: string, t: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${body}`));
  return `t=${t},v1=${[...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export async function timedFetch(fetcher: typeof fetch, url: string, init: RequestInit, ms = 10_000): Promise<{ res: Response | null; ms: number; error: string | null }> {
  const start = Date.now();
  try {
    const res = await fetcher(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(ms) });
    return { res, ms: Date.now() - start, error: null };
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    return { res: null, ms: Date.now() - start, error: timedOut ? `No response within ${ms / 1000} seconds` : "Couldn't connect" };
  }
}
