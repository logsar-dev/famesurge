/** Google OAuth 2.0 (authorization code + PKCE) and the Search Console API. */

export const SIGN_IN_SCOPES = ["openid", "email", "profile"];
/** Read-only Search Console access. Google lists this scope as non-sensitive. */
export const GSC_SCOPES = ["openid", "email", "https://www.googleapis.com/auth/webmasters.readonly"];

export interface GoogleProfile {
  sub: string;
  email: string;
  emailVerified: boolean;
  name: string | null;
  picture: string | null;
}

export class GoogleApiError extends Error {
  constructor(
    public status: number,
    message: string,
    /** True when the stored grant no longer works and the user must reconnect. */
    public reauth = false,
  ) {
    super(message);
  }
  get retryable() {
    return this.status === 429 || this.status >= 500 || this.status === 0;
  }
}

export function buildAuthUrl(opts: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  scopes?: string[];
  offline?: boolean;
  loginHint?: string;
}): string {
  const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  u.searchParams.set("client_id", opts.clientId);
  u.searchParams.set("redirect_uri", opts.redirectUri);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("scope", (opts.scopes ?? SIGN_IN_SCOPES).join(" "));
  u.searchParams.set("state", opts.state);
  u.searchParams.set("code_challenge", opts.codeChallenge);
  u.searchParams.set("code_challenge_method", "S256");
  if (opts.offline) {
    // Ask for a refresh token every time, so reconnecting always yields one.
    u.searchParams.set("access_type", "offline");
    u.searchParams.set("prompt", "consent select_account");
  } else {
    u.searchParams.set("prompt", "select_account");
  }
  if (opts.loginHint) u.searchParams.set("login_hint", opts.loginHint);
  return u.toString();
}

export interface CodeExchange {
  profile: GoogleProfile;
  refreshToken: string | null;
  scopes: string[];
}

/** Exchanges the code for tokens, then reads the profile from Google's userinfo endpoint. */
export async function exchangeCode(
  opts: { clientId: string; clientSecret: string; redirectUri: string; code: string; codeVerifier: string },
  fetcher: typeof fetch = fetch,
): Promise<CodeExchange> {
  const tokenRes = await fetcher("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: opts.clientId,
      client_secret: opts.clientSecret,
      redirect_uri: opts.redirectUri,
      grant_type: "authorization_code",
      code: opts.code,
      code_verifier: opts.codeVerifier,
    }),
  });
  if (!tokenRes.ok) throw new GoogleApiError(tokenRes.status, `Google token exchange failed (${tokenRes.status})`);
  const tokens = (await tokenRes.json()) as { access_token?: string; refresh_token?: string; scope?: string };
  if (!tokens.access_token) throw new GoogleApiError(500, "Google returned no access token");

  const infoRes = await fetcher("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { authorization: `Bearer ${tokens.access_token}` },
  });
  if (!infoRes.ok) throw new GoogleApiError(infoRes.status, `Google userinfo failed (${infoRes.status})`);
  const info = (await infoRes.json()) as { sub?: string; email?: string; email_verified?: boolean; name?: string; picture?: string };
  if (!info.sub || !info.email) throw new GoogleApiError(500, "Google profile is missing sub or email");
  return {
    profile: {
      sub: info.sub,
      email: info.email.toLowerCase(),
      emailVerified: info.email_verified === true,
      name: info.name ?? null,
      picture: info.picture ?? null,
    },
    refreshToken: tokens.refresh_token ?? null,
    scopes: (tokens.scope ?? "").split(" ").filter(Boolean),
  };
}

/** Trades a stored refresh token for a short-lived access token. */
export async function refreshAccessToken(
  opts: { clientId: string; clientSecret: string; refreshToken: string },
  fetcher: typeof fetch = fetch,
): Promise<string> {
  let res: Response;
  try {
    res = await fetcher("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: opts.clientId,
        client_secret: opts.clientSecret,
        refresh_token: opts.refreshToken,
        grant_type: "refresh_token",
      }),
    });
  } catch {
    throw new GoogleApiError(0, "Couldn't reach Google");
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    // invalid_grant: revoked, expired (7 days in Testing mode), or password changed.
    if (body.error === "invalid_grant") throw new GoogleApiError(400, "Google access was revoked or expired. Reconnect Google.", true);
    throw new GoogleApiError(res.status, `Google token refresh failed (${res.status})`);
  }
  const json = (await res.json()) as { access_token?: string };
  if (!json.access_token) throw new GoogleApiError(500, "Google returned no access token");
  return json.access_token;
}

export async function revokeToken(token: string, fetcher: typeof fetch = fetch): Promise<void> {
  await fetcher(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`, { method: "POST" }).catch(() => undefined);
}

async function gscFetch<T>(accessToken: string, url: string, init: RequestInit, fetcher: typeof fetch): Promise<T> {
  let res: Response;
  try {
    res = await fetcher(url, { ...init, headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json", ...init.headers } });
  } catch {
    throw new GoogleApiError(0, "Couldn't reach Search Console");
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
    const msg = body.error?.message ?? `Search Console request failed (${res.status})`;
    throw new GoogleApiError(res.status, msg, res.status === 401 || res.status === 403);
  }
  return (await res.json()) as T;
}

/** Properties the connected Google account can read. */
export async function listGscProperties(accessToken: string, fetcher: typeof fetch = fetch) {
  const data = await gscFetch<{ siteEntry?: Array<{ siteUrl: string; permissionLevel: string }> }>(
    accessToken,
    "https://www.googleapis.com/webmasters/v3/sites",
    { method: "GET" },
    fetcher,
  );
  return (data.siteEntry ?? [])
    .filter((e) => e.permissionLevel !== "siteUnverifiedUser")
    .map((e) => ({ property: e.siteUrl, permission: e.permissionLevel }))
    .sort((a, b) => a.property.localeCompare(b.property));
}

export interface GscRow {
  keys?: string[];
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

export const GSC_PAGE_SIZE = 25_000;

export async function querySearchAnalytics(
  accessToken: string,
  property: string,
  body: { startDate: string; endDate: string; dimensions: string[]; rowLimit?: number; startRow?: number },
  fetcher: typeof fetch = fetch,
): Promise<GscRow[]> {
  const data = await gscFetch<{ rows?: GscRow[] }>(
    accessToken,
    `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(property)}/searchAnalytics/query`,
    { method: "POST", body: JSON.stringify({ type: "web", ...body }) },
    fetcher,
  );
  return data.rows ?? [];
}
