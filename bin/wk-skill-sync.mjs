#!/usr/bin/env node
// wk-skill-sync (v0.8.0): Daily automatic discovery & sync of trending, highest-used, and
// highest-rated GitHub AI agent skill libraries into ~/.gemini/skill-vault/ and ~/.wk/skill-sync.json.
//   wk-skill-sync run [--force] [--daily] [--no-clone] [--max-new N] [--min-stars N] [--json]
//   wk-skill-sync status [--json]
//   wk-skill-sync sources [--json]   -> every source with status and skill count
//   wk-skill-sync approve|reject <owner/repo>   -> owner decision (reject never deletes files)
//   wk-skill-sync pending [--json]   -> staged sources waiting for the owner's OK (never indexed)
//   wk-skill-sync approve <slug>     -> approve, then index that one source only
//   wk-skill-sync expose|unexpose <skill>, exposed [--json]   -> single skills both IDEs may see
//   wk-skill-sync install-links|uninstall-links   -> links for Claude Code + Antigravity (backed up, undone exactly)
//   wk-skill-sync install        -> sets up macOS launchd daily job (every 24h + login)
//   wk-skill-sync uninstall      -> disables the daily launchd job (backs up plist)
//   wk-skill-sync pause [--on YYYY-MM-DD] [--ref ID]   -> writes ~/.wk/skill-sync.paused (default: the owner's
//                                   order of 23 Nov, P2-272); while it exists the scheduled run does nothing and
//                                   `install` refuses. `run --force` (the panel's Sync button, `wk sync`) still works.
//   wk-skill-sync resume         -> undoes `pause` (the record moves to ~/.wk/backups/)
// P2-306 (the owner's words of 7 Dec supersede P2-272's pause): "check for new quality skills once per day with
// simple programatic way not to waste tokens - then add those to the library on our side (awknoledge) and be
// ready to use them". So the daily run:
//   - calls no model at all (no claude, gemini or agy; only git, GitHub's REST API and file reads);
//   - skips when a good run finished less than skip_hours (20) ago, before any lock or Python;
//   - acknowledges a source by itself only through the quality gate in config/skill-gate.json (stars, recent
//     push, not archived or a fork, OSI or CC licence, a valid SKILL.md, a static scan), pinned to its commit;
//     a source that fails stays pending with its reasons; the owner's approve or reject always wins;
//   - writes acknowledged N, held M and the reasons to ~/.wk/skill-sync.json (`status`: one line).
// `expose` stays manual. enableDailySkillCheck() = resume + install + install-links, with an undo for each.
// Exit: 0 ok, 1 error, 2 bad usage, 3 `run` while the Stop switch (~/.wk/KILL) is on. Other commands: neutral, exit 0.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gates, homeWk, killOn, root } from './lib.mjs';
import { findPython } from './antigravity-lib.mjs';
import { findNode } from './wk-ask-claude.mjs';
import { runDetachedCommandSync } from './wk-watchdog.mjs';
import * as expose from './skill-expose.mjs';

export const LABEL = 'com.nexodyne.watchkeeper-skill-sync';
const EVERY_S = 86400; // once per day
const SELF = fileURLToPath(import.meta.url);
const HOME = os.homedir();
const tilde = p => (p && p.startsWith(HOME + path.sep) ? '~' + p.slice(HOME.length) : p);
const firstLine = s => String(s || '').trim().split('\n')[0].slice(0, 240);
const xml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));

// The owner's own skills carry this slug in the index; no source may use it.
const LOCAL_SLUG = 'local-installed';
const RESERVED_SLUG_MESSAGE = "The source name 'local-installed' is reserved for skills installed on this computer; give that source another slug in sources.json.";
// After any change to which sources count, the exposed links follow the gate at once.
const refreshLinks = env => expose.refresh(env);

const agentsDir = () => path.resolve(process.env.WK_LAUNCH_AGENTS || path.join(HOME, 'Library', 'LaunchAgents'));
const shq = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
// Every child goes through the process-group runner (wk-watchdog), never a bare spawn.
export function runGrouped(bin, args, { env = process.env, timeoutMs = 30000, cwd } = {}) {
  const r = runDetachedCommandSync([bin, ...args].map(shq).join(' '), { env, timeoutMs, idleMs: timeoutMs, cwd: cwd || root() });
  return { status: r.timedOut ? null : r.status, signal: r.timedOut ? 'SIGKILL' : null, stdout: r.stdout || '', stderr: r.stderr || '', error: r.errorMessage ? new Error(r.errorMessage) : null };
}
const launchctl = (args, env = process.env) => runGrouped(env.WK_LAUNCHCTL || process.env.WK_LAUNCHCTL || '/bin/launchctl', args, { timeoutMs: 30000 });
const domain = () => `gui/${process.getuid()}`;
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export const syncStatusFile = (wk = homeWk()) => path.join(wk, 'skill-sync.json');
export const syncLockFile = (wk = homeWk()) => path.join(wk, 'skill-sync.lock');
export const syncLogFile = (wk = homeWk()) => path.join(wk, 'skill-sync.log');
const LOCK_STALE_MS = 2 * 3600 * 1000;
const DETAIL_MAX = 8192;

const vaultDirOf = (env = process.env) => (env.REPROMPT_SKILL_VAULT_DIR
  ? path.resolve(env.REPROMPT_SKILL_VAULT_DIR)
  : path.join(env.HOME || HOME, '.gemini', 'skill-vault'));
const sourcesFileOf = env => path.join(vaultDirOf(env), 'sources.json');

function readJson(f, fallback = null) {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; }
}
function writeJsonAtomic(f, data) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(tmp, f);
}
const tail = (s, n = DETAIL_MAX) => { const t = String(s || ''); return t.length > n ? t.slice(t.length - n) : t; };

// P2-305 R6: the owner paused the daily job on 23 Nov (P2-272), yet a later setup put the job back (28 Nov).
// The pause is now a file: while ~/.wk/skill-sync.paused exists (whatever it holds), the scheduled run exits at
// once and `install` refuses. Its contents only feed the status line.
export const syncPausedFile = (wk = homeWk()) => path.join(wk, 'skill-sync.paused');
const PAUSE_DEFAULT = Object.freeze({ on: '2026-11-23', ref: 'P2-272' });
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,23}$/;
const validDay = s => {
  const m = typeof s === 'string' && DAY_RE.exec(s);
  return Boolean(m) && Number(m[2]) >= 1 && Number(m[2]) <= 12 && Number(m[3]) >= 1 && Number(m[3]) <= 31;
};

export function readPause({ env = process.env } = {}) {
  const file = syncPausedFile(path.resolve(env.WK_HOME || homeWk()));
  try { fs.lstatSync(file); } catch { return null; }
  const raw = readJson(file, null);
  const rec = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    file,
    by: typeof rec.by === 'string' && /^[\w .-]{1,40}$/.test(rec.by) && rec.by !== 'owner' ? rec.by : 'owner',
    on: validDay(rec.on) ? rec.on : null,
    ref: typeof rec.ref === 'string' && REF_RE.test(rec.ref) ? rec.ref : null,
    written_at: typeof rec.written_at === 'string' ? rec.written_at.slice(0, 40) : null,
  };
}

// "paused by the owner on 23 Nov (P2-272)"; the year is added only when it is not the current one.
export function pauseText(p, now = new Date()) {
  if (!p) return '';
  const m = p.on && validDay(p.on) ? DAY_RE.exec(p.on) : null;
  const year = m ? Number(m[1]) : null;
  const when = m ? ` on ${Number(m[3])} ${MONTHS[Number(m[2]) - 1]}${year !== now.getFullYear() ? ` ${year}` : ''}` : '';
  return `paused by ${p.by === 'owner' ? 'the owner' : p.by}${when}${p.ref ? ` (${p.ref})` : ''}`;
}

export function pauseSkillSync({ on = PAUSE_DEFAULT.on, ref = PAUSE_DEFAULT.ref, now = new Date(), env = process.env } = {}) {
  if (!validDay(on) || !REF_RE.test(String(ref))) {
    return { ok: false, code: 2, state: 'bad-usage', message: 'usage: wk-skill-sync pause [--on YYYY-MM-DD] [--ref ID]' };
  }
  const wk = path.resolve(env.WK_HOME || homeWk());
  const had = readPause({ env });
  if (had) {
    return { ok: true, code: 0, state: 'already-paused', file: had.file, paused: had, message: `Skill sync is already ${pauseText(had, now)}. Nothing was changed.` };
  }
  fs.mkdirSync(wk, { recursive: true, mode: 0o700 });
  writeJsonAtomic(syncPausedFile(wk), { by: 'owner', on, ref, written_at: now.toISOString() });
  const p = readPause({ env });
  return {
    ok: true,
    code: 0,
    state: 'paused',
    file: p.file,
    paused: p,
    message: `Skill sync ${pauseText(p, now)}: the scheduled run now does nothing and "install" is refused. Undo: wk-skill-sync resume`,
  };
}

export function resumeSkillSync({ now = new Date(), env = process.env } = {}) {
  const wk = path.resolve(env.WK_HOME || homeWk());
  const had = readPause({ env });
  if (!had) return { ok: true, code: 0, state: 'not-paused', message: 'Skill sync was not paused. Nothing was changed.' };
  const backup = path.join(wk, 'backups', `skill-sync.paused-${now.toISOString().replace(/[:.]/g, '-')}.json`);
  fs.mkdirSync(path.dirname(backup), { recursive: true, mode: 0o700 });
  fs.renameSync(had.file, backup);
  const again = `wk-skill-sync pause${had.on ? ` --on ${had.on}` : ''}${had.ref ? ` --ref ${had.ref}` : ''}`;
  return {
    ok: true,
    code: 0,
    state: 'resumed',
    backup,
    message: `Skill sync resumed: the scheduled run works again wherever the daily job is installed (the pause record is in ${tilde(backup)}). Undo: ${again}`,
  };
}

// Exclusive-create lock; a lock older than 2 h is stale and is taken over.
export function acquireSyncLock({ env = process.env, now = Date.now() } = {}) {
  const wk = path.resolve(env.WK_HOME || homeWk());
  const lf = syncLockFile(wk);
  fs.mkdirSync(wk, { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lf, 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date(now).toISOString() }));
      fs.closeSync(fd);
      return { ok: true, file: lf, release: () => { try { fs.unlinkSync(lf); } catch { /* gone */ } } };
    } catch (e) {
      if (e.code !== 'EEXIST') return { ok: false, file: lf, error: e.message };
      let age = 0;
      try { age = now - fs.statSync(lf).mtimeMs; } catch { continue; }
      if (age <= LOCK_STALE_MS) return { ok: false, file: lf, held: true, age_ms: age };
      try { fs.unlinkSync(lf); } catch { /* raced */ }
    }
  }
  return { ok: false, file: lf, held: true };
}

function logSync(wk, text) {
  try {
    fs.mkdirSync(wk, { recursive: true, mode: 0o700 });
    fs.appendFileSync(syncLogFile(wk), `[${new Date().toISOString()}] ${text}\n`);
  } catch { /* log is best effort */ }
}

function recordSyncError(wk, message, detail) {
  const at = new Date().toISOString();
  const d = tail(detail);
  logSync(wk, `ERROR ${message}\n${d}`);
  const sf = syncStatusFile(wk);
  const cur = readJson(sf, {}) || {};
  cur.last_error = { at, message, detail: d };
  try { writeJsonAtomic(sf, cur); } catch { /* best effort */ }
}

function clearSyncError(wk) {
  const sf = syncStatusFile(wk);
  const cur = readJson(sf, null);
  if (cur && cur.last_error) { delete cur.last_error; try { writeJsonAtomic(sf, cur); } catch { /* best effort */ } }
}

export function listSources({ env = process.env } = {}) {
  const vault = vaultDirOf(env);
  const src = readJson(sourcesFileOf(env), { repos: [] }) || { repos: [] };
  const idx = readJson(path.join(vault, 'index.json'), {}) || {};
  const counts = {};
  for (const k of Array.isArray(idx.skills) ? idx.skills : []) counts[k.slug] = (counts[k.slug] || 0) + 1;
  return (src.repos || []).filter(r => r && r.repo).map(r => ({
    repo: r.repo,
    slug: r.slug,
    status: r.status || (r.approved === true ? 'approved' : 'staged'),
    approved: r.approved === true,
    skills: counts[r.slug] || 0,
  }));
}

export function setSourceDecision(repo, decision, { env = process.env, now = new Date() } = {}) {
  const f = sourcesFileOf(env);
  const data = readJson(f, null);
  if (!data || !Array.isArray(data.repos)) return { ok: false, code: 1, message: `sources.json not readable at ${tilde(f)}` };
  const want = String(repo).toLowerCase();
  if (want === LOCAL_SLUG) return { ok: false, code: 1, message: RESERVED_SLUG_MESSAGE };
  // The slug first, the same as the gate; the repo name only when no slug matches.
  const hit = data.repos.find(r => r && String(r.slug || '').toLowerCase() === want)
    || data.repos.find(r => r && String(r.repo).toLowerCase() === want);
  if (!hit) return { ok: false, code: 1, message: `unknown source ${repo}` };
  if (String(hit.slug || '').toLowerCase() === LOCAL_SLUG) return { ok: false, code: 1, message: RESERVED_SLUG_MESSAGE };
  const iso = now.toISOString();
  // owner_decision: the gate never changes this source again (P2-306); a reject is permanent.
  if (decision === 'approve') Object.assign(hit, { approved: true, status: 'approved', approved_at: iso, owner_decision: true });
  else Object.assign(hit, { approved: false, status: 'rejected', rejected_at: iso, owner_decision: true });
  writeJsonAtomic(f, data);
  const clone = path.join(vaultDirOf(env), 'repos', String(hit.slug || ''));
  return { ok: true, code: 0, repo: hit.repo, slug: hit.slug, status: hit.status,
    ...(decision === 'reject' ? { clone_path: clone, cloned: fs.existsSync(clone) } : {}),
    message: decision === 'approve'
      ? `${hit.repo} approved: it is indexed at the next sync or index rebuild.`
      : `${hit.repo} rejected: never indexed or loaded (files stay on disk${fs.existsSync(clone) ? ` at ${clone}` : ''}).` };
}

function vaultPy(args, { env = process.env, timeoutMs = 120000 } = {}) {
  const py = findPython({ env });
  const script = path.join(root(), 'reprompt', 'scripts', 'skill_vault.py');
  if (!py || !fs.existsSync(script)) return { ok: false, code: 1, error: 'skill_vault.py or python3 missing' };
  const r = runGrouped(py, [script, ...args], { env, timeoutMs });
  let data = null;
  try { data = JSON.parse(String(r.stdout || '').trim()); } catch { data = null; }
  return { ok: r.status === 0 && Boolean(data), code: r.status ?? 1, data, error: data ? null : firstLine(r.stderr || r.stdout || `exit ${r.status}`) };
}

// Staged sources waiting for the owner's OK (approved-only gate: skill_vault.is_approved).
export function pendingSources({ env = process.env } = {}) {
  if (stopSwitchOn()) return { ok: true, code: 0, stopped: true, reason: 'stop_switch', count: 0, pending: [], message: STOPPED };
  const r = vaultPy(['pending', '--json'], { env, timeoutMs: 60000 });
  if (!r.ok) return { ok: false, code: 1, error: r.error };
  return { ok: true, code: 0, count: Number(r.data.count || 0), pending: r.data.pending || [] };
}

// Approve one source, then index that source only (never a full rebuild, never a clone).
export function approveAndIndex(ref, { env = process.env, now = new Date() } = {}) {
  if (stopSwitchOn()) return { ok: true, code: 0, stopped: true, reason: 'stop_switch', message: STOPPED };
  const d = setSourceDecision(ref, 'approve', { env, now });
  if (!d.ok) return d;
  const r = vaultPy(['index-source', d.slug || d.repo, '--json'], { env });
  const links = refreshLinks(env);
  if (!r.ok) return { ...d, ok: false, code: 1, indexed: 0, links, message: `${d.repo} approved, but indexing failed: ${r.error || r.data?.error || 'unknown'}` };
  const n = Number(r.data.indexed || 0);
  return { ...d, indexed: n, skill_count: r.data.skill_count, cloned: r.data.cloned, links,
    message: r.data.cloned ? `${d.repo} approved: ${n} skills indexed.` : `${d.repo} approved: not cloned yet, so 0 skills indexed (the next sync clones it).` };
}

export function rejectSource(ref, { env = process.env, now = new Date() } = {}) {
  if (stopSwitchOn()) return { ok: true, code: 0, stopped: true, reason: 'stop_switch', message: STOPPED };
  const d = setSourceDecision(ref, 'reject', { env, now });
  if (!d.ok) return d;
  // Drop any skills of this source that an older index still lists (index-source refuses unapproved; rebuild-free removal).
  vaultPy(['drop-source', d.slug || d.repo, '--json'], { env, timeoutMs: 60000 });
  // Take its skills out of Claude Code and Antigravity now, not at the next install.
  const links = refreshLinks(env);
  return { ...d, links };
}

// P2-306 C: label and args are parameters so wk-radar shares this writer (defaults: the skill sync's own).
export function skillSyncPlist({ node, script, every = EVERY_S, logFile, label = LABEL, args = ['run', '--daily'] }) {
  const pathEnv = [...new Set([path.dirname(node), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'])].join(':');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key><array><string>${xml(node)}</string><string>${xml(script)}</string>${args.map(a => `<string>${xml(a)}</string>`).join('')}</array>
  <key>StartInterval</key><integer>${Math.max(3600, Math.floor(every))}</integer>
  <key>RunAtLoad</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>LowPriorityIO</key><true/>
  <key>StandardOutPath</key><string>${xml(logFile)}</string>
  <key>StandardErrorPath</key><string>${xml(logFile)}</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(pathEnv)}</string></dict>
</dict>
</plist>
`;
}

const STOPPED = 'Skill library stopped: the Stop switch (~/.wk/KILL) is on. Nothing was changed.';
function stopSwitchOn() {
  try {
    return killOn(gates({ allowMismatch: true }));
  } catch {
    return fs.existsSync(path.join(homeWk(), 'KILL'));
  }
}

export function readSyncStatus({ env = process.env } = {}) {
  const wk = path.resolve(env.WK_HOME || homeWk());
  const sf = syncStatusFile(wk);
  let last = null;
  try {
    last = JSON.parse(fs.readFileSync(sf, 'utf8'));
  } catch { last = null; }
  const vaultDir = env.REPROMPT_SKILL_VAULT_DIR
    ? path.resolve(env.REPROMPT_SKILL_VAULT_DIR)
    : path.join(env.HOME || HOME, '.gemini', 'skill-vault');
  let skillCount = 0;
  let repoCount = 0;
  try {
    const idx = JSON.parse(fs.readFileSync(path.join(vaultDir, 'index.json'), 'utf8'));
    skillCount = Number(idx.skill_count || 0);
    repoCount = Number(idx.repo_count || 0);
  } catch { /* unindexed */ }
  const plistFile = path.join(agentsDir(), `${LABEL}.plist`);
  const held = readPause({ env });
  return {
    scheduled_daily: fs.existsSync(plistFile),
    plist: plistFile,
    paused: held ? { by: held.by, on: held.on, ref: held.ref, written_at: held.written_at } : null,
    paused_text: held ? pauseText(held) : null,
    kill_switch: stopSwitchOn(), // kept for older readers; same value as stop_switch
    stop_switch: stopSwitchOn(),
    last_sync_at: last && typeof last.last_sync_at === 'string' ? last.last_sync_at : null,
    discovered_total: Number(last?.discovered_total || 0),
    added_repos: Array.isArray(last?.added_repos) ? last.added_repos : [],
    updated_repos: Number(last?.updated_repos || 0),
    total_repos: Number(last?.total_repos || repoCount),
    skill_count: Number(skillCount || last?.skill_count || 0),
    top_trending: Array.isArray(last?.top_trending) ? last.top_trending : [],
    staged: listSources({ env }).filter(x => x.status === 'staged').length,
    last_error: last && last.last_error ? last.last_error : null,
    // P2-306: the quality gate's last result.
    last_good_run_at: last && typeof last.last_good_run_at === 'string' ? last.last_good_run_at : null,
    model_calls: 0,
    acknowledged: Number(last?.acknowledged || 0),
    acknowledged_total: Number(last?.acknowledged_total || 0),
    acknowledged_repos: Array.isArray(last?.acknowledged_repos) ? last.acknowledged_repos : [],
    held: Number(last?.held || 0),
    held_reasons: last && last.held_reasons && typeof last.held_reasons === 'object' && !Array.isArray(last.held_reasons) ? last.held_reasons : {},
  };
}

// "acknowledged 2, held 3 (12 stars, needs 300; archived)": the top reasons, counted over every held source.
export function gateSummary(st) {
  const counts = new Map();
  for (const reasons of Object.values(st.held_reasons || {})) {
    for (const r of Array.isArray(reasons) ? reasons : []) {
      const k = String(r).replace(/:\s.*$/, '').replace(/^\d+ stars,/, 'stars,').slice(0, 60);
      counts.set(k, (counts.get(k) || 0) + 1);
    }
  }
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, n]) => (n > 1 ? `${k} x${n}` : k));
  return `acknowledged ${st.acknowledged_total || 0} (+${st.acknowledged || 0} last run), held ${st.held || 0}${top.length ? ` (${top.join('; ')})` : ''}`;
}

// P2-306: settings for the daily check; config/skill-gate.json wins over these defaults.
export const GATE_DEFAULTS = Object.freeze({ skip_hours: 20, max_new_per_day: 6, min_stars: 300, time_cap_s: 240 });
export function readGateConfig({ env = process.env } = {}) {
  const f = env.WK_SKILL_GATE_CONFIG ? path.resolve(env.WK_SKILL_GATE_CONFIG) : path.join(root(), 'config', 'skill-gate.json');
  const raw = readJson(f, null);
  const out = { ...GATE_DEFAULTS };
  if (raw && typeof raw === 'object') {
    for (const k of Object.keys(GATE_DEFAULTS)) {
      const v = Number(raw[k]);
      if (Number.isFinite(v) && v >= 0) out[k] = v;
    }
  }
  return out;
}

// The time of the last good run, from skill-sync.json; null when there is none (a fresh home never skips).
export function lastGoodRunMs({ env = process.env } = {}) {
  const last = readJson(syncStatusFile(path.resolve(env.WK_HOME || homeWk())), null);
  if (!last || typeof last !== 'object') return null;
  const ep = Number(last.last_good_run_epoch);
  if (Number.isFinite(ep) && ep > 0) return ep * 1000;
  const t = typeof last.last_good_run_at === 'string' ? Date.parse(last.last_good_run_at) : NaN;
  return Number.isFinite(t) ? t : null;
}

export function runSkillSync({
  force = false,
  daily = true,
  noClone = false,
  maxNew = 6,
  minStars = 300,
  env = process.env,
  now = Date.now(),
} = {}) {
  if (stopSwitchOn()) {
    return { ok: false, code: 3, killed: true, stopped: true, reason: 'kill_switch', message: 'Skill sync stopped: the Stop switch (~/.wk/KILL) is on.' };
  }
  // The scheduled run (`run --daily`, what the launchd job starts) exits at once while paused: no lock, no
  // Python, no log line. A forced run is a person's click or command, so it still runs.
  const held = !force && daily ? readPause({ env }) : null;
  if (held) {
    return { ok: true, code: 0, paused: true, reason: 'paused', message: `Skill sync ${pauseText(held)}: the scheduled run did nothing. Undo: wk-skill-sync resume` };
  }
  // P2-306: once a day. The scheduled run skips before any lock, Python or network when a good run finished
  // less than skip_hours ago (Python checks the same again under the lock).
  if (!force && daily) {
    const cfg = readGateConfig({ env });
    const lastMs = lastGoodRunMs({ env });
    if (lastMs !== null && now - lastMs >= 0 && now - lastMs < cfg.skip_hours * 3600 * 1000) {
      const st = readSyncStatus({ env });
      return {
        ok: true, code: 0, skipped: true, reason: 'already_synced_today', model_calls: 0,
        last_sync_at: st.last_good_run_at || st.last_sync_at, skill_count: st.skill_count,
        message: `Skill sync: a good run finished ${Math.round((now - lastMs) / 360000) / 10} h ago (under ${cfg.skip_hours} h); nothing to do.`,
      };
    }
  }
  const wkHome = path.resolve(env.WK_HOME || homeWk());
  const lock = acquireSyncLock({ env });
  if (!lock.ok) {
    return { ok: false, code: 1, locked: true, error: lock.held ? 'another skill sync is running (lock held)' : `lock failed: ${lock.error}` };
  }
  try {
    return runSkillSyncLocked({ force, daily, noClone, maxNew, minStars, env, wkHome });
  } finally {
    lock.release();
  }
}

function runSkillSyncLocked({ force, daily, noClone, maxNew, minStars, env, wkHome }) {
  const py = findPython({ env });
  const script = path.join(root(), 'reprompt', 'scripts', 'skill_vault.py');
  if (!py || !fs.existsSync(script)) {
    const msg = 'skill_vault.py or python3 missing';
    recordSyncError(wkHome, msg, `python=${py || 'none'} script=${script}`);
    return { ok: false, code: 1, error: msg };
  }
  const args = [script, 'discover-trending', '--sync', '--json', '--max-new', String(maxNew), '--min-stars', String(minStars)];
  if (force || !daily) args.push('--force');
  else args.push('--daily');
  if (noClone) args.push('--no-clone');

  // The gate's own time cap (time_cap_s) ends the work inside Python; this is the outer stop.
  const r = runGrouped(py, args, { env, timeoutMs: noClone ? 45000 : 300000 });
  let data = null;
  try {
    data = JSON.parse((r.stdout || '').trim());
  } catch { data = null; }
  if (r.status === 3 || (data && data.killed)) {
    return { ok: false, code: 3, killed: true, stopped: true, reason: 'kill_switch', message: 'Skill sync stopped: the Stop switch (~/.wk/KILL) is on.' };
  }
  if (r.status !== 0 && !data) {
    const msg = firstLine(r.stderr || r.stdout || `exit ${r.status}`);
    const detail = `exit=${r.status} signal=${r.signal || ''}${r.error ? ` spawn_error=${r.error.stack || r.error.message}` : ''}\n--- stderr ---\n${tail(r.stderr, 6000)}\n--- stdout ---\n${tail(r.stdout, 1500)}`;
    recordSyncError(wkHome, msg, detail);
    return { ok: false, code: 1, error: msg };
  }
  const ok = Boolean(data ? data.ok !== false : r.status === 0);
  const code = typeof data?.exit_code === 'number' ? data.exit_code : (r.status || (ok ? 0 : 1));
  if (ok) { clearSyncError(wkHome); refreshLinks(env); }
  else recordSyncError(wkHome, firstLine(data?.error || r.stderr || 'sync reported not ok'), `exit=${r.status}\n${tail(r.stderr)}`);
  return { ok, code, ...(data || {}) };
}

export function installSkillSync({ now = new Date(), env = process.env } = {}) {
  // Checked before anything is written or launchctl is called (P2-305 R6).
  const held = readPause({ env });
  if (held) {
    return {
      ok: false,
      code: 1,
      state: 'paused',
      paused: true,
      message: `wk-skill-sync: ${pauseText(held, now)}, so the daily job was not installed. Nothing was changed. To install it, run "wk-skill-sync resume" first.`,
    };
  }
  if (process.platform !== 'darwin' && !env.WK_LAUNCH_AGENTS) {
    return {
      ok: false,
      code: 2,
      state: 'unsupported-os',
      message: `Daily skill sync launchd agent is macOS-only; run "node ${tilde(SELF)} run --daily" from cron.`,
    };
  }
  const wk = path.resolve(env.WK_HOME || homeWk());
  const r = installLaunchAgent({ label: LABEL, script: SELF, every: Number(env.WK_SKILL_SYNC_EVERY_S) || EVERY_S, logFile: path.join(wk, 'skill-sync-launchd.log'), env, now });
  return r.ok ? r : { ...r, message: `wk-skill-sync: ${r.message}` };
}

// P2-306 C: the launchd half of install, shared with wk-radar. Writes the plist (a differing one is backed up first),
// then bootout + bootstrap (up to 5 tries). Returns { ok, code, state, plist, backup, changed }; changed is false when
// the same plist was already there and launchd took it again.
export function installLaunchAgent({ label, script, args = ['run', '--daily'], every = EVERY_S, logFile, env = process.env, now = new Date() }) {
  const node = findNode();
  const wk = path.resolve(env.WK_HOME || homeWk());
  const dir = path.resolve(env.WK_LAUNCH_AGENTS || path.join(HOME, 'Library', 'LaunchAgents'));
  const file = path.join(dir, `${label}.plist`);
  const body = skillSyncPlist({ node, script, every, logFile, label, args });
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(wk, { recursive: true, mode: 0o700 });
  let backup = null;
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') !== body) {
    const stamp = now.toISOString().replace(/[:.]/g, '-');
    backup = path.join(wk, 'backups', `${label}-${stamp}.plist`);
    fs.mkdirSync(path.dirname(backup), { recursive: true, mode: 0o700 });
    fs.copyFileSync(file, backup);
  }
  const changed = !fs.existsSync(file) || backup !== null;
  fs.writeFileSync(file, body);
  launchctl(['bootout', `${domain()}/${label}`], env);
  let b;
  for (let i = 1; i <= 5; i++) {
    b = launchctl(['bootstrap', domain(), file], env);
    if (b.status === 0) break;
    if (i < 5) pause(Number(env.WK_LAUNCHCTL_PAUSE_MS ?? 500));
  }
  if (!b || b.status !== 0) {
    return {
      ok: false,
      code: 1,
      state: 'launchd-refused',
      plist: file,
      message: `launchd refused agent (${firstLine(b && b.stderr)}).`,
    };
  }
  return { ok: true, code: 0, state: 'installed', plist: file, backup, changed };
}

// P2-306: the owner's words of 7 Dec. Idempotent: resume (if paused), install the daily launchd job, install the
// skill links. Returns what changed and, for each change, the command that undoes it. Nothing is exposed here:
// `expose` stays the owner's manual step.
export function enableDailySkillCheck({ now = new Date(), env = process.env } = {}) {
  const changed = [];
  const undo = [];
  const steps = [];
  const r1 = resumeSkillSync({ now, env });
  steps.push({ step: 'resume', state: r1.state, ok: r1.ok });
  if (r1.state === 'resumed') {
    const held = r1.message.match(/Undo: (wk-skill-sync pause[^\n]*)$/);
    changed.push('resume');
    undo.push(held ? held[1] : 'wk-skill-sync pause');
  }
  const dir = path.resolve(env.WK_LAUNCH_AGENTS || path.join(HOME, 'Library', 'LaunchAgents'));
  const plist = path.join(dir, `${LABEL}.plist`);
  const before = fs.existsSync(plist) ? fs.readFileSync(plist, 'utf8') : null;
  const r2 = installSkillSync({ now, env });
  steps.push({ step: 'install', state: r2.state, ok: r2.ok });
  if (!r2.ok) return { ok: false, code: r2.code || 1, changed, undo, steps, message: r2.message };
  const after = fs.readFileSync(plist, 'utf8');
  if (before !== after) {
    changed.push('install');
    undo.push(r2.backup ? `cp ${shq(r2.backup)} ${shq(plist)} && launchctl bootstrap gui/$(id -u) ${shq(plist)}` : 'wk-skill-sync uninstall');
  }
  const r3 = expose.installLinks(env);
  steps.push({ step: 'install-links', state: r3.already ? 'already' : 'installed', ok: r3.ok });
  if (!r3.ok) return { ok: false, code: r3.code || 1, changed, undo, steps, message: r3.message };
  if (!r3.already) { changed.push('install-links'); undo.push('wk-skill-sync uninstall-links'); }
  return {
    ok: true, code: 0, changed, undo, steps,
    message: changed.length ? `Daily skill check on: ${changed.join(', ')}. Undo: ${undo.join(' ; ')}` : 'Daily skill check was already on. Nothing was changed.',
  };
}

export function uninstallSkillSync({ now = new Date(), env = process.env } = {}) {
  const r = removeLaunchAgent({ label: LABEL, env, now });
  return { ...r, message: r.state === 'absent' ? 'Daily skill sync was not installed.' : `Daily skill sync off (plist backed up to ${tilde(r.backup)}).` };
}

// P2-306 C: bootout, then the plist moves to ~/.wk/backups/ (shared with wk-radar).
export function removeLaunchAgent({ label, env = process.env, now = new Date() }) {
  const dir = path.resolve(env.WK_LAUNCH_AGENTS || path.join(HOME, 'Library', 'LaunchAgents'));
  const file = path.join(dir, `${label}.plist`);
  launchctl(['bootout', `${domain()}/${label}`], env);
  if (!fs.existsSync(file)) return { ok: true, code: 0, state: 'absent', plist: file };
  const wk = path.resolve(env.WK_HOME || homeWk());
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const backup = path.join(wk, 'backups', `${label}-${stamp}.plist`);
  fs.mkdirSync(path.dirname(backup), { recursive: true, mode: 0o700 });
  fs.renameSync(file, backup);
  return { ok: true, code: 0, state: 'removed', plist: file, backup };
}

function parseArgs(argv) {
  if (argv.includes('--help') || argv.includes('-h')) return { cmd: 'help' };
  const o = { cmd: argv[0] || 'status', force: false, daily: true, noClone: false, json: false, maxNew: 6, minStars: 300 };
  const a = argv.slice(1);
  while (a.length) {
    const x = a.shift();
    if (x === '--force') { o.force = true; o.daily = false; }
    else if (x === '--daily') o.daily = true;
    else if (x === '--no-clone') o.noClone = true;
    else if (x === '--json') o.json = true;
    else if (x === '--max-new') { const v = Number(a.shift()); o.maxNew = Number.isFinite(v) && v >= 0 ? Math.floor(v) : 6; }
    else if (x === '--min-stars') { const v = Number(a.shift()); o.minStars = Number.isFinite(v) && v >= 0 ? Math.floor(v) : 300; }
    else if (o.cmd === 'pause' && (x === '--on' || x === '--ref')) o[x.slice(2)] = String(a.shift() ?? '');
    else if (!x.startsWith('-') && ['approve', 'reject', 'expose', 'unexpose'].includes(o.cmd) && !o.repo) o.repo = x;
    else throw new Error(`unknown option ${String(x).slice(0, 40)}`);
  }
  return o;
}

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(SELF);
if (isMain) {
  try {
    const o = parseArgs(process.argv.slice(2));
    if (o.cmd === 'help') {
      console.log('usage: wk-skill-sync run|status|sources|pending|approve|reject|expose|unexpose|exposed|install|uninstall|pause|resume|install-links|uninstall-links [--force] [--daily] [--no-clone] [--max-new N] [--min-stars N] [--json]');
      process.exitCode = 0;
    } else if (o.cmd === 'run') {
      const r = runSkillSync({ force: o.force, daily: o.daily, noClone: o.noClone, maxNew: o.maxNew, minStars: o.minStars });
      if (o.json) console.log(JSON.stringify(r, null, 2));
      else if (r.killed || r.paused) console.log(r.message);
      else if (!r.ok) console.error(`wk-skill-sync: ${r.error || r.message || 'sync failed'}`);
      else if (r.skipped) console.log(`Skill sync: already updated today (${r.last_sync_at}); ${r.skill_count} skills indexed.`);
      else console.log(`Skill sync complete: ${r.skill_count} skills across ${r.total_repos} repos (+${(r.added_repos || []).length} trending); quality gate: ${Number(r.acknowledged || 0)} acknowledged, ${Number(r.held || 0)} held.`);
      process.exitCode = r.code ?? (r.ok ? 0 : 1);
    } else if (o.cmd === 'status') {
      const st = readSyncStatus();
      if (o.json) console.log(JSON.stringify(st, null, 2));
      else console.log(`Daily Trending Sync: ${st.paused_text ? `${st.paused_text} | ` : ''}scheduled=${st.scheduled_daily} | last=${st.last_sync_at || 'never'} | skills=${st.skill_count} | repos=${st.total_repos} (+${st.added_repos.length} latest trending) | ${gateSummary(st)}`);
      process.exitCode = 0;
    } else if (o.cmd === 'sources') {
      const rows = listSources();
      if (o.json) console.log(JSON.stringify(rows, null, 2));
      else for (const x of rows) console.log(`${x.status.padEnd(9)} ${String(x.skills).padStart(5)}  ${x.repo}`);
      process.exitCode = 0;
    } else if (o.cmd === 'pending') {
      const r = pendingSources();
      if (o.json) console.log(JSON.stringify(r, null, 2));
      else if (r.stopped) console.log(r.message);
      else if (!r.ok) console.error(`wk-skill-sync: ${r.error}`);
      else {
        console.log(`${r.count} to review`);
        for (const x of r.pending) {
          console.log(`  ${x.slug}  ${x.repo}  (${x.stars} stars)  ${x.description || ''}\n    ${x.url}`);
          if (Array.isArray(x.reasons) && x.reasons.length) console.log(`      held: ${x.reasons.join('; ')}`);
        }
      }
      process.exitCode = r.code;
    } else if (['expose', 'unexpose', 'exposed', 'install-links', 'uninstall-links'].includes(o.cmd)) {
      const r = expose.cli(o.cmd, o.repo, { stopped: stopSwitchOn() });
      if (o.json) console.log(JSON.stringify(r, null, 2));
      else (r.ok ? console.log : console.error)(r.message);
      process.exitCode = r.code;
    } else if (o.cmd === 'approve' || o.cmd === 'reject') {
      if (!o.repo) { console.error(`usage: wk-skill-sync ${o.cmd} <slug or owner/repo>`); process.exitCode = 2; }
      else {
        const r = o.cmd === 'approve' ? approveAndIndex(o.repo) : rejectSource(o.repo);
        if (o.json) console.log(JSON.stringify(r, null, 2));
        else (r.ok ? console.log : console.error)(r.message);
        process.exitCode = r.code;
      }
    } else if (o.cmd === 'install') {
      const r = installSkillSync();
      if (o.json) console.log(JSON.stringify(r, null, 2));
      else if (r.ok) console.log(`Daily GitHub trending skill sync on: once every 24h and at login (${tilde(r.plist)}).`);
      else console.error(r.message);
      process.exitCode = r.code;
    } else if (o.cmd === 'uninstall') {
      const r = uninstallSkillSync();
      if (o.json) console.log(JSON.stringify(r, null, 2));
      else console.log(r.message);
      process.exitCode = r.code;
    } else if (o.cmd === 'pause' || o.cmd === 'resume') {
      const r = o.cmd === 'pause' ? pauseSkillSync({ ...(o.on !== undefined ? { on: o.on } : {}), ...(o.ref !== undefined ? { ref: o.ref } : {}) }) : resumeSkillSync();
      if (o.json) console.log(JSON.stringify(r, null, 2));
      else (r.ok ? console.log : console.error)(r.message);
      process.exitCode = r.code;
    } else {
      console.error('usage: wk-skill-sync run|status|sources|pending|approve|reject|expose|unexpose|exposed|install|uninstall|pause|resume|install-links|uninstall-links [--force] [--daily] [--no-clone] [--json]');
      process.exitCode = 2;
    }
  } catch (e) {
    console.error(`wk-skill-sync: ${e.message}`);
    process.exitCode = 2;
  }
}
