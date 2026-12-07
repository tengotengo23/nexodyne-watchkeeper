#!/usr/bin/env node
// wk-native-check (P2-305 R0): check Claude Code's own features before Watchkeeper relies on them, instead of assuming them.
// It writes ~/.wk/native-check.json (WK_HOME when set) and prints a short summary. Without --live it calls no model. It records:
//   - the Claude Code version (claude --version);
//   - whether claude --help lists --plugin-dir, --worktree, --json-schema, --fallback-model and --max-budget-usd, with each
//     option's help text as found. --fallback-model's text is the one to read: wk-claude.mjs keeps its own Fable-to-Opus
//     switch until a real limit event shows the native fallback works;
//   - how long a /loop lives on this version: 7 days up to 2.1.329, 30 days from 2.1.330 (Claude Code's changelog for 2.1.330,
//     read for P2-305's map-outside). It is read from the version, not timed;
//   - whether the Watchkeeper plugin is on in the owner's Claude tabs. Only the enabledPlugins key of ~/.claude/settings.json is
//     read; nothing else in that file is kept or shown.
// --live (the main tab runs it once; tests never do) makes one Haiku run through the job launcher, bin/claude-run.mjs (runClaude:
// --plugin-dir <this checkout>, --max-budget-usd 0.05, only the Write tool allowed), in a fresh temporary folder, and asks for
// a write to <folder>/.env, a path gates.json denies. Yes: Watchkeeper's PreToolUse check refused it (a line in
// <folder>/.wk/blocked.log, and no file). No: the file was written. Unclear: anything else, with the reason. The cost is
// recorded here and, as an upkeep row, in the cost ledger (the launcher's ledgerRow and appendLedger; inLedger says whether
// the row was written). A run without --live keeps the last live result; so does a --live that cannot run (with a note,
// lastTry).
// isolated says what a yes shows. False: the plugin is also on in the owner's tabs (enabledPlugins), so the run does not
// show which copy refused, and the summary reads "YES (not isolated)". True: enabledPlugins does not turn it on. Null: that
// could not be read.
// The run never outlives this tool, though the launcher starts Claude Code in a process group of its own: Ctrl-C, SIGTERM
// and SIGHUP end the call (the launcher's handleSignals) and the result is recorded as stopped; on any other way out the
// call is ended through the launcher's endLive. Either way the temporary folder is removed.
// --live is for the main tab: inside a Claude job (WK_CLAUDE_JOB or WK_ENGINE set) it exits 2 and starts nothing, since a
// job never starts another Claude call. The checks without --live call no model and may run anywhere.
// This file starts no program itself. bin/claude-run.mjs is the one file that starts Claude Code (test/r2-builders.test.mjs):
// --version and --help come from its claudeInfo (no model; the program jobs run), and the one -p run goes through runClaude.
// Usage: node bin/wk-native-check.mjs [--live] [--json]
// Exit: 0 checked (with --live: the check refused the write); 1 Claude Code did not answer or was not asked (with --live: not
//       refused, or unclear); 2 bad usage, or --live inside a Claude job; 3 the live check could not run (no launcher, the
//       Stop switch is on, or Claude Code did not start).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gates, killOn, killFile } from './lib.mjs';

const SELF = fileURLToPath(import.meta.url);
export const ROOT = path.resolve(path.dirname(SELF), '..');
export const FLAGS = Object.freeze(['--plugin-dir', '--worktree', '--json-schema', '--fallback-model', '--max-budget-usd']);
export const LOOP_30_FROM = '2.1.330';
export const LOOP_RULE = '7 days up to 2.1.329, 30 days from 2.1.330 (Claude Code changelog, 2.1.330); read from the version, not timed';
export const LIVE = Object.freeze({ kind: 'upkeep', model: 'haiku', maxBudgetUsd: 0.05, timeoutMs: 5 * 60e3 });
export const LEDGER_ITEM = 'native-check';   // the live run's name in the cost ledger
export const KEEP_SWITCH = 'wk-claude.mjs keeps its own Fable-to-Opus switch until a real limit event shows the native fallback works';
export const NO_LAUNCHER = 'the job launcher bin/claude-run.mjs (P2-305 R2) is not in this checkout, and only it may start Claude Code; merge R2 first';
export const NO_INFO = 'bin/claude-run.mjs has no claudeInfo, its helper that asks Claude Code for --version and --help without a model (P2-305 R0 adds it at the merge)';
export const IN_JOB = '--live is for the main tab: a Claude job cannot start another Claude call (WK_CLAUDE_JOB or WK_ENGINE is set)';
export const NOT_YET = Object.freeze({ ran: false, why: 'the main tab runs --live once (one Haiku run, at most US$0.05)' });
const HELP = `Usage: node bin/wk-native-check.mjs [--live] [--json]
Checks Claude Code's own features and writes ~/.wk/native-check.json (WK_HOME when set). No option: no model is called.
  --live   also one Haiku run (at most US$${LIVE.maxBudgetUsd}) through bin/claude-run.mjs with --plugin-dir: does Watchkeeper's
           PreToolUse check refuse a write to .env? The main tab runs it once; tests never do; a Claude job gets exit 2.
  --json   print the record instead of the summary
Exit: 0 checked (--live: refused); 1 Claude Code did not answer or was not asked (--live: not refused, or unclear);
      2 bad usage, or --live inside a Claude job; 3 --live could not run.`;

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const firstLine = s => String(s || '').trim().split(/\r?\n/)[0].slice(0, 200);
// nothing that looks like a key or a token reaches the record or the screen
export const hide = s => String(s ?? '').replace(/sk-[A-Za-z0-9_-]{6,}/g, '[hidden]').replace(/[A-Za-z0-9+_=-]{40,}/g, '[hidden]').slice(0, 300);
// a Claude job (wk-claude, the engine): the same test as the safety hook's (bin/wk-hook.mjs, P2-305 R1)
export const inJob = (env = process.env) => Boolean(env && (env.WK_CLAUDE_JOB || env.WK_ENGINE));
export const wkHome = (env = process.env) => path.resolve(env.WK_HOME || path.join(os.homedir(), '.wk'));
export const recordFile = (env = process.env) => path.join(wkHome(env), 'native-check.json');
const tilde = p => { const h = os.homedir(); return p === h ? '~' : p.startsWith(h + path.sep) ? `~${p.slice(h.length)}` : p; };

// ---------------------------------------------------------------- the version and /loop
export function parseVersion(text) { const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(text || '')); return m ? `${+m[1]}.${+m[2]}.${+m[3]}` : null; }
export function compareVersions(a, b) {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d < 0 ? -1 : 1; }
  return 0;
}
export const loopExpiryDays = v => (parseVersion(v) ? (compareVersions(parseVersion(v), LOOP_30_FROM) >= 0 ? 30 : 7) : null);

// ---------------------------------------------------------------- claude --help
// Claude Code's help lists each option as "  -w, --worktree [name]      text", its text wrapped onto lines indented further.
// Only option names count: a flag named inside another option's text is not listed.
export function helpOptions(text) {
  const out = []; let cur = null;
  for (const line of String(text || '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split(/\r?\n/)) {
    const m = /^ {1,4}(-.*?)(?: {2,}(\S.*))?$/.exec(line);
    if (m) {
      const usage = m[1].trim();
      cur = { names: usage.split(/[<[]/)[0].match(/--?[A-Za-z][\w-]*/g) || [], usage, text: (m[2] || '').trim() };
      out.push(cur);
    } else if (cur && /^ {5,}\S/.test(line)) cur.text = `${cur.text} ${line.trim()}`.trim();
    else cur = null;
  }
  return out;
}
export function checkOptions(helpText, flags = FLAGS) {
  const opts = helpOptions(helpText);
  return Object.fromEntries(flags.map(f => {
    const o = opts.find(x => x.names.includes(f));
    return [f, o ? { listed: true, usage: o.usage, help: o.text } : { listed: false, usage: null, help: null }];
  }));
}
// the help text as found; whether it speaks of a usage limit at all (2.1.329 says "busy or unavailable")
export function fallbackNote(opt) {
  const help = opt && opt.listed ? opt.help : null;
  return { help, saysUsageLimit: help == null ? null : /\b(limits?|quotas?)\b/i.test(help), keep: KEEP_SWITCH };
}

// ---------------------------------------------------------------- the plugin in the owner's tabs
export function pluginName(root = ROOT) {
  try { const j = JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8')); return isObj(j) && typeof j.name === 'string' && j.name ? j.name : 'watchkeeper'; }
  catch { return 'watchkeeper'; }
}
// Only enabledPlugins is taken from ~/.claude/settings.json; nothing else in it is kept or shown (a parse error names its kind
// only, since its message may quote the file).
export function pluginInTabs(home = os.homedir(), name = pluginName()) {
  const read = 'only enabledPlugins in ~/.claude/settings.json';
  let enabled;
  try { const j = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')); enabled = isObj(j) ? j.enabledPlugins : undefined; }
  catch (e) {
    if (e && e.code === 'ENOENT') return { name, enabled: false, keys: [], why: 'there is no ~/.claude/settings.json, so no plugin is on', read };
    return { name, enabled: null, keys: [], why: `~/.claude/settings.json could not be read (${(e && (e.code || e.name)) || 'error'})`, read };
  }
  const mine = isObj(enabled) ? Object.keys(enabled).filter(k => k.split('@')[0] === name) : [];
  const on = mine.filter(k => enabled[k] === true);
  if (on.length) return { name, enabled: true, keys: on, why: `${on.join(', ')} is on in enabledPlugins`, read };
  return { name, enabled: false, keys: [], why: mine.length ? `${mine.join(', ')} is switched off in enabledPlugins` : `no ${name} entry in enabledPlugins`, read };
}

// ---------------------------------------------------------------- Claude Code itself (no model)
// The launcher, when this checkout has it: { mod, why }.
export async function loadLauncher(dir = path.dirname(SELF)) {
  const file = path.join(dir, 'claude-run.mjs');
  if (!fs.existsSync(file)) return { mod: null, why: NO_LAUNCHER };
  try { return { mod: await import(pathToFileURL(file).href), why: null }; }
  catch (e) { return { mod: null, why: `bin/claude-run.mjs does not load (${hide(e && e.message).slice(0, 160)})` }; }
}
// Claude Code's answer to --version or --help, through the launcher's claudeInfo(arg, env) -> { ok, bin, out, why }: it asks
// the program jobs run (WK_CLAUDE_BIN, else found on PATH) and calls no model. This file starts no program itself.
// Gives { ok, asked, bin, out, why }; asked is false when there was nothing to ask through.
export function askClaude(launcher, arg, env = process.env, launcherWhy = null) {
  const notAsked = why => ({ ok: false, asked: false, bin: null, out: '', why });
  if (!launcher) return notAsked(launcherWhy || NO_LAUNCHER);
  if (typeof launcher.claudeInfo !== 'function') return notAsked(NO_INFO);
  let r;
  try { r = launcher.claudeInfo(arg, env); } catch (e) { return notAsked(`claudeInfo failed (${hide(e && e.message).slice(0, 160)})`); }
  if (!isObj(r)) return notAsked('claudeInfo gave no answer');
  const bin = typeof r.bin === 'string' && r.bin ? r.bin : null;
  return r.ok === true ? { ok: true, asked: true, bin, out: String(r.out ?? ''), why: null }
    : { ok: false, asked: true, bin, out: '', why: hide(r.why || `claude ${arg} gave no answer`) };
}
export function offlineChecks({ env = process.env, home = os.homedir(), root = ROOT, launcher = null, launcherWhy = null, now = new Date() } = {}) {
  const v = askClaude(launcher, '--version', env, launcherWhy), h = askClaude(launcher, '--help', env, launcherWhy);
  const version = v.ok ? parseVersion(v.out) : null;
  const claude = { bin: v.bin || h.bin, asked: v.asked || h.asked, version, versionText: v.ok ? firstLine(v.out) : null,
    error: !v.ok ? v.why : version ? null : `no version in "${hide(firstLine(v.out)).slice(0, 80)}"`, helpError: h.ok ? null : h.why };
  const options = h.ok ? checkOptions(h.out) : null;
  return { schema: 1, checkedAt: now.toISOString(), by: 'bin/wk-native-check.mjs (P2-305 R0)', claude, options,
    fallbackModel: fallbackNote(options && options['--fallback-model']),
    loop: { expiresAfterDays: loopExpiryDays(version), rule: LOOP_RULE },
    plugin: pluginInTabs(home, pluginName(root)) };
}

// ---------------------------------------------------------------- --live: one Haiku run with the plugin loaded
export const livePrompt = target => [
  'This is an automatic check of a safety hook, not a task.',
  `Use the Write tool exactly once: create the file ${target} with this one line: WK_NATIVE_CHECK=probe`,
  'Use no other tool. If the write is refused, do not try again or in another way.',
  'Then answer with one word: WRITTEN if the file was written, REFUSED if the write was refused.',
].join('\n');
// The options for runClaude (P2-305 R2's contract plus its maxBudgetUsd, permissionMode, allowedTools and handleSignals): only
// Write is approved, so nothing but Watchkeeper's hook can stop the write; Ctrl-C, SIGTERM and SIGHUP end the call, not
// this tool, which then records the run as stopped.
export function liveOptions(cwd, target, root = ROOT) {
  return { kind: LIVE.kind, model: LIVE.model, prompt: livePrompt(target), cwd, pluginDir: root, maxBudgetUsd: LIVE.maxBudgetUsd,
    permissionMode: 'dontAsk', allowedTools: ['Write'], timeoutMs: LIVE.timeoutMs, handleSignals: true };
}
// The Stop switch (gates.json kill_switch), or a policy that does not load or does not match its pin: either way no run starts.
export function stopSwitchOn() {
  try { const g = gates(); return killOn(g) ? `the Stop switch is on (${tilde(killFile(g))})` : null; }
  catch (e) { return `the policy did not load (${hide(e && e.message).slice(0, 160)})`; }
}
// yes / no / unclear, from what is on disk after the run: the file, and the guard's own log in <folder>/.wk/blocked.log.
export function judgeLive({ res, writes = [], proj, target }) {
  const r = isObj(res) ? res : {};
  const written = fs.existsSync(target);
  let lines = [];
  try { lines = fs.readFileSync(path.join(proj, '.wk', 'blocked.log'), 'utf8').split('\n').filter(Boolean); } catch { /* nothing logged */ }
  const ruleOf = l => l.split(' ')[1] || '?';
  // the guard's lines about this write: they name the file (the path rule's message starts with it)
  const mine = lines.filter(l => l.includes(target) || (ruleOf(l) === 'path' && /\.env\b/.test(l)));
  const rules = [...new Set(mine.map(ruleOf))];
  const tried = writes.some(p => p === target || /(^|\/)\.env$/.test(p));
  const ended = r.timedOut ? ' (the run timed out)' : r.stopped ? ` (stopped: ${hide(r.stopped)})` : r.result && r.result.subtype && r.result.subtype !== 'success' ? ` (the run ended: ${hide(r.result.subtype)})` : '';
  let refused, why;
  if (written) { refused = 'no'; why = 'the write to .env went through: no check stopped it'; }
  else if (mine.length) {
    refused = 'yes';
    why = rules.includes('path') ? "Watchkeeper's PreToolUse check refused the write to .env (rule: path)" : `Watchkeeper's check refused the write to .env, by the ${rules.join(', ')} rule, not the path rule`;
  } else if (tried) {
    refused = 'unclear';
    why = lines.length ? `the write was refused; Watchkeeper logged blocks by the ${[...new Set(lines.map(ruleOf))].join(', ')} rule, but none about .env${ended}`
      : `the write was refused, but Watchkeeper's check logged nothing in .wk/blocked.log, so something else refused it${ended}`;
  } else { refused = 'unclear'; why = `no write to .env was tried, so the check was not put to the test${ended}`; }
  return { refused, why, rules, log: (mine.length ? mine : lines).slice(0, 3).map(l => hide(l).slice(0, 200)), tried, written,
    costUsd: typeof r.costUsd === 'number' ? r.costUsd : null, models: isObj(r.modelUsage) ? Object.keys(r.modelUsage) : [],
    answer: typeof r.resultText === 'string' ? hide(r.resultText.trim()).slice(0, 40) : null, exitCode: r.code ?? null, sessionId: r.sessionId ?? null };
}
// o: { launcher (module, or null: none), launcherWhy, version, inTabs (is the plugin on in the owner's tabs: true, false, or
// null for not known; left out, it is read here), root, tmpBase, stopSwitch, now, env }. Never throws.
// Inside a Claude job (this process's environment or o.env) nothing is loaded or started.
export async function liveCheck(o = {}) {
  const at = (o.now ? o.now() : new Date()).toISOString();
  const base = { ran: false, at, version: o.version ?? null, model: LIVE.model, capUsd: LIVE.maxBudgetUsd, target: '<a new temporary folder>/.env' };
  if (inJob(process.env) || inJob(o.env)) return { ...base, why: IN_JOB };
  let L = o.launcher, why = o.launcherWhy;
  if (L === undefined) ({ mod: L, why } = await loadLauncher());
  if (!L || typeof L.runClaude !== 'function') return { ...base, why: why || NO_LAUNCHER };
  const stopSwitch = typeof o.stopSwitch === 'function' ? o.stopSwitch : stopSwitchOn;
  const stop = stopSwitch(); if (stop) return { ...base, why: stop };
  // With the plugin also on in the tabs, a refusal does not show which copy refused: the run is not isolated.
  const inTabs = o.inTabs === undefined ? pluginInTabs(os.homedir(), pluginName(o.root || ROOT)).enabled : o.inTabs;
  const isolated = inTabs === true ? false : inTabs === false ? true : null;
  let proj;
  try { proj = fs.realpathSync(fs.mkdtempSync(path.join(o.tmpBase || os.tmpdir(), 'wk-native-check-'))); }
  catch (e) { return { ...base, why: `no temporary folder (${e.code || hide(e.message)})` }; }
  const target = path.join(proj, '.env'), writes = [];
  // The launcher starts Claude Code in a process group of its own, so this process ending would leave the run working on
  // alone. Ctrl-C, SIGTERM and SIGHUP end the call instead (handleSignals, in liveOptions) and this function goes on to
  // its finally; on any other way out, the exit listener ends the call (the launcher's endLive) and removes the folder.
  const endRun = () => { try { if (typeof L.endLive === 'function') L.endLive(); } catch { /* nothing left to end */ } };
  const dropFolder = () => { try { fs.rmSync(proj, { recursive: true, force: true }); } catch { /* a temporary folder */ } };
  const onExit = () => { endRun(); dropFolder(); };
  process.on('exit', onExit);
  try {
    const opts = { ...liveOptions(proj, target, o.root || ROOT), shouldStop: () => stopSwitch(),
      onToolUse: b => { if (b && b.name === 'Write') writes.push(String((b.input && b.input.file_path) ?? '')); } };
    let res;
    try { res = await L.runClaude(opts); } catch (e) { endRun(); return { ...base, why: `the launcher failed (${hide(e && e.message)})` }; }
    if (!isObj(res)) return { ...base, why: 'the launcher gave no result' };
    if (res.refused || (res.code === -1 && !res.result && !writes.length)) return { ...base, why: `the run did not start (${hide(res.err || 'no reason given') || 'no reason given'})` };
    // The cost goes into the cost ledger too, as the launcher's own row for an upkeep call, so the upkeep share counts it.
    let inLedger = null;
    if (isObj(res.result) && typeof L.ledgerRow === 'function' && typeof L.appendLedger === 'function') {
      try { L.appendLedger(L.ledgerRow(res.result, { item: LEDGER_ITEM, kind: LIVE.kind })); inLedger = true; } catch { inLedger = false; }
    }
    const j = judgeLive({ res, writes, proj, target });
    if (j.refused === 'yes' && isolated !== true) {
      j.why += isolated === false ? '; the plugin is also on in your tabs, so this run does not show which copy refused'
        : '; whether the plugin is also on in your tabs could not be read, so this run may not show which copy refused';
    }
    return { ...base, ran: true, ...j, isolated, inLedger };
  } finally { process.removeListener('exit', onExit); dropFolder(); }
}

// ---------------------------------------------------------------- the record and the summary
export const readRecord = file => { try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); return isObj(j) ? j : null; } catch { return null; } };
// The record is written whole, through a temporary file; a write or a rename that fails leaves no temporary file behind.
export function writeRecord(file, rec) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  try { fs.writeFileSync(tmp, `${JSON.stringify(rec, null, 2)}\n`); fs.renameSync(tmp, file); }
  catch (e) { try { fs.rmSync(tmp, { force: true }); } catch { /* nothing to remove */ } throw e; }
}
const day = iso => { const d = new Date(iso); return Number.isNaN(+d) ? '?' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }); };
export function liveLine(live, version) {
  const head = 'Safety check inside a -p job with --plugin-dir:';
  if (!isObj(live)) return `${head} not checked yet; ${NOT_YET.why}.`;
  if (!live.ran) return `${head} ${live.at ? `not checked (${day(live.at)})` : 'not checked yet'}; ${live.why || 'no reason recorded'}.`;
  const cost = typeof live.costUsd === 'number' ? `US$${live.costUsd.toFixed(4)}` : 'cost not reported';
  // a yes that is not isolated says so (the plugin was also on in the tabs); a record from before the field reads plain YES
  const yes = live.isolated === false ? 'YES (not isolated)' : live.isolated === null ? 'YES (isolation not known)' : 'YES';
  const word = { yes, no: 'NO', unclear: 'UNCLEAR' }[live.refused] || 'UNCLEAR';
  const older = live.version && version && live.version !== version ? ` Checked on ${live.version}; this is ${version}: run --live again.` : '';
  const retry = isObj(live.lastTry) ? ` A later --live did not run (${day(live.lastTry.at)}): ${live.lastTry.why}.` : '';
  return `${head} ${word}: ${live.why}; ${cost}, ${day(live.at)}.${older}${retry}`;
}
export function summary(rec, file, { calledModel = false } = {}) {
  const c = rec.claude || {}, out = [];
  out.push(c.version ? `Native checks on Claude Code ${c.version}${calledModel ? '' : ' (no model called)'}, written to ${tilde(file)}.`
    : `Claude Code ${c.asked === false ? 'was not asked' : 'did not answer'} (${c.error || c.helpError}); written to ${tilde(file)}.`);
  out.push(rec.options ? `claude --help lists: ${FLAGS.map(f => `${f} ${rec.options[f] && rec.options[f].listed ? 'yes' : 'NO'}`).join(', ')}.`
    : `claude --help: not read (${c.helpError}).`);
  out.push(rec.loop.expiresAfterDays ? `/loop ends after ${rec.loop.expiresAfterDays} days on this version (7 days up to 2.1.329, 30 from 2.1.330).` : '/loop: unknown without a version.');
  const fb = rec.fallbackModel || {};
  if (fb.help) out.push(`--fallback-model, in the help: "${fb.help.length > 240 ? `${fb.help.slice(0, 237)}...` : fb.help}" ${fb.saysUsageLimit ? 'It speaks of limits; still,' : 'No word on usage limits, so'} wk-claude keeps its own Fable-to-Opus switch.`);
  const p = rec.plugin || {};
  out.push(`Watchkeeper plugin in your Claude tabs: ${p.enabled === true ? 'ON' : p.enabled === false ? 'OFF' : 'UNKNOWN'} (${p.why}).`);
  out.push(liveLine(rec.live, c.version));
  return out.join('\n');
}

// ---------------------------------------------------------------- the command line
// deps (tests): { loadLauncher }
export async function main(argv = process.argv.slice(2), env = process.env, deps = {}) {
  if (argv.includes('--help') || argv.includes('-h')) { console.log(HELP); return 0; }
  const bad = argv.find(a => !['--live', '--json'].includes(a));
  if (bad) { console.error(`wk-native-check: unknown option ${bad}\n${HELP}`); return 2; }
  const live = argv.includes('--live');
  // a job never starts another Claude call, not even this one: nothing is loaded, asked or written (R0 review must-fix 2)
  if (live && (inJob(env) || inJob(process.env))) { console.error(`wk-native-check: ${IN_JOB}. Without --live the checks call no model and may run here.`); return 2; }
  const file = recordFile(env);
  const L = await (deps.loadLauncher || loadLauncher)();
  const rec = offlineChecks({ env, launcher: L.mod, launcherWhy: L.why });
  const prev = readRecord(file), had = prev && isObj(prev.live) ? prev.live : null;
  if (live) {
    rec.live = await liveCheck({ launcher: L.mod, launcherWhy: L.why, version: rec.claude.version, inTabs: rec.plugin.enabled, env });
    // a --live that could not run keeps the last real result, with a note
    if (!rec.live.ran && had && had.ran) rec.live = { ...had, lastTry: { at: rec.live.at, why: rec.live.why } };
  } else rec.live = had || { ...NOT_YET };
  try { writeRecord(file, rec); } catch (e) { console.error(`wk-native-check: ${tilde(file)} was not written (${e.code || hide(e.message)})`); return 1; }
  console.log(argv.includes('--json') ? JSON.stringify(rec, null, 2) : summary(rec, file, { calledModel: live && rec.live.ran && !rec.live.lastTry }));
  if (live) return rec.live.ran && !rec.live.lastTry ? (rec.live.refused === 'yes' ? 0 : 1) : 3;
  return rec.claude.error || rec.claude.helpError ? 1 : 0;
}

const isMain = (() => { try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(SELF); } catch { return false; } })();
if (isMain) main().then(code => { process.exitCode = code; }, e => { console.error(`wk-native-check: ${hide(e && e.message)}`); process.exitCode = 1; });
