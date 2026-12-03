// The ticket text editor (founder): rich text that shows
// headings, bold, lists and links formatted while you type, like Linear or
// Google Docs, over a body that stays plain markdown for agents.
//
// Milkdown, not Tiptap: Milkdown parses and prints through remark (markdown to
// a markdown tree to editor nodes, no HTML step) and bundled smaller (470 KB
// against 620 KB minified). On the vault's 1,041 ticket bodies its plain
// round trip kept 805 identical or whitespace-only, Tiptap's 164. The rest are
// syntax normalisation, which markdownStitch.ts removes by writing every
// unchanged block back as its original text.
import { Editor, editorViewCtx, parserCtx, remarkCtx, remarkStringifyOptionsCtx, rootCtx, schemaCtx, serializerCtx } from "@milkdown/kit/core";
import {
  commonmark,
  liftListItemCommand,
  syncHeadingIdPlugin,
  toggleEmphasisCommand,
  toggleInlineCodeCommand,
  toggleStrongCommand,
  turnIntoTextCommand,
  wrapInBulletListCommand,
  wrapInHeadingCommand,
  wrapInOrderedListCommand,
} from "@milkdown/kit/preset/commonmark";
import { gfm } from "@milkdown/kit/preset/gfm";
import { history } from "@milkdown/kit/plugin/history";
import { listener, listenerCtx } from "@milkdown/kit/plugin/listener";
import { EditorState } from "@milkdown/kit/prose/state";
import type { Node as ProseNode } from "@milkdown/kit/prose/model";
import { callCommand } from "@milkdown/kit/utils";
import { initialNodes, segment, stitch, type Segmented, type Span } from "./markdownStitch";

export type FormatCommand = "h2" | "h3" | "bold" | "italic" | "code" | "bullets" | "numbers" | "link";

/** What the selection is in, for the toolbar's pressed buttons. */
export type FormatState = ReadonlySet<FormatCommand>;

export interface MarkdownEditor {
  /** The body as markdown: the original text exactly when nothing changed. */
  markdown(): string;
  format(command: FormatCommand, href?: string): void;
  state(): FormatState;
  focus(): void;
  destroy(): void;
}

/** Print new blocks in the style the body already uses, so an edit reads like its neighbours. */
export function markdownStyle(text: string): { bullet: "-" | "*" | "+"; rule: "-" | "*" | "_" } {
  const counts = { "-": 0, "*": 0, "+": 0 };
  for (const match of text.matchAll(/^[ \t]*([-*+])[ \t]+\S/gm)) counts[match[1] as "-" | "*" | "+"] += 1;
  const bullet = (Object.entries(counts) as ["-" | "*" | "+", number][]).reduce((a, b) => (b[1] > a[1] ? b : a), ["-", 0] as ["-" | "*" | "+", number])[0];
  const rule = /^\*{3,}[ \t]*$/m.test(text) && !/^-{3,}[ \t]*$/m.test(text) ? "*" : /^_{3,}[ \t]*$/m.test(text) && !/^-{3,}[ \t]*$/m.test(text) ? "_" : "-";
  return { bullet, rule };
}

interface MdNode {
  children?: { position?: { start: { offset?: number }; end: { offset?: number } } }[];
}

/** Top-level block spans of `text`, from the same remark parser the editor uses. */
function blockSpans(parse: (text: string) => unknown, text: string): Span[] {
  const tree = parse(text) as MdNode;
  return (tree.children ?? []).flatMap((child) => {
    const start = child.position?.start.offset;
    const end = child.position?.end.offset;
    return start === undefined || end === undefined ? [] : [{ start, end }];
  });
}

/** Parse `text` the way the editor will hold it, ready to stitch back. Shared with the tests. */
export function segmentFor(editor: Editor, text: string): Segmented<ProseNode> {
  return editor.action((ctx) => {
    const remark = ctx.get(remarkCtx);
    const parser = ctx.get(parserCtx);
    return segment(text, blockSpans((source) => remark.parse(source), text), (source) => {
      const doc = parser(source);
      const nodes: ProseNode[] = [];
      doc.forEach((node) => {
        nodes.push(node);
      });
      // Text the editor cannot show (a link definition, say) parses to one empty paragraph: keep it hidden instead.
      return nodes.length === 1 && nodes[0]!.type.name === "paragraph" && nodes[0]!.content.size === 0 ? [] : nodes;
    });
  });
}

/** The markdown for the editor's current document, given how it started. */
export function markdownFor(editor: Editor, original: Segmented<ProseNode>, text: string): string {
  return editor.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const schema = ctx.get(schemaCtx);
    const serializer = ctx.get(serializerCtx);
    const current: ProseNode[] = [];
    view.state.doc.forEach((node) => {
      current.push(node);
    });
    const out = stitch(original, current, (a, b) => a.eq(b), (nodes) => serializer(schema.topNodeType.create(null, nodes)));
    // Emptied to nothing, or left as blank as it began.
    return out.trim() === "" && text.trim() === "" ? text : out;
  });
}

/** Build a Milkdown editor in `root` holding `text`, with history and the given style. */
export async function makeMilkdown(root: HTMLElement, text: string, onUpdate?: () => void): Promise<Editor> {
  const style = markdownStyle(text);
  const editor = await Editor.make()
    .config((ctx) => {
      ctx.set(rootCtx, root);
      ctx.update(remarkStringifyOptionsCtx, (options) => ({ ...options, bullet: style.bullet, rule: style.rule }));
      if (onUpdate !== undefined) {
        ctx.get(listenerCtx).updated(() => onUpdate()).selectionUpdated(() => onUpdate());
      }
    })
    // Without heading anchors: that plugin rewrites every heading's id after load, so no heading would compare unchanged.
    .use(commonmark.filter((plugin) => plugin !== syncHeadingIdPlugin))
    .use(gfm)
    .use(history)
    .use(listener)
    .create();
  return editor;
}

/** Load `original` into the editor as its starting document, with an empty undo history. */
export function loadInto(editor: Editor, original: Segmented<ProseNode>): void {
  editor.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const schema = ctx.get(schemaCtx);
    const nodes = initialNodes(original);
    const doc = schema.topNodeType.createAndFill(null, nodes) ?? schema.topNodeType.createAndFill()!;
    view.updateState(EditorState.create({ schema, doc, plugins: view.state.plugins }));
  });
}

export async function createMarkdownEditor(root: HTMLElement, text: string, onUpdate?: () => void): Promise<MarkdownEditor> {
  const editor = await makeMilkdown(root, text, onUpdate);
  const original = segmentFor(editor, text);
  loadInto(editor, original);
  const view = () => editor.action((ctx) => ctx.get(editorViewCtx));
  const state = (): FormatState => {
    const { state } = view();
    const pressed = new Set<FormatCommand>();
    const { $from, from, to, empty } = state.selection;
    const marks = empty ? (state.storedMarks ?? $from.marks()) : [];
    const hasMark = (name: string) => {
      const type = state.schema.marks[name];
      if (type === undefined) return false;
      return empty ? marks.some((mark) => mark.type === type) : state.doc.rangeHasMark(from, to, type);
    };
    if (hasMark("strong")) pressed.add("bold");
    if (hasMark("emphasis")) pressed.add("italic");
    if (hasMark("inlineCode")) pressed.add("code");
    if (hasMark("link")) pressed.add("link");
    const parent = $from.parent;
    if (parent.type.name === "heading" && (parent.attrs.level === 2 || parent.attrs.level === 3)) pressed.add(parent.attrs.level === 2 ? "h2" : "h3");
    for (let depth = $from.depth; depth > 0; depth--) {
      const name = $from.node(depth).type.name;
      if (name === "bullet_list") {
        pressed.add("bullets");
        break;
      }
      if (name === "ordered_list") {
        pressed.add("numbers");
        break;
      }
    }
    return pressed;
  };

  /** Add a link to the selection (or insert the address as one), or remove the link the cursor is in. */
  const link = (href: string | undefined) => {
    const current = view();
    const { state: now } = current;
    const type = now.schema.marks.link;
    if (type === undefined) return;
    const { $from, from, to, empty } = now.selection;
    if (href === undefined) {
      if (!empty) return current.dispatch(now.tr.removeMark(from, to, type));
      // The whole linked run around the cursor.
      const runs: [number, number][] = [];
      let offset = $from.start();
      let open: [number, number] | null = null;
      $from.parent.forEach((child) => {
        const childStart = offset;
        offset += child.nodeSize;
        if (type.isInSet(child.marks) === undefined) open = null;
        else if (open !== null && open[1] === childStart) open[1] = offset;
        else runs.push((open = [childStart, offset]));
      });
      const run = runs.find(([runStart, runEnd]) => runStart <= $from.pos && $from.pos <= runEnd);
      if (run !== undefined) current.dispatch(now.tr.removeMark(run[0], run[1], type));
      return;
    }
    const mark = type.create({ href });
    if (empty) current.dispatch(now.tr.insert(from, now.schema.text(href, [mark])));
    else current.dispatch(now.tr.addMark(from, to, mark));
  };

  return {
    markdown: () => markdownFor(editor, original, text),
    format(command, href) {
      const run = (action: (ctx: Parameters<Parameters<Editor["action"]>[0]>[0]) => unknown) => editor.action(action);
      const pressed = state();
      switch (command) {
        case "h2":
        case "h3":
          run(pressed.has(command) ? callCommand(turnIntoTextCommand.key) : callCommand(wrapInHeadingCommand.key, command === "h2" ? 2 : 3));
          break;
        case "bold":
          run(callCommand(toggleStrongCommand.key));
          break;
        case "italic":
          run(callCommand(toggleEmphasisCommand.key));
          break;
        case "code":
          run(callCommand(toggleInlineCodeCommand.key));
          break;
        case "bullets":
        case "numbers":
          // Pressed again, the list item lifts back to a paragraph.
          run(pressed.has(command) ? callCommand(liftListItemCommand.key) : callCommand(command === "bullets" ? wrapInBulletListCommand.key : wrapInOrderedListCommand.key));
          break;
        case "link":
          link(href);
          break;
      }
      view().focus();
    },
    state,
    focus: () => view().focus(),
    destroy: () => void editor.destroy(),
  };
}
