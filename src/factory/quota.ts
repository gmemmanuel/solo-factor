/** Claude's shared subscription error can carry a local clock time without a structured reset. */
export function claudeResetFromDetail(detail: string, now: number): number | null {
  const match = /\b5-hour limit\s*·\s*resets (1[0-2]|[1-9]):([0-5]\d)\s*(am|pm)\s*\(([^)]+)\)/i.exec(detail);
  if (match === null) return null;

  let clock: Intl.DateTimeFormat;
  try {
    clock = new Intl.DateTimeFormat("en-US", { timeZone: match[4], hour: "numeric", minute: "2-digit", hour12: true });
  } catch {
    return null;
  }
  const target = `${match[1]}:${match[2]} ${match[3]!.toUpperCase()}`;
  // Search real instants so midnight and either side of a DST change use the
  // reported time zone. A 5-hour window cannot reset more than five hours out.
  const minute = 60_000;
  const start = Math.floor(now / minute) * minute;
  for (let time = start; time <= now + 5 * 60 * minute; time += minute) {
    if (clock.format(time) === target) return Math.max(time, now);
  }
  return null;
}
