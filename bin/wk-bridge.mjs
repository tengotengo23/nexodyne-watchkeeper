#!/usr/bin/env node
// wk-bridge: the task Bridge between Claude Code and Gemini in Antigravity (P2-277).
// It moves nothing by itself and starts no agent. It tells each side, as soon as the allowed routes permit, that work waits:
//   status [--json]                      what waits for each side, the routes, the switch
//   wait --for claude|gemini [--max M]   sleep on file events (no model turns) until something waits for that side; print one
//                                        JSON line {kind,id,title,repo} and exit 0; exit 2 on the kill switch or `off`; 1 at --max
//   on | off                             Bridge on or off (marker ~/.wk/bridge/off); the kill switch (~/.wk/KILL) beats both
//   crossings [--json]                   the last 20 crossings (~/.wk/bridge/crossings.jsonl)
//   gemini-chain off|status           the Gemini chain (3.6.0, off by default; marker ~/.wk/bridge/gemini-chain-on):
//                                        Antigravity's Stop hook offers the next queued task with the owner's Desk rules,
//                                        at most chain_cap_per_hour (config/gemini.json, 12 by default; 0 = no cap) an
//                                        hour per conversation and max_tasks_per_day (0 by default = no daily cap) a day;
//                                        the user's own decision (P2-295)
//   open --task <id> | --handoff <ws> [--json]
//                                        Claude side: print the exact command for a terminal in the repo; Antigravity side:
//                                        `open -a Antigravity <repo>` and `/wk-take-task` on the clipboard. Never types into an app.
//   desk [--json|--brief] [--project <dir>]
//                                        Claude's desk (P2-295): Gemini work to review, failed, merged by Watchkeeper (undo
//                                        with wk-task undo) and waiting to be merged over 30 minutes, within desk_days;
//                                        --brief is one line or nothing. `wait --for claude` also wakes on a new desk item.
//   desk ack <id>|--all [--project <dir>] the only write: marks items seen (~/.wk/bridge/desk-ack.json, kept 30 days)
//   share [--json]                       how the work was handed out in the last 7 days (P2-295): tasks Gemini took against
//                                        Claude's own helpers that write, and Gemini's share (the owner's aim: 50 to 70%)
//   lines [--project <dir>] [--json]     at most three lines for the start of a Claude tab: the desk, the share, the notes
//                                        desk of that project; nothing when there is nothing to say. Read-only, exit 0.
//   helper-start                         a SubagentStart hook pipes its JSON in: one line {at, type} is added to
//                                        ~/.wk/bridge/claude-helpers.jsonl (the share counts them). Prints nothing, exit 0.
// The old phone-control subcommands moved to wk-remote (3.3.0) and answer "moved to wk-remote" with exit 2.
// Nothing here starts agy, claude or gemini, and nothing reads their logins.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
export const wkHome = () => path.resolve(process.env.WK_HOME || path.join(os.homedir(), '.wk'));
export const bridgeDir = () => path.join(wkHome(), 'bridge');
export const crossingsFile = () => path.join(bridgeDir(), 'crossings.jsonl');
export const inboxDir = () => path.join(bridgeDir(), 'inbox');
export const claimsDir = () => path.join(bridgeDir(), 'claims');
export const chainsDir = () => path.join(bridgeDir(), 'chains');
export const offFile = () => path.join(bridgeDir(), 'off');
export const geminiChainFile = () => path.join(bridgeDir(), 'gemini-chain-on');
export const waitPidFile = side => path.join(bridgeDir(), `wait-${side}.pid`);
export const killed = () => fs.existsSync(path.join(wkHome(), 'KILL'));
export const isOn = () => !fs.existsSync(offFile());
export const geminiChainOn = () => fs.existsSync(geminiChainFile());
export const MAX_CROSSINGS = 2000;
export const CLAIM_TTL_MS = 15 * 60 * 1000;
export const CHAIN_CAP = 12;           // the default of chain_cap_per_hour: chained tasks an hour per session (P2-295; was 3)
// config/gemini.json, read the same way core/hook_bus.py reads it (P2-295). Any read error = {} = the defaults.
export function gemConfig() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(path.dirname(SELF), '..', 'config', 'gemini.json'), 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch { return {}; }
}
const intIn = (v, lo, hi, d) => (Number.isInteger(v) && v >= lo && v <= hi ? v : d);
// chain_cap_per_hour: an integer 0 to 1000, else 12; 0 = no cap. hook_bus._bridge_chain_cap() applies the same rule.
export const chainCapOf = cfg => intIn(cfg && cfg.chain_cap_per_hour, 0, 1000, CHAIN_CAP);
export const chainCap = () => chainCapOf(gemConfig());
// max_tasks_per_day as gemini-lib reads it (P2-295 part G): 0 = no cap; 1 to 1000 = that cap; anything else = 0.
export const dayCapOf = cfg => intIn(cfg && cfg.max_tasks_per_day, 0, 1000, 0);
export function geminiDayCap() { return dayCapOf(gemConfig()); }
// "No cap" (0) is never reached.
export const capReached = (n, cap) => cap > 0 && n >= cap;
const TASK_ID = /^\d{8}-\d{6}-[a-z0-9-]{1,40}$/;
const PHONE = ['config', 'setup', 'run', 'trust', 'reject', 'keys', 'enable', 'disable', 'login', 'install', 'uninstall'];

const oneLine = s => String(s ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
const short = (s, n = 120) => { const t = oneLine(s) || 'untitled'; return t.length > n ? t.slice(0, n - 1) + '…' : t; };
function readJson(file, dflt) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return dflt; } }
function mkdirPrivate(d) { fs.mkdirSync(d, { recursive: true, mode: 0o700 }); return d; }

// ---------------------------------------------------------------- crossings
// One line per crossing: {at, kind, id, from, to, event, title}. Never throws: a log must not break the work it logs.
export function touchInbox(home = wkHome()) {
  try {
    const inbox = mkdirPrivate(path.join(home, 'bridge', 'inbox'));
    fs.writeFileSync(path.join(inbox, `${Date.now()}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`), '', { mode: 0o600 });
  } catch {}
}
export function recordCrossing({ kind = 'task', id = '', from = '', to = '', event = '', title = '' } = {}, now = new Date(), home = wkHome()) {
  try {
    mkdirPrivate(path.join(home, 'bridge'));
    const f = path.join(home, 'bridge', 'crossings.jsonl');
    const line = JSON.stringify({ at: now.toISOString(), kind: oneLine(kind), id: oneLine(id), from: oneLine(from), to: oneLine(to), event: oneLine(event), title: short(title) }) + '\n';
    fs.appendFileSync(f, line, { mode: 0o600 });
    try { fs.chmodSync(f, 0o600); } catch {}
    const text = fs.readFileSync(f, 'utf8');
    const lines = text.split('\n').filter(Boolean);
    if (lines.length > MAX_CROSSINGS) {
      const tmp = `${f}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, lines.slice(-MAX_CROSSINGS).join('\n') + '\n', { mode: 0o600 });
      fs.renameSync(tmp, f);
    }
  } catch {}
  touchInbox(home);
}
export function readCrossings(n = 20) {
  let lines = [];
  try { lines = fs.readFileSync(crossingsFile(), 'utf8').split('\n').filter(Boolean); } catch { return []; }
  const out = [];
  for (const l of lines.slice(-n)) { try { out.push(JSON.parse(l)); } catch {} }
  return out;
}

// Offers the Gemini chain made in the last hour (route G3, written by core/hook_bus.py).
export function offered1h(now = Date.now()) {
  return readCrossings(MAX_CROSSINGS).filter(c => c && (c.route === 'G3' || (c.event === 'offered' && c.to === 'gemini'))
    && now - Date.parse(c.at || '') <= 3600 * 1000 && now - Date.parse(c.at || '') >= 0).length;
}

// ---------------------------------------------------------------- what waits
function tasks() {
  const dir = path.join(wkHome(), 'tasks');
  let names = []; try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const id of names) {
    if (!TASK_ID.test(id)) continue;
    const m = readJson(path.join(dir, id, 'meta.json'), null);
    if (m && m.id === id) out.push(m);
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}
export function holdOf(id, now = Date.now()) {
  const h = readJson(path.join(wkHome(), 'tasks', id, 'hold'), null);
  if (!h || typeof h !== 'object') return null;
  if (h.until && Date.parse(h.until) <= now) return null;   // an expired hold counts as released
  return h;
}
// Held task ids over every task state (queued, taken, done...): a held taken task is the case a hold exists for.
export function heldTasks(now = Date.now()) { return tasks().filter(m => holdOf(m.id, now)).map(m => m.id); }
// Upkeep (review should-fix 2): claims and their tombstones older than a day, chain files with no stamp in the last hour.
export const PRUNE_CLAIM_MS = 24 * 3600 * 1000;
export function pruneBridge(now = Date.now(), home = wkHome()) {
  const out = { claims: 0, chains: 0 };
  const cdir = path.join(home, 'bridge', 'claims');
  let names = []; try { names = fs.readdirSync(cdir); } catch {}
  for (const n of names) {
    const f = path.join(cdir, n);
    const limit = n.endsWith('.steal') ? 3600 * 1000 : PRUNE_CLAIM_MS;   // a steal lock lives milliseconds; one an hour old is a crash's
    try { if (now - fs.statSync(f).mtimeMs > limit) { fs.rmSync(f, { force: true }); out.claims++; } } catch {}
  }
  const hdir = path.join(home, 'bridge', 'chains');
  names = []; try { names = fs.readdirSync(hdir); } catch {}
  for (const n of names) {
    const f = path.join(hdir, n);
    try {
      if (n.endsWith('.json')) {
        const at = readJson(f, {})?.at;
        const live = Array.isArray(at) && at.some(t => typeof t === 'number' && now / 1000 - t < 3600);
        if (!live) { fs.rmSync(f, { force: true }); out.chains++; }
      } else if (n.endsWith('.json.lock') && now - fs.statSync(f).mtimeMs > 3600 * 1000 && !fs.existsSync(f.slice(0, -5))) {
        fs.rmSync(f, { force: true });
      }
    } catch {}
  }
  return out;
}
function handoffs() {
  const raw = readJson(path.join(wkHome(), 'shared-workspace.json'), null);
  const ws = raw && raw.workspaces && typeof raw.workspaces === 'object' ? raw.workspaces : {};
  const out = [];
  for (const [key, e] of Object.entries(ws)) {
    if (!e || typeof e !== 'object' || e.consumed_by) continue;
    const to = String(e.to_engine || '').toLowerCase();
    const side = to === 'claude' ? 'claude' : (to === 'antigravity' || to === 'gemini') ? 'gemini' : null;
    if (!side) continue;
    const repo = oneLine(e.workspace || key);
    out.push({ side, kind: 'handoff', id: `${repo}@${oneLine(e.updated_at || '')}`, title: short(e.title), repo, from: oneLine(e.from_engine), at: e.updated_at || null, task_id: e.task_id || null });
  }
  return out;
}
// Claude: unread handoffs addressed to Claude. Gemini: queued tasks that are not held, then unread handoffs to Antigravity.
export function waitingFor(side, now = Date.now()) {
  const hs = handoffs().filter(h => h.side === side).map(({ side: _s, ...h }) => h);
  if (side !== 'gemini') return hs;
  const ts = tasks().filter(m => m.status === 'queued' && !holdOf(m.id, now))
    .map(m => ({ kind: 'task', id: m.id, title: short(m.title), repo: oneLine(m.repo), from: oneLine(m.from), at: m.created_at || null }));
  return [...ts, ...hs];
}

// ---------------------------------------------------------------- claims and chains
// A claim is an O_EXCL file named after the item, so two Claude tabs (or a tab and the background wait) never chase one
// handoff. A claim older than 15 minutes is stale and may be taken again. hook_bus.py uses the same names.
export const claimName = id => crypto.createHash('sha256').update(String(id)).digest('hex').slice(0, 32);
export function claimHandoff(id, by = 'wait', now = Date.now()) {
  mkdirPrivate(claimsDir());
  const f = path.join(claimsDir(), claimName(id));
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(f, 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify({ id, by: oneLine(by), at: new Date(now).toISOString() }) + '\n');
      fs.closeSync(fd);
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') return false;
      let age = 0; try { age = now - fs.statSync(f).mtimeMs; } catch { continue; }
      if (age < CLAIM_TTL_MS) return false;
      // Stale: only the holder of <claim>.steal (O_EXCL) may remove it, after checking again under that lock. Nobody
      // else ever removes a claim, so a fresh claim cannot be lost; the new claim is then taken with O_EXCL like any
      // other, so exactly one claimer wins. A steal lock left by a crash is cleared by pruneBridge after an hour.
      const steal = `${f}.steal`;
      let sfd; try { sfd = fs.openSync(steal, 'wx', 0o600); } catch { return false; }
      try {
        let stale = false; try { stale = now - fs.statSync(f).mtimeMs >= CLAIM_TTL_MS; } catch { stale = true; }
        if (!stale) return false;
        try { fs.unlinkSync(f); } catch (e2) { if (e2.code !== 'ENOENT') return false; }
        try {
          const fd = fs.openSync(f, 'wx', 0o600);
          fs.writeSync(fd, JSON.stringify({ id, by: oneLine(by), at: new Date(now).toISOString() }) + '\n');
          fs.closeSync(fd);
          return true;
        } catch { return false; }
      } finally { try { fs.closeSync(sfd); } catch {} try { fs.unlinkSync(steal); } catch {} }
    }
  }
  return false;
}
export function claimedFresh(id, now = Date.now()) {
  try { return now - fs.statSync(path.join(claimsDir(), claimName(id))).mtimeMs < CLAIM_TTL_MS; } catch { return false; }
}

// ---------------------------------------------------------------- status
function pidAlive(pid) { if (!Number.isInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }
export function waitRoute(side = 'claude') {
  const pid = Number.parseInt(String(readJson(waitPidFile(side), {})?.pid ?? ''), 10);
  return { alive: pidAlive(pid), pid: pidAlive(pid) ? pid : null };
}
export function status(now = Date.now()) {
  const all = tasks();
  return {
    on: isOn(), killed: killed(),
    waiting: { claude: waitingFor('claude', now), gemini: waitingFor('gemini', now) },
    in_flight: all.filter(m => m.status === 'taken').map(m => ({ id: m.id, title: short(m.title) })),
    held: all.filter(m => holdOf(m.id, now)).map(m => m.id),   // any state: a held taken task is the case a hold exists for
    routes: { claude_wait: waitRoute('claude'), gemini_wait: waitRoute('gemini'), gemini_chain: { on: geminiChainOn(), offered_1h: offered1h(now) } },
    last_crossings: readCrossings(5),
  };
}

// ---------------------------------------------------------------- wait
// Sleeps on fs.watch (no polling, no model turns) with one safety check a minute (WK_BRIDGE_SAFETY_MS for tests).
export function wait({ side, maxMin = 0, out = s => process.stdout.write(s + '\n') }) {
  return new Promise(resolve => {
    const watchers = []; let timer = null, safety = null, deadline = null, done = false, debounce = null;
    const pidFile = waitPidFile(side);
    const finish = code => {
      if (done) return; done = true;
      for (const w of watchers) { try { w.close(); } catch {} }
      clearInterval(safety); clearTimeout(deadline); clearTimeout(debounce); clearTimeout(timer);
      try { if (readJson(pidFile, {})?.pid === process.pid) fs.unlinkSync(pidFile); } catch {}
      resolve(code);
    };
    const check = () => {
      if (done) return;
      if (killed()) { process.stderr.write('wk-bridge: the kill switch is on (~/.wk/KILL); the wait ends.\n'); return finish(2); }
      if (!isOn()) { process.stderr.write('wk-bridge: Bridge is off (wk-bridge on turns it on); the wait ends.\n'); return finish(2); }
      for (const item of waitingFor(side)) {
        if (side === 'claude' && !claimHandoff(item.id, `wait:${process.pid}`)) continue;   // another tab has it
        out(JSON.stringify({ kind: item.kind, id: item.id, title: item.title, repo: item.repo }));
        return finish(0);
      }
      if (side === 'claude') {   // P2-295: a new desk item wakes Claude too, once (the same claim as a handoff)
        let items = []; try { items = deskItems(); } catch {}
        for (const d of items) {
          // Once per item: a claim that went stale (15 min) does not wake Claude again; pruneBridge clears it after a day.
          if (fs.existsSync(path.join(claimsDir(), claimName(`desk:${d.key}`)))) continue;
          if (!claimHandoff(`desk:${d.key}`, `wait:${process.pid}`)) continue;
          out(JSON.stringify({ kind: 'desk', id: d.id, title: d.title, repo: d.repo, list: d.list, command: d.command }));
          return finish(0);
        }
      }
    };
    const soon = () => { clearTimeout(debounce); debounce = setTimeout(check, 150); };
    try {
      mkdirPrivate(bridgeDir());
      fs.writeFileSync(pidFile, JSON.stringify({ pid: process.pid, side, at: new Date().toISOString() }) + '\n', { mode: 0o600 });
    } catch {}
    // One watcher per folder. A watcher that errors (its folder removed, on some systems) is closed and re-added by
    // the safety check; the check runs at once so nothing is missed meanwhile.
    const dirs = [wkHome(), path.join(wkHome(), 'tasks'), bridgeDir()];
    const watching = new Map();
    const arm = () => {
      for (const d of dirs) {
        if (done || watching.has(d)) continue;
        try {
          mkdirPrivate(d);
          const w = fs.watch(d, { persistent: true }, soon);
          w.on('error', () => { try { w.close(); } catch {} watching.delete(d); const i = watchers.indexOf(w); if (i >= 0) watchers.splice(i, 1); soon(); });
          watching.set(d, w); watchers.push(w);
        } catch {}
      }
    };
    arm();
    const safetyMs = Math.max(50, Number(process.env.WK_BRIDGE_SAFETY_MS) || 60000);
    safety = setInterval(() => { arm(); check(); }, safetyMs);
    if (maxMin > 0) deadline = setTimeout(() => { if (!done) { process.stderr.write('wk-bridge: nothing waited within --max.\n'); finish(1); } }, maxMin * 60000);
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(sig, () => finish(130));
    check();
  });
}

// ---------------------------------------------------------------- open
function which(cmd) { for (const d of String(process.env.PATH || '').split(path.delimiter)) { const f = path.join(d, cmd); try { fs.accessSync(f, fs.constants.X_OK); return f; } catch {} } return null; }
const shq = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
export function openItem({ task = '', handoff = '' }) {
  if (killed()) return { ok: false, code: 2, error: 'the kill switch is on (~/.wk/KILL); nothing opens.' };
  let side, repo, title, id;
  if (task) {
    if (!TASK_ID.test(task)) return { ok: false, code: 2, error: `not a task id: ${task}` };
    const m = readJson(path.join(wkHome(), 'tasks', task, 'meta.json'), null);
    if (!m || m.id !== task) return { ok: false, code: 2, error: `no task ${task}` };
    side = 'gemini'; repo = oneLine(m.repo); title = short(m.title); id = task;
  } else if (handoff) {
    const h = handoffs().find(x => x.repo === path.resolve(handoff) || x.repo === handoff);
    if (!h) return { ok: false, code: 2, error: `no unread handoff for ${handoff}` };
    side = h.side; repo = h.repo; title = h.title; id = h.id;
  } else return { ok: false, code: 2, error: 'usage: wk-bridge open --task <id> | --handoff <workspace>' };
  if (side === 'claude') {
    // Handoff mode with the repo named: the click takes this handoff, never a queued task (P2-277 review, must-fix 2).
    // The repo goes in double quotes inside the slash command (the command's text is pasted into a shell line), so a
    // repo path with a quote, $, backtick or backslash in it is refused rather than quoted wrongly.
    if (/["$`\\\n]/.test(repo)) return { ok: false, code: 2, error: 'the repo path has a quote, $, backtick or backslash; open it by hand' };
    const command = `claude ${shq(`/wk-take-task --handoff --cwd "${repo}"`)}`;
    return { ok: true, code: 0, side, id, title, cwd: repo, command, line: `cd ${shq(repo)} && ${command}` };
  }
  // Antigravity side: open the repo in the app and put the command on the clipboard. The owner pastes it.
  const opener = which('open'), clip = which('pbcopy');
  if (!opener) return { ok: false, code: 1, error: 'the open command is missing (macOS only)' };
  const o = spawnSync(opener, ['-a', 'Antigravity', repo], { encoding: 'utf8', timeout: 20000 });
  if (o.status !== 0) return { ok: false, code: 1, error: `open -a Antigravity failed: ${oneLine(o.stderr) || o.status}` };
  let copied = false;
  if (clip) copied = spawnSync(clip, [], { input: '/wk-take-task', encoding: 'utf8', timeout: 10000 }).status === 0;
  return { ok: true, code: 0, side: 'gemini', id, title, cwd: repo, opened: true, copied, line: `Opened ${repo} in Antigravity${copied ? '; /wk-take-task is on the clipboard: paste it into the agent chat' : ''}.` };
}

// ---------------------------------------------------------------- Claude's desk (P2-295)
// Four lists of finished Gemini work that Claude should look at: review (verified, waits for Claude's review; Watchkeeper
// merges it by itself at review_at + review_fallback_hours), failed (failed, out-of-scope or conflict), merged (merged by
// Watchkeeper itself: merged_by auto or review-fallback; undo with wk-task undo) and waits (verified work that waits to be
// merged for more than 30 minutes). Only items within desk_days that are not acknowledged. Read-only apart from the acks
// in bridge/desk-ack.json. The first time a merge wait was seen comes from watch.json merge_waits.since (written by
// wk-watch; read here directly, because wk-watch imports this file).
export const DESK_WAIT_MIN = 30;
export const DESK_ACK_KEEP_MS = 30 * 24 * 3600e3;
export const deskAckFile = () => path.join(bridgeDir(), 'desk-ack.json');
export const deskDaysOf = cfg => intIn(cfg && cfg.desk_days, 1, 365, 7);
const reviewHoursOf = cfg => { const h = cfg && cfg.merge_policy && cfg.merge_policy.review_fallback_hours; return typeof h === 'number' && Number.isFinite(h) && h >= 0 ? h : 24; };
const DESK_FAILED = ['failed', 'out-of-scope', 'conflict'];
const DESK_WAIT_WORDS = {
  'other branch': 'your repository is on another branch than the one Gemini started on',
  'no branch': 'your repository is on no branch (a detached HEAD)',
  'repository busy': 'another Watchkeeper command was working in your repository',
  'check folder': 'Watchkeeper could not check the change in its own folder yet',
  'merge did not start': 'the merge did not start',
  'branch kept moving': 'your branch kept moving while Watchkeeper checked the change',
};
export function readAcks(now = Date.now()) {
  const j = readJson(deskAckFile(), {});
  const acks = j && typeof j === 'object' && !Array.isArray(j) && j.acks && typeof j.acks === 'object' ? j.acks : {};
  const out = {};
  for (const [k, at] of Object.entries(acks)) { const t = Date.parse(at); if (typeof k === 'string' && k.length <= 200 && t && now - t < DESK_ACK_KEEP_MS) out[k] = at; }
  return out;
}
// Atomic (a temporary file, then rename), mode 0600; entries older than 30 days are pruned.
export function writeAcks(acks, now = Date.now()) {
  const keep = {};
  for (const [k, at] of Object.entries(acks || {})) { const t = Date.parse(at); if (t && now - t < DESK_ACK_KEEP_MS) keep[k] = at; }
  mkdirPrivate(bridgeDir());
  const tmp = `${deskAckFile()}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ acks: keep }, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, deskAckFile());
  return keep;
}
const inProject = (repo, project) => {
  if (!project) return true;
  const p = path.resolve(project), r = path.resolve(String(repo || ''));
  return r === p || r.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
};
// All desk items, newest first. Each: {key, list, id, title, repo, state, at, command, also?, detail?}.
export function deskItems({ now = Date.now(), project = '', cfg = gemConfig(), acked = true } = {}) {
  const t = typeof now === 'number' ? now : now.getTime();
  const from = t - deskDaysOf(cfg) * 24 * 3600e3;
  const hours = reviewHoursOf(cfg);
  const since = readJson(path.join(wkHome(), 'watch.json'), {})?.merge_waits?.since || {};
  const acks = acked ? readAcks(t) : {};
  const items = [];
  const add = (it) => {
    const at = Date.parse(it.at);
    if (!at || at < from || at > t + 60e3) return;
    if (acks[it.key] || !inProject(it.repo, project)) return;
    items.push({ ...it, at: new Date(at).toISOString() });
  };
  for (const m of tasks()) {
    const base = { id: m.id, title: short(m.title, 120), repo: String(m.repo || ''), state: m.status };
    if (m.status === 'verified' && m.review_at && Date.parse(m.review_at)) {
      const due = new Date(Date.parse(m.review_at) + hours * 3600e3).toISOString();
      add({ ...base, key: `review:${m.id}`, list: 'review', at: m.review_at, due, command: `wk-task show ${m.id}`, detail: `Watchkeeper merges it by itself at ${due} unless you merge or discard it first.` });
    }
    if (m.status === 'verified' && m.merge_wait && Date.parse(m.merge_wait.at)) {
      const k = `mergewait:${m.id}:a${Number(m.attempt) || 1}`;
      const first = Math.min(Date.parse(since[k] || '') || Infinity, Date.parse(m.merge_wait.at));
      if (t - first >= DESK_WAIT_MIN * 60e3) {
        const r = oneLine(m.merge_wait.reason);
        add({ ...base, key: `wait:${m.id}:a${Number(m.attempt) || 1}`, list: 'waits', at: new Date(first).toISOString(), command: `wk-task merge ${m.id}`, also: `wk-task discard ${m.id}`,
          detail: `Waits to be merged: ${DESK_WAIT_WORDS[r] || r || 'no reason given'}.` });
      }
    }
    if (DESK_FAILED.includes(m.status)) {
      add({ ...base, key: `failed:${m.id}:a${Number(m.attempt) || 1}`, list: 'failed', at: m.done_at || m.taken_at || m.created_at, command: `wk-task show ${m.id}` });
    }
    if (m.status === 'merged' && (m.merged_by === 'auto' || m.merged_by === 'review-fallback') && !m.undone_at) {
      add({ ...base, key: `merged:${m.id}`, list: 'merged', at: m.merged_at, command: `wk-task undo ${m.id}`,
        detail: m.merged_by === 'auto' ? 'Watchkeeper merged it by itself.' : 'Watchkeeper merged it by itself after the review time ran out.' });
    }
  }
  return items.sort((a, b) => b.at.localeCompare(a.at) || a.key.localeCompare(b.key));
}
// One line of at most 160 characters; '' when the desk is empty.
export function deskBrief(items) {
  const n = l => items.filter(i => i.list === l).length;
  const parts = [];
  if (n('merged')) parts.push(`${n('merged')} merged to look at`);
  if (n('review')) parts.push(`${n('review')} to review`);
  if (n('failed')) parts.push(`${n('failed')} failed`);
  if (n('waits')) parts.push(`${n('waits')} waiting to be merged`);
  if (!parts.length) return '';
  const line = `Gemini desk: ${parts.join(', ')}. See: wk-bridge desk`;
  return line.length > 160 ? line.slice(0, 159) + '…' : line;
}
// Acknowledge one task's items (every list it is on now) or all items; returns the keys acknowledged.
export function deskAck({ id = '', all = false, project = '', now = Date.now() } = {}) {
  const t = typeof now === 'number' ? now : now.getTime();
  const items = deskItems({ now: t, project }).filter(i => all || i.id === id);
  const acks = readAcks(t);
  for (const i of items) acks[i.key] = new Date(t).toISOString();
  if (items.length) writeAcks(acks, t);
  return items.map(i => i.key);
}
const DESK_HEAD = { merged: 'Merged by Watchkeeper (look at it; undo if wrong)', review: 'To review', failed: 'Failed', waits: 'Waits to be merged' };

// ---------------------------------------------------------------- the share (P2-295)
// How the work was handed out in the last 7 days, counted in work packages (not hours and not tokens): tasks Gemini took,
// against Claude's own helpers that write (a SubagentStart hook logs each start: helper-start) plus tasks Claude took
// from Gemini.
// The owner's aim: half to 70% with Gemini. The W panel counts by the same rule (panel/src/data.js) and both are tested
// on the same numbers. Read-only apart from logHelperStart.
export const SHARE_DAYS = 7;
export const SHARE_AIM = [50, 70];
export const SHARE_MIN = 5;                  // no share before five packages were handed out in the period
export const helpersFile = () => path.join(bridgeDir(), 'claude-helpers.jsonl');
// Helpers that only read are not work Gemini could have taken (compared in lower case). A start without a type counts.
export const HELPERS_READ_ONLY = ['scout', 'explore', 'plan', 'reviewer', 'claude-code-guide', 'statusline-setup', 'web-fetch',
  'feature-dev:code-reviewer', 'feature-dev:code-explorer', 'feature-dev:code-architect'];
export const HELPERS_TAIL = 512 * 1024;      // the reader looks at the last 512 KB
export const HELPERS_MAX = 1024 * 1024;      // the writer trims the file to its last 256 KB once it passes 1 MB
// null = no log on this computer (the share is then unknown); else the lines that parse, from the last 512 KB.
function helperRows(file) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return null; }
  try {
    const size = fs.fstatSync(fd).size, start = Math.max(0, size - HELPERS_TAIL);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    let text = buf.toString('utf8');
    if (start > 0) text = text.slice(text.indexOf('\n') + 1);      // the first line was cut in two
    const out = [];
    for (const l of text.split('\n')) {
      if (!l.trim()) continue;
      try { const j = JSON.parse(l); if (j && typeof j === 'object' && !Array.isArray(j)) out.push(j); } catch {}
    }
    return out;
  } catch { return []; } finally { try { fs.closeSync(fd); } catch {} }
}
const agoWords = ms => { const h = Math.floor(ms / 3600e3); return h < 1 ? 'less than an hour ago' : h < 48 ? `${h} hour${h === 1 ? '' : 's'} ago` : `${Math.floor(h / 24)} days ago`; };
// gemini, merged, failed: tasks Gemini took in the last 7 days; waiting: queued for Gemini now (any age).
// period: the time the share compares, the same for both sides: the last 7 days, or since the helper count began when
// that is later (a count that began yesterday must not be set against a week of Gemini's tasks). share: Gemini's part of
// the packages handed out in that period, once SHARE_MIN of them exist; null before that or without a helper count.
export function shareOf({ now = Date.now(), metas = tasks(), file = helpersFile() } = {}) {
  const t = typeof now === 'number' ? now : now.getTime(), week = t - SHARE_DAYS * 24 * 3600e3;
  const ms = iso => { const x = typeof iso === 'string' ? Date.parse(iso) : NaN; return Number.isFinite(x) ? x : null; };
  const rows = helperRows(file), known = rows !== null;
  let since = null;
  for (const r of rows || []) { const x = ms(r.at); if (x !== null && x <= t && (since === null || x < since)) since = x; }
  const tally = lo => {
    const c = { gemini: 0, merged: 0, failed: 0, claude_tasks: 0 };
    for (const m of metas) {
      const x = ms(m.taken_at);
      if (x === null || x < lo || x > t) continue;
      if (m.from === 'gemini') { c.claude_tasks++; continue; }
      c.gemini++;
      if (m.status === 'merged' && !m.undone_at) c.merged++;
      if (m.status === 'failed' || m.status === 'conflict') c.failed++;
    }
    return c;
  };
  const w = tally(week);
  const waiting = metas.filter(m => m.from !== 'gemini' && m.status === 'queued').length;
  let period = null, share = null;
  if (since !== null) {
    const from = Math.max(week, since), c = tally(from);
    const helpers = rows.filter(r => { const x = ms(r.at); return x !== null && x >= from && x <= t && !HELPERS_READ_ONLY.includes(String(r.type ?? '').toLowerCase()); }).length;
    period = { from: new Date(from).toISOString(), full: from === week, gemini: c.gemini, merged: c.merged, helpers, claude_tasks: c.claude_tasks, claude: helpers + c.claude_tasks };
    if (period.gemini + period.claude >= SHARE_MIN) share = Math.round(100 * period.gemini / (period.gemini + period.claude));
  }
  const line = share !== null
    ? `Work handed out ${period.full ? `in the last ${SHARE_DAYS} days` : `since the count began ${agoWords(t - Date.parse(period.from))}`}: ${period.gemini} to Gemini (${period.merged} merged), ${period.claude} to Claude's own helpers. Gemini's share: ${share}% (aim: ${SHARE_AIM[0]} to ${SHARE_AIM[1]}%).`
    : w.gemini > 0 ? `Gemini in the last ${SHARE_DAYS} days: ${w.gemini} task${w.gemini === 1 ? '' : 's'} taken, ${w.merged} merged.` : '';
  return { days: SHARE_DAYS, gemini: w.gemini, merged: w.merged, failed: w.failed, waiting, known, since: since === null ? null : new Date(since).toISOString(), period, share, line };
}
// One helper start: {at, type} and, when the hook names the helper, its id. A start that two hooks report (the plugin's
// own hook and a hook script of the owner's) is written once: a line with the same id near the end of the file is not
// repeated. No prompt text is kept. Never throws: a count must not get in the way of the helper it counts.
export function logHelperStart(payload, now = new Date(), file = helpersFile()) {
  try {
    const p = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
    const type = oneLine(p.agent_type ?? p.subagent_type ?? '').slice(0, 80);
    const id = oneLine(p.agent_id ?? '').slice(0, 80);
    mkdirPrivate(path.dirname(file));
    if (id) {
      let tail = '';
      try {
        const fd = fs.openSync(file, 'r');
        try {
          const size = fs.fstatSync(fd).size, start = Math.max(0, size - 8192), buf = Buffer.alloc(size - start);
          fs.readSync(fd, buf, 0, buf.length, start);
          tail = buf.toString('utf8');
        } finally { fs.closeSync(fd); }
      } catch {}
      for (const l of tail.split('\n')) { try { if (JSON.parse(l).id === id) return false; } catch {} }
    }
    fs.appendFileSync(file, JSON.stringify(id ? { at: now.toISOString(), type, id } : { at: now.toISOString(), type }) + '\n', { mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch {}
    if (fs.statSync(file).size > HELPERS_MAX) {
      const text = fs.readFileSync(file, 'utf8').slice(-HELPERS_MAX / 4);
      const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, text.slice(text.indexOf('\n') + 1), { mode: 0o600 });
      fs.renameSync(tmp, file);
    }
    return true;
  } catch { return false; }
}
// ---------------------------------------------------------------- Gemini's turns that ended in an error (after 3.10.0)
// Antigravity's Stop hook (bin/wk-gemini-log.mjs) writes one line per finished Gemini turn with Antigravity's own reason
// for the end. ERROR endings after the schedule's last check-in mean the schedule fires but Gemini cannot work: its usage
// limit is reached, or the connection failed. Watchkeeper cannot read Google's limit; these endings are the only sign it
// has, and reading them costs nothing (30 Nov 2026: "Individual quota reached" showed here only as two ERROR endings).
// A normal ending in between does not cancel them: limits differ by model, and another conversation may still work.
export const TURN_ERROR_FRESH_MS = 2 * 3600 * 1000;
export const turnsFile = () => path.join(wkHome(), 'gemini', 'sessions.jsonl');
const TURNS_READ_MAX = 64 * 1024;
// The newest lines of the turn log as [{ at (ms), reason }]. Only the file's last 64 KiB is read; a first line cut in two
// and lines that are not JSON are dropped. A missing or unreadable file gives []. Read-only.
export function readTurnEndings(file = turnsFile()) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size, n = Math.min(size, TURNS_READ_MAX), buf = Buffer.alloc(n);
    let got = 0;
    while (got < n) { const r = fs.readSync(fd, buf, got, n - got, size - n + got); if (!r) break; got += r; }
    const lines = buf.toString('utf8', 0, got).split('\n');
    if (size > n) lines.shift();
    const out = [];
    for (const l of lines) {
      if (!l.trim()) continue;
      try {
        const o = JSON.parse(l);
        const at = o && typeof o === 'object' && typeof o.at === 'string' ? Date.parse(o.at) : NaN;
        if (Number.isFinite(at) && at > 0) out.push({ at, reason: typeof o.reason === 'string' ? o.reason : '' });
      } catch {}
    }
    return out;
  } catch { return []; } finally { if (fd !== null) { try { fs.closeSync(fd); } catch {} } }
}
// Pure. rows: [{ at (ms), reason }] in any order; checkinAt: ms of the schedule's last check-in, or 0 when it never
// checked in (then the last freshMs count); now: ms. Returns null, or { errors: how many turns ended with ERROR since
// then, lastAt: ms of the newest }. null when there is none, and when the newest is older than freshMs: then the schedule
// no longer even fires, and "start the schedule again" is the step that helps.
export function turnErrorsOf(rows, { now = Date.now(), checkinAt = 0, freshMs = TURN_ERROR_FRESH_MS } = {}) {
  const from = checkinAt > 0 ? checkinAt : now - freshMs;
  let n = 0, lastAt = 0;
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || r.reason !== 'ERROR' || !(r.at > from) || r.at > now + 60000) continue;
    n++;
    if (r.at > lastAt) lastAt = r.at;
  }
  if (!n || now - lastAt > freshMs) return null;
  return { errors: n, lastAt };
}
export function turnErrors({ now = Date.now(), checkinAt = 0 } = {}) {
  try { return turnErrorsOf(readTurnEndings(), { now, checkinAt }); } catch { return null; }
}
// The schedule's last check-in: the newer change time of the two check-in files, the older automation's automation-last
// and the queue check's dispatch-last (P2-298), as the checker reads them; 0 when neither exists.
export function lastCheckinMs() {
  let at = 0;
  for (const name of ['automation-last', 'dispatch-last']) {
    try { at = Math.max(at, fs.statSync(path.join(bridgeDir(), name)).mtimeMs); } catch {}
  }
  return at;
}
// Gemini's own last check-in, to count its error stops from (review M7): automation-last's change time while it is newer
// than the queue check's dispatch-last, else 0 (then the count covers the last two hours). The queue check rewrites
// dispatch-last on every run, even when nothing waits, so counting from it would start over every 30 minutes and hide a
// stop. panel/src/data.js checkinMark keeps the same rule.
export function geminiCheckinMs() {
  const at = name => { try { return fs.statSync(path.join(bridgeDir(), name)).mtimeMs; } catch { return 0; } };
  const gemini = at('automation-last');
  return gemini > at('dispatch-last') ? gemini : 0;
}
// One sentence for the start of a Claude tab; '' when there is nothing to say.
export function turnTroubleLine({ now = Date.now() } = {}) {
  const checkinAt = geminiCheckinMs();
  const e = turnErrors({ now, checkinAt });
  if (!e) return '';
  const d = new Date(e.lastAt), hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return `Gemini stopped with an error ${e.errors} time${e.errors === 1 ? '' : 's'} ${checkinAt > 0 ? 'since its last check-in' : 'in the last two hours'} (latest ${hm}); work queued now may wait.`;
}
// At most three lines for the start of a Claude tab. The desk is the whole queue's (the owner's tabs open in one folder
// while the repositories live elsewhere); the notes desk is the project's. The hint to queue more for Gemini is left
// out while the Bridge is off or the Stop switch is on.
export async function startLines({ project = '', now = new Date() } = {}) {
  const lines = [];
  try { const b = deskBrief(deskItems({ now: now.getTime() })); if (b) lines.push(b); } catch {}
  try {
    const s = shareOf({ now: now.getTime() });
    // After 3.10.0: while Gemini's turns end in an error, that comes first on this line and the hint to queue more is left out.
    const trouble = turnTroubleLine({ now: now.getTime() });
    const hint = s.share !== null && s.share < SHARE_AIM[0] && isOn() && !killed() ? ' Below the aim: queue self-contained packages for Gemini (/wk-add-task).' : '';
    if (trouble) lines.push(s.line ? `${trouble} ${s.line}` : trouble);
    else if (s.line) lines.push(s.line + hint);
  } catch {}
  try {
    if (project) { const N = await import('./notes-lib.mjs'); const b = N.brief(N.loadState(project), now); if (b) lines.push(b); }
  } catch {}
  return lines.slice(0, 3);
}

// ---------------------------------------------------------------- CLI
const CHAIN_RETIRED = 'wk-bridge: the Gemini chain is retired (P2-302). It made Gemini go on into the next task in the same chat, and a long chat re-reads its whole history on every model call. Each task gets a new chat instead: the W panel\'s Start button opens one.';
const USAGE = 'usage: wk-bridge status [--json] | wait --for claude|gemini [--max <minutes>] | on | off | crossings [--json] | open --task <id>|--handoff <workspace> [--json] | gemini-chain off|status | desk [--json|--brief] [--project <dir>] | desk ack <id>|--all [--project <dir>] | share [--json] | lines [--project <dir>] [--json] | helper-start';
function flag(argv, name) { const i = argv.indexOf(name); return i >= 0 ? (argv[i + 1] ?? '') : null; }
function age(at, now = Date.now()) {
  const ms = now - Date.parse(at || ''); if (!Number.isFinite(ms) || ms < 0) return 'just now';
  const m = Math.round(ms / 60000); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
}
export async function main(argv, out = s => process.stdout.write(s + '\n'), err = s => process.stderr.write(s + '\n')) {
  const cmd = argv[0] || 'status';
  const json = argv.includes('--json');
  if (PHONE.includes(cmd)) {
    // One line, exit 2. Moving an old phone-control LaunchAgent is left to `wk-remote install` (review should-fix 8).
    err(`wk-bridge ${cmd}: phone control moved to wk-remote. Run: wk-remote ${cmd}`);
    return 2;
  }
  if (cmd === 'status') {
    const s = status();
    if (json) { out(JSON.stringify(s)); return 0; }
    out(`Bridge is ${s.killed ? 'stopped by the kill switch' : s.on ? 'on' : 'off'}.`);
    out(`For Claude: ${s.waiting.claude.length} waiting${s.waiting.claude.map(h => `\n  - ${h.title} (${age(h.at)})`).join('')}`);
    out(`For Gemini: ${s.waiting.gemini.length} waiting${s.waiting.gemini.map(h => `\n  - ${h.kind} ${h.kind === 'task' ? h.id + ': ' : ''}${h.title}`).join('')}`);
    out(`In flight: ${s.in_flight.length}; held: ${s.held.length}; Claude wait: ${s.routes.claude_wait.alive ? `running (pid ${s.routes.claude_wait.pid})` : 'not running'}.`);
    return 0;
  }
  if (cmd === 'on' || cmd === 'off') {
    mkdirPrivate(bridgeDir());
    if (cmd === 'off') fs.writeFileSync(offFile(), new Date().toISOString() + '\n', { mode: 0o600 });
    else { try { fs.unlinkSync(offFile()); } catch {} }
    touchInbox();
    out(`Bridge is ${cmd}.${killed() ? ' The kill switch is on, so nothing moves until it is off.' : ''}`);
    return 0;
  }
  if (cmd === 'gemini-chain') {
    const sub = argv[1] || 'status';
    // P2-302: the chain is retired. It told Gemini to go on into the next task in the same chat, and a chat that grows
    // re-reads its whole history on every model call; each task gets a new chat instead. off still removes an old marker.
    if (sub === 'on') { err(CHAIN_RETIRED); return 1; }
    if (sub === 'on' || sub === 'off') {
      mkdirPrivate(bridgeDir());
      if (sub === 'on') fs.writeFileSync(geminiChainFile(), new Date().toISOString() + '\n', { mode: 0o600 });
      else { try { fs.unlinkSync(geminiChainFile()); } catch {} }
      out(sub === 'on'
        ? `Gemini chain is on. When an Antigravity turn ends and a task is queued, the next one is offered with the Desk rules (${chainCap() ? `cap ${chainCap()} an hour per conversation` : 'no hourly cap'}, ${geminiDayCap() ? `${geminiDayCap()} a day` : 'no daily cap'}).${killed() ? ' The kill switch is on, so nothing is offered until it is off.' : ''}${isOn() ? '' : ' The Bridge is off, so nothing is offered until wk-bridge on.'}`
        : 'Gemini chain is off. Antigravity turns end as before.');
      return 0;
    }
    if (sub === 'status') {
      const on = geminiChainOn(), n = offered1h();
      if (json) { out(JSON.stringify({ on, offered_1h: n, cap_per_hour_per_conversation: chainCap() })); return 0; }
      out(`Gemini chain is ${on ? 'on' : 'off'}. Offers in the last hour (all conversations): ${n}. ${chainCap() ? `Cap ${chainCap()} an hour per conversation.` : 'No hourly cap.'}`);
      return 0;
    }
    err(USAGE); return 2;
  }
  if (cmd === 'crossings') {
    const c = readCrossings(20);
    if (json) { out(JSON.stringify(c)); return 0; }
    if (!c.length) out('No crossings yet.');
    for (const x of c) out(`${x.at}  ${x.from || '?'} -> ${x.to || '?'}  ${x.event}  ${x.kind} ${x.id}  ${x.title}`);
    return 0;
  }
  if (cmd === 'wait') {
    const side = flag(argv, '--for');
    if (side !== 'claude' && side !== 'gemini') { err(USAGE); return 2; }
    const maxRaw = flag(argv, '--max');
    const maxMin = maxRaw === null ? 0 : Number(maxRaw);
    if (!Number.isFinite(maxMin) || maxMin < 0) { err(USAGE); return 2; }
    return wait({ side, maxMin, out });
  }
  if (cmd === 'desk') {
    const project = flag(argv, '--project') || '';
    if (argv[1] === 'ack') {
      const all = argv.includes('--all'), id = all ? '' : (argv[2] || '');
      if (!all && !TASK_ID.test(id)) { err(USAGE); return 2; }
      const keys = deskAck({ id, all, project });
      out(keys.length ? `Acknowledged ${keys.length} desk item${keys.length === 1 ? '' : 's'}.` : 'Nothing on the desk matched.');
      return 0;
    }
    const items = deskItems({ project });
    if (json) { out(JSON.stringify({ items, brief: deskBrief(items) })); return 0; }
    if (argv.includes('--brief')) { const b = deskBrief(items); if (b) out(b); return 0; }
    if (!items.length) { out('The Gemini desk is empty.'); return 0; }
    for (const l of ['merged', 'review', 'failed', 'waits']) {
      const rows = items.filter(i => i.list === l);
      if (!rows.length) continue;
      out(`${DESK_HEAD[l]}: ${rows.length}`);
      for (const i of rows) {
        out(`  ${i.id}  ${i.title}`);
        out(`    ${i.repo}  ${i.state}  ${age(i.at)}${i.detail ? `  ${i.detail}` : ''}`);
        out(`    Run: ${i.command}${i.also ? `   or: ${i.also}` : ''}`);
      }
    }
    out('Done with an item: wk-bridge desk ack <id> (or --all).');
    return 0;
  }
  if (cmd === 'share') {
    const s = shareOf();
    if (json) { out(JSON.stringify(s)); return 0; }
    out(s.line || `No work was handed out in the last ${SHARE_DAYS} days.`);
    if (!s.known) out("Claude's own helpers have not been counted on this computer yet, so there is no share. The count is kept by the Watchkeeper plugin's SubagentStart hook, or by a hook of your own that pipes its input to: wk-bridge helper-start");
    else if (s.share === null) out(`No share yet: it is shown once ${SHARE_MIN} packages were handed out since the count of Claude's helpers began.`);
    out('Counted in work packages, not hours or tokens.');
    return 0;
  }
  if (cmd === 'lines') {
    let lines = [];
    try { lines = await startLines({ project: flag(argv, '--project') || '' }); } catch {}
    if (json) { out(JSON.stringify({ lines })); return 0; }
    for (const l of lines) out(l);
    return 0;
  }
  if (cmd === 'helper-start') {
    // The hook's JSON arrives on stdin; a terminal, an empty pipe or broken JSON adds nothing. Always exit 0.
    try {
      const raw = process.stdin.isTTY ? '' : fs.readFileSync(0, 'utf8');
      const j = raw.trim() ? JSON.parse(raw) : null;
      if (j && typeof j === 'object' && !Array.isArray(j)) logHelperStart(j);
    } catch {}
    return 0;
  }
  if (cmd === 'open') {
    const r = openItem({ task: flag(argv, '--task') || '', handoff: flag(argv, '--handoff') || '' });
    if (!r.ok) { err(`wk-bridge open: ${r.error}`); return r.code; }
    out(json ? JSON.stringify(r) : r.line);
    return 0;
  }
  err(USAGE);
  return 2;
}

const isMain = process.argv[1] && (() => { try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(SELF); } catch { return false; } })();
if (isMain) main(process.argv.slice(2)).then(code => process.exit(code), e => { process.stderr.write(`wk-bridge: ${e.message}\n`); process.exit(1); });
