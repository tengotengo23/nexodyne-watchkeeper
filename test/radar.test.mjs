// Tests bin/wk-radar.mjs (P2-306 C): parsing, growth from snapshots, ranking and breakout, the filters, the 20-hour skip,
// the offline fallback, the Stop switch, install/uninstall/setup through stand-ins, and that a run starts no model CLI.
// No network: every request is answered from fixtures (WK_RADAR_FIXTURES) or an injected fetch.
import nodeTest, { after } from 'node:test';
const UNIX_ONLY = process.platform === 'win32' && 'needs sh stub scripts (launchctl, model CLIs), which Windows does not run';
const test = UNIX_ONLY ? (name, o, f) => nodeTest(name, { ...(typeof o === 'object' && o ? o : {}), skip: UNIX_ONLY }, typeof o === 'function' ? o : f) : nodeTest;
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve('.');
const BIN = path.join(ROOT, 'bin', 'wk-radar.mjs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wk-radar-'));
const REAL_HOME = process.env.HOME;
// Safety net: no code path in this file may reach the real launchd domain, even one that forgets its env.
const SAFE_LAUNCHCTL = path.join(TMP, 'launchctl-guard');
fs.writeFileSync(SAFE_LAUNCHCTL, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
process.env.WK_LAUNCHCTL = SAFE_LAUNCHCTL;
process.env.HOME = path.join(TMP, 'libhome'); // the library's Stop-switch check reads ~/.wk/KILL: keep it off the real one
fs.mkdirSync(process.env.HOME, { recursive: true });
after(() => { process.env.HOME = REAL_HOME; fs.rmSync(TMP, { recursive: true, force: true }); });
const R = await import('../bin/wk-radar.mjs');

const NOW = '2026-12-07T12:00:00.000Z';
const daysAgo = d => new Date(Date.parse(NOW) - d * 86400000).toISOString();
const OVSX = { extensions: [
  { namespace: 'acme', name: 'context-cache', displayName: 'Context Cache', description: 'Cache context to save tokens', downloadCount: 250000, timestamp: daysAgo(3), license: 'MIT' },
  { namespace: 'foo', name: 'installed-ext', displayName: 'Installed', description: 'Code search index', downloadCount: 900000, timestamp: daysAgo(2) },
  { namespace: 'old', name: 'gone', displayName: 'Gone', description: 'Lint everything', downloadCount: 500000, deprecated: true },
  { namespace: 'fun', name: 'themes', displayName: 'Pretty Themes', description: 'Colours for your editor', downloadCount: 2000000 },
] };
const GH = { items: [
  { full_name: 'alice/graph-memory', description: 'Knowledge graph memory for coding agents', stargazers_count: 5000, html_url: 'https://github.com/alice/graph-memory', created_at: daysAgo(20), pushed_at: daysAgo(1), license: { spdx_id: 'MIT' }, topics: ['mcp-server'] },
  { full_name: 'bob/archived-tool', description: 'Token saver', stargazers_count: 9000, html_url: 'https://github.com/bob/archived-tool', created_at: daysAgo(200), pushed_at: daysAgo(10), archived: true },
  { full_name: 'safishamsi/graphify', description: 'Any input to a knowledge graph', stargazers_count: 8000, html_url: 'https://github.com/safishamsi/graphify', created_at: daysAgo(100), pushed_at: daysAgo(1), license: { spdx_id: 'MIT' } },
  { full_name: 'carol/dismissed-one', description: 'Code review bot', stargazers_count: 3000, html_url: 'https://github.com/carol/dismissed-one', created_at: daysAgo(100), pushed_at: daysAgo(1) },
  { full_name: 'dave/plugin-x', description: 'Test runner plugin', stargazers_count: 2000, html_url: 'https://github.com/dave/plugin-x', created_at: daysAgo(100), pushed_at: daysAgo(1) },
  { full_name: 'erin/lint-helper', description: 'Lint helper for agents', stargazers_count: 100, html_url: 'https://github.com/erin/lint-helper', created_at: daysAgo(300), pushed_at: daysAgo(5), license: null },
  { full_name: 'frank/fun-bot', description: 'A chatty bot', stargazers_count: 4000, html_url: 'https://github.com/frank/fun-bot', created_at: daysAgo(50), pushed_at: daysAgo(1) },
] };
const MCP = { servers: [{ server: { name: 'io.github.erin/lint-helper', description: 'x', repository: { url: 'https://github.com/erin/lint-helper' } } }, { server: { name: 'no-repo' } }] };

function makeEnv(name) {
  const dir = path.join(TMP, name), home = path.join(dir, 'home'), wk = path.join(home, '.wk'), fx = path.join(dir, 'fx'), agents = path.join(dir, 'LaunchAgents');
  for (const d of [wk, fx, agents, path.join(home, '.antigravity-ide', 'extensions'), path.join(home, '.claude', 'plugins')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(fx, 'ovsx.json'), JSON.stringify(OVSX));
  fs.writeFileSync(path.join(fx, 'gh.json'), JSON.stringify(GH));
  fs.writeFileSync(path.join(fx, 'mcp.json'), JSON.stringify(MCP));
  fs.writeFileSync(path.join(fx, 'map.json'), JSON.stringify({ 'open-vsx.org/api/': 'ovsx.json', 'api.github.com/search/': 'gh.json', 'registry.modelcontextprotocol.io/': 'mcp.json' }));
  const product = path.join(dir, 'product.json');
  fs.writeFileSync(product, JSON.stringify({ dataFolderName: '.antigravity-ide', extensionsGallery: { serviceUrl: 'https://open-vsx.org/vscode/gallery' } }));
  fs.writeFileSync(path.join(home, '.antigravity-ide', 'extensions', 'extensions.json'), JSON.stringify([{ identifier: { id: 'foo.installed-ext' } }]));
  fs.writeFileSync(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'plugin-x@some-market': [{}] } }));
  fs.mkdirSync(path.join(wk, 'radar'), { recursive: true });
  fs.writeFileSync(path.join(wk, 'radar', 'dismissed.json'), JSON.stringify({ 'gh:carol/dismissed-one': NOW }));
  const launchctl = path.join(dir, 'launchctl');
  fs.writeFileSync(launchctl, `#!/bin/sh\necho "$@" >> '${path.join(dir, 'launchctl.calls')}'\n[ "$1" = print ] && [ -f '${path.join(dir, 'loaded')}' ] && exit 0\n[ "$1" = print ] && exit 113\n[ "$1" = bootstrap ] && touch '${path.join(dir, 'loaded')}'\nexit 0\n`, { mode: 0o755 });
  const env = { ...process.env, HOME: home, WK_HOME: wk, WK_RADAR_FIXTURES: fx, WK_RADAR_NOW: NOW, WK_ANTIGRAVITY_PRODUCT: product,
    WK_LAUNCH_AGENTS: agents, WK_LAUNCHCTL: launchctl, WK_LAUNCHCTL_PAUSE_MS: '0' };
  return { dir, home, wk, fx, agents, env };
}
const cli = (env, ...args) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env, timeout: 30000 });

test('parses Open VSX, GitHub and the MCP registry', () => {
  const o = R.parseOpenVsx(OVSX);
  assert.equal(o.length, 4);
  assert.deepEqual([o[0].id, o[0].pop, o[0].link, o[0].licence], ['ovsx:acme.context-cache', 250000, 'https://open-vsx.org/extension/acme/context-cache', true]);
  assert.equal(o[2].archived, true);
  const g = R.parseGithub(GH);
  assert.equal(g.length, 7);
  assert.deepEqual([g[0].id, g[0].pop, g[0].licence, g[0].topics[0]], ['gh:alice/graph-memory', 5000, true, 'mcp-server']);
  assert.equal(g[1].archived, true);
  assert.equal(g[5].licence, false);
  assert.deepEqual([...R.parseRegistry(MCP)], ['gh:erin/lint-helper']);
  assert.deepEqual(R.parseGithub({ message: 'rate limited' }), []);
  assert.deepEqual(R.parseOpenVsx(null), []);
});

test('reads the gallery from product.json and refuses the Visual Studio Marketplace', () => {
  const e = makeEnv('gallery');
  assert.deepEqual(R.readGallery(e.env).kind, 'openvsx');
  assert.equal(R.readGallery(e.env).gallery, 'open-vsx.org');
  const ms = path.join(e.dir, 'ms.json');
  fs.writeFileSync(ms, JSON.stringify({ extensionsGallery: { serviceUrl: 'https://marketplace.visualstudio.com/_apis/public/gallery' } }));
  const g = R.readGallery({ ...e.env, WK_ANTIGRAVITY_PRODUCT: ms });
  assert.equal(g.kind, 'vsmarketplace');
  const urls = R.sourceUrls(new Date(NOW), g).map(u => u.url);
  assert.equal(urls.some(u => u.includes('visualstudio')), false);
  const all = R.sourceUrls(new Date(NOW), R.readGallery(e.env));
  assert.equal(all.length, 14);
  assert.ok(all.length <= R.RADAR_DEFAULTS.maxRequests);
  assert.ok(all.every(u => u.url.startsWith('https://')));
});

test('growth comes from the oldest snapshot within 7 days, else an estimate', () => {
  const now = new Date(NOW);
  const item = { id: 'gh:a/b', source: 'github', pop: 800, createdAt: daysAgo(100) };
  const m = R.growthOf(item, { '2026-12-01': { 'gh:a/b': 100 }, '2026-12-04': { 'gh:a/b': 500 }, '2026-11-20': { 'gh:a/b': 1 } }, now);
  assert.equal(m.measured, true);
  assert.equal(Math.round(m.perDay * 10) / 10, 116.7); // (800 - 100) / 6 days; the 20 Nov snapshot is too old
  const est = R.growthOf(item, {}, now);
  assert.deepEqual([est.measured, est.perDay], [false, 8]);
  assert.deepEqual(R.growthOf({ ...item, source: 'openvsx', createdAt: null }, {}, now).perDay, 0);
});

test('ranking: relevance required, archived dropped, breakout needs popularity and growth', () => {
  const now = new Date(NOW);
  const items = [...R.parseGithub(GH), ...R.parseOpenVsx(OVSX)];
  const ranked = R.rank(items, { now, registry: R.parseRegistry(MCP) });
  const ids = ranked.map(r => r.id);
  assert.equal(ids.includes('gh:bob/archived-tool'), false);
  assert.equal(ids.includes('ovsx:old.gone'), false);
  assert.equal(ids.includes('gh:frank/fun-bot'), false); // no keyword
  assert.equal(ids.includes('ovsx:fun.themes'), false);
  assert.equal(ranked[0].id, 'gh:alice/graph-memory');
  assert.equal(ranked[0].breakout, true); // 5000 stars, 250 a day, 20 days old
  assert.match(ranked[0].why, /5\.0k stars/);
  assert.equal(ranked.find(r => r.id === 'ovsx:acme.context-cache').breakout, false); // growth not measured yet
  assert.match(ranked.find(r => r.id === 'gh:erin/lint-helper').why, /in the MCP registry/);
  for (let i = 1; i < ranked.length; i++) assert.ok(ranked[i - 1].score >= ranked[i].score);
  // Measured Open VSX growth makes a breakout.
  const snaps = { '2026-12-02': { 'ovsx:acme.context-cache': 200000 } };
  assert.equal(R.rank(R.parseOpenVsx(OVSX), { now, snaps }).find(r => r.id === 'ovsx:acme.context-cache').breakout, true);
});

test('pickTop keeps at least 3 Antigravity extensions when there are that many, order by score', () => {
  const gh = Array.from({ length: 12 }, (_, i) => ({ id: `gh:o/r${i}`, source: 'github', score: 20 - i }));
  const ext = [{ id: 'ovsx:a.b', source: 'openvsx', score: 5 }, { id: 'ovsx:c.d', source: 'openvsx', score: 4 }, { id: 'ovsx:e.f', source: 'openvsx', score: 3 }, { id: 'ovsx:g.h', source: 'openvsx', score: 2 }];
  const top = R.pickTop([...gh, ...ext].sort((a, b) => b.score - a.score));
  assert.equal(top.length, 10);
  assert.deepEqual(top.filter(f => f.source === 'openvsx').map(f => f.id), ['ovsx:a.b', 'ovsx:c.d', 'ovsx:e.f']);
  assert.deepEqual(top.slice(0, 7).map(f => f.id), gh.slice(0, 7).map(f => f.id));
  assert.equal(R.pickTop([...gh, ext[0]]).filter(f => f.source === 'openvsx').length, 1);
  assert.deepEqual(R.pickTop(gh.slice(0, 4)).map(f => f.id), gh.slice(0, 4).map(f => f.id));
});

test('run: filters installed, plugins, shipped and dismissed; writes radar.json, snapshot and seen; then the 20-hour skip', () => {
  const e = makeEnv('run');
  const r = cli(e.env, 'run', '--json');
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.requests, 14);
  const ids = out.finds.map(f => f.id);
  for (const gone of ['ovsx:foo.installed-ext', 'gh:dave/plugin-x', 'gh:safishamsi/graphify', 'gh:carol/dismissed-one']) assert.equal(ids.includes(gone), false, gone);
  assert.deepEqual(ids, ['gh:alice/graph-memory', 'ovsx:acme.context-cache', 'gh:erin/lint-helper']);
  const file = JSON.parse(fs.readFileSync(path.join(e.wk, 'radar.json'), 'utf8'));
  assert.ok(file.finds.length <= 10);
  const f0 = file.finds[0];
  for (const k of ['name', 'description', 'why', 'link', 'firstSeen', 'breakout']) assert.ok(k in f0, k);
  assert.equal(f0.firstSeen, '2026-12-07');
  assert.equal(f0.breakout, true);
  assert.equal(file.gallery, 'open-vsx.org');
  assert.ok(fs.existsSync(path.join(e.wk, 'radar', 'snapshots', '2026-12-07.json')));
  assert.match(fs.readFileSync(path.join(e.wk, 'radar.log'), 'utf8'), /run ok: 3 finds/);
  const skip = cli({ ...e.env, WK_RADAR_NOW: '2026-12-08T06:00:00.000Z' }, 'run', '--daily', '--json');
  assert.equal(skip.status, 0, skip.stderr);
  assert.equal(JSON.parse(skip.stdout).skipped, true);
  const again = cli({ ...e.env, WK_RADAR_NOW: '2026-12-08T09:00:00.000Z' }, 'run', '--daily', '--json');
  assert.equal(JSON.parse(again.stdout).skipped, undefined); // 21 hours later it runs
  const st = cli(e.env, 'status');
  const top = JSON.parse(fs.readFileSync(path.join(e.wk, 'radar.json'), 'utf8')).finds[0].name; // the 21-hour run re-ranked (no growth since the first)
  assert.equal(st.stdout.startsWith(`Radar: 3 new finds (top: ${top})`), true, st.stdout);
});

test('offline: the last result is kept and lastGoodAt stays', () => {
  const e = makeEnv('offline');
  assert.equal(cli(e.env, 'run').status, 0);
  const before = JSON.parse(fs.readFileSync(path.join(e.wk, 'radar.json'), 'utf8'));
  const r = cli({ ...e.env, WK_RADAR_FIXTURES: 'offline', WK_RADAR_NOW: '2026-12-09T12:00:00.000Z' }, 'run', '--json');
  assert.equal(r.status, 1);
  assert.equal(JSON.parse(r.stdout).offline, true);
  const afterRun = JSON.parse(fs.readFileSync(path.join(e.wk, 'radar.json'), 'utf8'));
  assert.deepEqual(afterRun.finds, before.finds);
  assert.equal(afterRun.lastGoodAt, before.lastGoodAt);
  assert.equal(afterRun.ok, false);
  assert.match(cli(e.env, 'status').stdout, /offline; last result/);
  // GitHub alone fails: its finds carry over, Open VSX is fresh.
  fs.writeFileSync(path.join(e.fx, 'map.json'), JSON.stringify({ 'open-vsx.org/api/': 'ovsx.json' }));
  const part = JSON.parse(cli({ ...e.env, WK_RADAR_NOW: '2026-12-10T12:00:00.000Z' }, 'run', '--json').stdout);
  assert.deepEqual(part.finds.map(f => f.id).sort(), ['gh:alice/graph-memory', 'gh:erin/lint-helper', 'ovsx:acme.context-cache']);
});

test('the Stop switch: run exits 3 and changes nothing', () => {
  const e = makeEnv('kill');
  fs.writeFileSync(path.join(e.wk, 'KILL'), 'stop\n');
  const r = cli(e.env, 'run', '--force', '--json');
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).reason, 'kill_switch');
  assert.equal(fs.existsSync(path.join(e.wk, 'radar.json')), false);
});

test('dismiss removes a find for good; a bad id is usage error 2', () => {
  const e = makeEnv('dismiss');
  cli(e.env, 'run');
  const d = cli(e.env, 'dismiss', 'gh:alice/graph-memory');
  assert.equal(d.status, 0, d.stderr);
  const file = JSON.parse(fs.readFileSync(path.join(e.wk, 'radar.json'), 'utf8'));
  assert.equal(file.finds.some(f => f.id === 'gh:alice/graph-memory'), false);
  const again = JSON.parse(cli(e.env, 'run', '--force', '--json').stdout);
  assert.equal(again.finds.some(f => f.id === 'gh:alice/graph-memory'), false);
  assert.equal(cli(e.env, 'dismiss', '../../etc/passwd').status, 2);
  assert.equal(cli(e.env, 'dismiss').status, 2);
  assert.equal(cli(e.env, 'nonsense').status, 2);
});

test('install, setup (idempotent), pause and uninstall through the stand-ins', async () => {
  const e = makeEnv('launchd');
  const plist = path.join(e.agents, `${R.RADAR_LABEL}.plist`);
  const s1 = R.setupRadar({ env: e.env, now: new Date(NOW) });
  assert.equal(s1.ok, true, s1.message);
  assert.equal(s1.changed.length, 1);
  assert.match(s1.changed[0].undo, /wk-radar\.mjs uninstall$/);
  const body = fs.readFileSync(plist, 'utf8');
  assert.match(body, /<string>com\.nexodyne\.watchkeeper-radar<\/string>/);
  assert.match(body, /<integer>86400<\/integer>/);
  assert.match(body, /<key>RunAtLoad<\/key>\s*<true\/>/);
  const s2 = R.setupRadar({ env: e.env, now: new Date(NOW) });
  assert.deepEqual(s2.changed, []);
  assert.equal(cli(e.env, 'pause').status, 0);
  assert.equal(R.setupRadar({ env: e.env }).paused, true);
  const refused = cli(e.env, 'install');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /paused/);
  const paused = JSON.parse(cli({ ...e.env, WK_RADAR_FIXTURES: 'offline' }, 'run', '--daily', '--json').stdout);
  assert.equal(paused.paused, true);
  assert.equal(cli(e.env, 'resume').status, 0);
  const u = cli(e.env, 'uninstall');
  assert.equal(u.status, 0, u.stderr);
  assert.equal(fs.existsSync(plist), false);
  assert.ok(fs.readdirSync(path.join(e.wk, 'backups')).some(f => f.startsWith(R.RADAR_LABEL)));
  const inst = cli(e.env, 'install');
  assert.equal(inst.status, 0, inst.stderr);
  assert.equal(fs.existsSync(plist), true);
  assert.match(fs.readFileSync(path.join(e.dir, 'launchctl.calls'), 'utf8'), /bootstrap gui\/\d+/);
});

test('a run starts no model CLI', () => {
  const e = makeEnv('nomodel');
  const binDir = path.join(e.dir, 'fakebin'), marker = path.join(e.dir, 'MODEL_CALLED');
  fs.mkdirSync(binDir);
  for (const n of ['claude', 'gemini', 'agy', 'codex']) fs.writeFileSync(path.join(binDir, n), `#!/bin/sh\necho ${n} >> '${marker}'\n`, { mode: 0o755 });
  const r = cli({ ...e.env, PATH: `${binDir}:${process.env.PATH}` }, 'run', '--force');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(marker), false);
  const src = fs.readFileSync(BIN, 'utf8');
  assert.equal(/child_process/.test(src), false);
});

test('a breakout pushes once a week at most, through the injected sender', async () => {
  const e = makeEnv('push');
  const fetchJson = async url => url.includes('api.github.com') ? GH : url.includes('open-vsx') ? OVSX : MCP;
  const sent = [];
  const send = async m => { sent.push(m); };
  const r1 = await R.runRadar({ force: true, env: e.env, now: new Date(NOW), fetchJson, send });
  assert.equal(r1.pushed, 'gh:alice/graph-memory');
  assert.equal(sent.length, 1);
  assert.match(sent[0].body, /alice\/graph-memory/);
  // A second breakout three days later: the weekly limit holds it back.
  const GH2 = { items: [...GH.items, { full_name: 'zed/token-diet', description: 'Cut tokens in context', stargazers_count: 3000, html_url: 'https://github.com/zed/token-diet', created_at: daysAgo(10), pushed_at: daysAgo(1), license: { spdx_id: 'MIT' } }] };
  const f2 = async url => url.includes('api.github.com') ? GH2 : url.includes('open-vsx') ? OVSX : MCP;
  const r2 = await R.runRadar({ force: true, env: e.env, now: new Date(Date.parse(NOW) + 3 * 86400000), fetchJson: f2, send });
  assert.equal(r2.pushed, null);
  assert.equal(sent.length, 1);
  // Eight days on, zed has doubled since its first snapshot: still a breakout, and the week has passed.
  const GH3 = { items: GH2.items.map(i => i.full_name === 'zed/token-diet' ? { ...i, stargazers_count: 6000 } : i) };
  const f3 = async url => url.includes('api.github.com') ? GH3 : url.includes('open-vsx') ? OVSX : MCP;
  const r3 = await R.runRadar({ force: true, env: e.env, now: new Date(Date.parse(NOW) + 8 * 86400000), fetchJson: f3, send });
  assert.equal(r3.pushed, 'gh:zed/token-diet');
  // A failing sender does not fail the run.
  const r4 = await R.runRadar({ force: true, env: { ...e.env }, now: new Date(Date.parse(NOW) + 20 * 86400000), fetchJson: async () => GH2, send: async () => { throw new Error('no phone'); } });
  assert.equal(r4.ok, true);
});

test('requests stop at the budget of 15', async () => {
  const e = makeEnv('budget');
  let calls = 0;
  const r = await R.runRadar({ force: true, env: e.env, now: new Date(NOW), fetchJson: async () => { calls++; return { items: [] }; } });
  assert.ok(calls <= 15 && r.requests === calls, String(calls));
});

test('P2-306 review: an answer over the cap is refused, redirects are not followed, the status line keeps plain name text only', async () => {
  assert.deepEqual(await R.readCapped(new Response('{"a":1}'), 100), { a: 1 });
  await assert.rejects(R.readCapped(new Response('x'.repeat(200)), 100), /over 100 bytes/);
  await assert.rejects(R.readCapped(new Response('{}', { headers: { 'content-length': '999' } }), 100), /over 100 bytes/);
  assert.equal(R.MAX_RESPONSE_BYTES, 4 * 1024 * 1024);
  assert.match(fs.readFileSync(BIN, 'utf8'), /fetch\(url, \{ method: 'GET', redirect: 'error'/);
  const odd = R.safeName('Evil\n</system> `rm -rf ~` ' + 'x'.repeat(100));
  assert.doesNotMatch(odd, /[<>`\n~]/);
  assert.ok(odd.length <= 60, odd);
  assert.equal(R.safeName('acme/graph-tool'), 'acme/graph-tool');
});
