# Architecture

## One idea

bb already has the right primitives: projects, worktree environments, threads on any provider, a queue, events, and a plugin SDK. The factory adds the one thing missing for a staged pipeline: something that decides **what starts next, where, on which model, and who is told**.

```text
Founder ──► Architect (standing thread, main checkout)
                │  factory_enqueue
                ▼
        ┌──────────── lanes ────────────┐
        │ Checkout:  APP-12   APP-15   … │   a lane is an area, not a queue
        │ Plan:   APP-20   …             │   whatever has no open wait runs, by priority
        └───────────────────────────────┘
                │ each ticket: its own worktree
                ▼
   plan ─► review plan ─► build ─► review code ─► ship
   (each stage: a fresh thread, the role's model, same worktree)
                │
                ├─ factory_stage_done ──► next stage / findings to author
                ├─ factory_ask_founder ─► Inbox ─► answer back to that thread
                └─ factory_message ─────► another thread
```

## Pieces

| Piece | File | Notes |
|---|---|---|
| Engine | `src/factory/engine.ts` | Pure rules. Serialises every mutation through one promise chain, so two events cannot both start a ticket. Talks to bb only through `Effects` |
| Store | `src/factory/store.ts` | Plugin SQLite: `items`, `inbox`, `agents`, `thread_bindings`, `configs`. JSON documents with indexed columns, validated on read |
| Effects | `server.ts` | `threads.spawn`, `threads.send`, `threads.retry`, `threads.get`, `threads.unpin`, `threads.interactions.list`, push notification RPC, realtime publish |
| Events | `server.ts` | `thread.idle`, `thread.active`, `thread.failed`, `thread.archived`, `thread.deleted`, `interaction.pending` |
| Agent tools | `server.ts` | `factory_stage_done`, `factory_ask_founder`, `factory_message`, `factory_enqueue`, `factory_status` |
| CLI | `src/factory/cli.ts` | `bb solo-factor …`, the same operations for agents and scripts |
| Tickets | `src/factory/tickets.ts`, `ticketStore.ts`, `ticketHub.ts`, `ticketCli.ts` | Ticket files: format, the single writer, vault commits, `bb solo-factor ticket …` |
| Inbound hook | `server.ts` | `POST /api/v1/plugins/solo-factor/http/prompt` with the plugin token wakes a standing agent. Reachable from this machine only; bb's public address puts its own sign-in in front |
| Backlog | `src/app/tickets.tsx`, `src/app/newTicket.tsx` | Backlog page, ticket panel, New ticket form; RPC `tickets`, `ticket`, `ticketImage`, `ticketUpdate`, `ticketCreate`, `ticketMove` |
| Page | `app.tsx` | Nav panel at `/plugins/solo-factor/factory`, with an inbox count on the rail. An inbox answer is sent from the thread's own composer (a hidden `ThreadChat`), with the factory's context in an agent-only mention pill (`bb.ui.registerMentionProvider`, provider `inbox-answer`) |
| Skills | `skills/` | `factory` (worker protocol); charters: `factory-architect` (Architect), `factory-mechanic` (Mechanic), `factory-observer` (Observer), `factory-deployer` (Deployer), `factory-integrator`, `factory-cleaner` (Compute Wizard), `factory-adviser` (Adviser), `factory-issue-owner`, `factory-contacts`; process defaults: `factory-debug`, `factory-plan`, `factory-review-plan`, `factory-build`, `factory-review-code`, `factory-ship`; and `factory-onboarding` |
| Project profile | `templates/FACTORY.md` | Copied into a project by onboarding. Every bundled skill reads the project's copy first |
| Packs | `packs/` | Stack-specific skills copied into a project (`mobile`) |

## Four layers

| Layer | Where | Owns |
|---|---|---|
| Flow | `src/` (the engine) | What starts next, where, on which model, and who is told. No opinion on how work is done |
| Process | `skills/` | The worker protocol, standing agents' charters, and default process skills. No project specifics |
| Enforcement | `kit/`, installed into a project as `scripts/factory/` | Plan lookup, review receipts, merge and dev turns, swimlane scheduling. Rules as exit codes |
| Project | the product repository's `FACTORY.md` and its own skills; the planning repository | Commands, paths, gates, stack; tickets, plans, decisions |

Which skills a thread gets is decided in `server.ts` (`bb.agents.configure`), keyed on the thread's plugin metadata: stage and owner threads get the protocol, the owner charter and the process skills; standing agents get the protocol, their charter, onboarding and the process skills; any other thread in a project with a factory gets `factory-contacts`.

## Founder conversations

The Factory database owns channels, discussions, posts, and reply delivery records. A discussion survives agent rotation because its history lives outside bb threads. An addressed agent gets a queued prompt with the recent transcript, the founder's new post, and an opaque delivery ID. Only the destination thread can post a reply with that ID, and repeating the reply call is safe. Agent side messages remain private. The first suggested title wins while a discussion is untitled. A founder rename takes precedence.

Unread tracks the latest reply against the latest message shown to the founder. A late reply remains unread if the UI only acknowledged an older message. An Inbox action may refer to its originating discussion using the same delivery ID. The existing action and Run continue to use the Inbox path. The Adviser starts on demand and shares the standing-agent lifecycle, with its own charter and model settings.

Inbox follow-ups are separate from resolving an Inbox action. A founder who opens a follow-up reuses the action's linked discussion, or starts one in the Inbox Follow-ups channel with the context of that action. Without an explicit recipient choice, a new follow-up uses the source action's reply route. Later messages reuse the discussion's saved recipients. Existing pre-preference discussions infer recipients from their delivery records. An explicit empty selection saves a post without delivery.

Inbox text answers open or reuse the linked discussion. The composer carries the Inbox entry ID as a reply ID, and the reply is bound to the thread that received the answer. A bare choice can defer opening the discussion until the agent replies. An agent-started discussion keeps its default host thread in Factory storage, so a project side thread can receive and answer founder follow-ups. A retry with the same project, channel, host and opening title returns the existing topic.

Conversation media uses the same project attachment upload and preview as Inbox. The discussion stores attachment references and forwards those references with the message. Drafts belong to the current browser, keyed by project and discussion or new-discussion channel.

## Configuration

Per bb project, falling back to `src/factory/defaults.ts`:

- **roles**: provider, model, thinking level, permission mode, and an optional second provider, model and effort (the `fallback*` fields). `useModel2` makes the second one active and the first its backup (`src/factory/roles.ts`); `bb solo-factor use-model` moves every role at once. Factory settings lists roles used by persistent agents first, then worker roles.
- **stages**: label, role, one-line prompt naming a skill (a bundled `factory-*` process skill by default, a project's own after `bb solo-factor stage`), and whether it is a review.
- **pipelines**: ordered stage lists. Defaults: `full`, `planned` (starts at plan review), `reviewed` (starts at build), `small-bug`.
- **maxRunningStages** and **minFreeMemoryPercent**: a new stage starts only under the cap on working stages (default 16) and while the machine reports enough free memory (default 20%; macOS only, skipped where the reading is unavailable).
- **laneLimits**: the most tickets a named lane may have working at once. Lanes not named have no limit.
- **ticketRoles**: a model pinned for one ticket's stage (`bb solo-factor pin`).
- **watchCommand**, **ticketCostCommand**, **fixesCommand**, **qaSpendCommand**, **checkDoneCommand**: optional project commands. The first runs every minute and sends each new line to the Mechanic (the Architect when there is none); the second's first line shows on a shipped ticket's change note; the next two feed optional charts on the Performance page (`YYYY-MM-DD<tab>what`, and `YYYY-MM-DD<tab>Claude credits<tab>everything else` in dollars); the last runs when a founder check closes, with `--checkout --key --outcome approved|returned`, so a project can release what the test held.
- **fullAccess**, **quitIdleDocker**, **rotateAgentsAtTokens**: off by default. Full access runs every agent without permission checks, whatever its role says. `quitIdleDocker` lets the memory guard quit an idle Docker Desktop, and stop a local Supabase test database unused for 30 minutes, before it pauses a stage (macOS). Rotation replaces a standing agent's thread once its context passes the limit.
- **agents**: standing agents, each with a role, a charter skill, and a memory file path in the repo.

The Factory archives an Assessor thread after it copies available verdicts back and reports any missing packets. A provider limit parks the same assessor and notifies its requesting stage of the reason and retry time. BB queues the exact interrupted turn. The assessment record limits it to one automatic retry. A terminal failure returns any available verdicts and identifies missing packets for the requester. The transcript stays in BB’s archive.

`bb solo-factor assess <dir> --provider <id> --model <id> [--effort <level>]` picks the reader for one batch, with no fallback model. Every finished batch adds a line to `readers.jsonl` beside its packets: the model asked for, the models the provider's own log says answered (`src/factory/servedModels.ts`, for Droid, Claude Code and Codex), and `confirmed` when they match. A second reader needs its own copy of the folder. The reader is told to stay in its folder; nothing enforces that under full access.

## Ticket lifecycle

```text
queued ─► running ─► done
            │  ▲
            │  └── answer / retry / thread resumed
            ├─► needs-founder   (asked a question, or reported blocked)
            ├─► returned        (review sent findings back to whoever queued it)
            ├─► stalled         (stopped twice without reporting)
            └─► failed          (turn failed, stage could not start, thread removed)
```

Every state except `queued`, `done` and `cancelled` holds its lane and counts toward the cap.

## Rules worth knowing

- **Independent review is structural.** Every stage is a new thread, so a reviewer never shares context with the author. The plugin also tells stage threads not to launch their own reviewer.
- **One review pass.** A review that requests changes is recorded as passed. Findings go to the author's existing thread; when the author reports done, the ticket skips that review unless the author passes `rereview`.
- **Findings with no author stage** (a ticket queued already planned) go to the thread that queued it, usually the architect, which fixes the plan and runs `bb solo-factor advance`.
- **Silence is handled.** A stage thread that goes idle without reporting gets one reminder. The second time, the ticket is `stalled` and the founder is told.
- **A ticket's planner is its plan reviewer.** `factory_ask_owner` sends a stage's question to the thread of the nearest earlier review stage (else whoever queued the ticket, else the architect) and sets `with-planner`; the reply by `factory_message` to the stage's thread resumes it.
- **Builder tiers.** A stage may name a role per plan tier (`tierRoles`); the ticket's tier picks it, and a ticket without one uses the stage's own role.
- **Fallback on a usage limit.** A role may name a second model. The Factory polls bb's usage limits every five minutes and starts new work on the other model when the active one's account is used up; limits survive a plugin reload, and a standing agent returns to its active model at the end of a turn once it has usage again. A model-specific cap can move Fable to Opus in the same chat. A reported account-wide Claude cap holds both models. A backup on another provider uses a replacement chat and handoff. New Factory threads prefer the backup while the original model is known to be capped.
- **Stage failures.** A failure that survives provider recovery stays on the ticket and goes to the Architect. The Architect can retry the turn in BB or restart a missing stage from the Factory. Existing failure inbox rows still support their original retry action.
- **Waiting for usage.** Roles may opt in to Wait for reset after their configured models are exhausted. The Factory records the exact failed request in SQLite. BB owns the durable retry queue and sends at the latest reported blocking reset plus 30 seconds. If the blocking windows omit a future reset, the Factory uses Claude’s five-hour reset from the failed turn’s error detail or schedules another attempt in an hour. `bb solo-factor quota wake-claude` applies after the founder switches accounts. It releases only the project's recorded Claude waits and starts a fresh Claude process on the active login. Leave BB's global Provider Retry disabled when Factory roles independently decide between a backup and a wait. When an identical retry is already queued, the Factory reuses its queue entry.
- **Standing agent takeover.** From a chat in the previous agent's workspace on the newly configured provider, `bb solo-factor agent adopt <agent-id>` replaces the registration without calling the previous chat. The CLI prints the shared memory and source transcript. Automations address the role and follow the new registration.
- **Tools are scoped.** Stage threads get report, ask and message. Standing agents also get enqueue and status. Other threads get nothing and use the CLI.
- **The inbox spans projects.** It is the founder's single queue.

## Memory, pauses and holds

macOS only: where the free-memory reading is unavailable, none of this acts.

- **Under the floor** (`minFreeMemoryPercent`), every 2 minutes at most, one running stage pauses: backlog bugs first, then the lowest priority. Never a ship stage, a stage whose background command is in flight, a ticket the founder is working with, or the last stage in flight. A pause stops the thread; the same thread carries on once memory is 5 points above the floor.
- **Within 15 points of the floor**, stages start one a minute, so each start shows in the next reading.
- **The founder's ticket goes first.** Writing in a ticket's thread, answering its inbox entry or sending check notes marks it (`founderAt`) until it finishes: it skips the floor and the cap. `bb solo-factor founder <KEY>` marks one by hand, `--off` undoes it.
- **By hand:** `pause` frees a stage's memory now; `hold` keeps a ticket from starting or resuming, and lifts on its own after 30 minutes with memory back, or 4 hours; `hold --until-release` stays until `--release`.

## What a ticket took

`scripts/usage-scan.mjs` reads the session logs Claude Code and Codex keep under the home folder, in its own process, and caches what it counted beside the plugin's database. It keeps counts, times, models, session ids, branches and folders, never text. The first read can take minutes; later ones read only what was appended. `src/factory/ticketStats.ts` prices tokens from a table of list prices: a yardstick, not a bill. Models missing from the table count tokens but no cost.

## Issue owners

Every ticket has one thread the founder talks to: its **issue owner**. A stage marked `owner` makes the thread that runs it the owner from then on; by default that is plan review. A ticket whose plan was reviewed elsewhere gets an owner thread in its workspace the first time one is needed.

- **Only the owner reaches the inbox for its ticket.** `factory_ask_founder`, `factory_ask_owner` and a blocked report from any other thread on the ticket go to the owner, and the ticket shows as with its owner until the owner replies to the stage, sends the builder work, or asks the founder.
- **The founder's notes on a check go to the owner.** The owner plans the change and messages the builder's stage, which is what moves the ticket back to that stage. The same message reopens a ticket that already shipped. If nothing should change, the owner reports "complete" and the check returns to the founder with the owner's reason.
- **Follow-up under a new ticket.** `factory_follow_up` on a shipped ticket creates the new ticket on the pipeline that follows the owner stage, in the same workspace, rebinds the owner thread to it, renames the workspace, archives the shipped ticket and starts the builder on the owner's handoff.
- **Names.** A thread is titled with its role (`Issue owner`, `Execution`, `Code review`, `Ship`); the workspace is named for the ticket with `environments.update`, once bb has assigned the worktree.
- **The factory still moves tickets.** The owner never starts a stage. A separate code reviewer always runs; findings go to the builder directly.
- **The ticket note.** The owner keeps a short note through `factory_ticket_note`. The engine stores it and appends it to everything it hands the owner, so it survives compaction.
- **A reply in the thread answers the inbox.** When the founder starts a turn in a thread that has one open ask, the ask closes with no answer stored. With several open, none closes. A message that carries a reply pill answers only that pill's ask. bb raises no event for that, so on `thread.active` the server reads the thread's latest `client/turn/requested` event and checks its initiator.

## Small bugs

A ticket on the `small-bug` pipeline gets no workspace. It is attached to the next planned ticket whose build has not started, in the lane named or in any lane, and every stage of that ticket is told to cover it. With no planned ticket coming up it runs alone on the `fix` stage, whose builder owns it.

## Tickets

A project keeps its tickets as files in its planning repository: `Tickets/<KEY> - <title>/ticket.md`, with the plan (`plan.md`) and mockups beside it. `ticket.md` is YAML frontmatter from a closed set (`key title type status priority shelf rank project blocked_by duplicate_of created closed branch pr`; `shelf` is the ticket's backlog category, one of the project's `backlogCategories`, required for status backlog; the tools and CLI call it `category`) and a body ending in an append-only `## Activity` list. "In progress" is never stored: the factory derives it from the lanes. Done and canceled tickets keep their folders; there is no archive.

- **One writer.** The plugin is the only process that writes ticket files (`src/factory/ticketStore.ts`). Every change runs through one lock per tickets folder, so keys (`max + 1` over the folder names, including folders without a `ticket.md`) never collide. Files are replaced atomically. Readers (scripts, skills, a notes app) read the files directly.
- **Commits are batched.** Changed paths are committed by the project's `vaultSyncCommand` (the planning repository's `sync.sh`, written by `kit/planning-init.mjs`), run in that repository's root as `<cmd> -m <message> -- <paths>`, about 1.5 s after the last change. A failed commit stays pending and is retried. Live factory state (lane, stage, waits) stays in SQLite, so routine movement makes no commits.
- **Settings:** `ticketsPath`, `vaultSyncCommand`, `ticketKeyPrefix`, set with `bb solo-factor tickets-config`. With no `ticketsPath` the ticket tools are not offered.
- **Surfaces:** `bb solo-factor ticket new|show|list|set|block|unblock|rank|note`, and the agent tools `factory_ticket_new`, `factory_ticket_read`, `factory_ticket_update` (fields, blockers, order) and `factory_ticket_comment` (Activity). Standing agents, owners and stages get all four; side threads get read only. Activity is signed with the caller's name (`engine.actorName`).
- **Order** inside a status + priority group is the integer `rank`, lower first. A move takes the midpoint between neighbours and renumbers the group by 1000 only when there is no gap. A ticket that changes status or priority goes to the bottom of its new group.
- **Screens** (`src/app/tickets.tsx`). The **Board** (the swimlanes page, renamed) holds filed, in-flight and parked (`later`) work. The **Backlog** shows status `backlog` only: a column per **backlog category**, in the order set in Factory settings (`backlogCategories`; by default Ideas, Product backlog, Bugs & tech debt), and a row per priority with empty rows hidden. Cards are bordered, ordered by rank within a cell; desktop drags move a card before another (taking its priority and category) or into an empty cell (that priority and category); on a phone the categories are tabs, so each card is drawn once. **Done** lists done and canceled tickets, newest first, searchable. The **ticket panel** edits title, status, category, priority and type inline, and the ticket's text (the body above Activity) with Edit, a rich-text editor over markdown (`src/app/ticketBodyEditor.tsx`, Milkdown; headings, bold, lists and links show formatted, `## ` and `- ` convert as typed, toolbar and shortcuts), Save and Cancel pinned to the panel's bottom edge; the save is markdown in which every top-level block he did not change keeps its original text byte for byte (`src/app/markdownStitch.ts`), so opening and saving without an edit writes nothing; a save carries the body it started from and is refused if the file's body changed since (Activity added meanwhile is kept, since a save never touches it). It shows blockers, branch, PR link, body, plan (folded), mockups and activity. Moving a ticket to the backlog without a category asks for one, prefilled from its type (`bugs` for defects and chores, else `product`). The panel opens from the Backlog, Done, and any Board card (the whole card, 29 Nov 2026). **Leaving the Board** (status backlog, later, done or canceled, from the panel or a backlog drag): `engine.boardHold` refuses it with one plain line, shown in the panel, while the Factory has started the ticket or the ticket it rides with; otherwise the ticket file changes first and `engine.releaseQueued` drops its queued item (riders re-home through `rehome`) or takes it off a waiting host's riders, then re-sequences. "In progress" is derived and never set. **New ticket** on the Backlog (`src/app/newTicket.tsx`, RPC `ticketCreate`) files through the store: title, type, priority, status (backlog by default, filed for the Board, later), category defaulting from the type, optional project, and the three sections in the rich editor, assembled with `templateBody`; its panel opens. The founder's edits are signed "Founder".
- **The Factory closes what it ships.** When a ticket's pipeline finishes and its last report names the merged pull request, the ticket and the small bugs riding with it are set done in their files, signed "Factory", with that pull request number. A finish with no pull request in the report (a lone small bug's fix stage that pushed without shipping) leaves the ticket open with a note. Closure does not depend on the ship skill remembering.
- **The Factory follows its own tickets.** With a tickets folder, the tracker check (`followTracker`) reads ticket statuses from the files and runs no `trackerStatesCommand`: a ticket set done or canceled closes its lane item, and a wait on it clears.
- **Waits hold the build, not the plan review**. A ticket's waits (its open `blocked_by` tickets plus any added by hand) are checked by `stillWaiting` only from the build stage on: a planned ticket's plan review starts as soon as its lane is free, and `forward` holds it queued at the build with "build waits until X is done". A wait clears when the other ticket closes, whether the waiting ticket is queued or still in plan review. A small bug never rides with a ticket that has waits. `bb solo-factor wait-set <KEY> [--on <KEY>]...` replaces a ticket's waits (none clears them).

## Standing agents

Six by default; most projects start two. The **Architect** (id `architect`) decides what becomes work, files and plans every ticket itself and queues it; the **Observer** (id `observer`) reads what real users did each day, runs the other recurring checks and hands everything it found to the Architect, and the **Mechanic** (id `mechanic`) understands how the factory is built and keeps improving the whole kit: this plugin, the skill library across projects, and the checks. It runs the weekly retro and takes the founder's factory requests. Its work crosses projects, so it works in its own worktree of whichever repository it changes. Scheduled work reaches them through bb Automations running `bb solo-factor prompt <agent> "…"`, which starts the agent if it has no thread. A message to an unstarted standing agent starts it too.

A standing agent is a pinned thread in the project's main checkout, started from the page. Its first prompt names its charter skill and its memory file. "Fresh thread" asks the current thread to write everything it knows to the memory file; when that thread goes idle, a new thread starts from the file and the old one is unpinned.

## What the factory deliberately leaves to others

| Need | Who does it |
|---|---|
| Workspace sidebar, tabs, run script | bb's Conductor layout plugin (on bb's main branch, not yet in 0.49); until then bb's sidebar groups threads by worktree |
| Cap on running threads per machine | bb's built-in Concurrency limit plugin |
| Scheduled prompts (weekly retro, triage) | bb's built-in Automations plugin, running `bb solo-factor prompt <agent> "…"` as a script |
| Notifications to phone and desktop | bb's built-in Push notifications plugin (the factory calls it) |
| Pull request status | bb's built-in GitHub PR status plugin |
| Taking turns for dev deploys and merging | `kit/turn.mjs` and `kit/ship-turn.mjs`: file-based turns shared by every worktree of a repository, expiring on their own |
| Which tickets may run side by side | `kit/sequence.mjs` validates the Architect's schedule against plans' declared files, branches' real changes and tickets' blockers, then calls `bb solo-factor sync`. The engine only runs the lanes it is given |
| Tickets | The plugin itself: files in the planning repository (see Tickets above). `kit/tickets.mjs` reads them for the scripts |
| How to plan, review, build, ship | Skills: the bundled defaults in `skills/`, or the project's own. Never the engine |
| Everything specific to one project | That project's `FACTORY.md` |

## Experimental bb APIs in use

- `app.slots.experimental_appOverlay` mounts the inbox chime once per window, so it plays on any page.
- `experimental_appOverlay` also mounts the Run watcher, which lists each thread's terminals and listens to `thread:changed` for `terminals-changed`.
- `app.contentScripts` with `experimental_setThreadRowStatus` puts the "Run is up" mark on a thread row. It is the only way a plugin can decorate a row, and it has no SDK client, so it hands its setter to the overlay.
- `navigate.experimental_openTerminal` shows the Run terminal beside the Factory page.
- `useComposers()` finds the thread's composer once it is on screen, and `composer.replace` puts an inbox draft into it. `app.composer.customize({ banners })` shows the open ask above a thread's composer.
- `sdk.projects.attachments.upload` stores a file the founder attaches; the uploaded record is passed to `threads.send` as an input part.

- `app.slots.navPanel({ experimental_useBadge })` for the rail count.
- `threads.interactions.list` result shape is read defensively.

Everything else is on stable SDK surfaces.
