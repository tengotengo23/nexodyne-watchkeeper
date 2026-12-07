'use strict';
// P2-302: the pure helpers behind the W panel's Start button and the queue notice in the Antigravity IDE.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const G = require('../src/gemini-start');

const next = (o = {}) => ({ ok: true, outcome: 'start', key: 'task:t1', item: { id: 't1', title: 'Fix the login button' }, model: 'gemini-4-hydrogen-high', prompt: 'p', ...o });

test('mayOffer: only a task the dispatcher would start now, once an hour per task', () => {
  const offered = new Map(), now = 1_000_000_000;
  assert.equal(G.mayOffer(offered, next(), now), true);
  for (const bad of [null, { ok: false, outcome: 'idle' }, next({ outcome: 'wait' }), next({ key: '' }), next({ ok: 'yes' })]) assert.equal(G.mayOffer(offered, bad, now), false, JSON.stringify(bad));
  offered.set('task:t1', now);
  assert.equal(G.mayOffer(offered, next(), now + G.OFFER_AGAIN_MS - 1), false);
  assert.equal(G.mayOffer(offered, next(), now + G.OFFER_AGAIN_MS), true);
  assert.equal(G.mayOffer(offered, next({ key: 'task:t2' }), now + 1), true, 'another task is offered at once');
  assert.deepEqual([G.CHECK_EVERY_MS, G.FIRST_CHECK_MS, G.OFFER_AGAIN_MS], [300000, 60000, 3600000]);
});

test('inAntigravity: the IDE\'s own new-chat command decides', () => {
  assert.equal(G.inAntigravity(new Set(['antigravity.startNewConversation'])), true);
  for (const bad of [new Set(), new Set(['antigravity.toggleChatFocus']), null, ['antigravity.startNewConversation']]) assert.equal(G.inAntigravity(bad), false);
});

test('texts: the notice, the start line with and without a new chat, and the reasons', () => {
  assert.equal(G.offerText(next()), 'A task waits for Gemini: "Fix the login button". Start it in a new chat?');
  assert.equal(G.offerText(next({ item: { title: '  a\n  b ' } })), 'A task waits for Gemini: "a b". Start it in a new chat?');
  assert.equal(G.offerText(next({ item: { title: 'x'.repeat(300) } })).length, 'A task waits for Gemini: "". Start it in a new chat?'.length + 120);
  assert.equal(G.startText({ title: 'T', model: 'gemini-4-hydrogen-high', opened: true, mac: true }),
    'A new Gemini chat is open and the prompt for "T" is copied. In the chat, choose Gemini 4 Hydrogen High in the model menu, then paste it (Cmd+V) and send.');
  assert.equal(G.startText({ title: 'T', model: '', opened: false, mac: false }),
    'The prompt for "T" is copied. Open a new Gemini chat in Antigravity, paste it (Ctrl+V) and send.');
  assert.equal(G.noStartText({ ok: false, outcome: 'idle', reason: 'Nothing waits for Gemini.' }), 'Nothing waits for Gemini.');
  assert.equal(G.noStartText({ ok: false, error: 'no record.' }), 'Could not read Gemini\'s queue: no record.');
  assert.equal(G.noStartText({ ok: false }), 'Nothing waits for Gemini.');
  assert.equal(G.noStartText(null), 'Could not read Gemini\'s queue.');
  assert.deepEqual([G.START, G.LATER, G.NEW_CHAT_CMD, G.FOCUS_CMD], ['Start in a new chat', 'Later', 'antigravity.startNewConversation', 'antigravity.toggleChatFocus']);
});

test('menuName: the model menu shows names, not IDs', () => {
  assert.equal(G.menuName('gemini-4-carbon-high'), 'Gemini 4 Carbon High');
  assert.equal(G.menuName('gemini-pro-orchestrator'), 'Gemini Pro Orchestrator');
  for (const kept of ['pro', 'my-model', '', 'gemini-', 'gemini 4']) assert.equal(G.menuName(kept), kept);
  assert.equal(G.menuName(null), '');
});

test('the offers file: shared by all windows, only the last hour kept, 0600, a broken file reads as empty', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wk-offered-')), now = 1_000_000_000;
  const file = G.offeredFile(dir);
  assert.equal(file, path.join(dir, 'gemini', 'panel-offered.json'));
  assert.equal(G.readOffered(file, now).size, 0, 'no file yet');
  assert.equal(G.writeOffered(file, new Map([['task:a', now - 1000], ['task:old', now - G.OFFER_AGAIN_MS], ['task:later', now + 5]])), true);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual([...G.readOffered(file, now)], [['task:a', now - 1000]], 'an hour-old offer and one in the future are dropped');
  fs.writeFileSync(file, '{broken');
  assert.equal(G.readOffered(file, now).size, 0);
  fs.writeFileSync(file, '["task:a"]');
  assert.equal(G.readOffered(file, now).size, 0);
  assert.equal(G.writeOffered(path.join(file, 'not-a-dir', 'x.json'), new Map()), false, 'a file it cannot write: false, no throw');
  fs.rmSync(dir, { recursive: true, force: true });
});
