'use strict';
// P2-295: "Go-ahead to all" in the panel. goAheadSplit decides which cards one press may approve; the button shows only when at
// least two qualify; approveAll (on the Mac) runs the same code as each card's own button and names what it left.
// Temp folders only: a fake nx and a fake wk-suggest; the real ~/.wk and orchestration folder are never touched.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const R = require('../src/render');
const A = require('../src/actions');

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wk-goahead-')));
const write = (p, s, mode) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s, mode ? { mode } : undefined); return p; };
const NOW = Date.parse('2026-11-14T12:00:00Z');

const q = (n, text, rec) => ({ n: String(n), text, rec: rec || '' });
const s = (id, title, extra = {}) => ({ id, title, detail: '', ...extra });

test('goAheadSplit: safe suggestions, recommended questions and open removals are approvable; money, legal, "waits for the owner" and no recommendation stay', () => {
  const { ok, left } = R.goAheadSplit({
    questions: [q(1, 'Show the pace bar first?', 'yes'), q(2, 'Buy a domain for the shop?', 'yes'), q(3, 'Change the privacy notice?', 'yes'),
      q(4, 'Start the second shop? Waits for the owner.', 'wait'), q(5, 'Which colour?'), q(6, 'Bigger buttons?', 'yes, waits for the owner')],
    suggestions: [s('S-1', 'Tidy the log folder'), s('S-2', 'Pay the invoice'), s('S-3', 'Update the terms page'), s('S-4', 'A flagged one', { money: true })],
    removals: [{ task_id: 't1' }, { task_id: 't2', done: true }],
  });
  assert.deepEqual(ok.map(x => `${x.t}:${x.id}`), ['s:S-1', 'r:t1', 'q:1']);
  assert.deepEqual(left.map(x => `${x.t}:${x.id}:${x.reason}`), ['s:S-2:money', 's:S-3:legal', 's:S-4:money', 'q:2:money', 'q:3:legal',
    'q:4:waits for you', 'q:5:no recommended answer', 'q:6:waits for you']);
  assert.equal(R.leftReasons(left), '3 money, 2 legal, 2 waits for you, 1 no recommended answer');
  assert.deepEqual(R.goAheadSplit(), { ok: [], left: [] });
});

test('render: the "Go-ahead to all (N)" button shows only when two or more cards qualify, tied to the live feedback line', () => {
  const base = (over) => ({ now: NOW, questions: { available: true, items: [], total: 0, hidden: 0 }, suggestions: { items: [] }, ...over });
  const one = R.renderWaiting(base({ suggestions: { items: [s('S-20261114-090000-aaaa', 'Tidy the log folder')] }, questions: { available: true, items: [q(2, 'Buy a domain?', 'yes')], total: 1, hidden: 0 } }));
  assert.doesNotMatch(one, /Go-ahead to all/, 'one safe card: no button');
  const two = R.renderWaiting(base({ suggestions: { items: [s('S-20261114-090000-aaaa', 'Tidy the log folder')] }, questions: { available: true, items: [q(1, 'Show the pace bar?', 'yes'), q(2, 'Buy a domain?', 'yes')], total: 2, hidden: 0 } }));
  assert.match(two, /<button type="button" class="btn btn-small" data-cmd="approveAll" aria-describedby="feedback-waiting">Go-ahead to all \(2\)<\/button>/);
  // the result goes to the waiting section's own live line, under the cards (never an overlay)
  assert.match(R.renderPage({ nonce: 'n', cspSource: 'c', scriptUri: 's' }), /data-slot="waiting"><\/div>\s*<p class="feedback" id="feedback-waiting" aria-live="polite">/);
  assert.doesNotMatch(two, /confirm\(/);
});

test('approveAll on the Mac: approves the safe cards through the normal paths, leaves money and legal, and names them', async () => {
  const home = tmp(), data = path.join(home, 'wk'), orch = path.join(home, 'orch'), plugin = path.join(home, 'plugin');
  write(path.join(orch, 'QUESTIONS.md'), `# Questions

- [ ] Q1 (2026-11-14 09:00, tab ?): T-1 Show the pace bar first? Recommended: yes.
- [ ] Q2 (2026-11-14 09:01, tab ?): T-2 Buy a domain for the shop? Recommended: yes.
- [ ] Q3 (2026-11-14 09:02, tab ?): T-3 Start the second shop? Waits for the owner. Recommended: wait.
`);
  write(path.join(orch, 'nx'), `#!/usr/bin/env node
const fs=require('fs'),p=require('path');fs.appendFileSync(p.join(__dirname,'argv.jsonl'),JSON.stringify(process.argv.slice(2))+'\\n');console.log('RECORDED');
`, 0o755);
  write(path.join(data, 'remote.json'), JSON.stringify({ orchestration: orch }));
  write(path.join(data, 'suggestions.jsonl'), [
    { id: 'S-20261114-090000-aaaa', at: '2026-11-14T09:00:00Z', from: 'claude', title: 'Tidy the log folder', action: { type: 'none' } },
    { id: 'S-20261114-090100-bbbb', at: '2026-11-14T09:01:00Z', from: 'claude', title: 'Update the licence text', action: { type: 'none' } },
  ].map(o => JSON.stringify(o)).join('\n') + '\n');
  write(path.join(plugin, 'bin', 'wk-suggest.mjs'), `import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
const d = path.dirname(fileURLToPath(import.meta.url)); fs.appendFileSync(path.join(d, 'calls.jsonl'), JSON.stringify(process.argv.slice(2)) + '\\n'); console.log('Recorded.');
`);
  const removed = [];
  const r = await A.approveAll({ home, dataDir: data, pluginPath: plugin }, { now: NOW, removals: [{ task_id: '20261114-090000-old' }], decideRemoval: async (id) => { removed.push(id); return { ok: true }; } });
  assert.equal(r.ok, true);
  // reasons in the order the panel lists the cards (suggestions, then questions newest first)
  assert.equal(r.text, 'Approved 3. Left for you: 3 (1 legal, 1 waits for you, 1 money).');
  assert.equal(r.where, 'waiting');
  const nx = fs.readFileSync(path.join(orch, 'argv.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(nx.length, 1); assert.deepEqual(nx[0].slice(0, 2), ['answer', '1']);
  const calls = fs.readFileSync(path.join(plugin, 'bin', 'calls.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(calls, [['decide', 'S-20261114-090000-aaaa', 'ok']], 'the licence suggestion is never decided');
  assert.deepEqual(removed, ['20261114-090000-old']);
});

// ---- the merge card of a legal task (P2-295): the owner's own answer, whatever words the card happens to use
test('a legal task\'s merge card: flagged from the task record, never taken by "Go-ahead to all", and its own OK needs the confirming press', async () => {
  const D = require('../src/data');
  // pure: the flag alone decides; the card's words are plain
  const plain = { id: 'S-1', title: 'Gemini finished "Tidy the log folder". Tests pass. Merge it?', detail: '', action: 'task-merge' };
  const pure = R.goAheadSplit({ suggestions: [{ ...plain, legal: true }, { ...plain, id: 'S-2' }] });
  assert.deepEqual(pure.left.map(x => `${x.t}:${x.id}:${x.reason}`), ['s:S-1:legal']);
  assert.deepEqual(pure.ok.map(x => x.id), ['S-2']);

  // from the files: the kind is read from the task's own record; a missing or foreign record is not legal
  const home = tmp(), data = path.join(home, 'wk'), plugin = path.join(home, 'plugin');
  const T_LEGAL = '20261114-100001-notice', T_CODE = '20261114-100002-timer', T_GONE = '20261114-100003-gone', T_FOREIGN = '20261114-100004-other';
  write(path.join(data, 'tasks', T_LEGAL, 'meta.json'), JSON.stringify({ id: T_LEGAL, kind: 'legal', status: 'verified' }));
  write(path.join(data, 'tasks', T_CODE, 'meta.json'), JSON.stringify({ id: T_CODE, kind: 'code', status: 'verified' }));
  write(path.join(data, 'tasks', T_FOREIGN, 'meta.json'), JSON.stringify({ id: T_LEGAL, kind: 'legal', status: 'verified' }));
  const sid = n => `S-20261114-10000${n}-aaaa`;
  const sug = (n, ref) => ({ id: sid(n), at: `2026-11-14T10:00:0${n}Z`, from: 'watchkeeper', title: `Gemini finished "Tidy the log folder ${n}". Tests pass. Merge it?`, action: { type: 'task-merge', ref } });
  write(path.join(data, 'suggestions.jsonl'), [sug(1, T_LEGAL), sug(2, T_CODE), sug(3, T_GONE), sug(4, T_FOREIGN),
    { id: sid(5), at: '2026-11-14T10:00:05Z', from: 'claude', title: 'Tidy the log folder', action: { type: 'none' } }].map(o => JSON.stringify(o)).join('\n') + '\n');
  const items = D.readSuggestions(data, NOW).items, by = Object.fromEntries(items.map(x => [x.id, x]));
  assert.equal(items.length, 5);
  assert.deepEqual([1, 2, 3, 4, 5].map(n => [by[sid(n)].legal, by[sid(n)].money]), [[true, true], [false, false], [false, false], [false, false], [false, false]]);

  // the card: OK carries the money mark (two presses) and the line that says why sits under it; the other merge cards do not
  const html = R.renderWaiting({ now: NOW, questions: { available: true, items: [], total: 0, hidden: 0 }, suggestions: { items } });
  const card = n => html.split('<li class="wait').find(x => x.includes(`data-s="${sid(n)}"`));
  assert.match(card(1), /data-choice="ok" data-money="1" data-merge="1"/);
  assert.match(card(1), new RegExp(`<p class="confirm-note" data-confirm="s${sid(1)}" hidden>About money, legal wording or an account\\. Press OK again to confirm\\.</p>`));
  assert.doesNotMatch(card(2), /data-money|confirm-note/);
  assert.match(html, /Go-ahead to all \(4\)/, 'four cards qualify; the legal task is not among them');

  write(path.join(plugin, 'bin', 'wk-suggest.mjs'), `import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
const d = path.dirname(fileURLToPath(import.meta.url)); fs.appendFileSync(path.join(d, 'calls.jsonl'), JSON.stringify(process.argv.slice(2)) + '\\n'); console.log('Recorded.');
`);
  const paths = { home, dataDir: data, pluginPath: plugin }, callsFile = path.join(plugin, 'bin', 'calls.jsonl');
  const calls = () => (fs.existsSync(callsFile) ? fs.readFileSync(callsFile, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []);
  // one press on the legal card is refused with the plain reason, and nothing runs
  const once = await A.suggestion(paths, { id: sid(1), choice: 'ok' });
  assert.equal(once.ok, false); assert.equal(once.text, 'About money, legal wording or an account. Press OK again to confirm.');
  assert.deepEqual(calls(), []);
  // the bulk button approves the other four and names the one it left
  const r = await A.approveAll(paths, { now: NOW });
  assert.equal(r.ok, true);
  assert.equal(r.text, 'Approved 4. Left for you: 1 (1 legal).');
  assert.deepEqual(calls().map(c => c.join(' ')).sort(), [2, 3, 4, 5].map(n => `decide ${sid(n)} ok`));
  // the phone's list cannot bring it in either: the Mac reads the cards again and applies the same rule
  const viaPhone = await A.approveAll(paths, { now: NOW, only: [{ t: 's', id: sid(1), h: 'x' }], same: () => true });
  assert.match(viaPhone.text, /Left for you: 1 \(1 legal\)/);
  assert.equal(calls().length, 4, 'nothing more was decided');
  // the owner's own second press goes through
  const twice = await A.suggestion(paths, { id: sid(1), choice: 'ok', confirmed: true });
  assert.equal(twice.ok, true);
  assert.deepEqual(calls()[4], ['decide', sid(1), 'ok']);
});
