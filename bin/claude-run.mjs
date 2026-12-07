#!/usr/bin/env node
// claude-run (P2-305 R2): the one place that builds a `claude -p` command line. Every headless Claude Code call that
// Watchkeeper starts goes through runClaude() below, or through this file's CLI for shell callers, so each call gets the
// same settings (test/r2-builders.test.mjs lists the builders that are left and fails on a new one; R10 moves them here):
//   - the parent Claude session's variables and API keys are not passed on: the call uses the Claude plan's login
//     (CLAUDE_CODE_OAUTH_TOKEN, that login, stays), so it never bills an API account;
//   - WK_CLAUDE_JOB marks the call as a job (the caller's job id when it gives one, else 1), so no job starts another;
//     WK_GRAPHIFY_DEFAULT=0: Graphify does not warm up at the start and sync at the end of every call; REPROMPT_INTERNAL_CALL=1:
//     Re-Prompt's hook leaves the prompt as sent;
//   - the prompt goes on stdin, never on the command line (where ps shows it to every process);
//   - the permission mode is auto unless the caller names another; bypassPermissions is refused;
//   - Watchkeeper's own plugin (this checkout, so its hooks and safety check run inside the call) is loaded with
//     --plugin-dir; a caller may name another plugin folder, or turn it off with pluginDir: false. A folder without
//     .claude-plugin/plugin.json is refused, so no call runs believing the checks are on when they are not.
// runClaude({kind, model, effort, prompt, cwd, env, timeoutMs, resume, pluginDir, jsonSchema, ...}) resolves to
//   {code, sessionId, costUsd, modelUsage, resultText, ...}. code -1: the call was refused before it ran, or Claude Code
//   could not start (err says which). It never throws. A caller that may end while Claude runs calls endLive() on exit.
// CLI: node bin/claude-run.mjs --model <model> [options] < prompt   (--help lists the options)
//   Exit: 0 done, 1 failed, 2 bad input, 3 the Stop switch is on (or it stopped the call), 124 timed out.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { gates, killOn, killFile, helperEnv } from './lib.mjs';

const SELF = fileURLToPath(import.meta.url);
export const KIND_RE = /^[a-z][a-z0-9-]{0,31}$/;
const MODEL_RE = /^[A-Za-z0-9][\w.:[\]-]{0,79}$/;
const WORD_RE = /^[A-Za-z][A-Za-z-]{0,23}$/;
const SESSION_RE = /^[\w-]{1,100}$/;
const LEDGER_ITEM_RE = /^[\w .:/-]{1,100}$/;
export const PERMISSION_MODES = Object.freeze(['auto', 'acceptEdits', 'dontAsk', 'manual', 'plan']);   // never bypassPermissions
const FORMATS = ['stream-json', 'json'];
export const DEFAULT_TIMEOUT_MS = 120 * 60e3;
export const PLUGIN_ROOT = path.resolve(path.dirname(SELF), '..');   // this checkout: Watchkeeper's plugin
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
// a value that cannot turn into an option of its own or break the command line
const plainArg = s => typeof s === 'string' && s.length > 0 && s.length <= 4096 && !s.startsWith('-') && !/[\u0000-\u001f\u007f]/.test(s);
export const looksSecret = (text, patterns = []) => patterns.some(p => { try { return new RegExp(p).test(text); } catch { return false; } });

// Antigravity's agent shell may not have ~/.local/bin on PATH, where Claude Code's installer puts `claude`
export function findClaude(env = process.env) {
  const dirs = [...String(env.PATH || '').split(path.delimiter).filter(Boolean), path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  for (const d of dirs) { const p = path.join(d, 'claude'); try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* next */ } }
  return 'claude';
}

// ---------------------------------------------------------------- the environment
const PARENT_VARS = /^(CLAUDECODE$|CLAUDE_CODE_|CLAUDE_PID$|CLAUDE_AGENT_|CLAUDE_EFFORT$|CLAUDE_PROJECT_DIR$|ANTHROPIC_)/;
// without the parent Claude session's variables and without API keys; CLAUDE_CODE_OAUTH_TOKEN is the plan's login and stays
export function cleanEnv(base = process.env) {
  const e = {};
  for (const [k, v] of Object.entries(base || {})) if (v !== undefined && (k === 'CLAUDE_CODE_OAUTH_TOKEN' || !PARENT_VARS.test(k))) e[k] = v;
  return e;
}
// The no-model helper (P2-305 R0, added at the merge): Claude Code's own answer to --version or --help, from the program
// jobs run (WK_CLAUDE_BIN, else claude found on PATH). Only these two arguments ever start it: no prompt, no model, no
// cost. It gives { ok, bin, out, why }.
export function claudeInfo(arg, env = process.env) {
  const bin = env.WK_CLAUDE_BIN || findClaude(env);
  if (arg !== '--version' && arg !== '--help') return { ok: false, bin, out: '', why: 'claudeInfo asks only --version or --help; nothing ran' };
  // P2-305 INT: no model is called, so the program gets no login either: helperEnv drops CLAUDE_CODE_OAUTH_TOKEN, which cleanEnv
  // keeps for the calls that do need the plan's login, and every other name that reads as a key or a token
  const r = spawnSync(bin, [arg], { encoding: 'utf8', env: helperEnv(cleanEnv(env)), timeout: 20000, maxBuffer: 4 * 1024 * 1024 });
  if (r.error) return { ok: false, bin, out: '', why: r.error.code === 'ENOENT' ? `${bin} was not found` : `${bin} ${arg} did not run (${r.error.code || r.error.message})` };
  if (r.status !== 0) return { ok: false, bin, out: '', why: `${bin} ${arg} ended with ${r.status === null ? `signal ${r.signal}` : `code ${r.status}`}` };
  return { ok: true, bin, out: String(r.stdout || '').trim() ? r.stdout : String(r.stderr || ''), why: null };
}
// the markers every call carries
export function jobEnv(env = {}) {
  const e = { ...env };
  if (!e.WK_CLAUDE_JOB) e.WK_CLAUDE_JOB = '1';
  e.WK_GRAPHIFY_DEFAULT = '0';
  e.REPROMPT_INTERNAL_CALL = '1';
  return e;
}

// ---------------------------------------------------------------- the command line
// The plugin folder a call loads: this checkout unless the caller names another; none only for pluginDir: false.
export const pluginDirOf = o => (o.pluginDir === false ? null : o.pluginDir ?? PLUGIN_ROOT);
// The plugin's name in <folder>/.claude-plugin/plugin.json, or null.
export function pluginName(dir) {
  try { const j = JSON.parse(fs.readFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), 'utf8')); return isObj(j) && typeof j.name === 'string' && j.name ? j.name : null; }
  catch { return null; }
}
// Why these options cannot make a command line, or null.
export function argvProblem(o) {
  if (!isObj(o)) return 'the options are missing';
  if (o.kind !== undefined && !(typeof o.kind === 'string' && KIND_RE.test(o.kind))) return 'kind takes one short lower-case word (task, upkeep, ask ...)';
  if (typeof o.model !== 'string' || !MODEL_RE.test(o.model)) return 'model takes a model name or alias (opus, claude-fable-5-1 ...)';
  if (o.effort != null && !(typeof o.effort === 'string' && WORD_RE.test(o.effort))) return 'effort takes one word (low, medium, high, xhigh, max)';
  if (o.permissionMode != null && !PERMISSION_MODES.includes(o.permissionMode)) return `the permission mode takes one of ${PERMISSION_MODES.join(', ')} (never bypassPermissions)`;
  if (o.outputFormat != null && !FORMATS.includes(o.outputFormat)) return 'the output format takes stream-json or json';
  if (o.resume != null && !(typeof o.resume === 'string' && SESSION_RE.test(o.resume))) return 'resume takes a session id';
  if (o.appendSystemPromptFile != null && !plainArg(o.appendSystemPromptFile)) return 'the system prompt file takes a path';
  if (o.allowedTools != null && !(Array.isArray(o.allowedTools) && o.allowedTools.length > 0 && o.allowedTools.every(plainArg))) return 'allowed tools take a list of tool names';
  if (o.jsonSchema != null && !isObj(o.jsonSchema)) return 'the JSON schema must be an object';
  if (o.maxBudgetUsd != null && !(typeof o.maxBudgetUsd === 'number' && Number.isFinite(o.maxBudgetUsd) && o.maxBudgetUsd > 0)) return 'the budget takes an amount in US dollars above 0';
  if (o.pluginDir != null && o.pluginDir !== false && !(plainArg(o.pluginDir) && path.isAbsolute(o.pluginDir))) return 'the plugin folder takes an absolute path (or false: no plugin)';
  return null;
}
// Why this call cannot run, or null.
export function runProblem(o) {
  const bad = argvProblem(o); if (bad) return bad;
  if (typeof o.prompt !== 'string' || !o.prompt.trim()) return 'the prompt is empty';
  if (o.cwd != null) {
    try { if (!fs.statSync(o.cwd).isDirectory()) return `${o.cwd} is not a folder`; } catch { return `the folder ${o.cwd} does not exist`; }
  }
  const pd = pluginDirOf(o);
  if (pd && !pluginName(pd)) return `the plugin folder ${pd} holds no .claude-plugin/plugin.json with a name, so Watchkeeper's checks would not load`;
  if (o.timeoutMs != null && !(typeof o.timeoutMs === 'number' && o.timeoutMs > 0)) return 'the time limit takes milliseconds above 0';
  return null;
}
// The argv after `claude`. The prompt is not in it: runClaude writes it to stdin.
export function claudeArgv(o) {
  const bad = argvProblem(o); if (bad) throw new Error(`claude-run: ${bad}`);
  const fmt = o.outputFormat || 'stream-json';
  const a = ['-p', '--model', o.model];   // the one `claude -p` builder
  if (o.effort) a.push('--effort', o.effort);
  a.push('--permission-mode', o.permissionMode || 'auto', '--output-format', fmt);
  if (fmt === 'stream-json') a.push('--verbose');   // claude -p needs it for stream-json
  const pd = pluginDirOf(o);
  if (pd) a.push('--plugin-dir', pd);   // Watchkeeper's hooks run inside the call
  if (o.appendSystemPromptFile) a.push('--append-system-prompt-file', o.appendSystemPromptFile);
  if (o.jsonSchema) a.push('--json-schema', JSON.stringify(o.jsonSchema));
  if (o.maxBudgetUsd != null) a.push('--max-budget-usd', String(o.maxBudgetUsd));
  if (o.allowedTools) a.push('--allowedTools', ...o.allowedTools);   // variadic: nothing positional may follow it
  if (o.resume) a.push('--resume', o.resume);
  return a;
}

// ---------------------------------------------------------------- the call
// The Claude processes that run now, each the leader of its own process group.
const live = new Set();
const killGroup = (child, sig) => { try { if (process.platform === 'win32') child.kill(sig); else process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch { /* gone */ } } };
export const endLive = () => { for (const c of live) if (c.pid) killGroup(c, 'SIGKILL'); };

// opts beyond the contract: bin (else WK_CLAUDE_BIN, else claude found on PATH), permissionMode, outputFormat,
// appendSystemPromptFile, allowedTools, maxBudgetUsd, shouldStop() (a reason to stop, polled every pollMs), onToolUse(block,
// {nested}) (nested: a helper's own call), onSpawn(pid), handleSignals (SIGTERM, SIGINT and SIGHUP end the call, not the caller).
export function runClaude(opts) {
  const o = isObj(opts) ? opts : {};
  const kind = typeof o.kind === 'string' ? o.kind : 'task';
  const none = { code: -1, sessionId: null, costUsd: null, modelUsage: null, resultText: null, isError: true, structured: null,
    result: null, signals: [], tools: 0, timedOut: false, stopped: null, err: '', argv: null, kind, refused: false };
  const bad = runProblem(o);
  if (bad) return Promise.resolve({ ...none, err: bad, refused: true });
  const argv = claudeArgv(o);
  const env = jobEnv(cleanEnv(o.env || process.env));
  const bin = o.bin || process.env.WK_CLAUDE_BIN || findClaude(process.env);
  const timeoutMs = o.timeoutMs == null ? DEFAULT_TIMEOUT_MS : o.timeoutMs;
  const onToolUse = typeof o.onToolUse === 'function' ? o.onToolUse : () => {};
  const onSpawn = typeof o.onSpawn === 'function' ? o.onSpawn : () => {};
  const shouldStop = typeof o.shouldStop === 'function' ? o.shouldStop : null;
  const pollMs = Number(o.pollMs) > 0 ? Number(o.pollMs) : 5000;
  return new Promise(resolve => {
    let child;
    try { child = spawn(bin, argv, { cwd: o.cwd || process.cwd(), env, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' }); }
    catch (e) { resolve({ ...none, argv, err: String(e.message) }); return; }
    if (child.pid) { live.add(child); try { onSpawn(child.pid); } catch { /* the caller's own note */ } }
    let buf = '', err = '', result = null, sessionId = null, tools = 0, timedOut = false, stopped = null, done = false;
    const signals = [];
    const end = () => { killGroup(child, 'SIGTERM'); setTimeout(() => { if (!done) killGroup(child, 'SIGKILL'); }, 5000).unref(); };
    const t = setTimeout(() => { timedOut = true; end(); }, Math.max(1000, timeoutMs));
    const iv = shouldStop ? setInterval(() => { if (stopped) return; const s = shouldStop(); if (s) { stopped = s; end(); } }, pollMs) : null;
    const onSignal = () => { if (!stopped) { stopped = 'the job runner was ended'; end(); } };
    const sigs = o.handleSignals ? ['SIGTERM', 'SIGINT', 'SIGHUP'] : [];
    for (const s of sigs) process.on(s, onSignal);
    const handle = line => {
      const s = line.trim(); if (!s) return;
      let e; try { e = JSON.parse(s); } catch { return; }
      if (!isObj(e)) return;
      if (e.type === 'system' && e.subtype === 'init' && typeof e.session_id === 'string') sessionId = e.session_id;
      if (e.type === 'result') { result = e; signals.push(e); if (typeof e.session_id === 'string') sessionId = e.session_id; }
      if (e.type === 'rate_limit_event') signals.push(e);
      if (e.type === 'assistant' && e.message) {
        if (e.message.model === '<synthetic>') signals.push(e);
        // a helper's own calls carry parent_tool_use_id: they are counted, and passed on as nested
        if (Array.isArray(e.message.content)) for (const c of e.message.content) if (c && c.type === 'tool_use') { tools++; try { onToolUse(c, { nested: Boolean(e.parent_tool_use_id) }); } catch { /* the caller's own note */ } }
      }
    };
    child.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); handle(line); } });
    child.stderr.on('data', d => { err += d; if (err.length > 20000) err = err.slice(-20000); });
    const finish = code => {
      if (done) return; done = true;
      live.delete(child);
      if (buf.trim()) handle(buf);
      clearTimeout(t); if (iv) clearInterval(iv);
      for (const s of sigs) process.removeListener(s, onSignal);
      const r = result;
      resolve({ code, sessionId, costUsd: r && typeof r.total_cost_usd === 'number' ? r.total_cost_usd : null,
        modelUsage: r && isObj(r.modelUsage) ? r.modelUsage : null, resultText: r && typeof r.result === 'string' ? r.result : null,
        isError: !r || Boolean(r.is_error) || code !== 0, structured: r && r.structured_output !== undefined ? r.structured_output : null,
        result: r, signals, tools, timedOut, stopped, err, argv, kind, refused: false });
    };
    child.on('error', e => { err += String(e.message); finish(-1); });
    child.on('close', code => finish(code));
    child.stdin.on('error', () => { /* Claude ended before reading it all: its result says why */ });
    child.stdin.end(o.prompt);
  });
}

// ---------------------------------------------------------------- the cost ledger (the W panel and wk-ledger summary read it)
export const ledgerFile = () => process.env.WK_LEDGER || path.join(path.resolve(process.env.WK_HOME || path.join(os.homedir(), '.wk')), 'ledger.jsonl');
// the CLI can add small calls of its own (a Haiku side call next to the main answer), so a row names the costliest model
export const mainModel = mu => { const e = isObj(mu) ? Object.entries(mu).filter(([, v]) => isObj(v)) : []; return e.length ? e.reduce((a, b) => ((+b[1].costUSD || 0) > (+a[1].costUSD || 0) ? b : a))[0] : null; };
export const costByModel = mu => Object.fromEntries((isObj(mu) ? Object.entries(mu) : []).filter(([, u]) => isObj(u)).map(([m, u]) => [m, Number(u.costUSD) || 0]));
// one row per call, in the shape `wk-ledger add` writes, plus the cost per model and the caller's fields (extra)
export function ledgerRow(res, extra = {}) {
  const r = isObj(res) ? res : {}, u = isObj(r.usage) ? r.usage : {};
  return { at: new Date().toISOString(), item: null, model: mainModel(r.modelUsage) || r.model || null, cost_usd: typeof r.total_cost_usd === 'number' ? r.total_cost_usd : null,
    turns: r.num_turns ?? null, in: u.input_tokens ?? null, cache_read: u.cache_read_input_tokens ?? null, cache_write: u.cache_creation_input_tokens ?? null,
    out: u.output_tokens ?? null, error: Boolean(r.is_error), p80_estimate: null, models: costByModel(r.modelUsage), ...extra };
}
export function appendLedger(row, file = ledgerFile()) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.appendFileSync(file, JSON.stringify(row) + '\n', { mode: 0o600 });
  return row;
}

// ---------------------------------------------------------------- the CLI, for shell callers
const HELP = `usage: node bin/claude-run.mjs --model <model> [options] < prompt
  Runs one headless Claude Code call (claude -p) with Watchkeeper's settings and its plugin (this checkout, loaded
  with --plugin-dir), and prints Claude's answer.
  --kind <word>                       what the call is for: task (the default), upkeep, ask ...
  --effort <level>                    low, medium, high, xhigh or max
  --cwd <folder>                      the folder Claude works in (default: this one)
  --resume <session id>               carry on in an earlier session
  --permission-mode <mode>            ${PERMISSION_MODES.join(', ')} (auto is the default; never bypassPermissions)
  --append-system-prompt-file <file>  more system prompt
  --allowed-tools <a,b>               tools approved without asking
  --json-schema <json or file>        the shape of the answer (it comes back as structured)
  --max-budget-usd <amount>           Claude Code stops the call above this cost
  --timeout-min <minutes>             the call is ended after this (default 120)
  --output-format <format>            stream-json (the default) or json
  --ledger <item>                     add the call's cost to the ledger (WK_LEDGER, else ~/.wk/ledger.jsonl) as <item>
  --json                              print {code, sessionId, costUsd, modelUsage, resultText, ...} as one line
  --dry-run                           print the command line and the markers; nothing runs
Exit: 0 done, 1 failed, 2 bad input, 3 the Stop switch is on (or it stopped the call), 124 timed out.`;
const VALUE_FLAGS = { '--model': 'model', '--kind': 'kind', '--effort': 'effort', '--cwd': 'cwd', '--resume': 'resume', '--permission-mode': 'permissionMode',
  '--append-system-prompt-file': 'appendSystemPromptFile', '--allowed-tools': 'allowedTools', '--json-schema': 'jsonSchema', '--max-budget-usd': 'maxBudgetUsd',
  '--timeout-min': 'timeoutMin', '--output-format': 'outputFormat', '--ledger': 'ledger' };
export function parseCli(argv) {
  const c = { bad: null, json: false, dryRun: false, help: false };
  const a = [...argv], seen = new Set();
  while (a.length && !c.bad) {
    const x = a.shift();
    if (Object.hasOwn(VALUE_FLAGS, x)) {
      if (seen.has(x)) { c.bad = `${x} is given twice`; break; }
      seen.add(x);
      const v = a.shift();
      if (v === undefined || v.startsWith('--')) { c.bad = `${x} needs a value`; break; }
      c[VALUE_FLAGS[x]] = v;
    } else if (x === '--json') c.json = true;
    else if (x === '--dry-run') c.dryRun = true;
    else if (x === '--help' || x === '-h') c.help = true;
    else c.bad = `unknown option ${x}`;
  }
  return c;
}
// the CLI's words as runClaude's options; throws on a value it cannot read
export function cliOptions(c) {
  const o = { kind: c.kind ?? 'task', model: c.model, effort: c.effort, resume: c.resume, permissionMode: c.permissionMode, outputFormat: c.outputFormat,
    appendSystemPromptFile: c.appendSystemPromptFile, cwd: c.cwd ? path.resolve(c.cwd) : process.cwd() };
  if (c.model === undefined) throw new Error('give the model with --model');
  if (c.allowedTools !== undefined) o.allowedTools = c.allowedTools.split(',').map(s => s.trim()).filter(Boolean);
  if (c.jsonSchema !== undefined) {
    const t = c.jsonSchema.trim().startsWith('{') ? c.jsonSchema : (() => { try { return fs.readFileSync(c.jsonSchema, 'utf8'); } catch { throw new Error(`cannot read the JSON schema file ${c.jsonSchema}`); } })();
    try { o.jsonSchema = JSON.parse(t); } catch { throw new Error('the JSON schema is not valid JSON'); }
  }
  if (c.maxBudgetUsd !== undefined) o.maxBudgetUsd = Number(c.maxBudgetUsd);
  if (c.timeoutMin !== undefined) { const n = Number(c.timeoutMin); if (!(Number.isFinite(n) && n > 0)) throw new Error('--timeout-min takes minutes above 0'); o.timeoutMs = n * 60e3; }
  if (c.ledger !== undefined && !LEDGER_ITEM_RE.test(c.ledger)) throw new Error('--ledger takes a short name for the call (letters, digits, spaces and . _ : / -)');
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o;
}

async function main(argv) {
  const c = parseCli(argv);
  if (c.help) { console.log(HELP); return 0; }
  if (c.bad) { console.error(`claude-run: ${c.bad}.\n${HELP.split('\n')[0]}`); return 2; }
  if (process.env.WK_CLAUDE_JOB) { console.error('claude-run: a Claude job cannot start another Claude call. Do the work in this session.'); return 2; }
  let o; try { o = cliOptions(c); } catch (e) { console.error(`claude-run: ${e.message}.`); return 2; }
  if (c.dryRun) {
    const bad = argvProblem(o); if (bad) { console.error(`claude-run: ${bad}.`); return 2; }
    const env = jobEnv(cleanEnv(process.env));
    console.log(JSON.stringify({ bin: process.env.WK_CLAUDE_BIN || findClaude(process.env), argv: claudeArgv(o), cwd: o.cwd, kind: o.kind,
      env: { WK_CLAUDE_JOB: env.WK_CLAUDE_JOB, WK_GRAPHIFY_DEFAULT: env.WK_GRAPHIFY_DEFAULT, REPROMPT_INTERNAL_CALL: env.REPROMPT_INTERNAL_CALL } }));
    return 0;
  }
  if (process.stdin.isTTY) { console.error('claude-run: give the prompt on stdin (node bin/claude-run.mjs --model <model> < prompt.txt).'); return 2; }
  try { o.prompt = fs.readFileSync(0, 'utf8'); } catch (e) { console.error(`claude-run: cannot read the prompt from stdin (${e.code || e.message}).`); return 2; }
  const bad = runProblem(o); if (bad) { console.error(`claude-run: ${bad}.`); return 2; }
  let g; try { g = gates({ allowMismatch: true }); } catch { g = null; }
  if (!g) { console.error('claude-run: Watchkeeper\'s policy (config/gates.json) cannot be read, so the Stop switch cannot be checked; nothing ran.'); return 1; }
  if (killOn(g)) { console.error(`claude-run: the owner has stopped Watchkeeper (the Stop switch ${killFile(g)} is on); nothing ran.`); return 3; }
  process.on('exit', endLive);   // this process ending never leaves Claude working on alone
  const r = await runClaude({ ...o, shouldStop: () => (killOn(g) ? 'the owner turned on the Stop switch' : null), handleSignals: true });
  if (c.ledger && r.result) { try { appendLedger(ledgerRow(r.result, { item: c.ledger, kind: r.kind })); } catch (e) { console.error(`claude-run: the ledger row was not written (${e.code || e.message}).`); } }
  const code = r.stopped ? (/Stop switch/.test(r.stopped) ? 3 : 1) : r.timedOut ? 124 : r.code === 0 && !r.isError ? 0 : 1;
  const why = r.stopped ? `stopped: ${r.stopped}` : r.timedOut ? 'the call timed out' : r.refused ? r.err
    : r.code === -1 ? `Claude Code could not start (${String(r.err).trim()})` : r.isError && r.resultText ? r.resultText
      : `Claude Code ended with exit ${r.code}${String(r.err).trim() ? `: ${String(r.err).trim().split('\n').pop()}` : ''}`;
  const shown = s => (looksSecret(String(s), g.secretPatterns) ? 'the error text looks like it holds a key or token, so it is not printed' : String(s).slice(0, 2000));
  if (c.json) {
    console.log(JSON.stringify({ code: r.code, sessionId: r.sessionId, costUsd: r.costUsd, modelUsage: r.modelUsage, resultText: code === 0 ? r.resultText : null,
      structured: r.structured, isError: r.isError, timedOut: r.timedOut, stopped: r.stopped, error: code === 0 ? null : shown(why), kind: r.kind }));
  } else if (code === 0) {
    process.stdout.write(r.resultText ? (r.resultText.endsWith('\n') ? r.resultText : r.resultText + '\n') : (r.structured != null ? JSON.stringify(r.structured) + '\n' : ''));
  } else console.error(`claude-run: ${shown(why)}`);
  return code;
}

const isMain = (() => { try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(SELF); } catch { return false; } })();
if (isMain) main(process.argv.slice(2)).then(code => process.exit(code), e => { console.error(`claude-run: ${e.message}`); process.exit(1); });
