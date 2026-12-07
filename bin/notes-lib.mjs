// P2-295 D6: the notes desk. Pure functions that turn the owner's notes page (NOTES_FOR_MASTER.md) into small items.
// Nothing here writes to the page; the state lives in $WK_HOME/notes/<project key>.json (atomic write). The clock is injected.
import path from 'node:path';
import crypto from 'node:crypto';
import { wkHome, writeFile, readJSON, oneLine } from './gemini-lib.mjs';

export const CLASSES = ['owner', 'doable', 'stale'];
export const WHO = ['gemini', 'claude'];
export const STALE_DAYS = 21;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAY = 86400000;

export const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');

// ---- dates. Returns UTC midnight in ms, or null. A date without a year takes the year of `now`; one that would be
// more than 2 days ahead of `now` takes the year before (a note written in December about 25 Nov is not next year's).
function mkDate(y, m, d) {
  const t = Date.UTC(y, m, d);
  const x = new Date(t);
  return x.getUTCFullYear() === y && x.getUTCMonth() === m && x.getUTCDate() === d ? t : null;
}
export function findDates(text, now = new Date()) {
  const out = [];
  const ny = now.getUTCFullYear();
  for (const m of String(text).matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) {
    const t = mkDate(+m[1], +m[2] - 1, +m[3]); if (t !== null) out.push(t);
  }
  const re = /\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?(?:,?\s+(20\d{2}))?\b/gi;
  for (const m of String(text).matchAll(re)) {
    const mon = MONTHS.indexOf(m[2].toLowerCase());
    let t = mkDate(m[3] ? +m[3] : ny, mon, +m[1]);
    if (t === null) continue;
    if (!m[3] && t > now.getTime() + 2 * DAY) t = mkDate(ny - 1, mon, +m[1]);
    if (t !== null) out.push(t);
  }
  return out;
}
const isoDay = t => (t === null || t === undefined ? null : new Date(t).toISOString().slice(0, 10));
export function ageDays(newest, now = new Date()) {
  if (!newest) return null;
  const t = Date.parse(newest + 'T00:00:00Z');
  return Math.max(0, Math.floor((now.getTime() - t) / DAY));
}

// ---- parsing
const stripMd = s => s.replace(/\*\*|__|`/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
const normLead = s => stripMd(s).toLowerCase().replace(/\s+/g, ' ').trim();
export function parsePage(text, now = new Date()) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const raw = [];
  let section = '', group = '', cur = null, pendingBlank = [], fence = '';
  const flush = () => { if (cur) { raw.push(cur); cur = null; } pendingBlank = []; };
  for (const line of lines) {
    let m;
    // C-S8: inside a ``` or ~~~ fence (indented fences too) nothing starts an item or a heading; an indented fence stays in its item
    const f = /^\s*(`{3,}|~{3,})/.exec(line);
    if (f || fence) {
      if (f && !fence) fence = f[1][0];
      else if (f && f[1][0] === fence && /^\s*(`{3,}|~{3,})\s*$/.test(line)) fence = '\0';
      if (cur && /^\s+\S/.test(line)) { cur.cont.push(...pendingBlank, line); pendingBlank = []; }
      else if (cur && line.trim() === '') pendingBlank.push(line);
      else flush();
      if (fence === '\0') fence = '';
      continue;
    }
    if ((m = /^##\s+(.*?)\s*$/.exec(line)) && !line.startsWith('###')) { flush(); section = m[1]; group = ''; continue; }
    if ((m = /^###\s+(.*?)\s*$/.exec(line))) { flush(); group = m[1]; continue; }
    if ((m = /^[-*+]\s+(.*)$/.exec(line))) { flush(); cur = { section, group, first: m[1], cont: [] }; continue; }
    if (cur) {
      if (line.trim() === '') { pendingBlank.push(line); continue; }
      if (/^\s+\S/.test(line)) { cur.cont.push(...pendingBlank, line); pendingBlank = []; continue; }
      flush();   // a non-indented line ends the item
    }
  }
  flush();
  const seen = new Map();
  return raw.map(r => {
    let first = r.first, checked = null;
    const cb = /^\[( |x|X)\]\s+(.*)$/.exec(first);
    if (cb) { checked = cb[1] !== ' '; first = cb[2]; }
    const bold = /^\*\*(.+?)\*\*/.exec(first) || /\*\*(.+?)\*\*/.exec(first);
    const title = oneLine(stripMd(bold ? bold[1] : first)).slice(0, bold ? 200 : 120);
    const lead = normLead(bold ? bold[1] : first.slice(0, 120));
    let key = lead, n = (seen.get(lead) || 0) + 1; seen.set(lead, n);
    if (n > 1) key = `${lead}#${n}`;
    const body = [r.first, ...r.cont].join('\n');
    const dates = findDates(body, now).sort((a, b) => a - b);
    const refs = [...new Set((body.match(/\b(?:P\d+-\d+|Q\d+)\b/g) || []))];
    const done = /^done\b/i.test(r.section) || checked === true;
    return {
      id: 'N-' + sha(key).slice(0, 10), section: r.section, group: r.group, title,
      firstDate: isoDay(dates[0] ?? null), newestDate: isoDay(dates[dates.length - 1] ?? null),
      refs, open: !done, checkbox: checked === null ? null : checked, bodyHash: sha(body).slice(0, 16), body, lead,
    };
  });
}

// ---- state
export const projectKey = projectDir => { const p = path.resolve(projectDir); return `${path.basename(p).replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 40) || 'project'}-${sha(p).slice(0, 8)}`; };
export const stateFile = projectDir => path.join(wkHome(), 'notes', projectKey(projectDir) + '.json');
export const pageFile = (projectDir, file) => path.resolve(file || path.join(projectDir, 'NOTES_FOR_MASTER.md'));
export const loadState = projectDir => { const s = readJSON(stateFile(projectDir), null); return s && typeof s === 'object' && s.items ? s : { version: 1, project: path.resolve(projectDir), items: {} }; };
export const saveState = (projectDir, st) => writeFile(stateFile(projectDir), JSON.stringify(st, null, 2) + '\n');

// C-S9: an item whose first line was edited gets a new id. It counts as the old item ("seen, possibly edited") when its first 60
// normalised characters match, or when the two share at least 80% of their words (Jaccard), so the owner's call is not lost.
export const EDIT_PREFIX = 60, EDIT_JACCARD = 0.8;
const leadOf = it => (typeof it.lead === 'string' && it.lead ? it.lead : normLead(String(it.title || '')));
const words = s => new Set(s.split(/[^a-z0-9]+/).filter(Boolean));
export function jaccard(a, b) {
  const A = words(a), B = words(b);
  if (!A.size || !B.size) return 0;
  let both = 0; for (const w of A) if (B.has(w)) both++;
  return both / (A.size + B.size - both);
}
export function sameItem(a, b) {
  const x = a.replace(/#\d+$/, ''), y = b.replace(/#\d+$/, '');
  if (!x || !y) return false;
  if (x.length >= 12 && y.length >= 12 && x.slice(0, EDIT_PREFIX) === y.slice(0, EDIT_PREFIX)) return true;
  return jaccard(x, y) >= EDIT_JACCARD;
}
const CARRY = ['class', 'was', 'why', 'task', 'who', 'done', 'firstSeen', 'reportedAt'];
// Merge one scan into the saved state. Returns the new state. Pure: nothing is written.
export function merge(state, parsed, now = new Date()) {
  const st = JSON.parse(JSON.stringify(state));
  const iso = now.toISOString();
  const ids = new Set(parsed.map(p => p.id));
  // old items missing from this scan (and not gone before): candidates for an edited item
  const missing = Object.values(st.items).filter(it => !ids.has(it.id) && !it.gone);
  for (const p of parsed) {
    const old = st.items[p.id];
    const keep = { id: p.id, section: p.section, group: p.group, title: p.title, firstDate: p.firstDate, newestDate: p.newestDate, refs: p.refs, open: p.open, bodyHash: p.bodyHash, lead: p.lead || normLead(p.title), lastSeen: iso, gone: false };
    if (!old) {
      const i = missing.findIndex(o => sameItem(leadOf(o), keep.lead));
      if (i >= 0) {
        const o = missing.splice(i, 1)[0];
        const carried = Object.fromEntries(CARRY.map(k => [k, o[k] === undefined ? null : o[k]]));
        st.items[p.id] = { ...keep, ...carried, changed: true, changedAt: iso, edited: true, editedFrom: o.id };
        st.items[o.id].gone = true; st.items[o.id].editedTo = p.id;
        continue;
      }
      st.items[p.id] = { ...keep, firstSeen: iso, class: null, was: null, changed: false, changedAt: null, why: null, task: null, who: null, done: false, reportedAt: null }; continue;
    }
    const it = { ...old, ...keep, firstSeen: old.firstSeen };
    if (old.bodyHash !== p.bodyHash) {
      it.changed = true; it.changedAt = iso;
      if (old.class) { it.was = old.class; it.class = null; }
    }
    st.items[p.id] = it;
  }
  for (const id of Object.keys(st.items)) if (!ids.has(id)) st.items[id].gone = true;
  st.scannedAt = iso;
  return st;
}

// ---- views. The class of an item as the owner sees it.
export function classOf(it) {
  if (it.gone) return 'gone';
  if (!it.open || it.done) return 'done';
  if (it.class) return it.class;
  return 'new';   // never classed, or changed since (its old class is in `was`)
}
export const staleSuggested = (it, now) => {
  if (it.gone || !it.open || it.done || it.class || it.changedAt) return false;
  const a = ageDays(it.newestDate, now);
  return a !== null && a > STALE_DAYS;
};
export const view = (it, now) => ({ ...it, class_now: classOf(it), age_days: ageDays(it.newestDate, now), ...(staleSuggested(it, now) ? { suggest: 'stale' } : {}) });
const newestFirst = (a, b) => (b.newestDate || '').localeCompare(a.newestDate || '') || a.id.localeCompare(b.id);
export const items = (st, now) => Object.values(st.items).filter(i => !i.gone).map(i => view(i, now));
// P2-305 R4: the items the board turns into orders: classed doable, still open, and nothing queued for them yet.
export const doable = (st, now) => items(st, now).filter(i => i.class_now === 'doable' && !i.task);

export function next(st, now, limit = 5) {
  return items(st, now).filter(i => i.class_now === 'new').sort(newestFirst).slice(0, Math.max(1, limit));
}
export function counts(st, now) {
  const c = { new: 0, changed: 0, owner: 0, doable: 0, stale: 0, done: 0, gemini: 0 };
  for (const i of items(st, now)) {
    c[i.class_now]++;
    if (i.class_now === 'new' && i.changed) c.changed++;
    if (i.class_now === 'doable' && i.who === 'gemini') c.gemini++;
  }
  return c;
}
export function brief(st, now) {
  const c = counts(st, now);
  if (c.new + c.doable + c.owner === 0) return '';
  const parts = [];
  if (c.new) parts.push(`${c.new} new to class`);
  if (c.doable) parts.push(`${c.doable} doable${c.gemini ? ` (${c.gemini} with Gemini)` : ''}`);
  if (c.owner) parts.push(`${c.owner} wait for the owner`);
  const s = `Notes desk: ${parts.join(', ')}.${c.new ? ' Next: wk notes next' : ''}`;
  return s.slice(0, 160);
}

export function mark(st, id, opts, now = new Date()) {
  const it = st.items[id];
  if (!it || it.gone) return { ok: false, error: `no open item ${id} (run: wk notes list)` };
  if (opts.class !== undefined && !CLASSES.includes(opts.class)) return { ok: false, error: `--class must be one of ${CLASSES.join(', ')}` };
  if (opts.who !== undefined && !WHO.includes(opts.who)) return { ok: false, error: `--who must be one of ${WHO.join(', ')}` };
  if (opts.task !== undefined && !/^[A-Za-z0-9._:-]{1,80}$/.test(opts.task)) return { ok: false, error: '--task must be a task id (letters, digits, . _ : -)' };
  if (opts.class === undefined && !opts.done) return { ok: false, error: 'give --class owner|doable|stale or --done' };
  if (opts.class !== undefined) { it.class = opts.class; it.was = null; it.changed = false; if (opts.class !== 'stale') it.reportedAt = null; }
  if (opts.why !== undefined) it.why = oneLine(opts.why).slice(0, 200);
  if (opts.task !== undefined) it.task = opts.task;
  if (opts.who !== undefined) it.who = opts.who;
  if (opts.done) it.done = true;
  it.markedAt = now.toISOString();
  return { ok: true, item: it };
}

// ---- the owner's short table
const short = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
export function report(st, now, { md = false, markReported = true } = {}) {
  const all = items(st, now), c = counts(st, now);
  const line = i => `${short(i.title, 90)}${i.refs.length ? ` [${i.refs.slice(0, 3).join(' ')}]` : ''} (${i.age_days === null ? 'no date' : i.age_days + ' d'}, ${i.id})`;
  const owner = all.filter(i => i.class_now === 'owner').sort(newestFirst);
  const doable = all.filter(i => i.class_now === 'doable').sort(newestFirst);
  const stale = all.filter(i => i.class_now === 'stale');
  const fresh = stale.filter(i => !i.reportedAt).sort(newestFirst);
  const B = md ? '- ' : '  ';
  const out = [];
  out.push(md ? '## Notes desk' : 'Notes desk');
  out.push(`${c.new} new to class (${c.changed} changed), ${c.doable} doable (${c.gemini} with Gemini), ${c.owner} wait for the owner, ${c.stale} stale, ${c.done} done.`);
  if (owner.length) { out.push('', md ? '### Waiting for the owner, newest first' : 'Waiting for the owner, newest first:'); for (const i of owner.slice(0, 30)) out.push(B + line(i) + (i.why ? ` - ${i.why}` : '')); if (owner.length > 30) out.push(`${B}and ${owner.length - 30} more`); }
  if (doable.length) { out.push('', md ? '### Doable' : 'Doable:'); for (const i of doable.slice(0, 30)) out.push(B + line(i) + ` - ${i.who || 'unassigned'}${i.task ? `, task ${i.task}` : ''}`); }
  if (fresh.length) { out.push('', md ? '### Stale, listed once (kept, never deleted)' : 'Stale, listed once (kept, never deleted):'); for (const i of fresh.slice(0, 30)) out.push(B + line(i) + (i.why ? ` - ${i.why}` : '')); }
  else if (stale.length) out.push('', `${stale.length} stale item(s) were listed before and are kept.`);
  if (markReported) for (const i of fresh) st.items[i.id].reportedAt = now.toISOString();
  return out.join('\n') + '\n';
}
export const showText = (st, id, now, pageText) => {
  const it = st.items[id]; if (!it) return null;
  const p = parsePage(pageText || '', now).find(x => x.id === id);
  return { item: view(it, now), text: p ? p.body : null };
};
