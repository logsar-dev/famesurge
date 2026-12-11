/**
 * HTML to Markdown for the editor's own output: headings, paragraphs, lists, quotes, emphasis,
 * links, images and tables. Not a general converter; Workers have no DOM, so this walks tags with
 * a small tokenizer instead.
 */

type Node = { tag: string; attrs: Record<string, string>; children: Node[] } | string;

const VOID = new Set(["br", "img", "hr"]);
const decode = (s: string) =>
  s
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");

function parse(html: string): Node[] {
  const root: { tag: string; attrs: Record<string, string>; children: Node[] } = { tag: "root", attrs: {}, children: [] };
  const stack = [root];
  const re = /<\/?([a-zA-Z0-9]+)([^>]*)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const top = stack[stack.length - 1]!;
    if (m[3] !== undefined) {
      top.children.push(decode(m[3]));
      continue;
    }
    const tag = m[1]!.toLowerCase();
    if (m[0].startsWith("</")) {
      const i = stack.map((n) => n.tag).lastIndexOf(tag);
      if (i > 0) stack.length = i;
      continue;
    }
    const attrs: Record<string, string> = {};
    for (const a of m[2]!.matchAll(/([a-zA-Z-:]+)\s*=\s*"([^"]*)"/g)) attrs[a[1]!.toLowerCase()] = decode(a[2]!);
    const node = { tag, attrs, children: [] as Node[] };
    top.children.push(node);
    if (!VOID.has(tag) && !m[0].endsWith("/>")) stack.push(node);
  }
  return root.children;
}

const esc = (s: string) => s.replace(/([\\`*_[\]])/g, "\\$1");

function inline(nodes: Node[]): string {
  return nodes
    .map((n) => {
      if (typeof n === "string") return esc(n.replace(/\s+/g, " "));
      const inner = inline(n.children);
      switch (n.tag) {
        case "strong":
        case "b":
          return inner.trim() ? `**${inner}**` : "";
        case "em":
        case "i":
          return inner.trim() ? `*${inner}*` : "";
        case "code":
          return `\`${inner}\``;
        case "a":
          return n.attrs.href ? `[${inner}](${n.attrs.href})` : inner;
        case "img":
          return `![${n.attrs.alt ?? ""}](${n.attrs.src ?? ""})`;
        case "br":
          return "  \n";
        default:
          return inner;
      }
    })
    .join("");
}

function block(n: Node, depth = 0): string {
  if (typeof n === "string") return n.trim() ? esc(n.trim()) : "";
  const kids = n.children;
  switch (n.tag) {
    case "h1":
    case "h2":
    case "h3":
    case "h4":
    case "h5":
    case "h6":
      return `${"#".repeat(Number(n.tag[1]))} ${inline(kids).trim()}`;
    case "p":
      return inline(kids).trim();
    case "blockquote":
      return blocks(kids)
        .split("\n")
        .map((l) => (l ? `> ${l}` : ">"))
        .join("\n");
    case "ul":
    case "ol":
      return kids
        .filter((k): k is Exclude<Node, string> => typeof k !== "string" && k.tag === "li")
        .map((li, i) => {
          const marker = n.tag === "ol" ? `${i + 1}.` : "-";
          const parts = li.children.map((c) => (typeof c !== "string" && (c.tag === "ul" || c.tag === "ol") ? `\n${block(c, depth + 1)}` : typeof c === "string" ? inline([c]) : c.tag === "p" ? inline(c.children) : block(c, depth + 1)));
          return `${"  ".repeat(depth)}${marker} ${parts.join("").trim()}`;
        })
        .join("\n");
    case "img":
      return inline([n]);
    case "hr":
      return "---";
    case "table": {
      const rows: string[][] = [];
      const walk = (x: Node) => {
        if (typeof x === "string") return;
        if (x.tag === "tr")
          rows.push(
            x.children
              .filter((c): c is Exclude<Node, string> => typeof c !== "string" && (c.tag === "td" || c.tag === "th"))
              .map((c) => inline(c.children.flatMap((p) => (typeof p !== "string" && p.tag === "p" ? p.children : [p]))).trim().replace(/\|/g, "\\|")),
          );
        else x.children.forEach(walk);
      };
      walk(n);
      if (rows.length === 0) return "";
      const width = Math.max(...rows.map((r) => r.length));
      const line = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => r[i] ?? "").join(" | ")} |`;
      return [line(rows[0]!), `| ${Array.from({ length: width }, () => "---").join(" | ")} |`, ...rows.slice(1).map(line)].join("\n");
    }
    default:
      return blocks(kids);
  }
}

function blocks(nodes: Node[]): string {
  return nodes
    .map((n) => block(n))
    .filter((s) => s.trim())
    .join("\n\n");
}

export function htmlToMarkdown(html: string): string {
  return blocks(parse(html)).trim();
}
