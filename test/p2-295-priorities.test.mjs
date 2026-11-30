import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { run } from '../bin/wk-priorities.mjs';
import { ranking, rank, parseLog, sessions } from '../bin/priorities-lib.mjs';

const NOW = new Date('2026-11-30T12:00:00Z');
const at = (daysAgo, min = 0) => new Date(NOW.getTime() - daysAgo * 86400e3 + min * 60e3).toISOString();
function repo() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'p295p-'));
  process.env.WK_HOME = path.join(home, 'wk');
  const dir = path.join(home, 'repo'); fs.mkdirSync(dir);
  const git = (args, date) => { const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' } }); assert.equal(r.status, 0, r.stderr); };
  const commit = (files, date) => { for (const f of files) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.appendFileSync(path.join(dir, f), date + '\n'); } git(['add', '.'], date); git(['commit', '-m', 'c'], date); };
  git(['init', '-q', '-b', 'main'], at(60));
  return { dir, commit };
}

test('parseLog and the 30-minute session rule', () => {
  const c = parseLog('@@1000000000\nalpha/a.txt\nroot.txt\nworklog/x.md\n\n@@1000001000\nalpha/b.txt\nbeta/c.txt\n\n@@1000010000\nbeta/d.txt\n');
  assert.deepEqual([...c[0].folders], ['alpha']);
  const s = sessions(c);
  assert.equal(s.length, 2);
  assert.deepEqual([...s[0].folders].sort(), ['alpha', 'beta']);
  assert.equal(Math.round(s[0].minutes), 32);   // 1000 s span = 16.7 min + 15 lead-in
});

test('ranking: 7-day weight, left-out folders, quiet, reasons', () => {
  const { dir, commit } = repo();
  commit(['old/a.txt', 'worklog/n.md', 'root.txt', '.github/workflows/ci.yml'], at(25));
  commit(['old/b.txt'], at(25, 6));
  commit(['recent/a.txt'], at(3)); commit(['recent/b.txt'], at(3, 20));
  commit(['mid/a.txt'], at(12, 0)); commit(['mid/b.txt'], at(12, 10));
  const r = ranking(dir, { now: NOW });
  const names = r.places.map(p => p.folder);
  assert.ok(!names.includes('worklog'));
  assert.ok(!names.includes('.github'), 'hidden folders hold tool settings, not projects');
  assert.equal(names[0], 'recent');                 // 7-day sessions count 3x
  const old = r.places.find(p => p.folder === 'old');
  assert.equal(old.quiet, true);
  assert.match(r.places[0].reason, /h in 7 days, 2 files changed/);
  const mid = r.places.find(p => p.folder === 'mid');
  assert.ok(r.places[0].score > mid.score && mid.score > old.score);
  assert.match(mid.reason, /^no work in 7 days/);
});

test('one mass change never outvotes this week\'s work, and the hours are worded as an estimate', () => {
  const { dir, commit } = repo();
  // 400 files in one commit 20 days ago, plus long sessions then: a big score, but nothing this week
  commit(Array.from({ length: 400 }, (_, i) => `mass/f${i}.txt`), at(20));
  for (let i = 1; i <= 8; i++) commit(['mass/f0.txt'], at(20, i * 25));
  commit(['week/a.txt'], at(2)); commit(['week/b.txt'], at(2, 10));
  // "long" has a long session 15 days ago and one small commit this week: a bigger score than "week", less time this week
  for (let i = 0; i <= 8; i++) commit(['long/a.txt'], at(15, i * 25));
  commit(['long/b.txt'], at(1));
  const r = ranking(dir, { now: NOW });
  const mass = r.places.find(p => p.folder === 'mass'), week = r.places.find(p => p.folder === 'week'), long = r.places.find(p => p.folder === 'long');
  assert.deepEqual(r.places.map(p => p.folder), ['week', 'long', 'mass']);
  assert.ok(long.score > week.score && week.minutes7 > long.minutes7, 'this week\'s time decides before the score');
  assert.ok(mass.score > week.score, 'the order comes from the 7-day rule, not from a bigger score');
  assert.equal(mass.files30, 400);
  assert.ok(mass.score <= mass.minutes30 + 60 + 30 + 1, 'each file count adds 60 at most');
  assert.match(week.reason, /^about [\d.]+ h in 7 days, 2 files changed$/);
  assert.match(mass.reason, /^no work in 7 days; about [\d.]+ h in 30 days, 400 files changed in 30 days$/);
});

test('overrule wins, shows "set by you", auto removes it; rank() is exported', () => {
  const { dir, commit } = repo();
  commit(['hot/a.txt'], at(1)); commit(['cold/a.txt'], at(20));
  let o = '';
  assert.equal(run(['set', 'cold', 'place', '--project', dir], { now: NOW, out: s => { o += s; } }), 0);
  assert.equal(ranking(dir, { now: NOW }).places[0].folder, 'cold');
  assert.match(ranking(dir, { now: NOW }).places[0].reason, /^set by you: place/);
  assert.equal(rank('cold', { repo: dir, now: NOW }).rank, 1);
  run(['set', 'hot', 'park', '--project', dir], { out: () => {} });
  assert.equal(ranking(dir, { now: NOW }).places.at(-1).folder, 'hot');
  run(['set', 'cold', 'auto', '--project', dir], { out: () => {} });
  run(['set', 'hot', 'auto', '--project', dir], { out: () => {} });
  assert.equal(ranking(dir, { now: NOW }).places[0].folder, 'hot');
  assert.equal(run(['set', 'x', 'bogus', '--project', dir], { out: () => {} }), 2);
  o = ''; assert.equal(run(['--json', '--project', dir], { now: NOW, out: s => { o += s; } }), 0);
  assert.ok(JSON.parse(o).places.length >= 2);
});

test('read-only: the repo is unchanged and a non-repo fails with 1', () => {
  const { dir, commit } = repo(); commit(['a/x.txt'], at(1));
  const head = spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout;
  ranking(dir, { now: NOW });
  assert.equal(spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout, head);
  assert.equal(spawnSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf8' }).stdout, '');
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'p295np-'));
  assert.equal(run(['--project', plain], { out: () => {} }), 1);
});
