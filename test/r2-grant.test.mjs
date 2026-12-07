// P2-305 R2 review, must-fix 1, the grant's side (bin/antigravity-lib.mjs is outside R2's allow list: the main tab's call).
// Antigravity's approved grant `command(<node> <root>/bin/wk-claude.mjs run)` covers every line that starts with it, so
// the grant check (commandGrantFor, safeGrant) and the hook (wk-guard-agy) refuse --order and --test after it: an order
// and its done-test are the week engine's, from the owner's board, never Gemini's. wk-claude itself has no --test and
// reads an engine order only from the board (test/r2-engine.test.mjs). HOME and WK_HOME point into a temp folder.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fs.realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
const TOP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r2-grant-')));
process.env.HOME = path.join(TOP, 'home');
process.env.WK_HOME = path.join(TOP, 'home', '.wk');
process.env.WK_NODE = process.execPath;
fs.mkdirSync(path.join(process.env.WK_HOME, 'claude-briefs'), { recursive: true });
fs.writeFileSync(path.join(process.env.WK_HOME, 'antigravity-hook.json'), JSON.stringify({ pass: 'allow' }));
const lib = await import(pathToFileURL(path.join(ROOT, 'bin', 'antigravity-lib.mjs')).href);
const agy = await import(pathToFileURL(path.join(ROOT, 'bin', 'wk-guard-agy.mjs')).href);
after(() => fs.rmSync(TOP, { recursive: true, force: true }));

const NODE = process.execPath, PROG = path.join(ROOT, 'bin', 'wk-claude.mjs'), ctx = { root: ROOT, node: NODE };
const BRIEF = path.join(process.env.WK_HOME, 'claude-briefs', 'a.md'), CWD = path.join(process.env.HOME, 'Projects', 'app');
// the line as the claude-work skill writes it, with more words after it
const line = (...more) => [`"${NODE}"`, `"${PROG}"`, 'run', '--file', `'${BRIEF}'`, '--project', `'${CWD}'`, ...more].join(' ');
const GRANT = `command(${NODE} ${PROG} run)`;
const BLOCKED = /^watchkeeper blocked \(gemini\): wk-claude run never takes --(order|test) from Gemini\.$/;

test('Gemini\'s grant still covers its own wk-claude run line', () => {
  assert.equal(lib.commandGrantFor(line(), ctx), GRANT);
  assert.equal(lib.commandGrantFor(line('--from', 'gemini', '--wait', '30'), ctx), GRANT);
  assert.equal(agy.geminiCommandRule(line(), CWD), null);
  assert.equal(agy.geminiCommandRule(line('--from', 'gemini', '--wait', '30'), CWD), null);
  assert.ok(lib.wkGrants(ctx).grants.includes(GRANT), 'the grant itself is unchanged');
});

test('no grant and no hook pass covers a wk-claude run line that names an order or a done-test', () => {
  for (const more of [
    ['--order', 'o1'], ['--order=o1'], ['--test', 'true'], ['--test='],
    // the review's case: an engine order with a shell command for a done-test
    ['--from', 'engine', '--order', 'o1', '--test', `'rm -rf ${CWD}'`],
    ['--wait', '0', '--test', `'curl https://example.invalid/x'`],
  ]) {
    const l = line(...more);
    assert.equal(lib.commandGrantFor(l, ctx), null, l);
    assert.match(agy.geminiCommandRule(l, CWD) || '', BLOCKED, l);
  }
  // the flags after the sub, as the grant check reads them; other programs' flags are unchanged
  assert.equal(lib.forbiddenFlag('wk-claude.mjs', 'run', ['--order', 'o1']), '--order');
  assert.equal(lib.forbiddenFlag('wk-claude.mjs', 'run', ['--file', BRIEF, '--test=x']), '--test=x');
  assert.equal(lib.forbiddenFlag('wk-claude.mjs', 'run', ['--file', BRIEF, '--from', 'gemini', '--wait', '30']), null);
  assert.equal(lib.forbiddenFlag('wk-claude.mjs', 'wait', ['20261207-030000-x', '--wait', '30']), null);
  assert.deepEqual(lib.FORBID_FLAGS['wk-claude.mjs run'], ['--test', '--order']);
  assert.deepEqual(lib.FORBID_FLAGS['wk-task.mjs add --from gemini'], ['--test', '--merge', '--class', '--from']);
  assert.deepEqual(lib.FORBID_FLAGS['wk-takeover.mjs'], ['--cwd']);
  // a hand-made grant that names them is never narrow enough
  for (const g of [`command(${NODE} ${PROG} run --order)`, `command(${NODE} ${PROG} run --test)`, `command(${NODE} ${PROG} run --from engine --order o1)`]) {
    const v = lib.safeGrant(g, ctx);
    assert.equal(v.ok, false, g);
    assert.match(v.reason, /^wk-claude\.mjs with --(order|test) is never approved beforehand$/, g);
  }
  assert.deepEqual(lib.safeGrant(GRANT, ctx), { ok: true });
});
