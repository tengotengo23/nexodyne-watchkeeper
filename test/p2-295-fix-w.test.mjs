// P2-295 fix round FW: the checker (bin/wk-watch.mjs). W1 the schedule checks in but hands nothing out; W2 tasks that
// take put on hold; W3 the merge pass's time limit; W4 plain words for every merge wait; W5 a merge wait tells the Mac
// once; W6 last_recovered_at as a number. Everything runs in a temporary HOME and WK_HOME with fixture files in the
// contract's exact form (contract FA). osascript, agy, claude and gemini on PATH are fakes that only write a marker.
import nodeTest from 'node:test';
// These tests run sh stubs; on Windows each one is skipped with the reason.
const UNIX_ONLY = process.platform === 'win32' && 'needs sh stub scripts (osascript, sh -c), which Windows does not run';
const test = UNIX_ONLY ? (name, o, f) => nodeTest(name, { ...(typeof o === 'object' && o ? o : {}), skip: UNIX_ONLY }, typeof o === 'function' ? o : f) : nodeTest;
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WATCH = path.join(root, 'bin', 'wk-watch.mjs');
const AGENTS = ['agy', 'claude', 'gemini'];
const W = await import(WATCH);
const G = await import(path.join(root, 'bin', 'gemini-lib.mjs'));
const made = [];
nodeTest.after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

function sandbox() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wk-p2-295-fw-'))); made.push(base);
  const s = { base, home: path.join(base, 'home'), wk: path.join(base, 'home', '.wk'), bin: path.join(base, 'fakebin'), marks: path.join(base, 'marks') };
  for (const d of [s.home, s.wk, s.bin, s.marks, path.join(s.wk, 'bridge')]) fs.mkdirSync(d, { recursive: true });
  for (const name of [...AGENTS, 'osascript', 'notify-send', 'launchctl', 'systemctl']) {
    fs.writeFileSync(path.join(s.bin, name), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${path.join(s.marks, name)}'\nexit 0\n`, { mode: 0o755 });
  }
  s.passes = path.join(s.marks, 'passes');
  s.watchdog = path.join(base, 'fake-watchdog.mjs');
  fs.writeFileSync(s.watchdog, `import fs from 'node:fs';
export function runWatchdogCli(args) {
  fs.appendFileSync(${JSON.stringify(s.passes)}, 'recover ' + args.join(' ') + '\\n');
  process.stdout.write(JSON.stringify({ recovered: [] }));
  return 0;
}
`);
  s.taskScript = path.join(base, 'fake-task.mjs');
  fs.writeFileSync(s.taskScript, `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(s.passes)}, 'automerge ' + process.argv.slice(2).join(' ') + '\\n');
if (process.env.FAKE_AUTOMERGE_SLEEP_MS) await new Promise(r => setTimeout(r, Number(process.env.FAKE_AUTOMERGE_SLEEP_MS)));
console.log(JSON.stringify([]));
process.exit(Number(process.env.FAKE_AUTOMERGE_EXIT || 0));
`);
  s.config = (c = {}) => { const f = path.join(base, 'gemini.json'); fs.writeFileSync(f, JSON.stringify({ quiet_hours: [0, 0], notify_new_tasks: 'off', ...c })); return f; };
  s.env = (extra = {}) => ({ PATH: `${s.bin}:/usr/bin:/bin`, HOME: s.home, WK_HOME: s.wk, TMPDIR: os.tmpdir(), WK_WATCH_PLATFORM: 'darwin',
    WK_OSASCRIPT: path.join(s.bin, 'osascript'), WK_WATCH_WATCHDOG_MODULE: s.watchdog, WK_WATCH_TASK_SCRIPT: s.taskScript, ...extra });
  s.mark = name => { try { return fs.readFileSync(path.join(s.marks, name), 'utf8').split('\n').filter(Boolean); } catch { return []; } };
  s.noAgents = () => { for (const a of AGENTS) assert.deepEqual(s.mark(a), [], `${a} must never be started`); };
  s.run = (args, extra = {}) => spawnSync(process.execPath, [WATCH, ...args], { env: s.env(extra), encoding: 'utf8', timeout: 60000 });
  s.task = (id, meta = {}) => {
    const d = path.join(s.wk, 'tasks', id); fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'meta.json'), JSON.stringify({ id, status: 'queued', title: `title of ${id}`, ...meta }));
    return d;
  };
  s.setTask = (id, patch) => { const f = path.join(s.wk, 'tasks', id, 'meta.json'); fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), ...patch })); };
  // Contract (a): the check-in record, its time is the file's mtime.
  s.checkinJ = (when, obj) => { const f = path.join(s.wk, 'bridge', 'automation-last'); fs.writeFileSync(f, typeof obj === 'string' ? obj : JSON.stringify(obj)); const d = new Date(when); fs.utimesSync(f, d, d); };
  // Contract (b): a hold file.
  s.hold = (id, obj) => fs.writeFileSync(path.join(s.wk, 'tasks', id, 'hold'), JSON.stringify(obj));
  s.unhold = id => fs.rmSync(path.join(s.wk, 'tasks', id, 'hold'), { force: true });
  s.watch = () => JSON.parse(fs.readFileSync(path.join(s.wk, 'watch.json'), 'utf8'));
  // Notices the fake osascript received whose words contain this text.
  s.notices = text => s.mark('osascript').filter(l => l.includes(text));
  return s;
}

// In-process passes: WK_HOME points into the sandbox for the call only; no recover pass; notices go to the fake osascript.
async function inproc(s, fn) {
  const keys = ['HOME', 'WK_HOME', 'WK_WATCH_NOTIFY', 'WK_WATCH_RECOVER_S', 'WK_WATCH_CONFIG', 'WK_OSASCRIPT', 'WK_WATCH_PLATFORM', 'WK_WATCH_TASK_SCRIPT', 'WK_WATCH_WATCHDOG_MODULE'];
  const keep = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  Object.assign(process.env, { HOME: s.home, WK_HOME: s.wk, WK_WATCH_NOTIFY: '1', WK_WATCH_RECOVER_S: '0', WK_OSASCRIPT: path.join(s.bin, 'osascript'), WK_WATCH_PLATFORM: 'darwin',
    WK_WATCH_TASK_SCRIPT: s.taskScript, WK_WATCH_WATCHDOG_MODULE: s.watchdog });
  delete process.env.WK_WATCH_CONFIG;
  try { return await fn(); } finally { for (const [k, v] of Object.entries(keep)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}
const cards = s => inproc(s, () => G.readSuggestions(NOW.getTime()));
// Follow-up 2 (rule S1): the checker ran all the time, so watch.json's ended_at is a few seconds before the next pass.
const ranUntil = (s, when, patch = {}) => { const f = path.join(s.wk, 'watch.json'); let w = {}; try { w = JSON.parse(fs.readFileSync(f, 'utf8')); } catch {} fs.writeFileSync(f, JSON.stringify({ ...w, ended_at: new Date(when - 5e3).toISOString(), ...patch })); };
// A fixed local noon, so quiet hours [22, 8] never cover it by chance.
const NOW = (() => { const d = new Date(); d.setHours(12, 0, 0, 0); return d; })();
const at = (ms, from = NOW) => new Date(from.getTime() + ms);
const MIN = 60e3, HOUR = 3600e3;
const CFG = { quiet_hours: [0, 0], notify_new_tasks: 'off' };
const T = NOW.getTime();

// ================================================================ W1: the schedule checks in but hands nothing out
const NH_TITLE = "Gemini's schedule runs but takes no work";
const nh = o => W.decideNoHandout({ now: T, afterMin: 45, repeatH: 24, quiet: [0, 0], waiting: [{ id: 'a', since: T - 2 * HOUR }], checkinAt: T - 5 * MIN, outcome: 'error', alive: 0, prev: null, ...o });

test('W1 pure: an error or empty check-in with tasks waiting opens one incident and alerts', () => {
  for (const outcome of ['error', 'empty']) {
    const d = nh({ outcome });
    assert.equal(d.alert, true, outcome);
    assert.equal(d.no_handout.since, NOW.toISOString());
    assert.equal(d.no_handout.alerts, 1);
    assert.equal(d.no_handout.outcome, outcome);
    assert.equal(d.no_handout.waiting, 1);
    assert.equal(d.count, 1);
    assert.equal(d.waitMs, 2 * HOUR);
  }
});

test('W1 pure: handed, busy, stopped and unknown outcomes never raise it', () => {
  for (const outcome of ['handed', 'busy', 'stopped', null, undefined, 'something new']) {
    const d = nh({ outcome });
    assert.equal(d.alert, false, String(outcome));
    assert.equal(d.no_handout, null, String(outcome));
  }
});

test('W1 pure: each condition is needed', () => {
  assert.equal(nh({ afterMin: 0 }).alert, false, 'switched off');
  assert.equal(nh({ waiting: [] }).alert, false, 'nothing waits');
  assert.equal(nh({ waiting: [{ id: 'a', since: T - 30 * MIN }] }).alert, false, 'not waiting long enough');
  assert.equal(nh({ alive: 1 }).alert, false, 'a taken task is alive');
  assert.equal(nh({ checkinAt: 0 }).alert, false, 'never checked in (that is the stuck alert)');
  assert.equal(nh({ checkinAt: T - 50 * MIN }).alert, false, 'the check-in is older than the limit');
  assert.equal(nh({ waiting: [{ id: 'a', since: T - 2 * HOUR }], checkinAt: T - 5 * MIN }).alert, true);
  // The check-in must come after the longest-waiting task was queued.
  assert.equal(nh({ waiting: [{ id: 'a', since: T - 40 * MIN - 6 * MIN }], afterMin: 45, checkinAt: T - 47 * MIN }).alert, false);
  assert.equal(W.decideNoHandout({ now: T, afterMin: 45, waiting: [{ id: 'a', since: T - 46 * MIN }], checkinAt: T - 44 * MIN, outcome: 'error', quiet: [0, 0] }).alert, true);
  assert.equal(W.decideNoHandout({ now: T, afterMin: 45, waiting: [{ id: 'a', since: T - 46 * MIN }], checkinAt: T - 47 * MIN, outcome: 'error', quiet: [0, 0] }).alert, false);
});

test('W1 pure: repeats after repeatH, quiet hours defer the alert, and it closes for each reason', () => {
  const first = nh({});
  const again = nh({ now: T + HOUR, checkinAt: T + 55 * MIN, prev: first.no_handout });
  assert.equal(again.alert, false, 'no repeat within repeatH');
  assert.equal(again.no_handout.since, first.no_handout.since);
  const later = nh({ now: T + 25 * HOUR, checkinAt: T + 25 * HOUR - 5 * MIN, prev: first.no_handout });
  assert.equal(later.alert, true);
  assert.equal(later.no_handout.alerts, 2);
  // Quiet hours: the incident opens unalerted, and the first pass after them alerts.
  const q = new Date(NOW); q.setHours(23, 0, 0, 0);
  const hushed = W.decideNoHandout({ now: q.getTime(), afterMin: 45, quiet: [22, 8], waiting: [{ id: 'a', since: q.getTime() - 2 * HOUR }], checkinAt: q.getTime() - 5 * MIN, outcome: 'empty' });
  assert.equal(hushed.alert, false);
  assert.ok(hushed.no_handout);
  assert.equal(hushed.no_handout.alerted_at, null);
  const morning = q.getTime() + 9 * HOUR + 5 * MIN;
  const woke = W.decideNoHandout({ now: morning, afterMin: 45, quiet: [22, 8], waiting: [{ id: 'a', since: q.getTime() - 2 * HOUR }], checkinAt: morning - 5 * MIN, outcome: 'empty', prev: hushed.no_handout });
  assert.equal(woke.alert, true);
  // Closing.
  const c1 = nh({ now: T + HOUR, waiting: [], prev: first.no_handout });
  assert.equal(c1.no_handout, null); assert.ok(c1.closed); assert.equal(c1.closeWhy, 'resolved: no task waits any more');
  const c2 = nh({ now: T + HOUR, checkinAt: T + 50 * MIN, outcome: 'handed', prev: first.no_handout });
  assert.equal(c2.no_handout, null); assert.ok(c2.closed); assert.equal(c2.closeWhy, 'resolved: the schedule handed out a task');
  const c3 = nh({ now: T + HOUR, checkinAt: T + 50 * MIN, outcome: 'busy', prev: first.no_handout });
  assert.equal(c3.no_handout, null); assert.ok(c3.closed); assert.equal(c3.closeWhy, 'resolved: the schedule no longer reports a problem');
  const c4 = nh({ afterMin: 0, prev: first.no_handout });
  assert.equal(c4.no_handout, null); assert.ok(c4.closed);
});

test('W1: a failing take raises one notice and one card, not the stuck alert; a handed check-in closes it', async () => {
  const s = sandbox();
  const id = '20261130-100000-waits';
  s.task(id, { queued_at: at(-2 * HOUR).toISOString() });
  s.checkinJ(at(-5 * MIN), { time: at(-5 * MIN).toISOString(), command: 'take', run: null, outcome: 'error', reason: 'git failed' });
  const r1 = await inproc(s, () => W.check({ now: NOW, config: CFG }));
  assert.equal(r1.alerts.stuck.alert, false, JSON.stringify(r1.alerts));
  assert.equal(r1.alerts.no_handout.alert, true, JSON.stringify(r1.alerts));
  assert.ok(r1.alerts.no_handout.card);
  assert.equal(s.notices(NH_TITLE).length, 1);
  assert.equal(s.notices('has not picked up work').length, 0);
  const n = s.notices(NH_TITLE)[0];
  assert.ok(n.includes('1 task waits, the longest for 2 h. The Antigravity schedule last checked in at 11:55 and answered: git failed. See the tasks and their state: node bin/wk-task.mjs list'), n);
  let c = await cards(s);
  assert.equal(c.length, 1);
  assert.equal(c[0].title, NH_TITLE);
  assert.equal(s.watch().no_handout.since, NOW.toISOString());
  assert.equal(s.watch().no_handout.outcome, 'error');
  // The next pass: the same incident, nothing new.
  s.checkinJ(at(25 * MIN), { time: at(25 * MIN).toISOString(), command: 'take', run: null, outcome: 'error', reason: 'git failed' });
  const r2 = await inproc(s, () => W.check({ now: at(30 * MIN), config: CFG }));
  assert.equal(r2.alerts.no_handout.alert, false);
  assert.equal(s.notices(NH_TITLE).length, 1);
  assert.equal((await cards(s)).length, 1);
  // A handed check-in closes the incident and its card.
  s.checkinJ(at(55 * MIN), { time: at(55 * MIN).toISOString(), command: 'take', run: 'r1', outcome: 'handed', reason: null });
  const r3 = await inproc(s, () => W.check({ now: at(60 * MIN), config: CFG }));
  assert.equal(r3.alerts.no_handout.closed.length, 1);
  assert.equal(s.watch().no_handout, null);
  c = await cards(s);
  assert.equal(c.length, 1);
  assert.equal(c[0].state, 'ok', 'the card is closed');
  assert.equal(c[0].decision.text, 'resolved: the schedule handed out a task');
  s.noAgents();
});

test('W1: empty with no reason uses the plain sentence; an old check-in file without outcome never alerts', async () => {
  const s = sandbox();
  s.task('20261130-100000-waits', { queued_at: at(-2 * HOUR).toISOString() });
  s.checkinJ(at(-5 * MIN), { time: at(-5 * MIN).toISOString(), command: 'take', run: null, outcome: 'empty', reason: null });
  await inproc(s, () => W.check({ now: NOW, config: CFG }));
  const n = s.notices(NH_TITLE);
  assert.equal(n.length, 1);
  assert.ok(n[0].includes('answered: it found nothing to take although tasks wait. See the tasks'), n[0]);
  for (const old of ['{}', 'not json at all', JSON.stringify({ time: NOW.toISOString(), command: 'inbox' })]) {
    const u = sandbox();
    u.task('20261130-100000-waits', { queued_at: at(-2 * HOUR).toISOString() });
    u.checkinJ(at(-5 * MIN), old);
    const r = await inproc(u, () => W.check({ now: NOW, config: CFG }));
    assert.equal(r.alerts.no_handout.alert, false, old);
    assert.equal(r.alerts.stuck.alert, false, old);
    assert.deepEqual(u.notices('Gemini'), [], old);
    assert.equal(u.watch().no_handout ?? null, null);
  }
});

test('W1: during a stuck alert the no-handout notice is held back', async () => {
  // The stuck alert needs no fresh check-in; a stale error check-in cannot open the new incident at the same time.
  const s = sandbox();
  s.task('20261130-100000-waits', { queued_at: at(-3 * HOUR).toISOString() });
  s.checkinJ(at(-2 * HOUR), { time: at(-2 * HOUR).toISOString(), command: 'take', run: null, outcome: 'error', reason: 'git failed' });
  const r = await inproc(s, () => W.check({ now: NOW, config: CFG }));
  assert.equal(r.alerts.stuck.alert, true);
  assert.equal(r.alerts.no_handout.alert, false);
  assert.equal(s.notices(NH_TITLE).length, 0);
});

// ---------------------------------------------------------------- Follow-up F1: the inbox check-in ('seen', 'idle')
const inboxJ = (s, when, outcome, waiting) => s.checkinJ(when, { time: new Date(when).toISOString(), command: 'inbox', run: null, outcome, reason: null, waiting });

test('F1: a fresh seen check-in leaves an open incident exactly as it is; error again keeps the one incident', async () => {
  const s = sandbox();
  s.task('20261130-100000-waits', { queued_at: at(-2 * HOUR).toISOString() });
  s.checkinJ(at(-5 * MIN), { time: at(-5 * MIN).toISOString(), command: 'take', run: null, outcome: 'error', reason: 'git failed' });
  await inproc(s, () => W.check({ now: NOW, config: CFG }));
  assert.equal(s.notices(NH_TITLE).length, 1);
  // The Desk's inbox check-in a few seconds before its take: undecided, so nothing changes but the count.
  s.task('20261130-100100-second', { queued_at: at(-90 * MIN).toISOString() });
  inboxJ(s, at(25 * MIN), 'seen', 2);
  const r = await inproc(s, () => W.check({ now: at(26 * MIN), config: CFG }));
  assert.equal(r.alerts.no_handout.alert, false);
  assert.deepEqual(r.alerts.no_handout.closed, [], 'no card closed');
  const w = s.watch().no_handout;
  assert.ok(w, 'the incident is still open');
  assert.equal(w.since, NOW.toISOString());
  assert.equal(w.outcome, 'error', 'kept as it was');
  assert.equal(w.waiting, 2, 'only the count is updated');
  let c = await cards(s);
  assert.equal(c.length, 1);
  assert.notEqual(c[0].state, 'ok', 'the card is still open');
  // The take answers error again: still one incident, one notice in total.
  s.checkinJ(at(55 * MIN), { time: at(55 * MIN).toISOString(), command: 'take', run: null, outcome: 'error', reason: 'git failed' });
  await inproc(s, () => W.check({ now: at(56 * MIN), config: CFG }));
  assert.equal(s.watch().no_handout.since, NOW.toISOString());
  assert.equal(s.notices(NH_TITLE).length, 1);
  c = await cards(s);
  assert.equal(c.length, 1);
  assert.notEqual(c[0].state, 'ok');
  // A young seen still closes the incident when no task waits any more.
  s.setTask('20261130-100000-waits', { status: 'taken' }); s.setTask('20261130-100100-second', { status: 'taken' });
  inboxJ(s, at(60 * MIN), 'seen', 0);
  const r3 = await inproc(s, () => W.check({ now: at(61 * MIN), config: CFG }));
  assert.equal(r3.alerts.no_handout.closed.length, 1);
  assert.equal((await cards(s))[0].decision.text, 'resolved: no task waits any more');
  s.noAgents();
});

test('F1: a seen check-in older than the grace time, with a task waiting, raises one notice and one card', async () => {
  const s = sandbox();
  s.task('20261130-100000-waits', { queued_at: at(-2 * HOUR).toISOString() });
  inboxJ(s, at(-15 * MIN), 'seen', 1);
  const r = await inproc(s, () => W.check({ now: NOW, config: CFG }));
  assert.equal(r.alerts.no_handout.alert, true, JSON.stringify(r.alerts));
  const n = s.notices(NH_TITLE);
  assert.equal(n.length, 1);
  const why = 'answered: it saw the waiting tasks but took none. A question from Antigravity may be waiting for your answer there. See the tasks';
  assert.ok(n[0].includes(why), n[0]);
  const c = await cards(s);
  assert.equal(c.length, 1);
  assert.ok(c[0].detail.includes(why), c[0].detail);
  // The grace time is min(10 minutes, stuck_after_min / 2): with 12 minutes, a seen 7 minutes old already holds.
  assert.equal(W.decideNoHandout({ now: T, afterMin: 12, quiet: [0, 0], waiting: [{ id: 'a', since: T - HOUR }], checkinAt: T - 7 * MIN, outcome: 'seen' }).alert, true);
  assert.equal(W.decideNoHandout({ now: T, afterMin: 12, quiet: [0, 0], waiting: [{ id: 'a', since: T - HOUR }], checkinAt: T - 5 * MIN, outcome: 'seen' }).alert, false);
  s.noAgents();
});

test('F1: a seen check-in younger than the grace time, with no open incident, does nothing', async () => {
  const s = sandbox();
  s.task('20261130-100000-waits', { queued_at: at(-2 * HOUR).toISOString() });
  inboxJ(s, at(-3 * MIN), 'seen', 1);
  const r = await inproc(s, () => W.check({ now: NOW, config: CFG }));
  assert.equal(r.alerts.no_handout.alert, false);
  assert.equal(s.watch().no_handout ?? null, null);
  assert.deepEqual(s.notices('Gemini'), []);
  assert.deepEqual(await cards(s), []);
  const d = nh({ outcome: 'seen', checkinAt: T - 9 * MIN });
  assert.equal(d.no_handout, null);
  assert.equal(d.closed, null);
});

test('F2: a hold that ended two minutes ago starts the wait then, so a task queued two hours ago raises no incident', async () => {
  const s = sandbox();
  const id = '20261130-100200-held';
  s.task(id, { queued_at: at(-2 * HOUR).toISOString() });
  s.hold(id, { at: at(-2 * HOUR).toISOString(), until: at(-2 * MIN).toISOString(), note: 'owner' });
  s.checkinJ(at(-10 * MIN), { time: at(-10 * MIN).toISOString(), command: 'take', run: null, outcome: 'empty', reason: null });
  const w = await inproc(s, () => W.waitingTasks(undefined, NOW.getTime()));
  assert.equal(w.length, 1, 'the ended hold no longer hides the task');
  assert.equal(w[0].since, at(-2 * MIN).getTime(), 'the wait starts when the hold ended');
  const r = await inproc(s, () => W.check({ now: NOW, config: CFG }));
  assert.equal(r.alerts.no_handout.alert, false);
  assert.equal(s.watch().no_handout ?? null, null, 'no incident');
  assert.equal(s.notices(NH_TITLE).length, 0);
  s.noAgents();
});

test('F2: a hold that ended an hour ago, with an empty check-in five minutes ago, raises one incident', async () => {
  const s = sandbox();
  const id = '20261130-100300-held';
  s.task(id, { queued_at: at(-3 * HOUR).toISOString() });
  s.hold(id, { at: at(-3 * HOUR).toISOString(), until: at(-HOUR).toISOString(), note: 'owner' });
  s.checkinJ(at(-5 * MIN), { time: at(-5 * MIN).toISOString(), command: 'take', run: null, outcome: 'empty', reason: null });
  const w = await inproc(s, () => W.waitingTasks(undefined, NOW.getTime()));
  assert.equal(w[0].since, at(-HOUR).getTime());
  const r = await inproc(s, () => W.check({ now: NOW, config: CFG }));
  assert.equal(r.alerts.no_handout.alert, true);
  assert.equal(s.notices(NH_TITLE).length, 1);
  assert.equal((await cards(s)).length, 1);
  s.noAgents();
});

test('F1: an idle check-in closes an open incident, like handed, busy and stopped', async () => {
  const first = nh({});
  const d = nh({ now: T + HOUR, checkinAt: T + 59 * MIN, outcome: 'idle', prev: first.no_handout });
  assert.equal(d.no_handout, null);
  assert.ok(d.closed);
  assert.equal(d.closeWhy, 'resolved: the schedule no longer reports a problem');
  const s = sandbox();
  s.task('20261130-100000-waits', { queued_at: at(-2 * HOUR).toISOString() });
  s.checkinJ(at(-5 * MIN), { time: at(-5 * MIN).toISOString(), command: 'take', run: null, outcome: 'empty', reason: null });
  await inproc(s, () => W.check({ now: NOW, config: CFG }));
  inboxJ(s, at(9 * MIN), 'idle', 0);
  const r = await inproc(s, () => W.check({ now: at(10 * MIN), config: CFG }));
  assert.equal(r.alerts.no_handout.closed.length, 1);
  assert.equal(s.watch().no_handout, null);
  assert.equal((await cards(s))[0].state, 'ok');
});

// ================================================================ W2: tasks that take put on hold
const TH_TITLE = 'A task for Gemini is on hold';

test('W2: take holds and the owner hold both leave the task out of waitingTasks', async () => {
  const s = sandbox();
  s.task('20261130-100000-free', { queued_at: at(-2 * HOUR).toISOString() });
  s.task('20261130-100001-take', { queued_at: at(-2 * HOUR).toISOString() });
  s.task('20261130-100002-owner', { queued_at: at(-2 * HOUR).toISOString() });
  s.hold('20261130-100001-take', { by: 'take', reason: 'repo-gone', folder: '/nowhere/repo', until: null });
  s.hold('20261130-100002-owner', { at: NOW.toISOString(), until: null, note: 'wait' });
  const w = await inproc(s, () => W.waitingTasks());
  assert.deepEqual(w.map(x => x.id), ['20261130-100000-free']);
});

test('W2: one notice per task and reason, none for the owner hold, quiet hours defer it', async () => {
  const s = sandbox();
  const a = '20261130-100001-take', b = '20261130-100002-take', o = '20261130-100003-owner';
  for (const id of [a, b, o]) s.task(id, { queued_at: at(-10 * MIN).toISOString() });
  s.hold(a, { by: 'take', reason: 'repo-gone', folder: path.join(s.home, 'gone-repo'), until: null });
  s.hold(b, { by: 'take', reason: 'folder-exists', folder: path.join(s.wk, 'worktrees', 'x-a1'), until: null });
  s.hold(o, { at: NOW.toISOString(), until: null, note: 'owner' });
  // Quiet hours first: nothing is sent and nothing is remembered as told.
  const q = await inproc(s, () => W.check({ now: NOW, config: { ...CFG, quiet_hours: [11, 13] } }));
  assert.equal(s.notices(TH_TITLE).length, 0);
  assert.deepEqual(q.alerts.take_holds.told, []);
  // The first pass after them: one notice for both.
  ranUntil(s, at(2 * HOUR).getTime());   // follow-up 2 set-up: the checker ran all the time
  const r1 = await inproc(s, () => W.check({ now: at(2 * HOUR), config: CFG }));
  const n = s.notices(TH_TITLE);
  assert.equal(n.length, 1);
  assert.ok(n[0].includes(`"title of ${a}": the repository folder ~/gone-repo is gone. Put it back, or drop the task: wk-task discard ${a}. And 1 more.`), n[0]);
  assert.deepEqual(r1.alerts.take_holds.told.sort(), [a, b]);
  assert.deepEqual(s.watch().take_holds_told, { [a]: 'repo-gone', [b]: 'folder-exists' });
  // The next pass: nothing new.
  ranUntil(s, at(2 * HOUR + 30 * MIN).getTime());
  await inproc(s, () => W.check({ now: at(2 * HOUR + 30 * MIN), config: CFG }));
  assert.equal(s.notices(TH_TITLE).length, 1);
  // A new reason for one task tells again; a lifted hold is pruned.
  s.hold(a, { by: 'take', reason: 'not-git', folder: path.join(s.home, 'gone-repo'), until: null });
  s.unhold(b);
  ranUntil(s, at(3 * HOUR).getTime());
  await inproc(s, () => W.check({ now: at(3 * HOUR), config: CFG }));
  const n2 = s.notices(TH_TITLE);
  assert.equal(n2.length, 2);
  assert.ok(n2[1].includes(`"title of ${a}": the folder ~/gone-repo is not a git repository any more. Restore it, or drop the task: wk-task discard ${a}.`), n2[1]);
  assert.deepEqual(s.watch().take_holds_told, { [a]: 'not-git' });
  // The lifted task b now waits 3 h 10 min with no check-in: the stuck alert's card is right; no card comes from the hold step.
  const c = await cards(s);
  assert.deepEqual(c.map(x => x.title), ['Gemini has not picked up work for 3 h 10 min'], 'never a hold card here (take raised it)');
  assert.ok(fs.existsSync(path.join(s.home)), 'nothing moved');
  s.noAgents();
});

test('W2: the folder-exists words, and a task no longer queued is pruned', async () => {
  const s = sandbox();
  const b = '20261130-100002-take';
  s.task(b, { queued_at: at(-10 * MIN).toISOString() });
  const folder = path.join(s.wk, 'worktrees', 'x-a1');
  s.hold(b, { by: 'take', reason: 'folder-exists', folder, until: null });
  await inproc(s, () => W.check({ now: NOW, config: CFG }));
  const n = s.notices(TH_TITLE);
  assert.ok(n[0].includes(`"title of ${b}": a leftover folder is in the way: ~/.wk/worktrees/x-a1. Look at it and move it away; the next take lifts the hold by itself.`), n[0]);
  s.setTask(b, { status: 'discarded' });
  await inproc(s, () => W.check({ now: at(10 * MIN), config: CFG }));
  assert.deepEqual(s.watch().take_holds_told, {});
});

// ================================================================ W6: last_recovered_at as milliseconds or ISO text
test('W6: msOf reads milliseconds and ISO text; anything else is 0', () => {
  assert.equal(W.msOf(T), T);
  assert.equal(W.msOf(new Date(T).toISOString()), T);
  for (const v of [undefined, null, '', 'not a date', NaN, Infinity, {}, []]) assert.equal(W.msOf(v), 0, String(v));
});

test('W6: waitingTasks counts a recovery written as milliseconds (core/watchdog.py) and as ISO text', async () => {
  const s = sandbox();
  s.task('20261130-100000-ms', { queued_at: at(-3 * HOUR).toISOString(), last_recovered_at: at(-20 * MIN).getTime() });
  s.task('20261130-100001-iso', { queued_at: at(-3 * HOUR).toISOString(), last_recovered_at: at(-30 * MIN).toISOString() });
  s.task('20261130-100002-none', { queued_at: at(-3 * HOUR).toISOString() });
  const w = Object.fromEntries((await inproc(s, () => W.waitingTasks())).map(x => [x.id, x.since]));
  assert.equal(w['20261130-100000-ms'], at(-20 * MIN).getTime());
  assert.equal(w['20261130-100001-iso'], at(-30 * MIN).getTime());
  assert.equal(w['20261130-100002-none'], at(-3 * HOUR).getTime());
  // A task recovered 20 minutes ago (milliseconds) has not waited past 45 minutes: no stuck alert for it alone.
  const s2 = sandbox();
  s2.task('20261130-100000-ms', { queued_at: at(-3 * HOUR).toISOString(), last_recovered_at: at(-20 * MIN).getTime() });
  const r = await inproc(s2, () => W.check({ now: NOW, config: CFG }));
  assert.equal(r.alerts.stuck.alert, false, JSON.stringify(r.alerts));
});

// ================================================================ W4: plain words for every merge wait code
test('W4: reasonSentence covers every contract (c) code in plain words, never a bare code', async () => {
  const s = sandbox();
  const repo = path.join(s.home, 'site');
  const rs = (reason, extra = {}, meta = {}) => inproc(s, () => W.reasonSentence({ repo, base_branch: 'main', merge_wait: { reason, at: NOW.toISOString(), msg: '', files: [], ...extra }, ...meta }));
  assert.equal(await rs('staged', { files: ['a.js', 'b.css'] }), '~/site has staged changes that are not committed: a.js, b.css. Commit or stash them there.');
  assert.equal(await rs('dirty', { files: ['index.html'] }), '~/site has changes that are not committed: index.html. Commit or stash them there.');
  assert.equal(await rs('dirty', { files: [] }, { repo: null }), 'Your repository has changes that are not committed. Commit or stash them there.');
  assert.equal(await rs('merge-in-progress'), 'A merge is under way in ~/site. Finish it or abort it there (git merge --abort).');
  assert.equal(await rs('checking'), 'Watchkeeper was checking this change and has not finished.');
  assert.equal(await rs('environment', { msg: 'npm is not installed.' }), 'npm is not installed.', 'F4: wk-task\'s own line, as it is');
  assert.equal(await rs('environment'), 'The check could not run because a tool or a module is missing.');
  assert.equal(await rs('repository busy'), 'Another Watchkeeper command was working in your repository.');
  assert.equal(await rs('check folder'), 'Watchkeeper could not check the change in its own folder yet.');
  assert.equal(await rs('merge did not start'), 'The merge did not start.');
  assert.equal(await rs('branch kept moving'), 'Your branch kept moving while Watchkeeper checked the change.');
  assert.equal(await rs('no branch'), 'Your repository is on no branch right now (a detached HEAD).');
  assert.match(await rs('other branch'), /Gemini started this task on/);
  // Unknown codes: the stored msg (one line, 300 characters at most), else the plain fallback; never the code word.
  assert.equal(await rs('weird-code', { msg: 'The remote\nrefused the push' }), 'The remote refused the push.');
  const long = await rs('weird-code', { msg: 'x'.repeat(500) });
  assert.ok(long.length <= 301 && !long.includes('weird-code'), long);
  assert.equal(await rs('weird-code'), 'Watchkeeper is waiting to merge this change.');
  assert.equal(await inproc(s, () => W.reasonSentence({})), 'Watchkeeper is waiting to merge this change.');
});

// ================================================================ W5: a merge wait tells the Mac once
const MW_TITLE = 'Finished work waits to be merged';
const mw = (s, id, reason, extra = {}) => s.task(id, { status: 'verified', repo: path.join(s.home, 'site'), base_branch: 'main', attempt: 1,
  merge_wait: { reason, at: at(-1 * MIN).toISOString(), msg: '', files: [], ...extra } });

test('W5: a wait that needs the owner tells at first sight, once per task, attempt and reason; "and N more"', async () => {
  const s = sandbox();
  const a = '20261130-110001-staged', b = '20261130-110002-env';
  mw(s, a, 'staged', { files: ['a.js'] });
  mw(s, b, 'environment', { msg: 'npm is not installed' });
  const r1 = await inproc(s, () => W.check({ now: NOW, config: CFG }));
  const n = s.notices(MW_TITLE);
  assert.equal(n.length, 1, 'at most one notice per pass');
  assert.ok(n[0].includes(`"title of ${a}": ~/site has staged changes that are not committed: a.js. Commit or stash them there. And 1 more.`), n[0]);
  assert.deepEqual(r1.alerts.merge.told.sort(), [a, b]);
  assert.deepEqual(s.watch().merge_waits.told, { [`mergewait:${a}:a1`]: 'staged', [`mergewait:${b}:a1`]: 'environment' });
  // The next pass: nothing new.
  await inproc(s, () => W.check({ now: at(30 * MIN), config: CFG }));
  assert.equal(s.notices(MW_TITLE).length, 1);
  // A new reason for the same attempt tells again, with its step; a new attempt counts as a new wait.
  s.setTask(b, { merge_wait: { reason: 'no branch', at: at(40 * MIN).toISOString(), msg: '', files: [] } });
  await inproc(s, () => W.check({ now: at(45 * MIN), config: CFG }));
  const n2 = s.notices(MW_TITLE);
  assert.equal(n2.length, 2);
  assert.ok(n2[1].includes(`"title of ${b}": Your repository is on no branch right now (a detached HEAD). Switch ~/site back to the branch main; Watchkeeper then merges it by itself.`), n2[1]);
  assert.ok(!n2[1].includes('And '), 'only one wait was due');
  s.setTask(a, { attempt: 2 });
  await inproc(s, () => W.check({ now: at(50 * MIN), config: CFG }));
  assert.equal(s.notices(MW_TITLE).length, 3);
  assert.deepEqual(Object.keys(s.watch().merge_waits.told).sort(), [`mergewait:${a}:a2`, `mergewait:${b}:a1`], 'the old attempt is pruned');
  s.noAgents();
});

test('W5: a passing wait tells only when it is still there at a later pass, 10 minutes after it was first seen', async () => {
  const s = sandbox();
  const a = '20261130-110003-busy', c = '20261130-110004-odd';
  mw(s, a, 'repository busy');
  mw(s, c, 'weird-code', { msg: 'The remote refused the push' });
  await inproc(s, () => W.check({ now: NOW, config: CFG }));
  assert.equal(s.notices(MW_TITLE).length, 0, 'not at first sight');
  const seen = s.watch().merge_waits.seen;
  assert.deepEqual(seen[`mergewait:${a}:a1`], { reason: 'repository busy', at: NOW.toISOString() });
  await inproc(s, () => W.check({ now: at(5 * MIN), config: CFG }));
  assert.equal(s.notices(MW_TITLE).length, 0, 'still under 10 minutes');
  // The reason of c changes: its clock starts again.
  s.setTask(c, { merge_wait: { reason: 'check folder', at: at(6 * MIN).toISOString(), msg: '', files: [] } });
  await inproc(s, () => W.check({ now: at(7 * MIN), config: CFG }));
  const r = await inproc(s, () => W.check({ now: at(10 * MIN), config: CFG }));
  const n = s.notices(MW_TITLE);
  assert.equal(n.length, 1);
  assert.ok(n[0].includes(`"title of ${a}": Another Watchkeeper command was working in your repository. To merge it now: wk-task merge ${a}. To drop it: wk-task discard ${a}.`), n[0]);
  assert.deepEqual(r.alerts.merge.told, [a], 'c changed reason 4 minutes ago');
  await inproc(s, () => W.check({ now: at(17 * MIN), config: CFG }));
  const n2 = s.notices(MW_TITLE);
  assert.equal(n2.length, 2);
  assert.ok(n2[1].includes(`"title of ${c}": Watchkeeper could not check the change in its own folder yet. To merge it now: wk-task merge ${c}.`), n2[1]);
  // A wait that is gone is pruned from told and seen.
  s.setTask(a, { status: 'merged' });
  await inproc(s, () => W.check({ now: at(20 * MIN), config: CFG }));
  const w = s.watch().merge_waits;
  assert.deepEqual(Object.keys(w.told), [`mergewait:${c}:a1`]);
  assert.deepEqual(Object.keys(w.seen), [`mergewait:${c}:a1`]);
  s.noAgents();
});

test('W5: quiet hours hold the notice back and it goes out at the first pass after them; the card still waits for merge_wait_alert_h', async () => {
  const s = sandbox();
  const a = '20261130-110005-dirty';
  mw(s, a, 'dirty', { files: ['index.html'] });
  const q = await inproc(s, () => W.check({ now: NOW, config: { ...CFG, quiet_hours: [11, 13] } }));
  assert.equal(s.notices(MW_TITLE).length, 0);
  assert.deepEqual(q.alerts.merge.told, []);
  assert.deepEqual(s.watch().merge_waits.told, {});
  await inproc(s, () => W.check({ now: at(2 * HOUR), config: CFG }));
  assert.equal(s.notices(MW_TITLE).length, 1);
  assert.deepEqual(await cards(s), [], 'no card before merge_wait_alert_h');
});

test('F3: no branch without a base branch: Gemini started on no branch, and the step is to merge it yourself', async () => {
  const s = sandbox();
  const id = '20261130-110010-nobase';
  s.task(id, { status: 'verified', repo: path.join(s.home, 'site'), attempt: 1,
    merge_wait: { reason: 'no branch', at: at(-1 * MIN).toISOString(), msg: '', files: [] } });
  await inproc(s, () => W.check({ now: NOW, config: CFG }));
  const n = s.notices(MW_TITLE);
  assert.equal(n.length, 1);
  assert.ok(n[0].includes(`"title of ${id}": Gemini started this task while ~/site was on no branch, so Watchkeeper cannot tell where the change belongs. Check out the branch you want there, then merge it yourself: wk-task merge ${id}.`), n[0]);
  assert.ok(!n[0].includes('merges it by itself'), n[0]);
  await inproc(s, () => W.check({ now: at(7 * HOUR), config: CFG }));
  const c = (await cards(s)).filter(x => x.detail.includes(id));
  assert.equal(c.length, 1);
  assert.ok(c[0].detail.startsWith('Gemini started this task while ~/site was on no branch'), c[0].detail);
  assert.ok(!c[0].detail.includes('merges it by itself'), c[0].detail);
  s.noAgents();
});

test('F3: no branch with a base branch keeps the detached-HEAD sentence and the switch-back step', async () => {
  const s = sandbox();
  const id = '20261130-110011-base';
  mw(s, id, 'no branch');
  await inproc(s, () => W.check({ now: NOW, config: CFG }));
  const n = s.notices(MW_TITLE);
  assert.equal(n.length, 1);
  assert.ok(n[0].includes(`"title of ${id}": Your repository is on no branch right now (a detached HEAD). Switch ~/site back to the branch main; Watchkeeper then merges it by itself.`), n[0]);
  assert.ok(!n[0].includes('Gemini started this task while'), n[0]);
  s.noAgents();
});

test('F4: environment uses wk-task\'s own line once, with no step after it; with no line, the present words', async () => {
  const s = sandbox();
  const id = '20261130-110012-env';
  const line = 'The check needs pytest, which is not installed. Install it with pip install pytest; Watchkeeper checks again by itself.';
  mw(s, id, 'environment', { msg: line });
  await inproc(s, () => W.check({ now: NOW, config: CFG }));
  const n = s.notices(MW_TITLE);
  assert.equal(n.length, 1);
  assert.equal(n[0].split(line).length - 1, 1, 'the line appears once');
  assert.ok(!n[0].includes('Install what is missing'), n[0]);
  assert.ok(!n[0].includes('a tool or a module is missing'), n[0]);
  await inproc(s, () => W.check({ now: at(7 * HOUR), config: CFG }));
  const c = (await cards(s)).filter(x => x.detail.includes(line));
  assert.equal(c.length, 1);
  assert.equal(c[0].detail.split(line).length - 1, 1);
  assert.ok(!c[0].detail.includes('Install what is missing') && !c[0].detail.includes('To merge it now'), c[0].detail);
  // With an empty line: the present sentence and step.
  const m = { id, repo: path.join(s.home, 'site'), merge_wait: { reason: 'environment', msg: '' } };
  assert.equal(await W.reasonSentence(m), 'The check could not run because a tool or a module is missing.');
  assert.equal(W.mergeStep(m), 'Install what is missing; Watchkeeper then checks the change again by itself.');
  s.noAgents();
});

test('W5: mergeStep gives one step per code, and none where the sentence carries it', () => {
  const m = (reason, extra = {}) => ({ id: 'X', repo: '/nowhere/site', base_branch: 'main', merge_wait: { reason }, ...extra });
  for (const r of ['staged', 'dirty', 'merge-in-progress']) assert.equal(W.mergeStep(m(r)), '');
  assert.equal(W.mergeStep(m('other branch', { base_branch: '' })), 'Switch /nowhere/site back to its branch; Watchkeeper then merges it by itself.');
  assert.equal(W.mergeStep(m('environment')), 'Install what is missing; Watchkeeper then checks the change again by itself.');
  for (const r of ['repository busy', 'check folder', 'merge did not start', 'branch kept moving', 'checking', 'weird'])
    assert.equal(W.mergeStep(m(r)), 'To merge it now: wk-task merge X. To drop it: wk-task discard X.');
  for (const r of ['staged', 'dirty', 'merge-in-progress', 'no branch', 'other branch', 'environment']) assert.ok(W.MERGE_OWNER_CODES.has(r));
  assert.equal(W.MERGE_PASSING_MS, 10 * MIN);
});

// ---------------------------------------------------------------- W3: the merge pass's time limit
const MT_TITLE = 'The merge check does not finish';
const mt = o => W.decideMergeTimeout({ prev: { streak: 0, alerted: false, since: null }, ran: true, code: 124, quiet: false, now: T, ...o });

test('W3 pure: two timeouts in a row alert once per streak; a pass that did not run keeps the count; another result resets it', () => {
  const a = mt({});
  assert.deepEqual(a.merge_timeouts, { streak: 1, alerted: false, since: NOW.toISOString() });
  assert.equal(a.alert, false, 'one timeout is not yet an alert');
  const kept = mt({ prev: a.merge_timeouts, ran: false, code: undefined, now: T + 5 * MIN });
  assert.deepEqual(kept.merge_timeouts, a.merge_timeouts, 'no merge pass this time: nothing changes');
  assert.equal(kept.alert, false);
  const b = mt({ prev: a.merge_timeouts, now: T + 10 * MIN });
  assert.equal(b.alert, true);
  assert.deepEqual(b.merge_timeouts, { streak: 2, alerted: true, since: NOW.toISOString() }, 'the streak keeps its first time');
  const c = mt({ prev: b.merge_timeouts, now: T + 20 * MIN });
  assert.equal(c.alert, false, 'once per streak');
  assert.equal(c.merge_timeouts.streak, 3);
  for (const code of [0, 3, 1]) {
    const r = mt({ prev: c.merge_timeouts, code, now: T + 30 * MIN });
    assert.deepEqual(r.merge_timeouts, { streak: 0, alerted: false, since: null }, `exit ${code} resets the count`);
    assert.equal(r.reset, true); assert.equal(r.alert, false);
  }
  assert.equal(mt({ code: 0 }).reset, false, 'no streak, nothing to close');
  assert.deepEqual(mt({ prev: null }).merge_timeouts.streak, 1, 'a missing state starts at 0');
  assert.deepEqual(mt({ prev: { streak: 'x', alerted: 'yes' } }).merge_timeouts, { streak: 1, alerted: false, since: NOW.toISOString() }, 'a bad state is read as none');
});

test('W3 pure: quiet hours hold the alert back; it goes out at the first pass after them', () => {
  const a = mt({});
  const q = mt({ prev: a.merge_timeouts, quiet: true, now: T + 10 * MIN });
  assert.equal(q.alert, false);
  assert.deepEqual(q.merge_timeouts, { streak: 2, alerted: false, since: NOW.toISOString() }, 'not marked told');
  const later = mt({ prev: q.merge_timeouts, ran: false, quiet: false, now: T + 8 * HOUR });
  assert.equal(later.alert, true, 'sent at the first pass after quiet hours, even when no merge pass ran then');
  assert.equal(later.merge_timeouts.alerted, true);
});

test('W3: the limit is test_timeout_min + 2 minutes, read through watchCfg (1 to 240, else 10)', () => {
  assert.equal(W.watchCfg({}).test_timeout_min, 10);
  assert.equal(W.mergeTimeoutMs(W.watchCfg({})), 12 * MIN);
  assert.equal(W.mergeTimeoutMs(W.watchCfg({ test_timeout_min: 5 })), 7 * MIN);
  assert.equal(W.mergeTimeoutMs(W.watchCfg({ test_timeout_min: 240 })), 242 * MIN);
  for (const bad of [0, 241, 2.5, '5', null, -3]) assert.equal(W.watchCfg({ test_timeout_min: bad }).test_timeout_min, 10, `bad value ${JSON.stringify(bad)}`);
  assert.deepEqual(W.AUTOMERGE_OPTS, { timeoutMs: 10 * 60 * 1000, killSignal: 'SIGTERM' }, 'the exported default is kept');
  assert.equal(W.automerge.length, 0, 'automerge() still works without an argument');
});

// The merge pass runs in-process here: the recover interval is 1 second, the clock comes in, the fake task script exits 124.
async function mergePass(s, now, config, exit) {
  return inproc(s, async () => {
    const keep = process.env.FAKE_AUTOMERGE_EXIT;
    process.env.WK_WATCH_RECOVER_S = '1'; process.env.FAKE_AUTOMERGE_EXIT = String(exit);
    try { return await W.check({ now, config }); }
    finally { if (keep === undefined) delete process.env.FAKE_AUTOMERGE_EXIT; else process.env.FAKE_AUTOMERGE_EXIT = keep; }
  });
}

test('W3: two merge passes cut off in a row raise one notice and one card naming the task being checked; a pass in time closes the card', async () => {
  const s = sandbox();
  const id = '20261130-120001-chk';
  mw(s, id, 'checking');
  const cfg = { ...CFG, test_timeout_min: 5 };
  const r1 = await mergePass(s, NOW, cfg, 124);
  assert.equal(s.mark('passes').filter(l => l.startsWith('automerge')).length, 1, 'the merge pass ran');
  assert.deepEqual(s.watch().merge_timeouts, { streak: 1, alerted: false, since: NOW.toISOString() });
  assert.equal(s.notices(MT_TITLE).length, 0, 'one timeout says nothing');
  const r2 = await mergePass(s, at(10 * MIN), cfg, 124);
  const n = s.notices(MT_TITLE);
  assert.equal(n.length, 1);
  const text = `The check of "title of ${id}" did not finish within 7 minutes, twice. Run its test yourself in ~/site, then merge it by hand (wk-task merge ${id}) or drop it (wk-task discard ${id}).`;
  assert.ok(n[0].includes(text), n[0]);
  assert.equal(r2.alerts.merge_timeout.alert, true);
  let open = (await cards(s)).filter(c => c.title === MT_TITLE && c.state !== 'ok');
  assert.equal(open.length, 1);
  assert.ok(open[0].detail.includes(text));
  const ledger = JSON.parse(fs.readFileSync(path.join(s.wk, 'bridge', 'watch-cards.json'), 'utf8')).cards;
  assert.ok(Object.keys(ledger).includes(`mergetimeout:${id}:a1:${NOW.toISOString()}`), Object.keys(ledger).join(', '));
  await mergePass(s, at(20 * MIN), cfg, 124);
  assert.equal(s.mark('passes').filter(l => l.startsWith('automerge')).length, 3, 'a merge pass at each check');
  assert.equal(s.notices(MT_TITLE).length, 1, 'once per streak');
  assert.equal(s.watch().merge_timeouts.streak, 3);
  const r4 = await mergePass(s, at(30 * MIN), cfg, 0);
  assert.deepEqual(s.watch().merge_timeouts, { streak: 0, alerted: false, since: null });
  assert.equal(r4.alerts.merge_timeout.closed.length, 1);
  open = (await cards(s)).filter(c => c.title === MT_TITLE && c.state !== 'ok');
  assert.equal(open.length, 0, 'closed when a pass finishes in time');
  // A new streak raises a new card.
  await mergePass(s, at(40 * MIN), cfg, 124);
  await mergePass(s, at(50 * MIN), cfg, 124);
  assert.equal(s.notices(MT_TITLE).length, 2);
  assert.equal((await cards(s)).filter(c => c.title === MT_TITLE && c.state !== 'ok').length, 1);
  s.noAgents();
});

test('W3: with no task being checked the alert says so without naming a task; quiet hours hold it back', async () => {
  const s = sandbox();
  mw(s, '20261130-120002-stg', 'staged', { files: ['a.js'] });
  const quiet = { ...CFG, quiet_hours: [0, 23] };
  await mergePass(s, NOW, quiet, 124);
  await mergePass(s, at(10 * MIN), quiet, 124);
  assert.equal(s.notices(MT_TITLE).length, 0, 'quiet hours');
  assert.equal(s.watch().merge_timeouts.alerted, false);
  await mergePass(s, at(20 * MIN), CFG, 124);
  const n = s.notices(MT_TITLE);
  assert.equal(n.length, 1);
  assert.ok(n[0].includes('The merge pass did not finish within 12 minutes, twice, and no task was being checked. See the tasks and their state: node bin/wk-task.mjs list'), n[0]);
  assert.ok(!n[0].includes('20261130-120002-stg'));
  s.noAgents();
});

// ---------------------------------------------------------------- Follow-up 2: the schedule's rhythm and the checker's running time
// Local times built with new Date(y, m, d, h, min), so these pass in every time zone.
const L = (d, h, m = 0) => new Date(2026, 10, d, h, m).getTime();
// Starts every `step` minutes from 09:00 to 21:30 on the given days.
const dayStarts = (days, step = 30) => { const out = []; for (const d of days) for (let m = 9 * 60; m <= 21 * 60 + 30; m += step) out.push(L(d, 0, m)); return out; };
const rhythmFrom = starts => { let r = null; for (const at of starts) r = W.noteStart(r, { at, command: 'inbox', run: null }, at); return r; };
// What the shipped settings say about the schedule: the two cron lines the set-up text offers (config automation_schedule).
const SCHED = { default: '*/30 9-21 * * *', quiet: '0 8-23 * * *' };
const PRIOR = W.schedulePriorOf(SCHED);
const H9_21 = [9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21];
const byNum = (a, b) => a - b;

test('FU2 noteStart: one start per tick, a new run or no run starts again, 16 at most, hours older than 7 days dropped, never throws', () => {
  const t0 = L(20, 10);
  let r = W.noteStart(null, { at: t0, command: 'inbox', run: null }, t0);
  assert.deepEqual(r.starts, [t0]);
  assert.equal(r.hours['10'], t0);
  // The take of the same tick (seconds later) is no second start; it records the run.
  r = W.noteStart(r, { at: t0 + 20e3, command: 'take', run: 'run-a' }, t0 + 20e3);
  assert.deepEqual(r.starts, [t0]);
  assert.equal(r.run, 'run-a');
  // A later take of the same run is no start.
  r = W.noteStart(r, { at: t0 + 10 * MIN, command: 'take', run: 'run-a' }, t0 + 10 * MIN);
  assert.equal(r.starts.length, 1);
  // A take with a new run is one.
  r = W.noteStart(r, { at: t0 + 30 * MIN, command: 'take', run: 'run-b' }, t0 + 30 * MIN);
  assert.equal(r.starts.length, 2);
  assert.equal(r.run, 'run-b');
  // A take with no run is one.
  r = W.noteStart(r, { at: t0 + 60 * MIN, command: 'take', run: null }, t0 + 60 * MIN);
  assert.equal(r.starts.length, 3);
  assert.equal(r.run, 'run-b', 'a missing run leaves the last run as it was');
  // The same check-in read again on the next pass is no second start; one from the future is none.
  assert.equal(W.noteStart(r, { at: t0 + 60 * MIN, command: 'inbox', run: null }, t0 + 62 * MIN).starts.length, 3);
  assert.equal(W.noteStart(r, { at: t0 + 90 * MIN, command: 'inbox', run: null }, t0 + 80 * MIN).starts.length, 3);
  // Other commands are never starts.
  assert.equal(W.noteStart(r, { at: t0 + 90 * MIN, command: 'merge', run: null }, t0 + 90 * MIN).starts.length, 3);
  // 16 at most, oldest first.
  let many = null;
  for (let i = 0; i < 20; i++) many = W.noteStart(many, { at: t0 + i * 30 * MIN, command: 'inbox', run: null }, t0 + i * 30 * MIN);
  assert.equal(many.starts.length, 16);
  assert.equal(many.starts[0], t0 + 4 * 30 * MIN);
  assert.equal(many.starts[15], t0 + 19 * 30 * MIN);
  // Hours entries older than 7 days are dropped.
  const old = { starts: [L(1, 9)], hours: { 9: L(1, 9), 15: L(19, 15) }, run: null };
  const next = W.noteStart(old, { at: L(20, 10), command: 'inbox', run: null }, L(20, 10));
  assert.deepEqual(Object.keys(next.hours).sort(), ['10', '15']);
  // A broken rhythm counts as empty and never throws.
  for (const bad of [null, undefined, 'x', 42, [], { starts: 'no', hours: [1] }, { starts: [NaN, -1, 'a'], hours: { 99: 1, x: 2, 3: 'y' }, run: 7 }]) {
    const out = W.noteStart(bad, { at: t0, command: 'inbox', run: null }, t0);
    assert.deepEqual(out.starts, [t0]);
    assert.deepEqual(Object.keys(out.hours), ['10']);
  }
  assert.doesNotThrow(() => W.noteStart(null, null, t0));
  assert.doesNotThrow(() => W.noteStart({ starts: [t0] }, { at: 'soon', command: 7 }, 'not a time'));
});

test('FU2 rhythmOf: every 30 minutes gives 30 minutes, hourly gives 60, too few gaps give 0; the hours are the settings\' hours, and null with no settings', () => {
  const r = rhythmFrom(dayStarts([17, 18, 19]));
  const o = W.rhythmOf(r, L(19, 22), PRIOR);
  assert.equal(o.gapMs, 30 * MIN);
  assert.deepEqual([...o.hours].sort((a, b) => a - b), [9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21]);
  // The first-day rule: hours seen alone are never taken for the whole schedule (three full days of starts here).
  assert.equal(W.rhythmOf(r, L(19, 22)).hours, null);
  const hourly = rhythmFrom(dayStarts([19], 60));
  assert.equal(W.rhythmOf(hourly, L(19, 22)).gapMs, 60 * MIN);
  // With no settings hours: null, however many starts were seen. With them: known from the first start.
  const few = rhythmFrom([L(20, 9), L(20, 10), L(20, 11), L(20, 12), L(20, 13), L(20, 14), L(20, 15)]);
  assert.equal(W.rhythmOf(few, L(20, 16)).hours, null);
  assert.deepEqual([...W.rhythmOf(few, L(20, 16), PRIOR).hours].sort(byNum), H9_21);
  assert.equal(W.rhythmOf(few, L(20, 16)).gapMs, 60 * MIN, 'six gaps are enough for the gap');
  // Fewer than 4 gaps: gapMs 0. Gaps under 5 minutes or over 6 hours do not count.
  assert.equal(W.rhythmOf(rhythmFrom([L(20, 9), L(20, 10), L(20, 11), L(20, 12)]), L(20, 13)).gapMs, 0);
  assert.equal(W.rhythmOf(rhythmFrom([L(20, 9), L(20, 9, 3), L(20, 9, 6), L(20, 16, 30), L(20, 17, 30), L(20, 18, 30)]), L(20, 19)).gapMs, 0);
  // An even count takes the mean of the two middle gaps.
  assert.equal(W.rhythmOf(rhythmFrom([L(20, 9), L(20, 9, 10), L(20, 9, 30), L(20, 10), L(20, 10, 40)]), L(20, 11)).gapMs, 25 * MIN);
  assert.deepEqual(W.rhythmOf(null, L(20, 9)), { gapMs: 0, hours: null });
  // activeStart and expectSince.
  const h = o.hours;
  assert.equal(W.activeStart(L(20, 8), null), 0);
  assert.equal(W.activeStart(L(20, 8), h), L(20, 8), 'outside the hours: now');
  assert.equal(W.activeStart(L(20, 9, 44), h), L(20, 9));
  assert.equal(W.activeStart(L(20, 15, 5), h), L(20, 9));
  assert.equal(W.activeStart(L(20, 3), new Set([...Array(24).keys()])), L(20, 3) - 48 * HOUR, 'every hour: 48 hours back at most');
  assert.equal(W.expectSince({ now: L(20, 9, 44), hours: h, awakeSince: L(20, 9, 30) }), L(20, 9, 30));
  assert.equal(W.expectSince({ now: L(20, 9, 44), hours: h, awakeSince: null }), L(20, 9));
  assert.equal(W.expectSince({ now: L(20, 9, 44), hours: null, awakeSince: 0 }), 0);
});

// A schedule seen from 09:00 to 21:30: a rhythm in watch.json's form (16 starts, the hours map 9 to 21, all within the last 7 days).
const nightRhythm = day => {
  const starts = []; for (let i = 15; i >= 0; i--) starts.push(L(day, 21, 30) - i * 30 * MIN);
  const hours = {}; for (let h = 9; h <= 21; h++) hours[h] = L(day, h, h === 21 ? 30 : 0);
  return { starts, hours, run: null };
};
const stuckD = o => W.decideStuck({ afterMin: 45, repeatH: 24, quiet: [22, 8], alive: 0, prev: null, ...o });

test('FU2 night: hours 9 to 21, a task queued at 23:00, last check-in 21:30: no alert at 08:00 or 09:44, an alert at 09:46', async () => {
  const hours = W.rhythmOf(nightRhythm(19), L(20, 8), PRIOR).hours;
  const waiting = [{ id: 'a', since: L(19, 23) }], checkinAt = L(19, 21, 30), awake = L(18, 12);
  const at8 = stuckD({ now: L(20, 8), waiting, checkinAt, expectSince: W.expectSince({ now: L(20, 8), hours, awakeSince: awake }), gapMs: 30 * MIN });
  assert.equal(at8.alert, false, '08:00: the schedule is not due before 09:00');
  assert.equal(at8.stuck, null);
  const at944 = stuckD({ now: L(20, 9, 44), waiting, checkinAt, expectSince: W.expectSince({ now: L(20, 9, 44), hours, awakeSince: awake }), gapMs: 30 * MIN });
  assert.equal(at944.alert, false, '09:44: 44 minutes into its hours');
  const at946 = stuckD({ now: L(20, 9, 46), waiting, checkinAt, expectSince: W.expectSince({ now: L(20, 9, 46), hours, awakeSince: awake }), gapMs: 30 * MIN });
  assert.equal(at946.alert, true, '09:46: 46 minutes into its hours');
  // The same through check(), with quiet hours [22, 8] and the checker running all night.
  const s = sandbox();
  s.task('20261119-230000-night', { queued_at: new Date(L(19, 23)).toISOString() });
  s.checkinJ(L(19, 21, 30), { outcome: 'idle', command: 'inbox' });
  fs.writeFileSync(path.join(s.wk, 'watch.json'), JSON.stringify({ version: 1, checked_at: new Date(L(20, 7, 59)).toISOString(), awake_since: new Date(awake).toISOString(), rhythm: nightRhythm(19) }));
  const cfg = { quiet_hours: [22, 8], notify_new_tasks: 'off', automation_schedule: SCHED };
  const title = 'Gemini has not picked up work';
  ranUntil(s, L(20, 8));
  const p8 = await inproc(s, () => W.check({ now: new Date(L(20, 8)), config: cfg }));
  assert.equal(p8.alerts.stuck.alert, false);
  ranUntil(s, L(20, 9, 44));
  const p944 = await inproc(s, () => W.check({ now: new Date(L(20, 9, 44)), config: cfg }));
  assert.equal(p944.alerts.stuck.alert, false);
  assert.equal(s.notices(title).length, 0);
  ranUntil(s, L(20, 9, 46));
  const p946 = await inproc(s, () => W.check({ now: new Date(L(20, 9, 46)), config: cfg }));
  assert.equal(p946.alerts.stuck.alert, true);
  assert.equal(s.notices(title).length, 1);
  s.noAgents();
});

test('FU2 hourly: gapMs 60 minutes, a task waits 46 minutes after a check-in: no alert; at 91 minutes: an alert', () => {
  const t = L(20, 14);
  const d46 = stuckD({ now: t, quiet: [0, 0], waiting: [{ id: 'a', since: t - 46 * MIN }], checkinAt: t - 46 * MIN, gapMs: 60 * MIN });
  assert.equal(d46.alert, false, 'the next hourly run is not due yet');
  assert.equal(d46.stuck, null);
  const d91 = stuckD({ now: t, quiet: [0, 0], waiting: [{ id: 'a', since: t - 91 * MIN }], checkinAt: t - 91 * MIN, gapMs: 60 * MIN });
  assert.equal(d91.alert, true, 'one hourly run was missed');
  // With both new inputs at 0 the old rule holds: 46 minutes alert.
  assert.equal(stuckD({ now: t, quiet: [0, 0], waiting: [{ id: 'a', since: t - 46 * MIN }], checkinAt: t - 46 * MIN }).alert, true);
});

test('FU2 awake: last check-in 3 hours ago, awake 10 minutes: no alert; awake 46 minutes: an alert; ended_at decides awake_since', async () => {
  const t = L(20, 14);
  const waiting = [{ id: 'a', since: t - 3 * HOUR }], checkinAt = t - 3 * HOUR;
  assert.equal(stuckD({ now: t, quiet: [0, 0], waiting, checkinAt, expectSince: W.expectSince({ now: t, hours: null, awakeSince: t - 10 * MIN }) }).alert, false);
  assert.equal(stuckD({ now: t, quiet: [0, 0], waiting, checkinAt, expectSince: W.expectSince({ now: t, hours: null, awakeSince: t - 46 * MIN }) }).alert, true);
  // Through check(): an ended_at an hour old gives awake_since = now; one 30 seconds old keeps it.
  const s = sandbox();
  const old = new Date(T - 5 * HOUR).toISOString();
  fs.writeFileSync(path.join(s.wk, 'watch.json'), JSON.stringify({ version: 1, checked_at: at(-HOUR).toISOString(), ended_at: at(-HOUR).toISOString(), awake_since: old }));
  const r1 = await inproc(s, () => W.check({ now: NOW, config: CFG }));
  assert.equal(r1.awake_since, NOW.toISOString());
  assert.equal(s.watch().awake_since, NOW.toISOString());
  const u = sandbox();
  fs.writeFileSync(path.join(u.wk, 'watch.json'), JSON.stringify({ version: 1, checked_at: at(-2 * MIN).toISOString(), ended_at: at(-30e3).toISOString(), awake_since: old }));
  const r2 = await inproc(u, () => W.check({ now: NOW, config: CFG }));
  assert.equal(r2.awake_since, old);
  assert.equal(u.watch().awake_since, old);
  assert.ok(Date.parse(u.watch().ended_at) >= T, 'the pass writes its own end');
  // No watch.json yet: null.
  const v = sandbox();
  assert.equal((await inproc(v, () => W.check({ now: NOW, config: CFG }))).awake_since, null);
  // A pass after a long gap does not alert on the spot (sleep, the checker off, the Stop switch).
  const x = sandbox();
  x.task('20261130-090000-wait', { queued_at: at(-3 * HOUR).toISOString() });
  x.checkinJ(at(-3 * HOUR), { outcome: 'idle', command: 'inbox' });
  fs.writeFileSync(path.join(x.wk, 'watch.json'), JSON.stringify({ version: 1, checked_at: at(-2 * HOUR).toISOString(), ended_at: at(-2 * HOUR).toISOString() }));
  const r3 = await inproc(x, () => W.check({ now: NOW, config: CFG }));
  assert.equal(r3.alerts.stuck.alert, false, 'the checker has just woken up');
  ranUntil(x, at(46 * MIN).getTime());
  const r4 = await inproc(x, () => W.check({ now: at(46 * MIN), config: CFG }));
  assert.equal(r4.alerts.stuck.alert, true, '46 minutes awake and still no check-in');
  x.noAgents();
});

test('FU2 the run of seen: seen at T, T+4, T+8 and T+12: nothing before T+10, one notice and one card at the first pass after it, nothing after; handed starts the run again', async () => {
  const s = sandbox();
  s.task('20261130-100000-waits', { queued_at: at(-2 * HOUR).toISOString() });
  const pass = m => inproc(s, () => W.check({ now: at(m * MIN), config: CFG }));
  for (const m of [0, 4, 8]) {
    inboxJ(s, at(m * MIN), 'seen', 1);
    const r = await pass(m + 1);
    assert.equal(r.alerts.no_handout.alert, false, `T+${m + 1}`);
  }
  assert.equal(s.watch().seen_since, NOW.toISOString(), 'the run started at T');
  assert.equal(s.notices(NH_TITLE).length, 0);
  const r11 = await pass(11);
  assert.equal(r11.alerts.no_handout.alert, true, 'the run is 11 minutes long');
  assert.equal(s.notices(NH_TITLE).length, 1);
  assert.equal((await cards(s)).length, 1);
  inboxJ(s, at(12 * MIN), 'seen', 1);
  for (const m of [13, 17]) assert.equal((await pass(m)).alerts.no_handout.alert, false, `T+${m}`);
  assert.equal(s.notices(NH_TITLE).length, 1);
  assert.equal((await cards(s)).length, 1);
  s.noAgents();
  // A 'handed' between two 'seen' starts the run again.
  const u = sandbox();
  u.task('20261130-100000-waits', { queued_at: at(-2 * HOUR).toISOString() });
  const passU = m => inproc(u, () => W.check({ now: at(m * MIN), config: CFG }));
  inboxJ(u, at(0), 'seen', 1); await passU(1);
  inboxJ(u, at(4 * MIN), 'seen', 1); await passU(5);
  u.checkinJ(at(6 * MIN), { time: at(6 * MIN).toISOString(), command: 'take', run: 'r1', outcome: 'handed', reason: null });
  await passU(7);
  assert.equal(u.watch().seen_since, null);
  for (const m of [8, 12, 16]) { inboxJ(u, at(m * MIN), 'seen', 1); assert.equal((await passU(m + 1)).alerts.no_handout.alert, false, `T+${m + 1}`); }
  assert.equal(u.watch().seen_since, at(8 * MIN).toISOString());
  assert.equal((await passU(19)).alerts.no_handout.alert, true, 'the new run is 11 minutes long');
  assert.equal(u.notices(NH_TITLE).length, 1);
  u.noAgents();
  // Pure: the run's start is kept while 'seen' repeats; awakeSince keeps it young after a gap; another outcome ends the run.
  const d = nh({ outcome: 'seen', checkinAt: T - 1 * MIN, seenSince: T - 12 * MIN });
  assert.equal(d.alert, true);
  assert.equal(d.seen_since, T - 12 * MIN);
  assert.equal(nh({ outcome: 'seen', checkinAt: T - 1 * MIN, seenSince: T - 12 * MIN, awakeSince: T - 3 * MIN }).alert, false);
  assert.equal(nh({ outcome: 'seen', checkinAt: T - 1 * MIN, seenSince: T + MIN }).seen_since, T - MIN, 'a start later than the check-in is not trusted');
  assert.equal(nh({ outcome: 'error', checkinAt: T - 5 * MIN, seenSince: T - 12 * MIN }).seen_since, null);
});

test('FU2 new-task notice: "auto", hours 9 to 21 from the settings, a task at 23:40 after a 21:30 check-in: no notice; a task at 11:01 the next morning with no check-in since: a notice', async () => {
  const s = sandbox();
  s.checkinJ(L(19, 21, 30), { outcome: 'idle', command: 'inbox' });
  fs.writeFileSync(path.join(s.wk, 'watch.json'), JSON.stringify({ version: 1, checked_at: new Date(L(19, 23, 39)).toISOString(), awake_since: new Date(L(18, 12)).toISOString(), rhythm: nightRhythm(19) }));
  const cfg = { quiet_hours: [0, 0], notify_new_tasks: 'auto', automation_schedule: SCHED };
  s.task('20261119-234000-late', { queued_at: new Date(L(19, 23, 40)).toISOString() });
  ranUntil(s, L(19, 23, 40));
  await inproc(s, () => W.check({ now: new Date(L(19, 23, 40)), config: cfg }));
  assert.equal(s.notices('A task waits for Gemini: title of 20261119-234000-late').length, 0, 'the schedule is not due before 09:00');
  s.task('20261120-110100-morning', { queued_at: new Date(L(20, 11, 1)).toISOString() });
  ranUntil(s, L(20, 11, 1));
  await inproc(s, () => W.check({ now: new Date(L(20, 11, 1)), config: cfg }));
  assert.equal(s.notices('A task waits for Gemini: title of 20261120-110100-morning').length, 1, 'two hours into its hours with no check-in');
  s.noAgents();
});

// ---------------------------------------------------------------- The first-day rule: the settings name the schedule's hours and interval
const STUCK_TITLE = 'Gemini has not picked up work';
const DAY_CFG = { quiet_hours: [22, 8], notify_new_tasks: 'off', automation_schedule: SCHED };
const watchState = (s, o) => fs.writeFileSync(path.join(s.wk, 'watch.json'), JSON.stringify({ version: 1, ...o }));
const iso = ms => new Date(ms).toISOString();

test('first day: cronShape and schedulePriorOf read the offered cron lines; a line they cannot trust gives no hours', () => {
  assert.deepEqual(W.cronShape('*/30 9-21 * * *'), { hours: H9_21, gapMs: 30 * MIN });
  assert.deepEqual(W.cronShape('0 8-23 * * *'), { hours: [8, ...H9_21, 22, 23], gapMs: 60 * MIN });
  assert.deepEqual(W.cronShape('  0,10   9-10 * * *  '), { hours: [9, 10], gapMs: 50 * MIN }, 'the longest silence between two runs, over the hour too');
  assert.deepEqual(W.cronShape('5/15 22-23,0 * * *'), { hours: [0, 22, 23], gapMs: 15 * MIN });
  assert.deepEqual(W.cronShape('* * * * *').gapMs, 1 * MIN);
  assert.equal(W.cronShape('* * * * *').hours.length, 24);
  // Once in an hour that has no neighbour: the interval is not known from the line.
  assert.deepEqual(W.cronShape('15 9 * * *'), { hours: [9], gapMs: 0 });
  assert.deepEqual(W.cronShape('0 8-22/2 * * *'), { hours: [8, 10, 12, 14, 16, 18, 20, 22], gapMs: 0 });
  // Days named, a time zone, a field out of range, names, the wrong number of fields, not text: null.
  for (const bad of ['*/30 9-21 * * 1-5', '*/30 9-21 1 * *', '*/30 9-21 * 6 *', 'CRON_TZ=Asia/Tbilisi */30 9-21 * * *', '*/30 9-24 * * *', '60 9 * * *',
    '*/0 9 * * *', '30-10 9 * * *', '*/30 MON * * *', '? 9 * * *', '*/30 9-21 * *', '*/30 9-21 * * * *', 'every hour', '', null, undefined, 42, {}, ['*/30 9-21 * * *']]) {
    assert.equal(W.cronShape(bad), null, JSON.stringify(bad));
  }
  // Both lines: the hours they share (the schedule is due then whichever was picked) and the longer interval.
  assert.deepEqual([...PRIOR.hours], H9_21);
  assert.equal(PRIOR.gapMs, 60 * MIN);
  const one = W.schedulePriorOf({ default: '*/30 9-21 * * *', quiet: 'sometimes' });
  assert.deepEqual([...one.hours], H9_21);
  assert.equal(one.gapMs, 30 * MIN);
  for (const none of [undefined, null, 'x', 7, [], {}, { default: 'x' }, { default: 7, quiet: null }]) assert.deepEqual(W.schedulePriorOf(none), { hours: null, gapMs: 0 }, JSON.stringify(none));
  assert.deepEqual(W.schedulePriorOf({ default: '0 9-10 * * *', quiet: '0 20-21 * * *' }), { hours: null, gapMs: 60 * MIN }, 'no hour in common: no hours');
  // The settings file as shipped reads the same.
  const shipped = W.schedulePriorOf(JSON.parse(fs.readFileSync(path.join(root, 'config', 'gemini.json'), 'utf8')).automation_schedule);
  assert.deepEqual([...shipped.hours], H9_21);
  assert.equal(shipped.gapMs, 60 * MIN);
});

test('first day: rhythmOf joins the settings\' hours with the hours seen; the settings\' interval holds until four gaps are known', () => {
  // Never seen: the settings' hours; no interval yet.
  let o = W.rhythmOf(null, L(20, 12), PRIOR);
  assert.deepEqual([...o.hours].sort(byNum), H9_21);
  assert.equal(o.gapMs, 0);
  // One start at 08:10 (the hourly line, or a run by hand): hour 8 joins, and the interval is the settings' longest.
  o = W.rhythmOf(rhythmFrom([L(20, 8, 10)]), L(20, 8, 20), PRIOR);
  assert.deepEqual([...o.hours].sort(byNum), [8, ...H9_21]);
  assert.equal(o.gapMs, 60 * MIN);
  // Four starts (three gaps): still the settings' interval. Five starts: the learned one.
  assert.equal(W.rhythmOf(rhythmFrom([L(20, 9), L(20, 9, 30), L(20, 10), L(20, 10, 30)]), L(20, 10, 40), PRIOR).gapMs, 60 * MIN);
  assert.equal(W.rhythmOf(rhythmFrom([L(20, 9), L(20, 9, 30), L(20, 10), L(20, 10, 30), L(20, 11)]), L(20, 11, 10), PRIOR).gapMs, 30 * MIN);
  // A day on which only 15:00 to 17:30 was seen never narrows the settings' hours.
  o = W.rhythmOf(rhythmFrom(dayStarts([19]).filter(t => t >= L(19, 15) && t < L(19, 18))), L(20, 9), PRIOR);
  assert.deepEqual([...o.hours].sort(byNum), H9_21);
  // The interval alone, with no hours named; and nothing at all before a start was seen.
  assert.deepEqual(W.rhythmOf(rhythmFrom([L(20, 9)]), L(20, 10), { hours: null, gapMs: 60 * MIN }), { gapMs: 60 * MIN, hours: null });
  assert.deepEqual(W.rhythmOf(null, L(20, 10), { hours: null, gapMs: 60 * MIN }), { gapMs: 0, hours: null });
  // Settings in another form are ignored; nothing throws.
  for (const bad of [7, 'x', [], { hours: [9, 10], gapMs: 'x' }, { hours: new Set(), gapMs: -1 }, { hours: 'all', gapMs: NaN }]) {
    assert.deepEqual(W.rhythmOf(rhythmFrom([L(20, 9)]), L(20, 10), bad), { gapMs: 0, hours: null }, JSON.stringify(bad));
  }
});

test('first day: the schedule ran from 12:00 to 17:30 and then stops: the alert comes 45 minutes into the wait, though 18:00 was never seen', async () => {
  const s = sandbox();
  const starts = dayStarts([19]).filter(t => t >= L(19, 12) && t <= L(19, 17, 30));
  assert.equal(starts.length, 12);
  s.task('20261119-173500-day1', { queued_at: iso(L(19, 17, 35)) });
  s.checkinJ(L(19, 17, 30), { outcome: 'idle', command: 'inbox' });
  watchState(s, { checked_at: iso(L(19, 18, 18)), awake_since: iso(L(19, 11)), rhythm: rhythmFrom(starts) });
  ranUntil(s, L(19, 18, 19));
  const a = await inproc(s, () => W.check({ now: new Date(L(19, 18, 19)), config: DAY_CFG }));
  assert.equal(a.alerts.stuck.alert, false, '18:19: the task has waited 44 minutes');
  assert.equal(s.notices(STUCK_TITLE).length, 0);
  ranUntil(s, L(19, 18, 21));
  const b = await inproc(s, () => W.check({ now: new Date(L(19, 18, 21)), config: DAY_CFG }));
  assert.equal(b.alerts.stuck.alert, true, '18:21: no check-in for 51 minutes, in an hour the settings name');
  assert.equal(s.notices(STUCK_TITLE).length, 1);
  s.noAgents();
});

test('first day: with no settings hours every hour counts, however many starts were seen, so the same stop is reported', async () => {
  const s = sandbox();
  const starts = dayStarts([19]).filter(t => t >= L(19, 12) && t <= L(19, 17, 30));
  s.task('20261119-173500-nosched', { queued_at: iso(L(19, 17, 35)) });
  s.checkinJ(L(19, 17, 30), { outcome: 'idle', command: 'inbox' });
  watchState(s, { checked_at: iso(L(19, 18, 20)), awake_since: iso(L(19, 11)), rhythm: rhythmFrom(starts) });
  ranUntil(s, L(19, 18, 21));
  const b = await inproc(s, () => W.check({ now: new Date(L(19, 18, 21)), config: { quiet_hours: [22, 8], notify_new_tasks: 'off' } }));
  assert.equal(b.alerts.stuck.alert, true);
  assert.equal(s.notices(STUCK_TITLE).length, 1);
  s.noAgents();
});

test('first morning: the schedule was first seen at 19:00 (six starts until 21:30); a task queued at 23:00 raises no alert at 08:00 or 09:44, and one at 09:46', async () => {
  const s = sandbox();
  const starts = dayStarts([19]).filter(t => t >= L(19, 19));
  assert.equal(starts.length, 6);
  s.task('20261119-230000-first', { queued_at: iso(L(19, 23)) });
  s.checkinJ(L(19, 21, 30), { outcome: 'idle', command: 'inbox' });
  watchState(s, { checked_at: iso(L(20, 7, 59)), awake_since: iso(L(19, 18)), rhythm: rhythmFrom(starts) });
  for (const [h, m, want] of [[8, 0, false], [9, 44, false], [9, 46, true]]) {
    ranUntil(s, L(20, h, m));
    const p = await inproc(s, () => W.check({ now: new Date(L(20, h, m)), config: DAY_CFG }));
    assert.equal(p.alerts.stuck.alert, want, `at ${h}:${String(m).padStart(2, '0')}`);
  }
  assert.equal(s.notices(STUCK_TITLE).length, 1);
  s.noAgents();
});

test('first hours of an hourly schedule: two starts seen (10:00 and 11:00); 46 minutes after the last no alert, 91 minutes after it an alert', async () => {
  const s = sandbox();
  s.task('20261119-093000-hourly', { queued_at: iso(L(19, 9, 30)) });
  s.checkinJ(L(19, 11), { outcome: 'handed', command: 'take', run: 'r-1100' });
  watchState(s, { checked_at: iso(L(19, 11, 45)), awake_since: iso(L(19, 9)), rhythm: { ...rhythmFrom([L(19, 10), L(19, 11)]), run: 'r-1100' } });
  ranUntil(s, L(19, 11, 46));
  const a = await inproc(s, () => W.check({ now: new Date(L(19, 11, 46)), config: DAY_CFG }));
  assert.equal(a.alerts.stuck.alert, false, 'the next hourly run is not due yet');
  assert.equal(s.notices(STUCK_TITLE).length, 0);
  ranUntil(s, L(19, 12, 31));
  const b = await inproc(s, () => W.check({ now: new Date(L(19, 12, 31)), config: DAY_CFG }));
  assert.equal(b.alerts.stuck.alert, true, 'one hourly run was missed');
  assert.equal(s.notices(STUCK_TITLE).length, 1);
  s.noAgents();
});

test('a schedule never seen: the settings name its hours, so an old task raises no alert at 08:00 or 09:44, and one at 09:46', async () => {
  const s = sandbox();
  s.task('20261119-200000-never', { queued_at: iso(L(19, 20)) });
  watchState(s, { checked_at: iso(L(20, 7, 59)), awake_since: iso(L(19, 18)) });
  for (const [h, m, want] of [[8, 0, false], [9, 44, false], [9, 46, true]]) {
    ranUntil(s, L(20, h, m));
    const p = await inproc(s, () => W.check({ now: new Date(L(20, h, m)), config: DAY_CFG }));
    assert.equal(p.alerts.stuck.alert, want, `at ${h}:${String(m).padStart(2, '0')}`);
  }
  assert.equal(s.notices(STUCK_TITLE).length, 1);
  s.noAgents();
});

// ---------------------------------------------------------------- Follow-up 3: "runs but takes no work" keeps one incident on every schedule
// Found by the director on 30 Nov. The incident counted a check-in as fresh for stuck_after_min only, so the hourly schedule
// (one of the two the set-up text offers) ended it 45 minutes after each run and raised a new alert at the next one: 12 a day.
// The default schedule's incident was closed as "resolved" every night. The rule now: a check-in is fresh for the stuck
// rule's own time (1.5 intervals, stuck_after_min at least); an open incident is kept while no check-in was due; it alerts
// again only on a fresh check-in; when the schedule is overdue it ends and the stuck alert takes over in the same pass.
const H8_23 = new Set(Array.from({ length: 16 }, (_, i) => i + 8));
const NH_ENDED = 'ended: the schedule has stopped checking in';
// The two pure rules over a stretch of time, one pass a minute, in check()'s order: the stuck rule first, and its alert
// holds the other back (as noHandoutStep does).
function passes({ from, to, checkins, queuedAt, hours, gapMs, awakeSince = from }) {
  let inc = null, st = null, seenSince = 0;
  const log = [];
  for (let t = from; t <= to; t += MIN) {
    const past = checkins.filter(c => c.at <= t);
    const ck = past.length ? past[past.length - 1] : { at: 0, outcome: null };
    const expectSince = W.expectSince({ now: t, hours, awakeSince });
    const waiting = [{ id: 'a', since: queuedAt }];
    const s = W.decideStuck({ now: t, afterMin: 45, repeatH: 24, quiet: [22, 8], waiting, checkinAt: ck.at, alive: 0, prev: st, expectSince, gapMs });
    st = s.stuck;
    if (s.alert) log.push({ t, what: 'stuck' });
    const d = W.decideNoHandout({ now: t, afterMin: 45, repeatH: 24, quiet: [22, 8], waiting, checkinAt: ck.at, outcome: ck.outcome, alive: 0, prev: inc, seenSince, awakeSince, expectSince, gapMs });
    seenSince = d.seen_since || 0;
    if (d.closed) log.push({ t, what: 'closed', why: d.closeWhy });
    if (d.alert && s.alert) inc = { ...d.no_handout, alerted_at: inc?.alerted_at || null, alerts: Number(inc?.alerts) || 0 };
    else { if (d.alert) log.push({ t, what: 'no-handout' }); inc = d.no_handout; }
  }
  const of = k => log.filter(l => l.what === k);
  return { log, open: inc, stuck: st, of, n: k => of(k).length };
}
// A take that fails at every run from h0:m0 to h1:m1 on day d, `step` minutes apart.
const failing = (d, h0, m0, h1, m1, step) => { const o = []; for (let t = L(d, h0, m0); t <= L(d, h1, m1); t += step * MIN) o.push({ at: t, outcome: 'error' }); return o; };

test('FU3 hourly: taking a task fails at every run from 10:00 to 21:00: one alert for the day, and the incident is never closed between the runs', () => {
  const r = passes({ from: L(19, 10) + 30e3, to: L(19, 21, 59), checkins: failing(19, 10, 0, 21, 0, 60), queuedAt: L(19, 8), hours: H8_23, gapMs: 60 * MIN });
  assert.equal(r.n('no-handout'), 1, JSON.stringify(r.log));
  assert.equal(r.of('no-handout')[0].t, L(19, 10) + 30e3);
  assert.equal(r.n('closed'), 0, JSON.stringify(r.log));
  assert.equal(r.n('stuck'), 0);
  assert.equal(r.open.alerts, 1);
  assert.equal(r.open.since, iso(L(19, 10) + 30e3));
});

test('FU3 night: the default schedule fails all day: the incident stays open through the night with no alert, and the next alert comes with the first check-in 24 hours after the first', () => {
  const checkins = [...failing(19, 10, 0, 21, 30, 30), ...failing(20, 9, 0, 12, 0, 30)];
  const o = { from: L(19, 10) + 30e3, checkins, queuedAt: L(19, 8), hours: new Set(H9_21), gapMs: 30 * MIN };
  const night = passes({ ...o, to: L(20, 9, 59) });
  assert.equal(night.n('no-handout'), 1, JSON.stringify(night.log));
  assert.equal(night.n('closed'), 0, JSON.stringify(night.log));
  assert.equal(night.n('stuck'), 0);
  const day2 = passes({ ...o, to: L(20, 10, 5) });
  assert.deepEqual(day2.of('no-handout').map(l => l.t), [L(19, 10) + 30e3, L(20, 10) + 30e3], 'the repeat after 24 hours, on a fresh check-in');
  assert.equal(day2.n('closed'), 0);
  assert.equal(day2.open.alerts, 2);
});

test('FU3 the schedule stops inside its hours: the incident ends when the next run is overdue, and the stuck alert takes over in the same pass', () => {
  const r = passes({ from: L(19, 10) + 30e3, to: L(19, 16, 30), checkins: failing(19, 10, 0, 15, 0, 30), queuedAt: L(19, 8), hours: new Set(H9_21), gapMs: 30 * MIN });
  assert.equal(r.n('no-handout'), 1);
  assert.deepEqual(r.of('closed').map(l => [l.t, l.why]), [[L(19, 15, 45) + 30e3, NH_ENDED]]);
  assert.deepEqual(r.of('stuck').map(l => l.t), [L(19, 15, 45) + 30e3]);
  assert.equal(r.open, null);
  assert.ok(r.stuck);
  assert.equal(W.NH_ENDED, NH_ENDED);
});

test('FU3 a stale check-in never opens the incident; an open one is kept for the stuck time after the checker wakes, without an alert', () => {
  const o = { afterMin: 45, repeatH: 24, quiet: [22, 8], waiting: [{ id: 'a', since: L(18, 23) }], checkinAt: L(19, 0, 45), outcome: 'error', alive: 0, gapMs: 0 };
  // The checker starts at 08:10 with the schedule's hours unknown: expectSince is its own start.
  const fresh = W.decideNoHandout({ ...o, now: L(19, 8, 20), prev: null, expectSince: L(19, 8, 10) });
  assert.equal(fresh.no_handout, null);
  assert.equal(fresh.alert, false);
  const open = { since: iso(L(19, 0, 46)), alerted_at: null, alerts: 0, waiting: 1, checkin_at: iso(L(19, 0, 45)), outcome: 'error' };
  const kept = W.decideNoHandout({ ...o, now: L(19, 8, 54), prev: open, expectSince: L(19, 8, 10) });
  assert.ok(kept.no_handout, 'kept: no check-in was due while the checker did not run');
  assert.equal(kept.alert, false, 'no alert on a check-in that is eight hours old');
  assert.equal(kept.closed, null);
  const over = W.decideNoHandout({ ...o, now: L(19, 8, 56), prev: open, expectSince: L(19, 8, 10) });
  assert.equal(over.no_handout, null);
  assert.equal(over.closeWhy, NH_ENDED);
  // With no expectSince (both new inputs at 0: the rule as it was) the same open incident ends at once.
  const old = W.decideNoHandout({ ...o, now: L(19, 8, 54), prev: open });
  assert.equal(old.no_handout, null);
  assert.ok(old.closed);
});

test('FU3 an incident opened in quiet hours alerts at the first fresh check-in after them, not before', () => {
  const o = { afterMin: 45, repeatH: 24, quiet: [22, 8], waiting: [{ id: 'a', since: L(19, 20) }], outcome: 'error', alive: 0, gapMs: 60 * MIN };
  const hushed = W.decideNoHandout({ ...o, now: L(19, 22, 30), checkinAt: L(19, 22), prev: null, expectSince: L(19, 8) });
  assert.ok(hushed.no_handout);
  assert.equal(hushed.alert, false);
  assert.equal(hushed.no_handout.alerted_at, null);
  // 08:05: quiet hours are over and the 08:00 run has not checked in yet; the last check-in is from 23:00.
  const early = W.decideNoHandout({ ...o, now: L(20, 8, 5), checkinAt: L(19, 23), prev: hushed.no_handout, expectSince: L(20, 8) });
  assert.ok(early.no_handout);
  assert.equal(early.alert, false, "no alert on yesterday's check-in");
  assert.equal(early.closed, null);
  const told = W.decideNoHandout({ ...o, now: L(20, 8, 7), checkinAt: L(20, 8, 6), prev: early.no_handout, expectSince: L(20, 8) });
  assert.equal(told.alert, true);
  assert.equal(told.no_handout.alerts, 1);
});

test('FU3 through check(): an hourly schedule whose take fails: one notice and one card across the hours, the card stays open; when the runs stop it ends and the stuck alert follows', async () => {
  const s = sandbox();
  s.task('20261119-080000-hourly', { queued_at: iso(L(19, 8)) });
  watchState(s, { checked_at: iso(L(19, 10)), awake_since: iso(L(19, 8)), rhythm: { ...rhythmFrom([L(19, 8), L(19, 9)]), run: 'r-900' } });
  const fail = h => s.checkinJ(L(19, h), { time: iso(L(19, h)), command: 'take', run: `r-${h}00`, outcome: 'error', reason: 'git failed' });
  const pass = async (h, m) => { ranUntil(s, L(19, h, m)); return inproc(s, () => W.check({ now: new Date(L(19, h, m)), config: DAY_CFG })); };
  const cardsAt = () => inproc(s, () => G.readSuggestions(L(19, 14)));
  fail(10);
  const a = await pass(10, 1);
  assert.equal(a.alerts.no_handout.alert, true, JSON.stringify(a.alerts));
  assert.equal(s.notices(NH_TITLE).length, 1);
  const b = await pass(10, 46);
  assert.equal(b.alerts.no_handout.alert, false);
  assert.deepEqual(b.alerts.no_handout.closed, [], '46 minutes after an hourly run the incident is still open');
  assert.equal(b.alerts.stuck.alert, false);
  assert.equal(s.watch().no_handout.since, iso(L(19, 10, 1)));
  fail(11);
  const c = await pass(11, 1);
  assert.equal(c.alerts.no_handout.alert, false, 'the same incident, no second notice');
  assert.deepEqual(c.alerts.no_handout.closed, []);
  fail(12);
  const d = await pass(12, 1);
  assert.equal(d.alerts.no_handout.alert, false);
  assert.equal(s.notices(NH_TITLE).length, 1);
  let cs = await cardsAt();
  assert.equal(cs.length, 1);
  assert.equal(cs[0].title, NH_TITLE);
  assert.equal(cs[0].state, 'open', 'the card is still open');
  // The runs stop: 91 minutes after the last one the incident ends and the stuck alert takes over.
  const e = await pass(13, 31);
  assert.equal(e.alerts.stuck.alert, true, JSON.stringify(e.alerts));
  assert.equal(e.alerts.no_handout.closed.length, 1);
  assert.equal(s.watch().no_handout, null);
  cs = await cardsAt();
  const nhCard = cs.find(x => x.title === NH_TITLE);
  assert.equal(nhCard.state, 'ok');
  assert.equal(nhCard.decision.text, NH_ENDED);
  assert.equal(s.notices(NH_TITLE).length, 1);
  assert.equal(s.notices(STUCK_TITLE).length, 1);
  s.noAgents();
});

test('FU3 through check(): on the default schedule the incident is not closed at night and raises nothing new the next morning before 24 hours are over', async () => {
  const s = sandbox();
  s.task('20261119-080000-night', { queued_at: iso(L(19, 8)) });
  watchState(s, { checked_at: iso(L(19, 20, 59)), awake_since: iso(L(19, 8)), rhythm: { ...rhythmFrom([...dayStarts([18]), ...dayStarts([19]).filter(x => x < L(19, 21))]), run: 'r-2030' } });
  const fail = (d, h, m) => s.checkinJ(L(d, h, m), { time: iso(L(d, h, m)), command: 'take', run: `r-${d}-${h}-${m}`, outcome: 'error', reason: 'git failed' });
  const pass = async (d, h, m) => { ranUntil(s, L(d, h, m)); return inproc(s, () => W.check({ now: new Date(L(d, h, m)), config: DAY_CFG })); };
  fail(19, 21, 0);
  const a = await pass(19, 21, 1);
  assert.equal(a.alerts.no_handout.alert, true, JSON.stringify(a.alerts));
  fail(19, 21, 30);
  for (const [d, h, m] of [[19, 21, 31], [19, 22, 16], [20, 3, 0], [20, 8, 1]]) {
    const r = await pass(d, h, m);
    assert.equal(r.alerts.no_handout.alert, false, `${d} Nov ${h}:${m}`);
    assert.deepEqual(r.alerts.no_handout.closed, [], `${d} Nov ${h}:${m}: not closed while the schedule is not due`);
    assert.equal(r.alerts.stuck.alert, false, `${d} Nov ${h}:${m}`);
  }
  fail(20, 9, 0);
  const m9 = await pass(20, 9, 1);
  assert.equal(m9.alerts.no_handout.alert, false, 'the alert of 21:01 is 12 hours old');
  assert.deepEqual(m9.alerts.no_handout.closed, []);
  assert.equal(s.watch().no_handout.since, iso(L(19, 21, 1)));
  assert.equal(s.notices(NH_TITLE).length, 1);
  s.noAgents();
});
