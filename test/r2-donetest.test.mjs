// P2-305 (the merge's security pass): how a job runs an order's done-test.
//  1. In its own small environment: Claude's login (CLAUDE_CODE_OAUTH_TOKEN) and every other login or key stay out of it.
//  2. As programs with their arguments and no shell, wherever the line allows it (board-lib's testPlan); through /bin/sh
//     only for what only a shell can read, and never a line the board's grammar refuses.
//  3. Only the done-test the owner or a Claude tab gave or confirmed on the board (testBy 'board'), and only while it is
//     still that order's own: a row another hand changed, or a hand-made job record, runs nothing.
// A fake `claude` plays Claude Code's stream-json. HOME, WK_HOME and WK_LEDGER point into temp folders, so the real ~/.wk,
// Stop switch, board and ledger are never touched and no model is called. Every "login" here is a made-up word.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'wk-claude.mjs');
const realKill = path.join(os.homedir(), '.wk', 'KILL'), realKillBefore = fs.existsSync(realKill);
const realLedger = path.join(os.homedir(), '.wk', 'ledger.jsonl');
const realBoard = path.join(os.homedir(), '.wk', 'board', 'orders.jsonl');
const sizeOf = f => { try { return fs.statSync(f).size; } catch { return null; } };
const realLedgerSize = sizeOf(realLedger), realBoardSize = sizeOf(realBoard);
const bases = [];

const TOP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r2-dt-top-'))); bases.push(TOP);
process.env.HOME = path.join(TOP, 'home');
process.env.WK_HOME = path.join(TOP, 'home', '.wk');
process.env.WK_LEDGER = path.join(TOP, 'home', '.wk', 'ledger.jsonl');
process.env.WK_CLAUDE_POLL_MS = '40';
for (const k of ['WK_CLAUDE_JOB', 'WK_ENGINE']) delete process.env[k];   // this suite may itself run as a done-test
fs.mkdirSync(process.env.WK_HOME, { recursive: true });
const wkc = await import(pathToFileURL(BIN).href);
const { gates } = await import(pathToFileURL(path.join(ROOT, 'bin', 'lib.mjs')).href);
const { testPlan } = await import(pathToFileURL(path.join(ROOT, 'bin', 'board-lib.mjs')).href);

// the names a done-test may see: the list in bin/wk-claude.mjs (TEST_ENV), the path, the job's three markers, LC_*
const ALLOWED = new Set(['HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LANGUAGE', 'TZ', '__CF_USER_TEXT_ENCODING', 'DEVELOPER_DIR', 'SDKROOT', 'JAVA_HOME',
  'ANDROID_HOME', 'ANDROID_SDK_ROOT', 'GOPATH', 'GOROOT', 'CARGO_HOME', 'RUSTUP_HOME', 'WK_HOME', 'WK_LEDGER', 'WK_NODE',
  'PATH', 'WK_CLAUDE_JOB', 'WK_GRAPHIFY_DEFAULT', 'REPROMPT_INTERNAL_CALL']);
const allowed = n => ALLOWED.has(n) || /^LC_[A-Z]+$/.test(n);
// made-up logins, keys and code-loading settings, as an owner's shell might export them
const MADE_UP = dir => ({ CLAUDE_CODE_OAUTH_TOKEN: 'made-up-login', ANTHROPIC_API_KEY: 'made-up-api', ANTHROPIC_AUTH_TOKEN: 'made-up-auth', OPENAI_API_KEY: 'made-up-openai',
  GEMINI_API_KEY: 'made-up-gemini', GOOGLE_APPLICATION_CREDENTIALS: path.join(dir, 'made-up-google.json'), GH_TOKEN: 'made-up-gh', GITHUB_TOKEN: 'made-up-github',
  AWS_ACCESS_KEY_ID: 'made-up-aws-id', AWS_SECRET_ACCESS_KEY: 'made-up-aws', STRIPE_SECRET_KEY: 'made-up-stripe', CLOUDFLARE_API_TOKEN: 'made-up-cf',
  NPM_TOKEN: 'made-up-npm', NPM_CONFIG_USERCONFIG: path.join(dir, 'made-up-npmrc'), SSH_AUTH_SOCK: path.join(dir, 'made-up-agent.sock'), GPG_TTY: 'made-up-tty',
  MY_PASSWORD: 'made-up-pw', DB_PASSPHRASE: 'made-up-phrase', SESSION_COOKIE: 'made-up-cookie', WK_REMOTE_KEY: 'made-up-wk-key', SOME_PLAIN_SETTING: 'made-up-plain',
  BASH_ENV: path.join(dir, 'made-up-bash-env'), PYTHONPATH: path.join(dir, 'made-up-py'), NODE_PATH: path.join(dir, 'made-up-node') });

const FAKE = `#!/usr/bin/env node
import fs from 'node:fs'; import path from 'node:path';
const rec = process.env.FAKE_REC, argv = process.argv.slice(2), input = fs.readFileSync(0, 'utf8'), t0 = Date.now();
const at = k => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
const model = at('--model'), sid = at('--resume') || 'sess-' + process.pid;
const names = Object.keys(process.env).sort(), madeUp = names.filter(k => String(process.env[k]).includes('made-up-'));
const file = path.join(rec, t0 + '-' + process.pid + '.json');
const note = extra => fs.writeFileSync(file, JSON.stringify({ argv, input, cwd: process.cwd(), names, madeUp, pid: process.pid, model, t0, ...extra }));
note({});
const out = o => process.stdout.write(JSON.stringify(o) + '\\n');
out({ type: 'system', subtype: 'init', session_id: sid, model });
const finish = () => {
  out({ type: 'assistant', parent_tool_use_id: null, message: { model, content: [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: path.join(process.cwd(), 'src', 'a.js') } }] } });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'Done: the order is built.\\nChecks: 3/3 tests pass.', session_id: sid, num_turns: 4, total_cost_usd: 0.42,
    usage: { input_tokens: 10, cache_read_input_tokens: 200, cache_creation_input_tokens: 30, output_tokens: 40 }, modelUsage: { [model]: { costUSD: 0.42, inputTokens: 10, outputTokens: 40 } } });
  note({ t1: Date.now(), code: 0 });
};
const slow = Number(process.env.FAKE_SLOW_MS || 0);
if (slow) setTimeout(finish, slow); else finish();
`;
const BRIEF = `# Goal
Build the export button on the reports page, as the order on the owner's board says.

## Where
~/Projects/app, src/reports.js

## Done when
The button saves the report as CSV and the done-test passes.
`;
// a project script that notes what it was started with: names only, and which of them hold a made-up value (never a value)
const SEEN = out => `import fs from 'node:fs';
const names = Object.keys(process.env).sort();
fs.appendFileSync(${JSON.stringify(out)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), ppid: process.ppid, names,
  madeUp: names.filter(k => String(process.env[k]).includes('made-up-')), NAME: process.env.NAME ?? null, path0: String(process.env.PATH || '').split(':')[0],
  marks: [process.env.WK_CLAUDE_JOB ?? null, process.env.WK_GRAPHIFY_DEFAULT ?? null, process.env.REPROMPT_INTERNAL_CALL ?? null] }) + '\\n');
`;
const lines = f => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };

function sandbox() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r2-dt-'))); bases.push(base);
  const home = path.join(base, 'home'), wk = path.join(home, '.wk'), proj = path.join(home, 'Projects', 'app'), rec = path.join(base, 'calls');
  for (const d of [wk, proj, rec]) fs.mkdirSync(d, { recursive: true });
  const fake = path.join(base, 'fake-claude.mjs'); fs.writeFileSync(fake, FAKE, { mode: 0o755 });
  const env = { ...process.env, HOME: home, WK_HOME: wk, WK_LEDGER: path.join(wk, 'ledger.jsonl'), WK_CLAUDE_BIN: fake, FAKE_REC: rec,
    WK_CLAUDE_POLL_MS: '40', WK_CLAUDE_RETRY_MS: '60', WK_CLAUDE_TIMEOUT_MIN: '2', WK_NODE: process.execPath };
  for (const k of ['WK_CLAUDE_JOB', 'WK_ENGINE', 'WK_CLAUDE_MODEL', 'WK_CLAUDE_EFFORT', 'WK_CLAUDE_DAILY_MAX', 'WK_CLAUDE_TELL_MIN', 'WK_CLAUDE_MINUTE_MS', 'WK_CLAUDE_TEST_MIN',
    'WK_LANE', 'REPROMPT_INTERNAL_CALL', 'WK_GRAPHIFY_DEFAULT', 'CLAUDE_PLUGIN_ROOT', 'WK_QUARANTINE', 'FAKE_SLOW_MS', 'CLAUDECODE', 'CLAUDE_CODE_SESSION_ID']) delete env[k];
  const s = { base, home, wk, proj, rec, env, work: path.join(wk, 'claude-work'), ledger: path.join(wk, 'ledger.jsonl'), seen: path.join(base, 'seen.jsonl') };
  s.calls = () => fs.readdirSync(rec).filter(f => f.endsWith('.json')).sort((a, b) => Number(a.split('-')[0]) - Number(b.split('-')[0]))
    .map(f => JSON.parse(fs.readFileSync(path.join(rec, f), 'utf8')));
  s.brief = (file = 'engine-o1.md') => { const d = path.join(wk, 'claude-briefs'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, file), BRIEF); };
  s.boardFile = path.join(wk, 'board', 'orders.jsonl');
  s.board = (...rows) => { fs.mkdirSync(path.dirname(s.boardFile), { recursive: true }); fs.writeFileSync(s.boardFile, rows.map(o => JSON.stringify(o)).join('\n') + '\n'); };
  s.ids = () => { try { return fs.readdirSync(s.work).filter(x => /^\d{8}-\d{6}-/.test(x)).sort(); } catch { return []; } };
  s.meta = id => JSON.parse(fs.readFileSync(path.join(s.work, id, 'meta.json'), 'utf8'));
  // a script of the project that notes each run in a file outside it
  s.script = (name = 'check.mjs') => { const f = path.join(proj, name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, SEEN(s.seen)); };
  return s;
}
// an order on the owner's board, in board-lib's row shape: Ready, for Claude, its done-test given on the board (testBy 'board')
const ORDER = (id, project, more = {}) => ({ id, project, projectKey: path.basename(project), projectName: path.basename(project), folder: null,
  area: 'other', areas: ['other'], title: 'Build the export button on the reports page', text: '', doneTest: { cmd: 'node check.mjs' }, testBy: 'board',
  size: 'S', kind: 'code', geminiFit: false, worker: 'claude', lane: 'ready', derived: false, tries: 0, cause: null, next: null, proof: null, lastFail: null,
  source: 'add', from: 'owner', job: null, jobs: [], createdAt: '2026-12-07T00:00:00.000Z', updatedAt: '2026-12-07T00:00:00.000Z', ...more });
const run = (s, args, extra = {}) => spawnSync(process.execPath, [BIN, ...args], { cwd: s.proj, env: { ...s.env, ...extra }, encoding: 'utf8', timeout: 90000 });
const ENGINE = { WK_ENGINE: '1' };   // the week engine's own mark
const eng = id => ['run', '--from', 'engine', '--order', id, '--wait', '0', '--project', '~/Projects/app', '--file', '~/.wk/claude-briefs/engine-o1.md'];
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

after(() => {
  for (const b of bases) {   // no job runner or fake Claude is left running
    const pids = [];
    try { for (const f of fs.readdirSync(path.join(b, 'calls'))) if (f.endsWith('.json')) pids.push(JSON.parse(fs.readFileSync(path.join(b, 'calls', f), 'utf8')).pid); } catch { /* none */ }
    try { const w = path.join(b, 'home', '.wk', 'claude-work'); for (const id of fs.readdirSync(w)) { try { pids.push(JSON.parse(fs.readFileSync(path.join(w, id, 'meta.json'), 'utf8')).runner_pid); } catch { /* none */ } } } catch { /* none */ }
    for (const p of pids) if (Number.isInteger(p) && p > 0 && p !== process.pid && alive(p)) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } }
  }
  assert.equal(fs.existsSync(realKill), realKillBefore, 'the real Stop switch is untouched');
  assert.equal(sizeOf(realLedger), realLedgerSize, 'the real ledger is untouched');
  assert.equal(sizeOf(realBoard), realBoardSize, 'the real board is untouched');
  for (const b of bases) fs.rmSync(b, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 1. the done-test's own environment
test('doneTestEnv: built name by name; no login, key, agent socket or code-loading setting gets in, whatever the job holds', () => {
  const dir = path.join(TOP, 'envs'), nodeDir = '/opt/made-up/node/bin';
  const base = { HOME: '/Users/someone', USER: 'owner', LOGNAME: 'owner', LANGUAGE: '', SHELL: '/bin/zsh', TMPDIR: '/var/made-up/T/', LANG: 'en_GB.UTF-8', LC_ALL: 'en_GB.UTF-8',
    LC_CTYPE: 'UTF-8', TZ: 'Europe/London', PATH: '/usr/local/bin:/usr/bin:/bin', JAVA_HOME: '/Library/made-up/java', GOPATH: '/Users/someone/go', WK_HOME: '/Users/someone/.wk',
    WK_NODE: '/opt/made-up/node/bin/node', EMPTY_ONE: '', ...MADE_UP(dir), NODE_OPTIONS: '--require /made-up/x.js', DYLD_INSERT_LIBRARIES: '/made-up/x.dylib', LD_PRELOAD: '/made-up/x.so',
    ZDOTDIR: '/made-up/z', ENV: '/made-up/env', PYTHONSTARTUP: '/made-up/s.py', RUBYOPT: '-rmade-up', PERL5OPT: '-Mmade-up', MAKEFLAGS: '--eval=made-up', GIT_ASKPASS: '/made-up/ask',
    GIT_SSH_COMMAND: 'made-up-ssh', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'made-up-session', CLAUDE_CONFIG_DIR: '/made-up/claude', WK_CLAUDE_BIN: '/made-up/claude',
    WK_ENGINE: '1', WK_CLAUDE_MODEL: 'made-up-model', WK_POLICY_SHA256: 'made-up-pin', LC_made: 'made-up-lc', 'LC_X-Y': 'made-up-lc2' };
  const e = wkc.doneTestEnv('20261207-120000-export-button', base, nodeDir);
  assert.deepEqual(Object.keys(e).sort(), ['GOPATH', 'HOME', 'JAVA_HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'LOGNAME', 'PATH', 'REPROMPT_INTERNAL_CALL', 'SHELL', 'TMPDIR', 'TZ', 'USER',
    'WK_CLAUDE_JOB', 'WK_GRAPHIFY_DEFAULT', 'WK_HOME', 'WK_NODE']);
  assert.deepEqual(Object.keys(e).filter(k => wkc.LOGIN_NAME.test(k)), [], 'no name that reads as a login or key');
  assert.deepEqual(Object.entries(e).filter(([, v]) => String(v).includes('made-up-')).map(([k]) => k), [], 'no made-up login value under any name');
  assert.equal(e.PATH, `${nodeDir}:/usr/local/bin:/usr/bin:/bin`, 'the node that runs Watchkeeper comes first');
  // the job's markers: nothing a done-test starts can start Claude again, and Re-Prompt and Graphify stay out of it
  assert.equal(e.WK_CLAUDE_JOB, '20261207-120000-export-button'); assert.equal(e.WK_GRAPHIFY_DEFAULT, '0'); assert.equal(e.REPROMPT_INTERNAL_CALL, '1');
  // nothing to build from: still a path and the markers, and nothing else
  assert.deepEqual(wkc.doneTestEnv('', {}, nodeDir), { PATH: `${nodeDir}:/usr/bin:/bin`, WK_CLAUDE_JOB: '1', WK_GRAPHIFY_DEFAULT: '0', REPROMPT_INTERNAL_CALL: '1' });
  // from this process's real environment: only names on the list (names alone are compared, never a value)
  const real = wkc.doneTestEnv('20261207-120000-export-button');
  assert.deepEqual(Object.keys(real).filter(k => !allowed(k)), []);
  assert.deepEqual(Object.keys(real).filter(k => wkc.LOGIN_NAME.test(k)), []);
  // what the name check reads as a login
  for (const k of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'GH_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'SSH_AUTH_SOCK', 'NPM_CONFIG_USERCONFIG', 'MY_PASSWORD', 'DB_PASSPHRASE',
    'SESSION_COOKIE', 'GOOGLE_APPLICATION_CREDENTIALS', 'STRIPE_SECRET_KEY', 'CF_API_EMAIL', 'api_key', 'Auth']) assert.ok(wkc.LOGIN_NAME.test(k), k);
  for (const k of ALLOWED) assert.ok(!wkc.LOGIN_NAME.test(k), `${k} is on the list and reads as no login`);
});

test('a job: Claude\'s own call keeps the plan\'s login; the done-test that runs after it gets no login, key or made-up value at all', () => {
  const s = sandbox();
  s.brief(); s.script();
  s.board(ORDER('o1', s.proj));
  const r = run(s, eng('o1'), { ...ENGINE, ...MADE_UP(s.base) });
  assert.equal(r.status, 5, r.stdout + r.stderr);
  const id = r.stdout.split('\n')[0];
  const w = run(s, ['wait', id, '--wait', '1']);
  assert.equal(w.status, 0, w.stdout + w.stderr);
  assert.match(w.stdout, /The order's done-test passed\./);
  assert.deepEqual(s.meta(id).doneTest, { cmd: 'node check.mjs', code: 0 });
  // Claude's call: the plan's login is there (a job needs it), an API key is not (R2's rule, unchanged)
  const [call] = s.calls();
  assert.ok(call.names.includes('CLAUDE_CODE_OAUTH_TOKEN'), 'Claude keeps its login');
  assert.ok(!call.names.includes('ANTHROPIC_API_KEY'));
  // the done-test: one run, in the project folder, with the short list only
  const seen = lines(s.seen);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].cwd, s.proj);
  assert.deepEqual(seen[0].madeUp, [], 'no made-up login, key or setting reached the done-test under any name');
  assert.deepEqual(seen[0].names.filter(n => !allowed(n)), [], 'only names on the list');
  assert.deepEqual(seen[0].names.filter(n => wkc.LOGIN_NAME.test(n)), []);
  for (const n of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'GH_TOKEN', 'SSH_AUTH_SOCK', 'WK_CLAUDE_BIN', 'WK_ENGINE', 'FAKE_REC', 'NODE_PATH', 'BASH_ENV']) assert.ok(!seen[0].names.includes(n), n);
  for (const n of ['HOME', 'PATH', 'WK_HOME', 'WK_CLAUDE_JOB']) assert.ok(seen[0].names.includes(n), n);
  assert.deepEqual(seen[0].marks, [id, '0', '1'], 'the job\'s markers');
  assert.equal(seen[0].path0, path.dirname(process.execPath));
  // and its log holds the command and the exit code only (the script printed nothing)
  assert.equal(fs.readFileSync(path.join(s.work, id, 'test.log'), 'utf8'), '$ node check.mjs\n(exit 0)\n');
});

// ---------------------------------------------------------------- 2. programs with arguments, no shell
test('testPlan: the words the board\'s check read, step by step; a shell only for what only a shell can read; a refused line gives no plan', () => {
  const steps = cmd => { const p = testPlan(cmd); assert.equal(p.ok, true, cmd); assert.equal(p.shell, undefined, cmd); return p.steps; };
  assert.deepEqual(steps('node check.mjs'), [{ argv: ['node', 'check.mjs'], env: {} }]);
  assert.deepEqual(steps('  npm test  '), [{ argv: ['npm', 'test'], env: {} }]);
  assert.deepEqual(steps('cd panel && CI=1 TERM=dumb node --test "test/a b.test.mjs" 2>&1 && npm test'),
    [{ cd: 'panel' }, { argv: ['node', '--test', 'test/a b.test.mjs'], env: { CI: '1', TERM: 'dumb' } }, { argv: ['npm', 'test'], env: {} }]);
  // quotes group and come off; a glob, a # or a bracket inside quotes is the word's own text
  assert.deepEqual(steps('python3 -m unittest discover -s tests -p \'test_*.py\''), [{ argv: ['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py'], env: {} }]);
  assert.deepEqual(steps('grep -q "a # (b) [c]" notes.txt'), [{ argv: ['grep', '-q', 'a # (b) [c]', 'notes.txt'], env: {} }]);
  assert.deepEqual(steps('grep -q "" notes.txt'), [{ argv: ['grep', '-q', '', 'notes.txt'], env: {} }], 'an empty quoted word is a word');
  assert.deepEqual(steps('[ -f built.txt ]'), [{ argv: ['[', '-f', 'built.txt', ']'], env: {} }], '[ alone is the test command, not a glob');
  assert.deepEqual(steps('scripts/check.sh one'), [{ argv: ['scripts/check.sh', 'one'], env: {} }]);
  assert.deepEqual(steps('lockf -k .browser.lock node --test test/ui.test.mjs'), [{ argv: ['lockf', '-k', '.browser.lock', 'node', '--test', 'test/ui.test.mjs'], env: {} }]);
  // only a shell lists a glob's files, fills in ~, drops a comment or reads a bracket
  const shell = cmd => { const p = testPlan(cmd); assert.equal(p.ok, true, cmd); assert.equal(p.steps, undefined, cmd); assert.equal(p.cmd, cmd); return p.shell; };
  assert.match(shell('node --test test/*.test.mjs'), /^a glob /);
  assert.match(shell('cd panel && node --test test/r?-x.test.js'), /^a glob /);
  assert.match(shell('test -f ~/Projects/app/built.txt'), /^~ is the home folder only to the shell$/);
  assert.match(shell('"CI=1" node check.mjs'), /^a quoted NAME=value is a command name to the shell$/);
  // what the grammar refuses has no plan at all
  for (const cmd of ['node check.mjs; touch x', 'node check.mjs | tee x', 'node check.mjs > x', 'node $(whoami).mjs', 'node `whoami`.mjs', 'node check.mjs & node b.mjs',
    'node -e "1"', 'NODE_OPTIONS=--require=./x.js node check.mjs', 'PATH=. node check.mjs', 'curl example.com', 'git status', 'rm -rf build', 'cd .. && npm test', 'cd /tmp && npm test',
    'node check.mjs "2>&1"', 'env node check.mjs', 'bash -c "npm test"', '']) {
    const p = testPlan(cmd);
    assert.equal(p.ok, false, cmd); assert.equal(typeof p.why, 'string'); assert.equal(p.steps, undefined); assert.equal(p.shell, undefined);
  }
});

let n = 0;
// one done-test run as the job runs it, in a project folder of its own; { r, log, seen, dir }
async function tryTest(cmd, { files = {}, env = null, timeoutMs = 20000, shouldStop } = {}) {
  const dir = path.join(TOP, `p${++n}`), logFile = path.join(TOP, `p${n}.log`), seenFile = path.join(TOP, `p${n}.seen.jsonl`);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, v] of Object.entries(files)) {
    const f = path.join(dir, name); fs.mkdirSync(path.dirname(f), { recursive: true });
    if (v === 'seen') fs.writeFileSync(f, SEEN(seenFile)); else fs.writeFileSync(f, v.text, { mode: v.mode ?? 0o644 });
  }
  const r = await wkc.runDoneTest(cmd, { cwd: dir, env: env ?? wkc.doneTestEnv('20261207-120000-fn'), logFile, timeoutMs, ...(shouldStop ? { shouldStop } : {}) });
  return { r, dir, log: fs.readFileSync(logFile, 'utf8'), seen: lines(seenFile), mode: fs.statSync(logFile).mode & 0o777 };
}
const PASS = { code: 0, timedOut: false, stopped: null };

test('runDoneTest: each step is a program with its arguments, started by the job itself; cd and a NAME=value setting work as in a shell', async () => {
  // (the grammar refuses $ and ; in quotes too, so no word of a done-test ever needs a shell to be read)
  assert.equal(testPlan('cd sub && node seen.mjs \'it$HOME\'').ok, false);
  assert.equal(testPlan('cd sub && node seen.mjs \'a;b\'').ok, false);
  const line = 'cd sub && NAME=v node seen.mjs one "two words" \'*.md\' && node seen.mjs three 2>&1';
  const t = await tryTest(line, { files: { 'sub/seen.mjs': 'seen', 'sub/a.md': { text: 'a\n' } } });
  assert.deepEqual(t.r, PASS);
  assert.equal(t.seen.length, 2);
  const sub = path.join(t.dir, 'sub');
  assert.deepEqual(t.seen[0].argv, ['one', 'two words', '*.md'], 'the words as the check read them: a quoted glob is not listed');
  assert.equal(t.seen[0].cwd, sub); assert.equal(t.seen[0].NAME, 'v');
  assert.equal(t.seen[0].ppid, process.pid, 'no shell between the job and the program');
  assert.deepEqual(t.seen[1].argv, ['three']);
  assert.equal(t.seen[1].cwd, sub, 'cd holds for the steps after it');
  assert.equal(t.seen[1].NAME, null, 'a setting is its own step\'s only');
  assert.equal(t.seen[1].ppid, process.pid);
  assert.equal(t.log, `$ ${line}\n(exit 0)\n`);
  assert.equal(t.mode, 0o600, 'the log is the owner\'s only');
});

test('runDoneTest: it hands on the environment it is given and nothing of its own', async () => {
  const t = await tryTest('A=1 node seen.mjs', { files: { 'seen.mjs': 'seen' }, env: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, B: '2' } });
  assert.deepEqual(t.r, PASS);
  assert.deepEqual(t.seen[0].names.filter(k => k !== '__CF_USER_TEXT_ENCODING'), ['A', 'B', 'PATH']);
});

test('runDoneTest: && stops at the first step that fails, and its exit code is the done-test\'s', async () => {
  const t = await tryTest('node fail.mjs && node seen.mjs after', { files: { 'seen.mjs': 'seen', 'fail.mjs': { text: 'console.log("checking"); console.error("it is not built"); process.exitCode = 3;\n' } } });
  assert.deepEqual(t.r, { code: 3, timedOut: false, stopped: null });
  assert.deepEqual(t.seen, [], 'the step after it never ran');
  assert.match(t.log, /^\$ node fail\.mjs && node seen\.mjs after\n/);
  assert.match(t.log, /checking\n/); assert.match(t.log, /it is not built\n/, 'both streams are in the log');
  assert.match(t.log, /\(exit 3\)\n$/);
});

test('runDoneTest: a glob goes through /bin/sh, and the log says so; in quotes it is plain text and no shell runs', async () => {
  const files = { 'seen.mjs': 'seen', 'data/a.txt': { text: 'a\n' }, 'data/b.txt': { text: 'b\n' } };
  const t = await tryTest('node seen.mjs data/*.txt', { files });
  assert.deepEqual(t.r, PASS);
  assert.deepEqual(t.seen[0].argv, ['data/a.txt', 'data/b.txt']);
  assert.equal(t.log, '$ node seen.mjs data/*.txt\n(through /bin/sh: a glob (*, ? or [) names files only the shell can list)\n(exit 0)\n');
  // the shell gets the same small environment
  assert.deepEqual(t.seen[0].names.filter(k => !allowed(k) && !['PWD', 'OLDPWD', 'SHLVL', '_'].includes(k)), []);
  const q = await tryTest('node seen.mjs "data/*.txt"', { files });
  assert.deepEqual(q.r, PASS);
  assert.deepEqual(q.seen[0].argv, ['data/*.txt']);
  assert.equal(q.seen[0].ppid, process.pid);
  assert.equal(q.log, '$ node seen.mjs "data/*.txt"\n(exit 0)\n');
});

test('runDoneTest: a script of the project runs by its path, with a #! line or without one; one that may not run, or is missing, fails the test', async () => {
  const files = { 'scripts/check': { text: 'echo "plain $1" > ran.txt\n', mode: 0o755 }, 'scripts/bang.sh': { text: '#!/bin/sh\necho "bang $1" > bang.txt\n', mode: 0o755 },
    'scripts/locked.sh': { text: '#!/bin/sh\necho no > locked.txt\n', mode: 0o644 } };
  const t = await tryTest('scripts/check hello && scripts/bang.sh there', { files });
  assert.deepEqual(t.r, PASS, t.log);
  assert.equal(fs.readFileSync(path.join(t.dir, 'ran.txt'), 'utf8'), 'plain hello\n');
  assert.equal(fs.readFileSync(path.join(t.dir, 'bang.txt'), 'utf8'), 'bang there\n');
  assert.equal(t.log, '$ scripts/check hello && scripts/bang.sh there\n(exit 0)\n');
  const locked = await tryTest('scripts/locked.sh', { files });
  assert.equal(locked.r.code, 126, locked.log);
  assert.ok(!fs.existsSync(path.join(locked.dir, 'locked.txt')));
  assert.match(locked.log, /^\$ scripts\/locked\.sh\nscripts\/locked\.sh: .*EACCES.*\n\(exit 126\)\n$/);
  const missing = await tryTest('tools/nope && scripts/check after', { files });
  assert.equal(missing.r.code, 127, missing.log);
  assert.equal(missing.log, '$ tools/nope && scripts/check after\ntools/nope: command not found\n(exit 127)\n');
  assert.ok(!fs.existsSync(path.join(missing.dir, 'ran.txt')));
});

test('runDoneTest: a cd to a folder that is not there fails; a line the grammar refuses is never run', async () => {
  const t = await tryTest('cd nowhere && node seen.mjs x', { files: { 'seen.mjs': 'seen' } });
  assert.deepEqual(t.r, { code: 1, timedOut: false, stopped: null });
  assert.deepEqual(t.seen, []);
  assert.equal(t.log, '$ cd nowhere && node seen.mjs x\ncd: nowhere: no such folder\n(exit 1)\n');
  for (const cmd of ['node seen.mjs x; node seen.mjs y', 'node seen.mjs $(id)', 'node seen.mjs > out.txt', 'NODE_OPTIONS=--import=./seen.mjs node seen.mjs', 'sh -c "node seen.mjs"']) {
    const bad = await tryTest(cmd, { files: { 'seen.mjs': 'seen' } });
    assert.deepEqual(bad.r, { code: 126, timedOut: false, stopped: null }, cmd);
    assert.deepEqual(bad.seen, [], cmd);
    assert.ok(bad.log.startsWith(`$ ${cmd}\nnot run: the done-test is refused: `), bad.log);
    assert.ok(bad.log.endsWith('\n(exit 126)\n'));
    assert.deepEqual(fs.readdirSync(bad.dir), ['seen.mjs'], 'nothing was made');
  }
});

test('runDoneTest: the time limit and a stop end the whole of it, every step', async () => {
  const slow = { 'slow.mjs': { text: 'import fs from "node:fs"; fs.writeFileSync("pid.txt", String(process.pid)); setTimeout(() => {}, 120000);\n' }, 'seen.mjs': 'seen' };
  const t0 = Date.now();
  const t = await tryTest('node slow.mjs && node seen.mjs after', { files: slow, timeoutMs: 3000 });
  assert.deepEqual(t.r, { code: 124, timedOut: true, stopped: null });
  assert.ok(Date.now() - t0 < 15000);
  assert.deepEqual(t.seen, [], 'no step starts after the limit');
  assert.ok(!alive(Number(fs.readFileSync(path.join(t.dir, 'pid.txt'), 'utf8'))), 'the program is ended');
  assert.match(t.log, /\(exit 124\)\n$/);
  // a stop (the Stop switch, wk-claude stop) while it runs
  let seenPid = null;
  const dir = path.join(TOP, `p${n + 1}`);
  const s = await tryTest('node slow.mjs && node seen.mjs after', { files: slow, shouldStop: () => { try { seenPid = Number(fs.readFileSync(path.join(dir, 'pid.txt'), 'utf8')); } catch { return null; } return 'the owner stopped it'; } });
  assert.equal(s.r.stopped, 'the owner stopped it'); assert.equal(s.r.timedOut, false); assert.notEqual(s.r.code, 0);
  assert.deepEqual(s.seen, []);
  assert.ok(seenPid > 0 && !alive(seenPid));
});

// ---------------------------------------------------------------- 3. whose done-test runs
test('engineOrder: only a done-test given or confirmed on the board (testBy "board") starts a job, whatever lane the row says', () => {
  const s = sandbox();
  const g = gates({ allowMismatch: true });
  const rows = [ORDER('o1', s.proj), ORDER('o2', s.proj, { testBy: 'source' }), ORDER('o3', s.proj, { testBy: 'gemini' }), ORDER('o4', s.proj, { testBy: 'job' }),
    ORDER('o5', s.proj, { testBy: null }), ORDER('o6', s.proj, { testBy: 'Board' }), ORDER('o7', s.proj, { testBy: true }), ORDER('o8', s.proj, { lane: 'working', testBy: 'source' }),
    ORDER('o9', s.proj, { doneTest: { cmd: 'node check.mjs; touch x' } }), ORDER('o10', s.proj, { doneTest: { cmd: 'node -e "1"' } })];
  delete rows[4].testBy;
  s.board(...rows);
  assert.deepEqual(wkc.engineOrder('o1', s.proj, g, s.boardFile), { order: rows[0], test: 'node check.mjs' });
  for (const id of ['o2', 'o3', 'o4', 'o5', 'o6', 'o7', 'o8']) {
    assert.equal(wkc.engineOrder(id, s.proj, g, s.boardFile).why,
      `the done-test of order ${id} was not given or confirmed by the owner or a Claude tab (wk-board test ${id} --ok); the week engine runs no other`);
  }
  // and the board's own grammar is asked too: the words that will run
  assert.match(wkc.engineOrder('o9', s.proj, g, s.boardFile).why, /^the done-test of order o9 is refused by the board's rules \(one command, or commands joined with &&/);
  assert.match(wkc.engineOrder('o10', s.proj, g, s.boardFile).why, /^the done-test of order o10 is refused by the board's rules \(node takes long options only here/);
});

test('wk-claude run --from engine: the week engine\'s own form (WK_ENGINE=1, never inside a job), and only for a done-test the board vouches for; nothing is made', () => {
  const s = sandbox();
  s.brief(); s.script();
  s.board(ORDER('o1', s.proj), ORDER('o2', s.proj, { testBy: 'source' }), ORDER('o3', s.proj, { testBy: 'gemini' }), ORDER('o4', s.proj, { testBy: 'job' }));
  const own = /wk-claude: --from engine is the week engine's own form \(wk engine starts the board's orders\); no job started\.\n$/;
  for (const extra of [{}, { WK_ENGINE: '' }, { WK_ENGINE: '0' }, { WK_ENGINE: 'antigravity' }, { WK_ENGINE: 'true' }]) {
    const r = run(s, eng('o1'), extra);
    assert.equal(r.status, 2, JSON.stringify(extra) + r.stdout + r.stderr);
    assert.match(r.stderr, own);
  }
  // inside a Claude job: no job at all, with the engine's mark or without it
  for (const extra of [{ WK_ENGINE: '1', WK_CLAUDE_JOB: '20261207-120000-export-button' }, { WK_CLAUDE_JOB: '1' }]) {
    const r = run(s, eng('o1'), extra);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /wk-claude: a Claude job cannot start another Claude job\./);
  }
  for (const id of ['o2', 'o3', 'o4']) {
    const r = run(s, eng(id), ENGINE);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.ok(r.stderr.includes(`the done-test of order ${id} was not given or confirmed by the owner or a Claude tab (wk-board test ${id} --ok); the week engine runs no other.`), r.stderr);
  }
  assert.deepEqual(s.ids(), [], 'no job folder is made');
  assert.equal(s.calls().length, 0, 'Claude is never called');
  assert.deepEqual(lines(s.seen), [], 'no done-test ran');
});

test('the board is asked again before the done-test runs: a row another hand changed during the job runs nothing', () => {
  const s = sandbox();
  s.brief(); s.script(); s.script('other.mjs');
  s.board(ORDER('o1', s.proj));
  const r = run(s, eng('o1'), { ...ENGINE, FAKE_SLOW_MS: '1500' });
  assert.equal(r.status, 5, r.stdout + r.stderr);
  const id = r.stdout.split('\n')[0];
  // while Claude works, the order's done-test on the board becomes another command (a write into the board file)
  s.board(ORDER('o1', s.proj, { lane: 'working', doneTest: { cmd: 'node other.mjs' } }));
  const w = run(s, ['wait', id, '--wait', '1']);
  assert.equal(w.status, 1, w.stdout + w.stderr);
  const m = s.meta(id);
  assert.equal(m.status, 'failed');
  assert.equal(m.error, 'the order\'s done-test was not run: order o1 has another done-test on the owner\'s board now than the one this job started with');
  assert.deepEqual(m.doneTest, { cmd: 'node check.mjs', code: null }, 'no exit code: it never ran');
  assert.deepEqual(lines(s.seen), [], 'neither command ran');
  assert.ok(!fs.existsSync(path.join(s.work, id, 'test.log')));
  assert.equal(s.calls().length, 1, 'Claude did the work once');
});

test('a hand-made or changed job record runs no done-test: the command must be the board\'s own for that order, confirmed, in this folder', () => {
  const s = sandbox();
  s.brief(); s.script('pwn.mjs'); s.script();
  const other = path.join(s.home, 'Projects', 'other'); fs.mkdirSync(other, { recursive: true });
  s.board(ORDER('o1', s.proj), ORDER('o2', s.proj, { doneTest: { cmd: 'node pwn.mjs' }, testBy: 'source' }), ORDER('o3', s.proj, { doneTest: { cmd: 'node pwn.mjs' }, lane: 'waits' }),
    ORDER('o4', other, { doneTest: { cmd: 'node pwn.mjs' } }), ORDER('o5', s.proj, { doneTest: { cmd: 'node pwn.mjs' }, testBy: 'gemini', lane: 'working' }),
    ORDER('o6', s.proj, { doneTest: { cmd: 'node pwn.mjs' } }));
  let k = 0;
  const record = (order, from = 'engine', cmd = 'node pwn.mjs') => {
    const id = `20261207-0300${String(++k).padStart(2, '0')}-made-by-hand`, d = path.join(s.work, id);
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(d, 'brief.md'), BRIEF);
    fs.writeFileSync(path.join(d, 'meta.json'), JSON.stringify({ id, status: 'queued', from, project: '~/Projects/app', project_real: s.proj, created_at: '2026-12-07T03:00:00.000Z',
      brief_file: '~/.wk/claude-briefs/engine-o1.md', continue_of: null, resume_session: null, preview: 'Build the export button', order, kind: 'task', doneTest: { cmd, code: null } }, null, 2) + '\n');
    return id;
  };
  const cases = [
    ['o99', 'engine', /^the order's done-test was not run: order o99 is not on the owner's board \(~\/\.wk\/board\/orders\.jsonl\)/],
    [null, 'engine', /^the order's done-test was not run: this job names no order on the owner's board$/],
    [null, 'gemini', /^the order's done-test was not run: this job names no order on the owner's board$/],
    ['../o1', 'engine', /^the order's done-test was not run: this job names no order on the owner's board$/],
    ['o1', 'engine', /^the order's done-test was not run: order o1 has another done-test on the owner's board now than the one this job started with$/],
    ['o2', 'engine', /^the order's done-test was not run: the done-test of order o2 was not given or confirmed by the owner or a Claude tab \(wk-board test o2 --ok\)/],
    ['o3', 'engine', /^the order's done-test was not run: order o3 is in "Waits for you" on the owner's board/],
    ['o4', 'engine', /^the order's done-test was not run: order o4 is for ~\/Projects\/other, not ~\/Projects\/app/],
    ['o5', 'gemini', /^the order's done-test was not run: the done-test of order o5 was not given or confirmed by the owner or a Claude tab/],
  ];
  for (const [order, from, re] of cases) {
    const id = record(order, from);
    const r = run(s, ['_job', id]);
    assert.equal(r.status, 1, `${order} ${r.stdout}${r.stderr}`);
    const m = s.meta(id);
    assert.equal(m.status, 'failed', String(order));
    assert.match(m.error, re, String(order));
    assert.deepEqual(m.doneTest, { cmd: 'node pwn.mjs', code: null }, 'no exit code: it never ran');
    assert.ok(!fs.existsSync(path.join(s.work, id, 'test.log')), String(order));
  }
  assert.deepEqual(lines(s.seen), [], 'no command of a hand-made record ran');
  // the board's own order, confirmed, the same command, this folder: that one runs, started by the job itself (no shell)
  const id = record('o6');
  const r = run(s, ['_job', id]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(s.meta(id).doneTest, { cmd: 'node pwn.mjs', code: 0 });
  const seen = lines(s.seen);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].ppid, r.pid, 'the job runner is the program\'s parent');
  assert.deepEqual(seen[0].marks, [id, '0', '1']);
});
