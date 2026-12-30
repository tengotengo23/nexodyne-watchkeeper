#!/usr/bin/env node
// wk-engine: Watchkeeper's week engine (P2-305 R3). A plain Node process that looks at the week every engine.tickMin minutes and,
// when every rule holds, hands exactly one piece of work to wk-claude: the next order from the owner's board or, when no order can
// start, the next task waiting in the queue (~/.wk/tasks, wk-task add). Every piece is one new Claude chat of its own. No model is
// called in any look, so a held engine costs no tokens. The only workers it ever starts are `wk-claude run --from engine --order
// <id>` and `... --task <id>`; a done-test never passes through here (wk-claude reads it from the board, wk-task from the queue).
//
//   wk-engine start --owner-pid <pid>    start the engine, tied to the Claude tab or W panel window with that process id
//   wk-engine stop                       stop the engine and every running Claude job
//   wk-engine status [--json]            what the engine is doing, in plain words
//   wk-engine tick [--json]              one look now: {decision, reason, nextLookAt, order, tickMin, waitingTasks}; a look by
//                                        hand starts nothing. order is the order or the queued task (then "task": true)
//   wk-engine live                       leave the practice run (refused until docs/TERMS-REGISTER.md has the owner's approval line)
//   wk-engine practice [--why "<text>"] [--bypass]    back to the practice run; --bypass records a safety bypass
//
// Exit codes: 0 done · 1 an error (config or policy unreadable, the engine block missing) · 2 usage · 3 refused by a rule.
//
// Files, all in ~/.wk/engine/: state.json (rewritten on every look), log.jsonl (what changed), live.json (the live switch and the
// day the ramp began), stop-request (the mark `stop` leaves for the running engine), engine.out (the running engine's own output).
//
// CP A7 and A9 as code: `start` needs the process id of the window that starts it; that process must be alive and be an ancestor
// of the start command. It refuses under launchd (or another service manager) and under cron, inside a Claude job, and wherever
// the process list cannot be read (Windows included): it fails closed. The engine then lives only as long as that window does.
// A job it has started is not tied to the window: when the window closes or the week resets, the job at work finishes its
// order under wk-claude's own limits, and `wk-engine stop` or the Stop switch ends it. On LOW_RAM the engine stops that job too.
//
// Test-only settings, honoured only while the Watchkeeper home (WK_HOME) is a temporary folder outside the account's own home:
// WK_ENGINE_PS_OVERLAY (a JSON file of process rows laid over the real process list), WK_ENGINE_TICK_MS (a fast tick) and
// WK_ENGINE_TERMS (a stand-in for docs/TERMS-REGISTER.md). With the real ~/.wk none of them does anything.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { root, gates, killOn, tempHome, SYSTEM_ENV, PS_BIN, helperEnv } from './lib.mjs';
import { loadConfig, paceDecision, weekWindow, meterOk, fiveHourOf, ownerActive, meterFile, HOUR, WEEK, iso } from './steward-lib.mjs';
import { wkHome, listTasks, ensureDir, writeFile, appendLine, readJSON, oneLine, withLock } from './gemini-lib.mjs';
import { aliveInFlight } from './wk-dispatch.mjs';
import { minutesOf } from './wk-task.mjs';
import { pickReady, moveOrder, readOrders, syncBoard, SIZES, SOURCE_NAMES } from './board-lib.mjs';
import { listJobs, view, breakerNow, lowRamFile, briefsDir, waitingTasks, giveTaskBack, ID_RE, HOURLY_MAX, BREAK_AFTER } from './wk-claude.mjs';
import { config as modelConfig, laneFor } from './model-pick.mjs';

const SELF = fileURLToPath(import.meta.url), CLAUDE_WORK = path.join(path.dirname(SELF), 'wk-claude.mjs');
const MIN = 60000, FINAL = new Set(['done', 'failed', 'stopped']);
const REFUSED_HOURS = 6, LIST_MAX = 50, LOG_MAX = 1024 * 1024, AGENT_STATS_MAX = 50000, BOARD_PROJECTS_MAX = 40;
const PRESS = 'the week engine starts only from your own press in a Claude tab or the W panel';
const OFF = 'The week engine is off: the steward config has no engine block.';
// what the owner must know before closing the window to stop the work (R3 review, should-fix 4)
const JOB_RUNS_ON = 'When the window closes or the week resets, a job that is already running still finishes; /wk engine stop or the Stop switch ends it. On LOW_RAM the engine stops its running job too.';
const STOPPED = {
  stop_switch: 'the Stop switch is on',
  owner_gone: 'the window that started the engine has closed',
  weekly_reset: 'the week has reset; the new week needs a new press',
  owner_stop: 'you stopped it (wk engine stop)',
  signal: 'the engine process was ended',
  gone: 'the engine process is gone (the Mac restarted, or the process was ended)',
  off: 'the engine block is gone from the steward config',
};
const USAGE = `usage: wk-engine start --owner-pid <pid> | stop | status [--json] | tick [--json] | live | practice [--why "<text>"] [--bypass]`;

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const ms = s => { const n = Date.parse(typeof s === 'string' ? s : ''); return Number.isFinite(n) ? n : null; };
const pct = v => Math.round(v * 100) + '%';
const pad = n => String(n).padStart(2, '0');
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const sleep = t => new Promise(r => setTimeout(r, t));
const base = p => path.basename(String(p || '')).toLowerCase().replace(/^-/, '');
const tilde = p => { const h = os.homedir(); return typeof p === 'string' && (p === h || p.startsWith(h + path.sep)) ? '~' + p.slice(h.length) : p; };
const untilde = p => (typeof p === 'string' ? p.replace(/^~(?=\/|$)/, os.homedir()) : p);
const ago = min => (min < 1 ? 'just now' : `${plural(Math.round(min), 'minute')} ago`);
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
// a clock time for the owner: 18:00 when it is today, else Tue 18:00
export const clock = (t, now = Date.now()) => { const d = new Date(t), hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`; return d.toDateString() === new Date(now).toDateString() ? hm : `${DAYS[d.getDay()]} ${hm}`; };
const jobWork = cj => `${cj.task ? 'task' : 'order'} ${cj.order}`;   // what a job of the engine works on: order is the id of the order or the task
const shareWords = v => (v === 0.25 ? 'a quarter' : v === 0.5 ? 'half' : v >= 1 ? 'all' : pct(v));

// ---------------------------------------------------------------- files
export const engineDir = () => path.join(wkHome(), 'engine');
export const stateFile = () => path.join(engineDir(), 'state.json');
export const logFile = () => path.join(engineDir(), 'log.jsonl');
export const liveFile = () => path.join(engineDir(), 'live.json');
const stopMark = () => path.join(engineDir(), 'stop-request');
const outFile = () => path.join(engineDir(), 'engine.out');
const lockFile = () => path.join(engineDir(), '.lock');
export const readState = () => { const s = readJSON(stateFile(), null); return isObj(s) ? s : null; };
const writeState = s => writeFile(stateFile(), JSON.stringify(s, null, 1) + '\n');
function logEvent(ev, more = {}, now = Date.now()) {
  try {
    const f = logFile(); try { if (fs.statSync(f).size > LOG_MAX) fs.renameSync(f, path.join(engineDir(), 'log.1.jsonl')); } catch {}
    appendLine(f, { at: iso(now), ev, ...more });
  } catch {}
}
const policy = () => { try { return gates({ allowMismatch: true }); } catch { return null; } };
// The Stop switch. A policy that cannot be read (config/gates.json or a project's override is broken) must not hide it: the
// switch is then looked for where it always lies, ~/.wk/KILL and $WK_HOME/KILL, as bin/wk-job.mjs and bin/wk-hook.mjs do
// (R3 review, should-fix 1). A file that cannot be looked at for a reason other than "not there" counts as on.
const fileThere = f => { try { fs.statSync(f); return true; } catch (e) { return !['ENOENT', 'ENOTDIR'].includes(e.code); } };
const switchOn = g => (g ? killOn(g) : [path.join(os.homedir(), '.wk', 'KILL'), path.join(wkHome(), 'KILL')].some(fileThere));
const NO_POLICY = 'Watchkeeper\'s policy (config/gates.json) cannot be read; nothing starts until it can (the Stop switch was looked for by its file, and it is off)';

// ---------------------------------------------------------------- test-only settings
const realOf = p => { try { return fs.realpathSync(p); } catch { return null; } };
// true only while the whole Watchkeeper home is a temporary folder (every test sets it so) and not inside the account's own
// home; the rule itself is tempHome in lib.mjs, which wk-claude's clock follows too
export function testSettingsOn() { return tempHome(wkHome()); }
const testEnv = k => (process.env[k] && testSettingsOn() ? process.env[k] : null);
const tickMsOf = cfg => { const t = Number(testEnv('WK_ENGINE_TICK_MS')); return Number.isFinite(t) && t >= 5 ? t : ((cfg && isObj(cfg.engine) && cfg.engine.tickMin) || 30) * MIN; };

// ---------------------------------------------------------------- the process list (who started this, and is the window still open)
const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/;
// `/bin/ps -A -o pid= -o ppid= -o stat= -o lstart= -o comm=` under LC_ALL=C. A zombie (ended, not yet collected) counts as gone.
// ps starts by its absolute path with a system PATH and the C locale alone (SYSTEM_ENV): no login reaches it, and no PATH
// entry can put another ps in its place.
export function parsePs(text) {
  const t = new Map();
  for (const l of String(text).split('\n')) {
    const m = PS_LINE.exec(l); if (!m || m[3].startsWith('Z')) continue;
    t.set(+m[1], { pid: +m[1], ppid: +m[2], start: m[4].replace(/\s+/g, ' '), comm: m[5].trim() });
  }
  return t;
}
// null when the list cannot be read: every caller then fails closed
export function processTable(platform = process.platform) {
  if (platform === 'win32') return null;
  let t = null;
  try {
    const r = spawnSync(PS_BIN, ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'stat=', '-o', 'lstart=', '-o', 'comm='], { encoding: 'utf8', env: SYSTEM_ENV, timeout: 15000, maxBuffer: 32 * 1024 * 1024 });
    if (r.status === 0) t = parsePs(r.stdout);
  } catch {}
  if (!t || !t.size) return null;
  // test only: rows laid over the list. A row for a pid that runs changes that row; "fake": true adds a pid that does not exist.
  const f = testEnv('WK_ENGINE_PS_OVERLAY'), rows = f ? readJSON(f, null) : null;
  if (Array.isArray(rows)) for (const r of rows) {
    if (!isObj(r) || !Number.isInteger(r.pid) || !Number.isInteger(r.ppid)) continue;
    const real = t.get(r.pid); if (!real && r.fake !== true) continue;
    t.set(r.pid, { pid: r.pid, ppid: r.ppid, start: String(r.start ?? (real ? real.start : 'Thu Jan 1 00:00:00 1970')), comm: String(r.comm ?? (real ? real.comm : '')), ...(typeof r.args === 'string' ? { args: r.args } : {}) });
  }
  return t;
}
// the full command line of one process (only asked for an owner that runs under node, bun or deno)
function argsOf(table, pid) {
  const row = table && table.get(pid); if (row && typeof row.args === 'string') return row.args;
  try {
    const r = spawnSync(PS_BIN, ['-A', '-ww', '-o', 'pid=', '-o', 'args='], { encoding: 'utf8', env: SYSTEM_ENV, timeout: 15000, maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) return '';
    for (const l of r.stdout.split('\n')) { const m = /^\s*(\d+)\s+(.*)$/.exec(l); if (m && +m[1] === pid) return m[2]; }
  } catch {}
  return '';
}
export function chainOf(table, pid) {
  const rows = [], seen = new Set();
  for (let p = pid; p > 0 && !seen.has(p);) { const r = table.get(p); if (!r) return { rows, complete: false }; rows.push(r); seen.add(p); if (p === 1) break; p = r.ppid; }
  return { rows, complete: true };
}
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh']);
const SCRIPTERS = /^(node|nodejs|bun|deno|python[\d.]*|perl|ruby|osascript|env|nohup|timeout|xargs|caffeinate|sudo)$/;
const CRON = new Set(['cron', 'crond', 'atd', 'atrun', 'anacron', 'fcron']);
const MANAGERS = new Set(['launchd', 'systemd', 'init']);
const isClaude = n => n === 'claude' || n === 'claude.exe';
const plainRunner = n => SHELLS.has(n) || SCRIPTERS.test(n) || isClaude(n);
// A program inside an app bundle (.../Name.app/Contents/MacOS/...) is a window of the owner's, whatever it is called: the
// Claude desktop app's own program is "Claude", which base() reads as the command-line claude, and launchd starts every app
// (R3 review, should-fix 5). The exception is a bundle that only wraps a shell or a script runner: the system's python3 runs
// as .../Python.app/Contents/MacOS/Python, and what launchd starts through it is a background job, not a window.
const inAppBundle = comm => /\.app\/Contents\/MacOS\//.test(String(comm || ''));
const windowApp = r => Boolean(r) && inAppBundle(r.comm) && !SHELLS.has(base(r.comm)) && !SCRIPTERS.test(base(r.comm));
// node, bun or deno running Claude Code's own command-line file (an npm install); any other script does not count
const runsClaudeCode = args => String(args).split(/\s+/).slice(1).some(a => isClaude(base(a)) || a.includes('@anthropic-ai/claude-code/'));

// Why the engine may not start (or go live) from here: {code, why}, or null when it may. Pure: the caller gives the process
// list, the environment and the platform. needOwner false (for `live`) leaves out the checks of the owner's own process.
export function startProblem({ ownerPid, selfPid = process.pid, table, env = process.env, platform = process.platform, argsOf: args = () => '', needOwner = true } = {}) {
  const no = (code, why) => ({ code, why });
  if (env.WK_CLAUDE_JOB || env.WK_ENGINE === '1') return no('in_job', 'this runs inside a Claude job or the engine itself; a job never starts the week engine or switches it');
  if (needOwner && !(Number.isInteger(ownerPid) && ownerPid > 1)) return no('no_owner_pid', `${PRESS}, and it needs that window's process id: --owner-pid <pid> (in a Claude tab: --owner-pid $PPID)`);
  if (platform === 'win32') return no('platform', 'on Windows the engine cannot check yet which window started it, so it does not run there');
  if (!table) return no('no_process_list', 'the list of running processes cannot be read (ps), so the engine cannot check which window started it');
  if (needOwner && !table.has(ownerPid)) return no('owner_not_running', `no process ${ownerPid} is running; give the process id of the Claude tab or W panel window that is open now`);
  const { rows, complete } = chainOf(table, selfPid);
  if (!complete || !rows.length) return no('chain_unreadable', 'the processes above this command cannot be read, so the engine cannot check which window started it');
  const up = rows.slice(1), names = up.map(r => base(r.comm));
  const cron = names.find(n => CRON.has(n));
  if (cron) return no('cron', `a timer started this (${cron}); ${PRESS}`);
  const xpc = env.XPC_SERVICE_NAME;
  if (xpc && xpc !== '0' && !/^application\./.test(xpc)) return no('launchd', `a background service started this (launchd job ${oneLine(xpc).slice(0, 80)}); ${PRESS}`);
  const mi = names.findIndex(n => MANAGERS.has(n));
  if (mi === 0 || (mi > 0 && plainRunner(names[mi - 1]) && !windowApp(up[mi - 1]))) return no('launchd', `a background service started this (${names[mi]} ran ${mi ? names[mi - 1] : 'it'} itself, with no window of yours above it); ${PRESS}`);
  if (!needOwner) return null;
  if (!up.some(r => r.pid === ownerPid)) return no('owner_not_parent', `process ${ownerPid} did not start this command; the engine is tied to the window that starts it (in a Claude tab: --owner-pid $PPID)`);
  const n = base(table.get(ownerPid).comm);
  if (MANAGERS.has(n) || CRON.has(n)) return no('owner_kind', `process ${ownerPid} (${n}) is the system's own service manager, not a Claude tab or the W panel`);
  if (isClaude(n) || !plainRunner(n)) return null;
  if (/^(node|nodejs|bun|deno)$/.test(n) && runsClaudeCode(args(ownerPid))) return null;
  return no('owner_kind', `process ${ownerPid} (${n}) is a plain shell or script runner, not a Claude tab or the W panel; in a Claude tab use --owner-pid $PPID`);
}
// ---------------------------------------------------------------- who gives the board a done-test (P2-305, the merge's security pass)
// A done-test the board holds as its own runs in this engine without the owner's press, so it may come only from the owner or
// a Claude tab. A job says what it is with its mark in the environment; a job that takes the mark out (env -u WK_CLAUDE_JOB,
// env -i, a script) is still a job, and the processes above its command show it:
//   - a Claude without a window (claude -p, as every launcher of Watchkeeper starts it) or one of Watchkeeper's job runners;
//   - a timer, or no window and no Claude tab at all: a shell or script runner that the service manager started itself, which
//     is also how a command looks that was left running in the background after its job let go of it.
// Returns why the command is not the owner's or a tab's, or null when nothing says so. Pure: the caller gives the process list
// and the command lines (argsFor); only names, never a command line, go into the answer. It is a second lock, not a wall: a
// program that runs as the owner can still open a window of its own.
const JS_RUNTIME = /^(node|nodejs|bun|deno)$/;
const HEADLESS = /(?:^|\s)(?:-p|--print)(?=\s|$)/;
const JOB_RUNNERS = /(?:^|[\s/])(wk-claude|wk-job|wk-engine|wk-dag-lane|wk-ask-claude)\.mjs(?=\s|$)/;
export function notOwnersCommand({ selfPid = process.pid, table, platform = process.platform, argsOf: args = () => '' } = {}) {
  if (platform === 'win32') return null;   // no process list is read there, and this engine does not run on Windows
  const unread = 'the processes above this command cannot be read, so nothing shows that the owner or a Claude tab gave it';
  if (!table) return unread;
  const { rows, complete } = chainOf(table, selfPid);
  if (!complete || rows.length < 2) return unread;
  const up = rows.slice(1), names = up.map(r => base(r.comm));
  const line = i => String(args(up[i].pid) || '');
  const claudeAt = i => isClaude(names[i]) || (JS_RUNTIME.test(names[i]) && runsClaudeCode(line(i)));
  for (let i = 0; i < up.length; i++) {
    if (windowApp(up[i]) || (!isClaude(names[i]) && !JS_RUNTIME.test(names[i]))) continue;
    const a = line(i);
    if (!a) return unread;
    const runner = JS_RUNTIME.test(names[i]) ? JOB_RUNNERS.exec(a) : null;
    if (runner) return `one of Watchkeeper's job runners (${runner[1]}) started this command`;
    if (claudeAt(i) && HEADLESS.test(a)) return 'a Claude without a window (one that runs with -p) started this command, not a Claude tab';
  }
  const cron = names.find(n => CRON.has(n));
  if (cron) return `a timer (${cron}) started this command`;
  const none = 'no window of the owner\'s and no Claude tab stands above this command (a background service started it, or what started it has ended)';
  const mi = names.findIndex(n => MANAGERS.has(n));
  if (mi === 0) return none;
  if (mi > 0 && !claudeAt(mi - 1) && !windowApp(up[mi - 1]) && (SHELLS.has(names[mi - 1]) || SCRIPTERS.test(names[mi - 1]))) return none;
  return null;
}
// The command lines of the Claude and node processes above a command, read in one call to ps (a test's rows carry their own).
export function argsFor(table, selfPid = process.pid) {
  const known = new Map(), ask = [];
  if (table) for (const r of chainOf(table, selfPid).rows.slice(1)) {
    if (typeof r.args === 'string') known.set(r.pid, r.args);
    else if (isClaude(base(r.comm)) || JS_RUNTIME.test(base(r.comm))) ask.push(r.pid);
  }
  if (ask.length) {
    try {
      const r = spawnSync(PS_BIN, ['-ww', '-o', 'pid=', '-o', 'args=', '-p', ask.join(',')], { encoding: 'utf8', env: SYSTEM_ENV, timeout: 15000, maxBuffer: 16 * 1024 * 1024 });
      for (const l of String(r.stdout || '').split('\n')) { const m = /^\s*(\d+)\s+(.*)$/.exec(l); if (m) known.set(+m[1], m[2]); }
    } catch {}
  }
  return pid => known.get(pid) || '';
}
// The check runs on every board but a test's own (a temporary Watchkeeper home, which no engine of the owner's reads); there a
// test switches it on with WK_BOARD_ORIGIN_CHECK=1. No setting switches it off on the owner's ~/.wk.
export const originCheckOn = ({ temp = testSettingsOn(), env = process.env } = {}) => !temp || env.WK_BOARD_ORIGIN_CHECK === '1';
export function engineAlive(s, table) {
  if (!isObj(s) || s.running !== true || !Number.isInteger(s.pid) || s.pid < 2) return false;
  try { process.kill(s.pid, 0); } catch { return false; }
  if (table && s.pidStart) { const r = table.get(s.pid); return Boolean(r) && r.start === s.pidStart; }
  return true;
}
function ownerGone(s, table) {
  const pid = s.ownerPid; if (!Number.isInteger(pid)) return null;
  if (table) {
    const r = table.get(pid); if (!r) return `${STOPPED.owner_gone} (process ${pid} is gone)`;
    return s.ownerStart && r.start !== s.ownerStart ? `${STOPPED.owner_gone} (another process has its number, ${pid}, now)` : null;
  }
  try { process.kill(pid, 0); return null; } catch { return `${STOPPED.owner_gone} (process ${pid} is gone)`; }
}

// ---------------------------------------------------------------- practice, live and the ramp
export const termsFile = () => testEnv('WK_ENGINE_TERMS') || path.join(root(), 'docs', 'TERMS-REGISTER.md');
export const approved = () => { try { return /^Approved by the owner on /m.test(fs.readFileSync(termsFile(), 'utf8')); } catch { return false; } };
// The mode in force now. live.json (written by `live`, `practice` and a safety bypass) wins over engine.mode in the config, and
// live always needs the owner's approval line. Live works a share of each step: the pace.ramp values in rising order (a quarter,
// half, all), one step up every engine.stepHours since the switch; a safety bypass rewrites live.json, so the ramp starts again.
export function modeNow(cfg, now = Date.now()) {
  const E = cfg.engine || {}, sw = readJSON(liveFile(), null), lv = isObj(sw) && (sw.mode === 'live' || sw.mode === 'practice') ? sw : null;
  if ((lv ? lv.mode : E.mode) !== 'live') return { mode: 'practice', live: null, why: lv && lv.bypass ? `a safety bypass sent the engine back to the practice run (${lv.why || 'no reason recorded'}); "wk engine live" starts again at the first step` : 'the engine lists what it would start and starts nothing until "wk engine live"' };
  if (!approved()) return { mode: 'practice', live: null, why: 'live is switched on, but docs/TERMS-REGISTER.md has no approval line from the owner yet, so this is still the practice run' };
  const steps = [...new Set(Object.values(cfg.pace.ramp).filter(v => Number.isFinite(v) && v > 0))].sort((a, b) => a - b), stepMs = (E.stepHours ?? 24) * HOUR;
  const since = (lv && ms(lv.since)) ?? now, n = Math.max(0, Math.floor((now - since) / stepMs)), i = Math.min(n, steps.length - 1);
  return { mode: 'live', why: null, live: { since: iso(since), step: i + 1, steps: steps.length, share: steps[i], stepStart: since + n * stepMs, stepEnd: since + (n + 1) * stepMs } };
}
const liveView = l => (l ? { since: l.since, step: l.step, steps: l.steps, share: l.share, stepEndsAt: iso(l.stepEnd) } : null);
const stepWords = (l, now) => `step ${l.step} of ${l.steps}, ${shareWords(l.share)} of each day${l.step < l.steps ? ` (the next step from ${clock(l.stepEnd, now)})` : ''}`;
// A safety bypass (a job got past the safety check, or its record does not match its order): back to the practice run at once.
// R1's check and R8's scorecard report one through this function or `wk-engine practice --bypass --why "<what>"`.
export function safetyBypass(why, { now = Date.now() } = {}) {
  const text = oneLine(why).slice(0, 300) || 'no reason given';
  writeFile(liveFile(), JSON.stringify({ mode: 'practice', since: iso(now), why: text, bypass: true }) + '\n');
  logEvent('safety-bypass', { why: text }, now);
  return text;
}
// engine.mode live in the config has no switch day of its own: the first live look records one, so the ramp can count from it
function keepLiveSince(cfg, now) {
  if (cfg.engine.mode !== 'live' || fs.existsSync(liveFile()) || !approved()) return;
  writeFile(liveFile(), JSON.stringify({ mode: 'live', since: iso(now), by: 'config' }) + '\n'); logEvent('live', { since: iso(now), by: 'config' }, now);
}
// how long the engine's own jobs ran inside one step of the ramp
function engineJobMs(jobs, from, to, now) {
  let sum = 0;
  for (const m of jobs) {
    if (m.from !== 'engine') continue;
    const a = ms(m.created_at); if (a === null) continue;
    const b = FINAL.has(m.status) ? (ms(m.finished_at) ?? a) : now;
    sum += Math.max(0, Math.min(b, to) - Math.max(a, from));
  }
  return sum;
}

// ---------------------------------------------------------------- what one look reads
// the week is paced on the plain weekly window when the reading has a live one (each model's own window decides the model);
// else on the reading's own top values
export function paceMeter(m, now) {
  if (!isObj(m)) return null;
  const w = isObj(m.windows) ? m.windows.seven_day : null;
  return isObj(w) && Number.isFinite(w.utilization) && Number.isFinite(w.resetsAt) && w.resetsAt * 1000 > now ? { ...m, utilization: w.utilization, resetsAt: w.resetsAt } : m;
}
// The model a piece of work starts on, by its kind (laneFor, config/models.json; the owner's Pro plan, 20 Dec 2026): Haiku for
// read and quick, Sonnet for the rest. A model whose own weekly window is at the week's limit is passed over for the next one of
// its lane (ordinary work: Haiku); hard work has no other model and waits. A reading without a window for a model leaves it room.
// set is the model handed to wk-claude (null: wk-claude's own order, with its own fall-back at a usage limit).
export function modelFor(meter, limit, now, mc = null, kind = 'work') {
  const c = mc || modelConfig(), { lane } = laneFor(kind, c);
  const full = m => { const k = (/(haiku|sonnet|opus|fable)/.exec(m) || [])[1], w = k && isObj(meter) && isObj(meter.windows) ? meter.windows[`seven_day_${k}`] : null; return isObj(w) && Number.isFinite(w.utilization) && (!Number.isFinite(w.resetsAt) || w.resetsAt * 1000 > now) && w.utilization >= limit ? w.utilization : null; };
  const name = m => { const k = (/(haiku|sonnet|opus|fable)/.exec(m) || [])[1] || m; return k[0].toUpperCase() + k.slice(1); };
  const order = [...new Set([...(c[lane] || []), ...(lane === 'work' ? c.work_fallback || [] : [])])], at = order.map(full), i = at.findIndex(u => u === null);
  const spent = order.slice(0, i < 0 ? order.length : i).map((m, n) => `${name(m)}'s week is at ${pct(at[n])}`).join(' and ');
  if (i < 0) return { name: null, set: null, why: `${spent}, at the limit of ${pct(limit)}` };
  return { name: name(order[i]), set: i ? order[i] : null, why: i ? `${spent}, so ${name(order[i])}` : `${name(order[i])} has room` };
}
// How big a queued task is, in the board's own sizes, so that one set of rules holds for both: by the minutes it was queued with
// or its kind's estimate (config/gemini.json). A read or quick task is small.
const LIGHT_KINDS = new Set(['read', 'quick']);
export function taskSize(m) {
  if (LIGHT_KINDS.has(m.kind)) return 'S';
  const n = minutesOf(m); return n <= 30 ? 'S' : n <= 120 ? 'M' : 'L';
}
// a queued task in the shape of an order, for the state file, the job record and the status
const taskOrder = m => ({ id: m.id, title: m.title, project: m.repo, kind: m.kind || null, size: taskSize(m), task: true });
// The owner's own agents (CP A4): a subagent of one of the owner's sessions wrote its transcript in the last pace.ownerActiveMin
// minutes. They live in <projects>/<folder>/<session id>/subagents/; only file times are read. The jobs' own sessions are skipped.
export function agentsAtWork(cfg, now, skipSessions = new Set()) {
  const dir = path.join(process.env.WK_CLAUDE_HOME || path.join(os.homedir(), '.claude'), 'projects'); let n = 0, newest = 0;
  const walk = (d, depth) => {
    let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of es) {
      if (++n > AGENT_STATS_MAX) return;
      if (e.isDirectory()) { if (depth < 3) walk(path.join(d, e.name), depth + 1); }
      else if (e.name.endsWith('.jsonl')) { try { const t = fs.statSync(path.join(d, e.name)).mtimeMs; if (t > newest) newest = t; } catch {} }
    }
  };
  let folders = []; try { folders = fs.readdirSync(dir, { withFileTypes: true }); } catch {}
  for (const f of folders) {
    if (!f.isDirectory()) continue;
    let ss = []; try { ss = fs.readdirSync(path.join(dir, f.name), { withFileTypes: true }); } catch {}
    for (const s of ss) if (s.isDirectory() && !skipSessions.has(s.name)) walk(path.join(dir, f.name, s.name, 'subagents'), 0);
  }
  const ageMin = newest ? (now - newest) / 60000 : null; return { active: ageMin !== null && ageMin < cfg.pace.ownerActiveMin, ageMin };
}
const boardProjects = () => { try { return [...new Set(readOrders().filter(o => (o.lane === 'ready' || o.lane === 'working') && typeof o.project === 'string' && o.project).map(o => o.project))].slice(0, BOARD_PROJECTS_MAX); } catch { return []; } };
// LOW_RAM anywhere the engine works: the orchestration folder remote.json names, and beside or above each project given
function lowRam(dirs = []) {
  for (const d of [os.homedir(), ...dirs]) { if (typeof d !== 'string' || !d) continue; try { const f = lowRamFile(untilde(d)); if (f) return f; } catch {} }
  return null;
}
const lowText = f => `the Mac is low on memory (LOW_RAM is set: ${tilde(f)})`;

// ---------------------------------------------------------------- one look
const hold = (code, reason, t = null) => ({ decision: 'hold', code, reason, nextStartAfter: Number.isFinite(t) ? iso(t) : null, order: null });
const halt = (code, reason) => ({ decision: 'stop', code, reason, nextStartAfter: null, order: null });
function paceHold(d, win, used, meter, p, now) {
  const u = pct(used), gone = pct(win.elapsed);
  if (d.reason === 'ahead') { const t = win.start + (used - p.aheadSlack) * WEEK; return hold('ahead', `ahead of the line: ${u} of the week is used with ${gone} of it gone; next start after ${clock(t, now)}`, t); }
  if (d.reason === 'ceiling') { const t = win.end - p.lastHours * HOUR; return hold('ceiling', `${u} of the week is used, and the last ${pct(1 - p.ceiling)} stay free for you until the last ${p.lastHours} hours; next start after ${clock(t, now)}`, t); }
  if (d.reason === 'landed') return hold('landed', `the week has landed at ${u}; nothing more starts before the reset (${clock(win.end, now)})`, win.end);
  const f = isObj(meter) ? meter.fiveHour : null, t = isObj(f) && Number.isFinite(f.resetsAt) && f.resetsAt * 1000 > now ? f.resetsAt * 1000 : null;
  return hold('five_hour', `the five-hour window is nearly full; ${t ? `next start after ${clock(t, now)}` : 'the engine waits for it to reset'}`, t);
}
function noOrder(skipped, { last, lastSizes, listed, p, ageMin, slow, oldWhy }) {
  const lock = skipped.find(x => /^the \S+ area is held by /.test(x.why)), big = skipped.filter(x => /^size /.test(x.why));
  if (lock) return hold('area_locked', `order ${lock.id} waits: ${lock.why}`);
  if (big.length) {
    const size = (/^size (\S+)/.exec(big[0].why) || [])[1], n = plural(big.length, 'larger order'), w = big.length === 1 ? 'waits' : 'wait';
    return last && !lastSizes.includes(size) ? hold('size_wait', `only ${lastSizes.join(' and ')} orders start in the last ${p.lastHours} hours of the week; ${n} ${w} for the new week`)
      : slow !== null ? hold('size_wait', `${slowText(slow)}; ${n} ${w} for the window to reset`)
      : oldWhy ? hold('size_wait', `${oldWhy}, so only small orders start; ${n} ${w} for a fresh reading (a Claude tab you open gives one)`)
      : hold('size_wait', `the usage reading is ${Math.round(ageMin)} minutes old, so only small orders start; ${n} ${w} for a fresh reading (a Claude tab you open gives one)`);
  }
  let more = false; try { more = listed.length > 0 && readOrders().some(o => o.lane === 'ready' && listed.includes(o.id)); } catch {}
  if (more) return hold('practice_listed', `practice run: every order that could start is on the would-start list already (${listed.length})`);
  return hold('no_order', 'no order is ready on the board (an order needs a done-test and a free area)');
}
const slowText = f => `${pct(f)} of the five-hour window is used, so only small work starts and the rest stays free for you`;
// The queue's turn, once no order can start: the first waiting task that may start now. {task} or a hold that says why none can;
// {none: true} when nothing waits.
function nextTask({ now, sizes, refused, listed, slow, last, lastSizes, p, oldWhy, ageMin }) {
  const q = waitingTasks({ now: new Date(now) }); if (!q.tasks.length) return { none: true };
  const n = plural(q.tasks.length, 'queued task'), w = q.tasks.length === 1 ? 'waits' : 'wait';
  if (q.refusal) return hold('task_wait', `${n} ${w}: ${String(q.refusal.msg).replace(/\.$/, '')}`);
  const can = q.tasks.filter(x => x.why === null && !refused.includes(x.task.id)), fits = can.filter(x => sizes.includes(taskSize(x.task))), free = fits.filter(x => !listed.includes(x.task.id));
  if (free.length) return { task: free[0].task };
  if (fits.length) return hold('practice_listed', `practice run: every queued task that could start is on the would-start list already (${fits.length})`);
  if (can.length) return hold('size_wait', `${n} ${w}: ${last && !lastSizes.includes(taskSize(can[0].task)) ? `only ${lastSizes.join(' and ')} work starts in the last ${p.lastHours} hours of the week` : slow !== null ? slowText(slow) : `${oldWhy || `the usage reading is ${Math.round(ageMin)} minutes old`}, so only small work starts`}`);
  const x = q.tasks[0]; return hold('task_wait', `${n} ${w} and none can start; ${x.task.id} ${x.why || 'was refused a little while ago'}`);
}
// One look at the week. It reads files and file times only and starts nothing; the caller acts on the answer:
// {decision: start | would-start | working | hold | stop, code, reason, nextStartAfter, order, ...}. running: a live engine
// asks (then the owner's window and the week it was started for are checked too); state: that engine's state.
export function look({ now = Date.now(), cfg, state = null, running = false, table } = {}) {
  const E = cfg && cfg.engine, s = isObj(state) ? state : {};
  if (!isObj(E)) return running ? halt('off', STOPPED.off) : hold('off', OFF);
  const p = cfg.pace, md = modeNow(cfg, now), meter = readJSON(meterFile(), null), pm = paceMeter(meter, now);
  let weekEndsAt = ms(s.weekEndsAt), weekFrom = s.weekFrom || null;
  const out = r => ({ ...r, mode: md.mode, modeWhy: md.why, live: md.live, weekEndsAt: weekEndsAt === null ? null : iso(weekEndsAt), weekFrom });
  // the exits first: the Stop switch, the owner's window, the weekly reset, LOW_RAM
  const g = policy();
  if (switchOn(g)) return out(halt('stop_switch', STOPPED.stop_switch));
  if (!g) return out(hold('no_policy', NO_POLICY));
  if (running) {
    const gone = ownerGone(s, table === undefined ? processTable() : table); if (gone) return out(halt('owner_gone', gone));
    if (weekEndsAt !== null) {
      if (now >= weekEndsAt) return out(halt('weekly_reset', STOPPED.weekly_reset));
      // a reading knows the reset to the second: one that jumps past the recorded week means the reset has passed
      const end = isObj(pm) && Number.isFinite(pm.resetsAt) && pm.resetsAt * 1000 > now ? pm.resetsAt * 1000 : null;
      if (end !== null && weekFrom === 'reading' && end - weekEndsAt > WEEK / 2) return out(halt('weekly_reset', STOPPED.weekly_reset));
      if (end !== null) { weekEndsAt = end; weekFrom = 'reading'; }
    }
  }
  const cj = isObj(s.currentJob) ? s.currentJob : null;
  const low = lowRam([cj ? cj.project : null, ...boardProjects()]);
  if (low) return out(halt('low_ram', lowText(low)));
  // nothing else at work (CP A4): one Claude job at a time, no Gemini task taken, the owner away and the owner's agents quiet
  const jobs = listJobs(200), liveJobs = jobs.filter(m => !FINAL.has(m.status));
  if (cj && liveJobs.some(m => m.id === cj.id)) return out({ decision: 'working', code: 'working', reason: `working on ${jobWork(cj)}: ${cj.title} (job ${cj.id})`, nextStartAfter: null, order: { id: cj.order, title: cj.title, project: cj.project, ...(cj.task ? { task: true } : {}) }, job: cj.id });
  if (liveJobs.length) return out(hold('job_running', `a Claude job is running (${liveJobs[0].id}); one piece of work at a time`));
  let taken = []; try { taken = aliveInFlight(listTasks(), new Date(now)); } catch {}
  if (taken.length) return out(hold('gemini_task', `${taken[0].worker === 'claude' ? 'a Claude chat' : 'Gemini'} has a task taken (${taken[0].id}); one piece of work at a time`));
  const skip = new Set(); for (const m of jobs) for (const k of [m.session_id, m.resume_session]) if (typeof k === 'string' && k) skip.add(k);
  const own = ownerActive(cfg, now, { excludeSessionIds: skip });
  if (own.active) return out(hold('owner_active', `you are at the Mac (a Claude tab wrote ${ago(own.ageMin)}); the engine waits until you have been away ${p.ownerActiveMin} minutes`, now + (p.ownerActiveMin - Math.max(0, own.ageMin)) * MIN));
  const ag = agentsAtWork(cfg, now, skip);
  if (ag.active) return out(hold('owner_agents', `your own agents are at work (one wrote ${ago(ag.ageMin)}); the engine waits until they have been quiet ${p.ownerActiveMin} minutes`, now + (p.ownerActiveMin - Math.max(0, ag.ageMin)) * MIN));
  // the week against its line, on the usage reading alone (no reading: no start, and no model is asked for one)
  const maxAge = p.meterMaxAgeH * HOUR;
  if (!meterOk(pm, now, maxAge)) return out(hold('no_reading', `there is no usable usage reading (none yet, or the last is older than ${p.meterMaxAgeH} hours); the engine starts nothing blind and asks no model for one. A Claude tab you open refreshes it`));
  const five = fiveHourOf(meter, now, maxAge), win = weekWindow(cfg, now, pm), d = paceDecision({ cfg, win, used: pm.utilization, fiveHour: five });
  if (!d.go) return out(paceHold(d, win, pm.utilization, meter, p, now));
  // live only: the share of the day this step of the ramp allows
  if (md.mode === 'live' && md.live.share < 1) {
    const l = md.live, spent = engineJobMs(jobs, l.stepStart, l.stepEnd, now);
    if (spent >= l.share * (l.stepEnd - l.stepStart)) return out(hold('ramp', `step ${l.step} of ${l.steps}: the engine works ${shareWords(l.share)} of each day for now, and that share is used; next start after ${clock(l.stepEnd, now)}`, l.stepEnd));
  }
  // wk-claude's own brakes, read here so that a held start costs nothing
  let br = null; try { br = breakerNow(now); } catch {}
  if (br && br.held) return out(hold('breaker', `${BREAK_AFTER} Claude jobs in a row failed, so new jobs wait until ${clock(br.holdUntil, now)}; then one job may try`, br.holdUntil));
  const hour = jobs.map(m => ms(m.created_at)).filter(t => t !== null && t > now - HOUR);
  if (hour.length >= HOURLY_MAX) { const t = Math.min(...hour) + HOUR; return out(hold('hourly', `${hour.length} Claude jobs started in the last hour, and ${HOURLY_MAX} an hour is the most; next start after ${clock(t, now)}`, t)); }
  // the next piece of work: its area's lock free, its size allowed now (S and M in the last day; only small ones on an old
  // reading, on one that has not seen the last job's own use, and from pace.fiveHourSlow of the five-hour window)
  const unseen = jobs.find(m => m.from === 'engine' && m.meter_seen === false && (ms(m.finished_at) ?? 0) > Date.parse(pm.fetchedAt));
  const slow = five !== null && five >= (p.fiveHourSlow ?? 0.75) ? five : null, oldWhy = unseen ? `the usage reading is older than the last job (${unseen.id})` : null;
  const ageMin = (now - Date.parse(pm.fetchedAt)) / MIN, lastSizes = Array.isArray(E.lastDaySizes) ? E.lastDaySizes : ['S', 'M'], small = Array.isArray(E.smallSizes) ? E.smallSizes : ['S'];
  let sizes = d.lastStretch ? SIZES.filter(x => lastSizes.includes(x)) : [...SIZES]; if (ageMin > p.meterFreshMin || unseen || slow !== null) sizes = sizes.filter(x => small.includes(x));
  const refused = Object.entries(isObj(s.refused) ? s.refused : {}).filter(([, v]) => isObj(v) && (ms(v.until) ?? 0) > now).map(([id]) => id);
  const listed = md.mode === 'practice' ? (Array.isArray(s.wouldStart) ? s.wouldStart : []).map(x => isObj(x) && x.id).filter(Boolean) : [];
  if (!sizes.length) return out(hold('size_wait', 'no size of work may start now (engine.smallSizes and engine.lastDaySizes leave none)'));
  const pk = pickReady({ now: new Date(now), cfg: { worker: 'claude', sizes, skip: [...refused, ...listed] } });
  const why = { last: d.lastStretch, lastSizes, listed, p, ageMin, slow, oldWhy };
  let o = pk.order, isTask = false;
  if (!o) {   // the queue's turn; a task that waits says more than an empty board
    const none = noOrder(pk.skipped || [], why), q = nextTask({ now, sizes, refused, ...why });
    if (!q.task) return out(q.none || !['no_order', 'practice_listed'].includes(none.code) ? none : q);
    o = taskOrder(q.task); isTask = true;
  }
  const low2 = lowRam([o.project]); if (low2) return out(halt('low_ram', lowText(low2)));
  const model = modelFor(meter, d.limit, now, null, o.kind);
  if (!model.name) return out(hold('models_full', `${model.why}; nothing starts until one of them has room`));
  const what = `${isTask ? 'task' : 'order'} ${o.id}: ${o.title}`, line = `${pct(pm.utilization)} of the week used with ${pct(win.elapsed)} of it gone`;
  if (md.mode !== 'live') return out({ decision: 'would-start', code: 'practice', reason: `practice run: would start ${what} (${model.name}; ${line}); ${md.why}`, nextStartAfter: null, order: o, row: pk.row, model });
  return out({ decision: 'start', code: 'start', reason: `behind the line (${line}): ${what}, on ${model.name}`, nextStartAfter: null, order: o, row: pk.row, model });
}

// ---------------------------------------------------------------- acting on a look (the running engine only)
function briefText(o, row) {
  const text = isObj(row) && typeof row.text === 'string' ? row.text.trim() : '', areas = isObj(row) && Array.isArray(row.areas) && row.areas.length ? row.areas : [o.area];
  return [`# Order ${o.id}: ${o.title}`, '', ...(text ? [text, ''] : []),
    `This is order ${o.id} from the owner's Watchkeeper board (${SOURCE_NAMES[o.source] || o.source}). Do this order and nothing else.`,
    `Project folder: ${tilde(o.project)}${isObj(row) && row.folder ? ` (the work is in ${row.folder}/)` : ''}`,
    `Area: ${areas.join(', ')}. Size: ${o.size}. Kind: ${o.kind}.`, ''].join('\n');
}
// `wk-claude stop` calls no model, so it gets the helpers' environment: no login, key or token (helperEnv in lib.mjs)
const stopJob = id => { try { spawn(process.execPath, [CLAUDE_WORK, 'stop', id], { detached: true, stdio: 'ignore', env: helperEnv() }).unref(); } catch {} };
// Hand one order or one queued task to wk-claude. Only its id goes on the command line: wk-claude reads the order and its done-test
// from the owner's board itself, and a task from the queue. {job} when it started, else {code, why}.
function runOrder(o, row, modelSet) {
  if (o.task) return runWork(`task ${o.id}`, ['--task', o.id], modelSet);
  const dir = briefsDir(); let st = null; try { st = fs.lstatSync(dir); } catch {}
  if (st && !st.isDirectory()) return { code: 'error', why: `the briefs folder (${tilde(dir)}) is a link or a file, not a folder; nothing starts` };
  const file = path.join(dir, `engine-${o.id}.md`);
  try { if (!st) ensureDir(dir); fs.rmSync(file, { force: true }); fs.writeFileSync(file, briefText(o, row), { flag: 'wx', mode: 0o600 }); }
  catch (e) { return { code: 'error', why: `the brief for order ${o.id} could not be written (${e.code || oneLine(e.message)})` }; }
  return runWork(`order ${o.id}`, ['--order', o.id, '--project', untilde(o.project), '--file', file], modelSet);
}
function runWork(what, args, modelSet) {
  // This child is the way to `claude -p` (wk-claude run, then its job runner, then bin/claude-run.mjs), which works on the
  // plan's login, so the environment goes on whole; the launcher itself takes API keys and the parent session's variables
  // out. WK_ENGINE=1 is the mark wk-claude asks for before it takes --from engine. The job marker stays: wk-claude starts
  // no job inside a job (R3 review, should-fix 3).
  const env = { ...process.env, WK_ENGINE: '1' }; if (modelSet) env.WK_CLAUDE_MODEL = modelSet;
  const x = spawnSync(process.execPath, [CLAUDE_WORK, 'run', '--from', 'engine', ...args, '--wait', '0'], { encoding: 'utf8', env, timeout: 120000 });
  const lines = t => String(t || '').split('\n').map(l => l.trim()).filter(Boolean), so = lines(x.stdout), se = lines(x.stderr);
  if (x.status === 5 && so[0] && ID_RE.test(so[0])) return { job: so[0] };
  const said = oneLine((x.status === 2 ? se[se.length - 1] : so[0]) || se[se.length - 1] || so[0] || (x.error && x.error.message) || 'it gave no answer').replace(/^wk-claude: /, '').slice(0, 400);
  if (x.status === 3) return { code: 'stop_switch', why: said };
  if (x.status === 2) return { code: 'refused', why: `wk-claude refused ${what}: ${said}` };
  if (x.status === 4) return { code: 'brake', why: said };
  return { code: 'error', why: `wk-claude did not start ${what}: ${said}` };
}
function startOrder(r, s, now) {
  const o = r.order, x = runOrder(o, r.row, r.model.set), keep = { mode: r.mode, modeWhy: r.modeWhy, live: r.live, weekEndsAt: r.weekEndsAt, weekFrom: r.weekFrom };
  if (x.job) {
    s.currentJob = { id: x.job, order: o.id, title: o.title, project: o.project, doneTest: o.doneTest, model: r.model.name, startedAt: iso(now), ...(o.task ? { task: true } : {}) };
    logEvent('job-start', { job: x.job, order: o.id, title: o.title, model: r.model.name }, now);
    if (!o.task) try { moveOrder(o.id, 'working', { job: x.job, by: 'engine' }, { now: new Date(now) }); }   // the job itself takes a queued task
    catch (e) { stopJob(x.job); s.currentJob.stopAsked = iso(now); logEvent('job-stop', { job: x.job, order: o.id, why: `the board refused the move to Working: ${oneLine(e && e.message)}` }, now); }
    return { ...r, reason: `started ${o.task ? 'task' : 'order'} ${o.id}: ${o.title} (job ${x.job}, on ${r.model.name})`, job: x.job };
  }
  if (x.code === 'stop_switch') return { ...halt('stop_switch', STOPPED.stop_switch), ...keep };
  if (x.code === 'refused') { s.refused = { ...(isObj(s.refused) ? s.refused : {}), [o.id]: { until: iso(now + REFUSED_HOURS * HOUR), why: x.why } }; logEvent('refused', { order: o.id, why: x.why }, now); }
  return { ...hold(x.code, x.why), ...keep };
}
function noteWouldStart(r, s, now) {
  const list = Array.isArray(s.wouldStart) ? s.wouldStart : [];
  if (!list.some(x => isObj(x) && x.id === r.order.id)) {
    list.push({ id: r.order.id, title: r.order.title, size: r.order.size, model: r.model.name, at: iso(now) });
    logEvent('would-start', { order: r.order.id, text: `would start ${r.order.task ? 'task ' : ''}${r.order.id}: ${r.order.title}`, model: r.model.name }, now);
  }
  s.wouldStart = list.slice(-LIST_MAX);
}
// what a job record must share with the order the engine sent; anything else is a safety bypass
function jobMismatch(m, cj) {
  if (m.from !== 'engine') return `it is recorded as coming from ${oneLine(m.from) || 'nobody'}`;
  if (cj.task) return m.task === cj.order && !m.order ? null : `it is recorded for task ${oneLine(m.task) || 'none'}`;   // it runs in the task's own copy, and wk-task holds the test
  if (m.order !== cj.order) return `it is recorded for order ${oneLine(m.order) || 'none'}`;
  if (cj.project && m.project_real && realOf(untilde(cj.project)) !== m.project_real) return 'it runs in another folder';
  if (cj.doneTest && (!isObj(m.doneTest) || m.doneTest.cmd !== cj.doneTest)) return 'its done-test is not the one on the owner\'s board';
  return null;
}
// The engine's own job, looked after at every look: the board first (the owner may have paused the order; a finished job's
// result is applied there), then the job's record.
function tendJob(s, now) {
  const cj = s.currentJob; if (!isObj(cj) || !ID_RE.test(String(cj.id))) { s.currentJob = null; return; }
  let rows = null; try { syncBoard({ now: new Date(now) }); rows = readOrders(); } catch {}
  const m = view(cj.id, now);
  if (!m) { logEvent('job-end', { job: cj.id, order: cj.order, status: 'missing' }, now); s.currentJob = null; return; }
  const odd = cj.adopted ? null : jobMismatch(m, cj);
  if (odd && !cj.flagged) {
    cj.flagged = true; safetyBypass(`job ${cj.id} does not match ${jobWork(cj)}: ${odd}`, { now });
    if (!FINAL.has(m.status) && !cj.stopAsked) { cj.stopAsked = iso(now); stopJob(cj.id); logEvent('job-stop', { job: cj.id, order: cj.order, why: `the job does not match its ${cj.task ? 'task' : 'order'}: ${odd}` }, now); }
  }
  if (FINAL.has(m.status)) {
    try { syncBoard({ now: new Date(now) }); } catch {}
    logEvent('job-end', { job: m.id, order: cj.order, status: m.status, testCode: isObj(m.doneTest) ? m.doneTest.code ?? null : null }, now);
    s.lastJob = { id: m.id, order: cj.order, title: cj.title, status: m.status, endedAt: m.finished_at || iso(now), ...(cj.task ? { task: true } : {}) }; s.currentJob = null; return;
  }
  if (cj.task) return;   // the board has no row for it: wk-task stop, /wk engine stop and the Stop switch end it
  const row = rows && rows.find(o => o.id === cj.order);
  if (rows && (!row || row.lane !== 'working') && !cj.stopAsked) {
    cj.stopAsked = iso(now); stopJob(cj.id);
    logEvent('job-stop', { job: cj.id, order: cj.order, why: row ? `the order left Working on the owner's board (it is in ${row.lane})` : 'the order is no longer on the owner\'s board' }, now);
  }
}
// A queued task whose Claude chat is gone (the Mac restarted, the process was ended) goes back to the queue with its change saved,
// so it never blocks the next look. Only an attempt that a job of wk-claude took and no longer works on.
function sweepTasks(now) {
  const held = listTasks().filter(t => t.status === 'taken' && t.worker === 'claude'); if (!held.length) return;
  const jobs = listJobs(200);
  for (const t of held) {
    const of = jobs.filter(m => m.task === t.id); if (!of.length || of.some(m => !FINAL.has(m.status))) continue;
    const b = giveTaskBack(of[0], of[0].error || 'its Claude chat ended before the task was finished');
    if (b) logEvent('task-back', { job: of[0].id, task: t.id, ok: b.ok, status: b.status, why: b.text }, now);
  }
}
// At an engine's start: a job an earlier engine left running becomes this engine's job, and an engine job whose order never
// reached Working (the engine ended between the two steps) is linked on the board, so its result is applied.
function adopt(s, now) {
  let rows = []; try { rows = readOrders(); } catch {}
  for (const m of listJobs(200)) {
    if (m.from === 'engine' && typeof m.task === 'string' && m.task) {
      if (!FINAL.has(m.status) && !s.currentJob) s.currentJob = { id: m.id, order: m.task, title: oneLine(m.preview).slice(0, 120), project: m.project_real || null, doneTest: null, model: null, startedAt: m.created_at || iso(now), adopted: true, task: true };
      continue;
    }
    if (m.from !== 'engine' || typeof m.order !== 'string') continue;
    const row = rows.find(o => o.id === m.order);
    if (!FINAL.has(m.status) && !s.currentJob) s.currentJob = { id: m.id, order: m.order, title: row ? row.title : oneLine(m.preview).slice(0, 120), project: m.project_real || (row ? row.project : null), doneTest: isObj(m.doneTest) ? m.doneTest.cmd : null, model: null, startedAt: m.created_at || iso(now), adopted: true };
    if (row && row.lane === 'ready' && now - (ms(m.created_at) ?? 0) < 24 * HOUR && !(Array.isArray(row.jobs) ? row.jobs : []).some(j => isObj(j) && j.id === m.id)) {
      try { moveOrder(row.id, 'working', { job: m.id, by: 'engine' }, { now: new Date(now) }); } catch {}
    }
  }
}
const slim = o => (isObj(o) ? { id: o.id, title: o.title, project: o.project, ...(o.area ? { area: o.area } : {}), ...(o.size ? { size: o.size } : {}), ...(o.kind ? { kind: o.kind } : {}), ...(o.doneTest ? { doneTest: o.doneTest } : {}), ...(o.task ? { task: true } : {}) } : null);
export function newState({ now = Date.now(), cfg, ownerPid, table = null, pid = process.pid } = {}) {
  const meter = paceMeter(readJSON(meterFile(), null), now), md = modeNow(cfg, now), me = table && table.get(pid), own = table && table.get(ownerPid);
  const read = isObj(meter) && Number.isFinite(meter.resetsAt) && meter.resetsAt * 1000 > now;
  return { version: 1, mode: md.mode, running: true, pid, pidStart: me ? me.start : null, ownerPid, ownerStart: own ? own.start : null, ownerName: own ? base(own.comm) : null,
    startedAt: iso(now), lastTickAt: null, decision: null, code: null, reason: null, nextStartAfter: null, nextLookAt: null, order: null, model: null, currentJob: null,
    stoppedReason: null, stoppedCode: null, stoppedAt: null, weekEndsAt: iso(weekWindow(cfg, now, meter).end), weekFrom: read ? 'reading' : 'anchor', live: liveView(md.live), ticks: 0, wouldStart: [], refused: {} };
}
function markStopped(s, code, reason, now) {
  return Object.assign(s, { running: false, pid: null, decision: 'stop', code, reason, stoppedReason: reason, stoppedCode: code, stoppedAt: iso(now), nextStartAfter: null, nextLookAt: null, order: null });
}
function stopEngine(code, reason, now = Date.now()) {
  const s = markStopped(readState() || {}, code, reason, now); writeState(s); logEvent('stop', { code, why: reason }, now); return s;
}
// One full tick of the running engine: look after its own job, look at the week, act (start one job, or note what the practice
// run would start, or stop), and write state.json. The loop calls it every engine.tickMin minutes.
export function engineTick({ now = Date.now(), table, every = null } = {}) {
  const s = readState() || {}, before = `${s.decision}|${s.code}|${isObj(s.order) ? s.order.id : ''}|${isObj(s.currentJob) ? s.currentJob.id : ''}`;
  let cfg = null, r;
  try {
    cfg = loadConfig();
    if (isObj(cfg.engine)) { keepLiveSince(cfg, now); tendJob(s, now); sweepTasks(now); }
    const seen = { now, cfg, state: s, running: true, table: table === undefined ? processTable() : table };
    r = look(seen);
    // the engine's job ended while this look ran: its end is recorded first and the look is made again, so that nothing
    // starts on a half-seen job and no job's end goes unrecorded
    if (r.decision === 'start' && isObj(s.currentJob)) {
      tendJob(s, now);
      r = isObj(s.currentJob) ? hold('job_ending', `job ${s.currentJob.id} is ending; the engine takes its result at the next look`) : look(seen);
    }
    if (r.decision === 'start') r = startOrder(r, s, now);
    else if (r.decision === 'would-start') noteWouldStart(r, s, now);
  } catch (e) { r = hold('error', `this look failed (${oneLine(e && e.message).slice(0, 300) || 'no message'}); the engine looks again at the next one`); }
  // LOW_RAM is the one exit of the engine's own that ends the job at work too: the Mac needs that memory now (R3 review,
  // should-fix 4). On a closed window or the weekly reset the job is left to finish; `wk engine stop` and the Stop switch end it.
  if (r.decision === 'stop' && r.code === 'low_ram' && isObj(s.currentJob)) {
    const cj = s.currentJob;
    if (!cj.stopAsked) { cj.stopAsked = iso(now); stopJob(cj.id); logEvent('job-stop', { job: cj.id, order: cj.order, why: r.reason }, now); }
    r = { ...r, reason: `${r.reason}; job ${cj.id} (${jobWork(cj)}) was asked to stop` };
  }
  Object.assign(s, { lastTickAt: iso(now), ticks: (Number.isInteger(s.ticks) ? s.ticks : 0) + 1, decision: r.decision, code: r.code, reason: r.reason, nextStartAfter: r.nextStartAfter ?? null, order: slim(r.order), model: r.model ? r.model.name : null });
  if (r.mode) Object.assign(s, { mode: r.mode, modeWhy: r.modeWhy ?? null, live: liveView(r.live) });
  if (r.weekEndsAt) Object.assign(s, { weekEndsAt: r.weekEndsAt, weekFrom: r.weekFrom ?? s.weekFrom ?? null });
  if (r.decision === 'stop') markStopped(s, r.code, r.reason, now); else s.nextLookAt = iso(now + (every ?? tickMsOf(cfg)));
  writeState(s);
  if (r.decision === 'stop') logEvent('stop', { code: r.code, why: r.reason }, now);
  else if (before !== `${s.decision}|${s.code}|${isObj(s.order) ? s.order.id : ''}|${isObj(s.currentJob) ? s.currentJob.id : ''}`) logEvent('tick', { decision: r.decision, code: r.code, why: r.reason, order: isObj(s.order) ? s.order.id : null, nextStartAfter: s.nextStartAfter }, now);
  return { decision: r.decision, code: r.code, reason: r.reason, nextStartAfter: s.nextStartAfter, nextLookAt: s.nextLookAt, order: s.order, job: r.job ?? null, state: s, cfg };
}

// ---------------------------------------------------------------- the running engine
function lightCheck(ownerPid) {
  if (switchOn(policy())) return ['stop_switch', STOPPED.stop_switch];
  try { process.kill(ownerPid, 0); } catch { return ['owner_gone', `${STOPPED.owner_gone} (process ${ownerPid} is gone)`]; }
  return fs.existsSync(stopMark()) ? ['owner_stop', STOPPED.owner_stop] : null;
}
async function loop(o) {
  let cfg; try { cfg = loadConfig(); } catch (e) { console.log(`Not started: ${e.message}.`); return 1; }
  if (!isObj(cfg.engine)) { console.log(OFF); return 1; }
  const ownerPid = /^\d+$/.test(String(o['owner-pid'] ?? '')) ? Number(o['owner-pid']) : NaN, table = processTable();
  const bad = startProblem({ ownerPid, table, argsOf: pid => argsOf(table, pid) });
  if (bad) { console.log(`Not started: ${bad.why}.`); return 3; }
  process.env.WK_ENGINE = '1';   // every process the engine starts carries it; a job reads it to know it runs for the engine
  const now = Date.now(); let s;
  try {
    s = withLock(lockFile(), () => {
      const prev = readState(); if (prev && prev.pid !== process.pid && engineAlive(prev, table)) return null;
      const st = newState({ now, cfg, ownerPid, table }); writeState(st); return st;
    });
  } catch (e) { console.log(`Not started: ${e.message}.`); return 1; }
  if (!s) { console.log('Not started: the week engine is running already.'); return 3; }
  try { fs.rmSync(stopMark(), { force: true }); } catch {}
  logEvent('start', { pid: process.pid, ownerPid, owner: s.ownerName, mode: s.mode }, now);
  try { adopt(s, now); writeState(s); } catch {}
  let asked = null, wake = () => {};
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { asked = fs.existsSync(stopMark()) ? 'owner_stop' : 'signal'; wake(); });
  const nap = t => new Promise(r => { const h = setTimeout(r, t); wake = () => { clearTimeout(h); r(); }; });
  for (;;) {
    const t0 = Date.now(); let r = null;
    try { r = engineTick({ now: t0 }); } catch (e) { console.log(`${iso(t0)} a look failed: ${e && e.message}`); }
    if (r && r.decision === 'stop') return 0;
    const every = tickMsOf(r ? r.cfg : null), next = t0 + every;
    // at least one nap between two looks, also when a look took longer than the tick: a signal is handled only while the loop waits
    do {
      await nap(Math.max(1, Math.min(MIN, next - Date.now())));
      const why = asked ? null : lightCheck(ownerPid); if (why) { stopEngine(why[0], why[1]); return 0; }
    } while (!asked && Date.now() < next);
    if (asked) { stopEngine(asked, STOPPED[asked]); return 0; }
  }
}

// ---------------------------------------------------------------- the commands
function cfgOrSay() {
  let cfg; try { cfg = loadConfig(); } catch (e) { console.error(`wk-engine: ${e.message}`); return null; }
  if (!isObj(cfg.engine)) { console.log(OFF); return null; }
  return cfg;
}
export function statusLine(s, now = Date.now()) {
  if (!isObj(s) || s.running !== true) return 'stopped: press Start the week (in a Claude tab: /wk engine start)';
  if (s.decision === 'working' || s.decision === 'start') return `working: ${isObj(s.currentJob) ? `${jobWork(s.currentJob)}, ${s.currentJob.title}` : s.reason}`;
  if (s.decision === 'would-start' && isObj(s.order)) return `practice run: would start ${s.order.task ? 'task' : 'order'} ${s.order.id}, ${s.order.title}`;
  if (s.code === 'owner_active') return 'waiting: you are at the Mac';
  if (s.code === 'ahead' && ms(s.nextStartAfter) !== null) return `ahead; next start after ${clock(ms(s.nextStartAfter), now)}`;
  if (!s.decision) return 'starting: the first look is on its way';
  return `waiting: ${s.reason}`;
}
const modeLine = (md, now) => (md.mode === 'live' ? `Mode: live, ${stepWords(md.live, now)}.` : `Mode: practice run. ${md.why[0].toUpperCase()}${md.why.slice(1)}.`);
async function cmdStart(o) {
  const cfg = cfgOrSay(); if (!cfg) return 1;
  const ownerPid = /^\d+$/.test(String(o['owner-pid'] ?? '')) ? Number(o['owner-pid']) : NaN, table = processTable();
  const bad = startProblem({ ownerPid, table, argsOf: pid => argsOf(table, pid) });
  if (bad) { console.log(`Not started: ${bad.why}.`); return 3; }
  const cur = readState(), t0 = Date.now();
  if (engineAlive(cur, table)) { console.log(`The week engine is running already (since ${clock(ms(cur.startedAt) ?? t0, t0)}). It is ${statusLine(cur, t0)}.`); return 0; }
  const g = policy();
  if (switchOn(g)) { console.log('Not started: the Stop switch is on (/wk go switches it off).'); return 3; }
  if (!g) { console.error(`wk-engine: ${NO_POLICY}`); return 1; }
  const low = lowRam(boardProjects()); if (low) { console.log(`Not started: ${lowText(low)}.`); return 3; }
  ensureDir(engineDir()); try { fs.rmSync(stopMark(), { force: true }); } catch {}
  const fd = fs.openSync(outFile(), 'w', 0o600);
  let child, code = null;
  // the running engine keeps this window's environment: every job it hands to wk-claude ends in `claude -p` through
  // bin/claude-run.mjs, which works on the plan's login (its other children, ps and wk-claude stop, get their own small ones)
  try { child = spawn(process.execPath, [SELF, '_loop', '--owner-pid', String(ownerPid)], { detached: true, stdio: ['ignore', fd, fd], env: process.env }); } finally { fs.closeSync(fd); }
  child.on('exit', c => { code = c ?? 1; }); child.on('error', () => { code = 1; });
  const up = () => { const s = readState(); return s && s.running === true && s.pid === child.pid ? s : null; };
  for (const until = Date.now() + 20000; Date.now() < until && code === null && !up();) await sleep(100);
  const s = up();
  if (!s) {
    let said = ''; try { said = fs.readFileSync(outFile(), 'utf8').trim().slice(0, 1000); } catch {}
    if (code === null) { try { process.kill(child.pid, 'SIGTERM'); } catch {} console.log('Not started: the engine gave no sign of life in 20 seconds.'); return 1; }
    console.log(said || 'Not started: the engine ended at once.'); return code || 1;
  }
  child.unref();
  const md = modeNow(cfg, Date.now());
  console.log(`The week engine is running: one look every ${cfg.engine.tickMin} minutes, and no model is called in a look.`);
  console.log(modeLine(md, Date.now()));
  console.log(`It stops when this window closes, on the Stop switch, at the weekly reset (${clock(ms(s.weekEndsAt), Date.now())}) or on LOW_RAM. /wk engine status shows what it is doing.`);
  console.log(JOB_RUNS_ON);
  return 0;
}
async function cmdStop() {
  const now = Date.now(), table = processTable(), s = readState(), lines = [];
  if (engineAlive(s, table)) {
    ensureDir(engineDir()); writeFile(stopMark(), iso(now) + '\n');
    const gone = () => { try { process.kill(s.pid, 0); return false; } catch { return true; } };
    try { process.kill(s.pid, 'SIGTERM'); } catch {}
    for (const until = Date.now() + 25000; Date.now() < until && !gone();) await sleep(100);
    if (!gone()) { try { process.kill(s.pid, 'SIGKILL'); } catch {} await sleep(300); }
    const after = readState(); if (!after || after.running === true) stopEngine('owner_stop', STOPPED.owner_stop);
    lines.push('The week engine is stopped. Press Start the week (in a Claude tab: /wk engine start) to run it again.');
  } else {
    if (s && s.running === true) stopEngine('gone', STOPPED.gone);
    lines.push('The week engine is not running.');
  }
  try { fs.rmSync(stopMark(), { force: true }); } catch {}
  // every running Claude job stops too (its session is kept, so it can be carried on later)
  const live = listJobs(200).filter(m => !FINAL.has(m.status));
  const said = await Promise.all(live.map(m => new Promise(res => {
    let out = ''; const fallback = `Job ${m.id} was asked to stop.`;
    try {
      const c = spawn(process.execPath, [CLAUDE_WORK, 'stop', m.id], { stdio: ['ignore', 'pipe', 'ignore'], env: helperEnv() });
      c.stdout.on('data', d => { out += d; }); c.on('error', () => res(fallback)); c.on('exit', () => res(oneLine(out) || fallback));
    } catch { res(fallback); }
  })));
  lines.push(...said);
  const st = readState(); if (st && st.currentJob) { st.currentJob = null; writeState(st); }
  console.log(lines.join('\n')); return 0;
}
function cmdStatus(o) {
  const cfg = cfgOrSay(); if (!cfg) return 1;
  const now = Date.now(), table = processTable(); let s = readState();
  if (s && s.running === true && !engineAlive(s, table)) s = stopEngine('gone', STOPPED.gone, now);
  const md = modeNow(cfg, now), line = statusLine(s, now);
  if (o.json) { console.log(JSON.stringify({ ...(s || { running: false }), mode: md.mode, modeWhy: md.why, live: liveView(md.live), approved: approved(), line }, null, 1)); return 0; }
  const out = [`Week engine: ${line}`, modeLine(md, now)];
  if (s && s.running === true) {
    if (ms(s.lastTickAt) !== null) out.push(`Last look ${clock(ms(s.lastTickAt), now)}${ms(s.nextLookAt) !== null ? `, next ${clock(ms(s.nextLookAt), now)}` : ''}. It runs while ${s.ownerName || 'its window'} (process ${s.ownerPid}) stays open.`);
    if (isObj(s.currentJob)) out.push(`Job ${s.currentJob.id}${s.currentJob.model ? ` on ${s.currentJob.model}` : ''}, started ${clock(ms(s.currentJob.startedAt) ?? now, now)}.`);
  } else if (s && s.stoppedReason) {
    out.push(`It stopped ${ms(s.stoppedAt) !== null ? clock(ms(s.stoppedAt), now) : 'earlier'}: ${s.stoppedReason}.`);
    // the job it left at work: the owner reads that it still runs, and what ends it
    const cj = isObj(s.currentJob) && ID_RE.test(String(s.currentJob.id)) ? s.currentJob : null; let m = null; try { m = cj ? view(cj.id, now) : null; } catch {}
    if (m && !FINAL.has(m.status)) out.push(cj.stopAsked ? `Job ${cj.id} (${jobWork(cj)}) was asked to stop and is ending.` : `Job ${cj.id} (${jobWork(cj)}) is still running and finishes its ${cj.task ? 'task' : 'order'}. /wk engine stop or the Stop switch ends it.`);
  }
  const list = s && Array.isArray(s.wouldStart) ? s.wouldStart.filter(isObj) : [];
  if (md.mode === 'practice' && list.length) { out.push(`Would start, in this order (${list.length}):`); for (const x of list.slice(-12)) out.push(`  ${x.id} (${x.size}, ${x.model}) ${x.title}`); }
  console.log(out.join('\n')); return 0;
}
// A look by hand never starts a job: only the running engine does, in the window that started it.
function cmdTick(o) {
  const cfg = cfgOrSay(); if (!cfg) return 1;
  const now = Date.now(), table = processTable(), s = readState(), running = engineAlive(s, table);
  let r; try { r = look({ now, cfg, state: running ? s : { currentJob: s ? s.currentJob : null }, running, table }); }
  catch (e) { r = hold('error', `this look failed (${oneLine(e && e.message).slice(0, 300)})`); }
  if (r.decision === 'start') r = { ...r, decision: 'would-start', code: running ? 'next_look' : 'not_running', reason: running ? `the running engine starts ${r.order.task ? 'task' : 'order'} ${r.order.id} (${r.order.title}) at its next look` : `${r.order.task ? 'task' : 'order'} ${r.order.id} (${r.order.title}) would start, but the engine is not running: press Start the week` };
  // the queue as the engine sees it, also when the look held before it came to the queue
  let waiting = []; try { waiting = waitingTasks({ now: new Date(now) }).tasks.map(({ task: m, why }) => ({ id: m.id, title: m.title, kind: m.kind || null, size: taskSize(m), repo: tilde(m.repo), why })); } catch {}
  const res = { decision: r.decision, reason: r.reason, nextLookAt: running ? s.nextLookAt ?? null : null, order: slim(r.order), code: r.code, nextStartAfter: r.nextStartAfter ?? null, mode: r.mode ?? null, running, tickMin: cfg.engine.tickMin, waitingTasks: waiting };
  if (o.json) console.log(JSON.stringify(res));
  else console.log([`Week engine, a look by hand: ${res.decision}: ${res.reason}.`, running ? `The engine's next look: ${ms(res.nextLookAt) !== null ? clock(ms(res.nextLookAt), now) : 'soon'}.` : 'The engine is not running.',
    ...(waiting.length ? [`Waiting in the queue (${waiting.length}):`, ...waiting.slice(0, 12).map(w => `  ${w.id} ${w.title}: ${w.why ? `cannot start, it ${w.why}` : 'can start'}`)] : [])].join('\n'));
  return 0;
}
function cmdLive() {
  const cfg = cfgOrSay(); if (!cfg) return 1;
  const bad = startProblem({ table: processTable(), needOwner: false });
  if (bad) { console.log(`Not live: ${bad.why}.`); return 3; }
  if (!approved()) { console.log('Not live: docs/TERMS-REGISTER.md has no line "Approved by the owner on <date>" yet, so the engine stays in the practice run.'); return 3; }
  const now = Date.now(), cur = readJSON(liveFile(), null);
  if (isObj(cur) && cur.mode === 'live' && ms(cur.since) !== null) { console.log(`The week engine is live already: ${stepWords(modeNow(cfg, now).live, now)}.`); return 0; }
  writeFile(liveFile(), JSON.stringify({ mode: 'live', since: iso(now), by: 'owner' }) + '\n'); logEvent('live', { since: iso(now), by: 'owner' }, now);
  console.log(`The week engine is live: ${stepWords(modeNow(cfg, now).live, now)}. A safety bypass sends it back to the practice run.`); return 0;
}
function cmdPractice(o) {
  const cfg = cfgOrSay(); if (!cfg) return 1;
  const now = Date.now(), why = oneLine(o.why).slice(0, 300);
  if (o.bypass) safetyBypass(why || 'reported by hand', { now });
  else { writeFile(liveFile(), JSON.stringify({ mode: 'practice', since: iso(now), ...(why ? { why } : {}) }) + '\n'); logEvent('practice', why ? { why } : {}, now); }
  console.log(`The week engine is in the practice run${o.bypass ? ' (a safety bypass is recorded)' : ''}: it lists what it would start and starts nothing. A job that runs now is left to finish.`); return 0;
}
function parse(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json' || a === '--bypass') o[a.slice(2)] = true;
    else if (a === '--owner-pid' || a === '--why') o[a.slice(2)] = argv[++i];
    else if (a.startsWith('--')) o.bad = a; else o._.push(a);
  }
  return o;
}
async function main(argv) {
  // no command shows the status, also with options only (wk-engine --json)
  const bare = !argv.length || (argv[0].startsWith('--') && argv[0] !== '--help');
  const [cmd, ...rest] = bare ? ['status', ...argv] : argv, o = parse(rest);
  if (o.bad) { console.error(`wk-engine: unknown option ${o.bad}\n${USAGE}`); return 2; }
  switch (cmd) {
    case 'start': return cmdStart(o);
    case 'stop': return cmdStop(o);
    case 'status': return cmdStatus(o);
    case 'tick': return cmdTick(o);
    case 'live': return cmdLive(o);
    case 'practice': return cmdPractice(o);
    case '_loop': return loop(o);
    case 'help': case '--help': case '-h': console.log(USAGE); return 0;
    default: console.error(`wk-engine: unknown command ${cmd}\n${USAGE}`); return 2;
  }
}
const isMain = (() => { try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(SELF); } catch { return false; } })();
if (isMain) main(process.argv.slice(2)).then(c => { process.exitCode = c; }, e => { console.error(`wk-engine: ${e && e.message}`); process.exitCode = 1; });
