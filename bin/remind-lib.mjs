// remind-lib (P2-295): when Watchkeeper reminds the owner's phone. Pure: no files, no clock, no network; the caller passes the
// time and the state and stores the state it gets back. The reminder says only counts ("2 things wait for you: 1 question,
// 1 suggestion"), never a title, a file name or a path.
// Rules
// - "Needs the owner" = the cards in the panel's waiting section that wait for an answer: suggestions that are questions, pending
//   removals, open questions (also those that wait for the owner). Information lines never count.
// - Only what is new sends a reminder; everything new at one decision goes in one message (a batch), and reminders are at least
//   GAP_MIN minutes apart: what arrives inside the gap waits and goes with the next one.
// - Quiet hours 22:00 to 08:00 (the Mac's local time): nothing is sent; what arrives is held and sent once at 08:00.
// - A daily digest at 10:00 when anything still waits, once a day.
// - At most DAILY_CAP reminders a day (the digest counts); what is over the cap is held to the next morning.
export const QUIET_FROM = 22, QUIET_TO = 8, DIGEST_HOUR = 10, DAILY_CAP = 8, GAP_MIN = 15;
const KINDS = { q: ['question', 'questions'], s: ['suggestion', 'suggestions'], r: ['removal', 'removals'] };

// Local calendar parts of a time; injectable so tests do not depend on the machine's time zone
export const localParts = (ms) => { const d = new Date(ms); return { day: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`, hour: d.getHours() }; };
export const utcParts = (ms) => { const d = new Date(ms); return { day: d.toISOString().slice(0, 10), hour: d.getUTCHours() }; };

// From the pushed model (wk-remote buildModel, the same shape the panel's waiting section renders): one entry per card that waits
// for an answer, id stable per card. Every open suggestion waits for OK / Not now / No; every open question for an answer. Pending
// worktree removals are not in the pushed model (the panel adds them on the Mac), so the caller may pass them; done ones never count.
export function needsFromModel(model, removals) {
  const out = [], m = model && typeof model === 'object' ? model : {};
  const qs = m.questions && Array.isArray(m.questions.items) ? m.questions.items : [];
  const ss = m.suggestions && Array.isArray(m.suggestions.items) ? m.suggestions.items : [];
  const rs = Array.isArray(removals) ? removals : Array.isArray(m.removals) ? m.removals : [];
  for (const q of qs) if (q && q.n != null) out.push({ id: `q:${q.n}:${q.h || ''}`, kind: 'q' });
  for (const s of ss) if (s && typeof s.id === 'string' && s.id) out.push({ id: `s:${s.id}`, kind: 's' });
  for (const r of rs) if (r && !r.done && typeof r.task_id === 'string' && r.task_id) out.push({ id: `r:${r.task_id}`, kind: 'r' });
  return out;
}

export const emptyState = () => ({ v: 1, day: '', sent_today: 0, digest_day: '', seen: [], held: [], last_sent_at: 0, retry_at: 0 });
function clean(st) {
  const e = emptyState();
  if (!st || typeof st !== 'object') return e;
  return {
    v: 1, day: typeof st.day === 'string' ? st.day : '', sent_today: Number.isInteger(st.sent_today) ? st.sent_today : 0,
    digest_day: typeof st.digest_day === 'string' ? st.digest_day : '',
    seen: Array.isArray(st.seen) ? st.seen.filter(x => typeof x === 'string').slice(-500) : [],
    held: Array.isArray(st.held) ? st.held.filter(x => typeof x === 'string').slice(-500) : [],
    last_sent_at: Number.isFinite(st.last_sent_at) ? st.last_sent_at : 0,
    retry_at: Number.isFinite(st.retry_at) && st.retry_at > 0 ? st.retry_at : 0,
  };
}
// The owner's settings (remote.json "reminders"), each checked; anything missing or out of range keeps the default.
// quiet: [from, to] hours 0-23 (from === to: no quiet hours); digest_hour: 0-23, or false for no digest; max_per_day: 1-50.
const hourOk = v => Number.isInteger(v) && v >= 0 && v <= 23;
export function settingsFrom(r) {
  const o = r && typeof r === 'object' ? r : {};
  const q = Array.isArray(o.quiet) && o.quiet.length === 2 && o.quiet.every(hourOk) ? o.quiet : [QUIET_FROM, QUIET_TO];
  const digest = o.digest_hour === false ? null : hourOk(o.digest_hour) ? o.digest_hour : DIGEST_HOUR;
  const cap = Number.isInteger(o.max_per_day) && o.max_per_day >= 1 && o.max_per_day <= 50 ? o.max_per_day : DAILY_CAP;
  return { quietFrom: q[0], quietTo: q[1], digestHour: digest, cap };
}
const quietAt = (h, f, t) => f === t ? false : f > t ? (h >= f || h < t) : (h >= f && h < t);
function countText(items) {
  const n = { q: 0, s: 0, r: 0 };
  for (const i of items) n[i.kind] = (n[i.kind] || 0) + 1;
  const parts = Object.keys(KINDS).filter(k => n[k]).map(k => `${n[k]} ${KINDS[k][n[k] === 1 ? 0 : 1]}`);
  return parts.join(', ');
}
const things = n => `${n} ${n === 1 ? 'thing waits' : 'things wait'}`;

// needs: [{id, kind}] now; state: what the last call returned (or nothing); now: ms; parts: localParts by default;
// settings: remote.json "reminders" (see settingsFrom), optional.
// Returns { send: null | {title, body, tag, kind:'new'|'digest', count}, state, reason }.
export function decide({ needs, state, now, parts = localParts, settings }) {
  const st = clean(state);
  const cfg = settingsFrom(settings);
  const { day, hour } = parts(now);
  if (st.day !== day) { st.day = day; st.sent_today = 0; }
  // C-N1: a time in the future (a clock set back, a hand-edited file) counts as never sent, so it cannot silence reminders
  if (st.last_sent_at > now) st.last_sent_at = 0;
  if (st.retry_at > now + GAP_MIN * 60000) st.retry_at = 0;
  if (st.retry_at && st.retry_at <= now) st.retry_at = 0;
  const waitRetry = st.retry_at > now;   // C-S3: the last try reached no phone; the next waits for the gap
  const list = (Array.isArray(needs) ? needs : []).filter(i => i && typeof i.id === 'string' && KINDS[i.kind]);
  const ids = new Set(list.map(i => i.id));
  // what was answered meanwhile is forgotten (and if it comes back, it is new again)
  st.seen = st.seen.filter(id => ids.has(id));
  st.held = st.held.filter(id => ids.has(id));
  const fresh = list.filter(i => !st.seen.includes(i.id) && !st.held.includes(i.id)).map(i => i.id);
  st.held.push(...fresh);
  const done = (reason, send = null) => ({ send, state: st, reason });

  if (quietAt(hour, cfg.quietFrom, cfg.quietTo)) return done(st.held.length ? `quiet hours: held until ${String(cfg.quietTo).padStart(2, '0')}:00` : 'quiet hours');
  if (st.sent_today >= cfg.cap) return done(st.held.length ? 'daily cap reached: held until tomorrow' : 'daily cap reached');

  const mark = (send) => { st.sent_today++; st.last_sent_at = now; return send; };
  if (st.held.length) {
    if (waitRetry || (st.last_sent_at && now - st.last_sent_at < GAP_MIN * 60000)) return done('batching: waits for the gap');
    const items = list.filter(i => st.held.includes(i.id));
    st.seen.push(...st.held); st.held = [];
    const send = { title: 'Watchkeeper', body: `${things(items.length)} for you: ${countText(items)}.`, tag: 'wk-waiting', kind: 'new', count: items.length };
    if (cfg.digestHour !== null && hour >= cfg.digestHour && st.digest_day !== day) st.digest_day = day;   // this message already says what waits: no second digest today
    return done('new', mark(send));
  }
  if (cfg.digestHour !== null && hour >= cfg.digestHour && st.digest_day !== day && list.length && !waitRetry) {
    st.digest_day = day;
    return done('digest', mark({ title: 'Watchkeeper', body: `Daily reminder: ${things(list.length)} for you (${countText(list)}).`, tag: 'wk-digest', kind: 'digest', count: list.length }));
  }
  return done('nothing new');
}

// C-S3: the state to keep when decide() chose a message but no phone got it (sent === 0): nothing counts as reminded or sent
// today. What was about to go stays held (so it goes with the next try), the digest stays due, and the next try waits GAP_MIN
// minutes (retry_at). state: what decide() was given; out: what it returned.
export function unsentState({ state, out, now }) {
  const before = clean(state), st = clean(out && out.state);
  const moved = st.seen.filter(id => !before.seen.includes(id));
  st.seen = st.seen.filter(id => before.seen.includes(id));
  st.held = [...new Set([...st.held, ...moved])];
  st.sent_today = before.day === st.day ? before.sent_today : 0;
  st.last_sent_at = before.last_sent_at > now ? 0 : before.last_sent_at;
  st.digest_day = before.digest_day;
  st.retry_at = now + GAP_MIN * 60000;
  return st;
}
