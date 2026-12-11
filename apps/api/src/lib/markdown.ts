import { Marked, type Tokens } from "marked";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const safeHref = (href: string) => /^(https?:\/\/|\/(?!\/)|#|mailto:)/i.test(href.trim());

/**
 * Markdown to HTML for AI output. Raw HTML in the Markdown is shown as text, never run,
 * and only http(s), relative, anchor and mailto links survive.
 */
const md = new Marked({
  gfm: true,
  renderer: {
    html({ text }: Tokens.HTML | Tokens.Tag) {
      return esc(text);
    },
    link({ href, title, tokens }: Tokens.Link) {
      const inner = this.parser.parseInline(tokens);
      if (!safeHref(href)) return inner;
      return `<a href="${esc(href)}"${title ? ` title="${esc(title)}"` : ""}>${inner}</a>`;
    },
    image({ href, title, text }: Tokens.Image) {
      if (!/^https?:\/\//i.test(href)) return esc(text);
      return `<img src="${esc(href)}" alt="${esc(text)}"${title ? ` title="${esc(title)}"` : ""}>`;
    },
  },
});

export function markdownToHtml(markdown: string): string {
  return (md.parse(markdown, { async: false }) as string).trim();
}
