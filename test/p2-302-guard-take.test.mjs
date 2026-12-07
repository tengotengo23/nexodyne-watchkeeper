// P2-302: one task per Gemini chat, and no task in a chat that is already long (bin/wk-guard-agy.mjs takeRule).
// Every model call re-reads the whole chat, so these are the two ways a queued task got expensive. Temp WK_HOME only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const G = await import(path.join(root, 'bin', 'wk-guard-agy.mjs'));
const TASK = path.join(root, 'bin', 'wk-task.mjs');

function home() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wk-p2-302-guard-')));
  const wk = path.join(base, 'home', '.wk'); fs.mkdirSync(path.join(wk, 'gemini'), { recursive: true });
  return { base, wk };
}
const turns = (wk, conv, n) => { for (let i = 0; i < n; i++) fs.appendFileSync(path.join(wk, 'gemini', 'sessions.jsonl'), JSON.stringify({ at: new Date().toISOString(), conversation_id: conv, model: 'gemini-4-hydrogen-high', reason: 'NO_TOOL_CALL' }) + '\n'); };
const takenTask = (wk, id, at) => { const d = path.join(wk, 'tasks', id); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'meta.json'), JSON.stringify({ id, status: 'taken', taken_at: at })); };
const withHome = (wk, fn) => { const old = process.env.WK_HOME; process.env.WK_HOME = wk; try { return fn(); } finally { if (old === undefined) delete process.env.WK_HOME; else process.env.WK_HOME = old; } };

test('takeRule: only take commands are judged; other commands and chats without an id pass', () => {
  const { wk } = home();
  withHome(wk, () => {
    turns(wk, 'long', 20);
    for (const cmd of ['npm test', `node "${TASK}" list`, `node "${TASK}" done 1 --note 'take a break'`]) {
      assert.equal(G.takeRule(cmd, 'long'), null, cmd);
    }
    assert.equal(G.takeRule(`node "${TASK}" take --run new`, null), null, 'no conversation id: nothing to count');
  });
});

test('takeRule: a take in a chat of 8 or more turns is refused with the new-chat step; a short chat may take once', () => {
  const { wk } = home();
  withHome(wk, () => {
    turns(wk, 'long', G.LONG_CHAT_TURNS);
    for (const cmd of [`"/usr/local/bin/node" "${TASK}" take --run new`, `node ${TASK} take`, `node '${TASK}' 'take' --id 20261206-090000-x`, `node "${root}/bin/wk-takeover.mjs" brief --claim --cwd /x --engine antigravity`]) {
      const r = G.takeRule(cmd, 'long');
      assert.match(r || '', /this chat is already long \(8 turns\), and every model call re-reads the whole chat\. Take it in a new chat: the W panel's Start button opens one/, cmd);
    }
    turns(wk, 'short', G.LONG_CHAT_TURNS - 1);
    assert.equal(G.takeRule(`node "${TASK}" take --run new`, 'short'), null);
    assert.equal(G.takeRule(`node "${root}/bin/wk-takeover.mjs" brief --handoff --engine antigravity --consume`, 'long'), null, 'a handoff is not a take');
  });
});

test('takeRule: a second take in the same chat is refused once the first one took a task; a refused take (nothing taken) may be retried', () => {
  const { wk } = home();
  withHome(wk, () => {
    const cmd = `node "${TASK}" take --run new`;
    assert.equal(G.takeRule(cmd, 'c1'), null, 'first take');
    assert.equal(G.tookInChat('c1'), false, 'nothing taken yet (exit 5 or 7)');
    assert.equal(G.takeRule(cmd, 'c1'), null, 'retry after a take that took nothing');
    takenTask(wk, '20261206-090000-a', new Date().toISOString());
    assert.equal(G.tookInChat('c1'), true);
    assert.match(G.takeRule(cmd, 'c1') || '', /this chat already took a task\. One task per chat: reply with one line and stop\./);
    assert.equal(G.takeRule(cmd, 'c2'), null, 'another chat may take');
    // a task taken long after this chat's take call is someone else's
    const { wk: wk2 } = home();
    withHome(wk2, () => {
      fs.writeFileSync(path.join(wk2, 'gemini', 'takes.jsonl'), JSON.stringify({ at: '2026-12-06T09:00:00Z', conversation_id: 'old' }) + '\n');
      takenTask(wk2, '20261206-100000-b', '2026-12-06T10:00:00Z');
      assert.equal(G.tookInChat('old'), false);
    });
    // P2-302 review: chat A's take was refused (nothing taken); chat B's take 30 s later took a task. The task is B's.
    const { wk: wk3 } = home();
    withHome(wk3, () => {
      fs.writeFileSync(path.join(wk3, 'gemini', 'takes.jsonl'), [{ at: '2026-12-06T09:00:00Z', conversation_id: 'A' }, { at: '2026-12-06T09:00:30Z', conversation_id: 'B' }].map(o => JSON.stringify(o)).join('\n') + '\n');
      takenTask(wk3, '20261206-090031-c', '2026-12-06T09:00:31Z');
      assert.equal(G.tookInChat('A'), false, 'a refused take is not charged with another chat\'s task');
      assert.equal(G.tookInChat('B'), true);
      assert.equal(G.takeRule(`node "${TASK}" take --run new`, 'A'), null, 'A may still take once');
    });
    const lines = fs.readFileSync(path.join(wk, 'gemini', 'takes.jsonl'), 'utf8').trim().split('\n');
    assert.equal(lines.length, 3, 'one line per allowed take call'); assert.equal(fs.statSync(path.join(wk, 'gemini', 'takes.jsonl')).mode & 0o777, 0o600);
  });
});

test('the hook itself refuses a take in a long chat and allows it in a new one (always exit 0)', () => {
  const { base, wk } = home();
  const ws = path.join(base, 'ws'); fs.mkdirSync(ws);
  fs.writeFileSync(path.join(wk, 'antigravity-hook.json'), JSON.stringify({ pass: 'allow', preset: null, policy: null, detected_at: new Date().toISOString(), source: 'flag' }));
  turns(wk, 'conv-long', 12);
  const env = { PATH: process.env.PATH, HOME: path.join(base, 'home'), WK_HOME: wk, TMPDIR: os.tmpdir() };
  const hook = conv => {
    const ev = { conversationId: conv, workspacePaths: [ws], modelName: 'gemini-4-hydrogen-high', hookEventName: 'PreToolUse', toolCall: { id: 't1', name: 'run_command', args: { CommandLine: `"${process.execPath}" "${TASK}" take --run new`, Cwd: ws } }, stepIdx: 3, cwd: ws };
    const r = spawnSync(process.execPath, [path.join(root, 'bin', 'wk-guard-agy.mjs')], { input: JSON.stringify(ev), env, encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout);
  };
  const long = hook('conv-long');
  assert.equal(long.decision, 'deny'); assert.match(long.reason, /this chat is already long \(12 turns\)/);
  const fresh = hook('conv-new');
  assert.notEqual(fresh.decision, 'deny', JSON.stringify(fresh));
});
