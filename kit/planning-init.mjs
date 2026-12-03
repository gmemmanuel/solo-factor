#!/usr/bin/env node
// Set up a planning repository: where a project's tickets, plans and
// decisions live, outside the product's history.
//
//   node <factory clone>/kit/planning-init.mjs <path to planning repo>
//
// Creates the folder (and a git repository in it) if needed, a Tickets folder,
// a decision log, a README for the agents that will read it, and sync.sh,
// which the factory runs to commit and publish each ticket change. Never
// overwrites a file that exists.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const target = process.argv[2];
if (!target) {
  console.error('usage: planning-init.mjs <path to planning repo>');
  process.exit(2);
}
const root = path.resolve(target);
mkdirSync(path.join(root, 'Tickets'), { recursive: true });
if (!existsSync(path.join(root, '.git'))) execFileSync('git', ['init', '-q', '-b', 'main', root]);
const write = (name, text, mode) => {
  const file = path.join(root, name);
  if (existsSync(file)) return console.log(`kept      ${name}`);
  writeFileSync(file, text);
  if (mode) chmodSync(file, mode);
  console.log(`wrote     ${name}`);
};
write('Tickets/.gitkeep', '');
write('README.md', `# Planning

What this project is building and why. The product repository holds the code;
this one holds everything decided about it.

| Path | What it is | Who writes it |
|---|---|---|
| \`Tickets/<KEY> - <title>/ticket.md\` | One ticket: fields in the frontmatter, the text, and an append-only Activity list | The factory (its Backlog and Board pages, \`bb solo-factor ticket\`, the \`factory_ticket_*\` tools). Do not edit frontmatter by hand |
| \`Tickets/<KEY> - <title>/plan.md\` | That ticket's plan, with its reviews appended | The Architect writes it; reviewers append |
| \`Decisions.md\` | What the founder decided, newest first | Whoever records a decision |
| \`Product/\` | What the product is and how it should behave | The founder and the Architect |

Rules:

- **One branch: \`main\`.** Every agent and the factory share this checkout. Never branch it, stash in it, or rewrite its history.
- Commit only your own paths, with \`./sync.sh -m "<message>" -- <paths>\`. It pulls, commits and pushes.
- A ticket's folder is never renamed or deleted. A finished ticket has status \`done\` and stays where it is.
`);
write('Decisions.md', `# Decisions

What the founder decided, newest first. Agents check here before re-opening a
question, and add an entry whenever one is settled: the date, the decision in
a sentence, and why.
`);
write('sync.sh', `#!/bin/sh
# Commit and publish the named paths: ./sync.sh -m "<message>" -- <paths…>
# The factory runs this after every ticket change; agents run it for plans.
set -e
cd "$(dirname "$0")"
[ "$1" = "-m" ] || { echo 'usage: sync.sh -m "<message>" -- <paths…>' >&2; exit 2; }
message="$2"; shift 2
[ "$1" = "--" ] && shift
[ "$#" -gt 0 ] || { echo "sync.sh: name the paths to commit" >&2; exit 2; }
git add -- "$@"
git diff --cached --quiet -- "$@" && exit 0
git commit -q -m "$message" -- "$@"
if git remote | grep -q .; then
  git pull -q --rebase --autostash
  git push -q
fi
`, 0o755);
console.log(`\nPlanning repository ready at ${root}\nPoint the factory at it:\n  bb solo-factor tickets-config --path "${path.join(root, 'Tickets')}" --sync-command "${path.join(root, 'sync.sh')}" --prefix <KEY prefix, such as APP>\nAnd the scripts: set "planning": { "repo": "${root}" } in the product repository's factory.config.json.`);
