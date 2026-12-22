/**
 * Where to centre the meter: the window's centre when that is clear, else the
 * nearest clear spot either side. An open side panel puts its tab strip under
 * the centre (founder: the meter blocked the side panel's tabs).
 * Null when nothing in the bar is clear.
 */
export function clearCentre(width: number, windowWidth: number, covers: (left: number, right: number) => boolean): number | null {
  const half = width / 2;
  const middle = windowWidth / 2;
  for (let offset = 0; offset <= middle; offset += 16) {
    for (const centre of offset === 0 ? [middle] : [middle - offset, middle + offset]) {
      if (centre - half < 8 || centre + half > windowWidth - 8) continue;
      if (!covers(centre - half, centre + half)) return centre;
    }
  }
  return null;
}
