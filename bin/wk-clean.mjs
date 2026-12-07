#!/usr/bin/env node
// wk-clean (P2-305 R6): removes the worktree folders of closed Watchkeeper tasks, which otherwise stay on disk for good
// (6.5 GB in 10 folders on 6 Dec). A dry run by default: it lists the folders it would remove, with sizes, and the
// folders it leaves alone, with the reason. Nothing changes until --apply.
//   node bin/wk-clean.mjs            the list
//   node bin/wk-clean.mjs --apply    removes the folders on the list
//   add --json for the same as JSON
// A folder is removed only when all of these hold: it is a real folder (never a link) directly inside $WK_HOME/worktrees,
// named after a task (<id> or <id>.a<n>); the task is closed (merged, discarded, failed, out-of-scope or conflict), not on
// hold and not busy; nothing happened to the task or the folder for 7 days; and git lists the folder as a worktree of the
// task's repository. Anything else, an open task's folder above all, is never touched.
// --apply first keeps each folder's work: its tracked and untracked files (not ignored ones, such as installed
// dependencies) are committed on top of its HEAD, through a temporary index (the folder's own index is not changed), to a
// new branch wk-kept/<folder>, or the folder's own branch when it is on one with nothing uncommitted. Then it runs
// git worktree remove. No branch is deleted or moved. Each removal prints its undo line,
// git -C <repo> worktree add <path> <branch>, which is also written to $WK_HOME/backups/wk-clean-<stamp>.txt.
// Exit: 0 done, 1 a folder could not be removed, 2 bad input, 3 the kill switch is on (--apply only).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { gates, killOn, helperEnv, SYSTEM_ENV, DU_BIN } from './lib.mjs';
import { wkHome, worktreesDir, tasksDir, readTask, ensureDir } from './gemini-lib.mjs';
import { withTaskLock, holdWords } from './wk-task.mjs';
import { holdOf } from './wk-bridge.mjs';

export const CLOSED = ['merged', 'discarded', 'failed', 'out-of-scope', 'conflict'];
const OPEN = ['queued', 'taken', 'verified'];
export const MIN_DAYS = 7;
const DAY = 24 * 3600e3, LOCK_FRESH_MS = 15 * 60e3;
const NAME = /^(\d{8}-\d{6}-[a-z0-9-]{1,40})(?:\.a([1-9]\d{0,3}))?$/;   // <id> or <id>.a<n>, as wk-task names them
// More untracked bytes than this and the folder is left alone: keeping them would put them into the repository.
const untrackedMax = () => { const n = Number(process.env.WK_CLEAN_UNTRACKED_MAX_BYTES); return process.env.WK_CLEAN_UNTRACKED_MAX_BYTES && Number.isFinite(n) && n >= 0 ? n : 100 * 1024 * 1024; };
const WHO = { GIT_AUTHOR_NAME: 'Watchkeeper wk-clean', GIT_AUTHOR_EMAIL: 'wk-clean@watchkeeper.invalid', GIT_COMMITTER_NAME: 'Watchkeeper wk-clean', GIT_COMMITTER_EMAIL: 'wk-clean@watchkeeper.invalid' };

class Stop extends Error { constructor(code, msg) { super(msg); this.code = code; } }

// git with argument arrays, no hooks, no prompts, no network; a caller's GIT_DIR and the like never steer it.
// Its environment (P2-305, the merge's security pass): it runs no network step and calls no model, so it gets the helpers'
// environment (helperEnv in lib.mjs: no login, key, token or agent socket). Settings put into git through the environment
// (GIT_CONFIG_COUNT with its KEY_n and VALUE_n pairs, GIT_CONFIG_PARAMETERS) are left out whole: a value there can be a
// login header, and half a pair stops git. GIT_CONFIG_GLOBAL and GIT_CONFIG_NOSYSTEM stay: they only name which files
// are read. git itself is still found through PATH: /usr/bin/git on macOS is a stand-in that can ask to install the
// developer tools, and the owner's own git may live elsewhere.
const STEERS = /^(?:GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_COMMON_DIR|GIT_OBJECT_DIRECTORY|GIT_NAMESPACE|GIT_CONFIG_COUNT|GIT_CONFIG_PARAMETERS|GIT_CONFIG_(?:KEY|VALUE)_\d+)$/;
export function gitEnv(base = process.env, env = {}) {
  const e = helperEnv(base);
  for (const k of Object.keys(e)) if (STEERS.test(k)) delete e[k];
  return { ...e, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', GIT_OPTIONAL_LOCKS: '0', ...env };
}
function git(cwd, args, { env = {}, allowFail = false } = {}) {
  try {
    return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
      env: gitEnv(process.env, env) });
  } catch (e) {
    if (allowFail) return null;
    const msg = String(e.stderr || e.message || '').trim().split('\n').filter(Boolean).pop() || 'git failed';
    throw new Error(`git ${args[0]}: ${msg.slice(0, 300)}`);
  }
}
const real = p => { try { return fs.realpathSync(p); } catch { return null; } };
const q = s => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`);
export const fmtKb = kb => (kb == null ? 'size unknown' : kb < 1024 ? `${kb} KB` : kb < 1024 * 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${(kb / 1048576).toFixed(1)} GB`);
const fmtBytes = b => fmtKb(Math.ceil(b / 1024));
const ago = days => (days < 1 ? 'today' : days < 2 ? '1 day ago' : `${Math.floor(days)} days ago`);

function worktreesOf(repo) {
  const out = git(repo, ['worktree', 'list', '--porcelain'], { allowFail: true });
  if (out === null) return null;
  const list = []; let cur = null;
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) { cur = { path: line.slice(9), branch: null, locked: false }; list.push(cur); }
    else if (!cur) continue;
    else if (line.startsWith('branch ')) cur.branch = line.slice(7);
    else if (line === 'locked' || line.startsWith('locked ')) cur.locked = true;
  }
  return list;
}
const commonDir = cwd => { const d = git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { allowFail: true }); return d ? real(d.trim()) : null; };
// The newest time anything happened to the task (every *_at field) or to the folder itself (its own mtime).
function lastEventMs(m, folder) {
  const ts = Object.entries(m).filter(([k, v]) => /_at$/.test(k) && typeof v === 'string').map(([, v]) => Date.parse(v)).filter(Number.isFinite);
  try { ts.push(fs.lstatSync(folder).mtimeMs); } catch {}
  return ts.length ? Math.max(...ts) : NaN;
}
function lockBusy(id, now) {
  try { return now - fs.lstatSync(path.join(wkHome(), 'watchdog', `task_${id}.lock`)).mtimeMs < LOCK_FRESH_MS; } catch { return false; }
}
// The untracked files git would keep: their bytes, and the first other git repository inside (git lists one as "dir/").
function untracked(folder) {
  const out = git(folder, ['ls-files', '--others', '--exclude-standard', '-z'], { allowFail: true });
  if (out === null) return null;
  let bytes = 0, nested = null;
  for (const f of out.split('\0')) {
    if (!f) continue;
    if (f.endsWith('/')) { nested = nested || f; continue; }
    try { const st = fs.lstatSync(path.join(folder, f)); if (st.isFile()) bytes += st.size; } catch {}
  }
  return { bytes, nested };
}
function sizeKb(folder) {
  let out;
  // du by its absolute path, with a system PATH and the C locale alone: no du earlier on PATH, and no login or key for it
  try { out = execFileSync(DU_BIN, ['-sk', folder], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 300000, env: SYSTEM_ENV }); } catch (e) { out = String(e.stdout || ''); }
  const n = parseInt(out, 10); return Number.isFinite(n) ? n : null;
}

// One entry of $WK_HOME/worktrees: { candidate: true, ... } when --apply may remove it, else { why }.
function inspect(name, now, { lists = new Map(), locked = false } = {}) {
  const shown = path.join(worktreesDir(), name), rootReal = real(worktreesDir());
  const no = why => ({ path: shown, name, why });
  if (!rootReal || name.includes('/') || name === '.' || name === '..') return no('not inside the worktrees folder');
  const p = path.join(rootReal, name);
  let st; try { st = fs.lstatSync(p); } catch { return no('gone'); }
  if (st.isSymbolicLink()) return no('a link: never followed');
  if (!st.isDirectory()) return no('not a folder');
  if (name.endsWith('.verify')) return no('a merge-check folder: wk-task removes it itself');
  const mt = NAME.exec(name);
  if (!mt) return no('not named after a task');
  const id = mt[1], m = readTask(id);
  if (!m) return no(`no task ${id} in ${tasksDir()}`);
  const status = typeof m.status === 'string' ? m.status : 'without a status';
  if (!CLOSED.includes(status)) return no(OPEN.includes(status) ? `task ${id} is ${status}: open, never touched` : `task ${id} is ${status}: not closed (closed means ${CLOSED.join(', ')})`);
  let h = null; try { h = holdOf(id, now); } catch { h = { note: 'its hold file does not read' }; }
  if (h) return no(`task ${id} is on hold (${holdWords(h)})`);
  if (!locked && lockBusy(id, now)) return no(`task ${id} is busy: a Watchkeeper command holds its lock`);
  const last = lastEventMs(m, p);
  if (!Number.isFinite(last)) return no(`task ${id} has no time to tell its age by`);
  const days = (now - last) / DAY;
  if (days <= MIN_DAYS) return no(`task ${id} is ${status}, last changed ${ago(days)}: it waits until ${MIN_DAYS} days have passed`);
  const repo = typeof m.repo === 'string' && path.isAbsolute(m.repo) && fs.existsSync(m.repo) ? m.repo : null;
  if (!repo) return no(`the repository of task ${id} is gone: look at the folder by hand`);
  if (!lists.has(repo)) lists.set(repo, worktreesOf(repo));
  const e = (lists.get(repo) || []).find(w => real(w.path) === p);
  if (!e) return no(`git does not list it as a worktree of ${repo}: look at it by hand`);
  if (e.locked) return no('git has it locked (git worktree unlock first)');
  const cd = commonDir(p);
  if (!cd || cd !== commonDir(repo)) return no(`its git data is not that of ${repo}: look at it by hand`);
  const u = untracked(p);
  if (u === null) return no('git cannot read the folder');
  if (u.nested) return no(`it holds another git repository (${u.nested.slice(0, 80)}), which would be lost: look at it by hand`);
  if (u.bytes > untrackedMax()) return no(`${fmtBytes(u.bytes)} of untracked files would go into the repository: look at it first`);
  return { candidate: true, path: shown, gitPath: e.path, name, id, status, repo, days: Math.floor(days), branch: e.branch };
}

export function plan(now = Date.now()) {
  const root = worktreesDir(), rootReal = real(root), out = { root, candidates: [], left: [] };
  if (!rootReal) return out;
  let names = []; try { names = fs.readdirSync(rootReal).filter(n => !n.startsWith('.')).sort(); } catch { return out; }
  const lists = new Map();
  for (const n of names) {
    const r = inspect(n, now, { lists });
    if (r.candidate) out.candidates.push({ ...r, kb: sizeKb(path.join(rootReal, n)) }); else out.left.push(r);
  }
  return out;
}

// The folder's work as a commit on a branch, made through a temporary index; returns { branch, sha, made }.
function keep(c) {
  const head = git(c.path, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']).trim();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wk-clean-')), idx = path.join(tmp, 'index');
  try {
    const own = path.resolve(c.path, git(c.path, ['rev-parse', '--git-path', 'index']).trim());
    try { fs.copyFileSync(own, idx); } catch {}   // no index yet: git add builds one
    git(c.path, ['add', '-A', '--', '.'], { env: { GIT_INDEX_FILE: idx } });
    const tree = git(c.path, ['write-tree'], { env: { GIT_INDEX_FILE: idx } }).trim();
    let sha = head, made = false;
    if (tree !== git(c.path, ['rev-parse', `${head}^{tree}`]).trim()) {
      sha = git(c.path, ['commit-tree', '--no-gpg-sign', tree, '-p', head, '-m', `wk-clean: the work in ${c.name} (task ${c.id}, ${c.status}), kept before its folder was removed`], { env: WHO }).trim();
      made = true;
    }
    if (!made && typeof c.branch === 'string' && c.branch.startsWith('refs/heads/')) return { branch: c.branch.slice(11), sha, made };
    for (let i = 1; i <= 9; i++) {
      const name = i === 1 ? `wk-kept/${c.name}` : `wk-kept/${c.name}-${i}`, ref = `refs/heads/${name}`;
      const was = git(c.repo, ['rev-parse', '--verify', '-q', ref], { allowFail: true });
      if (was && was.trim() === sha) return { branch: name, sha, made };
      if (was) continue;   // a branch of that name exists: never moved, the next name is tried
      git(c.repo, ['update-ref', '-m', 'wk-clean: kept before the folder was removed', ref, sha, ''], { allowFail: true });
      const got = git(c.repo, ['rev-parse', '--verify', '-q', ref], { allowFail: true });
      if (got && got.trim() === sha) return { branch: name, sha, made };
    }
    throw new Error(`no free branch name wk-kept/${c.name} (up to -9)`);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

function removeOne(c, now) {
  const a = inspect(c.name, now, { locked: true });   // again, under the task's lock: the task may have moved since the list
  if (!a.candidate) return { ok: false, skipped: true, why: a.why };
  const k = keep(a);
  try { git(a.repo, ['worktree', 'remove', '--force', a.gitPath]); }
  catch (e) { return { ok: false, why: `${String(e.message).slice(0, 240)}; its work is also on branch ${k.branch}` }; }
  let still = true; try { fs.lstatSync(path.join(real(worktreesDir()), a.name)); } catch { still = false; }
  if (still) return { ok: false, why: `git worktree remove left the folder in place; its work is on branch ${k.branch}` };
  return { ok: true, branch: k.branch, sha: k.sha, made: k.made, undo: `git -C ${q(a.repo)} worktree add ${q(a.path)} ${q(k.branch)}` };
}

export function apply(pl, now = new Date()) {
  const res = { removed: [], failed: [], skipped: [], undo_file: null };
  const stamp = now.toISOString().replace(/\.\d+Z$/, '').replace(/[-:]/g, '').replace('T', '-');
  const file = path.join(wkHome(), 'backups', `wk-clean-${stamp}.txt`);
  const add = line => {   // appended, so a second run in the same second adds to the file and never replaces it
    if (!res.undo_file) { ensureDir(path.dirname(file)); res.undo_file = file; add(`# wk-clean --apply, ${now.toISOString()}. Each line brings one folder back, its work as a commit on the branch named.`); }
    const fd = fs.openSync(file, 'a', 0o600);
    try { fs.writeSync(fd, line + '\n'); } finally { fs.closeSync(fd); }
  };
  for (const c of pl.candidates) {
    let r;
    try { r = withTaskLock(c.id, () => { try { return removeOne(c, now.getTime()); } catch (e) { return { ok: false, why: String(e.message).slice(0, 300) }; } }, { waitMs: 0 }); }
    catch (e) { r = { ok: false, skipped: true, why: /busy/.test(String(e.message)) ? `task ${c.id} is busy: a Watchkeeper command holds its lock` : String(e.message).slice(0, 300) }; }
    if (r.ok) {
      res.removed.push({ ...c, ...r });
      add(`${r.undo}   # task ${c.id} (${c.status}), ${fmtKb(c.kb)}`);
    } else (r.skipped ? res.skipped : res.failed).push({ ...c, why: r.why });
  }
  return res;
}

function killed() {
  if (fs.existsSync(path.join(wkHome(), 'KILL'))) return true;
  let g; try { g = gates({ allowMismatch: true }); } catch (e) { throw new Stop(1, `wk-clean: the policy does not load (${String(e.message).slice(0, 120)}), so nothing is removed`); }
  return killOn(g);
}

const total = list => { const kb = list.map(c => c.kb).filter(n => n != null); return kb.length ? kb.reduce((a, b) => a + b, 0) : null; };
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
function printLeft(left) {
  if (!left.length) return;
  console.log(`Left alone (${left.length}):`);
  for (const l of left) console.log(`  ${l.name}: ${l.why}`);
}
function printPlan(pl) {
  console.log('wk-clean: a dry run; nothing was removed.');
  if (!pl.candidates.length) console.log(`Nothing to remove: no worktree folder of a closed task in ${pl.root} is older than ${MIN_DAYS} days.`);
  else {
    console.log(`Would remove ${plural(pl.candidates.length, 'worktree folder', 'worktree folders')} of closed tasks (${fmtKb(total(pl.candidates))} in all), in ${pl.root}:`);
    for (const c of pl.candidates) console.log(`  ${fmtKb(c.kb).padStart(8)}  ${c.name}  task ${c.status}, last changed ${ago(c.days)}`);
    console.log('wk-clean --apply removes them. It first keeps each folder\'s work on a branch (ignored files, such as installed dependencies, are not kept), deletes no branch and prints each undo line.');
  }
  printLeft(pl.left);
}
function printApply(pl, r) {
  if (!pl.candidates.length) console.log(`wk-clean: nothing to remove: no worktree folder of a closed task in ${pl.root} is older than ${MIN_DAYS} days.`);
  else if (!r.removed.length) console.log('wk-clean: removed nothing. No branch was deleted.');
  else console.log(`wk-clean: removed ${plural(r.removed.length, 'worktree folder', 'worktree folders')} of closed tasks (${fmtKb(total(r.removed))}). No branch was deleted.`);
  for (const c of r.removed) console.log(`  ${fmtKb(c.kb).padStart(8)}  ${c.path}  (task ${c.status}); its work is on branch ${c.branch}. Undo: ${c.undo}`);
  if (r.undo_file) console.log(`The undo lines are also in ${r.undo_file}.`);
  for (const c of r.skipped) console.log(`Not removed this time: ${c.name}: ${c.why}`);
  for (const c of r.failed) console.log(`Could not remove ${c.name}: ${c.why}`);
  printLeft(pl.left);
}

const isMain = (() => { try { return !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) {
  const args = process.argv.slice(2), usage = 'usage: wk-clean [--apply] [--json]   (without --apply: a dry run that changes nothing)';
  if (args.some(a => ['--help', '-h', 'help'].includes(a))) { console.log(usage); process.exit(0); }
  const odd = args.find(a => !['--apply', '--json'].includes(a));
  if (odd) { console.error(`wk-clean: unknown argument ${odd.slice(0, 40)}; ${usage}`); process.exit(2); }
  const doApply = args.includes('--apply'), json = args.includes('--json');
  try {
    if (doApply && killed()) throw new Stop(3, 'wk-clean: the kill switch is on (~/.wk/KILL), so nothing is removed. Without --apply it still lists the folders.');
    const now = new Date(), pl = plan(now.getTime());
    if (!doApply) { if (json) console.log(JSON.stringify({ dry_run: true, ...pl }, null, 2)); else printPlan(pl); process.exit(0); }
    const r = apply(pl, now);
    if (json) console.log(JSON.stringify({ dry_run: false, root: pl.root, left: pl.left, ...r }, null, 2)); else printApply(pl, r);
    process.exit(r.failed.length ? 1 : 0);
  } catch (e) {
    if (e instanceof Stop) { console.error(e.message); process.exit(e.code); }
    console.error(`wk-clean: ${String(e.message).slice(0, 300)}`); process.exit(1);
  }
}
