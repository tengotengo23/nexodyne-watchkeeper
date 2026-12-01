'use strict';
// P2-298 panel: Gemini's error stops and the queue check's last run in the Gemini block (the panel and the phone page draw
// the same block), the Copy Gemini prompt button, and the older automation in its closed box. Temp folders only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const R = require('../src/render');
const D = require('../src/data');
const T = require('../src/task-handover');

const MIN = 60e3, H = 60 * MIN;
const NOW = Date.now(); // the check-in times are file times, so these tests run on the real clock
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p298-panel-'));
const iso = ms => new Date(ms).toISOString();
const row = (ago, reason = 'STOP', id = `c${ago}`) => ({ at: iso(NOW - ago), conversation_id: id, model: 'gemini-3-pro', workspace: '/w/repo/', reason });
function dataDir({ rows = [], automation = null, dispatch = null } = {}) {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'gemini')); fs.mkdirSync(path.join(dir, 'bridge'));
  if (rows.length) fs.writeFileSync(path.join(dir, 'gemini', 'sessions.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  for (const [name, v] of [['automation-last', automation], ['dispatch-last', dispatch]]) {
    if (!v) continue;
    const f = path.join(dir, 'bridge', name);
    fs.writeFileSync(f, typeof v.body === 'string' ? v.body : JSON.stringify(v.body || {}) + '\n');
    fs.utimesSync(f, new Date(v.at), new Date(v.at));
  }
  return dir;
}
const gem = (g, extra = {}) => R.renderGemini({ now: NOW, tasks: { items: [], total: 0 }, gemini: { items: [], active: 0, errors: null, queueCheck: null, ...g }, ...extra });

test('errors: counted after Gemini\'s own check-in, over the last two hours once the queue check ran after it (review M7); the session list carries no reason', () => {
  const rows = [row(60 * MIN, 'ERROR'), row(20 * MIN, 'ERROR'), row(10 * MIN, 'ERROR'), row(5 * MIN, 'STOP'), row(-5 * MIN, 'ERROR', 'future')];
  const idle = at => ({ at, body: { command: 'dispatch', time: iso(at), outcome: 'idle' } });
  // the queue check ran after Gemini's check-in: its runs (every 30 minutes, even with nothing waiting) do not start the count over
  const dir = dataDir({ rows, automation: { at: NOW - 90 * MIN, body: { outcome: 'empty' } }, dispatch: idle(NOW - 30 * MIN) });
  const g = D.readGeminiSessions(dir, NOW);
  assert.deepEqual(g.errors, { count: 3, lastAt: NOW - 10 * MIN, sinceCheckin: false });
  // Gemini checked in after the queue check's run: counted from there
  const after = dataDir({ rows, automation: { at: NOW - 15 * MIN, body: { outcome: 'handed' } }, dispatch: idle(NOW - 30 * MIN) });
  assert.deepEqual(D.readGeminiSessions(after, NOW).errors, { count: 1, lastAt: NOW - 10 * MIN, sinceCheckin: true });
  assert.deepEqual(Object.keys(g.items[0]), ['at', 'id', 'model', 'folder']);
  assert.equal(g.items[0].folder, 'repo');
  // the older check-in alone (no queue check): the error 60 minutes ago counts too
  const old = dataDir({ rows: [row(60 * MIN, 'ERROR'), row(20 * MIN, 'ERROR')], automation: { at: NOW - 90 * MIN, body: {} } });
  assert.equal(D.readGeminiSessions(old, NOW).errors.count, 2);
});

test('errors: no check-in counts the last two hours; nothing once the newest is over two hours old', () => {
  assert.deepEqual(D.geminiErrors([{ at: NOW - 3 * H, reason: 'ERROR' }, { at: NOW - 90 * MIN, reason: 'ERROR' }, { at: NOW - 30 * MIN, reason: 'ERROR' }], NOW, 0),
    { count: 2, lastAt: NOW - 30 * MIN, sinceCheckin: false });
  assert.equal(D.geminiErrors([{ at: NOW - 150 * MIN, reason: 'ERROR' }], NOW, NOW - 5 * H), null);
  assert.equal(D.geminiErrors([{ at: NOW - 5 * MIN, reason: 'STOP' }], NOW, 0), null);
  assert.equal(D.geminiErrors([], NOW, 0), null);
  // no sessions file: no errors, and the queue check still reads
  const dir = dataDir({ dispatch: { at: NOW - 3 * MIN, body: { command: 'dispatch', time: iso(NOW - 3 * MIN), outcome: 'idle' } } });
  const g = D.readGeminiSessions(dir, NOW);
  assert.deepEqual([g.items, g.errors, g.queueCheck.outcome], [[], null, 'idle']);
});

test('queue check: read from dispatch-last only when it is the queue check\'s own record', () => {
  const read = body => D.readQueueCheck(dataDir({ dispatch: { at: NOW, body } }));
  assert.equal(D.readQueueCheck(dataDir()), null, 'no file: not set up');
  assert.equal(read('not json'), null);
  assert.equal(read([1, 2]), null);
  assert.equal(read({ command: 'take', time: iso(NOW), outcome: 'idle' }), null);
  assert.equal(read({ command: 'dispatch', time: 'yesterday', outcome: 'idle' }), null);
  assert.deepEqual(read({ command: 'dispatch', time: iso(NOW - MIN), outcome: 'started', item: { kind: 'task', id: 'x', title: 'Fix the timer' }, model: 'gemini-3-pro', note: null }),
    { at: NOW - MIN, outcome: 'started', reason: '', title: 'Fix the timer', model: 'gemini-3-pro', note: '', error: '', hasItem: true });
  // review M1 and M4: the failure a wait carries, and whether the run had an item
  assert.deepEqual(read({ command: 'dispatch', time: iso(NOW), outcome: 'wait', item: { kind: 'task', id: 'x', title: 'Fix' }, error: 'agentapi: no Antigravity window is open', reason: 'r' }),
    { at: NOW, outcome: 'wait', reason: 'r', title: 'Fix', model: '', note: '', error: 'agentapi: no Antigravity window is open', hasItem: true });
  assert.deepEqual([read({ command: 'dispatch', time: iso(NOW), outcome: 'error', reason: 'boom' }).hasItem, read({ command: 'dispatch', time: iso(NOW), outcome: 'error', error: 5 }).error], [false, '']);
  const odd = read({ command: 'dispatch', time: iso(NOW), outcome: 'exploded', item: { title: 'x'.repeat(500) + '\u0007' }, reason: 'r'.repeat(900) });
  assert.deepEqual([odd.outcome, odd.title.length, odd.reason.length], ['unknown', 120, 300]);
});

test('render: the queue check line sits under the queue and says what the last run did', () => {
  const none = gem({});
  assert.ok(none.includes('<p class="hint queue-check">Queue check: no run yet. To set it up, press Copy Gemini prompt in the W panel. Once you switch it on, its next run shows here.</p>'));
  assert.ok(none.indexOf('queue-check') < none.indexOf('Last Gemini sessions'));
  assert.ok(!none.includes('gemini-errors'));
  const q = (o, extra = {}) => gem({ queueCheck: { at: NOW - 12 * MIN, outcome: o, reason: '', title: '', model: '', note: '', ...extra } });
  assert.ok(q('idle').includes('<p class="hint queue-check">Queue check: last ran 12 min ago. Nothing waited, so Gemini was not started.</p>'));
  assert.ok(q('started', { title: '<b>Fix</b>', model: 'gemini-3-pro' }).includes('Queue check: last ran 12 min ago. It started a Gemini chat for &quot;&lt;b&gt;Fix&lt;/b&gt;&quot; (model gemini-3-pro).'));
  const err = q('error', { title: 'Fix', reason: 'Antigravity\'s agentapi command was not found (looked on PATH and in ~/.gemini/antigravity/bin).' });
  assert.match(err, /<p class="warn queue-check">.*Queue check: last ran 12 min ago\. It could not start a Gemini chat for &quot;Fix&quot;: Antigravity&#39;s agentapi command was not found \(looked on PATH and in ~\/\.gemini\/antigravity\/bin\)\.<\/p>/);
  // the timeout note says the start is not confirmed
  assert.ok(q('started', { title: 'Fix', note: 'Antigravity gave no answer within 120 seconds, so the start is not confirmed' })
    .includes('<p class="hint queue-check">Queue check: last ran 12 min ago. It started a Gemini chat for &quot;Fix&quot;. Antigravity gave no answer within 120 seconds, so the start is not confirmed.</p>'));
  // review M4: a run that failed with no item failed as a whole
  assert.match(q('error', { reason: 'Cannot read the queue: EACCES.' }), /<p class="warn queue-check">.*Queue check: last ran 12 min ago\. It failed: Cannot read the queue: EACCES\.<\/p>/);
  const waiting = q('wait', { title: 'Fix', hasItem: true, reason: 'A Gemini chat was started for this task at 11:35 and has not taken it; the next start is after 12:00.' });
  assert.ok(waiting.includes('<p class="hint queue-check">Queue check: last ran 12 min ago. A Gemini chat was started for this task at 11:35 and has not taken it; the next start is after 12:00.</p>'));
  // review M1: the wait after a start that failed is a warning
  const failedWait = q('wait', { title: 'Fix', hasItem: true, error: 'agentapi: no Antigravity window is open', reason: 'The queue check could not start a Gemini chat for this task at 11:35 (agentapi: no Antigravity window is open); it tries again after 12:00.' });
  assert.match(failedWait, /<p class="warn queue-check">.*Queue check: last ran 12 min ago\. The queue check could not start a Gemini chat for this task at 11:35 \(agentapi: no Antigravity window is open\); it tries again after 12:00\.<\/p>/);
  assert.ok(q('stopped', { reason: 'The Stop switch is on, so nothing starts' }).includes('The Stop switch is on, so nothing starts.</p>'));
  assert.ok(q('unknown').includes('Queue check: last ran 12 min ago.</p>'));
});

test('render: the error line goes under the sessions, on the panel and on the phone page alike', () => {
  const items = [{ at: NOW - 5 * MIN, id: 'c1', model: 'gemini-3-pro', folder: 'repo' }];
  const one = gem({ items, errors: { count: 1, lastAt: NOW - 5 * MIN, sinceCheckin: true } });
  const line = 'Gemini stopped with an error 1 time since its last check-in (latest 5 min ago). Work queued now may wait. Antigravity shows why; a usage limit resets by itself.';
  assert.ok(one.includes(line));
  assert.ok(one.indexOf('gemini-errors') > one.lastIndexOf('</ul>'), 'under the session list');
  const many = gem({ errors: { count: 24, lastAt: NOW - 2 * MIN, sinceCheckin: false } });
  assert.ok(many.includes('Gemini stopped with an error 24 times in the last two hours (latest 2 min ago).'));
  const phone = gem({ items, errors: { count: 1, lastAt: NOW - 5 * MIN, sinceCheckin: true } }, { host: 'web' });
  assert.ok(phone.includes(line) && phone.includes('Queue check: no run yet.'));
  assert.ok(!/data-cmd/.test(phone));
});

test('page: Copy Gemini prompt is the button; the older automation waits in a closed box with its own copy button', () => {
  const page = R.renderPage({ nonce: 'n', cspSource: 'c', scriptUri: 's' });
  assert.match(page, /<button type="button" class="btn" data-cmd="copyGeminiPrompt" aria-describedby="gemini-prompt-help">Copy Gemini prompt<\/button>/);
  assert.ok(page.includes('Then switch on "Watchkeeper queue check" under Automations. It checks the queue every 30 minutes from 09:00 to 21:30 without using Gemini, and starts a Gemini chat only when work waits.'));
  assert.ok(!page.includes('data-cmd="copyAutomation"'), 'the older button is only in the closed box');
  assert.ok(!page.includes('/schedule'));
  const box = R.renderAutomation({ automation: { text: 'Run it' } });
  assert.match(box, /^<details class="automation-prompt"[^>]*><summary>The older automation \(it uses Gemini on every run\)<\/summary>.*data-cmd="copyAutomation".*<\/details>$/s);
  assert.ok(!/<details[^>]*\bopen\b/.test(box));
  assert.ok(D.COMMANDS.includes('copyGeminiPrompt'));
});

test('setup text: the real plugin prints the queue check prompt; a missing or failing script gives a reason', async () => {
  const root = path.resolve(__dirname, '..', '..'), home = tmp(), wk = path.join(home, '.wk'), saved = process.env.HOME;
  fs.mkdirSync(wk);
  process.env.HOME = home;
  try {
    const r = await T.geminiSetupPrompt(root, wk);
    assert.equal(r.ok, true, r.error);
    assert.ok(r.text.startsWith('Please set up Watchkeeper\'s queue check'));
    assert.ok(r.text.includes('"builtin": "schedule"') && r.text.includes('wk-dispatch.mjs') && r.text.includes('Do not switch the automation on'));
    assert.ok(!/"enabled"/.test(r.text), 'Watchkeeper never switches the automation on');
    assert.deepEqual(fs.readdirSync(home), ['.wk'], 'it writes nothing in the home folder');
  } finally { process.env.HOME = saved; }
  const fake = tmp();
  assert.deepEqual(await T.geminiSetupPrompt(fake, wk), { ok: false, text: '', error: 'wk-dispatch.mjs is missing in the plugin folder' });
  fs.mkdirSync(path.join(fake, 'bin'));
  fs.writeFileSync(path.join(fake, 'bin', 'wk-dispatch.mjs'), "console.error('no record\\nsecond line'); process.exit(2);");
  assert.deepEqual(await T.geminiSetupPrompt(fake, wk), { ok: false, text: '', error: 'no record' });
  fs.writeFileSync(path.join(fake, 'bin', 'wk-dispatch.mjs'), '');
  assert.deepEqual(await T.geminiSetupPrompt(fake, wk), { ok: false, text: '', error: 'wk-dispatch prompt exited 0' });
});

// The how-to card (P2-298): on the Mac until Got it, once per edition of config/howto.json; never on the phone page.
test('how-to: the card shows on the Mac until Got it; a new edition shows it again; never on the phone page', () => {
  const howto = { edition: 1, title: 'How to use Watchkeeper', steps: ['The W panel <b>shows</b> what waits.', 'Queue work.'] };
  assert.equal(R.renderHowto({ howto }),
    '<section class="howto" aria-labelledby="h-howto"><h2 id="h-howto">How to use Watchkeeper</h2><ol><li>The W panel &lt;b&gt;shows&lt;/b&gt; what waits.</li><li>Queue work.</li></ol>'
    + '<p class="hint">To see this again, type /wk help.</p><div class="actions"><button type="button" class="btn" data-cmd="howtoSeen" data-edition="1">Got it</button></div></section>');
  assert.equal(R.renderHowto({ howto, howtoSeen: 1 }), '', 'Got it pressed for this edition');
  assert.match(R.renderHowto({ howto: { ...howto, edition: 2 }, howtoSeen: 1 }), /data-edition="2">Got it</);
  assert.equal(R.renderHowto({ howto, host: 'web' }), '', 'never on the phone page');
  for (const bad of [null, { edition: 1, steps: [] }, { edition: '1', steps: ['a'] }, { edition: 1.5, steps: ['a'] }]) assert.equal(R.renderHowto({ howto: bad }), '', JSON.stringify(bad));
  const page = R.renderPage({ nonce: 'n', cspSource: 'c', scriptUri: 's' });
  assert.ok(page.includes('<div class="slot howto-card" data-slot="howto"></div>'));
  assert.ok(page.indexOf('data-slot="howto"') > page.indexOf('data-slot="statusbar"'), 'right under the status bar');
});

test('how-to: Got it carries only a small whole edition; readHowto reads the plugin\'s file', () => {
  const v = e => D.validateMessage({ cmd: 'howtoSeen', edition: e });
  assert.deepEqual(v('1'), { ok: true, msg: { cmd: 'howtoSeen', edition: 1 } });
  assert.deepEqual(v(12), { ok: true, msg: { cmd: 'howtoSeen', edition: 12 } });
  for (const bad of ['0', '01', '1.5', '100000', 'x', '', null, undefined, 0, -1, 1.5, 1e5, true, ['1']]) assert.deepEqual(v(bad), { ok: false, error: 'unknown how-to' }, String(bad));
  assert.ok(D.COMMANDS.includes('howtoSeen'));
  const plugin = tmp(), file = path.join(plugin, 'config', 'howto.json');
  fs.mkdirSync(path.join(plugin, 'config'));
  const read = j => { fs.writeFileSync(file, typeof j === 'string' ? j : JSON.stringify(j)); return D.readHowto(plugin); };
  assert.equal(D.readHowto(plugin), null, 'no file');
  assert.equal(D.readHowto(''), null);
  const h = read({ edition: 3, steps: ['a', '  ', 7, 'c'.repeat(400), ...Array(10).fill('d')] });
  assert.deepEqual([h.edition, h.title, h.steps.length, h.steps[0], h.steps[1].length], [3, 'How to use Watchkeeper', 8, 'a', 300]);
  for (const bad of [{ edition: 0, steps: ['a'] }, { edition: '1', steps: ['a'] }, { edition: 1, steps: [] }, { edition: 1e5, steps: ['a'] }, [1], 'not json']) assert.equal(read(bad), null, JSON.stringify(bad));
  const real = D.readHowto(path.resolve(__dirname, '..', '..'));
  assert.equal(real.title, 'How to use Watchkeeper');
  assert.ok(real.steps.length >= 3 && real.steps.length <= 8 && real.steps.every(s => s.length <= 300));
  assert.ok(real.steps.some(s => s.includes('Copy Gemini prompt')));
});
