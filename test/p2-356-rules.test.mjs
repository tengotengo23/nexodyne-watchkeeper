// P2-356: the Antigravity rules after the 80/20 protocol. Four rules are always on and stay inside a pinned byte budget;
// two reference rules load on demand (trigger: model_decision); every trigger is one of the four snake_case values
// (Antigravity silently drops any other spelling); the protocol follows its own sentence limit; each rule sits in one place.
// A temp HOME for the install; the real ~/.gemini and ~/.wk are never touched; nothing runs agy.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.join(here, '..');
const DIR = path.join(root, 'antigravity', 'plugins', 'watchkeeper', 'rules');
const read = n => fs.readFileSync(path.join(DIR, n), 'utf8');
const front = s => { const m = /^---\n([\s\S]*?)\n---\n/.exec(s); assert.ok(m, 'front matter'); return Object.fromEntries(m[1].split('\n').filter(l => /^[a-z_]+:/.test(l)).map(l => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).trim()])); };
const body = s => s.replace(/^---\n[\s\S]*?\n---\n/, '');
const ALWAYS = ['bedrock.md', 'protocol.md', 're-prompt.md', 'watchkeeper.md'];
const ON_DEMAND = ['graphify.md', 're-prompt-prefixes.md'];
const BUDGET = 12500;   // bytes; 4.0.2 carried 10,469 in four always-on rules, before the protocol existed

// One sentence per item: a code span counts as one word; ".", "!", "?", ":" and ";" end a sentence.
function sentences(text) {
  const out = [];
  for (let line of body(text).replace(/`[^`\n]*`/g, 'CODE').split('\n')) {
    line = line.replace(/^\s*(?:[-*]|\d+\.)\s+/, '').trim();
    if (!line || line.startsWith('#')) continue;
    for (const s of line.split(/(?<=[.!?:;])\s+/)) out.push(s);
  }
  return out;
}
const words = s => s.split(/\s+/).filter(Boolean).length;

test('rules: the six files, valid triggers, on-demand rules carry their trigger in the description', () => {
  assert.deepEqual(fs.readdirSync(DIR).sort(), [...ALWAYS, ...ON_DEMAND].sort());
  for (const n of fs.readdirSync(DIR)) {
    const text = read(n), f = front(text);
    assert.ok(['always_on', 'model_decision', 'glob', 'manual'].includes(f.trigger), `${n}: trigger ${f.trigger}`);
    assert.doesNotMatch(text, /\{\{(?!WK_|NODE)|\/Users\/|\/home\/[a-z]|C:\\/, `${n}: no machine paths`);
  }
  for (const n of ALWAYS) assert.equal(front(read(n)).trigger, 'always_on', n);
  for (const n of ON_DEMAND) {
    const f = front(read(n));
    assert.equal(f.trigger, 'model_decision', n);
    assert.match(f.description || '', /^Read (when|before) .{40,}/, `${n}: the description says when to read it (only the path and the description load)`);
  }
});

test('rules: the always-on budget is pinned', () => {
  const sizes = Object.fromEntries(ALWAYS.map(n => [n, Buffer.byteLength(read(n))]));
  const total = Object.values(sizes).reduce((a, b) => a + b, 0);
  assert.ok(total <= BUDGET, `always-on rules: ${total} bytes (at most ${BUDGET}): ${JSON.stringify(sizes)}`);
  for (const n of [...ALWAYS, ...ON_DEMAND]) assert.ok(Buffer.byteLength(read(n)) <= 6000, `${n} stays small`);
});

test('protocol.md: the 80/20 language, the contract, the code rules and the edit rules', () => {
  const text = read('protocol.md');
  for (const must of ['ASD-STE100', 'active voice', 'one verifiable claim', '20 words', '25 words', 'one term for one concept',
    'no preamble', 'no praise', 'no repeat of the request', 'trust-boundary checks', 'failure modes', 'edge cases', 'trade-offs',
    'uncertainty qualifier', 'exactly as written',
    '`Objective`', '`Target Files/Symbols`', '`Requirements`', '`Constraints & Invariants`', '`Verification Gate`', '`Return`',
    'stays authoritative', 'approval or a slash command', 'every queued task and every handoff', 'never a wish',
    'Trace before you edit', 'Build only what the request names', 'Never leave a placeholder', '// ... existing code ...',
    'Comment only what the code cannot say', 'Match the style',
    'targeted edit', 'Never rewrite a whole file', 'Never echo a changed file', 'Never read again a file that has not changed',
    'Act at once on a clear single-file task', 'three to five bullets', 'the type check or the linter'])
    assert.ok(text.includes(must), `the protocol says: ${must}`);
  assert.match(text, /Watchkeeper rules stay above it/, 'it yields to the Watchkeeper rules');
});

test('the rewritten rules keep their own sentence limit (20 words an instruction)', () => {
  for (const n of ['protocol.md', 're-prompt.md']) {
    const long = sentences(read(n)).filter(s => words(s) > 20);
    assert.deepEqual(long, [], `${n}: every sentence has at most 20 words`);
  }
  // bedrock: the one list of skill triggers is a list, not a sentence
  const long = sentences(read('bedrock.md')).filter(s => words(s) > 20 && !s.startsWith('CODE (take a queued task)'));
  assert.deepEqual(long, [], 'bedrock.md: every sentence has at most 20 words');
  assert.ok(sentences(read('re-prompt-prefixes.md')).every(s => words(s) <= 25), 're-prompt-prefixes.md: descriptions of at most 25 words');
});

test('bedrock.md: the two-attempt rule, the closing check lines, and pointers to rules that exist', () => {
  const text = read('bedrock.md');
  for (const must of ['After two failed fixes of the same error, stop that fix and report the exact error text. Try again only with a different cause.', 'After three failed tries at one item, mark it blocked',
    'line 1 gives the answer, the action or the summary of the change', 'the check you ran and its result', 'the risk that remains',
    'send every independent call in one turn', 'Take back at most 15 lines from a subagent', 'The graphify rule has the details'])
    assert.ok(text.includes(must), `bedrock says: ${must}`);
  assert.ok(read('re-prompt.md').includes('The re-prompt-prefixes rule has the word window'));
  assert.ok(read('re-prompt.md').includes('the contract of the protocol rule'));
});

test('each rule is stated once: no instruction line appears in two always-on rules', () => {
  const seen = new Map();
  for (const n of ALWAYS) for (const line of body(read(n)).split('\n').map(l => l.trim()).filter(l => /^(?:[-*]|\d+\.)\s/.test(l))) {
    assert.ok(!seen.has(line), `"${line.slice(0, 60)}" is in ${seen.get(line)} and in ${n}`);
    seen.set(line, n);
  }
  // the standing limits live in bedrock only
  for (const only of ['At most two skills', 'at most three', 'Result first', 'last 20 lines'])
    for (const n of ALWAYS.filter(x => x !== 'bedrock.md')) assert.ok(!read(n).includes(only), `${only} is in bedrock.md only, not in ${n}`);
});

test('re-prompt-prefixes.md states the word window and the contract as the code has them', () => {
  const text = read('re-prompt-prefixes.md');
  const engine = fs.readFileSync(path.join(root, 'panel', 'src', 'reprompt-engine.js'), 'utf8');
  const over = Number(/autoRewriteOverWords:\s*(\d+)/.exec(engine)[1]), max = Number(/autoRewriteMaxWords:\s*(\d+)/.exec(engine)[1]);
  assert.ok(text.includes(`more than ${over} words and at most ${max} words`), 'the window in the rule is the default in the code');
  assert.ok(text.includes(`\`autoRewriteOverWords\` (${over};`) && text.includes(`\`autoRewriteMaxWords\` (${max};`));
  const py = fs.readFileSync(path.join(root, 'reprompt', 'server', 'reprompt_engine.py'), 'utf8');
  for (const h of ['## Objective', '## Target Files/Symbols', '## Requirements', '## Constraints & Invariants', '## Verification Gate', '## Budget']) {
    assert.ok(text.includes(`\`${h}\``), `the rule names ${h}`);
    // the panel composer writes no budget line; the hooks' engine (Python) does
    assert.ok(py.includes(h) && (h === '## Budget' || engine.includes(h)), `the engines write ${h}`);
  }
  assert.ok(text.includes('Verbatim from the user') && py.includes('Verbatim from the user') && fs.readFileSync(path.join(root, 'panel', 'src', 'reprompt-literals.js'), 'utf8').includes('Verbatim from the user'));
  assert.ok(text.includes('`hookAutoAll`') && /off by default/.test(text));
});

test('the installer deploys the protocol and the on-demand rules unchanged', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wk-rules-')), home = path.join(base, 'home');
  fs.mkdirSync(home);
  const env = { ...process.env, HOME: home, WK_HOME: path.join(home, '.wk'), WK_NODE: process.execPath, WK_ALLON: '0' };
  delete env.CLAUDE_PLUGIN_ROOT;
  const r = spawnSync(process.execPath, [path.join(root, 'bin', 'wk-antigravity.mjs'), 'install', '--json'], { cwd: base, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const target = JSON.parse(r.stdout).target;
  for (const n of ['protocol.md', 're-prompt.md', 're-prompt-prefixes.md', 'graphify.md'])
    assert.equal(fs.readFileSync(path.join(target, 'rules', n), 'utf8'), read(n), `${n}: the deployed copy is the source`);
  fs.rmSync(base, { recursive: true, force: true });
});

test('briefs, queued tasks and handoffs are written as the contract (the agent prompts itself in the same form)', () => {
  const file = f => fs.readFileSync(path.join(root, f), 'utf8');
  const work = file('antigravity/plugins/watchkeeper/skills/claude-work/SKILL.md');
  const parts = ['**Objective**', '**Target Files/Symbols**', '**Requirements**', '**Constraints & Invariants**', '**Verification Gate**', '**Context**'];
  const at = parts.map(h => work.indexOf(h));
  assert.ok(at.every(i => i > 0), 'claude-work names every part of the contract: ' + at);
  assert.deepEqual(at, [...at].sort((a, b) => a - b), 'in the order of the protocol rule');
  assert.match(work, /Write it as the contract of the protocol rule, in short active sentences/);
  assert.match(work, /Copy every path, name, command, number and quoted error exactly\./);
  const add = file('antigravity/plugins/watchkeeper/skills/wk-add-task/SKILL.md');
  assert.match(add, /--text '<the contract on one line>'/);
  const shape = add.match(/`(Objective: [^`]+)`/);
  assert.ok(shape, 'wk-add-task shows the one-line contract');
  assert.match(shape[1], /^Objective: \.\.\. Target files: \.\.\. Requirements: \.\.\. Constraints: \.\.\. Verification gate: \.\.\.$/);
  assert.doesNotMatch(shape[1], /[&;|<>$`]/, 'no shell character: the guard refuses them in a task text');
  assert.match(file('antigravity/plugins/watchkeeper/agents/wk-builder.md'), /Build only what the task names\.[^\n]*\n- Write complete code: never a placeholder, never a line such as `\/\/ \.\.\. existing code \.\.\.`\. Change a file with a targeted edit\./);
  assert.match(file('agents/builder.md'), /Build only what the brief names; write complete code, never a placeholder or an elision line; change a file with a targeted edit, not a whole-file rewrite\./);
  assert.match(file('antigravity/claude-director.md'), /as a contract: Objective, Target Files\/Symbols, Requirements, Constraints & Invariants \(what is ruled out\), Verification Gate \(when it is done\), Return \(at most 15 lines\)\./);
  // Claude Code has no always-on Watchkeeper rule: the Re-Prompt contract carries the line. Antigravity's hook does not repeat the protocol rule.
  assert.match(file('reprompt/claude-code-plugin/bin/run-inline-hook.py'), /Write your own plans, helper briefs and handoffs in this form: short active sentences, every path, name and number exact\./);
  assert.doesNotMatch(file('reprompt/scripts/reprompt_inline_hook.py'), /Write your own plans/);
});
