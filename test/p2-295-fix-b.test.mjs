// P2-295 fix package B: the review's findings on the Antigravity grants, the guard hook and the usage reading.
// B-M1 quote-aware reader, B-M2 discard is the owner's step, B-S1 takeover subs, B-S2 trick forms, B-S3 write_file only for
// worktrees, B-S4 no --cwd in the takeover skill, B-S6 add only as --from gemini, B-N1 node change, B-N3 tmp files.
// Runs against a temp HOME and WK_HOME; never touches the real ~/.wk or ~/.gemini.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'p295-fixb-')));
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
const grant = line => lib.commandGrantFor(line, { root: ROOT });
const capture = ev => {
  let out = ''; const orig = process.stdout.write;
  process.stdout.write = s => { out += s; return true; };
  try { agy.main(JSON.stringify(ev)); } finally { process.stdout.write = orig; }
  return JSON.parse(out.trim().split('\n').pop());
};
let n = 0;
const ev = line => ({ conversationId: `conv-fixb-${++n}`, toolCall: { name: 'run_command', args: { CommandLine: line, Cwd: CWD } }, cwd: CWD, workspacePaths: [CWD] });
const denied = o => JSON.stringify(o).match(/"decision"\s*:\s*"deny"|"permissionDecision"\s*:\s*"deny"/) || /blocked|refused/.test(JSON.stringify(o));
const reason = o => JSON.stringify(o);

test('temp HOME in use, never the real one', () => {
  assert.notEqual(process.env.HOME, REAL_HOME);
  assert.ok(H.startsWith(TMP));
});

// ---------------------------------------------------------------- B-M1: a quote-aware reader
test('B-M1: a single-quoted value with ; or & keeps its grant', () => {
  const want = `command(${NODE} ${BIN}/wk-task.mjs done)`;
  assert.equal(grant(`${NODE} ${BIN}/wk-task.mjs done T-1 --model-used 'Gemini 3' --note 'Fixed parser; added a test & a note'`), want);
  assert.equal(grant(`"${NODE}" "${BIN}/wk-task.mjs" done T-1 --note 'a | b > c < d'`), want);
  assert.equal(grant(`${NODE} ${BIN}/wk-task.mjs done T-1 --note "plain; words"`), want);
  const r = lib.readCommand(`${NODE} ${BIN}/wk-task.mjs done T-1 --note 'a;b'`);
  assert.equal(r.plain, true);
  assert.equal(r.words.at(-1), 'a;b');
});

test('B-M1: no grant for a newline in quotes, substitutions, chains, an open quote or VAR=', () => {
  for (const line of [
    `${NODE} ${BIN}/wk-task.mjs done T-1 --note 'two\nlines'`,
    `${NODE} ${BIN}/wk-task.mjs done T-1 --note "a $(x)"`,
    `${NODE} ${BIN}/wk-task.mjs done T-1 --note "a \`x\`"`,
    `${NODE} ${BIN}/wk-task.mjs done T-1 --note "a \\" b"`,
    `${NODE} ${BIN}/wk-task.mjs done T-1 --note 'x';rm y`,
    `${NODE} ${BIN}/wk-task.mjs done T-1 --note 'x' && rm y`,
    `${NODE} ${BIN}/wk-task.mjs done T-1 --note 'open`,
    `X=1 ${NODE} ${BIN}/wk-task.mjs done T-1`,
    `${NODE} ${BIN}/wk-task.mjs done T-1 --note $HOME`,
  ]) assert.equal(grant(line), null, JSON.stringify(line));
});

test('B-M1: joined quoted parts are read as one word, so a hidden merge or discard is refused', () => {
  assert.deepEqual(lib.readCommand(`a 'mer''ge' "dis""card" x'y'"z"`).words, ['a', 'merge', 'discard', 'xyz']);
  for (const line of [`${NODE} ${BIN}/wk-task.mjs 'mer''ge' T-1`, `${NODE} ${BIN}/wk-task.mjs "dis""card" T-1`, `${NODE} ${BIN}/wk-task.mjs 'un'do T-1`]) {
    assert.equal(grant(line), null, line);
    const o = capture(ev(line));
    assert.ok(denied(o), `${line}: ${reason(o)}`);
  }
});

test('B-M1: node with a granted program but not one plain command is refused with the plain-command message', () => {
  for (const line of [
    `${NODE} ${BIN}/wk-task.mjs done T-1 --note "a $(x)"`,
    `${NODE} ${BIN}/wk-task.mjs done T-1 --note 'two\nlines'`,
    `${NODE} ${BIN}/wk-task.mjs done T-1 --note 'x' && echo hi`,
  ]) {
    const o = capture(ev(line));
    assert.ok(denied(o), reason(o));
    assert.match(reason(o), /Write this as one plain command: values in single quotes, on one line, no shell characters\./, line);
  }
});

test('B-M1: every skill line, filled in, gets its grant', () => {
  const dir = path.join(ROOT, 'antigravity', 'plugins', 'watchkeeper', 'skills');
  let count = 0;
  for (const skill of ['wk-take-task', 'wk-suggest', 'wk-add-task']) {
    const text = fs.readFileSync(path.join(dir, skill, 'SKILL.md'), 'utf8');
    // the command lines are the ones inside fenced code blocks (prose mentions in backticks are not run as written)
    const lines = [...text.matchAll(/```[a-z]*\n([\s\S]*?)```/g)].flatMap(m => m[1].split('\n')).map(l => l.trim()).filter(l => l.startsWith('"{{NODE}}"'));
    assert.ok(lines.length, `${skill} has command lines`);
    for (const raw of lines) {
      assert.doesNotMatch(raw, /--cwd/, `${skill}: no --cwd (B-S4)`);
      for (const flag of ['--note', '--title', '--detail', '--text']) {
        const m = raw.match(new RegExp(`${flag} (\\S)`));
        if (m) assert.equal(m[1], "'", `${skill}: ${flag} value is single-quoted`);
      }
      const line = raw.replaceAll('{{NODE}}', NODE).replaceAll('{{WK_BIN_DIR}}', BIN)
        .replace(/<task id>/g, 'T-1').replace(/<kind>/g, 'fix')
        .replace(/"<absolute path[^>]*>"/g, `'${CWD}'`)
        .replace(/<[^>]+>/g, 'Fixed parser; added a test');
      assert.ok(grant(line), `${skill}: ${line}`);
      count++;
    }
  }
  assert.ok(count >= 6, `found ${count} skill lines`);
});

// ---------------------------------------------------------------- B-M2: discard is the owner's step
test('B-M2: discard is never granted and the hook refuses it, naming discards', () => {
  const g = lib.wkGrants({ root: ROOT, node: NODE, wkHome: H }).grants;
  assert.ok(!g.some(x => /\sdiscard\b/.test(x)), 'no discard grant');
  assert.equal(lib.safeGrant(`command(${NODE} ${BIN}/wk-task.mjs discard)`, { root: ROOT, node: NODE, wkHome: H }).ok, false);
  assert.equal(grant(`${NODE} ${BIN}/wk-task.mjs discard T-1`), null);
  for (const sub of ['discard', 'hold', 'release', 'sweep']) {
    const o = capture(ev(`${NODE} ${BIN}/wk-task.mjs ${sub} T-1`));
    assert.ok(denied(o), `${sub}: ${reason(o)}`);
  }
  assert.match(reason(capture(ev(`${NODE} ${BIN}/wk-task.mjs discard T-1`))), /discards/);
});

// ---------------------------------------------------------------- B-S1 and B-S4: takeover
test('B-S1: wk-takeover is granted only brief, status and publish, never with --cwd', () => {
  for (const sub of ['brief', 'status', 'publish']) assert.equal(grant(`${NODE} ${BIN}/wk-takeover.mjs ${sub} --engine antigravity`), `command(${NODE} ${BIN}/wk-takeover.mjs ${sub})`);
  for (const line of [`${NODE} ${BIN}/wk-takeover.mjs`, `${NODE} ${BIN}/wk-takeover.mjs consume`, `${NODE} ${BIN}/wk-takeover.mjs brief --cwd /etc`, `${NODE} ${BIN}/wk-takeover.mjs publish --cwd=/etc`])
    assert.equal(grant(line), null, line);
  const g = lib.wkGrants({ root: ROOT, node: NODE, wkHome: H }).grants;
  assert.ok(!g.includes(`command(${NODE} ${BIN}/wk-takeover.mjs)`), 'no whole-program takeover grant');
  const o = capture(ev(`${NODE} ${BIN}/wk-takeover.mjs brief --cwd /etc --engine antigravity`));
  assert.ok(denied(o), reason(o));
});

// ---------------------------------------------------------------- B-S2: trick forms
test('B-S2: owner steps and push hidden by quotes or backslashes are refused', () => {
  for (const line of [`${NODE} ${BIN}/wk-task.mjs m\\erge T-1`, `${NODE} ${BIN}/wk-task.mjs "merge" T-1`, `git "push" origin main`, `git p\\ush`, `${NODE} ${BIN}/wk-suggest.mjs de'cide' S-1 yes`]) {
    // a git line names no Watchkeeper program, so it runs inside a task worktree, where the conversation is guarded
    const e = ev(line);
    if (line.startsWith('git')) { const wt = path.join(H, 'worktrees', 'T-1'); fs.mkdirSync(wt, { recursive: true }); e.toolCall.args.Cwd = wt; e.cwd = wt; e.workspacePaths = [wt]; }
    const o = capture(e);
    assert.ok(denied(o), `${line}: ${reason(o)}`);
  }
});

test('B-S2: node -e and friends naming a bin program are refused', () => {
  for (const line of [`node -e "require('${BIN}/wk-task.mjs')"`, `${NODE} --eval 'import("${BIN}/wk-task.mjs")'`, `node -p 1 ${BIN}/wk-task.mjs`, `node --import ${BIN}/wk-task.mjs x.js`, `node -r ${BIN}/lib.mjs x.js`]) {
    const o = capture(ev(line));
    assert.ok(denied(o), `${line}: ${reason(o)}`);
  }
});

test('B-S2: shell writes into tasks, suggestions, bridge or evidence are refused', () => {
  for (const line of [`echo x > ~/.wk/tasks/a.json`, `echo x >> $HOME/.wk/suggestions.jsonl`, `cp a.json ${H}/tasks/a.json`, `tee $WK_HOME/bridge/x < a`, `rm -rf ~/.wk/evidence/T-1`, `sed -i s/a/b/ ${H}/tasks/T-1.json`]) {
    const o = capture(ev(line));
    assert.ok(denied(o), `${line}: ${reason(o)}`);
  }
});

// ---------------------------------------------------------------- B-S6: add only as --from gemini
test('B-S6: wk-task add is granted only as add --from gemini, never with --test, --merge, --class or a second --from', () => {
  const want = `command(${NODE} ${BIN}/wk-task.mjs add --from gemini)`;
  assert.equal(grant(`${NODE} ${BIN}/wk-task.mjs add --from gemini --title 'x' --text 'y'`), want);
  assert.ok(lib.wkGrants({ root: ROOT, node: NODE, wkHome: H }).grants.includes(want));
  for (const line of [`${NODE} ${BIN}/wk-task.mjs add --title 'x'`, `${NODE} ${BIN}/wk-task.mjs add --from claude --title x`,
    `${NODE} ${BIN}/wk-task.mjs add --from gemini --test 'npm test'`, `${NODE} ${BIN}/wk-task.mjs add --from gemini --merge auto`,
    `${NODE} ${BIN}/wk-task.mjs add --from gemini --class=regular`, `${NODE} ${BIN}/wk-task.mjs add --from gemini --from claude`])
    assert.equal(grant(line), null, line);
  const o = capture(ev(`${NODE} ${BIN}/wk-task.mjs add --title 'x' --text 'y'`));
  assert.ok(denied(o), reason(o));
  assert.match(reason(o), /Gemini queues work only as its own: add --from gemini\./);
  assert.ok(denied(capture(ev(`${NODE} ${BIN}/wk-task.mjs add --from gemini --test 'true'`))));
});

// ---------------------------------------------------------------- B-S3: write_file only for worktrees (and, since P2-303, Claude briefs)
test('B-S3: write_file is granted only inside worktrees and claude-briefs; the rest of the home is read-only', () => {
  const ctx = { root: ROOT, node: NODE, wkHome: H };
  assert.equal(lib.safeGrant(`write_file(${H}/worktrees)`, ctx).ok, true);
  assert.equal(lib.safeGrant(`write_file(${H}/worktrees/T-1)`, ctx).ok, true);
  assert.equal(lib.safeGrant(`write_file(${H}/claude-briefs)`, ctx).ok, true);
  for (const d of ['tasks', 'bridge', 'suggestions.jsonl', 'ledger.jsonl', 'runs', 'handoff', 'gemini', 'evidence', 'claude-work']) {
    assert.equal(lib.safeGrant(`write_file(${H}/${d})`, ctx).ok, false, d);
    assert.equal(lib.safeGrant(`read_file(${H}/${d})`, ctx).ok, true, `${d} stays readable`);
  }
  const g = lib.wkGrants(ctx).grants;
  assert.deepEqual(g.filter(x => x.startsWith('write_file(')), [`write_file(${H}/worktrees)`, `write_file(${H}/claude-briefs)`]);
  assert.ok(g.includes(`read_file(${H}/tasks)`));
});

// ---------------------------------------------------------------- B-N1: the node changed since setup
test('B-N1: a node that differs from the grant record is logged once a day and shown in the status', () => {
  const rec = path.join(H, 'antigravity-grants.json');
  fs.writeFileSync(rec, JSON.stringify({ added: [], root: ROOT, node: '/opt/old/bin/node', updated_at: new Date().toISOString() }));
  assert.deepEqual(lib.nodeChange(), { was: '/opt/old/bin/node', now: NODE });
  const line = `${NODE} ${BIN}/wk-task.mjs list`;
  capture(ev(line)); capture(ev(line));
  const f = path.join(H, 'gemini', 'guarded.jsonl');
  const hits = fs.readFileSync(f, 'utf8').split('\n').filter(l => l.includes('node_changed'));
  assert.equal(hits.length, 1, 'once per value per day');
  assert.deepEqual(JSON.parse(hits[0]).node_changed, { was: '/opt/old/bin/node', now: NODE });
  // the record's node never makes a grant
  assert.equal(grant(`/opt/old/bin/node ${BIN}/wk-task.mjs list`), null);
  assert.deepEqual(lib.antigravityStatus().node_changed, { was: '/opt/old/bin/node', now: NODE });
  fs.writeFileSync(rec, JSON.stringify({ added: [], root: ROOT, node: NODE }));
  assert.equal(lib.nodeChange(), null);
});

// ---------------------------------------------------------------- B-N3: no tmp file left after a failed write
test('B-N3: the status-line reader leaves no tmp file when the write fails', async () => {
  const meterDir = path.join(TMP, 'meter-is-a-folder'); fs.mkdirSync(meterDir, { recursive: true });
  fs.writeFileSync(path.join(meterDir, 'keep'), 'x');
  process.env.WK_METER = meterDir;
  try {
    const ho = await import(pathToFileURL(path.join(ROOT, 'bin', 'wk-handoff.mjs')).href);
    ho.onStatusLine({ rate_limits: { five_hour: { used_percentage: 10 }, seven_day: { used_percentage: 20 } } });
    assert.deepEqual(fs.readdirSync(TMP).filter(x => x.includes('.tmp')), []);
  } finally { delete process.env.WK_METER; }
});
