// P2-356: the edit rules of the protocol rule as fixed checks (bin/lib.mjs editGate), in the three places they run:
// Watchkeeper's own sessions (bin/wk-guard.mjs), every Antigravity conversation (bin/wk-guard-agy.mjs, the owner's own
// chats too) and the owner's own Claude Code tabs (bin/wk-edit-gate.mjs). And the check on a destructive command:
// refused in Watchkeeper's conversations, a question first in the owner's own Antigravity chats.
import { test } from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { editGate, elisionLines, keptShare, lineChanges, destructiveCommand, EDIT_GATE } from '../bin/lib.mjs';

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wk-p356g-')));
const home = path.join(tmp, 'home'), wk = path.join(home, '.wk'), ws = path.join(tmp, 'ws');
for (const d of [wk, ws]) fs.mkdirSync(d, { recursive: true });
const lines = (n, f = i => `const v${i} = ${i};`) => Array.from({ length: n }, (_, i) => f(i)).join('\n') + '\n';
const put = (name, text) => { const p = path.join(ws, name); fs.writeFileSync(p, text); return p; };
const big = put('big.js', lines(250)), small = put('small.js', lines(150)), doc = put('notes.md', lines(250, i => `line ${i}`));
const oneChange = lines(250).replace('const v7 = 7;', 'const v7 = 70;');
const HOLE = '// ... existing code ...';

test('the numbers the rule and the documents state', () => {
  assert.deepEqual({ minLines: EDIT_GATE.minLines, keptShare: EDIT_GATE.keptShare }, { minLines: 200, keptShare: 0.8 });
  const proto = fs.readFileSync(path.join(REPO, 'antigravity/plugins/watchkeeper/rules/protocol.md'), 'utf8');
  assert.match(proto, /Never rewrite a whole file for a local change\.\n- Where Watchkeeper's hooks run, the guard checks code and data files\. It refuses a whole-file write that keeps 80% or more of a file of 200 lines or more\. It refuses a new comment line in place of code\./);
});

test('a whole-file rewrite of a large code file for a local change is refused; a real rewrite, an append, a reorder, a document, a small file and a new file pass', () => {
  const L = lines(250).split('\n').slice(0, -1), text = a => a.join('\n') + '\n';
  assert.match(editGate('Write', { file_path: big, content: oneChange }), /rewrite big\.js whole \(250 lines\) with 99% of its lines unchanged.*targeted edit/);
  assert.match(editGate('Write', { file_path: big, content: lines(250) + 'let a1;\nlet a2;\nlet a3;\n' }), /rewrite/, 'three lines added at the end are a local change');
  assert.match(editGate('Write', { file_path: big, content: text(L.slice(10).concat(L.slice(0, 10))) }), /rewrite/, 'ten lines moved are a local change');
  assert.match(editGate('Write', { file_path: 'big.js', content: oneChange }, ws), /rewrite/, 'a relative path is read from the cwd');
  // the review's M1: whole-file writes that are not a local change
  assert.equal(editGate('Write', { file_path: big, content: lines(250) }), null, 'the same text again');
  assert.equal(editGate('Write', { file_path: big, content: lines(250) + lines(400, i => `let more${i};`) }), null, 'a long append: most of the new text is new');
  assert.equal(editGate('Write', { file_path: big, content: text(L.slice().reverse()) }), null, 'every line kept, none in place');
  assert.equal(editGate('Write', { file_path: big, content: text(L.slice(100).concat(L.slice(0, 100))) }), null, 'a block of 100 moved: a restructure');
  assert.equal(editGate('Write', { file_path: big, content: text(L.slice(0, 120)) }), null, 'cut to half');
  assert.equal(editGate('Write', { file_path: big, content: lines(250, i => `let w${i} = ${i * 2};`) }), null, 'every line new');
  assert.equal(editGate('Write', { file_path: big, content: lines(150) + lines(100, i => `let n${i};`) }), null, '60% kept: under the limit');
  assert.match(editGate('Write', { file_path: big, content: text(L.map((l, i) => i % 5 ? l : `let n${i};`)) }), /with 80% of its lines unchanged/, '80% kept: at the limit');
  assert.equal(editGate('Write', { file_path: big, content: text(L.map((l, i) => i % 5 && i !== 1 ? l : `let n${i};`)) }), null, 'one line under 80%');
  assert.equal(editGate('Write', { file_path: small, content: lines(150).replace('v7 = 7', 'v7 = 70') }), null, 'under 200 lines');
  assert.equal(editGate('Write', { file_path: put('l199.js', lines(199)), content: lines(199).replace('v7 = 7', 'v7 = 70') }), null, '199 lines and a final line break are 199 lines');
  assert.match(editGate('Write', { file_path: put('l200.js', lines(200)), content: lines(200).replace('v7 = 7', 'v7 = 70') }), /\(200 lines\)/);
  assert.equal(editGate('Write', { file_path: path.join(ws, 'new.js'), content: lines(300) }), null, 'a new file');
  // documents are left to the written rule: a RESUME file is rewritten whole on purpose. Data files are checked.
  const docText = lines(250, i => `line ${i}`), docNext = docText.replace('line 3\n', 'line three\n');
  assert.equal(editGate('Write', { file_path: doc, content: docNext }), null, 'notes.md');
  for (const name of ['RESUME.md', 'log.txt', 'guide.rst', 'page.MDX']) assert.equal(editGate('Write', { file_path: put(name, docText), content: docNext }), null, name);
  assert.match(editGate('Write', { file_path: put('rows.csv', docText), content: docNext }), /rewrite rows\.csv/);
  // the measure: the longest run of lines both texts hold in order (blank lines aside), over the longer text
  assert.equal(keptShare('a\nb\nc\nd\ne\n', 'a\nb\n\nc\nd\nX\n'), 0.8);
  assert.equal(keptShare('a\nb\nc\nd\ne\n', 'a\nb\nc\nd\ne\nf\ng\n'), 0, '5 of 7: under the limit, so not measured further');
  assert.equal(keptShare('a\nb\nc\nd\ne\n', 'e\nd\nc\nb\na\n'), 0, 'a reorder keeps no line in place');
  assert.equal(keptShare('a\na\na\n', 'a\n'), 0);
  assert.equal(keptShare('', 'a\n'), 0);
});

test('lineChanges is the true line difference, checked against the longest-common-subsequence table, and stops at its limit', () => {
  const lcs = (a, b) => { const m = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0)); for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) m[i][j] = a[i - 1] === b[j - 1] ? m[i - 1][j - 1] + 1 : Math.max(m[i - 1][j], m[i][j - 1]); return m[a.length][b.length]; };
  let seed = 356; const rnd = n => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n, word = () => Array.from({ length: rnd(14) }, () => 'abcd'[rnd(4)]);
  for (let k = 0; k < 2000; k++) {
    const a = word(), b = word(), want = a.length + b.length - 2 * lcs(a, b), cap = rnd(10);
    assert.equal(lineChanges(a, b, 100), want, `${a.join('')} -> ${b.join('')}`);
    assert.equal(lineChanges(a, b, cap), want <= cap ? want : null, `${a.join('')} -> ${b.join('')} with limit ${cap}`);
  }
  // a file of 60,000 lines is judged in well under a second: the limit bounds the work
  const huge = Array.from({ length: 60000 }, (_, i) => `row ${i}`), t0 = Date.now();
  assert.equal(lineChanges(huge, huge.slice().reverse(), EDIT_GATE.maxChanges), null);
  assert.equal(lineChanges(huge, huge.map((l, i) => i === 30000 ? 'x' : l), EDIT_GATE.maxChanges), 2);
  assert.ok(Date.now() - t0 < 5000);
});

test('a comment line in place of code is refused when the change adds one', () => {
  for (const hole of [HOLE, '  # ... rest of the function unchanged', '/* ... existing methods ... */', '{/* ... existing code ... */}', '<!-- ... existing markup ... -->', '// … (rest of the code remains the same)', '-- ... same as before', '// ... other imports ...', '# ... implementation goes here',
    '// ...', '  #...', '// …', '// existing code here', '// ... keep the rest as is', '// [existing imports]', '// (unchanged)', '// rest of code omitted for brevity'])
    assert.equal(elisionLines(`a\n${hole}\nb\n`), 1, hole);
  // the review's S1: a real comment that only starts like one, a string, a spread, an SQL operator
  for (const fine of ['const s = "// ... existing code ...";', "  '// ... existing code ...',", 'x = 1  // ... existing callers rely on this', '# ... previous versions returned None here', '# ... rest of the keys are optional', '-- ... remaining columns use defaults', '--existing', '// keep the rest of the keys sorted', '// the existing code path handles retries', '// see above', '// ---', 'const a = [...b];', '// the rest of the options', '// Existing behaviour: keep.', 'log("...rest of line")', '// ... and so on', '...existing,'])
    assert.equal(elisionLines(`a\n${fine}\nb\n`), 0, fine);
  const src = path.join(ws, 'src.py');
  fs.writeFileSync(src, 'def f():\n    return 1\n');
  assert.match(editGate('Edit', { file_path: src, old_string: 'def f():\n    return 1', new_string: 'def f():\n    # ... existing code ...\n    return 2' }), /comment line in place of code.*Write the complete code/);
  assert.match(editGate('Write', { file_path: path.join(ws, 'fresh.ts'), content: `export function a() {\n  ${HOLE}\n}\n` }), /comment line in place of code/);
  assert.match(editGate('MultiEdit', { file_path: src, edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: `d\n${HOLE}` }] }), /comment line in place of code/);
  // the replaced text already held it (context of the edit), or the file does and the tool gives no replaced text: not new
  assert.equal(editGate('Edit', { file_path: src, old_string: `x\n${HOLE}\ny`, new_string: `x2\n${HOLE}\ny` }), null);
  const kept = put('kept.js', `function a() {\n  ${HOLE}\n}\n`);
  assert.equal(editGate('Edit', { file_path: kept, new_string: `function a() {\n  ${HOLE}\n  return 1;\n}` }), null);
  assert.match(editGate('Edit', { file_path: kept, new_string: `${HOLE}\n${HOLE}` }), /comment line/, 'more of them than the file has');
  // documents quote such lines (this rule's own text does); a string literal is not a comment line
  assert.equal(editGate('Write', { file_path: path.join(ws, 'how.md'), content: `Never write:\n\n${HOLE}\n` }), null);
  assert.equal(editGate('Edit', { file_path: src, old_string: 'a', new_string: `assert.match(t, /${'\\/\\/ \\.\\.\\. existing code/'}/)` }), null);
});

test('it never throws and never judges what it does not know', () => {
  for (const [tool, input] of [['Read', { file_path: big }], ['Bash', { command: 'x' }], ['Write', null], ['Write', {}], ['Write', { file_path: big }], ['Write', { file_path: ws, content: 'x' }], ['Edit', { file_path: 7, new_string: HOLE }], ['MultiEdit', { file_path: big, edits: 'x' }], [undefined, undefined]])
    assert.equal(editGate(tool, input), null, JSON.stringify([tool, input]));
  const bin = put('blob.bin', Buffer.alloc(EDIT_GATE.maxBytes + 10, 10));
  assert.equal(editGate('Write', { file_path: bin, content: '\n'.repeat(EDIT_GATE.maxBytes + 9) }), null, 'a file over the size limit is not read');
});

test('destructive commands', () => {
  for (const c of ['git reset --hard', 'cd x && git reset --hard HEAD~1', 'git clean -fd', 'git clean -xdf', 'git push --force origin main', 'git push origin main --force-with-lease', 'git push -f', 'git branch -D old', 'rm -rf /', 'rm -rf ~', 'rm -fr $HOME', 'sudo rm -r -f / ', "git 'reset' --hard", 'git re\\set --hard',
    // the review's S2 and M2: other spellings, and the places a shell runs a command from
    'rm -fr /', 'rm -r -f /', 'rm -rf /*', 'rm -rf ~/*', 'rm --recursive --force /', 'rm -rf "$HOME"/', 'rm -rf ' + os.homedir(), 'rm -rf -- /', 'git push origin +main', 'git push -uf origin main', 'git push origin :old', 'git push origin --delete old',
    'git clean --force', 'git -C /tmp/r reset --hard', 'git branch -d -f old', 'bash -c "git reset --hard"', "sudo sh -c 'rm -rf /'", 'echo "$(git reset --hard)"', 'x=`git clean -fd`', 'if true; then git reset --hard; fi', 'for f in a; do git clean -fd; done',
    '{ git reset --hard; }', 'ssh vps "rm -rf /"', 'eval "git reset --hard"', 'FOO=1 env -i git reset --hard', 'timeout 30 git push -f', '/usr/bin/git reset --hard', 'true\ngit reset --hard', 'bash <<EOF\ngit reset --hard\nEOF'])
    assert.equal(destructiveCommand(c), true, c);
  for (const c of ['git reset --soft HEAD~1', 'git reset', 'git clean -n', 'git push origin main', 'git branch -d merged', 'rm -rf ~/tmp/x', 'rm -rf /tmp/build', 'rm -rf node_modules', 'rm file', 'echo done', '', undefined, 7,
    // the same words where no shell runs them
    'echo "do not git reset --hard"', "echo 'git clean -fd'", 'git commit -m "no git reset --hard here; git clean -fd neither"', 'grep -r "rm -rf /" docs', 'git log --grep="reset --hard"', '# git reset --hard', 'cat <<EOF > notes.md\ngit reset --hard\nrm -rf /\nEOF',
    'git push origin fix-f', 'git push -u origin main', 'git push --follow-tags', 'git clean -fdn', 'git clean --dry-run -f', 'git push -f --dry-run', 'git branch -m old new', 'git checkout -b f-D', 'rm -f /', 'rm -rf $HOME/tmp/x', 'rm -rf ./build/*', "node bin/wk-task.mjs add --title 'explain git reset --hard'"])
    assert.equal(destructiveCommand(c), false, String(c));
});

const env = { ...process.env, HOME: home, WK_HOME: wk, CLAUDE_PROJECT_DIR: ws };
for (const k of ['CLAUDE_PLUGIN_ROOT', 'WK_LANE', 'WK_QUARANTINE', 'WK_POLICY_SHA256', 'WK_ASK']) delete env[k];
const run = (bin, input) => spawnSync(process.execPath, [path.join(REPO, 'bin', bin)], { cwd: ws, env, encoding: 'utf8', input: typeof input === 'string' ? input : JSON.stringify(input) });

test("Watchkeeper's own sessions: wk-guard.mjs refuses both, logs them as rule \"edit\", and lets a targeted edit through", () => {
  const a = run('wk-guard.mjs', { tool_name: 'Write', tool_input: { file_path: big, content: oneChange }, cwd: ws });
  assert.equal(a.status, 2); assert.match(a.stderr, /^watchkeeper blocked \(edit\): this would rewrite big\.js whole/);
  const b = run('wk-guard.mjs', { tool_name: 'Edit', tool_input: { file_path: big, old_string: 'const v7 = 7;', new_string: HOLE }, cwd: ws });
  assert.equal(b.status, 2); assert.match(b.stderr, /blocked \(edit\): the new text of big\.js has a comment line in place of code/);
  assert.match(fs.readFileSync(path.join(ws, '.wk', 'blocked.log'), 'utf8'), / edit this would rewrite big\.js/);
  assert.equal(run('wk-guard.mjs', { tool_name: 'Edit', tool_input: { file_path: big, old_string: 'const v7 = 7;', new_string: 'const v7 = 70;' }, cwd: ws }).status, 0);
  assert.equal(run('wk-guard.mjs', { tool_name: 'Write', tool_input: { file_path: path.join(ws, 'n.js'), content: 'export const a = 1;\n' }, cwd: ws }).status, 0);
  // the review's M2: the destructive spellings that gates.json does not name
  for (const c of ['rm -fr /', 'rm -r -f /', 'git clean --force', 'git branch -d -f old']) { const r = run('wk-guard.mjs', { tool_name: 'Bash', tool_input: { command: c }, cwd: ws }); assert.equal(r.status, 2, c); assert.match(r.stderr, /^watchkeeper blocked \(bash\): this command can destroy work/, c); }
  assert.equal(run('wk-guard.mjs', { tool_name: 'Bash', tool_input: { command: 'rm -rf build' }, cwd: ws }).status, 0);
});

test('Antigravity: the edit rules hold in every conversation, the owner\'s own chats too', () => {
  const hook = (name, args, conv = 'own-356') => { const r = run('wk-guard-agy.mjs', { conversationId: conv, workspacePaths: [ws], cwd: ws, toolCall: { name, args } }); assert.equal(r.status, 0, 'a hook must exit 0'); return JSON.parse(r.stdout); };
  fs.writeFileSync(path.join(wk, 'antigravity-hook.json'), JSON.stringify({ pass: 'allow', source: 'flag' }));
  const w = hook('write_to_file', { TargetFile: big, CodeContent: oneChange, Overwrite: true });
  assert.equal(w.decision, 'deny'); assert.match(w.reason, /^watchkeeper blocked \(edit\): this would rewrite big\.js whole.*replace_file_content/);
  const e = hook('replace_file_content', { TargetFile: big, TargetContent: 'const v7 = 7;', ReplacementContent: `const v7 = 70;\n${HOLE}` });
  assert.equal(e.decision, 'deny'); assert.match(e.reason, /comment line in place of code/);
  const m = hook('multi_replace_file_content', { TargetFile: big, ReplacementChunks: [{ TargetContent: 'const v1 = 1;', ReplacementContent: 'const v1 = 10;' }, { TargetContent: 'const v2 = 2;', ReplacementContent: '# ... rest of the file unchanged' }] });
  assert.equal(m.decision, 'deny');
  // the same calls done right get this machine's pass decision, as before
  assert.deepEqual(hook('replace_file_content', { TargetFile: big, TargetContent: 'const v7 = 7;', ReplacementContent: 'const v7 = 70;' }), { decision: 'allow' });
  assert.deepEqual(hook('replace_file_content', { TargetFile: big, TargetContent: `a\n${HOLE}`, ReplacementContent: `b\n${HOLE}` }), { decision: 'allow' }, 'the line was in the replaced text');
  assert.deepEqual(hook('write_to_file', { TargetFile: path.join(ws, 'a.js'), CodeContent: 'export const a = 1;\n' }), { decision: 'allow' });
  assert.ok(!fs.existsSync(path.join(wk, 'gemini', 'guarded.jsonl')), 'the owner\'s chat is still not marked as Watchkeeper work');
});

test('Antigravity, the owner\'s own chat: a destructive command asks first, under Turbo too; other commands keep the pass decision', () => {
  const hook = (cmd, conv = 'own-356b') => JSON.parse(run('wk-guard-agy.mjs', { conversationId: conv, workspacePaths: [ws], cwd: ws, toolCall: { name: 'run_command', args: { CommandLine: cmd, Cwd: ws } } }).stdout);
  fs.writeFileSync(path.join(wk, 'antigravity-hook.json'), JSON.stringify({ pass: 'allow', source: 'flag' }));
  for (const c of ['git reset --hard HEAD~3', 'git clean -fdx', 'git push --force origin main', 'git branch -D feature', 'sudo rm -rf /', 'git push origin +main', 'git clean --force', 'bash -c "git reset --hard"']) {
    const r = hook(c); assert.equal(r.decision, 'force_ask', c); assert.match(r.reason, /can destroy work.*only when you allow it/);
  }
  // a delete of the home folder would take Watchkeeper's data folder with it: that call is Watchkeeper's business and is refused
  assert.equal(hook('rm -rf ~', 'own-356c').decision, 'deny');
  for (const c of ['git status', 'git push origin main', 'npm test', 'rm -rf build', 'echo "do not git reset --hard"', 'git push origin fix-f']) assert.deepEqual(hook(c), { decision: 'allow' }, c);
  // in a conversation that does Watchkeeper work the policy refuses it outright, as before
  const conv = 'wk-356';
  assert.equal(JSON.parse(run('wk-guard-agy.mjs', { conversationId: conv, workspacePaths: [ws], cwd: ws, toolCall: { name: 'run_command', args: { CommandLine: `node ${path.join(REPO, 'bin', 'wk-task.mjs')} list`, Cwd: ws } } }).stdout).decision, 'allow');
  const d = hook('git reset --hard', conv); assert.equal(d.decision, 'deny'); assert.match(d.reason, /deny rule/);
  // the review's M2: a spelling that gates.json does not name is refused there too, under the pass decision "allow"
  for (const c of ['rm -fr /', 'rm -r -f /', 'rm -rf /*', 'git clean --force', 'git branch -d -f old', 'sh -c "git reset  --hard"']) {
    const r = hook(c, conv); assert.equal(r.decision, 'deny', c); assert.match(r.reason, /can destroy work|deny rule/, c);
  }
  assert.match(hook('rm -fr /', conv).reason, /^watchkeeper blocked \(bash\): this command can destroy work/);
  assert.deepEqual(hook('echo "do not git reset --soft"', conv), { decision: 'allow' });
});

test('the owner\'s own Claude Code tabs: wk-edit-gate.mjs holds the two edit rules and nothing else', () => {
  const a = run('wk-edit-gate.mjs', { tool_name: 'Write', tool_input: { file_path: big, content: oneChange }, cwd: ws });
  assert.equal(a.status, 2); assert.match(a.stderr, /^watchkeeper blocked \(edit\): this would rewrite big\.js whole/);
  const b = run('wk-edit-gate.mjs', { tool_name: 'Edit', tool_input: { file_path: big, old_string: 'const v9 = 9;', new_string: HOLE }, cwd: ws });
  assert.equal(b.status, 2); assert.match(b.stderr, /comment line in place of code/);
  for (const ev of [{ tool_name: 'Edit', tool_input: { file_path: big, old_string: 'const v9 = 9;', new_string: 'const v9 = 90;' } }, { tool_name: 'Bash', tool_input: { command: 'git reset --hard' } }, { tool_name: 'Write', tool_input: { file_path: path.join(wk, 'KILL'), content: '' } }, {}])
    assert.equal(run('wk-edit-gate.mjs', ev).status, 0, JSON.stringify(ev).slice(0, 80));
  assert.equal(run('wk-edit-gate.mjs', 'not json').status, 0, 'an unreadable input lets the call through');
  assert.equal(run('wk-edit-gate.mjs', '').status, 0);
});
