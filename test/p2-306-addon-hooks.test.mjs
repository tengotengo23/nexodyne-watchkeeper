// P2-306 (4.0.1): the hooks-only add-on mods/watchkeeper-hooks ran the safety check with CLAUDE_PLUGIN_ROOT set to its own folder
// (Claude Code sets it to the folder of the plugin whose hook runs). bin/lib.mjs then looked for
// mods/watchkeeper-hooks/config/gates.json, which does not exist, failed closed and refused every tool call, reads included, in
// every tab that loaded the add-on (4.0.0, found 8 Dec). Here every command of the add-on's hooks.json runs as Claude Code runs
// it: CLAUDE_PLUGIN_ROOT is the add-on's folder, and ${CLAUDE_PLUGIN_ROOT} in the command is either left to the shell or written
// in by Claude Code before the shell starts. Temporary HOME, WK_HOME and project; skipped on Windows (the commands need /bin/sh).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { MOD_DIR, ROOT } from '../bin/wk-allon.mjs';

const noSh = process.platform === 'win32' ? 'the add-on commands need /bin/sh; on Windows Claude Code runs hooks in Git Bash' : false;
// the 4.0.0 failure in any of its forms: a policy or script looked for inside the add-on, or the check failing
const BAD = /unreadable|failing closed|guard error|check failed|watchkeeper blocked|mods[\\/]watchkeeper-hooks[\\/](?:config|bin|core)\b/i;
const HOOKS = JSON.parse(fs.readFileSync(path.join(MOD_DIR, 'hooks', 'hooks.json'), 'utf8')).hooks;
const COMMANDS = Object.entries(HOOKS).flatMap(([ev, list]) => list.flatMap(e => (e.hooks || []).map(h => ({ ev, command: h.command }))));
const bases = [];

function sandbox() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'p2-306-addon-')));
  bases.push(base);
  const home = path.join(base, 'home'), wk = path.join(home, '.wk'), proj = path.join(base, 'proj');
  fs.mkdirSync(wk, { recursive: true }); fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'a.txt'), 'a\n');
  return { base, home, wk, proj };
}
// the caller's environment without its Watchkeeper and Claude settings; CLAUDE_PLUGIN_ROOT as Claude Code sets it for the add-on
function envFor(sb) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(WK_|CLAUDE_|REPROMPT_)/.test(k)) env[k] = v;
  return { ...env, HOME: sb.home, WK_HOME: sb.wk, CLAUDE_PROJECT_DIR: sb.proj, WK_GRAPHIFY_DEFAULT: '0', CLAUDE_PLUGIN_ROOT: MOD_DIR };
}
// a plain event of each kind; the prompt starts with "raw:" so the prompt hook passes it on as it is
function input(sb, ev, tool = { tool_name: 'Read', tool_input: { file_path: path.join(sb.proj, 'a.txt') } }) {
  return {
    session_id: 'p2-306-addon', cwd: sb.proj, hook_event_name: ev,
    ...(ev === 'PreToolUse' ? tool : {}),
    ...(ev === 'PostToolUse' ? { tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: { stdout: 'a.txt', stderr: '' } } : {}),
    ...(ev === 'UserPromptSubmit' ? { prompt: 'raw: hello' } : {}),
    ...(ev === 'SessionStart' ? { source: 'startup' } : {}),
    ...(ev === 'Stop' ? { stop_hook_active: false } : {}),
  };
}
const MODES = {
  'left to the shell': c => c,
  'written in by Claude Code': c => c.split('${CLAUDE_PLUGIN_ROOT}').join(MOD_DIR),
};
const run = (sb, cmd, data) => spawnSync('/bin/sh', ['-c', cmd], { input: JSON.stringify(data), env: envFor(sb), cwd: sb.proj, encoding: 'utf8', timeout: 90000 });

test.after(() => { for (const b of bases) fs.rmSync(b, { recursive: true, force: true }); });

test('the add-on names every hook event of the plugin, and the safety check first on PreToolUse and Stop', () => {
  assert.deepEqual(Object.keys(HOOKS).sort(), ['PostToolBatch', 'PostToolUse', 'PreToolUse', 'SessionStart', 'Stop', 'SubagentStart', 'SubagentStop', 'UserPromptSubmit']);
  for (const ev of ['PreToolUse', 'Stop']) assert.match(HOOKS[ev][0].hooks[0].command, /bin\/wk-hook\.sh/);
});

for (const [how, fill] of Object.entries(MODES)) {
  test(`every add-on hook finds Watchkeeper's own policy and scripts (${how})`, { skip: noSh }, () => {
    const sb = sandbox();
    for (const { ev, command } of COMMANDS) {
      const cmd = fill(command), r = run(sb, cmd, input(sb, ev)), out = `${r.stdout}\n${r.stderr}`;
      assert.equal(r.error, undefined, `${ev} could not run: ${r.error}`);
      assert.doesNotMatch(out, BAD, `${ev}: ${cmd}\n${out.slice(0, 800)}`);
      assert.equal(r.status, 0, `${ev} exited ${r.status}: ${cmd}\n${out.slice(0, 800)}`);
    }
  });

  test(`through the add-on the guard reads the real policy: an edit of config/gates.json is refused (${how})`, { skip: noSh }, () => {
    const sb = sandbox();
    const pre = COMMANDS.find(c => c.ev === 'PreToolUse').command;
    const policy = path.join(ROOT, 'config', 'gates.json');
    const r = run(sb, fill(pre), input(sb, 'PreToolUse', { tool_name: 'Edit', tool_input: { file_path: policy, old_string: 'a', new_string: 'b' } }));
    assert.equal(r.status, 2, `expected a deny, got ${r.status}: ${r.stderr.slice(0, 400)}`);
    assert.match(r.stderr, /watchkeeper blocked \(policy\)/);
    assert.doesNotMatch(r.stderr, /unreadable|check failed/);
  });
}

test('bin/lib.mjs: a plugin root given with ../ segments resolves to the plain folder, so the policy checks name the real one', { skip: noSh }, () => {
  const code = "import('" + path.join(ROOT, 'bin', 'lib.mjs').replace(/\\/g, '/') + "').then(m => process.stdout.write(JSON.stringify([m.root(), m.policyFile()])))";
  const r = spawnSync(process.execPath, ['-e', code], { env: { ...process.env, CLAUDE_PLUGIN_ROOT: MOD_DIR + '/../../' }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), [ROOT, path.join(ROOT, 'config', 'gates.json')]);
});
