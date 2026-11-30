#!/usr/bin/env node
// P2-295 D8: `wk priorities [--project <repo dir>] [--json]` and `wk priorities set <folder> <place|park|auto>`.
// Reads local git history only. The owner's overrule is kept in $WK_HOME/priorities.json and always wins.
import path from 'node:path';
import * as P from './priorities-lib.mjs';

const HELP = `wk priorities: which folders of this repository get the work now (local signals only)
  priorities [--project <repo dir>] [--json]     the ranking, one reason per place
  priorities set <folder> <place|park|auto>      your overrule: place = first, park = last, auto = back to the ranking
Folders with no commit for 21 days are marked "quiet", never removed. Exit codes: 0 done, 1 failed, 2 bad input.
`;
export function run(argv, { now = new Date(), out = s => process.stdout.write(s), env = process.env } = {}) {
  const a = [...argv]; let project = null, json = false;
  for (let i = 0; i < a.length;) {
    if (a[i] === '--project') { if (i + 1 >= a.length) { console.error('wk priorities: --project needs a folder'); return 2; } project = a[i + 1]; a.splice(i, 2); }
    else if (a[i] === '--json') { json = true; a.splice(i, 1); }
    else if (a[i] === '--help' || a[i] === '-h') { out(HELP); return 0; }
    else if (a[i].startsWith('-')) { console.error(`wk priorities: unknown option ${a[i]}`); return 2; }
    else i++;
  }
  const dir = path.resolve(project || env.CLAUDE_PROJECT_DIR || process.cwd());
  if (a[0] === 'set') {
    if (a.length !== 3) { console.error('usage: wk priorities set <folder> <place|park|auto>'); return 2; }
    if (!P.MODES.includes(a[2])) { console.error(`wk priorities: mode must be one of ${P.MODES.join(', ')}`); return 2; }
    const repo = P.repoRoot(dir);
    if (!repo) { console.error(`wk priorities: ${dir} is not inside a git repository`); return 1; }
    try { P.setOverrule(repo, a[1], a[2]); } catch (e) { console.error(`wk priorities: ${e.message}`); return 2; }
    out(a[2] === 'auto' ? `${a[1]}: back to the automatic ranking.\n` : `${a[1]}: set by you to ${a[2]}.\n`);
    return 0;
  }
  if (a.length) { console.error(`wk priorities: unknown command ${a[0]} (try --help)`); return 2; }
  const r = P.ranking(dir, { now });
  if (!r) { console.error(`wk priorities: ${dir} is not inside a git repository`); return 1; }
  if (json) { out(JSON.stringify(r, null, 2) + '\n'); return 0; }
  out(`Priorities for ${path.basename(r.repo)} (a proposal; your overrule always wins)\n`);
  for (const p of r.places) out(`${String(p.rank).padStart(2)}. ${p.folder}${p.quiet ? ' (quiet)' : ''} - ${p.reason}\n`);
  return 0;
}
if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  let code; try { code = run(process.argv.slice(2)); } catch (e) { console.error(`wk priorities: ${e.message}`); code = 1; }
  process.exitCode = code;   // not process.exit(): that cuts a long list short when the output goes to a pipe
}
