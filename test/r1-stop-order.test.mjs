// P2-305 R1, review must-fix 1: Claude Code runs all the hooks of one event at the same time, so the order of two Stop hooks in
// hooks/hooks.json is not the order in which they run. Stop is therefore one hook: bin/wk-hook.mjs runs the evidence gate and only
// then starts the extras (core/hook_bus.py Stop --extras: the continue-file check of bin/wk-handoff.mjs, the graph sync, the scans
// and the Gemini bridge). These tests start every command hooks/hooks.json gives an event at once, as Claude Code does, and check
// that nothing after the gate acts on a stop the gate blocks (and that PreToolUse's extras, which keep their own hook, cannot undo a
// deny). They also cover how wk-hook starts the extras (--then): the hook's own input, their output passed on, and a failure logged
// that never blocks. Temporary HOME, WK_HOME and project only, removed at the end.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOK = path.join(ROOT, 'bin', 'wk-hook.mjs');
const EVIDENCE = path.join(ROOT, 'bin', 'wk-evidence.mjs');
const HOOKS = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks;
const GATE_NO_FILE = 'Evidence gate: your last message claims completion, but there is no session evidence file: no test command has run in this session. Run the narrowest test and show its output, or restate the claim as unverified and say which checks you skipped.';

const made = [];   // the temporary folders this file made under os.tmpdir(), removed at the end; nothing else is removed
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
function sandbox() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wk-r1-order-')));
  made.push(base);
  const home = path.join(base, 'home'), wk = path.join(home, '.wk'), proj = path.join(base, 'proj');
  fs.mkdirSync(wk, { recursive: true }); fs.mkdirSync(proj, { recursive: true });
  return { base, home, wk, proj };
}
// nothing of the caller's Watchkeeper or Claude settings leaks in; no graph is built in the temporary project
function envFor(sb, extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(WK_|CLAUDE_|REPROMPT_)/.test(k)) env[k] = v;
  return { ...env, HOME: sb.home, WK_HOME: sb.wk, CLAUDE_PROJECT_DIR: sb.proj, CLAUDE_PLUGIN_ROOT: ROOT, WK_GRAPHIFY_DEFAULT: '0', ...extra };
}
function run(sb, args, input, extra = {}) {
  const r = spawnSync(process.execPath, args, { input, env: envFor(sb, extra), encoding: 'utf8', timeout: 60000, cwd: sb.proj });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
function transcript(sb, text) {
  const f = path.join(sb.base, `transcript-${Math.random().toString(36).slice(2)}.jsonl`);
  fs.writeFileSync(f, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'go' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } }),
  ].join('\n') + '\n');
  return f;
}
const errLines = sb => { try { return fs.readFileSync(path.join(sb.wk, 'logs', 'hook-errors.log'), 'utf8').trim().split('\n'); } catch { return []; } };
const files = d => { try { return fs.readdirSync(d); } catch { return []; } };
// the bridge's claims (one file per claimed handoff) and the chain slots this hour, summed over all sessions
const claims = sb => files(path.join(sb.wk, 'bridge', 'claims')).filter(n => /^[0-9a-f]{32}$/.test(n));
const chains = sb => files(path.join(sb.wk, 'bridge', 'chains')).filter(n => n.endsWith('.json'))
  .reduce((n, f) => n + JSON.parse(fs.readFileSync(path.join(sb.wk, 'bridge', 'chains', f), 'utf8')).at.length, 0);
// a test run as the PostToolUse hook records it after a Bash call
function recordPass(sb, sid) {
  const r = run(sb, [EVIDENCE, 'record'], JSON.stringify({ session_id: sid, cwd: sb.proj, tool_name: 'Bash', tool_input: { command: 'node --test test/a.test.mjs' }, tool_response: { stdout: '# pass 3\n# fail 0\n', stderr: '' } }));
  assert.equal(r.code, 0, r.err);
}
// Every command hooks/hooks.json gives an event (for a tool event, those whose matcher takes the tool), all started at the same time
// with the same input, as Claude Code starts the hooks of one event
async function claudeRun(sb, event, payload) {
  const takes = e => !e.matcher || e.matcher === '*' || new RegExp('^(?:' + e.matcher + ')$').test(payload.tool_name || '');
  const cmds = HOOKS[event].filter(takes).flatMap(e => e.hooks.map(h => h.command.split('${CLAUDE_PLUGIN_ROOT}').join(ROOT)));
  const input = JSON.stringify(payload);
  return Promise.all(cmds.map(cmd => new Promise((resolve, reject) => {
    const p = spawn('/bin/sh', ['-c', cmd], { env: envFor(sb), cwd: sb.proj });
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { err += d; });
    p.on('error', reject);
    p.on('close', code => resolve({ cmd, code, out, err }));
    p.stdin.end(input);
  })));
}
const claudeStop = (sb, payload) => claudeRun(sb, 'Stop', payload);
// what Claude Code makes of the hooks' answers: exit 2 blocks with stderr; exit 0 with {"decision":"block"} on stdout blocks too
function blocks(runs) {
  const reasons = [];
  for (const r of runs) {
    assert.ok(r.code === 0 || r.code === 2, `${r.cmd} exited ${r.code}: ${r.err}`);
    if (r.code === 2) { reasons.push(r.err.trim()); continue; }
    let o = null; try { o = JSON.parse(r.out); } catch {}
    if (o && o.decision === 'block') reasons.push(o.reason);
  }
  return reasons;
}

test('Stop as Claude Code runs it (every Stop hook at once): a claim without evidence blocks, a waiting Gemini handoff stays unclaimed and no chain is counted; once the claim is proven the bridge offers it', async () => {
  const sb = sandbox();
  const repo = path.join(sb.base, 'other-repo');
  const shared = JSON.stringify({ workspaces: { [repo]: { workspace: repo, to_engine: 'claude', title: 'R1 handoff', updated_at: new Date().toISOString() } } });
  fs.writeFileSync(path.join(sb.wk, 'shared-workspace.json'), shared);
  const ev = { session_id: 'r1-order', cwd: sb.proj, hook_event_name: 'Stop', transcript_path: transcript(sb, 'All tests pass, done.'), stop_hook_active: false };
  // the gate's reason is the only one: the bridge neither claimed the handoff nor sent the tab to it
  assert.deepEqual(blocks(await claudeStop(sb, ev)), [GATE_NO_FILE]);
  assert.deepEqual(claims(sb), [], 'the handoff stays unclaimed, so another tab can still see it');
  assert.equal(chains(sb), 0, 'no chain slot was spent');
  assert.equal(fs.readFileSync(path.join(sb.wk, 'shared-workspace.json'), 'utf8'), shared);
  assert.deepEqual(errLines(sb), []);
  // the same claim, now with a passing test run: the gate lets the stop through, and only then does the bridge offer the handoff
  recordPass(sb, 'r1-order');
  assert.deepEqual(blocks(await claudeStop(sb, { ...ev, stop_hook_active: true })),
    [`Bridge: a handoff from Gemini waits: R1 handoff. Run /wk-take-task --handoff --cwd "${repo}" to take it.`]);
  assert.equal(claims(sb).length, 1);
  assert.equal(chains(sb), 1);
  assert.deepEqual(errLines(sb), []);
});

test('Stop as Claude Code runs it: the continue-file check of wk-handoff counts no try on a stop the gate blocks', async () => {
  const sb = sandbox();
  const sid = 'r1-continue';
  const stFile = path.join(sb.wk, 'handoff', 'sessions', `${sid}.json`);
  fs.mkdirSync(path.dirname(stFile), { recursive: true });
  fs.writeFileSync(stFile, JSON.stringify({ session: sid, cwd: sb.proj, asked_at: new Date().toISOString(), why: 'the context is large', file: path.join(sb.base, 'continue.md'), tries: 0, tokens: null }));
  const tries = () => JSON.parse(fs.readFileSync(stFile, 'utf8')).tries;
  const ev = { session_id: sid, cwd: sb.proj, hook_event_name: 'Stop', transcript_path: transcript(sb, 'Deployed and verified.'), stop_hook_active: false };
  assert.deepEqual(blocks(await claudeStop(sb, ev)), [GATE_NO_FILE]);
  assert.equal(tries(), 0, 'wk-handoff did not run: its two tries are not spent on stops the gate blocks');
  // a stop without a claim passes the gate; the continue-file check then runs and counts its try, as before
  const r = blocks(await claudeStop(sb, { ...ev, transcript_path: transcript(sb, 'Here is the plan for tomorrow.'), stop_hook_active: true }));
  assert.equal(r.length, 1);
  assert.match(r[0], /^The continue file is not ready: the file does not exist yet\. Fix .*continue\.md, then stop\.$/);
  assert.equal(tries(), 1);
});

test('hooks.json gives the Stop hook more time than wk-hook gives the extras, so the hook ends on its own and logs a slow run', () => {
  const stop = HOOKS.Stop.flatMap(e => e.hooks);
  assert.equal(stop.length, 1, 'one Stop hook: a second one would run alongside the gate, not after it');
  const ms = Number((fs.readFileSync(HOOK, 'utf8').match(/^const EXTRAS_MS = (\d+);/m) || [])[1]);
  assert.ok(ms >= 30000, `the extras get at least 30 s (${ms} ms)`);
  assert.ok(stop[0].timeout * 1000 >= ms + 10000, `hooks.json Stop timeout ${stop[0].timeout} s leaves 10 s beyond the extras' ${ms / 1000} s`);
});

test('PreToolUse as Claude Code runs it (both hooks at once for an edit): the guard\'s deny stands, since the extras beside it only add a note', async () => {
  const sb = sandbox();
  const ev = { session_id: 'r1-pre', cwd: sb.proj, hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(sb.proj, '.env'), old_string: 'a', new_string: 'b' } };
  const runs = await claudeRun(sb, 'PreToolUse', ev);
  assert.equal(runs.length, 2, 'wk-hook and, for the edit tools, the extras');
  const [guard, extras] = runs;
  assert.match(guard.cmd, /bin\/wk-hook\.sh" PreToolUse$/);   // P2-305 INT: the starter that finds node, then runs bin/wk-hook.mjs
  assert.equal(guard.code, 2);
  assert.match(guard.err, /^watchkeeper blocked/);
  assert.match(extras.cmd, /core\/hook_bus\.py" PreToolUse --extras$/);
  assert.equal(extras.code, 0, extras.err);
  assert.doesNotMatch(extras.out, /decision|permission|continue/i, 'the extras never answer with a decision of their own');
});

// a stand-in for core/hook_bus.py: it notes its arguments and input, then answers with the given JSON
function fakeExtras(sb, body) {
  const f = path.join(sb.base, `extras-${Math.random().toString(36).slice(2)}.py`);
  fs.writeFileSync(f, body);
  return f;
}
const recorder = (sb, answer) => fakeExtras(sb, [
  'import json, sys',
  'raw = sys.stdin.read()',
  "open(sys.argv[0] + '.seen', 'w').write(json.dumps({'argv': sys.argv[1:], 'raw': raw}))",
  `print(${JSON.stringify(JSON.stringify(answer))})`,
].join('\n') + '\n');
const seen = f => { try { return JSON.parse(fs.readFileSync(f + '.seen', 'utf8')); } catch { return null; } };

test('wk-hook Stop --then: the extras start only after the gate lets the stop through, get the hook\'s own input, and their answer is passed on', () => {
  const sb = sandbox();
  const fake = recorder(sb, { systemMessage: 'extras ran' });
  const plain = JSON.stringify({ session_id: 'r1-then', cwd: sb.proj, transcript_path: transcript(sb, 'Here is the plan for tomorrow.'), stop_hook_active: false });
  const ok = run(sb, [HOOK, 'Stop', '--then', fake], plain);
  assert.equal(ok.code, 0, ok.err);
  assert.deepEqual(JSON.parse(ok.out), { systemMessage: 'extras ran' });
  assert.deepEqual(seen(fake), { argv: ['Stop', '--extras'], raw: plain });
  fs.rmSync(fake + '.seen');
  // a claim without evidence: the gate blocks, and the extras never start
  const claim = JSON.stringify({ session_id: 'r1-then', cwd: sb.proj, transcript_path: transcript(sb, 'All tests pass, done.'), stop_hook_active: false });
  const blocked = run(sb, [HOOK, 'Stop', '--then', fake], claim);
  assert.equal(blocked.code, 2);
  assert.equal(blocked.err, GATE_NO_FILE + '\n');
  assert.equal(seen(fake), null);
  // past evidence.maxBlocks the gate lets the stop through with its note; the extras then run, as they did after a capped gate before
  const capped = run(sb, [HOOK, 'Stop', '--then', fake], JSON.stringify({ ...JSON.parse(claim), stop_hook_active: true }));
  assert.equal(capped.code, 0, capped.err);
  assert.deepEqual(JSON.parse(capped.out), { systemMessage: 'extras ran' });
  assert.match(capped.err, /^watchkeeper: evidence gate gave up after \d+ nudge\(s\)/);
  assert.deepEqual(seen(fake).argv, ['Stop', '--extras']);
  assert.deepEqual(errLines(sb), []);
});

test('wk-hook Stop --then: with the Stop switch on there is no gate, as before, and the extras start with --stop-switch', () => {
  const sb = sandbox();
  const fake = recorder(sb, { systemMessage: 'copied' });
  fs.writeFileSync(path.join(sb.wk, 'KILL'), '');
  const claim = JSON.stringify({ session_id: 'r1-kill', cwd: sb.proj, transcript_path: transcript(sb, 'All tests pass, done.') });
  const r = run(sb, [HOOK, 'Stop', '--then', fake], claim, { WK_HOOK_TEST_CRASH: '1' });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), { systemMessage: 'copied' });
  assert.deepEqual(seen(fake), { argv: ['Stop', '--extras', '--stop-switch'], raw: claim });
  assert.equal(fs.existsSync(path.join(sb.proj, '.wk', 'evidence')), false, 'the gate did not run');
  assert.deepEqual(errLines(sb), []);
});

test('wk-hook Stop --then: a failed check starts no extras, in a job (blocked) or in a tab\'s first week (let through)', () => {
  const sb = sandbox();
  const fake = recorder(sb, { systemMessage: 'extras ran' });
  const plain = JSON.stringify({ session_id: 'r1-crash', cwd: sb.proj, transcript_path: transcript(sb, 'Here is the plan for tomorrow.'), stop_hook_active: false });
  const job = run(sb, [HOOK, 'Stop', '--then', fake], plain, { WK_CLAUDE_JOB: '1', WK_HOOK_TEST_CRASH: '1' });
  assert.equal(job.code, 2);
  assert.match(job.err, /^watchkeeper blocked \(check failed\)/);
  const tab = run(sb, [HOOK, 'Stop', '--then', fake], plain, { WK_HOOK_TEST_CRASH: '1' });
  assert.equal(tab.code, 0, tab.err);
  assert.match(JSON.parse(tab.out).systemMessage, /^Watchkeeper warning: this stop was not checked \(no evidence check\)\. The safety check itself failed \(test crash/);   // P2-305 INT: the plain warning
  assert.equal(seen(fake), null, 'the extras never started');
});

test('wk-hook Stop --then: extras that fail, cannot start or run too long are logged, and the stop goes through without their output', () => {
  const sb = sandbox();
  const plain = JSON.stringify({ session_id: 'r1-fail', cwd: sb.proj, transcript_path: transcript(sb, 'Here is the plan for tomorrow.'), stop_hook_active: false });
  const broken = fakeExtras(sb, 'import sys\nprint(\'{"decision":"block","reason":"half"}\')\nsys.stderr.write("extras broke\\n")\nsys.exit(3)\n');
  let r = run(sb, [HOOK, 'Stop', '--then', broken], plain);
  assert.deepEqual(r, { code: 0, out: '', err: '' });
  assert.match(errLines(sb).at(-1), /Stop extras: python3 extras-\w+\.py exited 3 \(extras broke\); the stop goes on without them$/);
  r = run(sb, [HOOK, 'Stop', '--then', path.join(sb.base, 'missing.py')], plain);
  assert.deepEqual(r, { code: 0, out: '', err: '' });
  assert.match(errLines(sb).at(-1), /Stop extras: python3 missing\.py exited 2 \(.*missing\.py.*\); the stop goes on without them$/);
  // no python3 on the PATH (node itself is started by its full path)
  const empty = path.join(sb.base, 'empty-bin'); fs.mkdirSync(empty);
  r = run(sb, [HOOK, 'Stop', '--then', broken], plain, { PATH: empty });
  assert.deepEqual(r, { code: 0, out: '', err: '' });
  assert.match(errLines(sb).at(-1), /Stop extras: python3 extras-\w+\.py failed \(.*ENOENT.*\); the stop goes on without them$/);
  // too slow: stopped at the extras' limit (shortened here), well before the hook's own timeout
  const slow = fakeExtras(sb, 'import time\ntime.sleep(30)\n');
  const t0 = Date.now();
  r = run(sb, [HOOK, 'Stop', '--then', slow], plain, { WK_HOOK_EXTRAS_TIMEOUT_MS: '400' });
  assert.deepEqual(r, { code: 0, out: '', err: '' });
  assert.ok(Date.now() - t0 < 15000, `ended after ${Date.now() - t0} ms`);
  assert.match(errLines(sb).at(-1), /Stop extras: python3 extras-\w+\.py took longer than 0\.4 s and was stopped; the stop goes on without them$/);
  assert.equal(errLines(sb).length, 4);
});
