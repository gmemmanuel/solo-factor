// The ticket text, edited as rich text (founder): headings, bold,
// lists and links show formatted while they types; "## " or "- " converts in
// place; a toolbar and the usual shortcuts do the rest. What is saved is
// markdown, unchanged wherever they did not edit (markdownEditor.ts).
//
// Save and Cancel sit in a bar pinned to the panel's bottom edge with the
// toolbar, so on a phone neither ever needs a scroll.
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { FormatCommand, FormatState, MarkdownEditor } from "./markdownEditor";

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const mod = isMac ? "⌘" : "Ctrl+";
const alt = isMac ? "⌥" : "Alt+";

const TOOLS: { command: FormatCommand; label: ReactNode; title: string }[] = [
  { command: "h2", label: "H2", title: `Heading (${mod}${alt}2, or type ## )` },
  { command: "h3", label: "H3", title: `Subheading (${mod}${alt}3, or type ### )` },
  { command: "bold", label: <span className="font-bold">B</span>, title: `Bold (${mod}B)` },
  { command: "italic", label: <span className="font-serif italic">I</span>, title: `Italic (${mod}I)` },
  { command: "bullets", label: "•", title: `Bulleted list (${mod}${alt}8, or type - )` },
  { command: "numbers", label: "1.", title: `Numbered list (${mod}${alt}7, or type 1. )` },
  { command: "code", label: <span className="font-mono">{"</>"}</span>, title: `Code (${mod}E)` },
  { command: "link", label: "Link", title: `Link (${mod}K)` },
];

// How tall the editable area starts: the whole ticket text, or one section of the New ticket form.
const HEIGHT = {
  body: { editor: "[&_.ProseMirror]:min-h-[40vh] sm:[&_.ProseMirror]:min-h-72", loading: "min-h-[40vh] sm:min-h-72" },
  section: { editor: "[&_.ProseMirror]:min-h-20", loading: "min-h-20" },
} as const;

// Formatted text inside the editor, in the panel's own type scale.
const CONTENT = cn(
  "[&_.ProseMirror]:whitespace-pre-wrap [&_.ProseMirror]:break-words [&_.ProseMirror]:outline-none",
  "[&_h1]:mb-2 [&_h1]:mt-4 [&_h1]:text-xl [&_h1]:font-semibold [&_h2]:mb-1.5 [&_h2]:mt-4 [&_h2]:text-lg [&_h2]:font-semibold [&_h3]:mb-1 [&_h3]:mt-3 [&_h3]:font-semibold [&_h4]:mt-3 [&_h4]:font-medium",
  "[&_.ProseMirror>:first-child]:mt-0 [&_p]:my-1.5 [&_ul]:my-1.5 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:my-1.5 [&_ol]:list-decimal [&_ol]:pl-5 [&_li]:my-0.5 [&_li>p]:my-0",
  "[&_li[data-item-type=task]]:-ml-5 [&_li[data-item-type=task]]:flex [&_li[data-item-type=task]]:list-none [&_li[data-item-type=task]]:gap-1.5 [&_li[data-checked=false]]:before:content-['☐'] [&_li[data-checked=true]]:before:content-['☑']",
  "[&_a]:text-primary [&_a]:underline [&_a]:underline-offset-2 [&_strong]:font-semibold [&_em]:italic",
  "[&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[0.85em] [&_pre]:my-2 [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-muted [&_pre]:p-3 [&_pre_code]:bg-transparent [&_pre_code]:p-0",
  "[&_blockquote]:my-2 [&_blockquote]:border-l-2 [&_blockquote]:border-border [&_blockquote]:pl-3 [&_blockquote]:text-muted-foreground [&_hr]:my-4 [&_hr]:border-border",
  "[&_table]:my-2 [&_table]:block [&_table]:overflow-x-auto [&_td]:border [&_td]:border-border [&_td]:px-2 [&_td]:py-1 [&_th]:border [&_th]:border-border [&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_th]:font-medium",
);

/**
 * The toolbar's state, shared by every rich field on a form: it formats the
 * field last focused (the New ticket form has three).
 */
export function useFormatting() {
  const active = useRef<MarkdownEditor | null>(null);
  const [pressed, setPressed] = useState<FormatState>(new Set());
  const [ready, setReady] = useState(false);
  // The link being added: the URL field replaces the toolbar until it is applied or dismissed.
  const [link, setLink] = useState<string | null>(null);
  const activate = (editor: MarkdownEditor) => {
    active.current = editor;
    setReady(true);
    setPressed(editor.state());
  };
  const refresh = (editor: MarkdownEditor | null) => {
    if (editor !== null && editor === active.current) setPressed(editor.state());
  };
  const format = (command: FormatCommand) => {
    const current = active.current;
    if (current === null) return;
    if (command === "link" && !current.state().has("link")) return setLink("https://");
    current.format(command);
    setPressed(current.state());
  };
  const applyLink = () => {
    const href = link?.trim() ?? "";
    setLink(null);
    if (href !== "" && href !== "https://") active.current?.format("link", href);
  };
  return { pressed, ready, link, setLink, activate, refresh, format, applyLink };
}
export type Formatting = ReturnType<typeof useFormatting>;

/** One rich-text field over markdown. `onEditor` hands its editor to the form, which reads its markdown on save. */
export function RichField({
  text,
  formatting,
  onEditor,
  label,
  autoFocus = false,
  onSaveShortcut,
  size = "body",
  testId,
}: {
  text: string;
  formatting: Formatting;
  onEditor: (editor: MarkdownEditor | null) => void;
  label: string;
  autoFocus?: boolean;
  onSaveShortcut?: () => void;
  size?: keyof typeof HEIGHT;
  testId: string;
}) {
  const root = useRef<HTMLDivElement>(null);
  const editor = useRef<MarkdownEditor | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    let made: MarkdownEditor | null = null;
    const element = root.current;
    if (element === null) return;
    void import("./markdownEditor")
      .then(({ createMarkdownEditor }) => createMarkdownEditor(element, text, () => formatting.refresh(made)))
      .then(
        (created) => {
          made = created;
          if (!live) return void created.destroy();
          editor.current = created;
          onEditor(created);
          if (autoFocus) {
            formatting.activate(created);
            created.focus();
          }
        },
        (cause: unknown) => live && setFailed(cause instanceof Error ? cause.message : String(cause)),
      );
    return () => {
      live = false;
      made?.destroy();
      editor.current = null;
      onEditor(null);
    };
    // Built once per opening; `text` is what it opened with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const editable = (element: HTMLElement | null) => element?.querySelector<HTMLElement>(".ProseMirror") ?? null;
  return (
    <>
      <div
        ref={root}
        aria-label={label}
        onFocusCapture={() => editor.current !== null && formatting.activate(editor.current)}
        // A shortcut that only changes the formatting to type next (bold off, say) moves neither text nor selection.
        onKeyUp={() => formatting.refresh(editor.current)}
        onPointerUp={() => formatting.refresh(editor.current)}
        onKeyDown={(event) => {
          const key = event.key.toLowerCase();
          if ((event.metaKey || event.ctrlKey) && key === "k") {
            event.preventDefault();
            formatting.format("link");
          } else if ((event.metaKey || event.ctrlKey) && key === "enter" && onSaveShortcut !== undefined) {
            event.preventDefault();
            onSaveShortcut();
          }
        }}
        // A tap on the field's padding still puts the cursor in it.
        onClick={(event) => event.target === root.current && editable(root.current)?.focus()}
        className={cn(
          "rounded-md border border-input bg-transparent px-3 py-2 text-base leading-relaxed focus-within:border-ring sm:text-sm",
          CONTENT,
          HEIGHT[size].editor,
          editor.current === null && HEIGHT[size].loading,
        )}
        data-testid={testId}
      />
      {failed === null ? null : <p className="text-sm text-destructive" role="alert">The editor did not load: {failed}</p>}
    </>
  );
}

/** The formatting toolbar, or the link address field while a link is being added. */
export function FormatBar({ formatting }: { formatting: Formatting }) {
  const { link, setLink, applyLink, pressed, ready, format } = formatting;
  if (link !== null) {
    return (
      <form
        className="flex min-w-0 flex-1 items-center gap-1.5"
        onSubmit={(event) => {
          event.preventDefault();
          applyLink();
        }}
      >
        <input
          autoFocus
          value={link}
          onChange={(event) => setLink(event.target.value)}
          onKeyDown={(event) => event.key === "Escape" && (event.stopPropagation(), setLink(null))}
          aria-label="Link address"
          className="h-9 min-w-0 flex-1 rounded-md border border-input bg-transparent px-2 text-base sm:h-8 sm:text-sm"
          data-testid="ticket-body-link-input"
        />
        <Button type="submit" size="sm" variant="outline" className="h-9 sm:h-8">Add link</Button>
      </form>
    );
  }
  return (
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-0.5" role="toolbar" aria-label="Formatting" data-testid="ticket-body-toolbar">
      {TOOLS.map((tool) => (
        <button
          key={tool.command}
          type="button"
          title={tool.title}
          aria-label={tool.title}
          aria-pressed={pressed.has(tool.command)}
          disabled={!ready}
          // Keep the editor's selection: a toolbar press must not move focus first.
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => format(tool.command)}
          className={cn(
            "h-9 min-w-9 rounded-md px-2 text-sm text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50 sm:h-8 sm:min-w-8",
            pressed.has(tool.command) && "bg-accent text-foreground",
          )}
          data-testid={`ticket-format-${tool.command}`}
        >
          {tool.label}
        </button>
      ))}
    </div>
  );
}

export function TicketBodyEditor({ text, onSave, onCancel }: { text: string; onSave: (markdown: string) => void; onCancel: () => void }) {
  const formatting = useFormatting();
  const editor = useRef<MarkdownEditor | null>(null);
  const save = () => {
    if (editor.current !== null) onSave(editor.current.markdown());
  };
  return (
    <div className="space-y-2" data-testid="ticket-body-editor">
      <RichField text={text} formatting={formatting} onEditor={(made) => (editor.current = made)} label="Ticket text" autoFocus onSaveShortcut={save} testId="ticket-body-input" />
      <p className="text-xs text-muted-foreground">Type ## for a heading, - for a list. Saved as markdown; Activity is kept separately.</p>
      {/* Pinned to the panel's bottom edge while editing, so Save never needs a scroll (founder, 28 Nov 2026). */}
      <div className="sticky bottom-0 z-10 -mx-5 flex flex-col gap-2 border-t border-border bg-background px-5 py-2 sm:flex-row sm:items-center" data-testid="ticket-body-actions">
        <FormatBar formatting={formatting} />
        <div className="flex gap-2">
          <Button size="sm" className="h-10 flex-1 sm:h-8 sm:flex-none" onClick={save} disabled={!formatting.ready} data-testid="ticket-body-save">Save</Button>
          <Button size="sm" variant="ghost" className="h-10 flex-1 sm:h-8 sm:flex-none" onClick={onCancel} data-testid="ticket-body-cancel">Cancel</Button>
        </div>
      </div>
    </div>
  );
}
