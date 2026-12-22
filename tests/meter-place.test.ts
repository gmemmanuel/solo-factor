import { describe, expect, it } from "vitest";

import { clearCentre } from "../lib/meter-place";

// Obstacles as [left, right] spans along the header bar.
const coveredBy = (...spans: [number, number][]) => (left: number, right: number) => spans.some(([a, b]) => left < b && right > a);

describe("where the memory meter sits in the header bar", () => {
  it("stays centred when nothing is under it", () => {
    expect(clearCentre(240, 1470, coveredBy([0, 200]))).toBe(735);
  });

  it("moves off an open side panel's tabs to the nearest clear spot", () => {
    // Page title at 250-330, side panel tabs from 590 to 900.
    const centre = clearCentre(240, 1470, coveredBy([250, 330], [590, 900]))!;
    expect(centre - 120 >= 900 || (centre - 120 >= 330 && centre + 120 <= 590)).toBe(true);
    expect(Math.abs(centre - 735)).toBeLessThanOrEqual(400);
  });

  it("gives up (null) when the whole bar is full", () => {
    expect(clearCentre(240, 1470, coveredBy([0, 1470]))).toBeNull();
  });
});
