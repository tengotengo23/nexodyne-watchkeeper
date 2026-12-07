// P2-306: the daily skill check calls no model, runs once a day and reports in one status line.
// The owner, 7 Dec 2026: "check for new quality skills once per day with simple programatic way not to waste
// tokens" and "everything runs smoothly and never wastes any tokens".
// Everything runs in a temporary HOME and WK_HOME with a fake launchctl; no network (a dead proxy, --max-new 0).
import nodeTest, { after } from 'node:test';
const UNIX_ONLY = process.platform === 'win32' && 'needs sh stub scripts (launchctl, python, model CLIs), which Windows does not run';
const test = UNIX_ONLY ? (name, o, f) => nodeTest(name, { ...(typeof o === 'object' && o ? o : {}), skip: UNIX_ONLY }, typeof o === 'function' ? o : f) : nodeTest;
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { gateSummary, GATE_DEFAULTS, readGateConfig } from '../bin/wk-skill-sync.mjs';

const ROOT = path.resolve('.');
const BIN = path.join(ROOT, 'bin', 'wk-skill-sync.mjs');
const VAULT_PY = path.join(ROOT, 'reprompt', 'scripts', 'skill_vault.py');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wk-p2-306-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const MODEL_BINS = ['claude', 'gemini', 'agy', 'codex', 'antigravity'];

function setup(name, { fakePython = false } = {}) {
  const dir = path.join(TMP, name);
  const wk = path.join(dir, '.wk');
  const vault = path.join(dir, 'vault');
  const agents = path.join(dir, 'LaunchAgents');
  const bin = path.join(dir, 'fakebin');
  for (const d of [wk, vault, agents, bin]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(vault, 'sources.json'), JSON.stringify({ version: 2, repos: [] }));
  const marker = path.join(dir, 'model.calls');
  for (const b of MODEL_BINS) {
    fs.writeFileSync(path.join(bin, b), `#!/bin/sh\necho "${b} $@" >> '${marker}'\nexit 0\n`, { mode: 0o755 });
  }
  const lcCalls = path.join(dir, 'launchctl.calls');
  const launchctl = path.join(dir, 'launchctl');
  fs.writeFileSync(launchctl, `#!/bin/sh\necho "$@" >> '${lcCalls}'\nexit 0\n`, { mode: 0o755 });
  const pyCalls = path.join(dir, 'python.calls');
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    HOME: dir,
    WK_HOME: wk,
    REPROMPT_SKILL_VAULT_DIR: vault,
    REPROMPT_INCLUDE_LOCAL_SKILLS: '0',
    WK_LAUNCH_AGENTS: agents,
    WK_LAUNCHCTL: launchctl,
    WK_LAUNCHCTL_PAUSE_MS: '0',
    GITHUB_TOKEN: '',
    // No network: anything that tries goes to a closed local port.
    HTTPS_PROXY: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9',
    HTTP_PROXY: 'http://127.0.0.1:9', http_proxy: 'http://127.0.0.1:9', NO_PROXY: '', no_proxy: '',
  };
  if (fakePython) {
    const py = path.join(dir, 'python3');
    fs.writeFileSync(py, `#!/bin/sh\necho "$@" >> '${pyCalls}'\necho '{"ok": true, "skill_count": 0, "total_repos": 0, "added_repos": [], "model_calls": 0}'\nexit 0\n`, { mode: 0o755 });
    env.WK_PYTHON = py;
  } else {
    delete env.WK_PYTHON;
  }
  const run = (...args) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env, timeout: 120000 });
  const lines = f => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean) : []);
  return {
    dir, wk, vault, agents, env, run,
    statusFile: path.join(wk, 'skill-sync.json'),
    pausedFile: path.join(wk, 'skill-sync.paused'),
    plist: path.join(agents, 'com.nexodyne.watchkeeper-skill-sync.plist'),
    modelCalls: () => lines(marker),
    pythonCalls: () => lines(pyCalls),
    launchctlCalls: () => lines(lcCalls),
  };
}

test('the scheduled and forced runs spawn no model CLI (claude, gemini, agy, codex) and record model_calls 0', () => {
  const t = setup('zero-model');
  const daily = t.run('run', '--daily', '--no-clone', '--max-new', '0', '--json');
  assert.equal(daily.status, 0, daily.stderr);
  const d = JSON.parse(daily.stdout);
  assert.equal(d.ok, true);
  assert.equal(d.model_calls, 0);
  const st = JSON.parse(fs.readFileSync(t.statusFile, 'utf8'));
  assert.equal(st.model_calls, 0);
  assert.ok(Number(st.last_good_run_epoch) > 0, 'a good run is dated');

  const forced = t.run('run', '--force', '--max-new', '0', '--json');
  assert.equal(forced.status, 0, forced.stderr);
  assert.equal(JSON.parse(forced.stdout).model_calls, 0);
  assert.deepEqual(t.modelCalls(), [], 'no model CLI was started');
});

test('the scheduled path has no code that starts a model: Python only runs git, Node only python and launchctl', () => {
  const py = fs.readFileSync(VAULT_PY, 'utf8');
  const spawns = py.split('\n').filter(l => /\bsubprocess\.(run|Popen|call|check_call|check_output)\b|\bos\.(system|popen|exec\w*|spawn\w*)\(/.test(l));
  for (const l of spawns) assert.fail(`skill_vault.py starts a process outside run_git/run_cli_isolated: ${l.trim()}`);
  const gitFn = py.slice(py.indexOf('def run_git('), py.indexOf('\ndef ', py.indexOf('def run_git(') + 10));
  assert.match(gitFn, /hardened = \[\s*"git",/, 'run_git always runs git');
  const callers = [...py.matchAll(/\brun_cli_isolated\(\s*([^,\n]+)/g)].map(m => m[1].trim());
  for (const c of callers) assert.ok(['hardened', 'cmd', 'args'].includes(c) || /^\[?\s*"git"/.test(c), `run_cli_isolated caller: ${c}`);

  const node = fs.readFileSync(BIN, 'utf8');
  for (const b of MODEL_BINS) {
    assert.doesNotMatch(node, new RegExp(`runGrouped\\(\\s*['"\`]${b}['"\`]`), `wk-skill-sync starts ${b}`);
  }
  assert.doesNotMatch(node, /from 'node:child_process'/, 'children only through the process-group runner');
  assert.doesNotMatch(node, /\b(askClaude|runClaude|runGemini|wk-claude|claude -p)\b/);
});

test('the Node side skips a scheduled run within 20 hours of a good run, before Python; after 20 hours it runs', () => {
  const t = setup('skip', { fakePython: true });
  const now = Date.now() / 1000;
  fs.writeFileSync(t.statusFile, JSON.stringify({ ok: true, last_good_run_epoch: now - 3600, skill_count: 5 }));
  const r = t.run('run', '--daily', '--json');
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.reason, 'already_synced_today');
  assert.equal(out.model_calls, 0);
  assert.deepEqual(t.pythonCalls(), [], 'no Python inside the window');

  fs.writeFileSync(t.statusFile, JSON.stringify({ ok: true, last_good_run_epoch: now - 21 * 3600 }));
  const late = t.run('run', '--daily', '--json');
  assert.equal(late.status, 0, late.stderr);
  assert.equal(t.pythonCalls().length, 1);
  assert.match(t.pythonCalls()[0], /discover-trending --sync --json --max-new 6 --min-stars 300 --daily/);

  fs.writeFileSync(t.statusFile, JSON.stringify({ ok: true, last_good_run_epoch: now - 60 }));
  const forced = t.run('run', '--force', '--json');
  assert.equal(forced.status, 0, forced.stderr);
  assert.equal(t.pythonCalls().length, 2, 'a person\'s forced run still runs');
  assert.match(t.pythonCalls()[1], /--force/);
  assert.deepEqual(t.modelCalls(), []);
});

test('config/skill-gate.json sets the daily limits; a missing file keeps the defaults', () => {
  const cfg = readGateConfig({ env: { ...process.env, WK_SKILL_GATE_CONFIG: '' } });
  assert.deepEqual(cfg, { skip_hours: 20, max_new_per_day: 6, min_stars: 300, time_cap_s: 240 });
  assert.deepEqual(readGateConfig({ env: { WK_SKILL_GATE_CONFIG: path.join(TMP, 'none.json') } }), { ...GATE_DEFAULTS });
  const f = path.join(TMP, 'gate.json');
  fs.writeFileSync(f, JSON.stringify({ skip_hours: 12, min_stars: 'x' }));
  assert.equal(readGateConfig({ env: { WK_SKILL_GATE_CONFIG: f } }).skip_hours, 12);
  assert.equal(readGateConfig({ env: { WK_SKILL_GATE_CONFIG: f } }).min_stars, 300);
});

test('gateSummary and `status` show acknowledged N, held M and the main reasons on one line', () => {
  const st = {
    acknowledged: 2, acknowledged_total: 9, held: 3,
    held_reasons: { 'a/x': ['12 stars, needs 300', 'archived'], 'b/y': ['40 stars, needs 300'], 'c/z': ['prompt_injection: skills/q/SKILL.md'] },
  };
  assert.equal(gateSummary(st), 'acknowledged 9 (+2 last run), held 3 (stars, needs 300 x2; archived; prompt_injection)');
  assert.equal(gateSummary({}), 'acknowledged 0 (+0 last run), held 0');

  const t = setup('status');
  fs.writeFileSync(t.statusFile, JSON.stringify({ ok: true, last_sync_at: '2026-12-07T08:00:00Z', ...st }));
  const r = t.run('status');
  assert.equal(r.status, 0, r.stderr);
  const line = r.stdout.split('\n').find(l => l.includes('acknowledged 9'));
  assert.ok(line, r.stdout);
  assert.match(line, /held 3 \(stars, needs 300 x2; archived; prompt_injection\)/);
  const js = JSON.parse(t.run('status', '--json').stdout);
  assert.equal(js.model_calls, 0);
  assert.equal(js.held, 3);
  assert.deepEqual(js.held_reasons['b/y'], ['40 stars, needs 300']);
});

test('enableDailySkillCheck: resume, install and links with an undo for each; a second call changes nothing', () => {
  const t = setup('enable', { fakePython: true });
  assert.equal(t.run('pause').status, 0);
  assert.ok(fs.existsSync(t.pausedFile));
  const call = () => {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e',
      `import { enableDailySkillCheck } from ${JSON.stringify(BIN)}; console.log(JSON.stringify(enableDailySkillCheck()));`],
    { encoding: 'utf8', env: t.env, timeout: 60000 });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout.trim().split('\n').pop());
  };
  const first = call();
  assert.equal(first.ok, true, first.message);
  assert.deepEqual(first.changed, ['resume', 'install', 'install-links']);
  assert.equal(first.undo.length, 3);
  assert.match(first.undo[0], /^wk-skill-sync pause --on 2026-11-23 --ref P2-272/);
  assert.match(first.undo[2], /uninstall-links/);
  assert.ok(!fs.existsSync(t.pausedFile), 'resumed');
  assert.ok(fs.existsSync(t.plist), 'the daily job is installed');
  assert.match(fs.readFileSync(t.plist, 'utf8'), /--daily/);
  assert.ok(t.launchctlCalls().length > 0, 'the fake launchctl was used');

  const second = call();
  assert.equal(second.ok, true, second.message);
  assert.deepEqual(second.changed, []);
  assert.deepEqual(second.undo, []);
  assert.match(second.message, /already on/);
  assert.deepEqual(t.modelCalls(), []);
});
