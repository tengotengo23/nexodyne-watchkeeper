// P2-305 INT (the merge's security pass): a child that calls no model gets no login and no key. Only a `claude -p` run through
// bin/claude-run.mjs keeps the plan's login (CLAUDE_CODE_OAUTH_TOKEN). Here: Claude Code's own --version and --help through the
// launcher's claudeInfo, and the Stop extras that bin/wk-hook.mjs starts (python3 core/hook_bus.py Stop --extras).
// Every value below is made up, so a leak would show. Temporary HOME, WK_HOME and project; no real claude starts.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as L from '../bin/lib.mjs';
import { claudeInfo, cleanEnv } from '../bin/claude-run.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOK = path.join(ROOT, 'bin', 'wk-hook.mjs');
const unix = process.platform === 'win32' ? 'the stand-ins are sh and python3 scripts' : false;
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'int-env-')));
const sb = { home: path.join(base, 'home'), wk: path.join(base, 'home', '.wk'), proj: path.join(base, 'proj') };
fs.mkdirSync(sb.wk, { recursive: true }); fs.mkdirSync(sb.proj, { recursive: true });
const MARK = 'zz-int-made-up';
const LOGINS = Object.fromEntries(['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENAI_API_KEY', 'GITHUB_TOKEN', 'GH_TOKEN',
  'AWS_SECRET_ACCESS_KEY', 'STRIPE_SECRET_KEY', 'CLOUDFLARE_API_TOKEN', 'NPM_CONFIG__AUTH', 'SSH_AUTH_SOCK', 'DB_PASSWORD', 'SESSION_COOKIE', 'WK_PUSH_KEY'].map((k, i) => [k, `${MARK}-${i}`]));
// settings that name a folder or a file stay: a test's (or the owner's) override must reach the child
const SETTINGS = { WK_KEYS_DIR: path.join(base, 'keys'), WK_CLIPBOARD_FILE: path.join(base, 'clip.txt') };
const baseEnv = (extra = {}) => {
  const e = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(WK_|CLAUDE_|REPROMPT_|ANTHROPIC_)/.test(k)) e[k] = v;
  return { ...e, HOME: sb.home, WK_HOME: sb.wk, CLAUDE_PROJECT_DIR: sb.proj, WK_GRAPHIFY_DEFAULT: '0', ...LOGINS, ...SETTINGS, ...extra };
};

test('helperEnv drops every name that reads as a login or a key, and keeps the settings that name a folder or a file', () => {
  const got = L.helperEnv(baseEnv());
  for (const k of Object.keys(LOGINS)) assert.equal(k in got, false, k);
  for (const k of ['HOME', 'PATH', 'WK_HOME', 'CLAUDE_PROJECT_DIR', ...Object.keys(SETTINGS)]) assert.equal(typeof got[k], 'string', k);
  assert.equal(Object.values(got).some(v => v.includes(MARK)), false);
  // the launcher's own rule is another one: a model call keeps the plan's login, and only that
  assert.deepEqual(cleanEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'a', ANTHROPIC_API_KEY: 'b', HOME: 'c' }), { CLAUDE_CODE_OAUTH_TOKEN: 'a', HOME: 'c' });
});

test("claudeInfo: Claude Code's --version and --help start without the plan's login or any key", { skip: unix }, () => {
  const fake = path.join(base, 'fake-claude'), seen = path.join(base, 'claude-env.txt');
  fs.writeFileSync(fake, '#!/bin/sh\n/usr/bin/env > "$INT_SEEN"\necho "9.9.9 (Claude Code)"\n', { mode: 0o755 });
  for (const arg of ['--version', '--help']) {
    fs.rmSync(seen, { force: true });
    const r = claudeInfo(arg, baseEnv({ WK_CLAUDE_BIN: fake, INT_SEEN: seen }));
    assert.deepEqual([r.ok, r.bin, String(r.out).trim(), r.why], [true, fake, '9.9.9 (Claude Code)', null]);
    const text = fs.readFileSync(seen, 'utf8'), names = text.split('\n').filter(l => l.includes('=')).map(l => l.split('=')[0]);
    for (const k of Object.keys(LOGINS)) assert.equal(names.includes(k), false, `${arg}: ${k}`);
    assert.equal(text.includes(MARK), false, 'no made-up login in the program\'s environment');
    for (const k of ['HOME', 'PATH', 'INT_SEEN', 'WK_KEYS_DIR']) assert.ok(names.includes(k), `${arg}: ${k} stays`);
  }
});

test('wk-hook Stop --then: the extras get no login and no key, in a tab and inside a job; the job mark and the path settings reach them', { skip: unix }, () => {
  const fake = path.join(base, 'extras.py');
  fs.writeFileSync(fake, [
    'import json, os, sys',
    'sys.stdin.read()',
    `open(sys.argv[0] + '.seen', 'w').write(json.dumps({'argv': sys.argv[1:], 'names': sorted(os.environ), 'leak': any(${JSON.stringify(MARK)} in v for v in os.environ.values())}))`,
  ].join('\n') + '\n');
  const transcript = path.join(base, 'transcript.jsonl');
  fs.writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Here is the plan for tomorrow.' }] } }) + '\n');
  const input = JSON.stringify({ session_id: 'int-env', cwd: sb.proj, hook_event_name: 'Stop', transcript_path: transcript, stop_hook_active: false });
  for (const extra of [{}, { WK_CLAUDE_JOB: 'job-int-1' }, { WK_ENGINE: '1' }]) {
    fs.rmSync(fake + '.seen', { force: true });
    const r = spawnSync(process.execPath, [HOOK, 'Stop', '--then', fake], { input, env: baseEnv(extra), cwd: sb.proj, encoding: 'utf8', timeout: 60000 });
    assert.equal(r.status, 0, r.stderr);
    const got = JSON.parse(fs.readFileSync(fake + '.seen', 'utf8'));
    assert.deepEqual(got.argv, ['Stop', '--extras']);
    for (const k of Object.keys(LOGINS)) assert.equal(got.names.includes(k), false, k);
    assert.equal(got.leak, false);
    for (const k of ['HOME', 'PATH', 'WK_HOME', 'CLAUDE_PROJECT_DIR', ...Object.keys(SETTINGS), ...Object.keys(extra)]) assert.ok(got.names.includes(k), `${k} stays`);
  }
});

test("the hook's own copies of the two name patterns are helperEnv's, and the hook still loads only node's own modules itself", () => {
  const src = fs.readFileSync(HOOK, 'utf8');
  for (const name of ['SECRET_NAME', 'PATH_SETTING']) {
    const m = new RegExp(`^const ${name} = (.+);$`, 'm').exec(src);
    assert.ok(m, `${name} is in bin/wk-hook.mjs`);
    assert.equal(m[1], String(L[name]), `${name}: the same text as bin/lib.mjs`);
  }
  assert.match(src, /\benv: extrasEnv\(\)/);
  const imports = [...src.matchAll(/^import .* from '([^']+)';$/gm)].map(m => m[1]);
  assert.ok(imports.length >= 3);
  for (const i of imports) assert.match(i, /^node:/, `a static import of ${i} would load before the hook's own error handling`);
});

test.after(() => { fs.rmSync(base, { recursive: true, force: true }); });
