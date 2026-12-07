// P2-305, the merge's security pass: whose done-test it is. The week engine runs an order's done-test without the owner's
// press, so the command must be one the owner or a Claude tab gave or confirmed on the board (testBy 'board'). A command that
// came with the order's source (a marker in PHASE.md or on the notes page, a failed Gemini task's test field, a job record),
// from Gemini, or from inside a Claude job or the engine waits in "Waits for you" until the owner says
// `wk-board test <id> --ok` (or gives another); a job and the engine can neither give nor confirm one.
// Temp HOME, WK_HOME and WK_STEWARD_DIR for every test; nothing real is read or written, and no model is called.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as B from '../bin/board-lib.mjs';
import { main } from '../bin/wk-board.mjs';
import { stateFile } from '../bin/notes-lib.mjs';

const BIN = fileURLToPath(new URL('../bin/wk-board.mjs', import.meta.url));
const NOW = new Date('2026-12-07T10:00:00Z');
const JOB = '20261207-090000-tidy-1';
let T, WK, A, errs;
const realError = console.error;

beforeEach(() => {
  T = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r4-whose-')));
  for (const d of ['home', 'wk', 'steward']) fs.mkdirSync(path.join(T, d));
  WK = path.join(T, 'wk');
  process.env.HOME = path.join(T, 'home');
  process.env.WK_HOME = WK;
  process.env.WK_STEWARD_DIR = path.join(T, 'steward');
  for (const k of ['WK_ORCHESTRATION', 'WK_STEWARD_CONFIG', 'WK_CLAUDE_JOB', 'WK_ENGINE']) delete process.env[k];   // the owner or a Claude tab, unless a test says otherwise
  A = path.join(T, 'pa');
  fs.mkdirSync(path.join(A, 'worklog'), { recursive: true });
  writeJSON(path.join(WK, 'projects.json'), { projects: [{ key: 'pa', name: 'PA', path: A, kind: 'repo' }] });
  errs = [];
  console.error = (...a) => { errs.push(a.join(' ')); };
});
afterEach(() => { console.error = realError; fs.rmSync(T, { recursive: true, force: true }); });

function write(f, s) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); }
function writeJSON(f, j) { write(f, JSON.stringify(j, null, 2) + '\n'); }
const row = (id, area, item, status) => `| ${id} | ${area} | ${item} | ${status} |`;
const phase = rows => write(path.join(A, 'worklog', 'PHASE.md'), ['# Phase', '', '| ID | Area | Item | Status |', '|---|---|---|---|', ...rows, '', 'Rules: one file per item.', ''].join('\n'));
const mark = cmd => `done-test: \`${cmd}\``;
const orders = () => B.readOrders();
const byRef = ref => orders().find(o => o.sourceRef === ref);
const byTitle = t => orders().find(o => o.title === t);
const boardText = () => fs.readFileSync(B.ordersFile(), 'utf8');
const nextOf = o => `wk-board test ${o.id} --ok (or --cmd "<command>")`;
const WAITS = {
  source: "Its done-test came with the order's source, not from you: read it, then confirm it or give another",
  gemini: 'Its done-test came from Gemini, not from you: read it, then confirm it or give another',
  job: 'Its done-test was given inside a Claude job, not from you: read it, then confirm it or give another',
};
function wk(...argv) {
  let out = '';
  const code = main(argv, { now: NOW, out: s => { out += s; } });
  return { code, out, err: errs.splice(0).join('\n') };
}
// the command as a program, in the environment a Claude job or the engine gives
const program = (extra, ...argv) => spawnSync(process.execPath, [BIN, ...argv], { env: { ...process.env, ...extra }, encoding: 'utf8', timeout: 60000 });

// every way a done-test reaches the board without the owner's own word
function everySource() {
  phase([row('P2-01', 'site', `Fix the footer links ${mark('node --test test/one.test.mjs')}`, 'open')]);
  const item = (id, f) => ({ id, section: 'Reminders', group: '', title: `Item ${id}`, refs: [], open: true, class: null, task: null, who: null, done: false, gone: false, newestDate: '2026-12-01', ...f });
  writeJSON(stateFile(A), { version: 1, project: A, items: { n1: item('n1', { title: `Fix the sitemap dates ${mark('node --test test/sitemap.test.mjs')}`, class: 'doable' }) } });
  writeJSON(path.join(WK, 'tasks', '20261205-101010-fix-footer', 'meta.json'), { id: '20261205-101010-fix-footer', created_at: '2026-12-05T10:10:10.000Z', from: 'gemini', title: 'Fix the footer',
    kind: 'code', repo: A, allow: ['site-a/footer.html'], test: 'node --test test/footer.test.mjs', status: 'failed', note: 'the test failed twice' });
  writeJSON(path.join(WK, 'claude-work', '20261206-080000-timer', 'meta.json'), { id: '20261206-080000-timer', status: 'done', from: 'gemini', project: A, project_real: A,
    created_at: '2026-12-06T08:00:00.000Z', preview: 'Make the quiz timer test pass', error: null, doneTest: { cmd: 'node --test test/timer.test.mjs', code: 1 } });
  B.syncBoard({ now: NOW });
  B.addOrder({ project: 'pa', title: 'Repair the menu', test: 'node --test test/menu.test.mjs', from: 'gemini' }, { now: NOW });
  B.addOrder({ project: 'pa', title: 'Tidy the reports page', test: 'node --test test/reports.test.mjs' }, { now: NOW, env: { WK_CLAUDE_JOB: JOB } });
  B.addOrder({ project: 'pa', title: 'Speed up the quiz page', test: 'node --test test/quiz.test.mjs', from: 'owner' }, { now: NOW, env: { WK_ENGINE: '1' } });
  return [
    [byRef('P2-01'), 'source', 'node --test test/one.test.mjs'],
    [byRef('n1'), 'source', 'node --test test/sitemap.test.mjs'],
    [byRef('20261205-101010-fix-footer'), 'source', 'node --test test/footer.test.mjs'],
    [byRef('20261206-080000-timer'), 'source', 'node --test test/timer.test.mjs'],
    [byTitle('Repair the menu'), 'gemini', 'node --test test/menu.test.mjs'],
    [byTitle('Tidy the reports page'), 'job', 'node --test test/reports.test.mjs'],
    [byTitle('Speed up the quiz page'), 'job', 'node --test test/quiz.test.mjs'],
  ];
}

test('inJob: a Claude job (WK_CLAUDE_JOB) or the week engine itself (WK_ENGINE=1), and nothing else', () => {
  assert.deepEqual([B.inJob({}), B.inJob({ WK_CLAUDE_JOB: '' }), B.inJob({ WK_ENGINE: '' }), B.inJob({ WK_ENGINE: 'antigravity' })], [false, false, false, false]);
  assert.deepEqual([B.inJob({ WK_CLAUDE_JOB: JOB }), B.inJob({ WK_CLAUDE_JOB: '1' }), B.inJob({ WK_ENGINE: '1' }), B.inJob({ WK_CLAUDE_JOB: JOB, WK_ENGINE: '1' })], [true, true, true, true]);
  assert.equal(B.inJob(), false, 'this test plays the owner');
});

test('a done-test that came with a source, from Gemini or from inside a job waits for the owner: nothing hands it out, moves it or counts a try', () => {
  const all = everySource();
  assert.equal(orders().length, 7);
  for (const [o, by, cmd] of all) {
    assert.ok(o, `${cmd}: the order is on the board`);
    assert.equal(o.doneTest.cmd, cmd, 'the command is kept as it was read, for the owner to see');
    assert.equal(o.testBy, by, cmd);
    assert.equal(o.lane, 'waits', cmd);
    assert.equal(o.cause, WAITS[by]);
    assert.equal(o.next, nextOf(o));
  }
  for (const worker of ['claude', 'gemini', 'any']) {
    assert.equal(B.nextReady({ now: NOW, cfg: { worker } }), null, `nothing for ${worker}`);
    assert.equal(B.pickReady({ now: NOW, cfg: { worker, sync: false } }).order, null);
  }
  for (const [o] of all) {
    for (const lane of ['ready', 'working', 'review']) {
      assert.throws(() => B.moveOrder(o.id, lane, { job: lane === 'working' ? JOB : undefined }, { now: NOW }), e => e instanceof B.BoardError && e.code === 1 && /cannot go from Waits for you/.test(e.message), `${o.id} to ${lane}`);
    }
    assert.throws(() => B.recordTry(o.id, { code: 0 }, { now: NOW }), e => e.code === 1 && /a try counts only while it is ready, working or in review/.test(e.message));
  }
  assert.deepEqual(orders().map(o => o.lane), Array(7).fill('waits'), 'nothing moved');
  assert.equal(wk('next', '--worker', 'any').out, 'Nothing is ready to start.\n');
  assert.match(wk('brief').out, /^Board: 0 ready, 0 working, 7 wait for you, /);
});

test('the owner confirms: the same command, Ready, and from then on the board keeps it whatever the source says', () => {
  const all = everySource();
  const text = Object.fromEntries(all.map(([o, , cmd]) => [o.id, cmd]));
  for (const [o, , cmd] of all) {
    const c = B.confirmTest(o.id, { now: NOW });
    assert.equal(c.lane, 'ready', cmd);
    assert.equal(c.testBy, 'board');
    assert.equal(c.doneTest.cmd, cmd, 'the confirm changes no word of the command');
    assert.equal(c.cause, null);
    const ev = B.showOrder(o.id).events.filter(e => e.ev === 'test');
    assert.deepEqual(ev.map(e => [e.cmd, e.by, e.confirmed]), [[cmd, 'cli', true]], 'the confirm is in the order\'s history');
  }
  const handOut = () => { const got = []; for (let i = 0; i < 9; i++) { const n = B.nextReady({ now: NOW, cfg: { worker: 'any', skip: got.map(g => g.id) } }); if (n) got.push(n); } return got; };
  assert.deepEqual(handOut().map(n => [n.id, n.doneTest]).sort(), Object.entries(text).sort(), 'all seven are handed out, each with the command the owner read');
  // the sources change their text after the confirm: the marker in PHASE.md, the task's test field, the job record
  phase([row('P2-01', 'site', `Fix the footer links ${mark('node scripts/other.mjs')}`, 'open')]);
  const tf = path.join(WK, 'tasks', '20261205-101010-fix-footer', 'meta.json'), jf = path.join(WK, 'claude-work', '20261206-080000-timer', 'meta.json');
  writeJSON(tf, { ...JSON.parse(fs.readFileSync(tf, 'utf8')), test: 'node scripts/other.mjs' });
  writeJSON(jf, { ...JSON.parse(fs.readFileSync(jf, 'utf8')), doneTest: { cmd: 'node scripts/other.mjs', code: 1 } });
  B.syncBoard({ now: NOW });
  assert.deepEqual(handOut().map(n => [n.id, n.doneTest]).sort(), Object.entries(text).sort(), 'a confirmed done-test is the board\'s own: no source rewrites it');
  assert.ok(orders().every(o => o.testBy === 'board' && o.lane === 'ready'));
});

test('before the confirm the order follows its source and goes on waiting; the owner may give another command instead', () => {
  phase([row('P2-01', 'site', `Fix the footer links ${mark('node --test test/one.test.mjs')}`, 'open'), row('P2-02', 'site', `Fix the header ${mark('node --test test/two.test.mjs')}`, 'open')]);
  B.syncBoard({ now: NOW });
  phase([row('P2-01', 'site', `Fix the footer links ${mark('node scripts/changed.mjs')}`, 'open'), row('P2-02', 'site', 'Fix the header', 'open')]);
  B.syncBoard({ now: NOW });
  let o = byRef('P2-01');
  assert.equal(o.doneTest.cmd, 'node scripts/changed.mjs');
  assert.deepEqual([o.lane, o.testBy, o.cause], ['waits', 'source', WAITS.source]);
  o = byRef('P2-02');
  assert.deepEqual([o.doneTest, o.testBy, o.lane], [null, null, 'blocked'], 'the marker is gone: no done-test, nothing to confirm');
  assert.throws(() => B.confirmTest(o.id, { now: NOW }), e => e.code === 1 && /has no done-test to confirm/.test(e.message));
  // the owner gives another command instead of the one that came with the source
  const g = B.setTest(byRef('P2-01').id, 'node --test test/mine.test.mjs', { now: NOW });
  assert.deepEqual([g.doneTest.cmd, g.testBy, g.lane], ['node --test test/mine.test.mjs', 'board', 'ready']);
  B.syncBoard({ now: NOW });
  assert.equal(byRef('P2-01').doneTest.cmd, 'node --test test/mine.test.mjs');
  assert.equal(B.nextReady({ now: NOW }).doneTest, 'node --test test/mine.test.mjs');
  // a command the board's rules refuse cannot be confirmed either
  phase([row('P2-03', 'site', `Clear the build ${mark('rm -rf build')}`, 'open')]);
  B.syncBoard({ now: NOW });
  const bad = byRef('P2-03');
  assert.equal(bad.lane, 'blocked');
  assert.match(bad.cause, /^The done-test is refused: /);
  assert.throws(() => B.confirmTest(bad.id, { now: NOW }), e => e.code === 1 && /is refused: /.test(e.message));
  assert.equal(byRef('P2-03').testBy, 'source');
});

test('a Claude job and the week engine can neither give nor confirm a done-test', () => {
  phase([row('P2-01', 'site', `Fix the footer links ${mark('node --test test/one.test.mjs')}`, 'open'), row('P2-02', 'site', 'Fix the header', 'open')]);
  B.syncBoard({ now: NOW });
  const w = byRef('P2-01'), b = byRef('P2-02');
  assert.deepEqual([w.lane, b.lane], ['waits', 'blocked']);
  const before = boardText();
  const REFUSED = /^a done-test is given or confirmed by the owner or a Claude tab, never from inside a Claude job or the week engine; the order waits for the owner$/;
  for (const env of [{ WK_CLAUDE_JOB: JOB }, { WK_ENGINE: '1' }, { WK_CLAUDE_JOB: JOB, WK_ENGINE: '1' }]) {
    assert.throws(() => B.confirmTest(w.id, { now: NOW, env }), e => e instanceof B.BoardError && e.code === 1 && REFUSED.test(e.message));
    assert.throws(() => B.setTest(w.id, 'node --test test/x.test.mjs', { now: NOW, env }), e => e.code === 1 && REFUSED.test(e.message));
    assert.throws(() => B.setTest(b.id, 'node --test test/x.test.mjs', { now: NOW, env }), e => e.code === 1 && REFUSED.test(e.message));
  }
  assert.equal(boardText(), before, 'the board is as it was');
  // the same as programs, in the environment wk-claude gives a job and the engine gives its own calls
  for (const env of [{ WK_CLAUDE_JOB: JOB }, { WK_ENGINE: '1' }]) {
    for (const argv of [['test', w.id, '--ok'], ['test', w.id, '--cmd', 'node --test test/x.test.mjs'], ['test', b.id, '--cmd', 'node --test test/x.test.mjs']]) {
      const r = program(env, ...argv);
      assert.equal(r.status, 1, `${argv.join(' ')}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, /never from inside a Claude job or the week engine/);
      assert.equal(r.stdout, '');
    }
    for (const argv of [['move', w.id, 'ready'], ['move', w.id, 'working'], ['try', w.id, '--code', '0']]) assert.equal(program(env, ...argv).status, 1, argv.join(' '));
  }
  assert.equal(boardText(), before, 'the board is as it was');
  // a job may add an order, and its done-test waits for the owner; the engine's own mark counts the same
  const r = program({ WK_CLAUDE_JOB: JOB }, 'add', '--project', 'pa', '--title', 'Tidy the reports page', '--test', 'node --test test/reports.test.mjs');
  assert.equal(r.status, 0, r.stderr);
  const added = byTitle('Tidy the reports page');
  assert.equal(r.stdout, `Added: ${added.id} in Waits for you · Tidy the reports page\n        ${WAITS.job}\n        next: ${nextOf(added)}\n        done-test: node --test test/reports.test.mjs\n`);
  assert.deepEqual([added.lane, added.testBy, added.from], ['waits', 'job', 'owner'], 'whatever --from says, the job mark decides');
  const none = program({ WK_CLAUDE_JOB: JOB }, 'next', '--worker', 'any', '--json');
  assert.equal(none.status, 0, none.stderr);
  assert.equal(JSON.parse(none.stdout).order, null);
  // outside the job the owner confirms it, and then it is handed out
  const ok = program({}, 'test', added.id, '--ok');
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, `${added.id} has its done-test, confirmed; it is in Ready.\n        done-test: node --test test/reports.test.mjs\n`);
  assert.equal(B.nextReady({ now: NOW, cfg: { worker: 'any' } }).id, added.id);
});

test('an order from Gemini with a done-test waits, whoever runs the command; without one it is blocked as before', () => {
  let r = wk('add', '--project', 'pa', '--title', 'Repair the menu', '--from', 'gemini', '--test', 'node --test test/menu.test.mjs');
  assert.equal(r.code, 0, r.err);
  const g = byTitle('Repair the menu');
  assert.deepEqual([g.lane, g.testBy, g.cause], ['waits', 'gemini', WAITS.gemini]);
  assert.match(r.out, /^Added: o\d+ in Waits for you · Repair the menu\n/);
  r = wk('add', '--project', 'pa', '--title', 'Repair the footer', '--from', 'gemini');
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([byTitle('Repair the footer').lane, byTitle('Repair the footer').testBy], ['blocked', null]);
  // the same title again changes nothing: the first order comes back, still waiting
  r = wk('add', '--project', 'pa', '--title', 'Repair the menu', '--test', 'node scripts/other.mjs');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^Already on the board: /);
  assert.deepEqual([byTitle('Repair the menu').doneTest.cmd, byTitle('Repair the menu').testBy, byTitle('Repair the menu').lane], ['node --test test/menu.test.mjs', 'gemini', 'waits']);
  assert.equal(B.nextReady({ now: NOW, cfg: { worker: 'any' } }), null);
  // an owner's or a tab's own order is ready at once, as before
  const mine = B.addOrder({ project: 'pa', title: 'Refactor the timer', test: 'node --test test/timer.test.mjs', from: 'claude' }, { now: NOW });
  assert.deepEqual([mine.lane, mine.testBy], ['ready', 'board']);
});

test('a row that does not say whose done-test it is fails closed, in Ready and in Working too', () => {
  const a = B.addOrder({ project: 'pa', title: 'Refactor the timer', test: 'node --test test/timer.test.mjs' }, { now: NOW });
  const b = B.addOrder({ project: 'pa', title: 'Refactor the menu', test: 'node --test test/menu.test.mjs' }, { now: NOW });
  const c = B.addOrder({ project: 'pa', title: 'Refactor the footer', test: 'node --test test/footer.test.mjs' }, { now: NOW });
  B.moveOrder(c.id, 'working', { job: JOB }, { now: NOW });
  assert.deepEqual(orders().map(o => [o.lane, o.testBy]), [['ready', 'board'], ['ready', 'board'], ['working', 'board']]);
  // an older row, or one written by another hand: the field is missing, or holds a word the board never writes
  const rows = orders();
  delete rows[0].testBy; rows[1].testBy = 'constructor'; rows[2].testBy = 'Board';
  fs.writeFileSync(B.ordersFile(), rows.map(o => JSON.stringify(o)).join('\n') + '\n');
  assert.equal(B.pickReady({ now: NOW, cfg: { worker: 'any', sync: false } }).order, null, 'not handed out even before the board reads its sources again');
  assert.throws(() => B.moveOrder(a.id, 'working', { job: JOB }, { now: NOW }), e => e.code === 1 && /is not ready: Its done-test came with the order's source/.test(e.message));
  assert.equal(B.nextReady({ now: NOW, cfg: { worker: 'any' } }), null);
  const after = orders();
  assert.deepEqual(after.map(o => o.lane), ['waits', 'waits', 'waits']);
  assert.equal(after[0].cause, WAITS.source);
  assert.equal(after[1].cause, WAITS.source);
  assert.equal(after[2].cause, `Taken off Working: ${WAITS.source}`, 'the engine sees the lane and stops the job');
  assert.equal(B.confirmTest(a.id, { now: NOW }).lane, 'ready');
});

test('wk-board test: --ok confirms, --cmd gives another; both, neither or nothing to confirm is refused', () => {
  phase([row('P2-01', 'site', `Fix the footer links ${mark('node --test test/one.test.mjs')}`, 'open'), row('P2-02', 'site', 'Fix the header', 'open')]);
  B.syncBoard({ now: NOW });
  const w = byRef('P2-01'), b = byRef('P2-02');
  const list = wk('list', '--lane', 'waits').out;
  assert.ok(list.includes(`        ${WAITS.source}\n        next: ${nextOf(w)}\n        done-test: node --test test/one.test.mjs\n`), 'the board shows the command and how to confirm it');
  const before = boardText();
  for (const bad of [['test', w.id], ['test', w.id, '--ok', '--cmd', 'node --test test/x.test.mjs'], ['test', '--ok'], ['test', w.id, 'extra', '--ok'], ['test', 'nope', '--ok'], ['test', w.id, '--ok', '--proof', 'x']]) {
    assert.equal(wk(...bad).code, 2, bad.join(' '));
  }
  let r = wk('test', b.id, '--ok');
  assert.equal(r.code, 1);
  assert.match(r.err, /has no done-test to confirm; give it one: wk-board test o\d+ --cmd "<command>"/);
  assert.equal(wk('test', 'o999', '--ok').code, 2, 'no such order');
  assert.equal(boardText(), before, 'nothing changed so far');
  r = wk('test', w.id, '--ok', '--json');
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([JSON.parse(r.out).lane, JSON.parse(r.out).testBy], ['ready', 'board']);
  assert.equal(wk('test', w.id, '--ok').code, 0, 'a second confirm changes nothing and is no error');
  assert.equal(byRef('P2-01').lane, 'ready');
  r = wk('test', w.id, '--cmd', 'node --test test/two.test.mjs');
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, `${w.id} has its done-test; it is in Ready.\n        done-test: node --test test/two.test.mjs\n`);
  // a done order has nothing to confirm
  B.moveOrder(w.id, 'done', { proof: 'the test passed' }, { now: NOW });
  assert.equal(wk('test', w.id, '--ok').code, 1);
});
