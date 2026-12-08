#!/usr/bin/env node
// wk-allon (P2-306): `wk setup` switches every Watchkeeper feature on, and none of them spends a model token in the background.
//   wk-allon status [--json]          each feature: ON, OFF, paused by you, optional, or not on this system
//   wk-allon on [--dry-run] [--json]  switches on what is off, one installer each; a feature already on is left alone
//   --only skills,radar               either command, for some features only (wk-update uses it after a move to a new release)
// The features, each switched on by its own installer (which keeps its own backup and undo):
//   tabs         the safety check and the hooks in every Claude tab: the slim add-on mods/watchkeeper-hooks (hooks only, no
//                skills or agents, so it adds no tokens to a session) named in env.CLAUDE_CODE_PLUGIN_DIRS of ~/.claude/settings.json
//                (backup first). Left alone when the full plugin is enabled there already ("watchkeeper@...": true).
//   antigravity  the Antigravity plugin, Graphify (pinned), the Claude Code skill and the skill vault: wk-graphify install
//   update       signed updates every 3 hours: wk-update install (macOS)
//   watch        the task watcher: wk-watch install (macOS, Linux, Windows)
//   skills       the daily skill check, a script with no model calls: wk-skill-sync install
//   radar        the daily extension radar, a script with no model calls: wk-radar install
//   panel        the W panel in every editor found (Antigravity, VS Code, Cursor, Windsurf)
// Never switched on here: the week engine (only your press: /wk engine start) and the phone link (it needs your own server).
// A pause you set (wk-skill-sync pause, wk-radar pause) or the Stop switch is kept: the table says how to lift it.
// Env (tests): HOME, WK_HOME, WK_LAUNCH_AGENTS, WK_CLAUDE_SETTINGS, WK_IDE_CLIS, WK_ALLON_PLATFORM (darwin|linux|win32).
// Exit: 0 every feature that can be on is on (or would be, with --dry-run), 1 a step failed, 3 the Stop switch is on, 2 bad input.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BIN = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(BIN, '..');
export const MOD_DIR = path.join(ROOT, 'mods', 'watchkeeper-hooks');
export const PLUGIN_NAME = 'watchkeeper';

const homeOf = env => env.HOME || os.homedir();
const wkHome = env => path.resolve(env.WK_HOME || path.join(homeOf(env), '.wk'));
const platformOf = env => env.WK_ALLON_PLATFORM || process.platform;
const agentsDir = env => path.resolve(env.WK_LAUNCH_AGENTS || path.join(homeOf(env), 'Library', 'LaunchAgents'));
const plistOn = (env, label) => fs.existsSync(path.join(agentsDir(env), `${label}.plist`));
const launchdOk = env => platformOf(env) === 'darwin' || Boolean(env.WK_LAUNCH_AGENTS);
export const settingsFile = env => path.resolve(env.WK_CLAUDE_SETTINGS || path.join(homeOf(env), '.claude', 'settings.json'));
const real = p => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const stamp = d => d.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const firstLine = s => String(s || '').trim().split('\n').filter(Boolean).pop()?.slice(0, 200) || '';
const tilde = (p, env) => { const h = homeOf(env); return p.startsWith(h + path.sep) ? '~' + p.slice(h.length) : p; };

// ---------------------------------------------------------------- the hooks-only add-on
// The add-on carries the plugin's own hooks/hooks.json with every command pointed two folders up, at this checkout. So it never
// drifts from the plugin (test/allon.test.mjs compares them) and it loads with no skills, agents or MCP server: no tokens.
// P2-306 (4.0.1): Claude Code sets CLAUDE_PLUGIN_ROOT to the add-on's own folder, and the scripts read their policy and files from
// that root (bin/lib.mjs root), so in 4.0.0 the safety check looked for mods/watchkeeper-hooks/config/gates.json, failed closed and
// refused every tool call. Each command now first sets CLAUDE_PLUGIN_ROOT two folders up as well, for every script it starts
// (test/p2-306-addon-hooks.test.mjs runs them all as Claude Code does).
export function modHooksText(root = ROOT) {
  const data = JSON.parse(fs.readFileSync(path.join(root, 'hooks', 'hooks.json'), 'utf8'));
  for (const list of Object.values(data.hooks || {})) for (const entry of list) for (const h of entry.hooks || []) {
    if (h.type === 'command' && typeof h.command === 'string') h.command = 'CLAUDE_PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT}/" ' + h.command;
  }
  return (JSON.stringify(data, null, 2) + '\n').split('${CLAUDE_PLUGIN_ROOT}/').join('${CLAUDE_PLUGIN_ROOT}/../../');
}
export const MOD_MANIFEST = {
  name: 'watchkeeper-hooks',
  version: '1.0.0',
  description: "Watchkeeper's safety check and hooks for every Claude tab, without its skills: no tokens are added to a session.",
  author: { name: 'Nexodyne' },
  license: 'MIT',
};

// What ~/.claude/settings.json says about Watchkeeper in tabs. Only two keys are read: enabledPlugins and env.CLAUDE_CODE_PLUGIN_DIRS.
export function tabsState(env = process.env) {
  const file = settingsFile(env);
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { return e.code === 'ENOENT' ? { state: 'off', file, data: {} } : { state: 'unreadable', file, error: e.message }; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { state: 'unreadable', file, error: 'not a JSON object' };
  const plugins = data.enabledPlugins && typeof data.enabledPlugins === 'object' ? data.enabledPlugins : {};
  if (Object.entries(plugins).some(([k, v]) => k.split('@')[0] === PLUGIN_NAME && v === true)) return { state: 'on', how: 'plugin', file, data };
  const dirs = String(data.env?.CLAUDE_CODE_PLUGIN_DIRS || '').split(path.delimiter).map(s => s.trim()).filter(Boolean).map(real);
  if (dirs.includes(real(MOD_DIR)) || dirs.includes(real(ROOT))) return { state: 'on', how: 'add-on', file, data };
  return { state: 'off', file, data };
}

function tabsOn(env, now) {
  const t = tabsState(env);
  if (t.state !== 'off') return t;
  const file = t.file, wk = wkHome(env);
  // P2-306 review: one read is the backup, the base of the edit and the check before the rename; the mode is kept
  const readNow = () => { try { return fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
  const raw = readNow();
  let data = {};
  if (raw !== null) {
    try { data = JSON.parse(raw); } catch (e) { return { state: 'unreadable', file, error: e.message }; }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { state: 'unreadable', file, error: 'not a JSON object' };
  }
  let backup = null;
  if (raw !== null) {
    fs.mkdirSync(path.join(wk, 'backups'), { recursive: true });
    backup = path.join(wk, 'backups', `claude-settings-${stamp(now)}.json`);
    for (let i = 2; fs.existsSync(backup); i++) backup = path.join(wk, 'backups', `claude-settings-${stamp(now)}-${i}.json`);
    fs.writeFileSync(backup, raw, { mode: 0o600 });
  }
  data.env = data.env && typeof data.env === 'object' && !Array.isArray(data.env) ? data.env : {};
  const have = String(data.env.CLAUDE_CODE_PLUGIN_DIRS || '').split(path.delimiter).map(s => s.trim()).filter(Boolean);
  data.env.CLAUDE_CODE_PLUGIN_DIRS = [...have, MOD_DIR].join(path.delimiter);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const mode = raw !== null ? fs.statSync(file).mode & 0o777 : 0o600;
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode });
  fs.chmodSync(tmp, mode);
  if (readNow() !== raw) {
    fs.rmSync(tmp, { force: true });
    return { state: 'failed', file, error: `${file} changed while setup was editing it; nothing was written. Run it again.` };
  }
  fs.renameSync(tmp, file);
  return { state: 'on', how: 'add-on', file, backup };
}

// ---------------------------------------------------------------- the editors' W panel
async function panelInfo(env) {
  const { ideClis, installedPanel } = await import('./wk-update.mjs');
  const found = ideClis(env).filter(c => fs.existsSync(c));
  return found.map(cli => ({ cli, name: path.basename(cli), ...installedPanel(cli) }));
}
const panelVersion = () => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'panel', 'package.json'), 'utf8')).version; } catch { return null; } };

// ---------------------------------------------------------------- the features
const node = process.execPath;
const script = (name, args) => [node, [path.join(BIN, name), ...args]];
const runScript = (name, args, env) => {
  const [cmd, a] = script(name, args);
  const r = spawnSync(cmd, a, { encoding: 'utf8', env, timeout: 300000 });
  return { ok: r.status === 0, code: r.status, out: (r.stdout || '') + (r.stderr || ''), stdout: r.stdout || '' };
};
// stdout only; the whole of it first (wk-skill-sync and wk-radar print indented JSON), then its last line (scripts
// that print a log line before the JSON).
const jsonOf = (name, args, env) => {
  const out = runScript(name, args, env).stdout.trim();
  for (const t of [out, out.split('\n').pop()]) { try { return JSON.parse(t); } catch { /* try the next */ } }
  return null;
};

export function features(env = process.env) {
  const mac = launchdOk(env);
  return [
    {
      key: 'tabs', words: 'Safety check and hooks in your Claude tabs (no tokens)',
      check: () => {
        const t = tabsState(env);
        if (t.state === 'unreadable') return { state: 'failed', detail: `${tilde(t.file, env)} is not readable JSON (${t.error}); nothing changed` };
        return t.state === 'on' ? { state: 'on', detail: t.how === 'plugin' ? 'the plugin is enabled' : 'the hooks add-on is loaded' } : { state: 'off' };
      },
      on: ({ now }) => {
        const r = tabsOn(env, now);
        if (r.state !== 'on') return { ok: false, detail: r.error || r.state };
        return { ok: true, detail: `added ${tilde(MOD_DIR, env)} to env.CLAUDE_CODE_PLUGIN_DIRS in ${tilde(r.file, env)}; new tabs load it`, undo: r.backup ? `cp ${tilde(r.backup, env)} ${tilde(r.file, env)}` : `remove the folder from env.CLAUDE_CODE_PLUGIN_DIRS in ${tilde(r.file, env)}` };
      },
    },
    {
      key: 'antigravity', words: 'Antigravity plugin, Graphify and the skill vault',
      check: () => {
        const s = jsonOf('wk-graphify.mjs', ['status', '--json'], env);
        if (!s) return { state: 'off', detail: 'status unknown' };
        const on = s.cli?.installed && s.cli?.current && s.antigravity?.installed && s.claude?.installed;
        return on ? { state: 'on', detail: `Graphify ${s.cli.version}` } : { state: 'off' };
      },
      on: () => { const r = runScript('wk-graphify.mjs', ['install', '--json'], env); return { ok: r.ok, detail: r.ok ? 'installed' : firstLine(r.out), undo: 'node bin/wk-antigravity.mjs uninstall' }; },
    },
    {
      key: 'update', words: 'Signed updates every 3 hours', mac: true,
      check: () => (plistOn(env, 'com.tengo.watchkeeper-update') ? { state: 'on' } : { state: 'off' }),
      on: () => { const r = runScript('wk-update.mjs', ['install', '--no-graphify'], env); return { ok: r.ok, detail: firstLine(r.out), undo: 'node bin/wk-update.mjs uninstall' }; },
    },
    {
      key: 'watch', words: 'Task watcher every 30 seconds',
      check: () => { const s = jsonOf('wk-watch.mjs', ['status', '--json'], env); return s?.scheduler?.installed ? { state: 'on' } : { state: 'off' }; },
      on: () => { const r = runScript('wk-watch.mjs', ['install'], env); return { ok: r.ok, detail: firstLine(r.out), undo: 'node bin/wk-watch.mjs uninstall' }; },
    },
    {
      key: 'skills', words: 'Daily skill check (a script, no model calls)', mac: true,
      check: () => {
        const s = jsonOf('wk-skill-sync.mjs', ['status', '--json'], env);
        if (s?.paused) return { state: 'paused', detail: 'paused by you; to turn it on: node bin/wk-skill-sync.mjs resume' };
        return plistOn(env, 'com.nexodyne.watchkeeper-skill-sync') ? { state: 'on' } : { state: 'off' };
      },
      on: () => {
        const r = runScript('wk-skill-sync.mjs', ['install'], env);
        if (!r.ok) return { ok: false, detail: firstLine(r.out) };
        const l = runScript('wk-skill-sync.mjs', ['install-links'], env);
        return { ok: l.ok, detail: l.ok ? 'daily job and skill links set' : `skill links: ${firstLine(l.out)}`, undo: 'node bin/wk-skill-sync.mjs uninstall && node bin/wk-skill-sync.mjs uninstall-links' };
      },
    },
    {
      key: 'radar', words: 'Daily extension radar (a script, no model calls)', mac: true,
      check: () => {
        const s = jsonOf('wk-radar.mjs', ['status', '--json'], env);
        if (s?.paused) return { state: 'paused', detail: 'paused by you; to turn it on: node bin/wk-radar.mjs resume' };
        return s?.installed ? { state: 'on' } : { state: 'off' };
      },
      on: () => { const r = runScript('wk-radar.mjs', ['install'], env); return { ok: r.ok, detail: firstLine(r.out), undo: 'node bin/wk-radar.mjs uninstall' }; },
    },
    {
      key: 'panel', words: 'W panel in your editors',
      check: async () => {
        const eds = await panelInfo(env);
        if (!eds.length) return { state: 'n/a', detail: 'no editor found (Antigravity, VS Code, Cursor, Windsurf)' };
        const missing = eds.filter(e => !e.version);
        return missing.length ? { state: 'off', detail: `not in ${missing.map(e => e.name).join(', ')}` } : { state: 'on', detail: eds.map(e => `${e.name} ${e.version}`).join(', ') };
      },
      on: async () => {
        const want = panelVersion();
        let vsix = path.join(ROOT, 'dist', `watchkeeper-panel-${want}.vsix`);
        if (!fs.existsSync(vsix)) {
          const b = spawnSync(node, [path.join(ROOT, 'panel', 'scripts', 'package.mjs')], { encoding: 'utf8', env, timeout: 180000 });
          if (b.status !== 0 || !fs.existsSync(vsix)) return { ok: false, detail: `could not build the panel: ${firstLine(b.stderr || b.stdout)}` };
        }
        const done = [], bad = [];
        for (const e of (await panelInfo(env)).filter(x => !x.version)) {
          const r = spawnSync(e.cli, ['--install-extension', vsix, '--force'], { encoding: 'utf8', env: { ...env, ELECTRON_RUN_AS_NODE: undefined }, timeout: 120000 });
          (r.status === 0 ? done : bad).push(e.name);
        }
        return { ok: !bad.length, detail: [done.length && `installed in ${done.join(', ')}`, bad.length && `failed in ${bad.join(', ')}`].filter(Boolean).join('; '), undo: '<editor> --uninstall-extension nexodyne.watchkeeper-panel' };
      },
    },
  ];
}

// The two that setup never switches on, shown so nobody wonders.
export function optionalLines(env = process.env) {
  const remote = plistOn(env, 'org.nexodyne.wk-remote');
  return [
    { key: 'engine', words: 'Week engine', state: 'optional', detail: 'off unless you start it: /wk engine start (it runs while that tab stays open)' },
    { key: 'remote', words: 'Phone link', state: remote ? 'on' : 'optional', detail: remote ? 'set up' : 'needs your own server: node bin/wk-remote.mjs setup' },
  ];
}

export async function status(env = process.env, only = null) {
  const out = [];
  for (const f of features(env).filter(x => !only || only.includes(x.key))) {
    if (f.mac && !launchdOk(env)) { out.push({ key: f.key, words: f.words, state: 'n/a', detail: 'macOS only for now' }); continue; }
    let c;
    try { c = await f.check(); } catch (e) { c = { state: 'failed', detail: e.message }; }
    out.push({ key: f.key, words: f.words, ...c });
  }
  return only ? out : [...out, ...optionalLines(env)];
}

export async function allOn({ dryRun = false, env = process.env, now = new Date(), only = null } = {}) {
  if (fs.existsSync(path.join(wkHome(env), 'KILL'))) return { code: 3, rows: await status(env, only), steps: [], stopped: true };
  const steps = [];
  for (const f of features(env).filter(x => !only || only.includes(x.key))) {
    if (f.mac && !launchdOk(env)) continue;
    let c;
    try { c = await f.check(); } catch (e) { c = { state: 'failed', detail: e.message }; }
    if (c.state !== 'off') continue;
    if (dryRun) { steps.push({ key: f.key, words: f.words, state: 'would switch on' }); continue; }
    let r;
    try { r = await f.on({ now }); } catch (e) { r = { ok: false, detail: e.message }; }
    steps.push({ key: f.key, words: f.words, state: r.ok ? 'switched on' : 'failed', detail: r.detail, undo: r.undo });
  }
  const rows = await status(env, only);
  const failed = steps.some(s => s.state === 'failed') || rows.some(r => r.state === 'failed');
  return { code: failed ? 1 : 0, rows, steps };
}

const MARK = { on: 'ON ', off: 'OFF', paused: 'PAUSED', 'n/a': '-- ', optional: 'optional', failed: 'FAILED' };
export function tableText({ rows, steps = [], stopped = false }) {
  const lines = [];
  if (stopped) lines.push('The Stop switch is on, so nothing was switched on. Run /wk go first.');
  for (const s of steps) lines.push(`${s.state === 'failed' ? 'Failed' : s.state === 'would switch on' ? 'Would switch on' : 'Switched on'}: ${s.words}${s.detail ? ` (${s.detail})` : ''}${s.undo ? `. Undo: ${s.undo}` : ''}`);
  if (steps.length) lines.push('');
  lines.push('Watchkeeper features:');
  for (const r of rows) lines.push(`  ${(MARK[r.state] || r.state).padEnd(8)} ${r.words}${r.detail ? `: ${r.detail}` : ''}`);
  const off = rows.filter(r => r.state === 'off');
  lines.push(off.length ? `\n${off.length} still off: run wk setup again, or see the line above.` : '\nNothing runs a model in the background: every job above is a script.');
  return lines.join('\n');
}

const isMain = process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url));
if (isMain) {
  const [cmd, ...rest] = process.argv.slice(2);
  const json = rest.includes('--json');
  const oi = rest.indexOf('--only');
  const only = oi >= 0 ? String(rest[oi + 1] || '').split(',').map(s => s.trim()).filter(Boolean) : null;
  const known = features().map(f => f.key);
  if (only && (!only.length || only.some(k => !known.includes(k)))) {
    console.error(`wk-allon: --only takes a comma list of: ${known.join(', ')}`);
    process.exitCode = 2;
  } else if (cmd === 'status') {
    const rows = await status(process.env, only);
    console.log(json ? JSON.stringify({ rows }) : tableText({ rows }));
  } else if (cmd === 'on') {
    const r = await allOn({ dryRun: rest.includes('--dry-run'), only });
    console.log(json ? JSON.stringify(r) : tableText(r));
    process.exitCode = r.code;
  } else if (cmd === 'mod-hooks') {   // prints the add-on's hooks.json (used to write mods/watchkeeper-hooks/hooks/hooks.json)
    process.stdout.write(modHooksText());
  } else {
    console.error('usage: wk-allon status [--json] [--only a,b] | on [--dry-run] [--json] [--only a,b] | mod-hooks');
    process.exitCode = 2;
  }
}
