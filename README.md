# Solo Factor

<p align="center"><img src="docs/assets/factory.svg" alt="Tickets ride a conveyor belt through five stations: plan review, build, code review, you try it, and ship. A line underneath shows your attention, lit only at the one station that needs you." width="100%"></p>

> I outgrew Conductor and the labs' own desktop apps. Optimizing for the
> solo factor, on bb, was the obvious next step.

**A software factory for a solo founder, as a [bb](https://getbb.app) plugin.**
The solo factor is the one thing that does not scale: your attention.
Tickets move through plan, plan review, build, code review and ship without
you carrying them from agent to agent. Every stage is a fresh agent on the
model you chose for that role. You are asked only for product decisions, in
one inbox, and you try anything your users will see before it ships.

It was built while shipping a real, AI-native mobile app to real testers, with agents
doing nearly all of the engineering and one person deciding what to build.
Everything here exists because something went wrong without it.

> **Status: first public draft.** The engine runs a real project daily. The
> bundled skills, the scripts, the onboarding and the mobile pack were
> generalized from that project and have not yet been run on a second one.
> Expect to adjust them; that is what the Mechanic is for.

## What you get

- **Swimlanes.** A lane is an area of your product. Everything that can run
  does, highest priority first, for as long as your machine has memory free.
  A ticket that would collide with another (the same files, or a
  dependency) waits for it. Every plan declares the files it
  will touch; a script finds the overlaps and each ticket's blockers, the
  Architect judges which are real collisions, and the script refuses a
  schedule that contradicts the evidence.
- **Rules that are scripts, not reminders.** An agent told to "make sure
  the review covers this commit" will sometimes not. So the rules that
  matter are scripts that refuse: which plan belongs to a branch, whether a
  review is recorded for the exact commit being shipped, whose turn it is to
  merge, whose turn it is on a shared dev resource. See [`kit/`](kit/).
- **Tickets, built in.** No outside tracker. A Backlog page (ideas and
  unscheduled work, by category and priority) and a Board (the swimlanes).
  Each ticket is a folder of plain files in your planning repository, with
  its plan and reviews beside it, edited in a rich-text panel or by agents,
  and committed on every change. The factory closes a ticket when its ship
  report names the merged pull request.
- **Work that survives the night.** A stage that hits a usage limit waits
  for the reset or moves to its backup model; a dropped connection is
  retried; long commands run in terminals that outlive a turn; a stage that
  is waiting on another agent says so and is checked on.
- **What each ticket took.** A shipped ticket's change note says how long it
  took, where the time went (agents working, tests, CI, waiting for you), the
  tokens its agents used and what those would cost at API list prices. A
  **Performance** page shows merged work, tokens and ticket types by day,
  week and month. The counts come from the logs Claude Code and Codex already
  keep on your machine; only counts, times, models and folders are read, and
  nothing leaves it.
- **What is stuck.** A watch command, run every minute, tells the Mechanic
  about a stall nobody is looking at. When the factory has room and nothing
  planned to fill it, the Architect hears so.
- **A machine you can still use.** A meter at the top of bb shows CPU load, free
  memory and disk. Below the memory floor the factory pauses the least important
  running stage and resumes it in the same thread when memory frees. A ticket
  you are working with yourself is never paused. You can also pause, hold or
  pin a ticket, or cap a lane, by hand.
- **An FYI section** in the inbox, for news with nothing to decide, and a
  broadcast that reaches every running stage at once when a rule changes or
  an outage ends.
- **Blinded assessment as a service.** `bb solo-factor assess` hands a
  folder of packets to independent assessors the builder never talks to,
  for judging output a test cannot.
- **A pipeline of independent agents.** Each stage runs in its own thread,
  in the ticket's own git worktree. A reviewer never shares context with the
  author it reviews, and reviewers fix what they find instead of handing it
  back.
- **A model per role.** Strong models plan and review; cheaper ones build
  from a contract. Plans declare an implementer tier, and the tier picks the
  builder. Each role can have two models: you choose which one runs, and the
  other takes over when its account's usage runs out. The factory reads each
  account's usage from bb, so new work avoids an account that is used up.
- **One inbox.** Decisions arrive with the situation, the options as your
  users would experience them, and a recommendation. Your answer goes back
  to the thread that asked. Stalls and failures land there too. Mockups open
  from the entry, on a phone as well, and an urgent ask can also ping you in
  Slack if you save a webhook link.
- **Conversations.** Channels of titled discussions with your standing
  agents, separate from decisions. Start with a message, choose who answers,
  attach files, and read every reply in one place, on a phone as well. A
  discussion outlives the agent's thread. A written answer in the Inbox
  carries on here, and the Architect or Mechanic can open a topic with you.
- **An owner per ticket.** The agent that reviewed a ticket's plan fields
  its builder's questions and your feedback until it ships, so technical
  questions stop reaching you.
- **You try it before it ships.** A ticket that changes a screen waits at a
  gate with a before/after image, a test account and numbered steps. Send
  notes back and the next check says what changed for each one. No agent can
  undo your approval.
- **Standing agents** that run for weeks, each with a memory file in your
  repository:

  | Agent | Job |
  |---|---|
  | **Architect** | Holds the picture. Decides what becomes work, files and plans every ticket, sets the lanes. |
  | **Mechanic** | Improves the factory itself: the plugin, the skills, the checks. Onboards your project and runs a weekly retro. |
  | **Observer** | Reads what real users did each day, plus errors and feedback, and hands findings to the Architect. |
  | **Deployer** | Releases when you ask, by your runbook. Never on its own. |
  | **Integrator** | Keeps dependencies and tooling current. |
  | **Compute Wizard** | Keeps the machine the factory runs on responsive and healthy. |
  | **Adviser** | Researches, thinks through strategy and makes mockups when you ask. Never starts work on its own. |

- **Process skills you can read and change.** How to plan, review a plan,
  build, review code, ship, schedule and diagnose a bug are plain markdown
  in [`skills/`](skills/). Your project's own skills replace any of them.
- **A mobile pack.** Release routing (over-the-air or store build), UI
  previews without a device, performance and gesture guidance for React
  Native / Expo apps, in [`packs/mobile`](packs/mobile/).

## How a ticket moves

[![One ticket moving through the factory: the Observer notices a double-applied coupon, the Architect plans it, a swimlane builds it, you make one decision and try it, and it ships.](docs/assets/flow.gif)](https://gmemmanuel.github.io/solo-factor/)

Six agents touch the ticket. You are needed twice. [Step through it yourself.](https://gmemmanuel.github.io/solo-factor/)
(A coded sketch with sample data, not a recording.)

The real pages, with the same sample project:

| Inbox: one decision, one thing to try | Board: what runs, what waits, what merged |
|---|---|
| ![The Inbox page: a decision from the Architect and a ticket waiting for the founder to try, with its before and after image and an Approve and ship button.](docs/assets/screen-inbox.png) | ![The Board page: three lanes, a ticket waiting for the founder, queued tickets that say what they wait on, and a finished ticket with a What changed button.](docs/assets/screen-board.png) |

![The Conversations page: channels on the left, the topics of one channel, and an open discussion where the Architect recommends an approach and answers a question.](docs/assets/screen-conversations.png)

![The Backlog page: tickets not yet scheduled, in columns by category (ideas, product backlog, bugs and tech debt) and rows by priority, with a New ticket button.](docs/assets/screen-backlog.png)

## Three repositories

Solo Factor is opinionated about where things live:

| Repository | Holds | You change it when |
|---|---|---|
| **The factory** (your fork of this one) | The plugin, the skills, the scripts | You want the factory to work differently |
| **Your product** | Code, plus `FACTORY.md`, `factory.config.json` and `scripts/factory/` | A ticket ships |
| **Planning** | Tickets, each ticket's plan and reviews, decisions, product documents | Something is decided |

Planning is separate on purpose. Tickets and plans change many times a day,
by many agents at once, on one shared branch. Code changes on branches, one
reviewed pull request at a time. Mixed together, plan edits flood your
product's history. The Mechanic creates the planning repository during
setup if you do not have one.

## Quick start

Needs bb 0.49 or later, a git project, and at least one agent provider
(Claude Code, Codex, or anything bb runs).

**1. Fork, clone, install.** Fork
[gmemmanuel/solo-factor](https://github.com/gmemmanuel/solo-factor) first:
you are meant to change this.

```sh
git clone https://github.com/<you>/solo-factor.git factory
cd factory
npm install
bb plugin install .
```

Pages appear in bb's navigation rail: **Inbox**, **Conversations**, **Board**,
**Backlog**, **Done**, **Performance** and **Agents**. Pick your project.

**2. Start the Mechanic.** Agents → Mechanic → Start (or
`bb solo-factor agent start mechanic`). Tell it:

> I'm new to the factory. Set it up for this project.

It explains how the factory works, reads your codebase and how you already
work with agents (your `AGENTS.md`, skills, CI, commit history), creates
the planning repository and points the ticket system at it, installs the
scripts into `scripts/factory/`, and writes a
[`FACTORY.md`](templates/FACTORY.md) profile in your repository: the
commands that verify work, where plans and tickets live, what agents may do
unasked. It tells you where your existing instructions conflict with a
pipeline nobody is watching, and what it would change. Then it works down a
setup list of what your project lacks: turn-taking for shared dev
resources, a way to render screens without a device, a deploy runbook, the
Observer's checks.

**3. Answer its questions in the inbox.** These are the choices only you can
make:

| Choice | Its recommendation, usually |
|---|---|
| Which model plays each role, and its second model | Strongest on Architect, plan review and code review; cheaper on tier 1 builds and ship |
| What you must try before it ships | Anything that changes a screen or its words |
| Who merges | The ship stage on green CI, once you have watched a few tickets |
| What agents may do unasked in dev | Deploy to dev, seed test accounts; never touch production |
| Which standing agents to start | Architect and Mechanic now; Observer when there are real users |
| How much runs at once | A cap of 3 or 4 working stages to start |
| Where the planning repository lives, and its ticket prefix | Beside your product repository; a short prefix such as `APP` |
| Move open tickets in from your old tracker, or start fresh | Move them in, and stop using the old one |
| Keep your own skills or use the bundled ones, per stage | Yours where they exist and are good |

**4. Start the Architect** and bring it one small, real change. It files,
plans and queues the ticket; the pipeline does the rest. That first ticket
is the test of your profile: every question a stage asks that the profile
should have answered becomes a line in `FACTORY.md`.

**5. Make it yours.** When something about the factory annoys you, tell the
Mechanic. It changes the profile, the configuration, a skill or the engine,
whichever is smallest, in your clone, and proves the change. It also runs a
weekly retro on what cost you attention.

More: [docs/CUSTOMIZING.md](docs/CUSTOMIZING.md).

## How it fits together

```text
You ──► Architect ── files, plans, queues ──► swimlanes
                                                 │  each ticket: its own worktree
                                                 ▼
        plan review ─► build ─► code review ─► (you try it) ─► ship
        (issue owner)     │          │
                          └── questions go to the issue owner, not to you

Observer ── what users did, errors, feedback ──► Architect
Mechanic ── retro: what cost attention ──► changes to skills, profile, engine
```

Four layers, four owners:

| Layer | Lives in | Holds |
|---|---|---|
| **Flow** | the plugin's engine | lanes, stages, handoffs, the inbox, gates. No opinion on how work is done |
| **Process** | `skills/` in your clone | how to plan, review, build, ship; the standing agents' charters |
| **Enforcement** | `kit/`, installed into your repository as `scripts/factory/` | the rules that must not depend on an agent remembering them |
| **Project** | `FACTORY.md`, `factory.config.json` and your own skills, in your repository | commands, paths, rules, your stack |

## The scripts

Plain Node, no dependencies, tested (`npm run test:kit`). Onboarding copies
them into your project; they are yours to change.

| Script | What it refuses |
|---|---|
| `plan-doc.mjs` | Guessing which plan a branch belongs to. Exit 0 is `plan.md` in the branch's ticket folder, exit 3 a small-bug ticket, exit 1 anything else: a missing plan is never small-bug evidence |
| `plan-surfaces.mjs` | A plan that does not declare the files it will touch, or declares a path that cannot exist |
| `review-receipt.mjs` | Shipping a commit no review covers. A review ends with a receipt bound to the exact commit; later changes need a recorded closeout; a blocked review never ships |
| `ship-turn.mjs` | Two branches landing at once. One turn from "merge base" to "merged", so CI tests the tree that lands; merges itself on green |
| `turn.mjs` | Two branches using one dev deploy slot, staging database or device at the same moment. Turns expire, so a dead session cannot block the rest |
| `sequence.mjs` | A swimlane schedule that is stale, leaves a ticket out, reshuffles running work, or ignores a blocker or an unjudged file overlap |
| `planning-init.mjs` | (setup) Creates the planning repository: a Tickets folder, a decision log, and the `sync.sh` the factory commits with |

## For agents and scripts

Factory threads get native tools (`factory_stage_done`, `factory_ask_founder`,
`factory_ask_owner`, `factory_message`, `factory_reply_to_discussion`, and for
standing agents `factory_enqueue` and `factory_status`). Everything is also on the command
line:

```sh
bb solo-factor status
bb solo-factor ticket new --type bug --title "Coupon applies twice" --priority high
bb solo-factor enqueue APP-12 "Coupon applies twice" --lane Checkout --pipeline planned --tier 1
bb solo-factor role ship --provider codex --model <model-id> --reasoning low
bb solo-factor stage plan --prompt 'Use the `my-plan` skill to plan {key}: {title}.\n\n{brief}'
bb solo-factor prompt observer "Run the daily review."     # for scheduled automations
bb solo-factor inbox
bb solo-factor help
```

| Pipeline | Stages | Use for |
|---|---|---|
| `planned` (default) | Plan review → Build → Code review → Ship | A ticket the Architect planned |
| `full` | Plan → Plan review → Build → Code review → Ship | A ticket with no plan yet |
| `reviewed` | Build → Code review → Ship | A plan already reviewed elsewhere |
| `small-bug` | Fix | A fix too small to plan; rides with the next planned ticket |

Roles, stages, pipelines and standing agents are configuration, stored per
bb project.

## Coming soon

- **A reference UI preview harness** for the mobile pack, so the founder's
  before/after image works on day one.
- **`bb solo-factor init`**: the mechanical half of onboarding in one command.
- **More than one decision-maker.**

## Works well with

All built into bb: **Concurrency limit** (cap running threads),
**Automations** (schedule the Observer's checks and the weekly retros),
**Push notifications** (the inbox on your phone), **GitHub PR status**.

## Development

```sh
npm run verify                  # typecheck, engine tests, script tests, build
node scripts/live-check.mjs     # end to end on a throwaway bb server, with a fake model
```

Read [AGENTS.md](AGENTS.md) before changing anything, then
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [LEARNINGS.md](LEARNINGS.md),
which records what bb's plugin SDK does that its documentation does not
make obvious.

## License

MIT.
