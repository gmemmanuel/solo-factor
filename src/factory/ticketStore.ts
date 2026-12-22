// Ticket files on disk. The plugin is their only writer: every change runs
// through one lock per tickets folder (keys are allocated under it), files are
// replaced atomically, and changed paths are committed to the vault in
// batches by the project's publish command. Readers (scripts, skills, a notes app)
// read the files directly.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import {
  CLOSED_TICKET_STATUSES,
  SHELVED_STATUSES,
  TICKET_PRIORITIES,
  TICKET_STATUSES,
  TICKET_TYPES,
  activityLine,
  bottomRank,
  compareTickets,
  folderKey,
  folderName,
  nextKey,
  parseTicket,
  rankMove,
  sameGroup,
  serialiseTicket,
  templateBody,
  today,
  type RankMove,
  type Ticket,
  type TicketPriority,
  type TicketShelf,
  type TicketStatus,
  type TicketType,
} from "./tickets.js";

export class TicketError extends Error {}

export interface TicketStoreOptions {
  /** The tickets folder, e.g. `<vault>/Tickets`. */
  root: string;
  /** The vault's root; paths handed to `sync` are relative to it. Defaults to the tickets folder's parent. */
  vaultRoot?: string;
  /** Key prefix for new tickets ("APP"). Empty: the prefix most tickets already use. */
  prefix?: string;
  /** Commit and publish these vault-relative paths. Absent: files are written, not committed. */
  sync?: (paths: string[], message: string) => Promise<void>;
  /** How long to gather changes into one commit. */
  syncDelayMs?: number;
  log?: (message: string) => void;
  now?: () => number;
  /** The project's backlog categories, read on every check so a config change applies at once. Empty: any id is accepted. */
  categories?: () => BacklogCategory[];
  /** Called after any ticket file is written, so pages can refresh. */
  onChange?: () => void;
}

/** The project's backlog categories, in display order. */
export interface BacklogCategory {
  id: string;
  label: string;
}

function categoryList(categories: BacklogCategory[]): string {
  return categories.map((category) => `${category.id} (${category.label})`).join(", ");
}

export interface NewTicket {
  type: TicketType;
  title: string;
  priority: TicketPriority;
  status?: TicketStatus;
  shelf?: TicketShelf | null;
  project?: string | null;
  blockedBy?: string[];
  /** Markdown body; empty gives the template (Product impact, Definition of done, Details). */
  body?: string;
}

export interface TicketPatch {
  title?: string;
  shelf?: TicketShelf | null;
  type?: TicketType;
  status?: TicketStatus;
  priority?: TicketPriority;
  project?: string | null;
  branch?: string | null;
  pr?: number | null;
  duplicateOf?: string | null;
  /** The whole new body above Activity (read the ticket first; this replaces it). */
  body?: string;
  /** The body the caller started editing from: the change is refused if the file's body is no longer this. */
  expectedBody?: string;
}

/** One promise chain per tickets folder, shared by every store on it in this process. */
const locks = new Map<string, Promise<unknown>>();

function enumValue<T extends string>(values: readonly T[], value: string | undefined, name: string): T | undefined {
  if (value === undefined) return undefined;
  if (!(values as readonly string[]).includes(value)) throw new TicketError(`${name} must be one of ${values.join(", ")} (got "${value}").`);
  return value as T;
}

export const parseType = (value: string | undefined) => enumValue(TICKET_TYPES, value, "type");
export const parseStatus = (value: string | undefined) => enumValue(TICKET_STATUSES, value, "status");
export const parsePriority = (value: string | undefined) => enumValue(TICKET_PRIORITIES, value, "priority");


export class TicketStore {
  readonly root: string;
  readonly vaultRoot: string;
  private readonly options: TicketStoreOptions;
  private readonly cache = new Map<string, { mtimeMs: number; size: number; ticket: Ticket | null; error: string | null }>();
  private pendingPaths = new Set<string>();
  private pendingMessages: string[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private flushing: Promise<void> = Promise.resolve();
  private failures = 0;

  constructor(options: TicketStoreOptions) {
    this.options = options;
    this.root = resolve(options.root);
    this.vaultRoot = resolve(options.vaultRoot ?? dirname(this.root));
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private exclusive<T>(work: () => Promise<T> | T): Promise<T> {
    const previous = locks.get(this.root) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(work);
    locks.set(this.root, run.catch(() => undefined));
    return run;
  }

  /**
   * The exact time a ticket was filed, from the vault commit that recorded it
   * ("Tickets: KEY filed", alone or inside a batch). The ticket itself keeps only
   * the date, which read as midnight made a ticket filed at noon look 12 hours
   * older. Null when no such commit exists (imported
   * tickets, a folder with no sync, a commit still pending) or when its day is
   * not the ticket's created date.
   */
  filedAt(key: string, created: string | null): Promise<number | null> {
    return new Promise((done) => {
      execFile(
        "git",
        ["-C", this.vaultRoot, "log", "--format=%ct", "--fixed-strings", `--grep=${key} filed (`, "--", relative(this.vaultRoot, this.root) || "."],
        { timeout: 10_000, maxBuffer: 1 << 20 },
        (error, stdout) => {
          if (error) return done(null);
          const times = String(stdout).split("\n").map((line) => Number(line.trim())).filter((n) => Number.isFinite(n) && n > 0);
          if (times.length === 0) return done(null);
          const at = Math.min(...times) * 1000;
          if (created !== null && today(at) !== created) return done(null);
          done(at);
        },
      );
    });
  }

  // ------------------------------------------------------------------ reading

  private folders(): string[] {
    if (!existsSync(this.root)) return [];
    return readdirSync(this.root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name);
  }

  private read(folder: string): { ticket: Ticket | null; error: string | null } {
    const path = join(this.root, folder, "ticket.md");
    let stat;
    try {
      stat = statSync(path);
    } catch {
      return { ticket: null, error: null };
    }
    const cached = this.cache.get(folder);
    if (cached !== undefined && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached;
    let entry: { mtimeMs: number; size: number; ticket: Ticket | null; error: string | null };
    try {
      const { ticket } = parseTicket(readFileSync(path, "utf8"), folder);
      entry = { mtimeMs: stat.mtimeMs, size: stat.size, ticket, error: ticket.key === folderKey(folder) ? null : `key ${ticket.key} does not match its folder` };
      if (entry.error !== null) entry.ticket = null;
    } catch (error) {
      entry = { mtimeMs: stat.mtimeMs, size: stat.size, ticket: null, error: error instanceof Error ? error.message : String(error) };
    }
    this.cache.set(folder, entry);
    return entry;
  }

  /** Every ticket, in backlog order, plus any file that could not be read. */
  list(): { tickets: Ticket[]; problems: { folder: string; error: string }[] } {
    const tickets: Ticket[] = [];
    const problems: { folder: string; error: string }[] = [];
    for (const folder of this.folders()) {
      if (folderKey(folder) === null) continue;
      const { ticket, error } = this.read(folder);
      if (ticket !== null) tickets.push(ticket);
      else if (error !== null) problems.push({ folder, error });
    }
    return { tickets: tickets.sort(compareTickets), problems };
  }

  private folderFor(key: string): string | null {
    const upper = key.trim().toUpperCase();
    return this.folders().find((folder) => folderKey(folder) === upper) ?? null;
  }

  get(key: string): Ticket | null {
    const folder = this.folderFor(key);
    return folder === null ? null : this.read(folder).ticket;
  }

  /** The ticket's plan.md, or null when it has none. */
  plan(key: string): string | null {
    const folder = this.folderFor(key);
    if (folder === null) return null;
    try {
      return readFileSync(join(this.root, folder, "plan.md"), "utf8");
    } catch {
      return null;
    }
  }

  private require(key: string): Ticket {
    const folder = this.folderFor(key);
    if (folder === null) throw new TicketError(`No ticket ${key.trim().toUpperCase()}.`);
    const { ticket, error } = this.read(folder);
    if (ticket === null) throw new TicketError(`${folder}/ticket.md cannot be read: ${error ?? "missing"}.`);
    return ticket;
  }

  /** The prefix new keys take. */
  prefix(): string {
    if (this.options.prefix) return this.options.prefix;
    const counts = new Map<string, number>();
    for (const folder of this.folders()) {
      const key = folderKey(folder);
      if (key !== null) counts.set(key.slice(0, key.lastIndexOf("-")), (counts.get(key.slice(0, key.lastIndexOf("-"))) ?? 0) + 1);
    }
    const [best] = [...counts].sort((a, b) => b[1] - a[1]);
    if (best === undefined) throw new TicketError("No tickets yet, so no key prefix to follow. Set the project's ticket key prefix.");
    return best[0];
  }

  // ------------------------------------------------------------------ writing

  private write(ticket: Ticket): void {
    const dir = join(this.root, ticket.folder);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "ticket.md");
    const temp = join(dir, `.ticket.md.${process.pid}.tmp`);
    writeFileSync(temp, serialiseTicket(ticket));
    renameSync(temp, path);
    this.cache.delete(ticket.folder);
    this.pendingPaths.add(relative(this.vaultRoot, path));
    this.options.onChange?.();
  }

  private queueSync(message: string): void {
    this.pendingMessages.push(message);
    if (this.options.sync === undefined) {
      this.pendingPaths.clear();
      this.pendingMessages = [];
      return;
    }
    if (this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, this.options.syncDelayMs ?? 1500);
    (this.timer as { unref?: () => void }).unref?.();
  }

  /** Commit everything written so far. Failed commits stay pending for the next try. */
  flush(): Promise<void> {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.flushing = this.flushing.then(async () => {
      const sync = this.options.sync;
      if (sync === undefined || this.pendingPaths.size === 0) return;
      const paths = [...this.pendingPaths].sort();
      const messages = this.pendingMessages;
      this.pendingPaths = new Set();
      this.pendingMessages = [];
      const message = messages.length === 1 ? messages[0]! : `Tickets: ${messages.length} changes\n\n${messages.map((m) => `- ${m.replace(/^Tickets: /, "")}`).join("\n")}`;
      try {
        // A very large batch commits the folder rather than every file.
        await sync(paths.length > 200 ? [relative(this.vaultRoot, this.root)] : paths, message);
      } catch (error) {
        for (const path of paths) this.pendingPaths.add(path);
        this.pendingMessages = [...messages, ...this.pendingMessages];
        // Usually another git user holding the vault's index lock (a notes app, an agent): try again soon, then less often.
        this.failures += 1;
        const delay = [3_000, 10_000, 30_000][this.failures - 1] ?? 60_000;
        this.options.log?.(`tickets: vault commit failed (attempt ${this.failures}), retrying in ${delay / 1000}s: ${error instanceof Error ? error.message : String(error)}`);
        const retry = setTimeout(() => void this.flush(), delay);
        (retry as { unref?: () => void }).unref?.();
        return;
      }
      this.failures = 0;
    });
    return this.flushing;
  }

  /** A category must be one of the project's; a backlog ticket must have one. */
  private checkCategory(shelf: string | null, status: string, required: boolean): void {
    const categories = this.options.categories?.() ?? [];
    if (shelf !== null && categories.length > 0 && !categories.some((category) => category.id === shelf)) {
      throw new TicketError(`category must be one of ${categoryList(categories)} (got "${shelf}").`);
    }
    if (required && SHELVED_STATUSES.has(status) && shelf === null) {
      throw new TicketError(categories.length > 0 ? `A backlog ticket needs a category: ${categoryList(categories)}.` : "A backlog ticket needs a category.");
    }
  }

  private entry(who: string, text: string): string {
    return activityLine(today(this.now()), who, text);
  }

  create(input: NewTicket, who: string): Promise<Ticket> {
    return this.exclusive(() => {
      const title = input.title.trim();
      if (title === "") throw new TicketError("A ticket needs a title.");
      const status = input.status ?? "filed";
      this.checkCategory(input.shelf ?? null, status, true);
      const blockedBy = this.checkKeys(input.blockedBy ?? []);
      const key = nextKey(this.prefix(), this.folders().map(folderKey).filter((k): k is string => k !== null));
      const group = this.list().tickets.filter((ticket) => sameGroup(ticket, { status, priority: input.priority }));
      const date = today(this.now());
      const ticket: Ticket = {
        key,
        title,
        type: input.type,
        status,
        priority: input.priority,
        shelf: input.shelf ?? null,
        rank: bottomRank(group),
        project: input.project?.trim() || null,
        blocked_by: blockedBy,
        duplicate_of: null,
        created: date,
        closed: CLOSED_TICKET_STATUSES.has(status) ? date : null,
        branch: null,
        pr: null,
        body: input.body?.trim() ? input.body.trim() : templateBody({}),
        activity: [this.entry(who, `Filed (${input.type}, ${input.priority}).`)],
        folder: folderName(key, title),
      };
      this.write(ticket);
      this.queueSync(`Tickets: ${key} filed (${who})`);
      return ticket;
    });
  }

  private checkKeys(keys: string[]): string[] {
    const upper = [...new Set(keys.map((key) => key.trim().toUpperCase()).filter((key) => key !== ""))];
    for (const key of upper) if (this.folderFor(key) === null) throw new TicketError(`No ticket ${key}.`);
    return upper.sort();
  }

  update(key: string, patch: TicketPatch, who: string): Promise<Ticket> {
    return this.exclusive(() => {
      const ticket = this.require(key);
      const changes: string[] = [];
      const next: Ticket = { ...ticket };
      if (patch.title !== undefined && patch.title.trim() !== ticket.title) {
        if (patch.title.trim() === "") throw new TicketError("A ticket needs a title.");
        next.title = patch.title.trim();
        changes.push(`title "${next.title}"`);
      }
      if (patch.type !== undefined && patch.type !== ticket.type) {
        next.type = patch.type;
        changes.push(`type ${ticket.type} → ${patch.type}`);
      }
      if (patch.duplicateOf !== undefined && patch.duplicateOf !== ticket.duplicate_of) {
        const [target] = patch.duplicateOf === null ? [null] : this.checkKeys([patch.duplicateOf]);
        if (target === ticket.key) throw new TicketError("A ticket cannot duplicate itself.");
        next.duplicate_of = target ?? null;
        if (target != null) {
          patch = { ...patch, status: "canceled" };
          changes.push(`duplicate of ${target}`);
        } else changes.push("no longer a duplicate");
      }
      if (patch.status !== undefined && patch.status !== ticket.status) {
        next.status = patch.status;
        changes.push(`status ${ticket.status} → ${patch.status}`);
        const closing = CLOSED_TICKET_STATUSES.has(patch.status);
        next.closed = closing ? (CLOSED_TICKET_STATUSES.has(ticket.status) ? ticket.closed : today(this.now())) : null;
        if (patch.status !== "canceled" && patch.duplicateOf === undefined) next.duplicate_of = null;
      }
      if (patch.priority !== undefined && patch.priority !== ticket.priority) {
        next.priority = patch.priority;
        changes.push(`priority ${ticket.priority} → ${patch.priority}`);
      }
      if (patch.shelf !== undefined && patch.shelf !== ticket.shelf) {
        next.shelf = patch.shelf;
        changes.push(patch.shelf === null ? "no category" : `category ${patch.shelf}`);
      }
      // A ticket entering the backlog, or whose category changes, must have a valid one.
      if (patch.status !== undefined || patch.shelf !== undefined) this.checkCategory(next.shelf, next.status, true);
      if (patch.project !== undefined && (patch.project?.trim() || null) !== ticket.project) {
        next.project = patch.project?.trim() || null;
        changes.push(next.project === null ? "no project" : `project ${next.project}`);
      }
      if (patch.branch !== undefined && (patch.branch?.trim() || null) !== ticket.branch) {
        next.branch = patch.branch?.trim() || null;
        changes.push(next.branch === null ? "no branch" : `branch ${next.branch}`);
      }
      if (patch.expectedBody !== undefined && patch.expectedBody.trim() !== ticket.body.trim()) {
        throw new TicketError(`${ticket.key}'s text changed since you opened it. Your edit was not saved; reopen the ticket to see the new text.`);
      }
      if (patch.body !== undefined && patch.body.trim() !== ticket.body.trim()) {
        if (/^## Activity[ \t]*$/m.test(patch.body)) throw new TicketError("The body cannot contain an ## Activity heading; add activity with a note.");
        next.body = patch.body.trim();
        changes.push("body updated");
      }
      if (patch.pr !== undefined && patch.pr !== ticket.pr) {
        next.pr = patch.pr;
        changes.push(patch.pr === null ? "no pull request" : `pull request #${patch.pr}`);
      }
      if (changes.length === 0) return ticket;
      if (!sameGroup(next, ticket)) {
        // A ticket that changes group goes to the bottom of its new one.
        next.rank = bottomRank(this.list().tickets.filter((other) => other.key !== ticket.key && sameGroup(other, next)));
      }
      next.activity = [...ticket.activity, this.entry(who, `${changes.join("; ")}.`)];
      this.write(next);
      this.queueSync(`Tickets: ${ticket.key} ${changes.join("; ")} (${who})`);
      return next;
    });
  }

  block(key: string, by: string, who: string): Promise<Ticket> {
    return this.exclusive(() => {
      const ticket = this.require(key);
      const [blocker] = this.checkKeys([by]);
      if (blocker === undefined) throw new TicketError("Name the blocking ticket.");
      if (blocker === ticket.key) throw new TicketError("A ticket cannot block itself.");
      if (ticket.blocked_by.includes(blocker)) return ticket;
      const next = { ...ticket, blocked_by: [...ticket.blocked_by, blocker].sort(), activity: [...ticket.activity, this.entry(who, `blocked by ${blocker}.`)] };
      this.write(next);
      this.queueSync(`Tickets: ${ticket.key} blocked by ${blocker} (${who})`);
      return next;
    });
  }

  unblock(key: string, by: string, who: string): Promise<Ticket> {
    return this.exclusive(() => {
      const ticket = this.require(key);
      const blocker = by.trim().toUpperCase();
      if (!ticket.blocked_by.includes(blocker)) return ticket;
      const next = { ...ticket, blocked_by: ticket.blocked_by.filter((k) => k !== blocker), activity: [...ticket.activity, this.entry(who, `no longer blocked by ${blocker}.`)] };
      this.write(next);
      this.queueSync(`Tickets: ${ticket.key} no longer blocked by ${blocker} (${who})`);
      return next;
    });
  }

  /** Move a ticket within its status + priority group, the same order the founder drags. */
  rank(key: string, move: RankMove, who: string): Promise<Ticket> {
    return this.exclusive(() => {
      const ticket = this.require(key);
      const tickets = this.list().tickets;
      const target = "before" in move ? move.before : "after" in move ? move.after : null;
      if (target !== null) {
        const other = tickets.find((t) => t.key === target.trim().toUpperCase());
        if (other === undefined) throw new TicketError(`No ticket ${target.trim().toUpperCase()}.`);
        if (!sameGroup(other, ticket)) {
          throw new TicketError(`${other.key} is ${other.status} · ${other.priority} and ${ticket.key} is ${ticket.status} · ${ticket.priority}; set the status and priority first, then rank.`);
        }
        move = "before" in move ? { before: other.key } : { after: other.key };
      }
      const group = tickets.filter((t) => sameGroup(t, ticket));
      const ranks = rankMove(group, ticket.key, move);
      let moved = ticket;
      for (const [k, rank] of ranks) {
        const current = group.find((t) => t.key === k)!;
        if (current.rank === rank) continue;
        const next = { ...current, rank };
        this.write(next);
        if (k === ticket.key) moved = next;
      }
      this.queueSync(`Tickets: ${ticket.key} reordered (${who})`);
      return moved;
    });
  }

  note(key: string, text: string, who: string): Promise<Ticket> {
    return this.exclusive(() => {
      if (text.trim() === "") throw new TicketError("A note needs text.");
      const ticket = this.require(key);
      const next = { ...ticket, activity: [...ticket.activity, this.entry(who, text)] };
      this.write(next);
      this.queueSync(`Tickets: ${ticket.key} note (${who})`);
      return next;
    });
  }
}
