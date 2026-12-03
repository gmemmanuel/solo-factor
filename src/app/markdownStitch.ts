// Saving a rich-text edit without rewriting the parts nobody touched.
//
// The ticket body is plain markdown that agents read, and a markdown
// serializer normalises what it prints (`*` bullets become `-`, `<url>` links
// lose their brackets, `---` becomes `***`). So the editor never serialises
// the whole document: the original text is cut into its top-level blocks, each
// block is parsed on its own, and on save every block whose nodes are still
// equal is written back as its original text, byte for byte. Only blocks the
// founder changed or added go through the serializer. Opening and saving with
// no edit therefore returns the original text exactly.
//
// Pure: the editor (markdownEditor.ts) supplies node equality and the
// serializer, so the tests drive every rule without a DOM.

export interface Chunk<N> {
  /** The block's original markdown, without the blank lines around it. */
  source: string;
  /** The editor nodes it parsed to; empty for text the editor does not show (it is always kept). */
  nodes: N[];
  /** The original text between this block and the next one. */
  after: string;
}

export interface Segmented<N> {
  /** Text before the first block (whitespace). */
  prefix: string;
  chunks: Chunk<N>[];
}

export interface Span {
  start: number;
  end: number;
}

/** Cut `text` at the given top-level block spans (offsets into `text`, in order). */
export function segment<N>(text: string, spans: Span[], parse: (source: string) => N[]): Segmented<N> {
  const chunks: Chunk<N>[] = spans.map((span, index) => {
    const source = text.slice(span.start, span.end);
    const next = index + 1 < spans.length ? spans[index + 1]!.start : text.length;
    return { source, nodes: parse(source), after: text.slice(span.end, next) };
  });
  return { prefix: spans.length === 0 ? text : text.slice(0, spans[0]!.start), chunks };
}

/** The editor's starting nodes: every block's nodes in order. */
export function initialNodes<N>(segmented: Segmented<N>): N[] {
  return segmented.chunks.flatMap((chunk) => chunk.nodes);
}

/**
 * The markdown for `current` (the editor's top-level nodes now). Original
 * blocks still present unchanged keep their text and the spacing that followed
 * them; everything else is serialised and joined with one blank line.
 */
export function stitch<N>(original: Segmented<N>, current: N[], eq: (a: N, b: N) => boolean, serialize: (nodes: N[]) => string): string {
  const chunks = original.chunks;
  const at = (i: number, j: number): boolean => {
    const nodes = chunks[i]!.nodes;
    if (j + nodes.length > current.length) return false;
    return nodes.every((node, k) => eq(node, current[j + k]!));
  };
  // Longest run of original blocks kept in order (a diff over blocks). Blocks
  // with no nodes always match, so hidden text is never dropped.
  const rows = chunks.length + 1;
  const cols = current.length + 1;
  const best = new Int32Array(rows * cols);
  for (let i = chunks.length - 1; i >= 0; i--) {
    for (let j = current.length; j >= 0; j--) {
      let value = Math.max(best[(i + 1) * cols + j]!, j < current.length ? best[i * cols + j + 1]! : 0);
      if (at(i, j)) value = Math.max(value, 1 + best[(i + 1) * cols + j + chunks[i]!.nodes.length]!);
      best[i * cols + j] = value;
    }
  }
  type Piece = { kind: "kept"; index: number } | { kind: "new"; nodes: N[] };
  const pieces: Piece[] = [];
  let i = 0;
  let j = 0;
  const pushNew = (node: N) => {
    const last = pieces[pieces.length - 1];
    if (last?.kind === "new") last.nodes.push(node);
    else pieces.push({ kind: "new", nodes: [node] });
  };
  // Originals removed since the last kept block: a new node that follows
  // stands in their place, so it is written before any hidden text after them.
  let replaced = 0;
  const optimal = (i2: number, j2: number) => best[i * cols + j] === (i2 < chunks.length || j2 < current.length ? best[i2 * cols + j2]! : 0);
  while (i < chunks.length || j < current.length) {
    const chunk = chunks[i];
    const hidden = chunk !== undefined && chunk.nodes.length === 0;
    if (chunk !== undefined && !hidden && at(i, j) && best[i * cols + j] === 1 + best[(i + 1) * cols + j + chunk.nodes.length]!) {
      pieces.push({ kind: "kept", index: i });
      j += chunk.nodes.length;
      i += 1;
      replaced = 0;
    } else if (chunk !== undefined && !hidden && optimal(i + 1, j)) {
      i += 1; // this original block was removed or changed
      replaced += 1;
    } else if (hidden && !(replaced > 0 && j < current.length && optimal(i, j + 1))) {
      pieces.push({ kind: "kept", index: i });
      i += 1;
    } else {
      if (hidden) replaced -= 1;
      pushNew(current[j]!);
      j += 1;
    }
  }
  // Blank new pieces (an empty paragraph left by Enter) add nothing.
  type Rendered = { kind: "kept"; index: number } | { kind: "new"; text: string };
  const rendered: Rendered[] = pieces
    .map((piece): Rendered => (piece.kind === "kept" ? piece : { kind: "new", text: serialize(piece.nodes).replace(/\n+$/, "") }))
    .filter((piece) => piece.kind === "kept" || piece.text.trim() !== "");
  // Spacing next to an edited block stays as it was when the block it replaced sat there.
  const kept = new Set(rendered.flatMap((piece) => (piece.kind === "kept" ? [piece.index] : [])));
  const removed = (index: number) => index >= 0 && index < chunks.length && !kept.has(index);
  let out = original.prefix;
  rendered.forEach((piece, index) => {
    const next = rendered[index + 1];
    if (piece.kind === "kept") {
      const chunk = chunks[piece.index]!;
      out += chunk.source;
      // The original spacing survives when the next original block still follows it, or at the end.
      if (next === undefined) out += piece.index === chunks.length - 1 ? chunk.after : trailing(original);
      else if (next.kind === "kept" ? next.index === piece.index + 1 : removed(piece.index + 1)) out += chunk.after;
      else out += "\n\n";
    } else {
      out += piece.text;
      if (next === undefined) out += trailing(original);
      else out += next.kind === "kept" && removed(next.index - 1) ? chunks[next.index - 1]!.after : "\n\n";
    }
  });
  return out;
}

/** How the original text ended (its final newline, if any). */
function trailing<N>(original: Segmented<N>): string {
  const last = original.chunks[original.chunks.length - 1];
  return last === undefined ? (original.prefix.endsWith("\n") ? "\n" : "") : last.after;
}
