// P2-305 R2: one job at a time per project folder. The runner refreshes its folder lock every minute; a lock goes stale 10
// minutes after the last refresh (or at once when its runner is gone), and is never taken while the holder's Claude process
// still runs. A job past 135 minutes keeps its lock (on a clock of the test's own, then with a short minute end to end);
// the 120-minute wall clock stays the default. HOME, WK_HOME and WK_LEDGER point into temp folders; no model is called.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'wk-claude.mjs');
const realKill = path.join(os.homedir(), '.wk', 'KILL'), realKillBefore = fs.existsSync(realKill);
const sizeOf = f => { try { return fs.statSync(f).size; } catch { return null; } };
const realLedger = path.join(os.homedir(), '.wk', 'ledger.jsonl'), realLedgerSize = sizeOf(realLedger);
const bases = [];

const TOP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r2-lock-top-'))); bases.push(TOP);
process.env.HOME = path.join(TOP, 'home');
process.env.WK_HOME = path.join(TOP, 'home', '.wk');
process.env.WK_LEDGER = path.join(TOP, 'home', '.wk', 'ledger.jsonl');
delete process.env.WK_CLAUDE_MINUTE_MS;
fs.mkdirSync(process.env.WK_HOME, { recursive: true });
const wkc = await import(pathToFileURL(BIN).href);

const FAKE = `#!/usr/bin/env node
import fs from 'node:fs'; import path from 'node:path';
const rec = process.env.FAKE_REC, argv = process.argv.slice(2), input = fs.readFileSync(0, 'utf8'), t0 = Date.now();
const at = k => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
const model = at('--model'), sid = 'sess-' + process.pid;
const file = path.join(rec, t0 + '-' + process.pid + '.json');
const note = extra => fs.writeFileSync(file, JSON.stringify({ pid: process.pid, job: process.env.WK_CLAUDE_JOB, t0, ...extra }));
note({});
const out = o => process.stdout.write(JSON.stringify(o) + '\\n');
out({ type: 'system', subtype: 'init', session_id: sid, model });
setTimeout(() => {
  note({ t1: Date.now() });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'Done.', session_id: sid, num_turns: 1, total_cost_usd: 0.01, modelUsage: { [model]: { costUSD: 0.01 } } });
}, Number(process.env.FAKE_SLOW_MS || 0));
`;
const brief = what => `# Goal\n${what} on the reports page, and the tests pass.\n`;

function sandbox() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r2-lock-'))); bases.push(base);
  const home = path.join(base, 'home'), wk = path.join(home, '.wk'), proj = path.join(home, 'Projects', 'app'), rec = path.join(base, 'calls');
  for (const d of [wk, proj, rec, path.join(wk, 'claude-briefs')]) fs.mkdirSync(d, { recursive: true });
  const fake = path.join(base, 'fake-claude.mjs'); fs.writeFileSync(fake, FAKE, { mode: 0o755 });
  const env = { ...process.env, HOME: home, WK_HOME: wk, WK_LEDGER: path.join(wk, 'ledger.jsonl'), WK_CLAUDE_BIN: fake, FAKE_REC: rec,
    WK_CLAUDE_POLL_MS: '40', WK_CLAUDE_RETRY_MS: '60', WK_NODE: process.execPath };
  for (const k of ['WK_CLAUDE_JOB', 'WK_CLAUDE_MODEL', 'WK_CLAUDE_EFFORT', 'WK_CLAUDE_DAILY_MAX', 'WK_CLAUDE_TELL_MIN', 'WK_CLAUDE_MINUTE_MS', 'WK_CLAUDE_TIMEOUT_MIN',
    'WK_CLAUDE_TEST_MIN', 'WK_LANE', 'REPROMPT_INTERNAL_CALL', 'CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_PLUGIN_ROOT', 'WK_QUARANTINE', 'FAKE_SLOW_MS']) delete env[k];
  const s = { base, home, wk, proj, rec, env, work: path.join(wk, 'claude-work') };
  s.lock = path.join(s.work, '.locks', crypto.createHash('sha256').update(proj).digest('hex').slice(0, 16) + '.lock');
  s.meta = id => JSON.parse(fs.readFileSync(path.join(s.work, id, 'meta.json'), 'utf8'));
  s.calls = () => fs.readdirSync(rec).filter(f => f.endsWith('.json')).map(f => JSON.parse(fs.readFileSync(path.join(rec, f), 'utf8')));
  s.brief = (name, text) => { fs.writeFileSync(path.join(wk, 'claude-briefs', name), text); return `~/.wk/claude-briefs/${name}`; };
  return s;
}
const run = (s, args, extra = {}) => spawnSync(process.execPath, [BIN, ...args], { cwd: s.proj, env: { ...s.env, ...extra }, encoding: 'utf8', timeout: 90000 });
const idOf = r => { const m = /^Claude job (\S+) started/m.exec(r.stdout); assert.ok(m, r.stdout + r.stderr); return m[1]; };
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const sleep = ms => new Promise(res => setTimeout(res, ms));
const until = async (fn, ms = 20000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) { try { const v = fn(); if (v) return v; } catch { /* not yet */ } }
  throw new Error('timed out waiting');
};

after(() => {
  for (const b of bases) {   // no job runner or fake Claude is left running (the test's own pid stands in for a runner: never that one)
    const pids = [];
    try { for (const f of fs.readdirSync(path.join(b, 'calls'))) if (f.endsWith('.json')) pids.push(JSON.parse(fs.readFileSync(path.join(b, 'calls', f), 'utf8')).pid); } catch { /* none */ }
    try { const w = path.join(b, 'home', '.wk', 'claude-work'); for (const id of fs.readdirSync(w)) { try { pids.push(JSON.parse(fs.readFileSync(path.join(w, id, 'meta.json'), 'utf8')).runner_pid); } catch { /* none */ } } } catch { /* none */ }
    for (const p of pids) if (Number.isInteger(p) && p > 0 && p !== process.pid && alive(p)) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } }
  }
  assert.equal(fs.existsSync(realKill), realKillBefore, 'the real Stop switch is untouched');
  assert.equal(sizeOf(realLedger), realLedgerSize, 'the real ledger is untouched');
  for (const b of bases) fs.rmSync(b, { recursive: true, force: true });
});

const MIN = 60000;
const A = '20261207-100000-job-a', B = '20261207-100100-job-b', C = '20261207-100200-job-c', D = '20261207-100300-job-d';

test('lock on a clock of the test\'s own: refreshed every minute, a job past 135 minutes keeps it; 10 minutes after the last refresh another job takes it', () => {
  const file = path.join(TOP, 'locks-1', 'app.lock');
  const T = Date.now();
  assert.deepEqual(wkc.tryLock(file, A, { now: T }), { ok: true });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  for (let m = 1; m <= 150; m++) {   // 150 minutes: past 135, and past the 120-minute wall clock
    const now = T + m * MIN;
    assert.equal(wkc.refreshLock(file, A, now), true, `refreshed at minute ${m}`);
    assert.deepEqual(wkc.tryLock(file, B, { now: now + 30000 }), { ok: false, holder: A }, `still held at minute ${m}.5`);
  }
  assert.ok(Math.abs(fs.statSync(file).mtimeMs - (T + 150 * MIN)) < 1000, 'the refresh is the file\'s time');
  const last = T + 150 * MIN;
  assert.deepEqual(wkc.tryLock(file, B, { now: last + 5 * MIN }), { ok: false, holder: A }, 'held 5 minutes after the last refresh');
  assert.deepEqual(wkc.tryLock(file, B, { now: last + 9.9 * MIN }), { ok: false, holder: A });
  assert.deepEqual(wkc.tryLock(file, B, { now: last + 11 * MIN }), { ok: true }, 'stale 10 minutes after the last refresh: taken');
  assert.match(fs.readFileSync(file, 'utf8'), new RegExp(`^${process.pid} \\d+ ${B}$`));
  assert.equal(wkc.refreshLock(file, A, last + 12 * MIN), false, 'the old holder cannot refresh a lock that is no longer its own');
  assert.equal(wkc.releaseLock(file, A), false, 'nor remove it');
  assert.ok(fs.existsSync(file));
  assert.equal(wkc.releaseLock(file, B), true);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [], 'nothing is left beside it');
});

test('without the refresh the same lock would go stale at 10 minutes: the refresh is what keeps a long job\'s lock', () => {
  const file = path.join(TOP, 'locks-2', 'app.lock');
  const T = Date.now();
  assert.deepEqual(wkc.tryLock(file, A, { now: T }), { ok: true });
  assert.deepEqual(wkc.tryLock(file, B, { now: T + 9 * MIN }), { ok: false, holder: A });
  assert.deepEqual(wkc.tryLock(file, B, { now: T + 135 * MIN }), { ok: true }, 'no refresh for 135 minutes: taken');
  assert.equal(wkc.releaseLock(file, B), true);
});

test('a lock whose runner is gone is taken at once; a stale one is never taken while the holder\'s Claude process runs', async () => {
  const file = path.join(TOP, 'locks-3', 'app.lock');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const gone = spawnSync('true').pid;   // a process that has ended
  fs.writeFileSync(file, `${gone} ${Date.now()} ${C}`, { mode: 0o600 });
  assert.deepEqual(wkc.tryLock(file, D), { ok: true }, 'the runner is gone: taken at once');
  assert.equal(wkc.releaseLock(file, D), true);
  // a stale lock (no refresh for 30 minutes) whose job's Claude process still runs
  const claude = spawn('sleep', ['30'], { stdio: 'ignore' });
  await until(() => alive(claude.pid));
  // the start time as wk-claude reads it: /bin/ps under the C locale (P2-305 INT), so a test run under another locale records the same words
  const started = spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(claude.pid)], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } }).stdout.trim();
  const d = path.join(wkc.workDir(), C); fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'meta.json'), JSON.stringify({ id: C, status: 'running', created_at: new Date().toISOString(), runner_pid: process.pid, claude_pid: claude.pid, claude_started: started }));
  const T = Date.now();
  fs.writeFileSync(file, `${process.pid} ${T} ${C}`, { mode: 0o600 });
  try {
    assert.deepEqual(wkc.tryLock(file, D, { now: T + 30 * MIN }), { ok: false, holder: C }, 'its Claude process runs on: kept');
  } finally {
    const ended = new Promise(res => claude.once('exit', res));
    claude.kill('SIGKILL'); await ended;
  }
  assert.deepEqual(wkc.tryLock(file, D, { now: T + 30 * MIN }), { ok: true }, 'its Claude process ended: taken');
  assert.equal(wkc.releaseLock(file, D), true);
});

test('end to end with a short minute: a job runs past 135 minutes and keeps its lock; the next job in the folder waits for it', async () => {
  const s = sandbox();
  const fast = { WK_CLAUDE_MINUTE_MS: '40', WK_CLAUDE_TIMEOUT_MIN: '600' };   // a minute is 40 ms: 150 minutes are 6 s; the stale time 400 ms
  const ra = run(s, ['run', '--file', s.brief('a.md', brief('Build the export button')), '--project', '~/Projects/app', '--wait', '0'], { ...fast, FAKE_SLOW_MS: '6000' });
  assert.equal(ra.status, 5, ra.stdout + ra.stderr);
  const a = idOf(ra);
  await until(() => s.meta(a).status === 'running' && s.calls().length === 1);
  const rb = run(s, ['run', '--file', s.brief('b.md', brief('Add the print button')), '--project', '~/Projects/app', '--wait', '0'], { ...fast, FAKE_SLOW_MS: '0' });
  assert.equal(rb.status, 5, rb.stdout + rb.stderr);
  const b = idOf(rb);
  await until(() => s.meta(b).status === 'waiting');
  assert.equal(s.meta(b).waiting_for, a);
  // while A works, its lock names it and its time moves on: the runner refreshes it every (40 ms) minute
  const seen = [];
  for (let i = 0; i < 8; i++) {
    await sleep(500);
    if (s.meta(a).status !== 'running') break;
    seen.push({ text: fs.readFileSync(s.lock, 'utf8'), mtime: fs.statSync(s.lock).mtimeMs });
    assert.equal(s.meta(b).status, 'waiting', 'the next job still waits');
  }
  assert.ok(seen.length >= 4, `A ran past the stale time many times over (${seen.length} looks)`);
  for (const x of seen) assert.match(x.text, new RegExp(` ${a}$`), 'the lock is A\'s all along');
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i].mtime > seen[i - 1].mtime, 'the lock\'s time moves on');
  const wb = run(s, ['wait', b, '--wait', '1']);
  assert.equal(wb.status, 0, wb.stdout + wb.stderr);
  assert.equal(s.meta(a).status, 'done'); assert.equal(s.meta(b).status, 'done');
  const ca = s.calls().find(c => c.job === a), cb = s.calls().find(c => c.job === b);
  assert.ok((ca.t1 - ca.t0) / 40 > 135, `A's call ran ${Math.round((ca.t1 - ca.t0) / 40)} of its minutes`);
  assert.ok(cb.t0 >= ca.t1, 'B\'s call began after A\'s ended');
  assert.equal(s.meta(b).waiting_for, undefined);
  assert.equal(fs.existsSync(s.lock), false, 'the lock is gone once both are done');
});

test('the wall clock stays 120 minutes by default (a short minute: 120 of them are 1.2 s)', () => {
  const s = sandbox();
  const r = run(s, ['run', '--file', s.brief('c.md', brief('Build the chart')), '--project', '~/Projects/app', '--wait', '1'], { WK_CLAUDE_MINUTE_MS: '10', FAKE_SLOW_MS: '8000' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const id = idOf(r);
  const m = s.meta(id);
  assert.equal(m.status, 'failed');
  assert.match(m.error, /^timed out after 120 minutes; "--continue \S+" carries on in the same session/);
  assert.ok(m.duration_ms < 7000, `ended by the time limit, not by the fake (${m.duration_ms} ms)`);
  assert.equal(fs.existsSync(s.lock), false);
});
