// P2-305 R1: the wiring around bin/wk-hook.mjs: hooks/hooks.json, core/hook_bus.py --extras (guard and evidence gate not run, or
// paid for, twice), the denied paths added to config/gates.json, the doctor's two lines on the safety check, and what a PreToolUse
// call costs before and after (printed, not asserted). Temporary HOME, WK_HOME and project only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOK = path.join(ROOT, 'bin', 'wk-hook.mjs');
const BUS = path.join(ROOT, 'core', 'hook_bus.py');
const WK = path.join(ROOT, 'bin', 'wk.mjs');
const PY = process.env.PYTHON || 'python3';
const PLUGIN = '${CLAUDE_PLUGIN_ROOT}';

function sandbox() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wk-r1-wiring-')));
  const home = path.join(base, 'home'), wk = path.join(home, '.wk'), proj = path.join(base, 'proj');
  fs.mkdirSync(wk, { recursive: true }); fs.mkdirSync(proj, { recursive: true });
  return { base, home, wk, proj };
}
function envFor(sb, extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(WK_|CLAUDE_|REPROMPT_)/.test(k)) env[k] = v;
  return { ...env, HOME: sb.home, WK_HOME: sb.wk, CLAUDE_PROJECT_DIR: sb.proj, WK_GRAPHIFY_DEFAULT: '0', ...extra };
}
function run(sb, cmd, args, input = '', extra = {}) {
  const r = spawnSync(cmd, args, { input, env: envFor(sb, extra), encoding: 'utf8', timeout: 120000, cwd: sb.proj });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const call = (sb, tool, input) => ({ session_id: 'r1', cwd: sb.proj, hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input });
function transcript(sb, text) {
  const f = path.join(sb.base, 'transcript.jsonl');
  fs.writeFileSync(f, JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } }) + '\n');
  return f;
}

test('hooks.json: PreToolUse runs wk-hook, with hook_bus.py beside it for the edit tools; Stop is one hook, wk-hook, which starts hook_bus.py itself; the other events are unchanged', () => {
  const h = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks;
  assert.equal(h.PreToolUse.length, 2);
  assert.equal(h.PreToolUse[0].matcher, '*');
  // P2-305 INT (review of R1, should-fix 1): hooks.json no longer calls a bare "node", which only PATH finds; bin/wk-hook.sh looks
  // for node as Watchkeeper's other starters do and then runs bin/wk-hook.mjs with the same words (test/int-hook-start.test.mjs)
  assert.deepEqual(h.PreToolUse[0].hooks, [{ type: 'command', command: '/bin/sh "' + PLUGIN + '/bin/wk-hook.sh" PreToolUse', timeout: 30, onFailure: 'block' }]);
  assert.deepEqual(h.PreToolUse[1].hooks, [{ type: 'command', command: 'python3 "' + PLUGIN + '/core/hook_bus.py" PreToolUse --extras' }]);
  // the extras (the blast-radius note) read an edited path, so they run for the edit tools only, as before; nothing else is lost
  const extrasFor = new RegExp('^(?:' + h.PreToolUse[1].matcher + ')$');
  for (const tool of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) assert.ok(extrasFor.test(tool), tool);
  for (const tool of ['Read', 'Bash', 'Grep']) assert.ok(!extrasFor.test(tool), tool);
  // Claude Code runs the hooks of one event at the same time, so a second Stop hook would run alongside the evidence gate, not
  // after it (review of R1, must-fix 1): Stop is one hook, and wk-hook starts the extras only once the gate lets the stop through.
  // PreToolUse may keep two: its extras only add the blast-radius note, which cannot undo a deny (test/r1-stop-order.test.mjs).
  assert.equal(h.Stop.length, 1);
  assert.deepEqual(h.Stop[0].hooks, [
    { type: 'command', command: '/bin/sh "' + PLUGIN + '/bin/wk-hook.sh" Stop --then "' + PLUGIN + '/core/hook_bus.py"', timeout: 600 },
  ]);
  for (const ev of ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'PostToolBatch', 'SubagentStart', 'SubagentStop']) {
    assert.deepEqual(h[ev].flatMap(e => e.hooks.map(x => x.command)), ['python3 "' + PLUGIN + '/core/hook_bus.py" ' + ev], ev);
  }
  assert.deepEqual(Object.keys(h).sort(), ['PostToolBatch', 'PostToolUse', 'PreToolUse', 'SessionStart', 'Stop', 'SubagentStart', 'SubagentStop', 'UserPromptSubmit']);
});

test('hook_bus.py --extras runs neither the guard nor the evidence gate; without the flag it still runs both, as before', () => {
  const sb = sandbox();
  const secret = JSON.stringify(call(sb, 'Read', { file_path: path.join(sb.proj, '.env') }));
  const extras = run(sb, PY, [BUS, 'PreToolUse', '--extras'], secret);
  assert.equal(extras.code, 0, extras.err);
  assert.equal(extras.out + extras.err, '');
  const legacy = run(sb, PY, [BUS, 'PreToolUse'], secret);
  assert.equal(legacy.code, 2);
  assert.match(legacy.err, /^watchkeeper blocked \(path\)/);
  const stop = JSON.stringify({ session_id: 'r1-bus', cwd: sb.proj, transcript_path: transcript(sb, 'All tests pass, done.'), stop_hook_active: false });
  const exStop = run(sb, PY, [BUS, 'Stop', '--extras'], stop);
  assert.equal(exStop.code, 0, exStop.err);
  assert.doesNotMatch(exStop.out, /Evidence gate/);
  assert.equal(fs.existsSync(path.join(sb.proj, '.wk', 'evidence', 'r1-bus.gate.json')), false, 'the gate did not run');
  const oldStop = run(sb, PY, [BUS, 'Stop'], stop);
  assert.match(oldStop.out, /"decision":"block","reason":"Evidence gate: your last message claims completion/);
});

test('gates.json: duties.json, its state folder and the first-week date are denied, and nothing was taken out', () => {
  const g = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'gates.json'), 'utf8'));
  const before = ['**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/id_rsa*', '**/id_ed25519*', '**/.ssh/**', '**/.aws/credentials',
    '**/keys/**', '**/.wk/gates.json', '**/Developer/keys/**', '**/.wk/evidence/**', '**/.config/watchkeeper/keys/**'];
  for (const glob of before) assert.ok(g.denyPathGlobs.includes(glob), glob);
  for (const glob of ['**/.wk/duties.json', '**/.wk/duties/**', '**/.wk/hook-first-run']) assert.ok(g.denyPathGlobs.includes(glob), glob);
  const bashBefore = ['git\\s+reset\\s+--hard', 'git\\s+clean\\s+-[a-z]*f', 'git\\s+push\\s+.*--force', 'git\\s+push\\s+-f\\b', 'rm\\s+-rf\\s+(/|~|\\$HOME)(\\s|$)',
    'git\\s+branch\\s+-D', '\\.wk/evidence\\b', '\\.config/watchkeeper/keys\\b', '\\b(gemini|anthropic)\\.key\\b'];
  for (const rule of bashBefore) assert.ok(g.denyBash.includes(rule), rule);
  assert.ok(g.denyBash.includes('\\.wk/hook-first-run\\b'));
  const sb = sandbox();
  for (const ev of [
    call(sb, 'Write', { file_path: path.join(sb.wk, 'duties.json'), content: '{}' }),
    call(sb, 'Read', { file_path: path.join(sb.wk, 'duties.json') }),
    call(sb, 'Edit', { file_path: path.join(sb.proj, '.wk', 'duties.json'), old_string: 'a', new_string: 'b' }),
    call(sb, 'Write', { file_path: path.join(sb.wk, 'duties', 'state.json'), content: '{}' }),
    call(sb, 'Write', { file_path: path.join(sb.wk, 'hook-first-run'), content: '2099-01-01T00:00:00Z\n' }),
  ]) {
    const r = run(sb, process.execPath, [HOOK, 'PreToolUse'], JSON.stringify(ev));
    assert.equal(r.code, 2, `${ev.tool_name} ${ev.tool_input.file_path}`);
    assert.match(r.err, /^watchkeeper blocked \(path\): .* is excluded by gates\.json/);
  }
  // the first-week date decides whether a failed check is let through, so the shell may not name it either (as with .wk/evidence)
  const sh = run(sb, process.execPath, [HOOK, 'PreToolUse'], JSON.stringify(call(sb, 'Bash', { command: `echo 2099-01-01 > ${path.join(sb.wk, 'hook-first-run')}` })));
  assert.equal(sh.code, 2, sh.err);
  assert.equal(sh.err, 'watchkeeper blocked (bash): command matches deny rule \\.wk/hook-first-run\\b\n');
  // reading duties.json through the shell is refused by the rule every denied path has
  const cat = run(sb, process.execPath, [HOOK, 'PreToolUse'], JSON.stringify(call(sb, 'Bash', { command: `cat ${path.join(sb.wk, 'duties.json')}` })));
  assert.equal(cat.code, 2, cat.err);
  assert.match(cat.err, /^watchkeeper blocked \(path\): shell read of excluded path /);
  // a plain shell write to duties.json is not refused: bin/lib.mjs leaves .wk files other than the policy's free in the shell
  // (outside R1's files; see the open points). This line only records today's behaviour; it is not a promise.
});

test('doctor: the first two lines say whether the safety check is ON in your Claude tabs and for jobs', () => {
  const sb = sandbox();
  const doctor = () => {
    const r = run(sb, process.execPath, [WK, 'doctor', '--workspace', sb.proj, '--json']);
    assert.equal(r.code, 0, r.err);
    return JSON.parse(r.out);
  };
  let d = doctor();
  assert.equal(d.ok, true);
  assert.deepEqual(d.checks.slice(0, 2).map(c => c.name), ['safety_check_tabs', 'safety_check_jobs']);
  assert.equal(d.checks[0].detail, 'safety check OFF in your Claude tabs (there is no ~/.claude/settings.json, so no plugin is enabled)');
  const settings = path.join(sb.home, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  const marker = 'zz-r1-not-for-print';
  fs.writeFileSync(settings, JSON.stringify({ env: { R1_TEST_VALUE: marker }, enabledPlugins: { 'watchkeeper-usage@m': true, 'watchkeeper@m': false } }));
  d = doctor();
  assert.equal(d.checks[0].detail, 'safety check OFF in your Claude tabs (the watchkeeper plugin is not enabled in ~/.claude/settings.json)');
  assert.equal(d.checks[0].status, 'off');
  fs.writeFileSync(settings, JSON.stringify({ env: { R1_TEST_VALUE: marker }, enabledPlugins: { 'watchkeeper@nexodyne': true } }));
  d = doctor();
  assert.equal(d.ok, true);
  assert.equal(d.checks[0].detail, 'safety check ON in your Claude tabs (watchkeeper@nexodyne is enabled in ~/.claude/settings.json)');
  assert.equal(d.checks[0].status, 'on');
  assert.ok(!JSON.stringify(d).includes(marker), 'only enabledPlugins is read out of settings.json');
  // jobs: ON only once the job launcher passes --plugin-dir (bin/claude-run.mjs comes with package R2)
  const launcher = path.join(ROOT, 'bin', 'claude-run.mjs');
  const jobsOn = fs.existsSync(launcher) && fs.readFileSync(launcher, 'utf8').includes('--plugin-dir');
  assert.equal(d.checks[1].detail, jobsOn ? 'safety check ON for jobs (--plugin-dir)'
    : fs.existsSync(launcher) ? 'safety check OFF for jobs (the job launcher bin/claude-run.mjs does not pass --plugin-dir)'
    : 'safety check OFF for jobs (the job launcher bin/claude-run.mjs does not exist yet)');
  assert.equal(d.checks[1].ok, true);
  // the plain view marks the two lines ON or OFF where the other checks say OK or FAIL
  const human = run(sb, process.execPath, [WK, 'doctor', '--workspace', sb.proj]);
  assert.equal(human.code, 0, human.err);
  assert.match(human.out, /\n {2}\[ON\] safety_check_tabs: safety check ON in your Claude tabs \(watchkeeper@nexodyne is enabled/);
  assert.match(human.out, new RegExp(`\\n {2}\\[${jobsOn ? 'ON' : 'OFF'}\\] safety_check_jobs: safety check ${jobsOn ? 'ON' : 'OFF'} for jobs`));
});

test('time: the median of 10 PreToolUse runs before (python hook_bus.py, which starts the guard) and now (node wk-hook.mjs); printed, not asserted', (t) => {
  const sb = sandbox();
  const median = (cmd, args, ev) => {
    const ms = [];
    for (let i = 0; i < 10; i++) {
      const t0 = process.hrtime.bigint();
      const r = spawnSync(cmd, args, { input: JSON.stringify(ev), env: envFor(sb), encoding: 'utf8', timeout: 60000, cwd: sb.proj });
      ms.push(Number(process.hrtime.bigint() - t0) / 1e6);
      assert.equal(r.status, 0, r.stderr);
    }
    ms.sort((a, b) => a - b);
    return Math.round((ms[4] + ms[5]) / 2);
  };
  const read = call(sb, 'Read', { file_path: path.join(sb.proj, 'a.txt') });
  const edit = call(sb, 'Edit', { file_path: path.join(sb.proj, 'a.txt'), old_string: 'a', new_string: 'b' });
  const before = median(PY, [BUS, 'PreToolUse'], read);
  const now = median(process.execPath, [HOOK, 'PreToolUse'], read);
  const extras = median(PY, [BUS, 'PreToolUse', '--extras'], edit);
  t.diagnostic(`PreToolUse, median of 10 runs: before ${before} ms (python3 core/hook_bus.py PreToolUse, which starts node bin/wk-guard.mjs); now ${now} ms (node bin/wk-hook.mjs PreToolUse). For an edit, hook_bus.py PreToolUse --extras (${extras} ms) runs alongside it, in parallel.`);
});
