'use strict';
// P2-295 fix package C (panel side): Go-ahead approves only the cards it drew (C-S1), publishing, a public release, a new product
// and signing stay with the owner (C-S2), "still being merged" counts as already on its way (C-N4), Undo carries the confirming
// press (C-N2), and a question's hash covers its recommended answer (C-N5).
// Temp folders only: a fake nx and a fake wk-suggest; the real ~/.wk and orchestration folder are never touched.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');
const R = require('../src/render');
const A = require('../src/actions');
const D = require('../src/data');

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wk-fixc-')));
const write = (p, s, mode) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s, mode ? { mode } : undefined); return p; };
const NOW = Date.parse('2026-11-14T12:00:00Z');
const h16 = s => crypto.createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 16);
const unesc = s => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const q = (n, text, rec) => ({ n: String(n), text, rec: rec || '' });
const s = (id, title, extra = {}) => ({ id, title, detail: '', ...extra });
const SID = n => `S-20261114-09000${n}-aaaa`;

// a plugin folder with a recording wk-suggest, an orchestration folder with a recording nx, and the given suggestions and questions
function fixture({ sugs = [], questions = '' } = {}) {
  const home = tmp(), data = path.join(home, 'wk'), orch = path.join(home, 'orch'), plugin = path.join(home, 'plugin');
  write(path.join(orch, 'QUESTIONS.md'), `# Questions\n\n${questions}`);
  write(path.join(orch, 'nx'), `#!/usr/bin/env node
const fs=require('fs'),p=require('path');fs.appendFileSync(p.join(__dirname,'argv.jsonl'),JSON.stringify(process.argv.slice(2))+'\\n');console.log('RECORDED');
`, 0o755);
  write(path.join(data, 'remote.json'), JSON.stringify({ orchestration: orch }));
  write(path.join(data, 'suggestions.jsonl'), sugs.map(o => JSON.stringify(o)).join('\n') + (sugs.length ? '\n' : ''));
  write(path.join(plugin, 'bin', 'wk-ledger.mjs'), 'process.exit(3);');
  write(path.join(plugin, 'bin', 'wk-suggest.mjs'), `import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
const d = path.dirname(fileURLToPath(import.meta.url)); fs.appendFileSync(path.join(d, 'calls.jsonl'), JSON.stringify(process.argv.slice(2)) + '\\n'); console.log('Recorded.');
`);
  const lines = f => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
  return { home, data, orch, plugin, paths: { home, dataDir: data, pluginPath: plugin }, calls: () => lines(path.join(plugin, 'bin', 'calls.jsonl')), nx: () => lines(path.join(orch, 'argv.jsonl')) };
}
const sug = (n, title, detail = '') => ({ id: SID(n), at: `2026-11-14T09:00:0${n}Z`, from: 'claude', title, detail, action: { type: 'none' } });
const drawnFrom = html => {
  const m = html.match(/<p class="go-ahead-all" data-items="([^"]*)">/);
  return m ? JSON.parse(unesc(m[1])) : null;
};

// ---- C-S1: the button carries the cards it counts, and a press approves only those
test('C-S1 render: the Go-ahead wrapper carries exactly the cards the button counts, each with its hash as drawn', () => {
  const sugs = [s(SID(1), 'Tidy the log folder', { detail: 'Old logs only.' }), s(SID(2), 'Pay the invoice')];
  const html = R.renderWaiting({ now: NOW, questions: { available: true, items: [q(7, 'Show the pace bar first?', 'yes')], total: 1, hidden: 0 }, suggestions: { items: sugs },
    removals: [{ task_id: '20261114-090000-old', worktree: '/tmp/wt-old' }, { task_id: '20261114-090000-gone', worktree: '/tmp/wt-gone', done: true }] });
  const items = drawnFrom(html);
  assert.ok(items, 'the wrapper names the drawn cards');
  const count = Number(html.match(/Go-ahead to all \((\d+)\)/)[1]);
  assert.equal(items.length, count, 'the number on the button is what a press approves');
  assert.deepEqual(items, [
    { t: 's', id: SID(1), h: h16('Tidy the log folder\nOld logs only.') },
    { t: 'r', id: '20261114-090000-old', h: h16('20261114-090000-old\n/tmp/wt-old') },
    { t: 'q', id: '7', h: h16('Show the pace bar first?\nRecommended: yes') },
  ]);
  // the button itself is unchanged
  assert.match(html, /<button type="button" class="btn btn-small" data-cmd="approveAll" aria-describedby="feedback-waiting">Go-ahead to all \(3\)<\/button>/);
});

test('C-S1 approveAll (panel): only the drawn cards go ahead; a card that arrived since is left as "new since you looked"; a changed one is left', async () => {
  const f = fixture({
    sugs: [sug(1, 'Tidy the log folder'), sug(2, 'Rename the cache folder'), sug(3, 'Clear the old screenshots')],
    questions: '- [ ] Q1 (2026-11-14 09:00, tab ?): T-1 Show the pace bar first? Recommended: yes.\n',
  });
  const qs = D.readQuestions(f.orch, NOW, {}).items, ss = D.readSuggestions(f.data, NOW).items;
  const by = Object.fromEntries(ss.map(x => [x.id, x]));
  const removals = [{ task_id: '20261114-090000-old', worktree: '/tmp/wt-old' }];
  // what the page drew: S-1 and S-3 (S-3 as it was before its text changed), Q1 and the removal; S-2 arrived after the page was drawn
  const items = [
    { t: 's', id: SID(1), h: D.cardHash('s', by[SID(1)]) },
    { t: 's', id: SID(3), h: D.cardHash('s', { title: 'Clear the screenshots', detail: '' }) },
    { t: 'r', id: removals[0].task_id, h: D.cardHash('r', removals[0]) },
    { t: 'q', id: qs[0].n, h: D.cardHash('q', qs[0]) },
  ];
  const removed = [];
  const r = await A.approveAll(f.paths, { now: NOW, only: items, drawn: true, same: (t, o, h) => D.cardHash(t, o) === h,
    removals, decideRemoval: async id => { removed.push(id); return { ok: true }; } });
  assert.equal(r.ok, true);
  assert.deepEqual(f.calls(), [['decide', SID(1), 'ok']], 'only the drawn, unchanged suggestion was decided');
  assert.deepEqual(f.nx().map(a => a.slice(0, 2)), [['answer', '1']]);
  assert.deepEqual(removed, ['20261114-090000-old'], 'a removal the panel drew is approved on the Mac');
  assert.match(r.text, /^Approved 3\. Left for you: 2 \(/);
  assert.match(r.text, /1 new since you looked/);
  assert.match(r.text, /1 changed, not approved/);
  assert.deepEqual(r.extra.reasons.map(x => `${x.id}:${x.reason}`).sort(), [`${SID(2)}:new since you looked`, `${SID(3)}:changed, not approved`]);
});

test('C-S1 host: the panel passes the drawn list; a missing or bad list approves nothing and says to refresh', async () => {
  process.env.HOME = tmp();
  const load = Module._load;
  const fakeVscode = { workspace: { isTrusted: true, getConfiguration: () => ({ get: () => '' }), onDidChangeConfiguration: () => ({ dispose() {} }) },
    window: {}, commands: {}, Uri: { file: x => ({ fsPath: x }), joinPath: (u, ...p) => ({ fsPath: path.join(u.fsPath, ...p) }) } };
  Module._load = function (req, ...rest) { return req === 'vscode' ? fakeVscode : load.call(this, req, ...rest); };
  let ext;
  try { ext = require('../extension.js'); } finally { Module._load = load; }
  const f = fixture({ sugs: [sug(1, 'Tidy the log folder'), sug(2, 'Rename the cache folder'), sug(3, 'Clear the old screenshots')] });
  const ss = Object.fromEntries(D.readSuggestions(f.data, NOW).items.map(x => [x.id, x]));
  const said = [];
  const panel = Object.create(ext.Panel.prototype);
  panel.merging = new Set();
  panel.postAll = () => {};
  panel.reply = (ok, text) => { said.push({ ok, text }); };
  panel.answer = r => { said.push({ ok: r.ok, text: r.text }); };
  const items = [SID(1), SID(3)].map(id => ({ t: 's', id, h: D.cardHash('s', ss[id]) }));
  for (const bad of [undefined, [], 'x', [{ t: 's', id: SID(1), h: 'nothex' }], [{ t: 'x', id: SID(1), h: 'a'.repeat(16) }], [{ t: 'q', id: '0', h: 'a'.repeat(16) }]]) {
    await panel.onApproveAll(f.paths, bad);
    assert.deepEqual(said.at(-1), { ok: false, text: 'The waiting list on this page is out of date. Nothing was approved. Press Refresh, then try again.' });
  }
  assert.deepEqual(f.calls(), [], 'nothing ran for a missing or bad list');
  await panel.onApproveAll(f.paths, items);
  assert.equal(said.at(-1).ok, true);
  assert.match(said.at(-1).text, /^Approved 2\. Left for you: 1 \(1 new since you looked\)\.$/);
  assert.deepEqual(f.calls().map(c => c[1]).sort(), [SID(1), SID(3)]);
  // the message router hands the list over
  const src = fs.readFileSync(path.join(__dirname, '..', 'extension.js'), 'utf8');
  assert.match(src, /this\.onApproveAll\(D\.resolvePaths\(this\.cfg\(\)\), raw\.items\)/);
});

test('C-S1 page script: the press sends the list the page drew, read from the Go-ahead wrapper', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'media', 'main.js'), 'utf8');
  const at = js.indexOf("} else if (cmd === 'approveAll') {"), branch = js.slice(at, js.indexOf('} else if', at + 10));
  assert.ok(at > 0);
  assert.match(branch, /closest\('\.go-ahead-all'\)/);
  assert.match(branch, /getAttribute\('data-items'\)/);
  assert.match(branch, /JSON\.parse/);
  assert.match(branch, /vscode\.postMessage\(\{ cmd, items \}\)/);
  assert.equal((branch.match(/postMessage/g) || []).length, 1);
});

test('C-S1 validDrawnItems: 1 to 200 items of the known kinds with 16-hex hashes', () => {
  const H = 'a'.repeat(16);
  assert.equal(A.validDrawnItems([{ t: 's', id: SID(1), h: H }, { t: 'q', id: '87', h: H }, { t: 'r', id: '20261114-090000-old', h: H }]), true);
  for (const bad of [null, [], {}, [{ t: 's', id: 'S-1', h: H }], [{ t: 'q', id: 87, h: H }], [{ t: 'q', id: '1234567', h: H }], [{ t: 'r', id: '../x', h: H }],
    [{ t: 's', id: SID(1), h: H.toUpperCase() }], Array.from({ length: 201 }, () => ({ t: 'q', id: '1', h: H }))]) assert.equal(A.validDrawnItems(bad), false, JSON.stringify(bad).slice(0, 80));
});

// ---- C-S2: the owner's own calls, whatever the card says
test('C-S2: publishing, going public, wk-release, a new product and signing stay with the owner, on suggestions and questions; a bare "release" or "sign" does not', () => {
  const { ok, left } = R.goAheadSplit({
    suggestions: [s('S-1', 'Publish the 3.9.0 public copy'), s('S-2', 'Tidy the log folder', { detail: 'Then it goes public on the site.' }), s('S-3', 'Run wk-release for 3.9.1'),
      s('S-4', 'Start a new product for shops'), s('S-5', 'Ask for the signature'), s('S-6', 'Sign off the plan'), s('S-7', 'Merge the fix', { detail: 'Waits for the owner.' }),
      s('S-8', 'Release the lock on the queue'), s('S-9', 'Sign the log line with the date'), s('S-10', 'Publishing notes for the panel'), s('S-11', 'Run wk-sign on the zip')],
    questions: [q(1, 'Publish it today?', 'yes'), q(2, 'Release the cache lock?', 'yes'), q(3, 'Is this a public release?', 'yes'), q(4, 'Signed off by the team?', 'yes')],
  });
  assert.deepEqual(ok.map(x => `${x.t}:${x.id}`), ['s:S-8', 's:S-9', 'q:2']);
  assert.deepEqual(left.map(x => `${x.t}:${x.id}:${x.reason}`), ["s:S-1:owner's call", "s:S-2:owner's call", "s:S-3:owner's call", "s:S-4:owner's call", "s:S-5:owner's call",
    "s:S-6:owner's call", 's:S-7:waits for you', "s:S-10:owner's call", "s:S-11:owner's call", "q:1:owner's call", "q:3:owner's call", "q:4:owner's call"]);
  assert.ok(R.OWNER_CALL instanceof RegExp);
});

// ---- C-N4: a card already being merged is on its way, not a failure
test('C-N4: approveAll counts "still being merged" as already on its way and says so', async () => {
  const f = fixture({ sugs: [sug(1, 'Tidy the log folder'), sug(2, 'Rename the cache folder')] });
  const r = await A.approveAll(f.paths, { now: NOW, merging: new Set([SID(2)]) });
  assert.equal(r.text, 'Approved 1. Already on its way: 1. Left for you: 0.');
  assert.deepEqual(f.calls(), [['decide', SID(1), 'ok']]);
  assert.doesNotMatch(r.text, /did not work/);
});

// ---- C-N2: Undo needs the confirming press
test('C-N2: undoTask is valid only with confirmed: true, and the page sends it on the second press', () => {
  const ID = '20261130-120001-aaaa';
  assert.equal(D.validateMessage({ cmd: 'undoTask', id: ID }).ok, false);
  assert.equal(D.validateMessage({ cmd: 'undoTask', id: ID, confirmed: 'yes' }).ok, false);
  assert.deepEqual(D.validateMessage({ cmd: 'undoTask', id: ID, confirmed: true }), { ok: true, msg: { cmd: 'undoTask', id: ID, confirmed: true } });
  const js = fs.readFileSync(path.join(__dirname, '..', 'media', 'main.js'), 'utf8');
  const at = js.indexOf("} else if (cmd === 'undoTask') {"), branch = js.slice(at, js.indexOf('} else if', at + 10));
  assert.match(branch, /if \(!armed\[key\]\) \{ setArmed\(key, true\); return; \}\s+setArmed\(key, false\);\s+vscode\.postMessage\(\{ cmd, id, confirmed: true \}\);/);
});

// ---- C-N5: a question's hash covers its recommended answer
test('C-N5: cardHash for a question covers the text and the recommended answer; with no recommendation it is the text alone', () => {
  const a = D.cardHash('q', { text: 'Show the pace bar?', rec: 'yes' }), b = D.cardHash('q', { text: 'Show the pace bar?', rec: 'no' });
  assert.match(a, /^[0-9a-f]{16}$/);
  assert.notEqual(a, b, 'a changed recommendation is a changed card');
  assert.equal(a, h16('Show the pace bar?\nRecommended: yes'));
  assert.equal(D.cardHash('q', { text: 'Which colour?', rec: '' }), h16('Which colour?'));
  assert.equal(D.cardHash('s', { title: 'T', detail: 'D' }), h16('T\nD'));
  assert.equal(D.cardHash('x', {}), '');
});

// ---- C-S4: phone reminders that keep failing show one plain line on the Phone card, with the full test command
test('C-S4 panel: after 3 failed sends in a row the Phone card shows the failing line once, with the full push-test command; 2 failures show nothing', async () => {
  const f = fixture();
  const sub = { endpoint: 'https://web.push.apple.com/x', p256dh: 'B'.repeat(87), auth: 'A'.repeat(22), added_at: '2026-11-14' };
  const since = Date.parse('2026-11-14T08:05:00');
  const paths = { pluginPath: f.plugin, dataDir: f.data, claudeDir: path.join(f.home, 'claude'), orchestrationDir: f.orch };
  write(path.join(f.data, 'remote-push.json'), JSON.stringify({ v: 1, on: true, subs: [sub], fail_count: 2, failing_since: since, last_error: 'the push service answered 500' }));
  let m = await D.collect(paths, NOW, { home: f.home });
  assert.equal(m.phone.failing, undefined, 'two failures: not yet');
  assert.ok(!R.renderPhone(m).includes('phone-push-failing'));
  write(path.join(f.data, 'remote-push.json'), JSON.stringify({ v: 1, on: true, subs: [sub], fail_count: 3, failing_since: since, last_error: 'the push service answered 500' }));
  m = await D.collect(paths, NOW, { home: f.home });
  const want = `Phone reminders are failing since 2026-11-14 08:05: the push service answered 500. Run: node "${path.join(f.plugin, 'bin', 'wk-remote.mjs')}" push-test.`;
  assert.equal(m.phone.failing, want);
  const html = R.renderPhone(m);
  assert.equal(html.split('phone-push-failing').length - 1, 1, 'shown once');
  assert.ok(unesc(html).includes(want));
  // a success clears it (sendAll writes fail_count 0)
  write(path.join(f.data, 'remote-push.json'), JSON.stringify({ v: 1, on: true, subs: [sub], fail_count: 0, failing_since: 0, last_error: '', last_ok_at: NOW }));
  m = await D.collect(paths, NOW, { home: f.home });
  assert.equal(m.phone.failing, undefined);
});
