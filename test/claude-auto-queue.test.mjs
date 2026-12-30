// 20 Dec 2026, the Pro plan: Claude Code takes the waiting Watchkeeper tasks. Here: the linked ~/Projects folder, the Pro model
// mix at the job's side, and one queued task from take to merge in one new chat. The week engine's side (a look every 30 minutes
// that costs no tokens) is in test/r3-engine-look.test.mjs. A fake `claude` records every call; no model is ever asked, and
// everything runs in a temporary home.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLAUDE = path.join(ROOT, 'bin', 'wk-claude.mjs'), TASK = path.join(ROOT, 'bin', 'wk-task.mjs');
const TOP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wk-autoq-')));
after(() => { try { fs.rmSync(TOP, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {} });
for (const k of ['CLAUDE_PLUGIN_ROOT', 'WK_CLAUDE_JOB', 'WK_CLAUDE_MODEL', 'WK_CLAUDE_EFFORT', 'WK_CLAUDE_DAILY_MAX', 'WK_STEWARD_DIR', 'WK_STEWARD_CONFIG', 'WK_LANE', 'WK_QUARANTINE', 'WK_NOW', 'WK_ORCHESTRATION']) delete process.env[k];
Object.assign(process.env, { HOME: path.join(TOP, 'home'), WK_HOME: path.join(TOP, 'home', '.wk'), WK_LEDGER: path.join(TOP, 'home', '.wk', 'ledger.jsonl'), WK_NODE: process.execPath, WK_POLICY_SHA256: '' });
fs.mkdirSync(process.env.WK_HOME, { recursive: true });
const C = await import(pathToFileURL(CLAUDE).href);
const MC = await import(pathToFileURL(path.join(ROOT, 'bin', 'model-pick.mjs')).href);
const POSIX = process.platform !== 'win32' ? false : 'links and process groups work differently on Windows';

// ---------------------------------------------------------------- the linked ~/Projects
// a home whose Projects folder is a link to a folder on another volume, as on the owner's Mac
let n = 0;
function linkedHome() {
  const base = path.join(TOP, `link-${++n}`), home = path.join(base, 'home'), volume = path.join(base, 'Volume', 'Antigravity Projects', 'Projects');
  for (const d of [home, path.join(volume, 'app', 'src'), path.join(volume, 'watchkeeper', 'bin'), path.join(volume, '.hidden', 'x')]) fs.mkdirSync(d, { recursive: true });
  fs.symlinkSync(volume, path.join(home, 'Projects'));
  return { base, home, volume, own: path.join(volume, 'watchkeeper') };
}
test('projectProblem: a project in the linked ~/Projects is allowed, by its link and by its real path', { skip: POSIX }, () => {
  const { home, volume, own } = linkedHome();
  assert.equal(C.linkedProjects(home, volume), volume);
  for (const d of [path.join(home, 'Projects', 'app'), path.join(volume, 'app'), path.join(volume, 'app', 'src')]) assert.equal(C.projectProblem(d, home, own, volume), null, d);
});
test('projectProblem: Watchkeeper itself, the folder of all projects, hidden folders, the keys and the notes stay closed', { skip: POSIX }, () => {
  const { base, home, volume, own } = linkedHome();
  for (const d of [own, path.join(own, 'bin'), path.join(home, 'Projects', 'watchkeeper')]) assert.match(C.projectProblem(d, home, own, volume) || '', /closed to Claude jobs/, d);
  const other = path.join(volume, 'WATCHKEEPER');   // the same folder in another letter case, where the disk does not tell them apart
  if (fs.existsSync(other)) assert.match(C.projectProblem(other, home, own, volume) || '', /closed to Claude jobs/, 'another letter case');
  for (const d of [volume, path.join(home, 'Projects')]) assert.match(C.projectProblem(d, home, own, volume) || '', /works only in a project folder/, d);
  assert.match(C.projectProblem(path.join(volume, '.hidden', 'x'), home, own, volume) || '', /works only in a project folder/);
  assert.match(C.projectProblem(path.dirname(volume), home, own, volume) || '', /works only in a project folder/, 'the folder above the projects');
  for (const p of [['Developer', 'keys'], ['Developer', 'claude-notes'], ['Library', 'x'], ['.ssh']]) {
    const d = path.join(home, ...p); fs.mkdirSync(d, { recursive: true }); assert.ok(C.projectProblem(d, home, own, volume), p.join('/'));
    fs.symlinkSync(d, path.join(volume, `way-in-${p.at(-1)}`)); assert.ok(C.projectProblem(path.join(volume, `way-in-${p.at(-1)}`), home, own, volume), `a link to ${p.join('/')} opens nothing`);
  }
  const out = path.join(base, 'elsewhere'); fs.mkdirSync(out); fs.symlinkSync(out, path.join(volume, 'way-out'));
  assert.match(C.projectProblem(path.join(volume, 'way-out'), home, own, volume) || '', /works only in a project folder/, 'a link out of the projects folder');
});
test('projectProblem: only the owner\'s own volume counts; a ~/Projects that leads anywhere else opens nothing', { skip: POSIX }, () => {
  const { base, home, volume, own } = linkedHome(), other = path.join(base, 'other', 'app'); fs.mkdirSync(other, { recursive: true });
  fs.rmSync(path.join(home, 'Projects')); fs.symlinkSync(path.dirname(other), path.join(home, 'Projects'));
  assert.equal(C.linkedProjects(home, volume), null);
  assert.match(C.projectProblem(other, home, own, volume) || '', /works only in a project folder/);
  assert.match(C.projectProblem(path.join(volume, 'app'), home, own, volume) || '', /works only in a project folder/, 'the volume without the link');
  fs.rmSync(path.join(home, 'Projects')); fs.mkdirSync(path.join(home, 'Projects', 'app'), { recursive: true });
  assert.equal(C.linkedProjects(home, volume), null, 'a plain folder is no link');
  assert.equal(C.projectProblem(path.join(home, 'Projects', 'app'), home, own, volume), null, 'and its projects are allowed as before');
  assert.equal(C.PROJECTS_VOLUME, '/Volumes/Storage/Antigravity Projects/Projects');
});

// ---------------------------------------------------------------- the Pro mix at the job's side
test('effortFor: the lane\'s own effort, a stand-in at the fallback effort, and never above high', () => {
  const mc = MC.config(), at = k => MC.laneFor(k, mc);
  assert.equal(C.effortFor('sonnet', mc, at('work')), 'medium');
  assert.equal(C.effortFor('haiku', mc, at('work')), mc.work_fallback_effort);
  assert.equal(C.effortFor('haiku', mc, at('read')), 'medium');
  assert.equal(C.effortFor('sonnet', mc, at('hard')), 'high');
  for (const k of ['read', 'quick', 'code', 'ui', 'plan', 'work', 'hard', 'review', 'legal', '']) for (const m of ['haiku', 'sonnet', 'opus']) assert.match(C.effortFor(m, mc, at(k)), /^(low|medium|high)$/, `${k} on ${m}`);
});
test('keepReading: a job\'s own answers refresh the usage reading, at no cost, and lose nothing they do not name', () => {
  const f = path.join(process.env.WK_HOME, 'steward', 'meter.json'), now = Date.now(), week = Math.round(now / 1000) + 3 * 86400, five = Math.round(now / 1000) + 7200;
  const ev = (rateLimitType, utilization, resetsAt) => ({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType, utilization, resetsAt } });
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const at = new Date(now - 3600e3).toISOString();
  fs.writeFileSync(f, JSON.stringify({ fetchedAt: at, utilization: 0.30, resetsAt: week, status: 'allowed', windows: { seven_day: { utilization: 0.30, resetsAt: week }, seven_day_sonnet: { utilization: 0.2, resetsAt: week } } }));
  assert.equal(C.keepReading([{ type: 'result' }], now), false, 'an answer without a reading changes nothing');
  assert.equal(C.keepReading([ev('five_hour', 0.55, five)], now), true);
  let m = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.equal(m.fiveHour.utilization, 0.55); assert.equal(m.utilization, 0.30, 'the week\'s value stays'); assert.equal(m.fetchedAt, at, 'and so does its age'); assert.equal(m.windows.seven_day_sonnet.utilization, 0.2);
  assert.equal(C.keepReading([ev('seven_day', 0.34, week)], now), true);
  m = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.equal(m.utilization, 0.34); assert.ok(Date.parse(m.fetchedAt) > Date.parse(at), 'a new weekly value is a new reading'); assert.equal(m.fiveHour.utilization, 0.55, 'the five-hour window still runs');
  fs.rmSync(path.dirname(f), { recursive: true, force: true });
});

// ---------------------------------------------------------------- one queued task, from take to merge
// The fake writes what FAKE_PLAN says: one JSON step per call ({write: {file: text}} then an answer, or {limit: true}).
const FAKE = `#!/usr/bin/env node
import fs from 'node:fs'; import path from 'node:path';
const rec = process.env.FAKE_REC, argv = process.argv.slice(2), input = fs.readFileSync(0, 'utf8');
const at = k => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
const k = fs.readdirSync(rec).length, step = JSON.parse(process.env.FAKE_PLAN)[k] || {}, model = at('--model'), sid = at('--resume') || 'sess-' + process.pid;
fs.writeFileSync(path.join(rec, String(k).padStart(3, '0') + '.json'), JSON.stringify({ argv, input, cwd: process.cwd(), model, effort: at('--effort'), resume: at('--resume'), key: 'ANTHROPIC_API_KEY' in process.env }));
const out = o => process.stdout.write(JSON.stringify(o) + '\\n');
out({ type: 'system', subtype: 'init', session_id: sid, model });
for (const [f, t] of Object.entries(step.write || {})) { fs.mkdirSync(path.dirname(path.join(process.cwd(), f)), { recursive: true }); fs.writeFileSync(path.join(process.cwd(), f), t); }
if (step.limit) { const t = "You've hit your limit · resets 6am (Asia/Tbilisi)."; out({ type: 'result', subtype: 'success', session_id: sid, num_turns: 3, total_cost_usd: 0.1, is_error: true, api_error_status: 429, api_error: 'usage_limit_reached', result: t }); process.exitCode = 1; }
else out({ type: 'result', subtype: 'success', is_error: false, result: 'Done: the greeting is changed.', session_id: sid, num_turns: 2, total_cost_usd: 0.1, modelUsage: { [model]: { costUSD: 0.1 } } });
`;
const CHECK = `const { test } = require('node:test'); const assert = require('node:assert'); const fs = require('node:fs'); const path = require('node:path');
test('the greeting', () => assert.equal(fs.readFileSync(path.join(__dirname, '..', 'src', 'greeting.txt'), 'utf8').trim(), 'hello'));\n`;
function world(plan) {
  const base = path.join(TOP, `w-${++n}`), home = path.join(base, 'home'), wk = path.join(home, '.wk'), repo = path.join(home, 'Projects', 'app'), rec = path.join(base, 'calls');
  for (const d of [wk, path.join(repo, 'src'), path.join(repo, 'test'), rec]) fs.mkdirSync(d, { recursive: true });
  const fake = path.join(base, 'fake-claude.mjs'); fs.writeFileSync(fake, FAKE, { mode: 0o755 });
  const env = { ...process.env, HOME: home, WK_HOME: wk, WK_LEDGER: path.join(wk, 'ledger.jsonl'), WK_CLAUDE_BIN: fake, FAKE_REC: rec, FAKE_PLAN: JSON.stringify(plan), GIT_CONFIG_NOSYSTEM: '1',
    WK_CLAUDE_POLL_MS: '40', WK_CLAUDE_RETRY_MS: '60', WK_CLAUDE_TIMEOUT_MIN: '2', ANTHROPIC_API_KEY: 'test-not-a-key' };
  fs.writeFileSync(path.join(repo, 'src', 'greeting.txt'), 'goodbye\n'); fs.writeFileSync(path.join(repo, 'test', 'greeting.test.cjs'), CHECK);
  const git = (...a) => { const r = spawnSync('git', ['-C', repo, ...a], { env, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@example.invalid'); git('config', 'user.name', 'T'); git('config', 'commit.gpgsign', 'false'); git('add', '.'); git('commit', '-q', '-m', 'init');
  const node = (file, a, more = {}) => spawnSync(process.execPath, [file, ...a], { env: { ...env, ...more }, encoding: 'utf8', timeout: 110000, cwd: home });
  const w = { base, home, wk, repo, rec, env, git };
  w.task = (...a) => node(TASK, a); w.claude = (...a) => node(CLAUDE, a);
  w.ids = () => { try { return fs.readdirSync(path.join(wk, 'tasks')).filter(x => fs.existsSync(path.join(wk, 'tasks', x, 'meta.json'))); } catch { return []; } };
  w.add = ({ kind = 'code', title = 'Change the greeting' } = {}) => { const had = w.ids(), r = w.task('add', '--repo', repo, '--title', title, '--kind', kind, '--allow', 'src/**', '--test', 'node --test test/greeting.test.cjs', '--from', 'owner', '--text', 'Make src/greeting.txt say hello.'); assert.equal(r.status, 0, r.stdout + r.stderr); return w.ids().find(x => !had.includes(x)); };
  w.meta = id => JSON.parse(fs.readFileSync(path.join(wk, 'tasks', id, 'meta.json'), 'utf8'));
  w.calls = () => fs.readdirSync(rec).sort().map(f => JSON.parse(fs.readFileSync(path.join(rec, f), 'utf8')));
  w.start = id => node(CLAUDE, ['run', '--from', 'engine', '--task', id, '--wait', '0'], { WK_ENGINE: '1' });   // as the week engine starts it; 5: at work
  w.jobs = () => { try { return fs.readdirSync(path.join(wk, 'claude-work')).filter(x => C.ID_RE.test(x)).sort().map(x => JSON.parse(fs.readFileSync(path.join(wk, 'claude-work', x, 'meta.json'), 'utf8'))); } catch { return []; } };
  w.ended = () => { for (const end = Date.now() + 90000; Date.now() < end;) { const j = w.jobs().at(-1); if (j && ['done', 'failed', 'stopped'].includes(j.status)) return j; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); } assert.fail(`the job did not end: ${JSON.stringify(w.jobs())}`); };
  return w;
}
const diag = (w, id) => JSON.stringify({ job: w.jobs().at(-1), task: w.meta(id) }, null, 1);

test('a queued task is taken, built in its own worktree by one new Sonnet chat, tested and merged', { skip: POSIX }, () => {
  const w = world([{ write: { 'src/greeting.txt': 'hello\n' } }]), id = w.add();
  const r = w.start(id); assert.equal(r.status, 5, r.stdout + r.stderr);
  const j = w.ended(), m = w.meta(id), calls = w.calls();
  assert.equal(j.status, 'done', diag(w, id)); assert.equal(m.worker, 'claude'); assert.equal(m.status, 'merged', diag(w, id));
  assert.equal(calls.length, 1, 'one chat'); const c = calls[0];
  assert.equal(c.resume, null, 'a new one'); assert.equal(c.model, 'sonnet'); assert.equal(c.effort, 'medium'); assert.equal(c.key, false, 'the login, never an API key');
  assert.ok(!c.argv.includes('--dangerously-skip-permissions')); assert.ok(!c.argv.includes('bypassPermissions'));
  assert.notEqual(fs.existsSync(c.cwd) ? fs.realpathSync(c.cwd) : c.cwd, fs.realpathSync(w.repo), 'not in the main folder');
  assert.ok(c.input.includes(`Worktree: ${c.cwd}`), 'the chat works in the task\'s worktree'); assert.match(c.input, /Allowed files: src\/\*\*/); assert.match(c.input, /Make src\/greeting\.txt say hello\./);
  assert.equal(fs.readFileSync(path.join(w.repo, 'src', 'greeting.txt'), 'utf8'), 'hello\n', 'the merged change'); assert.equal(w.git('status', '--porcelain'), '');
});
test('a task whose test fails goes back to the same chat, which fixes it', { skip: POSIX }, () => {
  const w = world([{ write: { 'src/greeting.txt': 'hullo\n' } }, { write: { 'src/greeting.txt': 'hello\n' } }]), id = w.add();
  assert.equal(w.start(id).status, 5); const j = w.ended(), calls = w.calls();
  assert.equal(j.status, 'done', diag(w, id)); assert.equal(w.meta(id).status, 'merged', diag(w, id));
  assert.equal(calls.length, 2); assert.equal(calls[1].resume, j.session_id, 'the same session'); assert.match(calls[1].input, /check of this task did not pass/); assert.equal(calls[1].cwd, calls[0].cwd);
});
test('a change outside the allowed files is never merged', { skip: POSIX }, () => {
  const bad = { write: { 'src/greeting.txt': 'hello\n', 'other.txt': 'x\n' } }, w = world([bad, bad, bad, bad, bad]), id = w.add(), head = w.git('rev-parse', 'HEAD');
  assert.equal(w.start(id).status, 5); const j = w.ended();
  assert.notEqual(j.status, 'done', diag(w, id)); assert.notEqual(w.meta(id).status, 'merged'); assert.equal(w.git('rev-parse', 'HEAD'), head); assert.equal(fs.existsSync(path.join(w.repo, 'other.txt')), false);
});
test('a hard task: Sonnet at high effort directs, Opus only as its helper, and a usage limit gives the task back with its change saved', { skip: POSIX }, () => {
  const w = world([{ write: { 'src/greeting.txt': 'half\n' }, limit: true }]), id = w.add({ kind: 'hard' }), head = w.git('rev-parse', 'HEAD');
  assert.equal(w.start(id).status, 5); const j = w.ended(), m = w.meta(id), calls = w.calls();
  assert.equal(j.status, 'failed', diag(w, id)); assert.match(j.error, /usage limit is reached/);
  assert.equal(calls.length, 1, 'no cheaper model takes over a hard task'); assert.equal(calls[0].model, 'sonnet'); assert.equal(calls[0].effort, 'high'); assert.match(calls[0].input, /one helper on opus \(high effort/);
  assert.equal(m.status, 'queued', 'back in the queue'); assert.equal(m.attempt, 2); assert.equal(m.worktree, null);
  assert.match(fs.readFileSync(path.join(w.wk, 'tasks', id, 'change.attempt1.diff'), 'utf8'), /\+half/); assert.equal(w.git('rev-parse', 'HEAD'), head);
});
test('a task job never starts for a task that cannot be taken, without the engine, or with the Stop switch on', { skip: POSIX }, () => {
  const w = world([]), id = w.add();
  assert.equal(w.claude('run', '--from', 'owner', '--task', id).status, 2); assert.equal(w.claude('run', '--from', 'engine', '--task', id).status, 2, 'only the week engine starts a task job');
  assert.equal(w.start('20260101-000000-nothing-here').status, 2);
  assert.equal(w.task('hold', id).status, 0); let r = w.start(id); assert.equal(r.status, 2); assert.match(r.stderr, /hold/); assert.equal(w.task('release', id).status, 0);
  fs.writeFileSync(path.join(w.wk, 'KILL'), ''); r = w.start(id); assert.equal(r.status, 3, r.stdout + r.stderr); fs.rmSync(path.join(w.wk, 'KILL'));
  assert.deepEqual(w.calls(), []); assert.equal(w.meta(id).status, 'queued');
});
test('wk-task giveback: only for a task a Claude job took, and only for its own attempt', { skip: POSIX }, () => {
  const w = world([]), id = w.add();
  let r = w.task('giveback', id, '--note', 'x'); assert.notEqual(r.status, 0); assert.match(r.stdout + r.stderr, /is queued; giveback is for a task a Claude job took/);
  assert.equal(w.task('take', '--id', id).status, 0); r = w.task('giveback', id, '--note', 'x'); assert.notEqual(r.status, 0); assert.match(r.stdout + r.stderr, /no Claude job holds it/); assert.equal(w.meta(id).status, 'taken');
  const id2 = w.add({ title: 'A second greeting' }); assert.equal(w.task('take', '--id', id2, '--worker', 'claude').status, 0);
  assert.notEqual(w.task('giveback', id2, '--attempt', '7', '--note', 'x').status, 0); assert.equal(w.meta(id2).status, 'taken');
  r = w.task('giveback', id2, '--attempt', '1', '--note', 'the limit'); assert.equal(r.status, 0, r.stdout + r.stderr); assert.equal(w.meta(id2).status, 'queued'); assert.match(w.meta(id2).requeue_note, /the limit/);
});
