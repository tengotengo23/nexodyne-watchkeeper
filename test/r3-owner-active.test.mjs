// P2-305 R3, owner-fit must-fix 4 (self-starvation): ownerActive(cfg, now, { excludeSessionIds }) skips the transcripts of the
// sessions that are not the owner's (the week engine's own and every job's), so the engine's own work never reads as "the owner is working".
// The projects folder here is a fake ~/.claude/projects inside a temporary folder.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wk-r3-owner-')));
const HOME = path.join(TOP, 'home');
fs.mkdirSync(path.join(HOME, '.wk'), { recursive: true });
for (const k of ['CLAUDE_PLUGIN_ROOT', 'WK_NOW', 'WK_CLAUDE_HOME', 'WK_STEWARD_DIR']) delete process.env[k];
Object.assign(process.env, { HOME, USERPROFILE: HOME, WK_HOME: path.join(HOME, '.wk'), WK_POLICY_SHA256: '' });
after(() => { try { fs.rmSync(TOP, { recursive: true, force: true }); } catch {} });

const S = await import(pathToFileURL(path.join(ROOT, 'bin', 'steward-lib.mjs')).href);
const cfg = { pace: { ownerActiveMin: 10 } }, NOW = Date.parse('2026-12-07T10:00:00Z');
const PROJECTS = path.join(HOME, '.claude', 'projects');
const wipe = () => { fs.rmSync(PROJECTS, { recursive: true, force: true }); fs.mkdirSync(PROJECTS, { recursive: true }); };
// one transcript: <projects>/<folder>/<session>.jsonl, last written ageMin minutes before NOW
const transcript = (folder, session, ageMin) => {
  const f = path.join(PROJECTS, folder, session + '.jsonl'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, '{}\n');
  const t = new Date(NOW - ageMin * 60000); fs.utimesSync(f, t, t); return f;
};
const near = (a, b) => assert.ok(Math.abs(a - b) < 0.01, `${a} is not ${b}`);

test('the default Claude home is ~/.claude: a fresh transcript there means the owner is working', () => {
  wipe(); transcript('-Users-me-Projects-site', 'owner-1', 2);
  const r = S.ownerActive(cfg, NOW); assert.equal(r.active, true); near(r.ageMin, 2);
});

test('a job\'s own transcript is skipped by its session id; the owner then reads as idle', () => {
  wipe(); transcript('-Users-me-Projects-site', 'sess-job-1', 1); transcript('-Users-me-Projects-site', 'owner-1', 25);
  let r = S.ownerActive(cfg, NOW); assert.equal(r.active, true, 'without the list the job\'s transcript counts, as before'); near(r.ageMin, 1);
  r = S.ownerActive(cfg, NOW, { excludeSessionIds: ['sess-job-1'] }); assert.equal(r.active, false, 'the engine\'s own job does not hold the engine'); near(r.ageMin, 25);
});

test('only the named sessions are skipped: the owner\'s fresh tab still holds', () => {
  wipe(); transcript('-Users-me-Projects-site', 'sess-job-1', 1); transcript('-Users-me-Projects-site', 'sess-job-2', 3); transcript('-Users-me-Projects-book', 'owner-2', 4);
  const r = S.ownerActive(cfg, NOW, { excludeSessionIds: ['sess-job-1', 'sess-job-2'] }); assert.equal(r.active, true); near(r.ageMin, 4);
});

test('a skipped session is skipped in every project folder; with nothing else there is no reading at all', () => {
  wipe(); transcript('-Users-me-Projects-site', 'sess-job-1', 1); transcript('-Users-me-Projects-book', 'sess-job-1', 2);
  assert.deepEqual(S.ownerActive(cfg, NOW, { excludeSessionIds: new Set(['sess-job-1']) }), { active: false, ageMin: null });
});

test('the list takes whole ids only, and odd entries are ignored', () => {
  wipe(); transcript('-Users-me-Projects-site', 'sess-job-10', 1);
  for (const list of [['sess-job-1'], ['sess-job'], [''], [null, 7, {}], ['sess-job-10.jsonl'], ['../sess-job-10']]) {
    const r = S.ownerActive(cfg, NOW, { excludeSessionIds: list }); assert.equal(r.active, true, JSON.stringify(list)); near(r.ageMin, 1);
  }
  assert.equal(S.ownerActive(cfg, NOW, { excludeSessionIds: ['sess-job-10'] }).active, false);
});

test('no third argument, an empty one or an empty list: the same answer as before this package', () => {
  wipe(); transcript('-Users-me-Projects-site', 'owner-1', 5); transcript('-Users-me-Projects-site', 'owner-old', 500);
  const want = S.ownerActive(cfg, NOW); assert.equal(want.active, true); near(want.ageMin, 5);
  for (const third of [undefined, {}, { excludeSessionIds: [] }, { excludeSessionIds: null }, { excludeSessionIds: undefined }]) assert.deepEqual(S.ownerActive(cfg, NOW, third), want);
  wipe(); transcript('-Users-me-Projects-site', 'owner-1', 10.5);
  assert.equal(S.ownerActive(cfg, NOW).active, false, 'idle from the configured minutes on'); assert.equal(S.ownerActive(cfg, NOW, { excludeSessionIds: ['x'] }).active, false);
  wipe(); assert.deepEqual(S.ownerActive(cfg, NOW, { excludeSessionIds: ['x'] }), { active: false, ageMin: null });
});

test('WK_CLAUDE_HOME still names the Claude home, with the list too', () => {
  wipe(); transcript('-Users-me-Projects-site', 'owner-1', 1);
  const other = path.join(TOP, 'claudehome'), f = path.join(other, 'projects', 'p', 'sess-job-9.jsonl');
  fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, '{}\n'); const t = new Date(NOW - 3 * 60000); fs.utimesSync(f, t, t);
  process.env.WK_CLAUDE_HOME = other;
  try {
    near(S.ownerActive(cfg, NOW).ageMin, 3);
    assert.deepEqual(S.ownerActive(cfg, NOW, { excludeSessionIds: ['sess-job-9'] }), { active: false, ageMin: null });
  } finally { delete process.env.WK_CLAUDE_HOME; }
});
