// P2-295: the 10% cap covers every automatic steward visit and the usage probe (maintenance.scope "all", the shipped default), and tasks are
// outside it. The owner's rule of 29 Nov 2026: automatic improvement and wake-ups get 10% of the week; a task has no limit.
// The earlier P2-273 rule (scope "own") keeps its own file, test/p2-273-upkeep.test.mjs. Everything runs in temp folders.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkWorld, env, cleanup, withOldPace, NOW0, WEEK_START, HOUR, DAY, iso, ROOT } from './fixtures/world.mjs';

const w0 = mkWorld({ projects: ['watchkeeper', 'alpha', 'beta'] });
for (const k of Object.keys(process.env)) if (/^ANTHROPIC_/.test(k) || /^CLAUDE_CODE_USE_/.test(k) || k === 'CLAUDE_PLUGIN_ROOT') delete process.env[k];
Object.assign(process.env, env(w0));
const S = await import('../bin/steward-lib.mjs');
const temps = [];
after(() => { cleanup(); for (const d of temps) fs.rmSync(d, { recursive: true, force: true }); });

const WEEKLY = 20.94, CAP = 0.1 * WEEKLY;
const row = r => JSON.stringify({ model: 'x', turns: 1, ...r });
const put = rows => fs.writeFileSync(w0.ledger, rows.map(row).join('\n') + '\n');
const at = h => iso(WEEK_START + h * HOUR);
const st = { held: [], finished: [], counted: [], started: new Map() };
const read = () => { const cfg = S.loadConfig(), pj = S.loadProjects(); return { cfg, pj, up: S.upkeepReading(cfg, NOW0, null, pj.projects) }; };
const WHY = /^automatic wake-ups and upkeep have used 11% of the week \(max 10%\)$/;
const OVER = [{ at: at(10), item: 'steward:alpha', cost_usd: 1.5 }, { at: at(11), item: 'steward:beta', cost_usd: 0.7 }];

test('the shipped scope is "all" and the share is 10% of the week', () => {
  const shipped = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'steward.json'), 'utf8')).maintenance;
  assert.equal(shipped.scope, 'all'); assert.equal(shipped.maxWeekShare, 0.1);
  const cfg = S.loadConfig();
  assert.equal(cfg.maintenance.scope, 'all'); assert.equal(S.upkeepAll(cfg), true);
});

test('every automatic visit counts, whatever the project, with the probe; other spending does not', () => {
  put([
    { at: at(10), item: 'steward:watchkeeper', cost_usd: 0.5 }, { at: at(11), item: 'steward:alpha', cost_usd: 0.7 }, { at: at(12), item: 'steward:probe', cost_usd: 0.2 },
    { at: at(13), item: 'steward:a-project-no-longer-listed', cost_usd: 0.3 },
    { at: at(14), item: 'task:20261130-000000-build', cost_usd: 9 }, { at: at(15), item: 'ask:gemini', cost_usd: 4 }, { at: at(16), cost_usd: 3 },
    { at: iso(WEEK_START - DAY), item: 'steward:alpha', cost_usd: 5 },
  ]);
  const { cfg, pj, up } = read();
  assert.ok(Math.abs(up.spentUsd - 1.7) < 1e-9, String(up.spentUsd)); assert.ok(Math.abs(up.capUsd - CAP) < 1e-9);
  assert.equal(up.scope, 'all'); assert.equal(up.over, false);
  for (const p of pj.projects) assert.equal(S.isUpkeepProject(cfg, p), true, p.id);
  const r = S.applyUpkeepCap(S.eligibleProjects(pj.projects, st, NOW0), cfg, NOW0, null, pj.projects);
  assert.deepEqual(r.el.list.map(p => p.id).sort(), ['alpha', 'beta', 'watchkeeper'], 'under the share every project stays eligible');
});

test('when the share is used every project waits, with the reason in plain words', () => {
  put(OVER);
  const { cfg, pj, up } = read();
  assert.equal(up.over, true); assert.ok(up.share > 0.1);
  const r = S.applyUpkeepCap(S.eligibleProjects(pj.projects, st, NOW0), cfg, NOW0, null, pj.projects);
  assert.deepEqual(r.el.list, []);
  for (const id of ['watchkeeper', 'alpha', 'beta']) assert.match(r.el.skipped.find(x => x.id === id).why, WHY, id);
});

test('the tick holds an automatic visit once the share is used: unnamed or named, forced or not; under the share it runs', async () => {
  put(OVER);
  const plain = await S.tick({ dryRun: true });
  assert.equal(plain.held, 'pace', JSON.stringify(plain)); assert.match(plain.detail, WHY); assert.equal(plain.code, 3);
  const forced = await S.tick({ force: true, dryRun: true });
  assert.equal(forced.held, 'pace', JSON.stringify(forced)); assert.match(forced.detail, WHY);
  for (const id of ['alpha', 'watchkeeper']) {
    const named = await S.tick({ force: true, dryRun: true, project: id });
    assert.equal(named.held, 'pace', JSON.stringify(named)); assert.match(named.detail, WHY); assert.equal(named.project, id);
  }
  put([{ at: at(10), item: 'steward:alpha', cost_usd: 0.5 }]);
  const under = await S.tick({ force: true, dryRun: true, project: 'alpha' });
  assert.notEqual(under.held, 'pace', JSON.stringify(under));
  const underPlain = await S.tick({ force: true, dryRun: true });
  assert.notEqual(underPlain.held, 'pace', JSON.stringify(underPlain));
});

test('a held visit makes no call: the fake program is never started', async () => {
  put(OVER);
  const before = fs.existsSync(w0.fakeLog) ? fs.readFileSync(w0.fakeLog, 'utf8') : '';
  const r = await S.tick({ force: true });
  assert.equal(r.held, 'pace', JSON.stringify(r)); assert.match(r.detail, WHY);
  const afterLog = fs.existsSync(w0.fakeLog) ? fs.readFileSync(w0.fakeLog, 'utf8') : '';
  assert.equal(afterLog, before, 'neither a visit nor a usage probe was started');
});

test('scope "own" in the owner file brings the P2-273 rule back', () => {
  const keep = fs.readFileSync(w0.ownerConfig, 'utf8');
  try {
    fs.writeFileSync(w0.ownerConfig, JSON.stringify(withOldPace({ maintenance: { scope: 'own' } })));
    put([{ at: at(10), item: 'steward:watchkeeper', cost_usd: 1.5 }, { at: at(11), item: 'steward:probe', cost_usd: 0.7 }, { at: at(12), item: 'steward:alpha', cost_usd: 9 }]);
    const { cfg, pj, up } = read();
    assert.equal(S.upkeepAll(cfg), false); assert.equal(up.scope, 'own');
    assert.ok(Math.abs(up.spentUsd - 2.2) < 1e-9, 'the visit to alpha is not counted'); assert.equal(up.over, true);
    const r = S.applyUpkeepCap(S.eligibleProjects(pj.projects, st, NOW0), cfg, NOW0, null, pj.projects);
    assert.deepEqual(r.el.list.map(p => p.id).sort(), ['alpha', 'beta']);
    assert.match(r.el.skipped.find(x => x.id === 'watchkeeper').why, /^upkeep cap: 11% of the week used \(max 10%\)$/);
  } finally { fs.writeFileSync(w0.ownerConfig, keep); }
  assert.equal(S.upkeepAll(S.loadConfig()), true, 'the world is back on the shipped scope');
});

test('validateConfig: the scope is "all" or "own"; a config without the key stays valid', () => {
  const ok = S.loadConfig();
  const bad = f => { const c = JSON.parse(JSON.stringify(ok)); f(c.maintenance); try { S.validateConfig(c); return null; } catch (e) { return String(e.message); } };
  assert.match(bad(m => { m.scope = 'everything'; }), /maintenance\.scope/);
  assert.match(bad(m => { m.scope = 1; }), /maintenance\.scope/);
  assert.equal(bad(m => { m.scope = 'own'; }), null);
  assert.equal(bad(m => { delete m.scope; }), null);
});

test('wk status says that automatic wake-ups wait, and its JSON carries the scope', () => {
  put(OVER);
  const e = env(w0), run = a => spawnSync(process.execPath, [path.join(ROOT, 'bin', 'wk-status.mjs'), ...a], { env: e, encoding: 'utf8', timeout: 90000 });
  const t = run([]);
  assert.match(t.stdout, /Upkeep {6}: US\$2\.20 of US\$2\.09 this week \(11% of the week; cap 10%; reached, automatic wake-ups wait until the week resets\)/, t.stdout + t.stderr);
  const j = JSON.parse(run(['--json']).stdout);
  assert.equal(j.watchkeeper.upkeep.scope, 'all'); assert.equal(j.watchkeeper.upkeep.over, true);
});

test('tasks are outside the cap: with the share used many times over, a queued task is still handed out', () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wk-upkeep-task-'))); temps.push(base);
  const home = path.join(base, 'home'), wk = path.join(home, '.wk'), repo = path.join(base, 'repo'), proj = path.join(base, 'proj');
  for (const d of [wk, repo, proj]) fs.mkdirSync(d, { recursive: true });
  const gitcfg = path.join(base, 'gitconfig');
  fs.writeFileSync(gitcfg, '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n');
  const e = { ...process.env, HOME: home, WK_HOME: wk, CLAUDE_PROJECT_DIR: proj, GIT_CONFIG_GLOBAL: gitcfg, GIT_CONFIG_NOSYSTEM: '1' };
  for (const k of ['WK_ORCHESTRATION', 'CLAUDE_PLUGIN_ROOT', 'WK_LANE', 'WK_QUARANTINE', 'WK_POLICY_SHA256', 'WK_STEWARD_DIR', 'WK_STEWARD_CONFIG', 'WK_PROJECTS', 'WK_LEDGER', 'WK_NOW']) delete e[k];
  const g = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', env: e }).trim();
  g('init', '-q'); fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n'); g('add', '-A'); g('commit', '-q', '-m', 'init');
  // the steward's own ledger of this home says the automatic share is used five times over, this very hour
  fs.writeFileSync(path.join(wk, 'ledger.jsonl'), [1, 2, 3, 4, 5].map(() => row({ at: new Date().toISOString(), item: 'steward:alpha', cost_usd: CAP })).join('\n') + '\n');
  const task = a => spawnSync(process.execPath, [path.join(ROOT, 'bin', 'wk-task.mjs'), ...a], { cwd: proj, env: e, encoding: 'utf8', input: '', timeout: 90000 });
  const add = task(['add', '--repo', repo, '--title', 'Build the feature', '--text', 'Do: build the feature', '--from', 'owner']);
  assert.equal(add.status, 0, add.stdout + add.stderr);
  const take = task(['take', '--json']);
  assert.equal(take.status, 0, take.stdout + take.stderr);
  assert.equal(JSON.parse(take.stdout).id, add.stdout.trim(), 'the task is handed out');
});
