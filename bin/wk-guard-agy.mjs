#!/usr/bin/env node
// Antigravity PreToolUse hook (P2-223): turns Antigravity's hook input into wk-guard's input, so Gemini meets the same
// rules as Claude (kill switch, excluded paths, hard resets and force pushes, secrets, gated classes).
// In:  stdin {toolCall: {name, args}, conversationId, cwd, workspacePaths, ...}   (camelCase; antigravity.google/docs/hooks)
// hooks.json matches every tool (matcher ""), so the hook sees every call in Antigravity, the owner's own chats too.
// Watchkeeper's rules apply only to the conversations that do Watchkeeper work: from the first call that runs a
// Watchkeeper script (wk-task, wk-suggest, wk-state, wk-ask-claude, wk-ask, wk-keys), names the data folder, or has a cwd, workspace or
// path in it, until the conversation ends. That call marks the conversation in <data>/gemini/guarded.jsonl and meets the
// rules itself. Without a conversationId, each call is judged alone. Your own chats get none of those rules: no kill
// switch, no log, only the pass decision below. Two things hold in every conversation since P2-356: the edit rules
// (editGate in lib.mjs) refuse a whole-file rewrite of a large file for a local change and a comment line in place of
// code, and a command that destroys work asks you first (force_ask), under Turbo too.
// Out: {"decision":"deny","reason":"..."} when wk-guard blocks. Otherwise the pass decision:
//   allow: Antigravity runs the call without asking you. ask: Antigravity asks you first; an unattended run (the hourly
//   automation) then refuses the call.
//   This machine's decision is in ~/.wk/antigravity-hook.json (written by wk-antigravity install; "allow" only under the
//   Turbo preset, eager commands and Turbo browser scripts). Your own chats get it for every tool (no file, as in the
//   self-contained marketplace plugin: the same three settings are read at each call, so allow only under Turbo).
//   In Watchkeeper's conversations the 8 tools below get it (no file: config/gemini.json hook_pass_decision, else "ask"),
//   Every other tool gets it too once it has passed the same checks (P2-289), but only "allow" carries over: without the
//   machine's "allow" it gets "ask". A tool that runs commands is checked as a shell command first; an MCP tool whose
//   name says it pushes, sends, writes or deletes elsewhere always gets "ask".
// Antigravity ignores a hook that exits non-zero, so this always exits 0 and fails closed by printing deny.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { gates, glob2re, touchTaskHeartbeat, editGate, destructiveCommand } from './lib.mjs';
import { keyGuard } from './api-drive-lib.mjs';
import { detectPass, commandGrantFor, readCommand, nodeChange, GRANT_TABLE, matchSub, forbiddenFlag } from './antigravity-lib.mjs';

const HERE_FILE = fileURLToPath(import.meta.url);
const BIN = path.dirname(HERE_FILE);
const say = o => { process.stdout.write(JSON.stringify(o) + '\n'); };
const deny = reason => say({ decision: 'deny', reason: String(reason).trim().slice(0, 1000) || 'Watchkeeper refused this call.' });
const GIT_PUSH = /\bgit\b[^;&|\n]*\spush\b/;
// P2-295: the owner's steps are never the worker's. Answering a card (wk-suggest decide, also through the wk.mjs front)
// can merge a task that the merge policy keeps for the owner (legal work); merge, undo, automerge and approve-remove are
// Watchkeeper's or the owner's. Checked on the command text, like GIT_PUSH: a plain refusal instead of an Allow card.
// P2-295 fix B-M2: discard joins them (throwing a task away is the owner's step), with hold, release and sweep, which the
// grants never held either. Both patterns are tried on the raw text and on the text with quotes and backslashes taken
// out (fix B-S2), so 'mer''ge' or g\it p\ush is read as the shell reads it.
export const OWNER_STEP = /\bwk-suggest\.mjs["']?\s+["']?decide\b|\bwk-task\.mjs["']?\s+["']?(?:merge|undo|automerge|approve-remove|discard|hold|release|sweep)\b|\bwk\.mjs["']?\s+["']?(?:wk-)?suggest["']?\s+["']?decide\b/;
const pick = (o, keys) => { for (const k of keys) if (typeof o[k] === 'string' && o[k]) return o[k]; return undefined; };
export const KNOWN = ['run_command', 'view_file', 'read_file', 'write_to_file', 'write_file', 'replace_file_content', 'edit_file', 'multi_replace_file_content', 'list_dir', 'grep_search', 'find_by_name'];
// path arguments of Antigravity's tools (hooks docs and agy-facts), plus the usual spellings
const PATH_KEYS = ['AbsolutePath', 'TargetFile', 'FilePath', 'DirectoryPath', 'SearchPath', 'SearchDirectory', 'Directory', 'File', 'Path', 'Uri', 'Source', 'Destination', 'SourcePath', 'DestinationPath', 'file_path', 'path', 'notebook_path', 'uri'];
const pathsIn = args => {
  const out = PATH_KEYS.map(k => args[k]).filter(v => typeof v === 'string' && v);
  for (const [k, v] of Object.entries(args)) if (typeof v === 'string' && v && /(path|file|dir(ectory)?)$/i.test(k) && !out.includes(v)) out.push(v);
  return out;
};
const WRITE_TOOL = /write|replace|edit|create|delete|remove|move|rename|save|patch|mkdir|copy/i;
// P2-289 (review M1): a tool whose name says it runs or types commands (send_command_input, a terminal or shell tool)
// is checked as a shell command, like run_command: the policy, hard resets, force pushes, keys and "Gemini never pushes".
const COMMAND_TOOL = /command|terminal|shell|exec|run|script|console|repl|eval|spawn/i;
export const isCommandTool = name => name === 'run_command' || (!KNOWN.includes(name) && COMMAND_TOOL.test(name));
// An outside tool (MCP) whose name says it changes something elsewhere still asks you first, even under "allow".
const MCP_TOOL = /^mcp|__/i;
const OUTSIDE_CHANGE = /push|commit|merge|deploy|publish|release|send|post|delete|remove|create|write|update|upload|pay|charge|transfer|invite|share/i;
const commandText = args => {
  const vals = Object.values(args).filter(v => typeof v === 'string' && v);
  return vals.length ? vals.join('\n') : JSON.stringify(args);
};

// Antigravity tool -> the Claude tool wk-guard knows. Argument names from the hooks docs; other known spellings as a fallback.
export function callOf(ev) {
  const call = ev && typeof ev.toolCall === 'object' && ev.toolCall ? ev.toolCall : {};
  const name = typeof call.name === 'string' ? call.name : '';
  let args = call.args;
  if (typeof args === 'string') { try { args = JSON.parse(args); } catch { /* kept as text */ } }
  if (typeof args === 'string') args = { CommandLine: args };   // a bare string is checked as a command
  if (!args || typeof args !== 'object') args = {};
  return { name, args };
}
export function toGuard(ev) {
  const { name, args } = callOf(ev);
  const cwd = pick(args, ['Cwd', 'cwd']) || (typeof ev.cwd === 'string' && ev.cwd) || (Array.isArray(ev.workspacePaths) && typeof ev.workspacePaths[0] === 'string' ? ev.workspacePaths[0] : undefined);
  const file = pick(args, ['AbsolutePath', 'TargetFile', 'FilePath', 'file_path', 'path', 'Path']);
  const t = (tool_name, tool_input) => ({ tool_name, tool_input, cwd });
  switch (name) {
    case 'run_command': {
      const cmd = pick(args, ['CommandLine', 'commandLine', 'Command', 'command', 'cmd']);
      return t('Bash', { command: cmd !== undefined ? cmd : JSON.stringify(args) });   // unknown shape: the whole args are checked
    }
    case 'view_file':
    case 'read_file': return t('Read', { file_path: file || '' });
    case 'write_to_file':
    case 'write_file': return t('Write', { file_path: file || '', content: pick(args, ['CodeContent', 'Content', 'content']) || '' });
    case 'replace_file_content':
    case 'edit_file': { const was = pick(args, ['TargetContent', 'Target', 'old_string']);   // P2-356: the replaced text, for the edit rules only
      return t('Edit', { file_path: file || '', new_string: pick(args, ['ReplacementContent', 'Replacement', 'new_string']) || '', ...(was !== undefined ? { old_string: was } : {}) }); }
    case 'multi_replace_file_content': {
      const chunks = Array.isArray(args.ReplacementChunks) ? args.ReplacementChunks : [];
      return t('MultiEdit', { file_path: file || '', edits: chunks.map(c => ({ new_string: c && typeof c === 'object' ? String(c.ReplacementContent ?? '') : String(c), ...(c && typeof c === 'object' && typeof c.TargetContent === 'string' ? { old_string: c.TargetContent } : {}) })) });
    }
    case 'list_dir': return t('LS', { path: pick(args, ['DirectoryPath', 'SearchPath', 'path']) || '' });
    case 'grep_search': return t('Grep', { pattern: pick(args, ['Query', 'pattern']) || '', path: pick(args, ['SearchPath', 'SearchDirectory', 'DirectoryPath', 'path']) || '' });
    case 'find_by_name': return t('Glob', { pattern: pick(args, ['Pattern', 'pattern']) || '', path: pick(args, ['SearchDirectory', 'SearchPath', 'DirectoryPath', 'path']) || '' });
    default: {
      if (isCommandTool(name)) return t('Bash', { command: commandText(args) });
      // any other tool: the kill switch and the secret scan of its whole input apply; its paths meet the deny globs
      const ps = pathsIn(args);
      return t(name, ps.length ? { ...args, file_path: ps[0], path: ps[1] || ps[0] } : args);
    }
  }
}

const wkHome = () => path.resolve(process.env.WK_HOME || path.join(os.homedir(), '.wk'));
export function machinePass() {
  try { const d = JSON.parse(fs.readFileSync(path.join(wkHome(), 'antigravity-hook.json'), 'utf8')).pass; if (['allow', 'ask'].includes(d)) return d; } catch {}
  return null;
}
export function passDecision(name) {
  const m = machinePass();
  // P2-289: a tool outside the 8 known ones (manage_task, search_web, schedule, subagents, browser tools) has passed the
  // same checks (keys, data folder, protected paths, the stop switch) by now; under this machine's "allow" it runs
  // without a prompt too, so a scheduled run is never stopped by a question nobody is there to answer.
  if (!KNOWN.includes(name)) return m === 'allow' && !(MCP_TOOL.test(name) && OUTSIDE_CHANGE.test(name)) ? 'allow' : 'ask';
  if (m) return m;
  try { const d = JSON.parse(fs.readFileSync(path.join(BIN, '..', 'config', 'gemini.json'), 'utf8')).hook_pass_decision; if (['allow', 'ask', 'force_ask'].includes(d)) return d; } catch {}
  return 'ask';
}

// P2-295: on "allow", one of Watchkeeper's own table commands (wk-task take, done, ...) also carries
// permissionOverrides: ["command(<the table grant>)"], so Antigravity's own permission layer does not stop it with an
// Allow card. Only one plain command, this machine's node, a program in bin/ and a table subcommand; never on deny or ask.
// config/gemini.json hook_permission_overrides: false switches it off.
export function overridesOn() {
  try { return JSON.parse(fs.readFileSync(path.join(BIN, '..', 'config', 'gemini.json'), 'utf8')).hook_permission_overrides !== false; } catch { return true; }
}
export function permissionOverride(call, decision) {
  if (decision !== 'allow' || !call || !isCommandTool(call.name) || !overridesOn()) return null;
  const args = call.args && typeof call.args === 'object' ? call.args : {};
  const line = pick(args, ['CommandLine', 'commandLine', 'Command', 'command', 'cmd']) ?? (call.name === 'run_command' ? undefined : commandText(args));
  if (typeof line !== 'string') return null;
  const entry = commandGrantFor(line.trim(), { root: path.resolve(BIN, '..') });
  return entry ? [entry] : null;
}
const pass = (decision, call) => { const o = permissionOverride(call, decision); return o ? { decision, permissionOverrides: o } : { decision }; };

// The data folder (~/.wk or $WK_HOME) holds the tasks, the suggestions and the kill switch: no file tool writes there, except
// in worktrees/, where Gemini works. Symlinks are resolved first, so a link cannot lead around this.
const realish = p => {
  let cur = path.resolve(p); const rest = [];
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...rest.reverse()); }
    catch { const up = path.dirname(cur); if (up === cur) return path.resolve(p); rest.push(path.basename(cur)); cur = up; }
  }
};
const under = (p, dir) => p === dir || p.startsWith(dir + path.sep);
// The folders inside it that Gemini writes in: worktrees/ and (P2-303) claude-briefs/, the approvals table's own list. A folder
// that is itself a link gets no exception at all.
const openFolders = home => GRANT_TABLE.wkReadWrite.map(n => path.join(home, n)).filter(d => realish(d) === d);
export function dataWrite(name, args, cwd) {
  if (!(['write_to_file', 'write_file', 'replace_file_content', 'edit_file', 'multi_replace_file_content'].includes(name) || (!KNOWN.includes(name) && WRITE_TOOL.test(name)))) return null;
  const home = realish(wkHome()), open = openFolders(home);
  for (const raw of pathsIn(args)) {
    const p = realish(path.resolve(cwd || os.homedir(), raw.replace(/^~(?=\/|$)/, os.homedir())));
    if (under(p, home) && !open.some(d => p !== d && under(p, d))) return p;
  }
  return null;
}

// P2-272 (B): the skill vault (~/.gemini/skill-vault) is read-only to Gemini's file tools as well; the exposed skills
// (~/.wk/skills-exposed) already sit inside the data folder above. Reads there go on to wk-guard, which allows them in
// the lane after resolving links.
const skillVault = () => path.resolve(process.env.REPROMPT_SKILL_VAULT_DIR || path.join(os.homedir(), '.gemini', 'skill-vault'));
export function skillWrite(name, args, cwd) {
  if (!(['write_to_file', 'write_file', 'replace_file_content', 'edit_file', 'multi_replace_file_content'].includes(name) || (!KNOWN.includes(name) && WRITE_TOOL.test(name)))) return null;
  const vault = realish(skillVault());
  for (const raw of pathsIn(args)) {
    const p = realish(path.resolve(cwd || os.homedir(), raw.replace(/^~(?=\/|$)/, os.homedir())));
    if (under(p, vault)) return p;
  }
  return null;
}

// P2-278: the API drive's keys (~/.config/watchkeeper/keys or $WK_KEYS_DIR) are invisible to Gemini in every
// conversation, the owner's own chats too: no file tool may touch the folder (links resolved first), and no command may
// name it or a key file. Checked before anything else, so no pass decision ever lets a key through.
const keysHome = () => path.resolve(process.env.WK_KEYS_DIR || path.join(os.homedir(), '.config', 'watchkeeper', 'keys'));
const KEY_CMD = [/\.config\/watchkeeper\/keys\b/, /\b(gemini|anthropic)\.key\b/, /\$\{?WK_KEYS_DIR\b/];
export function keyTouch(call, cwd) {
  const dir = keysHome(), real = realish(dir);
  for (const raw of pathsIn(call.args)) {
    const abs = path.resolve(cwd || os.homedir(), raw.replace(/^~(?=\/|$)/, os.homedir()));
    if (under(abs, dir) || under(realish(abs), real) || KEY_CMD.slice(0, 2).some(r => r.test(abs))) return raw;
  }
  if (isCommandTool(call.name)) {
    const text = JSON.stringify(call.args);
    if (KEY_CMD.some(r => r.test(text)) || text.includes(dir) || text.includes(real)) return 'the command';
  }
  return null;
}

// ---------------------------------------------------------------- which conversations do Watchkeeper work
// P2-305: the owner's board and the week engine count too (wk-board, wk-engine, and the engine through the wk.mjs front), so a
// chat that names them by a relative path meets the rules below instead of passing as the owner's own chat.
const WK_SCRIPT = /(^|[^A-Za-z0-9_-])wk-(task|suggest|state|ask-claude|ask|keys|claude|board|engine)(\.mjs)?(?![A-Za-z0-9_-])/;
const ENGINE_FRONT = /(^|[^A-Za-z0-9_-])wk(\.mjs)?[\\"']*\s+[\\"']*\/?engine(?![A-Za-z0-9_-])/i;
const guardedFile = () => path.join(wkHome(), 'gemini', 'guarded.jsonl');
const convOf = ev => (ev && typeof ev.conversationId === 'string' && ev.conversationId && ev.conversationId.length <= 200 ? ev.conversationId : null);
export function isWkWork(ev, call, cwd) {
  const home = wkHome(), real = realish(home);
  const inData = raw => {
    if (typeof raw !== 'string' || !raw) return false;
    const p = realish(path.resolve(cwd || os.homedir(), raw.replace(/^~(?=\/|$)/, os.homedir())));
    return under(p, real) || under(path.resolve(cwd || os.homedir(), raw.replace(/^~(?=\/|$)/, os.homedir())), home);
  };
  const places = [cwd, typeof ev.cwd === 'string' ? ev.cwd : null, ...(Array.isArray(ev.workspacePaths) ? ev.workspacePaths : [])];
  if (places.some(inData)) return true;
  if (pathsIn(call.args).some(inData)) return true;
  if (isCommandTool(call.name)) {
    const text = JSON.stringify(call.args);
    // also on the text with quotes and backslashes taken out, the way the shell reads wk-bo""ard (as for OWNER_STEP)
    if ([text, text.replace(/['"\\]/g, '')].some(t => WK_SCRIPT.test(t) || ENGINE_FRONT.test(t)) || text.includes(BIN)) return true;
    const names = [home, real, '~/.wk', '$HOME/.wk', '${HOME}/.wk', '$WK_HOME', '${WK_HOME}'];
    if (home.startsWith(os.homedir() + path.sep)) names.push('~' + home.slice(os.homedir().length));
    if (names.some(n => text.includes(n))) return true;
  }
  return false;
}
export function isMarked(conv) {
  try { return fs.readFileSync(guardedFile(), 'utf8').split('\n').some(l => { try { return JSON.parse(l).conversation_id === conv; } catch { return false; } }); } catch { return false; }
}
export function mark(conv, now = new Date()) {
  const f = guardedFile(); fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 }); fs.chmodSync(path.dirname(f), 0o700);
  let lines = []; try { lines = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean); } catch {}
  lines.push(JSON.stringify({ at: now.toISOString(), conversation_id: conv }));
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, lines.slice(-500).join('\n') + '\n', { mode: 0o600 }); fs.chmodSync(tmp, 0o600); fs.renameSync(tmp, f);
}

// P2-302: one task per chat, and no task in a chat that is already long. Every model call re-reads the whole chat, so a
// task taken in a long chat, or a second task in the same chat, costs several times what a new chat costs (P2-302 audit:
// three chats of 62 to 161 turns made 1,133 calls at about 230k tokens each). Returns the refusal, or null.
export const LONG_CHAT_TURNS = 8;
const TAKE_CMD = /\bwk-task(?:\.mjs)?["']?\s+["']?take\b|\bwk-takeover(?:\.mjs)?["']?\s+["']?brief\b[^\n]*\s--claim\b/;
const takesFile = () => path.join(wkHome(), 'gemini', 'takes.jsonl');
const jsonLines = f => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };
// Stop turns of this chat so far, from the Stop hook's log (one line per finished turn; the log keeps the last 500)
export const turnsOf = conv => jsonLines(path.join(wkHome(), 'gemini', 'sessions.jsonl')).filter(o => o && o.conversation_id === conv).length;
// A take call from this chat counts once a task was taken within 2 minutes after it; a refused take (exit 5 or 7) does not.
// Each taken task belongs to the nearest take call before it, from any chat (P2-302 review): a chat whose take was refused
// is not charged with a task another chat took a moment later. A call up to 1 s after the take still counts (clock rounding).
export function tookInChat(conv) {
  const calls = jsonLines(takesFile()).map(o => ({ conv: o && o.conversation_id, at: Date.parse(o && o.at) })).filter(o => Number.isFinite(o.at));
  if (!calls.some(o => o.conv === conv)) return false;
  const dir = path.join(wkHome(), 'tasks');
  let ids = []; try { ids = fs.readdirSync(dir); } catch { return false; }
  for (const id of ids) {
    let m; try { m = JSON.parse(fs.readFileSync(path.join(dir, id, 'meta.json'), 'utf8')); } catch { continue; }
    const t = Date.parse(m && m.taken_at);
    if (!Number.isFinite(t)) continue;
    const near = calls.filter(o => t >= o.at - 1000 && t <= o.at + 120000);
    if (!near.length) continue;
    const before = near.filter(o => o.at <= t);
    const from = before.length ? before.reduce((x, y) => (y.at > x.at ? y : x)) : near.reduce((x, y) => (y.at < x.at ? y : x));
    if (from.conv === conv) return true;
  }
  return false;
}
export function recordTake(conv, now = new Date()) {
  const f = takesFile(); fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  const lines = jsonLines(f).slice(-499).map(o => JSON.stringify(o));
  lines.push(JSON.stringify({ at: now.toISOString(), conversation_id: conv }));
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, lines.join('\n') + '\n', { mode: 0o600 }); fs.renameSync(tmp, f);
}
export const NEW_CHAT = "Take it in a new chat: the W panel's Start button opens one with the task's prompt (or open a new chat and run /wk-take-task there).";
export function takeRule(cmd, conv) {
  if (!conv || ![cmd, cmd.replace(/['"\\]/g, '')].some(t => TAKE_CMD.test(t))) return null;
  const turns = turnsOf(conv);
  if (turns >= LONG_CHAT_TURNS) return `watchkeeper blocked (gemini): this chat is already long (${turns} turns), and every model call re-reads the whole chat. ${NEW_CHAT}`;
  if (tookInChat(conv)) return `watchkeeper blocked (gemini): this chat already took a task. One task per chat: reply with one line and stop. ${NEW_CHAT}`;
  try { recordTake(conv); } catch {}
  return null;
}

// P2-295 fix B-S2 and B-M1: the stricter reading of Gemini's shell commands. Returns the refusal, or null.
const PLAIN_MSG = 'watchkeeper blocked (gemini): Write this as one plain command: values in single quotes, on one line, no shell characters. Nothing stands before the node path, and no apostrophe inside a value (write "do not" for "don\'t").';
const NODE_EVAL = /(?:^|\s)(?:-e|--eval|-p|--print|-r|--require|--import)(?:[\s=]|$)/;
const WK_PROGRAM = /\bwk[-\w]*\.mjs\b|\bwk-[a-z-]+\b/;
const WRITE_OP = />|\b(?:tee|cp|mv|rm|truncate|ln|dd|install|rsync)\b|\bsed\b[^;&|\n]*\s-i/;
const esc = t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// P2-295 (director's fix after the review round). Where node and one of Watchkeeper's granted programs stand in one part
// of a line: { ni, pi, name }, or null. A granted command has node as its first word and the program as its second
// (ni 0, pi 1). Node's own flags stand between the two, and then pi is not 1.
const isNodeWord = w => /^node(?:\.exe)?$/.test(path.basename(String(w ?? '')));
const ownProgramName = w => {
  if (typeof w !== 'string' || !w || w.startsWith('-')) return null;
  const p = path.resolve(w), n = path.basename(p);
  return path.dirname(p) === BIN && Object.hasOwn(GRANT_TABLE.commands, n) ? n : null;
};
function ownRun(words) {
  if (!Array.isArray(words)) return null;
  const ni = words.findIndex(isNodeWord);
  if (ni < 0) return null;
  for (let pi = ni + 1; pi < words.length; pi++) { const name = ownProgramName(words[pi]); if (name) return { ni, pi, name }; }
  return null;
}
// One plain command that runs a granted program with node: every word after the program is the program's own
// (a note, a title, a detail), never node's flag and never a shell step.
export function ownPlainCommand(cmd) {
  const r = readCommand(String(cmd ?? ''));
  const o = r.plain && r.parts.length === 1 ? ownRun(r.parts[0]) : null;
  return !!o && o.ni === 0 && o.pi === 1;
}
// P2-295 (director): the line dataWrite draws for the file tools, for the shell. A line that writes (>, tee, cp, mv, rm,
// touch, sed -i ...) or runs an inline script (python -c, node -e, perl -e ...) never also names a place in the data folder
// outside worktrees/, by any path this check can read (absolute, ~, $HOME, $WK_HOME, $PWD, relative to the folder the line
// stands in, after cd or pushd, through a link), and never runs while it stands there. worktrees/ itself is a place to
// stand, never a thing to write to. A text check, not a wall: a script file, a path glued to an option, a variable or a
// path built at run time is not seen.
const DATA_MSG = "watchkeeper blocked (gemini): the shell never writes into Watchkeeper's data folder (tasks, suggestions, bridge, evidence). This line writes or runs an inline script (>, tee, cp, mv, rm, touch, sed -i, python -c, node -e) and names a place there or runs inside it. Read there in a line of its own; write only in your worktree; for the queue and the cards use wk-task and wk-suggest.";
const WRITE_MORE = /\b(?:touch|mkdir|rmdir|unlink|chmod|chown|patch|ditto|tar|unzip)\b|\s-(?:delete|exec|execdir)\b/;
const INLINE_SCRIPT = /\b(?:python[\d.]*|perl|ruby|node(?:js)?|deno|bun|php|osascript)\b[^;&|\n]*?\s-(?:[A-Za-z]*[cerEp]|-eval|-print)(?![\w-])/;
const noNullWrites = t => t.replace(/\d*&?>>?\s*\/dev\/null/g, '').replace(/\d*>&\d/g, '');
const lineWrites = u => WRITE_OP.test(u) || WRITE_MORE.test(u) || INLINE_SCRIPT.test(u);
const CD_LEAD = /^(?:\{|then|do|else|builtin|command|time|!)$/;
export function shellWritesData(cmd, cwd) {
  const u = noNullWrites(String(cmd ?? ''));
  if (!lineWrites(u)) return false;
  const home = realish(wkHome()), open = openFolders(home);
  // in the data folder and outside worktrees/ and claude-briefs/; those folders themselves count too, except as a place the
  // line goes to stand in
  const inData = (p, stand) => { const q = realish(p); return under(q, home) && !open.some(d => under(q, d) && (stand || q !== d)); };
  const expand = (w, cur) => w.replace(/^~(?=\/|$)/, os.homedir()).replace(/^\$\{?HOME\}?(?=\/|$)/, os.homedir())
    .replace(/^\$\{?WK_HOME\}?(?=\/|$)/, wkHome()).replace(/^\$\{?PWD\}?(?=\/|$)/, cur || '$PWD');
  // every word is read as a path: an absolute one as it is, any other against the folder the line stands in, when known
  const place = (w, cur) => { const t = expand(w, cur); return path.isAbsolute(t) ? t : cur && !/^[-$]/.test(t) ? path.resolve(cur, t) : null; };
  let cur = typeof cwd === 'string' && path.isAbsolute(cwd) ? cwd : null;
  if (cur && inData(cur, true)) return true;
  for (const part of u.split(/[;&|\n()`]+/)) {
    const words = part.split(/[\s<>='"]+/).filter(w => w && w.length <= 1024);
    const k = words.findIndex(w => w === 'cd' || w === 'pushd');
    const moves = k === 0 || (k === 1 && CD_LEAD.test(words[0]));
    for (const w of moves ? words.slice(0, k) : words) { const q = place(w, cur); if (q && inData(q, false)) return true; }
    if (!moves) continue;
    // cd and pushd move the folder the rest of the line stands in; a target this check cannot read leaves it where it was
    const args = words.slice(k + 1).filter(w => !/^-[A-Za-z]+$/.test(w) && w !== '--');
    const t = args.length ? expand(args[0], cur) : null;
    const next = t === null ? (words[k] === 'cd' ? os.homedir() : null) : t === '-' || /[$*?[]/.test(t) ? null : place(t, cur);
    if (!next) continue;
    if (inData(next, true)) return true;
    cur = next;
  }
  return false;
}
export function geminiCommandRule(cmd, cwd) {
  const text = String(cmd ?? ''), bare = text.replace(/['"\\]/g, '');
  const forms = [text, bare];
  const r = readCommand(text);
  if (!ownPlainCommand(text)) {
    // a line that starts as a granted command but is not one plain command: the refusal names the fix
    const o0 = ownRun(r.parts[0]);
    if (o0 && o0.ni === 0 && o0.pi === 1) return PLAIN_MSG;
    // node -e and friends that name a Watchkeeper program run it with no grant's check
    if (forms.some(t => /\bnode(?:\.exe)?\b/.test(t) && NODE_EVAL.test(t) && (t.includes(BIN) || WK_PROGRAM.test(t))))
      return 'watchkeeper blocked (gemini): node -e, -p, -r and --import never run Watchkeeper\'s programs. Run the program itself as one plain command.';
    // shell writes into the queue, the suggestions, the bridge or the evidence (only Watchkeeper's programs write there)
    const homes = [...new Set([wkHome(), path.join(os.homedir(), '.wk')])].map(esc).join('|');
    const homeRe = new RegExp(`(?:${homes}|~/\\.wk|\\$\\{?HOME\\}?/\\.wk|\\$\\{?WK_HOME\\}?)/(?:tasks|suggestions\\.jsonl|bridge|evidence)(?![\\w.-])`);
    if (forms.some(t => { const u = noNullWrites(t); return lineWrites(u) && homeRe.test(u); })) return DATA_MSG;
    if (forms.some(t => shellWritesData(t, cwd))) return DATA_MSG;
  }
  for (const w of r.parts) {
    const o = ownRun(w);
    if (!o) continue;
    // node and a granted program, but something stands before node, between the two, or the line is not plain
    if (!(o.ni === 0 && o.pi === 1 && r.plain)) return PLAIN_MSG;
    const name = o.name, rest = w.slice(2), sub = matchSub(name, rest);
    if (name === 'wk-task.mjs' && rest[0] === 'add' && sub !== 'add --from gemini') return 'watchkeeper blocked (gemini): Gemini queues work only as its own: add --from gemini.';
    const bad = sub === null ? null : forbiddenFlag(name, sub, rest.slice(sub ? sub.split(' ').length : 0));
    if (bad && name === 'wk-takeover.mjs') return 'watchkeeper blocked (gemini): run wk-takeover from the workspace folder, without --cwd.';
    if (bad) return `watchkeeper blocked (gemini): ${name.replace(/\.mjs$/, '')} ${sub} never takes ${bad.split('=')[0]} from Gemini.`;
    if (name === 'wk-claude.mjs' && sub === 'run') { const why = claudeRunRule(rest.slice(1)); if (why) return `watchkeeper blocked (gemini): ${why}`; }
  }
  return null;
}
// P2-305 (the integration's security pass; R3 review, open point 1; R4): the week engine and the owner's board.
// The engine starts paid Claude work and runs each order's done-test without the owner's press. So Gemini never runs
// wk-engine (by any path, also through the wk.mjs front), and on the board it changes nothing the engine trusts: with
// wk-board it reads (list, show, sync, next, brief) and adds orders only as its own (add --from gemini, these words first,
// so a done-test it names waits for the owner). test, move and try are the owner's, a Claude tab's and the engine's.
// Read by words, the way a shell joins them (readCommand), in every simple command of the line and in a line handed to a
// shell (sh -c '...', eval '...'); a line with an inline script (python -c, node -e ...) never names either program.
// Returns the refusal, or null. A text check like the rest of this file, not a wall: a script file or a name built at
// run time is not seen. The board and the engine have their own second check (the job mark, the start check).
const ENGINE_MSG = 'watchkeeper blocked (gemini): Gemini never starts, stops or steers the week engine (wk-engine, wk engine). The owner starts it from a Claude tab or the W panel, and Stop ends it.';
const BOARD_MSG = "watchkeeper blocked (gemini): on the owner's board Gemini reads (wk-board list, show, next, brief, sync) and adds orders only as its own: wk-board add --from gemini ..., with these words first. A done-test is given or confirmed by the owner or a Claude tab, and they move the orders.";
const LEAD_WORD = /^(?:node(?:js)?(?:\.exe)?|env|sudo|nohup|time|command|exec|nice|caffeinate|g?timeout|xargs|npx|bun|deno|(?:ba|z|da|k)?sh|eval)$/;
const SHELL_WORD = /^(?:(?:ba|z|da|k)?sh|eval)$/;
// a word that may stand before a program and still leave it the program that runs: a runner, an option, VAR=value, a duration
const isLead = w => w.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || /^\d+(?:\.\d+)?[smhd]?$/.test(w) || LEAD_WORD.test(path.basename(w));
const ENGINE_SUBS = ['start', 'stop', 'status', 'tick', 'live', 'practice', '_loop'];
const BOARD_SUBS = ['add', 'list', 'show', 'sync', 'next', 'test', 'move', 'try', 'brief'];
const BOARD_READS = ['list', 'show', 'sync', 'next', 'brief', 'help', '--help', '-h'];
export function ownerProgramRule(cmd, depth = 0) {
  const text = String(cmd ?? '');
  if (depth === 0) {
    const named = [text, text.replace(/['"\\]/g, '')].find(t => INLINE_SCRIPT.test(t) && /(?<![\w-])wk-(?:engine|board)(?![\w-])/.test(t));
    if (named) return /(?<![\w-])wk-engine(?![\w-])/.test(named) ? ENGINE_MSG : BOARD_MSG;
  }
  for (const words of readCommand(text).parts) {
    const shell = words.some(w => SHELL_WORD.test(path.basename(w)));
    for (let k = 0; k < words.length; k++) {
      const w = words[k];
      // a line handed to a shell is read as a line of its own
      if (/\s/.test(w)) { if (shell && depth < 3) { const inner = ownerProgramRule(w, depth + 1); if (inner) return inner; } continue; }
      const base = path.basename(w), before = words.slice(0, k), next = words[k + 1];
      // node --check <file> only reads the file, so it is no run
      const lead = before.every(isLead) && !before.some(x => x === '--check');
      if (/^wk-engine(?:\.mjs)?$/.test(base) && (lead || ENGINE_SUBS.includes(next))) return ENGINE_MSG;
      // the front lowers its first word and drops a leading slash (bin/wk.mjs), so /engine and ENGINE are the engine too
      if (/^wk(?:\.mjs)?$/.test(base) && typeof next === 'string' && next.replace(/^\//, '').toLowerCase() === 'engine' && (lead || base === 'wk.mjs')) return ENGINE_MSG;
      if (/^wk-board(?:\.mjs)?$/.test(base) && (lead || BOARD_SUBS.includes(next))) {
        const rest = words.slice(k + 1);
        if (!rest.length || BOARD_READS.includes(rest[0])) continue;
        if (rest[0] === 'add' && rest[1] === '--from' && rest[2] === 'gemini' && !rest.slice(3).some(x => x === '--from' || x.startsWith('--from='))) continue;
        return BOARD_MSG;
      }
    }
  }
  return null;
}
// P2-303 review: Gemini hands Claude a brief only from ~/.wk/claude-briefs/ and only as itself (--from gemini). wk-claude
// checks the same again (a plain file, not a link), so this is the first of two walls.
export function claudeRunRule(args) {
  const a = Array.isArray(args) ? args : [];
  const i = a.indexOf('--file'), j = a.indexOf('--from');
  if (j >= 0 && a[j + 1] !== 'gemini') return 'wk-claude run takes --from gemini only.';
  if (i < 0 || typeof a[i + 1] !== 'string') return 'wk-claude run takes the brief with --file, a file you wrote in ~/.wk/claude-briefs/.';
  const f = a[i + 1].replace(/^~(?=\/|$)/, os.homedir()).replace(/^\$\{?HOME\}?(?=\/|$)/, os.homedir()).replace(/^\$\{?WK_HOME\}?(?=\/|$)/, wkHome());
  const briefs = path.join(wkHome(), 'claude-briefs'), dir = path.dirname(path.resolve(f));
  if (!path.isAbsolute(f) || !(dir === briefs || realish(dir) === realish(briefs)))
    return 'wk-claude run reads a brief only from ~/.wk/claude-briefs/: write it there with your file tool, then give that path.';
  return null;
}
// P2-295 fix B-N1: the node Antigravity runs is not the one the grants were written for. One line in guarded.jsonl per
// value per day; wk status shows it. The record's node never makes a grant (commandGrantFor uses findNode()).
export function logNodeChange(now = new Date()) {
  const ch = nodeChange(); if (!ch) return;
  const f = guardedFile(), day = now.toISOString().slice(0, 10);
  let lines = []; try { lines = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean); } catch {}
  if (lines.some(l => { try { const j = JSON.parse(l); return j.node_changed && String(j.at).slice(0, 10) === day && j.node_changed.was === ch.was && j.node_changed.now === ch.now; } catch { return false; } })) return;
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  lines.push(JSON.stringify({ at: now.toISOString(), node_changed: ch }));
  const tmp = `${f}.${process.pid}.tmp`;
  try { fs.writeFileSync(tmp, lines.slice(-500).join('\n') + '\n', { mode: 0o600 }); fs.renameSync(tmp, f); } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch {} throw e; }
}

export function main(raw) {
  let ev;
  try { ev = JSON.parse(raw || '{}'); } catch { return deny('Watchkeeper could not read the hook input, so it refused the call.'); }
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return deny('Watchkeeper could not read the hook input, so it refused the call.');
  const g = toGuard(ev);
  // P2-276: a call inside a task worktree is a sign of life for that task (never fails, never blocks)
  try { touchTaskHeartbeat(g.cwd, pathsIn(callOf(ev).args)); } catch {}
  { const kt = keyTouch(callOf(ev), g.cwd); if (kt) return deny(`watchkeeper blocked (keys): ${kt === 'the command' ? 'the command names' : 'the call touches'} the API key folder. The AI never reads the keys; ask the other model with wk-ask.`); }
  // P2-278 (the review's M1, M3, S2, S5): one rule set with the Claude Code guard
  { const kg = keyGuard({ tool: g.tool_name, input: g.tool_input, cwd: g.cwd, paths: pathsIn(callOf(ev).args) }); if (kg) return deny('watchkeeper blocked (keys): ' + kg); }
  // P2-356: the two edit rules hold in every conversation, your own chats too (editGate in bin/lib.mjs; it reads no policy)
  { const eg = editGate(g.tool_name, g.tool_input, g.cwd); if (eg) return deny('watchkeeper blocked (edit): ' + eg); }
  {
    const call = callOf(ev), conv = convOf(ev), work = isWkWork(ev, call, g.cwd);
    let guarded = work;
    if (conv) {
      guarded = isMarked(conv);
      if (!guarded && work) {
        try { mark(conv); } catch { return deny('Watchkeeper could not record this conversation as Watchkeeper work, so it refused the call.'); }
        guarded = true;
      }
    }
    if (!guarded) {
      // your own chat: none of Watchkeeper's work rules, no kill switch, no log. Since P2-356 a command that destroys work
      // (a hard reset, git clean -f, a forced push, branch -D, rm -r of / or the home folder) asks you first, under Turbo too.
      // (In a Watchkeeper conversation the shared guard refuses the same commands: destructiveCommand in wk-guard.mjs.)
      if (g.tool_name === 'Bash' && destructiveCommand(g.tool_input.command)) return say({ decision: 'force_ask', reason: 'Watchkeeper: this command can destroy work (a hard reset, a clean, a forced push, a branch delete or a delete of a whole folder tree). It runs only when you allow it.' });
      return say(pass(machinePass() || detectPass().pass, call));
    }
  }
  try { logNodeChange(); } catch {}   // a note only: never blocks, never grants
  if (!g.tool_name) return deny('Watchkeeper got a tool call without a name, so it refused it.');
  const call = callOf(ev);
  const hit = dataWrite(call.name, call.args, g.cwd);
  if (hit) return deny(`watchkeeper blocked (gemini): ${hit} is in Watchkeeper's data folder. Only Watchkeeper's own commands write there; work in your worktree, and write a brief for Claude in ~/.wk/claude-briefs/.`);
  const sk = skillWrite(call.name, call.args, g.cwd);
  if (sk) return deny(`watchkeeper blocked (gemini): ${sk} is in the skill vault; skill folders are read-only.`);
  // wk-guard checks two paths (file_path, path); a tool with more path arguments has the rest checked here
  const extra = KNOWN.includes(call.name) ? [] : pathsIn(call.args).slice(2);
  if (extra.length) {
    let res; try { res = gates({ allowMismatch: true }).denyPathGlobs.map(glob2re); } catch { return deny('Watchkeeper could not load its policy, so it refused the call.'); }
    const bad = extra.find(p => res.some(r => r.test(p)));
    if (bad) return deny(`watchkeeper blocked (path): ${bad} is excluded by gates.json; ask the owner for a gate.`);
  }
  // blocked.log goes to the workspace's .wk/ (as with Claude), else ~/.wk/
  const proj = (Array.isArray(ev.workspacePaths) && typeof ev.workspacePaths[0] === 'string' && path.isAbsolute(ev.workspacePaths[0]))
    ? ev.workspacePaths[0]
    : (typeof g.cwd === 'string' && path.isAbsolute(g.cwd) ? g.cwd : os.homedir());
  const r = spawnSync(process.execPath, [path.join(BIN, 'wk-guard.mjs')], { input: JSON.stringify(g), encoding: 'utf8', timeout: 8000,   // well inside the hook's 30 s, so a slow guard is a deny, never a skipped hook
    env: { ...process.env, CLAUDE_PROJECT_DIR: proj, CLAUDE_PLUGIN_ROOT: path.resolve(BIN, '..') } });
  if (r.status === 0) {
    // The shared guard answers first, as before P2-295 (its refusal is the one written to blocked.log); Gemini's own,
    // stricter rules follow for what it let through.
    if (g.tool_name === 'Bash') {
      const cmd = String(g.tool_input.command ?? ''), forms = [cmd, cmd.replace(/['"\\]/g, '')];
      // Gemini's own lane is stricter than Claude's: it works in a worktree and never pushes, so any git push stops here.
      // P2-295 (director): in one plain command that runs a granted Watchkeeper program, "git ... push" can only be words of a note or a title
      if (!ownPlainCommand(cmd) && forms.some(t => GIT_PUSH.test(t))) return deny('watchkeeper blocked (gemini): Gemini never pushes. Finish with wk-task done: Watchkeeper merges verified work by itself, and pushing stays with the owner.');
      if (forms.some(t => OWNER_STEP.test(t))) return deny("watchkeeper blocked (gemini): Gemini never merges, undoes, discards or answers the owner's cards. Finish with wk-task done: Watchkeeper merges verified work by itself, and the owner answers in the W panel, on the phone or in a terminal.");
      // P2-305: the week engine and the owner's board (ownerProgramRule). In one plain command that runs a granted program,
      // their names can only be words of a note or a title, as with "git ... push" above.
      if (!ownPlainCommand(cmd)) { const own = ownerProgramRule(cmd); if (own) return deny(own); }
      const rule = geminiCommandRule(cmd, g.cwd);
      if (rule) return deny(rule);
      const one = takeRule(cmd, convOf(ev));
      if (one) return deny(one);
    }
    return say(pass(passDecision(call.name), call));
  }
  const why = String(r.stderr || '').trim().split('\n').filter(Boolean).pop() || (r.error ? `the guard did not run (${r.error.message})` : 'the guard refused it');
  return deny(why);
}

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(HERE_FILE);
if (isMain) {
  try { main(fs.readFileSync(0, 'utf8')); } catch (e) { deny(`Watchkeeper's hook failed (${e.message}), so it refused the call.`); }
  process.exitCode = 0;
}
