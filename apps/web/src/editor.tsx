import { useEffect } from "react";
import { EditorContent, useEditor, type Editor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Link from "@tiptap/extension-link";
import Placeholder from "@tiptap/extension-placeholder";
import Table from "@tiptap/extension-table";
import TableRow from "@tiptap/extension-table-row";
import TableHeader from "@tiptap/extension-table-header";
import TableCell from "@tiptap/extension-table-cell";

const safeHref = (href: string) => /^(https?:\/\/|\/(?!\/)|#|mailto:)/i.test(href.trim());

const extensions = (placeholder?: string) => [
  StarterKit.configure({ heading: { levels: [2, 3, 4] }, codeBlock: false }),
  Link.configure({ openOnClick: false, autolink: true, protocols: ["http", "https", "mailto"], validate: safeHref, HTMLAttributes: { rel: null, target: null } }),
  Placeholder.configure({ placeholder: placeholder ?? "Start writing…" }),
  Table.configure({ resizable: false, HTMLAttributes: { class: "table-content" } }),
  TableRow,
  TableHeader,
  TableCell,
];

/**
 * The article editor. Content goes in and out as HTML; TipTap's schema keeps only
 * headings, paragraphs, lists, quotes, emphasis and safe links, so pasted or AI HTML can't run scripts.
 */
export function ArticleEditor({ html, onChange, editable = true }: { html: string; onChange: (html: string) => void; editable?: boolean }) {
  const editor = useEditor({
    extensions: extensions("Write the article here, or use “Write draft” to let AI start it."),
    content: html,
    editable,
    onUpdate: ({ editor }) => onChange(editor.isEmpty ? "" : editor.getHTML()),
    editorProps: { attributes: { class: "prose", "aria-label": "Article text" } },
  });

  // Replace the content when it changes from outside (a new AI draft or a restored version).
  useEffect(() => {
    if (editor && html !== (editor.isEmpty ? "" : editor.getHTML())) editor.commands.setContent(html, false);
  }, [html, editor]);

  return (
    <div className="editor">
      {editor && editable && <Toolbar editor={editor} />}
      <EditorContent editor={editor} />
    </div>
  );
}

/** Read-only rendering of HTML through the same schema, for previews of versions and live drafts. */
export function ReadOnlyArticle({ html }: { html: string }) {
  const editor = useEditor({ extensions: extensions(""), content: html, editable: false, editorProps: { attributes: { class: "prose" } } });
  useEffect(() => {
    if (editor && !editor.isDestroyed) editor.commands.setContent(html, false);
  }, [html, editor]);
  return <EditorContent editor={editor} />;
}

function Toolbar({ editor }: { editor: Editor }) {
  const btn = (label: string, active: boolean, run: () => void, title = label) => (
    <button type="button" className={active ? "on" : ""} aria-pressed={active} title={title} onMouseDown={(e) => e.preventDefault()} onClick={run}>
      {label}
    </button>
  );
  const c = () => editor.chain().focus();
  return (
    <div className="toolbar-ed" role="toolbar" aria-label="Formatting">
      {btn("Text", editor.isActive("paragraph"), () => c().setParagraph().run(), "Normal text")}
      {btn("H2", editor.isActive("heading", { level: 2 }), () => c().toggleHeading({ level: 2 }).run(), "Section heading")}
      {btn("H3", editor.isActive("heading", { level: 3 }), () => c().toggleHeading({ level: 3 }).run(), "Sub-heading")}
      <span className="sep" />
      {btn("B", editor.isActive("bold"), () => c().toggleBold().run(), "Bold")}
      {btn("I", editor.isActive("italic"), () => c().toggleItalic().run(), "Italic")}
      {btn("Link", editor.isActive("link"), () => {
        const prev = (editor.getAttributes("link").href as string | undefined) ?? "";
        const href = window.prompt("Link address (https://… or /page-on-this-site)", prev);
        if (href === null) return;
        if (!href.trim()) return void c().unsetLink().run();
        if (!safeHref(href)) return void window.alert("Use an address starting with https://, http:// or /");
        c().extendMarkRange("link").setLink({ href: href.trim() }).run();
      })}
      <span className="sep" />
      {btn("• List", editor.isActive("bulletList"), () => c().toggleBulletList().run(), "Bulleted list")}
      {btn("1. List", editor.isActive("orderedList"), () => c().toggleOrderedList().run(), "Numbered list")}
      {btn("Quote", editor.isActive("blockquote"), () => c().toggleBlockquote().run())}
      {editor.isActive("table") ? (
        <>
          <span className="sep" />
          {btn("+ Row", false, () => c().addRowAfter().run(), "Add a row below")}
          {btn("+ Column", false, () => c().addColumnAfter().run(), "Add a column to the right")}
          {btn("− Row", false, () => c().deleteRow().run(), "Delete this row")}
          {btn("− Column", false, () => c().deleteColumn().run(), "Delete this column")}
          {btn("Delete table", false, () => c().deleteTable().run())}
        </>
      ) : (
        btn("Table", false, () => c().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(), "Insert a table")
      )}
      <span className="sep" />
      {btn("Undo", false, () => c().undo().run())}
      {btn("Redo", false, () => c().redo().run())}
    </div>
  );
}
