// P2-305 INT (the review of the integration, must-fix 1): a Claude job cannot close an order by itself.
// `wk-board add --test` and `wk-board test` refused inside a job, but `wk-board try <id> --code 0` and
// `wk-board move <id> done --proof "..."` asked nothing about who ran them. A job, whose brief may be Gemini's text or text
// from a file or a page, could record its own pass (the board then showed "The done-test passed (exit 0): <the order's
// command>" although nothing ran) or close one of the owner's cards in "Waits for you". Now the command refuses both, as
// `wk-board test` does: first by the mark in the environment (WK_CLAUDE_JOB, WK_ENGINE), then by the processes above the
// command (notOwnersCommand in bin/wk-engine.mjs), for a job that took its mark out of the environment.
// The check is in the command alone: the week engine moves its orders through the library, under its own mark.
// Temp HOME, WK_HOME and WK_STEWARD_DIR; the process chains are faked (WK_ENGINE_PS_OVERLAY); no model is called.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/wk-board.mjs', import.meta.url));
const LIB = new URL('../bin/board-lib.mjs', import.meta.url).href;
const unix = process.platform === 'win32' ? 'the process list is not read on Windows' : false;
const TERMINAL = '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal';
const JOB = '20261207-090000-tidy-1';
const CMD = 'node --test test/one.test.mjs';
const MOVED_BY = /^wk-board: an order is moved by the owner or a Claude tab[,:] /;
const TRY_BY = /^wk-board: a run of the done-test is recorded by the owner or a Claude tab[,:] /;
const MARKED = /^wk-board: [^\n]+ by the owner or a Claude tab, never from inside a Claude job or the week engine; the order stays where it is\n$/;

let T, WK, A, OV;
const F1 = 99999981, F2 = 99999982, F3 = 99999983;
before(() => {
  T = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'int-move-try-')));
  for (const d of ['home', 'wk', 'steward']) fs.mkdirSync(path.join(T, d));
  WK = path.join(T, 'wk'); A = path.join(T, 'pa'); OV = path.join(T, 'overlay.json');
  fs.mkdirSync(path.join(A, 'worklog'), { recursive: true });
  fs.writeFileSync(path.join(WK, 'projects.json'), JSON.stringify({ projects: [{ key: 'pa', name: 'PA', path: A, kind: 'repo' }] }));
});
after(() => { fs.rmSync(T, { recursive: true, force: true }); });
// the rows above the command: this test process is the command's parent, and what stands above it is made up
const CHAINS = {
  tab: [{ pid: process.pid, ppid: F1, comm: '/bin/zsh' }, { pid: F1, ppid: F2, fake: true, comm: 'claude', args: 'claude --model opus' }, { pid: F2, ppid: 1, fake: true, comm: TERMINAL }],
  job: [{ pid: process.pid, ppid: F1, comm: '/bin/zsh' }, { pid: F1, ppid: F2, fake: true, comm: '/Users/o/.local/bin/claude', args: 'claude -p --model opus' },
    { pid: F2, ppid: 1, fake: true, comm: '/opt/homebrew/bin/node', args: `node /w/bin/wk-claude.mjs _run ${JOB}` }],
  doneTest: [{ pid: process.pid, ppid: F2, comm: '/bin/sh' }, { pid: F2, ppid: F3, fake: true, comm: '/opt/homebrew/bin/node', args: `node /w/bin/wk-claude.mjs _run ${JOB}` }, { pid: F3, ppid: 1, fake: true, comm: TERMINAL }],
  background: [{ pid: process.pid, ppid: 1, comm: '/bin/sh' }],
};
// no mark of this session reaches the command: the test gives the mark (extra) or the chain alone speaks
function envFor(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(WK_|CLAUDE_)/.test(k)) env[k] = v;
  Object.assign(env, { HOME: path.join(T, 'home'), WK_HOME: WK, WK_STEWARD_DIR: path.join(T, 'steward'), WK_BOARD_ORIGIN_CHECK: '1', WK_ENGINE_PS_OVERLAY: OV, ...extra });
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
  return env;
}
function board(chain, argv, extra = {}) {
  fs.writeFileSync(OV, JSON.stringify([...CHAINS[chain], { pid: 1, ppid: 0, comm: '/sbin/launchd' }]));
  const r = spawnSync(process.execPath, [BIN, ...argv], { env: envFor(extra), encoding: 'utf8', timeout: 60000 });
  let json = null; try { json = JSON.parse(r.stdout); } catch { /* plain words */ }
  return { code: r.status, out: r.stdout, err: r.stderr, json };
}
// what the owner or a tab puts on the board: an order with its done-test (Ready) and a legal card (Waits for you)
function added(title, more = []) {
  const r = board('tab', ['add', '--project', 'pa', '--title', title, ...more, '--json']);
  assert.equal(r.code, 0, r.err);
  return r.json;
}
const ready = title => { const o = added(title, ['--test', CMD]); assert.deepEqual([o.lane, o.testBy], ['ready', 'board']); return o; };
const legal = title => { const o = added(title, ['--kind', 'legal']); assert.equal(o.lane, 'waits'); return o; };
const boardText = () => ['orders.jsonl', 'events.jsonl'].map(f => fs.readFileSync(path.join(WK, 'board', f), 'utf8')).join('\n----\n');
const tries = id => [['try', id, '--code', '0'], ['try', id, '--code', '1', '--cause', 'made up'], ['try', id, '--code', '0', '--job', JOB], ['try', id, '--code', '0', '--json']];
const moves = (id, card) => [['move', card, 'done', '--proof', 'looked fine'], ['move', id, 'done', '--proof', 'looked fine'], ['move', id, 'working'], ['move', id, 'working', '--job', JOB],
  ['move', id, 'review'], ['move', id, 'blocked', '--cause', 'made up'], ['move', id, 'done', '--proof', 'looked fine', '--json']];

test('inside a Claude job or the week engine, wk-board try and move are refused: no pass is recorded and no card is closed', () => {
  const o = ready('Make the one test pass'), card = legal('Privacy page wording');
  const before = boardText();
  // the mark speaks first, whatever stands above the command (here a Claude tab) and with or without the switch of the process check
  for (const mark of [{ WK_CLAUDE_JOB: JOB }, { WK_ENGINE: '1' }, { WK_CLAUDE_JOB: JOB, WK_BOARD_ORIGIN_CHECK: undefined }]) {
    for (const argv of [...tries(o.id), ...moves(o.id, card.id)]) {
      const r = board('tab', argv, mark);
      assert.equal(r.code, 1, `${JSON.stringify(mark)} ${argv.join(' ')}: ${r.out}${r.err}`);
      assert.match(r.err, argv[0] === 'try' ? TRY_BY : MOVED_BY, argv.join(' '));
      assert.match(r.err, MARKED, argv.join(' '));
      assert.equal(r.out, '', 'nothing is reported as moved or counted');
    }
  }
  assert.equal(boardText(), before, 'the board is as it was: no lane, no try, no proof, no event');
});

test('a job that took its mark out of the environment is refused as well: the processes above the command are asked', { skip: unix }, () => {
  const o = ready('Make the two test pass'), card = legal('Terms page wording');
  const before = boardText();
  const CHAIN = [['job', ': a Claude without a window (one that runs with -p) started this command, not a Claude tab; '],
    ['doneTest', ": one of Watchkeeper's job runners (wk-claude) started this command; "],
    ['background', ": no window of the owner's and no Claude tab stands above this command (a background service started it, or what started it has ended); "]];
  for (const [chain, reason] of CHAIN) {
    for (const argv of [...tries(o.id), ...moves(o.id, card.id)]) {
      const r = board(chain, argv);
      assert.equal(r.code, 1, `${chain} ${argv.join(' ')}: ${r.out}${r.err}`);
      assert.match(r.err, argv[0] === 'try' ? TRY_BY : MOVED_BY, `${chain} ${argv.join(' ')}`);
      assert.equal(r.err.includes(reason), true, `${chain} ${argv.join(' ')}: ${r.err}`);
      assert.match(r.err, /; the order stays where it is\n$/);
      assert.equal(r.out, '');
    }
  }
  assert.equal(boardText(), before, 'the board is as it was');
});

test('the owner and a Claude tab still move orders and record the runs of a done-test', { skip: unix }, () => {
  const o = ready('Make the three test pass'), card = legal('Refund wording');
  let r = board('tab', ['move', o.id, 'working', '--json']);
  assert.deepEqual([r.code, r.json && r.json.lane], [0, 'working'], r.err);
  r = board('tab', ['try', o.id, '--code', '1', '--cause', 'two cases fail', '--json']);
  assert.deepEqual([r.code, r.json && r.json.lane, r.json && r.json.tries], [0, 'ready', 1], r.err);
  r = board('tab', ['try', o.id, '--code', '0']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, `${o.id} is in Done (tries 1 of 3).\n        proof: The done-test passed (exit 0): ${CMD}\n`);
  r = board('tab', ['move', card.id, 'done', '--proof', 'the owner read it', '--json']);
  assert.deepEqual([r.code, r.json && r.json.lane, r.json && r.json.proof], [0, 'done', 'the owner read it'], r.err);
  // a test's own board without the switch asks no process (every older test runs so): there only the mark is read
  const p = ready('Make the four test pass');
  r = board('job', ['move', p.id, 'working', '--json'], { WK_BOARD_ORIGIN_CHECK: undefined });
  assert.deepEqual([r.code, r.json && r.json.lane], [0, 'working'], r.err);
  r = board('job', ['try', p.id, '--code', '0', '--json'], { WK_BOARD_ORIGIN_CHECK: undefined });
  assert.deepEqual([r.code, r.json && r.json.lane], [0, 'done'], r.err);
});

test('the week engine still moves its orders through the library, under its own mark: the check is in the command alone', () => {
  const o = ready('Make the five test pass');
  const script = `import * as B from ${JSON.stringify(LIB)};
const a = B.moveOrder(${JSON.stringify(o.id)}, 'working', { job: ${JSON.stringify(JOB)}, by: 'engine' });
const b = B.recordTry(${JSON.stringify(o.id)}, { code: 1, cause: 'the job failed', job: ${JSON.stringify(JOB)} });
console.log(JSON.stringify({ inJob: B.inJob(), moved: a.lane, job: a.job, then: b.lane, tries: b.tries }));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: envFor({ WK_ENGINE: '1', WK_BOARD_ORIGIN_CHECK: undefined, WK_ENGINE_PS_OVERLAY: undefined }), encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { inJob: true, moved: 'working', job: JOB, then: 'ready', tries: 1 });
});
