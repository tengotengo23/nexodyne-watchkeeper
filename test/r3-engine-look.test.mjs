// P2-305 R3, the week engine's look: what one tick decides, and that a held tick calls no model.
// A tick starts exactly one job, only when all hold: the engine is live (not the practice run); the week is behind its line
// (paceDecision, unchanged); the owner has been idle 10 minutes (the jobs' own transcripts are skipped by session id); nothing
// else is at work (no Claude job, no Gemini task taken, the owner's agents quiet; CP A4); the area's nx lock is free; the usage
// reading is fresh, or the order is small. Sonnet while its week has room, else Haiku; only S and M in the last 24 hours;
// when ahead it records nextStartAfter and says why; it stops on the Stop switch, a closed window, the weekly reset and LOW_RAM.
//
// Everything is a file in a temporary HOME and WK_HOME: a fake ~/.claude/projects, a usage reading, a board, job records. The
// process list is a made-up one. A fake `claude` records every call, so "no model was called" is counted, not assumed.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REAL_WK = path.join(os.userInfo().homedir, '.wk');   // the account's own home, whatever HOME says
const stamp = f => { try { const s = fs.statSync(f); return `${s.size}:${s.mtimeMs}`; } catch { return null; } };
const realBefore = { kill: fs.existsSync(path.join(REAL_WK, 'KILL')), engine: stamp(path.join(REAL_WK, 'engine', 'state.json')), live: stamp(path.join(REAL_WK, 'engine', 'live.json')), board: stamp(path.join(REAL_WK, 'board', 'orders.jsonl')) };

const TOP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wk-r3-look-')));
const HOME = path.join(TOP, 'home'), WK = path.join(HOME, '.wk'), PROJ = path.join(HOME, 'Projects', 'app'), REC = path.join(TOP, 'calls');
const ORCH = path.join(TOP, 'orchestration'), TERMS = path.join(TOP, 'TERMS-REGISTER.md'), FAKE_BIN = path.join(TOP, 'fake-claude.mjs'), GATE = path.join(TOP, 'gate');
const PROJECTS = path.join(HOME, '.claude', 'projects');
fs.mkdirSync(WK, { recursive: true });
for (const k of ['CLAUDE_PLUGIN_ROOT', 'WK_NOW', 'WK_CLAUDE_HOME', 'WK_STEWARD_DIR', 'WK_STEWARD_CONFIG', 'WK_ORCHESTRATION', 'WK_PROJECTS', 'WK_CLAUDE_JOB', 'WK_ENGINE', 'XPC_SERVICE_NAME',
  'WK_ENGINE_PS_OVERLAY', 'WK_ENGINE_TICK_MS', 'WK_ENGINE_TERMS', 'WK_CLAUDE_MODEL', 'WK_CLAUDE_EFFORT', 'WK_TASK_STALE_MS', 'WK_CLAUDE_DAILY_MAX', 'WK_CLAUDE_TELL_MIN', 'WK_CLAUDE_MINUTE_MS',
  'WK_CLAUDE_TEST_MIN', 'WK_LANE', 'REPROMPT_INTERNAL_CALL', 'WK_GRAPHIFY_DEFAULT', 'WK_QUARANTINE', 'FAKE_MODE', 'FAKE_GATE', 'FAKE_TOUCH']) delete process.env[k];
// the terms register is always a stand-in here: the repo's own docs/TERMS-REGISTER.md (R13) never decides a test
Object.assign(process.env, { HOME, USERPROFILE: HOME, WK_HOME: WK, WK_LEDGER: path.join(WK, 'ledger.jsonl'), WK_POLICY_SHA256: '', WK_ENGINE_TERMS: TERMS,
  WK_CLAUDE_BIN: FAKE_BIN, FAKE_REC: REC, WK_CLAUDE_POLL_MS: '40', WK_CLAUDE_RETRY_MS: '60', WK_CLAUDE_TIMEOUT_MIN: '2', WK_NODE: process.execPath });

// the fake claude of test/r2-engine.test.mjs: it records each call and plays Claude Code's stream-json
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
// FAKE_GATE: the work lasts until that file is there, so a test decides when the job ends
const gate = process.env.FAKE_GATE;
if (gate) { const iv = setInterval(() => { if (fs.existsSync(gate)) { clearInterval(iv); finish(); } }, 25); } else finish();
`, { mode: 0o755 });

const E = await import(pathToFileURL(path.join(ROOT, 'bin', 'wk-engine.mjs')).href);
const S = await import(pathToFileURL(path.join(ROOT, 'bin', 'steward-lib.mjs')).href);
const C = await import(pathToFileURL(path.join(ROOT, 'bin', 'wk-claude.mjs')).href);
const MC = await import(pathToFileURL(path.join(ROOT, 'bin', 'model-pick.mjs')).href);
const MIN = 60000, HOUR = 60 * MIN, WEEK = 168 * HOUR, iso = t => new Date(t).toISOString();
const POSIX = process.platform !== 'win32';
// the engine does not run on Windows (it cannot check which window started it), so its looks are tested where it runs
const WIN = POSIX ? false : 'the engine does not run on Windows yet: it cannot check which window started it';
// live needs the owner's approval line; the tests name a stand-in terms file, which works only under a temporary home
const LIVE = WIN || (!E.testSettingsOn() ? 'the temporary folder lies inside the home folder here, so the test-only settings are off' : false);

const procs = [];
const helper = () => { const p = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); procs.push(p); return p; };
const sleep = t => new Promise(r => setTimeout(r, t));
const until = async (fn, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end;) { const v = fn(); if (v) return v; await sleep(25); } return fn(); };
const jobIds = () => { try { return fs.readdirSync(path.join(WK, 'claude-work')).filter(x => C.ID_RE.test(x)).sort(); } catch { return []; } };
const realJobs = () => jobIds().filter(x => !/-fixture-\d+$/.test(x));
const calls = () => { try { return fs.readdirSync(REC).filter(f => f.endsWith('.json')).sort().map(f => JSON.parse(fs.readFileSync(path.join(REC, f), 'utf8'))); } catch { return []; } };
const allDone = () => until(() => realJobs().every(id => { const m = C.view(id); return !m || ['done', 'failed', 'stopped'].includes(m.status); }));
after(async () => {
  try { fs.writeFileSync(GATE, ''); } catch {}   // a job a failed test left at work ends now
  await allDone();
  for (const p of procs) { try { p.kill('SIGKILL'); } catch {} }
  try { fs.rmSync(TOP, { recursive: true, force: true }); } catch {}
});

// ---------------------------------------------------------------- the world of one test
function fresh() {
  for (const d of ['steward', 'board', 'claude-work', 'claude-briefs', 'tasks', 'engine']) fs.rmSync(path.join(WK, d), { recursive: true, force: true });
  for (const f of ['steward.json', 'KILL', 'remote.json', 'projects.json', 'ledger.jsonl']) fs.rmSync(path.join(WK, f), { force: true });
  for (const d of [path.join(HOME, '.claude'), path.join(HOME, 'Projects'), REC, ORCH]) fs.rmSync(d, { recursive: true, force: true });
  fs.rmSync(TERMS, { force: true }); fs.rmSync(GATE, { force: true });
  for (const d of [PROJ, REC, PROJECTS]) fs.mkdirSync(d, { recursive: true });
  for (const k of ['WK_ORCHESTRATION', 'WK_TASK_STALE_MS', 'FAKE_GATE', 'FAKE_TOUCH']) delete process.env[k];
  process.env.WK_ENGINE_TERMS = TERMS;   // the stand-in terms file, removed above: not approved until a test writes the line
  return Date.now();
}
// the usage reading: `used` of the week with `hoursLeft` to the weekly reset, read `ageMin` minutes ago (168 hours make the week,
// so 84 hours left is half of it gone)
function reading(now, { used = 0.30, hoursLeft = 84, ageMin = 1, sonnet = 0.20, haiku = 0.10, fiveHour = 0.10, fiveResetMin = 120 } = {}) {
  const resetsAt = Math.round((now + hoursLeft * HOUR) / 1000), w = u => ({ utilization: u, resetsAt, status: 'allowed' });
  const five = { utilization: fiveHour, resetsAt: Math.round((now + fiveResetMin * MIN) / 1000) };
  const m = { fetchedAt: iso(now - ageMin * MIN), utilization: used, resetsAt, status: 'allowed', fiveHour: five,
    windows: { seven_day: w(used), ...(sonnet === null ? {} : { seven_day_sonnet: w(sonnet) }), ...(haiku === null ? {} : { seven_day_haiku: w(haiku) }), five_hour: { ...five, status: 'allowed' } }, source: 'session' };
  fs.mkdirSync(path.join(WK, 'steward'), { recursive: true }); fs.writeFileSync(path.join(WK, 'steward', 'meter.json'), JSON.stringify(m));
  return { ...m, end: resetsAt * 1000 };
}
// an order on the owner's board, in board-lib's row shape (as in test/r2-engine.test.mjs): Ready, for Claude, with a done-test
const TITLE = 'Build the export button on the reports page';
const ORDER = (id, more = {}) => ({ id, project: PROJ, projectKey: 'app', projectName: 'app', folder: null, area: 'other', areas: ['other'], title: TITLE, text: '',
  doneTest: { cmd: 'test -f built.txt' }, testBy: 'board', size: 'S', kind: 'code', geminiFit: false, worker: 'claude', lane: 'ready', derived: false, tries: 0, cause: null, next: null,
  proof: null, lastFail: null, source: 'add', from: 'owner', job: null, jobs: [], createdAt: '2026-12-07T00:00:00.000Z', updatedAt: '2026-12-07T00:00:00.000Z', ...more });
const BOARD = path.join(WK, 'board', 'orders.jsonl');
const board = (...rows) => { fs.mkdirSync(path.dirname(BOARD), { recursive: true }); fs.writeFileSync(BOARD, rows.map(o => JSON.stringify(o)).join('\n') + (rows.length ? '\n' : '')); };
const rows = () => fs.readFileSync(BOARD, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
const lane = id => (rows().find(o => o.id === id) || {}).lane;
// a job record of wk-claude (~/.wk/claude-work/<id>/meta.json); by default one the engine ran, long finished
const job = (n, now, more = {}) => {
  const id = `20261201-1000${String(n).padStart(2, '0')}-fixture-${n}`, d = path.join(WK, 'claude-work', id); fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'meta.json'), JSON.stringify({ id, status: 'done', from: 'engine', order: 'o9', project_real: PROJ, created_at: iso(now - 30 * HOUR), finished_at: iso(now - 29 * HOUR), runner_pid: null, ...more }));
  return id;
};
// one transcript of a Claude session: <projects>/<folder>/<session>.jsonl, or a file below the session's own folder
const transcript = (rel, ageMin, now) => { const f = path.join(PROJECTS, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, '{}\n'); const t = new Date(now - ageMin * MIN); fs.utimesSync(f, t, t); return f; };
const ownerCfg = o => fs.writeFileSync(path.join(WK, 'steward.json'), JSON.stringify(o));
const approve = (text = '# Terms register\n\nApproved by the owner on 7 December 2026\n') => { fs.writeFileSync(TERMS, text); process.env.WK_ENGINE_TERMS = TERMS; };
const liveSince = t => { fs.mkdirSync(E.engineDir(), { recursive: true }); fs.writeFileSync(E.liveFile(), JSON.stringify({ mode: 'live', since: iso(t), by: 'owner' }) + '\n'); };
// a made-up process list: this test process plays the owner's window
const TABLE = new Map([[1, { pid: 1, ppid: 0, start: 'Sun Dec 6 01:55:20 2026', comm: '/sbin/launchd' }], [process.pid, { pid: process.pid, ppid: 1, start: 'Mon Dec 7 08:00:00 2026', comm: 'claude' }]]);
// a running engine's state, written as the engine's start writes it
const engine = (now, more = {}) => {
  const s = { ...E.newState({ now, cfg: S.loadConfig(), ownerPid: process.pid, table: TABLE, pid: process.pid }), ...more };
  fs.mkdirSync(E.engineDir(), { recursive: true }); fs.writeFileSync(E.stateFile(), JSON.stringify(s)); return s;
};
const state = () => JSON.parse(fs.readFileSync(E.stateFile(), 'utf8'));
const log = () => { try { return fs.readFileSync(E.logFile(), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
const look = (now, more = {}) => E.look({ now, cfg: S.loadConfig(), table: TABLE, ...more });
const tick = (now, more = {}) => E.engineTick({ now, table: TABLE, ...more });
const near = (a, b, tol = 2000) => assert.ok(Math.abs(Date.parse(a) - b) <= tol, `${a} is not within ${tol} ms of ${iso(b)}`);
const CLOCK = '(?:[A-Z][a-z]{2} )?\\d\\d:\\d\\d';

// ---------------------------------------------------------------- the practice run
test('the practice run is the default: the engine logs "would start <order>" and starts nothing', { skip: WIN }, () => {
  const now = fresh(); reading(now);
  board(ORDER('o1'), ORDER('o2', { title: 'Fix the date filter', createdAt: '2026-12-07T01:00:00.000Z' }));
  const cfg = S.loadConfig(); assert.equal(cfg.engine.mode, 'practice', 'the shipped config'); assert.deepEqual(E.modeNow(cfg, now).mode, 'practice');
  const r = look(now);
  assert.equal(r.decision, 'would-start'); assert.equal(r.code, 'practice'); assert.equal(r.order.id, 'o1'); assert.equal(r.mode, 'practice');
  assert.match(r.reason, /^practice run: would start order o1: Build the export button on the reports page \(Sonnet; 30% of the week used with 50% of it gone\); the engine lists what it would start and starts nothing until "wk engine live"$/);
  assert.deepEqual(r.order, { id: 'o1', project: PROJ, area: 'other', title: TITLE, doneTest: 'test -f built.txt', size: 'S', kind: 'code', worker: 'claude', source: 'add' }, 'R4\'s contract');
  // the running engine: each order that could start is listed once, in order, and nothing starts
  engine(now);
  const t1 = tick(now);
  assert.equal(t1.decision, 'would-start'); assert.equal(t1.order.id, 'o1'); assert.equal(t1.job, null);
  assert.equal(E.statusLine(t1.state, now), 'practice run: would start order o1, Build the export button on the reports page');
  const t2 = tick(now + 1000); assert.equal(t2.decision, 'would-start'); assert.equal(t2.order.id, 'o2');
  const t3 = tick(now + 2000); assert.equal(t3.decision, 'hold'); assert.equal(t3.code, 'practice_listed');
  assert.match(t3.reason, /^practice run: every order that could start is on the would-start list already \(2\)$/);
  const s = state();
  assert.deepEqual(s.wouldStart.map(x => [x.id, x.title, x.size, x.model]), [['o1', TITLE, 'S', 'Sonnet'], ['o2', 'Fix the date filter', 'S', 'Sonnet']]);
  assert.equal(s.mode, 'practice'); assert.equal(s.currentJob, null); assert.equal(s.running, true); assert.equal(s.ticks, 3);
  assert.deepEqual(log().filter(l => l.ev === 'would-start').map(l => l.text), ['would start o1: Build the export button on the reports page', 'would start o2: Fix the date filter']);
  // nothing started: no job, no brief, no model call, and the board is as it was
  assert.deepEqual(jobIds(), []); assert.equal(fs.existsSync(path.join(WK, 'claude-briefs')), false); assert.deepEqual(calls(), []);
  assert.equal(lane('o1'), 'ready'); assert.equal(lane('o2'), 'ready');
});

test('the engine looks every engine.tickMin minutes (30), and the owner\'s config can change it', { skip: WIN }, () => {
  const now = fresh(); reading(now); engine(now);
  assert.equal(S.loadConfig().engine.tickMin, 30);
  let t = tick(now); assert.equal(Date.parse(t.nextLookAt) - now, 30 * MIN); assert.equal(t.state.lastTickAt, iso(now)); assert.equal(Date.parse(state().nextLookAt) - now, 30 * MIN);
  ownerCfg({ engine: { tickMin: 5 } });
  t = tick(now + 1000); assert.equal(Date.parse(t.nextLookAt) - (now + 1000), 5 * MIN);
});

test('no engine block in the config: nothing looks, and a running engine stops', { skip: WIN }, () => {
  const now = fresh(); reading(now); board(ORDER('o1'));
  const cfg = S.loadConfig(); delete cfg.engine;
  let r = E.look({ now, cfg, table: TABLE }); assert.equal(r.decision, 'hold'); assert.equal(r.code, 'off'); assert.match(r.reason, /^The week engine is off/);
  r = E.look({ now, cfg, table: TABLE, running: true, state: engine(now) }); assert.equal(r.decision, 'stop'); assert.equal(r.code, 'off');
});

// ---------------------------------------------------------------- the week against its line
test('ahead of the line: the engine holds, records nextStartAfter and says why', { skip: WIN }, () => {
  const now = fresh(), m = reading(now, { used: 0.60 }); board(ORDER('o1')); engine(now);
  const r = look(now);
  assert.equal(r.decision, 'hold'); assert.equal(r.code, 'ahead'); assert.equal(r.order, null);
  // the line reaches 57% (the 60% used, less the 3 points of slack) at this moment of the week
  near(r.nextStartAfter, m.end - WEEK + 0.57 * WEEK);
  assert.match(r.reason, new RegExp(`^ahead of the line: 60% of the week is used with 50% of it gone; next start after ${CLOCK}$`));
  const t = tick(now);
  assert.equal(t.state.decision, 'hold'); assert.equal(t.state.code, 'ahead'); assert.equal(t.state.nextStartAfter, r.nextStartAfter); assert.equal(t.state.reason, r.reason);
  assert.match(E.statusLine(t.state, now), new RegExp(`^ahead; next start after ${CLOCK}$`));
  // at that moment, with the same usage, the week is no longer ahead
  const later = Date.parse(r.nextStartAfter) + 1000;
  fs.writeFileSync(path.join(WK, 'steward', 'meter.json'), JSON.stringify({ ...m, fetchedAt: iso(later - MIN) }));
  assert.equal(look(later).decision, 'would-start');
});

test('the pace rule is paceDecision itself: ceiling 0.80 until the last 24 hours, then land at 0.98', { skip: WIN }, () => {
  const cases = [
    [{ used: 0.30, hoursLeft: 84 }, null], [{ used: 0.52, hoursLeft: 84 }, null], [{ used: 0.54, hoursLeft: 84 }, 'ahead'],
    [{ used: 0.79, hoursLeft: 30 }, null], [{ used: 0.80, hoursLeft: 30 }, 'ceiling'], [{ used: 0.81, hoursLeft: 30 }, 'ceiling'], [{ used: 0.81, hoursLeft: 25 }, 'ceiling'],
    [{ used: 0.90, hoursLeft: 6 }, null], [{ used: 0.97, hoursLeft: 2 }, null], [{ used: 0.98, hoursLeft: 6 }, 'landed'], [{ used: 0.99, hoursLeft: 23 }, 'landed'],
    [{ used: 0.30, hoursLeft: 84, fiveHour: 0.64 }, null], [{ used: 0.30, hoursLeft: 84, fiveHour: 0.65 }, 'five_hour'],
  ];
  for (const [opt, want] of cases) {
    const now = fresh(), m = reading(now, opt); board(ORDER('o1'));
    const cfg = S.loadConfig(), d = S.paceDecision({ cfg, win: S.weekWindow(cfg, now, m), used: m.utilization, fiveHour: S.fiveHourOf(m, now, cfg.pace.meterMaxAgeH * HOUR) });
    assert.equal(d.reason, want, `paceDecision for ${JSON.stringify(opt)}`);
    const r = look(now);
    if (want === null) { assert.equal(r.decision, 'would-start', JSON.stringify(opt) + ' ' + r.reason); continue; }
    assert.equal(r.decision, 'hold', JSON.stringify(opt)); assert.equal(r.code, want, JSON.stringify(opt));
    if (want === 'ceiling') { near(r.nextStartAfter, m.end - 24 * HOUR); assert.match(r.reason, new RegExp(`of the week is used, and the last 20% stay free for you until the last 24 hours; next start after ${CLOCK}$`)); }
    if (want === 'landed') { near(r.nextStartAfter, m.end); assert.match(r.reason, /^the week has landed at 9\d%; nothing more starts before the reset/); }
    if (want === 'five_hour') { near(r.nextStartAfter, m.fiveHour.resetsAt * 1000); assert.match(r.reason, /^the five-hour window is nearly full; next start after /); }
  }
  // the pace numbers are the config's own
  const p = S.loadConfig().pace; assert.deepEqual([p.ceiling, p.landTo, p.lastHours, p.aheadSlack, p.ownerActiveMin, p.meterFreshMin, p.meterMaxAgeH, p.fiveHourSlow, p.fiveHourHold], [0.80, 0.98, 24, 0.03, 10, 45, 12, 0.5, 0.65]);
});

// ---------------------------------------------------------------- the owner
test('the owner must have been idle 10 minutes: a fresh transcript in the fake ~/.claude/projects holds the engine', { skip: WIN }, () => {
  let now = fresh(); reading(now); board(ORDER('o1'));
  transcript('-Users-me-Projects-site/owner-1.jsonl', 2, now);
  const r = look(now);
  assert.equal(r.decision, 'hold'); assert.equal(r.code, 'owner_active'); near(r.nextStartAfter, now + 8 * MIN);
  assert.match(r.reason, /^you are at the Mac \(a Claude tab wrote 2 minutes ago\); the engine waits until you have been away 10 minutes$/);
  engine(now); assert.equal(E.statusLine(tick(now).state, now), 'waiting: you are at the Mac');
  now = fresh(); reading(now); board(ORDER('o1')); transcript('-Users-me-Projects-site/owner-1.jsonl', 9.5, now);
  assert.equal(look(now).code, 'owner_active');
  now = fresh(); reading(now); board(ORDER('o1')); transcript('-Users-me-Projects-site/owner-1.jsonl', 10.5, now);
  assert.equal(look(now).decision, 'would-start', 'idle from the tenth minute on');
});

test('a job\'s own transcript never reads as "the owner is working": it is skipped by the job record\'s session id', { skip: WIN }, () => {
  const now = fresh(); reading(now); board(ORDER('o1'));
  transcript('-Users-me-Projects-app/sess-job-1.jsonl', 1, now); transcript('-Users-me-Projects-app/sess-old-2.jsonl', 3, now); transcript('-Users-me-Projects-site/owner-1.jsonl', 25, now);
  assert.equal(look(now).code, 'owner_active', 'with no job record the transcripts count: nobody says they are a job\'s');
  const a = job(1, now, { session_id: 'sess-job-1', resume_session: 'sess-old-2' });
  let r = look(now); assert.equal(r.decision, 'would-start', r.reason);
  // the session of a job that came from somewhere else is skipped too (every job's, not only the engine's)
  fs.rmSync(path.join(WK, 'claude-work', a), { recursive: true }); job(2, now, { from: 'gemini', order: null, session_id: 'sess-job-1' }); job(3, now, { from: null, order: null, session_id: 'sess-old-2' });
  assert.equal(look(now).decision, 'would-start');
  // and the owner's own fresh tab still holds
  transcript('-Users-me-Projects-site/owner-2.jsonl', 4, now);
  r = look(now); assert.equal(r.code, 'owner_active'); assert.match(r.reason, /wrote 4 minutes ago/);
});

test('the owner\'s own agents at work hold the engine (CP A4); a job\'s agents do not', { skip: WIN }, () => {
  let now = fresh(); reading(now); board(ORDER('o1'));
  transcript('-Users-me-Projects-site/owner-1.jsonl', 40, now); transcript('-Users-me-Projects-site/owner-1/subagents/agent-a1.jsonl', 3, now);
  let r = look(now);
  assert.equal(r.decision, 'hold'); assert.equal(r.code, 'owner_agents'); near(r.nextStartAfter, now + 7 * MIN);
  assert.match(r.reason, /^your own agents are at work \(one wrote 3 minutes ago\); the engine waits until they have been quiet 10 minutes$/);
  // a workflow's agents lie deeper
  now = fresh(); reading(now); board(ORDER('o1'));
  transcript('-Users-me-Projects-site/owner-1/subagents/workflows/wf_1/agent-b2.jsonl', 1, now);
  assert.equal(look(now).code, 'owner_agents');
  // quiet for 10 minutes: free; and the agents of a job's own session never count
  now = fresh(); reading(now); board(ORDER('o1'));
  transcript('-Users-me-Projects-site/owner-1/subagents/agent-a1.jsonl', 11, now); transcript('-Users-me-Projects-app/sess-job-1/subagents/agent-c3.jsonl', 1, now);
  assert.equal(look(now).code, 'owner_agents', 'nobody says yet that sess-job-1 is a job\'s');
  job(1, now, { session_id: 'sess-job-1' });
  assert.equal(look(now).decision, 'would-start');
  assert.deepEqual(E.agentsAtWork(S.loadConfig(), now, new Set(['sess-job-1'])).active, false); assert.equal(E.agentsAtWork(S.loadConfig(), now).active, true);
});

// ---------------------------------------------------------------- nothing else at work (CP A4)
test('one piece of work at a time: a running Claude job or a taken Gemini task holds the engine', { skip: WIN }, () => {
  let now = fresh(); reading(now); board(ORDER('o1'));
  const j = job(1, now, { status: 'running', from: 'gemini', order: null, created_at: iso(now - 5 * MIN), finished_at: null, runner_pid: process.pid });
  let r = look(now); assert.equal(r.decision, 'hold'); assert.equal(r.code, 'job_running'); assert.equal(r.reason, `a Claude job is running (${j}); one piece of work at a time`);
  // a job whose runner is gone is not at work (wk-claude's own rule settles it as stopped)
  const dead = helper(); dead.kill('SIGKILL');
  now = fresh(); reading(now); board(ORDER('o1')); job(1, now, { status: 'running', created_at: iso(now - 5 * MIN), finished_at: null, runner_pid: 2 ** 22 + 12345 });
  assert.equal(look(now).decision, 'would-start');
  // a Gemini task that is taken, with a sign of life in the last 45 minutes
  const task = (id, more, agoMin = 0) => { const d = path.join(WK, 'tasks', id), f = path.join(d, 'meta.json'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(f, JSON.stringify({ id, status: 'taken', title: 'A task', ...more })); const t = new Date(now - agoMin * MIN); fs.utimesSync(f, t, t); };
  now = fresh(); reading(now); board(ORDER('o1')); task('20261207-090000-stories-page', { taken_at: iso(now - 5 * MIN) }, 5);
  r = look(now); assert.equal(r.decision, 'hold'); assert.equal(r.code, 'gemini_task'); assert.equal(r.reason, 'Gemini has a task taken (20261207-090000-stories-page); one piece of work at a time');
  now = fresh(); reading(now); board(ORDER('o1')); task('20261207-090000-stories-page', { taken_at: iso(now - 120 * MIN) }, 120);
  assert.equal(look(now).decision, 'would-start', 'a taken task with no sign of life for 45 minutes no longer counts');
  now = fresh(); reading(now); board(ORDER('o1')); task('20261207-090000-stories-page', { status: 'queued' }); task('20261207-091500-done-one', { status: 'merged', taken_at: iso(now - MIN) });
  assert.equal(look(now).decision, 'would-start', 'a queued or finished task is not at work');
});

test('the area\'s nx lock must be free: an order whose area another tab holds waits, and the next free one goes', { skip: WIN }, () => {
  const now = fresh(); reading(now); board(ORDER('o1'));
  process.env.WK_ORCHESTRATION = ORCH; fs.mkdirSync(path.join(ORCH, 'locks'), { recursive: true });
  fs.writeFileSync(path.join(ORCH, 'locks', 'other'), `${process.pid}|P2-999 another tab|2026-12-07 09:00\n`);
  let r = look(now);
  assert.equal(r.decision, 'hold'); assert.equal(r.code, 'area_locked'); assert.equal(r.reason, 'order o1 waits: the other area is held by P2-999 another tab');
  board(ORDER('o1'), ORDER('o2', { area: 'site', areas: ['site'], title: 'Fix the date filter', createdAt: '2026-12-07T01:00:00.000Z' }));
  r = look(now); assert.equal(r.decision, 'would-start'); assert.equal(r.order.id, 'o2', 'the site area is free');
  // a lock whose holder is gone is free, and so is no lock at all
  board(ORDER('o1')); fs.writeFileSync(path.join(ORCH, 'locks', 'other'), `${2 ** 22 + 12345}|P2-998 a closed tab|2026-12-07 09:00\n`);
  r = look(now); assert.equal(r.decision, 'would-start'); assert.equal(r.order.id, 'o1');
  fs.rmSync(path.join(ORCH, 'locks', 'other')); assert.equal(look(now).order.id, 'o1');
});

// ---------------------------------------------------------------- the usage reading
test('the usage reading must be fresh, or the order small: on a reading older than 45 minutes only S orders start', { skip: WIN }, () => {
  let now = fresh(); reading(now, { ageMin: 50 }); board(ORDER('o1', { size: 'M' }));
  let r = look(now);
  assert.equal(r.decision, 'hold'); assert.equal(r.code, 'size_wait');
  assert.equal(r.reason, 'the usage reading is 50 minutes old, so only small orders start; 1 larger order waits for a fresh reading (a Claude tab you open gives one)');
  board(ORDER('o1', { size: 'M' }), ORDER('o2', { size: 'L', createdAt: '2026-12-07T01:00:00.000Z' }), ORDER('o3', { size: 'S', title: 'Fix the date filter', createdAt: '2026-12-07T02:00:00.000Z' }));
  r = look(now); assert.equal(r.decision, 'would-start'); assert.equal(r.order.id, 'o3', 'the small order goes, past the two larger ones');
  board(ORDER('o1', { size: 'M' }), ORDER('o2', { size: 'L', createdAt: '2026-12-07T01:00:00.000Z' }));
  assert.match(look(now).reason, /2 larger orders wait for a fresh reading/);
  // a fresh reading: every size
  now = fresh(); reading(now, { ageMin: 44 }); board(ORDER('o1', { size: 'M' }));
  assert.equal(look(now).order.id, 'o1');
  now = fresh(); reading(now, { ageMin: 44 }); board(ORDER('o1', { size: 'L' }));
  assert.equal(look(now).order.id, 'o1');
  assert.deepEqual(S.loadConfig().engine.smallSizes, ['S']);
});

test('no usable usage reading: nothing starts blind, and no model is asked for one', { skip: WIN }, () => {
  const no = (now, what) => { const r = look(now); assert.equal(r.decision, 'hold', what); assert.equal(r.code, 'no_reading', what); assert.match(r.reason, /^there is no usable usage reading \(none yet, or the last is older than 12 hours\); the engine starts nothing blind and asks no model for one\. A Claude tab you open refreshes it$/); assert.equal(r.nextStartAfter, null); };
  let now = fresh(); board(ORDER('o1')); no(now, 'no reading at all');
  now = fresh(); board(ORDER('o1')); reading(now, { ageMin: 13 * 60 }); no(now, 'a reading 13 hours old');
  now = fresh(); board(ORDER('o1')); reading(now, { hoursLeft: -1 }); no(now, 'a reading of a week that has ended');
  now = fresh(); board(ORDER('o1')); fs.mkdirSync(path.join(WK, 'steward'), { recursive: true }); fs.writeFileSync(path.join(WK, 'steward', 'meter.json'), '{ not json'); no(now, 'an unreadable reading');
  now = fresh(); board(ORDER('o1', { size: 'S' })); reading(now, { ageMin: 11 * 60 });
  assert.equal(look(now).decision, 'would-start', 'an old but usable reading still starts a small order');
  assert.deepEqual(calls(), [], 'no look called a model');
});

// ---------------------------------------------------------------- which model, and the last 24 hours
test('Sonnet while its week has room, then Haiku; read and quick work on Haiku; hard work waits; neither: nothing starts', { skip: WIN }, () => {
  const now = Date.now(), at = (u, left = 80) => ({ utilization: u, resetsAt: Math.round((now + left * HOUR) / 1000) });
  const m = (windows, limit = 0.8, kind) => E.modelFor({ windows }, limit, now, null, kind);
  assert.deepEqual(m({ seven_day_sonnet: at(0.2), seven_day_haiku: at(0.1) }), { name: 'Sonnet', set: null, why: 'Sonnet has room' });
  assert.equal(m({ seven_day_sonnet: at(0.79) }).name, 'Sonnet');
  assert.deepEqual(m({ seven_day_sonnet: at(0.8), seven_day_haiku: at(0.1) }), { name: 'Haiku', set: 'haiku', why: 'Sonnet\'s week is at 80%, so Haiku' });
  assert.equal(m({ seven_day_sonnet: at(0.95) }).name, 'Haiku', 'no Haiku window in the reading: Haiku has room');
  assert.equal(E.modelFor({ windows: { seven_day_sonnet: at(0.95) } }, 0.8, now, { ...MC.config(), work_fallback: ['claude-haiku-5-5'], work: ['sonnet'] }).set, 'claude-haiku-5-5', 'the fall-back model is the model config\'s own');
  assert.equal(m({ seven_day_sonnet: at(0.85) }, 0.98).name, 'Sonnet', 'in the last 24 hours the limit is 0.98');
  assert.deepEqual(m({ seven_day_sonnet: at(0.9), seven_day_haiku: at(0.85) }), { name: null, set: null, why: 'Sonnet\'s week is at 90% and Haiku\'s week is at 85%, at the limit of 80%' });
  assert.equal(m({ seven_day_sonnet: at(0.95, -1) }).name, 'Sonnet', 'a Sonnet window that has reset is empty again');
  for (const x of [null, {}, { windows: null }, { windows: {} }]) assert.equal(E.modelFor(x, 0.8, now).name, 'Sonnet', 'no window in the reading: wk-claude\'s own order, Sonnet first');
  // by the kind of work: never Opus or Fable as the model a piece of work starts on
  const free = { seven_day_sonnet: at(0.2), seven_day_haiku: at(0.1) };
  for (const k of ['read', 'quick']) assert.equal(m(free, 0.8, k).name, 'Haiku', k);
  for (const k of ['code', 'ui', 'plan', 'work', 'hard', 'review', 'legal']) assert.equal(m(free, 0.8, k).name, 'Sonnet', k);
  assert.equal(m({ seven_day_haiku: at(0.9) }, 0.8, 'read').name, 'Sonnet', 'Haiku full: Sonnet reads');
  for (const k of ['hard', 'review', 'legal']) assert.deepEqual(m({ seven_day_sonnet: at(0.9) }, 0.8, k), { name: null, set: null, why: 'Sonnet\'s week is at 90%, at the limit of 80%' }, `${k}: never handed down to Haiku`);
  // through a look
  let t = fresh(); reading(t, { sonnet: 0.20 }); board(ORDER('o1'));
  let r = look(t); assert.equal(r.model.name, 'Sonnet'); assert.equal(r.model.set, null); assert.match(r.reason, /\(Sonnet; /);
  t = fresh(); reading(t, { sonnet: 0.85 }); board(ORDER('o1'));
  r = look(t); assert.equal(r.decision, 'would-start'); assert.equal(r.model.name, 'Haiku'); assert.equal(r.model.set, 'haiku'); assert.match(r.reason, /\(Haiku; /);
  t = fresh(); reading(t, { sonnet: 0.90, haiku: 0.85 }); board(ORDER('o1'));
  r = look(t); assert.equal(r.decision, 'hold'); assert.equal(r.code, 'models_full'); assert.match(r.reason, /at the limit of 80%/);
});

test('in the last 24 hours of the week only S and M orders start', { skip: WIN }, () => {
  let now = fresh(); reading(now, { used: 0.90, hoursLeft: 6, sonnet: 0.5 });
  board(ORDER('o1', { size: 'L' }), ORDER('o2', { size: 'M', title: 'Fix the date filter', createdAt: '2026-12-07T01:00:00.000Z' }));
  let r = look(now); assert.equal(r.decision, 'would-start'); assert.equal(r.order.id, 'o2', 'the M order goes, past the older L order');
  board(ORDER('o1', { size: 'L' }));
  r = look(now); assert.equal(r.decision, 'hold'); assert.equal(r.code, 'size_wait');
  assert.equal(r.reason, 'only S and M orders start in the last 24 hours of the week; 1 larger order waits for the new week');
  board(ORDER('o1', { size: 'S' })); assert.equal(look(now).order.id, 'o1');
  // 25 hours before the reset an L order still starts
  now = fresh(); reading(now, { used: 0.50, hoursLeft: 25 }); board(ORDER('o1', { size: 'L' }));
  assert.equal(look(now).order.id, 'o1');
  // on an old reading in the last 24 hours only S is left
  now = fresh(); reading(now, { used: 0.90, hoursLeft: 6, sonnet: 0.5, ageMin: 50 }); board(ORDER('o1', { size: 'M' }));
  assert.equal(look(now).code, 'size_wait');
  assert.deepEqual(S.loadConfig().engine.lastDaySizes, ['S', 'M']);
});

// ---------------------------------------------------------------- live and the ramp
test('live needs the owner\'s approval line in the terms register; without it the engine stays in the practice run', { skip: LIVE }, () => {
  const now = fresh(); reading(now); board(ORDER('o1'));
  ownerCfg({ engine: { mode: 'live' } }); process.env.WK_ENGINE_TERMS = TERMS;   // no such file yet
  let cfg = S.loadConfig(); assert.equal(cfg.engine.mode, 'live'); assert.equal(E.approved(), false);
  let md = E.modeNow(cfg, now); assert.equal(md.mode, 'practice'); assert.equal(md.live, null);
  assert.equal(md.why, 'live is switched on, but docs/TERMS-REGISTER.md has no approval line from the owner yet, so this is still the practice run');
  assert.equal(look(now).decision, 'would-start');
  // only a line that begins "Approved by the owner on " counts
  for (const text of ['# Terms register\n\nNot yet approved.\n', '  Approved by the owner on 7 December 2026\n', '> Approved by the owner on 7 December 2026\n', 'Not Approved by the owner on 7 December 2026\n', 'approved by the owner on 7 December 2026\n', 'Approved by the owner\n']) {
    approve(text); assert.equal(E.approved(), false, JSON.stringify(text)); assert.equal(E.modeNow(cfg, now).mode, 'practice');
  }
  approve(); assert.equal(E.approved(), true);
  md = E.modeNow(cfg, now); assert.equal(md.mode, 'live'); assert.equal(md.why, null);
  assert.deepEqual([md.live.step, md.live.steps, md.live.share], [1, 3, 0.25], 'live begins at the first step: a quarter of the day');
  const r = look(now); assert.equal(r.decision, 'start'); assert.equal(r.code, 'start'); assert.equal(r.mode, 'live'); assert.equal(r.order.id, 'o1');
  assert.equal(r.reason, 'behind the line (30% of the week used with 50% of it gone): order o1: Build the export button on the reports page, on Sonnet');
  // the live switch (live.json) wins over the config both ways, and still needs the line
  ownerCfg({}); cfg = S.loadConfig(); assert.equal(E.modeNow(cfg, now).mode, 'practice');
  liveSince(now); assert.equal(E.modeNow(cfg, now).mode, 'live');
  fs.rmSync(TERMS); assert.equal(E.modeNow(cfg, now).mode, 'practice', 'the line taken away: back to the practice run');
  assert.deepEqual(calls(), []); assert.deepEqual(jobIds(), [], 'a look starts nothing by itself');
});

test('live works a quarter, then half, then all of each day: one step up per day, on the pace.ramp values', { skip: LIVE }, () => {
  const now = fresh(); approve();
  const cfg = S.loadConfig(), at = h => { liveSince(now - h * HOUR); const l = E.modeNow(cfg, now).live; return [l.step, l.share]; };
  assert.deepEqual(cfg.pace.ramp, { shadow: 0.25, half: 0.5, full: 1 }, 'the steward\'s ramp values, reused');
  assert.deepEqual(at(0), [1, 0.25]); assert.deepEqual(at(23.9), [1, 0.25]); assert.deepEqual(at(24.1), [2, 0.5]); assert.deepEqual(at(47.9), [2, 0.5]);
  assert.deepEqual(at(48.1), [3, 1]); assert.deepEqual(at(500), [3, 1]);
  liveSince(now - 30 * HOUR); const l = E.modeNow(cfg, now).live;
  assert.equal(l.steps, 3); assert.equal(l.stepStart, now - 6 * HOUR); assert.equal(l.stepEnd, now + 18 * HOUR, 'the second step is the second day since the switch');
  // engine.stepHours sets the length of a step
  ownerCfg({ engine: { stepHours: 1 } }); liveSince(now - 61 * MIN); assert.equal(E.modeNow(S.loadConfig(), now).live.step, 2);
  // the steward's own phase is left as it is, and the engine writes no config
  assert.equal(S.loadConfig().pace.phase, 'shadow'); assert.equal(fs.readFileSync(path.join(WK, 'steward.json'), 'utf8'), JSON.stringify({ engine: { stepHours: 1 } }));
});

test('the ramp holds the engine once its own jobs have used the step\'s share of the day', { skip: LIVE }, () => {
  const setup = (hours, more = {}) => { const now = fresh(); approve(); reading(now); board(ORDER('o1')); liveSince(now - 10 * HOUR); job(1, now, { created_at: iso(now - 9 * HOUR), finished_at: iso(now - (9 - hours) * HOUR), ...more }); return now; };
  let now = setup(6.1);
  let r = look(now);
  assert.equal(r.decision, 'hold'); assert.equal(r.code, 'ramp'); near(r.nextStartAfter, now + 14 * HOUR);
  assert.match(r.reason, new RegExp(`^step 1 of 3: the engine works a quarter of each day for now, and that share is used; next start after ${CLOCK}$`));
  now = setup(5.9); assert.equal(look(now).decision, 'start', 'under a quarter of the day: the engine goes on');
  now = setup(8, { from: 'gemini', order: null }); assert.equal(look(now).decision, 'start', 'only the engine\'s own jobs count');
  // the second step allows half the day; the third all of it
  now = fresh(); approve(); reading(now); board(ORDER('o1')); liveSince(now - 34 * HOUR); job(1, now, { created_at: iso(now - 9.5 * HOUR), finished_at: iso(now - 2 * HOUR) });
  assert.equal(look(now).decision, 'start', '7.5 hours of the second day used, of 12');
  job(2, now, { created_at: iso(now - 30 * HOUR), finished_at: iso(now - 25 * HOUR) });
  assert.equal(look(now).decision, 'start', 'the day before does not count against today');
  job(3, now, { created_at: iso(now - 9.9 * HOUR), finished_at: iso(now - 5 * HOUR), order: 'o8' });
  assert.equal(look(now).code, 'ramp', '12.4 hours of the second day used');
  now = fresh(); approve(); reading(now); board(ORDER('o1')); liveSince(now - 60 * HOUR); job(1, now, { created_at: iso(now - 11 * HOUR), finished_at: iso(now - 0.5 * HOUR) });
  assert.equal(look(now).decision, 'start', 'the third step is the whole day');
});

test('a safety bypass sends the engine back to the practice run; live then begins again at the first step', { skip: LIVE }, () => {
  const now = fresh(); approve(); reading(now); board(ORDER('o1')); liveSince(now - 49 * HOUR);
  const cfg = S.loadConfig(); assert.equal(E.modeNow(cfg, now).live.step, 3); assert.equal(look(now).decision, 'start');
  assert.equal(E.safetyBypass('job 20261207-101500-export-button wrote outside its folder', { now }), 'job 20261207-101500-export-button wrote outside its folder');
  const md = E.modeNow(cfg, now); assert.equal(md.mode, 'practice');
  assert.equal(md.why, 'a safety bypass sent the engine back to the practice run (job 20261207-101500-export-button wrote outside its folder); "wk engine live" starts again at the first step');
  const sw = JSON.parse(fs.readFileSync(E.liveFile(), 'utf8')); assert.equal(sw.mode, 'practice'); assert.equal(sw.bypass, true); assert.equal(sw.since, iso(now));
  assert.deepEqual(log().filter(l => l.ev === 'safety-bypass').map(l => l.why), ['job 20261207-101500-export-button wrote outside its folder']);
  const r = look(now); assert.equal(r.decision, 'would-start'); assert.equal(r.mode, 'practice'); assert.match(r.reason, /a safety bypass sent the engine back to the practice run/);
  // the owner's next "live" (the command writes this) starts at step 1 again, whatever step was reached before
  liveSince(now + 1000); assert.deepEqual([E.modeNow(cfg, now + 2000).live.step, E.modeNow(cfg, now + 2000).live.share], [1, 0.25]);
});

test('a job record that does not match the order the engine sent is a safety bypass: back to practice, and that job is stopped', { skip: LIVE }, async () => {
  const cases = [[{ doneTest: { cmd: 'true' } }, /its done-test is not the one on the owner's board/], [{ order: 'o7' }, /it is recorded for order o7/], [{ from: 'gemini' }, /it is recorded as coming from gemini/],
    [{ project_real: path.join(HOME, 'Projects') }, /it runs in another folder/]];
  for (const [odd, why] of cases) {
    const now = fresh(); approve(); reading(now); board(ORDER('o1', { lane: 'working' })); liveSince(now - HOUR);
    const runner = helper();
    const j = job(1, now, { status: 'running', order: 'o1', doneTest: { cmd: 'test -f built.txt', code: null }, created_at: iso(now - 5 * MIN), finished_at: null, runner_pid: runner.pid, ...odd });
    engine(now, { currentJob: { id: j, order: 'o1', title: TITLE, project: PROJ, doneTest: 'test -f built.txt', model: 'Sonnet', startedAt: iso(now - 5 * MIN) } });
    const t = tick(now);
    assert.equal(t.state.mode, 'practice', String(why)); assert.match(t.state.modeWhy, /a safety bypass sent the engine back to the practice run/); assert.match(t.state.modeWhy, why);
    const lg = log(); assert.equal(lg.filter(l => l.ev === 'safety-bypass').length, 1); assert.match(lg.find(l => l.ev === 'safety-bypass').why, new RegExp(`^job ${j} does not match order o1: `));
    assert.equal(lg.filter(l => l.ev === 'job-stop' && l.job === j).length, 1, 'the job is asked to stop');
    assert.ok(await until(() => fs.existsSync(path.join(WK, 'claude-work', j, 'stop')), 15000), 'through wk-claude stop, which leaves its mark in the job folder');
    // one bypass per job, however many looks follow
    tick(now + 1000); assert.equal(log().filter(l => l.ev === 'safety-bypass').length, 1); assert.equal(log().filter(l => l.ev === 'job-stop').length, 1);
    // let the waiting `wk-claude stop` end: the record says stopped, and stays there for a few of its looks (one every 40 ms)
    fs.writeFileSync(path.join(WK, 'claude-work', j, 'meta.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(WK, 'claude-work', j, 'meta.json'), 'utf8')), status: 'stopped', finished_at: iso(Date.now()), runner_pid: null }));
    runner.kill('SIGKILL'); await sleep(400);
  }
  // a matching record is no bypass
  const now = fresh(); approve(); reading(now); board(ORDER('o1', { lane: 'working' })); liveSince(now - HOUR);
  const j = job(1, now, { status: 'running', order: 'o1', doneTest: { cmd: 'test -f built.txt', code: null }, created_at: iso(now - 5 * MIN), finished_at: null, runner_pid: process.pid });
  engine(now, { currentJob: { id: j, order: 'o1', title: TITLE, project: PROJ, doneTest: 'test -f built.txt', model: 'Sonnet', startedAt: iso(now - 5 * MIN) } });
  const t = tick(now);
  assert.equal(t.decision, 'working'); assert.equal(t.state.mode, 'live'); assert.equal(log().some(l => l.ev === 'safety-bypass' || l.ev === 'job-stop'), false);
  assert.equal(t.reason, `working on order o1: ${TITLE} (job ${j})`); assert.equal(E.statusLine(t.state, now), `working: order o1, ${TITLE}`);
});

// ---------------------------------------------------------------- wk-claude's brakes, read ahead
test('wk-claude\'s brakes are read in the look, so a start that would be refused costs nothing', { skip: LIVE }, () => {
  let now = fresh(); approve(); reading(now); board(ORDER('o1')); liveSince(now - 60 * HOUR);
  for (let i = 1; i <= 6; i++) job(i, now, { from: 'gemini', order: null, created_at: iso(now - (50 - i) * MIN), finished_at: iso(now - (49 - i) * MIN) });
  let r = look(now); assert.equal(r.decision, 'hold'); assert.equal(r.code, 'hourly'); near(r.nextStartAfter, now - 49 * MIN + HOUR);
  assert.match(r.reason, /^6 Claude jobs started in the last hour, and 6 an hour is the most; next start after /);
  now = fresh(); approve(); reading(now); board(ORDER('o1')); liveSince(now - 60 * HOUR);
  for (let i = 1; i <= 5; i++) job(i, now, { from: 'gemini', order: null, created_at: iso(now - (50 - i) * MIN), finished_at: iso(now - (49 - i) * MIN) });
  assert.equal(look(now).decision, 'start', 'five in the hour: the sixth may start');
  // three failed jobs in a row hold new starts for an hour
  now = fresh(); approve(); reading(now); board(ORDER('o1')); liveSince(now - 60 * HOUR);
  for (let i = 1; i <= 3; i++) job(i, now, { status: 'failed', created_at: iso(now - (200 - i * 10) * MIN), finished_at: iso(now - (40 - i * 10) * MIN) });   // the last ended 10 minutes ago
  r = look(now); assert.equal(r.decision, 'hold'); assert.equal(r.code, 'breaker'); near(r.nextStartAfter, now - 10 * MIN + HOUR);
  assert.match(r.reason, new RegExp(`^3 Claude jobs in a row failed, so new jobs wait until ${CLOCK}; then one job may try$`));
  assert.equal(look(now + 51 * MIN).decision === 'hold' && look(now + 51 * MIN).code === 'breaker', false, 'an hour after the last failure one job may try');
  job(4, now, { status: 'done', created_at: iso(now - 8 * MIN), finished_at: iso(now - 5 * MIN) });
  assert.equal(look(now).decision, 'start', 'a job that ended well clears the hold');
  // two failures in a row are not yet a hold
  now = fresh(); approve(); reading(now); board(ORDER('o1')); liveSince(now - 60 * HOUR);
  for (let i = 1; i <= 2; i++) job(i, now, { status: 'failed', created_at: iso(now - (200 - i * 10) * MIN), finished_at: iso(now - (40 - i * 10) * MIN) });
  assert.equal(look(now).decision, 'start');
});

// ---------------------------------------------------------------- the exits
test('the engine stops, recording stoppedReason, on the Stop switch, a closed window, the weekly reset and LOW_RAM', { skip: WIN }, () => {
  const stopped = (now, code, re, table = TABLE) => {
    const r = E.look({ now, cfg: S.loadConfig(), state: state(), running: true, table });
    assert.equal(r.decision, 'stop', code); assert.equal(r.code, code); assert.match(r.reason, re);
    const t = E.engineTick({ now, table });
    assert.equal(t.decision, 'stop', code); const s = state();
    assert.equal(s.running, false, code); assert.equal(s.pid, null); assert.equal(s.stoppedCode, code); assert.match(s.stoppedReason, re); assert.equal(s.stoppedAt, iso(now)); assert.equal(s.nextLookAt, null); assert.equal(s.decision, 'stop');
    const stops = log().filter(l => l.ev === 'stop'); assert.equal(stops.length, 1, code); assert.equal(stops[0].code, code); assert.match(stops[0].why, re);
    assert.equal(E.statusLine(s, now), 'stopped: press Start the week (in a Claude tab: /wk engine start)');
  };
  // the Stop switch
  let now = fresh(); reading(now); board(ORDER('o1')); engine(now);
  assert.equal(tick(now).decision, 'would-start', 'before: the engine runs');
  fs.writeFileSync(path.join(WK, 'KILL'), 'on\n'); stopped(now + 1000, 'stop_switch', /^the Stop switch is on$/);
  // the owner's process goes away: its row is gone from the process list, or another process has its number now
  now = fresh(); reading(now); board(ORDER('o1')); engine(now);
  stopped(now, 'owner_gone', new RegExp(`^the window that started the engine has closed \\(process ${process.pid} is gone\\)$`), new Map([[1, TABLE.get(1)]]));
  now = fresh(); reading(now); board(ORDER('o1')); engine(now);
  stopped(now, 'owner_gone', new RegExp(`^the window that started the engine has closed \\(another process has its number, ${process.pid}, now\\)$`), new Map([[1, TABLE.get(1)], [process.pid, { ...TABLE.get(process.pid), start: 'Mon Dec 7 09:30:00 2026' }]]));
  // the weekly reset: the week the engine was started for has ended
  now = fresh(); const m = reading(now, { hoursLeft: 2 }); board(ORDER('o1')); const s0 = engine(now);
  assert.equal(s0.weekEndsAt, iso(m.end)); assert.equal(s0.weekFrom, 'reading'); assert.equal(tick(now + HOUR).decision !== 'stop', true, 'an hour before the reset it runs');
  stopped(m.end, 'weekly_reset', /^the week has reset; the new week needs a new press$/);
  // ... also when a fresh reading already shows the new week before the old one's last second
  now = fresh(); reading(now, { hoursLeft: 2 }); board(ORDER('o1')); engine(now); reading(now + HOUR, { used: 0.01, hoursLeft: 167.5 });
  stopped(now + HOUR, 'weekly_reset', /^the week has reset/);
  // LOW_RAM beside a project on the board, or in the orchestration folder remote.json names
  now = fresh(); reading(now); board(ORDER('o1')); engine(now);
  fs.mkdirSync(path.join(PROJ, 'orchestration'), { recursive: true }); fs.writeFileSync(path.join(PROJ, 'orchestration', 'LOW_RAM'), '');
  stopped(now, 'low_ram', /^the Mac is low on memory \(LOW_RAM is set: .*orchestration.LOW_RAM\)$/);
  now = fresh(); reading(now); board(); engine(now);
  fs.mkdirSync(ORCH, { recursive: true }); fs.writeFileSync(path.join(ORCH, 'LOW_RAM'), ''); fs.writeFileSync(path.join(WK, 'remote.json'), JSON.stringify({ orchestration: ORCH }));
  stopped(now, 'low_ram', /^the Mac is low on memory \(LOW_RAM is set: /);
  assert.deepEqual(calls(), []);
});

test('a reading that moves the reset by minutes is no reset: the recorded week follows the reading', { skip: WIN }, () => {
  const now = fresh(), m = reading(now, { hoursLeft: 50 }); board(ORDER('o1')); engine(now);
  const m2 = reading(now + MIN, { hoursLeft: 50.2 });
  const t = tick(now + MIN); assert.notEqual(t.decision, 'stop'); assert.equal(t.state.weekEndsAt, iso(m2.end)); assert.notEqual(m2.end, m.end);
  // an engine started with no reading counts the week from the config's anchor until a reading comes
  const t0 = fresh(); board(ORDER('o1')); const s = engine(t0);
  assert.equal(s.weekFrom, 'anchor'); assert.ok(Date.parse(s.weekEndsAt) > t0 && Date.parse(s.weekEndsAt) <= t0 + WEEK);
  const m3 = reading(t0, { hoursLeft: 100 }); const t3 = tick(t0);
  assert.notEqual(t3.decision, 'stop', 'the first reading only sets the week\'s end'); assert.equal(t3.state.weekEndsAt, iso(m3.end)); assert.equal(t3.state.weekFrom, 'reading');
});

test('status lines in the owner\'s words', () => {
  const now = Date.parse('2026-12-07T10:00:00');
  assert.equal(E.statusLine(null, now), 'stopped: press Start the week (in a Claude tab: /wk engine start)');
  assert.equal(E.statusLine({ running: false, decision: 'hold', reason: 'x' }, now), 'stopped: press Start the week (in a Claude tab: /wk engine start)');
  assert.equal(E.statusLine({ running: true, decision: null }, now), 'starting: the first look is on its way');
  assert.equal(E.statusLine({ running: true, decision: 'working', currentJob: { id: 'j', order: 'o3', title: 'Fix the date filter' } }, now), 'working: order o3, Fix the date filter');
  assert.equal(E.statusLine({ running: true, decision: 'hold', code: 'owner_active', reason: 'you are at the Mac (a Claude tab wrote 2 minutes ago); ...' }, now), 'waiting: you are at the Mac');
  assert.equal(E.statusLine({ running: true, decision: 'hold', code: 'ahead', reason: 'ahead of the line', nextStartAfter: new Date(2026, 11, 7, 18, 0).toISOString() }, now), 'ahead; next start after 18:00');
  assert.equal(E.statusLine({ running: true, decision: 'hold', code: 'ahead', reason: 'ahead of the line', nextStartAfter: new Date(2026, 11, 8, 18, 0).toISOString() }, now), 'ahead; next start after Tue 18:00');
  assert.equal(E.statusLine({ running: true, decision: 'hold', code: 'no_order', reason: 'no order is ready on the board (an order needs a done-test and a free area)' }, now), 'waiting: no order is ready on the board (an order needs a done-test and a free area)');
  assert.equal(E.clock(new Date(2026, 11, 7, 9, 5).getTime(), now), '09:05'); assert.equal(E.clock(new Date(2026, 11, 9, 0, 0).getTime(), now), 'Wed 00:00');
});

// ---------------------------------------------------------------- zero tokens, and exactly one job
test('a held engine calls no model: 100 held ticks, 0 calls of the fake claude; the first free tick starts exactly one job', { skip: LIVE }, async () => {
  const t0 = fresh(); approve(); liveSince(t0 - 60 * HOUR); process.env.FAKE_TOUCH = 'built.txt';
  board(ORDER('o1'), ORDER('o2', { title: 'Fix the date filter', createdAt: '2026-12-07T01:00:00.000Z' }));
  reading(t0); engine(t0);
  const lockFile = path.join(ORCH, 'locks', 'other'), ownerFile = path.join(PROJECTS, '-Users-me-Projects-site', 'owner-1.jsonl'), agentFile = path.join(PROJECTS, '-Users-me-Projects-site', 'owner-1', 'subagents', 'agent-a1.jsonl');
  // four kinds of hold, 25 ticks each: ahead of the line; the owner at the Mac; the owner's agents at work; the area locked
  const holds = [
    ['ahead', now => reading(now, { used: 0.70 }), now => reading(now)],
    ['owner_active', now => transcript('-Users-me-Projects-site/owner-1.jsonl', 1, now), () => fs.rmSync(ownerFile)],
    ['owner_agents', now => transcript('-Users-me-Projects-site/owner-1/subagents/agent-a1.jsonl', 1, now), () => fs.rmSync(agentFile)],
    ['area_locked', () => { process.env.WK_ORCHESTRATION = ORCH; fs.mkdirSync(path.dirname(lockFile), { recursive: true }); fs.writeFileSync(lockFile, `${process.pid}|P2-999 another tab|2026-12-07 09:00\n`); }, () => { fs.rmSync(lockFile); delete process.env.WK_ORCHESTRATION; }],
  ];
  let n = 0;
  for (const [code, on, off] of holds) {
    on(Date.now());
    for (let i = 0; i < 25; i++) { const t = tick(Date.now()); n++; assert.equal(t.decision, 'hold', `${code} ${i}: ${t.reason}`); assert.equal(t.code, code); assert.equal(t.job, null); }
    off(Date.now());
  }
  assert.equal(n, 100); assert.equal(state().ticks, 100); assert.equal(state().running, true);
  assert.deepEqual(calls(), [], 'the fake claude recorded 0 calls across 100 held ticks');
  assert.deepEqual(jobIds(), [], 'no job was made'); assert.equal(fs.existsSync(path.join(WK, 'claude-briefs')), false, 'no brief was written');
  assert.equal(fs.existsSync(path.join(WK, 'ledger.jsonl')), false, 'nothing was spent'); assert.equal(lane('o1'), 'ready'); assert.equal(lane('o2'), 'ready');
  assert.equal(state().currentJob, null); assert.equal(log().some(l => l.ev === 'job-start'), false);
  // the holds are gone: the next tick starts one job, and only one (its fake Claude works until the gate file is there)
  process.env.FAKE_GATE = GATE;
  const t = tick(Date.now());
  assert.equal(t.decision, 'start', t.reason); assert.match(t.job, C.ID_RE); assert.deepEqual(realJobs(), [t.job]);
  assert.match(t.reason, new RegExp(`^started order o1: ${TITLE} \\(job ${t.job}, on Sonnet\\)$`));
  const m = C.view(t.job);
  assert.equal(m.from, 'engine'); assert.equal(m.order, 'o1'); assert.equal(m.doneTest.cmd, 'test -f built.txt', 'the done-test is the board\'s own'); assert.equal(m.project_real, PROJ);
  const row = rows().find(o => o.id === 'o1'); assert.equal(row.lane, 'working'); assert.equal(row.job, t.job); assert.equal(lane('o2'), 'ready');
  const s = state(); assert.equal(s.currentJob.id, t.job); assert.equal(s.currentJob.order, 'o1'); assert.equal(s.currentJob.model, 'Sonnet'); assert.equal(s.decision, 'start');
  assert.match(fs.readFileSync(path.join(WK, 'claude-briefs', 'engine-o1.md'), 'utf8'), /^# Order o1: Build the export button on the reports page\n/);
  // while that job runs, the next ticks start nothing more
  for (let i = 0; i < 5; i++) { const w = tick(Date.now()); assert.equal(w.decision, 'working', w.reason); assert.equal(w.job, t.job); assert.equal(w.code, 'working'); }
  assert.ok(['queued', 'running'].includes(C.view(t.job).status), 'the job has not ended: it waits for the gate');
  assert.deepEqual(realJobs(), [t.job], 'exactly one job');
  assert.equal(E.statusLine(state()), `working: order o1, ${TITLE}`);
  // the job ends with its done-test passed: the board takes the result, and the next tick starts the next order
  fs.writeFileSync(GATE, '');
  assert.ok(await until(() => ['done', 'failed', 'stopped'].includes(C.view(t.job).status)), 'the job ends');
  assert.equal(C.view(t.job).status, 'done'); assert.equal(C.view(t.job).doneTest.code, 0);
  const t2 = tick(Date.now());
  const closed = rows().find(o => o.id === 'o1');
  assert.equal(closed.lane, 'done', 'the board\'s own rule: a job that passed its done-test closes the order'); assert.equal(closed.proof, `The done-test passed (exit 0) in job ${t.job}: test -f built.txt`);
  assert.equal(t2.decision, 'start', t2.reason); assert.equal(t2.order.id, 'o2');
  assert.deepEqual(log().filter(l => l.ev === 'job-start' || l.ev === 'job-end').map(l => [l.ev, l.order, l.status ?? null, l.testCode ?? null]), [['job-start', 'o1', null, null], ['job-end', 'o1', 'done', 0], ['job-start', 'o2', null, null]]);
  assert.equal(state().lastJob.id, t.job); assert.equal(state().lastJob.status, 'done');
  assert.ok(await until(() => ['done', 'failed', 'stopped'].includes(C.view(t2.job).status)), 'the second job ends');
  const t3 = tick(Date.now()); assert.equal(t3.decision, 'hold'); assert.equal(t3.code, 'no_order'); assert.equal(lane('o2'), 'done');
  assert.equal(realJobs().length, 2); assert.equal(calls().length, 2, 'two orders, two calls of the fake claude');
  // each job ran inside wk-claude: Sonnet first, and marked as a job, so the engine's own guard (and R1's) can see it
  for (const c of calls()) { assert.ok(c.argv.includes('-p')); assert.match(c.env.WK_CLAUDE_JOB || '', C.ID_RE); assert.equal(c.cwd, PROJ); }
  assert.equal(calls()[0].model, 'sonnet');
});

test('when Sonnet\'s week is full the job runs on Haiku at medium effort', { skip: LIVE }, async () => {
  const now = fresh(); approve(); liveSince(now - 60 * HOUR); process.env.FAKE_TOUCH = 'built.txt';
  board(ORDER('o1')); reading(now, { sonnet: 0.85 }); engine(now);
  const t = tick(now);
  assert.equal(t.decision, 'start', t.reason); assert.match(t.reason, /on Haiku\)$/); assert.equal(t.state.currentJob.model, 'Haiku'); assert.equal(t.state.model, 'Haiku');
  assert.ok(await until(() => ['done', 'failed', 'stopped'].includes(C.view(t.job).status)), 'the job ends');
  const c = calls(); assert.equal(c.length, 1);
  assert.equal(c[0].model, 'haiku'); assert.equal(c[0].argv[c[0].argv.indexOf('--effort') + 1], 'medium');
  assert.equal(process.env.WK_CLAUDE_MODEL, undefined, 'the choice is handed to that one job only');
});

test('an order wk-claude refuses is not tried again for six hours, and the next order goes', { skip: LIVE }, async () => {
  const now = fresh(); approve(); liveSince(now - 60 * HOUR); process.env.FAKE_TOUCH = 'built.txt';
  // o1's project folder is gone: wk-claude refuses the order (exit 2), with its own words
  board(ORDER('o1', { project: path.join(HOME, 'Projects', 'gone') }), ORDER('o2', { title: 'Fix the date filter', createdAt: '2026-12-07T01:00:00.000Z' }));
  reading(now); engine(now);
  const t = tick(now);
  assert.equal(t.decision, 'hold'); assert.equal(t.code, 'refused'); assert.match(t.reason, /^wk-claude refused order o1: /); assert.equal(t.job, null);
  const s = state(); assert.ok(s.refused.o1); near(s.refused.o1.until, now + 6 * HOUR); assert.equal(lane('o1'), 'ready');
  assert.deepEqual(log().filter(l => l.ev === 'refused').map(l => l.order), ['o1']);
  const t2 = tick(now + 1000);
  assert.equal(t2.decision, 'start', t2.reason); assert.equal(t2.order.id, 'o2');
  assert.ok(await until(() => ['done', 'failed', 'stopped'].includes(C.view(t2.job).status)), 'the job ends');
  assert.equal(calls().length, 1);
});

test('a job that ends while a look runs: its end is recorded first, and only then does the next order start', { skip: LIVE }, async () => {
  const now = fresh(); approve(); reading(now); liveSince(now - 60 * HOUR); process.env.FAKE_TOUCH = 'built.txt';
  const runner = helper();
  const j = job(1, now, { status: 'running', order: 'o1', doneTest: { cmd: 'test -f built.txt', code: null }, created_at: iso(now - 5 * MIN), finished_at: null, runner_pid: runner.pid });
  board(ORDER('o1', { lane: 'working', job: j, jobs: [{ id: j, code: null, at: iso(now - 5 * MIN) }] }), ORDER('o2', { title: 'Fix the date filter', createdAt: '2026-12-07T01:00:00.000Z' }));
  engine(now, { currentJob: { id: j, order: 'o1', title: TITLE, project: PROJ, doneTest: 'test -f built.txt', model: 'Sonnet', startedAt: iso(now - 5 * MIN) } });
  // a look reads the process list after the engine has looked after its job: the job ends at that very moment, done-test passed
  const meta = path.join(WK, 'claude-work', j, 'meta.json'); let reads = 0;
  class EndsNow extends Map {
    get(k) {
      if (!reads++) fs.writeFileSync(meta, JSON.stringify({ ...JSON.parse(fs.readFileSync(meta, 'utf8')), status: 'done', finished_at: iso(Date.now()), runner_pid: null, doneTest: { cmd: 'test -f built.txt', code: 0 } }));
      return super.get(k);
    }
  }
  const t = E.engineTick({ now, table: new EndsNow(TABLE) });
  assert.ok(reads >= 1, 'the look read the process list');
  assert.equal(t.decision, 'start', t.reason); assert.equal(t.order.id, 'o2'); assert.match(t.job, C.ID_RE); assert.notEqual(t.job, j);
  assert.deepEqual(log().filter(l => l.ev === 'job-start' || l.ev === 'job-end').map(l => [l.ev, l.job, l.order, l.status ?? null, l.testCode ?? null]),
    [['job-end', j, 'o1', 'done', 0], ['job-start', t.job, 'o2', null, null]], 'the ended job is recorded, and before the next start');
  const s = state(); assert.equal(s.lastJob.id, j); assert.equal(s.lastJob.order, 'o1'); assert.equal(s.lastJob.status, 'done'); assert.equal(s.currentJob.id, t.job); assert.equal(s.currentJob.order, 'o2');
  assert.equal(lane('o1'), 'done', 'the board has the result of the ended job'); assert.equal(lane('o2'), 'working'); assert.deepEqual(realJobs(), [t.job], 'one job started');
  runner.kill('SIGKILL'); await allDone();
});

// ---------------------------------------------------------------- the waiting Watchkeeper tasks (20 Dec 2026): a look every 30 minutes, no tokens while nothing may start
const WK_TASK = path.join(ROOT, 'bin', 'wk-task.mjs');
const runTask = (...a) => spawnSync(process.execPath, [WK_TASK, ...a], { encoding: 'utf8', cwd: HOME, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' }, timeout: 60000 });
function repo() {
  const git = (...a) => { const r = spawnSync('git', ['-C', PROJ, ...a], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } }); assert.equal(r.status, 0, r.stderr); };
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@example.invalid'); git('config', 'user.name', 'T'); git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(PROJ, 'a.txt'), 'a\n'); git('add', '.'); git('commit', '-q', '-m', 'init');
}
const taskIds = () => { try { return fs.readdirSync(path.join(WK, 'tasks')).filter(x => fs.existsSync(path.join(WK, 'tasks', x, 'meta.json'))).sort(); } catch { return []; } };
const taskOf = id => JSON.parse(fs.readFileSync(path.join(WK, 'tasks', id, 'meta.json'), 'utf8'));
const queueTask = (title = 'Write the built file', more = []) => {
  const had = taskIds(), r = runTask('add', '--repo', PROJ, '--title', title, '--kind', 'code', '--minutes', '60', '--allow', 'built.txt', '--from', 'owner', '--text', 'Write built.txt.', ...more);
  assert.equal(r.status, 0, r.stdout + r.stderr); return taskIds().find(x => !had.includes(x));
};
test('a waiting task costs no tokens while it may not start: the Stop switch, low memory, the owner at work, a job or task at work, the pace, the five-hour window, or nothing waiting', { skip: LIVE }, () => {
  const t0 = fresh(); approve(); liveSince(t0 - 60 * HOUR); repo(); board(); reading(t0);
  const held = (code, want, on, off) => {
    engine(Date.now()); on(Date.now());
    for (let i = 0; i < 5; i++) { const t = tick(Date.now()); assert.equal(t.decision, want, `${code}: ${t.reason}`); assert.equal(t.code, code, t.reason); assert.equal(t.job, null); if (want === 'stop') engine(Date.now()); }
    off(Date.now());
  };
  held('no_order', 'hold', () => {}, () => {});   // nothing waits
  const id = queueTask(), kill = path.join(WK, 'KILL'), low = path.join(ORCH, 'LOW_RAM');
  held('stop_switch', 'stop', () => fs.writeFileSync(kill, ''), () => fs.rmSync(kill));
  held('low_ram', 'stop', () => { fs.writeFileSync(path.join(WK, 'remote.json'), JSON.stringify({ orchestration: ORCH })); fs.mkdirSync(ORCH, { recursive: true }); fs.writeFileSync(low, ''); }, () => { fs.rmSync(low); fs.rmSync(path.join(WK, 'remote.json')); });
  held('owner_active', 'hold', now => transcript('-Users-me-Projects-site/owner-1.jsonl', 1, now), () => fs.rmSync(path.join(PROJECTS, '-Users-me-Projects-site'), { recursive: true }));
  const runner = helper();   // another Claude job, at work in a process of its own
  let j; held('job_running', 'hold', now => { j = job(1, now, { status: 'running', from: 'claude', order: null, finished_at: null, created_at: iso(now - 5 * MIN), runner_pid: runner.pid }); }, () => { runner.kill('SIGKILL'); fs.rmSync(path.join(WK, 'claude-work', j), { recursive: true }); });
  held('ahead', 'hold', now => reading(now, { used: 0.70 }), now => reading(now));
  held('five_hour', 'hold', now => reading(now, { fiveHour: 0.66 }), now => reading(now));
  held('size_wait', 'hold', now => reading(now, { fiveHour: 0.55 }), now => reading(now));   // half of the window used: an hour's work waits, small work may start
  held('no_reading', 'hold', () => fs.rmSync(path.join(WK, 'steward', 'meter.json')), now => reading(now));
  held('task_wait', 'hold', () => assert.equal(runTask('hold', id).status, 0), () => assert.equal(runTask('release', id).status, 0));
  const other = queueTask('Another file'); assert.equal(runTask('take', '--id', other).status, 0);   // Gemini has one
  held('gemini_task', 'hold', () => {}, () => assert.equal(runTask('discard', other).status, 0));
  assert.deepEqual(calls(), [], 'not one call of the fake claude'); assert.deepEqual(realJobs(), [], 'and no job'); assert.equal(taskOf(id).status, 'queued');
  assert.equal(fs.existsSync(path.join(WK, 'ledger.jsonl')), false, 'nothing was spent');
});
test('practice lists the waiting task and takes nothing; live starts it in one new chat, then looks again in 30 minutes', { skip: LIVE }, async () => {
  const t0 = fresh(); repo(); board(); reading(t0); engine(t0); const id = queueTask();
  let t = tick(Date.now()); assert.equal(t.decision, 'would-start', t.reason); assert.equal(t.order.id, id); assert.equal(t.order.task, true); assert.match(t.reason, /would start task .*Sonnet/);
  assert.deepEqual(calls(), []); assert.equal(taskOf(id).status, 'queued');
  approve(); liveSince(Date.now() - 60 * HOUR); engine(Date.now()); process.env.FAKE_TOUCH = 'built.txt'; process.env.FAKE_GATE = GATE;
  const at = Date.now(); t = tick(at); assert.equal(t.decision, 'start', t.reason); assert.match(t.job, C.ID_RE); assert.equal(Date.parse(t.nextLookAt) - at, 30 * MIN);
  assert.ok(await until(() => taskOf(id).status === 'taken'), 'the chat took the task'); assert.equal(taskOf(id).worker, 'claude');
  for (let i = 0; i < 3; i++) { const w = tick(Date.now()); assert.equal(w.decision, 'working', w.reason); assert.equal(w.job, t.job); }
  fs.writeFileSync(GATE, ''); assert.ok(await until(() => ['done', 'failed', 'stopped'].includes(C.view(t.job).status)), 'the job ends');
  assert.equal(C.view(t.job).status, 'done', JSON.stringify(C.view(t.job))); assert.ok(['verified', 'merged'].includes(taskOf(id).status), taskOf(id).status);
  const c = calls(); assert.equal(c.length, 1, 'one chat for one task'); assert.equal(c[0].model, 'sonnet'); assert.ok(!c[0].argv.includes('--resume')); assert.notEqual(c[0].cwd, PROJ);
  reading(Date.now()); t = tick(Date.now()); assert.equal(t.decision, 'hold'); assert.equal(t.code, 'no_order', t.reason); assert.equal(calls().length, 1);
});
test('a task whose chat is gone goes back to the queue at the next look; a task of Gemini\'s is left alone', { skip: LIVE }, () => {
  const now = fresh(); repo(); board(); reading(now, { used: 0.70 });   // ahead of the line, so nothing new starts
  const id = queueTask(), other = queueTask('Another file'); assert.equal(runTask('take', '--id', id, '--worker', 'claude').status, 0); assert.equal(runTask('take', '--id', other).status, 0);
  fs.writeFileSync(path.join(taskOf(id).worktree, 'built.txt'), 'half\n');
  job(1, now, { status: 'failed', order: null, task: id, task_attempt: 1, error: 'the Mac restarted', created_at: iso(now - 20 * MIN), finished_at: iso(now - 10 * MIN) });
  engine(now); tick(Date.now());
  assert.equal(taskOf(id).status, 'queued'); assert.equal(taskOf(id).attempt, 2); assert.match(fs.readFileSync(path.join(WK, 'tasks', id, 'change.attempt1.diff'), 'utf8'), /\+half/);
  assert.equal(taskOf(other).status, 'taken'); assert.deepEqual(calls(), []);
  const ev = log().find(l => l.ev === 'task-back'); assert.equal(ev.task, id); assert.equal(ev.ok, true);
});

test('the real ~/.wk is left alone', () => {
  assert.equal(fs.existsSync(path.join(REAL_WK, 'KILL')), realBefore.kill);
  assert.equal(stamp(path.join(REAL_WK, 'engine', 'state.json')), realBefore.engine);
  assert.equal(stamp(path.join(REAL_WK, 'engine', 'live.json')), realBefore.live);
  assert.equal(stamp(path.join(REAL_WK, 'board', 'orders.jsonl')), realBefore.board);
});
