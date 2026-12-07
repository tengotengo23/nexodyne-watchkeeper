// P2-305 (the merge's security pass, R2 review should-fix 1): a test setting cannot turn the brakes off. wk-claude reads its
// faster clock (WK_CLAUDE_MINUTE_MS, WK_CLAUDE_RETRY_MS, WK_CLAUDE_POLL_MS) only while the whole Watchkeeper home is a
// temporary folder outside the account's own home, and caps the two time limits anywhere else. A "real" home is played
// here by a child process whose TMPDIR points elsewhere, so its WK_HOME is not a temporary folder in its own eyes; the
// real ~/.wk is never touched and no model is called.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'wk-claude.mjs');
const { tempHome } = await import(pathToFileURL(path.join(ROOT, 'bin', 'lib.mjs')).href);
const realKill = path.join(os.homedir(), '.wk', 'KILL'), realKillBefore = fs.existsSync(realKill);
const realWork = path.join(os.homedir(), '.wk', 'claude-work'), realWorkBefore = fs.existsSync(realWork);
const bases = [];
const mk = name => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), name))); bases.push(d); return d; };
after(() => {
  assert.equal(fs.existsSync(realKill), realKillBefore, 'the real Stop switch is untouched');
  assert.equal(fs.existsSync(realWork), realWorkBefore, 'the real job folder is untouched');
  for (const b of bases) fs.rmSync(b, { recursive: true, force: true });
});

const FAST = { WK_CLAUDE_MINUTE_MS: '1', WK_CLAUDE_RETRY_MS: '2', WK_CLAUDE_POLL_MS: '3', WK_CLAUDE_TIMEOUT_MIN: '100000', WK_CLAUDE_TEST_MIN: '90000' };
function sandbox() {
  const base = mk('r2-set-'), home = path.join(base, 'home'), wk = path.join(home, '.wk'), proj = path.join(home, 'Projects', 'app'), other = mk('r2-set-tmp-');
  for (const d of [wk, proj, path.join(wk, 'claude-briefs')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(wk, 'claude-briefs', 'tidy.md'), '# Goal\nTidy the reports page: one heading, the table under it, and the tests pass.\n');
  const fake = path.join(base, 'fake-claude.mjs');
  fs.writeFileSync(fake, `#!/usr/bin/env node\nimport fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(path.join(base, 'calls.log'))}, 'call\\n');\nprocess.stderr.write('boom\\n'); process.exitCode = 1;\n`, { mode: 0o755 });
  const env = { ...process.env, HOME: home, WK_HOME: wk, WK_LEDGER: path.join(wk, 'ledger.jsonl'), WK_CLAUDE_BIN: fake, WK_NODE: process.execPath };
  for (const k of ['WK_CLAUDE_JOB', 'WK_ENGINE', 'WK_CLAUDE_MODEL', 'WK_CLAUDE_EFFORT', 'WK_CLAUDE_DAILY_MAX', 'WK_CLAUDE_TELL_MIN', 'WK_CLAUDE_MINUTE_MS', 'WK_CLAUDE_TIMEOUT_MIN', 'WK_CLAUDE_TEST_MIN',
    'WK_CLAUDE_RETRY_MS', 'WK_CLAUDE_POLL_MS', 'WK_LANE', 'REPROMPT_INTERNAL_CALL', 'CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_PLUGIN_ROOT', 'WK_QUARANTINE']) delete env[k];
  return { base, home, wk, proj, env, other, calls: () => { try { return fs.readFileSync(path.join(base, 'calls.log'), 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } } };
}
// what the settings give in a child process; real: the child's temporary folder is elsewhere, so WK_HOME is no test home to it
const clockOf = (s, extra, real) => {
  const code = `import(${JSON.stringify(pathToFileURL(BIN).href)}).then(m => process.stdout.write(JSON.stringify({ on: m.testSettingsOn(), ...m.clock() })))`;
  const r = spawnSync(process.execPath, ['-e', code], { env: { ...s.env, ...extra, ...(real ? { TMPDIR: s.other } : {}) }, encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};

test('tempHome: only a folder inside the temporary folder and outside the account\'s own home is a test home', () => {
  const tmp = mk('r2-set-a-'), wk = path.join(tmp, 'home', '.wk'); fs.mkdirSync(wk, { recursive: true });
  const elsewhere = mk('r2-set-b-');
  assert.equal(tempHome(wk, { tmp, own: elsewhere }), true);
  assert.equal(tempHome(wk), true, 'as every test sets it: inside os.tmpdir()');
  assert.equal(tempHome(wk, { tmp: elsewhere, own: null }), false, 'not inside the temporary folder');
  assert.equal(tempHome(tmp, { tmp, own: null }), false, 'the temporary folder itself is no test home');
  assert.equal(tempHome(wk, { tmp, own: tmp }), false, 'a temporary folder inside the account\'s own home: off (fails closed)');
  assert.equal(tempHome(wk, { tmp, own: wk }), false);
  assert.equal(tempHome(path.join(tmp, 'missing'), { tmp, own: null }), false, 'a folder that does not exist');
  assert.equal(tempHome('', { tmp, own: null }), false); assert.equal(tempHome(undefined, { tmp, own: null }), false);
  assert.equal(tempHome(os.userInfo().homedir), false, 'the account\'s home is never a test home');
  assert.equal(tempHome(path.join(os.userInfo().homedir, '.wk')), false, 'nor is the real ~/.wk');
  // a link from the temporary folder to a place outside it does not count: the real path decides
  const link = path.join(tmp, 'link'); fs.symlinkSync(elsewhere, link);
  assert.equal(tempHome(link, { tmp, own: null }), false);
});

test('the clock: in a test home the settings are read; anywhere else a minute is a minute and the limits have a ceiling', () => {
  const s = sandbox();
  assert.deepEqual(clockOf(s, {}, false), { on: true, minuteMs: 60000, timeoutMin: 120, testMin: 20, retryMs: 60000, pollMs: 5000 });
  assert.deepEqual(clockOf(s, FAST, false), { on: true, minuteMs: 1, timeoutMin: 100000, testMin: 90000, retryMs: 2, pollMs: 3 });
  // the same settings on a home that is not a test's own
  assert.deepEqual(clockOf(s, FAST, true), { on: false, minuteMs: 60000, timeoutMin: 720, testMin: 120, retryMs: 60000, pollMs: 5000 });
  // a lower limit is the owner's to set anywhere (it only stops a job sooner)
  assert.deepEqual(clockOf(s, { WK_CLAUDE_TIMEOUT_MIN: '30', WK_CLAUDE_TEST_MIN: '5' }, true), { on: false, minuteMs: 60000, timeoutMin: 30, testMin: 5, retryMs: 60000, pollMs: 5000 });
});

test('the brakes hold on a real home whatever WK_CLAUDE_MINUTE_MS says: the hold after three failures and the hourly ceiling', () => {
  const pad = n => String(n).padStart(2, '0');
  const stamp = d => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const put = (s, status, createdMin, endedMin, n) => {
    const now = Date.now(), created = now + createdMin * 60000, id = `${stamp(new Date(created))}-${status}-${n}`;
    fs.mkdirSync(path.join(s.wk, 'claude-work', id), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(s.wk, 'claude-work', id, 'meta.json'), JSON.stringify({ id, status, from: 'gemini', project: '~/Projects/app', project_real: s.proj,
      created_at: new Date(created).toISOString(), finished_at: endedMin == null ? null : new Date(now + endedMin * 60000).toISOString(), error: status === 'failed' ? 'Claude Code ended with exit 1: boom' : null }, null, 2));
  };
  const start = (s, extra, real) => spawnSync(process.execPath, [BIN, 'run', '--file', '~/.wk/claude-briefs/tidy.md', '--project', '~/Projects/app', '--wait', '1'],
    { cwd: s.proj, env: { ...s.env, ...extra, ...(real ? { TMPDIR: s.other } : {}) }, encoding: 'utf8', timeout: 90000 });
  // three failed jobs, the last one ended 5 minutes ago: new starts are held for an hour
  const held = sandbox();
  put(held, 'failed', -30, -25, 1); put(held, 'failed', -20, -15, 2); put(held, 'failed', -10, -5, 3);
  let r = start(held, { WK_CLAUDE_MINUTE_MS: '1' }, true);
  assert.equal(r.status, 4, r.stdout + r.stderr);
  assert.match(r.stdout, /^Not started: /);
  assert.equal(held.calls(), 0, 'nothing ran');
  // in a test home the same setting makes the hour 60 ms: the hold is over and one job may try
  r = start(held, { WK_CLAUDE_MINUTE_MS: '1', WK_CLAUDE_POLL_MS: '40' }, false);
  assert.notEqual(r.status, 4, r.stdout + r.stderr);
  assert.equal(held.calls(), 1, 'the test home read the fast clock');
  // six jobs started within the hour: the ceiling stands on a real home
  const full = sandbox();
  for (let i = 1; i <= 6; i++) put(full, 'done', -50 + i, -49 + i, i);
  r = start(full, { WK_CLAUDE_MINUTE_MS: '1' }, true);
  assert.equal(r.status, 4, r.stdout + r.stderr);
  assert.equal(full.calls(), 0, 'nothing ran');
});
