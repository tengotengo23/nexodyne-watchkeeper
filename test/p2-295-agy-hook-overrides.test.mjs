// P2-295 (C): on "allow", the Antigravity PreToolUse hook adds permissionOverrides with the one matching table grant,
// only for one plain Watchkeeper command; never on deny or ask, never for chains, other programs or the never list.
// Runs against a temp HOME and WK_HOME; never touches the real ~/.wk or ~/.gemini.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'p295-hook-')));   // module URLs are real paths
const REAL_HOME = os.homedir();
process.env.HOME = path.join(TMP, 'home');
process.env.WK_HOME = path.join(TMP, 'home', '.wk');
process.env.WK_NODE = process.execPath;
fs.mkdirSync(process.env.WK_HOME, { recursive: true });

const agy = await import(pathToFileURL(path.join(ROOT, 'bin', 'wk-guard-agy.mjs')).href);
const lib = await import(pathToFileURL(path.join(ROOT, 'bin', 'antigravity-lib.mjs')).href);
const NODE = process.execPath, BIN = path.join(ROOT, 'bin');
const run = CommandLine => ({ name: 'run_command', args: { CommandLine } });

test('temp HOME in use, never the real one', () => {
  assert.notEqual(process.env.HOME, REAL_HOME);
  assert.ok(process.env.WK_HOME.startsWith(TMP));
});

test('a plain table command on allow carries exactly its table grant', () => {
  const line = `${NODE} ${BIN}/wk-task.mjs inbox`;
  const want = lib.commandGrantFor(line, { root: ROOT });
  assert.ok(want && want.startsWith('command('), 'the table has wk-task inbox');
  assert.deepEqual(agy.permissionOverride(run(line), 'allow'), [want]);
  assert.ok(lib.wkGrants({ root: ROOT, node: NODE, wkHome: process.env.WK_HOME }).grants.includes(want), 'the override is one of the merged grants');
  // arguments after the subcommand keep the same grant (prefix match)
  assert.deepEqual(agy.permissionOverride(run(`${NODE} ${BIN}/wk-task.mjs take --run new`), 'allow'), [lib.commandGrantFor(`${NODE} ${BIN}/wk-task.mjs take`, { root: ROOT })]);
  // a whole-program grant
  assert.deepEqual(agy.permissionOverride(run(`${NODE} ${BIN}/wk-status.mjs --json`), 'allow'), [`command(${NODE} ${BIN}/wk-status.mjs)`]);
  // the other argument spellings
  for (const k of ['commandLine', 'Command', 'command', 'cmd']) {
    assert.deepEqual(agy.permissionOverride({ name: 'run_command', args: { [k]: line } }, 'allow'), [want], k);
  }
});

test('quoted and bare forms give the same grant', () => {
  const bare = agy.permissionOverride(run(`${NODE} ${BIN}/wk-task.mjs done T-1 --note x`), 'allow');
  const quoted = agy.permissionOverride(run(`'${NODE}' '${BIN}/wk-task.mjs' done T-1 --note x`), 'allow');
  const dq = agy.permissionOverride(run(`"${NODE}" "${BIN}/wk-task.mjs" done T-1`), 'allow');
  assert.ok(bare);
  assert.deepEqual(quoted, bare);
  assert.deepEqual(dq, bare);
});

test('no override for chains, pipes, redirects, other programs or the never list', () => {
  const none = [
    `cd ${ROOT} && ${NODE} ${BIN}/wk-task.mjs inbox`,
    `${NODE} ${BIN}/wk-task.mjs inbox | head`,
    `${NODE} ${BIN}/wk-task.mjs inbox > /tmp/x`,
    `${NODE} ${BIN}/wk-task.mjs inbox; rm -rf /`,
    `${NODE} ${BIN}/wk-task.mjs inbox\nrm x`,
    `${NODE} ${BIN}/wk-task.mjs $(echo merge)`,
    `node ${BIN}/wk-task.mjs inbox`,                         // not this machine's node path
    `/usr/bin/env ${NODE} ${BIN}/wk-task.mjs inbox`,
    `${NODE} ${BIN}/wk.mjs setup`,
    `${NODE} ${BIN}/wk.mjs take-task --run new`,
    `${NODE} ${BIN}/wk-task.mjs merge T-1`,
    `${NODE} ${BIN}/wk-task.mjs undo T-1`,
    `${NODE} ${BIN}/wk-task.mjs add "x"`,
    `${NODE} ${BIN}/wk-task.mjs approve-remove T-1`,
    `${NODE} ${BIN}/wk-task.mjs automerge --all`,
    `${NODE} ${BIN}/wk-suggest.mjs decide 20261130-000000-ab ok`,   // answering a card is the owner's step
    `${NODE} ${BIN}/wk-suggest.mjs`,
    `${NODE} ${BIN}/wk-task.mjs`,
    `${NODE} ${BIN}/wk-ask.mjs gemini hi`,
    `${NODE} ${BIN}/wk-ask-claude.mjs answer 1`,
    `${NODE} ${BIN}/wk-release.mjs`,
    `${NODE} ${BIN}/wk-remote.mjs`,
    `${NODE} ${BIN}/../bin/wk-task.mjs inbox`,               // not a normalized path
    `${NODE} ${ROOT}/core/wk-task.mjs inbox`,                // outside bin
    `${NODE} /tmp/bin/wk-task.mjs inbox`,
    `${NODE} -e 1`,
    `git status`,
    ``,
  ];
  for (const line of none) assert.equal(agy.permissionOverride(run(line), 'allow'), null, JSON.stringify(line));
});

test('never on deny, ask or force_ask; never for a file tool', () => {
  const line = `${NODE} ${BIN}/wk-task.mjs inbox`;
  for (const d of ['deny', 'ask', 'force_ask', undefined, '']) assert.equal(agy.permissionOverride(run(line), d), null, String(d));
  for (const name of ['view_file', 'write_to_file', 'list_dir', 'grep_search']) {
    assert.equal(agy.permissionOverride({ name, args: { CommandLine: line } }, 'allow'), null, name);
  }
  assert.equal(agy.permissionOverride(null, 'allow'), null);
  assert.equal(agy.permissionOverride({ name: 'run_command' }, 'allow'), null);
  assert.equal(agy.permissionOverride({ name: 'run_command', args: { CommandLine: 42 } }, 'allow'), null);
});

test('another command tool (send_command_input) is checked from its text too', () => {
  const line = `${NODE} ${BIN}/wk-task.mjs list`;
  assert.deepEqual(agy.permissionOverride({ name: 'send_command_input', args: { Input: line } }, 'allow'), [lib.commandGrantFor(line, { root: ROOT })]);
  assert.equal(agy.permissionOverride({ name: 'send_command_input', args: { Input: line, Other: 'x' } }, 'allow'), null, 'two text fields join with a newline, so no override');
});

test('the switch: the shipped config is on; false turns it off; a missing key means on', async () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'gemini.json'), 'utf8'));
  assert.equal(cfg.hook_permission_overrides, true);
  assert.equal(agy.overridesOn(), true);

  const copy = async (mutate, tag) => {
    const r = path.join(TMP, tag);
    fs.cpSync(path.join(ROOT, 'bin'), path.join(r, 'bin'), { recursive: true });
    fs.cpSync(path.join(ROOT, 'config'), path.join(r, 'config'), { recursive: true });
    const f = path.join(r, 'config', 'gemini.json');
    const c = JSON.parse(fs.readFileSync(f, 'utf8')); mutate(c); fs.writeFileSync(f, JSON.stringify(c));
    const m = await import(pathToFileURL(path.join(r, 'bin', 'wk-guard-agy.mjs')).href + `?${tag}`);
    return { r, m };
  };
  const off = await copy(c => { c.hook_permission_overrides = false; }, 'off');
  assert.equal(off.m.overridesOn(), false);
  assert.equal(off.m.permissionOverride(run(`${NODE} ${off.r}/bin/wk-task.mjs inbox`), 'allow'), null);

  const missing = await copy(c => { delete c.hook_permission_overrides; }, 'missing');
  assert.equal(missing.m.overridesOn(), true);
  assert.deepEqual(missing.m.permissionOverride(run(`${NODE} ${missing.r}/bin/wk-task.mjs inbox`), 'allow'), [`command(${NODE} ${missing.r}/bin/wk-task.mjs inbox)`]);
});

test('end to end: main() prints allow with the override for an own-chat table command', () => {
  // no conversation mark and no Watchkeeper path in places: the "your own chat" pass, under this machine's allow
  fs.writeFileSync(path.join(process.env.WK_HOME, 'antigravity-hook.json'), JSON.stringify({ pass: 'allow' }));
  const capture = ev => {
    const orig = process.stdout.write.bind(process.stdout); let out = '';
    process.stdout.write = s => { out += s; return true; };
    try { agy.main(JSON.stringify(ev)); } finally { process.stdout.write = orig; }
    return JSON.parse(out.trim().split('\n').pop());
  };
  const line = `${NODE} ${BIN}/wk-task.mjs inbox --brief`;
  const ev = { toolCall: { name: 'run_command', args: { CommandLine: line, Cwd: path.join(TMP, 'proj') } }, cwd: path.join(TMP, 'proj'), workspacePaths: [path.join(TMP, 'proj')] };
  fs.mkdirSync(path.join(TMP, 'proj'), { recursive: true });
  const o = capture(ev);
  assert.equal(o.decision, 'allow', JSON.stringify(o));
  assert.deepEqual(o.permissionOverrides, [lib.commandGrantFor(`${NODE} ${BIN}/wk-task.mjs inbox`, { root: ROOT })]);
  const chained = capture({ ...ev, toolCall: { name: 'run_command', args: { CommandLine: `cd /tmp && ${line}`, Cwd: path.join(TMP, 'proj') } } });
  assert.equal(chained.permissionOverrides, undefined, 'a chain gets no override');
  fs.writeFileSync(path.join(process.env.WK_HOME, 'antigravity-hook.json'), JSON.stringify({ pass: 'ask' }));
  const asked = capture(ev);
  assert.equal(asked.decision, 'ask');
  assert.equal(asked.permissionOverrides, undefined, 'never on ask');
});

test("the owner's steps are refused for the worker: decide, merge, undo, automerge, approve-remove; its own steps still pass", () => {
  fs.writeFileSync(path.join(process.env.WK_HOME, 'antigravity-hook.json'), JSON.stringify({ pass: 'allow' }));
  const capture = ev => {
    const orig = process.stdout.write.bind(process.stdout); let out = '';
    process.stdout.write = s => { out += s; return true; };
    try { agy.main(JSON.stringify(ev)); } finally { process.stdout.write = orig; }
    return JSON.parse(out.trim().split('\n').pop());
  };
  const cwd = path.join(TMP, 'proj-owner-step'); fs.mkdirSync(cwd, { recursive: true });
  const ev = line => ({ conversationId: 'conv-owner-step', toolCall: { name: 'run_command', args: { CommandLine: line, Cwd: cwd } }, cwd, workspacePaths: [cwd] });
  const refused = [
    `${NODE} ${BIN}/wk-suggest.mjs decide 20261130-000000-ab ok`,
    `"${NODE}" "${BIN}/wk-suggest.mjs" decide 20261130-000000-ab ok`,
    `'${NODE}' '${BIN}/wk-suggest.mjs' 'decide' x no`,
    `cd /tmp && ${NODE} ${BIN}/wk-suggest.mjs decide x no`,
    `${NODE} ${BIN}/wk.mjs suggest decide x ok`,
    `${NODE} ${BIN}/wk.mjs wk-suggest decide x ok`,
    `${NODE} ${BIN}/wk-task.mjs merge T-1`,
    `${NODE} ${BIN}/wk-task.mjs undo T-1`,
    `${NODE} ${BIN}/wk-task.mjs automerge --all`,
    `${NODE} ${BIN}/wk-task.mjs approve-remove T-1`,
  ];
  for (const line of refused) {
    assert.ok(agy.OWNER_STEP.test(line), line);
    const o = capture(ev(line));
    assert.equal(o.decision, 'deny', line + ' ' + JSON.stringify(o));
    assert.match(o.reason, /Gemini never merges, undoes, discards or answers the owner's cards/, line);
    assert.equal(o.permissionOverrides, undefined, line);
  }
  const passes = [
    [`${NODE} ${BIN}/wk-suggest.mjs add --from gemini --title x`, `command(${NODE} ${BIN}/wk-suggest.mjs add)`],
    [`${NODE} ${BIN}/wk-suggest.mjs list --decided`, `command(${NODE} ${BIN}/wk-suggest.mjs list)`],
    [`${NODE} ${BIN}/wk-task.mjs done T-1 --note merged`, `command(${NODE} ${BIN}/wk-task.mjs done)`],
    [`${NODE} ${BIN}/wk-task.mjs show T-1`, `command(${NODE} ${BIN}/wk-task.mjs show)`],
  ];
  for (const [line, grant] of passes) {
    assert.equal(agy.OWNER_STEP.test(line), false, line);
    const o = capture(ev(line));
    assert.equal(o.decision, 'allow', line + ' ' + JSON.stringify(o));
    assert.deepEqual(o.permissionOverrides, [grant], line);
  }
});

test.after(() => { fs.rmSync(TMP, { recursive: true, force: true }); });
