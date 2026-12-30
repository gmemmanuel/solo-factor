# Making the factory yours

The factory is meant to be changed. You installed it from your own clone so
that you, or your Mechanic, can change any part of it. This page says what
there is to decide and where each kind of change belongs.

## The smallest lever that works

| You want to change | Change this | Reach |
|---|---|---|
| A command, a path, a rule about your project | `FACTORY.md` in your repository | one project |
| Which model plays a role, or its fallback | the Factory settings page, or `bb solo-factor role` | one project |
| Which skill a stage uses | `bb solo-factor stage <stage> --prompt …` and the "Stage skills" table in `FACTORY.md` | one project |
| How much runs at once (the stage cap, the free-memory floor) | `bb solo-factor config`, the Factory settings page | one project |
| A ticket's cost line, a stall watcher | `bb solo-factor config --ticket-cost-command …`, `--watch-command …` | one project |
| A script's setting (planning repository, base branch, CI check, lane limit) | `factory.config.json` in your repository | one project |
| Where tickets live, the key prefix, backlog categories | `bb solo-factor tickets-config`, the Factory settings page | one project |
| What a script enforces | `scripts/factory/` in your repository; or `kit/` in your clone, then reinstall | one project; or all |
| How planning, review, build or ship is done | the skill in `skills/` (or your project's own skill) | every project on this machine |
| What a standing agent is for | its charter in `skills/` | every project |
| Stages, pipelines, roles, standing agents that exist by default | `src/factory/defaults.ts` | new projects |
| How tickets move, what the inbox does, the page | `src/factory/engine.ts`, `app.tsx`, with tests | everything |

After changing a skill or code in your clone: `npm run verify`, then
`bb plugin build` and `bb plugin reload solo-factor`.

## Decisions to make on day one

The Mechanic asks these during onboarding and recommends an answer for each.

1. **Models per role, and fallbacks.** The pipeline assumes reasoning is
   spent on planning and review, and that a builder executes a contract.
   If your builder is as strong as your Architect, tiers matter less; if it is
   much weaker, plans must be filled in more completely.
2. **The founder gate.** By default you try every ticket that changes a
   screen or its words, and nothing else. Stricter (every ticket) is safe
   and slow. Looser (none) is right only for a prototype.
3. **Who merges.** Letting the ship stage merge on green CI removes the last
   hand-carry. It is only as safe as your CI.
4. **What agents may do unasked.** Deploying to a dev environment and
   seeding test accounts make agent-run QA possible. Anything touching
   production or real users' data should need you.
5. **Tickets.** The factory is the ticket system: a Backlog page, a Board,
   and one folder of plain files per ticket in your planning repository.
   There is no connector to an outside tracker. If you use one today, move
   the open work in and stop using it for this project. Filing by an agent
   always starts with your approval; you can file directly from the Backlog.
6. **The planning repository.** Tickets, plans and decisions live in their
   own repository, on one shared branch, and each ticket's plan sits in its
   ticket folder. This is not optional: a review recorded in a plan must
   not change the commit it reviewed, and plan edits should not flood your
   product's history.
7. **Standing agents.** Start with the Architect and the Mechanic. Each one
   you add is a thread that will ask for your attention.
8. **Concurrency.** The factory starts every ticket whose waits are clear,
   highest priority first, while the machine has memory free, up to a cap
   on working stages. Start with a low cap (three or four): at first your
   attention is the limit. `bb solo-factor config --max-running-stages <n>`
   and `--min-free-memory <percent>` set both.
9. **What a ticket cost, and what is stuck.** Two optional project commands:
   a cost command whose first line is shown on a shipped ticket's change
   note, and a watch command, run every minute, whose new lines reach the
   Mechanic (for a stall nobody is looking at). The factory supplies the
   slot; what they measure is yours.

## Using your own skills for a stage

If your project already has a planning, review or shipping skill, keep it:

```sh
bb solo-factor stage plan --prompt 'Use the `my-plan` skill to plan {key}: {title}.\n\n{brief}'
```

The prompt takes `{key}`, `{title}`, `{brief}`, `{previous}` (the previous
stage's handoff) and `{lane}`. Your skill needs to do two things the factory
relies on:

- **Report with the factory's tools** (`factory_stage_done` and friends; the
  bundled `factory` skill is given to every stage thread and explains them).
- **Not do the factory's job:** no starting its own reviewer, no opening a
  pull request before the ship stage, no waiting for a person to confirm
  each step. Nobody is watching a factory thread.

## What transfers, and what you will rewrite

Honest notes from generalizing this out of one project:

- **Transfers as is:** the engine; the worker protocol; the charters; the
  scripts (plan lookup, review receipts, merge and dev turns, swimlane
  scheduling); the plan contract and implementer tiers; "reviewers fix what they find and
  return only product forks, scope changes and contradictions"; one review
  pass; the issue owner; the founder gate.
- **Needs your project's facts** (that is `FACTORY.md`): every command, the
  tracker, the merge path, test accounts, what counts as a live check.
- **Needs building per project**, and the Mechanic owns getting it built
  during setup: the Observer's checks (they depend on where your evidence
  lives; the Observer proposes and schedules them), a deploy runbook, a UI
  preview harness, a live check for behaviour tests cannot prove, and
  wrappers so your deploy commands take their own turn.
- **Assumes GitHub** for the merge turn (pull requests, check runs). A
  repository with a merge queue should use the queue instead.
- **No outside tracker.** Tickets are the factory's own files. There is no
  sync to Linear, Jira or GitHub Issues.
- **Proven on one AI-native product.** The parts that assume it are named:
  the Observer reading traces, live checks of model behaviour, blinded
  assessment. Nothing else requires an AI product, and none of those is
  switched on by default.
- **Assumes a single founder.** The inbox, the gate and the charters address
  one decision-maker. A team needs routing this does not have.
- **Assumes git worktrees and pull requests.**

## Optional extras

**Group the Board by product area.** A ticket's `project` field is its area.
Once an open ticket has one, the Board groups by area, with a "Group by" menu
to switch back to scheduling lanes, where queue order is changed.

**Wake the Compute Wizard on sustained load.** `scripts/compute-pressure-watch.mjs`
takes one CPU reading per run and prompts the Compute Wizard only after about
15 minutes of heavy load, at most every 90 minutes. It never stops a process.
Run it every five minutes on the computer that runs bb (macOS), from your
factory clone:

```sh
bb automation create --project <id> --name "Compute pressure" \
  --cron "*/5 * * * *" --timezone <your timezone> \
  --script-file scripts/compute-pressure-watch.mjs --interpreter node
```

**See who spent the test budget.** Clicking a bar on either spend chart on the
Performance page lists that period's tickets and standing agents. Agent tokens
need no setup. For test-run costs, have your `--qa-spend-command` also print,
when `FACTORY_QA_SPEND_DETAILS=1` is set, a line `qa-details-v1` followed by one
line per ticket or thread and day: `qa-detail`, a tab, then JSON such as
`{"day":"2026-01-31","key":"APP-12","threadId":null,"credits":0.4,"paid":0}`.

**Message your Architect from Claude.** `integrations/architect-mcp/` is a small
connector you host on your own Cloudflare account. Claude can send your
Architect a message; it cannot read anything back. Nothing is installed or
deployed unless you do it: see its [README](../integrations/architect-mcp/README.md).

## Taking updates from upstream

Your clone is a fork. Add the original as `upstream`, and pull on a branch:

```sh
git fetch upstream && git checkout -b take-upstream && git merge upstream/main
npm run verify && node scripts/live-check.mjs
```

Skills you edited will conflict where upstream changed them too; that is the
cost of owning them. Changes that would help anyone are welcome back as pull
requests.
