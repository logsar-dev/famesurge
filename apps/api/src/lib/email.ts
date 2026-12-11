import type { Bindings } from "../env";

export interface Email {
  to: string;
  subject: string;
  /** Paragraphs of plain text. */
  lines: string[];
  /** One button, e.g. a sign-in link. */
  action?: { label: string; url: string };
  /** Small print under the button. */
  footer?: string;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function parseFrom(from: string): { email: string; name?: string } {
  const m = /^\s*(.*?)\s*<([^>]+)>\s*$/.exec(from);
  return m ? { name: m[1] || undefined, email: m[2]! } : { email: from.trim() };
}

export function renderEmail(e: Email): { text: string; html: string } {
  const text = [...e.lines, ...(e.action ? [`${e.action.label}: ${e.action.url}`] : []), ...(e.footer ? ["", e.footer] : []), "", "FameSurge · famesurge.com"].join("\n\n");
  const html = `<!doctype html><html><body style="margin:0;background:#f3f4ef;font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;color:#17201c">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#fbfbf8;border:1px solid #d6dad2;border-radius:12px">
<tr><td style="padding:28px 28px 8px;font-weight:700;font-size:18px;color:#1f6b4a">FameSurge</td></tr>
<tr><td style="padding:8px 28px 4px;font-size:16px;line-height:1.55">${e.lines.map((l) => `<p style="margin:0 0 14px">${esc(l)}</p>`).join("")}</td></tr>
${e.action ? `<tr><td style="padding:4px 28px 20px"><a href="${esc(e.action.url)}" style="display:inline-block;background:#1f6b4a;color:#ffffff;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:8px">${esc(e.action.label)}</a></td></tr>` : ""}
${e.footer ? `<tr><td style="padding:0 28px 24px;font-size:13px;line-height:1.5;color:#5b6660">${esc(e.footer)}</td></tr>` : ""}
</table><p style="font-size:12px;color:#5b6660;margin:16px 0 0">FameSurge · <a href="https://famesurge.com" style="color:#5b6660">famesurge.com</a></p></td></tr></table></body></html>`;
  return { text, html };
}

export class EmailError extends Error {}

/** Sends through Cloudflare Email Service. Without the binding (local development) it logs the email instead. */
export async function sendEmail(env: Bindings, e: Email): Promise<void> {
  const { text, html } = renderEmail(e);
  if (!env.EMAIL) {
    console.log(`[email not sent: no EMAIL binding] to=${e.to} subject=${e.subject}\n${text}`);
    return;
  }
  try {
    await env.EMAIL.send({ to: e.to, from: parseFrom(env.EMAIL_FROM || "FameSurge <no-reply@mail.famesurge.com>"), subject: e.subject, text, html, replyTo: "support@famesurge.com" });
  } catch (err) {
    console.error("email send failed", (err as { code?: string }).code, err);
    throw new EmailError("We couldn't send the email. Try again in a moment.");
  }
}

export const normalizeEmail = (s: string) => s.trim().toLowerCase();
