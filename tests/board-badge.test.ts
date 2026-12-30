import { describe, expect, it } from "vitest";

import { boardBadge, boardBadgeCss } from "../lib/board-badge";

const items = (...statuses: string[]) => statuses.map((status) => ({ status }));

describe("Board badge", () => {
  it("counts only tickets an agent is moving, as the Board's green dots do; one waiting on the founder is the Inbox's", () => {
    expect(boardBadge(items("running", "running", "needs-founder", "with-owner", "queued"))).toEqual({ count: 2, label: "2 in flight" });
  });
  it("names the finished count first so the stylesheet can draw it in purple beside the in-flight count", () => {
    expect(boardBadge(items("done", "done", "done", "running", "archived"))).toEqual({ count: 1, label: "3 finished to archive, 1 in flight" });
  });
  it("shows the finished count alone when nothing is in flight, and nothing when there is neither", () => {
    expect(boardBadge(items("done", "archived"))).toEqual({ count: 1, label: "1 finished to archive" });
    expect(boardBadge(items("archived", "queued", "cancelled"))).toBeNull();
  });
  it("draws the finished number for each count the label can carry", () => {
    const css = boardBadgeCss();
    expect(css).toContain('[aria-label^="Board, 3 finished to archive, "]::after { content: "3"; }');
    expect(css).toContain("bottom: -0.25rem; left: -0.25rem");
    expect(css).toContain('[aria-label^="Board, 12 finished to archive, "]::after { content: "12"; }');
    expect(css).not.toContain('content: "9+"');
    expect(css).toContain("#8957e5");
  });
  it("draws the full in-flight number where bb writes 9+", () => {
    const css = boardBadgeCss();
    expect(css).toContain('[aria-label$=" 11 in flight"] [data-nav-rail-badge="count"] > span::after');
    expect(css).toContain('[aria-label="Board, 11 finished to archive"] [data-nav-rail-badge="count"] > span::after');
    expect(css).toContain('[aria-label="Inbox, 42 waiting on you"] [data-nav-rail-badge="count"] > span::after');
    expect(css).toContain('[aria-label="Conversations, 99 unread discussions"] [data-nav-rail-badge="count"] > span::after');
    expect(css).toContain('content: "99+"');
    expect(css).not.toContain('[aria-label^="Agents,');
  });
});
