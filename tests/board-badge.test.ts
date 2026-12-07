import { describe, expect, it } from "vitest";

import { boardBadge } from "../lib/board-badge";

const items = (...statuses: string[]) => statuses.map((status) => ({ status }));

describe("Board badge", () => {
  it("is the green dot while tickets move and nothing waits to be archived", () => {
    expect(boardBadge(items("running", "running", "queued"))).toEqual({ label: "2 tickets moving" });
  });
  it("counts finished tickets waiting to be archived, ending in moving so the count stays green", () => {
    expect(boardBadge(items("done", "done", "done", "running", "archived"))).toEqual({ count: 3, label: "3 finished to archive, 1 ticket moving" });
  });
  it("counts finished tickets when nothing moves, and is empty when there is neither", () => {
    expect(boardBadge(items("done", "archived"))).toEqual({ count: 1, label: "1 finished to archive" });
    expect(boardBadge(items("archived", "queued"))).toBeNull();
  });
});
