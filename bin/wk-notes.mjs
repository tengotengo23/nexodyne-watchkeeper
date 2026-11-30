#!/usr/bin/env node
// P2-295 D6: the notes desk. Reads the owner's notes page into small items; never writes to the page.
// State: $WK_HOME/notes/<project key>.json. Exit codes: 0 done, 1 refused or failed, 2 bad input.
import fs from 'node:fs';
import path from 'node:path';
import { withLock } from './gemini-lib.mjs';
import * as L from './notes-lib.mjs';

const HELP = `wk notes: the notes desk (reads NOTES_FOR_MASTER.md; never writes to it)
  scan [--file <path>] [--project <dir>] [--json] [--quiet]   read the page into items (state in the Watchkeeper home folder)
  next [--limit N] [--json]        open items not yet classed, or changed since; newest first
  show <id>                        one item in full
  mark <id> --class owner|doable|stale [--why "<line>"] [--task <id>] [--who gemini|claude] [--done]
  list [--class new|owner|doable|stale|done] [--brief] [--json]
  report [--md]                    the owner's short table (stale items are listed once)
  brief                            one line for a start hook; nothing when there is nothing open
  check                            exit 0 when no open item is new or changed, else 1
Options for every command: --project <dir> (default: the current project folder), --file <path> (default: <project>/NOTES_FOR_MASTER.md)
Exit codes: 0 done, 1 refused or failed, 2 bad input.
`;
const FLAGS = new Set(['--file', '--project', '--limit', '--class', '--why', '--task', '--who']);
const SWITCH = new Set(['--json', '--quiet', '--brief', '--md', '--done', '--help', '-h', '--no-mark']);

export function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (FLAGS.has(a)) { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); o[a.slice(2)] = argv[++i]; }
    else if (SWITCH.has(a)) o[a.replace(/^-+/, '')] = true;
    else if (a.startsWith('-')) throw new Error(`unknown option ${a}`);
    else o._.push(a);
  }
  return o;
}
const bad = m => { console.error(`wk notes: ${m}`); return 2; };

export const PAGE_MAX = 2 * 1024 * 1024;
export function run(argv, { now = new Date(), out = s => process.stdout.write(s), env = process.env } = {}) {
  let o;
  try { o = parseArgs(argv); } catch (e) { return bad(e.message); }
  const cmd = o._.shift();
  if (!cmd || o.help || o.h || cmd === 'help') { out(HELP); return cmd || o.help || o.h ? 0 : 2; }
  const project = path.resolve(o.project || (o.file ? path.dirname(path.resolve(o.file)) : env.CLAUDE_PROJECT_DIR || process.cwd()));
  const file = L.pageFile(project, o.file);
  // C-S10: size first, then the bytes: a page over 2 MB or with NUL bytes is refused before anything is parsed
  const tooBig = st => st.size > PAGE_MAX;
  const refuse = why => { console.error(`wk notes: ${why}; nothing was read. ${why.includes('larger') ? 'Shorten the page' : 'Save the page again as plain text'}, then run the command again.`); return cmd === 'brief' ? 0 : 1; };
  let st0; try { st0 = fs.statSync(file); } catch { st0 = null; }
  if (st0 && st0.isFile()) {
    if (tooBig(st0)) return refuse('the notes page is larger than 2 MB');
    let buf; try { buf = fs.readFileSync(file); } catch { buf = null; }
    if (buf && buf.length > PAGE_MAX) return refuse('the notes page is larger than 2 MB');
    if (buf && buf.includes(0)) return refuse('the notes page has NUL bytes, so it is not plain text');
  }
  const readPage = () => { try { const b = fs.readFileSync(file); return b.length > PAGE_MAX || b.includes(0) ? null : b.toString('utf8'); } catch { return null; } };
  const sfile = L.stateFile(project);
  // a scan then a change under one lock, so two tabs never lose each other's marks
  const locked = fn => withLock(sfile + '.lock', fn);
  const scanned = (write = true) => {
    const page = readPage();
    const st0 = L.loadState(project);
    if (page === null) return { page, st: st0 };
    const st = L.merge(st0, L.parsePage(page, now), now);
    st.file = file;
    if (write) L.saveState(project, st);
    return { page, st };
  };
  const json = o.json;
  const emit = v => out(JSON.stringify(v, null, 2) + '\n');

  switch (cmd) {
    case 'scan': {
      const r = locked(() => scanned());
      if (r.page === null) { if (!o.quiet) console.error(`wk notes: no notes page at ${file}`); return 1; }
      const c = L.counts(r.st, now);
      if (json) emit({ file, project, counts: c, items: L.items(r.st, now) });
      else if (!o.quiet) out(`Read ${file}\n${L.items(r.st, now).length} items: ${c.new} new to class (${c.changed} changed), ${c.doable} doable, ${c.owner} wait for the owner, ${c.stale} stale, ${c.done} done.\nNext: wk notes next\n`);
      return 0;
    }
    case 'next': {
      const lim = o.limit === undefined ? 5 : Number(o.limit);
      if (!Number.isInteger(lim) || lim < 1 || lim > 200) return bad('--limit must be a whole number from 1 to 200');
      const { st } = scanned(false);
      const rows = L.next(st, now, lim);
      if (json) emit(rows.map(({ id, title, section, group, newestDate, age_days, refs, changed, was, suggest }) => ({ id, title, section, group, newestDate, age_days, refs, changed, was, suggest })));
      else if (!rows.length) out('Nothing to class.\n');
      else for (const i of rows) out(`${i.id}  ${i.age_days === null ? 'no date' : i.age_days + ' d'}  ${i.changed ? '(changed, was ' + (i.was || 'new') + ') ' : ''}${i.suggest ? '(suggest: stale) ' : ''}${i.title.slice(0, 100)}\n`);
      return 0;
    }
    case 'show': {
      const id = o._[0]; if (!id) return bad('usage: show <id>');
      const { page, st } = scanned(false);
      const s = L.showText(st, id, now, page);
      if (!s) { console.error(`wk notes: no item ${id}`); return 1; }
      if (json) emit(s); else {
        const i = s.item;
        out(`${i.id}  ${i.section}${i.group ? ' / ' + i.group : ''}\nclass: ${i.class_now}${i.was ? ` (was ${i.was})` : ''}${i.who ? ', ' + i.who : ''}${i.task ? ', task ' + i.task : ''}${i.why ? '\nwhy: ' + i.why : ''}\ndates: ${i.firstDate || '-'} to ${i.newestDate || '-'}, age ${i.age_days === null ? '-' : i.age_days + ' d'}; refs: ${i.refs.join(' ') || '-'}\n\n${s.text ?? '(the item is no longer on the page)'}\n`);
      }
      return 0;
    }
    case 'mark': {
      const id = o._[0]; if (!id) return bad('usage: mark <id> --class owner|doable|stale ...');
      return locked(() => {
        const { st } = scanned(false);
        const r = L.mark(st, id, { class: o.class, why: o.why, task: o.task, who: o.who, done: !!o.done }, now);
        if (!r.ok) { console.error(`wk notes: ${r.error}`); return /^--|give --/.test(r.error) ? 2 : 1; }
        L.saveState(project, st);
        out(`Marked ${id}: ${L.classOf(r.item)}.\n`);
        return 0;
      });
    }
    case 'list': {
      if (o.class !== undefined && !['new', 'owner', 'doable', 'stale', 'done'].includes(o.class)) return bad('--class must be new, owner, doable, stale or done');
      const { st } = scanned(false);
      if (o.brief) { const b = L.brief(st, now); if (b) out(b + '\n'); return 0; }
      const rows = L.items(st, now).filter(i => !o.class || i.class_now === o.class).sort((a, b) => (b.newestDate || '').localeCompare(a.newestDate || ''));
      if (json) emit(rows); else for (const i of rows) out(`${i.id}  ${i.class_now.padEnd(6)} ${i.age_days === null ? 'no date' : (i.age_days + ' d').padEnd(7)} ${i.title.slice(0, 90)}\n`);
      return 0;
    }
    case 'report': {
      return locked(() => {
        const { page, st } = scanned(false);
        if (page === null) { console.error(`wk notes: no notes page at ${file}`); return 1; }
        out(L.report(st, now, { md: !!o.md, markReported: !o['no-mark'] }));
        if (!o['no-mark']) L.saveState(project, st);
        return 0;
      });
    }
    case 'brief': {
      const r = locked(() => scanned());
      if (r.page === null) return 0;
      const b = L.brief(r.st, now); if (b) out(b + '\n');
      return 0;
    }
    case 'check': {
      const r = locked(() => scanned());
      if (r.page === null) { console.error(`wk notes: no notes page at ${file}`); return 1; }
      const n = L.next(r.st, now, 200).length;
      out(n ? `${n} open item(s) to class. Run: wk notes next\n` : 'Every open item is classed.\n');
      return n ? 1 : 0;
    }
    default: return bad(`unknown command ${cmd} (try --help)`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  let code;
  try { code = run(process.argv.slice(2)); } catch (e) { console.error(`wk notes: ${e.message}`); code = 1; }
  process.exitCode = code;   // not process.exit(): that cuts a long list short when the output goes to a pipe
}
