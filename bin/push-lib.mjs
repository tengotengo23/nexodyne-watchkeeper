// push-lib (P2-295): phone reminders as Web Push. Node built-ins only.
// The Mac keeps a VAPID key pair (P-256, RFC 8292) in a 0600 file under ~/.wk; only its public key ever leaves the Mac (in the
// pushed model, so the page can subscribe). Each reminder is encrypted for the phone with aes128gcm (RFC 8291 / RFC 8188): the
// push service carries bytes it cannot read. Subscriptions live in remote-push.json (0600): at most 5, each endpoint checked
// against the allowlist below (https, port 443, no IP literals, known push services only). A 404 or 410 from the push service
// removes that subscription. The sender takes an injectable request function, so tests never touch the network.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import https from 'node:https';
import crypto from 'node:crypto';
import { wkHome, writePrivate, readJsonFile, b64u, fromB64u } from './remote-lib.mjs';

export const PUSH_FILES = {
  push: () => path.join(wkHome(), 'remote-push.json'),
  vapid: () => path.join(wkHome(), 'remote-vapid.json'),
};
export const MAX_SUBS = 5;
export const ENDPOINT_MAX = 2048;
// Push services the page's browsers use: Apple (Safari, iPhone Home Screen apps), Google (Chrome), Mozilla (Firefox), Microsoft (Edge)
export const PUSH_HOSTS = Object.freeze({ suffix: ['.push.apple.com', '.notify.windows.com'], exact: ['fcm.googleapis.com', 'updates.push.services.mozilla.com'] });

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const B64U = /^[A-Za-z0-9_-]+$/;

// ------------------------------------------------------------------ endpoint and subscription rules
// null when the endpoint may be used, otherwise a plain reason
export function endpointProblem(endpoint) {
  if (typeof endpoint !== 'string' || !endpoint || endpoint.length > ENDPOINT_MAX) return 'The push address is missing or too long.';
  if (/[\s\u0000-\u001f\u007f]/.test(endpoint)) return 'The push address has spaces or control characters.';
  let u; try { u = new URL(endpoint); } catch { return 'The push address is not a web address.'; }
  if (u.protocol !== 'https:') return 'The push address must use https.';
  if (u.username || u.password) return 'The push address must not carry a user name or password.';
  if (u.port && u.port !== '443') return 'The push address must use port 443.';
  const host = u.hostname.toLowerCase();
  if (!host || net.isIP(host.replace(/^\[|\]$/g, '')) || /^[0-9.]+$/.test(host) || host.startsWith('[')) return 'The push address must be a host name, not an IP address.';
  const ok = PUSH_HOSTS.exact.includes(host) || PUSH_HOSTS.suffix.some(s => host.endsWith(s) && host.length > s.length && /^[a-z0-9.-]+$/.test(host));
  if (!ok) return `The push service ${host} is not one Watchkeeper sends to (Apple, Google, Mozilla or Microsoft only).`;
  return null;
}
// A browser's PushSubscription.toJSON(): { endpoint, keys: { p256dh, auth } } (expirationTime may be there and is ignored)
export function checkSubscription(s) {
  if (!isObj(s) || !isObj(s.keys)) return 'The phone did not send a push subscription.';
  if (!Object.keys(s).every(k => ['endpoint', 'keys', 'expirationTime'].includes(k))) return 'The push subscription has extra fields.';
  if ('expirationTime' in s && s.expirationTime !== null && !Number.isSafeInteger(s.expirationTime)) return 'The push subscription has a bad expiry.';
  if (!Object.keys(s.keys).every(k => ['p256dh', 'auth'].includes(k))) return 'The push subscription keys have extra fields.';
  const bad = endpointProblem(s.endpoint); if (bad) return bad;
  const { p256dh, auth } = s.keys;
  if (typeof p256dh !== 'string' || !B64U.test(p256dh) || p256dh.length > 100) return 'The phone key is not valid.';
  if (typeof auth !== 'string' || !B64U.test(auth) || auth.length > 40) return 'The phone secret is not valid.';
  let pk, as; try { pk = fromB64u(p256dh); as = fromB64u(auth); } catch { return 'The phone key is not valid.'; }
  if (pk.length !== 65 || pk[0] !== 4) return 'The phone key is not a P-256 key.';
  if (as.length !== 16) return 'The phone secret must be 16 bytes.';
  try { const e = crypto.createECDH('prime256v1'); e.generateKeys(); e.computeSecret(pk); } catch { return 'The phone key is not on the P-256 curve.'; }
  return null;
}

// ------------------------------------------------------------------ the VAPID key (made once, kept on the Mac)
function jwkFromRaw(d, pub) {
  return { kty: 'EC', crv: 'P-256', d: b64u(d), x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) };
}
// { publicKey (65-byte uncompressed point, base64url), privateKey (KeyObject) }; makes and stores the pair on first use.
export function vapidKeys({ file = PUSH_FILES.vapid(), create = true } = {}) {
  const j = readJsonFile(file, null);
  if (j && typeof j.d === 'string' && typeof j.x === 'string' && typeof j.y === 'string') {
    try {
      const privateKey = crypto.createPrivateKey({ key: { kty: 'EC', crv: 'P-256', d: j.d, x: j.x, y: j.y }, format: 'jwk' });
      return { publicKey: b64u(Buffer.concat([Buffer.from([4]), fromB64u(j.x), fromB64u(j.y)])), privateKey };
    } catch { /* a broken file is replaced below */ }
  }
  if (!create) return null;
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const jwk = jwkFromRaw(ecdh.getPrivateKey(), ecdh.getPublicKey());
  writePrivate(file, JSON.stringify({ v: 1, ...jwk, made_at: new Date().toISOString() }) + '\n');
  return vapidKeys({ file, create: false });
}
// The public key only, or '' when none was made yet (never makes one: the model build must not write files)
export function vapidPublicKey(file = PUSH_FILES.vapid()) { const k = vapidKeys({ file, create: false }); return k ? k.publicKey : ''; }

// RFC 8292: a JWT (ES256) for the push service's origin, at most 24 hours; the Authorization header carries it with the public key
export function vapidJwt({ endpoint, subject, privateKey, now = Date.now(), ttlSec = 12 * 3600 }) {
  const aud = new URL(endpoint).origin;
  const enc = o => b64u(Buffer.from(JSON.stringify(o), 'utf8'));
  const body = `${enc({ typ: 'JWT', alg: 'ES256' })}.${enc({ aud, exp: Math.floor(now / 1000) + Math.min(ttlSec, 24 * 3600), sub: subject })}`;
  const sig = crypto.sign('sha256', Buffer.from(body), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `${body}.${b64u(sig)}`;
}
export const vapidHeader = (jwt, publicKey) => `vapid t=${jwt}, k=${publicKey}`;

// ------------------------------------------------------------------ RFC 8291 encryption (one aes128gcm record)
// ua: { p256dh, auth } base64url; asKey and salt may be given (tests use the RFC's Appendix A values); otherwise random.
export function encrypt(plaintext, ua, { asPrivate, salt, rs = 4096 } = {}) {
  const uaPublic = fromB64u(ua.p256dh), authSecret = fromB64u(ua.auth);
  const ecdh = crypto.createECDH('prime256v1');
  if (asPrivate) ecdh.setPrivateKey(Buffer.isBuffer(asPrivate) ? asPrivate : fromB64u(asPrivate)); else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(uaPublic);
  salt = salt ? (Buffer.isBuffer(salt) ? salt : fromB64u(salt)) : crypto.randomBytes(16);
  const hkdf = (ikm, s, info, len) => Buffer.from(crypto.hkdfSync('sha256', ikm, s, info, len));
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), uaPublic, asPublic]);
  const ikm = hkdf(ecdhSecret, authSecret, keyInfo, 32);
  const cek = hkdf(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16);
  const nonce = hkdf(ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12);
  const data = Buffer.concat([Buffer.from(plaintext), Buffer.from([2])]);   // the last (and only) record: delimiter 0x02, no padding
  if (data.length + 16 > rs) throw new Error('The reminder is too long for one record.');
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ct = Buffer.concat([c.update(data), c.final(), c.getAuthTag()]);
  const header = Buffer.alloc(21); salt.copy(header, 0); header.writeUInt32BE(rs, 16); header[20] = asPublic.length;
  return Buffer.concat([header, asPublic, ct]);
}

// ------------------------------------------------------------------ the store
export function readPush(file = PUSH_FILES.push()) {
  const j = readJsonFile(file, {});
  const subs = (Array.isArray(j.subs) ? j.subs : []).filter(s => isObj(s) && !checkSubscription({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }))
    .slice(0, MAX_SUBS).map(s => ({ endpoint: s.endpoint, p256dh: s.p256dh, auth: s.auth, added_at: typeof s.added_at === 'string' ? s.added_at : '' }));
  return { on: j.on === true && subs.length > 0, subs, ...healthFrom(j) };
}
// C-S4: how sending went, kept beside the subscriptions: last_ok_at and failing_since (ms), last_error (a short plain reason,
// never an endpoint or a key), fail_count (sends in a row that reached no phone). A send that reaches a phone clears them.
export const FAIL_LINE_AT = 3;
const REASON = /^[A-Za-z0-9 ,.()'-]{1,80}$/;
function healthFrom(j) {
  const o = isObj(j) ? j : {};
  const t = v => Number.isFinite(v) && v > 0 ? v : 0;
  return {
    last_ok_at: t(o.last_ok_at), failing_since: t(o.failing_since),
    last_error: typeof o.last_error === 'string' && REASON.test(o.last_error) ? o.last_error : '',
    fail_count: Number.isInteger(o.fail_count) && o.fail_count > 0 ? Math.min(o.fail_count, 1e6) : 0,
  };
}
// state: { on, subs } and optionally the health fields; health fields left out keep what the file has.
export function writePush(state, file = PUSH_FILES.push()) {
  const h = { ...healthFrom(readJsonFile(file, {})), ...Object.fromEntries(Object.entries(healthFrom(state)).filter(([k]) => k in state)) };
  writePrivate(file, JSON.stringify({ v: 1, on: state.on === true, subs: state.subs.slice(0, MAX_SUBS), ...h }, null, 2) + '\n');
}
// The one line `wk-remote status` and the panel show after FAIL_LINE_AT failed sends in a row, or '' when sending is fine.
// cmd: the full command that sends a test reminder.
export function failingLine(h, cmd, fmt = localTime) {
  if (!h || !(h.fail_count >= FAIL_LINE_AT)) return '';
  const since = h.failing_since ? fmt(h.failing_since) : 'recently';
  return `Phone reminders are failing since ${since}: ${h.last_error || 'the push service did not take them'}. Run: ${cmd}.`;
}
export const localTime = ms => { const d = new Date(ms), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };
// A plain reason from one failed request: the status code or the network error's code, nothing else
export function failReason(res) {
  const status = res && Number.isInteger(res.status) ? res.status : 0;
  if (status) return `the push service answered ${status}`;
  const code = res && typeof res.error === 'string' && /^[A-Za-z_]{2,24}$/.test(res.error) ? res.error : '';
  if (code === 'timeout') return 'no answer from the push service (timeout)';
  return code ? `no network connection (${code})` : 'no network connection';
}
// Adds (or refreshes) one phone and turns reminders on. Returns { ok, text }.
export function addSubscription(sub, { file = PUSH_FILES.push(), now = Date.now() } = {}) {
  const bad = checkSubscription(sub); if (bad) return { ok: false, text: bad };
  const st = readPush(file);
  const rest = st.subs.filter(s => s.endpoint !== sub.endpoint);
  if (rest.length >= MAX_SUBS) return { ok: false, text: `Reminders go to at most ${MAX_SUBS} phones. Turn one off first.` };
  rest.push({ endpoint: sub.endpoint, p256dh: sub.keys.p256dh, auth: sub.keys.auth, added_at: new Date(now).toISOString() });
  writePush({ on: true, subs: rest }, file);
  return { ok: true, text: `Phone reminders are on (${rest.length} phone${rest.length === 1 ? '' : 's'}).` };
}
// Without an endpoint: off for every phone (subscriptions dropped). With one: that phone only.
export function removeSubscription(endpoint, { file = PUSH_FILES.push() } = {}) {
  const st = readPush(file);
  const subs = endpoint ? st.subs.filter(s => s.endpoint !== endpoint) : [];
  writePush({ on: subs.length > 0, subs }, file);
  return { ok: true, text: subs.length ? `That phone gets no more reminders (${subs.length} still do).` : 'Phone reminders are off.' };
}
// What `wk-remote status` and the pushed model may show: never an endpoint or a key
export function pushSummary(file = PUSH_FILES.push(), vapidFile = PUSH_FILES.vapid()) {
  const st = readPush(file);
  return { on: st.on, phones: st.subs.length, public_key: vapidPublicKey(vapidFile) };
}

// ------------------------------------------------------------------ sending
// The default request: one https POST, no redirects followed, 15 s timeout. Resolves { status }.
export function httpsRequest(url, { headers, body, timeoutMs = 15000 }) {
  return new Promise((resolve) => {
    let done = false; const end = v => { if (!done) { done = true; resolve(v); } };
    try {
      const req = https.request(url, { method: 'POST', headers: { ...headers, 'Content-Length': body.length }, timeout: timeoutMs }, (res) => {
        res.resume(); res.on('end', () => end({ status: res.statusCode || 0 })); res.on('error', () => end({ status: res.statusCode || 0 }));
      });
      req.on('timeout', () => { req.destroy(); end({ status: 0, error: 'timeout' }); });
      req.on('error', (e) => end({ status: 0, error: e.code || 'network' }));
      req.end(body);
    } catch (e) { end({ status: 0, error: 'bad request' }); }
  });
}
// msg: { title, body, tag? } (kept short: no secrets, no file paths; the caller builds it from counts). subject: the VAPID contact
// (an https origin or mailto:). Returns { sent, removed, failed }. A 404 or 410 drops that phone; other failures keep it.
export async function sendAll(msg, { request = httpsRequest, subject, file = PUSH_FILES.push(), vapidFile = PUSH_FILES.vapid(), now = Date.now(), ttl = 6 * 3600 } = {}) {
  const st = readPush(file);
  const out = { sent: 0, removed: 0, failed: 0 };
  if (!st.subs.length) return out;
  const keys = vapidKeys({ file: vapidFile });
  const payload = Buffer.from(JSON.stringify({ title: String(msg.title || 'Watchkeeper').slice(0, 80), body: String(msg.body || '').slice(0, 240), ...(msg.tag ? { tag: String(msg.tag).slice(0, 40) } : {}) }), 'utf8');
  const keep = [];
  let reason = '';
  for (const s of st.subs) {
    if (endpointProblem(s.endpoint)) { out.removed++; continue; }
    let res;
    try {
      const body = encrypt(payload, { p256dh: s.p256dh, auth: s.auth });
      const jwt = vapidJwt({ endpoint: s.endpoint, subject: subject || 'mailto:watchkeeper@localhost', privateKey: keys.privateKey, now });
      res = await request(s.endpoint, { headers: { TTL: String(ttl), Urgency: 'normal', 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', Authorization: vapidHeader(jwt, keys.publicKey) }, body });
    } catch { res = { status: 0, error: 'bad request' }; }
    const status = res && Number.isInteger(res.status) ? res.status : 0;
    if (status === 404 || status === 410) { out.removed++; continue; }
    keep.push(s);
    if (status >= 200 && status < 300) out.sent++; else { out.failed++; reason = reason || failReason(res); }
  }
  // C-S4: one success clears the failing state; a send that reached no phone counts one more failure (a removal alone does not)
  const health = out.sent ? { last_ok_at: now, failing_since: 0, last_error: '', fail_count: 0 }
    : out.failed ? { failing_since: st.failing_since || now, last_error: reason, fail_count: st.fail_count + 1 } : {};
  if (out.removed || out.sent || out.failed) writePush({ on: st.on && keep.length > 0, subs: keep, ...health }, file);
  return out;
}
