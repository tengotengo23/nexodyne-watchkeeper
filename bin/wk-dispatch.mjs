#!/usr/bin/env node
// Watchkeeper's queue check (P2-298). The owner's Antigravity App automation "Watchkeeper queue check" (a schedule sidecar
// that `wk-dispatch install` writes, P2-302, and that the owner switches on) runs this file on its schedule. The Antigravity
// IDE runs no automations: there the W panel reads `wk-dispatch next` and the owner's click opens a new chat. It reads Watchkeeper's own files and spends no Gemini tokens. Only when work waits for Gemini does it start one
// Gemini conversation with Antigravity's own agentapi command: once per waiting item, then again only after a growing wait
// while the item still waits (25, 55, 115, 235, then every 355 minutes), so an item Gemini cannot take never loops.
// Claude Code and Watchkeeper's own processes never start a conversation with it (the CLAUDECODE guard); tests point
// WK_AGENTAPI at a fake.
//   wk-dispatch --from-automation    the automation's run: decide, start at most one conversation, write bridge/dispatch-last
//   wk-dispatch --dry-run [--json]   what a run would do now; writes nothing and starts nothing
//   wk-dispatch next [--json]        what the W panel's Start button sends (P2-302): the next item and its one-task prompt
//                                    for a NEW chat that the owner opens and sends; reads only, starts nothing
//   wk-dispatch install [--dry-run]  writes the automation file for the Antigravity App (P2-302: a script, so setting it up
//                                    costs no Gemini tokens); the owner switches it on in the App. The Antigravity IDE runs
//                                    no automations: there the W panel checks the queue and the owner starts each chat.
//   wk-dispatch prompt               older: the text that asked Gemini to write the automation file (use install)
//   wk-dispatch status [--json]      the last run in one line
// P2-302: every task runs in its own new chat (config max_tasks_per_run 1), and a task's route model never runs at
// XHigh here (noXhigh), because a long chat re-reads its whole history on every step.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { config, listTasks, withLock, writeFile, readJSON, oneLine, wkHome, version } from './gemini-lib.mjs';
import { isOn, waitingFor, killed } from './wk-bridge.mjs';
import { takeableTasks, takeRefusal, attemptOf } from './wk-task.mjs';
import { wkGrants, workerNode, defaultDest, grantsRecordFile } from './antigravity-lib.mjs';
import { makeLookup } from './env-lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..');
export const lastFile = () => path.join(wkHome(), 'bridge', 'dispatch-last');
const lockFile = () => path.join(wkHome(), 'bridge', 'dispatch.lock');
export const SIDECAR_NAME = 'watchkeeper-queue-check';
export const DISPLAY_NAME = 'Watchkeeper queue check';
export const OLD_DESK_NAME = 'watchkeeper-gemini-desk';
export const RETRY_MIN = Object.freeze([25, 55, 115, 235, 355]);
const DONE_GRACE_MS = 3 * 60e3;
const START_TIMEOUT_MS = 30e3;
export const TIERS = Object.freeze(['inherit', 'pro', 'flash', 'flash_lite']);
const SAFE_MODEL = /^[a-z0-9][a-z0-9._-]{0,80}$/;
const LIGHT_KINDS = new Set(['read', 'quick']);
const TIER_REFUSED = /unsupported model|must be one of/i;
const CONV_ID = /Conversation ID:\s*([A-Za-z0-9._:-]{1,80})/;
const DEFAULT_SCHEDULE = '*/30 9-21 * * *';
export const GUARD_MSG = 'wk-dispatch: only the owner\'s Antigravity automation "Watchkeeper queue check" starts Gemini chats. Claude Code never does; use --dry-run to see what it would do.';
const USAGE = 'usage: wk-dispatch --from-automation | --dry-run [--json] | next [--json] | install [--dry-run] | prompt | status [--json]';

// ---------------------------------------------------------------- what waits
const staleMs = () => { const v = Number(process.env.WK_TASK_STALE_MS ?? 45 * 60e3); return Number.isFinite(v) && v > 0 ? v : 45 * 60e3; };
const mtime = f => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
// The tasks Gemini works on now: taken, with a sign of life (a heartbeat, the take or a change to meta.json) inside the
// stale window, counted as the checker counts them. A task whose conversation died stops counting after 45 minutes.
export function aliveInFlight(all, now = new Date()) {
  const dir = path.join(wkHome(), 'tasks');
  return all.filter(t => t.status === 'taken'
    && now.getTime() - Math.max(mtime(path.join(dir, t.id, 'heartbeat')), Date.parse(t.taken_at || '') || 0, mtime(path.join(dir, t.id, 'meta.json'))) <= staleMs());
}

// config/gemini.json "dispatch": parallel (conversations at once, 1 to 10, default 1) and model ("route": each task's own
// route model; or "inherit", "pro", "flash", "flash_lite", or a model id).
export function dispatchConf(c = config()) {
  const d = c && c.dispatch && typeof c.dispatch === 'object' ? c.dispatch : {};
  const p = Number(d.parallel), m = typeof d.model === 'string' ? d.model.trim() : '';
  return { parallel: Number.isInteger(p) && p >= 1 && p <= 10 ? p : 1, model: !m || m === 'route' || !(TIERS.includes(m) || SAFE_MODEL.test(m)) ? 'route' : m };
}

// Tasks in take's own order (takeableTasks), then, while the Bridge is on, handoffs to Gemini. Read only.
export function waitingItems(now = new Date(), all = listTasks(), c = config()) {
  const items = takeableTasks(now, all, c).map(t => ({ kind: 'task', key: `task:${t.id}#${attemptOf(t)}`, id: t.id, title: oneLine(t.title).slice(0, 120), work: t.kind || '', model: t.model || '' }));
  if (isOn()) {
    for (const h of waitingFor('gemini', now.getTime())) {
      if (h.kind !== 'handoff' || !h.repo || !path.isAbsolute(h.repo)) continue;
      items.push({ kind: 'handoff', key: `handoff:${h.id}`, id: h.id, title: oneLine(h.title || path.basename(h.repo)).slice(0, 120), repo: h.repo, work: 'code', model: '' });
    }
  }
  return items;
}

export const waitMinutes = attempts => RETRY_MIN[Math.min(Math.max(Number(attempts) || 1, 1), RETRY_MIN.length) - 1];
const hhmm = ms => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
const tierFor = item => (LIGHT_KINDS.has(item.work) ? 'flash' : 'pro');
// P2-302: queued work never runs at XHigh (181 XHigh turns in long chats spent most of the owner's quota, 29 Nov to 1 Dec).
// Only a model chosen by the route is lowered; a model the owner sets in dispatch.model is used as it is.
export const noXhigh = m => (typeof m === 'string' ? m.replace(/-xhigh$/i, '-high') : m);
export function modelFor(item, c = config(), d = dispatchConf(c)) {
  if (d.model !== 'route') return d.model;
  if (item.kind === 'task') return SAFE_MODEL.test(item.model) ? noXhigh(item.model) : tierFor(item);
  const code = c && c.routes && c.routes.code && c.routes.code.model;
  return typeof code === 'string' && SAFE_MODEL.test(code) ? noXhigh(code) : 'pro';
}

// The decision, in take's own order of checks. outcome: stopped | busy | idle | wait | start. Reads only.
export function decide({ now = new Date(), c = config(), all = listTasks(), records = {} } = {}) {
  if (killed()) return { outcome: 'stopped', reason: 'The Stop switch is on, so nothing starts.', items: [] };
  const no = takeRefusal(all, c, now);
  if (no) return { outcome: no.code === 3 ? 'stopped' : 'busy', reason: no.msg, items: [] };
  const items = waitingItems(now, all, c);
  if (!items.length) return { outcome: 'idle', reason: null, items };
  const d = dispatchConf(c), alive = aliveInFlight(all, now);
  if (alive.length >= d.parallel) return { outcome: 'busy', reason: alive.length === 1 ? `Gemini is working on a task (${alive[0].id}).` : `Gemini is working on ${alive.length} tasks.`, items };
  const t0 = now.getTime();
  // The grace serves runs that take several tasks. With one task per run (max_tasks_per_run 1, P2-302) a run that
  // finished its task stops, so the next task may start at once (P2-302 review).
  const perRun = Number(c && c.max_tasks_per_run);
  if (perRun > 1 && all.some(t => { const at = Date.parse(t.done_at || ''); return Number.isFinite(at) && at <= t0 && t0 - at < DONE_GRACE_MS; }))
    return { outcome: 'busy', reason: 'A Gemini run finished a task in the last 3 minutes and may take the next one itself.', items };
  const item = items[0], rec = records[item.key];
  if (rec && Number(rec.attempts) >= 1) {
    const last = Date.parse(rec.last_at), next = last + waitMinutes(rec.attempts) * 60e3;
    if (Number.isFinite(next) && t0 < next) {
      // P2-298 review M1: the last try failed (last_error is cleared by a start that worked), so no chat was started
      const err = typeof rec.last_error === 'string' ? oneLine(rec.last_error).slice(0, 160).replace(/[.\s]+$/, '') : '';
      return { outcome: 'wait', item, next_at: new Date(next).toISOString(), items, error: err || null,
        reason: err
          ? `The queue check could not start a Gemini chat for this ${item.kind} at ${hhmm(last)} (${err}); it tries again after ${hhmm(next)}.`
          : `A Gemini chat was started for this ${item.kind} at ${hhmm(last)} and has not taken it; the next start is after ${hhmm(next)}.` };
    }
  }
  return { outcome: 'start', reason: null, item, model: modelFor(item, c, d), items };
}

// ---------------------------------------------------------------- starting a conversation
// Antigravity's agentapi command: WK_AGENTAPI (tests), then PATH, then ~/.gemini/antigravity/bin. On Windows only an .exe
// is started (a .cmd script would need a shell, and the prompt is not safe to pass through one).
export function findAgentapi({ env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  const win = platform === 'win32';
  const ok = p => { try { if (!fs.statSync(p).isFile()) return false; if (!win) fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; } };
  if (env.WK_AGENTAPI) return path.isAbsolute(env.WK_AGENTAPI) && ok(env.WK_AGENTAPI) ? env.WK_AGENTAPI : null;
  const found = makeLookup({ env: win ? { ...env, PATHEXT: '.EXE' } : env, platform })('agentapi');
  if (found) return found;
  const fixed = path.join(home, '.gemini', 'antigravity', 'bin', win ? 'agentapi.exe' : 'agentapi');
  return ok(fixed) ? fixed : null;
}

export function startConversation(bin, { model, title, prompt }, { timeoutMs = START_TIMEOUT_MS } = {}) {
  const r = spawnSync(bin, ['new-conversation', `--model=${model}`, `--title=${title}`, '--', prompt],
    { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1 << 20, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error && r.error.code === 'ETIMEDOUT') return { ok: true, conversation: null, note: `Antigravity gave no answer within ${Math.round(timeoutMs / 1000)} seconds, so the start is not confirmed` };
  if (r.error) return { ok: false, reason: `agentapi could not run: ${oneLine(r.error.message).slice(0, 140)}` };
  if (r.status !== 0) {
    const first = String(r.stderr || '').split('\n').find(l => l.trim()) || String(r.stdout || '').split('\n').find(l => l.trim()) || `agentapi exited with code ${r.status}`;
    return { ok: false, reason: oneLine(first).slice(0, 160) };
  }
  const m = CONV_ID.exec(String(r.stdout || ''));
  return { ok: true, conversation: m ? m[1] : null };
}

// ---------------------------------------------------------------- the prompts the conversations start with
export const TASK_PROMPT = 'Watchkeeper\'s queue check started this conversation because a task waits for you: "<ITEM_TITLE>". Follow the Desk rules: <desk_rules>. Take the first task with /wk-take-task --run new (without the skill: `<NODE> <ABS>/bin/wk-task.mjs take --run new`). If it exits 5 (nothing to take), reply \'Nothing queued.\' and stop. Read the brief whole, do the work in its worktree, and finish it with `<NODE> <ABS>/bin/wk-task.mjs done <id> --note "<one line>"`. This chat is for this one task: after wk-task done, reply with one line and stop. Do not take another task here; Watchkeeper starts a new chat for the next one, so no chat grows long. Watchkeeper merges verified work by itself under the merge policy; you never merge, commit or push. Never run agy or agentapi.';
export const HANDOFF_PROMPT = 'Watchkeeper\'s queue check started this conversation because Claude Code handed work to you in <REPO>: "<ITEM_TITLE>". Run `<NODE> <ABS>/bin/wk-takeover.mjs brief --handoff --engine antigravity --consume` with <REPO> as its working folder; never add --cwd (it is refused). If it exits 5, the handoff was already taken: reply \'Nothing queued.\' and stop. Otherwise follow the brief as /wk-take-task section 6 says: continue the work in that folder and test it. When you hand the work back, publish a handoff with `<NODE> <ABS>/bin/wk-takeover.mjs publish --from antigravity --to claude`, run from that folder. You never merge or push. Never run agy or agentapi.';
const NO_RULES = 'judge the work against the project\'s own rules and code first, and do only what is right and safe.';

const quoteArg = x => (/^[\w./@+-]+$/.test(x) ? x : `'${String(x).replace(/'/g, `'\\''`)}'`);
export function fillPrompt(tpl, { node, root, rules = '', budget = 60, title = '', repo = '', id = '' }) {
  const r = String(rules || '').trim(), words = r ? (/[.!?]$/.test(r) ? r : `${r}.`) : NO_RULES;
  let t = String(tpl).split('<NODE>').join(quoteArg(node)).split('<ABS>').join(quoteArg(root));
  t = t.includes('<desk_rules>.') ? t.split('<desk_rules>.').join(words) : t.split('<desk_rules>').join(words);
  t = t.split('<budget>').join(String(budget)).split('<REPO>').join(repo).split('<ITEM_ID>').join(id);
  return t.split('<ITEM_TITLE>').join(oneLine(title).replace(/"/g, "'"));
}
function promptFor(item, c) {
  const own = item.kind === 'task' ? c.dispatch_prompt : c.dispatch_handoff_prompt;
  const tpl = typeof own === 'string' && own.trim() ? own : item.kind === 'task' ? TASK_PROMPT : HANDOFF_PROMPT;
  const budget = Number.isInteger(c.run_budget_minutes) && c.run_budget_minutes > 0 ? c.run_budget_minutes : 60;
  return fillPrompt(tpl, { node: workerNode({ root: ROOT }), root: ROOT, rules: typeof c.desk_rules === 'string' ? c.desk_rules : '', budget, title: item.title, repo: item.repo || '', id: item.id });
}
const titleFor = item => `${item.kind === 'task' ? 'WK Task' : 'WK Handoff'}: ${item.title.length > 72 ? `${item.title.slice(0, 71)}…` : item.title}`;

// ---------------------------------------------------------------- one run
export function describe(o) {
  const t = o && o.item ? `"${o.item.title}"` : 'the waiting work';
  const why = String((o && o.reason) || 'no reason given').replace(/[.\s]+$/, '');
  switch (o && o.outcome) {
    case 'started': return `Started a Gemini chat for ${t}${o.model ? ` (model ${o.model})` : ''}.${o.note ? ` ${o.note}.` : ''}`;
    case 'start': return `Would start a Gemini chat for ${t}${o.model ? ` (model ${o.model})` : ''}.`;
    case 'idle': return 'Nothing waits for Gemini, so no chat starts.';
    // P2-298 review M4: with no item the run itself failed (it may have had nothing to start)
    case 'error': return o.item ? `Could not start a Gemini chat for ${t}: ${why}.` : `The queue check failed: ${why}.`;
    default: return o && o.reason ? o.reason : 'No answer.';
  }
}

export function runOnce({ now = new Date(), env = process.env, startTimeoutMs = START_TIMEOUT_MS } = {}) {
  const prev = readJSON(lastFile(), null);
  const records = prev && prev.items && typeof prev.items === 'object' && !Array.isArray(prev.items) ? prev.items : {};
  const c = config(), all = listTasks();
  const d = decide({ now, c, all, records });
  const keep = {};
  for (const it of d.items || []) if (records[it.key] && typeof records[it.key] === 'object') keep[it.key] = records[it.key];
  const out = { time: now.toISOString(), command: 'dispatch', outcome: d.outcome, reason: d.reason || null,
    item: d.item ? { kind: d.item.kind, id: d.item.id, title: d.item.title } : null, model: null, conversation: null, note: null, next_at: d.next_at || null, error: d.error || null, items: keep };
  if (d.outcome === 'start') {
    const rec = keep[d.item.key] || { attempts: 0, starts: 0, errors: 0, first_at: now.toISOString() };
    rec.attempts = (Number(rec.attempts) || 0) + 1; rec.last_at = now.toISOString();
    const bin = findAgentapi({ env });
    if (!bin) {
      out.outcome = 'error'; out.reason = 'Antigravity\'s agentapi command was not found (looked on PATH and in ~/.gemini/antigravity/bin)';
    } else {
      const ask = { title: titleFor(d.item), prompt: promptFor(d.item, c) };
      let model = d.model, r = startConversation(bin, { ...ask, model }, { timeoutMs: startTimeoutMs });
      if (!r.ok && TIER_REFUSED.test(r.reason || '') && !TIERS.includes(model)) {
        const tier = tierFor(d.item), again = startConversation(bin, { ...ask, model: tier }, { timeoutMs: startTimeoutMs });
        if (again.ok) { r = { ...again, note: `Antigravity does not take the model ${model} here, so the chat runs on its ${tier} tier` }; model = tier; }
      }
      if (r.ok) { out.outcome = 'started'; out.reason = null; out.model = model; out.conversation = r.conversation || null; out.note = r.note || null; rec.starts = (Number(rec.starts) || 0) + 1; delete rec.last_error; }
      else { out.outcome = 'error'; out.reason = r.reason; out.model = model; }
    }
    if (out.outcome === 'error') { rec.errors = (Number(rec.errors) || 0) + 1; rec.last_error = out.reason; }
    keep[d.item.key] = rec;
    out.next_at = new Date(now.getTime() + waitMinutes(rec.attempts) * 60e3).toISOString();
  }
  writeFile(lastFile(), JSON.stringify(out) + '\n');
  return out;
}

// ---------------------------------------------------------------- status
export function statusOf(now = new Date()) {
  const j = readJSON(lastFile(), null), at = j ? Date.parse(j.time) : NaN;
  if (!j || !Number.isFinite(at)) {
    return { set_up: false, last: null, line: 'Queue check: no automation run yet. The Antigravity IDE runs no automations: there the W panel tells you when a task waits and opens a new chat for it. In the Antigravity App, run wk-dispatch install, then switch on "Watchkeeper queue check" under Automations.' };
  }
  const sameDay = new Date(at).toDateString() === now.toDateString();
  const when = sameDay ? hhmm(at) : `${new Date(at).toISOString().slice(0, 10)} ${hhmm(at)}`;
  return { set_up: true, last: j, line: `Queue check: last ran ${when}. ${describe(j)}` };
}

// ---------------------------------------------------------------- the W panel's Start button (P2-302)
// What the owner's click sends: the first waiting item and its one-task prompt, for a new chat the owner opens and sends
// (the panel uses the IDE's own New Conversation command). Reads only and starts nothing: the owner sends every chat.
// ok is false when nothing may start now (the Stop switch, a task in progress, the daily cap, nothing waiting).
export function nextFor({ now = new Date(), c = config(), all = listTasks(), records } = {}) {
  if (!records) { const prev = readJSON(lastFile(), null); records = prev && prev.items && typeof prev.items === 'object' && !Array.isArray(prev.items) ? prev.items : {}; }
  const d = decide({ now, c, all, records });
  if (d.outcome !== 'start' && d.outcome !== 'wait') {
    return { ok: false, outcome: d.outcome, reason: d.outcome === 'idle' ? 'Nothing waits for Gemini.' : (d.reason || describe(d)) };
  }
  const item = d.item;
  return { ok: true, outcome: d.outcome, key: item.key, item: { kind: item.kind, id: item.id, title: item.title }, waiting: d.items.length,
    model: d.model || modelFor(item, c), title: titleFor(item), prompt: promptFor(item, c) };
}

// ---------------------------------------------------------------- install (the Antigravity App's automation, P2-302)
export const sidecarFile = (home = os.homedir()) => path.join(home, '.gemini', 'config', 'sidecars', SIDECAR_NAME, 'sidecar.json');
function automationSpec({ home = os.homedir(), c = config() } = {}) {
  const at = automationRoot();
  const root = at.root, node = at.node || workerNode({ root });
  let tz = 'UTC'; try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch {}
  const as = c && c.automation_schedule && typeof c.automation_schedule === 'object' ? c.automation_schedule : {};
  const schedule = typeof as.default === 'string' && /^[0-9*/,\- ]{9,80}$/.test(as.default.trim()) && as.default.trim().split(/\s+/).length === 5 ? as.default.trim() : DEFAULT_SCHEDULE;
  const words = schedule === (as.default || '').trim() && typeof as.default_words === 'string' ? oneLine(as.default_words).slice(0, 80) : schedule === DEFAULT_SCHEDULE ? 'every 30 minutes from 09:00 to 21:30' : '';
  return { root, node, schedule, words, car: sidecarFor({ root, node, tz, schedule, words, home }), file: sidecarFile(home) };
}
// Writes the automation file with a script, so no Gemini chat is spent on it (the old setup chat made 395 model calls).
// Never switches it on and never edits Antigravity's settings: the owner switches it on in the App's Automations.
// An existing file that differs is kept beside it as sidecar.json.bak-<time>.
export function install({ home = os.homedir(), dryRun = false, now = new Date(), c = config() } = {}) {
  const spec = automationSpec({ home, c });
  const text = JSON.stringify(spec.car, null, 2) + '\n';
  let before = null; try { before = fs.readFileSync(spec.file, 'utf8'); } catch {}
  const same = before === text;
  if (!path.isAbsolute(spec.node)) return { ok: false, file: spec.file, reason: `node's full path was not found on this computer (got "${spec.node}")` };
  if (dryRun || same) return { ok: true, file: spec.file, written: false, same, backup: null, dryRun };
  let backup = null;
  if (before != null) {
    const b0 = `${spec.file}.bak-${now.toISOString().replace(/[-:]/g, '').slice(0, 15)}`;
    backup = b0; for (let i = 2; fs.existsSync(backup); i++) backup = `${b0}-${i}`;   // two installs in one second keep both backups
    fs.copyFileSync(spec.file, backup);
  }
  fs.mkdirSync(path.dirname(spec.file), { recursive: true });
  const tmp = `${spec.file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text); fs.renameSync(tmp, spec.file);
  return { ok: true, file: spec.file, written: true, same: false, backup, dryRun: false };
}
const INSTALL_NEXT = `Switch it on in the Antigravity App: Automations, "${DISPLAY_NAME}". The Antigravity IDE runs no automations; there the W panel tells you when a task waits and opens a new chat for it.`;

// ---------------------------------------------------------------- the setup text (older: asked Gemini to write the file)
const BAD_PATH = /['"\n\r()*\0]/;
const isDir = p => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const isExe = p => { try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch { return false; } };
// The folder the automation runs: the one Watchkeeper's Antigravity approvals name (wk setup writes the record), when it
// holds this file, so the started conversations' commands match the approvals word for word; else this copy.
export function automationRoot({ file = grantsRecordFile() } = {}) {
  const j = readJSON(file, null);
  if (j && typeof j.root === 'string' && path.isAbsolute(j.root) && !BAD_PATH.test(j.root) && fs.existsSync(path.join(j.root, 'bin', 'wk-dispatch.mjs'))) {
    const node = typeof j.node === 'string' && path.isAbsolute(j.node) && !BAD_PATH.test(j.node) && isExe(j.node) ? j.node : '';
    return { root: path.resolve(j.root), node };
  }
  return { root: ROOT, node: '' };
}

export function sidecarFor({ root, node, tz = 'UTC', schedule = DEFAULT_SCHEDULE, words = '', home = os.homedir(), wk = wkHome(), all = listTasks(), lookup = makeLookup() } = {}) {
  const grants = [...wkGrants({ root, node, wkHome: wk }).grants];
  const add = g => { if (!grants.includes(g)) grants.push(g); };
  for (const cmd of ['git status', 'git diff', 'git log', `${quoteArg(node)} --test`, 'node --test', 'npm test', 'python3 -m unittest']) add(`command(${cmd})`);
  if (lookup('graphify')) for (const sub of ['query', 'path', 'explain', 'update']) add(`command(graphify ${sub})`);
  const skills = path.join(defaultDest(), 'watchkeeper', 'skills');
  if (isDir(skills)) add(`read_file(${skills})`);
  const uris = [];
  const addDir = p => { if (typeof p === 'string' && path.isAbsolute(p) && !BAD_PATH.test(p) && isDir(p)) { const u = pathToFileURL(path.resolve(p)).href; if (!uris.includes(u)) uris.push(u); } };
  addDir(path.join(wk, 'worktrees'));
  for (const t of all) addDir(t.repo);
  const store = readJSON(path.join(wk, 'shared-workspace.json'), null);
  if (store && store.workspaces && typeof store.workspaces === 'object') for (const [k, e] of Object.entries(store.workspaces)) addDir((e && e.workspace) || k);
  // The owner's earlier Desk automation (never changed here): its folders, and its plain read approvals, carry over.
  const old = readJSON(path.join(home, '.gemini', 'config', 'sidecars', OLD_DESK_NAME, 'sidecar.json'), null);
  const op = old && old.agent_permissions && typeof old.agent_permissions === 'object' ? old.agent_permissions : {};
  for (const u of Array.isArray(op.workspace_uris) ? op.workspace_uris : []) { try { if (typeof u === 'string' && u.startsWith('file://')) addDir(fileURLToPath(u)); } catch {} }
  for (const g of Array.isArray(op.access_grants) ? op.access_grants : []) {
    const m = typeof g === 'string' && /^read_file\((\/[^()*'"\n\r]*)\)$/.exec(g.trim());
    if (m && m[1] !== '/' && fs.existsSync(m[1])) add(`read_file(${m[1]})`);
  }
  const zone = /^[A-Za-z0-9_+/-]{1,64}$/.test(tz) ? tz : 'UTC';
  return {
    builtin: 'schedule',
    args: [`CRON_TZ=${zone} ${schedule}`, node, path.join(root, 'bin', 'wk-dispatch.mjs'), '--from-automation'],
    restart_policy: 'always',
    display_name: DISPLAY_NAME,
    description: `${words ? `${words[0].toUpperCase()}${words.slice(1)} (${zone})` : `On the schedule ${schedule} (${zone})`}, checks Watchkeeper's queue without Gemini and starts one Gemini chat only when work waits.`,
    agent_permissions: { access_grants: grants, workspace_uris: uris },
  };
}

export function setupPrompt({ home = os.homedir(), now = new Date(), c = config() } = {}) {
  const { root, node, schedule, words, car, file } = automationSpec({ home, c });
  const v = version();
  const lines = [
    `Please set up Watchkeeper's queue check${v ? ` (Watchkeeper ${v})` : ''}: an Antigravity automation that checks Watchkeeper's queue ${words || `on the schedule ${schedule}`} without using Gemini, and starts one Gemini chat only when work waits. Do these steps in order.`,
    '',
    `1. Create this file with exactly this content (make the folder if it is missing): ${file}`,
    '```json', JSON.stringify(car, null, 2), '```',
    '2. Do not switch the automation on, and do not edit user_config.json: I switch it on myself.',
    `3. If an automation named "Watchkeeper Gemini Desk" exists, leave its file as it is and remind me to keep it switched off: it starts a Gemini chat on every run, even when nothing waits.`,
    '4. If this conversation has a Watchkeeper timer made with /schedule, cancel it: manage_task with Action "list", then Action "kill" with its TaskId.',
    `5. Test it once (it only reads and starts nothing): ${quoteArg(node)} ${quoteArg(path.join(root, 'bin', 'wk-dispatch.mjs'))} --dry-run`,
    `6. Reply with what the test printed and this line: "Now switch on ${DISPLAY_NAME} here: [Open Automations Dashboard](sidecar://dashboard)". Then stop.`,
  ];
  if (!path.isAbsolute(node)) lines.push('', `Note: Watchkeeper could not find node's full path on this computer. In step 1, put the output of "command -v node" ("where node" on Windows) in place of "${node}".`);
  return lines.join('\n');
}

// ---------------------------------------------------------------- command line
const isMain = (() => { try { return !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) {
  const args = process.argv.slice(2), json = args.includes('--json');
  let code = 0;
  try {
    if (args[0] === 'prompt') console.log(setupPrompt());
    else if (args[0] === 'next') {
      const n = nextFor();
      console.log(json ? JSON.stringify(n) : n.ok ? `Next for Gemini: "${n.item.title}" (model ${n.model}). Start it in a new chat from the W panel.` : n.reason);
    } else if (args[0] === 'install') {
      const r = install({ dryRun: args.includes('--dry-run') });
      if (!r.ok) { console.error(`wk-dispatch: could not write the automation file: ${r.reason}.`); code = 1; }
      else console.log(r.dryRun ? (r.same ? `Dry run: ${r.file} is up to date.` : `Dry run: would write ${r.file}.`) : r.same ? `${r.file} is up to date. ${INSTALL_NEXT}` : `Wrote ${r.file}${r.backup ? ` (the earlier file is kept as ${path.basename(r.backup)})` : ''}. ${INSTALL_NEXT}`);
    }
    else if (args[0] === 'status') { const s = statusOf(); console.log(json ? JSON.stringify(s) : s.line); }
    else if (args.includes('--dry-run')) {
      const prev = readJSON(lastFile(), null);
      const d = decide({ records: prev && prev.items && typeof prev.items === 'object' ? prev.items : {} });
      const bin = findAgentapi();
      const o = { outcome: d.outcome, reason: d.reason || null, item: d.item ? { kind: d.item.kind, id: d.item.id, title: d.item.title } : null, model: d.model || null, next_at: d.next_at || null, waiting: (d.items || []).length, agentapi: bin };
      console.log(json ? JSON.stringify(o) : `Dry run, nothing started: ${describe(o)} Antigravity's agentapi: ${bin ? 'found' : 'not found'}.`);
    } else if (args.includes('--from-automation')) {
      if (process.env.CLAUDECODE && !process.env.WK_AGENTAPI) { console.error(GUARD_MSG); code = 2; }
      else {
        // WK_AGENTAPI_TIMEOUT_MS: tests only (it counts only with a fake agentapi in WK_AGENTAPI).
        const tmo = Number(process.env.WK_AGENTAPI_TIMEOUT_MS), startTimeoutMs = process.env.WK_AGENTAPI && tmo > 0 ? tmo : START_TIMEOUT_MS;
        try { withLock(lockFile(), () => console.log(describe(runOnce({ startTimeoutMs }))), { waitMs: 2000, staleMs: 5 * 60e3 }); }
        catch (e) { if (!/holds the lock/.test(String(e && e.message))) throw e; }
      }
    } else { console.error(USAGE); code = 2; }
  } catch (e) {
    const msg = oneLine(e && e.message ? e.message : e).slice(0, 160);
    if (args.includes('--from-automation')) {
      try {
        const prev = readJSON(lastFile(), null);
        writeFile(lastFile(), JSON.stringify({ time: new Date().toISOString(), command: 'dispatch', outcome: 'error', reason: msg, item: null, model: null, conversation: null, note: null, next_at: null, items: prev && prev.items && typeof prev.items === 'object' ? prev.items : {} }) + '\n');
      } catch {}
    }
    console.error(`wk-dispatch: ${msg}`); code = 1;
  }
  process.exitCode = code;
}
