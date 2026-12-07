import { describe, expect, it } from "vitest";

import { memoryByCheckout, parseCwds, parseRss, parseSwap } from "../src/factory/machine";

describe("machine meter parsers", () => {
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
