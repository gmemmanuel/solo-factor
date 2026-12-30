/**
 * The Performance page's data: what merged, by type and
 * by the tokens it took; what every agent spent, day by day; and how often an
 * user's own data was fixed by hand. Tokens come from the agents' session
 * logs (`scripts/usage-scan.mjs`), because bb's counter restarts with a session.
 */
import { z } from "zod";

const splitSchema = z.tuple([z.number(), z.number(), z.number(), z.number()]);
export const usageScanSchema = z.object({
  version: z.literal(1),
  failed: z.array(z.string()),
  sessions: z.array(
    z.object({
      provider: z.string(),
      session: z.string().nullable(),
      parent: z.string().nullable(),
      cwd: z.string().nullable(),
      branch: z.string().nullable(),
      /** `day|model` to tokens: new input, read again from cache, written to cache, output. */
      days: z.record(z.string(), splitSchema),
    }),
  ),
});
export type UsageScan = z.infer<typeof usageScanSchema>;

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const qaDetailSchema = z.object({
  day, key: z.string().nullable(), threadId: z.string().nullable(),
  credits: z.number().nonnegative(), paid: z.number().nonnegative(),
});

const activitySchema = z.object({
  day, kind: z.enum(["ticket", "agent", "other"]), key: z.string(), title: z.string(),
  tokens: z.number().nullable(), credits: z.number().nullable(), paid: z.number().nullable(),
});

export const performanceSchema = z.object({
  /** ISO time this was put together. */
  readAt: z.string(),
  today: day,
  /** The first day each agent's logs cover: work before it is missing, not free. */
  since: z.array(z.object({ provider: z.string(), day })),
  tokens: z.array(z.object({ day, tickets: z.number(), agents: z.number(), other: z.number(), cached: z.number() })),
  merged: z.array(z.object({ day, key: z.string(), title: z.string(), type: z.string(), tokens: z.number().nullable() })),
  /** Fixes made straight to a user's data; null when the project has no command for them. */
  fixes: z.array(z.object({ day, what: z.string() })).nullable(),
  /** What test runs' AI calls cost in dollars at list price; null when the project has no command for it. */
  qa: z.array(z.object({ day, credits: z.number(), paid: z.number() })).nullable(),
  activity: z.array(activitySchema).default([]),
  problems: z.array(z.string()),
});
export type Performance = z.infer<typeof performanceSchema>;

/** Who a session worked for: a ticket, a standing agent, or neither. */
type Owner = { kind: "ticket"; key: string } | { kind: "agent"; key: string } | null;

export interface PerformanceInput {
  scan: UsageScan;
  /** The project's folder name (`acme-app`): a session counts when it ran in the project or in one of its checkouts. */
  projectFolder: string;
  /** Ticket keys' prefix (`APP`), to read a key from a branch name; empty when the project has none. */
  keyPrefix: string;
  /** Sessions of the standing agents' threads. */
  agentSessions: ReadonlyMap<string, string>;
  agentOfThread?: ReadonlyMap<string, string>;
  agentLabels?: ReadonlyMap<string, string>;
  qaDetails?: z.infer<typeof qaDetailSchema>[] | null;
  /** bb thread id to the ticket it ran a stage of. */
  ticketOfThread: ReadonlyMap<string, string>;
  tickets: readonly { key: string; title: string; type: string; status: string; closed: string | null; pr: number | null }[];
  fixes: readonly { day: string; what: string }[] | null;
  qa: Performance["qa"];
  problems?: readonly string[];
  now: Date;
}

/** bb checkouts live at `…/worktrees/thr_x-1/<folder>`: the thread the checkout was made for. */
export function threadOfFolder(cwd: string | null): string | null {
  return /\/worktrees\/(thr_[a-z0-9]+)-\d+(?:\/|$)/.exec(cwd ?? "")?.[1] ?? null;
}

export function inProject(cwd: string | null, folder: string): boolean {
  return cwd !== null && folder !== "" && cwd.split("/").includes(folder);
}

export const localDay = (at: Date): string =>
  `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;

/** The ticket a branch names (`app-1298-no-watch` is one ticket), or null. */
export function keyOfBranch(branch: string | null, prefix: string): string | null {
  if (branch === null || prefix === "") return null;
  const match = new RegExp(`(?:^|[^a-z0-9])${prefix.toLowerCase()}-?(\\d+)(?![a-z0-9])`).exec(branch.toLowerCase());
  return match === null ? null : `${prefix.toUpperCase()}-${match[1]}`;
}

export function buildPerformance(input: PerformanceInput): Performance {
  const { scan } = input;
  const sessions = new Map(scan.sessions.flatMap((session) => (session.session === null ? [] : [[session.session, session] as const])));
  const direct = (session: UsageScan["sessions"][number]): Owner => {
    const agent = session.session === null ? undefined : input.agentSessions.get(session.session);
    if (agent !== undefined) return { kind: "agent", key: agent };
    // The checkout is the surest link; a branch name covers work from before the Factory.
    const thread = threadOfFolder(session.cwd);
    const key = (thread === null ? undefined : input.ticketOfThread.get(thread)) ?? (inProject(session.cwd, input.projectFolder) ? keyOfBranch(session.branch, input.keyPrefix) : null);
    return key === null || key === undefined ? null : { kind: "ticket", key };
  };
  /** A sub-agent's session belongs to whoever its parent session works for. */
  const ownerOf = (start: UsageScan["sessions"][number]): Owner => {
    let session: UsageScan["sessions"][number] | undefined = start;
    for (let hops = 0; session !== undefined && hops < 10; hops++) {
      const owner = direct(session);
      if (owner !== null) return owner;
      session = session.parent === null ? undefined : sessions.get(session.parent);
    }
    return null;
  };

  const since = new Map<string, string>();
  const byDay = new Map<string, Performance["tokens"][number]>();
  const byTicket = new Map<string, number>();
  const activity = new Map<string, z.infer<typeof activitySchema>>();
  const titles = new Map(input.tickets.map((ticket) => [ticket.key, ticket.title]));
  const activityOn = (on: string, owner: Owner) => {
    const kind = owner?.kind ?? "other";
    const key = owner?.key ?? "unattributed";
    const id = JSON.stringify([on, kind, key]);
    const existing = activity.get(id);
    if (existing !== undefined) return existing;
    const title = kind === "ticket" ? titles.get(key) ?? key : kind === "agent" ? input.agentLabels?.get(key) ?? key : "Unattributed";
    const row: z.infer<typeof activitySchema> = { day: on, kind, key, title, tokens: null, credits: input.qaDetails == null ? null : 0, paid: input.qaDetails == null ? null : 0 };
    activity.set(id, row);
    return row;
  };
  for (const session of scan.sessions) {
    const owner = ownerOf(session);
    if (owner === null && !inProject(session.cwd, input.projectFolder)) continue;
    for (const [key, [fresh, cached, written, output]] of Object.entries(session.days)) {
      const total = fresh + cached + written + output;
      const on = key.slice(0, 10);
      if (on < (since.get(session.provider) ?? "9999")) since.set(session.provider, on);
      const row = byDay.get(on) ?? { day: on, tickets: 0, agents: 0, other: 0, cached: 0 };
      row[owner === null ? "other" : owner.kind === "ticket" ? "tickets" : "agents"] += total;
      const own = activityOn(on, owner);
      own.tokens = (own.tokens ?? 0) + total;
      row.cached += cached;
      byDay.set(on, row);
      if (owner?.kind === "ticket") byTicket.set(owner.key, (byTicket.get(owner.key) ?? 0) + total);
    }
  }
  for (const detail of input.qaDetails ?? []) {
    const key = detail.key ?? (detail.threadId === null ? undefined : input.ticketOfThread.get(detail.threadId));
    const agent = detail.threadId === null ? undefined : input.agentOfThread?.get(detail.threadId);
    const owner: Owner = key !== undefined ? { kind: "ticket", key } : agent === undefined ? null : { kind: "agent", key: agent };
    const own = activityOn(detail.day, owner);
    own.credits = (own.credits ?? 0) + detail.credits;
    own.paid = (own.paid ?? 0) + detail.paid;
  }
  const tokens = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
  const merged = input.tickets
    .filter((ticket) => ticket.status === "done" && ticket.pr !== null && ticket.closed !== null)
    .map((ticket) => ({ day: ticket.closed!.slice(0, 10), key: ticket.key, title: ticket.title, type: ticket.type, tokens: byTicket.get(ticket.key) ?? null }))
    .sort((a, b) => a.day.localeCompare(b.day) || a.key.localeCompare(b.key));
  return {
    readAt: input.now.toISOString(),
    today: localDay(input.now),
    since: [...since].map(([provider, first]) => ({ provider, day: first })).sort((a, b) => a.day.localeCompare(b.day)),
    tokens,
    merged,
    fixes: input.fixes === null ? null : [...input.fixes].sort((a, b) => a.day.localeCompare(b.day)),
    qa: input.qa,
    activity: [...activity.values()],
    problems: [...(input.problems ?? [])],
  };
}

/** The fixes command's output: one `YYYY-MM-DD<tab>what was fixed` per line. */
export function parseFixes(output: string): { day: string; what: string }[] {
  return output.split("\n").flatMap((line) => {
    const match = /^(\d{4}-\d{2}-\d{2})\t(.+)$/.exec(line.trimEnd());
    return match === null ? [] : [{ day: match[1]!, what: match[2]!.trim().slice(0, 200) }];
  });
}

/** The QA spend command's output: one `YYYY-MM-DD<tab>Claude credits<tab>everything else` per line, in dollars, oldest first. */
export function parseQaSpend(output: string): NonNullable<Performance["qa"]> {
  return output.split("\n").flatMap((line) => {
    const match = /^(\d{4}-\d{2}-\d{2})\t(\d+(?:\.\d+)?)\t(\d+(?:\.\d+)?)$/.exec(line.trimEnd());
    return match === null ? [] : [{ day: match[1]!, credits: Number(match[2]), paid: Number(match[3]) }];
  });
}

/** Detailed rows accompany the legacy daily totals when the project supports attribution. */
export function parseQaDetails(output: string): z.infer<typeof qaDetailSchema>[] | null {
  const lines = output.split("\n");
  if (!lines.includes("qa-details-v1")) return null;
  return lines.flatMap((line) => {
    if (!line.startsWith("qa-detail\t")) return [];
    const parsed = qaDetailSchema.safeParse(JSON.parse(line.slice("qa-detail\t".length)));
    if (!parsed.success) throw new Error("Invalid QA detail row");
    return [parsed.data];
  });
}

export function activityFor(page: Performance, start: string, period: Period, sort: "qa" | "tokens") {
  const byOwner = new Map<string, Performance["activity"][number]>();
  for (const row of page.activity) {
    if (periodStart(row.day, period) !== start) continue;
    const id = JSON.stringify([row.kind, row.key]);
    const total = byOwner.get(id);
    if (!total) {
      byOwner.set(id, { ...row });
      continue;
    }
    for (const field of ["tokens", "credits", "paid"] as const) {
      if (row[field] !== null) total[field] = (total[field] ?? 0) + row[field];
    }
  }
  const spend = (row: Performance["activity"][number]) => (row.credits ?? 0) + (row.paid ?? 0);
  return [...byOwner.values()].sort((a, b) =>
    (sort === "qa" ? spend(b) - spend(a) || (b.tokens ?? -1) - (a.tokens ?? -1) : (b.tokens ?? -1) - (a.tokens ?? -1) || spend(b) - spend(a))
    || a.title.localeCompare(b.title));
}

// ----- periods, shared by the page and its tests

export type Period = "day" | "week" | "month";

/** The first day of the period a day falls in. Weeks start on Monday. */
export function periodStart(on: string, period: Period): string {
  if (period === "day") return on;
  if (period === "month") return `${on.slice(0, 7)}-01`;
  const at = new Date(`${on}T12:00:00Z`);
  at.setUTCDate(at.getUTCDate() - ((at.getUTCDay() + 6) % 7));
  return at.toISOString().slice(0, 10);
}

export function previousPeriod(start: string, period: Period): string {
  const at = new Date(`${start}T12:00:00Z`);
  if (period === "month") at.setUTCMonth(at.getUTCMonth() - 1);
  else at.setUTCDate(at.getUTCDate() - (period === "week" ? 7 : 1));
  return at.toISOString().slice(0, 10);
}

/** How many columns each view shows. */
export const PERIOD_COUNT: Record<Period, number> = { day: 21, week: 12, month: 12 };

/** The latest periods, oldest first, ending with the one today is in. */
export function periodsUpTo(today: string, period: Period, count = PERIOD_COUNT[period]): string[] {
  const out = [periodStart(today, period)];
  while (out.length < count) out.unshift(previousPeriod(out[0]!, period));
  return out;
}

/** Ticket types in the order the charts stack them; anything else is "other". */
export const TYPE_ORDER = ["feature", "improvement", "bug", "small-bug", "other"] as const;
export type MergedType = (typeof TYPE_ORDER)[number];
export const mergedType = (type: string): MergedType => ((TYPE_ORDER as readonly string[]).includes(type) ? (type as MergedType) : "other");
