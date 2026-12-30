/**
 * The Board badge: how many tickets are in flight (green), and beside it how
 * many finished tickets wait for the founder to review and archive (purple,
 * GitHub's merged colour). They review and archives finished tickets to see
 * throughput and wanted the in-flight count on the pill too
 *. bb draws one count per badge, so the count is the in-flight
 * number and BOARD_BADGE_CSS draws the finished number from the label: keep the
 * label shapes "<n> finished to archive, <m> in flight", "<m> in flight" and
 * "<n> finished to archive".
 */
export function boardBadge(items: { status: string }[]): { count: number; label: string } | null {
  // Only tickets an agent is moving: one waiting on their check is counted by the Inbox badge,
  // and on the Board it has no green dot, so counting it here read as wrong.
  const inFlight = items.filter((item) => item.status === "running").length;
  const finished = items.filter((item) => item.status === "done").length;
  const finishedLabel = `${finished} finished to archive`;
  if (inFlight === 0) return finished === 0 ? null : { count: finished, label: finishedLabel };
  const flightLabel = `${inFlight} in flight`;
  return { count: inFlight, label: finished === 0 ? flightLabel : `${finishedLabel}, ${flightLabel}` };
}

const MERGED = "#8957e5";
const GREEN = "#10b981";
const BADGE = '[data-nav-rail-badge="count"]';

/**
 * Colours and corners for the Board badge, black text on both:
 * the in-flight count green at bb's top right, the finished count purple at the
 * bottom left. bb draws the one count it has at the top right, so with nothing
 * in flight that count (then the finished one) moves to the bottom left.
 */
export function boardBadgeCss(): string {
  const board = 'button[aria-label^="Board, "]';
  const pill = `display: flex; align-items: center; justify-content: center; height: 0.875rem; min-width: 0.875rem; padding: 0 0.25rem; border-radius: 9999px; background: ${MERGED}; color: #000; font-size: 0.625rem; font-weight: 600; line-height: 1; font-variant-numeric: tabular-nums;`;
  const rules = [
    `${board} { position: relative; }`,
    `${board}[aria-label*=" in flight"] ${BADGE} > span { background: ${GREEN} !important; color: #000 !important; }`,
    `${board}[aria-label*=" to archive"]:not([aria-label*=" in flight"]) ${BADGE} { top: auto !important; right: auto !important; bottom: -0.25rem !important; left: -0.25rem !important; }`,
    `${board}[aria-label*=" to archive"]:not([aria-label*=" in flight"]) ${BADGE} > span { background: ${MERGED} !important; color: #000 !important; }`,
    `${board}[aria-label*=" finished to archive, "]::after { position: absolute; bottom: -0.25rem; left: -0.25rem; pointer-events: none; ${pill} }`,
  ];
  // The founder wants the full number, not bb's "9+". CSS cannot read a number out of
  // the label, so each count up to 99 has its own rule. The numbered rules are more specific than "99+".
  rules.push(`${board}[aria-label*=" finished to archive, "]::after { content: "99+"; }`);
  for (let n = 1; n <= 99; n += 1) rules.push(`${board}[aria-label*=" finished to archive, "][aria-label^="Board, ${n} finished to archive, "]::after { content: "${n}"; }`);
  // The host truncates numeric badges at 9+. The Factory leaves the exact
  // count in each accessible label and draws the display number from it.
  const numericButtons = [board, 'button[aria-label^="Inbox, "][aria-label$=" waiting on you"]', 'button[aria-label^="Conversations, "][aria-label$=" unread discussions"]', 'button[aria-label="Conversations, 1 unread discussion"]'];
  const numericPills = numericButtons.map((button) => `${button} ${BADGE} > span`);
  rules.push(`${numericPills.join(", ")} { font-size: 0 !important; }`);
  rules.push(`:where(${numericButtons.join(", ")}) ${BADGE} > span::after { content: "99+"; font-size: 0.625rem; }`);
  for (let n = 1; n <= 99; n += 1) {
    const pills = [
      `${board}[aria-label$=" ${n} in flight"]`,
      `${board}[aria-label="Board, ${n} finished to archive"]`,
      `button[aria-label="Inbox, ${n} waiting on you"]`,
      `button[aria-label="Conversations, ${n} unread discussion${n === 1 ? "" : "s"}"]`,
    ].map((button) => `${button} ${BADGE} > span`);
    rules.push(`${pills.map((pill) => `${pill}::after`).join(", ")} { content: "${n}"; font-size: 0.625rem; }`);
  }
  return rules.join("\n");
}
