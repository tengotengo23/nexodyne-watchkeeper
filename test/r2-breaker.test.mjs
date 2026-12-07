// P2-305 R2: a breaker in place of the daily cap of 20 Claude jobs. Three failed jobs in a row hold new starts for an hour,
// then one job may try; a second hold puts a card on the owner's board; `wk-claude resume` (the owner's) clears a hold; at
// most 6 jobs start in an hour. The breaker is checked on a clock of the test's own, then through the command with job
// records written by the test, then end to end with failing jobs and a short minute. HOME, WK_HOME and WK_LEDGER point into
// temp folders, so the real ~/.wk, Stop switch, board and ledger are never touched and no model is called.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'wk-claude.mjs');
const realKill = path.join(os.homedir(), '.wk', 'KILL'), realKillBefore = fs.existsSync(realKill);
const sizeOf = f => { try { return fs.statSync(f).size; } catch { return null; } };
const realBoard = path.join(os.homedir(), '.wk', 'suggestions.jsonl'), realBoardSize = sizeOf(realBoard);
const realLedger = path.join(os.homedir(), '.wk', 'ledger.jsonl'), realLedgerSize = sizeOf(realLedger);
const bases = [];

const TOP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r2-brk-top-'))); bases.push(TOP);
process.env.HOME = path.join(TOP, 'home');
process.env.WK_HOME = path.join(TOP, 'home', '.wk');
process.env.WK_LEDGER = path.join(TOP, 'home', '.wk', 'ledger.jsonl');
delete process.env.WK_CLAUDE_MINUTE_MS;
fs.mkdirSync(process.env.WK_HOME, { recursive: true });
const wkc = await import(pathToFileURL(BIN).href);
const { GRANT_TABLE } = await import(pathToFileURL(path.join(ROOT, 'bin', 'antigravity-lib.mjs')).href);

const FAKE = `#!/usr/bin/env node
import fs from 'node:fs'; import path from 'node:path';
const rec = process.env.FAKE_REC, argv = process.argv.slice(2), input = fs.readFileSync(0, 'utf8'), t0 = Date.now();
const at = k => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
const model = at('--model'), sid = at('--resume') || 'sess-' + process.pid;
fs.writeFileSync(path.join(rec, t0 + '-' + process.pid + '.json'), JSON.stringify({ argv, cwd: process.cwd(), pid: process.pid, model, t0 }));
const out = o => process.stdout.write(JSON.stringify(o) + '\\n');
out({ type: 'system', subtype: 'init', session_id: sid, model });
if (process.env.FAKE_MODE === 'crash') { process.stderr.write('boom\\n'); process.exitCode = 1; }
else out({ type: 'result', subtype: 'success', is_error: false, result: 'Done.', session_id: sid, num_turns: 1, total_cost_usd: 0.01, modelUsage: { [model]: { costUSD: 0.01 } } });
`;
const BRIEF = `# Goal
Tidy the reports page: one heading, the table under it, and the tests pass.
`;

const pad = n => String(n).padStart(2, '0');
const stamp = d => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
const hhmm = ms => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };

function sandbox() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r2-brk-'))); bases.push(base);
  const home = path.join(base, 'home'), wk = path.join(home, '.wk'), proj = path.join(home, 'Projects', 'app'), rec = path.join(base, 'calls');
  for (const d of [wk, proj, rec]) fs.mkdirSync(d, { recursive: true });
  const fake = path.join(base, 'fake-claude.mjs'); fs.writeFileSync(fake, FAKE, { mode: 0o755 });
  const env = { ...process.env, HOME: home, WK_HOME: wk, WK_LEDGER: path.join(wk, 'ledger.jsonl'), WK_CLAUDE_BIN: fake, FAKE_REC: rec,
    WK_CLAUDE_POLL_MS: '40', WK_CLAUDE_RETRY_MS: '60', WK_NODE: process.execPath };
  for (const k of ['WK_CLAUDE_JOB', 'WK_CLAUDE_MODEL', 'WK_CLAUDE_EFFORT', 'WK_CLAUDE_DAILY_MAX', 'WK_CLAUDE_TELL_MIN', 'WK_CLAUDE_MINUTE_MS', 'WK_CLAUDE_TIMEOUT_MIN',
    'WK_CLAUDE_TEST_MIN', 'WK_LANE', 'REPROMPT_INTERNAL_CALL', 'CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_PLUGIN_ROOT', 'WK_QUARANTINE', 'FAKE_MODE']) delete env[k];
  const s = { base, home, wk, proj, rec, env, work: path.join(wk, 'claude-work'), board: path.join(wk, 'suggestions.jsonl') };
  const d = path.join(wk, 'claude-briefs'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'tidy.md'), BRIEF);
  s.ids = () => { try { return fs.readdirSync(s.work).filter(x => wkc.ID_RE.test(x)).sort(); } catch { return []; } };
  s.meta = id => JSON.parse(fs.readFileSync(path.join(s.work, id, 'meta.json'), 'utf8'));
  s.cards = () => { try { return fs.readFileSync(s.board, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
  s.calls = () => fs.readdirSync(rec).filter(f => f.endsWith('.json')).length;
  // a job record as the runner leaves it; times in minutes from now (the real clock: the command reads it)
  let n = 0;
  s.put = (status, createdMin, endedMin, more = {}) => {
    const now = Date.now(), created = now + createdMin * 60000;
    const id = `${stamp(new Date(created))}-${status}-${++n}`;
    fs.mkdirSync(path.join(s.work, id), { recursive: true, mode: 0o700 });
    const m = { id, status, from: 'gemini', project: '~/Projects/app', project_real: proj, created_at: new Date(created).toISOString(),
      finished_at: endedMin == null ? null : new Date(now + endedMin * 60000).toISOString(), error: status === 'failed' ? 'Claude Code ended with exit 1: boom' : null, ...more };
    fs.writeFileSync(path.join(s.work, id, 'meta.json'), JSON.stringify(m, null, 2));
    return m;
  };
  return s;
}
const run = (s, args, extra = {}) => spawnSync(process.execPath, [BIN, ...args], { cwd: s.proj, env: { ...s.env, ...extra }, encoding: 'utf8', timeout: 90000 });
const start = (s, extra = {}, wait = '1') => run(s, ['run', '--file', '~/.wk/claude-briefs/tidy.md', '--project', '~/Projects/app', '--wait', wait], extra);
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

after(() => {
  for (const b of bases) {   // no job runner or fake Claude is left running (the test's own pid stands in for a runner: never that one)
    const pids = [];
    try { for (const f of fs.readdirSync(path.join(b, 'calls'))) if (f.endsWith('.json')) pids.push(JSON.parse(fs.readFileSync(path.join(b, 'calls', f), 'utf8')).pid); } catch { /* none */ }
    try { const w = path.join(b, 'home', '.wk', 'claude-work'); for (const id of fs.readdirSync(w)) { try { pids.push(JSON.parse(fs.readFileSync(path.join(w, id, 'meta.json'), 'utf8')).runner_pid); } catch { /* none */ } } } catch { /* none */ }
    for (const p of pids) if (Number.isInteger(p) && p > 0 && p !== process.pid && alive(p)) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } }
  }
  assert.equal(fs.existsSync(realKill), realKillBefore, 'the real Stop switch is untouched');
  assert.equal(sizeOf(realBoard), realBoardSize, 'the real board is untouched');
  assert.equal(sizeOf(realLedger), realLedgerSize, 'the real ledger is untouched');
  for (const b of bases) fs.rmSync(b, { recursive: true, force: true });
});

// ---------------------------------------------------------------- the breaker on a clock of the test's own
const MIN = 60000, T0 = Date.parse('2026-12-07T10:00:00Z');
const at = m => new Date(T0 + m * MIN).toISOString();
const J = (id, status, createdMin, endedMin) => ({ id, status, created_at: at(createdMin), finished_at: endedMin == null ? null : at(endedMin) });
const st = (jobs, nowMin, more = {}) => wkc.breakerState(jobs, { now: T0 + nowMin * MIN, minute: MIN, ...more });

test('the brakes: 3 failures in a row, an hour, 6 starts an hour; no daily cap', () => {
  assert.equal(wkc.BREAK_AFTER, 3); assert.equal(wkc.HOLD_MIN, 60); assert.equal(wkc.HOURLY_MAX, 6); assert.equal(wkc.LOCK_STALE_MIN, 10);
});

test('breaker: three failed jobs in a row hold new starts for an hour after the third; then one job may try', () => {
  const two = [J('f1', 'failed', 0, 5), J('f2', 'failed', 6, 10)];
  let b = st(two, 11);
  assert.equal(b.fails, 2); assert.equal(b.held, false); assert.equal(b.trial, false);
  const three = [...two, J('f3', 'failed', 11, 15)];
  b = st(three, 16);
  assert.equal(b.held, true); assert.equal(b.holds, 1); assert.equal(b.incident, 'f3'); assert.equal(b.last.id, 'f3');
  assert.equal(b.holdUntil, T0 + 75 * MIN, 'an hour after the third failure ended');
  assert.equal(st(three, 74.99).held, true);
  b = st(three, 75);
  assert.equal(b.held, false); assert.equal(b.trial, true, 'the hour is over: one job may try');
  // the order of the records does not matter: the end times do
  assert.deepEqual(st([three[2], three[0], three[1]], 16), st(three, 16));
  // a job still running counts neither way
  assert.equal(st([...two, J('r1', 'running', 11, null)], 16).held, false);
  // the minute is the caller's: a test minute of 1 s holds for 60 s
  assert.equal(wkc.breakerState(three, { now: T0 + 15 * MIN + 59000, minute: 1000 }).held, true);
  assert.equal(wkc.breakerState(three, { now: T0 + 15 * MIN + 60000, minute: 1000 }).held, false);
});

test('breaker: a done job clears the count; a stopped one counts neither way; the owner\'s Resume forgets the failures before it', () => {
  assert.equal(st([J('f1', 'failed', 0, 1), J('f2', 'failed', 2, 3), J('d1', 'done', 4, 5), J('f3', 'failed', 6, 7)], 8).fails, 1);
  assert.equal(st([J('f1', 'failed', 0, 1), J('f2', 'failed', 2, 3), J('d1', 'done', 4, 5), J('f3', 'failed', 6, 7)], 8).held, false);
  const b = st([J('f1', 'failed', 0, 1), J('s1', 'stopped', 2, 3), J('f2', 'failed', 4, 5), J('f3', 'failed', 6, 7)], 8);
  assert.equal(b.held, true, 'a stopped job between failures does not break the run');
  const three = [J('f1', 'failed', 0, 1), J('f2', 'failed', 2, 3), J('f3', 'failed', 4, 5)];
  assert.equal(st(three, 6, { clearedAt: at(5.5) }).held, false);
  assert.equal(st(three, 6, { clearedAt: at(5.5) }).fails, 0);
  assert.equal(st([...three, J('f4', 'failed', 6, 7)], 8, { clearedAt: at(5.5) }).fails, 1, 'only failures after the Resume count');
  assert.equal(st(three, 6, { clearedAt: 'not a time' }).held, true, 'a broken Resume time clears nothing');
});

test('breaker: while held only the trial counts; the trial\'s failure holds again (the second hold); a later success clears it', () => {
  const three = [J('f1', 'failed', 0, 5), J('f2', 'failed', 6, 10), J('f3', 'failed', 11, 15)];   // held until 75
  // a job that started before the hold and failed during it is not the trial
  let b = st([...three, J('old', 'failed', 14, 40)], 50);
  assert.equal(b.holds, 1); assert.equal(b.holdUntil, T0 + 75 * MIN); assert.equal(b.held, true);
  // the trial (started once the hour was over) fails: held for another hour, the second hold
  const trial = [...three, J('old', 'failed', 14, 40), J('t1', 'failed', 76, 80)];
  b = st(trial, 100);
  assert.equal(b.holds, 2); assert.equal(b.held, true); assert.equal(b.holdUntil, T0 + 140 * MIN);
  assert.equal(b.incident, 'f3', 'the incident is the failure that began the first hold'); assert.equal(b.last.id, 't1');
  b = st(trial, 140);
  assert.equal(b.held, false); assert.equal(b.trial, true);
  b = st([...trial, J('t2', 'failed', 141, 145)], 150);
  assert.equal(b.holds, 3); assert.equal(b.held, true); assert.equal(b.incident, 'f3');
  // the trial passes: everything is clear
  b = st([...trial, J('t2', 'done', 141, 145)], 150);
  assert.deepEqual([b.fails, b.holds, b.held, b.trial, b.incident], [0, 0, false, false, null]);
});

// ---------------------------------------------------------------- through the command
test('the first hold refuses a new job and says until when; no card yet; the owner\'s Resume clears it (and a job cannot)', () => {
  const s = sandbox();
  s.put('failed', -10, -3); s.put('failed', -9, -2); const f3 = s.put('failed', -8, -1);
  let r = start(s);
  assert.equal(r.status, 4, r.stdout + r.stderr);
  const until = hhmm(Date.parse(f3.finished_at) + 60 * MIN);
  assert.match(r.stdout, new RegExp(`^Not started: 3 Claude jobs in a row failed \\(the last: job ${f3.id}\\), so new jobs wait until ${until}; then one job may try\\. Tell the owner in one line; do not do the work yourself\\. The owner clears the hold with: .*wk-claude\\.mjs resume\\n$`));
  assert.equal(s.ids().length, 3, 'no job folder is made');
  assert.deepEqual(s.cards(), [], 'the first hold puts no card on the board');
  // a job cannot clear the hold, and Gemini's approvals do not name resume
  r = run(s, ['resume'], { WK_CLAUDE_JOB: '20261207-120000-some-job' });
  assert.equal(r.status, 2); assert.match(r.stderr, /a Claude job cannot clear the hold on Claude jobs; the owner does that\./);
  assert.equal(start(s).status, 4, 'still held');
  assert.ok(!GRANT_TABLE.commands['wk-claude.mjs'].includes('resume'));
  // the owner's Resume
  r = run(s, ['resume']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'Resumed: the hold on new Claude jobs is cleared; the failed jobs before now no longer count.\n');
  r = run(s, ['resume']);
  assert.equal(r.stdout, 'No hold: new Claude jobs may start.\n');
  const b = JSON.parse(fs.readFileSync(path.join(s.work, '.breaker.json'), 'utf8'));
  assert.ok(Date.parse(b.cleared_at) > Date.parse(f3.finished_at));
  assert.equal(fs.statSync(path.join(s.work, '.breaker.json')).mode & 0o777, 0o600);
  r = start(s);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(s.ids().length, 4); assert.equal(s.calls(), 1);
});

test('the second hold: the trial failed too; a card on the owner\'s board, once however often a job is refused', () => {
  const s = sandbox();
  s.put('failed', -130, -129); s.put('failed', -128, -127); const f3 = s.put('failed', -126, -125);   // held until 65 min ago
  const trial = s.put('failed', -60, -30);   // started after the hold, failed: held again until 30 min from now
  let r = start(s);
  assert.equal(r.status, 4, r.stdout + r.stderr);
  const until = hhmm(Date.parse(trial.finished_at) + 60 * MIN);
  assert.match(r.stdout, new RegExp(`^Not started: Claude jobs keep failing \\(the job that tried after the hold failed too: job ${trial.id}\\), so new jobs wait until ${until}; a card on the owner's board says so\\. Tell the owner in one line; do not do the work yourself\\. The owner clears the hold with: .*resume\\n$`));
  let cards = s.cards();
  assert.equal(cards.length, 1);
  const [c] = cards;
  assert.equal(c.from, 'watchkeeper'); assert.equal(c.title, 'Claude jobs keep failing: new jobs are on hold');
  assert.deepEqual(c.action, { type: 'none' });
  assert.match(c.detail, /3 Claude jobs in a row failed, so new jobs waited an hour; the one job that tried after the hold failed too\./);
  assert.match(c.detail, new RegExp(`The last: job ${trial.id}: Claude Code ended with exit 1: boom\\.`));
  assert.match(c.detail, new RegExp(`New jobs wait until ${until}; then one job may try again\\.`));
  assert.match(c.detail, /Resume clears the hold now: .*wk-claude\.mjs resume/);
  for (let i = 0; i < 2; i++) assert.equal(start(s).status, 4);
  cards = s.cards();
  assert.equal(cards.length, 1, 'one card per incident');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.work, '.breaker.json'), 'utf8')).cards, { [f3.id]: c.id });
  assert.equal(s.ids().length, 4); assert.equal(s.calls(), 0);
});

test('after a hold one job tries first: a second start waits for it; when it ends well the brakes are off', () => {
  const s = sandbox();
  s.put('failed', -80, -79); s.put('failed', -78, -77); s.put('failed', -76, -75);   // held until 15 min ago
  const trying = s.put('running', -10, null, { runner_pid: process.pid });   // the trial, still running
  let r = start(s);
  assert.equal(r.status, 4, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`^Not started: after a hold, one job tries first \\(job ${trying.id}\\); the next may start when it ends\\. Wait for it: .*wait ${trying.id}\\n$`));
  assert.equal(s.ids().length, 4);
  // the trial ends well
  fs.writeFileSync(path.join(s.work, trying.id, 'meta.json'), JSON.stringify({ ...trying, status: 'done', runner_pid: null, finished_at: new Date().toISOString() }));
  r = start(s);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(s.calls(), 1);
});

test('at most 6 jobs start in an hour; the refusal says when the next may; the old daily cap of 20 is gone', () => {
  const s = sandbox();
  for (const m of [-50, -40, -30, -20, -10]) s.put('done', m, m + 1);
  let r = start(s);   // the sixth in the hour
  assert.equal(r.status, 0, r.stdout + r.stderr);
  r = start(s);
  assert.equal(r.status, 4, r.stdout + r.stderr);
  const oldest = Date.parse(s.meta(s.ids()[0]).created_at);
  assert.equal(r.stdout, `Not started: 6 Claude jobs started in the last hour, and 6 an hour is the most; run it again after ${hhmm(oldest + 60 * MIN)}. Tell the owner in one line; do not do the work yourself.\n`);
  assert.equal(s.ids().length, 6);
  // no daily cap: 25 jobs today, all more than an hour ago, and the next one starts
  const t = sandbox();
  const day = stamp(new Date()).slice(0, 8);
  for (let i = 0; i < 25; i++) {
    const id = `${day}-0000${pad(i)}-old-${i}`;
    fs.mkdirSync(path.join(t.work, id), { recursive: true });
    fs.writeFileSync(path.join(t.work, id, 'meta.json'), JSON.stringify({ id, status: 'done', from: 'gemini', project: '~/Projects/app', project_real: t.proj,
      created_at: new Date(Date.now() - (180 + i) * MIN).toISOString(), finished_at: new Date(Date.now() - (179 + i) * MIN).toISOString() }));
  }
  const was = process.env.WK_HOME;
  process.env.WK_HOME = t.wk;   // jobsToday reads the job folders of the WK_HOME it is given
  try { assert.ok(wkc.jobsToday() >= 25, 'the old cap of 20 a day would refuse the next job'); } finally { process.env.WK_HOME = was; }
  r = start(t);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(t.calls(), 1);
  // the cap is still there for an owner who sets one (WK_CLAUDE_DAILY_MAX)
  r = start(t, { WK_CLAUDE_DAILY_MAX: '20' });
  assert.equal(r.status, 4);
  assert.equal(r.stdout, 'Not started: today\'s limit of 20 Claude jobs is reached (WK_CLAUDE_DAILY_MAX). Tell the owner.\n');
});

test('end to end: three jobs fail, the fourth is held; after the hold the trial fails and its runner puts the card up', async () => {
  const s = sandbox();
  const fast = { WK_CLAUDE_MINUTE_MS: '100', WK_CLAUDE_TIMEOUT_MIN: '600', FAKE_MODE: 'crash' };   // an hour is 6 s
  for (let i = 0; i < 3; i++) {
    const r = start(s, fast);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /^Claude could not finish job \S+ \(\d+ min\): Claude Code/m);
  }
  let r = start(s, fast);
  assert.equal(r.status, 4, r.stdout + r.stderr);
  assert.match(r.stdout, /^Not started: 3 Claude jobs in a row failed/);
  assert.deepEqual(s.cards(), []);
  const last = s.meta(s.ids().at(-1));
  const holdEnds = Date.parse(last.finished_at) + 60 * 100;
  while (Date.now() < holdEnds + 50) await new Promise(res => setTimeout(res, 100));
  r = start(s, fast);   // the trial
  assert.equal(r.status, 1, r.stdout + r.stderr);
  // the runner raises the card just after it writes the job's end, so wait a moment for it
  for (const end = Date.now() + 10000; !s.cards().length && Date.now() < end;) await new Promise(res => setTimeout(res, 50));
  const cards = s.cards();
  assert.equal(cards.length, 1, 'the trial\'s runner raised the card');
  assert.equal(cards[0].title, 'Claude jobs keep failing: new jobs are on hold');
  r = start(s, fast);
  assert.equal(r.status, 4, r.stdout + r.stderr);
  assert.match(r.stdout, /^Not started: Claude jobs keep failing .*; a card on the owner's board says so\./);
  assert.equal(s.cards().length, 1);
  assert.equal(s.calls(), 4);
});
