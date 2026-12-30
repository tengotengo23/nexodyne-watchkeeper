// P2-305 R2: wk-claude takes orders from Watchkeeper's week engine (--from engine --order <id>). The order and its done-test
// come only from the owner's board (a board file in the temp WK_HOME, in board-lib's row shape; P2-305 R2 review, must-fix 1).
// A fake `claude` records every call and plays Claude Code's stream-json. HOME, WK_HOME and WK_LEDGER point into temp
// folders, so the real ~/.wk, Stop switch, board and ledger are never touched and no model is called.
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

const TOP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r2-eng-top-'))); bases.push(TOP);
process.env.HOME = path.join(TOP, 'home');
process.env.WK_HOME = path.join(TOP, 'home', '.wk');
process.env.WK_LEDGER = path.join(TOP, 'home', '.wk', 'ledger.jsonl');
fs.mkdirSync(process.env.WK_HOME, { recursive: true });
const wkc = await import(pathToFileURL(BIN).href);
const { gates } = await import(pathToFileURL(path.join(ROOT, 'bin', 'lib.mjs')).href);

const FAKE = `#!/usr/bin/env node
import fs from 'node:fs'; import path from 'node:path';
const rec = process.env.FAKE_REC, argv = process.argv.slice(2), input = fs.readFileSync(0, 'utf8'), t0 = Date.now();
const at = k => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
const model = at('--model'), sid = at('--resume') || 'sess-' + process.pid;
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(CLAUDE|ANTHROPIC|WK_|REPROMPT|PATH$)/.test(k)));
const file = path.join(rec, t0 + '-' + process.pid + '.json');
const note = extra => fs.writeFileSync(file, JSON.stringify({ argv, input, cwd: process.cwd(), env, pid: process.pid, model, t0, ...extra }));
note({});
const out = o => process.stdout.write(JSON.stringify(o) + '\\n');
const end = code => { note({ t1: Date.now(), code }); process.exitCode = code; };
out({ type: 'system', subtype: 'init', session_id: sid, model });
if (process.env.FAKE_MODE === 'crash') { process.stderr.write('boom\\n'); end(1); }
else {
  const finish = () => {
    if (process.env.FAKE_TOUCH) fs.writeFileSync(path.join(process.cwd(), process.env.FAKE_TOUCH), 'made by the fake\\n');
    out({ type: 'assistant', parent_tool_use_id: null, message: { model, content: [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: path.join(process.cwd(), 'src', 'a.js') } }] } });
    out({ type: 'result', subtype: 'success', is_error: false, result: 'Done: the order is built.\\nChecks: 3/3 tests pass.', session_id: sid, num_turns: 4, total_cost_usd: 0.42,
      usage: { input_tokens: 10, cache_read_input_tokens: 200, cache_creation_input_tokens: 30, output_tokens: 40 },
      modelUsage: { [model]: { costUSD: 0.3, inputTokens: 10, outputTokens: 40 }, 'claude-sonnet-5-5': { costUSD: 0.12, inputTokens: 5, outputTokens: 7 } } });
    end(0);
  };
  const slow = Number(process.env.FAKE_SLOW_MS || 0);
  if (slow) setTimeout(finish, slow); else finish();
}
`;

const BRIEF = `# Goal
Build the export button on the reports page, as the order on the owner's board says.

## Where
~/Projects/app, src/reports.js

## Done when
The button saves the report as CSV and the done-test passes.
`;

function sandbox(name = 'app') {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r2-eng-'))); bases.push(base);
  const home = path.join(base, 'home'), wk = path.join(home, '.wk'), proj = path.join(home, 'Projects', name), rec = path.join(base, 'calls');
  for (const d of [wk, proj, rec]) fs.mkdirSync(d, { recursive: true });
  const fake = path.join(base, 'fake-claude.mjs'); fs.writeFileSync(fake, FAKE, { mode: 0o755 });
  const env = { ...process.env, HOME: home, WK_HOME: wk, WK_LEDGER: path.join(wk, 'ledger.jsonl'), WK_CLAUDE_BIN: fake, FAKE_REC: rec,
    WK_CLAUDE_POLL_MS: '40', WK_CLAUDE_RETRY_MS: '60', WK_CLAUDE_TIMEOUT_MIN: '2', WK_NODE: process.execPath,
    // a parent Claude session and an API key: none of it may reach the job
    CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CODE_SESSION_ID: 'parent-session', ANTHROPIC_API_KEY: 'test-not-a-key', CLAUDE_PROJECT_DIR: base };
  for (const k of ['WK_CLAUDE_JOB', 'WK_CLAUDE_MODEL', 'WK_CLAUDE_EFFORT', 'WK_CLAUDE_DAILY_MAX', 'WK_CLAUDE_TELL_MIN', 'WK_CLAUDE_MINUTE_MS', 'WK_CLAUDE_TEST_MIN',
    'WK_LANE', 'REPROMPT_INTERNAL_CALL', 'WK_GRAPHIFY_DEFAULT', 'CLAUDE_PLUGIN_ROOT', 'WK_QUARANTINE', 'FAKE_MODE', 'FAKE_SLOW_MS', 'FAKE_TOUCH']) delete env[k];
  const s = { base, home, wk, proj, rec, env, work: path.join(wk, 'claude-work'), ledger: path.join(wk, 'ledger.jsonl') };
  s.calls = () => fs.readdirSync(rec).filter(f => f.endsWith('.json')).sort((a, b) => Number(a.split('-')[0]) - Number(b.split('-')[0]))
    .map(f => JSON.parse(fs.readFileSync(path.join(rec, f), 'utf8')));
  s.brief = (text = BRIEF, file = 'engine-o1.md') => { const d = path.join(wk, 'claude-briefs'); fs.mkdirSync(d, { recursive: true }); const p = path.join(d, file); fs.writeFileSync(p, text); return p; };
  // the owner's board: orders.jsonl in the temp WK_HOME, one row per order
  s.boardFile = path.join(wk, 'board', 'orders.jsonl');
  s.board = (...rows) => { fs.mkdirSync(path.dirname(s.boardFile), { recursive: true }); fs.writeFileSync(s.boardFile, rows.map(o => JSON.stringify(o)).join('\n') + '\n'); };
  s.ids = () => { try { return fs.readdirSync(s.work).filter(x => /^\d{8}-\d{6}-/.test(x)).sort(); } catch { return []; } };
  s.meta = id => JSON.parse(fs.readFileSync(path.join(s.work, id, 'meta.json'), 'utf8'));
  s.rows = () => { try { return fs.readFileSync(s.ledger, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
  return s;
}
// an order on the owner's board, in board-lib's row shape (P2-305 R4): Ready, for Claude, with a done-test a script can run,
// given on the board by the owner (testBy 'board', as wk-board add --test writes it)
const ORDER = (id, project, more = {}) => ({ id, project, projectKey: path.basename(project), projectName: path.basename(project), folder: null,
  area: 'other', areas: ['other'], title: 'Build the export button on the reports page', text: '', doneTest: { cmd: 'test -f built.txt' }, testBy: 'board',
  size: 'S', kind: 'code', geminiFit: false, worker: 'claude', lane: 'ready', derived: false, tries: 0, cause: null, next: null, proof: null, lastFail: null,
  source: 'add', from: 'owner', job: null, jobs: [], createdAt: '2026-12-07T00:00:00.000Z', updatedAt: '2026-12-07T00:00:00.000Z', ...more });
const run = (s, args, extra = {}) => spawnSync(process.execPath, [BIN, ...args], { cwd: s.proj, env: { ...s.env, ...extra }, encoding: 'utf8', timeout: 90000 });
// the engine's own call: it marks itself with WK_ENGINE=1, and wk-claude takes --from engine from no one else
const ENGINE = { WK_ENGINE: '1' };
const order = (s, id, more = [], extra = {}) => run(s, ['run', '--from', 'engine', '--order', id, '--wait', '0', '--project', '~/Projects/app', '--file', `~/.wk/claude-briefs/engine-${id}.md`, ...more], { ...ENGINE, ...extra });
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

test('an engine order: the id on the first line at once; the job records order, kind, writer, done-test, cost and cost per model; so does its ledger row', () => {
  const s = sandbox();
  s.brief(BRIEF, 'engine-o1.md');
  s.board(ORDER('o1', s.proj));   // the done-test comes from the order on the board
  const r = order(s, 'o1', [], { FAKE_TOUCH: 'built.txt' });
  assert.equal(r.status, 5, r.stdout + r.stderr);
  const lines = r.stdout.trim().split('\n');
  const id = lines[0];
  assert.match(id, wkc.ID_RE, 'the first line is the bare job id');
  assert.match(lines[1], new RegExp(`^Claude job ${id} started in ~/Projects/app`));
  assert.deepEqual(s.ids(), [id]);
  const w = run(s, ['wait', id, '--wait', '1']);
  assert.equal(w.status, 0, w.stdout + w.stderr);
  assert.match(w.stdout, /The order's done-test passed\./);
  const m = s.meta(id);
  assert.equal(m.status, 'done');
  assert.equal(m.from, 'engine'); assert.equal(m.order, 'o1'); assert.equal(m.kind, 'task');
  assert.deepEqual(m.doneTest, { cmd: 'test -f built.txt', code: 0 });
  assert.equal(m.costUsd, 0.42); assert.equal(m.cost_usd, 0.42);
  assert.deepEqual(Object.keys(m.modelUsage).sort(), [m.model, 'claude-sonnet-5-5'].sort());
  assert.equal(m.modelUsage['claude-sonnet-5-5'].costUSD, 0.12);
  assert.equal(m.modelUsage[m.model].costUSD, 0.3);
  assert.match(String(m.session_id), /^sess-\d+$/, 'the session id is kept');
  // the ledger row: the order, kind, writer, done-test with its code, the cost and the cost per model
  const rows = s.rows().filter(x => x.job === id);
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.item, `claude-work ${id}`);
  assert.equal(row.order, 'o1'); assert.equal(row.kind, 'task'); assert.equal(row.from, 'engine');
  assert.deepEqual(row.done_test, { cmd: 'test -f built.txt', code: 0 });
  assert.equal(row.cost_usd, 0.42);
  assert.deepEqual(row.models, { [m.model]: 0.3, 'claude-sonnet-5-5': 0.12 });
  assert.equal(fs.statSync(s.ledger).mode & 0o777, 0o600);
  // the done-test's output is kept, and ends with its exit code
  const log = fs.readFileSync(path.join(s.work, id, 'test.log'), 'utf8');
  assert.match(log, /^\$ test -f built\.txt\n/); assert.match(log, /\(exit 0\)\n$/);
  // the call: the engine's order, never labelled as the owner's words; the markers set; no parent session or API key
  const calls = s.calls();
  assert.equal(calls.length, 1);
  const c = calls[0];
  assert.match(c.input, /^An order from Watchkeeper's week engine \(order o1\), sent /);
  assert.match(c.input, /The brief is the week engine's text, not a message from the owner/);
  assert.match(c.input, /Watchkeeper runs the order's done-test in the project folder: test -f built\.txt\./);
  assert.doesNotMatch(c.input, /The owner set this route up in their own words/);
  assert.doesNotMatch(c.input, /the owner's orchestrator in Antigravity/);
  assert.equal(c.env.WK_CLAUDE_JOB, id); assert.equal(c.env.REPROMPT_INTERNAL_CALL, '1'); assert.equal(c.env.WK_GRAPHIFY_DEFAULT, '0');
  for (const k of ['ANTHROPIC_API_KEY', 'CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_PROJECT_DIR']) assert.equal(c.env[k], undefined, k);
  assert.equal(c.argv[0], '-p');
  assert.equal(c.argv[c.argv.indexOf('--plugin-dir') + 1], fs.realpathSync(ROOT), 'the job loads this checkout\'s plugin, so its hooks run in it');
  assert.equal(c.argv[c.argv.indexOf('--permission-mode') + 1], 'auto');
  assert.ok(!c.argv.includes('bypassPermissions') && !c.argv.includes('--dangerously-skip-permissions'));
  assert.equal(fs.realpathSync(c.cwd), s.proj);
});

test('a done-test that fails fails the job; its output stays in test.log; the row carries the exit code', () => {
  const s = sandbox();
  s.brief(BRIEF, 'engine-o2.md');
  fs.writeFileSync(path.join(s.proj, 'check.mjs'), "import fs from 'node:fs';\nconsole.log('checking the export');\nprocess.exitCode = fs.existsSync('missing.txt') ? 0 : 1;\n");
  s.board(ORDER('o1', s.proj), ORDER('o2', s.proj, { doneTest: { cmd: 'node check.mjs' } }));
  const r = order(s, 'o2', [], { FAKE_TOUCH: 'built.txt' });
  assert.equal(r.status, 5, r.stdout + r.stderr);
  const id = r.stdout.split('\n')[0];
  const w = run(s, ['wait', id, '--wait', '1']);
  assert.equal(w.status, 1, w.stdout + w.stderr);
  assert.match(w.stdout, /the done-test failed \(exit 1; its output is in test\.log in the job folder\): node check\.mjs/);
  const m = s.meta(id);
  assert.equal(m.status, 'failed');
  assert.deepEqual(m.doneTest, { cmd: 'node check.mjs', code: 1 });
  assert.equal(m.test_pid, undefined);
  const log = path.join(s.work, id, 'test.log');
  assert.equal(fs.statSync(log).mode & 0o777, 0o600);
  assert.match(fs.readFileSync(log, 'utf8'), /^\$ node check\.mjs\nchecking the export\n\(exit 1\)\n$/);
  const [row] = s.rows().filter(x => x.job === id);
  assert.deepEqual(row.done_test, { cmd: 'node check.mjs', code: 1 });
  assert.equal(row.order, 'o2'); assert.equal(row.cost_usd, 0.42);
  // Gemini's brief without a done-test: no order fields, and the row says so
  s.brief(BRIEF, 'plain.md');
  const g = run(s, ['run', '--file', '~/.wk/claude-briefs/plain.md', '--project', '~/Projects/app', '--wait', '1']);
  assert.equal(g.status, 0, g.stdout + g.stderr);
  const gid = s.ids().find(x => x !== id);
  const gm = s.meta(gid);
  assert.equal(gm.from, 'gemini'); assert.equal(gm.order, null); assert.equal(gm.doneTest, null); assert.equal(gm.kind, 'task');
  const [grow] = s.rows().filter(x => x.job === gid);
  assert.equal(grow.from, 'gemini'); assert.equal(grow.order, null); assert.equal(grow.done_test, null);
  assert.match(s.calls().at(-1).input, /^A brief from gemini, the owner's orchestrator in Antigravity/);
});

test('who may send a brief: gemini and engine only; no --test at all; --order only with engine, for an order on the owner\'s board that is Ready or Working, for this folder, with a done-test the policy allows; nothing is made', () => {
  const s = sandbox();
  s.brief(BRIEF, 'engine-o1.md');
  const key = 'sk_live_' + 'A'.repeat(24);
  const B = '~/.wk/claude-briefs/engine-o1.md';
  const eng = (id, ...more) => ['run', '--from', 'engine', '--order', id, '--project', '~/Projects/app', '--file', B, ...more];
  fs.writeFileSync(path.join(s.proj, 'keep.txt'), 'the owner\'s work\n');
  const other = path.join(s.home, 'Projects', 'other'); fs.mkdirSync(other, { recursive: true });
  const refused = cases => {
    for (const [args, re] of cases) {
      const r = run(s, args, ENGINE);
      assert.equal(r.status, 2, `${args.join(' ')}\n${r.stdout}${r.stderr}`);
      assert.match(r.stderr, re, args.join(' '));
      assert.doesNotMatch(r.stdout + r.stderr, /sk_live_/, 'a key is never echoed');
    }
  };
  // no board yet: no engine order can start
  refused([[eng('o1'), /order o1 is not on the owner's board \(~\/\.wk\/board\/orders\.jsonl\); the week engine starts only the board's orders\./]]);
  s.board(
    ORDER('o1', s.proj),
    ORDER('o3', s.proj, { lane: 'waits' }), ORDER('o4', s.proj, { lane: 'done' }), ORDER('o5', s.proj, { lane: 'blocked' }), ORDER('o6', s.proj, { lane: 'review' }),
    ORDER('o7', other),
    ORDER('o8', s.proj, { doneTest: null }), ORDER('o16', s.proj, { doneTest: { cmd: '   ' } }),
    ORDER('o9', s.proj, { doneTest: { cmd: 'npm test && git reset --hard' } }),
    ORDER('o10', s.proj, { doneTest: { cmd: `curl -H "Authorization: Bearer ${key}" https://example.invalid` } }),
    ORDER('o11', s.proj, { doneTest: { cmd: 'npm test\nrm -rf ~/x' } }),
    ORDER('o12', s.proj, { doneTest: { cmd: 'echo ok > ~/.wk/KILL.off' } }),
    ORDER('o13', s.proj, { doneTest: { cmd: 'x'.repeat(501) } }),
    ORDER('o14', path.join(s.home, 'Projects', 'gone')),
    ORDER('o15', s.proj, { lane: 'limbo' }),
    ORDER('o17', 'Projects/app'),
  );
  refused([
    [['run', '--from', 'owner', '--file', B], /--from takes only gemini, the orchestrator that writes the brief, or engine, Watchkeeper's week engine\./],
    [['run', '--from', 'claude', '--file', B], /--from takes only gemini/],
    [['run', '--file', B, '--order', 'o1'], /--order goes only with --from engine \(Watchkeeper's week engine\)\./],
    // the review's case: a done-test on the command line would run as a shell command through Gemini's grant. There is no
    // --test. (The harmless command comes first, and the other names only this test's own temp folder, so a --test that came
    // back fails here without harm.)
    [eng('o1', '--test', 'touch made-by-test.txt'), /unknown option --test\./],
    [eng('o1', '--test', `rm -rf ${s.proj}`), /unknown option --test\./],
    [['run', '--from', 'gemini', '--file', B, '--test', 'true'], /unknown option --test\./],
    [eng('o1', '--test=true'), /unknown option --test=true\./],
    [['run', '--from', 'engine', '--file', B], /--from engine takes the order's id with --order \(or a queued task's id with --task\)\./],
    [eng('a/b'), /--order takes the id of an order on the owner's board \(o and a number, such as o12\)\./],
    [eng('o' + '1'.repeat(8)), /--order takes the id of an order on the owner's board/],
    [eng('.hidden'), /--order takes the id of an order on the owner's board/],
    [eng('o-1'), /--order takes the id of an order on the owner's board/],
    [eng('o0'), /--order takes the id of an order on the owner's board/],
    [eng('o01'), /--order takes the id of an order on the owner's board/],
    [['run', '--from', 'engine', '--order', 'o1', '--order', 'o3', '--file', B], /--order is given twice/],
    // the board decides: the order must be there, Ready or Working, for this folder, with a done-test the policy allows
    [eng('o99'), /order o99 is not on the owner's board \(~\/\.wk\/board\/orders\.jsonl\)/],
    [eng('o15'), /order o15 is not on the owner's board/],
    [eng('o3'), /order o3 is in "Waits for you" on the owner's board; the week engine starts only an order that is Ready or Working\./],
    [eng('o4'), /order o4 is in "Done" on the owner's board/],
    [eng('o5'), /order o5 is in "Blocked" on the owner's board/],
    [eng('o6'), /order o6 is in "In review" on the owner's board/],
    [eng('o7'), /order o7 is for ~\/Projects\/other, not ~\/Projects\/app; give the order's own project folder with --project\./],
    [eng('o14'), /order o14 is for ~\/Projects\/gone, which is missing\./],
    [eng('o17'), /order o17 names no project folder on the owner's board\./],
    [eng('o8'), /order o8 has no done-test; the week engine starts only an order whose done-test a script can run\./],
    [eng('o16'), /order o16 has no done-test/],
    [eng('o9'), /the done-test of order o9 is a command Watchkeeper's policy refuses\./],
    [eng('o10'), /the done-test of order o10 looks like it holds a key or token\./],
    [eng('o11'), /the done-test of order o11 takes a command on one line\./],
    [eng('o12'), /the done-test of order o12 is a command Watchkeeper's policy refuses \(it names the policy files\)\./],
    [eng('o13'), /the done-test of order o13 takes a command of at most 500 characters\./],
  ]);
  // a board folder that is a link (into a worktree, say, which Gemini's file tool writes) is no board
  const wt = path.join(s.wk, 'worktrees', 'w1'); fs.mkdirSync(wt, { recursive: true });
  fs.writeFileSync(path.join(wt, 'orders.jsonl'), JSON.stringify(ORDER('o1', s.proj)) + '\n');
  fs.renameSync(path.join(s.wk, 'board'), path.join(s.base, 'board-was')); fs.symlinkSync(wt, path.join(s.wk, 'board'));
  refused([[eng('o1'), /order o1 is not on the owner's board/]]);
  assert.deepEqual(s.ids(), [], 'no job folder is made');
  assert.equal(s.calls().length, 0, 'Claude is never called');
  assert.equal(fs.readFileSync(path.join(s.proj, 'keep.txt'), 'utf8'), 'the owner\'s work\n', 'the project is untouched');
  assert.ok(!fs.existsSync(path.join(s.proj, 'made-by-test.txt')), 'no command from the command line ran');
  // the board reader: the board's rows only (an o id, a lane the board has); a broken line is skipped; a link, a folder or a
  // missing file is no board
  const g = gates({ allowMismatch: true });
  const dir = path.join(s.base, 'b'), f = path.join(dir, 'orders.jsonl'); fs.mkdirSync(dir);
  fs.writeFileSync(f, [JSON.stringify(ORDER('o1', s.proj)), '{ not json', JSON.stringify({ id: 'x1', lane: 'ready', project: s.proj, doneTest: { cmd: 'true' } }),
    '', JSON.stringify(ORDER('o2', s.proj, { lane: 'working', doneTest: 'npm test' }))].join('\n') + '\n');
  assert.equal(wkc.boardOrder('o2', f).id, 'o2', 'the rows after a broken line still count');
  assert.equal(wkc.boardOrder('x1', f), null, 'an id the board never gives');
  assert.equal(wkc.boardOrder('o3', f), null);
  assert.equal(wkc.boardOrder('o1', path.join(dir, 'none.jsonl')), null, 'no board');
  const link = path.join(dir, 'link.jsonl'); fs.symlinkSync(f, link);
  assert.equal(wkc.boardOrder('o1', link), null, 'a board that is a link is no board');
  const ldir = path.join(s.base, 'b-link'); fs.symlinkSync(dir, ldir);
  assert.equal(wkc.boardOrder('o1', path.join(ldir, 'orders.jsonl')), null, 'a board folder that is a link is no board');
  assert.equal(wkc.boardOrder('o1', dir), null, 'a folder is no board');
  assert.equal(wkc.boardFile(), path.join(process.env.WK_HOME, 'board', 'orders.jsonl'), 'the board is in WK_HOME');
  // an order in Working may start too (the engine retries it), and a done-test given as a plain string counts
  assert.deepEqual(wkc.engineOrder('o2', s.proj, g, f), { order: wkc.boardOrder('o2', f), test: 'npm test' });
  assert.equal(wkc.engineOrder('o1', s.proj, g, f).test, 'test -f built.txt');
  assert.match(wkc.engineOrder('o1', other, g, f).why, /^order o1 is for .+, not .+; give the order's own project folder with --project$/);
  assert.match(wkc.engineOrder('o1', s.proj, null, f).why, /^the done-test of order o1 cannot be checked/);
  // the same checks as functions: what an order's done-test may be
  assert.equal(wkc.doneTestProblem('npm test', g, s.proj), null);
  assert.equal(wkc.doneTestProblem('node --test test/r2-*.test.mjs && node test/run.mjs', g, s.proj), null);
  assert.match(wkc.doneTestProblem('npm test', null, s.proj), /cannot be checked/);
  assert.match(wkc.doneTestProblem('rm -rf ~ ', g, s.proj), /policy refuses/);
});

test('the kind: upkeep for a copy of Watchkeeper (its plugin.json, in the folder or above it), a task for any other project', () => {
  const s = sandbox();
  const own = path.join(s.base, 'own'); fs.mkdirSync(path.join(own, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(own, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'watchkeeper' }));
  const copy = path.join(s.home, 'Developer', 'wk-copy'), sub = path.join(copy, 'bin');
  fs.mkdirSync(path.join(copy, '.claude-plugin'), { recursive: true }); fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(copy, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'watchkeeper', version: '3.11.0' }));
  const other = path.join(s.home, 'Projects', 'other-plugin');
  fs.mkdirSync(path.join(other, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(other, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'something-else' }));
  assert.equal(wkc.jobKind(copy, s.home, own), 'upkeep');
  assert.equal(wkc.jobKind(sub, s.home, own), 'upkeep');
  assert.equal(wkc.jobKind(other, s.home, own), 'task');
  assert.equal(wkc.jobKind(s.proj, s.home, own), 'task');
  // a plugin.json in the home folder or above it does not make every project upkeep
  fs.mkdirSync(path.join(s.home, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(s.home, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'watchkeeper' }));
  assert.equal(wkc.jobKind(s.proj, s.home, own), 'task');
  // through the command: an engine order on the copy is upkeep, on the meta and the ledger row
  // (the order names its folder with ~, as the owner may write it)
  s.brief(BRIEF, 'engine-o21.md');
  s.board(ORDER('o21', '~/Developer/wk-copy', { doneTest: { cmd: 'test -d bin' } }));   // a command the board's grammar admits (it refuses the word claude, in a path too)
  const r = run(s, ['run', '--from', 'engine', '--order', 'o21', '--wait', '1', '--project', '~/Developer/wk-copy', '--file', '~/.wk/claude-briefs/engine-o21.md'], ENGINE);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const id = r.stdout.split('\n')[0];
  assert.equal(s.meta(id).kind, 'upkeep');
  assert.deepEqual(s.meta(id).doneTest, { cmd: 'test -d bin', code: 0 });
  assert.equal(s.rows().find(x => x.job === id).kind, 'upkeep');
});

test('low memory and the Stop switch still refuse a job, before any folder is made', () => {
  const s = sandbox();
  s.brief(BRIEF, 'engine-o1.md');
  s.board(ORDER('o1', s.proj));
  // orchestration/LOW_RAM in a folder above the project
  const orch = path.join(s.home, 'Projects', 'orchestration'); fs.mkdirSync(orch, { recursive: true });
  fs.writeFileSync(path.join(orch, 'LOW_RAM'), '');
  let r = order(s, 'o1');
  assert.equal(r.status, 4, r.stdout + r.stderr);
  assert.equal(r.stdout.trim(), 'Not started: the Mac is low on memory (LOW_RAM is set: ~/Projects/orchestration/LOW_RAM); no job starts until it clears. Tell the owner in one line; do not do the work yourself.');
  r = run(s, ['run', '--file', '~/.wk/claude-briefs/engine-o1.md', '--project', '~/Projects/app']);   // Gemini's brief too
  assert.equal(r.status, 4, r.stdout + r.stderr);
  fs.rmSync(path.join(orch, 'LOW_RAM'));
  // the orchestration folder that remote.json names (the owner's, for projects outside it)
  const named = path.join(s.home, 'Ops', 'orchestration'); fs.mkdirSync(named, { recursive: true });
  fs.writeFileSync(path.join(s.wk, 'remote.json'), JSON.stringify({ orchestration: '~/Ops/orchestration' }));
  fs.writeFileSync(path.join(named, 'LOW_RAM'), '');
  r = order(s, 'o1');
  assert.equal(r.status, 4, r.stdout + r.stderr);
  assert.match(r.stdout, /LOW_RAM is set: ~\/Ops\/orchestration\/LOW_RAM/);
  assert.equal(wkc.lowRamFile(s.proj, s.home, { orchestration: '~/Ops/orchestration' }), path.join(named, 'LOW_RAM'));
  fs.rmSync(path.join(named, 'LOW_RAM'));
  assert.equal(wkc.lowRamFile(s.proj, s.home, { orchestration: '~/Ops/orchestration' }), null);
  // the Stop switch (in the temp home)
  fs.writeFileSync(path.join(s.wk, 'KILL'), '');
  r = order(s, 'o1');
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /^Not started: the owner has stopped Watchkeeper \(the Stop switch ~\/\.wk\/KILL is on\)/);
  assert.deepEqual(s.ids(), [], 'no job folder is made');
  assert.equal(s.calls().length, 0, 'Claude is never called');
});

test('the done-test is checked again before it runs: one the policy refuses by then is never run, and the job fails', () => {
  const s = sandbox();
  // a job made when the done-test was allowed; by the time Claude has answered, the policy refuses it
  const id = '20261207-030000-recheck', d = path.join(s.work, id);
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  const cmd = 'touch ran.txt; git branch -D nothing-here';
  fs.writeFileSync(path.join(d, 'brief.md'), BRIEF);
  fs.writeFileSync(path.join(d, 'meta.json'), JSON.stringify({ id, status: 'queued', from: 'engine', project: '~/Projects/app', project_real: s.proj,
    created_at: '2026-12-07T03:00:00.000Z', brief_file: '~/.wk/claude-briefs/engine-o1.md', continue_of: null, resume_session: null, preview: 'Build the export button',
    order: 'o1', kind: 'task', doneTest: { cmd, code: null } }, null, 2) + '\n');
  const r = run(s, ['_job', id], { FAKE_TOUCH: 'built.txt' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const m = s.meta(id);
  assert.equal(m.status, 'failed');
  assert.equal(m.error, 'the order\'s done-test was not run: it is a command Watchkeeper\'s policy refuses');
  assert.deepEqual(m.doneTest, { cmd, code: null }, 'no exit code: it never ran');
  assert.ok(!fs.existsSync(path.join(s.proj, 'ran.txt')), 'the done-test never ran');
  assert.ok(!fs.existsSync(path.join(d, 'test.log')));
  assert.equal(s.calls().length, 1, 'Claude did the work once');
  const [row] = s.rows().filter(x => x.job === id);
  assert.deepEqual(row.done_test, { cmd, code: null });
  assert.equal(row.order, 'o1'); assert.equal(row.from, 'engine');
});
