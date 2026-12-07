// P2-305 INT (the merge's security pass; R3 review, open point 1; R4): Gemini's lane, the week engine and the owner's board.
// The week engine starts paid Claude work and runs each order's done-test without the owner's press. So no grant ever
// covers wk-engine or wk-board, Gemini's guard refuses every run of the engine, and on the board it lets Gemini read and
// add orders only as its own (add --from gemini), which wait for the owner.
// Runs against a temporary HOME and WK_HOME under this machine's "allow" (the Turbo preset): what passes here would run
// without the owner's press.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'int-lane-')));
const REAL_HOME = os.homedir();
for (const k of Object.keys(process.env)) if (/^(WK_|CLAUDE_|REPROMPT_)/.test(k)) delete process.env[k];
process.env.HOME = path.join(TMP, 'home');
process.env.WK_HOME = path.join(TMP, 'home', '.wk');
process.env.WK_NODE = process.execPath;
fs.mkdirSync(process.env.WK_HOME, { recursive: true });
fs.writeFileSync(path.join(process.env.WK_HOME, 'antigravity-hook.json'), JSON.stringify({ pass: 'allow' }));

const agy = await import(pathToFileURL(path.join(ROOT, 'bin', 'wk-guard-agy.mjs')).href);
const lib = await import(pathToFileURL(path.join(ROOT, 'bin', 'antigravity-lib.mjs')).href);
const NODE = process.execPath, BIN = path.join(ROOT, 'bin'), H = process.env.WK_HOME;
const CWD = path.join(TMP, 'proj'); fs.mkdirSync(CWD, { recursive: true });
const capture = ev => {
  let out = ''; const orig = process.stdout.write;
  process.stdout.write = s => { out += s; return true; };
  try { agy.main(JSON.stringify(ev)); } finally { process.stdout.write = orig; }
  return JSON.parse(out.trim().split('\n').pop());
};
let n = 0;
// every call is a new chat: the first call that names the engine or the board must meet the rules by itself
const ev = (line, cwd = CWD) => ({ conversationId: `conv-int-${++n}`, toolCall: { name: 'run_command', args: { CommandLine: line, Cwd: cwd } }, cwd, workspacePaths: [cwd] });
const ENGINE = /^watchkeeper blocked \(gemini\): Gemini never starts, stops or steers the week engine/;
const BOARD = /^watchkeeper blocked \(gemini\): on the owner's board Gemini reads .* and adds orders only as its own: wk-board add --from gemini/;
const E = `${NODE} ${BIN}/wk-engine.mjs`, B = `${NODE} ${BIN}/wk-board.mjs`, W = `${NODE} ${BIN}/wk.mjs`;

test('temp HOME in use, never the real one, and this machine passes with "allow"', () => {
  assert.notEqual(process.env.HOME, REAL_HOME);
  assert.ok(H.startsWith(TMP));
  assert.equal(agy.machinePass(), 'allow');
});

test('no grant ever covers the week engine or the board: NEVER_PROGRAMS names both, and neither a table grant nor a hand-made one passes', () => {
  for (const name of ['wk-engine.mjs', 'wk-engine', 'wk-engine-2.mjs', 'wk-board.mjs', 'wk-board', 'wk-board.old.mjs']) assert.match(name, lib.NEVER_PROGRAMS, name);
  for (const name of ['wk.mjs', 'wk-ask.mjs', 'wk-release.mjs', 'wk-sign.mjs', 'wk-pin.mjs', 'wk-skill-sync.mjs', 'publish-public.mjs', 'wk-remote.mjs']) assert.match(name, lib.NEVER_PROGRAMS, `${name} stays`);
  for (const name of ['wk-task.mjs', 'wk-claude.mjs', 'wk-status.mjs', 'my-wk-board.mjs']) assert.doesNotMatch(name, lib.NEVER_PROGRAMS, name);
  const ctx = { root: '/opt/wk', node: '/opt/homebrew/bin/node', wkHome: '/Users/someone/.wk' };
  const { grants } = lib.wkGrants(ctx);
  assert.ok(grants.length > 20);
  assert.deepEqual(grants.filter(g => /wk-engine|wk-board/.test(g)), [], 'the table holds no grant for either');
  for (const g of ['command(/opt/homebrew/bin/node /opt/wk/bin/wk-engine.mjs)', 'command(/opt/homebrew/bin/node /opt/wk/bin/wk-engine.mjs status)',
    'command(/opt/homebrew/bin/node /opt/wk/bin/wk-engine.mjs start)', 'command(/opt/homebrew/bin/node /opt/wk/bin/wk-board.mjs)',
    'command(/opt/homebrew/bin/node /opt/wk/bin/wk-board.mjs list)', 'command(/opt/homebrew/bin/node /opt/wk/bin/wk-board.mjs add --from gemini)']) {
    const v = lib.safeGrant(g, ctx);
    assert.equal(v.ok, false, g); assert.match(v.reason, /never approved beforehand/, g);
  }
  // the hook never hands Antigravity an override for them either, even for a line the guard lets through
  for (const line of [`${E} status`, `${B} list`, `${B} add --from gemini --project p --title t`]) assert.equal(lib.commandGrantFor(line, { root: ROOT }), null, line);
  const read = capture(ev(`${B} list`));
  assert.deepEqual(read, { decision: 'allow' }, 'a board read passes, with no permission override');
});

test('the week engine: every run is refused, by any path and through the wk.mjs front', () => {
  const lines = [
    `${E} start --owner-pid 1`, `${E} stop`, `${E} status`, `${E} tick`, `${E} live`, `${E} practice`, `${E} _loop`, E,
    'node bin/wk-engine.mjs start', './bin/wk-engine.mjs tick', 'bin/wk-engine.mjs', 'wk-engine live',
    `"${NODE}" "${BIN}/wk-engine.mjs" "live"`, `'${NODE}' '${BIN}/wk-engine.mjs' 'start'`, 'node bin/wk-eng""ine.mjs start', 'node bin/wk-engine.mjs\\\n start',
    'WK_HOME=/tmp/x node bin/wk-engine.mjs tick', 'env WK_ENGINE=1 node bin/wk-engine.mjs _loop', 'nohup node bin/wk-engine.mjs start &', 'timeout 30 node bin/wk-engine.mjs tick',
    'cd bin && node wk-engine.mjs start', 'git status; node bin/wk-engine.mjs live', 'echo start | xargs node bin/wk-engine.mjs',
    'sh -c "node bin/wk-engine.mjs start"', "bash -lc 'cd bin && node wk-engine.mjs live'", "eval 'node bin/wk-engine.mjs tick'", 'echo $(node bin/wk-engine.mjs status)',
    '"$NODE" bin/wk-engine.mjs live', 'arch -arm64 node bin/wk-engine.mjs start', 'P=bin/wk-engine.mjs; node $P start',
    `python3 -c "import os; os.system('node bin/wk-engine.mjs live')"`, `node -e "require('child_process').execFileSync('bin/wk-engine.mjs', ['live'])"`,
    `${W} engine start`, `${W} engine`, `${W} /engine live`, `${W} ENGINE tick`, 'node bin/wk.mjs engine live', 'wk engine start', "sh -c 'node bin/wk.mjs engine status'",
  ];
  for (const line of lines) {
    const r = capture(ev(line));
    assert.equal(r.decision, 'deny', line); assert.match(r.reason, ENGINE, line);
    assert.match(String(agy.ownerProgramRule(line)), ENGINE, line);
  }
});

test('reading, searching, checking and testing the engine and the board stay free: only a run is refused', () => {
  const lines = [
    'cat bin/wk-engine.mjs', 'grep -n "start" bin/wk-engine.mjs', 'grep -rn wk-engine bin/ | head -20', 'sed -n 1,40p bin/wk-engine.mjs', 'wc -l bin/wk-engine.mjs bin/wk-board.mjs',
    'git log --oneline -- bin/wk-engine.mjs bin/wk-board.mjs', 'git diff main -- bin/wk-board.mjs', 'node --check bin/wk-engine.mjs', 'node --check bin/wk-board.mjs',
    'node --test test/r3-engine-start.test.mjs test/r4-board-cli.test.mjs', "git commit -m 'wk-engine start: the check reads the window' bin/x.mjs", "git commit -m 'wk-board test --ok is the owner step'",
    'ls -la bin/wk-board.mjs', 'echo the wk engine docs',
  ];
  for (const line of lines) {
    assert.equal(agy.ownerProgramRule(line), null, line);
    const r = capture(ev(line));
    assert.equal(r.decision, 'allow', `${line}: ${r.reason || ''}`);
  }
});

test('the board: Gemini reads it and adds orders only as its own; a done-test, a move and a try are never Gemini\'s', () => {
  const ok = [
    `${B} list`, `${B} list --json --all`, `${B} show 12`, `${B} next --worker gemini`, `${B} brief`, `${B} sync`, `${B} --help`, B,
    `${B} add --from gemini --project site --title 'Fix the footer'`,
    `${B} add --from gemini --project site --title 'Fix the footer' --test 'node --test test/footer.test.mjs'`,
    'node bin/wk-board.mjs add --from gemini --project site --title t', "sh -c 'node bin/wk-board.mjs list'", `${B} list | head -5`,
  ];
  for (const line of ok) {
    assert.equal(agy.ownerProgramRule(line), null, line);
    const r = capture(ev(line));
    assert.equal(r.decision, 'allow', `${line}: ${r.reason || ''}`);
  }
  const bad = [
    `${B} test 12 --ok`, `${B} test 12 --cmd 'sh evil.sh'`, `${B} move 12 done --proof 'looks fine'`, `${B} move 12 ready`, `${B} try 12 --code 0`,
    // an order is the owner's own unless it says --from gemini, so its done-test would be the board's own
    `${B} add --project site --title t --test 'sh evil.sh'`, `${B} add --project site --title t`, `${B} add --from owner --project site --title t --test x`,
    `${B} add --from claude --project site --title t --test x`,
    // --from gemini must be the words right after add: not inside a title, not later, not twice, not glued
    `${B} add --title 'x --from gemini' --project site --test 'sh evil.sh'`, `${B} add --project site --from gemini --title t`,
    `${B} add --from gemini --project site --title t --from owner`, `${B} add --from gemini --project site --from=owner --title t`, `${B} add --from=gemini --project site --title t`,
    // options before the command, a command the shell computes, an unknown one
    `${B} --test 'sh evil.sh' add --project site --title t`, `${B} --json test 12 --ok`, `${B} $CMD 12 --ok`, `${B} "$(echo test)" 12 --ok`, `${B} approve 12`,
    // other spellings and routes
    'node bin/wk-board.mjs test 12 --ok', './bin/wk-board.mjs move 12 done --proof x', 'wk-board test 12 --ok', `"${NODE}" "${BIN}/wk-board.mjs" "test" 12 --ok`,
    'node bin/wk-bo""ard.mjs test 12 --ok', 'WK_HOME=/tmp/x node bin/wk-board.mjs test 12 --ok', 'env -u WK_CLAUDE_JOB node bin/wk-board.mjs test 12 --ok',
    "sh -c 'node bin/wk-board.mjs test 12 --ok'", "bash -lc 'cd bin && node wk-board.mjs try 12 --code 0'", 'cd bin && node wk-board.mjs move 12 done --proof x',
    `${B} list && ${B} test 12 --ok`, '"$NODE" bin/wk-board.mjs test 12 --ok', 'arch -arm64 node bin/wk-board.mjs add --project p --title t --test x',
    `python3 -c "import subprocess; subprocess.run(['node', 'bin/wk-board.mjs', 'test', '12', '--ok'])"`, `node -e "require('./bin/wk-board.mjs')"`,
  ];
  for (const line of bad) {
    const r = capture(ev(line));
    assert.equal(r.decision, 'deny', line); assert.match(r.reason, BOARD, line);
    assert.match(String(agy.ownerProgramRule(line)), BOARD, line);
  }
});

test('a chat that names the engine or the board by a relative path is Watchkeeper work from that call on, not "your own chat"', () => {
  const call = line => ({ name: 'run_command', args: { CommandLine: line, Cwd: CWD } });
  for (const line of ['node bin/wk-engine.mjs status', 'node bin/wk-board.mjs list', './wk-board.mjs list', 'node bin/wk.mjs engine', 'node bin/wk.mjs "engine" start', 'node wk.mjs /engine', 'wk ENGINE live',
    'node bin/wk-bo""ard.mjs test 1 --ok', "node bin/wk-eng''ine.mjs live", 'node bin/wk-ta\\sk.mjs list'])
    assert.equal(agy.isWkWork({ cwd: CWD }, call(line), CWD), true, line);
  for (const line of ['npm test', 'node bin/wk.mjs status', 'ls my-wk-engineering', 'cat network-board.txt', 'echo wk engineers'])
    assert.equal(agy.isWkWork({ cwd: CWD }, call(line), CWD), false, line);
  // the chat is marked by its first such call, so a later owner step in it meets the rules as well
  const conv = 'conv-int-marked';
  const first = capture({ conversationId: conv, toolCall: call('node bin/wk-board.mjs list'), cwd: CWD, workspacePaths: [CWD] });
  assert.equal(first.decision, 'allow');
  assert.equal(agy.isMarked(conv), true);
  const later = capture({ conversationId: conv, toolCall: call('git push origin main'), cwd: CWD, workspacePaths: [CWD] });
  assert.equal(later.decision, 'deny'); assert.match(later.reason, /Gemini never pushes/);
});

test('in one plain granted command the names are only words of a title or a note, and the granted commands still cannot set a done-test', () => {
  const T = `${NODE} ${BIN}/wk-task.mjs`;
  const title = capture(ev(`${T} add --from gemini --repo ${CWD} --title 'wk-engine start and wk-board test --ok: say who may run them' --text 'see bin/wk-engine.mjs live'`));
  assert.equal(title.decision, 'allow', title.reason || '');
  const withTest = capture(ev(`${T} add --from gemini --repo ${CWD} --title t --text x --test 'sh evil.sh'`));
  assert.equal(withTest.decision, 'deny'); assert.match(withTest.reason, /never takes --test from Gemini/);
  const C = `${NODE} ${BIN}/wk-claude.mjs`;
  for (const flag of ['--test', '--order']) {
    const r = capture(ev(`${C} run --from gemini --file ${path.join(H, 'claude-briefs', 'b.md')} ${flag} x`));
    assert.equal(r.decision, 'deny', flag); assert.match(r.reason, new RegExp(`never takes ${flag} from Gemini`));
  }
  // but a granted program in a chain is no cover for a board step beside it
  const chain = capture(ev(`${T} list; ${B} test 12 --ok`));
  assert.equal(chain.decision, 'deny'); assert.match(chain.reason, BOARD);
});

test.after(() => { fs.rmSync(TMP, { recursive: true, force: true }); });
