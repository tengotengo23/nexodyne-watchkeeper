// P2-295 part E: Claude's desk in wk-bridge (desk, desk --brief, desk ack, --project, wait --for claude on a desk item).
// Temporary WK_HOME only; no network, no model, no agent.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BRIDGE = path.join(root, 'bin', 'wk-bridge.mjs');
const H = 3600e3;

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p295-desk-'));
  const s = { dir, wk: path.join(dir, 'wk'), repoA: path.join(dir, 'repoA'), repoB: path.join(dir, 'repoB') };
  for (const d of [s.wk, s.repoA, path.join(s.repoA, 'sub'), s.repoB, path.join(dir, 'repoA-x')]) fs.mkdirSync(d, { recursive: true });
  s.env = (extra = {}) => ({ PATH: process.env.PATH, HOME: dir, WK_HOME: s.wk, WK_BRIDGE_SAFETY_MS: '100', ...extra });
  s.run = (args) => spawnSync(process.execPath, [BRIDGE, ...args], { env: s.env(), encoding: 'utf8', timeout: 60000 });
  s.task = (id, meta) => {
    const d = path.join(s.wk, 'tasks', id); fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'meta.json'), JSON.stringify({ id, title: `Task ${id}`, repo: s.repoA, kind: 'code', created_at: iso(-20 * H), attempt: 1, ...meta }));
  };
  return s;
}
const iso = (off) => new Date(Date.now() + off).toISOString();

function fill(s) {
  s.task('20261130-090000-review', { status: 'verified', review_at: iso(-1 * H), merge_policy_used: 'review' });
  s.task('20261130-090001-failed', { status: 'failed', done_at: iso(-2 * H) });
  s.task('20261130-090002-scope', { status: 'out-of-scope', done_at: iso(-2.5 * H), repo: s.repoB });
  s.task('20261130-090003-conflict', { status: 'conflict', done_at: iso(-2.2 * H), repo: path.join(s.repoA, 'sub') });
  s.task('20261130-090004-auto', { status: 'merged', merged_by: 'auto', merged_at: iso(-3 * H) });
  s.task('20261130-090005-fallback', { status: 'merged', merged_by: 'review-fallback', merged_at: iso(-4 * H), repo: s.repoB });
  s.task('20261130-090006-manual', { status: 'merged', merged_by: 'manual', merged_at: iso(-3 * H) });
  s.task('20261130-090007-undone', { status: 'merged', merged_by: 'auto', merged_at: iso(-3 * H), undone_at: iso(-1 * H) });
  // merge_wait.at is rewritten on every try; watch.json keeps the first time seen (2 h ago), so this one is on the desk.
  s.task('20261130-090008-waits', { status: 'verified', attempt: 2, merge_wait: { reason: 'other branch', at: iso(-10 * 60e3) } });
  s.task('20261130-090009-fresh', { status: 'verified', merge_wait: { reason: 'repository busy', at: iso(-10 * 60e3) } });
  s.task('20261130-090010-old', { status: 'failed', done_at: iso(-10 * 24 * H) });
  s.task('20261130-090011-sibling', { status: 'failed', done_at: iso(-1 * H), repo: path.join(s.dir, 'repoA-x') });
  s.task('20261130-090012-queued', { status: 'queued' });
  fs.writeFileSync(path.join(s.wk, 'watch.json'), JSON.stringify({ merge_waits: { count: 2, ids: [], since: { 'mergewait:20261130-090008-waits:a2': iso(-2 * H) } } }));
}
const desk = (s, extra = []) => { const r = s.run(['desk', '--json', ...extra]); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
const ids = (items, list) => items.filter(i => i.list === list).map(i => i.id).sort();
function treeHash(d) {
  const h = crypto.createHash('sha256');
  const walk = p => { for (const n of fs.readdirSync(p).sort()) { const f = path.join(p, n); const st = fs.statSync(f); h.update(f); if (st.isDirectory()) walk(f); else h.update(fs.readFileSync(f)); } };
  walk(d); return h.digest('hex');
}

test('desk: the four lists, each row with id, title, repo, state, when and its command; old, manual, undone and fresh waits left out', () => {
  const s = sandbox(); fill(s);
  const { items } = desk(s);
  assert.deepEqual(ids(items, 'review'), ['20261130-090000-review']);
  assert.deepEqual(ids(items, 'failed'), ['20261130-090001-failed', '20261130-090002-scope', '20261130-090003-conflict', '20261130-090011-sibling']);
  assert.deepEqual(ids(items, 'merged'), ['20261130-090004-auto', '20261130-090005-fallback']);
  assert.deepEqual(ids(items, 'waits'), ['20261130-090008-waits']);
  assert.equal(items.length, 8);
  for (const i of items) for (const k of ['id', 'title', 'repo', 'state', 'at', 'command']) assert.ok(i[k], `${i.id} has ${k}`);
  const by = id => items.find(i => i.id === id);
  assert.equal(by('20261130-090004-auto').command, 'wk-task undo 20261130-090004-auto');
  assert.equal(by('20261130-090008-waits').command, 'wk-task merge 20261130-090008-waits');
  assert.equal(by('20261130-090008-waits').also, 'wk-task discard 20261130-090008-waits');
  assert.match(by('20261130-090008-waits').detail, /another branch/);
  assert.ok(Math.abs(Date.parse(by('20261130-090008-waits').at) - (Date.now() - 2 * H)) < 60e3, 'the first time seen, from watch.json');
  const r = by('20261130-090000-review');
  assert.ok(Math.abs(Date.parse(r.due) - (Date.parse(r.at) + 24 * H)) < 1000, 'due at review_at + review_fallback_hours (24)');
  assert.equal(by('20261130-090002-scope').state, 'out-of-scope');
  // Plain text: headings, the commands, the ack hint.
  const t = s.run(['desk']);
  assert.equal(t.status, 0);
  assert.match(t.stdout, /Merged by Watchkeeper .*: 2/);
  assert.match(t.stdout, /Run: wk-task merge 20261130-090008-waits {3}or: wk-task discard 20261130-090008-waits/);
  assert.match(t.stdout, /wk-bridge desk ack <id>/);
});

test('desk --brief: one line of at most 160 characters; nothing at all when the desk is empty', () => {
  const s = sandbox();
  let r = s.run(['desk', '--brief']);
  assert.equal(r.status, 0); assert.equal(r.stdout, '');
  assert.equal(s.run(['desk']).stdout.trim(), 'The Gemini desk is empty.');
  fill(s);
  r = s.run(['desk', '--brief']);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, 'Gemini desk: 2 merged to look at, 1 to review, 4 failed, 1 waiting to be merged. See: wk-bridge desk\n');
  assert.ok(r.stdout.trim().length <= 160);
  assert.equal(r.stdout.trim().split('\n').length, 1);
});

test('desk --project keeps the folder itself and anything inside it, never a sibling that only shares the prefix', () => {
  const s = sandbox(); fill(s);
  const a = desk(s, ['--project', s.repoA]).items.map(i => i.id).sort();
  assert.deepEqual(a, ['20261130-090000-review', '20261130-090001-failed', '20261130-090003-conflict', '20261130-090004-auto', '20261130-090008-waits']);
  const b = desk(s, ['--project', s.repoB]).items.map(i => i.id).sort();
  assert.deepEqual(b, ['20261130-090002-scope', '20261130-090005-fallback']);
  assert.equal(desk(s, ['--project', path.join(s.repoA, 'sub')]).items.length, 1);
});

test('desk ack <id> and --all: hidden afterwards, atomic file with mode 0600, entries older than 30 days pruned, a bad id refused', () => {
  const s = sandbox(); fill(s);
  const ackFile = path.join(s.wk, 'bridge', 'desk-ack.json');
  fs.mkdirSync(path.dirname(ackFile), { recursive: true });
  fs.writeFileSync(ackFile, JSON.stringify({ acks: { 'failed:gone:a1': iso(-31 * 24 * H), 'failed:kept:a1': iso(-29 * 24 * H) } }));
  let r = s.run(['desk', 'ack', '20261130-090004-auto']);
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /Acknowledged 1 desk item\./);
  assert.ok(!desk(s).items.some(i => i.id === '20261130-090004-auto'));
  assert.equal(desk(s).items.length, 7);
  const j = JSON.parse(fs.readFileSync(ackFile, 'utf8'));
  assert.ok(j.acks['merged:20261130-090004-auto']);
  assert.ok(j.acks['failed:kept:a1'] && !j.acks['failed:gone:a1'], 'over 30 days pruned, under 30 days kept');
  assert.equal(fs.statSync(ackFile).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(ackFile)).filter(n => n.endsWith('.tmp')), [], 'no temporary file left');
  // --all with --project only acknowledges that project.
  r = s.run(['desk', 'ack', '--all', '--project', s.repoB]);
  assert.match(r.stdout, /Acknowledged 2 desk items\./);
  assert.equal(desk(s).items.length, 5);
  r = s.run(['desk', 'ack', '--all']);
  assert.match(r.stdout, /Acknowledged 5 desk items\./);
  assert.equal(s.run(['desk', '--brief']).stdout, '');
  assert.match(s.run(['desk', 'ack', '--all']).stdout, /Nothing on the desk matched/);
  r = s.run(['desk', 'ack', '../etc']);
  assert.equal(r.status, 2); assert.match(r.stderr, /usage: wk-bridge/);
  // A task that comes back on another list (a new attempt that fails again) is new on the desk.
  s.task('20261130-090001-failed', { status: 'failed', done_at: iso(-0.5 * H), attempt: 2 });
  assert.deepEqual(desk(s).items.map(i => i.id), ['20261130-090001-failed']);
});

test('desk is read-only apart from the acks: no task file and no other bridge file changes', () => {
  const s = sandbox(); fill(s);
  const before = treeHash(s.wk);
  for (const a of [['desk'], ['desk', '--json'], ['desk', '--brief'], ['desk', '--project', s.repoA]]) assert.equal(s.run(a).status, 0);
  assert.equal(treeHash(s.wk), before);
});

function waitClaude(s, max = '0.03') {
  return new Promise(resolve => {
    const p = spawn(process.execPath, [BRIDGE, 'wait', '--for', 'claude', '--max', max], { env: s.env(), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = ''; p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { err += d; });
    p.on('close', code => resolve({ code, out, err }));
  });
}

test('wait --for claude returns on a desk item, once per item (claimed as desk:<key>); acknowledged items never wake it', async () => {
  const s = sandbox();
  s.task('20261130-090004-auto', { status: 'merged', merged_by: 'auto', merged_at: iso(-3 * H) });
  let r = await waitClaude(s);
  assert.equal(r.code, 0, r.err);
  const line = JSON.parse(r.out.trim());
  assert.deepEqual(line, { kind: 'desk', id: '20261130-090004-auto', title: 'Task 20261130-090004-auto', repo: s.repoA, list: 'merged', command: 'wk-task undo 20261130-090004-auto' });
  r = await waitClaude(s);
  assert.equal(r.code, 1, 'the same item does not wake Claude twice');
  // Even after the claim went stale (15 minutes), the item does not wake Claude again.
  const claims = path.join(s.wk, 'bridge', 'claims');
  const old = new Date(Date.now() - 20 * 60e3);
  for (const n of fs.readdirSync(claims)) fs.utimesSync(path.join(claims, n), old, old);
  r = await waitClaude(s);
  assert.equal(r.code, 1);
  // A new item wakes it; an acknowledged one does not.
  s.task('20261130-090013-ackd', { status: 'failed', done_at: iso(-1 * H) });
  assert.equal(s.run(['desk', 'ack', '20261130-090013-ackd']).status, 0);
  r = await waitClaude(s);
  assert.equal(r.code, 1);
  s.task('20261130-090014-new', { status: 'conflict', done_at: iso(-0.2 * H) });
  r = await waitClaude(s);
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out.trim()).id, '20261130-090014-new');
  // The kill switch still ends the wait first.
  fs.writeFileSync(path.join(s.wk, 'KILL'), '');
  s.task('20261130-090015-new2', { status: 'failed', done_at: iso(-0.2 * H) });
  r = await waitClaude(s);
  assert.equal(r.code, 2);
});

test('wait --for gemini never returns on a desk item', async () => {
  const s = sandbox(); fill(s);
  const r = await new Promise(resolve => {
    const p = spawn(process.execPath, [BRIDGE, 'wait', '--for', 'gemini', '--max', '0.03'], { env: s.env(), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; p.stdout.on('data', d => { out += d; }); p.on('close', code => resolve({ code, out }));
  });
  // Queued work may wake Gemini; a desk item never does.
  if (r.code === 0) assert.notEqual(JSON.parse(r.out.trim()).kind, 'desk');
  else assert.equal(r.code, 1);
});
