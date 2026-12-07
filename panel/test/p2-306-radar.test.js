'use strict';
// P2-306 (C): the extension radar in the W panel: read radar.json (dismissed ids left out, links only to GitHub or Open VSX),
// draw the Radar list with Open and Dismiss, and check the radarDismiss message. Temp folders only; no network, no model.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const R = require('../src/render');
const D = require('../src/data');

function dataDir(finds, dismissed = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p306-radar-'));
  fs.mkdirSync(path.join(dir, 'radar'));
  fs.writeFileSync(path.join(dir, 'radar.json'), JSON.stringify({ ranAt: '2026-12-07T10:00:00Z', ok: true, finds }));
  fs.writeFileSync(path.join(dir, 'radar', 'dismissed.json'), JSON.stringify(dismissed));
  return dir;
}
const FINDS = [
  { id: 'gh:acme/graph-tool', name: 'acme/graph-tool', description: 'Code graph <b>fast</b>', why: '4,200 stars, +80 a day', link: 'https://github.com/acme/graph-tool', firstSeen: '2026-12-07', breakout: true },
  { id: 'ovsx:pub.ext', name: 'pub.ext', description: 'Lint', why: '120,000 downloads', link: 'javascript:alert(1)', firstSeen: '2026-12-06', breakout: false },
  { id: 'gh:old/gone', name: 'old/gone', description: 'Dismissed', why: '', link: 'https://github.com/old/gone', firstSeen: '2026-12-01' },
  { id: 'bad id', name: 'bad', link: 'https://github.com/x/y' }
];

test('readRadar: leaves out dismissed and invalid ids, keeps only safe links', () => {
  const r = D.readRadar(dataDir(FINDS, { 'gh:old/gone': '2026-12-07T09:00:00Z' }));
  assert.equal(r.ran, true);
  assert.deepEqual(r.finds.map(f => f.id), ['gh:acme/graph-tool', 'ovsx:pub.ext']);
  assert.equal(r.finds[0].link, 'https://github.com/acme/graph-tool');
  assert.equal(r.finds[1].link, '');
  assert.equal(r.finds[0].breakout, true);
});

test('readRadar: no radar.json means not run yet', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p306-radar-'));
  assert.deepEqual(D.readRadar(dir), { ran: false, finds: [], count: 0, ranAt: null, ok: false });
  assert.match(R.renderRadar(D.readRadar(dir)), /has not run yet/);
});

test('renderRadar: Open link, Dismiss button, escaped text, breakout badge; no install button', () => {
  const html = R.renderRadar(D.readRadar(dataDir(FINDS)));
  assert.match(html, /<a href="https:\/\/github\.com\/acme\/graph-tool"[^>]*>Open<\/a>/);
  assert.match(html, /data-cmd="radarDismiss" data-id="gh:acme\/graph-tool"/);
  assert.match(html, /data-cmd="radarDismiss" data-id="ovsx:pub\.ext"/);
  assert.match(html, /&lt;b&gt;fast&lt;\/b&gt;/);
  assert.match(html, /Breakout/);
  assert.doesNotMatch(html, /javascript:/);
  assert.doesNotMatch(html, /[Ii]nstall<\/button>/);
  assert.match(R.renderRadar({ ran: true, finds: [] }), /No finds right now/);
});

test('validateMessage: radarDismiss takes only a radar id', () => {
  assert.deepEqual(D.validateMessage({ cmd: 'radarDismiss', id: 'gh:acme/graph-tool' }), { ok: true, msg: { cmd: 'radarDismiss', id: 'gh:acme/graph-tool' } });
  assert.equal(D.validateMessage({ cmd: 'radarDismiss', id: '../etc/passwd' }).ok, false);
  assert.equal(D.validateMessage({ cmd: 'radarDismiss', id: 'gh:a/b; rm -rf /' }).ok, false);
  assert.equal(D.validateMessage({ cmd: 'radarDismiss' }).ok, false);
});

test('the page has the Radar section with its own feedback line, and the radar slot', () => {
  const page = R.renderPage({ nonce: 'n', cspSource: 'c', scriptUri: 's' });
  assert.match(page, /<section id="sec-radar"[^>]*data-plugin-only="1"[^>]*hidden>/);
  assert.match(page, /data-slot="radar"/);
  assert.match(page, /id="feedback-radar"/);
});

test('radarDismiss runs only wk-radar.mjs dismiss <id>', async () => {
  const A = require('../src/actions');
  const bad = await A.radarDismiss({}, 'nope');
  assert.equal(bad.ok, false);
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'actions.js'), 'utf8');
  assert.match(src, /runScript\(paths, 'wk-radar\.mjs', \['dismiss', id\]/);
});
