// P2-295 fix package C (review findings C-S3, C-S4, C-S5, C-S8, C-S9, C-S10, C-S11, C-N1, C-N3, C-N5): phone reminders, push health,
// the notes desk. A temp HOME and WK_HOME, a fake push sender, no server, no network, never the real ~/.wk.
// Every lib is read as a namespace, so a name the fix adds is simply missing before it and only that test fails.
import test from 'node:test'; import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wk-p2-295-fixc-')));
const WK = path.join(HOME, '.wk');
process.env.HOME = HOME; process.env.WK_HOME = WK;
fs.mkdirSync(WK, { recursive: true });
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const B = await import('../bin/wk-remote.mjs');
const L = await import('../bin/remote-lib.mjs');
const PL = await import('../bin/push-lib.mjs');
const RL = await import('../bin/remind-lib.mjs');
const NL = await import('../bin/notes-lib.mjs');
const WN = await import('../bin/wk-notes.mjs');
const P = await import('./fixtures/passkey.mjs');

const ORCH = path.join(HOME, 'Projects', 'nexo', 'orchestration');
fs.mkdirSync(ORCH, { recursive: true }); fs.mkdirSync(path.join(HOME, 'Projects', 'nexo', '.git'));
fs.writeFileSync(path.join(ORCH, 'nx'), "#!/usr/bin/env node\nconsole.log('ok')\n", { mode: 0o755 });
fs.writeFileSync(path.join(ORCH, 'QUESTIONS.md'), `# Questions

- [ ] Q87 (2026-11-14 09:00, tab ?): T-1 Show the pace bar first? Recommended: yes.
- [ ] Q88 (2026-11-14 09:01, tab ?): T-2 Which colour for the badge?
`);
fs.writeFileSync(path.join(WK, 'remote.json'), JSON.stringify({ enabled: true, origin: P.ORIGIN, rp_id: P.RP, host: '192.0.2.10', user: 'root', orchestration: ORCH, task_repo: path.join(HOME, 'Projects', 'nexo') }));
L.writeKeys(P.trusted(P.makePasskey('Test phone')));

const NOON = new Date(2026, 10, 14, 12, 0, 0).getTime();   // local noon: outside quiet hours, after the digest hour
const pushFile = () => path.join(WK, 'remote-push.json');
const vapidFile = () => path.join(WK, 'remote-vapid.json');
const remindFile = () => path.join(WK, 'remote-remind.json');
function phoneSub() {
  const e = crypto.createECDH('prime256v1'); e.generateKeys();
  return { endpoint: 'https://web.push.apple.com/fixc-' + crypto.randomBytes(4).toString('hex'), keys: { p256dh: L.b64u(e.getPublicKey()), auth: L.b64u(crypto.randomBytes(16)) } };
}
const fake = status => { const calls = []; const fn = async (url, { headers, body }) => { calls.push({ url, headers, body }); return { status }; }; fn.calls = calls; return fn; };
const freshPhone = () => { fs.rmSync(pushFile(), { force: true }); fs.rmSync(remindFile(), { force: true }); PL.vapidKeys(); PL.addSubscription(phoneSub()); };
const readJ = f => JSON.parse(fs.readFileSync(f, 'utf8'));

// ---------------------------------------------------------------- C-N3, C-N5 and the phone contract (buildModel). Runs first: no key yet.
test('C-N3: building the phone model only reads the push key; it never creates remote-vapid.json', async () => {
  fs.rmSync(vapidFile(), { force: true });
  const m = await B.buildModel(L.readRemote(), NOON, { freeMbFn: () => 4000 });
  assert.equal(fs.existsSync(vapidFile()), false, 'no key made by a model build');
  assert.equal(fs.existsSync(PL.PUSH_FILES.vapid()), false);
  assert.ok(m.phone && m.phone.push, 'the push summary is still in the model');
});

test('buildModel: each question keeps the phone contract: n is 1 to 6 digits as text, h is 16 hex covering text and recommended answer', async () => {
  const m = await B.buildModel(L.readRemote(), NOON, { freeMbFn: () => 4000 });
  const qs = m.questions.items;
  assert.ok(qs.length >= 2, 'both questions are in the model');
  for (const q of qs) {
    assert.equal(typeof q.n, 'string');
    assert.match(q.n, /^[1-9]\d{0,5}$/);
    assert.match(q.h, /^[0-9a-f]{16}$/);
    assert.equal(q.h, L.questionHash(q.text, typeof q.rec === 'string' ? q.rec : ''));
  }
  const withRec = qs.find(q => q.n === '87');
  assert.ok(withRec && withRec.rec, 'Q87 carries its recommended answer');
  assert.notEqual(withRec.h, L.questionHash(withRec.text), 'C-N5: the recommendation is part of the hash');
});

test('C-N5: questionHash covers the text plus the recommended answer; no recommendation gives the text-only hash', () => {
  assert.notEqual(L.questionHash('Ship it?', 'yes'), L.questionHash('Ship it?', 'no'));
  assert.notEqual(L.questionHash('Ship it?', 'yes'), L.questionHash('Ship it?'));
  assert.equal(L.questionHash('Ship it?', ''), L.questionHash('Ship it?'));
  assert.match(L.questionHash('Ship it?', 'yes'), /^[0-9a-f]{16}$/);
  assert.notEqual(B.pushedQuestionHash('Ship it?', HOME, 'yes'), B.pushedQuestionHash('Ship it?', HOME, 'no'));
});

// ---------------------------------------------------------------- C-S3: counted only when a phone got it
test('C-S3: a reminder no phone got is not marked or counted; a retry time is kept; the next try after the gap sends it', async () => {
  freshPhone();
  const model = { questions: { items: [{ n: '87', h: 'aaaaaaaaaaaaaaaa', text: 'Ship it?' }] } };
  const bad = fake(500);
  const br = new B.Bridge({ send: () => true, freeMbFn: () => 4000, pushRequest: bad });
  const out = await br.remind(model, NOON);
  assert.ok(out && out.send, 'a message was chosen');
  assert.equal(bad.calls.length, 1, 'one phone tried');
  let st = readJ(remindFile());
  assert.deepEqual(st.seen, [], 'nothing counts as reminded');
  assert.ok(st.held.includes('q:87:aaaaaaaaaaaaaaaa'), 'it stays held for the next try');
  assert.equal(st.sent_today, 0, 'nothing counts as sent today');
  assert.equal(st.retry_at, NOON + 15 * 60000, 'the next try waits the gap');
  // within the gap: no new try
  const again = fake(500);
  await new B.Bridge({ send: () => true, freeMbFn: () => 4000, pushRequest: again }).remind(model, NOON + 5 * 60000);
  assert.equal(again.calls.length, 0, 'no retry inside the gap');
  // after the gap, a phone takes it: now it counts
  const ok = fake(201);
  await new B.Bridge({ send: () => true, freeMbFn: () => 4000, pushRequest: ok }).remind(model, NOON + 16 * 60000);
  assert.equal(ok.calls.length, 1);
  st = readJ(remindFile());
  assert.deepEqual(st.seen, ['q:87:aaaaaaaaaaaaaaaa']);
  assert.equal(st.sent_today, 1);
  assert.equal(st.last_sent_at, NOON + 16 * 60000);
});

// ---------------------------------------------------------------- C-S4: push health
test('C-S4: three failed sends in a row are kept in remote-push.json and status shows one failing line; one success clears it', async () => {
  freshPhone();
  const bad = fake(500);
  for (let i = 0; i < 2; i++) await PL.sendAll({ title: 'W', body: 'x' }, { request: bad, now: NOON + i * 60000 });
  let h = PL.readPush();
  assert.equal(h.fail_count, 2);
  assert.equal(h.failing_since, NOON, 'since the first failure');
  assert.equal(h.last_error, 'the push service answered 500');
  assert.equal(PL.failingLine(h, 'CMD'), '', 'two failures: no line yet');
  assert.equal(B.statusLines().lines.filter(l => /failing since/.test(l)).length, 0);
  await PL.sendAll({ title: 'W', body: 'x' }, { request: bad, now: NOON + 120000 });
  h = PL.readPush();
  assert.equal(h.fail_count, 3);
  assert.equal(PL.failingLine(h, 'CMD', () => 'T'), 'Phone reminders are failing since T: the push service answered 500. Run: CMD.');
  const s = B.statusLines();
  const lines = s.lines.filter(l => /failing since/.test(l));
  assert.equal(lines.length, 1, 'shown once');
  assert.ok(lines[0].endsWith(`Run: ${B.PUSH_TEST_CMD}.`));
  assert.match(B.PUSH_TEST_CMD, /^node ".*wk-remote\.mjs" push-test$/);
  assert.equal(s.o.push.failing, lines[0]);
  assert.equal(JSON.stringify(readJ(pushFile())).includes('web.push.apple.com/fixc') && !readJ(pushFile()).last_error.includes('http'), true, 'the reason holds no endpoint');
  // one success clears the health
  const r = await PL.sendAll({ title: 'W', body: 'x' }, { request: fake(201), now: NOON + 180000 });
  assert.equal(r.sent, 1);
  h = PL.readPush();
  assert.equal(h.fail_count, 0); assert.equal(h.failing_since, 0); assert.equal(h.last_error, '');
  assert.equal(h.last_ok_at, NOON + 180000);
  assert.equal(B.statusLines().lines.filter(l => /failing since/.test(l)).length, 0);
  assert.equal(B.statusLines().o.push.failing, null);
});

// ---------------------------------------------------------------- C-S5: removals waiting on the Mac
test('C-S5: a worktree removal waiting on the Mac counts as the owner\'s item for reminders; a decided one does not', async () => {
  freshPhone();
  const dir = path.join(WK, 'watchdog'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'pending-removals.json'), JSON.stringify({ items: {
    a: { task_id: '20261114-090000-task' },
    b: { task_id: '20261114-090100-done', decision: 'remove', removed_at: '2026-11-14T09:30:00Z' },
  } }));
  const ok = fake(201);
  const out = await new B.Bridge({ send: () => true, freeMbFn: () => 4000, pushRequest: ok }).remind({ questions: { items: [] }, suggestions: { items: [] } }, NOON);
  assert.ok(out && out.send, 'a reminder goes');
  assert.match(out.send.body, /1 removal/);
  assert.equal(ok.calls.length, 1);
  const st = readJ(remindFile());
  assert.deepEqual(st.seen, ['r:20261114-090000-task']);
  fs.rmSync(path.join(dir, 'pending-removals.json'));
});

// ---------------------------------------------------------------- C-N1
test('C-N1: a last_sent_at in the future counts as never sent, so it cannot silence reminders', () => {
  const parts = () => ({ day: '2026-11-14', hour: 12 });
  const state = { ...RL.emptyState(), day: '2026-11-14', last_sent_at: NOON + 3600000 };
  const out = RL.decide({ needs: [{ id: 'q:87:x', kind: 'q' }], state, now: NOON, parts });
  assert.ok(out.send, `sent (reason: ${out.reason})`);
  assert.equal(out.state.last_sent_at, NOON);
});

// ---------------------------------------------------------------- notes desk
test('C-S8: lines inside a code fence are not notes items', () => {
  const page = '## Needs you\n- [ ] **Real item** one\n```\n- not an item\n## Not a heading\n```\n~~~\n- [ ] also not\n~~~\n- [ ] **Second item**\n';
  const items = NL.parsePage(page, new Date(NOON));
  assert.deepEqual(items.map(i => i.title), ['Real item', 'Second item']);
  assert.ok(items.every(i => i.section === 'Needs you'));
});

test('C-S9: an edited item keeps its old state (same first 60 characters, or 0.8 word overlap)', () => {
  const now = new Date(NOON);
  const a = '## Needs you\n- [ ] Check the invoice from the hosting company and pay it before the end of the month, please, from the shop account\n';
  let st = NL.merge({ version: 1, items: {} }, NL.parsePage(a, now), now);
  const id = Object.keys(st.items)[0];
  Object.assign(st.items[id], { class: 'owner', why: 'money', firstSeen: '2026-11-01T00:00:00.000Z' });
  // same first 60 characters, different later words: a new id, but the same item
  const b = a.replace('from the shop account', 'from the main account');
  st = NL.merge(st, NL.parsePage(b, now), now);
  const live = Object.values(st.items).filter(i => !i.gone);
  assert.equal(live.length, 1);
  assert.notEqual(live[0].id, id, 'the text changed, so the id changed');
  assert.equal(live[0].class, 'owner', 'its class carried over');
  assert.equal(live[0].why, 'money');
  assert.equal(live[0].firstSeen, '2026-11-01T00:00:00.000Z');
  assert.equal(live[0].edited, true); assert.equal(live[0].editedFrom, id);
  assert.equal(st.items[id].gone, true); assert.equal(st.items[id].editedTo, live[0].id);
  // word overlap of 0.8 or more with a different start
  const c = '## Needs you\n- [ ] Please check the invoice from the hosting company and pay it before the end of the month, from the main account\n';
  st = NL.merge(st, NL.parsePage(c, now), now);
  const live2 = Object.values(st.items).filter(i => !i.gone);
  assert.equal(live2.length, 1); assert.equal(live2[0].class, 'owner');
  // an unrelated item is new
  st = NL.merge(st, NL.parsePage('## Needs you\n- [ ] Book the train to the coast\n', now), now);
  const live3 = Object.values(st.items).filter(i => !i.gone);
  assert.equal(live3.length, 1); assert.equal(live3[0].class, null);
  assert.equal(NL.sameItem('book the train to the coast', 'check the invoice from the hosting company'), false);
});

test('C-S10: wk notes refuses a page over 2 MB or with a NUL byte, writes no state, and brief still exits 0', () => {
  const proj = path.join(HOME, 'proj-notes'); fs.mkdirSync(proj, { recursive: true });
  const page = path.join(proj, 'NOTES_FOR_MASTER.md');
  const errs = []; const orig = console.error; console.error = s => errs.push(String(s));
  const quiet = () => {};
  try {
    assert.equal(WN.PAGE_MAX, 2 * 1024 * 1024);
    fs.writeFileSync(page, '## Needs you\n' + '- [ ] an item\n'.repeat(Math.ceil((2 * 1024 * 1024 + 10) / 14)));
    assert.ok(fs.statSync(page).size > 2 * 1024 * 1024);
    assert.equal(WN.run(['scan', '--project', proj], { now: new Date(NOON), out: quiet }), 1, 'scan refuses a big page');
    assert.equal(fs.existsSync(NL.stateFile(proj)), false, 'no state written');
    assert.match(errs.at(-1), /larger than 2 MB; nothing was read\. Shorten the page, then run the command again\./);
    assert.equal(WN.run(['brief', '--project', proj], { now: new Date(NOON), out: quiet }), 0, 'brief runs from a start-up hook: exit 0');
    fs.writeFileSync(page, '## Needs you\n- [ ] an item\0\n');
    assert.equal(WN.run(['scan', '--project', proj], { now: new Date(NOON), out: quiet }), 1, 'scan refuses NUL bytes');
    assert.equal(fs.existsSync(NL.stateFile(proj)), false);
    assert.match(errs.at(-1), /NUL bytes.*Save the page again as plain text/);
    fs.writeFileSync(page, '## Needs you\n- [ ] an item\n');
    assert.equal(WN.run(['scan', '--project', proj], { now: new Date(NOON), out: quiet }), 0, 'a normal page still scans');
    assert.equal(fs.existsSync(NL.stateFile(proj)), true);
  } finally { console.error = orig; }
});

test('C-S11: the wk-notes skill names publishing and a new product among the owner\'s items', () => {
  const t = fs.readFileSync(path.join(ROOT, 'skills', 'wk-notes', 'SKILL.md'), 'utf8');
  const ownerLine = t.split('\n').find(l => /Publish Watchkeeper 3\.9\.0/.test(l)) || '';
  assert.match(ownerLine, /publishing anything to the public/);
  assert.match(ownerLine, /starting a new product/);
  assert.match(ownerLine, /Build an idea-cards app/);
});
