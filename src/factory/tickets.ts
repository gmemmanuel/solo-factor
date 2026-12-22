// Tickets as files: one folder per ticket in the project's planning vault,
// `Tickets/<KEY> - <title>/ticket.md`, with YAML frontmatter (a closed set of
// fields) and a markdown body ending in an append-only `## Activity` list.
//
// This module is pure (no Node APIs) so the page can import its types and the
// tests can drive every rule. File access lives in ticketStore.ts.
import { z } from "zod";

export const TICKET_TYPES = ["feature", "improvement", "bug", "small-bug", "chore", "experiment"] as const;
export const TICKET_STATUSES = ["backlog", "filed", "later", "done", "canceled"] as const;
export const TICKET_PRIORITIES = ["urgent", "high", "normal", "low"] as const;
/**
 * A ticket's backlog category (stored as `shelf`): one of the project's
 * configured backlog categories, e.g. ideas, product,
 * bugs. Required while a ticket is in the backlog; the backlog's columns are
 * the categories, in the configured order.
 */
export const CATEGORY_ID = /^[a-z][a-z0-9-]{0,30}$/;
export type TicketShelf = string;
/** Statuses whose tickets sit in a backlog category. Later tickets are parked on the Board instead. */
export const SHELVED_STATUSES: ReadonlySet<string> = new Set(["backlog"]);
export type TicketType = (typeof TICKET_TYPES)[number];
export type TicketStatus = (typeof TICKET_STATUSES)[number];
export type TicketPriority = (typeof TICKET_PRIORITIES)[number];

/** Closed statuses: the ticket keeps its folder (there is no archive) but leaves every open view. */
export const CLOSED_TICKET_STATUSES: ReadonlySet<TicketStatus> = new Set(["done", "canceled"]);

const KEY = /^[A-Z][A-Z0-9]*-\d+$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export const ticketFieldsSchema = z.object({
  key: z.string().regex(KEY),
  title: z.string().min(1).max(300),
  type: z.enum(TICKET_TYPES),
  status: z.enum(TICKET_STATUSES),
  priority: z.enum(TICKET_PRIORITIES),
  /** Which backlog column: required for status backlog and later. */
  shelf: z.string().regex(CATEGORY_ID).nullable().default(null),
  /** Manual order inside its status + priority group; lower first. */
  rank: z.number().int(),
  project: z.string().max(120).nullable().default(null),
  blocked_by: z.array(z.string().regex(KEY)).default([]),
  duplicate_of: z.string().regex(KEY).nullable().default(null),
  created: z.string().regex(DATE),
  closed: z.string().regex(DATE).nullable().default(null),
  branch: z.string().max(200).nullable().default(null),
  pr: z.number().int().positive().nullable().default(null),
});
export type TicketFields = z.infer<typeof ticketFieldsSchema>;

/** Frontmatter order on disk. Nothing outside this list is written. */
export const FIELD_ORDER: readonly (keyof TicketFields)[] = [
  "key", "title", "type", "status", "priority", "shelf", "rank", "project", "blocked_by",
  "duplicate_of", "created", "closed", "branch", "pr",
];

export const ticketSchema = ticketFieldsSchema.extend({
  /** The markdown above `## Activity`. */
  body: z.string(),
  /** Activity entries, oldest first; each is "YYYY-MM-DD Who: text", possibly multi-line. */
  activity: z.array(z.string()),
  /** The ticket's folder name inside the tickets folder. */
  folder: z.string(),
});
export type Ticket = z.infer<typeof ticketSchema>;

// ------------------------------------------------------------------ parsing

export class TicketParseError extends Error {}

function unquote(raw: string): string | null | number | string[] {
  const value = raw.trim();
  if (value === "" || value === "~" || value === "null") return null;
  if (value.startsWith('"')) {
    try {
      return JSON.parse(value) as string;
    } catch {
      return value.slice(1, value.endsWith('"') ? -1 : undefined);
    }
  }
  if (value.startsWith("'")) return value.slice(1, value.endsWith("'") ? -1 : undefined).replace(/''/g, "'");
  if (value.startsWith("[")) {
    const inner = value.replace(/^\[/, "").replace(/\]\s*(#.*)?$/, "").trim();
    if (inner === "") return [];
    return inner.split(",").map((part) => String(unquote(part) ?? "")).filter((part) => part !== "");
  }
  const plain = value.replace(/\s+#.*$/, "");
  if (/^-?\d+$/.test(plain)) return Number(plain);
  return plain;
}

/** Split a ticket file into its raw frontmatter values and its body. */
export function parseFrontmatter(text: string): { fields: Record<string, unknown>; body: string } {
  const normalised = text.replace(/\r\n/g, "\n");
  if (!normalised.startsWith("---\n")) throw new TicketParseError("ticket.md has no frontmatter.");
  const end = normalised.indexOf("\n---", 3);
  if (end === -1) throw new TicketParseError("ticket.md frontmatter is not closed.");
  const lines = normalised.slice(4, end).split("\n");
  const after = normalised.slice(end + 4);
  const body = after.startsWith("\n") ? after.slice(1) : after;
  const fields: Record<string, unknown> = {};
  let listKey: string | null = null;
  for (const line of lines) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const item = /^\s+-\s*(.*)$/.exec(line);
    if (item !== null && listKey !== null) {
      const list = (fields[listKey] as string[] | null) ?? [];
      const value = unquote(item[1] ?? "");
      if (value !== null) list.push(String(value));
      fields[listKey] = list;
      continue;
    }
    const pair = /^([A-Za-z_][\w-]*)\s*:(.*)$/.exec(line);
    if (pair === null) throw new TicketParseError(`Cannot read frontmatter line: ${line}`);
    const [, name = "", rest = ""] = pair;
    listKey = rest.trim() === "" ? name : null;
    fields[name] = rest.trim() === "" ? null : unquote(rest);
  }
  return { fields, body };
}

/** Split a body into the part above `## Activity` and its entries. */
export function splitActivity(body: string): { body: string; activity: string[] } {
  const match = /^## Activity[ \t]*$/m.exec(body);
  if (match === null) return { body: body.trim(), activity: [] };
  const above = body.slice(0, match.index).trim();
  const below = body.slice(match.index + match[0].length);
  const activity: string[] = [];
  for (const line of below.split("\n")) {
    if (line.startsWith("- ")) activity.push(line.slice(2));
    else if (activity.length > 0 && (line.startsWith("  ") || line.trim() === "")) {
      activity[activity.length - 1] += `\n${line.startsWith("  ") ? line.slice(2) : ""}`;
    } else if (line.trim() !== "") activity.push(line.trim());
  }
  return { body: above, activity: activity.map((entry) => entry.trimEnd()) };
}

export interface ParsedTicket {
  ticket: Ticket;
  /** Frontmatter fields outside the closed set; they are dropped on the next write. */
  ignored: string[];
}

export function parseTicket(text: string, folder: string): ParsedTicket {
  const { fields, body } = parseFrontmatter(text);
  const ignored = Object.keys(fields).filter((name) => !(FIELD_ORDER as readonly string[]).includes(name));
  const known: Record<string, unknown> = {};
  for (const name of FIELD_ORDER) if (name in fields) known[name] = fields[name];
  // A single blocker written without brackets is still a list.
  if (typeof known.blocked_by === "string") known.blocked_by = [known.blocked_by];
  if (known.blocked_by === null) known.blocked_by = [];
  for (const name of ["created", "closed"] as const) {
    if (known[name] instanceof Date) known[name] = (known[name] as Date).toISOString().slice(0, 10);
  }
  if (typeof known.title === "number") known.title = String(known.title);
  if (typeof known.project === "number") known.project = String(known.project);
  if (typeof known.branch === "number") known.branch = String(known.branch);
  const result = ticketFieldsSchema.safeParse(known);
  if (!result.success) {
    const problem = result.error.issues[0];
    throw new TicketParseError(`${problem?.path.join(".") || "frontmatter"}: ${problem?.message ?? "invalid"}`);
  }
  const split = splitActivity(body);
  return { ticket: { ...result.data, body: split.body, activity: split.activity, folder }, ignored };
}

// -------------------------------------------------------------- serialising

const YAML_WORDS = /^(null|~|true|false|yes|no|on|off|y|n)$/i;

function scalar(value: string): string {
  const plain =
    /^[A-Za-z0-9][^:#\n"'{}[\],&*!|>%@`]*$/.test(value) &&
    !YAML_WORDS.test(value) &&
    !/^-?\d+(\.\d+)?$/.test(value) &&
    !/\s$/.test(value) &&
    !/^\d{4}-\d{2}-\d{2}./.test(value);
  return plain ? value : JSON.stringify(value);
}

function serialiseValue(name: keyof TicketFields, value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return `[${value.map((entry) => scalar(String(entry))).join(", ")}]`;
  if (typeof value === "number") return String(value);
  if (name === "created" || name === "closed") return String(value);
  return scalar(String(value));
}

export function serialiseTicket(ticket: Omit<Ticket, "folder"> & { folder?: string }): string {
  const fields = ticketFieldsSchema.parse(ticket);
  const lines = FIELD_ORDER.map((name) => `${name}: ${serialiseValue(name, fields[name])}`);
  const body = ticket.body.trim();
  const activity = ticket.activity.map((entry) => `- ${entry.split("\n").map((line, index) => (index === 0 || line === "" ? line : `  ${line}`)).join("\n")}`);
  return `---\n${lines.join("\n")}\n---\n\n${body === "" ? "" : `${body}\n\n`}## Activity\n\n${activity.join("\n")}${activity.length > 0 ? "\n" : ""}`;
}

/** The body a new ticket starts with. */
export function templateBody(sections: { productImpact?: string; definitionOfDone?: string; details?: string }): string {
  return [
    "## Product impact",
    "",
    sections.productImpact?.trim() || "",
    "",
    "## Definition of done",
    "",
    sections.definitionOfDone?.trim() || "",
    "",
    "## Details",
    "",
    sections.details?.trim() || "",
  ].join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

// ---------------------------------------------------------------- folders

/** `one ticket - Short title`: characters a filesystem or a notes app rejects are dropped. */
export function folderName(key: string, title: string): string {
  let slug = title.replace(/[\\/:*?"<>|#^[\]\n\r\t]/g, " ").replace(/\s+/g, " ").trim();
  if (slug.length > 60) {
    const cut = slug.slice(0, 60);
    const space = cut.lastIndexOf(" ");
    slug = space > 30 ? cut.slice(0, space) : cut;
  }
  slug = slug.replace(/[ .]+$/, "");
  return slug === "" ? key : `${key} - ${slug}`;
}

/** The key a folder belongs to, or null for a folder that is not a ticket (e.g. `NO-LINEAR - …`). */
export function folderKey(folder: string): string | null {
  const match = /^([A-Z][A-Z0-9]*-\d+)(?: - .*)?$/.exec(folder);
  return match === null ? null : (match[1] ?? null);
}

export function keyNumber(key: string): number {
  return Number(key.slice(key.lastIndexOf("-") + 1));
}

/** The next key: one above the highest number in use for this prefix. */
export function nextKey(prefix: string, keys: Iterable<string>): string {
  let max = 0;
  for (const key of keys) if (key.startsWith(`${prefix}-`)) max = Math.max(max, keyNumber(key));
  return `${prefix}-${max + 1}`;
}

// ---------------------------------------------------------------- ordering

export const STATUS_ORDER: readonly TicketStatus[] = ["filed", "backlog", "later", "done", "canceled"];
export const PRIORITY_ORDER: readonly TicketPriority[] = ["urgent", "high", "normal", "low"];

export function sameGroup(a: Pick<TicketFields, "status" | "priority">, b: Pick<TicketFields, "status" | "priority">): boolean {
  return a.status === b.status && a.priority === b.priority;
}

/** Order inside a group: rank, then key (oldest first) so ties are stable. */
export function compareInGroup(a: Pick<TicketFields, "rank" | "key">, b: Pick<TicketFields, "rank" | "key">): number {
  return a.rank - b.rank || keyNumber(a.key) - keyNumber(b.key);
}

/** The backlog's order: status, then priority, then the manual rank. Closed groups newest first. */
export function compareTickets(a: Ticket, b: Ticket): number {
  const status = STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status);
  if (status !== 0) return status;
  if (CLOSED_TICKET_STATUSES.has(a.status)) return (b.closed ?? "").localeCompare(a.closed ?? "") || keyNumber(b.key) - keyNumber(a.key);
  return PRIORITY_ORDER.indexOf(a.priority) - PRIORITY_ORDER.indexOf(b.priority) || compareInGroup(a, b);
}

export const RANK_STEP = 1000;

export type RankMove = { before: string } | { after: string } | { top: true } | { bottom: true };

/**
 * Where a ticket goes in its group. Returns the ranks to write: usually just
 * the moved ticket's, but every ticket in the group when there is no gap left.
 */
export function rankMove(group: Pick<TicketFields, "key" | "rank">[], key: string, move: RankMove): Map<string, number> {
  const others = group.filter((ticket) => ticket.key !== key).sort(compareInGroup);
  let index: number;
  if ("top" in move) index = 0;
  else if ("bottom" in move) index = others.length;
  else {
    const target = "before" in move ? move.before : move.after;
    const at = others.findIndex((ticket) => ticket.key === target);
    if (at === -1) throw new Error(`${target} is not in the same status and priority group as ${key}.`);
    index = "before" in move ? at : at + 1;
  }
  const prev = others[index - 1]?.rank;
  const next = others[index]?.rank;
  let rank: number | null;
  if (prev === undefined && next === undefined) rank = RANK_STEP;
  else if (prev === undefined) rank = next! - RANK_STEP;
  else if (next === undefined) rank = prev + RANK_STEP;
  else rank = next - prev >= 2 ? Math.floor((prev + next) / 2) : null;
  if (rank !== null) return new Map([[key, rank]]);
  // No room between neighbours: renumber the whole group in its new order.
  const order = [...others.slice(0, index).map((t) => t.key), key, ...others.slice(index).map((t) => t.key)];
  return new Map(order.map((k, i) => [k, (i + 1) * RANK_STEP]));
}

/** The rank that puts a ticket last in a group. */
export function bottomRank(group: Pick<TicketFields, "rank">[]): number {
  return group.length === 0 ? RANK_STEP : Math.max(...group.map((ticket) => ticket.rank)) + RANK_STEP;
}

// ---------------------------------------------------------------- activity

export function activityLine(date: string, who: string, text: string): string {
  const clean = text.replace(/\r\n/g, "\n").trim();
  return `${date} ${who.replace(/[:\n]/g, " ").trim() || "Someone"}: ${clean}`;
}

/** The local calendar date, as the founder reads it. */
export function today(now: number = Date.now()): string {
  return localDate(new Date(now));
}

export function localDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * True when a plan records a passed plan review: a line that reads
 * `PLAN REVIEWED`, alone, bold, or as `Status: PLAN REVIEWED`.
 */
export function planReviewed(plan: string | null): boolean {
  if (plan === null) return false;
  return plan.split("\n").some((line) => /^(?:[Ss]tatus:\s*)?PLAN REVIEWED$/.test(line.replace(/\*/g, "").trim()));
}
