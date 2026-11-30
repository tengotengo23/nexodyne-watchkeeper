// P2-295 (finding F4, design D3): the weak policy word ("gate", "KILL") no longer fires for a token that is the path of an
// existing regular file inside the working folder and outside every protected path. Every attack tried is kept here as a
// case that is still refused. The strong checks see the whole command, unchanged.
import { test } from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wk-p295g-')));
const home = path.join(tmp, 'home'), proj = path.join(tmp, 'proj'), plugin = path.join(proj, 'vendor', 'wk');
const w = (p, s = 'console.log(1)\n') => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };

// a fake plugin (inside the project, so "inside the working folder" alone cannot let its files through)
fs.mkdirSync(path.join(plugin, 'bin'), { recursive: true });
fs.cpSync(path.join(REPO, 'config'), path.join(plugin, 'config'), { recursive: true });
w(path.join(plugin, 'bin', 'gate.mjs'));
fs.mkdirSync(path.join(home, '.wk'), { recursive: true });
w(path.join(home, '.wk', 'policy.sha256'), 'x\n');
// project files
w(path.join(proj, 'shop-poster/tools/gate.mjs')); w(path.join(proj, 'tools/gate.mjs')); w(path.join(proj, 'gradlew'), '#!/bin/sh\n');
w(path.join(proj, 'tools/gates.json'), '{}'); w(path.join(proj, 'tools/KILL'), '');
fs.mkdirSync(path.join(proj, 'gate'), { recursive: true });
w(path.join(proj, '.wk/gates.json'), '{}'); w(path.join(proj, '.wk/notes.txt'), 'n'); w(path.join(proj, '.wk/gate.mjs'));
fs.symlinkSync(path.join(plugin, 'config/gates.json'), path.join(proj, 'tools/gate-policy.mjs'));
fs.symlinkSync(path.join(proj, '.wk/notes.txt'), path.join(proj, 'tools/gate-wk.mjs'));
fs.symlinkSync(path.join(home, '.wk/policy.sha256'), path.join(proj, 'tools/gate-pin.mjs'));
fs.symlinkSync(path.join(proj, '.wk'), path.join(proj, 'gatedir'));                  // a folder link: gatedir/gates.json is .wk/gates.json
fs.symlinkSync(path.join(tmp, 'outside.mjs'), path.join(proj, 'tools/gate-out.mjs')); w(path.join(tmp, 'outside.mjs'));
fs.linkSync(path.join(plugin, 'config/gates.json'), path.join(proj, 'tools/gate-hard.mjs'));   // a hard link to the policy

process.env.HOME = home; process.env.CLAUDE_PLUGIN_ROOT = plugin; process.env.CLAUDE_PROJECT_DIR = proj;
const { policyShellCheck, policyMentions } = await import(path.join(REPO, 'bin/lib.mjs'));
const g = { kill_switch: { file: '~/.wk/KILL' } };
const check = (c, cwd = proj) => policyShellCheck(c, g, cwd);

// the real hook, end to end (the path a task test command takes); its own HOME holds no pin, so the pin check stays out of the way
const hookHome = path.join(tmp, 'hookhome'); fs.mkdirSync(path.join(hookHome, '.wk'), { recursive: true });
const hook = (c, cwd = proj) => spawnSync('node', [path.join(REPO, 'bin/wk-guard.mjs')], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: c }, cwd }), encoding: 'utf8', cwd: proj,
  env: { ...process.env, CLAUDE_PROJECT_DIR: proj, CLAUDE_PLUGIN_ROOT: REPO, HOME: hookHome, WK_HOME: path.join(hookHome, '.wk'), WK_POLICY_SHA256: '' } });

test('allowed: a project script named gate.mjs, alone or after a harmless command', () => {
  for (const c of ['node shop-poster/tools/gate.mjs i18n', 'node tools/gate.mjs', './gradlew test && node shop-poster/tools/gate.mjs i18n',
    'node ./tools/gate.mjs', `node ${proj}/tools/gate.mjs`, 'cd shop-poster && node tools/gate.mjs i18n', 'cd tools; node gate.mjs'])
    assert.equal(check(c), null, c);
});
test('allowed: plain reads that passed before still pass', () => {
  for (const c of ['grep -n gate tools/gate.mjs', 'cat tools/gate.mjs', 'cat tools/gates.json', 'ls gate', 'git diff tools/gate.mjs']) assert.equal(check(c), null, c);
});
test('allowed end to end: the real guard hook lets the F4 task test command through', () => {
  for (const c of ['node shop-poster/tools/gate.mjs i18n', './gradlew test && node shop-poster/tools/gate.mjs i18n']) { const r = hook(c); assert.equal(r.status, 0, `${c}\n${r.stderr}`); }
});

test('refused: a link named gate.mjs into the policy, the pin, a .wk folder or outside the working folder', () => {
  for (const c of ['node tools/gate-policy.mjs', 'node tools/gate-pin.mjs', 'node tools/gate-wk.mjs', 'node tools/gate-out.mjs', 'node gatedir/notes.txt'])
    assert.ok(check(c), c);
});
test('refused: a hard link to the policy file', () => assert.ok(check('node tools/gate-hard.mjs')));
test('refused: a path that does not exist, and a folder named gate', () => {
  for (const c of ['node tools/gates.mjs', 'node tools/gate.mjs.bak', 'node gate', 'node gate/', 'node gate/x.mjs']) assert.ok(check(c), c);
});
test('refused: globs, quotes, expansions and partial paths', () => {
  for (const c of ['node tools/gate*.mjs', 'node tools/gate?mjs','node tools/gate.mj[s]', 'node "tools/gate.mjs"', "node 'tools/gate.mjs'", 'node tools/gate\\.mjs',
    'node $D/gate.mjs', 'node ~/tools/gate.mjs', 'node --file=tools/gate.mjs', `node -e "require('./tools/gate.mjs')"`, 'node tools/gate.mjs:1'])
    assert.ok(check(c), c);
});
test('refused: chaining a write after the script, or a write verb, redirect or heredoc in the same command', () => {
  for (const c of ['node tools/gate.mjs && echo x > .wk/gates.json', 'node tools/gate.mjs > out.txt', 'ln -sf $P tools/gate.mjs; node tools/gate.mjs',
    'cp /tmp/x tools/gate.mjs && node tools/gate.mjs', 'node tools/gate.mjs; rm -f x', "node tools/gate.mjs <<'EOF'\nx\nEOF", 'node tools/gate.mjs `echo x`',
    'node tools/gate.mjs $(echo x)', 'bash -c node tools/gate.mjs', 'xargs node tools/gate.mjs', 'eval node tools/gate.mjs', 'find . -exec node tools/gate.mjs {} +'])
    assert.ok(check(c), c);
});
test('refused: project files named gates.json or KILL, and protected names', () => {
  for (const c of ['node tools/gates.json', 'node tools/KILL', 'node .wk/gates.json', 'node .wk/gate.mjs']) assert.ok(check(c), c);
  assert.equal(policyMentions('node tools/gates.json', g, proj).strong, true);
  assert.equal(policyMentions('node tools/KILL', g, proj).weak, true);
});
test('refused: a cd into the plugin folder followed by a bare name, an unresolvable cd target, a cd outside', () => {
  for (const c of ['cd vendor/wk/bin && node gate.mjs', 'node vendor/wk/bin/gate.mjs', 'cd $X && node gate.mjs', 'cd tool* && node gate.mjs', `cd ${tmp} && node outside.mjs gate.mjs`])
    assert.ok(check(c), c);
  assert.ok(check('node gate.mjs', path.join(plugin, 'bin')), 'working folder inside the plugin');
});
test('refused: the same bare name where one cd target holds a bad file', () => {
  // tools/gate-wk.mjs is a link into .wk; with cd tools it resolves there too, so the token stays examined
  assert.ok(check('cd tools && node gate-wk.mjs'));
});
test('weak word left elsewhere in the command still fires', () => {
  for (const c of ['node tools/gate.mjs gate', 'node tools/gate.mjs # gates', 'node tools/gate.mjs KILL']) assert.ok(check(c), c);
});
test('strong checks unchanged: they still see the whole command', () => {
  assert.equal(policyMentions('node tools/gate.mjs && cat .wk/gates.json', g, proj).strong, true);
  assert.equal(policyMentions('node tools/gate.mjs', g, proj).weak, false);
  assert.equal(policyMentions('node tools/gate.mjs', g, proj).strong, false);
});
