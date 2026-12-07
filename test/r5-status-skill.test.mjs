// P2-305 R5: `wk status` lists the Claude jobs (the Gemini route and the week engine) with their state, project, order and
// result, scrubbed as the phone's copy is; the claude-work skill starts a job with --wait 0, tells the owner where the result
// will show and waits only when the owner asks; its grant stays per command. Every case runs in a temporary HOME and WK_HOME.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wk-r5-status-')));
after(() => fs.rmSync(TOP, { recursive: true, force: true }));
const HOME = path.join(TOP, 'home'), WK = path.join(HOME, '.wk');
process.env.HOME = HOME; process.env.WK_HOME = WK; process.env.WK_NODE = process.execPath;
fs.mkdirSync(WK, { recursive: true });
const S = await import(pathToFileURL(path.join(ROOT, 'bin', 'wk-status.mjs')).href);
const lib = await import(pathToFileURL(path.join(ROOT, 'bin', 'antigravity-lib.mjs')).href);

const PAD = ' '.repeat(16);
const SECRET = 'key sk-ant-' + 'a'.repeat(30);   // built here, so no secret-shaped text sits in this file
function job(wk, id, meta, { brief = '', result = null } = {}) {
  const d = path.join(wk, 'claude-work', id);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'meta.json'), JSON.stringify({ id, model: 'claude-fable-5-1', ...meta }));
  if (brief) fs.writeFileSync(path.join(d, 'brief.md'), brief);
  if (result != null) fs.writeFileSync(path.join(d, 'result.md'), result);
}
const iso = ms => new Date(ms).toISOString();
const proj = name => path.join(TOP, 'projects', name);
function status(args, wk = WK) {
  const env = { PATH: process.env.PATH, HOME, WK_HOME: wk, TMPDIR: os.tmpdir(), WK_POLICY_SHA256: '', CLAUDE_PROJECT_DIR: TOP,
    REPROMPT_DATA_DIR: path.join(HOME, 'rp-data'), REPROMPT_SKILL_VAULT_DIR: path.join(HOME, 'vault') };
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'wk-status.mjs'), ...args], { env, cwd: TOP, encoding: 'utf8', timeout: 90000 });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

const now = Date.now(), MIN = 60000;
job(WK, '20261207-100000-fix-checkout', { status: 'running', runner_pid: process.pid, from: 'gemini', project_real: proj('app'),
  created_at: iso(now - 5 * MIN), started_at: iso(now - 5 * MIN), steps: 2, last_step: 'Reading the tests' }, { brief: 'Fix the checkout test\n' });
job(WK, '20261207-090000-tidy-css', { status: 'done', from: 'engine', order: 'W-12', kind: 'task', project_real: proj('shop'), costUsd: 0.42,
  created_at: iso(now - 60 * MIN), started_at: iso(now - 60 * MIN), finished_at: iso(now - 30 * MIN) },
{ brief: "# Brief\nGoal: Tidy the shop's CSS\n", result: `The CSS is tidy; see ${HOME}/Projects/shop/style.css. Tests: 12 passed.\n` });
job(WK, '20261207-080000-empty', { status: 'failed', error: 'the brief was empty', from: 'gemini', project_real: proj('app'),
  created_at: iso(now - 90 * MIN), finished_at: iso(now - 89 * MIN) }, { brief: 'Make the page faster\n' });
job(WK, '20261207-070000-leak', { status: 'done', from: 'gemini', project_real: proj('app'), created_at: iso(now - 120 * MIN),
  finished_at: iso(now - 100 * MIN) }, { brief: 'Check the settings\n', result: `Done. The settings had ${SECRET} in them.\n` });
fs.mkdirSync(path.join(WK, 'claude-work', 'notes'), { recursive: true });   // not a job folder: not counted

test('wk status --json carries the Claude jobs: state, project, order and result, newest first, scrubbed as on the phone', () => {
  const out = status(['--json']);
  assert.ok(!out.includes('sk-ant-'), 'no secret-shaped text is printed');
  const cj = JSON.parse(out).claude_jobs;
  // the leaked key sits in the result and in the job's line: both read [hidden], as on the phone
  assert.deepEqual({ ...cj, jobs: undefined }, { available: true, total: 4, shown: 4, running: 1, queued: 0, ended: 3, hidden: 2, jobs: undefined });
  assert.deepEqual(cj.jobs.map(j => [j.id, j.state, j.project, j.from, j.order]), [
    ['20261207-100000-fix-checkout', 'running', 'app', 'gemini', undefined],
    ['20261207-090000-tidy-css', 'done', 'shop', 'engine', 'W-12'],
    ['20261207-080000-empty', 'failed', 'app', 'gemini', undefined],
    ['20261207-070000-leak', 'done', 'app', 'gemini', undefined]]);
  const [running, tidy, failed, leak] = cj.jobs;
  assert.equal(running.last_text, 'From Gemini: Working, 2 steps; now: Reading the tests.');
  assert.equal(tidy.title, "Tidy the shop's CSS");
  assert.equal(tidy.kind, 'task'); assert.equal(tidy.cost_usd, 0.42); assert.equal(tidy.route, 'claude-work');
  assert.equal(tidy.result, 'The CSS is tidy; see ~/Projects/shop/style.css. Tests: 12 passed.', 'the home folder reads ~');
  assert.match(tidy.last_text, /^From the week engine, order W-12: Result: The CSS is tidy; see ~\/Projects\/shop\/style\.css/);
  assert.equal(failed.last_text, 'From Gemini: Failed: the brief was empty.');
  assert.equal(leak.result, '[hidden]'); assert.equal(leak.last_text, '[hidden]');
});

test('wk status lists the Claude jobs in its text: a count line, then each job with its state, project, order and result', () => {
  const out = status([]), lines = out.split('\n');
  const i = lines.indexOf('  Claude jobs : 1 running, 0 queued, 3 ended');
  assert.ok(i > 0, out);
  assert.match(lines[i - 1], /^ {2}Task watch {2}: /, 'right after the task watch line');
  assert.deepEqual(lines.slice(i + 1, i + 9), [
    `${PAD}20261207-100000-fix-checkout · running · app · Fix the checkout test`,
    `${PAD}  From Gemini: Working, 2 steps; now: Reading the tests.`,
    `${PAD}20261207-090000-tidy-css · done · shop · order W-12 · Tidy the shop's CSS`,
    `${PAD}  From the week engine, order W-12: Result: The CSS is tidy; see ~/Projects/shop/style.css. Tests: 12 passed.`,
    `${PAD}20261207-080000-empty · failed · app · Make the page faster`,
    `${PAD}  From Gemini: Failed: the brief was empty.`,
    `${PAD}20261207-070000-leak · done · app · Check the settings`,
    `${PAD}  [hidden]`]);
  assert.match(lines[i + 9], /^ {2}Orchestrator: /);
  assert.ok(!out.includes('sk-ant-') && !out.includes(`${HOME}/Projects`));
});

test('wk status with no Claude job yet says where one will show', () => {
  const wk = path.join(TOP, 'empty-home', '.wk');
  fs.mkdirSync(wk, { recursive: true });
  assert.deepEqual({ ...S.readClaudeJobsStatus(wk), jobs: undefined }, { available: true, total: 0, shown: 0, running: 0, queued: 0, ended: 0, hidden: 0, jobs: undefined });
  const out = status([], wk);
  assert.ok(out.includes('\n  Claude jobs : none yet (a job from Gemini or the week engine shows here, in the W panel under Jobs and on the phone)\n'), out);
});

// Review R5, must-fix 2: wk-claude's "testing" (the order's done-test runs, P2-305 R2) showed as failed, with "Failed: no reason
// given."; so did every status the panel's reader did not know.
test('wk status: a job whose done-test runs counts as running, in its own words; a status the reader does not know is not a failure', () => {
  const wk = path.join(TOP, 'testing-home', '.wk');
  job(wk, '20261207-110000-o7', { status: 'testing', runner_pid: process.pid, from: 'engine', order: 'o7', kind: 'task', project_real: proj('shop'),
    created_at: iso(now - 9 * MIN), started_at: iso(now - 9 * MIN), doneTest: { cmd: 'npm test', code: null } }, { brief: 'Goal: tidy the footer\n', result: 'Tidied the footer.\n' });
  job(wk, '20261207-105900-new-word', { status: 'reviewing', runner_pid: process.pid, from: 'gemini', project_real: proj('app'), created_at: iso(now - 10 * MIN) },
    { brief: 'Check the links\n' });
  const cj = S.readClaudeJobsStatus(wk);
  assert.deepEqual([cj.total, cj.running, cj.queued, cj.ended], [2, 2, 0, 0]);
  assert.deepEqual(S.claudeJobsLines(cj), [
    '  Claude jobs : 2 running, 0 queued, 0 ended',
    `${PAD}20261207-110000-o7 · running · shop · order o7 · tidy the footer`,
    `${PAD}  From the week engine, order o7: Claude has answered; the done-test runs now.`,
    `${PAD}20261207-105900-new-word · running · app · Check the links`,
    `${PAD}  From Gemini: Working.`]);
  assert.equal(cj.jobs[0].result, undefined, 'the answer is not the result before the done-test has passed');
});

test('many jobs: the newest 10 are read, 5 are listed, and the line says how many more', () => {
  const wk = path.join(TOP, 'many-home', '.wk');
  for (let i = 0; i < 12; i++) {
    const id = `20261206-${String(100000 + i * 100)}-job-${i}`;
    job(wk, id, { status: 'done', from: 'engine', order: `W-${i}`, created_at: iso(now - (20 - i) * MIN), finished_at: iso(now - (19 - i) * MIN) },
      { brief: `Job number ${i}\n`, result: `Finished ${i}.\n` });
  }
  const cj = S.readClaudeJobsStatus(wk);
  assert.equal(cj.total, 12); assert.equal(cj.shown, 10); assert.equal(cj.ended, 10);
  assert.equal(cj.jobs[0].id, '20261206-101100-job-11', 'newest first');
  const lines = S.claudeJobsLines(cj);
  assert.equal(lines.length, 1 + 5 * 2 + 1);
  assert.equal(lines[0], '  Claude jobs : 0 running, 0 queued, 10 ended (the newest 10 of 12)');
  assert.equal(lines[1], `${PAD}20261206-101100-job-11 · done · no project · order W-11 · Job number 11`);
  assert.equal(lines[2], `${PAD}  From the week engine, order W-11: Result: Finished 11.`);
  assert.equal(lines[11], `${PAD}5 more: wk-claude.mjs list`);
  // a long title or result is cut to one line of 160 characters
  const long = S.claudeJobsLines({ available: true, total: 1, shown: 1, running: 0, queued: 0, ended: 1,
    jobs: [{ id: 'x', state: 'done', project: 'p', title: 'T '.repeat(200), last_text: 'line one\nline two '.repeat(40) }] });
  assert.ok(long[1].length <= PAD.length + 160 && long[1].endsWith('…'));
  assert.ok(long[2].length <= PAD.length + 2 + 160 && !long[2].includes('\n'));
  assert.deepEqual(S.claudeJobsLines({ available: false, error: 'Cannot find module' }), ['  Claude jobs : not read (Cannot find module)']);
});

test('the claude-work skill: the run line carries --wait 0, Gemini says where the result will show and waits only when asked', () => {
  const skill = fs.readFileSync(path.join(ROOT, 'antigravity', 'plugins', 'watchkeeper', 'skills', 'claude-work', 'SKILL.md'), 'utf8');
  const lines = [...skill.matchAll(/`("\{\{NODE\}\}" "\{\{WK_BIN_DIR\}\}\/wk-claude\.mjs" [^`]+)`/g)].map(m => m[1]);
  assert.deepEqual(lines.map(l => l.split(' ')[2]), ['run', 'wait', 'list', 'show', 'stop']);
  assert.match(lines[0], / --wait 0$/);
  const part = (a, b) => skill.slice(skill.indexOf(a), skill.indexOf(b));
  const run = part('## 2. Run it', '## 3.');
  assert.match(run, /returns at once \(exit code 5\)/);
  for (const where of ['in the W panel, under Jobs', 'on the phone page, under Jobs', 'in `wk status`']) assert.ok(run.includes(where), where);
  assert.match(run, /Then stop\. Do not wait for the job and do not check on it by yourself/);
  assert.ok(!run.includes('wk-claude.mjs" wait'), 'step 2 runs no wait');
  const wait = part('## 3.', '## 4.');
  assert.match(wait, /^## 3\. Wait only when the owner asks\n\nOnly when the owner asks you to wait for the job, or to bring its result here, run:/);
  assert.ok(wait.includes('`"{{NODE}}" "{{WK_BIN_DIR}}/wk-claude.mjs" wait <job id>`'));
  assert.match(skill, /\n- 5: the job is working\. After `run --wait 0` this is the normal answer/);
  // the grant is per command, not per argument: the run line with --wait 0 is granted as the plain run command
  const NODE = process.execPath, BINDIR = path.join(ROOT, 'bin');
  const fill = l => l.split('{{NODE}}').join(NODE).split('{{WK_BIN_DIR}}').join(BINDIR).split('{{WK_HOME}}').join(WK)
    .replace('<short-name>', 'dark-mode').replace('<project folder>', '/Users/someone/Projects/My App');
  const grant = lib.commandGrantFor(fill(lines[0]), { root: ROOT, node: NODE });
  assert.equal(grant, `command(${NODE} ${BINDIR}/wk-claude.mjs run)`);
  assert.equal(lib.commandGrantFor(fill(lines[0].replace(/ --wait 0$/, '')), { root: ROOT, node: NODE }), grant);
});
