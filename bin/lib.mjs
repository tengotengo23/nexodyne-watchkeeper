import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os'; import crypto from 'node:crypto';
// P2-306 (4.0.1): resolved, so a root given as <checkout>/mods/watchkeeper-hooks/../../ (the hooks-only add-on's hooks set it so,
// bin/wk-allon.mjs modHooksText) names the checkout itself: the policy checks match on the folder's own name (policyMentions)
export const root = () => process.env.CLAUDE_PLUGIN_ROOT ? path.resolve(process.env.CLAUDE_PLUGIN_ROOT) : path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
export const proj = () => process.env.CLAUDE_PROJECT_DIR || process.cwd();
export function readJSON(p, d = {}) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } }

// ---- policy (F20): config/gates.json is the one policy file every hook reads. It must parse and hold every key, or the hooks fail closed.
export const policyFile = () => path.join(root(), 'config/gates.json');
// keys a project override (.wk/gates.json) may never touch: loosening any of these waits for the owner
const LOCKED = ['standing_approvals', 'gated', 'kill_switch', 'quarantine', 'lane', 'evidence', '_comment'];
const strs = v => Array.isArray(v) && v.every(x => typeof x === 'string');
function validate(g) {
  const bad = [];
  for (const k of ['denyPathGlobs', 'denyBash', 'secretPatterns', 'claimWords', 'testCommands']) if (!strs(g[k])) bad.push(k);
  if (!strs(g.lane?.denyPathGlobs)) bad.push('lane.denyPathGlobs');
  if (!strs(g.lane?.bashAllow)) bad.push('lane.bashAllow');
  if (!Array.isArray(g.lane?.pii) || !g.lane.pii.length || !g.lane.pii.every(p => typeof p?.id === 'string' && typeof p?.re === 'string')) bad.push('lane.pii');
  if (typeof g.kill_switch?.file !== 'string' || !strs(g.kill_switch?.allowTools)) bad.push('kill_switch');
  if (!strs(g.quarantine?.agentTypes)) bad.push('quarantine.agentTypes');
  if (!Array.isArray(g.standing_approvals)) bad.push('standing_approvals');
  if (!Array.isArray(g.gated)) bad.push('gated');
  const e = g.evidence || {}; if (!(e.maxAgeMinutes > 0) || !(Number.isInteger(e.maxBlocks) && e.maxBlocks >= 1) || typeof e.honestGap !== 'string') bad.push('evidence');
  if (bad.length) throw new Error(`policy ${policyFile()} lacks or mistypes: ${bad.join(', ')}`);
}
let cached = null, cachedPin = null;
// gates() hashes the very bytes it parses and compares them with the pin (see "policy pin" below). On a mismatch, or in lane mode with
// no pin, it throws (every caller fails closed); only the guard passes allowMismatch, because it still lets read-only tools run.
export function gates(opts = {}) {
  if (!cached) {
    let buf; try { buf = fs.readFileSync(policyFile()); } catch (e) { throw new Error(`policy ${policyFile()} unreadable (${String(e.message).slice(0, 80)})`); }
    cachedPin = pinState(buf);
    let g; try { g = JSON.parse(buf.toString('utf8')); } catch (e) { throw new Error(`policy ${policyFile()} unreadable (${String(e.message).slice(0, 80)})`); }
    const of = path.join(proj(), '.wk/gates.json'); let o = {};
    if (fs.existsSync(of)) { try { o = JSON.parse(fs.readFileSync(of, 'utf8')); } catch { throw new Error(`project override ${of} does not parse; the owner fixes it by hand`); } }
    // project overrides may only ADD to deny lists (strings only); other keys need the same type. Loosening needs the owner.
    const DENY = ['denyPathGlobs', 'denyBash', 'secretPatterns'];
    for (const [k, v] of Object.entries(o && typeof o === 'object' ? o : {})) {
      if (LOCKED.includes(k)) continue;
      if (DENY.includes(k)) { if (Array.isArray(v)) g[k] = [...g[k], ...v.filter(x => typeof x === 'string')]; continue; }
      if (Array.isArray(v) && Array.isArray(g[k])) g[k] = [...g[k], ...v.filter(x => typeof x === 'string')];
      else if (typeof v === typeof g[k]) g[k] = v;
    }
    validate(g);
    cached = g;
  }
  if (!opts.allowMismatch) { if (cachedPin.state === 'mismatch') throw new Error(PIN_MSG); if (cachedPin.state === 'none' && laneOn()) throw new Error(LANE_PIN_MSG); }
  return cached;
}
export const policyPin = () => cachedPin;
export function stdin() { try { return JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { return {}; } }
// A glob as a regular-expression body, read one character at a time so that no rule rewrites another rule's output
// (chained replaces turned "**" into ".[^/]*", so "x/**" matched one folder level only and nested files slipped past
// the deny lists): "**/" = any folders or none, "**" = anything, "*" = anything inside one name, "?" = one character.
export function globBody(g) {
  let s = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') { if (g[i + 2] === '/') { s += '(?:.*/)?'; i += 2; } else { s += '.*'; i += 1; } }
    else if (c === '*') s += '[^/]*';
    else if (c === '?') s += '[^/]';
    else s += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return s;
}
export function glob2re(g) {
  return new RegExp('(^|/)' + globBody(g).replace(/^\(\?:\.\*\/\)\?/, '') + '$');
}
// <project>/.wk holds the hooks' logs; its own .gitignore ("*") keeps them out of git, written once when missing.
export const wkDir = () => {
  const d = path.join(proj(), '.wk'); fs.mkdirSync(d, { recursive: true });
  try { fs.writeFileSync(path.join(d, '.gitignore'), '*\n', { flag: 'wx' }); } catch { /* already there (kept as the user left it), or not writable */ }
  return d;
};
export const logBlock = (rule, what) => { try { fs.appendFileSync(path.join(wkDir(), 'blocked.log'), `${new Date().toISOString()} ${rule} ${what.slice(0, 200)}\n`); } catch {} };

// ---- kill switch: while the file exists only read-only tools run. A stat error other than "not there" counts as on (fail closed).
export const killFile = g => g.kill_switch.file.replace(/^~(?=\/|$)/, os.homedir());
export function killOn(g) { try { fs.statSync(killFile(g)); return true; } catch (e) { return !['ENOENT', 'ENOTDIR'].includes(e.code); } }

// ---- quarantine: WK_QUARANTINE set to anything but "" or "0", or a subagent whose type is on the quarantine list: no tools at all
export const quarantineEnv = () => { const q = process.env.WK_QUARANTINE; return q !== undefined && q !== '' && q !== '0'; };
export const quarantineAgent = (ev, g) => typeof ev.agent_type === 'string' && g.quarantine.agentTypes.some(t => ev.agent_type === t || ev.agent_type.endsWith(':' + t));

// ---- standing approvals: a gated action runs only when an approval names its gate, is unexpired, and its own (narrower) matchers all match
const reOk = s => { try { return new RegExp(s); } catch { return null; } };
export function activeApproval(a, now = Date.now()) {
  if (!a || typeof a.id !== 'string' || typeof a.description !== 'string' || typeof a.gate !== 'string') return false;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(a.expires || '')) return false;
  if (!(now <= Date.parse(a.expires + 'T23:59:59Z'))) return false;   // valid to the end of the expiry day (UTC)
  if (!a.tool && !a.bash) return false;                               // an approval must say what it covers
  return [a.tool, a.bash].filter(x => x !== undefined).every(s => typeof s === 'string' && s && reOk(s));
}
// A gate may carry `bash` (tested on every command position of the normalised command, see normaliseShell) and/or `text`
// (tested on the whole normalised command, for URLs and hosts). A broken regex matches everything (fail closed).
function gateHits(gt, ev) {
  const tool = gt.tool ? reOk(gt.tool) : null, bash = gt.bash ? reOk(gt.bash) : null, text = gt.text ? reOk(gt.text) : null;
  if ((gt.tool && !tool) || (gt.bash && !bash) || (gt.text && !text)) return true;
  if (!tool && !bash && !text) return false;
  if (tool && !tool.test(ev.tool_name || '')) return false;
  if (bash || text) {
    if (ev.tool_name !== 'Bash') return false;
    const n = normaliseShell(ev.tool_input?.command || '');
    return Boolean((bash && n.positions.some(p => bash.test(p))) || (text && text.test(n.text)));
  }
  return true;
}
export function gatedCheck(ev, g) {
  for (const gt of g.gated) {
    if (!gt || typeof gt.id !== 'string' || !gateHits(gt, ev)) continue;
    const ok = g.standing_approvals.find(a => activeApproval(a) && a.gate === gt.id
      && (!a.tool || new RegExp(a.tool).test(ev.tool_name || ''))
      && (!a.bash || (ev.tool_name === 'Bash' && new RegExp(a.bash).test(ev.tool_input?.command || ''))));
    if (!ok) return { gate: gt.id, why: gt.why || 'waits for the owner' };
    try { fs.appendFileSync(path.join(wkDir(), 'approved.log'), `${new Date().toISOString()} ${ok.id} ${gt.id} ${ev.tool_name}\n`); } catch {}
  }
  return null;
}

// ---- lane privacy (F27): the unattended lane reads aggregated snapshots only; its lists and patterns live in gates.json "lane"
export const laneOn = () => process.env.WK_LANE === '1';
export const laneRoots = () => (process.env.WK_LANE_ROOTS || '').split(':').filter(Boolean).map(r => path.resolve(r));
export function scanPII(text) { const hits = []; for (const p of gates().lane.pii) if (new RegExp(p.re, p.flags || '').test(text || '')) hits.push(p.id); return hits; }
const real = p => { let a = path.resolve(p); try { return fs.realpathSync(a); } catch { try { return path.join(fs.realpathSync(path.dirname(a)), path.basename(a)); } catch { return a; } } };
export const realPath = real;
export function inLaneRoots(p) { const a = real(p); return laneRoots().some(r => { const rr = real(r); return a === rr || a.startsWith(rr + path.sep); }); }

// ---- test-only settings (P2-305): a Watchkeeper home counts as a test's own only while it is a temporary folder (inside
// os.tmpdir(), as every test makes it) and not inside the account's own home (read from the account, not from HOME, which
// a test replaces). The week engine and wk-claude read their faster clocks only then, so no setting can shorten a brake
// on the owner's real ~/.wk. tmp and own are for tests.
export function tempHome(dir, { tmp = os.tmpdir(), own = (() => { try { return os.userInfo().homedir; } catch { return null; } })() } = {}) {
  const realOf = p => { try { return fs.realpathSync(p); } catch { return null; } };
  const within = (p, d) => p.startsWith(d.endsWith(path.sep) ? d : d + path.sep);
  const wk = typeof dir === 'string' && dir ? realOf(dir) : null, t = typeof tmp === 'string' && tmp ? realOf(tmp) : null;
  if (!wk || !t || !within(wk, t)) return false;
  const o = typeof own === 'string' && own ? realOf(own) : null;
  return !(o && (wk === o || within(wk, o)));
}

// ---- helper processes (P2-305, the merge's security pass): a child gets only the environment it needs. Only a `claude -p`
// run through bin/claude-run.mjs needs the plan's login (CLAUDE_CODE_OAUTH_TOKEN); every other child goes without it.
//  - System tools (ps, du) start by their absolute path, with SYSTEM_ENV alone: a system PATH and the C locale (their
//    output is parsed, so no locale's date or decimal comma may reach it).
//  - Watchkeeper's own helpers that call no model (wk-claude stop, claude --version, git in wk-clean) get helperEnv: this
//    process's environment without any name that reads as a login, key, token, password, cookie or agent socket. It drops
//    by name and errs on the side of dropping. What stays on purpose: Watchkeeper's own settings that name a folder, a file
//    or a program (PATH_SETTING: WK_KEYS_DIR and its kin hold a path, never a key, and a test's override of one must reach
//    the child, or the child would fall back to the real folder), CLAUDE_PLUGIN_ROOT and CLAUDE_PROJECT_DIR (its folders),
//    DISPLAY and XAUTHORITY (the clipboard copy on Linux). bin/wk-hook.mjs gives the Stop extras the same environment from
//    its own copy of the two patterns (it may load only node's own modules); test/int-helper-env.test.mjs keeps them equal.
export const SYSTEM_ENV = Object.freeze({ PATH: '/usr/bin:/bin', LC_ALL: 'C' });
export const PS_BIN = '/bin/ps', DU_BIN = '/usr/bin/du';
export const SECRET_NAME = /TOKEN|SECRET|PASSW|PASSPHRASE|CREDENTIAL|KEY|COOKIE|AUTH_SOCK|_AUTH$|^(?:ANTHROPIC|OPENAI|GEMINI|GOOGLE|AWS|AZURE|STRIPE|GH|GITHUB|CLOUDFLARE|CF|NPM_CONFIG|SSH|GPG)_/i;
export const PATH_SETTING = /^WK_(?:[A-Z0-9_]+_(?:DIR|FILE)|SECRET_SCAN|SSH_KEYGEN)$/;
export function helperEnv(base = process.env, extra = {}) {
  const e = {};
  for (const [k, v] of Object.entries(base || {})) if (typeof v === 'string' && (PATH_SETTING.test(k) || !SECRET_NAME.test(k))) e[k] = v;
  return Object.assign(e, extra);
}

// ---- policy pin (finding 1): the owner pins sha256(config/gates.json) with `node bin/wk-pin.mjs`. The pin comes from env
// WK_POLICY_SHA256 (wk-lane sets it at launch; a child process cannot change its parent's environment), else ~/.wk/policy.sha256.
// A pin file that exists but cannot be read counts as a mismatch (fail closed).
export const homeWk = () => path.join(os.homedir(), '.wk');
export const pinFile = () => path.join(homeWk(), 'policy.sha256');
export const READ_ONLY = ['Read', 'Grep', 'Glob', 'LS', 'NotebookRead'];   // the kill switch's set, fixed in code: a changed policy cannot widen it
export const PIN_MSG = `policy changed since it was pinned; the user reads it and pins again (node ${path.join(root(), 'bin/wk-pin.mjs')})`;
export const LANE_PIN_MSG = `lane mode needs a pinned policy (env WK_POLICY_SHA256 or ~/.wk/policy.sha256); the user runs node ${path.join(root(), 'bin/wk-pin.mjs')} or starts the lane with bin/wk-lane`;
export const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
export function pinned() {
  const e = process.env.WK_POLICY_SHA256;
  if (e !== undefined && e.trim() !== '') return { pin: e.trim().toLowerCase(), source: 'env WK_POLICY_SHA256' };
  try { return { pin: fs.readFileSync(pinFile(), 'utf8').trim().split(/\s+/)[0].toLowerCase() || '(empty)', source: pinFile() }; }
  catch (err) { return ['ENOENT', 'ENOTDIR'].includes(err.code) ? { pin: null, source: null } : { pin: '(unreadable)', source: pinFile() }; }
}
// state: 'none' (no pin), 'ok', or 'mismatch'. buf: the policy bytes already read (else the file is read here).
export function pinState(buf) {
  const { pin, source } = pinned(); let current = null;
  try { current = sha256(buf ?? fs.readFileSync(policyFile())); } catch {}
  return { pin, source, current, state: !pin ? 'none' : current && pin === current ? 'ok' : 'mismatch' };
}

// ---- shell normaliser (finding 2): gated bash classes are matched on this, never on the raw command.
// Lower-case; heredoc bodies dropped unless a shell or interpreter reads them; quotes and backslashes removed; repeated slashes and
// whitespace collapsed; split into simple commands on ; & | newline ( ) ` { }; every path-like word replaced by its basename (URLs kept).
// A command position is the first word of a simple command, the word after a wrapper (env, command, exec, sudo, doas, nohup, time, nice,
// xargs, builtin, timeout N, stdbuf, which, and the shell keywords if/then/do/else/elif/while/until/!) once the wrapper's options are
// skipped, the word after -c of a shell (sh, bash, zsh, dash, ksh, fish, su), and the word after find's -exec/-execdir/-ok.
// Leading VAR=value words and redirections are skipped; the value, and every option argument skipped after a wrapper, is checked too.
// positions: for each command position, the text from that word to the end of its simple command.
const WRAP = new Set(['env', 'command', 'exec', 'sudo', 'doas', 'nohup', 'time', 'nice', 'xargs', 'builtin', 'timeout', 'stdbuf', 'which', 'if', 'then', 'do', 'else', 'elif', 'while', 'until', '!']);
const ARGOPT = { sudo: ['-u', '-g', '-h', '-p', '-c', '-r', '-t', '-d', '-c'], doas: ['-u', '-c'], nice: ['-n'], env: ['-u', '-s', '-c'], xargs: ['-n', '-i', '-l', '-p', '-s', '-e', '-d', '-a'], timeout: ['-s', '-k'], stdbuf: ['-i', '-o', '-e'] };
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'su']);
const SHELLISH = /\b(sh|bash|zsh|dash|ksh|fish|eval|source|xargs|node|deno|bun|python[\d.]*|ruby|perl|php|lua|osascript|awk|gawk)\b/i;
function dropInertHeredocs(c) {
  const lines = String(c).split('\n'), out = [];
  for (let i = 0; i < lines.length; i++) {
    out.push(lines[i]); const m = lines[i].match(/<<-?\s*['"]?([A-Za-z_][\w-]*)['"]?/); if (!m) continue;
    const keep = SHELLISH.test(lines[i]); let j = i + 1;
    for (; j < lines.length && lines[j].trim() !== m[1]; j++) if (keep) out.push(lines[j]);
    if (j < lines.length) out.push(lines[j]); i = j;
  }
  return out.join('\n');
}
const base = t => (t.includes('/') && !/^[a-z][a-z0-9+.-]*:\//.test(t)) ? (t.replace(/\/+$/, '').split('/').pop() || t) : t;
export function normaliseShell(cmd) {
  const s = dropInertHeredocs(cmd).toLowerCase().replace(/['"\\]/g, '').replace(/\/{2,}/g, '/');
  const text = s.replace(/\s+/g, ' ').trim(), positions = [];
  for (const seg of s.split(/[;&|\n()`{}]/)) {
    const w = seg.trim().split(/\s+/).filter(Boolean).map(t => { const m = t.match(/^([a-z_][a-z0-9_]*=)(.*)$/); return m ? m[1] + base(m[2]) : base(t); }); if (!w.length) continue;
    const walk = start => {      // from a command position: skip assignments, redirections and wrappers; returns the command's index
      let j = start, wrapper = null;
      while (j < w.length) {
        const t = w[j];
        if (/^\d*[<>]/.test(t)) { j += /^\d*[<>]+&?$/.test(t) ? 2 : 1; continue; }
        if (/^[a-z_][a-z0-9_]*=/.test(t)) { positions.push(t.slice(t.indexOf('=') + 1)); j++; continue; }
        if (wrapper && t.startsWith('-')) { if ((ARGOPT[wrapper] || []).includes(t) && j + 1 < w.length) { positions.push(w[j + 1]); j += 2; } else j++; continue; }
        if (wrapper === 'timeout' && /^\d+(\.\d+)?[smhd]?$/.test(t)) { j++; continue; }
        positions.push(w.slice(j).join(' '));
        if (WRAP.has(t)) { wrapper = t; j++; continue; }
        return j;
      }
      return -1;
    };
    const k = walk(0);
    for (let j = Math.max(k, 0) + 1; j < w.length; j++) {
      if ((k >= 0 && SHELLS.has(w[k]) && /^-[a-z]*c[a-z]*$/.test(w[j])) || /^-(exec|execdir|ok|okdir)$/.test(w[j])) walk(j + 1);
    }
  }
  return { text, positions };
}

// ---- policy files in the shell (finding 1): fail closed on ambiguity. Not a boundary: the pin and the OS lock are (see README).
// strong: names gates.json, the plugin's config folder, the pin, the kill file, .wk or wk-pin, or a glob that could match one of them
//   -> only a plain read runs. weak: the word gate/gates/gated, or KILL -> refused when the command also holds a glob, quote,
//   backslash, expansion, redirect, chaining, interpreter or a writing verb, unless it is a plain read.
const READ_VERBS = new Set(['cat', 'head', 'tail', 'grep', 'wc', 'diff', 'ls', 'stat', 'shasum', 'sha256sum']);
const WRITE_VERBS = /(>|\b(tee|sed|perl|cp|mv|rm|ln|truncate|chmod|chown|chflags|xattr|touch|unlink|install|rsync|scp|ditto|dd|jq|awk|gawk|ed|ex|vim?|nvim|nano|emacs|patch|tar|unzip|cpio|sponge|shred|curl|wget|node|deno|bun|python[\d.]*|ruby|php|lua|osascript|swift|eval|source|xargs|find)\b|\bgit\s+(checkout|restore|apply|am|mv|rm|stash|reset|cherry-pick|revert|merge|pull|rebase|switch|clean|update-index|filter-branch|worktree)\b)/i;
const INTERP = /\b(node|deno|bun|python[\d.]*|ruby|perl|php|lua|osascript|awk|gawk|eval|source)\b|\b(ba|z|k|da)?sh\s+(-\w+\s+)*-\w*c\b|<<|(^|[;&|]\s*)\.\s/;
const CONSTRUCT = /[*?[\]'"\\$`<>{}~()\n;&|]/;
export function plainRead(c) {
  c = String(c).trim();
  if (/^node\s+\S*wk-pin\.mjs\s+--check$/.test(c)) return true;
  if (/[\n\r;&|<>$`()]/.test(c)) return false;
  const w = c.split(/\s+/);
  if (READ_VERBS.has(w[0])) return true;
  return w[0] === 'git' && /^(add|log|diff|show|status|blame)$/.test(w[1] || '') && !w.some(t => /^(-c$|--output|--ext-diff|--textconv|-o)/.test(t));
}
const globRe = t => {
  let r = '';
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (ch === '*') r += '[^/]*'; else if (ch === '?') r += '[^/]';
    else if (ch === '[' && t.indexOf(']', i + 2) > 0) { const j = t.indexOf(']', i + 2); r += '[' + t.slice(i + 1, j).replace(/^!/, '^').replace(/\\/g, '\\\\') + ']'; i = j; }
    else r += ch.replace(/[.+^${}()|\\\]\[]/g, '\\$&');
  }
  try { return new RegExp('^' + r + '$', 'i'); } catch { return /^$/; }
};
// a .wk folder (project or home) as a whole, or its gates, evidence, KILL or policy entries; .wk/blocked.log and the like stay free
const WK_DIR = /(^|[^\w.])\.wk(?!\/(?!gates|evidence|kill|policy)[a-z0-9_-])/i;
export function policyMentions(cmd, g, cwd = proj()) {
  const raw = String(cmd || ''), deq = raw.replace(/['"\\]/g, ''), squash = deq.replace(/[\s+]/g, '');
  const home = os.homedir(), cfg = path.join(root(), 'config');
  const prot = [policyFile(), pinFile(), killFile(g), path.join(proj(), '.wk/gates.json'), path.join(proj(), '.wk/evidence')];
  const absNames = [...new Set([...prot, cfg].flatMap(p => [p, real(p)]))];
  const lc = [raw, deq].map(x => x.toLowerCase());
  let strong = lc.some(x => (/gates\.json|policy\.sha256|wk-pin/.test(x) || WK_DIR.test(x)) || absNames.some(p => x.includes(p.toLowerCase())) || x.includes(path.basename(root()).toLowerCase() + '/config'))
    || /gates\.json/i.test(squash) || WK_DIR.test(squash);
  // the working folder, and every folder the command cd's or pushd's into: inside the plugin, a bare "config" names the policy folder;
  // a cd target that cannot be resolved here ($, backtick, glob) counts as inside
  const rr = real(root()), inside = d => d === rr || d.startsWith(rr + path.sep), base0 = cwd || proj(), dirs = [real(base0)];
  let unknownCd = false;
  for (const m of deq.matchAll(/(?:^|[\s;&|(])(?:cd|pushd)\s+(\S+)/g)) {
    const t = m[1].replace(/^~(?=\/|$)/, home);
    if (/[$`*?[{]/.test(t)) unknownCd = true; else dirs.push(real(path.resolve(base0, t)));
  }
  if (!strong && (unknownCd || dirs.some(inside))) strong = dirs.some(d => d.startsWith(real(cfg))) || /(^|[^\w.-])config(?![\w.-])/i.test(deq);
  if (!strong) {
    const names = ['gates.json', 'config/gates.json', '.wk/gates.json', '.wk/evidence', '.wk/KILL', '.wk/policy.sha256', ...prot.flatMap(p => { const s = p.split('/'); return s.map((_, k) => s.slice(k).join('/')); })];
    for (let t of deq.split(/[\s;&|()<>=`]+/)) {
      t = t.replace(/^~(?=\/|$)/, home).replace(/^\$\{?HOME\}?(?=\/|$)/, home).replace(/^(\.\/)+/, '');
      if (!/[*?[]/.test(t) || !/[a-z0-9]/i.test(t.replace(/\.[a-z0-9]+$/i, '').replace(/[*?]|\[[^\]]*\]/g, ''))) continue;
      const re = globRe(t); if (names.some(n => re.test(n))) { strong = true; break; }
    }
  }
  // P2-295 (F4, D3): a token that is the path of an existing project file (node shop-poster/tools/gate.mjs) is not a mention of
  // the policy; it leaves the text the weak test reads. The strong checks above saw the whole command and stay as they were.
  const exam = projectFileTokensOut(raw, g, base0, home);
  const edeq = exam.replace(/['"\\]/g, ''), esq = edeq.replace(/[\s+]/g, '');
  // gateway and gatekeeper words cannot name the policy file (the pin stays the main defence)
  const weak = [exam, edeq, esq].some(x => /\bgate[sd]?\b|\bgate(?!way|keeper)/i.test(x)) || /\bKILL\b/.test(edeq);
  return { strong, weak };
}
// P2-295: no exemption at all when the command holds a redirect, heredoc, backtick, $( ), a dot-source, or a verb that writes,
// links, copies, evaluates or runs other words (a link swapped in before the script runs would make the check stale)
const NO_EXEMPT = /[>`]|<<|\$\(|(^|[;&|(]\s*)\.\s|\b(eval|source|exec|xargs|find|sh|bash|zsh|dash|ksh|fish|su|sudo|doas|perl|awk|gawk|sed|tee|cp|mv|rm|ln|truncate|chmod|chown|chflags|xattr|touch|unlink|install|rsync|scp|ditto|dd|jq|ed|ex|vim?|nvim|nano|emacs|patch|tar|unzip|cpio|sponge|shred|curl|wget|osascript|swift)\b|\bgit\s+(checkout|restore|apply|am|mv|rm|stash|reset|cherry-pick|revert|merge|pull|rebase|switch|clean|update-index|filter-branch|worktree)\b/i;
const SAFE_TOKEN = /^[\w.\/@%+,-]+$/;      // no glob, quote, backslash, $, ~, =, : or brace
const PROT_BASE = /^(gates\.json|policy\.sha256|kill|wk-pin(\.\w+)?|evidence|\.wk|config)$/i;
const lcReal = p => { try { return fs.realpathSync.native(p).toLowerCase(); } catch { return real(p).toLowerCase(); } };
const under = (p, d) => p === d || p.startsWith(d.endsWith(path.sep) ? d : d + path.sep);
function projectFileTokensOut(raw, g, base0, home) {
  if (NO_EXEMPT.test(raw)) return raw;
  // the folders a relative token may resolve against: the working folder and every cd/pushd target; any target that
  // cannot be resolved here (popd, cd alone, cd -, $, glob, brace, CDPATH lookup) ends the exemption
  let work; try { work = fs.realpathSync.native(base0); } catch { return raw; }
  const dirs = [work];
  for (const m of raw.matchAll(/(?:^|[\s;&|(])(cd|pushd|popd)(?=$|[\s;&|)])(?:[ \t]+([^\s;&|)]+))?/g)) {
    const t = m[2];
    if (m[1] === 'popd' || !t || t.startsWith('-') || /[$`*?[{'"\\]/.test(t)) return raw;
    if (process.env.CDPATH && !/^(\/|~|\.\.?(\/|$))/.test(t)) return raw;
    const tt = t.replace(/^~(?=\/|$)/, home);
    if (tt.startsWith('~')) return raw;
    const next = path.isAbsolute(tt) ? [tt] : dirs.map(d => path.resolve(d, tt));
    for (const n of next) if (!dirs.includes(n)) dirs.push(n);
    if (dirs.length > 16) return raw;
  }
  const workLc = work.toLowerCase(), envHome = process.env.WK_HOME;
  const protPaths = [policyFile(), pinFile(), killFile(g), path.join(proj(), '.wk/gates.json'), path.join(proj(), '.wk/evidence'),
    root(), path.join(root(), 'config'), homeWk(), ...(envHome ? [envHome] : [])];
  const protAbs = protPaths.flatMap(p => [path.resolve(p).toLowerCase(), lcReal(p)]);
  const protIno = new Set(protPaths.flatMap(p => { try { const s = fs.statSync(p); return s.isFile() ? [`${s.dev}:${s.ino}`] : []; } catch { return []; } }));
  const protBase = new Set(protPaths.map(p => path.basename(p).toLowerCase()));
  const badBase = b => PROT_BASE.test(b) || protBase.has(b.toLowerCase());
  const hasWk = p => p.split(path.sep).some(s => s.toLowerCase() === '.wk');
  const ok = tok => {
    if (tok.startsWith('-') || tok.endsWith('/') || !SAFE_TOKEN.test(tok) || badBase(path.basename(tok))) return false;
    let found = 0;
    for (const d of path.isAbsolute(tok) ? [work] : dirs) {
      const p = path.resolve(d, tok);
      try { fs.lstatSync(p); } catch (e) { if (['ENOENT', 'ENOTDIR'].includes(e.code)) continue; return false; }
      let rp, st;
      try { rp = fs.realpathSync.native(p); st = fs.statSync(rp); } catch { return false; }
      const rl = rp.toLowerCase();
      if (!st.isFile() || st.nlink !== 1 || protIno.has(`${st.dev}:${st.ino}`)) return false;
      if (!under(rl, workLc) || hasWk(p) || hasWk(rp) || badBase(path.basename(rp))) return false;
      if (protAbs.some(a => under(rl, a))) return false;
      found++;
    }
    return found > 0;
  };
  return raw.replace(/[^\s;&|()<>]+/g, t => /gate|kill/i.test(t) && ok(t) ? ' ' : t);
}
// returns a reason to refuse, or null
export function policyShellCheck(cmd, g, cwd) {
  const c = String(cmd || ''), m = policyMentions(c, g, cwd);
  const interp = INTERP.test(c), cfgWord = interp && /\bconfig\b/i.test(c.replace(/['"\\]/g, '').replace(/[\s+]/g, ' '));
  if (!m.strong && !m.weak && !cfgWord) return null;
  if (plainRead(c)) return null;
  if (m.strong) return 'commands that name the policy (gates.json, its config folder, the pin, the kill file, .wk or wk-pin) may only be plain reads: one cat, head, tail, grep, wc, diff, ls, stat, shasum or sha256sum (or git add/log/diff/show/status/blame) with no redirect, $, backtick or chaining. Change these by hand yourself.';
  if (interp) return 'interpreters, sh -c and heredocs are refused when the command mentions gate or the config folder; change the policy by hand yourself.';
  if (CONSTRUCT.test(c) || WRITE_VERBS.test(c)) return 'a command that mentions gate (or KILL) with a glob, quote, backslash, expansion, redirect, chaining or writing verb is refused unless it is a plain read; change the policy by hand yourself.';
  return null;
}

// P2-272 canon: agy (Gemini on the owner's Google login) never runs from Claude: not from the Claude Code hook
// (WK_CALLER=claude_code), not from any process Claude started (CLAUDECODE=1: its shells, tests, scripts).
// Under Claude only a test stub inside a temporary HOME may stand in for agy. The same rule lives in
// reprompt_engine.called_from_claude_code (Python) and panel/src/reprompt-engine.js agyBlockedForClaude.
export const AGY_CANON_MESSAGE = 'Watchkeeper canon: agy is never run from Claude (tests: a stub inside a temporary HOME)';
export function agyBlockedForClaude(agyPath, env = process.env) {
  if (String(env.WK_CALLER || '').trim().toLowerCase() === 'claude_code') return true;
  if (env.CLAUDECODE !== '1') return false;
  try {
    if (!agyPath || !env.HOME) return true;
    const home = fs.realpathSync(env.HOME);
    let account;
    try { account = fs.realpathSync(os.userInfo().homedir); } catch { return true; }
    if (home === account) return true;
    return !fs.realpathSync(agyPath).startsWith(home + path.sep);
  } catch { return true; }
}

// ---- P2-276: task heartbeat. A tool call whose cwd, or a path in its input, lies inside WK_HOME/worktrees/<id>/ touches
// WK_HOME/tasks/<id>/heartbeat, so the watchdog sees a working agent even when no file changes. Real paths only, the id must
// match the task id rule, no symlink is followed out, and every error is ignored: a hook must never fail or slow down for this.
// P2-276 review: the folder is <id> (attempt 1) or <id>.a<n> (attempt n); only the current attempt's folder of a taken task
// counts, so an agent left over from an earlier, requeued attempt cannot keep the new attempt looking alive.
const HB_TASK_ID = /^\d{8}-\d{6}-[a-z0-9-]{1,40}$/;
const HB_FOLDER = /^(\d{8}-\d{6}-[a-z0-9-]{1,40})(?:\.a([2-9]|[1-9]\d{1,3}))?$/;
function hbCurrentAttempt(home, id, folder) {
  try {
    const mp = path.join(home, 'tasks', id, 'meta.json');
    const st = fs.lstatSync(mp); if (!st.isFile() || st.size > 1 << 20) return false;
    const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
    if (!m || m.status !== 'taken') return false;
    const n = Number(m.attempt);
    const cur = Number.isInteger(n) && n >= 2 && n <= 9999 ? `${id}.a${n}` : id;
    return folder === cur;
  } catch { return false; }
}
export function touchTaskHeartbeat(cwd, paths = [], now = new Date()) {
  const done = new Set();
  try {
    const home = path.resolve(process.env.WK_HOME || path.join(os.homedir(), '.wk'));
    let wt; try { wt = fs.realpathSync(path.join(home, 'worktrees')); } catch { return []; }
    const cands = [cwd, ...(Array.isArray(paths) ? paths : [])].filter(p => typeof p === 'string' && p && p.length < 4096).slice(0, 12);
    for (const c of cands) {
      try {
        const abs = path.isAbsolute(c) ? c : (typeof cwd === 'string' && path.isAbsolute(cwd) ? path.resolve(cwd, c) : null);
        if (!abs) continue;
        const r = real(abs);
        if (!r.startsWith(wt + path.sep)) continue;
        const folder = r.slice(wt.length + 1).split(path.sep)[0];
        const fm = HB_FOLDER.exec(folder); if (!fm) continue;
        const id = fm[1];
        if (!HB_TASK_ID.test(id) || done.has(id) || !hbCurrentAttempt(home, id, folder)) continue;
        const tdir = path.join(home, 'tasks', id);
        const st = fs.lstatSync(tdir); if (!st.isDirectory() || st.isSymbolicLink()) continue;
        const hb = path.join(tdir, 'heartbeat');
        let h = null; try { h = fs.lstatSync(hb); } catch {}
        if (h && (h.isSymbolicLink() || !h.isFile())) continue;
        if (h) fs.utimesSync(hb, now, now);
        else { const fd = fs.openSync(hb, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600); fs.closeSync(fd); fs.utimesSync(hb, now, now); }
        done.add(id);
      } catch { /* ignored on purpose */ }
    }
  } catch { /* ignored on purpose */ }
  return [...done];
}

// P2-276: a task that came back to the queue after a dead attempt names that attempt's work in the next brief.
export function earlierWorkLines(meta, dataDir) {
  try {
    if (!meta || typeof meta !== 'object' || typeof meta.id !== 'string') return [];
    const out = [];
    // P2-276 review: every earlier attempt's backup (removal_backups, non-empty entries); removal_backup only for older metas.
    let bks = (Array.isArray(meta.removal_backups) ? meta.removal_backups : []).filter(b => typeof b === 'string' && b);
    if (!bks.length && typeof meta.removal_backup === 'string' && meta.removal_backup) bks = [meta.removal_backup];
    bks = [...new Set(bks)].slice(-10);
    const diff = path.join(dataDir, 'tasks', meta.id, 'change.diff');
    const hasDiff = (() => { try { return fs.lstatSync(diff).isFile(); } catch { return false; } })();
    if (!bks.length && !hasDiff) return [];
    out.push(`Earlier attempt${meta.requeue_count ? ` (requeued ${meta.requeue_count} time${meta.requeue_count === 1 ? '' : 's'})` : ''}: read its work before you start, and reuse what is good.`);
    if (bks.length === 1) out.push(`- Backup of the earlier worktree: ${bks[0]} (changes.patch, untracked.tar, commits.patch if any)`);
    else bks.forEach((b, i) => out.push(`- Backup of earlier worktree ${i + 1} of ${bks.length}${i === bks.length - 1 ? ' (newest)' : ''}: ${b} (changes.patch, untracked.tar, commits.patch if any)`));
    if (hasDiff) out.push(`- Earlier change: ${diff}`);
    return out;
  } catch { return []; }
}

// P2-356: the edit rules of the protocol rule as fixed checks. Code defaults: gates.json does not hold them, so they
// also run where no policy is read (your own chats in Antigravity, bin/wk-edit-gate.mjs in your own Claude Code tabs).
// editGate(tool, input, cwd) returns the refusal text, or null. It never throws: a file it cannot read is let through.
// Both rules check code and data files; documents (.md, .txt, ...) are left to the written rule.
//  1. A Write over a file of 200 lines or more that leaves 80% or more of its lines in place is a whole-file rewrite
//     for a local change: the model is told to send only the changed part. "In place" is the longest run of lines the
//     two texts share in order (blank lines aside), over the longer text: an append, a reorder and a restructure pass,
//     and so does the same text again. A change of more than maxChanges lines is not measured and passes.
//  2. A whole comment line that stands in for code ("// ... existing code ...") is refused when the change adds one:
//     more such lines in the new text than in the text it replaces. A test that needs such a line as data writes it
//     inside a one-line string.
export const EDIT_GATE = Object.freeze({ minLines: 200, keptShare: 0.8, maxBytes: 2 * 1024 * 1024, maxChanges: 4000 });
const DOC_FILE = /\.(?:md|mdx|markdown|txt|rst|adoc|org|tex)$/i;
const ELLIPSIS = String.raw`(?:\.{3,}|…)`;
const COMMENT_LINE = new RegExp(String.raw`^[ \t]*(?:\{[ \t]*)?(?:\/\/+|#+|\/\*+|<!--|--|;+|%+)(?:[ \t]+|(?=${ELLIPSIS}|[(\[])|$)(.*?)[ \t]*(?:\*+\/[ \t]*\}?|-->)?[ \t]*$`);
const LEAD = new RegExp(`^${ELLIPSIS}\\s*`), TRAIL = new RegExp(`\\s*${ELLIPSIS}$`);
// the words a comment that stands in for code is made of; a comment with any other word is a real comment
const ELIDE_WORDS = new Set(('the this that all of in for as is are and or to etc with from it its ' +
  'existing rest remaining remainder other others more previous prior same similar unchanged unmodified omitted elided skipped truncated original old current additional ' +
  'code file files function functions method methods import imports implementation logic content contents component components class classes test tests case cases field fields line lines body block blocks part parts section sections ' +
  'here above below remains remain stays stay continues goes keep kept before after earlier intact untouched brevity not shown').split(' '));
const ELIDE_SURE = /\b(?:existing|unchanged|unmodified|omitted|elided|truncated|rest of|same as|as before|as is|for brevity|remains?|stays? the same)\b/;
const unwrap = s => s.replace(/^[(\[]\s*/, '').replace(/\s*[)\]]$/, '');
// true for a whole comment line that only says "code goes here": a bare ellipsis, an ellipsis on both sides of a few
// words, or only words of the list above with an ellipsis or a sure word ("existing", "unchanged", "rest of")
function isElision(line) {
  if (line.length > 200) return false;
  const m = COMMENT_LINE.exec(line); if (!m) return false;
  let b = unwrap(m[1].trim().toLowerCase());
  const lead = LEAD.test(b); if (lead) b = b.replace(LEAD, '');
  const trail = TRAIL.test(b); if (trail) b = b.replace(TRAIL, '');
  b = unwrap(b).replace(/[.:]$/, '').trim();
  const words = b ? b.split(/[\s,]+/) : [];
  if (!words.length) return lead || trail;
  if (words.length > 12 || words.some(w => !/^[a-z][a-z'-]*$/.test(w))) return false;
  if (lead && trail && words.length <= 8) return true;
  return words.every(w => ELIDE_WORDS.has(w)) && (lead || trail || ELIDE_SURE.test(words.join(' ')));
}
export const elisionLines = s => typeof s === 'string' ? s.split('\n').filter(isElision).length : 0;
const textLines = s => s.split('\n').map(l => l.trimEnd()).filter(l => l.trim());
const lineCount = s => { const p = s.split('\n'); return p.length - (p[p.length - 1] === '' ? 1 : 0); };
// Myers' greedy line difference (1986): how many lines to delete and insert to turn a into b, or null above max
export function lineChanges(a, b, max) {
  let lo = 0, ea = a.length, eb = b.length;
  while (lo < ea && lo < eb && a[lo] === b[lo]) lo++;
  while (ea > lo && eb > lo && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  const n = ea - lo, m = eb - lo;
  if (!n || !m) return n + m <= max ? n + m : null;
  if (Math.abs(n - m) > max) return null;
  const off = max + 1, v = new Int32Array(2 * max + 3).fill(-1);
  v[off + 1] = 0;
  for (let d = 0; d <= max; d++) {
    for (let k = -d; k <= d; k += 2) {
      const down = v[off + k + 1], right = v[off + k - 1];
      let x = -1;
      if (down >= 0 && down - k >= 0 && down - k <= m) x = down;
      if (right >= 0 && right + 1 <= n && right + 1 > x) x = right + 1;
      if (x < 0) { v[off + k] = -1; continue; }
      let y = x - k;
      while (x < n && y < m && a[lo + x] === b[lo + y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) return d;
    }
  }
  return null;
}
// the share of lines that stay in place: the longest run of lines both texts hold in order, over the longer text.
// 0 when the share is under EDIT_GATE.keptShare or the change passes EDIT_GATE.maxChanges lines (not measured).
export function keptShare(old, next) {
  const a = textLines(old), b = textLines(next), longer = Math.max(a.length, b.length);
  if (!a.length || !b.length) return 0;
  const need = Math.ceil(longer * EDIT_GATE.keptShare - 1e-9);   // the lines that must stay in place for a refusal
  const d = lineChanges(a, b, Math.min(EDIT_GATE.maxChanges, a.length + b.length - 2 * need));
  return d === null ? 0 : (a.length + b.length - d) / 2 / longer;
}
export function editGate(tool, input, cwd) {
  try {
    const ti = input && typeof input === 'object' ? input : {};
    if (!['Write', 'Edit', 'MultiEdit'].includes(tool)) return null;
    const file = [ti.file_path, ti.path].find(v => typeof v === 'string' && v);
    if (!file || DOC_FILE.test(file)) return null;
    const abs = path.isAbsolute(file) ? file : path.resolve(typeof cwd === 'string' && cwd ? cwd : proj(), file);
    const current = () => { try { const st = fs.statSync(abs); return st.isFile() && st.size <= EDIT_GATE.maxBytes ? fs.readFileSync(abs, 'utf8') : null; } catch { return null; } };
    let before, after;
    if (tool === 'Write') {
      if (typeof ti.content !== 'string') return null;
      const old = current();
      if (old !== null && old !== ti.content && lineCount(old) >= EDIT_GATE.minLines) {
        const share = keptShare(old, ti.content);
        if (share > 0) return `this would rewrite ${path.basename(abs)} whole (${lineCount(old)} lines) with ${Math.floor(share * 100 + 1e-9)}% of its lines unchanged. Send only the part that changes, with a targeted edit (Edit or MultiEdit; in Antigravity replace_file_content or multi_replace_file_content).`;
      }
      before = old ?? ''; after = ti.content;
    } else {
      const edits = tool === 'MultiEdit' ? (Array.isArray(ti.edits) ? ti.edits : []) : [ti];
      after = edits.map(e => typeof e?.new_string === 'string' ? e.new_string : '').join('\n');
      // without the replaced text (an unknown tool shape), the file as it stands is the measure
      before = edits.length && edits.every(e => typeof e?.old_string === 'string') ? edits.map(e => e.old_string).join('\n') : (current() ?? '');
    }
    if (elisionLines(after) > elisionLines(before)) return `the new text of ${path.basename(abs)} has a comment line in place of code (such as "// ... existing code ..."). Write the complete code; to keep code as it is, leave it out of the edit.`;
    return null;
  } catch { return null; }
}
// Commands that destroy work: a hard reset, git clean with force, a forced push or a delete on the remote, branch -D,
// and a recursive delete of the root or the home folder. The line is read as a shell reads it, with its quotes kept:
// only a command counts (at the start, after ; & | ( ) { } or a line break, after sudo and the like, inside
// sh -c "...", ssh, eval and $( )), so the same words in an echo or a commit message do not. Watchkeeper's
// conversations refuse these (gates.json denyBash names the usual spellings, this check the others); in your own
// Antigravity chats the hook asks you first. Not a boundary: a script file or an interpreter can still hide one.
function simpleCommands(cmd) {
  const out = []; let cur = [], word = '', open = false, quote = '';
  const endWord = () => { if (open) cur.push(word); word = ''; open = false; };
  const endCmd = () => { endWord(); if (cur.length) out.push(cur); cur = []; };
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote) quote = '';
      else if (ch === '\\' && quote === '"' && i + 1 < cmd.length) word += cmd[++i];
      else word += ch;
    } else if (ch === "'" || ch === '"') { quote = ch; open = true; }
    else if (ch === '\\' && i + 1 < cmd.length) { word += cmd[++i]; open = true; }
    else if (ch === '\n' || ';&|()`'.includes(ch)) endCmd();
    else if (/\s/.test(ch)) { if (word === '{' || word === '}') { word = ''; open = false; endCmd(); } else endWord(); }
    else { word += ch; open = true; }
  }
  endCmd();
  return out;
}
const shortFlag = (words, ch) => words.some(w => /^-[A-Za-z]+$/.test(w) && w.includes(ch));
function gitDestroys(a) {
  let i = 0; while (i < a.length && a[i].startsWith('-')) i += ['-C', '-c', '--git-dir', '--work-tree', '--namespace'].includes(a[i]) ? 2 : 1;
  const sub = a[i], rest = a.slice(i + 1), has = f => rest.includes(f), dry = has('--dry-run') || shortFlag(rest, 'n');
  if (sub === 'reset') return has('--hard');
  if (sub === 'clean') return !dry && (has('--force') || shortFlag(rest, 'f'));
  if (sub === 'push') return !dry && (rest.some(w => /^--force(?:-with-lease|-if-includes)?(?:=|$)/.test(w) || w === '--mirror' || w === '--delete' || /^[+:]\S/.test(w)) || shortFlag(rest, 'f') || shortFlag(rest, 'd'));
  if (sub === 'branch') return shortFlag(rest, 'D') || ((has('--delete') || shortFlag(rest, 'd')) && (has('--force') || shortFlag(rest, 'f')));
  return false;
}
function rmDestroys(a) {
  const flags = a.filter(w => w.startsWith('-')), home = os.homedir();
  if (flags.includes('--no-preserve-root')) return true;
  if (!flags.includes('--recursive') && !shortFlag(flags, 'r') && !shortFlag(flags, 'R')) return false;
  return a.some(w => /^\/+(?:\*|\.)?$/.test(w) || /^(?:~|\$HOME|\$\{HOME\})(?:\/+(?:\*|\.)?)?$/.test(w) || w.replace(/\/+(?:\*|\.)?$/, '') === home);
}
function wordsDestroy(words, depth) {
  const w = words.slice();
  for (;;) {      // to the command itself: past VAR=value words and the wrappers of normaliseShell, with their options
    while (w.length && /^[A-Za-z_]\w*=/.test(w[0])) w.shift();
    const wrap = w.length ? path.basename(w[0]).toLowerCase() : '';
    if (!WRAP.has(wrap)) break;
    w.shift();
    while (w.length && (w[0].startsWith('-') || (wrap === 'timeout' && /^\d+(?:\.\d+)?[smhd]?$/.test(w[0])))) { const takes = (ARGOPT[wrap] || []).includes(w[0].toLowerCase()); w.shift(); if (takes) w.shift(); }
  }
  if (!w.length) return false;
  const name = path.basename(w[0]).toLowerCase(), args = w.slice(1);
  if (name === 'git') return gitDestroys(args);
  if (name === 'rm') return rmDestroys(args);
  // commands given as text or as the rest of the line: sh -c "...", eval, ssh host "...", find -exec
  if (SHELLS.has(name)) { const c = args.findIndex(x => /^-[A-Za-z]*c[A-Za-z]*$/.test(x)); return c >= 0 && destructiveCommand(args[c + 1] || '', depth + 1); }
  if (name === 'eval') return destructiveCommand(args.join(' '), depth + 1);
  if (name === 'ssh') return args.some((x, i) => (/\s/.test(x) && destructiveCommand(x, depth + 1)) || (i > 0 && /^(?:git|rm|sudo)$/.test(path.basename(x)) && wordsDestroy(args.slice(i), depth + 1)));
  const ex = args.findIndex(x => /^-(?:exec|execdir|ok|okdir)$/.test(x));
  if (ex >= 0 && wordsDestroy(args.slice(ex + 1), depth + 1)) return true;
  // inside double quotes, $( ) and backticks still run
  return words.some(x => /\$\(|`/.test(x) && destructiveCommand(x.replace(/^[^$`]*(?:\$\(|`)/, ''), depth + 1));
}
export function destructiveCommand(cmd, depth = 0) {
  if (typeof cmd !== 'string' || !cmd || depth > 3 || cmd.length > 100000) return false;
  try { return simpleCommands(dropInertHeredocs(cmd)).some(words => wordsDestroy(words, depth)); } catch { return false; }
}
