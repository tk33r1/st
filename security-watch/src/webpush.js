// Web Push（RFC 8291 の aes128gcm と RFC 8292 の VAPID）を node:crypto だけで組む。
// 中身は端末の鍵で暗号化するので、配送する会社（Google など）には読めない。
import crypto from 'node:crypto';

const b64u = buf => Buffer.from(buf).toString('base64url');
const fromB64u = s => Buffer.from(String(s), 'base64url');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();

// 配送先は主要なプッシュの会社だけに限る（登録の中身で Watcher を任意の宛先へ通信させない）。
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /^[a-z0-9-]+\.notify\.windows\.com$/, /^web\.push\.apple\.com$/];

export function validateSubscription(sub) {
  if (!sub || typeof sub !== 'object') throw new Error('登録の形が不正です');
  let url;
  try { url = new URL(sub.endpoint); } catch { throw new Error('endpoint が不正です'); }
  if (url.protocol !== 'https:' || url.port || !PUSH_HOSTS.some(re => re.test(url.hostname))) throw new Error('対応していない配送先です');
  if (String(sub.endpoint).length > 1024) throw new Error('endpoint が長すぎます');
  const p256dh = fromB64u(sub.keys?.p256dh ?? ''), auth = fromB64u(sub.keys?.auth ?? '');
  if (p256dh.length !== 65 || p256dh[0] !== 4 || auth.length !== 16) throw new Error('端末の鍵が不正です');
  return { endpoint: url.href, keys: { p256dh: b64u(p256dh), auth: b64u(auth) } };
}

export function generateVapidKeys() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' });
  return {
    publicKey: b64u(Buffer.concat([Buffer.from([4]), fromB64u(jwk.x), fromB64u(jwk.y)])),
    privateJwk: privateKey.export({ format: 'jwk' }),
  };
}

export function vapidHeader(endpoint, vapid, subject, now = Date.now()) {
  const enc = obj => b64u(JSON.stringify(obj));
  const unsigned = `${enc({ typ: 'JWT', alg: 'ES256' })}.${enc({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })}`;
  const key = crypto.createPrivateKey({ key: vapid.privateJwk, format: 'jwk' });
  const sig = crypto.sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${unsigned}.${b64u(sig)}, k=${vapid.publicKey}`;
}

// 1レコードの aes128gcm。salt と送り側の鍵は試験のときだけ外から渡す。
export function encrypt(payload, keys, { salt = crypto.randomBytes(16), ecdh } = {}) {
  const uaPublic = fromB64u(keys.p256dh), authSecret = fromB64u(keys.auth);
  if (!ecdh) { ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys(); }
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);
  const ikm = hmac(hmac(authSecret, shared), Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01', 'latin1')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01', 'latin1')).subarray(0, 12);
  const plain = Buffer.concat([Buffer.from(payload), Buffer.from([2])]);
  if (plain.length + 16 + 86 > 4096) throw new Error('通知の中身が長すぎます');
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header[20] = asPublic.length;
  return Buffer.concat([header, asPublic, body]);
}

// 送れたら { ok: true }、端末側で登録が消えていたら { gone: true }。
export async function sendPush(sub, payload, { vapid, subject, fetchImpl = fetch, urgency = 'high' }) {
  const body = encrypt(JSON.stringify(payload), sub.keys);
  const res = await fetchImpl(sub.endpoint, {
    method: 'POST',
    headers: {
      Authorization: vapidHeader(sub.endpoint, vapid, subject),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: String(24 * 3600),
      Urgency: urgency,
    },
    body,
    signal: AbortSignal.timeout(20000),
  });
  if (res.status === 404 || res.status === 410) return { gone: true };
  if (!res.ok) throw new Error(`プッシュの配送: HTTP ${res.status}`);
  return { ok: true };
}
