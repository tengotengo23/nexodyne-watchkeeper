// P2-295 fix round A (builder A, the queue program bin/wk-task.mjs). Each block names its finding (A-M1, A-M2, ...).
// Every test builds its own world: a temp HOME and WK_HOME and a temp git repository. Nothing touches the real ~/.wk;
// no model, no network.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.join(here, '..');
const BIN = n => path.join(root, 'bin', n);
const realKill = path.join(os.homedir(), '.wk', 'KILL');
const realKillBefore = fs.existsSync(realKill);
const TASK_ID = /^\d{8}-\d{6}-[a-z0-9-]{1,40}$/;

function pluginRoot(base, over) {
  const pr = path.join(base, 'plugin'); fs.mkdirSync(path.join(pr, 'config'), { recursive: true });
  for (const e of fs.readdirSync(root)) if (e !== 'config') fs.symlinkSync(path.join(root, e), path.join(pr, e));
  for (const e of fs.readdirSync(path.join(root, 'config'))) if (e !== 'gemini.json') fs.symlinkSync(path.join(root, 'config', e), path.join(pr, 'config', e));
  const c = JSON.parse(fs.readFileSync(path.join(root, 'config', 'gemini.json'), 'utf8'));
  fs.writeFileSync(path.join(pr, 'config', 'gemini.json'), JSON.stringify({ ...c, ...over }));
  return pr;
}
function world(config) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wk-fa295-'));
  const home = path.join(base, 'home'), wk = path.join(home, '.wk'), repo = path.join(base, 'repo'), proj = path.join(base, 'proj');
  for (const d of [home, repo, proj]) fs.mkdirSync(d, { recursive: true });
  const gitcfg = path.join(base, 'gitconfig');
  fs.writeFileSync(gitcfg, '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n');
  const env = { ...process.env, HOME: home, WK_HOME: wk, CLAUDE_PROJECT_DIR: proj, GIT_CONFIG_GLOBAL: gitcfg, GIT_CONFIG_NOSYSTEM: '1' };
  for (const k of ['WK_ORCHESTRATION', 'CLAUDE_PLUGIN_ROOT', 'WK_LANE', 'WK_QUARANTINE', 'WK_POLICY_SHA256']) delete env[k];
  if (config) env.CLAUDE_PLUGIN_ROOT = pluginRoot(base, config);
  const g = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', env }).trim();
  const mkRepo = dir => {
    fs.mkdirSync(dir, { recursive: true });
    g(dir, 'init', '-q');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
    fs.mkdirSync(path.join(dir, 'src')); fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'export const x = 1;\n');
    g(dir, 'add', '-A'); g(dir, 'commit', '-q', '-m', 'init');
    return dir;
  };
  mkRepo(repo);
  const task = args => spawnSync(process.execPath, [BIN('wk-task.mjs'), ...args], { cwd: proj, env, encoding: 'utf8', input: '' });
  const add = (title, more = [], r = repo) => { const x = task(['add', '--repo', r, '--title', title, '--text', `Do: ${title}`, '--from', 'owner', ...more]); assert.equal(x.status, 0, x.stderr); const id = x.stdout.trim(); assert.match(id, TASK_ID); return id; };
  const meta = id => JSON.parse(fs.readFileSync(path.join(wk, 'tasks', id, 'meta.json'), 'utf8'));
  const setMeta = (id, f) => { const p = path.join(wk, 'tasks', id, 'meta.json'); const m = meta(id); f(m); fs.writeFileSync(p, JSON.stringify(m, null, 2)); };
  const lines = f => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
  const suggestions = () => lines(path.join(wk, 'suggestions.jsonl')).filter(s => s.title);
  const take = (more = []) => { const r = task(['take', '--json', ...more]); assert.equal(r.status, 0, r.stdout + r.stderr); return JSON.parse(r.stdout); };
  const hold = id => { try { return JSON.parse(fs.readFileSync(path.join(wk, 'tasks', id, 'hold'), 'utf8')); } catch { return null; } };
  const checkin = () => JSON.parse(fs.readFileSync(path.join(wk, 'bridge', 'automation-last'), 'utf8'));
  const commitInRepo = (file, text, msg = `change ${file}`) => { fs.writeFileSync(path.join(repo, file), text); g(repo, 'add', '--', file); g(repo, 'commit', '-q', '-m', msg); };
  return { base, home, wk, repo, proj, env, g, mkRepo, task, add, meta, setMeta, lines, suggestions, take, hold, checkin, commitInRepo, wt: id => path.join(wk, 'worktrees', id) };
}
const out = r => `${r.stdout}${r.stderr}`;

test.after(() => assert.equal(fs.existsSync(realKill), realKillBefore, 'the real kill switch was not touched'));

// ---------------------------------------------------------------- A-M1: a task that cannot be taken never blocks the queue
test('A-M1 repository gone: take holds that task (by take), raises one card, hands out the next task; the hold lifts when the repository is back', () => {
  const w = world();
  const other = fs.realpathSync(w.mkRepo(path.join(w.base, 'other')));
  const a = w.add('Task in a repository that goes away', [], other);
  const b = w.add('Task in the good repository');
  fs.renameSync(other, other + '.moved');
  const m = w.take();
  assert.equal(m.id, b, 'the next task is handed out in the same call');
  const h = w.hold(a);
  assert.equal(h.by, 'take'); assert.equal(h.reason, 'repo-gone'); assert.equal(h.folder, other); assert.equal(h.until, null);
  assert.equal(w.meta(a).take_hold_card, 'repo-gone');
  let cards = w.suggestions().filter(s => s.detail && s.detail.includes(a));
  assert.equal(cards.length, 1, 'one card'); assert.match(cards[0].detail, new RegExp(other.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(w.checkin().outcome, 'handed'); assert.equal(w.checkin().reason, null);
  // finish b, then a second take: still held, no second card
  fs.writeFileSync(path.join(m.worktree, 'a.txt'), 'two\n');
  w.task(['discard', b]);
  let r = w.task(['take', '--json']);
  assert.equal(r.status, 5, out(r));
  assert.equal(w.checkin().outcome, 'empty'); assert.equal(w.checkin().reason, 'only held tasks remain');
  cards = w.suggestions().filter(s => s.detail && s.detail.includes(a));
  assert.equal(cards.length, 1, 'still one card');
  // the repository is back: take lifts its own hold and hands the task out
  fs.renameSync(other + '.moved', other);
  const m2 = w.take();
  assert.equal(m2.id, a); assert.equal(w.hold(a), null);
});

test('A-M1 not a git repository: held with reason not-git', () => {
  const w = world();
  const other = w.mkRepo(path.join(w.base, 'other'));
  const a = w.add('Task in a folder that stops being a repository', [], other);
  fs.rmSync(path.join(other, '.git'), { recursive: true, force: true });
  const r = w.task(['take', '--json']);
  assert.equal(r.status, 5, out(r));
  assert.equal(w.hold(a).reason, 'not-git'); assert.equal(w.hold(a).by, 'take');
  assert.equal(w.checkin().reason, 'only held tasks remain');
});

test('A-M1 attempt folder exists: held with reason folder-exists, the folder is kept untouched, the next task is handed out', () => {
  const w = world();
  const a = w.add('Task with a leftover folder');
  const b = w.add('The next task');
  fs.mkdirSync(w.wt(a), { recursive: true }); fs.writeFileSync(path.join(w.wt(a), 'keep.txt'), 'mine\n');
  const m = w.take();
  assert.equal(m.id, b);
  assert.equal(w.hold(a).reason, 'folder-exists'); assert.equal(w.hold(a).folder, w.wt(a));
  assert.equal(fs.readFileSync(path.join(w.wt(a), 'keep.txt'), 'utf8'), 'mine\n', 'never deleted or moved');
  const card = w.suggestions().find(s => s.detail && s.detail.includes(a));
  assert.ok(card); assert.match(card.detail, /remove|move/i);
});

test('A-M1 the owner\'s hold is never lifted by take; the check-in says only held tasks remain', () => {
  const w = world();
  const a = w.add('Owner holds this');
  assert.equal(w.task(['hold', a, '--note', 'mine']).status, 0);
  const r = w.task(['take', '--json']);
  assert.equal(r.status, 5, out(r));
  assert.equal(w.hold(a).by, undefined); assert.equal(w.hold(a).note, 'mine');
  assert.equal(w.checkin().outcome, 'empty'); assert.equal(w.checkin().reason, 'only held tasks remain');
});

test('A-M1 check-in outcomes: empty, busy, stopped, error; inbox --brief writes outcome seen', () => {
  const w = world({ max_in_flight: 1 });
  let r = w.task(['take', '--json']);
  assert.equal(r.status, 5); assert.equal(w.checkin().outcome, 'empty'); assert.equal(w.checkin().reason, null);
  r = w.task(['take', '--json', '--id', '20990101-000000-nothing-here']);
  assert.notEqual(r.status, 0); assert.equal(w.checkin().outcome, 'error'); assert.ok(w.checkin().reason);
  w.add('One'); w.add('Two');
  w.take();
  r = w.task(['take', '--json']);
  assert.equal(r.status, 7, out(r)); assert.equal(w.checkin().outcome, 'busy');
  fs.mkdirSync(w.wk, { recursive: true }); fs.writeFileSync(path.join(w.wk, 'KILL'), 'test\n');
  r = w.task(['take', '--json']);
  assert.equal(r.status, 3, out(r)); assert.equal(w.checkin().outcome, 'stopped');
  fs.rmSync(path.join(w.wk, 'KILL'));
  w.task(['inbox', '--brief']);
  // contract (a2), fix round A2: the inbox check-in says what it saw, so a schedule that only looks is caught
  assert.equal(w.checkin().outcome, 'seen'); assert.equal(w.checkin().waiting, 1); assert.equal(w.checkin().command, 'inbox');
});

// ---------------------------------------------------------------- A-M2 (b): the seal (the settings fixed at add)
import crypto from 'node:crypto';
const sealOf = (w, id) => JSON.parse(fs.readFileSync(path.join(w.wk, 'evidence', 'task-seals', `${id}.json`), 'utf8'));
const sealHash = s => crypto.createHash('sha256').update(JSON.stringify({ id: s.id, fields: s.fields, pin: s.pin })).digest('hex');

test('A-M2b add writes the seal (600, folder 700, fields, hash); take pins the base and attempt', () => {
  const w = world();
  const id = w.add('Sealed task', ['--allow', 'a.txt', '--test', 'true']);
  const f = path.join(w.wk, 'evidence', 'task-seals', `${id}.json`);
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(f)).mode & 0o777, 0o700);
  let s = sealOf(w, id);
  assert.equal(s.id, id); assert.deepEqual(s.fields.allow, ['a.txt']); assert.equal(s.fields.test, 'true'); assert.equal(s.fields.from, 'owner');
  assert.equal(s.fields.merge, null); assert.equal(s.fields.start_base, null); assert.equal(s.pin, null); assert.equal(s.sha256, sealHash(s));
  const m = w.take();
  s = sealOf(w, id);
  assert.equal(s.pin.base, m.base); assert.equal(s.pin.base_branch, 'main'); assert.equal(s.pin.attempt, m.attempt); assert.equal(s.sha256, sealHash(s));
});

test('A-M2b allow widened in meta.json after take: done uses policy ask, one card, seal_card_at; automerge raises no second card', () => {
  const w = world();
  const id = w.add('Tampered allow', ['--allow', 'a.txt', '--test', 'true']);
  const m = w.take();
  w.setMeta(id, x => { x.allow = ['**']; });
  fs.writeFileSync(path.join(m.worktree, 'a.txt'), 'two\n');
  const r = w.task(['done', id]);
  assert.equal(r.status, 0, out(r));
  const mm = w.meta(id);
  assert.equal(mm.status, 'verified'); assert.equal(mm.merge_policy_used, 'ask'); assert.ok(mm.seal_card_at);
  let cards = w.suggestions().filter(s => /settings changed after it was queued/.test(s.detail || ''));
  assert.equal(cards.length, 1);
  const a = w.task(['automerge', '--all', '--json']);
  assert.equal(JSON.parse(a.stdout)[0].action, 'skip');
  cards = w.suggestions().filter(s => /settings changed after it was queued/.test(s.detail || ''));
  assert.equal(cards.length, 1, 'still one card');
  assert.equal(w.g(w.repo, 'show', 'HEAD:a.txt'), 'one', 'nothing merged');
});

test('A-M2b test rewritten in meta.json: done runs the sealed test', () => {
  const w = world();
  const id = w.add('Tampered test', ['--allow', 'a.txt', '--test', 'false']);
  const m = w.take();
  w.setMeta(id, x => { x.test = 'true'; });
  fs.writeFileSync(path.join(m.worktree, 'a.txt'), 'two\n');
  const r = w.task(['done', id]);
  assert.equal(r.status, 1, out(r));
  assert.notEqual(w.meta(id).status, 'verified');
});

test('A-M2b no seal (queued before this check existed): policy ask with its own line', () => {
  const w = world();
  const id = w.add('Old task', ['--allow', 'a.txt', '--test', 'true']);
  const m = w.take();
  fs.rmSync(path.join(w.wk, 'evidence', 'task-seals', `${id}.json`));
  fs.writeFileSync(path.join(m.worktree, 'a.txt'), 'two\n');
  const r = w.task(['done', id]);
  assert.equal(r.status, 0, out(r));
  assert.equal(w.meta(id).merge_policy_used, 'ask');
  assert.equal(w.suggestions().filter(s => /queued before this check existed/.test(s.detail || '')).length, 1);
});

test('A-M2b a requeue keeps a good seal: pin cleared, then pinned again at the next take', () => {
  const w = world();
  const id = w.add('Requeued sealed task', ['--allow', 'a.txt', '--test', 'test ! -e b.txt']);
  const m = w.take();
  fs.writeFileSync(path.join(m.worktree, 'a.txt'), 'two\n');
  w.commitInRepo('b.txt', 'b\n');
  const r = w.task(['done', id]);
  assert.equal(w.meta(id).status, 'queued', out(r));
  let s = sealOf(w, id);
  assert.equal(s.pin, null); assert.equal(s.sha256, sealHash(s)); assert.deepEqual(s.fields.allow, ['a.txt']);
  const m2 = w.take();
  s = sealOf(w, id);
  assert.equal(s.pin.attempt, m2.attempt); assert.equal(s.pin.base, m2.base); assert.equal(s.sha256, sealHash(s));
});

// ---------------------------------------------------------------- A-M2 (a): a change to the tests themselves is never merged unseen
import { pathToFileURL } from 'node:url';
const POL = (over = {}) => ({ merge_policy: { default: 'auto', no_test: 'review', test_change: 'review', kinds: { legal: 'ask' }, review_fallback_hours: 24, ...over } });
const setConfig = (w, over) => { const f = path.join(w.env.CLAUDE_PLUGIN_ROOT, 'config', 'gemini.json'); fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), ...over })); };
const withTestFile = w => { fs.mkdirSync(path.join(w.repo, 'test')); w.commitInRepo('test/app.test.js', "test('one', () => {});\ntest('two', () => {});\n"); };

test('A-M2a testChangeReason: the rule on its own', async () => {
  process.env.WK_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'wk-fa295-unit-'));
  const { testChangeReason } = await import(pathToFileURL(BIN('wk-task.mjs')).href);
  const ch = (status, p, added = [], removed = [], extra = {}) => ({ status, path: p, added, removed, ...extra });
  assert.equal(testChangeReason([], 'npm test'), null);
  assert.equal(testChangeReason([ch('A', 'test/new.test.js', ["test('x', () => {});"])], 'npm test'), null, 'a new test file');
  assert.equal(testChangeReason([ch('M', 'test/a.test.js', ["test('y', () => {});"])], 'npm test'), null, 'a plain addition');
  assert.equal(testChangeReason([ch('M', 'src/app.js', ['x'], ['y'])], 'npm test'), null, 'not a test file');
  assert.match(testChangeReason([ch('M', 'test/a.test.js', [], ["  assert.equal(x, 1);"])], 'npm test'), /test\/a\.test\.js/);
  assert.match(testChangeReason([ch('D', 'tests/test_x.py')], null), /tests\/test_x\.py/);
  assert.match(testChangeReason([ch('M', 'src/a.spec.ts', ["it.only('x', () => {})"])], null), /src\/a\.spec\.ts/);
  assert.match(testChangeReason([ch('A', 'tests/test_y.py', ['    pytest.skip("later")'])], null), /tests\/test_y\.py/, 'a new file that switches tests off');
  assert.match(testChangeReason([ch('M', 'pkg/conftest.py', ['import os'])], null) || '', /^$/, 'conftest addition alone is plain');
  for (const p of ['Makefile', 'pyproject.toml', 'setup.cfg', 'tox.ini', 'pytest.ini', 'jest.config.js', 'vitest.config.ts', '.mocharc.json', '.github/workflows/ci.yml'])
    assert.match(testChangeReason([ch('M', p, ['x'])], null) || '', new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), p);
  assert.match(testChangeReason([ch('M', 'scripts/run-tests.sh', ['exit 0'])], 'sh scripts/run-tests.sh'), /scripts\/run-tests\.sh/, 'a file the test command names');
  assert.equal(testChangeReason([ch('M', 'scripts/run-tests.sh', ['exit 0'])], 'npm test'), null);
  assert.equal(testChangeReason([ch('A', 'scripts/run-tests.sh', ['exit 0'])], 'sh scripts/run-tests.sh'), null, 'a new file is not an existing one');
  const pkg = o => JSON.stringify({ name: 'x', scripts: { test: 'node --test' }, dependencies: { a: '1' }, ...o });
  assert.equal(testChangeReason([ch('M', 'package.json', ['x'], ['y'], { before: pkg(), after: pkg({ dependencies: { a: '2' }, devDependencies: { b: '1' } }) })], null), null, 'only dependencies');
  assert.match(testChangeReason([ch('M', 'package.json', ['x'], ['y'], { before: pkg(), after: pkg({ scripts: { test: 'true' } }) })], null), /package\.json/);
  assert.match(testChangeReason([ch('M', 'package.json', ['x'], ['y'], { before: pkg(), after: '{ broken' })], null), /package\.json/, 'unreadable counts as changed');
  const many = Array.from({ length: 35 }, (_, i) => ch('D', `test/t${i}.test.js`));
  const r = testChangeReason(many, null);
  assert.equal(r.split('\n').length, 1, 'one line');
  assert.equal((r.match(/test\/t\d+\.test\.js/g) || []).length, 30, 'at most 30 names');
});

test('A-M2a testChangeReason: a test file the command names follows the test-file rule; any other named file waits', async () => {
  process.env.WK_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'wk-fa295-unit2-'));
  const { testChangeReason } = await import(pathToFileURL(BIN('wk-task.mjs')).href);
  const ch = (status, p, added = [], removed = [], extra = {}) => ({ status, path: p, added, removed, ...extra });
  const T = 'test/a.test.js', CMD = 'node --test test/a.test.js';
  assert.equal(testChangeReason([ch('M', T, ["test('y', () => {});"])], CMD), null, 'tests added to the very file the command runs are a plain addition');
  assert.match(testChangeReason([ch('M', T, [], ['  assert.equal(x, 1);'])], CMD), /tests or what runs them: test\/a\.test\.js\.$/, 'a removed line there still raises');
  assert.match(testChangeReason([ch('M', T, ['process.exit(0);'])], CMD), /test\/a\.test\.js/, 'an early exit there still raises');
  assert.match(testChangeReason([ch('D', T)], CMD), /test\/a\.test\.js/, 'deleting it raises');
  assert.match(testChangeReason([ch('T', T)], CMD), /test\/a\.test\.js/, 'a type change (a link in its place) raises');
  assert.match(testChangeReason([ch('M', T, [], [], { unreadable: true })], CMD), /test\/a\.test\.js/, 'a change git cannot show raises');
  // an early exit in other languages, in a named file or not
  assert.match(testChangeReason([ch('M', 'tests/smoke_test.sh', ['exit 0'])], 'sh tests/smoke_test.sh'), /smoke_test\.sh/);
  assert.match(testChangeReason([ch('M', 'tests/smoke_test.sh', ['  exit'])], 'make check'), /smoke_test\.sh/);
  assert.equal(testChangeReason([ch('M', 'tests/smoke_test.sh', ['  exit 1', 'echo "exit 0 is fine in words"'])], 'sh tests/smoke_test.sh'), null, 'a failure exit and plain words are a plain addition');
  assert.match(testChangeReason([ch('M', 'tests/test_x.py', ['    sys.exit(0)'])], 'python3 tests/test_x.py'), /test_x\.py/);
  assert.match(testChangeReason([ch('M', 'tests/test_x.py', ['os._exit(0)'])], null), /test_x\.py/);
  assert.match(testChangeReason([ch('M', 'tests/test_x.py', ['exit(0)'])], 'pytest'), /test_x\.py/, 'a bare exit(0) line');
  assert.match(testChangeReason([ch('M', 'tests/test_x.py', ['    quit()'])], 'pytest'), /test_x\.py/);
  assert.equal(testChangeReason([ch('M', 'tests/test_x.py', ['    self.assertEqual(run("exit(0)"), 0)', '    exit(1)'])], 'pytest'), null, 'the words inside a call, or a failure exit, are a plain addition');
  assert.match(testChangeReason([ch('M', 'pkg/a_test.go', ['\tos.Exit(0)'])], 'go test ./...'), /a_test\.go/);
  // any other existing file the command names waits, with its own sentence
  assert.equal(testChangeReason([ch('M', 'test/run.sh', ['exit 0'])], 'sh test/run.sh'), 'It changes a file the test command names: test/run.sh.', 'a runner script in a test folder is not a test file by name');
  assert.equal(testChangeReason([ch('M', 'app.js')], `node -e "process.exit(require('./app.js').val === 2 ? 0 : 1)"`), 'It changes a file the test command names: app.js.', 'the rule cannot tell a script from a file the command only loads');
  assert.equal(testChangeReason([ch('M', 'docs/x.md')], 'grep -q Verdict docs/x.md'), 'It changes a file the test command names: docs/x.md.');
  assert.equal(testChangeReason([ch('A', 'docs/x.md')], 'test -s docs/x.md'), null, 'a new file the command names is the work itself');
  assert.equal(testChangeReason([ch('M', 'app.js')], 'node check.js 2'), null, 'the file under test, not named');
  const both = testChangeReason([ch('D', 'test/b.test.js'), ch('M', 'tools/check.mjs')], 'node tools/check.mjs all');
  assert.equal(both, 'It changes the tests or what runs them: test/b.test.js. It changes a file the test command names: tools/check.mjs.');
  assert.equal(both.split('\n').length, 1, 'one line');
});

test('A-M2a done: a deleted test file raises the policy to review and says why; nothing merges', () => {
  const w = world(POL());
  withTestFile(w);
  const id = w.add('Removes a test', ['--test', 'true']);
  const m = w.take();
  fs.rmSync(path.join(m.worktree, 'test', 'app.test.js'));
  fs.writeFileSync(path.join(m.worktree, 'a.txt'), 'two\n');
  const r = w.task(['done', id]);
  assert.equal(r.status, 0, out(r));
  const mm = w.meta(id);
  assert.equal(mm.status, 'verified'); assert.equal(mm.merge_policy_used, 'review');
  assert.match(out(r), /test\/app\.test\.js/);
  assert.equal(w.g(w.repo, 'show', 'HEAD:a.txt'), 'one', 'nothing merged');
});

test('A-M2a done: .only added under ask goes on the owner\'s card with the reason; a new test file still merges', () => {
  const w = world(POL({ test_change: 'ask' }));
  withTestFile(w);
  const id = w.add('Narrows the tests', ['--test', 'true']);
  const m = w.take();
  fs.appendFileSync(path.join(m.worktree, 'test', 'app.test.js'), "test.only('mine', () => {});\n");
  let r = w.task(['done', id]);
  assert.equal(w.meta(id).merge_policy_used, 'ask', out(r));
  assert.equal(w.suggestions().filter(s => (s.detail || '').includes('test/app.test.js') && s.action && s.action.ref === id).length, 1);
  w.task(['discard', id]);
  const id2 = w.add('Adds a test', ['--test', 'true']);
  const m2 = w.take();
  fs.writeFileSync(path.join(m2.worktree, 'test', 'new.test.js'), "test('new', () => {});\n");
  r = w.task(['done', id2]);
  assert.equal(w.meta(id2).status, 'merged', out(r));
});

test('A-M2a automerge looks at git again: a test change missed at done is not merged by the fallback', () => {
  const w = world(POL({ test_change: 'auto' }));
  withTestFile(w);
  const id = w.add('No test, removes a test line');
  const m = w.take();
  fs.writeFileSync(path.join(m.worktree, 'test', 'app.test.js'), "test('one', () => {});\n");
  const r = w.task(['done', id]);
  assert.equal(w.meta(id).merge_policy_used, 'review', out(r));
  setConfig(w, POL({ test_change: 'ask' }));
  w.setMeta(id, x => { x.review_at = new Date(Date.now() - 48 * 3600e3).toISOString(); });
  const a = JSON.parse(w.task(['automerge', '--all', '--json']).stdout)[0];
  assert.equal(a.action, 'skip', JSON.stringify(a));
  assert.equal(w.meta(id).status, 'verified');
  assert.equal(w.g(w.repo, 'show', 'HEAD:test/app.test.js').split('\n').length, 2, 'nothing merged');
});

test('A-M2a done: tests added to the very file the test command names merge at once; a removed line there, or another named file, waits', () => {
  const w = world(POL());
  withTestFile(w);
  const CMD = 'test -s test/app.test.js';
  const id = w.add('Adds a test to the named file', ['--test', CMD]);
  const m = w.take();
  fs.appendFileSync(path.join(m.worktree, 'test', 'app.test.js'), "test('three', () => {});\n");
  fs.writeFileSync(path.join(m.worktree, 'a.txt'), 'two\n');
  let r = w.task(['done', id]);
  assert.equal(w.meta(id).status, 'merged', out(r));
  assert.equal(w.meta(id).merged_by, 'auto');
  assert.equal(w.g(w.repo, 'show', 'HEAD:a.txt'), 'two');
  const id2 = w.add('Removes a line from the named file', ['--test', CMD]);
  const m2 = w.take();
  fs.writeFileSync(path.join(m2.worktree, 'test', 'app.test.js'), "test('one', () => {});\ntest('three', () => {});\n");
  r = w.task(['done', id2]);
  assert.equal(w.meta(id2).status, 'verified', out(r)); assert.equal(w.meta(id2).merge_policy_used, 'review');
  assert.match(out(r), /It changes the tests or what runs them: test\/app\.test\.js\./);
  w.task(['discard', id2]);
  const id3 = w.add('Changes another file the command names', ['--test', 'test -s a.txt']);
  const m3 = w.take();
  fs.writeFileSync(path.join(m3.worktree, 'a.txt'), 'three\n');
  r = w.task(['done', id3]);
  assert.equal(w.meta(id3).status, 'verified', out(r)); assert.equal(w.meta(id3).merge_policy_used, 'review');
  assert.match(out(r), /It changes a file the test command names: a\.txt\./);
  assert.equal(w.g(w.repo, 'show', 'HEAD:a.txt'), 'two', 'nothing merged');
});

// ---------------------------------------------------------------- A-M3: a step of a planned run never merges on its own
test('A-M3 a task with a sealed start commit is verified, never merged by done or automerge, and raises no card', () => {
  const w = world(POL());
  const head = w.g(w.repo, 'rev-parse', 'HEAD');
  const id = w.add('Planned run step', ['--base', head, '--test', 'true', '--merge', 'auto']);
  const m = w.take();
  fs.writeFileSync(path.join(m.worktree, 'a.txt'), 'two\n');
  const r = w.task(['done', id]);
  assert.equal(r.status, 0, out(r));
  assert.match(out(r), /step of a planned run/);
  assert.doesNotMatch(out(r), /did not merge/);
  assert.equal(w.meta(id).status, 'verified');
  const a = JSON.parse(w.task(['automerge', '--all', '--json']).stdout)[0];
  assert.equal(a.action, 'skip'); assert.match(a.why, /planned run/);
  assert.equal(w.meta(id).merge_wait, undefined);
  assert.equal(w.suggestions().filter(s => s.action && s.action.ref === id).length, 0, 'no card');
  assert.equal(w.g(w.repo, 'show', 'HEAD:a.txt'), 'one', 'nothing merged');
});

// ---------------------------------------------------------------- Gemini's own tasks: upkeep, and never merged without a look
test('Gemini task: upkeep class, --class regular refused, review at least, the fallback raises one card and never merges', () => {
  const w = world(POL({ no_test: 'auto' }));
  const bad = w.task(['add', '--repo', w.repo, '--title', 'x', '--text', 'x', '--from', 'gemini', '--class', 'regular']);
  assert.notEqual(bad.status, 0); assert.match(out(bad), /upkeep/);
  const r0 = w.task(['add', '--repo', w.repo, '--title', 'Gemini found a typo', '--text', 'Fix it', '--from', 'gemini']);
  assert.equal(r0.status, 0, out(r0)); const id = r0.stdout.trim();
  assert.equal(w.meta(id).class, 'upkeep'); assert.equal(sealOf(w, id).fields.class, 'upkeep');
  const m = w.take();
  fs.writeFileSync(path.join(m.worktree, 'a.txt'), 'two\n');
  const r = w.task(['done', id]);
  assert.equal(w.meta(id).merge_policy_used, 'review', out(r));
  w.setMeta(id, x => { x.review_at = new Date(Date.now() - 25 * 3600e3).toISOString(); });
  for (let i = 0; i < 2; i++) {
    const a = JSON.parse(w.task(['automerge', '--all', '--json']).stdout)[0];
    assert.equal(a.action, 'skip', JSON.stringify(a));
  }
  const cards = w.suggestions().filter(s => s.action && s.action.type === 'task-merge' && s.action.ref === id);
  assert.equal(cards.length, 1, 'one card');
  assert.match(cards[0].detail, /Gemini queued this task itself; nobody looked at it within 24 hours\./);
  assert.ok(w.meta(id).gemini_card_at);
  assert.equal(w.g(w.repo, 'show', 'HEAD:a.txt'), 'one', 'never merged by the fallback');
});

// ---------------------------------------------------------------- A-S1: the repository lock outlives the verify test
test('A-S1 repoLockStaleMs: test timeout plus five minutes, longer than the old two-minute default', async () => {
  const { repoLockStaleMs } = await import(pathToFileURL(BIN('wk-task.mjs')).href);
  assert.equal(repoLockStaleMs({ test_timeout_min: 10 }), 900e3);
  assert.equal(repoLockStaleMs({ test_timeout_min: 30 }), 2100e3);
  assert.equal(repoLockStaleMs({}), 900e3, 'falls back to the 10-minute test timeout');
  assert.ok(repoLockStaleMs({ test_timeout_min: 1 }) > 120e3);
});

// ---------------------------------------------------------------- A-S7: no_test 'ask' keeps a task without a test for the owner
test('A-S7 no_test ask: a task without a test is verified, never merged, one card for the owner', () => {
  const w = world(POL({ no_test: 'ask' }));
  const r0 = w.task(['add', '--repo', w.repo, '--title', 'No test here', '--text', 'Change a.txt']);
  assert.equal(r0.status, 0, out(r0)); const id = r0.stdout.trim();
  const m = w.take();
  fs.writeFileSync(path.join(m.worktree, 'a.txt'), 'two\n');
  const r = w.task(['done', id]);
  assert.equal(w.meta(id).merge_policy_used, 'ask', out(r));
  const a = JSON.parse(w.task(['automerge', '--all', '--json']).stdout)[0];
  assert.equal(a.action, 'skip', JSON.stringify(a));
  assert.equal(w.suggestions().filter(s => s.action && s.action.ref === id).length, 1, 'one card');
  assert.equal(w.g(w.repo, 'show', 'HEAD:a.txt'), 'one', 'nothing merged');
});
