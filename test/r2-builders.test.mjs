// P2-305 R2: the grep test. bin/claude-run.mjs is the one place meant to build a `claude -p` command. This test lists every
// file that still builds one, or starts Claude Code with a command built elsewhere, as it stands today; a new file fails it.
// R10 moves the bin/ sites into the launcher and shrinks the list to claude-run.mjs alone; a site taken off the list must
// leave this list too. Nothing here runs Claude: the files are only read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Every file that builds a `claude -p` command, or starts Claude Code with one, today (P2-305 R2). Why each is here:
const KNOWN = {
  'bin/claude-run.mjs': 'the launcher: the one builder meant to stay',
  'bin/steward-lib.mjs': 'the steward\'s PR runs (R10 moves it)',
  'bin/wk-ask-claude.mjs': 'Gemini\'s one question to Claude (R10)',
  'bin/wk-job.mjs': 'the job runner\'s claudeArgv (R10)',
  'bin/wk-lane': 'the shell lane (R10: through the launcher\'s CLI)',
  'bin/wk-dag-lane.mjs': 'starts Claude Code with wk-job\'s claudeArgv (R10)',
  'panel/src/reprompt-engine.js': 'the W panel\'s Re-Prompt rewrite (outside R10\'s list)',
  'panel/src/reprompt-orchestrator.js': 'the W panel\'s Re-Prompt orchestrator (outside R10\'s list)',
  'reprompt/ide-extension/orchestrator.js': 'the IDE extension\'s orchestrator (outside R10\'s list)',
  'reprompt/ide-extension/repromptEngine.js': 'the IDE extension\'s Re-Prompt engine (outside R10\'s list)',
  'reprompt/server/orchestrator.py': 'the Re-Prompt server\'s orchestrator (outside R10\'s list)',
  'reprompt/server/reprompt_engine.py': 'the Re-Prompt server\'s engine (outside R10\'s list)',
};

// ---------------------------------------------------------------- the detector
const SKIP_DIRS = new Set(['.git', 'node_modules', 'test', 'tests', 'fixtures', 'vendor', 'dist', 'build', 'out', 'coverage', 'graphify-out', '__pycache__', '.venv', 'venv']);
const CODE = /\.(mjs|cjs|js|jsx|ts|tsx|py|sh|bash|zsh)$/;
const SCRIPT = /^#!.*\b(node|python3?|bash|sh|zsh)\b/;
const SHELL_SCRIPT = /^#!.*\b(bash|sh|zsh)\b/;
// the options only Claude Code's command line takes together with -p
const FLAG = /--(output-format|permission-mode|append-system-prompt(-file)?|json-schema|system-prompt(-file)?|max-turns|allowedTools|allowed-tools|disallowedTools|dangerously-skip-permissions|plugin-dir|input-format|max-budget-usd|fallback-model|effort|model|resume|verbose)\b/;
const PRINT = /(['"`])(-p|--print)\1/;   // -p as its own argument in an argv list
const SHELL = /\bclaude(?:\.exe)?["']?\s+(-p|--print)\b/;   // claude -p in a command line
const GEMINI = /\b(gem_bin|gemini|agy)\b/i;
const RUNS = /\b(spawn|spawnSync|execFile|execFileSync|exec|execSync|execa|fork|Popen|system|popen)\s*\(|\bsubprocess\.\w+\s*\(|\$\(/;
// Claude Code's own program, looked up for a run (a launcher that takes the command from another file)
const BINARY = /\bWK_CLAUDE_BIN\b|\bfindClaude\s*\(|\bprocess\.env\.WK_CLAUDE\b|which\s*\(\s*['"]claude['"]|\bwhich\s+claude\b/;
const comment = l => /^\s*(\/\/|#|\*|\/\*)/.test(l);

// Why this file builds or starts a `claude -p` command (the first line found), or null.
export function builds(file, text) {
  const lines = String(text).split('\n');
  const shell = /\.(sh|bash|zsh)$/.test(file) || SHELL_SCRIPT.test(lines[0] || '');
  const runs = shell || RUNS.test(text);
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (comment(l)) continue;
    if (SHELL.test(l) && runs) return `${file}:${i + 1} runs claude -p`;
    if (PRINT.test(l) && !GEMINI.test(l) && FLAG.test(lines.slice(i, i + 4).join(' '))) return `${file}:${i + 1} builds a claude -p argv`;
  }
  if (RUNS.test(text)) for (let i = 0; i < lines.length; i++) if (!comment(lines[i]) && BINARY.test(lines[i])) return `${file}:${i + 1} starts Claude Code`;
  return null;
}
function* walk(dir, rel = '') {
  let names = []; try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of names) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) yield* walk(path.join(dir, e.name), r); }
    else if (e.isFile()) yield r;
  }
}
export function scan(root = ROOT) {
  const found = {};
  for (const f of walk(root)) {
    if (/\.min\.js$/.test(f)) continue;
    const p = path.join(root, f);
    let st; try { st = fs.statSync(p); } catch { continue; }
    if (st.size > 2e6) continue;
    let text; try { text = fs.readFileSync(p, 'utf8'); } catch { continue; }
    if (!CODE.test(f) && !SCRIPT.test(text.slice(0, 200).split('\n')[0])) continue;
    const why = builds(f, text);
    if (why) found[f] = why;
  }
  return found;
}

// ---------------------------------------------------------------- the tests
test('grep test: the files that build or start a claude -p command are the known ones, claude-run.mjs among them', () => {
  const found = scan();
  const fresh = Object.keys(found).filter(f => !KNOWN[f]).sort();
  const gone = Object.keys(KNOWN).filter(f => !found[f]).sort();
  assert.deepEqual(fresh.map(f => found[f]), [], `new claude -p builders; build the command with bin/claude-run.mjs (runClaude, or its CLI) instead:\n${fresh.map(f => found[f]).join('\n')}`);
  assert.deepEqual(gone, [], `these no longer build a claude -p command; take them off KNOWN in ${path.basename(fileURLToPath(import.meta.url))}`);
  assert.ok(found['bin/claude-run.mjs'], 'the launcher builds the command');
});

test('grep test: wk-claude builds its command through the launcher only', () => {
  const text = fs.readFileSync(path.join(ROOT, 'bin', 'wk-claude.mjs'), 'utf8');
  assert.equal(builds('bin/wk-claude.mjs', text), null);
  assert.match(text, /from '\.\/claude-run\.mjs'/);
});

test('grep test: a new builder in any form is caught; look-alikes are not', () => {
  const caught = {
    'bin/new-a.mjs': "import { spawn } from 'node:child_process';\nspawn('claude', ['-p', '--model', 'opus', '--output-format', 'json']);\n",
    'bin/new-b.mjs': "import { spawn } from 'node:child_process';\nconst args = [\n  '-p',\n  '--permission-mode', 'auto'];\nspawn(bin, args);\n",
    'bin/new-c.mjs': "import { execSync } from 'node:child_process';\nconst cmd = `claude -p \"${q}\" --model opus`;\nexecSync(cmd);\n",
    'scripts/new-d.sh': '#!/bin/bash\nclaude -p "$PROMPT" --output-format json\n',
    'scripts/new-e': '#!/usr/bin/env bash\nout=$(claude --print "$P")\n',
    'reprompt/new_f.py': 'import subprocess\nsubprocess.run(["claude", "-p", "--model", m], input=p)\n',
    'bin/new-g.mjs': "import { spawn } from 'node:child_process';\nimport { claudeArgv } from './wk-job.mjs';\nconst bin = process.env.WK_CLAUDE_BIN || 'claude';\nspawn(bin, claudeArgv(o));\n",
    'reprompt/new_h.py': 'import shutil, subprocess\nexe = shutil.which("claude")\nsubprocess.run([exe] + argv)\n',
  };
  for (const [f, t] of Object.entries(caught)) assert.ok(builds(f, t), `${f} is caught`);
  const missed = {
    'bin/msg.mjs': "console.error('expected a `claude -p` result object on stdin (the `--output-format json` output)');\n",
    'bin/ps.mjs': "import { spawnSync } from 'node:child_process';\nspawnSync('ps', ['-o', 'lstart=', '-p', String(pid)]);\n",
    'bin/gem.mjs': "import { spawn } from 'node:child_process';\nspawn(gem_bin, ['-p', prompt, '--model', 'gemini-3-pro']);\n",
    'bin/doc.mjs': "// wk-lane runs: claude -p \"$prompt\" --output-format json\nexport const x = 1;\n",
    'bin/env.mjs': "// Env: WK_CLAUDE_BIN, WK_HOME\nimport { spawn } from 'node:child_process';\nspawn(process.execPath, [self, '_job']);\n",
  };
  for (const [f, t] of Object.entries(missed)) assert.equal(builds(f, t), null, `${f} is not a builder`);
});

test('grep test: a new file in a tree fails the scan, and only that one (a copy in a temp folder; the real tree is not touched)', () => {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'r2-grep-'));
  try {
    for (const f of ['bin/claude-run.mjs', 'bin/wk-claude.mjs', 'bin/wk-ledger.mjs', 'bin/wk-lane']) {
      fs.mkdirSync(path.join(top, path.dirname(f)), { recursive: true });
      fs.copyFileSync(path.join(ROOT, f), path.join(top, f));
    }
    fs.mkdirSync(path.join(top, 'test'));
    fs.writeFileSync(path.join(top, 'test', 'fake.mjs'), "spawn('claude', ['-p', '--model', 'opus']);\n");   // tests may fake it
    fs.writeFileSync(path.join(top, 'bin', 'probe.mjs'), "import { spawn } from 'node:child_process';\nspawn('claude', ['-p', '--output-format', 'stream-json', '--verbose']);\n");
    const found = scan(top);
    assert.deepEqual(Object.keys(found).sort(), ['bin/claude-run.mjs', 'bin/probe.mjs', 'bin/wk-lane']);
    assert.deepEqual(Object.keys(found).filter(f => !KNOWN[f]), ['bin/probe.mjs']);
  } finally { fs.rmSync(top, { recursive: true, force: true }); }
});
