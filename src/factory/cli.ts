import { replyToDiscussion, startDiscussion } from "./conversations.js";
// `bb solo-factor …` — the same operations the Factory page and the agent tools
// use, for agents and scripts. Argument parsing is deliberately small: flags
// are `--name value`, everything else is positional.
import { readFileSync } from "node:fs";
import type { FactoryEngine } from "./engine.js";
import { FactoryError } from "./engine.js";
import type { Attachment } from "./model.js";
import { activeRole, roleOnProvider, roleSchema, stageRoleId } from "./model.js";
import type { FactoryStore } from "./store.js";
import { runTicketCommand, TICKET_USAGE } from "./ticketCli.js";
import type { TicketHub } from "./ticketHub.js";
import { TicketError } from "./ticketStore.js";

export const CLI_COMMANDS = [
  { name: "status", summary: "Show lanes, tickets and the inbox", usage: "bb solo-factor status [--project <id>] [--json]" },
  { name: "enqueue", summary: "Add a ticket to a lane", usage: "bb solo-factor enqueue <key> <title…> [--lane <name>] [--pipeline <name>] [--tier 1|2|3] [--builder ui|fullstack] [--brief <text>] [--alone]" },
  { name: "lanes", summary: "Queue many tickets at once from JSON", usage: "bb solo-factor lanes '<json>'   # {\"lanes\":[{\"name\":\"A\",\"items\":[{\"key\":\"APP-1\",\"title\":\"…\",\"pipeline\":\"planned\",\"brief\":\"…\"}]}]}" },
  { name: "sync", summary: "Make the lanes match a schedule: queue new tickets, move changed ones, drop unstarted ones no longer listed. Never reorders a lane or stops started work", usage: "bb solo-factor sync '<json>'   # same JSON as lanes; list every ticket that belongs in the factory" },
  { name: "move", summary: "Move a ticket to a lane and slot", usage: "bb solo-factor move <key> --lane <name> [--position <n>]" },
  { name: "advance", summary: "Send a ticket on to its next stage", usage: "bb solo-factor advance <key> [--summary <text>]" },
  { name: "cancel", summary: "Take a ticket out of the factory", usage: "bb solo-factor cancel <key>" },
  { name: "wait-set", summary: "Replace what a queued ticket waits on before its build; no --on clears its waits", usage: "bb solo-factor wait-set <KEY> [--on <KEY>]..." },
  { name: "return", summary: "Move a ticket back to an earlier stage's existing thread, starting nothing; its review runs again after", usage: "bb solo-factor return <KEY> --stage <stage>" },
  { name: "rereview", summary: "Send a ticket back to its last review, in a fresh thread, because its work changed after review", usage: "bb solo-factor rereview <key> [--brief <text>]" },
  { name: "archive", summary: "Archive a merged ticket's workspace and take it off the board (the Done card's Archive button)", usage: "bb solo-factor archive <key>" },
  { name: "done", summary: "Report this thread's stage (same as factory_stage_done)", usage: "bb solo-factor done --outcome complete|changes_requested|blocked --summary <text> [--founder-check <text> [--screenshot <path>]...] [--before <text> --after <text> --why <text>] [--no-founder-check <reason>] [--rereview]" },
  { name: "reopen-check", summary: "Put a ticket back at the founder gate with its check in the inbox; --void withdraws an approval that no longer counts", usage: "bb solo-factor reopen-check <KEY> [--approved | --void]" },
  { name: "check-images", summary: "Put the side-by-side before/after image on a check waiting for the founder (same as factory_check_images)", usage: "bb solo-factor check-images --before-after <path> [--screenshot <path>]… [--key <KEY>]" },
  { name: "fyi", summary: "Tell the founder something with no decision in it (Architect and Mechanic only; same as factory_tell_founder)", usage: "bb solo-factor fyi <title…> [--context <text>]" },
  { name: "ask", summary: "Ask the founder (same as factory_ask_founder)", usage: "bb solo-factor ask <question…> [--context <text>] [--option <text>]… [--recommend <text>] [--todo|--testing] [--account <text>] [--step <text>]… [--file <absolute path>]…" },
  { name: "ask-owner", summary: "Send something back to this ticket's issue owner (same as factory_ask_owner)", usage: "bb solo-factor ask-owner <handoff…>" },
  { name: "follow-up", summary: "Issue owner: continue a shipped ticket under a new one, in the same workspace (same as factory_follow_up)", usage: "bb solo-factor follow-up <key> <title…> --handoff <text>" },
  { name: "restore-title", summary: "Fill a blank lane title from its ticket", usage: "bb solo-factor restore-title <key> [--project <id>]" },
  { name: "retitle", summary: "Title every ticket thread with its role and name each workspace for its ticket", usage: "bb solo-factor retitle [--project <id>]" },
  { name: "check-waits", summary: "Nudge stages whose declared wait has run long past its stated length", usage: "bb solo-factor check-waits [--project <id>]" },
  { name: "tracker-sync", summary: "Ask the tracker about open tickets now; close those cancelled or done there", usage: "bb solo-factor tracker-sync [--project <id>]" },
  { name: "wait", summary: "Stage thread: mark the stage as waiting on another agent (same as factory_wait)", usage: "bb solo-factor wait <what you are waiting for…>" },
  { name: "note", summary: "Issue owner: replace the ticket note (same as factory_ticket_note)", usage: "bb solo-factor note <text…>" },
  { name: "start-discussion", summary: "Start a founder-facing discussion as Architect or Mechanic", usage: "bb solo-factor start-discussion --channel <id-or-name> --title <title> --file <opening-message> [--new-channel] [--thread <id>] [--image <path>]" },
  { name: "reply-to-discussion", summary: "Post a reply from the addressed Factory thread", usage: "bb solo-factor reply-to-discussion <delivery-id|--topic topic-id> --file <reply-file> [--title <title>]" },
  { name: "message", summary: "Message an agent or a ticket's thread", usage: "bb solo-factor message <agent|KEY|KEY:stage> <text…>" },
  { name: "broadcast", summary: "Tell every running ticket stage (ship included) at once, e.g. a changed rule; --agents adds the standing agents", usage: "bb solo-factor broadcast <text…> [--agents]" },
  { name: "close", summary: "Standing agent: close one of your own inbox questions once it is settled (same as factory_close_ask)", usage: "bb solo-factor close <entry-id>" },
  { name: "inbox", summary: "List open founder decisions", usage: "bb solo-factor inbox [--json]" },
  { name: "background", summary: "Stage thread: run a long command in a factory terminal that outlives your turn; you get a message when it exits (same as factory_background)", usage: "bb solo-factor background <command…> [--minutes N]" },
  { name: "assess", summary: "Get independent, blinded verdicts on a packets folder (README.md brief + packets); the factory runs the assessor, never the asker", usage: "bb solo-factor assess <packets-dir> [--provider <id> --model <id> [--effort <level>]] [--invented-packets]" },
  { name: "founder", summary: "Changes state: marks tickets as ones the founder is working with now, so they run first and are never paused for memory until finished. --off clears the mark. Not a read; use status to look", usage: "bb solo-factor founder <KEY>... [--off]" },
  { name: "hold", summary: "Pause tickets through a memory squeeze (30 min with enough memory, at most 4 hours). For an incident or release gate, --until-release keeps them held until --release", usage: "bb solo-factor hold <KEY>... [--until-release | --release]" },
  { name: "pause", summary: "Pause a running stage to free memory: stop its thread and hold the ticket; the same thread carries on when a running slot frees", usage: "bb solo-factor pause <KEY>..." },
  { name: "restart", summary: "Start a ticket's current stage (or, with --stage, an earlier one) again in a fresh thread, with an optional handoff; --owner replaces its issue owner instead", usage: "bb solo-factor restart <KEY> [--owner | --stage <stage> [--handoff <text> | --handoff-file <path>]]" },
  { name: "retry", summary: "Retry a failed stage from its inbox entry (the inbox's Retry button)", usage: "bb solo-factor retry <entry-id>" },
  { name: "approve", summary: "Approve a ticket the founder has tried, so it ships", usage: "bb solo-factor approve <entry-id> [--untested]" },
  { name: "retag", summary: "Correct an inbox entry's kind", usage: "bb solo-factor retag <entry-id> question|test|todo" },
  { name: "answer", summary: "Answer an inbox entry", usage: "bb solo-factor answer <entry-id> <text…>" },
  { name: "agent", summary: "Start, rotate, or take over as a standing agent", usage: "bb solo-factor agent start|rotate|adopt <agent-id> [--project <id>]" },
  { name: "prompt", summary: "Send a standing agent a prompt, starting it if needed (for automations)", usage: "bb solo-factor prompt <agent-id> <text…> [--project <id>]" },
  { name: "quota", summary: "Inspect quota waits or wake Claude work after a manual account switch", usage: "bb solo-factor quota status|wake-claude [--project <id>] [--json]" },
  { name: "pin", summary: "Run one ticket's stage on a named model", usage: "bb solo-factor pin <KEY> --stage <stage> [--provider <id>] [--model <id>] [--reasoning <level>] [--fallback-provider <id>] [--fallback-model <id>] [--fallback-reasoning <level>] [--when-exhausted ask|wait] | --clear [--project <id>]" },
  { name: "role", summary: "Set which model plays a role", usage: "bb solo-factor role <role> [--provider <id>] [--model <id>] [--reasoning <level>] [--permission accept-edits|auto|full] [--fallback-provider <id>] [--fallback-model <id>] [--fallback-reasoning <level>] [--when-exhausted ask|wait] [--active 1|2] [--project <id>]" },
  { name: "use-model", summary: "Run every role on its model 1, its model 2, or whichever of its models uses one provider", usage: "bb solo-factor use-model <1|2|provider> [--except <role,role>] [--project <id>]" },
  { name: "config", summary: "Print the factory configuration", usage: "bb solo-factor config [--check-verify-command <cmd>] [--max-running-stages <n>] [--min-free-memory <percent>] [--lane-limit <lane>=<n>|<lane>=none] [--backlog-category <id>=<label>|<id>=none] [--ticket-cost-command <cmd>] [--fixes-command <cmd>] [--qa-spend-command <cmd>] [--quit-idle-docker on|off] [--watch-command <cmd>] [--rotate-agents-at <tokens>] [--project <id>]" },
  { name: "ticket", summary: "The project's tickets: file, read, change, order and note them (the files in its tickets folder)", usage: "bb solo-factor ticket new|show|list|set|block|unblock|rank|note|import …   # bb solo-factor ticket help" },
  { name: "tickets-config", summary: "Set where the project's tickets live and how they are committed", usage: "bb solo-factor tickets-config [--path <tickets folder>] [--sync-command <cmd>] [--prefix <KEY prefix>] [--project <id>]" },
  { name: "tier", summary: "Record a ticket's implementer tier and builder from its plan", usage: "bb solo-factor tier <key> [--tier 1|2|3] [--builder ui|fullstack]" },
  { name: "stage", summary: "Set a stage's prompt (which skill it uses) or role", usage: "bb solo-factor stage <stage> [--prompt <text>] [--role <role>] [--project <id>]   # prompt takes {key} {title} {brief} {previous} {lane}" },
];

interface Parsed {
  positionals: string[];
  flags: Map<string, string[]>;
}

const BOOLEAN_FLAGS = new Set(["agents", "json", "rereview", "help", "testing", "todo", "approved", "top", "bottom", "dry-run", "all", "untested", "void", "alone", "owner", "clear", "release", "until-release", "off", "invented-packets", "new-channel"]);

function parse(argv: string[]): Parsed {
  const positionals: string[] = [];
  const flags = new Map<string, string[]>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const [name = "", inline] = arg.slice(2).split(/=(.*)/s, 2);
    let value = inline;
    if (value === undefined) {
      if (BOOLEAN_FLAGS.has(name)) value = "true";
      else {
        value = argv[index + 1];
        if (value === undefined) throw new FactoryError(`--${name} needs a value.`);
        index += 1;
      }
    }
    flags.set(name, [...(flags.get(name) ?? []), value]);
  }
  return { positionals, flags };
}

export interface CliContext {
  threadId?: string;
  projectId?: string;
}

export interface CliResult {
  exitCode: number;
  stdout?: string;
  stderr?: string;
}

export async function runCli(
  argv: string[],
  ctx: CliContext,
  store: FactoryStore,
  engine: FactoryEngine,
  storeScreenshot?: (projectId: string, path: string) => Promise<Attachment>,
  tickets?: TicketHub,
  postDiscussionReply?: (projectId: string, threadId: string, input: ReturnType<typeof replyToDiscussion.parse>) => string | Promise<string>,
  startFounderDiscussion?: (projectId: string, threadId: string, input: ReturnType<typeof startDiscussion.parse>) => Promise<string>,
): Promise<CliResult> {
  const usage = ["Usage:", ...CLI_COMMANDS.map((command) => `  ${command.usage}`)].join("\n");
  try {
    const { positionals, flags } = parse(argv);
    const [command, ...rest] = positionals;
    const flag = (name: string) => flags.get(name)?.at(-1);
    const json = flags.has("json");
    const ok = (value: unknown, text: string): CliResult => ({
      exitCode: 0,
      stdout: json ? JSON.stringify(value) : text,
    });
    const projectId = () => {
      const id = flag("project") ?? ctx.projectId;
      if (id === undefined) {
        throw new FactoryError("No project in context. Add --project <project-id> (see `bb project list`).");
      }
      return id;
    };
    const thread = () => {
      if (ctx.threadId === undefined) {
        throw new FactoryError("This command reports for the calling thread; run it from inside a factory thread.");
      }
      return ctx.threadId;
    };
    const itemByKey = (key: string | undefined) => {
      if (key === undefined) throw new FactoryError("Name the ticket key.");
      const item = store.findItemByKey(projectId(), key);
      if (item === null) throw new FactoryError(`No ticket "${key}" in this project's factory.`);
      return item;
    };

    switch (command) {
      case undefined:
      case "help":
        return { exitCode: 0, stdout: usage };
      case "status": {
        const items = store.listItems(projectId());
        const inbox = store.listInbox({ status: "open" }).filter((e) => e.projectId === projectId());
        return ok({ items, inbox }, formatStatus(store, projectId()));
      }
      case "enqueue": {
        const [key, ...title] = rest;
        if (key === undefined || title.length === 0) break;
        const item = await engine.enqueue({
          projectId: projectId(),
          key,
          title: title.join(" "),
          brief: flag("brief"),
          lane: flag("lane"),
          pipeline: flag("pipeline"),
          ...(flag("tier") === undefined ? {} : { tier: Number(flag("tier")) }),
          ...(flag("builder") === "ui" || flag("builder") === "fullstack" ? { builder: flag("builder") as "ui" | "fullstack" } : {}),
          originThreadId: ctx.threadId ?? null,
          alone: flag("alone") === "true",
        });
        if (item.key !== key) return ok(item, `${key} rides with ${item.key} in lane "${item.lane}": built, reviewed and shipped with it.`);
        return ok(item, `${item.key} queued in lane "${item.lane}" (${item.status}).`);
      }
      case "lanes": {
        const raw = rest.join(" ");
        let plan: unknown;
        try {
          plan = JSON.parse(raw);
        } catch {
          throw new FactoryError("`bb solo-factor lanes` takes one JSON argument; see `bb solo-factor help`.");
        }
        const lanes = (plan as { lanes?: unknown }).lanes;
        if (!Array.isArray(lanes)) throw new FactoryError('Expected {"lanes":[…]}.');
        const report: string[] = [];
        for (const lane of lanes as { name?: string; items?: unknown }[]) {
          for (const entry of (Array.isArray(lane.items) ? lane.items : []) as Record<string, string>[]) {
            try {
              const item = await engine.enqueue({
                projectId: projectId(),
                key: String(entry.key ?? ""),
                title: String(entry.title ?? entry.key ?? ""),
                brief: entry.brief,
                pipeline: entry.pipeline,
                lane: lane.name,
                originThreadId: ctx.threadId ?? null,
              });
              report.push(`${item.key}: queued in "${item.lane}"`);
            } catch (error) {
              report.push(`${entry.key}: skipped (${error instanceof Error ? error.message : String(error)})`);
            }
          }
        }
        return ok({ report }, report.join("\n") || "Nothing to queue.");
      }
      case "sync": {
        let plan: { lanes?: unknown };
        try {
          plan = JSON.parse(rest.join(" ")) as { lanes?: unknown };
        } catch {
          throw new FactoryError("`bb solo-factor sync` takes one JSON argument; see `bb solo-factor help`.");
        }
        if (!Array.isArray(plan.lanes)) throw new FactoryError('Expected {"lanes":[…]}.');
        const lanes = (plan.lanes as { name?: unknown; items?: unknown }[]).map((lane) => ({
          name: String(lane.name ?? ""),
          items: (Array.isArray(lane.items) ? (lane.items as Record<string, unknown>[]) : []).map((entry) => ({
            key: String(entry.key ?? ""),
            title: String(entry.title ?? entry.key ?? ""),
            ...(typeof entry.brief === "string" ? { brief: entry.brief } : {}),
            ...(typeof entry.pipeline === "string" ? { pipeline: entry.pipeline } : {}),
            ...(entry.tier === 1 || entry.tier === 2 || entry.tier === 3 ? { tier: entry.tier } : {}),
            ...(entry.builder === "ui" || entry.builder === "fullstack" ? { builder: entry.builder as "ui" | "fullstack" } : {}),
            ...(Array.isArray(entry.waitingOn) ? { waitingOn: (entry.waitingOn as unknown[]).filter((key): key is string => typeof key === "string") } : {}),
            ...(entry.parked === true ? { parked: true } : {}),
          })),
        }));
        const report = await engine.syncLanes(projectId(), lanes, ctx.threadId ?? null);
        return ok({ report }, report.join("\n") || "Lanes already match.");
      }
      case "move": {
        const item = itemByKey(rest[0]);
        const lane = flag("lane") ?? item.lane;
        const position = flag("position");
        const moved = await engine.move(item.id, lane, position === undefined ? undefined : Number(position));
        return ok(moved, `${moved.key} is now in "${moved.lane}" at slot ${moved.position}.`);
      }
      case "tier": {
        const item = itemByKey(rest[0]);
        const tier = flag("tier");
        const builder = flag("builder");
        if (tier === undefined && builder === undefined) throw new FactoryError("Give --tier 1|2|3, --builder ui|fullstack, or both.");
        if (tier !== undefined && !["1", "2", "3"].includes(tier)) throw new FactoryError("--tier is 1, 2 or 3.");
        if (builder !== undefined && builder !== "ui" && builder !== "fullstack") throw new FactoryError("--builder is ui or fullstack.");
        const set = await engine.setTier(item.id, tier === undefined ? undefined : Number(tier), builder);
        return ok(set, `${set.key}: tier ${set.tier ?? "unset"}, builder ${set.builder ?? "unset"}.`);
      }
      case "advance": {
        const moved = await engine.advance(itemByKey(rest[0]).id, flag("summary"));
        return ok(moved, `${moved.key} advanced (${moved.status}).`);
      }
      case "wait-set": {
        const updated = await engine.setWaits(itemByKey(rest[0]).id, flags.get("on") ?? []);
        return ok(updated, updated.waitingOn.length === 0 ? `${updated.key} waits on nothing before its build.` : `${updated.key}'s build waits on ${updated.waitingOn.join(", ")}.`);
      }
      case "cancel": {
        const cancelled = await engine.cancel(itemByKey(rest[0]).id);
        return ok(cancelled, `${cancelled.key} cancelled.`);
      }
      case "close": {
        if (rest[0] === undefined) break;
        const closed = await engine.closeAsk(thread(), rest[0]);
        return ok(closed, `Closed: ${closed.question}`);
      }
      case "return": {
        const stage = flag("stage");
        if (rest[0] === undefined || stage === undefined) break;
        const back = await engine.returnToStage(itemByKey(rest[0]).id, stage);
        return ok(back, `${back.key} is back in ${stage}, in its existing thread. Its review runs again when it reports.`);
      }
      case "rereview": {
        const sent = await engine.rereview(itemByKey(rest[0]).id, flag("brief") ?? "");
        return ok(sent, `${sent.key} is back in review in a fresh thread.`);
      }
      case "archive": {
        const archived = await engine.archiveDone(itemByKey(rest[0]).id);
        return ok(archived, `${archived.key} archived with its workspace.`);
      }
      case "done": {
        const outcome = flag("outcome");
        const summary = flag("summary");
        if (outcome !== "complete" && outcome !== "changes_requested" && outcome !== "blocked") break;
        if (summary === undefined) break;
        const [before, after, why] = [flag("before"), flag("after"), flag("why")];
        const changeNote = before !== undefined && after !== undefined && why !== undefined ? { before, after, why } : undefined;
        const shotPaths = flags.get("screenshot") ?? [];
        if (shotPaths.length > 0 && storeScreenshot === undefined) throw new FactoryError("Screenshots cannot be stored here.");
        const screenshots = await Promise.all(shotPaths.map((path) => storeScreenshot!(projectId(), path)));
        const text = await engine.stageDone(thread(), { outcome, summary, rereview: flags.has("rereview"), founderCheck: flag("founder-check"), founderCheckWithdrawn: flag("no-founder-check"), changeNote, screenshots });
        return ok({ message: text }, text);
      }
      case "reopen-check": {
        // A stage agent once withdrew their approval on a stale handoff: one ticket's
        // ship stage read "return the saved phone check", written before they
        // approved, ran --void and sent it back to them twice. Only
        // they, the Architect or the Mechanic may withdraw an approval.
        if (flags.has("void") && ctx.threadId !== undefined &&
          !["architect", "mechanic"].some((agent) => store.getAgent(projectId(), agent).threadId === ctx.threadId)) {
          throw new FactoryError("Only the founder, the Architect or the Mechanic can withdraw their approval. If their test ran the wrong code, tell the Architect; otherwise their approval stands, so carry on.");
        }
        const item = await engine.reopenCheck(projectId(), rest[0] ?? "", flags.has("approved"), flags.has("void"));
        return ok(item, flags.has("approved") ? `${item.key} is approved and back in its ship stage (${item.status}).` : `${item.key} is back at the founder gate (${item.status}); its check is in the inbox.`);
      }
      case "check-images": {
        const first = flag("before-after");
        if (first === undefined) throw new FactoryError("Give --before-after <absolute path to the side-by-side image>.");
        if (storeScreenshot === undefined) throw new FactoryError("Images cannot be stored here.");
        const key = flag("key");
        const shots = await Promise.all([first, ...(flags.get("screenshot") ?? [])].map((path) => storeScreenshot(projectId(), path)));
        const text = await engine.setCheckImages(key === undefined ? thread() : null, shots, key === undefined ? undefined : { projectId: projectId(), key });
        return ok({ ok: true }, text);
      }
      case "ask": {
        if (rest.length === 0) break;
        const entry = await engine.ask(thread(), {
          question: rest.join(" "),
          context: flag("context"),
          options: flags.get("option") ?? [],
          recommendation: flag("recommend"),
          kind: flags.has("todo") ? "todo" : flags.has("testing") ? "test" : "decision",
          account: flag("account"),
          steps: flags.get("step"),
          files: flags.get("file"),
        });
        return ok(entry, entry.id === "" ? "Sent to this ticket's issue owner. The reply will arrive in this thread. End your turn." : `Asked (${entry.id}). The answer will arrive in the thread it concerns. End your turn.`);
      }
      case "fyi": {
        if (rest.length === 0) break;
        const entry = await engine.tellFounder(thread(), { title: rest.join(" "), body: flag("context") });
        return ok(entry, `Posted to the founder's FYI section (${entry.id}).`);
      }
      case "ask-owner": {
        if (rest.length === 0) break;
        const text = await engine.askOwner(thread(), rest.join(" "));
        return ok({ message: text }, text);
      }
      case "follow-up": {
        const [key, ...title] = rest;
        const handoff = flag("handoff");
        if (key === undefined || title.length === 0 || handoff === undefined) break;
        const item = await engine.followUp(thread(), { key, title: title.join(" "), handoff });
        return ok(item, `${item.key} has taken over the workspace and its builder has started.`);
      }
      case "restore-title": {
        const [key] = rest;
        if (!key || rest.length !== 1) break;
        const title = await engine.restoreTitle(projectId(), key);
        return ok({ key, title }, `${key}: ${title}`);
      }
      case "retitle": {
        const report = await engine.retitle(projectId());
        return ok(report, report.length === 0 ? "Nothing to retitle." : report.join("\n"));
      }
      case "check-waits": {
        const lines = await engine.checkStaleWaits(projectId());
        return ok({ nudged: lines }, lines.length === 0 ? "No stage has waited past its stated time." : lines.join("\n"));
      }
      case "tracker-sync": {
        const lines = await engine.followTracker(projectId());
        const text = lines.length === 0 ? "Every open ticket is still open in the tracker." : lines.join("\n");
        return ok({ changes: lines }, text);
      }
      case "wait": {
        if (rest.length === 0) break;
        const text = await engine.wait(thread(), rest.join(" "));
        return ok({ message: text }, text);
      }
      case "note": {
        if (rest.length === 0) break;
        const text = await engine.setNote(thread(), rest.join(" "));
        return ok({ message: text }, text);
      }
      case "broadcast": {
        const sent = await engine.broadcast(projectId(), ctx.threadId ?? null, rest.join(" "), { agents: flags.has("agents") });
        return ok({ message: sent }, sent);
      }
      case "start-discussion": {
        const file = flag("file");
        if (!startFounderDiscussion || !file) break;
        const threadId = thread();
        const project = projectId();
        if (!["architect", "mechanic"].some((id) => store.getAgent(project, id).threadId === threadId)) {
          throw new FactoryError("Only this project’s Architect or Mechanic can start a discussion.");
        }
        const images = flags.get("image") ?? [];
        if (images.length > 10 || (images.length && !storeScreenshot)) throw new FactoryError("Give at most ten discussion images.");
        const input = startDiscussion.parse({
          channelId: flag("channel"), title: flag("title"), text: readFileSync(file, "utf8"),
          threadId: flag("thread"), newChannel: flags.has("new-channel"),
          attachments: await Promise.all(images.map((path) => storeScreenshot!(project, path))),
        });
        const message = await startFounderDiscussion(project, threadId, input);
        return ok({ message }, message);
      }
      case "reply-to-discussion": {
        const file = flag("file");
        const [deliveryId] = rest;
        const topicId = flag("topic");
        if (!postDiscussionReply || !file || (!deliveryId && !topicId)) break;
        const threadId = thread();
        if (!ctx.projectId) throw new FactoryError("This command needs the calling thread’s project.");
        const input = replyToDiscussion.parse({ deliveryId, topicId, text: readFileSync(file, "utf8"), title: flag("title") });
        const message = await postDiscussionReply(ctx.projectId, threadId, input);
        return ok({ message }, message);
      }
      case "message": {
        const [to, ...text] = rest;
        if (to === undefined || text.length === 0) break;
        const sent = await engine.message(projectId(), ctx.threadId ?? null, to, text.join(" "));
        return ok({ message: sent }, sent);
      }
      case "inbox": {
        const entries = store.listInbox({ status: "open" });
        return ok(
          entries,
          entries.length === 0
            ? "Inbox is empty."
            : entries.map((e) => `${e.id}  [${e.kind}] ${e.from}: ${e.question}`).join("\n"),
        );
      }
      case "background": {
        if (ctx.threadId === undefined || rest.length === 0) break;
        const minutes = flag("minutes");
        return { exitCode: 0, stdout: await engine.background(ctx.threadId, rest.join(" "), minutes === undefined ? null : Number(minutes)) };
      }
      case "assess": {
        if (rest[0] === undefined) break;
        const provider = flag("provider"), model = flag("model"), effort = flag("effort");
        if ((provider === undefined) !== (model === undefined) || (effort !== undefined && model === undefined)) {
          throw new FactoryError("Name both --provider and --model to choose the reader; --effort goes with them.");
        }
        const reader = provider === undefined || model === undefined ? undefined : { providerId: provider, model, effort: effort ?? "" };
        return { exitCode: 0, stdout: await engine.assess(projectId(), ctx.threadId ?? null, rest[0], reader, flags.has("invented-packets")) };
      }
      case "hold": {
        if (rest.length === 0) break;
        const release = flags.has("release");
        const untilRelease = flags.has("until-release");
        if (release && untilRelease) throw new FactoryError("Use either --until-release or --release.");
        const lines: string[] = [];
        for (const key of rest) {
          const item = await engine.holdItem(itemByKey(key).id, !release, untilRelease);
          if (release) lines.push(`${item.key}: released; it starts or resumes when there is room.`);
          else if (item.holdUntilRelease) lines.push(`${item.key}: held until bb solo-factor hold ${item.key} --release.`);
          else lines.push(`${item.key}: held for memory recovery, up to four hours.`);
        }
        return { exitCode: 0, stdout: lines.join("\n") };
      }
      case "founder": {
        if (rest.length === 0) break;
        const lines: string[] = [];
        for (const key of rest) {
          if (flags.has("off")) {
            const item = await engine.clearFounderWorking(itemByKey(key).id);
            lines.push(`${item.key}: no longer marked as one the founder is working with; it runs and pauses like any other ticket.`);
            continue;
          }
          const item = await engine.markFounderWorking(itemByKey(key).id);
          lines.push(`${item.key}: the founder is working with it; it runs first until it is finished.`);
        }
        return { exitCode: 0, stdout: lines.join("\n") };
      }
      case "pause": {
        if (rest.length === 0) break;
        const lines: string[] = [];
        for (const key of rest) {
          const item = await engine.pauseStage(itemByKey(key).id);
          lines.push(`${item.key}: paused; it carries on in the same thread when a running slot frees.`);
        }
        return { exitCode: 0, stdout: lines.join("\n") };
      }
      case "restart": {
        const handoffFile = flag("handoff-file");
        const handoff = handoffFile === undefined ? flag("handoff") : readFileSync(handoffFile, "utf8");
        const item = await engine.restartStage(itemByKey(rest[0]).id, flags.has("owner"), { stage: flag("stage"), handoff });
        return ok(item, flags.has("owner") ? `${item.key} has a new issue owner.` : `${item.key}: ${flag("stage") ?? "its current stage"} started in a fresh thread.`);
      }
      case "retry": {
        if (rest[0] === undefined) break;
        await engine.retry(rest[0]);
        return { exitCode: 0, stdout: `Retried ${rest[0]}.` };
      }
      case "approve": {
        if (rest[0] === undefined) break;
        const result = await engine.approveCheck(rest[0], flag("untested") === "true");
        if ("needsConfirm" in result) return { exitCode: 1, stderr: `${result.needsConfirm}\nTo approve without trying it: bb solo-factor approve ${rest[0]} --untested` };
        return ok(result, `${result.key} approved (${result.status}).`);
      }
      case "retag": {
        const [id, kind] = rest;
        if (id === undefined || (kind !== "question" && kind !== "test" && kind !== "todo")) break;
        const entry = await engine.retag(id, kind);
        return ok(entry, `Now shown as ${kind}.`);
      }
      case "answer": {
        const [id, ...text] = rest;
        if (id === undefined || text.length === 0) break;
        const entry = await engine.answer(id, text.join(" "));
        return ok(entry, "Answer delivered.");
      }
      case "agent": {
        const [action, agentId] = rest;
        if (agentId === undefined) break;
        if (action === "adopt") {
          const handoff = await engine.adoptAgent(projectId(), agentId, thread());
          return ok(handoff, handoff.previousThreadId === null
            ? `This chat already holds ${agentId}. Its memory is in ${handoff.memoryPath}.`
            : `This chat now holds ${agentId}. Read ${handoff.memoryPath} and check the prior chat with bb thread log ${handoff.previousThreadId} for work it had not recorded.`);
        }
        if (action !== "start" && action !== "rotate") break;
        const state =
          action === "start"
            ? await engine.startAgent(projectId(), agentId)
            : await engine.rotateAgent(projectId(), agentId);
        return ok(state, `${agentId}: thread ${state.threadId ?? "pending"}${state.rotating ? " (handing off)" : ""}.`);
      }
      case "prompt": {
        const [agentId, ...text] = rest;
        if (agentId === undefined || text.length === 0) break;
        const state = await engine.promptAgent(projectId(), agentId, text.join(" "));
        return ok(state, `Prompt sent to ${agentId} (thread ${state.threadId}).`);
      }
      case "quota": {
        const [action] = rest;
        if (action === "status") {
          const waits = store.listQuotaWaits(projectId());
          const usage = engine.usageSnapshot();
          const accounts = Object.entries(usage).filter(([, account]) => account.status !== "not_installed").map(([provider, account]) =>
            account.status !== "ok" ? `${provider}: ${account.status}` :
              `${provider}: ${(account.windows ?? []).map((window) => `${window.label} ${Math.round(window.usedPercent)}% used${window.resetsAt === null ? "" : `, resets ${new Date(window.resetsAt).toLocaleString()}`}`).join("; ") || "no limits reported"}`);
          const waitLines = waits.length === 0 ? ["No Factory chats are waiting for usage."] : waits.map((wait) =>
            `${wait.threadId} · ${wait.providerId} · ${wait.resetsAt === null ? "waiting for a manual retry" : new Date(wait.resetsAt).toLocaleString()}`);
          return ok(waits, [...(accounts.length === 0 ? ["Usage: not read yet."] : ["Usage:", ...accounts.map((line) => `  ${line}`)]), ...waitLines].join("\n"));
        }
        if (action !== "wake-claude") break;
        if (ctx.threadId !== undefined && store.getAgent(projectId(), "mechanic").threadId !== ctx.threadId) {
          throw new FactoryError("Ask the Mechanic to wake Claude after switching accounts.");
        }
        const result = await engine.wakeClaudeQuotaWaits(projectId());
        return ok(result, [
          `Released ${result.resumed.length} Claude quota wait(s).`,
          ...result.failed.map((failure) => `${failure.threadId} is still waiting. ${failure.reason}`),
        ].join("\n"));
      }
      case "role": {
        const [roleId] = rest;
        const config = store.getConfig(projectId());
        const role = roleId === undefined ? undefined : config.roles[roleId];
        if (roleId === undefined || role === undefined) {
          throw new FactoryError(`Name a role: ${Object.keys(config.roles).join(", ")}.`);
        }
        const permission = flag("permission");
        if (permission !== undefined && !["", "accept-edits", "auto", "full"].includes(permission)) {
          throw new FactoryError("--permission is accept-edits, auto or full.");
        }
        const exhaustion = flag("when-exhausted");
        if (exhaustion !== undefined && exhaustion !== "wait" && exhaustion !== "ask") {
          throw new FactoryError("--when-exhausted is ask or wait.");
        }
        const active = flag("active");
        if (active !== undefined && active !== "1" && active !== "2") {
          throw new FactoryError("--active is 1 or 2.");
        }
        const next = {
          ...role,
          useModel2: active === undefined ? role.useModel2 : active === "2",
          waitForReset: exhaustion === undefined ? role.waitForReset : exhaustion === "wait",
          providerId: flag("provider") ?? role.providerId,
          model: flag("model") ?? role.model,
          reasoningLevel: flag("reasoning") ?? role.reasoningLevel,
          permissionMode: (permission ?? role.permissionMode) as typeof role.permissionMode,
          fallbackProviderId: flag("fallback-provider") ?? role.fallbackProviderId,
          fallbackModel: flag("fallback-model") ?? role.fallbackModel,
          fallbackReasoningLevel: flag("fallback-reasoning") ?? role.fallbackReasoningLevel,
        };
        if (next.useModel2 && next.fallbackModel === "") {
          throw new FactoryError(`${role.label} has no model 2. Set one with --fallback-model first.`);
        }
        store.setConfig(projectId(), { ...config, roles: { ...config.roles, [roleId]: next } });
        return ok(next, `${roleId}: ${describeRole(next)}`);
      }
      case "stage": {
        // How onboarding points a stage at the project's own skill instead of
        // the bundled one, without the settings page.
        const [stageId] = rest;
        const config = store.getConfig(projectId());
        const stage = stageId === undefined ? undefined : config.stages[stageId];
        if (stageId === undefined || stage === undefined) {
          throw new FactoryError(`Name a stage: ${Object.keys(config.stages).join(", ")}.`);
        }
        const role = flag("role");
        if (role !== undefined && config.roles[role] === undefined) {
          throw new FactoryError(`No role "${role}". Roles: ${Object.keys(config.roles).join(", ")}.`);
        }
        // A shell passes "\n" as two characters; a prompt's blank lines are typed that way.
        const prompt = flag("prompt")?.replace(/\\n/g, "\n");
        if (prompt !== undefined && prompt.trim() === "") throw new FactoryError("--prompt cannot be empty.");
        const next = { ...stage, prompt: prompt ?? stage.prompt, role: role ?? stage.role };
        store.setConfig(projectId(), { ...config, stages: { ...config.stages, [stageId]: next } });
        return ok(next, `${stageId}: role ${next.role}\n${next.prompt}`);
      }
      case "use-model": {
        const [which] = rest;
        if (which === undefined) throw new FactoryError("Say which: 1, 2, or a provider such as codex or claude-code.");
        const config = store.getConfig(projectId());
        const except = new Set((flag("except") ?? "").split(",").map((id) => id.trim()).filter(Boolean));
        const unknown = [...except].filter((id) => config.roles[id] === undefined);
        if (unknown.length > 0) throw new FactoryError(`No role ${unknown.join(", ")}. Roles: ${Object.keys(config.roles).join(", ")}.`);
        const roles = { ...config.roles };
        const moved: string[] = [];
        const stayed: string[] = [];
        for (const [id, role] of Object.entries(roles)) {
          if (except.has(id)) continue;
          // A role with no model 2, or none on that provider, stays as it is.
          const next = which === "1" ? { ...role, useModel2: false }
            : which === "2" ? (role.fallbackModel === "" ? null : { ...role, useModel2: true })
            : roleOnProvider(role, which);
          if (next === null) {
            stayed.push(role.label);
            continue;
          }
          if (next.useModel2 === role.useModel2) continue;
          roles[id] = next;
          moved.push(role.label);
        }
        store.setConfig(projectId(), { ...config, roles });
        const target = which === "1" || which === "2" ? `model ${which}` : which;
        return ok({ moved, stayed }, [
          moved.length === 0 ? "No role changed." : `Now on ${target}: ${moved.join(", ")}.`,
          stayed.length === 0 ? "" : `No model on ${target}, so unchanged: ${stayed.join(", ")}.`,
        ].filter(Boolean).join("\n"));
      }
      case "pin": {
        const [rawKey] = rest;
        const stageId = flag("stage");
        const config = store.getConfig(projectId());
        const stage = stageId === undefined ? undefined : config.stages[stageId];
        if (rawKey === undefined || stageId === undefined || stage === undefined) {
          throw new FactoryError(`Name a ticket and a stage: bb solo-factor pin <KEY> --stage <${Object.keys(config.stages).join("|")}> --provider <id> --model <id>.`);
        }
        const key = rawKey.toUpperCase();
        const pins = { ...config.ticketRoles[key] };
        if (flags.has("clear")) {
          delete pins[stageId];
          const ticketRoles = { ...config.ticketRoles, [key]: pins };
          if (Object.keys(pins).length === 0) delete ticketRoles[key];
          store.setConfig(projectId(), { ...config, ticketRoles });
          return ok({ key, stage: stageId, role: null }, `${key} ${stageId}: back to the tier's role.`);
        }
        // Start from the role the stage would use for this ticket, so unset fields keep its permissions and fallback.
        const item = store.listItems(projectId()).find((candidate) => candidate.key === key);
        const base = pins[stageId] ?? config.roles[stageRoleId(stage, { tier: item?.tier ?? null, builder: item?.builder ?? null })] ?? config.roles[stage.role]!;
        const exhaustion = flag("when-exhausted");
        if (exhaustion !== undefined && exhaustion !== "wait" && exhaustion !== "ask") {
          throw new FactoryError("--when-exhausted is ask or wait.");
        }
        const next = {
          ...base,
          waitForReset: exhaustion === undefined ? base.waitForReset : exhaustion === "wait",
          providerId: flag("provider") ?? base.providerId,
          model: flag("model") ?? base.model,
          reasoningLevel: flag("reasoning") ?? base.reasoningLevel,
          fallbackProviderId: flag("fallback-provider") ?? base.fallbackProviderId,
          fallbackModel: flag("fallback-model") ?? base.fallbackModel,
          fallbackReasoningLevel: flag("fallback-reasoning") ?? base.fallbackReasoningLevel,
        };
        store.setConfig(projectId(), { ...config, ticketRoles: { ...config.ticketRoles, [key]: { ...pins, [stageId]: next } } });
        return ok({ key, stage: stageId, role: next }, `${key} ${stageId}: ${describeRole(next)}`);
      }
      case "config": {
        const cost = flag("ticket-cost-command");
        if (cost !== undefined) store.setConfig(projectId(), { ...store.getConfig(projectId()), ticketCostCommand: cost });
        const fixes = flag("fixes-command");
        if (fixes !== undefined) store.setConfig(projectId(), { ...store.getConfig(projectId()), fixesCommand: fixes });
        const qaSpend = flag("qa-spend-command");
        if (qaSpend !== undefined) store.setConfig(projectId(), { ...store.getConfig(projectId()), qaSpendCommand: qaSpend });
        // Off unless asked for: the factory quits the founder's own Docker Desktop.
        const quitDocker = flag("quit-idle-docker");
        if (quitDocker !== undefined) {
          if (quitDocker !== "on" && quitDocker !== "off") throw new FactoryError("--quit-idle-docker is on or off.");
          store.setConfig(projectId(), { ...store.getConfig(projectId()), quitIdleDocker: quitDocker === "on" });
        }
        const watch = flag("watch-command");
        if (watch !== undefined) store.setConfig(projectId(), { ...store.getConfig(projectId()), watchCommand: watch });
        const rotateAt = flag("rotate-agents-at");
        if (rotateAt !== undefined) {
          const tokens = Number(rotateAt.replace(/k$/i, "000"));
          if (!Number.isInteger(tokens) || tokens < 0) throw new FactoryError("--rotate-agents-at takes a token count such as 200000 or 200k; 0 turns rotation off.");
          store.setConfig(projectId(), { ...store.getConfig(projectId()), rotateAgentsAtTokens: tokens });
        }
        const verify = flag("check-verify-command");
        if (verify !== undefined) store.setConfig(projectId(), { ...store.getConfig(projectId()), checkVerifyCommand: verify });
        const done = flag("check-done-command");
        if (done !== undefined) store.setConfig(projectId(), { ...store.getConfig(projectId()), checkDoneCommand: done });
        // The backstop on running agents; memory decides below it.
        const max = flag("max-running-stages");
        if (max !== undefined) {
          const value = Number(max);
          if (!Number.isInteger(value) || value < 1 || value > 64) throw new FactoryError("--max-running-stages takes a whole number from 1 to 64.");
          store.setConfig(projectId(), { ...store.getConfig(projectId()), maxRunningStages: value });
        }
        // New stages start only while at least this share of memory is free.
        const memory = flag("min-free-memory");
        if (memory !== undefined) {
          const value = Number(memory);
          if (!Number.isInteger(value) || value < 0 || value > 90) throw new FactoryError("--min-free-memory takes a whole percentage from 0 to 90.");
          store.setConfig(projectId(), { ...store.getConfig(projectId()), minFreeMemoryPercent: value });
        }
        // Most tickets one lane may have working at once; "none" removes the limit.
        const laneLimit = flag("lane-limit");
        if (laneLimit !== undefined) {
          const match = /^(.+)=(\d+|none)$/.exec(laneLimit);
          if (match === null) throw new FactoryError('--lane-limit takes "<lane>=<n>" or "<lane>=none".');
          const lane = match[1]!.trim();
          const config = store.getConfig(projectId());
          const known = new Set(store.listItems(projectId()).map((item) => item.lane));
          if (match[2] !== "none" && !known.has(lane)) throw new FactoryError(`No lane named "${lane}". Lanes: ${[...known].join(", ")}.`);
          const laneLimits = { ...config.laneLimits };
          if (match[2] === "none") delete laneLimits[lane];
          else {
            const value = Number(match[2]);
            if (value < 1 || value > 64) throw new FactoryError("A lane limit is a whole number from 1 to 64.");
            laneLimits[lane] = value;
          }
          store.setConfig(projectId(), { ...config, laneLimits });
        }
        // A Backlog column: a new id goes last, a known id takes the new label, "none" removes it.
        const category = flag("backlog-category");
        if (category !== undefined) {
          const match = /^([^=]+)=(.+)$/.exec(category);
          if (match === null) throw new FactoryError('--backlog-category takes "<id>=<label>" or "<id>=none".');
          const id = match[1]!.trim();
          const label = match[2]!.trim();
          const config = store.getConfig(projectId());
          const current = config.backlogCategories;
          const known = current.some((entry) => entry.id === id);
          if (label === "none") {
            if (!known) throw new FactoryError(`No backlog category "${id}". Categories: ${current.map((entry) => entry.id).join(", ")}.`);
            const used = tickets?.forProject(projectId()).list().tickets.filter((ticket) => ticket.status === "backlog" && ticket.shelf === id) ?? [];
            if (used.length > 0) throw new FactoryError(`${used.length} backlog ticket(s) are still in "${id}" (${used.slice(0, 5).map((ticket) => ticket.key).join(", ")}). Move them first.`);
          }
          const backlogCategories = label === "none"
            ? current.filter((entry) => entry.id !== id)
            : known
              ? current.map((entry) => (entry.id === id ? { ...entry, label } : entry))
              : [...current, { id, label }];
          store.setConfig(projectId(), { ...config, backlogCategories });
        }
        return { exitCode: 0, stdout: JSON.stringify(store.getConfig(projectId()), null, 2) };
      }
      case "tickets-config": {
        const config = store.getConfig(projectId());
        const next = {
          ...config,
          ticketsPath: flag("path") ?? config.ticketsPath,
          vaultSyncCommand: flag("sync-command") ?? config.vaultSyncCommand,
          ticketKeyPrefix: flag("prefix") ?? config.ticketKeyPrefix,
        };
        store.setConfig(projectId(), next);
        const shown = { ticketsPath: next.ticketsPath, vaultSyncCommand: next.vaultSyncCommand, ticketKeyPrefix: next.ticketKeyPrefix };
        return ok(shown, `Tickets: ${next.ticketsPath || "(none)"}; commit with: ${next.vaultSyncCommand || "(not committed)"}; key prefix: ${next.ticketKeyPrefix || "(from existing tickets)"}.`);
      }
      case "ticket": {
        if (tickets === undefined) throw new FactoryError("Tickets are not available here.");
        if (rest.length === 0 || rest[0] === "help") return { exitCode: 0, stdout: TICKET_USAGE };
        const path = flag("path");
        const ticketStore = tickets.forProject(
          flag("project") ?? ctx.projectId,
          path === undefined ? undefined : { path, syncCommand: flag("sync-command") ?? "" },
        );
        const result = await runTicketCommand(rest, flag, flags, ticketStore, (key) => flag("as") ?? (ctx.threadId === undefined ? "Script" : engine.actorName(ctx.threadId, key)));
        if (result === null) return { exitCode: 1, stderr: TICKET_USAGE };
        return ok(result.value, result.text);
      }
    }
    return { exitCode: 1, stderr: usage };
  } catch (error) {
    if (error instanceof FactoryError || error instanceof TicketError || (error instanceof Error && error.name === "ZodError")) {
      return { exitCode: 1, stderr: error.message };
    }
    return { exitCode: 1, stderr: `Factory error: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export function describeRole(configured: { providerId: string; model: string; reasoningLevel: string; fallbackModel?: string; fallbackProviderId?: string; fallbackReasoningLevel?: string; waitForReset?: boolean; useModel2?: boolean }): string {
  const role = configured.useModel2 === true && configured.fallbackModel ? activeRole(roleSchema.parse({ label: "role", ...configured })) : configured;
  const parts = [role.providerId, role.model, role.reasoningLevel].filter((part) => part !== "");
  const base = parts.length === 0 ? "project default" : parts.join(" · ");
  const fallback = role.fallbackModel ? ` (falls back to ${[role.fallbackProviderId, role.fallbackModel].filter(Boolean).join(" ")})` : "";
  return `${configured.useModel2 === true && configured.fallbackModel ? "on model 2: " : ""}${base}${fallback}${role.waitForReset ? " · waits for reset when exhausted" : ""}`;
}

export function formatStatus(store: FactoryStore, projectId: string): string {
  const config = store.getConfig(projectId);
  const items = store.listItems(projectId).filter((item) => item.status !== "cancelled" && item.status !== "archived");
  const lines: string[] = [];
  const lanes = [...new Set(items.map((item) => item.lane))];
  for (const lane of lanes) {
    lines.push(`${lane}`);
    for (const item of items.filter((candidate) => candidate.lane === lane)) {
      const stageId = config.pipelines[item.pipeline]?.[item.stageIndex];
      const stage = stageId === undefined ? "" : (config.stages[stageId]?.label ?? stageId);
      lines.push(`  ${item.key}  ${item.parked ? "later" : item.status}${item.status === "done" ? "" : `  ${stage}`}  — ${item.title}`);
      for (const rider of item.riders) lines.push(`      + ${rider.key}  rides with ${item.key}  — ${rider.title}`);
    }
  }
  if (lines.length === 0) lines.push("No tickets in the factory.");
  const inbox = store.listInbox({ status: "open" }).filter((entry) => entry.projectId === projectId);
  lines.push("", inbox.length === 0 ? "Inbox: empty" : `Inbox: ${inbox.length} waiting on the founder`);
  for (const entry of inbox) lines.push(`  ${entry.id}  ${entry.from}: ${entry.question}`);
  return lines.join("\n");
}
