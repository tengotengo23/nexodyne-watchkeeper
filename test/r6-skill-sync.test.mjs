// P2-305 R6: the owner's pause of the daily skill sync (23 Nov, P2-272) holds.
// `wk-skill-sync pause` writes $WK_HOME/skill-sync.paused; while it exists the scheduled run exits at once,
// `install` refuses (fake launchctl: never called) and `status` says "paused by the owner on 23 Nov (P2-272)".
// Everything runs in a temporary HOME and WK_HOME with a fake launchctl and a fake python.
import nodeTest, { after } from 'node:test';
// Like test/skill-sync.test.mjs (P2-282): these tests run sh stubs, which Windows does not run.
const UNIX_ONLY = process.platform === 'win32' && 'needs sh stub scripts (launchctl, python), which Windows does not run';
const test = UNIX_ONLY ? (name, o, f) => nodeTest(name, { ...(typeof o === 'object' && o ? o : {}), skip: UNIX_ONLY }, typeof o === 'function' ? o : f) : nodeTest;
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pauseText } from '../bin/wk-skill-sync.mjs';

const ROOT = path.resolve('.');
const BIN = path.join(ROOT, 'bin', 'wk-skill-sync.mjs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wk-r6-skillsync-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

// What `status` prints for the 23 Nov 2026 order: the year shows only once it is no longer the current year.
const PAUSED_TEXT = new Date().getFullYear() === 2026
  ? 'paused by the owner on 23 Nov (P2-272)'
  : 'paused by the owner on 23 Nov 2026 (P2-272)';

function setup(name) {
  const dir = path.join(TMP, name);
  const wk = path.join(dir, '.wk');
  const vault = path.join(dir, 'vault');
  const agents = path.join(dir, 'LaunchAgents');
  for (const d of [wk, vault, agents]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(vault, 'index.json'), JSON.stringify({ skill_count: 14, repo_count: 3 }));
  const lcCalls = path.join(dir, 'launchctl.calls');
  const pyCalls = path.join(dir, 'python.calls');
  const launchctl = path.join(dir, 'launchctl');
  fs.writeFileSync(launchctl, `#!/bin/sh\necho "$@" >> '${lcCalls}'\nexit 0\n`, { mode: 0o755 });
  const python = path.join(dir, 'python3');
  fs.writeFileSync(python, `#!/bin/sh\necho "$@" >> '${pyCalls}'\necho '{"ok": true, "skill_count": 14, "total_repos": 3, "added_repos": []}'\nexit 0\n`, { mode: 0o755 });
  const env = {
    ...process.env,
    HOME: dir,
    WK_HOME: wk,
    REPROMPT_SKILL_VAULT_DIR: vault,
    WK_LAUNCH_AGENTS: agents,
    WK_LAUNCHCTL: launchctl,
    WK_LAUNCHCTL_PAUSE_MS: '0',
    WK_PYTHON: python,
  };
  const run = (...args) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env, timeout: 60000 });
  const calls = f => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean) : []);
  return {
    dir, wk, agents, env, run,
    pausedFile: path.join(wk, 'skill-sync.paused'),
    plist: path.join(agents, 'com.nexodyne.watchkeeper-skill-sync.plist'),
    launchctlCalls: () => calls(lcCalls),
    pythonCalls: () => calls(pyCalls),
  };
}

test('pause writes ~/.wk/skill-sync.paused with the owner\'s 23 Nov order (P2-272); a second pause changes nothing', () => {
  const t = setup('pause');
  const r = t.run('pause');
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(t.pausedFile), 'the pause file exists');
  const rec = JSON.parse(fs.readFileSync(t.pausedFile, 'utf8'));
  assert.equal(rec.by, 'owner');
  assert.equal(rec.on, '2026-11-23');
  assert.equal(rec.ref, 'P2-272');
  assert.match(r.stdout, new RegExp(PAUSED_TEXT.replace(/[()]/g, '\\$&')));
  assert.match(r.stdout, /Undo: wk-skill-sync resume/);

  const before = fs.readFileSync(t.pausedFile, 'utf8');
  const again = t.run('pause', '--on', '2026-12-01', '--ref', 'P2-999');
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /already paused/);
  assert.equal(fs.readFileSync(t.pausedFile, 'utf8'), before, 'the first record stays');

  const bad = setup('pause-bad').run('pause', '--on', '23 Nov');
  assert.equal(bad.status, 2);
  assert.equal(t.launchctlCalls().length, 0, 'pause never calls launchctl');
});

test('while paused, the scheduled run exits at once: no python, no lock, no log, no status change', () => {
  const t = setup('run');
  const statusFile = path.join(t.wk, 'skill-sync.json');
  fs.writeFileSync(statusFile, JSON.stringify({ last_sync_at: '2026-12-05T09:00:00Z' }));
  const statusBefore = fs.readFileSync(statusFile, 'utf8');
  assert.equal(t.run('pause').status, 0);

  for (const args of [['run', '--daily'], ['run']]) {
    const r = t.run(...args);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`Skill sync ${PAUSED_TEXT.replace(/[()]/g, '\\$&')}: the scheduled run did nothing`));
  }
  const j = t.run('run', '--daily', '--json');
  assert.equal(j.status, 0, j.stderr);
  const out = JSON.parse(j.stdout);
  assert.equal(out.paused, true);
  assert.equal(out.reason, 'paused');

  assert.deepEqual(t.pythonCalls(), [], 'python was never started');
  assert.equal(fs.existsSync(path.join(t.wk, 'skill-sync.lock')), false, 'no lock taken');
  assert.equal(fs.existsSync(path.join(t.wk, 'skill-sync.log')), false, 'no log line');
  assert.equal(fs.readFileSync(statusFile, 'utf8'), statusBefore, 'skill-sync.json unchanged');

  // A forced run is a person's click (the panel's Sync button, `wk sync`): it still runs while paused.
  const forced = t.run('run', '--force', '--no-clone', '--json');
  assert.equal(forced.status, 0, forced.stderr);
  assert.equal(JSON.parse(forced.stdout).paused, undefined);
  assert.equal(t.pythonCalls().length, 1, 'the forced run started the (fake) python once');

  // Control: after resume, the same scheduled run reaches python, so the fake was live all along.
  assert.equal(t.run('resume').status, 0);
  const daily = t.run('run', '--daily', '--json');
  assert.equal(daily.status, 0, daily.stderr);
  assert.equal(t.pythonCalls().length, 2);
  assert.match(t.pythonCalls()[1], /discover-trending .*--daily/);
});

test('while paused, install refuses before any write or launchctl call; uninstall still works', () => {
  const t = setup('install');
  assert.equal(t.run('pause').status, 0);

  const r = t.run('install');
  assert.equal(r.status, 1);
  assert.match(r.stderr, new RegExp(`${PAUSED_TEXT.replace(/[()]/g, '\\$&')}, so the daily job was not installed`));
  assert.equal(fs.existsSync(t.plist), false, 'no plist written');
  assert.deepEqual(t.launchctlCalls(), [], 'the fake launchctl was never called');
  const j = t.run('install', '--json');
  assert.equal(j.status, 1);
  assert.equal(JSON.parse(j.stdout).state, 'paused');

  // An installed job (the 28 Nov rewrite) is left as it is by a refused install ...
  const old = '<plist>the job a setup put back</plist>\n';
  fs.writeFileSync(t.plist, old);
  assert.equal(t.run('install').status, 1);
  assert.equal(fs.readFileSync(t.plist, 'utf8'), old);
  assert.deepEqual(t.launchctlCalls(), []);
  assert.equal(fs.existsSync(path.join(t.wk, 'backups')), false, 'nothing backed up, nothing changed');

  // ... and the main tab's next step, uninstall, works while paused and backs the plist up.
  const u = t.run('uninstall', '--json');
  assert.equal(u.status, 0, u.stderr);
  const uj = JSON.parse(u.stdout);
  assert.equal(uj.state, 'removed');
  assert.equal(fs.existsSync(t.plist), false);
  assert.equal(fs.readFileSync(uj.backup, 'utf8'), old);
  assert.equal(t.launchctlCalls().length, 1);
  assert.match(t.launchctlCalls()[0], /^bootout gui\/\d+\/com\.nexodyne\.watchkeeper-skill-sync$/);

  // Control: after resume, install goes through the same fake (bootout, bootstrap).
  assert.equal(t.run('resume').status, 0);
  const ok = t.run('install', '--json');
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).state, 'installed');
  assert.ok(fs.existsSync(t.plist));
  assert.match(t.launchctlCalls().slice(1).join('\n'), /^bootout .*\nbootstrap gui\/\d+ .*\.plist$/);
});

test('status says "paused by the owner on 23 Nov (P2-272)" while the file exists, and not after resume', () => {
  const t = setup('status');
  const plain = t.run('status');
  assert.equal(plain.status, 0, plain.stderr);
  assert.doesNotMatch(plain.stdout, /paused/);
  assert.equal(JSON.parse(t.run('status', '--json').stdout).paused, null);

  assert.equal(t.run('pause').status, 0);
  const st = t.run('status');
  assert.equal(st.status, 0, st.stderr);
  assert.ok(st.stdout.includes(`Daily Trending Sync: ${PAUSED_TEXT} | scheduled=false`), st.stdout);
  const sj = JSON.parse(t.run('status', '--json').stdout);
  assert.deepEqual({ by: sj.paused.by, on: sj.paused.on, ref: sj.paused.ref }, { by: 'owner', on: '2026-11-23', ref: 'P2-272' });
  assert.equal(sj.paused_text, PAUSED_TEXT);

  const res = t.run('resume');
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Undo: wk-skill-sync pause --on 2026-11-23 --ref P2-272/);
  assert.equal(fs.existsSync(t.pausedFile), false);
  const backups = fs.readdirSync(path.join(t.wk, 'backups')).filter(f => f.startsWith('skill-sync.paused-'));
  assert.equal(backups.length, 1, 'resume keeps the pause record in backups');
  assert.doesNotMatch(t.run('status').stdout, /paused/);
  assert.equal(t.run('resume').stdout.trim(), 'Skill sync was not paused. Nothing was changed.');
});

test('any file at ~/.wk/skill-sync.paused counts, even an unreadable one; the Stop switch still wins', () => {
  const t = setup('junk');
  fs.writeFileSync(t.pausedFile, 'not json\n');
  const r = t.run('run', '--daily', '--json');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).paused, true);
  assert.equal(t.run('install').status, 1);
  assert.deepEqual(t.launchctlCalls(), []);
  assert.match(t.run('status').stdout, /Daily Trending Sync: paused by the owner \| scheduled=false/);
  assert.deepEqual(t.pythonCalls(), []);

  fs.writeFileSync(path.join(t.wk, 'KILL'), '');
  const k = t.run('run', '--daily', '--json');
  assert.equal(k.status, 3);
  assert.equal(JSON.parse(k.stdout).reason, 'kill_switch');
});

test('pauseText shows the year only when it is not the current one', () => {
  const p = { by: 'owner', on: '2026-11-23', ref: 'P2-272' };
  assert.equal(pauseText(p, new Date(2026, 11, 7, 12)), 'paused by the owner on 23 Nov (P2-272)');
  assert.equal(pauseText(p, new Date(2027, 0, 2, 12)), 'paused by the owner on 23 Nov 2026 (P2-272)');
  assert.equal(pauseText({ by: 'owner', on: null, ref: null }), 'paused by the owner');
  assert.equal(pauseText(null), '');
});
