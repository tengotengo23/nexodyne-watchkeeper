// P2-295: the usage sync. A small Claude Code add-on (mods/watchkeeper-usage) keeps Watchkeeper's usage reading equal to
// the limits Claude Code itself reports, in every kind of session; `wk-handoff usage-sync` adds it to Claude Code's settings.
// Nothing here starts Claude Code or touches the real ~/.claude or ~/.wk: every run has its own temporary folders.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { patchUsageSync, usageModDir, onStatusLine, meterPath } from '../bin/wk-handoff.mjs';
import { meterOk, fiveHourOf, HOUR } from '../bin/steward-lib.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'wk-handoff.mjs');
const MOD = path.join(ROOT, 'mods', 'watchkeeper-usage');
const NAME = 'CLAUDE_CODE_PLUGIN_DIRS';
const D = path.delimiter;
const OURS = path.join(path.sep === '\\' ? 'C:\\wk' : '/opt/wk', 'mods', 'watchkeeper-usage');
const OLD = path.join(path.sep === '\\' ? 'C:\\old\\wk' : '/old/wk', 'mods', 'watchkeeper-usage');
const A = path.join(path.sep === '\\' ? 'C:\\mine' : '/mine', 'a'), B = path.join(path.sep === '\\' ? 'C:\\mine' : '/mine', 'b');

// ---------------------------------------------------------------- the settings change (pure)
test('adding makes the env group when there is none, with only the add-on in the list', () => {
  const r = patchUsageSync({ model: 'opus' }, true, OURS);
  assert.equal(r.reason, null);
  assert.deepEqual(r.settings, { model: 'opus', env: { [NAME]: OURS } });
  assert.deepEqual(patchUsageSync(undefined, true, OURS).settings, { env: { [NAME]: OURS } });
});

test('adding keeps every other name and every other folder, in their order, and puts ours last', () => {
  const s = { env: { ANTHROPIC_MODEL: 'opus', [NAME]: `${A}${D}${B}`, X: '1' }, hooks: { Stop: [] } };
  const r = patchUsageSync(s, true, OURS);
  assert.equal(r.settings.env[NAME], `${A}${D}${B}${D}${OURS}`);
  assert.deepEqual(Object.keys(r.settings.env), ['ANTHROPIC_MODEL', NAME, 'X']);
  assert.deepEqual(Object.keys(r.settings), ['env', 'hooks']);
  assert.deepEqual(s.env[NAME], `${A}${D}${B}`, 'the input is not changed');
});

test('a second run changes nothing, whatever place ours has in the list', () => {
  for (const list of [OURS, `${A}${D}${OURS}`, `${OURS}${D}${A}`, `${A}${D}${D}${OURS}${D}`]) {
    const s = { env: { [NAME]: list } };
    assert.deepEqual(patchUsageSync(s, true, OURS), { settings: s, reason: null });
  }
});

test('a moved install gives its place in the list to the new path, once', () => {
  const r = patchUsageSync({ env: { [NAME]: `${A}${D}${OLD}${D}${B}${D}${OLD}${path.sep}` } }, true, OURS);
  assert.equal(r.settings.env[NAME], `${A}${D}${OURS}${D}${B}`);
});

test('removing takes out only ours, and never the env group itself', () => {
  assert.deepEqual(patchUsageSync({ env: { [NAME]: `${A}${D}${OURS}${D}${B}`, X: '1' } }, false, OURS).settings, { env: { [NAME]: `${A}${D}${B}`, X: '1' } });
  assert.deepEqual(patchUsageSync({ env: { [NAME]: OURS, X: '1' } }, false, OURS).settings, { env: { X: '1' } });
  assert.deepEqual(patchUsageSync({ env: { [NAME]: OLD } }, false, OURS).settings, { env: {} });
  const none = { env: { [NAME]: A }, model: 'opus' };
  assert.deepEqual(patchUsageSync(none, false, OURS), { settings: none, reason: null });
  assert.deepEqual(patchUsageSync({}, false, OURS), { settings: {}, reason: null });
});

test('a round trip gives back the settings the owner had', () => {
  for (const s of [{ env: { A: '1' } }, { env: { [NAME]: `${A}${D}${B}` } }, { env: {}, model: 'opus' }]) {
    assert.deepEqual(patchUsageSync(patchUsageSync(s, true, OURS).settings, false, OURS).settings, s);
  }
});

test('settings of a shape this tool does not know are left exactly as they are, with the reason', () => {
  for (const s of [{ env: [] }, { env: 'x' }, { env: null }, { env: { [NAME]: 5 } }, { env: { [NAME]: [OURS] } }, { env: { [NAME]: null } }, [], 'text', 7]) {
    for (const add of [true, false]) {
      const r = patchUsageSync(s, add, OURS);
      assert.equal(typeof r.reason, 'string', JSON.stringify(s));
      assert.ok(r.reason.length > 5);
      assert.deepEqual(r.settings, s);
    }
  }
});

// ---------------------------------------------------------------- the command
function world(settingsText) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wk-usage-sync-'));
  const claude = path.join(tmp, 'claude'), wk = path.join(tmp, 'wk');
  fs.mkdirSync(claude, { recursive: true });
  const file = path.join(claude, 'settings.json');
  if (settingsText !== undefined) fs.writeFileSync(file, settingsText);
  const run = (...args) => spawnSync(process.execPath, [BIN, 'usage-sync', ...args], {
    encoding: 'utf8', env: { ...process.env, WK_CLAUDE_HOME: claude, WK_HOME: wk, HOME: tmp, USERPROFILE: tmp },
  });
  const backups = () => { try { return fs.readdirSync(path.join(wk, 'backups')).sort(); } catch { return []; } };
  return { tmp, file, wk, run, backups, read: () => fs.readFileSync(file, 'utf8') };
}
const MINE = JSON.stringify({ model: 'opus', env: { ANTHROPIC_MODEL: 'opus', [NAME]: A }, statusLine: { type: 'command', command: 'my-line.sh' } }, null, 2) + '\n';

test('without --apply the command says what it would do and writes nothing', () => {
  const w = world(MINE), r = w.run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Would add the usage add-on/);
  assert.match(r.stdout, /--apply/);
  assert.equal(w.read(), MINE);
  assert.deepEqual(w.backups(), []);
});

test('--apply adds the add-on after a backup, keeps everything else, and a second run is a no-op', () => {
  const w = world(MINE), r = w.run('--apply');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Added the usage add-on/);
  const now = JSON.parse(w.read()), was = JSON.parse(MINE);
  assert.equal(now.env[NAME], `${A}${D}${usageModDir()}`);
  assert.deepEqual({ ...now, env: { ...now.env, [NAME]: A } }, was);
  assert.deepEqual(Object.keys(now), Object.keys(was));
  if (process.platform !== 'win32') assert.equal(fs.statSync(w.file).mode & 0o777, 0o600);
  const b = w.backups();
  assert.equal(b.length, 1);
  assert.match(b[0], /^settings\.json\.\d{8}-\d{4}-before-usage-sync$/);
  assert.equal(fs.readFileSync(path.join(w.wk, 'backups', b[0]), 'utf8'), MINE, 'the backup holds the file as it was');
  assert.ok(r.stdout.includes(path.join(w.wk, 'backups', b[0])), 'the message names the backup');
  const after = w.read(), r2 = w.run('--apply');
  assert.equal(r2.status, 0);
  assert.match(r2.stdout, /already in place/);
  assert.equal(w.read(), after);
  assert.equal(w.backups().length, 1, 'no backup for a run that changes nothing');
});

test('--remove --apply takes only ours out, and a backup made in the same minute never replaces the first one', () => {
  const w = world(MINE);
  assert.equal(w.run('--apply').status, 0);
  const added = w.read(), dry = w.run('--remove');
  assert.match(dry.stdout, /^Would remove the usage add-on/);
  assert.equal(w.read(), added);
  const r = w.run('--remove', '--apply');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Removed the usage add-on/);
  assert.deepEqual(JSON.parse(w.read()), JSON.parse(MINE));
  const b = w.backups().map(n => fs.readFileSync(path.join(w.wk, 'backups', n), 'utf8'));
  assert.equal(b.length, 2);
  assert.ok(b.includes(MINE), 'the first state is still there');
  assert.ok(b.includes(added));
  assert.match(w.run('--remove', '--apply').stdout, /not installed/);
});

test('with no settings file yet, --apply makes one that holds only the add-on', () => {
  const w = world(), r = w.run('--apply');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Backup: none/);
  assert.deepEqual(JSON.parse(w.read()), { env: { [NAME]: usageModDir() } });
  assert.deepEqual(w.backups(), []);
});

test('a settings file that is not valid JSON, or has an env this tool does not know, is left byte for byte', () => {
  for (const text of ['{ "env": ', '{"env": []}\n', '{"env": {"CLAUDE_CODE_PLUGIN_DIRS": 5}}\n', '[]\n']) {
    const w = world(text), r = w.run('--apply');
    assert.equal(r.status, 1, text);
    assert.match(r.stderr, /nothing changed/);
    assert.equal(w.read(), text);
    assert.deepEqual(w.backups(), []);
  }
});

test('a settings file that is a link stays a link, and the file behind it gets the change', { skip: process.platform === 'win32' && 'links need special rights on Windows' }, () => {
  const w = world(), real = path.join(w.tmp, 'synced-settings.json');
  fs.writeFileSync(real, MINE);
  fs.symlinkSync(real, w.file);
  assert.equal(w.run('--apply').status, 0);
  assert.ok(fs.lstatSync(w.file).isSymbolicLink());
  assert.equal(JSON.parse(fs.readFileSync(real, 'utf8')).env[NAME], `${A}${D}${usageModDir()}`);
});

test('the usage line of the tool names the new command', () => {
  const r = spawnSync(process.execPath, [BIN, 'no-such-command'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage-sync \[--apply\] \[--remove\]/);
});

// ---------------------------------------------------------------- the add-on itself
test('the add-on is a complete Claude Code plugin folder, and the tool points at it', () => {
  assert.equal(path.resolve(usageModDir()), path.resolve(MOD));
  const manifest = JSON.parse(fs.readFileSync(path.join(MOD, '.claude-plugin', 'plugin.json'), 'utf8'));
  assert.equal(manifest.name, 'watchkeeper-usage');
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  const hooks = JSON.parse(fs.readFileSync(path.join(MOD, 'hooks', 'hooks.json'), 'utf8'));
  assert.deepEqual(hooks, { modules: ['./register.ts'] });
  for (const m of hooks.modules) assert.ok(fs.existsSync(path.join(MOD, 'hooks', m)), m);
});

test('the add-on asks the engine only for the clock, five names of the environment, one file and a log line', () => {
  const src = fs.readFileSync(path.join(MOD, 'hooks', 'register.ts'), 'utf8');
  const calls = [...new Set([...src.matchAll(/\$\.([a-z]+\.[a-zA-Z]+)\b/g)].map(m => m[1]))].sort();
  assert.deepEqual(calls, ['clock.now', 'env.get', 'fs.read', 'fs.write', 'plugin.name', 'ui.log']);
  const names = [...new Set([...src.matchAll(/\$\.env\.get\('([A-Z_]+)'\)/g)].map(m => m[1]))].sort();
  assert.deepEqual(names, ['HOME', 'USERPROFILE', 'WK_HOME', 'WK_METER', 'WK_STEWARD_DIR']);
  assert.equal([...src.matchAll(/\$\.env\.get\(/g)].length, 5, 'every name is a plain text literal');
  for (const word of ['fetch(', 'http', '$.model', '$.process', '$.net', 'import(']) assert.ok(!src.includes(word), `the add-on must not use ${word}`);
});

// The module is TypeScript whose only import is a type, so a Node that can drop types runs it as it is.
const canRunTs = !!(process.features && process.features.typescript);
const load = async () => (await import(pathToFileURL(path.join(MOD, 'hooks', 'register.ts')).href)).register;

// A stand-in for the engine: it records the hook, answers the calls the add-on makes, and keeps one file in memory.
function engine({ env = {}, files = {}, now = Date.parse('2026-11-30T00:00:00.000Z'), failWrite = false } = {}) {
  const e = { hook: null, writes: [], logs: [], now, files: { ...files } };
  e.on = (event, hook) => { assert.equal(event, 'session.measure'); e.hook = hook; };
  e.$ = {
    clock: { now: async () => e.now },
    env: { get: async (name) => env[name] },
    fs: {
      read: async (file) => { if (!(file in e.files)) throw new Error('no such file'); return e.files[file]; },
      write: async (file, text) => { if (failWrite) throw new Error('the disk is full'); e.writes.push({ file, text }); e.files[file] = text; },
    },
    ui: { log: (text) => { e.logs.push(text); } },
    plugin: { name: 'watchkeeper-usage' },
  };
  e.measure = (rateLimits, changed = ['rateLimits']) => e.hook(e.$, { context: { window: 200000 }, rateLimits, changed }, async (x) => ({ changed: x.changed }));
  return e;
}
const WEEK_AT = Date.parse('2026-11-30T02:00:00.000Z'), FIVE_AT = Date.parse('2026-11-30T03:00:00.000Z');
const LIMITS = [
  { kind: 'five_hour', percentUsed: 12.5, resetsAt: new Date(FIVE_AT).toISOString() },
  { kind: 'seven_day', percentUsed: 68, resetsAt: new Date(WEEK_AT).toISOString() },
  { kind: 'seven_day_fable', percentUsed: 41.3, resetsAt: new Date(WEEK_AT).toISOString() },
  { kind: 'spend_limit', percentUsed: 5 },
];

test('the add-on and the status line write the same reading for the same figures, to the same file', { skip: !canRunTs && 'this Node cannot run a TypeScript file' }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wk-usage-mod-'));
  const keep = { WK_HOME: process.env.WK_HOME, WK_METER: process.env.WK_METER, WK_STEWARD_DIR: process.env.WK_STEWARD_DIR };
  delete process.env.WK_METER; delete process.env.WK_STEWARD_DIR; process.env.WK_HOME = tmp;
  try {
    const now = Date.parse('2026-11-30T00:00:00.000Z');
    onStatusLine({ rate_limits: {
      five_hour: { used_percentage: 12.5, resets_at: FIVE_AT / 1000 },
      seven_day: { used_percentage: 68, resets_at: WEEK_AT / 1000 },
      seven_day_fable: { used_percentage: 41.3, resets_at: WEEK_AT / 1000 },
    } }, now);
    const line = JSON.parse(fs.readFileSync(meterPath(), 'utf8'));
    const e = engine({ env: { WK_HOME: tmp, HOME: '/somewhere/else' }, now });
    (await load())(e.on);
    assert.deepEqual(await e.measure(LIMITS), { changed: ['rateLimits'] });
    assert.equal(e.writes.length, 1);
    assert.equal(path.resolve(e.writes[0].file), path.resolve(meterPath()), 'the same file');
    const mod = JSON.parse(e.writes[0].text);
    assert.equal(mod.source, 'session');
    assert.equal(line.source, 'statusline');
    const bare = (m) => ({ ...m, source: null, windows: Object.fromEntries(Object.entries(m.windows).map(([k, w]) => [k, { utilization: w.utilization, resetsAt: w.resetsAt, status: w.status }])) });
    assert.deepEqual(bare(mod), bare(line));
    assert.deepEqual(Object.keys(mod.windows).sort(), ['five_hour', 'seven_day', 'seven_day_fable']);
    for (const w of Object.values(mod.windows)) assert.equal(w.at, '2026-11-30T00:00:00.000Z');
    // what reads the file accepts it: the weekly figure, the five-hour figure, and its age
    assert.equal(meterOk(mod, now + 60000, 12 * HOUR), true);
    assert.equal(mod.utilization, 0.68);
    assert.equal(fiveHourOf(mod, now + 60000, 12 * HOUR), 0.125);
    assert.equal(meterOk(mod, now + 13 * HOUR, 12 * HOUR), false, 'an old reading is not taken as current');
  } finally {
    for (const [k, v] of Object.entries(keep)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('the add-on writes nothing without figures, renews the time at most every five minutes, and never fails the session', { skip: !canRunTs && 'this Node cannot run a TypeScript file' }, async () => {
  const register = await load();
  const quiet = engine({ env: { HOME: '/home/user' } });
  register(quiet.on);
  await quiet.measure([], ['context']);
  await quiet.measure([{ kind: 'spend_limit', percentUsed: 40 }, { kind: 'seven_day', percentUsed: Number.NaN }, { kind: 'five_hour', percentUsed: -1 }]);
  await quiet.measure(undefined);
  assert.deepEqual(quiet.writes, []);

  const e = engine({ env: { HOME: '/home/user' } });
  register(e.on);
  await e.measure(LIMITS);
  assert.equal(e.writes.length, 1);
  assert.equal(e.writes[0].file, '/home/user/.wk/steward/meter.json');
  e.now += 60000; await e.measure(LIMITS, ['context']);
  assert.equal(e.writes.length, 1, 'one minute later, nothing moved: no write');
  e.now += 4 * 60000; await e.measure(LIMITS, ['context']);
  assert.equal(e.writes.length, 2, 'five minutes later the time is renewed');
  e.now += 1000; await e.measure(LIMITS, ['rateLimits']);
  assert.equal(e.writes.length, 3, 'a moved figure is written at once');

  const broken = engine({ env: { HOME: '/home/user' }, failWrite: true });
  register(broken.on);
  assert.deepEqual(await broken.measure(LIMITS), { changed: ['rateLimits'] });
  assert.deepEqual(await broken.measure(LIMITS), { changed: ['rateLimits'] });
  assert.deepEqual(broken.logs, ['watchkeeper-usage: could not save the usage reading for Watchkeeper.']);

  const homeless = engine({ env: {} });
  register(homeless.on);
  await homeless.measure(LIMITS);
  assert.deepEqual(homeless.writes, []);
});
