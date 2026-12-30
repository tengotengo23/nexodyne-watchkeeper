// P2-305 R3, the week engine as the owner types it: /wk engine start | stop | status | tick (and live, practice), through
// bin/wk.mjs, and the words about it in the command doc and the skill.
//  - `wk engine tick --json` returns {decision, reason, nextLookAt, order}; a look by hand starts nothing;
//  - `wk engine live` is refused until the terms register carries the owner's approval line, inside a job, and under launchd;
//  - start, status, tick and stop work through the wired command, and /wk stop (the Stop switch) stops the engine too;
//  - R2's rule holds: the engine hands wk-claude no done-test.
// The window is a helper process of this test, and the chain above a command is laid over the process list (a test-only
// setting that works only under a temporary Watchkeeper home). `claude` is a fake that only records that it was called.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WKBIN = path.join(ROOT, 'bin', 'wk.mjs'), BIN = path.join(ROOT, 'bin', 'wk-engine.mjs');
const REAL_WK = path.join(os.userInfo().homedir, '.wk');   // the account's own home, whatever HOME says
const stamp = f => { try { const s = fs.statSync(f); return `${s.size}:${s.mtimeMs}`; } catch { return null; } };
const realBefore = { kill: fs.existsSync(path.join(REAL_WK, 'KILL')), engine: stamp(path.join(REAL_WK, 'engine', 'state.json')), live: stamp(path.join(REAL_WK, 'engine', 'live.json')), board: stamp(path.join(REAL_WK, 'board', 'orders.jsonl')) };

const TOP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wk-r3-cmd-')));
const HOME = path.join(TOP, 'home'), WK = path.join(HOME, '.wk'), PROJ = path.join(HOME, 'Projects', 'app'), REC = path.join(TOP, 'calls'), OV = path.join(TOP, 'ps-overlay.json');
const TERMS = path.join(TOP, 'TERMS-REGISTER.md'), FAKE_BIN = path.join(TOP, 'fake-claude.mjs');
fs.mkdirSync(WK, { recursive: true });
for (const k of ['CLAUDE_PLUGIN_ROOT', 'WK_NOW', 'WK_CLAUDE_HOME', 'WK_STEWARD_DIR', 'WK_STEWARD_CONFIG', 'WK_ORCHESTRATION', 'WK_PROJECTS', 'WK_CLAUDE_JOB', 'WK_ENGINE', 'XPC_SERVICE_NAME',
  'WK_ENGINE_PS_OVERLAY', 'WK_ENGINE_TICK_MS', 'WK_ENGINE_TERMS', 'WK_CLAUDE_MODEL', 'WK_CLAUDE_EFFORT', 'WK_TASK_STALE_MS', 'WK_LANE', 'WK_PYTHON', 'REPROMPT_INTERNAL_CALL', 'WK_QUARANTINE']) delete process.env[k];
// the terms register is always a stand-in here: the repo's own docs/TERMS-REGISTER.md (R13) never decides a test
Object.assign(process.env, { HOME, USERPROFILE: HOME, WK_HOME: WK, WK_LEDGER: path.join(WK, 'ledger.jsonl'), WK_POLICY_SHA256: '', WK_ENGINE_TERMS: TERMS,
  WK_CLAUDE_BIN: FAKE_BIN, FAKE_REC: REC, WK_NODE: process.execPath, WK_LAUNCH_AGENTS: path.join(TOP, 'la'), WK_LAUNCHCTL: '/usr/bin/true' });
fs.writeFileSync(FAKE_BIN, `#!/usr/bin/env node
import fs from 'node:fs'; import path from 'node:path';
fs.mkdirSync(process.env.FAKE_REC, { recursive: true }); fs.writeFileSync(path.join(process.env.FAKE_REC, Date.now() + '-' + process.pid + '.json'), JSON.stringify({ argv: process.argv.slice(2) }));
`, { mode: 0o755 });

const E = await import(pathToFileURL(BIN).href);
const MIN = 60000, HOUR = 60 * MIN, iso = t => new Date(t).toISOString();
const POSIX = process.platform !== 'win32';
const WIN = POSIX ? false : 'the engine does not run on Windows yet: it cannot check which window started it';
// a command that must pass the check of who started it needs a process list (none on Windows) and the test-only settings
const CLI = WIN || (!E.testSettingsOn() ? 'the temporary folder lies inside the home folder here, so the test-only settings are off' : false);

const procs = [], enginePids = new Set();
const sleep = t => new Promise(r => setTimeout(r, t));
const until = async (fn, ms = 60000) => { for (const end = Date.now() + ms; Date.now() < end;) { const v = fn(); if (v) return v; await sleep(25); } return fn(); };
const gone = pid => { try { process.kill(pid, 0); return false; } catch { return true; } };
const state = () => { try { return JSON.parse(fs.readFileSync(E.stateFile(), 'utf8')); } catch { return null; } };
const log = () => { try { return fs.readFileSync(E.logFile(), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
const liveSwitch = () => { try { return JSON.parse(fs.readFileSync(E.liveFile(), 'utf8')); } catch { return null; } };
const calls = () => { try { return fs.readdirSync(REC).filter(f => f.endsWith('.json')); } catch { return []; } };
const jobs = () => { try { return fs.readdirSync(path.join(WK, 'claude-work')); } catch { return []; } };
// the owner's words: `wk <args>`, as /wk runs it
const wk = (args, more = {}) => {
  const env = { ...process.env, WK_ENGINE_PS_OVERLAY: OV, ...more }; for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
  return spawnSync(process.execPath, [WKBIN, ...args], { encoding: 'utf8', env, cwd: ROOT, timeout: 90000 });
};
const plain = out => { assert.ok(!/kill switch/i.test(out), 'never "kill switch"'); assert.ok(!/\bmeter\b/i.test(out), 'never "meter": the owner reads "usage reading"'); return out; };
after(() => {
  const s = state(); if (s && Number.isInteger(s.pid)) enginePids.add(s.pid);
  for (const pid of enginePids) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  for (const p of procs) { try { p.kill('SIGKILL'); } catch {} }
  try { fs.rmSync(TOP, { recursive: true, force: true }); } catch {}
});

function fresh() {
  const s = state(); if (s && s.running === true && Number.isInteger(s.pid) && !gone(s.pid)) { try { process.kill(s.pid, 'SIGKILL'); } catch {} }
  for (const d of ['steward', 'board', 'claude-work', 'claude-briefs', 'tasks', 'engine']) fs.rmSync(path.join(WK, d), { recursive: true, force: true });
  for (const f of ['steward.json', 'KILL', 'remote.json', 'projects.json', 'ledger.jsonl']) fs.rmSync(path.join(WK, f), { force: true });
  for (const d of [path.join(HOME, '.claude'), path.join(HOME, 'Projects'), REC]) fs.rmSync(d, { recursive: true, force: true });
  for (const f of [TERMS, OV]) fs.rmSync(f, { force: true });
  fs.mkdirSync(PROJ, { recursive: true });
  return Date.now();
}
function reading(now, { used = 0.30, hoursLeft = 84 } = {}) {
  const resetsAt = Math.round((now + hoursLeft * HOUR) / 1000), w = u => ({ utilization: u, resetsAt, status: 'allowed' });
  const five = { utilization: 0.10, resetsAt: Math.round((now + 2 * HOUR) / 1000) };
  const m = { fetchedAt: iso(now - MIN), utilization: used, resetsAt, status: 'allowed', fiveHour: five,
    windows: { seven_day: w(used), seven_day_sonnet: w(0.20), seven_day_haiku: w(0.10), five_hour: { ...five, status: 'allowed' } }, source: 'session' };
  const f = path.join(WK, 'steward', 'meter.json'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(m));
}
const TITLE = 'Build the export button on the reports page';
const ORDER = (id, more = {}) => ({ id, project: PROJ, projectKey: 'app', projectName: 'app', folder: null, area: 'other', areas: ['other'], title: TITLE, text: '',
  doneTest: { cmd: 'test -f built.txt' }, testBy: 'board', size: 'S', kind: 'code', geminiFit: false, worker: 'claude', lane: 'ready', derived: false, tries: 0, cause: null, next: null,
  proof: null, lastFail: null, source: 'add', from: 'owner', job: null, jobs: [], createdAt: '2026-12-07T00:00:00.000Z', updatedAt: '2026-12-07T00:00:00.000Z', ...more });
const BOARD = path.join(WK, 'board', 'orders.jsonl');
const board = (...rows) => { fs.mkdirSync(path.dirname(BOARD), { recursive: true }); fs.writeFileSync(BOARD, rows.map(o => JSON.stringify(o)).join('\n') + (rows.length ? '\n' : '')); };
const lane = id => { try { return (fs.readFileSync(BOARD, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)).find(o => o.id === id) || {}).lane; } catch { return undefined; } };
// the chain a press in a Claude tab makes: this test process plays the tab's shell, `owner` plays the tab, under a made-up app
const TAB = '/Users/you/.antigravity/extensions/anthropic.claude-code-2.1.337-darwin-arm64/resources/native-binary/claude';
const goodChain = owner => [{ pid: 1, ppid: 0, comm: '/sbin/launchd' }, { pid: 9000001, ppid: 1, comm: '/Applications/Fake IDE.app/Contents/MacOS/Electron', fake: true },
  { pid: owner, ppid: 9000001, comm: TAB }, { pid: process.pid, ppid: owner, comm: '/bin/zsh' }];
const openWindow = () => { const w = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); procs.push(w); fs.writeFileSync(OV, JSON.stringify(goodChain(w.pid))); return w; };
const approve = (text = '# Terms register\n\nApproved by the owner on 7 December 2026\n') => fs.writeFileSync(TERMS, text);
const CLOCK = '(?:[A-Z][a-z]{2} )?\\d\\d:\\d\\d';

// ---------------------------------------------------------------- the words
test('/wk help lists the week engine\'s commands', () => {
  const r = wk(['help']); assert.equal(r.status, 0, r.stderr);
  for (const w of ['/wk engine [status]', '/wk engine start --owner-pid <pid>', '/wk engine stop', '/wk engine tick [--json]', '/wk engine live|practice', 'your go-ahead for the week', 'starts nothing',
    'docs/TERMS-REGISTER.md', '/wk status', '/wk stop', '/wk go', '/wk task', '/wk take-task', 'Stop switch']) assert.ok(r.stdout.includes(w), w);
  assert.match(r.stdout, /While it is on, sync and task refuse, and the week engine stops\./);
  plain(r.stdout);
});

test('the command doc and the skill list the engine\'s commands, hand over this tab\'s pid, and wait for the owner\'s own words', () => {
  for (const f of ['commands/wk.md', 'skills/wk/SKILL.md']) {
    const t = fs.readFileSync(path.join(ROOT, f), 'utf8');
    for (const w of ['/wk engine start', '/wk engine stop', '/wk engine status', '/wk engine tick', '/wk engine live', '/wk engine practice', 'engine start --owner-pid $PPID',
      'only when the user typed that command in this chat', 'Never run either on your own', 'docs/TERMS-REGISTER.md', 'starts nothing', 'Stop switch']) assert.ok(t.includes(w), `${f}: ${w}`);
    assert.ok(!/kill switch/i.test(t), f); assert.ok(!/\bmeter\b/i.test(t), f);
    // R3 review, should-fix 4: closing the tab does not end a job that is already running, and the docs say what does
    for (const w of ['stops the engine, not a job it has already started', 'the running job still finishes its order', '`/wk engine stop` or the Stop switch ends that job', 'LOW_RAM the engine stops its running job too'])
      assert.ok(t.includes(w), `${f}: ${w}`);
    // every row of the table names a command the engine has
    const rows = [...t.matchAll(/^\| `\/wk engine ?([a-z]*)`/gm)].map(m => m[1]);
    assert.deepEqual(rows, ['start', 'stop', 'status', 'tick', 'live', 'practice'], f);
  }
  assert.match(fs.readFileSync(path.join(ROOT, 'commands/wk.md'), 'utf8'), /node "\$\{CLAUDE_PLUGIN_ROOT\}\/bin\/wk\.mjs" engine start --owner-pid \$PPID/);
  assert.match(fs.readFileSync(path.join(ROOT, 'skills/wk/SKILL.md'), 'utf8'), /bin\/wk\.mjs engine start --owner-pid \$PPID/);
  const help = spawnSync(process.execPath, [WKBIN, 'help'], { encoding: 'utf8', cwd: ROOT }).stdout;
  assert.match(help, /\/wk engine start --owner-pid <pid> .*\n +\(a job already running when the window closes or the week resets still finishes\)\n +\/wk engine stop +stop the engine and every running Claude job\n/);
});

test('R2\'s rule holds: the engine hands wk-claude no done-test, and starts no worker but wk-claude run --from engine', () => {
  const src = fs.readFileSync(BIN, 'utf8'), code = src.replace(/^\s*\/\/.*$/gm, '');
  assert.ok(!code.includes('--test'), 'no --test anywhere in the engine');
  assert.match(code, /\[CLAUDE_WORK, 'run', '--from', 'engine', \.\.\.args, '--wait', '0'\]/, 'the one way it starts work');
  // and the two things it may hand over: an order of the board with its brief, or a queued task by its id alone
  assert.deepEqual([...code.matchAll(/runWork\(`[^`]+`, (\[[^\]]+\])/g)].map(m => m[1]), ["['--task', o.id]", "['--order', o.id, '--project', untilde(o.project), '--file', file]"]);
  assert.equal(code.split('runWork(').length - 1, 3, 'its definition and those two calls');
  assert.equal(code.split("'run'").length - 1, 1, 'wk-claude run is called in one place only');
  // what it may run: itself (the detached loop), wk-claude (run, stop) and ps; nothing else, and never a model's own command
  const spawned = [...code.matchAll(/spawn(?:Sync)?\(([^,]+),/g)].map(m => m[1].trim());
  assert.deepEqual([...new Set(spawned)].sort(), ['PS_BIN', 'process.execPath'], 'only node and ps are ever spawned');
  for (const m of code.matchAll(/spawn(?:Sync)?\(process\.execPath, \[([A-Z_]+)/g)) assert.ok(['SELF', 'CLAUDE_WORK'].includes(m[1]), m[1]);
  assert.ok(!/WK_CLAUDE_BIN|['"`]agy['"`]|launchctl/.test(code), 'no claude binary, no agy, no launchctl');
  // the wired command only passes the words on
  const wkSrc = fs.readFileSync(WKBIN, 'utf8'); assert.match(wkSrc, /^  engine: \(\) => script\('wk-engine\.mjs', rest\),\r?$/m);
});

test('ps starts by its absolute path with a system PATH and the C locale alone; wk-claude stop gets no login (the merge\'s security pass)', async () => {
  const L = await import(pathToFileURL(path.join(ROOT, 'bin', 'lib.mjs')).href);
  assert.equal(L.PS_BIN, '/bin/ps'); assert.deepEqual({ ...L.SYSTEM_ENV }, { PATH: '/usr/bin:/bin', LC_ALL: 'C' }); assert.ok(Object.isFrozen(L.SYSTEM_ENV));
  const code = fs.readFileSync(BIN, 'utf8').replace(/^\s*\/\/.*$/gm, '');
  const ps = [...code.matchAll(/spawnSync\(PS_BIN, \[[^\]]*\], \{([^}]*)\}/g)].map(m => m[1]);
  assert.equal(ps.length, 3, 'the process list, one command line, and the command lines above a board command');
  for (const o of ps) { assert.match(o, /\benv: SYSTEM_ENV\b/); assert.ok(!o.includes('process.env'), 'ps never gets this process\'s environment'); }
  // the two places that stop a job: a helper that calls no model gets the helpers' environment
  const stops = [...code.matchAll(/spawn\(process\.execPath, \[CLAUDE_WORK, 'stop', [^\]]+\], \{([^}]*)\}/g)].map(m => m[1]);
  assert.equal(stops.length, 2); for (const o of stops) assert.match(o, /\benv: helperEnv\(\)/);
  // what helperEnv lets through: Watchkeeper's own settings and folders, never a login, key, token, cookie or agent socket
  const base = { HOME: '/Users/someone', PATH: '/usr/bin:/bin', WK_HOME: '/tmp/wk', WK_ENGINE: '1', WK_CLAUDE_JOB: 'j1', CLAUDE_PLUGIN_ROOT: '/p', CLAUDE_PROJECT_DIR: '/q', DISPLAY: ':0', XAUTHORITY: '/x', TMPDIR: '/tmp', LANG: 'C',
    CLAUDE_CODE_OAUTH_TOKEN: 'made-up', ANTHROPIC_API_KEY: 'made-up', ANTHROPIC_BASE_URL: 'made-up', OPENAI_API_KEY: 'made-up', GEMINI_API_KEY: 'made-up', GOOGLE_APPLICATION_CREDENTIALS: 'made-up', GH_TOKEN: 'made-up',
    GITHUB_TOKEN: 'made-up', AWS_SECRET_ACCESS_KEY: 'made-up', AWS_PROFILE: 'made-up', STRIPE_SECRET_KEY: 'made-up', CLOUDFLARE_API_TOKEN: 'made-up', CF_API_TOKEN: 'made-up', NPM_CONFIG__AUTH: 'made-up', NPM_TOKEN: 'made-up',
    SSH_AUTH_SOCK: '/made/up', GPG_AGENT_INFO: 'made-up', WK_SNIPPET_SYNC_TOKEN: 'made-up', MY_PASSWORD: 'made-up', DB_PASSPHRASE: 'made-up', SESSION_COOKIE: 'made-up', HTTP_AUTH: 'made-up', some_api_key: 'made-up', NOT_A_STRING: 7,
    // Watchkeeper's own settings that name a folder, a file or a program stay: a test's override must reach the child
    WK_KEYS_DIR: '/tmp/keys', WK_API_KEY_FILE: '/tmp/key-file', WK_SECRET_SCAN: '/tmp/scan.py', WK_SSH_KEYGEN: '/tmp/keygen', WK_API_KEY: 'made-up', WK_KEY: 'made-up', OTHER_KEYS_DIR: 'made-up' };
  const e = L.helperEnv(base, { EXTRA: '1' });
  assert.deepEqual(Object.keys(e).sort(), ['CLAUDE_PLUGIN_ROOT', 'CLAUDE_PROJECT_DIR', 'DISPLAY', 'EXTRA', 'HOME', 'LANG', 'PATH', 'TMPDIR', 'WK_API_KEY_FILE', 'WK_CLAUDE_JOB', 'WK_ENGINE', 'WK_HOME', 'WK_KEYS_DIR', 'WK_SECRET_SCAN', 'WK_SSH_KEYGEN', 'XAUTHORITY']);
  assert.ok(!Object.values(e).includes('made-up') && !Object.values(e).includes('/made/up'));
  assert.equal(base.CLAUDE_CODE_OAUTH_TOKEN, 'made-up', 'the caller\'s own environment is not touched');
});

// ---------------------------------------------------------------- a policy that cannot be read (R3 review, should-fix 1)
test('a policy that cannot be read never hides the Stop switch: a look stops on ~/.wk/KILL, and without it holds', { skip: WIN }, () => {
  const now = fresh(); reading(now); board(ORDER('o1'));
  // a project override that does not parse: gates() throws for every command run in that project (it fails closed)
  const broken = path.join(TOP, 'broken-project'); fs.mkdirSync(path.join(broken, '.wk'), { recursive: true }); fs.writeFileSync(path.join(broken, '.wk', 'gates.json'), '{ "denyBash": [');
  const bad = { CLAUDE_PROJECT_DIR: broken };
  let j = JSON.parse(wk(['engine', 'tick', '--json'], bad).stdout);
  assert.deepEqual([j.decision, j.code], ['hold', 'no_policy']);
  assert.equal(plain(j.reason), 'Watchkeeper\'s policy (config/gates.json) cannot be read; nothing starts until it can (the Stop switch was looked for by its file, and it is off)');
  // the owner switches Stop on while the policy is broken: the look reads the file itself
  fs.writeFileSync(path.join(WK, 'KILL'), 'enough\n');
  j = JSON.parse(wk(['engine', 'tick', '--json'], bad).stdout);
  assert.deepEqual([j.decision, j.code, j.reason], ['stop', 'stop_switch', 'the Stop switch is on']);
  // $WK_HOME/KILL counts too (the file core/hook_bus.py reads), when the Watchkeeper home is not ~/.wk
  fs.rmSync(path.join(WK, 'KILL')); const other = path.join(TOP, 'other-wk'); fs.mkdirSync(other, { recursive: true }); fs.writeFileSync(path.join(other, 'KILL'), 'enough\n');
  j = JSON.parse(wk(['engine', 'tick', '--json'], { ...bad, WK_HOME: other }).stdout);
  assert.deepEqual([j.decision, j.code], ['stop', 'stop_switch']);
  fs.rmSync(other, { recursive: true, force: true });
  // with a policy that reads, nothing changed: the same board and reading give the practice run's answer
  j = JSON.parse(wk(['engine', 'tick', '--json']).stdout); assert.deepEqual([j.decision, j.code], ['would-start', 'practice']);
  assert.deepEqual(calls(), []); assert.deepEqual(jobs(), []);
});

test('a press with a policy that cannot be read: the Stop switch is named first when it is on, else the policy; nothing starts', { skip: CLI }, () => {
  const now = fresh(); reading(now); board(ORDER('o1')); const w = openWindow();
  const broken = path.join(TOP, 'broken-project'); fs.mkdirSync(path.join(broken, '.wk'), { recursive: true }); fs.writeFileSync(path.join(broken, '.wk', 'gates.json'), '{ "denyBash": [');
  let r = wk(['engine', 'start', '--owner-pid', String(w.pid)], { CLAUDE_PROJECT_DIR: broken }); assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(r.stderr, 'wk-engine: Watchkeeper\'s policy (config/gates.json) cannot be read; nothing starts until it can (the Stop switch was looked for by its file, and it is off)\n');
  fs.writeFileSync(path.join(WK, 'KILL'), 'enough\n');
  r = wk(['engine', 'start', '--owner-pid', String(w.pid)], { CLAUDE_PROJECT_DIR: broken }); assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.equal(r.stdout, 'Not started: the Stop switch is on (/wk go switches it off).\n');
  assert.equal(state(), null); assert.deepEqual(calls(), []); assert.deepEqual(jobs(), []);
});

// ---------------------------------------------------------------- status and a look by hand
test('/wk engine and /wk engine status: nothing running reads "stopped: press Start the week"', { skip: WIN }, () => {
  fresh();
  for (const args of [['engine'], ['engine', 'status'], ['/ENGINE', 'status']]) {
    const r = wk(args); assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(plain(r.stdout), 'Week engine: stopped: press Start the week (in a Claude tab: /wk engine start)\nMode: practice run. The engine lists what it would start and starts nothing until "wk engine live".\n', args.join(' '));
  }
  const j = JSON.parse(wk(['engine', 'status', '--json']).stdout);
  assert.equal(j.running, false); assert.equal(j.mode, 'practice'); assert.equal(j.approved, false); assert.equal(j.live, null); assert.equal(j.line, 'stopped: press Start the week (in a Claude tab: /wk engine start)');
  assert.equal(fs.existsSync(E.stateFile()), false, 'a status writes no state');
});

test('/wk engine tick --json returns {decision, reason, nextLookAt, order}; a look by hand starts nothing', { skip: WIN }, () => {
  let now = fresh();
  // nothing to go on: no usage reading
  let r = wk(['engine', 'tick', '--json']); assert.equal(r.status, 0, r.stdout + r.stderr);
  let j = JSON.parse(r.stdout);
  for (const k of ['decision', 'reason', 'nextLookAt', 'order']) assert.ok(k in j, `the contract's key ${k}`);
  assert.equal(j.decision, 'hold'); assert.equal(j.code, 'no_reading'); assert.equal(j.order, null); assert.equal(j.nextLookAt, null, 'no engine runs, so no next look'); assert.equal(j.running, false);
  assert.match(plain(j.reason), /^there is no usable usage reading /);
  // a reading and an order: in the practice run the look names the order it would start
  now = fresh(); reading(now); board(ORDER('o1'));
  r = wk(['engine', 'tick', '--json']); assert.equal(r.status, 0, r.stdout + r.stderr); j = JSON.parse(r.stdout);
  assert.equal(j.decision, 'would-start'); assert.equal(j.code, 'practice'); assert.equal(j.mode, 'practice'); assert.equal(j.nextLookAt, null);
  assert.deepEqual(j.order, { id: 'o1', title: TITLE, project: PROJ, area: 'other', size: 'S', kind: 'code', doneTest: 'test -f built.txt' });
  assert.match(plain(j.reason), /^practice run: would start order o1: Build the export button on the reports page \(Sonnet; 30% of the week used with 50% of it gone\); /);
  // in words
  r = wk(['engine', 'tick']); assert.equal(r.status, 0);
  assert.match(plain(r.stdout), /^Week engine, a look by hand: would-start: practice run: would start order o1: [^\n]+\.\nThe engine is not running\.\n$/);
  // ahead of the line: the look says from when a start is possible again
  now = fresh(); reading(now, { used: 0.70 }); board(ORDER('o1'));
  j = JSON.parse(wk(['engine', 'tick', '--json']).stdout);
  assert.equal(j.decision, 'hold'); assert.equal(j.code, 'ahead'); assert.ok(Date.parse(j.nextStartAfter) > now, 'nextStartAfter is recorded'); assert.equal(j.order, null);
  // none of these looks started or wrote anything of the engine's
  assert.deepEqual(calls(), []); assert.deepEqual(jobs(), []); assert.equal(fs.existsSync(path.join(WK, 'claude-briefs')), false); assert.equal(lane('o1'), 'ready');
  assert.equal(fs.existsSync(E.stateFile()), false, 'a look by hand writes no state'); assert.deepEqual(log(), []);
});

test('an unknown engine command or option is a usage error', { skip: WIN }, () => {
  fresh();
  let r = wk(['engine', 'fly']); assert.equal(r.status, 2); assert.match(r.stderr, /^wk-engine: unknown command fly\nusage: wk-engine start --owner-pid <pid> \| stop \| status \[--json\] \| tick \[--json\] \| live \| practice /);
  r = wk(['engine', 'status', '--nope']); assert.equal(r.status, 2); assert.match(r.stderr, /^wk-engine: unknown option --nope\nusage: wk-engine /);
  r = wk(['engine', 'help']); assert.equal(r.status, 0); assert.match(r.stdout, /^usage: wk-engine start --owner-pid <pid> \| stop \| status /);
  // options with no command belong to the status
  r = wk(['engine', '--json']); assert.equal(r.status, 0, r.stdout + r.stderr); assert.equal(JSON.parse(r.stdout).running, false); assert.equal(JSON.parse(r.stdout).mode, 'practice');
  r = wk(['engine', '--nope']); assert.equal(r.status, 2); assert.match(r.stderr, /^wk-engine: unknown option --nope\nusage: wk-engine /);
  assert.equal(fs.existsSync(E.stateFile()), false);
});

// ---------------------------------------------------------------- live and practice
test('/wk engine live is refused until the terms register carries the owner\'s approval line; then live begins at the first step', { skip: CLI }, () => {
  const now = fresh(); reading(now); board(ORDER('o1')); openWindow();
  const NOT = 'Not live: docs/TERMS-REGISTER.md has no line "Approved by the owner on <date>" yet, so the engine stays in the practice run.\n';
  let r = wk(['engine', 'live']); assert.equal(r.status, 3, r.stdout + r.stderr); assert.equal(r.stdout, NOT, 'no terms register at all');
  for (const text of ['# Terms register\n\nNot yet approved.\n', '  Approved by the owner on 7 December 2026\n', '> Approved by the owner on 7 December 2026\n', 'approved by the owner on 7 December 2026\n', 'Approved by the owner\n']) {
    approve(text); r = wk(['engine', 'live']); assert.equal(r.status, 3, JSON.stringify(text)); assert.equal(r.stdout, NOT);
  }
  assert.equal(liveSwitch(), null, 'nothing was switched'); assert.equal(log().some(l => l.ev === 'live'), false);
  assert.match(wk(['engine', 'status']).stdout, /\nMode: practice run\. The engine lists what it would start and starts nothing until "wk engine live"\.\n/);
  // the owner's line is there (R13's own test is: grep -q "^Approved by the owner on " docs/TERMS-REGISTER.md)
  approve();
  r = wk(['engine', 'live']); assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(plain(r.stdout), new RegExp(`^The week engine is live: step 1 of 3, a quarter of each day \\(the next step from ${CLOCK}\\)\\. A safety bypass sends it back to the practice run\\.\\n$`));
  const sw = liveSwitch(); assert.equal(sw.mode, 'live'); assert.equal(sw.by, 'owner'); assert.ok(Date.parse(sw.since) >= now);
  assert.deepEqual(log().filter(l => l.ev === 'live').map(l => l.by), ['owner']);
  let j = JSON.parse(wk(['engine', 'status', '--json']).stdout); assert.equal(j.mode, 'live'); assert.equal(j.approved, true); assert.deepEqual([j.live.step, j.live.steps, j.live.share], [1, 3, 0.25]);
  assert.match(wk(['engine', 'status']).stdout, new RegExp(`\\nMode: live, step 1 of 3, a quarter of each day \\(the next step from ${CLOCK}\\)\\.\\n`));
  // a second "live" changes nothing: the ramp keeps its first day
  r = wk(['engine', 'live']); assert.equal(r.status, 0); assert.match(r.stdout, /^The week engine is live already: step 1 of 3, a quarter of each day/); assert.equal(liveSwitch().since, sw.since);
  // live, but no engine runs: a look by hand says so and starts nothing
  j = JSON.parse(wk(['engine', 'tick', '--json']).stdout);
  assert.equal(j.decision, 'would-start'); assert.equal(j.code, 'not_running'); assert.equal(j.reason, `order o1 (${TITLE}) would start, but the engine is not running: press Start the week`);
  assert.deepEqual(calls(), []); assert.deepEqual(jobs(), []);
  // the line taken away again: practice at once, whatever the switch says
  fs.rmSync(TERMS);
  assert.match(wk(['engine', 'status']).stdout, /\nMode: practice run\. Live is switched on, but docs\/TERMS-REGISTER\.md has no approval line from the owner yet, so this is still the practice run\.\n/);
});

test('/wk engine practice goes back to the practice run; a safety bypass is recorded with its reason, and live then starts again at step 1', { skip: CLI }, async () => {
  const now = fresh(); approve(); openWindow();
  assert.equal(wk(['engine', 'live']).status, 0); const first = liveSwitch().since;
  let r = wk(['engine', 'practice']); assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(plain(r.stdout), 'The week engine is in the practice run: it lists what it would start and starts nothing. A job that runs now is left to finish.\n');
  assert.equal(liveSwitch().mode, 'practice'); assert.equal(JSON.parse(wk(['engine', 'status', '--json']).stdout).mode, 'practice');
  await sleep(15);
  assert.equal(wk(['engine', 'live']).status, 0); const second = liveSwitch(); assert.equal(second.mode, 'live'); assert.ok(Date.parse(second.since) > Date.parse(first), 'the ramp counts from the new switch');
  r = wk(['engine', 'practice', '--bypass', '--why', 'a job wrote outside its folder']); assert.equal(r.status, 0);
  assert.equal(r.stdout, 'The week engine is in the practice run (a safety bypass is recorded): it lists what it would start and starts nothing. A job that runs now is left to finish.\n');
  const sw = liveSwitch(); assert.equal(sw.mode, 'practice'); assert.equal(sw.bypass, true); assert.equal(sw.why, 'a job wrote outside its folder'); assert.ok(Date.parse(sw.since) >= now);
  assert.deepEqual(log().filter(l => l.ev === 'safety-bypass').map(l => l.why), ['a job wrote outside its folder']);
  assert.match(wk(['engine', 'status']).stdout, /\nMode: practice run\. A safety bypass sent the engine back to the practice run \(a job wrote outside its folder\); "wk engine live" starts again at the first step\.\n/);
  r = wk(['engine', 'live']); assert.equal(r.status, 0); assert.match(r.stdout, /^The week engine is live: step 1 of 3, a quarter of each day/);
});

test('/wk engine live is refused inside a job, inside the engine and under launchd, with the approval line in place', { skip: CLI }, () => {
  fresh(); approve(); const w = openWindow();
  let r = wk(['engine', 'live'], { WK_CLAUDE_JOB: '20261207-100000-some-job' }); assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.equal(r.stdout, 'Not live: this runs inside a Claude job or the engine itself; a job never starts the week engine or switches it.\n');
  r = wk(['engine', 'live'], { WK_ENGINE: '1' }); assert.equal(r.status, 3); assert.match(r.stdout, /^Not live: this runs inside a Claude job or the engine itself; /);
  // a background service at the top of the chain: launchd ran the shell itself, with no window of the owner's above it
  fs.writeFileSync(OV, JSON.stringify([{ pid: 1, ppid: 0, comm: '/sbin/launchd' }, { pid: process.pid, ppid: 1, comm: '/bin/zsh' }]));
  r = wk(['engine', 'live']); assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /^Not live: a background service started this \(launchd ran zsh itself, with no window of yours above it\); the week engine starts only from your own press in a Claude tab or the W panel\.\n$/);
  r = wk(['engine', 'live'], { XPC_SERVICE_NAME: 'com.example.nightly' }); assert.equal(r.status, 3); assert.match(r.stdout, /^Not live: a background service started this \(launchd job com\.example\.nightly\); /);
  // a timer
  fs.writeFileSync(OV, JSON.stringify([{ pid: 1, ppid: 0, comm: '/sbin/launchd' }, { pid: 9000002, ppid: 1, comm: '/usr/sbin/cron', fake: true }, { pid: process.pid, ppid: 9000002, comm: '/bin/sh' }]));
  r = wk(['engine', 'live']); assert.equal(r.status, 3); assert.match(r.stdout, /^Not live: a timer started this \(cron\); /);
  assert.equal(liveSwitch(), null, 'none of them switched anything'); assert.equal(log().some(l => l.ev === 'live'), false);
  // the same words refuse a start
  r = wk(['engine', 'start', '--owner-pid', String(w.pid)]); assert.equal(r.status, 3); assert.match(r.stdout, /^Not started: a timer started this \(cron\); /); assert.equal(state(), null);
});

// ---------------------------------------------------------------- start, status, tick and stop through the wired command
test('/wk engine start, status, tick and stop, as typed in a Claude tab', { skip: CLI }, async () => {
  const now = fresh(); reading(now); board(ORDER('o1')); const w = openWindow();
  // without the window's pid nothing starts
  let r = wk(['engine', 'start']); assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.equal(r.stdout, 'Not started: the week engine starts only from your own press in a Claude tab or the W panel, and it needs that window\'s process id: --owner-pid <pid> (in a Claude tab: --owner-pid $PPID).\n');
  assert.equal(state(), null);
  r = wk(['engine', 'start', '--owner-pid', String(w.pid)], { WK_ENGINE_TICK_MS: '60' }); assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(plain(r.stdout), new RegExp('^The week engine is running: one look every 30 minutes, and no model is called in a look\\.\\n'
    + 'Mode: practice run\\. The engine lists what it would start and starts nothing until "wk engine live"\\.\\n'
    + `It stops when this window closes, on the Stop switch, at the weekly reset \\(${CLOCK}\\) or on LOW_RAM\\. /wk engine status shows what it is doing\\.\\n`
    // the merge's security pass (R3 review, should-fix 4): the owner is told that closing the window does not end a running job
    + 'When the window closes or the week resets, a job that is already running still finishes; /wk engine stop or the Stop switch ends it\\. On LOW_RAM the engine stops its running job too\\.\\n$'));
  let s = state(); assert.equal(s.running, true); assert.equal(s.ownerPid, w.pid); assert.equal(s.ownerName, 'claude'); assert.equal(s.mode, 'practice'); enginePids.add(s.pid);
  assert.ok(!gone(s.pid), 'the engine runs on after the command has returned');
  s = await until(() => { const x = state(); return x && x.ticks >= 3 && x.code === 'practice_listed' ? x : null; }); assert.ok(s, 'the engine looks');
  assert.deepEqual(s.wouldStart.map(x => [x.id, x.size, x.model]), [['o1', 'S', 'Sonnet']]);
  r = wk(['engine', 'status']); assert.equal(r.status, 0);
  assert.match(plain(r.stdout), new RegExp('^Week engine: waiting: practice run: every order that could start is on the would-start list already \\(1\\)\\n'
    + 'Mode: practice run\\. [^\\n]+\\n'
    + `Last look ${CLOCK}, next ${CLOCK}\\. It runs while claude \\(process ${w.pid}\\) stays open\\.\\n`
    + `Would start, in this order \\(1\\):\\n  o1 \\(S, Sonnet\\) ${TITLE}\\n$`));
  const j = JSON.parse(wk(['engine', 'tick', '--json']).stdout);
  assert.equal(j.running, true); assert.equal(j.decision, 'hold'); assert.equal(j.code, 'practice_listed'); assert.equal(j.order, null);
  assert.ok(Number.isFinite(Date.parse(j.nextLookAt)), 'the running engine\'s next look');
  assert.match(wk(['engine', 'tick']).stdout, new RegExp(`\\nThe engine's next look: ${CLOCK}\\.\\n$`));
  // a second press starts no second engine
  r = wk(['engine', 'start', '--owner-pid', String(w.pid)], { WK_ENGINE_TICK_MS: '60' }); assert.equal(r.status, 0);
  assert.match(r.stdout, new RegExp(`^The week engine is running already \\(since ${CLOCK}\\)\\. It is waiting: `)); assert.equal(state().pid, s.pid);
  assert.equal(log().filter(l => l.ev === 'start').length, 1);
  // the practice run started nothing
  assert.deepEqual(calls(), []); assert.deepEqual(jobs(), []); assert.equal(fs.existsSync(path.join(WK, 'claude-briefs')), false); assert.equal(lane('o1'), 'ready');
  r = wk(['engine', 'stop']); assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(plain(r.stdout), 'The week engine is stopped. Press Start the week (in a Claude tab: /wk engine start) to run it again.\n');
  const e = state(); assert.equal(e.running, false); assert.equal(e.stoppedCode, 'owner_stop'); assert.equal(e.stoppedReason, 'you stopped it (wk engine stop)');
  assert.ok(await until(() => gone(s.pid), 10000), 'the engine process has ended');
  assert.match(wk(['engine', 'status']).stdout, new RegExp(`^Week engine: stopped: press Start the week \\(in a Claude tab: /wk engine start\\)\\n[^\\n]+\\nIt stopped ${CLOCK}: you stopped it \\(wk engine stop\\)\\.\\n`));
  assert.equal(wk(['engine', 'stop']).stdout, 'The week engine is not running.\n');
});

test('/wk stop, the Stop switch, stops the running engine; /wk go does not start it again', { skip: CLI }, async () => {
  const now = fresh(); reading(now, { used: 0.60 }); board(ORDER('o1')); const w = openWindow();
  let r = wk(['engine', 'start', '--owner-pid', String(w.pid)], { WK_ENGINE_TICK_MS: '60' }); assert.equal(r.status, 0, r.stdout + r.stderr);
  const pid = state().pid; enginePids.add(pid);
  await until(() => { const x = state(); return x && x.ticks >= 2 ? x : null; });
  r = wk(['stop', 'enough', 'for', 'today']); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /Stop switch is on: enough for today/);
  const s = await until(() => { const x = state(); return x && x.running === false ? x : null; });
  assert.ok(s, 'the engine stopped'); assert.equal(s.stoppedCode, 'stop_switch'); assert.equal(s.stoppedReason, 'the Stop switch is on'); assert.ok(await until(() => gone(pid), 10000));
  r = wk(['engine', 'start', '--owner-pid', String(w.pid)]); assert.equal(r.status, 3); assert.equal(r.stdout, 'Not started: the Stop switch is on (/wk go switches it off).\n');
  assert.equal(wk(['go']).status, 0);
  await sleep(300); assert.equal(state().running, false, 'switching it off starts nothing: the week needs a new press');
  assert.deepEqual(calls(), []); assert.deepEqual(jobs(), []);
});

test('the real ~/.wk is left alone', () => {
  for (const pid of enginePids) assert.ok(gone(pid), `engine ${pid} has ended`);
  assert.equal(fs.existsSync(path.join(REAL_WK, 'KILL')), realBefore.kill);
  assert.equal(stamp(path.join(REAL_WK, 'engine', 'state.json')), realBefore.engine);
  assert.equal(stamp(path.join(REAL_WK, 'engine', 'live.json')), realBefore.live);
  assert.equal(stamp(path.join(REAL_WK, 'board', 'orders.jsonl')), realBefore.board);
});
