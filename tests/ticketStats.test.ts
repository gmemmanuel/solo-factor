import { describe, expect, it } from "vitest";
import { activeMs, pairTurns, priceFor, summarize, explainTime, wakeKind } from "../src/factory/ticketStats.js";

describe("what a ticket took", () => {
  it("pairs turn starts and ends, counting an open turn to now", () => {
    const turns = pairTurns([
      { type: "end", at: 5 },
      { type: "start", at: 10 },
      { type: "end", at: 40 },
      { type: "start", at: 100 },
    ]);
    expect(turns).toEqual([{ start: 10, end: 40 }, { start: 100, end: null }]);
    expect(activeMs(turns, 130)).toBe(60);
  });

  it("finds a price under a context suffix or a date, and none for an unknown model", () => {
    expect(priceFor("claude-opus-5-5[1m]")?.input).toBe(4);
    expect(priceFor("gpt-6.2-sol")?.output).toBe(10);
    expect(priceFor("gpt-6.3-astra")?.output).toBe(40);
    expect(priceFor("claude-opus-5")).toBeNull();
    expect(priceFor(null)).toBeNull();
  });

  it("preserves timing without logs and leaves unpriced usage out of cost only", () => {
    const threads = [{ stage: "build", sessions: ["a"], turns: [{ start: 0, end: 50 }] }];
    expect(summarize(threads, 100, null)).toMatchObject({ activeMs: 50, usageState: "unavailable", costUsd: null });
    const stats = summarize(threads, 100, { version: 1, failed: [], sessions: [{
      provider: "claude", session: "a", parent: null, cwd: null, branch: null,
      days: { "2026-12-21|unknown": [1, 2, 3, 4], "2026-12-21|claude-opus-5-5": [1e6, 0, 0, 0] },
    }] });
    expect(stats).toMatchObject({ unpricedThreads: 1, costUsd: 4, tokens: { total: 1000010 } });
  });

  it("prices each stage including child logs, without counting cached input twice", () => {
    const meta = { parent: null, cwd: null, branch: null };
    const stats = summarize(
      [
        { stage: "build", sessions: ["a"], turns: [{ start: 0, end: 60_000 }] },
        { stage: "code-review", sessions: ["b"], turns: [{ start: 0, end: 120_000 }] },
        { stage: null, sessions: ["c"], turns: [] },
      ],
      0,
      { version: 1, failed: [], sessions: [
        { ...meta, provider: "codex", session: "a", days: { "2026-12-20|gpt-6.2-sol": [1e5, 9e5, 0, 0] } },
        { ...meta, provider: "codex", session: "child", parent: "a", days: { "2026-12-21|gpt-6.2-sol": [0, 0, 0, 1e4] } },
        { ...meta, provider: "claude", session: "b", days: { "2026-12-21|claude-opus-5-5": [1e3, 1e6, 1e5, 2e4] } },
        { ...meta, provider: "unknown", session: "c", days: { "2026-12-21|mystery": [5, 0, 0, 5] } },
      ] },
    );
    expect(stats.usageState).toBe("complete");
    expect(stats.tokens).toMatchObject({ fresh: 101005, cacheRead: 1.9e6, cacheWrite: 1e5, output: 30005 });
    expect(stats.costUsd).toBeCloseTo(1.494, 3);
    expect(stats.unpricedThreads).toBe(1);
    expect(stats.activeMs).toBe(180_000);
    expect(stats.tokens.total).toBe(1.01e6 + 1.121e6 + 10);
    expect(stats.stages.map((stage) => [stage.stage, stage.costUsd === null ? null : Number(stage.costUsd.toFixed(3))])).toEqual([
      ["build", 0.39],
      ["code-review", 1.104],
      ["other", null],
    ]);
  });
});

describe("where a ticket's time went", () => {
  it("names what woke a thread", () => {
    expect(wakeKind("user", null, "please continue")).toBe("founder");
    expect(wakeKind("user", "solo-factor", "Your background command finished: npm run ci:local")).toBe("ci");
    expect(wakeKind("user", "solo-factor", "Your background command finished: scripts/deploy-edge-functions.sh orders")).toBe("devqa");
    expect(wakeKind("user", "solo-factor", "Your background command finished: bash .context/run.sh")).toBe("tests");
    expect(wakeKind("agent", "solo-factor", "[bb message from thread:thr_1]\n\nMessage from Architect")).toBe("agent");
    expect(wakeKind("user", "solo-factor", "You stopped without reporting APP-1's build")).toBe("stalled");
  });

  it("splits elapsed time by kind, and working wins where threads overlap", () => {
    const m = 60_000;
    const review = { stage: "plan-review", turns: [{ start: 0, end: 10 * m }, { start: 100 * m, end: 110 * m }], wakes: [{ at: 100 * m, kind: "agent" as const }] };
    // The build works 20-40, waits on CI 40-70, works 70-90; the reviewer idles across it.
    const build = { stage: "build", turns: [{ start: 20 * m, end: 40 * m }, { start: 70 * m, end: 90 * m }], wakes: [{ at: 20 * m, kind: "agent" as const }, { at: 70 * m, kind: "ci" as const }] };
    const time = explainTime([review, build], 0, 110 * m);
    // The reviewer's idle stretch (10-100, ended by an agent message) covers 10-20 and 90-100.
    expect(time).toEqual({ working: 60 * m, ci: 30 * m, agent: 20 * m });
  });

  it("counts time no thread covers as between stages", () => {
    const m = 60_000;
    const review = { stage: "plan-review", turns: [{ start: 0, end: 10 * m }], wakes: [] };
    const build = { stage: "build", turns: [{ start: 20 * m, end: 40 * m }, { start: 70 * m, end: 90 * m }], wakes: [{ at: 70 * m, kind: "founder" as const }] };
    expect(explainTime([review, build], 0, 90 * m)).toEqual({ working: 50 * m, between: 10 * m, founder: 30 * m });
  });
});
