// P2-295: every command Watchkeeper prints for the worker names the node the installed Antigravity grants name
// (workerNode), and wk-task.mjs, never wk.mjs. Antigravity matches a grant word for word: a versioned node path (Homebrew's
// Cellar path, which process.execPath is) or a program outside the grant table makes it stop and ask the owner.
// Temporary WK_HOME only; no network, no model; Antigravity is never started.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { workerNode, findNode, commandGrantFor } from '../bin/antigravity-lib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TASK = path.join(root, 'bin', 'wk-task.mjs'), TAKEOVER = path.join(root, 'bin', 'wk-takeover.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p295-wnode-'));
// A second name for the very binary that runs these tests, the way /opt/homebrew/bin/node names the Cellar binary.
function nodeLink(base, name = 'node') { const d = path.join(base, 'stable'); fs.mkdirSync(d, { recursive: true }); const p = path.join(d, name); fs.symlinkSync(process.execPath, p); return p; }
const record = (file, j) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof j === 'string' ? j : JSON.stringify(j)); return file; };

test('workerNode: the record\'s node only for this root and only when it is the binary now running; else the usual search', () => {
  const base = tmp(), file = path.join(base, 'wk', 'antigravity-grants.json'), link = nodeLink(base), usual = findNode();
  assert.notEqual(link, usual);
  // no record
  assert.equal(workerNode({ root, file }), usual);
  // the record of this root, naming another name of the running binary: used as written
  record(file, { added: [], root, node: link, updated_at: '2026-11-30T00:00:00Z' });
  assert.equal(workerNode({ root, file }), link);
  assert.equal(workerNode({ root: root + path.sep, file }), link, 'the same folder written with a trailing separator');
  // written for another folder: the grants name that folder's programs, not this one's
  assert.equal(workerNode({ root: path.join(base, 'other-plugin'), file }), usual);
  // a record that names another program is never printed as node
  for (const bad of ['/bin/sh', '/usr/bin/env', path.join(base, 'gone', 'node'), 'node', './node', '', 7, null]) {
    record(file, { added: [], root, node: bad });
    assert.equal(workerNode({ root, file }), usual, `node ${JSON.stringify(bad)}`);
  }
  // a path no grant may hold (a bracket) is not printed either, although it is the running binary
  const odd = nodeLink(path.join(base, 'odd'), 'no(de');
  record(file, { added: [], root, node: odd });
  assert.equal(workerNode({ root, file }), usual);
  // broken, empty, or without a root
  for (const text of ['{', '', '[]', 'null', JSON.stringify({ node: link }), JSON.stringify({ node: link, root: 5 })]) {
    record(file, text);
    assert.equal(workerNode({ root, file }), usual, `record ${text}`);
  }
});

// A world of its own: a temp HOME and WK_HOME, a temp git repository, and (when asked) the grants record wk setup writes.
function world({ withRecord }) {
  const base = tmp(), home = path.join(base, 'home'), wk = path.join(home, '.wk'), repo = path.join(base, 'repo'), proj = path.join(base, 'proj');
  for (const d of [home, repo, proj]) fs.mkdirSync(d, { recursive: true });
  const gitcfg = path.join(base, 'gitconfig');
  fs.writeFileSync(gitcfg, '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n');
  const env = { ...process.env, HOME: home, WK_HOME: wk, CLAUDE_PROJECT_DIR: proj, GIT_CONFIG_GLOBAL: gitcfg, GIT_CONFIG_NOSYSTEM: '1' };
  for (const k of ['WK_ORCHESTRATION', 'CLAUDE_PLUGIN_ROOT', 'WK_LANE', 'WK_QUARANTINE', 'WK_POLICY_SHA256', 'WK_NODE']) delete env[k];
  // P2-302: a run is one task by default; this world's config allows 6, so the next-take line (and its command) is printed.
  // Only config/gemini.json is a changed copy; the printed paths stay the real bin's.
  const pr = path.join(base, 'plugin'); fs.mkdirSync(path.join(pr, 'config'), { recursive: true });
  for (const e of fs.readdirSync(root)) if (e !== 'config') fs.symlinkSync(path.join(root, e), path.join(pr, e));
  for (const e of fs.readdirSync(path.join(root, 'config'))) if (e !== 'gemini.json') fs.symlinkSync(path.join(root, 'config', e), path.join(pr, 'config', e));
  fs.writeFileSync(path.join(pr, 'config', 'gemini.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(root, 'config', 'gemini.json'), 'utf8')), max_tasks_per_run: 6 }));
  env.CLAUDE_PLUGIN_ROOT = pr;
  const g = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', env }).trim();
  g('init', '-q'); fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n'); g('add', '-A'); g('commit', '-q', '-m', 'init');
  const node = withRecord ? nodeLink(base) : findNode({ env });
  if (withRecord) record(path.join(wk, 'antigravity-grants.json'), { added: [], root, node, updated_at: '2026-11-30T00:00:00Z' });
  const run = (prog, args) => spawnSync(process.execPath, [prog, ...args], { cwd: proj, env, encoding: 'utf8', input: '', timeout: 120000 });
  const add = title => { const r = run(TASK, ['add', '--repo', repo, '--title', title, '--text', `Do: ${title}`, '--from', 'owner']); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  return { base, wk, repo, env, node, run, add };
}
// The printed line with its placeholders filled the way a worker fills them: plain words, nothing a shell would act on.
const filled = line => line.replace(/"<[^">]*>"/g, '"done as asked"');
const lineWith = (text, mark) => { const l = text.split('\n').find(x => x.includes(mark)); assert.ok(l, `no line with ${mark} in:\n${text}`); return l; };

for (const withRecord of [true, false]) {
  test(`take and takeover print the ${withRecord ? "grants record's node" : 'usual node when no record exists'}, word for word what the grants cover`, () => {
    const w = world({ withRecord }), ctx = { root, node: w.node };
    const done = `command(${w.node} ${TASK} done)`, take = `command(${w.node} ${TASK} take)`;
    const head = `${JSON.stringify(w.node)} ${JSON.stringify(TASK)}`;
    const a = w.add('First'), b = w.add('Second');

    // 1. wk-task take (the automation prompt's own command): the done line and the next take
    let r = w.run(TASK, ['take', '--run', 'new']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const doneLine = lineWith(r.stdout, 'When you are finished: ').replace('- When you are finished: ', '');
    assert.ok(doneLine.startsWith(`${head} done ${a} `), doneLine);
    assert.equal(commandGrantFor(filled(doneLine), ctx), done);
    const next = lineWith(r.stdout, 'Next: ');
    const runId = (/run take --run (\S+) again/.exec(next) || [])[1];
    assert.ok(runId, next);
    assert.ok(next.endsWith(`(command: ${head} take --run ${runId})`), next);
    assert.equal(commandGrantFor(`${head} take --run ${runId}`, ctx), take);

    // 2. a second take of the same run while the first is in flight (exit 7): "Finish it first with" names the same command
    r = w.run(TASK, ['take', '--run', runId]);
    assert.equal(r.status, 7, r.stdout + r.stderr);
    const m = /Finish it first with: (.*?) --note "<what you did>"/.exec(r.stdout);
    assert.ok(m, r.stdout);
    assert.ok(m[1].startsWith(`${head} done ${a}`), m[1]);
    assert.equal(commandGrantFor(`${m[1]} --note "done as asked"`, ctx), done);

    // 3. finishing with the printed command, run exactly as printed (no change was made, so the task closes)
    const words = filled(doneLine).match(/"[^"]*"|\S+/g).map(x => x.replace(/^"|"$/g, ''));
    assert.equal(words[0], w.node); assert.equal(words[1], TASK);
    r = spawnSync(words[0], words.slice(1), { cwd: w.base, env: w.env, encoding: 'utf8', input: '', timeout: 120000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);

    // 4. the takeover brief (/wk-take-task in Antigravity): the done line and the next-take hint, both wk-task.mjs
    r = w.run(TAKEOVER, ['brief', '--claim', '--cwd', w.repo, '--engine', 'antigravity', '--run', runId]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(r.stdout.includes(`Queued Task ${b}`), r.stdout);
    const tDone = lineWith(r.stdout, ` done ${b} `).trim();
    assert.ok(tDone.startsWith(`${head} done ${b} --model-used "`), tDone);
    assert.equal(commandGrantFor(filled(tDone), ctx), done);
    const tNext = lineWith(r.stdout, 'Next: ');
    assert.ok(tNext.endsWith(`(command: ${head} take --run ${runId})`), tNext);
    // never the program that is not granted, and never the versioned path when a stable name is known
    assert.ok(!/wk\.mjs/.test(r.stdout), 'the takeover brief names wk.mjs');
    if (w.node !== process.execPath) assert.ok(!r.stdout.includes(`"${process.execPath}"`), 'the takeover brief names process.execPath');
  });
}

test('a printed command with another node, or wk.mjs, is not covered by the grants (why the printed words matter)', () => {
  const base = tmp(), node = nodeLink(base), ctx = { root, node };
  assert.equal(commandGrantFor(`"${node}" "${TASK}" take --run new`, ctx), `command(${node} ${TASK} take)`);
  assert.equal(commandGrantFor(`"${process.execPath}" "${TASK}" take --run new`, ctx), null);
  assert.equal(commandGrantFor(`"${node}" "${path.join(root, 'bin', 'wk.mjs')}" take-task --run new`, ctx), null);
});
