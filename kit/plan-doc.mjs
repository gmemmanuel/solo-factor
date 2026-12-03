#!/usr/bin/env node
// The one way a pipeline stage finds its branch's plan. Stages branch on the
// exit code and never guess:
//
//   0  prints the plan's path
//   3  prints `SMALL_BUG: <KEY>` per ticket: a small bug's ticket is its plan
//   1  anything else, with the reason. A missing plan is never small-bug evidence.
//
//   node scripts/factory/plan-doc.mjs                 resolve this branch's plan
//   node scripts/factory/plan-doc.mjs --where <KEY>   print where that ticket's plan belongs
//   node scripts/factory/plan-doc.mjs --tickets-dir   print where tickets live
//
// A ticket is a folder in the planning repository; its plan is `plan.md` in
// that folder. The branch names its ticket by key (`app-12-coupons`), or the
// ticket names the branch in its `branch` field. A ticket of type `small-bug`
// with no plan is a small bug. If the tickets cannot be read, nothing is
// concluded: that is exit 1, not exit 3.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { keyRegex, loadConfig, mainCheckout, repoRoot, ticketsDir } from './config.mjs';
import { findTicket, listTickets } from './tickets.mjs';

/**
 * What the evidence says about a branch. Pure: `tickets` is what
 * `listTickets` returned.
 */
export function resolve({ tickets, branch, keyPattern, commitSubjects = [] }) {
  const fail = (message) => ({ code: 1, lines: [], error: message });
  const one = (ticket) => {
    if (ticket.hasPlan) return { code: 0, lines: [ticket.planPath] };
    if (ticket.type === 'small-bug') return { code: 3, lines: [`SMALL_BUG: ${ticket.key}`] };
    return fail(`${ticket.key} has no plan. Expected: ${ticket.planPath}\n${ticket.key} is a ${ticket.type || 'ticket'}, not a small bug, so the fast path does not apply.`);
  };

  const byBranch = tickets.filter((ticket) => ticket.branch === branch);
  if (byBranch.length > 1) return fail(`Several tickets name branch '${branch}': ${byBranch.map((ticket) => ticket.key).join(', ')}`);

  const keyMatch = keyPattern.exec(branch);
  if (keyMatch) {
    const key = keyMatch[1].toUpperCase();
    const ticket = findTicket(tickets, key);
    if (!ticket) return fail(`Branch '${branch}' names ${key}, but there is no such ticket. A missing ticket is not small-bug evidence.`);
    return one(ticket);
  }
  if (byBranch.length === 1) return one(byBranch[0]);

  // Disjoint small bugs may share a branch with no key in its name. Commit
  // subjects only nominate candidates; each must be a small-bug ticket.
  const global = new RegExp(keyPattern.source, 'gi');
  const keys = [...new Set(commitSubjects.flatMap((subject) => [...subject.matchAll(global)].map((match) => match[1].toUpperCase())))].sort();
  if (keys.length > 0) {
    if (commitSubjects.some((subject) => !keyPattern.test(subject))) return fail('This branch has commits without ticket keys; cannot account for all of its work.');
    for (const key of keys) {
      const ticket = findTicket(tickets, key);
      if (!ticket) return fail(`No ticket ${key}; cannot verify it is a small bug.`);
      if (ticket.hasPlan) return fail(`${key} has a plan; it belongs on its own full-pipeline branch.`);
      if (ticket.type !== 'small-bug') return fail(`${key} is not a small bug; the batch fast path does not apply.`);
    }
    return { code: 3, lines: keys.map((key) => `SMALL_BUG: ${key}`) };
  }
  return fail(
    `No ticket is linked to branch '${branch}'.\n`
    + `Name the branch for its ticket (app-12-short-title), or set the ticket's branch: bb solo-factor ticket set <KEY> --branch ${branch}\n`
    + 'A missing ticket or plan is not small-bug evidence.',
  );
}

function bbBin() {
  const local = path.join(os.homedir(), '.bb', 'bin', 'bb');
  return process.env.BB_BIN || (existsSync(local) ? local : 'bb');
}

/** The bb project whose source is this repository's main checkout, or ''. */
export function bbProject(root, config) {
  if (process.env.FACTORY_BB_PROJECT || config.bb.project) return process.env.FACTORY_BB_PROJECT || config.bb.project;
  if (process.env.BB_PROJECT_ID) return process.env.BB_PROJECT_ID;
  const listed = spawnSync(bbBin(), ['project', 'list', '--json'], { encoding: 'utf8' });
  if (listed.status !== 0) return '';
  try {
    const checkout = mainCheckout(root);
    return JSON.parse(listed.stdout).find((project) => JSON.stringify(project).includes(`"${checkout}"`))?.id ?? '';
  } catch {
    return '';
  }
}

/** The factory's tickets in flight for this project, or null when bb cannot be asked. */
export function factoryItems(root, config) {
  const project = bbProject(root, config);
  const args = ['solo-factor', 'status', '--json', ...(project ? ['--project', project] : [])];
  const result = spawnSync(bbBin(), args, { encoding: 'utf8' });
  if (result.status !== 0) return null;
  try {
    return JSON.parse(result.stdout).items ?? null;
  } catch {
    return null;
  }
}

function main() {
  const [mode = 'resolve', arg] = process.argv.slice(2);
  const root = repoRoot();
  const config = loadConfig(root);
  const dir = ticketsDir(root, config);
  if (mode === '--tickets-dir') {
    console.log(dir);
    return 0;
  }
  const tickets = listTickets(dir);
  if (mode === '--where') {
    const ticket = arg ? findTicket(tickets, arg) : null;
    if (!ticket) {
      console.error(`ERROR: No ticket ${arg ?? '(none named)'}. File it first: bb solo-factor ticket new …`);
      return 1;
    }
    console.log(ticket.planPath);
    return 0;
  }
  if (mode !== 'resolve') {
    console.error('usage: plan-doc.mjs [--where <KEY> | --tickets-dir]');
    return 2;
  }
  const git = (args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const branch = git(['branch', '--show-current']);
  let commitSubjects = [];
  try {
    commitSubjects = git(['log', '--no-merges', '--format=%s', `origin/${config.baseBranch}..HEAD`]).split('\n').filter(Boolean);
  } catch {
    // No base branch to compare with: no batch evidence.
  }
  const result = resolve({ tickets, branch, keyPattern: keyRegex(config), commitSubjects });
  for (const line of result.lines) console.log(line);
  if (result.error) console.error(`ERROR: ${result.error}`);
  return result.code;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exit(main());
  } catch (error) {
    console.error(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
