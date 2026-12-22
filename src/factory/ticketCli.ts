// `bb solo-factor ticket …`: the project's tickets for agents and scripts. The
// agent tools in server.ts call the same functions.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parsePriority, parseStatus, parseType, TicketError, type TicketPatch, type TicketStore } from "./ticketStore.js";
import { CLOSED_TICKET_STATUSES, type RankMove, type Ticket } from "./tickets.js";

export const TICKET_USAGE = [
  "bb solo-factor ticket new --type feature|improvement|bug|small-bug|chore|experiment --title <text> --priority urgent|high|normal|low [--status filed|backlog|later] [--category <id>] [--project-name <workstream>] [--blocked-by <KEY>]… [--body <markdown> | --body-file <path>]",
  "bb solo-factor ticket show <KEY> [--json]",
  "bb solo-factor ticket list [--status <status>]… [--type <type>]… [--all] [--json]",
  "bb solo-factor ticket set <KEY> [--status <s>] [--priority <p>] [--type <t>] [--category <id|none>] [--project-name <workstream|none>] [--title <text>] [--branch <name|none>] [--pr <number|none>] [--duplicate-of <KEY|none>] [--body <markdown> | --body-file <path>]   # the body replaces the old one: read it first",
  "bb solo-factor ticket block <KEY> --by <KEY>      bb solo-factor ticket unblock <KEY> --by <KEY>",
  "bb solo-factor ticket rank <KEY> --before <KEY> | --after <KEY> | --top | --bottom",
  "bb solo-factor ticket note <KEY> <text…> | --text-file <path>",
  "  --category is one of the project's backlog categories (bb solo-factor config shows backlogCategories); a backlog ticket needs one.",
  "  --project is always the bb project id; a ticket's own project (its workstream tag) is --project-name.",
  "  Any of them: [--path <tickets folder> [--sync-command <cmd>]] to use a folder other than the project's; [--as <name>] to sign Activity when not run from a thread",
].join("\n");

/** One line per ticket, for lists an agent reads. */
export function ticketLine(ticket: Ticket): string {
  const extras = [
    ticket.project === null ? "" : `[${ticket.project}]`,
    ticket.blocked_by.length === 0 ? "" : `blocked by ${ticket.blocked_by.join(", ")}`,
    ticket.duplicate_of === null ? "" : `duplicate of ${ticket.duplicate_of}`,
    ticket.pr === null ? "" : `PR #${ticket.pr}`,
  ].filter((part) => part !== "");
  return `${ticket.key}  ${ticket.status} · ${ticket.priority} · ${ticket.type}  ${ticket.title}${extras.length > 0 ? `  ${extras.join("  ")}` : ""}`;
}

export function ticketPath(store: TicketStore, ticket: Ticket): string {
  return join(store.root, ticket.folder, "ticket.md");
}

/** The whole ticket as its file reads, with where it lives. */
export function showTicket(store: TicketStore, ticket: Ticket): string {
  return `${ticketPath(store, ticket)}\n\n${readFileSync(ticketPath(store, ticket), "utf8")}`;
}

export function listTickets(store: TicketStore, filter: { statuses?: string[]; types?: string[]; all?: boolean }): Ticket[] {
  const statuses = (filter.statuses ?? []).map((s) => parseStatus(s)!);
  const types = (filter.types ?? []).map((t) => parseType(t)!);
  return store.list().tickets.filter(
    (ticket) =>
      (statuses.length > 0 ? statuses.includes(ticket.status) : filter.all === true || !CLOSED_TICKET_STATUSES.has(ticket.status)) &&
      (types.length === 0 || types.includes(ticket.type)),
  );
}

const none = (value: string | undefined): string | null | undefined => (value === undefined ? undefined : value === "none" || value === "" ? null : value);

export function patchFrom(flag: (name: string) => string | undefined): TicketPatch {
  const pr = none(flag("pr"));
  if (pr != null && !/^\d+$/.test(pr.replace(/^#/, ""))) throw new TicketError("--pr is a pull request number.");
  const patch: TicketPatch = {};
  const status = parseStatus(flag("status"));
  const priority = parsePriority(flag("priority"));
  const type = parseType(flag("type"));
  if (status !== undefined) patch.status = status;
  // A backlog category (stored as `shelf`); its ids come from the project's settings.
  const shelf = none(flag("category") ?? flag("shelf"));
  if (shelf !== undefined) patch.shelf = shelf;
  if (priority !== undefined) patch.priority = priority;
  if (type !== undefined) patch.type = type;
  if (flag("title") !== undefined) patch.title = flag("title")!;
  if (none(flag("project-name")) !== undefined) patch.project = none(flag("project-name"))!;
  if (none(flag("branch")) !== undefined) patch.branch = none(flag("branch"))!;
  if (pr !== undefined) patch.pr = pr === null ? null : Number(pr.replace(/^#/, ""));
  if (none(flag("duplicate-of")) !== undefined) patch.duplicateOf = none(flag("duplicate-of"))!;
  const bodyFile = flag("body-file");
  if (bodyFile !== undefined) patch.body = readFileSync(bodyFile, "utf8");
  else if (flag("body") !== undefined) patch.body = flag("body")!;
  return patch;
}

export function rankFrom(flag: (name: string) => string | undefined): RankMove {
  const before = flag("before");
  const after = flag("after");
  const moves = [before !== undefined, after !== undefined, flag("top") !== undefined, flag("bottom") !== undefined].filter(Boolean).length;
  if (moves !== 1) throw new TicketError("Give exactly one of --before <KEY>, --after <KEY>, --top or --bottom.");
  if (before !== undefined) return { before };
  if (after !== undefined) return { after };
  return flag("top") !== undefined ? { top: true } : { bottom: true };
}

export interface TicketCliResult {
  value: unknown;
  text: string;
}

/** Run `bb solo-factor ticket <rest…>`. `who` names the caller for Activity lines. */
export async function runTicketCommand(
  rest: string[],
  flag: (name: string) => string | undefined,
  flags: Map<string, string[]>,
  store: TicketStore,
  who: (key?: string) => string,
): Promise<TicketCliResult | null> {
  const [sub, key, ...words] = rest;
  switch (sub) {
    case "new": {
      const type = parseType(flag("type"));
      const priority = parsePriority(flag("priority"));
      const title = flag("title") ?? [key, ...words].filter((w) => w !== undefined).join(" ");
      if (type === undefined || priority === undefined || title.trim() === "") throw new TicketError("new needs --type, --title and --priority.");
      const bodyFile = flag("body-file");
      const ticket = await store.create(
        {
          type,
          title,
          priority,
          status: parseStatus(flag("status")),
          shelf: flag("category") ?? flag("shelf") ?? null,
          project: flag("project-name") ?? null,
          blockedBy: flags.get("blocked-by") ?? [],
          body: bodyFile !== undefined ? readFileSync(bodyFile, "utf8") : (flag("body") ?? ""),
        },
        who(),
      );
      return { value: ticket, text: ticket.key };
    }
    case "show": {
      if (key === undefined) throw new TicketError("Name the ticket: show <KEY>.");
      const ticket = store.get(key);
      if (ticket === null) throw new TicketError(`No ticket ${key.toUpperCase()}.`);
      return { value: { ...ticket, path: ticketPath(store, ticket) }, text: showTicket(store, ticket) };
    }
    case "list": {
      const tickets = listTickets(store, { statuses: flags.get("status"), types: flags.get("type"), all: flag("all") !== undefined });
      const { problems } = store.list();
      const text = [
        ...tickets.map(ticketLine),
        ...(tickets.length === 0 ? ["No tickets match."] : []),
        ...problems.map((p) => `Unreadable: ${p.folder}: ${p.error}`),
      ].join("\n");
      return { value: { tickets, problems }, text };
    }
    case "set": {
      if (key === undefined) throw new TicketError("Name the ticket: set <KEY> --status …");
      const patch = patchFrom(flag);
      if (Object.keys(patch).length === 0) throw new TicketError("Nothing to set. Use --status, --category, --priority, --type, --project-name, --title, --branch, --pr, --duplicate-of or --body-file.");
      const ticket = await store.update(key, patch, who(key));
      return { value: ticket, text: ticketLine(ticket) };
    }
    case "block":
    case "unblock": {
      const by = flag("by");
      if (key === undefined || by === undefined) throw new TicketError(`${sub} <KEY> --by <KEY>`);
      const ticket = sub === "block" ? await store.block(key, by, who(key)) : await store.unblock(key, by, who(key));
      return { value: ticket, text: ticketLine(ticket) };
    }
    case "rank": {
      if (key === undefined) throw new TicketError("rank <KEY> --before <KEY> | --after <KEY> | --top | --bottom");
      const ticket = await store.rank(key, rankFrom(flag), who(key));
      return { value: ticket, text: `${ticket.key} is now at rank ${ticket.rank} in ${ticket.status} · ${ticket.priority}.` };
    }
    case "note": {
      const textFile = flag("text-file");
      const text = textFile !== undefined ? readFileSync(textFile, "utf8") : words.join(" ");
      if (key === undefined || text.trim() === "") throw new TicketError("note <KEY> <text…> | --text-file <path>");
      const ticket = await store.note(key, text, who(key));
      return { value: ticket, text: `Noted on ${ticket.key}.` };
    }
    default:
      return null;
  }
}
