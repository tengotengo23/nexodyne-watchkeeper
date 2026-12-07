#!/usr/bin/env node
// P2-305 R1: the safety check of every Claude tab and job. hooks/hooks.json runs it on PreToolUse and Stop, in one node process
// with no python (core/hook_bus.py runs only the extras there):
//   PreToolUse: the Stop switch first (only read-only tools while ~/.wk/KILL exists), then every rule of bin/wk-guard.mjs.
//   Stop:       nothing while the Stop switch is on (as before); otherwise the evidence gate of bin/wk-evidence.mjs.
// A deny exits 2 with a plain reason on stderr (Stop also prints {"decision":"block"} on stdout).
// Stop is the only Stop hook, and it starts the extras itself (--then <plugin>/core/hook_bus.py): Claude Code runs all the hooks of
// one event at the same time, so a second Stop hook would run alongside the gate, not after it (review of R1, must-fix 1). The
// extras (the continue-file check of bin/wk-handoff.mjs, the graph sync, the scans, the Gemini bridge) start only once the gate lets
// the stop through, never on a stop it blocks or on a failed check: as before R1, when hook_bus.py ran the gate first. They get the
// hook's own input; their output is passed on. While the Stop switch is on they still start, with --stop-switch, and do only what
// they did then (the clipboard copy of a rewritten prompt). An extra that fails, cannot start or runs longer than EXTRAS_MS is
// logged in ~/.wk/logs/hook-errors.log and never blocks: the stop goes on without its output.
// When the check itself fails (a file that cannot load, an error outside the guard's own rules, an unknown event):
//   - inside a job (WK_CLAUDE_JOB or WK_ENGINE set) it blocks;
//   - in the owner's tabs it is logged in ~/.wk/logs/hook-errors.log and the call goes through, with a visible warning, for seven
//     days after the first run on this Mac (the date is kept in ~/.wk/hook-first-run); after that it blocks. The plan chose this
//     week (PLAN R1); the owner sees every such call three times: the warning on the call, a line of /wk doctor (which then
//     fails) and a warning at the start of the next tab (core/safety_log.py counts them). GRACE_DAYS = 0 ends the week.
//   - a failed Stop blocks at most once per turn (stop_hook_active), so a broken check cannot keep a session running forever.
// The guard's own errors, a broken policy included, stay denies as they always were (fail closed). WK_HOOK_TEST_CRASH=1 makes the
// check fail on purpose after the Stop switch, for the tests. Only node's own modules load before the try below, so even a broken
// bin/lib.mjs ends in these rules, never in a bare node error.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const DAY = 86400000, GRACE_DAYS = 7;
// the Stop extras' time: hooks/hooks.json gives the Stop hook 600 s (the default the extras had before R1), 30 s more than this,
// so the hook stops slow extras itself, logs it and lets the stop through before Claude Code would cancel the whole hook
const EXTRAS_MS = 570000;
const READ_ONLY = ['Read', 'Grep', 'Glob', 'LS', 'NotebookRead'];   // the same fixed set as bin/lib.mjs; the guard may narrow it, never widen it
const IN_PROCESS = Symbol.for('watchkeeper.hook.in-process');      // tells bin/wk-guard.mjs and bin/wk-evidence.mjs not to run as scripts
const event = String(process.argv[2] || '');
const wkHome = () => process.env.WK_HOME || path.join(os.homedir(), '.wk');
const markerFile = () => path.join(wkHome(), 'hook-first-run');
const errLog = () => path.join(wkHome(), 'logs', 'hook-errors.log');
const inJob = () => Boolean(process.env.WK_CLAUDE_JOB || process.env.WK_ENGINE);
const day = ms => new Date(ms).toISOString().slice(0, 10);

// write synchronously, then exit: a pipe write from process.stdout may still be pending when process.exit runs
function finish(code, out = '', err = '') {
  for (const [fd, s] of [[1, out], [2, err]]) if (s) { try { fs.writeSync(fd, s.endsWith('\n') ? s : s + '\n'); } catch {} }
  process.exit(code);
}
// the Stop switch: ~/.wk/KILL (the file config/gates.json names) or $WK_HOME/KILL (the file core/hook_bus.py reads); a stat error
// other than "not there" counts as on, as in bin/lib.mjs
function stopSwitch() {
  for (const f of new Set([path.join(os.homedir(), '.wk', 'KILL'), path.join(wkHome(), 'KILL')])) {
    try { fs.statSync(f); return f; } catch (e) { if (!['ENOENT', 'ENOTDIR'].includes(e.code)) return f; }
  }
  return null;
}
function markFirstRun() {
  try { fs.statSync(markerFile()); return; } catch (e) { if (e.code !== 'ENOENT') return; }
  try {
    fs.mkdirSync(wkHome(), { recursive: true });
    fs.writeFileSync(markerFile(), new Date().toISOString() + '\n', { flag: 'wx', mode: 0o600 });
  } catch { /* another run wrote it first, or ~/.wk cannot be written: then the start date cannot be read and a failure blocks */ }
}
// the end of the first week, or 0 when the start date cannot be read (or lies more than a day ahead)
function graceEnd(now) {
  try {
    const t = Date.parse(fs.readFileSync(markerFile(), 'utf8').trim());
    return Number.isFinite(t) && t <= now + DAY ? t + GRACE_DAYS * DAY : 0;
  } catch { return 0; }
}
const clean = e => String(e?.message ?? e).replace(/\s+/g, ' ').replace(/[A-Za-z0-9+=_-]{32,}/g, '[long token hidden]').trim().slice(0, 300);
function logError(line) {
  try {
    fs.mkdirSync(path.dirname(errLog()), { recursive: true });
    fs.appendFileSync(errLog(), `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
  } catch {}
}
// tests only: honoured only while WK_HOME is a temporary folder outside the account's home (as bin/lib.mjs tempHome, inlined
// because only node's own modules load before the try), so the setting can never open the first week's grace on the real ~/.wk
const testHome = () => {
  const real = p => { try { return fs.realpathSync(p); } catch { return null; } };
  const within = (p, d) => p.startsWith(d.endsWith(path.sep) ? d : d + path.sep);
  const wk = process.env.WK_HOME ? real(process.env.WK_HOME) : null, t = real(os.tmpdir());
  if (!wk || !t || !within(wk, t)) return false;
  let own = null; try { own = real(os.userInfo().homedir); } catch {}
  return !(own && (wk === own || within(wk, own)));
};
const testCrash = () => { if (process.env.WK_HOOK_TEST_CRASH === '1' && testHome()) throw new Error('test crash (WK_HOOK_TEST_CRASH=1)'); };

// P2-305 INT (review of R1, should-fix 2): what went through unchecked, in plain words for the owner. The first week's note names
// the tool, so the owner sees at once what was not checked; core/safety_log.py counts these calls for the doctor (/wk doctor) and
// for a warning at the start of the next tab. The log line below keeps its form: that module reads it.
function unchecked(ev) {
  if (event === 'Stop') return 'this stop was not checked (no evidence check)';
  const tool = event === 'PreToolUse' && typeof ev?.tool_name === 'string' ? ev.tool_name.replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 60) : '';
  return tool ? `this ${tool} call was not checked` : 'this call was not checked';
}
function failed(ev, e) {
  try {
    const now = Date.now(), what = clean(e) || 'unknown error', job = inJob();
    const ev0 = event.replace(/[^A-Za-z]/g, '').slice(0, 30) || 'no-event', where = `${ev0} ${job ? 'job' : 'tab'}`;
    const end = job ? 0 : graceEnd(now);
    if (!job && now < end) {
      logError(`${where}: the check failed (${what}); allowed, first week until ${day(end)}`);
      finish(0, JSON.stringify({ systemMessage: `Watchkeeper warning: ${unchecked(ev)}. The safety check itself failed (${what}). Until ${day(end)}, its first week on this Mac, a check that fails is only logged (${errLog()}) and the ${event === 'Stop' ? 'stop' : 'call'} goes through; after that it blocks.${event === 'PreToolUse' ? ' The Stop switch still works.' : ''} To see the state: /wk doctor.` }));
    }
    if (event === 'Stop' && ev.stop_hook_active === true) {
      logError(`${where}: the check failed (${what}); allowed, a failure already blocked this stop once`);
      finish(0, '', `watchkeeper: the safety check failed again (${what}); the stop goes through. Details: ${errLog()}.`);
    }
    const why = job ? 'inside a job a failure blocks'
      : end ? `its first week, when a failure was only logged, ended on ${day(end)}`
      : 'the start date of its first week cannot be read, so a failure blocks';
    logError(`${where}: the check failed (${what}); blocked`);
    const reason = `watchkeeper blocked (check failed): the safety check itself failed (${what}); ${why}. Details: ${errLog()}.`;
    if (event === 'Stop') finish(2, JSON.stringify({ decision: 'block', reason }), reason);
    finish(2, '', reason);
  } catch {
    if (event === 'Stop' && ev?.stop_hook_active === true) finish(0);
    finish(2, '', 'watchkeeper blocked (check failed): the safety check failed and could not report why.');
  }
}

async function preToolUse(ev) {
  const tool = typeof ev.tool_name === 'string' ? ev.tool_name : '';
  const kill = stopSwitch();
  if (kill && !READ_ONLY.includes(tool)) {
    const msg = `kill switch ${kill} is on: only ${READ_ONLY.join(', ')} may run. The owner removes the file to resume.`;
    try { (await import('./lib.mjs')).logBlock('kill', msg); } catch {}
    finish(2, '', `watchkeeper blocked (kill): ${msg}`);
  }
  testCrash();
  const { check } = await import('./wk-guard.mjs');
  const r = check(ev);
  if (r) finish(2, '', r.line);
  finish(0);
}
// the extras script after --then (hooks/hooks.json names core/hook_bus.py), '' when it is missing after the flag, null without it
function thenScript() {
  const i = process.argv.indexOf('--then', 3);
  return i < 0 ? null : String(process.argv[i + 1] || '');
}
// WK_HOOK_EXTRAS_TIMEOUT_MS may only shorten the extras' time (the tests use it), never lengthen it
function extrasMs() {
  const n = Number(process.env.WK_HOOK_EXTRAS_TIMEOUT_MS);
  return Number.isInteger(n) && n >= 50 && n < EXTRAS_MS ? n : EXTRAS_MS;
}
// P2-305 INT: the extras call no model, so they get this process's environment without any name that reads as a login, key, token,
// password, cookie or agent socket (inside a job the hook's own environment holds the plan's login, CLAUDE_CODE_OAUTH_TOKEN).
// The two patterns are helperEnv's in bin/lib.mjs, copied here because only node's own modules may load in this file outside
// the guard and the gate (a test keeps the copies equal). python3 itself is still found through PATH, as in hooks/hooks.json's
// other events: the same Python must run both, and it has no fixed place (/usr/bin, Homebrew, pyenv).
const SECRET_NAME = /TOKEN|SECRET|PASSW|PASSPHRASE|CREDENTIAL|KEY|COOKIE|AUTH_SOCK|_AUTH$|^(?:ANTHROPIC|OPENAI|GEMINI|GOOGLE|AWS|AZURE|STRIPE|GH|GITHUB|CLOUDFLARE|CF|NPM_CONFIG|SSH|GPG)_/i;
const PATH_SETTING = /^WK_(?:[A-Z0-9_]+_(?:DIR|FILE)|SECRET_SCAN|SSH_KEYGEN)$/;
function extrasEnv() {
  const e = {};
  for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string' && (PATH_SETTING.test(k) || !SECRET_NAME.test(k))) e[k] = v;
  return e;
}
// python3 <script> Stop --extras [--stop-switch], with the hook's own input. Their answer when they end well; otherwise nothing, and
// one line in the error log: an extra never blocks, and never stops the stop.
function runExtras(script, raw, switchOn) {
  const where = `Stop extras: python3 ${path.basename(script) || '(no script)'}`, ms = extrasMs();
  try {
    if (!script) throw new Error('--then names no script in hooks/hooks.json');
    const r = spawnSync('python3', [script, 'Stop', '--extras', ...(switchOn ? ['--stop-switch'] : [])], {
      input: raw, encoding: 'utf8', timeout: ms, killSignal: 'SIGKILL', maxBuffer: 4 << 20, windowsHide: true, env: extrasEnv(),
    });
    if (!r.error && r.status === 0) return { out: r.stdout || '', err: (r.stderr || '').trim() };
    const why = r.error?.code === 'ETIMEDOUT' ? `took longer than ${ms / 1000} s and was stopped`
      : r.error ? `failed (${clean(r.error)})`
      : r.signal ? `was stopped by ${r.signal}`
      : `exited ${r.status} (${clean(String(r.stderr || '').trim().split('\n').pop()) || 'no message'})`;   // a traceback ends in its error
    logError(`${where} ${why}; the stop goes on without them`);
  } catch (e) {
    logError(`${where} failed (${clean(e) || 'unknown error'}); the stop goes on without them`);
  }
  return { out: '', err: '' };
}
async function stop(ev, raw) {
  const switchOn = Boolean(stopSwitch());
  let note = '';
  if (!switchOn) {                   // as before: no gate while the Stop switch is on
    testCrash();
    const { gate } = await import('./wk-evidence.mjs');
    const r = gate(ev);
    if (r.block) finish(2, JSON.stringify({ decision: 'block', reason: r.reason }), r.reason);   // no extras on a blocked stop
    note = r.note || '';
  }
  const script = thenScript();
  const x = script === null ? { out: '', err: '' } : runExtras(script, raw, switchOn);
  finish(0, x.out, [note, x.err].filter(Boolean).join('\n'));
}

let ev = {}, raw = '';
try {
  markFirstRun();
  try { raw = fs.readFileSync(0, 'utf8'); } catch { /* no input */ }
  try { const o = JSON.parse(raw || '{}'); if (o && typeof o === 'object' && !Array.isArray(o)) ev = o; } catch { /* no input: the guard denies a call without a tool name */ }
  globalThis[IN_PROCESS] = true;
  if (event === 'PreToolUse') await preToolUse(ev);
  else if (event === 'Stop') await stop(ev, raw);
  else throw new Error(`unknown event "${event.slice(0, 40)}"; wk-hook runs on PreToolUse and Stop`);
} catch (e) { failed(ev, e); }
