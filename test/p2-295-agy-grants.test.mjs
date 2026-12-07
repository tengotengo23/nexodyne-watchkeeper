// P2-295: Watchkeeper's routine commands approved beforehand in Antigravity's settings (globalPermissionGrants.allow).
// Everything runs under a temporary HOME and WK_HOME; the real ~/.wk and ~/.gemini are never touched.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'p295-grants-'));
const HOME = path.join(base, 'home');
fs.mkdirSync(HOME, { recursive: true });
process.env.HOME = HOME;
process.env.WK_HOME = path.join(HOME, '.wk');
process.env.WK_NODE = process.execPath;
const lib = await import('../bin/antigravity-lib.mjs');
const { wkGrants, safeGrant, applyAutonomy, grantStatus, grantsRecordFile, GRANT_TABLE, agyConfigFile } = lib;

after(() => fs.rmSync(base, { recursive: true, force: true }));

const ROOT = '/opt/wk';
const NODE = '/opt/homebrew/bin/node';
const WKH = '/Users/someone/.wk';
const ctx = { root: ROOT, node: NODE, wkHome: WKH };

const EXPECTED_PLAIN = [
  // P2-295 fix B: discard is the owner's step (B-M2); add only as Gemini's own (B-S6); wk-takeover only brief, status, publish (B-S1)
  ...['inbox', 'take', 'done', 'list', 'show', 'add --from gemini'].map(s => `command(${NODE} ${ROOT}/bin/wk-task.mjs ${s})`),
  ...['brief', 'status', 'publish'].map(s => `command(${NODE} ${ROOT}/bin/wk-takeover.mjs ${s})`),
  ...['add', 'list'].map(s => `command(${NODE} ${ROOT}/bin/wk-suggest.mjs ${s})`),
  `command(${NODE} ${ROOT}/bin/wk-status.mjs)`,
  ...['ask', 'list', 'show'].map(s => `command(${NODE} ${ROOT}/bin/wk-ask-claude.mjs ${s})`),
  // P2-303: Gemini hands project work to Claude Code (never the internal _job step)
  ...['run', 'wait', 'list', 'show', 'stop'].map(s => `command(${NODE} ${ROOT}/bin/wk-claude.mjs ${s})`),
  ...['bin', 'core', 'config', 'skills', 'antigravity'].map(d => `read_file(${ROOT}/${d})`),
  // P2-295 fix B-S3: write_file only for worktrees (and, P2-303, the briefs for Claude); the rest of the home is read-only
  `read_file(${WKH}/worktrees)`, `write_file(${WKH}/worktrees)`, `read_file(${WKH}/claude-briefs)`, `write_file(${WKH}/claude-briefs)`,
  ...['tasks', 'bridge', 'runs', 'handoff', 'gemini', 'learning', 'advice', 'ledger.jsonl', 'suggestions.jsonl', '.suggest.lock', 'shared-workspace.json', 'shared-workspace.lock'].map(n => `read_file(${WKH}/${n})`),
  ...['KILL', 'watchdog', 'steward', 'watch.json', 'ask.json'].map(n => `read_file(${WKH}/${n})`),
];

test('the exact grant strings for a plain home', () => {
  const r = wkGrants(ctx);
  assert.equal(r.reason, null);
  assert.deepEqual(r.dropped, []);
  assert.deepEqual(r.grants, EXPECTED_PLAIN);
});

test("answering the owner's cards is never approved beforehand: wk-suggest is granted for add and list only", () => {
  assert.deepEqual([...GRANT_TABLE.commands['wk-suggest.mjs']], ['add', 'list']);
  const g = wkGrants(ctx).grants;
  assert.ok(!g.includes(`command(${NODE} ${ROOT}/bin/wk-suggest.mjs)`), 'no whole-program grant: its prefix would cover decide');
  assert.ok(!g.some(x => /wk-suggest\.mjs'? decide/.test(x)), 'no decide grant');
  for (const hand of [`command(${NODE} ${ROOT}/bin/wk-suggest.mjs)`, `command(${NODE} ${ROOT}/bin/wk-suggest.mjs decide)`]) {
    const v = safeGrant(hand, ctx); assert.equal(v.ok, false, hand); assert.match(v.reason, /never approved beforehand/, hand);
  }
  assert.equal(lib.commandGrantFor(`${NODE} ${ROOT}/bin/wk-suggest.mjs decide 20261130-000000-ab ok`, ctx), null);
  assert.equal(lib.commandGrantFor(`${NODE} ${ROOT}/bin/wk-suggest.mjs`, ctx), null);
  assert.equal(lib.commandGrantFor(`${NODE} ${ROOT}/bin/wk-suggest.mjs add --from gemini --title x`, ctx), `command(${NODE} ${ROOT}/bin/wk-suggest.mjs add)`);
  assert.equal(lib.commandGrantFor(`${NODE} ${ROOT}/bin/wk-suggest.mjs list --decided`, ctx), `command(${NODE} ${ROOT}/bin/wk-suggest.mjs list)`);
});

test('a home with a space: command words are quoted, file grants stay as plain paths', () => {
  const sp = { root: '/Users/a b/Watch keeper', node: '/Users/a b/node/bin/node', wkHome: '/Users/a b/.wk' };
  const r = wkGrants(sp);
  assert.equal(r.reason, null);
  assert.ok(r.grants.includes(`command('/Users/a b/node/bin/node' '/Users/a b/Watch keeper/bin/wk-task.mjs' take)`));
  assert.ok(r.grants.includes(`command('/Users/a b/node/bin/node' '/Users/a b/Watch keeper/bin/wk-status.mjs')`));
  assert.ok(r.grants.includes('read_file(/Users/a b/Watch keeper/bin)'));
  assert.ok(r.grants.includes('write_file(/Users/a b/.wk/worktrees)'));
  assert.ok(!r.grants.includes('write_file(/Users/a b/.wk/tasks)'));
  assert.equal(r.grants.length, EXPECTED_PLAIN.length);
});

test('a path with a quote, a newline, a bracket or a star gives no grants and a reason', () => {
  for (const bad of ["/Users/o'neil/wk", '/Users/a\nb/wk', '/Users/a(b)/wk', '/Users/a*/wk']) {
    for (const which of ['root', 'node', 'wkHome']) {
      const r = wkGrants({ ...ctx, [which]: bad });
      assert.deepEqual(r.grants, [], `${which}=${JSON.stringify(bad)}`);
      assert.match(r.reason, /quote, a newline, a bracket or a star/);
    }
  }
});

test('every "never" item is absent from the table', () => {
  const g = wkGrants(ctx).grants, all = g.join('\n');
  for (const prog of ['wk.mjs', 'wk-ask.mjs', 'wk-release', 'wk-sign', 'wk-pin', 'wk-skill-sync', 'publish-public', 'wk-remote']) {
    assert.ok(!g.some(x => x.includes(`/bin/${prog}`)), prog);
  }
  for (const sub of ['merge', 'undo', 'automerge', 'add', 'hold', 'release', 'sweep', 'approve-remove']) {
    assert.ok(!g.includes(`command(${NODE} ${ROOT}/bin/wk-task.mjs ${sub})`), sub);
    // the one grant that may end in a never-word: posting a suggestion (wk-suggest.mjs add) is the worker's own step;
    // the never-word add is wk-task.mjs add (queueing work), checked exactly on the line above
    assert.ok(!g.some(x => x.endsWith(` ${sub})`) && x !== `command(${NODE} ${ROOT}/bin/wk-suggest.mjs add)`), sub);
  }
  assert.ok(!g.includes(`read_file(${WKH})`) && !g.includes(`write_file(${WKH})`), '~/.wk itself');
  for (const n of ['remote-keys.json', 'api-drive', 'remote.json', 'remote-pending.json', 'remote-log', 'backups', 'owner-inbox.jsonl', 'chat-sessions.json', 'update.json', 'antigravity-hook.json', 'antigravity-autonomy.json', 'antigravity-grants.json']) {
    assert.ok(!all.includes(`${WKH}/${n}`), n);
  }
  assert.ok(!/key|secret|token|vapid/i.test(all.replaceAll(WKH, '').replaceAll(ROOT, '')), 'no key, secret, token or vapid name');
  assert.ok(!all.includes('*'), 'no wildcard');
  assert.ok(g.every(x => !x.startsWith('command(') || x.includes(`${ROOT}/bin/`)), 'commands only from bin');
  assert.ok(g.filter(x => x.startsWith('read_file(') && x.includes(ROOT)).every(x => GRANT_TABLE.readDirs.some(d => x === `read_file(${ROOT}/${d})`)), 'read_file only for the five code folders');
});

test('safeGrant refuses wildcards, broad, unsandboxed, relative, foreign and outside-bin grants', () => {
  const no = (s, re) => { const v = safeGrant(s, ctx); assert.equal(v.ok, false, s); if (re) assert.match(v.reason, re, s); };
  no('command(*)', /too broad/);
  no('read_file(*)', /too broad/);
  no('read_file(/)', /too broad/);
  no('write_file(/)', /too broad/);
  no('mcp(*)', /too broad/);
  no(`command(${NODE} ${ROOT}/bin/wk-task.mjs *)`, /wildcard/);
  no(`read_file(${ROOT}/*)`, /wildcard/);
  no(`unsandboxed(command(${NODE} ${ROOT}/bin/wk-status.mjs))`);
  no('read_file(bin)', /not an absolute path/);
  no('write_file(./tasks)', /not an absolute path/);
  no(`command(/usr/bin/python3 ${ROOT}/bin/wk-status.mjs)`, /node/);
  no(`command(bash ${ROOT}/bin/wk-status.mjs)`, /node/);
  no(`command(${NODE} /tmp/wk-status.mjs)`, /bin folder/);
  no(`command(${NODE} ${ROOT}/core/wk-status.mjs)`, /bin folder/);
  no(`command(${NODE} ${ROOT}/bin/../bin2/wk-status.mjs)`, /bin folder/);
  no(`command(${NODE} ${ROOT}/bin/wk.mjs setup)`, /never/);
  no(`command(${NODE} ${ROOT}/bin/wk-task.mjs merge)`, /never/);
  no(`command(${NODE} ${ROOT}/bin/wk-task.mjs)`, /never/);
  no(`command(${NODE} ${ROOT}/bin/wk-release.mjs)`, /never/);
  no(`command(${NODE} ${ROOT}/bin/wk-status.mjs; rm -rf /)`, /plain command/);
  no(`command(${NODE} ${ROOT}/bin/wk-status.mjs | sh)`, /plain command/);
  no(`read_file(${WKH})`, /itself/);
  no(`read_file(/Users/someone)`, /itself/);
  no(`read_file(${WKH}/remote-keys.json)`, /protected/);
  no(`read_file(${WKH}/api-drive/x)`, /protected/);
  no(`write_file(${WKH}/my-token.txt)`, /protected/);
  no(`read_file(${WKH}/backups)`, /protected/);
  // every remote-control file, the phone-reminder ones too (push addresses, the signing key, what was sent)
  for (const n of ['remote.json', 'remote-pending.json', 'remote-log.jsonl', 'remote-log.1.jsonl', 'remote-push.json', 'remote-vapid.json', 'remote-seen.jsonl', 'remote-status.json', 'remote-remind.json']) {
    no(`read_file(${WKH}/${n})`, /protected/); no(`write_file(${WKH}/${n})`, /protected/);
  }
  // a name that only starts with the same letters is not swept in by that rule
  assert.equal(safeGrant(`read_file(${WKH}/tasks/remotes-of-a-task.txt)`, ctx).ok, true, 'remotes-of-a-task.txt is not a remote-control file');
  // review: a protected name deeper down, folders outside Watchkeeper's own, and kinds the table never uses
  no(`read_file(${WKH}/tasks/x/remote-keys.json)`, /protected/);
  no(`write_file(${WKH}/tasks/api-drive/x)`, /protected/);
  no('read_file(/Users/someone/.ssh)', /outside the folders/);
  no('write_file(/Users/someone/Projects/site)', /outside the folders/);
  no(`write_file(${ROOT}/bin)`, /outside the folders/);
  no(`read_file(${ROOT}/docs)`, /outside the folders/);
  no(`read_file(${ROOT})`, /outside the folders/);
  no('read_url(github.com)', /never approves/);
  no('mcp(github/list_issues)', /never approves/);
  no('execute_url(example.com)', /never approves/);
  no('download_url(example.com)', /never approves/);
  no(`command(${NODE} ${ROOT}/bin/../bin/wk-status.mjs)`, /not written plainly/);
  assert.equal(safeGrant(`command(${NODE} ${ROOT}/bin/wk-task.mjs take)`, ctx).ok, true);
  assert.equal(safeGrant(`read_file(${ROOT}/bin)`, ctx).ok, true);
  assert.equal(safeGrant(`read_file(${ROOT}/bin/wk-task.mjs)`, ctx).ok, true);
  assert.equal(safeGrant(`write_file(${WKH}/worktrees)`, ctx).ok, true);
  assert.equal(safeGrant(`write_file(${WKH}/tasks)`, ctx).ok, false, 'B-S3: write_file only for worktrees');
  assert.equal(safeGrant(`read_file(${WKH}/steward)`, ctx).ok, true);
});

// ---------------------------------------------------------------- the merge into Antigravity's settings file
const gctx = () => ({ root: ROOT, node: NODE, wkHome: process.env.WK_HOME });
const freshHome = () => {
  fs.rmSync(HOME, { recursive: true, force: true });
  fs.mkdirSync(path.join(HOME, '.gemini', 'antigravity'), { recursive: true });
  return agyConfigFile(HOME);
};
const write = (file, obj) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2)); };
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const now = new Date('2026-11-30T01:00:00Z');

test('the merge keeps foreign entries in order, adds each grant once, and is a no-op the second time', () => {
  const file = freshHome();
  const foreign = ['command(git status)', 'read_file(/Users/someone/notes)', `command(${NODE} ${ROOT}/bin/wk-status.mjs)`];
  write(file, { userSettings: { globalPermissionGrants: { allow: foreign, deny: ['command(rm)'], ask: ['command(git push)'] }, other: 1 }, extra: { a: 1 } });
  const r = applyAutonomy({ mode: 'full', file, now, grants: gctx() });
  assert.equal(r.state, 'set');
  const want = wkGrants(gctx()).grants;
  const c = read(file), allow = c.userSettings.globalPermissionGrants.allow;
  assert.deepEqual(allow.slice(0, 3), foreign, 'foreign entries first, in order');
  for (const g of want) assert.equal(allow.filter(x => x === g).length, 1, `once: ${g}`);
  assert.equal(allow.length, 3 + want.length - 1, 'the hand-added wk-status grant is not added twice');
  assert.deepEqual(c.userSettings.globalPermissionGrants.deny, ['command(rm)']);
  assert.deepEqual(c.userSettings.globalPermissionGrants.ask, ['command(git push)']);
  assert.equal(c.userSettings.other, 1);
  assert.deepEqual(c.extra, { a: 1 });
  const rec = read(grantsRecordFile());
  assert.ok(!rec.added.includes(`command(${NODE} ${ROOT}/bin/wk-status.mjs)`), 'the record does not claim the hand-added entry');
  assert.equal(fs.statSync(grantsRecordFile()).mode & 0o777, 0o600);
  const before2 = fs.readFileSync(file, 'utf8');
  const r2 = applyAutonomy({ mode: 'full', file, now, grants: gctx() });
  assert.equal(r2.state, 'current');
  assert.deepEqual(r2.addedGrants, []);
  assert.equal(fs.readFileSync(file, 'utf8'), before2, 'second run changes nothing');
});

test('a grant the owner put under deny or ask is held back, and grantStatus says so', () => {
  const file = freshHome();
  const g = `command(${NODE} ${ROOT}/bin/wk-task.mjs take)`;
  write(file, { userSettings: { globalPermissionGrants: { ask: [g] } } });
  const r = applyAutonomy({ mode: 'full', file, now, grants: gctx() });
  assert.deepEqual(r.skippedGrants, [g]);
  assert.ok(!read(file).userSettings.globalPermissionGrants.allow.includes(g));
  const s = grantStatus({ file, ...gctx() });
  assert.deepEqual(s.held_back, [g]);
  assert.deepEqual(s.missing, [g]);
  assert.equal(s.present.length, wkGrants(gctx()).grants.length - 1);
});

test('keep removes only our grants; foreign ones stay', () => {
  const file = freshHome();
  write(file, { userSettings: { globalPermissionGrants: { allow: ['command(git status)'] } } });
  applyAutonomy({ mode: 'full', file, now, grants: gctx() });
  const r = applyAutonomy({ mode: 'keep', file, now, grants: gctx() });
  assert.equal(r.state, 'kept');
  assert.equal(r.removedGrants.length, wkGrants(gctx()).grants.length);
  assert.deepEqual(read(file).userSettings.globalPermissionGrants.allow, ['command(git status)']);
  assert.deepEqual(read(grantsRecordFile()).added, []);
});

test('a moved root replaces the old entries', () => {
  const file = freshHome();
  write(file, { userSettings: { globalPermissionGrants: { allow: ['command(git status)'] } } });
  applyAutonomy({ mode: 'full', file, now, grants: gctx() });
  const moved = { ...gctx(), root: '/opt/wk2' };
  const r = applyAutonomy({ mode: 'full', file, now, grants: moved });
  const allow = read(file).userSettings.globalPermissionGrants.allow;
  assert.ok(r.removedGrants.length > 0);
  assert.ok(!allow.some(x => x.includes(`${ROOT}/`)), 'no old-root entry left');
  assert.ok(allow.includes(`command(${NODE} /opt/wk2/bin/wk-task.mjs take)`));
  assert.equal(allow[0], 'command(git status)');
  assert.deepEqual(new Set(read(grantsRecordFile()).added), new Set(wkGrants(moved).grants));
});

test('wrong types are left alone', () => {
  for (const gpg of ['text', ['a'], { allow: 'command(x)' }]) {
    const file = freshHome();
    write(file, { userSettings: { globalPermissionGrants: gpg } });
    const r = applyAutonomy({ mode: 'full', file, now, grants: gctx() });
    assert.ok(r.grantsWrongType, JSON.stringify(gpg));
    assert.deepEqual(read(file).userSettings.globalPermissionGrants, gpg);
    assert.ok(grantStatus({ file, ...gctx() }).wrong_type);
  }
});

test('a broken file is repaired, written at 0600, and the old one backed up', () => {
  const file = freshHome();
  const raw = '{\n  "userSettings": {\n    "a": 1\n    "globalPermissionGrants": { "allow": ["command(git status)"] }\n  }\n}\n';
  write(file, raw);
  const r = applyAutonomy({ mode: 'full', file, now, grants: gctx() });
  assert.equal(r.state, 'set');
  assert.equal(r.repaired, true);
  const c = read(file);
  assert.equal(c.userSettings.a, 1);
  assert.equal(c.userSettings.globalPermissionGrants.allow[0], 'command(git status)');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(r.backup && fs.existsSync(path.join(r.backup, 'config.json')));
  assert.equal(fs.readFileSync(path.join(r.backup, 'config.json'), 'utf8'), raw);
});

test('a dry run writes nothing', () => {
  const file = freshHome();
  write(file, { userSettings: { globalPermissionGrants: { allow: ['command(git status)'] } } });
  const before3 = fs.readFileSync(file, 'utf8');
  const r = applyAutonomy({ mode: 'full', file, dryRun: true, now, grants: gctx() });
  assert.equal(r.state, 'would-set');
  assert.equal(r.addedGrants.length, wkGrants(gctx()).grants.length);
  assert.equal(fs.readFileSync(file, 'utf8'), before3);
  assert.ok(!fs.existsSync(grantsRecordFile()));
  assert.ok(!fs.existsSync(path.join(process.env.WK_HOME, 'backups')));
  assert.ok(!fs.existsSync(path.join(process.env.WK_HOME, 'antigravity-autonomy.json')));
});

test('the temporary HOME is used, never the real one', () => {
  assert.ok(agyConfigFile().startsWith(base));
  assert.ok(grantsRecordFile().startsWith(base));
});
