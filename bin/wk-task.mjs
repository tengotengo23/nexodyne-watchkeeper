#!/usr/bin/env node
// wk-task (P2-223): the queue of work for Gemini in Antigravity. Watchkeeper never runs Gemini: Gemini takes a task through
// the plugin skill /wk-take-task (typed by the owner, or an automation the owner set up once), works in its own git worktree,
// and finishes with `done`. Watchkeeper then checks the result (allowed files, the task's test) before anything reaches the owner.
//   wk-task add --repo <abs> --title "<t>" [--kind <k>] [--model <m>] [--allow <glob>]... [--test "<cmd>"] [--from claude|owner|gemini]
//               [--minutes <5-480>] [--text "<t>" | stdin]          -> prints the new id; --minutes is the size (default by kind)
//   wk-task take [--id <id>] [--model-used <m>] [--run new|<run id>] -> claims the next task, makes its worktree, prints the brief;
//               --run new starts an automation run (~/.wk/runs/<id>.json), --run <id> takes the run's next task while its budget lasts
//   wk-task done <id> [--attempt <n>] [--note "<t>"] [--model-used <m>] -> diff, scope check, test, commit in the worktree, a suggestion
//   wk-task take --worker claude / giveback <id> [--attempt <n>] --note "<why>"   -> the week engine's Claude job (wk-claude) claims a
//               task (it is not Gemini's check-in), or puts it back in the queue with its change saved when the job could not finish it
//   wk-task merge <id>                                              -> merges a verified task into its repo (never pushes)
//   wk-task discard <id>                                            -> removes the worktree, keeps change.diff
//   wk-task sweep [--recover] [--json]                              -> scans or recovers hung tasks via watchdog
//   wk-task list [--json] · wk-task show <id> [--json]
//   wk-task inbox --brief                                           -> "N waiting (about M min)" and up to 5 "<id> · <title> · ~N min"; takes nothing, exit 0
//   wk-task hold <id> [--hours <n>] [--note "<why>"] · wk-task release <id>   -> the owner's hold: the checker never requeues a held task
//   P2-295: add [--merge auto|review|ask] [--class upkeep|regular]; a verified task merges under the merge policy
//   (config merge_policy: auto merges by itself, review waits for Claude, ask is the owner's "Merge it?" card).
//   wk-task automerge [--all] [--id <id>] [--json]                  -> merges verified auto tasks, and review tasks whose review time ran out
//   wk-task undo <id>                                               -> reverts an automatic merge with git revert (never pushes)
// Exit: 0 done, 1 failed or refused, 2 bad input, 3 the Stop switch is on, 4 today's cap is reached (only when a cap is set),
// 5 nothing is queued, 6 this automation run's budget is used (time or task count), 7 a task is still in flight (finish it
// with done first). Codes 3 to 7 print their one line on stdout.
// Files: ~/.wk/tasks/<id>/ and ~/.wk/worktrees/<id>/ (or $WK_HOME); see docs/DATA-CONTRACT.md. Every git call uses execFile
// with an argument array; nothing here pushes or uses the network.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { gates, killOn, killFile, glob2re, globBody, earlierWorkLines } from './lib.mjs';
import { wkHome, tasksDir, worktreesDir, config, kinds, guessKind, oneLine, multiLine, stamp, slug, ensureDir, writeFile, readJSON,
  withLock, git, readTask, listTasks, addSuggestion, TASK_ID, FROM_TASK, MAX_TITLE, MAX_NOTE, MAX_TEXT, MERGE_POLICIES, strictestPolicy } from './gemini-lib.mjs';
import { runDetachedCommandSync, runWatchdogCli } from './wk-watchdog.mjs';
import { recordCrossing, holdOf } from './wk-bridge.mjs';
import { workerNode } from './antigravity-lib.mjs';

const BIN = path.dirname(new URL(import.meta.url).pathname);
class Stop extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const bad = m => { throw new Stop(2, m); };
const fail = m => { throw new Stop(1, m); };
// P2-295: a failing test or out-of-scope files keep the task taken for the first two tries; the third ends it. A task whose
// automatic merge failed is requeued at most AUTO_REQUEUE_CAP times in all (the watchdog's cap, counted on requeue_count).
const MAX_TRIES = 3, AUTO_REQUEUE_CAP = 3;

export function parseArgs(argv) {
  if (argv.includes('--help') || argv.includes('-h')) return { cmd: 'help', id: null, allow: [], json: false, recover: false };
  const o = { cmd: argv[0] || '', id: null, allow: [], json: false, recover: false };
  const VAL = { '--repo': 'repo', '--title': 'title', '--kind': 'kind', '--model': 'model', '--test': 'test', '--from': 'from', '--text': 'text', '--id': 'id', '--model-used': 'modelUsed', '--note': 'note', '--base': 'base', '--attempt': 'attempt', '--hours': 'hours', '--minutes': 'minutes', '--run': 'run', '--merge': 'merge', '--worker': 'worker', '--class': 'class' };
  const a = argv.slice(1), seen = new Set(); // P2-295: a value option given twice is refused (a guard reading the first must see what is used)
  while (a.length) {
    const x = a.shift();
    if (x === '--allow') { const v = a.shift(); if (v === undefined) bad('--allow needs a glob'); o.allow.push(v); }
    else if (x === '--json') o.json = true;
    else if (x === '--recover') o.recover = true;
    else if (x === '--brief') o.brief = true;
    else if (x === '--all') o.all = true;
    else if (VAL[x]) { if (seen.has(x)) bad(`${x} is given twice`); seen.add(x); const v = a.shift(); if (v === undefined) bad(`${x} needs a value`); o[VAL[x]] = v; }
    else if (!x.startsWith('--') && !o.id) o.id = x;
    else bad(`unknown option ${x.slice(0, 40)}`);
  }
  return o;
}

const taskDir = id => path.join(tasksDir(), id);
const saveMeta = m => writeFile(path.join(taskDir(m.id), 'meta.json'), JSON.stringify(m, null, 2) + '\n');
const metaOf = id => { if (!id || !TASK_ID.test(id)) bad('give a task id (see wk-task list)'); const m = readTask(id); if (!m) bad(`no task ${id}`); return m; };
// who works on a taken task: Gemini in Antigravity (the default), or a Claude job of the week engine (20 Dec 2026). It only
// words the messages and the commit; every check is the same for both.
const WORKERS = ['gemini', 'claude'];
const workerName = m => (m && m.worker === 'claude' ? 'Claude' : 'Gemini');
const shortTitle = (t, n) => (t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t);
// P2-282: a task's size in minutes. meta.minutes when add set it, else config estimate_minutes[kind], else 30.
const MIN_MINUTES = 5, MAX_MINUTES = 480;
const okMinutes = v => Number.isInteger(v) && v >= MIN_MINUTES && v <= MAX_MINUTES;
export const estimateOf = (kind, c = config()) => { const v = c.estimate_minutes && typeof c.estimate_minutes === 'object' ? c.estimate_minutes[kind] : undefined; return okMinutes(v) ? v : 30; };
export const minutesOf = (t, c = config()) => (okMinutes(t && t.minutes) ? t.minutes : estimateOf(t && t.kind, c));
// P2-282: an automation run. One file per run in ~/.wk/runs/; take --run <id> gives the next task while the run's budget lasts.
export const RUN_ID = /^r-\d{8}-\d{4}-[0-9a-f]{4}$/;
const runsDir = () => path.join(wkHome(), 'runs');
const runFile = id => path.join(runsDir(), `${id}.json`);
const posIntOr = (v, d, max) => (Number.isInteger(v) && v > 0 && v <= max ? v : d);
const runBudget = c => posIntOr(c.run_budget_minutes, 60, 24 * 60);
const runMax = c => posIntOr(c.max_tasks_per_run, 1, 100); // P2-302: one task per chat
const usedMin = (run, now) => Math.max(0, Math.floor((now.getTime() - (Date.parse(run.started_at) || now.getTime())) / 60000));
// Pure: null while the run may take another task, else { used, tasks, msg } for exit 6. The budget and the task limit are the run's own
// (written when it started); c only fills them in for a run file that lacks them.
export function runGate(run, c, now) {
  const budget = posIntOr(run.budget_min, runBudget(c), 24 * 60), max = posIntOr(run.max_tasks, runMax(c), 100);
  const used = usedMin(run, now), tasks = Array.isArray(run.task_ids) ? run.task_ids.length : 0;
  if (used < budget && tasks < max) return null;
  return { used, tasks, msg: `Run ${run.id} is complete (used ${used} min of ${budget}; ${tasks} task${tasks === 1 ? '' : 's'}). Stop here.` };
}
function newRun(c, now) {
  ensureDir(runsDir());
  // run files older than a day are removed when a new run starts
  try {
    for (const f of fs.readdirSync(runsDir())) {
      if (!/^r-\d{8}-\d{4}-[0-9a-f]{4}\.json$/.test(f)) continue;
      const p = path.join(runsDir(), f);
      try { if (now.getTime() - fs.statSync(p).mtimeMs > 24 * 3600 * 1000) fs.rmSync(p, { force: true }); } catch {}
    }
  } catch {}
  let id;
  for (let i = 0; i < 20; i++) { id = `r-${stamp(now).slice(0, 13)}-${crypto.randomBytes(2).toString('hex')}`; if (!fs.existsSync(runFile(id))) break; }
  return { id, started_at: now.toISOString(), budget_min: runBudget(c), max_tasks: runMax(c), task_ids: [], repo_last: null };
}
function loadRun(id) {
  if (!RUN_ID.test(String(id))) bad('--run must be new or a run id like r-20261125-0930-a1b2');
  const r = readJSON(runFile(id));
  if (!r || typeof r !== 'object' || r.id !== id || !Array.isArray(r.task_ids)) bad(`no run ${id} (start one with take --run new)`);
  return r;
}
const saveRun = r => { ensureDir(runsDir()); writeFile(runFile(r.id), JSON.stringify(r, null, 2) + '\n'); };
function killed() {
  if (fs.existsSync(path.join(wkHome(), 'KILL'))) return true;
  let g; try { g = gates({ allowMismatch: true }); } catch (e) { fail(`the policy does not load (${e.message.slice(0, 120)}); nothing runs until the owner fixes it`); }
  return killOn(g);
}
const KILL_MSG = () => 'The Stop switch is on (the kill switch, ~/.wk/KILL), so Watchkeeper does no work. The owner removes the file to resume. Stop here.';
const allowRe = g => new RegExp('^' + globBody(g) + '$');
const zsplit = s => String(s || '').split('\0').filter(Boolean);
const literal = f => `:(literal)${f}`;
// Every diff Watchkeeper reads or shows: no rename detection (a rename would hide the deletion of its old path), and no
// external diff, text conversion or relative setting (the repository's config never changes what the owner sees).
const DIFF = ['--no-renames', '--no-ext-diff', '--no-textconv', '--no-relative', '--no-color'];
// The worktree is always <data folder>/worktrees/<id> (attempt 1) or <id>.a<n> (attempt n >= 2, P2-276 review: a requeued
// task starts in a fresh folder, so an earlier attempt's agent can never hand its work in as the new one). meta.json is a
// plain file Gemini could rewrite, so its "worktree" field is written for readers but never used for git or file work;
// only the attempt number is read, and only as a small whole number. A symlink in its place is never followed.
export const attemptOf = m => { const n = Number(m && m.attempt); return Number.isInteger(n) && n >= 1 && n <= 9999 ? n : 1; };
const wtName = m => (attemptOf(m) >= 2 ? `${m.id}.a${attemptOf(m)}` : m.id);
const wtOf = m => path.join(worktreesDir(), wtName(m));
function liveWt(m) { const wt = wtOf(m); try { return fs.lstatSync(wt).isDirectory() ? wt : null; } catch { return null; } }
// P2-276 review: take and done hold <data folder>/watchdog/task_<id>.lock, the same lock the watchdog holds while it backs
// up and removes a dead task's worktree, so a removal never runs in the middle of a take or a done. Same protocol as
// core/watchdog.py _TaskLock: O_EXCL file with a "pid ms hex" token, taken over when older than 15 minutes or its pid is
// gone, removed on release only while it still holds our token.
const TASK_LOCK_STALE_MS = 15 * 60 * 1000;
const pidGone = pid => { if (!(pid > 1)) return false; try { process.kill(pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; } };
export function withTaskLock(id, fn, { waitMs = 15000 } = {}) {
  const dir = path.join(wkHome(), 'watchdog'); ensureDir(dir);
  const file = path.join(dir, `task_${id}.lock`);
  const token = `${process.pid} ${Date.now()} ${crypto.randomBytes(4).toString('hex')}`;
  const until = Date.now() + waitMs;
  for (;;) {
    try { const fd = fs.openSync(file, 'wx', 0o600); fs.writeSync(fd, token + '\n'); fs.closeSync(fd); break; }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let stale = false;
      try {
        const st = fs.lstatSync(file);
        stale = Date.now() - st.mtimeMs > TASK_LOCK_STALE_MS || pidGone(parseInt(fs.readFileSync(file, 'utf8').split(/\s+/)[0], 10));
      } catch (e2) { if (e2.code === 'ENOENT') continue; }
      if (stale) { try { fs.rmSync(file, { force: true }); } catch {} continue; }
      if (Date.now() > until) fail(`task ${id} is busy (the watchdog or another command is working on it); try again in a minute`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
    }
  }
  try { return fn(); } finally {
    try { if (fs.readFileSync(file, 'utf8').trim() === token) fs.rmSync(file, { force: true }); } catch {}
  }
}
// The backup of the newest earlier attempt (removal_backups, non-empty entries), for the "requeued" refusal.
const lastBackup = m => {
  const l = (Array.isArray(m.removal_backups) ? m.removal_backups : []).filter(b => typeof b === 'string' && b);
  return l.length ? l[l.length - 1] : (typeof m.removal_backup === 'string' && m.removal_backup ? m.removal_backup : null);
};
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

// P2-295 A-M2 (b): the seal. The settings that decide a merge (test, allow, kind, merge, from, class, repo, start_base) are
// written once at add to evidence/task-seals/<id>.json (600, folder 700), outside the task folder; take pins the base it handed
// out. done and automerge use the sealed values, so a meta.json edited after add cannot widen what merges by itself: no seal,
// or one that does not match, gives policy ask and one card.
const SEAL_FIELDS = ['test', 'allow', 'kind', 'merge', 'from', 'class', 'repo', 'start_base'];
const sealsDir = () => path.join(wkHome(), 'evidence', 'task-seals');
const sealFile = id => path.join(sealsDir(), `${id}.json`);
const sealHash = (id, fields, pin) => sha256(JSON.stringify({ id, fields, pin }));
const sealFieldsOf = m => Object.fromEntries(SEAL_FIELDS.map(k => [k, m[k] === undefined ? null : m[k]]));
function writeSeal(id, fields, pin = null) {
  if (!TASK_ID.test(id)) throw new Error('bad task id');
  writeFile(sealFile(id), JSON.stringify({ id, fields, pin, sha256: sealHash(id, fields, pin) }, null, 2) + '\n');
}
export function sealTask(m) { writeSeal(m.id, sealFieldsOf(m)); }
const sameValue = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function sealIntact(id, s) {
  return !!s && typeof s === 'object' && s.id === id && s.fields && typeof s.fields === 'object' && typeof s.sha256 === 'string'
    && s.sha256 === sealHash(s.id, s.fields, s.pin === undefined ? null : s.pin);
}
// {ok, why: null|'none'|'changed', fields, pin}. The fields and the pinned base (not the attempt number) must match meta.json.
export function readSeal(id, m) {
  let s = null;
  try { s = TASK_ID.test(id) ? JSON.parse(fs.readFileSync(sealFile(id), 'utf8')) : null; } catch {}
  if (!s) return { ok: false, why: 'none', fields: null, pin: null };
  if (!sealIntact(id, s)) return { ok: false, why: 'changed', fields: null, pin: null };
  const pin = s.pin || null;
  let ok = m ? sameValue(sealFieldsOf(s.fields), sealFieldsOf(m)) : true;
  if (ok && m && pin) ok = sameValue(pin.base_branch ?? null, m.base_branch ?? null) && sameValue(pin.base ?? null, m.base ?? null);
  return ok ? { ok: true, why: null, fields: sealFieldsOf(s.fields), pin } : { ok: false, why: 'changed', fields: sealFieldsOf(s.fields), pin };
}
// take: pin the handed-out base, but only on an intact seal whose fields still match (the old pin is not checked: a requeue
// clears the base). A missing or changed seal stays as it is, so done still sees it.
function pinSeal(m, pin) {
  let s = null;
  try { s = JSON.parse(fs.readFileSync(sealFile(m.id), 'utf8')); } catch { return false; }
  if (!sealIntact(m.id, s) || !sameValue(sealFieldsOf(s.fields), sealFieldsOf(m))) return false;
  writeSeal(m.id, sealFieldsOf(s.fields), pin);
  return true;
}
// The view done and automerge decide on: the sealed settings and base over meta.json. Never saved.
function sealedView(m) {
  const s = readSeal(m.id, m);
  if (!s.fields) return { v: m, seal: s };
  return { v: { ...m, ...s.fields, base: s.pin?.base ?? m.base, base_branch: s.pin?.base_branch ?? null }, seal: s };
}
const SEAL_WHY = {
  none: 'it was queued before this check existed, so its settings cannot be confirmed',
  changed: "the task's settings changed after it was queued",
};
// One card per task for a missing or changed seal (meta seal_card_at).
function sealCard(m, seal, now = new Date()) {
  if (seal.ok || m.seal_card_at) return;
  try {
    addSuggestion({ from: 'watchkeeper', title: `Merge it? ${m.title}`.slice(0, MAX_TITLE),
      detail: `Watchkeeper will not merge task ${m.id} by itself: ${SEAL_WHY[seal.why] || SEAL_WHY.changed}. Look at its change, then merge or discard it from the panel.`,
      action: { type: 'task-merge', ref: m.id } }, now);
    m.seal_card_at = now.toISOString(); saveMeta(m);
  } catch {}
}

// Git hook folders run code at merge time, outside Antigravity: .husky/, .githooks/ and the configured core.hooksPath are out
// of scope unless an allow glob names that folder (".husky/**", not "**"). A hooksPath at the top of the repository: hook names.
const HOOK_NAMES = ['applypatch-msg', 'pre-applypatch', 'post-applypatch', 'pre-commit', 'pre-merge-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit',
  'pre-rebase', 'post-checkout', 'post-merge', 'pre-push', 'pre-receive', 'update', 'proc-receive', 'post-receive', 'post-update', 'reference-transaction',
  'push-to-checkout', 'pre-auto-gc', 'post-rewrite', 'sendemail-validate', 'fsmonitor-watchman', 'post-index-change'];
// The real path of p, resolved through its nearest folder that exists: git prints /private/var where a config may say
// /var (macOS), and a hooks folder named in the config often does not exist yet, so realpathSync on p alone would throw.
function realPath(p) {
  const rest = [];
  for (let cur = path.resolve(p); ; ) {
    try { return path.join(fs.realpathSync(cur), ...rest); } catch {}
    const up = path.dirname(cur);
    if (up === cur) return path.resolve(p);
    rest.unshift(path.basename(cur));
    cur = up;
  }
}
export function hookDirs(...cwds) {
  const dirs = new Set(['.husky', '.githooks']);
  for (const cwd of cwds.filter(Boolean)) {
    const hp = (git(cwd, ['config', '--get', 'core.hooksPath'], { allowFail: true }) || '').trim();
    if (!hp) continue;
    const top = (git(cwd, ['rev-parse', '--show-toplevel'], { allowFail: true }) || cwd).trim();
    const abs = path.resolve(top, hp.replace(/^~(?=\/|$)/, os.homedir()));
    const rel = path.relative(realPath(top), realPath(abs));
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) dirs.add(rel.split(path.sep).join('/'));   // '' is the top of the repository
  }
  return [...dirs];
}
export function outOfScope(files, allow, hooks = []) {
  let deny = []; try { deny = gates({ allowMismatch: true }).denyPathGlobs.map(g => new RegExp(glob2re(g).source, 'i')); } catch {} // N8: case-insensitive
  const globs = allow.map(g => [g, allowRe(g)]);
  return files.filter(f => {
    if (deny.some(r => r.test(f)) || !globs.some(([, r]) => r.test(f))) return true;
    const h = hooks.find(d => (d ? f.startsWith(d + '/') : !f.includes('/') && HOOK_NAMES.includes(f)));
    if (h === undefined) return false;
    return !globs.some(([g, r]) => r.test(f) && (h ? g.startsWith(h + '/') : g === f));
  });
}

// ---------------------------------------------------------------- add
export function addTask(o, now = new Date()) {
  const c = config();
  const from = o.from || 'claude';
  if (!FROM_TASK.includes(from)) bad(`--from must be one of ${FROM_TASK.join(', ')}`);
  if (!o.repo || !path.isAbsolute(o.repo)) bad('--repo needs an absolute path to a git repository');
  if (!fs.existsSync(o.repo)) bad(`${o.repo} does not exist`);
  const top = git(o.repo, ['rev-parse', '--show-toplevel'], { allowFail: true });
  if (!top) bad(`${o.repo} is not a git repository`);
  if (!git(o.repo, ['rev-parse', '--verify', '-q', 'HEAD'], { allowFail: true })) bad(`${o.repo} has no commit yet`);
  // P2-272 review S5: --base names the commit a dependent step starts from (the run's integration commit); take uses it instead of HEAD
  let startBase = null;
  if (o.base !== undefined) {
    if (!/^[0-9a-f]{40}$/.test(String(o.base))) bad('--base must be a full 40-character commit id');
    if (git(o.repo, ['cat-file', '-e', `${o.base}^{commit}`], { allowFail: true }) === null) bad(`--base ${o.base.slice(0, 12)} is not a commit in ${o.repo}`);
    startBase = o.base;
  }
  const title = oneLine(o.title);
  if (!title) bad('--title is needed');
  if (title.length > MAX_TITLE) bad(`the title is longer than ${MAX_TITLE} characters`);
  let text = o.text !== undefined ? o.text : (!process.stdin.isTTY ? fs.readFileSync(0, 'utf8') : '');
  text = multiLine(text) || title;
  if (text.length > MAX_TEXT) bad(`the text is longer than ${MAX_TEXT} characters`);
  if (o.kind !== undefined && !kinds(c).includes(o.kind)) bad(`--kind must be one of ${kinds(c).join(', ')}`);
  const kind = o.kind || guessKind(title, text, c), route = c.routes[kind];
  let minutes = estimateOf(kind, c);
  if (o.minutes !== undefined) {
    if (!/^\d{1,4}$/.test(String(o.minutes)) || !okMinutes(Number(o.minutes))) bad(`--minutes must be a whole number from ${MIN_MINUTES} to ${MAX_MINUTES}`);
    minutes = Number(o.minutes);
  }
  const model = o.model !== undefined ? oneLine(o.model).slice(0, 80) : route.model;
  if (!model) bad('--model is empty');
  const allow = o.allow.length ? o.allow.map(g => oneLine(g)) : ['**'];
  for (const g of allow) if (!g || g.length > 200 || path.isAbsolute(g) || g.split('/').includes('..')) bad(`--allow ${g.slice(0, 60)} must be a relative glob without ".."`);
  let test = null;
  if (o.test !== undefined) {
    // the test runs with /bin/sh in the worktree. --from is self-declared, so this only stops a task that says it is Gemini's;
    // any test still passes wk-guard first, and it runs inside the done call of whoever does the task
    if (from === 'gemini') bad('a task from Gemini cannot set --test; the owner or Claude sets the test');
    test = oneLine(o.test);
    if (!test || test.length > 1000) bad('--test must be one line of up to 1000 characters');
  }
  // P2-295: a task's own merge policy (only ever stricter than the config's: strictest wins) and its class
  if (o.merge !== undefined && !MERGE_POLICIES.includes(o.merge)) bad(`--merge must be one of ${MERGE_POLICIES.join(', ')}`);
  if (o.class !== undefined && !TASK_CLASSES.includes(o.class)) bad(`--class must be one of ${TASK_CLASSES.join(', ')}`);
  // P2-295: a task Gemini queues itself is upkeep (it counts against the upkeep share, never ahead of the owner's work)
  if (from === 'gemini' && o.class === 'regular') bad('a task from Gemini is always upkeep; leave out --class, or ask the owner or Claude to queue it');
  if (from === 'gemini') o.class = 'upkeep';
  ensureDir(wkHome()); ensureDir(tasksDir());
  let id = `${stamp(now)}-${slug(title)}`;
  for (let i = 2; ; i++) {
    try { fs.mkdirSync(taskDir(id), { mode: 0o700 }); break; }
    catch (e) { if (e.code !== 'EEXIST' || i > 99) throw e; const s = slug(title).slice(0, 40 - String(i).length - 1).replace(/-+$/, ''); id = `${stamp(now)}-${s}-${i}`; }
  }
  const meta = { id, created_at: now.toISOString(), from, title, kind, minutes, model, fallback: route.fallback || null, repo: fs.realpathSync(top.trim()), allow, test,
    status: 'queued', taken_at: null, model_used: null, worktree: null, base: null, commit: null, done_at: null, note: null,
    ...(startBase ? { start_base: startBase } : {}), ...(o.merge ? { merge: o.merge } : {}), ...(o.class ? { class: o.class } : {}) };
  writeFile(path.join(taskDir(id), 'task.md'), `# ${title}\n\n${text}\n`);
  saveMeta(meta);
  sealTask(meta);
  recordCrossing({ kind: 'task', id, from, to: 'gemini', event: 'queued', title }, now);
  return meta;
}

// ---------------------------------------------------------------- classes, check-in (P2-295)
// A task is upkeep (Watchkeeper's own duties and steward findings) or regular (the owner's and Claude's work). meta.class,
// set by add --class, wins; otherwise the task text decides. Regular work is handed out first; upkeep only while this
// week's upkeep time (taken_at to done_at, the week starts Monday 00:00 local time) is under its share.
export const TASK_CLASSES = ['upkeep', 'regular'];
const STEWARD_SOURCE = /source: steward:[^)]*\.?\)$/;
export function classOf(m) {
  if (m && TASK_CLASSES.includes(m.class)) return m.class;
  let text = ''; try { if (m && TASK_ID.test(String(m.id))) text = fs.readFileSync(path.join(taskDir(m.id), 'task.md'), 'utf8'); } catch {}
  return text.includes('Watchkeeper\'s duty "') || STEWARD_SOURCE.test(text.trimEnd()) ? 'upkeep' : 'regular';
}
export function weekStart(now) {
  const d = new Date(now.getTime()); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return d;
}
export function upkeepUsedMin(all, now) {
  const ws = weekStart(now).getTime(), n = now.getTime();
  let ms = 0;
  for (const t of all) {
    if (!t || !t.taken_at || classOf(t) !== 'upkeep') continue;
    const a = Date.parse(t.taken_at); if (isNaN(a)) continue;
    const e = t.status === 'taken' ? n : (Date.parse(t.done_at) || n);
    const s = Math.max(a, ws), b = Math.min(e, n);
    if (b > s) ms += b - s;
  }
  return Math.floor(ms / 60000);
}
export const upkeepAllowance = c => { const u = c.upkeep || {}; return Math.floor((Number(u.max_week_share) || 0) * (Number(u.week_minutes) || 0)); };
export const upkeepOpen = (all, c, now) => upkeepUsedMin(all, now) < upkeepAllowance(c);
// The automation's check-in: inbox --brief and every take (whatever it answers) write <data folder>/bridge/automation-last,
// so the watcher can tell that the Antigravity automation is alive. Never throws.
// P2-295 FA (A-M1): take also writes what it answered: outcome (handed, empty, busy, stopped, error) and a short reason.
export function checkIn(command, run, now = new Date(), extra = null) {
  try {
    writeFile(path.join(wkHome(), 'bridge', 'automation-last'), JSON.stringify({ time: now.toISOString(), command, run: run && RUN_ID.test(String(run)) ? run : null, ...(extra || {}) }) + '\n');
  } catch {}
}

// P2-295 FA (A-M1): a lasting reason a queued task cannot be taken. Such a task is put on hold by take (by: 'take'), so it
// never blocks the tasks behind it; take lifts that hold by itself once the reason is gone. Nothing is deleted or moved.
export function takeBlock(t) {
  if (!t.repo || !fs.existsSync(t.repo)) return { reason: 'repo-gone', folder: t.repo || null };
  if (git(t.repo, ['rev-parse', '--git-dir'], { allowFail: true }) === null) return { reason: 'not-git', folder: t.repo };
  const wt = wtOf(t);
  try { fs.lstatSync(wt); return { reason: 'folder-exists', folder: wt }; } catch {}
  return null;
}
const rawHold = id => { try { return JSON.parse(fs.readFileSync(path.join(taskDir(id), 'hold'), 'utf8')); } catch { return null; } };
const TAKE_HOLD_STEP = {
  'repo-gone': (t, f) => `Its repository is gone from ${f}. Put the repository back at that path, or remove the task with: wk-task discard ${t.id}.`,
  'not-git': (t, f) => `The folder ${f} is no longer a git repository. Restore it as a git repository (for example from your backup or a fresh clone).`,
  'folder-exists': (t, f) => `A folder for this attempt already exists at ${f}. Look inside, keep what you need, then remove or move the folder; nothing was deleted.`,
};
// P2-295: why a task is on hold, in plain words (list, list --json, show). A take hold names its reason and folder;
// the owner's hold names its note and, if set, until when.
const TAKE_HOLD_WORDS = { 'repo-gone': 'repository gone', 'not-git': 'not a git repository', 'folder-exists': 'a leftover folder is in the way' };
export function holdWords(h) {
  if (!h) return '';
  if (h.by === 'take') return `${TAKE_HOLD_WORDS[h.reason] || oneLine(String(h.reason || 'held by take'))}${h.folder ? `: ${oneLine(String(h.folder))}` : ''}`;
  const note = h.note ? oneLine(String(h.note)) : 'no note';
  return `${note}${h.until ? `; until ${oneLine(String(h.until))}` : ''}`;
}
const holdJson = h => ({ by: h.by ?? null, reason: h.reason ?? null, folder: h.folder ?? null, note: h.note ?? null, until: h.until ?? null });
function holdForTake(t, b, now) {
  writeFile(path.join(taskDir(t.id), 'hold'), JSON.stringify({ at: now.toISOString(), until: null, note: `held by take: ${b.reason}`, by: 'take', reason: b.reason, folder: b.folder }) + '\n');
  try {
    withTaskLock(t.id, () => {
      const m = metaOf(t.id);
      if (m.take_hold_card === b.reason) return;
      addSuggestion({ from: 'watchkeeper', title: oneLine(`Watchkeeper put "${m.title}" on hold`).slice(0, MAX_TITLE), detail: `Task ${m.id}: ${TAKE_HOLD_STEP[b.reason](m, b.folder)} The hold lifts by itself at the next take once this is fixed; the other tasks go on meanwhile.` });
      m.take_hold_card = b.reason; saveMeta(m);
    }, { waitMs: 2000 });
  } catch {}
}
// lift take's own holds whose reason is gone; a changed reason is written again (the owner's holds are never touched)
function liftTakeHolds(all, now) {
  for (const t of all) {
    if (t.status !== 'queued') continue;
    const h = rawHold(t.id);
    if (!h || h.by !== 'take') continue;
    const b = takeBlock(t);
    if (!b) { try { fs.rmSync(path.join(taskDir(t.id), 'hold'), { force: true }); } catch {} }
    else if (b.reason !== h.reason || b.folder !== h.folder) holdForTake(t, b, now);
  }
}

// ---------------------------------------------------------------- take
const sameDay = (iso, now) => { const d = new Date(iso); return !isNaN(d) && stamp(d).slice(0, 8) === stamp(now).slice(0, 8); };
// The node in a printed command is the one the installed Antigravity grants name (workerNode), never process.execPath.
const printNode = () => workerNode({ root: path.resolve(BIN, '..') });
const doneCmd = m => `${JSON.stringify(printNode())} ${JSON.stringify(path.join(BIN, 'wk-task.mjs'))} done ${m.id}${attemptOf(m) >= 2 ? ` --attempt ${attemptOf(m)}` : ''}`;
export function takeTask(o, now = new Date()) {
  if (o.worker !== undefined && !WORKERS.includes(o.worker)) bad(`--worker takes ${WORKERS.join(' or ')}`);
  let runId = o.run !== undefined && o.run !== 'new' ? String(o.run) : null;
  let outcome = 'error', reason = null, emptyReason = null;
  try {
    const m = takeLocked(o, now, id => { runId = id; }, r => { emptyReason = r; });
    outcome = 'handed';
    return m;
  } catch (e) {
    const code = e instanceof Stop ? e.code : 1;
    if (code === 3 || code === 6) outcome = 'stopped';
    else if (code === 4 || code === 7) outcome = 'busy';
    else if (code === 5) { if (e.kind === 'upkeep') outcome = 'busy'; else { outcome = 'empty'; reason = emptyReason; } }
    else { outcome = 'error'; reason = oneLine(String(e && e.message || e)).slice(0, 160) || 'take failed'; }
    throw e;
  }
  // the check-in is the sign of life of the owner's Antigravity automation: a Claude job's take never stands in for it
  finally { if (o.worker !== 'claude') checkIn('take', runId, now, { outcome, reason }); }
}
function takeLocked(o, now, setRun, setEmpty = () => {}) {
  if (killed()) throw new Stop(3, KILL_MSG());
  const c = config();
  ensureDir(wkHome()); ensureDir(tasksDir());
  return withLock(path.join(tasksDir(), '.take.lock'), () => {
    const all = listTasks();
    // P2-295: no daily cap by default (0); a set cap counts the tasks taken today that were not put back in the queue
    if (c.max_tasks_per_day > 0) {
      const today = all.filter(t => t.taken_at && t.status !== 'queued' && sameDay(t.taken_at, now)).length;
      if (today >= c.max_tasks_per_day) throw new Stop(4, `Today's cap of ${c.max_tasks_per_day} tasks is reached (config/gemini.json max_tasks_per_day; 0 means no cap). Stop here; the queue waits for tomorrow.`);
    }
    let run = null;
    if (o.run !== undefined && o.run !== 'new') run = loadRun(o.run);
    // P2-295: one task at a time. A run that still holds a taken task, or max_in_flight taken tasks in all, stop with exit 7.
    const inFlight = all.filter(t => t.status === 'taken');
    const mine = run ? inFlight.filter(t => run.task_ids.includes(t.id)) : [];
    const busy = mine.length ? mine : (c.max_in_flight > 0 && inFlight.length >= c.max_in_flight ? inFlight : null);
    if (busy) {
      const ids = busy.map(t => t.id);
      const who = mine.length ? `Run ${run.id} still has a task in flight` : `${inFlight.length} task${inFlight.length === 1 ? ' is' : 's are'} in flight (config max_in_flight ${c.max_in_flight})`;
      throw new Stop(7, `${who}: ${ids.slice(0, 5).join(', ')}${ids.length > 5 ? ', …' : ''}. Finish it first with: ${doneCmd(busy[0])} --note "<what you did>". Stop here; the next task is offered after done.`);
    }
    // P2-282: the run gate comes after the Stop switch, the daily cap and the in-flight check, before the pick
    if (run) { setRun(run.id); const g = runGate(run, c, now); if (g) throw new Stop(6, g.msg); }
    else if (o.run === 'new') { run = newRun(c, now); setRun(run.id); }
    if (!o.id) liftTakeHolds(all, now);
    let waiting = all.filter(t => t.status === 'queued' && !holdOf(t.id, now.getTime()));
    let regular = waiting.filter(t => classOf(t) !== 'upkeep'), upkeep = waiting.filter(t => classOf(t) === 'upkeep');
    const upOpen = upkeep.length > 0 && upkeepOpen(all, c, now);
    let m;
    if (o.id) { m = metaOf(o.id); if (m.status !== 'queued') fail(`task ${m.id} is ${m.status}, not queued`); }
    else {
      // regular work first, upkeep while its weekly share lasts; within a class, in a run, a task in the repository the run
      // worked in last comes first (its worktree setup and tests are warm), then the oldest
      const pick = l => (run && run.repo_last && l.find(t => t.repo === run.repo_last)) || l[0];
      // A-M1: a task with a lasting reason it cannot be taken is put on hold, and the next task is tried in the same call
      for (;;) {
        m = pick(regular) || (upOpen ? pick(upkeep) : undefined);
        if (!m) break;
        const b = takeBlock(m);
        if (!b) break;
        holdForTake(m, b, now);
        const gone = m.id;
        regular = regular.filter(t => t.id !== gone); upkeep = upkeep.filter(t => t.id !== gone);
        m = undefined;
      }
      if (!m) {
        if (upkeep.length) { const e = new Stop(5, `Nothing regular is queued, and this week's upkeep time is used (${upkeepUsedMin(all, now)} of ${upkeepAllowance(c)} min); ${upkeep.length} upkeep task${upkeep.length === 1 ? ' waits' : 's wait'} for next week. Stop here.`); e.kind = 'upkeep'; throw e; }
        const held = all.filter(t => t.status === 'queued' && (holdOf(t.id, now.getTime()) || rawHold(t.id)?.by === 'take')).length;
        if (held) { setEmpty('only held tasks remain'); throw new Stop(5, `Nothing can be taken: ${held} queued task${held === 1 ? ' is' : 's are'} on hold (wk-task list shows why). Stop here.`); }
        throw new Stop(5, 'Nothing is queued. Stop here.');
      }
    }
    // the claim file is made once ('wx'): two sessions can never take the same task, even with the lock taken over
    return withTaskLock(m.id, () => {
    m = metaOf(m.id);   // read again under the task lock: the watchdog may have changed it meanwhile
    if (m.status !== 'queued') fail(`task ${m.id} is ${m.status}, not queued`);
    const claim = path.join(taskDir(m.id), 'claim');
    const nonce = crypto.randomBytes(8).toString('hex');
    try { const fd = fs.openSync(claim, 'wx', 0o600); fs.writeSync(fd, `${process.pid} ${now.toISOString()} ${nonce}\n`); fs.closeSync(fd); }
    catch (e) { if (e.code === 'EEXIST') fail(`task ${m.id} was already taken`); throw e; }
    const attempt = attemptOf(m);
    const wt = wtOf(m);
    let wtAdded = false;
    try {
      let pre = null; try { pre = fs.lstatSync(wt); } catch {}
      if (pre) fail(`the folder for attempt ${attempt} of ${m.id} already exists (${wt}); nothing was taken`);
      if (!fs.existsSync(m.repo)) fail(`the repository ${m.repo} is gone`);
      let base = git(m.repo, ['rev-parse', '--verify', 'HEAD']).trim();
      if (m.start_base !== undefined && m.start_base !== null) {
        // checked again from git: meta.json is a plain file
        if (!/^[0-9a-f]{40}$/.test(String(m.start_base)) || git(m.repo, ['cat-file', '-e', `${m.start_base}^{commit}`], { allowFail: true }) === null) fail(`task ${m.id} names a start commit that is not in ${m.repo}`);
        base = m.start_base;
      }
      ensureDir(worktreesDir());
      git(m.repo, ['worktree', 'add', '--detach', wt, base]);
      wtAdded = true;
      // base_branch: the branch the owner's repository was on; an automatic merge lands only there (null: on no branch)
      Object.assign(m, { status: 'taken', taken_at: now.toISOString(), worktree: wt, base, base_branch: branchOf(m.repo), attempt, claim_nonce: nonce, worker: o.worker === 'claude' ? 'claude' : null, ...(o.modelUsed ? { model_used: oneLine(o.modelUsed).slice(0, 80) } : {}) });
      saveMeta(m);
      pinSeal(m, { base_branch: m.base_branch, base, attempt });
      recordCrossing({ kind: 'task', id: m.id, from: m.from, to: oneLine(o.modelUsed || 'gemini').slice(0, 40), event: 'taken', title: m.title }, now);
      // not saved in meta.json: what the brief shows about the run, or (plain take) the queue after this task
      if (run) {
        run.task_ids.push(m.id); run.repo_last = m.repo; saveRun(run); setRun(run.id);
        return { ...m, run: { id: run.id, budget_min: run.budget_min, used_min: usedMin(run, now), n: run.task_ids.length, max_tasks: run.max_tasks } };
      }
      // regular first, then upkeep while its share lasts; within each class the same repository first
      const byRepo = l => [...l.filter(t => t.repo === m.repo), ...l.filter(t => t.repo !== m.repo)];
      const order = [...byRepo(regular.filter(t => t.id !== m.id)), ...(upOpen ? byRepo(upkeep.filter(t => t.id !== m.id)) : [])];
      const rest = order;
      if (!rest.length) return m;
      return { ...m, queue_after: { tasks: order.slice(0, 5).map(t => ({ id: t.id, title: t.title, minutes: minutesOf(t, c) })),
        count: rest.length, minutes: rest.reduce((a, t) => a + minutesOf(t, c), 0) } };
    } catch (e) {
      if (wtAdded) {
        try { git(m.repo, ['worktree', 'remove', '--force', wt], { allowFail: true }); } catch {}
        try { fs.rmSync(wt, { recursive: true, force: true }); } catch {}
      }
      fs.rmSync(claim, { force: true });
      throw e;
    }
    });
  });
}

export function brief(m) {
  const node = JSON.stringify(printNode()), bin = JSON.stringify(path.join(BIN, 'wk-task.mjs'));
  const text = (() => { try { return fs.readFileSync(path.join(taskDir(m.id), 'task.md'), 'utf8').trimEnd(); } catch { return `# ${m.title}`; } })();
  const { head, tail } = briefFrame(m);
  return [
    ...head,
    `Took task ${m.id}: ${m.title}`,
    `Worktree: ${wtOf(m)}`,
    `Kind: ${m.kind}. Suggested model: ${m.model}${m.fallback ? ` (fallback ${m.fallback})` : ''}. Antigravity's model menu sets the model; if yours differs, say so with --model-used on done.`,
    `Allowed files: ${m.allow.join(', ')}`,
    `Test: ${m.test || 'none set'}`,
    ...earlierWorkLines(m, wkHome()),
    ...(m.requeue_note ? [`Note from the last attempt: ${oneLine(m.requeue_note).slice(0, 600)}`] : []),
    '',
    'Rules:',
    '- One task at a time: finish this one first; the next is offered after done.',
    `- done checks the allowed files and runs the test; if a check fails, fix it and run done again (up to ${MAX_TRIES} tries).`,
    '- Gemini never merges, commits or pushes; Watchkeeper merges under the merge policy and asks the owner only when the policy says ask.',
    '- Work only inside the worktree above. Never touch the main folder of the repository.',
    '- Change only the allowed files. Never read or write keys, tokens, passwords or .env files.',
    '- Never push, deploy, publish, send mail or buy anything. Never skip permissions.',
    '- Run the test yourself before you finish. Do not commit; done does that after its checks.',
    '- If you need the owner, post a suggestion (/wk-suggest) instead of asking in chat.',
    `- When you are finished: ${node} ${bin} done ${m.id}${attemptOf(m) >= 2 ? ` --attempt ${attemptOf(m)}` : ''} --model-used "<the model you used>" --note "<what you did, in two or three lines>"`,
    '',
    '--- the task ---',
    text,
    // P2-295: the whole command for the next take, with the node the grants name, so the worker does not compose one.
    ...tail.map(l => (l.startsWith('Next: when this task is done') && m.run && RUN_ID.test(String(m.run.id)) ? `${l} (command: ${node} ${bin} take --run ${m.run.id})` : l)),
  ].join('\n');
}
// P2-282: the run's first and last lines, or the queue after a plain take. wk-takeover's brief uses the same lines.
export function briefFrame(m) {
  const head = [], tail = [];
  const r = m && m.run;
  if (r && RUN_ID.test(String(r.id))) {
    head.push(`Run ${r.id}: budget ${r.budget_min} min, used ${r.used_min} min, task ${r.n} of ${r.max_tasks}.`, '');
    // P2-302: the run's last task (one by default) ends the chat, so no chat grows long.
    tail.push('', r.n >= r.max_tasks ? 'Next: this chat is for this one task. After done, reply with one line and stop; the next task gets a new chat.' : `Next: when this task is done, run take --run ${r.id} again; it says when to stop.`);
  } else if (m && m.queue_after && Array.isArray(m.queue_after.tasks) && m.queue_after.tasks.length) {
    const q = m.queue_after;
    tail.push('', 'Queue after this task:', ...q.tasks.map(t => `${t.id} · ${shortTitle(oneLine(t.title), 100)} · ~${t.minutes} min`),
      `${q.count} task${q.count === 1 ? '' : 's'} waiting after this one, about ${q.minutes} min in all.`);
  }
  return { head, tail };
}

// ---------------------------------------------------------------- done
// Gemini may have committed on its own: the work becomes one staged change on base again, as merge needs one commit on base.
function stageAll(wt, m) {
  if ((git(wt, ['rev-parse', 'HEAD'], { allowFail: true }) || '').trim() !== m.base) git(wt, ['reset', '-q', '--soft', m.base]);
  git(wt, ['add', '-A']);
  return zsplit(git(wt, ['diff', '--cached', ...DIFF, '--name-only', '-z', m.base]));
}
// change.diff holds the bytes of `git diff --binary <DIFF> base commit` once there is a commit (staged until then): merge compares its hash
const diffFile = m => path.join(taskDir(m.id), 'change.diff');
function writeDiff(wt, m, commit = null) {
  const d = commit ? git(wt, ['diff', '--binary', ...DIFF, m.base, commit], { raw: true }) : git(wt, ['diff', '--cached', '--binary', ...DIFF, m.base], { raw: true });
  writeFile(diffFile(m), d); return d;
}
function removeWorktree(m) {
  const wt = wtOf(m);
  let st = null; try { st = fs.lstatSync(wt); } catch {}
  if (st && !st.isDirectory()) fs.rmSync(wt, { force: true });   // a symlink or a file in its place: removed, never followed
  else if (st && fs.existsSync(m.repo) && git(m.repo, ['worktree', 'remove', '--force', wt], { allowFail: true }) !== null) { git(m.repo, ['worktree', 'prune'], { allowFail: true }); return; }
  else if (st) fs.rmSync(wt, { recursive: true, force: true });
  if (fs.existsSync(m.repo)) git(m.repo, ['worktree', 'prune'], { allowFail: true });
}
// The test string is checked by the same guard as any command before /bin/sh runs it.
function guardSays(cmd, cwd) {
  const r = spawnSync(process.execPath, [path.join(BIN, 'wk-guard.mjs')], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: cmd }, cwd }), encoding: 'utf8', timeout: 20000,
    env: { ...process.env, CLAUDE_PROJECT_DIR: path.dirname(wkHome()), CLAUDE_PLUGIN_ROOT: path.resolve(BIN, '..') } });
  return r.status === 0 ? null : (String(r.stderr || '').trim() || 'the guard refused it');
}
const tail = (s, n) => String(s || '').replace(/\s+$/, '').split('\n').slice(-n).join('\n');

export function doneTask(o, now = new Date()) {
  metaOf(o.id);
  const r = withTaskLock(o.id, () => doneLocked(o, now));
  if (r && r.m && r.m.status && r.m.status !== 'taken') {
    const st = r.m.status;
    const event = st === 'queued' ? 'requeued' : st === 'merged' || st === 'verified' ? 'done' : r.code === 0 ? 'done' : 'failed';
    recordCrossing({ kind: 'task', id: r.m.id, from: r.m.model_used || r.m.worker || 'gemini', to: r.m.from || 'owner', event, title: r.m.title }, now);
  }
  return r;
}

// ---------------------------------------------------------------- hold, release (P2-277)
// The owner's hold: the checker's automatic requeue skips a held task and leaves its worktree. No --hours: until released.
export function holdTask(o, now = new Date()) {
  const m = metaOf(o.id);
  let until = null;
  if (o.hours !== undefined) {
    const h = Number(o.hours);
    if (!Number.isFinite(h) || h <= 0 || h > 24 * 365) bad('--hours needs a number above 0');
    until = new Date(now.getTime() + h * 3600000).toISOString();
  }
  const note = o.note !== undefined ? oneLine(o.note).slice(0, MAX_NOTE) : null;
  writeFile(path.join(taskDir(m.id), 'hold'), JSON.stringify({ at: now.toISOString(), until, note }) + '\n');
  return { m, code: 0, msg: `Held ${m.id}${until ? ` until ${until}` : ' until released (wk-task release ' + m.id + ')'}. The checker will not requeue it.` };
}
export function releaseTask(o) {
  const m = metaOf(o.id);
  const f = path.join(taskDir(m.id), 'hold');
  const had = fs.existsSync(f);
  fs.rmSync(f, { force: true });
  return { m, code: 0, msg: had ? `Released ${m.id}.` : `${m.id} was not held.` };
}
// A Claude job that ended before its task was done (a usage limit, the Stop switch, a crash) puts the task back in the queue: the
// work so far is saved first as a diff (change.diff and change.attempt<N>.diff, untracked files included), then the worktree
// goes and a fresh attempt may start. Only a task a Claude job holds; a diff that cannot be written leaves everything in place.
export function giveBackTask(o, now = new Date()) {
  metaOf(o.id);
  return withTaskLock(o.id, () => {
    const m = metaOf(o.id), rq = requeuedRefusal(m, o);
    if (rq) fail(rq);
    if (m.status !== 'taken' || m.worker !== 'claude') fail(`task ${m.id} is ${m.status}${m.status === 'taken' ? ', and no Claude job holds it' : ''}; giveback is for a task a Claude job took`);
    const wt = liveWt(m);
    if (wt) { if (stageAll(wt, m).length) writeDiff(wt, m); else fs.rmSync(diffFile(m), { force: true }); }
    const note = oneLine(o.note || 'the Claude job ended before the task was done').slice(0, MAX_NOTE);
    const r = requeueAfterMerge(m, now, note.replace(/[.\s]*$/, '.'), { lead: 'Given back', could: 'finish' });
    recordCrossing({ kind: 'task', id: m.id, from: 'claude', to: m.from || 'owner', event: r.code ? 'failed' : 'requeued', title: m.title }, now);
    return r;
  });
}
// P2-276 review: an agent from an earlier attempt (its task was requeued after it went quiet) must not hand in its work as
// the new attempt's: from attempt 2 on, done needs --attempt with the current number.
function requeuedRefusal(m, o) {
  const cur = attemptOf(m);
  const given = o.attempt === undefined ? null : (/^\d{1,4}$/.test(String(o.attempt)) ? Number(o.attempt) : NaN);
  if (given !== null && Number.isNaN(given)) bad('--attempt needs a whole number');
  const stale = given !== null ? given !== cur : cur >= 2;
  const gone = m.status === 'queued' && Number(m.requeue_count || 0) > 0;
  if (!stale && !gone) return null;
  const bk = lastBackup(m);
  const saved = bk || `${diffFile(m)} (if any; no worktree backup was needed)`;
  // No --attempt on a taken task at attempt 2+: it may be the current attempt's own worker.
  if (given === null && m.status === 'taken' && cur >= 2) {
    return `this task is on attempt ${cur}. If your brief named attempt ${cur}, run done again with --attempt ${cur}. If your brief named an earlier attempt, stop: the task was requeued and your earlier work is saved at ${saved}.`;
  }
  return `this task was requeued; your earlier work is saved at ${bk || `${diffFile(m)} (if any; no worktree backup was needed)`}. Stop here: the task is ${m.status === 'taken' ? `now attempt ${cur}` : 'back in the queue'}.`;
}
function doneLocked(o, now) {
  const m = metaOf(o.id);
  const rq = requeuedRefusal(m, o);
  if (rq) fail(rq);
  if (!['taken', 'failed', 'out-of-scope'].includes(m.status)) fail(`task ${m.id} is ${m.status}; done needs a taken task`);
  const wt = liveWt(m);
  if (!wt) fail(`the worktree of ${m.id} is gone`);
  if (killed()) throw new Stop(3, KILL_MSG());
  const c = config();
  const { v, seal } = sealedView(m);   // A-M2 (b): the allow list and the test as sealed at add, never a later meta.json
  if (o.modelUsed) m.model_used = oneLine(o.modelUsed).slice(0, 80);
  if (o.note !== undefined) { const n = multiLine(o.note); if (n.length > MAX_NOTE) bad(`the note is longer than ${MAX_NOTE} characters`); m.note = n || null; }
  m.done_at = now.toISOString(); m.worktree = wt;
  const files = stageAll(wt, m);
  const t = shortTitle(m.title, 120);
  const models = `Suggested model: ${m.model}. Model used: ${m.model_used || 'not given'}.`;
  const say = (title, lines, action) => addSuggestion({ from: 'watchkeeper', title, detail: [...lines, models, ...(m.note ? [`${workerName(m)}'s note: ${m.note}`] : [])].join('\n').slice(0, 4000), action }, now);
  if (!files.length) {
    m.status = 'no-change'; removeWorktree(m); saveMeta(m);
    say(`${workerName(m)} finished "${t}" with no change`, ['Nothing was changed, so there is nothing to merge.']);
    return { m, code: 0, msg: `No change in ${m.id}. The worktree is removed.` };
  }
  writeDiff(wt, m);
  const out = outOfScope(files, v.allow, hookDirs(v.repo, wt));
  const verify = { files, out_of_scope: out, test: null };
  if (out.length) {
    const n = nextTry(m);
    if (n < MAX_TRIES) {
      m.status = 'taken'; writeFile(path.join(taskDir(m.id), 'verify.json'), JSON.stringify(verify, null, 2) + '\n'); saveMeta(m);
      return { m, code: 1, msg: `Out of scope: ${out.slice(0, 10).join(', ')}. Change only the allowed files (${v.allow.join(', ')}). In the worktree, fix it and run done again (try ${n} of ${MAX_TRIES}).` };
    }
    m.status = 'out-of-scope'; writeFile(path.join(taskDir(m.id), 'verify.json'), JSON.stringify(verify, null, 2) + '\n'); saveMeta(m);
    say(`${workerName(m)} changed files outside "${t}"`, [`Files outside the allowed list (${v.allow.join(', ')}): ${out.slice(0, 20).join(', ')}${out.length > 20 ? ', …' : ''}.`, `Nothing was merged. The change is kept: discard it, or ${workerName(m)} can fix it and run done again.`]);
    return { m, code: 1, msg: `Out of scope: ${out.slice(0, 10).join(', ')}. Change only the allowed files (${v.allow.join(', ')}), then run done again.` };
  }
  if (v.test) {
    const refused = guardSays(v.test, wt);
    if (refused) verify.test = { cmd: v.test, code: null, tail: tail(refused, 40), refused: true };
    else {
      const timeoutMs = c.test_timeout_min * 60e3;
      const idleMs = Number(process.env.WK_TASK_TEST_IDLE_MS) || Math.min(timeoutMs, 5 * 60 * 1000);
      const r = runDetachedCommandSync(v.test, {
        cwd: wt,
        env: { ...process.env, WK_TASK_ID: m.id },
        timeoutMs,
        idleMs,
      });
      const timedOut = Boolean(r.timedOut);
      const stopNote = r.stalled
        ? `\n(stopped: test stalled with no output after ${Math.round(idleMs / 1000)}s)`
        : `\n(stopped after ${c.test_timeout_min} minutes)`;
      verify.test = {
        cmd: v.test,
        code: typeof r.status === 'number' ? r.status : null,
        tail: tail(`${r.stdout || ''}${r.stderr || ''}${timedOut ? stopNote : r.errorMessage ? `\n(${r.errorMessage})` : ''}`, 40),
      };
    }
  }
  writeFile(path.join(taskDir(m.id), 'verify.json'), JSON.stringify(verify, null, 2) + '\n');
  if (verify.test && verify.test.code !== 0) {
    const why = verify.test.refused ? 'was refused by the guard' : verify.test.code === null ? 'did not run to the end' : `exited ${verify.test.code}`;
    // a test the guard refuses can never pass, so it fails at once; any other failure gets MAX_TRIES tries
    const n = verify.test.refused ? MAX_TRIES : nextTry(m);
    if (n < MAX_TRIES) {
      m.status = 'taken'; saveMeta(m);
      return { m, code: 1, msg: `The test ${why}. Last lines:\n${tail(verify.test.tail, 15)}\nIn the worktree, fix it and run done again (try ${n} of ${MAX_TRIES}).` };
    }
    m.status = 'failed'; saveMeta(m);
    say(`${workerName(m)}'s work on "${t}" failed its test`, [`Test: ${v.test} (${why}).`, `Last lines:\n${tail(verify.test.tail, 10)}`, `Nothing was merged. ${workerName(m)} can fix it and run done again, or you discard it.`]);
    return { m, code: 1, msg: `The test ${why}. Last lines:\n${tail(verify.test.tail, 15)}\nFix it in the worktree and run done again.` };
  }
  // passed (or no test set): commit inside the worktree; the repository's own hooks run as usual
  if (git(wt, ['diff', '--cached', '--quiet'], { allowFail: true }) === null) {
    const who = (git(wt, ['config', 'user.email'], { allowFail: true }) || '').trim() ? [] : ['-c', 'user.name=Watchkeeper', '-c', 'user.email=watchkeeper@localhost'];
    try { git(wt, [...who, 'commit', '-q', '-m', `${workerName(m)}: ${shortTitle(m.title, 150)}`, '-m', `Watchkeeper task ${m.id}. ${models}`]); }
    catch (e) { m.status = 'failed'; saveMeta(m); say(`Watchkeeper could not commit "${t}"`, [e.message, 'Nothing was merged.']); return { m, code: 1, msg: `The commit failed: ${e.message}` }; }
  }
  m.commit = git(wt, ['rev-parse', 'HEAD']).trim();
  writeDiff(wt, m, m.commit);   // exactly what merge checks: the committed change (a commit hook may have changed it)
  m.status = 'verified'; delete m.merge_wait; saveMeta(m);
  // A-M3: a step of a planned run (sealed start commit) is never merged on its own; the run's own check decides
  if (v.start_base) {
    return { m, code: 0, msg: `Verified ${m.id}${v.test ? ': the test passes' : ' (no test set)'}. This task is a step of a planned run; the run's own check decides, and the run is merged from the panel once it passes.` };
  }
  const tc = testChangeReason(changesOf(v.repo, v.base, m.commit), v.test);   // A-M2 (a)
  m.test_change = tc;
  const policy = strictestPolicy(policyOf(v, c, seal), tc ? c.merge_policy.test_change : null);
  m.merge_policy_used = policy; saveMeta(m);   // automerge never loosens this later (a kind or test rewritten after done does not count)
  const tcLine = tc ? [tc] : [];
  if (policy === 'auto') {
    const r = autoMerge(m, now, 'auto');
    return { m: r.m, code: r.code, msg: `Verified ${m.id}${v.test ? ': the test passes' : ' (no test set)'}. ${r.msg}` };
  }
  if (policy === 'review') {
    m.review_at = now.toISOString(); saveMeta(m);
    recordCrossing({ kind: 'task', id: m.id, from: 'watchkeeper', to: 'claude', event: 'review', title: m.title }, now);
    const h = c.merge_policy.review_fallback_hours;
    const after = v.from === 'gemini' ? 'Gemini queued it itself, so Watchkeeper never merges it by itself: if nobody looks at it within ' + h + ' h, the owner gets a "Merge it?" card.'
      : `Watchkeeper merges it by itself after ${h} h unless Claude merges or discards it first.`;
    return { m, code: 0, msg: `Verified ${m.id}${v.test ? ': the test passes' : ' (no test set)'}. ${tc ? tc + ' ' : ''}Claude reviews it; ${after}` };
  }
  const sealLine = seal.ok ? [] : [`Watchkeeper will not merge it by itself: ${SEAL_WHY[seal.why] || SEAL_WHY.changed}.`];
  const s = say(`${workerName(m)} finished "${t}". ${v.test ? 'Tests pass' : 'No test was set'}. Merge it?`,
    [...sealLine, ...tcLine, `Files: ${files.slice(0, 30).join(', ')}${files.length > 30 ? ', …' : ''}.`, v.test ? `Test: ${v.test} (passed).` : 'No test was set for this task, so only the file check ran.'], { type: 'task-merge', ref: m.id });
  if (!seal.ok) { m.seal_card_at = now.toISOString(); saveMeta(m); }
  return { m, code: 0, msg: `Verified ${m.id}${v.test ? ': the test passes' : ' (no test set)'}. The owner sees it in the W panel as suggestion ${s.id}.` };
}

// ---------------------------------------------------------------- merge, discard
// P2-295: the tries counter of the current attempt (a requeued task starts again at 0)
function nextTry(m) {
  const a = attemptOf(m);
  if (m.done_tries_attempt !== a) { m.done_tries = 0; m.done_tries_attempt = a; }
  m.done_tries = (Number.isInteger(m.done_tries) && m.done_tries >= 0 ? m.done_tries : 0) + 1;
  return m.done_tries;
}
// The merge policy of a task: the strictest of the default, no_test (a task without a test), its kind's and its own --merge
// (A-M2 b: and ask when the seal is missing or changed; pass the sealed view and readSeal's result)
export const policyOf = (m, c = config(), seal = null) => {
  const p = c.merge_policy;
  return strictestPolicy(p.default, m.test ? null : p.no_test, p.kinds[m.kind], MERGE_POLICIES.includes(m.merge) ? m.merge : null, seal && !seal.ok ? 'ask' : null,
    m.from === 'gemini' ? 'review' : null);   // Gemini's own tasks: never merged without a look
};
// P2-295 A-M2 (a): a change to the tests themselves, or to what runs them, is raised to merge_policy.test_change.
// So is a change to any other existing file the test command names (a script it runs: `sh scripts/check.sh`, `node tools/check.mjs`;
// the rule cannot tell a script from a file the command only reads, so both wait for a look).
// changes: [{status: 'A'|'M'|'D'|..., path, added: [lines], removed: [lines], before?, after?}] (before/after: package.json text).
// Returns null, or one plain line naming at most 30 files. Pure: changesOf reads the change from git.
const TEST_DIRS = new Set(['test', 'tests', '__tests__', 'spec']);
// A test file by its own name (a.test.js, a_test.go, test_a.py), wherever it lies
const isTestNamed = b => /\.(test|spec)\./.test(b) || /_test\./.test(b) || /^test_.*\.py$/.test(b) || b === 'conftest.py';
export const isTestFile = p => { const parts = String(p).split('/'); const b = parts.pop();
  return parts.some(d => TEST_DIRS.has(d)) || isTestNamed(b); };
const RUNNER_FILES = new Set(['Makefile', 'makefile', 'GNUmakefile', 'pyproject.toml', 'setup.cfg', 'tox.ini', 'pytest.ini']);
const isRunnerFile = p => { const b = path.posix.basename(p); return RUNNER_FILES.has(b) || /^(jest|vitest|mocha)\.config\./.test(b) || /^\.mocharc/.test(b) || p.startsWith('.github/workflows/'); };
// A line added to a test file that switches tests off or ends the run early: a bare `exit` or `exit 0` line (shell),
// a bare `exit()`, `exit(0)` or `quit()` line, sys.exit( and os._exit( (Python), os.Exit( (Go), process.exit (JavaScript).
// `exit 1` in a failure branch is plain.
const SWITCH_OFF = /\.(only|skip|todo)\b|\bxit\b|\bxdescribe\b|process\.exit|pytest\.skip|skipTest|unittest\.skip|xfail|\bsys\.exit\s*\(|\bos\._exit\s*\(|\bos\.Exit\s*\(|^\s*exit(?:\s+0)?\s*;?\s*$|^\s*(?:exit|quit)\s*\(\s*0?\s*\)\s*;?\s*$/;
const DEP_MAPS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
const pkgRest = s => { const j = JSON.parse(s); if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('not an object'); for (const k of DEP_MAPS) delete j[k]; return JSON.stringify(j); };
export function testChangeReason(changes, testCmd) {
  const named = new Set(String(testCmd || '').split(/[\s;&|()<>'"`=]+/).filter(Boolean).map(t => t.replace(/^\.\//, '')));
  const hit = []; const byName = [];
  for (const ch of changes || []) {
    const p = String(ch.path || ''); const st = String(ch.status || 'M')[0];
    const added = ch.added || []; const removed = ch.removed || [];
    let raise = Boolean(ch.unreadable); let namedOnly = false;
    if (isRunnerFile(p)) raise = true;
    // An existing file the test command names waits for a look when it changes: the command may run it. A test file by its
    // own name (`node --test test/a.test.js`) follows the test-file rule below instead: tests added to the very file the
    // command runs are a plain addition (the documented rule), and a removed line or an early exit there still raises.
    else if (st !== 'A' && named.has(p) && !isTestNamed(path.posix.basename(p))) { raise = true; namedOnly = true; }
    else if (path.posix.basename(p) === 'package.json' && st !== 'A') {
      if (st === 'D') raise = true;
      else { try { raise = pkgRest(ch.before ?? '') !== pkgRest(ch.after ?? ''); } catch { raise = true; } }
    }
    if (!raise && isTestFile(p)) {
      if (st === 'D' || st === 'R' || st === 'T') raise = true;
      else if (st !== 'A' && removed.length) raise = true;
      else if (added.some(l => SWITCH_OFF.test(l))) raise = true;
    }
    if (raise) (namedOnly ? byName : hit).push(p);
  }
  if (!hit.length && !byName.length) return null;
  const list = a => `${a.slice(0, 30).join(', ')}${a.length > 30 ? ', …' : ''}`;
  return [hit.length ? `It changes the tests or what runs them: ${list(hit)}.` : '',
    byName.length ? `It changes a file the test command names: ${list(byName)}.` : ''].filter(Boolean).join(' ');
}
// The change between base and commit as git shows it (no rename detection: a rename is a delete plus an add)
export function changesOf(repo, base, commit) {
  const raw = git(repo, ['-c', 'core.quotePath=false', 'diff', '--no-renames', '--name-status', '-z', base, commit], { allowFail: true });
  if (raw === null) return [{ status: 'M', path: '(git could not show the change)', added: [], removed: [], unreadable: true }];
  const f = raw.split('\0'); const out = [];
  for (let i = 0; i + 1 < f.length; i += 2) {
    const status = f[i]; const p = f[i + 1]; if (!status || !p) continue;
    const ch = { status, path: p, added: [], removed: [] };
    if (isTestFile(p)) {
      const d0 = git(repo, ['-c', 'core.quotePath=false', 'diff', '--no-renames', '-U0', base, commit, '--', p], { allowFail: true });
      if (d0 === null) ch.unreadable = true;
      const d = d0 || '';
      let body = false;
      for (const l of d.split('\n')) {
        if (l.startsWith('@@')) { body = true; continue; }
        if (!body) continue;
        if (l.startsWith('+')) ch.added.push(l.slice(1)); else if (l.startsWith('-')) ch.removed.push(l.slice(1));
      }
    }
    if (path.posix.basename(p) === 'package.json') {
      ch.before = git(repo, ['show', `${base}:${p}`], { allowFail: true });
      ch.after = git(repo, ['show', `${commit}:${p}`], { allowFail: true });
    }
    out.push(ch);
  }
  return out;
}
// Everything a merge checks before git merge, from git (meta.json is a plain file Gemini could rewrite; only the change the
// owner can view, change.diff, merges). { kind: 'ok' | 'refuse' (the task itself is wrong) | 'wait' (the repository is busy), msg, touched }
function mergeChecks(m) {
  if (killed()) throw new Stop(3, KILL_MSG());
  if (!fs.existsSync(m.repo)) fail(`the repository ${m.repo} is gone`);
  const refuse = why => ({ kind: 'refuse', msg: `Watchkeeper did not merge this task: ${why} Nothing was changed.` });
  const wait = msg => ({ kind: 'wait', msg });
  if (!SHA.test(String(m.base)) || !SHA.test(String(m.commit)) || !Array.isArray(m.allow) || !m.allow.length || !m.allow.every(g => typeof g === 'string')) return refuse('its record is damaged.');
  const parent = (git(m.repo, ['rev-parse', '-q', '--verify', `${m.commit}^`], { allowFail: true }) || '').trim();
  const count = (git(m.repo, ['rev-list', '--count', `${m.base}..${m.commit}`], { allowFail: true }) || '').trim();
  if (parent !== m.base || count !== '1') return refuse('the change is not one commit on the version Gemini started from.');
  if (git(m.repo, ['merge-base', '--is-ancestor', m.base, 'HEAD'], { allowFail: true }) === null) return refuse('the version Gemini started from is not in your branch.');
  const touched = zsplit(git(m.repo, ['diff', ...DIFF, '--name-only', '-z', m.base, m.commit]));
  const out = outOfScope(touched, m.allow, hookDirs(m.repo, liveWt(m)));
  if (out.length) return refuse(`it changes files outside the task (${out.slice(0, 5).join(', ')}${out.length > 5 ? ', …' : ''}).`);
  let saw = null; try { if (fs.lstatSync(diffFile(m)).isFile()) saw = fs.readFileSync(diffFile(m)); } catch {}
  if (!saw) return refuse('the change you can view (change.diff) is missing.');
  if (sha256(git(m.repo, ['diff', '--binary', ...DIFF, m.base, m.commit], { raw: true })) !== sha256(saw)) return refuse('the commit is not the change you can view.');
  if (git(m.repo, ['diff', '--cached', '--quiet'], { allowFail: true }) === null) return { ...wait('You have staged changes in the repository. Commit or unstage them, then press OK again.'), reason: 'staged', files: zsplit(git(m.repo, ['diff', '--cached', '--name-only', '-z'], { allowFail: true }) || '').slice(0, 10) };
  const dirty = zsplit(git(m.repo, ['status', '--porcelain', '-z', '--untracked-files=all', '--', ...touched.map(literal)])).map(x => x.slice(3)).filter(Boolean);
  if (dirty.length) return { ...wait(`your repository has uncommitted changes to ${dirty.slice(0, 5).join(', ')}${dirty.length > 5 ? ', …' : ''}. Commit or stash them, then merge again.`), reason: 'dirty', files: dirty.slice(0, 10) };
  if (git(m.repo, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { allowFail: true })) return { ...wait('a merge is already in progress in your repository; finish or abort it first'), reason: 'merge-in-progress' };
  return { kind: 'ok', touched };
}
// FA2-5: the owner's merge and discard run under the task lock (as take, done and the automatic merge do), and the merge also
// under the repository lock, so they never run in the middle of a check, a merge or a discard of the same task. No caller
// holds either lock when it calls them (wk-suggest holds only the suggestions lock).
export const busyMsg = id => `task ${id} is busy: another Watchkeeper command (a check, a merge or a discard) is working on it; try again in a minute`;
function underTaskLocks(id, fn) {
  try { return withTaskLock(id, fn, { waitMs: 2000 }); }
  catch (e) {
    if ((e instanceof Stop && /is busy/.test(e.message)) || (!(e instanceof Stop) && /holds the lock/.test(String(e && e.message)))) fail(busyMsg(id));
    throw e;
  }
}
export function mergeTask(o, now = new Date()) {
  const first = metaOf(o.id);
  return underTaskLocks(first.id, () => withLock(repoLockFile(first.repo), () => mergeTaskLocked(o, now), { waitMs: 2000, staleMs: repoLockStaleMs(config()) }));
}
function mergeTaskLocked(o, now) {
  const m = metaOf(o.id);
  if (m.status !== 'verified') fail(`task ${m.id} is ${m.status}; only a verified task can be merged`);
  const ck = mergeChecks(m);
  if (ck.kind !== 'ok') fail(ck.msg);
  try { git(m.repo, ['merge', '--no-edit', m.commit]); }
  catch (e) {
    if (git(m.repo, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { allowFail: true })) {
      git(m.repo, ['merge', '--abort'], { allowFail: true });
      m.status = 'conflict'; m.note = [m.note, `Merge conflict on ${now.toISOString()}: nothing was merged.`].filter(Boolean).join('\n').slice(0, MAX_NOTE); saveMeta(m);
      return { m, code: 1, msg: `The change conflicts with your repository, so the merge was undone and nothing changed. The change stays in ${wtOf(m)}.` };
    }
    fail(`the merge did not start: ${e.message.replace(/^git merge: /, '')}`);
  }
  // P2-295: the same record an automatic merge keeps, so the panel can tell the two apart and wk-task undo knows the commit
  m.status = 'merged'; m.merged_at = now.toISOString(); m.merged_by = 'manual'; m.merge_commit = mergeCommitOf(m, headOf(m.repo)); m.merged_into = branchOf(m.repo);
  delete m.merge_wait; removeWorktree(m); saveMeta(m);
  return { m, code: 0, msg: `Merged ${m.id} into ${m.repo} (${m.commit.slice(0, 12)}). Nothing was pushed.` };
}

// ---------------------------------------------------------------- automatic merge (P2-295)
const repoLockFile = repo => path.join(wkHome(), 'locks', `repo-${sha256(path.resolve(String(repo)))}.lock`);
const ID_GIT = ['-c', 'user.name=Watchkeeper', '-c', 'user.email=watchkeeper@localhost'];
const headOf = repo => (git(repo, ['rev-parse', '--verify', 'HEAD'], { allowFail: true }) || '').trim();
// The branch checked out in the repository; null when HEAD is on no branch (detached)
const branchOf = repo => (git(repo, ['symbolic-ref', '--short', '-q', 'HEAD'], { allowFail: true }) || '').trim() || null;
// The commit that brought the task's change into the branch: the task's own commit after a fast-forward, the merge commit when
// git made one. In every other case (the change was already in the branch, the branch moved in the same moment, a rewritten
// meta.json) it is the task's own commit, so an undo can never revert somebody else's commit.
function mergeCommitOf(m, head) {
  if (!SHA.test(String(head)) || head === m.commit) return m.commit;
  const ps = (git(m.repo, ['rev-list', '--parents', '-n', '1', head], { allowFail: true }) || '').trim().split(/\s+/).slice(1);
  return ps.length === 2 && ps[1] === m.commit ? head : m.commit;
}
const verifyDir = m => path.join(worktreesDir(), `${m.id}.verify`);
function dropVerify(m, vwt) {
  if (fs.existsSync(m.repo)) git(m.repo, ['worktree', 'remove', '--force', vwt], { allowFail: true });
  try { fs.rmSync(vwt, { recursive: true, force: true }); } catch {}
  if (fs.existsSync(m.repo)) git(m.repo, ['worktree', 'prune'], { allowFail: true });
}
// Your branch moved since Gemini started: merge the change onto HEAD in a throwaway worktree (<id>.verify, always removed) and
// run the task's test there. { ok } or { ok: false, why }. No test set: only a clean merge is checked.
function verifyMerged(m, head, c) {
  const vwt = verifyDir(m), exFile = path.join(taskDir(m.id), 'verify-exclude');
  dropVerify(m, vwt);
  try {
    ensureDir(worktreesDir());
    if (git(m.repo, ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--detach', '-q', vwt, head], { allowFail: true }) === null) return { ok: false, why: 'the check folder could not be made', soft: true };
    if (git(vwt, [...ID_GIT, '-c', 'core.hooksPath=/dev/null', 'merge', '--no-edit', '-q', m.commit], { allowFail: true }) === null) return { ok: false, why: 'the change conflicts with your branch' };
    if (!m.test) return { ok: true };
    const refused = guardSays(m.test, vwt);
    if (refused) return { ok: false, why: `the guard refused the test (${oneLine(refused).slice(0, 200)})` };
    const env = { ...process.env, WK_TASK_ID: m.id };
    const links = linkDeps(m, vwt, c.verify_links);
    if (links.length) excludeLinks(env, links, exFile);
    const timeoutMs = c.test_timeout_min * 60e3;
    const idleMs = Number(process.env.WK_TASK_TEST_IDLE_MS) || Math.min(timeoutMs, 5 * 60 * 1000);
    const r = runDetachedCommandSync(m.test, { cwd: vwt, env, timeoutMs, idleMs });
    if (r.status === 0 && !r.timedOut) return { ok: true };
    if (!r.timedOut) { const line = envMissing(r, vwt); if (line) return { ok: false, env: true, line }; }
    const how = r.timedOut ? (r.stalled ? 'stalled with no output' : `ran over ${c.test_timeout_min} minutes`) : typeof r.status === 'number' ? `exited ${r.status}` : 'did not run to the end';
    return { ok: false, why: `the test ${how} on your branch with the change merged. Last lines:\n${tail(`${r.stdout || ''}${r.stderr || ''}`, 10)}` };
  } finally { dropVerify(m, vwt); try { fs.rmSync(exFile, { force: true }); } catch {} }
}
// Fix 3: the verify copy borrows installed dependencies, and nothing else. For each name in the config's verify_links
// (default node_modules, .venv, venv) that is neither tracked nor present in the copy: the folder in Gemini's working
// folder, when it is git-ignored there and really inside it; else your repository's own folder of that name, when it is
// git-ignored there and really inside it. Build output (dist, build, target) is never borrowed: a test that runs built
// files has to build them from the merged source, or the check would pass on Gemini's old build. The links go with the
// copy (git worktree remove and rmSync delete a link, never what it points to). Not on Windows, where removing a folder
// can follow a link. Returns the linked names.
function depFolder(dir, name) {
  if (!dir) return null;
  try {
    const root = fs.realpathSync(dir), src = path.join(dir, name);
    fs.lstatSync(src);
    if (git(dir, ['check-ignore', '-q', '--', name], { allowFail: true }) === null) return null;   // not git-ignored there
    const real = fs.realpathSync(src);
    return real.startsWith(root + path.sep) && fs.statSync(real).isDirectory() ? real : null;
  } catch { return null; }
}
function linkDeps(m, vwt, names) {
  const out = [];
  if (process.platform === 'win32' || !Array.isArray(names)) return out;
  for (const name of names) {
    const dst = path.join(vwt, name);
    try { fs.lstatSync(dst); continue; } catch {}   // already there
    if ((git(vwt, ['ls-files', '-z', '--', literal(name)], { allowFail: true }) || '') !== '') continue;   // tracked in the copy
    const real = depFolder(liveWt(m), name) || depFolder(m.repo, name);
    if (!real) continue;
    try { fs.symlinkSync(real, dst); out.push(name); } catch {}
  }
  return out;
}
// A linked worktree shares info/exclude with your repository, so the links are kept out of git in the copy through the test's
// own environment instead: an extra excludes file (your global excludes plus the links), given by GIT_CONFIG_* for the test
// only. A `git add -A` in the copy then skips them, and your repository's files are not touched.
function excludeLinks(env, links, file) {
  let base = '';
  const gl = (git(os.homedir(), ['config', '--global', '--path', '--get', 'core.excludesFile'], { allowFail: true }) || '').trim()
    || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'git', 'ignore');
  try { base = fs.readFileSync(gl, 'utf8'); } catch {}
  writeFile(file, `${base}${base && !base.endsWith('\n') ? '\n' : ''}${links.map(n => `/${n}`).join('\n')}\n`);
  const n = Math.max(0, Number(env.GIT_CONFIG_COUNT) || 0);
  Object.assign(env, { [`GIT_CONFIG_KEY_${n}`]: 'core.excludesFile', [`GIT_CONFIG_VALUE_${n}`]: file, GIT_CONFIG_COUNT: String(n + 1) });
}
// The verify test could not run because a tool or an installed module is missing: the matching line, or null. A missing
// file of the project itself is not this (a relative or absolute path, or a name whose first part is a file or folder of
// the copy): there the merged change is broken, so the task goes back to Gemini. This only sorts a test that failed
// into "waits for you" or "back to Gemini"; it never turns a failure into a pass.
const ENV_NODE = /Cannot find (?:module|package) ['"]([^'"]+)['"]/, ENV_PY = /No module named ['"]?([A-Za-z_][\w.]*)/;
const ownPath = n => /^(?:\.{1,2}(?:[\/\\]|$)|[\/\\]|[A-Za-z]:[\/\\]|file:)/.test(n);
function inCopy(vwt, first, exts) {
  if (!/^[\w@.-]+$/.test(first) || first === '.' || first === '..') return false;
  return ['', 'src'].some(d => ['', ...exts].some(x => { try { fs.lstatSync(path.join(vwt, d, first + x)); return true; } catch { return false; } }));
}
export function envMissing(r, vwt) {
  const lines = `${r.stdout || ''}\n${r.stderr || ''}`.split('\n').map(s => s.trim()).filter(Boolean);
  for (const s of lines) {
    if (/command not found/.test(s)) return oneLine(s);
    const n = s.match(ENV_NODE);
    if (n) { if (ownPath(n[1]) || inCopy(vwt, n[1].split('/')[0], ['.js', '.mjs', '.cjs', '.ts'])) continue; return oneLine(s); }
    const p = s.match(ENV_PY);
    if (p) { if (inCopy(vwt, p[1].split('.')[0], ['.py'])) continue; return oneLine(s); }
  }
  if (r.status === 127) return oneLine(lines[lines.length - 1] || 'a command was not found (exit code 127)');
  return null;
}
// One line of at most 300 characters, a whole sentence with its step: the checker shows it to the owner as it is.
export function envWaitMsg(m, line) {
  const head = 'The test could not run on your branch (';
  let step = `). Install what is missing, or run the task's test yourself in ${m.repo} and merge by hand: wk-task merge ${m.id}.`;
  // a very long repository path: the shorter step, so the missing name still fits in 300 characters
  if (300 - head.length - step.length < 60) step = `). Install what is missing, or run the task's test yourself and merge by hand: wk-task merge ${m.id}.`;
  const room = 300 - head.length - step.length, l = oneLine(line).replace(/[.\s]+$/, '');
  // the name of what is missing sits at the end of the line (sh: ...: cmd: command not found; No module named 'x'): keep the end
  return `${head}${l.length > room ? '...' + l.slice(l.length - room + 3) : l}${step}`;
}
// Like the watchdog's requeue: the change is saved as change.attempt<N>.diff, the worktree and the claim are removed, and the
// task goes back in the queue for a fresh attempt. After AUTO_REQUEUE_CAP requeues the task ends failed.
// P2-295's way back, also used by giveback below: what says what did not happen, in the messages.
function requeueAfterMerge(m, now, note, { lead = 'Not merged', could = 'merge' } = {}) {
  const sealOk = readSeal(m.id, m).ok;   // read before the base is cleared
  const n = attemptOf(m);
  try { if (fs.lstatSync(diffFile(m)).isFile()) fs.copyFileSync(diffFile(m), path.join(taskDir(m.id), `change.attempt${n}.diff`)); } catch {}
  removeWorktree(m);
  fs.rmSync(path.join(taskDir(m.id), 'claim'), { force: true });
  const t = shortTitle(m.title, 120);
  if ((Number(m.requeue_count) || 0) >= AUTO_REQUEUE_CAP) {
    m.status = 'failed'; m.requeue_note = note; delete m.merge_wait; saveMeta(m);
    addSuggestion({ from: 'watchkeeper', title: `Watchkeeper could not ${could} "${t}"`, detail: [note, `It was requeued ${AUTO_REQUEUE_CAP} times, so it stops here. Nothing was merged. The last change is in change.attempt${n}.diff.`].join('\n').slice(0, 4000) }, now);
    return { m, code: 1, msg: `${lead}: ${note} The task was requeued ${AUTO_REQUEUE_CAP} times, so it ends failed.` };
  }
  Object.assign(m, { status: 'queued', taken_at: null, worktree: null, base: null, stalled_at: null, stall_note: null, stalled_suggestion_id: null,
    last_activity_at: null, claim_nonce: null, worker: null, commit: null, merge_wait: null, requeue_count: (Number(m.requeue_count) || 0) + 1, attempt: n + 1,
    last_recovered_at: now.toISOString(), requeue_note: note, done_tries: 0 });
  delete m.start_base;
  saveMeta(m);
  if (sealOk) writeSeal(m.id, sealFieldsOf(m), null);   // A-M2 (b): an intact seal follows the requeue (pin cleared); a bad one stays bad
  return { m, code: 0, msg: `${lead}: ${note} The task is back in the queue for attempt ${n + 1}; the earlier change is saved as change.attempt${n}.diff.` };
}
export const noPinMsg = m => `Gemini started this task while the repository was on no branch, so Watchkeeper cannot tell where the change belongs; check out the branch you want and merge it yourself: wk-task merge ${m.id}.`;
function mergeWait(m, now, reason, msg, files = []) {
  m.merge_wait = { reason: oneLine(reason).slice(0, 300), at: now.toISOString(), msg: oneLine(msg).slice(0, 300), files: (Array.isArray(files) ? files : []).slice(0, 10) }; saveMeta(m);
  return { m, code: 0, msg: `Verified, not merged yet: ${msg} Watchkeeper tries again by itself (wk-task automerge).` };
}
// A-S1: the repository lock must outlive the verify test it covers (test timeout plus five minutes), or a second
// command would take it over mid-test.
export function repoLockStaleMs(c) { return (Number(c && c.test_timeout_min) || 10) * 60e3 + 300e3; }
// The automatic merge of a verified task (policy auto, or review once its time ran out). The caller holds the task lock.
// opts.allowVerify === false: the throwaway verify test already ran for another task in this automerge call, so a task
// that needs it is skipped ({skip: true}, no merge_wait). opts.didVerify is set when this call ran the verify test.
export const VERIFY_NEXT_PASS = 'another change was checked in this pass; next pass';
export const CHECKING_MSG = 'Watchkeeper is checking this change against your branch.';
export function autoMerge(m, now = new Date(), why = 'auto', opts = {}) {
  const c = config();
  let res;
  try {
    res = withLock(repoLockFile(m.repo), () => autoMergeLocked(m, now, why, c, opts), { waitMs: 2000, staleMs: repoLockStaleMs(c) });
  } catch (e) {
    dropChecking(m);
    if (e instanceof Stop || !/holds the lock/.test(String(e && e.message))) throw e;
    return mergeWait(m, now, 'repository busy', 'another Watchkeeper command is working in this repository.');
  }
  dropChecking(m);
  return res;
}
// A 'checking' wait never outlives the check: whatever the check ended with has replaced it, or it is removed here
function dropChecking(m) { if (m.merge_wait && m.merge_wait.reason === 'checking') { delete m.merge_wait; saveMeta(m); } }
// Does this verified task need the throwaway verify test to merge now (its branch moved since the pinned base)?
function needsVerify(id) {
  try {
    const m = metaOf(id);
    if (m.status !== 'verified' || !SHA.test(String(m.commit || ''))) return false;
    const sv = sealedView(m).v, head = headOf(m.repo);
    if (!sv.base || !head || head === sv.base) return false;
    return git(m.repo, ['merge-base', '--is-ancestor', m.commit, 'HEAD'], { allowFail: true }) === null;
  } catch { return false; }
}
function autoMergeLocked(m, now, why, c, opts = {}) {
  let mine = false;
  // A-M2 (b): an unwatched merge decides on the sealed settings and the pinned base, never on meta.json alone
  const seal = readSeal(m.id, m);
  if (!seal.ok) { sealCard(m, seal, now); return { m, code: 0, msg: `Verified, not merged: Watchkeeper will not merge it by itself (${SEAL_WHY[seal.why] || SEAL_WHY.changed}). Merge or discard it from the panel.` }; }
  const sv = sealedView(m).v;
  for (let round = 0; round < 2; round++) {
    const ck = mergeChecks(sv);
    if (ck.kind === 'refuse') {
      m.auto_merge_refused = { reason: oneLine(ck.msg).slice(0, 300), at: now.toISOString() }; saveMeta(m);
      addSuggestion({ from: 'watchkeeper', title: `Watchkeeper did not merge "${shortTitle(m.title, 120)}"`, detail: `${ck.msg}\nThe task stays verified; merge or discard it yourself (wk-task merge ${m.id} or wk-task discard ${m.id}).` }, now);
      return { m, code: 1, msg: ck.msg };
    }
    if (ck.kind === 'wait') return mergeWait(m, now, ck.reason, ck.msg, ck.files);
    // A merge nobody watches lands only on the branch the task started from, and never on a detached HEAD (easy to lose).
    // The owner's own merge (wk-task merge) has no such limit.
    const br = branchOf(m.repo), pin = typeof sv.base_branch === 'string' && sv.base_branch ? sv.base_branch : null, pinName = pin && oneLine(pin).slice(0, 120);
    // FA2-4: no pinned branch (take ran on a detached HEAD): nobody can tell where the change belongs, so it never merges
    // by itself. A change that is already in the checked-out branch (you merged it by hand) is still recorded below.
    const noPin = () => ({ ...mergeWait(m, now, 'no branch', noPinMsg(m)), msg: `Verified, not merged: ${noPinMsg(m)}` });
    if (!br) return pin ? mergeWait(m, now, 'no branch', `your repository is on no branch right now (a detached HEAD), so a merge there would be easy to lose. Watchkeeper merges it when "${pinName}" is checked out again.`) : noPin();
    if (pin && br !== pin) return mergeWait(m, now, 'other branch', `your repository is on the branch "${oneLine(br).slice(0, 120)}", and Gemini started this task on "${pinName}". Watchkeeper merges it when "${pinName}" is checked out again; to merge it into the current branch yourself: wk-task merge ${m.id}.`);
    // Already in the branch (merged by hand, or a merge that was cut off before it was recorded): record it, merge nothing
    if (git(m.repo, ['merge-base', '--is-ancestor', m.commit, 'HEAD'], { allowFail: true }) !== null) return recordMerged(m, now, 'found', c, br);
    if (!pin) return noPin();
    const head = headOf(m.repo);
    if (head !== sv.base) {
      if (opts.allowVerify === false && !mine) {
        if (m.merge_wait) { delete m.merge_wait; saveMeta(m); }   // an older wait no longer says what holds the task
        return { m, code: 0, skip: true, msg: VERIFY_NEXT_PASS };
      }
      mine = true; opts.didVerify = true;
      m.verify_checked_at = now.toISOString();
      m.merge_wait = { reason: 'checking', at: now.toISOString(), msg: CHECKING_MSG, files: [] }; saveMeta(m);
      const v = verifyMerged(sv, head, c);
      if (headOf(m.repo) !== head) continue;   // your branch moved while the check ran: once more
      if (!v.ok) {
        if (v.env) return mergeWait(m, now, 'environment', envWaitMsg(m, v.line));
        if (v.soft) return mergeWait(m, now, 'check folder', `${v.why}.`);
        return requeueAfterMerge(m, now, `${v.why.split('\n')[0]}.`.replace(/\.\.$/, '.') + (v.why.includes('\n') ? `\n${v.why.split('\n').slice(1).join('\n')}` : ''));
      }
      if (headOf(m.repo) !== head) continue;
    }
    const who = (git(m.repo, ['config', 'user.email'], { allowFail: true }) || '').trim() ? [] : ID_GIT;
    try { git(m.repo, [...who, 'merge', '--no-edit', m.commit]); }
    catch (e) {
      if (git(m.repo, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { allowFail: true })) {
        git(m.repo, ['merge', '--abort'], { allowFail: true });
        return requeueAfterMerge(m, now, 'the change conflicts with your branch.');
      }
      return mergeWait(m, now, 'merge did not start', `the merge did not start (${oneLine(e.message.replace(/^git merge: /, '')).slice(0, 200)}).`);
    }
    return recordMerged(m, now, why, c, br);
  }
  return mergeWait(m, now, 'branch kept moving', 'your branch kept moving while Watchkeeper checked the change.');
}
// The record of a merge Watchkeeper made (why: auto | review-fallback) or found already in the branch (why: found): the commit
// an undo reverts, who merged, the branch, one info line for the owner with the undo command, and a crossing for Claude.
function recordMerged(m, now, why, c, br) {
  m.merge_commit = mergeCommitOf(m, headOf(m.repo)); m.status = 'merged'; m.merged_at = now.toISOString(); m.merged_by = why; m.merged_into = br;
  delete m.merge_wait; removeWorktree(m); saveMeta(m);
  const t = shortTitle(m.title, 120), found = why === 'found';
  const how = found ? 'The change was already in your branch, so Watchkeeper merged nothing and only recorded it.'
    : why === 'review-fallback' ? `Claude did not review it within ${c.merge_policy.review_fallback_hours} h, so Watchkeeper merged it by itself.` : 'Watchkeeper merged it by itself (merge policy auto).';
  try {
    addSuggestion({ from: 'watchkeeper', title: found ? `Watchkeeper found "${t}" already merged` : `Watchkeeper merged "${t}"`,
      detail: [how, `Repository: ${m.repo}, branch ${oneLine(br).slice(0, 120)}. Commit: ${m.merge_commit.slice(0, 12)}. Nothing was pushed.`, `To undo it: wk-task undo ${m.id}`].join('\n') }, now);
  } catch {}
  recordCrossing({ kind: 'task', id: m.id, from: 'watchkeeper', to: 'claude', event: 'merged', title: m.title }, now);
  if (found) return { m, code: 0, msg: `${m.id} was already in ${m.repo} (${m.merge_commit.slice(0, 12)}), so nothing was merged; it is recorded as merged. To undo it: wk-task undo ${m.id}` };
  return { m, code: 0, msg: `Merged ${m.id} into ${m.repo} (${m.merge_commit.slice(0, 12)}). ${why === 'review-fallback' ? 'The review time ran out. ' : ''}Nothing was pushed. To undo it: wk-task undo ${m.id}` };
}
// wk-task undo <id>: reverts a merged task with git revert (-m 1 for a merge commit). Never pushes.
export const undoConflictMsg = (m, sha, files) => `the undo of ${m.id} conflicts with later changes in ${files.slice(0, 10).join(', ')}${files.length > 10 ? `, and ${files.length - 10} more` : ''}. The revert was aborted, so your tree is as before. To undo it anyway, run git revert ${sha.slice(0, 12)} in ${m.repo} yourself and resolve the conflict, or leave the change in.`;
export function undoTask(o, now = new Date()) {
  metaOf(o.id);
  return withTaskLock(o.id, () => {
    const m = metaOf(o.id);
    if (m.status !== 'merged') fail(`task ${m.id} is ${m.status}; only a merged task can be undone`);
    if (m.undone_at) fail(`task ${m.id} was already undone (${m.undo_commit || 'no commit'})`);
    if (!fs.existsSync(m.repo)) fail(`the repository ${m.repo} is gone`);
    // Only the task's own commit, or the merge commit git made for it, is ever reverted: the record is checked against git
    const own = SHA.test(String(m.commit)) ? m.commit : null;
    const sha = own && SHA.test(String(m.merge_commit)) ? mergeCommitOf(m, m.merge_commit) : own;
    if (!sha || git(m.repo, ['cat-file', '-e', `${sha}^{commit}`], { allowFail: true }) === null) fail(`task ${m.id} names no merge commit in ${m.repo}`);
    if (git(m.repo, ['merge-base', '--is-ancestor', sha, 'HEAD'], { allowFail: true }) === null) fail(`the merge of ${m.id} is not in your branch, so there is nothing to undo here`);
    if (git(m.repo, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { allowFail: true })) fail('a merge is in progress in your repository; finish or abort it first');
    if (git(m.repo, ['rev-parse', '-q', '--verify', 'REVERT_HEAD'], { allowFail: true })) fail('a revert is in progress in your repository; finish or abort it first');
    const touched = SHA.test(String(m.base)) && SHA.test(String(m.commit)) ? zsplit(git(m.repo, ['diff', ...DIFF, '--name-only', '-z', m.base, m.commit], { allowFail: true })) : [];
    const dirty = touched.length ? zsplit(git(m.repo, ['status', '--porcelain', '-z', '--untracked-files=all', '--', ...touched.map(literal)])).map(x => x.slice(3)).filter(Boolean) : [];
    if (dirty.length) fail(`your repository has uncommitted changes to ${dirty.slice(0, 10).join(', ')}${dirty.length > 10 ? `, and ${dirty.length - 10} more` : ''}. Commit or stash them, then undo again; nothing was changed.`);
    if (git(m.repo, ['diff', '--cached', '--quiet'], { allowFail: true }) === null) fail('You have staged changes in the repository. Commit or unstage them, then undo again.');
    const parents = (git(m.repo, ['rev-list', '--parents', '-n', '1', sha]) || '').trim().split(/\s+/).length - 1;
    const who = (git(m.repo, ['config', 'user.email'], { allowFail: true }) || '').trim() ? [] : ID_GIT;
    // P2-295: the failures told apart. A conflict: the unmerged paths are read before the abort; anything else: git's first line.
    const rv = spawnSync('git', ['-C', m.repo, ...who, 'revert', '--no-edit', ...(parents >= 2 ? ['-m', '1'] : []), sha], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', GIT_OPTIONAL_LOCKS: '0', GIT_EDITOR: 'true' } });
    if (rv.status !== 0) {
      const unmerged = zsplit(git(m.repo, ['diff', '--name-only', '-z', '--diff-filter=U'], { allowFail: true }) || '');
      const inRevert = !!git(m.repo, ['rev-parse', '-q', '--verify', 'REVERT_HEAD'], { allowFail: true });
      if (inRevert || unmerged.length) git(m.repo, ['revert', '--abort'], { allowFail: true });
      if (unmerged.length) fail(undoConflictMsg(m, sha, unmerged));
      const first = String(rv.error ? rv.error.message : `${rv.stderr || ''}\n${rv.stdout || ''}`).split('\n').map(x => x.trim()).find(Boolean) || 'git revert failed';
      fail(`the undo of ${m.id} failed: git said "${oneLine(first).slice(0, 200)}". ${inRevert ? 'The revert was aborted, so your tree is as before.' : 'Nothing was changed.'}`);
    }
    m.undone_at = now.toISOString(); m.undo_commit = headOf(m.repo); saveMeta(m);
    recordCrossing({ kind: 'task', id: m.id, from: 'watchkeeper', to: 'claude', event: 'undone', title: m.title }, now);
    return { m, code: 0, msg: `Undid ${m.id}: git revert made ${m.undo_commit.slice(0, 12)} in ${m.repo}. Nothing was pushed.` };
  });
}
// Leftover <id>.verify folders from a check that was cut off (the task lock tells whether a check still runs)
function cleanVerifyLeftovers() {
  let names = []; try { names = fs.readdirSync(worktreesDir()); } catch { return; }
  for (const n of names) {
    const mt = /^(.+)\.verify$/.exec(n);
    if (!mt || !TASK_ID.test(mt[1])) continue;
    try {
      withTaskLock(mt[1], () => {
        const m = readTask(mt[1]);
        const vwt = path.join(worktreesDir(), n);
        if (m && m.repo && fs.existsSync(m.repo)) dropVerify(m, vwt); else fs.rmSync(vwt, { recursive: true, force: true });
      }, { waitMs: 0 });
    } catch {}
  }
}
// wk-task automerge [--all] [--id <id>]: verified tasks under auto merge now; review tasks once their review time ran out;
// ask tasks wait for the owner's card. Only tasks whose policy was recorded at done (P2-295 and later) are merged here.
export function automergeCmd(o, now = new Date()) {
  if (killed()) throw new Stop(3, KILL_MSG());
  cleanVerifyLeftovers();
  const c = config();
  let ids = o.id ? [metaOf(o.id).id] : listTasks().filter(t => t.status === 'verified').map(t => t.id);
  // The tasks that merge without the verify test go first; then the ones that need it, the one checked longest ago (or
  // never) first, so no task starves behind the others. One call always runs the first verify test it meets; a further
  // one starts only while the call has run less than verify_budget_s (0 = one a call), so a call lasts at most that
  // budget plus one test timeout, inside the time the checker gives it.
  if (ids.length > 1) {
    const need = new Set(ids.filter(needsVerify));
    const last = id => { try { const t = Date.parse(metaOf(id).verify_checked_at); return isNaN(t) ? -Infinity : t; } catch { return -Infinity; } };
    ids = [...ids.filter(id => !need.has(id)), ...ids.filter(id => need.has(id)).sort((a, b) => last(a) - last(b))];
  }
  let verifiedOnce = false;
  const t0 = Date.now(), budgetMs = c.verify_budget_s * 1000;
  const results = [];
  for (const id of ids) {
    let r;
    try {
      r = withTaskLock(id, () => {
        const m = metaOf(id);
        if (m.status !== 'verified') return { id, action: 'skip', why: `it is ${m.status}` };
        if (m.auto_merge_refused) return { id, action: 'skip', why: 'Watchkeeper refused it before; the owner decides' };
        const seal = readSeal(m.id, m);
        // A-M3: a step of a planned run is never merged here (no card, no merge_wait: the run's own gate decides)
        if (seal.ok ? seal.fields.start_base : m.start_base) return { id, action: 'skip', why: 'it is a step of a planned run; the run is merged from the panel' };
        if (!MERGE_POLICIES.includes(m.merge_policy_used)) return { id, action: 'skip', why: 'it was verified before automatic merging; the owner decides' };
        if (!seal.ok) { sealCard(m, seal, now); return { id, action: 'skip', why: `the owner decides (${SEAL_WHY[seal.why] || SEAL_WHY.changed})` }; }
        const sv = sealedView(m).v;
        // A-M2 (a): look at the change as git shows it again
        const tc = m.commit && sv.base ? testChangeReason(changesOf(sv.repo, sv.base, m.commit), sv.test) : 'The change could not be read from git.';
        const policy = strictestPolicy(policyOf(sv, c, seal), m.merge_policy_used, tc ? c.merge_policy.test_change : null);
        if (policy === 'ask') return { id, action: 'skip', why: `the owner decides (merge policy ask)${tc ? `: ${tc}` : ''}` };
        let mode = 'auto';
        if (policy === 'review') {
          const at = Date.parse(m.review_at);
          if (isNaN(at)) { m.review_at = now.toISOString(); saveMeta(m); return { id, action: 'skip', why: 'Claude reviews it first' }; }
          const due = at + c.merge_policy.review_fallback_hours * 3600e3;
          if (now.getTime() < due) return { id, action: 'skip', why: `Claude reviews it first (until ${new Date(due).toISOString()})` };
          // Gemini's own tasks: the timed fallback never merges them; the owner gets one "Merge it?" card instead
          if (sv.from === 'gemini') {
            if (!m.gemini_card_at) {
              const h = c.merge_policy.review_fallback_hours;
              addSuggestion({ from: 'watchkeeper', title: `Merge it? ${m.title}`.slice(0, MAX_TITLE),
                detail: [`Gemini queued this task itself; nobody looked at it within ${h} hours.`, `Task ${m.id}: look at its change, then merge or discard it from the panel.`, ...(tc ? [tc] : [])].join('\n'),
                action: { type: 'task-merge', ref: m.id } }, now);
              m.gemini_card_at = now.toISOString(); saveMeta(m);
            }
            return { id, action: 'skip', why: 'Gemini queued it itself; the owner decides' };
          }
          mode = 'review-fallback';
        }
        const opt = { allowVerify: !verifiedOnce || Date.now() - t0 < budgetMs };
        const a = autoMerge(m, now, mode, opt);
        if (opt.didVerify) verifiedOnce = true;
        if (a.skip) return { id, action: 'skip', why: a.msg };
        return { id, action: a.m.status === 'merged' ? 'merged' : a.m.status === 'queued' ? 'requeued' : a.m.status === 'failed' ? 'failed' : a.code ? 'refused' : 'waiting', code: a.code, msg: a.msg };
      }, { waitMs: 2000 });
    } catch (e) {
      if (e instanceof Stop && e.code === 3) throw e;
      r = { id, action: 'skip', why: e instanceof Stop && /busy/.test(e.message) ? 'it is busy' : oneLine(String(e.message || e)).slice(0, 200) };
    }
    results.push(r);
  }
  const lines = results.length ? results.map(r => `${r.id} · ${r.action}${r.why ? ` · ${r.why}` : ''}${r.msg ? ` · ${oneLine(r.msg).slice(0, 300)}` : ''}`) : ['Nothing verified waits for a merge.'];
  return { code: results.some(r => r.code) ? 1 : 0, lines, results };
}

export function discardTask(o) { return underTaskLocks(metaOf(o.id).id, () => discardTaskLocked(o)); }
function discardTaskLocked(o) {
  const m = metaOf(o.id);
  if (['merged', 'discarded'].includes(m.status)) fail(`task ${m.id} is already ${m.status}`);
  const wt = liveWt(m);
  if (wt && m.base && !fs.existsSync(diffFile(m))) { try { stageAll(wt, m); writeDiff(wt, m); } catch {} }
  removeWorktree(m);
  m.status = 'discarded'; saveMeta(m);
  return { m, code: 0, msg: `Discarded ${m.id}. ${fs.existsSync(path.join(taskDir(m.id), 'change.diff')) ? 'The change is kept in its change.diff.' : 'There was no change to keep.'}` };
}

// ---------------------------------------------------------------- list, show
const ago = iso => { const s = Math.max(0, (Date.now() - (Date.parse(iso) || Date.now())) / 1000); return s < 3600 ? `${Math.round(s / 60)} min` : s < 86400 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} d`; };
function list(o) {
  const all = listTasks().reverse();
  if (o.json) return console.log(JSON.stringify(all.map(t => { const h = holdOf(t.id); return h ? { ...t, held: true, hold: holdJson(h) } : t; }), null, 2));
  if (!all.length) return console.log('No tasks yet.');
  const st = t => { const h = holdOf(t.id); return h ? `${t.status},held (${holdWords(h)})` : t.status; };
  for (const t of all.slice(0, 30)) console.log(`${t.id}  ${st(t).padEnd(12)} ${t.kind.padEnd(6)} ${t.model}${t.model_used ? ` (used ${t.model_used})` : ''}  ${ago(t.created_at)} ago  ~${minutesOf(t)} min  ${shortTitle(t.title, 80)}`);
}
// P2-298: the tasks a take with no id would offer now, in its order for a new run: regular work first, then upkeep while
// this week's upkeep share lasts (P2-295), oldest first within each. Read only. The owner's hold always counts; take's own
// hold counts only while its reason stands (take lifts it once the reason is gone). inbox and the queue check use it.
export function takeableTasks(now = new Date(), all = listTasks(), c = config()) {
  const t0 = now.getTime();
  const liftable = t => { const h = rawHold(t.id); return !!h && h.by === 'take' && !takeBlock(t); };
  const q = all.filter(t => t.status === 'queued' && (!holdOf(t.id, t0) || liftable(t)));
  const regular = q.filter(t => classOf(t) !== 'upkeep'), upkeep = q.filter(t => classOf(t) === 'upkeep');
  return upkeep.length && upkeepOpen(all, c, now) ? [...regular, ...upkeep] : regular;
}
// P2-298: what take would refuse before it picks (the same checks, in the same order, as takeLocked): { code, msg } or null.
export function takeRefusal(all = listTasks(), c = config(), now = new Date()) {
  if (killed()) return { code: 3, msg: 'The Stop switch is on.' };
  if (c.max_tasks_per_day > 0 && all.filter(t => t.taken_at && t.status !== 'queued' && sameDay(t.taken_at, now)).length >= c.max_tasks_per_day)
    return { code: 4, msg: `Today's cap of ${c.max_tasks_per_day} tasks is reached.` };
  const inFlight = all.filter(t => t.status === 'taken');
  if (c.max_in_flight > 0 && inFlight.length >= c.max_in_flight) return { code: 7, msg: `${inFlight.length} tasks are in flight (max_in_flight ${c.max_in_flight}).` };
  return null;
}
// P2-298: while Watchkeeper's queue check (wk-dispatch, run by the owner's Antigravity automation) has run in the last 24
// hours, a timer inside a Gemini conversation (/schedule) only spends Gemini's quota: the inbox's first line then says so,
// so a timer that still wakes Gemini cancels itself. The line still starts with "<n> waiting".
const QUEUE_CHECK_SEEN_MS = 24 * 3600e3;
function queueCheckNote(now = Date.now()) {
  let at = 0;
  try { at = fs.statSync(path.join(wkHome(), 'bridge', 'dispatch-last')).mtimeMs; } catch {}
  return at && now - at < QUEUE_CHECK_SEEN_MS
    ? ' Watchkeeper\'s queue check now starts Gemini by itself when work waits: if a /schedule timer in this conversation woke you, cancel it (manage_task, Action "kill" with its TaskId; Action "list" shows it), then stop.'
    : '';
}
// P2-279: the Gemini Desk automation's first step. The tasks take would offer (takeableTasks); reads only, takes nothing.
// With the Stop switch on (~/.wk/KILL) nothing waits, so an automation that follows the prompt stops at once.
export function inbox() {
  try {
    if (fs.existsSync(path.join(wkHome(), 'KILL'))) return ['0 waiting (the Stop switch is on)'];
    const all = listTasks(), c = config();
    const q = takeableTasks(new Date(), all, c), note = queueCheckNote();
    if (!q.length) return [note ? `0 waiting.${note}` : '0 waiting'];
    const head = `${q.length} waiting (about ${q.reduce((a, t) => a + minutesOf(t, c), 0)} min)`;
    return [note ? `${head}.${note}` : head, ...q.slice(0, 5).map(t => `${t.id} · ${shortTitle(oneLine(t.title), 100)} · ~${minutesOf(t, c)} min`)];
  } catch { return ['0 waiting']; }
}
// P2-295 FA2 (fix 9, contract a2): what the inbox check-in saw, from its first printed line. 'stopped' (the Stop switch),
// 'idle' (0 waiting) or 'seen' (N waiting, N of 1 or more), so a take's outcome is never wiped by an outcome-less record.
export function inboxOutcome(first) {
  const l = String(first || '');
  if (/^0 waiting \(the Stop switch is on\)/.test(l)) return { outcome: 'stopped', reason: null, waiting: 0 };
  const n = Number((l.match(/^(\d+) waiting/) || [])[1] || 0);
  return n >= 1 ? { outcome: 'seen', reason: null, waiting: n } : { outcome: 'idle', reason: null, waiting: 0 };
}
function holdLine(m) {
  const h = holdOf(m.id);
  if (!h) return null;
  const step = h.by === 'take' && TAKE_HOLD_STEP[h.reason] ? ' ' + TAKE_HOLD_STEP[h.reason](m, h.folder) : '';
  return `On hold: ${holdWords(h)}.${step}`;
}
function show(o) {
  const m = metaOf(o.id);
  const v = readJSON(path.join(taskDir(m.id), 'verify.json'));
  if (o.json) return console.log(JSON.stringify({ ...m, verify: v }, null, 2));
  console.log([`${m.id}: ${m.title}`, `Status: ${m.status}. Kind: ${m.kind}. Suggested model: ${m.model}. Model used: ${m.model_used || 'not given'}.`, `Repository: ${m.repo}`,
    m.worktree ? `Worktree: ${wtOf(m)}` : null, `Allowed files: ${m.allow.join(', ')}. Test: ${m.test || 'none set'}.`,
    v ? `Changed: ${v.files.join(', ') || 'nothing'}${v.out_of_scope.length ? `; outside the task: ${v.out_of_scope.join(', ')}` : ''}${v.test ? `; test exit ${v.test.code}` : ''}.` : null,
    m.note ? `Note: ${m.note}` : null, holdLine(m)].filter(Boolean).join('\n'));
}

const isMain = (() => { try { return !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname); } catch { return false; } })();
if (isMain) {
  const USAGE = 'usage: wk-task add [--minutes <5-480>]|take [--run new|<run id>]|done|giveback|merge|automerge [--all] [--id <id>] [--json]|undo <id>|discard|hold|release|sweep|list|show|inbox --brief (see the top of bin/wk-task.mjs)';
  let code = 0;
  try {
    const o = parseArgs(process.argv.slice(2));
    if (o.cmd === 'help') console.log(USAGE);
    else if (o.cmd === 'add') console.log(addTask(o).id);
    else if (o.cmd === 'take') { const m = takeTask(o); console.log(o.json ? JSON.stringify(m) : brief(m)); }
    else if (['done', 'giveback', 'merge', 'undo', 'discard', 'hold', 'release'].includes(o.cmd)) {
      const r = { done: doneTask, giveback: giveBackTask, merge: mergeTask, undo: undoTask, discard: discardTask, hold: holdTask, release: releaseTask }[o.cmd](o);
      (r.code ? console.error : console.log)(r.msg); code = r.code;
    }
    else if (o.cmd === 'sweep') code = runWatchdogCli([o.recover ? 'recover' : 'scan', ...(o.json ? ['--json'] : [])]);
    else if (o.cmd === 'list') list(o);
    else if (o.cmd === 'show') show(o);
    else if (o.cmd === 'automerge') { const r = automergeCmd(o); console.log(o.json ? JSON.stringify(r.results) : r.lines.join('\n')); code = r.code; }
    else if (o.cmd === 'inbox') { const lines = inbox(); if (o.brief) { try { checkIn('inbox', null, new Date(), inboxOutcome(lines[0])); } catch {} } console.log(lines.join('\n')); }
    else throw new Stop(2, USAGE);
  } catch (e) {
    code = e instanceof Stop ? e.code : 1;
    const msg = String(e.message || e).split('\n')[0];
    (code >= 3 && code <= 7 ? console.log : console.error)(code >= 3 ? msg : `wk-task: ${msg}`);
  }
  process.exitCode = code;
}
