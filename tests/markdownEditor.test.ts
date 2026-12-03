// @vitest-environment happy-dom
// The ticket text editor writes back the founder's markdown untouched where they
// did not edit it. Synthetic bodies cover the syntax the vault's tickets use;
// TICKETS_ROUNDTRIP_DIR=<Tickets folder> also runs every real ticket body
// (counts only: no ticket text leaves the machine or lands in a fixture).
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { editorViewCtx } from "@milkdown/kit/core";
import { TextSelection } from "@milkdown/kit/prose/state";
import { loadInto, makeMilkdown, markdownFor, markdownStyle, segmentFor } from "../src/app/markdownEditor";
import { segment, stitch } from "../src/app/markdownStitch";
import { parseTicket } from "../src/factory/tickets";

const BODIES: Record<string, string> = {
  linear: `## Product impact

Checkout answers with a week **sized in distance** for runners, see [the plan](<https://example.com/plan>).

* First bullet with \\[brackets\\] and an escaped \\* star
* Second bullet  
  continued after a hard break
  * nested bullet

---

1. Numbered one
2. Numbered two

> A quote with _emphasis_

\`\`\`ts
const x = 1;
\`\`\`

| Day | Run |
|---|---|
| Mon | 5 km |

- [ ] a task
- [x] a done task

<!-- an html comment -->

Plain closing paragraph with a bare link https://example.com and <mailto:someone@example.com>.
`,
  factory: `## Product impact

- Users see the aim.

## Definition of done

- One
- Two

## Details

Text with \`code\` and a [link](https://example.com).
`,
  empty: "",
  spaced: "\n\nOne paragraph.\n\n\n\nAnother after extra blank lines.\n",
  reference: "See [the spec][spec].\n\n[spec]: https://example.com/spec\n",
};

async function open(text: string) {
  const root = document.createElement("div");
  document.body.appendChild(root);
  const editor = await makeMilkdown(root, text);
  const original = segmentFor(editor, text);
  loadInto(editor, original);
  return { editor, original, markdown: () => markdownFor(editor, original, text) };
}

describe("stitch", () => {
  const seg = segment("A\n\nB\n\nC\n", [{ start: 0, end: 1 }, { start: 3, end: 4 }, { start: 6, end: 7 }], (s) => [s]);
  const eq = (a: string, b: string) => a === b;
  const ser = (nodes: string[]) => nodes.map((n) => `<${n}>`).join("\n\n");
  it("returns the original when nothing changed", () => expect(stitch(seg, ["A", "B", "C"], eq, ser)).toBe("A\n\nB\n\nC\n"));
  it("serialises only the changed block", () => expect(stitch(seg, ["A", "B2", "C"], eq, ser)).toBe("A\n\n<B2>\n\nC\n"));
  it("drops a deleted block and keeps the ending", () => expect(stitch(seg, ["A", "B"], eq, ser)).toBe("A\n\nB\n"));
  it("adds a new block at the end", () => expect(stitch(seg, ["A", "B", "C", "D"], eq, ser)).toBe("A\n\nB\n\nC\n\n<D>\n"));
  it("keeps text the editor does not show", () => {
    const hidden = segment("A\n\n[x]: y\n", [{ start: 0, end: 1 }, { start: 3, end: 9 }], (s) => (s.startsWith("[") ? [] : [s]));
    expect(stitch(hidden, ["A2"], eq, ser)).toBe("<A2>\n\n[x]: y\n");
  });
  it("skips a blank new block", () => expect(stitch(seg, ["A", "", "B", "C"], eq, (n) => (n[0] === "" ? "" : ser(n)))).toBe("A\n\nB\n\nC\n"));
});

describe("markdownStyle", () => {
  it("follows the body's bullets and rules", () => {
    expect(markdownStyle("* a\n* b\n- c\n")).toEqual({ bullet: "*", rule: "-" });
    expect(markdownStyle("- a\n\n***\n")).toEqual({ bullet: "-", rule: "*" });
  });
});

describe("the ticket editor's markdown", () => {
  for (const [name, text] of Object.entries(BODIES)) {
    it(`opens and saves the ${name} body byte-identical`, async () => {
      const { editor, markdown } = await open(text);
      expect(markdown()).toBe(text);
      await editor.destroy();
    });
  }

  it("rewrites only the paragraph that was edited", async () => {
    const text = BODIES.linear!;
    const { editor, markdown } = await open(text);
    editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      // The end of the closing paragraph.
      const end = view.state.doc.content.size - 1;
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, end)).insertText(" Added."));
    });
    const out = markdown();
    const before = text.split("\n");
    const after = out.split("\n");
    const changed = before.filter((line, index) => after[index] !== line);
    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatch(/^Plain closing paragraph/);
    expect(out).toContain("Added.");
    await editor.destroy();
  });

  it("writes a new heading as markdown", async () => {
    const { editor, markdown } = await open("Intro.\n");
    editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const heading = view.state.schema.nodes.heading!.create({ level: 2 }, view.state.schema.text("Details"));
      view.dispatch(view.state.tr.insert(view.state.doc.content.size, heading));
    });
    expect(markdown()).toBe("Intro.\n\n## Details\n");
    await editor.destroy();
  });

  it.skipIf(!process.env.TICKETS_ROUNDTRIP_DIR)("opens and saves every real ticket body unchanged", async () => {
    const dir = process.env.TICKETS_ROUNDTRIP_DIR!;
    const root = document.createElement("div");
    document.body.appendChild(root);
    let identical = 0;
    const different: string[] = [];
    const spilled: string[] = [];
    for (const folder of readdirSync(dir)) {
      let body: string;
      try {
        body = parseTicket(readFileSync(join(dir, folder, "ticket.md"), "utf8"), folder).ticket.body;
      } catch {
        continue;
      }
      const editor = await makeMilkdown(root, body);
      const original = segmentFor(editor, body);
      loadInto(editor, original);
      if (markdownFor(editor, original, body) === body) identical += 1;
      else different.push(folder.split(" ")[0]!);
      // Typing at the very end touches only the last block: everything before it stays byte for byte.
      const last = original.chunks.at(-1);
      if (last !== undefined && last.nodes.length > 0) {
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx);
          const end = TextSelection.atEnd(view.state.doc);
          view.dispatch(view.state.tr.setSelection(end).insertText(" edited"));
        });
        const kept = body.slice(0, body.length - last.source.length - last.after.length);
        if (!markdownFor(editor, original, body).startsWith(kept)) spilled.push(folder.split(" ")[0]!);
      }
      await editor.destroy();
    }
    console.log(`round trip: ${identical} identical, ${different.length} changed${different.length > 0 ? `: ${different.join(", ")}` : ""}`);
    console.log(`an edit at the end changed text above it in ${spilled.length}${spilled.length > 0 ? `: ${spilled.join(", ")}` : ""}`);
    expect(different).toEqual([]);
    expect(spilled).toEqual([]);
  }, 600_000);
});
