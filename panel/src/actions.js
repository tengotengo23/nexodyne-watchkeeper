'use strict';
// The W panel's actions (P2-227: moved out of extension.js, behaviour unchanged). Plain Node, no vscode: the Antigravity panel
// and wk-remote (the phone, after the Mac checked its signature) call the same code. Each returns
// { ok, text, cleared, where, extra, refresh }: what to say, under which section, and whether to read the data again.
const path = require('path');
const fs = require('fs');
const D = require('./data');

const MONEY_NOTE = 'About money, legal wording or an account. Press OK again to confirm.';
const res = (ok, text, { cleared = false, where, extra = {}, refresh = true } = {}) => ({ ok, text, cleared, where, extra, refresh });

// Answer through nx (re-read first: the question must still be open), or hide it for 24 hours.
// The folder is only ever "orchestration" in <dataDir>/remote.json (D.questionsDir), never one from a workspace.
// m: { cmd: 'answerQuestion' | 'laterQuestion', n, text?, useRecommended?, confirmed?, expect?(q), changedText? }
async function question(paths, m) {
  const orch = D.questionsDir(paths.dataDir, paths.home), n = m.n, w = { n };
  const q = D.findOpenQuestion(orch, n);
  if (!q) return res(false, `Q${n} is no longer open. Nothing was sent.`, { where: 'waiting', extra: w });
  // the phone's bridge passes expect: the question read here, the one nx answers, must still be the one the phone showed
  if (typeof m.expect === 'function' && !m.expect(q)) return res(false, m.changedText || `Q${n} has changed. Nothing was sent.`, { where: 'waiting', extra: w });
  if (m.cmd === 'laterQuestion') {
    D.setLater(paths.dataDir, n);
    try { D.appendInbox(paths.dataDir, 'decision', { ref: `Q${n}`, choice: 'later', title: q.text }); } catch { /* the hide still holds */ }
    return res(true, `Q${n} is hidden for 24 hours.`, { where: 'waiting', extra: w });
  }
  let text = m.text;
  if (m.useRecommended) {
    if (!q.rec) return res(false, `Q${n} has no recommended answer. Use Answer… to write one.`, { where: 'waiting', extra: w, refresh: false });
    if (q.money && !m.confirmed) return res(false, MONEY_NOTE, { where: 'waiting', extra: w, refresh: false });
    text = D.okAnswer(q.rec);
  }
  const r = await D.answerQuestion(orch, n, text);
  if (!r.ok) return res(false, `Q${n} was not answered: ${r.out || r.err || 'the answer script did not record it'}.`, { where: 'waiting', extra: w });
  let saved = true;
  try { D.appendInbox(paths.dataDir, 'decision', { ref: `Q${n}`, choice: m.useRecommended ? 'ok' : 'answer', title: q.text, text }); } catch { saved = false; }
  return res(true, `Answered Q${n}.${saved ? '' : ' The copy for the inbox could not be saved.'}`, { cleared: true, where: 'waiting', extra: w });
}

// The plugin's wk-suggest records the choice (and runs a merge or discard for a task-merge item); nothing in the suggestion runs.
// m: { id, choice, text?, confirmed? }; merging: a Set shared by the caller; onMerging(id, on) shows "Merging…".
async function suggestion(paths, m, { merging = new Set(), onMerging = () => {} } = {}) {
  const s = D.findOpenSuggestion(paths.dataDir, m.id);
  if (!s) return res(false, 'That suggestion is already decided or gone.', { where: 'waiting' });
  if (m.choice === 'ok' && s.money && !m.confirmed) return res(false, MONEY_NOTE, { where: 'waiting', refresh: false });
  if (merging.has(m.id)) return res(false, 'That is still being merged. Please wait.', { where: 'waiting', refresh: false });
  // the merge can take minutes: the page shows "Merging…" and disabled buttons until the answer comes
  merging.add(m.id);
  onMerging(m.id, true);
  let r;
  try { r = await D.decideSuggestion(paths.pluginPath, paths.dataDir, m.id, m.choice, m.text); } finally {
    merging.delete(m.id);
    onMerging(m.id, false);
  }
  // wk-suggest says "Already merged." when the task was settled somewhere else: the item is cleared and the reply shown under it
  if (r.ok && /^Already\b/.test(r.out)) return res(true, r.out, { where: 'waiting' });
  if (!r.ok) return res(false, `That did not work: ${r.err || r.out || 'the suggestion command failed'}. Nothing else was changed.`, { where: 'waiting' });
  const said = { ok: s.action === 'task-merge' ? 'Going ahead with the merge.' : 'Going ahead.', later: 'Hidden for 24 hours.', no: s.action === 'task-merge' ? 'Declined: the change is set aside.' : 'Declined.' }[m.choice];
  return res(true, r.out ? `${said} ${r.out}` : said, { where: 'waiting' });
}

// P2-295: "Go-ahead to all". One press approves every waiting card the single-card buttons could approve with one press:
// a suggestion with OK, a question with its recommended answer, a worktree removal with OK. Each goes through the same code
// as its own button (question, suggestion, the removal decision), so every check those make still holds. Money and legal
// cards, questions that wait for the owner and questions with no recommended answer are left, and named.
// The cards are read again here, never taken from the page. opts:
//   now; removals (pending rows; the panel passes them) and decideRemoval(id) -> {ok, message};
//   only: [{t:'s'|'q'|'r', id, h}] from the phone, with same(t, card, h): only listed cards whose hash still matches go ahead;
//   drawn: true when the list is the one the panel drew (P2-295 fix C-S1): every card still left is named, a card that arrived
//     after the page was drawn is left as "new since you looked", and a listed removal may go ahead (the panel is on the Mac);
//   merging, onMerging: as for suggestion(). A card already being merged counts as on its way (C-N4), not as a failure.
async function approveAll(paths, opts = {}) {
  const R = require('./render');
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  let questions = [], suggestions = [];
  try {
    const orch = D.questionsDir(paths.dataDir, paths.home);
    questions = orch ? D.readQuestions(orch, now, D.readPanelState(paths.dataDir).later).items : [];
  } catch { questions = []; }
  try { suggestions = D.readSuggestions(paths.dataDir, now).items; } catch { suggestions = []; }
  const removals = Array.isArray(opts.removals) && typeof opts.decideRemoval === 'function' ? opts.removals : [];
  const split = R.goAheadSplit({ questions, suggestions, removals });
  let todo = split.ok;
  let left = split.left.slice();
  if (Array.isArray(opts.only)) {
    const drawn = opts.drawn === true;
    const want = new Map(opts.only.map(x => [`${x.t}:${x.id}`, x]));
    // the phone's answer names only the cards the phone sent; the panel's names every card still left
    if (!drawn) left = left.filter(x => want.has(`${x.t}:${x.id}`));
    const same = typeof opts.same === 'function' ? opts.same : () => false;
    todo = [];
    for (const x of split.ok) {
      const w = want.get(`${x.t}:${x.id}`);
      if (!w) { if (drawn) left.push({ t: x.t, id: x.id, reason: 'new since you looked' }); continue; }
      want.delete(`${x.t}:${x.id}`);
      if (x.t === 'r' && !drawn) left.push({ t: x.t, id: x.id, reason: 'removal, only on the Mac' });
      else if (same(x.t, x.obj, w.h)) todo.push(x);
      else left.push({ t: x.t, id: x.id, reason: 'changed, not approved' });
    }
    // asked for but no longer approvable here: gone or decided (a card that turned into money or legal keeps that reason)
    const named = new Set(left.map(x => `${x.t}:${x.id}`));
    for (const [k, w] of want) if (!named.has(k)) left.push({ t: w.t, id: String(w.id), reason: w.t === 'r' ? 'removal, only on the Mac' : 'changed, not approved' });
  }
  let approved = 0, onWay = 0;
  const merging = opts.merging instanceof Set ? opts.merging : new Set();
  const order = { s: 0, r: 1, q: 2 };
  todo.sort((a, b) => order[a.t] - order[b.t]);
  for (const x of todo) {
    let r;
    // already being merged (its own OK was pressed a moment ago): on its way, not a failure
    if (x.t === 's' && merging.has(x.id)) { onWay++; continue; }
    try {
      if (x.t === 's') r = await suggestion(paths, { id: x.id, choice: 'ok' }, { merging, onMerging: opts.onMerging });
      else if (x.t === 'q') r = await question(paths, { cmd: 'answerQuestion', n: x.id, useRecommended: true });
      else { const d = await opts.decideRemoval(x.id); r = { ok: !!(d && d.ok) }; }
    } catch { r = { ok: false }; }
    if (r && r.ok) approved++;
    else if (r && /still being merged/.test(r.text || '')) onWay++;
    else left.push({ t: x.t, id: x.id, reason: 'did not work' });
  }
  const reasons = R.leftReasons(left);
  return res(true, `Approved ${approved}.${onWay ? ` Already on its way: ${onWay}.` : ''} Left for you: ${left.length}${left.length ? ` (${reasons})` : ''}.`,
    { where: 'waiting', cleared: approved > 0, extra: { approved, onWay, left: left.length, reasons: left.map(x => ({ t: x.t, id: x.id, reason: x.reason })) } });
}

// P2-295 fix C-S1: the list the panel's page sends with "Go-ahead to all" (the cards it drew, each with its hash).
const DRAWN_ID = { s: /^S-\d{8}-\d{6}-[0-9a-f]{4}$/, q: /^[1-9]\d{0,5}$/, r: /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/ };
function validDrawnItems(items) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 200) return false;
  return items.every(x => x && typeof x === 'object' && Object.prototype.hasOwnProperty.call(DRAWN_ID, x.t) && typeof x.id === 'string'
    && DRAWN_ID[x.t].test(x.id) && typeof x.h === 'string' && /^[0-9a-f]{16}$/.test(x.h));
}

// m: { kind: 'recommendation' | 'rule', text }
function send(paths, m) {
  D.appendInbox(paths.dataDir, m.kind, m.text);
  return res(true, m.kind === 'rule'
    ? 'Saved as a proposed rule change in ~/.wk/owner-inbox.jsonl. No session reads it by itself: ask Claude Code to read that file, make the change, and approve it in that chat.'
    : 'Saved as a recommendation.', { cleared: true });
}

// m: { title, text, kind, test? }; repo: the folder the task is for.
async function task(paths, m, repo) {
  const r = await D.addTask(paths.pluginPath, paths.dataDir, { repo, title: m.title, text: m.text, kind: m.kind, test: m.test });
  if (!r.ok) return res(false, `The task was not added: ${r.err || 'the task command did not work'}.`, { where: 'task', refresh: false });
  return res(true, 'Added to Gemini\'s queue. Gemini takes it when you type /wk-take-task in Antigravity, or at the next automation run.', { cleared: true, where: 'task' });
}

// P2-295: Undo for a merge Watchkeeper made by itself. The program's own sentence is shown under the row, on success and on refusal.
async function undoTask(paths, m) {
  const r = await D.undoTask(paths.pluginPath, paths.dataDir, m.id);
  const said = (r.out || r.err || '').trim().split('\n').filter(Boolean).slice(0, 2).join(' ');
  if (!r.ok) return res(false, said ? `Not undone: ${said}` : 'Not undone: the undo command did not work. Nothing was changed.', { where: 'gemini' });
  return res(true, said || 'Undone.', { where: 'gemini' });
}

// The stop switch (the kill file). Asking first is the host's job (a modal in the panel, a fresh passkey on the phone).
function stopSwitch(paths, on) {
  D.setKill(D.killFilePath(paths.pluginPath, paths.home), on);
  return res(true, on ? 'Wake-ups stopped. The kill switch is on.' : 'Wake-ups are allowed again.');
}

async function installAsk(paths) {
  const r = await D.installAsk(paths.pluginPath);
  return res(r.ok, r.ok ? `${r.text} Gemini can ask from its next conversation.` : r.text);
}

// ---------------------------------------------------------------- P2-227: jobs and the phone, through the plugin's own scripts
const script = (paths, name) => path.join(paths.pluginPath, 'bin', name);
const hasScript = (paths, name) => { try { return fs.statSync(script(paths, name)).isFile(); } catch { return false; } };
// The scripts' own settings pass through when set (the claude binary, the job limits); nothing else of this process's environment does.
const PASS = ['WK_CLAUDE_BIN', 'WK_AGY_BIN', 'WK_CARBON_FALLBACK', 'WK_JOB_FREE_MB', 'WK_JOB_PACE_PCT', 'WK_JOB_WALL_MS', 'WK_JOB_KILL_MS', 'WK_SSH_KEYGEN', 'WK_LAUNCHCTL', 'REPROMPT_SKILL_VAULT_DIR'];
function runScript(paths, name, args, { timeoutMs = 20000 } = {}) {
  if (!hasScript(paths, name)) return Promise.resolve({ ok: false, out: '', err: `the plugin has no bin/${name} yet` });
  const pass = {}; for (const k of PASS) if (typeof process.env[k] === 'string' && process.env[k]) pass[k] = process.env[k];
  return D.run(process.execPath, [script(paths, name), ...args], { cwd: paths.pluginPath, env: D.childEnv({ ...pass, WK_HOME: paths.dataDir }), timeoutMs });
}
const said = (r, fallback) => r.ok ? (r.out || fallback) : (r.err || r.out || fallback);

// m: { project, prompt, model, mode, max_turns? }
async function jobStart(paths, m, from = 'panel') {
  const args = ['start', '--project', m.project, '--model', m.model, '--mode', m.mode, '--from', from, '--prompt', m.prompt, ...(m.max_turns ? ['--max-turns', String(m.max_turns)] : [])];
  const r = await runScript(paths, 'wk-job.mjs', args);
  return res(r.ok, said(r, r.ok ? 'Started.' : 'The job did not start.'), { cleared: r.ok, where: 'jobs' });
}
async function jobReply(paths, m) {
  const r = await runScript(paths, 'wk-job.mjs', ['reply', m.job, '--prompt', m.prompt]);
  return res(r.ok, said(r, r.ok ? 'Sent.' : 'The reply was not sent.'), { cleared: r.ok, where: 'jobs', extra: { job: m.job } });
}
async function jobStop(paths, m) {
  const r = await runScript(paths, 'wk-job.mjs', ['stop', m.job]);
  return res(r.ok, said(r, r.ok ? 'Stopping.' : 'The job was not stopped.'), { where: 'jobs', extra: { job: m.job } });
}
async function phoneKey(paths, id, trust) {
  const r = await runScript(paths, 'wk-remote.mjs', [trust ? 'trust' : 'reject', id]);
  return res(r.ok, said(r, r.ok ? 'Done.' : 'That did not work.'), { where: 'phone' });
}
async function phoneControl(paths, on) {
  const r = await runScript(paths, 'wk-remote.mjs', [on ? 'enable' : 'disable']);
  return res(r.ok, said(r, r.ok ? 'Done.' : 'That did not work.'), { where: 'phone' });
}

// P2-277 Bridge: wk-bridge open brings Antigravity to the front in the task's folder and puts /wk-take-task on the clipboard.
// It starts no agent: `open -a Antigravity` and `pbcopy` are all it does.
async function bridgeOpen(paths, taskId) {
  const r = await runScript(paths, 'wk-bridge.mjs', ['open', '--task', taskId, '--json']);
  let line = ''; try { line = String(JSON.parse(String(r.out || '').trim().split('\n').pop() || '{}').line || ''); } catch { /* plain text */ }
  return res(r.ok, r.ok ? (line || 'Antigravity is open. Paste /wk-take-task in its chat.') : said(r, 'Antigravity did not open.'), { where: 'bridge' });
}

async function skillsSync(paths) {
  const r = await runScript(paths, 'wk-skill-sync.mjs', ['run', '--force', '--no-clone'], { timeoutMs: 45000 });
  return res(r.ok, said(r, r.ok ? 'Skills synced.' : 'Skill sync did not work.'), { where: 'skills' });
}

// P2-272 (B): the owner's OK or No for one staged skill source (the slug is checked by data.validateMessage).
async function skillDecide(paths, verb, slug) {
  if (typeof slug !== 'string' || !D.SOURCE_REF.test(slug)) return res(false, 'Unknown skill source.', { where: 'skills' });
  const r = await runScript(paths, 'wk-skill-sync.mjs', [verb, slug], { timeoutMs: 120000 });
  const ok = verb === 'approve' ? 'Approved. Its skills are indexed.' : 'Rejected. Discovery will not add it again.';
  return res(r.ok, said(r, r.ok ? ok : (verb === 'approve' ? 'Approve did not work.' : 'Reject did not work.')), { where: 'skills' });
}
const skillApprove = (paths, slug) => skillDecide(paths, 'approve', slug);
const skillReject = (paths, slug) => skillDecide(paths, 'reject', slug);

// P2-306 (C): hide one radar find; the radar never installs anything, so Dismiss is the only action.
async function radarDismiss(paths, id) {
  if (typeof id !== 'string' || !D.RADAR_ID.test(id)) return res(false, 'Unknown radar find.', { where: 'radar' });
  const r = await runScript(paths, 'wk-radar.mjs', ['dismiss', id], { timeoutMs: 30000 });
  return res(r.ok, said(r, r.ok ? 'Dismissed. The radar will not show it again.' : 'Dismiss did not work.'), { where: 'radar' });
}

// P2-278 (E): the API keys card. The key comes in once (checked by data.validateMessage), goes to the key store through the plugin's
// own lib and is never sent back, logged or kept here: the answer carries only the provider, saved and the last four characters.
// m: { cmd: 'apiKeySave' | 'apiKeyCheck' | 'apiKeyRemove', provider, key? }
async function apiKey(paths, m) {
  const where = 'apikeys', provider = m && m.provider;
  if (!D.API_PROVIDERS.includes(provider)) return res(false, 'Pick Gemini or Claude.', { where, refresh: false });
  let L;
  try { L = await D.apiDriveLib(paths.pluginPath); } catch { L = null; }
  // the review's N3: every answer for a known provider names it, so the webview shows it under that provider's row
  const extra = { provider };
  if (!L) return res(false, 'Update the Watchkeeper plugin to use API keys.', { where, refresh: false, extra });
  const label = L.PROVIDERS[provider].label;
  try {
    if (m.cmd === 'apiKeySave') {
      const bad = L.keyProblem(m.key);
      if (bad) return res(false, bad, { where, cleared: true, refresh: false, extra });
      const r = L.saveKey(provider, m.key);
      return res(true, `${label} key saved, ends in ${r.tail}.`, { where, cleared: true, extra: { provider, saved: true, tail: r.tail } });
    }
    if (m.cmd === 'apiKeyRemove') {
      const r = L.removeKey(provider);
      return res(true, r.removed ? `${label} key removed.` : `No ${label} key was saved.`, { where, extra: { provider, saved: false, tail: null } });
    }
    if (m.cmd === 'apiKeyCheck') {
      const r = await L.checkKey(provider);
      if (!r.saved) return res(false, `${label}: ${L.NO_KEY_MSG}`, { where, extra: { provider, saved: false, tail: null } });
      const line = L.statusLine({ saved: true, tail: r.tail, checked: r.checked, ok: r.ok, text: r.text });
      return res(r.ok === true, `${label}: ${line}`, { where, extra: { provider, saved: true, tail: r.tail } });
    }
  } catch {
    return res(false, `${label}: that did not work. Nothing about the key was shown or logged.`, { where, extra });
  }
  return res(false, 'Unknown action.', { where, refresh: false, extra });
}

module.exports = { approveAll, validDrawnItems, apiKey, bridgeOpen, MONEY_NOTE, question, suggestion, undoTask, send, task, stopSwitch, installAsk, jobStart, jobReply, jobStop, phoneKey, phoneControl, skillsSync, skillApprove, skillReject, radarDismiss };
