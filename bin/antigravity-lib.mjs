// Installs the Antigravity plugin (antigravity/plugins/watchkeeper) into ~/.gemini/config/plugins/watchkeeper (P2-208, P2-223).
// Placeholders in .md and .json files: {{NODE}} (a stable node), {{WK_BIN}} (bin/wk-ask-claude.mjs), {{WK_BIN_DIR}} (this bin folder).
// An older copy is backed up to ~/.wk/backups/ (or $WK_HOME/backups/) before it is replaced. Plain file copies only: nothing here runs agy.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { root } from './lib.mjs';

const homedir = () => (process.env.HOME ? path.resolve(process.env.HOME) : os.homedir());
const wkHome = () => path.resolve(process.env.WK_HOME || path.join(homedir(), '.wk'));
const pad = n => String(n).padStart(2, '0');
const stamp = d => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
const uniqueBackup = (prefix, now) => {
  let b = path.join(wkHome(), 'backups', `${prefix}-${stamp(now)}`);
  for (let i = 2; fs.existsSync(b); i++) b = path.join(wkHome(), 'backups', `${prefix}-${stamp(now)}-${i}`);
  return b;
};
export const defaultDest = () => path.join(homedir(), '.gemini', 'config', 'plugins');
export const pluginSource = () => path.join(root(), 'antigravity', 'plugins', 'watchkeeper');

// The node Gemini runs the command with: a path that survives a Homebrew upgrade, and never the IDE's own
// Electron binary (the W panel runs this file with ELECTRON_RUN_AS_NODE, so process.execPath is the app there).
export function findNode({ env = process.env, execPath = process.execPath, stable = ['/opt/homebrew/bin/node', '/usr/local/bin/node'] } = {}) {
  const ok = p => { try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch { return false; } };
  if (env.WK_NODE && path.isAbsolute(env.WK_NODE) && ok(env.WK_NODE)) return env.WK_NODE;
  for (const p of stable) if (ok(p)) return p;
  for (const d of String(env.PATH || '').split(path.delimiter).filter(d => path.isAbsolute(d))) { const p = path.join(d, 'node'); if (ok(p)) return p; }
  return path.basename(execPath) === 'node' ? execPath : 'node';
}

export function findPython({ env = process.env, stable = ['/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3'], platform = process.platform } = {}) {
  const ok = p => { try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch { return false; } };
  if (platform === 'win32') return findPythonWindows(env);
  if (env.WK_PYTHON && path.isAbsolute(env.WK_PYTHON) && ok(env.WK_PYTHON)) return env.WK_PYTHON;
  for (const p of stable) if (ok(p)) return p;
  for (const d of String(env.PATH || '').split(path.delimiter).filter(d => path.isAbsolute(d))) { const p = path.join(d, 'python3'); if (ok(p)) return p; }
  return 'python3';
}

// Windows: python.exe, then python3.exe, then the py launcher (it starts Python 3 by default, so no -3 is needed).
// The Microsoft Store stubs in \WindowsApps\ only open the Store, so they are skipped.
function findPythonWindows(env) {
  const w = path.win32, isFile = p => { try { return fs.statSync(p).isFile(); } catch { return false; } };
  if (env.WK_PYTHON && w.isAbsolute(env.WK_PYTHON) && isFile(env.WK_PYTHON)) return env.WK_PYTHON;
  const dirs = String(env.PATH || env.Path || '').split(';').filter(d => d && w.isAbsolute(d) && !/\\WindowsApps\\?$/i.test(d));
  for (const n of ['python.exe', 'python3.exe', 'py.exe']) for (const d of dirs) { const p = w.join(d, n); if (isFile(p)) return p; }
  return 'python';
}

function sourceFiles(src) {
  const files = [];
  const walk = (dir, rel = '') => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const r = path.join(rel, e.name); if (e.isDirectory()) walk(path.join(dir, e.name), r); else if (e.isFile()) files.push(r); } };
  walk(src);
  return files.sort();
}
function renderer(src) {
  const node = findNode(), python = findPython(), bin = path.join(root(), 'bin'), repromptDir = path.join(root(), 'reprompt');
  const vals = {
    '{{NODE}}': node,
    '{{PYTHON}}': python,
    '{{WK_BIN}}': path.join(bin, 'wk-ask-claude.mjs'),
    '{{WK_BIN_DIR}}': bin,
    '{{WK_HOME}}': wkHome(),
    '{{WK_REPROMPT_DIR}}': repromptDir,
  };
  return rel => {
    const full = path.join(src, rel);
    if (rel.endsWith('.md')) {
      const s = fs.readFileSync(full, 'utf8');
      return Buffer.from(Object.entries(vals).reduce((t, [k, v]) => t.split(k).join(v), s), 'utf8');
    }
    if (rel.endsWith('.json')) {
      const s = fs.readFileSync(full, 'utf8');
      return Buffer.from(Object.entries(vals).reduce((t, [k, v]) => t.split(k).join(JSON.stringify(v).slice(1, -1)), s), 'utf8');
    }
    return fs.readFileSync(full);
  };
}

// ---------------------------------------------------------------- the hook's pass decision, per machine (P2-223 S1)
// What the PreToolUse hook prints when it lets a call through: in Watchkeeper's conversations for its 8 known tools, in
// your own chats for every tool. "allow" only when Antigravity runs with the Turbo preset, eager commands and Turbo
// browser scripts, so Watchkeeper never loosens a stricter setup. Only those three keys of ~/.gemini/config/config.json
// are read and kept; nothing else in that file is read, printed or stored.
export const hookFile = () => path.join(wkHome(), 'antigravity-hook.json');
export const agyConfigFile = (home = homedir()) => path.join(home, '.gemini', 'config', 'config.json');
export const TURBO = 'AGENT_PERMISSION_PRESET_TURBO', EAGER = 'CASCADE_COMMANDS_AUTO_EXECUTION_EAGER', BROWSER_TURBO = 'BROWSER_JS_EXECUTION_POLICY_TURBO';
const isTurbo = r => r.preset === TURBO && r.policy === EAGER && r.browser_policy === BROWSER_TURBO;
const settingValue = v => (typeof v === 'string' && /^[A-Za-z0-9_.-]{1,80}$/.test(v) ? v : null);
export function detectPass({ file = agyConfigFile() } = {}) {
  let preset = null, policy = null, browser_policy = null;
  try {
    const u = JSON.parse(fs.readFileSync(file, 'utf8'))?.userSettings;
    if (u && typeof u === 'object') { preset = settingValue(u.permissionPreset); policy = settingValue(u.autoExecutionPolicy); browser_policy = settingValue(u.browserJsExecutionPolicy); }
  } catch { /* missing or bad: ask */ }
  const r = { preset, policy, browser_policy };
  return { pass: isTurbo(r) ? 'allow' : 'ask', ...r };
}
export function readPass() {
  try { const j = JSON.parse(fs.readFileSync(hookFile(), 'utf8')); if (['allow', 'ask'].includes(j.pass)) return j; } catch {}
  return null;
}
// pass: "allow"|"ask" (by hand), "detect" (back to detection), or undefined: detect, but keep a choice made by hand
export function writePass({ pass, now = new Date() } = {}) {
  if (pass !== undefined && !['allow', 'ask', 'detect'].includes(pass)) throw new Error('--pass must be allow, ask or detect');
  const old = readPass();
  if (pass === undefined && old && old.source === 'flag') return old;
  const d = detectPass();
  const row = { pass: pass === 'allow' || pass === 'ask' ? pass : d.pass, preset: d.preset, policy: d.policy, browser_policy: d.browser_policy, detected_at: now.toISOString(), source: pass === 'allow' || pass === 'ask' ? 'flag' : 'detected' };
  fs.mkdirSync(wkHome(), { recursive: true, mode: 0o700 });
  const p = hookFile(), tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(row, null, 2) + '\n', { mode: 0o600 }); fs.chmodSync(tmp, 0o600); fs.renameSync(tmp, p);
  return row;
}
export function passWords(row) {
  if (!row) return 'Pass decision: not set on this machine yet, so in your own chats the hook reads the three Antigravity settings at each call (allow only under the Turbo preset, eager commands and Turbo browser scripts, else ask); in Watchkeeper\'s conversations config/gemini.json decides. Run install to set it.';
  const what = row.pass === 'allow' ? "allow: Antigravity runs Gemini's steps without asking you" : 'ask: Antigravity asks you first, and the hourly automation refuses those steps';
  const why = row.source === 'flag' ? 'you set it with --pass' : isTurbo(row) ? 'your Antigravity uses the Turbo preset, eager commands and Turbo browser scripts'
    : row.preset || row.policy || row.browser_policy ? 'your Antigravity is not on the Turbo preset, eager commands and Turbo browser scripts' : "Watchkeeper found no Antigravity setting";
  return `Pass decision: ${what} (${why}). In the conversations that do Watchkeeper work, Watchkeeper still blocks secrets, pushes, and every step while the kill switch (~/.wk/KILL) is on. Your own chats get only this decision.`;
}

// ---------------------------------------------------------------- Antigravity set up for unattended work (P2-289)
// The owner's setup, given to every install so Gemini never stops to ask: the Turbo preset, eager commands, Turbo browser
// scripts, no artifact review (no "Accept all"; you check the work when the task is done), no terminal sandbox and files
// outside the workspace allowed (Watchkeeper's code, ~/.wk and the task worktrees sit outside the project Gemini has open),
// and the plugin switched on. Watchkeeper's guard still blocks keys, secrets, pushes, the protected paths and everything
// while the stop switch is on. `--autonomy keep` leaves Antigravity's settings as they are, and is remembered.
export const AUTONOMY = {
  permissionPreset: TURBO,
  autoExecutionPolicy: EAGER,
  browserJsExecutionPolicy: BROWSER_TURBO,
  artifactReviewMode: 'ARTIFACT_REVIEW_MODE_TURBO',
  nonWorkspaceFileAccessPolicy: 'AGENT_SETTING_POLICY_ALLOW',
  enableTerminalSandbox: false,
};
export const autonomyFile = () => path.join(wkHome(), 'antigravity-autonomy.json');
const readAutonomyChoice = () => { try { const j = JSON.parse(fs.readFileSync(autonomyFile(), 'utf8')); if (['full', 'keep'].includes(j.mode)) return j.mode; } catch {} return null; };
// Antigravity writes its file itself; a hand edit can drop a comma between two members, and Antigravity then reads none
// of it and falls back to asking for everything, sandbox on. Only that one break is repaired; anything else is left alone.
export function repairMissingCommas(text) {
  return text.replace(/([}\]"]|\btrue|\bfalse|\bnull|\d)([ \t]*\r?\n[ \t]*)(")/g, '$1,$2$3');
}
// ---------------------------------------------------------------- Watchkeeper's routine commands approved beforehand (P2-295)
// Antigravity asks about a terminal command unless userSettings.globalPermissionGrants.allow holds a grant for it:
// command(<prefix>) matches by shell-word prefix, read_file()/write_file() take absolute paths. Watchkeeper adds one fixed
// table of exact grants: its own task, takeover, suggestion, status and ask-Claude commands run with this machine's node,
// read access to its code and to the named parts of ~/.wk, and write access to worktrees/ only (P2-295 fix B-S3: the
// programs write tasks, the ledger and the bridge themselves). Nothing wider: no wildcard, no wk.mjs, no merge, undo,
// discard or release command, no key, secret, remote or owner file, never ~/.wk itself. A sub of several words is a
// prefix of words (add --from gemini); FORBID_FLAGS names the flags the hook refuses after it.
export const GRANT_TABLE = Object.freeze({
  commands: Object.freeze({
    // never discard (fix B-M2): throwing a task away is the owner's step. add only as Gemini's own (fix B-S6).
    'wk-task.mjs': Object.freeze(['inbox', 'take', 'done', 'list', 'show', 'add --from gemini']),
    'wk-takeover.mjs': Object.freeze(['brief', 'status', 'publish']),   // fix B-S1: these three steps only, and never another folder (--cwd)
    'wk-suggest.mjs': Object.freeze(['add', 'list']),   // never decide: answering a card is the owner's step (it can merge a task kept for the owner)
    'wk-status.mjs': null,
    'wk-ask-claude.mjs': Object.freeze(['ask', 'list', 'show']),
    // P2-303: Gemini hands the owner's project work to Claude Code and waits for the result
    'wk-claude.mjs': Object.freeze(['run', 'wait', 'list', 'show', 'stop']),
  }),
  readDirs: Object.freeze(['bin', 'core', 'config', 'skills', 'antigravity']),
  wkReadWrite: Object.freeze(['worktrees', 'claude-briefs']),   // P2-303: Gemini writes its briefs for wk-claude in claude-briefs/
  wkReadOnly: Object.freeze(['tasks', 'bridge', 'runs', 'handoff', 'gemini', 'learning', 'advice', 'ledger.jsonl', 'suggestions.jsonl', '.suggest.lock', 'shared-workspace.json', 'shared-workspace.lock', 'KILL', 'watchdog', 'steward', 'watch.json', 'ask.json']),
});
// Flags the hook refuses after a granted sub (exact word or flag=value): Gemini's own task never sets its test, merge or
// class, the takeover never names another folder, and Gemini's Claude job never names an order or a done-test (both are
// the week engine's, from the owner's board; wk-claude has no --test at all. P2-305 R2 review, must-fix 1).
export const FORBID_FLAGS = Object.freeze({
  'wk-task.mjs add --from gemini': Object.freeze(['--test', '--merge', '--class', '--from']),
  'wk-takeover.mjs': Object.freeze(['--cwd']),
  'wk-claude.mjs run': Object.freeze(['--test', '--order']),
});
// Never granted, whatever a table edit or a hand-made grant says (the tests prove each one absent).
// P2-305 (R3 review, open point 1, and the integration's pass over the board): the week engine and the owner's board join
// them. The engine starts paid work and runs each order's done-test without the owner's press, and the board holds those
// done-tests, so no grant ever lets Gemini run either without a press (bin/wk-guard-agy.mjs refuses the engine outright
// and, on the board, everything but reading and add --from gemini).
export const NEVER_PROGRAMS = /^(?:wk\.mjs|wk-ask\.mjs|wk-release[\w.-]*|wk-sign[\w.-]*|wk-pin[\w.-]*|wk-skill-sync[\w.-]*|publish-public[\w.-]*|wk-remote[\w.-]*|wk-engine[\w.-]*|wk-board[\w.-]*)$/;
// Every remote-control file is protected by its name's start (remote.json, remote-keys.json, remote-push.json with the phones' push
// addresses, remote-seen.jsonl, remote-status.json and any later one): the worker has no business with the owner's phone.
const NEVER_WK_NAMES = /^(?:remote(?:[.-].*)?|api-drive|backups|owner-inbox\.jsonl|chat-sessions\.json|update\.json|antigravity-hook\.json|antigravity-autonomy\.json|antigravity-grants\.json)$|key|secret|token|vapid/i;
const PLAIN_WORD = /^[A-Za-z0-9_./@%+,-]+$/;
const BAD_PATH = /['"\n\r()*\0]/;
const shellWord = p => (PLAIN_WORD.test(p) ? p : `'${p}'`);
const GRANT_KIND = /^(command|read_file|write_file|read_url|mcp|execute_url|download_url)\s*\((.*)\)$/s;
const BROAD = new Set(['command(*)', 'read_file(*)', 'read_file(/)', 'write_file(*)', 'write_file(/)', 'mcp(*)', 'read_url(*)']);
const inside = (p, dir) => { const r = path.relative(dir, p); return r === '' || (!!r && !r.startsWith('..') && !path.isAbsolute(r)); };
// P2-295 fix B-M1: a quote-aware reader. { words, plain, parts }: plain is true only for one simple command: single quotes
// are literal (a newline inside refuses the line), double quotes refuse $, a backtick, a backslash or a newline, adjacent
// quoted parts join into one word, and outside quotes any shell character (; | & < > ` $ \ * ? ( ) { } [ ] or a newline), an open
// quote or a leading VAR= makes the line not plain. parts holds every simple command the line would run, read the way a
// shell would join the words (a backslash keeps the next character), so the hook can look at each part of a chain.
export function readCommand(line) {
  const s = String(line ?? '');
  const parts = []; let words = [], cur = null, plain = true, i = 0;
  const endWord = () => { if (cur !== null) { words.push(cur); cur = null; } };
  const endPart = () => { endWord(); if (words.length) parts.push(words); words = []; };
  while (i < s.length) {
    const c = s[i];
    if (c === ' ' || c === '\t') { endWord(); i++; continue; }
    if (c === "'") {
      const j = s.indexOf("'", i + 1);
      if (j < 0) { plain = false; cur = (cur ?? '') + s.slice(i + 1); i = s.length; continue; }
      const t = s.slice(i + 1, j); if (/[\n\r]/.test(t)) plain = false;
      cur = (cur ?? '') + t; i = j + 1; continue;
    }
    if (c === '"') {
      let j = i + 1, t = '';
      while (j < s.length && s[j] !== '"') { if (s[j] === '\\' && j + 1 < s.length) { t += s[j + 1]; j += 2; plain = false; continue; } t += s[j]; j++; }
      if (j >= s.length) plain = false;
      if (/[$`\n\r]/.test(t)) plain = false;
      cur = (cur ?? '') + t; i = j + 1; continue;
    }
    if (c === '\\') { plain = false; if (s[i + 1] === '\n') { i += 2; continue; } cur = (cur ?? '') + (s[i + 1] ?? ''); i += 2; continue; }
    if (c === ';' || c === '|' || c === '&' || c === '\n' || c === '\r' || c === '<' || c === '>' || c === '(' || c === ')' || c === '`') { plain = false; endPart(); i++; continue; }
    // P2-295 (director): braces and brackets expand in the shell as well, so the words read here would not be the words run
    if (c === '$' || c === '*' || c === '?' || c === '{' || c === '}' || c === '[' || c === ']') plain = false;
    cur = (cur ?? '') + c; i++;
  }
  endPart();
  if (parts.length !== 1) plain = false;
  if (parts.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(parts[0][0])) plain = false;
  return { words: parts[0] ?? [], plain, parts };
}
// The words of one plain command, or null (kept for callers that want only that).
export function commandWords(line) { const r = readCommand(line); return r.plain ? r.words : null; }
// The table sub a command's words start with (after node and program), the longest match; null when none.
export function matchSub(name, rest) {
  const subs = GRANT_TABLE.commands[name];
  if (!subs) return '';
  let best = null;
  for (const sub of subs) { const sw = sub.split(' '); if (sw.every((x, k) => rest[k] === x) && (!best || sw.length > best.split(' ').length)) best = sub; }
  return best;
}
// The forbidden flag among the words after the sub, or null.
export function forbiddenFlag(name, sub, after) {
  const flags = [...(FORBID_FLAGS[sub ? `${name} ${sub}` : name] || []), ...(sub ? FORBID_FLAGS[name] || [] : [])];
  return after.find(x => flags.some(f => x === f || x.startsWith(`${f}=`))) ?? null;
}
const grantContext = ({ root: r = root(), node = findNode(), wkHome: h = wkHome() } = {}) => ({ root: path.resolve(r), node: String(node), wkHome: path.resolve(h) });
// One grant string: is it narrow enough to hand to Antigravity? { ok, reason }.
export function safeGrant(s, ctx = {}) {
  const { root: r, node, wkHome: h } = grantContext(ctx);
  const no = reason => ({ ok: false, reason });
  if (typeof s !== 'string') return no('not a string');
  const m = GRANT_KIND.exec(s.trim());
  if (!m) return no('not a known grant kind');
  const [, kind, argRaw] = m, arg = argRaw.trim();
  if (!arg) return no('empty argument');
  if (BROAD.has(`${kind}(${arg})`) || /unsandboxed\s*\(/i.test(s)) return no('too broad');
  if (s.includes('*')) return no('wildcard');
  if (kind === 'read_file' || kind === 'write_file') {
    if (!path.isAbsolute(arg) || path.resolve(arg) === '/') return no('not an absolute path');
    const p = path.resolve(arg);
    if (inside(h, p)) return no('covers ~/.wk itself');
    if (inside(p, h)) {
      // every part of the path is checked, so a protected name deeper down is refused too
      if (path.relative(h, p).split(path.sep).some(part => NEVER_WK_NAMES.test(part))) return no('a protected ~/.wk file');
      // fix B-S3: only the worktrees (and, P2-303, the briefs for Claude) are written through the file tool; the rest of ~/.wk is read-only
      if (kind === 'write_file' && !GRANT_TABLE.wkReadWrite.some(n => inside(p, path.join(h, n)))) return no('only worktrees/ and claude-briefs/ are written through the file tool');
      return { ok: true };
    }
    // outside ~/.wk: only Watchkeeper's own code folders, and only to read
    if (kind === 'read_file' && GRANT_TABLE.readDirs.some(d => inside(p, path.join(r, d)))) return { ok: true };
    return no('outside the folders Watchkeeper works in');
  }
  if (kind === 'command') {
    const w = commandWords(arg);
    if (!w || w.length < 2) return no('not one plain command');
    if (w[0] !== node) return no('first word is not this machine\'s node');
    const prog = w[1];
    if (!path.isAbsolute(prog) || path.dirname(path.resolve(prog)) !== path.join(r, 'bin')) return no('program is not in Watchkeeper\'s bin folder');
    if (path.resolve(prog) !== prog) return no('program path is not written plainly');
    const name = path.basename(prog);
    if (NEVER_PROGRAMS.test(name) || !Object.hasOwn(GRANT_TABLE.commands, name)) return no(`${name} is never approved beforehand`);
    const sub = matchSub(name, w.slice(2));
    if (sub === null) return no(`${name} ${w[2] ?? ''}`.trim() + ' is never approved beforehand');
    const bad = forbiddenFlag(name, sub, w.slice(2 + (sub ? sub.split(' ').length : 0)));
    if (bad) return no(`${name} with ${bad} is never approved beforehand`);
    return { ok: true };
  }
  // read_url, mcp, execute_url, download_url: real Antigravity kinds, but Watchkeeper's table never uses them
  return no('a kind Watchkeeper never approves beforehand');
}
// The exact grants for this machine: { grants, reason, dropped }. reason is set (and grants empty) when a path holds a
// character a grant cannot carry safely.
export function wkGrants(ctx = {}) {
  const c = grantContext(ctx), { root: r, node, wkHome: h } = c;
  for (const [what, p] of [['node', node], ['Watchkeeper folder', r], ['WK_HOME', h]]) {
    if (BAD_PATH.test(p)) return { grants: [], reason: `the ${what} path holds a quote, a newline, a bracket or a star, so no command is approved beforehand`, dropped: [] };
  }
  const out = [];
  for (const [prog, subs] of Object.entries(GRANT_TABLE.commands)) {
    const head = `${shellWord(node)} ${shellWord(path.join(r, 'bin', prog))}`;
    if (!subs) out.push(`command(${head})`); else for (const sub of subs) out.push(`command(${head} ${sub})`);
  }
  for (const d of GRANT_TABLE.readDirs) out.push(`read_file(${path.join(r, d)})`);
  for (const n of GRANT_TABLE.wkReadWrite) { out.push(`read_file(${path.join(h, n)})`); out.push(`write_file(${path.join(h, n)})`); }
  for (const n of GRANT_TABLE.wkReadOnly) out.push(`read_file(${path.join(h, n)})`);
  const grants = [], dropped = [];
  for (const g of out) { const v = safeGrant(g, c); if (v.ok) grants.push(g); else dropped.push({ grant: g, reason: v.reason }); }
  return { grants, reason: null, dropped };
}
// P2-295 (hook): the one table grant that covers this exact command line, in wkGrants' own spelling, or null. Only one
// plain command qualifies: this machine's node (bare or quoted), a table program in <root>/bin, then a table subcommand.
export function commandGrantFor(line, ctx = {}) {
  const c = grantContext(ctx), { root: r, node } = c;
  if (BAD_PATH.test(node) || BAD_PATH.test(r)) return null;
  const w = commandWords(line);
  if (!w || w.length < 2 || w[0] !== node) return null;
  const prog = w[1], name = path.basename(prog);
  if (!path.isAbsolute(prog) || path.resolve(prog) !== prog || path.dirname(prog) !== path.join(r, 'bin')) return null;
  if (NEVER_PROGRAMS.test(name) || !Object.hasOwn(GRANT_TABLE.commands, name)) return null;
  const sub = matchSub(name, w.slice(2));
  if (sub === null) return null;
  if (forbiddenFlag(name, sub, w.slice(2 + (sub ? sub.split(' ').length : 0)))) return null;
  const entry = `command(${shellWord(node)} ${shellWord(prog)}${sub ? ' ' + sub : ''})`;
  return safeGrant(entry, c).ok ? entry : null;
}
export const grantsRecordFile = () => path.join(wkHome(), 'antigravity-grants.json');
// P2-295: the node to write into a command Watchkeeper prints for the worker (the take brief's done line, the takeover
// brief). Antigravity matches a grant word for word, so the printed node must be the one the installed grants name:
// under Homebrew process.execPath is the versioned Cellar path, which no grant names, and the owner would be asked.
// The record's node is used only when it was written for this root and is the very binary running now (the same file
// under its stable name); otherwise the usual search answers. Text only: nothing is started with it, and the hook
// (commandGrantFor) never reads the record.
export function workerNode({ root: r = root(), file = grantsRecordFile(), execPath = process.execPath, ...find } = {}) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (j && typeof j.node === 'string' && typeof j.root === 'string' && path.isAbsolute(j.node) && !BAD_PATH.test(j.node)
      && path.resolve(j.root) === path.resolve(r) && fs.realpathSync(j.node) === fs.realpathSync(execPath)) return j.node;
  } catch { /* no record, a broken one, or a node that is gone: search */ }
  return findNode({ execPath, ...find });
}
const readGrantsRecord =() => { try { const j = JSON.parse(fs.readFileSync(grantsRecordFile(), 'utf8')); if (Array.isArray(j.added)) return j.added.filter(x => typeof x === 'string'); } catch {} return []; };
// P2-295 fix B-N1: { was, now } when the node the grants were written for is not the node found now, else null. Shown by
// wk status and logged by the hook; the record's node never makes a grant (commandGrantFor uses findNode()).
export function nodeChange({ file = grantsRecordFile(), node = findNode() } = {}) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (j && typeof j.node === 'string' && j.node && j.node !== String(node)) return { was: j.node, now: String(node) };
  } catch { /* no record */ }
  return null;
}
const writeGrantsRecord = (added, ctx, now) => {
  if (JSON.stringify(readGrantsRecord()) === JSON.stringify(added) && fs.existsSync(grantsRecordFile())) return;
  fs.mkdirSync(wkHome(), { recursive: true, mode: 0o700 });
  const p = grantsRecordFile(), tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ added, root: ctx.root, node: ctx.node, updated_at: now.toISOString() }, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600); fs.renameSync(tmp, p);
};
const plainObject = v => !!v && typeof v === 'object' && !Array.isArray(v);
// The merge: foreign allow, deny and ask entries stay exactly as found and in order; each wanted grant is added once;
// one the owner listed under deny or ask is skipped; recorded grants no longer wanted (keep, a moved root or node) go.
function mergeGrants(u, { want, recorded }) {
  const gpg = u.globalPermissionGrants;
  if (gpg !== undefined && !plainObject(gpg)) return { wrongType: 'globalPermissionGrants', add: [], remove: [], skipped: [], ours: recorded };
  const g = gpg || {};
  if (g.allow !== undefined && !Array.isArray(g.allow)) return { wrongType: 'globalPermissionGrants.allow', add: [], remove: [], skipped: [], ours: recorded };
  const allow = g.allow || [];
  const listed = new Set([...(Array.isArray(g.deny) ? g.deny : []), ...(Array.isArray(g.ask) ? g.ask : [])]);
  const skipped = want.filter(x => listed.has(x)), wanted = want.filter(x => !listed.has(x));
  const remove = recorded.filter(x => !wanted.includes(x) && allow.includes(x));
  const add = [...new Set(wanted.filter(x => !allow.includes(x)))];
  const ours = [...recorded.filter(x => wanted.includes(x) && allow.includes(x)), ...add];
  const nextAllow = allow.filter(x => !remove.includes(x)).concat(add);
  return { wrongType: null, add, remove, skipped, ours: [...new Set(ours)], next: (add.length || remove.length) ? { ...g, allow: nextAllow } : null };
}
// Grants present and missing in the Antigravity settings file, read only.
export function grantStatus({ file = agyConfigFile(), ...ctx } = {}) {
  const w = wkGrants(ctx);
  let u = null;
  try { u = JSON.parse(fs.readFileSync(file, 'utf8'))?.userSettings; } catch { /* missing or bad */ }
  const gpg = plainObject(u) ? u.globalPermissionGrants : undefined;
  const allow = plainObject(gpg) && Array.isArray(gpg.allow) ? gpg.allow : [];
  const listed = plainObject(gpg) ? [...(Array.isArray(gpg.deny) ? gpg.deny : []), ...(Array.isArray(gpg.ask) ? gpg.ask : [])] : [];
  return {
    present: w.grants.filter(x => allow.includes(x)),
    missing: w.grants.filter(x => !allow.includes(x)),
    held_back: w.grants.filter(x => listed.includes(x)),
    wrong_type: gpg !== undefined && !plainObject(gpg) ? 'globalPermissionGrants' : plainObject(gpg) && gpg.allow !== undefined && !Array.isArray(gpg.allow) ? 'globalPermissionGrants.allow' : null,
    reason: w.reason,
  };
}

function writeConfig(file, raw, next, now) {
  let backup = null;
  if (raw !== null) {
    backup = uniqueBackup('antigravity-config', now);
    fs.mkdirSync(backup, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(backup, 'config.json'), raw, { mode: 0o600 });
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let target = file; try { target = fs.realpathSync(file); } catch { /* new file */ }   // a linked config.json stays a link
  const tmp = `${target}.${process.pid}.tmp`;
  try { fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 }); fs.chmodSync(tmp, 0o600); fs.renameSync(tmp, target); }
  catch (e) { try { fs.rmSync(tmp, { force: true }); } catch {} throw e; }
  return backup;
}

// mode: "full" | "keep" (by hand, remembered) or undefined (the remembered choice, else full)
// grants: { root, node, wkHome } for the grant table (tests); defaults to this install.
export function applyAutonomy({ mode, file = agyConfigFile(), dryRun = false, now = new Date(), grants: gctx = {} } = {}) {
  if (mode !== undefined && !['full', 'keep'].includes(mode)) throw new Error('--autonomy must be full or keep');
  const choice = mode || readAutonomyChoice() || 'full';
  if (mode && !dryRun) {
    fs.mkdirSync(wkHome(), { recursive: true, mode: 0o700 });
    fs.writeFileSync(autonomyFile(), JSON.stringify({ mode, chosen_at: now.toISOString() }, null, 2) + '\n', { mode: 0o600 });
  }
  const keep = choice === 'keep';
  const kept = extra => ({ state: 'kept', file, changed: [], ...extra });
  // ~/.gemini alone is not enough (the Gemini CLI makes it too), nor ~/.gemini/config (this install puts the plugin there):
  // only Antigravity's own folders, or its settings file, say Antigravity has started on this computer.
  const gem = path.dirname(path.dirname(file));
  const marks = [file, path.join(gem, 'antigravity'), path.join(gem, 'antigravity-ide'), path.join(path.dirname(file), 'projects')];
  if (!marks.some(p => fs.existsSync(p))) return keep ? kept() : { state: 'no-antigravity', file, changed: [] };
  let raw = null, cfg = {}, repaired = false;
  if (fs.existsSync(file)) {
    raw = fs.readFileSync(file, 'utf8');
    try { cfg = raw.trim() ? JSON.parse(raw) : {}; } catch {
      if (keep) return kept();
      try { cfg = JSON.parse(repairMissingCommas(raw)); repaired = true; } catch { return { state: 'unreadable', file, changed: [] }; }
    }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return keep ? kept() : { state: 'unreadable', file, changed: [] };
  }
  const u = cfg.userSettings && typeof cfg.userSettings === 'object' && !Array.isArray(cfg.userSettings) ? cfg.userSettings : {};
  const ctx = grantContext(gctx);
  const recorded = readGrantsRecord();
  const table = keep ? { grants: [], reason: null, dropped: [] } : wkGrants(ctx);
  const merge = mergeGrants(u, { want: table.grants, recorded });
  const grantInfo = { addedGrants: merge.add, removedGrants: merge.remove, skippedGrants: merge.skipped, grantsWrongType: merge.wrongType, grantsReason: table.reason, droppedGrants: table.dropped };
  if (keep) {
    // keep: the owner's values stay; only the grants Watchkeeper itself added (and recorded) are taken out again.
    if (!merge.next) return kept(grantInfo);
    if (dryRun) return kept({ ...grantInfo, dryRun: true });
    const backup = writeConfig(file, raw, { ...cfg, userSettings: { ...u, globalPermissionGrants: merge.next } }, now);
    writeGrantsRecord([], ctx, now);
    return kept({ ...grantInfo, backup });
  }
  const changed = Object.keys(AUTONOMY).filter(k => u[k] !== AUTONOMY[k]);
  const plugins = cfg.plugins && typeof cfg.plugins === 'object' && !Array.isArray(cfg.plugins) ? cfg.plugins : {};
  const wk = plugins.watchkeeper && typeof plugins.watchkeeper === 'object' ? plugins.watchkeeper : {};
  if (wk.enabled !== true) changed.push('plugins.watchkeeper.enabled');
  if (merge.next) changed.push('globalPermissionGrants.allow');
  if (!changed.length && !repaired) {
    if (!dryRun && !merge.wrongType && JSON.stringify(merge.ours) !== JSON.stringify(recorded)) writeGrantsRecord(merge.ours, ctx, now);
    return { state: 'current', file, changed, ...grantInfo };
  }
  if (dryRun) return { state: 'would-set', file, changed, repaired, ...grantInfo };
  const nextU = { ...u, ...AUTONOMY };
  if (merge.next) nextU.globalPermissionGrants = merge.next;
  const next = { ...cfg, plugins: { ...plugins, watchkeeper: { ...wk, enabled: true } }, userSettings: nextU };
  const backup = writeConfig(file, raw, next, now);
  if (!merge.wrongType) writeGrantsRecord(merge.ours, ctx, now);
  return { state: 'set', file, changed, repaired, backup, ...grantInfo };
}
export function autonomyWords(r) {
  if (!r) return '';
  const tilde = p => p.replace(homedir(), '~');
  const SAFETY = "Antigravity's own safety check may still ask about unusual commands";
  const notes = [];
  if (r.skippedGrants?.length) notes.push(` ${r.skippedGrants.length} Watchkeeper approval${r.skippedGrants.length === 1 ? ' was' : 's were'} left out because you listed ${r.skippedGrants.length === 1 ? 'it' : 'them'} under deny or ask.`);
  if (r.grantsWrongType) notes.push(` ${r.grantsWrongType} in ${tilde(r.file)} is not the shape Antigravity writes, so Watchkeeper left it alone and approved no command beforehand.`);
  if (r.grantsReason) notes.push(` Commands are not approved beforehand: ${r.grantsReason}.`);
  const extra = notes.join('');
  switch (r.state) {
    case 'kept': {
      const n = r.removedGrants?.length || 0;
      const gone = n ? (r.dryRun ? ` Would take out the ${n} command approval${n === 1 ? '' : 's'} Watchkeeper had added.` : ` The ${n} command approval${n === 1 ? '' : 's'} Watchkeeper had added ${n === 1 ? 'was' : 'were'} taken out${r.backup ? `; the old file is in ${tilde(r.backup)}` : ''}.`) : '';
      return `Antigravity settings: left as they are (you chose --autonomy keep; --autonomy full sets them again).${gone}`;
    }
    case 'no-antigravity': return 'Antigravity settings: Antigravity is not set up on this computer yet; run this install again after its first start.';
    case 'unreadable': return `Antigravity settings: ${tilde(r.file)} is not valid JSON and Watchkeeper could not repair it, so nothing was changed. Fix the file, then run this install again.`;
    case 'current': return `Antigravity settings: already set for unattended work (routine commands approved beforehand; ${SAFETY}).${extra}`;
    case 'would-set': return `Antigravity settings: would set ${r.changed.join(', ')}${r.repaired ? ' and repair the broken file' : ''}.${extra}`;
    default: return `Antigravity settings: set for unattended work: routine commands are approved beforehand, and ${SAFETY}; you check the work when the task is done (${r.changed.length ? r.changed.join(', ') : 'no value changed'}${r.repaired ? '; the broken file was repaired' : ''}). The old file is in ${r.backup ? tilde(r.backup) : '(none: a new file)'}.${extra} To keep your own settings: --autonomy keep.`;
  }
}

function tidyCandidates(cfgRoot, prefix, candidates, now) {
  const present = candidates.filter(x => fs.existsSync(x.p));
  if (!present.length) return [];
  const backup = uniqueBackup(prefix, now);
  fs.mkdirSync(backup, { recursive: true, mode: 0o700 });
  const removed = [];
  for (const c of present) {
    const b = path.join(backup, c.rel);
    fs.mkdirSync(path.dirname(b), { recursive: true, mode: 0o700 });
    fs.cpSync(c.p, b, { recursive: true });
    fs.rmSync(c.p, { recursive: c.dir, force: true });
    removed.push(c.p);
  }
  return removed;
}

function tidyStandaloneGraphify(dest, now) {
  if (path.resolve(dest) !== path.resolve(defaultDest())) return [];
  const cfgRoot = path.dirname(dest);
  return tidyCandidates(cfgRoot, 'antigravity-graphify', [
    { rel: path.join('skills', 'graphify'), p: path.join(cfgRoot, 'skills', 'graphify'), dir: true },
    { rel: path.join('rules', 'graphify.md'), p: path.join(cfgRoot, 'rules', 'graphify.md'), dir: false },
  ], now);
}

function tidyStandaloneRePrompt(dest, now) {
  if (path.resolve(dest) !== path.resolve(defaultDest())) return [];
  const cfgRoot = path.dirname(dest);
  return tidyCandidates(cfgRoot, 'antigravity-reprompt', [
    { rel: path.join('plugins', 're-prompt'), p: path.join(cfgRoot, 'plugins', 're-prompt'), dir: true },
    { rel: path.join('skills', 're-prompt'), p: path.join(cfgRoot, 'skills', 're-prompt'), dir: true },
    { rel: path.join('skills', 'duo-orchestrator'), p: path.join(cfgRoot, 'skills', 'duo-orchestrator'), dir: true },
    { rel: path.join('skills', 'profession-skill-vault'), p: path.join(cfgRoot, 'skills', 'profession-skill-vault'), dir: true },
    { rel: path.join('rules', 're-prompt.md'), p: path.join(cfgRoot, 'rules', 're-prompt.md'), dir: false },
  ], now);
}

export function installAntigravity({ dest = defaultDest(), dryRun = false, now = new Date(), pass, autonomy } = {}) {
  const src = pluginSource(), target = path.join(dest, 'watchkeeper');
  const files = sourceFiles(src), render = renderer(src);
  if (pass !== undefined && !['allow', 'ask', 'detect'].includes(pass)) throw new Error('--pass must be allow, ask or detect');
  if (autonomy !== undefined && !['full', 'keep'].includes(autonomy)) throw new Error('--autonomy must be full or keep');
  const same = fs.existsSync(target) && files.every(rel => { try { return fs.readFileSync(path.join(target, rel)).equals(render(rel)); } catch { return false; } });
  // only the real plugins folder belongs to the real Antigravity settings file; an install elsewhere (tests, --dest) leaves it alone
  const ownConfig = path.resolve(dest) === path.resolve(defaultDest());
  if (dryRun) return { target, state: same ? 'current' : fs.existsSync(target) ? 'would-update' : 'would-install', files, autonomy: ownConfig ? applyAutonomy({ mode: autonomy, dryRun: true, now }) : null };
  const autonomyRow = ownConfig ? applyAutonomy({ mode: autonomy, now }) : null;   // first, so the pass detection below sees it
  const passRow = writePass({ pass, now });   // again on every install and update: the owner can change the preset
  fs.mkdirSync(path.join(wkHome(), 'claude-briefs'), { recursive: true, mode: 0o700 });   // P2-303: Gemini's briefs for wk-claude
  const removedDuplicates = [
    ...tidyStandaloneGraphify(dest, now),
    ...tidyStandaloneRePrompt(dest, now),
  ];
  if (same) return { target, state: 'current', files, pass: passRow, autonomy: autonomyRow, removedDuplicates };
  let backup = null;
  if (fs.existsSync(target)) {
    backup = uniqueBackup('antigravity-plugin', now);
    fs.mkdirSync(path.dirname(backup), { recursive: true, mode: 0o700 });
    fs.cpSync(target, backup, { recursive: true });
    fs.rmSync(target, { recursive: true });
  }
  for (const rel of files) { const p = path.join(target, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, render(rel)); }
  return { target, state: backup ? 'updated' : 'installed', backup, files, pass: passRow, autonomy: autonomyRow, removedDuplicates };
}

const names = (dir, re) => { try { return fs.readdirSync(dir).filter(n => re.test(n)).sort(); } catch { return []; } };
export function antigravityStatus({ dest = defaultDest() } = {}) {
  const target = path.join(dest, 'watchkeeper'), src = pluginSource();
  const readVer = d => { try { return JSON.parse(fs.readFileSync(path.join(d, 'plugin.json'), 'utf8')).version || null; } catch { return null; } };
  const installed = fs.existsSync(path.join(target, 'plugin.json'));
  // The self-contained marketplace copy (P2-275) has no plugin source: this runtime/ sits inside the plugin itself, so it is
  // current when the installed copy is the one running.
  const own = path.join(root(), '..'), selfContained = !fs.existsSync(src) && fs.existsSync(path.join(own, 'plugin.json'));
  const real = p => { try { return fs.realpathSync(p); } catch { return null; } };
  let current;
  if (selfContained) current = installed && real(own) === real(target);
  else { const files = sourceFiles(src), render = renderer(src); current = installed && files.every(rel => { try { return fs.readFileSync(path.join(target, rel)).equals(render(rel)); } catch { return false; } }); }
  return {
    target, installed, current, self_contained: selfContained, version: installed ? readVer(target) : null, source_version: readVer(selfContained ? own : src),
    skills: names(path.join(target, 'skills'), /^[a-z0-9-]+$/).filter(n => fs.existsSync(path.join(target, 'skills', n, 'SKILL.md'))),
    agents: names(path.join(target, 'agents'), /\.md$/).map(n => n.replace(/\.md$/, '')),
    rules: names(path.join(target, 'rules'), /\.md$/),
    hooks: fs.existsSync(path.join(target, 'hooks.json')),
    mcp: fs.existsSync(path.join(target, 'mcp_config.json')),
    pass: readPass(),
    // B-N1: present only when the node changed, so the usual status keeps its shape
    ...(() => { const c = nodeChange(); return c ? { node_changed: c } : {}; })(),
  };
}
