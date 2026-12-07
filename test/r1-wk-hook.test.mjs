// P2-305 R1: bin/wk-hook.mjs, the safety check every Claude tab and job runs first on PreToolUse and Stop: the Stop switch first,
// then the guard (PreToolUse) or the evidence gate (Stop), all in one node process; and what happens when the check itself fails.
// Temporary HOME, WK_HOME and project only; the failure is injected with WK_HOOK_TEST_CRASH=1 or a copy of bin/ with a broken file.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOK = path.join(ROOT, 'bin', 'wk-hook.mjs');
const GUARD = path.join(ROOT, 'bin', 'wk-guard.mjs');
const EVIDENCE = path.join(ROOT, 'bin', 'wk-evidence.mjs');
const DAY = 86400000;
const MAX_BLOCKS = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'gates.json'), 'utf8')).evidence.maxBlocks;

function sandbox() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wk-r1-hook-')));
  const home = path.join(base, 'home'), wk = path.join(home, '.wk'), proj = path.join(base, 'proj');
  fs.mkdirSync(wk, { recursive: true }); fs.mkdirSync(proj, { recursive: true });
  return { base, home, wk, proj };
}
// nothing of the caller's Watchkeeper or Claude settings leaks in: a job's WK_CLAUDE_JOB, for one, would change the rules
function envFor(sb, extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(WK_|CLAUDE_|REPROMPT_)/.test(k)) env[k] = v;
  return { ...env, HOME: sb.home, WK_HOME: sb.wk, CLAUDE_PROJECT_DIR: sb.proj, ...extra };
}
function run(sb, args, input, extra = {}) {
  const r = spawnSync(process.execPath, args, { input, env: envFor(sb, extra), encoding: 'utf8', timeout: 30000, cwd: sb.proj });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const hook = (sb, event, payload, extra = {}, script = HOOK) => run(sb, [script, event], JSON.stringify(payload), extra);
const call = (sb, tool, input) => ({ session_id: 'r1', cwd: sb.proj, hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input });
const plainRead = sb => call(sb, 'Read', { file_path: path.join(sb.proj, 'a.txt') });
const plainWrite = sb => call(sb, 'Write', { file_path: path.join(sb.proj, 'a.txt'), content: 'hello' });
const errLines = sb => { try { return fs.readFileSync(path.join(sb.wk, 'logs', 'hook-errors.log'), 'utf8').trim().split('\n'); } catch { return []; } };
const marker = sb => path.join(sb.wk, 'hook-first-run');
function transcript(sb, text) {
  const f = path.join(sb.base, `transcript-${Math.random().toString(36).slice(2)}.jsonl`);
  fs.writeFileSync(f, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'go' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } }),
  ].join('\n') + '\n');
  return f;
}

test('PreToolUse: the guard runs inside the hook, and its deny is exit 2 with the plain reason', () => {
  const sb = sandbox();
  const r = hook(sb, 'PreToolUse', call(sb, 'Read', { file_path: path.join(sb.proj, '.env') }));
  assert.equal(r.code, 2);
  assert.match(r.err, /^watchkeeper blocked \(path\): .*\/proj\/\.env is excluded by gates\.json; ask the owner for a gate\.\n$/);
  assert.equal(r.out, '');
  assert.match(fs.readFileSync(path.join(sb.proj, '.wk', 'blocked.log'), 'utf8'), / path .*\.env is excluded/);
});

test('PreToolUse: ordinary calls pass with exit 0 and print nothing', () => {
  const sb = sandbox();
  for (const ev of [plainRead(sb), plainWrite(sb), call(sb, 'Bash', { command: 'ls -la' })]) {
    const r = hook(sb, 'PreToolUse', ev);
    assert.equal(r.code, 0, `${ev.tool_name}: ${r.err}`);
    assert.equal(r.out + r.err, '', ev.tool_name);
  }
  assert.deepEqual(errLines(sb), []);
});

test('PreToolUse: no input, or input without a tool name, is denied (the guard fails closed, as before)', () => {
  const sb = sandbox();
  for (const input of ['', '{}', 'not json', '[1,2]']) {
    const r = run(sb, [HOOK, 'PreToolUse'], input);
    assert.equal(r.code, 2, input);
    assert.match(r.err, /^watchkeeper blocked \(input\): hook input without a tool name; failing closed\./, input);
  }
});

test('Stop switch first: with ~/.wk/KILL only read-only tools run, and those still pass every guard rule', () => {
  const sb = sandbox();
  fs.writeFileSync(path.join(sb.wk, 'KILL'), '');
  for (const ev of [plainWrite(sb), call(sb, 'Bash', { command: 'ls' }), call(sb, 'WebFetch', { url: 'https://example.org' }), call(sb, 'mcp__x__y', {})]) {
    const r = hook(sb, 'PreToolUse', ev);
    assert.equal(r.code, 2, ev.tool_name);
    assert.match(r.err, /^watchkeeper blocked \(kill\): kill switch .*\/home\/\.wk\/KILL is on: only Read, Grep, Glob, LS, NotebookRead may run\. The owner removes the file to resume\./, ev.tool_name);
  }
  assert.equal(hook(sb, 'PreToolUse', plainRead(sb)).code, 0);
  const secret = hook(sb, 'PreToolUse', call(sb, 'Read', { file_path: path.join(sb.proj, '.env') }));
  assert.equal(secret.code, 2);
  assert.match(secret.err, /^watchkeeper blocked \(path\)/);
  assert.match(fs.readFileSync(path.join(sb.proj, '.wk', 'blocked.log'), 'utf8'), / kill kill switch /);
});

test('Stop switch: the file in $WK_HOME (the one core/hook_bus.py reads) counts as well', () => {
  const sb = sandbox();
  const other = path.join(sb.base, 'wk-elsewhere'); fs.mkdirSync(other); fs.writeFileSync(path.join(other, 'KILL'), '');
  const r = hook(sb, 'PreToolUse', plainWrite(sb), { WK_HOME: other });
  assert.equal(r.code, 2);
  assert.match(r.err, /^watchkeeper blocked \(kill\): kill switch .*wk-elsewhere\/KILL is on/);
});

test('Stop switch comes before a failure: a broken check opens no write, and Stop does nothing while the switch is on', () => {
  const sb = sandbox();
  fs.writeFileSync(path.join(sb.wk, 'KILL'), '');
  const w = hook(sb, 'PreToolUse', plainWrite(sb), { WK_HOOK_TEST_CRASH: '1' });
  assert.equal(w.code, 2);
  assert.match(w.err, /^watchkeeper blocked \(kill\)/);
  const s = hook(sb, 'Stop', { session_id: 'r1', cwd: sb.proj, transcript_path: transcript(sb, 'All tests pass, done.') }, { WK_HOOK_TEST_CRASH: '1' });
  assert.equal(s.code, 0);
  assert.equal(s.out + s.err, '');
  assert.deepEqual(errLines(sb), [], 'nothing failed: the switch answered first');
});

test('WK_HOOK_TEST_CRASH is ignored unless WK_HOME is a temporary folder (never on a real home)', () => {
  const sb = sandbox();
  // outside the temporary folder: this checkout, or the account's home when the checkout is itself in the temporary folder
  // (the public copy's tests run from one; P2-306); the folder is removed at the end
  const tmp = fs.realpathSync(os.tmpdir()), root = fs.realpathSync(ROOT);
  const base = root.startsWith(tmp + path.sep) ? fs.realpathSync(os.userInfo().homedir) : ROOT;
  const notTmp = fs.mkdtempSync(path.join(base, '.r1-not-tmp-'));
  try {
    const wk = path.join(notTmp, '.wk'); fs.mkdirSync(wk, { recursive: true });
    const w = hook(sb, 'PreToolUse', plainWrite(sb), { WK_HOME: wk, WK_HOOK_TEST_CRASH: '1' });
    assert.equal(w.code, 0);
    assert.equal(w.out + w.err, '', 'an ordinary check ran: no failure, no first-week warning');
    assert.equal(fs.existsSync(path.join(wk, 'logs', 'hook-errors.log')), false, 'nothing failed');
    const c = hook(sb, 'PreToolUse', plainWrite(sb), { WK_HOOK_TEST_CRASH: '1' });
    assert.ok(errLines(sb).length > 0, 'in a temporary WK_HOME the injected failure still happens: ' + c.err);
  } finally { fs.rmSync(notTmp, { recursive: true, force: true }); }
});

test('A failed check inside a job blocks (WK_CLAUDE_JOB or WK_ENGINE set)', () => {
  for (const extra of [{ WK_CLAUDE_JOB: '1' }, { WK_ENGINE: 'antigravity' }]) {
    const sb = sandbox();
    const r = hook(sb, 'PreToolUse', plainRead(sb), { ...extra, WK_HOOK_TEST_CRASH: '1' });
    assert.equal(r.code, 2, JSON.stringify(extra));
    assert.equal(r.out, '');
    assert.match(r.err, /^watchkeeper blocked \(check failed\): the safety check itself failed \(test crash \(WK_HOOK_TEST_CRASH=1\)\); inside a job a failure blocks\. Details: .*\/home\/\.wk\/logs\/hook-errors\.log\.\n$/);
    assert.match(errLines(sb).at(-1), /^\d{4}-\d\d-\d\dT[\d:.]+Z PreToolUse job: the check failed \(test crash \(WK_HOOK_TEST_CRASH=1\)\); blocked$/);
  }
});

test("A failed check in the owner's tab, in its first week, is logged and let through with a note the owner sees", () => {
  const sb = sandbox();
  assert.equal(fs.existsSync(marker(sb)), false);
  const r = hook(sb, 'PreToolUse', plainWrite(sb), { WK_HOOK_TEST_CRASH: '1' });
  assert.equal(r.code, 0, r.err);
  const started = Date.parse(fs.readFileSync(marker(sb), 'utf8').trim());
  assert.ok(Math.abs(Date.now() - started) < 60000, 'the first run wrote the start date');
  assert.equal(fs.statSync(marker(sb)).mode & 0o777, 0o600);
  const until = new Date(started + 7 * DAY).toISOString().slice(0, 10);
  const msg = JSON.parse(r.out).systemMessage;
  // P2-305 INT (review of R1, should-fix 2): the note is a warning in plain words now; it names the tool that was not checked
  assert.equal(msg, `Watchkeeper warning: this Write call was not checked. The safety check itself failed (test crash (WK_HOOK_TEST_CRASH=1)). Until ${until}, its first week on this Mac, a check that fails is only logged (${path.join(sb.wk, 'logs', 'hook-errors.log')}) and the call goes through; after that it blocks. The Stop switch still works. To see the state: /wk doctor.`);
  assert.match(errLines(sb).at(-1), new RegExp(`PreToolUse tab: the check failed \\(test crash \\(WK_HOOK_TEST_CRASH=1\\)\\); allowed, first week until ${until}$`));
  assert.equal(fs.statSync(path.join(sb.wk, 'logs', 'hook-errors.log')).mode & 0o777, 0o600);
});

test('A failed check in a tab blocks once the first week is over, or when its start date cannot be trusted', () => {
  const cases = [
    [new Date(Date.now() - 8 * DAY).toISOString(), /; its first week, when a failure was only logged, ended on \d{4}-\d\d-\d\d\. Details: /],
    ['not a date', /; the start date of its first week cannot be read, so a failure blocks\. Details: /],
    [new Date(Date.now() + 3 * DAY).toISOString(), /; the start date of its first week cannot be read, so a failure blocks\. Details: /],
  ];
  for (const [content, why] of cases) {
    const sb = sandbox();
    fs.writeFileSync(marker(sb), content + '\n');
    const r = hook(sb, 'PreToolUse', plainRead(sb), { WK_HOOK_TEST_CRASH: '1' });
    assert.equal(r.code, 2, content);
    assert.match(r.err, /^watchkeeper blocked \(check failed\): the safety check itself failed \(test crash/, content);
    assert.match(r.err, why, content);
    assert.equal(fs.readFileSync(marker(sb), 'utf8'), content + '\n', 'the start date is never moved');
  }
});

test('The start date is written once, by the first run of either event, and later runs keep it', () => {
  const sb = sandbox();
  assert.equal(hook(sb, 'Stop', { session_id: 'r1', cwd: sb.proj }).code, 0);
  const first = fs.readFileSync(marker(sb), 'utf8');
  assert.match(first, /^\d{4}-\d\d-\d\dT[\d:.]+Z\n$/);
  assert.equal(hook(sb, 'PreToolUse', plainRead(sb)).code, 0);
  assert.equal(hook(sb, 'PreToolUse', plainRead(sb), { WK_HOOK_TEST_CRASH: '1' }).code, 0);
  assert.equal(fs.readFileSync(marker(sb), 'utf8'), first);
});

test('Stop: the evidence gate runs inside the hook; a claim with no test run blocks (exit 2, the reason on stderr and as JSON)', () => {
  const sb = sandbox();
  const ev = { session_id: 'r1-stop', cwd: sb.proj, transcript_path: transcript(sb, 'All tests pass, done.'), stop_hook_active: false };
  const r = hook(sb, 'Stop', ev);
  assert.equal(r.code, 2);
  assert.match(r.err, /^Evidence gate: your last message claims completion, but there is no session evidence file: no test command has run in this session\. Run the narrowest test/);
  assert.deepEqual(JSON.parse(r.out), { decision: 'block', reason: r.err.trim() });
  // the same turn's later stops: past evidence.maxBlocks nudges the stop goes through and .wk/defects.log counts the unverified done
  let again = null;
  for (let i = 1; i <= MAX_BLOCKS; i++) again = hook(sb, 'Stop', { ...ev, stop_hook_active: true });
  assert.equal(again.code, 0);
  assert.equal(again.out, '');
  assert.match(again.err, new RegExp(`^watchkeeper: evidence gate gave up after ${MAX_BLOCKS} nudge\\(s\\)`));
  assert.match(fs.readFileSync(path.join(sb.proj, '.wk', 'defects.log'), 'utf8'), /r1-stop unverified-done: there is no session evidence file/);
  assert.deepEqual(errLines(sb), [], 'a deny is not a failure of the check');
});

test('Stop: a message without a claim passes; a test run recorded by bin/wk-evidence.mjs record satisfies a claim', () => {
  const sb = sandbox();
  const plain = hook(sb, 'Stop', { session_id: 'r1-ok', cwd: sb.proj, transcript_path: transcript(sb, 'Here is the plan for tomorrow.') });
  assert.equal(plain.code, 0, plain.err);
  assert.equal(plain.out + plain.err, '');
  // the script as core/hook_bus.py runs it after a Bash call (PostToolUse)
  const rec = run(sb, [EVIDENCE, 'record'], JSON.stringify({ session_id: 'r1-ok', cwd: sb.proj, tool_name: 'Bash', tool_input: { command: 'node --test test/a.test.mjs' }, tool_response: { stdout: '# pass 3\n# fail 0\n', stderr: '' } }));
  assert.equal(rec.code, 0, rec.err);
  const r = hook(sb, 'Stop', { session_id: 'r1-ok', cwd: sb.proj, transcript_path: transcript(sb, 'All tests pass, done.') });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out + r.err, '');
});

test('bin/wk-evidence.mjs gate, run as a script, behaves as before (JSON block on stdout, exit 0)', () => {
  const sb = sandbox();
  const r = run(sb, [EVIDENCE, 'gate'], JSON.stringify({ session_id: 'r1-cli', cwd: sb.proj, transcript_path: transcript(sb, 'Deployed and verified.') }));
  assert.equal(r.code, 0, r.err);
  const out = JSON.parse(r.out);
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /^Evidence gate: your last message claims completion, but there is no session evidence file/);
});

test('Stop: a failed check blocks at most once per turn, so a broken check cannot keep a job running', () => {
  const sb = sandbox();
  const ev = { session_id: 'r1-loop', cwd: sb.proj, stop_hook_active: false };
  const env = { WK_CLAUDE_JOB: '1', WK_HOOK_TEST_CRASH: '1' };
  const first = hook(sb, 'Stop', ev, env);
  assert.equal(first.code, 2);
  assert.match(first.err, /^watchkeeper blocked \(check failed\): the safety check itself failed \(test crash .*\); inside a job a failure blocks\./);
  assert.deepEqual(JSON.parse(first.out), { decision: 'block', reason: first.err.trim() });
  const second = hook(sb, 'Stop', { ...ev, stop_hook_active: true }, env);
  assert.equal(second.code, 0);
  assert.equal(second.out, '');
  assert.match(second.err, /^watchkeeper: the safety check failed again \(test crash .*\); the stop goes through\./);
  assert.match(errLines(sb).at(-1), /Stop job: the check failed \(test crash .*\); allowed, a failure already blocked this stop once$/);
});

test('An unknown event is a failed check, never a silent pass', () => {
  const sb = sandbox();
  const r = hook(sb, 'PostToolUse', { session_id: 'r1' }, { WK_CLAUDE_JOB: '1' });
  assert.equal(r.code, 2);
  assert.match(r.err, /the safety check itself failed \(unknown event "PostToolUse"; wk-hook runs on PreToolUse and Stop\); inside a job a failure blocks/);
  const none = run(sb, [HOOK], '{}', { WK_CLAUDE_JOB: '1' });
  assert.equal(none.code, 2);
  assert.match(none.err, /unknown event ""/);
});

test('A file that cannot load is a failed check under the same rules, never a bare node error', () => {
  // a copy of the plugin's bin/ whose lib.mjs does not parse: wk-hook loads only node's own modules before its error handler runs
  const sb = sandbox();
  const bin = path.join(sb.base, 'plugin', 'bin'); fs.mkdirSync(bin, { recursive: true });
  for (const f of ['wk-hook.mjs', 'wk-guard.mjs', 'wk-evidence.mjs', 'api-drive-lib.mjs']) fs.copyFileSync(path.join(ROOT, 'bin', f), path.join(bin, f));
  fs.writeFileSync(path.join(bin, 'lib.mjs'), 'export const = broken;\n');
  const script = path.join(bin, 'wk-hook.mjs');
  const job = hook(sb, 'PreToolUse', plainRead(sb), { WK_CLAUDE_JOB: '1' }, script);
  assert.equal(job.code, 2);
  assert.match(job.err, /^watchkeeper blocked \(check failed\): the safety check itself failed \(.+\); inside a job a failure blocks\./);
  const stop = hook(sb, 'Stop', { session_id: 'r1', cwd: sb.proj }, { WK_CLAUDE_JOB: '1' }, script);
  assert.equal(stop.code, 2);
  assert.equal(JSON.parse(stop.out).decision, 'block');
  const tab = hook(sb, 'PreToolUse', plainRead(sb), {}, script);
  assert.equal(tab.code, 0, tab.err);
  assert.match(JSON.parse(tab.out).systemMessage, /^Watchkeeper warning: this Read call was not checked\. The safety check itself failed \(.+\)\. Until /);
  assert.equal(errLines(sb).length, 3);
});

test("The guard's own errors stay denies, in the first week too: a project policy override that does not parse blocks", () => {
  const sb = sandbox();
  fs.mkdirSync(path.join(sb.proj, '.wk'), { recursive: true });
  fs.writeFileSync(path.join(sb.proj, '.wk', 'gates.json'), '{ not json');
  const r = hook(sb, 'PreToolUse', plainRead(sb));
  assert.equal(r.code, 2);
  assert.match(r.err, /^watchkeeper guard error, failing closed: project override .*\/proj\/\.wk\/gates\.json does not parse/);
  assert.deepEqual(errLines(sb), [], 'not a failure of the check: the guard answered');
  // the guard as a script says the same
  const cli = run(sb, [GUARD], JSON.stringify(plainRead(sb)));
  assert.equal(cli.code, 2);
  assert.equal(cli.err, r.err);
});

test('bin/wk-guard.mjs: as a script it behaves as before; loaded by wk-hook it runs nothing on import and check() gives the same answer', () => {
  const sb = sandbox();
  const deny = run(sb, [GUARD], JSON.stringify(call(sb, 'Read', { file_path: path.join(sb.proj, '.env') })));
  assert.equal(deny.code, 2);
  assert.match(deny.err, /^watchkeeper blocked \(path\): .*\.env is excluded by gates\.json/);
  const allow = run(sb, [GUARD], JSON.stringify(plainRead(sb)));
  assert.equal(allow.code, 0);
  assert.equal(allow.out + allow.err, '');
  const probe = [
    "globalThis[Symbol.for('watchkeeper.hook.in-process')] = true;",
    `const { check } = await import(${JSON.stringify(pathToFileURL(GUARD).href)});`,
    `const a = check(${JSON.stringify(call(sb, 'Read', { file_path: path.join(sb.proj, '.env') }))});`,
    `const b = check(${JSON.stringify(plainRead(sb))});`,
    'console.log(JSON.stringify([a && a.rule, a && a.line, b]));',
  ].join('\n');
  const r = run(sb, ['--input-type=module', '-e', probe], '');
  assert.equal(r.code, 0, r.err);
  const [rule, line, ok] = JSON.parse(r.out);
  assert.equal(rule, 'path');
  assert.equal(line + '\n', deny.err);
  assert.equal(ok, null);
});
