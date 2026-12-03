/** The pull request a stage report names ("…/pull/2272" or "PR #2272"), or null. No dependencies: the page imports it too. */
export function prFromReport(summary: string): number | null {
  const pr = Number(/\/pull\/(\d+)/.exec(summary)?.[1] ?? /\bPR\s*#?(\d+)/i.exec(summary)?.[1] ?? NaN);
  return Number.isInteger(pr) ? pr : null;
}
