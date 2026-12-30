import { describe, expect, it } from "vitest";

import { busiestProcesses, cpuBusyPercent, dockerQuitHold, lookAtTestDb, memoryByCheckout, parseCwds, parseEtime, parseRss, parseSwap, testDbUnused, type TestDbIdle } from "../src/factory/machine";

describe("machine meter parsers", () => {
  it("measures normalized host CPU across a sample and refuses reset counters", () => {
    expect(cpuBusyPercent({ total: 1000, idle: 800 }, { total: 1200, idle: 950 })).toBe(25);
    expect(cpuBusyPercent({ total: 1000, idle: 800 }, { total: 500, idle: 100 })).toBeNull();
    expect(cpuBusyPercent({ total: 1000, idle: 800 }, { total: 1000, idle: 800 })).toBeNull();
  });

  it("shows the three busiest processes with just the executable names", () => {
    expect(busiestProcesses("12 126 150.5 /Applications/Test Browser\n10 100 7.4 /usr/sbin/foo\n4 12 17.0 bar\n8 250 5 node\n9 35 0.0 idle")).toEqual([
      { name: "Test Browser", percent: 150.5 },
      { name: "bar", percent: 17 },
      { name: "foo", percent: 7.4 },
    ]);
  });

  it("reads swap from sysctl", () => {
    expect(parseSwap("total = 2048.00M  used = 1536.00M  free = 512.00M  (encrypted)")).toEqual({ totalGb: 2, usedGb: 1.5 });
    expect(parseSwap("")).toBeNull();
  });

  it("sums resident memory of processes working inside each checkout, not beside it", () => {
    const cwds = parseCwds(["p10", "fcwd", "n/w/a", "p11", "fcwd", "n/w/a/sub", "p12", "fcwd", "n/w/ab", "p13", "fcwd", "n/"].join("\n"));
    const rss = parseRss("   10  1048576\n11 524288\n12 2097152\n13 999\n");
    const result = memoryByCheckout(["/w/a/", "/w/none"], cwds, rss);
    expect(result["/w/a/"]).toBeCloseTo(1.5);
    expect(result["/w/none"]).toBe(0);
    const nested = memoryByCheckout(["/w/a", "/w/a/sub"], cwds, rss);
    expect(nested["/w/a"]).toBeCloseTo(1);
    expect(nested["/w/a/sub"]).toBeCloseTo(0.5);
  });
});

describe("docker quit hold", () => {
  const idle = { dockerAgeSeconds: 3 * 3600, msSinceLastQuit: null, commands: ["/usr/bin/login", "node server.js"] };
  it("parses ps etime", () => {
    expect(parseEtime("05:07")).toBe(307);
    expect(parseEtime(" 1:02:03")).toBe(3723);
    expect(parseEtime("2-00:00:01")).toBe(172801);
    expect(parseEtime("")).toBeNull();
  });
  it("quits an idle Docker that has been open a while", () => {
    expect(dockerQuitHold(idle)).toBeNull();
  });
  it("keeps a Docker opened in the last 30 minutes", () => {
    expect(dockerQuitHold({ ...idle, dockerAgeSeconds: 29 * 60 })).toMatch(/30 minutes/);
  });
  it("quits at most once an hour", () => {
    expect(dockerQuitHold({ ...idle, msSinceLastQuit: 59 * 60_000 })).toMatch(/last hour/);
    expect(dockerQuitHold({ ...idle, msSinceLastQuit: 61 * 60_000 })).toBeNull();
  });
  it("keeps Docker while CI or a deploy runs or waits", () => {
    for (const command of [
      "/Users/x/actions-runner/bin/Runner.Worker spawnclient 104 107",
      "/opt/homebrew/bin/supabase functions deploy orders --project-ref abc",
      "docker compose up -d db",
      "node scripts/factory/turn.mjs take api",
    ]) expect(dockerQuitHold({ ...idle, commands: [...idle.commands, command] }), command).toMatch(/needs Docker/);
  });
  it("ignores look-alikes", () => {
    expect(dockerQuitHold({ ...idle, commands: ["vim supabase-notes.md", "node scripts/factory/status.mjs"] })).toBeNull();
  });
});

describe("a leftover test database", () => {
  const MIN = 60_000;
  const db = ["supabase_db_app"];
  /** Looks once a minute from minute `from` to `to`. */
  const watch = (idle: TestDbIdle | null, from: number, to: number, connections: number | null = 0, containers = db) => {
    for (let m = from; m <= to; m++) idle = lookAtTestDb(idle, { containers, connections, now: m * MIN });
    return idle;
  };
  it("is unused after 30 minutes with nobody connected, and not before", () => {
    expect(testDbUnused(watch(null, 0, 29))).toBe(false);
    expect(testDbUnused(watch(null, 0, 30))).toBe(true);
  });
  it("starts over when someone connects, when it cannot be asked, or when it is replaced", () => {
    const nearly = watch(null, 0, 29);
    expect(testDbUnused(watch(watch(nearly, 30, 30, 1), 31, 40))).toBe(false);
    expect(testDbUnused(watch(watch(nearly, 30, 30, null), 31, 40))).toBe(false);
    expect(testDbUnused(watch(nearly, 30, 40, 0, ["supabase_db_other"]))).toBe(false);
  });
  it("starts over after a gap, such as the machine sleeping", () => {
    expect(testDbUnused(watch(watch(null, 0, 10), 60, 70))).toBe(false);
  });
  it("leaves Docker alone while anything else runs in it", () => {
    expect(watch(null, 0, 40, 0, [...db, "supabase_auth_app"])).toBeNull();
    expect(watch(null, 0, 40, 0, [])).toBeNull();
  });
});
