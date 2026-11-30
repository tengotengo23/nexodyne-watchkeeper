// P2-295 part I: wk-takeover maps `wk-task take` exit 7 (work already in flight) to a plain "in flight" answer, never an error.
// Temporary WK_HOME only; no network, no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { takeFailed, TAKE_IN_FLIGHT } from '../bin/wk-takeover.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TAKEOVER = path.join(root, 'bin', 'wk-takeover.mjs');

test('take exit 7 is an "in flight" answer (no error field, exit 7 kept); other exits stay errors', () => {
  // The mapper: 7 is in flight, everything else is unchanged.
  assert.equal(TAKE_IN_FLIGHT, 7);
  const f = takeFailed({ status: 7, stderr: '3 tasks are in flight (config max_in_flight 3): a, b, c. Finish it first.\nmore' });
  assert.deepEqual(f, { ok: false, code: 7, kind: 'in-flight', in_flight: true, message: '3 tasks are in flight (config max_in_flight 3): a, b, c. Finish it first.' });
  assert.ok(!('error' in f));
  assert.deepEqual(takeFailed({ status: 4, stderr: 'cap' }), { ok: false, code: 4, error: 'cap' });
  assert.deepEqual(takeFailed(Object.assign(new Error('Command failed: wk-task take'), { status: 5, stderr: '' })), { ok: false, code: 5, error: 'Command failed: wk-task take' });
  assert.equal(takeFailed(new Error('boom')).code, 1);

  // End to end: three taken tasks fill max_in_flight (3); a queued one waits. Both take paths answer "in flight".
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p295-takeover-'));
  const wk = path.join(dir, 'wk'); const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const now = new Date().toISOString();
  const task = (id, meta) => { const d = path.join(wk, 'tasks', id); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'meta.json'), JSON.stringify({ id, title: id, repo, kind: 'code', created_at: now, attempt: 1, ...meta })); };
  for (const n of ['a', 'b', 'c']) task(`20261130-100000-busy-${n}`, { status: 'taken', taken_at: now });
  task('20261130-100001-next', { status: 'queued' });
  const env = { PATH: process.env.PATH, HOME: dir, WK_HOME: wk };
  for (const extra of [[], ['--run', 'new']]) {
    const j = spawnSync(process.execPath, [TAKEOVER, 'brief', '--claim', '--cwd', repo, '--engine', 'antigravity', '--json', ...extra], { env, encoding: 'utf8', timeout: 60000 });
    assert.equal(j.status, 7, j.stderr);
    const r = JSON.parse(j.stdout);
    assert.equal(r.kind, 'in-flight'); assert.equal(r.in_flight, true); assert.ok(!('error' in r));
    assert.match(r.message, /in flight \(config max_in_flight 3\)/);
    const t = spawnSync(process.execPath, [TAKEOVER, 'brief', '--claim', '--cwd', repo, '--engine', 'antigravity', ...extra], { env, encoding: 'utf8', timeout: 60000 });
    assert.equal(t.status, 7);
    assert.match(t.stdout, /^In flight: 3 tasks are in flight/);
    assert.equal(t.stderr, '');
  }
  // Nothing was taken: the queued task is still queued.
  assert.equal(JSON.parse(fs.readFileSync(path.join(wk, 'tasks', '20261130-100001-next', 'meta.json'), 'utf8')).status, 'queued');
});
