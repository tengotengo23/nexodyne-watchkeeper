'use strict';
// P2-356: the 80/20 contract in the W panel. New headings, the literal guard (the same vectors as the Python engine),
// and the older headings still read as a contract.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const engine = require('../src/reprompt-engine');
const literals = require('../src/reprompt-literals');
const prefix = require('../src/prompt-prefix');
const orchestrator = require('../src/reprompt-orchestrator');

const VEC = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'test', 'fixtures', 'reprompt-literal-vectors.json'), 'utf8'));
const MESSY = VEC.extract[0].text;
const ORDER = ['## Objective', '## Target Files/Symbols', '## Requirements', '## Constraints & Invariants', '## Verification Gate'];

test('P2-356: the literal finder gives the shared vectors', () => {
  assert.ok(VEC.extract.length >= 10);
  for (const v of VEC.extract) assert.deepEqual(literals.extractLiterals(v.text, true), v.literals, v.text);
});

test('P2-356: the literal guard gives the shared vectors', () => {
  for (const v of VEC.guard) {
    const g = literals.guardLiterals(v.original, v.rewritten);
    assert.deepEqual([g.text, g.found, g.restored], [v.text, v.found, v.restored], v.original);
  }
});

// The review's fixes S3, S4 and S5, as in reprompt/tests/test_p2_356_contract.py.
test('P2-356: a literal inside a longer one is not there; the block follows the Objective and outlives the cut', () => {
  const orig = 'fix src/app.js, read .env, use --force, set x_y and call getUser()';
  const near = '## Objective\nFix it.\n\n## Target Files/Symbols\n- `src/app.json`\n- `.env.local`\n- `--force-with-lease`\n- `max_y`\n- `lib/src/app.js`\n- `getUser().name`\n';
  assert.deepEqual(literals.guardLiterals(orig, near).restored, ['src/app.js', '.env', '--force', 'x_y', 'getUser()']);
  assert.deepEqual(literals.guardLiterals(orig, '## Objective\nFix "src/app.js" (`.env`, --force; x_y: getUser()).').restored, []);
  const body = Array.from({ length: 120 }, (_, i) => `- Requirement ${i + 1}: say one plain thing about the work in a full line.`).join('\n');
  const long = `## Objective\nFix the retry.\n\n## Requirements\n${body}\n\n## Verification Gate\n- Run the tests.\n\n## Budget\n- S.`;
  const g = literals.guardLiterals('fix src/app.js so it retries 250 times, keep --force', long);
  assert.deepEqual(g.restored, ['src/app.js', '250', '--force']);
  const places = ['## Objective', '## Target Files/Symbols', '## Requirements', '## Budget'].map((h) => g.text.indexOf(h));
  assert.ok(places.every((p) => p >= 0) && String(places) === String([...places].sort((a, b) => a - b)), String(places));
  assert.ok(g.text.length > 4000 && g.text.indexOf('`--force`') < 400, 'the restored block sits far above the 4,000-character cut');
  assert.ok(literals.guardLiterals('fix src/app.js', 'Fix the file.').text.startsWith('## Target Files/Symbols\n'));
});

test('P2-356: the finder reads at most 40 literals and 20,000 characters, and no pattern slows down on a long run', () => {
  const many = Array.from({ length: 60 }, (_, i) => `src/f${i}.py`).join(' ');
  const g = literals.guardLiterals(many, '## Objective\nFix them.');
  assert.deepEqual([literals.extractLiterals(many).length, g.found, g.restored.length], [literals.LIT_MAX, 40, 40]);
  const late = 'plain words '.repeat(Math.floor(literals.LIT_SCAN_MAX / 12) + 1) + ' src/late.py';
  assert.deepEqual(literals.extractLiterals(late), []);
  assert.deepEqual(literals.extractLiterals('src/early.py ' + late), ['src/early.py']);
  for (const unit of ['a.', '@a', 'a/', '+a', 'a().', '--a', '"a', 'a_', '1,', '.a-']) {
    const text = unit.repeat(Math.floor(100000 / unit.length));
    const start = Date.now();
    for (const [, pat] of literals.PATTERNS) for (const m of text.matchAll(pat)) void m;
    assert.ok(Date.now() - start < 3000, `${unit}: ${Date.now() - start} ms`);
  }
});

// Review S7: the IDE extension's copy read only `## Goal`, so with the new contract its directives went to the top.
test('P2-356: the IDE extension puts skill directives after the Objective section too', () => {
  const ide = require('../../reprompt/ide-extension/orchestrator.js');
  const judgment = { load_skills: [{ name: 'wk', domain: 'ops', path: 'skills/wk/SKILL.md', tier: 1, repo: 'local' }] };
  for (const body of ['## Objective\nFix it now.\nSecond line.\n\n## Verification Gate\n- Run the tests.', '## Goal\nFix it now.\nSecond line.\n\n## Verification\n- Run the tests.']) {
    const out = ide.injectSkillDirectives(body, judgment);
    const at = out.indexOf('## Skill Directives');
    assert.ok(at > out.indexOf('Second line.') && at < out.indexOf('## Verification'), out);
    assert.equal(out, orchestrator.injectSkillDirectives(body, judgment), 'the same answer as the panel');
  }
});

test('P2-356: the offline contract has the new headings in order and lists the named targets', () => {
  const text = engine.offlineRewrite({ roughPrompt: MESSY, target: 'claude_code', mode: 'balanced' }).rewritten_prompt;
  const places = ORDER.map((h) => text.indexOf(h));
  assert.ok(places.every((p) => p >= 0), JSON.stringify(places));
  assert.deepEqual(places, [...places].sort((a, b) => a - b));
  for (const old of ['## Goal', '## Context & Scope', '## Constraints & Edge Cases']) assert.ok(!text.includes(old), old);
  for (const lit of ['`getUser()`', '`src/api/users.py`', '`--force`', '`.env`', '`DEBUG_MODE`', '`tests/test_users.py`']) assert.ok(text.includes(lit), lit);
  const none = engine.offlineRewrite({ roughPrompt: 'make the sign up page a little friendlier for new people' }).rewritten_prompt;
  assert.match(none, /None named: locate them before editing\./);
  const concise = engine.offlineRewrite({ roughPrompt: 'fix the login bug. add a test.', mode: 'concise' }).rewritten_prompt;
  assert.match(concise, /## Objective\n[\s\S]*## Requirements\n[\s\S]*## Verification Gate\n/);
});

test('P2-356: the offline contract never changes an identifier, a flag, a dotfile or Georgian', () => {
  const text = engine.offlineRewrite({ roughPrompt: 'getUser returns null. --force must stay off. .env holds the key name.' }).rewritten_prompt;
  for (const line of ['- getUser returns null', '- --force must stay off', '- .env holds the key name']) assert.ok(text.includes(line), line);
  assert.ok(!text.includes('GetUser') && !text.includes('Force must'));
  for (const v of VEC.cap) {
    if (!v.in) continue;
    const out = engine.offlineRewrite({ roughPrompt: v.in, mode: 'concise' }).rewritten_prompt;
    assert.ok(out.startsWith(`## Objective\n${v.out}\n`), `${v.in} -> ${out.split('\n')[1]}`);
  }
});

test('P2-356: the model is told the 80/20 form and the literal rule', () => {
  const sp = engine.buildSystemPrompt('claude_code', 'balanced');
  for (const needle of ['80/20 FORM', 'LITERALS', '`## Verification Gate`', '`## Target Files/Symbols`', 'at most 20 words']) assert.ok(sp.includes(needle), needle);
  assert.ok(!sp.includes('`## Goal`'));
});

test('P2-356: both contract forms are loop text, and skill directives land after the whole first section', () => {
  const NEW = '## Objective\nFix it now.\nSecond line.\n\n## Verification Gate\n- Run the tests.';
  const OLD = '## Goal\nFix it now.\nSecond line.\n\n## Verification\n- Run the tests.';
  assert.equal(prefix.isLoopText(NEW), true);
  assert.equal(prefix.isLoopText(OLD), true);
  assert.equal(prefix.isLoopText('## Objective\nonly a heading'), false);
  const judgment = { load_skills: [{ name: 'wk', domain: 'ops', path: 'skills/wk/SKILL.md', tier: 1, repo: 'local' }] };
  for (const body of [NEW, OLD]) {
    const out = orchestrator.injectSkillDirectives(body, judgment);
    const at = out.indexOf('## Skill Directives');
    assert.ok(at > out.indexOf('Second line.'), 'the directives follow the section text, not its heading line');
    assert.ok(at < out.indexOf('## Verification'), out);
  }
});
