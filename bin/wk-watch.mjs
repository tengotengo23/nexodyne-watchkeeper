#!/usr/bin/env node
// wk-watch: the 30-second checker (P2-276). It reads the Watchkeeper home folder, never the network, and starts no agent.
//   check [--json]       one pass: count queued tasks for Gemini and unread handoffs, write watch.json, notify new items once,
//                        and about every 5 minutes run the watchdog's recover pass for tasks only (`recover --surface task`,
//                        at most 10 minutes, then SIGTERM): a task the checker itself saw quiet long enough is requeued.
//                        P2-295: then the merge pass (`wk-task automerge --all --json`, same limit), the stuck alert, the
//                        merge-wait cards (settings in config/gemini.json: stuck_after_min, stuck_repeat_h, quiet_hours,
//                        notify_new_tasks, merge_wait_alert_h; the cards it made are kept in bridge/watch-cards.json).
//   install | uninstall  the scheduler that runs `check` every 30 s: a LaunchAgent on macOS, a systemd user timer on Linux;
//                        on Windows a Task Scheduler task (WatchkeeperWatch) every 60 s, its shortest step. install --print
//                        shows the Windows command without running it.
//   status [--json]      what the last pass saw and whether the scheduler is set up.
// It never starts or drives agy, Antigravity, claude, gemini or any model: the owner (or an automation the owner set up in
// the agent itself) types /wk-take-task. With the Stop switch (KILL) on, `check` does nothing at all.
// Env (tests): WK_HOME, WK_LAUNCH_AGENTS, WK_LAUNCHCTL, WK_SYSTEMD_USER_DIR, WK_SYSTEMCTL, WK_SCHTASKS, WK_WATCH_PLATFORM (darwin|linux|win32),
//   WK_WATCH_RECOVER_S (300; 0 turns the recover and merge passes off), WK_WATCH_NOTIFY=0 (no notifications),
//   WK_WATCH_WATCHDOG_MODULE and WK_WATCH_TASK_SCRIPT (P2-295: a fake watchdog module and a fake wk-task for tests),
//   WK_WATCH_CONFIG (P2-295: a JSON file read instead of config/gemini.json, for tests).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { holdOf, heldTasks, pruneBridge, readCrossings, waitRoute, isOn, geminiChainOn, offered1h, gemConfig, turnErrors } from './wk-bridge.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, 'wk-watch.mjs');
export const LABEL = 'com.tengo.watchkeeper-watch';
export const UNIT = 'watchkeeper-watch';
export const EVERY_S = 30;
export const TASK_NAME = 'WatchkeeperWatch';
export const WIN_EVERY_S = 60;
const TASK_ID = /^\d{8}-\d{6}-[a-z0-9-]{1,40}$/;

const home = () => process.env.HOME || process.env.USERPROFILE || os.homedir();
export const wkHome = () => path.resolve(process.env.WK_HOME || path.join(home(), '.wk'));
export const watchFile = () => path.join(wkHome(), 'watch.json');
const platform = () => process.env.WK_WATCH_PLATFORM || process.platform;
const recoverEveryMs = () => { const v = Number(process.env.WK_WATCH_RECOVER_S ?? 300); return Number.isFinite(v) ? v * 1000 : 300000; };
const oneLine = s => String(s ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
const short = s => { const t = oneLine(s) || 'untitled'; return t.length > 120 ? t.slice(0, 119) + '…' : t; };
const stamp = d => d.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const backupPath = (name, now, ext = '') => { const b = path.join(wkHome(), 'backups', `${name}-${stamp(now)}`); let p = b + ext; for (let i = 2; fs.existsSync(p); i++) p = `${b}-${i}${ext}`; return p; };
const tilde = p => (p.startsWith(home() + path.sep) ? '~' + p.slice(home().length) : p);
function readJson(file, dflt) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return dflt; } }

// ---------------------------------------------------------------- reading
// Queued tasks wait for Gemini in Antigravity (the wk-task queue). Only real task folders with a readable meta count.
export function queuedTasks(dir = path.join(wkHome(), 'tasks')) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const id of names) {
    if (!TASK_ID.test(id)) continue;
    const m = readJson(path.join(dir, id, 'meta.json'), null);
    if (m && m.status === 'queued' && m.id === id) out.push({ id, title: short(m.title), ...(holdOf(id) ? { held: true } : {}) });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

// ---------------------------------------------------------------- Bridge (P2-277)
export const inboxDir = () => path.join(wkHome(), 'bridge', 'inbox');
// Writers touch a marker in the inbox (launchd QueueDirectories runs the check at once); the check empties it, also under the
// kill switch, so launchd never spins on a non-empty queue.
export function clearInbox() {
  let n = 0;
  try { for (const f of fs.readdirSync(inboxDir())) { try { fs.rmSync(path.join(inboxDir(), f), { force: true, recursive: true }); n++; } catch {} } } catch {}
  return n;
}
const taskStaleMs = () => { const v = Number(process.env.WK_TASK_STALE_MS ?? 45 * 60 * 1000); return Number.isFinite(v) && v > 0 ? v : 45 * 60 * 1000; };
function mtime(f) { try { return fs.statSync(f).mtimeMs; } catch { return 0; } }
// Counts, routes and the last ten crossings for the panel's Bridge card. Reads files only; starts nothing.
export function bridgeState({ now = new Date(), queued = 0, forClaude = 0 } = {}) {
  const dir = path.join(wkHome(), 'tasks');
  let names = []; try { names = fs.readdirSync(dir); } catch {}
  const inFlight = [], stalled = [];
  for (const id of names) {
    if (!TASK_ID.test(id)) continue;
    const m = readJson(path.join(dir, id, 'meta.json'), null);
    if (!m || m.id !== id || m.status !== 'taken') continue;
    inFlight.push(id);
    // Stalled: no heartbeat (guard hooks touch it on each tool call) and no take within the watchdog's stale window.
    const last = Math.max(mtime(path.join(dir, id, 'heartbeat')), Date.parse(m.taken_at || '') || 0, mtime(path.join(dir, id, 'meta.json')));
    if (now.getTime() - last > taskStaleMs()) stalled.push(id);
  }
  const day = now.getTime() - 24 * 3600 * 1000;
  const done24 = readCrossings(MAX_READ).filter(c => c.event === 'done' && Date.parse(c.at) >= day).length;
  const autoMark = mtime(path.join(wkHome(), 'bridge', 'automation-last'));
  const queueMark = mtime(path.join(wkHome(), 'bridge', 'dispatch-last'));
  return {
    on: isOn(),
    counts: { queued_for_gemini: queued, waiting_for_claude: forClaude, in_flight: inFlight.length, done_24h: done24, stalled: stalled.length },
    stalled_ids: stalled,
    routes: { claude_wait: waitRoute('claude'), hooks: isOn() ? 'on' : 'off', last_automation_run: autoMark ? new Date(autoMark).toISOString() : null,
      last_queue_check: queueMark ? new Date(queueMark).toISOString() : null,
      gemini_chain: { on: geminiChainOn(), offered_1h: offered1h(now.getTime()) } },
    last_crossings: readCrossings(10),
  };
}
const MAX_READ = 2000;

// Unread handoffs in shared-workspace.json: consumed_by is empty. The key includes updated_at, so a new handoff for the
// same folder counts as a new item.
export function openHandoffs(file = path.join(wkHome(), 'shared-workspace.json')) {
  const raw = readJson(file, null);
  const ws = raw && raw.workspaces && typeof raw.workspaces === 'object' ? raw.workspaces : {};
  const claude = [], antigravity = [];
  for (const [key, e] of Object.entries(ws)) {
    if (!e || typeof e !== 'object' || e.consumed_by) continue;
    const to = String(e.to_engine || '').toLowerCase();
    const item = { id: `${oneLine(e.workspace || key)}@${oneLine(e.updated_at || '')}`, title: short(e.title), from: oneLine(e.from_engine), task_id: e.task_id || null };
    if (to === 'claude') claude.push(item);
    else if (to === 'antigravity' || to === 'gemini') antigravity.push(item);
  }
  return { claude, antigravity };
}

// ---------------------------------------------------------------- writing
export function writeWatch(state, file = watchFile()) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

// ---------------------------------------------------------------- notifications
function onPath(cmd) {
  for (const d of String(process.env.PATH || '').split(path.delimiter)) {
    if (!d) continue;
    try { const p = path.join(d, cmd); fs.accessSync(p, fs.constants.X_OK); if (fs.statSync(p).isFile()) return p; } catch {}
  }
  return null;
}
// AppleScript gets the words as arguments (argv), never pasted into the script, so a title cannot break out of it.
const OSA = ['-e', 'on run argv', '-e', 'display notification (item 1 of argv) with title (item 2 of argv)', '-e', 'end run'];
export function notify(text, title = 'Watchkeeper') {
  if (process.env.WK_WATCH_NOTIFY === '0') return Promise.resolve('off');
  const body = oneLine(text).slice(0, 300), head = oneLine(title).slice(0, 80);
  let cmd, args;
  if (platform() === 'darwin') {
    // P2-276 review: a fixed path, never one found on PATH; WK_OSASCRIPT is the tests' seam.
    cmd = process.env.WK_OSASCRIPT || '/usr/bin/osascript';
    args = [...OSA, body, head];
  } else {
    cmd = onPath('notify-send');
    if (!cmd) return Promise.resolve('none');
    args = ['--app-name=Watchkeeper', '--', head, body];
  }
  return new Promise(res => execFile(cmd, args, { timeout: 5000, windowsHide: true }, err => res(err ? 'failed' : 'sent')));
}
export const moreWords = n => `And ${n} more waiting item${n === 1 ? '' : 's'}: see wk-watch status or the W panel.`;
export const words = {
  gemini: t => `A task waits for Gemini: ${t}. Type /wk-take-task in Antigravity.`,
  claude: t => `Gemini handed work to Claude: ${t}. Type /wk-take-task in Claude Code.`,
};

// ---------------------------------------------------------------- the recover pass
// The watchdog prints its JSON; it is captured here so `check --json` prints one JSON object only.
export const RECOVER_ARGS = ['recover', '--surface', 'task', '--json'];
export const RECOVER_OPTS = { timeoutMs: 10 * 60 * 1000, killSignal: 'SIGTERM' };
export const NOTIFY_MAX = 3;
// P2-295: the watcher tells the watchdog how often it runs this pass (--cadence-ms), so the quiet clock never counts the
// time between two passes as silence. RECOVER_ARGS stays as it was for older callers.
export const recoverArgs = (ms = recoverEveryMs()) => [...RECOVER_ARGS, '--cadence-ms', String(Math.max(0, Math.round(ms)))];
// WK_WATCH_WATCHDOG_MODULE is the tests' seam: a module with the same runWatchdogCli(argv, opts).
const watchdogModule = () => process.env.WK_WATCH_WATCHDOG_MODULE ? pathToFileURL(path.resolve(process.env.WK_WATCH_WATCHDOG_MODULE)).href : './wk-watchdog.mjs';
async function recover() {
  const { runWatchdogCli } = await import(watchdogModule());
  const w = process.stdout.write, e = process.stderr.write;
  let out = '';
  process.stdout.write = c => { out += c; return true; };
  process.stderr.write = () => true;
  let code;
  // P2-276 review: tasks only (jobs and processes are left to the owner's own commands); up to 10 minutes, as a
  // backup can take a while, then SIGTERM; WK_WATCHDOG_CLI_TIMEOUT_MS overrides the limit.
  try { code = runWatchdogCli(recoverArgs(), RECOVER_OPTS); } finally { process.stdout.write = w; process.stderr.write = e; }
  let parsed = null;
  try { parsed = JSON.parse(out); } catch {}
  const recovered = Array.isArray(parsed?.recovered) ? parsed.recovered : [];
  return { code: typeof code === 'number' ? code : null, actions: recovered.map(r => `${r.action}:${r.id}`).slice(0, 20) };
}

// ---------------------------------------------------------------- the merge pass (P2-295)
// After each recover pass: wk-task automerge --all --json, in its own process, for test_timeout_min + 2 minutes (one call
// always runs the first check it meets and starts a further one only inside its time budget, contract (d); W3), then
// SIGTERM. Its output
// is captured, so `check --json` still prints one JSON object. It never throws: a failure is kept as the result.
export const AUTOMERGE_ARGS = ['automerge', '--all', '--json'];
export const AUTOMERGE_OPTS = { timeoutMs: 10 * 60 * 1000, killSignal: 'SIGTERM' };
const taskScript = () => path.resolve(process.env.WK_WATCH_TASK_SCRIPT || path.join(HERE, 'wk-task.mjs'));
// W3: the child's time limit, test_timeout_min (config/gemini.json, through watchCfg) plus 2 minutes.
export const mergeTimeoutMs = cfg => ((intIn(cfg?.test_timeout_min, 1, 240, 10)) + 2) * 60e3;
export function automerge(timeoutMs = AUTOMERGE_OPTS.timeoutMs) {
  return new Promise(res => {
    let child;
    try {
      child = execFile(process.execPath, [taskScript(), ...AUTOMERGE_ARGS], { timeout: timeoutMs, killSignal: AUTOMERGE_OPTS.killSignal,
        maxBuffer: 8 * 1024 * 1024, windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
        let code = 0;
        if (err) code = err.killed || err.signal ? 124 : (typeof err.code === 'number' ? err.code : 1);
        let results = [];
        try { const p = JSON.parse(String(stdout || '').trim().split('\n').pop() || '[]'); if (Array.isArray(p)) results = p; } catch {}
        const counts = {};
        for (const r of results) { const a = oneLine(r?.action) || 'unknown'; counts[a] = (counts[a] || 0) + 1; }
        const actions = results.filter(r => r && r.action !== 'skip').map(r => `${oneLine(r.action)}:${oneLine(r.id)}`).slice(0, 20);
        res({ code, counts, actions });
      });
    } catch { res({ code: 1, counts: {}, actions: [] }); return; }
    child.on?.('error', () => {});
  });
}

// ---------------------------------------------------------------- settings (P2-295)
// The watcher's keys in config/gemini.json, each checked; a bad value falls back to its default.
const intIn = (v, lo, hi, d) => (Number.isInteger(v) && v >= lo && v <= hi ? v : d);
export function watchCfg(c = {}) {
  c = c && typeof c === 'object' ? c : {};
  const q = c.quiet_hours;
  const quiet = Array.isArray(q) && q.length === 2 && q.every(h => Number.isInteger(h) && h >= 0 && h <= 23) ? [q[0], q[1]] : [22, 8];
  const after = c.stuck_after_min === 0 ? 0 : intIn(c.stuck_after_min, 5, 1440, 45);
  return {
    stuck_after_min: after,
    stuck_repeat_h: intIn(c.stuck_repeat_h, 0, 8760, 24),
    quiet_hours: quiet,
    notify_new_tasks: ['auto', 'on', 'off'].includes(c.notify_new_tasks) ? c.notify_new_tasks : 'auto',
    merge_wait_alert_h: intIn(c.merge_wait_alert_h, 0, 168, 6),
    test_timeout_min: intIn(c.test_timeout_min, 1, 240, 10),
  };
}
// Quiet hours in local time: [22, 8] is 22:00 to 07:59; [s, s] (for example [0, 0]) is none.
export function inQuiet(now, [s, e] = [22, 8]) {
  if (s === e) return false;
  const h = new Date(now).getHours();
  return s < e ? h >= s && h < e : h >= s || h < e;
}
export function fmtWait(ms) {
  const m = Math.max(0, Math.floor(ms / 60000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60), r = m % 60;
  return r ? `${h} h ${r} min` : `${h} h`;
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function fmtClock(at, now) {
  const d = new Date(at), n = new Date(now);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return d.toDateString() === n.toDateString() ? hm : `${hm} on ${d.getDate()} ${MONTHS[d.getMonth()]}`;
}
const CHECKIN_FRESH_MS = 2 * 3600 * 1000;
const checkinFile = () => path.join(wkHome(), 'bridge', 'automation-last');
// P2-298: the queue check (bin/wk-dispatch.mjs, run by the owner's Antigravity automation "Watchkeeper queue check") writes
// its own check-in. It is an Antigravity schedule too, so both files are the schedule's check-ins and the newer one answers.
// While the queue check ran in the last 24 hours, only its runs are the schedule's starts (the takes of the Gemini chats it
// starts are not).
const dispatchFile = () => path.join(wkHome(), 'bridge', 'dispatch-last');
export const DISPATCH_SEEN_MS = 24 * 3600e3;
const lastCheckinAt = () => Math.max(mtime(checkinFile()), mtime(dispatchFile()));

// ---------------------------------------------------------------- the stuck alert (P2-295)
// Pure: no file reads, the clock comes in. Stuck means all three hold: a task has waited longer than afterMin, the
// Antigravity schedule has not checked in for afterMin (or never), and no taken task is alive.
// waiting: [{ id, since (ms) }]; checkinAt: ms or 0; alive: a count; prev: the incident in watch.json or null.
// Returns { stuck: the incident to keep (or null), alert: true when this pass alerts, closed: the incident that ended (or null),
//   waitMs: the longest wait, count: the tasks that wait }.
export function decideStuck({ now, afterMin = 45, repeatH = 24, quiet = [22, 8], waiting = [], checkinAt = 0, alive = 0, prev = null, expectSince = 0, gapMs = 0 }) {
  const t = new Date(now).getTime();
  const since0 = waiting.length ? Math.min(...waiting.map(w => w.since)) : t;
  const waitMs = waiting.length ? t - since0 : 0, count = waiting.length;
  const base = { waitMs, count };
  let open = prev && typeof prev === 'object' && Date.parse(prev.since) ? prev : null;
  let closed = null;
  if (afterMin === 0) return { ...base, stuck: null, alert: false, closed: open };
  if (open && ((checkinAt && checkinAt > Date.parse(open.since)) || !count)) { closed = open; open = null; }
  const lim = afterMin * 60000;
  // Follow-up 2: no check-in was due before expectSince (the schedule's hours, the checker's own running time), and a
  // schedule that runs every gapMs gets 1.5 gaps. With both at 0 this is the old rule.
  const from = Math.max(checkinAt || 0, expectSince || 0);
  const limS = Math.max(lim, 1.5 * (Number(gapMs) || 0));
  const isStuck = count > 0 && waitMs > lim && alive === 0 && (from ? t - from > limS : true);
  const hush = inQuiet(t, quiet);
  const checkin_at = checkinAt ? new Date(checkinAt).toISOString() : null;
  if (open) {
    if (!isStuck) return { ...base, stuck: { ...open, waiting: count, checkin_at }, alert: false, closed };
    const last = Date.parse(open.alerted_at || '') || 0;
    const alert = !hush && (!last || (repeatH > 0 && t - last >= repeatH * 3600e3));
    return { ...base, stuck: { ...open, waiting: count, checkin_at, ...(alert ? { alerted_at: new Date(t).toISOString(), alerts: (Number(open.alerts) || 0) + 1 } : {}) }, alert, closed };
  }
  if (!isStuck) return { ...base, stuck: null, alert: false, closed };
  const alert = !hush;
  return { ...base, stuck: { since: new Date(t).toISOString(), alerted_at: alert ? new Date(t).toISOString() : null, alerts: alert ? 1 : 0, waiting: count, checkin_at }, alert, closed };
}
// errors (after 3.10.0): { errors, lastAt } from turnErrors, or null. When Gemini stopped with an error since the last
// check-in, the schedule fires but Gemini cannot work (its usage limit, a lost connection): the alert says so, and the step
// to switch the schedule on stays for the case that it is off. These words are shorter than the plain ones, so that the
// whole text fits the notice (notify cuts at 300 characters). P2-298: the schedule is the automation "Watchkeeper queue
// check" (no more /schedule timers in a chat); the plain words say how to switch it on or set it up.
export function stuckWords({ waitMs, count, checkinAt, now, errors = null }) {
  const title = `Gemini has not picked up work for ${fmtWait(waitMs)}`;
  const seen = checkinAt ? `last checked in at ${fmtClock(checkinAt, now)}` : 'has never checked in';
  const head = `${count} task${count === 1 ? ' waits' : 's wait'}. The Antigravity schedule ${seen}.`;
  const n = errors && Number.isInteger(errors.errors) && errors.errors > 0 && errors.lastAt > 0 ? errors.errors : 0;
  const text = n
    ? `${head} ${checkinAt ? 'Since then' : 'In the last two hours'} Gemini stopped with an error ${n} time${n === 1 ? '' : 's'} (latest ${fmtClock(errors.lastAt, now)}): possibly its usage limit, which resets by itself. In the Antigravity App, check that "Watchkeeper queue check" is on under Automations.`
    : `${head} In the Antigravity IDE, press Start the next task in a new chat in the W panel. In the Antigravity App, switch on "Watchkeeper queue check" under Automations (Set up for the App in the W panel).`;
  return { title, text };
}
// A time stored as milliseconds (core/watchdog.py writes last_recovered_at so) or as ISO text; anything else is 0.
export const msOf = v => (typeof v === 'number' && Number.isFinite(v) ? v : (typeof v === 'string' ? (Date.parse(v) || 0) : 0));
// Unheld queued tasks and since when each waits: the later of queued_at (or created_at) and last_recovered_at.
// A task's wait starts at its queue time, its last recovery, or the end of a hold that has run out (F2): a task held for
// two hours has not waited those two hours.
export function waitingTasks(dir = path.join(wkHome(), 'tasks'), now = Date.now()) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const id of names) {
    if (!TASK_ID.test(id) || holdOf(id, now)) continue;
    const m = readJson(path.join(dir, id, 'meta.json'), null);
    if (!m || m.id !== id || m.status !== 'queued') continue;
    const h = readJson(path.join(dir, id, 'hold'), null);
    const ended = h && typeof h === 'object' ? msOf(h.until) : 0;
    const since = Math.max(msOf(m.queued_at || m.created_at), msOf(m.last_recovered_at), ended > 0 && ended <= now ? ended : 0);
    if (since) out.push({ id, since });
  }
  return out;
}

// ---------------------------------------------------------------- the watcher's cards (P2-295)
// <data folder>/bridge/watch-cards.json remembers each card the watcher made, so one key never makes two cards. The key is
// reserved under the lock before the card is added (two passes at once make one card), and the card id is written after.
export const cardsFile = () => path.join(wkHome(), 'bridge', 'watch-cards.json');
const CARD_KEEP_MS = 30 * 24 * 3600 * 1000;
async function lib() { return import('./gemini-lib.mjs'); }
async function cardsTx(fn, now) {
  const g = await lib();
  return g.withLock(cardsFile() + '.lock', () => {
    const raw = readJson(cardsFile(), null);
    const cards = raw && raw.cards && typeof raw.cards === 'object' && !Array.isArray(raw.cards) ? raw.cards : {};
    for (const [k, c] of Object.entries(cards)) if (!c || now - (Date.parse(c.at) || 0) > CARD_KEEP_MS) delete cards[k];
    const out = fn(cards);
    g.writeFile(cardsFile(), JSON.stringify({ cards }, null, 2) + '\n');
    return out;
  }, { waitMs: 5000 });
}
// Makes one card for this key (or nothing, when the key was used): returns the card id, null when it was used already.
export async function cardOnce(key, { title, detail }, now = new Date()) {
  const t = now.getTime();
  const fresh = await cardsTx(cards => (cards[key] ? false : ((cards[key] = { id: null, at: new Date(t).toISOString() }), true)), t);
  if (!fresh) return null;
  const g = await lib();
  let id = null, error = null;
  try { id = g.addSuggestion({ from: 'watchkeeper', title: g.oneLine(title).slice(0, g.MAX_TITLE), detail: String(detail).slice(0, g.MAX_DETAIL), action: { type: 'none' } }, now).id; }
  catch (e) { error = oneLine(e?.message || e).slice(0, 200); }
  await cardsTx(cards => { cards[key] = { ...(cards[key] || { at: new Date(t).toISOString() }), id, ...(error ? { error } : {}) }; }, t);
  return id;
}
// Closes the open cards whose key passes the test, with a short reason (wk-suggest decide; an answered card is left alone).
export async function closeCards(test, reasonOf, now = new Date()) {
  const t = now.getTime();
  const todo = await cardsTx(cards => Object.entries(cards).filter(([k, c]) => c.id && !c.closed_at && test(k)).map(([k, c]) => ({ key: k, id: c.id })), t);
  if (!todo.length) return [];
  let decide = null;
  try { ({ decide } = await import('./wk-suggest.mjs')); } catch {}
  const done = [];
  for (const c of todo) {
    try { decide?.(c.id, 'ok', reasonOf(c.key), now); } catch {}   // already answered (Stop 1) or gone: closed all the same
    done.push(c.key);
  }
  await cardsTx(cards => { for (const k of done) if (cards[k]) cards[k].closed_at = new Date(t).toISOString(); }, t);
  return done;
}

async function stuckStep({ now, cfg, prev, alive, expectSince = 0, gapMs = 0 }) {
  const t = now.getTime();
  const waiting = waitingTasks(undefined, t);
  const checkinAt = lastCheckinAt();
  const d = decideStuck({ now: t, afterMin: cfg.stuck_after_min, repeatH: cfg.stuck_repeat_h, quiet: cfg.quiet_hours, waiting, checkinAt, alive, prev, expectSince, gapMs });
  const out = { stuck: d.stuck, alert: d.alert, notification: null, card: null, closed: [] };
  if (d.closed) {
    const why = !d.count ? 'resolved: no task waits any more' : 'resolved by a check-in';
    out.closed = await closeCards(k => k.startsWith(`stuck:${d.closed.since}#`), () => why, now);
  }
  if (d.alert) {
    const w = stuckWords({ waitMs: d.waitMs, count: d.count, checkinAt, now: t, errors: turnErrors({ now: t, checkinAt }) });
    out.notification = await notify(w.text, w.title);
    // A repeat alert replaces the incident's earlier card, so one card shows the current wait.
    const n = Number(d.stuck.alerts) || 1;
    if (n > 1) await closeCards(k => k.startsWith(`stuck:${d.stuck.since}#`) && k !== `stuck:${d.stuck.since}#${n}`, () => 'replaced by a newer alert', now);
    out.card = await cardOnce(`stuck:${d.stuck.since}#${n}`, { title: w.title, detail: w.text }, now);
  }
  return out;
}

// ---------------------------------------------------------------- the schedule runs but hands nothing out (P2-295 fix W1)
// Pure, like decideStuck. It holds when all of this holds: afterMin is not 0; an unheld queued task has waited longer than
// afterMin; no taken task is alive; the last check-in is fresh (follow-up 3, in the function) and came after the longest-waiting task was
// queued; its outcome is 'error' or 'empty', or 'seen' (the inbox check-in, contract (a2)) at least the grace time old.
// 'handed', 'busy', 'stopped', 'idle' and an unknown outcome (an old file) never raise it. A 'seen' younger than the grace
// time (min(10 minutes, afterMin / 2)) is undecided: the Desk's take follows it within seconds, so an open incident stays
// exactly as it is (only its count is updated; only "no task waits any more" closes it) and no new incident opens.
// Returns { no_handout: the incident to keep (or null), alert, closed: the incident that ended (or null), closeWhy, waitMs, count }.
const NH_OUTCOMES = new Set(['error', 'empty', 'seen']);
export const SEEN_GRACE_MS = 10 * 60000;
// Why an incident ended although its last answer was a problem: the check-ins themselves stopped (the stuck alert follows).
export const NH_ENDED = 'ended: the schedule has stopped checking in';
export function decideNoHandout({ now, afterMin = 45, repeatH = 24, quiet = [22, 8], waiting = [], checkinAt = 0, outcome = null, alive = 0, prev = null, seenSince = 0, awakeSince = 0, expectSince = 0, gapMs = 0 }) {
  const t = new Date(now).getTime();
  const since0 = waiting.length ? Math.min(...waiting.map(w => w.since)) : t;
  const waitMs = waiting.length ? t - since0 : 0, count = waiting.length;
  // The unbroken run of 'seen' check-ins: its start is kept while 'seen' repeats; any other outcome ends the run.
  const seen_since = outcome === 'seen' && checkinAt ? (seenSince > 0 && seenSince <= checkinAt ? seenSince : checkinAt) : null;
  const base = { waitMs, count, seen_since };
  let open = prev && typeof prev === 'object' && Date.parse(prev.since) ? prev : null;
  if (afterMin === 0) return { ...base, no_handout: null, alert: false, closed: open, closeWhy: open ? 'resolved: the alert is switched off' : null };
  const lim = afterMin * 60000;
  const young = outcome === 'seen' && !!checkinAt && t - Math.max(seen_since || 0, Number(awakeSince) || 0) < Math.min(SEEN_GRACE_MS, lim / 2);
  // Follow-up 3: a check-in stays fresh for the stuck rule's own time (1.5 of the schedule's intervals, afterMin at least),
  // so an hourly schedule keeps one incident instead of a new alert at every run. An open incident is also kept while no
  // check-in was due (expectSince: outside the schedule's hours, or the checker itself did not run); it alerts again only
  // on a fresh check-in. Once the schedule is overdue the incident ends, and decideStuck holds from that same moment.
  // With expectSince and gapMs at 0 this is the rule as it was.
  const limS = Math.max(lim, 1.5 * (Number(gapMs) || 0));
  const core = count > 0 && waitMs > lim && alive === 0 && !!checkinAt && checkinAt > since0 && NH_OUTCOMES.has(outcome) && !young;
  const holds = core && t - checkinAt <= limS;
  const keeps = core && t - Math.max(checkinAt, Number(expectSince) || 0) <= limS;
  const hush = inQuiet(t, quiet);
  const checkin_at = checkinAt ? new Date(checkinAt).toISOString() : null;
  if (open) {
    let why = null;
    if (!count) why = 'resolved: no task waits any more';
    else if (young) return { ...base, no_handout: { ...open, waiting: count }, alert: false, closed: null, closeWhy: null };
    else if (outcome === 'handed' && checkinAt > Date.parse(open.since)) why = 'resolved: the schedule handed out a task';
    else if (!keeps) why = core ? NH_ENDED : 'resolved: the schedule no longer reports a problem';
    if (why) return { ...base, no_handout: null, alert: false, closed: open, closeWhy: why };
    const last = Date.parse(open.alerted_at || '') || 0;
    const alert = holds && !hush && (!last || (repeatH > 0 && t - last >= repeatH * 3600e3));
    return { ...base, no_handout: { ...open, waiting: count, checkin_at, outcome, ...(alert ? { alerted_at: new Date(t).toISOString(), alerts: (Number(open.alerts) || 0) + 1 } : {}) }, alert, closed: null, closeWhy: null };
  }
  if (!holds) return { ...base, no_handout: null, alert: false, closed: null, closeWhy: null };
  const alert = !hush;
  return { ...base, no_handout: { since: new Date(t).toISOString(), alerted_at: alert ? new Date(t).toISOString() : null, alerts: alert ? 1 : 0, waiting: count, checkin_at, outcome }, alert, closed: null, closeWhy: null };
}
export function noHandoutWords({ waitMs, count, checkinAt, outcome, reason, now, command = null }) {
  const title = "Gemini's schedule runs but takes no work";
  // P2-298: the queue check's own sentence (readDispatch) says what it did; it fits the notice with the longest values.
  if (command === 'dispatch') {
    let said = oneLine(reason).slice(0, 170) || (outcome === 'error' ? 'The queue check could not start a Gemini chat.' : 'The queue check started a Gemini chat, but Gemini has taken nothing.');
    if (!/[.!?]$/.test(said)) said += '.';
    return { title, text: `${count} task${count === 1 ? ' waits' : 's wait'}, the longest for ${fmtWait(waitMs)}. ${said} See the tasks: node bin/wk-task.mjs list` };
  }
  let why = oneLine(reason).slice(0, 200);
  if (why) { if (!/[.!?]$/.test(why)) why += '.'; }
  else why = outcome === 'error' ? 'taking a task failed.'
    : outcome === 'seen' ? 'it saw the waiting tasks but took none. A question from Antigravity may be waiting for your answer there.'
    : 'it found nothing to take although tasks wait.';
  const text = `${count} task${count === 1 ? ' waits' : 's wait'}, the longest for ${fmtWait(waitMs)}. The Antigravity schedule last checked in at ${fmtClock(checkinAt, now)} and answered: ${why} See the tasks and their state: node bin/wk-task.mjs list`;
  return { title, text };
}
// The check-in file: its time is the file's mtime; outcome and reason come from the JSON (contract (a)). A file without them,
// or one that cannot be read, gives outcome null ("unknown"), which never raises the new alert.
export function readCheckin(file = checkinFile()) {
  const at = mtime(file);
  const d = at ? readJson(file, null) : null;
  const o = d && typeof d === 'object' ? d : {};
  const str = v => (typeof v === 'string' ? v : null);
  return { at, outcome: str(o.outcome), reason: str(o.reason), command: str(o.command), run: str(o.run) };
}
// P2-298: the queue check's check-in (bridge/dispatch-last) in readCheckin's shape, command 'dispatch'. idle, busy and stopped
// stay as they are. started and wait (it started a Gemini chat and the work still waits) read as 'seen', so the alert
// "runs but takes no work" follows its usual rule; error stays 'error', and so does a wait after a start that failed (the
// record's error; review M1). A run that failed with no item failed as a whole (M4). The reason is a whole sentence.
export function readDispatch(file = dispatchFile(), now = Date.now()) {
  const at = mtime(file);
  const d = at ? readJson(file, null) : null;
  const o = d && typeof d === 'object' && !Array.isArray(d) ? d : {};
  const none = { at, outcome: null, reason: null, command: 'dispatch', run: null };
  if (!at) return none;
  if (['idle', 'busy', 'stopped'].includes(o.outcome)) return { ...none, outcome: o.outcome, reason: typeof o.reason === 'string' ? o.reason : null };
  const failedWait = o.outcome === 'wait' && typeof o.error === 'string' && o.error.trim() !== '';
  if (o.outcome === 'error' || failedWait) {
    const why = oneLine(failedWait ? o.error : o.reason).slice(0, 110).replace(/[.!?\s]+$/, '');
    const head = o.outcome === 'error' && !(o.item && typeof o.item === 'object') ? 'The queue check failed' : 'The queue check could not start a Gemini chat';
    return { ...none, outcome: 'error', reason: `${head}${why ? `: ${why}` : ''}.` };
  }
  if (o.outcome === 'started' || o.outcome === 'wait') {
    const recs = o.items && typeof o.items === 'object' && !Array.isArray(o.items) ? Object.values(o.items) : [];
    const last = Math.max(o.outcome === 'started' ? (Date.parse(o.time || '') || at) : 0, ...recs.map(r => (r && Date.parse(r.last_at || '')) || 0));
    const when = last > 0 ? ` at ${fmtClock(last, now)}` : '';
    return { ...none, outcome: 'seen', reason: `The queue check started a Gemini chat${when}, but Gemini has taken nothing: it may be waiting for your answer in Antigravity, or it stopped with an error.` };
  }
  return none;
}
// The newer of the two check-ins (readCheckin, readDispatch); the inbox's on a tie.
export const newerCheckin = (a, b) => (b && b.at > ((a && a.at) || 0) ? b : a);

// ---------------------------------------------------------------- the schedule's rhythm (P2-295 follow-up 2)
// The checker remembers the schedule's starts it saw: rhythm = { starts: [ms, oldest first, 16 at most], hours: { "<0-23>":
// ms of the last start seen in that local hour }, run: the run id of the last take check-in }. All pure; none throws.
const RHYTHM_KEEP = 16, START_APART_MS = 2 * 60000, HOURS_KEEP_MS = 7 * 24 * 3600e3;
const finiteMs = v => typeof v === 'number' && Number.isFinite(v) && v > 0;
function cleanRhythm(r) {
  const o = r && typeof r === 'object' && !Array.isArray(r) ? r : {};
  const starts = Array.isArray(o.starts) ? o.starts.filter(finiteMs).slice(-RHYTHM_KEEP) : [];
  const hours = {};
  if (o.hours && typeof o.hours === 'object' && !Array.isArray(o.hours)) {
    for (const [h, v] of Object.entries(o.hours)) if (/^(?:[0-9]|1[0-9]|2[0-3])$/.test(h) && finiteMs(v)) hours[h] = v;
  }
  return { starts, hours, run: typeof o.run === 'string' ? o.run : null };
}
// A check-in is a start when its command is 'inbox', or 'take' with no run or a run other than the last one seen. A start is
// recorded when it is at least 2 minutes after the last recorded one and not later than now.
export function noteStart(rhythm, ck, now) {
  const t = new Date(now).getTime();
  const r = cleanRhythm(rhythm);
  const c = ck && typeof ck === 'object' ? ck : {};
  const at = finiteMs(c.at) ? c.at : 0;
  const run = typeof c.run === 'string' && c.run ? c.run : null;
  const isStart = at > 0 && (c.command === 'inbox' || c.command === 'dispatch' || (c.command === 'take' && (!run || run !== r.run)));
  const last = r.starts.length ? r.starts[r.starts.length - 1] : 0;
  if (isStart && at <= t && at - last >= START_APART_MS) {
    r.starts = [...r.starts, at].slice(-RHYTHM_KEEP);
    r.hours[String(new Date(at).getHours())] = at;
  }
  if (run) r.run = run;
  for (const [h, v] of Object.entries(r.hours)) if (t - v > HOURS_KEEP_MS) delete r.hours[h];
  return r;
}
// ---------------------------------------------------------------- what the settings say about the schedule (the first-day rule)
// One cron field ("*", "5", "9-21", "*/30", "8-22/2", "5/15", lists with commas) as a sorted list of whole numbers from lo to
// hi; null when it cannot be read (names such as MON, "?", a number out of range).
function cronField(text, lo, hi) {
  if (typeof text !== 'string' || !text || text.length > 80) return null;
  const out = new Set();
  for (const part of text.split(',')) {
    const m = /^(\*|\d{1,2}(?:-\d{1,2})?)(?:\/(\d{1,2}))?$/.exec(part);
    if (!m) return null;
    const step = m[2] === undefined ? 1 : Number(m[2]);
    if (step < 1) return null;
    let a = lo, b = hi;
    if (m[1] !== '*') {
      const [x, y] = m[1].split('-').map(Number);
      a = x; b = y === undefined ? (m[2] === undefined ? x : hi) : y;
    }
    if (a < lo || b > hi || a > b) return null;
    for (let v = a; v <= b; v += step) out.add(v);
  }
  return out.size ? [...out].sort((p, q) => p - q) : null;
}
// A cron line's local hours and its longest interval inside them: { hours: [...], gapMs }. null when the line cannot be read,
// when it carries a time zone (its hours might not be this machine's), or when it names days (day of month, month or day of
// week other than "*"): its hours would not hold on every day. gapMs is 0 when the line runs once in an hour that has no
// neighbour (the interval is then not known from the line).
export function cronShape(line) {
  if (typeof line !== 'string' || line.length > 200) return null;
  const f = line.trim().split(/\s+/);
  if (f.length !== 5 || f[2] !== '*' || f[3] !== '*' || f[4] !== '*') return null;
  const mins = cronField(f[0], 0, 59), hours = cronField(f[1], 0, 23);
  if (!mins || !hours) return null;
  let gap = 0;
  for (let i = 1; i < mins.length; i++) gap = Math.max(gap, mins[i] - mins[i - 1]);
  if (hours.some(h => hours.includes((h + 1) % 24))) gap = Math.max(gap, 60 - mins[mins.length - 1] + mins[0]);
  return { hours, gapMs: gap * 60000 };
}
// What the settings say (config automation_schedule: the "default" and "quiet" cron lines the set-up text offers; the owner
// picks one of them, or the timer inside a conversation, which runs in every hour). hours: the hours both lines name (with
// one readable line: its hours) as a Set: in these the schedule is due whichever was picked; null when no line can be read
// or they share no hour. gapMs: the longest interval of the two; 0 when not known.
export function schedulePriorOf(as) {
  const o = as && typeof as === 'object' && !Array.isArray(as) ? as : {};
  const shapes = [cronShape(o.default), cronShape(o.quiet)].filter(Boolean);
  if (!shapes.length) return { hours: null, gapMs: 0 };
  let hours = shapes[0].hours;
  for (const sh of shapes.slice(1)) hours = hours.filter(h => sh.hours.includes(h));
  return { hours: hours.length ? new Set(hours) : null, gapMs: Math.max(...shapes.map(sh => sh.gapMs)) };
}
// gapMs: the median of the last 12 gaps between starts that are 5 minutes to 6 hours long. With fewer than 4 such gaps the
// interval is not learned yet: once a start was seen it is the longest one the settings offer (prior.gapMs, so an hourly
// schedule raises no false alert in its first hours); else 0.
// hours: the Set of local hours in which the schedule is due: the hours the settings name (prior.hours) joined with every
// hour in which a start was seen in the last 7 days. An hour without a seen start never takes a settings hour away: silence
// there may be the very fault to report (a schedule that stopped, Antigravity closed). null (every hour counts) when the
// settings name no hours: hours seen alone are never taken for the whole schedule, because a first day, a Mac that slept or
// Antigravity opened late would teach too few and a stop outside them would go unreported.
export function rhythmOf(rhythm, now, prior = null) {
  void now;
  const r = cleanRhythm(rhythm);
  const gaps = [];
  for (let i = 1; i < r.starts.length; i++) { const g = r.starts[i] - r.starts[i - 1]; if (g >= 5 * 60000 && g <= 6 * 3600e3) gaps.push(g); }
  const last = gaps.slice(-12).sort((a, b) => a - b);
  const n = last.length;
  const p = prior && typeof prior === 'object' ? prior : {};
  const learned = n < 4 ? 0 : (n % 2 ? last[(n - 1) / 2] : (last[n / 2 - 1] + last[n / 2]) / 2);
  const gapMs = learned || (r.starts.length && finiteMs(p.gapMs) ? p.gapMs : 0);
  const ph = p.hours instanceof Set && p.hours.size ? p.hours : null;
  const hours = ph ? new Set([...ph, ...Object.keys(r.hours).map(Number)]) : null;
  return { gapMs, hours };
}
// When the present run of the schedule's hours began: 0 with hours unknown, now outside them, else the start of the unbroken
// run of hours that holds now (48 hours back at most).
export function activeStart(now, hours) {
  const t = new Date(now).getTime();
  if (!hours) return 0;
  if (!hours.has(new Date(t).getHours())) return t;
  const d = new Date(t); d.setMinutes(0, 0, 0);
  const floor = t - 48 * 3600e3;
  for (;;) {
    const p = new Date(d.getTime() - 3600e3);
    if (p.getTime() < floor || !hours.has(p.getHours())) break;
    d.setTime(p.getTime());
  }
  return d.getTime();
}
// No check-in was due before this time: the later of activeStart and the checker's own running time.
export function expectSince({ now, hours = null, awakeSince = 0 } = {}) {
  return Math.max(activeStart(now, hours), finiteMs(awakeSince) ? awakeSince : 0);
}
// The checker's running time: base = the later of the last pass's end and check; no base gives null; a base over 5 minutes
// ago (sleep, the checker off, the Stop switch) starts it again now; else it carries over.
const AWAKE_GAP_MS = 5 * 60000;
export function awakeSinceOf(prev, now) {
  const t = new Date(now).getTime();
  const p = prev && typeof prev === 'object' ? prev : {};
  const baseT = Math.max(msOf(p.ended_at), msOf(p.checked_at));
  if (!baseT) return null;
  if (t - baseT > AWAKE_GAP_MS) return new Date(t).toISOString();
  return msOf(p.awake_since) ? new Date(msOf(p.awake_since)).toISOString() : null;
}
async function noHandoutStep({ now, cfg, prev, alive, stuckAlerted = false, seenSince = 0, awakeSince = 0, expectSince = 0, gapMs = 0 }) {
  const t = now.getTime();
  const ck = newerCheckin(readCheckin(), readDispatch(undefined, t));
  const d = decideNoHandout({ now: t, afterMin: cfg.stuck_after_min, repeatH: cfg.stuck_repeat_h, quiet: cfg.quiet_hours, waiting: waitingTasks(undefined, t),
    checkinAt: ck.at, outcome: ck.outcome, alive, prev, seenSince, awakeSince, expectSince, gapMs });
  // The two alerts never go out in the same pass: the stuck alert wins, and this one waits for the next pass.
  if (d.alert && stuckAlerted) {
    d.alert = false;
    d.no_handout = { ...d.no_handout, alerted_at: prev && Date.parse(prev.since) ? prev.alerted_at || null : null, alerts: prev && Date.parse(prev.since) ? Number(prev.alerts) || 0 : 0 };
  }
  const out = { no_handout: d.no_handout, alert: d.alert, notification: null, card: null, closed: [], seen_since: d.seen_since };
  if (d.closed) out.closed = await closeCards(k => k.startsWith(`nohandout:${d.closed.since}#`), () => d.closeWhy, now);
  if (d.alert) {
    const w = noHandoutWords({ waitMs: d.waitMs, count: d.count, checkinAt: ck.at, outcome: ck.outcome, reason: ck.reason, now: t, command: ck.command });
    out.notification = await notify(w.text, w.title);
    const n = Number(d.no_handout.alerts) || 1;
    if (n > 1) await closeCards(k => k.startsWith(`nohandout:${d.no_handout.since}#`) && k !== `nohandout:${d.no_handout.since}#${n}`, () => 'replaced by a newer alert', now);
    out.card = await cardOnce(`nohandout:${d.no_handout.since}#${n}`, { title: w.title, detail: w.text }, now);
  }
  return out;
}

// ---------------------------------------------------------------- tasks that take put on hold (P2-295 fix W2)
// Contract (b): take puts a task on hold for a lasting reason (hold with by: 'take') and raises the card itself. The watcher
// sends one Mac notice per pass for the take holds it has not told yet (once per task and reason), never a card, and never
// touches the folder. The owner's holds (no `by`) never notify. Remembered in watch.json take_holds_told { id: reason }.
export function takeHoldSentence(id, reason, folder) {
  const f = folder ? tilde(oneLine(folder)).slice(0, 160) : 'its folder';
  if (reason === 'repo-gone') return `the repository folder ${f} is gone. Put it back, or drop the task: wk-task discard ${id}.`;
  if (reason === 'not-git') return `the folder ${f} is not a git repository any more. Restore it, or drop the task: wk-task discard ${id}.`;
  if (reason === 'folder-exists') return `a leftover folder is in the way: ${f}. Look at it and move it away; the next take lifts the hold by itself.`;
  return 'Watchkeeper could not start it. See the tasks and their state: node bin/wk-task.mjs list';
}
export function takeHolds(now = Date.now()) {
  const out = [];
  for (const q of queuedTasks()) {
    const h = holdOf(q.id, now);
    if (!h || h.by !== 'take') continue;
    out.push({ id: q.id, title: q.title, reason: oneLine(h.reason).slice(0, 60) || 'unknown', folder: typeof h.folder === 'string' ? h.folder : '' });
  }
  return out;
}
async function takeHoldStep({ now, cfg, prev }) {
  const t = now.getTime();
  const told0 = prev && typeof prev === 'object' && !Array.isArray(prev) ? prev : {};
  const list = takeHolds(t);
  const untold = list.filter(h => told0[h.id] !== h.reason);
  let notification = null, told = [];
  if (untold.length && !inQuiet(t, cfg.quiet_hours)) {
    const h = untold[0];
    const more = untold.length > 1 ? ` And ${untold.length - 1} more.` : '';
    notification = await notify(`"${short(h.title).slice(0, 80)}": ${takeHoldSentence(h.id, h.reason, h.folder)}${more}`, 'A task for Gemini is on hold');
    told = untold.map(x => x.id);
  }
  const next = {};
  for (const h of list) if (told.includes(h.id) || told0[h.id] === h.reason) next[h.id] = h.reason;
  return { take_holds_told: next, notification, told };
}

// ---------------------------------------------------------------- finished work that waits to be merged (P2-295)
// Verified tasks with merge_wait. wk-task writes merge_wait.at again on each try, so the watcher keeps the first time it
// saw each wait (per task and attempt) in watch.json merge_waits.since.
const REASONS = {
  'repository busy': 'Another Watchkeeper command was working in your repository.',
  'no branch': 'Your repository is on no branch right now (a detached HEAD).',
  'check folder': 'Watchkeeper could not check the change in its own folder yet.',
  'merge did not start': 'The merge did not start.',
  'branch kept moving': 'Your branch kept moving while Watchkeeper checked the change.',
};
async function currentBranch(repo) {
  try { const g = await lib(); const b = g.git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowFail: true }); return b ? oneLine(b).slice(0, 120) : null; } catch { return null; }
}
export async function reasonSentence(m) {
  const r = oneLine(m?.merge_wait?.reason);
  if (r === 'other branch') {
    const cur = await currentBranch(m.repo);
    const base = oneLine(m.base_branch).slice(0, 120);
    return cur && base ? `Your repository is on the branch ${cur}, and Gemini started this task on ${base}.`
      : `Your repository is on another branch than the one Gemini started this task on${base ? ` (${base})` : ''}.`;
  }
  const repo = typeof m?.repo === 'string' && m.repo ? tilde(oneLine(m.repo).slice(0, 300)) : 'your repository';
  if (r === 'staged' || r === 'dirty') {
    const files = (Array.isArray(m.merge_wait.files) ? m.merge_wait.files : []).filter(f => typeof f === 'string' && f).slice(0, 10).map(f => oneLine(f).slice(0, 120));
    const what = r === 'staged' ? 'staged changes that are not committed' : 'changes that are not committed';
    return `${repo === 'your repository' ? 'Your repository' : repo} has ${what}${files.length ? `: ${files.join(', ')}` : ''}. Commit or stash them there.`;
  }
  if (r === 'merge-in-progress') return `A merge is under way in ${repo}. Finish it or abort it there (git merge --abort).`;
  // F3: wk-task also writes 'no branch' when Gemini took the task on a detached HEAD; then the meta has no base_branch.
  if (r === 'no branch' && !oneLine(m?.base_branch)) return `Gemini started this task while ${repo} was on no branch, so Watchkeeper cannot tell where the change belongs.`;
  // F4: wk-task's own 'environment' line already names what is missing and the step, so it is used as it is.
  if (r === 'environment' && envOwnLine(m)) return envOwnLine(m);
  if (r === 'checking') return 'Watchkeeper was checking this change and has not finished.';
  const msg = oneLine(m?.merge_wait?.msg).slice(0, 300).replace(/\.$/, '');
  if (r === 'environment') return `The check could not run because a tool or a module is missing${msg ? `: ${msg}` : ''}.`;
  return REASONS[r] || (msg ? `${msg}.` : 'Watchkeeper is waiting to merge this change.');
}
export const mergeKey = m => `mergewait:${m.id}:a${Number(m.attempt) || 1}`;
export function mergeWaiting(dir = path.join(wkHome(), 'tasks')) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const id of names.sort()) {
    if (!TASK_ID.test(id)) continue;
    const m = readJson(path.join(dir, id, 'meta.json'), null);
    if (m && m.id === id && m.status === 'verified' && m.merge_wait && Date.parse(m.merge_wait.at)) out.push(m);
  }
  return out;
}
async function mergeWaitStep({ now, cfg, prev }) {
  const t = now.getTime();
  const list = mergeWaiting();
  const prevSince = prev && prev.since && typeof prev.since === 'object' ? prev.since : {};
  const since = {};
  for (const m of list) { const k = mergeKey(m); since[k] = new Date(Math.min(Date.parse(prevSince[k] || '') || Infinity, Date.parse(m.merge_wait.at))).toISOString(); }
  const cards = [];
  const lim = cfg.merge_wait_alert_h * 3600e3;
  if (lim > 0 && !inQuiet(t, cfg.quiet_hours)) {
    for (const m of list) {
      const k = mergeKey(m), at = Date.parse(since[k]);
      if (t - at <= lim) continue;
      const title = `Finished work waits to be merged: "${short(m.title).slice(0, 100)}"`;
      const ownLine = oneLine(m?.merge_wait?.reason) === 'environment' && envOwnLine(m);
      const detail = `${await reasonSentence(m)} It has waited since ${fmtClock(at, t)} (${fmtWait(t - at)}).${ownLine ? '' : `\nTo merge it now: wk-task merge ${m.id}. To drop it: wk-task discard ${m.id}.`}`;
      const id = await cardOnce(k, { title, detail }, now);
      if (id) cards.push(id);
    }
  }
  // A card closes once its task is merged, discarded or requeued (or its folder is gone).
  const live = new Set(list.map(mergeKey));
  const closed = await closeCards(k => k.startsWith('mergewait:') && !live.has(k), k => {
    const id = k.split(':')[1];
    const m = readJson(path.join(wkHome(), 'tasks', id, 'meta.json'), null);
    return m?.status === 'merged' ? 'resolved: merged' : m?.status === 'discarded' ? 'resolved: discarded' : m ? `resolved: the task is ${oneLine(m.status)}` : 'resolved: the task is gone';
  }, now);
  // P2-295 W5: one Mac notice per task, attempt and reason. Waits that need the owner are told at first sight; passing
  // ones only when the same wait is still there at a later pass, at least MERGE_PASSING_MS after it was first seen.
  // At most one notice per pass; quiet hours defer it (nothing is marked told). told and seen are pruned with since.
  const told0 = prev && prev.told && typeof prev.told === 'object' ? prev.told : {};
  const seen0 = prev && prev.seen && typeof prev.seen === 'object' ? prev.seen : {};
  const seen = {}, due = [];
  for (const m of list) {
    const k = mergeKey(m), r = oneLine(m.merge_wait.reason).slice(0, 60) || 'unknown';
    const s0 = seen0[k], first = s0 && s0.reason === r && Date.parse(s0.at) ? Date.parse(s0.at) : t;
    seen[k] = { reason: r, at: new Date(first).toISOString() };
    if (told0[k] !== r && (MERGE_OWNER_CODES.has(r) || (first < t && t - first >= MERGE_PASSING_MS))) due.push(m);
  }
  let notification = null, told = [];
  if (due.length && !inQuiet(t, cfg.quiet_hours)) {
    const m = due[0];
    const more = due.length > 1 ? ` And ${due.length - 1} more.` : '';
    const step = mergeStep(m);
    notification = await notify(`"${short(m.title).slice(0, 80)}": ${await reasonSentence(m)}${step ? ` ${step}` : ''}${more}`, 'Finished work waits to be merged');
    told = due.map(x => x.id);
  }
  const toldNext = {};
  for (const m of list) {
    const k = mergeKey(m), r = seen[k].reason;
    if (told.includes(m.id) || told0[k] === r) toldNext[k] = r;
  }
  const cap = o => Object.fromEntries(Object.entries(o).slice(0, 200));
  return { merge_waits: { count: list.length, ids: list.slice(0, 20).map(m => m.id), since: cap(since), told: cap(toldNext), seen: cap(seen) }, cards, closed, notification, told };
}
// ---------------------------------------------------------------- the merge pass's time limit (P2-295 W3)
// Pure: the clock comes in. `ran` is whether the merge pass ran this pass, `code` its exit code (124: killed at the limit).
// Two timeouts in a row open a streak; one alert per streak; quiet hours hold it back until the first pass after them.
export function decideMergeTimeout({ prev, ran, code, quiet = false, now }) {
  const p = prev && typeof prev === 'object' ? prev : {};
  let streak = Number.isInteger(p.streak) && p.streak > 0 ? p.streak : 0;
  let alerted = p.alerted === true;
  let since = typeof p.since === 'string' ? p.since : null;
  let reset = false;
  if (ran) {
    if (code === 124) { streak += 1; if (streak === 1 || !since) since = new Date(now).toISOString(); }
    else { reset = streak > 0; streak = 0; alerted = false; since = null; }
  }
  const alert = streak >= 2 && !alerted && !quiet;
  if (alert) alerted = true;
  return { merge_timeouts: { streak, alerted, since }, alert, reset };
}
async function mergeTimeoutStep({ now, cfg, prev, ran, code }) {
  const t = now.getTime();
  const d = decideMergeTimeout({ prev, ran, code, quiet: inQuiet(t, cfg.quiet_hours), now: t });
  const out = { merge_timeouts: d.merge_timeouts, alert: d.alert, card: null, closed: [], notification: null };
  if (d.reset) out.closed = await closeCards(k => k.startsWith('mergetimeout:'), () => 'resolved: the merge pass finished in time', now);
  if (!d.alert) return out;
  const n = intIn(cfg.test_timeout_min, 1, 240, 10) + 2;
  const m = mergeWaiting().find(x => oneLine(x.merge_wait.reason) === 'checking');
  const since = d.merge_timeouts.since || new Date(t).toISOString();
  let key, text;
  if (m) {
    const repo = typeof m.repo === 'string' && m.repo ? tilde(oneLine(m.repo).slice(0, 300)) : 'its repository';
    key = `mergetimeout:${m.id}:a${Number(m.attempt) || 1}:${since}`;
    text = `The check of "${short(m.title).slice(0, 80)}" did not finish within ${n} minutes, twice. Run its test yourself in ${repo}, then merge it by hand (wk-task merge ${m.id}) or drop it (wk-task discard ${m.id}).`;
  } else {
    key = `mergetimeout:none:${since}`;
    text = `The merge pass did not finish within ${n} minutes, twice, and no task was being checked. See the tasks and their state: node bin/wk-task.mjs list`;
  }
  const title = 'The merge check does not finish';
  out.notification = await notify(text, title);
  out.card = await cardOnce(key, { title, detail: text }, now);
  return out;
}
// W5: the waits only the owner can clear, told at first sight; the rest pass by themselves most of the time.
export const MERGE_OWNER_CODES = new Set(['staged', 'dirty', 'merge-in-progress', 'no branch', 'other branch', 'environment']);
export const MERGE_PASSING_MS = 10 * 60e3;
// The one step of a merge-wait notice. staged, dirty and merge-in-progress carry their step in reasonSentence already.
// wk-task's own line for 'environment' (one line, at most 300 characters), or '' when it wrote none.
function envOwnLine(m) { return oneLine(m?.merge_wait?.msg).slice(0, 300); }

export function mergeStep(m) {
  const r = oneLine(m?.merge_wait?.reason);
  if (r === 'staged' || r === 'dirty' || r === 'merge-in-progress') return '';
  if (r === 'environment' && envOwnLine(m)) return '';
  const repo = typeof m?.repo === 'string' && m.repo ? tilde(oneLine(m.repo).slice(0, 300)) : 'your repository';
  const base = oneLine(m?.base_branch).slice(0, 120);
  if (r === 'no branch' && !base) return `Check out the branch you want there, then merge it yourself: wk-task merge ${m.id}.`;
  if (r === 'no branch' || r === 'other branch') return `Switch ${repo} back to ${base ? `the branch ${base}` : 'its branch'}; Watchkeeper then merges it by itself.`;
  if (r === 'environment') return 'Install what is missing; Watchkeeper then checks the change again by itself.';
  return `To merge it now: wk-task merge ${m.id}. To drop it: wk-task discard ${m.id}.`;
}

// ---------------------------------------------------------------- Antigravity approvals (P2-298)
// Pure, like decideStuck: one incident while Watchkeeper's approvals are missing from Antigravity's allow list (missing: how
// many). It alerts at once, again every repeatH hours while they stay missing, never in the quiet hours, and closes once
// they are back. Watchkeeper never adds them by itself: the words name the one command that does.
export function decideApprovals({ now, missing = 0, repeatH = 24, quiet = [22, 8], prev = null }) {
  const t = new Date(now).getTime();
  const open = prev && typeof prev === 'object' && Date.parse(prev.since) ? prev : null;
  const n = Number.isInteger(missing) && missing > 0 ? missing : 0;
  if (!n) return { approvals: null, alert: false, closed: open };
  const hush = inQuiet(t, quiet), at = new Date(t).toISOString();
  if (open) {
    const last = Date.parse(open.alerted_at || '') || 0;
    const alert = !hush && (!last || (repeatH > 0 && t - last >= repeatH * 3600e3));
    return { approvals: { ...open, missing: n, ...(alert ? { alerted_at: at, alerts: (Number(open.alerts) || 0) + 1 } : {}) }, alert, closed: null };
  }
  const alert = !hush;
  return { approvals: { since: at, alerted_at: alert ? at : null, alerts: alert ? 1 : 0, missing: n }, alert, closed: null };
}
// A grant in a few words: "wk-task take", "reading ~/.wk/tasks".
export function shortGrant(g) {
  const s = String(g), c = /^command\((.*)\)$/.exec(s);
  if (c) {
    const w = c[1].split(' ').filter(Boolean).map(x => x.replace(/^'|'$/g, ''));
    const i = w.findIndex(x => /\.m?js$/.test(x));
    return i >= 0 ? [path.basename(w[i]).replace(/\.m?js$/, ''), ...w.slice(i + 1)].join(' ') : tilde(c[1]);
  }
  const f = /^(read|write)_file\((.*)\)$/.exec(s);
  return f ? `${f[1] === 'read' ? 'reading' : 'writing'} ${tilde(f[2])}` : s;
}
// The notice cuts its text at 300 characters (notify): fewer examples, or none, so the command at the end is never cut
// off. The card also says how to stop the alert for approvals removed on purpose (wk setup --keep is remembered).
export function approvalsWords({ missing, root, examples = [] }) {
  const title = `Antigravity is missing ${missing} of Watchkeeper's approvals`;
  const fix = `To add ${missing === 1 ? 'it' : 'them'} back, run: node ${root}/bin/wk.mjs setup`;
  let text = '';
  for (let k = Math.min(examples.length, 2); k >= 0; k--) {
    const ex = k ? ` (${examples.slice(0, k).join(', ')}${missing > k ? ', and more' : ''})` : '';
    text = `Gemini may stop and ask you before ${missing === 1 ? 'this step' : 'these steps'}${ex}, and its work then waits. ${fix}`;
    if (text.length <= 300) break;
  }
  return { title, text, more: 'Removed them on purpose? Run the same command with --keep at the end, and this alert stops.' };
}
// The approvals Watchkeeper wants and Antigravity's allow list lacks, read only. Only once Watchkeeper recorded approvals
// (wk setup in the full mode wrote ~/.wk/antigravity-grants.json with some), compared for the root and node they were
// written for; the ones the owner put on Antigravity's deny or ask lists never count. A missing or broken record, the keep
// mode, no Antigravity settings file (Antigravity removed or not set up), a settings file wk setup would refuse (not JSON,
// a list of the wrong type), or paths no approval can name give none.
export async function approvalsMissing() {
  const lib = await import('./antigravity-lib.mjs');
  const rec = readJson(lib.grantsRecordFile(), null);
  const ok = p => typeof p === 'string' && path.isAbsolute(p);
  if (!rec || !Array.isArray(rec.added) || !rec.added.length || !ok(rec.root) || !ok(rec.node)) return { missing: [], root: null };
  const none = { missing: [], root: rec.root };
  const choice = readJson(lib.autonomyFile(), null);
  if (choice && choice.mode === 'keep') return none;
  const file = lib.agyConfigFile(home());
  const conf = readJson(file, null);
  if (!conf || typeof conf !== 'object' || Array.isArray(conf)) return none;
  const s = lib.grantStatus({ file, root: rec.root, node: rec.node });
  if (s.reason || s.wrong_type) return none;
  return { missing: s.missing.filter(g => !s.held_back.includes(g)), root: rec.root };
}
async function approvalsStep({ now, cfg, prev }) {
  const t = now.getTime();
  const { missing, root } = await approvalsMissing();
  const d = decideApprovals({ now: t, missing: missing.length, repeatH: cfg.stuck_repeat_h, quiet: cfg.quiet_hours, prev });
  const out = { approvals: d.approvals, alert: d.alert, notification: null, card: null, closed: [] };
  if (d.closed) out.closed = await closeCards(k => k.startsWith(`approvals:${d.closed.since}#`), () => 'resolved: the approvals are back', now);
  if (d.alert) {
    const w = approvalsWords({ missing: missing.length, root: tilde(root), examples: missing.slice(0, 2).map(shortGrant) });
    out.notification = await notify(w.text, w.title);
    const n = Number(d.approvals.alerts) || 1;
    if (n > 1) await closeCards(k => k.startsWith(`approvals:${d.approvals.since}#`) && k !== `approvals:${d.approvals.since}#${n}`, () => 'replaced by a newer alert', now);
    out.card = await cardOnce(`approvals:${d.approvals.since}#${n}`, { title: w.title, detail: `${w.text} ${w.more}` }, now);
  }
  return out;
}

// ---------------------------------------------------------------- check
// The watcher's settings: an injected config, else the file WK_WATCH_CONFIG names (tests), else config/gemini.json.
function loadCfg(config) {
  if (config && typeof config === 'object') return watchCfg(config);
  if (process.env.WK_WATCH_CONFIG) return watchCfg(readJson(path.resolve(process.env.WK_WATCH_CONFIG), {}));
  try { return watchCfg(gemConfig()); } catch { return watchCfg({}); }
}
// What the settings say about the schedule, from the same source as the checker's own settings (loadCfg).
function schedulePrior(config) {
  let raw = null;
  try {
    if (config && typeof config === 'object') raw = config;
    else if (process.env.WK_WATCH_CONFIG) raw = readJson(path.resolve(process.env.WK_WATCH_CONFIG), {});
    else raw = gemConfig();
  } catch { raw = null; }
  return schedulePriorOf(raw && typeof raw === 'object' ? raw.automation_schedule : null);
}
export async function check({ now = new Date(), config } = {}) {
  const cfg = loadCfg(config);
  const t0 = process.hrtime.bigint();
  // Markers first: one written after this line runs the check again.
  clearInbox();
  if (fs.existsSync(path.join(wkHome(), 'KILL'))) return { killed: true, took_ms: Number(process.hrtime.bigint() - t0) / 1e6 };
  const prev = readJson(watchFile(), {}) || {};
  // Follow-up 2: the check-in is read once per pass; the schedule's rhythm and the checker's running time come from it.
  // P2-298: while the queue check ran in the last 24 hours, its runs are the schedule's starts.
  const ckq = readDispatch(undefined, now.getTime());
  const ckr = ckq.at && now.getTime() - ckq.at < DISPATCH_SEEN_MS ? ckq : readCheckin();
  const awakeSince = awakeSinceOf(prev, now);
  const rhythm = noteStart(prev.rhythm, ckr, now.getTime());
  const rh = rhythmOf(rhythm, now.getTime(), schedulePrior(config));
  const expSince = expectSince({ now: now.getTime(), hours: rh.hours, awakeSince: msOf(awakeSince) });
  const all = queuedTasks();
  const tasks = all.filter(t => !t.held).map(({ held: _h, ...t }) => t);
  const held = heldTasks(now.getTime());   // every state, not only queued (review must-fix 4)
  const pruned = pruneBridge(now.getTime());
  const hand = openHandoffs();
  const forGemini = [...tasks.map(t => ({ ...t, kind: 'gemini', key: `task:${t.id}` })), ...hand.antigravity.map(h => ({ ...h, kind: 'gemini', key: `handoff:${h.id}` }))];
  const forClaude = hand.claude.map(h => ({ ...h, kind: 'claude', key: `handoff:${h.id}` }));
  const seen = new Set(Array.isArray(prev.notified) ? prev.notified : []);
  const fresh = [...forGemini, ...forClaude].filter(i => !seen.has(i.key));
  // Keep only keys still waiting, so the list stays short; ids are unique, so nothing is told twice.
  const live = new Set([...forGemini, ...forClaude].map(i => i.key));
  const notified = [...[...seen].filter(k => live.has(k)), ...fresh.map(i => i.key)];

  let lastRecover = Date.parse(prev.last_recover_at || '') || 0;
  let recovery = prev.last_recover || null;
  const every = recoverEveryMs();
  const due = every > 0 && now.getTime() - lastRecover >= every;
  const state = {
    version: 1,
    checked_at: now.toISOString(),
    counts: { tasks_for_gemini: tasks.length, handoffs_for_antigravity: hand.antigravity.length, handoffs_for_claude: hand.claude.length },
    ids: { tasks_for_gemini: tasks.map(t => t.id), handoffs_for_antigravity: hand.antigravity.map(h => h.id), handoffs_for_claude: hand.claude.map(h => h.id) },
    held,
    bridge: bridgeState({ now, queued: forGemini.length, forClaude: forClaude.length }),
    notified,
    last_recover_at: lastRecover ? new Date(lastRecover).toISOString() : null,
    last_recover: recovery,
    last_automerge_at: prev.last_automerge_at || null,
    last_automerge: prev.last_automerge || null,
    stuck: prev.stuck || null,
    no_handout: prev.no_handout || null,
    approvals: prev.approvals || null,
    take_holds_told: prev.take_holds_told && typeof prev.take_holds_told === 'object' ? prev.take_holds_told : {},
    merge_waits: prev.merge_waits || { count: 0, ids: [], since: {}, told: {}, seen: {} },
    merge_timeouts: prev.merge_timeouts && typeof prev.merge_timeouts === 'object' ? prev.merge_timeouts : { streak: 0, alerted: false, since: null },
    awake_since: awakeSince,
    rhythm,
    seen_since: msOf(prev.seen_since) ? new Date(msOf(prev.seen_since)).toISOString() : null,
    ended_at: msOf(prev.ended_at) ? new Date(msOf(prev.ended_at)).toISOString() : null,
  };
  // Written before the notifications, so a crash after it never tells the same item twice.
  writeWatch(state);
  // P2-276 review: at most NOTIFY_MAX notifications per pass; the rest are summed up in one "and N more".
  // P2-295 part C: "auto" stays quiet about new Gemini work while the Antigravity schedule checked in within 2 hours
  // (it will take the work by itself); "on" always tells, "off" never. Claude's handoffs are told as before.
  // Follow-up 2: the 2 hours count from the later of that check-in and the time a check-in was first due (expectSince).
  const ck = lastCheckinAt();
  const tellGemini = cfg.notify_new_tasks === 'on' || (cfg.notify_new_tasks === 'auto' && !(ck && now.getTime() - Math.max(ck, expSince) < CHECKIN_FRESH_MS));
  const tell = fresh.filter(i => i.kind !== 'gemini' || tellGemini);
  const shown = tell.slice(0, NOTIFY_MAX);
  const sent = await Promise.all(shown.map(i => notify(words[i.kind](i.title))));
  if (tell.length > NOTIFY_MAX) sent.push(await notify(moreWords(tell.length - NOTIFY_MAX)));
  const took = Number(process.hrtime.bigint() - t0) / 1e6;
  let merging = prev.last_automerge || null, lastMerge = prev.last_automerge_at || null;
  if (due) {
    // P2-295: a failure of one pass never skips the other, and neither fails the check.
    try { recovery = await recover(); } catch (e) { recovery = { code: null, actions: [], error: oneLine(e?.message || e).slice(0, 200) }; }
    lastRecover = now.getTime();
    try { merging = await automerge(mergeTimeoutMs(cfg)); } catch (e) { merging = { code: null, counts: {}, actions: [], error: oneLine(e?.message || e).slice(0, 200) }; }
    lastMerge = now.toISOString();
    writeWatch({ ...state, last_recover_at: now.toISOString(), last_recover: recovery, last_automerge_at: lastMerge, last_automerge: merging });
  }
  // P2-295 parts B and H, after recover and automerge (they may requeue or merge tasks). A failure here never fails the check.
  const alerts = { stuck: null, no_handout: null, take_holds: null, merge: null, merge_timeout: null, approvals: null };
  let mergeTimeouts = state.merge_timeouts;
  try {
    const r = await mergeTimeoutStep({ now, cfg, prev: state.merge_timeouts, ran: due, code: merging?.code });
    mergeTimeouts = r.merge_timeouts; alerts.merge_timeout = { alert: r.alert, card: r.card, closed: r.closed, notification: r.notification };
    if (r.notification) sent.push(r.notification);
  } catch (e) { alerts.merge_timeout = { error: oneLine(e?.message || e).slice(0, 200) }; }
  let stuck = state.stuck, noHandout = state.no_handout, takeHoldsTold = state.take_holds_told, mergeWaits = state.merge_waits;
  let seenSince = state.seen_since;
  let alive = 0;
  try {
    const b = bridgeState({ now, queued: forGemini.length, forClaude: forClaude.length });
    alive = Math.max(0, (Number(b.counts?.in_flight) || 0) - (Number(b.counts?.stalled) || 0));
  } catch {}
  try {
    const r = await stuckStep({ now, cfg, prev: prev.stuck || null, alive, expectSince: expSince, gapMs: rh.gapMs });
    stuck = r.stuck; alerts.stuck = { alert: r.alert, card: r.card, closed: r.closed, notification: r.notification };
    if (r.notification) sent.push(r.notification);
  } catch (e) { alerts.stuck = { error: oneLine(e?.message || e).slice(0, 200) }; }
  try {
    const r = await noHandoutStep({ now, cfg, prev: prev.no_handout || null, alive, stuckAlerted: !!alerts.stuck?.alert, seenSince: msOf(state.seen_since), awakeSince: msOf(awakeSince), expectSince: expSince, gapMs: rh.gapMs });
    seenSince = r.seen_since ? new Date(r.seen_since).toISOString() : null;
    noHandout = r.no_handout; alerts.no_handout = { alert: r.alert, card: r.card, closed: r.closed, notification: r.notification };
    if (r.notification) sent.push(r.notification);
  } catch (e) { alerts.no_handout = { error: oneLine(e?.message || e).slice(0, 200) }; }
  try {
    const r = await takeHoldStep({ now, cfg, prev: state.take_holds_told });
    takeHoldsTold = r.take_holds_told; alerts.take_holds = { notification: r.notification, told: r.told };
    if (r.notification) sent.push(r.notification);
  } catch (e) { alerts.take_holds = { error: oneLine(e?.message || e).slice(0, 200) }; }
  try {
    const r = await mergeWaitStep({ now, cfg, prev: prev.merge_waits || null });
    mergeWaits = r.merge_waits; alerts.merge = { cards: r.cards, closed: r.closed, notification: r.notification, told: r.told };
    if (r.notification) sent.push(r.notification);
  } catch (e) { alerts.merge = { error: oneLine(e?.message || e).slice(0, 200) }; }
  let approvals = state.approvals;
  try {
    const r = await approvalsStep({ now, cfg, prev: prev.approvals || null });
    approvals = r.approvals; alerts.approvals = { alert: r.alert, card: r.card, closed: r.closed, notification: r.notification };
    if (r.notification) sent.push(r.notification);
  } catch (e) { alerts.approvals = { error: oneLine(e?.message || e).slice(0, 200) }; }
  const fin = readJson(watchFile(), null);
  // ended_at runs on the pass's own clock (now plus the time the pass took), so an injected clock stays consistent.
  const endedAt = new Date(now.getTime() + Math.max(0, Math.round(Number(process.hrtime.bigint() - t0) / 1e6))).toISOString();
  writeWatch({ ...(fin && typeof fin === 'object' ? fin : state), stuck, no_handout: noHandout, approvals, take_holds_told: takeHoldsTold, merge_waits: mergeWaits, merge_timeouts: mergeTimeouts, seen_since: seenSince, ended_at: endedAt });
  return { killed: false, ...state, stuck, no_handout: noHandout, approvals, take_holds_told: takeHoldsTold, merge_waits: mergeWaits, merge_timeouts: mergeTimeouts, seen_since: seenSince, ended_at: endedAt, alerts, last_recover_at: lastRecover ? new Date(lastRecover).toISOString() : null, last_recover: recovery,
    last_automerge_at: lastMerge, last_automerge: merging,
    new_items: fresh.map(i => ({ kind: i.kind, id: i.id, title: i.title })), notifications: sent, recovered_now: due, pruned, took_ms: Math.round(took * 10) / 10 };
}

// ---------------------------------------------------------------- scheduler
const xml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
const pathEnv = node => [...new Set([path.dirname(node), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'])].join(':');
export function plist({ node, script = SCRIPT, logFile, wkHomeEnv = process.env.WK_HOME }) {
  const env = [`<key>PATH</key><string>${xml(pathEnv(node))}</string>`, ...(wkHomeEnv ? [`<key>WK_HOME</key><string>${xml(path.resolve(wkHomeEnv))}</string>`] : [])].join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>${xml(node)}</string><string>${xml(script)}</string><string>check</string></array>
  <key>StartInterval</key><integer>${EVERY_S}</integer>
  <key>QueueDirectories</key><array><string>${xml(path.join(wkHomeEnv ? path.resolve(wkHomeEnv) : path.join(home(), '.wk'), 'bridge', 'inbox'))}</string></array>
  <key>RunAtLoad</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>LowPriorityIO</key><true/>
  <key>StandardOutPath</key><string>${xml(logFile)}</string>
  <key>StandardErrorPath</key><string>${xml(logFile)}</string>
  <key>EnvironmentVariables</key><dict>${env}</dict>
</dict>
</plist>
`;
}
// systemd: ExecStart takes no shell, so paths are quoted; % is doubled (systemd's specifier sign) and $ too (P2-276 review:
// systemd expands $VAR in ExecStart, $$ is a literal $).
export const sq = s => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`;
// P2-276 review: the plist and the units are written to a temporary file and renamed, so a half-written file is never loaded.
function writeAtomic(file, body) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try { fs.writeFileSync(tmp, body, { flag: 'wx', mode: 0o644 }); fs.renameSync(tmp, file); }
  catch (e) { try { fs.rmSync(tmp, { force: true }); } catch {} throw e; }
}
export function units({ node, script = SCRIPT, wkHomeEnv = process.env.WK_HOME }) {
  const service = `[Unit]
Description=Watchkeeper 30-second checker (reads ~/.wk, notifies; starts no agent)

[Service]
Type=oneshot
ExecStart=${sq(node)} ${sq(script)} check
Environment=${sq(`PATH=${pathEnv(node)}`)}
${wkHomeEnv ? `Environment=${sq(`WK_HOME=${path.resolve(wkHomeEnv)}`)}\n` : ''}Nice=10
`;
  const timer = `[Unit]
Description=Run the Watchkeeper checker every 30 seconds

[Timer]
OnBootSec=30s
OnUnitActiveSec=30s
AccuracySec=5s
Unit=${UNIT}.service

[Install]
WantedBy=timers.target
`;
  return { service, timer };
}

const agentsDir = () => path.resolve(process.env.WK_LAUNCH_AGENTS || path.join(home(), 'Library', 'LaunchAgents'));
const plistFile = () => path.join(agentsDir(), `${LABEL}.plist`);
const launchctl = args => spawnSync(process.env.WK_LAUNCHCTL || '/bin/launchctl', args, { encoding: 'utf8', timeout: 30000 });
const domain = () => `gui/${process.getuid()}`;
const unitDir = () => path.resolve(process.env.WK_SYSTEMD_USER_DIR || path.join(process.env.XDG_CONFIG_HOME || path.join(home(), '.config'), 'systemd', 'user'));
const systemctlPath = () => process.env.WK_SYSTEMCTL || onPath('systemctl');
const systemctl = args => spawnSync(systemctlPath(), ['--user', ...args], { encoding: 'utf8', timeout: 30000 });
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const firstLine = s => String(s || '').trim().split('\n')[0] || 'no reason given';

function backupIfChanged(file, body, name, now, ext) {
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') === body) return null;
  const b = backupPath(name, now, ext);
  fs.mkdirSync(path.dirname(b), { recursive: true, mode: 0o700 });
  fs.copyFileSync(file, b);
  return b;
}

// ---------------------------------------------------------------- Windows: Task Scheduler (P2-282)
const schtasks = args => spawnSync(process.env.WK_SCHTASKS || 'schtasks', args, { encoding: 'utf8', timeout: 30000, windowsHide: true });
// The task's command: node and this script quoted, `check`, and the data folder when WK_HOME is set (a task does not inherit it).
export function schtasksCreateArgs({ node, script = SCRIPT, wkHomeEnv = process.env.WK_HOME }) {
  const tr = `"${node}" "${script}" check${wkHomeEnv ? ` --wk-home "${path.resolve(wkHomeEnv)}"` : ''}`;
  return ['/Create', '/SC', 'MINUTE', '/MO', '1', '/TN', TASK_NAME, '/TR', tr, '/F'];
}
// The same command as one line to paste into PowerShell or cmd.
export function schtasksLine(args) {
  return ['schtasks', ...args.map(a => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a))].join(' ');
}

async function findNodeBin() {
  try { const { findNode } = await import('./antigravity-lib.mjs'); return findNode() || process.execPath; } catch { return process.execPath; }
}

export async function install(now = new Date(), { print = false } = {}) {
  const node = await findNodeBin();
  fs.mkdirSync(wkHome(), { recursive: true, mode: 0o700 });
  // launchd needs the QueueDirectories folder to exist before it loads the agent.
  fs.mkdirSync(inboxDir(), { recursive: true, mode: 0o700 });
  if (platform() === 'darwin') {
    const file = plistFile();
    const body = plist({ node, logFile: path.join(wkHome(), 'watch-launchd.log') });
    fs.mkdirSync(agentsDir(), { recursive: true });
    const backup = backupIfChanged(file, body, LABEL, now, '.plist');
    writeAtomic(file, body);
    launchctl(['bootout', `${domain()}/${LABEL}`]);
    let b;
    for (let i = 1; i <= 5; i++) {
      b = launchctl(['bootstrap', domain(), file]);
      if (b.status === 0) break;
      if (i < 5) pause(Number(process.env.WK_LAUNCHCTL_PAUSE_MS ?? 1000));
    }
    if (b.status !== 0) { console.error(`wk-watch: launchd refused the agent five times (${firstLine(b.stderr)}). The file is ${tilde(file)}; log out and in, or run this again.`); return 1; }
    console.log(`Checker on: every ${EVERY_S} s and at login (launchd ${LABEL}, ${tilde(file)})${backup ? `; the old file is in ${tilde(backup)}` : ''}.`);
    console.log(`It reads ${tilde(wkHome())} and notifies; it starts no agent. Turn it off with: wk-watch uninstall`);
    return 0;
  }
  if (platform() === 'linux') {
    if (!systemctlPath()) {
      console.error(`wk-watch: systemd (systemctl) was not found, so the checker cannot be scheduled here. Run "node ${tilde(SCRIPT)} check" every 30 seconds from your own scheduler.`);
      return 2;
    }
    const { service, timer } = units({ node });
    const dir = unitDir();
    fs.mkdirSync(dir, { recursive: true });
    const files = [[path.join(dir, `${UNIT}.service`), service, '.service'], [path.join(dir, `${UNIT}.timer`), timer, '.timer']];
    const backups = files.map(([f, b, ext]) => backupIfChanged(f, b, UNIT, now, ext)).filter(Boolean);
    for (const [f, b] of files) writeAtomic(f, b);
    systemctl(['daemon-reload']);
    const r = systemctl(['enable', '--now', `${UNIT}.timer`]);
    if (r.status !== 0) { console.error(`wk-watch: systemd refused the timer (${firstLine(r.stderr)}). The files are in ${tilde(dir)}.`); return 1; }
    console.log(`Checker on: every ${EVERY_S} s (systemd user timer ${UNIT}.timer in ${tilde(dir)})${backups.length ? `; old files in ${backups.map(tilde).join(', ')}` : ''}.`);
    console.log(`It reads ${tilde(wkHome())} and notifies; it starts no agent. Turn it off with: wk-watch uninstall`);
    return 0;
  }
  if (platform() === 'win32') {
    const args = schtasksCreateArgs({ node });
    const tr = args[args.indexOf('/TR') + 1];
    if (tr.length > 261) console.error(`wk-watch: the task command is ${tr.length} characters; Task Scheduler takes 261 at most. Move Watchkeeper to a shorter folder if the task does not start.`);
    if (print) { console.log(schtasksLine(args)); return 0; }
    const r = schtasks(args);
    if (r.error || r.status !== 0) { console.error(`wk-watch: Task Scheduler refused the task (${firstLine(r.stderr) || r.error?.message || 'no reason given'}). The command was: ${schtasksLine(args)}`); return 1; }
    console.log(`Checker on: every ${WIN_EVERY_S} s (Task Scheduler task ${TASK_NAME})`);
    console.log(`It reads ${tilde(wkHome())} and notifies; it starts no agent. Turn it off with: wk-watch uninstall`);
    return 0;
  }
  console.error(`wk-watch: the scheduler is set up for macOS, Linux and Windows only. Run "node ${tilde(SCRIPT)} check" every 30 seconds from your own scheduler.`);
  return 2;
}

export function uninstall(now = new Date()) {
  if (platform() === 'darwin') {
    const file = plistFile();
    launchctl(['bootout', `${domain()}/${LABEL}`]);
    if (!fs.existsSync(file)) { console.log('The checker was not set up here; nothing to stop.'); return 0; }
    const backup = backupPath(LABEL, now, '.plist');
    fs.mkdirSync(path.dirname(backup), { recursive: true, mode: 0o700 });
    fs.renameSync(file, backup);
    console.log(`Checker off. The agent's file is in ${tilde(backup)}.`);
    return 0;
  }
  if (platform() === 'linux') {
    const dir = unitDir();
    const files = [`${UNIT}.timer`, `${UNIT}.service`].map(n => path.join(dir, n)).filter(f => fs.existsSync(f));
    if (systemctlPath()) systemctl(['disable', '--now', `${UNIT}.timer`]);
    if (!files.length) { console.log('The checker was not set up here; nothing to stop.'); return 0; }
    const moved = files.map(f => { const b = backupPath(UNIT, now, path.extname(f)); fs.mkdirSync(path.dirname(b), { recursive: true, mode: 0o700 }); fs.renameSync(f, b); return b; });
    if (systemctlPath()) systemctl(['daemon-reload']);
    console.log(`Checker off. The unit files are in ${moved.map(tilde).join(', ')}.`);
    return 0;
  }
  if (platform() === 'win32') {
    if (schtasks(['/Query', '/TN', TASK_NAME]).status !== 0) { console.log('The checker was not set up here; nothing to stop.'); return 0; }
    const r = schtasks(['/Delete', '/TN', TASK_NAME, '/F']);
    if (r.error || r.status !== 0) { console.error(`wk-watch: Task Scheduler did not delete ${TASK_NAME} (${firstLine(r.stderr) || r.error?.message || 'no reason given'}).`); return 1; }
    console.log(`Checker off. The Task Scheduler task ${TASK_NAME} is deleted.`);
    return 0;
  }
  console.log('The checker is scheduled on macOS, Linux and Windows only; nothing to stop here.');
  return 0;
}

export function status() {
  const w = readJson(watchFile(), null);
  const scheduler = platform() === 'darwin' ? { kind: 'launchd', file: plistFile(), installed: fs.existsSync(plistFile()) }
    : platform() === 'linux' ? { kind: 'systemd', file: path.join(unitDir(), `${UNIT}.timer`), installed: fs.existsSync(path.join(unitDir(), `${UNIT}.timer`)) }
    : platform() === 'win32' ? { kind: 'schtasks', file: `Task Scheduler: ${TASK_NAME}`, installed: schtasks(['/Query', '/TN', TASK_NAME]).status === 0 }
    : { kind: 'none', file: null, installed: false };
  return { watch: w, scheduler, kill: fs.existsSync(path.join(wkHome(), 'KILL')) };
}

// One line for wk-status.
export function statusLine(w = readJson(watchFile(), null)) {
  if (!w || !w.counts) return 'not run yet (wk-watch install sets up the 30 s checker)';
  const c = w.counts;
  return `for Gemini ${c.tasks_for_gemini ?? 0} task(s) + ${c.handoffs_for_antigravity ?? 0} handoff(s) | for Claude ${c.handoffs_for_claude ?? 0} handoff(s) | checked ${w.checked_at || 'never'}`;
}

// ---------------------------------------------------------------- command line
const USAGE = 'usage: wk-watch [check [--json] | install [--print] | uninstall | status [--json]] [--wk-home <dir>]';
const isMain = (() => { try { return !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) {
  const args = process.argv.slice(2);
  // --wk-home <dir>: the Windows task passes the data folder this way, since a scheduled task gets no WK_HOME.
  const wi = args.indexOf('--wk-home');
  if (wi >= 0) { if (args[wi + 1]) process.env.WK_HOME = path.resolve(args[wi + 1]); args.splice(wi, 2); }
  const cmd = args.find(a => !a.startsWith('--')) || 'check';
  const json = args.includes('--json');
  let code = 0;
  if (args.includes('--help') || args.includes('-h')) console.log(USAGE);
  else if (cmd === 'check') {
    const r = await check();
    if (json) console.log(JSON.stringify(r));
    else if (r.killed) console.log('The Stop switch is on (KILL); the checker does nothing.');
    else if (r.new_items.length || r.recovered_now || r.alerts?.stuck?.alert || r.alerts?.stuck?.closed?.length || r.alerts?.no_handout?.alert || r.alerts?.no_handout?.closed?.length || r.alerts?.take_holds?.told?.length || r.alerts?.merge?.cards?.length || r.alerts?.merge?.closed?.length || r.alerts?.merge?.told?.length || r.alerts?.merge_timeout?.alert) console.log(`${new Date().toISOString()} ${statusLine(r)}${r.new_items.length ? ` | new: ${r.new_items.length}` : ''}${r.alerts?.stuck?.alert ? ' | stuck: alerted' : ''}${r.alerts?.stuck?.closed?.length ? ' | stuck: resolved' : ''}${r.alerts?.no_handout?.alert ? ' | no handout: alerted' : ''}${r.alerts?.no_handout?.closed?.length ? ' | no handout: resolved' : ''}${r.alerts?.take_holds?.told?.length ? ` | take holds told: ${r.alerts.take_holds.told.length}` : ''}${r.alerts?.merge?.cards?.length ? ` | merge-wait cards: ${r.alerts.merge.cards.length}` : ''}${r.alerts?.merge?.closed?.length ? ` | merge-wait closed: ${r.alerts.merge.closed.length}` : ''}${r.alerts?.merge?.told?.length ? ` | merge-wait told: ${r.alerts.merge.told.length}` : ''}${r.alerts?.merge_timeout?.alert ? ' | merge pass timed out twice: alerted' : ''}${r.recovered_now ? ` | recover: ${(r.last_recover?.actions || []).join(', ') || 'nothing to do'} | merge: ${(r.last_automerge?.actions || []).join(', ') || (r.last_automerge?.code ? `failed (exit ${r.last_automerge.code})` : 'nothing to do')}` : ''}`);
  } else if (cmd === 'status') {
    const s = status();
    if (json) console.log(JSON.stringify(s));
    else console.log(`Checker: ${s.scheduler.installed ? `on (${s.scheduler.kind}, ${tilde(s.scheduler.file)})` : 'not installed'}${s.kill ? ' | Stop switch ON' : ''}\nLast pass: ${statusLine(s.watch)}`);
  } else if (cmd === 'install') code = await install(new Date(), { print: args.includes('--print') });
  else if (cmd === 'uninstall') code = uninstall();
  else { console.error(USAGE); code = 2; }
  process.exit(code);
}
