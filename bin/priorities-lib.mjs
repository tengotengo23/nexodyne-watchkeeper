// P2-295 D8: which top-level folders of a repository deserve the work now. Local signals only, read-only git commands.
// Score (documented, not magic): weighted minutes + files changed in 10 days + half the files changed in 30 days, each file
// count taken as 60 at most, so one mass change (a rename, a rebuild) never outvotes time worked.
// A work session = commits less than 30 minutes apart. Its minutes = the span from first to last commit plus 15 for the
// work before the first commit. Every folder the session touched gets the whole session. A session that began in the
// last 7 days counts 3x. The hours shown are an estimate from commit times, not a time sheet: the words say "about".
// Folders worked on in the last 7 days always stand before the ones that were not, the most time this week first.
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { wkHome, writeFile, readJSON } from './gemini-lib.mjs';

export const LEFT_OUT = new Set(['worklog', 'graphify-out', 'node_modules', '.git', 'orchestration']);
// Folders that are no project: the names above, and every hidden folder (.github, .vscode, .claude: tool settings)
export const leftOut = f => LEFT_OUT.has(f) || String(f).startsWith('.');
export const SESSION_GAP = 30 * 60, LEAD_IN = 15, QUIET_DAYS = 21, FILE_CAP = 60;
export const MODES = ['place', 'park', 'auto'];
const DAY = 86400;
export const overruleFile = () => path.join(wkHome(), 'priorities.json');

function gitOut(repo, args) {
  const r = spawnSync('git', ['-c', 'core.quotepath=off', '-C', repo, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
}
export const repoRoot = dir => { const o = gitOut(path.resolve(dir), ['rev-parse', '--show-toplevel']); return o ? o.trim() : null; };

// Parse `git log --format=@@%ct --name-only` into commits [{t, folders:Set, files:Set}], oldest first.
export function parseLog(text) {
  const commits = []; let cur = null;
  for (const line of String(text).split('\n')) {
    const m = /^@@(\d{9,11})$/.exec(line);
    if (m) { cur = { t: +m[1], files: new Set(), folders: new Set() }; commits.push(cur); continue; }
    if (!cur || !line.trim()) continue;
    const i = line.indexOf('/');
    if (i <= 0) continue;                       // a plain file in the root
    const top = line.slice(0, i);
    if (leftOut(top)) continue;
    cur.files.add(line); cur.folders.add(top);
  }
  return commits.sort((a, b) => a.t - b.t);
}
export function sessions(commits) {
  const out = []; let cur = null;
  for (const c of commits) {
    if (cur && c.t - cur.end < SESSION_GAP) { cur.end = c.t; for (const f of c.folders) cur.folders.add(f); }
    else { cur = { start: c.t, end: c.t, folders: new Set(c.folders) }; out.push(cur); }
  }
  return out.map(s => ({ ...s, minutes: (s.end - s.start) / 60 + LEAD_IN }));
}

export function signals(commits, nowSec) {
  const by = {};
  const get = f => (by[f] ||= { min7: 0, min30: 0, weighted: 0, files10: new Set(), files30: new Set(), last: 0 });
  for (const s of sessions(commits)) {
    const recent = s.start >= nowSec - 7 * DAY;
    for (const f of s.folders) { const g = get(f); g.min30 += s.minutes; if (recent) g.min7 += s.minutes; g.weighted += s.minutes * (recent ? 3 : 1); }
  }
  for (const c of commits) for (const f of c.files) {
    const g = get(f.slice(0, f.indexOf('/')));
    g.files30.add(f); if (c.t >= nowSec - 10 * DAY) g.files10.add(f);
    g.last = Math.max(g.last, c.t);
  }
  return by;
}
const hours = m => { const h = m / 60; return h >= 10 ? String(Math.round(h)) : String(Math.round(h * 10) / 10).replace(/\.0$/, ''); };
const reasonOf = (g, quiet) => {
  const f = n => `${n} file${n === 1 ? '' : 's'} changed`;
  if (g.min30 === 0 && g.files30.size === 0) return quiet ? 'no commit for 21 days' : 'no work in 30 days';
  if (g.min7 > 0) return `about ${hours(g.min7)} h in 7 days, ${f(g.files10.size)}`;
  return `no work in 7 days; about ${hours(g.min30)} h in 30 days, ${f(g.files30.size)} in 30 days`;
};

export function readOverrules() { const j = readJSON(overruleFile(), null); return j && typeof j === 'object' && j.repos ? j : { version: 1, repos: {} }; }
export function setOverrule(repo, folder, mode) {
  if (!MODES.includes(mode)) throw new Error(`mode must be one of ${MODES.join(', ')}`);
  if (!/^[^/\\\0]{1,200}$/.test(folder) || folder === '.' || folder === '..') throw new Error('folder must be one top-level folder name');
  const j = readOverrules(); const r = (j.repos[repo] ||= {});
  if (mode === 'auto') delete r[folder]; else r[folder] = mode;
  if (!Object.keys(r).length) delete j.repos[repo];
  writeFile(overruleFile(), JSON.stringify(j, null, 2) + '\n');
  return j;
}

export function topFolders(repo) {
  const o = gitOut(repo, ['ls-tree', '-d', '--name-only', 'HEAD']);
  return (o ? o.split('\n').filter(Boolean) : []).filter(f => !leftOut(f));
}
// P2-305 R4: the four groups of the ranking as one number: 0 places you set, 1 worked on in the last 7 days, 2 the rest, 3 parked.
export const tierOf = r => (r.setBy === 'place' ? 0 : r.setBy === 'park' ? 3 : r.minutes7 > 0 ? 1 : 2);
// The ranking. Order: places you set, then folders worked on in the last 7 days, then the rest, then parked ones; by score inside each.
export function ranking(repoDir, { now = new Date() } = {}) {
  const repo = repoRoot(repoDir);
  if (!repo) return null;
  const nowSec = Math.floor(now.getTime() / 1000);
  const log = gitOut(repo, ['log', `--since=${new Date((nowSec - 30 * DAY) * 1000).toISOString()}`, '--format=@@%ct', '--name-only']);
  const sig = signals(parseLog(log || ''), nowSec);
  const over = readOverrules().repos[repo] || {};
  const names = new Set([...topFolders(repo), ...Object.keys(sig)]);
  const rows = [];
  for (const f of names) {
    const g = sig[f] || { min7: 0, min30: 0, weighted: 0, files10: new Set(), files30: new Set(), last: 0 };
    let last = g.last;
    if (!last) { const o = gitOut(repo, ['log', '-1', '--format=%ct', '--', f]); last = o ? +o.trim() || 0 : 0; }
    const quiet = !last || nowSec - last > QUIET_DAYS * DAY;
    const score = Math.round((g.weighted + Math.min(g.files10.size, FILE_CAP) + Math.min(g.files30.size, FILE_CAP) / 2) * 10) / 10;
    const set = over[f] || null;
    let reason = reasonOf(g, quiet);
    if (set) reason = `set by you: ${set}; ${reason}`;
    rows.push({ folder: f, score, minutes7: Math.round(g.min7), minutes30: Math.round(g.min30), files10: g.files10.size, files30: g.files30.size, lastCommit: last ? new Date(last * 1000).toISOString() : null, quiet, setBy: set, reason });
  }
  const tier = tierOf;
  // Inside "worked on this week" the week's own time decides first; the score (which also counts older work) only breaks ties
  rows.sort((a, b) => tier(a) - tier(b) || (tier(a) === 1 ? b.minutes7 - a.minutes7 : 0) || b.score - a.score || a.folder.localeCompare(b.folder));
  rows.forEach((r, i) => { r.rank = i + 1; });
  return { repo, generatedAt: now.toISOString(), places: rows };
}
// For the queue: where does this folder stand? { rank, of, score, setBy, quiet, reason } or null when it is not a ranked folder.
export function rank(folder, opts = {}) {
  const r = ranking(opts.repo || process.cwd(), opts);
  if (!r) return null;
  const row = r.places.find(p => p.folder === folder);
  return row ? { ...row, of: r.places.length } : null;
}
// P2-305 R4: the board's weights for one repository: folder -> { tier, minutes7, score, rank }, or null when it is no git repository.
// One ranking per call. The board sorts its ready orders the way ranking() does: lower tier first; inside "worked on this week"
// the week's minutes; then the higher score.
export function weights(repoDir, opts = {}) {
  const r = ranking(repoDir, opts);
  return r ? { repo: r.repo, of: r.places.length, by: new Map(r.places.map(p => [p.folder, { tier: tierOf(p), minutes7: p.minutes7, score: p.score, rank: p.rank }])) } : null;
}
