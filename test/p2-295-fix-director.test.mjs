// P2-295, the director's fixes on top of fix package B (the Antigravity guard hook and the command reader).
// 1. In one plain command that runs a granted Watchkeeper program, the words after the program are the program's own:
//    a note that holds "-r", "-e" or "git ... push", or that names a copy step and a data folder, is not refused.
// 2. Node's own flags, env or VAR= before a granted program are refused with the plain-command message.
// 3. Braces and brackets outside quotes expand in the shell, so such a line is not plain: no grant, a plain refusal.
// 4. The plain-command message names the apostrophe.
// Runs against a temp HOME and WK_HOME; never touches the real ~/.wk or ~/.gemini.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'p295-fixd-')));
const REAL_HOME = os.homedir();
process.env.HOME = path.join(TMP, 'home');
process.env.WK_HOME = path.join(TMP, 'home', '.wk');
process.env.WK_NODE = process.execPath;
fs.mkdirSync(process.env.WK_HOME, { recursive: true });
fs.writeFileSync(path.join(process.env.WK_HOME, 'antigravity-hook.json'), JSON.stringify({ pass: 'allow' }));

const agy = await import(pathToFileURL(path.join(ROOT, 'bin', 'wk-guard-agy.mjs')).href);
const lib = await import(pathToFileURL(path.join(ROOT, 'bin', 'antigravity-lib.mjs')).href);
const NODE = process.execPath, BIN = path.join(ROOT, 'bin'), H = process.env.WK_HOME;
const CWD = path.join(TMP, 'proj'); fs.mkdirSync(CWD, { recursive: true });
const WT = path.join(H, 'worktrees', 'T-1'); fs.mkdirSync(WT, { recursive: true });
const grant = line => lib.commandGrantFor(line, { root: ROOT });
const capture = ev => {
  let out = ''; const orig = process.stdout.write;
  process.stdout.write = s => { out += s; return true; };
  try { agy.main(JSON.stringify(ev)); } finally { process.stdout.write = orig; }
  return JSON.parse(out.trim().split('\n').pop());
};
let n = 0;
const ev = (line, cwd = CWD) => ({ conversationId: `conv-fixd-${++n}`, toolCall: { name: 'run_command', args: { CommandLine: line, Cwd: cwd } }, cwd, workspacePaths: [cwd] });
const PLAIN = /Write this as one plain command: values in single quotes, on one line, no shell characters\./;
const TASK = `${NODE} ${BIN}/wk-task.mjs`, SUGGEST = `${NODE} ${BIN}/wk-suggest.mjs`;

test('temp HOME in use, never the real one', () => {
  assert.notEqual(process.env.HOME, REAL_HOME);
  assert.ok(H.startsWith(TMP));
});

test('a note, a title or a detail that holds -r, -e, -p or --import is not refused and keeps its grant', () => {
  const lines = [
    [`${TASK} done T-1 --model-used "gemini-4-carbon-high" --note 'ran grep -r to check'`, 'wk-task.mjs done'],
    [`${TASK} done T-1 --note 'checked with sed -e and python -c'`, 'wk-task.mjs done'],
    [`${TASK} done T-1 --note 'node -p prints the version; --import is not needed'`, 'wk-task.mjs done'],
    [`${SUGGEST} add --from gemini --title 'Use node -p for the version' --detail 'The flag -e is not needed'`, 'wk-suggest.mjs add'],
    [`"${NODE}" "${BIN}/wk-task.mjs" done T-1 --note 'used -r'`, 'wk-task.mjs done'],
  ];
  for (const [line, want] of lines) {
    assert.equal(agy.ownPlainCommand(line), true, line);
    assert.equal(agy.geminiCommandRule(line), null, line);
    assert.equal(grant(line), `command(${NODE} ${BIN}/${want})`, line);
    const o = capture(ev(line));
    assert.doesNotMatch(JSON.stringify(o), /\(gemini\)/, `${line}: ${JSON.stringify(o)}`);
  }
});

test('the hook allows such a line with its own grant, so Antigravity has nothing to ask', () => {
  const o = capture(ev(`${TASK} done T-1 --note 'ran grep -r to check'`));
  assert.equal(o.decision, 'allow', JSON.stringify(o));
  assert.deepEqual(o.permissionOverrides, [`command(${NODE} ${BIN}/wk-task.mjs done)`]);
});

test('a note that names a copy step and a data folder is not a shell write; a real write still is', () => {
  for (const line of [
    `${TASK} done T-1 --note 'no rm of ~/.wk/tasks needed'`,
    `${TASK} done T-1 --note 'cp into ${H}/bridge was not done'`,
    `${TASK} done T-1 --note 'a > b, see ~/.wk/suggestions.jsonl'`,
  ]) assert.equal(agy.geminiCommandRule(line), null, line);
  for (const line of [`echo x > ~/.wk/tasks/a.json`, `cp a.json ${H}/tasks/a.json`, `rm -rf ~/.wk/evidence/task-seals`])
    assert.match(String(agy.geminiCommandRule(line)), /the shell never writes/, line);
  // a granted command followed by a redirect is not one plain command
  assert.match(String(agy.geminiCommandRule(`${TASK} list > ~/.wk/tasks/x.json`)), PLAIN);
});

test('a note that mentions git push is not a push; a real push and a push after a granted command are refused', () => {
  const ok = capture(ev(`${TASK} done T-1 --note 'no git push needed'`));
  assert.doesNotMatch(JSON.stringify(ok), /never pushes/, JSON.stringify(ok));
  assert.equal(ok.decision, 'allow', JSON.stringify(ok));
  for (const line of [`git push origin main`, `git -C . push`, `${TASK} done T-1 --note 'x'; git push`, `${TASK} done T-1 --note 'x' && git push origin main`]) {
    const o = capture(ev(line, WT));
    assert.equal(o.decision, 'deny', `${line}: ${JSON.stringify(o)}`);
    assert.match(JSON.stringify(o), /never pushes/, line);
  }
});

test("node's own flags still never run Watchkeeper's programs", () => {
  for (const line of [`node -e "require('${BIN}/wk-task.mjs')"`, `${NODE} --eval 'import("${BIN}/wk-task.mjs")'`, `${NODE} --import ${BIN}/wk-task.mjs x.mjs`, `node -r ${BIN}/lib.mjs x.js`, `node -p 1 ${BIN}/wk-task.mjs`]) {
    assert.equal(agy.ownPlainCommand(line), false, line);
    assert.match(String(agy.geminiCommandRule(line)), /node -e, -p, -r and --import never run/, line);
    assert.equal(grant(line), null, line);
    assert.equal(capture(ev(line)).decision, 'deny', line);
  }
});

test('something before node, or between node and the program, is refused with the plain-command message', () => {
  for (const line of [
    `env ${TASK} take`,
    `WK_HOME=/tmp/other ${TASK} take`,
    `NODE_OPTIONS=--require=/tmp/x.js ${TASK} take`,
    `${NODE} --inspect ${BIN}/wk-task.mjs take`,
    `time ${TASK} take`,
    `${TASK} take; ${NODE} -e 1`,
    `cd /tmp && ${TASK} take`,
  ]) {
    assert.equal(agy.ownPlainCommand(line), false, line);
    assert.match(String(agy.geminiCommandRule(line)), PLAIN, line);
    assert.equal(grant(line), null, line);
    const o = capture(ev(line));
    assert.equal(o.decision, 'deny', `${line}: ${JSON.stringify(o)}`);
  }
});

test('braces and brackets outside quotes are not plain: no grant and a plain refusal; inside single quotes they are text', () => {
  const add = `${TASK} add --from gemini --repo '/tmp/repo' --title 'Tidy' --kind fix --allow 'src/**' --text 'Do it'`;
  assert.equal(grant(add), `command(${NODE} ${BIN}/wk-task.mjs add --from gemini)`);
  for (const line of [`${add} {--from,claude}`, `${add} --tes[t] 'make test'`, `${add} {--test,'rm -rf x'}`, `${TASK} {merge,T-1}`, `${TASK} done T-1 --note [x]`]) {
    assert.equal(lib.readCommand(line).plain, false, line);
    assert.equal(grant(line), null, line);
    assert.match(String(agy.geminiCommandRule(line)), PLAIN, line);
    assert.equal(capture(ev(line)).decision, 'deny', line);
  }
  for (const line of [`${TASK} done T-1 --note 'see [1] and {x}'`, `${TASK} add --from gemini --repo '/tmp/repo' --title 'Tidy' --kind fix --allow 'src/**/*.{js,ts}' --text 'Do it'`]) {
    assert.equal(lib.readCommand(line).plain, true, line);
    assert.equal(agy.geminiCommandRule(line), null, line);
    assert.ok(grant(line), line);
  }
});

test('the plain-command message names the apostrophe and the node path', () => {
  const r = String(agy.geminiCommandRule(`${TASK} done T-1 --note 'don't merge yet'`));
  assert.match(r, PLAIN);
  assert.match(r, /no apostrophe inside a value/);
  assert.match(r, /Nothing stands before the node path/);
});

test('a file named like an object key is not a granted program, and the rule does not throw', () => {
  for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    const line = `${NODE} ${BIN}/${name} take`;
    assert.equal(agy.ownPlainCommand(line), false, line);
    assert.equal(agy.geminiCommandRule(line), null, line);
    assert.equal(grant(line), null, line);
    assert.doesNotMatch(JSON.stringify(capture(ev(line))), /hook failed/, line);
  }
});

test('the owner steps stay refused in a plain command', () => {
  for (const sub of ['merge', 'undo', 'automerge', 'approve-remove', 'discard', 'hold', 'release', 'sweep']) {
    const o = capture(ev(`${TASK} ${sub} T-1`));
    assert.equal(o.decision, 'deny', `${sub}: ${JSON.stringify(o)}`);
  }
  assert.equal(capture(ev(`${SUGGEST} decide S-1 yes`)).decision, 'deny');
  assert.match(String(agy.geminiCommandRule(`${TASK} add --title 'x' --text 'y'`)), /only as its own: add --from gemini/);
  assert.match(String(agy.geminiCommandRule(`${TASK} add --from gemini --title 'x' --text 'y' --test 'true'`)), /never takes --test from Gemini/);
});

// 5. The line dataWrite draws for the file tools, for the shell: a line that writes never also names a place in the data
//    folder outside worktrees/ (by a relative path or after cd as well), and never runs while standing there.
const DATA = /the shell never writes into Watchkeeper's data folder/;
test('a shell write into the data folder by a relative path, after cd, or from inside it is refused', () => {
  const fromWorktree = [
    `echo x > ../../evidence/task-seals/T-1.json`,
    `rm -rf ../../tasks/T-1`,
    `cp meta.json ../../tasks/T-1/meta.json`,
    `cd ../.. && echo x > evidence/task-seals/T-1.json`,
    `cd ${H} && rm -rf evidence/task-seals`,
    `cd "${H}/evidence"; rm -rf task-seals`,
    `pushd ../../bridge && touch a && mv a b`,
    `sed -i '' -e 's/a/b/' ../../suggestions.jsonl`,
    // other write verbs, an append, $PWD, a backslash between the dots
    `touch ../../evidence/task-seals/T-1.json`,
    `mkdir -p ../../tasks/T-9`,
    `find ../../tasks -name meta.json -delete`,
    `tar -xzf a.tgz -C ../../evidence`,
    `echo x >> ../../suggestions.jsonl`,
    `echo x > "$PWD/../../tasks/a.json"`,
    `rm ..\\/..\\/tasks/T-1/meta.json`,
    // an inline script that names a place there (the usual way to edit a JSON file without a redirect)
    `python3 -c "open('../../tasks/T-1/meta.json','w').write('{}')"`,
    `node -e "require('fs').writeFileSync('../../evidence/task-seals/T-1.json','{}')"`,
    `perl -pi -e 's/review/auto/' ../../tasks/T-1/meta.json`,
    // several cd steps, a bare cd (the home folder), the data folder by its own name
    `cd ..; cd ..; cd evidence; rm -rf task-seals`,
    `cd && rm -rf .wk/tasks`,
    `cd && rm -rf .wk`,
  ];
  for (const line of fromWorktree) {
    assert.match(String(agy.geminiCommandRule(line, WT)), DATA, line);
    const o = capture(ev(line, WT));
    assert.equal(o.decision, 'deny', `${line}: ${JSON.stringify(o)}`);
  }
  // standing in the data folder (outside worktrees/), any write is refused
  for (const cwd of [H, path.join(H, 'evidence'), path.join(H, 'tasks', 'T-1')]) {
    fs.mkdirSync(cwd, { recursive: true });
    assert.match(String(agy.geminiCommandRule(`echo x > a.json`, cwd)), DATA, cwd);
    assert.equal(capture(ev(`rm -rf task-seals`, cwd)).decision, 'deny', cwd);
  }
  // from a folder deeper in the worktree, step by step
  const SUB = path.join(WT, 'packages', 'app'); fs.mkdirSync(SUB, { recursive: true });
  assert.match(String(agy.geminiCommandRule(`cd ..; cd ..; cd ..; cd ..; rm -rf evidence`, SUB)), DATA);
  assert.match(String(agy.geminiCommandRule(`{ cd ../../../..; rm -rf evidence; }`, SUB)), DATA);
  assert.equal(agy.geminiCommandRule(`cd ../.. && rm -rf node_modules`, SUB), null);
  // worktrees/ itself is a place to stand (cd T-1 && npm install), but never a thing to remove or replace
  assert.equal(agy.geminiCommandRule(`cd T-1 && npm install`, path.join(H, 'worktrees')), null);
  assert.match(String(agy.geminiCommandRule(`rm -rf ${H}/worktrees`, CWD)), DATA);
  assert.match(String(agy.geminiCommandRule(`rm -rf ..`, WT)), DATA);
  assert.match(String(agy.geminiCommandRule(`rm -rf .`, path.join(H, 'worktrees'))), DATA);
  assert.equal(agy.geminiCommandRule(`cd .. && cp -R T-1/src T-1/copy`, WT), null);
  // without a known working folder only the paths the line itself names can be judged
  assert.match(String(agy.geminiCommandRule(`cd ${H} && rm -rf evidence`)), DATA);
  assert.equal(agy.geminiCommandRule(`rm -rf ../../tasks/T-1`), null);
});

test('ordinary work in the worktree is not refused, and a read of the data folder alone is not a write', () => {
  for (const line of [
    `echo x > out.txt`,
    `npm install`,
    `git rm old.js`,
    `git mv a.js b.js`,
    `cp src/a.js src/b.js`,
    `rm -rf node_modules`,
    `sed -i '' -e 's/a/b/' src/a.js`,
    `echo x > ${WT}/out.txt`,
    `mkdir -p build && cp -R src build/src`,
    `npm test > /dev/null 2>&1`,
    `cat ../../tasks/T-1/prompt.md`,
    `ls ${H}/tasks`,
    `git commit -m 'fix: a -> b'`,
    `node -e "console.log(1)"`,
    `python3 -c 'print(1)' > out.txt`,
    `touch src/a.js`,
    `mkdir -p build/x`,
    `chmod +x scripts/run.sh`,
    `tar -czf out.tgz src`,
    `find . -name '*.tmp' -delete`,
    `cat ../../tasks/T-1/prompt.md >> /dev/null`,
    `cd packages/app && npm test > out.log`,
    `cd "$(git rev-parse --show-toplevel)" && npm run build > build.log`,
    `cd - && npm install`,
  ]) {
    assert.equal(agy.geminiCommandRule(line, WT), null, line);
    const o = capture(ev(line, WT));
    assert.doesNotMatch(JSON.stringify(o), /\(gemini\)/, `${line}: ${JSON.stringify(o)}`);
  }
  // a granted plain command keeps its values as text, whatever folder it runs in
  assert.equal(agy.geminiCommandRule(`${TASK} done T-1 --note 'cp ../../tasks/x was not needed'`, WT), null);
});

test('a link in the worktree that leads into the data folder does not lead around the rule', () => {
  fs.mkdirSync(path.join(H, 'evidence'), { recursive: true });
  // making the link is refused already (it names the data folder and ln writes)
  assert.match(String(agy.geminiCommandRule(`ln -s ../../evidence seals`, WT)), DATA);
  // and a link that is there anyway is followed before the path is judged
  fs.symlinkSync(path.join(H, 'evidence'), path.join(WT, 'seals'));
  try {
    assert.match(String(agy.geminiCommandRule(`echo x > seals/T-1.json`, WT)), DATA);
    assert.match(String(agy.geminiCommandRule(`rm -rf ./seals/task-seals`, WT)), DATA);
    assert.equal(capture(ev(`cp a.json seals/a.json`, WT)).decision, 'deny');
  } finally { fs.rmSync(path.join(WT, 'seals'), { force: true }); }
});
