// P2-295: "Go-ahead to all" from the phone (wk-remote approve-all) and the phone-reminder switch (push-on, push-off, push-test).
// Same harness as test/p2-272-bridge.test.mjs: a temp HOME and WK_HOME, a fake nx that records its argv; no server, no network
// (push-test gets a fake request), never the real ~/.wk.
import test from 'node:test'; import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';

const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wk-p2-295-all-')));
const WK = path.join(HOME, '.wk');
process.env.HOME = HOME; process.env.WK_HOME = WK;
fs.mkdirSync(WK, { recursive: true });
const B = await import('../bin/wk-remote.mjs');
const L = await import('../bin/remote-lib.mjs');
const P = await import('./fixtures/passkey.mjs');

const ORCH = path.join(HOME, 'Projects', 'nexo', 'orchestration');
fs.mkdirSync(ORCH, { recursive: true }); fs.mkdirSync(path.join(HOME, 'Projects', 'nexo', '.git'));
const QUESTIONS = `# Questions

- [ ] Q7 (2026-11-14 09:00, tab ?): T-1 Show the pace bar first? Recommended: yes.
- [ ] Q8 (2026-11-14 09:01, tab ?): T-2 Buy a domain for the shop? Recommended: yes.
- [ ] Q9 (2026-11-14 09:02, tab ?): T-3 Change the privacy notice wording? Recommended: yes.
- [ ] Q10 (2026-11-14 09:03, tab ?): T-4 Start the second shop? Waits for the owner. Recommended: wait.
- [ ] Q11 (2026-11-14 09:04, tab ?): T-5 Which colour for the badge?
- [ ] Q12 (2026-11-14 09:05, tab ?): T-6 Larger buttons on the phone? Recommended: yes.
`;
const nxLog = path.join(ORCH, 'argv.jsonl');
fs.writeFileSync(path.join(ORCH, 'nx'), "#!/usr/bin/env node\nconst fs=require('fs'),p=require('path');fs.appendFileSync(p.join(__dirname,'argv.jsonl'),JSON.stringify(process.argv.slice(2))+'\\n');console.log('ok')\n", { mode: 0o755 });
fs.writeFileSync(path.join(WK, 'remote.json'), JSON.stringify({ enabled: true, origin: P.ORIGIN, rp_id: P.RP, host: '192.0.2.10', user: 'root', orchestration: ORCH, task_repo: path.join(HOME, 'Projects', 'nexo') }));
const pk = P.makePasskey('Test phone');
L.writeKeys(P.trusted(pk));
const KILL = path.join(WK, 'KILL');

const S_OK = 'S-20261114-090000-aaaa', S_MONEY = 'S-20261114-090100-bbbb', S_LEGAL = 'S-20261114-090200-cccc', S_EDIT = 'S-20261114-090300-dddd';
const SUGS = [
  { id: S_OK, at: '2026-11-14T09:00:00Z', from: 'claude', title: 'Tidy the log folder', detail: 'Old logs over 30 days go.' },
  { id: S_MONEY, at: '2026-11-14T09:01:00Z', from: 'claude', title: 'Pay the invoice for the server', detail: '' },
  { id: S_LEGAL, at: '2026-11-14T09:02:00Z', from: 'claude', title: 'Update the cookie banner', detail: '' },
  { id: S_EDIT, at: '2026-11-14T09:03:00Z', from: 'claude', title: 'Rename the panel tab', detail: 'From W to Watch.' },
];
const reset = () => {
  fs.writeFileSync(path.join(ORCH, 'QUESTIONS.md'), QUESTIONS);
  fs.writeFileSync(path.join(WK, 'suggestions.jsonl'), SUGS.map(s => JSON.stringify(s)).join('\n') + '\n');
  fs.rmSync(nxLog, { force: true });
};
const nxCalls = () => fs.existsSync(nxLog) ? fs.readFileSync(nxLog, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
const sugStatus = id => fs.readFileSync(path.join(WK, 'suggestions.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(o => o.id === id && o.status);

const bridge = (extra = {}) => { const sent = []; const br = new B.Bridge({ send: o => { sent.push(o); return true; }, freeMbFn: () => 4000, ...extra }); return { br, sent }; };
const run = async (br, sent, kind, args) => { const env = P.viaPasskey(pk, P.command(kind, args)); await br.command(env); return sent.filter(o => o.t === 'result' && o.id === env.command.id).at(-1); };
// P2-295 C-N5: the question hash covers the recommended answer too, as the phone receives it in the model.
const qh = (text, rec) => B.pushedQuestionHash(text, HOME, rec);
const sh = s => B.pushedSuggestionHash(s, HOME);

// ---------------------------------------------------------------- checkArgs
test('checkArgs: approve-all takes 1 to 50 cards {t,id,h}, each once, with a valid id per kind', () => {
  const h = 'ffffffffffffffff';
  assert.equal(L.DECIDE_KINDS.includes('approve-all'), true);
  for (const k of ['push-on', 'push-off', 'push-test']) assert.equal(L.DECIDE_KINDS.includes(k), true, k);
  assert.equal(L.checkArgs('approve-all', { items: [{ t: 'q', id: '7', h }] }), true);
  assert.equal(L.checkArgs('approve-all', { items: [{ t: 's', id: S_OK, h }, { t: 'r', id: '20261114-090000-task', h }] }), true);
  assert.equal(L.checkArgs('approve-all', { items: [] }), false, 'none');
  assert.equal(L.checkArgs('approve-all', { items: Array.from({ length: 51 }, (_, i) => ({ t: 'q', id: String(i + 1), h })) }), false, 'over 50');
  assert.equal(L.checkArgs('approve-all', { items: Array.from({ length: 50 }, (_, i) => ({ t: 'q', id: String(i + 1), h })) }), true, 'exactly 50');
  assert.equal(L.checkArgs('approve-all', { items: [{ t: 'q', id: '7', h }, { t: 'q', id: '7', h }] }), false, 'twice');
  assert.equal(L.checkArgs('approve-all', { items: [{ t: 'q', id: '7', h: 'xyz' }] }), false, 'bad hash');
  assert.equal(L.checkArgs('approve-all', { items: [{ t: 'q', id: '7' }] }), false, 'no hash');
  assert.equal(L.checkArgs('approve-all', { items: [{ t: 'q', id: '7', h, extra: 1 }] }), false, 'extra key');
  assert.equal(L.checkArgs('approve-all', { items: [{ t: 'x', id: '7', h }] }), false, 'unknown kind');
  assert.equal(L.checkArgs('approve-all', { items: [{ t: 's', id: '../etc', h }] }), false, 'bad suggestion id');
  assert.equal(L.checkArgs('approve-all', { items: [{ t: 'r', id: 'a/b', h }] }), false, 'bad removal id');
  assert.equal(L.checkArgs('approve-all', { items: [{ t: 'q', id: 'abc', h }] }), false, 'bad question number');
  assert.equal(L.checkArgs('approve-all', { items: [{ t: 'q', id: '7', h }], more: 1 }), false, 'extra top key');
});

test('checkArgs: push-on takes an https endpoint and two base64url keys; push-off and push-test take nothing', () => {
  const ok = { endpoint: 'https://web.push.apple.com/abc', p256dh: 'B'.repeat(87), auth: 'A'.repeat(22) };
  assert.equal(L.checkArgs('push-on', ok), true);
  assert.equal(L.checkArgs('push-on', { ...ok, endpoint: 'http://x.example/abc' }), false, 'not https');
  assert.equal(L.checkArgs('push-on', { ...ok, endpoint: 'https://x.example/' + 'a'.repeat(2048) }), false, 'too long');
  assert.equal(L.checkArgs('push-on', { ...ok, endpoint: 'https://x.example/a\nb' }), false, 'two lines');
  assert.equal(L.checkArgs('push-on', { ...ok, p256dh: 'abc' }), false, 'key too short');
  assert.equal(L.checkArgs('push-on', { ...ok, auth: 'A+/='.repeat(6) }), false, 'not base64url');
  assert.equal(L.checkArgs('push-on', { ...ok, extra: 'x' }), false, 'extra key');
  assert.equal(L.checkArgs('push-on', { endpoint: ok.endpoint, p256dh: ok.p256dh }), false, 'no auth');
  for (const k of ['push-off', 'push-test']) {
    assert.equal(L.checkArgs(k, {}), true, k);
    assert.equal(L.checkArgs(k, { x: 1 }), false, k);
  }
});

// ---------------------------------------------------------------- approve-all
test('approve-all from the phone: approves only safe cards whose hash matches; money, legal, "waits for the owner", no recommendation, a changed card and a removal are left and named', async () => {
  reset();
  const { br, sent } = bridge();
  const items = [
    { t: 'q', id: '7', h: qh('T-1 Show the pace bar first?', 'yes.') },
    { t: 'q', id: '8', h: qh('T-2 Buy a domain for the shop?', 'yes.') },
    { t: 'q', id: '9', h: qh('T-3 Change the privacy notice wording?', 'yes.') },
    { t: 'q', id: '10', h: qh('T-4 Start the second shop? Waits for the owner.', 'wait.') },
    { t: 'q', id: '11', h: qh('T-5 Which colour for the badge?') },
    { t: 'q', id: '12', h: qh('T-6 Smaller buttons on the phone?', 'yes.') },   // the phone saw an older text: changed
    { t: 's', id: S_OK, h: sh(SUGS[0]) },
    { t: 's', id: S_MONEY, h: sh(SUGS[1]) },
    { t: 's', id: S_LEGAL, h: sh(SUGS[2]) },
    { t: 's', id: S_EDIT, h: sh({ title: 'Rename the panel tab', detail: 'From W to Wk.' }) },   // detail changed since
    { t: 'r', id: '20261114-090000-task', h: 'ffffffffffffffff' },
  ];
  const r = await run(br, sent, 'approve-all', { items });
  assert.ok(r, 'a result');
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /^Approved 2\. Left for you: 9 /, r.text);
  for (const w of ['money', 'legal', 'waits for you', 'no recommended answer', 'changed, not approved', 'removal, only on the Mac']) assert.ok(r.text.includes(w), `names "${w}": ${r.text}`);
  const calls = nxCalls();
  assert.equal(calls.length, 1, `nx answered only Q7: ${JSON.stringify(calls)}`);
  assert.equal(calls[0][0], 'answer'); assert.equal(calls[0][1], '7');
  assert.equal(sugStatus(S_OK).length, 1, 'the safe suggestion got its OK');
  assert.equal(sugStatus(S_OK)[0].status, 'ok');
  for (const id of [S_MONEY, S_LEGAL, S_EDIT]) assert.deepEqual(sugStatus(id), [], `${id} untouched`);
});

test('approve-all: a card that is gone or already decided is "changed, not approved", and nothing runs for it', async () => {
  reset();
  const { br, sent } = bridge();
  const r = await run(br, sent, 'approve-all', { items: [{ t: 'q', id: '99', h: 'ffffffffffffffff' }, { t: 's', id: 'S-20261114-235900-eeee', h: 'ffffffffffffffff' }] });
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /^Approved 0\. Left for you: 2 \(2 changed, not approved\)/, r.text);
  assert.deepEqual(nxCalls(), []);
});

test('Stop switch on: approve-all is refused and nothing is written; push-on, push-off and push-test still answer', async () => {
  reset();
  fs.writeFileSync(KILL, 'stop\n');
  try {
    const fake = async () => ({ status: 201 });
    const { br, sent } = bridge({ pushRequest: fake });
    const r = await run(br, sent, 'approve-all', { items: [{ t: 'q', id: '7', h: qh('T-1 Show the pace bar first?', 'yes.') }] });
    assert.equal(r.ok, false); assert.match(r.text, /Stop switch is on/);
    assert.deepEqual(nxCalls(), [], 'nx never called');
    assert.deepEqual(sugStatus(S_OK), []);
    for (const k of ['push-off', 'push-test']) {
      const x = await run(br, sent, k, {});
      assert.doesNotMatch(x.text, /Stop switch is on/, k);
    }
  } finally { fs.rmSync(KILL, { force: true }); }
});

// ---------------------------------------------------------------- phone reminders: switch, test, status, model
test('push-on saves the phone, status and the model say on with 1 phone (never the endpoint), push-test sends through the fake, push-off turns it off', async () => {
  reset();
  const seen = [];
  const fake = async (url, opts) => { seen.push({ url: String(url), opts }); return { status: 201 }; };
  const { br, sent } = bridge({ pushRequest: fake });
  const pub = 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM';
  const ep = 'https://web.push.apple.com/QGuQyavXutnMH7mvwI7Ox7Ea';
  const on = await run(br, sent, 'push-on', { endpoint: ep, p256dh: pub, auth: 'tBHItJI5svbpez7KI4CCXg' });
  assert.equal(on.ok, true, on.text);
  const st = B.statusLines();
  assert.equal(st.o.push.on, true); assert.equal(st.o.push.phones, 1);
  assert.ok(st.lines.includes('Phone reminders: on; phones: 1.'), st.lines.join('\n'));
  // P2-295 C-N3: building the model only reads the key; the service start (or setup) makes it, so the test makes it the same way.
  (await import('../bin/push-lib.mjs')).vapidKeys();
  const m = await B.buildModel(L.readRemote(), Date.parse('2026-11-14T12:00:00Z'), { freeMbFn: () => 4000 });
  assert.equal(m.phone.push.on, true); assert.equal(m.phone.push.phones, 1);
  assert.match(m.phone.push.public_key, /^[A-Za-z0-9_-]{80,100}$/, 'the public VAPID key goes to the phone');
  assert.ok(!JSON.stringify(m).includes('QGuQyavXutnMH7mvwI7Ox7Ea'), 'the endpoint never goes in the model');
  const ms = (m.suggestions && m.suggestions.items) || [];
  const mOk = ms.find(s => s.id === S_OK);
  assert.ok(mOk, 'the suggestion is in the model');
  assert.equal(mOk.h, B.suggestionHash(mOk.title, mOk.detail), 'each suggestion carries its hash');
  assert.equal(mOk.h, sh(SUGS[0]));
  const t = await run(br, sent, 'push-test', {});
  assert.equal(t.ok, true, t.text);
  assert.equal(seen.length, 1); assert.equal(seen[0].url, ep);
  const off = await run(br, sent, 'push-off', {});
  assert.equal(off.ok, true, off.text);
  assert.equal(B.statusLines().o.push.on, false);
  const t2 = await run(br, sent, 'push-test', {});
  assert.equal(t2.ok, false); assert.match(t2.text, /No phone has reminders on/);
});
