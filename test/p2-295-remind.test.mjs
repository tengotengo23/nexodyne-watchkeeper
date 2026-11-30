// P2-295: when Watchkeeper reminds the phone (bin/remind-lib.mjs). Pure; clock and calendar injected (UTC parts).
import test from 'node:test';
import assert from 'node:assert/strict';
import { decide, needsFromModel, emptyState, utcParts, DAILY_CAP, GAP_MIN } from '../bin/remind-lib.mjs';

const at = (day, hh, mm = 0) => Date.parse(`2026-12-${String(day).padStart(2, '0')}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00Z`);
const q = (n, h = 'aaaa') => ({ id: `q:${n}:${h}`, kind: 'q' });
const s = id => ({ id: `s:${id}`, kind: 's' });
const r = id => ({ id: `r:${id}`, kind: 'r' });
const run = (needs, state, now) => decide({ needs, state, now, parts: utcParts });

test('new items go in one message with counts only, never titles', () => {
  const out = run([q(1), s('x'), s('y')], emptyState(), at(1, 9));
  assert.ok(out.send);
  assert.equal(out.send.kind, 'new');
  assert.equal(out.send.body, '3 things wait for you: 1 question, 2 suggestions.');
  assert.equal(out.send.title, 'Watchkeeper');
  // the same needs again: nothing new
  const again = run([q(1), s('x'), s('y')], out.state, at(1, 9, 30));
  assert.equal(again.send, null);
});

test('batching: what arrives inside the gap waits and goes with the next message', () => {
  let st = run([q(1)], emptyState(), at(1, 9)).state;
  let out = run([q(1), s('a')], st, at(1, 9, 5));
  assert.equal(out.send, null);
  assert.match(out.reason, /gap/);
  out = run([q(1), s('a'), r('t1')], out.state, at(1, 9, 10));
  assert.equal(out.send, null);
  out = run([q(1), s('a'), r('t1')], out.state, at(1, 9, GAP_MIN));
  assert.ok(out.send);
  assert.equal(out.send.body, '2 things wait for you: 1 suggestion, 1 removal.');
});

test('quiet hours hold a reminder and release it at 08:00', () => {
  let out = run([q(7)], emptyState(), at(1, 22, 30));
  assert.equal(out.send, null);
  assert.match(out.reason, /quiet/);
  out = run([q(7), s('n')], out.state, at(2, 3));
  assert.equal(out.send, null);
  out = run([q(7), s('n')], out.state, at(2, 7, 59));
  assert.equal(out.send, null);
  out = run([q(7), s('n')], out.state, at(2, 8, 0));
  assert.ok(out.send, 'released at 08:00');
  assert.equal(out.send.count, 2);
});

test('an item answered during quiet hours is not sent in the morning', () => {
  let out = run([q(7)], emptyState(), at(1, 23));
  out = run([], out.state, at(2, 1));
  out = run([], out.state, at(2, 8));
  assert.equal(out.send, null);
});

test('daily cap: at most DAILY_CAP a day, the rest held to the next morning', () => {
  let st = emptyState(), sent = 0;
  const needs = [];
  for (let i = 0; i < 20; i++) {
    needs.push(s('c' + i));
    const out = run(needs.slice(), st, at(1, 8) + i * GAP_MIN * 60000);
    st = out.state; if (out.send) sent++;
  }
  assert.equal(sent, DAILY_CAP);
  assert.equal(st.sent_today, DAILY_CAP);
  const late = run(needs.concat(s('late')), st, at(1, 21));
  assert.equal(late.send, null);
  assert.match(late.reason, /daily cap/);
  const night = run(needs.concat(s('late')), late.state, at(2, 2));
  assert.equal(night.send, null);
  const morning = run(needs.concat(s('late')), night.state, at(2, 8));
  assert.ok(morning.send, 'the next day resets the cap');
  assert.equal(morning.state.sent_today, 1);
});

test('one digest a day at 10:00 when anything still waits', () => {
  let out = run([q(1)], emptyState(), at(1, 9));
  assert.equal(out.send.kind, 'new');
  out = run([q(1)], out.state, at(1, 9, 59));
  assert.equal(out.send, null);
  out = run([q(1)], out.state, at(1, 10));
  assert.equal(out.send.kind, 'digest');
  assert.equal(out.send.body, 'Daily reminder: 1 thing waits for you (1 question).');
  out = run([q(1)], out.state, at(1, 14));
  assert.equal(out.send, null, 'no second digest the same day');
  out = run([q(1)], out.state, at(2, 10));
  assert.equal(out.send.kind, 'digest', 'the next day has its own');
});

test('no digest when nothing waits; a new message after 10:00 counts as the day\'s digest', () => {
  let out = run([], emptyState(), at(1, 10));
  assert.equal(out.send, null);
  out = run([s('z')], out.state, at(1, 11));
  assert.equal(out.send.kind, 'new');
  out = run([s('z')], out.state, at(1, 15));
  assert.equal(out.send, null);
});

test('needsFromModel: questions, suggestions and open removals count; information lines and done removals do not', () => {
  const model = {
    questions: { items: [{ n: '12', h: 'abcd', text: 'x' }, { n: '13', text: 'y' }] },
    suggestions: { items: [{ id: 's-1', title: 't' }] },
    inbox: [{ kind: 'info', text: 'a line' }], advice: { items: [{ text: 'b' }] },
  };
  const removals = [{ task_id: 't1' }, { task_id: 't2', done: true }];
  assert.deepEqual(needsFromModel(model, removals).map(x => x.id), ['q:12:abcd', 'q:13:', 's:s-1', 'r:t1']);
  assert.deepEqual(needsFromModel({}), []);
  assert.deepEqual(needsFromModel(null), []);
});

test('a question whose text changed counts as new', () => {
  let out = run([q(1, 'aaaa')], emptyState(), at(1, 9));
  out = run([q(1, 'bbbb')], out.state, at(1, 9, 20));
  assert.ok(out.send);
  assert.equal(out.send.count, 1);
});

test('settingsFrom: the owner\'s remote.json "reminders" change quiet hours, digest and cap; bad values keep the defaults', async () => {
  const { settingsFrom, DIGEST_HOUR, QUIET_FROM, QUIET_TO } = await import('../bin/remind-lib.mjs');
  assert.deepEqual(settingsFrom(undefined), { quietFrom: QUIET_FROM, quietTo: QUIET_TO, digestHour: DIGEST_HOUR, cap: DAILY_CAP });
  assert.deepEqual(settingsFrom({ quiet: [21, 7], digest_hour: 9, max_per_day: 3 }), { quietFrom: 21, quietTo: 7, digestHour: 9, cap: 3 });
  assert.equal(settingsFrom({ digest_hour: false }).digestHour, null);
  assert.deepEqual(settingsFrom({ quiet: [25, 7], digest_hour: 'x', max_per_day: 99 }), { quietFrom: QUIET_FROM, quietTo: QUIET_TO, digestHour: DIGEST_HOUR, cap: DAILY_CAP });
  // the settings reach decide: 21:30 is quiet with [21, 7]; a cap of 1 stops the second message
  const out = decide({ needs: [q(1)], state: emptyState(), now: at(1, 21, 30), parts: utcParts, settings: { quiet: [21, 7] } });
  assert.equal(out.send, null); assert.match(out.reason, /quiet/);
  let o = decide({ needs: [q(1)], state: emptyState(), now: at(1, 9), parts: utcParts, settings: { max_per_day: 1 } });
  assert.ok(o.send);
  o = decide({ needs: [q(1), q(2)], state: o.state, now: at(1, 11), parts: utcParts, settings: { max_per_day: 1 } });
  assert.equal(o.send, null); assert.match(o.reason, /daily cap/);
});

test('a broken state file starts clean', () => {
  const out = run([q(1)], { seen: 'x', held: [1, 2], sent_today: 'a' }, at(1, 9));
  assert.ok(out.send);
});
