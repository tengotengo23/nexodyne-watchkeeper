#!/usr/bin/env node
// P2-305 R4: `wk-board`, the board where every request becomes an order with a done-test. The library is board-lib.mjs.
// It reads the projects' worklogs, the notes desk, Gemini's tasks, Claude's jobs and the steward; it writes only ~/.wk/board/.
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as B from './board-lib.mjs';
import { SYSTEM_ENV, PS_BIN } from './lib.mjs';
import { processTable, notOwnersCommand, argsFor, originCheckOn } from './wk-engine.mjs';

const HELP = `wk-board: every request becomes an order with a done-test (orders live in ~/.wk/board/)
  add --project <key|folder> --title "<what>" [--test "<command>"] [--area <area>[,<area>]] [--size S|M|L]
      [--kind <kind>] [--worker claude|gemini] [--from owner|gemini|claude] [--folder <top folder>] [--note "<text>"] [--json]
                                    one order; --from defaults to owner. Without a done-test it waits in Blocked; a done-test
                                    from Gemini, or given inside a Claude job (the processes above the command are asked
                                    too), or with no window of yours above the command, waits for the owner's --ok
  list [--lane <lane>] [--all] [--json]   the board by lane (Done: the last 7 days; --all: every order)
  show <id> [--json]                one order and what happened to it
  sync [--json]                     read every source again: PHASE.md, HEALTH.md, the notes page, failures, steward ideas
  next [--worker claude|gemini|any] [--sizes S,M] [--no-sync] [--json]
                                    the order that should start next (steady first, then audit, then the rest)
  test <id> --cmd "<command>"       give an order its done-test: one command line a script can run
  test <id> --ok                    confirm the done-test an order came with (from a file, a failed task or Gemini): read it
                                    first, for the week engine runs a confirmed done-test without asking again
  move <id> <lane> [--cause "..."] [--next "..."] [--proof "..."] [--job <job id>]
                                    lanes: ${B.LANES.join(', ')}. Done needs --proof; blocked and waits need --cause
  try <id> --code <exit code> [--cause "..."] [--job <job id>]
                                    one run of the done-test: 0 closes the order, ${B.MAX_TRIES} failures block it
                                    move and try are the owner's or a Claude tab's steps: inside a Claude job or the week
                                    engine they are refused (the processes above the command are asked too)
  brief [--json]                    one line of counts (--json: the count per lane; Done: the last 7 days)
Paused or parked work, anything that waits for the owner, a new product, money, accounts, legal wording and publishing
never become an order that starts: they wait in "Waits for you", and only the owner moves them (to done).
Exit codes: 0 done, 1 failed, 2 bad input.
`;
const FLAGS = new Set(['--json', '--all', '--no-sync', '--ok', '--help', '-h']);
const VALUES = new Set(['--project', '--title', '--test', '--area', '--size', '--kind', '--worker', '--from', '--folder', '--note', '--lane',
  '--sizes', '--cmd', '--cause', '--next', '--proof', '--job', '--code']);
function parse(argv) {
  const pos = [], opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (FLAGS.has(a)) { opt[a] = true; continue; }
    if (VALUES.has(a)) {
      if (i + 1 >= argv.length) throw new B.BoardError(`${a} needs a value`, 2);
      if (a in opt) throw new B.BoardError(`${a} is given twice`, 2);
      opt[a] = argv[++i]; continue;
    }
    if (a.startsWith('--')) throw new B.BoardError(`unknown option ${B.clip(a, 40)}`, 2);
    pos.push(a);
  }
  return { pos, opt };
}
const allowed = (opt, list) => { for (const k of Object.keys(opt)) if (!list.includes(k)) throw new B.BoardError(`${k} does not go with this command`, 2); };
const json = (out, v) => out(JSON.stringify(v, null, 2) + '\n');
const lineOf = o => `${o.id.padEnd(5)} ${B.clip(`${o.areas.join(',')} · ${o.projectName || o.projectKey} · ${o.title}`, 190)}`;   // clip makes one line: pad outside it
function detail(o) {
  const out = [];
  if (o.lane === 'done') { if (o.proof) out.push(`proof: ${o.proof}`); }
  else {
    if (o.cause) out.push(o.cause);
    if (o.next) out.push(`next: ${o.next}`);
    if (o.doneTest) out.push(`done-test: ${o.doneTest.cmd}`);
  }
  return out.map(s => `        ${B.clip(s, 220)}\n`).join('');
}

// The pid nx writes into a lock for this tab: the nearest "claude" process above this one, as nx's claude_pid finds it; null if none.
// A lock that pid holds is this tab's own, so `next` does not pass over its area.
export function claudePid(start = process.ppid) {
  for (let p = start, i = 0; Number.isInteger(p) && p > 1 && i < 30; i++) {
    // ps by its absolute path, with a system PATH and the C locale alone: no ps earlier on PATH, and no login or key for it
    const r = spawnSync(PS_BIN, ['-o', 'ppid=,comm=', '-p', String(p)], { encoding: 'utf8', env: SYSTEM_ENV, timeout: 5000 });
    const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(r.status === 0 ? r.stdout : '');
    if (!m) return null;
    if (path.basename(m[2]).toLowerCase() === 'claude') return p;
    p = Number(m[1]);
  }
  return null;
}

// Why the done-test of this command is not the owner's or a Claude tab's although no job mark is in the environment, or null
// (P2-305, the merge's security pass): the processes above the command are asked, see notOwnersCommand in wk-engine.mjs.
// With the mark, board-lib says it itself.
function notOwners() {
  if (B.inJob() || !originCheckOn()) return null;
  const table = processTable();
  return notOwnersCommand({ table, argsOf: argsFor(table) });
}
// `move` and `try` are the owner's or a Claude tab's steps (P2-305, the review of the integration): a Claude job, whose brief
// may be Gemini's text or text from a file or a page, could otherwise record a pass of its own (`try <id> --code 0`: the board
// then shows "The done-test passed" for a command nobody ran) or close one of the owner's cards (`move <id> done --proof`).
// First the mark in the environment, then the processes above the command, as for `test`. The check lives in this command,
// not in board-lib: the week engine moves its orders through the library, under its own mark.
function ownersStep(what) {
  if (B.inJob()) throw new B.BoardError(`${what} by the owner or a Claude tab, never from inside a Claude job or the week engine; the order stays where it is`, 1);
  const why = notOwners();
  if (why) throw new B.BoardError(`${what} by the owner or a Claude tab: ${why}; the order stays where it is`, 1);
}

export function run(argv, { now = new Date(), out = s => process.stdout.write(s) } = {}) {
  const { pos, opt } = parse(argv);
  if (opt['--help'] || opt['-h'] || !pos.length) { out(HELP); return pos.length || opt['--help'] || opt['-h'] ? 0 : 2; }
  const [cmd, ...rest] = pos;
  const isJson = !!opt['--json'];
  const need = (n, usage) => { if (rest.length !== n) throw new B.BoardError(`usage: wk-board ${usage}`, 2); };
  switch (cmd) {
    case 'add': {
      need(0, 'add --project <key|folder> --title "<what>" [...]');
      allowed(opt, ['--project', '--title', '--test', '--area', '--size', '--kind', '--worker', '--from', '--folder', '--note', '--json']);
      // a done-test from a job that hides its mark waits for the owner, as one given with the mark
      const why = opt['--test'] !== undefined && (opt['--from'] ?? 'owner') !== 'gemini' ? notOwners() : null;
      const o = B.addOrder({ project: opt['--project'], title: opt['--title'], test: opt['--test'], area: opt['--area'], size: opt['--size'],
        kind: opt['--kind'], worker: opt['--worker'], from: opt['--from'] ?? 'owner', folder: opt['--folder'], note: opt['--note'] }, { now, ...(why ? { job: true } : {}) });
      if (isJson) { json(out, why && !o.existed ? { ...o, testWaits: why } : o); return 0; }
      out(`${o.existed ? 'Already on the board' : 'Added'}: ${o.id} in ${B.LANE_NAMES[o.lane]} · ${o.title}\n${detail(o)}`);
      if (why && !o.existed) out(`        the done-test waits for you: ${why}\n`);
      return 0;
    }
    case 'list': {
      need(0, 'list [--lane <lane>] [--all] [--json]');
      allowed(opt, ['--lane', '--all', '--json']);
      if (opt['--lane'] && !B.LANES.includes(opt['--lane'])) throw new B.BoardError(`the lane must be one of ${B.LANES.join(', ')}`, 2);
      const since = now.getTime() - 7 * 864e5;
      const list = B.readOrders().filter(o => (!opt['--lane'] || o.lane === opt['--lane']) && (opt['--all'] || o.lane !== 'done' || Date.parse(o.doneAt) >= since));
      if (isJson) { json(out, list); return 0; }
      if (!list.length) { out('The board is empty here. wk-board sync reads the sources.\n'); return 0; }
      for (const lane of B.LANES) {
        const l = list.filter(o => o.lane === lane);
        if (!l.length) continue;
        out(`${B.LANE_NAMES[lane]} (${l.length})\n`);
        for (const o of l) out(`  ${lineOf(o)}\n${detail(o)}`);
      }
      return 0;
    }
    case 'show': {
      need(1, 'show <id> [--json]');
      allowed(opt, ['--json']);
      const o = B.showOrder(rest[0]);
      if (isJson) { json(out, o); return 0; }
      out(`${o.id} · ${B.LANE_NAMES[o.lane]} · ${o.title}\n  project: ${o.project}${o.folder ? ` (folder ${o.folder})` : ''} · area ${o.areas.join(', ')}\n`
        + `  size ${o.size} · kind ${o.kind} · worker ${o.worker}${o.geminiFit ? ' (Gemini-fit)' : ''} · tries ${o.tries} of ${B.MAX_TRIES}\n`
        + `  from: ${B.SOURCE_NAMES[o.source]}${o.sourceRef ? ` (${o.sourceRef})` : ''}\n${detail(o)}`);
      for (const e of o.events.slice(-12)) out(`  ${e.at} ${e.ev}${e.to ? ` to ${e.to}` : ''}${e.code !== undefined ? ` exit ${e.code}` : ''}${e.cause ? `: ${B.clip(e.cause, 120)}` : ''}\n`);
      return 0;
    }
    case 'sync': {
      need(0, 'sync [--json]');
      allowed(opt, ['--json']);
      const s = B.syncBoard({ now });
      if (isJson) { json(out, s); return 0; }
      out(`Read the sources: ${s.created} new, ${s.moved} moved, ${s.closed} closed, ${s.reopened} reopened, ${s.retargeted} followed to a new date or wording, ${s.jobs} job results.\n`);
      for (const p of s.problems) out(`  Not read: ${p}\n`);
      out(B.brief({ now }) + '\n');
      return 0;
    }
    case 'next': {
      need(0, 'next [--worker claude|gemini|any] [--sizes S,M] [--no-sync] [--json]');
      allowed(opt, ['--worker', '--sizes', '--no-sync', '--json']);
      const worker = opt['--worker'] ?? 'claude';
      if (![...B.WORKERS, 'any'].includes(worker)) throw new B.BoardError('--worker must be claude, gemini or any', 2);
      let sizes;
      if (opt['--sizes'] !== undefined) {
        sizes = String(opt['--sizes']).split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
        if (!sizes.length || sizes.some(s => !B.SIZES.includes(s))) throw new B.BoardError('--sizes takes S, M and L, like S,M', 2);
      }
      const r = B.pickReady({ now, cfg: { worker, sizes, sync: !opt['--no-sync'], ownPid: claudePid() ?? undefined } });
      if (isJson) { json(out, { order: r.order, skipped: r.skipped }); return 0; }
      if (!r.order) out('Nothing is ready to start.\n');
      else out(`Next: ${r.order.id} · ${r.order.title}\n  project ${r.order.project} · area ${r.order.area} · size ${r.order.size} · ${r.order.worker}\n  done-test: ${r.order.doneTest}\n`);
      for (const s of r.skipped) out(`  passed over ${s.id}: ${s.why}\n`);
      return 0;
    }
    case 'test': {
      need(1, 'test <id> --cmd "<command>" | --ok');
      allowed(opt, ['--cmd', '--ok', '--json']);
      if ((opt['--cmd'] === undefined) === !opt['--ok']) throw new B.BoardError('test needs --cmd "<command>", or --ok to confirm the done-test the order has', 2);
      const why = notOwners();
      if (why) throw new B.BoardError(`a done-test is given or confirmed by the owner or a Claude tab: ${why}; the order waits for the owner`, 1);
      const o = opt['--ok'] ? B.confirmTest(rest[0], { now }) : B.setTest(rest[0], opt['--cmd'], { now });
      if (isJson) { json(out, o); return 0; }
      out(`${o.id} has its done-test${opt['--ok'] ? ', confirmed' : ''}; it is in ${B.LANE_NAMES[o.lane]}.\n${detail(o)}`);
      return 0;
    }
    case 'move': {
      need(2, 'move <id> <lane> [--cause "..."] [--next "..."] [--proof "..."] [--job <job id>]');
      allowed(opt, ['--cause', '--next', '--proof', '--job', '--json']);
      ownersStep('an order is moved');
      const o = B.moveOrder(rest[0], rest[1], { cause: opt['--cause'], next: opt['--next'], proof: opt['--proof'], job: opt['--job'] }, { now });
      if (isJson) { json(out, o); return 0; }
      out(`${o.id} is in ${B.LANE_NAMES[o.lane]}.\n${detail(o)}`);
      return 0;
    }
    case 'try': {
      need(1, 'try <id> --code <exit code> [--cause "..."] [--job <job id>]');
      allowed(opt, ['--code', '--cause', '--job', '--json']);
      if (!/^\d{1,3}$/.test(String(opt['--code'] ?? ''))) throw new B.BoardError('try needs --code <exit code of the done-test>', 2);
      ownersStep('a run of the done-test is recorded');
      const o = B.recordTry(rest[0], { code: Number(opt['--code']), cause: opt['--cause'] || '', job: opt['--job'] || null }, { now });
      if (isJson) { json(out, o); return 0; }
      out(`${o.counted ? '' : 'Already counted. '}${o.id} is in ${B.LANE_NAMES[o.lane]} (tries ${o.tries} of ${B.MAX_TRIES}).\n${detail(o)}`);
      return 0;
    }
    case 'brief': {
      need(0, 'brief [--json]');
      allowed(opt, ['--json']);
      if (isJson) { json(out, B.counts({ now })); return 0; }
      out(B.brief({ now }) + '\n');
      return 0;
    }
    default:
      throw new B.BoardError(`unknown command ${B.clip(cmd, 40)}; wk-board --help lists them`, 2);
  }
}
export function main(argv, io = {}) {
  try { return run(argv, io); } catch (e) {
    console.error(`wk-board: ${e.message}`);
    return e instanceof B.BoardError ? e.code : 1;
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  process.exitCode = main(process.argv.slice(2));   // not process.exit(): that cuts a long list short when the output goes to a pipe
}
