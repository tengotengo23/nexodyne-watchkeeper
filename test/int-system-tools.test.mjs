// P2-305 INT (the merge's security pass): system tools start by their absolute path, with a system PATH and the C locale
// alone. No ps or du earlier on PATH can take their place, and no login or key reaches them.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as L from '../bin/lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin');
const code = f => fs.readFileSync(path.join(BIN, f), 'utf8').replace(/^\s*\/\/.*$/gm, '');
const unix = process.platform === 'win32' ? 'no /bin/ps on Windows' : false;

test('the names: /bin/ps and /usr/bin/du, and an environment of a system PATH and the C locale that cannot be changed', { skip: unix }, () => {
  assert.equal(L.PS_BIN, '/bin/ps'); assert.equal(L.DU_BIN, '/usr/bin/du');
  assert.deepEqual({ ...L.SYSTEM_ENV }, { PATH: '/usr/bin:/bin', LC_ALL: 'C' });
  assert.ok(Object.isFrozen(L.SYSTEM_ENV));
  for (const f of [L.PS_BIN, L.DU_BIN]) assert.ok(fs.existsSync(f), `${f} is on this machine`);
});

test('every ps and du call in bin/ names the program by its absolute path and passes SYSTEM_ENV; none starts by a bare name', () => {
  const want = { 'wk-engine.mjs': ['PS_BIN', 'PS_BIN', 'PS_BIN'], 'wk-board.mjs': ['PS_BIN'], 'wk-claude.mjs': ['PS_BIN', 'PS_BIN'], 'steward-lib.mjs': ['PS_BIN'], 'wk-watchdog.mjs': ['PS_BIN'], 'wk-clean.mjs': ['DU_BIN'] };
  const found = {};
  for (const f of fs.readdirSync(BIN).filter(f => f.endsWith('.mjs')).sort()) {
    const src = code(f);
    assert.ok(!/\b(?:spawn|spawnSync|execFile|execFileSync)\(\s*['"`](?:\/[\w/]*\/)?(?:ps|du)['"`]/.test(src), `${f} starts ps or du by a name of its own`);
    assert.ok(!/\b(?:exec|execSync)\(\s*['"`](?:ps|du)\s/.test(src), `${f} starts ps or du through a shell`);
    if (f === 'lib.mjs') continue;
    const calls = [...src.matchAll(/\b(?:spawn|spawnSync|execFile|execFileSync)\(\s*(PS_BIN|DU_BIN)\s*,[^]*?\}\s*\)/g)];
    for (const c of calls) assert.match(c[0], /\benv: SYSTEM_ENV\b/, `${f}: ${c[0].slice(0, 80)}`);
    if (calls.length) found[f] = calls.map(c => c[1]);
    assert.equal(calls.length, (src.match(/\b(?:PS_BIN|DU_BIN)\s*,\s*\[/g) || []).length, `${f}: every use of PS_BIN or DU_BIN is a call this test read`);
  }
  assert.deepEqual(found, want);
});

test('a ps earlier on PATH is never run, and the lookups still read the real processes', { skip: unix }, () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'int-ps-'));
  try {
    const fake = path.join(base, 'fake-bin'), ran = path.join(base, 'ran'), home = path.join(base, 'home');
    fs.mkdirSync(fake); fs.mkdirSync(path.join(home, '.wk'), { recursive: true });
    // the stand-in says: this process is "claude", and it has a busy child 424242
    fs.writeFileSync(path.join(fake, 'ps'), `#!/bin/sh\necho "$*" >> "${ran}"\nif [ "$1" = "-eo" ]; then echo "$PPID 1 $PPID 0.0 S"; echo "424242 $PPID $PPID 99.0 R"; else echo "1 claude"; fi\n`, { mode: 0o755 });
    const script = path.join(base, 'look.mjs');
    fs.writeFileSync(script, [
      `import { claudePid } from ${JSON.stringify(pathToFileURL(path.join(BIN, 'wk-board.mjs')).href)};`,
      `import { inspectProcessTree } from ${JSON.stringify(pathToFileURL(path.join(BIN, 'wk-watchdog.mjs')).href)};`,
      'const t = inspectProcessTree(process.pid);',
      'console.log(JSON.stringify({ self: process.pid, claude: claudePid(process.pid), alive: t.alive, pids: t.pids, cpu: t.totalCpu }));',
    ].join('\n'));
    const env = { PATH: `${fake}${path.delimiter}${process.env.PATH}`, HOME: home, WK_HOME: path.join(home, '.wk'), CLAUDE_CODE_OAUTH_TOKEN: 'made-up', ANTHROPIC_API_KEY: 'made-up', LC_ALL: 'de_DE.UTF-8', LANG: 'de_DE.UTF-8' };
    // the stand-in is what a bare `ps` would find here
    const bare = spawnSync('ps', ['-o', 'ppid=,comm=', '-p', '1'], { encoding: 'utf8', env });
    assert.equal(bare.stdout.trim(), '1 claude', 'the stand-in is first on PATH');
    fs.rmSync(ran);
    const r = spawnSync(process.execPath, [script], { encoding: 'utf8', env, cwd: base, timeout: 60000 });
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(fs.existsSync(ran), false, 'the stand-in ps never ran');
    assert.notEqual(j.claude, j.self, 'the board asked the real ps: this node process is not "claude"');
    assert.equal(j.alive, true);
    assert.ok(j.pids.includes(j.self), 'the watchdog sees the process itself');
    assert.ok(!j.pids.includes(424242), 'and not the child the stand-in made up');
    assert.ok(j.cpu < 99, `the made-up 99% is not counted (${j.cpu})`);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});
