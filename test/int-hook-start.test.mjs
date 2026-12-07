// P2-305 INT (review of R1, should-fixes 1 and 2): how the safety check starts, and that the owner sees a check that failed.
//  - hooks/hooks.json no longer calls a bare "node", which only PATH finds: bin/wk-hook.sh looks for node as Watchkeeper's other
//    starters do (WK_NODE, PATH, the usual places) and runs bin/wk-hook.mjs with the same words.
//  - With no node anywhere nothing goes through, in the first week too; a stop is blocked once per turn.
//  - A check that itself fails in a tab's first week is let through (PLAN R1) with a warning in plain words; the doctor then
//    counts the call and fails, so the owner sees it outside that tab too.
// Temporary HOME, WK_HOME and project. The starter is a shell script: its tests are skipped on Windows, where Claude Code runs
// hooks in Git Bash (README, "Linux and Windows"); the two text tests run everywhere.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STARTER = path.join(ROOT, 'bin', 'wk-hook.sh');
const WK = path.join(ROOT, 'bin', 'wk.mjs');
const noSh = process.platform === 'win32' ? 'bin/wk-hook.sh needs /bin/sh; on Windows Claude Code runs its hooks in Git Bash' : false;
const bases = [];

function sandbox() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'int-hook-start-')));
  bases.push(base);
  const home = path.join(base, 'home'), wk = path.join(home, '.wk'), proj = path.join(base, 'proj');
  fs.mkdirSync(wk, { recursive: true }); fs.mkdirSync(proj, { recursive: true });
  return { base, home, wk, proj };
}
// the caller's environment without its Watchkeeper and Claude settings (a job's WK_CLAUDE_JOB, for one, would change the rules)
function envFor(sb, extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(WK_|CLAUDE_|REPROMPT_)/.test(k)) env[k] = v;
  return { ...env, HOME: sb.home, WK_HOME: sb.wk, CLAUDE_PROJECT_DIR: sb.proj, WK_GRAPHIFY_DEFAULT: '0', ...extra };
}
const sh = (script, args, { env, input = '', cwd } = {}) => spawnSync('/bin/sh', [script, ...args], { input, env, cwd, encoding: 'utf8', timeout: 60000 });
const call = (sb, tool, input) => ({ session_id: 'int', cwd: sb.proj, hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input });
// a stand-in "node": prints its label, then its arguments, one per line
function fakeNode(dir, label) {
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'node');
  fs.writeFileSync(f, `#!/bin/sh\nprintf '%s\\n' ${label} "$@"\n`, { mode: 0o755 });
  return f;
}
// a copy of the starter whose three fixed places are this test's own, so the result does not depend on where this machine keeps
// node. Its folder has a space in its name: the starter quotes its own path.
function starterCopy(sb, places) {
  const src = fs.readFileSync(STARTER, 'utf8');
  const a = ' /opt/homebrew/bin/node /usr/local/bin/node ', b = ' /usr/bin/node)';
  assert.equal(src.split(a).length, 2, 'the first two fixed places, once');
  assert.equal(src.split(b).length, 2, 'the last fixed place, once');
  const dir = path.join(sb.base, 'plugin dir', 'bin');
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'wk-hook.sh');
  fs.writeFileSync(f, src.replace(a, ` "${places[0]}" "${places[1]}" `).replace(b, ` "${places[2]}")`));
  return f;
}

test('hooks.json: no hook command starts a bare node; the safety check starts through /bin/sh and bin/wk-hook.sh', () => {
  const h = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks;
  const all = Object.values(h).flatMap(list => list.flatMap(e => e.hooks.map(x => x.command)));
  assert.ok(all.length >= 9, `${all.length} hook commands`);
  for (const c of all) assert.doesNotMatch(c, /(?:^|[;&|(]\s*)node\b/, c);
  const P = '${CLAUDE_PLUGIN_ROOT}';
  assert.equal(h.PreToolUse[0].hooks[0].command, `/bin/sh "${P}/bin/wk-hook.sh" PreToolUse`);
  assert.equal(h.PreToolUse[0].hooks[0].onFailure, 'block');
  assert.equal(h.Stop[0].hooks[0].command, `/bin/sh "${P}/bin/wk-hook.sh" Stop --then "${P}/core/hook_bus.py"`);
  assert.ok(fs.statSync(STARTER).isFile());
});

test('the starter looks for node as wk-run does: WK_NODE, PATH, then the same places in the same order', async () => {
  const { WK_RUN } = await import(pathToFileURL(path.join(ROOT, 'bin', 'antigravity-bundle.mjs')).href);
  const mine = fs.readFileSync(STARTER, 'utf8').split('\n'), run = WK_RUN.split('\n');
  const pick = run.find(l => l.startsWith('pick() '));
  const search = run.find(l => l.trim().startsWith('node) ')).trim().slice('node) '.length).split('; need=')[0];
  assert.match(pick, /\[ -f "\$c" \] && \[ -x "\$c" \]/);
  assert.match(search, /^bin=\$\(pick "\$\{WK_NODE:-\}" "\$\(command -v node 2>\/dev\/null\)" \/opt\/homebrew\/bin\/node \/usr\/local\/bin\/node .*\/usr\/bin\/node\)$/);
  assert.ok(mine.includes(pick), 'the same pick()');
  assert.ok(mine.includes(search), 'the same search line');
});

test('the order: WK_NODE first, then PATH, then the fixed places; every word goes on to wk-hook.mjs as it came', { skip: noSh }, () => {
  const sb = sandbox();
  const one = fakeNode(path.join(sb.base, 'one'), 'one'), two = fakeNode(path.join(sb.base, 'two'), 'two');
  const three = fakeNode(path.join(sb.base, 'three'), 'three'), four = fakeNode(path.join(sb.base, 'four'), 'four');
  const last = path.join(sb.base, 'last', 'node'), volta = path.join(sb.home, '.volta', 'bin');
  const starter = starterCopy(sb, [three, four, last]);
  const hookFile = path.join(path.dirname(starter), 'wk-hook.mjs');
  const go = (env, args = ['PreToolUse']) => sh(starter, args, { env: { HOME: sb.home, PATH: '/nonexistent', ...env } });
  const first = (env, args) => { const r = go(env, args); assert.equal(r.status, 0, r.stderr); return r.stdout.split('\n')[0]; };
  const withPath = { PATH: path.dirname(two) };
  assert.equal(go({ WK_NODE: one, ...withPath }).stdout, `one\n${hookFile}\nPreToolUse\n`);
  assert.equal(go(withPath).stdout, `two\n${hookFile}\nPreToolUse\n`);
  assert.equal(go({}).stdout, `three\n${hookFile}\nPreToolUse\n`);
  // a WK_NODE that is no program is passed over: a missing file, a folder, a file that may not run
  const plain = path.join(sb.base, 'plain-node');
  fs.writeFileSync(plain, 'x', { mode: 0o644 });
  for (const bad of [path.join(sb.base, 'missing', 'node'), sb.base, plain, '']) assert.equal(first({ WK_NODE: bad, ...withPath }), 'two', `WK_NODE=${bad}`);
  // the fixed places, one after the other
  fs.rmSync(three); assert.equal(first({}), 'four');
  fs.rmSync(four); fakeNode(volta, 'volta'); assert.equal(first({}), 'volta');
  fs.rmSync(path.join(volta, 'node')); fakeNode(path.dirname(last), 'last'); assert.equal(first({}), 'last');
  // every word goes on, spaces and an empty word too
  const words = ['Stop', '--then', path.join(sb.base, 'a folder', 'hook_bus.py'), 'two  spaces', '', '$HOME'];
  assert.equal(go({ WK_NODE: one }, words).stdout, ['one', hookFile, ...words].join('\n') + '\n');
  // --node names the choice and starts nothing
  const asked = go({ WK_NODE: one }, ['--node']);
  assert.deepEqual([asked.status, asked.stdout], [0, one + '\n']);
  assert.deepEqual([go({}, ['--node']).stdout], [last + '\n']);
});

test('no node anywhere: no tool call goes through, a read neither, and a stop is blocked once per turn', { skip: noSh }, () => {
  const sb = sandbox();
  const nowhere = path.join(sb.base, 'nowhere');
  const starter = starterCopy(sb, ['a', 'b', 'c'].map(d => path.join(nowhere, d, 'node')));
  const env = { HOME: sb.home, WK_HOME: sb.wk, PATH: '/nonexistent' };
  const read = JSON.stringify(call(sb, 'Read', { file_path: path.join(sb.proj, 'a.txt') }));
  const blocked = /^watchkeeper blocked \(check failed\): no Node\.js was found to run the safety check \(looked at WK_NODE, PATH, \/opt\/homebrew\/bin, \/usr\/local\/bin, ~\/\.volta\/bin and \/usr\/bin\)\. Install Node\.js 20 or newer \(nodejs\.org\) or set WK_NODE, then start a new session\.\n$/;
  let r = sh(starter, ['PreToolUse'], { env, input: read });
  assert.deepEqual([r.status, r.stdout], [2, '']);
  assert.match(r.stderr, blocked);
  r = sh(starter, ['PreToolUse'], { env: { ...env, WK_NODE: path.join(nowhere, 'node') }, input: read });
  assert.equal(r.status, 2, 'a WK_NODE that names no program does not help');
  // Stop: blocked the first time, let through when this stop was blocked once already (stop_hook_active), as bin/wk-hook.mjs does
  const stop = more => ({ session_id: 'int', cwd: sb.proj, hook_event_name: 'Stop', ...more });
  const stopRun = input => sh(starter, ['Stop', '--then', path.join(sb.base, 'hook_bus.py')], { env, input });
  r = stopRun(JSON.stringify(stop({ stop_hook_active: false })));
  assert.equal(r.status, 2);
  assert.match(r.stderr, blocked);
  r = stopRun('');
  assert.equal(r.status, 2, 'no input: blocked');
  // the words inside a text do not count: JSON writes a quote inside a string as \"
  r = stopRun(JSON.stringify(stop({ last_assistant_message: 'the docs say "stop_hook_active":true and "stop_hook_active": true', stop_hook_active: false })));
  assert.equal(r.status, 2);
  for (const input of [JSON.stringify(stop({ stop_hook_active: true })), JSON.stringify(stop({ stop_hook_active: true }), null, 2), JSON.stringify(stop({ stop_hook_active: true })).replace('{', '{\n')]) {
    r = stopRun(input);
    assert.equal(r.status, 0, input);
    assert.match(r.stderr, /^watchkeeper: no Node\.js was found to run the safety check .* The stop goes through: this stop was blocked once already\.\n$/);
    assert.equal(r.stdout, '');
  }
  r = sh(starter, ['--node'], { env });
  assert.deepEqual([r.status, r.stdout], [127, '']);
  assert.equal(fs.existsSync(path.join(sb.wk, 'hook-first-run')), false, 'the check never ran, so its first week has not begun');
});

test('as hooks.json starts it, with no node on PATH: the real check runs; a read passes, a write to .env is refused, the Stop switch holds', { skip: noSh }, () => {
  const sb = sandbox();
  const h = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks;
  const cmd = h.PreToolUse[0].hooks[0].command.replaceAll('${CLAUDE_PLUGIN_ROOT}', ROOT);
  const env = { HOME: sb.home, WK_HOME: sb.wk, CLAUDE_PROJECT_DIR: sb.proj, PATH: '/nonexistent', WK_NODE: process.execPath, WK_GRAPHIFY_DEFAULT: '0' };
  const pre = ev => spawnSync('/bin/sh', ['-c', cmd], { input: JSON.stringify(ev), env, cwd: sb.proj, encoding: 'utf8', timeout: 60000 });
  let r = pre(call(sb, 'Read', { file_path: path.join(sb.proj, 'a.txt') }));
  assert.equal(r.status, 0, r.stderr);
  r = pre(call(sb, 'Write', { file_path: path.join(sb.proj, '.env'), content: 'A=1' }));
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^watchkeeper blocked \(path\): /);
  fs.writeFileSync(path.join(sb.wk, 'KILL'), '');
  r = pre(call(sb, 'Write', { file_path: path.join(sb.proj, 'a.txt'), content: 'hello' }));
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^watchkeeper blocked \(kill\): /);
  fs.rmSync(path.join(sb.wk, 'KILL'));
  assert.equal(sh(STARTER, ['--node'], { env }).stdout, process.execPath + '\n');
});

test("a check that itself fails in a tab's first week goes through with a plain warning; the doctor then counts the call and fails", { skip: noSh }, () => {
  const sb = sandbox();
  const env = envFor(sb, { WK_NODE: process.execPath });
  const doctor = (...flags) => spawnSync(process.execPath, [WK, 'doctor', '--workspace', sb.proj, ...flags], { env, cwd: sb.proj, encoding: 'utf8', timeout: 120000 });
  const report = () => { const r = doctor('--json'); return { code: r.status, ...JSON.parse(r.stdout) }; };
  const write = JSON.stringify(call(sb, 'Write', { file_path: path.join(sb.proj, 'a.txt'), content: 'hello' }));
  const log = path.join(sb.wk, 'logs', 'hook-errors.log');
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  let d = report();
  assert.deepEqual([d.code, d.ok], [0, true]);
  assert.deepEqual(d.checks.slice(0, 4).map(c => c.name), ['safety_check_tabs', 'safety_check_jobs', 'safety_check_node', 'safety_check_first_week']);
  assert.equal(d.checks[2].ok, true);
  assert.match(d.checks[2].detail, new RegExp(`^the safety check starts with ${esc(process.execPath)}[, ]`));
  assert.deepEqual([d.checks[3].ok, d.checks[3].detail], [true, 'the safety check has not run on this Mac yet; no call went through unchecked in the last 7 days']);

  // a run that works starts the first week
  let r = sh(STARTER, ['PreToolUse'], { env, input: write, cwd: sb.proj });
  assert.deepEqual([r.status, r.stdout], [0, ''], r.stderr);
  d = report();
  assert.equal(d.ok, true);
  assert.match(d.checks[3].detail, /^first week, until \d{4}-\d\d-\d\d: in your tabs a check that itself fails is logged and let through with a warning; after that it blocks; no call went through unchecked in the last 7 days$/);

  // the check itself fails: the call goes through, and the owner is told in plain words which call was not checked
  const crash = { ...env, WK_HOOK_TEST_CRASH: '1' };
  r = sh(STARTER, ['PreToolUse'], { env: crash, input: write, cwd: sb.proj });
  assert.equal(r.status, 0, r.stderr);
  assert.match(JSON.parse(r.stdout).systemMessage, new RegExp('^Watchkeeper warning: this Write call was not checked\\. The safety check itself failed \\(test crash \\(WK_HOOK_TEST_CRASH=1\\)\\)\\. '
    + `Until \\d{4}-\\d\\d-\\d\\d, its first week on this Mac, a check that fails is only logged \\(${esc(log)}\\) and the call goes through; after that it blocks\\. `
    + 'The Stop switch still works\\. To see the state: /wk doctor\\.$'));
  r = sh(STARTER, ['Stop'], { env: crash, input: JSON.stringify({ session_id: 'int', cwd: sb.proj, hook_event_name: 'Stop', stop_hook_active: false }), cwd: sb.proj });
  assert.equal(r.status, 0, r.stderr);
  assert.match(JSON.parse(r.stdout).systemMessage, /^Watchkeeper warning: this stop was not checked \(no evidence check\)\. The safety check itself failed \(.+\)\. Until \d{4}-\d\d-\d\d, its first week on this Mac, a check that fails is only logged \(.+\) and the stop goes through; after that it blocks\. To see the state: \/wk doctor\.$/);
  // a tool name is shown cleaned and cut; without one the warning says "this call"
  r = sh(STARTER, ['PreToolUse'], { env: crash, input: JSON.stringify(call(sb, 'mcp__x__do it\n"now"' + 'y'.repeat(200), {})), cwd: sb.proj });
  assert.match(JSON.parse(r.stdout).systemMessage, /^Watchkeeper warning: this mcp__x__doitnowy{45} call was not checked\. /);
  r = sh(STARTER, ['PreToolUse'], { env: crash, input: '{}', cwd: sb.proj });
  assert.match(JSON.parse(r.stdout).systemMessage, /^Watchkeeper warning: this call was not checked\. /);

  d = report();
  assert.deepEqual([d.code, d.ok, d.checks[3].ok], [1, false, false]);
  assert.match(d.checks[3].detail, new RegExp(`^first week, until \\d{4}-\\d\\d-\\d\\d: .*; 4 calls went through unchecked in the last 7 days, the last on \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC \\(${esc(log)}\\)$`));
  const plain = doctor();
  assert.equal(plain.status, 1);
  assert.match(plain.stdout, /^Watchkeeper Doctor: FAIL$/m);
  assert.match(plain.stdout, /^ {2}\[FAIL\] safety_check_first_week: first week, until .* 4 calls went through unchecked in the last 7 days, /m);
  assert.match(plain.stdout, /^ {2}\[(?:OK|WARN)\] safety_check_node: the safety check starts with /m);   // WARN where only PATH or WK_NODE finds node

  // inside a job the same failure blocks from the first day: counted as blocked, not as unchecked
  r = sh(STARTER, ['PreToolUse'], { env: { ...crash, WK_CLAUDE_JOB: 'job-1' }, input: write, cwd: sb.proj });
  assert.equal(r.status, 2);
  d = report();
  assert.match(d.checks[3].detail, /; 4 calls went through unchecked in the last 7 days, .*\); the check failed and blocked 1 time$/);
  // and the Stop switch comes before the part that failed: while it is on, the write is refused, failing check or not
  fs.writeFileSync(path.join(sb.wk, 'KILL'), '');
  r = sh(STARTER, ['PreToolUse'], { env: crash, input: write, cwd: sb.proj });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^watchkeeper blocked \(kill\): /);
});

test.after(() => { for (const b of bases) fs.rmSync(b, { recursive: true, force: true }); });
