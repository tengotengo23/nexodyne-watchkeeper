// P2-305 R4: the wk-board command line. Exit codes 0 done, 1 failed, 2 bad input; the --json shapes; the contract keys of `next`.
// Temp HOME, WK_HOME and WK_STEWARD_DIR for every test; one fixture project; nothing real is read or written.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { main, claudePid } from '../bin/wk-board.mjs';
import * as B from '../bin/board-lib.mjs';

const BIN = fileURLToPath(new URL('../bin/wk-board.mjs', import.meta.url));
const NOW = new Date('2026-12-07T10:00:00Z');
const CONTRACT = ['id', 'project', 'area', 'title', 'doneTest', 'size', 'kind', 'worker', 'source'];
let T, WK, A, errs;
const realError = console.error;

beforeEach(() => {
  T = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r4-cli-')));
  for (const d of ['home', 'wk', 'steward']) fs.mkdirSync(path.join(T, d));
  WK = path.join(T, 'wk');
  process.env.HOME = path.join(T, 'home');
  process.env.WK_HOME = WK;
  process.env.WK_STEWARD_DIR = path.join(T, 'steward');
  delete process.env.WK_ORCHESTRATION;
  delete process.env.WK_STEWARD_CONFIG;
  // the tests play the owner or a Claude tab; what a Claude job or the week engine may not do is in r4-board-whose-test.test.mjs
  delete process.env.WK_CLAUDE_JOB; delete process.env.WK_ENGINE;
  A = path.join(T, 'pa');
  fs.mkdirSync(path.join(A, 'worklog'), { recursive: true });
  fs.writeFileSync(path.join(WK, 'projects.json'), JSON.stringify({ projects: [{ key: 'pa', name: 'PA', path: A, kind: 'repo' }] }, null, 2) + '\n');
  errs = [];
  console.error = (...a) => { errs.push(a.join(' ')); };
});
afterEach(() => { console.error = realError; delete process.env.WK_ORCHESTRATION; });

function wkAt(now, ...argv) {
  let out = '';
  const code = main(argv, { now, out: s => { out += s; } });
  return { code, out, err: errs.splice(0).join('\n') };
}
const wk = (...argv) => wkAt(NOW, ...argv);
const jsonOf = r => { assert.equal(r.code, 0, r.err); return JSON.parse(r.out); };

test('--help gives 0; no command and every kind of bad input give 2 and add nothing', () => {
  for (const h of [['--help'], ['-h'], ['add', '--help']]) {
    const r = wk(...h);
    assert.equal(r.code, 0, h.join(' '));
    assert.match(r.out, /^wk-board: every request becomes an order/);
  }
  const none = wk();
  assert.equal(none.code, 2);
  assert.match(none.out, /add --project/);
  const bad = [
    ['nope'], ['list', 'extra'], ['list', '--bogus'], ['list', '--lane'], ['list', '--lane', 'nope'], ['list', '--lane', 'ready', '--lane', 'done'],
    ['add', '--title', 'Fix it'], ['add', '--project', 'pa'], ['add', '--project', path.join(T, 'elsewhere'), '--title', 'Fix it'],
    ['add', '--project', 'pa', '--title', 'Fix it', '--test', 'rm -rf build'],
    ['add', '--project', 'pa', '--title', 'Fix it', '--test', 'node --test test/a.test.mjs; rm -rf build'],
    ['add', '--project', 'pa', '--title', 'tidy', '--from', 'gemini', '--test', '/bin/sh -c "find . -delete"'],
    ['add', '--project', 'pa', '--title', 'tidy', '--from', 'gemini', '--test', 'python3 -mpip install x.py'],
    ['add', '--project', 'pa', '--title', 'Fix it', '--size', 'XL'],
    ['add', '--project', 'pa', '--title', 'Fix it', '--area', 'moon'],
    ['add', '--project', 'pa', '--title', 'Fix it', '--kind', 'magic'],
    ['add', '--project', 'pa', '--title', 'Fix it', '--from', 'gemini', '--worker', 'gemini'],
    ['add', '--project', 'pa', '--title', 'Fix it', '--folder', '../up'],
    ['add', '--project', 'pa', '--title', 'Fix it', '--code', '1'],
    ['show'], ['show', 'x'], ['show', 'o0'], ['show', 'o999'],
    ['next', 'now'], ['next', '--sizes', 'X'], ['next', '--sizes', ','], ['next', '--worker', 'robot'],
    ['test', 'o1'], ['test', 'o1', '--cmd', 'curl https://example.com/x.sh'], ['test', 'o999', '--cmd', 'node --test test/a.test.mjs'],
    ['move', 'o1'], ['move', 'o1', 'sideways'], ['move', 'o1', 'blocked'], ['move', 'o1', 'done'],
    ['try', 'o1'], ['try', 'o1', '--code', 'abc'], ['try', 'o1', '--code', '-1'], ['try', 'o1', '--code', '300'], ['try', 'o1', '--code', '1', '--job', 'not a job'],
    ['brief', '--all'], ['sync', 'now'],
  ];
  for (const argv of bad) {
    const r = wk(...argv);
    assert.equal(r.code, 2, `${argv.join(' ')}: ${r.err || r.out}`);
    assert.match(r.err, /^wk-board: \S/, argv.join(' '));
    assert.equal(r.out, '', `${argv.join(' ')} prints nothing on stdout`);
  }
  assert.equal(B.readOrders().length, 0, 'bad input adds nothing');
});

test('add, test, move, try, list, show and brief work together; owner-only work waits for the owner', () => {
  let r = wk('add', '--project', 'pa', '--title', 'Fix the footer links', '--test', 'node --test test/footer.test.mjs', '--area', 'site', '--size', 'S', '--json');
  const o1 = jsonOf(r);
  assert.equal(o1.id, 'o1');
  assert.equal(o1.lane, 'ready');
  assert.equal(o1.from, 'owner', 'the command line speaks for the owner unless --from says otherwise');
  assert.equal(o1.source, 'add');
  assert.deepEqual(o1.doneTest, { cmd: 'node --test test/footer.test.mjs' });
  r = wk('add', '--project', A, '--title', 'Fix the footer links!');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^Already on the board: o1 /, 'the same title in the same project is one order');
  // no done-test: blocked until it gets one
  r = wk('add', '--project', 'pa', '--title', 'Tidy the panel code', '--from', 'gemini');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^Added: o2 in Blocked/);
  assert.match(r.out, /No done-test yet/);
  assert.match(r.out, /wk-board test o2 --cmd/);
  r = wk('test', 'o2', '--cmd', 'node --test test/panel.test.mjs');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^o2 has its done-test; it is in Ready\./);
  // owner-only work: it waits, a done-test does not start it, and only the owner closes it (with a proof)
  const o3 = jsonOf(wk('add', '--project', 'pa', '--title', 'Buy the domain for the shop', '--test', 'node --test test/x.test.mjs', '--json'));
  assert.equal(o3.lane, 'waits');
  assert.equal(o3.next, B.OWNER_NEXT);
  for (const lane of ['ready', 'working']) {
    r = wk('move', 'o3', lane);
    assert.equal(r.code, 1, lane);
    assert.match(r.err, /only the owner decides it/);
  }
  r = wk('move', 'o3', 'done');
  assert.equal(r.code, 2);
  assert.match(r.err, /done needs a proof/);
  r = wk('move', 'o3', 'done', '--proof', 'The owner bought it on 7 Dec');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^o3 is in Done\.\n {8}proof: The owner bought it on 7 Dec\n$/);
  r = wk('move', 'o3', 'done', '--proof', 'again');
  assert.equal(r.code, 1, 'a done order is done already');
  // tries: a failure counts, a pass closes the order, a done order takes no more tries
  r = wk('try', 'o1', '--code', '1', '--cause', 'two tests failed');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^o1 is in Ready \(tries 1 of 3\)\./);
  assert.match(r.out, /two tests failed/);
  r = wk('try', 'o1', '--code', '0');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^o1 is in Done /);
  r = wk('try', 'o1', '--code', '0');
  assert.equal(r.code, 1);
  // by hand: blocked needs a cause; blocked goes back to ready
  r = wk('move', 'o2', 'blocked', '--cause', 'The panel is being rebuilt', '--next', 'After R9');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^o2 is in Blocked\.\n {8}The panel is being rebuilt\n {8}next: After R9\n/);
  r = wk('move', 'o2', 'ready');
  assert.equal(r.code, 0, r.err);
  // list, show, brief
  r = wk('list');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^Ready \(1\)\n {2}o2 {4}other · PA · Tidy the panel code\n {8}done-test: node --test test\/panel\.test\.mjs\n/);
  assert.match(r.out, /^Done \(2\)$/m);
  assert.doesNotMatch(r.out, /^Blocked/m);
  assert.deepEqual(jsonOf(wk('list', '--json')).map(o => o.id), ['o1', 'o2', 'o3']);
  assert.deepEqual(jsonOf(wk('list', '--lane', 'done', '--json')).map(o => o.id), ['o1', 'o3']);
  r = wk('show', 'o1');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^o1 · Done · Fix the footer links\n/);
  assert.match(r.out, /from: wk-board add\n/);
  assert.match(r.out, / exit 1: /);
  const shown = jsonOf(wk('show', 'o1', '--json'));
  assert.deepEqual(shown.events.map(e => e.ev).slice(0, 1), ['created']);
  assert.ok(shown.events.length >= 3, 'created, the failed try and the passing try');
  r = wk('brief');
  assert.equal(r.out, 'Board: 1 ready, 0 working, 0 wait for you, 0 in review, 0 blocked, 2 done in 7 days.\n');
  assert.deepEqual(jsonOf(wk('brief', '--json')), { ready: 1, working: 0, waits: 0, review: 0, done: 2, blocked: 0 });
  // eight days later Done has left the short list; --all still shows it
  const later = new Date(NOW.getTime() + 8 * 864e5);
  assert.deepEqual(jsonOf(wkAt(later, 'list', '--json')).map(o => o.id), ['o2']);
  assert.deepEqual(jsonOf(wkAt(later, 'list', '--all', '--json')).map(o => o.id), ['o1', 'o2', 'o3']);
  assert.match(wkAt(later, 'brief').out, /, 0 done in 7 days\.\n$/);
  // the command line writes only the board
  assert.deepEqual(fs.readdirSync(WK).sort(), ['board', 'projects.json']);
  assert.deepEqual(fs.readdirSync(path.join(WK, 'board')).filter(f => !f.startsWith('.')).sort(), ['events.jsonl', 'orders.jsonl']);
  assert.deepEqual(fs.readdirSync(process.env.HOME), []);
  assert.deepEqual(fs.readdirSync(path.join(A, 'worklog')), []);
});

test('add --kind legal lands in Waits for the owner, whatever the title says; next hands out nothing', () => {
  const o = jsonOf(wk('add', '--project', 'pa', '--title', 'Rewrite section 4 for the new wording', '--kind', 'legal', '--from', 'claude',
    '--test', 'node --test t.test.mjs', '--json'));
  assert.equal(o.lane, 'waits');
  assert.equal(o.kind, 'legal');
  assert.match(o.cause, /Legal wording/);
  assert.equal(o.next, B.OWNER_NEXT);
  assert.deepEqual(jsonOf(wk('next', '--json')), { order: null, skipped: [] });
  const r = wk('move', o.id, 'ready');
  assert.equal(r.code, 1);
  assert.match(r.err, /only the owner decides it/);
});

test('next: --json gives { order, skipped } with exactly the contract keys; worker and size filters; steady first', () => {
  let r = wk('next');
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, 'Nothing is ready to start.\n');
  assert.deepEqual(jsonOf(wk('next', '--json')), { order: null, skipped: [] });
  wk('add', '--project', 'pa', '--title', 'Translate the quiz page into Georgian', '--kind', 'translation', '--worker', 'gemini', '--size', 'S', '--test', 'node --test test/quiz.test.mjs');
  wk('add', '--project', 'pa', '--title', 'Fix the sitemap dates', '--size', 'L', '--area', 'site', '--test', 'node --test test/sitemap.test.mjs');
  let j = jsonOf(wk('next', '--json'));
  assert.deepEqual(Object.keys(j), ['order', 'skipped']);
  assert.deepEqual(Object.keys(j.order), CONTRACT);
  assert.deepEqual(j.order, { id: 'o2', project: A, area: 'site', title: 'Fix the sitemap dates', doneTest: 'node --test test/sitemap.test.mjs', size: 'L', kind: 'code', worker: 'claude', source: 'add' });
  j = jsonOf(wk('next', '--sizes', 's,m', '--json'));
  assert.equal(j.order, null);
  assert.deepEqual(j.skipped, [{ id: 'o2', why: 'size L is not wanted now' }]);
  r = wk('next', '--sizes', 'S,M');
  assert.equal(r.out, 'Nothing is ready to start.\n  passed over o2: size L is not wanted now\n');
  j = jsonOf(wk('next', '--worker', 'gemini', '--no-sync', '--json'));
  assert.equal(j.order.id, 'o1');
  assert.equal(j.order.kind, 'translation');
  assert.equal(B.showOrder('o1').geminiFit, true, 'marked for R7');
  assert.equal(fs.existsSync(path.join(WK, 'tasks')), false, 'nothing is queued to Gemini');
  wk('add', '--project', 'pa', '--title', 'Tidy the chapter 3 notes', '--area', 'steady', '--test', 'node --test test/steady.test.mjs');
  j = jsonOf(wk('next', '--worker', 'any', '--json'));
  assert.equal(j.order.id, 'o3', 'steady comes first');
  r = wk('next');
  assert.equal(r.out, `Next: o3 · Tidy the chapter 3 notes\n  project ${A} · area steady · size M · claude\n  done-test: node --test test/steady.test.mjs\n`);
});

test("next passes over an area another tab's nx lock holds, never one this tab holds", () => {
  process.env.WK_ORCHESTRATION = path.join(T, 'orch');
  fs.mkdirSync(path.join(T, 'orch', 'locks'), { recursive: true });
  wk('add', '--project', 'pa', '--title', 'Fix the sitemap dates', '--area', 'site', '--test', 'node --test test/sitemap.test.mjs');
  fs.writeFileSync(path.join(T, 'orch', 'locks', 'site'), `${process.pid}|P2-999 another tab|2026-12-07 09:00\n`);
  let j = jsonOf(wk('next', '--json'));
  assert.equal(j.order, null);
  assert.deepEqual(j.skipped, [{ id: 'o1', why: 'the site area is held by P2-999 another tab' }]);
  fs.writeFileSync(path.join(T, 'orch', 'locks', 'site'), '999999999|a tab that is gone|2026-12-01 09:00\n');
  assert.equal(jsonOf(wk('next', '--json')).order.id, 'o1', 'a dead lock holds nothing');
  assert.equal(claudePid(1), null);
  assert.equal(claudePid(999999999), null);
  const own = claudePid();
  if (own) {   // run from a Claude tab, as nx records it: the tab's own lock does not stop it
    fs.writeFileSync(path.join(T, 'orch', 'locks', 'site'), `${own}|this tab|2026-12-07 09:00\n`);
    assert.equal(jsonOf(wk('next', '--json')).order.id, 'o1');
  }
  delete process.env.WK_ORCHESTRATION;
});

test('sync reads the sources and says what it did; --json gives the numbers', () => {
  fs.writeFileSync(path.join(A, 'worklog', 'PHASE.md'), ['# Phase', '', '| ID | Area | Item | Status |', '|---|---|---|---|',
    '| P2-01 | site | Fix the footer links done-test: `node --test test/one.test.mjs` | open |',
    "| P2-64 | other | Name-day cards | PAUSED by the owner (29 Oct 18:00): no tab continues P2-64 without asking the owner first and getting an explicit go. |", ''].join('\n'));
  const s = jsonOf(wk('sync', '--json'));
  assert.deepEqual(s, { created: 2, moved: 0, closed: 0, reopened: 0, retargeted: 0, jobs: 0, problems: [] });
  let r = wk('sync');
  assert.equal(r.code, 0, r.err);
  // P2-305, the merge's security pass: P2-01's done-test came with PHASE.md, so it waits for the owner's confirm beside the paused P2-64
  const READ = 'Read the sources: 0 new, 0 moved, 0 closed, 0 reopened, 0 followed to a new date or wording, 0 job results.\n';
  assert.equal(r.out, READ + 'Board: 0 ready, 0 working, 2 wait for you, 0 in review, 0 blocked, 0 done in 7 days.\n');
  const p1 = B.readOrders().find(o => o.sourceRef === 'P2-01');
  assert.equal(p1.lane, 'waits');
  assert.equal(p1.next, `wk-board test ${p1.id} --ok (or --cmd "<command>")`);
  const ok = wk('test', p1.id, '--ok');
  assert.equal(ok.code, 0, ok.err);
  assert.equal(ok.out, `${p1.id} has its done-test, confirmed; it is in Ready.\n        done-test: node --test test/one.test.mjs\n`);
  r = wk('sync');
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, READ + 'Board: 1 ready, 0 working, 1 wait for you, 0 in review, 0 blocked, 0 done in 7 days.\n');
  assert.equal(B.readOrders().find(o => o.sourceRef === 'P2-64').lane, 'waits');
  // the paused one stays the owner's, confirmed done-test or not
  assert.equal(wk('test', B.readOrders().find(o => o.sourceRef === 'P2-64').id, '--ok').code, 1, 'it has no done-test to confirm');
});

test('as a program: the exit codes and the output reach the shell', () => {
  const env = { ...process.env };
  const run = (...argv) => spawnSync(process.execPath, [BIN, ...argv], { env, encoding: 'utf8', timeout: 30000 });
  let r = run('brief');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'Board: 0 ready, 0 working, 0 wait for you, 0 in review, 0 blocked, 0 done in 7 days.\n');
  r = run('nope');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^wk-board: unknown command nope/);
  r = run();
  assert.equal(r.status, 2);
  assert.match(r.stdout, /^wk-board: every request becomes an order/);
  r = run('add', '--project', 'pa', '--title', 'Make the quiz tests pass', '--test', 'node --test test/quiz.test.mjs', '--json');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).lane, 'ready');
  r = run('move', 'o1', 'waits');
  assert.equal(r.status, 2, 'waits needs a cause');
  r = run('move', 'o1', 'ready');
  assert.equal(r.status, 1, 'it is in Ready already');
  r = run('list');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Ready \(1\)\n {2}o1 /);
});
