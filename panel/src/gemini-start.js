'use strict';
// P2-302: start Gemini's next queued task from the W panel in the Antigravity IDE. The IDE runs no automations (a probe
// schedule never ran there, 6 Dec 2026), so the panel looks at the queue itself: `wk-dispatch next`, local files only, no
// Gemini. When a task waits it offers a notice; the owner's click opens a new Gemini chat and copies the task's prompt.
// Nothing here starts or sends to Gemini: the owner chooses the model, pastes and sends (Google's terms, P2-223), and each
// task gets its own new chat, so no chat grows long (a long chat re-reads its whole history on every model call).

const CHECK_EVERY_MS = 5 * 60 * 1000; // how often the panel looks at the queue while the IDE is open
const FIRST_CHECK_MS = 60 * 1000; // the first look, a minute after the IDE starts
const OFFER_AGAIN_MS = 60 * 60 * 1000; // the same task is offered at most once an hour
const START = 'Start in a new chat';
const LATER = 'Later';
const NEW_CHAT_CMD = 'antigravity.startNewConversation';
const FOCUS_CMD = 'antigravity.toggleChatFocus';

const fs = require('fs');
const path = require('path');

const inAntigravity = cmds => !!cmds && typeof cmds.has === 'function' && cmds.has(NEW_CHAT_CMD);

// The notice is offered only for a task the dispatcher would start now, and once an hour per task.
function mayOffer(offered, next, now) {
  if (!next || next.ok !== true || next.outcome !== 'start' || typeof next.key !== 'string' || !next.key) return false;
  const at = offered.get(next.key);
  return !(Number.isFinite(at) && now - at < OFFER_AGAIN_MS);
}

// Every Antigravity window runs its own copy of the panel, so the offers live in one small file that all of them read
// (P2-302 review): a task is offered once an hour in all windows together, not once per window. Entries older than an
// hour are dropped on reading, so the file stays small.
const offeredFile = dataDir => path.join(dataDir, 'gemini', 'panel-offered.json');
function readOffered(file, now = Date.now()) {
  const m = new Map();
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (j && typeof j === 'object' && !Array.isArray(j)) for (const [k, v] of Object.entries(j)) if (Number.isFinite(v) && v <= now && now - v < OFFER_AGAIN_MS) m.set(k, v);
  } catch { /* no file yet, or a broken one: nothing was offered */ }
  return m;
}
function writeOffered(file, offered) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(offered)) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch { return false; }
}

// The model menu shows names, not IDs: gemini-4-carbon-high reads "Gemini 4 Carbon High". Anything else stays as it is.
function menuName(model) {
  const m = String(model || '').trim();
  if (!/^gemini-[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(m)) return m;
  return m.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

const quote = s => `"${String(s || 'the next task').replace(/\s+/g, ' ').trim().slice(0, 120)}"`;
const offerText = next => `A task waits for Gemini: ${quote(next && next.item && next.item.title)}. Start it in a new chat?`;

function startText({ title, model, opened, mac = process.platform === 'darwin' }) {
  const paste = mac ? 'Cmd+V' : 'Ctrl+V';
  const choose = model ? `choose ${menuName(model)} in the model menu, then ` : '';
  return opened
    ? `A new Gemini chat is open and the prompt for ${quote(title)} is copied. In the chat, ${choose}paste it (${paste}) and send.`
    : `The prompt for ${quote(title)} is copied. Open a new Gemini chat in Antigravity, ${choose}paste it (${paste}) and send.`;
}

// What the panel says when there is nothing to start: the dispatcher's own reason, or why the queue could not be read.
function noStartText(next) {
  if (!next) return 'Could not read Gemini\'s queue.';
  if (next.error) return `Could not read Gemini's queue: ${String(next.error).replace(/[.\s]+$/, '')}.`;
  return next.reason || 'Nothing waits for Gemini.';
}

module.exports = { CHECK_EVERY_MS, FIRST_CHECK_MS, OFFER_AGAIN_MS, START, LATER, NEW_CHAT_CMD, FOCUS_CMD, inAntigravity, mayOffer,
  offeredFile, readOffered, writeOffered, menuName, offerText, startText, noStartText };
