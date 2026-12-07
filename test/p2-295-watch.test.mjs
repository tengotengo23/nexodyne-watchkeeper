// P2-295: the watcher's recover-then-merge pass (part A), the stuck alert (part B), quieter new-task notices (part C)
// and the card for finished work that waits to be merged (part H). Part F (duty tasks as upkeep) is in
// test/p2-295-duty.test.mjs: it starts bin/wk-duty.mjs, which stays out of the public copy, so that test stays out too.
// Everything runs in a temporary HOME and WK_HOME; the watchdog and wk-task are fake modules that only write a marker;
// osascript, agy, claude and gemini on PATH are fakes that only write a marker. The agent markers must never appear.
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
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wk-p2-295-'))); made.push(base);
  const s = { base, home: path.join(base, 'home'), wk: path.join(base, 'home', '.wk'), bin: path.join(base, 'fakebin'), marks: path.join(base, 'marks') };
  for (const d of [s.home, s.wk, s.bin, s.marks, path.join(s.wk, 'bridge')]) fs.mkdirSync(d, { recursive: true });
  for (const name of [...AGENTS, 'osascript', 'notify-send', 'launchctl', 'systemctl']) {
    fs.writeFileSync(path.join(s.bin, name), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${path.join(s.marks, name)}'\nexit 0\n`, { mode: 0o755 });
  }
  // The fake watchdog and the fake wk-task: each writes one marker line and prints what the real one prints.
  s.passes = path.join(s.marks, 'passes');
  s.watchdog = path.join(base, 'fake-watchdog.mjs');
  fs.writeFileSync(s.watchdog, `import fs from 'node:fs';
export function runWatchdogCli(args) {
  fs.appendFileSync(${JSON.stringify(s.passes)}, 'recover ' + args.join(' ') + '\\n');
  if (process.env.FAKE_RECOVER_THROW) throw new Error('watchdog broke');
  process.stdout.write(JSON.stringify({ recovered: [{ action: 'requeue', id: 't1' }] }));
  return 0;
}
`);
  s.taskScript = path.join(base, 'fake-task.mjs');
  fs.writeFileSync(s.taskScript, `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(s.passes)}, 'automerge ' + process.argv.slice(2).join(' ') + '\\n');
console.log('log line before the JSON');
console.log(JSON.stringify([{ id: 'x', action: 'merged' }, { id: 'y', action: 'skip' }]));
process.exit(Number(process.env.FAKE_AUTOMERGE_EXIT || 0));
`);
  s.config = (c = {}) => { const f = path.join(base, 'gemini.json'); fs.writeFileSync(f, JSON.stringify({ quiet_hours: [0, 0], ...c })); return f; };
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
  s.handoffs = ws => fs.writeFileSync(path.join(s.wk, 'shared-workspace.json'), JSON.stringify({ workspaces: ws }));
  s.checkin = at => { const f = path.join(s.wk, 'bridge', 'automation-last'); fs.writeFileSync(f, '{}'); const d = new Date(at); fs.utimesSync(f, d, d); };
  s.watch = () => JSON.parse(fs.readFileSync(path.join(s.wk, 'watch.json'), 'utf8'));
  return s;
}
const json = r => { assert.equal(r.status, 0, r.stderr + r.stdout); return JSON.parse(r.stdout.trim().split('\n').pop()); };

// In-process passes: WK_HOME points into the sandbox for the call only; notifications off, no recover pass.
async function inproc(s, fn) {
  const keep = { WK_HOME: process.env.WK_HOME, WK_WATCH_NOTIFY: process.env.WK_WATCH_NOTIFY, WK_WATCH_RECOVER_S: process.env.WK_WATCH_RECOVER_S, WK_WATCH_CONFIG: process.env.WK_WATCH_CONFIG };
  Object.assign(process.env, { WK_HOME: s.wk, WK_WATCH_NOTIFY: '0', WK_WATCH_RECOVER_S: '0' });
  delete process.env.WK_WATCH_CONFIG;
  try { return await fn(); } finally { for (const [k, v] of Object.entries(keep)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}
const cards = s => inproc(s, () => G.readSuggestions(NOW.getTime()));
// A fixed local noon, so quiet hours [22, 8] never cover it by chance.
const NOW = (() => { const d = new Date(); d.setHours(12, 0, 0, 0); return d; })();
const at = (ms, from = NOW) => new Date(from.getTime() + ms);
const MIN = 60e3, HOUR = 3600e3;
const CFG = { quiet_hours: [0, 0] };

// ---------------------------------------------------------------- part A: recover, then automerge
test('part A: the recover pass gets --cadence-ms, then wk-task automerge --all --json runs, and both results are kept', () => {
  const s = sandbox();
  const r = json(s.run(['check', '--json'], { WK_WATCH_NOTIFY: '0', WK_WATCH_CONFIG: s.config() }));
  assert.equal(r.recovered_now, true);
  assert.deepEqual(s.mark('passes'), ['recover recover --surface task --json --cadence-ms 300000', 'automerge automerge --all --json']);
  assert.deepEqual(W.recoverArgs(60000), ['recover', '--surface', 'task', '--json', '--cadence-ms', '60000']);
  assert.deepEqual(r.last_recover, { code: 0, actions: ['requeue:t1'] });
  assert.equal(r.last_automerge.code, 0);
  assert.deepEqual(r.last_automerge.actions, ['merged:x'], 'skip results are counted, not listed');
  assert.deepEqual(r.last_automerge.counts, { merged: 1, skip: 1 });
  const w = s.watch();
  assert.ok(Date.parse(w.last_automerge_at), 'watch.json keeps last_automerge_at');
  assert.deepEqual(w.last_automerge.actions, ['merged:x']);
  // The next pass inside the 5 minutes runs neither.
  json(s.run(['check', '--json'], { WK_WATCH_NOTIFY: '0', WK_WATCH_CONFIG: s.config() }));
  assert.equal(s.mark('passes').length, 2);
  // The log line names both passes.
  fs.rmSync(path.join(s.wk, 'watch.json'));
  const line = s.run(['check'], { WK_WATCH_NOTIFY: '0', WK_WATCH_CONFIG: s.config() });
  assert.equal(line.status, 0, line.stderr);
  assert.match(line.stdout, /recover: requeue:t1 \| merge: merged:x/);
  s.noAgents();
});

test('part A: a recover that throws still merges; an automerge that fails still keeps the recover result', () => {
  const s = sandbox();
  const r = json(s.run(['check', '--json'], { WK_WATCH_NOTIFY: '0', WK_WATCH_CONFIG: s.config(), FAKE_RECOVER_THROW: '1' }));
  assert.equal(r.last_recover.code, null);
  assert.match(r.last_recover.error, /watchdog broke/);
  assert.deepEqual(r.last_automerge.actions, ['merged:x']);
  assert.deepEqual(s.mark('passes').map(l => l.split(' ')[0]), ['recover', 'automerge']);

  const t = sandbox();
  const r2 = json(t.run(['check', '--json'], { WK_WATCH_NOTIFY: '0', WK_WATCH_CONFIG: t.config(), FAKE_AUTOMERGE_EXIT: '3' }));
  assert.deepEqual(r2.last_recover, { code: 0, actions: ['requeue:t1'] });
  assert.equal(r2.last_automerge.code, 3);
  assert.deepEqual(t.watch().last_recover, { code: 0, actions: ['requeue:t1'] });
  assert.equal(t.watch().last_automerge.code, 3);
  const line = t.run(['check'], { WK_WATCH_NOTIFY: '0', WK_WATCH_CONFIG: t.config(), WK_WATCH_RECOVER_S: '0' });
  assert.equal(line.status, 0, line.stderr);
});

test('part A: under the Stop switch (KILL) neither pass runs', () => {
  const s = sandbox();
  fs.writeFileSync(path.join(s.wk, 'KILL'), '');
  s.task('20261130-100000-waits', { queued_at: at(-2 * HOUR).toISOString() });
  const r = json(s.run(['check', '--json'], { WK_WATCH_CONFIG: s.config() }));
  assert.equal(r.killed, true);
  assert.deepEqual(s.mark('passes'), []);
  assert.deepEqual(s.mark('osascript'), []);
  assert.ok(!fs.existsSync(path.join(s.wk, 'suggestions.jsonl')), 'no card under KILL');
  s.noAgents();
});

// ---------------------------------------------------------------- part B: the stuck alert
test('part B: decideStuck: all three conditions, one alert per incident, repeats, quiet hours, 0 = off, a check-in closes it', () => {
  const t = NOW.getTime();
  const waiting = [{ id: 'a', since: t - 50 * MIN }, { id: 'b', since: t - 10 * MIN }];
  const base = { now: t, afterMin: 45, repeatH: 24, quiet: [0, 0], waiting, checkinAt: 0, alive: 0, prev: null };
  // Not stuck: under the limit, a fresh check-in, a live task, nothing waits.
  assert.equal(W.decideStuck({ ...base, waiting: [{ id: 'a', since: t - 40 * MIN }] }).stuck, null);
  assert.equal(W.decideStuck({ ...base, checkinAt: t - 10 * MIN }).stuck, null);
  assert.equal(W.decideStuck({ ...base, alive: 1 }).stuck, null);
  assert.equal(W.decideStuck({ ...base, waiting: [] }).stuck, null);
  // An old check-in does not count.
  assert.equal(W.decideStuck({ ...base, checkinAt: t - 3 * HOUR }).alert, true);
  // Stuck: one alert, with the longest wait and the count.
  const d1 = W.decideStuck(base);
  assert.equal(d1.alert, true); assert.equal(d1.count, 2); assert.equal(d1.waitMs, 50 * MIN);
  assert.equal(d1.stuck.since, NOW.toISOString()); assert.equal(d1.stuck.alerted_at, NOW.toISOString()); assert.equal(d1.stuck.waiting, 2);
  assert.equal(d1.stuck.checkin_at, null);
  // The next pass: still stuck, no second alert.
  const d2 = W.decideStuck({ ...base, now: t + 30 * MIN, prev: d1.stuck });
  assert.equal(d2.alert, false); assert.equal(d2.stuck.since, d1.stuck.since);
  // After stuck_repeat_h: one more; with 0, never again.
  const d3 = W.decideStuck({ ...base, now: t + 24 * HOUR, prev: d1.stuck });
  assert.equal(d3.alert, true); assert.equal(d3.stuck.alerts, 2);
  assert.equal(W.decideStuck({ ...base, now: t + 200 * HOUR, repeatH: 0, prev: d1.stuck }).alert, false);
  // Quiet hours: stuck, but no alert; the alert comes after them.
  const q = W.decideStuck({ ...base, quiet: [0, 23] });
  assert.ok(q.stuck); assert.equal(q.alert, false); assert.equal(q.stuck.alerted_at, null);
  const after = new Date(NOW); after.setHours(23, 30, 0, 0);
  assert.equal(W.decideStuck({ ...base, now: after.getTime(), quiet: [0, 23], prev: q.stuck }).alert, true);
  // 0 = off.
  const off = W.decideStuck({ ...base, afterMin: 0 });
  assert.equal(off.stuck, null); assert.equal(off.alert, false);
  // A check-in after the incident began closes it.
  const c = W.decideStuck({ ...base, now: t + 5 * MIN, checkinAt: t + 2 * MIN, prev: d1.stuck });
  assert.equal(c.closed.since, d1.stuck.since); assert.equal(c.stuck, null); assert.equal(c.alert, false);
  // The settings are checked.
  assert.deepEqual(W.watchCfg({}), { stuck_after_min: 45, stuck_repeat_h: 24, quiet_hours: [22, 8], notify_new_tasks: 'auto', merge_wait_alert_h: 6, test_timeout_min: 10 });
  assert.equal(W.watchCfg({ stuck_after_min: 2 }).stuck_after_min, 45);
  assert.equal(W.watchCfg({ stuck_after_min: 0 }).stuck_after_min, 0);
  assert.deepEqual(W.watchCfg({ quiet_hours: [25, 1] }).quiet_hours, [22, 8]);
  assert.equal(W.watchCfg({ notify_new_tasks: 'loud' }).notify_new_tasks, 'auto');
  assert.equal(W.watchCfg({ merge_wait_alert_h: 200 }).merge_wait_alert_h, 6);
  assert.equal(W.inQuiet(new Date(2026, 10, 30, 23), [22, 8]), true);
  assert.equal(W.inQuiet(new Date(2026, 10, 30, 7), [22, 8]), true);
  assert.equal(W.inQuiet(new Date(2026, 10, 30, 8), [22, 8]), false);
  assert.equal(W.inQuiet(new Date(2026, 10, 30, 3), [0, 0]), false);
});

test('part B: a stuck pass makes one card, the next pass none, and a check-in closes it', async () => {
  const s = sandbox();
  s.task('20261130-100000-waits', { queued_at: at(-2 * HOUR).toISOString() });
  s.task('20261130-100001-held', { queued_at: at(-2 * HOUR).toISOString() });
  fs.writeFileSync(path.join(s.wk, 'tasks', '20261130-100001-held', 'hold'), JSON.stringify({ at: NOW.toISOString(), note: 'owner hold' }));
  const r1 = await inproc(s, () => W.check({ now: NOW, config: CFG }));
  assert.equal(r1.alerts.stuck.alert, true, JSON.stringify(r1.alerts));
  assert.ok(r1.alerts.stuck.card);
  assert.equal(r1.stuck.since, NOW.toISOString());
  let c = await cards(s);
  assert.equal(c.length, 1);
  assert.equal(c[0].from, 'watchkeeper');
  assert.equal(c[0].title, 'Gemini has not picked up work for 2 h');
  // P2-298: the schedule is the automation "Watchkeeper queue check"; the step says how to switch it on or set it up.
  assert.equal(c[0].detail, '1 task waits. The Antigravity schedule has never checked in. In the Antigravity IDE, press Start the next task in a new chat in the W panel. In the Antigravity App, switch on "Watchkeeper queue check" under Automations (Set up for the App in the W panel).');
  assert.equal(s.watch().stuck.since, NOW.toISOString());

  const r2 = await inproc(s, () => W.check({ now: at(10 * MIN), config: CFG }));
  assert.equal(r2.alerts.stuck.alert, false);
  assert.equal((await cards(s)).length, 1, 'no second card for the same incident');

  s.checkin(at(15 * MIN));
  const r3 = await inproc(s, () => W.check({ now: at(16 * MIN), config: CFG }));
  assert.equal(r3.stuck, null);
  assert.equal(r3.alerts.stuck.closed.length, 1);
  c = await cards(s);
  assert.equal(c.length, 1);
  assert.equal(c[0].state, 'ok');
  assert.equal(c[0].decision.text, 'resolved by a check-in');
  assert.equal(s.watch().stuck, null);
  s.noAgents();
});

test('part B: a live task, quiet hours and stuck_after_min 0 each keep the card away', async () => {
  const s = sandbox();
  s.task('20261130-100000-waits', { queued_at: at(-2 * HOUR).toISOString() });
  const q = await inproc(s, () => W.check({ now: NOW, config: { quiet_hours: [0, 23] } }));
  assert.ok(q.stuck, 'the incident is kept'); assert.equal(q.alerts.stuck.alert, false);
  assert.equal((await cards(s)).length, 0, 'no card in quiet hours');

  const t = sandbox();
  t.task('20261130-100000-waits', { queued_at: at(-2 * HOUR).toISOString() });
  t.task('20261130-100002-busy', { status: 'taken', taken_at: at(-1 * MIN).toISOString() });
  fs.writeFileSync(path.join(t.wk, 'tasks', '20261130-100002-busy', 'heartbeat'), '');
  const a = await inproc(t, () => W.check({ now: NOW, config: CFG }));
  assert.equal(a.stuck, null, 'a live task is not stuck');
  assert.equal((await cards(t)).length, 0);

  const u = sandbox();
  u.task('20261130-100000-waits', { queued_at: at(-2 * HOUR).toISOString() });
  const o = await inproc(u, () => W.check({ now: NOW, config: { ...CFG, stuck_after_min: 0 } }));
  assert.equal(o.stuck, null);
  assert.equal((await cards(u)).length, 0);
});

test('part B: a repeat alert after stuck_repeat_h replaces the earlier card; no task waiting closes it', async () => {
  const s = sandbox();
  s.task('20261130-100000-waits', { queued_at: at(-2 * HOUR).toISOString() });
  await inproc(s, () => W.check({ now: NOW, config: { ...CFG, stuck_repeat_h: 1 } }));
  // P2-295 follow-up 2 set-up (rule S1): the checker ran all the time, so ended_at is a few seconds before the next pass.
  const wf = path.join(s.wk, 'watch.json');
  fs.writeFileSync(wf, JSON.stringify({ ...JSON.parse(fs.readFileSync(wf, 'utf8')), ended_at: at(61 * MIN - 5e3).toISOString() }));
  const r = await inproc(s, () => W.check({ now: at(61 * MIN), config: { ...CFG, stuck_repeat_h: 1 } }));
  assert.equal(r.alerts.stuck.alert, true);
  let c = await cards(s);
  assert.equal(c.length, 2);
  assert.equal(c[0].state, 'ok'); assert.equal(c[0].decision.text, 'replaced by a newer alert');
  assert.equal(c[1].state, 'open');
  s.setTask('20261130-100000-waits', { status: 'taken' });
  await inproc(s, () => W.check({ now: at(62 * MIN), config: CFG }));
  c = await cards(s);
  assert.equal(c[1].state, 'ok'); assert.equal(c[1].decision.text, 'resolved: no task waits any more');
});

test('part B: the stuck alert also sends one notification (osascript) from the command line', () => {
  const s = sandbox();
  s.task('20261130-100000-waits', { queued_at: new Date(Date.now() - 2 * HOUR).toISOString() });
  const r = json(s.run(['check', '--json'], { WK_WATCH_RECOVER_S: '0', WK_WATCH_CONFIG: s.config({ notify_new_tasks: 'off' }) }));
  assert.equal(r.alerts.stuck.alert, true);
  const sent = s.mark('osascript');
  assert.equal(sent.length, 1, sent.join('\n'));
  assert.match(sent[0], /1 task waits\. The Antigravity schedule has never checked in\./);
  assert.match(sent[0], /Gemini has not picked up work for 2 h/);
  s.noAgents();
});

// ---------------------------------------------------------------- part C: quieter notices about new Gemini work
test('part C: auto stays quiet about new Gemini work after a recent check-in, Claude handoffs are still told; on and off', () => {
  const run = (mode, checkin) => {
    const s = sandbox();
    if (checkin) s.checkin(Date.now() - 10 * MIN);
    s.task('20261130-110000-one');
    s.handoffs({ a: { workspace: '/w/a', updated_at: '2026-11-30T11:00:00Z', to_engine: 'claude', title: 'for claude' } });
    const r = json(s.run(['check', '--json'], { WK_WATCH_RECOVER_S: '0', WK_WATCH_CONFIG: s.config(mode ? { notify_new_tasks: mode } : {}) }));
    assert.deepEqual(r.notified.sort(), ['handoff:/w/a@2026-11-30T11:00:00Z', 'task:20261130-110000-one'], 'notified stays complete');
    s.noAgents();
    return s.mark('osascript');
  };
  let sent = run('auto', true);
  assert.equal(sent.length, 1, sent.join('\n')); assert.match(sent[0], /Gemini handed work to Claude: for claude/);
  sent = run(null, true);
  assert.equal(sent.length, 1, 'auto is the default');
  sent = run('auto', false);
  assert.equal(sent.length, 2, 'auto tells when the schedule has not checked in');
  sent = run('on', true);
  assert.equal(sent.length, 2); assert.ok(sent.some(l => l.includes('A task waits for Gemini: title of 20261130-110000-one')));
  sent = run('off', false);
  assert.equal(sent.length, 1); assert.match(sent[0], /Gemini handed work to Claude/);
});

// ---------------------------------------------------------------- part H: finished work that waits to be merged
const waiting = (s, id, ago, extra = {}) => s.task(id, { status: 'verified', attempt: 1, title: 'Fix the footer links', repo: s.base,
  merge_wait: { at: at(-ago).toISOString(), reason: 'repository busy' }, ...extra });

test('part H: under the limit no card; over it exactly one, with the reason, the time and both commands; the next pass none', async () => {
  const s = sandbox(), id = '20261130-090000-footer';
  waiting(s, id, 1 * HOUR);
  let r = await inproc(s, () => W.check({ now: NOW, config: CFG }));
  assert.deepEqual(r.alerts.merge.cards, []);
  assert.equal(r.merge_waits.count, 1); assert.deepEqual(r.merge_waits.ids, [id]);
  assert.equal(r.merge_waits.since[`mergewait:${id}:a1`], at(-1 * HOUR).toISOString());
  assert.equal((await cards(s)).length, 0);

  // wk-task writes merge_wait.at again on each try; the first time seen is kept.
  s.setTask(id, { merge_wait: { at: at(6 * HOUR).toISOString(), reason: 'repository busy' } });
  r = await inproc(s, () => W.check({ now: at(6 * HOUR), config: CFG }));
  assert.equal(r.alerts.merge.cards.length, 1, JSON.stringify(r.alerts));
  assert.equal(s.watch().merge_waits.since[`mergewait:${id}:a1`], at(-1 * HOUR).toISOString());
  const c = await cards(s);
  assert.equal(c.length, 1);
  assert.equal(c[0].title, 'Finished work waits to be merged: "Fix the footer links"');
  const lines = c[0].detail.split('\n');
  assert.match(lines[0], /^Another Watchkeeper command was working in your repository\. It has waited since \d\d:\d\d \(7 h\)\.$/);
  assert.equal(lines[1], `To merge it now: wk-task merge ${id}. To drop it: wk-task discard ${id}.`);

  r = await inproc(s, () => W.check({ now: at(7 * HOUR), config: CFG }));
  assert.deepEqual(r.alerts.merge.cards, []);
  assert.equal((await cards(s)).length, 1, 'one card per task and attempt');
  s.noAgents();
});

test('part H: a merge closes the card; a requeue closes it too', async () => {
  const s = sandbox(), id = '20261130-090000-footer', id2 = '20261130-090001-header';
  waiting(s, id, 7 * HOUR); waiting(s, id2, 8 * HOUR, { title: 'Fix the header' });
  const r = await inproc(s, () => W.check({ now: NOW, config: CFG }));
  assert.equal(r.alerts.merge.cards.length, 2);
  s.setTask(id, { status: 'merged', merge_wait: null, merged_by: 'auto' });
  s.setTask(id2, { status: 'queued', attempt: 2, merge_wait: null });
  const r2 = await inproc(s, () => W.check({ now: at(1 * MIN), config: CFG }));
  assert.equal(r2.alerts.merge.closed.length, 2);
  assert.equal(r2.merge_waits.count, 0);
  const c = await cards(s);
  const byTitle = Object.fromEntries(c.map(x => [x.title, x]));
  assert.equal(byTitle['Finished work waits to be merged: "Fix the footer links"'].state, 'ok');
  assert.equal(byTitle['Finished work waits to be merged: "Fix the footer links"'].decision.text, 'resolved: merged');
  assert.equal(byTitle['Finished work waits to be merged: "Fix the header"'].decision.text, 'resolved: the task is queued');
});

test('part H: merge_wait_alert_h 0 is off, and quiet hours hold the card', async () => {
  const s = sandbox();
  waiting(s, '20261130-090000-footer', 30 * HOUR);
  const off = await inproc(s, () => W.check({ now: NOW, config: { ...CFG, merge_wait_alert_h: 0 } }));
  assert.deepEqual(off.alerts.merge.cards, []);
  assert.equal(off.merge_waits.count, 1, 'the wait is still counted');
  const q = await inproc(s, () => W.check({ now: NOW, config: { quiet_hours: [0, 23] } }));
  assert.deepEqual(q.alerts.merge.cards, []);
  assert.equal((await cards(s)).length, 0);
  const late = new Date(NOW); late.setHours(23, 30, 0, 0);
  const after = await inproc(s, () => W.check({ now: late, config: { quiet_hours: [0, 23] } }));
  assert.equal(after.alerts.merge.cards.length, 1, 'the card comes after the quiet hours');
});

test('part H: the reason sentence for other branch names both branches', async () => {
  assert.equal(await W.reasonSentence({ merge_wait: { reason: 'no branch' }, base_branch: 'main' }), 'Your repository is on no branch right now (a detached HEAD).'); // P2-295 F3: without base_branch the sentence differs (test/p2-295-fix-w)
  assert.match(await W.reasonSentence({ merge_wait: { reason: 'other branch' }, base_branch: 'main', repo: '/nonexistent-p2-295' }),
    /^Your repository is on another branch than the one Gemini started this task on \(main\)\.$/);
  assert.equal(W.mergeKey({ id: 'x', attempt: 2 }), 'mergewait:x:a2');
});

// ---------------------------------------------------------------- after 3.10.0: Gemini turns that ended in an error
// P2-298 changed both tails on purpose: no more /schedule timers in a chat; the automation "Watchkeeper queue check" is the schedule.
// P2-302 changed them again: the Antigravity IDE runs no automations, so the plain words name the W panel's Start button.
const PLAIN_TAIL = 'In the Antigravity IDE, press Start the next task in a new chat in the W panel. In the Antigravity App, switch on "Watchkeeper queue check" under Automations (Set up for the App in the W panel).';
const ERROR_TAIL = 'possibly its usage limit, which resets by itself. In the Antigravity App, check that "Watchkeeper queue check" is on under Automations.';
test('after 3.10.0: the stuck alert words say that Gemini stopped with an error; without errors the plain words stay', () => {
  const base = { waitMs: 2 * HOUR, count: 1, checkinAt: at(-90 * MIN).getTime(), now: NOW.getTime() };
  const plain = W.stuckWords(base);
  assert.equal(plain.title, 'Gemini has not picked up work for 2 h');
  assert.equal(plain.text, `1 task waits. The Antigravity schedule last checked in at 10:30. ${PLAIN_TAIL}`);
  for (const errors of [null, undefined, {}, { errors: 0, lastAt: 5 }, { errors: 2, lastAt: 0 }, { errors: 1.5, lastAt: 5 }, { errors: '2', lastAt: 5 }]) {
    assert.deepEqual(W.stuckWords({ ...base, errors }), plain, JSON.stringify(errors));
  }
  const two = W.stuckWords({ ...base, errors: { errors: 2, lastAt: at(-16 * MIN).getTime() } });
  assert.equal(two.title, plain.title);
  assert.equal(two.text, `1 task waits. The Antigravity schedule last checked in at 10:30. Since then Gemini stopped with an error 2 times (latest 11:44): ${ERROR_TAIL}`);
  const one = W.stuckWords({ ...base, count: 3, checkinAt: 0, errors: { errors: 1, lastAt: at(-16 * MIN).getTime() } });
  assert.equal(one.text, `3 tasks wait. The Antigravity schedule has never checked in. In the last two hours Gemini stopped with an error 1 time (latest 11:44): ${ERROR_TAIL}`);
  // The Mac notice cuts its text at 300 characters (notify). The longest forms (three-digit counts, both times on another
  // day) still fit, so the step at the end is never cut off; the plain words fit as well.
  const late = { waitMs: 30 * HOUR, count: 123, now: new Date(2026, 10, 30, 0, 10).getTime(), errors: { errors: 456, lastAt: new Date(2026, 10, 29, 23, 59).getTime() } };
  const longA = W.stuckWords({ ...late, checkinAt: new Date(2026, 10, 29, 23, 20).getTime() });
  assert.equal(longA.text, `123 tasks wait. The Antigravity schedule last checked in at 23:20 on 29 Nov. Since then Gemini stopped with an error 456 times (latest 23:59 on 29 Nov): ${ERROR_TAIL}`);
  const longB = W.stuckWords({ ...late, checkinAt: 0 });
  assert.equal(longB.text, `123 tasks wait. The Antigravity schedule has never checked in. In the last two hours Gemini stopped with an error 456 times (latest 23:59 on 29 Nov): ${ERROR_TAIL}`);
  const longPlain = W.stuckWords({ ...late, checkinAt: new Date(2026, 10, 29, 23, 20).getTime(), errors: null });
  for (const w of [longA, longB, longPlain, two, one, plain]) assert.ok(w.text.length <= 300, `${w.text.length} characters: ${w.text}`);
  assert.ok(longA.text.length > 280, `the longest form is measured (${longA.text.length})`);
});

test('after 3.10.0: a stuck pass reads the turn log: errors since the check-in are in the card, older ones are not', async () => {
  const turns = (s, rows) => { const f = path.join(s.wk, 'gemini', 'sessions.jsonl'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, rows.map(r => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n'); };
  const row = (min, reason) => ({ at: at(min * MIN).toISOString(), conversation_id: 'c', model: 'm', workspace: null, reason });
  // checked in at 10:30; an error before it, two after it, a normal ending in another conversation, junk and a future row
  const s = sandbox();
  s.task('20261130-100000-waits', { queued_at: at(-2 * HOUR).toISOString() });
  s.checkin(at(-90 * MIN));
  turns(s, [row(-100, 'ERROR'), row(-89, 'NO_TOOL_CALL'), row(-17, 'ERROR'), 'not json', row(-16, 'ERROR'), row(-5, 'NO_TOOL_CALL'), row(30, 'ERROR')]);
  const before = fs.readFileSync(path.join(s.wk, 'gemini', 'sessions.jsonl'), 'utf8');
  const r1 = await inproc(s, () => W.check({ now: NOW, config: CFG }));
  assert.equal(r1.alerts.stuck.alert, true, JSON.stringify(r1.alerts));
  let c = await cards(s);
  assert.equal(c.length, 1);
  assert.equal(c[0].title, 'Gemini has not picked up work for 2 h');
  assert.equal(c[0].detail, `1 task waits. The Antigravity schedule last checked in at 10:30. Since then Gemini stopped with an error 2 times (latest 11:44): ${ERROR_TAIL}`);
  assert.equal(fs.readFileSync(path.join(s.wk, 'gemini', 'sessions.jsonl'), 'utf8'), before, 'the checker only reads the turn log');
  // errors older than two hours no longer explain the silence: the plain words
  const s2 = sandbox();
  s2.task('20261130-100000-waits', { queued_at: at(-5 * HOUR).toISOString() });
  s2.checkin(at(-4 * HOUR));
  turns(s2, [row(-200, 'ERROR'), row(-190, 'ERROR')]);
  const r2 = await inproc(s2, () => W.check({ now: NOW, config: CFG }));
  assert.equal(r2.alerts.stuck.alert, true, JSON.stringify(r2.alerts));
  c = await cards(s2);
  assert.equal(c[0].detail, `1 task waits. The Antigravity schedule last checked in at 08:00. ${PLAIN_TAIL}`);
  // no turn log, and a turn log that is a folder: the plain words, and the pass does not fail
  for (const broken of [false, true]) {
    const s3 = sandbox();
    s3.task('20261130-100000-waits', { queued_at: at(-2 * HOUR).toISOString() });
    if (broken) fs.mkdirSync(path.join(s3.wk, 'gemini', 'sessions.jsonl'), { recursive: true });
    const r3 = await inproc(s3, () => W.check({ now: NOW, config: CFG }));
    assert.equal(r3.alerts.stuck.alert, true, JSON.stringify(r3.alerts));
    assert.equal((await cards(s3))[0].detail, `1 task waits. The Antigravity schedule has never checked in. ${PLAIN_TAIL}`);
    s3.noAgents();
  }
  s.noAgents(); s2.noAgents();
});
