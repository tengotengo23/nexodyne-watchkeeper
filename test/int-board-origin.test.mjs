// P2-305 INT (the merge's security pass): a job that takes its own mark out of the environment is still a job.
// The week engine runs a done-test the board holds as its own (testBy 'board') without the owner's press, and the board used
// to tell a job from the owner by the environment alone (WK_CLAUDE_JOB, WK_ENGINE): `env -u WK_CLAUDE_JOB wk-board add --test`
// from inside a job, whose brief may be Gemini's text, got a done-test of the board's own. Now `wk-board add --test` and
// `wk-board test` also ask the processes above the command (notOwnersCommand in bin/wk-engine.mjs): a Claude without a window
// (claude -p), one of Watchkeeper's job runners, a timer, or no window and no Claude tab at all make the done-test wait for
// the owner. The check runs on every board but a test's own, where WK_BOARD_ORIGIN_CHECK=1 switches it on.
// Temp HOME, WK_HOME and WK_STEWARD_DIR; the process chains are faked (WK_ENGINE_PS_OVERLAY); no model is called.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { notOwnersCommand, argsFor, originCheckOn } from '../bin/wk-engine.mjs';

const BIN = fileURLToPath(new URL('../bin/wk-board.mjs', import.meta.url));
const unix = process.platform === 'win32' ? 'the process list is not read on Windows' : false;
const TERMINAL = '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal';
const IDE = '/Applications/Antigravity IDE.app/Contents/Frameworks/Antigravity IDE Helper (Plugin).app/Contents/MacOS/Antigravity IDE Helper (Plugin)';
const LAUNCHD = [1, 0, '/sbin/launchd'];
const HEADLESS = /^a Claude without a window \(one that runs with -p\) started this command, not a Claude tab$/;
const NO_WINDOW = /^no window of the owner's and no Claude tab stands above this command \(a background service started it, or what started it has ended\)$/;
const UNREAD = /^the processes above this command cannot be read, so nothing shows that the owner or a Claude tab gave it$/;

// ---------------------------------------------------------------- the rule itself, on hand-made process lists
// rows: [pid, ppid, comm, args]; the command itself is pid 100
const table = rows => new Map(rows.map(([pid, ppid, comm, args]) => [pid, { pid, ppid, start: 'Mon Dec 7 10:00:00 2026', comm, ...(args === undefined ? {} : { args }) }]));
const why = (rows, more = {}) => { const t = table(rows); return notOwnersCommand({ selfPid: 100, table: t, platform: 'darwin', argsOf: argsFor(t, 100), ...more }); };
const SELF = [100, 95, '/opt/homebrew/bin/node', 'node /w/bin/wk-board.mjs add --test x'];

test('the owner and a Claude tab: a terminal, a tab in a terminal, in the IDE, in the desktop app, tmux, ssh', () => {
  assert.equal(why([SELF, [95, 80, '-zsh'], [80, 70, '/usr/bin/login'], [70, 1, TERMINAL], LAUNCHD]), null);
  assert.equal(why([SELF, [95, 90, '/bin/zsh'], [90, 80, 'claude', 'claude --model opus'], [80, 70, '-zsh'], [70, 1, TERMINAL], LAUNCHD]), null);
  // the shape of a Claude Code tab inside the IDE: no -p, an app above it
  assert.equal(why([SELF, [95, 90, '/bin/zsh'], [90, 85, '/Users/o/.local/bin/claude', 'claude --output-format stream-json --input-format stream-json'], [85, 84, IDE],
    [84, 1, '/Applications/Antigravity IDE.app/Contents/MacOS/Electron'], LAUNCHD]), null);
  assert.equal(why([SELF, [95, 90, '/bin/zsh'], [90, 1, '/Applications/Claude.app/Contents/MacOS/Claude'], LAUNCHD]), null);
  assert.equal(why([SELF, [95, 90, '-zsh'], [90, 1, '/opt/homebrew/bin/tmux'], LAUNCHD]), null);
  assert.equal(why([SELF, [95, 90, '-zsh'], [90, 80, '/usr/sbin/sshd'], [80, 1, '/usr/sbin/sshd'], LAUNCHD]), null);
  // a Claude tab is a tab whatever started it: the command-line program, or Claude Code from npm under node
  assert.equal(why([SELF, [95, 90, '/bin/zsh'], [90, 1, 'claude', 'claude'], LAUNCHD]), null);
  assert.equal(why([SELF, [95, 90, '/bin/zsh'], [90, 1, 'node', 'node /opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js --model opus'], LAUNCHD]), null);
  // a test file that has a runner's name in its own is not that runner, and -p inside a longer word is not the flag
  assert.equal(why([SELF, [95, 90, 'node', 'node --test test/r2-wk-claude.test.mjs /w/bin/my-wk-claude.mjs.txt'], [90, 80, '-zsh'], [80, 1, TERMINAL], LAUNCHD]), null);
  assert.equal(why([SELF, [95, 90, '/bin/zsh'], [90, 80, 'claude', 'claude --permission-mode plan --append-system-prompt x-p'], [80, 1, TERMINAL], LAUNCHD]), null);
  // a system with no service manager at the top (a container): nothing says it is not the owner
  assert.equal(why([SELF, [95, 1, '/bin/bash'], [1, 0, '/bin/bash']]), null);
});

test('a Claude without a window above the command is a job, with or without its mark; so is one of the job runners', () => {
  const runner = [85, 1, '/opt/homebrew/bin/node', '/opt/homebrew/bin/node /Users/o/Projects/watchkeeper/bin/wk-claude.mjs _run 20261207-090000-tidy-1'];
  // env -u WK_CLAUDE_JOB node bin/wk-board.mjs add --test ... from the job's shell
  assert.match(why([SELF, [95, 92, '/usr/bin/env', 'env -u WK_CLAUDE_JOB node bin/wk-board.mjs'], [92, 90, '/bin/zsh'], [90, 85, '/Users/o/.local/bin/claude', 'claude -p --model opus --effort high'], runner, LAUNCHD]), HEADLESS);
  // started from the owner's own terminal by hand: still not a tab
  assert.match(why([SELF, [95, 90, '/bin/zsh'], [90, 80, 'claude', 'claude --model opus --print'], [80, 70, '-zsh'], [70, 1, TERMINAL], LAUNCHD]), HEADLESS);
  assert.match(why([SELF, [95, 90, '/bin/zsh'], [90, 80, 'node', 'node /x/node_modules/@anthropic-ai/claude-code/cli.js -p'], [80, 70, '-zsh'], [70, 1, TERMINAL], LAUNCHD]), HEADLESS);
  // a job's done-test (its runner starts it, no Claude above) and the engine's own children
  for (const name of ['wk-claude', 'wk-job', 'wk-engine', 'wk-dag-lane', 'wk-ask-claude']) {
    const got = why([SELF, [95, 90, '/bin/sh', 'sh -c x'], [90, 80, 'node', `node /Users/o/My Projects/watchkeeper/bin/${name}.mjs run`], [80, 70, '-zsh'], [70, 1, TERMINAL], LAUNCHD]);
    assert.equal(got, `one of Watchkeeper's job runners (${name}) started this command`);
  }
  // the answer never carries a command line
  const got = why([SELF, [95, 90, '/bin/zsh'], [90, 1, 'claude', 'claude -p --append-system-prompt zz-made-up-secret'], LAUNCHD]);
  assert.match(got, HEADLESS); assert.equal(got.includes('zz-made-up'), false);
});

test('no window and no tab above the command: left in the background, a service, a timer', () => {
  assert.match(why([[100, 1, 'node', 'node /w/bin/wk-board.mjs'], LAUNCHD]), NO_WINDOW);                       // (cmd &) once its shell has ended
  for (const top of [['/bin/sh', 'sh -c x'], ['/usr/bin/env', 'env -i x'], ['/usr/bin/nohup', 'nohup x'], ['/usr/bin/python3', 'python3 x.py'], ['/usr/bin/osascript', 'osascript x'], ['node', 'node x.mjs']]) {
    assert.match(why([SELF, [95, 1, ...top], LAUNCHD]), NO_WINDOW, top[0]);
  }
  assert.match(why([SELF, [95, 90, '/bin/zsh'], [90, 1, '/bin/bash', 'bash job.sh'], [1, 0, '/usr/lib/systemd/systemd']]), NO_WINDOW);
  // the system's python runs inside an app bundle that only wraps it: not a window
  assert.match(why([SELF, [95, 1, '/Library/Frameworks/Python.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python', 'Python x.py'], LAUNCHD]), NO_WINDOW);
  assert.equal(why([SELF, [95, 90, '/bin/sh', 'sh -c x'], [90, 80, '/usr/sbin/cron'], [80, 1, '/usr/sbin/cron'], LAUNCHD]), 'a timer (cron) started this command');
});

test('what cannot be read is not taken for the owner; Windows is left out', () => {
  assert.match(notOwnersCommand({ selfPid: 100, table: null, platform: 'darwin' }), UNREAD);
  assert.match(why([SELF, [95, 90, '/bin/zsh']]), UNREAD);                                  // the row above is missing
  assert.match(why([[1, 0, '/sbin/launchd']], { selfPid: 1 }), UNREAD);
  // a Claude or node above it whose command line cannot be read (pid 99999991 does not run)
  assert.match(why([SELF, [95, 99999991, '/bin/zsh'], [99999991, 70, 'claude'], [70, 1, TERMINAL], LAUNCHD]), UNREAD);
  assert.equal(notOwnersCommand({ selfPid: 100, table: null, platform: 'win32' }), null);   // the engine does not run there
});

test('the check is on for every board but a test\'s own, and no setting switches it off on the owner\'s', () => {
  assert.equal(originCheckOn({ temp: false, env: {} }), true);
  assert.equal(originCheckOn({ temp: false, env: { WK_BOARD_ORIGIN_CHECK: '0' } }), true);
  assert.equal(originCheckOn({ temp: false, env: { WK_BOARD_ORIGIN_CHECK: '' } }), true);
  assert.equal(originCheckOn({ temp: true, env: {} }), false);
  assert.equal(originCheckOn({ temp: true, env: { WK_BOARD_ORIGIN_CHECK: '1' } }), true);
  const src = fs.readFileSync(BIN, 'utf8');
  assert.match(src, /if \(B\.inJob\(\) \|\| !originCheckOn\(\)\) return null;/);
  assert.equal(/WK_BOARD_ORIGIN_CHECK/.test(src), false, 'the board reads the switch only through originCheckOn');
});

// ---------------------------------------------------------------- the board's commands, with a faked chain above them
let T, WK, A, OV;
const F1 = 99999981, F2 = 99999982, F3 = 99999983;
before(() => {
  T = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'int-origin-')));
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
    { pid: F2, ppid: 1, fake: true, comm: '/opt/homebrew/bin/node', args: 'node /w/bin/wk-claude.mjs _run 20261207-090000-tidy-1' }],
  doneTest: [{ pid: process.pid, ppid: F2, comm: '/bin/sh' }, { pid: F2, ppid: F3, fake: true, comm: '/opt/homebrew/bin/node', args: 'node /w/bin/wk-claude.mjs _run 20261207-090000-tidy-1' }, { pid: F3, ppid: 1, fake: true, comm: TERMINAL }],
  background: [{ pid: process.pid, ppid: 1, comm: '/bin/sh' }],
};
function board(chain, argv, extra = {}) {
  fs.writeFileSync(OV, JSON.stringify([...CHAINS[chain], { pid: 1, ppid: 0, comm: '/sbin/launchd' }]));
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(WK_|CLAUDE_)/.test(k)) env[k] = v;   // no mark in the environment: the chain alone speaks
  Object.assign(env, { HOME: path.join(T, 'home'), WK_HOME: WK, WK_STEWARD_DIR: path.join(T, 'steward'), WK_BOARD_ORIGIN_CHECK: '1', WK_ENGINE_PS_OVERLAY: OV, ...extra });
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
  const r = spawnSync(process.execPath, [BIN, ...argv], { env, encoding: 'utf8', timeout: 60000 });
  let json = null; try { json = JSON.parse(r.stdout); } catch { /* plain words */ }
  return { code: r.status, out: r.stdout, err: r.stderr, json };
}
const add = (chain, title, more = [], extra = {}) => board(chain, ['add', '--project', 'pa', '--title', title, '--test', 'node --test test/one.test.mjs', ...more], extra);
const show = id => board('tab', ['list', '--all', '--json']).json.find(o => o.id === id);

test('wk-board add --test: from a tab the done-test is the board\'s own; from a job without its mark it waits for the owner', { skip: unix }, () => {
  const tab = add('tab', 'From a tab', ['--json']);
  assert.equal(tab.code, 0, tab.err);
  assert.deepEqual([tab.json.testBy, tab.json.lane, 'testWaits' in tab.json], ['board', 'ready', false]);

  const job = add('job', 'From a job that hid its mark', ['--json']);
  assert.equal(job.code, 0, job.err);
  assert.deepEqual([job.json.testBy, job.json.lane], ['job', 'waits']);
  assert.match(job.json.testWaits, HEADLESS);
  assert.equal(job.json.doneTest.cmd, 'node --test test/one.test.mjs', 'the command is kept for the owner to read');

  const words = add('job', 'From a job, in plain words');
  assert.equal(words.code, 0, words.err);
  assert.match(words.out, /^Added: o\d+ in Waits for you · From a job, in plain words$/m);
  assert.match(words.out, /^ {8}the done-test waits for you: a Claude without a window \(one that runs with -p\) started this command, not a Claude tab$/m);

  const dt = add('doneTest', "From a job's done-test", ['--json']);
  assert.deepEqual([dt.json.testBy, dt.json.testWaits], ['job', "one of Watchkeeper's job runners (wk-claude) started this command"]);
  const bg = add('background', 'Left in the background', ['--json']);
  assert.equal(bg.json.testBy, 'job'); assert.match(bg.json.testWaits, NO_WINDOW);

  // unchanged: Gemini's own lane, an order without a done-test, and an order that is on the board already
  const gem = add('job', 'From Gemini', ['--from', 'gemini', '--json']);
  assert.deepEqual([gem.json.testBy, 'testWaits' in gem.json], ['gemini', false]);
  const bare = board('job', ['add', '--project', 'pa', '--title', 'No done-test', '--json']);
  assert.deepEqual([bare.code, bare.json.testBy ?? null, 'testWaits' in bare.json], [0, null, false]);
  const again = add('job', 'From a tab', ['--json']);
  assert.deepEqual([again.json.existed, again.json.testBy, 'testWaits' in again.json], [true, 'board', false]);
});

test('wk-board test: a job without its mark can neither give nor confirm a done-test; the owner still can', { skip: unix }, () => {
  const o = add('job', 'Tidy the reports page', ['--json']).json;
  assert.equal(o.testBy, 'job');
  for (const [chain, reason] of [['job', /a Claude without a window \(one that runs with -p\) started this command/], ['doneTest', /one of Watchkeeper's job runners \(wk-claude\)/], ['background', /no window of the owner's and no Claude tab/]]) {
    for (const argv of [['test', o.id, '--ok'], ['test', o.id, '--cmd', 'node scripts/other.mjs']]) {
      const r = board(chain, argv);
      assert.equal(r.code, 1, `${chain} ${argv.join(' ')}`);
      assert.match(r.err + r.out, /a done-test is given or confirmed by the owner or a Claude tab: /);
      assert.match(r.err + r.out, reason);
      assert.match(r.err + r.out, /; the order waits for the owner/);
    }
  }
  const still = show(o.id);
  assert.deepEqual([still.testBy, still.lane, still.doneTest.cmd], ['job', 'waits', 'node --test test/one.test.mjs']);
  const ok = board('tab', ['test', o.id, '--ok', '--json']);
  assert.equal(ok.code, 0, ok.err);
  assert.deepEqual([ok.json.testBy, ok.json.lane], ['board', 'ready']);
});

test('the mark in the environment still speaks first, and a test\'s own board is left as it was without the switch', { skip: unix }, () => {
  const marked = add('tab', 'Marked job under a tab chain', ['--json'], { WK_CLAUDE_JOB: '20261207-090000-tidy-1' });
  assert.deepEqual([marked.json.testBy, 'testWaits' in marked.json], ['job', false]);
  const engine = board('tab', ['test', marked.json.id, '--ok'], { WK_ENGINE: '1' });
  assert.equal(engine.code, 1);
  assert.match(engine.err + engine.out, /never from inside a Claude job or the week engine/);
  // without WK_BOARD_ORIGIN_CHECK a temporary board does not ask the processes (every older test runs so)
  const off = add('job', 'A temporary board without the switch', ['--json'], { WK_BOARD_ORIGIN_CHECK: undefined });
  assert.deepEqual([off.json.testBy, 'testWaits' in off.json], ['board', false]);
});
