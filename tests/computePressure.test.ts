import { expect, it } from "vitest";
// @ts-expect-error The standalone bb automation is plain Node JavaScript.
import { assess } from "../scripts/compute-pressure-watch.mjs";

it("wakes after sustained host load and suppresses repeated prompts", () => {
  const start = 10_000_000;
  const step = 300_000;
  let result = assess(null, { total: 0, idle: 0, pid: null }, start);
  for (let i = 1; i <= 3; i++) {
    result = assess(result.state, { total: i * 200, idle: i * 40, pid: null }, start + i * step);
    expect(result.alert).toBe(i === 3);
  }
  const quiet = assess({ ...result.state, lastAlert: start + 3 * step },
    { total: 800, idle: 160, pid: null }, start + 4 * step);
  expect(quiet.alert).toBe(false);
});

it("tracks a repeated high-CPU process and resets after sleep or a different process", () => {
  const start = 10_000_000;
  const load = { total: 100, idle: 90, pid: 45 };
  const first = assess(null, load, start);
  const second = assess(first.state, load, start + 300_000);
  expect(assess(second.state, load, start + 600_000).alert).toBe(true);
  expect(assess(second.state, { ...load, pid: 46 }, start + 600_000).alert).toBe(false);
  expect(assess(second.state, load, start + 3_600_000).alert).toBe(false);
});
