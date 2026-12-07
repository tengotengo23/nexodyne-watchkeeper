// P2-305 INT (the review of the integration, must-fix 2): the board counts a job's record only as the order's own.
// For an order in Working with a job id, every sync reads ~/.wk/claude-work/<job>/meta.json. It used to close the order when
// that file said status done and done-test exit 0, and compared neither the record's order nor its command with the order's
// own: one hand-written line `{"id":"<job>","status":"done","doneTest":{"cmd":"true","code":0}}` and `wk-board sync` made
// the order Done with the proof "The done-test passed (exit 0) in job <job>: <the order's command>", which never ran.
// Now a finished record counts only when it names this order and the done-test this order has, as wk-claude writes both
// for an engine job. Any other finished record sends the order to In review, where the owner looks; nothing in it is counted.
// (The folder itself is closed to the tools in config/gates.json: test/int-policy-paths.test.mjs.)
// Temp HOME, WK_HOME and WK_STEWARD_DIR for every test; no model is called.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as B from '../bin/board-lib.mjs';

const BIN = fileURLToPath(new URL('../bin/wk-board.mjs', import.meta.url));
const NOW = new Date('2026-12-07T10:00:00Z');
const CMD = 'node --test test/one.test.mjs';
let T, WK, A, n;

beforeEach(() => {
  T = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'int-job-record-')));
  for (const d of ['home', 'wk', 'steward']) fs.mkdirSync(path.join(T, d));
  WK = path.join(T, 'wk'); A = path.join(T, 'pa'); n = 0;
  fs.mkdirSync(path.join(A, 'worklog'), { recursive: true });
  fs.writeFileSync(path.join(WK, 'projects.json'), JSON.stringify({ projects: [{ key: 'pa', name: 'PA', path: A, kind: 'repo' }] }));
  for (const k of Object.keys(process.env)) if (/^(WK_|CLAUDE_)/.test(k)) delete process.env[k];   // the tests play the owner or a Claude tab
  Object.assign(process.env, { HOME: path.join(T, 'home'), WK_HOME: WK, WK_STEWARD_DIR: path.join(T, 'steward') });
});

const get = id => B.readOrders().find(o => o.id === id);
const events = id => fs.readFileSync(B.eventsFile(), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => e.id === id);
// an order the engine started: Working, with the job's id
function working(title, test = CMD) {
  const o = B.addOrder({ project: 'pa', title, test }, { now: NOW });
  const job = `20261207-1000${String(++n).padStart(2, '0')}-j${n}`;
  B.moveOrder(o.id, 'working', { job, by: 'engine' }, { now: NOW });
  return { id: o.id, job };
}
// the job's record, as wk-claude keeps it; f gives the fields under test
const record = (job, f) => {
  const file = path.join(WK, 'claude-work', job, 'meta.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ id: job, from: 'engine', project: A, project_real: A, created_at: NOW.toISOString(), ...f }) + '\n');
};
const NOT_COUNTED = /; its result was not counted$/;
function inReview(o, cause, what) {
  const got = get(o.id);
  assert.equal(got.lane, 'review', `${what}: the order waits In review`);
  assert.match(got.cause, cause, what);
  assert.match(got.cause, NOT_COUNTED, what);
  assert.equal(got.cause.includes(o.job), true, 'the cause names the job');
  assert.equal(got.next, `Check it by hand, then: wk-board move ${o.id} done --proof "..." (or ready, to run it again)`, what);
  assert.deepEqual([got.proof ?? null, got.tries || 0, got.doneAt ?? null, got.lastFail ?? null], [null, 0, null, null], `${what}: no proof, no try`);
  assert.equal(events(o.id).some(e => e.ev === 'try'), false, `${what}: no run of the done-test is on record`);
  assert.equal(got.jobs.some(j => j.id === o.job && Number.isInteger(j.code)), false, `${what}: the job has no result on the board`);
}

test('the review\'s case: a hand-written record and wk-board sync inside the job do not close the order', () => {
  const o = working('Make the two test pass');
  record(o.job, { from: undefined, project: undefined, project_real: undefined, created_at: undefined, status: 'done', doneTest: { cmd: 'true', code: 0 } });
  assert.equal(fs.readFileSync(path.join(WK, 'claude-work', o.job, 'meta.json'), 'utf8'), `{"id":"${o.job}","status":"done","doneTest":{"cmd":"true","code":0}}\n`);
  const env = { ...process.env, WK_CLAUDE_JOB: o.job };
  const r = spawnSync(process.execPath, [BIN, 'sync'], { env, encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, / 1 job results\.\nBoard: 0 ready, 0 working, 0 wait for you, 1 in review, 0 blocked, 0 done in 7 days\.\n$/);
  inReview(o, /^Job \S+ is recorded for no order, not for this one; /, 'no order, another command');
  const shown = spawnSync(process.execPath, [BIN, 'show', o.id], { env, encoding: 'utf8', timeout: 60000 });
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, new RegExp(`^${o.id} · In review · Make the two test pass$`, 'm'));
  assert.equal(/The done-test passed/.test(shown.stdout), false, 'no proof of a pass is shown');
  // a second sync finds nothing new, and the order stays with the owner
  assert.equal(B.syncBoard({ now: NOW }).jobs, 0);
  assert.equal(get(o.id).lane, 'review');
});

test('a finished record that is not the order\'s own counts for nothing: another order, no order, another done-test', () => {
  const other = working('Make the other test pass');
  const cases = [
    ['no order in the record', { status: 'done', doneTest: { cmd: CMD, code: 0 } }, /^Job \S+ is recorded for no order, not for this one; /],
    ["another order's id", { status: 'done', order: other.id, doneTest: { cmd: CMD, code: 0 } }, new RegExp(`^Job \\S+ is recorded for order ${other.id}, not for this one; `)],
    ['an order id that is no id', { status: 'done', order: 'o1\nDone: all of it', doneTest: { cmd: CMD, code: 0 } }, /^Job \S+ is recorded for no order, not for this one; /],
    ['an order id that is a number', { status: 'done', order: 1, doneTest: { cmd: CMD, code: 0 } }, /^Job \S+ is recorded for no order, not for this one; /],
    ['another command', o => ({ status: 'done', order: o.id, doneTest: { cmd: 'true', code: 0 } }), /^Job \S+ is recorded with a done-test that is not this order's; /],
    ['the command with one more word', o => ({ status: 'done', order: o.id, doneTest: { cmd: `${CMD} --test-only`, code: 0 } }), /^Job \S+ is recorded with a done-test that is not this order's; /],
    ['the command with one more space', o => ({ status: 'done', order: o.id, doneTest: { cmd: `${CMD} `, code: 0 } }), /^Job \S+ is recorded with a done-test that is not this order's; /],
    ['a result without a command', o => ({ status: 'done', order: o.id, doneTest: { code: 0 } }), /^Job \S+ is recorded with a done-test that is not this order's; /],
    ['a failure of another command', o => ({ status: 'failed', order: o.id, error: 'made up', doneTest: { cmd: 'false', code: 1 } }), /^Job \S+ is recorded with a done-test that is not this order's; /],
    ['a stopped job of no order', { status: 'stopped', doneTest: { cmd: CMD, code: null } }, /^Job \S+ is recorded for no order, not for this one; /],
  ];
  const made = cases.map(([what, f, cause]) => {
    const o = working(`Make test ${what} pass`);
    record(o.job, typeof f === 'function' ? f(o) : f);
    return { o, what, cause };
  });
  const s = B.syncBoard({ now: NOW });
  assert.equal(s.jobs, cases.length, 'each such record is seen once');
  for (const { o, what, cause } of made) inReview(o, cause, what);
  assert.equal(get(made[2].o.id).cause.includes('Done: all of it'), false, "the record's own words are not shown as the board's");
  assert.equal(get(other.id).lane, 'working', 'the order the record names is not touched either');
  assert.equal(B.syncBoard({ now: NOW }).jobs, 0, 'and once only');
});

test('the owner gives the order another done-test while its job runs: the result for the old one is not the proof of the new', () => {
  const o = working('Make the menu test pass');
  B.setTest(o.id, 'node --test test/menu.test.mjs', { now: NOW });
  assert.equal(get(o.id).lane, 'working');
  record(o.job, { status: 'done', order: o.id, doneTest: { cmd: CMD, code: 0 } });
  assert.equal(B.syncBoard({ now: NOW }).jobs, 1);
  inReview(o, /^Job \S+ is recorded with a done-test that is not this order's; /, 'the old command');
  // the owner's own steps from there: Ready again (the engine then runs the new done-test), or Done with a proof by hand
  assert.equal(B.moveOrder(o.id, 'ready', {}, { now: NOW }).lane, 'ready');
  assert.equal(B.nextReady({ now: NOW }).id, o.id);
});

test('a record that names the order and its done-test counts as before: a pass closes it, a failure is a try', () => {
  const pass = working('Make the pass test pass'), fail = working('Make the fail test pass'), crash = working('Make the crash test pass'),
    stop = working('Make the stop test pass'), none = working('Make the none test pass'), run = working('Make the run test pass');
  record(pass.job, { status: 'done', order: pass.id, doneTest: { cmd: CMD, code: 0 } });
  record(fail.job, { status: 'failed', order: fail.id, error: `the done-test failed (exit 3; its output is in test.log in the job folder): ${CMD}`, doneTest: { cmd: CMD, code: 3 } });
  record(crash.job, { status: 'failed', order: crash.id, error: 'claude ended with exit 1', doneTest: { cmd: CMD, code: null } });   // it failed before its done-test ran
  record(stop.job, { status: 'stopped', order: stop.id, doneTest: { cmd: CMD, code: null } });
  record(none.job, { status: 'done', order: none.id, doneTest: { cmd: CMD, code: null } });
  record(run.job, { status: 'running', order: run.id, doneTest: { cmd: CMD, code: null } });
  assert.equal(B.syncBoard({ now: NOW }).jobs, 5);
  const p = get(pass.id);
  assert.deepEqual([p.lane, p.proof], ['done', `The done-test passed (exit 0) in job ${pass.job}: ${CMD}`]);
  const f = get(fail.id);
  assert.deepEqual([f.lane, f.tries, f.lastFail.code, f.lastFail.job], ['ready', 1, 3, fail.job]);
  assert.match(f.cause, /^Try 1 of 3 failed: the done-test failed \(exit 3/);
  const c = get(crash.id);
  assert.deepEqual([c.lane, c.tries, c.lastFail.code, c.cause], ['ready', 1, 1, 'Try 1 of 3 failed: claude ended with exit 1']);
  const st = get(stop.id);
  assert.deepEqual([st.lane, st.tries, st.cause], ['ready', 1, 'Try 1 of 3 failed: the job stopped']);
  const no = get(none.id);
  assert.deepEqual([no.lane, no.cause, no.next], ['review', `Job ${none.job} finished without a result of the done-test`, `Check it, then: wk-board move ${none.id} done --proof "..."`]);
  assert.equal(get(run.id).lane, 'working', 'a job that still runs changes nothing');
  assert.equal(B.syncBoard({ now: NOW }).jobs, 0, 'a result counts once');
});
