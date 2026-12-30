// P2-305 R3, the week engine running for real: the detached loop, started through the command line from a made-up window.
// What one look decides is tested in r3-engine-look.test.mjs; here the real process is watched from outside, through its files:
//  - each exit records its reason: the Stop switch, the window closed, the weekly reset, LOW_RAM, "wk engine stop", a signal;
//  - a held engine calls no model: 100 looks of the real engine with the owner at the Mac, 0 calls of the fake claude;
//  - once free it starts exactly one job at a time, and carries the board's own done-test;
//  - "wk engine stop" stops the engine and every running Claude job; a paused order stops its job; a job a closed window left
//    at work is taken over by the next engine.
// The window is a helper process of this test, and the chain above the start command is laid over the process list (a test-only
// setting that works only under a temporary Watchkeeper home). `claude` is a fake that records every call.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'wk-engine.mjs');
const REAL_WK = path.join(os.userInfo().homedir, '.wk');   // the account's own home, whatever HOME says
const stamp = f => { try { const s = fs.statSync(f); return `${s.size}:${s.mtimeMs}`; } catch { return null; } };
const realBefore = { kill: fs.existsSync(path.join(REAL_WK, 'KILL')), engine: stamp(path.join(REAL_WK, 'engine', 'state.json')), live: stamp(path.join(REAL_WK, 'engine', 'live.json')), board: stamp(path.join(REAL_WK, 'board', 'orders.jsonl')) };

const TOP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wk-r3-run-')));
const HOME = path.join(TOP, 'home'), WK = path.join(HOME, '.wk'), PROJ = path.join(HOME, 'Projects', 'app'), REC = path.join(TOP, 'calls'), OV = path.join(TOP, 'ps-overlay.json');
const TERMS = path.join(TOP, 'TERMS-REGISTER.md'), FAKE_BIN = path.join(TOP, 'fake-claude.mjs'), GATE = path.join(TOP, 'gate');
const PROJECTS = path.join(HOME, '.claude', 'projects');
fs.mkdirSync(WK, { recursive: true });
for (const k of ['CLAUDE_PLUGIN_ROOT', 'WK_NOW', 'WK_CLAUDE_HOME', 'WK_STEWARD_DIR', 'WK_STEWARD_CONFIG', 'WK_ORCHESTRATION', 'WK_PROJECTS', 'WK_CLAUDE_JOB', 'WK_ENGINE', 'XPC_SERVICE_NAME',
  'WK_ENGINE_PS_OVERLAY', 'WK_ENGINE_TICK_MS', 'WK_ENGINE_TERMS', 'WK_CLAUDE_MODEL', 'WK_CLAUDE_EFFORT', 'WK_TASK_STALE_MS', 'WK_CLAUDE_DAILY_MAX', 'WK_CLAUDE_TELL_MIN', 'WK_CLAUDE_MINUTE_MS',
  'WK_CLAUDE_TEST_MIN', 'WK_LANE', 'REPROMPT_INTERNAL_CALL', 'WK_GRAPHIFY_DEFAULT', 'WK_QUARANTINE', 'FAKE_MODE', 'FAKE_GATE', 'FAKE_TOUCH']) delete process.env[k];
// the terms register is always a stand-in here: the repo's own docs/TERMS-REGISTER.md (R13) never decides a test
Object.assign(process.env, { HOME, USERPROFILE: HOME, WK_HOME: WK, WK_LEDGER: path.join(WK, 'ledger.jsonl'), WK_POLICY_SHA256: '', WK_ENGINE_TERMS: TERMS,
  WK_CLAUDE_BIN: FAKE_BIN, FAKE_REC: REC, WK_CLAUDE_POLL_MS: '40', WK_CLAUDE_RETRY_MS: '60', WK_CLAUDE_TIMEOUT_MIN: '2', WK_NODE: process.execPath });

// the fake claude of test/r2-engine.test.mjs: it records each call and plays Claude Code's stream-json.
// FAKE_GATE: the work lasts until that file is there, so a test decides when the job ends.
fs.writeFileSync(FAKE_BIN, `#!/usr/bin/env node
import fs from 'node:fs'; import path from 'node:path';
const rec = process.env.FAKE_REC, argv = process.argv.slice(2), input = fs.readFileSync(0, 'utf8'), t0 = Date.now();
const at = k => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
const model = at('--model'), sid = at('--resume') || 'sess-' + process.pid;
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(CLAUDE|ANTHROPIC|WK_|REPROMPT|PATH$)/.test(k)));
const file = path.join(rec, t0 + '-' + process.pid + '.json');
const note = extra => fs.writeFileSync(file, JSON.stringify({ argv, input, cwd: process.cwd(), env, pid: process.pid, model, t0, ...extra }));
note({});
const out = o => process.stdout.write(JSON.stringify(o) + '\\n');
out({ type: 'system', subtype: 'init', session_id: sid, model });
const finish = () => {
  if (process.env.FAKE_TOUCH) fs.writeFileSync(path.join(process.cwd(), process.env.FAKE_TOUCH), 'made by the fake\\n');
  out({ type: 'result', subtype: 'success', is_error: false, result: 'Done: the order is built.', session_id: sid, num_turns: 2, total_cost_usd: 0.42,
    usage: { input_tokens: 10, output_tokens: 40 }, modelUsage: { [model]: { costUSD: 0.42, inputTokens: 10, outputTokens: 40 } } });
  note({ t1: Date.now(), code: 0 });
};
const gate = process.env.FAKE_GATE;
if (gate) { const iv = setInterval(() => { if (fs.existsSync(gate)) { clearInterval(iv); finish(); } }, 25); } else finish();
`, { mode: 0o755 });

const E = await import(pathToFileURL(BIN).href);
const C = await import(pathToFileURL(path.join(ROOT, 'bin', 'wk-claude.mjs')).href);
const B = await import(pathToFileURL(path.join(ROOT, 'bin', 'board-lib.mjs')).href);
const MIN = 60000, HOUR = 60 * MIN, iso = t => new Date(t).toISOString();
const POSIX = process.platform !== 'win32';
// the command needs a process list (none on Windows) and, to fake the chain above it, the test-only settings
const CLI = !POSIX ? 'the engine does not run on Windows yet: it cannot check which window started it'
  : !E.testSettingsOn() ? 'the temporary folder lies inside the home folder here, so the test-only settings are off' : false;

const procs = [], enginePids = new Set();
const windowProc = () => { const p = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); procs.push(p); return p; };
const sleep = t => new Promise(r => setTimeout(r, t));
const until = async (fn, ms = 60000) => { for (const end = Date.now() + ms; Date.now() < end;) { const v = fn(); if (v) return v; await sleep(25); } return fn(); };
const gone = pid => { try { process.kill(pid, 0); return false; } catch { return true; } };
const state = () => { try { return JSON.parse(fs.readFileSync(E.stateFile(), 'utf8')); } catch { return null; } };
const log = () => { try { return fs.readFileSync(E.logFile(), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
const jobIds = () => { try { return fs.readdirSync(path.join(WK, 'claude-work')).filter(x => C.ID_RE.test(x)).sort(); } catch { return []; } };
const calls = () => { try { return fs.readdirSync(REC).filter(f => f.endsWith('.json')).sort().map(f => JSON.parse(fs.readFileSync(path.join(REC, f), 'utf8'))); } catch { return []; } };
const ended = id => { const m = C.view(id); return !m || ['done', 'failed', 'stopped'].includes(m.status); };
const run = (args, more = {}) => {
  const env = { ...process.env, WK_ENGINE_PS_OVERLAY: OV, ...more }; for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env, timeout: 90000 });
};
const endEngines = () => { const s = state(); if (s && Number.isInteger(s.pid)) enginePids.add(s.pid); for (const pid of enginePids) { try { process.kill(pid, 'SIGKILL'); } catch {} } };
after(async () => {
  endEngines();
  try { fs.writeFileSync(GATE, ''); } catch {}   // a job a failed test left at work ends now
  await until(() => jobIds().every(ended), 30000);
  for (const p of procs) { try { p.kill('SIGKILL'); } catch {} }
  try { fs.rmSync(TOP, { recursive: true, force: true }); } catch {}
});

// ---------------------------------------------------------------- the world of one test
function fresh() {
  const s = state(); if (s && s.running === true && Number.isInteger(s.pid) && !gone(s.pid)) run(['stop']);   // an engine a failed test left
  for (const d of ['steward', 'board', 'claude-work', 'claude-briefs', 'tasks', 'engine']) fs.rmSync(path.join(WK, d), { recursive: true, force: true });
  for (const f of ['steward.json', 'KILL', 'remote.json', 'projects.json', 'ledger.jsonl']) fs.rmSync(path.join(WK, f), { force: true });
  for (const d of [path.join(HOME, '.claude'), path.join(HOME, 'Projects'), REC]) fs.rmSync(d, { recursive: true, force: true });
  for (const f of [TERMS, GATE, OV]) fs.rmSync(f, { force: true });
  for (const d of [PROJ, REC, PROJECTS]) fs.mkdirSync(d, { recursive: true });
  return Date.now();
}
// the usage reading (written in one step: the running engine reads it at any moment)
function reading(now, { used = 0.30, hoursLeft = 84, ageMin = 1, sonnet = 0.20, haiku = 0.10 } = {}) {
  const resetsAt = Math.round((now + hoursLeft * HOUR) / 1000), w = u => ({ utilization: u, resetsAt, status: 'allowed' });
  const five = { utilization: 0.10, resetsAt: Math.round((now + 2 * HOUR) / 1000) };
  const m = { fetchedAt: iso(now - ageMin * MIN), utilization: used, resetsAt, status: 'allowed', fiveHour: five,
    windows: { seven_day: w(used), seven_day_sonnet: w(sonnet), seven_day_haiku: w(haiku), five_hour: { ...five, status: 'allowed' } }, source: 'session' };
  const f = path.join(WK, 'steward', 'meter.json'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f + '.tmp', JSON.stringify(m)); fs.renameSync(f + '.tmp', f);
  return resetsAt * 1000;
}
const TITLE = 'Build the export button on the reports page';
const ORDER = (id, more = {}) => ({ id, project: PROJ, projectKey: 'app', projectName: 'app', folder: null, area: 'other', areas: ['other'], title: TITLE, text: '',
  doneTest: { cmd: 'test -f built.txt' }, testBy: 'board', size: 'S', kind: 'code', geminiFit: false, worker: 'claude', lane: 'ready', derived: false, tries: 0, cause: null, next: null,
  proof: null, lastFail: null, source: 'add', from: 'owner', job: null, jobs: [], createdAt: '2026-12-07T00:00:00.000Z', updatedAt: '2026-12-07T00:00:00.000Z', ...more });
const BOARD = path.join(WK, 'board', 'orders.jsonl');
const board = (...rows) => { fs.mkdirSync(path.dirname(BOARD), { recursive: true }); fs.writeFileSync(BOARD, rows.map(o => JSON.stringify(o)).join('\n') + (rows.length ? '\n' : '')); };
const row = id => { try { return fs.readFileSync(BOARD, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)).find(o => o.id === id) || null; } catch { return null; } };
const lane = id => (row(id) || {}).lane;
const transcript = (rel, ageMin, now) => { const f = path.join(PROJECTS, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, '{}\n'); const t = new Date(now - ageMin * MIN); fs.utimesSync(f, t, t); return f; };
// the chain a press in a Claude tab makes: this test process plays the tab's shell, `owner` plays the tab, under a made-up app
const TAB = '/Users/you/.antigravity/extensions/anthropic.claude-code-2.1.337-darwin-arm64/resources/native-binary/claude';
const goodChain = owner => [{ pid: 1, ppid: 0, comm: '/sbin/launchd' }, { pid: 9000001, ppid: 1, comm: '/Applications/Fake IDE.app/Contents/MacOS/Electron', fake: true },
  { pid: owner, ppid: 9000001, comm: TAB }, { pid: process.pid, ppid: owner, comm: '/bin/zsh' }];
// a window of the owner's, and the press in it
const openWindow = () => { const w = windowProc(); fs.writeFileSync(OV, JSON.stringify(goodChain(w.pid))); return w; };
const press = (w, more = {}) => {
  const r = run(['start', '--owner-pid', String(w.pid)], { WK_ENGINE_TICK_MS: '25', ...more });
  assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /^The week engine is running: /);
  const s = state(); assert.equal(s.running, true); enginePids.add(s.pid); return { pid: s.pid, out: r.stdout };
};
const stopped = () => until(() => { const s = state(); return s && s.running === false ? s : null; });
const looks = n => until(() => { const s = state(); return s && s.ticks >= n ? s : null; });
// live: the owner's approval line (in a stand-in terms file) and the owner's "wk engine live", from the window
const LIVE = { WK_ENGINE_TERMS: TERMS, FAKE_GATE: GATE, FAKE_TOUCH: 'built.txt' };
const goLive = () => {
  fs.writeFileSync(TERMS, '# Terms register\n\nApproved by the owner on 7 December 2026\n');
  const r = run(['live'], LIVE); assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /^The week engine is live: step 1 of 3, a quarter of each day/);
};
const atWork = async () => { const s = await until(() => { const x = state(); return x && x.currentJob ? x : null; }); assert.ok(s, 'the engine started a job'); await until(() => calls().length >= 1); return s.currentJob.id; };

// ---------------------------------------------------------------- the exits
test('the Stop switch stops the running engine, and the state says why', { skip: CLI }, async () => {
  const now = fresh(); reading(now, { used: 0.60 }); board(ORDER('o1'));
  const w = openWindow(), e = press(w);
  const s0 = await looks(3); assert.equal(s0.decision, 'hold'); assert.equal(s0.code, 'ahead'); assert.equal(s0.stoppedReason, null);
  fs.writeFileSync(path.join(WK, 'KILL'), 'on\n');
  const s = await stopped();
  assert.equal(s.stoppedCode, 'stop_switch'); assert.equal(s.stoppedReason, 'the Stop switch is on'); assert.ok(Date.parse(s.stoppedAt) >= now); assert.equal(s.pid, null); assert.equal(s.decision, 'stop');
  assert.ok(await until(() => gone(e.pid), 10000), 'the engine process has ended');
  const stops = log().filter(l => l.ev === 'stop'); assert.equal(stops.length, 1); assert.equal(stops[0].code, 'stop_switch'); assert.equal(stops[0].why, 'the Stop switch is on');
  const st = run(['status']); assert.match(st.stdout, /^Week engine: stopped: press Start the week \(in a Claude tab: \/wk engine start\)\n/); assert.match(st.stdout, /\nIt stopped .*: the Stop switch is on\.$/m);
  const again = run(['start', '--owner-pid', String(w.pid)]); assert.equal(again.status, 3); assert.match(again.stdout, /^Not started: the Stop switch is on/);
});

test('the window that started it closes: the engine stops', { skip: CLI }, async () => {
  const now = fresh(); reading(now, { used: 0.60 }); board(ORDER('o1'));
  const w = openWindow(), e = press(w); await looks(3);
  assert.equal(state().ownerPid, w.pid); assert.equal(state().ownerName, 'claude');
  w.kill('SIGKILL');
  const s = await stopped();
  assert.equal(s.stoppedCode, 'owner_gone'); assert.equal(s.stoppedReason, `the window that started the engine has closed (process ${w.pid} is gone)`); assert.ok(s.stoppedAt);
  assert.ok(await until(() => gone(e.pid), 10000), 'the engine process has ended');
  assert.deepEqual(log().filter(l => l.ev === 'start' || l.ev === 'stop').map(l => [l.ev, l.code ?? null]), [['start', null], ['stop', 'owner_gone']]);
  assert.match(run(['status']).stdout, /\nIt stopped .*: the window that started the engine has closed \(process \d+ is gone\)\.$/m);
});

test('the weekly reset: a usage reading of the new week stops the engine, and the new week needs a new press', { skip: CLI }, async () => {
  const now = fresh(), end = reading(now, { used: 0.60, hoursLeft: 30 }); board(ORDER('o1'));
  const w = openWindow(), e = press(w);
  assert.match(e.out, /It stops when this window closes, on the Stop switch, at the weekly reset \(.+\) or on LOW_RAM\./);
  const s0 = await looks(3); assert.equal(s0.weekEndsAt, iso(end)); assert.equal(s0.weekFrom, 'reading'); assert.equal(s0.running, true);
  reading(Date.now(), { used: 0.01, hoursLeft: 167.5, sonnet: 0, haiku: 0 });   // the week turned over
  const s = await stopped();
  assert.equal(s.stoppedCode, 'weekly_reset'); assert.equal(s.stoppedReason, 'the week has reset; the new week needs a new press');
  assert.ok(await until(() => gone(e.pid), 10000));
  assert.deepEqual(calls(), [], 'the fresh week started nothing by itself'); assert.deepEqual(jobIds(), []);
});

test('LOW_RAM stops the engine, and a new press is refused while it is set', { skip: CLI }, async () => {
  const now = fresh(); reading(now, { used: 0.60 }); board(ORDER('o1'));
  const w = openWindow(), e = press(w); await looks(3);
  fs.mkdirSync(path.join(PROJ, 'orchestration'), { recursive: true }); fs.writeFileSync(path.join(PROJ, 'orchestration', 'LOW_RAM'), '');
  const s = await stopped();
  assert.equal(s.stoppedCode, 'low_ram'); assert.match(s.stoppedReason, /^the Mac is low on memory \(LOW_RAM is set: .*orchestration\/LOW_RAM\)$/);
  assert.ok(await until(() => gone(e.pid), 10000));
  const again = run(['start', '--owner-pid', String(w.pid)]); assert.equal(again.status, 3, again.stdout + again.stderr); assert.match(again.stdout, /^Not started: the Mac is low on memory \(LOW_RAM is set: /);
  assert.equal(state().running, false);
});

// R3 review, should-fix 4: LOW_RAM is the engine's one own exit that ends the job at work too (the Mac needs that memory now)
test('LOW_RAM with a job at work: the engine stops, and it stops the job it started', { skip: CLI }, async () => {
  const now = fresh(); reading(now); board(ORDER('o1'));
  const w = openWindow(); goLive();
  const e = press(w, LIVE), j = await atWork();
  assert.match(e.out, /\nWhen the window closes or the week resets, a job that is already running still finishes; \/wk engine stop or the Stop switch ends it\. On LOW_RAM the engine stops its running job too\.\n$/);
  await until(() => lane('o1') === 'working'); assert.ok(!ended(j), 'the job is at work');
  fs.mkdirSync(path.join(PROJ, 'orchestration'), { recursive: true }); fs.writeFileSync(path.join(PROJ, 'orchestration', 'LOW_RAM'), '');
  const s = await stopped();
  assert.equal(s.stoppedCode, 'low_ram');
  assert.match(s.stoppedReason, new RegExp(`^the Mac is low on memory \\(LOW_RAM is set: .*orchestration/LOW_RAM\\); job ${j} \\(order o1\\) was asked to stop$`));
  assert.ok(await until(() => gone(e.pid), 10000), 'the engine process has ended');
  const asked = log().filter(l => l.ev === 'job-stop');
  assert.equal(asked.length, 1, 'asked once'); assert.equal(asked[0].job, j); assert.equal(asked[0].order, 'o1'); assert.match(asked[0].why, /^the Mac is low on memory \(LOW_RAM is set: /);
  assert.ok(await until(() => ended(j)), 'the job ends'); assert.equal(C.view(j).status, 'stopped');
  assert.equal(calls().length, 1); assert.equal(calls()[0].code, undefined, 'the fake claude was ended before it finished');
  assert.equal(fs.existsSync(path.join(PROJ, 'built.txt')), false, 'the work did not go on');
  // the status names the exit and no job that "still runs"
  const st = run(['status'], LIVE).stdout;
  assert.match(st, new RegExp(`\\nIt stopped .*: the Mac is low on memory \\(LOW_RAM is set: .*\\); job ${j} \\(order o1\\) was asked to stop\\.$`, 'm')); assert.doesNotMatch(st, /is still running/);
  const again = run(['start', '--owner-pid', String(w.pid)], LIVE); assert.equal(again.status, 3, again.stdout + again.stderr); assert.match(again.stdout, /^Not started: the Mac is low on memory \(LOW_RAM is set: /);
  assert.deepEqual(jobIds(), [j], 'nothing else started');
});

test('ended from outside: a signal is recorded as such, and an engine that just vanished is settled by the next status', { skip: CLI }, async () => {
  let now = fresh(); reading(now, { used: 0.60 }); board(ORDER('o1'));
  let w = openWindow(), e = press(w); await looks(2);
  process.kill(e.pid, 'SIGTERM');
  let s = await stopped();
  assert.equal(s.stoppedCode, 'signal'); assert.equal(s.stoppedReason, 'the engine process was ended'); assert.ok(await until(() => gone(e.pid), 10000));
  now = fresh(); reading(now, { used: 0.60 }); board(ORDER('o1'));
  w = openWindow(); e = press(w); await looks(2);
  process.kill(e.pid, 'SIGKILL'); assert.ok(await until(() => gone(e.pid), 10000));
  assert.equal(state().running, true, 'it had no chance to write');
  const st = run(['status', '--json']); assert.equal(st.status, 0, st.stdout + st.stderr);
  const j = JSON.parse(st.stdout); assert.equal(j.running, false); assert.equal(j.stoppedCode, 'gone'); assert.equal(j.line, 'stopped: press Start the week (in a Claude tab: /wk engine start)');
  s = state(); assert.equal(s.running, false); assert.equal(s.stoppedReason, 'the engine process is gone (the Mac restarted, or the process was ended)');
});

// ---------------------------------------------------------------- zero tokens, then exactly one job at a time
test('a held engine calls no model: 100 looks of the real engine, 0 calls of the fake claude; once free it starts one job at a time', { skip: CLI }, async () => {
  const now = fresh(); reading(now);
  board(ORDER('o1'), ORDER('o2', { title: 'Fix the date filter', createdAt: '2026-12-07T01:00:00.000Z' }));
  const owner = transcript('-Users-me-Projects-site/owner-1.jsonl', 1, now);   // the owner is at the Mac
  const w = openWindow(); goLive();
  const e = press(w, { ...LIVE, WK_ENGINE_TICK_MS: '15' });
  assert.match(e.out, /\nMode: live, step 1 of 3, a quarter of each day \(the next step from .+\)\.\n/);
  const held = await until(() => { const s = state(); return s && s.ticks >= 100 ? s : null; }, 180000);
  assert.ok(held && held.ticks >= 100, 'the engine looked 100 times');
  assert.equal(held.mode, 'live'); assert.equal(held.decision, 'hold'); assert.equal(held.code, 'owner_active'); assert.equal(held.currentJob, null); assert.equal(held.running, true);
  assert.match(held.reason, /^you are at the Mac \(a Claude tab wrote \d+ minutes? ago\); the engine waits until you have been away 10 minutes$/);
  // every one of those looks was the same hold: the log gets a line only when the answer changes, and it has the first one alone
  assert.deepEqual(log().filter(l => l.ev === 'tick').map(l => [l.decision, l.code]), [['hold', 'owner_active']]);
  assert.deepEqual(calls(), [], 'the fake claude recorded 0 calls'); assert.deepEqual(jobIds(), [], 'no job was made');
  assert.equal(fs.existsSync(path.join(WK, 'claude-briefs')), false, 'no brief was written'); assert.equal(fs.existsSync(path.join(WK, 'ledger.jsonl')), false, 'nothing was spent');
  assert.equal(lane('o1'), 'ready'); assert.equal(lane('o2'), 'ready');
  // the owner leaves: the next look starts one job, and while it works nothing else starts
  fs.rmSync(owner);
  const j1 = await atWork();
  const t0 = state().ticks; await looks(t0 + 10);
  assert.deepEqual(jobIds(), [j1], 'exactly one job'); assert.equal(calls().length, 1);
  let s = state(); assert.equal(s.decision, 'working'); assert.equal(s.currentJob.id, j1); assert.equal(s.currentJob.order, 'o1'); assert.equal(s.currentJob.model, 'Sonnet');
  assert.equal(lane('o1'), 'working'); assert.equal(row('o1').job, j1); assert.equal(lane('o2'), 'ready');
  const m = C.view(j1); assert.equal(m.from, 'engine'); assert.equal(m.order, 'o1'); assert.equal(m.doneTest.cmd, 'test -f built.txt', 'the done-test is the board\'s own'); assert.equal(m.project_real, PROJ);
  assert.match(run(['status'], LIVE).stdout, new RegExp(`^Week engine: working: order o1, ${TITLE}\\nMode: live, step 1 of 3[^\\n]*\\nLast look [^\\n]* It runs while claude \\(process ${w.pid}\\) stays open\\.\\nJob ${j1} on Sonnet, started `));
  // the job ends and its done-test passes: the board closes the order, and the engine goes on to the next one
  fs.writeFileSync(GATE, '');
  assert.ok(await until(() => lane('o1') === 'done' && lane('o2') === 'done'), 'both orders are done');
  s = await until(() => { const x = state(); return x && x.code === 'no_order' && !x.currentJob ? x : null; }); assert.ok(s, 'then nothing is ready');
  assert.equal(jobIds().length, 2); assert.equal(calls().length, 2, 'two orders, two calls');
  assert.deepEqual(log().filter(l => l.ev === 'job-start' || l.ev === 'job-end').map(l => [l.ev, l.order, l.status ?? null, l.testCode ?? null]),
    [['job-start', 'o1', null, null], ['job-end', 'o1', 'done', 0], ['job-start', 'o2', null, null], ['job-end', 'o2', 'done', 0]]);
  assert.equal(row('o1').proof, `The done-test passed (exit 0) in job ${j1}: test -f built.txt`);
  // each call ran inside a job of wk-claude, marked as the engine's
  for (const c of calls()) { assert.ok(c.argv.includes('-p')); assert.match(c.env.WK_CLAUDE_JOB || '', C.ID_RE); assert.equal(c.env.WK_ENGINE, '1'); assert.equal(c.cwd, PROJ); }
  const sp = run(['stop']); assert.equal(sp.status, 0); assert.match(sp.stdout, /^The week engine is stopped\./); assert.ok(await until(() => gone(e.pid), 10000));
});

// ---------------------------------------------------------------- stop, pause, and a job left at work
test('"wk engine stop" stops the engine and the running job at once; with no engine it still stops a running job', { skip: CLI }, async () => {
  let now = fresh(); reading(now); board(ORDER('o1'));
  let w = openWindow(); goLive();
  let e = press(w, LIVE), j = await atWork();
  assert.ok(!ended(j), 'the job is at work');
  let sp = run(['stop']);
  assert.equal(sp.status, 0, sp.stdout + sp.stderr); assert.match(sp.stdout, /^The week engine is stopped\. Press Start the week \(in a Claude tab: \/wk engine start\) to run it again\.\n/);
  assert.match(sp.stdout, new RegExp(`\\nJob ${j} stopped\\.`));
  let s = state(); assert.equal(s.running, false); assert.equal(s.stoppedCode, 'owner_stop'); assert.equal(s.stoppedReason, 'you stopped it (wk engine stop)'); assert.equal(s.currentJob, null);
  assert.equal(C.view(j).status, 'stopped'); assert.ok(await until(() => gone(e.pid), 10000), 'the engine process has ended');
  assert.equal(calls().length, 1); assert.equal(calls()[0].code, undefined, 'the fake claude was ended before it finished');
  // an engine ended outright leaves its job at work; "stop" still stops that job
  now = fresh(); reading(now); board(ORDER('o1'));
  w = openWindow(); goLive();
  e = press(w, LIVE); j = await atWork();
  process.kill(e.pid, 'SIGKILL'); assert.ok(await until(() => gone(e.pid), 10000)); assert.ok(!ended(j), 'the job works on');
  sp = run(['stop']);
  assert.equal(sp.status, 0, sp.stdout + sp.stderr); assert.match(sp.stdout, /^The week engine is not running\.\n/); assert.match(sp.stdout, new RegExp(`\\nJob ${j} stopped\\.`));
  s = state(); assert.equal(s.running, false); assert.equal(s.stoppedCode, 'gone'); assert.equal(s.currentJob, null);
  assert.equal(C.view(j).status, 'stopped');
});

test('the owner pauses the order on the board: the engine stops the job it started for it', { skip: CLI }, async () => {
  const now = fresh(); reading(now); board(ORDER('o1'));
  const w = openWindow(); goLive();
  const e = press(w, LIVE), j = await atWork();
  await until(() => lane('o1') === 'working');
  B.moveOrder('o1', 'blocked', { cause: 'Wait for the new design', by: 'cli' });
  const asked = await until(() => log().find(l => l.ev === 'job-stop'));
  assert.ok(asked, 'the engine asked the job to stop'); assert.equal(asked.job, j); assert.equal(asked.order, 'o1'); assert.equal(asked.why, 'the order left Working on the owner\'s board (it is in blocked)');
  assert.ok(await until(() => ended(j)), 'the job ends'); assert.equal(C.view(j).status, 'stopped');
  const s = await until(() => { const x = state(); return x && !x.currentJob && x.code === 'no_order' ? x : null; });
  assert.ok(s, 'the engine runs on with nothing to start'); assert.equal(s.running, true); assert.equal(s.lastJob.id, j); assert.equal(s.lastJob.status, 'stopped');
  assert.equal(log().filter(l => l.ev === 'job-stop').length, 1, 'asked once'); assert.deepEqual(log().filter(l => l.ev === 'job-end').map(l => [l.job, l.status]), [[j, 'stopped']]);
  assert.equal(lane('o1'), 'blocked', 'the owner\'s move stands'); assert.equal(calls().length, 1, 'and nothing else started');
  run(['stop']); assert.ok(await until(() => gone(e.pid), 10000));
});

test('a closed window ends the engine and lets the one running job finish; the next press takes that job over', { skip: CLI }, async () => {
  const now = fresh(); reading(now); board(ORDER('o1'));
  const w1 = openWindow(); goLive();
  const e1 = press(w1, LIVE), j = await atWork();
  await until(() => lane('o1') === 'working');
  w1.kill('SIGKILL');
  const s1 = await stopped();
  assert.equal(s1.stoppedCode, 'owner_gone'); assert.ok(await until(() => gone(e1.pid), 10000));
  assert.ok(!ended(j), 'the job works on, under wk-claude\'s own limits'); assert.equal(s1.currentJob.id, j);
  // the status says so, and what ends that job (R3 review, should-fix 4)
  assert.match(run(['status'], LIVE).stdout, new RegExp(`\\nIt stopped .*: the window that started the engine has closed \\(process \\d+ is gone\\)\\.\\nJob ${j} \\(order o1\\) is still running and finishes its order\\. /wk engine stop or the Stop switch ends it\\.$`, 'm'));
  // a new window, a new press: no second job, the running one is this engine's now
  const w2 = openWindow(), e2 = press(w2, LIVE);
  const s2 = await until(() => { const x = state(); return x && x.pid === e2.pid && x.ticks >= 3 ? x : null; });
  assert.equal(s2.currentJob.id, j); assert.equal(s2.currentJob.adopted, true); assert.equal(s2.currentJob.order, 'o1'); assert.equal(s2.decision, 'working'); assert.equal(s2.ownerPid, w2.pid);
  assert.deepEqual(jobIds(), [j]); assert.equal(calls().length, 1);
  fs.writeFileSync(GATE, '');
  assert.ok(await until(() => lane('o1') === 'done'), 'the job\'s result reaches the board');
  assert.ok(await until(() => log().some(l => l.ev === 'job-end' && l.job === j && l.status === 'done')));
  assert.equal(jobIds().length, 1); assert.equal(calls().length, 1);
  run(['stop']); assert.ok(await until(() => gone(e2.pid), 10000));
});

test('no engine, job or helper is left, and the real ~/.wk is left alone', { skip: CLI }, async () => {
  const s = state(); assert.ok(!s || s.running !== true);
  for (const pid of enginePids) assert.ok(gone(pid), `engine ${pid} has ended`);
  assert.ok(await until(() => jobIds().every(ended), 30000), 'every job has ended');
  assert.equal(fs.existsSync(path.join(REAL_WK, 'KILL')), realBefore.kill);
  assert.equal(stamp(path.join(REAL_WK, 'engine', 'state.json')), realBefore.engine);
  assert.equal(stamp(path.join(REAL_WK, 'engine', 'live.json')), realBefore.live);
  assert.equal(stamp(path.join(REAL_WK, 'board', 'orders.jsonl')), realBefore.board);
});
