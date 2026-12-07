#!/usr/bin/env node
// wk-radar (P2-306 C): the extension radar. Once a day it looks, with plain GET requests and zero model tokens, for new
// tools that make the IDEs more efficient or better: Antigravity extensions (from the gallery Antigravity itself uses,
// read from its product.json) and Claude Code / agent tools (MCP servers, plugins, code-graph tools like graphify).
// It ranks them with fixed numbers (no model), keeps the best 10 in ~/.wk/radar.json and never installs anything:
// installing stays the owner's click on the link.
//   wk-radar run [--force] [--daily] [--json]   -> a daily run does nothing if a good run ended less than 20 hours ago
//   wk-radar status [--json]                    -> one line: "Radar: N new finds (top: X)"
//   wk-radar list [--json]                      -> the finds, best first, with why they rank and the link
//   wk-radar dismiss <id>                       -> hide a find for good (ids: gh:owner/repo, ovsx:namespace.name)
//   wk-radar install | uninstall                -> the launchd job com.nexodyne.watchkeeper-radar (daily and at login)
//   wk-radar pause | resume                     -> while ~/.wk/radar.paused exists the daily run does nothing and
//                                                  `install` refuses; `run --force` still works
// Exit: 0 ok, 1 error, 2 bad usage, 3 `run` while the Stop switch (~/.wk/KILL) is on.
//
// Sources (GET only, no login, User-Agent "Watchkeeper", 15 s timeout each, at most 15 requests a run, one run a day):
//   - Open VSX search (the gallery in Antigravity's product.json; the Visual Studio Marketplace is never queried: its
//     terms limit it to Microsoft's own products), 4 queries sorted by downloads;
//   - GitHub's search API, 9 topic queries (repos created in the last year, pushed in the last 30 days, sorted by stars);
//   - the official MCP registry, 1 request (servers updated in the last 7 days), used only to mark GitHub finds.
// Ranking: log-scaled popularity + growth per day (from daily snapshots in ~/.wk/radar/snapshots, 7 days) + freshness +
// keyword relevance + licence; archived or deprecated items are dropped. "Breakout": popularity and growth both high.
// Left out: Antigravity's installed extensions, Claude Code's installed plugins, tools Watchkeeper ships or uses, and
// anything dismissed. Offline: a source that fails keeps its last finds; if all fail, radar.json keeps the last result.
// A new breakout may push one phone notice a week (push-lib's sender, only when phone reminders are on).
// Test seams: WK_RADAR_FIXTURES (a folder with map.json: URL substring -> fixture file; "offline" fails every request),
// WK_RADAR_NOW (an ISO time), WK_ANTIGRAVITY_PRODUCT (a product.json path), WK_LAUNCHCTL, WK_LAUNCH_AGENTS.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gates, homeWk, killOn } from './lib.mjs';
import { installLaunchAgent, removeLaunchAgent, skillSyncPlist, runGrouped } from './wk-skill-sync.mjs';
import { findNode } from './wk-ask-claude.mjs';

export const RADAR_LABEL = 'com.nexodyne.watchkeeper-radar';
const SELF = fileURLToPath(import.meta.url);
const DAY_MS = 86400 * 1000;
export const RADAR_DEFAULTS = Object.freeze({
  skipHours: 20, maxFinds: 10, minExtensions: 3, maxRequests: 15, timeoutMs: 15000, snapshotDays: 14, growthDays: 7, newDays: 7,
  pushEveryDays: 7, ghMinStars: 20, ghCreatedDays: 365, ghPushedDays: 30,
  breakout: { github: { pop: 1000, perDay: 50 }, openvsx: { pop: 100000, perDay: 2000 } },
});
export const GH_TOPICS = ['mcp-server', 'claude-code', 'claude-code-plugin', 'agent-skills', 'antigravity', 'gemini-cli', 'code-graph', 'knowledge-graph', 'context-engineering'];
export const OVSX_QUERIES = ['mcp', 'agent', 'context', 'knowledge graph'];
export const KEYWORDS = ['token', 'context', 'graph', 'memory', 'review', 'test', 'lint', 'search', 'cache', 'index', 'codebase',
  'refactor', 'debug', 'compress', 'summar', 'retriev', 'semantic', 'efficien', 'quality', 'security', 'docs', 'profil'];
// Tools Watchkeeper already ships or uses (lower case; ids, repo names or extension ids).
export const KNOWN = ['graphify', 'safishamsi/graphify', 'watchkeeper', 'anthropics/claude-code', 'anthropic.claude-code', 'claude-code',
  'google-gemini/gemini-cli', 'gemini-cli', 'google.geminicodeassist', 'modelcontextprotocol/servers', 'modelcontextprotocol/registry'];
export const ID_RE = /^(gh:[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}|ovsx:[A-Za-z0-9_-][A-Za-z0-9_.-]{0,200})$/;

const nowOf = (env, now) => now || (env.WK_RADAR_NOW ? new Date(env.WK_RADAR_NOW) : new Date());
const wkOf = env => path.resolve(env.WK_HOME || homeWk());
const homeOf = env => env.HOME || os.homedir();
export const radarFiles = (env = process.env) => {
  const wk = wkOf(env), dir = path.join(wk, 'radar');
  return { wk, dir, out: path.join(wk, 'radar.json'), log: path.join(wk, 'radar.log'), paused: path.join(wk, 'radar.paused'),
    lock: path.join(dir, 'run.lock'), seen: path.join(dir, 'seen.json'), dismissed: path.join(dir, 'dismissed.json'),
    push: path.join(dir, 'push.json'), snaps: path.join(dir, 'snapshots'), launchdLog: path.join(wk, 'radar-launchd.log') };
};
const readJson = (f, fb) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fb; } };
function writeJson(f, data) {
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, f);
}
const dayOf = d => new Date(d).toISOString().slice(0, 10);
const daysBetween = (a, b) => (new Date(b) - new Date(a)) / DAY_MS;
const clip = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
const fmtNum = n => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(Math.round(n)));
function log(env, text, now) {
  const f = radarFiles(env).log;
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  const lines = (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean) : []).slice(-199);
  lines.push(`${nowOf(env, now).toISOString()} ${text}`);
  fs.writeFileSync(f, lines.join('\n') + '\n', { mode: 0o600 });
}
function stopSwitchOn() {
  try { return killOn(gates({ allowMismatch: true })); } catch { return fs.existsSync(path.join(homeWk(), 'KILL')); }
}

// ------------------------------------------------------------------ fetching (GET only, budgeted)
// The default fetch: global fetch with the fixed headers and timeout, or fixtures when WK_RADAR_FIXTURES is set.
export function makeFetch(env = process.env) {
  const fx = env.WK_RADAR_FIXTURES;
  if (fx) {
    return async url => {
      if (fx === 'offline') throw new Error('offline (fixtures)');
      const map = readJson(path.join(fx, 'map.json'), {});
      const key = Object.keys(map).find(k => url.includes(k));
      if (!key) throw new Error('no fixture');
      return JSON.parse(fs.readFileSync(path.join(fx, map[key]), 'utf8'));
    };
  }
  return async url => {
    const accept = url.startsWith('https://api.github.com/') ? 'application/vnd.github+json' : 'application/json';
    // P2-306 review: no redirects (the two APIs answer directly) and at most MAX_RESPONSE_BYTES read from any answer
    const res = await fetch(url, { method: 'GET', redirect: 'error', headers: { 'User-Agent': 'Watchkeeper', Accept: accept }, signal: AbortSignal.timeout(RADAR_DEFAULTS.timeoutMs) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return readCapped(res, MAX_RESPONSE_BYTES);
  };
}
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export async function readCapped(res, max) {
  if (Number(res.headers?.get?.('content-length') || 0) > max) throw new Error(`answer over ${max} bytes`);
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) { await reader.cancel().catch(() => {}); throw new Error(`answer over ${max} bytes`); }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
// A find's name in the one status line a model reads (/wk status): letters, digits and a few signs only, short.
export const safeName = s => clip(String(s || '').replace(/[^\p{L}\p{N} ._\-/@:+]/gu, ''), 60);
function budgeted(fetchJson, max) {
  const b = { used: 0, get: async url => { if (b.used >= max) throw new Error('request budget used up'); b.used++; return fetchJson(url); } };
  return b;
}

// ------------------------------------------------------------------ what Antigravity uses and what is installed
const PRODUCT_PATHS = home => ['/Applications/Antigravity IDE.app', '/Applications/Antigravity.app', path.join(home, 'Applications/Antigravity IDE.app'), path.join(home, 'Applications/Antigravity.app')]
  .map(a => path.join(a, 'Contents/Resources/app/product.json'));
// Read-only. Returns { gallery: host, serviceUrl, kind: 'openvsx'|'vsmarketplace'|'other', dataFolder, product }.
export function readGallery(env = process.env) {
  const home = homeOf(env);
  const files = env.WK_ANTIGRAVITY_PRODUCT ? [env.WK_ANTIGRAVITY_PRODUCT] : PRODUCT_PATHS(home);
  for (const f of files) {
    const p = readJson(f, null);
    if (!p) continue;
    const serviceUrl = String(p.extensionsGallery?.serviceUrl || '');
    let host = ''; try { host = new URL(serviceUrl).host; } catch { /* missing */ }
    const kind = !host || host === 'open-vsx.org' ? 'openvsx' : /marketplace\.visualstudio\.com$/.test(host) ? 'vsmarketplace' : 'other';
    return { gallery: host || 'open-vsx.org (product.json names none)', serviceUrl, kind, dataFolder: p.dataFolderName || '.antigravity-ide', product: f };
  }
  return { gallery: 'open-vsx.org (Antigravity not found; default)', serviceUrl: '', kind: 'openvsx', dataFolder: '.antigravity-ide', product: null };
}
// Ids to leave out: Antigravity's installed extensions, Claude Code's plugins, Watchkeeper's own tools.
export function installedIds(env = process.env, dataFolder = '.antigravity-ide') {
  const home = homeOf(env), out = new Set(KNOWN);
  for (const d of new Set([dataFolder, '.antigravity-ide', '.antigravity'])) {
    const list = readJson(path.join(home, d, 'extensions', 'extensions.json'), []);
    if (Array.isArray(list)) for (const e of list) { const id = e?.identifier?.id; if (typeof id === 'string') out.add(id.toLowerCase()); }
  }
  const plugins = readJson(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), {});
  for (const k of Object.keys(plugins?.plugins || {})) out.add(k.split('@')[0].toLowerCase());
  return out;
}
export function isExcluded(item, exclude, dismissed = {}) {
  if (dismissed[item.id]) return true;
  const bare = item.id.replace(/^(gh|ovsx):/, '').toLowerCase();
  const short = bare.includes('/') ? bare.split('/')[1] : bare.split('.').slice(1).join('.');
  return exclude.has(bare) || exclude.has(short);
}

// ------------------------------------------------------------------ parsing
export function parseOpenVsx(json) {
  const list = Array.isArray(json?.extensions) ? json.extensions : [];
  return list.filter(e => e && typeof e.namespace === 'string' && typeof e.name === 'string').map(e => ({
    id: `ovsx:${e.namespace}.${e.name}`, source: 'openvsx', name: clip(e.displayName || e.name, 80), description: clip(e.description, 160),
    link: `https://open-vsx.org/extension/${encodeURIComponent(e.namespace)}/${encodeURIComponent(e.name)}`,
    pop: Number(e.downloadCount) || 0, updatedAt: e.timestamp || null, createdAt: null, licence: !!e.license, verified: !!e.verified,
    archived: !!e.deprecated, topics: [],
  }));
}
export function parseGithub(json) {
  const list = Array.isArray(json?.items) ? json.items : [];
  return list.filter(r => r && typeof r.full_name === 'string').map(r => ({
    id: `gh:${r.full_name}`, source: 'github', name: clip(r.full_name, 80), description: clip(r.description, 160),
    link: String(r.html_url || `https://github.com/${r.full_name}`), pop: Number(r.stargazers_count) || 0,
    updatedAt: r.pushed_at || null, createdAt: r.created_at || null,
    licence: !!(r.license && (r.license.spdx_id || r.license.key) && r.license.spdx_id !== 'NOASSERTION'),
    archived: !!r.archived || !!r.disabled, topics: Array.isArray(r.topics) ? r.topics.slice(0, 20).map(String) : [],
  }));
}
// The registry has no popularity numbers; it only marks GitHub repos that are listed MCP servers.
export function parseRegistry(json) {
  const out = new Set();
  for (const s of Array.isArray(json?.servers) ? json.servers : []) {
    const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(String(s?.server?.repository?.url || ''));
    if (m) out.add(`gh:${m[1]}`.toLowerCase());
  }
  return out;
}

// ------------------------------------------------------------------ snapshots and growth
export function readSnapshots(env = process.env) {
  const dir = radarFiles(env).snaps, out = {};
  let names = []; try { names = fs.readdirSync(dir); } catch { /* none yet */ }
  for (const n of names) { const m = /^(\d{4}-\d{2}-\d{2})\.json$/.exec(n); if (m) out[m[1]] = readJson(path.join(dir, n), {}); }
  return out;
}
export function writeSnapshot(env, now, pops) {
  const dir = radarFiles(env).snaps, day = dayOf(now), f = path.join(dir, `${day}.json`);
  writeJson(f, { ...readJson(f, {}), ...pops });
  for (const n of fs.readdirSync(dir)) {
    const m = /^(\d{4}-\d{2}-\d{2})\.json$/.exec(n);
    if (m && daysBetween(m[1], day) > RADAR_DEFAULTS.snapshotDays) fs.renameSync(path.join(dir, n), path.join(dir, `.${n}.old`)), fs.rmSync(path.join(dir, `.${n}.old`));
  }
}
// Growth per day from the oldest snapshot within 7 days; without one, GitHub repos fall back to stars / age (estimated).
export function growthOf(item, snaps, now) {
  const today = dayOf(now);
  const days = Object.keys(snaps).filter(d => d < today && daysBetween(d, today) <= RADAR_DEFAULTS.growthDays && Number.isFinite(snaps[d]?.[item.id])).sort();
  if (days.length) {
    const span = daysBetween(days[0], today);
    return { perDay: Math.max(0, (item.pop - snaps[days[0]][item.id]) / span), measured: true, days: Math.round(span) };
  }
  if (item.source === 'github' && item.createdAt) {
    return { perDay: item.pop / Math.max(1, daysBetween(item.createdAt, now)), measured: false, days: 0 };
  }
  return { perDay: 0, measured: false, days: 0 };
}

// ------------------------------------------------------------------ ranking (no model)
export function keywordHits(item) {
  const text = `${item.name} ${item.description} ${item.topics.join(' ')}`.toLowerCase();
  return KEYWORDS.filter(k => new RegExp(`\\b${k}`).test(text));
}
export function scoreItem(item, { snaps = {}, now = new Date(), registry = new Set() } = {}) {
  if (item.archived) return null;
  const hits = keywordHits(item);
  if (!hits.length) return null;
  const g = growthOf(item, snaps, now);
  const pop = item.source === 'github' ? Math.log10(1 + item.pop) : Math.log10(1 + item.pop / 50);
  const growth = Math.log10(1 + g.perDay) * 1.5 * (g.measured ? 1 : 0.5);
  const updatedDays = item.updatedAt ? daysBetween(item.updatedAt, now) : Infinity;
  const createdDays = item.createdAt ? daysBetween(item.createdAt, now) : Infinity;
  const fresh = (updatedDays <= 7 ? 1 : updatedDays <= 30 ? 0.5 : 0) + (createdDays <= 90 ? 0.5 : 0);
  const relevance = Math.min(3, hits.length) * 0.7;
  const inRegistry = registry.has(item.id.toLowerCase());
  const score = pop + growth + fresh + relevance + (item.licence ? 0.3 : 0) + (inRegistry ? 0.3 : 0);
  const b = RADAR_DEFAULTS.breakout[item.source] || { pop: Infinity, perDay: Infinity };
  const breakout = item.pop >= b.pop && g.perDay >= b.perDay && (g.measured || createdDays <= 60);
  const unit = item.source === 'github' ? 'stars' : 'downloads';
  const why = [`${fmtNum(item.pop)} ${unit}`, `+${fmtNum(g.perDay)}/day (${g.measured ? `${g.days}-day` : 'estimated'})`,
    Number.isFinite(updatedDays) ? `updated ${Math.max(0, Math.round(updatedDays))}d ago` : null,
    `matches: ${hits.slice(0, 4).join(', ')}`, item.licence ? 'licensed' : null, inRegistry ? 'in the MCP registry' : null,
    `score ${score.toFixed(2)}`].filter(Boolean).join(', ');
  return { ...item, score: Math.round(score * 100) / 100, breakout, why,
    numbers: { pop: item.pop, perDay: Math.round(g.perDay * 10) / 10, growthMeasured: g.measured, updatedDays: Number.isFinite(updatedDays) ? Math.round(updatedDays) : null, keywords: hits } };
}
export function rank(items, opts = {}, { exclude = new Set(), dismissed = {} } = {}) {
  const byId = new Map();
  for (const it of items) { const p = byId.get(it.id); byId.set(it.id, p ? { ...p, topics: [...new Set([...p.topics, ...it.topics])] } : it); }
  return [...byId.values()].filter(it => !isExcluded(it, exclude, dismissed)).map(it => scoreItem(it, opts)).filter(Boolean)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}
// The owner asked for Antigravity extensions first of all: keep at least minExtensions Open VSX finds in the list
// (the best ones, in place of the lowest GitHub finds) when there are that many; the order stays by score.
export function pickTop(ranked, max = RADAR_DEFAULTS.maxFinds, minExt = RADAR_DEFAULTS.minExtensions) {
  const top = ranked.slice(0, max);
  const isExt = f => f.source === 'openvsx';
  const missing = Math.min(minExt, ranked.filter(isExt).length) - top.filter(isExt).length;
  if (missing <= 0) return top;
  const add = ranked.slice(max).filter(isExt).slice(0, missing);
  const drop = new Set(top.filter(f => !isExt(f)).slice(-add.length).map(f => f.id));
  return [...top.filter(f => !drop.has(f.id)), ...add].sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}

// ------------------------------------------------------------------ the run
const isoDaysAgo = (now, d) => new Date(now - d * DAY_MS).toISOString().slice(0, 10);
export function sourceUrls(now, gallery) {
  const urls = [];
  if (gallery.kind === 'openvsx') for (const q of OVSX_QUERIES) urls.push({ source: 'openvsx', url: `https://open-vsx.org/api/-/search?query=${encodeURIComponent(q)}&sortBy=downloadCount&sortOrder=desc&size=20` });
  for (const t of GH_TOPICS) {
    const q = `topic:${t} pushed:>${isoDaysAgo(now, RADAR_DEFAULTS.ghPushedDays)} created:>${isoDaysAgo(now, RADAR_DEFAULTS.ghCreatedDays)} stars:>=${RADAR_DEFAULTS.ghMinStars}`;
    urls.push({ source: 'github', url: `https://api.github.com/search/repositories?q=${encodeURIComponent(q).replace(/%20/g, '+')}&sort=stars&order=desc&per_page=20` });
  }
  urls.push({ source: 'mcp', url: `https://registry.modelcontextprotocol.io/v0/servers?limit=100&version=latest&updated_since=${encodeURIComponent(new Date(now - 7 * DAY_MS).toISOString())}` });
  return urls.slice(0, RADAR_DEFAULTS.maxRequests);
}

function takeLock(env, now) {
  const f = radarFiles(env).lock;
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  try { if (now - fs.statSync(f).mtimeMs > 10 * 60 * 1000) fs.rmSync(f); } catch { /* none */ }
  try { fs.writeFileSync(f, String(process.pid), { flag: 'wx' }); return () => { try { fs.rmSync(f); } catch { /* gone */ } }; } catch { return null; }
}

export async function runRadar({ force = false, daily = false, env = process.env, now, fetchJson, send } = {}) {
  now = nowOf(env, now);
  const F = radarFiles(env);
  if (stopSwitchOn()) return { ok: false, code: 3, killed: true, reason: 'kill_switch', message: 'Radar stopped: the Stop switch (~/.wk/KILL) is on. Nothing was changed.' };
  if (!force && fs.existsSync(F.paused)) return { ok: true, code: 0, paused: true, skipped: true, message: 'Radar paused (~/.wk/radar.paused); the daily run did nothing. "wk-radar resume" undoes it.' };
  const prev = readJson(F.out, null);
  if (!force && prev?.lastGoodAt && now - new Date(prev.lastGoodAt) < RADAR_DEFAULTS.skipHours * 3600 * 1000) {
    return { ok: true, code: 0, skipped: true, lastGoodAt: prev.lastGoodAt, finds: prev.finds?.length || 0, message: `Radar: already ran at ${prev.lastGoodAt}; nothing to do.` };
  }
  const release = takeLock(env, +now);
  if (!release) return { ok: true, code: 0, skipped: true, message: 'Radar: another run is in progress.' };
  try {
    const gallery = readGallery(env);
    const b = budgeted(fetchJson || makeFetch(env), RADAR_DEFAULTS.maxRequests);
    const sources = { openvsx: { ok: 0, failed: 0, items: 0 }, github: { ok: 0, failed: 0, items: 0 }, mcp: { ok: 0, failed: 0, items: 0 } };
    if (gallery.kind !== 'openvsx') sources.openvsx.note = `gallery ${gallery.gallery} not queried (${gallery.kind === 'vsmarketplace' ? 'its terms limit it to Microsoft products' : 'unknown API'})`;
    const items = []; let registry = new Set(); const errors = [];
    for (const { source, url } of sourceUrls(now, gallery)) {
      try {
        const json = await b.get(url);
        const got = source === 'openvsx' ? parseOpenVsx(json) : source === 'github' ? parseGithub(json) : null;
        if (got) { items.push(...got); sources[source].items += got.length; } else { registry = parseRegistry(json); sources.mcp.items = registry.size; }
        sources[source].ok++;
      } catch (e) { sources[source].failed++; errors.push(`${source}: ${clip(e.message, 80)}`); }
    }
    const anyOk = Object.values(sources).some(s => s.ok > 0);
    const ranAt = now.toISOString();
    if (!anyOk) {
      const keep = { ...(prev || { version: 1, finds: [] }), ranAt, ok: false, offline: true, gallery: gallery.gallery, sources, requests: b.used };
      writeJson(F.out, keep);
      log(env, `run offline: ${b.used} requests, all failed (${errors.slice(0, 2).join('; ')}); kept ${keep.finds?.length || 0} finds`, now);
      return { ok: false, code: 1, offline: true, finds: keep.finds?.length || 0, requests: b.used, message: 'Radar: offline; the last result was kept.' };
    }
    const snaps = readSnapshots(env);
    const dismissed = readJson(F.dismissed, {});
    const exclude = installedIds(env, gallery.dataFolder);
    let ranked = rank(items, { snaps, now, registry }, { exclude, dismissed });
    // A source that failed completely keeps its last finds (scores as they were).
    const failedSources = Object.entries(sources).filter(([k, s]) => k !== 'mcp' && s.ok === 0 && (k !== 'openvsx' || gallery.kind === 'openvsx')).map(([k]) => k);
    if (failedSources.length && prev?.finds) {
      const have = new Set(ranked.map(r => r.id));
      ranked = [...ranked, ...prev.finds.filter(f => failedSources.includes(f.source) && !have.has(f.id) && !isExcluded(f, exclude, dismissed))]
        .sort((a, b2) => b2.score - a.score || a.id.localeCompare(b2.id));
    }
    const pops = {}; for (const it of items) pops[it.id] = it.pop;
    writeSnapshot(env, now, pops);
    const seen = readJson(F.seen, {});
    const finds = pickTop(ranked).map(f => {
      if (!seen[f.id]) seen[f.id] = dayOf(now);
      return { id: f.id, source: f.source, name: f.name, description: f.description, why: f.why, link: f.link, firstSeen: seen[f.id], breakout: f.breakout, score: f.score, numbers: f.numbers };
    });
    writeJson(F.seen, seen);
    const out = { version: 1, ranAt, lastGoodAt: ranAt, ok: true, gallery: gallery.gallery, requests: b.used, sources, finds };
    writeJson(F.out, out);
    const push = await maybePush(finds, { env, now, send });
    log(env, `run ok: ${finds.length} finds from ${items.length} items, ${b.used} requests${errors.length ? `, ${errors.length} failed` : ''}${push.sent ? `, pushed ${push.id}` : ''}`, now);
    return { ok: true, code: 0, ranAt, requests: b.used, sources, finds, pushed: push.sent ? push.id : null, gallery: gallery.gallery };
  } finally { release(); }
}

// At most one phone notice a week, only for a breakout not pushed before, only when phone reminders are on.
async function maybePush(finds, { env, now, send }) {
  const F = radarFiles(env);
  const state = readJson(F.push, { lastAt: null, ids: [] });
  const b = finds.find(f => f.breakout && !(state.ids || []).includes(f.id));
  if (!b) return { sent: false };
  if (state.lastAt && now - new Date(state.lastAt) < RADAR_DEFAULTS.pushEveryDays * DAY_MS) return { sent: false, reason: 'weekly limit' };
  const msg = { title: 'Watchkeeper radar', body: clip(`${b.name} is taking off (${b.why.split(', ').slice(0, 2).join(', ')}). See the W panel's Radar list.`, 160), tag: 'wk-radar' };
  try {
    if (!send) {
      if (env.WK_RADAR_FIXTURES) return { sent: false, reason: 'fixtures' };
      const { readJsonFile, FILES, readRemote } = await import('./remote-lib.mjs');
      const { sendAll, pushSummary } = await import('./push-lib.mjs');
      if (readJsonFile(FILES.remote(), {})?.reminders?.on === false || !pushSummary().on) return { sent: false, reason: 'phone reminders off' };
      send = m => sendAll(m, { subject: readRemote().origin || undefined });
    }
    await send(msg);
    writeJson(F.push, { lastAt: now.toISOString(), ids: [...(state.ids || []), b.id].slice(-50) });
    return { sent: true, id: b.id };
  } catch (e) { log(env, `push failed: ${clip(e.message, 80)}`, now); return { sent: false, reason: 'error' }; }
}

// ------------------------------------------------------------------ status, list, dismiss
export function readRadarStatus({ env = process.env, now } = {}) {
  now = nowOf(env, now);
  const F = radarFiles(env), r = readJson(F.out, null), dismissed = readJson(F.dismissed, {});
  const dir = path.resolve(env.WK_LAUNCH_AGENTS || path.join(homeOf(env), 'Library', 'LaunchAgents'));
  const finds = (r?.finds || []).filter(f => !dismissed[f.id]);
  const fresh = finds.filter(f => f.firstSeen && daysBetween(f.firstSeen, dayOf(now)) < RADAR_DEFAULTS.newDays);
  const paused = fs.existsSync(F.paused);
  const line = !r ? `Radar: not run yet${paused ? ' (paused)' : ''}`
    : !r.lastGoodAt && !finds.length ? `Radar: offline, no finds yet${paused ? ' (paused)' : ''}`
    : `Radar: ${fresh.length} new finds${finds.length ? ` (top: ${safeName(finds[0].name)})` : ''}${r.ok === false ? ' (offline; last result)' : ''}${paused ? ' (paused)' : ''}`;
  return { line, installed: fs.existsSync(path.join(dir, `${RADAR_LABEL}.plist`)), paused, ranAt: r?.ranAt || null, lastGoodAt: r?.lastGoodAt || null,
    ok: r ? r.ok !== false : null, gallery: r?.gallery || null, count: finds.length, newCount: fresh.length, top: finds[0]?.name || null,
    breakouts: finds.filter(f => f.breakout).length, finds: finds.map(f => ({ ...f, isNew: fresh.includes(f) })) };
}
export function dismissFind(id, { env = process.env, now } = {}) {
  now = nowOf(env, now);
  if (typeof id !== 'string' || !ID_RE.test(id)) return { ok: false, code: 2, message: 'usage: wk-radar dismiss <id> (gh:owner/repo or ovsx:namespace.name)' };
  const F = radarFiles(env);
  const d = readJson(F.dismissed, {}); d[id] = now.toISOString(); writeJson(F.dismissed, d);
  const r = readJson(F.out, null);
  if (r?.finds) { r.finds = r.finds.filter(f => f.id !== id); writeJson(F.out, r); }
  log(env, `dismissed ${id}`, now);
  return { ok: true, code: 0, id, message: `Dismissed ${id}; the radar will not show it again.` };
}

// ------------------------------------------------------------------ launchd, pause, setup
export function installRadar({ env = process.env, now } = {}) {
  now = nowOf(env, now);
  const F = radarFiles(env);
  if (fs.existsSync(F.paused)) return { ok: false, code: 1, state: 'paused', message: 'wk-radar: the radar is paused, so the daily job was not installed. Nothing was changed. Run "wk-radar resume" first.' };
  if (process.platform !== 'darwin' && !env.WK_LAUNCH_AGENTS) return { ok: false, code: 2, state: 'unsupported-os', message: `The radar's launchd job is macOS-only; run "node ${SELF} run --daily" from cron.` };
  const r = installLaunchAgent({ label: RADAR_LABEL, script: SELF, args: ['run', '--daily'], every: 86400, logFile: F.launchdLog, env, now });
  return r.ok ? r : { ...r, message: `wk-radar: ${r.message}` };
}
export function uninstallRadar({ env = process.env, now } = {}) {
  const r = removeLaunchAgent({ label: RADAR_LABEL, env, now: nowOf(env, now) });
  return { ...r, message: r.state === 'absent' ? 'The radar job was not installed.' : `Radar job off (plist backed up to ${r.backup}).` };
}
export function pauseRadar({ env = process.env, now } = {}) {
  now = nowOf(env, now);
  const F = radarFiles(env);
  if (fs.existsSync(F.paused)) return { ok: true, code: 0, changed: false, message: 'The radar was already paused.' };
  writeJson(F.paused, { on: dayOf(now), at: now.toISOString() });
  return { ok: true, code: 0, changed: true, message: 'Radar paused: the daily run does nothing until "wk-radar resume".' };
}
export function resumeRadar({ env = process.env, now } = {}) {
  now = nowOf(env, now);
  const F = radarFiles(env);
  if (!fs.existsSync(F.paused)) return { ok: true, code: 0, changed: false, message: 'The radar was not paused.' };
  const backup = path.join(F.wk, 'backups', `radar.paused-${now.toISOString().replace(/[:.]/g, '-')}`);
  fs.mkdirSync(path.dirname(backup), { recursive: true, mode: 0o700 });
  fs.renameSync(F.paused, backup);
  return { ok: true, code: 0, changed: true, backup, message: `Radar resumed (the pause record moved to ${backup}).` };
}

// Switches the radar on, idempotently: installs the daily launchd job unless the same job is already loaded.
// Returns { ok, code, changed: [{ what, undo }], message }; an existing pause is reported and left alone.
export function setupRadar({ env = process.env, now } = {}) {
  now = nowOf(env, now);
  const F = radarFiles(env);
  if (fs.existsSync(F.paused)) return { ok: true, code: 0, paused: true, changed: [], message: 'Radar paused by the owner; left off. "wk-radar resume" then "wk-radar install" switch it on.' };
  if (process.platform !== 'darwin' && !env.WK_LAUNCH_AGENTS) return { ok: true, code: 0, changed: [], unsupported: true, message: 'Radar: launchd is macOS-only; nothing changed.' };
  const dir = path.resolve(env.WK_LAUNCH_AGENTS || path.join(homeOf(env), 'Library', 'LaunchAgents'));
  const plist = path.join(dir, `${RADAR_LABEL}.plist`);
  const body = skillSyncPlist({ node: findNode(), script: SELF, every: 86400, logFile: F.launchdLog, label: RADAR_LABEL, args: ['run', '--daily'] });
  if (fs.existsSync(plist) && fs.readFileSync(plist, 'utf8') === body) {
    const p = runGrouped(env.WK_LAUNCHCTL || '/bin/launchctl', ['print', `gui/${process.getuid()}/${RADAR_LABEL}`], { timeoutMs: 15000 });
    if (p.status === 0) return { ok: true, code: 0, changed: [], message: 'Radar already on.' };
  }
  const r = installRadar({ env, now });
  if (!r.ok) return { ...r, changed: [] };
  const changed = [{ what: `launchd job ${RADAR_LABEL} (daily and at login): ${plist}`, undo: `node ${SELF} uninstall` }];
  if (r.backup) changed.push({ what: `the previous plist was backed up to ${r.backup}`, undo: `cp '${r.backup}' '${plist}'` });
  return { ok: true, code: 0, changed, message: 'Radar on: once a day and at login.' };
}

// ------------------------------------------------------------------ CLI
function parseArgs(argv) {
  if (argv.includes('--help') || argv.includes('-h')) return { cmd: 'help' };
  const o = { cmd: argv[0] || 'status', force: false, daily: false, json: false };
  if (!['run', 'status', 'list', 'dismiss', 'install', 'uninstall', 'pause', 'resume', 'setup'].includes(o.cmd)) throw new Error(`unknown command ${clip(o.cmd, 40)}`);
  for (const x of argv.slice(1)) {
    if (x === '--force' && o.cmd === 'run') o.force = true;
    else if (x === '--daily' && o.cmd === 'run') o.daily = true;
    else if (x === '--json') o.json = true;
    else if (o.cmd === 'dismiss' && !x.startsWith('-') && !o.id) o.id = x;
    else throw new Error(`unknown option ${clip(x, 40)}`);
  }
  if (o.cmd === 'dismiss' && !o.id) throw new Error('dismiss needs an id');
  return o;
}
const USAGE = 'usage: wk-radar run [--force] [--daily] [--json] | status [--json] | list [--json] | dismiss <id> | install | uninstall | pause | resume | setup';

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(SELF);
if (isMain) {
  let o;
  try { o = parseArgs(process.argv.slice(2)); } catch (e) { console.error(`wk-radar: ${e.message}\n${USAGE}`); process.exit(2); }
  const out = (r, text) => { if (o.json) console.log(JSON.stringify(r, null, 2)); else (r.ok === false ? console.error : console.log)(text ?? r.message); process.exitCode = r.code ?? (r.ok === false ? 1 : 0); };
  try {
    if (o.cmd === 'help') { console.log(USAGE); }
    else if (o.cmd === 'run') {
      const r = await runRadar({ force: o.force, daily: o.daily });
      out(r, r.message || `Radar: ${r.finds.length} finds (${r.requests} requests)${r.finds[0] ? `; top: ${r.finds[0].name}` : ''}.`);
    } else if (o.cmd === 'status') { const s = readRadarStatus(); out({ ...s, ok: true, code: 0 }, `${s.line}${s.installed ? '' : ' · daily job not installed'}`); }
    else if (o.cmd === 'list') {
      const s = readRadarStatus();
      out({ ok: true, code: 0, finds: s.finds }, s.finds.length ? s.finds.map((f, i) => `${i + 1}. ${f.breakout ? '[breakout] ' : ''}${f.isNew ? '[new] ' : ''}${f.name} (${f.id})\n   ${f.description}\n   ${f.why}\n   ${f.link}`).join('\n') : s.line);
    } else if (o.cmd === 'dismiss') out(dismissFind(o.id));
    else if (o.cmd === 'install') { const r = installRadar(); out(r, r.ok ? `Radar on: once a day and at login (${r.plist}).` : r.message); }
    else if (o.cmd === 'uninstall') out(uninstallRadar());
    else if (o.cmd === 'pause') out(pauseRadar());
    else if (o.cmd === 'resume') out(resumeRadar());
    else if (o.cmd === 'setup') out(setupRadar());
  } catch (e) { console.error(`wk-radar: ${clip(e.message, 200)}`); process.exitCode = 1; }
}
