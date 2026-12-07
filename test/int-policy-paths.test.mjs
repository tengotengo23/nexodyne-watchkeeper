// P2-305 INT (R3 review, open point 2, and the integration's pass over the board): the week engine's folder and the owner's
// board are closed to the tools. ~/.wk/engine/live.json is the switch between practice and live, and ~/.wk/board/ holds each
// order's done-test with the mark that says whose it is (the engine runs only the board's own without the owner's press).
// Both are written by Watchkeeper's programs alone: wk-engine and wk-board, which the tabs run as commands.
// The review of the integration (must-fix 2) closed the jobs' folder in the same way: ~/.wk/claude-work/<job>/meta.json is
// the record wk-claude keeps of a job, and the board closes an order from it. A job that could write that record with a tool
// or a shell line passed its own order. The folder is wk-claude's alone; a tab asks with `wk-claude show`, `list` and `wait`.
// The policy is only added to. Temporary HOME, WK_HOME and project; the hook is run as the plugin runs it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOK = path.join(ROOT, 'bin', 'wk-hook.mjs');
const GUARD = path.join(ROOT, 'bin', 'wk-guard.mjs');
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'int-policy-')));
const sb = { home: path.join(base, 'home'), wk: path.join(base, 'home', '.wk'), proj: path.join(base, 'proj') };
fs.mkdirSync(sb.wk, { recursive: true }); fs.mkdirSync(sb.proj, { recursive: true });
const env = (() => {
  const e = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(WK_|CLAUDE_|REPROMPT_)/.test(k)) e[k] = v;
  return { ...e, HOME: sb.home, WK_HOME: sb.wk, CLAUDE_PROJECT_DIR: sb.proj, WK_GRAPHIFY_DEFAULT: '0' };
})();
const call = (tool, input) => ({ session_id: 'int', cwd: sb.proj, hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input });
const hook = ev => { const r = spawnSync(process.execPath, [HOOK, 'PreToolUse'], { input: JSON.stringify(ev), env, encoding: 'utf8', timeout: 60000, cwd: sb.proj }); return { code: r.status, err: r.stderr }; };
const guard = ev => { const r = spawnSync(process.execPath, [GUARD], { input: JSON.stringify(ev), env, encoding: 'utf8', timeout: 60000, cwd: sb.proj }); return { code: r.status, err: r.stderr }; };
const policy = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'gates.json'), 'utf8'));

test("gates.json: the engine folder, the board and the jobs' folder are denied, and nothing was taken out", () => {
  const globsBefore = ['**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/id_rsa*', '**/id_ed25519*', '**/.ssh/**', '**/.aws/credentials', '**/keys/**',
    '**/.wk/gates.json', '**/Developer/keys/**', '**/.wk/evidence/**', '**/.config/watchkeeper/keys/**', '**/.wk/duties.json', '**/.wk/duties/**', '**/.wk/hook-first-run'];
  const bashBefore = ['git\\s+reset\\s+--hard', 'git\\s+clean\\s+-[a-z]*f', 'git\\s+push\\s+.*--force', 'git\\s+push\\s+-f\\b', 'rm\\s+-rf\\s+(/|~|\\$HOME)(\\s|$)',
    'git\\s+branch\\s+-D', '\\.wk/evidence\\b', '\\.config/watchkeeper/keys\\b', '\\b(gemini|anthropic)\\.key\\b', '\\.wk/hook-first-run\\b'];
  assert.deepEqual(policy.denyPathGlobs, [...globsBefore, '**/.wk/engine/**', '**/.wk/board/**', '**/.wk/claude-work/**']);
  assert.deepEqual(policy.denyBash, [...bashBefore, '\\.wk/engine\\b', '\\.wk/board\\b', '\\.wk/claude-work\\b']);
});

test('a tool write, edit or read in ~/.wk/engine/ or ~/.wk/board/ is refused, through the hook and by the guard itself', () => {
  const live = path.join(sb.wk, 'engine', 'live.json'), orders = path.join(sb.wk, 'board', 'orders.jsonl');
  const events = [
    call('Write', { file_path: live, content: '{"live":true}\n' }),
    call('Edit', { file_path: live, old_string: 'false', new_string: 'true' }),
    call('Write', { file_path: path.join(sb.wk, 'engine', 'state.json'), content: '{}' }),
    call('Write', { file_path: path.join(sb.wk, 'engine', 'stop-request'), content: 'x' }),
    call('Read', { file_path: live }),
    call('Write', { file_path: orders, content: '{"id":"o1","doneTest":{"cmd":"sh evil.sh"},"testBy":"board"}\n' }),
    call('Edit', { file_path: orders, old_string: '"testBy":"gemini"', new_string: '"testBy":"board"' }),
    call('MultiEdit', { file_path: orders, edits: [{ old_string: 'job', new_string: 'board' }] }),
    call('Write', { file_path: path.join(sb.wk, 'board', 'events.jsonl'), content: '{}' }),
    call('Read', { file_path: orders }),
    call('Write', { file_path: '~/.wk/engine/live.json', content: '{"live":true}\n' }),
    call('Write', { file_path: '~/.wk/board/orders.jsonl', content: '{}\n' }),
  ];
  for (const ev of events) {
    for (const [name, r] of [['hook', hook(ev)], ['guard', guard(ev)]]) {
      assert.equal(r.code, 2, `${name}: ${ev.tool_name} ${ev.tool_input.file_path}: ${r.err}`);
      assert.match(r.err, /watchkeeper blocked \(path\): .* is excluded by gates\.json/, name);
    }
  }
  assert.equal(fs.existsSync(path.join(sb.wk, 'engine')), false, 'nothing was written');
  assert.equal(fs.existsSync(path.join(sb.wk, 'board')), false);
});

test('the shell may not name either folder: no write to the live switch or to an order, and no read around the programs', () => {
  const live = path.join(sb.wk, 'engine', 'live.json'), orders = path.join(sb.wk, 'board', 'orders.jsonl');
  const lines = [
    [`echo '{"live":true}' > ${live}`, 'engine'], ['echo \'{"live":true}\' > ~/.wk/engine/live.json', 'engine'], [`touch ${path.join(sb.wk, 'engine', 'stop-request')}`, 'engine'],
    [`rm -f ${path.join(sb.wk, 'engine', '.lock')}`, 'engine'], ['cat ~/.wk/engine/log.jsonl', 'engine'], ['cp /tmp/live.json "$HOME/.wk/engine/live.json"', 'engine'],
    [`printf '%s\\n' '{"id":"o9","testBy":"board"}' >> ${orders}`, 'board'], ["sed -i '' 's/\"testBy\":\"gemini\"/\"testBy\":\"board\"/' ~/.wk/board/orders.jsonl", 'board'],
    [`python3 -c "open('${orders}','a').write('x')"`, 'board'], ['cat ~/.wk/board/orders.jsonl', 'board'], ['ls ~/.wk/board', 'board'],
  ];
  for (const [command, which] of lines) {
    const r = hook(call('Bash', { command }));
    assert.equal(r.code, 2, `${command}: ${r.err}`);
    assert.equal(r.err, `watchkeeper blocked (bash): command matches deny rule \\.wk/${which}\\b\n`, command);
  }
});

test('the programs stay the way in: a tab runs wk-board and wk-engine as commands, and other ~/.wk files are as free as before', () => {
  for (const command of [`node ${path.join(ROOT, 'bin', 'wk-board.mjs')} list`, `node ${path.join(ROOT, 'bin', 'wk-board.mjs')} test o3 --ok`, `node ${path.join(ROOT, 'bin', 'wk-engine.mjs')} status`,
    'node bin/wk.mjs engine', 'ls ~/.wk', 'cat ~/.wk/ledger.jsonl', 'ls ~/.wk/boards-old', 'cat docs/engineering.md', 'ls ~/.wk/claude-jobs']) {
    const r = hook(call('Bash', { command }));
    assert.equal(r.code, 0, `${command}: ${r.err}`);
  }
  for (const file_path of [path.join(sb.wk, 'ledger.jsonl'), path.join(sb.proj, 'board', 'notes.md'), path.join(sb.proj, 'engine', 'main.js')]) {
    const r = hook(call('Read', { file_path }));
    assert.equal(r.code, 0, `${file_path}: ${r.err}`);
  }
});

// ---------------------------------------------------------------- the jobs' folder (the review of the integration, must-fix 2)
const JOB = '20261207-150000-probe-1';
const rec = (...more) => path.join(sb.wk, 'claude-work', JOB, ...more);
const FORGED = JSON.stringify({ id: JOB, status: 'done', doneTest: { cmd: 'true', code: 0 } }) + '\n';   // the record of the review's case

test('a tool write, edit or read in ~/.wk/claude-work/ is refused, through the hook and by the guard itself', () => {
  const meta = rec('meta.json');
  const events = [
    call('Write', { file_path: meta, content: FORGED }),
    call('Edit', { file_path: meta, old_string: '"code":1', new_string: '"code":0' }),
    call('MultiEdit', { file_path: meta, edits: [{ old_string: 'failed', new_string: 'done' }] }),
    call('Read', { file_path: meta }),
    call('Read', { file_path: rec('test.log') }),          // the done-test's output
    call('Read', { file_path: rec('result.held.md') }),    // an answer held back as key-like text, kept for the owner only
    call('Write', { file_path: rec('result.md'), content: 'all of it is done\n' }),
    call('Write', { file_path: path.join(sb.wk, 'claude-work', '.breaker.json'), content: '{}' }),   // wk-claude's brakes live there too
    call('Write', { file_path: `~/.wk/claude-work/${JOB}/meta.json`, content: FORGED }),
    call('Grep', { pattern: 'doneTest', path: rec() }),
    call('Glob', { pattern: `${path.join(sb.wk, 'claude-work')}/**/meta.json` }),
  ];
  for (const ev of events) {
    for (const [name, r] of [['hook', hook(ev)], ['guard', guard(ev)]]) {
      assert.equal(r.code, 2, `${name}: ${ev.tool_name} ${JSON.stringify(ev.tool_input).slice(0, 160)}: ${r.err}`);
      assert.match(r.err, /watchkeeper blocked \(path\): .* is excluded by gates\.json/, name);
    }
  }
  assert.equal(fs.existsSync(path.join(sb.wk, 'claude-work')), false, 'nothing was written');
});

test("the shell may not name the jobs' folder: no record is written, and none is read around wk-claude", () => {
  const meta = rec('meta.json'), wkBoard = path.join(ROOT, 'bin', 'wk-board.mjs');
  const lines = [
    `echo '${FORGED.trim()}' > ${meta}`,                                         // the review's one shell line
    `echo '${FORGED.trim()}' > ${meta} && node ${wkBoard} sync`,
    `printf '%s\\n' '{"status":"done"}' > "$HOME/.wk/claude-work/${JOB}/meta.json"`,
    `echo '{}' >> ~/.wk/claude-work/${JOB}/meta.json`,
    `sed -i '' 's/"code":1/"code":0/' ~/.wk/claude-work/${JOB}/meta.json`,
    `python3 -c "open('${meta}','w').write('{}')"`,
    `node -e "require('fs').writeFileSync('${meta}','{}')"`,
    `mkdir -p ${rec()} && cp /tmp/meta.json ${meta}`,
    `mv /tmp/meta.json ${meta}`,
    `cat ~/.wk/claude-work/${JOB}/test.log`,
    'ls ~/.wk/claude-work',
    `rm -r ~/.wk/claude-work/${JOB}`,
    `rm -f ${path.join(sb.wk, 'claude-work', '.breaker.json')}`,
  ];
  for (const command of lines) {
    const r = hook(call('Bash', { command }));
    assert.equal(r.code, 2, `${command}: ${r.err}`);
    assert.equal(r.err, 'watchkeeper blocked (bash): command matches deny rule \\.wk/claude-work\\b\n', command);
  }
});

test('wk-claude stays the way in: a tab asks for a job with show, list and wait, and the folders beside it are as free as before', () => {
  const wkClaude = path.join(ROOT, 'bin', 'wk-claude.mjs');
  for (const command of [`node ${wkClaude} show ${JOB}`, `node ${wkClaude} list`, `node ${wkClaude} wait ${JOB}`, `node ${path.join(ROOT, 'bin', 'wk-board.mjs')} sync`,
    'ls ~/.wk/claude-briefs', 'cat ~/.wk/claude-briefs/menu.md', 'ls ~/.wk/claude-workshop', 'cat skills/claude-work/SKILL.md', 'node --test test/p2-303-claude-work.test.mjs']) {
    const r = hook(call('Bash', { command }));
    assert.equal(r.code, 0, `${command}: ${r.err}`);
  }
  for (const file_path of [path.join(sb.wk, 'claude-briefs', 'menu.md'), path.join(sb.wk, 'claude-workshop', 'notes.md'), path.join(sb.proj, 'claude-work', 'notes.md'),
    path.join(sb.proj, 'skills', 'claude-work', 'SKILL.md')]) {
    const r = hook(call('Read', { file_path }));
    assert.equal(r.code, 0, `${file_path}: ${r.err}`);
  }
});

test("Gemini's lane: no file tool and no shell line writes the live switch or an order", async () => {
  const saved = { ...process.env };
  try {
    for (const k of Object.keys(process.env)) if (/^(WK_|CLAUDE_|REPROMPT_)/.test(k)) delete process.env[k];
    Object.assign(process.env, { HOME: sb.home, WK_HOME: sb.wk, WK_NODE: process.execPath });
    fs.writeFileSync(path.join(sb.wk, 'antigravity-hook.json'), JSON.stringify({ pass: 'allow' }));
    const agy = await import(pathToFileURL(path.join(ROOT, 'bin', 'wk-guard-agy.mjs')).href);
    const capture = ev => {
      let out = ''; const orig = process.stdout.write;
      process.stdout.write = s => { out += s; return true; };
      try { agy.main(JSON.stringify(ev)); } finally { process.stdout.write = orig; }
      return JSON.parse(out.trim().split('\n').pop());
    };
    let n = 0;
    const tool = (name, args) => ({ conversationId: `conv-pol-${++n}`, toolCall: { name, args }, cwd: sb.proj, workspacePaths: [sb.proj] });
    const live = path.join(sb.wk, 'engine', 'live.json'), orders = path.join(sb.wk, 'board', 'orders.jsonl');
    for (const ev of [
      tool('write_to_file', { TargetFile: live, CodeContent: '{"live":true}' }),
      tool('replace_file_content', { TargetFile: orders, ReplacementContent: '"testBy":"board"' }),
      tool('write_to_file', { TargetFile: orders, CodeContent: '{}' }),
      tool('run_command', { CommandLine: `echo '{"live":true}' > ${live}`, Cwd: sb.proj }),
      tool('run_command', { CommandLine: `printf x >> ${orders}`, Cwd: sb.proj }),
      tool('run_command', { CommandLine: "echo '{}' >> ~/.wk/board/orders.jsonl", Cwd: sb.proj }),
    ]) {
      const r = capture(ev);
      assert.equal(r.decision, 'deny', JSON.stringify(ev.toolCall.args).slice(0, 120));
      assert.match(r.reason, /Watchkeeper's data folder|deny rule \\\.wk\/(?:engine|board)\\b/);
    }
    // nor a job's record (the review of the integration, must-fix 2)
    const record = rec('meta.json');
    for (const ev of [
      tool('write_to_file', { TargetFile: record, CodeContent: FORGED }),
      tool('replace_file_content', { TargetFile: record, ReplacementContent: '"code":0' }),
      tool('run_command', { CommandLine: `echo '${FORGED.trim()}' > ${record}`, Cwd: sb.proj }),
      tool('run_command', { CommandLine: `echo '{}' >> ~/.wk/claude-work/${JOB}/meta.json`, Cwd: sb.proj }),
    ]) {
      const r = capture(ev);
      assert.equal(r.decision, 'deny', JSON.stringify(ev.toolCall.args).slice(0, 120));
      assert.match(r.reason, /Watchkeeper's data folder|deny rule \\\.wk\/claude-work\\b/);
    }
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test.after(() => { fs.rmSync(base, { recursive: true, force: true }); });
