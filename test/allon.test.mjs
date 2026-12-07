// P2-306: `wk setup` switches every feature on (bin/wk-allon.mjs). Everything here runs in a temporary folder: no real
// settings file, launchd agent or editor is touched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { modHooksText, MOD_DIR, MOD_MANIFEST, ROOT, tabsState, allOn, status, tableText } from '../bin/wk-allon.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const sandbox = () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wk-allon-'));
  // P2-306 review: a stand-in launchctl, so no step here can reach the real launchd domain, whatever a test forgets
  const launchctl = path.join(home, 'launchctl-guard');
  fs.writeFileSync(launchctl, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const env = { ...process.env, HOME: home, WK_HOME: path.join(home, '.wk'), WK_LAUNCH_AGENTS: path.join(home, 'LA'), WK_CLAUDE_SETTINGS: path.join(home, '.claude', 'settings.json'), WK_IDE_CLIS: '', WK_LAUNCHCTL: launchctl, WK_LAUNCHCTL_PAUSE_MS: '0' };
  return { home, env, settings: env.WK_CLAUDE_SETTINGS };
};
const write = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof v === 'string' ? v : JSON.stringify(v, null, 2)); };

test('the hooks add-on carries the plugin hooks, pointed at this checkout, and nothing that costs tokens', () => {
  const have = fs.readFileSync(path.join(MOD_DIR, 'hooks', 'hooks.json'), 'utf8');
  assert.equal(have, modHooksText(), 'mods/watchkeeper-hooks/hooks/hooks.json drifted from hooks/hooks.json: node bin/wk-allon.mjs mod-hooks > it');
  const cmds = JSON.stringify(JSON.parse(have));
  assert.ok(!/\$\{CLAUDE_PLUGIN_ROOT\}\/(?!\.\.\/\.\.\/)/.test(cmds), 'every command goes two folders up');
  for (const ev of ['PreToolUse', 'Stop']) assert.match(JSON.parse(have).hooks[ev][0].hooks[0].command, /\/\.\.\/\.\.\/bin\/wk-hook\.sh/, `${ev} runs the safety check first`);
  for (const d of ['skills', 'agents', 'commands', '.mcp.json']) assert.ok(!fs.existsSync(path.join(MOD_DIR, d)), `no ${d} in the add-on`);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(MOD_DIR, '.claude-plugin', 'plugin.json'), 'utf8')), MOD_MANIFEST);
  // the paths really resolve: ../../bin/wk-hook.sh from the add-on is this checkout's file
  assert.ok(fs.existsSync(path.join(MOD_DIR, '..', '..', 'bin', 'wk-hook.sh')));
  assert.equal(path.resolve(MOD_DIR, '..', '..'), ROOT);
});

test('tabs: off without settings, on with the plugin enabled or the add-on named, unreadable left alone', () => {
  const s = sandbox();
  assert.equal(tabsState(s.env).state, 'off');
  write(s.settings, { enabledPlugins: { 'watchkeeper@nexodyne': true } });
  assert.equal(tabsState(s.env).state, 'on');
  assert.equal(tabsState(s.env).how, 'plugin');
  write(s.settings, { enabledPlugins: { 'watchkeeper@nexodyne': false }, env: { CLAUDE_CODE_PLUGIN_DIRS: ['/elsewhere', MOD_DIR].join(path.delimiter) } });
  assert.equal(tabsState(s.env).how, 'add-on');
  write(s.settings, '{ not json');
  assert.equal(tabsState(s.env).state, 'unreadable');
});

test('allOn switches the tabs on once: backup first, other settings and folders kept, a second run changes nothing', async () => {
  const s = sandbox();
  const before = { model: 'opus', env: { CLAUDE_CODE_PLUGIN_DIRS: '/other/mod', KEEP: '1' }, hooks: { Stop: [] } };
  write(s.settings, before);
  const dry = await allOn({ env: s.env, only: ['tabs'], dryRun: true });
  assert.equal(dry.steps[0].state, 'would switch on');
  assert.deepEqual(JSON.parse(fs.readFileSync(s.settings, 'utf8')), before, 'a dry run changes nothing');

  const r = await allOn({ env: s.env, only: ['tabs'], now: new Date('2026-12-07T20:00:00Z') });
  assert.equal(r.code, 0);
  assert.equal(r.steps[0].state, 'switched on');
  const after = JSON.parse(fs.readFileSync(s.settings, 'utf8'));
  assert.equal(after.env.CLAUDE_CODE_PLUGIN_DIRS, ['/other/mod', MOD_DIR].join(path.delimiter));
  assert.equal(after.env.KEEP, '1'); assert.equal(after.model, 'opus'); assert.deepEqual(after.hooks, { Stop: [] });
  const bk = fs.readdirSync(path.join(s.home, '.wk', 'backups')).filter(f => f.startsWith('claude-settings-'));
  assert.equal(bk.length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.home, '.wk', 'backups', bk[0]), 'utf8')), before, 'the backup is the old file');
  assert.match(r.steps[0].undo, /^cp /);

  const again = await allOn({ env: s.env, only: ['tabs'] });
  assert.equal(again.steps.length, 0, 'already on: nothing to do');
  assert.equal(fs.readdirSync(path.join(s.home, '.wk', 'backups')).length, 1, 'no second backup');
  assert.equal(again.rows[0].state, 'on');
});

test('allOn never writes an unreadable settings file, and the Stop switch stops it', async () => {
  const s = sandbox();
  write(s.settings, '{ broken');
  const r = await allOn({ env: s.env, only: ['tabs'] });
  assert.equal(r.code, 1);
  assert.equal(r.rows[0].state, 'failed');
  assert.equal(fs.readFileSync(s.settings, 'utf8'), '{ broken');

  const k = sandbox();
  write(path.join(k.home, '.wk', 'KILL'), 'stop\n');
  const st = await allOn({ env: k.env, only: ['tabs'] });
  assert.equal(st.code, 3);
  assert.ok(!fs.existsSync(k.settings), 'nothing written under the Stop switch');
  assert.match(tableText(st), /Stop switch is on/);
});

test('the table names the engine and the phone link as optional, never switched on', async () => {
  const s = sandbox();
  const rows = await status(s.env, null).catch(() => null);
  assert.ok(rows, 'status runs in a sandbox');
  const engine = rows.find(r => r.key === 'engine'), remote = rows.find(r => r.key === 'remote');
  assert.equal(engine.state, 'optional'); assert.match(engine.detail, /\/wk engine start/);
  assert.equal(remote.state, 'optional');
  assert.match(tableText({ rows }), /Week engine/);
});

test('a pause you set is read from the scripts\' indented JSON and kept: skills and radar show PAUSED', { skip: process.platform !== 'darwin' && 'launchd rows are macOS-only' }, async () => {
  const s = sandbox();
  write(path.join(s.home, '.wk', 'skill-sync.paused'), { by: 'owner', on: '2026-11-23', ref: 'P2-272', written_at: '2026-11-23T10:00:00Z' });
  write(path.join(s.home, '.wk', 'radar.paused'), { on: '2026-12-07', at: '2026-12-07T10:00:00Z' });
  const rows = await status(s.env, ['skills', 'radar']);
  assert.deepEqual(rows.map(r => [r.key, r.state]), [['skills', 'paused'], ['radar', 'paused']]);
  assert.match(rows[0].detail, /wk-skill-sync\.mjs resume/);
  const r = await allOn({ env: s.env, only: ['skills', 'radar'] });
  assert.equal(r.steps.length, 0, 'a pause is never lifted by setup');
  assert.ok(fs.existsSync(path.join(s.home, '.wk', 'skill-sync.paused')));
});

test('wk features prints the table read-only; WK_ALLON=0 keeps wk setup away from the installers', () => {
  const s = sandbox();
  const r = spawnSync(process.execPath, [path.join(HERE, '..', 'bin', 'wk.mjs'), 'features', '--json'], { env: s.env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const rows = JSON.parse(r.stdout).rows;
  assert.ok(rows.some(x => x.key === 'tabs' && x.state === 'off'));
  assert.ok(!fs.existsSync(s.settings), 'read-only');
  const w = spawnSync(process.execPath, [path.join(HERE, '..', 'bin', 'wk.mjs'), 'setup', '--dry-run'], { env: { ...s.env, WK_ALLON: '0' }, encoding: 'utf8' });
  assert.equal(w.status, 0, w.stderr);
  assert.doesNotMatch(w.stdout, /Watchkeeper features:/);
});

test('P2-306 review: the settings file keeps its permissions, and the backup is the exact old text', async () => {
  const s = sandbox();
  const text = '{\n  "model": "opus"\n}\n';
  write(s.settings, text);
  fs.chmodSync(s.settings, 0o640);
  const r = await allOn({ env: s.env, only: ['tabs'] });
  assert.equal(r.code, 0);
  assert.equal(fs.statSync(s.settings).mode & 0o777, 0o640);
  const bk = fs.readdirSync(path.join(s.home, '.wk', 'backups')).filter(f => f.startsWith('claude-settings-'));
  assert.equal(fs.readFileSync(path.join(s.home, '.wk', 'backups', bk[0]), 'utf8'), text);
  assert.ok(!fs.readdirSync(path.dirname(s.settings)).some(f => f.includes('.tmp-')), 'no temporary file left');
});
