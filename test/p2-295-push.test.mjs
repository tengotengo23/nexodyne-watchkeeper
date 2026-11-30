// P2-295 phone reminders: push-lib (RFC 8291 encryption, RFC 8292 JWT, endpoint allowlist, subscription store, 404/410 removal).
// No network: every send uses an injected request function. WK_HOME is a fresh temp folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'p295-push-'));
process.env.WK_HOME = HOME;
const P = await import('../bin/push-lib.mjs');
const { b64u, fromB64u } = await import('../bin/remote-lib.mjs');

// RFC 8291 Appendix A
const RFC = {
  plaintext: 'When I grow up, I want to be a watermelon',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  asPublic: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};

// A real phone-side key pair, so subscriptions pass the curve check and tests can decrypt what was sent
function phone() {
  const e = crypto.createECDH('prime256v1'); e.generateKeys();
  return { ecdh: e, keys: { p256dh: b64u(e.getPublicKey()), auth: b64u(crypto.randomBytes(16)) } };
}
function decrypt(body, ph) {   // the browser's side of RFC 8291, written independently of push-lib's encrypt
  const salt = body.subarray(0, 16), idlen = body[20], asPub = body.subarray(21, 21 + idlen), ct = body.subarray(21 + idlen);
  const uaPub = ph.ecdh.getPublicKey(), secret = ph.ecdh.computeSecret(asPub);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', secret, fromB64u(ph.keys.auth), Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub]), 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce); d.setAuthTag(ct.subarray(ct.length - 16));
  const pt = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  assert.equal(pt[pt.length - 1], 2, 'last-record delimiter');
  return JSON.parse(pt.subarray(0, pt.length - 1).toString('utf8'));
}
const APPLE = 'https://web.push.apple.com/QGz3x-abc_DEF';
const files = name => ({ file: path.join(HOME, `${name}-push.json`), vapidFile: path.join(HOME, `${name}-vapid.json`) });

test('RFC 8291 Appendix A: fixed keys and salt give the RFC ciphertext byte for byte', () => {
  const e = crypto.createECDH('prime256v1'); e.setPrivateKey(fromB64u(RFC.asPrivate));
  assert.equal(b64u(e.getPublicKey()), RFC.asPublic, 'the RFC public key derives from its private key');
  const u = crypto.createECDH('prime256v1'); u.setPrivateKey(fromB64u(RFC.uaPrivate));
  assert.equal(b64u(u.getPublicKey()), RFC.uaPublic);
  const out = P.encrypt(Buffer.from(RFC.plaintext), { p256dh: RFC.uaPublic, auth: RFC.auth }, { asPrivate: RFC.asPrivate, salt: RFC.salt });
  assert.equal(b64u(out), RFC.body);
});

test('random keys: the phone side decrypts what encrypt made', () => {
  const ph = phone();
  const body = P.encrypt(Buffer.from(JSON.stringify({ title: 't', body: 'b' })), ph.keys);
  assert.deepEqual(decrypt(body, ph), { title: 't', body: 'b' });
});

test('VAPID JWT (RFC 8292): ES256 signature verifies with the public key; aud is the push origin; exp within 24 h', () => {
  const { vapidFile } = files('jwt');
  const k = P.vapidKeys({ file: vapidFile });
  const now = Date.UTC(2026, 10, 30, 12);
  const jwt = P.vapidJwt({ endpoint: APPLE, subject: 'mailto:owner@example.org', privateKey: k.privateKey, now });
  const [h, c, s] = jwt.split('.');
  assert.deepEqual(JSON.parse(fromB64u(h).toString()), { typ: 'JWT', alg: 'ES256' });
  const claims = JSON.parse(fromB64u(c).toString());
  assert.equal(claims.aud, 'https://web.push.apple.com');
  assert.equal(claims.sub, 'mailto:owner@example.org');
  assert.ok(claims.exp > now / 1000 && claims.exp <= now / 1000 + 24 * 3600);
  const pub = fromB64u(k.publicKey);
  const pubKey = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33)) }, format: 'jwk' });
  assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${c}`), { key: pubKey, dsaEncoding: 'ieee-p1363' }, fromB64u(s)));
  assert.ok(!crypto.verify('sha256', Buffer.from(`${h}.${c}x`), { key: pubKey, dsaEncoding: 'ieee-p1363' }, fromB64u(s)), 'a changed claim fails');
  assert.equal(P.vapidHeader(jwt, k.publicKey), `vapid t=${jwt}, k=${k.publicKey}`);
});

test('the VAPID key file is 0600, made once, and the public key alone never makes one', () => {
  const vf = path.join(HOME, 'once-vapid.json');
  assert.equal(P.vapidPublicKey(vf), '', 'no key yet: nothing made by the reader');
  assert.equal(fs.existsSync(vf), false);
  const a = P.vapidKeys({ file: vf });
  if (process.platform !== 'win32') assert.equal(fs.statSync(vf).mode & 0o777, 0o600);
  const b = P.vapidKeys({ file: vf });
  assert.equal(a.publicKey, b.publicKey, 'same key on the second call');
  assert.equal(P.vapidPublicKey(vf), a.publicKey);
  assert.equal(fromB64u(a.publicKey).length, 65);
});

test('endpoint allowlist: Apple, Google, Mozilla, Microsoft only; https, port 443, no IP literals, no credentials', () => {
  for (const ok of [APPLE, 'https://api.push.apple.com/x', 'https://fcm.googleapis.com/fcm/send/abc', 'https://updates.push.services.mozilla.com/wpush/v2/x',
    'https://wns2-par02p.notify.windows.com/w/?token=x', 'https://fcm.googleapis.com:443/x']) assert.equal(P.endpointProblem(ok), null, ok);
  for (const bad of ['http://web.push.apple.com/x', 'https://evil.example.com/x', 'https://push.apple.com.evil.com/x', 'https://evilpush.apple.com/x',
    'https://.push.apple.com/x', 'https://fcm.googleapis.com:8443/x', 'https://127.0.0.1/x', 'https://[::1]/x', 'https://u:p@fcm.googleapis.com/x',
    'https://notfcm.googleapis.com/x', 'ftp://fcm.googleapis.com/x', '', 'https://fcm.googleapis.com/' + 'a'.repeat(2100), 'https://fcm.googleapis.com/a b'])
    assert.ok(P.endpointProblem(bad), `refused: ${bad.slice(0, 60)}`);
});

test('a subscription with a host off the allowlist is refused and not stored', () => {
  const { file } = files('offlist');
  const r = P.addSubscription({ endpoint: 'https://push.example.net/abc', keys: phone().keys }, { file });
  assert.equal(r.ok, false);
  assert.match(r.text, /not one Watchkeeper sends to/);
  assert.equal(P.readPush(file).subs.length, 0);
});

test('subscription shape: bad keys, extra fields and off-curve points are refused', () => {
  const k = phone().keys;
  assert.ok(P.checkSubscription({ endpoint: APPLE, keys: { ...k, auth: b64u(Buffer.alloc(8)) } }));
  assert.ok(P.checkSubscription({ endpoint: APPLE, keys: { ...k, p256dh: b64u(Buffer.alloc(65, 4)) } }), 'not on the curve');
  assert.ok(P.checkSubscription({ endpoint: APPLE, keys: k, extra: 1 }));
  assert.ok(P.checkSubscription({ endpoint: APPLE, keys: { ...k, x: 'y' } }));
  assert.ok(P.checkSubscription(null));
  assert.equal(P.checkSubscription({ endpoint: APPLE, keys: k, expirationTime: null }), null);
});

test('at most 5 phones; the store file is 0600; a re-subscribe replaces, not adds; off clears all', () => {
  const { file } = files('five');
  const subs = [];
  for (let i = 0; i < 5; i++) { const s = { endpoint: `${APPLE}${i}`, keys: phone().keys }; subs.push(s); assert.equal(P.addSubscription(s, { file }).ok, true); }
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const sixth = P.addSubscription({ endpoint: `${APPLE}6`, keys: phone().keys }, { file });
  assert.equal(sixth.ok, false); assert.match(sixth.text, /at most 5/);
  assert.equal(P.addSubscription({ endpoint: subs[0].endpoint, keys: phone().keys }, { file }).ok, true, 'the same phone again is fine');
  assert.equal(P.readPush(file).subs.length, 5);
  assert.equal(P.removeSubscription(subs[1].endpoint, { file }).ok, true);
  assert.equal(P.readPush(file).subs.length, 4);
  P.removeSubscription(null, { file });
  // P2-295 C-S4: the store now also keeps the push health, all clear here.
  assert.deepEqual(P.readPush(file), { on: false, subs: [], last_ok_at: 0, failing_since: 0, last_error: '', fail_count: 0 });
});

test('pushSummary shows on/off, the phone count and the public key; never an endpoint or the private key', () => {
  const { file, vapidFile } = files('summary');
  P.addSubscription({ endpoint: APPLE, keys: phone().keys }, { file });
  P.vapidKeys({ file: vapidFile });
  const s = P.pushSummary(file, vapidFile);
  assert.deepEqual(Object.keys(s).sort(), ['on', 'phones', 'public_key']);
  assert.equal(s.on, true); assert.equal(s.phones, 1);
  const text = JSON.stringify(s);
  assert.ok(!text.includes('apple.com'));
  assert.ok(!text.includes(JSON.parse(fs.readFileSync(vapidFile, 'utf8')).d));
});

test('sendAll: encrypted body, VAPID header, injected request only; a 410 and a 404 remove that phone, a 500 keeps it', async () => {
  const { file, vapidFile } = files('send');
  const phones = [phone(), phone(), phone(), phone()];
  const eps = ['https://web.push.apple.com/ok', 'https://fcm.googleapis.com/fcm/send/gone', 'https://updates.push.services.mozilla.com/wpush/v2/nf', 'https://web.push.apple.com/err'];
  eps.forEach((endpoint, i) => P.addSubscription({ endpoint, keys: phones[i].keys }, { file }));
  const status = { ok: 201, gone: 410, nf: 404, err: 500 };
  const calls = [];
  const request = async (url, { headers, body }) => { calls.push({ url, headers, body }); return { status: status[url.split('/').pop()] }; };
  const out = await P.sendAll({ title: 'Watchkeeper', body: '2 things wait for you' }, { request, subject: 'https://panel.example.org', file, vapidFile });
  assert.deepEqual(out, { sent: 1, removed: 2, failed: 1 });
  assert.equal(calls.length, 4);
  const c0 = calls[0];
  assert.equal(c0.headers['Content-Encoding'], 'aes128gcm');
  assert.match(c0.headers.Authorization, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]{87}$/);
  assert.ok(!c0.body.includes(Buffer.from('2 things wait')), 'the push service sees no plain text');
  assert.deepEqual(decrypt(c0.body, phones[0]), { title: 'Watchkeeper', body: '2 things wait for you' });
  assert.deepEqual(P.readPush(file).subs.map(s => s.endpoint), [eps[0], eps[3]]);
});

test('sendAll with no phones makes no request and no key', async () => {
  const { file, vapidFile } = files('none');
  let n = 0;
  const out = await P.sendAll({ title: 'x', body: 'y' }, { request: async () => { n++; return { status: 201 }; }, file, vapidFile });
  assert.deepEqual(out, { sent: 0, removed: 0, failed: 0 });
  assert.equal(n, 0); assert.equal(fs.existsSync(vapidFile), false);
});

test('a request that throws counts as failed and keeps the phone', async () => {
  const { file, vapidFile } = files('throw');
  P.addSubscription({ endpoint: APPLE, keys: phone().keys }, { file });
  const out = await P.sendAll({ title: 'x', body: 'y' }, { request: async () => { throw new Error('offline'); }, file, vapidFile });
  assert.deepEqual(out, { sent: 0, removed: 0, failed: 1 });
  assert.equal(P.readPush(file).subs.length, 1);
});
