// P2-298: the checker and the queue check (bin/wk-dispatch.mjs). The queue check's own check-in (bridge/dispatch-last)
// counts as the schedule's: it closes the stuck alert, its time is in the stuck words, and the newer of the two check-ins
// answers for the alert "runs but takes no work". The approvals watch: one alert while Antigravity's allow list lacks
// approvals Watchkeeper recorded, with the one command that adds them back; it never changes Antigravity's settings.
// Everything runs in-process in a temporary HOME and WK_HOME with notifications off; nothing is started.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const W = await import(path.join(root, 'bin', 'wk-watch.mjs'));
const G = await import(path.join(root, 'bin', 'gemini-lib.mjs'));
const A = await import(path.join(root, 'bin', 'antigravity-lib.mjs'));
const made = [];
test.after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

function sandbox() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wk-p2-298w-'))); made.push(base);
  const s = { base, home: path.join(base, 'home'), wk: path.join(base, 'home', '.wk') };
  for (const d of [s.home, s.wk, path.join(s.wk, 'bridge')]) fs.mkdirSync(d, { recursive: true });
  s.task = (id, meta = {}) => {
    const d = path.join(s.wk, 'tasks', id); fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'meta.json'), JSON.stringify({ id, status: 'queued', title: `title of ${id}`, ...meta }));
  };
  // A check-in file: the JSON, and its mtime is the check-in time (as the checker reads it).
  s.bridge = (name, data, when) => {
    const f = path.join(s.wk, 'bridge', name);
    fs.writeFileSync(f, typeof data === 'string' ? data : JSON.stringify(data));
    if (when) { const d = new Date(when); fs.utimesSync(f, d, d); }
    return f;
  };
  s.agyFile = path.join(s.home, '.gemini', 'config', 'config.json');
  s.agy = allow => { fs.mkdirSync(path.dirname(s.agyFile), { recursive: true }); fs.writeFileSync(s.agyFile, JSON.stringify({ userSettings: { globalPermissionGrants: allow } })); };
  s.record = rec => fs.writeFileSync(path.join(s.wk, 'antigravity-grants.json'), typeof rec === 'string' ? rec : JSON.stringify(rec));
  s.watch = () => JSON.parse(fs.readFileSync(path.join(s.wk, 'watch.json'), 'utf8'));
  return s;
}
// In-process passes: HOME and WK_HOME point into the sandbox for the call only (the approvals watch reads Antigravity's
// settings under HOME, so the owner's own file is never read); notifications off, no recover or merge pass.
async function inproc(s, fn) {
  const keys = ['HOME', 'WK_HOME', 'WK_WATCH_NOTIFY', 'WK_WATCH_RECOVER_S', 'WK_WATCH_CONFIG'];
  const keep = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  Object.assign(process.env, { HOME: s.home, WK_HOME: s.wk, WK_WATCH_NOTIFY: '0', WK_WATCH_RECOVER_S: '0' });
  delete process.env.WK_WATCH_CONFIG;
  try {
    assert.equal(os.homedir(), s.home, 'the sandbox HOME is in force');
    return await fn();
  } finally { for (const [k, v] of Object.entries(keep)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}
const cards = s => inproc(s, () => G.readSuggestions(NOW.getTime()));
// A fixed local noon, so quiet hours [22, 8] never cover it by chance.
const NOW = (() => { const d = new Date(); d.setHours(12, 0, 0, 0); return d; })();
const at = (ms, from = NOW) => new Date(from.getTime() + ms);
const MIN = 60e3, HOUR = 3600e3;
const CFG = { quiet_hours: [0, 0] };
const PLAIN_TAIL = 'In the Antigravity IDE, press Start the next task in a new chat in the W panel. In the Antigravity App, switch on "Watchkeeper queue check" under Automations (Set up for the App in the W panel).';

// ---------------------------------------------------------------- the queue check's check-in
test('readDispatch: each outcome of the queue check in the shape of a check-in; the newer check-in answers', async () => {
  const s = sandbox();
  const f = path.join(s.wk, 'bridge', 'dispatch-last'), T = NOW.getTime();
  await inproc(s, () => {
    assert.deepEqual(W.readDispatch(f, T), { at: 0, outcome: null, reason: null, command: 'dispatch', run: null });
    for (const o of ['idle', 'busy', 'stopped']) {
      s.bridge('dispatch-last', { time: at(-5 * MIN).toISOString(), command: 'dispatch', outcome: o, reason: `why ${o}` }, at(-5 * MIN));
      assert.deepEqual(W.readDispatch(f, T), { at: at(-5 * MIN).getTime(), outcome: o, reason: `why ${o}`, command: 'dispatch', run: null });
    }
    s.bridge('dispatch-last', { outcome: 'error', item: { kind: 'task', id: 'a', title: 'Fix' }, reason: 'agentapi exited with code 1: no conversation id.\n' }, at(-5 * MIN));
    assert.deepEqual(W.readDispatch(f, T), { at: at(-5 * MIN).getTime(), outcome: 'error', reason: 'The queue check could not start a Gemini chat: agentapi exited with code 1: no conversation id.', command: 'dispatch', run: null });
    s.bridge('dispatch-last', { outcome: 'error', item: { kind: 'task', id: 'a', title: 'Fix' } }, at(-5 * MIN));
    assert.equal(W.readDispatch(f, T).reason, 'The queue check could not start a Gemini chat.');
    // review M4: a run that failed with no item failed as a whole
    s.bridge('dispatch-last', { outcome: 'error', reason: 'Cannot read ~/.wk/tasks: EACCES.' }, at(-5 * MIN));
    assert.deepEqual([W.readDispatch(f, T).outcome, W.readDispatch(f, T).reason], ['error', 'The queue check failed: Cannot read ~/.wk/tasks: EACCES.']);
    s.bridge('dispatch-last', { outcome: 'error' }, at(-5 * MIN));
    assert.equal(W.readDispatch(f, T).reason, 'The queue check failed.');
    // review M1: the wait after a start that failed is that failure, never "a chat was started"
    s.bridge('dispatch-last', { outcome: 'wait', time: at(-5 * MIN).toISOString(), item: { kind: 'task', id: 'a', title: 'Fix' }, error: 'agentapi: no Antigravity window is open',
      reason: 'The queue check could not start a Gemini chat for this task at 11:30 (agentapi: no Antigravity window is open); it tries again after 11:55.' }, at(-5 * MIN));
    assert.deepEqual([W.readDispatch(f, T).outcome, W.readDispatch(f, T).reason], ['error', 'The queue check could not start a Gemini chat: agentapi: no Antigravity window is open.']);
    // started: the chat began at the run's own time
    s.bridge('dispatch-last', { outcome: 'started', time: at(-5 * MIN).toISOString() }, at(-5 * MIN));
    assert.deepEqual(W.readDispatch(f, T), { at: at(-5 * MIN).getTime(), outcome: 'seen', command: 'dispatch', run: null,
      reason: 'The queue check started a Gemini chat at 11:55, but Gemini has taken nothing: it may be waiting for your answer in Antigravity, or it stopped with an error.' });
    // wait (between two starts): the latest start of any item; junk records are passed over
    s.bridge('dispatch-last', { outcome: 'wait', time: at(-2 * MIN).toISOString(), items: { 'task:a#1': { last_at: at(-40 * MIN).toISOString() }, 'task:b#1': { last_at: at(-25 * MIN).toISOString() }, junk: null, bad: { last_at: 'never' } } }, at(-2 * MIN));
    let r = W.readDispatch(f, T);
    assert.equal(r.outcome, 'seen');
    assert.match(r.reason, /^The queue check started a Gemini chat at 11:35, but /);
    s.bridge('dispatch-last', { outcome: 'wait', items: [] }, at(-2 * MIN));
    assert.match(W.readDispatch(f, T).reason, /^The queue check started a Gemini chat, but /);
    // another day: the date is said too
    s.bridge('dispatch-last', { outcome: 'started', time: at(-26 * HOUR).toISOString() }, at(-2 * MIN));
    assert.match(W.readDispatch(f, T).reason, / at 10:00 on \d{1,2} [A-Z][a-z]{2}, but /);
    // a file that is not the dispatcher's JSON: unknown, which never raises an alert
    for (const junk of ['[]', '"x"', 'not json', '{"outcome":"teleported"}', '{"outcome":["error"]}']) {
      s.bridge('dispatch-last', junk, at(-1 * MIN));
      r = W.readDispatch(f, T);
      assert.equal(r.outcome, null, junk); assert.equal(r.at, at(-1 * MIN).getTime());
    }
  });
  const a = { at: 5, outcome: 'seen' }, b = { at: 10, outcome: 'idle' };
  assert.equal(W.newerCheckin(a, b), b);
  assert.equal(W.newerCheckin(b, a), b);
  assert.equal(W.newerCheckin(a, { at: 5 }), a, 'a tie keeps the schedule\'s own check-in');
  assert.equal(W.newerCheckin(a, null), a);
  assert.equal(W.newerCheckin(null, b), b);
});

test('a queue-check run is a check-in: it closes the stuck alert, and the stuck words give its time', async () => {
  const s = sandbox();
  s.task('20261201-100000-waits', { queued_at: at(-2 * HOUR).toISOString() });
  const r1 = await inproc(s, () => W.check({ now: NOW, config: CFG }));
  assert.equal(r1.alerts.stuck.alert, true, JSON.stringify(r1.alerts));
  assert.equal((await cards(s))[0].detail, `1 task waits. The Antigravity schedule has never checked in. ${PLAIN_TAIL}`);
  s.bridge('dispatch-last', { outcome: 'idle', reason: 'nothing waits' }, at(10 * MIN));
  const r2 = await inproc(s, () => W.check({ now: at(11 * MIN), config: CFG }));
  assert.equal(r2.alerts.stuck.closed.length, 1, JSON.stringify(r2.alerts));
  assert.equal(r2.stuck, null);
  const c = await cards(s);
  assert.equal(c[0].decision.text, 'resolved by a check-in');
  assert.equal(s.watch().bridge.routes.last_queue_check, at(10 * MIN).toISOString(), 'the panel sees the queue check\'s time');
  // only the queue check ever checked in, 90 minutes ago: its time is in the words
  const s2 = sandbox();
  s2.task('20261201-100000-waits', { queued_at: at(-2 * HOUR).toISOString() });
  s2.bridge('dispatch-last', { outcome: 'started', time: at(-90 * MIN).toISOString() }, at(-90 * MIN));
  const r3 = await inproc(s2, () => W.check({ now: NOW, config: CFG }));
  assert.equal(r3.alerts.stuck.alert, true, JSON.stringify(r3.alerts));
  assert.equal(r3.alerts.no_handout.alert, false, 'a check-in that old is the stuck alert\'s case');
  assert.equal((await cards(s2))[0].detail, `1 task waits. The Antigravity schedule last checked in at 10:30. ${PLAIN_TAIL}`);
});

test('the queue check started a chat or failed to, and Gemini took nothing: the alert "runs but takes no work" says so', async () => {
  const task = s => s.task('20261201-100000-waits', { queued_at: at(-2 * HOUR).toISOString() });
  // a chat started five minutes ago: Gemini gets its grace time first
  const s0 = sandbox(); task(s0);
  s0.bridge('dispatch-last', { outcome: 'started', time: at(-5 * MIN).toISOString() }, at(-5 * MIN));
  const r0 = await inproc(s0, () => W.check({ now: NOW, config: CFG }));
  assert.equal(r0.alerts.no_handout.alert, false, JSON.stringify(r0.alerts));
  assert.equal(r0.alerts.stuck.alert, false);
  // waiting between starts, the last start 25 minutes ago, the run 20 minutes ago: the alert, with the start time
  const s = sandbox(); task(s);
  s.bridge('dispatch-last', { outcome: 'wait', time: at(-20 * MIN).toISOString(), items: { 'task:20261201-100000-waits#1': { attempts: 1, last_at: at(-25 * MIN).toISOString() } } }, at(-20 * MIN));
  const r1 = await inproc(s, () => W.check({ now: NOW, config: CFG }));
  assert.equal(r1.alerts.no_handout.alert, true, JSON.stringify(r1.alerts));
  assert.equal(r1.alerts.stuck.alert, false);
  let c = await cards(s);
  assert.equal(c.length, 1);
  assert.equal(c[0].title, "Gemini's schedule runs but takes no work");
  assert.equal(c[0].detail, '1 task waits, the longest for 2 h. The queue check started a Gemini chat at 11:35, but Gemini has taken nothing: it may be waiting for your answer in Antigravity, or it stopped with an error. See the tasks: node bin/wk-task.mjs list');
  // the old schedule's own check-in is newer and handed out a task: that answers, and the incident ends
  s.bridge('automation-last', { time: at(4 * MIN).toISOString(), command: 'take', run: 'r1', outcome: 'handed', reason: null }, at(4 * MIN));
  const r2 = await inproc(s, () => W.check({ now: at(5 * MIN), config: CFG }));
  assert.equal(r2.alerts.no_handout.closed.length, 1, JSON.stringify(r2.alerts));
  c = await cards(s);
  assert.equal(c[0].decision.text, 'resolved: the schedule handed out a task');
  // the queue check could not start a chat: the alert at once, with its reason
  const s3 = sandbox(); task(s3);
  s3.bridge('dispatch-last', { outcome: 'error', item: { kind: 'task', id: 'x', title: 'Fix' }, reason: 'agentapi was not found at ~/.gemini/antigravity/bin/agentapi.' }, at(-3 * MIN));
  const r3 = await inproc(s3, () => W.check({ now: NOW, config: CFG }));
  assert.equal(r3.alerts.no_handout.alert, true, JSON.stringify(r3.alerts));
  assert.equal((await cards(s3))[0].detail, '1 task waits, the longest for 2 h. The queue check could not start a Gemini chat: agentapi was not found at ~/.gemini/antigravity/bin/agentapi. See the tasks: node bin/wk-task.mjs list');
  // the longest words still fit the notice (300 characters)
  const long = W.noHandoutWords({ waitMs: 30 * HOUR, count: 123, checkinAt: NOW.getTime(), outcome: 'error', now: NOW.getTime(), command: 'dispatch',
    reason: W.readDispatch(s3.bridge('dispatch-last', { outcome: 'error', reason: 'x'.repeat(500) }, at(-1 * MIN)), NOW.getTime()).reason });
  assert.ok(long.text.length <= 300, `${long.text.length}: ${long.text}`);
});

// ---------------------------------------------------------------- the approvals watch
test('decideApprovals: one incident, an alert at once and again after repeat_h, none in the quiet hours, closed when they are back', () => {
  const T = NOW.getTime();
  assert.deepEqual(W.decideApprovals({ now: T, missing: 0 }), { approvals: null, alert: false, closed: null });
  const d1 = W.decideApprovals({ now: T, missing: 3, quiet: [0, 0] });
  assert.equal(d1.alert, true);
  assert.deepEqual(d1.approvals, { since: NOW.toISOString(), alerted_at: NOW.toISOString(), alerts: 1, missing: 3 });
  const d2 = W.decideApprovals({ now: T + HOUR, missing: 2, quiet: [0, 0], prev: d1.approvals });
  assert.equal(d2.alert, false);
  assert.deepEqual(d2.approvals, { ...d1.approvals, missing: 2 });
  const d3 = W.decideApprovals({ now: T + 24 * HOUR, missing: 2, quiet: [0, 0], prev: d2.approvals });
  assert.equal(d3.alert, true);
  assert.equal(d3.approvals.alerts, 2); assert.equal(d3.approvals.since, d1.approvals.since);
  assert.equal(W.decideApprovals({ now: T + 47 * HOUR, missing: 2, repeatH: 0, quiet: [0, 0], prev: d3.approvals }).alert, false, 'repeat_h 0: one alert only');
  assert.deepEqual(W.decideApprovals({ now: T + 25 * HOUR, missing: 0, quiet: [0, 0], prev: d3.approvals }), { approvals: null, alert: false, closed: d3.approvals });
  // the quiet hours: the incident opens without a word and alerts at the first pass after them
  const night = new Date(NOW); night.setHours(23, 0, 0, 0);
  const q1 = W.decideApprovals({ now: night.getTime(), missing: 1, quiet: [22, 8] });
  assert.equal(q1.alert, false); assert.equal(q1.approvals.alerted_at, null); assert.equal(q1.approvals.alerts, 0);
  const q2 = W.decideApprovals({ now: night.getTime() + 9 * HOUR, missing: 1, quiet: [22, 8], prev: q1.approvals });
  assert.equal(q2.alert, true); assert.equal(q2.approvals.alerts, 1); assert.equal(q2.approvals.since, q1.approvals.since);
  // a broken incident from the file starts again; junk counts are none
  for (const prev of ['x', [], { since: 'no date' }]) assert.equal(W.decideApprovals({ now: T, missing: 1, quiet: [0, 0], prev }).approvals.since, NOW.toISOString());
  for (const missing of [-1, 1.5, '2', NaN, null, undefined]) assert.equal(W.decideApprovals({ now: T, missing, quiet: [0, 0] }).approvals, null, String(missing));
});

test('approvals words: a grant in a few words; the command is never cut from the notice', async () => {
  const s = sandbox();
  await inproc(s, () => {
    const r = path.join(s.home, 'wk'), node = process.execPath;
    assert.equal(W.shortGrant(`command(${node} ${r}/bin/wk-task.mjs take)`), 'wk-task take');
    assert.equal(W.shortGrant(`command('/Applications/My Node/node' '${r}/bin/wk-bridge.mjs' status)`), 'wk-bridge status');
    assert.equal(W.shortGrant(`command(${node} ${r}/bin/wk-takeover.mjs)`), 'wk-takeover');
    assert.equal(W.shortGrant(`read_file(${s.wk}/tasks)`), 'reading ~/.wk/tasks');
    assert.equal(W.shortGrant(`write_file(${s.wk}/worktrees)`), 'writing ~/.wk/worktrees');
    assert.equal(W.shortGrant('something(else)'), 'something(else)');
  });
  const one = W.approvalsWords({ missing: 1, root: '~/wk', examples: ['wk-task take'] });
  assert.equal(one.title, "Antigravity is missing 1 of Watchkeeper's approvals");
  assert.equal(one.text, 'Gemini may stop and ask you before this step (wk-task take), and its work then waits. To add it back, run: node ~/wk/bin/wk.mjs setup');
  assert.equal(one.more, 'Removed them on purpose? Run the same command with --keep at the end, and this alert stops.');
  const many = W.approvalsWords({ missing: 39, root: '~/.claude/plugins/cache/watchkeeper/watchkeeper/3.11.0', examples: ['wk-task take', 'reading ~/.wk/tasks'] });
  assert.equal(many.text, 'Gemini may stop and ask you before these steps (wk-task take, reading ~/.wk/tasks, and more), and its work then waits. To add them back, run: node ~/.claude/plugins/cache/watchkeeper/watchkeeper/3.11.0/bin/wk.mjs setup');
  // a long folder: the examples go first, the command stays whole
  const deep = '/Volumes/' + 'Very Long Folder Name/'.repeat(7) + 'watchkeeper';
  const fit = W.approvalsWords({ missing: 39, root: deep, examples: ['wk-task take', 'reading /Volumes/Somewhere/.wk/tasks'] });
  assert.ok(fit.text.length <= 300, `${fit.text.length}: ${fit.text}`);
  assert.ok(fit.text.endsWith(`node ${deep}/bin/wk.mjs setup`));
  assert.ok(!fit.text.includes('reading /Volumes'), 'an example made room for the command');
  const none = W.approvalsWords({ missing: 2, root: '~/wk' });
  assert.equal(none.text, 'Gemini may stop and ask you before these steps, and its work then waits. To add them back, run: node ~/wk/bin/wk.mjs setup');
});

test('approvalsMissing: only once approvals were recorded, for their own folder and node; the ask and deny lists, keep mode and a missing settings file give none', async () => {
  const s = sandbox();
  const node = process.execPath, old = path.join(s.home, 'plugins', 'watchkeeper', '3.10.0');
  const wanted = A.wkGrants({ root: old, node, wkHome: s.wk }).grants;
  assert.ok(wanted.length > 10, `${wanted.length} grants`);
  await inproc(s, async () => {
    const none = async why => assert.deepEqual((await W.approvalsMissing()).missing, [], why);
    s.agy({ allow: [] });
    await none('no record: Watchkeeper never added approvals here');
    s.record({ added: [], root: old, node }); await none('nothing added (the keep mode at setup)');
    for (const rec of ['not json', '[]', { added: 'all', root: old, node }, { added: wanted, root: 'relative/folder', node }, { added: wanted, root: old }]) {
      s.record(rec); await none(`broken record: ${JSON.stringify(rec)}`);
    }
    s.record({ added: wanted, root: old, node, updated_at: NOW.toISOString() });
    // three removed from the allow list; the owner put one of them on the ask list: two count
    s.agy({ allow: wanted.slice(3), ask: [wanted[0]] });
    let m = await W.approvalsMissing();
    assert.deepEqual(m.missing, wanted.slice(1, 3));
    assert.equal(m.root, old);
    s.agy({ allow: wanted.slice(1), deny: [wanted[0]] });
    await none('on the deny list: the owner\'s choice');
    // the record's folder answers, not the checker's own (the checker runs from another folder here)
    assert.notEqual(old, root);
    s.agy({ allow: wanted });
    await none('all there for the recorded folder');
    // the keep mode chosen later
    s.agy({ allow: [] });
    fs.writeFileSync(A.autonomyFile(), JSON.stringify({ mode: 'keep' }));
    await none('keep mode');
    fs.writeFileSync(A.autonomyFile(), JSON.stringify({ mode: 'full' }));
    assert.equal((await W.approvalsMissing()).missing.length, wanted.length);
    // no Antigravity settings file (Antigravity removed or not set up): no alert
    fs.rmSync(s.agyFile);
    await none('no settings file');
    assert.ok(!fs.existsSync(s.agyFile), 'the watch never writes Antigravity\'s settings');
  });
});

test('approvals watch in a pass: one card with the fix, no second alert within a day, closed once they are back; Antigravity\'s settings stay untouched', async () => {
  const s = sandbox();
  const node = process.execPath, plug = path.join(s.home, 'plugins', 'watchkeeper', '3.11.0');
  const wanted = A.wkGrants({ root: plug, node, wkHome: s.wk }).grants;
  s.record({ added: wanted, root: plug, node, updated_at: NOW.toISOString() });
  s.agy({ allow: wanted.slice(2) });
  const before = fs.readFileSync(s.agyFile, 'utf8');
  const r1 = await inproc(s, () => W.check({ now: NOW, config: CFG }));
  assert.equal(r1.alerts.approvals.alert, true, JSON.stringify(r1.alerts));
  assert.deepEqual(r1.approvals, { since: NOW.toISOString(), alerted_at: NOW.toISOString(), alerts: 1, missing: 2 });
  assert.deepEqual(s.watch().approvals, r1.approvals);
  let c = await cards(s);
  assert.equal(c.length, 1);
  assert.equal(c[0].from, 'watchkeeper');
  assert.equal(c[0].title, "Antigravity is missing 2 of Watchkeeper's approvals");
  assert.match(c[0].detail, /^Gemini may stop and ask you before these steps \([^)]+\), and its work then waits\. To add them back, run: node ~\/plugins\/watchkeeper\/3\.11\.0\/bin\/wk\.mjs setup Removed them on purpose\? Run the same command with --keep at the end, and this alert stops\.$/);
  const r2 = await inproc(s, () => W.check({ now: at(HOUR), config: CFG }));
  assert.equal(r2.alerts.approvals.alert, false);
  assert.equal(r2.approvals.alerts, 1);
  assert.equal((await cards(s)).length, 1);
  assert.equal(fs.readFileSync(s.agyFile, 'utf8'), before, 'the checker only reads Antigravity\'s settings');
  s.agy({ allow: wanted });
  const r3 = await inproc(s, () => W.check({ now: at(2 * HOUR), config: CFG }));
  assert.equal(r3.alerts.approvals.closed.length, 1, JSON.stringify(r3.alerts));
  assert.equal(r3.approvals, null);
  assert.equal(s.watch().approvals, null);
  c = await cards(s);
  assert.equal(c[0].decision.text, 'resolved: the approvals are back');
  // settings that wk setup would refuse (not JSON; the list of the wrong type): no alert, and the pass does not fail
  for (const bad of ['{ not json', JSON.stringify({ userSettings: { globalPermissionGrants: { allow: 'all' } } })]) {
    fs.writeFileSync(s.agyFile, bad);
    const r4 = await inproc(s, () => W.check({ now: at(3 * HOUR), config: CFG }));
    assert.equal(r4.alerts.approvals.alert, false, JSON.stringify(r4.alerts.approvals));
    assert.equal(r4.approvals, null);
    assert.equal(fs.readFileSync(s.agyFile, 'utf8'), bad);
  }
});
