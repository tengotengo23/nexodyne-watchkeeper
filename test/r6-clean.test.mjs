// wk-clean (P2-305 R6): the worktree folders of closed tasks go, an open task's folder never. HOME and WK_HOME point into a
// temp folder and the tasks' repository is a temp git repository, so the real ~/.wk and every real worktree are never
// touched. A worktree outside $WK_HOME/worktrees (named like the R6 build's own folder) stands for every other worktree.
// Run: node --test test/r6-clean.test.mjs
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.join(here, '..');
const BIN = path.join(root, 'bin', 'wk-clean.mjs');
const DAY = 864e5, ago = ms => new Date(Date.now() - ms).toISOString();
const realKill = path.join(os.homedir(), '.wk', 'KILL'), realKillBefore = fs.existsSync(realKill);
const made = [];
test.after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
  assert.equal(fs.existsSync(realKill), realKillBefore, 'the real kill switch is untouched');
});

const genv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.org', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.org' };
const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', stdio: 'pipe', env: genv });
const said = r => `${r.stdout}${r.stderr}`;
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Every file under a folder with a hash of its bytes; links are read, never followed.
function print(dir) {
  const out = [];
  const walk = rel => {
    const p = path.join(dir, rel), st = fs.lstatSync(p);
    if (st.isSymbolicLink()) out.push(`${rel} -> ${fs.readlinkSync(p)}`);
    else if (st.isDirectory()) { out.push(`${rel}/`); for (const n of fs.readdirSync(p).sort()) walk(path.join(rel, n)); }
    else out.push(`${rel} ${crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex')}`);
  };
  walk('');
  return out.join('\n');
}

let n = 0;
function sandbox() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wk-r6-clean-'))); made.push(base);
  const home = path.join(base, 'home'), wk = path.join(home, '.wk'), repo = path.join(base, 'repo'), wts = path.join(wk, 'worktrees');
  const outside = path.join(base, 'p2-305-worktrees');
  for (const d of [home, repo, wts, outside]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n'); fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
  git(repo, 'init', '-q', '-b', 'main'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'init');
  fs.writeFileSync(path.join(repo, 'b.txt'), 'two\n'); git(repo, 'checkout', '-qb', 'feature'); git(repo, 'add', 'b.txt'); git(repo, 'commit', '-qm', 'feature');
  git(repo, 'checkout', '-q', 'main');
  // a signing setting that cannot work: wk-clean's own commit must never try to sign
  git(repo, 'config', 'commit.gpgsign', 'true'); git(repo, 'config', 'gpg.program', 'false');
  const env = { ...process.env, HOME: home, WK_HOME: wk, CLAUDE_PLUGIN_ROOT: root, CLAUDE_PROJECT_DIR: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  for (const k of ['WK_LANE', 'WK_LANE_ROOTS', 'WK_QUARANTINE', 'WK_CLEAN_UNTRACKED_MAX_BYTES']) delete env[k];
  const ids = {};
  const s = {
    base, home, wk, repo, wts, outside, ids, extraEnv: {},
    // A task: meta.json and, unless noFolder, a detached worktree with work in it (a changed file, a new file and an
    // ignored node_modules), last changed `age` days ago.
    task(key, status, { age = 20, attempt = 1, work = true, where = null, plain = false, noFolder = false, firstToo = false } = {}) {
      const id = `20261101-${String(++n).padStart(6, '0')}-${key}`; ids[key] = id;
      const dir = path.join(wk, 'tasks', id); fs.mkdirSync(dir, { recursive: true });
      const t = ago(age * DAY);
      fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ id, title: key, status, repo, attempt, created_at: ago((age + 1) * DAY), taken_at: t, done_at: t }));
      if (noFolder) return id;
      const folders = [where || path.join(wts, attempt >= 2 ? `${id}.a${attempt}` : id), ...(firstToo ? [path.join(wts, id)] : [])];
      for (const wt of folders) {
        if (plain) fs.mkdirSync(wt); else git(repo, 'worktree', 'add', '-q', '--detach', wt, 'HEAD');
        if (work) {
          fs.writeFileSync(path.join(wt, 'a.txt'), `changed by ${key}\n`);
          fs.writeFileSync(path.join(wt, `new-${key}.txt`), `new file of ${key}\n`);
          fs.mkdirSync(path.join(wt, 'node_modules')); fs.writeFileSync(path.join(wt, 'node_modules', 'dep.js'), 'ignored\n');
        }
        const old = new Date(Date.now() - age * DAY); fs.utimesSync(wt, old, old);
      }
      return id;
    },
    run: (...a) => spawnSync(process.execPath, [BIN, ...a], { cwd: base, env: { ...env, ...s.extraEnv }, encoding: 'utf8', timeout: 120000 }),
    worktrees: () => git(repo, 'worktree', 'list', '--porcelain'),
    branches: () => git(repo, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads').trim().split('\n'),
    state() {
      const folders = {};
      for (const f of fs.readdirSync(wts).sort()) { const p = path.join(wts, f); folders[f] = fs.lstatSync(p).isSymbolicLink() ? `link to ${fs.readlinkSync(p)}` : print(p); }
      if (fs.existsSync(path.join(outside, 'R6'))) folders['outside/R6'] = print(path.join(outside, 'R6'));
      const b = path.join(wk, 'backups');
      return { folders, worktrees: s.worktrees(), branches: s.branches(), backups: fs.existsSync(b) ? fs.readdirSync(b) : [] };
    },
  };
  return s;
}

// The closed tasks wk-clean may clean, and everything it must leave alone.
const CLOSED = ['failed', 'oos', 'merged', 'discarded', 'conflict'];
function fill(s) {
  s.task('failed', 'failed');
  s.task('oos', 'out-of-scope', { attempt: 2 });
  s.task('merged', 'merged', { work: false });
  s.task('discarded', 'discarded');
  s.task('conflict', 'conflict');
  s.task('queued', 'queued');
  s.task('taken', 'taken', { attempt: 2, firstToo: true });   // requeued once: its first folder is still there as well
  s.task('verified', 'verified');
  s.task('young', 'failed', { age: 3 });
  s.task('held', 'failed');
  fs.writeFileSync(path.join(s.wk, 'tasks', s.ids.held, 'hold'), JSON.stringify({ at: ago(DAY), until: null, note: 'the owner looks at it' }));
  s.task('busy', 'failed');
  fs.mkdirSync(path.join(s.wk, 'watchdog'), { recursive: true });
  fs.writeFileSync(path.join(s.wk, 'watchdog', `task_${s.ids.busy}.lock`), `${process.pid} ${Date.now()} abcd1234\n`);
  s.task('nochange', 'no-change');
  s.task('odd', 'weird');
  s.task('plain', 'failed', { plain: true });   // named after a task, but not a worktree
  s.task('outside', 'failed', { where: path.join(s.outside, 'R6') });
  s.task('link', 'failed', { noFolder: true });
  fs.symlinkSync(path.join(s.outside, 'R6'), path.join(s.wts, s.ids.link));
  fs.mkdirSync(path.join(s.wts, `${s.ids.failed}.verify`));
}
const nameOf = (s, k) => (k === 'oos' ? `${s.ids.oos}.a2` : s.ids[k]);
const STATUS = { failed: 'failed', oos: 'out-of-scope', merged: 'merged', discarded: 'discarded', conflict: 'conflict' };

test('the dry run lists the folders of closed tasks older than 7 days, with sizes, and the rest with the reason; it changes nothing', () => {
  const s = sandbox(); fill(s);
  const before = s.state();
  const r = s.run();
  assert.equal(r.status, 0, said(r));
  assert.match(r.stdout, /a dry run; nothing was removed/);
  assert.match(r.stdout, /Would remove 5 worktree folders of closed tasks \(\d+(\.\d)? (KB|MB|GB) in all\)/);
  for (const k of CLOSED) assert.match(r.stdout, new RegExp(`\\d+(\\.\\d)? (KB|MB|GB)  ${esc(nameOf(s, k))}  task ${STATUS[k]}, last changed 20 days ago`), k);
  const left = {
    [s.ids.queued]: 'is queued: open, never touched',
    [s.ids.taken]: 'is taken: open, never touched',
    [`${s.ids.taken}.a2`]: 'is taken: open, never touched',
    [s.ids.verified]: 'is verified: open, never touched',
    [s.ids.young]: 'is failed, last changed 3 days ago: it waits until 7 days have passed',
    [s.ids.held]: 'is on hold (the owner looks at it)',
    [s.ids.busy]: 'is busy: a Watchkeeper command holds its lock',
    [s.ids.nochange]: 'is no-change: not closed',
    [s.ids.odd]: 'is weird: not closed',
    [s.ids.plain]: 'git does not list it as a worktree of',
    [s.ids.link]: 'a link: never followed',
    [`${s.ids.failed}.verify`]: 'a merge-check folder',
  };
  assert.match(r.stdout, new RegExp(`Left alone \\(${Object.keys(left).length}\\)`));
  for (const [name, why] of Object.entries(left)) assert.ok(r.stdout.includes(`  ${name}: `) && r.stdout.split('\n').some(l => l.startsWith(`  ${name}: `) && l.includes(why)), `${name}: ${why}\n${r.stdout}`);
  assert.ok(!r.stdout.includes(s.ids.outside) && !r.stdout.includes(s.outside), 'a worktree outside $WK_HOME/worktrees is not even looked at');
  assert.deepEqual(s.state(), before, 'nothing changed: folders, worktrees, branches, backups');

  const j = JSON.parse(s.run('--json').stdout);
  assert.equal(j.dry_run, true);
  assert.deepEqual(j.candidates.map(c => c.name).sort(), CLOSED.map(k => nameOf(s, k)).sort());
  for (const c of j.candidates) assert.ok(c.kb > 0, `${c.name} has a size`);
  assert.deepEqual(s.state(), before);
});

test('--apply removes exactly those folders, keeps every branch and their work, and prints undo lines that bring them back', () => {
  const s = sandbox(); fill(s);
  const before = s.state(), head = git(s.repo, 'rev-parse', 'main').trim();
  const r = s.run('--apply');
  assert.equal(r.status, 0, said(r));
  assert.match(r.stdout, /removed 5 worktree folders of closed tasks \(.+\)\. No branch was deleted\./);
  const after = s.state();
  for (const k of CLOSED) {
    const name = nameOf(s, k), p = path.join(s.wts, name);
    assert.ok(!fs.existsSync(p), `${name} is removed`);
    assert.ok(!after.worktrees.includes(`worktree ${p}\n`), `${name} is no longer a worktree`);
    assert.match(r.stdout, new RegExp(`its work is on branch wk-kept/${esc(name)}\\. Undo: git -C ${esc(s.repo)} worktree add ${esc(p)} wk-kept/${esc(name)}$`, 'm'));
  }
  // everything else is byte for byte as it was, and still a worktree
  for (const [f, print0] of Object.entries(before.folders)) {
    if (CLOSED.some(k => nameOf(s, k) === f)) continue;
    assert.equal(after.folders[f], print0, `${f} is untouched`);
  }
  for (const k of ['queued', 'taken', 'verified', 'young', 'held', 'busy', 'nochange', 'odd']) assert.ok(after.worktrees.includes(`worktree ${path.join(s.wts, s.ids[k])}\n`), k);
  assert.ok(after.worktrees.includes(`worktree ${path.join(s.wts, `${s.ids.taken}.a2`)}\n`));
  assert.ok(after.worktrees.includes(`worktree ${path.join(s.outside, 'R6')}\n`), 'the outside worktree stays registered');
  // every branch is kept as it was; the only new ones are wk-kept/<folder>
  for (const b of before.branches) assert.ok(after.branches.includes(b), `kept: ${b}`);
  assert.deepEqual(after.branches.filter(b => !before.branches.includes(b)).map(b => b.split(' ')[0]).sort(), CLOSED.map(k => `refs/heads/wk-kept/${nameOf(s, k)}`).sort());
  // the work is in the kept commit, the ignored files are not; a folder with no work keeps its HEAD as it was
  const kept = `wk-kept/${s.ids.failed}`;
  assert.equal(git(s.repo, 'show', `${kept}:a.txt`), 'changed by failed\n');
  assert.equal(git(s.repo, 'show', `${kept}:new-failed.txt`), 'new file of failed\n');
  assert.ok(!git(s.repo, 'ls-tree', '-r', '--name-only', kept).includes('node_modules'), 'ignored files are not kept');
  assert.equal(git(s.repo, 'rev-parse', `${kept}^`).trim(), head, 'the kept commit sits on the folder\'s HEAD');
  assert.equal(git(s.repo, 'rev-parse', `wk-kept/${s.ids.merged}`).trim(), head, 'no work: the branch is the folder\'s HEAD, no new commit');
  // the undo lines are also on disk
  const files = after.backups.filter(f => /^wk-clean-\d{8}-\d{6}\.txt$/.test(f));
  assert.equal(files.length, 1, after.backups.join(', '));
  const undoText = fs.readFileSync(path.join(s.wk, 'backups', files[0]), 'utf8');
  const undo = [...r.stdout.matchAll(/Undo: (.+)$/gm)].map(m => m[1]);
  assert.equal(undo.length, 5);
  for (const u of undo) assert.ok(undoText.includes(u), u);
  // the undo brings the failed task's folder back with its work
  const back = undo.find(u => u.includes(`wk-kept/${s.ids.failed}`));
  execFileSync('sh', ['-c', back], { stdio: 'pipe', env: genv });
  const p = path.join(s.wts, s.ids.failed);
  assert.equal(fs.readFileSync(path.join(p, 'a.txt'), 'utf8'), 'changed by failed\n');
  assert.equal(fs.readFileSync(path.join(p, 'new-failed.txt'), 'utf8'), 'new file of failed\n');
  // a second run leaves the folder that just came back alone (it changed today) and finds nothing else to remove
  const r2 = s.run('--apply');
  assert.equal(r2.status, 0, said(r2));
  assert.match(r2.stdout, /nothing to remove/);
  assert.ok(r2.stdout.split('\n').some(l => l.startsWith(`  ${s.ids.failed}: `) && l.includes('last changed today')), r2.stdout);
  assert.ok(fs.existsSync(path.join(p, 'a.txt')));
});

test('the kill switch stops --apply (exit 3, nothing removed); the dry run still lists', () => {
  const s = sandbox(); fill(s);
  fs.writeFileSync(path.join(s.wk, 'KILL'), '');
  const before = s.state();
  const r = s.run('--apply');
  assert.equal(r.status, 3, said(r));
  assert.match(r.stderr, /kill switch is on/);
  assert.deepEqual(s.state(), before);
  const d = s.run();
  assert.equal(d.status, 0, said(d));
  assert.match(d.stdout, /Would remove 5 worktree folders/);
});

test('a closed folder with more untracked bytes than the limit is left alone; the others still go', () => {
  const s = sandbox();
  s.task('failed', 'failed'); s.task('merged', 'merged', { work: false });
  s.extraEnv = { WK_CLEAN_UNTRACKED_MAX_BYTES: '10' };
  const r = s.run('--apply');
  assert.equal(r.status, 0, said(r));
  assert.ok(r.stdout.split('\n').some(l => l.startsWith(`  ${s.ids.failed}: `) && /of untracked files would go into the repository: look at it first/.test(l)), r.stdout);
  assert.ok(fs.existsSync(path.join(s.wts, s.ids.failed, 'new-failed.txt')), 'left alone');
  assert.ok(!fs.existsSync(path.join(s.wts, s.ids.merged)), 'the one without untracked files is removed');
});

test('a folder that holds another git repository is left alone: git worktree remove would delete it', () => {
  const s = sandbox();
  s.task('nested', 'failed');
  const wt = path.join(s.wts, s.ids.nested), sub = path.join(wt, 'sub');
  fs.mkdirSync(sub); git(sub, 'init', '-q', '-b', 'main'); fs.writeFileSync(path.join(sub, 'x.txt'), 'x\n');
  const old = new Date(Date.now() - 20 * DAY); fs.utimesSync(wt, old, old);
  const before = s.state();
  const r = s.run('--apply');
  assert.equal(r.status, 0, said(r));
  assert.ok(r.stdout.split('\n').some(l => l.startsWith(`  ${s.ids.nested}: `) && l.includes('holds another git repository (sub/)')), r.stdout);
  assert.deepEqual(s.state(), before);
});

// plan() and apply() in this process, so the task can change between the list and the removal.
test('a task that changed after the list was made keeps its folder: reopened, put on hold, or busy', async () => {
  const s = sandbox();
  for (const k of ['reopened', 'held', 'busy', 'fine']) s.task(k, 'failed');
  const set = { HOME: s.home, WK_HOME: s.wk, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }, saved = {};
  for (const [k, v] of Object.entries(set)) { saved[k] = process.env[k]; process.env[k] = v; }
  try {
    const { plan, apply } = await import('../bin/wk-clean.mjs');
    const pl = plan();
    assert.deepEqual(pl.candidates.map(c => c.id).sort(), ['reopened', 'held', 'busy', 'fine'].map(k => s.ids[k]).sort());
    const meta = path.join(s.wk, 'tasks', s.ids.reopened, 'meta.json');
    fs.writeFileSync(meta, JSON.stringify({ ...JSON.parse(fs.readFileSync(meta, 'utf8')), status: 'queued', requeued_at: new Date().toISOString() }));
    fs.writeFileSync(path.join(s.wk, 'tasks', s.ids.held, 'hold'), JSON.stringify({ at: new Date().toISOString(), until: null, note: 'wait for me' }));
    const lock = path.join(s.wk, 'watchdog', `task_${s.ids.busy}.lock`);
    fs.mkdirSync(path.dirname(lock), { recursive: true }); fs.writeFileSync(lock, `${process.pid} ${Date.now()} feedbeef\n`);
    const r = apply(pl);
    assert.deepEqual(r.removed.map(c => c.id), [s.ids.fine]);
    assert.deepEqual(r.failed, []);
    const why = Object.fromEntries(r.skipped.map(c => [c.id, c.why]));
    assert.match(why[s.ids.reopened], /is queued: open, never touched/);
    assert.match(why[s.ids.held], /on hold \(wait for me\)/);
    assert.match(why[s.ids.busy], /is busy/);
    for (const k of ['reopened', 'held', 'busy']) assert.equal(fs.readFileSync(path.join(s.wts, s.ids[k], `new-${k}.txt`), 'utf8'), `new file of ${k}\n`, k);
    assert.ok(!fs.existsSync(path.join(s.wts, s.ids.fine)));
    assert.match(fs.readFileSync(lock, 'utf8'), /feedbeef/, 'the other command\'s lock is left as it was');
    assert.deepEqual(fs.readdirSync(path.join(s.wk, 'watchdog')), [path.basename(lock)], 'wk-clean leaves no lock of its own behind');
  } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
});

// P2-305 INT (the merge's security pass): the children of wk-clean get only the environment they need. A stand-in git
// earlier on PATH notes the names in its environment and hands on to the real git; a stand-in du must never run.
test('git gets no login, key or setting put in through the environment, and du is the system\'s own with a small environment', { skip: process.platform === 'win32' ? 'no /usr/bin/du on Windows' : false }, async () => {
  const s = sandbox(); s.task('one', 'failed');
  const fake = path.join(s.base, 'fake-bin'), seen = path.join(s.base, 'git-calls'), duRan = path.join(s.base, 'du-ran');
  fs.mkdirSync(fake); fs.mkdirSync(seen);
  const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  assert.ok(path.isAbsolute(realGit), realGit);
  fs.writeFileSync(path.join(fake, 'git'), `#!/bin/sh\n{ echo "ARGS $*"; env | sed 's/=.*//'; } > "${seen}/$$"\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(fake, 'du'), `#!/bin/sh\necho ran >> "${duRan}"\necho "7 $2"\n`, { mode: 0o755 });
  const SECRETS = { CLAUDE_CODE_OAUTH_TOKEN: 'made-up', ANTHROPIC_API_KEY: 'made-up', OPENAI_API_KEY: 'made-up', GEMINI_API_KEY: 'made-up', GH_TOKEN: 'made-up', GITHUB_TOKEN: 'made-up', SSH_AUTH_SOCK: '/made/up', NPM_TOKEN: 'made-up' };
  const INJECTED = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraheader', GIT_CONFIG_VALUE_0: 'Authorization: made-up', GIT_CONFIG_PARAMETERS: "'core.fsmonitor=false'", GIT_DIR: path.join(s.base, 'nowhere'), GIT_NAMESPACE: 'elsewhere' };
  s.extraEnv = { PATH: `${fake}${path.delimiter}${process.env.PATH}`, ...SECRETS, ...INJECTED };
  const calls = () => fs.readdirSync(seen).map(f => fs.readFileSync(path.join(seen, f), 'utf8').split('\n').filter(Boolean)).map(l => ({ args: l[0], names: new Set(l.slice(1)) }));
  const check = (list, what) => {
    assert.ok(list.length >= 3, `${what}: wk-clean ran git (${list.length} calls)`);
    for (const c of list) {
      assert.match(c.args, /^ARGS -c core\.hooksPath=\/dev\/null -C /, `${what}: every git call is wk-clean's own form`);
      for (const k of [...Object.keys(SECRETS), ...Object.keys(INJECTED)]) assert.ok(!c.names.has(k), `${what}: ${k} reached git (${c.args})`);
      for (const k of ['PATH', 'HOME', 'GIT_TERMINAL_PROMPT', 'GIT_ASKPASS', 'GIT_OPTIONAL_LOCKS', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) assert.ok(c.names.has(k), `${what}: ${k} is kept (${c.args})`);
    }
  };
  // the list: the same answer as without the stand-ins, a real size, and no stand-in du
  const r = s.run('--json'); assert.equal(r.status, 0, said(r));
  const j = JSON.parse(r.stdout);
  assert.deepEqual(j.candidates.map(c => c.id), [s.ids.one]); assert.ok(j.candidates[0].kb > 7, 'the size is the real du\'s, not the stand-in\'s 7');
  check(calls(), 'the list');
  assert.equal(fs.existsSync(duRan), false, 'a du earlier on PATH is never run');
  // --apply: the commit that keeps the work carries wk-clean's own index and name, and still no login
  fs.rmSync(seen, { recursive: true }); fs.mkdirSync(seen);
  const a = s.run('--apply'); assert.equal(a.status, 0, said(a));
  assert.ok(!fs.existsSync(path.join(s.wts, s.ids.one)), 'the folder is removed');
  check(calls(), '--apply');
  assert.ok(calls().some(c => / add -A /.test(c.args) && c.names.has('GIT_INDEX_FILE')), 'wk-clean\'s own temporary index reaches the call that needs it');
  assert.ok(calls().some(c => / commit-tree /.test(c.args) && c.names.has('GIT_AUTHOR_NAME') && c.names.has('GIT_COMMITTER_EMAIL')), 'wk-clean\'s own name reaches the commit');
  assert.ok(calls().every(c => / (?:add -A|write-tree)\b/.test(c.args) || !c.names.has('GIT_INDEX_FILE')), 'and no other call gets an index from the environment');
  assert.equal(fs.existsSync(duRan), false);
  assert.equal(git(s.repo, 'show', `wk-kept/${s.ids.one}:new-one.txt`), 'new file of one\n', 'the work is kept on its branch');
  // the pieces by themselves
  const { gitEnv } = await import('../bin/wk-clean.mjs');
  const e = gitEnv({ HOME: '/h', PATH: '/usr/bin', ...SECRETS, ...INJECTED, GIT_CONFIG_GLOBAL: '/dev/null', GIT_INDEX_FILE: '/caller/index', GIT_CONFIG_KEY_12: 'x', GIT_CONFIG_VALUE_12: 'y' }, { GIT_INDEX_FILE: '/own/index' });
  assert.deepEqual(e, { HOME: '/h', PATH: '/usr/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', GIT_OPTIONAL_LOCKS: '0', GIT_INDEX_FILE: '/own/index' });
  const src = fs.readFileSync(BIN, 'utf8').replace(/^\s*\/\/.*$/gm, '');
  assert.match(src, /execFileSync\(DU_BIN, \['-sk', folder\], \{[^}]*\benv: SYSTEM_ENV\b[^}]*\}/); assert.ok(!/execFileSync\('du'/.test(src));
});

test('usage: unknown arguments are refused (exit 2); --help prints the usage', () => {
  const s = sandbox();
  const r = s.run('--force');
  assert.equal(r.status, 2, said(r));
  assert.match(r.stderr, /unknown argument --force/);
  const h = s.run('--help');
  assert.equal(h.status, 0, said(h));
  assert.match(h.stdout, /usage: wk-clean \[--apply\] \[--json\]/);
});
