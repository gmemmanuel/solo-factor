// The factory's state machine. It decides what runs next and who hears about
// it; everything that touches bb goes through `Effects`, so the rules here are
// tested without a server.
//
// Rules, in one place:
//   - Lanes organise the work; they do not limit it. Every ticket whose
//     waits are clear may start, highest priority first.
//   - Memory decides whether another agent starts, with `maxRunningStages` as
//     a backstop.
//   - Every stage runs in a fresh thread in the ticket's own worktree, on the
//     model its role names. A review is therefore always an independent
//     context from the work it reviews.
//   - A review that asks for changes sends them to the author's existing
//     thread. When the author finishes, the ticket moves past that review:
//     one review pass is the design, a second has to be asked for.
//   - Agents never wait on the founder silently. A question lands in the
//     inbox, and the answer is delivered to the thread that asked.
import { claudeResetFromDetail } from "./quota.js";
import type { BbPluginApi, PluginTurnFailedEvent } from "@get-bb/plugin-sdk";
import {
  fillTemplate,
  type AgentState,
  type Config,
  type Attachment,
  type InboxEntry,
  type InboxKind,
  type Item,
  type Role,
  type ThreadBinding,
  SMALL_BUG_PIPELINE,
  WITH_OWNER,
  stageRoleId,
  stageRole,
  activeRole,
  MAINTENANCE_LANE,
  prFromReport,
} from "./model.js";
import { newId, type FactoryStore, type QuotaWait } from "./store.js";
import { assessorPrompt, collectVerdicts, findAssessmentByThread, prepareAssessment, recordReader, saveAssessment, type Assessment, type Reader, type ServedModel } from "./assess.js";

/** A configured role as it runs now: on the model the founder made active. */
const maybeActive = (role: Role | undefined): Role | undefined => (role === undefined ? undefined : activeRole(role));

function resetTime(timestamp: number): string {
  return new Date(timestamp).toLocaleString("en-US", {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit", timeZoneName: "short",
  });
}

export type SpawnTarget =
  | { type: "new-worktree" }
  | { type: "reuse"; environmentId: string }
  | { type: "main-checkout" };

export interface SpawnRequest {
  projectId: string;
  target: SpawnTarget;
  title: string;
  prompt: string;
  role: Role;
  binding: ThreadBinding;
  pinned: boolean;
}

export interface Effects {
  spawn(request: SpawnRequest): Promise<{ threadId: string; environmentId: string | null }>;
  send(threadId: string, text: string, senderThreadId?: string, attachments?: readonly Attachment[], sendAt?: number): Promise<void>;
  retry(threadId: string): Promise<void>;
  quotaFailureDetail(threadId: string, requestId: string): Promise<string | null>;
  threadInfo(threadId: string): ReturnType<BbPluginApi["sdk"]["threads"]["get"]>;
  threadModel(threadId: string): Promise<string | null>;
  /** The models that answered in a thread, from its provider's own log; [] when the log is not found. */
  servedModels?(threadId: string): Promise<ServedModel[]>;
  scheduleQuotaRetry(wait: QuotaWait): Promise<string | null>;
  wakeQuotaRetry(wait: QuotaWait): Promise<void>;
  cancelQuotaRetry(wait: QuotaWait): Promise<void>;
  setAgentBinding(threadId: string, projectId: string, agentId: string): Promise<void>;
  clearAgentBinding(threadId: string): Promise<void>;
  /** Change the model an existing thread runs on. */
  switchModel(threadId: string, model: string, reasoningLevel: string): Promise<void>;
  /** The worktree a thread runs in; null until bb has provisioned it. */
  environmentOf(threadId: string): Promise<string | null>;
  /**
   * Archive every thread in a worktree, as the sidebar's archive does. Returns
   * false, archiving nothing, when the environment is not a worktree (the main
   * checkout holds the standing agents).
   */
  archiveWorktree(environmentId: string): Promise<boolean>;
  /** Keep a finished assessor's transcript in the archive. */
  archiveThread(threadId: string): Promise<void>;
  /** Unpin a standing agent's thread once a fresh one replaces it. Must not throw. */
  unpin(threadId: string): void;
  /** Give a workspace a new name in bb's sidebar. Best effort. */
  renameWorkspace(environmentId: string, name: string): void;
  /** Name the workspace a thread runs in, once bb has assigned it one. Best effort. */
  nameWorkspaceOf(threadId: string, name: string): void;
  /** Retitle a thread. Best effort. */
  titleThread(threadId: string, title: string): void;
  /** True while bb still shows an unanswered question or approval on the thread. */
  hasPendingInteraction(threadId: string): Promise<boolean>;
  /** Best-effort push notification. Must not throw. */
  notify(title: string, body: string, threadId: string): void;
  /** Tell open pages to refetch. Must not throw. */
  changed(): void;
  /** Run `fn` after `ms` milliseconds (a timer; lost on restart, which is acceptable). */
  later(ms: number, fn: () => void): void;
  /** Run a command in a bb terminal in the thread's workspace; it outlives the thread's turn. Returns the terminal id. */
  startBackground?(threadId: string, command: string, title: string, env?: Record<string, string>): Promise<string>;
  /** A fresh file path a background command appends its queue events to (see queueTime); null when unavailable. */
  queueEventsFile?(): Promise<string | null>;
  /** Run the project's watch command in its checkout; its output, or "" when it fails. */
  runWatch?(projectId: string, command: string): Promise<string>;
  /** A file's text, or null when it cannot be read. */
  readText?(path: string): Promise<string | null>;
  /** The share of memory the machine reports free (0-100), or null when it cannot tell. */
  memoryFreePercent?(): Promise<number | null>;
  /** Quit Docker Desktop when no container has run in it for a while; a log line when it did, else null. */
  quitIdleDocker?(): Promise<string | null>;
  /** A background terminal's state and the end of its output; null when it is gone. */
  backgroundStatus?(terminalId: string): Promise<{ running: boolean; exitCode: number | null; tail: string } | null>;
  /** End a background command's terminal, killing what it runs. */
  closeBackground?(terminalId: string): Promise<void>;
  /** Interrupt a thread's turn and release its runtime, ending the commands it started. */
  stopThread?(threadId: string): Promise<void>;
  /** The project's main checkout folder, or null. */
  projectRoot?(projectId: string): Promise<string | null>;
  /** A file's line count and size, or null when it cannot be read. */
  fileSize?(path: string): Promise<{ lines: number; bytes: number } | null>;
  /** Tokens in a thread's latest context window, or null when bb has not reported it. */
  contextTokens?(threadId: string): Promise<number | null>;
  /** Run the project's tracker-states command for these keys; {} when it fails. */
  trackerStates?(projectId: string, command: string, keys: string[]): Promise<Record<string, string>>;
  /**
   * Ticket statuses read from the project's own ticket files ("open", "done",
   * "cancelled"), or null when the project keeps no tickets in the factory.
   */
  ticketStates?(projectId: string, keys: string[]): Record<string, string> | null;
  /**
   * What a ticket's own file says about starting it: its `blocked_by` keys not
   * yet done or canceled, and whether its plan records a passed plan review.
   * Null when the project keeps no tickets in the factory or has no such ticket.
   */
  ticketFacts?(projectId: string, key: string): { title: string; openBlockers: string[]; planReviewed: boolean; pr: number | null; priority?: string; shelf?: string; type?: string } | null;
  /**
   * A ticket's pipeline finished (its ship stage reported complete): mark the
   * ticket, and the small bugs riding with it, done in the project's tickets
   * when the report names the merged pull request; otherwise leave them open.
   * Closure must not depend on the ship skill remembering (one ticket stayed open
   * for days after merging inside another ticket's pull request).
   */
  ticketsShipped?(projectId: string, keys: string[], summary: string): Promise<void>;
  /** Open tickets with no plan yet: filed ones, and backlog tickets in the bugs category. */
  unplannedTickets?(projectId: string): { key: string; priority: string; status: string; type: string }[];
  /**
   * Run the project's check-verify command for a ticket whose check the founder
   * approved. `refused` carries the command's explanation; errors approve.
   */
  verifyCheck?(projectId: string, command: string, args: { key: string; threadId: string; since: number }): Promise<{ refused: string | null; confirm?: string | null }>;
  /** Run the project's check-done command once a founder check closes. Never throws. */
  checkDone?(projectId: string, command: string, args: { key: string; threadId: string; outcome: "approved" | "returned" }): Promise<void>;
  log(message: string): void;
}

const ACTIVE = new Set<Item["status"]>([
  "running",
  "needs-founder",
  "with-owner",
  "with-planner",
  "triage",
  "returned",
  "stalled",
  "failed",
]);
const CLOSED = new Set<Item["status"]>(["done", "archived", "cancelled"]);
/** The lane the founder marks urgent. Its tickets, like small bugs, run outside the running cap. */
export const URGENT_LANE = "Urgent";

/**
 * Small fixes and urgent tickets run outside the running-stage cap : one ticket, an urgent fix for one user, sat queued
 * behind six running stages.
 */
/** Below this many running stages or ready tickets, the Architect hears that the factory has room. */
export const CAPACITY_LOW = 3;
export const CAPACITY_LOW_MS = 20 * 60_000;
export const CAPACITY_NUDGE_MS = 2 * 60 * 60_000;

/** The Architect's capacity note, or null when it should not be sent now (see checkCapacity). */
export function capacityNudge(facts: {
  now: number;
  running: number;
  /** The factory's running limit: at or over it, nothing more can start, so there is nothing to ask. */
  cap?: number;
  /** Stages paused on a background command: they hold no slot, so they are not in running. */
  paused?: number;
  lowSince: number | null;
  nudgedAt: number | null;
  ready: number;
  founderLanes: string[];
  unplanned: { key: string; priority: string; status: string; type: string }[];
}): string | null {
  const { now, running, cap = Number.POSITIVE_INFINITY, paused = 0, lowSince, nudgedAt, ready, founderLanes, unplanned } = facts;
  // Room and nothing ready: or nothing ready at all while urgent or high work waits for a plan.
  const urgentUnplanned = unplanned.some((ticket) => ticket.status === "filed" && (ticket.priority === "urgent" || ticket.priority === "high"));
  const roomy = running < CAPACITY_LOW && lowSince !== null && now - lowSince >= CAPACITY_LOW_MS && ready < CAPACITY_LOW && unplanned.length > 0;
  if (running >= cap) return null;
  if (!roomy && !(ready === 0 && urgentUnplanned)) return null;
  if (nudgedAt !== null && now - nudgedAt < CAPACITY_NUDGE_MS) return null;
  const rank = (priority: string) => (PRIORITY_RANK.indexOf(priority) === -1 ? PRIORITY_RANK.length : PRIORITY_RANK.indexOf(priority));
  const listed = (status: string) => {
    const list = unplanned.filter((ticket) => ticket.status === status).sort((a, b) => rank(a.priority) - rank(b.priority));
    return list.length === 0 ? "none" : list.map((ticket) => `${ticket.key} (${ticket.priority}${ticket.type === "small-bug" ? ", small bug" : ""})`).join(", ");
  };
  return [
    `Factory capacity: ${running} agent${running === 1 ? "" : "s"} working${roomy && lowSince !== null ? ` for ${Math.round((now - lowSince) / 60_000)} min` : ""}` +
      (paused > 0 ? ` (${paused} more stage${paused === 1 ? "" : "s"} paused on a background command such as CI, a deploy or a QA run; those hold no slot)` : "") +
      `, and ${ready} ticket${ready === 1 ? "" : "s"} planned, queued and free to start.`,
    `Waiting on the founder: ${founderLanes.length === 0 ? "none" : founderLanes.join(", ")}.`,
    `Filed with no plan: ${listed("filed")}.`,
    `Backlog bugs with no plan: ${listed("backlog")}.`,
    "Plan and queue what fits the project's own priority rules (FACTORY.md). This note comes at most every 2 hours.",
  ].join("\n");
}

export function outsideRunningCap(item: Pick<Item, "pipeline" | "lane">): boolean {
  return item.pipeline === SMALL_BUG_PIPELINE || item.lane.trim().toLowerCase() === URGENT_LANE.toLowerCase();
}

/**
 * Where a waiting ticket stands after its pipeline changes: the same stage by
 * name, else the first stage. Keeping the index moved five never-built tickets
 * from planned's Build to reviewed's Code review.
 */
export function remapStage(config: Config, item: Pick<Item, "pipeline" | "stageIndex">, pipeline: string): number {
  if (pipeline === item.pipeline) return item.stageIndex;
  const stageId = (config.pipelines[item.pipeline] ?? [])[item.stageIndex];
  const index = stageId === undefined ? -1 : (config.pipelines[pipeline] ?? []).indexOf(stageId);
  return index === -1 ? 0 : index;
}

/**
 * When a background command counts as overdue: twice its expected time and at
 * least 30 minutes more, or four hours when none was given. one ticket's build
 * sat idle 13 hours behind a command that never reported an exit.
 */
export function backgroundOverdueMs(expectedMinutes: number | null): number {
  return expectedMinutes === null ? 4 * 3600_000 : Math.max(2 * expectedMinutes, expectedMinutes + 30) * 60_000;
}

/** A background command queued this long (for the dev QA turn, a CI job, memory) is checked on. */
export const BACKGROUND_QUEUE_LIMIT_MS = 3 * 3600_000;

/**
 * Time a background command spent queued rather than working. A command's own
 * scripts append `queued <epoch ms> <reason>` when they start waiting for a
 * shared turn or gate and `admitted <epoch ms>` when let through, to the file
 * named by FACTORY_QUEUE_EVENTS. Nested waits count once. Tonight's overdue
 * notices were nearly all commands queued for the dev QA turn or the local
 * check gate, not stuck.
 *
 * A line may end with `[pid N]`, the process that waits. Each process's wait
 * ends with its own `admitted`, or, when it died in line, at the next event
 * from another process; with no later event nothing is known to be queued. Before
 * this, a dead waiter read as waiting for good.
 */
export function queueTime(events: string, now: number, alive: (pid: number) => boolean = processAlive): { totalMs: number; currentMs: number; reason: string | null } {
  const lines = events.split("\n").flatMap((line) => {
    const match = /^(queued|admitted)\s+(\d+)(?:\s+(.*?))??(?:\s*\[pid (\d+)\])?$/.exec(line.trim());
    return match === null ? [] : [{ kind: match[1]!, at: Math.min(Number(match[2]), now), reason: match[3]?.trim() || null, pid: match[4] === undefined ? null : Number(match[4]) }];
  });
  const waits: { from: number; to: number; open: boolean; reason: string | null }[] = [];
  const open = new Map<number | null, { from: number; index: number; reason: string | null }>();
  lines.forEach((line, index) => {
    const wait = open.get(line.pid);
    if (line.kind === "queued") {
      if (wait === undefined) open.set(line.pid, { from: line.at, index, reason: line.reason });
    } else if (wait !== undefined) {
      waits.push({ from: wait.from, to: line.at, open: false, reason: wait.reason });
      open.delete(line.pid);
    }
  });
  for (const [pid, wait] of open) {
    if (pid === null || alive(pid)) waits.push({ from: wait.from, to: now, open: true, reason: wait.reason });
    else {
      const next = lines.find((line, index) => index > wait.index && line.pid !== pid);
      if (next !== undefined) waits.push({ from: wait.from, to: next.at, open: false, reason: wait.reason });
    }
  }
  waits.sort((a, b) => a.from - b.from);
  let totalMs = 0;
  let covered = -Infinity;
  for (const wait of waits) {
    totalMs += Math.max(0, wait.to - Math.max(wait.from, covered));
    covered = Math.max(covered, wait.to);
  }
  const current = waits.find((wait) => wait.open);
  return { totalMs, currentMs: current === undefined ? 0 : Math.max(0, now - current.from), reason: current?.reason ?? null };
}

/** Whether a process on this machine is still running; one we may not signal counts as running. */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Ticket priorities, most urgent first; a ticket without one counts as normal. */
const PRIORITY_RANK = ["urgent", "high", "normal", "low"];
/** A stage paused for memory resumes only this many points above the floor. */
export const MEMORY_RESUME_MARGIN = 5;
/** Within this many points above the floor, stages start one at a time. */
export const MEMORY_TIGHT_BAND = 15;
/**
 * A hold is for a capacity squeeze in the moment, never standing: holds left
 * from one squeeze were once still in place two days later, with memory long
 * free. A hold lifts once it has stood
 * HOLD_MIN_MS and memory is back at the resume mark, or after HOLD_MAX_MS
 * whatever memory says.
 */
export const HOLD_MIN_MS = 30 * 60_000;
export const HOLD_MAX_MS = 4 * 60 * 60_000;
export const MEMORY_START_EVERY_MS = 60_000;
/** At most one stage is paused for memory this often, so each pause can show its effect. */
export const MEMORY_PAUSE_EVERY_MS = 2 * 60_000;

/** Past this, a standing agent is asked to trim its memory file. */
export const MEMORY_LINE_LIMIT = 150;
/** The same limit for a file of few, very long lines: every new thread reads all of it. */
export const MEMORY_KB_LIMIT = 20;
/** How long after the founder writes to a standing agent it counts as in conversation with them. */
export const FOUNDER_CONVERSATION_MS = 60 * 60_000;

/**
 * Where building starts in a pipeline: the stage after the owner's plan
 * review, or the first stage of one that starts at the build. -1 for the small
 * bug's own pipeline, whose single stage is its owner's.
 */
export function buildStageIndex(config: Config, pipeline: string): number {
  const stages = config.pipelines[pipeline] ?? [];
  const review = stages.findIndex((id) => config.stages[id]?.owner === true && config.stages[id]?.review === true);
  if (review !== -1) return review + 1 < stages.length ? review + 1 : -1;
  return stages.length === 0 || config.stages[stages[0]!]?.owner === true ? -1 : 0;
}
/**
 * How long a thread that stopped twice may stay quiet before the founder hears
 * of it. An agent waiting on a background job (local CI, a live replay) ends
 * its turn and is woken when the job finishes; two quick idles were raised to
 * them as "stopped" . Waking within the grace cancels it.
 */
function stallGraceMs(): number {
  const raw = Number((globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.SOLO_FACTOR_STALL_GRACE_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 15 * 60_000;
}

/** What an issue owner asks the founder; only the ticket ending closes these unanswered. */
const OWNER_QUESTIONS = new Set<InboxKind>(["question", "todo", "test"]);

/**
 * How long a declared wait may run before the stage is nudged: its stated
 * length plus ten minutes, else half an hour. Stages sat one to two hours on
 * waits whose background job had died with their turn.
 */
export function staleWaitMs(note: string): number {
  const override = Number(process.env.SOLO_FACTOR_STALE_WAIT_MS);
  if (Number.isFinite(override) && process.env.SOLO_FACTOR_STALE_WAIT_MS !== undefined) return override;
  // The factory's own "(about N min)" suffix wins. A bare number must start a
  // word: one ticket's note named automation auto_uyogmtddx2m, read as a 2-minute
  // wait, so a 6-day scheduled wait was nudged after 12 minutes.
  const stated = note.match(/\(about (\d+(?:\.\d+)?) (min)\)/i) ??
    note.match(/(?<![\w.])(\d+(?:\.\d+)?)\s*-?\s*(minutes?|mins?|m\b|hours?|hrs?|h\b)/i);
  if (stated === null) return 30 * 60_000;
  const amount = Number(stated[1]) * (/^h/i.test(stated[2]!) ? 60 : 1);
  return (amount + 10) * 60_000;
}

/** Pauses before each retry of a turn the connection dropped: 1, 2, 5, 10 and 20 minutes. */
export const TRANSIENT_RETRY_DELAYS_MS = [60_000, 120_000, 300_000, 600_000, 1_200_000];

/** One resume note per thread in this window, however many interruptions. */
export const RESUME_DEDUPE_MS = 10 * 60_000;

export const RESUME_AFTER_RESTART =
  "The machine restarted and cut off your last turn. Carry on where you left off: check your branch and workspace, and restart any background job the restart killed (a test or QA run, a CI watch, a ship-turn land, a dev deploy). Then continue. If you run a factory stage, report it to the factory as usual.";

/** How long after an interruption to resume, so the host is back first. */
/** Checks shorten the pauses with SOLO_FACTOR_TRANSIENT_RETRY_MS. */
function transientRetryDelayMs(attempt: number): number {
  const raw = Number(process.env.SOLO_FACTOR_TRANSIENT_RETRY_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : TRANSIENT_RETRY_DELAYS_MS[attempt]!;
}

function resumeDelayMs(): number {
  const raw = Number(process.env.SOLO_FACTOR_RESUME_DELAY_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 30_000;
}

/** Inbox entries a message from the founder answers. The rest clear when the thread itself recovers. */
const REPLIABLE = new Set<InboxKind>(["question", "todo", "test", "blocked", "check", "fyi"]);

/**
 * The standing agents that may put an FYI in the founder's inbox: something they
 * should know that needs no decision. Kept to two so the section stays worth
 * reading.
 */
export const FYI_ROLES = new Set(["architect", "mechanic"]);

export class FactoryError extends Error {}

/** A check the founder sent notes on. */
function returnedCheck(item: Item): Item["founderCheck"] {
  return item.founderCheck === null ? null : { ...item.founderCheck, returned: true };
}

export interface EnqueueInput {
  projectId: string;
  key: string;
  title: string;
  brief?: string;
  lane?: string;
  pipeline?: string;
  tier?: number | null;
  builder?: "ui" | "fullstack" | null;
  originThreadId?: string | null;
  /**
   * A small bug runs on its own instead of riding with a planned ticket, and is
   * taken off one it already rides with: one ticket gated a promotion that night
   * but rode with a ticket queued behind three others.
   */
  alone?: boolean;
}

export interface StageDoneInput {
  outcome: "complete" | "changes_requested" | "blocked";
  summary: string;
  /** Author asks for the review to run again after their fixes. */
  rereview?: boolean;
  /** What the founder must try on the branch before it ships. */
  founderCheck?: string | FounderCheckInput;
  /** Before, after and why, for the founder to read once it ships. */
  changeNote?: ChangeNoteInput;
  /** Why the founder no longer needs to try this ticket; clears an earlier check. */
  founderCheckWithdrawn?: string;
  /** Before/after renders for a check given as text (the CLI). */
  screenshots?: readonly Attachment[];
  /** An experiment's finished report: an absolute path the Architect can open. */
  report?: string;
}

export interface ChangeNoteInput {
  before: string;
  after: string;
  why: string;
}

export interface FounderCheckInput {
  before: string;
  why: string;
  now: string;
  /**
   * What they are asked to do: look at the before/after screenshots (the default),
   * or test on their phone, kept for a significant change to how something works
   * or a large UI change.
   */
  kind?: "screenshots" | "phone";
  account: string;
  steps: string[];
  /** Before/after renders, already stored as project attachments. */
  screenshots?: readonly Attachment[];
  /** After their notes: what was changed for each one, and what from earlier they still has to check. Shown first. */
  sinceLast?: string;
  /** Why there are no renders (nothing on screen changed), when there are none. */
  noScreenshots?: string;
}

/**
 * What an ask looks like in the inbox, by kind. Only a decision carries
 * options and a recommendation: something they simply have to do, or try, is
 * steps and an account, and must not be dressed up as a choice.
 */
function askShape(input: AskInput): Pick<InboxEntry, "kind" | "context" | "options" | "recommendation"> {
  const kind = input.kind ?? "decision";
  if (kind === "decision") {
    return {
      kind: "question",
      context: input.context ?? "",
      options: input.options ?? [],
      recommendation: input.recommendation ?? "",
    };
  }
  const context = [
    (input.context ?? "").trim(),
    input.account ? `Test account: ${input.account.trim()}` : "",
    (input.steps ?? []).length > 0 ? `**Steps**\n${input.steps!.map((step) => `- ${step.trim()}`).join("\n")}` : "",
  ]
    .filter((part) => part !== "")
    .join("\n\n");
  return { kind, context, options: [], recommendation: "" };
}

/** The one shape every "try before it ships" message takes. */
export function renderFounderCheck(check: FounderCheckInput): string {
  const phone = check.kind === "phone";
  const since = check.sinceLast?.trim() ?? "";
  return [
    ...(since === "" ? [] : [`**What changed since your last try:**\n${since}`]),
    `**Before:** ${check.before.trim()}`,
    `**Why:** ${check.why.trim()}`,
    `**Now:** ${check.now.trim()}`,
    phone ? `**Needs your review: try it on your phone**` : `**Needs your review: look at the screenshots**`,
    ...(check.account.trim() === "" ? [] : [`Test account: ${check.account.trim()}`]),
    ...((check.screenshots?.length ?? 0) === 0 && (check.noScreenshots?.trim() ?? "") !== "" ? [`No screenshots: ${check.noScreenshots!.trim()}`] : []),
    ...(check.steps.length === 0 ? [] : [`**Steps to test**\n${check.steps.map((step) => `- ${step.trim()}`).join("\n")}`]),
  ].join("\n\n");
}

/** One provider account's usage, as bb's usage limits report it. */
export interface AccountUsage {
  status: string;
  planLabel?: string | null;
  windows?: { label: string; usedPercent: number; resetsAt: string | null; model?: string }[];
}

export interface AskInput {
  question: string;
  context?: string;
  options?: string[];
  recommendation?: string;
  /** decision: they choose between outcomes. todo: they do something. test: they try shipped work. */
  kind?: "decision" | "todo" | "test";
  /** For todo and test: the test account and password, if they need one. */
  account?: string;
  /** For todo and test: what to do, one action per step. */
  steps?: string[];
  /** Absolute paths of mockups or other files they should open; the inbox links each one. */
  files?: string[];
}

export interface FyiInput {
  /** The news in one short sentence. */
  title: string;
  /** What changed or happened, what they will see, and when it ends, in a few plain sentences. */
  body?: string;
}

/**
 * Puts each file they should open under the context as a link the inbox opens.
 * On one day a prototype was named in plain text, which cannot
 * be tapped on their phone; an ask that names an HTML file without passing it
 * in files is refused.
 */
export function withFileLinks(input: AskInput): AskInput {
  const files = (input.files ?? []).map((file) => file.trim()).filter((file) => file !== "");
  for (const file of files) {
    if (!file.startsWith("/") || file.split("/").includes("..")) throw new FactoryError(`files takes absolute paths on this machine; "${file}" is not one.`);
  }
  const text = [input.question, input.context ?? "", ...(input.options ?? []), input.recommendation ?? "", ...(input.steps ?? [])].join("\n");
  if (files.length === 0 && /\.html?\b/i.test(text)) {
    throw new FactoryError("This names an HTML file. Pass its absolute path in files so they can tap it open, and do not write the path in the text.");
  }
  if (files.length === 0) return input;
  const links = files.map((file) => `[Open ${file.split("/").at(-1)!.replace(/[[\]]/g, "")}](<${file}>)`).join("\n\n");
  return { ...input, context: [input.context?.trim() ?? "", links].filter((part) => part !== "").join("\n\n") };
}

export class FactoryEngine {
  /** Serialises mutations so two events cannot both start the same ticket. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly store: FactoryStore,
    private readonly effects: Effects,
  ) {}

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  // ---------------------------------------------------------------- tickets

  restoreTitle(projectId: string, key: string): Promise<string> {
    return this.exclusive(async () => {
      const item = this.store.findItemByKey(projectId, key.trim());
      if (!item) throw new FactoryError(`No factory item for ${key}.`);
      if (item.title.trim()) throw new FactoryError(`${item.key} already has a title.`);
      const title = this.effects.ticketFacts?.(projectId, item.key)?.title.trim();
      if (!title) throw new FactoryError(`No ticket title available for ${item.key}.`);
      this.store.restoreTitle(item.id, title);
      this.effects.changed();
      return title;
    });
  }

  enqueue(input: EnqueueInput): Promise<Item> {
    return this.exclusive(async () => {
      if (!input.title.trim()) throw new FactoryError("Give the ticket a non-empty title.");
      const config = this.store.getConfig(input.projectId);
      const facts = this.effects.ticketFacts?.(input.projectId, input.key.trim()) ?? null;
      const pipeline = input.pipeline ?? (facts?.planReviewed === true ? this.pastPlanReview(config, config.defaultPipeline) : config.defaultPipeline);
      if (config.pipelines[pipeline] === undefined) {
        throw new FactoryError(
          `Unknown pipeline "${pipeline}". Known: ${Object.keys(config.pipelines).join(", ")}.`,
        );
      }
      const key = input.key.trim();
      const existing = this.store.findItemByKey(input.projectId, key);
      if (existing !== null && !CLOSED.has(existing.status)) {
        throw new FactoryError(
          `${key} is already in the factory (${existing.status}, lane "${existing.lane}").`,
        );
      }
      const riding = this.hostOf(input.projectId, key);
      if (riding !== null && !(input.alone === true && pipeline === SMALL_BUG_PIPELINE)) {
        throw new FactoryError(`${key} is already in the factory, riding with ${riding.key}. To run it on its own: enqueue it again with --alone.`);
      }
      if (riding !== null) {
        this.store.saveItem({ ...riding, riders: riding.riders.filter((rider) => rider.key.toUpperCase() !== key.toUpperCase()) });
        const owner = this.ownerThread(riding);
        if (owner !== null) await this.effects.send(owner, `${key} no longer rides with ${riding.key}: it now runs on its own.`).catch(() => undefined);
      }
      const givenLane = (input.lane ?? "").trim();
      const bug = { key, title: input.title.trim(), brief: (input.brief ?? "").trim() };
      if (pipeline === SMALL_BUG_PIPELINE && input.alone !== true) {
        const host = await this.rideAlong(input.projectId, bug, givenLane || undefined);
        if (host !== null) {
          this.effects.changed();
          return host;
        }
      }
      const item = this.newItem(input.projectId, bug, givenLane || "Lane 1", pipeline, {
        tier: input.tier ?? null,
        builder: input.builder ?? null,
        // A ticket waits for its open blockers before it starts at all, plan review
        // included (founder, 30 Nov 2026: one ticket began plan review behind another ticket).
        waitingOn: this.openBlockers(input.projectId, key),
        originThreadId: input.originThreadId ?? null,
      });
      await this.scheduleLocked(input.projectId);
      this.effects.changed();
      return this.store.getItem(item.id) ?? item;
    });
  }

  /**
   * The pipeline that runs the rest of `pipeline` from its build, for a ticket
   * whose plan is already reviewed; `pipeline` itself when none is configured.
   * The Architect re-queued one ticket with a reviewed plan, and it would have
   * been reviewed again.
   */
  private pastPlanReview(config: Config, pipeline: string): string {
    const build = buildStageIndex(config, pipeline);
    if (build <= 0) return pipeline;
    const rest = (config.pipelines[pipeline] ?? []).slice(build).join("|");
    return Object.keys(config.pipelines).find((name) => config.pipelines[name]!.join("|") === rest) ?? pipeline;
  }

  /**
   * A ticket's blockers that are still open: its ticket file's `blocked_by`
   * keys, less any that finished here (its ticket file catches up a moment
   * later). The Architect queued one ticket behind four open tickets, and it
   * would have built at once.
   */
  private openBlockers(projectId: string, key: string): string[] {
    const open = this.effects.ticketFacts?.(projectId, key)?.openBlockers ?? [];
    if (open.length === 0) return [];
    const finished = new Set(
      this.store.listItems(projectId).filter((item) => item.status === "done" || item.status === "archived").map((item) => item.key.toUpperCase()),
    );
    return open.filter((blocker) => !finished.has(blocker.toUpperCase()));
  }

  /** Move a ticket to another lane and/or slot. Running work is not interrupted. */
  move(itemId: string, lane: string, position?: number): Promise<Item> {
    return this.exclusive(async () => {
      const item = this.requireItem(itemId);
      const targetLane = lane.trim() || item.lane;
      const others = this.store
        .listItems(item.projectId)
        .filter((other) => other.lane === targetLane && other.id !== item.id);
      const slot = Math.min(Math.max(position ?? others.length + 1, 1), others.length + 1);
      others.splice(slot - 1, 0, { ...item, lane: targetLane });
      others.forEach((other, index) =>
        this.store.saveItem({ ...other, position: index + 1 }),
      );
      await this.scheduleLocked(item.projectId);
      this.effects.changed();
      return this.requireItem(itemId);
    });
  }

  /**
   * Make the lanes match a schedule produced elsewhere (a sequencing skill).
   * The schedule decides which tickets exist and which lane each is in; the
   * founder decides the order inside a lane, so that is never rewritten.
   *   - a ticket new to the factory is queued at the end of its lane
   *   - a ticket whose lane changed moves to the end of the new lane
   *   - a ticket that has not started and is no longer scheduled is cancelled
   *   - work that has started is never stopped or reordered by a sync
   */
  syncLanes(
    projectId: string,
    lanes: { name: string; items: { key: string; title: string; brief?: string; pipeline?: string; tier?: number; builder?: "ui" | "fullstack"; parked?: boolean; waitingOn?: string[] }[] }[],
    originThreadId: string | null,
  ): Promise<string[]> {
    return this.exclusive(async () => {
      const config = this.store.getConfig(projectId);
      const report: string[] = [];
      const scheduled = new Set<string>();
      // Small bugs go last, so the planned ticket each will ride with exists by then.
      const entries = lanes.flatMap((lane) => lane.items.map((entry) => ({ laneName: lane.name.trim(), entry })));
      entries.sort((a, b) => Number(a.entry.pipeline === SMALL_BUG_PIPELINE) - Number(b.entry.pipeline === SMALL_BUG_PIPELINE));
      {
        for (const { laneName, entry } of entries) {
          if (laneName === "") throw new FactoryError("Every lane needs a name.");
          const key = entry.key.trim();
          if (key === "" || scheduled.has(key.toUpperCase())) {
            throw new FactoryError(`Ticket "${key}" is missing or listed twice.`);
          }
          scheduled.add(key.toUpperCase());
          const pipeline = entry.pipeline ?? config.defaultPipeline;
          if (config.pipelines[pipeline] === undefined) {
            throw new FactoryError(`${key}: unknown pipeline "${pipeline}".`);
          }
          const existing = this.store.findItemByKey(projectId, key);
          if (this.hostOf(projectId, key) !== null) continue;
          const siblings = () =>
            this.store.listItems(projectId).filter((item) => item.lane === laneName && !CLOSED.has(item.status));
          if (existing !== null && existing.status === "done") {
            report.push(`${key}: already finished here`);
          } else if (existing !== null && existing.status !== "cancelled") {
            // A plan's tier can change while its ticket waits; follow it until the build starts.
            // While a ticket waits, it follows the schedule: its tier, where it
            // starts, and whether the founder has parked it.
            const waiting =
              existing.status === "queued"
                ? { ...existing, tier: entry.tier ?? existing.tier, builder: entry.builder ?? existing.builder, waitingOn: this.withBlockers(projectId, key, true, entry.waitingOn ?? []), pipeline, stageIndex: remapStage(this.store.getConfig(projectId), existing, pipeline), parked: entry.parked === true, title: entry.title.trim() || existing.title }
                : existing;
            if (waiting !== existing) this.store.saveItem(waiting);
            if (existing.lane === laneName) continue;
            const position = siblings().reduce((max, item) => Math.max(max, item.position), 0) + 1;
            this.store.saveItem({ ...waiting, lane: laneName, position });
            report.push(`${key}: moved from "${existing.lane}" to "${laneName}"`);
          } else {
            const fresh = { key, title: entry.title.trim() || key, brief: (entry.brief ?? "").trim() };
            const host = pipeline === SMALL_BUG_PIPELINE && entry.parked !== true ? await this.rideAlong(projectId, fresh, laneName) : null;
            if (host !== null) {
              report.push(`${key}: rides with ${host.key}`);
              continue;
            }
            this.newItem(projectId, fresh, laneName, pipeline, { tier: entry.tier ?? null, builder: entry.builder ?? null, waitingOn: this.withBlockers(projectId, key, true, entry.waitingOn ?? []), parked: entry.parked === true, originThreadId });
            report.push(`${key}: queued in "${laneName}"`);
          }
        }
      }
      for (const item of this.store.listItems(projectId)) {
        if (item.status !== "queued" || scheduled.has(item.key.toUpperCase()) || item.lane === MAINTENANCE_LANE) continue;
        this.store.saveItem({ ...item, status: "cancelled", riders: [] });
        await this.archiveWorkspaces(item);
        await this.rehome(item);
        report.push(`${item.key}: removed (not started, and no longer scheduled)`);
      }
      await this.scheduleLocked(projectId);
      this.effects.changed();
      return report;
    });
  }

  /**
   * Record the plan's implementer tier and builder on a ticket, so the build
   * stage picks the right role. The plan reviewer calls this when it confirms
   * or raises the tier; a build already running keeps the role it started on.
   */
  setTier(itemId: string, tier: number | null | undefined, builder: "ui" | "fullstack" | null | undefined): Promise<Item> {
    return this.exclusive(async () => {
      const item = this.store.getItem(itemId);
      if (item === null) throw new FactoryError("No such ticket.");
      const next = { ...item, tier: tier === undefined ? item.tier : tier, builder: builder === undefined ? item.builder : builder, updatedAt: Date.now() };
      this.store.saveItem(next);
      this.effects.changed();
      return next;
    });
  }

  /** The stage thread's turn ended: it is no longer working, whatever comes next. */
  markResting(threadId: string): Promise<void> {
    return this.exclusive(async () => {
      const current = this.currentStage(threadId);
      if (current === null || !current.item.working) return;
      this.store.saveItem({ ...current.item, working: false });
      this.effects.changed();
    });
  }

  /**
   * Stage threads the factory last saw mid-turn. After a restart (the
   * founder's machine rebooting with tickets in flight) a turn bb cut off sends
   * no idle event, so these are checked against bb once the plugin is up.
   */
  workingThreads(): string[] {
    const out: string[] = [];
    for (const item of this.store.listItems()) {
      if (item.status !== "running" || !item.working) continue;
      const stageId = currentStageId(this.store, item);
      const threadId = stageId === null || stageId === undefined ? undefined : item.threads[stageId];
      if (threadId !== undefined) out.push(threadId);
    }
    return out;
  }

  /** Put a waiting ticket just before another waiting ticket of its lane, or last. */
  reorderBefore(itemId: string, beforeId: string | null): Promise<Item> {
    return this.exclusive(async () => {
      const item = this.requireItem(itemId);
      if (item.status !== "queued" || item.parked) throw new FactoryError(`${item.key} cannot be reordered.`);
      const waiting = this.store
        .listItems(item.projectId)
        .filter((other) => other.lane === item.lane && other.status === "queued" && !other.parked);
      const slots = waiting.map((other) => other.position).sort((a, b) => a - b);
      const rest = waiting.filter((other) => other.id !== item.id);
      const index = beforeId === null ? rest.length : rest.findIndex((other) => other.id === beforeId);
      if (index === -1) throw new FactoryError("That ticket is not waiting in the same lane.");
      rest.splice(index, 0, item);
      // The lane's waiting slots are reused in the new order, so nothing else moves.
      rest.forEach((other, position) => this.store.saveItem({ ...other, position: slots[position]! }));
      await this.scheduleLocked(item.projectId);
      this.effects.changed();
      return this.requireItem(itemId);
    });
  }

  /** Swap a waiting ticket with the waiting ticket before or after it in its lane. */
  reorder(itemId: string, direction: "up" | "down"): Promise<Item> {
    return this.exclusive(async () => {
      const item = this.requireItem(itemId);
      if (item.status !== "queued") throw new FactoryError(`${item.key} has started; only waiting tickets can be reordered.`);
      const waiting = this.store
        .listItems(item.projectId)
        .filter((other) => other.lane === item.lane && other.status === "queued" && !other.parked);
      const index = waiting.findIndex((other) => other.id === item.id);
      const neighbour = waiting[index + (direction === "up" ? -1 : 1)];
      if (neighbour === undefined) return item;
      this.store.saveItem({ ...item, position: neighbour.position });
      this.store.saveItem({ ...neighbour, position: item.position });
      await this.scheduleLocked(item.projectId);
      this.effects.changed();
      return this.requireItem(itemId);
    });
  }

  /**
   * A stage needs the ticket's issue owner: the thread that reviewed its plan.
   * The founder never carries these. The owner answers with a message to the
   * stage's thread.
   */
  askOwner(threadId: string, question: string): Promise<string> {
    return this.exclusive(async () => {
      const { item, stageId } = this.requireCurrentStage(threadId);
      const label = this.store.getConfig(item.projectId).stages[stageId]?.label ?? stageId;
      const sent = await this.toOwner(
        item,
        threadId,
        `The ${label} stage for ${item.key} (${item.title}) has stopped and needs you, its issue owner: the founder does not carry these. Decide, update the plan if it needs to change, then reply with factory_message (to: "${item.key}:${stageId}") so the work continues. Go back and forth as often as needed. Bring the founder only a product decision, with factory_ask_founder.\n\nFrom the ${label} stage:\n${question.trim()}`,
      );
      if (!sent) {
        throw new FactoryError(`${item.key} has no issue owner to ask. Use factory_stage_done with outcome "blocked".`);
      }
      this.effects.changed();
      return "Sent to this ticket's issue owner. Its answer will arrive in this thread as a message. End your turn.";
    });
  }

  /** Keys of tickets the factory still holds open, for asking the tracker. */
  openTicketKeys(projectId: string): string[] {
    // Recently finished tickets too: one canceled in the tracker after its
    // pipeline ended must not stay "merged" on the board.
    const recent = Date.now() - 14 * 24 * 60 * 60_000;
    const items = this.store.listItems(projectId).filter((item) => !CLOSED.has(item.status) || (item.status === "done" && item.updatedAt >= recent));
    // Blockers named by waiting tickets are asked about too, so a wait on a
    // ticket the factory does not hold clears when the tracker closes it.
    return [...new Set([...items.map((item) => item.key), ...items.flatMap((item) => item.waitingOn)].map((key) => key.toUpperCase()))];
  }

  /** Lines the watch command printed, by project, with when each was sent. */
  private watchSent = new Map<string, Map<string, number>>();
  /** Per project: since when fewer than CAPACITY_LOW stages run, and when the Architect was last told. */
  private capacityLowSince = new Map<string, number>();
  private memoryPausedAt = new Map<string, number>();
  private memoryStartedAt = new Map<string, number>();
  /**
   * A ticket the founder has worked with (wrote in one of its threads, answered
   * its inbox entry, sent check notes, or marked with `bb solo-factor founder`) is
   * theirs until it is finished: never paused for memory, never waiting for a
   * slot; others pause instead. A two-hour window, and then "until they see the
   * next check", both let one ticket be paused mid-rework, the second time when
   * the builder's new check reset their notes before code review (11-12 Dec
   * 2026): "It shouldn't get bumped, I need it to get done."
   * Saved on the ticket: an in-memory note was lost at the next plugin update.
   */
  private founderEngaged(item: Item): boolean {
    const current = this.store.getItem(item.id) ?? item;
    if (current.founderCheck?.returned === true && !current.founderCheck.approved) return true;
    return (current.founderAt ?? item.founderAt ?? null) !== null;
  }

  /** A paused or slot-waiting ticket they just turned to runs now, whatever memory says. */
  private async runForFounder(itemId: string, threadId: string | null): Promise<void> {
    const found = this.store.getItem(itemId);
    if (found === null) return;
    const item = this.store.saveItem({ ...found, founderAt: Date.now() });
    if (item.status !== "queued" || !item.resumePending || item.held) return;
    if (item.pausedThread !== null) {
      // Their own message starts the turn. A resume note is still needed if it carries saved messages.
      if (item.pausedThread === threadId && item.pausedMessages.length === 0) {
        this.store.saveItem({ ...item, status: "running", resumePending: false, working: true, pausedThread: null, pausedCommand: null, nudged: false, stallOwnerSent: false });
        this.effects.log(`${item.key}: resumed for the founder.`);
        this.effects.changed();
      } else {
        await this.resumePaused(item);
      }
      return;
    }
    await this.runStage({ ...item, status: "running", resumePending: false }, this.store.getConfig(item.projectId));
  }

  /** Someone acting for the founder says they are working with this ticket (bb solo-factor founder). */
  markFounderWorking(itemId: string): Promise<Item> {
    return this.exclusive(async () => {
      await this.runForFounder(itemId, null);
      return this.store.getItem(itemId)!;
    });
  }

  /** Undo bb solo-factor founder: the ticket runs and pauses like any other. */
  clearFounderWorking(itemId: string): Promise<Item> {
    return this.exclusive(async () => {
      const found = this.store.getItem(itemId);
      if (found === null) throw new FactoryError("No such ticket.");
      const item = this.store.saveItem({ ...found, founderAt: null });
      this.effects.changed();
      return item;
    });
  }

  /** The founder started a turn in a thread themselves. */
  onFounderTurn(threadId: string): Promise<void> {
    return this.exclusive(async () => {
      const itemId = this.store.getBinding(threadId)?.itemId ?? null;
      if (itemId !== null) await this.runForFounder(itemId, threadId);
    });
  }

  /** Whether a thread belongs to a ticket, so its founder turns are worth reading. */
  isTicketThread(threadId: string): boolean {
    return (this.store.getBinding(threadId)?.itemId ?? null) !== null;
  }
  private capacityNudgedAt = new Map<string, number>();

  /**
   * Tell the Architect the factory has room and nothing planned to fill it.
   * The founder found it idle with backlog bugs unplanned: the
   * Architect only acts on events, and the factory starts only planned tickets.
   * Fires when fewer than CAPACITY_LOW stages have run for CAPACITY_LOW_MS,
   * fewer than CAPACITY_LOW tickets wait ready to start (otherwise the factory
   * fills itself), and some ticket still needs a plan; or, however busy, when
   * nothing is ready and an urgent or high filed ticket has no plan; at most every
   * CAPACITY_NUDGE_MS, and with the
   * facts the Architect needs so it does not spend a turn collecting them.
   */
  async checkCapacity(projectId: string, now = Date.now()): Promise<string | null> {
    const architect = this.store.getAgent(projectId, "architect").threadId;
    if (architect === null || this.effects.unplannedTickets === undefined) return null;
    const items = this.store.listItems(projectId);
    const running = this.runningCount(projectId);
    if (running >= CAPACITY_LOW) this.capacityLowSince.delete(projectId);
    else if (!this.capacityLowSince.has(projectId)) this.capacityLowSince.set(projectId, now);
    const lowSince = this.capacityLowSince.get(projectId) ?? null;
    const active = new Set(items.filter((item) => !CLOSED.has(item.status)).map((item) => item.key));
    const text = capacityNudge({
      now,
      running,
      cap: this.store.getConfig(projectId).maxRunningStages,
      paused: items.filter((item) => item.background !== null && !outsideRunningCap(item) && (item.status === "running" || item.status === "with-owner" || item.status === "with-planner")).length,
      lowSince,
      nudgedAt: this.capacityNudgedAt.get(projectId) ?? null,
      ready: items.filter((item) => item.status === "queued" && !item.parked && !item.held && !this.stillWaiting(item, items)).length,
      founderLanes: [...new Set(items.filter((item) => item.status === "needs-founder").map((item) => `${item.lane} (${item.key})`))],
      unplanned: this.effects.unplannedTickets(projectId).filter((ticket) => !active.has(ticket.key)),
    });
    if (text === null) return null;
    this.capacityNudgedAt.set(projectId, now);
    await this.effects.send(architect, text).catch(() => undefined);
    return text;
  }

  /**
   * Who hears about the queue itself (the watch command's alerts, long waits,
   * overdue or stuck background commands): the Mechanic, who owns the
   * machine, and the Architect only when there is no Mechanic. The Architect's
   * turns go to the product.
   */
  private queueKeeper(projectId: string): string | null {
    return this.store.getAgent(projectId, "mechanic").threadId ?? this.store.getAgent(projectId, "architect").threadId;
  }

  /** Run the project's watch command and tell the Mechanic each new line it prints. */
  async checkWatch(projectId: string): Promise<string[]> {
    const command = this.store.getConfig(projectId).watchCommand.trim();
    if (command === "" || this.effects.runWatch === undefined) return [];
    const output = await this.effects.runWatch(projectId, command).catch(() => "");
    const now = Date.now();
    const sent = this.watchSent.get(projectId) ?? new Map<string, number>();
    this.watchSent.set(projectId, sent);
    for (const [line, at] of sent) if (now - at > 3600_000) sent.delete(line);
    const fresh = output.split("\n").map((line) => line.trim()).filter((line) => line !== "" && !sent.has(line)).slice(0, 5);
    if (fresh.length === 0) return [];
    const keeper = this.queueKeeper(projectId);
    if (keeper === null) return [];
    for (const line of fresh) sent.set(line, now);
    await this.effects.send(keeper, `Factory watch: ${fresh.join("\n")}`).catch(() => undefined);
    return fresh.map((line) => `watch: ${line}`);
  }

  /** Ask the tracker about every open ticket and follow what it says. */
  async followTracker(projectId: string): Promise<string[]> {
    const command = this.store.getConfig(projectId).trackerStatesCommand.trim();
    const keys = this.openTicketKeys(projectId);
    if (keys.length === 0) return [];
    // A project whose tickets live here is its own tracker: read the files, run no command.
    const fromTickets = this.effects.ticketStates?.(projectId, keys) ?? null;
    if (fromTickets !== null) return this.reconcileTracker(projectId, fromTickets);
    if (command === "" || this.effects.trackerStates === undefined) return [];
    const states = await this.effects.trackerStates(projectId, command, keys);
    return this.reconcileTracker(projectId, states);
  }

  /**
   * Follow the tracker for tickets the factory still holds open. A ticket
   * cancelled there is cancelled here; one done there (merged) is done here.
   * One ticket was cancelled in the tracker and sat as "needs you" with nothing
   * in the inbox; another merged by hand and stayed "failed".
   * A ticket whose agent is mid-turn waits for the next check, so a ship
   * stage finishing its own report is never overtaken.
   */
  reconcileTracker(projectId: string, states: Record<string, string>): Promise<string[]> {
    return this.exclusive(async () => {
      const report: string[] = [];
      const config = this.store.getConfig(projectId);
      const closedThere = (key: string) => {
        const state = states[key] ?? states[key.toUpperCase()];
        return state === "done" || state === "cancelled";
      };
      for (const item of this.store.listItems(projectId)) {
        // A running ticket can carry a wait too: its plan review runs while the build waits.
        if ((item.status !== "queued" && item.status !== "running") || !item.waitingOn.some(closedThere)) continue;
        const cleared = item.waitingOn.filter(closedThere);
        this.store.saveItem({ ...item, waitingOn: item.waitingOn.filter((key) => !closedThere(key)) });
        report.push(`${item.key}: no longer waits on ${cleared.join(", ")} (closed in the tracker)`);
      }
      for (const item of this.store.listItems(projectId)) {
        // A finished item whose ticket was canceled is canceled: the board
        // showed one ticket as merged after its rider alone shipped.
        if (item.status === "done" && (states[item.key] ?? states[item.key.toUpperCase()]) === "cancelled") {
          this.store.saveItem({ ...item, status: "cancelled", riders: [] });
          await this.archiveWorkspaces(item);
          report.push(`${item.key}: finished here but canceled in the tracker`);
          continue;
        }
        // A ticket closed in its file carries the pull request that merged it.
        // one ticket merged in another ticket's thread, reached Done through the
        // tracker with no PR, and showed "Finished, not merged".
        const ticketPr = () => this.effects.ticketFacts?.(projectId, item.key)?.pr ?? null;
        if (item.status === "done" && item.pr === null && (states[item.key] ?? states[item.key.toUpperCase()]) === "done") {
          const pr = ticketPr();
          if (pr !== null) {
            this.store.saveItem({ ...item, pr });
            report.push(`${item.key}: merged in PR #${pr}`);
          }
          continue;
        }
        if (CLOSED.has(item.status)) continue;
        const state = states[item.key] ?? states[item.key.toUpperCase()];
        if (state !== "done" && state !== "cancelled") continue;
        if (item.working && item.status === "running") continue;
        this.closeEntriesFor(item.id, { all: true });
        if (state === "cancelled") {
          this.store.saveItem({ ...item, status: "cancelled", riders: [] });
          await this.rehome(item);
          const stageId = currentStageId(this.store, item);
          const threadId = stageId === undefined ? undefined : item.threads[stageId];
          if (threadId !== undefined && item.status !== "queued") {
            await this.effects.send(threadId, `${item.key} was cancelled in the tracker, so the factory has closed it. Stop work on it; there is nothing to report.`).catch(() => undefined);
          }
          await this.archiveWorkspaces(item);
          report.push(`${item.key}: cancelled in the tracker`);
        } else {
          const stages = config.pipelines[item.pipeline] ?? [];
          this.store.saveItem({ ...item, status: "done", stageIndex: stages.length, pr: item.pr ?? ticketPr() });
          report.push(`${item.key}: done in the tracker`);
        }
        this.effects.log(report[report.length - 1]!);
      }
      if (report.length > 0) {
        await this.scheduleLocked(projectId);
        this.effects.changed();
      }
      return report;
    });
  }

  /**
   * Replace what a ticket waits on. A sync skips tickets already queued, so
   * without this a wait could only change by cancelling and re-queueing.
   * Empty clears every wait; the ticket's open blocked_by still holds its build.
   */
  setWaits(itemId: string, keys: string[]): Promise<Item> {
    return this.exclusive(async () => {
      const item = this.requireItem(itemId);
      if (CLOSED.has(item.status)) throw new FactoryError(`${item.key} is ${item.status}; it waits on nothing.`);
      const waits = [...new Set(keys.map((key) => key.trim().toUpperCase()).filter((key) => key !== "" && key !== item.key.toUpperCase()))];
      const saved = this.store.saveItem({ ...item, waitingOn: waits });
      await this.scheduleLocked(item.projectId);
      this.effects.changed();
      return this.store.getItem(saved.id) ?? saved;
    });
  }

  cancel(itemId: string): Promise<Item> {
    return this.exclusive(async () => {
      const item = this.requireItem(itemId);
      for (const threadId of new Set([...Object.values(item.threads), this.ownerThread(item)])) {
        if (threadId !== null) await this.discardQuotaWait(threadId);
      }
      const saved = this.store.saveItem({ ...item, status: "cancelled", riders: [] });
      this.closeEntriesFor(item.id, { all: true });
      // A finished ticket's riders shipped with it (one ticket rode another ticket's
      // ship): only an unfinished ticket's riders need a new ride.
      if (item.status !== "done") await this.rehome(item);
      await this.archiveWorkspaces(item);
      await this.scheduleLocked(item.projectId);
      this.effects.changed();
      return saved;
    });
  }

  /**
   * Why the founder cannot move `key` off the Board from the ticket panel, in
   * one plain line, or null when they can. A ticket the factory has started (any
   * stage) stays until that work finishes or is stopped from its thread; so
   * does a small bug riding with one.
   */
  boardHold(projectId: string, key: string): string | null {
    const item = this.store.findItemByKey(projectId, key.trim());
    const upper = key.trim().toUpperCase();
    if (item !== null && !CLOSED.has(item.status) && item.status !== "queued") {
      const stageId = currentStageId(this.store, item);
      const stage = stageId === undefined ? "work" : (this.store.getConfig(projectId).stages[stageId]?.label ?? stageId);
      return `${upper} is in ${stage} in the Factory, so it stays on the Board until that finishes or is stopped from its thread.`;
    }
    const host = this.hostOf(projectId, upper);
    if (host !== null && host.status !== "queued") {
      return `${upper} rides with ${host.key}, which the Factory is working on, so it stays on the Board until that finishes.`;
    }
    return null;
  }

  /**
   * The founder moved `key` off the Board (to backlog, later, done or
   * canceled) before the factory started it: its queued item leaves the lane
   * at once, the lane re-sequences, and its small bugs find another ride. A
   * small bug riding with a waiting ticket just stops riding.
   */
  releaseQueued(projectId: string, key: string): Promise<string | null> {
    return this.exclusive(async () => {
      const upper = key.trim().toUpperCase();
      if (this.boardHold(projectId, upper) !== null) return null;
      const item = this.store.findItemByKey(projectId, upper);
      let report: string | null = null;
      if (item !== null && item.status === "queued") {
        this.store.saveItem({ ...item, status: "cancelled", riders: [] });
        await this.archiveWorkspaces(item);
        this.closeEntriesFor(item.id, { all: true });
        await this.rehome(item);
        report = `${item.key}: left ${item.lane} (moved off the Board by the founder)`;
      } else {
        const host = this.hostOf(projectId, upper);
        if (host !== null && host.status === "queued") {
          this.store.saveItem({ ...host, riders: host.riders.filter((rider) => rider.key.toUpperCase() !== upper) });
          report = `${upper}: no longer rides with ${host.key} (moved off the Board by the founder)`;
        }
      }
      if (report === null) return null;
      this.effects.log(report);
      await this.scheduleLocked(projectId);
      this.effects.changed();
      return report;
    });
  }

  /** Skip the current stage (or leave a `returned` hold) and carry on. */
  advance(itemId: string, summary?: string): Promise<Item> {
    return this.exclusive(async () => {
      const item = this.requireItem(itemId);
      if (CLOSED.has(item.status) || item.status === "queued") {
        throw new FactoryError(`${item.key} is ${item.status}; there is no stage to advance.`);
      }
      this.closeEntriesFor(item.id);
      const result = await this.forward(
        { ...item, lastSummary: summary?.trim() || item.lastSummary },
        false,
      );
      this.effects.changed();
      return result;
    });
  }

  /** Start whatever the lanes and the capacity limit now allow. */
  schedule(projectId: string): Promise<void> {
    return this.exclusive(async () => {
      await this.scheduleLocked(projectId);
      this.effects.changed();
    });
  }

  private async scheduleLocked(projectId: string): Promise<void> {
    const config = this.store.getConfig(projectId);
    const items = this.store.listItems(projectId);
    const cap = config.maxRunningStages;
    let running = this.runningCount(projectId);
    // Memory, not a count, decides whether another agent fits (founder, 5 Dec
    // 2026). Measured once per pass; unknown memory falls back to the backstop.
    let memoryChecked = false;
    let free: number | null = null;
    const fits = async (item: Item): Promise<boolean> => {
      if (outsideRunningCap(item) || this.founderEngaged(item)) return true;
      if (running >= cap) return false;
      if (this.laneFull(item, config)) return false;
      if (!memoryChecked) {
        memoryChecked = true;
        free = (await this.effects.memoryFreePercent?.().catch(() => null)) ?? null;
        if (free !== null && free < config.minFreeMemoryPercent) this.effects.log(`Holding new stages: ${free}% of memory free, below ${config.minFreeMemoryPercent}%.`);
      }
      // A paused stage comes back only with some room to spare, or pausing and
      // resuming would take turns at the floor.
      // With nothing running there is no turn-taking to avoid: the first one
      // comes back at the floor itself. An idle machine once sat at 43%
      // free, under the 45% resume mark, and every paused stage stayed stopped.
      const margin = item.pausedThread !== null && running > 0 ? MEMORY_RESUME_MARGIN : 0;
      const floor = config.minFreeMemoryPercent + margin;
      if (free === null) return true;
      if (free < floor) return false;
      // Near the floor, one start per minute, so each start's memory shows in the
      // next reading. One reading once started eleven stages at 42% free after a
      // plugin update, on a Mac that had restarted three times that day.
      if (free < config.minFreeMemoryPercent + MEMORY_TIGHT_BAND) {
        const now = Date.now();
        const last = this.memoryStartedAt.get(projectId);
        if (last !== undefined && now - last < MEMORY_START_EVERY_MS) return false;
        this.memoryStartedAt.set(projectId, now);
      }
      return true;
    };
    // Holds lift on their own once the squeeze is over (HOLD_MAX_MS).
    const holds = items.filter((item) => item.held && !item.holdUntilRelease && !CLOSED.has(item.status));
    if (holds.length > 0) {
      if (!memoryChecked) {
        memoryChecked = true;
        free = (await this.effects.memoryFreePercent?.().catch(() => null)) ?? null;
      }
      const roomy = free !== null && free >= config.minFreeMemoryPercent + MEMORY_RESUME_MARGIN;
      const now = Date.now();
      for (const item of holds) {
        // A hold from before heldAt existed counts from now.
        const since = item.heldAt ?? now;
        if (item.heldAt === null) this.store.saveItem({ ...item, heldAt: now });
        if (now - since < (roomy ? HOLD_MIN_MS : HOLD_MAX_MS)) continue;
        const released = this.store.saveItem({ ...this.store.getItem(item.id)!, held: false, heldAt: null });
        item.held = false;
        item.heldAt = null;
        this.effects.log(`${released.key}: hold lifted (${now - since >= HOLD_MAX_MS ? "four hours passed" : `${free}% of memory free`}).`);
      }
    }
    // A ticket held for a free slot (approved at the founder gate while the
    // factory was full) goes before any new start.
    // Highest priority first, then oldest: two high-priority builds once sat
    // behind whatever was paused earliest.
    const priorityOf = (item: Item) => {
      const index = PRIORITY_RANK.indexOf(this.effects.ticketFacts?.(projectId, item.key)?.priority ?? "normal");
      return index === -1 ? PRIORITY_RANK.indexOf("normal") : index;
    };
    const resuming = items.filter((item) => item.status === "queued" && item.resumePending && !item.held)
      .sort((a, b) => priorityOf(a) - priorityOf(b) || a.updatedAt - b.updatedAt);
    for (const item of resuming) {
      if (!(await fits(item))) continue;
      if (item.pausedThread !== null) {
        await this.resumePaused(item);
        if (!outsideRunningCap(item)) running += 1;
        continue;
      }
      await this.runStage({ ...item, status: "running", resumePending: false }, config);
      if (!outsideRunningCap(item)) running += 1;
    }
    // Every ticket free to start is a candidate, across all lanes, and the
    // highest priority starts first when room is short (following
    // lane order once started a normal ticket before a high one). A lane does
    // not limit work in flight. Real dependencies are waits
    // (blocked_by), dev functions take turns through the dev test turn, merges
    // through ship, compute through memory. Parked ("Later") tickets never start.
    const candidates = items.filter((item) => item.status === "queued" && !item.parked && !item.held && !item.resumePending && !this.stillWaiting(item, items));
    const rank = (item: Item) => {
      const index = PRIORITY_RANK.indexOf(this.effects.ticketFacts?.(projectId, item.key)?.priority ?? "normal");
      return index === -1 ? PRIORITY_RANK.indexOf("normal") : index;
    };
    for (const next of candidates.map((item) => ({ item, rank: rank(item) })).sort((a, b) => a.rank - b.rank).map(({ item }) => item)) {
      if (!(await fits(next))) continue;
      await this.runStage(next, config);
      if (!outsideRunningCap(next)) running += 1;
    }
  }

  /** The schedule's waits, plus the ticket's open blockers when it would start its build next. */
  private withBlockers(projectId: string, key: string, atBuild: boolean, waits: string[]): string[] {
    if (!atBuild) return waits;
    const upper = new Set(waits.map((wait) => wait.toUpperCase()));
    return [...waits, ...this.openBlockers(projectId, key).filter((blocker) => !upper.has(blocker.toUpperCase()))];
  }

  /**
   * A wait holds while the ticket it names is still open here. One that
   * merged or was cancelled no longer holds, so the next ticket starts when
   * its blocker lands rather than at the next sync. A name the factory does
   * not hold (a blocker off the board) holds until a sync drops it.
   */
  private stillWaiting(item: Item, items: Item[]): boolean {
    // A wait on another ticket holds the build, not the plan review before it:
    // one ticket and another ticket waited on build-time file overlaps and sat at plan
    // review all week. The reviewed plan then waits at
    // its build (see forward).
    const build = buildStageIndex(this.store.getConfig(item.projectId), item.pipeline);
    if (build > 0 && item.stageIndex < build) return false;
    return item.waitingOn.some((key) => {
      const named = items.filter((candidate) => candidate.key.toUpperCase() === key.toUpperCase());
      if (named.some((candidate) => !CLOSED.has(candidate.status))) return true;
      // Only a finished ticket releases a wait. One cancelled here may still be
      // open in the tracker (one ticket rode with another ticket's work):
      // it holds until the tracker reports it closed (followTracker drops it).
      return !named.some((candidate) => candidate.status === "done" || candidate.status === "archived");
    });
  }

  // ----------------------------------------------------------------- stages

  /** Stages with an agent at work (or its owner working on it), across lanes. */
  /** The item's lane already has as many tickets working as its limit allows (a waiting background command still counts: it holds memory). */
  private laneFull(item: Item, config: Config): boolean {
    const limit = config.laneLimits[item.lane];
    if (limit === undefined) return false;
    const working = this.store.listItems(item.projectId).filter((other) =>
      other.id !== item.id && other.lane === item.lane && !outsideRunningCap(other) && (other.status === "running" || other.status === "with-owner" || other.status === "with-planner")).length;
    return working >= limit;
  }

  private runningCount(projectId: string, exceptId: string | null = null): number {
    return this.store.listItems(projectId).filter((item) =>
      // A stage idle on a factory background command (a deploy wait, a QA run)
      // has no agent working; counting it kept one ticket from starting while
      // two stages only waited on the dev test turn.
      item.id !== exceptId && !outsideRunningCap(item) && item.background === null && (item.status === "running" || item.status === "with-owner" || item.status === "with-planner")).length;
  }

  /**
   * Below the memory floor, pause one running stage: backlog bugs first, then
   * the lowest priority, never a ship stage (it is merging). One every
   * MEMORY_PAUSE_EVERY_MS; paused stages resume above the floor plus a margin.
   * The founder could not use their Mac once with memory under 40%.
   */
  async checkMemory(projectId: string, now = Date.now()): Promise<string | null> {
    const config = this.store.getConfig(projectId);
    const free = (await this.effects.memoryFreePercent?.().catch(() => null)) ?? null;
    if (free === null || free >= config.minFreeMemoryPercent) return null;
    const last = this.memoryPausedAt.get(projectId);
    if (last !== undefined && now - last < MEMORY_PAUSE_EVERY_MS) return null;
    // An idle Docker VM holds about 3 GB. Where the project allows it, quit it
    // before stopping anyone's work; a task that needs it opens it again.
    const quit = !config.quitIdleDocker ? null : (await this.effects.quitIdleDocker?.().catch(() => null)) ?? null;
    if (quit !== null) {
      this.memoryPausedAt.set(projectId, now);
      const line = `${quit} (${free}% free, below ${config.minFreeMemoryPercent}%); no stage paused.`;
      this.effects.log(line);
      return line;
    }
    const rank = (item: Item) => {
      const facts = this.effects.ticketFacts?.(projectId, item.key) ?? null;
      const priority = PRIORITY_RANK.indexOf(facts?.priority ?? "normal");
      return (facts?.shelf === "bugs" ? 100 : 0) + (priority === -1 ? 2 : priority);
    };
    const eligible = this.store.listItems(projectId).filter((item) => {
      if (item.status !== "running" || outsideRunningCap(item) || this.founderEngaged(item)) return false;
      const stages = config.pipelines[item.pipeline] ?? [];
      return item.stageIndex < stages.length - 1 && item.threads[stages[item.stageIndex] ?? ""] !== undefined;
    });
    // A stage with a background command in flight is never paused for memory.
    // Its agent is idle, so a pause frees only the command, and it ends that
    // command: a queued one loses its place in line (one ticket, a 180-minute
    // dev-turn wait), a running QA replay loses every model call
    // it made. one ticket's live onboarding replay was killed by three memory
    // pauses once, about 200 calls each time. Heavy
    // local checks are admitted by the project's own memory gate instead.
    const candidates = eligible.filter((item) => item.background === null).sort((a, b) => rank(b) - rank(a) || b.updatedAt - a.updatedAt);
    const victim = candidates[0];
    // One stage always keeps working: pausing the last stops the factory
    // outright while the machine's own baseline sits near the floor.
    // Count every stage in flight, background commands included: those use memory too.
    const inFlight = this.store.listItems(projectId).filter((item) => item.status === "running" && !outsideRunningCap(item)).length;
    if (victim === undefined || inFlight <= 1) return null;
    this.memoryPausedAt.set(projectId, now);
    await this.pauseStage(victim.id);
    const line = `${victim.key}: paused for memory (${free}% free, below ${config.minFreeMemoryPercent}%); it resumes in its own thread at ${config.minFreeMemoryPercent + MEMORY_RESUME_MARGIN}%.`;
    this.effects.log(line);
    return line;
  }

  /**
   * Pause a running stage to free memory: stop its thread (its transcript and
   * workspace stay), end its background command, and hold the ticket for the
   * next free slot ahead of new starts. When a slot frees, the same thread is
   * told to carry on (founder: the machine needed memory back now).
   */
  async pauseStage(itemId: string): Promise<Item> {
    return this.exclusive(async () => {
      const saved = await this.pauseStageLocked(this.requireItem(itemId));
      this.effects.changed();
      return saved;
    });
  }

  private async pauseStageLocked(item: Item): Promise<Item> {
    if (item.status !== "running") throw new FactoryError(`${item.key} is ${item.status}, not running; only a running stage can be paused.`);
    const stageId = currentStageId(this.store, item);
    const threadId = stageId === undefined ? undefined : item.threads[stageId];
    if (threadId === undefined) throw new FactoryError(`${item.key} has no thread for its current stage.`);
    if (item.background !== null) {
      await this.effects.closeBackground?.(item.background.terminalId).catch((error) => this.effects.log(`${item.key}: could not end its background command: ${messageOf(error)}`));
    }
    await this.effects.stopThread?.(threadId).catch((error) => this.effects.log(`${item.key}: could not stop ${threadId}: ${messageOf(error)}`));
    const saved = this.store.saveItem({
      ...item,
      status: "queued",
      resumePending: true,
      working: false,
      pausedThread: threadId,
      pausedCommand: item.background?.command ?? null,
      background: null,
      nudged: false,
      stallOwnerSent: false,
    });
    this.effects.log(`${item.key}: paused; ${threadId} carries on when a running slot frees.`);
    return saved;
  }

  /**
   * Hold a ticket so nothing starts or resumes it until released: a running
   * stage is paused first (its thread carries on after release). The founder
   * asked for backlog bugs to sit idle once; `later` is their own
   * parking state and a lanes sync rewrites `parked`, so this is separate.
   */
  holdItem(itemId: string, held: boolean, untilRelease = false): Promise<Item> {
    return this.exclusive(async () => {
      const current = this.requireItem(itemId);
      const item = held && current.status === "running" ? await this.pauseStageLocked(current) : current;
      const saved = this.store.saveItem({ ...item, held, heldAt: held ? Date.now() : null, holdUntilRelease: held && (untilRelease || item.holdUntilRelease) });
      this.effects.log(`${saved.key}: ${held ? "held" : "released"}.`);
      if (!held) await this.scheduleLocked(saved.projectId);
      this.effects.changed();
      return saved;
    });
  }

  private async resumePaused(item: Item): Promise<Item> {
    const threadId = item.pausedThread!;
    const rerun = item.pausedCommand === null ? "" : ` Your background command was ended by the pause; start it again if you still need it: ${item.pausedCommand}`;
    const saved = this.store.saveItem({ ...item, status: "running", resumePending: false, working: true, pausedThread: null, pausedCommand: null, nudged: false, stallOwnerSent: false });
    try {
      const resume = `The factory paused your stage and has a slot for you again. Carry on with ${item.key} from where you stopped; your workspace is as you left it.${rerun}`;
      await this.effects.send(threadId, [resume, ...item.pausedMessages].join("\n\n"));
    } catch (error) {
      return this.fail(saved, `Could not resume ${item.key}: ${messageOf(error)}`, threadId);
    }
    this.effects.log(`${item.key}: resumed in ${threadId}.`);
    return item.pausedMessages.length === 0 ? saved : this.store.saveItem({ ...saved, pausedMessages: [] });
  }

  /**
   * Start a stage that adds a running agent (a ticket coming back from the
   * founder gate, a re-review), or hold it for the next free slot when the
   * factory already runs its limit. A ticket already running that moves to its
   * next stage adds nothing and starts at once.
   */
  private async startOrDefer(item: Item, config: Config, handover = ""): Promise<Item> {
    const before = this.store.getItem(item.id);
    if (!item.held && (before?.status === "running" || outsideRunningCap(item) || (this.runningCount(item.projectId, item.id) < config.maxRunningStages && !this.laneFull(item, config)))) {
      return this.runStage({ ...item, resumePending: false }, config, handover);
    }
    const held = this.store.saveItem({ ...item, status: "queued", resumePending: true, working: false });
    if (!item.held) this.effects.log(`${item.key}: waiting for a free running slot (${config.maxRunningStages} agents are working).`);
    return held;
  }

  private async runStage(item: Item, config: Config, handover = "", retiredThreads: string[] = []): Promise<Item> {
    const stageId = config.pipelines[item.pipeline]?.[item.stageIndex];
    const stage = stageId === undefined ? undefined : config.stages[stageId];
    const configured = stage === undefined || stageId === undefined ? undefined : stageRole(config, stageId, stage, item);
    const role = configured === undefined ? undefined : this.available(item.projectId, configured);
    if (stageId === undefined || stage === undefined || role === undefined) {
      return this.fail(item, `Stage ${item.stageIndex} of pipeline "${item.pipeline}" is not configured.`, null);
    }
    const prompt = [
      handover,
      ...item.pausedMessages,
      ridersText(item),
      fillTemplate(stage.prompt, {
        key: item.key,
        title: item.title,
        brief: item.brief,
        lane: item.lane,
        previous:
          item.lastSummary === ""
            ? ""
            : `Handoff from the previous stage:\n${item.lastSummary}`,
      }).trim(),
      stageProtocol(item, stage.label, stage.review, stage.owner, item.stageIndex === (config.pipelines[item.pipeline]?.length ?? 0) - 1),
    ]
      .filter((part) => part !== "")
      .join("\n\n");
    try {
      const previous = item.threads[stageId];
      if (previous !== undefined) await this.discardQuotaWait(previous);
      const workspace = await this.workspaceOf(item);
      const { threadId, environmentId } = await this.effects.spawn({
        projectId: item.projectId,
        target:
          workspace === null
            ? { type: "new-worktree" }
            : { type: "reuse", environmentId: workspace },
        // A thread is titled with its role alone: the ticket is the workspace's
        // name, and a thread can go on to work on another ticket.
        title: threadTitle(stage),
        prompt,
        role,
        binding: { kind: "stage", itemId: item.id, stage: stageId },
        pinned: false,
      });
      this.store.bindThread({
        threadId,
        itemId: item.id,
        stage: stageId,
        agentId: null,
        projectId: item.projectId,
      });
      if (workspace === null) this.effects.nameWorkspaceOf(threadId, item.key);
      const started = this.store.saveItem({
        ...item,
        status: "running",
        nudged: false, stallOwnerSent: false, waitingNote: null, waitingSince: null, background: null, pr: null, resumePending: false, pausedThread: null, pausedCommand: null,
        working: true, pausedMessages: [],
        environmentId: workspace ?? environmentId,
        threads: { ...item.threads, [stageId]: threadId },
        ownerBriefed: item.ownerBriefed || (stage.owner && stage.review),
      });
      if (previous !== undefined) retiredThreads = [...retiredThreads, previous];
      for (const oldThread of new Set(retiredThreads)) {
        if (oldThread === threadId) continue;
        await this.effects.send(
          oldThread,
          `Your stage assignment for ${item.key} has been retired. The current stage is ${stage.label} in @thread:${threadId}. End this turn and leave stage work and reports to that thread.`,
        ).catch((error) => this.effects.log(`${item.key}: could not notify the replaced thread: ${messageOf(error)}`));
      }
      return started;
    } catch (error) {
      return this.fail(item, `Could not start ${stage.label}: ${messageOf(error)}`, null);
    }
  }

  /** Move to the next stage that still has to run, or finish the ticket. */
  /**
   * Send a ticket back to its last review stage before where it is now, in a
   * fresh thread: for work that changed after it was reviewed. The issue
   * owner, the Architect, or the founder's CLI asks for it.
   */
  /**
   * Start the current stage again in a fresh thread, or (owner) replace the
   * issue owner, when the thread died: after the 28 Nov 2026 outage one ticket's
   * review thread answered every nudge with "No conversation found".
   */
  restartStage(itemId: string, owner = false, options: { stage?: string; handoff?: string } = {}): Promise<Item> {
    return this.exclusive(async () => {
      const found = this.requireItem(itemId);
      // --stage: go back to an earlier stage in a fresh thread, with the owner's
      // handoff (one ticket's notes needed its build again, but the build thread
      // was archived and messages to it failed).
      let item = found;
      if (options.stage !== undefined && !owner) {
        const pipeline = this.store.getConfig(found.projectId).pipelines[found.pipeline] ?? [];
        const index = pipeline.indexOf(options.stage);
        if (index === -1) throw new FactoryError(`${found.key}'s pipeline has no stage "${options.stage}". Stages: ${pipeline.join(", ")}.`);
        if (index > found.stageIndex) throw new FactoryError(`${found.key} has not reached ${options.stage}; restart only goes back.`);
        item = { ...found, stageIndex: index, reworked: true };
        // Their notes make the check stale: a fresh one comes from the next review.
        if (item.founderCheck !== null && !item.founderCheck.approved) item = { ...item, founderCheck: { ...item.founderCheck, returned: true } };
      }
      if (CLOSED.has(item.status) || item.status === "queued") throw new FactoryError(`${item.key} is ${item.status}; there is no stage to restart.`);
      const config = this.store.getConfig(item.projectId);
      const stages = config.pipelines[item.pipeline] ?? [];
      // A new owner leaves their inbox alone: replacing one ticket's owner cleared its waiting check.
      if (owner) {
        const behind = stages.filter((id, index) => index < item.stageIndex && config.stages[id]?.owner === true);
        const replaced = this.store.saveItem({
          ...item,
          ownerThreadId: null,
          threads: Object.fromEntries(Object.entries(item.threads).filter(([id]) => !behind.includes(id))),
        });
        const threadId = await this.ensureOwner(replaced);
        if (threadId === null) throw new FactoryError(`${item.key}'s current stage is its owner; restart the stage instead (without --owner).`);
        await this.effects.send(threadId, `You replace ${item.key}'s previous issue owner, whose thread stopped working. Read the ticket, its plan and the factory's state for it, then carry on as its owner.`).catch(() => undefined);
        this.effects.changed();
        return this.store.getItem(item.id) ?? replaced;
      }
      const stageId = stages[item.stageIndex];
      if (stageId === undefined) throw new FactoryError(`${item.key} has no current stage.`);
      this.closeEntriesFor(item.id);
      // Stop what the new thread replaces before it starts: one ticket's restarted build ran
      // graded model calls in the same worktree as the old build's QA run.
      const replaced = new Set([found.threads[stages[found.stageIndex] ?? ""], item.threads[stageId]].filter((id): id is string => id !== undefined));
      for (const threadId of replaced) {
        await this.effects.stopThread?.(threadId).catch((error) => this.effects.log(`${item.key}: could not stop ${threadId}: ${messageOf(error)}`));
      }
      if (found.background !== null) {
        await this.effects.closeBackground?.(found.background.terminalId).catch((error) => this.effects.log(`${item.key}: could not end its background command: ${messageOf(error)}`));
      }
      const { [stageId]: _dead, ...threads } = item.threads;
      const started = await this.runStage(
        { ...item, threads, background: null, status: "running", consult: null, nudged: false, stallOwnerSent: false, waitingNote: null, waitingSince: null, working: false },
        config,
        [
          options.handoff?.trim() ? `**From the issue owner:** ${options.handoff.trim()}` : "",
          options.stage !== undefined
            ? "This ticket came back to this stage for the work above. The earlier thread for it is closed; read what it left on the branch and in the plan, then do the work."
            : "The previous thread for this stage stopped working (its session is gone). Start this stage again from the branch's current state; read what the earlier thread left on the branch and in the plan.",
        ].filter((part) => part !== "").join("\n\n"),
        [...replaced],
      );
      this.effects.log(`${item.key}: ${config.stages[stageId]?.label ?? stageId} restarted in a fresh thread.`);
      this.effects.changed();
      return started;
    });
  }

  /**
   * Move a ticket back to an earlier author stage whose thread is still there,
   * without starting or messaging anything: the issue owner sent the work to
   * that thread after a later stage stopped. one ticket's builder was at work
   * while the factory held the ticket at Ship, so its background jobs and its
   * report were refused. The review after it runs again, fresh.
   */
  returnToStage(itemId: string, stageId: string): Promise<Item> {
    return this.exclusive(async () => {
      const item = this.requireItem(itemId);
      if (item.status !== "running" && !WITH_OWNER.has(item.status)) throw new FactoryError(`${item.key} is ${item.status}; only a ticket that is running or with its owner can be returned.`);
      const config = this.store.getConfig(item.projectId);
      const stages = config.pipelines[item.pipeline] ?? [];
      const index = stages.indexOf(stageId);
      if (index === -1) throw new FactoryError(`${item.key}'s pipeline has no stage "${stageId}". Stages: ${stages.join(", ")}.`);
      if (index >= item.stageIndex) throw new FactoryError(`${item.key} is not past ${stageId}; return only goes back.`);
      if (config.stages[stageId]?.review === true) throw new FactoryError(`${stageId} is a review; use bb solo-factor rereview ${item.key}.`);
      if (item.working) throw new FactoryError(`${item.key}'s current stage is working; wait for it to stop first.`);
      if (item.background !== null) throw new FactoryError(`${item.key}'s current stage has a background command running; wait for it first.`);
      const threadId = item.threads[stageId];
      const thread = threadId === undefined ? null : await this.effects.threadInfo(threadId);
      if (thread === null || thread.archivedAt !== null || thread.deletedAt !== null) {
        throw new FactoryError(`${item.key} has no open ${stageId} thread; use bb solo-factor restart ${item.key} --stage ${stageId}.`);
      }
      this.closeEntriesFor(item.id);
      const returned = this.store.saveItem({
        ...item,
        status: "running",
        stageIndex: index,
        consult: null,
        nudged: false, stallOwnerSent: false, waitingNote: null, waitingSince: null, pr: null, resumePending: false,
        working: thread.status === "active",
        reworked: true,
      });
      this.effects.log(`${item.key} returned to ${config.stages[stageId]?.label ?? stageId} in its existing thread.`);
      this.effects.changed();
      return returned;
    });
  }

  rereview(itemId: string, brief = ""): Promise<Item> {
    return this.exclusive(async () => {
      const item = this.requireItem(itemId);
      if (CLOSED.has(item.status) || item.status === "queued") throw new FactoryError(`${item.key} is ${item.status}; there is nothing to review again.`);
      const config = this.store.getConfig(item.projectId);
      const stages = config.pipelines[item.pipeline] ?? [];
      // A ticket at a review stage reruns that review, not the one before it: on
      // one ticket rereview at code review went back to plan review.
      const reviews = stages.map((id, index) => ({ id, index })).filter(({ id, index }) => index <= item.stageIndex && config.stages[id]?.review === true);
      const last = reviews.at(-1);
      if (last === undefined) throw new FactoryError(`${item.key} has no review stage before its current stage.`);
      this.closeEntriesFor(item.id);
      const started = await this.startOrDefer(
        { ...item, status: "running", consult: null, nudged: false, stallOwnerSent: false, waitingNote: null, waitingSince: null, stageIndex: last.index, passedReviews: item.passedReviews.filter((id) => id !== last.id), reworked: false },
        config,
        // A brief narrows it: after a conflicted main sync, ship asks for an
        // audit of the merge only.
        brief.trim() !== "" ? brief.trim() : "This ticket changed after its last review. Review the complete branch again from scratch; the earlier review is history.",
      );
      this.effects.log(`${item.key} sent back to ${config.stages[last.id]?.label ?? last.id}.`);
      this.effects.changed();
      return started;
    });
  }

  private async forward(item: Item, rereview: boolean, ownerSays = ""): Promise<Item> {
    const config = this.store.getConfig(item.projectId);
    const stages = config.pipelines[item.pipeline] ?? [];
    let index = item.stageIndex + 1;
    let passed = item.passedReviews;
    while (index < stages.length) {
      const id = stages[index]!;
      if (!passed.includes(id)) break;
      if (rereview) {
        passed = passed.filter((review) => review !== id);
        break;
      }
      index += 1;
    }
    // A check they have not approved holds the ticket at the founder gate, even
    // when it arrived from the gate stage itself or later: once a ship
    // stage sent its check while reporting complete, and the ticket went to
    // Done unmerged. Approving reruns the gate stage.
    const gate = stages.findIndex((id) => config.stages[id]?.founderGate === true);
    if (gate !== -1 && index > gate && item.founderCheck !== null && !item.founderCheck.approved) index = gate;
    if (index >= stages.length) {
      const done = this.store.saveItem({ ...item, status: "done", stageIndex: stages.length, pr: prFromReport(item.lastSummary) });
      this.effects.log(`${item.key} finished its pipeline.`);
      void this.effects
        .ticketsShipped?.(item.projectId, [item.key, ...item.riders.map((rider) => rider.key)], done.lastSummary)
        .catch((error: unknown) => this.effects.log(`closing ${item.key}'s ticket failed: ${error instanceof Error ? error.message : String(error)}`));
      // Its threads stay until the founder archives the workspace themselves; it
      // shows under Done until then (see onGone).
      await this.scheduleLocked(item.projectId);
      return done;
    }
    const next = config.stages[stages[index]!];
    if (next?.founderGate === true && item.founderCheck !== null && !item.founderCheck.approved) {
      // Their last notes on this ticket's check, quoted back above what changed.
      const lastNotes = this.store.listInbox().filter((entry) => entry.itemId === item.id && entry.kind === "check" && entry.status === "answered" && (entry.answer ?? "").trim() !== "").at(-1)?.answer?.trim() ?? null;
      // Everything before this stage is finished; it waits for the founder to
      // try the branch. Approving runs `forward` again from the same place.
      // Resume from just before the gate, so approving runs the gate stage.
      // Nothing works on a ticket held for the founder (the flag stuck on one ticket).
      const held = this.store.saveItem({ ...item, status: "needs-founder", passedReviews: passed, stageIndex: index - 1, working: false });
      this.openEntry({
        item: held,
        // Their notes on it go to the ticket's owner, so the entry lives there.
        threadId: this.ownerThread(item) ?? item.threads[stages[item.stageIndex] ?? ""] ?? "",
        kind: "check",
        from: `Founder QA · ${item.key}`,
        question: lastNotes === null ? "Built and reviewed. Try it before it ships." : "Your notes are addressed. Try it again.",
        context: [lastNotes === null ? "" : `**You said:** ${lastNotes}`, ownerSays === "" ? "" : `**From the issue owner:** ${ownerSays}`, item.founderCheck.text].filter((part) => part !== "").join("\n\n"),
      });
      // The lane's next free ticket starts now, not at the next unrelated event:
      // a ticket at their check holds no slot.
      await this.scheduleLocked(item.projectId);
      return held;
    }
    // Its plan is reviewed, but a ticket it is blocked by is still open: it
    // waits, queued at its build, and the lane starts other work meanwhile.
    // Only a build not yet begun waits; one returned for rework carries on.
    if (index === buildStageIndex(config, item.pipeline) && item.threads[stages[index]!] === undefined) {
      const blockers = this.openBlockers(item.projectId, item.key);
      // The schedule's own waits, which did not hold the plan review, hold the build.
      const atBuild = { ...item, stageIndex: index };
      const scheduled = this.stillWaiting(atBuild, this.store.listItems(item.projectId)) ? item.waitingOn.filter((wait) => this.stillWaiting({ ...atBuild, waitingOn: [wait] }, this.store.listItems(item.projectId))) : [];
      for (const wait of scheduled) if (!blockers.some((blocker) => blocker.toUpperCase() === wait.toUpperCase())) blockers.push(wait);
      if (blockers.length > 0) {
        const waits = [...item.waitingOn, ...blockers.filter((blocker) => !item.waitingOn.some((wait) => wait.toUpperCase() === blocker.toUpperCase()))];
        const held = this.store.saveItem({ ...item, status: "queued", stageIndex: index, passedReviews: passed, working: false, resumePending: false, waitingOn: waits });
        this.effects.log(`${item.key}: plan reviewed; its build waits on ${blockers.join(", ")}.`);
        const owner = this.ownerThread(item);
        if (owner !== null) {
          await this.effects
            .send(owner, `${item.key}'s build waits until ${blockers.join(", ")} ${blockers.length === 1 ? "is" : "are"} done. It starts on its own then. Nothing to do now; end your turn.`)
            .catch(() => undefined);
        }
        await this.scheduleLocked(item.projectId);
        return held;
      }
    }
    return this.startOrDefer({ ...item, stageIndex: index, passedReviews: passed }, config);
  }

  stageDone(threadId: string, input: StageDoneInput): Promise<string> {
    return this.exclusive(async () => {
      // The owner, holding the founder's notes on a check, found nothing to
      // change: the check goes back to them as it was, with the owner's reason.
      const owned = this.ownedBy(threadId);
      if (owned !== null && this.currentStage(threadId) === null && owned.consult?.check === true && !CLOSED.has(owned.status)) {
        if (input.outcome !== "complete") {
          throw new FactoryError(`Only outcome "complete" applies here: it puts the founder's check back to them unchanged. To send the builder work, use factory_message.`);
        }
        this.closeEntriesFor(owned.id);
        await this.forward({ ...owned, status: "running", consult: null }, false, input.summary.trim());
        this.effects.changed();
        return "The check is back with the founder, with your reason. End your turn.";
      }
      const { item, stageId } = this.requireCurrentStage(threadId);
      const config = this.store.getConfig(item.projectId);
      const stage = config.stages[stageId];
      const summary = input.summary.trim();
      // The ticket's last review writes what changed, so a merged ticket can
      // still be explained to the founder days later. Checked before anything
      // is recorded, so a missing note costs the reviewer one retry.
      const pipeline = config.pipelines[item.pipeline] ?? [];
      const finalReview =
        stage?.review === true && !pipeline.slice(item.stageIndex + 1).some((id) => config.stages[id]?.review === true);
      const written = input.changeNote;
      const derived =
        typeof input.founderCheck === "object"
          ? { before: input.founderCheck.before, after: input.founderCheck.now, why: input.founderCheck.why }
          : undefined;
      const note = written ?? derived;
      // Their notes on a check mean the build changed: the old check no longer
      // describes it, and showing it again would ask them to retest the wrong thing.
      const withdrawn = input.founderCheckWithdrawn?.trim() ?? "";
      if (
        item.founderCheck?.returned === true &&
        !item.founderCheck.approved &&
        input.outcome === "complete" &&
        stage?.review !== true &&
        input.founderCheck === undefined &&
        withdrawn === ""
      ) {
        throw new FactoryError(
          "The founder sent notes on this ticket's check, so the old check no longer describes the build. Pass founder_check with the updated check, or founder_check_withdrawn saying why they no longer need to try it. Nothing was recorded; call factory_stage_done again.",
        );
      }
      // Their notes get an answer, not the same message again (founder:
      // "Here's what you asked for. Here's what I changed. Take a look again.").
      if (
        item.founderCheck?.returned === true &&
        !item.founderCheck.approved &&
        typeof input.founderCheck === "object" &&
        (input.founderCheck.sinceLast?.trim() ?? "") === ""
      ) {
        throw new FactoryError(
          "The founder sent notes on this ticket's check. Add since_last to founder_check: for each of their notes, what you changed (or why not), then anything from the earlier steps they have not told you about yet and should still check. Plain words, a few short lines. Nothing was recorded; call factory_stage_done again.",
        );
      }
      if (finalReview && input.outcome !== "blocked" && note === undefined && item.changeNote === null) {
        throw new FactoryError(
          "You are this ticket's last review, so pass change_note: before (what users saw or the system did before), after (what they see or it does now) and why, in plain words for the founder. Nothing was recorded; call factory_stage_done again with it.",
        );
      }
      if (note !== undefined) {
        item.changeNote = { before: note.before.trim(), after: note.after.trim(), why: note.why.trim(), by: stage?.label ?? stageId, at: Date.now() };
      }
      // An experiment's report goes to the Architect when it is written, not at
      // ship, and the Architect writes the founder what to do next. Graders kept
      // ending on "keep things as they are", and one ticket's report reached the
      // Architect only because it went looking.
      const experiment = this.effects.ticketFacts?.(item.projectId, item.key)?.type === "experiment";
      const report = input.report?.trim() ?? "";
      if (experiment && stageId === "build" && input.outcome === "complete" && report === "") {
        throw new FactoryError(
          "This ticket is an experiment, so pass report: the absolute path of the finished report. It goes to the Architect now, who reads it and writes the founder one recommendation on what comes next. The report states results against its bars and does not address the founder. Nothing was recorded; call factory_stage_done again with it.",
        );
      }
      if (experiment && report !== "" && input.outcome !== "blocked") {
        const architect = this.store.getAgent(item.projectId, "architect").threadId;
        if (architect !== null && architect !== threadId) {
          await this.effects.send(
            architect,
            `Experiment report for ${item.key} (${item.title}), from ${stage?.label ?? stageId}: ${report}\n\nRead the whole report and write the founder one recommendation on what comes next (factory_ask_founder if it needs their choice). A "keep things as they are" verdict is not where it ends: say what to try next, or why to stop and what that rules out. The ticket carries on through review and ship meanwhile.\n\n${summary}`,
            threadId,
          );
        }
      }
      this.closeEntriesFor(item.id);
      // A stage that reports is no longer waiting on anyone.
      item.consult = null;

      const check = (
        typeof input.founderCheck === "object" ? renderFounderCheck(input.founderCheck) : (input.founderCheck ?? "")
      ).trim();
      // A check they already approved stands for the stages after their gate: one ticket's
      // ship stage re-sent its check after merging and the approval came back to
      // their inbox. Rework after their notes returns to a stage before
      // the gate, which may send a fresh check.
      const gateIndex = pipeline.findIndex((id) => config.stages[id]?.founderGate === true);
      // A different check is a new one, though: one ticket's ship stage found the
      // approved test had run another ticket's server code and sent a fresh check
      // for them to retry; the old approval stood and the ticket finished unmerged
      // Only the same check, re-sent, stands.
      // Their approval also survives rework that changes nothing they saw: one ticket
      // came back to them once after ship returned it to build for merge
      // conflicts, with the switch card unchanged. A changed screen comes with a
      // different check, and that one they try again.
      const pastApprovedGate = item.founderCheck?.approved === true && gateIndex !== -1 &&
        (check === "" || check === item.founderCheck.text);
      if (check && !pastApprovedGate) {
        const account = typeof input.founderCheck === "object" ? input.founderCheck.account.trim() : "";
        const screenshots = [...((typeof input.founderCheck === "object" ? input.founderCheck.screenshots : undefined) ?? input.screenshots ?? [])];
        item.founderCheck = { text: check, approved: false, returned: false, account, screenshots };
      }
      else if (withdrawn !== "" && !pastApprovedGate) item.founderCheck = null;

      if (input.outcome === "blocked") {
        const label = stage?.label ?? stageId;
        if (
          await this.toOwner(
            { ...item, lastSummary: summary },
            threadId,
            `The ${label} stage for ${item.key} (${item.title}) reports it is blocked. You own this ticket: unblock it and reply with factory_message (to: "${item.key}:${stageId}"), or take it to the founder with factory_ask_founder if only they can.\n\n${summary}`,
          )
        ) {
          this.effects.changed();
          return "Recorded as blocked and sent to this ticket's issue owner, who will either answer you or take it to the founder. The reply arrives in this thread. End your turn.";
        }
        // No other owner: the Architect gets it, never the founder's inbox. A
        // blocked report is not a question; one ticket's CI outage and another ticket's
        // gates (already asked under one ticket) reached them as noise. The Architect unblocks it or asks them a real question.
        const architect = this.store.getAgent(item.projectId, "architect").threadId;
        if (architect !== null && architect !== threadId) {
          await this.effects.send(
            architect,
            `The ${label} stage for ${item.key} (${item.title}) reports it is blocked, and the ticket has no other owner, so it comes to you rather than the founder's inbox. Unblock it and reply with factory_message (to: "${item.key}:${stageId}"), or, only if they alone can decide, ask them with factory_ask_founder in the question format.\n\n${summary}`,
            threadId,
          );
          this.store.saveItem({ ...item, lastSummary: summary, working: false, waitingNote: "blocked; with the Architect (about 240 min)", waitingSince: Date.now(), nudged: false, stallOwnerSent: false });
          this.effects.changed();
          return "Recorded as blocked and sent to the Architect, who will answer you or ask the founder if only they can decide. The reply arrives in this thread. End your turn.";
        }
        this.store.saveItem({ ...item, status: "needs-founder", lastSummary: summary });
        this.openEntry({
          item,
          threadId,
          kind: "blocked",
          from: `${stage?.label ?? stageId} · ${item.key}`,
          question: `${stage?.label ?? stageId} for ${item.key} is blocked.`,
          context: summary,
        });
        this.effects.changed();
        return "Recorded as blocked. The founder has been asked; their answer will arrive in this thread. End your turn.";
      }

      if (input.outcome === "changes_requested") {
        if (stage?.review !== true) {
          throw new FactoryError(
            `"${stageId}" is not a review stage, so it cannot request changes. Use outcome "complete" or "blocked".`,
          );
        }
        const passedReviews = [...new Set([...item.passedReviews, stageId])];
        const authorStage = config.pipelines[item.pipeline]?.[item.stageIndex - 1];
        const authorThread = authorStage === undefined ? undefined : item.threads[authorStage];
        const findings = `Review findings for ${item.key} from ${stage.label}:\n\n${summary}`;
        if (authorThread !== undefined) {
          this.store.saveItem({
            ...item,
            status: "running",
            nudged: false, stallOwnerSent: false, waitingNote: null, waitingSince: null, background: null, pr: null, resumePending: false,
            stageIndex: item.stageIndex - 1,
            passedReviews,
            lastSummary: summary,
          });
          await this.effects.send(
            authorThread,
            `${findings}\n\nAddress these, then call factory_stage_done again. Pass rereview: true only if your changes raise a new product or scope decision.`,
            threadId,
          );
          this.effects.changed();
          return "Findings sent to the author's thread. Your review is recorded. End your turn.";
        }
        // No author stage in this pipeline: the ticket was queued already
        // authored (for example, planned by the architect).
        this.store.saveItem({ ...item, status: "returned", passedReviews, lastSummary: summary });
        if (item.originThreadId !== null) {
          await this.effects.send(
            item.originThreadId,
            `${findings}\n\nWhen the findings are addressed, run \`bb solo-factor advance ${item.key}\` to send the ticket on.`,
            threadId,
          );
        } else {
          this.openEntry({
            item,
            threadId,
            kind: "blocked",
            from: `${stage.label} · ${item.key}`,
            question: `${stage.label} returned changes for ${item.key}, and no thread owns the fixes.`,
            context: summary,
          });
        }
        this.effects.changed();
        return "Findings returned to the ticket's author. Your review is recorded. End your turn.";
      }

      const passedReviews =
        stage?.review === true
          ? [...new Set([...item.passedReviews, stageId])]
          : item.passedReviews;
      // Rework after review (their notes, or follow-up on a shipped ticket) is
      // new code: it goes through the review again in a fresh thread.
      const next = await this.forward(
        { ...item, lastSummary: summary, passedReviews, reworked: false, background: null },
        input.rereview === true || item.reworked,
      );
      this.effects.changed();
      return next.status === "done"
        ? `${item.key} is done. End your turn.`
        : "Recorded. The next stage has started in its own thread. End your turn.";
    });
  }

  // ------------------------------------------------------------------ inbox

  ask(threadId: string, rawInput: AskInput): Promise<InboxEntry> {
    return this.exclusive(async () => {
      const input = withFileLinks(rawInput);
      const binding = this.store.getBinding(threadId);
      if (binding === null) {
        throw new FactoryError("This thread is not part of the factory.");
      }
      const config = this.store.getConfig(binding.projectId);
      const item = binding.itemId === null ? null : this.store.getItem(binding.itemId);
      // Only a ticket's owner puts it in front of the founder. Every other
      // thread on the ticket asks the owner, who settles it or rewrites it.
      const isOwner = item !== null && this.ownerThread(item) === threadId;
      if (item !== null && !isOwner && binding.stage !== null && !CLOSED.has(item.status)) {
        const body = [
          input.question,
          input.context ? `Context: ${input.context}` : "",
          (input.options ?? []).map((option, index) => `Option ${String.fromCharCode(65 + index)}: ${option}`).join("\n"),
          input.recommendation ? `Its recommendation: ${input.recommendation}` : "",
          (input.steps ?? []).length > 0 ? `Steps it proposes:\n${input.steps!.map((step) => `- ${step}`).join("\n")}` : "",
          input.account ? `Test account: ${input.account}` : "",
        ]
          .filter((part) => part !== "")
          .join("\n\n");
        const label = config.stages[binding.stage]?.label ?? binding.stage;
        const sent = await this.toOwner(
          item,
          threadId,
          `The ${label} stage for ${item.key} (${item.title}) wants something from the founder. You own this ticket: settle it yourself if agents may decide it and reply with factory_message (to: "${item.key}:${binding.stage}"), or put it to the founder in your own words with factory_ask_founder.\n\n${body}`,
          // A thread whose stage has passed is not holding the ticket up.
          { hold: this.currentStage(threadId) !== null },
        );
        if (sent) {
          this.effects.changed();
          return this.withOwnerPlaceholder(item, threadId);
        }
      }
      const from =
        item !== null
          ? `${isOwner && config.stages[binding.stage ?? ""]?.review !== false ? "Issue owner" : (config.stages[binding.stage ?? ""]?.label ?? binding.stage)} · ${item.key}`
          : (config.agents[binding.agentId ?? ""]?.label ?? "Factory agent");
      // A ticket that was waiting on its owner keeps `consult`, so the answer
      // goes back to waiting on the owner and not to "running" with nobody on it.
      if (item !== null && (item.status === "running" || item.status === "stalled" || WITH_OWNER.has(item.status))) {
        this.store.saveItem({ ...item, status: "needs-founder" });
      }
      // A real question replaces any "it went quiet" notice for the same thread.
      for (const stale of this.store.listInbox({ status: "open", threadId })) {
        if (stale.kind !== "stalled") continue;
        this.store.saveInbox({ ...stale, status: "dismissed", resolvedAt: Date.now() });
      }
      const entry = this.openEntry({
        item,
        threadId,
        projectId: binding.projectId,
        ...askShape(input),
        from,
        question: input.question,
      });
      this.effects.changed();
      return entry;
    });
  }

  /** Put something the founder should know, with no decision in it, in their inbox's FYI section. */
  tellFounder(threadId: string, input: FyiInput): Promise<InboxEntry> {
    return this.exclusive(async () => {
      const binding = this.store.getBinding(threadId);
      const agent = binding?.agentId ? this.store.getConfig(binding.projectId).agents[binding.agentId] : undefined;
      if (binding === null || agent === undefined || !FYI_ROLES.has(agent.role)) {
        throw new FactoryError("Only the Architect and the Mechanic post FYIs. Send what the founder should know to the Architect with factory_message.");
      }
      if (input.title.trim() === "") throw new FactoryError("Give the FYI a one-sentence title.");
      const entry = this.openEntry({
        item: null,
        threadId,
        projectId: binding.projectId,
        kind: "fyi",
        from: agent.label,
        question: input.title,
        context: input.body ?? "",
      });
      this.effects.changed();
      return entry;
    });
  }

  // ------------------------------------------------------------ issue owner

  /** The thread that owns a ticket: the one that ran its owner stage, or one started for it. */
  private ownerThread(item: Item): string | null {
    if (item.ownerThreadId !== null) return item.ownerThreadId;
    const config = this.store.getConfig(item.projectId);
    for (const stageId of config.pipelines[item.pipeline] ?? []) {
      const threadId = item.threads[stageId];
      if (config.stages[stageId]?.owner === true && threadId !== undefined) return threadId;
    }
    return null;
  }

  /** The ticket this thread owns, if any. */
  private ownedBy(threadId: string): Item | null {
    const binding = this.store.getBinding(threadId);
    if (binding === null || binding.itemId === null) return null;
    const item = this.store.getItem(binding.itemId);
    return item !== null && this.ownerThread(item) === threadId ? item : null;
  }

  /**
   * The ticket's owner, started now if its plan was reviewed somewhere else
   * and it has none yet. Null while its owner stage is still to come (until
   * then a stage speaks for itself) or when the project has no owner role.
   * Records a new owner on the item passed in.
   */
  private async ensureOwner(item: Item): Promise<string | null> {
    const existing = this.ownerThread(item);
    if (existing !== null) return existing;
    const config = this.store.getConfig(item.projectId);
    const ahead = (config.pipelines[item.pipeline] ?? []).slice(item.stageIndex);
    if (ahead.some((stageId) => config.stages[stageId]?.owner === true)) return null;
    const ownerStage = Object.values(config.stages).find((stage) => stage.owner && stage.review);
    const configured = ownerStage === undefined ? undefined : maybeActive(config.roles[ownerStage.role]);
    if (configured === undefined) return null;
    try {
      const workspace = await this.workspaceOf(item);
      const { threadId } = await this.effects.spawn({
        projectId: item.projectId,
        target: workspace === null ? { type: "new-worktree" } : { type: "reuse", environmentId: workspace },
        title: OWNER_TITLE,
        prompt: [
          `You are the issue owner for ${item.key}: ${item.title}. Its plan was reviewed before it reached the factory, so there is no review for you to do. Read the plan and where the work stands, so you can answer for this ticket. What needs you arrives as the next message.`,
          ridersText(item),
          ownerProtocol(item),
        ]
          .filter((part) => part !== "")
          .join("\n\n"),
        role: this.available(item.projectId, configured),
        binding: { kind: "owner", itemId: item.id },
        pinned: false,
      });
      this.store.bindThread({ threadId, itemId: item.id, stage: null, agentId: null, projectId: item.projectId });
      item.ownerThreadId = threadId;
      item.ownerBriefed = true;
      if (workspace === null) this.effects.nameWorkspaceOf(threadId, item.key);
      this.store.saveItem(item);
      return threadId;
    } catch (error) {
      this.effects.log(`issue owner for ${item.key} could not start: ${messageOf(error)}`);
      return null;
    }
  }

  /**
   * Hand the ticket's owner something to deal with. By default the ticket
   * waits on the owner until it replies to the stage, sends the builder work,
   * or asks the founder. Returns false when there is no owner to hand it to.
   */
  private async toOwner(
    item: Item,
    fromThreadId: string | null,
    text: string,
    options: { hold?: boolean; check?: boolean; attachments?: readonly Attachment[] } = {},
  ): Promise<boolean> {
    const owner = await this.ensureOwner(item);
    if (owner === null || owner === fromThreadId) return false;
    await this.effects.send(owner, withNote(item, text), fromThreadId ?? undefined, options.attachments);
    if (options.hold === false) return true;
    this.holdForOwner(item, owner, { check: options.check === true });
    return true;
  }

  /** The ticket waits on its owner until it replies to the stage, sends the builder work, or asks the founder. */
  private holdForOwner(item: Item, owner: string, options: { check: boolean }): void {
    this.closeEntriesFor(item.id);
    const current = this.store.getItem(item.id)!;
    this.store.saveItem({ ...current, status: "with-owner", consult: { threadId: owner, nudged: false, check: options.check }, founderCheck: options.check ? returnedCheck(current) : current.founderCheck });
  }

  /** The owner's own short record of the ticket, kept by the factory so a long thread cannot lose it. */
  /**
   * Put the before/after images on a check that is already waiting for the
   * founder, without reporting the stage again. Any of the ticket's threads.
   */
  setCheckImages(threadId: string | null, screenshots: readonly Attachment[], key?: { projectId: string; key: string }): Promise<string> {
    return this.exclusive(async () => {
      const binding = threadId === null ? null : this.store.getBinding(threadId);
      const item =
        key !== undefined
          ? this.store.findItemByKey(key.projectId, key.key)
          : threadId === null
            ? null
            : (this.ownedBy(threadId) ?? (binding?.itemId ? this.store.getItem(binding.itemId) : null));
      if (item === null) throw new FactoryError(key !== undefined ? `No ticket "${key.key}" in this project's factory.` : "Only a ticket's own threads can add images to its check; others name it with --key.");
      if (item.founderCheck === null || item.founderCheck.approved) throw new FactoryError(`${item.key} has no check waiting for the founder.`);
      this.store.saveItem({ ...item, founderCheck: { ...item.founderCheck, screenshots: [...screenshots] } });
      this.effects.changed();
      return `Added ${screenshots.length} image(s) to ${item.key}'s check; the founder sees them in their inbox now.`;
    });
  }

  setNote(threadId: string, note: string): Promise<string> {
    return this.exclusive(async () => {
      const item = this.ownedBy(threadId);
      if (item === null) throw new FactoryError("Only a ticket's issue owner keeps its note.");
      this.store.saveItem({ ...item, ownerNote: note.trim() });
      this.effects.changed();
      return "Saved. It comes back to you with everything the factory hands you about this ticket.";
    });
  }

  /**
   * A declared wait that has run long past its stated length, with nothing
   * working, is a stall the idle path never sees: one ticket's reviewer waited on
   * a 45-minute QA job that ended overnight, the thread never woke, and Lane 2
   * idled for 8 hours. The stage is told to check on what it was
   * waiting for, and the Architect hears of it.
   *
   * A wait that names another ticket ends when that ticket closes, whatever
   * length it stated: one ticket's ship kept waiting after another ticket had
   * merged.
   */
  checkStaleWaits(projectId: string, now = Date.now()): Promise<string[]> {
    return this.exclusive(async () => {
      const report: string[] = [];
      for (const item of this.store.listItems(projectId)) {
        if (item.status !== "running" || item.working || item.waitingNote === null || item.waitingSince === null) continue;
        // A command the factory is running for the stage is watched, not stale.
        if (item.background !== null) continue;
        const waited = now - item.waitingSince;
        // Keys left from an earlier wait are not in this note, and wake nothing.
        const named: string[] = item.waitingTickets.length === 0 ? [] : (item.waitingNote.toUpperCase().match(/\b[A-Z][A-Z0-9]*-\d+\b/g) ?? []);
        const tickets = item.waitingTickets.filter((key) => named.includes(key));
        const states = tickets.length === 0 ? {} : (this.effects.ticketStates?.(projectId, tickets) ?? {});
        const closed = tickets.filter((key) => this.ticketClosed(this.store.findItemByKey(projectId, key), states[key]));
        if (closed.length === 0 && waited < staleWaitMs(item.waitingNote)) continue;
        const stageId = currentStageId(this.store, item);
        const threadId = stageId === undefined ? undefined : item.threads[stageId];
        if (threadId === undefined || this.currentStage(threadId)?.item.id !== item.id ||
          this.store.getQuotaWait(threadId) !== undefined) continue;
        const minutes = Math.round(waited / 60_000);
        this.store.saveItem({ ...item, waitingNote: null, waitingSince: null });
        if (closed.length > 0) {
          const names = closed.join(", ");
          await this.effects.send(
            threadId,
            `${names} closed (merged or cancelled). You were waiting on: ${item.waitingNote}. If that was what you waited for, carry on with the stage now. If you are still waiting for something else, call factory_wait again and name only that.`,
          ).catch(() => undefined);
          report.push(`${item.key}: woken because ${names} closed`);
          continue;
        }
        await this.effects.send(
          threadId,
          `You said ${minutes} minutes ago that you were waiting on: ${item.waitingNote}. That is well past the wait you expected. Check on it now: if it finished, carry on with the stage; if it failed, deal with it; if you are genuinely still waiting, call factory_wait again with the new expected time.`,
        ).catch(() => undefined);
        const keeper = this.queueKeeper(projectId);
        if (keeper !== null && keeper !== threadId) {
          await this.effects.send(keeper, `${item.key}'s ${stageId} stage had been waiting ${minutes} minutes on "${item.waitingNote}" with nothing running, so the factory nudged it to check and carry on. Current stage thread: @thread:${threadId}.`).catch(() => undefined);
        }
        report.push(`${item.key}: nudged after waiting ${minutes} min on "${item.waitingNote}"`);
      }
      if (report.length > 0) this.effects.changed();
      return report;
    });
  }

  /**
   * A stage says it is waiting on another agent (a re-review, a builder's
   * head, the owner's answer). Until its thread wakes, quiet is not a stall:
   * no nudge, no owner alert, no founder entry. The card shows the reason.
   */
  /**
   * Run a long command (a live QA run, a deploy, a CI wait) for the stage in a
   * bb terminal, which survives the end of the stage's turn, and wake the stage
   * when it exits. A job a stage started itself died with its turn three times
   * on 28 Nov 2026, and the stages sat idle for one to two hours.
   */
  background(threadId: string, command: string, expectedMinutes: number | null): Promise<string> {
    return this.exclusive(async () => {
      const current = this.currentStage(threadId);
      if (current === null) throw new FactoryError("Only a ticket's current stage can run a background command.");
      if (this.effects.startBackground === undefined) throw new FactoryError("Background commands are not available here.");
      if (current.item.background !== null) throw new FactoryError(`A background command is already running for ${current.item.key}: ${current.item.background.command}. Wait for it to finish.`);
      const trimmed = command.trim();
      if (trimmed === "") throw new FactoryError("Give the command to run.");
      const queueEvents = (await this.effects.queueEventsFile?.().catch(() => null)) ?? null;
      // A bb terminal does not inherit the stage's environment; the command's scripts
      // read BB_THREAD_ID to know which stage they serve (a project's turn script may put a
      // ship stage first; without it a ship queued as ordinary).
      const env: Record<string, string> = { BB_THREAD_ID: threadId };
      if (queueEvents !== null) env.FACTORY_QUEUE_EVENTS = queueEvents;
      const terminalId = await this.effects.startBackground(threadId, trimmed, `Background: ${trimmed.slice(0, 40)}`, env);
      const expected = expectedMinutes !== null && Number.isFinite(expectedMinutes) && expectedMinutes > 0 ? Math.round(expectedMinutes) : null;
      this.store.saveItem({
        ...current.item,
        background: { terminalId, command: trimmed, startedAt: Date.now(), expectedMinutes: expected, overdueSent: false, queueEvents },
        waitingNote: `background command: ${trimmed.slice(0, 200)}${expected === null ? "" : ` (about ${expected} min)`}`,
        waitingSince: Date.now(),
        nudged: false,
        stallOwnerSent: false,
      });
      this.quiet.delete(threadId);
      // This stage no longer counts toward the running cap; another may start.
      await this.scheduleLocked(current.item.projectId);
      this.effects.changed();
      return `Running in a factory terminal (${terminalId}), which keeps going after your turn ends. End your turn now; when the command exits, this thread gets a message with its exit code and last output lines.`;
    });
  }

  /** Wake each stage whose background command has exited. */
  checkBackground(projectId: string): Promise<string[]> {
    return this.exclusive(async () => {
      const report: string[] = [];
      if (this.effects.backgroundStatus === undefined) return report;
      for (const item of this.store.listItems(projectId)) {
        if (item.background === null || CLOSED.has(item.status)) continue;
        const state = await this.effects.backgroundStatus(item.background.terminalId).catch(() => undefined);
        if (state?.running === true && !item.background.overdueSent) {
          const job = item.background;
          const now = Date.now();
          const events = job.queueEvents === null || this.effects.readText === undefined ? null : await this.effects.readText(job.queueEvents).catch(() => null);
          const queue = queueTime(events ?? "", now);
          // Only time after admission counts toward overdue; queue time has its own, longer limit.
          const workingMs = now - job.startedAt - queue.totalMs;
          const overdue = workingMs > backgroundOverdueMs(job.expectedMinutes);
          const queuedTooLong = queue.currentMs > BACKGROUND_QUEUE_LIMIT_MS;
          if (overdue || queuedTooLong) {
            const stageId = currentStageId(this.store, item);
            const threadId = stageId === undefined ? undefined : item.threads[stageId];
            const minutes = Math.round((queuedTooLong ? queue.currentMs : workingMs) / 60_000);
            const what = queuedTooLong
              ? `has waited ${minutes} minutes to start${queue.reason === null ? "" : ` (${queue.reason})`}`
              : `has run ${minutes} minutes${events === null || events === "" ? "" : " since it was let through"}${queue.totalMs > 60_000 ? `, after ${Math.round(queue.totalMs / 60_000)} minutes queued` : ""}${job.expectedMinutes === null ? "" : `, against about ${job.expectedMinutes} expected`}`;
            this.store.saveItem({ ...item, background: { ...job, overdueSent: true } });
            if (threadId !== undefined) {
              await this.effects.send(
                threadId,
                `Your background command ${what}: ${job.command.slice(0, 300)}\n\n${queuedTooLong ? "Check what it is waiting for (its last output names it). If the turn or gate is held by something dead or hung, tell the Mechanic with factory_message (to: mechanic); otherwise carry on waiting." : "Check whether it is still making progress (its log, its output files). If it died or hung, stop it and start it again with factory_background; if it is still working, carry on waiting."}${state.tail ? `\n\nLast output:\n\`\`\`\n${state.tail}\n\`\`\`` : ""}`,
              ).catch(() => undefined);
            }
            const keeper = this.queueKeeper(projectId);
            if (keeper !== null && keeper !== threadId) {
              await this.effects.send(keeper, `${item.key}'s background command ${what}; the factory woke the stage to check it.`).catch(() => undefined);
            }
            report.push(`${item.key}: background command ${queuedTooLong ? `queued ${minutes} min` : `overdue (${minutes} min)`}; stage woken`);
            continue;
          }
        }
        if (state === undefined || state?.running === true) continue;
        const stageId = currentStageId(this.store, item);
        const threadId = stageId === undefined ? undefined : item.threads[stageId];
        const job = item.background;
        this.store.saveItem({ ...item, background: null, waitingNote: null, waitingSince: null });
        if (threadId !== undefined) {
          const outcome = state === null ? "its terminal is gone (closed or lost), so the result is unknown" : `exit code ${state.exitCode ?? "unknown"}`;
          await this.effects.send(
            threadId,
            `Your background command finished: ${job.command}\n\nResult: ${outcome}.${state?.tail ? `\n\nLast output:\n\`\`\`\n${state.tail}\n\`\`\`` : ""}\n\nCarry on with the stage.`,
          ).catch(() => undefined);
        }
        report.push(`${item.key}: background command finished (${state === null ? "terminal gone" : `exit ${state.exitCode}`})`);
      }
      if (report.length > 0) this.effects.changed();
      return report;
    });
  }

  /** Other tickets a wait names. Only one still open can end the wait; a closed one is background. */
  private ticketsIn(item: Item, note: string): { open: string[]; closed: string[] } {
    const own = item.key.toUpperCase();
    const named = [...new Set((note.match(/\b[A-Z][A-Z0-9]*-\d+\b/gi) ?? []).map((key) => key.toUpperCase()))].filter((key) => key !== own);
    if (named.length === 0) return { open: [], closed: [] };
    const states = this.effects.ticketStates?.(item.projectId, named) ?? {};
    const held = new Map(named.map((key) => [key, this.store.findItemByKey(item.projectId, key)]));
    // A key neither the factory nor the tracker knows ("UTF-8") is not a ticket.
    const known = named.filter((key) => held.get(key) !== null || states[key] !== undefined);
    const closed = known.filter((key) => this.ticketClosed(held.get(key) ?? null, states[key]));
    return { open: known.filter((key) => !closed.includes(key)), closed };
  }

  private ticketClosed(item: Item | null, state: string | undefined): boolean {
    return (item !== null && CLOSED.has(item.status)) || state === "done" || state === "cancelled";
  }

  wait(threadId: string, reason: string, expectedMinutes: number | null = null): Promise<string> {
    return this.exclusive(async () => {
      const current = this.currentStage(threadId);
      if (current === null) throw new FactoryError("Only a ticket's current stage can wait.");
      const stated = reason.trim().slice(0, 280);
      const note = expectedMinutes !== null && expectedMinutes > 0 ? `${stated} (about ${Math.round(expectedMinutes)} min)` : stated;
      if (note === "") throw new FactoryError("Say what you are waiting for.");
      this.store.saveItem({ ...current.item, waitingNote: note, waitingSince: Date.now(), waitingTickets: this.ticketsIn(current.item, note).open, nudged: false, stallOwnerSent: false });
      this.quiet.delete(threadId);
      this.effects.changed();
      const { open, closed } = this.ticketsIn(current.item, note);
      const already = closed.length === 0 ? "" : ` ${closed.join(", ")} already closed (merged or cancelled), so do not wait for that: carry on if nothing else is holding you.`;
      const wakes = open.length === 0 ? "a message to this thread wakes you" : `a message to this thread, or ${open.join(" or ")} closing, wakes you`;
      return `Waiting on: ${note}.${already} End your turn; ${wakes}. When the stage is finished, call factory_stage_done.`;
    });
  }

  /**
   * Follow-up work on a ticket that shipped, under a new ticket. The owner
   * keeps its thread and the workspace: both move to the new ticket, which
   * starts at the builder with the owner's handoff. The shipped ticket leaves
   * the board, so nothing shows as done and in progress at once.
   */
  followUp(threadId: string, input: { key: string; title: string; handoff: string }): Promise<Item> {
    return this.exclusive(async () => {
      const shipped = this.ownedBy(threadId);
      if (shipped === null) throw new FactoryError("Only a ticket's issue owner can continue it under a new ticket.");
      if (shipped.status !== "done") {
        throw new FactoryError(`${shipped.key} has not shipped (it is ${shipped.status}). Send its builder the work with factory_message instead.`);
      }
      const key = input.key.trim();
      const existing = this.store.findItemByKey(shipped.projectId, key);
      if ((existing !== null && !CLOSED.has(existing.status)) || this.hostOf(shipped.projectId, key) !== null) {
        throw new FactoryError(`${key} is already in the factory.`);
      }
      // The plan is the owner's handoff, so the new ticket starts after the
      // owner's own stage: the pipeline that is the shipped one without it.
      const config = this.store.getConfig(shipped.projectId);
      const stages = config.pipelines[shipped.pipeline] ?? [];
      const rest = stages.slice(stages.findIndex((stageId) => config.stages[stageId]?.owner === true) + 1);
      const pipeline = Object.keys(config.pipelines).find((name) => config.pipelines[name]!.join("|") === rest.join("|"));
      if (pipeline === undefined || rest.length === 0) {
        throw new FactoryError(`No pipeline continues ${shipped.key} from its builder. Queue ${key} with factory_enqueue instead.`);
      }
      const workspace = await this.workspaceOf(shipped);
      const created = this.newItem(shipped.projectId, { key, title: input.title.trim(), brief: input.handoff.trim() }, shipped.lane, pipeline, {
        tier: shipped.tier,
        builder: shipped.builder,
        waitingOn: [],
        originThreadId: threadId,
      });
      this.closeEntriesFor(shipped.id, { all: true });
      this.store.saveItem({ ...shipped, status: "archived" });
      this.store.bindThread({ threadId, itemId: created.id, stage: null, agentId: null, projectId: shipped.projectId });
      if (workspace !== null) this.effects.renameWorkspace(workspace, key);
      const started = await this.runStage(
        { ...created, position: shipped.position, environmentId: workspace, ownerThreadId: threadId, ownerNote: shipped.ownerNote, ownerBriefed: shipped.ownerBriefed },
        config,
      );
      this.effects.changed();
      return started;
    });
  }

  /** What `ask` returns while a question is with the ticket's owner. */
  private withOwnerPlaceholder(item: Item, threadId: string): InboxEntry {
    return {
      id: "",
      projectId: item.projectId,
      threadId,
      itemId: item.id,
      from: "",
      kind: "question",
      question: "",
      context: "",
      options: [],
      recommendation: "",
      status: "dismissed",
      answer: "",
      createdAt: Date.now(),
      resolvedAt: Date.now(),
    };
  }

  // ------------------------------------------------------------- small bugs

  /** The ticket a small bug is riding with, if it is in the factory that way. */
  private hostOf(projectId: string, key: string): Item | null {
    const wanted = key.toUpperCase();
    return (
      this.store
        .listItems(projectId)
        .find((item) => !CLOSED.has(item.status) && item.riders.some((rider) => rider.key.toUpperCase() === wanted)) ?? null
    );
  }

  /**
   * Attach a small bug to the next planned ticket whose build has not started,
   * in the given lane or in any. It is then built, reviewed and shipped with
   * that ticket, in its workspace. Null when no such ticket is coming up.
   */
  private async rideAlong(projectId: string, bug: Item["riders"][number], lane: string | undefined): Promise<Item | null> {
    const config = this.store.getConfig(projectId);
    const beforeBuild = (item: Item) => {
      // A ticket waiting on another would hold its rider for as long, even
      // while its plan review runs (waits hold only the build since 5 Dec 2026).
      if (item.waitingOn.length > 0) return false;
      if (item.status === "queued") return true;
      const review = (config.pipelines[item.pipeline] ?? []).findIndex((stageId) => config.stages[stageId]?.owner === true && config.stages[stageId]?.review === true);
      return review !== -1 && item.stageIndex <= review;
    };
    const hosts = this.store
      .listItems(projectId)
      .filter((item) => !CLOSED.has(item.status) && !item.parked && item.pipeline !== SMALL_BUG_PIPELINE && (lane === undefined || item.lane === lane) && beforeBuild(item));
    // One already with its owner beats one still waiting, then the front of a lane.
    hosts.sort((a, b) => Number(a.status === "queued") - Number(b.status === "queued") || a.position - b.position);
    const host = hosts[0];
    if (host === undefined) return null;
    const saved = this.store.saveItem({ ...host, riders: [...host.riders, bug] });
    const owner = this.ownerThread(saved);
    if (owner !== null) {
      await this.effects.send(
        owner,
        `A small bug now rides with ${saved.key}: ${bug.key}: ${bug.title}${bug.brief === "" ? "" : ` — ${bug.brief}`}\n\nIt is built, reviewed and shipped with this ticket, in this workspace, with no plan or branch of its own. The builder is told when Execution starts.`,
      );
    }
    return saved;
  }

  /** A ticket left the factory before it was built: its small bugs find another ride, or run alone. */
  private async rehome(item: Item): Promise<void> {
    for (const bug of item.riders) {
      if ((await this.rideAlong(item.projectId, bug, item.lane)) !== null) continue;
      this.newItem(item.projectId, bug, item.lane, SMALL_BUG_PIPELINE, { originThreadId: item.originThreadId });
    }
  }

  private newItem(
    projectId: string,
    ticket: Item["riders"][number],
    lane: string,
    pipeline: string,
    extra: { tier?: number | null; builder?: "ui" | "fullstack" | null; waitingOn?: string[]; parked?: boolean; originThreadId?: string | null } = {},
  ): Item {
    const position =
      this.store
        .listItems(projectId)
        .filter((item) => item.lane === lane)
        .reduce((max, item) => Math.max(max, item.position), 0) + 1;
    const now = Date.now();
    return this.store.saveItem({
      id: newId("itm"),
      projectId,
      ...ticket,
      lane,
      position,
      pipeline,
      tier: extra.tier ?? null,
      builder: extra.builder ?? null,
      waitingOn: extra.waitingOn ?? [],
      parked: extra.parked === true,
      working: false,
      stageIndex: 0,
      status: "queued",
      environmentId: null,
      threads: {},
      passedReviews: [],
      lastSummary: "",
      founderCheck: null,
      changeNote: null,
      reworked: false,
      consult: null,
      ownerThreadId: null,
      ownerBriefed: false,
      ownerNote: "",
      riders: [],
      originThreadId: extra.originThreadId ?? null,
      nudged: false, stallOwnerSent: false, waitingNote: null, waitingSince: null, waitingTickets: [], background: null, pr: null, resumePending: false, pausedThread: null, pausedMessages: [], pausedCommand: null, founderAt: null, held: false, heldAt: null, holdUntilRelease: false,
      createdAt: now,
      updatedAt: now,
    });
  }

  /** bb assigns a worktree after the first thread is created, so it is read back from the ticket's threads. */
  private async workspaceOf(item: Item): Promise<string | null> {
    let workspace = item.environmentId;
    for (const earlier of Object.values(item.threads).reverse()) {
      if (workspace !== null) break;
      workspace = await this.effects.environmentOf(earlier).catch(() => null);
    }
    return workspace;
  }

  /** The founder tried the branch and it is good: let the gated stage start. */
  /**
   * Put a ticket back at the founder gate when it left with a check they never
   * approved (an archived or Done ticket from before the gate held). Its
   * check reopens in their inbox; approving runs the gate stage.
   */
  reopenCheck(projectId: string, key: string, approved = false, voidApproval = false): Promise<Item> {
    return this.exclusive(async () => {
      const item = this.store.findItemByKey(projectId, key);
      if (item === null) throw new FactoryError(`No ticket "${key}" in this project's factory.`);
      if (item.founderCheck === null) throw new FactoryError(`${key} has no check to reopen.`);
      // --void: an approval that no longer counts (their test ran another ticket's
      // code) goes back to them; there was no way to say so.
      if (item.founderCheck.approved && !voidApproval) throw new FactoryError(`${key}'s check is approved. To send it back to them, pass --void.`);
      const config = this.store.getConfig(projectId);
      const stages = config.pipelines[item.pipeline] ?? [];
      const gate = stages.findIndex((id) => config.stages[id]?.founderGate === true);
      if (gate === -1) throw new FactoryError(`${key}'s pipeline has no founder gate.`);
      this.closeEntriesFor(item.id);
      // --approved: they already approved it elsewhere (a re-asked question), so it goes straight to the gate stage.
      const founderCheck = { ...item.founderCheck, approved: approved && !voidApproval, returned: false };
      // A ticket whose workspace was archived with it continues in the owner's
      // restored workspace, with fresh threads from the gate on.
      let { environmentId, threads } = item;
      if (CLOSED.has(item.status)) {
        const owner = item.ownerThreadId ?? stages.filter((id) => config.stages[id]?.owner === true).map((id) => item.threads[id]).find((id) => id !== undefined);
        const restored = owner === undefined ? null : await this.effects.environmentOf(owner).catch(() => null);
        if (restored !== null && restored !== environmentId) {
          environmentId = restored;
          threads = Object.fromEntries(Object.entries(threads).filter(([id]) => stages.indexOf(id) < gate));
        }
      }
      const held = await this.forward({ ...item, status: "running", stageIndex: gate - 1, founderCheck, environmentId, threads }, false);
      this.effects.changed();
      return held;
    });
  }

  /**
   * `untested`: they confirmed approving a build they have not tried. Without it, a
   * check the project says they never tried comes back as `needsConfirm`, so a
   * stray tap cannot ship it.
   */
  async approveCheck(entryId: string, untested = false): Promise<Item | { needsConfirm: string }> {
    const confirm = await this.verifyBeforeApproving(entryId);
    if (confirm !== null && !untested) return { needsConfirm: confirm };
    return this.exclusive(async () => {
      const entry = this.requireOpenEntry(entryId);
      const item = entry.itemId === null ? null : this.store.getItem(entry.itemId);
      if (entry.kind !== "check" || item === null || item.founderCheck === null) {
        throw new FactoryError("That inbox entry is not a check waiting for approval.");
      }
      this.store.saveInbox({ ...entry, status: "answered", answer: confirm !== null ? "Approved without trying it." : "Approved.", resolvedAt: Date.now() });
      if (confirm !== null) this.effects.log(`${item.key}: the founder approved without trying it (${confirm})`);
      const result = await this.forward(
        { ...item, founderCheck: { ...item.founderCheck, approved: true } },
        false,
      );
      this.checkClosed(entry, "approved");
      this.effects.changed();
      return result;
    });
  }

  /**
   * Before a check counts as approved, make sure they tested the ticket's own
   * server code: lanes keep moving past founder checks, so another branch may
   * have deployed over the ticket's server code on dev. Runs
   * outside the lock; the command can take seconds.
   */
  /** Throws when they tested the wrong code; returns a question when they seem not to have tried it. */
  private async verifyBeforeApproving(entryId: string): Promise<string | null> {
    const entry = this.store.getInbox(entryId);
    if (entry === null || entry.status !== "open" || entry.kind !== "check" || entry.itemId === null) return null;
    const item = this.store.getItem(entry.itemId);
    if (item === null || item.founderCheck === null || item.founderCheck.approved) return null;
    const command = this.store.getConfig(item.projectId).checkVerifyCommand.trim();
    if (command === "" || this.effects.verifyCheck === undefined) return null;
    const threadId = this.checkThread(item);
    if (threadId === undefined) return null;
    const { refused, confirm = null } = await this.effects.verifyCheck(item.projectId, command, { key: item.key, threadId, since: entry.createdAt });
    if (refused !== null) throw new FactoryError(refused);
    return confirm;
  }

  /** The thread whose worktree holds the build they are checking: the latest stage that ran. */
  private checkThread(item: Item): string | undefined {
    const stages = this.store.getConfig(item.projectId).pipelines[item.pipeline] ?? [];
    for (let index = Math.min(item.stageIndex, stages.length - 1); index >= 0; index--) {
      const threadId = item.threads[stages[index] ?? ""];
      if (threadId !== undefined) return threadId;
    }
    return Object.values(item.threads)[0];
  }

  /**
   * Where an answer to this entry goes, and what the agent there needs to
   * read with it. The inbox sends the founder's words from that thread's own
   * composer, so they show as their; this context rides along unseen.
   */
  /** A standing agent closes one of its own questions once it is settled in conversation. */
  closeAsk(threadId: string, entryId: string): Promise<InboxEntry> {
    return this.exclusive(async () => {
      const entry = this.requireOpenEntry(entryId);
      if (entry.threadId !== threadId) throw new FactoryError("That question was not asked from this thread.");
      const closed = this.store.saveInbox({ ...entry, status: "closed", resolvedAt: Date.now() });
      this.effects.changed();
      return closed;
    });
  }

  answerRoute(entryId: string, includeAnswered = false): Promise<{ threadId: string; context: string }> {
    return this.exclusive(async () => {
      const stored = includeAnswered ? this.store.getInbox(entryId) : null;
      const entry = stored?.status === "answered" ? stored : this.requireOpenEntry(entryId);
      const route = await this.routeOf(entry);
      return { threadId: route.threadId, context: route.context };
    });
  }

  private async routeOf(entry: InboxEntry): Promise<{ threadId: string; context: string; message: (text: string) => string; viaOwner: Item | null; author: number | null }> {
    if (entry.kind === "check") {
      // Notes on a check send the ticket back to whoever built it.
      const item = entry.itemId === null ? null : this.store.getItem(entry.itemId);
      if (item === null) throw new FactoryError("That check's ticket no longer exists.");
      const { author, authorStage } = this.authorOf(item);
      const authorThread = item.threads[authorStage];
      if (authorThread === undefined) throw new FactoryError(`${item.key} has no build thread to send this to.`);
      // Their notes go to the ticket's owner, who knows the plan and decides
      // what the builder is asked to do (unless the builder is the owner).
      const owner = this.ownerThread(item) ?? (await this.ensureOwner(item));
      if (owner !== null && owner !== authorThread) {
        return {
          threadId: owner,
          context: withNote(item, checkNotes(item, authorStage, null)),
          message: (text) => withNote(item, checkNotes(item, authorStage, text)),
          viaOwner: item,
          author: null,
        };
      }
      const after = "Make them, verify, then call factory_stage_done again with an updated founder_check.";
      return {
        threadId: authorThread,
        context: `The founder tried ${item.key} and wants changes before it ships. Their notes are this message. ${after}`,
        message: (text) => `The founder tried ${item.key} and wants changes before it ships:\n\n${text}\n\n${after}`,
        viaOwner: null,
        author,
      };
    }
    const owned = this.ownedBy(entry.threadId);
    const asked = [`The founder was asked: "${entry.question}"`, entry.context.trim()].filter((part) => part !== "").join("\n\n");
    const noted = (text: string) => (owned === null ? text : withNote(owned, text));
    return {
      threadId: entry.threadId,
      context: noted(`${asked}\n\nThis message is their answer.`),
      message: (text) => noted(`${asked}\n\nFounder answer:\n\n${text}`),
      viaOwner: null,
      author: null,
    };
  }

  /**
   * Record the founder's answer and move the ticket on. With `delivered`, the
   * inbox has already sent their words from the thread's composer, so the
   * factory sends nothing itself.
   */
  answer(entryId: string, answer: string, attachments: readonly Attachment[] = [], delivered = false, replyContext = ""): Promise<InboxEntry> {
    return this.exclusive(async () => {
      // Their message from the composer can reach the thread first, and that
      // already closed the entry as answered there: by their typing in the
      // thread, or by the reply pill their inbox answer carries. Keep their words.
      const closed = this.store.getInbox(entryId);
      if (delivered && closed !== null && (closed.status === "answered" || closed.status === "closed")) {
        const kept = this.store.saveInbox({ ...closed, status: "answered", answer: answer.trim() || "See the attached." });
        if (closed.kind === "check") {
          this.effects.later(0, () => void this.warnIfWrongServer(closed, closed.threadId));
          this.checkClosed(closed, "returned");
        }
        this.effects.changed();
        return kept;
      }
      const entry = this.requireOpenEntry(entryId);
      if (entry.itemId !== null) await this.runForFounder(entry.itemId, null);
      // A recording or a screenshot can be the whole answer.
      const text = answer.trim() || (attachments.length > 0 ? "See the attached." : "");
      if (text === "") throw new FactoryError("An answer cannot be empty.");
      const route = await this.routeOf(entry);
      if (!delivered) await this.effects.send(route.threadId, [route.message(text), replyContext].filter(Boolean).join("\n\n"), undefined, attachments);
      const sent = this.store.saveInbox({ ...entry, status: "answered", answer: text, resolvedAt: Date.now() });
      if (entry.kind === "check") {
        this.effects.later(0, () => void this.warnIfWrongServer(entry, route.threadId));
        this.checkClosed(entry, "returned");
      }
      if (route.viaOwner !== null) {
        this.holdForOwner(route.viaOwner, route.threadId, { check: true });
      } else if (route.author !== null) {
        const item = this.store.getItem(entry.itemId!)!;
        this.store.saveItem({ ...item, status: "running", nudged: false, stallOwnerSent: false, waitingNote: null, waitingSince: null, stageIndex: route.author, founderCheck: entry.kind === "check" ? returnedCheck(item) : item.founderCheck });
      } else {
        this.resumeIfClear(entry.itemId);
      }
      this.effects.changed();
      return sent;
    });
  }

  /**
   * Their notes on a check may come from a test that ran another ticket's server
   * code: one ticket's third test did (dev was held by another ticket), and
   * only approving was checked. Tell whoever acts on the notes. Never throws.
   */
  /** Their test is over: let the project give back what it held for it (checkDoneCommand). */
  private checkClosed(entry: InboxEntry, outcome: "approved" | "returned"): void {
    const item = entry.itemId === null ? null : this.store.getItem(entry.itemId);
    if (item === null || this.effects.checkDone === undefined) return;
    const command = this.store.getConfig(item.projectId).checkDoneCommand.trim();
    const threadId = this.checkThread(item);
    if (command === "" || threadId === undefined) return;
    const done = this.effects.checkDone.bind(this.effects);
    this.effects.later(0, () => void done(item.projectId, command, { key: item.key, threadId, outcome }));
  }

  private async warnIfWrongServer(entry: InboxEntry, threadId: string): Promise<void> {
    try {
      const item = entry.itemId === null ? null : this.store.getItem(entry.itemId);
      if (item === null || this.effects.verifyCheck === undefined || threadId === "") return;
      const command = this.store.getConfig(item.projectId).checkVerifyCommand.trim();
      const checkThread = this.checkThread(item);
      if (command === "" || checkThread === undefined) return;
      const { refused } = await this.effects.verifyCheck(item.projectId, command, { key: item.key, threadId: checkThread, since: entry.createdAt });
      if (refused === null) return;
      await this.effects.send(
        threadId,
        `Before acting on the founder's notes on ${item.key}'s check: ${refused}\n\nHis test may have run another ticket's server code, so check whether their notes describe this ticket's behaviour before changing anything. If they may not, ask them to press Run and retest.`,
      );
    } catch {
      // A warning that cannot be worked out is skipped.
    }
  }

  /** Correct what kind of entry something is (a test filed as a decision, say). */
  retag(entryId: string, kind: InboxKind): Promise<InboxEntry> {
    return this.exclusive(async () => {
      const saved = this.store.saveInbox({ ...this.requireOpenEntry(entryId), kind });
      this.effects.changed();
      return saved;
    });
  }

  dismiss(entryId: string): Promise<InboxEntry> {
    return this.exclusive(async () => {
      const entry = this.requireOpenEntry(entryId);
      const saved = this.store.saveInbox({
        ...entry,
        status: "dismissed",
        resolvedAt: Date.now(),
      });
      if (entry.kind === "check") this.checkClosed(entry, "returned");
      this.effects.changed();
      return saved;
    });
  }

  /** Re-run the failed turn behind a `failed` entry. */
  retry(entryId: string): Promise<InboxEntry> {
    return this.exclusive(async () => {
      const entry = this.requireOpenEntry(entryId);
      const item = entry.itemId === null ? null : this.store.getItem(entry.itemId);
      if (item !== null && item.threads[currentStageId(this.store, item) ?? ""] === undefined) {
        // The stage never got a thread (spawn failed): start it again.
        await this.runStage(item, this.store.getConfig(item.projectId));
      } else {
        await this.effects.retry(entry.threadId);
        if (item !== null) this.store.saveItem({ ...item, status: "running", nudged: false, stallOwnerSent: false, waitingNote: null, waitingSince: null });
      }
      const saved = this.store.saveInbox({
        ...entry,
        status: "answered",
        answer: "Retried.",
        resolvedAt: Date.now(),
      });
      this.effects.changed();
      return saved;
    });
  }

  /** Drop interaction entries the founder already answered inside the thread. */
  reconcileInteractions(): Promise<void> {
    return this.exclusive(async () => {
      let changed = false;
      for (const entry of this.store.listInbox({ status: "open" })) {
        if (entry.kind !== "interaction") continue;
        let pending = true;
        try {
          pending = await this.effects.hasPendingInteraction(entry.threadId);
        } catch {
          continue;
        }
        if (pending) continue;
        this.store.saveInbox({
          ...entry,
          status: "closed",
          resolvedAt: Date.now(),
        });
        this.resumeIfClear(entry.itemId);
        changed = true;
      }
      if (changed) this.effects.changed();
    });
  }

  // ----------------------------------------------------------- thread events

  onInteraction(threadId: string, summary: string): Promise<void> {
    return this.exclusive(async () => {
      const binding = this.store.getBinding(threadId);
      if (binding === null) return;
      const open = this.store.listInbox({ status: "open", threadId });
      if (open.some((entry) => entry.kind === "interaction")) return;
      const item = binding.itemId === null ? null : this.store.getItem(binding.itemId);
      const config = this.store.getConfig(binding.projectId);
      const from =
        item !== null && binding.stage !== null
          ? `${config.stages[binding.stage]?.label ?? binding.stage} · ${item.key}`
          : (config.agents[binding.agentId ?? ""]?.label ?? "Factory agent");
      if (item !== null && item.status === "running") {
        this.store.saveItem({ ...item, status: "needs-founder" });
      }
      this.openEntry({
        item,
        threadId,
        projectId: binding.projectId,
        kind: "interaction",
        from,
        question: summary,
        context: "Answer this one in the thread itself.",
      });
      this.effects.changed();
    });
  }

  onIdle(threadId: string, lastAssistantText: string | null): Promise<void> {
    return this.exclusive(async () => {
      const binding = this.store.getBinding(threadId);
      const asked =
        binding === null
          ? null
          : (this.store
              .listItems(binding.projectId)
              .find(
                (item) => WITH_OWNER.has(item.status) && item.consult?.threadId === threadId,
              ) ?? null);
      if (asked !== null && asked.consult !== null) {
        const stageId = currentStageId(this.store, asked) ?? "";
        const { check } = asked.consult;
        if (this.store.listInbox({ status: "open", threadId }).length > 0) return;
        if (!asked.consult.nudged) {
          this.store.saveItem({ ...asked, consult: { ...asked.consult, nudged: true } });
          await this.effects.send(
            threadId,
            check
              ? `The founder's notes on ${asked.key} are still with you. Send the builder the work with factory_message (to: "${asked.key}:${this.authorOf(asked).authorStage}"), ask the founder with factory_ask_founder, or call factory_stage_done with outcome "complete" if nothing should change.`
              : `The ${stageId} stage for ${asked.key} is still waiting on you. Reply with factory_message (to: "${asked.key}:${stageId}"), or call factory_ask_founder if only the founder can decide.`,
          );
          return;
        }
        const raiseOwner = (): void => {
          this.openEntry({
            item: asked,
            threadId,
            kind: "stalled",
            from: `Issue owner · ${asked.key}`,
            question: check
              ? `${asked.key}'s issue owner stopped twice without acting on your notes.`
              : `${asked.key}'s issue owner stopped twice without answering the ${stageId} stage.`,
            context: (lastAssistantText ?? "").slice(0, 2000),
          });
          this.effects.changed();
        };
        this.raiseAfterGrace(asked.id, threadId, raiseOwner);
        return;
      }
      const current = this.currentStage(threadId);
      if (current === null || current.item.status !== "running") return;
      const { item, stageId } = current;
      if (this.store.listInbox({ status: "open", threadId }).length > 0) return;
      // A stage waiting on another agent (a re-review, a builder's head) is
      // not stalled: one ticket's ship stage waited on a re-review its owner had
      // started and reached the founder as "stopped twice".
      if (item.waitingNote !== null) return;
      // Something woke it while its background command still runs (an overdue
      // notice, a message): it goes back to waiting on that command. One ticket
      // checked its command as asked and was told it had stopped.
      if (item.background !== null) {
        this.store.saveItem({ ...item, waitingNote: `background command: ${item.background.command.slice(0, 200)}`, waitingSince: item.background.startedAt });
        this.effects.changed();
        return;
      }
      if (!item.nudged) {
        this.store.saveItem({ ...item, nudged: true });
        await this.effects.send(
          threadId,
          `You stopped without reporting ${item.key}'s ${stageId} stage to the factory. If the stage is finished, call factory_stage_done. If you are waiting on another agent, call factory_wait with what you are waiting for. If you need a founder decision, call factory_ask_founder. Otherwise continue the work.`,
        );
        return;
      }
      const raiseStage = (): void => {
        const latest = this.store.getItem(item.id);
        if (latest === null || latest.status !== "running" || latest.waitingNote !== null) return;
        this.store.saveItem({ ...latest, status: "stalled" });
        this.openEntry({
          item: latest,
          threadId,
          kind: "stalled",
          from: `${this.store.getConfig(item.projectId).stages[stageId]?.label ?? stageId} · ${item.key}`,
          question: `${item.key} stopped twice without finishing its ${stageId} stage.`,
          context: (lastAssistantText ?? "").slice(0, 2000),
        });
        this.effects.changed();
      };
      // The issue owner gets the stall first; the founder hears only if the
      // stage is still quiet a grace period after the owner was told.
      const owner = this.ownerThread(item);
      if (owner !== null && owner !== threadId && !item.stallOwnerSent) {
        const alertOwner = async (): Promise<void> => {
          const latest = this.store.getItem(item.id);
          if (latest === null || latest.status !== "running" || latest.waitingNote !== null) return;
          this.store.saveItem({ ...latest, stallOwnerSent: true });
          await this.effects.send(
            owner,
            `${item.key}'s ${stageId} stage stopped twice without reporting to the factory. Its last words: ${JSON.stringify((lastAssistantText ?? "").slice(0, 1500))}\n\nGet it moving: tell it what to do with factory_message (to: "${item.key}:${stageId}"). If it is waiting on work you started, tell it to call factory_wait. Ask the founder with factory_ask_founder only if this needs their decision. If the stage is still quiet after that, the founder is told.`,
          );
          // With a grace, quiet for another grace reaches the founder; with
          // none, the stage's next unreported stop does.
          if (stallGraceMs() > 0) this.raiseAfterGrace(item.id, threadId, raiseStage);
        };
        const armedAt = Date.now();
        this.quiet.set(threadId, armedAt);
        const grace = stallGraceMs();
        const fire = (): void => {
          void this.exclusive(async () => {
            if (this.quiet.get(threadId) !== armedAt) return;
            this.quiet.delete(threadId);
            await alertOwner();
          });
        };
        if (grace === 0) {
          this.quiet.delete(threadId);
          await alertOwner();
        } else this.effects.later(grace, fire);
        return;
      }
      this.raiseAfterGrace(item.id, threadId, raiseStage);
    });
  }

  /** Threads quiet after a nudge, armed with when; waking (onActive) disarms. */
  private readonly quiet = new Map<string, number>();

  /**
   * Raise a stall to the founder now, or after the grace if the thread stays
   * quiet: no new activity, and nothing it asked or reported in between.
   */
  private raiseAfterGrace(itemId: string, threadId: string, raise: () => void): void {
    const grace = stallGraceMs();
    if (grace === 0) return raise();
    if (this.quiet.has(threadId)) return;
    const armedAt = Date.now();
    this.quiet.set(threadId, armedAt);
    this.effects.later(grace, () => {
      void this.exclusive(async () => {
        if (this.quiet.get(threadId) !== armedAt) return;
        this.quiet.delete(threadId);
        if (this.store.listInbox({ status: "open", threadId }).length > 0) return;
        const item = this.store.getItem(itemId);
        if (item === null || CLOSED.has(item.status)) return;
        raise();
      });
    });
  }

  onActive(threadId: string): Promise<void> {
    return this.exclusive(async () => {
      // It woke (a background job finished, someone wrote to it): no stall.
      this.quiet.delete(threadId);
      this.store.clearQuotaWait(threadId);
      const current = this.currentStage(threadId);
      if (current === null) return;
      const { status } = current.item;
      if (status !== "stalled" && status !== "failed") {
        // Waking ends a declared wait; at the end of this turn it reports or waits again.
        if (!current.item.working || current.item.waitingNote !== null) {
          this.store.saveItem({ ...current.item, working: true, waitingNote: null, waitingSince: null });
          this.effects.changed();
        }
        return;
      }
      // The founder, another agent, or a switch to a fallback model got it
      // moving again.
      this.store.saveItem({ ...current.item, status: "running", nudged: false, stallOwnerSent: false, waitingNote: null, waitingSince: null, working: true });
      for (const entry of this.store.listInbox({ status: "open", threadId })) {
        if (entry.kind !== "stalled" && entry.kind !== "failed") continue;
        this.store.saveInbox({
          ...entry,
          status: "answered",
          answer: "Thread resumed.",
          resolvedAt: Date.now(),
        });
      }
      this.effects.changed();
    });
  }

  // -------------------------------------------------------- usage limits

  /** Threads already moved to their fallback, so one limit is one switch. */
  private readonly switched = new Map<string, string>();

  private limitKey(projectId: string, role: Role): string {
    return `${projectId}|${role.providerId}|${role.model}`;
  }

  /** Each provider account's usage windows, as bb reports them; refreshed by the server's poll. */
  private usage: Record<string, AccountUsage> = {};
  private usageAt = 0;
  /** When this process recorded each model limit; a usage reading older than that cannot clear it. */
  private readonly limitSetAt = new Map<string, number>();

  noteUsage(usage: Record<string, AccountUsage>, at = Date.now()): void {
    this.usage = usage;
    this.usageAt = at;
  }

  usageSnapshot(): Record<string, AccountUsage> {
    return this.usage;
  }

  /**
   * When the role's own account has a window used up, when that window resets.
   * A window naming a model (Claude's Fable window) applies only to that model.
   * The founder: "we should actually just know all the time how
   * much usage we have", rather than finding out when an agent fails.
   */
  private exhaustedUntil(role: Role): number | null {
    const account = role.providerId === "" ? undefined : this.usage[role.providerId];
    if (account === undefined || account.status !== "ok") return null;
    const now = Date.now();
    let until: number | null = null;
    for (const window of account.windows ?? []) {
      if (window.usedPercent < 100) continue;
      if (typeof window.model === "string" && window.model !== "" && !role.model.toLowerCase().includes(window.model.toLowerCase())) continue;
      const resets = window.resetsAt === null ? now + 60 * 60_000 : Date.parse(window.resetsAt);
      if (Number.isFinite(resets) && resets > now) until = Math.max(until ?? 0, resets);
    }
    return until;
  }

  /** The role as it should run right now: on its fallback while its model is limited. */
  private available(projectId: string, role: Role): Role {
    const used = role.fallbackModel === "" ? null : this.exhaustedUntil(role);
    if (used !== null) {
      const fallback = this.fallbackOf(role);
      // Both used up: stay on the primary, whose role says what to do then.
      if (this.exhaustedUntil(fallback) !== null) return role;
      this.store.saveModelLimit(this.limitKey(projectId, role), used);
      return fallback;
    }
    // bb reads the account as having room (credits bought, a window reset
    // early): a remembered limit no longer holds.
    const key = this.limitKey(projectId, role);
    if (role.providerId !== "" && this.usage[role.providerId]?.status === "ok" && this.usageAt > (this.limitSetAt.get(key) ?? 0)) this.store.clearModelLimit(key);
    const until = this.store.getModelLimit(this.limitKey(projectId, role));
    if (role.fallbackModel === "" || until === undefined) return role;
    if (until <= Date.now()) {
      this.store.clearModelLimit(this.limitKey(projectId, role));
      return role;
    }
    return this.fallbackOf(role);
  }

  private fallbackOf(role: Role): Role {
    const otherProvider = role.fallbackProviderId !== "" && role.fallbackProviderId !== role.providerId;
    return {
      ...role,
      providerId: role.fallbackProviderId || role.providerId,
      model: role.fallbackModel,
      // A thinking level only carries over inside one provider.
      reasoningLevel: role.fallbackReasoningLevel || (otherProvider ? "" : role.reasoningLevel),
    };
  }

  /**
   * Whether a standing agent's thread is on its role's fallback while the
   * primary has usage again: "provider" when it runs on the fallback provider,
   * "model" when it switched to the fallback model in place. The Deployer fell
   * back to Codex and stayed there until Codex ran out too.
   */
  private async offPrimary(projectId: string, threadId: string, role: Role): Promise<"provider" | "model" | null> {
    if (role.fallbackModel === "" || this.available(projectId, role) !== role) return null;
    const { providerId } = await this.effects.threadInfo(threadId);
    if (role.providerId !== "" && providerId !== role.providerId) return "provider";
    const model = await this.effects.threadModel(threadId);
    return model !== null && model === role.fallbackModel && model !== role.model ? "model" : null;
  }

  private roleOf(threadId: string): { projectId: string; role: Role } | null {
    const binding = this.store.getBinding(threadId);
    if (binding === null) return null;
    const { projectId, agentId } = binding;
    const config = this.store.getConfig(projectId);
    let roleId: string | undefined;
    let pinned: Role | undefined;
    if (agentId !== null && this.store.getAgent(projectId, agentId).threadId === threadId) {
      roleId = config.agents[agentId]?.role;
    } else {
      const current = this.currentStage(threadId);
      if (current !== null && !CLOSED.has(current.item.status)) {
        const stage = config.stages[current.stageId];
        pinned = stage === undefined ? undefined : stageRole(config, current.stageId, stage, current.item);
      } else if (this.ownedBy(threadId) !== null) {
        roleId = "plan-review";
      }
    }
    const role = pinned ?? (roleId === undefined ? undefined : maybeActive(config.roles[roleId]));
    return role === undefined ? null : { projectId, role };
  }

  private async quotaReset(event: PluginTurnFailedEvent, providerId: string) {
    const now = Date.now();
    const blocked = event.rateLimits?.windows.filter((window) => window.status === "blocked") ?? [];
    const knownResets = blocked.flatMap((window) =>
      window.resetsAtMs !== null && window.resetsAtMs > now ? [window.resetsAtMs] : []);
    const hasCompleteReset = knownResets.length > 0 && knownResets.length === blocked.length;
    // Claude can fail with a reset in the error detail while the last
    // structured snapshot still says the account is allowed.
    const detail = providerId === "claude-code" && event.errorInfo?.category === "rate-limit" && !hasCompleteReset
      ? await this.effects.quotaFailureDetail(event.threadId, event.requestId).catch(() => null)
      : null;
    const claudeReset = detail === null ? null : claudeResetFromDetail(detail, now);
    const reportedReset = hasCompleteReset ? Math.max(...knownResets)
      : claudeReset === null ? null : Math.max(claudeReset, ...knownResets);
    const resetsAt = reportedReset ?? Math.max(now + 60 * 60_000, ...knownResets);
    const hasSharedClaudeLimit = providerId === "claude-code" &&
      (claudeReset !== null || blocked.some((window) => window.providerKey === "five_hour" || window.providerKey === "seven_day"));
    return { resetsAt, reportedReset, hasSharedClaudeLimit };
  }

  /**
   * A factory thread's turn failed on a usage limit. If its role names a
   * fallback, move the thread to it and rerun the turn, and start that role's
   * new threads on the fallback until the limit resets. Returns whether it
   * switched or queued a retry; otherwise the failure goes to the Architect.
   */
  onLimit(event: PluginTurnFailedEvent): Promise<boolean> {
    return this.exclusive(async () => {
      const { threadId, rateLimits } = event;
      const assessment = findAssessmentByThread(threadId);
      if (assessment !== null) {
        if (!assessment.done) await this.recoverAssessment(assessment, event);
        return true;
      }
      const found = this.roleOf(threadId);
      if (found === null) return false;
      const { projectId, role } = found;
      if (role.fallbackModel === "" && !role.waitForReset) return false;
      if (this.switched.get(threadId) === event.requestId || this.store.getQuotaWait(threadId)?.requestId === event.requestId) return true;

      const { providerId } = await this.effects.threadInfo(threadId);
      const agentBinding = this.store.getBinding(threadId);
      if (agentBinding?.agentId != null && this.store.getAgent(projectId, agentBinding.agentId).threadId === threadId &&
          await this.offPrimary(projectId, threadId, role) === "provider") {
        // It fell back earlier and now the fallback ran out too, while the primary has usage again.
        const next = await this.spawnAgent(projectId, agentBinding.agentId, this.takeoverNote(threadId));
        if (next.threadId !== null) this.switched.set(next.threadId, event.requestId);
        this.effects.changed();
        return true;
      }
      const backup = this.fallbackOf({ ...role, providerId: role.providerId || providerId });
      const canWait = role.waitForReset && event.errorInfo?.category === "rate-limit" &&
        (rateLimits === null || rateLimits.kind === "unknown" || rateLimits.kind === "subscription-window");
      const { resetsAt, hasSharedClaudeLimit } = await this.quotaReset(event, providerId);
      const onBackup = role.fallbackModel !== "" && providerId === backup.providerId &&
        await this.effects.threadModel(threadId) === backup.model;
      // It started on the other model before the founder switched the role,
      // and the model now active has room: it moves there, as if falling back.
      const toActive = onBackup && !this.switched.has(threadId) && this.available(projectId, role) === role;
      const fallback = toActive ? { ...role, providerId: role.providerId || providerId } : backup;
      const fallbackUsed = !toActive && (this.switched.has(threadId) || onBackup);
      const eligibleFallback = role.fallbackModel !== "" && !fallbackUsed &&
        !(hasSharedClaudeLimit && providerId === fallback.providerId);
      const canSwitch = eligibleFallback && (providerId === fallback.providerId ||
        this.store.getBinding(threadId)?.agentId != null || this.currentStage(threadId) !== null);
      if (!canSwitch) {
        if (!canWait) return false;
        const wait: QuotaWait = { threadId, projectId, providerId, requestId: event.requestId,
          resetsAt, queuedMessageId: null };
        this.store.saveQuotaWait(wait);
        try {
          this.store.saveQuotaWait({ ...wait, queuedMessageId: await this.effects.scheduleQuotaRetry(wait) });
        } catch (error) {
          this.effects.log(`Could not queue the retry for ${this.describeThread(threadId)}: ${String(error)}`);
        }
        const current = this.currentStage(threadId);
        if (current !== null) {
          this.store.saveItem({ ...current.item, status: "running", working: false, waitingNote: `Waiting for usage to reset (retry at ${new Date(resetsAt + 30_000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", timeZoneName: "short" })})`, waitingSince: Date.now() });
          for (const entry of this.store.listInbox({ status: "open", threadId })) {
            if (entry.kind === "failed") this.store.saveInbox({ ...entry, status: "answered", resolvedAt: Date.now(), answer: "Waiting for usage to reset." });
          }
        }
        this.effects.changed();
        return true;
      }

      // Keep starting this primary's new work on the fallback until its reported limit ends.
      if (!toActive) {
        this.store.saveModelLimit(this.limitKey(projectId, role), resetsAt);
        this.limitSetAt.set(this.limitKey(projectId, role), Date.now());
      }
      const spent = toActive ? backup.model : role.model;
      const who = this.describeThread(threadId);
      if (fallback.providerId === providerId) {
        // Same provider: the thread keeps its conversation and changes model.
        // The rerun must be a new turn: bb's retry replays the failed request
        // with the model it was first sent on, so it would hit the limit again.
        await this.effects.switchModel(threadId, fallback.model, fallback.reasoningLevel);
        this.switched.set(threadId, event.requestId);
        await this.effects.send(
          threadId,
          `Your last turn stopped because ${spent} ran out of usage. This thread now runs on ${fallback.model}. Carry on from where you stopped: if you were answering a message, answer it now.`,
        );
      } else {
        // A thread cannot change provider, so its work moves to a new thread
        // on the fallback, which picks up from the worktree and the old log.
        const handover = `The thread that was doing this (${threadId}) ran out of usage on its model partway through and cannot continue. Before anything else, see what it finished: check the worktree (git status, git log) and read its conversation with \`bb thread log ${threadId}\`. Continue from there; do not redo finished work.`;
        const binding = this.store.getBinding(threadId);
        if (binding?.agentId != null) {
          const next = await this.spawnAgent(binding.projectId, binding.agentId, handover);
          if (next.threadId !== null) this.switched.set(next.threadId, event.requestId);
        } else {
          const current = this.currentStage(threadId);
          if (current === null || CLOSED.has(current.item.status)) return false;
          this.closeEntriesFor(current.item.id);
          const started = await this.runStage(current.item, this.store.getConfig(projectId), handover);
          const next = started.threads[current.stageId];
          if (next !== undefined) this.switched.set(next, event.requestId);
        }
        this.effects.changed();
      }
      this.effects.log(`${who} hit a usage limit on ${spent}; continuing on ${fallback.providerId} ${fallback.model}.`);
      return true;
    });
  }

  private async discardQuotaWait(threadId: string): Promise<void> {
    const wait = this.store.getQuotaWait(threadId);
    if (wait === undefined) return;
    await this.effects.cancelQuotaRetry(wait);
    this.store.clearQuotaWait(threadId);
  }

  /** The founder has already changed the local Claude login. Wake only parked Claude work. */
  wakeClaudeQuotaWaits(projectId: string): Promise<{ resumed: string[]; failed: { threadId: string; reason: string }[] }> {
    return this.exclusive(async () => {
      const resumed: string[] = [];
      const failed: { threadId: string; reason: string }[] = [];
      for (const key of this.store.listModelLimitKeys()) {
        if (key.startsWith(`${projectId}|claude-code|`)) this.store.clearModelLimit(key);
      }
      for (const wait of this.store.listQuotaWaits(projectId)) {
        if (wait.providerId !== "claude-code") continue;
        try {
          const thread = await this.effects.threadInfo(wait.threadId);
          if (thread.status === "active" || thread.status === "starting" || thread.status === "stopping") continue;
          const assessment = findAssessmentByThread(wait.threadId);
          const hasWork = this.roleOf(wait.threadId) !== null || (assessment !== null && !assessment.done);
          if (thread.archivedAt !== null || thread.deletedAt !== null || thread.status !== "error" || !hasWork) {
            await this.discardQuotaWait(wait.threadId);
            continue;
          }
          if (await this.effects.hasPendingInteraction(wait.threadId)) continue;
          await this.effects.wakeQuotaRetry(wait);
          this.store.clearQuotaWait(wait.threadId);
          resumed.push(wait.threadId);
        } catch (error) {
          failed.push({ threadId: wait.threadId, reason: error instanceof Error ? error.message : String(error) });
        }
      }
      this.effects.changed();
      return { resumed, failed };
    });
  }

  /**
   * bb cut a factory thread's turn off because its host went away (the
   * founder's machine restarting). That is not a failure of the work: once the
   * host is back, every factory thread it cut off (stage, issue owner or
   * standing agent) is told to carry on and to restart the background jobs
   * the restart killed. On 25 Nov 2026 four tickets went to "failed" this way.
   */
  /** When each thread was last told to resume, so a run of interruptions sends one note. */
  private resumedAt = new Map<string, number>();
  /** When the founder last wrote in each thread; a standing agent is not rotated mid-conversation. */
  private founderSpokeAt = new Map<string, number>();

  onInterrupted(threadId: string): Promise<boolean> {
    return this.exclusive(async () => {
      const binding = this.store.getBinding(threadId);
      if (binding === null) return false;
      const current = this.currentStage(threadId);
      if (current !== null && current.item.working) this.store.saveItem({ ...current.item, working: false });
      // While the founder's internet was down every attempt was cut off and each
      // sent another resume note: the Mechanic's thread got over a dozen.
      const last = this.resumedAt.get(threadId) ?? 0;
      if (Date.now() - last < RESUME_DEDUPE_MS) return true;
      this.resumedAt.set(threadId, Date.now());
      this.effects.later(resumeDelayMs(), () => {
        void this.effects.send(threadId, RESUME_AFTER_RESTART).catch(() => undefined);
      });
      this.effects.changed();
      return true;
    });
  }

  /** Retries already spent per thread on dropped connections (lost on restart, which is fine). */
  private transientRetries = new Map<string, number>();

  /**
   * A turn that failed because the connection dropped (the founder's internet
   * went down on 28 Nov 2026 and three stages landed in their inbox as failed) is
   * retried after a pause instead. Only when every retry has failed does it go
   * to them. Returns false when it should fail as usual.
   */
  onTransientFailure(threadId: string): Promise<boolean> {
    return this.exclusive(async () => {
      const current = this.currentStage(threadId);
      if (current === null || CLOSED.has(current.item.status)) return false;
      const spent = this.transientRetries.get(threadId) ?? 0;
      if (spent >= TRANSIENT_RETRY_DELAYS_MS.length) return false;
      this.transientRetries.set(threadId, spent + 1);
      this.store.saveItem({ ...current.item, working: false });
      this.effects.log(`${current.item.key}: turn dropped (connection); retry ${spent + 1} of ${TRANSIENT_RETRY_DELAYS_MS.length} soon`);
      this.effects.later(transientRetryDelayMs(spent), () => {
        void this.effects.retry(threadId).catch(() => undefined);
      });
      this.effects.changed();
      return true;
    });
  }

  onFailed(threadId: string, error: string | null): Promise<void> {
    return this.exclusive(async () => {
      if (this.store.getQuotaWait(threadId) !== undefined) return;
      const assessment = findAssessmentByThread(threadId);
      if (assessment !== null) {
        if (!assessment.done) await this.finishAssessment(assessment, error ?? "The assessor's turn failed.");
        return;
      }
      const current = this.currentStage(threadId);
      if (current === null || current.item.status === "failed" || CLOSED.has(current.item.status)) return;
      await this.fail(current.item, error ?? "The agent's turn failed.", threadId);
      this.effects.changed();
    });
  }

  /**
   * The founder archives a merged ticket's workspace from its Done card. Its
   * threads go the way the sidebar's archive sends them, and the ticket leaves
   * the board now rather than as each thread's archive event arrives.
   */
  archiveDone(itemId: string): Promise<Item> {
    return this.exclusive(async () => {
      const item = this.requireItem(itemId);
      if (item.status !== "done") throw new FactoryError(`${item.key} is not merged; only a Done ticket's workspace can be archived here.`);
      await this.archiveWorkspaces(item);
      const archived = this.store.saveItem({ ...item, status: "archived" });
      this.effects.changed();
      return archived;
    });
  }

  /**
   * Archive the worktrees a closed ticket's threads ran in. A workspace another
   * open ticket still uses (a follow-up continues in its shipped ticket's
   * worktree) is left alone. Canceled tickets leave the board, so without this
   * their threads stayed open with no way to clear them: 4 of 20 "Issue owner"
   * threads once belonged to canceled tickets.
   */
  private async archiveWorkspaces(item: Item): Promise<void> {
    const threadsOf = (other: Item) => [...Object.values(other.threads), ...(other.ownerThreadId === null ? [] : [other.ownerThreadId])];
    const environmentsOf = async (threadIds: string[]) => {
      const environments = new Set<string>();
      for (const threadId of new Set(threadIds)) {
        const environmentId = await this.effects.environmentOf(threadId).catch(() => null);
        if (environmentId !== null) environments.add(environmentId);
      }
      return environments;
    };
    const environments = await environmentsOf(threadsOf(item));
    if (environments.size === 0) return;
    const others = this.store.listItems(item.projectId).filter((other) => other.id !== item.id && !CLOSED.has(other.status));
    const inUse = await environmentsOf(others.flatMap(threadsOf));
    for (const environmentId of environments) {
      if (inUse.has(environmentId)) {
        this.effects.log(`${item.key}: workspace ${environmentId} is still used by another ticket, so its threads were left open.`);
      } else if (!(await this.effects.archiveWorktree(environmentId).catch(() => false))) {
        this.effects.log(`${item.key}: workspace ${environmentId} is not a worktree, so its threads were left alone.`);
      }
    }
  }

  /** A stage thread was archived or deleted out from under its ticket. */
  onGone(threadId: string): Promise<void> {
    return this.exclusive(async () => {
      this.store.clearQuotaWait(threadId);
      // A finished ticket stays under Done until its workspace is archived:
      // when its last thread is gone, it leaves the board.
      const binding = this.store.getBinding(threadId);
      const finished = binding?.itemId == null ? null : this.store.getItem(binding.itemId);
      if (finished !== null && finished.status === "done") {
        const threads = Object.fromEntries(Object.entries(finished.threads).filter(([, id]) => id !== threadId));
        this.store.saveItem({ ...finished, threads, status: Object.keys(threads).length === 0 ? "archived" : "done" });
        this.effects.changed();
        return;
      }
      const current = this.currentStage(threadId);
      if (current === null || !ACTIVE.has(current.item.status)) return;
      const { item, stageId } = current;
      const threads = { ...item.threads };
      delete threads[stageId];
      this.closeEntriesFor(item.id);
      await this.fail({ ...item, threads }, "The stage thread was archived or deleted.", null);
      this.effects.changed();
    });
  }

  // --------------------------------------------------------- standing agents

  /** Start (or return) the long-lived thread for a standing agent. */
  startAgent(projectId: string, agentId: string): Promise<AgentState> {
    return this.exclusive(async () => {
      const state = this.store.getAgent(projectId, agentId);
      if (state.threadId !== null) return state;
      const started = await this.spawnAgent(projectId, agentId, "");
      this.effects.changed();
      return started;
    });
  }

  /**
   * Replace an agent's thread with a fresh one. The old thread first writes
   * what it knows to its memory file; the new thread starts when it goes idle.
   */
  rotateAgent(projectId: string, agentId: string): Promise<AgentState> {
    return this.exclusive(async () => {
      const state = this.store.getAgent(projectId, agentId);
      if (state.threadId === null) {
        const started = await this.spawnAgent(projectId, agentId, "");
        this.effects.changed();
        return started;
      }
      // A thread that stopped on an error or a usage limit cannot take the handoff turn:
      // the Deployer's rotate hung on exhausted Codex. Start fresh from its memory.
      const old = await this.effects.threadInfo(state.threadId).catch(() => null);
      if (old === null || old.status === "error" || this.store.getQuotaWait(state.threadId) !== undefined) {
        const started = await this.spawnAgent(projectId, agentId, this.takeoverNote(state.threadId));
        this.effects.changed();
        return started;
      }
      const saved = await this.askForHandoff(projectId, agentId, state);
      this.effects.changed();
      return saved;
    });
  }

  /** Ask an agent's thread to write its handoff; a fresh thread starts when it goes idle. */
  private async askForHandoff(projectId: string, agentId: string, state: AgentState): Promise<AgentState> {
    const agent = this.requireAgentConfig(projectId, agentId);
    await this.effects.send(
      state.threadId!,
      [
        `You are about to be replaced by a fresh thread with an empty context. Bring ${agent.memoryPath} fully up to date now: current goals, open threads of work, decisions and their reasons, and what you would tell your successor first. Commit it if the project commits such files. Then end your turn.`,
        await this.memoryLengthNote(projectId, agent.memoryPath),
      ].filter((part) => part !== "").join("\n\n"),
    );
    return this.store.saveAgent({ ...state, rotating: true });
  }

  /** The preface for a thread taking over from one that stopped without a handoff. */
  private takeoverNote(previous: string): string {
    return `You are taking over from an earlier thread in this role (${previous}), which stopped without writing a handoff. Start from your memory file; if it looks behind, read the end of its conversation with \`bb thread log ${previous}\` before acting, and do not redo finished work.`;
  }

  /** Register a handoff chat on the configured provider without sending a turn to the old chat. */
  adoptAgent(projectId: string, agentId: string, threadId: string): Promise<{ state: AgentState; previousThreadId: string | null; memoryPath: string }> {
    return this.exclusive(async () => {
      const agent = this.requireAgentConfig(projectId, agentId);
      const state = this.store.getAgent(projectId, agentId);
      const previousThreadId = state.threadId;
      if (previousThreadId === null) throw new FactoryError(`${agent.label} has no previous thread to take over from.`);
      if (previousThreadId === threadId) return { state, previousThreadId: null, memoryPath: agent.memoryPath };
      // A rotated-out chat keeps its old registration. It may return to the same
      // role (the Mechanic), but never take over as anything else.
      const registered = this.store.getBinding(threadId);
      if (registered !== null && (registered.agentId !== agentId || registered.projectId !== projectId || registered.itemId !== null)) {
        throw new FactoryError("This chat is already registered with the Factory.");
      }
      const [previous, next] = await Promise.all([
        this.effects.threadInfo(previousThreadId),
        this.effects.threadInfo(threadId),
      ]);
      const providerId = maybeActive(this.store.getConfig(projectId).roles[agent.role])?.providerId;
      if (!providerId || next.providerId !== providerId || next.providerId === previous.providerId) {
        throw new FactoryError(`Open the handoff chat on ${agent.label}'s newly configured provider first.`);
      }
      if (next.projectId !== projectId || next.environmentId === null || next.environmentId !== previous.environmentId ||
          next.archivedAt !== null || next.deletedAt !== null) {
        throw new FactoryError("The handoff chat must be open in the previous agent's workspace.");
      }
      const wait = this.store.getQuotaWait(previousThreadId);
      const queuedRetry = wait?.queuedMessageId ? 1 : 0;
      if ((previous.status !== "error" && previous.status !== "idle") || previous.queuedMessageCount > queuedRetry ||
          previous.activeBackgroundAgentCount > 0 || await this.effects.hasPendingInteraction(previousThreadId)) {
        throw new FactoryError("The previous chat still has running work, queued messages or an approval to resolve.");
      }
      await this.effects.setAgentBinding(threadId, projectId, agentId);
      let adopted: AgentState;
      try {
        await this.discardQuotaWait(previousThreadId);
        adopted = this.store.adoptAgent({ threadId, itemId: null, stage: null, agentId, projectId }, previousThreadId);
      } catch (error) {
        await this.effects.clearAgentBinding(threadId);
        throw error;
      }
      await this.effects.clearAgentBinding(previousThreadId).catch((error: unknown) =>
        this.effects.log(`Could not clear the previous agent's chat metadata: ${String(error)}`));
      this.effects.titleThread(previousThreadId, `${agent.label} (previous)`);
      this.effects.titleThread(threadId, agent.label);
      this.effects.unpin(previousThreadId);
      this.effects.changed();
      return { state: adopted, previousThreadId, memoryPath: agent.memoryPath };
    });
  }

  /**
   * Hand a standing agent a prompt, starting its thread first if it has none.
   * This is what scheduled automations call.
   */
  promptAgent(projectId: string, agentId: string, text: string): Promise<AgentState> {
    return this.exclusive(async () => {
      let state = this.store.getAgent(projectId, agentId);
      if (state.threadId === null) state = await this.spawnAgent(projectId, agentId, "");
      await this.effects.send(state.threadId!, text.trim());
      this.effects.changed();
      return state;
    });
  }

  deliverDiscussion(projectId: string, agentId: string, send: (threadId: string) => Promise<void>): Promise<void> {
    return this.exclusive(async () => {
      let state = this.store.getAgent(projectId, agentId);
      if (state.threadId === null) state = await this.spawnAgent(projectId, agentId, "");
      await send(state.threadId!);
    });
  }

  /** Called when any agent thread goes idle; finishes a pending rotation. */
  /**
   * Blinded assessment for a builder or reviewer: bb refuses
   * judges a builder starts from its own session, and a builder must never
   * judge its own packets. The factory copies the brief and unjudged packets
   * to a folder of their own and starts one fresh assessor thread there.
   *
   * A chosen reader is used exactly as named: no fallback model and no second
   * account, because a comparison is worthless if another maker's model reads
   * part of it.
   */
  assess(projectId: string, requesterThreadId: string | null, packetsDir: string, reader?: Reader, inventedPackets = false): Promise<string> {
    return this.exclusive(async () => {
      const config = this.store.getConfig(projectId);
      const configured = maybeActive(config.roles.assessor ?? config.roles["code-review"]);
      if (configured === undefined) throw new FactoryError("No assessor or code-review role is configured.");
      const role = reader === undefined
        ? this.available(projectId, configured)
        : { ...configured, providerId: reader.providerId, model: reader.model, reasoningLevel: reader.effort, fallbackProviderId: "", fallbackModel: "", fallbackReasoningLevel: "" };
      if (!inventedPackets && [role.providerId, role.fallbackProviderId].includes("acp-droid")) {
        throw new FactoryError("Droid may not read real packets: at its usage limit it hands the whole conversation to another company's model by itself. Choose another reader, or add --invented-packets if no packet comes from a real person.");
      }
      const workRoot = (await this.effects.projectRoot?.(projectId)) ?? null;
      if (workRoot === null) throw new FactoryError("The project's main checkout could not be found.");
      const assessment = prepareAssessment({ id: newId("asm"), projectId, source: packetsDir, requesterThreadId, workRoot, ...(reader === undefined ? {} : { reader }) });
      const { threadId } = await this.effects.spawn({
        projectId,
        target: { type: "main-checkout" },
        title: "Assessor",
        prompt: assessorPrompt(assessment),
        role,
        binding: { kind: "assessor", projectId },
        pinned: false,
      });
      saveAssessment({ ...assessment, threadId });
      this.effects.log(`assessor ${threadId} started on ${assessment.packets.length} packet(s) from ${assessment.source}${reader === undefined ? "" : `, read by ${reader.providerId} ${reader.model}`}`);
      return `An independent assessor (thread ${threadId}${reader === undefined ? "" : `, ${reader.model}`}) is judging ${assessment.packets.length} packet(s): ${assessment.packets.join(", ")}. Its verdicts are copied into ${assessment.source}/verdicts/ when it finishes, and you get a message here. Do not open its folder or its thread.`;
    });
  }

  private async recoverAssessment(assessment: Assessment, event: PluginTurnFailedEvent): Promise<void> {
    const { threadId, requestId } = event;
    const parked = this.store.getQuotaWait(threadId);
    if (parked?.requestId === requestId || assessment.quotaRetryRequestId === requestId) return;
    const category = event.errorInfo?.category;
    if (category !== "rate-limit") {
      await this.finishAssessment(assessment, category === "billing" ? "The provider reported a billing error." : "The provider usage budget was exhausted.");
      return;
    }

    const { providerId } = await this.effects.threadInfo(threadId);
    const { resetsAt, reportedReset } = await this.quotaReset(event, providerId);
    const reason = reportedReset === null
      ? "The provider reached its usage limit without reporting a reset time."
      : `The provider reached its usage limit and reports a reset at ${resetTime(reportedReset)}.`;
    if (assessment.quotaRetryRequestId !== undefined || event.attemptNumber > 1) {
      await this.finishAssessment(assessment, `${reason} The assessment has used its one automatic retry.`);
      return;
    }

    const wait: QuotaWait = { threadId, projectId: assessment.projectId, providerId, requestId, resetsAt, queuedMessageId: null };
    this.store.saveQuotaWait(wait);
    try {
      this.store.saveQuotaWait({ ...wait, queuedMessageId: await this.effects.scheduleQuotaRetry(wait) });
    } catch (error) {
      this.store.clearQuotaWait(threadId);
      this.effects.log(`Could not queue assessor ${threadId}: ${messageOf(error)}`);
      await this.finishAssessment(assessment, `${reason} BB could not schedule the retry.`);
      return;
    }
    saveAssessment({ ...assessment, quotaRetryRequestId: requestId });
    await this.reportAssessment(assessment, `The independent assessor paused. ${reason} BB scheduled one retry for ${resetTime(resetsAt + 30_000)}. Wait for its result before asking for these packets again.`);
    this.effects.changed();
  }

  private async reportAssessment(assessment: Assessment, report: string): Promise<void> {
    if (assessment.requesterThreadId === null) return;
    const reset = this.store.getQuotaWait(assessment.requesterThreadId)?.resetsAt;
    await this.effects.send(
      assessment.requesterThreadId,
      `${report}

Assessment ${assessment.threadId} for ${assessment.source}.`,
      undefined, [], reset == null ? undefined : reset + 60_000,
    ).catch((error) => this.effects.log(`Could not report assessor ${assessment.threadId}: ${messageOf(error)}`));
  }

  private async finishAssessment(assessment: Assessment, error?: string): Promise<void> {
    const { copied, missing } = collectVerdicts(assessment);
    saveAssessment({ ...assessment, done: true });
    const read = await this.readerOf(assessment, copied).catch((error) => {
      this.effects.log(`Could not record who read ${assessment.source}: ${messageOf(error)}`);
      return " Who read it could not be recorded.";
    });
    const heading = error === undefined ? "The independent assessor finished." : `The independent assessor stopped. ${error}`;
    const outstanding = missing.length ? ` Missing verdicts for ${missing.join(", ")}. Ask again with bb solo-factor assess if you still need them.` : "";
    await this.reportAssessment(assessment, `${heading} ${copied.length} verdict(s) copied into ${assessment.source}/verdicts/.${read}${outstanding}`);
    if (assessment.threadId !== null) await this.effects.archiveThread(assessment.threadId);
  }

  /** Name the model that read a finished batch; "" when it wrote nothing. */
  private async readerOf(assessment: Assessment, copied: string[]): Promise<string> {
    if (assessment.threadId === null || copied.length === 0) return "";
    const asked = assessment.reader ?? {
      providerId: (await this.effects.threadInfo(assessment.threadId)).providerId,
      model: (await this.effects.threadModel(assessment.threadId)) ?? "",
      effort: "",
    };
    return ` ${recordReader(assessment, asked, (await this.effects.servedModels?.(assessment.threadId)) ?? [], copied)}`;
  }

  /** A parked assessor owns its isolated packets until the retry finishes. */
  onAssessorIdle(threadId: string): Promise<boolean> {
    return this.exclusive(async () => {
      const assessment = findAssessmentByThread(threadId);
      if (assessment === null) return false;
      if (!assessment.done && this.store.getQuotaWait(threadId) === undefined) await this.finishAssessment(assessment);
      return true;
    });
  }

  onAgentIdle(threadId: string, backgroundWork = false): Promise<void> {
    // A turn that finished means the connection is back: its retry budget refills.
    this.transientRetries.delete(threadId);
    return this.exclusive(async () => {
      const binding = this.store.getBinding(threadId);
      if (binding === null || binding.agentId === null) return;
      const state = this.store.getAgent(binding.projectId, binding.agentId);
      if (state.threadId !== threadId) return;
      if (!state.rotating) {
        // Back to the primary once it has usage again, at the end of a turn.
        const role = maybeActive(this.store.getConfig(binding.projectId).roles[this.requireAgentConfig(binding.projectId, binding.agentId).role]);
        const off = role === undefined ? null : await this.offPrimary(binding.projectId, threadId, role);
        if (off === "model") {
          await this.effects.switchModel(threadId, role!.model, role!.reasoningLevel);
          // It may fall back again if the primary runs out again.
          this.switched.delete(threadId);
        } else if (off === "provider") {
          await this.askForHandoff(binding.projectId, binding.agentId, state);
        } else if (!backgroundWork && await this.contextTooLarge(binding.projectId, threadId)) {
          await this.askForHandoff(binding.projectId, binding.agentId, state);
          this.effects.log(`${this.requireAgentConfig(binding.projectId, binding.agentId).label}: context past the rotation limit, so a fresh thread takes over.`);
          this.effects.changed();
          return;
        }
        if (off !== null) this.effects.changed();
        return;
      }
      await this.spawnAgent(
        binding.projectId,
        binding.agentId,
        "You are taking over from an earlier thread in this role. Its handoff is in your memory file.",
      );
      this.effects.changed();
    });
  }

  /**
   * Whether an idle standing agent has outgrown its context and should be
   * rotated (`rotateAgentsAtTokens`). Not while the founder is talking to it
   * (their conversation would move to a thread that never saw it), while it has a
   * question open in the inbox (their answer goes to this thread), or while it
   * has queued messages or background work that would land in the old thread
   * (the caller passes background commands, which only the idle event carries).
   */
  private async contextTooLarge(projectId: string, threadId: string): Promise<boolean> {
    const limit = this.store.getConfig(projectId).rotateAgentsAtTokens;
    if (limit <= 0 || this.effects.contextTokens === undefined) return false;
    if (Date.now() - (this.founderSpokeAt.get(threadId) ?? 0) < FOUNDER_CONVERSATION_MS) return false;
    if (this.store.listInbox({ status: "open", threadId }).length > 0) return false;
    const used = await this.effects.contextTokens(threadId).catch(() => null);
    if (used === null || used < limit) return false;
    const thread = await this.effects.threadInfo(threadId).catch(() => null);
    if (thread === null || thread.queuedMessageCount > 0 || thread.activeBackgroundAgentCount > 0) return false;
    return true;
  }

  /**
   * A line asking a standing agent to trim its memory once it passes
   * MEMORY_LINE_LIMIT lines or MEMORY_KB_LIMIT kilobytes; "" otherwise. The Architect's reached 342 lines
   * before a retro caught it: a memory that long is read in full
   * by every new thread and buries what matters.
   */
  private async memoryLengthNote(projectId: string, memoryPath: string): Promise<string> {
    if (this.effects.fileSize === undefined) return "";
    const root = memoryPath.startsWith("/") ? "" : ((await this.effects.projectRoot?.(projectId).catch(() => null)) ?? null);
    if (root === null) return "";
    const size = await this.effects.fileSize(root === "" ? memoryPath : `${root}/${memoryPath}`).catch(() => null);
    if (size === null) return "";
    const kb = Math.ceil(size.bytes / 1000);
    const over =
      size.lines > MEMORY_LINE_LIMIT
        ? { is: `${size.lines} lines`, limit: `${MEMORY_LINE_LIMIT}-line`, below: `${MEMORY_LINE_LIMIT}` }
        : size.bytes > MEMORY_KB_LIMIT * 1000
          ? { is: `${kb} KB`, limit: `${MEMORY_KB_LIMIT} KB`, below: `${MEMORY_KB_LIMIT} KB` }
          : null;
    if (over === null) return "";
    return `${memoryPath} is ${over.is}, past the ${over.limit} limit. Trim it below ${over.below} now: keep current goals, open work and live decisions with their reasons; drop history that the repository, tickets or plans already hold.`;
  }

  private async spawnAgent(projectId: string, agentId: string, preface: string): Promise<AgentState> {
    const config = this.store.getConfig(projectId);
    const agent = this.requireAgentConfig(projectId, agentId);
    const configuredRole = maybeActive(config.roles[agent.role]);
    if (configuredRole === undefined) throw new FactoryError(`Role "${agent.role}" is not defined.`);
    const role = this.available(projectId, configuredRole);
    const prompt = agent.skill === "factory-adviser" ? [
      preface,
      `You are ${agent.label}, a standing adviser for this project. Use the factory-adviser skill. Your memory is ${agent.memoryPath}. Wait for a specific research or design request before starting work.`,
    ].filter(Boolean).join("\n\n") : [
      preface,
      `You are the ${agent.label} for this project: a standing role, not a one-off task. Use the \`${agent.skill}\` skill now; it is your charter.`,
      `Your rolling memory is ${agent.memoryPath}. Read it first if it exists; create it if it does not. Keep it current as you work: it is the only thing that survives when this thread is replaced.`,
      await this.memoryLengthNote(projectId, agent.memoryPath),
      "Send your full answer to the founder’s discussion with factory_reply_to_discussion and the supplied delivery ID. Use an Inbox item's ID for an answer that needs a discussion. If posting fails, tell them in the current turn. Keep internal agent messages private.",
      `Ask the founder only with factory_ask_founder, never with your own interactive question or approval prompt: that blocks this thread and every message sent to you until they answer (the Architect's queue held sixteen messages behind one such question on 23 November 2026). Never ask them a question in a chat reply either: with many threads open they lose them (30 November 2026).`,
      `You run in the project's main checkout, which every standing agent shares and reads its instructions from. Never switch its branch, commit on it, or leave it dirty. Make any change in your own git worktree (\`git worktree add <path> -b <branch> origin/main\`), and remove the worktree once the change has merged.`,
      // "Wait" left a rotated Architect idle with urgent work in its handoff.
      `Say in a few lines what you understand the current state to be, then carry on with the most urgent work in your memory file without waiting.`,
    ]
      .filter((part) => part !== "")
      .join("\n\n");
    const { threadId } = await this.effects.spawn({
      projectId,
      target: { type: "main-checkout" },
      title: agent.label,
      prompt,
      role,
      binding: { kind: "agent", agentId, projectId },
      // Standing agents live on the Agents page, not pinned in the thread list.
      pinned: false,
    });
    this.store.bindThread({ threadId, itemId: null, stage: null, agentId, projectId });
    const previous = this.store.getAgent(projectId, agentId).threadId;
    if (previous !== null) this.effects.unpin(previous);
    return this.store.saveAgent({
      agentId,
      projectId,
      threadId,
      startedAt: Date.now(),
      rotating: false,
    });
  }

  private requireAgentConfig(projectId: string, agentId: string) {
    const agent = this.store.getConfig(projectId).agents[agentId];
    if (agent === undefined) throw new FactoryError(`No standing agent "${agentId}".`);
    return agent;
  }

  // -------------------------------------------------------------- messaging

  /**
   * Deliver a message between factory threads. `to` is a standing agent id
   * ("architect"), a ticket key ("APP-12", its current stage), or
   * "APP-12:build" for a specific stage's thread.
   */
  message(projectId: string, fromThreadId: string | null, to: string, text: string): Promise<string> {
    return this.exclusive(async () => {
      // A standing agent that has not been started yet is started by its
      // first message, so a scheduled check can always reach the Architect.
      const agentId = to.trim();
      if (
        this.store.getConfig(projectId).agents[agentId] !== undefined &&
        this.store.getAgent(projectId, agentId).threadId === null
      ) {
        await this.spawnAgent(projectId, agentId, "");
      }
      const target = this.resolveRecipient(projectId, to.trim());
      if (target.threadId === fromThreadId) {
        throw new FactoryError("That is this thread. Pick another recipient.");
      }
      // A side thread has no factory address, so it signs with its thread id;
      // the agent answers it by sending to that id.
      const sender =
        fromThreadId === null
          ? "the founder"
          : this.store.getBinding(fromThreadId) === null
            ? `a side thread the founder is working in (reply with factory_message to "${fromThreadId}")`
            : this.describeThread(fromThreadId);
      const message = `Message from ${sender}:\n\n${text.trim()}`;
      const paused = this.currentStage(target.threadId)?.item;
      if (paused?.pausedThread === target.threadId) {
        this.store.saveItem({ ...paused, pausedMessages: [...paused.pausedMessages, message] });
        return `Saved for ${target.label}. The stage will get it when it resumes.`;
      }
      // The owner sending its builder work is what reopens a stage: after the
      // founder's notes on a check, or follow-up work on a ticket that shipped.
      const owned = fromThreadId === null ? null : this.ownedBy(fromThreadId);
      const targetBinding = this.store.getBinding(target.threadId);
      const stageId = owned !== null && targetBinding?.itemId === owned.id ? targetBinding.stage : null;
      const config = this.store.getConfig(projectId);
      const index = stageId === null || owned === null ? -1 : (config.pipelines[owned.pipeline] ?? []).indexOf(stageId);
      const reopen =
        owned !== null &&
        stageId !== null &&
        index !== -1 &&
        owned.threads[stageId] === target.threadId &&
        config.stages[stageId]?.review !== true &&
        (owned.status === "done" || owned.consult?.check === true);
      await this.effects.send(
        target.threadId,
        `${message}${reopen ? `\n\n${owned.key} is back in your stage. When this is done and verified, call factory_stage_done again, with an updated founder_check if the change is to the UI or the founder flagged this ticket for review.` : ""}`,
        fromThreadId ?? undefined,
      );
      if (reopen) {
        this.closeEntriesFor(owned.id);
        this.store.saveItem({
          ...owned,
          status: "running",
          stageIndex: index,
          consult: null,
          nudged: false, stallOwnerSent: false, waitingNote: null, waitingSince: null, background: null, pr: null, resumePending: false,
          reworked: true,
          // Rework before it ships keeps their approval (a new, different check
          // asks them again); follow-up work on a shipped ticket is new to them.
          founderCheck: owned.founderCheck === null || owned.status !== "done" ? owned.founderCheck : { ...owned.founderCheck, approved: false },
        });
        this.effects.changed();
        return `Delivered to ${target.label}. ${owned.key} is back in that stage.`;
      }
      // The owner answering is what puts a waiting stage back to work.
      const waiting = this.currentStage(target.threadId);
      if (waiting !== null && WITH_OWNER.has(waiting.item.status)) {
        this.store.saveItem({ ...waiting.item, status: "running", consult: null, nudged: false, stallOwnerSent: false, waitingNote: null, waitingSince: null });
        this.effects.changed();
      }
      // A message alone may be a question, so it never moves a ticket that is
      // past this stage; say how to, since one ticket's owner thought it had.
      if (owned !== null && stageId !== null && index !== -1 && index < owned.stageIndex && config.stages[stageId]?.review !== true && !CLOSED.has(owned.status)) {
        return `Delivered to ${target.label}. ${owned.key} stays in its current stage. If you are sending work back, also run: bb solo-factor return ${owned.key} --stage ${stageId}`;
      }
      return `Delivered to ${target.label}.`;
    });
  }

  /**
   * One message to every ticket thread that is working now, ship included,
   * and with `agents` every started standing agent too. When the founder
   * replaced the no-Claude rule once, one ticket's ship stage sat 131
   * minutes on the old one because nothing told it (Architect retro).
   */
  broadcast(projectId: string, fromThreadId: string | null, text: string, options: { agents?: boolean } = {}): Promise<string> {
    return this.exclusive(async () => {
      const body = text.trim();
      if (body === "") throw new FactoryError("Say what to broadcast.");
      const sender = fromThreadId === null ? "the founder" : this.describeThread(fromThreadId);
      const targets = new Map<string, string>();
      for (const item of this.store.listItems(projectId)) {
        if (CLOSED.has(item.status) || item.status === "queued") continue;
        const stageId = currentStageId(this.store, item);
        const threadId = item.threads[stageId ?? ""];
        if (threadId !== undefined && threadId !== fromThreadId) targets.set(threadId, `${item.key}${stageId ? ` ${stageId}` : ""}`);
      }
      if (options.agents === true) {
        const config = this.store.getConfig(projectId);
        for (const [agentId, agent] of Object.entries(config.agents)) {
          const threadId = this.store.getAgent(projectId, agentId).threadId;
          if (threadId !== null && threadId !== fromThreadId) targets.set(threadId, agent.label);
        }
      }
      if (targets.size === 0) return "No running stage to tell.";
      const message = `Broadcast from ${sender} to every running stage${options.agents === true ? " and standing agent" : ""}:\n\n${body}\n\nIf this changes a rule your stage is following, apply it from now on.`;
      const failed: string[] = [];
      for (const [threadId, label] of targets) {
        try {
          await this.effects.send(threadId, message, fromThreadId ?? undefined);
        } catch {
          failed.push(label);
        }
      }
      const sent = [...targets.values()].filter((label) => !failed.includes(label));
      return `Told ${sent.length}: ${sent.join(", ")}.${failed.length > 0 ? ` Could not reach: ${failed.join(", ")}.` : ""}`;
    });
  }

  private resolveRecipient(projectId: string, to: string): { threadId: string; label: string } {
    const config = this.store.getConfig(projectId);
    // A side thread, addressed by the id it signed its message with. A thread
    // the factory runs is addressed by its agent or ticket instead.
    if (/^thr_[a-z0-9]+$/.test(to)) {
      const binding = this.store.getBinding(to);
      if (binding !== null && binding.projectId !== projectId) throw new FactoryError(`${to} belongs to another project.`);
      return { threadId: to, label: to };
    }
    if (config.agents[to] !== undefined) {
      const state = this.store.getAgent(projectId, to);
      if (state.threadId === null) {
        throw new FactoryError(`${config.agents[to].label} has not been started yet.`);
      }
      return { threadId: state.threadId, label: config.agents[to].label };
    }
    const [key = "", stage] = to.split(":");
    const item = this.store.findItemByKey(projectId, key);
    if (item === null) {
      throw new FactoryError(
        `No recipient "${to}". Use a standing agent (${Object.keys(config.agents).join(", ")}), a ticket key, or KEY:stage.`,
      );
    }
    const stageId = stage ?? config.pipelines[item.pipeline]?.[item.stageIndex] ?? "";
    const threadId = item.threads[stageId];
    if (threadId === undefined) {
      throw new FactoryError(`${item.key} has no "${stageId}" thread. Threads: ${Object.keys(item.threads).join(", ") || "none"}.`);
    }
    return { threadId, label: `${item.key} ${stageId}` };
  }

  /**
   * The name a ticket's Activity shows for a caller: a standing agent's label,
   * "Issue owner" or a stage's label, with the ticket key when the caller
   * works on another ticket. A thread outside the factory is "Agent".
   */
  actorName(threadId: string | null | undefined, ticketKey?: string): string {
    if (threadId === null || threadId === undefined) return "Founder";
    const binding = this.store.getBinding(threadId);
    if (binding === null) return "Agent";
    const config = this.store.getConfig(binding.projectId);
    if (binding.agentId !== null) return config.agents[binding.agentId]?.label ?? binding.agentId;
    const item = binding.itemId === null ? null : this.store.getItem(binding.itemId);
    const owner = item !== null && this.ownerThread(item) === threadId && config.stages[binding.stage ?? ""]?.review !== false;
    const name = owner ? "Issue owner" : (config.stages[binding.stage ?? ""]?.label ?? binding.stage ?? "Stage");
    return item === null || item.key.toUpperCase() === ticketKey?.toUpperCase() ? name : `${name} (${item.key})`;
  }

  describeThread(threadId: string): string {
    const binding = this.store.getBinding(threadId);
    if (binding === null) return "a thread outside the factory";
    const config = this.store.getConfig(binding.projectId);
    if (binding.agentId !== null) return config.agents[binding.agentId]?.label ?? binding.agentId;
    const item = binding.itemId === null ? null : this.store.getItem(binding.itemId);
    if (item !== null && this.ownerThread(item) === threadId && config.stages[binding.stage ?? ""]?.review !== false) {
      return `the issue owner for ${item.key}`;
    }
    const stage = binding.stage ?? "";
    return `${config.stages[stage]?.label ?? stage} for ${item?.key ?? "a ticket"}`;
  }

  // ---------------------------------------------------------------- helpers

  private async fail(item: Item, reason: string, threadId: string | null): Promise<Item> {
    const saved = this.store.saveItem({
      ...item, status: "failed", working: false, waitingNote: null, waitingSince: null,
    });
    const stageId = currentStageId(this.store, item) ?? "stage";
    const title = this.store.getConfig(item.projectId).stages[stageId]?.label ?? stageId;
    const recovery = threadId === null
      ? `Use bb solo-factor restart ${item.key} once the cause is resolved.`
      : `Inspect thread ${threadId}. Use bb thread retry ${threadId} when the same turn can safely resume, or bb solo-factor restart ${item.key} if the session is gone.`;
    const report = `${title} stopped for ${item.key} (${item.title}).

${reason.slice(0, 2000)}

${recovery}`;
    try {
      const existing = this.store.getAgent(item.projectId, "architect").threadId;
      if (existing === null) {
        await this.spawnAgent(item.projectId, "architect", report);
      } else {
        const reset = this.store.getQuotaWait(existing)?.resetsAt;
        // Let BB dispatch the Architect's interrupted turn before this report.
        await this.effects.send(existing, report, threadId ?? undefined, [], reset == null ? undefined : reset + 60_000);
      }
    } catch (error) {
      this.effects.log(`Could not deliver a stage failure to the Architect: ${messageOf(error)}
${report}`);
    }
    return saved;
  }

  private openEntry(input: {
    item: Item | null;
    threadId: string;
    projectId?: string;
    kind: InboxKind;
    from: string;
    question: string;
    context?: string;
    options?: string[];
    recommendation?: string;
  }): InboxEntry {
    const entry = this.store.saveInbox({
      id: newId("inb"),
      projectId: input.item?.projectId ?? input.projectId ?? "",
      threadId: input.threadId,
      itemId: input.item?.id ?? null,
      from: input.from,
      kind: input.kind,
      question: input.question.trim(),
      context: (input.context ?? "").trim(),
      options: input.options ?? [],
      recommendation: (input.recommendation ?? "").trim(),
      status: "open",
      answer: "",
      createdAt: Date.now(),
      resolvedAt: null,
    });
    // An FYI waits for them to look; it does not buzz their phone.
    if (entry.kind !== "fyi") this.effects.notify(`Factory: ${entry.from}`, entry.question, entry.threadId);
    return entry;
  }

  /** Close what is open for a ticket; used when the ticket itself moves on. */
  /**
   * Close a ticket's open entries. The issue owner's own questions to the
   * founder stay open unless the ticket itself is ending: a stage reporting
   * (or stalling) is not their answer. One owner asked "fix first or ship
   * now?" and a builder's report 41 seconds later dismissed it unseen
   *.
   */
  private closeEntriesFor(itemId: string, options: { all?: boolean } = {}): void {
    const item = this.store.getItem(itemId);
    const owner = item === null ? null : this.ownerThread(item);
    for (const entry of this.store.listInbox({ status: "open" })) {
      if (entry.itemId !== itemId) continue;
      if (!options.all && owner !== null && entry.threadId === owner && OWNER_QUESTIONS.has(entry.kind)) continue;
      this.store.saveInbox({ ...entry, status: "dismissed", resolvedAt: Date.now() });
      // The ticket moved on without their tap on the check: their test is over all the same.
      if (entry.kind === "check") this.checkClosed(entry, "returned");
    }
  }

  /** The founder replied about this ticket: put it back with whoever acts next. */
  private resumeIfClear(itemId: string | null): void {
    if (itemId === null) return;
    const item = this.store.getItem(itemId);
    if (item === null || item.status !== "needs-founder") return;
    const stillOpen = this.store
      .listInbox({ status: "open" })
      .some((entry) => entry.itemId === itemId);
    if (stillOpen) return;
    // A stage that was waiting on the owner still is: the owner now has the
    // founder's answer and has to pass it on.
    if (item.consult !== null) this.store.saveItem({ ...item, status: "with-owner", consult: { ...item.consult, nudged: false } });
    else this.store.saveItem({ ...item, status: "running", nudged: false, stallOwnerSent: false, waitingNote: null, waitingSince: null });
  }

  /** The stage that wrote the work now held for the founder: the last one that is not a review. */
  private authorOf(item: Item): { author: number; authorStage: string } {
    const config = this.store.getConfig(item.projectId);
    const stages = config.pipelines[item.pipeline] ?? [];
    let author = Math.min(item.stageIndex, stages.length - 1);
    while (author > 0 && (config.stages[stages[author]!]?.review === true || item.threads[stages[author]!] === undefined)) author -= 1;
    return { author, authorStage: stages[author] ?? "" };
  }

  /**
   * An owner whose thread started before owners existed has never been told
   * what it is: it answers the founder in chat and never uses their inbox. The
   * first time they write to such a thread, it is given the owner's charter.
   */
  unbriefedOwner(threadId: string): boolean {
    const item = this.ownedBy(threadId);
    return item !== null && !item.ownerBriefed && item.status !== "archived" && item.status !== "cancelled";
  }

  briefOwner(threadId: string): Promise<void> {
    return this.exclusive(async () => {
      const item = this.ownedBy(threadId);
      if (item === null || item.ownerBriefed) return;
      this.store.saveItem({ ...item, ownerBriefed: true });
      await this.effects.send(
        threadId,
        `A note from the factory, to go with what the founder just wrote: this thread is the issue owner for ${item.key}, and that changes how you answer them.\n\n${ownerProtocol(item)}\n\nIf their message means follow-up work under a ticket of its own, use factory_follow_up: it keeps this workspace and this thread, and renames the workspace. Do not queue a new ticket or start a workspace for a continuation.`,
      );
    });
  }

  /**
   * Bring threads and workspaces started under older naming in line: each
   * thread titled with its role, each workspace named for its ticket.
   */
  retitle(projectId: string): Promise<string[]> {
    return this.exclusive(async () => {
      const config = this.store.getConfig(projectId);
      const report: string[] = [];
      for (const [agentId, agent] of Object.entries(config.agents)) {
        const threadId = this.store.getAgent(projectId, agentId).threadId;
        if (threadId === null) continue;
        this.effects.titleThread(threadId, agent.label);
        report.push(`${agent.label}: its thread`);
      }
      for (const item of this.store.listItems(projectId)) {
        if (item.status === "archived" || item.status === "cancelled") continue;
        const owner = this.ownerThread(item);
        for (const [stageId, threadId] of Object.entries(item.threads)) {
          const stage = config.stages[stageId];
          if (stage !== undefined) this.effects.titleThread(threadId, threadTitle(stage));
        }
        if (item.ownerThreadId !== null) this.effects.titleThread(item.ownerThreadId, OWNER_TITLE);
        const first = owner ?? Object.values(item.threads)[0];
        if (first !== undefined) this.effects.nameWorkspaceOf(first, item.key);
        if (first !== undefined) report.push(`${item.key}: ${Object.keys(item.threads).length + (item.ownerThreadId === null ? 0 : 1)} threads`);
      }
      return report;
    });
  }

  /** Whether this thread has something open in the inbox that a reply from the founder would answer. */
  awaitingFounder(threadId: string): boolean {
    return this.store.listInbox({ status: "open", threadId }).some((entry) => REPLIABLE.has(entry.kind));
  }

  /**
   * The founder wrote in a thread themselves. If it had put one thing in their
   * inbox, that closes without a second reply. With several open, nothing says
   * which they meant, so all stay (one ticket lost two questions).
   * A message that carries a reply pill never comes here: it answers the
   * pill's question and only that one.
   */
  onFounderMessage(threadId: string, at = Date.now()): Promise<void> {
    return this.exclusive(async () => {
      this.founderSpokeAt.set(threadId, at);
      const owned = this.ownedBy(threadId);
      // A standing agent does many things at once: their message there may be
      // about something else, so it closes nothing. They answer a question
      // with its Reply button, or the agent closes it.
      if (this.store.getBinding(threadId)?.agentId != null) return;
      let changed = false;
      const open = this.store.listInbox({ status: "open", threadId }).filter((entry) => REPLIABLE.has(entry.kind) && entry.createdAt <= at);
      for (const entry of open.length === 1 ? open : []) {
        // Notes on a check are the owner's to act on; elsewhere the entry stays.
        if (entry.kind === "check" && owned === null) continue;
        this.store.saveInbox({ ...entry, status: "closed", resolvedAt: Date.now() });
        if (entry.kind === "check" && owned !== null) {
          this.store.saveItem({ ...owned, status: "with-owner", consult: { threadId, nudged: false, check: true }, founderCheck: returnedCheck(owned) });
          this.checkClosed(entry, "returned");
        } else {
          this.resumeIfClear(entry.itemId);
        }
        changed = true;
      }
      if (changed) this.effects.changed();
    });
  }

  private currentStage(threadId: string): { item: Item; stageId: string } | null {
    const binding = this.store.getBinding(threadId);
    if (binding === null || binding.itemId === null || binding.stage === null) return null;
    const item = this.store.getItem(binding.itemId);
    if (item === null) return null;
    if (currentStageId(this.store, item) !== binding.stage) return null;
    if (item.threads[binding.stage] !== threadId) return null;
    return { item, stageId: binding.stage };
  }

  private requireCurrentStage(threadId: string): { item: Item; stageId: string } {
    const binding = this.store.getBinding(threadId);
    if (binding === null || binding.itemId === null) {
      throw new FactoryError("This thread is not running a factory stage.");
    }
    const current = this.currentStage(threadId);
    if (current === null) {
      const item = this.store.getItem(binding.itemId);
      throw new FactoryError(
        `This thread's stage (${binding.stage}) is not the current stage of ${item?.key ?? "its ticket"}; nothing was recorded.`,
      );
    }
    if (CLOSED.has(current.item.status) || current.item.status === "queued") {
      throw new FactoryError(`${current.item.key} is ${current.item.status}; nothing was recorded.`);
    }
    return current;
  }

  private requireItem(id: string): Item {
    const item = this.store.getItem(id);
    if (item === null) throw new FactoryError(`No ticket with id ${id}.`);
    return item;
  }

  private requireOpenEntry(id: string): InboxEntry {
    const entry = this.store.getInbox(id);
    if (entry === null) throw new FactoryError(`No inbox entry with id ${id}.`);
    if (entry.status !== "open") throw new FactoryError("That inbox entry is already resolved.");
    return entry;
  }
}

function currentStageId(store: FactoryStore, item: Item): string | undefined {
  return store.getConfig(item.projectId).pipelines[item.pipeline]?.[item.stageIndex];
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const OWNER_TITLE = "Issue owner";

/** What a stage's thread is called: its role, never the ticket. */
function threadTitle(stage: { label: string; owner: boolean; review: boolean }): string {
  return stage.owner && stage.review ? OWNER_TITLE : stage.label;
}

function withNote(item: Item, text: string): string {
  return item.ownerNote === "" ? text : `${text}\n\nYour ticket note for ${item.key}:\n${item.ownerNote}`;
}

function ridersText(item: Item): string {
  if (item.riders.length === 0) return "";
  return [
    `Small bugs ride with this ticket. Each is fixed in this same workspace and branch, as its own commit, and is reviewed and shipped with the ticket: no plan, branch or CI run of its own. Whatever your stage does for ${item.key}, cover these too:`,
    ...item.riders.map((rider) => `- ${rider.key}: ${rider.title}${rider.brief === "" ? "" : ` — ${rider.brief}`}`),
  ].join("\n");
}

function checkNotes(item: Item, authorStage: string, text: string | null): string {
  const notes = text === null ? ". Their notes are this message." : `:\n\n${text}\n\n`;
  return `The founder tried ${item.key} and wants changes before it ships${notes}${text === null ? " " : ""}You own this ticket. Decide what should change and plan it, then send the builder the work with factory_message (to: "${item.key}:${authorStage}"): the ticket goes back to that stage when you do. If nothing should change, call factory_stage_done with outcome "complete" and say why; their check goes back to them.`;
}

/** What an issue owner is, for the prompt of the thread that becomes one. */
export function ownerProtocol(item: Item): string {
  return [
    `You are the issue owner for ${item.key} until it ships. Use the \`factory-issue-owner\` skill; it is your charter. In short:`,
    `- This thread is the founder's one place to talk about ${item.key}. It is the only thread that can reach their inbox for this ticket; write to them with factory_ask_founder, in plain words, and only what they must decide or do.`,
    `- The builder, the code reviewer and the shipper bring their questions and blockers here. Answer with factory_message (to: "${item.key}:<stage>").`,
    `- When the founder gives feedback, decide what should change, then send the builder the work with factory_message. Do not write the code yourself.`,
    `- Keep a short ticket note with factory_ticket_note: what the founder decided, what is open, where the work stands. This thread will run long, and the note is what survives.`,
    `- The factory starts each stage and a separate code reviewer. Do not start them yourself.`,
  ].join("\n");
}

/** Appended to every stage prompt: how a worker reports back. */
export function stageProtocol(item: Item, stageLabel: string, review: boolean, owner = false, last = false): string {
  const lines = [
    `---`,
    `You are the "${stageLabel}" stage for ${item.key} in the software factory (lane "${item.lane}"). No one is watching this thread, so report through the factory tools:`,
    // The last stage of a pipeline has nothing after it to merge its work: one ticket's
    // Fix stage reported "ready for the Ship stage" and finished unmerged.
    last
      ? `- This is the last stage: nothing runs after it, so the work must be merged before you report. Call factory_stage_done with outcome "complete" only once it is merged, and name the pull request (for example "PR #1234") in the summary.`
      : `- When this stage is completely finished, call factory_stage_done with outcome "complete" and a handoff summary the next stage can act on without reading this thread.`,
    review
      ? `- If the author must change something you cannot land yourself, call factory_stage_done with outcome "changes_requested" and the findings. They go to the author's thread.`
      : `- If a reviewer sends findings to this thread later, address them and call factory_stage_done again.`,
    // Two ship stages that started after their
    // approval read an earlier handoff, asked them to test again and voided it.
    item.founderCheck?.approved === true
      ? `- The founder has already tried ${item.key} and approved its check. Never ask them to try it again or reopen their check; any handoff that says their check is still the remaining gate was written before they approved.`
      : "",
    `- Pass founder_check when you call factory_stage_done only if this ticket changes a screen's layout or components, or the founder asked to review this ticket before release (its brief, ticket note or tracker ticket says so). Behaviour-only changes (backend, prompts, data, tooling) and new or reworded text on an existing screen ship without it. With founder_check, it ships only after the founder has tried it. Fill its fields plainly, for a founder who has not thought about this ticket in days: before (what the user saw), why (why it was changed), now (what the user sees instead) and before_after (the side-by-side image). Most checks are screenshots alone (kind "screenshots", the default). Set kind "phone" only for a significant change to how something works (onboarding, for example) or a large UI change, and then add account (a test account and its password, one that exists or one you seeded; set up any data the steps need yourself and do not describe that work) and steps (short bullet steps saying what to do and what they should see). Nothing else: no list of what you verified, no fixes you made, no commit ids, no tool names.`,
    owner
      ? `- If only the founder can decide something, call factory_ask_founder with the situation, the options, and your recommendation, then end your turn. The answer arrives here as a message.`
      : `- If you think only the founder can decide something, call factory_ask_founder with the situation, the options, and your recommendation, then end your turn. It goes to this ticket's issue owner, who either answers it or takes it to the founder. The answer arrives here as a message.`,
    owner
      ? ""
      : `- If a question, a blocker or a problem with the plan needs someone who holds the plan, call factory_ask_owner with the full handoff. It goes to this ticket's issue owner, the agent that reviewed its plan; its answer arrives here as a message, and you may go back and forth as often as needed.`,
    `- If you cannot proceed for any other reason, call factory_stage_done with outcome "blocked" and say why.`,
    `- To talk to another agent, call factory_message.`,
    // one ticket's fix stage typed /ship, Claude Code's founder-only built-in, and stalled five hours.
    `- The project's skills named here (ship, review-code, execute-plan and the rest) are files: .agents/skills/<name>/SKILL.md in your workspace. If loading one by name fails, read that file and follow it. Never type a slash command such as /ship or /review: those are the founder's own commands and refuse to run for you.`,
    `- For a long command (a live QA run, a deploy, waiting on CI), call factory_background with the command instead of running it in the background yourself: a job you start yourself stops when your turn ends, and nothing wakes you. The factory runs it in a terminal that keeps going and messages you when it exits. Short commands, run in the foreground as usual.`,
    last ? `Do not launch your own reviewer.` : `Do not start the next stage yourself and do not launch your own reviewer: the factory does both.`,
    `Nobody reads this thread while it runs, so after reporting, end your turn with one line and nothing more: what you did, how many changes you made, and where it went. For example "Plan reviewed, 3 changes, sent to a tier 2 builder." Put everything the next stage needs in the factory_stage_done summary, not in chat. This replaces any longer closing format your project's instructions ask for.`,
  ].filter((line) => line !== "");
  return owner && review ? `${lines.join("\n")}\n\n${ownerProtocol(item)}` : lines.join("\n");
}
