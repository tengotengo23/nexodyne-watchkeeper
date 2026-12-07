// P2-305 R3, the week engine's start (CP A7 and A9 as code): `wk engine start` works only from the owner's own press. It needs the
// process id of the Claude tab or W panel window that started it; that process must be alive and be an ancestor of the start
// command. It refuses under launchd (or another service manager) and under cron, inside a Claude job, and wherever the list of
// processes cannot be read. Once started it runs detached as plain Node, looks every tick and rewrites state.json each time.
//
// The parent chain and the environment are faked: startProblem() takes a process list, and the command reads WK_ENGINE_PS_OVERLAY,
// a JSON file of process rows that works only under a temporary Watchkeeper home. Temp HOME and WK_HOME; no launchd or cron job
// is made, no model is called, and the real ~/.wk is only looked at to prove it was left alone.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'wk-engine.mjs');
const REAL_WK = path.join(os.userInfo().homedir, '.wk');   // the account's own home, whatever HOME says
const stamp = f => { try { const s = fs.statSync(f); return `${s.size}:${s.mtimeMs}`; } catch { return null; } };
const realBefore = { kill: fs.existsSync(path.join(REAL_WK, 'KILL')), engine: fs.existsSync(path.join(REAL_WK, 'engine')), live: stamp(path.join(REAL_WK, 'engine', 'live.json')) };

const TOP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wk-r3-start-')));
const HOME = path.join(TOP, 'home'), WK = path.join(HOME, '.wk'), OV = path.join(TOP, 'ps-overlay.json');
fs.mkdirSync(WK, { recursive: true });
for (const k of ['CLAUDE_PLUGIN_ROOT', 'WK_NOW', 'WK_CLAUDE_HOME', 'WK_STEWARD_DIR', 'WK_STEWARD_CONFIG', 'WK_ORCHESTRATION', 'WK_CLAUDE_JOB', 'WK_ENGINE', 'XPC_SERVICE_NAME',
  'WK_ENGINE_PS_OVERLAY', 'WK_ENGINE_TICK_MS', 'WK_ENGINE_TERMS', 'WK_CLAUDE_MODEL', 'WK_CLAUDE_EFFORT', 'WK_TASK_STALE_MS']) delete process.env[k];
// the terms register is a stand-in that is never written: the repo's own docs/TERMS-REGISTER.md (R13) never decides a test
Object.assign(process.env, { HOME, USERPROFILE: HOME, WK_HOME: WK, WK_LEDGER: path.join(WK, 'ledger.jsonl'), WK_POLICY_SHA256: '', WK_ENGINE_TERMS: path.join(TOP, 'TERMS-REGISTER.md') });

const E = await import(pathToFileURL(BIN).href);
const POSIX = process.platform !== 'win32';
// the command-line tests fake the parent chain through the overlay, which needs the test-only settings (off on Windows, where
// the engine does not run, and wherever the temporary folder lies inside the home folder)
const CLI = !POSIX ? 'the engine does not run on Windows yet: it cannot check which window started it' : !E.testSettingsOn() ? 'the temporary folder lies inside the home folder here, so the test-only settings are off' : false;

const procs = [], enginePids = new Set();
const windowProc = () => { const p = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); procs.push(p); return p; };
const state = () => { try { return JSON.parse(fs.readFileSync(E.stateFile(), 'utf8')); } catch { return null; } };
const sleep = t => new Promise(r => setTimeout(r, t));
const until = async (fn, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end;) { const v = fn(); if (v) return v; await sleep(25); } return fn(); };
const gone = pid => { try { process.kill(pid, 0); return false; } catch { return true; } };
const run = (args, more = {}) => {
  const env = { ...process.env, WK_ENGINE_PS_OVERLAY: OV, ...more }; for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env, timeout: 60000 });
};
after(() => {
  const s = state(); if (s && Number.isInteger(s.pid)) enginePids.add(s.pid);
  for (const pid of enginePids) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  for (const p of procs) { try { p.kill('SIGKILL'); } catch {} }
  try { fs.rmSync(TOP, { recursive: true, force: true }); } catch {}
});

// ---------------------------------------------------------------- the process list
const PS = [
  '    1     0 Ss   Sun Dec  6 01:55:20 2026     /sbin/launchd',
  ' 1244     1 S    Sun Dec  6 21:20:01 2026     /Applications/Antigravity IDE.app/Contents/MacOS/Electron',
  ' 1300  1244 S    Sun Dec  6 21:20:05 2026     /Applications/Antigravity IDE.app/Contents/Frameworks/Antigravity IDE Helper (Plugin).app/Contents/MacOS/Antigravity IDE Helper (Plugin)',
  '38059  1300 S+   Sun Dec  6 21:27:37 2026     /Users/you/.antigravity/extensions/anthropic.claude-code-2.1.337-darwin-arm64/resources/native-binary/claude',
  '38100 38059 Ss   Mon Dec  7 08:00:00 2026     /bin/zsh',
  '38200 38100 R+   Mon Dec  7 08:00:01 2026     node',
  '39000 38059 Z    Mon Dec  7 08:00:02 2026     (node)',
  '  812     1 Ss   Mon Dec  7 08:00:00 2026 systemd',
  'a line that is no process row',
  '',
].join('\n');

test('parsePs reads ps rows: names with spaces stay whole, the start time is kept, and a zombie counts as gone', () => {
  const t = E.parsePs(PS);
  assert.deepEqual([...t.keys()], [1, 1244, 1300, 38059, 38100, 38200, 812]);
  assert.deepEqual(t.get(38059), { pid: 38059, ppid: 1300, start: 'Sun Dec 6 21:27:37 2026', comm: '/Users/you/.antigravity/extensions/anthropic.claude-code-2.1.337-darwin-arm64/resources/native-binary/claude' });
  assert.match(t.get(1300).comm, /Antigravity IDE Helper \(Plugin\)$/);
  assert.equal(t.get(812).comm, 'systemd', 'a Linux row: only the name');
  assert.equal(t.has(39000), false, 'an ended process that nobody collected yet is not a live owner');
  assert.equal(E.parsePs('').size, 0);
});

test('chainOf walks up to process 1; a missing parent makes the chain incomplete, and a loop ends', () => {
  const t = E.parsePs(PS);
  const c = E.chainOf(t, 38200); assert.equal(c.complete, true); assert.deepEqual(c.rows.map(r => r.pid), [38200, 38100, 38059, 1300, 1244, 1]);
  t.delete(1300); const cut = E.chainOf(t, 38200); assert.equal(cut.complete, false); assert.deepEqual(cut.rows.map(r => r.pid), [38200, 38100, 38059]);
  const loop = new Map([[5, { pid: 5, ppid: 6, comm: 'a' }], [6, { pid: 6, ppid: 5, comm: 'b' }]]);
  assert.deepEqual(E.chainOf(loop, 5).rows.map(r => r.pid), [5, 6]);
});

// ---------------------------------------------------------------- startProblem: who may start the engine
const table = (...rows) => new Map(rows.map(([pid, ppid, comm, args]) => [pid, { pid, ppid, start: 'Mon Dec 7 08:00:00 2026', comm, ...(args ? { args } : {}) }]));
const IDE = '/Applications/Antigravity IDE.app/Contents', HOST = `${IDE}/Frameworks/Antigravity IDE Helper (Plugin).app/Contents/MacOS/Antigravity IDE Helper (Plugin)`;
const TAB = '/Users/you/.antigravity/extensions/anthropic.claude-code-2.1.337-darwin-arm64/resources/native-binary/claude';
// a Claude tab in the IDE: this command (500) under wk.mjs (450), under the tab's shell (400), under the tab (300), under the
// IDE's extension host (200), under the IDE (100), under launchd
const tab = () => table([1, 0, '/sbin/launchd'], [100, 1, `${IDE}/MacOS/Electron`], [200, 100, HOST], [300, 200, TAB], [400, 300, '/bin/zsh'], [450, 400, 'node', 'node /x/bin/wk.mjs engine start'], [500, 450, 'node']);
const ask = (o = {}) => { const t = o.table; return E.startProblem({ selfPid: 500, env: {}, platform: 'darwin', argsOf: pid => (t && t.get(pid) && t.get(pid).args) || '', ...o }); };
const codeOf = o => (ask(o) || { code: null }).code;

test('a press in a Claude tab starts it: the tab is alive and is an ancestor of the start command', () => {
  assert.equal(ask({ table: tab(), ownerPid: 300 }), null);
});

test('a press in the W panel starts it: the panel\'s window (the IDE\'s extension host, or the IDE) is the owner', () => {
  const t = table([1, 0, '/sbin/launchd'], [100, 1, `${IDE}/MacOS/Electron`], [200, 100, HOST], [500, 200, 'node']);
  assert.equal(ask({ table: t, ownerPid: 200 }), null);
  assert.equal(ask({ table: t, ownerPid: 100 }), null);
});

test('a Claude tab in a terminal, in tmux, over ssh, on a Linux desktop and in a container starts it too', () => {
  const term = table([1, 0, '/sbin/launchd'], [50, 1, '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal'], [60, 50, 'login'], [70, 60, '-zsh'], [300, 70, 'claude'], [400, 300, '/bin/zsh'], [500, 400, 'node']);
  assert.equal(ask({ table: term, ownerPid: 300, env: { XPC_SERVICE_NAME: '0' } }), null);
  const tmux = table([1, 0, '/sbin/launchd'], [50, 1, 'tmux'], [70, 50, '-zsh'], [300, 70, 'claude'], [400, 300, '/bin/zsh'], [500, 400, 'node']);
  assert.equal(ask({ table: tmux, ownerPid: 300 }), null);
  const ssh = table([1, 0, 'systemd'], [40, 1, 'sshd'], [50, 40, 'sshd'], [70, 50, 'bash'], [300, 70, 'claude'], [400, 300, 'bash'], [500, 400, 'node']);
  assert.equal(ask({ table: ssh, ownerPid: 300, platform: 'linux' }), null);
  const desktop = table([1, 0, 'systemd'], [900, 1, 'systemd'], [950, 900, 'gnome-terminal-'], [70, 950, 'bash'], [300, 70, 'claude'], [400, 300, 'bash'], [500, 400, 'node']);
  assert.equal(ask({ table: desktop, ownerPid: 300, platform: 'linux' }), null);
  const box = table([1, 0, 'bash'], [300, 1, 'claude'], [400, 300, 'bash'], [500, 400, 'node']);
  assert.equal(ask({ table: box, ownerPid: 300, platform: 'linux' }), null, 'no service manager on the chain: nothing to refuse');
});

test('Claude Code installed with npm runs under node: it counts as a tab; any other script does not', () => {
  const t = cmd => table([1, 0, '/sbin/launchd'], [50, 1, 'tmux'], [70, 50, '-zsh'], [300, 70, 'node', cmd], [400, 300, '/bin/zsh'], [500, 400, 'node']);
  assert.equal(ask({ table: t('node /opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js'), ownerPid: 300 }), null);
  assert.equal(ask({ table: t('node /opt/homebrew/bin/claude --resume'), ownerPid: 300 }), null);
  assert.equal(codeOf({ table: t('node /Users/you/nightly.js'), ownerPid: 300 }), 'owner_kind');
  assert.equal(codeOf({ table: t('node /Users/you/claude-helper/run.js'), ownerPid: 300 }), 'owner_kind');
});

test('refused without the process id of the window, and the answer says how to give one', () => {
  for (const ownerPid of [undefined, null, NaN, 0, 1, -7, 2.5, '300']) {
    const r = ask({ table: tab(), ownerPid }); assert.equal(r.code, 'no_owner_pid', String(ownerPid)); assert.match(r.why, /--owner-pid \$PPID/); assert.match(r.why, /your own press/);
  }
});

test('refused when that process is not running, or did not start this command', () => {
  const r = ask({ table: tab(), ownerPid: 31337 }); assert.equal(r.code, 'owner_not_running'); assert.match(r.why, /no process 31337 is running/);
  const t = tab(); t.set(777, { pid: 777, ppid: 200, start: 'x', comm: TAB });
  const o = ask({ table: t, ownerPid: 777 }); assert.equal(o.code, 'owner_not_parent', 'another tab, alive, but not above this command'); assert.match(o.why, /process 777 did not start this command/);
});

test('refused when the owner is a plain shell, a script runner or the service manager itself', () => {
  assert.equal(codeOf({ table: tab(), ownerPid: 400 }), 'owner_kind', 'the tab\'s own shell ($$ in place of $PPID)');
  assert.equal(codeOf({ table: tab(), ownerPid: 450 }), 'owner_kind', 'wk.mjs itself');
  assert.match(ask({ table: tab(), ownerPid: 400 }).why, /plain shell or script runner, not a Claude tab or the W panel/);
  const user = table([1, 0, 'systemd'], [900, 1, 'systemd'], [950, 900, 'gnome-terminal-'], [400, 950, 'bash'], [500, 400, 'node']);
  assert.equal(codeOf({ table: user, ownerPid: 900, platform: 'linux' }), 'owner_kind');
});

test('refused under launchd: started by launchd itself, through a shell, or as a headless Claude run of a launchd job', () => {
  const live = [300, 1, TAB];   // some live process to name: the refusal must not depend on it
  for (const [name, t, owner] of [
    ['launchd runs node', table([1, 0, '/sbin/launchd'], live, [500, 1, 'node']), 300],
    ['launchd runs a shell script', table([1, 0, '/sbin/launchd'], live, [400, 1, '/bin/sh'], [500, 400, 'node']), 400],
    ['launchd runs claude, which runs the command', table([1, 0, '/sbin/launchd'], [300, 1, 'claude'], [400, 300, '/bin/zsh'], [500, 400, 'node']), 300],
    ['launchd runs node, which runs claude', table([1, 0, '/sbin/launchd'], [250, 1, 'node'], [300, 250, 'claude'], [400, 300, '/bin/zsh'], [500, 400, 'node']), 300],
    ['systemd runs a script', table([1, 0, 'systemd'], live, [400, 1, 'bash'], [500, 400, 'node']), 400],
    ['a systemd user timer', table([1, 0, 'systemd'], [900, 1, 'systemd'], [400, 900, 'sh'], [500, 400, 'node']), 400],
  ]) {
    const r = ask({ table: t, ownerPid: owner }); assert.equal(r && r.code, 'launchd', name); assert.match(r.why, /a background service started this/); assert.match(r.why, /your own press/);
  }
});

// R3 review, should-fix 5: the Claude desktop app's own program is .../Claude.app/Contents/MacOS/Claude, which reads as the
// command-line "claude", and launchd starts every app. A program inside an app bundle is a window; a bare claude is not.
test('a press in the Claude desktop app starts it: a program inside an app bundle is a window, a bundle that wraps a script runner is not', () => {
  const APP = '/Applications/Claude.app/Contents', CLI_IN_APP = '/Users/you/Library/Application Support/Claude/claude-code/2.1.337/claude';
  const desk = table([1, 0, '/sbin/launchd'], [100, 1, `${APP}/MacOS/Claude`], [300, 100, CLI_IN_APP], [400, 300, '/bin/zsh'], [500, 400, 'node']);
  assert.equal(ask({ table: desk, ownerPid: 300 }), null, 'the app\'s own Claude Code session is the owner');
  assert.equal(ask({ table: desk, ownerPid: 100 }), null, 'the app\'s window is the owner');
  assert.equal(ask({ table: desk, ownerPid: 300, env: { XPC_SERVICE_NAME: 'application.com.anthropic.claudefordesktop.1152921500311.1152921500312' } }), null, 'with the label launchd gives an app');
  assert.equal(ask({ table: desk, needOwner: false }), null, 'going live from there is allowed too');
  const viaHelper = table([1, 0, '/sbin/launchd'], [100, 1, `${APP}/MacOS/Claude`], [200, 100, `${APP}/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper`], [300, 200, CLI_IN_APP], [400, 300, '/bin/zsh'], [500, 400, 'node']);
  assert.equal(ask({ table: viaHelper, ownerPid: 300 }), null);
  // the same chain without the bundle path is a headless run that launchd started: still refused
  const bare = table([1, 0, '/sbin/launchd'], [100, 1, 'claude'], [300, 100, CLI_IN_APP], [400, 300, '/bin/zsh'], [500, 400, 'node']);
  assert.equal(codeOf({ table: bare, ownerPid: 300 }), 'launchd');
  assert.equal(codeOf({ table: table([1, 0, '/sbin/launchd'], [100, 1, '/Users/you/.local/bin/claude'], [400, 100, '/bin/zsh'], [500, 400, 'node']), ownerPid: 100 }), 'launchd', 'a path alone does not make a window');
  // a launchd job that runs the app's program still carries the job's label, and that is refused before the chain is read
  assert.equal(codeOf({ table: desk, ownerPid: 300, env: { XPC_SERVICE_NAME: 'org.example.nightly' } }), 'launchd');
  // the system's python3 runs as .../Python.app/Contents/MacOS/Python: a script runner in a bundle is no window, under launchd or as the owner
  const PY = '/Library/Frameworks/Python.framework/Versions/3.12/Resources/Python.app/Contents/MacOS/Python';
  const job = table([1, 0, '/sbin/launchd'], [100, 1, PY], [400, 100, '/bin/sh'], [500, 400, 'node']);
  const r = ask({ table: job, ownerPid: 100 }); assert.equal(r.code, 'launchd'); assert.match(r.why, /launchd ran python itself, with no window of yours above it/);
  assert.equal(codeOf({ table: job, needOwner: false }), 'launchd', 'going live from a launchd job\'s python is refused');
  const inTab = table([1, 0, '/sbin/launchd'], [100, 1, `${IDE}/MacOS/Electron`], [200, 100, HOST], [300, 200, TAB], [350, 300, PY], [400, 350, '/bin/sh'], [500, 400, 'node']);
  assert.equal(codeOf({ table: inTab, ownerPid: 350 }), 'owner_kind', 'python in a bundle, named as the owner');
  assert.equal(ask({ table: inTab, ownerPid: 300 }), null, 'the tab above it is still the owner');
  for (const wrap of ['/Applications/Nightly.app/Contents/MacOS/sh', '/Applications/Nightly.app/Contents/MacOS/node', '/Applications/Nightly.app/Contents/MacOS/osascript'])
    assert.equal(codeOf({ table: table([1, 0, '/sbin/launchd'], [100, 1, wrap], [500, 100, 'node']), ownerPid: 100 }), 'launchd', wrap);
});

test('refused under launchd by the job\'s label in the environment; an app\'s own label and a terminal\'s are fine', () => {
  const r = ask({ table: tab(), ownerPid: 300, env: { XPC_SERVICE_NAME: 'org.nexodyne.wk-watch' } });
  assert.equal(r.code, 'launchd'); assert.match(r.why, /launchd job org\.nexodyne\.wk-watch/);
  for (const v of ['0', '', 'application.com.google.antigravity-ide.72057594.72057599', 'application.com.apple.Terminal.1152921500311879850.1152921500311879855'])
    assert.equal(ask({ table: tab(), ownerPid: 300, env: { XPC_SERVICE_NAME: v } }), null, v);
});

test('refused under cron and its kin, wherever they sit in the chain', () => {
  for (const [name, t, owner] of [
    ['cron on a Mac', table([1, 0, '/sbin/launchd'], [30, 1, '/usr/sbin/cron'], [400, 30, '/bin/sh'], [500, 400, 'node']), 400],
    ['cron on Linux', table([1, 0, 'systemd'], [30, 1, 'cron'], [31, 30, 'cron'], [400, 31, 'sh'], [500, 400, 'node']), 400],
    ['crond', table([1, 0, 'systemd'], [30, 1, 'crond'], [400, 30, 'bash'], [500, 400, 'node']), 400],
    ['at', table([1, 0, 'systemd'], [30, 1, 'atd'], [400, 30, 'sh'], [500, 400, 'node']), 400],
    ['cron runs a headless Claude, which runs the command', table([1, 0, '/sbin/launchd'], [30, 1, '/usr/sbin/cron'], [300, 30, 'claude'], [400, 300, '/bin/zsh'], [500, 400, 'node']), 300],
  ]) {
    const r = ask({ table: t, ownerPid: owner }); assert.equal(r && r.code, 'cron', name); assert.match(r.why, /a timer started this/); assert.match(r.why, /your own press/);
  }
});

test('refused inside a Claude job and inside the engine itself; another program\'s WK_ENGINE value is not ours', () => {
  assert.equal(codeOf({ table: tab(), ownerPid: 300, env: { WK_CLAUDE_JOB: '20261207-101500-export-button' } }), 'in_job');
  assert.equal(codeOf({ table: tab(), ownerPid: 300, env: { WK_ENGINE: '1' } }), 'in_job');
  assert.equal(ask({ table: tab(), ownerPid: 300, env: { WK_ENGINE: 'antigravity' } }), null);
});

test('it fails closed: no process list, a chain with a gap, or Windows', () => {
  assert.equal(codeOf({ table: null, ownerPid: 300 }), 'no_process_list');
  const t = tab(); t.delete(450); assert.equal(codeOf({ table: t, ownerPid: 300 }), 'chain_unreadable');
  assert.equal(codeOf({ table: tab(), ownerPid: 300, platform: 'win32' }), 'platform');
  assert.equal(E.processTable('win32'), null);
});

test('going live uses the same rules without a window: allowed from a tab, refused in a job and under launchd or cron', () => {
  assert.equal(ask({ table: tab(), needOwner: false }), null);
  assert.equal(codeOf({ table: tab(), needOwner: false, env: { WK_CLAUDE_JOB: 'x' } }), 'in_job');
  assert.equal(codeOf({ table: table([1, 0, '/sbin/launchd'], [400, 1, '/bin/sh'], [500, 400, 'node']), needOwner: false }), 'launchd');
  assert.equal(codeOf({ table: table([1, 0, '/sbin/launchd'], [30, 1, '/usr/sbin/cron'], [400, 30, '/bin/sh'], [500, 400, 'node']), needOwner: false }), 'cron');
  assert.equal(codeOf({ table: null, needOwner: false }), 'no_process_list');
});

// ---------------------------------------------------------------- the test-only settings
test('the test-only settings work only under a temporary Watchkeeper home', { skip: POSIX ? false : 'no process list on Windows' }, () => {
  const tmp = fs.realpathSync(os.tmpdir()), own = fs.realpathSync(os.userInfo().homedir), tmpInHome = tmp === own || tmp.startsWith(own + path.sep);
  assert.equal(E.testSettingsOn(), !tmpInHome);
  fs.writeFileSync(OV, JSON.stringify([{ pid: 9000001, ppid: 1, comm: '/Applications/Fake IDE.app/Contents/MacOS/Electron', fake: true }, { pid: 9000002, ppid: 1, comm: 'not marked fake' }]));
  process.env.WK_ENGINE_PS_OVERLAY = OV;
  try {
    const t = E.processTable();
    assert.ok(t && t.has(process.pid), 'the real list is read');
    assert.equal(t.has(9000001), !tmpInHome, 'a row marked fake is added');
    assert.equal(t.has(9000002), false, 'a row for a process that does not run is not added without the mark');
    process.env.WK_HOME = own;   // a Watchkeeper home outside the temporary folder (nothing is written there); not ROOT: the
    // public copy's tests run from a checkout inside the temporary folder (P2-306)
    assert.equal(E.testSettingsOn(), false);
    assert.equal(E.processTable().has(9000001), false, 'outside a temporary home the overlay does nothing');
  } finally { process.env.WK_HOME = WK; delete process.env.WK_ENGINE_PS_OVERLAY; }
});

// ---------------------------------------------------------------- the command
// the chain a press in a Claude tab makes: this test process plays the tab's shell, `owner` plays the tab, under a made-up app
const goodChain = owner => [{ pid: 1, ppid: 0, comm: '/sbin/launchd' }, { pid: 9000001, ppid: 1, comm: '/Applications/Fake IDE.app/Contents/MacOS/Electron', fake: true },
  { pid: owner, ppid: 9000001, comm: TAB }, { pid: process.pid, ppid: owner, comm: '/bin/zsh' }];
const overlay = rows => fs.writeFileSync(OV, JSON.stringify(rows));
const refused = (r, re) => {
  assert.equal(r.status, 3, r.stdout + r.stderr); assert.match(r.stdout, /^Not started: /); assert.match(r.stdout, re);
  const s = state(); assert.ok(!s || s.running !== true, 'no engine runs');
};

test('start: refused without --owner-pid, with a process that is not running, and with one that did not start it', { skip: CLI }, () => {
  const w = windowProc(), other = windowProc(); overlay(goodChain(w.pid));
  refused(run(['start']), /needs that window's process id: --owner-pid <pid>/);
  refused(run(['start', '--owner-pid', 'abc']), /--owner-pid <pid>/);
  const dead = spawnSync(process.execPath, ['-e', '0']).pid;
  refused(run(['start', '--owner-pid', String(dead)]), new RegExp(`no process ${dead} is running`));
  refused(run(['start', '--owner-pid', String(other.pid)]), new RegExp(`process ${other.pid} did not start this command`));
  refused(run(['start', '--owner-pid', String(process.pid)]), /plain shell or script runner/);
  assert.equal(fs.existsSync(E.stateFile()), false, 'a refused start writes no state');
});

test('start: refused under a faked launchd chain, a faked cron chain and a launchd job\'s environment', { skip: CLI }, () => {
  const w = windowProc();
  overlay([{ pid: 1, ppid: 0, comm: '/sbin/launchd' }, { pid: process.pid, ppid: 1, comm: '/bin/sh' }]);
  refused(run(['start', '--owner-pid', String(w.pid)]), /a background service started this \(launchd ran sh itself/);
  overlay([{ pid: 1, ppid: 0, comm: '/sbin/launchd' }, { pid: 9000002, ppid: 1, comm: '/usr/sbin/cron', fake: true }, { pid: process.pid, ppid: 9000002, comm: '/bin/sh' }]);
  refused(run(['start', '--owner-pid', String(w.pid)]), /a timer started this \(cron\)/);
  overlay(goodChain(w.pid));
  refused(run(['start', '--owner-pid', String(w.pid)], { XPC_SERVICE_NAME: 'org.nexodyne.wk-watch' }), /launchd job org\.nexodyne\.wk-watch/);
  refused(run(['start', '--owner-pid', String(w.pid)], { WK_CLAUDE_JOB: '20261207-101500-export-button' }), /inside a Claude job/);
  refused(run(['start', '--owner-pid', String(w.pid)], { WK_ENGINE: '1' }), /inside a Claude job or the engine itself/);
  assert.equal(fs.existsSync(E.stateFile()), false);
});

test('start: refused while the Stop switch is on', { skip: CLI }, () => {
  const w = windowProc(); overlay(goodChain(w.pid));
  fs.writeFileSync(path.join(WK, 'KILL'), 'on\n');
  try { refused(run(['start', '--owner-pid', String(w.pid)]), /the Stop switch is on/); } finally { fs.rmSync(path.join(WK, 'KILL'), { force: true }); }
});

test('start: from the owner\'s window it runs detached as plain Node, looks every tick and rewrites state.json each time; stop ends it', { skip: CLI }, async () => {
  const w = windowProc(); overlay(goodChain(w.pid));
  const r = run(['start', '--owner-pid', String(w.pid)], { WK_ENGINE_TICK_MS: '80' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^The week engine is running: one look every 15 minutes, and no model is called in a look\./);
  assert.match(r.stdout, /Mode: practice run\./);
  const s = state(); enginePids.add(s.pid);
  assert.equal(s.running, true); assert.equal(s.ownerPid, w.pid); assert.equal(s.ownerName, 'claude'); assert.equal(s.mode, 'practice'); assert.equal(s.stoppedReason, null);
  for (const k of ['mode', 'running', 'pid', 'ownerPid', 'startedAt', 'lastTickAt', 'decision', 'reason', 'nextStartAfter', 'currentJob', 'stoppedReason', 'stoppedAt']) assert.ok(k in s, `state.json has ${k}`);
  // plain Node, in a process group of its own, and no child of this test: it outlives the start command
  const ps = k => spawnSync('ps', ['-ww', '-o', `${k}=`, '-p', String(s.pid)], { encoding: 'utf8' }).stdout.trim();
  assert.match(ps('args'), /wk-engine\.mjs _loop --owner-pid \d+$/); assert.ok(ps('args').startsWith(process.execPath) || /node/.test(ps('args')));
  assert.equal(Number(ps('pgid')), s.pid, 'detached: it leads its own process group');
  // it looks again and again, and each look rewrites the state
  const a = await until(() => { const x = state(); return x && x.ticks >= 2 ? x : null; });
  const b = await until(() => { const x = state(); return x && x.ticks >= a.ticks + 3 ? x : null; });
  assert.ok(b.ticks >= a.ticks + 3, 'the looks go on'); assert.ok(Date.parse(b.lastTickAt) > Date.parse(a.lastTickAt));
  assert.equal(b.decision, 'hold'); assert.equal(b.code, 'no_reading', 'no usage reading in this world: nothing starts blind');
  assert.equal(Date.parse(b.nextLookAt) - Date.parse(b.lastTickAt), 80, 'the next look is one tick after the last');
  // a second press does not start a second engine
  const again = run(['start', '--owner-pid', String(w.pid)], { WK_ENGINE_TICK_MS: '80' });
  assert.equal(again.status, 0); assert.match(again.stdout, /^The week engine is running already/); assert.equal(state().pid, s.pid);
  const st = run(['status']); assert.equal(st.status, 0); assert.match(st.stdout, /^Week engine: waiting: there is no usable usage reading/); assert.match(st.stdout, /It runs while claude \(process \d+\) stays open\./);
  // stop
  const sp = run(['stop']); assert.equal(sp.status, 0, sp.stdout + sp.stderr); assert.match(sp.stdout, /^The week engine is stopped\./);
  const end = state();
  assert.equal(end.running, false); assert.equal(end.pid, null); assert.equal(end.stoppedCode, 'owner_stop'); assert.match(end.stoppedReason, /^you stopped it/); assert.ok(Date.parse(end.stoppedAt) > 0);
  assert.ok(await until(() => gone(s.pid), 5000), 'no engine process is left');
  const log = fs.readFileSync(E.logFile(), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(log.filter(l => l.ev === 'start' || l.ev === 'stop').map(l => l.ev), ['start', 'stop']);
  assert.match(run(['status']).stdout, /^Week engine: stopped: press Start the week[\s\S]*It stopped .*: you stopped it/);
  assert.match(run(['stop']).stdout, /^The week engine is not running\./);
});

test('status: a state that says running while the process is gone (the Mac restarted) is settled as stopped', { skip: CLI }, () => {
  const dead = spawnSync(process.execPath, ['-e', '0']).pid;
  fs.mkdirSync(E.engineDir(), { recursive: true });
  fs.writeFileSync(E.stateFile(), JSON.stringify({ version: 1, mode: 'practice', running: true, pid: dead, ownerPid: dead, startedAt: new Date().toISOString(), decision: 'hold', code: 'ahead', reason: 'x', currentJob: null }));
  const r = run(['status']); assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^Week engine: stopped: press Start the week/); assert.match(r.stdout, /the engine process is gone \(the Mac restarted, or the process was ended\)/);
  const s = state(); assert.equal(s.running, false); assert.equal(s.stoppedCode, 'gone'); assert.ok(s.stoppedAt);
});

test('the real ~/.wk is left alone', () => {
  assert.equal(fs.existsSync(path.join(REAL_WK, 'KILL')), realBefore.kill);
  assert.equal(fs.existsSync(path.join(REAL_WK, 'engine')), realBefore.engine);
  assert.equal(stamp(path.join(REAL_WK, 'engine', 'live.json')), realBefore.live);
});
