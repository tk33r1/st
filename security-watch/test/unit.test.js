import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { compareVersions, inRange, upstreamVersion } from '../src/versions.js';
import { encrypt, generateVapidKeys, validateSubscription, vapidHeader } from '../src/webpush.js';
import { createAccessVerifier } from '../src/access.js';
import { createMcpClient, parseRpc } from '../src/mcp.js';
import { updateSettings, publicSettings, validateApps } from '../src/store.js';

test('版の比較と勧告の範囲', () => {
  assert.equal(upstreamVersion('1.5.0-patch.2'), '1.5.0');
  assert.equal(compareVersions('2026.11.2', '2026.11.10'), -1);
  assert.equal(compareVersions('0.21.8-beta', '0.21.8'), -1);
  assert.equal(compareVersions('v24.23.0', '24.23'), 0);
  assert.equal(inRange('1.4.2', '>= 1.0.0, < 1.4.3'), true);
  assert.equal(inRange('1.4.3', '>= 1.0.0, < 1.4.3'), false);
  assert.equal(inRange('2.0.0', '= 2.0.0'), true);
  assert.equal(inRange('2.0.0', 'all versions'), null, '読めない範囲は不明');
  assert.throws(() => compareVersions('abc', '1.0'), /比べられません/);
});

// 端末側の復号（RFC 8291）を試験の中で組み、送り側の暗号化と往復させる。
function decrypt(body, uaEcdh, authSecret) {
  const salt = body.subarray(0, 16), idlen = body[20], asPublic = body.subarray(21, 21 + idlen), ct = body.subarray(21 + idlen);
  const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest();
  const shared = uaEcdh.computeSecret(asPublic);
  const ikm = hmac(hmac(authSecret, shared), Buffer.concat([Buffer.from('WebPush: info\0'), uaEcdh.getPublicKey(), asPublic, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01', 'latin1')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01', 'latin1')).subarray(0, 12);
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  assert.equal(plain.at(-1), 2, '最後のレコードの印');
  return plain.subarray(0, -1).toString();
}

test('Web Push の暗号化が端末側で復号できる', () => {
  const ua = crypto.createECDH('prime256v1');
  ua.generateKeys();
  const auth = crypto.randomBytes(16);
  const keys = { p256dh: ua.getPublicKey().toString('base64url'), auth: auth.toString('base64url') };
  const body = encrypt('{"title":"緊急 1件"}', keys);
  assert.equal(body.readUInt32BE(16), 4096);
  assert.equal(decrypt(body, ua, auth), '{"title":"緊急 1件"}');
});

test('VAPID の署名が公開鍵で検証できる', () => {
  const vapid = generateVapidKeys();
  const header = vapidHeader('https://fcm.googleapis.com/fcm/send/abc', vapid, 'mailto:vuln@tk.st', 1_800_000_000_000);
  const [, jwt, k] = /^vapid t=([^,]+), k=(.+)$/.exec(header);
  assert.equal(k, vapid.publicKey);
  const [h, c, s] = jwt.split('.');
  const claims = JSON.parse(Buffer.from(c, 'base64url'));
  assert.equal(claims.aud, 'https://fcm.googleapis.com');
  const raw = Buffer.from(vapid.publicKey, 'base64url');
  const pub = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') }, format: 'jwk' });
  assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${c}`), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')));
});

test('通知の登録は主要な配送先と正しい鍵だけ受ける', () => {
  const ua = crypto.createECDH('prime256v1');
  ua.generateKeys();
  const keys = { p256dh: ua.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') };
  assert.ok(validateSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/x', keys }));
  for (const endpoint of ['http://fcm.googleapis.com/x', 'https://evil.example/x', 'https://fcm.googleapis.com:8443/x', 'https://192.168.0.10/x']) {
    assert.throws(() => validateSubscription({ endpoint, keys }), /配送先|endpoint/);
  }
  assert.throws(() => validateSubscription({ endpoint: 'https://fcm.googleapis.com/x', keys: { ...keys, auth: 'AA' } }), /鍵/);
});

// Access の JWT を手元の RSA 鍵で作って検証する。
function accessFixture(now = 1_800_000_000_000) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' };
  const team = 'https://example.cloudflareaccess.com';
  let fetches = 0;
  const verify = createAccessVerifier({
    teamDomain: team, aud: 'AUD', emails: ['vuln@tk.st'], healthTokens: ['cid.access'], now: () => now,
    fetchImpl: async url => { fetches++; assert.equal(url, `${team}/cdn-cgi/access/certs`); return { ok: true, json: async () => ({ keys: [jwk] }) }; },
  });
  const sign = (claims, { kid = 'k1', key = privateKey } = {}) => {
    const enc = o => Buffer.from(JSON.stringify(o)).toString('base64url');
    const data = `${enc({ alg: 'RS256', kid })}.${enc({ iss: team, aud: ['AUD'], exp: now / 1000 + 600, ...claims })}`;
    return `${data}.${crypto.sign('sha256', Buffer.from(data), key).toString('base64url')}`;
  };
  return { verify, sign, fetches: () => fetches };
}

test('Access の JWT: 本人のメールと health 用の token だけ通す', async () => {
  const { verify, sign } = accessFixture();
  assert.deepEqual(await verify(sign({ email: 'Vuln@tk.st' })), { kind: 'user', email: 'Vuln@tk.st' });
  assert.deepEqual(await verify(sign({ common_name: 'cid.access' })), { kind: 'health', token: 'cid.access' });
  await assert.rejects(verify(sign({ email: 'other@example.com' })), /許していない/);
  await assert.rejects(verify(sign({ common_name: 'other.access' })), /許していない/);
  await assert.rejects(verify(sign({ email: 'vuln@tk.st', aud: ['OTHER'] })), /アプリ/);
  await assert.rejects(verify(sign({ email: 'vuln@tk.st', iss: 'https://evil.cloudflareaccess.com' })), /発行元/);
  await assert.rejects(verify(sign({ email: 'vuln@tk.st', exp: 1 })), /期限/);
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  await assert.rejects(verify(sign({ email: 'vuln@tk.st' }, { key: other })), /署名/);
  await assert.rejects(verify(undefined), /JWT/);
  await assert.rejects(verify(sign({ email: 'vuln@tk.st' }, { kid: 'nope' })), /鍵/);
});

test('MCP: SSE と JSON の応答を読み、許していない道具は呼ばない', async () => {
  const sse = { headers: { 'content-type': 'text/event-stream' }, text: 'event: message\ndata: {"jsonrpc":"2.0","id":3,"result":{"ok":1}}\n\n' };
  assert.deepEqual(parseRpc(sse, 3), { ok: 1 });
  assert.throws(() => parseRpc({ headers: {}, text: '{"jsonrpc":"2.0","id":1,"error":{"message":"bad"}}' }, 1), /bad/);
  const calls = [];
  const client = createMcpClient({
    url: 'https://umbrel.local/mcp', token: 't',
    postImpl: async (url, headers, body) => {
      const msg = JSON.parse(body);
      calls.push([msg.method, headers['Mcp-Session-Id'] ?? null, headers.Authorization]);
      if (msg.method === 'initialize') return { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': 's1' }, text: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) };
      if (!msg.id) return { status: 202, headers: {}, text: '' };
      return { status: 200, headers: { 'content-type': 'application/json' }, text: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '[{"id":"a"}]' }] } }) };
    },
  });
  assert.deepEqual(await client.call('list_apps'), [{ id: 'a' }]);
  assert.deepEqual(calls.map(c => c[0]), ['initialize', 'notifications/initialized', 'tools/call']);
  assert.equal(calls[2][1], 's1');
  assert.equal(calls[2][2], 'Bearer t');
  for (const name of ['update_app', 'install_os_update', 'uninstall_app', 'trash']) await assert.rejects(client.call(name), /許していない/);
});

test('設定: 鍵は書くだけ、アプリの設定は形を検査する', () => {
  const s = updateSettings({ umbrelToken: 'old', githubToken: '', umbrelCa: '', apps: {} }, { umbrelToken: '', githubToken: 'ghp_x', apps: '{"cloudflared":{"exposed":true,"upstream":"cloudflare/cloudflared"}}' });
  assert.equal(s.umbrelToken, 'old', '空欄は変えない');
  assert.equal(s.githubToken, 'ghp_x');
  assert.deepEqual(publicSettings(s), { umbrelToken: true, githubToken: true, umbrelCa: false, apps: { cloudflared: { exposed: true, upstream: 'cloudflare/cloudflared' } } });
  assert.throws(() => validateApps({ 'a b': {} }), /アプリID/);
  assert.throws(() => validateApps({ a: { upstream: 'https://x' } }), /owner\/repo/);
  assert.throws(() => validateApps({ a: { command: 'rm' } }), /知らない/);
  assert.throws(() => updateSettings({}, { umbrelCa: 'not pem' }), /PEM/);
  assert.throws(() => updateSettings({}, { githubToken: 'a b' }), /不正/);
});
