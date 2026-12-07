// P2-295 queue core: the merge policy (auto, review with its fallback, ask), wk-task undo and automerge, the in-flight limit
// (exit 7), three tries, the daily cap off and on, regular work before upkeep, the upkeep allowance and the check-in file.
// Every test builds its own world: a temp HOME and WK_HOME and a temp git repository. Nothing touches the real ~/.wk.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wk-q295-'));
  const home = path.join(base, 'home'), wk = path.join(home, '.wk'), repo = path.join(base, 'repo'), proj = path.join(base, 'proj');
  for (const d of [home, repo, proj]) fs.mkdirSync(d, { recursive: true });
  const gitcfg = path.join(base, 'gitconfig');
  fs.writeFileSync(gitcfg, '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n');
  const env = { ...process.env, HOME: home, WK_HOME: wk, CLAUDE_PROJECT_DIR: proj, GIT_CONFIG_GLOBAL: gitcfg, GIT_CONFIG_NOSYSTEM: '1' };
  for (const k of ['WK_ORCHESTRATION', 'CLAUDE_PLUGIN_ROOT', 'WK_LANE', 'WK_QUARANTINE', 'WK_POLICY_SHA256']) delete env[k];
  if (config) env.CLAUDE_PLUGIN_ROOT = pluginRoot(base, config);
  const g = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', env }).trim();
  g(repo, 'init', '-q');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  fs.mkdirSync(path.join(repo, 'src')); fs.writeFileSync(path.join(repo, 'src', 'app.js'), 'export const x = 1;\n');
  g(repo, 'add', '-A'); g(repo, 'commit', '-q', '-m', 'init');
  const task = args => spawnSync(process.execPath, [BIN('wk-task.mjs'), ...args], { cwd: proj, env, encoding: 'utf8', input: '' });
  const add = (title, more = []) => { const r = task(['add', '--repo', repo, '--title', title, '--text', `Do: ${title}`, '--from', 'owner', ...more]); assert.equal(r.status, 0, r.stderr); const id = r.stdout.trim(); assert.match(id, TASK_ID); return id; };
  const meta = id => JSON.parse(fs.readFileSync(path.join(wk, 'tasks', id, 'meta.json'), 'utf8'));
  const setMeta = (id, f) => { const p = path.join(wk, 'tasks', id, 'meta.json'); const m = meta(id); f(m); fs.writeFileSync(p, JSON.stringify(m, null, 2)); };
  const lines = f => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
  const suggestions = () => lines(path.join(wk, 'suggestions.jsonl')).filter(s => s.title);
  const crossings = id => lines(path.join(wk, 'bridge', 'crossings.jsonl')).filter(c => c.id === id).map(c => c.event);
  const take = (more = []) => { const r = task(['take', '--json', ...more]); assert.equal(r.status, 0, r.stdout + r.stderr); return JSON.parse(r.stdout); };
  const commitInRepo = (file, text, msg = `change ${file}`) => { fs.writeFileSync(path.join(repo, file), text); g(repo, 'add', '--', file); g(repo, 'commit', '-q', '-m', msg); };
  return { base, home, wk, repo, proj, env, g, task, add, meta, setMeta, lines, suggestions, crossings, take, commitInRepo, wt: id => path.join(wk, 'worktrees', id) };
}
const out = r => `${r.stdout}${r.stderr}`;

test.after(() => assert.equal(fs.existsSync(realKill), realKillBefore, 'the real kill switch was not touched'));

test('1 auto: HEAD still at the base, done merges by itself, with a suggestion carrying the undo line and a crossing "merged"', () => {
  const w = world();
  const id = w.add('Change the a file', ['--allow', 'a.txt', '--test', 'true']);
  const m = w.take();
  const base = w.g(w.repo, 'rev-parse', 'HEAD'); assert.equal(m.base, base);
  fs.writeFileSync(path.join(m.worktree, 'a.txt'), 'two\n');
  const r = w.task(['done', id, '--note', 'changed a']);
  assert.equal(r.status, 0, out(r)); assert.match(r.stdout, /Merged .* Nothing was pushed\. To undo it: wk-task undo/);
  const after = w.meta(id);
  assert.equal(after.status, 'merged'); assert.equal(after.merged_by, 'auto'); assert.equal(after.merge_policy_used, 'auto');
  assert.match(after.merge_commit, /^[0-9a-f]{40}$/); assert.equal(after.merge_commit, w.g(w.repo, 'rev-parse', 'HEAD'));
  assert.equal(fs.readFileSync(path.join(w.repo, 'a.txt'), 'utf8'), 'two\n');
  assert.equal(fs.existsSync(w.wt(id)), false, 'the worktree is removed');
  const s = w.suggestions().find(x => x.title.startsWith('Watchkeeper merged'));
  assert.ok(s, 'a suggestion tells about the automatic merge'); assert.match(s.detail, new RegExp(`To undo it: wk-task undo ${id}`)); assert.match(s.detail, /merge policy auto/);
  assert.ok(w.crossings(id).includes('merged'), w.crossings(id).join(','));
  assert.equal(w.suggestions().some(x => /Merge it\?/.test(x.title)), false, 'no owner card under auto');
});

test('2 auto: HEAD moved, the change is merged and tested in a verify worktree first, then merged', () => {
  const w = world();
  const id = w.add('Change the app', ['--allow', 'src/**', '--test', 'true']);
  const m = w.take();
  fs.writeFileSync(path.join(m.worktree, 'src', 'app.js'), 'export const x = 2;\n');
  w.commitInRepo('b.txt', 'owner work\n');
  const head = w.g(w.repo, 'rev-parse', 'HEAD'); assert.notEqual(head, m.base);
  const r = w.task(['done', id]);
  assert.equal(r.status, 0, out(r));
  const after = w.meta(id); assert.equal(after.status, 'merged');
  assert.equal(w.g(w.repo, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').length, 3, 'a merge commit with two parents');
  assert.equal(fs.readFileSync(path.join(w.repo, 'src', 'app.js'), 'utf8'), 'export const x = 2;\n');
  assert.equal(fs.readFileSync(path.join(w.repo, 'b.txt'), 'utf8'), 'owner work\n');
  assert.equal(fs.existsSync(path.join(w.wk, 'worktrees', `${id}.verify`)), false, 'the verify worktree is always removed');
  assert.equal(w.g(w.repo, 'worktree', 'list').split('\n').length, 1, 'only the main worktree is left');
});

test('3 auto: HEAD moved and the merged tree fails its test, so the task is requeued with a note', () => {
  const w = world();
  const id = w.add('Change the app again', ['--allow', 'src/**', '--test', 'test ! -e b.txt']);
  const m = w.take();
  fs.writeFileSync(path.join(m.worktree, 'src', 'app.js'), 'export const x = 3;\n');
  w.commitInRepo('b.txt', 'this breaks the test\n');
  const head = w.g(w.repo, 'rev-parse', 'HEAD');
  const r = w.task(['done', id]);
  assert.equal(r.status, 0, out(r)); assert.match(r.stdout, /Not merged: the test exited 1 on your branch with the change merged/);
  const after = w.meta(id);
  assert.equal(after.status, 'queued'); assert.equal(after.attempt, 2); assert.equal(after.requeue_count, 1);
  assert.match(after.requeue_note, /the test exited 1 on your branch with the change merged/);
  assert.equal(w.g(w.repo, 'rev-parse', 'HEAD'), head, 'nothing was merged');
  assert.ok(fs.existsSync(path.join(w.wk, 'tasks', id, 'change.attempt1.diff')), 'the earlier change is kept');
  assert.equal(fs.existsSync(path.join(w.wk, 'worktrees', `${id}.verify`)), false);
});

test('4 auto: a conflict requeues the task; at the requeue cap of 3 it ends failed', () => {
  const w = world();
  const id = w.add('Rewrite the a file', ['--allow', 'a.txt', '--test', 'true']);
  let m = w.take();
  fs.writeFileSync(path.join(m.worktree, 'a.txt'), 'gemini\n');
  w.commitInRepo('a.txt', 'owner\n');
  const head = w.g(w.repo, 'rev-parse', 'HEAD');
  let r = w.task(['done', id]);
  assert.equal(r.status, 0, out(r)); assert.match(r.stdout, /conflicts with your branch/);
  assert.equal(w.meta(id).status, 'queued'); assert.equal(w.meta(id).requeue_count, 1);
  assert.equal(w.g(w.repo, 'rev-parse', 'HEAD'), head); assert.equal(fs.readFileSync(path.join(w.repo, 'a.txt'), 'utf8'), 'owner\n');
  assert.equal(w.g(w.repo, 'status', '--porcelain'), '', 'the repository is left clean');
  // the task has been requeued three times already: the next conflict ends it
  m = w.take(); assert.equal(m.attempt, 2);
  w.setMeta(id, x => { x.requeue_count = 3; });
  fs.writeFileSync(path.join(m.worktree, 'a.txt'), 'gemini again\n');
  w.commitInRepo('a.txt', 'owner again\n');   // attempt 2 starts from the new HEAD, so it needs a fresh clash
  r = w.task(['done', id, '--attempt', '2']);
  assert.equal(r.status, 1, out(r)); assert.match(out(r), /requeued 3 times, so it ends failed/);
  assert.equal(w.meta(id).status, 'failed');
  assert.ok(w.suggestions().some(s => /could not merge/.test(s.title)), 'the owner is told');
});

test('5 auto: uncommitted changes in the repository set merge_wait (exit 0); a later automerge merges it', () => {
  const w = world();
  const id = w.add('Edit a', ['--allow', 'a.txt', '--test', 'true']);
  const m = w.take();
  fs.writeFileSync(path.join(m.worktree, 'a.txt'), 'from gemini\n');
  fs.writeFileSync(path.join(w.repo, 'a.txt'), 'owner typing\n');   // not committed
  let r = w.task(['done', id]);
  assert.equal(r.status, 0, out(r)); assert.match(r.stdout, /Verified, not merged yet: your repository has uncommitted changes to a\.txt/);
  let after = w.meta(id); assert.equal(after.status, 'verified'); assert.equal(after.merge_wait.reason, 'dirty');
  assert.equal(fs.readFileSync(path.join(w.repo, 'a.txt'), 'utf8'), 'owner typing\n', 'the owner\'s work is untouched');
  r = w.task(['automerge', '--all']); assert.equal(r.status, 0, out(r)); assert.match(r.stdout, /waiting/);
  w.g(w.repo, 'checkout', '--', 'a.txt');
  r = w.task(['automerge', '--all', '--json']); assert.equal(r.status, 0, out(r));
  assert.deepEqual(JSON.parse(r.stdout).map(x => [x.id, x.action]), [[id, 'merged']]);
  after = w.meta(id); assert.equal(after.status, 'merged'); assert.equal('merge_wait' in after, false);
  assert.equal(fs.readFileSync(path.join(w.repo, 'a.txt'), 'utf8'), 'from gemini\n');
});

test('5b auto: a merge in progress (MERGE_HEAD) also waits', () => {
  const w = world();
  const id = w.add('Edit app', ['--allow', 'src/**', '--test', 'true']);
  const m = w.take();
  fs.writeFileSync(path.join(m.worktree, 'src', 'app.js'), 'export const x = 9;\n');
  const head = w.g(w.repo, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(w.repo, '.git', 'MERGE_HEAD'), `${head}\n`);
  const r = w.task(['done', id]);
  assert.equal(r.status, 0, out(r)); assert.equal(w.meta(id).status, 'verified'); assert.equal(w.meta(id).merge_wait.reason, 'merge-in-progress');
});

test('6 review: no test means review; a crossing "review" and review_at; automerge waits, then merges after 24 h (injected clock)', async () => {
  const w = world();
  const id = w.add('Edit a without a test', ['--allow', 'a.txt']);
  const m = w.take();
  fs.writeFileSync(path.join(m.worktree, 'a.txt'), 'reviewed\n');
  let r = w.task(['done', id]);
  assert.equal(r.status, 0, out(r)); assert.match(r.stdout, /Claude reviews it; Watchkeeper merges it by itself after 24 h/);
  const v = w.meta(id); assert.equal(v.status, 'verified'); assert.equal(v.merge_policy_used, 'review'); assert.ok(Date.parse(v.review_at));
  assert.ok(w.crossings(id).includes('review'));
  r = w.task(['automerge', '--all', '--json']); assert.equal(r.status, 0, out(r));
  assert.match(JSON.parse(r.stdout)[0].why, /Claude reviews it first \(until /);
  // in-process, with the clock moved on
  const keep = {}; for (const k of ['HOME', 'WK_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'CLAUDE_PLUGIN_ROOT', 'CLAUDE_PROJECT_DIR']) keep[k] = process.env[k];
  try {
    for (const k of Object.keys(keep)) { if (w.env[k] === undefined) delete process.env[k]; else process.env[k] = w.env[k]; }
    const { automergeCmd } = await import(BIN('wk-task.mjs'));
    const at = Date.parse(v.review_at);
    let a = automergeCmd({}, new Date(at + 23 * 3600e3));
    assert.equal(a.results[0].action, 'skip'); assert.equal(w.meta(id).status, 'verified');
    a = automergeCmd({}, new Date(at + 24 * 3600e3 + 60e3));
    assert.equal(a.results[0].action, 'merged', JSON.stringify(a.results)); assert.equal(a.code, 0);
  } finally { for (const [k, x] of Object.entries(keep)) { if (x === undefined) delete process.env[k]; else process.env[k] = x; } }
  const after = w.meta(id); assert.equal(after.status, 'merged'); assert.equal(after.merged_by, 'review-fallback');
  assert.ok(w.suggestions().some(s => s.title.startsWith('Watchkeeper merged') && /did not review it within 24 h/.test(s.detail)));
  assert.equal(fs.readFileSync(path.join(w.repo, 'a.txt'), 'utf8'), 'reviewed\n');
});

test('7 ask: the exact "Merge it?" card, and automerge never merges it', () => {
  const w = world();
  const id = w.add('Edit a, owner decides', ['--allow', 'a.txt', '--test', 'true', '--merge', 'ask']);
  const m = w.take();
  fs.writeFileSync(path.join(m.worktree, 'a.txt'), 'ask me\n');
  const r = w.task(['done', id]);
  assert.equal(r.status, 0, out(r)); assert.match(r.stdout, /The owner sees it in the W panel as suggestion S-/);
  const card = w.suggestions().find(s => s.action && s.action.type === 'task-merge');
  assert.ok(card); assert.equal(card.title, 'Gemini finished "Edit a, owner decides". Tests pass. Merge it?'); assert.equal(card.action.ref, id);
  assert.equal(w.meta(id).merge_policy_used, 'ask');
  const a = w.task(['automerge', '--all', '--json']); assert.equal(a.status, 0);
  assert.match(JSON.parse(a.stdout)[0].why, /the owner decides \(merge policy ask\)/);
  assert.equal(w.meta(id).status, 'verified'); assert.equal(fs.readFileSync(path.join(w.repo, 'a.txt'), 'utf8'), 'one\n');
  const mg = w.task(['merge', id]); assert.equal(mg.status, 0, out(mg)); assert.equal(w.meta(id).status, 'merged');
});

test('8 undo: reverts an automatic merge (a plain and a merge commit), never twice, and works with the Stop switch on', () => {
  const w = world();
  const id = w.add('Edit a to undo', ['--allow', 'a.txt', '--test', 'true']);
  let m = w.take(); fs.writeFileSync(path.join(m.worktree, 'a.txt'), 'merged\n');
  assert.equal(w.task(['done', id]).status, 0); assert.equal(w.meta(id).status, 'merged');
  fs.writeFileSync(path.join(w.wk, 'KILL'), '');
  let r = w.task(['undo', id]);
  assert.equal(r.status, 0, out(r)); assert.match(r.stdout, /Undid .*git revert made [0-9a-f]{12}.*Nothing was pushed/);
  fs.rmSync(path.join(w.wk, 'KILL'));
  assert.equal(fs.readFileSync(path.join(w.repo, 'a.txt'), 'utf8'), 'one\n');
  const u = w.meta(id); assert.ok(u.undone_at); assert.equal(u.undo_commit, w.g(w.repo, 'rev-parse', 'HEAD'));
  assert.ok(w.crossings(id).includes('undone'));
  r = w.task(['undo', id]); assert.equal(r.status, 1); assert.match(r.stderr, /already undone/);
  // a merge commit (HEAD had moved) is reverted with -m 1
  const id2 = w.add('Edit app to undo', ['--allow', 'src/**', '--test', 'true']);
  m = w.take(); fs.writeFileSync(path.join(m.worktree, 'src', 'app.js'), 'export const x = 5;\n');
  w.commitInRepo('c.txt', 'owner\n');
  assert.equal(w.task(['done', id2]).status, 0); assert.equal(w.meta(id2).status, 'merged');
  r = w.task(['undo', id2]); assert.equal(r.status, 0, out(r));
  assert.equal(fs.readFileSync(path.join(w.repo, 'src', 'app.js'), 'utf8'), 'export const x = 1;\n');
  assert.equal(fs.readFileSync(path.join(w.repo, 'c.txt'), 'utf8'), 'owner\n', 'the owner\'s own commit stays');
  // only a merged task can be undone
  const id3 = w.add('Still queued'); r = w.task(['undo', id3]); assert.equal(r.status, 1); assert.match(r.stderr, /only a merged task can be undone/);
});

test('9 the Stop switch stops automerge (exit 3); afterwards it cleans .verify leftovers and merges', () => {
  const w = world();
  const id = w.add('Edit a, dirty first', ['--allow', 'a.txt', '--test', 'true']);
  const m = w.take(); fs.writeFileSync(path.join(m.worktree, 'a.txt'), 'later\n');
  fs.writeFileSync(path.join(w.repo, 'a.txt'), 'dirty\n');
  assert.equal(w.task(['done', id]).status, 0); assert.equal(w.meta(id).status, 'verified');
  w.g(w.repo, 'checkout', '--', 'a.txt');
  const left = path.join(w.wk, 'worktrees', `${id}.verify`); fs.mkdirSync(left, { recursive: true }); fs.writeFileSync(path.join(left, 'x'), 'x');
  fs.writeFileSync(path.join(w.wk, 'KILL'), '');
  let r = w.task(['automerge', '--all']);
  assert.equal(r.status, 3, out(r)); assert.equal(w.meta(id).status, 'verified'); assert.equal(fs.readFileSync(path.join(w.repo, 'a.txt'), 'utf8'), 'one\n');
  fs.rmSync(path.join(w.wk, 'KILL'));
  r = w.task(['automerge', '--all']);
  assert.equal(r.status, 0, out(r)); assert.equal(w.meta(id).status, 'merged');
  assert.equal(fs.existsSync(left), false, 'the leftover verify folder is removed');
});

test('10 in flight: a fourth take exits 7 at max_in_flight 3; a run with a task in flight exits 7 too', () => {
  const w = world();
  const ids = [1, 2, 3, 4].map(n => w.add(`Task ${n}`));
  for (let i = 0; i < 3; i++) w.take();
  let r = w.task(['take']);
  assert.equal(r.status, 7, out(r)); assert.match(r.stdout, /3 tasks are in flight \(config max_in_flight 3\)/); assert.match(r.stdout, /Finish it first with: .* done /);
  assert.equal(w.meta(ids[3]).status, 'queued');
  // finishing one opens the slot
  assert.equal(w.task(['done', ids[0]]).status, 0); assert.equal(w.meta(ids[0]).status, 'no-change');
  assert.equal(w.take().id, ids[3]);
  // a run works one task at a time
  const v = world(); const a = v.add('Run task one'); v.add('Run task two');
  const first = v.take(['--run', 'new']); assert.equal(first.id, a);
  r = v.task(['take', '--run', first.run.id]);
  assert.equal(r.status, 7, out(r)); assert.match(r.stdout, new RegExp(`Run ${first.run.id} still has a task in flight: ${a}`));
});

test('11 three tries: the first two failed dones keep the task taken ("try N of 3"); the third ends it', () => {
  const w = world();
  const id = w.add('Fix a, test fails', ['--allow', 'a.txt', '--test', 'false']);
  const m = w.take(); fs.writeFileSync(path.join(m.worktree, 'a.txt'), 'broken\n');
  for (const n of [1, 2]) {
    const r = w.task(['done', id]);
    assert.equal(r.status, 1, out(r)); assert.match(out(r), new RegExp(`try ${n} of 3`));
    const x = w.meta(id); assert.equal(x.status, 'taken'); assert.equal(x.done_tries, n);
    assert.ok(fs.existsSync(m.worktree), 'the worktree stays for the next try');
  }
  assert.equal(w.suggestions().length, 0, 'no card before the third try');
  const r = w.task(['done', id]);
  assert.equal(r.status, 1, out(r)); assert.equal(w.meta(id).status, 'failed');
  assert.ok(w.suggestions().some(s => /failed its test/.test(s.title)));
});

test('12 caps: 6 a day by default (P2-302), 0 means none (more than 12 tasks a day), and a set cap counts tasks taken today that are not queued', () => {
  const six = world({ max_in_flight: 0 });
  for (let i = 0; i < 7; i++) six.add(`Default ${i}`);
  for (let i = 0; i < 6; i++) { const r = six.task(['take']); assert.equal(r.status, 0, `default take ${i}: ${out(r)}`); }
  const seventh = six.task(['take']); assert.equal(seventh.status, 4, out(seventh)); assert.match(seventh.stdout, /Today's cap of 6 tasks is reached/);
  const w = world({ max_in_flight: 0, max_tasks_per_day: 0 });
  for (let i = 0; i < 14; i++) w.add(`Many ${i}`);
  for (let i = 0; i < 14; i++) { const r = w.task(['take']); assert.equal(r.status, 0, `take ${i}: ${out(r)}`); }
  const c = world({ max_tasks_per_day: 2 });
  const [a, b] = [c.add('Capped a'), c.add('Capped b')]; c.add('Capped c');   // ids made in one second sort by their slug
  assert.equal(c.take().id, a); assert.equal(c.task(['done', a]).status, 0);
  // a task put back in the queue does not count
  c.setMeta(b, x => { x.taken_at = new Date().toISOString(); });
  assert.equal(c.take().id, b); assert.equal(c.task(['done', b]).status, 0);
  const r = c.task(['take']);
  assert.equal(r.status, 4, out(r)); assert.match(r.stdout, /Today's cap of 2 tasks is reached/);
  const d = world({ max_tasks_per_day: 1 }); const q = d.add('Queued with a taken_at');
  d.setMeta(q, x => { x.taken_at = new Date().toISOString(); });   // queued again (e.g. requeued): not counted
  assert.equal(d.take().id, q);
});

test('13 regular work before upkeep, whatever the order in the queue', () => {
  const w = world();
  const up = w.add('Tidy the logs', ['--class', 'upkeep']);
  const reg = w.add('Build the feature');
  assert.equal(w.take().id, reg, 'regular first');
  assert.equal(w.task(['done', reg]).status, 0);
  assert.equal(w.take().id, up, 'then upkeep while its allowance lasts');
});

test('14 the upkeep allowance: once used, upkeep is not handed out (exit 5) and the inbox hides it', async () => {
  const w = world({ upkeep: { max_week_share: 0, week_minutes: 5040 } });
  w.add('Tidy the logs', ['--class', 'upkeep']);
  let r = w.task(['take']);
  assert.equal(r.status, 5, out(r)); assert.match(r.stdout, /this week's upkeep time is used \(0 of 0 min\); 1 upkeep task waits for next week/);
  r = w.task(['inbox', '--brief']); assert.equal(r.status, 0); assert.equal(r.stdout.trim(), '0 waiting');
  const reg = w.add('Regular one');
  r = w.task(['inbox', '--brief']); assert.match(r.stdout, /^1 waiting/); assert.match(r.stdout, /Regular one/); assert.doesNotMatch(r.stdout, /Tidy the logs/);
  assert.equal(w.take().id, reg);
  // the counting itself, with an injected clock: the week starts Monday 00:00 local time; time before it does not count
  const { upkeepUsedMin, upkeepAllowance, weekStart } = await import(BIN('wk-task.mjs'));
  const now = new Date(2026, 10, 25, 12, 0, 0);   // Wednesday 25 Nov 2026, noon
  assert.equal(weekStart(now).getTime(), new Date(2026, 10, 23, 0, 0, 0).getTime());
  const t = (h0, h1, extra = {}) => ({ class: 'upkeep', status: 'done', taken_at: new Date(now.getTime() - h0 * 3600e3).toISOString(), done_at: new Date(now.getTime() - h1 * 3600e3).toISOString(), ...extra });
  assert.equal(upkeepUsedMin([t(2, 1), t(3, 2.5, { class: 'regular' })], now), 60, 'regular time is not upkeep');
  assert.equal(upkeepUsedMin([t(100, 59)], now), 60, 'only the part since Monday 00:00 counts');
  assert.equal(upkeepUsedMin([{ class: 'upkeep', status: 'taken', taken_at: new Date(now.getTime() - 30 * 60e3).toISOString() }], now), 30, 'a task in flight counts until now');
  assert.equal(upkeepAllowance({ upkeep: { max_week_share: 0.1, week_minutes: 5040 } }), 504);
});

test('15 the check-in file: inbox --brief and every take write bridge/automation-last', () => {
  const w = world();
  const f = path.join(w.wk, 'bridge', 'automation-last');
  let r = w.task(['inbox']); assert.equal(r.status, 0); assert.equal(fs.existsSync(f), false, 'plain inbox does not check in');
  r = w.task(['inbox', '--brief']); assert.equal(r.status, 0);
  let c = JSON.parse(fs.readFileSync(f, 'utf8')); assert.equal(c.command, 'inbox'); assert.equal(c.run, null); assert.ok(Math.abs(Date.parse(c.time) - Date.now()) < 60e3);
  r = w.task(['take']); assert.equal(r.status, 5, 'nothing queued');
  c = JSON.parse(fs.readFileSync(f, 'utf8')); assert.equal(c.command, 'take', 'a take checks in whatever it answers');
  w.add('Run one'); const first = w.take(['--run', 'new']);
  c = JSON.parse(fs.readFileSync(f, 'utf8')); assert.equal(c.command, 'take'); assert.equal(c.run, first.run.id);
  assert.equal((fs.statSync(f).mode & 0o777).toString(8), '600');
});

test('16 auto: a merge nobody watches lands only on the branch the task started from; another branch or no branch waits', () => {
  const w = world();
  const id = w.add('Edit a on main', ['--allow', 'a.txt', '--test', 'true']);
  const m = w.take();
  assert.equal(w.meta(id).base_branch, 'main');
  w.g(w.repo, 'checkout', '-q', '-b', 'side');   // the owner moved to another branch that holds the task's start
  fs.writeFileSync(path.join(m.worktree, 'a.txt'), 'from gemini\n');
  let r = w.task(['done', id]);
  assert.equal(r.status, 0, out(r)); assert.match(r.stdout, /Verified, not merged yet: your repository is on the branch "side", and Gemini started this task on "main"/);
  let after = w.meta(id); assert.equal(after.status, 'verified'); assert.equal(after.merge_wait.reason, 'other branch');
  assert.equal(w.g(w.repo, 'rev-parse', 'side'), m.base, 'nothing landed on the other branch');
  w.g(w.repo, 'checkout', '-q', '--detach', 'main');   // on no branch at all
  r = w.task(['automerge', '--all', '--json']); assert.equal(r.status, 0, out(r));
  assert.deepEqual(JSON.parse(r.stdout).map(x => [x.id, x.action]), [[id, 'waiting']]);
  assert.equal(w.meta(id).merge_wait.reason, 'no branch'); assert.equal(w.g(w.repo, 'rev-parse', 'HEAD'), m.base, 'nothing landed on the detached HEAD');
  w.g(w.repo, 'checkout', '-q', 'main');
  r = w.task(['automerge', '--all', '--json']); assert.equal(r.status, 0, out(r));
  assert.deepEqual(JSON.parse(r.stdout).map(x => [x.id, x.action]), [[id, 'merged']]);
  after = w.meta(id); assert.equal(after.status, 'merged'); assert.equal(after.merged_into, 'main'); assert.equal('merge_wait' in after, false);
  assert.equal(fs.readFileSync(path.join(w.repo, 'a.txt'), 'utf8'), 'from gemini\n');
  assert.equal(w.g(w.repo, 'rev-parse', 'side'), m.base, 'the other branch never got it');
  assert.match(w.suggestions().find(x => x.title.startsWith('Watchkeeper merged')).detail, /, branch main\. Commit: [0-9a-f]{12}\./);
});

test('17 the owner\'s own merge keeps no branch limit, and records who merged, where and which commit', () => {
  const w = world();
  const id = w.add('Edit a by hand', ['--allow', 'a.txt', '--test', 'true', '--merge', 'ask']);
  const m = w.take(); fs.writeFileSync(path.join(m.worktree, 'a.txt'), 'by hand\n');
  assert.equal(w.task(['done', id]).status, 0); assert.equal(w.meta(id).status, 'verified');
  w.g(w.repo, 'checkout', '-q', '-b', 'side');
  let r = w.task(['automerge', '--all', '--json']); assert.equal(r.status, 0, out(r));
  assert.deepEqual(JSON.parse(r.stdout).map(x => [x.id, x.action]), [[id, 'skip']], 'policy ask: never merged by itself');
  r = w.task(['merge', id]); assert.equal(r.status, 0, out(r));
  const after = w.meta(id); assert.equal(after.status, 'merged'); assert.equal(after.merged_by, 'manual'); assert.equal(after.merged_into, 'side');
  assert.equal(after.merge_commit, after.commit, 'a fast-forward: the task\'s own commit'); assert.ok(Math.abs(Date.parse(after.merged_at) - Date.now()) < 60e3);
  assert.equal(fs.readFileSync(path.join(w.repo, 'a.txt'), 'utf8'), 'by hand\n');
  r = w.task(['undo', id]); assert.equal(r.status, 0, out(r)); assert.equal(fs.readFileSync(path.join(w.repo, 'a.txt'), 'utf8'), 'one\n');
});

test('18 auto: a change that is already in the branch is recorded and not merged again; undo then reverts only the task\'s change', () => {
  const w = world();
  const id = w.add('Edit a, merged by hand', ['--allow', 'a.txt', '--test', 'true']);
  const m = w.take(); fs.writeFileSync(path.join(m.worktree, 'a.txt'), 'from gemini\n');
  fs.writeFileSync(path.join(w.repo, 'a.txt'), 'owner typing\n');   // so done verifies and waits
  assert.equal(w.task(['done', id]).status, 0); assert.equal(w.meta(id).merge_wait.reason, 'dirty');
  w.g(w.repo, 'checkout', '--', 'a.txt');
  const commit = w.meta(id).commit;
  w.commitInRepo('c.txt', 'before\n');
  w.g(w.repo, 'merge', '-q', '--no-edit', commit);   // somebody merged it by hand (git made a merge commit) …
  w.commitInRepo('d.txt', 'owner, later\n');         // … and work went on
  const head = w.g(w.repo, 'rev-parse', 'HEAD');
  const r = w.task(['automerge', '--all', '--json']); assert.equal(r.status, 0, out(r));
  assert.deepEqual(JSON.parse(r.stdout).map(x => [x.id, x.action]), [[id, 'merged']]);
  const after = w.meta(id); assert.equal(after.status, 'merged'); assert.equal(after.merged_by, 'found'); assert.equal(after.merged_into, 'main');
  assert.equal(after.merge_commit, commit, 'never the owner\'s later commit'); assert.equal(w.g(w.repo, 'rev-parse', 'HEAD'), head, 'nothing new was merged');
  assert.ok(w.suggestions().some(x => /already merged/.test(x.title) && new RegExp(`To undo it: wk-task undo ${id}`).test(x.detail)));
  const u = w.task(['undo', id]); assert.equal(u.status, 0, out(u));
  assert.equal(fs.readFileSync(path.join(w.repo, 'a.txt'), 'utf8'), 'one\n', 'the task\'s change is undone');
  assert.equal(fs.readFileSync(path.join(w.repo, 'd.txt'), 'utf8'), 'owner, later\n', 'the owner\'s later commit stays');
  assert.equal(fs.readFileSync(path.join(w.repo, 'c.txt'), 'utf8'), 'before\n');
});

test('19 undo checks the record against git: a commit that is not this task\'s merge is never reverted', () => {
  const w = world();
  const id = w.add('Edit a', ['--allow', 'a.txt', '--test', 'true']);
  const m = w.take(); fs.writeFileSync(path.join(m.worktree, 'a.txt'), 'from gemini\n');
  assert.equal(w.task(['done', id]).status, 0); assert.equal(w.meta(id).status, 'merged');
  w.commitInRepo('c.txt', 'owner\n'); const foreign = w.g(w.repo, 'rev-parse', 'HEAD');
  w.setMeta(id, x => { x.merge_commit = foreign; });   // meta.json is a plain file: a wrong record must not steer the undo
  const r = w.task(['undo', id]); assert.equal(r.status, 0, out(r));
  assert.equal(fs.readFileSync(path.join(w.repo, 'a.txt'), 'utf8'), 'one\n', 'the task\'s own change is undone');
  assert.equal(fs.readFileSync(path.join(w.repo, 'c.txt'), 'utf8'), 'owner\n', 'the other commit stays');
});
