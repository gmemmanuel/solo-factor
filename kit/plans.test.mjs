import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { keyRegex, DEFAULTS } from './config.mjs';
import { resolve } from './plan-doc.mjs';
import { builderOf, checkPlan, surfacesOf, tierOf } from './plan-surfaces.mjs';
import { listTickets, planReviewed } from './tickets.mjs';
import { evaluate, parseReceipts } from './review-receipt.mjs';

function fixture(files = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'factory-plans-'));
  const dir = path.join(root, 'docs', 'plans');
  mkdirSync(dir, { recursive: true });
  mkdirSync(path.join(root, 'src'), { recursive: true });
  writeFileSync(path.join(root, 'src', 'cart.ts'), '');
  writeFileSync(path.join(root, 'README.md'), '');
  for (const [name, body] of Object.entries(files)) writeFileSync(path.join(dir, name), body);
  return { root, dir, done: () => rmSync(root, { recursive: true, force: true }) };
}
const keyPattern = keyRegex(DEFAULTS);

/** A tickets folder as the factory writes it: one folder per ticket, ticket.md and maybe plan.md. */
function ticketsFixture(entries) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'factory-tickets-'));
  for (const { key, type = 'bug', status = 'filed', plan, branch = null, blocked = [] } of entries) {
    const folder = path.join(dir, `${key} - Title of ${key}`);
    mkdirSync(folder);
    writeFileSync(path.join(folder, 'ticket.md'), `---\nkey: ${key}\ntitle: "Title of ${key}: with a colon"\ntype: ${type}\nstatus: ${status}\npriority: high\nshelf: null\nrank: 1000\nproject: null\nblocked_by: [${blocked.join(', ')}]\nduplicate_of: null\ncreated: 2026-01-01\nclosed: null\nbranch: ${branch ?? 'null'}\npr: null\n---\n\nBody.\n\n## Activity\n\n`);
    if (plan !== undefined) writeFileSync(path.join(folder, 'plan.md'), plan);
  }
  mkdirSync(path.join(dir, 'Not a ticket'));
  return { dir, tickets: listTickets(dir), done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('ticket files are read as the factory writes them, and a folder without ticket.md is not a ticket', () => {
  const { tickets, done } = ticketsFixture([{ key: 'APP-1', plan: '# p', blocked: ['APP-2'] }, { key: 'APP-2', type: 'small-bug', status: 'later', branch: 'fixes' }]);
  try {
    assert.deepEqual(tickets.map((t) => [t.key, t.title, t.type, t.status, t.blockedBy, t.hasPlan, t.branch]), [
      ['APP-1', 'Title of APP-1: with a colon', 'bug', 'filed', ['APP-2'], true, null],
      ['APP-2', 'Title of APP-2: with a colon', 'small-bug', 'later', [], false, 'fixes'],
    ]);
    assert.equal(planReviewed('# Plan\n\n**PLAN REVIEWED**\n'), true);
    assert.equal(planReviewed('Status: PLAN REVIEWED'), true);
    assert.equal(planReviewed('The plan was PLAN REVIEWED yesterday'), false);
    assert.equal(planReviewed(null), false);
  } finally { done(); }
});

test("a branch named for a ticket resolves to plan.md in that ticket's folder", () => {
  const { tickets, done } = ticketsFixture([{ key: 'APP-12', plan: '# x' }, { key: 'APP-120', plan: '# y' }]);
  try {
    const result = resolve({ tickets, branch: 'sam/app-12-coupons', keyPattern });
    assert.equal(result.code, 0);
    assert.match(result.lines[0], /APP-12 - Title of APP-12\/plan\.md$/);
  } finally { done(); }
});

test("a branch without a key resolves through the ticket that names it", () => {
  const { tickets, done } = ticketsFixture([{ key: 'APP-5', plan: '# x', branch: 'tidy-cart' }, { key: 'APP-6', plan: '# y', branch: 'tidy-cart-2' }]);
  try {
    assert.match(resolve({ tickets, branch: 'tidy-cart', keyPattern }).lines[0], /APP-5 - /);
  } finally { done(); }
});

test('no plan plus a small-bug ticket is exit 3; no plan alone, or no ticket, is never small-bug evidence', () => {
  const { tickets, done } = ticketsFixture([{ key: 'APP-7', type: 'small-bug' }, { key: 'APP-8', type: 'bug' }]);
  try {
    assert.deepEqual(resolve({ tickets, branch: 'app-7-typo', keyPattern }), { code: 3, lines: ['SMALL_BUG: APP-7'] });
    const notSmall = resolve({ tickets, branch: 'app-8-thing', keyPattern });
    assert.equal(notSmall.code, 1);
    assert.match(notSmall.error, /not a small bug/);
    assert.match(resolve({ tickets, branch: 'app-99-ghost', keyPattern }).error, /no such ticket/);
    assert.match(resolve({ tickets, branch: 'spike', keyPattern }).error, /not small-bug evidence/);
  } finally { done(); }
});

test('a keyless branch of small bugs resolves only when every commit names a small-bug ticket without a plan', () => {
  const { tickets, done } = ticketsFixture([{ key: 'APP-3', type: 'small-bug' }, { key: 'APP-4', type: 'small-bug' }, { key: 'APP-9', type: 'small-bug', plan: '# x' }, { key: 'APP-10', type: 'feature' }]);
  try {
    assert.deepEqual(resolve({ tickets, branch: 'fixes', keyPattern, commitSubjects: ['APP-3 fix typo', 'Fix padding (APP-4)'] }).lines, ['SMALL_BUG: APP-3', 'SMALL_BUG: APP-4']);
    assert.match(resolve({ tickets, branch: 'fixes', keyPattern, commitSubjects: ['APP-3 fix typo', 'tidy'] }).error, /commits without ticket keys/);
    assert.match(resolve({ tickets, branch: 'fixes', keyPattern, commitSubjects: ['APP-9 thing'] }).error, /has a plan/);
    assert.match(resolve({ tickets, branch: 'fixes', keyPattern, commitSubjects: ['APP-10 x'] }).error, /not a small bug/);
  } finally { done(); }
});

test('two tickets naming one branch is an error, not a guess', () => {
  const { tickets, done } = ticketsFixture([{ key: 'APP-1', branch: 'shared' }, { key: 'APP-2', branch: 'shared' }]);
  try {
    assert.match(resolve({ tickets, branch: 'shared', keyPattern }).error, /Several tickets name branch/);
  } finally { done(); }
});

const PLAN = `# Coupons - APP-12

## Surfaces

Every file this plan creates, modifies or deletes. See docs/guide.md for how.

- \`src/cart.ts\`
- \`src/coupons/apply.ts\` (new)
- \`README.md\`

## Implementation contract

**Implementer tier:** Tier 2 - one bounded ambiguity
**Builder:** Full-stack - backend logic
`;

test('surfaces are the listed files only, and the tier and builder are read from their lines', () => {
  const { root, done } = fixture();
  try {
    assert.deepEqual(surfacesOf(PLAN, root), ['README.md', 'src/cart.ts', 'src/coupons/apply.ts']);
    assert.equal(surfacesOf('# no section', root), null);
    assert.equal(tierOf(PLAN), 2);
    assert.equal(builderOf(PLAN), 'fullstack');
    assert.equal(builderOf('**Builder:** UI - screens'), 'ui');
    assert.equal(tierOf('**Implementer tier:** [Tier 1 | Tier 2 | Tier 3] - template'), null);
  } finally { done(); }
});

test('a plan with no Surfaces section, an empty one, or a path in a directory that does not exist is refused', () => {
  const { root, dir, done } = fixture({ 'ok.md': PLAN, 'none.md': '# x', 'empty.md': '## Surfaces\n\nnothing yet\n', 'typo.md': '## Surfaces\n- `scr/deep/nested/cart.ts`\n' });
  try {
    assert.equal(checkPlan(path.join(dir, 'ok.md'), root).ok, true);
    assert.match(checkPlan(path.join(dir, 'none.md'), root).message, /no "## Surfaces" section/);
    assert.match(checkPlan(path.join(dir, 'empty.md'), root).message, /declares no repo-relative/);
    assert.match(checkPlan(path.join(dir, 'typo.md'), root).message, /check for typos/);
  } finally { done(); }
});

const HEAD = 'a'.repeat(40);
const LATER = 'b'.repeat(40);
const receipt = (fields) => `<!-- factory-review:v1 ${JSON.stringify({ agent: 'reviewer', recorded_at: '2026-01-31T12:00:00Z', ...fields })} -->`;
const review = (disposition, head = HEAD) => `## Code review - 2026-01-31 - reviewer

Reviewed head: \`${head}\`
Disposition: \`${disposition}\`

### Verification
ran
### Issues found and fixed
None
### Needs a decision
None

${receipt({ stage: 'code_review', head, disposition })}
`;
const closeout = (head = LATER, reviewed = HEAD) => `## Ship closeout - 2026-02-01

### Changes since review
Merged main.
### Verification
ran

${receipt({ stage: 'closeout', head, disposition: 'closed', code_review_head: reviewed })}
`;
const repo = { commitExists: () => true, isAncestor: (older, newer) => older === HEAD && newer === LATER };

test('a complete review at the exact head records and ships', () => {
  assert.match(evaluate({ content: review('complete'), mode: 'record', head: HEAD, ...repo }), /valid/);
  assert.match(evaluate({ content: review('complete'), mode: 'ship', head: HEAD, ...repo }), /ready to ship/);
});

test('a review of another head cannot be recorded, and a blocked review never ships', () => {
  assert.throws(() => evaluate({ content: review('complete'), mode: 'record', head: LATER, ...repo }), /does not match expected HEAD/);
  assert.throws(() => evaluate({ content: review('blocked'), mode: 'ship', head: HEAD, ...repo }), /blocked/);
});

test('a head that moved after review ships only with a closeout at the new head linked to that review', () => {
  assert.throws(() => evaluate({ content: review('complete'), mode: 'ship', head: LATER, ...repo }), /HEAD moved since the review/);
  assert.match(evaluate({ content: review('complete') + closeout(), mode: 'ship', head: LATER, ...repo }), /ready to ship/);
  assert.throws(() => evaluate({ content: review('complete') + closeout(LATER, 'c'.repeat(40)), mode: 'ship', head: LATER, ...repo }), /references code-review head/);
  assert.throws(() => evaluate({ content: review('complete') + closeout(HEAD), mode: 'ship', head: LATER, ...repo }), /does not match expected HEAD/);
});

test('commits that touch only plan documents do not count as a change since review', () => {
  const planCommits = { ...repo, planOnly: (older, newer) => older === HEAD && newer === LATER };
  assert.match(evaluate({ content: review('complete'), mode: 'ship', head: LATER, ...planCommits }), /ready to ship/);
  // A closeout recorded at one head still covers a later head that only added it to the plan.
  const THIRD = 'e'.repeat(40);
  const chain = { commitExists: () => true, isAncestor: () => true, planOnly: (older, newer) => older === LATER && newer === THIRD };
  assert.match(evaluate({ content: review('complete') + closeout(), mode: 'ship', head: THIRD, ...chain }), /ready to ship/);
  assert.throws(() => evaluate({ content: review('complete'), mode: 'ship', head: THIRD, ...chain }), /HEAD moved since the review/);
});

test('a returned decision needs a closeout even at the same head, and unrelated history is refused', () => {
  assert.throws(() => evaluate({ content: review('decision_required'), mode: 'ship', head: HEAD, ...repo }), /returned a decision/);
  assert.match(evaluate({ content: review('decision_required') + closeout(HEAD), mode: 'ship', head: HEAD, ...repo }), /ready to ship/);
  assert.throws(() => evaluate({ content: review('complete'), mode: 'ship', head: 'd'.repeat(40), ...repo }), /not an ancestor/);
});

test('a receipt must sit under a complete review section that names the same head and disposition', () => {
  assert.throws(() => evaluate({ content: receipt({ stage: 'code_review', head: HEAD, disposition: 'complete' }), mode: 'record', head: HEAD, ...repo }), /must follow a "## Code review" section/);
  assert.throws(() => evaluate({ content: review('complete').replace('### Verification\nran\n', ''), mode: 'record', head: HEAD, ...repo }), /Missing review section/);
  assert.throws(() => evaluate({ content: review('complete').replace('Disposition: `complete`', 'Disposition: `blocked`'), mode: 'record', head: HEAD, ...repo }), /disposition does not match/);
});

test('a receipt inside a code fence is an example, and a malformed one is an error', () => {
  assert.throws(() => parseReceipts(`\`\`\`\n${receipt({ stage: 'code_review', head: HEAD, disposition: 'complete' })}\n\`\`\``), /No factory-review:v1 receipt/);
  assert.throws(() => parseReceipts('<!-- factory-review:v1 {oops} -->'), /Malformed/);
  assert.throws(() => parseReceipts(receipt({ stage: 'code_review', head: 'abc', disposition: 'complete' })), /full lowercase commit SHA/);
});
