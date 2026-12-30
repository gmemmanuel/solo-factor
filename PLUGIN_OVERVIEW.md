Run tickets through a pipeline of independent agents, in swimlanes, and get asked only for decisions.

## What you get

- Pages in the navigation rail: **Inbox**, **Conversations**, **Board**, **Backlog**, **Done**, **Performance** and **Agents**, plus settings for who plays each role.
- Tickets built in: a Backlog by category and priority, and one folder of plain files per ticket (its text, its plan, its reviews) in your planning repository. No outside tracker.
- Swimlanes that organise tickets by area; every ticket whose dependencies are clear runs while memory allows, highest priority first.
- A pipeline where every stage is a fresh thread in the ticket's own worktree, on the model chosen for that role.
- Two models per role. You choose which runs; the other takes over when that account's usage runs out.
- What each ticket took: time, where the time went, tokens, and their cost at API list prices, read from the agent logs already on your machine.
- Pausing instead of thrashing: when memory is short, the least important running stage pauses and later resumes in the same thread (macOS).
- An inbox for founder decisions, stalls and failures. Answers go back to the thread that asked.
- Conversations: channels of titled discussions with your standing agents. Pick who answers, attach files, and read replies in one place even after an agent moves to a fresh thread.
- Standing agents (Architect, Mechanic, Observer, Deployer, Integrator, Compute Wizard, Adviser) as long-running threads with a memory file in your repo.
- Bundled, editable process skills for planning, plan review, building, code review, shipping and diagnosing bugs, and an onboarding skill that fits the factory to your project.

## How it works

Start the Mechanic and ask it to set the factory up: it reads your project and writes a `FACTORY.md` profile. Then queue a ticket in a lane. The factory starts the first stage; when the agent reports the stage done, the next stage starts. A review that requests changes sends them to the author's thread. Agents that stop without reporting are reminded once, then flagged to you.

## For agents

Factory threads get `factory_stage_done`, `factory_ask_founder`, `factory_ask_owner`, `factory_message` and `factory_reply_to_discussion`; standing agents also get `factory_enqueue` and `factory_status`. Everything is also available as `bb solo-factor`. Scripts installed into your project enforce the rules that matter: which plan belongs to a branch, that a review covers the exact commit being shipped, and whose turn it is to merge. The bundled `factory` skill explains the protocol.

## Requirements

bb 0.49 or later, a Git project, and at least one agent provider. Agent work uses your providers' own accounts and limits.
