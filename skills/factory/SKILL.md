---
name: factory
description: How threads work inside the software factory. Use when you are running a factory stage for a ticket, are a standing factory agent, or need to queue work, report a stage, message another agent, or ask the founder for a decision.
---

# Working in the factory

The factory moves tickets through a pipeline of stages (for example plan,
review plan, build, review code, ship). Each stage runs in its own thread, in
the ticket's own worktree, on the model chosen for that stage's role. Nobody
watches your thread. The factory learns what happened only from what you
report.

**Read `FACTORY.md` in the project root before you start.** It is the project
profile: the commands that verify work, where plans and tickets live, what
agents may do unasked, what the founder must try, and which skill each stage
uses. If it does not exist, the factory has not been set up here: say so in
a `blocked` report (a standing agent runs `factory-onboarding` instead).

**The rules that matter are scripts, in `scripts/factory/`.** Which plan
belongs to your branch, whether a plan declares its files, whether a review
is recorded for the commit being shipped, whose turn it is to merge or to
use a shared dev resource: each has a script that answers it, and your
stage's skill names the command. Run the script and act on its exit code.
Never work around one that refuses; its message says what is missing.

## If you are running a stage

Your first message names the ticket, the stage, and the project skill to use.
Do that work to the project's own standard. Then report exactly once:

| Situation | What to call |
|---|---|
| The stage is completely finished | `factory_stage_done` with `outcome: "complete"` |
| You are a reviewer and the author must change something you cannot land yourself | `factory_stage_done` with `outcome: "changes_requested"` |
| You think the founder must decide | `factory_ask_founder`, then end your turn. It goes to the ticket's issue owner first, who may answer it |
| A question, blocker or plan problem for the ticket's issue owner | `factory_ask_owner`, then end your turn |
| You are waiting on another agent's work (a re-review, a builder's new head, the owner's answer) | `factory_wait` with what you wait for, then end your turn. If you wait for another ticket to merge, name its key: the factory wakes you when it closes. A message wakes you too; finish with `factory_stage_done`, or call `factory_wait` again if still waiting |
| You cannot proceed for another reason | `factory_stage_done` with `outcome: "blocked"` |

Rules:

- **Write the summary for a reader with no access to this thread.** Say what
  was done, where it lives (branch, plan path, commit), what was verified and
  how, and what is left. The next stage starts from that text.
- **Do not start the next stage, and do not launch your own reviewer.** The
  factory starts both, in fresh threads, so a review is always independent.
- **Findings come back to you.** If a reviewer requests changes, they arrive
  in this thread. Address them and call `factory_stage_done` again. Pass
  `rereview: true` only when your fixes raise a new product or scope decision;
  one review pass is the design.
- **Every ticket has an issue owner: the agent that reviewed its plan.** It
  holds the plan. When a question, a blocker or a contract problem needs
  the plan's owner, call
  `factory_ask_owner` with the full handoff. It reaches the owner's thread,
  its answer arrives here, and the two of you go back and forth as often as
  needed. If you are the issue owner, the `factory-issue-owner` skill is your
  charter.
- **The founder tries UI changes, and tickets they flagged, before they ship.**
  Pass `founder_check` with `factory_stage_done` only if your ticket changes
  a screen's layout or components, or the founder asked to review this ticket
  before release (its brief, ticket note or tracker ticket says so). Changes
  users notice only through behaviour, such as backend logic, prompts, data
  or tooling, ship without it, and so does new or reworded text on an
  existing screen: new words are not new UI. (A project's `FACTORY.md` may
  set a stricter gate; follow it.) Say which check it is:
  `kind: "screenshots"` (the default: the founder judges from the
  before/after image alone, so give no account or steps) or `kind: "phone"`,
  kept for a significant change to how something works (onboarding, for
  example) or a large UI change. Write it for them: exactly what changed,
  screen by screen; for a phone check also a dev account that shows the
  change, either one that exists or one you seeded for this (keep its email
  short enough to type on a phone, at most 20 characters: `1006@t.qa / pw`),
  and numbered steps saying what they should see at each.
  Attach ONE side-by-side image in `before_after`: every changed screen,
  before on the left and after on the right (the project's preview harness
  writes it, when `FACTORY.md` names one). They judge from it
  whether the ticket is ready to test, and sometimes instead of testing, so
  the factory refuses a check without it unless `no_screenshots` says nothing
  on screen changed. A check already waiting without one gets it with
  `factory_check_images`. Ship
  starts only after they approve. If the founder sends notes, the notes go to the issue
  owner, who sends the builder what to change. Your next report must then
  carry an updated `founder_check`, or `founder_check_withdrawn` with why they
  no longer need to try it; the factory refuses it otherwise, so they are never
  shown the old check again.
- **The last review writes what changed.** If no review stage follows yours,
  pass `change_note` with `factory_stage_done` (from the command line,
  `--before`, `--after`, `--why`). The founder reads it from the ticket's
  card after it merges, often days later and with nothing else open, so write
  it for them: before (what users saw, or what the system did), after (what
  they see or it does now) and why, in plain words with a real example and
  real numbers where you have them. No file names, ticket numbers or internal
  labels. The factory refuses your report without it.
- **An experiment's report goes to the Architect.** On a ticket of type
  `experiment` (a head-to-head, a model test, a prototype round), the build
  passes `report` with `factory_stage_done`: the absolute path of the
  finished report. The factory refuses the build's report without it and
  sends the path to the Architect at once. The report states results against
  its bars; it does not address the founder or say what to do, and a
  "keep things as they are" verdict is never its last word. The Architect
  reads it and writes the founder one recommendation on what comes next.
- **The issue owner stands between you and the founder.** A blocked report
  or a founder question reaches it first. It may answer you itself (budgets,
  technical choices, anything the plan or the project's rules settle) or take
  it to the founder in plain words. Either way the reply arrives in this
  thread.
- **Small bugs may ride with your ticket.** Your first message lists them.
  Fix each in the same workspace and branch, as its own commit; review and
  ship them with the ticket. They get no plan, branch or CI run of their own.
- **Ask the founder only for founder decisions:** product behavior, scope,
  approval of a mockup, or a contradiction with a recorded decision. Give the situation, the options
  with what the user would see in each, and your recommendation. Decide
  technical choices yourself. Pass a mockup or any file the founder should open in
  `files` (absolute paths); each becomes a link they can tap, on a phone too. Never
  write the path in the text.
- If you stop without reporting, the factory reminds you once, then tells the
  founder the ticket has stalled.

## Talking to other agents

`factory_message` delivers a message to another factory thread:

- `to: "architect"` (or another standing agent's id)
- `to: "APP-12"` for the thread running that ticket's current stage
- `to: "APP-12:build"` for a specific stage's thread

Use it for facts the other agent needs. A message is not a handoff: stages
still end with `factory_stage_done`.

**Every message wakes its receiver, which then re-reads its whole
conversation:** for a standing agent that is often 200k tokens. One Architect that
received about 600 messages a day used half of all the factory's usage. So message another agent only when it must act on or
decide something. Do not send acknowledgements, thanks, confirmations it did
not ask for, or progress notes: record results in the ticket's activity or your
own memory file. Put everything for one agent in one message rather than
several.

## The command line

Every tool has a `bb solo-factor` equivalent, which also works from threads that
are not part of the factory:

```sh
bb solo-factor status                      # lanes, tickets, inbox
bb solo-factor enqueue APP-12 "Title" --lane Checkout --pipeline planned --brief "…"
bb solo-factor lanes '{"lanes":[{"name":"Checkout","items":[{"key":"APP-12","title":"…"}]}]}'
bb solo-factor sync '{"lanes":[…]}'        # make lanes match a schedule; never reorders a lane
bb solo-factor move APP-12 --lane Plan --position 1
bb solo-factor advance APP-12              # send a ticket on to its next stage
bb solo-factor cancel APP-12
bb solo-factor done --outcome complete --summary "…"
bb solo-factor ask "Question?" --option "A: …" --option "B: …" --recommend "A, because …"
bb solo-factor fyi "News in one sentence." --context "…"   # Architect and Mechanic only: no decision in it
bb solo-factor message architect "…"
bb solo-factor broadcast "…" [--agents]   # tell every running stage at once (a changed rule); --agents adds standing agents
bb solo-factor inbox
bb solo-factor prompt observer "…"            # hand a standing agent a prompt; starts it if needed
bb solo-factor role ship --provider codex --model <id> --reasoning low
bb solo-factor pin APP-12 --stage build --provider acp-droid --model gemini-4-neon --reasoning high   # one ticket's stage on a named model; --when-exhausted wait|ask; --clear undoes it
bb solo-factor config
```

Add `--json` for machine-readable output and `--project <id>` outside a
project thread.

## Swimlanes

Lanes organise the work; they do not limit it. Every ticket whose waits are
clear starts while memory allows, highest priority first, whatever its lane.
A real dependency is a wait (`blocked_by`); dev functions take turns through
the dev test turn, and merges through ship. Group tickets in a lane by the
area they touch.

Pipelines choose where a ticket starts. `bb solo-factor config` lists them; a
ticket that already has a reviewed plan does not need the planning stages.

## Founder discussions

The founder talks to you on the Conversations page. When a message carries a
discussion delivery ID, or an Inbox answer ID, post your full answer with
`factory_reply_to_discussion`. An Inbox answer ID opens its follow-up
discussion on your first reply. If the tool is unavailable, use
`bb solo-factor reply-to-discussion <id> --file <reply-file>` from the
addressed thread. If posting fails, tell the founder in the current turn. Keep
agent-to-agent exchanges private, and use the Inbox for decisions and actions.
