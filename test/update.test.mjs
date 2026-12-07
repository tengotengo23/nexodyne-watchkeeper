// wk-update and wk-release (P2-209). Every test builds its own world in a temp folder: a bare "GitHub" repo, the
// developer's clone and the other computer's clone, made from this folder's files. HOME, WK_HOME, the Gemini plugin
// folder, the editors (fake command lines) and launchd (a fake launchctl) all point into it, so the real ~/.wk,
// LaunchAgents, ~/.gemini and editors are never touched.
import nodeTest from "node:test";
// P2-282: these tests run sh stubs (launchctl, systemctl, sh -c); on Windows each one is skipped with the reason.
const UNIX_ONLY = process.platform === "win32" && "needs sh stub scripts (launchctl, systemctl, sh -c), which Windows does not run";
const test = UNIX_ONLY ? (name, o, f) => nodeTest(name, { ...(typeof o === "object" && o ? o : {}), skip: UNIX_ONLY }, typeof o === "function" ? o : f) : nodeTest;
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseVersion, cmpVersion, newestTag, plist, fetchProblem } from '../bin/wk-update.mjs';
import { manifestBytes, gitChannelFile, cacheWrite, cacheRead, parseUpdate, pinnedKey, fingerprint } from '../bin/channel-lib.mjs';
process.env.WK_ALLON = '0';   // P2-306: a move to a new release here never runs the real installers (wk-update's daily-checks step)

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.join(here, '..');
const UPDATE = path.join(root, 'bin', 'wk-update.mjs'), RELEASE = path.join(root, 'bin', 'wk-release.mjs');
const CUR = JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8')).version;
const NEXT = (([a, b]) => `${a}.${b + 1}.0`)(parseVersion(CUR));
const PANEL = 'nexodyne.watchkeeper-panel';
// P2-272: a follower moves only to a release the developer signed. The tests sign with their own key, pinned in WK_HOME.
const TESTKEY = generateKeyPairSync('ed25519'), OTHERKEY = generateKeyPairSync('ed25519');
const pubPem = k => k.publicKey.export({ type: 'spki', format: 'pem' });
// the files wk-release bumps: public/README.md and the kit's INSTALL.html only where they exist (this repository has both, the public copy neither)
const ALWAYS = ['.claude-plugin/plugin.json', '.claude-plugin/marketplace.json', 'panel/package.json', 'antigravity/plugins/watchkeeper/plugin.json', 'server.json', 'README.md'];
const SOMETIMES = ['public/README.md', 'panel/install/INSTALL.html'];
const RELEASE_FILES = [...ALWAYS, ...SOMETIMES.filter(f => fs.existsSync(path.join(root, f)))];
// The repository's own release state (its real public key and the signed channel files) never enters a test world:
// each world pins its own test key, and a real signature in the copy would be checked against that key.
const OWN_RELEASE_STATE = f => f === 'release/release-key.pub' || f.startsWith('release/channel/');
const FILES = spawnSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' }).stdout.split('\0').filter(f => f && fs.existsSync(path.join(root, f)) && !OWN_RELEASE_STATE(f));

function world({ pin = true } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wk-upd-')));
  const home = path.join(base, 'home'), bare = path.join(base, 'origin.git'), dev = path.join(base, 'dev'), user = path.join(base, 'user');
  fs.mkdirSync(home);
  const env = { ...process.env, HOME: home, WK_HOME: path.join(home, '.wk'), WK_UPDATE_REPO: user, WK_IDE_CLIS: '',
    // S7: without update.json in git a follower reads the https channel; here a closed local port, so the tests never use the network
    WK_CHANNEL_URL: 'https://127.0.0.1:9/watchkeeper/channel/',
    WK_GEMINI_PLUGINS: path.join(home, '.gemini', 'config', 'plugins'), WK_SECRET_SCAN: '', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
  delete env.CLAUDE_PLUGIN_ROOT;
  const g = (cwd, ...a) => { const r = spawnSync('git', a, { cwd, env, encoding: 'utf8' }); assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
  g(base, 'init', '-q', '--bare', '-b', 'main', bare);
  for (const f of FILES) { fs.mkdirSync(path.dirname(path.join(dev, f)), { recursive: true }); fs.copyFileSync(path.join(root, f), path.join(dev, f)); }
  g(dev, 'init', '-q', '-b', 'main'); g(dev, 'add', '-A'); g(dev, 'commit', '-q', '-m', 'start'); g(dev, 'tag', '-a', `v${CUR}`, '-m', 'start');
  g(dev, 'remote', 'add', 'origin', bare); g(dev, 'push', '-q', 'origin', 'main', '--tags');
  g(base, 'clone', '-q', bare, user);
  fs.mkdirSync(env.WK_HOME, { recursive: true }); if (pin) fs.writeFileSync(path.join(env.WK_HOME, 'release-key.pub.pem'), pubPem(TESTKEY));
  const w = { base, home, bare, dev, user, env, g,
    head: (d = user) => g(d, 'rev-parse', 'HEAD'),
    run: (args, extra = {}, bin = UPDATE) => spawnSync(process.execPath, [bin, ...args], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 180000 }),
    rec: () => JSON.parse(fs.readFileSync(path.join(env.WK_HOME, 'update.json'), 'utf8')),
    // the developer releases: the four version places, optional file edits, a commit, an annotated tag, a push
    release(v, edits = {}, { tag = `v${v}`, bump = true } = {}) {
      if (bump) {
        for (const f of ['.claude-plugin/plugin.json', '.claude-plugin/marketplace.json', 'panel/package.json', 'server.json']) {
          const p = path.join(dev, f); fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace(/("version"\s*:\s*")\d+\.\d+\.\d+/, `$1${v}`));
        }
        const r = path.join(dev, 'README.md'); fs.writeFileSync(r, fs.readFileSync(r, 'utf8').replace(/^(# .*· v)\d+\.\d+\.\d+/, `$1${v}`));
      }
      for (const [f, s] of Object.entries(edits)) fs.appendFileSync(path.join(dev, f), s);
      g(dev, 'add', '-A'); g(dev, 'commit', '-q', '-m', `release ${v}`);
      if (tag) g(dev, 'tag', '-a', tag, '-m', tag);
      g(dev, 'push', '-q', 'origin', 'main', '--tags');
      return g(dev, 'rev-parse', 'HEAD');
    },
    // the developer signs a release: release/channel/update.json + .sig on main (over = fields to change, bytes = tamper)
    sign(v, commit, over = {}, key = TESTKEY, tamper = null) {
      const d = path.join(dev, 'release', 'channel'); fs.mkdirSync(d, { recursive: true });
      const bytes = manifestBytes({ schema: 1, type: 'update', product: 'watchkeeper', version: v, tag: `v${v}`, commit, released_at: new Date().toISOString(), notes: '', ...over });
      fs.writeFileSync(path.join(d, 'update.json.sig'), edSign(null, bytes, key.privateKey).toString('base64') + '\n');
      fs.writeFileSync(path.join(d, 'update.json'), tamper ? tamper(bytes) : bytes);
      g(dev, 'add', '-A'); g(dev, 'commit', '-q', '-m', `sign ${v}`); g(dev, 'push', '-q', 'origin', 'main');
    },
    // an editor's command line: lists and installs extensions in its own state file, and logs every call
    ide(name, installed) {
      const f = path.join(base, name), st = `${f}.json`, calls = `${f}.calls`;
      fs.writeFileSync(st, JSON.stringify(installed));
      fs.writeFileSync(f, `#!${process.execPath}
const fs = require('fs'), cp = require('child_process'), a = process.argv.slice(2), st = ${JSON.stringify(st)};
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(a) + '\\n');
const s = JSON.parse(fs.readFileSync(st, 'utf8'));
if (a[0] === '--list-extensions') { for (const [k, v] of Object.entries(s)) console.log(k + '@' + v); process.exit(0); }
if (a[0] === '--install-extension' && a[2] === '--force' && fs.existsSync(a[1])) {
  s[${JSON.stringify(PANEL)}] = JSON.parse(cp.execFileSync('unzip', ['-p', a[1], 'extension/package.json'])).version;
  fs.writeFileSync(st, JSON.stringify(s)); console.log('installed'); process.exit(0);
}
console.error('bad call'); process.exit(2);
`, { mode: 0o755 });
      return { cli: f, state: () => JSON.parse(fs.readFileSync(st, 'utf8')), calls: () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []) };
    },
  };
  return w;
}
// maxRetries: a child process can still be closing files in the test's own temp folder (ENOTEMPTY once, 24 Nov 00:04).
const done = w => fs.rmSync(w.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

test('versions compare as numbers and the newest release tag wins', () => {
  assert.equal(cmpVersion('0.10.0', '0.9.9'), 1);
  assert.equal(cmpVersion('v1.2.3', '1.2.3'), 0);
  assert.equal(parseVersion('v1.2'), null);
  assert.equal(newestTag(['v0.2.0', 'v0.10.0', 'v0.9.1', 'v1.0.0-beta', 'x1.0.0', 'release']), 'v0.10.0');
  assert.equal(newestTag([]), null);
});

test('up to date: nothing moves and nothing is installed', () => {
  const w = world();
  try {
    const before = w.head(), ide = w.ide('editor-a', { 'other.ext': '1.0.0' });
    const r = w.run(['check'], { WK_IDE_CLIS: ide.cli });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`Watchkeeper ${CUR.replace(/\./g, '\\.')} is up to date`));
    assert.equal(w.head(), before);
    const rec = w.rec();
    assert.equal(rec.result, 'up to date'); assert.equal(rec.newest, `v${CUR}`);
    assert.deepEqual(rec.steps.map(s => [s.what, s.state]), [['gemini', 'not installed']]);
    assert.deepEqual(ide.calls(), [['--list-extensions', '--show-versions']], 'an editor without the panel is only looked at');
    assert.match(fs.readFileSync(path.join(w.env.WK_HOME, 'update.log'), 'utf8'), /up to date v/);
  } finally { done(w); }
});

test('a new release: fast-forward, Gemini skill re-rendered, the panel reinstalled only where it is installed', () => {
  const w = world();
  try {
    const inst = spawnSync(process.execPath, [path.join(w.user, 'bin', 'wk-ask-claude.mjs'), 'install-antigravity', '--dest', w.env.WK_GEMINI_PLUGINS], { env: w.env, encoding: 'utf8' });
    assert.equal(inst.status, 0, inst.stderr);
    const a = w.ide('editor-a', { [PANEL]: CUR, 'other.ext': '1.0.0' }), b = w.ide('editor-b', { 'other.ext': '2.0.0' });
    const skill = 'antigravity/plugins/watchkeeper/skills/ask-claude/SKILL.md';
    const tagged = w.release(NEXT, { [skill]: '\nRelease test line.\n' }); w.sign(NEXT, tagged);
    const r = w.run(['check'], { WK_IDE_CLIS: `${a.cli}:${b.cli}` });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(w.head(), tagged, 'moved to the release');
    assert.equal(w.g(w.user, 'symbolic-ref', '--short', 'HEAD'), 'main', 'still on main');
    const rec = w.rec();
    assert.equal(rec.result, 'updated'); assert.deepEqual(rec.moved, { from: CUR, to: NEXT }); assert.equal(rec.version, NEXT);
    assert.match(fs.readFileSync(path.join(w.env.WK_GEMINI_PLUGINS, 'watchkeeper', 'skills', 'ask-claude', 'SKILL.md'), 'utf8'), /Release test line\./);
    assert.ok(fs.readdirSync(path.join(w.env.WK_HOME, 'backups')).some(f => f.startsWith('antigravity-plugin-')), 'the old skill is backed up');
    assert.equal(a.state()[PANEL], NEXT, 'the panel in editor A is the new version (read from the built vsix)');
    assert.deepEqual(b.state(), { 'other.ext': '2.0.0' });
    assert.ok(!b.calls().some(c => c[0] === '--install-extension'), 'editor B is never installed into');
    assert.deepEqual(rec.steps.map(s => [s.what, s.state]), [['gemini', 'updated'], ['panel', 'updated']]);
    assert.match(r.stdout, new RegExp(`Updated to ${NEXT.replace(/\./g, '\\.')} \\(was ${CUR.replace(/\./g, '\\.')}\\)`));
    const s = w.run(['status']);
    assert.match(s.stdout, /Updated to/);
    const again = w.run(['check'], { WK_IDE_CLIS: `${a.cli}:${b.cli}` });
    assert.equal(again.status, 0); assert.equal(w.rec().result, 'up to date');
    assert.deepEqual(w.rec().steps.map(x => x.state), ['current', 'current'], 'a second check changes nothing');
  } finally { done(w); }
});

test('P2-306: a move to a new release switches on the daily checks that call no model; a pause stays; the tabs are never touched', { skip: process.platform !== 'darwin' && 'launchd rows are macOS-only' }, () => {
  const w = world();
  try {
    const calls = path.join(w.base, 'launchctl.calls'), fake = path.join(w.base, 'launchctl');
    fs.writeFileSync(fake, `#!/bin/sh\necho "$@" >> '${calls}'\nexit 0\n`, { mode: 0o755 });
    const agents = path.join(w.base, 'agents'), settings = path.join(w.home, '.claude', 'settings.json');
    fs.writeFileSync(path.join(w.env.WK_HOME, 'skill-sync.paused'), JSON.stringify({ by: 'owner', on: '2026-11-23', ref: 'P2-272', written_at: '2026-11-23T10:00:00Z' }));
    const extra = { WK_ALLON: '', WK_LAUNCHCTL: fake, WK_LAUNCHCTL_PAUSE_MS: '1', WK_LAUNCH_AGENTS: agents, WK_CLAUDE_SETTINGS: settings };
    const tagged = w.release(NEXT); w.sign(NEXT, tagged);
    const r = w.run(['check'], extra);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const step = w.rec().steps.find(s => s.what === 'features');
    assert.ok(step, JSON.stringify(w.rec().steps));
    assert.equal(step.state, 'updated'); assert.deepEqual(step.on, ['radar']); assert.deepEqual(step.paused, ['skills']);
    assert.ok(fs.existsSync(path.join(agents, 'com.nexodyne.watchkeeper-radar.plist')), 'the radar job is written in the sandbox');
    assert.ok(!fs.existsSync(path.join(agents, 'com.nexodyne.watchkeeper-skill-sync.plist')), 'a paused skill check is left off');
    assert.ok(fs.existsSync(path.join(w.env.WK_HOME, 'skill-sync.paused')), 'the pause stays');
    assert.ok(!fs.existsSync(settings), 'the Claude settings file is never written by an update');
    assert.match(fs.readFileSync(calls, 'utf8'), /^bootstrap gui\/\d+ .*com\.nexodyne\.watchkeeper-radar\.plist$/m);
    assert.match(w.run(['status'], extra).stdout, /daily checks: switched on \(radar\)/);
    const again = w.run(['check'], extra);
    assert.equal(again.status, 0);
    assert.ok(!w.rec().steps.some(s => s.what === 'features'), 'no move, no step');
  } finally { done(w); }
});

test('plain commits on main do not move this computer', () => {
  const w = world();
  try {
    const before = w.head();
    w.release(NEXT, { 'README.md': '\nwork in progress\n' }, { tag: null, bump: false });
    const r = w.run(['check']);
    assert.equal(r.status, 0); assert.equal(w.head(), before); assert.equal(w.rec().result, 'up to date');
  } finally { done(w); }
});

test('uncommitted changes stop the move and stay as they are', () => {
  const w = world();
  try {
    const before = w.head(); w.sign(NEXT, w.release(NEXT));
    fs.appendFileSync(path.join(w.user, 'README.md'), '\nmy note\n');
    const r = w.run(['check']);
    assert.equal(r.status, 1);
    assert.equal(w.head(), before);
    assert.match(fs.readFileSync(path.join(w.user, 'README.md'), 'utf8'), /my note/);
    const rec = w.rec(); assert.equal(rec.result, 'problem'); assert.match(rec.problem, /not committed/);
    assert.match(rec.held, /not at release/); assert.deepEqual(rec.steps, [], 'the installed copies are not made from an edited folder');
    assert.match(r.stdout, /was not updated/);
  } finally { done(w); }
});

test('own commits: no fast-forward, the folder needs a hand', () => {
  const w = world();
  try {
    fs.appendFileSync(path.join(w.user, 'README.md'), '\nlocal\n');
    w.g(w.user, 'commit', '-q', '-am', 'local'); const mine = w.head();
    w.sign(NEXT, w.release(NEXT));
    const r = w.run(['check']);
    assert.equal(r.status, 1); assert.equal(w.head(), mine); assert.match(w.rec().problem, /own commits/);
  } finally { done(w); }
});

test('a broken release is not installed', () => {
  const w = world();
  try {
    const before = w.head(); w.sign(NEXT, w.release(NEXT, { 'bin/wk-ledger.mjs': '\nthis is not ( javascript\n' }));
    const r = w.run(['check']);
    assert.equal(r.status, 1); assert.equal(w.head(), before);
    assert.match(w.rec().problem, /broken file \(bin\/wk-ledger\.mjs\)/);
  } finally { done(w); }
});

test('a tag whose files carry another version is refused', () => {
  const w = world();
  try {
    const before = w.head(); w.sign('9.9.9', w.release('9.9.9', { 'README.md': '\nx\n' }, { bump: false }));
    const r = w.run(['check']);
    assert.equal(r.status, 1); assert.equal(w.head(), before);
    assert.match(w.rec().problem, new RegExp(`v9\\.9\\.9 says version ${CUR.replace(/\./g, '\\.')} inside`));
  } finally { done(w); }
});

test('offline: says so and changes nothing', () => {
  const w = world();
  try {
    const before = w.head(); fs.renameSync(w.bare, `${w.bare}-gone`);
    const r = w.run(['check']);
    assert.equal(r.status, 1); assert.equal(w.head(), before); assert.match(w.rec().problem, /could not reach GitHub/);
  } finally { done(w); }
});

test('the kill switch pauses the check', () => {
  const w = world();
  try {
    const before = w.head(); w.release(NEXT);
    fs.mkdirSync(path.join(w.home, '.wk'), { recursive: true }); fs.writeFileSync(path.join(w.home, '.wk', 'KILL'), 'stop\n');
    const r = w.run(['check']);
    assert.equal(r.status, 0); assert.equal(w.head(), before); assert.equal(w.rec().result, 'paused');
    assert.match(r.stdout, /paused/);
  } finally { done(w); }
});

test('dry run: says what it would do and changes nothing', () => {
  const w = world();
  try {
    const before = w.head(), a = w.ide('editor-a', { [PANEL]: CUR }); w.sign(NEXT, w.release(NEXT));
    const r = w.run(['check', '--dry-run'], { WK_IDE_CLIS: a.cli });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`Would update to ${NEXT.replace(/\./g, '\\.')}`));
    assert.equal(w.head(), before);
    assert.ok(!fs.existsSync(path.join(w.env.WK_HOME, 'update.json')));
    assert.ok(!a.calls().some(c => c[0] === '--install-extension')); assert.equal(a.state()[PANEL], CUR);
  } finally { done(w); }
});

test('a running check holds the lock; a stale lock is cleared', () => {
  const w = world();
  try {
    const lock = path.join(w.env.WK_HOME, 'update.lock');
    fs.mkdirSync(w.env.WK_HOME, { recursive: true });
    fs.writeFileSync(lock, `${process.pid} ${Date.now()}\n`);
    let r = w.run(['check']);
    assert.equal(r.status, 0); assert.match(r.stdout, /Check skipped/); assert.match(r.stdout, /another check or a release is running/i);
    assert.ok(fs.existsSync(lock), 'the other check keeps its lock');
    const gone = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(lock, `${gone} ${Date.now()}\n`);
    r = w.run(['check']);
    assert.equal(r.status, 0); assert.equal(w.rec().result, 'up to date'); assert.ok(!fs.existsSync(lock));
  } finally { done(w); }
});

test('install writes a launchd agent (every 3 hours and at login); a changed one is backed up; uninstall keeps a copy', () => {
  const w = world();
  try {
    const agents = path.join(w.base, 'agents'), log = path.join(w.base, 'launchctl.log'), fake = path.join(w.base, 'launchctl');
    fs.writeFileSync(fake, `#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\n`, { mode: 0o755 });
    const env = { WK_LAUNCH_AGENTS: agents, WK_LAUNCHCTL: fake };
    let r = w.run(['install'], env);
    assert.equal(r.status, 0, r.stderr);
    const file = path.join(agents, 'com.tengo.watchkeeper-update.plist'), body = fs.readFileSync(file, 'utf8');
    assert.match(body, /<key>StartInterval<\/key><integer>10800<\/integer>/);
    assert.match(body, /<key>RunAtLoad<\/key><true\/>/);
    assert.ok(body.includes(`<string>${path.join(w.user, 'bin', 'wk-update.mjs')}</string><string>check</string>`));
    if (fs.existsSync('/usr/bin/plutil')) assert.equal(spawnSync('/usr/bin/plutil', ['-lint', file]).status, 0, 'a valid plist');
    assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n').map(l => l.split(' ')[0]), ['bootout', 'bootstrap']);
    assert.match(r.stdout, /follows releases/); assert.equal(w.g(w.user, 'symbolic-ref', '--short', 'HEAD'), 'release');
    assert.equal(w.g(w.user, 'config', 'wk.role'), 'follower'); assert.equal(w.g(w.user, 'config', 'syncprojects.mode'), 'releases');
    r = w.run(['install'], { ...env, WK_UPDATE_EVERY_S: '7200' });
    assert.equal(r.status, 0); assert.match(fs.readFileSync(file, 'utf8'), /<integer>7200<\/integer>/);
    assert.equal(fs.readdirSync(path.join(w.env.WK_HOME, 'backups')).filter(f => f.endsWith('.plist')).length, 1, 'the old agent file is kept');
    r = w.run(['uninstall'], env);
    assert.equal(r.status, 0); assert.ok(!fs.existsSync(file));
    assert.equal(fs.readdirSync(path.join(w.env.WK_HOME, 'backups')).filter(f => f.endsWith('.plist')).length, 2);
  } finally { done(w); }
});

test('the plist escapes paths', () => {
  const p = plist({ node: '/a & b/node', script: '/x/<y>/wk-update.mjs', logFile: '/l' });
  assert.ok(p.includes('/a &amp; b/node') && p.includes('/x/&lt;y&gt;/wk-update.mjs') && !p.includes('<y>'));
});

test('wk-release: refuses what is not a release and dry-runs without touching a file', () => {
  const w = world();
  try {
    const env = { WK_UPDATE_REPO: w.dev };
    const files = RELEASE_FILES;
    const snap = () => files.map(f => fs.readFileSync(path.join(w.dev, f), 'utf8'));
    const before = snap(), head = w.head(w.dev);
    assert.equal(w.run([`v${NEXT}`], env, RELEASE).status, 2, 'a leading v is bad input');
    let r = w.run([CUR], env, RELEASE); assert.equal(r.status, 1); assert.match(r.stderr, /not newer/);
    r = w.run([NEXT, '--dry-run'], env, RELEASE); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, new RegExp(`Would release ${NEXT.replace(/\./g, '\\.')}`));
    assert.ok(r.stdout.includes(`(now ${CUR}): ${RELEASE_FILES.join(', ')}; tests;`), r.stdout);
    assert.deepEqual(snap(), before); assert.equal(w.head(w.dev), head);
    fs.appendFileSync(path.join(w.dev, 'README.md'), '\nunsaved\n');
    r = w.run([NEXT, '--no-push'], env, RELEASE); assert.equal(r.status, 1); assert.match(r.stderr, /changes to tracked files/);
    w.g(w.dev, 'checkout', '-q', '--', 'README.md');
    w.g(w.dev, 'tag', '-a', `v${NEXT}`, '-m', 'x');
    r = w.run([NEXT, '--no-push'], env, RELEASE); assert.equal(r.status, 1); assert.match(r.stderr, /exists already/);
    assert.equal(w.head(w.dev), head);
  } finally { done(w); }
});

test('wk-release in both shapes: this repository bumps public/README.md and INSTALL.html and stays strict; the public copy has neither and still releases', () => {
  const w = world();
  try {
    const env = { WK_UPDATE_REPO: w.dev };
    const dry = () => w.run([NEXT, '--dry-run'], env, RELEASE);
    const commit = m => { w.g(w.dev, 'add', '-A'); w.g(w.dev, 'commit', '-q', '-m', m); };
    const listed = r => r.stdout.split(`(now ${CUR}): `)[1].split('; tests;')[0].split(', ');
    // this repository's shape: both extra files are there and bumped
    fs.mkdirSync(path.join(w.dev, 'public'), { recursive: true }); fs.mkdirSync(path.join(w.dev, 'panel', 'install'), { recursive: true });
    fs.writeFileSync(path.join(w.dev, 'public', 'README.md'), `# Watchkeeper · v${CUR}\n\nThe public text.\n`);
    fs.writeFileSync(path.join(w.dev, 'panel', 'install', 'INSTALL.html'), `<p>Version ${CUR} · 1 November 2026</p>\n`);
    commit('full shape');
    let r = dry(); assert.equal(r.status, 0, r.stderr); assert.deepEqual(listed(r), [...ALWAYS, ...SOMETIMES]);
    // as strict as before: an INSTALL.html without the current version, or a title without "· vX.Y.Z", refuses
    fs.writeFileSync(path.join(w.dev, 'panel', 'install', 'INSTALL.html'), '<p>Version 0.0.1</p>\n'); commit('old kit');
    r = dry(); assert.equal(r.status, 1); assert.match(r.stderr, new RegExp(`INSTALL\\.html does not mention ${CUR.replace(/\./g, '\\.')}`));
    fs.writeFileSync(path.join(w.dev, 'panel', 'install', 'INSTALL.html'), `<p>Version ${CUR}</p>\n`);
    fs.writeFileSync(path.join(w.dev, 'public', 'README.md'), '# Watchkeeper\n'); commit('no public version');
    r = dry(); assert.equal(r.status, 1); assert.match(r.stderr, /public\/README\.md title has no "· vX\.Y\.Z"/);
    // the public copy's shape: public/README.md is the README, no kit; the README title still has to carry the version
    fs.renameSync(path.join(w.dev, 'public', 'README.md'), path.join(w.dev, 'README.md'));
    fs.rmSync(path.join(w.dev, 'public'), { recursive: true, force: true }); fs.rmSync(path.join(w.dev, 'panel', 'install'), { recursive: true, force: true });
    commit('public shape, no version');
    r = dry(); assert.equal(r.status, 1); assert.match(r.stderr, /README title has no "· vX\.Y\.Z"/);
    fs.writeFileSync(path.join(w.dev, 'README.md'), `# Watchkeeper · v${CUR}\n\nThe public text.\n`); commit('public shape');
    const head = w.head(w.dev), readme = fs.readFileSync(path.join(w.dev, 'README.md'), 'utf8');
    r = dry(); assert.equal(r.status, 0, r.stderr); assert.deepEqual(listed(r), ALWAYS);
    assert.equal(fs.readFileSync(path.join(w.dev, 'README.md'), 'utf8'), readme, 'a dry run changes nothing'); assert.equal(w.head(w.dev), head);
  } finally { done(w); }
});

// ---------------------------------------------------------------- after the review (P2-209): roles, held copies, odd input
const fakeLaunchctl = (w, failFirst = 0) => {
  const log = path.join(w.base, 'launchctl.log'), n = path.join(w.base, 'launchctl.n'), fake = path.join(w.base, 'launchctl');
  fs.writeFileSync(fake, `#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\nif [ "$1" = bootstrap ]; then c=$(cat ${JSON.stringify(n)} 2>/dev/null || echo 0); c=$((c+1)); echo $c > ${JSON.stringify(n)}; [ $c -le ${failFirst} ] && { echo "Bootstrap failed: 5: Input/output error" >&2; exit 5; }; fi\nexit 0\n`, { mode: 0o755 });
  return { env: { WK_LAUNCH_AGENTS: path.join(w.base, 'agents'), WK_LAUNCHCTL: fake, WK_LAUNCHCTL_PAUSE_MS: '1' }, calls: () => fs.readFileSync(log, 'utf8').trim().split('\n').map(l => l.split(' ')[0]) };
};
const bumpPanel = (dir, v) => { const p = path.join(dir, 'panel', 'package.json'); fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace(/("version"\s*:\s*")\d+\.\d+\.\d+/, `$1${v}`)); };

test('the installed copies follow only a folder that sits exactly on the newest release', () => {
  const w = world();
  try {
    // (a) the maker's copy, ahead of the release with a bumped panel: nothing is built or installed
    const a = w.ide('editor-a', { [PANEL]: CUR });
    w.g(w.dev, 'config', 'wk.role', 'maker'); bumpPanel(w.dev, NEXT); w.g(w.dev, 'commit', '-q', '-am', 'work in progress');
    let r = w.run(['check'], { WK_UPDATE_REPO: w.dev, WK_IDE_CLIS: a.cli });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(w.rec().result, 'up to date'); assert.match(w.rec().held, new RegExp(`developer's copy, ahead of release v${CUR.replace(/\./g, '\\.')}`));
    assert.match(r.stdout, /left as they are/); assert.deepEqual(a.calls(), [], 'the editors are not even asked'); assert.equal(a.state()[PANEL], CUR);
    // (b) a release half made: the folder is at the tag, the bumped panel/package.json not committed yet
    w.g(w.dev, 'reset', '-q', '--hard', `v${CUR}`); bumpPanel(w.dev, NEXT);
    r = w.run(['check'], { WK_UPDATE_REPO: w.dev, WK_IDE_CLIS: a.cli });
    assert.equal(r.status, 0); assert.match(w.rec().held, /not committed/); assert.deepEqual(a.calls(), []); assert.equal(a.state()[PANEL], CUR);
    // (c) the other computer at the release with an edited skill: Gemini's copy is not re-rendered from it
    const inst = spawnSync(process.execPath, [path.join(w.user, 'bin', 'wk-ask-claude.mjs'), 'install-antigravity', '--dest', w.env.WK_GEMINI_PLUGINS], { env: w.env, encoding: 'utf8' });
    assert.equal(inst.status, 0, inst.stderr);
    fs.appendFileSync(path.join(w.user, 'antigravity/plugins/watchkeeper/skills/ask-claude/SKILL.md'), '\nlocal edit\n');
    r = w.run(['check']);
    assert.match(w.rec().held, /not committed/);
    assert.doesNotMatch(fs.readFileSync(path.join(w.env.WK_GEMINI_PLUGINS, 'watchkeeper', 'skills', 'ask-claude', 'SKILL.md'), 'utf8'), /local edit/);
  } finally { done(w); }
});

test('install: a follower goes on the newest release on its own branch; --maker stays on main; own commits are left alone', () => {
  const w = world();
  try {
    const tag = w.head(); w.release(NEXT, { 'README.md': '\nafter the release\n' }, { tag: null, bump: false });
    w.sign(CUR, tag);   // P2-272: the release must be signed off by the developer (the unsigned case: the next test)
    w.g(w.user, 'pull', '-q', '--ff-only'); const main = w.head();
    assert.notEqual(main, tag, 'this copy came from main, ahead of the release');
    const l = fakeLaunchctl(w);
    let r = w.run(['install'], l.env);
    assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, new RegExp(`branch "release" at v${CUR.replace(/\./g, '\\.')}`));
    assert.equal(w.g(w.user, 'symbolic-ref', '--short', 'HEAD'), 'release'); assert.equal(w.head(), tag);
    assert.equal(w.g(w.user, 'rev-parse', 'main'), main, 'main is kept as it was');
    r = w.run(['check']); assert.equal(r.status, 0, r.stdout); assert.equal(w.rec().held, null); assert.equal(w.rec().role, 'follower');
    r = w.run(['install'], l.env); assert.match(r.stdout, /follows releases \(branch release\)/, 'a second install keeps it');
    // the maker
    r = w.run(['install', '--maker'], { ...l.env, WK_UPDATE_REPO: w.dev });
    assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /makes releases/);
    assert.equal(w.g(w.dev, 'config', 'wk.role'), 'maker'); assert.equal(w.g(w.dev, 'symbolic-ref', '--short', 'HEAD'), 'main');
    assert.notEqual(spawnSync('git', ['-C', w.dev, 'config', '--get', 'syncprojects.mode']).status, 0, 'the sync keeps the maker');
    r = w.run(['install'], { ...l.env, WK_UPDATE_REPO: w.dev }); assert.match(r.stdout, /makes releases/, 'install without a flag keeps the role');
    // own commits
    const other = path.join(w.base, 'other'); w.g(w.base, 'clone', '-q', w.bare, other);
    fs.appendFileSync(path.join(other, 'README.md'), '\nmine\n'); w.g(other, 'commit', '-q', '-am', 'mine'); const mine = w.head(other);
    r = w.run(['install'], { ...l.env, WK_UPDATE_REPO: other });
    assert.match(r.stdout, /own commits/); assert.equal(w.g(other, 'symbolic-ref', '--short', 'HEAD'), 'main'); assert.equal(w.head(other), mine);
  } finally { done(w); }
});

test('install (P2-272): a follower is put only on a release the developer signed, never on a bare tag', () => {
  const w = world();
  try {
    const tag = w.head(); w.release(NEXT, { 'README.md': '\nafter the release\n' }, { tag: null, bump: false });
    w.g(w.user, 'pull', '-q', '--ff-only'); let main = w.head();
    const l = fakeLaunchctl(w);
    const noBranch = () => spawnSync('git', ['-C', w.user, 'rev-parse', '-q', '--verify', 'refs/heads/release']).status !== 0;
    // tag v{CUR} exists but nothing is signed: the folder stays on main, no release branch
    let r = w.run(['install'], l.env);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /waiting for an update signed by the developer/); assert.match(r.stdout, /stays where it is/);
    assert.equal(w.g(w.user, 'symbolic-ref', '--short', 'HEAD'), 'main'); assert.equal(w.head(), main); assert.ok(noBranch(), 'no release branch on a bare tag');
    // signed with a key that is not the developer's: still nothing moves
    w.sign(CUR, tag, {}, OTHERKEY); w.g(w.user, 'pull', '-q', '--ff-only'); main = w.head();
    r = w.run(['install'], l.env);
    assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /not signed by the developer's key/);
    assert.equal(w.g(w.user, 'symbolic-ref', '--short', 'HEAD'), 'main'); assert.equal(w.head(), main); assert.ok(noBranch());
    // signed for a commit the tag does not point at: still nothing moves
    w.sign(CUR, 'a'.repeat(40)); w.g(w.user, 'pull', '-q', '--ff-only'); main = w.head();
    r = w.run(['install'], l.env);
    assert.match(r.stdout, /does not point at the commit the developer signed/); assert.equal(w.head(), main); assert.ok(noBranch());
    // signed off by the developer: now the follower goes on the release, and main is kept
    w.sign(CUR, tag); w.g(w.user, 'pull', '-q', '--ff-only'); main = w.head();
    r = w.run(['install'], l.env);
    assert.match(r.stdout, new RegExp(`branch "release" at v${CUR.replace(/\./g, '\\.')}`));
    assert.equal(w.g(w.user, 'symbolic-ref', '--short', 'HEAD'), 'release'); assert.equal(w.head(), tag);
    assert.equal(w.g(w.user, 'rev-parse', 'main'), main, 'main is kept as it was');
  } finally { done(w); }
});

test('launchd: a refused bootstrap is tried again, up to five times', () => {
  const w = world();
  try {
    let l = fakeLaunchctl(w, 2);
    let r = w.run(['install'], l.env);
    assert.equal(r.status, 0, r.stderr); assert.deepEqual(l.calls(), ['bootout', 'bootstrap', 'bootstrap', 'bootstrap']);
    fs.rmSync(path.join(w.base, 'launchctl.log')); fs.rmSync(path.join(w.base, 'launchctl.n'));
    l = fakeLaunchctl(w, 99);
    r = w.run(['install'], l.env);
    assert.equal(r.status, 1); assert.match(r.stderr, /refused the agent five times/); assert.equal(l.calls().filter(c => c === 'bootstrap').length, 5);
  } finally { done(w); }
});

test('odd versions never crash a check; the record says what is wrong', () => {
  assert.equal(cmpVersion('v0.3.0', '0.2'), 1); assert.equal(cmpVersion('0.2', 'v0.3.0'), -1); assert.equal(cmpVersion(null, undefined), 0);
  const w = world();
  try {
    const p = path.join(w.user, '.claude-plugin', 'plugin.json');
    fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace(/("version"\s*:\s*")\d+\.\d+\.\d+/, '$10.3.0-rc1'));
    const r = w.run(['check']);
    assert.equal(r.status, 1); assert.match(w.rec().problem, /says version "0\.3\.0-rc1", which is not X\.Y\.Z/);
    assert.match(fs.readFileSync(path.join(w.env.WK_HOME, 'update.log'), 'utf8'), /problem v0\.3\.0-rc1/);
  } finally { done(w); }
});

test('a release tag changed on GitHub is named as such, not as "offline"', () => {
  assert.match(fetchProblem('From x\n ! [rejected]        v0.3.0     -> v0.3.0  (would clobber existing tag)\n'), /release tag v0\.3\.0 on GitHub is not the one this computer has/);
  assert.match(fetchProblem('fatal: unable to access \'https://github.com/x/\': Could not resolve host: github.com'), /could not reach GitHub .*offline/);
  assert.match(fetchProblem('fatal: something new'), /^git fetch failed \(fatal: something new\)$/);
  const w = world();
  try {
    w.release(NEXT, { 'README.md': '\nx\n' }, { tag: null, bump: false });
    w.g(w.dev, 'tag', '-f', '-a', `v${CUR}`, '-m', 'moved'); w.g(w.dev, 'push', '-q', '-f', 'origin', `v${CUR}`);
    const r = w.run(['check']);
    assert.equal(r.status, 1); assert.match(w.rec().problem, new RegExp(`release tag v${CUR.replace(/\./g, '\\.')} on GitHub is not the one`));
    assert.doesNotMatch(w.rec().problem, /offline/);
  } finally { done(w); }
});

test('an index.lock older than an hour is named, with what to do', () => {
  const w = world();
  try {
    w.sign(NEXT, w.release(NEXT)); const il = path.join(w.user, '.git', 'index.lock'); fs.writeFileSync(il, '');
    let r = w.run(['check']); assert.equal(w.rec().result, 'skipped', 'a fresh lock: next check retries');
    const old = new Date(Date.now() - 2 * 3600e3); fs.utimesSync(il, old, old);
    r = w.run(['check']);
    assert.equal(r.status, 1); assert.match(w.rec().problem, /busy here for over an hour .*delete that file by hand/);
  } finally { done(w); }
});

test('wk-release: a failing test puts the version files back; a running check holds it off', () => {
  const w = world();
  try {
    const env = { WK_UPDATE_REPO: w.dev };
    const files = RELEASE_FILES;
    const snap = () => files.map(f => fs.readFileSync(path.join(w.dev, f), 'utf8'));
    fs.writeFileSync(path.join(w.dev, 'test', 'run.mjs'), "console.log('a failing suite'); process.exit(1);\n");
    w.g(w.dev, 'commit', '-q', '-am', 'a failing suite');
    const before = snap(), head = w.head(w.dev);
    fs.mkdirSync(w.env.WK_HOME, { recursive: true });
    const lock = path.join(w.env.WK_HOME, 'update.lock');
    fs.writeFileSync(lock, `${process.pid} ${Date.now()}\n`);
    let r = w.run([NEXT, '--no-push'], env, RELEASE);
    assert.equal(r.status, 1); assert.match(r.stderr, /update check is running/); assert.deepEqual(snap(), before);
    fs.rmSync(lock);
    r = w.run([NEXT, '--no-push'], env, RELEASE);
    assert.equal(r.status, 1); assert.match(r.stderr, /tests failed in \. \(test\/run\.mjs\)/); assert.match(r.stderr, new RegExp(`back to ${CUR.replace(/\./g, '\\.')}`));
    assert.deepEqual(snap(), before, 'the version files are as they were');
    assert.equal(w.head(w.dev), head, 'nothing committed');
    assert.equal(spawnSync('git', ['-C', w.dev, 'diff', '--cached', '--quiet']).status, 0, 'nothing staged');
    assert.notEqual(spawnSync('git', ['-C', w.dev, 'rev-parse', '-q', '--verify', `refs/tags/v${NEXT}`]).status, 0, 'no tag');
    assert.ok(!fs.existsSync(path.join(w.dev, '.git', 'syncprojects.hold')), 'the sync hold is gone');
    assert.ok(!fs.existsSync(lock), 'the update lock is gone');
  } finally { done(w); }
});

// P2-272: the signed channel. A follower waits for the developer's signature and refuses anything else.
const esc = s => s.replace(/\./g, '\\.');
test('signed updates: an unsigned release waits and nothing moves', () => {
  const w = world();
  try {
    const before = w.head(); w.release(NEXT);
    const r = w.run(['check']);
    assert.equal(r.status, 0, r.stdout + r.stderr); assert.equal(w.head(), before);
    const rec = w.rec(); assert.equal(rec.result, 'up to date'); assert.equal(rec.newest, `v${NEXT}`);
    assert.match(rec.waiting, new RegExp(`waiting for an update signed by the developer \\(tag v${esc(NEXT)} is newer but not signed off by the developer\\)`));
  } finally { done(w); }
});

test('signed updates: a changed byte, a wrong key or another commit is refused and nothing moves', () => {
  for (const [name, signIt, why] of [
    ['tampered', (w, c) => w.sign(NEXT, c, {}, TESTKEY, b => Buffer.from(b.toString('utf8').replace('"notes": ""', '"notes": "x"'))), /not signed by the developer's key, so nothing moved/],
    ['wrong key', (w, c) => w.sign(NEXT, c, {}, OTHERKEY), /not signed by the developer's key, so nothing moved/],
    ['other commit', (w) => w.sign(NEXT, 'a'.repeat(40)), new RegExp(`tag v${esc(NEXT)} does not point at the commit the developer signed`)],
    ['no tag', (w, c) => w.sign('9.8.7', c), /signed release v9\.8\.7 has no tag here/],
  ]) {
    const w = world();
    try {
      const before = w.head(); signIt(w, w.release(NEXT));
      const r = w.run(['check']);
      assert.equal(w.head(), before, `${name}: nothing moved`);
      const rec = w.rec(); assert.equal(rec.result, 'problem', `${name}: ${r.stdout}${r.stderr}`); assert.match(rec.problem, why, name);
    } finally { done(w); }
  }
});

test('signed updates: a missing .sig waits; a valid manifest moves and records the key', () => {
  const w = world();
  try {
    const before = w.head(), c = w.release(NEXT); w.sign(NEXT, c);
    fs.rmSync(path.join(w.dev, 'release', 'channel', 'update.json.sig'));
    w.g(w.dev, 'commit', '-q', '-am', 'drop sig'); w.g(w.dev, 'push', '-q', 'origin', 'main');
    let r = w.run(['check']);
    assert.equal(r.status, 0, r.stdout + r.stderr); assert.equal(w.head(), before); assert.match(w.rec().waiting, /waiting for an update signed by the developer/);
    w.sign(NEXT, c);
    r = w.run(['check']);
    assert.equal(r.status, 0, r.stdout + r.stderr); assert.equal(w.head(), c);
    const rec = w.rec(); assert.equal(rec.result, 'updated'); assert.deepEqual(rec.signed && rec.signed.commit, c); assert.equal(rec.signed.local, c, 'a private clone checks the signed commit itself (N2)'); assert.match(rec.key, /^[0-9a-f]{4}( [0-9a-f]{4})+$|^[0-9a-f:]+$/);
  } finally { done(w); }
});

test('signed updates: the maker never moves by itself, even with a signed release', () => {
  const w = world();
  try {
    w.g(w.user, 'config', 'wk.role', 'maker');
    const before = w.head(); w.sign(NEXT, w.release(NEXT));
    const r = w.run(['check']);
    assert.equal(r.status, 0, r.stdout + r.stderr); assert.equal(w.head(), before);
    assert.match(w.rec().waiting, /this computer makes releases; it does not move by itself/);
  } finally { done(w); }
});

// ---------------------------------------------------------------- P2-272 part C: the security review's fixes
const KEYFILE = ['release', 'release-key.pub'];
const pinAt = w => path.join(w.env.WK_HOME, 'release-key.pub.pem');
// the developer commits the release key into the repository and pushes it
const commitKey = (w, key = TESTKEY) => { fs.mkdirSync(path.join(w.dev, 'release'), { recursive: true }); fs.writeFileSync(path.join(w.dev, ...KEYFILE), pubPem(key)); w.g(w.dev, 'add', '-A'); w.g(w.dev, 'commit', '-q', '-m', 'key'); w.g(w.dev, 'push', '-q', 'origin', 'main'); };

test('M1: a tag named origin/main does not shadow the branch the signed channel is read from', () => {
  const w = world();
  try {
    const c = w.release(NEXT); w.sign(NEXT, c);
    const real = fs.readFileSync(path.join(w.dev, 'release', 'channel', 'update.json'));
    // a commit off main with a different update.json, tagged literally "origin/main"
    w.g(w.dev, 'switch', '-q', '-c', 'evil');
    fs.writeFileSync(path.join(w.dev, 'release', 'channel', 'update.json'), manifestBytes({ schema: 1, type: 'update', product: 'watchkeeper', version: '9.9.9', tag: 'v9.9.9', commit: 'b'.repeat(40), released_at: '', notes: 'planted' }));
    w.g(w.dev, 'commit', '-q', '-am', 'planted'); w.g(w.dev, 'tag', 'origin/main'); w.g(w.dev, 'push', '-q', 'origin', 'refs/tags/origin/main');
    w.g(w.dev, 'switch', '-q', 'main');
    w.g(w.user, 'fetch', '-q', '--tags', 'origin');
    assert.ok(w.g(w.user, 'tag', '-l', 'origin/main'), 'the planted tag is in the follower clone');
    const got = gitChannelFile(w.user, 'update.json');
    assert.ok(got, 'the channel file is read'); assert.equal(got.bytes.toString('utf8'), real.toString('utf8'), 'the real branch is read, not the tag');
    const r = w.run(['check']);
    assert.equal(r.status, 0, r.stdout + r.stderr); assert.equal(w.rec().result, 'updated', r.stdout); assert.equal(w.head(), c);
  } finally { done(w); }
});

test('M2: on first use the key is pinned from the working tree only, then a changed working-tree key is ignored', () => {
  const w = world({ pin: false });
  try {
    commitKey(w); w.g(w.user, 'pull', '-q', '--ff-only');
    const c = w.release(NEXT); w.sign(NEXT, c);
    assert.ok(!fs.existsSync(pinAt(w)), 'nothing pinned yet');
    const r = w.run(['check']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.readFileSync(pinAt(w), 'utf8'), pubPem(TESTKEY), 'the working-tree key is pinned');
    assert.equal(fs.statSync(pinAt(w)).mode & 0o777, 0o644);
    const rec = w.rec(); assert.equal(rec.result, 'updated', r.stdout); assert.equal(rec.key, fingerprint(pubPem(TESTKEY))); assert.equal(w.head(), c);
    // someone swaps the key in the folder: the pin stays
    fs.writeFileSync(path.join(w.user, ...KEYFILE), pubPem(OTHERKEY));
    const k = pinnedKey({ home: w.env.WK_HOME, repo: w.user, log: () => {} });
    assert.equal(k.pem, pubPem(TESTKEY)); assert.equal(k.pinnedNow, false);
  } finally { done(w); }
});

test('M2: a key that is only on origin/main (not in the working tree) is not pinned; the check waits', () => {
  const w = world({ pin: false });
  try {
    commitKey(w); const before = w.head();
    const c = w.release(NEXT); w.sign(NEXT, c);
    const r = w.run(['check']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(!fs.existsSync(pinAt(w)), 'no key pinned from git');
    assert.equal(w.head(), before); assert.match(w.rec().waiting, /waiting for an update signed by the developer/);
  } finally { done(w); }
});

test('M2: a pin other users can change, or a symbolic link, is refused with a problem and nothing moves', () => {
  for (const [name, spoil, why] of [
    ['group-writable', w => fs.chmodSync(pinAt(w), 0o666), /can be changed by other users \(mode 666\)/],
    ['symbolic link', w => { const real = path.join(w.base, 'elsewhere.pem'); fs.renameSync(pinAt(w), real); fs.symlinkSync(real, pinAt(w)); }, /is a symbolic link/],
  ]) {
    const w = world();
    try {
      const before = w.head(); w.sign(NEXT, w.release(NEXT)); spoil(w);
      const r = w.run(['check']);
      assert.equal(w.head(), before, `${name}: nothing moved`);
      const rec = w.rec(); assert.equal(rec.result, 'problem', `${name}: ${r.stdout}${r.stderr}`); assert.match(rec.problem, why, name); assert.match(rec.problem, /so nothing moved/);
    } finally { done(w); }
  }
});

test('S5: install from main will not go back below a signed release this computer has already seen', () => {
  const w = world();
  try {
    const tag = w.head(); w.release(NEXT, { 'README.md': '\nafter the release\n' }, { tag: null, bump: false });
    w.sign(CUR, tag); w.g(w.user, 'pull', '-q', '--ff-only'); const main = w.head();
    // this computer has already verified a signed v{NEXT}
    const seen = manifestBytes({ schema: 1, type: 'update', product: 'watchkeeper', version: NEXT, tag: `v${NEXT}`, commit: 'c'.repeat(40), released_at: '2026-11-23T12:00:00Z', notes: '' });
    assert.ok(cacheWrite(w.env.WK_HOME, 'update.json', seen, edSign(null, seen, TESTKEY.privateKey).toString('base64'), pubPem(TESTKEY)));
    const l = fakeLaunchctl(w);
    const r = w.run(['install'], l.env);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, new RegExp(`already seen signed release v${esc(NEXT)}; it will not go back to v${esc(CUR)}`));
    assert.equal(w.g(w.user, 'symbolic-ref', '--short', 'HEAD'), 'main'); assert.equal(w.head(), main);
    assert.equal(cacheRead(w.env.WK_HOME, 'update.json', pubPem(TESTKEY)).version, NEXT, 'the newer cached release is kept');
  } finally { done(w); }
});

test('S6: an update lands exactly on the signed commit, not on whatever main or the tag name says later', () => {
  const w = world();
  try {
    const c = w.release(NEXT); w.sign(NEXT, c);
    const r = w.run(['check']);
    assert.equal(r.status, 0, r.stdout + r.stderr); assert.equal(w.rec().result, 'updated');
    assert.equal(w.head(), c); assert.notEqual(w.head(), w.g(w.user, 'rev-parse', 'refs/remotes/origin/main'), 'main moved on (the signing commit); the folder did not');
    assert.equal(w.rec().signed.commit, c); assert.equal(w.rec().signed.local, c);
  } finally { done(w); }
});
