// P2-305 R2: bin/claude-run.mjs, the one launcher of headless Claude Code calls. A fake `claude` records each call (argv,
// stdin, folder, environment) and plays Claude Code's stream-json. HOME, WK_HOME and WK_LEDGER point into temp folders, so
// the real ~/.wk, Stop switch and ledger are never touched, and no model is called.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'bin', 'claude-run.mjs');
const realKill = path.join(os.homedir(), '.wk', 'KILL'), realKillBefore = fs.existsSync(realKill);
const realLedger = path.join(os.homedir(), '.wk', 'ledger.jsonl');
const realLedgerSize = (() => { try { return fs.statSync(realLedger).size; } catch { return null; } })();
const TOP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r2-run-')));
process.env.HOME = path.join(TOP, 'home');
process.env.WK_HOME = path.join(TOP, 'home', '.wk');
process.env.WK_LEDGER = path.join(TOP, 'home', '.wk', 'ledger.jsonl');
fs.mkdirSync(process.env.WK_HOME, { recursive: true });
const cr = await import(pathToFileURL(CLI).href);
const wkc = await import(pathToFileURL(path.join(ROOT, 'bin', 'wk-claude.mjs')).href);

const FAKE = `#!/usr/bin/env node
import fs from 'node:fs'; import path from 'node:path'; import { spawn } from 'node:child_process';
const argv = process.argv.slice(2), input = fs.readFileSync(0, 'utf8');
const at = k => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
const model = at('--model'), sid = at('--resume') || 'sess-' + process.pid;
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(CLAUDE|ANTHROPIC|WK_|REPROMPT|PATH$)/.test(k)));
fs.writeFileSync(path.join(process.env.FAKE_REC, Date.now() + '-' + process.pid + '.json'), JSON.stringify({ argv, input, cwd: process.cwd(), env, pid: process.pid }));
const out = o => process.stdout.write(JSON.stringify(o) + '\\n');
out({ type: 'system', subtype: 'init', session_id: sid, model });
const mode = process.env.FAKE_MODE || '';
if (mode === 'slow') {   // a helper of its own (same process group), recorded so a test can check it ends too
  const k = spawn('sleep', ['60'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(process.env.FAKE_REC, 'helper-' + process.pid + '.pid'), String(k.pid));
  setTimeout(() => {}, 60000);
}
else if (mode === 'fail') { out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'API Error: 500 the server broke', session_id: sid, num_turns: 1, total_cost_usd: 0.01 }); process.exitCode = 1; }
else {
  out({ type: 'assistant', parent_tool_use_id: null, message: { model, content: [{ type: 'tool_use', id: 't1', name: 'Agent', input: { description: 'a part' } }] } });
  out({ type: 'assistant', parent_tool_use_id: 't1', message: { model: 'claude-haiku-4-5', content: [{ type: 'tool_use', id: 't2', name: 'Read', input: { file_path: 'a.md' } }] } });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'hi from ' + model, session_id: sid, num_turns: 3, total_cost_usd: 0.25,
    usage: { input_tokens: 10, cache_read_input_tokens: 200, cache_creation_input_tokens: 30, output_tokens: 40 },
    modelUsage: { [model]: { costUSD: 0.2, inputTokens: 10 }, 'claude-haiku-4-5': { costUSD: 0.05, inputTokens: 5 } } });
}
`;
const fake = path.join(TOP, 'fake-claude.mjs'); fs.writeFileSync(fake, FAKE, { mode: 0o755 });
let nRec = 0;
const rec = () => { const d = path.join(TOP, `calls-${++nRec}`); fs.mkdirSync(d); return d; };
const calls = d => fs.readdirSync(d).filter(f => f.endsWith('.json')).sort().map(f => JSON.parse(fs.readFileSync(path.join(d, f), 'utf8')));
const proj = path.join(TOP, 'home', 'Projects', 'app'); fs.mkdirSync(proj, { recursive: true });
const parent = { CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CODE_SESSION_ID: 'parent', CLAUDE_CODE_OAUTH_TOKEN: 'plan-login', ANTHROPIC_API_KEY: 'test-not-a-key',
  ANTHROPIC_BASE_URL: 'https://example.invalid', CLAUDE_PROJECT_DIR: TOP, CLAUDE_EFFORT: 'low', CLAUDE_AGENT_ID: 'x' };
const baseEnv = r => ({ PATH: process.env.PATH, HOME: process.env.HOME, WK_HOME: process.env.WK_HOME, WK_LEDGER: process.env.WK_LEDGER, FAKE_REC: r, ...parent });
const cli = (args, { input = 'Say hi', env = {} } = {}) => {
  const r = rec();
  const e = { ...baseEnv(r), WK_CLAUDE_BIN: fake, ...env };
  for (const k of Object.keys(e)) if (e[k] === undefined) delete e[k];
  const p = spawnSync(process.execPath, [CLI, ...args], { input, env: e, encoding: 'utf8', timeout: 30000, cwd: proj });
  return { ...p, calls: calls(r) };
};
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

after(() => {
  assert.equal(fs.existsSync(realKill), realKillBefore, 'the real Stop switch is untouched');
  assert.equal((() => { try { return fs.statSync(realLedger).size; } catch { return null; } })(), realLedgerSize, 'the real ledger is untouched');
  fs.rmSync(TOP, { recursive: true, force: true });
});

test('claudeArgv: -p first, the prompt never on the command line, auto mode by default, --verbose only for stream-json, this checkout\'s plugin always', () => {
  assert.deepEqual(cr.claudeArgv({ model: 'opus', effort: 'max', appendSystemPromptFile: '/d.md', allowedTools: ['Skill'], resume: 's1' }),
    ['-p', '--model', 'opus', '--effort', 'max', '--permission-mode', 'auto', '--output-format', 'stream-json', '--verbose', '--plugin-dir', ROOT, '--append-system-prompt-file', '/d.md', '--allowedTools', 'Skill', '--resume', 's1']);
  assert.deepEqual(cr.claudeArgv({ model: 'claude-haiku-4-5', outputFormat: 'json', permissionMode: 'plan', jsonSchema: { type: 'object' }, maxBudgetUsd: 0.05 }),
    ['-p', '--model', 'claude-haiku-4-5', '--permission-mode', 'plan', '--output-format', 'json', '--plugin-dir', ROOT, '--json-schema', '{"type":"object"}', '--max-budget-usd', '0.05']);
  // the plugin: this checkout (it holds .claude-plugin/plugin.json) unless the caller names another folder; none only for false
  assert.equal(cr.PLUGIN_ROOT, ROOT); assert.equal(cr.pluginName(ROOT), 'watchkeeper');
  for (const v of [undefined, null]) assert.deepEqual(cr.claudeArgv({ model: 'opus', pluginDir: v }).slice(-2), ['--plugin-dir', ROOT]);
  assert.deepEqual(cr.claudeArgv({ model: 'opus', pluginDir: '/opt/wk-copy' }).slice(-2), ['--plugin-dir', '/opt/wk-copy']);
  assert.ok(!cr.claudeArgv({ model: 'opus', pluginDir: false }).includes('--plugin-dir'));
  assert.ok(!cr.claudeArgv({ model: 'opus', prompt: 'secret words' }).includes('secret words'));
});

test('claudeArgv refuses what could widen a call: bypassPermissions, an option smuggled in a value, a bad model or session', () => {
  for (const [o, re] of [
    [{ model: 'opus', permissionMode: 'bypassPermissions' }, /never bypassPermissions/],
    [{ model: 'opus', appendSystemPromptFile: '--dangerously-skip-permissions' }, /takes a path/],
    [{ model: 'opus', allowedTools: ['Bash', '--permission-mode'] }, /list of tool names/],
    [{ model: '--model' }, /model takes/],
    [{ model: 'opus; rm -rf /' }, /model takes/],
    [{ model: 'opus', resume: '../x' }, /session id/],
    [{ model: 'opus', effort: 'max --verbose' }, /effort takes/],
    [{ model: 'opus', kind: 'Upkeep!' }, /kind takes/],
    [{ model: 'opus', maxBudgetUsd: -1 }, /above 0/],
    [{ model: 'opus', outputFormat: 'text' }, /stream-json or json/],
    [{ model: 'opus', pluginDir: '--dangerously-skip-permissions' }, /plugin folder takes an absolute path/],
    [{ model: 'opus', pluginDir: 'plugins/wk' }, /plugin folder takes an absolute path/],
    [{ model: 'opus', pluginDir: true }, /plugin folder takes an absolute path/],
  ]) {
    assert.match(cr.argvProblem(o), re);
    assert.throws(() => cr.claudeArgv(o), re);
  }
  assert.deepEqual([...cr.PERMISSION_MODES].sort(), ['acceptEdits', 'auto', 'dontAsk', 'manual', 'plan']);
});

test('the environment: no parent session, no API keys; the plan login stays; every call carries the three markers', () => {
  const e = cr.jobEnv(cr.cleanEnv({ ...parent, PATH: '/usr/bin', FOO: 'bar', UNDEF: undefined }));
  assert.deepEqual(Object.keys(e).sort(), ['CLAUDE_CODE_OAUTH_TOKEN', 'FOO', 'PATH', 'REPROMPT_INTERNAL_CALL', 'WK_CLAUDE_JOB', 'WK_GRAPHIFY_DEFAULT']);
  assert.equal(e.WK_CLAUDE_JOB, '1'); assert.equal(e.WK_GRAPHIFY_DEFAULT, '0'); assert.equal(e.REPROMPT_INTERNAL_CALL, '1');
  assert.equal(cr.jobEnv({ WK_CLAUDE_JOB: '20261207-010101-x', WK_GRAPHIFY_DEFAULT: '1' }).WK_CLAUDE_JOB, '20261207-010101-x', 'a job id is kept');
  assert.equal(cr.jobEnv({ WK_GRAPHIFY_DEFAULT: '1' }).WK_GRAPHIFY_DEFAULT, '0', 'Graphify stays quiet whatever the caller set');
});

test('runClaude: the prompt goes on stdin, in the folder given; it resolves the contract\'s fields and counts the helper\'s steps as nested', async () => {
  const r0 = rec(), seen = [];
  const r = await cr.runClaude({ kind: 'task', model: 'opus', effort: 'high', prompt: 'Build the thing, quietly.', cwd: proj, env: baseEnv(r0), bin: fake,
    onToolUse: (c, { nested }) => seen.push(`${c.name}:${nested}`) });
  assert.equal(r.code, 0); assert.equal(r.isError, false); assert.equal(r.refused, false); assert.equal(r.kind, 'task');
  assert.match(r.sessionId, /^sess-\d+$/); assert.equal(r.costUsd, 0.25); assert.equal(r.resultText, 'hi from opus');
  assert.deepEqual(Object.keys(r.modelUsage).sort(), ['claude-haiku-4-5', 'opus']);
  assert.deepEqual(seen, ['Agent:false', 'Read:true']); assert.equal(r.tools, 2);
  const [c] = calls(r0);
  assert.equal(c.input, 'Build the thing, quietly.'); assert.ok(!c.argv.includes('Build the thing, quietly.'));
  assert.equal(c.cwd, fs.realpathSync(proj));
  assert.deepEqual(c.argv.slice(0, 3), ['-p', '--model', 'opus']);
  assert.equal(c.argv[c.argv.indexOf('--plugin-dir') + 1], ROOT, 'the call loads this checkout\'s plugin');
  assert.equal(c.env.WK_CLAUDE_JOB, '1'); assert.equal(c.env.WK_GRAPHIFY_DEFAULT, '0'); assert.equal(c.env.REPROMPT_INTERNAL_CALL, '1');
  assert.equal(c.env.CLAUDE_CODE_OAUTH_TOKEN, 'plan-login');
  for (const k of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDE_PROJECT_DIR', 'CLAUDE_EFFORT', 'CLAUDE_AGENT_ID'])
    assert.equal(c.env[k], undefined, `${k} does not reach the call`);
});

test('runClaude refuses before anything starts: bypassPermissions, an empty prompt, a missing folder, a plugin folder without a plugin; it never throws', async () => {
  const r0 = rec();
  const noPlugin = path.join(TOP, 'no-plugin'), namelessPlugin = path.join(TOP, 'nameless-plugin');
  fs.mkdirSync(noPlugin, { recursive: true }); fs.mkdirSync(path.join(namelessPlugin, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(namelessPlugin, '.claude-plugin', 'plugin.json'), '{"version":"1"}');
  for (const [o, re] of [
    [{ model: 'opus', prompt: 'x', permissionMode: 'bypassPermissions' }, /never bypassPermissions/],
    [{ model: 'opus', prompt: '   ' }, /prompt is empty/],
    [{ model: 'opus', prompt: 'x', cwd: path.join(TOP, 'nowhere') }, /does not exist/],
    [{ model: 'opus', prompt: 'x', timeoutMs: 0 }, /milliseconds above 0/],
    [null, /model takes/],
    [{ model: 'opus', prompt: 'x', pluginDir: noPlugin }, /plugin folder .* holds no \.claude-plugin\/plugin\.json with a name, so Watchkeeper's checks would not load/],
    [{ model: 'opus', prompt: 'x', pluginDir: namelessPlugin }, /holds no \.claude-plugin\/plugin\.json with a name/],
  ]) {
    const r = await cr.runClaude(o && { ...o, bin: fake, env: baseEnv(r0) });
    assert.equal(r.code, -1); assert.equal(r.refused, true); assert.match(r.err, re);
  }
  assert.equal(calls(r0).length, 0, 'no Claude process started');
  const r = await cr.runClaude({ model: 'opus', prompt: 'x', bin: path.join(TOP, 'no-such-claude'), env: baseEnv(r0) });
  assert.equal(r.code, -1); assert.equal(r.refused, false); assert.match(r.err, /ENOENT/);
});

test('runClaude: a time limit and a stop end the whole process group', async () => {
  const helperOf = d => fs.readdirSync(d).filter(f => f.endsWith('.pid')).map(f => Number(fs.readFileSync(path.join(d, f), 'utf8')));
  const gone = async pid => { for (let i = 0; i < 60 && alive(pid); i++) await new Promise(res => setTimeout(res, 50)); return !alive(pid); };
  // the time limit (1 s is the launcher's floor); the pid comes from onSpawn, so a slow start cannot hide it
  const r0 = rec();
  const t0 = Date.now();
  let pid0 = null;
  const r = await cr.runClaude({ model: 'opus', prompt: 'x', bin: fake, env: { ...baseEnv(r0), FAKE_MODE: 'slow' }, timeoutMs: 3000, onSpawn: p => { pid0 = p; } });
  assert.equal(r.timedOut, true); assert.equal(r.stopped, null); assert.ok(Date.now() - t0 < 15000);
  assert.ok(pid0 > 0, 'onSpawn gave the pid');
  assert.equal(await gone(pid0), true, 'the fake Claude is ended');
  for (const h of helperOf(r0)) assert.equal(await gone(h), true, 'its helper in the same process group is ended too');
  // a stop, asked for only once the fake and its helper are running
  const r1 = rec();
  const s = await cr.runClaude({ model: 'opus', prompt: 'x', bin: fake, env: { ...baseEnv(r1), FAKE_MODE: 'slow' }, pollMs: 50, timeoutMs: 60000,
    shouldStop: () => (helperOf(r1).length ? 'the owner turned on the Stop switch' : null) });
  assert.equal(s.stopped, 'the owner turned on the Stop switch'); assert.equal(s.timedOut, false);
  const [c] = calls(r1), [h] = helperOf(r1);
  assert.equal(await gone(c.pid), true, 'the fake Claude is ended');
  assert.equal(await gone(h), true, 'its helper in the same process group is ended too');
});

test('ledgerRow: the row wk-ledger add writes, plus the cost per model and the caller\'s fields', () => {
  const res = { type: 'result', is_error: false, num_turns: 3, total_cost_usd: 0.25, usage: { input_tokens: 10, cache_read_input_tokens: 200, cache_creation_input_tokens: 30, output_tokens: 40 },
    modelUsage: { 'claude-opus-5-5': { costUSD: 0.2 }, 'claude-haiku-4-5': { costUSD: 0.05 } } };
  const file = path.join(TOP, 'ledger-compare.jsonl');
  const p = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'wk-ledger.mjs'), 'add', 'compare'], { input: JSON.stringify(res), encoding: 'utf8', env: { ...process.env, WK_LEDGER: file } });
  assert.equal(p.status, 0, p.stderr);
  const theirs = JSON.parse(fs.readFileSync(file, 'utf8').trim());
  const ours = cr.ledgerRow(res, { item: 'compare', order: 'o-1', kind: 'task' });
  for (const k of Object.keys(theirs)) if (k !== 'at') assert.deepEqual(ours[k], theirs[k], k);
  assert.deepEqual(ours.models, { 'claude-opus-5-5': 0.2, 'claude-haiku-4-5': 0.05 });
  assert.equal(ours.order, 'o-1'); assert.equal(ours.kind, 'task'); assert.equal(ours.model, 'claude-opus-5-5');
  const out = path.join(TOP, 'own-ledger', 'l.jsonl');
  cr.appendLedger(ours, out);
  assert.equal(fs.statSync(out).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), ours);
});

test('wk-claude builds its command through the launcher, with this checkout\'s plugin', () => {
  const o = { model: 'claude-fable-5-1', effort: 'xhigh', director: '/d.md', resume: 'sess-1' };
  const a = wkc.claudeArgs(o);
  assert.deepEqual(a, cr.claudeArgv({ model: o.model, effort: o.effort, resume: o.resume, permissionMode: 'auto', outputFormat: 'stream-json', appendSystemPromptFile: '/d.md', allowedTools: ['Skill'] }));
  // a job loads the plugin, so Watchkeeper's hooks run in it (P2-305 R2 review, must-fix 2)
  assert.equal(a[a.indexOf('--plugin-dir') + 1], ROOT, 'the job loads this checkout\'s plugin');
});

test('CLI --dry-run: the command line and the markers; nothing runs', () => {
  const r = cli(['--dry-run', '--model', 'opus', '--effort', 'max', '--allowed-tools', 'Skill,Read', '--append-system-prompt-file', '/d.md', '--kind', 'upkeep']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.bin, fake); assert.equal(j.kind, 'upkeep');
  assert.deepEqual(j.argv, ['-p', '--model', 'opus', '--effort', 'max', '--permission-mode', 'auto', '--output-format', 'stream-json', '--verbose', '--plugin-dir', ROOT, '--append-system-prompt-file', '/d.md', '--allowedTools', 'Skill', 'Read']);
  assert.deepEqual(j.env, { WK_CLAUDE_JOB: '1', WK_GRAPHIFY_DEFAULT: '0', REPROMPT_INTERNAL_CALL: '1' });
  assert.equal(r.calls.length, 0);
});

test('CLI: a call prints the answer; --json the contract\'s fields; --ledger adds a row with the kind', () => {
  let r = cli(['--model', 'opus', '--cwd', proj]);
  assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, 'hi from opus\n');
  assert.equal(r.calls.length, 1); assert.equal(r.calls[0].input, 'Say hi'); assert.equal(r.calls[0].env.WK_CLAUDE_JOB, '1');
  assert.equal(r.calls[0].argv[r.calls[0].argv.indexOf('--plugin-dir') + 1], ROOT, 'the CLI loads this checkout\'s plugin');
  r = cli(['--model', 'claude-haiku-4-5', '--kind', 'upkeep', '--json', '--ledger', 'r2 check', '--output-format', 'json'], { input: 'Check it' });
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.code, 0); assert.equal(j.resultText, 'hi from claude-haiku-4-5'); assert.equal(j.costUsd, 0.25); assert.equal(j.kind, 'upkeep'); assert.equal(j.error, null);
  assert.match(j.sessionId, /^sess-/); assert.deepEqual(Object.keys(j.modelUsage).sort(), ['claude-haiku-4-5']);
  assert.ok(r.calls[0].argv.includes('json') && !r.calls[0].argv.includes('--verbose'));
  const rows = fs.readFileSync(process.env.WK_LEDGER, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const row = rows.at(-1);
  assert.equal(row.item, 'r2 check'); assert.equal(row.kind, 'upkeep'); assert.equal(row.cost_usd, 0.25); assert.deepEqual(row.models, { 'claude-haiku-4-5': 0.05 });
});

test('CLI refuses: inside a job, the Stop switch, bypassPermissions, an unknown option; a failed call exits 1 and a timeout 124', () => {
  let r = cli(['--model', 'opus'], { env: { WK_CLAUDE_JOB: '20261207-000000-x' } });
  assert.equal(r.status, 2); assert.match(r.stderr, /cannot start another Claude call/); assert.equal(r.calls.length, 0);
  r = cli(['--model', 'opus', '--permission-mode', 'bypassPermissions']);
  assert.equal(r.status, 2); assert.match(r.stderr, /never bypassPermissions/); assert.equal(r.calls.length, 0);
  r = cli(['--model', 'opus', '--dangerously-skip-permissions']);
  assert.equal(r.status, 2); assert.match(r.stderr, /unknown option/);
  r = cli(['--model', 'opus', '--model', 'haiku']);
  assert.equal(r.status, 2); assert.match(r.stderr, /given twice/);
  const kill = path.join(process.env.WK_HOME, 'KILL');
  fs.writeFileSync(kill, '');
  try {
    r = cli(['--model', 'opus']);
    assert.equal(r.status, 3); assert.match(r.stderr, /Stop switch/); assert.equal(r.calls.length, 0);
  } finally { fs.rmSync(kill, { force: true }); }
  r = cli(['--model', 'opus'], { env: { FAKE_MODE: 'fail' } });
  assert.equal(r.status, 1); assert.match(r.stderr, /the server broke/); assert.equal(r.stdout, '');
  r = cli(['--model', 'opus', '--timeout-min', '0.02'], { env: { FAKE_MODE: 'slow' } });
  assert.equal(r.status, 124); assert.match(r.stderr, /timed out/); assert.equal(alive(r.calls[0].pid), false);
});
