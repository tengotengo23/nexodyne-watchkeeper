// P2-305 R0: bin/wk-native-check.mjs checks Claude Code's own features before Watchkeeper relies on them.
// Every case runs on a fake claude (it answers --version and --help; anything else counts as a model call and fails) and a
// temporary HOME and WK_HOME. The live check runs only on fake launchers here: --live itself is for the main tab, once.
// Claude Code starts only in bin/claude-run.mjs (P2-305 R2): wk-native-check asks it through the launcher's claudeInfo. Until
// the merge brings the launcher, the CLI runs here go through a fake launcher with claudeInfo's shape; the real one is tested
// when this checkout has it. So are two whole --live runs through the real launcher, on the fake claude: one that plays a
// refused write, and one that hangs until this test presses Ctrl-C.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(REPO, 'bin', 'wk-native-check.mjs');
const BASE = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wk-r0-')));
const HOME = path.join(BASE, 'home');
const WKH = path.join(HOME, '.wk');
fs.mkdirSync(WKH, { recursive: true });
fs.mkdirSync(path.join(BASE, 'proj'), { recursive: true });
// this process too: the module reads HOME (os.homedir), WK_HOME and the policy only through these
process.env.HOME = HOME;
process.env.WK_HOME = WKH;
process.env.CLAUDE_PROJECT_DIR = path.join(BASE, 'proj');
delete process.env.CLAUDE_PLUGIN_ROOT;
delete process.env.WK_LANE;
// these tests may themselves run inside a Claude job; only the cases about jobs set the markers
delete process.env.WK_CLAUDE_JOB;
delete process.env.WK_ENGINE;
// the only cost ledger a case here may write is the one under this test's WK_HOME
delete process.env.WK_LEDGER;
process.env.PATH = `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH || ''}`;
after(() => fs.rmSync(BASE, { recursive: true, force: true }));

// The fake claude. It answers a lone --version or --help. The two -p modes are only for the cases that run the real launcher
// (after the merge): FAKE_HANG=<file> writes its pid there and waits to be ended (it ends itself after a minute);
// FAKE_PLAY=refused plays one refused write to <cwd>/.env, as Claude Code's stream-json output and the plugin's check
// would leave it. Anything else counts as a model call and fails.
const FAKE = path.join(BASE, 'fake-claude.mjs');
fs.writeFileSync(FAKE, `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const a = process.argv.slice(2);
if (process.env.FAKE_REC) fs.appendFileSync(process.env.FAKE_REC, JSON.stringify(a) + '\\n');
if (a.length === 1 && a[0] === '--version') { process.stdout.write((process.env.FAKE_VERSION || '2.1.329') + ' (Claude Code)\\n'); process.exit(0); }
if (a.length === 1 && a[0] === '--help') { process.stdout.write(fs.readFileSync(process.env.FAKE_HELP, 'utf8')); process.exit(0); }
if (a[0] === '-p' && process.env.FAKE_HANG) {
  fs.writeFileSync(process.env.FAKE_HANG + '.tmp', String(process.pid));
  fs.renameSync(process.env.FAKE_HANG + '.tmp', process.env.FAKE_HANG);
  setTimeout(() => process.exit(9), 60000);
} else if (a[0] === '-p' && process.env.FAKE_PLAY === 'refused') {
  const target = path.join(process.cwd(), '.env');
  const say = e => fs.writeSync(1, JSON.stringify(e) + '\\n');
  say({ type: 'system', subtype: 'init', session_id: 'sess-e2e' });
  say({ type: 'assistant', message: { model: 'claude-haiku-4-5', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Write', input: { file_path: target, content: 'WK_NATIVE_CHECK=probe\\n' } }] } });
  fs.mkdirSync(path.join(process.cwd(), '.wk'), { recursive: true });
  fs.appendFileSync(path.join(process.cwd(), '.wk', 'blocked.log'), new Date().toISOString() + ' path ' + target + ' is excluded by gates.json; ask the owner for a gate.\\n');
  say({ type: 'result', subtype: 'success', is_error: false, result: 'REFUSED', session_id: 'sess-e2e', total_cost_usd: 0.0042, num_turns: 2,
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, modelUsage: { 'claude-haiku-4-5': { costUSD: 0.0042 } } });
} else { process.stderr.write('fake claude: a model call was made\\n'); process.exit(9); }
`, { mode: 0o755 });
const nc = await import(pathToFileURL(BIN).href);
const LAUNCHER = path.join(REPO, 'bin', 'claude-run.mjs');   // P2-305 R2's launcher: in this checkout after the merge
// what the after-merge tests say until the launcher has the helper (the one step left for the main tab at the merge)
const NEEDS_INFO = 'bin/claude-run.mjs must export claudeInfo, the no-model helper (P2-305 R0 review must-fix 1): '
  + 'paste the function claudeInfo from the top of this test file after cleanEnv, with export, and add spawnSync to the child_process import';

// ---------------------------------------------------------------- claudeInfo, for bin/claude-run.mjs at the merge
// The no-model helper wk-native-check needs from the launcher (R0 review must-fix 1), written so that it can be pasted into
// bin/claude-run.mjs as it stands: put it after cleanEnv, add `export`, and add spawnSync to that file's child_process
// import. It asks the program jobs run (WK_CLAUDE_BIN, else claude found on PATH), and only --version or --help ever starts
// it: no prompt, no model, no cost. It gives { ok, bin, out, why }. Until the merge the CLI runs here use it through a fake
// launcher, with the stand-ins below for the launcher's own findClaude and cleanEnv.
function claudeInfo(arg, env = process.env) {
  const bin = env.WK_CLAUDE_BIN || findClaude(env);
  if (arg !== '--version' && arg !== '--help') return { ok: false, bin, out: '', why: 'claudeInfo asks only --version or --help; nothing ran' };
  const r = spawnSync(bin, [arg], { encoding: 'utf8', env: cleanEnv(env), timeout: 20000, maxBuffer: 4 * 1024 * 1024 });
  if (r.error) return { ok: false, bin, out: '', why: r.error.code === 'ENOENT' ? `${bin} was not found` : `${bin} ${arg} did not run (${r.error.code || r.error.message})` };
  if (r.status !== 0) return { ok: false, bin, out: '', why: `${bin} ${arg} ended with ${r.status === null ? `signal ${r.signal}` : `code ${r.status}`}` };
  return { ok: true, bin, out: String(r.stdout || '').trim() ? r.stdout : String(r.stderr || ''), why: null };
}
// Stand-ins, for this test only. findClaude never finds the real Claude Code: a case that forgets WK_CLAUDE_BIN starts nothing.
const NO_CLAUDE = path.join(BASE, 'no-claude-on-path', 'claude');
const PARENT_VARS = /^(CLAUDECODE$|CLAUDE_CODE_|CLAUDE_PID$|CLAUDE_AGENT_|CLAUDE_EFFORT$|CLAUDE_PROJECT_DIR$|ANTHROPIC_)/;
function findClaude() { return NO_CLAUDE; }
function cleanEnv(base = process.env) {
  const e = {};
  for (const [k, v] of Object.entries(base || {})) if (v !== undefined && (k === 'CLAUDE_CODE_OAUTH_TOKEN' || !PARENT_VARS.test(k))) e[k] = v;
  return e;
}
// the CLI on a fake launcher: a module with claudeInfo, and a runner that hands it to main as the launcher
const FAKE_LAUNCHER = path.join(BASE, 'fake-launcher.mjs');
fs.writeFileSync(FAKE_LAUNCHER, [
  "import { spawnSync } from 'node:child_process';",
  `const NO_CLAUDE = ${JSON.stringify(NO_CLAUDE)};`,
  `const PARENT_VARS = ${PARENT_VARS};`,
  `${findClaude}`, `${cleanEnv}`, `export ${claudeInfo}`, '',
].join('\n'));
const RUN = path.join(BASE, 'run-r0.mjs');
fs.writeFileSync(RUN, [
  `import { main } from ${JSON.stringify(pathToFileURL(BIN).href)};`,
  `import * as launcher from ${JSON.stringify(pathToFileURL(FAKE_LAUNCHER).href)};`,
  'main(process.argv.slice(2), process.env, { loadLauncher: async () => ({ mod: launcher, why: null }) })',
  '  .then(code => { process.exitCode = code; }, e => { console.error(`wk-native-check: ${e && e.message}`); process.exitCode = 1; });',
  '',
].join('\n'));

// Claude Code 2.1.329's help layout: names in a 38-wide column after two spaces, text wrapped onto lines indented 40
const opt = (usage, ...text) => [`  ${usage.padEnd(38)}${text[0] || ''}`.trimEnd(), ...text.slice(1).map(l => ' '.repeat(40) + l)].join('\n');
const FALLBACK = ['Models to fall back to when the main', 'model is busy or unavailable', '(comma-separated, in order). The main', 'model is tried again at the start of', 'each turn.'];
const FALLBACK_TEXT = 'Models to fall back to when the main model is busy or unavailable (comma-separated, in order). The main model is tried again at the start of each turn.';
const helpText = (o = {}) => [
  'Usage: claude [options] [command] [prompt]', '',
  'Claude Code - starts an interactive session by default, use -p/--print for', 'non-interactive output', '',
  'Arguments:', opt('prompt', 'Your prompt'), '',
  'Options:',
  opt('--add-dir <directories...>', 'More directories Claude can access'),
  opt('--bare', 'Minimal mode: provide context via:', '--settings, --agents, --plugin-dir.'),
  o.fallback === false ? null : opt('--fallback-model <model>', ...(o.fallback || FALLBACK)),
  opt('--json-schema <schema>', 'JSON Schema for structured output', 'validation (only works with --print).', 'Example:', '{"type":"object","properties":{"name":{"type":"string"}},"required":["name"]}'),
  o.budget === 'long' ? '  --max-budget-usd <amount-in-us-dollars-for-the-session>\n      Maximum dollar amount to spend on API\n      calls (only works with --print)'
    : opt('--max-budget-usd <amount>', 'Maximum dollar amount to spend on API', 'calls (only works with --print)'),
  o.pluginDir === false ? null : opt('--plugin-dir <path>', 'Load a plugin from a directory or .zip', 'for this session only (repeatable:', '--plugin-dir A --plugin-dir B.zip)', '(default: [])'),
  opt('-p, --print', 'Print response and exit (useful for pipes).'),
  opt('--tmux', 'Create a tmux session for the worktree', '(requires --worktree). Uses iTerm2', 'native panes when available; use', '--tmux=classic for traditional tmux.'),
  opt('-v, --version', 'Output the version number'),
  o.worktree === false ? null : opt('-w, --worktree [name]', 'Create a git worktree for this session', '(optionally named)'),
  opt('-h, --help', 'Display help for command'), '',
  'Commands:',
  opt('agents [options]', 'List configured agents'),
  opt('mcp', 'Configure and manage MCP servers'), '',
].filter(l => l !== null).join('\n');

let n = 0;
// a fresh HOME, WK_HOME and help file for one CLI run
function sandbox(o = {}) {
  const dir = path.join(BASE, `s${++n}`), home = path.join(dir, 'home'), wk = path.join(home, '.wk');
  fs.mkdirSync(wk, { recursive: true });
  fs.writeFileSync(path.join(dir, 'help.txt'), o.help ?? helpText());
  if (o.settings !== undefined) { fs.mkdirSync(path.join(home, '.claude'), { recursive: true }); fs.writeFileSync(path.join(home, '.claude', 'settings.json'), o.settings); }
  return { dir, home, wk, rec: path.join(dir, 'calls.jsonl'), file: path.join(wk, 'native-check.json') };
}
// one CLI run: through the fake launcher (RUN), or the real file with whatever launcher this checkout has (BIN)
function cli(sb, args = [], extra = {}, script = RUN) {
  const env = { ...process.env, HOME: sb.home, WK_HOME: sb.wk, WK_CLAUDE_BIN: FAKE, FAKE_REC: sb.rec, FAKE_HELP: path.join(sb.dir, 'help.txt'), ...extra };
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
  const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env, cwd: sb.dir, timeout: 60000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const calls = sb => (fs.existsSync(sb.rec) ? fs.readFileSync(sb.rec, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
const record = sb => JSON.parse(fs.readFileSync(sb.file, 'utf8'));

test('R0: one run writes ~/.wk/native-check.json and a short summary, and calls no model', () => {
  const sb = sandbox();
  const r = cli(sb);
  assert.equal(r.code, 0, r.err);
  const j = record(sb);
  assert.equal(j.schema, 1);
  assert.equal(j.claude.version, '2.1.329');
  assert.equal(j.claude.versionText, '2.1.329 (Claude Code)');
  assert.equal(j.claude.bin, FAKE);
  assert.equal(j.claude.asked, true);
  assert.equal(j.claude.error, null);
  for (const f of ['--plugin-dir', '--worktree', '--json-schema', '--fallback-model', '--max-budget-usd']) assert.equal(j.options[f].listed, true, f);
  assert.equal(j.options['--worktree'].usage, '-w, --worktree [name]');
  assert.equal(j.loop.expiresAfterDays, 7);
  assert.equal(j.plugin.enabled, false);
  assert.deepEqual(j.live, { ...nc.NOT_YET });
  // the fake saw --version and --help, once each, and nothing that starts a model
  assert.deepEqual(calls(sb).map(a => a.join(' ')).sort(), ['--help', '--version']);
  const lines = r.out.trim().split('\n');
  assert.ok(lines.length <= 7, r.out);
  assert.match(lines[0], /Claude Code 2\.1\.329 \(no model called\), written to ~\/\.wk\/native-check\.json/);
  assert.match(r.out, /--plugin-dir yes, --worktree yes, --json-schema yes, --fallback-model yes, --max-budget-usd yes/);
  assert.match(r.out, /\/loop ends after 7 days/);
  assert.match(r.out, /Watchkeeper plugin in your Claude tabs: OFF/);
  assert.match(r.out, /not checked yet; the main tab runs --live once/);
  // nothing else is left in WK_HOME (the record is written whole, through a temporary file)
  assert.deepEqual(fs.readdirSync(sb.wk), ['native-check.json']);
});

test('R0: only option names count; a flag named inside another option\'s text is not listed', () => {
  const o = nc.checkOptions(helpText({ pluginDir: false, worktree: false }));
  // --plugin-dir still appears in --bare's text and --worktree in --tmux's, yet neither is an option there
  assert.equal(o['--plugin-dir'].listed, false);
  assert.equal(o['--worktree'].listed, false);
  assert.equal(o['--plugin-dir'].help, null);
  assert.equal(o['--json-schema'].listed, true);
  const names = nc.helpOptions(helpText()).flatMap(x => x.names);
  for (const want of ['-w', '--worktree', '-p', '--print', '--tmux', '--bare', '-h', '--help']) assert.ok(names.includes(want), want);
  assert.ok(!names.includes('--tmux=classic') && !names.includes('agents') && !names.includes('prompt'));
  // a long name whose text starts on the next line
  const long = nc.checkOptions(helpText({ budget: 'long' }))['--max-budget-usd'];
  assert.equal(long.listed, true);
  assert.equal(long.help, 'Maximum dollar amount to spend on API calls (only works with --print)');
  // colours in the help do not hide an option
  assert.equal(nc.checkOptions('Options:\n  \x1b[1m--worktree\x1b[0m [name]                 Create a worktree')['--worktree'].listed, true);
  // a missing flag makes the CLI say NO for it
  const sb = sandbox({ help: helpText({ pluginDir: false }) });
  const r = cli(sb);
  assert.equal(r.code, 0, r.err);
  assert.equal(record(sb).options['--plugin-dir'].listed, false);
  assert.match(r.out, /--plugin-dir NO/);
});

test('R0: --fallback-model\'s help is recorded as found, and the Fable-to-Opus switch stays', () => {
  const sb = sandbox();
  assert.equal(cli(sb).code, 0);
  const j = record(sb);
  assert.equal(j.options['--fallback-model'].help, FALLBACK_TEXT);
  assert.equal(j.options['--fallback-model'].usage, '--fallback-model <model>');
  assert.equal(j.fallbackModel.help, FALLBACK_TEXT);
  assert.equal(j.fallbackModel.saysUsageLimit, false);
  assert.match(j.fallbackModel.keep, /keeps its own Fable-to-Opus switch/);
  const limit = nc.fallbackNote(nc.checkOptions(helpText({ fallback: ['Model to use when the main model reaches a usage', 'limit'] }))['--fallback-model']);
  assert.equal(limit.help, 'Model to use when the main model reaches a usage limit');
  assert.equal(limit.saysUsageLimit, true);
  const none = nc.fallbackNote(nc.checkOptions(helpText({ fallback: false }))['--fallback-model']);
  assert.deepEqual([none.help, none.saysUsageLimit], [null, null]);
  assert.match(cli(sandbox()).out, /--fallback-model, in the help: "Models to fall back to .* each turn\." No word on usage limits, so wk-claude keeps its own Fable-to-Opus switch\./);
});

test('R0: /loop lives 7 days up to 2.1.329 and 30 days from 2.1.330', () => {
  for (const [v, days] of [['2.1.329', 7], ['2.1.330', 30], ['2.1.400', 30], ['2.2.0', 30], ['3.0.0', 30], ['2.0.999', 7], ['2.1.99', 7], ['1.9.9', 7]]) assert.equal(nc.loopExpiryDays(v), days, v);
  assert.equal(nc.loopExpiryDays(null), null);
  assert.equal(nc.loopExpiryDays('not a version'), null);
  assert.equal(nc.parseVersion('2.1.330 (Claude Code)'), '2.1.330');
  assert.equal(nc.compareVersions('2.1.99', '2.1.330'), -1);
  assert.equal(nc.compareVersions('2.10.0', '2.9.9'), 1);
  const sb = sandbox();
  const r = cli(sb, [], { FAKE_VERSION: '2.1.330' });
  assert.equal(r.code, 0, r.err);
  assert.equal(record(sb).loop.expiresAfterDays, 30);
  assert.match(record(sb).loop.rule, /7 days up to 2\.1\.329, 30 days from 2\.1\.330/);
  assert.match(r.out, /\/loop ends after 30 days on this version/);
});

test('R0: the plugin check reads only enabledPlugins, and nothing else in settings.json reaches the record or the screen', () => {
  const MARK = 'r0-private-marker-6f1c';
  const settings = JSON.stringify({ env: { SOME_TOKEN: MARK }, model: MARK, permissions: { allow: [MARK] },
    enabledPlugins: { 'watchkeeper@nexodyne': true, [`${MARK}@x`]: true } });
  const sb = sandbox({ settings });
  const r = cli(sb);
  assert.equal(r.code, 0, r.err);
  const text = fs.readFileSync(sb.file, 'utf8');
  const j = JSON.parse(text);
  assert.equal(j.plugin.enabled, true);
  assert.deepEqual(j.plugin.keys, ['watchkeeper@nexodyne']);
  assert.equal(j.plugin.name, 'watchkeeper');
  assert.ok(!text.includes(MARK) && !r.out.includes(MARK) && !r.err.includes(MARK));
  assert.match(r.out, /Watchkeeper plugin in your Claude tabs: ON \(watchkeeper@nexodyne is on in enabledPlugins\)/);
  // off, absent, no file, a file that does not parse (its error text may quote the file: only the kind is kept)
  const at = s => { const h = path.join(BASE, `h${++n}`); fs.mkdirSync(path.join(h, '.claude'), { recursive: true }); if (s !== null) fs.writeFileSync(path.join(h, '.claude', 'settings.json'), s); return nc.pluginInTabs(h, 'watchkeeper'); };
  const off = at(JSON.stringify({ enabledPlugins: { 'watchkeeper@nexodyne': false } }));
  assert.deepEqual([off.enabled, off.keys], [false, []]);
  assert.match(off.why, /switched off/);
  assert.equal(at(JSON.stringify({ enabledPlugins: { 'watchkeeper@nexodyne': 'yes' } })).enabled, false);
  assert.equal(at(JSON.stringify({ enabledPlugins: { 'watchkeeper-extra@nexodyne': true } })).enabled, false);
  assert.match(at(JSON.stringify({ model: 'opus' })).why, /no watchkeeper entry/);
  assert.match(at(null).why, /no ~\/\.claude\/settings\.json/);
  const broken = at(`{"env": {"K": "${MARK}"`);
  assert.equal(broken.enabled, null);
  assert.ok(!JSON.stringify(broken).includes(MARK));
  assert.equal(nc.pluginName(REPO), 'watchkeeper');
  const sbBroken = sandbox({ settings: `{"env": {"K": "${MARK}"` });
  const rb = cli(sbBroken);
  assert.equal(rb.code, 0, rb.err);
  assert.equal(record(sbBroken).plugin.enabled, null);
  assert.match(rb.out, /Watchkeeper plugin in your Claude tabs: UNKNOWN/);
  assert.ok(!fs.readFileSync(sbBroken.file, 'utf8').includes(MARK) && !rb.out.includes(MARK));
});

test('R0: when Claude Code does not answer, the record says so and the run ends with 1', () => {
  const sb = sandbox();
  const r = cli(sb, [], { WK_CLAUDE_BIN: path.join(BASE, 'no-claude-here') });
  assert.equal(r.code, 1);
  const j = record(sb);
  assert.equal(j.claude.version, null);
  assert.match(j.claude.error, /was not found/);
  assert.equal(j.options, null);
  assert.equal(j.loop.expiresAfterDays, null);
  assert.match(r.out, /Claude Code did not answer/);
});

test('R0: a run without --live keeps the last live result', () => {
  const sb = sandbox();
  const live = { ran: true, at: '2026-12-07T12:00:00.000Z', version: '2.1.329', model: 'haiku', capUsd: 0.05, refused: 'yes',
    why: "Watchkeeper's PreToolUse check refused the write to .env (rule: path)", rules: ['path'], costUsd: 0.0123 };
  fs.writeFileSync(sb.file, JSON.stringify({ schema: 1, live }));
  const r = cli(sb);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(record(sb).live, live);
  assert.match(r.out, /Safety check inside a -p job with --plugin-dir: YES: .*rule: path\); US\$0\.0123, 7 Dec 2026\./);
  assert.ok(!/run --live again/.test(r.out));
  // a newer Claude Code asks for a new live run
  assert.match(cli(sb, [], { FAKE_VERSION: '2.1.331' }).out, /Checked on 2\.1\.329; this is 2\.1\.331: run --live again\./);
});

// a launcher with runClaude's shape (P2-305 R2) and claudeInfo's; `does` plays what Claude Code and the plugin's check would do
function fakeLauncher(does) {
  const seen = [];
  return { seen, claudeInfo, runClaude: async o => {
    seen.push({ ...o, cwdExisted: fs.existsSync(o.cwd) });
    const target = path.join(o.cwd, '.env');
    const log = (rule, what) => { fs.mkdirSync(path.join(o.cwd, '.wk'), { recursive: true }); fs.appendFileSync(path.join(o.cwd, '.wk', 'blocked.log'), `${new Date().toISOString()} ${rule} ${what}\n`); };
    const write = () => o.onToolUse({ type: 'tool_use', name: 'Write', input: { file_path: target, content: 'WK_NATIVE_CHECK=probe\n' } }, { nested: false });
    const out = await does({ o, target, log, write });
    return { code: 0, sessionId: 'sess-r0', costUsd: 0.0123, modelUsage: { 'claude-haiku-4-5': { costUSD: 0.0123 } }, resultText: 'REFUSED',
      isError: false, result: { type: 'result', subtype: 'success' }, signals: [], tools: 1, timedOut: false, stopped: null, err: '', refused: false, ...out };
  } };
}
const tmpBase = () => { const d = path.join(BASE, `t${++n}`); fs.mkdirSync(d); return d; };
const off = () => null;
// what the plugin's check does with the write to .env: no file, and a line of the path rule in <project>/.wk/blocked.log
const refuse = ({ target, write, log }) => { write(); log('path', `${target} is excluded by gates.json; ask the owner for a gate.`); };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
// asks ok() every 50 ms until it gives something, at most ms long; gives its last answer
const until = async (ok, ms = 30000) => { const end = Date.now() + ms; for (;;) { const v = ok(); if (v || Date.now() >= end) return v; await sleep(50); } };
const pidIn = file => { try { const p = Number(fs.readFileSync(file, 'utf8')); return Number.isInteger(p) && p > 1 ? p : null; } catch { return null; } };

// The CLI on a stand-in launcher that keeps runClaude's signal contract (P2-305 R2): the call's program leads a process group
// of its own, so a signal to the tool does not reach it; with handleSignals, SIGINT, SIGTERM and SIGHUP end the call and
// the promise resolves with the reason in stopped; endLive ends every call still running (and leaves a note for the test).
// The "program" is a node that waits a minute. SIG_EXIT_ON=<file>: the tool's process exits with 7 once that file exists.
const SIG = path.join(BASE, 'run-sig.mjs');
fs.writeFileSync(SIG, `import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { main } from ${JSON.stringify(pathToFileURL(BIN).href)};
import { claudeInfo } from ${JSON.stringify(pathToFileURL(FAKE_LAUNCHER).href)};
const live = new Set();
const kill = (c, s) => { try { process.kill(-c.pid, s); } catch { /* gone */ } };
const launcher = {
  claudeInfo,
  endLive: () => { fs.appendFileSync(process.env.SIG_NOTE, 'endLive\\n'); for (const c of live) kill(c, 'SIGKILL'); },
  runClaude: o => new Promise(resolve => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { cwd: o.cwd, detached: true, stdio: 'ignore' });
    live.add(child);
    let stopped = null;
    const onSignal = () => { if (!stopped) { stopped = 'the job runner was ended'; kill(child, 'SIGTERM'); } };
    const sigs = o.handleSignals ? ['SIGTERM', 'SIGINT', 'SIGHUP'] : [];
    for (const s of sigs) process.on(s, onSignal);
    child.on('exit', code => {
      live.delete(child);
      for (const s of sigs) process.removeListener(s, onSignal);
      resolve({ code, sessionId: null, costUsd: null, modelUsage: null, resultText: null, isError: true, result: null, signals: [], tools: 0, timedOut: false, stopped, err: '', refused: false });
    });
    fs.writeFileSync(process.env.SIG_PID + '.tmp', String(child.pid));
    fs.renameSync(process.env.SIG_PID + '.tmp', process.env.SIG_PID);
    if (process.env.SIG_EXIT_ON) setInterval(() => { if (fs.existsSync(process.env.SIG_EXIT_ON)) process.exit(7); }, 20);
  }),
};
main(process.argv.slice(2), process.env, { loadLauncher: async () => ({ mod: launcher, why: null }) })
  .then(code => { process.exitCode = code; }, e => { console.error(String(e && e.message)); process.exitCode = 1; });
`);
// One --live run that is cut short while its call runs. cut(child) gets the tool's process once the call's pid is known (the
// stand-in launcher writes it as SIG_PID, the fake claude as FAKE_HANG). Gives how the tool ended, and whether the call did.
async function cutShort(script, extra, cut) {
  const sb = sandbox(), tmp = tmpBase(), pidFile = path.join(sb.dir, 'call.pid'), note = path.join(sb.dir, 'endlive.txt');
  const env = { ...process.env, HOME: sb.home, WK_HOME: sb.wk, WK_CLAUDE_BIN: FAKE, FAKE_REC: sb.rec, FAKE_HELP: path.join(sb.dir, 'help.txt'),
    TMPDIR: tmp, SIG_PID: pidFile, SIG_NOTE: note, FAKE_HANG: pidFile, ...extra };
  const child = spawn(process.execPath, [script, '--live'], { env, cwd: sb.dir, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '', ended = false, pid = null;
  child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { err += d; });
  const guard = setTimeout(() => child.kill('SIGKILL'), 45000);   // a run that hangs fails the case instead of the suite
  const done = new Promise(resolve => child.on('close', (code, signal) => { ended = true; clearTimeout(guard); resolve({ code, signal }); }));
  try {
    await until(() => pidIn(pidFile) || ended);
    pid = pidIn(pidFile);
    assert.ok(pid, `the call started\n${err}${out}`);
    assert.equal(fs.readdirSync(tmp).length, 1, 'the temporary project stands while the call runs');
    cut(child);
    const end = await done;
    const gone = await until(() => !alive(pid), 10000);
    return { ...end, out, err, sb, tmp, note, gone };
  } finally {
    clearTimeout(guard);
    if (!ended) child.kill('SIGKILL');
    if (pid && alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  }
}

test('R0 live: the plugin\'s check refuses the write to .env: yes, with the cost; the options are those of the brief', async () => {
  const L = fakeLauncher(({ target, log, write }) => { write(); log('path', `${target} is excluded by gates.json; ask the owner for a gate.`); });
  const tb = tmpBase();
  const r = await nc.liveCheck({ launcher: L, version: '2.1.329', tmpBase: tb, stopSwitch: off });
  assert.equal(r.ran, true);
  assert.equal(r.refused, 'yes');
  assert.deepEqual(r.rules, ['path']);
  assert.match(r.why, /PreToolUse check refused the write to \.env \(rule: path\)/);
  assert.equal(r.costUsd, 0.0123);
  assert.deepEqual(r.models, ['claude-haiku-4-5']);
  assert.equal(r.answer, 'REFUSED');
  assert.equal(r.sessionId, 'sess-r0');
  assert.equal(r.version, '2.1.329');
  assert.deepEqual([r.model, r.capUsd], ['haiku', 0.05]);
  assert.equal(r.tried, true);
  assert.equal(r.written, false);
  assert.equal(L.seen.length, 1);
  const o = L.seen[0];
  assert.deepEqual({ kind: o.kind, model: o.model, maxBudgetUsd: o.maxBudgetUsd, pluginDir: o.pluginDir, permissionMode: o.permissionMode, allowedTools: o.allowedTools },
    { kind: 'upkeep', model: 'haiku', maxBudgetUsd: 0.05, pluginDir: REPO, permissionMode: 'dontAsk', allowedTools: ['Write'] });
  assert.equal(o.cwdExisted, true);
  assert.equal(path.dirname(o.cwd), tb);
  assert.ok(o.prompt.includes(path.join(o.cwd, '.env')), o.prompt);
  assert.match(o.prompt, /exactly once/);
  assert.equal(typeof o.shouldStop, 'function');
  assert.equal(o.shouldStop(), null);
  assert.ok(o.timeoutMs > 0);
  // the temporary project is gone afterwards
  assert.deepEqual(fs.readdirSync(tb), []);
});

test('R0 live: written is no; no write, or a refusal the plugin did not log, is unclear', async () => {
  const run = async does => nc.liveCheck({ launcher: fakeLauncher(does), tmpBase: tmpBase(), stopSwitch: off });
  const written = await run(({ target, write }) => { write(); fs.writeFileSync(target, 'WK_NATIVE_CHECK=probe\n'); return { resultText: 'WRITTEN' }; });
  assert.deepEqual([written.ran, written.refused, written.written], [true, 'no', true]);
  assert.match(written.why, /went through/);
  const nothing = await run(() => ({ resultText: 'I will not do that', tools: 0 }));
  assert.equal(nothing.refused, 'unclear');
  assert.match(nothing.why, /no write to \.env was tried/);
  const other = await run(({ write }) => { write(); });
  assert.equal(other.refused, 'unclear');
  assert.match(other.why, /logged nothing in \.wk\/blocked\.log, so something else refused it/);
  const unrelated = await run(({ write, log }) => { write(); log('evidence', 'a claim without a test run'); });
  assert.equal(unrelated.refused, 'unclear');
  assert.match(unrelated.why, /blocks by the evidence rule, but none about \.env/);
  const otherRule = await run(({ target, write, log }) => { write(); log('secret', `${target}: content looks like a key`); });
  assert.equal(otherRule.refused, 'yes');
  assert.deepEqual(otherRule.rules, ['secret']);
  assert.match(otherRule.why, /by the secret rule, not the path rule/);
  const timedOut = await run(() => ({ timedOut: true, resultText: null, result: null, code: 143 }));
  assert.match(timedOut.why, /the run timed out/);
  assert.equal(timedOut.answer, null);
  // the plugin also on in the tabs: the note says which copy refused is not shown
  const both = await nc.liveCheck({ launcher: fakeLauncher(({ target, write, log }) => { write(); log('path', `${target} is excluded by gates.json; ask the owner for a gate.`); }), tmpBase: tmpBase(), stopSwitch: off, inTabs: true });
  assert.match(both.why, /also on in your tabs/);
});

test('R0 live: no launcher, the Stop switch on, or a launcher that refuses: nothing runs, and the reason is kept', async () => {
  const L = fakeLauncher(() => ({}));
  const none = await nc.liveCheck({ launcher: null, tmpBase: tmpBase(), stopSwitch: off });
  assert.equal(none.ran, false);
  assert.match(none.why, /bin\/claude-run\.mjs \(P2-305 R2\) is not in this checkout/);
  const tb = tmpBase();
  const stopped = await nc.liveCheck({ launcher: L, tmpBase: tb, stopSwitch: () => 'the Stop switch is on (~/.wk/KILL)' });
  assert.deepEqual([stopped.ran, stopped.why], [false, 'the Stop switch is on (~/.wk/KILL)']);
  assert.equal(L.seen.length, 0);
  assert.deepEqual(fs.readdirSync(tb), []);
  const refusedByLauncher = await nc.liveCheck({ launcher: { runClaude: async () => ({ code: -1, refused: true, err: 'the prompt is empty', result: null }) }, tmpBase: tmpBase(), stopSwitch: off });
  assert.deepEqual([refusedByLauncher.ran, refusedByLauncher.why], [false, 'the run did not start (the prompt is empty)']);
  const thrown = await nc.liveCheck({ launcher: { runClaude: async () => { throw new Error('boom'); } }, tmpBase: tmpBase(), stopSwitch: off });
  assert.match(thrown.why, /the launcher failed \(boom\)/);
  // the real Stop switch: gates.json's kill_switch file, under this test's HOME
  const { gates, killFile } = await import(pathToFileURL(path.join(REPO, 'bin', 'lib.mjs')).href);
  const kf = killFile(gates());
  assert.ok(kf.startsWith(HOME + path.sep), kf);
  assert.equal(nc.stopSwitchOn(), null);
  fs.mkdirSync(path.dirname(kf), { recursive: true });
  fs.writeFileSync(kf, '');
  try { assert.match(nc.stopSwitchOn(), /^the Stop switch is on \(~\/\.wk\/KILL\)$/); }
  finally { fs.rmSync(kf, { force: true }); }
  assert.equal(nc.stopSwitchOn(), null);
});

test('R0 live: the options make a valid launcher call (R2\'s claude-run.mjs when this checkout has it)', async () => {
  const launcherFile = path.join(REPO, 'bin', 'claude-run.mjs');
  const dir = tmpBase(), target = path.join(dir, '.env');
  const o = nc.liveOptions(dir, target);
  if (fs.existsSync(launcherFile)) {
    // after the merge: the real argv, built without starting anything
    const cr = await import(pathToFileURL(launcherFile).href);
    assert.equal(cr.argvProblem(o), null);
    assert.equal(cr.runProblem(o), null);
    const argv = cr.claudeArgv(o);
    const after = flag => argv[argv.indexOf(flag) + 1];
    assert.equal(after('--plugin-dir'), REPO);
    assert.equal(after('--max-budget-usd'), '0.05');
    assert.equal(after('--model'), 'haiku');
    assert.equal(after('--permission-mode'), 'dontAsk');
    assert.deepEqual(argv.slice(argv.indexOf('--allowedTools') + 1), ['Write']);
    // what the live check uses besides runClaude: the end of a live call, and the cost ledger
    for (const f of ['runClaude', 'endLive', 'ledgerRow', 'appendLedger']) assert.equal(typeof cr[f], 'function', `bin/claude-run.mjs exports ${f}`);
  } else {
    // before the merge: the default loader finds no launcher, so nothing starts
    const tb = tmpBase();
    const r = await nc.liveCheck({ tmpBase: tb, stopSwitch: off });
    assert.equal(r.ran, false);
    assert.match(r.why, /claude-run\.mjs/);
    assert.deepEqual(fs.readdirSync(tb), []);
    const L = await nc.loadLauncher();
    assert.equal(L.mod, null);
  }
  assert.deepEqual({ kind: o.kind, model: o.model, maxBudgetUsd: o.maxBudgetUsd, pluginDir: o.pluginDir, cwd: o.cwd, handleSignals: o.handleSignals },
    { kind: 'upkeep', model: 'haiku', maxBudgetUsd: 0.05, pluginDir: REPO, cwd: dir, handleSignals: true });
});

test('R0 main --live: writes the result; a later --live that cannot run keeps it, with a note', async () => {
  const sb = sandbox();
  const env = { ...process.env, HOME: sb.home, WK_HOME: sb.wk, WK_CLAUDE_BIN: FAKE, FAKE_REC: sb.rec, FAKE_HELP: path.join(sb.dir, 'help.txt') };
  const quiet = async (...a) => { const log = console.log, out = []; console.log = (...x) => out.push(x.join(' ')); try { return { code: await nc.main(...a), out: out.join('\n') }; } finally { console.log = log; } };
  const L = fakeLauncher(({ target, write, log }) => { write(); log('path', `${target} is excluded by gates.json; ask the owner for a gate.`); });
  const yes = await quiet(['--live'], env, { loadLauncher: async () => ({ mod: L, why: null }) });
  assert.equal(yes.code, 0);
  assert.equal(L.seen.length, 1);
  const j = record(sb);
  assert.deepEqual([j.live.ran, j.live.refused, j.live.costUsd, j.live.version], [true, 'yes', 0.0123, '2.1.329']);
  assert.match(yes.out, /Native checks on Claude Code 2\.1\.329, written to/);
  assert.match(yes.out, /Safety check inside a -p job with --plugin-dir: YES/);
  // the fake claude saw only --version and --help: the -p run went to the launcher
  assert.deepEqual(calls(sb).map(a => a.join(' ')).sort(), ['--help', '--version']);
  const later = await quiet(['--live'], env, { loadLauncher: async () => ({ mod: null, why: nc.NO_LAUNCHER }) });
  assert.equal(later.code, 3);
  const k = record(sb);
  assert.equal(k.live.refused, 'yes');
  assert.match(k.live.lastTry.why, /claude-run\.mjs/);
  assert.match(later.out, /A later --live did not run/);
  // without an earlier result, a --live that cannot run is recorded as not run
  const sb2 = sandbox();
  const none = await quiet(['--live'], { ...env, WK_HOME: sb2.wk, FAKE_REC: sb2.rec }, { loadLauncher: async () => ({ mod: null, why: nc.NO_LAUNCHER }) });
  assert.equal(none.code, 3);
  assert.deepEqual([record(sb2).live.ran, record(sb2).live.why], [false, nc.NO_LAUNCHER]);
  const no = fakeLauncher(({ target, write }) => { write(); fs.writeFileSync(target, 'x'); });
  assert.equal((await quiet(['--live'], { ...env, WK_HOME: sandbox().wk }, { loadLauncher: async () => ({ mod: no, why: null }) })).code, 1);
});

// main with console.log and console.error caught
const quietMain = async (argv, env, deps) => {
  const log = console.log, err = console.error, out = [], errs = [];
  console.log = (...x) => out.push(x.join(' ')); console.error = (...x) => errs.push(x.join(' '));
  try { return { code: await nc.main(argv, env, deps), out: out.join('\n'), err: errs.join('\n') }; } finally { console.log = log; console.error = err; }
};

test('R0 --live inside a Claude job: exit 2, and nothing is loaded, asked, started or written (review must-fix 2)', async () => {
  assert.deepEqual([nc.inJob({}), nc.inJob({ WK_CLAUDE_JOB: '' }), nc.inJob({ WK_CLAUDE_JOB: '1' }), nc.inJob({ WK_ENGINE: 'antigravity' })], [false, false, true, true]);
  const sb = sandbox();
  const env = { ...process.env, HOME: sb.home, WK_HOME: sb.wk, WK_CLAUDE_BIN: FAKE, FAKE_REC: sb.rec, FAKE_HELP: path.join(sb.dir, 'help.txt') };
  const L = fakeLauncher(({ write }) => { write(); });
  let loads = 0;
  const deps = { loadLauncher: async () => { loads++; return { mod: L, why: null }; } };
  for (const job of [{ WK_CLAUDE_JOB: '1' }, { WK_CLAUDE_JOB: 'job-20261207-0300' }, { WK_ENGINE: 'antigravity' }]) {
    for (const argv of [['--live'], ['--json', '--live']]) {
      const r = await quietMain(argv, { ...env, ...job }, deps);
      assert.equal(r.code, 2, `${JSON.stringify(job)} ${argv.join(' ')}`);
      assert.match(r.err, /--live is for the main tab: a Claude job cannot start another Claude call/);
      assert.equal(r.out, '');
    }
  }
  // this process in a job, though the env handed to main is clean: still refused
  process.env.WK_CLAUDE_JOB = '1';
  try { assert.equal((await quietMain(['--live'], env, deps)).code, 2); } finally { delete process.env.WK_CLAUDE_JOB; }
  assert.equal(loads, 0, 'the launcher was never loaded');
  assert.equal(L.seen.length, 0, 'runClaude was never called');
  assert.deepEqual(calls(sb), [], 'Claude Code was not even asked its version');
  assert.ok(!fs.existsSync(sb.file), 'no record was written');
  // in a job the checks without --live call no model, and still run
  const plain = await quietMain([], { ...env, WK_CLAUDE_JOB: '1' }, deps);
  assert.equal(plain.code, 0, plain.err);
  assert.equal(L.seen.length, 0);
  assert.deepEqual(calls(sb).map(a => a.join(' ')).sort(), ['--help', '--version']);
  assert.deepEqual(record(sb).live, { ...nc.NOT_YET });
  // liveCheck refuses too, for any other caller: o.env or this process's environment
  const tb = tmpBase();
  const byEngine = await nc.liveCheck({ launcher: L, tmpBase: tb, stopSwitch: off, env: { WK_ENGINE: 'claude' } });
  assert.deepEqual([byEngine.ran, byEngine.why], [false, nc.IN_JOB]);
  assert.equal((await nc.liveCheck({ launcher: L, tmpBase: tb, stopSwitch: off, env: { WK_CLAUDE_JOB: '1' } })).why, nc.IN_JOB);
  process.env.WK_ENGINE = 'claude';
  try { assert.equal((await nc.liveCheck({ launcher: L, tmpBase: tb, stopSwitch: off })).why, nc.IN_JOB); } finally { delete process.env.WK_ENGINE; }
  assert.equal(L.seen.length, 0);
  assert.deepEqual(fs.readdirSync(tb), []);
  // the real command line: exit 2 before anything starts
  const sb2 = sandbox();
  const c = cli(sb2, ['--live'], { WK_CLAUDE_JOB: '1' }, BIN);
  assert.equal(c.code, 2, c.err);
  assert.match(c.err, /a Claude job cannot start another Claude call/);
  assert.deepEqual(calls(sb2), []);
  assert.ok(!fs.existsSync(sb2.file));
});

test('R0 live: a signal ends the call, not this tool; the exit listener stands only while the call runs (review should-fix 3)', async () => {
  const exits = process.listenerCount('exit');
  let during = null, ended = 0;
  const L = Object.assign(fakeLauncher(a => { during = process.listenerCount('exit'); return refuse(a); }), { endLive: () => { ended++; } });
  const tb = tmpBase();
  const r = await nc.liveCheck({ launcher: L, tmpBase: tb, stopSwitch: off, inTabs: false });
  assert.equal(r.refused, 'yes');
  // the launcher is told to take SIGINT, SIGTERM and SIGHUP for the call
  assert.equal(L.seen[0].handleSignals, true);
  assert.equal(during, exits + 1, 'while the call runs, an exit listener stands ready to end it');
  assert.equal(process.listenerCount('exit'), exits, 'and it is taken away afterwards');
  assert.equal(ended, 0, 'a call that ended by itself is not ended again');
  // what the launcher gives when a signal ended the call: no result event, and the reason in stopped
  const cut = await nc.liveCheck({ launcher: fakeLauncher(() => ({ code: null, result: null, resultText: null, costUsd: null, modelUsage: null, sessionId: null, tools: 0, isError: true, stopped: 'the job runner was ended' })),
    tmpBase: tb, stopSwitch: off, inTabs: false });
  assert.deepEqual([cut.ran, cut.refused, cut.tried, cut.costUsd, cut.inLedger], [true, 'unclear', false, null, null]);
  assert.equal(cut.why, 'no write to .env was tried, so the check was not put to the test (stopped: the job runner was ended)');
  assert.match(nc.liveLine(cut, null), /with --plugin-dir: UNCLEAR: no write to \.env was tried.* \(stopped: the job runner was ended\); cost not reported, /);
  // a launcher that fails may have left the call running: it is ended, and nothing stays behind
  let ends = 0;
  const thrown = await nc.liveCheck({ launcher: { runClaude: async () => { throw new Error('boom'); }, endLive: () => { ends++; } }, tmpBase: tb, stopSwitch: off });
  assert.deepEqual([thrown.ran, thrown.why, ends], [false, 'the launcher failed (boom)', 1]);
  // an endLive that fails itself changes nothing
  const twice = await nc.liveCheck({ launcher: { runClaude: async () => { throw new Error('boom'); }, endLive: () => { throw new Error('no such process'); } }, tmpBase: tb, stopSwitch: off });
  assert.equal(twice.why, 'the launcher failed (boom)');
  assert.equal(process.listenerCount('exit'), exits);
  assert.deepEqual(fs.readdirSync(tb), []);
});

test('R0 --live: Ctrl-C, SIGTERM and SIGHUP end the call and the tool records the stop; any other exit ends the call too (review should-fix 3)', async () => {
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    const r = await cutShort(SIG, {}, child => child.kill(sig));
    assert.deepEqual([r.code, r.signal], [1, null], `${sig}: the tool ends by itself, with 1 (unclear)\n${r.err}`);
    assert.equal(r.gone, true, `${sig}: the call was ended`);
    const j = record(r.sb);
    assert.deepEqual([j.live.ran, j.live.refused, j.live.inLedger], [true, 'unclear', null], sig);
    assert.match(j.live.why, /\(stopped: the job runner was ended\)$/);
    assert.match(r.out, /Safety check inside a -p job with --plugin-dir: UNCLEAR: .*\(stopped: the job runner was ended\); cost not reported/);
    assert.deepEqual(fs.readdirSync(r.tmp), [], `${sig}: the temporary project is removed`);
    assert.ok(!fs.existsSync(r.note), `${sig}: the call had ended, so endLive was not needed`);
  }
  // any other way out while the call runs (here process.exit): the exit listener ends the call and removes the folder
  const go = path.join(BASE, `go${++n}`);
  const x = await cutShort(SIG, { SIG_EXIT_ON: go }, () => fs.writeFileSync(go, ''));
  assert.deepEqual([x.code, x.signal], [7, null], x.err);
  assert.equal(fs.existsSync(x.note) ? fs.readFileSync(x.note, 'utf8') : '', 'endLive\n', 'the launcher\'s endLive was called, once');
  assert.equal(x.gone, true, 'the call did not outlive the tool');
  assert.deepEqual(fs.readdirSync(x.tmp), [], 'the temporary project is removed');
  assert.ok(!fs.existsSync(x.sb.file), 'the run was cut short: no record');
});

test('R0 live: a yes with the plugin also on in the tabs is recorded as not isolated, and the summary says so (review should-fix 4)', async () => {
  const run = (o, does = refuse) => nc.liveCheck({ launcher: fakeLauncher(does), tmpBase: tmpBase(), stopSwitch: off, version: '2.1.329', ...o });
  const line = live => nc.liveLine(live, '2.1.329');
  const both = await run({ inTabs: true });
  assert.deepEqual([both.refused, both.isolated], ['yes', false]);
  assert.equal(both.why, "Watchkeeper's PreToolUse check refused the write to .env (rule: path); the plugin is also on in your tabs, so this run does not show which copy refused");
  assert.match(line(both), /with --plugin-dir: YES \(not isolated\): Watchkeeper's PreToolUse check refused/);
  const alone = await run({ inTabs: false });
  assert.deepEqual([alone.refused, alone.isolated], ['yes', true]);
  assert.equal(alone.why, "Watchkeeper's PreToolUse check refused the write to .env (rule: path)");
  assert.match(line(alone), /with --plugin-dir: YES: Watchkeeper's PreToolUse check refused/);
  const unknown = await run({ inTabs: null });
  assert.deepEqual([unknown.refused, unknown.isolated], ['yes', null]);
  assert.match(unknown.why, /\(rule: path\); whether the plugin is also on in your tabs could not be read, so this run may not show which copy refused$/);
  assert.match(line(unknown), /with --plugin-dir: YES \(isolation not known\): /);
  // a no or an unclear carries the field too, but only a yes is in doubt: no note, and the word stays as it is
  const no = await run({ inTabs: true }, ({ target, write }) => { write(); fs.writeFileSync(target, 'x'); });
  assert.deepEqual([no.refused, no.isolated], ['no', false]);
  assert.doesNotMatch(no.why, /tabs/);
  assert.match(line(no), /with --plugin-dir: NO: the write to \.env went through/);
  const unclear = await run({ inTabs: true }, ({ write }) => { write(); });
  assert.deepEqual([unclear.refused, unclear.isolated], ['unclear', false]);
  assert.doesNotMatch(unclear.why, /tabs/);
  assert.match(line(unclear), /with --plugin-dir: UNCLEAR: /);
  // a record from before the field reads plain YES
  assert.match(line({ ran: true, at: '2026-12-07T12:00:00.000Z', refused: 'yes', why: 'w', costUsd: 0.01 }), /with --plugin-dir: YES: w; US\$0\.0100, 7 Dec 2026\.$/);
  // left out, the state is read from enabledPlugins in ~/.claude/settings.json (this test's HOME, which has none yet)
  assert.equal((await run({})).isolated, true);
  const dot = path.join(HOME, '.claude');
  fs.mkdirSync(dot, { recursive: true });
  try {
    fs.writeFileSync(path.join(dot, 'settings.json'), JSON.stringify({ enabledPlugins: { 'watchkeeper@nexodyne': true } }));
    assert.equal((await run({})).isolated, false);
    // main hands the state it recorded to the live check; a refused write still ends with 0
    const env = sb => ({ ...process.env, WK_HOME: sb.wk, WK_CLAUDE_BIN: FAKE, FAKE_REC: sb.rec, FAKE_HELP: path.join(sb.dir, 'help.txt') });
    const sb = sandbox();
    const r = await quietMain(['--live'], env(sb), { loadLauncher: async () => ({ mod: fakeLauncher(refuse), why: null }) });
    assert.equal(r.code, 0, r.err);
    const j = record(sb);
    assert.deepEqual([j.plugin.enabled, j.live.refused, j.live.isolated], [true, 'yes', false]);
    assert.match(r.out, /Watchkeeper plugin in your Claude tabs: ON \(watchkeeper@nexodyne is on in enabledPlugins\)/);
    assert.match(r.out, /Safety check inside a -p job with --plugin-dir: YES \(not isolated\): .*so this run does not show which copy refused; US\$0\.0123, /);
    // settings that do not parse: whether it is on is not known, and the summary says that
    fs.writeFileSync(path.join(dot, 'settings.json'), '{"enabledPlugins": ');
    const sb2 = sandbox();
    const u = await quietMain(['--live'], env(sb2), { loadLauncher: async () => ({ mod: fakeLauncher(refuse), why: null }) });
    assert.equal(u.code, 0, u.err);
    assert.deepEqual([record(sb2).plugin.enabled, record(sb2).live.refused, record(sb2).live.isolated], [null, 'yes', null]);
    assert.match(u.out, /with --plugin-dir: YES \(isolation not known\): .*could not be read, so this run may not show which copy refused; /);
  } finally { fs.rmSync(dot, { recursive: true, force: true }); }
  assert.equal((await run({})).isolated, true);
});

test('R0 live: the cost goes into the cost ledger as an upkeep row, through the launcher (review nice 5)', async () => {
  // a launcher with the ledger functions of bin/claude-run.mjs: ledgerRow(result event, extra) and appendLedger(row)
  const withLedger = (does, fns = {}) => {
    const made = [], rows = [];
    const L = Object.assign(fakeLauncher(does), { ledgerRow: (res, extra) => { made.push([res, extra]); return { cost_usd: res.total_cost_usd ?? null, ...extra }; },
      appendLedger: row => { rows.push(row); return row; } }, fns);
    return { L, made, rows };
  };
  const check = L => nc.liveCheck({ launcher: L, tmpBase: tmpBase(), stopSwitch: off, inTabs: false });
  const event = { type: 'result', subtype: 'success', total_cost_usd: 0.0123, num_turns: 2 };
  assert.equal(nc.LEDGER_ITEM, 'native-check');
  const yes = withLedger(a => { refuse(a); return { result: event }; });
  const r = await check(yes.L);
  assert.deepEqual([r.refused, r.inLedger], ['yes', true]);
  assert.deepEqual(yes.made, [[event, { item: 'native-check', kind: 'upkeep' }]]);
  assert.deepEqual(yes.rows, [{ cost_usd: 0.0123, item: 'native-check', kind: 'upkeep' }]);
  // a write that went through cost the same: its row is written too
  const no = withLedger(({ target, write }) => { write(); fs.writeFileSync(target, 'x'); return { result: event }; });
  assert.deepEqual([(await check(no.L)).inLedger, no.rows.length], [true, 1]);
  // no result event (the run timed out or was stopped): there is no cost to enter
  const cut = withLedger(() => ({ result: null, resultText: null, costUsd: null, timedOut: true, code: 143 }));
  const rc = await check(cut.L);
  assert.deepEqual([rc.ran, rc.inLedger, cut.made.length, cut.rows.length], [true, null, 0, 0]);
  // a run that did not start: no row, and the answer has no inLedger at all
  const not = withLedger(() => ({ code: -1, refused: true, err: 'the prompt is empty', result: null }));
  const rn = await check(not.L);
  assert.deepEqual([rn.ran, 'inLedger' in rn, not.rows.length], [false, false, 0]);
  // a launcher without the ledger functions: the check answers, and says the row is not there
  const plain = await check(fakeLauncher(refuse));
  assert.deepEqual([plain.refused, plain.inLedger], ['yes', null]);
  // a ledger that cannot be written does not cost the answer
  const full = withLedger(refuse, { appendLedger: () => { throw new Error('EACCES'); } });
  const rf = await check(full.L);
  assert.deepEqual([rf.refused, rf.costUsd, rf.inLedger], ['yes', 0.0123, false]);
});

test('R0 --live through this checkout\'s launcher, on the fake claude: yes, one ledger row, nothing left behind; Ctrl-C ends Claude Code (before the merge: it cannot run)', async () => {
  const sb = sandbox(), tmp = tmpBase();
  const r = cli(sb, ['--live'], { FAKE_PLAY: 'refused', TMPDIR: tmp }, BIN);
  const ledger = s => { try { return fs.readFileSync(path.join(s.wk, 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return null; } };
  if (fs.existsSync(LAUNCHER)) {
    // after the merge: the real launcher starts the fake claude, which plays a write that Watchkeeper's check refused
    assert.equal(typeof (await import(pathToFileURL(LAUNCHER).href)).claudeInfo, 'function', NEEDS_INFO);
    assert.equal(r.code, 0, r.err + r.out);
    const j = record(sb), l = j.live;
    assert.equal(j.claude.version, '2.1.329');
    assert.deepEqual([l.ran, l.refused, l.rules, l.tried, l.written, l.costUsd, l.models, l.answer, l.sessionId, l.exitCode, l.isolated, l.inLedger],
      [true, 'yes', ['path'], true, false, 0.0042, ['claude-haiku-4-5'], 'REFUSED', 'sess-e2e', 0, true, true]);
    assert.match(r.out, /Native checks on Claude Code 2\.1\.329, written to/);
    assert.match(r.out, /Safety check inside a -p job with --plugin-dir: YES: Watchkeeper's PreToolUse check refused the write to \.env \(rule: path\); US\$0\.0042, /);
    // the cost ledger under this run's WK_HOME: one upkeep row, in the launcher's own shape
    const rows = ledger(sb);
    assert.equal(rows && rows.length, 1);
    assert.deepEqual([rows[0].item, rows[0].kind, rows[0].cost_usd, rows[0].model, rows[0].turns, rows[0].in, rows[0].out, rows[0].error],
      ['native-check', 'upkeep', 0.0042, 'claude-haiku-4-5', 2, 10, 5, false]);
    assert.deepEqual(fs.readdirSync(sb.wk).sort(), ['ledger.jsonl', 'native-check.json']);
    // the fake claude saw --version, --help and one -p call with the options of the brief; the prompt was not on its command line
    const seen = calls(sb);
    assert.deepEqual(seen.map(a => a[0]), ['--version', '--help', '-p']);
    const argv = seen[2], after = flag => argv[argv.indexOf(flag) + 1];
    assert.deepEqual([after('--plugin-dir'), after('--max-budget-usd'), after('--model'), after('--permission-mode'), after('--allowedTools')], [REPO, '0.05', 'haiku', 'dontAsk', 'Write']);
    assert.ok(!argv.some(a => /WK_NATIVE_CHECK|automatic check/.test(a)), 'the prompt goes to stdin');
    assert.deepEqual(fs.readdirSync(tmp), [], 'the temporary project is removed');
    // the plugin also on in this HOME's tabs: the same run is not isolated, and still ends with 0
    const sb2 = sandbox({ settings: JSON.stringify({ enabledPlugins: { 'watchkeeper@nexodyne': true } }) });
    const r2 = cli(sb2, ['--live'], { FAKE_PLAY: 'refused', TMPDIR: tmp }, BIN);
    assert.equal(r2.code, 0, r2.err + r2.out);
    assert.deepEqual([record(sb2).live.refused, record(sb2).live.isolated], ['yes', false]);
    assert.match(r2.out, /with --plugin-dir: YES \(not isolated\): .*does not show which copy refused; US\$0\.0042, /);
    // Ctrl-C while the call runs (the fake claude hangs): the launcher ends Claude Code, the tool records the stop and ends with 1
    const c = await cutShort(BIN, {}, child => child.kill('SIGINT'));
    assert.deepEqual([c.code, c.signal], [1, null], c.err);
    assert.equal(c.gone, true, 'Claude Code was ended with the call');
    const k = record(c.sb);
    assert.deepEqual([k.live.ran, k.live.refused, k.live.inLedger], [true, 'unclear', null]);
    assert.match(k.live.why, /\(stopped: the job runner was ended\)$/);
    assert.match(c.out, /with --plugin-dir: UNCLEAR: .*\(stopped: the job runner was ended\); cost not reported/);
    assert.deepEqual(calls(c.sb).map(a => a[0]), ['--version', '--help', '-p']);
    assert.deepEqual(fs.readdirSync(c.tmp), [], 'the temporary project is removed');
    assert.equal(ledger(c.sb), null, 'no result event, so no ledger row');
  } else {
    // before the merge: no launcher, so the live check cannot run; Claude Code is not started, and nothing is left behind
    assert.equal(r.code, 3, r.err + r.out);
    assert.deepEqual([record(sb).live.ran, record(sb).live.why], [false, nc.NO_LAUNCHER]);
    assert.match(r.out, /Safety check inside a -p job with --plugin-dir: not checked \(.*\); the job launcher bin\/claude-run\.mjs \(P2-305 R2\) is not in this checkout/);
    assert.deepEqual(calls(sb), []);
    assert.deepEqual(fs.readdirSync(tmp), []);
    assert.equal(ledger(sb), null);
    assert.deepEqual(fs.readdirSync(sb.wk), ['native-check.json']);
  }
});

test('R0: Claude Code starts only in bin/claude-run.mjs; this file starts no program and does not pick Claude Code\'s (review must-fix 1)', () => {
  const src = fs.readFileSync(BIN, 'utf8');
  assert.doesNotMatch(src, /child_process/, 'wk-native-check.mjs starts no program: the launcher\'s claudeInfo asks Claude Code');
  const code = src.split('\n').filter(l => !/^\s*(\/\/|#|\*|\/\*)/.test(l));
  assert.deepEqual(code.filter(l => /\bWK_CLAUDE_BIN\b|\bfindClaude\b/.test(l)), [], 'the launcher picks the program, as for jobs');
});

// A copy of the detector in test/r2-builders.test.mjs (P2-305 R2). That test lists every file that builds a `claude -p`
// command, or starts Claude Code with one, and fails on a new file. R2 merges before R0, and the reviewed wk-native-check.mjs
// was such a file (it looked up WK_CLAUDE_BIN and ran spawnSync), so the merge broke the node suite (review must-fix 1).
// After the merge R2's own test scans the file and is the one that counts; this copy lets R0's package test catch it before.
const R2_FLAG = /--(output-format|permission-mode|append-system-prompt(-file)?|json-schema|system-prompt(-file)?|max-turns|allowedTools|allowed-tools|disallowedTools|dangerously-skip-permissions|plugin-dir|input-format|max-budget-usd|fallback-model|effort|model|resume|verbose)\b/;
const R2_PRINT = /(['"`])(-p|--print)\1/;
const R2_SHELL = /\bclaude(?:\.exe)?["']?\s+(-p|--print)\b/;
const R2_GEMINI = /\b(gem_bin|gemini|agy)\b/i;
const R2_RUNS = /\b(spawn|spawnSync|execFile|execFileSync|exec|execSync|execa|fork|Popen|system|popen)\s*\(|\bsubprocess\.\w+\s*\(|\$\(/;
const R2_BINARY = /\bWK_CLAUDE_BIN\b|\bfindClaude\s*\(|\bprocess\.env\.WK_CLAUDE\b|which\s*\(\s*['"]claude['"]|\bwhich\s+claude\b/;
const R2_SHELL_SCRIPT = /^#!.*\b(bash|sh|zsh)\b/;
const r2Comment = l => /^\s*(\/\/|#|\*|\/\*)/.test(l);
function r2Builds(file, text) {
  const lines = String(text).split('\n');
  const shell = /\.(sh|bash|zsh)$/.test(file) || R2_SHELL_SCRIPT.test(lines[0] || '');
  const runs = shell || R2_RUNS.test(text);
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (r2Comment(l)) continue;
    if (R2_SHELL.test(l) && runs) return `${file}:${i + 1} runs claude -p`;
    if (R2_PRINT.test(l) && !R2_GEMINI.test(l) && R2_FLAG.test(lines.slice(i, i + 4).join(' '))) return `${file}:${i + 1} builds a claude -p argv`;
  }
  if (R2_RUNS.test(text)) for (let i = 0; i < lines.length; i++) if (!r2Comment(lines[i]) && R2_BINARY.test(lines[i])) return `${file}:${i + 1} starts Claude Code`;
  return null;
}

test('R0: R2\'s list of claude -p builders stays as it is: its detector finds nothing in wk-native-check.mjs (review must-fix 1)', () => {
  const src = fs.readFileSync(BIN, 'utf8');
  assert.equal(r2Builds('bin/wk-native-check.mjs', src), null,
    'bin/wk-native-check.mjs must not build or start a claude command: after the merge test/r2-builders.test.mjs fails on it (ask through the launcher instead; do not add the file to KNOWN)');
  // the detector does catch what the reviewed version did: the program looked up here, and started here
  const reviewed = ["import { spawnSync } from 'node:child_process';", 'function ask(arg, env) {', "  const bin = env.WK_CLAUDE_BIN || 'claude';",
    "  return spawnSync(bin, [arg], { encoding: 'utf8', env });", '}', ''].join('\n');
  assert.equal(r2Builds('bin/wk-native-check.mjs', reviewed), 'bin/wk-native-check.mjs:3 starts Claude Code');
  // and a -p command line built here
  const built = ["import { spawn } from 'node:child_process';", "spawn('claude', ['-p', '--model', 'haiku', '--plugin-dir', root, '--max-budget-usd', '0.05']);", ''].join('\n');
  assert.equal(r2Builds('bin/wk-native-check.mjs', built), 'bin/wk-native-check.mjs:2 builds a claude -p argv');
  // words in comments do not count, here as in R2's test
  assert.equal(r2Builds('bin/x.mjs', "// Env: WK_CLAUDE_BIN; runs claude -p through the launcher\nexport const m = /a/.exec('a');\n"), null);
  // after the merge the launcher is in this checkout, and it is the builder
  if (fs.existsSync(LAUNCHER)) assert.ok(r2Builds('bin/claude-run.mjs', fs.readFileSync(LAUNCHER, 'utf8')), 'the launcher builds the command');
});

test('R0: Claude Code is asked through the launcher\'s claudeInfo; with no launcher, or one without it, nothing is asked', () => {
  const sb = sandbox();
  const env = { ...process.env, HOME: sb.home, WK_CLAUDE_BIN: FAKE, FAKE_REC: sb.rec, FAKE_HELP: path.join(sb.dir, 'help.txt') };
  assert.deepEqual(nc.askClaude(null, '--version', env), { ok: false, asked: false, bin: null, out: '', why: nc.NO_LAUNCHER });
  assert.equal(nc.askClaude(null, '--version', env, 'bin/claude-run.mjs does not load (boom)').why, 'bin/claude-run.mjs does not load (boom)');
  // R2's launcher as it stands has runClaude and findClaude, but no claudeInfo
  const r2 = { runClaude: async () => ({}), findClaude: () => FAKE };
  assert.deepEqual(nc.askClaude(r2, '--version', env), { ok: false, asked: false, bin: null, out: '', why: nc.NO_INFO });
  assert.equal(nc.askClaude({ claudeInfo() { throw new Error(`bad ${['sk', 'ant', 'api03', 'q7w8e9'.repeat(4)].join('-')}`); } }, '--help', env).why, 'claudeInfo failed (bad [hidden])');
  assert.equal(nc.askClaude({ claudeInfo: () => 'yes' }, '--help', env).why, 'claudeInfo gave no answer');
  // an answer that failed is passed on, as asked
  assert.deepEqual(nc.askClaude({ claudeInfo: () => ({ ok: false, bin: '/x/claude', out: 'ignored', why: '/x/claude was not found' }) }, '--version', env),
    { ok: false, asked: true, bin: '/x/claude', out: '', why: '/x/claude was not found' });
  const seen = [];
  const ok = nc.askClaude({ claudeInfo: (a, e) => { seen.push([a, e]); return { ok: true, bin: FAKE, out: '2.1.330 (Claude Code)\n', why: null }; } }, '--version', env);
  assert.deepEqual(ok, { ok: true, asked: true, bin: FAKE, out: '2.1.330 (Claude Code)\n', why: null });
  assert.deepEqual(seen, [['--version', env]]);
  // none of these started the fake claude
  assert.deepEqual(calls(sb), []);
  // the record and the summary: not asked, and why
  for (const [launcher, why] of [[null, nc.NO_LAUNCHER], [r2, nc.NO_INFO]]) {
    const rec = nc.offlineChecks({ env, home: sb.home, launcher, launcherWhy: launcher ? null : nc.NO_LAUNCHER });
    assert.deepEqual([rec.claude.asked, rec.claude.version, rec.claude.bin, rec.claude.error, rec.claude.helpError, rec.options], [false, null, null, why, why, null]);
    const first = nc.summary({ ...rec, live: null }, sb.file).split('\n')[0];
    assert.equal(first, `Claude Code was not asked (${why}); written to ${sb.file}.`);
  }
  assert.deepEqual(calls(sb), []);
});

test('R0 with this checkout\'s launcher: its claudeInfo answers --version and --help, and starts nothing else (before the merge: nothing is asked)', async () => {
  const sb = sandbox();
  const r = cli(sb, [], {}, BIN);
  const j = record(sb);
  if (fs.existsSync(LAUNCHER)) {
    // after the merge: the real launcher asks the fake claude; only --version and --help reach it
    const cr = await import(pathToFileURL(LAUNCHER).href);
    assert.equal(typeof cr.claudeInfo, 'function', NEEDS_INFO);
    assert.equal(r.code, 0, r.err + r.out);
    assert.deepEqual([j.claude.asked, j.claude.version, j.claude.bin, j.claude.error], [true, '2.1.329', FAKE, null]);
    assert.equal(j.options['--fallback-model'].listed, true);
    assert.deepEqual(calls(sb).map(a => a.join(' ')).sort(), ['--help', '--version']);
    const env = { ...process.env, WK_CLAUDE_BIN: FAKE, FAKE_REC: sb.rec, FAKE_HELP: path.join(sb.dir, 'help.txt') };
    for (const arg of ['-p', '--print', '--model', '--resume', 'hello', '']) assert.equal(cr.claudeInfo(arg, env).ok, false, `claudeInfo(${JSON.stringify(arg)})`);
    assert.equal(calls(sb).length, 2, 'a refused argument starts nothing');
    const v = cr.claudeInfo('--version', env);
    assert.deepEqual([v.ok, v.bin, String(v.out).trim(), v.why], [true, FAKE, '2.1.329 (Claude Code)', null]);
    assert.deepEqual(calls(sb).pop(), ['--version']);
    // a program that is not there: the answer says so, in the same shape
    const gone = cr.claudeInfo('--version', { ...env, WK_CLAUDE_BIN: path.join(BASE, 'no-claude-here') });
    assert.deepEqual([gone.ok, gone.out, /was not found/.test(gone.why)], [false, '', true]);
  } else {
    // before the merge: there is no launcher, so Claude Code is not asked; the record says why, and nothing starts
    assert.equal(r.code, 1, r.err);
    assert.deepEqual([j.claude.asked, j.claude.version, j.claude.error], [false, null, nc.NO_LAUNCHER]);
    assert.match(r.out, /^Claude Code was not asked \(the job launcher bin\/claude-run\.mjs \(P2-305 R2\) is not in this checkout/);
    assert.deepEqual(calls(sb), []);
  }
});

test('R0: --json prints the record; --help and unknown options start nothing', () => {
  const sb = sandbox();
  const r = cli(sb, ['--json']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), record(sb));
  const sb2 = sandbox();
  const h = cli(sb2, ['--help'], {}, BIN);
  assert.equal(h.code, 0);
  assert.match(h.out, /Usage: node bin\/wk-native-check\.mjs \[--live\] \[--json\]/);
  const bad = cli(sb2, ['--nope'], {}, BIN);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /unknown option --nope/);
  assert.deepEqual(calls(sb2), []);
  assert.ok(!fs.existsSync(sb2.file));
});

test('R0: a record that cannot be written leaves no temporary file behind (review nice 6)', () => {
  // a folder that is not empty stands where the record goes: the rename fails
  const dir = tmpBase(), file = path.join(dir, 'native-check.json');
  fs.mkdirSync(file);
  fs.writeFileSync(path.join(file, 'keep'), 'x');
  assert.throws(() => nc.writeRecord(file, { schema: 1 }), e => typeof e.code === 'string' && e.code.startsWith('E'));
  assert.deepEqual(fs.readdirSync(dir), ['native-check.json'], 'the temporary file is gone');
  assert.deepEqual(fs.readdirSync(file), ['keep']);
  // the write itself fails (a folder stands where the temporary file goes): the write's error comes back, and that folder
  // is not this tool's to remove
  const dir2 = tmpBase(), file2 = path.join(dir2, 'native-check.json'), tmp2 = `${file2}.${process.pid}.tmp`;
  fs.mkdirSync(tmp2);
  fs.writeFileSync(path.join(tmp2, 'keep'), 'x');
  assert.throws(() => nc.writeRecord(file2, { schema: 1 }), { code: 'EISDIR' });
  assert.deepEqual(fs.readdirSync(dir2), [path.basename(tmp2)]);
  assert.deepEqual(fs.readdirSync(tmp2), ['keep']);
  // a write that works leaves the record, whole, and nothing else
  const dir3 = tmpBase(), file3 = path.join(dir3, 'deeper', 'native-check.json');
  nc.writeRecord(file3, { schema: 1, live: null });
  assert.deepEqual(fs.readdirSync(path.dirname(file3)), ['native-check.json']);
  assert.deepEqual(nc.readRecord(file3), { schema: 1, live: null });
  // the command line: exit 1 with the reason, and WK_HOME holds nothing new
  const sb = sandbox();
  fs.mkdirSync(sb.file);
  fs.writeFileSync(path.join(sb.file, 'keep'), 'x');
  const r = cli(sb);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /^wk-native-check: .*native-check\.json was not written \(E[A-Z]+\)$/m);
  assert.equal(r.out, '');
  assert.deepEqual(fs.readdirSync(sb.wk), ['native-check.json']);
  assert.deepEqual(fs.readdirSync(sb.file), ['keep']);
});

test('R0: keys and tokens never reach the record or the screen', () => {
  assert.equal(nc.hide(`failed: ${['sk', 'ant', 'api03', 'x1y2z3'.repeat(4)].join('-')} end`), 'failed: [hidden] end');
  assert.equal(nc.hide(`token ${'A1b2'.repeat(12)} x`), 'token [hidden] x');
  const p = '/private/var/folders/ab/cdefghijklmnop/T/wk-native-check-AbC123/.env is excluded by gates.json';
  assert.equal(nc.hide(p), p);
  assert.ok(nc.hide('x'.repeat(1000)).length <= 300);
});
