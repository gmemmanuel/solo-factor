import { nameToEmoji } from "gemoji";
import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";

const shortcode = /(?<!\\):([+\-\w]+):/g;
const names = Object.keys(nameToEmoji).sort();
const popular = ["smile", "wave", "tada", "+1", "heart", "fire"];

export function emojiCompletions(text: string, caret: number) {
  const token = /(?:^|[\s(])(:[+\-\w]*)$/.exec(text.slice(0, caret))?.[1];
  const suffix = /^[+\-\w]*:?/.exec(text.slice(caret))?.[0] ?? "";
  if (!token || suffix.endsWith(":")) return null;
  const prefix = token.slice(1).toLowerCase();
  const matches = prefix ? names.filter(name => name.startsWith(prefix)) : popular;
  return {
    from: caret - token.length,
    to: caret + suffix.length,
    options: matches.slice(0, 6).map(name => ({ name, emoji: nameToEmoji[name]! })),
  };
}

/** Expand only text in the rendered message. Keep the source, links, and code intact. */
export function conversationEmoji(markdown: string): string {
  if (!/:[+\-\w]+:/.test(markdown)) return markdown;
  const replacements: { start: number; end: number; emoji: string }[] = [];

  function visit(node: Nodes) {
    if (node.type === "text" && node.position) {
      const { start, end } = node.position;
      const offset = start.offset ?? 0;
      const source = markdown.slice(offset, end.offset);
      for (const match of source.matchAll(shortcode)) {
        const name = match[1]!;
        if (!Object.hasOwn(nameToEmoji, name)) continue;
        const at = offset + match.index;
        replacements.push({ start: at, end: at + match[0].length, emoji: nameToEmoji[name]! });
      }
    } else if ("children" in node) {
      for (const child of node.children) visit(child);
    }
  }

  visit(fromMarkdown(markdown));
  let rendered = markdown;
  for (const { start, end, emoji } of replacements.reverse()) {
    rendered = rendered.slice(0, start) + emoji + rendered.slice(end);
  }
  return rendered;
}
