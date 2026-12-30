import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import { renameSync, rmSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { activityFor, buildPerformance, keyOfBranch, parseFixes, parseQaDetails, parseQaSpend, periodStart, periodsUpTo, usageScanSchema, type UsageScan } from "../src/factory/performance.js";

const total = (scan: UsageScan) => scan.sessions.flatMap((session) => Object.values(session.days)).flat().reduce((sum, value) => sum + value, 0);

describe("reading the agents' logs", () => {
  const codexTokens = (at: string, input: number, output: number, lastInput: number, lastOutput: number, cached = 0) =>
    JSON.stringify({ timestamp: at, type: "event_msg", payload: { type: "token_count", info: {
      total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output },
      last_token_usage: { input_tokens: lastInput, cached_input_tokens: cached, output_tokens: lastOutput },
    } } });
  const claude = (id: string, at: string, output: number) =>
    JSON.stringify({ type: "assistant", timestamp: at, sessionId: "s-claude", cwd: "/w/app", gitBranch: "app-9-x", message: { id, model: "claude-opus-5-5", usage: { input_tokens: 1, cache_read_input_tokens: 100, cache_creation_input_tokens: 10, output_tokens: output } } });
  const setup = () => {
    const home = mkdtempSync(join(tmpdir(), "usage-"));
    mkdirSync(join(home, ".codex/sessions/2026/12/01"), { recursive: true });
    mkdirSync(join(home, ".codex/archived_sessions"), { recursive: true });
    mkdirSync(join(home, ".claude/projects/app"), { recursive: true });
    const cache = join(home, "cache.json");
    const run = () => usageScanSchema.parse(JSON.parse(execFileSync(process.execPath, ["scripts/usage-scan.mjs", cache], { env: { ...process.env, HOME: home, TZ: "UTC" }, encoding: "utf8" })));
    return { home, run };
  };

  it("adds up a Codex session once: repeats add nothing, and a fork leaves out what it inherited", () => {
    const { home, run } = setup();
    const file = join(home, ".codex/sessions/2026/12/01/rollout-a.jsonl");
    writeFileSync(file, [
      JSON.stringify({ timestamp: "2026-12-01T10:00:00Z", type: "session_meta", payload: { id: "s-a", parent_thread_id: "s-parent", cwd: "/w/app", git: { branch: "app-1-a" } } }),
      JSON.stringify({ timestamp: "2026-12-01T10:00:00Z", type: "turn_context", payload: { model: "gpt-6.2-sol" } }),
      codexTokens("2026-12-01T10:00:01Z", 5000, 50, 100, 5, 90),
      codexTokens("2026-12-01T10:00:02Z", 5000, 50, 100, 5, 90),
      codexTokens("2026-12-02T10:00:00Z", 5200, 60, 200, 10, 90),
    ].join("\n") + "\n");
    const scan = run();
    expect(scan.sessions).toEqual([{ provider: "codex", session: "s-a", parent: "s-parent", cwd: "/w/app", branch: "app-1-a", days: { "2026-12-01|gpt-6.2-sol": [10, 90, 0, 5], "2026-12-02|gpt-6.2-sol": [200, 0, 0, 10] } }]);
    // Codex later compresses and archives the file: the same session, not a second one.
    writeFileSync(join(home, ".codex/archived_sessions/rollout-a.jsonl.gz"), gzipSync("whatever"));
    rmSync(file);
    expect(total(run())).toBe(315);
  });

  it("counts a Claude message once however many lines it takes, and reads only what was added since", () => {
    const { home, run } = setup();
    const file = join(home, ".claude/projects/app/s-claude.jsonl");
    writeFileSync(file, `${claude("m1", "2026-12-01T10:00:00Z", 1)}\n${claude("m1", "2026-12-01T10:00:01Z", 20)}\n`);
    expect(total(run())).toBe(131);
    // The same message goes on, a new one follows, and a line is still being written.
    appendFileSync(file, `${claude("m1", "2026-12-01T10:00:02Z", 30)}\n${claude("m2", "2026-12-01T11:00:00Z", 5)}\n${claude("m3", "2026-12-01T12:00:00Z", 7).slice(0, 80)}`);
    expect(total(run())).toBe(141 + 116);
    appendFileSync(file, `${claude("m3", "2026-12-01T12:00:00Z", 7).slice(80)}\n`);
    expect(total(run())).toBe(141 + 116 + 118);
    expect(total(run())).toBe(141 + 116 + 118);
  });

  it("starts a file again when it was rewritten shorter", () => {
    const { home, run } = setup();
    const file = join(home, ".claude/projects/app/s-claude.jsonl");
    writeFileSync(file, `${claude("m1", "2026-12-01T10:00:00Z", 1)}\n${claude("m2", "2026-12-01T10:00:01Z", 1)}\n`);
    expect(total(run())).toBe(224);
    writeFileSync(`${file}.new`, `${claude("m1", "2026-12-01T10:00:00Z", 1)}\n`);
    renameSync(`${file}.new`, file);
    expect(total(run())).toBe(112);
  });
});

describe("the Performance page's data", () => {
  const session = (over: Partial<UsageScan["sessions"][number]>, tokens = 100, on = "2026-12-10") => ({ provider: "codex", session: null, parent: null, cwd: "/w/acme-app", branch: null, days: { [`${on}|m`]: [tokens, 0, 0, 0] as [number, number, number, number] }, ...over });
  const build = (sessions: UsageScan["sessions"], over = {}) =>
    buildPerformance({
      scan: { version: 1, failed: [], sessions },
      projectFolder: "acme-app",
      keyPrefix: "APP",
      agentSessions: new Map([["s-architect", "architect"]]),
      ticketOfThread: new Map([["thr_abc", "APP-1"]]),
      tickets: [
        { key: "APP-1", title: "One", type: "bug", status: "done", closed: "2026-12-11", pr: 5 },
        { key: "APP-2", title: "Two", type: "feature", status: "done", closed: "2026-08-02", pr: 6 },
        { key: "APP-3", title: "Closed without merging", type: "bug", status: "done", closed: "2026-12-11", pr: null },
        { key: "APP-4", title: "Still open", type: "bug", status: "filed", closed: null, pr: null },
      ],
      fixes: null,
      qa: null,
      now: new Date(2026, 11, 12, 9),
      ...over,
    });

  it("ties a session to its ticket by checkout, by branch, and through its parent session", () => {
    const result = build([
      session({ cwd: "/x/worktrees/thr_abc-1/acme-app", session: "s1" }, 100),
      session({ cwd: "/tmp/elsewhere", session: "s2", parent: "s1" }, 10),
      session({ branch: "sam/app-2-two" }, 7, "2026-08-01"),
      session({ session: "s-architect" }, 1000),
      session({}, 5),
      session({ cwd: "/w/another-project", branch: "app-1-lookalike" }, 9999),
    ]);
    expect(result.tokens).toEqual([
      { day: "2026-08-01", tickets: 7, agents: 0, other: 0, cached: 0 },
      { day: "2026-12-10", tickets: 110, agents: 1000, other: 5, cached: 0 },
    ]);
    expect(result.merged.map(({ key, tokens }) => [key, tokens])).toEqual([["APP-2", 7], ["APP-1", 110]]);
    expect(result.since).toEqual([{ provider: "codex", day: "2026-08-01" }]);
  });

  it("joins usage on work day, groups standing agents, and ranks the selected period", () => {
    const output = [
      "2026-12-10\t5\t2", "qa-details-v1",
      'qa-detail\t{"day":"2026-12-10","key":"APP-1","threadId":null,"credits":2,"paid":1}',
      'qa-detail\t{"day":"2026-12-11","key":null,"threadId":"thr_agent","credits":3,"paid":1}',
      'qa-detail\t{"day":"2026-12-11","key":null,"threadId":"thr_ticket","credits":4,"paid":2}',
    ].join("\n");
    const page = build([
      session({ branch: "app-1-fix" }, 100),
      session({ branch: "app-1-fix" }, 200, "2026-12-11"),
      session({ session: "s-architect" }, 30, "2026-12-11"),
    ], {
      qa: parseQaSpend(output), qaDetails: parseQaDetails(output),
      ticketOfThread: new Map([["thr_ticket", "APP-4"]]),
      agentOfThread: new Map([["thr_agent", "architect"]]),
      agentLabels: new Map([["architect", "Architect"]]),
    });
    expect(activityFor(page, "2026-12-10", "day", "qa").map(({ key, tokens, credits }) => [key, tokens, credits])).toEqual([["APP-1", 100, 2]]);
    expect(activityFor(page, "2026-12-07", "week", "qa").map(({ title, tokens, credits, paid }) => [title, tokens, credits, paid])).toEqual([
      ["Still open", null, 4, 2], ["Architect", 30, 3, 1], ["One", 300, 2, 1],
    ]);
    expect(activityFor(page, "2026-12-01", "month", "tokens").map(({ key }) => key)).toEqual(["APP-1", "architect", "APP-4"]);
    expect(parseQaDetails("2026-12-10\t5\t2")).toBeNull();
  });

  it("shows a merged ticket with no logs as unknown, never as zero", () => {
    expect(build([]).merged.map(({ tokens }) => tokens)).toEqual([null, null]);
  });

  it("reads a key from a branch only when it is the whole number", () => {
    expect(keyOfBranch("app-1298-no-watch", "APP")).toBe("APP-1298");
    expect(keyOfBranch("sam/APP-12", "APP")).toBe("APP-12");
    expect(keyOfBranch("mechanic/adapp-12", "APP")).toBeNull();
    expect(keyOfBranch("app-12", "")).toBeNull();
  });

  it("starts weeks on Monday and steps months of any length", () => {
    expect(periodStart("2026-12-20", "week")).toBe("2026-12-14");
    expect(periodStart("2026-12-21", "week")).toBe("2026-12-21");
    expect(periodsUpTo("2026-03-31", "month", 3)).toEqual(["2026-01-01", "2026-02-01", "2026-03-01"]);
    expect(periodsUpTo("2026-12-20", "week", 2)).toEqual(["2026-12-07", "2026-12-14"]);
  });

  it("reads the fixes command's lines and ignores the rest", () => {
    expect(parseFixes("2026-12-01\tAda's order\nnoise\n2026-12-02\t Ben's address \n")).toEqual([{ day: "2026-12-01", what: "Ada's order" }, { day: "2026-12-02", what: "Ben's address" }]);
    expect(parseQaSpend("2026-12-01\t1.2500\t3\nnoise\n2026-12-02\tNaN\t3\n")).toEqual([{ day: "2026-12-01", credits: 1.25, paid: 3 }]);
  });
});
