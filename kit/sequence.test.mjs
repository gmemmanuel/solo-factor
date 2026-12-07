import assert from 'node:assert/strict';
import test from 'node:test';

import { boardDigest, buildBoard, carryForward, overlaps, renderTable, stepOf, toSync, validate } from './sequence.mjs';

// A ticket as the scripts read it: its file's fields plus what its plan declares.
const plan = (key, surfaces, extra = {}) => ({ key, title: `${key} title`, type: 'feature', status: 'filed', priority: 'high', blockedBy: [], planPath: `/tickets/${key} - x/plan.md`, hasPlan: true, surfaces, tier: 1, builder: 'fullstack', reviewed: true, ...extra });
const bare = (key, extra = {}) => plan(key, null, { hasPlan: false, reviewed: false, tier: null, builder: null, ...extra });

function boardOf(tickets, { factory = [], branches = {} } = {}) {
  return buildBoard({ tickets, factory, branches });
}
const schedule = (board, lanes, extra = {}) => ({ board_sha256: boardDigest(board), lanes, ...extra });

test("a ticket's step comes from evidence, in a fixed order", () => {
  assert.equal(stepOf({ plan: null }), 'plan');
  assert.equal(stepOf({ plan: 'p' }), 'review');
  assert.equal(stepOf({ plan: 'p', reviewed: true }), 'build');
  assert.equal(stepOf({ plan: null, smallBug: true }), 'small-bug');
  assert.equal(stepOf({ plan: 'p', reviewed: true, later: true }), 'later');
  assert.equal(stepOf({ plan: 'p', later: true, inFlight: true }), 'in-flight');
});

test('open work is every filed or parked ticket, plus anything the factory still holds', () => {
  const board = boardOf([
    plan('APP-1', ['a.ts'], { status: 'done' }),
    plan('APP-2', ['b.ts']),
    plan('APP-3', ['c.ts'], { reviewed: false, blockedBy: ['APP-1', 'APP-2', 'APP-6'] }),
    plan('APP-4', ['d.ts'], { status: 'later' }),
    bare('APP-5', { type: 'small-bug' }),
    bare('APP-6', { status: 'backlog' }),
    bare('APP-7'),
  ], { factory: [{ key: 'APP-2', status: 'running', title: 'x', pipeline: 'reviewed' }, { key: 'APP-1', status: 'done', title: 'x' }] });
  assert.deepEqual(board.tickets.map((t) => [t.key, t.step]), [['APP-2', 'in-flight'], ['APP-3', 'review'], ['APP-4', 'later'], ['APP-5', 'small-bug'], ['APP-7', 'plan']]);
  // A finished blocker no longer blocks; one still in the backlog does.
  assert.deepEqual(board.tickets[1].blockedBy, ['APP-2', 'APP-6']);
});

test("a ticket's surface is what its plan declares plus what its branch already changed", () => {
  const board = boardOf([plan('APP-1', ['a.ts']), plan('APP-2', null)], { branches: { 'APP-1': ['a.ts', 'extra.ts'] } });
  assert.deepEqual(board.tickets[0].files, ['a.ts', 'extra.ts']);
  assert.equal(board.tickets[1].surfaceMeasured, false);
  assert.deepEqual(overlaps(boardOf([plan('APP-1', ['a.ts', 'package-lock.json']), plan('APP-2', ['a.ts', 'package-lock.json'])]), ['package-lock.json']), [{ a: 'APP-1', b: 'APP-2', files: ['a.ts'] }]);
});

test('independent tickets run side by side; tickets sharing a file wait in order, in one lane or across lanes', () => {
  const board = boardOf([plan('APP-1', ['a.ts']), plan('APP-2', ['b.ts']), plan('APP-3', ['a.ts']), plan('APP-4', ['b.ts']), plan('APP-5', ['e.ts'])]);
  const result = validate({ board, schedule: schedule(board, [{ name: 'Cart', tickets: ['APP-1'] }, { name: 'Search', tickets: ['APP-2', 'APP-3', 'APP-4', 'APP-5'] }]) });
  const waits = Object.fromEntries(result.lanes.flatMap((lane) => lane.tickets.map((t) => [t.key, t.waitingOn])));
  // APP-5 shares nothing, so its place in a lane holds it back from nothing.
  assert.deepEqual(waits, { 'APP-1': [], 'APP-2': [], 'APP-3': ['APP-1'], 'APP-4': ['APP-2'], 'APP-5': [] });
});

test('a judged overlap needs files, a reason and evidence, and then nobody waits', () => {
  const board = boardOf([plan('APP-1', ['strings.ts']), plan('APP-2', ['strings.ts'])]);
  const lanes = [{ name: 'A', tickets: ['APP-1'] }, { name: 'B', tickets: ['APP-2'] }];
  const judged = { a: 'APP-1', b: 'APP-2', files: ['strings.ts'], reason: 'Each adds its own keys.', evidence: 'Both plans, Touch list' };
  assert.deepEqual(validate({ board, schedule: schedule(board, lanes, { coordinate: [judged] }) }).lanes[1].tickets[0].waitingOn, []);
  assert.throws(() => validate({ board, schedule: schedule(board, lanes, { coordinate: [{ ...judged, evidence: '' }] }) }), /needs a, b, files, reason and evidence/);
  const moved = boardOf([plan('APP-1', ['strings.ts']), plan('APP-2', ['other.ts'])]);
  assert.throws(() => validate({ board: moved, schedule: schedule(moved, lanes, { coordinate: [judged] }) }), /no longer share a file/);
});

test("a ticket waits for its open blocker, wherever the two sit, and never sits ahead of it in a lane", () => {
  const board = boardOf([plan('APP-1', ['a.ts']), plan('APP-2', ['b.ts'], { blockedBy: ['APP-1'] })]);
  assert.throws(() => validate({ board, schedule: schedule(board, [{ name: 'A', tickets: ['APP-2', 'APP-1'] }]) }), /blocked by APP-1 but sits ahead/);
  assert.deepEqual(validate({ board, schedule: schedule(board, [{ name: 'A', tickets: ['APP-1'] }, { name: 'B', tickets: ['APP-2'] }]) }).lanes[1].tickets[0].waitingOn, ['APP-1']);
  assert.deepEqual(validate({ board, schedule: schedule(board, [{ name: 'A', tickets: ['APP-1', 'APP-2'] }]) }).lanes[0].tickets[1].waitingOn, ['APP-1']);
});

test('a schedule is refused when stale, incomplete, duplicated, over the lane limit, or reshuffled', () => {
  const board = boardOf([plan('APP-1', ['a.ts']), plan('APP-2', ['b.ts']), plan('APP-3', ['c.ts'])]);
  const all = [{ name: 'A', tickets: ['APP-1'] }, { name: 'B', tickets: ['APP-2'] }, { name: 'C', tickets: ['APP-3'] }];
  assert.throws(() => validate({ board, schedule: { board_sha256: 'old', lanes: all } }), /Stale schedule/);
  assert.throws(() => validate({ board, schedule: schedule(board, all.slice(0, 2)) }), /APP-3 \(build\) has no lane/);
  assert.throws(() => validate({ board, schedule: schedule(board, [{ name: 'A', tickets: ['APP-1', 'APP-2', 'APP-3', 'APP-1'] }]) }), /more than one lane/);
  assert.throws(() => validate({ board, schedule: schedule(board, all), maxLanes: 2 }), /limit is 2/);
  const previous = { lanes: [{ name: 'A', tickets: ['APP-1', 'APP-2'] }] };
  assert.throws(() => validate({ board, schedule: schedule(board, all), previous }), /APP-2 moved from lane "A" to "B"/);
  assert.equal(validate({ board, schedule: schedule(board, all, { moved: ['APP-2'] }), previous }).lanes.length, 3);
});

test('work in flight leads its lane, parked work trails it, and unplanned work has no lane', () => {
  const board = boardOf([plan('APP-1', ['a.ts']), plan('APP-2', ['b.ts']), plan('APP-3', ['c.ts'], { status: 'later' })], {
    factory: [{ key: 'APP-2', status: 'running', title: 'x' }],
  });
  assert.throws(() => validate({ board, schedule: schedule(board, [{ name: 'A', tickets: ['APP-1', 'APP-2', 'APP-3'] }]) }), /Work in flight leads its lane/);
  assert.throws(() => validate({ board, schedule: schedule(board, [{ name: 'A', tickets: ['APP-2', 'APP-3', 'APP-1'] }]) }), /parked ticket sits ahead/);
  const tracked = boardOf([plan('APP-1', ['a.ts']), bare('APP-4')]);
  assert.throws(() => validate({ board: tracked, schedule: schedule(tracked, [{ name: 'A', tickets: ['APP-1', 'APP-4'] }]) }), /APP-4 has no plan yet/);
  const result = validate({ board, schedule: schedule(board, [{ name: 'A', tickets: ['APP-2', 'APP-1', 'APP-3'] }]) });
  assert.match(renderTable(result), /\| A \| APP-2 in-flight — /);
});

test('a reviewed surface can replace a missing one but never hide what a branch changed', () => {
  const board = boardOf([plan('APP-1', null), plan('APP-2', ['a.ts'])], { branches: { 'APP-1': ['a.ts'] } });
  const lanes = [{ name: 'A', tickets: ['APP-1'] }, { name: 'B', tickets: ['APP-2'] }];
  assert.deepEqual(validate({ board, schedule: schedule(board, lanes) }).unmeasured, ['APP-1']);
  assert.throws(() => validate({ board, schedule: schedule(board, lanes, { surface_reviews: { 'APP-1': { files: ['z.ts'], evidence: 'read it' } } }) }), /cannot leave out files its branch has already changed/);
  assert.deepEqual(validate({ board, schedule: schedule(board, lanes, { surface_reviews: { 'APP-1': { files: ['a.ts', 'z.ts'], evidence: 'read it' } } }) }).unmeasured, []);
});

test('what reaches the factory: where each ticket starts, its tier and builder, who it waits for; never work in flight', () => {
  const board = boardOf([plan('APP-1', ['a.ts'], { reviewed: false, tier: 2, builder: 'ui' }), plan('APP-2', ['a.ts']), plan('APP-3', ['c.ts'])], {
    factory: [{ key: 'APP-3', status: 'running', title: 'x' }, { key: 'APP-5', status: 'queued', title: 'Typo', pipeline: 'small-bug' }],
  });
  const result = validate({ board, schedule: schedule(board, [{ name: 'A', tickets: ['APP-3', 'APP-1'] }, { name: 'B', tickets: ['APP-2', 'APP-5'] }]) });
  const { lanes, leftOut } = toSync(result);
  assert.deepEqual(leftOut, ['APP-3: in flight']);
  assert.deepEqual(lanes[0].items.map((i) => [i.key, i.pipeline, i.tier, i.builder, i.waitingOn]), [['APP-1', 'planned', 2, 'ui', ['APP-2']]]);
  assert.deepEqual(lanes[1].items.map((i) => [i.key, i.pipeline]), [['APP-2', 'reviewed'], ['APP-5', 'small-bug']]);
  assert.equal(lanes[1].items[0].brief, 'Plan: /tickets/APP-2 - x/plan.md');
});

test('a ticket queued by hand with no plan file keeps its lane and pipeline instead of being dropped', () => {
  const board = boardOf([plan('APP-1', ['a.ts'])], { factory: [{ key: 'APP-7', status: 'queued', title: 'Planned elsewhere', pipeline: 'reviewed' }] });
  assert.equal(board.tickets[1].step, 'queued');
  assert.throws(() => validate({ board, schedule: schedule(board, [{ name: 'A', tickets: ['APP-1'] }]) }), /APP-7 \(queued\) has no lane/);
  const result = validate({ board, schedule: schedule(board, [{ name: 'A', tickets: ['APP-1', 'APP-7'] }]) });
  assert.deepEqual(toSync(result).lanes[0].items.map((i) => [i.key, i.pipeline]), [['APP-1', 'reviewed'], ['APP-7', 'reviewed']]);
});

test('a light refresh carries lanes forward, drops what left, and never places a new ticket', () => {
  const board = boardOf([plan('APP-2', ['b.ts']), plan('APP-3', ['c.ts']), plan('APP-4', ['d.ts'])], { factory: [{ key: 'APP-3', status: 'running', title: 'x' }] });
  const previous = { lanes: [{ name: 'A', tickets: ['APP-1'] }, { name: 'B', tickets: ['APP-2', 'APP-3'] }], coordinate: [{ a: 'APP-1', b: 'APP-2', files: ['x'], reason: 'r', evidence: 'e' }] };
  const { schedule: carried, unplaced } = carryForward({ board, previous });
  assert.deepEqual(carried.lanes, [{ name: 'B', tickets: ['APP-3', 'APP-2'] }]);
  assert.deepEqual(carried.coordinate, []);
  assert.deepEqual(unplaced, ['APP-4']);
});
