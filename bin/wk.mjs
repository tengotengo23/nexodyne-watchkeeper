#!/usr/bin/env node
// The /wk command family (P2-272). One set of words in the terminal, Claude Code and Antigravity.
//   /wk  /wk status  /wk graph  /wk sync  /wk stop  /wk go  /wk task "..."  /wk take-task
// Old names stay as aliases. Everything else goes to core/wk_cli.py as before.
// Nothing here starts agy or calls Gemini: `task` only writes a queue file, `sync` only indexes approved sources.
// P2-305 R3: /wk engine start|stop|status|tick (and live, practice) goes to bin/wk-engine.mjs, the week engine.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findPython, findNode, applyAutonomy, autonomyWords, writePass, passWords } from './antigravity-lib.mjs';
import { detectEnv, envText } from './env-lib.mjs';
import { howtoText } from './howto-lib.mjs';
import { allOn, status as allOnStatus, tableText as allOnText } from './wk-allon.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin');
const SCRIPT = path.join(ROOT, 'core', 'wk_cli.py');

const wkHome = () => process.env.WK_HOME || path.join(process.env.HOME || os.homedir(), '.wk');
const stopFile = () => path.join(wkHome(), 'KILL');

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', env: { ...process.env, PYTHONPATH: ROOT }, ...opts });
  if (r.error) { console.error(`wk: failed to launch ${cmd}: ${r.error.message}`); return 1; }
  return r.status ?? 1;
}
const script = (name, args) => run(process.execPath, [path.join(BIN, name), ...args]);
const cli = (args) => {
  const py = (process.env.WK_PYTHON && fs.existsSync(process.env.WK_PYTHON) ? process.env.WK_PYTHON : findPython()) || 'python3';
  return run(py, [SCRIPT, ...args]);
};

const HELP = `Watchkeeper /wk command family

  /wk                       overview (one screen, read-only)
  /wk status                runtime status
  /wk graph [sync|inspect <symbol>|open]   the code graph (default: sync)
  /wk sync                  one skill index sync (approved sources only) and a graph refresh
  /wk stop [reason]         turn the Stop switch on (writes ~/.wk/KILL)
  /wk go                    turn the Stop switch off
  /wk task "<text>"         queue a task as a file; starts nothing
  /wk take-task [id]        take the next queued task or the latest handoff
  /wk take-task --handoff --cwd <repo>   take only that repo's unread handoff (Bridge uses this)
  /wk take-task --run new|<run id>      automation run: about 60 min, at most 6 tasks; exit 6 when it is used
  /wk watch [check|install|uninstall|status]   the 30 s checker: notifies, starts no agent
  /wk engine [status]       the week engine: what it is doing and why (read-only)
  /wk engine start --owner-pid <pid>   start it from this window (your go-ahead for the week); it runs while that window stays open
                            (a job already running when the window closes or the week resets still finishes)
  /wk engine stop           stop the engine and every running Claude job
  /wk engine tick [--json]  one look by hand: what the engine would do now and why; starts nothing
  /wk engine live|practice  live: it starts orders (needs your approval line in docs/TERMS-REGISTER.md); practice: it only lists them
  /wk env [--json]          this computer (system, shell, node, python, folders) and the commands that suit it
  /wk setup [--keep|--full] [--dry-run]   switch every feature on (safety check in tabs, Antigravity plugin, Graphify, daily skill check, daily extension radar, updates, task watcher, W panel; none calls a model in the background) and set Antigravity for unattended work; reopen Antigravity after
  /wk features [--json]     what is on and what is off (read-only)

Old names still work: /wk-status, /wk-take-task, /wk-add-task, /wk-suggest, and the
subcommands overview, heal, tasks, handoff, watchdog, learn, mode, brain, skills, doctor.
The Stop switch is the file KILL in the Watchkeeper home folder. While it is on, sync and task refuse, and the week engine stops.
`;

const withHowto = text => { const h = howtoText(); return h ? `${h}\n\n${text}` : text; };

// P2-289: the one setup step, for every kind of install (the Marketplace plugin has no install command): Antigravity's
// settings for unattended work, then the hook's pass decision. --keep leaves the settings alone and is remembered.
async function setup(rest) {
  const dryRun = rest.includes('--dry-run');
  const a = applyAutonomy({ mode: rest.includes('--keep') ? 'keep' : rest.includes('--full') ? 'full' : undefined, dryRun });
  console.log(autonomyWords(a));
  if (!dryRun) console.log(passWords(writePass({})));
  // P2-306: every feature on (each by its own installer, idempotent, with its undo), none of them a model call in the background
  // WK_ALLON=0 (tests in a sandbox) leaves the features as they are
  const all = process.env.WK_ALLON === '0' ? { code: 0 } : await allOn({ dryRun });
  if (all.rows) console.log(`\n${allOnText(all)}`);
  // P2-298: the short how-to, after the one setup step
  const h = howtoText();
  if (!dryRun && h) console.log(`\n${h}`);
  return a.state === 'unreadable' ? 1 : all.code;
}

// P2-306: what is on and what is off, read-only
async function featuresCmd(rest) {
  const rows = await allOnStatus();
  console.log(rest.includes('--json') ? JSON.stringify({ rows }) : allOnText({ rows }));
  return 0;
}

// P2-282: what computer this is and the commands that suit it (Linux, Windows, macOS). Read-only.
function env(rest) {
  const e = detectEnv({ argv0: findNode() });
  process.stdout.write(rest.includes('--json') ? JSON.stringify(e, null, 2) + '\n' : envText(e) + '\n');
  return 0;
}

function stop(rest) {
  const reason = rest.join(' ').replace(/\s+/g, ' ').trim() || 'stopped with /wk stop';
  const file = stopFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${reason} (${new Date().toISOString()})\n`);
  console.log(`Stop switch is on: ${reason}`);
  console.log(`File: ${file}. Run /wk go to turn it off.`);
  return 0;
}

function go() {
  const file = stopFile();
  if (!fs.existsSync(file)) { console.log(`Stop switch is already off (no ${file}).`); return 0; }
  fs.rmSync(file);
  console.log(`Stop switch is off: removed ${file}.`);
  return 0;
}

function sync() {
  if (fs.existsSync(stopFile())) {
    console.error(`wk sync: the Stop switch is on (${stopFile()}). Run /wk go first.`);
    return 3;
  }
  // One manual pass. --max-new 0 adds no new sources; only sources already approved are indexed.
  // install/uninstall (the daily job) are never called here.
  console.log('wk sync: skill index, approved sources only');
  const a = script('wk-skill-sync.mjs', ['run', '--force', '--max-new', '0']);
  if (a !== 0) return a;
  console.log('wk sync: graph refresh');
  return cli(['graph', 'sync']);
}

function task(rest) {
  const text = rest.join(' ').trim();
  if (!text) { console.error('usage: /wk task "<what to do>"'); return 2; }
  const g = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: process.cwd(), encoding: 'utf8' });
  const repo = g.status === 0 ? g.stdout.trim() : '';
  if (!repo) { console.error('wk task: run it inside a git repository (the task works in a copy of it).'); return 2; }
  const title = text.split('\n')[0].slice(0, 80);
  return script('wk-task.mjs', ['add', '--from', 'owner', '--repo', repo, '--title', title, '--text', text]);
}

function takeTask(rest) {
  const engine = process.env.WK_ENGINE === 'antigravity' ? 'antigravity' : 'claude';
  // P2-277: `--cwd <dir>` takes the handoff for that repo (Bridge wakes name it); the default stays the current folder.
  // `--handoff` takes only that repo's unread handoff, never a queued task (every Bridge route uses it; exit 5 if gone).
  let cwd = process.cwd(); let handoff = false; let run = ''; const left = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--cwd' && rest[i + 1]) cwd = rest[++i];
    else if (rest[i] === '--handoff') handoff = true;
    else if (rest[i] === '--run' && rest[i + 1]) run = rest[++i];  // P2-282: --run new | <run id>
    else left.push(rest[i]);
  }
  if (handoff) return script('wk-takeover.mjs', ['brief', '--cwd', cwd, '--engine', engine, '--handoff', '--consume', '--model-used', engine]);
  const args = ['brief', '--cwd', cwd, '--engine', engine, '--claim', '--consume', '--model-used', engine];
  if (left[0]) args.push('--id', left[0]);
  if (run) args.push('--run', run);
  return script('wk-takeover.mjs', args);
}

const argv = process.argv.slice(2);
const sub = (argv[0] || '').replace(/^\//, '').toLowerCase();
const rest = argv.slice(1);
const table = {
  stop: () => stop(rest),
  go: () => go(),
  sync: () => sync(),
  task: () => task(rest),
  'add-task': () => task(rest),
  'wk-add-task': () => task(rest),
  'take-task': () => takeTask(rest),
  'wk-take-task': () => takeTask(rest),
  env: () => env(rest),
  setup: () => setup(rest),
  features: () => featuresCmd(rest),
  'wk-env': () => env(rest),
  watch: () => script('wk-watch.mjs', rest),
  'wk-watch': () => script('wk-watch.mjs', rest),
  // P2-305 R3: the week engine. `start` needs the pid of the window that starts it (--owner-pid); a bare `engine` shows its status
  engine: () => script('wk-engine.mjs', rest),
  status: () => script('wk-status.mjs', rest),
  'wk-status': () => script('wk-status.mjs', rest),
  notes: () => script('wk-notes.mjs', rest),
  priorities: () => script('wk-priorities.mjs', rest),
  suggest: () => script('wk-suggest.mjs', rest),
  'wk-suggest': () => script('wk-suggest.mjs', rest),
  // P2-298: help starts with the short how-to
  help: () => (rest.includes('--json') ? cli(['help', ...rest]) : (process.stdout.write(withHowto(HELP)), 0)),
  '--help': () => { process.stdout.write(withHowto(HELP)); return 0; },
  '-h': () => { process.stdout.write(HELP); return 0; },
};
const code = await (table[sub] ? table[sub]() : cli(argv.length ? [sub, ...rest] : ['overview']));
process.exit(code);
