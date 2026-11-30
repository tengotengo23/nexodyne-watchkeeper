// P2-295 fix round A2 (builder FA2, the queue program bin/wk-task.mjs): nine smaller fixes, one block each (F1 ... F9),
// and the director's corrections to them (the check before a merge borrows dependency folders only; a missing project file
// goes back to Gemini; the time budget for checks in one call; a pin-less task already in the branch).
// Every test builds its own world: a temp HOME and WK_HOME and a temp git repository. Nothing touches the real ~/.wk;
// no model, no network. Every task is added through `add` (a task without a seal is never merged by itself).
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { envMissing, envWaitMsg } from '../bin/wk-task.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.join(here, '..');
const BIN = n => path.join(root, 'bin', n);
const realKill = path.join(os.homedir(), '.wk', 'KILL');
const realKillBefore = fs.existsSync(realKill);
const TASK_ID = /^\d{8}-\d{6}-[a-z0-9-]{1,40}$/;

function pluginRoot(base, over) {
  const pr = path.join(base, 'plugin'); fs.mkdirSync(path.join(pr, 'config'), { recursive: true });
  for (const e of fs.readdirSync(root)) if (e !== 'config') fs.symlinkSync(path.join(root, e), path.join(pr, e));
  for (const e of fs.readdirSync(path.join(root, 'config'))) if (e !== 'gemini.json') fs.symlinkSync(path.join(root, 'config', e), path.join(pr, 'config', e));
  const c = JSON.parse(fs.readFileSync(path.join(root, 'config', 'gemini.json'), 'utf8'));
  fs.writeFileSync(path.join(pr, 'config', 'gemini.json'), JSON.stringify({ ...c, ...over }));
  return pr;
}
function world(config) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wk-fa2-295-')));
  const home = path.join(base, 'home'), wk = path.join(home, '.wk'), repo = path.join(base, 'repo'), proj = path.join(base, 'proj');
  for (const d of [home, repo, proj]) fs.mkdirSync(d, { recursive: true });
  const gitcfg = path.join(base, 'gitconfig');
  fs.writeFileSync(gitcfg, '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n');
  const env = { ...process.env, HOME: home, WK_HOME: wk, CLAUDE_PROJECT_DIR: proj, GIT_CONFIG_GLOBAL: gitcfg, GIT_CONFIG_NOSYSTEM: '1' };
  for (const k of ['WK_ORCHESTRATION', 'CLAUDE_PLUGIN_ROOT', 'WK_LANE', 'WK_QUARANTINE', 'WK_POLICY_SHA256']) delete env[k];
  if (config) env.CLAUDE_PLUGIN_ROOT = pluginRoot(base, config);
  const g = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', env }).trim();
  const mkRepo = dir => {
    fs.mkdirSync(dir, { recursive: true });
    g(dir, 'init', '-q');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
    fs.mkdirSync(path.join(dir, 'src')); fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'export const x = 1;\n');
    g(dir, 'add', '-A'); g(dir, 'commit', '-q', '-m', 'init');
    return dir;
  };
  mkRepo(repo);
  const task = args => spawnSync(process.execPath, [BIN('wk-task.mjs'), ...args], { cwd: proj, env, encoding: 'utf8', input: '' });
  const add = (title, more = [], r = repo) => { const x = task(['add', '--repo', r, '--title', title, '--text', `Do: ${title}`, '--from', 'owner', ...more]); assert.equal(x.status, 0, x.stderr); const id = x.stdout.trim(); assert.match(id, TASK_ID); return id; };
  const meta = id => JSON.parse(fs.readFileSync(path.join(wk, 'tasks', id, 'meta.json'), 'utf8'));
  const setMeta = (id, f) => { const p = path.join(wk, 'tasks', id, 'meta.json'); const m = meta(id); f(m); fs.writeFileSync(p, JSON.stringify(m, null, 2)); };
  const take = (more = []) => { const r = task(['take', '--json', ...more]); assert.equal(r.status, 0, r.stdout + r.stderr); return JSON.parse(r.stdout); };
  const commitInRepo = (file, text, msg = `change ${file}`) => { fs.writeFileSync(path.join(repo, file), text); g(repo, 'add', '--', file); g(repo, 'commit', '-q', '-m', msg); };
  const automerge = () => { const r = task(['automerge', '--all', '--json']); return JSON.parse(r.stdout); };
  return { base, home, wk, repo, proj, env, g, mkRepo, task, add, meta, setMeta, take, commitInRepo, automerge, wt: id => path.join(wk, 'worktrees', id) };
}
const out = r => `${r.stdout}${r.stderr}`;
const POL = (over = {}) => ({ merge_policy: { default: 'auto', no_test: 'review', test_change: 'review', kinds: { legal: 'ask' }, review_fallback_hours: 24, ...over } });
// A verified task under policy auto that has not merged yet: done runs while the repository is dirty, then the dirt goes away
function verifiedWaiting(w, title, more = ['--test', 'true'], edit = m => fs.writeFileSync(path.join(m.worktree, 'a.txt'), `${title}\n`)) {
  const id = w.add(title, more);
  const m = w.take();
  assert.equal(m.id, id);
  edit(m);
  fs.writeFileSync(path.join(w.repo, 'src', 'app.js'), 'export const x = 2;\n'); w.g(w.repo, 'add', '--', 'src/app.js');
  const r = w.task(['done', id]);
  assert.equal(r.status, 0, out(r));
  assert.equal(w.meta(id).status, 'verified', out(r));
  w.g(w.repo, 'reset', '-q', '--', 'src/app.js'); w.g(w.repo, 'checkout', '-q', '--', 'src/app.js');
  return id;
}

test.after(() => assert.equal(fs.existsSync(realKill), realKillBefore, 'the real kill switch was not touched'));

// ---------------------------------------------------------------- F1: merge_wait carries the plain line and the files
test('F1 staged: merge_wait has reason, at, msg and the staged files', () => {
  const w = world(POL());
  const id = w.add('Edit a', ['--test', 'true']);
  const m = w.take();
  fs.writeFileSync(path.join(m.worktree, 'a.txt'), 'two\n');
  fs.writeFileSync(path.join(w.repo, 'src', 'app.js'), 'export const x = 2;\n'); w.g(w.repo, 'add', '--', 'src/app.js');
  const r = w.task(['done', id]);
  assert.equal(r.status, 0, out(r));
  const mw = w.meta(id).merge_wait;
  assert.equal(mw.reason, 'staged');
  assert.ok(Date.parse(mw.at));
  assert.match(mw.msg, /staged changes/);
  assert.ok(mw.msg.length <= 300 && !mw.msg.includes('\n'));
  assert.deepEqual(mw.files, ['src/app.js']);
});

test('F1 dirty: merge_wait lists the touched files with uncommitted changes; other waits carry files []', () => {
  const w = world(POL());
  const id = w.add('Edit a', ['--test', 'true']);
  const m = w.take();
  fs.writeFileSync(path.join(m.worktree, 'a.txt'), 'two\n');
  fs.writeFileSync(path.join(w.repo, 'a.txt'), 'mine\n');
  w.task(['done', id]);
  const mw = w.meta(id).merge_wait;
  assert.equal(mw.reason, 'dirty');
  assert.match(mw.msg, /a\.txt/);
  assert.deepEqual(mw.files, ['a.txt']);
  // another wait: the repository is on another branch
  fs.writeFileSync(path.join(w.repo, 'a.txt'), 'one\n');
  w.g(w.repo, 'checkout', '-q', '-b', 'side');
  w.automerge();
  const mw2 = w.meta(id).merge_wait;
  assert.equal(mw2.reason, 'other branch');
  assert.deepEqual(mw2.files, []);
  assert.match(mw2.msg, /side/);
});

// ---------------------------------------------------------------- F2: one verify test per automerge call, no starving
const newFile = name => m => fs.writeFileSync(path.join(m.worktree, `${name}.txt`), `${name}\n`);
test('F2 one verify per call (verify_budget_s 0): a task with no verify merges, one that needs it merges, the next is skipped without a wait', () => {
  const w = world({ ...POL(), verify_budget_s: 0 });
  const a = verifiedWaiting(w, 'fa', ['--test', 'true'], newFile('fa'));
  const b = verifiedWaiting(w, 'fb', ['--test', 'true'], newFile('fb'));
  w.commitInRepo('other.txt', 'other\n');            // the branch moved: a and b now need the verify test
  const c = verifiedWaiting(w, 'fc', ['--test', 'true'], newFile('fc'));   // c starts from the new head: no verify needed
  w.setMeta(a, m => { m.verify_checked_at = new Date(Date.now() - 60e3).toISOString(); });   // a was checked before; b never
  const res = w.automerge();
  const by = Object.fromEntries(res.map(r => [r.id, r]));
  assert.equal(by[c].action, 'merged', JSON.stringify(res));
  assert.equal(by[b].action, 'merged', JSON.stringify(res));
  assert.equal(by[a].action, 'skip', JSON.stringify(res));
  assert.equal(by[a].why, 'another change was checked in this pass; next pass');
  assert.equal(w.meta(a).merge_wait, undefined, 'a skipped task gets no merge_wait');
  assert.equal(w.meta(a).status, 'verified');
  assert.ok(Date.parse(w.meta(b).verify_checked_at), 'the checked task records when');
  assert.equal(w.meta(b).merge_wait, undefined, 'merged: the checking wait is gone');
  // the next pass checks a
  const res2 = w.automerge();
  assert.equal(res2.find(r => r.id === a).action, 'merged', JSON.stringify(res2));
});

test('F2 with the default budget a second quick check runs in the same call: both tasks merge in one pass', () => {
  const w = world(POL());
  const a = verifiedWaiting(w, 'ga', ['--test', 'true'], newFile('ga'));
  const b = verifiedWaiting(w, 'gb', ['--test', 'true'], newFile('gb'));
  w.commitInRepo('other.txt', 'other\n');            // the branch moved: both need the verify test
  const res = w.automerge();
  const by = Object.fromEntries(res.map(r => [r.id, r]));
  assert.equal(by[a].action, 'merged', JSON.stringify(res));
  assert.equal(by[b].action, 'merged', JSON.stringify(res));
  assert.ok(Date.parse(w.meta(a).verify_checked_at) && Date.parse(w.meta(b).verify_checked_at), 'both were checked');
});

test('F2 the checking wait is written just before the verify test and replaced by its result', () => {
  const w = world(POL());
  const seen = path.join(w.base, 'seen.json');
  // the task's own test records what meta.json says while it runs (inside the verify copy)
  const script = path.join(w.base, 'probe.cjs');
  fs.writeFileSync(script, `const fs=require('fs');const p=process.env.WK_HOME+'/tasks/'+process.env.WK_TASK_ID+'/meta.json';fs.writeFileSync(${JSON.stringify(seen)},JSON.stringify(JSON.parse(fs.readFileSync(p,'utf8')).merge_wait||null));`);
  const probe = `node ${script}`;
  const a = verifiedWaiting(w, 'fp', ['--test', probe], newFile('fp'));
  fs.rmSync(seen, { force: true });
  w.commitInRepo('other.txt', 'other\n');
  const res = w.automerge();
  assert.equal(res[0].action, 'merged', JSON.stringify(res));
  const mw = JSON.parse(fs.readFileSync(seen, 'utf8'));
  assert.equal(mw.reason, 'checking');
  assert.equal(mw.msg, 'Watchkeeper is checking this change against your branch.');
  assert.equal(w.meta(a).merge_wait, undefined);
});

// ---------------------------------------------------------------- F3: the verify copy gets the worker's environment
// A test script that behaves differently inside the throwaway verify copy (its folder ends in .verify)
const inVerify = (w, name, body) => { const p = path.join(w.base, name); fs.writeFileSync(p, `case "$PWD" in *.verify) ${body} ;; esac\nexit 0\n`); return `sh ${p}`; };
const UNIX_LINKS = process.platform === 'win32' && 'the check before a merge borrows nothing on Windows';
test('F3 the verify copy borrows the worker\'s dependency folders only: never build output, never a link that points outside; git there ignores the links', { skip: UNIX_LINKS }, () => {
  const w = world(POL());
  w.commitInRepo('.gitignore', 'node_modules/\n.venv\ndist/\n');
  const ran = path.join(w.base, 'ran');
  const check = inVerify(w, 'check.sh', `touch ${ran}; ` + 'test -e node_modules/x || exit 3; test -e .venv && exit 4; test -e dist && exit 6; git status --porcelain | grep -q node_modules && exit 5; exit 0');
  const excl = path.join(w.repo, '.git', 'info', 'exclude');
  const exclBefore = fs.existsSync(excl) ? fs.readFileSync(excl, 'utf8') : null;
  let wt;
  const id = verifiedWaiting(w, 'fe', ['--test', check], m => {
    wt = m.worktree;
    newFile('fe')(m);
    fs.mkdirSync(path.join(m.worktree, 'node_modules')); fs.writeFileSync(path.join(m.worktree, 'node_modules', 'x'), 'x\n');
    fs.mkdirSync(path.join(m.worktree, 'dist')); fs.writeFileSync(path.join(m.worktree, 'dist', 'old.js'), 'built from the old source\n');
    fs.symlinkSync(w.base, path.join(m.worktree, '.venv'));   // a dependency name, but it points outside the working folder
  });
  w.commitInRepo('other.txt', 'other\n');   // the branch moved: the verify copy runs the test
  const res = w.automerge();
  assert.equal(res[0].action, 'merged', JSON.stringify(res) + JSON.stringify(w.meta(id).merge_wait || w.meta(id).requeue_note));
  assert.equal(w.meta(id).status, 'merged');
  assert.ok(fs.existsSync(ran), 'the test ran in the verify copy');
  assert.ok(!fs.existsSync(path.join(w.wk, 'worktrees', `${id}.verify`)), 'the copy is gone');
  assert.ok(!fs.existsSync(path.join(w.wk, 'tasks', id, 'verify-exclude')), 'the excludes file is gone');
  assert.equal(fs.existsSync(excl) ? fs.readFileSync(excl, 'utf8') : null, exclBefore, "your repository's info/exclude is untouched");
  assert.ok(!fs.existsSync(path.join(w.repo, 'node_modules')), 'nothing reached the repository');
  assert.ok(!w.g(w.repo, 'ls-files').split('\n').includes('node_modules'));
  if (wt && fs.existsSync(wt)) assert.ok(fs.existsSync(path.join(wt, 'node_modules', 'x')), "the worker's folder survives the copy's removal");
});

test('F3 a missing command in the verify copy is a merge wait "environment": no requeue, still verified, the step named', () => {
  const w = world(POL());
  const id = verifiedWaiting(w, 'fm', ['--test', inVerify(w, 'miss.sh', 'nosuchcmd_fa2_xyz; exit $?')], newFile('fm'));
  w.commitInRepo('other.txt', 'other\n');
  const before = w.meta(id);
  const res = w.automerge();
  const m = w.meta(id);
  assert.equal(m.status, 'verified', JSON.stringify(res));
  assert.equal(m.merge_wait.reason, 'environment', JSON.stringify(m.merge_wait));
  assert.match(m.merge_wait.msg, /^The test could not run on your branch \(.*nosuchcmd_fa2_xyz.*\)\. Install what is missing, /);
  assert.ok(m.merge_wait.msg.endsWith(`or run the task's test yourself in ${w.repo} and merge by hand: wk-task merge ${id}.`) || m.merge_wait.msg.endsWith(`or run the task's test yourself and merge by hand: wk-task merge ${id}.`), m.merge_wait.msg);
  assert.ok(m.merge_wait.msg.length <= 300);
  assert.equal(m.requeue_count || 0, before.requeue_count || 0);
  assert.equal(m.attempt, before.attempt);
  assert.deepEqual(m.merge_wait.files, []);
  // the owner's own merge still works
  const r = w.task(['merge', id]);
  assert.equal(r.status, 0, out(r));
  assert.equal(w.meta(id).status, 'merged');
});

test('F3 "No module named" in the output is an environment wait with that line, cut to fit 300 characters', () => {
  const w = world(POL());
  const long = 'x'.repeat(400);
  const id = verifiedWaiting(w, 'fy', ['--test', inVerify(w, 'py.sh', `echo "ModuleNotFoundError: No module named '${long}'" >&2; exit 1`)], newFile('fy'));
  w.commitInRepo('other.txt', 'other\n');
  w.automerge();
  const mw = w.meta(id).merge_wait;
  assert.equal(mw.reason, 'environment', JSON.stringify(mw));
  assert.match(mw.msg, /^The test could not run on your branch \(\.\.\.x+'\)\. Install what is missing/, 'the end of the line, with the name, is kept');
  assert.ok(mw.msg.length <= 300, String(mw.msg.length));
  assert.match(mw.msg, new RegExp(`merge by hand: wk-task merge ${id}\\.$`));
  assert.equal(w.meta(id).status, 'verified');
});

test('F3 with no such folder in Gemini\'s working folder the copy borrows your repository\'s own dependency folder, which survives the copy\'s removal', { skip: UNIX_LINKS }, () => {
  const w = world(POL());
  w.commitInRepo('.gitignore', 'node_modules/\n');
  fs.mkdirSync(path.join(w.repo, 'node_modules')); fs.writeFileSync(path.join(w.repo, 'node_modules', 'y'), 'y\n');
  const id = verifiedWaiting(w, 'fr', ['--test', inVerify(w, 'repo.sh', 'test -e node_modules/y || exit 3; exit 0')], newFile('fr'));
  w.commitInRepo('other.txt', 'other\n');
  const res = w.automerge();
  assert.equal(res[0].action, 'merged', JSON.stringify(res) + JSON.stringify(w.meta(id).merge_wait || w.meta(id).requeue_note));
  assert.ok(!fs.existsSync(path.join(w.wk, 'worktrees', `${id}.verify`)), 'the copy is gone');
  assert.equal(fs.readFileSync(path.join(w.repo, 'node_modules', 'y'), 'utf8'), 'y\n', "your repository's folder survives the copy's removal");
  assert.equal(w.g(w.repo, 'status', '--porcelain'), '', 'your repository is clean');
});

test('F3 verify_links in the config names what may be borrowed: plain top-level names only, the rest is dropped', { skip: UNIX_LINKS }, () => {
  const w = world({ ...POL(), verify_links: ['deps', '../up', 'a/b', '.git', 7] });
  w.commitInRepo('.gitignore', 'node_modules/\ndeps/\n');
  const id = verifiedWaiting(w, 'fl', ['--test', inVerify(w, 'deps.sh', 'test -e deps/z || exit 3; test -e node_modules && exit 4; exit 0')], m => {
    newFile('fl')(m);
    for (const d of ['deps', 'node_modules']) { fs.mkdirSync(path.join(m.worktree, d)); fs.writeFileSync(path.join(m.worktree, d, 'z'), 'z\n'); }
  });
  w.commitInRepo('other.txt', 'other\n');
  const res = w.automerge();
  assert.equal(res[0].action, 'merged', JSON.stringify(res) + JSON.stringify(w.meta(id).merge_wait || w.meta(id).requeue_note));
});

test('F3 a missing file of the project in the verify copy is a real failure: the task goes back to Gemini, no environment wait', () => {
  const w = world(POL());
  const id = verifiedWaiting(w, 'fg', ['--test', inVerify(w, 'gone.sh', `echo "Error: Cannot find module './gone.js'" >&2; exit 1`)], newFile('fg'));
  w.commitInRepo('other.txt', 'other\n');
  const res = w.automerge();
  const m = w.meta(id);
  assert.equal(res[0].action, 'requeued', JSON.stringify(res));
  assert.equal(m.status, 'queued');
  assert.notEqual(m.merge_wait?.reason, 'environment');
});

test('F3 envMissing: a missing tool or installed module waits for you; a missing file of the project goes back to Gemini', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wk-fa2-env-')));
  fs.mkdirSync(path.join(dir, 'src', 'pkgmod'), { recursive: true }); fs.writeFileSync(path.join(dir, 'helper.py'), ''); fs.mkdirSync(path.join(dir, 'lib'));
  const E = (stderr, status = 1) => envMissing({ stdout: '', stderr, status }, dir);
  // waits for the owner
  assert.match(E("Error: Cannot find module 'left-pad'\nRequire stack:"), /left-pad/);
  assert.match(E("Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'undici' imported from /x/y.mjs"), /undici/);
  assert.match(E("ModuleNotFoundError: No module named 'requests'"), /requests/);
  assert.match(E('sh: jest: command not found', 127), /jest/);
  assert.equal(E('sh: 1: jest: not found', 127), 'sh: 1: jest: not found');
  assert.equal(E('', 127), 'a command was not found (exit code 127)');
  // goes back to Gemini
  assert.equal(E("Error: Cannot find module './gone.js'"), null);
  assert.equal(E("Error: Cannot find module '../src/gone'"), null);
  assert.equal(E(`Error: Cannot find module '${dir}/test/gone.test.js'`), null);
  assert.equal(E("Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/abs/x.mjs' imported from /abs/y.mjs"), null);
  assert.equal(E("Cannot find module 'lib/thing' from 'tests/a.test.js'"), null);   // lib is a folder of the project
  assert.equal(E("ModuleNotFoundError: No module named 'pkgmod.inner'"), null);    // src/pkgmod is a folder of the project
  assert.equal(E("ModuleNotFoundError: No module named 'helper.x'"), null);        // helper.py is a file of the project
  assert.equal(E('AssertionError: 1 !== 2'), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('F3 envWaitMsg is one whole sentence of at most 300 characters that keeps the missing name and gives the step', () => {
  const id = '20261130-090000-x';
  assert.equal(envWaitMsg({ id, repo: '/Users/you/proj' }, 'sh: jest: command not found.'),
    "The test could not run on your branch (sh: jest: command not found). Install what is missing, or run the task's test yourself in /Users/you/proj and merge by hand: wk-task merge 20261130-090000-x.");
  const long = envWaitMsg({ id, repo: `/r/${'p'.repeat(200)}` }, `No module named '${'x'.repeat(400)}'`);
  assert.equal(long.length, 300);
  assert.match(long, /^The test could not run on your branch \(\.\.\.x+'\)\. Install what is missing, or run the task's test yourself and merge by hand: wk-task merge 20261130-090000-x\.$/);
});

// ---------------------------------------------------------------- F4: no pinned base branch: never merged by itself
test('F4 a task taken on a detached HEAD waits "no branch" with its own line; automerge leaves it; the owner\'s merge works', () => {
  const w = world(POL());
  const id = w.add('nb', ['--test', 'true']);
  w.g(w.repo, 'checkout', '-q', '--detach');
  const m = w.take();
  assert.equal(m.id, id);
  w.g(w.repo, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(m.worktree, 'a.txt'), 'nb\n');
  const mainBefore = w.g(w.repo, 'rev-parse', 'main');
  const r = w.task(['done', id]);
  assert.equal(r.status, 0, out(r));
  const want = `Gemini started this task while the repository was on no branch, so Watchkeeper cannot tell where the change belongs; check out the branch you want and merge it yourself: wk-task merge ${id}.`;
  let t = w.meta(id);
  assert.equal(t.status, 'verified', out(r));
  assert.equal(t.merge_wait?.reason, 'no branch', JSON.stringify(t.merge_wait));
  assert.equal(t.merge_wait.msg, want);
  assert.deepEqual(t.merge_wait.files, []);
  assert.match(out(r), /cannot tell where the change belongs/);
  assert.doesNotMatch(out(r), /tries again by itself/);
  assert.equal(w.g(w.repo, 'rev-parse', 'main'), mainBefore, 'main did not move');
  const a = w.automerge();
  assert.equal(w.meta(id).status, 'verified', JSON.stringify(a));
  assert.equal(w.meta(id).merge_wait.reason, 'no branch');
  assert.equal(w.g(w.repo, 'rev-parse', 'main'), mainBefore, 'main still did not move');
  const mr = w.task(['merge', id]);
  assert.equal(mr.status, 0, out(mr));
  assert.equal(w.meta(id).status, 'merged');
  assert.equal(fs.readFileSync(path.join(w.repo, 'a.txt'), 'utf8'), 'nb\n');
});

test('F4 a pin-less task that you merged by hand with git is recorded as merged (found), not left waiting', () => {
  const w = world(POL());
  const id = w.add('nf', ['--test', 'true']);
  w.g(w.repo, 'checkout', '-q', '--detach');
  const m = w.take();
  assert.equal(m.id, id);
  w.g(w.repo, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(m.worktree, 'a.txt'), 'nf\n');
  const r = w.task(['done', id]);
  assert.equal(r.status, 0, out(r));
  assert.equal(w.meta(id).merge_wait?.reason, 'no branch', out(r));
  w.g(w.repo, 'merge', '-q', '--no-edit', w.meta(id).commit);   // the owner merges it with git, not with wk-task
  const a = w.automerge();
  assert.equal(a.find(x => x.id === id)?.action, 'merged', JSON.stringify(a));
  const t = w.meta(id);
  assert.equal(t.status, 'merged');
  assert.equal(t.merged_by, 'found');
  assert.equal(t.merge_wait, undefined);
});

// ---------------------------------------------------------------- F5: merge and discard under the locks
const holdTaskLock = (w, id) => { const d = path.join(w.wk, 'watchdog'); fs.mkdirSync(d, { recursive: true }); const f = path.join(d, `task_${id}.lock`); fs.writeFileSync(f, `${process.pid} ${Date.now()} abcd1234\n`); return f; };
test('F5 a discard that meets a running command on the task is refused in plain words (exit 1), and nothing changes', () => {
  const w = world(POL({ default: 'ask' }));
  const id = w.add('lk', ['--test', 'true']);
  const m = w.take();
  fs.writeFileSync(path.join(m.worktree, 'a.txt'), 'lk\n');
  assert.equal(w.task(['done', id]).status, 0);
  const lock = holdTaskLock(w, id), held = fs.readFileSync(lock, 'utf8');
  const r = w.task(['discard', id]);
  assert.equal(r.status, 1, out(r));
  assert.match(out(r), new RegExp(`task ${id} is busy: another Watchkeeper command \\(a check, a merge or a discard\\) is working on it; try again in a minute`));
  assert.doesNotMatch(out(r), /\n\s+at /, 'no stack trace');
  assert.equal(w.meta(id).status, 'verified');
  assert.ok(fs.existsSync(m.worktree), 'the worktree is still there');
  const mr = w.task(['merge', id]);
  assert.equal(mr.status, 1, out(mr));
  assert.match(out(mr), /is busy: another Watchkeeper command/);
  assert.equal(w.meta(id).status, 'verified');
  assert.equal(fs.readFileSync(lock, 'utf8'), held, 'the lock held by the other command is left alone');
  fs.rmSync(lock);
  const d = w.task(['discard', id]);
  assert.equal(d.status, 0, out(d));
  assert.equal(w.meta(id).status, 'discarded');
});
test('F5 a merge while the repository lock is held is refused the same way; once free it merges', () => {
  const w = world(POL({ default: 'ask' }));
  const id = w.add('rl', ['--test', 'true']);
  const m = w.take();
  fs.writeFileSync(path.join(m.worktree, 'a.txt'), 'rl\n');
  assert.equal(w.task(['done', id]).status, 0);
  // the automatic merge holds the repository lock under the same name: lock file in WK_HOME/locks, found by listing after a run
  const r0 = spawnSync(process.execPath, ['-e', `
    import('${BIN('wk-task.mjs')}').then(async t => {
      const lib = await import('${BIN('gemini-lib.mjs')}');
      const fs = await import('node:fs'), path = await import('node:path'), crypto = await import('node:crypto');
      const f = path.join(process.env.WK_HOME, 'locks', 'repo-' + crypto.createHash('sha256').update(path.resolve(${JSON.stringify(w.repo)})).digest('hex') + '.lock');
      lib.withLock(f, () => { const r = require('node:child_process').spawnSync(process.execPath, [${JSON.stringify(BIN('wk-task.mjs'))}, 'merge', ${JSON.stringify(id)}], { env: process.env, encoding: 'utf8' }); process.stdout.write(JSON.stringify({ s: r.status, o: r.stdout + r.stderr })); }, { waitMs: 2000, staleMs: 600000 });
    });`], { env: w.env, encoding: 'utf8', cwd: w.proj, input: '' });
  assert.equal(r0.status, 0, r0.stderr);
  const res = JSON.parse(r0.stdout);
  assert.equal(res.s, 1, res.o);
  assert.match(res.o, new RegExp(`task ${id} is busy: another Watchkeeper command`));
  assert.equal(w.meta(id).status, 'verified');
  const mr = w.task(['merge', id]);
  assert.equal(mr.status, 0, out(mr));
  assert.equal(w.meta(id).status, 'merged');
});

// ---------------------------------------------------------------- F6: a value option given twice is refused
test('F6 --from, --test, --merge and --class given twice are refused (exit 2) and nothing is queued; --allow may repeat', () => {
  const w = world(POL({ default: 'ask' }));
  const cases = [
    ['--from', ['--from', 'gemini', '--from', 'claude']],
    ['--test', ['--test', 'true', '--test', 'false']],
    ['--merge', ['--test', 'true', '--merge', 'ask', '--merge', 'auto']],
    ['--class', ['--test', 'true', '--class', 'a', '--class', 'b']],
  ];
  for (const [opt, extra] of cases) {
    const r = w.task(['add', '--repo', w.repo, '--title', 't ' + opt, '--allow', 'a.txt', ...extra]);
    assert.equal(r.status, 2, opt + ': ' + out(r));
    assert.match(out(r), new RegExp(`${opt} is given twice`));
    assert.doesNotMatch(out(r), /\n\s+at /, 'no stack trace');
  }
  const ls = w.task(['list', '--json']);
  assert.equal(JSON.parse(ls.stdout).length, 0, 'nothing was queued');
  const ok = w.task(['add', '--repo', w.repo, '--title', 'two allows', '--allow', 'a.txt', '--allow', 'b.txt', '--test', 'true']);
  assert.equal(ok.status, 0, out(ok));
  const t = JSON.parse(w.task(['list', '--json']).stdout)[0];
  assert.deepEqual(w.meta(t.id).allow, ['a.txt', 'b.txt']);
});

// ---------------------------------------------------------------- F7: list and show say why a task is on hold
test('F7 a take hold: list names "repository gone" and the folder, list --json carries hold{}, show gives the reason and the step', () => {
  const w = world(POL({ default: 'ask' }));
  const other = fs.realpathSync(w.mkRepo(path.join(w.base, 'other')));
  const a = w.add('A task whose repository goes away', [], other);
  w.add('B task in the good repository');
  fs.renameSync(other, other + '.moved');
  assert.notEqual(w.take().id, a);
  const l = w.task(['list']);
  assert.equal(l.status, 0, out(l));
  const line = l.stdout.split('\n').find(x => x.startsWith(a));
  assert.ok(line.includes(`queued,held (repository gone: ${other})`), line);
  const j = JSON.parse(w.task(['list', '--json']).stdout).find(t => t.id === a);
  assert.equal(j.held, true);
  assert.deepEqual(j.hold, { by: 'take', reason: 'repo-gone', folder: other, note: 'held by take: repo-gone', until: null });
  const s = w.task(['show', a]);
  assert.equal(s.status, 0, out(s));
  assert.ok(s.stdout.includes(`On hold: repository gone: ${other}. Its repository is gone from ${other}. Put the repository back at that path, or remove the task with: wk-task discard ${a}.`), s.stdout);
});
test('F7 the owner\'s hold: list gives the note and until when, list --json nulls where absent, show says "On hold:"; a task not held has no hold', () => {
  const w = world(POL({ default: 'ask' }));
  const a = w.add('Held by the owner');
  const b = w.add('Held without a note');
  const c = w.add('Not held');
  assert.equal(w.task(['hold', a, '--note', 'waiting for the design', '--hours', '2']).status, 0);
  assert.equal(w.task(['hold', b]).status, 0);
  const ja = JSON.parse(w.task(['list', '--json']).stdout);
  const ha = ja.find(t => t.id === a).hold;
  assert.equal(ha.by, null); assert.equal(ha.reason, null); assert.equal(ha.folder, null);
  assert.equal(ha.note, 'waiting for the design'); assert.match(ha.until, /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual(ja.find(t => t.id === b).hold, { by: null, reason: null, folder: null, note: null, until: null });
  assert.equal(ja.find(t => t.id === c).hold, undefined); assert.equal(ja.find(t => t.id === c).held, undefined);
  const lines = w.task(['list']).stdout.split('\n');
  assert.ok(lines.find(x => x.startsWith(a)).includes(`queued,held (waiting for the design; until ${ha.until})`));
  assert.ok(lines.find(x => x.startsWith(b)).includes('queued,held (no note)'));
  assert.ok(/^\S+\s+queued\s/.test(lines.find(x => x.startsWith(c))));
  assert.ok(w.task(['show', a]).stdout.includes(`On hold: waiting for the design; until ${ha.until}.`));
  assert.doesNotMatch(w.task(['show', c]).stdout, /On hold/);
});

// ---------------------------------------------------------------- F8: undo tells its failures apart
function mergedTask(w, title, more, edit) {
  const id = w.add(title, ['--test', 'true', ...more]);
  const m = w.take(); assert.equal(m.id, id); edit(m);
  const r = w.task(['done', id]); assert.equal(r.status, 0, out(r)); assert.equal(w.meta(id).status, 'merged', out(r));
  return id;
}
test('F8 dirty: undo names up to 10 dirty files, says to commit or stash them, and changes nothing', () => {
  const w = world(POL());
  const names = Array.from({ length: 12 }, (_, i) => `f${String(i + 1).padStart(2, '0')}.txt`);
  const id = mergedTask(w, 'Add twelve files', ['--allow', 'src/**'], m => { for (const n of names) fs.writeFileSync(path.join(m.worktree, 'src', n), 'new\n'); });
  for (const n of names) fs.writeFileSync(path.join(w.repo, 'src', n), 'owner edit\n');
  const head = w.g(w.repo, 'rev-parse', 'HEAD');
  const r = w.task(['undo', id]);
  assert.equal(r.status, 1, out(r));
  assert.match(r.stderr, /uncommitted changes to src\/f01\.txt, .*src\/f10\.txt, and 2 more\. Commit or stash them, then undo again; nothing was changed\./);
  assert.doesNotMatch(r.stderr, /f11\.txt/); assert.doesNotMatch(r.stderr, /\n\s+at /, 'no stack trace');
  assert.equal(w.g(w.repo, 'rev-parse', 'HEAD'), head); assert.ok(!w.meta(id).undone_at);
  assert.equal(fs.readFileSync(path.join(w.repo, 'src', 'f03.txt'), 'utf8'), 'owner edit\n', 'the owner\'s edits are kept');
});
test('F8 conflict: the unmerged files are named, the revert is aborted, the tree is as before, and the step is given', () => {
  const w = world(POL());
  const id = mergedTask(w, 'Edit a to conflict', ['--allow', 'a.txt'], m => fs.writeFileSync(path.join(m.worktree, 'a.txt'), 'merged\n'));
  w.commitInRepo('a.txt', 'owner\n', 'owner change on top');
  const head = w.g(w.repo, 'rev-parse', 'HEAD'), sha = w.meta(id).merge_commit || w.meta(id).commit;
  const r = w.task(['undo', id]);
  assert.equal(r.status, 1, out(r));
  assert.match(r.stderr, new RegExp(`the undo of ${id} conflicts with later changes in a\\.txt\\. The revert was aborted, so your tree is as before\\. To undo it anyway, run git revert [0-9a-f]{12} in .* yourself and resolve the conflict, or leave the change in\\.`));
  assert.equal(r.stderr.trim().split('\n').length, 1, 'one plain line'); assert.ok(sha);
  assert.equal(w.g(w.repo, 'rev-parse', 'HEAD'), head);
  assert.equal(w.g(w.repo, 'status', '--porcelain'), '', 'the tree is clean');
  assert.ok(!fs.existsSync(path.join(w.repo, '.git', 'REVERT_HEAD')), 'no revert in progress');
  assert.equal(fs.readFileSync(path.join(w.repo, 'a.txt'), 'utf8'), 'owner\n'); assert.ok(!w.meta(id).undone_at);
});
test('F8 other: any other git failure gives git\'s first line and changes nothing; afterwards undo works', () => {
  const w = world(POL());
  const id = mergedTask(w, 'Edit a then lock', ['--allow', 'a.txt'], m => fs.writeFileSync(path.join(m.worktree, 'a.txt'), 'merged\n'));
  const lock = path.join(w.repo, '.git', 'index.lock'); fs.writeFileSync(lock, '');
  const head = w.g(w.repo, 'rev-parse', 'HEAD');
  let r = w.task(['undo', id]);
  assert.equal(r.status, 1, out(r));
  assert.match(r.stderr, new RegExp(`the undo of ${id} failed: git said "(?:fatal|error): Unable to create '.*index\\.lock': File exists\\."\\. Nothing was changed\\.`));
  assert.doesNotMatch(r.stderr, /conflicts/); assert.equal(r.stderr.trim().split('\n').length, 1, 'one plain line');
  assert.equal(w.g(w.repo, 'rev-parse', 'HEAD'), head); assert.ok(!w.meta(id).undone_at);
  fs.rmSync(lock);
  r = w.task(['undo', id]); assert.equal(r.status, 0, out(r)); assert.equal(fs.readFileSync(path.join(w.repo, 'a.txt'), 'utf8'), 'one\n');
});

// ---------------------------------------------------------------- F9: the inbox check-in carries an outcome (contract a2)
test('F9 inbox --brief writes outcome idle, seen (with the count) or stopped; the printed lines stay; plain inbox writes nothing', () => {
  const w = world(POL());
  const f = path.join(w.wk, 'bridge', 'automation-last'), rd = () => JSON.parse(fs.readFileSync(f, 'utf8'));
  let r = w.task(['inbox']); assert.equal(r.status, 0); assert.equal(fs.existsSync(f), false, 'plain inbox writes nothing');
  r = w.task(['inbox', '--brief']); assert.equal(r.status, 0, out(r)); assert.equal(r.stdout, '0 waiting\n');
  let c = rd(); assert.deepEqual({ ...c, time: null }, { time: null, command: 'inbox', run: null, outcome: 'idle', reason: null, waiting: 0 });
  assert.ok(Math.abs(Date.parse(c.time) - Date.now()) < 60e3);
  w.add('One to see'); w.add('Two to see');
  r = w.task(['inbox', '--brief']); assert.equal(r.status, 0, out(r)); assert.match(r.stdout, /^2 waiting \(about \d+ min\)\n/);
  c = rd(); assert.equal(c.outcome, 'seen'); assert.equal(c.waiting, 2); assert.equal(c.reason, null); assert.equal(c.run, null); assert.equal(c.command, 'inbox');
  fs.writeFileSync(path.join(w.wk, 'KILL'), 'test\n');
  r = w.task(['inbox', '--brief']); assert.equal(r.stdout, '0 waiting (the Stop switch is on)\n');
  c = rd(); assert.equal(c.outcome, 'stopped'); assert.equal(c.waiting, 0);
  fs.rmSync(path.join(w.wk, 'KILL'));
  r = w.task(['inbox']); assert.equal(rd().outcome, 'stopped', 'plain inbox leaves the record alone');
});
test('F9 a take after an inbox check-in overwrites the record with the take\'s outcome', () => {
  const w = world(POL());
  const f = path.join(w.wk, 'bridge', 'automation-last'), rd = () => JSON.parse(fs.readFileSync(f, 'utf8'));
  w.add('Only one');
  w.task(['inbox', '--brief']); assert.equal(rd().outcome, 'seen'); assert.equal(rd().waiting, 1);
  const m = w.take(); assert.ok(m.id);
  let c = rd(); assert.equal(c.command, 'take'); assert.equal(c.outcome, 'handed'); assert.equal('waiting' in c, false);
  w.task(['inbox', '--brief']); assert.equal(rd().outcome, 'idle');
  const r = w.task(['take', '--json']); assert.equal(r.status, 5);
  c = rd(); assert.equal(c.command, 'take'); assert.equal(c.outcome, 'empty');
});
