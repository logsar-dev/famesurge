import { useEffect, useState, type FormEvent } from "react";
import type { InvitePreview, MeResponse } from "@famesurge/shared";
import { api, signInUrl } from "./api";

const LAST_WS = "fs:lastWorkspace";
const errText = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);
const ROLE_A: Record<string, string> = { editor: "an editor", writer: "a writer", viewer: "a viewer" };

/** A dashboard path to come back to after signing in, from ?next=. Only same-site paths. */
export function nextParam(): string | undefined {
  const n = new URLSearchParams(window.location.search).get("next") ?? "";
  return /^\/(?!\/)[\w\-./?=&%]*$/.test(n) ? n : undefined;
}

export function SignIn({ message, next, email: presetEmail, heading }: { message: string | null; next?: string; email?: string; heading?: string }) {
  const [email, setEmail] = useState(presetEmail ?? "");
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  const [error, setError] = useState<string | null>(null);
  const [devLink, setDevLink] = useState<string | null>(null);

  const send = async (e: FormEvent) => {
    e.preventDefault();
    setState("sending");
    setError(null);
    try {
      const r = await api.emailSignIn(email, next);
      setDevLink(r.devLink ?? null);
      setState("sent");
    } catch (err) {
      setError(errText(err, "Couldn't send the link."));
      setState("idle");
    }
  };

  return (
    <main className="auth">
      <img className="auth-logo" src="/brand/famesurge-logo.svg" alt="FameSurge" height={34} />
      <h1>{heading ?? "Sign in to your dashboard"}</h1>
      {message && <p className="notice" role="alert">{message}</p>}
      {state === "sent" ? (
        <div className="sent" role="status">
          <h2>Check your email</h2>
          <p>We sent a sign-in link to <strong>{email}</strong>. It works once and expires in 20 minutes.</p>
          <p className="fine">Nothing there? Check spam, or <button className="link" onClick={() => setState("idle")}>use a different address</button>.</p>
          {devLink && <p className="fine">Local development: <a href={devLink}>open the sign-in link</a>.</p>}
        </div>
      ) : (
        <>
          <a className="btn btn-google" href={`${signInUrl}${next ? `?next=${encodeURIComponent(next)}` : ""}`}>
            <GoogleG /> Continue with Google
          </a>
          <p className="or"><span>or</span></p>
          <form className="stack" onSubmit={send}>
            <label className="field">
              <span>Email</span>
              <input type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@company.com" required aria-invalid={!!error} />
            </label>
            {error && <p className="field-error" role="alert">{error}</p>}
            <button className="btn quiet" disabled={state === "sending"}>{state === "sending" ? "Sending…" : "Email me a sign-in link"}</button>
          </form>
          <p className="fine">Use Google if it's the account you'll connect to Search Console. Either way, we only use your name and email to sign you in.</p>
        </>
      )}
      <p className="fine">
        By continuing you agree to the <a href="https://famesurge.com/terms/">Terms</a> and <a href="https://famesurge.com/privacy/">Privacy Policy</a>.
      </p>
    </main>
  );
}

/** The page a sign-in email links to. A button (not an automatic request) so link scanners can't use up the link. */
export function EmailLinkLanding() {
  const token = new URLSearchParams(window.location.search).get("token") ?? "";
  const [state, setState] = useState<"idle" | "busy">("idle");
  const [error, setError] = useState<string | null>(null);
  const go = async () => {
    setState("busy");
    setError(null);
    try {
      await api.verifyEmailLink(token);
      window.location.href = nextParam() ?? "/";
    } catch (e) {
      setError(errText(e, "That link didn't work."));
      setState("idle");
    }
  };
  if (error) return <SignIn message={error} next={nextParam()} />;
  return (
    <main className="auth">
      <img className="auth-logo" src="/brand/famesurge-logo.svg" alt="FameSurge" height={34} />
      <h1>Finish signing in</h1>
      <p className="muted">You opened a FameSurge sign-in link. Continue to open your dashboard.</p>
      <button className="btn" onClick={go} disabled={state === "busy" || token.length < 20} autoFocus>
        {state === "busy" ? "Signing in…" : "Continue to FameSurge"}
      </button>
    </main>
  );
}

/** The page an invite email links to. Works signed in or out. */
export function InviteLanding({ me }: { me: MeResponse | null }) {
  const token = new URLSearchParams(window.location.search).get("token") ?? "";
  const [invite, setInvite] = useState<InvitePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.invitePreview(token).then(setInvite, (e) => setError(errText(e, "This invite link isn't valid.")));
  }, [token]);

  const accept = async () => {
    setBusy(true);
    setError(null);
    try {
      const { workspaceId } = await api.acceptInvite(token);
      try {
        localStorage.setItem(LAST_WS, workspaceId);
      } catch {
        /* storage unavailable */
      }
      window.location.href = "/";
    } catch (e) {
      setError(errText(e, "Couldn't accept the invite."));
      setBusy(false);
    }
  };

  const frame = (body: React.ReactNode) => (
    <main className="auth">
      <img className="auth-logo" src="/brand/famesurge-logo.svg" alt="FameSurge" height={34} />
      {body}
    </main>
  );

  if (!invite && !error) return frame(<p className="muted">Loading the invite…</p>);
  if (!invite) return frame(<><h1>Invite not found</h1><p className="notice" role="alert">{error}</p><a className="btn quiet" href="/">Go to FameSurge</a></>);

  const title = `Join ${invite.workspaceName}`;
  const who = `${invite.invitedBy ?? "Someone"} invited ${invite.email} to join as ${ROLE_A[invite.role] ?? invite.role}.`;
  if (invite.status === "expired") return frame(<><h1>{title}</h1><p className="notice">This invite has expired. Ask {invite.invitedBy ?? "the person who sent it"} for a new one.</p></>);

  if (!me) {
    const next = `/invite?token=${token}`;
    return <SignIn message={null} next={next} email={invite.email} heading={`${title} on FameSurge`} />;
  }
  const mismatch = me.user.email.toLowerCase() !== invite.email;
  return frame(
    <>
      <h1>{title}</h1>
      <p className="muted">{who}</p>
      {error && <p className="notice" role="alert">{error}</p>}
      {mismatch ? (
        <>
          <p className="notice">You're signed in as {me.user.email}. This invite is for {invite.email}.</p>
          <button
            className="btn"
            onClick={async () => {
              await api.signOut().catch(() => undefined);
              window.location.reload();
            }}
          >
            Sign out and switch account
          </button>
        </>
      ) : (
        <button className="btn" onClick={accept} disabled={busy} autoFocus>{busy ? "Joining…" : title}</button>
      )}
    </>,
  );
}

export function GoogleG() {
  return (
    <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z" />
      <path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
      <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z" />
      <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z" />
    </svg>
  );
}
