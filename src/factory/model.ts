// Shared shapes for the factory. Server and app both import from here; the app
// imports types only, so nothing in this file may touch Node APIs.
import { z } from "zod";
import { activeRole } from "./roles.js";

/** Which model plays a role. Empty strings mean "use the project's default". */
export const roleSchema = z.object({
  label: z.string().min(1).max(60),
  providerId: z.string().max(80).default(""),
  model: z.string().max(120).default(""),
  reasoningLevel: z.string().max(40).default(""),
  permissionMode: z.enum(["", "accept-edits", "auto", "full"]).default(""),
  /**
   * Where this role's work goes when its model hits a usage limit: a model,
   * on this provider or (when `fallbackProviderId` is set) another one. An
   * empty model means no fallback: the limit lands in the founder's inbox.
   */
  fallbackProviderId: z.string().max(80).default(""),
  fallbackModel: z.string().max(120).default(""),
  fallbackReasoningLevel: z.string().max(40).default(""),
  /** What to do after the configured model choices are exhausted. */
  waitForReset: z.boolean().default(false),
  /**
   * The founder runs this role on its second model (the fallback fields), and
   * the first becomes its backup. They move roles between two accounts to save
   * one's usage for the agents that need it most.
   */
  useModel2: z.boolean().default(false),
});
export type Role = z.infer<typeof roleSchema>;
export { activeRole, roleOnProvider } from "./roles.js";


/** One step of a pipeline. `prompt` supports {key} {title} {brief} {previous} {lane}. */
export const stageSchema = z.object({
  label: z.string().min(1).max(60),
  role: z.string().min(1),
  prompt: z.string().min(1).max(8000),
  /** This stage does not start until the founder approves a recorded check. */
  founderGate: z.boolean().default(false),
  /** A review stage sends requested changes back to the stage before it. */
  review: z.boolean().default(false),
  /**
   * The thread that runs this stage owns the ticket from then on: it is the
   * only thread that may put the ticket in front of the founder, and every
   * other stage brings its questions to it.
   */
  owner: z.boolean().default(false),
  /**
   * Roles for tickets whose plan declares an implementer tier, keyed "1".."3";
   * "ui:1" and "ui:2" are the UI builder's (a UI plan has no tier 3).
   * A ticket with no tier, or a tier not listed, uses `role`.
   */
  tierRoles: z.record(z.string(), z.string()).default({}),
});
export type Stage = z.infer<typeof stageSchema>;

/** A long-lived agent with a fixed job, pinned in the project's main checkout. */
export const standingAgentSchema = z.object({
  label: z.string().min(1).max(60),
  role: z.string().min(1),
  /** The plugin skill that holds this agent's charter. */
  skill: z.string().min(1),
  /** Repo-relative file the agent keeps as its rolling memory. */
  memoryPath: z.string().min(1).max(300),
});
export type StandingAgent = z.infer<typeof standingAgentSchema>;

export const configSchema = z.object({
  roles: z.record(z.string(), roleSchema),
  stages: z.record(z.string(), stageSchema),
  pipelines: z.record(z.string(), z.array(z.string()).min(1)),
  defaultPipeline: z.string().min(1),
  /** Tickets being worked at once, across all lanes. */
  maxActiveItems: z.number().int().min(1).max(64),
  /**
   * A backstop on stages with a working agent at once. The real limit is
   * measured memory (`minFreeMemoryPercent`): the fixed six is retired.
   */
  maxRunningStages: z.number().int().min(1).max(64).default(16),
  /** A new stage starts only while the machine reports at least this much memory free. Read with macOS's memory_pressure; where that is unavailable the reading is empty and this limit does not apply. */
  minFreeMemoryPercent: z.number().int().min(0).max(90).default(20),
  /**
   * Every Factory agent runs in Full access: no permission checks on its
   * commands (founder: "I have always used the yolo mode").
   * Overrides each role's own permission, and reaches running threads on
   * their next message.
   */
  fullAccess: z.boolean().default(false),
  /** Most tickets a named lane may have working at once (founder: Checkout chat at 2 to spare memory). Lanes not named have no limit. */
  laneLimits: z.record(z.string(), z.number().int().min(1).max(64)).default({}),
  agents: z.record(z.string(), standingAgentSchema),
  /** The founder's order for the standing agents in the Agents list. */
  agentOrder: z.array(z.string()).default([]),
  /**
   * A command run in the project's checkout with open ticket keys as
   * arguments. It prints JSON mapping each key to "open", "done" or
   * "cancelled" in the tracker. Empty: the factory never asks.
   */
  trackerStatesCommand: z.string().max(500).default(""),
  /**
   * Run in the project's checkout when the founder approves a phone check,
   * with `--checkout <ticket worktree> --since <ISO time the check was posted>
   * --key <KEY>`. Exit 3 refuses the approval and its output is shown to them
   * (dev was running another branch's server code while they tested); any other
   * failure approves anyway, with a log line. Empty: approvals are not checked.
   */
  checkVerifyCommand: z.string().max(500).default(""),
  /**
   * Run in the project's checkout when a founder check closes, approved or
   * sent back with notes, with `--checkout <ticket worktree> --key <KEY>
   * --outcome approved|returned`. Its result is only logged. The founder's
   * test is over, so a project can give back what their test held, such as dev
   * server functions. Empty: nothing runs.
   */
  checkDoneCommand: z.string().max(500).default(""),
  /**
   * Run every minute in the project's checkout. Each line it prints is sent to
   * the Architect once (a line it printed in the last hour is not sent again),
   * so a stall nobody is watching gets seen (a shared turn that froze with
   * nothing holding it and many waiting, say). Empty: nothing runs.
   */
  watchCommand: z.string().max(500).default(""),
  /**
   * A standing agent whose context has grown past this many tokens is rotated
   * when it next goes idle: it writes its memory file, and a fresh thread takes
   * over. 0, the default, turns it off: at 200k it moved the founder to a new
   * chat several times in an evening and saved nothing, because the provider
   * already compacts a long chat in place.
   */
  rotateAgentsAtTokens: z.number().int().min(0).max(2_000_000).default(0),
  /**
   * A model pinned for one ticket's stage, by ticket key then stage id: the
   * whole role that stage runs with instead of the tier's. The founder asked
   * for one experiment's build on a named model.
   */
  ticketRoles: z.record(z.string(), z.record(z.string(), roleSchema)).default({}),
  /**
   * Run in the project's checkout with a ticket key as its argument when the
   * founder opens a shipped ticket's change note; its first line is shown there
   * (what the ticket cost to build and test, for example). Empty: nothing.
   */
  ticketCostCommand: z.string().max(500).default(""),
  /**
   * Prints the fixes made by hand to users' own data, for the Performance
   * page: `YYYY-MM-DD<tab>what` a line. Empty: the page leaves that chart out.
   */
  fixesCommand: z.string().max(500).default(""),
  /** Prints what test runs' AI calls cost per day, for the Performance page (`parseQaSpend`). */
  qaSpendCommand: z.string().max(500).default(""),
  /**
   * macOS: when memory is short, quit an idle Docker Desktop (and stop a local
   * Supabase test database nobody has used for 30 minutes) before pausing a
   * stage. Off by default, because it closes an app the founder may be using.
   */
  quitIdleDocker: z.boolean().default(false),
  /**
   * The project's tickets folder (one folder per ticket, `ticket.md` inside),
   * usually `<planning vault>/Tickets`. Empty: no ticket tools or pages.
   */
  ticketsPath: z.string().max(500).default(""),
  /**
   * Commits and publishes ticket files: run in the vault's root as
   * `<command> -m <message> -- <vault-relative paths…>`. Empty: files are
   * written and left uncommitted.
   */
  vaultSyncCommand: z.string().max(500).default(""),
  /**
   * The backlog's categories, left to right: a ticket in
   * the backlog has one (stored as its `shelf`). Ids are short lowercase words.
   */
  backlogCategories: z
    .array(z.object({ id: z.string().regex(/^[a-z][a-z0-9-]{0,30}$/), label: z.string().trim().min(1).max(40) }))
    .max(8)
    .default([
      { id: "ideas", label: "Ideas" },
      { id: "product", label: "Product backlog" },
      { id: "bugs", label: "Bugs & tech debt" },
    ]),
  /** Prefix for new ticket keys ("APP"). Empty: the prefix existing tickets use. */
  ticketKeyPrefix: z.string().max(12).default(""),
});
export type Config = z.infer<typeof configSchema>;

export const ITEM_STATUSES = [
  "queued",
  "running",
  "needs-founder",
  "with-owner",
  // Saved by earlier versions; both mean what "with-owner" means now.
  "with-planner",
  "triage",
  "returned",
  "stalled",
  "failed",
  "done",
  "archived",
  "cancelled",
] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];

export const attachmentSchema = z.object({
  type: z.enum(["localFile", "localImage"]),
  path: z.string().min(1),
  name: z.string().min(1),
  mimeType: z.string().optional(),
  sizeBytes: z.number().optional(),
  sourceProjectId: z.string().optional(),
});
export type Attachment = z.infer<typeof attachmentSchema>;

export const itemSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  key: z.string(),
  title: z.string(),
  brief: z.string(),
  lane: z.string(),
  position: z.number(),
  pipeline: z.string(),
  /** The plan's implementer tier (1 to 3), when it declares one. */
  tier: z.number().int().min(1).max(3).nullable().default(null),
  /** Which builder the plan names: UI work runs on the UI builder roles. */
  builder: z.enum(["ui", "fullstack"]).nullable().default(null),
  /**
   * Tickets this one must wait for (a dependency, or another lane's ticket on
   * the same files), as the schedule says; replaced on every sync. A queued
   * ticket with any never starts.
   */
  waitingOn: z.array(z.string()).default([]),
  stageIndex: z.number().int(),
  status: z.enum(ITEM_STATUSES),
  environmentId: z.string().nullable(),
  /** stage id -> thread id of the latest thread that ran it. */
  threads: z.record(z.string(), z.string()),
  /** Review stages already passed once; skipped when the author finishes fixes. */
  passedReviews: z.array(z.string()),
  lastSummary: z.string(),
  /** The stage's thread is in a turn right now (drives the activity mark). */
  working: z.boolean().default(false),
  /** Parked by the founder ("Later"): shown in its lane, never started. */
  parked: z.boolean().default(false),
  /** What the founder must try before this ships, and whether they approved it. */
  /** Reopened for rework after review (founder notes or follow-up): its next report runs the review again. */
  reworked: z.boolean().default(false),
  founderCheck: z
    .object({
      text: z.string(),
      approved: z.boolean(),
      /** They sent notes on it: the next report must replace it or withdraw it. */
      returned: z.boolean().default(false),
      /** The test account they sign in with ("email / password"); the project's Run script signs the dev build into it. */
      account: z.string().default(""),
      /** Before/after renders of the changed screens, shown above the steps. */
      screenshots: z.array(attachmentSchema).default([]),
    })
    .nullable()
    .default(null),
  /**
   * What changed, for the founder to read after it ships: written by the
   * ticket's final review stage (founder, 22 November 2026).
   */
  changeNote: z
    .object({ before: z.string(), after: z.string(), why: z.string(), by: z.string(), at: z.number() })
    .nullable()
    .default(null),
  /**
   * The issue owner's thread, when the ticket is waiting on it, and whether it
   * was reminded. `check` marks the founder's notes on a held check: the owner
   * decides what happens to them.
   */
  consult: z.object({ threadId: z.string(), nudged: z.boolean(), check: z.boolean().default(false) }).nullable().default(null),
  /** An owner started outside the pipeline, for a ticket whose plan was reviewed elsewhere. */
  ownerThreadId: z.string().nullable().default(null),
  /** What the owner must not forget. It is sent back with everything the factory hands it. */
  ownerNote: z.string().default(""),
  /** Small bugs built, reviewed and shipped with this ticket, in its workspace. */
  riders: z.array(z.object({ key: z.string(), title: z.string(), brief: z.string() })).default([]),
  /** Thread that queued this ticket; review findings with no author stage go here. */
  originThreadId: z.string().nullable(),
  /** The owner's thread has been told it is the owner. False for threads that predate owners. */
  ownerBriefed: z.boolean().default(false),
  nudged: z.boolean(),
  /** The current stage said it is waiting on another agent; quiet is not a stall until it wakes. */
  waitingNote: z.string().nullable().default(null),
  /** Started, then held for a free running slot (e.g. approved at the founder gate while six ran); it goes before new starts. */
  resumePending: z.boolean().default(false),
  /** Held by the Architect or founder (bb solo-factor hold): starts and resumes nothing until released. Unlike parked, a lanes sync does not clear it. */
  held: z.boolean().default(false),
  /** When the hold began; a hold lifts on its own. */
  heldAt: z.number().nullable().default(null),
  /** An incident or external release gate must be cleared by its operator. */
  holdUntilRelease: z.boolean().default(false),
  /** Paused mid-stage to free memory (bb solo-factor pause): this thread is told to carry on when a slot frees, instead of a fresh one starting. */
  pausedThread: z.string().nullable().default(null),
  /** Messages for the paused stage, delivered with its resume prompt. */
  pausedMessages: z.array(z.string()).default([]),
  /** When the founder last wrote in one of its threads or answered its inbox entry; it runs first until finished. Saved so a plugin update does not forget. */
  founderAt: z.number().nullable().default(null),
  /** The background command a pause ended, so the resumed thread knows to run it again. */
  pausedCommand: z.string().nullable().default(null),
  /** When the stage said it was waiting; a wait long past its stated length is checked on. */
  waitingSince: z.number().nullable().default(null),
  /** Tickets named in waitingNote that were open when the stage said it; one closing wakes the stage. */
  waitingTickets: z.array(z.string()).default([]),
  /** The pull request a finished pipeline's last report named; null when it named none (nothing merged). */
  pr: z.number().nullable().default(null),
  /** A long command the factory runs for the stage in a bb terminal, which outlives the stage's turn. */
  background: z
    .object({ terminalId: z.string(), command: z.string(), startedAt: z.number(), expectedMinutes: z.number().nullable(), overdueSent: z.boolean().default(false), queueEvents: z.string().nullable().default(null) })
    .nullable()
    .default(null),
  /** This stall went to the issue owner; if the stage stays quiet the founder hears next. */
  stallOwnerSent: z.boolean().default(false),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type Item = z.infer<typeof itemSchema>;

export const INBOX_KINDS = [
  "question",
  "interaction",
  "stalled",
  "failed",
  "blocked",
  "check",
  "test",
  "todo",
  "fyi",
] as const;
export type InboxKind = (typeof INBOX_KINDS)[number];

/** A file the founder attached to an answer, as bb's upload returned it. */

export const inboxSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  threadId: z.string(),
  itemId: z.string().nullable(),
  /** Who is asking, in plain words: "Build · APP-12" or "Orchestrator". */
  from: z.string(),
  kind: z.enum(INBOX_KINDS),
  question: z.string(),
  context: z.string(),
  options: z.array(z.string()),
  recommendation: z.string(),
  /** "closed": settled in its thread or by its agent, with no answer of the founder's stored. */
  status: z.enum(["open", "answered", "closed", "dismissed"]),
  answer: z.string(),
  createdAt: z.number(),
  resolvedAt: z.number().nullable(),
});
export type InboxEntry = z.infer<typeof inboxSchema>;

export const agentStateSchema = z.object({
  agentId: z.string(),
  projectId: z.string(),
  threadId: z.string().nullable(),
  startedAt: z.number().nullable(),
  /** The current thread has been asked to hand off and will be replaced. */
  rotating: z.boolean().default(false),
});
export type AgentState = z.infer<typeof agentStateSchema>;

/** What a thread is to the factory, kept in its plugin metadata. */
export type ThreadBinding =
  | { kind: "stage"; itemId: string; stage: string }
  | { kind: "owner"; itemId: string }
  | { kind: "agent"; agentId: string; projectId: string }
  /** A blinded assessor: reads one isolated packets folder, has no factory tools. */
  | { kind: "assessor"; projectId: string };

export function fillTemplate(
  template: string,
  values: Record<string, string>,
): string {
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(values, name)
      ? (values[name] ?? "")
      : match,
  );
}

/** The pipeline for a fix too small to plan. It rides with a planned ticket when one is coming up. */
export const SMALL_BUG_PIPELINE = "small-bug";

/** Waiting on the ticket's issue owner, under this name or an earlier one. */
export const WITH_OWNER: ReadonlySet<ItemStatus> = new Set(["with-owner", "with-planner", "triage"]);

/** The role a stage runs a ticket on: its builder kind and tier pick it. */
/** The role a ticket's stage runs with: its pin when it has one, else the tier's role. */
export function stageRole(config: Pick<Config, "roles" | "ticketRoles">, stageId: string, stage: { role: string; tierRoles: Record<string, string> }, item: { key: string; tier: number | null; builder?: "ui" | "fullstack" | null }): Role | undefined {
  const role = config.ticketRoles[item.key]?.[stageId] ?? config.roles[stageRoleId(stage, item)];
  return role === undefined ? undefined : activeRole(role);
}

export function stageRoleId(stage: { role: string; tierRoles: Record<string, string> }, item: { tier: number | null; builder?: "ui" | "fullstack" | null } | null): string {
  const tier = item?.tier ?? null;
  if (item?.builder === "ui") {
    const ui = stage.tierRoles[`ui:${tier === null ? 1 : Math.min(tier, 2)}`] ?? stage.tierRoles["ui:1"];
    if (ui !== undefined) return ui;
  }
  return stage.tierRoles[String(tier ?? "")] ?? stage.role;
}

/**
 * The Integrator's lane: its maintenance tickets are
 * real tickets with a swimlane, but the Architect's schedule does not own
 * them, so a schedule sync never cancels or moves what is queued here.
 */
export const MAINTENANCE_LANE = "Maintenance";

export { prFromReport } from "./pr.js";
