'use strict';
// P2-305 R5: jobs from the Gemini route and from the week engine (wk-claude, ~/.wk/claude-work/<id>/) in the panel's data.
// Every file lives in a temp folder: HOME and WK_HOME point there. Nothing here starts claude or ends a process.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wk-r5-panel-'));
process.env.HOME = base;
process.env.WK_HOME = path.join(base, 'wk');
const D = require('../src/data');
const R = require('../src/render');

const ROOT = path.resolve(__dirname, '..', '..');
const WK = path.join(base, 'wk');
const CW = path.join(WK, 'claude-work');
const DEMO = path.join(base, 'Projects', 'demo');
const DEAD = 99999999;   // above every pid limit: kill(pid, 0) says "no such process"
const NOW = new Date(2026, 11, 7, 12, 0, 0).getTime();
const iso = ms => new Date(ms).toISOString();
fs.mkdirSync(DEMO, { recursive: true });

function job(id, meta = {}, files = {}) {
  const dir = path.join(CW, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
    id, status: 'running', project: '~/Projects/demo', project_real: fs.realpathSync(DEMO), created_at: iso(NOW - 60000),
    runner_pid: process.pid, ...meta
  }));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
}
const reset = () => { fs.rmSync(CW, { recursive: true, force: true }); fs.rmSync(path.join(WK, 'projects.json'), { force: true }); };
const byId = js => Object.fromEntries(js.map(j => [j.id, j]));
// every file under a folder with its size, time and content: reading must leave all of them as they were
function snapshot(dir) {
  const out = {};
  for (const name of fs.readdirSync(dir, { recursive: true })) {
    const f = path.join(dir, name), st = fs.statSync(f);
    out[name] = st.isFile() ? `${st.size}|${st.mtimeMs}|${fs.readFileSync(f, 'utf8')}` : 'dir';
  }
  return out;
}

test('each wk-claude status takes a panel job state; waiting for the folder shows as queued, never as waiting for a reply', () => {
  reset();
  const ids = {
    queued: '20261207-100000-a', starting: '20261207-100100-b', waiting: '20261207-100200-c', running: '20261207-100300-d',
    done: '20261207-100400-e', failed: '20261207-100500-f', stopped: '20261207-100600-g', odd: '20261207-100700-h'
  };
  job(ids.queued, { status: 'queued' });
  job(ids.starting, { status: 'starting' });
  job(ids.waiting, { status: 'waiting', waiting_for: ids.running });
  job(ids.running, { status: 'running', steps: 3, last_step: 'Reading the tests' });
  job(ids.done, { status: 'done', finished_at: iso(NOW - 1000) }, { 'result.md': 'All green.' });
  job(ids.failed, { status: 'failed', error: 'claude exited with 1' });
  job(ids.stopped, { status: 'stopped', error: 'stopped by the owner' });
  job(ids.odd, { status: 'exploded' });
  fs.mkdirSync(path.join(CW, 'not-a-job'), { recursive: true });
  const js = D.readClaudeJobs(WK, { now: NOW }), by = byId(js);
  assert.deepEqual(js.map(j => j.id), Object.values(ids).reverse(), 'newest first; a folder with another name is skipped');
  // Review R5, must-fix 2: "odd" (a status the panel does not know, its runner alive) was pinned here as 'failed'. That is the
  // defect: wk-claude's new "testing" read as a failure. An unknown status now goes through the runner check: it runs.
  assert.deepEqual(Object.fromEntries(Object.entries(ids).map(([k, id]) => [k, by[id].state])), {
    queued: 'queued', starting: 'queued', waiting: 'queued', running: 'running', done: 'done', failed: 'failed', stopped: 'stopped', odd: 'running'
  });
  assert.equal(by[ids.odd].last_text, 'Claude job: Working.');
  assert.equal(by[ids.waiting].status, 'waiting', 'wk-claude\'s own word rides along');
  assert.ok(js.every(j => j.route === 'claude-work' && j.mode === 'auto'));
  assert.equal(by[ids.queued].last_text, 'Claude job: Starting.');
  assert.equal(by[ids.waiting].last_text, `Claude job: Waiting for job ${ids.running} in the same folder.`);
  assert.equal(by[ids.running].last_text, 'Claude job: Working, 3 steps; now: Reading the tests.');
  assert.equal(by[ids.done].last_text, 'Claude job: Result: All green.');
  assert.equal(by[ids.done].result, 'All green.');
  assert.equal(by[ids.done].ended_at, NOW - 1000);
  assert.equal(by[ids.failed].last_text, 'Claude job: Failed: claude exited with 1.');
  assert.equal(by[ids.stopped].last_text, 'Claude job: Stopped: stopped by the owner.');
  assert.equal(by[ids.running].ended_at, 0, 'a job still going has no end time');
  assert.equal(D.readClaudeJobs(WK, { now: NOW, n: 3 }).length, 3, 'at most n jobs');
});

// Review R5, must-fix 2. wk-claude sets the status "testing" while an order's done-test runs (P2-305 R2): Claude has answered,
// result.md is written, the runner still lives. The panel read the word as "failed" and showed "Failed: no reason given.".
test('a job whose done-test runs ("testing") is still running, in its own words; a status the panel does not know is never a failure', () => {
  reset();
  const ids = {
    testing: '20261207-103000-t', tested: '20261207-103050-s', gone: '20261207-103100-u', odd: '20261207-103200-v', oddGone: '20261207-103300-w',
    oddYoung: '20261207-103400-x', oddOld: '20261207-103500-y', none: '20261207-103600-z'
  };
  // as wk-claude leaves the job while the done-test runs: the answer is written, the test has no exit code yet
  job(ids.testing, { status: 'testing', from: 'engine', order: 'o7', kind: 'task', steps: 9, last_step: 'Writing the answer', doneTest: { cmd: 'npm test', code: null }, test_pid: process.pid },
    { 'brief.md': 'Goal: tidy the footer', 'result.md': 'Tidied the footer.' });
  // the moment between the test's end and the job's end: the exit code is there, the status still says testing
  job(ids.tested, { status: 'testing', from: 'engine', order: 'o8', doneTest: { cmd: 'npm test', code: 0 } }, { 'result.md': 'Done.' });
  job(ids.gone, { status: 'testing', runner_pid: DEAD, doneTest: { cmd: 'npm test', code: null } }, { 'result.md': 'Tidied.' });
  job(ids.odd, { status: 'reviewing', steps: 2 });
  job(ids.oddGone, { status: 'reviewing', runner_pid: DEAD });
  job(ids.oddYoung, { status: 'reviewing', runner_pid: null, created_at: iso(NOW - 30000) });
  job(ids.oddOld, { status: 'reviewing', runner_pid: null, created_at: iso(NOW - 3 * 60000) });
  job(ids.none, { status: null });
  const js = D.readClaudeJobs(WK, { now: NOW }), by = byId(js);
  const t = by[ids.testing];
  assert.deepEqual([t.state, t.status, t.ended_at], ['running', 'testing', 0]);
  assert.equal(t.last_text, 'From the week engine, order o7: Claude has answered; the done-test runs now.');
  assert.deepEqual(t.done_test, { cmd: 'npm test', code: null });
  assert.equal(t.result, undefined, 'the answer is not shown as the result before the done-test has passed');
  assert.equal(by[ids.tested].last_text, 'From the week engine, order o8: Claude has answered; the done-test has run. Done-test passed.');
  assert.equal(by[ids.tested].state, 'running');
  assert.deepEqual([by[ids.gone].state, by[ids.gone].status], ['stopped', 'stopped'], 'testing, and its runner is gone');
  assert.equal(by[ids.gone].last_text, 'Claude job: Stopped: the job runner is gone (the computer restarted, or the process was ended).');
  assert.deepEqual([by[ids.odd].state, by[ids.odd].status, by[ids.odd].last_text], ['running', 'running', 'Claude job: Working, 2 steps.']);
  assert.deepEqual([by[ids.oddGone].state, by[ids.oddGone].status], ['stopped', 'stopped']);
  assert.equal(by[ids.oddYoung].state, 'running', 'no runner yet and young: not gone');
  assert.equal(by[ids.oddOld].state, 'stopped', 'no runner for over 2 minutes');
  assert.equal(by[ids.none].state, 'running', 'no status at all, its runner alive');
  assert.equal(js.length, 8);
  assert.ok(js.every(j => j.state !== 'failed' && !/fail/i.test(j.last_text)), 'none of them is a failure');
  assert.deepEqual(D.CLAUDE_STATES.testing, 'running');
  // the panel's Jobs tab says the same
  const html = R.renderJobs({ now: NOW, host: 'antigravity', jobs: js, projects: [], remote: null });
  assert.match(html, /From the week engine, order o7: Claude has answered; the done-test runs now\./);
  assert.doesNotMatch(html, /Failed/);
});

// Where two packages meet: wk-claude (bin/wk-claude.mjs) names a job's status, this reader gives each word a panel state. A
// word without one shows as running or stopped in general words; this check asks for its own entry, so the job reads as what
// it is. R2's "testing" had none (review R5, must-fix 2).
test('every status word wk-claude writes into a job has a panel state', () => {
  const src = fs.readFileSync(path.join(ROOT, 'bin', 'wk-claude.mjs'), 'utf8');
  const words = [...new Set([...src.matchAll(/\bstatus\s*[:=]\s*'([a-z-]+)'/g)].map(m => m[1]))];
  for (const w of ['queued', 'starting', 'waiting', 'running', 'failed', 'stopped']) assert.ok(words.includes(w), `wk-claude's status words were found (${w}): ${words.join(', ')}`);
  const unknown = words.filter(w => !Object.hasOwn(D.CLAUDE_STATES, w));
  assert.deepEqual(unknown, [], `add to CLAUDE_STATES in panel/src/data.js, with the words the job shows: ${unknown.join(', ')}`);
});

test('a job whose runner is gone shows as stopped, as wk-claude list shows it, and reading writes nothing', () => {
  reset();
  job('20261207-110000-gone', { status: 'running', runner_pid: DEAD });
  job('20261207-110100-old', { status: 'queued', runner_pid: null, created_at: iso(NOW - 3 * 60000) });
  job('20261207-110200-young', { status: 'queued', runner_pid: null, created_at: iso(NOW - 30000) });
  job('20261207-110300-done', { status: 'done', runner_pid: DEAD }, { 'result.md': 'Finished before the restart.' });
  const before = snapshot(CW);
  const by = byId(D.readClaudeJobs(WK, { now: NOW }));
  assert.deepEqual(snapshot(CW), before, 'no file is written, moved or touched');
  for (const id of ['20261207-110000-gone', '20261207-110100-old']) {
    assert.equal(by[id].state, 'stopped', id);
    assert.equal(by[id].status, 'stopped', id);
    assert.match(by[id].last_text, /^Claude job: Stopped: the job runner is gone \(the computer restarted, or the process was ended\)\.$/);
  }
  assert.equal(by['20261207-110200-young'].state, 'queued', 'a job without a runner is young for 2 minutes');
  assert.equal(by['20261207-110300-done'].state, 'done', 'an ended job keeps its end, whatever its runner');
});

test('the project shows by its key in projects.json (its path or the real path), else by the folder name', () => {
  reset();
  fs.writeFileSync(path.join(WK, 'projects.json'), JSON.stringify({ projects: [{ key: 'demo-key', name: 'Demo', path: DEMO, kind: 'folder' }] }));
  job('20261207-120000-listed', { project_real: fs.realpathSync(DEMO) });
  job('20261207-120100-other', { project: '~/Elsewhere/other-app', project_real: path.join(base, 'Elsewhere', 'other-app') });
  job('20261207-120200-bare', { project: '~/Code/bare-one', project_real: undefined });
  const by = byId(D.readClaudeJobs(WK, { now: NOW }));
  assert.equal(by['20261207-120000-listed'].project, 'demo-key');
  assert.equal(by['20261207-120100-other'].project, 'other-app');
  assert.equal(by['20261207-120200-bare'].project, 'bare-one');
  assert.ok(Object.values(by).every(j => !j.project.includes(base) && !j.project.includes('/')), 'no paths in the data');
});

test('order, kind, done-test, cost, model, turns, result and a title from the brief ride along', () => {
  reset();
  job('20261207-130000-engine-task', {
    status: 'done', from: 'engine', order: 'W-12', kind: 'task', doneTest: { cmd: 'node --test test/x.test.mjs', code: 0 },
    costUsd: 0.42, cost_usd: 9, calls: [{ turns: 3 }, { turns: 4 }], model: 'claude-fable-5-1', started_at: iso(NOW - 600000), finished_at: iso(NOW - 5000)
  }, { 'brief.md': '# Brief\n\n**Goal**: fix the login button colour\n\nMore text.', 'result.md': 'Fixed the colour.\nTests pass.' });
  job('20261207-130100-gemini', { status: 'failed', from: 'gemini', error: 'the done-test failed', doneTest: { cmd: 'npm test', code: 1 }, cost_usd: 0.1 },
    { 'brief.md': 'Translate the help page into Spanish.' });
  job('20261207-130200-upkeep', { status: 'running', from: 'engine', kind: 'upkeep', order: 7, steps: 4, last_step: 'Reading the README', preview: 'Brief the team: tidy the logs' });
  job('20261207-130300-plain', { status: 'running', from: 'someone', order: '../x', kind: 'other', model: 'opus' });
  // P2-356: the claude-work skill starts a brief with "**Objective**:"; the label is not part of the title
  job('20261207-130400-objective', { status: 'running', from: 'gemini' }, { 'brief.md': '- **Objective**: add a print button to the invoice page\n- **Target Files/Symbols**: `src/invoice.js`' });
  job('20261207-130500-heading', { status: 'running', from: 'gemini' }, { 'brief.md': '## Objective\nObjective tests for the sign-up form\n' });
  const by = byId(D.readClaudeJobs(WK, { now: NOW }));
  assert.equal(by['20261207-130400-objective'].title, 'add a print button to the invoice page');
  assert.equal(by['20261207-130500-heading'].title, 'Objective tests for the sign-up form', 'only a label is dropped, not a first word');
  const e = by['20261207-130000-engine-task'];
  assert.equal(e.from, 'engine');
  assert.equal(e.order, 'W-12');
  assert.equal(e.kind, 'task');
  assert.deepEqual(e.done_test, { cmd: 'node --test test/x.test.mjs', code: 0 });
  assert.equal(e.cost_usd, 0.42, 'the engine\'s costUsd wins over cost_usd');
  assert.equal(e.turns, 7);
  assert.equal(e.model, 'Fable 5.1');
  assert.equal(e.title, 'fix the login button colour');
  assert.equal(e.started_at, NOW - 600000);
  assert.equal(e.result, 'Fixed the colour.\nTests pass.');
  assert.equal(e.last_text, 'From the week engine, order W-12: Result: Fixed the colour. Tests pass. Done-test passed.');
  const g = by['20261207-130100-gemini'];
  assert.equal(g.from, 'gemini');
  assert.equal(g.title, 'Translate the help page into Spanish.');
  assert.equal(g.cost_usd, 0.1);
  assert.equal(g.result, undefined, 'only a done job carries its result');
  assert.equal(g.last_text, 'From Gemini: Failed: the done-test failed. Done-test failed (exit 1).');
  const u = by['20261207-130200-upkeep'];
  assert.equal(u.order, '7');
  assert.equal(u.kind, 'upkeep');
  assert.equal(u.title, 'Brief the team: tidy the logs', 'a brief that starts with the word "Brief" keeps it');
  assert.equal(u.cost_usd, null, 'no cost yet');
  assert.equal(u.last_text, 'From the week engine, order 7, upkeep: Working, 4 steps; now: Reading the README.');
  const p = by['20261207-130300-plain'];
  assert.equal(p.from, '');
  assert.equal(p.order, undefined, 'an order that is not an id is left out');
  assert.equal(p.kind, undefined);
  assert.equal(p.model, 'Opus');
  assert.equal(p.title, 'Untitled job');
});

test('wk-job and Claude jobs merge newest first by the time in their ids; without Claude jobs the list is the same array', () => {
  const a = [{ id: 'J-20261207-0900-aaaa' }, { id: 'J-20261206-2300-bbbb' }];
  assert.equal(D.mergeJobs(a, []), a);
  assert.equal(D.mergeJobs(a, undefined), a);
  const merged = D.mergeJobs(a, [{ id: '20261207-085959-c' }, { id: '20261207-090001-d' }]);
  assert.deepEqual(merged.map(j => j.id), ['20261207-090001-d', 'J-20261207-0900-aaaa', '20261207-085959-c', 'J-20261206-2300-bbbb']);
  const many = Array.from({ length: 20 }, (_, i) => ({ id: `20261207-${String(100000 + i).slice(-6)}-x` }));
  assert.equal(D.mergeJobs(a, many).length, 16, 'the list stays short');
});

test('collect carries the Claude jobs to the panel and counts a running one under its project', async () => {
  reset();
  fs.writeFileSync(path.join(WK, 'projects.json'), JSON.stringify({ projects: [{ key: 'demo-key', name: 'Demo', path: DEMO, kind: 'folder' }] }));
  job('20261207-140000-live', { status: 'running', from: 'gemini' }, { 'brief.md': 'Check the links' });
  job('20261207-140100-held', { status: 'waiting', waiting_for: '20261207-140000-live', from: 'engine', order: 'W-3' }, { 'brief.md': 'Then fix them' });
  const m = await D.collect({ pluginPath: ROOT, dataDir: WK }, NOW, { home: base });
  const ids = m.jobs.map(j => j.id);
  assert.ok(ids.includes('20261207-140000-live') && ids.includes('20261207-140100-held'), ids.join(','));
  const demo = m.projects.find(x => x.key === 'demo-key');
  assert.ok(demo, 'the listed project shows');
  assert.equal(demo.jobs, 1, 'the running job counts; the queued one does not');
});

test('the panel shows a Claude job with its title and what it says, and no reply box', async () => {
  reset();
  job('20261207-150000-held', { status: 'waiting', waiting_for: '20261207-145900-first', from: 'engine', order: 'W-9' }, { 'brief.md': 'Goal: update the docs' });
  job('20261207-150100-done', { status: 'done', from: 'gemini', costUsd: 0.25 }, { 'brief.md': 'Write the summary', 'result.md': 'The summary is in NOTES.md.' });
  const jobs = D.readClaudeJobs(WK, { now: NOW });
  const html = R.renderJobs({ now: NOW, host: 'antigravity', jobs, projects: [], remote: null });
  assert.match(html, /update the docs/);
  assert.match(html, /From the week engine, order W-9: Waiting for job 20261207-145900-first in the same folder\./);
  assert.match(html, /From Gemini: Result: The summary is in NOTES\.md\./);
  assert.doesNotMatch(html, /data-reply=/, 'a job waiting for its folder asks the owner nothing');
  assert.match(html, /Waiting to start/);
});

test('Stop on a Claude job says how to stop it; other job ids stay refused as before', () => {
  const id = '20261207-150000-held';
  const r = D.validateMessage({ cmd: 'jobStop', job: id });
  assert.equal(r.ok, false);
  assert.equal(r.error, D.claudeStopHint(id));
  assert.match(r.error, /wk-claude\.mjs stop 20261207-150000-held/);
  assert.deepEqual(D.validateMessage({ cmd: 'jobStop', job: '../../etc' }), { ok: false, error: 'unknown job' });
  assert.deepEqual(D.validateMessage({ cmd: 'jobStop', job: 'J-20261207-0900-aaaa' }), { ok: true, msg: { cmd: 'jobStop', job: 'J-20261207-0900-aaaa' } });
});

test.after(() => fs.rmSync(base, { recursive: true, force: true }));
