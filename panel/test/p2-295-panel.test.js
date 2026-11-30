'use strict';
// P2-295 panel: queue row words and Undo (P3), upkeep line (P4), usage card lines (P5).
// Temp folders only; a fake bin/wk-task.mjs records its arguments. Nothing under ~/.wk is touched.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const R = require('../src/render');
const D = require('../src/data');
const A = require('../src/actions');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p295-panel-'));
const NOW = Date.parse('2026-11-30T12:00:00Z');
const H = 3600 * 1000;
const iso = ms => new Date(ms).toISOString();

function plugin(body) {
  const root = tmp(), pluginPath = path.join(root, 'plug'), dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(pluginPath, 'bin'), { recursive: true }); fs.mkdirSync(dataDir, { recursive: true });
  if (body) fs.writeFileSync(path.join(pluginPath, 'bin', 'wk-task.mjs'), body);
  return { root, pluginPath, dataDir, paths: { pluginPath, dataDir, home: root } };
}
function task(dataDir, id, meta) {
  fs.mkdirSync(path.join(dataDir, 'tasks', id), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'tasks', id, 'meta.json'), JSON.stringify({ id, title: 'T ' + id, kind: 'code', from: 'owner', created_at: iso(NOW - 2 * H), ...meta }));
}
const rows = (dataDir, extra = {}) => R.renderGemini({ now: NOW, host: 'antigravity', tasks: D.readTasks(dataDir), geminiConfig: { found: true, routes: {}, ...extra } });
const ID = n => `20261130-12000${n}-aaaa`;

test('P3: row words for each state', () => {
  const p = plugin();
  task(p.dataDir, ID(1), { status: 'merged', merged_by: 'auto', merged_at: iso(NOW - H) });
  task(p.dataDir, ID(2), { status: 'merged', merged_by: 'review-fallback', merged_at: iso(NOW - H) });
  task(p.dataDir, ID(3), { status: 'merged', merged_by: 'found' });
  task(p.dataDir, ID(4), { status: 'merged', merged_by: 'manual' });
  task(p.dataDir, ID(5), { status: 'merged', merged_by: 'auto', undone_at: iso(NOW - 60000) });
  task(p.dataDir, ID(6), { status: 'verified', review_at: iso(NOW + 5 * H + 60000), test: 'x' });
  task(p.dataDir, ID(7), { status: 'verified', review_at: iso(NOW - H), test: 'x' });
  task(p.dataDir, ID(8), { status: 'verified', merge_wait: { reason: 'the branch has local changes', at: iso(NOW) }, test: 'x' });
  task(p.dataDir, ID(9), { status: 'verified', test: 'x' });
  const t = D.readTasks(p.dataDir, 20);
  const html = R.renderGemini({ now: NOW, host: 'antigravity', tasks: t, geminiConfig: { found: true, routes: {}, review_fallback_hours: 12 } });
  const row = n => html.split('<li>').find(s => s.includes('T ' + ID(n)));
  assert.match(row(1), /Merged by Watchkeeper today/);
  assert.match(row(1), /data-cmd="undoTask" data-id="20261130-120001-aaaa"/);
  assert.match(row(2), /Merged by Watchkeeper \(no review within 12 h\)/);
  assert.match(row(2), /undoTask/);
  assert.match(row(3), /Already in your branch/); assert.doesNotMatch(row(3), /undoTask/);
  assert.match(row(4), />Merged</); assert.doesNotMatch(row(4), /undoTask/);
  assert.match(row(5), />Undone</); assert.doesNotMatch(row(5), /undoTask/);
  assert.match(row(6), /Claude reviews it\. Watchkeeper merges it by itself in 5 h\./);
  assert.match(row(7), /Watchkeeper merges it at its next check\./);
  assert.match(row(8), /Verified, not merged yet: the branch has local changes\. Watchkeeper tries again by itself\./);
  assert.match(row(9), /Checked: tests pass/);
  // default review hours
  assert.match(rows(p.dataDir, {}), /no review within 24 h/);
});

test('P3: a taken task with a failed check says which try', () => {
  const p = plugin();
  task(p.dataDir, ID(1), { status: 'taken', done_tries: 2, taken_at: iso(NOW - H) });
  assert.match(rows(p.dataDir), /Check failed, try 2 of 3\./);
});

test('P3: no Undo button on the phone page', () => {
  const p = plugin();
  task(p.dataDir, ID(1), { status: 'merged', merged_by: 'auto', merged_at: iso(NOW - H) });
  const html = R.renderGemini({ now: NOW, host: 'phone', tasks: D.readTasks(p.dataDir), geminiConfig: { found: true, routes: {} } });
  assert.match(html, /Merged by Watchkeeper/); assert.doesNotMatch(html, /undoTask/);
});

test('P3: undoTask builds exactly "undo <id>", refuses a bad id, shows the refusal sentence', async () => {
  const p = plugin(`import fs from 'node:fs'; fs.appendFileSync(process.env.WK_HOME + '/args.txt', JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.argv[3] === '20261130-120002-aaaa') { console.error('That merge cannot be undone: the branch moved on.'); process.exit(2); }
console.log('Undone. Restored the branch.');`);
  const ok = await A.undoTask(p.paths, { id: '20261130-120001-aaaa' });
  assert.equal(ok.ok, true); assert.match(ok.text, /Undone\. Restored the branch\./); assert.equal(ok.where, 'gemini');
  const no = await A.undoTask(p.paths, { id: '20261130-120002-aaaa' });
  assert.equal(no.ok, false); assert.match(no.text, /That merge cannot be undone: the branch moved on\./);
  const bad = await A.undoTask(p.paths, { id: '../x; rm -rf' });
  assert.equal(bad.ok, false);
  const lines = fs.readFileSync(path.join(p.dataDir, 'args.txt'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(lines, [['undo', '20261130-120001-aaaa'], ['undo', '20261130-120002-aaaa']]);
  // the plugin has no script
  const q = plugin();
  assert.equal((await A.undoTask(q.paths, { id: ID(1) })).ok, false);
});

test('P3: the webview command is validated', () => {
  // P2-295 fix C-N2: the command carries the confirming press; without it the Mac refuses
  assert.equal(D.validateMessage({ cmd: 'undoTask', id: ID(1), confirmed: true }).ok, true);
  assert.equal(D.validateMessage({ cmd: 'undoTask', id: ID(1) }).ok, false);
  assert.equal(D.validateMessage({ cmd: 'undoTask', id: 'nope', confirmed: true }).ok, false);
  assert.equal(D.validateMessage({ cmd: 'undoTask' }).ok, false);
  assert.deepEqual(D.validateMessage({ cmd: 'undoTask', id: ID(1), confirmed: true, extra: 'x' }).msg, { cmd: 'undoTask', id: ID(1), confirmed: true });
});

// ---- P4: the upkeep line on the pace card
const paceModel = upkeep => ({ now: NOW, paths: { home: '/h', pluginPath: '/p', dataDir: '/d' }, kill: { on: false }, upkeep,
  pace: { state: 'ok', pace: { used: 0.4, elapsed: 0.5, reservePoints: 20, reserveHeld: false, meterAgeMin: 5 } } });
test('P4: the upkeep line, under the cap, reached, own scope, and none', () => {
  const t = h => h.replace(/<[^>]+>/g, '').replace(/&#39;/g, "'");
  const under = t(R.renderPace(paceModel({ spentUsd: 0.42, capUsd: 2.09, share: 0.1, over: false, scope: 'all' })));
  assert.ok(under.includes('Wake-ups and upkeep: US$0.42 of US$2.09 this week (cap: 10% of the week).'), under);
  const over = t(R.renderPace(paceModel({ spentUsd: 2.2, capUsd: 2.09, share: 0.1, over: true, scope: 'all' })));
  assert.ok(over.includes('Wake-ups and upkeep: US$2.20 of US$2.09 this week. The 10% cap is reached, so automatic wake-ups wait until the week resets. Tasks are not held.'), over);
  const own = t(R.renderPace(paceModel({ spentUsd: 0.42, capUsd: 2.09, share: 0.15, over: false, scope: 'own' })));
  assert.ok(own.includes("Watchkeeper's own upkeep: US$0.42 of US$2.09 this week (cap: 15% of the week)."), own);
  assert.ok(!t(R.renderPace(paceModel(null))).includes('upkeep'));
});
test('P4: the reading comes from the wk-status --json run the panel already makes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p295-st-')), bin = path.join(root, 'bin'); fs.mkdirSync(bin);
  const j = { line: 'ok', watchkeeper: { upkeep: { spentUsd: 0.42, capUsd: 2.09, share: 0.1, over: false, scope: 'all' } } };
  fs.writeFileSync(path.join(bin, 'wk-status.mjs'), `console.log(${JSON.stringify(JSON.stringify(j))});`);
  const r = await D.readStatusLine(root, root, { now: NOW });
  assert.equal(r.state, 'ok');
  assert.deepEqual(r.upkeep, { spentUsd: 0.42, capUsd: 2.09, share: 0.1, over: false, scope: 'all' });
  const bad = { line: 'ok', watchkeeper: { upkeep: { spentUsd: 'x' } } };
  fs.writeFileSync(path.join(bin, 'wk-status.mjs'), `console.log(${JSON.stringify(JSON.stringify(bad))});`);
  const r2 = await D.readStatusLine(root, root, { now: NOW + 3600e3 });
  assert.equal(r2.upkeep, null);
});

// ---- P5: honest Gemini signals (the director's shared numbers)
function signalsHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'p295-sg-'));
  const rec = (n, o) => { const id = `20261120-10000${n}-sig${n}`; fs.mkdirSync(path.join(home, 'tasks', id), { recursive: true }); fs.writeFileSync(path.join(home, 'tasks', id, 'meta.json'), JSON.stringify({ id, ...o })); };
  rec(1, { from: 'claude', status: 'merged', taken_at: '2026-11-29T10:00:00Z' });
  rec(2, { from: 'claude', status: 'merged', taken_at: '2026-11-25T10:00:00Z', undone_at: '2026-11-26T10:00:00Z' });
  rec(3, { from: 'owner', status: 'failed', taken_at: '2026-11-24T08:00:00Z' });
  rec(4, { from: 'claude', status: 'merged', taken_at: '2026-11-20T10:00:00Z' });
  rec(5, { from: 'claude', status: 'queued', taken_at: null });
  rec(6, { from: 'gemini', status: 'merged', taken_at: '2026-11-28T09:00:00Z' });
  fs.mkdirSync(path.join(home, 'bridge'), { recursive: true });
  const L = (at, type) => JSON.stringify(type ? { at, type } : { at });
  fs.writeFileSync(path.join(home, 'bridge', 'claude-helpers.jsonl'), [L('2026-11-29T09:00:00Z', 'builder'), L('2026-11-29T09:05:00Z', 'scout'), L('2026-11-29T09:10:00Z', 'Reviewer'),
    L('2026-11-27T09:00:00Z', 'general-purpose'), L('2026-11-20T09:00:00Z', 'builder'), 'not json', L('2026-11-28T09:00:00Z', '')].join('\n') + '\n');
  fs.writeFileSync(path.join(home, 'bridge', 'automation-last'), JSON.stringify({ time: '2026-11-30T10:00:00Z', command: 'x', run: 1 }));
  return home;
}
test('P5: the signals follow the shared rule and the numbers', () => {
  const home = signalsHome();
  const s = D.readGeminiSignals(home, NOW);
  assert.deepEqual(s.week, { taken: 3, merged: 1, failed: 1, waiting: 1 });
  assert.deepEqual(s.share, { gemini: 3, merged: 1, claude: 4, pct: 43 });
  assert.equal(s.checkedAt, Date.parse('2026-11-30T10:00:00Z'));
  const html = R.renderUsage({ now: NOW, geminiUsage: { tracked: false, signals: s, weekTasks: 6 } }).replace(/<[^>]+>/g, '').replace(/&#39;/g, "'");
  assert.ok(html.includes('Last 7 days: 3 tasks taken, 1 merged, 1 failed; 1 waiting now.'), html);
  assert.ok(html.includes("Work handed out in the last 7 days: 3 to Gemini (1 merged), 4 to Claude's own helpers. Gemini's share: 43% (aim: 50 to 70%)."), html);
  assert.ok(html.includes('Schedule: last checked in'), html);
  assert.ok(html.includes("Watchkeeper's own count on this Mac, not Google's figure."));
});
test('P5: no helpers file means no share; no check-in says so; nothing without a task folder', () => {
  const home = signalsHome();
  fs.rmSync(path.join(home, 'bridge', 'claude-helpers.jsonl')); fs.rmSync(path.join(home, 'bridge', 'automation-last'));
  const s = D.readGeminiSignals(home, NOW);
  assert.equal(s.share, null); assert.equal(s.checkedAt, 0);
  const html = R.renderUsage({ now: NOW, geminiUsage: { signals: s } });
  assert.ok(html.includes('Schedule: no check-in yet.')); assert.ok(!html.includes('Gemini&#39;s share'));
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'p295-sg0-'));
  const e = D.readGeminiSignals(empty, NOW);
  assert.equal(e.week, null);
  assert.ok(!R.renderUsage({ now: NOW, geminiUsage: { signals: e } }).includes('Schedule:'));
});

// ---- P5 (rule v2, the same as bin/wk-bridge.mjs shareOf): a young helper count, the first five packages, a long count file
function youngHome(rows) {
  const home = signalsHome();
  fs.writeFileSync(path.join(home, 'bridge', 'claude-helpers.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  return home;
}
const YOUNG = [{ at: '2026-11-29T10:00:00Z', type: 'builder' }, { at: '2026-11-29T12:00:00Z', type: 'builder' },
  { at: '2026-11-30T08:00:00Z', type: 'general-purpose' }, { at: '2026-11-30T09:00:00Z', type: 'builder' }];
const text = h => h.replace(/<[^>]+>/g, '').replace(/&#39;/g, "'");
test('P5: a helper count younger than 7 days: both sides are counted from its first day, and the line says so', () => {
  const s = D.readGeminiSignals(youngHome(YOUNG), NOW);
  // the week's own figures stay the whole week
  assert.deepEqual(s.week, { taken: 3, merged: 1, failed: 1, waiting: 1 });
  // one task was taken since the count began (29 Nov 10:00), against four helper starts: the week's three tasks are not set against one day of helpers
  assert.deepEqual(s.share, { gemini: 1, merged: 1, claude: 4, pct: 20 });
  assert.deepEqual(s.period, { from: Date.parse('2026-11-29T10:00:00Z'), full: false, packages: 5 });
  const html = text(R.renderUsage({ now: NOW, geminiUsage: { signals: s } }));
  assert.ok(html.includes("Work handed out since the count began 26 hours ago: 1 to Gemini (1 merged), 4 to Claude's own helpers. Gemini's share: 20% (aim: 50 to 70%)."), html);
  assert.ok(!html.includes('Work handed out in the last 7 days'), html);
});
test('P5: fewer than five packages: no figure yet, one quiet line says why and how many so far', () => {
  const s = D.readGeminiSignals(youngHome(YOUNG.slice(0, 3)), NOW);
  assert.equal(s.share, null);
  assert.deepEqual(s.period, { from: Date.parse('2026-11-29T10:00:00Z'), full: false, packages: 4 });
  const html = text(R.renderUsage({ now: NOW, geminiUsage: { signals: s } }));
  assert.ok(html.includes("Gemini's share: shown once 5 work packages were handed out since the count began 26 hours ago (4 so far)."), html);
  assert.ok(!html.includes('%'), 'no percentage is shown before five packages');
  // an old count with a quiet week: the same line, for the last 7 days
  const old = D.readGeminiSignals(youngHome([{ at: '2026-11-01T10:00:00Z', type: 'builder' }]), NOW);
  assert.equal(old.share, null);
  assert.deepEqual(old.period, { from: NOW - 7 * 24 * H, full: true, packages: 4 });
  assert.ok(text(R.renderUsage({ now: NOW, geminiUsage: { signals: old } })).includes("Gemini's share: shown once 5 work packages were handed out in the last 7 days (4 so far)."));
  // rows without a usable time, or only in the future, are no count at all
  const none = D.readGeminiSignals(youngHome([{ type: 'builder' }, { at: 'soon', type: 'builder' }, { at: '2026-12-05T10:00:00Z', type: 'builder' }]), NOW);
  assert.equal(none.share, null); assert.equal(none.period, null);
  assert.ok(!R.renderUsage({ now: NOW, geminiUsage: { signals: none } }).includes('Gemini&#39;s share'));
});
test('P5: a long count file: only the last 512 KB is read, and the line cut in two at its start is dropped', () => {
  const home = signalsHome(), N = 12000, lines = [];      // 12,000 rows of 53 bytes: about 620 KB
  for (let i = 0; i < N; i++) lines.push(JSON.stringify({ at: iso(NOW - (N - i) * 1000), type: 'builder' }));
  const body = lines.join('\n') + '\n', per = lines[0].length + 1, TAIL = 512 * 1024;
  assert.ok(lines.every(l => l.length + 1 === per), 'every row has the same length');
  assert.ok(Buffer.byteLength(body) > TAIL, 'the file is longer than the part that is read');
  fs.writeFileSync(path.join(home, 'bridge', 'claude-helpers.jsonl'), body);
  // whole rows inside the last 512 KB; the first one read is dropped, cut or not
  const whole = TAIL % per === 0 ? TAIL / per - 1 : Math.floor(TAIL / per);
  const s = D.readGeminiSignals(home, NOW);
  assert.deepEqual(s.share, { gemini: 0, merged: 0, claude: whole, pct: 0 });
  assert.deepEqual(s.period, { from: NOW - whole * 1000, full: false, packages: whole });
});

// ---- Undo takes two presses (it makes a new commit in the base branch)
test('P3: Undo needs a second press: the line that says so sits under the row, hidden until the first press', () => {
  const p = plugin();
  task(p.dataDir, ID(1), { status: 'merged', merged_by: 'auto', merged_at: iso(NOW - H) });
  task(p.dataDir, ID(2), { status: 'merged', merged_by: 'manual' });
  const html = rows(p.dataDir);
  const row = n => html.split('<li>').find(s => s.includes('T ' + ID(n)));
  assert.match(row(1), new RegExp(`data-cmd="undoTask" data-id="${ID(1)}">Undo</button></span><p class="confirm-note" data-confirm="u${ID(1)}" hidden>This takes the merged change back out of the branch\\. Press Undo again to confirm\\.</p></li>`));
  assert.doesNotMatch(row(2), /confirm-note|undoTask/);
  // on the phone (not this Mac) there is no Undo and so no line either
  assert.doesNotMatch(R.renderGemini({ now: NOW, host: 'remote', remote: true, tasks: D.readTasks(p.dataDir), geminiConfig: { found: true, routes: {} } }).replace(/<li>[^]*?T 20261130-120002-aaaa/, ''), /data-confirm="u/);
  // the page script: the first press arms the key and shows the line; only a second press within CONFIRM_MS sends the command
  const js = fs.readFileSync(path.join(__dirname, '..', 'media', 'main.js'), 'utf8');
  const at = js.indexOf("} else if (cmd === 'undoTask') {"), branch = js.slice(at, js.indexOf('} else if', at + 10));
  assert.ok(at > 0);
  assert.match(branch, /const key = 'u' \+ id;\s+if \(!armed\[key\]\) \{ setArmed\(key, true\); return; \}\s+setArmed\(key, false\);\s+vscode\.postMessage\(\{ cmd, id, confirmed: true \}\);/);
  assert.equal((branch.match(/postMessage/g) || []).length, 1, 'one send, after the confirming press');
});
