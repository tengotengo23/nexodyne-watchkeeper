// P2-305 R3, "pace numbers in one place": every pace number is read from config/steward.json.
// - the 0.75 that lived in steward-lib's paceReading is pace.fiveHourSlow;
// - the handoff thresholds 0.85 and 0.92 (wk-handoff) are pace.handoff;
// - the 90% line of the remote jobs (wk-job) is pace.jobStopPct.
// No value changed, a deleted key gives the old number back, and the owner's own files (~/.wk/handoff.json, ~/.wk/remote.json) still win.
// Everything runs in a temporary HOME and WK_HOME; nothing reads or writes the real ~/.wk.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wk-r3-pace-')));
const HOME = path.join(TOP, 'home'), WK = path.join(HOME, '.wk'), OWNER = path.join(TOP, 'owner-steward.json');
fs.mkdirSync(WK, { recursive: true }); fs.writeFileSync(OWNER, '{}');
for (const k of ['CLAUDE_PLUGIN_ROOT', 'WK_NOW', 'WK_STEWARD_DIR', 'WK_PROJECTS']) delete process.env[k];
Object.assign(process.env, { HOME, USERPROFILE: HOME, WK_HOME: WK, WK_STEWARD_CONFIG: OWNER, WK_LEDGER: path.join(TOP, 'ledger.jsonl'), WK_POLICY_SHA256: '' });
after(() => { try { fs.rmSync(TOP, { recursive: true, force: true }); } catch {} });

const S = await import(pathToFileURL(path.join(ROOT, 'bin', 'steward-lib.mjs')).href);
const H = await import(pathToFileURL(path.join(ROOT, 'bin', 'wk-handoff.mjs')).href);
const J = await import(pathToFileURL(path.join(ROOT, 'bin', 'wk-job.mjs')).href);

const SHIPPED = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'steward.json'), 'utf8'));
const HOUR = 36e5, WEEK_END_S = 1794189600, WEEK_START = WEEK_END_S * 1000 - 168 * HOUR, NOW = WEEK_START + 84 * HOUR;
const meter = (weekly, five) => ({ fetchedAt: new Date(NOW - 60000).toISOString(), utilization: weekly, resetsAt: WEEK_END_S, status: 'allowed',
  fiveHour: { utilization: five, resetsAt: Math.floor(NOW / 1000) + 3600 } });
const copy = o => JSON.parse(JSON.stringify(o));
const tmpRoot = (name, cfg) => {   // a stand-in plugin folder with its own config/steward.json (cfg undefined: no file at all)
  const r = path.join(TOP, name); fs.mkdirSync(path.join(r, 'config'), { recursive: true });
  if (cfg !== undefined) fs.writeFileSync(path.join(r, 'config', 'steward.json'), typeof cfg === 'string' ? cfg : JSON.stringify(cfg));
  return path.join(r, 'config', 'steward.json');
};

test('the shipped config holds the moved numbers and the engine block; the four numbers set for Claude Pro, and no other, changed', () => {
  const p = SHIPPED.pace;
  assert.equal(p.fiveHourSlow, 0.5); assert.deepEqual(p.handoff, { fiveHour: 0.85, weekly: 0.92 }); assert.equal(p.jobStopPct, 90);
  // the values as they were before this package (Q90, 11 Nov 2026): none may move,
  // but for the two the owner's Claude Pro plan set on 20 Dec 2026 (fiveHourHold was 0.9, meterFreshMin 20; with fiveHourSlow 0.75 to 0.5 and tickMin 15 to 30)
  const before = { ceiling: 0.80, landTo: 0.98, lastHours: 24, aheadSlack: 0.03, meterMaxAgeH: 12, meterFreshMin: 45, ownerActiveMin: 10, unknownMaxCallsPerDay: 2,
    fiveHourHold: 0.65, phase: 'shadow', ramp: { shadow: 0.25, half: 0.5, full: 1 } };
  for (const [k, v] of Object.entries(before)) assert.deepEqual(p[k], v, 'pace.' + k);
  assert.deepEqual(Object.keys(p).sort(), [...Object.keys(before), 'fiveHourSlow', 'handoff', 'jobStopPct'].sort(), 'the pace block has the old keys and the three new ones, nothing else');
  const e = SHIPPED.engine;
  assert.equal(e.mode, 'practice', 'the practice run is the default'); assert.equal(e.tickMin, 30); assert.deepEqual(e.smallSizes, ['S']); assert.deepEqual(e.lastDaySizes, ['S', 'M']); assert.equal(e.stepHours, 24);
  assert.deepEqual(SHIPPED.maintenance.maxWeekShare, 0.10); assert.equal(SHIPPED.week.weeklyUsd, 20.94); assert.equal(SHIPPED.call.maxPerDay, 6);
});

test('loadConfig carries the new keys, and the owner file may still override one of them', () => {
  fs.writeFileSync(OWNER, '{}');
  let c = S.loadConfig();
  assert.equal(c.pace.fiveHourSlow, 0.5); assert.equal(c.pace.jobStopPct, 90); assert.deepEqual(c.pace.handoff, { fiveHour: 0.85, weekly: 0.92 });
  assert.equal(c.engine.mode, 'practice'); assert.equal(c.engine.tickMin, 30); assert.deepEqual(c._warnings, []);
  fs.writeFileSync(OWNER, JSON.stringify({ engine: { tickMin: 20 }, pace: { fiveHourSlow: 0.7 } }));
  c = S.loadConfig();
  assert.equal(c.engine.tickMin, 20); assert.equal(c.engine.mode, 'practice'); assert.equal(c.pace.fiveHourSlow, 0.7); assert.equal(c.pace.ceiling, 0.80);
  fs.writeFileSync(OWNER, JSON.stringify({ engine: { mode: 'always' } }));
  assert.throws(() => S.loadConfig(), /engine\.mode/);
  fs.writeFileSync(OWNER, '{}');
});

test('paceReading says "slow" from pace.fiveHourSlow, and from 0.75 when the key is deleted', () => {
  fs.writeFileSync(OWNER, '{}');
  const cfg = S.loadConfig();
  const at = (c, five) => { const r = S.paceReading(c, NOW, meter(0.30, five)); return [r.decision, r.reason]; };
  assert.deepEqual(at(cfg, 0.49), ['run', null]); assert.deepEqual(at(cfg, 0.5), ['slow', 'five_hour']); assert.deepEqual(at(cfg, 0.64), ['slow', 'five_hour']);
  assert.deepEqual(at(cfg, 0.65), ['hold', 'five_hour'], 'the hold line (pace.fiveHourHold) is a different number');
  cfg.pace.fiveHourHold = 0.9;   // a hold line out of the way of the checks below
  const lower = copy(cfg); lower.pace.fiveHourSlow = 0.6;
  assert.deepEqual(at(lower, 0.59), ['run', null]); assert.deepEqual(at(lower, 0.6), ['slow', 'five_hour']);
  const none = copy(cfg); delete none.pace.fiveHourSlow;
  assert.deepEqual(at(none, 0.74), ['run', null], 'no key: the old 0.75 holds'); assert.deepEqual(at(none, 0.75), ['slow', 'five_hour']);
});

test('the config check: every new key is optional, and a bad value is named', () => {
  const ok = c => assert.doesNotThrow(() => S.validateConfig(c)), bad = (c, re) => assert.throws(() => S.validateConfig(c), re);
  const base = () => copy(SHIPPED);
  ok(base());
  let c = base(); delete c.engine; ok(c);
  c = base(); delete c.pace.fiveHourSlow; delete c.pace.handoff; delete c.pace.jobStopPct; ok(c);
  c = base(); c.pace.handoff = {}; ok(c);
  c = base(); delete c.engine.smallSizes; delete c.engine.lastDaySizes; delete c.engine.stepHours; ok(c);
  c = base(); c.pace.fiveHourSlow = 2; bad(c, /pace\.fiveHourSlow/);
  c = base(); c.pace.fiveHourSlow = '0.75'; bad(c, /pace\.fiveHourSlow/);
  c = base(); c.pace.jobStopPct = 0; bad(c, /pace\.jobStopPct/);
  c = base(); c.pace.jobStopPct = 101; bad(c, /pace\.jobStopPct/);
  c = base(); c.pace.handoff = { weekly: 'high' }; bad(c, /pace\.handoff/);
  c = base(); c.pace.handoff = [0.85, 0.92]; bad(c, /pace\.handoff/);
  c = base(); c.engine.mode = 'on'; bad(c, /engine\.mode/);
  c = base(); delete c.engine.mode; bad(c, /engine\.mode/);
  c = base(); c.engine.tickMin = 0; bad(c, /engine\.tickMin/);
  c = base(); c.engine.smallSizes = ['XL']; bad(c, /engine sizes/);
  c = base(); c.engine.lastDaySizes = []; bad(c, /engine sizes/);
  c = base(); c.engine.stepHours = 0; bad(c, /engine\.stepHours/);
  c = base(); c.engine = 'practice'; bad(c, /engine\.mode/);
});

test('the handoff thresholds come from pace.handoff; a missing file, key or usable value gives 0.85 and 0.92', () => {
  assert.equal(H.DEFAULTS.fiveHour, 0.85); assert.equal(H.DEFAULTS.weekly, 0.92);
  assert.deepEqual(H.paceDefaults(), { fiveHour: 0.85, weekly: 0.92 });
  assert.deepEqual(H.paceDefaults(tmpRoot('h1', { pace: { handoff: { fiveHour: 0.7, weekly: 0.8 } } })), { fiveHour: 0.7, weekly: 0.8 });
  assert.deepEqual(H.paceDefaults(tmpRoot('h2', { pace: { handoff: { weekly: 0.8 } } })), { fiveHour: 0.85, weekly: 0.8 }, 'one key missing: the old number for that key');
  assert.deepEqual(H.paceDefaults(tmpRoot('h3', { pace: {} })), { fiveHour: 0.85, weekly: 0.92 }, 'the block deleted: the old numbers');
  assert.deepEqual(H.paceDefaults(tmpRoot('h4', {})), { fiveHour: 0.85, weekly: 0.92 });
  assert.deepEqual(H.paceDefaults(tmpRoot('h5')), { fiveHour: 0.85, weekly: 0.92 }, 'no file');
  assert.deepEqual(H.paceDefaults(tmpRoot('h6', '{ not json')), { fiveHour: 0.85, weekly: 0.92 }, 'a broken file never fails a hook');
  assert.deepEqual(H.paceDefaults(tmpRoot('h7', { pace: { handoff: { fiveHour: '0.7', weekly: 1.5 } } })), { fiveHour: 0.85, weekly: 0.92 }, 'text or a share over 1 is not used');
  assert.deepEqual(H.paceDefaults(tmpRoot('h8', { pace: { handoff: { fiveHour: 0, weekly: -1 } } })), { fiveHour: 0.85, weekly: 0.92 });
  assert.deepEqual(H.paceDefaults(tmpRoot('h9', { pace: { handoff: [0.5, 0.5] } })), { fiveHour: 0.85, weekly: 0.92 });
  // the first file that reads as a config decides (CLAUDE_PLUGIN_ROOT comes before the folder of the code)
  assert.deepEqual(H.paceDefaults([tmpRoot('h10'), tmpRoot('h11', { pace: { handoff: { fiveHour: 0.5, weekly: 0.6 } } })]), { fiveHour: 0.5, weekly: 0.6 });
  assert.deepEqual(H.paceBlock(tmpRoot('h12', { pace: { jobStopPct: 70 } })), { jobStopPct: 70 }); assert.deepEqual(H.paceBlock(tmpRoot('h13', { pace: [1] })), {});
});

test('the owner\'s handoff.json still wins over the config', () => {
  const f = path.join(WK, 'handoff.json');
  assert.equal(H.config().fiveHour, 0.85); assert.equal(H.config().weekly, 0.92);
  fs.writeFileSync(f, JSON.stringify({ fiveHour: 0.5, weekly: 0.6 }));
  try { assert.equal(H.config().fiveHour, 0.5); assert.equal(H.config().weekly, 0.6); } finally { fs.rmSync(f, { force: true }); }
});

test('a session started with another plugin folder reads that folder\'s numbers (whole command, child process)', () => {
  const cfgFile = tmpRoot('plugin', { pace: { handoff: { fiveHour: 0.4, weekly: 0.45 }, jobStopPct: 55 } });
  const code = `const H = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'bin', 'wk-handoff.mjs')).href)}); const J = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'bin', 'wk-job.mjs')).href)});
    process.stdout.write(JSON.stringify({ d: [H.DEFAULTS.fiveHour, H.DEFAULTS.weekly], c: [H.config().fiveHour, H.config().weekly], job: J.jobRemote().pace_stop_pct }));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', env: { ...process.env, CLAUDE_PLUGIN_ROOT: path.dirname(path.dirname(cfgFile)) } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { d: [0.4, 0.45], c: [0.4, 0.45], job: 55 });
});

test('the remote jobs\' weekly line comes from pace.jobStopPct; the owner\'s remote.json still wins', () => {
  const f = path.join(WK, 'remote.json'); fs.rmSync(f, { force: true });
  assert.equal(J.jobRemote().pace_stop_pct, 90, 'the shipped block says 90, as the code did');
  assert.equal(J.jobRemote({ jobStopPct: 80 }).pace_stop_pct, 80);
  assert.equal(J.jobRemote({}).pace_stop_pct, 90, 'the key deleted: the old 90');
  assert.equal(J.jobRemote(null).pace_stop_pct, 90);
  for (const v of [0, -5, 101, '80', NaN, null, [80]]) assert.equal(J.jobRemote({ jobStopPct: v }).pace_stop_pct, 90, `an unusable value (${JSON.stringify(v)}) is not used`);
  const base = J.jobRemote({ jobStopPct: 80 }); assert.equal(base.max_jobs, 2); assert.equal(base.job_hours, 3);   // nothing else moves
  fs.writeFileSync(f, JSON.stringify({ pace_stop_pct: 70 }));
  try {
    assert.equal(J.jobRemote({ jobStopPct: 80 }).pace_stop_pct, 70, 'the owner\'s own number wins'); assert.equal(J.jobRemote().pace_stop_pct, 70);
    fs.writeFileSync(f, JSON.stringify({ pace_stop_pct: '70', max_jobs: 5 }));
    const r = J.jobRemote({ jobStopPct: 80 }); assert.equal(r.pace_stop_pct, 80, 'text in remote.json was never read as a number'); assert.equal(r.max_jobs, 5);
  } finally { fs.rmSync(f, { force: true }); }
});

test('the code holds no second copy of the moved numbers', () => {
  const src = f => fs.readFileSync(path.join(ROOT, 'bin', f), 'utf8').split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  assert.doesNotMatch(src('steward-lib.mjs'), /five\s*>=\s*0\.75\b/, 'paceReading compares with the configured share');
  assert.match(src('steward-lib.mjs'), /p\.fiveHourSlow \?\? 0\.75/, 'the old number is only the value used when the key is deleted');
  const h = src('wk-handoff.mjs'); assert.equal((h.match(/0\.85/g) || []).length, 1, 'wk-handoff names 0.85 once: the value used when the key is deleted'); assert.equal((h.match(/0\.92/g) || []).length, 1);
  assert.doesNotMatch(src('wk-job.mjs'), /\breadRemote\(\)(?!, own)/, 'every start check in wk-job reads the line through jobRemote');
});
