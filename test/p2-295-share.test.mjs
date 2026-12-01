// P2-295: the share of work handed out (wk-bridge share), the lines for the start of a Claude tab (wk-bridge lines) and
// the helper count a SubagentStart hook keeps (wk-bridge helper-start). The W panel counts by the same rule and is tested
// on the same numbers (panel/test/p2-295-panel.test.js). Temporary WK_HOME only; no network, no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { shareOf, logHelperStart, HELPERS_MAX, HELPERS_READ_ONLY, SHARE_MIN, SHARE_AIM, turnErrorsOf, readTurnEndings, TURN_ERROR_FRESH_MS } from '../bin/wk-bridge.mjs';
import { projectKey } from '../bin/notes-lib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BRIDGE = path.join(root, 'bin', 'wk-bridge.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p295-share-'));
const NOW = Date.parse('2026-11-30T12:00:00Z');
const jsonl = (file, rows) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, rows.map(r => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n'); return file; };

// The numbers the panel's test uses too.
const METAS = [
  { id: 'A', from: 'claude', taken_at: '2026-11-29T10:00:00Z', status: 'merged' },
  { id: 'B', from: 'claude', taken_at: '2026-11-25T10:00:00Z', status: 'merged', undone_at: '2026-11-26T10:00:00Z' },
  { id: 'C', from: 'owner', taken_at: '2026-11-24T08:00:00Z', status: 'failed' },
  { id: 'D', from: 'claude', taken_at: '2026-11-20T10:00:00Z', status: 'merged' },
  { id: 'E', from: 'claude', taken_at: null, status: 'queued' },
  { id: 'F', from: 'gemini', taken_at: '2026-11-28T09:00:00Z', status: 'merged' },
];
const HELPERS = [
  { at: '2026-11-29T09:00:00Z', type: 'builder' },
  { at: '2026-11-29T09:05:00Z', type: 'scout' },
  { at: '2026-11-29T09:10:00Z', type: 'Reviewer' },
  { at: '2026-11-27T09:00:00Z', type: 'general-purpose' },
  { at: '2026-11-20T09:00:00Z', type: 'builder' },
  'not json',
  { at: '2026-11-28T09:00:00Z' },
];

test('the shared numbers: 3 to Gemini (1 merged), 4 to Claude, 43%, and the exact line', () => {
  const file = jsonl(path.join(tmp(), 'claude-helpers.jsonl'), HELPERS);
  const s = shareOf({ now: NOW, metas: METAS, file });
  assert.deepEqual({ gemini: s.gemini, merged: s.merged, failed: s.failed, waiting: s.waiting, known: s.known, share: s.share },
    { gemini: 3, merged: 1, failed: 1, waiting: 1, known: true, share: 43 });
  assert.deepEqual(s.period, { from: '2026-11-23T12:00:00.000Z', full: true, gemini: 3, merged: 1, helpers: 3, claude_tasks: 1, claude: 4 });
  assert.equal(s.line, "Work handed out in the last 7 days: 3 to Gemini (1 merged), 4 to Claude's own helpers. Gemini's share: 43% (aim: 50 to 70%).");
  assert.equal(s.since, '2026-11-20T09:00:00.000Z');
  assert.deepEqual(SHARE_AIM, [50, 70]);
  // a Date works as well as a number
  assert.equal(shareOf({ now: new Date(NOW), metas: METAS, file }).share, 43);
  // helpers that only read are never counted, whatever the case of the name
  for (const type of HELPERS_READ_ONLY) {
    const f = jsonl(path.join(tmp(), 'h.jsonl'), [...HELPERS, { at: '2026-11-29T11:00:00Z', type: type.toUpperCase() }]);
    assert.equal(shareOf({ now: NOW, metas: METAS, file: f }).period.claude, 4, type);
  }
});

test('without a helper count there is no share; the line then says only what Gemini took', () => {
  const none = path.join(tmp(), 'missing.jsonl');
  const s = shareOf({ now: NOW, metas: METAS, file: none });
  assert.deepEqual({ known: s.known, share: s.share, period: s.period, since: s.since }, { known: false, share: null, period: null, since: null });
  assert.equal(s.line, 'Gemini in the last 7 days: 3 tasks taken, 1 merged.');
  assert.equal(shareOf({ now: NOW, metas: [METAS[0]], file: none }).line, 'Gemini in the last 7 days: 1 task taken, 1 merged.');
  assert.equal(shareOf({ now: NOW, metas: [], file: none }).line, '');
  // a count that exists but holds nothing yet: known, still no share and no invented figure
  const empty = path.join(tmp(), 'empty.jsonl'); fs.writeFileSync(empty, '');
  const e = shareOf({ now: NOW, metas: METAS, file: empty });
  assert.deepEqual({ known: e.known, share: e.share, period: e.period }, { known: true, share: null, period: null });
  assert.equal(e.line, 'Gemini in the last 7 days: 3 tasks taken, 1 merged.');
  // rows without a usable time do not start the count
  const bad = jsonl(path.join(tmp(), 'bad.jsonl'), [{ at: 'yesterday', type: 'builder' }, { type: 'builder' }, { at: 5, type: 'builder' }, '[]', '"x"']);
  assert.equal(shareOf({ now: NOW, metas: METAS, file: bad }).period, null);
});

test('a young count: both sides are compared only since the count began, never a week of Gemini against a day of Claude', () => {
  // The count began 26 hours ago. Gemini's tasks B, C (and D) were taken before that: they are not set against it.
  const rows = [{ at: '2026-11-29T10:00:00Z', type: 'builder' }, { at: '2026-11-29T12:00:00Z', type: 'builder' }, { at: '2026-11-30T08:00:00Z', type: 'general-purpose' }, { at: '2026-11-30T09:00:00Z', type: 'builder' }];
  const file = jsonl(path.join(tmp(), 'h.jsonl'), rows);
  const s = shareOf({ now: NOW, metas: METAS, file });
  assert.deepEqual(s.period, { from: '2026-11-29T10:00:00.000Z', full: false, gemini: 1, merged: 1, helpers: 4, claude_tasks: 0, claude: 4 });
  assert.equal(s.share, 20);
  assert.equal(s.line, "Work handed out since the count began 26 hours ago: 1 to Gemini (1 merged), 4 to Claude's own helpers. Gemini's share: 20% (aim: 50 to 70%).");
  // the 7-day figures stay what they are
  assert.deepEqual({ gemini: s.gemini, merged: s.merged, failed: s.failed }, { gemini: 3, merged: 1, failed: 1 });
  // fewer than SHARE_MIN packages in the period: no share yet
  assert.equal(SHARE_MIN, 5);
  const few = jsonl(path.join(tmp(), 'h.jsonl'), rows.slice(0, 3));
  const f = shareOf({ now: NOW, metas: METAS, file: few });
  assert.deepEqual({ share: f.share, n: f.period.gemini + f.period.claude }, { share: null, n: 4 });
  assert.equal(f.line, 'Gemini in the last 7 days: 3 tasks taken, 1 merged.');
  // the words for the age of the count
  const at = h => new Date(NOW - h * 3600e3).toISOString();
  const five = h => jsonl(path.join(tmp(), 'h.jsonl'), [0, 1, 2, 3, 4].map(() => ({ at: at(h), type: 'builder' })));
  assert.match(shareOf({ now: NOW, metas: [], file: five(0.5) }).line, /^Work handed out since the count began less than an hour ago: 0 to Gemini \(0 merged\), 5 to Claude's own helpers\. Gemini's share: 0% /);
  assert.match(shareOf({ now: NOW, metas: [], file: five(1.5) }).line, /since the count began 1 hour ago: /);
  assert.match(shareOf({ now: NOW, metas: [], file: five(47.9) }).line, /since the count began 47 hours ago: /);
  assert.match(shareOf({ now: NOW, metas: [], file: five(72) }).line, /since the count began 3 days ago: /);
  assert.match(shareOf({ now: NOW, metas: [], file: five(7 * 24) }).line, /^Work handed out in the last 7 days: /);
  // a row dated after now (a clock that jumped) neither starts the count nor is counted
  const future = jsonl(path.join(tmp(), 'h.jsonl'), [{ at: '2026-12-05T00:00:00Z', type: 'builder' }]);
  assert.equal(shareOf({ now: NOW, metas: METAS, file: future }).period, null);
});

test('only the last 512 KB of the count are read, and a line cut in two is skipped', () => {
  const file = path.join(tmp(), 'h.jsonl');
  const old = JSON.stringify({ at: '2026-11-29T01:00:00Z', type: 'builder' }) + '\n';
  const pad = JSON.stringify({ at: '2026-11-29T02:00:00Z', type: 'scout', pad: 'x'.repeat(1000) }) + '\n';
  const n = Math.ceil(512 * 1024 / pad.length) + 2;
  fs.writeFileSync(file, old.repeat(50) + pad.repeat(n) + old.repeat(6));
  const s = shareOf({ now: NOW, metas: [], file });
  assert.equal(s.period.helpers, 6, 'the 50 early builder lines lie before the last 512 KB');
});

test('logHelperStart: one private line with the time and the type, no prompt text, one line per helper id, trimmed when large', () => {
  const dir = path.join(tmp(), 'wk', 'bridge'), file = path.join(dir, 'claude-helpers.jsonl');
  const at = new Date('2026-11-30T10:00:00Z');
  assert.equal(logHelperStart({ agent_type: 'builder', agent_id: 'a1', prompt: 'the secret plan', cwd: '/x' }, at, file), true);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.deepEqual(fs.readFileSync(file, 'utf8'), '{"at":"2026-11-30T10:00:00.000Z","type":"builder","id":"a1"}\n');
  // the same helper reported by a second hook is not written again; another helper is
  assert.equal(logHelperStart({ agent_type: 'builder', agent_id: 'a1' }, new Date('2026-11-30T10:00:01Z'), file), false);
  assert.equal(logHelperStart({ agent_type: 'scout', agent_id: 'a2' }, new Date('2026-11-30T10:00:02Z'), file), true);
  // without an id every start is written; a type is one plain line of at most 80 characters; no type is an empty one
  assert.equal(logHelperStart({ agent_type: 'bui\nlder\u0007' + 'x'.repeat(200) }, at, file), true);
  assert.equal(logHelperStart({ subagent_type: 'general-purpose' }, at, file), true);
  assert.equal(logHelperStart({}, at, file), true);
  assert.equal(logHelperStart(null, at, file), true);
  assert.equal(logHelperStart('text', at, file), true);
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(rows.length, 7);
  assert.equal(rows[2].type.length, 80); assert.ok(rows[2].type.startsWith('bui lder x'), rows[2].type);
  assert.deepEqual(rows.slice(3).map(r => r.type), ['general-purpose', '', '', '']);
  assert.ok(rows.every(r => Object.keys(r).every(k => ['at', 'type', 'id'].includes(k))));
  assert.ok(!fs.readFileSync(file, 'utf8').includes('secret'));
  // past 1 MB the file is cut to its last quarter, on a line boundary, and stays private
  const line = JSON.stringify({ at: '2026-11-29T00:00:00.000Z', type: 'builder' }) + '\n';
  fs.writeFileSync(file, line.repeat(Math.ceil(HELPERS_MAX / line.length) + 1), { mode: 0o600 });
  assert.equal(logHelperStart({ agent_type: 'last-one' }, at, file), true);
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.length <= HELPERS_MAX / 4 && text.length > HELPERS_MAX / 8, String(text.length));
  const kept = text.trim().split('\n').map(l => JSON.parse(l));
  assert.equal(kept[kept.length - 1].type, 'last-one');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir), ['claude-helpers.jsonl'], 'no temporary file is left');
  // a folder that cannot be written never throws: the helper must not be held up by its count
  assert.equal(logHelperStart({ agent_type: 'builder' }, at, path.join(file, 'not-a-folder', 'h.jsonl')), false);
});

// ---- the commands, in a world of their own
function world() {
  const base = tmp(), home = path.join(base, 'home'), wk = path.join(home, '.wk'), proj = path.join(base, 'proj');
  fs.mkdirSync(proj, { recursive: true }); fs.mkdirSync(home, { recursive: true });
  const env = { PATH: process.env.PATH, HOME: home, WK_HOME: wk };
  const run = (args, input = '') => spawnSync(process.execPath, [BRIDGE, ...args], { cwd: proj, env, encoding: 'utf8', input, timeout: 60000 });
  const ago = h => new Date(Date.now() - h * 3600e3).toISOString();
  const task = (id, meta) => { const d = path.join(wk, 'tasks', id); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'meta.json'), JSON.stringify({ id, title: `Task ${id}`, repo: path.join(base, 'repo'), kind: 'code', from: 'claude', created_at: ago(30), attempt: 1, ...meta })); };
  const helpers = rows => jsonl(path.join(wk, 'bridge', 'claude-helpers.jsonl'), rows);
  const notes = items => { const f = path.join(wk, 'notes', projectKey(proj) + '.json'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify({ version: 1, project: proj, items })); };
  const tree = () => { const out = []; const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else { const st = fs.statSync(p); out.push(`${path.relative(base, p)} ${st.size} ${st.mtimeMs}`); } } }; walk(base); return out.sort(); };
  return { base, wk, proj, env, run, ago, task, helpers, notes, tree };
}

test('wk-bridge lines: nothing to say prints nothing and creates nothing', () => {
  const w = world();
  for (const args of [['lines'], ['lines', '--project', w.proj]]) {
    const r = w.run(args);
    assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, ''); assert.equal(r.stderr, '');
  }
  assert.deepEqual(JSON.parse(w.run(['lines', '--json']).stdout), { lines: [] });
  assert.equal(fs.existsSync(w.wk), false, 'reading must not create ~/.wk');
});

test('wk-bridge lines: the desk, the share with its hint below the aim, and the project\'s notes desk; read-only', () => {
  const w = world();
  w.task('20261129-100000-merged', { status: 'merged', merged_by: 'auto', taken_at: w.ago(26), merged_at: w.ago(25) });
  w.helpers([{ at: w.ago(200), type: 'builder' }, { at: w.ago(20), type: 'builder' }, { at: w.ago(19), type: 'builder' }, { at: w.ago(18), type: 'general-purpose' }, { at: w.ago(17), type: 'builder' }, { at: w.ago(16), type: 'scout' }]);
  w.notes({ 'N-1': { id: 'N-1', title: 'A doable note', open: true, done: false, gone: false, class: 'doable', who: 'gemini', newestDate: '2026-11-29' } });
  const share = "Work handed out in the last 7 days: 1 to Gemini (1 merged), 4 to Claude's own helpers. Gemini's share: 20% (aim: 50 to 70%).";
  const hint = ' Below the aim: queue self-contained packages for Gemini (/wk-add-task).';
  const before = w.tree();
  let r = w.run(['lines', '--project', w.proj]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.split('\n'), ['Gemini desk: 1 merged to look at. See: wk-bridge desk', share + hint, 'Notes desk: 1 doable (1 with Gemini).', '']);
  assert.deepEqual(JSON.parse(w.run(['lines', '--project', w.proj, '--json']).stdout).lines.length, 3);
  // the notes desk belongs to its project: another folder, or none, does not show it
  assert.deepEqual(w.run(['lines']).stdout.split('\n'), ['Gemini desk: 1 merged to look at. See: wk-bridge desk', share + hint, '']);
  assert.deepEqual(w.run(['lines', '--project', w.base]).stdout.split('\n').length, 3);
  assert.deepEqual(w.tree(), before, 'lines changed a file');
  // no hint to queue more while the Stop switch is on or the Bridge is off
  fs.writeFileSync(path.join(w.wk, 'KILL'), '');
  assert.equal(w.run(['lines']).stdout.split('\n')[1], share);
  fs.rmSync(path.join(w.wk, 'KILL'));
  fs.writeFileSync(path.join(w.wk, 'bridge', 'off'), '');
  assert.equal(w.run(['lines']).stdout.split('\n')[1], share);
  fs.rmSync(path.join(w.wk, 'bridge', 'off'));
  // at the aim there is no hint: four more tasks for Gemini make 5 of 9, 56%
  for (const n of [1, 2, 3, 4]) w.task(`20261129-11000${n}-more`, { status: 'verified', taken_at: w.ago(10) });
  r = w.run(['lines']);
  assert.equal(r.stdout.split('\n')[1], "Work handed out in the last 7 days: 5 to Gemini (1 merged), 4 to Claude's own helpers. Gemini's share: 56% (aim: 50 to 70%).");
  // a broken file anywhere never makes the start of a tab fail
  fs.writeFileSync(path.join(w.wk, 'tasks', '20261129-100000-merged', 'meta.json'), '{');
  fs.writeFileSync(path.join(w.wk, 'bridge', 'claude-helpers.jsonl'), '\u0000\u0001{{{\n');
  fs.writeFileSync(path.join(w.wk, 'notes', projectKey(w.proj) + '.json'), 'not json');
  r = w.run(['lines', '--project', w.proj]);
  assert.equal(r.status, 0, r.stderr); assert.equal(r.stderr, '');
});

test('wk-bridge share: the line, the plain note, and honest words when there is no count or no share yet', () => {
  const w = world();
  let r = w.run(['share']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^No work was handed out in the last 7 days\.\nClaude's own helpers have not been counted on this computer yet, so there is no share\./);
  assert.match(r.stdout, /Counted in work packages, not hours or tokens\.\n$/);
  w.task('20261129-100000-one', { status: 'merged', merged_by: 'auto', taken_at: w.ago(5), merged_at: w.ago(4) });
  w.helpers([{ at: w.ago(6), type: 'builder' }]);
  r = w.run(['share']);
  assert.match(r.stdout, /^Gemini in the last 7 days: 1 task taken, 1 merged\.\nNo share yet: it is shown once 5 packages were handed out since the count of Claude's helpers began\.\n/);
  w.helpers([{ at: w.ago(6), type: 'builder' }, { at: w.ago(5), type: 'builder' }, { at: w.ago(4), type: 'builder' }, { at: w.ago(3), type: 'builder' }]);
  r = w.run(['share']);
  assert.match(r.stdout, /^Work handed out since the count began 6 hours ago: 1 to Gemini \(1 merged\), 4 to Claude's own helpers\. Gemini's share: 20% \(aim: 50 to 70%\)\.\nCounted in work packages, not hours or tokens\.\n$/);
  const j = JSON.parse(w.run(['share', '--json']).stdout);
  assert.deepEqual({ gemini: j.gemini, merged: j.merged, known: j.known, share: j.share, claude: j.period.claude, full: j.period.full }, { gemini: 1, merged: 1, known: true, share: 20, claude: 4, full: false });
});

test('wk-bridge helper-start: the hook\'s JSON adds one line; anything else adds nothing; always exit 0 and silent', () => {
  const w = world(), file = path.join(w.wk, 'bridge', 'claude-helpers.jsonl');
  let r = w.run(['helper-start'], JSON.stringify({ hook_event_name: 'SubagentStart', session_id: 's1', agent_id: 'agent-1', agent_type: 'builder', cwd: w.proj }));
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', '']);
  const rows = () => fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(rows().length, 1);
  assert.deepEqual({ type: rows()[0].type, id: rows()[0].id }, { type: 'builder', id: 'agent-1' });
  assert.ok(Math.abs(Date.parse(rows()[0].at) - Date.now()) < 60000);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  // the same start from a second hook: still one line
  r = w.run(['helper-start'], JSON.stringify({ agent_id: 'agent-1', agent_type: 'builder' }));
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', '']);
  assert.equal(rows().length, 1);
  for (const input of ['', '   ', 'not json', '[1,2]', '"text"', 'null']) {
    r = w.run(['helper-start'], input);
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''], JSON.stringify(input));
  }
  assert.equal(rows().length, 1, 'only a JSON object from the hook is counted');
  // and the share reads what the hook wrote
  assert.equal(JSON.parse(w.run(['share', '--json']).stdout).period.helpers, 1);
});

// ---------------------------------------------------------------- after 3.10.0: Gemini turns that ended in an error
// The turn log is written by Antigravity's Stop hook (bin/wk-gemini-log.mjs). On 30 Nov 2026 Gemini's usage limit showed
// there only as two endings with the reason ERROR; these tests hold what Watchkeeper says then.
test('after 3.10.0: turnErrorsOf counts the ERROR endings since the check-in and drops old news', () => {
  const MIN = 60e3, row = (min, reason = 'ERROR') => ({ at: NOW + min * MIN, reason });
  const opts = { now: NOW, checkinAt: NOW - 90 * MIN };
  assert.equal(turnErrorsOf([], opts), null);
  assert.equal(turnErrorsOf(null, opts), null);
  assert.equal(turnErrorsOf([row(-80, 'NO_TOOL_CALL'), row(-10, '')], opts), null, 'no error ending');
  assert.equal(turnErrorsOf([row(-100), row(-91)], opts), null, 'errors before the check-in: Gemini has worked since');
  assert.deepEqual(turnErrorsOf([row(-100), row(-17), row(-16), row(-5, 'NO_TOOL_CALL')], opts), { errors: 2, lastAt: NOW - 16 * MIN }, 'a normal ending afterwards does not cancel them');
  assert.deepEqual(turnErrorsOf([row(-16), row(-17)], opts), { errors: 2, lastAt: NOW - 16 * MIN }, 'any order');
  assert.deepEqual(turnErrorsOf([row(-16), row(2), null, { at: 'x', reason: 'ERROR' }, { reason: 'ERROR' }, row(-15, 'error')], opts), { errors: 1, lastAt: NOW - 16 * MIN }, 'a row from the future, junk and another spelling do not count');
  assert.deepEqual(turnErrorsOf([row(0.5)], opts), { errors: 1, lastAt: NOW + 30e3 }, 'a clock half a minute off is allowed');
  // older than two hours: the schedule no longer even fires, so the errors are not the news
  assert.equal(turnErrorsOf([row(-121)], { now: NOW, checkinAt: NOW - 300 * MIN }), null);
  assert.deepEqual(turnErrorsOf([row(-299), row(-119)], { now: NOW, checkinAt: NOW - 300 * MIN }), { errors: 2, lastAt: NOW - 119 * MIN });
  // never checked in: the last two hours count
  assert.deepEqual(turnErrorsOf([row(-500), row(-119), row(-3)], { now: NOW }), { errors: 2, lastAt: NOW - 3 * MIN });
  assert.equal(turnErrorsOf([row(-500)], { now: NOW }), null);
  assert.equal(TURN_ERROR_FRESH_MS, 2 * 3600e3);
});

test('after 3.10.0: readTurnEndings reads only the end of the turn log and never throws', () => {
  const dir = tmp(), file = path.join(dir, 'sessions.jsonl');
  assert.deepEqual(readTurnEndings(file), [], 'no file');
  assert.deepEqual(readTurnEndings(dir), [], 'a folder');
  jsonl(file, [{ at: '2026-11-30T08:43:26.000Z', model: 'm', reason: 'ERROR' }, 'not json', '[1]', '"x"', { at: 'never', reason: 'ERROR' }, { at: '2026-11-30T08:44:06.000Z', reason: 7 }, { at: '2026-11-30T08:45:00Z' }]);
  assert.deepEqual(readTurnEndings(file), [{ at: Date.parse('2026-11-30T08:43:26.000Z'), reason: 'ERROR' }, { at: Date.parse('2026-11-30T08:44:06.000Z'), reason: '' }, { at: Date.parse('2026-11-30T08:45:00Z'), reason: '' }]);
  // a long log: only its last 64 KiB is read, and the first line there (cut in two) is dropped
  const line = i => JSON.stringify({ at: new Date(NOW + i * 1000).toISOString(), conversation_id: 'c'.repeat(60), model: 'gemini', workspace: null, reason: i % 2 ? 'ERROR' : 'NO_TOOL_CALL' });
  fs.writeFileSync(file, Array.from({ length: 2000 }, (_, i) => line(i)).join('\n') + '\n');
  assert.ok(fs.statSync(file).size > 3 * 64 * 1024, String(fs.statSync(file).size));
  const got = readTurnEndings(file);
  assert.ok(got.length > 100 && got.length < 1000, String(got.length));
  assert.equal(got[got.length - 1].at, NOW + 1999 * 1000, 'the newest line is there');
  const first = Math.round((got[0].at - NOW) / 1000);
  assert.equal(got.length, 2000 - first, 'every line after the cut one is there');
  assert.deepEqual(got[0], { at: NOW + first * 1000, reason: first % 2 ? 'ERROR' : 'NO_TOOL_CALL' });
});

test('after 3.10.0: wk-bridge lines says first that Gemini stopped with an error, and leaves the hint to queue more out', () => {
  const w = world();
  w.task('20261129-100000-merged', { status: 'merged', merged_by: 'auto', taken_at: w.ago(26), merged_at: w.ago(25) });
  w.helpers([{ at: w.ago(200), type: 'builder' }, { at: w.ago(20), type: 'builder' }, { at: w.ago(19), type: 'builder' }, { at: w.ago(18), type: 'general-purpose' }, { at: w.ago(17), type: 'builder' }, { at: w.ago(16), type: 'scout' }]);
  const desk = 'Gemini desk: 1 merged to look at. See: wk-bridge desk';
  const share = "Work handed out in the last 7 days: 1 to Gemini (1 merged), 4 to Claude's own helpers. Gemini's share: 20% (aim: 50 to 70%).";
  const hint = ' Below the aim: queue self-contained packages for Gemini (/wk-add-task).';
  assert.deepEqual(w.run(['lines']).stdout.split('\n'), [desk, share + hint, ''], 'no turn log: the lines of 3.10.0');
  const turns = path.join(w.wk, 'gemini', 'sessions.jsonl'), checkin = path.join(w.wk, 'bridge', 'automation-last');
  const minAgo = m => new Date(Date.now() - m * 60e3);
  const hm = d => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  // the schedule checked in 40 minutes ago; two turns ended in an error since, and another conversation ended normally
  fs.writeFileSync(checkin, '{}'); fs.utimesSync(checkin, minAgo(40), minAgo(40));
  const last = minAgo(9);
  jsonl(turns, [{ at: minAgo(50).toISOString(), reason: 'ERROR' }, { at: minAgo(10).toISOString(), reason: 'ERROR' }, { at: last.toISOString(), reason: 'ERROR' }, { at: minAgo(5).toISOString(), reason: 'NO_TOOL_CALL' }]);
  const before = w.tree();
  const two = `Gemini stopped with an error 2 times since its last check-in (latest ${hm(last)}); work queued now may wait.`;
  let r = w.run(['lines']);
  assert.equal(r.status, 0, r.stderr); assert.equal(r.stderr, '');
  assert.deepEqual(r.stdout.split('\n'), [desk, `${two} ${share}`, '']);
  assert.ok(`${two} ${share}`.length <= 240, 'the start hook cuts a line at 240 characters');
  assert.deepEqual(JSON.parse(w.run(['lines', '--json']).stdout).lines, [desk, `${two} ${share}`]);
  assert.deepEqual(w.tree(), before, 'lines changed a file');
  // a check-in after the errors: Gemini works again, and the line is the one of 3.10.0
  fs.utimesSync(checkin, minAgo(1), minAgo(1));
  assert.deepEqual(w.run(['lines']).stdout.split('\n'), [desk, share + hint, '']);
  // errors older than two hours are not the news either
  fs.utimesSync(checkin, minAgo(400), minAgo(400));
  jsonl(turns, [{ at: minAgo(300).toISOString(), reason: 'ERROR' }, { at: minAgo(125).toISOString(), reason: 'ERROR' }]);
  assert.deepEqual(w.run(['lines']).stdout.split('\n'), [desk, share + hint, '']);
  // never checked in: the last two hours count; without a share figure the sentence comes before the plain count
  fs.rmSync(checkin);
  fs.rmSync(path.join(w.wk, 'bridge', 'claude-helpers.jsonl'));
  jsonl(turns, [{ at: minAgo(300).toISOString(), reason: 'ERROR' }, { at: last.toISOString(), reason: 'ERROR' }]);
  const one = `Gemini stopped with an error 1 time in the last two hours (latest ${hm(last)}); work queued now may wait.`;
  assert.deepEqual(w.run(['lines']).stdout.split('\n'), [desk, `${one} Gemini in the last 7 days: 1 task taken, 1 merged.`, '']);
  // and with nothing else to say it stands alone
  const w2 = world();
  jsonl(path.join(w2.wk, 'gemini', 'sessions.jsonl'), [{ at: last.toISOString(), reason: 'ERROR' }]);
  assert.deepEqual(w2.run(['lines']).stdout.split('\n'), [one, '']);
});
