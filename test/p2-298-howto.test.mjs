// P2-298: the short how-to after install. One text (config/howto.json, read by bin/howto-lib.mjs) that wk setup, wk help and
// the Antigravity installs print. A temp HOME and WK_HOME for every run: the real ~/.gemini, ~/.claude and ~/.wk are never
// touched; nothing runs agy or Antigravity. (wk-graphify install: test/graphify.test.mjs; the start hook: tests/test_p2_298_howto.py.)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { howto, howtoText, HOWTO_FILE } from '../bin/howto-lib.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wk-298h-'));
function sandbox() {
  const base = tmp(), home = path.join(base, 'home');
  fs.mkdirSync(home);
  const env = { ...process.env, HOME: home, WK_HOME: path.join(home, '.wk'), WK_NODE: process.execPath, WK_ALLON: '0' };  // P2-306: no real installers from a sandbox
  delete env.CLAUDE_PLUGIN_ROOT;
  const run = (bin, args) => spawnSync(process.execPath, [path.join(root, 'bin', bin), ...args], { cwd: base, env, encoding: 'utf8' });
  return { base, home, run };
}
const TEXT = howtoText();
const TITLE = 'How to use Watchkeeper';

test('the file: a whole edition, five short numbered steps that name the real buttons and commands', () => {
  const h = howto();
  assert.equal(HOWTO_FILE, path.join(root, 'config', 'howto.json'));
  assert.equal(h.title, TITLE);
  assert.ok(Number.isInteger(h.edition) && h.edition >= 1);
  assert.equal(h.steps.length, 5);
  assert.ok(h.steps.every(s => s.length <= 300));
  assert.deepEqual(TEXT.split('\n').map(l => l.slice(0, 3)), ['How', '1. ', '2. ', '3. ', '4. ', '5. ']);
  for (const words of ['Start the next task in a new chat', 'Set up for the App', '/wk task "', '"Watchkeeper queue check"', '/wk stop', '/wk go']) assert.ok(TEXT.includes(words), words);
  assert.ok(!/enabled|agentapi/.test(TEXT), 'no setting names and no tools the owner never types');
});

test('an odd file gives no how-to; the text is cleaned and cut', () => {
  const d = tmp(), f = path.join(d, 'howto.json');
  const read = j => { fs.writeFileSync(f, typeof j === 'string' ? j : JSON.stringify(j)); return howto(f); };
  assert.equal(howto(path.join(d, 'missing.json')), null);
  for (const bad of ['not json', 'null', '[1]', { edition: 0, steps: ['a'] }, { edition: '1', steps: ['a'] }, { edition: true, steps: ['a'] },
    { edition: 1.5, steps: ['a'] }, { edition: 1, steps: [] }, { edition: 1, steps: [' ', 5] }, { edition: 1 }]) assert.equal(read(bad), null, JSON.stringify(bad));
  const h = read({ edition: 2, title: '  Hi\u0007there ' + 'x'.repeat(200), steps: ['a\u0000\u001bb', 'c'.repeat(400), ...Array(10).fill('d')] });
  assert.deepEqual([h.edition, h.title.length, h.title.slice(0, 10), h.steps.length, h.steps[0], h.steps[1].length], [2, 80, 'Hi there x', 8, 'a b', 300]);
  assert.equal(read({ edition: 1, steps: ['only'] }).title, TITLE);
  assert.equal(howtoText(null), '');
  assert.equal(howtoText({ edition: 1, title: 'T', steps: ['a', 'b'] }), 'T\n1. a\n2. b');
});

test('wk help and wk --help start with the how-to; wk setup ends with it, a dry run prints none', () => {
  const s = sandbox();
  for (const a of ['help', '--help']) {
    const r = s.run('wk.mjs', [a]);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.startsWith(`${TEXT}\n\n`), a);
  }
  let r = s.run('wk.mjs', ['setup', '--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.stdout.includes(TITLE));
  r = s.run('wk.mjs', ['setup']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.trimEnd().endsWith(TEXT), r.stdout);
});

test('the Antigravity installs print it after a real install or update only: not on a dry run, when up to date or with --json', () => {
  const s = sandbox();
  let r = s.run('wk-antigravity.mjs', ['install', '--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.stdout.includes(TITLE));
  r = s.run('wk-antigravity.mjs', ['install']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.trimEnd().endsWith(TEXT), r.stdout);
  r = s.run('wk-antigravity.mjs', ['install']);
  assert.match(r.stdout, /already up to date/);
  assert.ok(!r.stdout.includes(TITLE));
  r = sandbox().run('wk-antigravity.mjs', ['install', '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).state, 'installed');
  r = sandbox().run('wk-ask-claude.mjs', ['install-antigravity']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.trimEnd().endsWith(TEXT), r.stdout);
});
