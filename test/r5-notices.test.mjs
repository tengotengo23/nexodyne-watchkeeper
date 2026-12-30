// P2-305 R5: notices on the phone and a quieter phone-link log (bin/wk-remote.mjs).
// One push when a job ends (wk-job, or wk-claude's from the Gemini route and the week engine), one when the week engine stops,
// one when its state is over 30 minutes old; nothing when no phone is subscribed. The log writes on change only: a simulated day
// stays under 50 lines. A temp HOME and WK_HOME; push-lib's request is a fake (as in the P2-295 tests), so nothing leaves the
// Mac; the panel's collect is a fake where a test says so. No server, no network, never the real ~/.wk.
import test from 'node:test'; import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import crypto from 'node:crypto';

const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wk-r5-notices-')));
const WK = path.join(HOME, '.wk');
process.env.HOME = HOME; process.env.WK_HOME = WK;
delete process.env.WK_BRIDGE_MIN_PUSH_MS;
fs.mkdirSync(WK, { recursive: true });
const B = await import('../bin/wk-remote.mjs');
const L = await import('../bin/remote-lib.mjs');
const PL = await import('../bin/push-lib.mjs');
const P = await import('./fixtures/passkey.mjs');

const REMOTE = { enabled: true, origin: P.ORIGIN, rp_id: P.RP, host: '192.0.2.10', user: 'root' };
const setRemote = (extra = {}) => fs.writeFileSync(path.join(WK, 'remote.json'), JSON.stringify({ ...REMOTE, ...extra }));
setRemote();

const MIN = 60000, HOUR = 60 * MIN;
const T0 = new Date(2026, 10, 14, 12, 0, 0).getTime();   // local noon: outside quiet hours
const DAYTIME = () => ({ hour: 12 }), NIGHT = () => ({ hour: 23 }), MORNING = () => ({ hour: 8 });
const iso = ms => new Date(ms).toISOString();
const LOG = path.join(WK, 'remote-log.jsonl');
const NOTICE_FILE = path.join(WK, 'remote-notice.json');
const ENGINE = path.join(WK, 'engine', 'state.json');
const lines = () => { try { return fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
const clearLog = () => { fs.rmSync(LOG, { force: true }); fs.rmSync(LOG + '.1', { force: true }); };

// ---------------------------------------------------------------- a phone, a fake push service, the browser's side of RFC 8291
function makePhone() {
  const e = crypto.createECDH('prime256v1'); e.generateKeys();
  return { ecdh: e, sub: { endpoint: 'https://web.push.apple.com/r5-' + crypto.randomBytes(4).toString('hex'), keys: { p256dh: L.b64u(e.getPublicKey()), auth: L.b64u(crypto.randomBytes(16)) } } };
}
function decrypt(body, ph) {   // as in test/p2-295-push.test.mjs, written independently of push-lib's encrypt
  const salt = body.subarray(0, 16), idlen = body[20], asPub = body.subarray(21, 21 + idlen), ct = body.subarray(21 + idlen);
  const uaPub = ph.ecdh.getPublicKey(), secret = ph.ecdh.computeSecret(asPub);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', secret, L.fromB64u(ph.sub.keys.auth), Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub]), 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce); d.setAuthTag(ct.subarray(ct.length - 16));
  const pt = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  return JSON.parse(pt.subarray(0, pt.length - 1).toString('utf8'));
}
let PHONE = null;
function phoneOn({ keepNotice = false } = {}) {
  for (const f of ['remote-push.json', 'remote-remind.json', ...(keepNotice ? [] : ['remote-notice.json'])]) fs.rmSync(path.join(WK, f), { force: true });
  PL.vapidKeys(); PHONE = makePhone();
  assert.equal(PL.addSubscription(PHONE.sub).ok, true);
}
function phoneOff() { for (const f of ['remote-push.json', 'remote-remind.json', 'remote-notice.json']) fs.rmSync(path.join(WK, f), { force: true }); PHONE = null; }
const fakePush = (status = 201) => { const calls = []; const fn = async (url, { headers, body }) => { calls.push({ url, headers, body }); return { status }; }; fn.calls = calls; return fn; };
const said = fn => fn.calls.map(c => decrypt(c.body, PHONE));

// the week engine's state file (P2-305 R3), with its file time set to the simulated time
function engine(o, at) { fs.mkdirSync(path.dirname(ENGINE), { recursive: true }); fs.writeFileSync(ENGINE, JSON.stringify(o)); fs.utimesSync(ENGINE, at / 1000, at / 1000); }
const noEngine = () => fs.rmSync(path.dirname(ENGINE), { recursive: true, force: true });
// a Bridge on a fake clock with a fake panel collect
function bridge({ jobs, request, clock, collect }) {
  return new B.Bridge({ send: () => true, freeMbFn: () => 4000, pushRequest: request, now: () => clock.t, collect: collect || (async () => ({ jobs: jobs().map(j => ({ ...j })) })) });
}

// ---------------------------------------------------------------- noticeDecide
const job = (id, state, ended_at = 0, started_at = T0 - HOUR) => ({ id, state, started_at, ended_at });
// one look as the Bridge makes it, every push arriving
function look(state, o) {
  const r = B.noticeDecide({ parts: DAYTIME, ...o, state });
  return { ...r, state: r.sends.length ? B.noticeAfter(r.state, Object.fromEntries(r.sends.map(s => [s.group, true])), o.now) : r.state };
}

test('noticeDecide: the first look only records; a job that then ends gives one notice, in fixed words without its title', () => {
  let r = look(null, { jobs: [job('J-old', 'done', T0 - HOUR), job('J-run', 'running')], now: T0 });
  assert.deepEqual(r.sends, []);
  assert.equal(r.reason, 'nothing new');
  assert.equal(r.state.base, true);
  assert.deepEqual(r.state.ended, ['J-old']);
  assert.deepEqual(r.state.live, ['J-run']);
  const after = [job('J-old', 'done', T0 - HOUR), { ...job('J-run', 'done', T0 + 5000), title: 'Rotate the secret key' }];
  r = look(r.state, { jobs: after, now: T0 + 10000 });
  assert.deepEqual(r.sends, [{ group: 'job', title: 'Watchkeeper', body: 'A job is done; the result is under Jobs.', tag: `wk-notice-job-${T0 + 10000}`, count: 1 }]);
  assert.deepEqual(r.state.pending, []);
  assert.equal(r.state.retry_at, 0);
  for (let i = 2; i < 40; i++) assert.deepEqual(look(r.state, { jobs: after, now: T0 + i * 10000 }).sends, [], 'never twice');
});

test('noticeDecide: jobs that end together share one push; a wk-job turn that ends well ("waiting") counts as done; a reply makes it live again', () => {
  let r = look(null, { jobs: [job('A', 'running'), job('B', 'running'), job('C', 'running')], now: T0 });
  r = look(r.state, { jobs: [job('A', 'done', T0), job('B', 'failed', T0), job('C', 'waiting', T0)], now: T0 + 10000 });
  assert.equal(r.sends.length, 1);
  assert.equal(r.sends[0].body, '3 jobs ended (2 done, 1 failed); see Jobs.');
  assert.equal(r.sends[0].count, 3);
  // the owner replies to C: it runs again and its turn ends again: one more notice
  const rest = [job('A', 'done', T0), job('B', 'failed', T0)];
  r = look(r.state, { jobs: [...rest, job('C', 'queued')], now: T0 + 20000 });
  assert.deepEqual(r.sends, []);
  assert.deepEqual(r.state.live, ['C']);
  r = look(r.state, { jobs: [...rest, job('C', 'running')], now: T0 + 30000 });
  assert.deepEqual(r.sends, []);
  r = look(r.state, { jobs: [...rest, job('C', 'waiting', T0 + 35000)], now: T0 + 40000 });
  assert.deepEqual(r.sends.map(s => s.body), ['A job is done; the result is under Jobs.']);
  // a day later wk-job turns the waiting job into done: nothing new to tell
  r = look(r.state, { jobs: [...rest, job('C', 'done', T0 + 35000)], now: T0 + 50000 });
  assert.deepEqual(r.sends, []);
  // one failed, one stopped: their own words
  r = look(r.state, { jobs: [job('D', 'running'), job('E', 'running')], now: T0 + 60000 });
  r = look(r.state, { jobs: [job('D', 'failed', T0 + 65000), job('E', 'running')], now: T0 + 70000 });
  assert.deepEqual(r.sends.map(s => s.body), ['A job failed; the reason is under Jobs.']);
  r = look(r.state, { jobs: [job('D', 'failed', T0 + 65000), job('E', 'stopped', T0 + 75000)], now: T0 + 80000 });
  assert.deepEqual(r.sends.map(s => s.body), ['A job was stopped; the reason is under Jobs.']);
});

test('noticeDecide: an end missed while wk-remote was down or the Mac slept still pushes within 24 hours; older ends are only recorded', () => {
  let r = look(null, { jobs: [], now: T0 });
  r = look(r.state, { jobs: [job('M', 'done', T0 + HOUR, T0 + 30 * MIN), job('O', 'failed', T0 - 30 * HOUR, T0 - 31 * HOUR)], now: T0 + 2 * HOUR });
  assert.deepEqual(r.sends.map(s => [s.body, s.count]), [['A job is done; the result is under Jobs.', 1]]);
  assert.deepEqual([...r.state.ended].sort(), ['M', 'O']);
  // an end time ahead of the clock is not taken as recent
  r = look(r.state, { jobs: [job('F', 'done', T0 + 50 * HOUR, T0 + 49 * HOUR)], now: T0 + 3 * HOUR });
  assert.deepEqual(r.sends, []);
});

test('noticeDecide: the week engine stops: one push, the reason in fixed words; the same stop never again; a new stop pushes again', () => {
  const run = { mode: 'live', running: true, pid: 4242, startedAt: T0 - HOUR, lastTickAt: T0 - MIN };
  let r = look(null, { jobs: [], engine: run, engineAlive: true, now: T0 });
  assert.deepEqual(r.sends, []);
  const stop = { ...run, running: false, stoppedAt: T0 + 5000, stoppedReason: 'stop switch' };
  r = look(r.state, { jobs: [], engine: stop, now: T0 + 10000 });
  assert.deepEqual(r.sends.map(s => [s.group, s.body, s.count]), [['engine-stop', 'The week engine stopped: the Stop switch is on.', 1]]);
  for (let i = 2; i < 30; i++) { r = look(r.state, { jobs: [], engine: stop, now: T0 + i * 10000 }); assert.deepEqual(r.sends, []); }
  // started again and stopped again; times in seconds, as another writer may write them
  const again = { running: false, startedAt: Math.floor((T0 + HOUR) / 1000), stoppedAt: Math.floor((T0 + 2 * HOUR) / 1000), stoppedReason: 'LOW_RAM' };
  r = look(r.state, { jobs: [], engine: again, now: T0 + 2 * HOUR + 10000 });
  assert.deepEqual(r.sends.map(s => s.body), ['The week engine stopped: the Mac ran low on memory.']);
  // a reason it does not know (ISO times): no engine text reaches the phone
  const odd = { running: false, startedAt: iso(T0 + 3 * HOUR), stoppedAt: iso(T0 + 4 * HOUR), stoppedReason: 'see https://x.example/?q=1 <b>now</b>' };
  r = look(r.state, { jobs: [], engine: odd, now: T0 + 4 * HOUR + 10000 });
  assert.deepEqual(r.sends.map(s => s.body), ['The week engine stopped.']);
  // stopped before the first look: old news; stopped over 24 hours ago: old news
  assert.deepEqual(look(null, { jobs: [], engine: stop, now: T0 + 10000 }).sends, []);
  r = look(null, { jobs: [], now: T0 });
  assert.deepEqual(look(r.state, { jobs: [], engine: { ...stop, stoppedAt: T0 - 25 * HOUR }, now: T0 + 10000 }).sends, []);
});

test('noticeDecide: a running engine whose state is over 30 minutes old gives one push; a new tick resets it; after a sleep it gets 30 minutes again; a dead process is told at once', () => {
  const eng = tick => ({ running: true, pid: 4242, startedAt: T0 - HOUR, lastTickAt: tick });
  let st = look(null, { jobs: [], engine: eng(T0), engineAlive: true, now: T0 }).state;
  const watch = (from, to, tick) => {
    const at = [];
    for (let t = from; t <= to; t += 2 * MIN) {
      const r = look(st, { jobs: [], engine: eng(tick), engineAlive: true, now: t });
      st = r.state;
      for (const s of r.sends) at.push([t, s.group, s.body]);
    }
    return at;
  };
  // looked at every 2 minutes: nothing for 30 minutes, then exactly one push
  assert.deepEqual(watch(T0 + 2 * MIN, T0 + 60 * MIN, T0), [[T0 + 32 * MIN, 'engine-stale', 'The week engine has not checked in for over 30 minutes.']]);
  // it ticks again: nothing; then it goes quiet again: one more
  assert.deepEqual(watch(T0 + 62 * MIN, T0 + 120 * MIN, T0 + 61 * MIN).map(x => x[0]), [T0 + 92 * MIN]);
  // the Mac (and the engine) slept: after waking, the engine gets 30 minutes before a push
  const woke = T0 + 4 * HOUR;
  assert.deepEqual(watch(woke, woke + 40 * MIN, T0 + 115 * MIN).map(x => x[0]), [woke + 32 * MIN]);
  // a dead process is told at once, even at the first look; not when it ticked within 30 minutes
  let r = look(null, { jobs: [], engine: eng(T0 - 40 * MIN), engineAlive: false, now: T0 });
  assert.deepEqual(r.sends.map(s => s.body), ['The week engine has not checked in for over 30 minutes; its process is gone.']);
  assert.deepEqual(look(null, { jobs: [], engine: eng(T0 - 10 * MIN), engineAlive: false, now: T0 }).sends, []);
  // the file's time counts as a tick; a file time ahead of the clock does not
  const noTick = { running: true, pid: 4242, startedAt: T0 - 2 * HOUR };
  assert.deepEqual(look(null, { jobs: [], engine: noTick, engineAlive: false, engineMtime: T0 - 5 * MIN, now: T0 }).sends, []);
  assert.equal(look(null, { jobs: [], engine: noTick, engineAlive: false, engineMtime: T0 + 2 * HOUR, now: T0 }).sends.length, 1);
  // held by quiet hours, then the engine checks in again: the old notice is dropped
  r = look(null, { jobs: [], engine: eng(T0 - 40 * MIN), engineAlive: false, now: T0, parts: NIGHT });
  assert.equal(r.state.pending.length, 1);
  r = look(r.state, { jobs: [], engine: eng(T0 + 5000), engineAlive: true, now: T0 + 10000, parts: NIGHT });
  assert.deepEqual(r.state.pending, []);
  assert.deepEqual(look(r.state, { jobs: [], engine: eng(T0 + 5000), engineAlive: true, now: T0 + 20000, parts: MORNING }).sends, []);
});

test('noticeDecide: an engine that looks every 30 minutes is late only 15 minutes after its next look was due; a dead one is told at once', () => {
  const eng = (tick, next) => ({ running: true, pid: 4242, startedAt: T0 - HOUR, lastTickAt: tick, nextLookAt: next });
  const first = (engine, engineAlive = true) => {
    let st = look(null, { jobs: [], engine, engineAlive: true, now: T0 }).state;
    for (let t = T0 + MIN; t <= T0 + 120 * MIN; t += MIN) { const r = look(st, { jobs: [], engine, engineAlive, now: t }); st = r.state; if (r.sends.length) return [(t - T0) / MIN, r.sends[0].group]; }
    return null;
  };
  assert.deepEqual(first(eng(T0, T0 + 30 * MIN)), [46, 'engine-stale'], 'the next look is due at 30 minutes');
  assert.deepEqual(first(eng(T0, iso(T0 + 30 * MIN))), [46, 'engine-stale'], 'the state file writes ISO times');
  assert.deepEqual(first(eng(T0, T0 + 5 * MIN)), [31, 'engine-stale'], 'a shorter beat keeps the 30-minute rule');
  assert.deepEqual(first(eng(T0, T0 - MIN)), [31, 'engine-stale'], 'a next look from before the last one counts for nothing');
  assert.equal(first(eng(T0, T0 + 30 * MIN), false)[0] <= 31, true, 'a dead process gets no extra time');
});

test('noticeDecide: quiet hours hold a notice until they end; off sends and keeps nothing; a push no phone got is tried again after 15 minutes', () => {
  let r = look(null, { jobs: [job('N', 'running')], now: T0, parts: NIGHT });
  r = look(r.state, { jobs: [job('N', 'done', T0 + 5000)], now: T0 + 10000, parts: NIGHT });
  assert.deepEqual(r.sends, []);
  assert.equal(r.reason, 'quiet hours: held until 08:00');
  for (let i = 2; i < 10; i++) { r = look(r.state, { jobs: [job('N', 'done', T0 + 5000)], now: T0 + i * 10000, parts: NIGHT }); assert.deepEqual(r.sends, []); }
  assert.equal(r.state.pending.length, 1, 'held once, not once per look');
  r = look(r.state, { jobs: [job('N', 'done', T0 + 5000)], now: T0 + 100000, parts: MORNING });
  assert.deepEqual(r.sends.map(s => [s.body, s.count]), [['A job is done; the result is under Jobs.', 1]]);
  // the owner's own quiet hours (remote.json "reminders")
  r = look(null, { jobs: [job('Q', 'running')], now: T0, settings: { quiet: [12, 14] } });
  r = look(r.state, { jobs: [job('Q', 'done', T0)], now: T0 + 10000, settings: { quiet: [12, 14] } });
  assert.equal(r.reason, 'quiet hours: held until 14:00');
  // off (no phone, or reminders off): nothing sent, nothing kept; what was seen stays seen
  r = look(null, { jobs: [job('X', 'running')], now: T0 });
  r = look(r.state, { jobs: [job('X', 'done', T0 + 5000)], now: T0 + 10000, off: true });
  assert.deepEqual(r.sends, []);
  assert.equal(r.reason, 'no phone to tell');
  assert.deepEqual(r.state.pending, []);
  assert.deepEqual(look(r.state, { jobs: [job('X', 'done', T0 + 5000)], now: T0 + 20000 }).sends, [], 'on again later: no old news');
  // a push no phone got: tried again after 15 minutes, still one notice
  r = look(null, { jobs: [job('Y', 'running')], now: T0 });
  let d = B.noticeDecide({ jobs: [job('Y', 'done', T0 + 5000)], state: r.state, now: T0 + 10000, parts: DAYTIME });
  assert.equal(d.sends.length, 1);
  const st = B.noticeAfter(d.state, { job: false }, T0 + 10000);
  assert.equal(st.pending.length, 1);
  assert.equal(st.retry_at, T0 + 10000 + 15 * MIN);
  d = B.noticeDecide({ jobs: [job('Y', 'done', T0 + 5000)], state: st, now: T0 + 5 * MIN, parts: DAYTIME });
  assert.deepEqual(d.sends, []);
  assert.equal(d.reason, 'the last push did not arrive: trying again later');
  d = B.noticeDecide({ jobs: [job('Y', 'done', T0 + 5000)], state: d.state, now: T0 + 10000 + 15 * MIN, parts: DAYTIME });
  assert.deepEqual(d.sends.map(s => [s.group, s.count]), [['job', 1]]);
  // a notice held for over 24 hours is dropped
  d = B.noticeDecide({ jobs: [], state: { base: true, pending: [{ kind: 'job', id: 'Z', state: 'done', at: T0 - 25 * HOUR }] }, now: T0, parts: DAYTIME });
  assert.deepEqual(d.sends, []);
  assert.equal(d.reason, 'nothing new');
});

test('timeMs reads ms, seconds and ISO times; engineWhy gives a few fixed words or none', () => {
  assert.equal(B.timeMs(1765000000), 1765000000000);
  assert.equal(B.timeMs(1765000000123), 1765000000123);
  assert.equal(B.timeMs('1765000000'), 1765000000000);
  assert.equal(B.timeMs('2026-11-14T08:00:00.000Z'), Date.UTC(2026, 10, 14, 8));
  for (const bad of [null, undefined, '', 'soon', -5, 0, NaN, Infinity, {}, []]) assert.equal(B.timeMs(bad), 0, String(bad));
  assert.equal(B.engineWhy('Stop switch on'), 'the Stop switch is on');
  assert.equal(B.engineWhy('KILL file'), 'the Stop switch is on');
  assert.equal(B.engineWhy('LOW_RAM'), 'the Mac ran low on memory');
  assert.equal(B.engineWhy('weekly reset'), 'the week reset');
  assert.equal(B.engineWhy('owner process gone'), 'the tab or panel that started it closed');
  assert.equal(B.engineWhy('the panel window closed'), 'the tab or panel that started it closed');
  for (const other of ['', null, 'stopped by hand', 'token=abc']) assert.equal(B.engineWhy(other), '');
});

// ---------------------------------------------------------------- the Bridge: real pushes through push-lib (fake request)
test('the Bridge sends exactly one push each: a job from the Gemini route ends, the week engine stops, its state goes over 30 minutes old', async () => {
  phoneOn(); noEngine(); clearLog(); B.resetQuietLog();
  const clock = { t: T0 };
  let jobs = [{ id: '20261114-115000-fix-login', route: 'claude-work', from: 'gemini', state: 'running', title: 'fix the login secret', started_at: T0 - 10 * MIN, ended_at: 0 }];
  const push = fakePush(201);
  const br = bridge({ jobs: () => jobs, request: push, clock });
  const build = async t => { clock.t = t; assert.equal(await br.pushState(true), true); };
  engine({ mode: 'live', running: true, pid: process.pid, startedAt: T0 - HOUR, lastTickAt: T0 - MIN }, T0 - MIN);
  await build(T0);
  assert.equal(push.calls.length, 0, 'the first look tells nothing');
  // the job ends
  jobs = [{ ...jobs[0], state: 'done', ended_at: T0 + 5000, result: 'Fixed.' }];
  for (let t = T0 + 10000; t <= T0 + 60000; t += 10000) await build(t);
  assert.equal(push.calls.length, 1);
  assert.deepEqual(said(push).map(m => [m.title, m.body]), [['Watchkeeper', 'A job is done; the result is under Jobs.']]);
  // the week engine stops
  engine({ mode: 'live', running: false, pid: process.pid, startedAt: T0 - HOUR, stoppedAt: T0 + 65000, stoppedReason: 'stop switch' }, T0 + 65000);
  for (let t = T0 + 70000; t <= T0 + 120000; t += 10000) await build(t);
  assert.equal(push.calls.length, 2);
  assert.equal(said(push)[1].body, 'The week engine stopped: the Stop switch is on.');
  // it is started again, then falls silent: its state goes over 30 minutes old
  const s2 = T0 + 3 * MIN;
  engine({ mode: 'live', running: true, pid: process.pid, startedAt: s2, lastTickAt: s2 }, s2);
  for (let t = s2; t <= s2 + 45 * MIN; t += MIN) await build(t);
  assert.equal(push.calls.length, 3);
  assert.equal(said(push)[2].body, 'The week engine has not checked in for over 30 minutes.');
  assert.ok(said(push).every(m => /^wk-notice-(job|engine-stop|engine-stale)-\d+$/.test(m.tag)));
  assert.ok(!JSON.stringify(said(push)).includes('login'), 'no job title reaches the lock screen');
  // the log has one line for each push, and the state file was written only when it changed (or once a minute)
  assert.deepEqual(lines().filter(o => o.ev === 'notice').map(o => [o.kind, o.count, o.sent, o.failed]), [['job', 1, 1, 0], ['engine-stop', 1, 1, 0], ['engine-stale', 1, 1, 0]]);
  const st = JSON.parse(fs.readFileSync(NOTICE_FILE, 'utf8'));
  assert.deepEqual(st.pending, []);
  assert.ok(st.ended.includes('20261114-115000-fix-login'));
  assert.equal((fs.statSync(NOTICE_FILE).mode & 0o777).toString(8), '600');
});

test('the Bridge: no phone subscribed, or reminders off: nothing is sent and nothing waits; a phone that subscribes later gets no old news', async () => {
  phoneOff(); noEngine(); clearLog(); B.resetQuietLog();
  const clock = { t: T0 };
  let jobs = [{ id: 'J-20261114-1150-ab12', state: 'running', started_at: T0 - MIN, ended_at: 0 }];
  const push = fakePush(201);
  const br = bridge({ jobs: () => jobs, request: push, clock });
  const build = async t => { clock.t = t; await br.pushState(true); };
  await build(T0);
  jobs = [{ ...jobs[0], state: 'failed', ended_at: T0 + 5000 }];
  engine({ running: false, startedAt: T0 - HOUR, stoppedAt: T0 + 5000, stoppedReason: 'owner process gone' }, T0 + 5000);
  for (let t = T0 + 10000; t <= T0 + 2 * MIN; t += 10000) await build(t);
  assert.equal(push.calls.length, 0);
  let st = JSON.parse(fs.readFileSync(NOTICE_FILE, 'utf8'));
  assert.deepEqual(st.pending, []);
  assert.ok(st.ended.includes('J-20261114-1150-ab12'));
  assert.equal(lines().filter(o => o.ev === 'notice').length, 0);
  // a phone subscribes: the old ends stay old
  phoneOn({ keepNotice: true });
  for (let t = T0 + 3 * MIN; t <= T0 + 4 * MIN; t += 10000) await build(t);
  assert.equal(push.calls.length, 0);
  // reminders off in remote.json: a new end is seen, nothing is sent
  setRemote({ reminders: { on: false } });
  try {
    jobs = [...jobs, { id: 'J-20261114-1205-cd34', state: 'running', started_at: T0 + 4 * MIN, ended_at: 0 }];
    await build(T0 + 5 * MIN);
    jobs = jobs.map(j => (j.id === 'J-20261114-1205-cd34' ? { ...j, state: 'waiting', ended_at: T0 + 5 * MIN + 5000 } : j));
    for (let t = T0 + 5 * MIN + 10000; t <= T0 + 6 * MIN; t += 10000) await build(t);
    assert.equal(push.calls.length, 0);
    st = JSON.parse(fs.readFileSync(NOTICE_FILE, 'utf8'));
    assert.deepEqual(st.pending, []);
    assert.ok(st.ended.includes('J-20261114-1205-cd34'));
  } finally { setRemote(); }
});

test('the Bridge: a push no phone got is tried again after 15 minutes and then sent once', async () => {
  phoneOn(); noEngine(); clearLog(); B.resetQuietLog();
  const clock = { t: T0 };
  let jobs = [{ id: '20261114-115500-w-3', route: 'claude-work', from: 'engine', order: 'W-3', state: 'running', started_at: T0 - MIN, ended_at: 0 }];
  const down = fakePush(500), up = fakePush(201);
  let request = down;
  const br = new B.Bridge({ send: () => true, freeMbFn: () => 4000, pushRequest: (...a) => request(...a), now: () => clock.t, collect: async () => ({ jobs: jobs.map(j => ({ ...j })) }) });
  const build = async t => { clock.t = t; await br.pushState(true); };
  await build(T0);
  jobs = [{ ...jobs[0], state: 'failed', ended_at: T0 + 5000 }];
  for (let t = T0 + 10000; t <= T0 + 10 * MIN; t += 10000) await build(t);
  assert.equal(down.calls.length, 1, 'one try, then the 15-minute wait');
  request = up;
  for (let t = T0 + 10 * MIN + 10000; t <= T0 + 30 * MIN; t += 10000) await build(t);
  assert.equal(up.calls.length, 1);
  assert.equal(said(up)[0].body, 'A job failed; the reason is under Jobs.');
  assert.deepEqual(lines().filter(o => o.ev === 'notice').map(o => [o.kind, o.sent, o.failed]), [['job', 0, 1], ['job', 1, 0]]);
});

// Review R5, should-fix 2: every try wrote a "notice" line. With the push service down that was 4 lines an hour for up to
// 24 hours, for each kind of notice: up to 96 lines a day against "fewer than 50 lines a day".
test('the Bridge: pushes that fail for a day write the first failed try and one line when the notice is given up, not a line for each try; a push that arrives says how many tries were held', async () => {
  phoneOn(); noEngine(); clearLog(); B.resetQuietLog();
  const clock = { t: T0 };
  const run = (n, t) => ({ id: `20261114-1155${n}0-w-${n}`, route: 'claude-work', from: 'engine', order: `W-${n}`, state: 'running', started_at: t, ended_at: 0 });
  const end = (n, state, t) => { jobs = jobs.map(j => (j.order === `W-${n}` ? { ...j, state, ended_at: t } : j)); };
  let jobs = [run(1, T0 - MIN)];
  const down = fakePush(500), up = fakePush(201);
  let request = down;
  const br = new B.Bridge({ send: () => true, freeMbFn: () => 4000, pushRequest: (...a) => request(...a), now: () => clock.t, collect: async () => ({ jobs: jobs.map(j => ({ ...j })) }) });
  const build = async t => { clock.t = t; await br.pushState(true); };
  const span = async (from, to) => { for (let t = from; t <= to; t += MIN) await build(t); };
  const notices = () => lines().filter(o => o.ev.startsWith('notice')).map(o => [o.ev, o.kind, o.sent, o.failed, o.held]);
  try {
    // 1. a job ends and the push service is down for more than a day: a try every 15 minutes outside quiet hours, until
    //    the news is 24 hours old
    await build(T0);
    end(1, 'done', T0 + 5000);
    await span(T0 + MIN, T0 + 25 * HOUR);
    const tries = down.calls.length;
    assert.ok(tries > 40, `${tries} tries in 24 hours`);
    assert.deepEqual(notices(), [['notice', 'job', 0, 1, undefined], ['notice-dropped', 'job', undefined, undefined, tries - 1]],
      'two lines for the day: the first failed try, and the notice given up with the tries held');
    assert.deepEqual(JSON.parse(fs.readFileSync(NOTICE_FILE, 'utf8')).pending, []);
    await span(T0 + 25 * HOUR + MIN, T0 + 26 * HOUR);
    assert.equal(down.calls.length, tries, 'given up: no more tries');
    assert.equal(notices().length, 2, 'and "dropped" is said once');
    // 2. a second job fails while the service is still down; an hour later the service is back
    clearLog();
    const t1 = T0 + 26 * HOUR;
    jobs = [...jobs, run(2, t1)];
    await build(t1 + MIN);
    end(2, 'failed', t1 + MIN + 5000);
    await span(t1 + 2 * MIN, t1 + HOUR);
    const failed = down.calls.length - tries;
    assert.equal(failed, 4, 'tries at minutes 2, 17, 32 and 47');
    assert.deepEqual(notices(), [['notice', 'job', 0, 1, undefined]], 'the first of them is in the log');
    request = up;
    await span(t1 + HOUR + MIN, t1 + 2 * HOUR);
    assert.deepEqual(said(up).map(m => m.body), ['A job failed; the reason is under Jobs.']);
    assert.deepEqual(notices(), [['notice', 'job', 0, 1, undefined], ['notice', 'job', 1, 0, 3]], 'the push that arrived, with the 3 tries held');
    // 3. a third job is stopped while the service is down again. A second phone subscribes and leaves: a try that fails in
    //    a new way is written; the tries that fail like one the log already has are held. Then the owner turns the
    //    reminders off.
    clearLog(); request = down;
    const t2 = t1 + 2 * HOUR;
    jobs = [...jobs, run(3, t2)];
    await build(t2 + MIN);
    end(3, 'stopped', t2 + MIN + 5000);
    await span(t2 + 2 * MIN, t2 + 20 * MIN);    // tries at minutes 2 and 17, to one phone
    const second = makePhone();
    assert.equal(PL.addSubscription(second.sub).ok, true);
    await span(t2 + 21 * MIN, t2 + 50 * MIN);   // tries at minutes 32 and 47, to two phones
    PL.removeSubscription(second.sub.endpoint);
    await span(t2 + 51 * MIN, t2 + 80 * MIN);   // tries at minutes 62 and 77, to one phone again
    assert.equal(down.calls.length - tries - failed, 8, 'six tries: 1 + 1 + 2 + 2 + 1 + 1 requests');
    assert.deepEqual(notices(), [['notice', 'job', 0, 1, undefined], ['notice', 'job', 0, 2, 1]], 'two lines for the six tries');
    setRemote({ reminders: { on: false } });
    await span(t2 + 81 * MIN, t2 + 100 * MIN);
    setRemote();
    await span(t2 + 101 * MIN, t2 + 130 * MIN);
    assert.deepEqual(notices(), [['notice', 'job', 0, 1, undefined], ['notice', 'job', 0, 2, 1], ['notice-dropped', 'job', undefined, undefined, 3]],
      'given up when the reminders went off: one line');
    assert.equal(down.calls.length - tries - failed, 8, 'reminders on again: no old news');
    assert.equal(up.calls.length, 1);
  } finally { setRemote(); }
});

// ---------------------------------------------------------------- the phone data carries wk-claude's jobs (the real panel collect)
test('the phone data carries the jobs from the Gemini route and the week engine, with state, project, order and result', async () => {
  const CW = path.join(WK, 'claude-work'), PROJ = path.join(HOME, 'Projects', 'shop');
  fs.mkdirSync(PROJ, { recursive: true });
  const mk = (id, meta, files) => {
    const dir = path.join(CW, id); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ id, project: '~/Projects/shop', project_real: PROJ, ...meta }));
    for (const [n, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), text);
  };
  mk('20261114-110000-fix-login', { status: 'done', from: 'gemini', created_at: iso(T0 - HOUR), finished_at: iso(T0 - 50 * MIN), cost_usd: 0.31, calls: [{ turns: 5 }], model: 'claude-fable-5-1' },
    { 'brief.md': 'Goal: fix the login button colour\n', 'result.md': `Fixed the colour in ${PROJ}/css/site.css. Tests pass.` });
  mk('20261114-113000-w-12', { status: 'running', from: 'engine', order: 'W-12', kind: 'task', created_at: iso(T0 - 30 * MIN), runner_pid: process.pid, steps: 2, last_step: 'Reading the tests' },
    { 'brief.md': 'Goal: tidy the footer\n' });
  try {
    const m = await B.buildModel(L.readRemote(), T0, { freeMbFn: () => 4000 });
    const by = Object.fromEntries(m.jobs.map(j => [j.id, j]));
    const g = by['20261114-110000-fix-login'], e = by['20261114-113000-w-12'];
    assert.ok(g && e, 'both jobs are in the phone data');
    assert.deepEqual([g.route, g.from, g.state, g.project, g.title, g.turns, g.cost_usd], ['claude-work', 'gemini', 'done', 'shop', 'fix the login button colour', 5, 0.31]);
    assert.equal(g.result, 'Fixed the colour in ~/Projects/shop/css/site.css. Tests pass.', 'the home folder is shortened, as everywhere on the phone');
    assert.deepEqual([e.route, e.from, e.state, e.project, e.order, e.kind], ['claude-work', 'engine', 'running', 'shop', 'W-12', 'task']);
    assert.equal(e.last_text, 'From the week engine, order W-12: Working, 2 steps; now: Reading the tests.');
    assert.ok(!JSON.stringify(m.jobs).includes(HOME));
  } finally { fs.rmSync(CW, { recursive: true, force: true }); }
});

// Review R5, must-fix 2. wk-claude sets the status "testing" while an order's done-test runs (P2-305 R2). The panel's reader
// did not know the word and called the job failed: the phone got "A job failed" while the test ran, and nothing when the job
// then ended well. Here: the panel's own collect (no fake), the real noticeDecide, a fake push service.
test('the Bridge: an engine job whose done-test runs sends nothing; when the job ends, exactly one push says it is done', async () => {
  phoneOn(); noEngine(); clearLog(); B.resetQuietLog();
  const CW = path.join(WK, 'claude-work'), PROJ = path.join(HOME, 'Projects', 'shop'), id = '20261114-115000-o7', dir = path.join(CW, id);
  fs.mkdirSync(PROJ, { recursive: true }); fs.mkdirSync(dir, { recursive: true });
  const meta = o => fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
    id, from: 'engine', order: 'o7', kind: 'task', project: '~/Projects/shop', project_real: PROJ, created_at: iso(T0 - 10 * MIN),
    started_at: iso(T0 - 10 * MIN), runner_pid: process.pid, doneTest: { cmd: 'npm test', code: null }, ...o }));
  fs.writeFileSync(path.join(dir, 'brief.md'), 'Goal: tidy the footer\n');
  const clock = { t: T0 }, push = fakePush(201);
  const br = new B.Bridge({ send: () => true, freeMbFn: () => 4000, pushRequest: push, now: () => clock.t });
  const build = async t => { clock.t = t; assert.equal(await br.pushState(true), true); };
  const phoneJob = async t => (await B.buildModel(L.readRemote(), t, { freeMbFn: () => 4000 })).jobs.find(j => j.id === id);
  try {
    meta({ status: 'running', steps: 3 });
    await build(T0);
    // Claude has answered; the done-test runs for 3 minutes
    fs.writeFileSync(path.join(dir, 'result.md'), 'Tidied the footer.\n');
    meta({ status: 'testing', steps: 9 });
    for (let t = T0 + 10000; t <= T0 + 3 * MIN; t += MIN) await build(t);
    const j = await phoneJob(T0 + 3 * MIN);
    assert.deepEqual([j.state, j.last_text], ['running', 'From the week engine, order o7: Claude has answered; the done-test runs now.']);
    assert.equal(push.calls.length, 0, 'a job that is being tested has not ended: no push');
    // the test passes and the job ends
    meta({ status: 'done', steps: 9, runner_pid: null, finished_at: iso(T0 + 3 * MIN + 5000), doneTest: { cmd: 'npm test', code: 0 } });
    for (let t = T0 + 3 * MIN + 10000; t <= T0 + 5 * MIN; t += MIN) await build(t);
    assert.deepEqual(said(push).map(m => m.body), ['A job is done; the result is under Jobs.'], 'one push, and it says done');
    assert.deepEqual(lines().filter(o => o.ev === 'notice').map(o => [o.kind, o.count, o.sent]), [['job', 1, 1]]);
  } finally { fs.rmSync(CW, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- the log: on change only
test('quietLog: the same line is written once; a change in what the model has waits out 10 minutes and says how many were held; an error is news again after 10 minutes without it, a different error at once', () => {
  clearLog(); B.resetQuietLog();
  const at = m => T0 + m * MIN;
  assert.equal(B.quietLog({ ev: 'model-hidden', count: 0 }, at(0)), false, 'nothing hidden is the normal state');
  assert.equal(B.quietLog({ ev: 'model-hidden', count: 2 }, at(0)), true);
  for (let i = 1; i <= 20; i++) assert.equal(B.quietLog({ ev: 'model-hidden', count: 2 }, at(i / 6)), false);
  assert.equal(B.quietLog({ ev: 'model-hidden', count: 3 }, at(5)), false, 'a change within 10 minutes of the last line waits');
  assert.equal(B.quietLog({ ev: 'model-hidden', count: 3 }, at(10)), true);
  let ls = lines();
  assert.deepEqual(ls.map(o => [o.ev, o.count, o.held]), [['model-hidden', 2, undefined], ['model-hidden', 3, 21]]);
  assert.equal(ls[1].at, iso(at(10)), 'the line has the time it was written');
  // an error: once; again only after 10 minutes without it
  clearLog();
  assert.equal(B.quietLog({ ev: 'push-error', why: 'disk full' }, at(20)), true);
  assert.equal(B.quietLog({ ev: 'push-error', why: 'disk full' }, at(21)), false);
  B.quietOk('push-error', at(22));
  assert.equal(B.quietLog({ ev: 'push-error', why: 'disk full' }, at(25)), false, 'only 3 minutes without it');
  B.quietOk('push-error', at(26));
  B.quietOk('push-error', at(30));
  assert.equal(B.quietLog({ ev: 'push-error', why: 'disk full' }, at(36)), true, '10 minutes without it: news again');
  // Review R5, should-fix 1: the next three expectations were false, true and ['no space', 1]. A different error within 10
  // minutes of the last line waited, and was written only if it came again after them: one that came once was never
  // written. A different error is news, so it is written at once; the same error 10 minutes on is held, because nothing
  // said the build worked in between (it goes on).
  assert.equal(B.quietLog({ ev: 'push-error', why: 'no space' }, at(37)), true, 'a different error is written at once');
  assert.equal(B.quietLog({ ev: 'push-error', why: 'no space' }, at(47)), false, 'the same error goes on');
  ls = lines();
  assert.deepEqual(ls.map(o => [o.why, o.held]), [['disk full', undefined], ['disk full', 2], ['no space', undefined]]);
  // lines that say what happened (commands, keys, notices) are always written
  clearLog();
  for (let i = 0; i < 3; i++) assert.equal(B.quietLog({ ev: 'done', id: 'x', kind: 'ping', ok: true }, at(50)), true);
  assert.equal(lines().length, 3);
  // a clock set back (before the last model-hidden line, at minute 10) writes rather than holds a change
  assert.equal(B.quietLog({ ev: 'model-hidden', count: 4 }, at(5)), true);
});

// Review R5, should-fix 1: the reviewer's probe. Push-error "B" a minute after "A" was held, and since it did not come again
// it was never written.
test('quietLog: a different error is written at once, also one that comes only once; the same line is not written twice in 10 minutes; a flood of changing lines stops at 3 of a kind in 10 minutes', () => {
  clearLog(); B.resetQuietLog();
  const at = m => T0 + m * MIN;
  const err = (why, m) => B.quietLog({ ev: 'push-error', why }, at(m));
  assert.equal(err('A', 0), true);
  assert.equal(err('B', 1), true, 'a new error is not held');
  assert.deepEqual(lines().map(o => [o.why, o.at]), [['A', iso(at(0))], ['B', iso(at(1))]], 'both are in the log, each at its own time');
  assert.equal(err('A', 2), false, 'A is in the log already, 2 minutes back');
  assert.equal(err('B', 3), false, 'B goes on');
  assert.equal(err('C', 4), true, 'the third line of its kind in 10 minutes');
  assert.equal(err('D', 5), false, 'a fourth would be a flood: held and counted');
  assert.equal(err('E', 6), false);
  assert.equal(err('D', 10), true, 'the line for A is 10 minutes old: there is room for one more');
  assert.equal(err('E', 10.5), false);
  assert.equal(err('E', 11), true);
  const ls = lines();
  assert.deepEqual(ls.map(o => [o.why, o.held]), [['A', undefined], ['B', undefined], ['C', 2], ['D', 2], ['E', 1]]);
  for (const o of ls) {
    const t = Date.parse(o.at), near = ls.filter(x => Date.parse(x.at) <= t && t - Date.parse(x.at) < 10 * MIN);
    assert.ok(near.length <= 3, `${near.length} lines in the 10 minutes up to ${o.at}`);
  }
  // the other kinds that report a failing check do the same
  clearLog();
  for (const ev of ['remind-error', 'notice-error', 'link-error']) {
    assert.equal(B.quietLog({ ev, why: 'A' }, at(20)), true);
    assert.equal(B.quietLog({ ev, why: 'A' }, at(21)), false);
    assert.equal(B.quietLog({ ev, why: 'B' }, at(22)), true, `${ev}: a different error at once`);
    assert.equal(B.quietLog({ ev, why: 'B' }, at(40)), false, `${ev}: the same error goes on, however long`);
  }
  assert.equal(lines().length, 6);
});

// Review R5, should-fix 1: nothing calls quietOk for these kinds, so a line that repeated unchanged was written once and then
// held for the whole run, and its count was written only with a later, different line.
test('quietLog: a failed command, an unreadable line or a refused key that keeps coming is written again every 10 minutes with its count, not once for the whole run; a refused key is held per reason', () => {
  clearLog(); B.resetQuietLog();
  const at = m => T0 + m * MIN;
  // the same failing command every 10 seconds for 25 minutes
  const wrote = [];
  for (let s = 0; s <= 25 * 60; s += 10) if (B.quietLog({ ev: 'cmd-error', why: 'boom' }, T0 + s * 1000)) wrote.push(s / 60);
  assert.deepEqual(wrote, [0, 10, 20], 'one line every 10 minutes');
  assert.deepEqual(lines().map(o => [o.ev, o.why, o.held]), [['cmd-error', 'boom', undefined], ['cmd-error', 'boom', 59], ['cmd-error', 'boom', 59]]);
  // lines that carry nothing but their name, or only a size
  clearLog();
  for (const ev of ['line-not-json', 'line-not-object', 'line-dropped', 'send-too-large', 'unknown-line']) {
    const more = ev === 'line-dropped' ? { bytes: 70000 } : ev === 'send-too-large' ? { t: 'state', bytes: 70000 } : ev === 'unknown-line' ? { t: 'zzz' } : {};
    assert.equal(B.quietLog({ ev, ...more }, at(30)), true, ev);
    assert.equal(B.quietLog({ ev, ...more, ...(more.bytes ? { bytes: 90000 } : {}) }, at(31)), false, `${ev}: the same line a minute on (a size does not make it new)`);
    assert.equal(B.quietLog({ ev, ...more }, at(40)), true, `${ev}: again after 10 minutes`);
  }
  assert.deepEqual(lines().map(o => [o.ev, o.held]), ['line-not-json', 'line-not-object', 'line-dropped', 'send-too-large', 'unknown-line'].flatMap(ev => [[ev, undefined], [ev, 1]]));
  // a refused key: each reason at most once in 10 minutes
  clearLog();
  const key = (why, m) => B.quietLog({ ev: 'key-refused', why }, at(m));
  assert.equal(key('bad id', 50), true);
  assert.equal(key('bad id', 51), false);
  assert.equal(key('not an ES256 key', 52), true, 'the other reason is written at once');
  assert.equal(key('bad id', 53), false);
  assert.equal(key('not an ES256 key', 54), false);
  assert.equal(key('bad id', 60), true, '10 minutes after its last line');
  assert.equal(key('not an ES256 key', 61), false, 'this reason has a line 9 minutes back');
  assert.equal(key('not an ES256 key', 62), true);
  assert.deepEqual(lines().map(o => [o.why, o.held]), [['bad id', undefined], ['not an ES256 key', 1], ['bad id', 2], ['not an ES256 key', 1]]);
});

test('the Bridge: a phone that sends a bad key again and again writes one line for each reason, and a line it does not know one line', () => {
  clearLog(); B.resetQuietLog();
  const br = bridge({ jobs: () => [], clock: { t: T0 } });
  for (let i = 0; i < 5; i++) br.onLine({ t: 'key', key: { id: 'short' } });
  for (let i = 0; i < 5; i++) br.onLine({ t: 'key', key: { id: 'a'.repeat(20), spki: 'not a key', alg: -7 } });
  for (let i = 0; i < 5; i++) br.onLine({ t: 'key', key: { id: 'short' } });
  for (let i = 0; i < 5; i++) br.onLine({ t: 'what-is-this' });
  assert.deepEqual(lines().map(o => [o.ev, o.why || o.t, o.held]), [['key-refused', 'bad id', undefined], ['key-refused', 'not an ES256 key', 4], ['unknown-line', 'what-is-this', undefined]]);
});

// What the rules promise, over many made-up runs with a clock that only moves on: a line the log does not have in its last
// 10 minutes is written at once while there is room (3 of a kind in 10 minutes); the same line is never written twice in
// 10 minutes; and every line sent is a line in the log or is counted in a later line's "held".
test('quietLog: over 400 made-up runs a new line is written at once, no line is written twice in 10 minutes, no kind writes more than 3 lines in 10 minutes, and every line is written or counted', () => {
  let seed = 20261207;
  const rnd = n => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
  const KINDS = [['push-error', 'signal'], ['cmd-error', 'event'], ['key-refused', 'event'], ['model-hidden', 'state']];
  const STEPS = [10000, 10000, 30000, MIN, 3 * MIN, 11 * MIN];
  const line = (ev, v) => (ev === 'model-hidden' ? { ev, count: v + 1 } : { ev, why: `reason ${v}` });
  let sentAll = 0, atOnce = 0;
  for (let run = 0; run < 400; run++) {
    clearLog(); B.resetQuietLog();
    let t = T0;
    const sent = [];   // { ev, sort, v, t, wrote }
    for (let i = 0; i < 80; i++) {
      t += STEPS[rnd(STEPS.length)];
      if (rnd(6) === 0) { B.quietOk('push-error', t); continue; }
      const [ev, sort] = KINDS[rnd(KINDS.length)], v = rnd(5);
      sent.push({ ev, sort, v, t, wrote: B.quietLog(line(ev, v), t) });
    }
    for (const [ev, sort] of KINDS) {
      const mine = sent.filter(x => x.ev === ev), done = mine.filter(x => x.wrote);
      for (const x of mine) {
        const near = done.filter(w => w.t < x.t && x.t - w.t < 10 * MIN), last = done.filter(w => w.t < x.t).pop();
        if (x.wrote) {
          assert.ok(!near.some(w => w.v === x.v), `run ${run}: ${ev} wrote the same line twice in 10 minutes`);
          assert.ok(near.length < (sort === 'state' ? 1 : 3), `run ${run}: ${ev} wrote ${near.length + 1} lines in 10 minutes`);
        } else if (sort !== 'state' && !near.some(w => w.v === x.v) && near.length < 3 && !(sort === 'signal' && last && last.v === x.v)) {
          assert.fail(`run ${run}: ${ev} held a line that was new (value ${x.v} at +${(x.t - T0) / 1000} s)`);
        }
        if (x.wrote && sort !== 'state' && last && last.v !== x.v && x.t - last.t < 10 * MIN) atOnce++;
      }
      // the lines held after the last one written are counted in the next line: a new one, an hour on
      assert.equal(B.quietLog(line(ev, 9), t + HOUR), true, `run ${run}: ${ev}: a new line an hour on is written`);
      const logged = lines().filter(o => o.ev === ev);
      assert.equal(logged.length, done.length + 1, `run ${run}: ${ev}: the log has the lines quietLog said it wrote`);
      assert.equal(done.length + logged.reduce((n, o) => n + (o.held || 0), 0), mine.length, `run ${run}: ${ev}: written plus held is all that was sent`);
      sentAll += mine.length;
    }
  }
  assert.ok(sentAll > 20000 && atOnce > 2000, `${sentAll} lines sent, ${atOnce} of them a different line written inside 10 minutes of the last`);
});

// Review R5, must-fix 1: this test used to pin that a drop for the same reason, after the log had said "up", was held ("a
// link that flaps writes nothing") and that the "up" after it was held too. That left the log on "link-open" while the link
// was down, for hours. A drop after "up" is news: the two expectations at minutes 291 and 292 are now true, and the list
// at the end has their lines.
test('quietLog: the retries of a link that stays down are held; a drop after the link came up is always written; the link says it is up once, after a minute', () => {
  clearLog(); B.resetQuietLog();
  const at = m => T0 + m * MIN;
  assert.equal(B.quietLog({ ev: 'link-open' }, at(0)), false, 'a link counts as up after a minute');
  assert.equal(B.quietLog({ ev: 'link-up', up_s: 60 }, at(1)), true);
  assert.equal(B.quietLog({ ev: 'link-up', up_s: 61 }, at(1)), false);
  const why = 'the link ended (exit 255)', why1 = 'the link ended (exit 1)';
  assert.equal(B.quietLog({ ev: 'link-closed', why, up_s: 7200 }, at(120)), true);
  for (let i = 1; i <= 30; i++) {   // the retries fail the same way
    assert.equal(B.quietLog({ ev: 'link-open' }, at(120 + i * 5)), false);
    assert.equal(B.quietLog({ ev: 'link-closed', why, up_s: 1 }, at(120 + i * 5)), false);
  }
  assert.equal(B.quietLog({ ev: 'link-closed', why: why1, up_s: 2 }, at(280)), true, 'a new reason is written');
  assert.equal(B.quietLog({ ev: 'link-up', up_s: 60 }, at(290)), true);
  assert.equal(B.quietLog({ ev: 'link-closed', why: why1, up_s: 30 }, at(291)), true, 'the log said up: this drop is news, also for the same reason');
  assert.equal(B.quietLog({ ev: 'link-up', up_s: 60 }, at(292)), true, 'the link is back, and the log says so');
  assert.equal(B.quietLog({ ev: 'link-closed', why: why1, up_s: 900 }, at(310)), true);
  assert.equal(B.quietLog({ ev: 'link-up', up_s: 60 }, at(320)), true);
  // down again; two retries are held; then a link that held 10 minutes without saying it was up (the Mac slept through
  // the minute mark) drops for the same reason: news
  assert.equal(B.quietLog({ ev: 'link-closed', why: why1, up_s: 120 }, at(330)), true);
  for (const m of [331, 332]) assert.equal(B.quietLog({ ev: 'link-closed', why: why1, up_s: 1 }, at(m)), false);
  assert.equal(B.quietLog({ ev: 'link-closed', why: why1, up_s: 900 }, at(350)), true, 'a link that held 10 minutes: its drop is news');
  assert.deepEqual(lines().map(o => [o.ev, o.why, o.held]), [
    ['link-open', undefined, undefined], ['link-closed', why, undefined], ['link-closed', why1, 30],
    ['link-open', undefined, undefined], ['link-closed', why1, undefined], ['link-open', undefined, undefined],
    ['link-closed', why1, undefined], ['link-open', undefined, undefined], ['link-closed', why1, undefined], ['link-closed', why1, 2]]);
});

// Review R5, must-fix 1, the reviewer's probe: the log ended on {"ev":"link-open","up_s":60} with the link down for 3 hours.
test('quietLog: a link that was up 5 minutes and then drops for the same reason as before: the drop is written, so the log does not end on "up" while the link is down', () => {
  clearLog(); B.resetQuietLog();
  const why = 'the link ended (exit 255)';
  const at = s => T0 + s * 1000;
  // what run() writes: "link-open" at each connect, "link-up" once a link has stayed up a minute, "link-closed" at its end
  B.quietLog({ ev: 'link-open' }, at(0));
  assert.equal(B.quietLog({ ev: 'link-closed', why, up_s: 30 }, at(30)), true, 'the first drop, after 30 s');
  B.quietLog({ ev: 'link-open' }, at(35));
  assert.equal(B.quietLog({ ev: 'link-up', up_s: 60 }, at(95)), true);
  assert.equal(B.quietLog({ ev: 'link-closed', why, up_s: 300 }, at(335)), true, 'up for 5 minutes, then the same reason again: a real drop');
  let t = 335;
  for (let i = 0; i < 100; i++) {   // 100 retries over 3 hours fail the same way
    t += 108;
    B.quietLog({ ev: 'link-open' }, at(t));
    assert.equal(B.quietLog({ ev: 'link-closed', why, up_s: 0 }, at(t)), false);
  }
  let ls = lines();
  assert.deepEqual(ls.map(o => [o.ev, o.up_s, o.held]), [['link-closed', 30, undefined], ['link-open', 60, undefined], ['link-closed', 300, undefined]]);
  assert.equal(ls[ls.length - 1].ev, 'link-closed', 'the last link line says what the link does: it is down');
  // the link comes back: one line, with the 100 failed retries in one number
  B.quietLog({ ev: 'link-open' }, at(t + 300));
  assert.equal(B.quietLog({ ev: 'link-up', up_s: 60 }, at(t + 360)), true);
  ls = lines();
  assert.deepEqual([ls.length, ls[3].ev, ls[3].held], [4, 'link-open', 100]);
});

// Every order of up to 4 links (2 reasons x 3 lengths: under the minute mark, 5 minutes, 15 minutes), written as run() writes
// them: the last link line in the log always agrees with the link, and no drop is lost (each is a line or is counted in a
// later line's "held").
test('quietLog: after every drop the last link line says closed, after every "up" it says open, and every drop is a line or is counted', () => {
  const links = [];
  for (const why of ['the link ended (exit 255)', 'the link ended (exit 1)']) for (const up_s of [5, 300, 900]) links.push({ why, up_s });
  const runs = [[]];
  for (let n = 0; n < 4; n++) for (const r of runs.filter(x => x.length === n)) for (const l of links) runs.push([...r, l]);
  let checked = 0;
  for (const run of runs) {
    if (!run.length) continue;
    clearLog(); B.resetQuietLog();
    const wrote = [], name = run.map(l => `${/\d+/.exec(l.why)[0]}/${l.up_s}s`).join(' ');
    let t = T0;
    for (const l of run) {
      B.quietLog({ ev: 'link-open' }, t);
      if (l.up_s >= 60) {
        if (B.quietLog({ ev: 'link-up', up_s: 60 }, t + MIN)) wrote.push('link-open');
        assert.equal(wrote[wrote.length - 1], 'link-open', `the link is up, the log must say open (${name})`);
      }
      t += l.up_s * 1000;
      if (B.quietLog({ ev: 'link-closed', why: l.why, up_s: l.up_s }, t)) wrote.push('link-closed');
      assert.equal(wrote[wrote.length - 1], 'link-closed', `the link is down, the log must say closed (${name})`);
      t += 5000;
    }
    assert.equal(B.quietLog({ ev: 'link-closed', why: 'the run ends', up_s: 1 }, t), true);   // a new reason: written, with what was held
    const ls = lines();
    assert.deepEqual(ls.map(o => o.ev), [...wrote, 'link-closed'], `the file holds what quietLog said it wrote (${name})`);
    const drops = ls.filter(o => o.ev === 'link-closed').length + ls.reduce((a, o) => a + (o.held || 0), 0);
    assert.equal(drops, run.length + 1, `every drop is a line or is counted (${name})`);
    checked++;
  }
  assert.equal(checked, 6 + 36 + 216 + 1296);
});

// ---------------------------------------------------------------- a simulated day
test('a simulated day writes fewer than 50 lines; the old log wrote one line on every model build', async () => {
  phoneOn(); noEngine(); clearLog(); B.resetQuietLog();
  const DAY0 = new Date(2026, 10, 15, 0, 0, 0).getTime();
  const at = h => DAY0 + Math.round(h * HOUR);
  const clock = { t: DAY0 };
  const secret = 'key sk-ant-' + 'a'.repeat(30);
  const BIG = new Array(800000).fill(7);   // over 1.5 MB as JSON: the ledger detail is cut
  let builds = 0;
  const collect = async (cfg, now) => {
    builds++;
    const h = (now - DAY0) / HOUR;
    if (h >= 15 && h < 16) throw new Error('the panel data could not be read');
    const jobs = [];
    // a wk-job runs from 02:30 to 03:00 while the link is down; its turn ends well (inside quiet hours)
    if (h >= 2.5) jobs.push({ id: 'J-20261115-0230-a1b2', state: h < 3 ? 'running' : 'waiting', title: 'Fix the footer', started_at: at(2.5), ended_at: h < 3 ? 0 : at(3) });
    // a Claude job from the Gemini route runs from 13:00 to 14:00
    if (h >= 13) jobs.push({ id: '20261115-130000-fix-login', route: 'claude-work', from: 'gemini', state: h < 14 ? 'running' : 'done', title: 'fix the login', started_at: at(13), ended_at: h < 14 ? 0 : at(14) });
    return {
      jobs,
      notes: h >= 10 ? [secret, secret] : [secret],          // what the scan hides changes once, at 10:00
      ledger: { top: h >= 12 && h < 12 + 5 / 60 ? BIG : [], wakeups: [] },   // too big for five minutes at noon
      clock: now,                                           // the model changes on every build, as the real one does
    };
  };
  const push = fakePush(201);
  const br = bridge({ request: push, clock, collect });
  // the engine: runs from 00:00 and ticks every 15 minutes; the Stop switch stops it at 18:00; started again at 18:30,
  // it ticks until 19:00 and then hangs (its process is still there)
  const engineAt = t => {
    const h = (t - DAY0) / HOUR, q = Math.floor((t - DAY0) / (15 * MIN)) * 15 * MIN + DAY0;
    if (h < 18) return { mode: 'live', running: true, pid: process.pid, startedAt: DAY0, lastTickAt: q };
    if (h < 18.5) return { mode: 'live', running: false, pid: process.pid, startedAt: DAY0, stoppedAt: at(18), stoppedReason: 'stop switch' };
    return { mode: 'live', running: true, pid: process.pid, startedAt: at(18.5), lastTickAt: Math.min(q, at(19)) };
  };
  let lastEngine = '';
  const down = (t) => t >= at(2) && t < at(6);   // the server is away from 02:00 to 06:00
  for (let t = DAY0; t < DAY0 + 24 * HOUR; t += 10000) {
    clock.t = t;
    const e = engineAt(t), ej = JSON.stringify(e);
    if (ej !== lastEngine) { engine(e, Math.min(t, B.timeMs(e.lastTickAt) || t)); lastEngine = ej; }
    // what run() writes for the link: open at 00:00, up a minute later; a drop at 02:00 after two hours; retries every
    // 5 minutes fail the same way until 06:00; then the link holds
    if (t === DAY0 || t === at(6)) B.quietLog({ ev: 'link-open' }, t);
    if (t === DAY0 + MIN || t === at(6) + MIN) B.quietLog({ ev: 'link-up', up_s: 60 }, t);
    if (t === at(2)) B.quietLog({ ev: 'link-closed', why: 'the link ended (exit 255)', up_s: 7200 }, t);
    if (down(t) && t > at(2) && (t - at(2)) % (5 * MIN) === 0) { B.quietLog({ ev: 'link-open' }, t); B.quietLog({ ev: 'link-closed', why: 'the link ended (exit 255)', up_s: 1 }, t); }
    if (!down(t)) await br.tick();   // the bridge runs only while the link is up
  }
  const ls = lines();
  const kinds = ls.reduce((a, o) => ({ ...a, [o.ev]: (a[o.ev] || 0) + 1 }), {});
  assert.ok(builds > 7000, `the model was built ${builds} times (the old log wrote a line on each)`);
  assert.ok(ls.length < 50, `${ls.length} lines: ${JSON.stringify(kinds)}`);
  // what the day said, each once
  assert.deepEqual(kinds, { 'model-hidden': 2, 'link-open': 2, 'link-closed': 1, notice: 4, 'model-cut': 2, 'push-error': 1 });
  assert.deepEqual(ls.filter(o => o.ev === 'notice').map(o => [o.at, o.kind]), [
    [iso(at(8)), 'job'], [iso(at(14)), 'job'], [iso(at(18)), 'engine-stop'], [iso(at(19.5) + 10000), 'engine-stale']]);
  assert.deepEqual(said(push).map(m => m.body), ['A job is done; the result is under Jobs.', 'A job is done; the result is under Jobs.',
    'The week engine stopped: the Stop switch is on.', 'The week engine has not checked in for over 30 minutes.']);
  assert.equal(ls.find(o => o.ev === 'link-open' && o.held).held, 47, 'the 47 failed retries in one number');
});
