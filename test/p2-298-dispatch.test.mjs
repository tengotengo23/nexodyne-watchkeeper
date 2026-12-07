// P2-298 the zero-token queue check (bin/wk-dispatch.mjs). Everything runs in a temporary HOME and WK_HOME. agentapi is a
// fake (WK_AGENTAPI, or a fake on PATH for the guard) that records its arguments; agy, gemini and antigravity are fakes that
// must never be started. Proves: an empty queue starts nothing; one waiting item starts exactly one conversation, then
// waits 25, 55... minutes before it starts again; busy, stopped and the daily cap start nothing; an error never loops;
// handoffs only while the Bridge is on; the Copy Gemini prompt text; the inbox note for old /schedule timers; the guard.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = n => path.join(root, 'bin', n);
const CFG = JSON.parse(fs.readFileSync(path.join(root, 'config', 'gemini.json'), 'utf8'));
const NEVER = ['agy', 'gemini', 'antigravity'];

function sandbox() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wk-p2-298-')));
  const s = { base, home: path.join(base, 'home'), wk: path.join(base, 'home', '.wk'), bin: path.join(base, 'fakebin'), marks: path.join(base, 'marks'), repo: path.join(base, 'repo') };
  for (const d of [s.home, s.wk, s.bin, s.marks, s.repo]) fs.mkdirSync(d, { recursive: true });
  for (const name of NEVER) fs.writeFileSync(path.join(s.bin, name), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${path.join(s.marks, name)}'\nexit 0\n`, { mode: 0o755 });
  // The fake agentapi: records each call as JSON; agentapi-mode says ok (prints a conversation id), fail, tier (only the
  // four tiers are known) or hang.
  s.agentapi = path.join(s.base, 'agentapi-fake');
  fs.writeFileSync(s.agentapi, `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(path.join(s.marks, 'agentapi.jsonl'))}, JSON.stringify({ args, claudecode: process.env.CLAUDECODE || null }) + '\\n');
let mode = 'ok'; try { mode = fs.readFileSync(${JSON.stringify(path.join(s.marks, 'agentapi-mode'))}, 'utf8').trim(); } catch {}
const model = (args.find(a => a.startsWith('--model=')) || '').slice(8);
if (mode === 'fail') { process.stderr.write('agentapi: no Antigravity window is open\\n'); process.exit(1); }
if (mode === 'tier' && !['inherit', 'pro', 'flash', 'flash_lite'].includes(model)) { process.stderr.write('unsupported model: "' + model + '", must be one of \\'inherit\\', \\'flash\\', \\'pro\\', \\'flash_lite\\'\\n'); process.exit(1); }
if (mode === 'hang') { setTimeout(() => {}, 60000); return; }
process.stdout.write('Conversation ID: conv-1234\\n');
`, { mode: 0o755 });
  s.mode = m => fs.writeFileSync(path.join(s.marks, 'agentapi-mode'), m);
  s.calls = () => { try { return fs.readFileSync(path.join(s.marks, 'agentapi.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
  s.env = (extra = {}) => { const e = { PATH: `${s.bin}:/usr/bin:/bin`, HOME: s.home, WK_HOME: s.wk, TMPDIR: os.tmpdir(), WK_AGENTAPI: s.agentapi, ...extra };
    for (const k of Object.keys(e)) if (e[k] === undefined) delete e[k]; return e; };
  s.mark = name => { try { return fs.readFileSync(path.join(s.marks, name), 'utf8').split('\n').filter(Boolean); } catch { return []; } };
  s.never = () => { for (const a of NEVER) assert.deepEqual(s.mark(a), [], `${a} must never be started`); };
  s.run = (file, args, extra = {}) => spawnSync(process.execPath, [BIN(file), ...args], { env: s.env(extra), encoding: 'utf8', timeout: 60000 });
  s.dispatch = (extra = {}) => s.run('wk-dispatch.mjs', ['--from-automation'], extra);
  s.task = (id, meta = {}) => {
    const d = path.join(s.wk, 'tasks', id); fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'meta.json'), JSON.stringify({ id, status: 'queued', title: `title of ${id}`, repo: s.repo, from: 'claude', kind: 'code', model: 'gemini-4-hydrogen-xhigh', ...meta }));
    return d;
  };
  s.last = () => JSON.parse(fs.readFileSync(path.join(s.wk, 'bridge', 'dispatch-last'), 'utf8'));
  s.setLast = j => fs.writeFileSync(path.join(s.wk, 'bridge', 'dispatch-last'), JSON.stringify(j));
  // A plugin root with its own config/gemini.json (CLAUDE_PLUGIN_ROOT), for the cap, parallel and model settings.
  s.plugin = patch => { const p = path.join(s.base, 'plugin'); fs.cpSync(path.join(root, 'config'), path.join(p, 'config'), { recursive: true }); fs.cpSync(path.join(root, '.claude-plugin'), path.join(p, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(p, 'config', 'gemini.json'), JSON.stringify({ ...CFG, ...patch })); return { CLAUDE_PLUGIN_ROOT: p }; };
  return s;
}
const ago = min => new Date(Date.now() - min * 60e3).toISOString();
// The same, but never before today's local midnight (the daily cap counts today's takes only).
const todayAgo = min => new Date(Math.max(Date.now() - min * 60e3, new Date().setHours(0, 0, 0, 0))).toISOString();

test('an empty queue starts nothing, spends nothing and records an idle check-in', () => {
  const s = sandbox();
  const r = s.dispatch();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'Nothing waits for Gemini, so no chat starts.');
  assert.deepEqual(s.calls(), []);
  const j = s.last();
  assert.equal(j.command, 'dispatch'); assert.equal(j.outcome, 'idle'); assert.equal(j.item, null); assert.deepEqual(j.items, {});
  s.never();
});

test('one waiting task starts exactly one conversation on its route model, then waits 25 and 55 minutes before starting again', () => {
  const s = sandbox();
  s.task('20261201-090000-fix-login', { title: 'Fix the login button' });
  let r = s.dispatch();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout.trim(), /^Started a Gemini chat for "Fix the login button" \(model gemini-4-hydrogen-high\)\./);
  let calls = s.calls();
  assert.equal(calls.length, 1);
  const a = calls[0].args;
  assert.deepEqual(a.slice(0, 3), ['new-conversation', '--model=gemini-4-hydrogen-high', '--title=WK Task: Fix the login button']);
  assert.equal(a[3], '--');
  const prompt = a[4];
  assert.ok(prompt.startsWith('Watchkeeper\'s queue check started this conversation because a task waits for you: "Fix the login button".'), prompt);
  assert.ok(prompt.includes(`${path.join(root, 'bin', 'wk-task.mjs')} take --run new`), prompt);
  assert.ok(prompt.includes(CFG.desk_rules), 'the Desk rules are in the prompt');
  assert.ok(!/<NODE>|<ABS>|<desk_rules>|<budget>|<ITEM_TITLE>/.test(prompt), prompt);
  assert.ok(prompt.includes('This chat is for this one task'), 'P2-302: one task per chat, no run budget in the prompt'); assert.ok(!prompt.includes('minutes'), prompt);
  assert.ok(prompt.includes('Never run agy or agentapi.'));
  let j = s.last();
  assert.equal(j.outcome, 'started'); assert.equal(j.conversation, 'conv-1234'); assert.equal(j.model, 'gemini-4-hydrogen-high');
  const key = 'task:20261201-090000-fix-login#1';
  assert.deepEqual(Object.keys(j.items), [key]);
  assert.equal(j.items[key].attempts, 1); assert.equal(j.items[key].starts, 1);
  assert.ok(Math.abs(Date.parse(j.next_at) - Date.now() - 25 * 60e3) < 60e3, 'next start in about 25 minutes');

  // Inside the wait: nothing starts.
  r = s.dispatch();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout.trim(), /^A Gemini chat was started for this task at \d\d:\d\d and has not taken it; the next start is after \d\d:\d\d\.$/);
  assert.equal(s.calls().length, 1);
  assert.equal(s.last().outcome, 'wait');

  // 26 minutes later the task still waits: a second start, then a 55-minute wait.
  j = s.last(); j.items[key].last_at = ago(26); s.setLast(j);
  r = s.dispatch();
  assert.match(r.stdout.trim(), /^Started a Gemini chat/);
  assert.equal(s.calls().length, 2);
  j = s.last(); assert.equal(j.items[key].attempts, 2);
  j.items[key].last_at = ago(30); s.setLast(j);
  r = s.dispatch();
  assert.equal(s.last().outcome, 'wait'); assert.equal(s.calls().length, 2);
  j = s.last(); j.items[key].last_at = ago(56); s.setLast(j);
  s.dispatch();
  assert.equal(s.calls().length, 3);
  s.never();
});

test('the record of an item goes once it no longer waits, and a new attempt of a task counts as new', () => {
  const s = sandbox();
  const d = s.task('20261201-090000-one');
  s.dispatch();
  assert.equal(s.calls().length, 1);
  fs.writeFileSync(path.join(d, 'meta.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(d, 'meta.json'), 'utf8')), status: 'queued', attempt: 2 }));
  s.dispatch();
  assert.equal(s.calls().length, 2, 'attempt 2 is a new item');
  assert.deepEqual(Object.keys(s.last().items), ['task:20261201-090000-one#2']);
});

test('busy: a task in flight (or one just finished) starts nothing; a task silent for over 45 minutes no longer counts', () => {
  const s = sandbox();
  const taken = s.task('20261201-080000-working', { status: 'taken', taken_at: ago(5) });
  s.task('20261201-090000-next');
  let r = s.dispatch();
  assert.equal(r.stdout.trim(), 'Gemini is working on a task (20261201-080000-working).');
  assert.equal(s.last().outcome, 'busy'); assert.deepEqual(s.calls(), []);
  // Silent for an hour (no heartbeat, an old take and an old meta.json): it no longer blocks the queue.
  fs.writeFileSync(path.join(taken, 'meta.json'), JSON.stringify({ id: '20261201-080000-working', status: 'taken', taken_at: ago(60), title: 'w', repo: s.repo }));
  const old = new Date(Date.now() - 60 * 60e3); fs.utimesSync(path.join(taken, 'meta.json'), old, old);
  r = s.dispatch();
  assert.match(r.stdout.trim(), /^Started a Gemini chat for "title of 20261201-090000-next"/);
  // A run of several tasks that finished one a minute ago may take the next one itself (max_tasks_per_run over 1).
  const s2 = sandbox();
  s2.task('20261201-070000-done', { status: 'verified', taken_at: ago(20), done_at: ago(1) });
  s2.task('20261201-090000-next');
  r = s2.dispatch(s2.plugin({ max_tasks_per_run: 2 }));
  assert.equal(r.stdout.trim(), 'A Gemini run finished a task in the last 3 minutes and may take the next one itself.');
  assert.deepEqual(s2.calls(), []);
  // P2-302 review: with one task per run (the shipped config) a finished run stops, so the next task starts at once.
  const s3 = sandbox();
  s3.task('20261201-070000-done', { status: 'verified', taken_at: ago(20), done_at: ago(1) });
  s3.task('20261201-090000-next');
  assert.equal(CFG.max_tasks_per_run, 1);
  r = s3.dispatch();
  assert.match(r.stdout.trim(), /^Started a Gemini chat for "title of 20261201-090000-next"/);
  s.never(); s2.never(); s3.never();
});

test('stopped and capped: the Stop switch, max_in_flight and the daily cap start nothing; the Bridge switch does not stop tasks', () => {
  const s = sandbox();
  s.task('20261201-090000-a');
  fs.writeFileSync(path.join(s.wk, 'KILL'), '');
  let r = s.dispatch();
  assert.equal(r.stdout.trim(), 'The Stop switch is on, so nothing starts.'); assert.equal(s.last().outcome, 'stopped');
  fs.rmSync(path.join(s.wk, 'KILL'));
  // The Bridge's off switch routes handoffs only; queued tasks still start (as for the Desk).
  fs.mkdirSync(path.join(s.wk, 'bridge'), { recursive: true }); fs.writeFileSync(path.join(s.wk, 'bridge', 'off'), '');
  r = s.dispatch();
  assert.match(r.stdout.trim(), /^Started a Gemini chat/);
  // The daily cap (a plugin config with max_tasks_per_day 1) and one task taken today.
  const s2 = sandbox();
  s2.task('20261201-070000-early', { status: 'verified', taken_at: todayAgo(120), done_at: ago(100) });
  s2.task('20261201-090000-b');
  r = s2.dispatch(s2.plugin({ max_tasks_per_day: 1 }));
  assert.equal(r.stdout.trim(), "Today's cap of 1 tasks is reached."); assert.equal(s2.last().outcome, 'busy');
  assert.deepEqual(s2.calls(), []);
  s.never(); s2.never();
});

test('an agentapi error never loops: it is recorded, counted as an attempt, and the next start waits', () => {
  const s = sandbox();
  s.task('20261201-090000-a');
  s.mode('fail');
  let r = s.dispatch();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'Could not start a Gemini chat for "title of 20261201-090000-a": agentapi: no Antigravity window is open.');
  let j = s.last();
  assert.equal(j.outcome, 'error'); assert.equal(j.reason, 'agentapi: no Antigravity window is open');
  const rec = j.items['task:20261201-090000-a#1'];
  assert.equal(rec.attempts, 1); assert.equal(rec.errors, 1); assert.equal(rec.starts, 0);
  r = s.dispatch();
  assert.equal(s.last().outcome, 'wait'); assert.equal(s.calls().length, 1, 'no second call inside the wait');
  // review M1: the wait after a failed start says so and carries the failure; it never claims a chat was started
  assert.match(r.stdout.trim(), /^The queue check could not start a Gemini chat for this task at \d\d:\d\d \(agentapi: no Antigravity window is open\); it tries again after \d\d:\d\d\.$/);
  assert.equal(s.last().error, 'agentapi: no Antigravity window is open');
  // a start that works after the wait clears the failure
  s.mode('ok');
  j = s.last(); j.items['task:20261201-090000-a#1'].last_at = ago(26); s.setLast(j);
  r = s.dispatch();
  assert.match(r.stdout.trim(), /^Started a Gemini chat for "title of 20261201-090000-a"/);
  j = s.last();
  assert.equal(j.outcome, 'started'); assert.equal(j.error, null);
  assert.equal(j.items['task:20261201-090000-a#1'].last_error, undefined, 'a start that works clears the failure');
  r = s.dispatch();
  assert.match(r.stdout.trim(), /^A Gemini chat was started for this task at \d\d:\d\d and has not taken it; the next start is after \d\d:\d\d\.$/);
  assert.equal(s.last().error, null);
  // Without any agentapi: an error with the reason, no crash.
  const s2 = sandbox(); s2.task('20261201-090000-a');
  r = s2.dispatch({ WK_AGENTAPI: path.join(s2.base, 'missing') });
  assert.equal(r.status, 0, r.stderr);
  assert.match(s2.last().reason, /agentapi command was not found/);
  s.never(); s2.never();
});

test('describe: a run that failed with no item failed as a whole; a failed start names its item (review M4)', () => {
  const s = sandbox();
  const cases = [
    { outcome: 'error', reason: 'Cannot read ~/.wk/tasks: EACCES.' },
    { outcome: 'error' },
    { outcome: 'error', item: { kind: 'task', id: 'a', title: 'Fix' }, reason: 'agentapi: no Antigravity window is open' },
  ];
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `import(${JSON.stringify(pathToFileURL(BIN('wk-dispatch.mjs')).href)}).then(m => process.stdout.write(JSON.stringify(${JSON.stringify(cases)}.map(m.describe))))`], { env: s.env(), encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), [
    'The queue check failed: Cannot read ~/.wk/tasks: EACCES.',
    'The queue check failed: no reason given.',
    'Could not start a Gemini chat for "Fix": agentapi: no Antigravity window is open.',
  ]);
  assert.deepEqual(s.calls(), []); s.never();
});

test('a model Antigravity does not take falls back once to its tier; light work goes to flash; dispatch.model overrides', () => {
  const s = sandbox();
  s.task('20261201-090000-a');
  s.mode('tier');
  let r = s.dispatch();
  assert.match(r.stdout.trim(), /^Started a Gemini chat for "title of 20261201-090000-a" \(model pro\)\. Antigravity does not take the model gemini-4-hydrogen-high here, so the chat runs on its pro tier\.$/);
  assert.deepEqual(s.calls().map(c => c.args[1]), ['--model=gemini-4-hydrogen-high', '--model=pro']);
  const s2 = sandbox(); s2.task('20261201-090000-read', { kind: 'read', model: 'gemini-3.8-flash-medium' }); s2.mode('tier');
  s2.dispatch();
  assert.deepEqual(s2.calls().map(c => c.args[1]), ['--model=gemini-3.8-flash-medium', '--model=flash']);
  const s3 = sandbox(); s3.task('20261201-090000-a');
  s3.dispatch(s3.plugin({ dispatch: { model: 'inherit' } }));
  assert.deepEqual(s3.calls().map(c => c.args[1]), ['--model=inherit']);
  s.never(); s2.never(); s3.never();
});

test('parallel 2 lets a second conversation start while one task is in flight', () => {
  const s = sandbox();
  s.task('20261201-080000-working', { status: 'taken', taken_at: ago(2) });
  s.task('20261201-090000-next');
  const r = s.dispatch(s.plugin({ dispatch: { parallel: 2 } }));
  assert.match(r.stdout.trim(), /^Started a Gemini chat for "title of 20261201-090000-next"/);
});

test('handoffs to Gemini start a handoff conversation only while the Bridge is on, after the tasks', () => {
  const s = sandbox();
  fs.writeFileSync(path.join(s.wk, 'shared-workspace.json'), JSON.stringify({ workspaces: { [s.repo]: { workspace: s.repo, from_engine: 'claude', to_engine: 'antigravity', title: 'Finish the export page', updated_at: '2026-12-01T08:00:00.000Z' } } }));
  let r = s.dispatch();
  assert.match(r.stdout.trim(), /^Started a Gemini chat for "Finish the export page" \(model gemini-4-hydrogen-high\)\./);
  const a = s.calls()[0].args;
  assert.equal(a[2], '--title=WK Handoff: Finish the export page');
  assert.ok(a[4].includes(`${path.join(root, 'bin', 'wk-takeover.mjs')} brief --handoff --engine antigravity --consume`), a[4]);
  assert.ok(a[4].includes(`with ${s.repo} as its working folder; never add --cwd`), a[4]);
  // Bridge off: the handoff waits; nothing starts.
  const s2 = sandbox();
  fs.writeFileSync(path.join(s2.wk, 'shared-workspace.json'), JSON.stringify({ workspaces: { [s2.repo]: { workspace: s2.repo, to_engine: 'antigravity', title: 'x', updated_at: '2026-12-01T08:00:00.000Z' } } }));
  fs.mkdirSync(path.join(s2.wk, 'bridge'), { recursive: true }); fs.writeFileSync(path.join(s2.wk, 'bridge', 'off'), '');
  r = s2.dispatch();
  assert.equal(s2.last().outcome, 'idle'); assert.deepEqual(s2.calls(), []);
  s.never(); s2.never();
});

test('the guard: under Claude Code the automation run is refused and nothing starts; dry run and status work and write nothing', () => {
  const s = sandbox();
  s.task('20261201-090000-a');
  fs.writeFileSync(path.join(s.bin, 'agentapi'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${path.join(s.marks, 'path-agentapi')}'\nexit 0\n`, { mode: 0o755 });
  let r = s.dispatch({ CLAUDECODE: '1', WK_AGENTAPI: undefined });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /only the owner's Antigravity automation "Watchkeeper queue check" starts Gemini chats/);
  assert.deepEqual(s.mark('path-agentapi'), []);
  assert.ok(!fs.existsSync(path.join(s.wk, 'bridge', 'dispatch-last')));
  r = s.run('wk-dispatch.mjs', ['--dry-run'], { CLAUDECODE: '1', WK_AGENTAPI: undefined });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'Dry run, nothing started: Would start a Gemini chat for "title of 20261201-090000-a" (model gemini-4-hydrogen-high). Antigravity\'s agentapi: found.');
  r = s.run('wk-dispatch.mjs', ['--dry-run', '--json'], { CLAUDECODE: '1' });
  const j = JSON.parse(r.stdout);
  assert.equal(j.outcome, 'start'); assert.equal(j.waiting, 1); assert.equal(j.item.id, '20261201-090000-a');
  r = s.run('wk-dispatch.mjs', ['status'], { CLAUDECODE: '1' });
  assert.match(r.stdout.trim(), /^Queue check: no automation run yet\. The Antigravity IDE runs no automations: there the W panel tells you when a task waits and opens a new chat for it\. In the Antigravity App, run wk-dispatch install/);
  assert.ok(!fs.existsSync(path.join(s.wk, 'bridge', 'dispatch-last')));
  assert.deepEqual(s.calls(), []); assert.deepEqual(s.mark('path-agentapi'), []);
  r = s.run('wk-dispatch.mjs', ['bogus']);
  assert.equal(r.status, 2); assert.match(r.stderr, /^usage: wk-dispatch/);
  s.never();
});

test('a run already deciding holds the lock: a second run exits quietly and starts nothing', () => {
  const s = sandbox();
  s.task('20261201-090000-a');
  fs.mkdirSync(path.join(s.wk, 'bridge'), { recursive: true });
  fs.writeFileSync(path.join(s.wk, 'bridge', 'dispatch.lock'), 'other run\n');
  const r = s.dispatch();
  assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, '');
  assert.deepEqual(s.calls(), []);
});

test('agentapi that gives no answer within the time limit counts as started (the conversation may exist), with a note', () => {
  const s = sandbox();
  s.task('20261201-090000-a'); s.mode('hang');
  const r = s.dispatch({ WK_AGENTAPI_TIMEOUT_MS: '1500' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout.trim(), /^Started a Gemini chat for "title of 20261201-090000-a" \(model gemini-4-hydrogen-high\)\. Antigravity gave no answer within 2 seconds, so the start is not confirmed\.$/);
  assert.equal(s.last().items['task:20261201-090000-a#1'].starts, 1);
});

test('status after a run, and the inbox note that tells an old /schedule timer to cancel itself', () => {
  const s = sandbox();
  let r = s.run('wk-task.mjs', ['inbox', '--brief']);
  assert.equal(r.stdout.trim(), '0 waiting', 'no queue check yet: the inbox reads as before');
  s.dispatch();
  r = s.run('wk-dispatch.mjs', ['status']);
  assert.match(r.stdout.trim(), /^Queue check: last ran \d\d:\d\d\. Nothing waits for Gemini, so no chat starts\.$/);
  r = s.run('wk-task.mjs', ['inbox', '--brief']);
  assert.equal(r.stdout.trim(), '0 waiting. Watchkeeper\'s queue check now starts Gemini by itself when work waits: if a /schedule timer in this conversation woke you, cancel it (manage_task, Action "kill" with its TaskId; Action "list" shows it), then stop.');
  s.task('20261201-090000-a');
  r = s.run('wk-task.mjs', ['inbox', '--brief']);
  const first = r.stdout.split('\n')[0];
  assert.ok(first.startsWith('1 waiting (about 30 min). Watchkeeper\'s queue check now starts Gemini by itself'), first);
  // The check-in the inbox writes still reads the count.
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.wk, 'bridge', 'automation-last'), 'utf8')).outcome, 'seen');
  // A queue check older than a day: the note goes.
  const old = new Date(Date.now() - 25 * 3600e3); fs.utimesSync(path.join(s.wk, 'bridge', 'dispatch-last'), old, old);
  r = s.run('wk-task.mjs', ['inbox', '--brief']);
  assert.equal(r.stdout.split('\n')[0], '1 waiting (about 30 min)');
  s.never();
});

test('Copy Gemini prompt: the sidecar file for this computer, narrow approvals, the old Desk left alone, and the switch-on step', () => {
  const s = sandbox();
  fs.mkdirSync(path.join(s.wk, 'worktrees'), { recursive: true });
  fs.writeFileSync(path.join(s.wk, 'antigravity-grants.json'), JSON.stringify({ added: [], root, node: process.execPath }));
  s.task('20261201-090000-a');
  const skills = path.join(s.home, '.gemini', 'config', 'plugins', 'watchkeeper', 'skills'); fs.mkdirSync(skills, { recursive: true });
  const canon = path.join(s.base, 'canon'), extra = path.join(s.base, 'extra'); fs.mkdirSync(canon); fs.mkdirSync(extra);
  const oldDir = path.join(s.home, '.gemini', 'config', 'sidecars', 'watchkeeper-gemini-desk'); fs.mkdirSync(oldDir, { recursive: true });
  const oldCar = JSON.stringify({ builtin: 'schedule', args: ['CRON_TZ=UTC */30 9-21 * * *', 'agentapi', 'new-conversation', '--', 'x'], display_name: 'Watchkeeper Gemini Desk',
    agent_permissions: { access_grants: [`read_file(${canon})`, 'command(/x/bin/wk-task.mjs discard)', 'write_file(/tmp)', 'read_file(/)'], workspace_uris: [pathToFileURL(extra).href, 'https://example.com'] } });
  fs.writeFileSync(path.join(oldDir, 'sidecar.json'), oldCar);
  fs.writeFileSync(path.join(s.bin, 'graphify'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const r = s.run('wk-dispatch.mjs', ['prompt'], { WK_AGENTAPI: undefined });
  assert.equal(r.status, 0, r.stderr);
  const text = r.stdout;
  const file = path.join(s.home, '.gemini', 'config', 'sidecars', 'watchkeeper-queue-check', 'sidecar.json');
  assert.ok(text.startsWith("Please set up Watchkeeper's queue check"), text.slice(0, 200));
  assert.ok(text.includes(`1. Create this file with exactly this content (make the folder if it is missing): ${file}`));
  const car = JSON.parse(text.split('```json\n')[1].split('\n```')[0]);
  assert.equal(car.builtin, 'schedule'); assert.equal(car.restart_policy, 'always'); assert.equal(car.display_name, 'Watchkeeper queue check');
  assert.match(car.args[0], new RegExp(`^CRON_TZ=[A-Za-z0-9_+/-]+ ${CFG.automation_schedule.default.replace(/[*]/g, '\\*')}$`));
  assert.deepEqual(car.args.slice(1), [process.execPath, path.join(root, 'bin', 'wk-dispatch.mjs'), '--from-automation']);
  const g = car.agent_permissions.access_grants;
  assert.ok(g.includes(`command(${process.execPath} ${path.join(root, 'bin', 'wk-task.mjs')} take)`), 'take is approved');
  assert.ok(g.includes(`command(${process.execPath} ${path.join(root, 'bin', 'wk-takeover.mjs')} brief)`));
  for (const c of ['git status', 'git diff', 'git log', 'npm test', 'graphify query']) assert.ok(g.includes(`command(${c})`), c);
  assert.ok(g.includes(`read_file(${skills})`)); assert.ok(g.includes(`read_file(${canon})`), 'the old read approval carries over');
  assert.ok(!g.some(x => /discard|agentapi|\bagy\b|write_file\(\/tmp\)|^read_file\(\/\)$/.test(x)), g.join('\n'));
  assert.ok(!g.some(x => x.includes('wk-dispatch')), 'Gemini never runs the queue check itself');
  const u = car.agent_permissions.workspace_uris;
  assert.deepEqual(u.slice(0, 2), [pathToFileURL(path.join(s.wk, 'worktrees')).href, pathToFileURL(s.repo).href]);
  assert.ok(u.includes(pathToFileURL(extra).href)); assert.ok(!u.includes('https://example.com'));
  assert.equal(fs.readFileSync(path.join(oldDir, 'sidecar.json'), 'utf8'), oldCar, 'the old Desk file is never changed');
  assert.ok(!fs.existsSync(file), 'Watchkeeper never writes the automation itself');
  assert.ok(text.includes('2. Do not switch the automation on, and do not edit user_config.json: I switch it on myself.'));
  assert.ok(text.includes('"Watchkeeper Gemini Desk"')); assert.ok(text.includes('manage_task with Action "list"'));
  assert.ok(text.includes(`5. Test it once (it only reads and starts nothing): ${process.execPath} ${path.join(root, 'bin', 'wk-dispatch.mjs')} --dry-run`));
  assert.ok(text.includes('[Open Automations Dashboard](sidecar://dashboard)'));
  assert.ok(!/enabled"?\s*:\s*true/.test(text), 'never switched on by the text');
  assert.deepEqual(s.calls(), []); s.never();
});

test('the start line counts Gemini\'s errors from Gemini\'s own check-in, and over the last two hours once the queue check ran after it (review M7)', () => {
  const s = sandbox(), now = Date.now(), MIN = 60e3, iso = ms => new Date(ms).toISOString();
  fs.mkdirSync(path.join(s.wk, 'gemini'), { recursive: true }); fs.mkdirSync(path.join(s.wk, 'bridge'), { recursive: true });
  fs.writeFileSync(path.join(s.wk, 'gemini', 'sessions.jsonl'), [70, 40, 20, 10].map(m => JSON.stringify({ at: iso(now - m * MIN), conversation_id: `c${m}`, reason: 'ERROR' })).join('\n') + '\n');
  const line = () => {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `import(${JSON.stringify(pathToFileURL(BIN('wk-bridge.mjs')).href)}).then(m => process.stdout.write([m.turnTroubleLine(), m.geminiCheckinMs(), m.lastCheckinMs()].join('|')))`], { env: s.env(), encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const [text, gemini, newest] = r.stdout.split('|');
    return { text: text.replace(/\(latest \d\d:\d\d\)/, '(latest hh:mm)'), gemini: Number(gemini), newest: Number(newest) };
  };
  const two = n => `Gemini stopped with an error ${n} time${n === 1 ? '' : 's'} in the last two hours (latest hh:mm); work queued now may wait.`;
  const since = n => `Gemini stopped with an error ${n} time${n === 1 ? '' : 's'} since its last check-in (latest hh:mm); work queued now may wait.`;
  const near = (at, ago) => Math.abs(at - (now - ago * MIN)) < 2000;
  assert.deepEqual(line(), { text: two(4), gemini: 0, newest: 0 });
  const mark = (name, ago) => { const f = path.join(s.wk, 'bridge', name); fs.writeFileSync(f, '{}\n'); fs.utimesSync(f, new Date(now - ago * MIN), new Date(now - ago * MIN)); };
  mark('automation-last', 50);
  let l = line();
  assert.equal(l.text, since(3)); assert.ok(near(l.gemini, 50) && near(l.newest, 50));
  mark('dispatch-last', 30);
  l = line();
  assert.equal(l.text, two(4), 'the queue check ran after Gemini\'s check-in: its runs do not start the count over');
  assert.equal(l.gemini, 0); assert.ok(near(l.newest, 30), 'the stuck alert still reads the newer check-in');
  mark('automation-last', 15);
  l = line();
  assert.equal(l.text, since(1), 'Gemini checked in after the queue check'); assert.ok(near(l.gemini, 15));
  mark('dispatch-last', 5);
  l = line();
  assert.equal(l.text, two(4)); assert.equal(l.gemini, 0); assert.ok(near(l.newest, 5));
  for (const name of NEVER) assert.ok(!fs.existsSync(path.join(s.marks, name)), `${name} never started`);
});

// ---------------------------------------------------------------- P2-302: the W panel's Start button and the script setup
test('P2-302 next: the first waiting task with its one-task prompt, never an XHigh model, and nothing started or written', () => {
  const s = sandbox();
  let r = s.run('wk-dispatch.mjs', ['next', '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { ok: false, outcome: 'idle', reason: 'Nothing waits for Gemini.' });
  s.task('20261201-090000-a', { title: 'Fix the login button' });   // the sandbox task asks for gemini-4-hydrogen-xhigh
  r = s.run('wk-dispatch.mjs', ['next', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const n = JSON.parse(r.stdout);
  assert.equal(n.ok, true); assert.equal(n.outcome, 'start'); assert.equal(n.item.id, '20261201-090000-a'); assert.equal(n.waiting, 1);
  assert.equal(n.model, 'gemini-4-hydrogen-high', 'an -xhigh model becomes -high');
  assert.ok(n.prompt.startsWith('Watchkeeper\'s queue check started this conversation because a task waits for you: "Fix the login button".'), n.prompt);
  assert.match(n.prompt, /This chat is for this one task: after wk-task done, reply with one line and stop\. Do not take another task here/);
  assert.doesNotMatch(n.prompt, /--run <run id> again|budget of about/);
  r = s.run('wk-dispatch.mjs', ['next']);
  assert.equal(r.stdout.trim(), 'Next for Gemini: "Fix the login button" (model gemini-4-hydrogen-high). Start it in a new chat from the W panel.');
  assert.deepEqual(s.calls(), [], 'next never calls agentapi'); s.never();
  assert.ok(!fs.existsSync(path.join(s.wk, 'dispatch', 'last.json')) || !JSON.parse(fs.readFileSync(path.join(s.wk, 'dispatch', 'last.json'), 'utf8')).items?.['task:20261201-090000-a'], 'next records no start');
  // the Stop switch and a task in progress say why nothing may start
  fs.writeFileSync(path.join(s.wk, 'KILL'), '');
  assert.equal(JSON.parse(s.run('wk-dispatch.mjs', ['next', '--json']).stdout).ok, false);
});

test('P2-302 noXhigh and modelFor: the route model never ends in -xhigh', async () => {
  const d = await import(pathToFileURL(BIN('wk-dispatch.mjs')).href);
  assert.equal(d.noXhigh('gemini-4-hydrogen-xhigh'), 'gemini-4-hydrogen-high');
  assert.equal(d.noXhigh('gemini-4-hydrogen-XHIGH'), 'gemini-4-hydrogen-high');
  assert.equal(d.noXhigh('gemini-4-hydrogen-high'), 'gemini-4-hydrogen-high');
  assert.equal(d.noXhigh('gemini-4-hydrogen-max'), 'gemini-4-hydrogen-max');
  const c = { routes: { code: { model: 'gemini-4-hydrogen-xhigh' } } }, dc = { model: 'route' };
  assert.equal(d.modelFor({ kind: 'task', model: 'gemini-4-hydrogen-xhigh' }, c, dc), 'gemini-4-hydrogen-high');
  assert.equal(d.modelFor({ kind: 'handoff' }, c, dc), 'gemini-4-hydrogen-high');
  assert.equal(d.modelFor({ kind: 'task', model: 'gemini-4-hydrogen-xhigh' }, c, { model: 'flash' }), 'flash', 'a set dispatch.model is the owner\'s own choice');
  for (const k of Object.keys(CFG.routes)) assert.doesNotMatch(String(CFG.routes[k].model), /xhigh$/i, `shipped route ${k} is not XHigh`);
});

test('P2-302 install: writes the App automation with a script (no Gemini chat), keeps an earlier file, never touches config.json', () => {
  const s = sandbox();
  fs.writeFileSync(path.join(s.wk, 'antigravity-grants.json'), JSON.stringify({ added: [], root, node: process.execPath }));
  const cfg = path.join(s.home, '.gemini', 'config', 'config.json'); fs.mkdirSync(path.dirname(cfg), { recursive: true });
  fs.writeFileSync(cfg, '{"keep":"me"}');
  const file = path.join(s.home, '.gemini', 'config', 'sidecars', 'watchkeeper-queue-check', 'sidecar.json');
  let r = s.run('wk-dispatch.mjs', ['install', '--dry-run'], { WK_AGENTAPI: undefined });
  assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout.trim(), `Dry run: would write ${file}.`); assert.ok(!fs.existsSync(file));
  r = s.run('wk-dispatch.mjs', ['install'], { WK_AGENTAPI: undefined });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Wrote .*sidecar\.json\. Switch it on in the Antigravity App: Automations, "Watchkeeper queue check"\. The Antigravity IDE runs no automations/);
  const car = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(car.builtin, 'schedule'); assert.ok(car.args.some(a => String(a).includes('wk-dispatch.mjs')), JSON.stringify(car.args));
  assert.equal(fs.readFileSync(cfg, 'utf8'), '{"keep":"me"}', 'config.json untouched: the owner switches it on');
  r = s.run('wk-dispatch.mjs', ['install'], { WK_AGENTAPI: undefined });
  assert.match(r.stdout, /is up to date\./);
  fs.writeFileSync(file, '{"old":true}');
  r = s.run('wk-dispatch.mjs', ['install'], { WK_AGENTAPI: undefined });
  assert.match(r.stdout, /\(the earlier file is kept as sidecar\.json\.bak-\d{8}T\d{6}\)/);
  assert.equal(fs.readdirSync(path.dirname(file)).filter(f => f.startsWith('sidecar.json.bak-')).length, 1);
  assert.deepEqual(s.calls(), []); s.never();
});
