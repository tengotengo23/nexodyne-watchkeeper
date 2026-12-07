// P2-305 R4: the board. Every request becomes an order with a done-test, and only an order whose done-test a script can run
// is ever ready. Orders live in ~/.wk/board/ (or $WK_HOME/board):
//   orders.jsonl  one row per order, rewritten whole (a temp file, then rename) under board/.lock
//   events.jsonl  what happened to each order, one line per change; only ever appended to
// Where orders come from, read through the projects list (wk-projects), in this order:
//   1 add      wk-board add (the owner, Gemini or Claude)
//   2 dated    a PHASE.md row whose status is only dates ("waits: 31 Oct, again 14 Nov"), once a date has come
//   3 health   worklog/HEALTH.md "For Claude"
//   4 phase    open worklog/PHASE.md rows
//   5 notes    the notes desk's doable items (wk-notes) that nothing is queued for yet
//   6 failure  follow-ups: Gemini tasks that failed for good, Claude jobs whose done-test failed
//   7 idea     steward ideas, only after the owner said yes
// What never becomes an order: paused or parked work, anything that waits for the owner, a new product, money, accounts,
// legal wording and publishing. Those become a card in "Waits for you"; the board never starts one by itself.
// The board reads projects and writes nothing outside board/: it runs no model, queues nothing to Gemini (R7 routes the
// orders marked Gemini-fit) and changes no repository.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { wkHome, writeFile, appendLine, readLines, readJSON, withLock, oneLine, findOrchestration, listTasks, TASK_ID } from './gemini-lib.mjs';
import { readProjects } from './wk-projects.mjs';
import { readRemote } from './remote-lib.mjs';
import { loadState, stateFile, items as noteItems, doable } from './notes-lib.mjs';
import { weights } from './priorities-lib.mjs';
import { readEvents, derive, loadConfig, waitRegexes } from './steward-lib.mjs';
import { isLegal } from './model-pick.mjs';
import { root } from './lib.mjs';

// ---------------------------------------------------------------- names
export const LANES = ['ready', 'working', 'waits', 'review', 'done', 'blocked'];
export const LANE_NAMES = Object.freeze({ ready: 'Ready', working: 'Working', waits: 'Waits for you', review: 'In review', done: 'Done', blocked: 'Blocked' });
export const SOURCES = ['add', 'dated', 'health', 'phase', 'notes', 'failure', 'idea'];
export const SOURCE_NAMES = Object.freeze({ add: 'wk-board add', dated: 'a dated item in PHASE.md', health: 'HEALTH.md "For Claude"', phase: 'an open PHASE.md item',
  notes: 'a doable item on the notes page', failure: 'a follow-up of a failure', idea: 'a steward idea the owner said yes to' });
export const SIZES = ['S', 'M', 'L'];
export const WORKERS = ['claude', 'gemini'];
export const FROM = ['owner', 'gemini', 'claude'];
export const AREAS = ['steady', 'audit', 'site', 'server', 'vps', 'other'];   // the nx areas, high to low
export const KINDS = ['code', 'fix', 'translation', 'data', 'screen', 'audit', 'design', 'security', 'copy', 'writing', 'research', 'outreach', 'admin',
  'book', 'legal', 'upkeep', 'other'];
// Gemini-fit, for R7 to route: translations, data files, screens from a spec, tested fixes and audits. This package queues nothing.
export const GEMINI_FIT = new Set(['translation', 'data', 'screen', 'fix', 'audit']);
export const MAX_TRIES = 3;
export const FAILURE_DAYS = 30;   // a failure older than this makes no new follow-up (an order made earlier stays)
export const ORDER_ID = /^o[1-9]\d{0,6}$/;
const AREA_RANK = { steady: 0, audit: 1 };   // steady first, then audit, then the rest
const DAY = 864e5;
const FINAL_JOB = new Set(['done', 'failed', 'stopped']);
// Which moves a person or the engine may make. Waits for you leads only to Done: the owner decides, never the board.
const MOVES = { ready: ['working', 'review', 'done', 'blocked', 'waits'], working: ['review', 'done', 'blocked', 'ready', 'waits'],
  review: ['done', 'blocked', 'ready', 'working', 'waits'], blocked: ['ready', 'done', 'waits'], waits: ['done'], done: ['ready'] };
export const OWNER_NEXT = 'Only the owner decides this one; the board never starts it by itself.';

export class BoardError extends Error { constructor(msg, code = 1) { super(msg); this.code = code; } }
export const boardDir = () => path.join(wkHome(), 'board');
export const ordersFile = () => path.join(boardDir(), 'orders.jsonl');
export const eventsFile = () => path.join(boardDir(), 'events.jsonl');
const lockFile = () => path.join(boardDir(), '.lock');
const jobsDir = () => path.join(wkHome(), 'claude-work');   // wk-claude's jobs, read here and never changed

const iso = d => d.toISOString();
const pad = n => String(n).padStart(2, '0');
export const clip = (s, n) => {
  const t = oneLine(s); if (t.length <= n) return t;
  const c = t.slice(0, n - 1), w = c.replace(/\s+\S*$/, '');
  return (w.length >= n / 2 ? w : c) + '…';
};
const idNum = id => +String(id).slice(1) || 0;
const expand = p => String(p).replace(/^~(?=\/|$)/, os.homedir());
const real = p => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const isDir = p => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const readText = p => { try { const st = fs.statSync(p); return st.isFile() && st.size <= 8 * 1024 * 1024 ? fs.readFileSync(p, 'utf8') : null; } catch { return null; } };
const normApos = s => String(s ?? '').replace(/[\u2018\u2019\u02bc\u2032]/g, "'");
const REF = '[A-Z][A-Z0-9]{0,5}-\\d{1,4}[a-z]?';
const REF_RE = new RegExp(`^${REF}$`);
const refsIn = t => [...new Set(String(t).match(new RegExp(`(?<![A-Za-z0-9-])${REF}(?![A-Za-z0-9])`, 'g')) || [])];

// ---------------------------------------------------------------- the done-test: one command line a script can run
// A guard, not a sandbox, and the only check that reads the command word by word: a job runs these words as programs with
// their arguments and no shell (testPlan below; only a line with a glob, ~, a # comment or a bracket still goes through
// /bin/sh -c), in the project folder, and wk-claude (R2, doneTestProblem) checks it again only for keys, the policy files and the denyBash
// rules of config/gates.json, which catch none of /bin/sh -c, find -delete or python3 -c. So this guard must hold by
// itself. It admits known test runners, by name or by path (/usr/bin/python3 obeys the python3 rules), and project
// scripts by a relative path inside the project, joined with && at most; nothing that pushes, deploys, publishes, signs,
// deletes, fetches, mails or starts a model; no env; and nothing a code-running command is given may lead out of the
// project (no /, ~ or .. path, no glob that can match "..", no brace expansion). A setting (NAME=value) is one word;
// settings that load other code or change the shell a tool runs are refused by name (CODE_VARS, MAKE_VARS), and so is
// pytest --basetemp, which deletes its folder: these are lists, so new ones need adding here.
export const TEST_MAX = 500;
const TEST_DENY = new Set(['git', 'push', 'deploy', 'publish', 'release', 'sign', 'launchctl', 'sudo', 'su', 'rm', 'rmdir', 'curl', 'wget', 'ssh', 'scp',
  'rsync', 'osascript', 'open', 'kill', 'killall', 'pkill', 'npx', 'exec', 'eval', 'agy', 'gemini', 'claude', 'mail', 'sendmail', 'shutdown', 'reboot',
  'crontab', 'security', 'defaults', 'nx', 'wk-task', 'wk-claude', 'wk-release', 'wk-sign', 'wk-skill-sync', 'publish-public']);
const CODE_VARS = /^(?:PATH|NODE_OPTIONS|NODE_PATH|LD_[A-Z_]+|DYLD_[A-Z_]+|BASH_ENV|ENV|ZDOTDIR|PYTHONSTARTUP|PYTHONPATH|PYTHONHOME|PERL5OPT|PERL5LIB|RUBYOPT|SHELL|MAKEFLAGS|GNUMAKEFLAGS|MFLAGS|MAKEFILES|MAKESHELL|PYTEST_ADDOPTS|PYTEST_PLUGINS|GOFLAGS|RUSTC_WRAPPER|RUSTC_WORKSPACE_WRAPPER|CARGO_[A-Z0-9_]+|[Nn][Pp][Mm]_[Cc][Oo][Nn][Ff][Ii][Gg]_\w+)=/;   // settings that load other code or change the shell a tool runs
const RUNNERS = 'node, npm, python3, pytest, bash or sh with a script file, make, swift test, xcodebuild test, go test, cargo test, test -f, grep -q, '
  + 'or a script of the project by its relative path';
// a test file is named as one (test/…, tests/…, *.test.*, *.spec.*, test_*.py, *_test.py): its name may say "sign" or "publish"
const isTestFile = t => !t.includes('..') && (/(^|\/)(?:test|tests|__tests__|spec)\//.test(t) || /(^|\/)test_[^/]*\.py$/.test(t)
  || /\.(?:test|spec)\.[a-z0-9]+$/i.test(t) || /_test\.(?:py|go)$/.test(t));
function denied(tok) {
  if (isTestFile(tok)) return null;
  for (const w of tok.toLowerCase().split(/[^a-z0-9-]+/)) {
    if (!w) continue;
    if (TEST_DENY.has(w)) return w;
    for (const x of w.split('-')) if (x && TEST_DENY.has(x)) return x;
  }
  return null;
}
function words(part) {   // the words of one command; quotes group, and are taken off. null: a quote is not closed
  const out = []; let cur = '', q = null, any = false;
  for (const ch of part) {
    if (q) { if (ch === q) q = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; any = true; continue; }
    if (ch === '{' || ch === '}') out.brace = true;   // outside quotes the shell expands {a,/b} into words this check never saw
    if (/\s/.test(ch)) { if (cur || any) { out.push(cur); cur = ''; any = false; } continue; }
    cur += ch;
  }
  if (q) return null;
  if (cur || any) out.push(cur);
  return out;
}
const RUNNER_NAMES = new Set(['node', 'npm', 'pnpm', 'yarn', 'python3', 'python', 'pytest', 'make', 'cmp', 'diff', 'bash', 'sh', 'zsh', 'swift',
  'xcodebuild', 'go', 'cargo', 'deno', 'bun', 'test', '[', 'grep']);
const MAKE_VARS = /^(?:SHELL|\.SHELLFLAGS|MAKESHELL|MAKE|MAKEFLAGS|MFLAGS|GNUMAKEFLAGS|MAKEFILES|MAKEOVERRIDES)$/;
const READS_ONLY = new Set(['cmp', 'diff', 'test', '[', 'grep']);   // they only read and compare: their words may name any file
// a path that leads out of the project: from / or ~, a ".." step, or a glob that can match ".." (like .* or .?)
const outside = p => /^[~/]/.test(p) || p.split('/').some(s => s === '..' || (s.startsWith('.') && /[*?[]/.test(s)));
// Why one of these words leads out of the project, or null. It looks at the word, at each value in it (after =, a comma,
// a colon or a space, as in --prefix=/x, SHELL=/x or "--require /x") and at a value glued to a short option (-C/x, -f../x).
function leadsOut(list) {
  for (const w of list) {
    const vals = [w, ...w.split(/[=,:\s]+/).slice(1)];
    if (/^-[A-Za-z]./.test(w)) vals.push(w.slice(2));
    if (vals.some(v => outside(v.replace(/^['"]+/, '')))) return `"${clip(w, 60)}" leads out of the project: a done-test stays inside it (no /, ~ or .. paths)`;
  }
  return null;
}
// Python's own options come first and end at -c, -m <module> or the script; what follows belongs to that. -mpip and
// -m=pip are -m pip, and -Im pip is -I -m pip, as python reads them.
function pythonStart(a) {
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    if (x === '-') return { stdin: true };
    if (x === '--') return { script: a[i + 1] ?? null };
    if (!x.startsWith('-')) return { script: x };
    if (x.startsWith('--')) { if (x === '--check-hash-based-pycs') i++; continue; }
    for (let j = 1; j < x.length; j++) {
      const tail = x.slice(j + 1);
      if (x[j] === 'c') return { code: true };
      if (x[j] === 'm') return { mod: tail ? tail.replace(/^=/, '') : a[i + 1] ?? '' };
      if (x[j] === 'W' || x[j] === 'X') { if (!tail) i++; break; }   // these take a value: the rest of the word, or the next word
    }
  }
  return {};
}
function checkRunner(t) {   // null when this is a test runner the board knows or a script of the project, else why not
  const [word, ...a] = t;
  if (word !== '[' && !/^[A-Za-z0-9._+/-]+$/.test(word)) return `"${clip(word, 40)}" is not a plain command name or path`;
  // a runner named by its path obeys the rules of its name: /bin/sh is sh, /usr/bin/python3 is python3
  const byPath = word.includes('/'), cmd = byPath ? word.slice(word.lastIndexOf('/') + 1) : word;
  if (!cmd || word.split('/').includes('..')) return `"${clip(word, 40)}" does not name a command inside the project`;
  if (cmd === 'env') return 'env runs another command: give the test runner itself';
  // a script of the project by its relative path; script/test is one too, though test is also the shell's own command
  const script = byPath && (!RUNNER_NAMES.has(cmd) || (READS_ONLY.has(cmd) && !outside(word)));
  if (script || !READS_ONLY.has(cmd)) { const out = leadsOut(a); if (out) return out; }
  if (script) return outside(word) ? `a script by its path is a relative path inside the project, not ${clip(word, 60)}` : null;
  const args = a.filter(x => !x.startsWith('-'));
  switch (cmd) {
    case 'node':
      if (a.some(x => /^-[^-]/.test(x))) return 'node takes long options only here (like --test)';
      if (a.some(x => /^--(?:eval|print|interactive)(?:=|$)/.test(x))) return 'node --eval and --print run code from the command line: give a test file';
      return a.includes('--test') || args.length ? null : 'node needs a test file';
    case 'npm': case 'pnpm': case 'yarn': {
      let i = 0;
      while (i < a.length && a[i].startsWith('-')) {
        if (['--prefix', '-C', '--dir'].includes(a[i])) i += 2;
        else if (/^(?:--silent|-s|--prefix=.+)$/.test(a[i])) i += 1;
        else return `${cmd} option ${clip(a[i], 30)} is not one the board knows`;
      }
      if (['test', 't', 'tst'].includes(a[i])) return null;
      if (['run', 'run-script'].includes(a[i]) && a[i + 1] && !a[i + 1].startsWith('-')) return null;
      return `${cmd} runs tests here only as "${cmd} test" or "${cmd} run <script>"`;
    }
    case 'python3': case 'python': {
      const s = pythonStart(a);
      if (s.code || a.some(x => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(x))) return `${cmd} -c runs code from the command line: give a test file or -m unittest`;
      if (s.stdin) return `${cmd} - reads code from its input: give a test file`;
      if (s.mod !== undefined) return ['unittest', 'pytest'].includes(s.mod) ? null : `${cmd} -m runs unittest or pytest here`;
      return typeof s.script === 'string' && /\.py$/.test(s.script) ? null : `${cmd} needs a .py file or -m unittest`;
    }
    case 'make': {   // NAME=value words set make variables, and a recipe runs them: one word each, and never the shell or the makefiles
      for (const x of a) {
        const m = /^([A-Za-z_.][A-Za-z0-9_.]*)=/.exec(x);
        if (m && /\s/.test(x)) return `${m[1]}= holds more than one word: a make variable here is one word`;
        if (m && MAKE_VARS.test(m[1])) return `${m[1]} changes the shell or the makefiles make runs: leave it out`;
      }
      return a.some(x => /^--eval(?:=|$)|^-[A-Za-z]*E/.test(x)) ? 'make --eval runs text as a makefile: leave it out' : null;
    }
    case 'pytest': case 'cmp': case 'diff': return null;
    case 'bash': case 'sh': case 'zsh':
      if (a.some(x => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(x))) return `${cmd} -c runs code from the command line: give a script file`;
      return args.length ? null : `${cmd} needs a script file`;
    case 'swift': return a[0] === 'test' ? null : 'swift runs here only as "swift test"';
    case 'xcodebuild': return a.includes('test') || a.includes('test-without-building') ? null : 'xcodebuild needs the test action';
    case 'go': case 'cargo': case 'deno': case 'bun':
      if (a[0] !== 'test') return `${cmd} runs here only as "${cmd} test"`;
      if (cmd === 'go' && a.some(x => /^--?(?:exec|toolexec)(?:=|$)/.test(x))) return 'go test -exec and -toolexec run another command: leave them out';
      if (cmd === 'cargo' && a.some(x => /^--config(?:=|$)/.test(x))) return 'cargo test --config can name another command to run: leave it out';
      return null;
    case 'test': case '[': return /^-[efdsrx]$/.test(a[0] || '') ? null : 'test checks a path here (-e, -f, -d or -s)';
    case 'grep': return a.some(x => /^-[a-zA-Z]*[qc][a-zA-Z]*$/.test(x)) ? null : 'grep needs -q or -c';
    default: return `"${clip(cmd, 40)}" is not a test runner the board knows (${RUNNERS})`;
  }
}
// 2>&1 as a word of its own is the one redirect a done-test may have (both streams go to one log anyway): taken off before
// the check, outside quotes only. Inside quotes it is a word's own text, which the shell would hand on as written while this
// check read the word without it (P2-305, the merge's security pass): there its > is refused like any other.
function dropErrJoin(c) {
  let out = '', q = null;
  for (let i = 0; i < c.length; i++) {
    const ch = c[i];
    if (q) { if (ch === q) q = null; out += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; out += ch; continue; }
    if (c.startsWith('2>&1', i) && (i === 0 || /\s/.test(c[i - 1])) && (i + 4 === c.length || /\s/.test(c[i + 4]))) { i += 3; continue; }
    out += ch;
  }
  return out;
}
// { ok: true, cmd } or { ok: false, why }
export function checkTest(cmd) {
  if (typeof cmd !== 'string' || !cmd.trim()) return { ok: false, why: 'no command' };
  if (/[\r\n]/.test(cmd)) return { ok: false, why: 'one line only' };
  if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(cmd)) return { ok: false, why: 'no control characters' };
  const c = cmd.trim();
  if (c.length > TEST_MAX) return { ok: false, why: `${TEST_MAX} characters at most` };
  const s = dropErrJoin(c);
  if (/[;`$<>|\\]/.test(s) || s.replace(/&&/g, ' ').includes('&')) return { ok: false, why: 'one command, or commands joined with &&: no ; | & $ ` < > or \\' };
  const parts = s.split('&&').map(x => x.trim());
  if (parts.some(x => !x)) return { ok: false, why: 'an empty command around &&' };
  let runs = 0;
  for (const p of parts) {
    let t = words(p);
    if (!t) return { ok: false, why: 'a quote is not closed' };
    if (t.brace) return { ok: false, why: 'no { or } outside quotes: the shell would make other words of them' };
    if (t.some(x => /:\/\/|(?:^|=)data:/i.test(x))) return { ok: false, why: 'no web addresses or inline code: run a test file' };
    if (t.some(x => /--basetemp/.test(x))) return { ok: false, why: 'pytest --basetemp deletes that folder before the run: leave it out' };
    while (t.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t[0])) {
      if (CODE_VARS.test(t[0])) return { ok: false, why: `${t[0].split('=')[0]} changes which code runs: leave it out` };
      if (/\s/.test(t[0])) return { ok: false, why: `${t[0].split('=')[0]} holds more than one word: a setting before a command is one word` };
      const out = leadsOut([t[0]]); if (out) return { ok: false, why: out };   // HOME=/x, TMPDIR=~/x
      t = t.slice(1);
    }
    if (!t.length) return { ok: false, why: 'a setting alone runs nothing' };
    if (t[0] === 'cd') {
      if (t.length !== 2 || t[1].startsWith('-') || outside(t[1])) return { ok: false, why: 'cd takes one folder inside the project (no /, ~ or ..)' };
      continue;
    }
    if (t[0] === 'lockf') {   // lockf -k <lock file> <command>: the house way to run one browser suite at a time
      let i = 1, keep = false;
      while (i < t.length && /^-[ksnw]$|^-t$/.test(t[i])) { keep = keep || t[i] === '-k'; i += t[i] === '-t' ? 2 : 1; }
      if (!keep) return { ok: false, why: 'lockf needs -k: without it lockf deletes its lock file when the command ends' };
      t = t.slice(i + 1);
      if (!t.length) return { ok: false, why: 'lockf needs a lock file and a command' };
    }
    const bad = t.map(denied).find(Boolean);
    if (bad) return { ok: false, why: `"${bad}" has no place in a done-test (nothing that pushes, deploys, publishes, signs, deletes, fetches, mails or starts a model)` };
    const why = checkRunner(t);
    if (why) return { ok: false, why };
    runs++;
  }
  return runs ? { ok: true, cmd: c } : { ok: false, why: 'nothing in it runs a test' };
}
// One command's words as words() reads them, each with its text as written (raw), or { shell: why } when only a shell can
// read the command as written: it lists a glob's files, fills in ~, and drops a # comment; ( and ) are its own grammar.
function plainWords(part) {
  const out = []; let cur = '', raw = '', q = null, any = false, glob = false, shell = null;
  const end = () => { if (cur || any) { if (glob && raw !== '[') shell = shell || 'a glob (*, ? or [) names files only the shell can list'; out.push({ w: cur, raw }); } cur = ''; raw = ''; any = false; glob = false; };
  for (const ch of part) {
    if (q) { raw += ch; if (ch === q) q = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; any = true; raw += ch; continue; }
    if (/\s/.test(ch)) { end(); continue; }
    if (ch === '*' || ch === '?' || ch === '[') glob = true;
    else if (ch === '~') shell = shell || '~ is the home folder only to the shell';
    else if (ch === '(' || ch === ')') shell = shell || '( and ) belong to the shell\'s own grammar';
    else if (ch === '#' && !raw) shell = shell || 'a # comment is dropped only by the shell';
    cur += ch; raw += ch;
  }
  end();
  return shell ? { shell } : out;
}
const SETTING = /^[A-Za-z_][A-Za-z0-9_]*=/;
// How a job runs a done-test (P2-305, the merge's security pass): as programs with their arguments and no shell, so the
// words checkTest read are exactly the words that run. { ok: true, cmd, steps }: the steps in order, the next only after
// exit 0 (what && means). A step is { cd: folder } (it moves the folder for the steps after it) or { argv, env } (a leading
// NAME=value is that step's own setting); 2>&1 is dropped, for both streams go to one log. { ok: true, cmd, shell: why }
// when only a shell can read the line as written (plainWords above). { ok: false, why } is checkTest's own refusal.
export function testPlan(cmd) {
  const t = checkTest(cmd);
  if (!t.ok) return t;
  const steps = [];
  for (const part of dropErrJoin(t.cmd).split('&&')) {
    const w = plainWords(part.trim());
    if (w.shell) return { ok: true, cmd: t.cmd, shell: w.shell };
    const env = {}; let i = 0;
    for (; i < w.length && SETTING.test(w[i].w); i++) {
      // a quoted name ("A=1" node x) is a command name to the shell, not a setting: its reading, then
      if (!SETTING.test(w[i].raw)) return { ok: true, cmd: t.cmd, shell: 'a quoted NAME=value is a command name to the shell' };
      const at = w[i].w.indexOf('='); env[w[i].w.slice(0, at)] = w[i].w.slice(at + 1);
    }
    const argv = w.slice(i).map(x => x.w);
    if (!argv.length) return { ok: false, why: 'a setting alone runs nothing' };
    steps.push(argv[0] === 'cd' ? { cd: argv[1] } : { argv, env });
  }
  return { ok: true, cmd: t.cmd, steps };
}
// "done-test: `command`" in a PHASE.md row or a notes item gives the order its test (never HEALTH.md or steward text)
const TEST_MARK = /\bdone-test:\s*`([^`\n]{1,500})`/i;
export const testMarker = text => { const m = TEST_MARK.exec(String(text ?? '')); return m ? { cmd: m[1].trim() } : null; };

// ---------------------------------------------------------------- what never becomes an order
const escW = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '[\\s-]+');
const wordsRe = list => new RegExp(`(?<![a-z0-9])(?:${[...list].sort((a, b) => b.length - a.length)
  .map(w => (w.endsWith('*') ? escW(w.slice(0, -1)) + '[a-z]*' : escW(w))).join('|')})(?:s|es|d|ed|ing)?(?![a-z0-9])`, 'i');
export const NEVER_WORDS = Object.freeze({
  money: ['price', 'pricing', 'refund', 'payment', 'pay for', 'paid plan', 'invoice', 'invoicing', 'stripe', 'purchase', 'purchasing', 'buy', 'buying',
    'bought', 'subscription', 'billing', 'tax', 'ad spend', 'spend money', 'advertis*', 'ads', 'ad set', 'ad campaign', 'hire', 'hiring'],
  accounts: ['domain name', 'password', 'api key', 'credential', 'dns', 'registrar', 'cloudflare', 'new account', 'create an account', 'open an account',
    'sign up for', 'two-factor', '2fa', 'login details', 'apple id'],
  publishing: ['publish', 'publishing', 'announce', 'announcing', 'announcement', 'press release', 'send email', 'send an email', 'send mail', 'cold email',
    'newsletter', 'deploy to prod', 'wk-sign', 'sign the release'],
  'new-product': ['new product', 'new app', 'new site', 'new website', 'new brand', 'new business', 'new venture', 'new company', 'new service',
    'start a new', 'launch a new'],
});
const NEVER_LABEL = { money: 'Money', accounts: 'Accounts', publishing: 'Publishing', 'new-product': 'A new product', legal: 'Legal wording',
  paused: 'Paused or parked by the owner', owner: 'It waits for the owner', 'owner-word': 'A word the steward always leaves to the owner' };
const NEVER_RES = Object.entries(NEVER_WORDS).map(([cause, list]) => [cause, wordsRe(list)]);
const CURRENCY_RE = /(?:US\$|\$|€|£|\b(?:USD|EUR|GBP)\s?)\d|\b\d+(?:[.,]\d+)?\s?(?:USD|EUR|GBP|€|£)(?![a-z])/i;
const PAUSED_RE = /\b(?:paused|parked|stopped|halted|on hold)\s+by\s+the\s+(?:owner|user)\b|\b(?:do\s+not|don't|never)\s+(?:resume|continue|restart)\b|\bwithout\s+(?:asking\s+)?the\s+(?:owner|user)\b|\bexplicit\s+go\b|\bthe\s+(?:owner|user)'s\s+word\b/i;
const OWNER_RE = /\bwait(?:s|ing)?\s+(?:for|on)\s+(?:the\s+)?(?:owner|user|you)\b|\bneeds?\s+(?:the\s+)?(?:owner|user)\b|\b(?:owner|user)'s\s+(?:ok|okay|go|go-ahead|approval|answer|decision|keys?|pick|choice|click|login|sign-?in|signature|record|code|account|steps?)\b|\bonly\s+the\s+owner\b|\bask(?:ing)?\s+the\s+owner\b|\bthe\s+owner\s+(?:decides|picks|chooses|signs|approves|runs|checks|reads|logs\s+in|signs\s+in)\b/i;
const why = (cause, word) => `${NEVER_LABEL[cause]}${word ? ` ("${clip(word, 40)}")` : ''}`;

// The steward's own wait words (config/steward.json gates.waitWords, with the owner's file), matched the steward's way
let stewardCache = null;
export function stewardWords() {
  if (stewardCache) return stewardCache;
  let list = null;
  try { list = loadConfig()?.gates?.waitWords; } catch { /* a bad owner file: fall back to the plugin's own list */ }
  if (!Array.isArray(list)) list = readJSON(path.join(root(), 'config', 'steward.json'), {})?.gates?.waitWords;
  list = Array.isArray(list) ? list.filter(w => typeof w === 'string' && w.trim()) : [];
  const res = waitRegexes({ waitWords: list });
  stewardCache = list.map((w, i) => ({ word: w.trim(), re: res[i] }));
  return stewardCache;
}

// { cause, word, why } when the text must never become an order by itself, else null
export function neverRule(text, { pausedRefs = null, extra = null } = {}) {
  const t = normApos(text);
  if (pausedRefs && pausedRefs.size) for (const r of refsIn(t)) if (pausedRefs.has(r)) return { cause: 'paused', word: r, why: `It touches ${r}, which the owner paused or parked` };
  let m = PAUSED_RE.exec(t); if (m) return { cause: 'paused', word: m[0], why: why('paused', m[0]) };
  m = OWNER_RE.exec(t); if (m) return { cause: 'owner', word: m[0], why: why('owner', m[0]) };
  for (const [cause, re] of NEVER_RES) { m = re.exec(t); if (m) return { cause, word: m[0].toLowerCase(), why: why(cause, m[0].toLowerCase()) }; }
  m = CURRENCY_RE.exec(t); if (m) return { cause: 'money', word: m[0], why: why('money', m[0]) };
  const legal = isLegal(t); if (legal) return { cause: 'legal', word: legal, why: why('legal', legal) };
  for (const x of extra || []) if (x.re.test(t)) return { cause: 'owner-word', word: x.word, why: why('owner-word', x.word) };
  return null;
}

// ---------------------------------------------------------------- kinds, areas, dates
const KIND_GUESS = [
  [/\btranslat/i, 'translation'],
  [/\baudit/i, 'audit'],
  [/\b(?:security|csp|xss|csrf|vulnerab)/i, 'security'],
  [/\b(?:fix|fixes|fixed|bug|bugs|broken|error|errors|crash|crashes|regression|fails?|failing)\b/i, 'fix'],
  [/\b(?:design|layout|redesign)\b/i, 'design'],
  [/\bdata files?\b/i, 'data'],
  [/\bscreens? from (?:a|the) spec\b/i, 'screen'],
  [/\b(?:research|investigate)\b/i, 'research'],
];
export const guessKind = text => (KIND_GUESS.find(([re]) => re.test(String(text ?? ''))) || [null, 'code'])[1];
export const areasOf = cell => {
  const out = [];
  for (const w of String(cell ?? '').toLowerCase().split(/[^a-z]+/)) {
    if (!w || w === 'and') continue;
    const a = AREAS.includes(w) ? w : 'other';
    if (!out.includes(a)) out.push(a);
  }
  return out.length ? out : ['other'];
};
const geminiFit = o => GEMINI_FIT.has(o.kind) && !o.claudeOnly && o.from !== 'gemini' && (o.kind !== 'fix' || !!o.doneTest);

const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const dateRe = () => new RegExp(`\\b(\\d{4})-(\\d{2})-(\\d{2})\\b|\\b(\\d{1,2})\\s+${MONTH}\\.?(?:,?\\s+(\\d{4})(?![-\\d]))?\\b|\\b${MONTH}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4})(?![-\\d]))?\\b`, 'gi');
export const localDay = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
function nearestYear(mo, d, now) {   // a date written without its year: the year that puts it nearest today (a tie goes to the past)
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  let best = null;
  for (const y of [now.getFullYear() - 1, now.getFullYear(), now.getFullYear() + 1]) {
    const t = Date.UTC(y, mo - 1, d), dist = Math.abs(t - today);
    if (!best || dist < best.dist) best = { y, dist };
  }
  return best.y;
}
export function datesIn(text, now = new Date()) {
  const out = [];
  for (const m of String(text ?? '').matchAll(dateRe())) {
    let y, mo, d;
    if (m[1]) { y = +m[1]; mo = +m[2]; d = +m[3]; }
    else if (m[4]) { d = +m[4]; mo = MON[m[5].slice(0, 3).toLowerCase()]; y = m[6] ? +m[6] : null; }
    else { mo = MON[m[7].slice(0, 3).toLowerCase()]; d = +m[8]; y = m[9] ? +m[9] : null; }
    if (!(mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) continue;
    if (y === null) y = nearestYear(mo, d, now);
    if (new Date(Date.UTC(y, mo - 1, d)).getUTCMonth() !== mo - 1) continue;   // 31 Feb
    out.push(`${y}-${pad(mo)}-${pad(d)}`);
  }
  return out;
}
const onlyDates = text => !String(text).replace(dateRe(), ' ').replace(/\b(?:and|again|then|on|also|or|from|to|until|till|every|plus|each|by)\b/gi, ' ')
  .replace(/[\s,;.+&()\u2013\u2014-]/g, '').length;
export const dueOf = (dates, now) => { const today = localDay(now), past = dates.filter(d => d <= today).sort(); return past.length ? past[past.length - 1] : null; };

// ---------------------------------------------------------------- PHASE.md
export function splitRow(line) {   // the cells of a table row; "\|" is a pipe inside a cell. null: no row
  const s = String(line).trim();
  if (!s.startsWith('|')) return null;
  const cells = []; let cur = '';
  for (let i = 1; i < s.length; i++) {
    if (s[i] === '\\' && s[i + 1] === '|') { cur += '|'; i++; continue; }
    if (s[i] === '|') { cells.push(cur.trim()); cur = ''; continue; }
    cur += s[i];
  }
  if (cur.trim()) cells.push(cur.trim());
  return cells;
}
const PAUSED_WORD = /\b(?:paused|parked|on[\s-]+hold|halted|shelved)\b/i;   // "open; paused for now", "next up; parked until January"
const DONE_START = /^(?:done|live|merged|released|shipped|finished|closed|completed?|public|published|answered|resolved|superseded|replaced|obsolete|dropped|cancel+ed|folded|not\s+needed|n\/a)\b/i;
const DONE_CAPS = /\b(?:LIVE|RELEASED|DONE)\b/;   // capitals: the house way of writing a finished step
const NOT_DONE = /\b(?:not\s+deployed|not\s+live|next|waits?|waiting|to\s?do|remaining|left\s+to)\b/i;
const FOLDED = new RegExp(`\\b(?:folded|merged)\\s+into\\s+${REF}`);
const OPEN_START = new RegExp(`^(?:open|next(?:\\s+up)?|queued|to\\s?do|ready|can\\s+start|not\\s+started|planned|pending|after\\s+${REF})`, 'i');
const BUSY_NOW = /^(?:in\s+progress|building|started|running|working|doing|testing)\b/i;   // a tab is on it: before any owner words
const BUSY_START = /^(?:built|stage\s+\S+|step\s+\S+|week\s+\d|draft|review\s+fixes)/i;
const EXTERNAL = /\b(?:app\s+review|waiting_for_review|waiting\s+for\s+review|in\s+review|submitted|sent\s+to)\b/i;
const OWNER_STATUS = /\b(?:owner|user)(?:'s)?\b|\bQ\d{1,4}\b|\bwait(?:s|ing)?\s+(?:for|on)\s+you\b/i;
const NOT_OURS = /\bnot\s+(?:claude's|ours|our|for\s+claude)\b/i;
const DEP_RE = new RegExp(`\\b(?:after|waits?\\s+(?:for|on)|waits?:|blocked\\s+by)\\s*(${REF}(?:\\s*(?:,|and|\\+|&)\\s*${REF})*)`, 'g');
// The state of a PHASE.md row from its status words: paused, done, dated, owner, external, open, busy, waits or other.
// Only open (an order), dated (an order once due), paused and owner (a Waits card) make anything.
export function phaseState(status, now = new Date()) {
  const s = normApos(oneLine(status));
  const deps = [];
  for (const m of s.matchAll(DEP_RE)) for (const r of m[1].match(new RegExp(REF, 'g'))) if (!deps.includes(r)) deps.push(r);
  const out = state => ({ state, dates: [], deps });
  if (FOLDED.test(s)) return out('done');
  if (PAUSED_WORD.test(s)) return out('paused');   // anywhere and in any case, before done and open: a wrong Waits is the safe side
  if (DONE_START.test(s) || (DONE_CAPS.test(s) && !NOT_DONE.test(s))) return out('done');
  if (NOT_OURS.test(s)) return out('other');
  const dm = /^waits?:\s*(.+)$/i.exec(s);
  if (dm) { const dates = datesIn(dm[1], now); if (dates.length && onlyDates(dm[1])) return { state: 'dated', dates, deps }; }
  if (BUSY_NOW.test(s)) return out('busy');
  if (OWNER_STATUS.test(s)) return out('owner');   // any word of the owner in the status: it waits for them, even after "open"
  if (EXTERNAL.test(s)) return out('external');
  if (OPEN_START.test(s) || (deps.length && /^(?:waits?|after|queued)/i.test(s))) return out('open');
  if (BUSY_START.test(s)) return out('busy');
  return out(/^wait/i.test(s) ? 'waits' : 'other');
}
export function parsePhase(text, now = new Date()) {
  const rows = [], count = new Map(); let cols = null;
  for (const line of String(text ?? '').split('\n')) {
    const cells = splitRow(line);
    if (!cells) { cols = null; continue; }   // a table ends at the first line that is no row
    const low = cells.map(c => c.toLowerCase());
    if (low.includes('id') && low.includes('status')) { cols = { id: low.indexOf('id'), area: low.indexOf('area'), item: low.indexOf('item'), status: low.indexOf('status'), n: cells.length }; continue; }
    if (!cols || cells.every(c => /^:?-{3,}:?$/.test(c))) continue;
    const ref = cells[cols.id] || '';
    if (!REF_RE.test(ref)) continue;
    // a row with more cells than its header: the status is the last cell (a newer status added at the end)
    const status = cells.length > cols.n && cols.status === cols.n - 1 ? cells[cells.length - 1] : cells[cols.status] || '';
    const n = (count.get(ref) || 0) + 1; count.set(ref, n);   // an ID used twice gets "#2"
    const areaCell = cols.area >= 0 ? cells[cols.area] || '' : '';
    const st = phaseState(status, now);
    rows.push({ ref, key: n > 1 ? `${ref}#${n}` : ref, areaCell, areas: areasOf(areaCell), item: cols.item >= 0 ? cells[cols.item] || '' : '', status, ...st });
  }
  return rows;
}

// ---------------------------------------------------------------- HEALTH.md
// { ok, why, checkedAt, items }. Not ok (and so nothing closes) when "## For Claude (N)" is missing or does not list N items.
export function parseHealth(text) {
  const t = String(text ?? '');
  const head = /^## For Claude \((\d+)\)[^\n]*$/m.exec(t);
  if (!head) return { ok: false, why: 'no "## For Claude (N)" section', items: [] };
  const from = head.index + head[0].length, end = t.slice(from).search(/^## /m);
  const sec = end < 0 ? t.slice(from) : t.slice(from, from + end);
  const heads = [...sec.matchAll(/^### \d+\.\s*\[([a-z]+)\]\s*(.+?)\s+·\s+(.+?)\s+·\s+id\s+([0-9a-f]{6,40})\s+·\s+open since\s+(\d{4}-\d{2}-\d{2})/gm)];
  if (heads.length !== +head[1]) return { ok: false, why: `"For Claude (${head[1]})" lists ${heads.length} items`, items: [] };
  let data = [];
  const dm = /^## The same, as data\s*\n+```json\n([\s\S]*?)\n```/m.exec(t);
  if (dm) { try { const j = JSON.parse(dm[1]); if (Array.isArray(j)) data = j; } catch { /* the headings and bullets still say enough */ } }
  const byId = new Map(data.filter(x => x && typeof x.id === 'string').map(x => [x.id, x]));
  const str = v => (typeof v === 'string' ? v : '');
  const items = heads.map((m, i) => {
    const body = sec.slice(m.index, i + 1 < heads.length ? heads[i + 1].index : undefined);
    const bullet = k => { const b = new RegExp(`^- ${k}:\\s*(.*)$`, 'mi').exec(body); return b ? b[1] : ''; };
    const d = byId.get(m[4]) || {};
    return { id: m[4], severity: m[1], siteName: m[2], check: m[3], site: str(d.site) || m[2], firstSeen: str(d.first_seen) || m[5],
      problem: str(d.problem) || bullet('Problem'), expected: str(d.expected) || bullet('Expected'), where: str(d.where) || bullet('Where'),
      fix: str(d.fix) || bullet('Fix'), verify: str(d.verify) || bullet('Verify') };   // Evidence is never read: it quotes visitors
  });
  const at = /Light checks (\S+?);/.exec(t);
  return { ok: true, checkedAt: at ? at[1] : null, items };
}
const folderOf = where => { const m = /^\s*([A-Za-z0-9._-]+)\//.exec(where || ''); return m ? m[1] : null; };

// ---------------------------------------------------------------- reading every source (reads only)
function projectFor(dir, projects) {   // the deepest listed project that holds this folder
  if (typeof dir !== 'string' || !dir) return null;
  const d = real(dir); let best = null;
  for (const p of projects) if ((d === p.real || d.startsWith(p.real + path.sep)) && (!best || p.real.length > best.real.length)) best = p;
  return best;
}
function candidate(p, f) {
  return { project: p.path, projectKey: p.key, projectName: p.name, folder: null, areas: ['other'], refs: [], deps: [], doneTest: null, size: 'M', kind: 'code',
    worker: 'claude', from: 'board', ownerGate: null, claudeOnly: false, text: '', ...f };
}
function phaseOf(p, text, now, ctx) {
  const rows = parsePhase(text, now), pk = p.key, states = new Map(), areas = new Map();
  for (const r of rows) { if (!states.has(r.ref)) { states.set(r.ref, r.state); areas.set(r.ref, r.areas); } if (r.state === 'paused') ctx.pausedRefs.add(r.ref); }
  ctx.phase.set(pk, { states, areas });
  ctx.okPrefixes.add(`phase:${pk}:`); ctx.okPrefixes.add(`dated:${pk}:`);
  for (const r of rows) {
    const key = `phase:${pk}:${r.key}`, ik = `dated:${pk}:${r.key}`;
    const base = { source: 'phase', sourceKey: key, sourceRef: r.ref, sourceFile: 'worklog/PHASE.md', title: clip(`${r.ref} · ${r.item}`, 200),
      text: clip(`${r.item} Status: ${r.status}`, 1000), areas: r.areas, refs: [r.ref], doneTest: testMarker(`${r.item} ${r.status}`), kind: guessKind(r.item) };
    if (r.state === 'open') ctx.add(candidate(p, { ...base, deps: r.deps }));
    else if (r.state === 'paused' || r.state === 'owner') {
      ctx.add(candidate(p, { ...base, ownerGate: { cause: r.state, why: `${NEVER_LABEL[r.state]}. PHASE.md says: ${clip(r.status, 160)}` } }));
    } else if (r.state === 'dated') {
      const due = dueOf(r.dates, now);
      if (due) ctx.add(candidate(p, { ...base, source: 'dated', sourceKey: `${ik}:${due}`, itemKey: ik, dueOn: due, title: clip(`${r.ref} · ${r.item} (due ${due})`, 200) }));
      else ctx.verdicts.set(ik, { lane: 'blocked', cause: `Not due yet. PHASE.md says: ${clip(r.status, 120)}`, next: 'It comes back by itself on the date' });
    }
    if (r.state !== 'open' && r.state !== 'paused' && r.state !== 'owner') {
      const v = r.state === 'done' ? { lane: 'done', proof: `PHASE.md says: ${clip(r.status, 160)}` }
        : { lane: 'blocked', cause: `PHASE.md now says: ${clip(r.status, 160)}`, next: 'It comes back by itself when PHASE.md lists it as open again' };
      if (!ctx.verdicts.has(key)) ctx.verdicts.set(key, v);
      if (r.state !== 'dated' && !ctx.verdicts.has(ik)) ctx.verdicts.set(ik, v);
    }
  }
}
function healthOf(p, text, ctx) {
  const h = parseHealth(text);
  if (!h.ok) { ctx.problems.push(`${p.key}: worklog/HEALTH.md: ${h.why}; nothing in it was read and nothing closed`); return; }
  ctx.okPrefixes.add(`health:${p.key}:`); ctx.healthAt.set(p.key, h.checkedAt);
  for (const it of h.items) {
    ctx.add(candidate(p, { source: 'health', sourceKey: `health:${p.key}:${it.id}`, sourceRef: it.id, sourceFile: 'worklog/HEALTH.md',
      title: clip(`Site health: ${it.problem}`, 200), text: clip(`Problem: ${it.problem}. Expected: ${it.expected}. Where: ${it.where}. Fix: ${it.fix}. Verify: ${it.verify}`, 1000),
      areas: [/server/i.test(it.site) ? 'server' : 'site'], kind: 'fix', folder: folderOf(it.where), claudeOnly: true, firstSeen: it.firstSeen }));   // a fix here ends in a deploy: Claude's
  }
}
function notesOf(p, now, ctx) {
  if (!fs.existsSync(stateFile(p.path))) return;
  const st = loadState(p.path), all = Object.values(st.items || {}), pre = `notes:${p.key}:`;
  ctx.okPrefixes.add(pre);
  for (const it of noteItems(st, now)) {
    const key = pre + it.id;
    if (it.class_now === 'done') ctx.verdicts.set(key, { lane: 'done', proof: 'The notes page marks it done' });
    else if (it.class_now === 'owner') ctx.verdicts.set(key, { lane: 'waits', cause: 'The notes desk says it waits for the owner', next: OWNER_NEXT });
    else if (it.class_now === 'stale') ctx.verdicts.set(key, { lane: 'blocked', cause: 'The notes desk classed it stale', next: 'It comes back by itself if the notes desk classes it doable again' });
    else if (it.class_now === 'doable' && it.task) ctx.verdicts.set(key, { lane: 'blocked', cause: `Queued for Gemini as task ${it.task}`, next: `Follow it with wk-task show ${it.task}` });
    else if (it.class_now !== 'doable') ctx.verdicts.set(key, { keep: true });   // changed since it was classed: wait for the notes desk
  }
  for (const it of doable(st, now)) {
    ctx.add(candidate(p, { source: 'notes', sourceKey: pre + it.id, aliases: all.filter(o => o.editedTo === it.id).map(o => pre + o.id), sourceRef: it.id,
      sourceFile: 'NOTES_FOR_MASTER.md', title: clip(it.title, 200), text: clip([it.section, it.group, it.title].filter(Boolean).join(' · '), 1000),
      refs: Array.isArray(it.refs) ? it.refs.filter(r => REF_RE.test(r)) : [], areas: null, worker: it.who === 'gemini' ? 'gemini' : 'claude',
      kind: guessKind(it.title), doneTest: testMarker(it.title) }));
  }
}
function failuresOf(now, ctx) {
  ctx.okPrefixes.add('failure:task:');
  const FAILED = new Set(['failed', 'out-of-scope', 'conflict']), old = at => Date.parse(at) < now.getTime() - FAILURE_DAYS * DAY;
  for (const t of listTasks()) {
    const key = `failure:task:${t.id}`;
    if (FAILED.has(t.status)) {
      const p = projectFor(t.repo, ctx.projects);
      if (!p || old(t.created_at)) { ctx.verdicts.set(key, { keep: true }); continue; }
      const allow = Array.isArray(t.allow) ? t.allow.filter(x => typeof x === 'string') : [];
      ctx.add(candidate(p, { source: 'failure', sourceKey: key, sourceRef: t.id, sourceFile: 'a Gemini task', title: clip(`Follow up: ${t.title}`, 200),
        text: clip(`Gemini's task ${t.id} ended ${t.status}${t.note ? `: ${t.note}` : ''}. Allowed files: ${allow.join(', ') || 'none named'}`, 1000),
        kind: 'fix', claudeOnly: true, doneTest: typeof t.test === 'string' && t.test.trim() ? { cmd: t.test.trim() } : null,
        folder: allow.length && /^[^/]+\//.test(allow[0]) ? allow[0].split('/')[0] : null }));
    } else if (t.status === 'merged') ctx.verdicts.set(key, { lane: 'done', proof: `Gemini's task ${t.id} was merged after all` });
    else if (t.status === 'verified') ctx.verdicts.set(key, { keep: true });
    else ctx.verdicts.set(key, { lane: 'blocked', cause: `Gemini's task ${t.id} is ${t.status} now`, next: `Follow it with wk-task show ${t.id}` });
  }
  ctx.okPrefixes.add('failure:job:');
  let ids = [];
  try { ids = fs.readdirSync(jobsDir()).filter(x => TASK_ID.test(x)).sort(); } catch { /* no jobs yet */ }
  for (const id of ids) {
    const m = readJSON(path.join(jobsDir(), id, 'meta.json'));
    if (!m || m.id !== id || m.order || !m.doneTest || typeof m.doneTest.cmd !== 'string') continue;   // a board order's job is followed on its order
    const key = `failure:job:${id}`, code = Number.isInteger(m.doneTest.code) ? m.doneTest.code : null;
    const failed = m.status === 'failed' || (m.status === 'done' && code !== null && code !== 0);
    if (!failed) { if (m.status === 'done' && code === 0) ctx.verdicts.set(key, { lane: 'done', proof: `Job ${id} passed its done-test after all` }); continue; }
    const p = projectFor(m.project_real, ctx.projects);
    if (!p || old(m.created_at)) { ctx.verdicts.set(key, { keep: true }); continue; }
    ctx.add(candidate(p, { source: 'failure', sourceKey: key, sourceRef: id, sourceFile: 'a Claude job', title: clip(`Follow up: ${m.preview || id}`, 200),
      text: clip(`Claude's job ${id} ended ${m.status}${code !== null ? ` (done-test exit ${code})` : ''}${m.error ? `: ${m.error}` : ''}`, 1000),
      kind: 'fix', claudeOnly: true, doneTest: { cmd: m.doneTest.cmd.trim() } }));
  }
}
const IDEA_KIND = { code: 'code', design: 'design', content: 'writing', research: 'research', admin: 'admin', outreach: 'outreach', money: 'other' };
function ideasOf(ctx) {
  let ev = [];
  try { ev = readEvents(); } catch { return; }
  if (!ev.length) return;
  ctx.okPrefixes.add('idea:');
  for (const i of derive(ev).ideas.values()) {
    const key = `idea:${i.id}`;
    if (i.status === 'yes') {   // only after the owner's OK
      const p = ctx.projects.find(x => x.key === i.project);
      if (!p) { ctx.verdicts.set(key, { keep: true }); continue; }
      const effort = Number(i.effort);
      ctx.add(candidate(p, { source: 'idea', sourceKey: key, sourceRef: i.id, sourceFile: 'the steward', title: clip(i.title, 200),
        text: clip(`${oneLine(i.title)}. Why: ${oneLine(i.why)}${i.ask ? `. Asked: ${oneLine(i.ask)}` : ''}`, 1000), kind: IDEA_KIND[i.kind] || 'other',
        size: effort <= 2 ? 'S' : effort >= 4 ? 'L' : 'M', ownerGate: i.kind === 'money' ? { cause: 'money', why: 'Money: a money idea is the owner\'s to carry out' } : null }));
    } else if (i.status === 'no') ctx.verdicts.set(key, { lane: 'blocked', cause: 'The owner said no to this idea', next: 'Nothing to do' });
    else if (i.status === 'later') ctx.verdicts.set(key, { lane: 'waits', cause: 'The owner said later', next: OWNER_NEXT });
    else ctx.verdicts.set(key, { keep: true });
  }
}
// Everything the sources say now. Reads only: no lock, no writes.
export function readSources(now = new Date()) {
  const projects = readProjects().projects.map((p, index) => ({ ...p, index, real: real(p.path) }));
  const ctx = { now, projects, candidates: [], verdicts: new Map(), okPrefixes: new Set(), pausedRefs: new Set(), phase: new Map(), healthAt: new Map(), problems: [], extra: stewardWords() };
  const keys = new Set(), files = new Set();
  ctx.add = c => { if (!keys.has(c.sourceKey)) { keys.add(c.sourceKey); ctx.candidates.push(c); } };
  const once = f => { const r = real(f); if (files.has(r)) return null; files.add(r); return readText(f); };
  for (const p of projects) {
    const ph = once(path.join(p.path, 'worklog', 'PHASE.md')); if (ph !== null) phaseOf(p, ph, now, ctx);
    const he = once(path.join(p.path, 'worklog', 'HEALTH.md')); if (he !== null) healthOf(p, he, ctx);
    notesOf(p, now, ctx);
  }
  failuresOf(now, ctx);
  ideasOf(ctx);
  for (const c of ctx.candidates) if (!c.areas) {   // notes items: the area of the first PHASE row they name
    const a = c.refs.map(r => ctx.phase.get(c.projectKey)?.areas.get(r)).find(Boolean);
    c.areas = a || ['other'];
  }
  const rank = c => SOURCES.indexOf(c.source) * 1e6 + (projects.find(p => p.key === c.projectKey)?.index ?? 999);
  ctx.candidates.sort((a, b) => rank(a) - rank(b));   // the order the plan names; inside a source, the order of the files
  return ctx;
}

// ---------------------------------------------------------------- the rules: which lane an order belongs in
const TEST_FROM = Object.freeze({ source: 'came with the order\'s source', gemini: 'came from Gemini', job: 'was given inside a Claude job' });
// inside a job Watchkeeper started (wk-claude marks every Claude call it starts) or the week engine itself: not the owner, not a tab
export const inJob = (env = process.env) => Boolean(env.WK_CLAUDE_JOB) || env.WK_ENGINE === '1';
export function rulesLane(o, ctx = {}) {
  if (o.ownerGate) return { lane: 'waits', cause: o.ownerGate.why, next: OWNER_NEXT, never: o.ownerGate.cause };
  // legal wording never becomes an order, whatever the title says: the kind alone sends it to the owner
  if (o.kind === 'legal') return { lane: 'waits', cause: `${NEVER_LABEL.legal}: the order's kind is legal`, next: OWNER_NEXT, never: 'legal' };
  const hit = neverRule(`${o.title} ${o.text || ''} ${o.note || ''}`, ctx);
  if (hit) return { lane: 'waits', cause: hit.why, next: OWNER_NEXT, never: hit.cause };
  if (o.goneWhy) return { lane: 'blocked', cause: o.goneWhy, next: o.goneNext || null };
  const states = ctx.phase?.get(o.projectKey)?.states;
  const open = (o.deps || []).filter(d => states && states.has(d) && states.get(d) !== 'done');
  if (open.length) return { lane: 'blocked', cause: `Waits for ${open.join(', ')}`, next: `It moves on by itself when PHASE.md marks ${open.length > 1 ? 'them' : 'it'} done` };
  if (!isDir(o.project)) return { lane: 'blocked', cause: 'The project folder is missing', next: 'Check the projects list (wk-projects list)' };
  const t = o.doneTest ? checkTest(o.doneTest.cmd) : null;
  if (!t || !t.ok) {
    return { lane: 'blocked', cause: o.doneTest ? `The done-test is refused: ${t.why}` : 'No done-test yet: nothing a script can run proves it done',
      next: `Give it one: wk-board test ${o.id || '<id>'} --cmd "<command>"` };
  }
  // Whose command it is (P2-305, the merge's security pass). The week engine runs a done-test without the owner's press, so
  // it must be one the owner or a Claude tab gave on this board (testBy 'board': wk-board add --test, test --cmd, test --ok).
  // One that came with the order's source (a marker in a file of the project, a failed task, a job record), from Gemini or
  // from inside a Claude job is text another hand can write: it waits for the owner. A row that does not say fails closed.
  if (o.testBy !== 'board') {
    return { lane: 'waits', cause: `Its done-test ${Object.hasOwn(TEST_FROM, String(o.testBy)) ? TEST_FROM[o.testBy] : TEST_FROM.source}, not from you: read it, then confirm it or give another`,
      next: `wk-board test ${o.id || '<id>'} --ok (or --cmd "<command>")` };
  }
  return { lane: 'ready', cause: null, next: null };
}
function setLane(o, lane, { cause = null, next = null, proof } = {}, now, evs, by = 'board') {
  const from = o.lane;
  if (from === lane && o.cause === cause && o.next === next && (proof === undefined || o.proof === proof)) return false;
  o.lane = lane; o.cause = cause; o.next = next;
  if (proof !== undefined) o.proof = proof;
  o.updatedAt = iso(now);
  if (from !== lane) {
    o.laneAt = iso(now);
    if (lane === 'working') o.startedAt = iso(now);
    if (lane === 'done') o.doneAt = iso(now);
    if (from === 'done') { o.doneAt = null; if (proof === undefined) o.proof = null; }
    evs.push({ at: iso(now), id: o.id, ev: 'lane', from, to: lane, cause: cause || proof || null, by });
  }
  return from !== lane;
}
function applyRules(o, rctx, now, evs) { const r = rulesLane(o, rctx); o.derived = true; return setLane(o, r.lane, r, now, evs); }
function applyTry(o, { code, cause = '', job = null }, now, evs, rctx, by = 'board') {
  if (job && o.jobs.some(j => j.id === job && Number.isInteger(j.code))) return false;   // this job's result is in already
  const at = iso(now);
  if (job) { const j = o.jobs.find(x => x.id === job); if (j) Object.assign(j, { code, at }); else o.jobs.push({ id: job, code, at }); }
  evs.push({ at, id: o.id, ev: 'try', code, job, cause: clip(cause, 200) || null, by });
  if (code === 0) {
    setLane(o, 'done', { proof: `The done-test passed (exit 0)${job ? ` in job ${job}` : ''}: ${clip(o.doneTest?.cmd || '', 200)}` }, now, evs, by);
    o.derived = false; return true;
  }
  o.tries = (o.tries || 0) + 1;
  o.lastFail = { code, cause: clip(cause, 300) || null, job, at };
  const what = clip(cause || `exit ${code}`, 160);
  if (o.tries >= MAX_TRIES) {
    setLane(o, 'blocked', { cause: `Failed ${o.tries} times; last: ${what}`, next: `Look at it by hand, then: wk-board move ${o.id} ready (the tries start again), or done --proof "..."` }, now, evs, by);
    o.derived = false; return true;
  }
  const r = rulesLane(o, rctx);
  setLane(o, r.lane, r.lane === 'ready' ? { cause: `Try ${o.tries} of ${MAX_TRIES} failed: ${what}`, next: null } : r, now, evs, by);
  o.derived = true; return true;
}

// ---------------------------------------------------------------- the file, under the lock
export const readOrders = () => readLines(ordersFile()).filter(o => ORDER_ID.test(String(o.id)) && LANES.includes(o.lane));
const writeOrders = list => writeFile(ordersFile(), list.map(o => JSON.stringify(o)).join('\n') + (list.length ? '\n' : ''));
function locked(now, ctx, fn) {
  return withLock(lockFile(), () => {
    const orders = readOrders(), evs = [];
    let top = 0;
    for (const o of orders) top = Math.max(top, idNum(o.id));
    for (const e of readLines(eventsFile())) if (ORDER_ID.test(String(e.id))) top = Math.max(top, idNum(e.id));   // ids are never used twice
    const newId = () => `o${++top}`;
    const r = fn(orders, evs, ctx, newId);
    writeOrders(orders);
    for (const e of evs) appendLine(eventsFile(), e);
    return r;
  });
}
function newOrder(c, id, now) {
  const at = iso(now);
  const o = { id, project: c.project, projectKey: c.projectKey, projectName: c.projectName, folder: c.folder || null, area: c.areas[0], areas: c.areas,
    title: c.title, text: c.text || '', doneTest: c.doneTest ? { cmd: c.doneTest.cmd } : null, testBy: c.doneTest ? 'source' : null, size: c.size, kind: c.kind,
    geminiFit: false, worker: c.worker, lane: 'blocked', derived: true, tries: 0, cause: null, next: null, proof: null, lastFail: null,
    source: c.source, sourceKey: c.sourceKey, itemKey: c.itemKey || null, sourceRef: c.sourceRef || null, sourceFile: c.sourceFile || null, sourceSays: null,
    from: c.from, refs: c.refs || [], deps: c.deps || [], dueOn: c.dueOn || null, ownerGate: c.ownerGate || null, claudeOnly: !!c.claudeOnly,
    goneWhy: null, goneNext: null, job: null, jobs: [], note: c.note || null, createdAt: at, updatedAt: at, laneAt: at, lastSeen: at, startedAt: null, doneAt: null };
  o.geminiFit = geminiFit(o);
  return o;
}
function created(o, ctx, now, evs) {
  const r = rulesLane(o, ctx);
  Object.assign(o, { lane: r.lane, cause: r.cause, next: r.next, derived: true });
  evs.push({ at: iso(now), id: o.id, ev: 'created', lane: o.lane, source: o.source, sourceKey: o.sourceKey, by: o.from, cause: o.cause });
}
function refresh(o, c, now) {
  o.title = c.title; o.text = c.text || ''; o.refs = c.refs || []; o.deps = c.deps || []; o.areas = c.areas; o.area = c.areas[0];
  o.ownerGate = c.ownerGate || null; o.claudeOnly = !!c.claudeOnly; o.sourceRef = c.sourceRef || o.sourceRef;
  if (c.dueOn) o.dueOn = c.dueOn;
  if (c.folder) o.folder = c.folder;
  if (o.testBy !== 'board') { o.doneTest = c.doneTest ? { cmd: c.doneTest.cmd } : null; o.testBy = o.doneTest ? 'source' : null; }
  o.geminiFit = geminiFit(o);
  o.lastSeen = iso(now); o.goneWhy = null; o.goneNext = null; o.sourceSays = null;
}
function defaultVerdict(o, ctx) {
  if (o.source === 'health') return { lane: 'done', proof: `It left worklog/HEALTH.md (checks of ${ctx.healthAt.get(o.projectKey) || 'the last run'})` };
  return { lane: 'blocked', cause: `It is gone from ${o.sourceFile || SOURCE_NAMES[o.source]}`, next: `If the work is finished: wk-board move ${o.id} done --proof "..."` };
}
function mergeLocked(orders, evs, ctx, newId) {
  const now = ctx.now, sum = { created: 0, moved: 0, closed: 0, reopened: 0, retargeted: 0, jobs: 0, problems: ctx.problems };
  const byKey = new Map(orders.map(o => [o.sourceKey, o])), seen = new Set();
  for (const c of ctx.candidates) {
    let o = byKey.get(c.sourceKey);
    if (!o) {   // the same item under a new key: a dated item with a later date, a notes item that was edited
      o = orders.find(x => x.lane !== 'done' && !seen.has(x.sourceKey) && ((c.itemKey && x.itemKey === c.itemKey) || (c.aliases || []).includes(x.sourceKey)));
      if (o) {
        evs.push({ at: iso(now), id: o.id, ev: 'retargeted', from: o.sourceKey, to: c.sourceKey, by: 'board' });
        byKey.delete(o.sourceKey); o.sourceKey = c.sourceKey; o.itemKey = c.itemKey || o.itemKey; byKey.set(c.sourceKey, o); sum.retargeted++;
      }
    }
    seen.add(c.sourceKey);
    if (!o) { o = newOrder(c, newId(), now); created(o, ctx, now, evs); orders.push(o); byKey.set(c.sourceKey, o); sum.created++; continue; }
    refresh(o, c, now);
    if (o.lane === 'working' || o.lane === 'review') {   // paused, or now the owner's, while a job ran: the owner wins; the engine sees the lane and stops
      const r = rulesLane(o, ctx);
      if (r.lane === 'waits') {
        if (setLane(o, 'waits', { cause: `Taken off ${LANE_NAMES[o.lane]}: ${r.cause}`, next: r.next }, now, evs)) sum.moved++;
        o.derived = true; continue;
      }
    }
    if (o.lane === 'done' && c.firstSeen && o.doneAt && Date.parse(c.firstSeen) > Date.parse(o.doneAt)) {   // back in HEALTH.md after it was done
      o.tries = 0; evs.push({ at: iso(now), id: o.id, ev: 'reopened', why: `Back in ${o.sourceFile} since ${c.firstSeen}`, by: 'board' });
      applyRules(o, ctx, now, evs); sum.reopened++; continue;
    }
    if (o.derived && applyRules(o, ctx, now, evs)) sum.moved++;
  }
  const prefixes = [...ctx.okPrefixes];
  for (const o of orders) {
    if (seen.has(o.sourceKey)) continue;
    if (o.source === 'add') {
      if (o.derived) { if (applyRules(o, ctx, now, evs)) sum.moved++; }
      else if (o.lane === 'working' || o.lane === 'review') {   // as for a source's order above: what the rules now send to the owner leaves Working (a row whose done-test is no longer the board's own)
        const r = rulesLane(o, ctx);
        if (r.lane === 'waits') { if (setLane(o, 'waits', { cause: `Taken off ${LANE_NAMES[o.lane]}: ${r.cause}`, next: r.next }, now, evs)) sum.moved++; o.derived = true; }
      }
      continue;
    }
    if (!prefixes.some(pre => o.sourceKey.startsWith(pre))) continue;   // its source could not be read: nothing changes
    const v = ctx.verdicts.get(o.sourceKey) || (o.itemKey && ctx.verdicts.get(o.itemKey)) || defaultVerdict(o, ctx);
    if (v.keep) continue;
    o.sourceSays = v.proof || v.cause || null;
    if (!o.derived && !(['blocked', 'waits'].includes(o.lane) && v.lane === 'done')) continue;   // Working and In review: the job decides
    if (v.lane === 'done') { if (setLane(o, 'done', { proof: v.proof }, now, evs)) sum.closed++; o.derived = false; continue; }
    o.goneWhy = v.cause; o.goneNext = v.next || null;
    if (setLane(o, v.lane, { cause: v.cause, next: v.next || null }, now, evs)) sum.moved++;
  }
  for (const o of orders) {   // the jobs the engine started (wk-claude meta.json, read only)
    if (o.lane !== 'working' || !o.job || !TASK_ID.test(o.job)) continue;
    const m = readJSON(path.join(jobsDir(), o.job, 'meta.json'));
    if (!m || m.id !== o.job || !FINAL_JOB.has(m.status)) continue;
    const code = m.doneTest && Number.isInteger(m.doneTest.code) ? m.doneTest.code : null;
    // The record counts only as this order's own (P2-305, the review of the integration). wk-claude writes into it the order
    // the engine sent and that order's done-test; a finished record for another order or for none, or for another command,
    // says nothing about this order's done-test, whatever result it carries (in the review a hand-written line closed an order).
    // Then neither a pass nor a failed try is counted: the order waits In review, where the owner looks. The record's own
    // words never reach the board; an order id is named only when it has the form of one.
    const mine = typeof o.doneTest?.cmd === 'string' ? o.doneTest.cmd : null;
    let odd = null;
    if (m.order !== o.id) odd = `is recorded for ${typeof m.order === 'string' && ORDER_ID.test(m.order) ? `order ${m.order}` : 'no order'}, not for this one`;
    else if (m.status === 'done' && code === null) {
      setLane(o, 'review', { cause: `Job ${o.job} finished without a result of the done-test`, next: `Check it, then: wk-board move ${o.id} done --proof "..."` }, now, evs);
      o.derived = false; sum.jobs++; continue;
    } else if (mine === null || !m.doneTest || m.doneTest.cmd !== mine) odd = "is recorded with a done-test that is not this order's";
    if (odd) {
      setLane(o, 'review', { cause: `Job ${o.job} ${odd}; its result was not counted`, next: `Check it by hand, then: wk-board move ${o.id} done --proof "..." (or ready, to run it again)` }, now, evs);
      o.derived = false; sum.jobs++; continue;
    }
    const fail = m.status === 'done' ? code : code !== null && code !== 0 ? code : 1;
    if (applyTry(o, { code: fail, cause: fail === 0 ? '' : clip(m.error || `the job ${m.status}${code !== null ? `; the done-test exited ${code}` : ''}`, 300), job: o.job }, now, evs, ctx)) sum.jobs++;
  }
  return sum;
}
// Read every source and bring the board up to date. Returns counts.
export function syncBoard({ now = new Date() } = {}) {
  const ctx = readSources(now);
  return locked(now, ctx, (orders, evs, c, newId) => mergeLocked(orders, evs, c, newId));
}

// ---------------------------------------------------------------- the contract: nextReady({now, cfg}) and addOrder(o)
export const pidAlive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };   // as nx does: EPERM counts as gone
const orchFromRemote = () => { const o = readRemote().orchestration; return typeof o === 'string' && o.trim() ? path.resolve(expand(o.trim())) : null; };
function heldArea(o, cache, alive, ownPid) {
  if (!cache.has(o.project)) cache.set(o.project, findOrchestration(o.project) || orchFromRemote());
  const orch = cache.get(o.project);
  if (!orch) return null;
  for (const a of o.areas?.length ? o.areas : [o.area]) {
    if (!AREAS.includes(a)) continue;
    let s; try { s = fs.readFileSync(path.join(orch, 'locks', a), 'utf8'); } catch { continue; }
    const [pidS, tab = ''] = s.trim().split('|'), pid = Number(pidS);
    if (Number.isInteger(pid) && pid > 0 && pid !== ownPid && alive(pid)) return { area: a, tab: clip(tab, 60) || 'another tab', pid };
  }
  return null;
}
const NEUTRAL = { tier: 2, minutes7: 0, score: 0 };   // no folder known: with the folders nobody worked on this week
function weightOf(o, cache, projects, now) {
  const p = projects.find(x => x.key === o.projectKey);
  let repoDir = o.project, folder = o.folder;
  if (p && p.kind === 'folder' && p.repo) { repoDir = p.repo; folder = folder || path.relative(p.repo, p.path).split(path.sep)[0]; }
  if (!cache.has(repoDir)) cache.set(repoDir, weights(repoDir, { now }));
  const w = cache.get(repoDir);
  if (!w) return NEUTRAL;
  if (!folder) for (const m of `${o.title} ${o.text}`.matchAll(/([A-Za-z0-9._-]+)\//g)) if (w.by.has(m[1])) { folder = m[1]; break; }
  return (folder && w.by.get(folder)) || NEUTRAL;
}
const areaRank = o => Math.min(...(o.areas?.length ? o.areas : [o.area]).map(a => AREA_RANK[a] ?? 2));
// The order that should start next and why the ones before it were passed over: { order, row, skipped }.
// cfg: worker (claude, the default; gemini; any), sizes (like ['S', 'M']), ownPid (a lock held by this pid is ours), skip (ids),
// sync (false: no reading of the sources first), alive (pid -> boolean, for tests).
export function pickReady({ now = new Date(), cfg = {} } = {}) {
  const worker = cfg.worker ?? 'claude', sizes = Array.isArray(cfg.sizes) && cfg.sizes.length ? cfg.sizes : SIZES;
  const alive = typeof cfg.alive === 'function' ? cfg.alive : pidAlive, skip = new Set(cfg.skip || []);
  let orders, projects;
  if (cfg.sync === false) { orders = readOrders(); projects = readProjects().projects; }
  else {
    const ctx = readSources(now); projects = ctx.projects;
    orders = locked(now, ctx, (list, evs, c, newId) => { mergeLocked(list, evs, c, newId); return list; });
  }
  const skipped = [];
  const cands = orders.filter(o => {
    if (o.lane !== 'ready' || !o.doneTest || o.testBy !== 'board' || !checkTest(o.doneTest.cmd).ok || skip.has(o.id)) return false;
    if (worker !== 'any' && o.worker !== worker) return false;
    if (!sizes.includes(o.size)) { skipped.push({ id: o.id, why: `size ${o.size} is not wanted now` }); return false; }
    return true;
  });
  const wCache = new Map(), w = new Map(cands.length > 1 ? cands.map(o => [o.id, weightOf(o, wCache, projects, now)]) : []);
  const pIndex = o => { const i = projects.findIndex(p => p.key === o.projectKey); return i < 0 ? 1e6 : i; };
  cands.sort((a, b) => {
    const wa = w.get(a.id) || NEUTRAL, wb = w.get(b.id) || NEUTRAL;
    return areaRank(a) - areaRank(b) || wa.tier - wb.tier || (wa.tier === 1 ? wb.minutes7 - wa.minutes7 : 0) || wb.score - wa.score   // as ranking() sorts
      || SOURCES.indexOf(a.source) - SOURCES.indexOf(b.source)
      || pIndex(a) - pIndex(b) || String(a.createdAt).localeCompare(String(b.createdAt)) || idNum(a.id) - idNum(b.id);
  });
  const oCache = new Map();
  for (const o of cands) {
    const held = heldArea(o, oCache, alive, cfg.ownPid);
    if (held) { skipped.push({ id: o.id, why: `the ${held.area} area is held by ${held.tab}` }); continue; }
    return { order: contractOf(o), row: o, skipped };
  }
  return { order: null, row: null, skipped };
}
const contractOf = o => ({ id: o.id, project: o.project, area: o.area, title: o.title, doneTest: o.doneTest.cmd, size: o.size, kind: o.kind, worker: o.worker, source: o.source });
// The contract: { id, project, area, title, doneTest, size, kind, worker, source } or null. It never hands out an order whose
// area another tab's nx lock holds, and the same source item is one order however often it is read.
export function nextReady({ now = new Date(), cfg = {} } = {}) { return pickReady({ now, cfg }).order; }

function resolveProject(spec, projects) {
  if (typeof spec !== 'string' || !spec.trim()) throw new BoardError('an order needs a project: a key from wk-projects list, or a folder', 2);
  if (!projects.length) throw new BoardError('there is no projects list yet: run wk-projects scan', 1);
  const byKey = projects.find(p => p.key === spec.trim());
  if (byKey) return { p: byKey, sub: null };
  const d = real(path.resolve(expand(spec.trim())));
  const p = projectFor(d, projects);
  if (!p) throw new BoardError(`${clip(spec, 80)} is not in the projects list (wk-projects list)`, 2);
  const rel = path.relative(p.real, d);
  return { p, sub: rel && !rel.startsWith('..') ? rel.split(path.sep)[0] : null };
}
const pickOne = (v, list, name, dflt) => {
  const x = v === undefined || v === null || v === '' ? dflt : String(v).trim();
  if (!list.includes(x)) throw new BoardError(`${name} must be one of ${list.join(', ')}`, 2);
  return x;
};
// Add one order (wk-board add). o: { project, title, test, area, size, kind, worker, from, folder, note }.
// Returns the order; an open order with the same project and title comes back with existed: true instead of a second one.
export function addOrder(o = {}, { now = new Date(), env = process.env, job = inJob(env) } = {}) {
  const ctx = readSources(now);
  const { p, sub } = resolveProject(o.project, ctx.projects);
  const title = clip(o.title, 200);
  if (!title) throw new BoardError('an order needs a title', 2);
  const from = pickOne(o.from, FROM, 'from', 'claude'), worker = pickOne(o.worker, WORKERS, 'worker', 'claude');
  if (from === 'gemini' && worker !== 'claude') throw new BoardError('an order from Gemini is for Claude (worker claude); Gemini queues its own work with wk-task', 2);
  const areaList = (Array.isArray(o.area) ? o.area : String(o.area ?? 'other').split(',')).map(a => String(a).trim()).filter(Boolean);
  for (const a of areaList) if (!AREAS.includes(a)) throw new BoardError(`area must be one of ${AREAS.join(', ')}`, 2);
  const size = pickOne(o.size, SIZES, 'size', 'M'), kind = pickOne(o.kind, KINDS, 'kind', 'code');
  let doneTest = null;
  if (o.test !== undefined && o.test !== null && String(o.test).trim()) {
    const t = checkTest(String(o.test));
    if (!t.ok) throw new BoardError(`the done-test is refused: ${t.why}`, 2);
    doneTest = { cmd: t.cmd };
  }
  let folder = sub;
  if (o.folder !== undefined && o.folder !== null && String(o.folder).trim()) {
    folder = String(o.folder).trim().replace(/\/+$/, '');
    if (!/^[^/\\\0]{1,200}$/.test(folder) || folder === '.' || folder === '..') throw new BoardError('folder must be one top-level folder of the project', 2);
  }
  const note = clip(o.note, 1000) || null;
  return locked(now, ctx, (orders, evs, c, newId) => {
    const norm = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const dup = orders.find(x => x.source === 'add' && x.project === p.path && x.lane !== 'done' && norm(x.title) === norm(title));
    if (dup) return { ...dup, existed: true };
    const id = newId();
    const row = newOrder(candidate(p, { source: 'add', sourceKey: `add:${id}`, sourceFile: 'wk-board add', title, text: note || '', note, areas: areaList.length ? areaList : ['other'],
      doneTest, size, kind, worker, from, folder, refs: refsIn(`${title} ${note || ''}`) }), id, now);
    // who gave the done-test: only one from the owner or a Claude tab runs without the owner's word. An order from Gemini, or one
    // added inside a Claude job (its brief may be Gemini's text), keeps its test and waits for the owner to confirm it.
    // job: true also when the caller saw a job above the command that the mark in the environment does not show (wk-board).
    row.testBy = !doneTest ? null : from === 'gemini' ? 'gemini' : job ? 'job' : 'board';
    created(row, c, now, evs);
    orders.push(row);
    return { ...row };
  });
}

// ---------------------------------------------------------------- moves, done-tests and tries
const findOrder = (orders, id) => {
  const o = orders.find(x => x.id === id);
  if (!o) throw new BoardError(`there is no order ${clip(id, 20)}`, 2);
  return o;
};
const checkId = id => { if (!ORDER_ID.test(String(id))) throw new BoardError(`an order id looks like o12, not ${clip(id, 20)}`, 2); };
// Give an order its done-test (wk-board test). An order the rules hold moves by itself; one blocked by hand stays blocked.
// Give an order its done-test (cmd), or confirm the one it has (cmd undefined: wk-board test <id> --ok). Either makes the
// command the board's own (testBy 'board'), which the week engine may run without the owner's press: so it is the owner's
// or a Claude tab's step, never one for a Claude job or the engine (P2-305, the merge's security pass).
export function setTest(id, cmd, { now = new Date(), env = process.env, job = inJob(env) } = {}) {
  checkId(id);
  if (job) throw new BoardError('a done-test is given or confirmed by the owner or a Claude tab, never from inside a Claude job or the week engine; the order waits for the owner', 1);
  const given = cmd !== undefined;
  const t = given ? checkTest(cmd) : null;
  if (t && !t.ok) throw new BoardError(`the done-test is refused: ${t.why}`, 2);
  const ctx = readSources(now);
  return locked(now, ctx, (orders, evs, c) => {
    const o = findOrder(orders, id);
    if (o.lane === 'done') throw new BoardError(`order ${id} is done; move it to ready first if it needs doing again`, 1);
    let cmdNow = t && t.cmd;
    if (!given) {
      if (!o.doneTest || typeof o.doneTest.cmd !== 'string') throw new BoardError(`order ${id} has no done-test to confirm; give it one: wk-board test ${id} --cmd "<command>"`, 1);
      const have = checkTest(o.doneTest.cmd);
      if (!have.ok) throw new BoardError(`the done-test of order ${id} is refused: ${have.why}; give another: wk-board test ${id} --cmd "<command>"`, 1);
      cmdNow = have.cmd;
    }
    o.doneTest = { cmd: cmdNow }; o.testBy = 'board'; o.geminiFit = geminiFit(o); o.updatedAt = iso(now);
    evs.push({ at: iso(now), id, ev: 'test', cmd: cmdNow, by: 'cli', ...(given ? {} : { confirmed: true }) });
    if (o.derived) applyRules(o, c, now, evs);
    return { ...o };
  });
}
export const confirmTest = (id, opts = {}) => setTest(id, undefined, opts);
// Move an order by hand or by the engine. Ready and Working need the rules to say ready; Waits for you leads only to Done.
export function moveOrder(id, lane, opts = {}, { now = new Date() } = {}) {
  checkId(id);
  if (!LANES.includes(lane)) throw new BoardError(`the lane must be one of ${LANES.join(', ')}`, 2);
  if (lane === 'done' && !oneLine(opts.proof)) throw new BoardError('done needs a proof: what shows it is done (a test run, a commit, a live check)', 2);
  if ((lane === 'blocked' || lane === 'waits') && !oneLine(opts.cause)) throw new BoardError(`${LANE_NAMES[lane]} needs a cause`, 2);
  if (opts.job !== undefined && opts.job !== null && !TASK_ID.test(String(opts.job))) throw new BoardError('a job id looks like 20261207-101500-name-1', 2);
  const ctx = readSources(now);
  return locked(now, ctx, (orders, evs, c) => {
    const o = findOrder(orders, id);
    if (o.lane === lane) throw new BoardError(`order ${id} is in ${LANE_NAMES[lane]} already`, 1);
    if (!MOVES[o.lane].includes(lane)) throw new BoardError(`order ${id} cannot go from ${LANE_NAMES[o.lane]} to ${LANE_NAMES[lane]}${o.lane === 'waits' ? ': only the owner decides it' : ''}`, 1);
    if (lane === 'ready' || lane === 'working') {
      const r = rulesLane({ ...o, goneWhy: null }, c);
      if (r.lane !== 'ready') throw new BoardError(`order ${id} is not ready: ${r.cause}`, 1);
    }
    if (o.lane === 'blocked' && lane === 'ready') o.tries = 0;
    if (lane === 'working') { o.job = opts.job || null; if (o.job && !o.jobs.some(j => j.id === o.job)) o.jobs.push({ id: o.job, code: null, at: iso(now) }); }
    o.goneWhy = null; o.goneNext = null;
    setLane(o, lane, { cause: clip(opts.cause, 300) || null, next: clip(opts.next, 300) || null, proof: lane === 'done' ? clip(opts.proof, 500) : undefined }, now, evs, opts.by || 'cli');
    o.derived = lane === 'ready';
    return { ...o };
  });
}
// Record one run of the done-test (wk-board try). Exit 0 closes the order; three failures block it.
export function recordTry(id, { code, cause = '', job = null } = {}, { now = new Date() } = {}) {
  checkId(id);
  if (!Number.isInteger(code) || code < 0 || code > 255) throw new BoardError('the code is the exit code of the done-test, 0 to 255', 2);
  if (job !== null && job !== undefined && !TASK_ID.test(String(job))) throw new BoardError('a job id looks like 20261207-101500-name-1', 2);
  const ctx = readSources(now);
  return locked(now, ctx, (orders, evs, c) => {
    const o = findOrder(orders, id);
    if (!['ready', 'working', 'review'].includes(o.lane)) throw new BoardError(`order ${id} is in ${LANE_NAMES[o.lane]}; a try counts only while it is ready, working or in review`, 1);
    if (!o.doneTest) throw new BoardError(`order ${id} has no done-test`, 1);
    const counted = applyTry(o, { code, cause, job: job || null }, now, evs, c, 'cli');
    return { ...o, counted };
  });
}
export function showOrder(id) {
  checkId(id);
  const o = readOrders().find(x => x.id === id);
  if (!o) throw new BoardError(`there is no order ${id}`, 2);
  return { ...o, events: readLines(eventsFile()).filter(e => e.id === id) };
}
// Counts per lane; Done counts the last `days` days only
export function counts({ now = new Date(), days = 7 } = {}) {
  const c = Object.fromEntries(LANES.map(l => [l, 0]));
  for (const o of readOrders()) if (o.lane !== 'done' || Date.parse(o.doneAt) >= now.getTime() - days * DAY) c[o.lane]++;
  return c;
}
export function brief({ now = new Date() } = {}) {
  const c = counts({ now });
  return `Board: ${c.ready} ready, ${c.working} working, ${c.waits} wait for you, ${c.review} in review, ${c.blocked} blocked, ${c.done} done in 7 days.`;
}
