---
name: factory-tracker
description: Read, file and update the project's tickets from a factory thread. Use when a stage or standing agent needs a ticket's text, must file an approved ticket, record a reproduction or a note on a ticket, block one ticket on another, or change a ticket's priority, status or place in the backlog.
---

# Tickets

The factory is the project's ticket system. There is no outside tracker. A
ticket is a folder in the **planning repository**:

```text
<planning repo>/Tickets/APP-212 - Coupon applies twice/
  ticket.md    fields in the frontmatter, the text, an append-only Activity list
  plan.md      its plan, once written, with reviews appended
```

The founder sees the same files as two pages: the **Backlog** (ideas and
work not yet scheduled, by category and priority) and the **Board** (the
swimlanes). Every change is committed to the planning repository by the
factory.

## Reading and changing tickets

In a factory thread, use the tools: `factory_ticket_read` (one ticket, or
the open list), `factory_ticket_new`, `factory_ticket_update`,
`factory_ticket_comment`. From a shell, the same operations:

```sh
bb solo-factor ticket list
bb solo-factor ticket show APP-212
bb solo-factor ticket new --type bug --title "Coupon applies twice" --priority high --body-file ticket.md
bb solo-factor ticket set APP-212 --priority urgent
bb solo-factor ticket block APP-216 --by APP-212
bb solo-factor ticket note APP-212 "Reproduced on dev: order 5521."
bb solo-factor ticket rank APP-212 --top
```

**Never edit a ticket's frontmatter by hand.** The factory keeps the fields
valid, signs each change in Activity and commits it; a hand edit skips all
three. Reading `ticket.md` directly is fine.

## Fields that matter

| Field | Values | Notes |
|---|---|---|
| type | feature, improvement, bug, small-bug, chore | `small-bug` means executable as written: its ticket is its plan |
| status | backlog, filed, later, done, canceled | `filed` is ready to schedule; `backlog` needs a category; `later` is parked on the Board |
| priority | urgent, high, normal, low | Urgent work runs outside the cap on tickets in flight |
| blocked_by | ticket keys | A dependency is this field, never a sentence in the text. The factory will not start a ticket whose blocker is open |

## Who may write what

| Action | Who |
|---|---|
| File a ticket | The Architect, after the founder approved filing it. The Integrator, for maintenance (type chore). An issue owner, for a follow-on the founder asked for. The founder, from the Backlog page. Nobody else: propose it to the Architect |
| Change priority, status, category | The Architect and the founder |
| Add a note | Anyone working the ticket |
| Record a small bug's reproduction | Its builder, as a note |
| Close | The factory, when the ship stage's report names the merged pull request. Do not close a ticket by hand to tidy up |

## A ticket worth filing

One product outcome: something a user, or the founder watching a check,
could observe after it closes. If you cannot say what they would observe,
the scope is wrong.

- **Title:** the outcome in plain words.
- **Product impact:** what a user experiences today, what they will after,
  and the evidence that it matters.
- **Definition of done:** what someone could watch to know it worked.
- **For a bug:** the reproduction, the first broken layer and the root cause
  with `file:line`, if known.
- **small-bug** only when it is executable as written: a root cause with
  `file:line`, at most two files, no migration.
- Structural work with no visible outcome (a schema field "a later ticket
  will use") is not a ticket. It is an early step of the ticket that
  surfaces it.

## Plans and other planning files

A ticket's plan is `plan.md` in its folder; `node scripts/factory/plan-doc.mjs
--where <KEY>` prints the path. Plans, decisions and product documents are
ordinary files in the planning repository: write them, then publish with
its `sync.sh -m "<message>" -- <paths>`. The planning repository has one
branch, `main`, shared by every agent. Never branch it, stash in it or
rewrite its history; commit only your own paths.
