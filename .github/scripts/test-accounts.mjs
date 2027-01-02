import './test-account-panel.mjs';
// tk.st のアカウント（workers/accounts）と、トップページの同期の区画（ACCOUNT_SYNC）の試験。
// node --test .github/scripts/test-accounts.mjs （先に cd workers && npm ci）
// Auth0 は手元の偽物、D1 は node:sqlite。通信はしない。
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { accountFindings, palettes, sampleCss, workerFindings } from './check-design-system.mjs';

const root = new URL('../../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');
const { SignJWT, exportJWK, generateKeyPair } = await import(pathToFileURL(createRequire(new URL('workers/package.json', root)).resolve('jose')));
const worker = (await import(new URL('workers/accounts/src/index.js', root))).default;
const totp = await import(new URL('workers/accounts/src/totp.js', root));
const { ipGroup, sha256 } = await import(new URL('workers/accounts/src/util.js', root));
const { STORES, management, userState } = await import(new URL('workers/accounts/src/oidc.js', root));
const { STYLE: WORKER_STYLE, THEME_SCRIPT: WORKER_THEME_SCRIPT } = await import(new URL('workers/accounts/src/code-page.js', root));
console.log = console.error = () => {};

const ORIGIN = 'https://tk.st', DOMAIN = 'auth.example.test', CLIENT = 'client-1', TENANT = 'tenant.example.test';
const MANAGEMENT = { AUTH0_TENANT_DOMAIN: TENANT, AUTH0_MGMT_CLIENT_ID: 'm', AUTH0_MGMT_CLIENT_SECRET: 'ms' };
const { publicKey, privateKey } = await generateKeyPair('RS256');
const jwks = { keys: [{ ...await exportJWK(publicKey), kid: 'k1', alg: 'RS256', use: 'sig' }] };

function d1() {
  const db = new DatabaseSync(':memory:');
  db.exec(read('workers/accounts/schema.sql'));
  const prepare = sql => {
    const make = args => ({
      bind: (...next) => make(next),
      async all() { return { results: db.prepare(sql).all(...args).map(row => ({ ...row })) }; },
      async first() { return (await this.all()).results[0] ?? null; },
      async run() { return this.all(); },
    });
    return make([]);
  };
  return { db, prepare, async batch(list) {
    db.exec('BEGIN');
    try { const out = []; for (const one of list) out.push(await one.all()); db.exec('COMMIT'); return out; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  } };
}
// 認可コードごとに、返す ID トークンの中身を決めておく
function setup(overrides = {}) {
  const env = { DB: d1(), LOGIN_ENABLED: 'true', PUBLIC_ORIGIN: ORIGIN, AUTH0_DOMAIN: DOMAIN, AUTH0_CLIENT_ID: CLIENT, AUTH0_CLIENT_SECRET: 's', IP_SALT: 'salt',
    AUTH0_PASSKEY_CONNECTION: 'db', AUTH0_GOOGLE_CONNECTION: 'google-oauth2', ...overrides };
  const codes = new Map(), exchanges = [], removed = [], auth0 = { own: [200, { authentication_methods: [] }], status: 204, busy: 0, methods: [200, []], emails: overrides.PASSWORD_CODE ? { 'auth0|1': 'me@example.com' } : {}, asked: [], mails: [], resets: [], scope: 'delete:users read:authentication_methods delete:authentication_methods' };
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url === `https://${DOMAIN}/.well-known/jwks.json`) return Response.json(jwks);
    if (url === `https://${DOMAIN}/oauth/token`) {
      const body = JSON.parse(init.body); exchanges.push(body);
      const claims = codes.get(body.code); codes.delete(body.code);
      if (!claims) return Response.json({ error: 'invalid_grant' }, { status: 403 });
      const { key = privateKey, iss = `https://${DOMAIN}/`, aud = CLIENT, exp = '5m', ...rest } = claims;
      return Response.json({ access_token: 'own', ...auth0.granted !== undefined && { scope: auth0.granted }, id_token: await new SignJWT(rest).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(iss).setAudience(aud).setIssuedAt().setExpirationTime(exp).sign(key) });
    }
    if (url === `https://${DOMAIN}/me/v1/authentication-methods?type=password`) {
      assert.equal(init.headers.Authorization, 'Bearer own'); auth0.owned = (auth0.owned || 0) + 1;
      return Response.json(auth0.own[1], { status: auth0.own[0] });
    }
    // パスキーを、本人のトークンで足す（My Account API）
    if (url.startsWith(`https://${DOMAIN}/me/v1/authentication-methods`) && init?.method === 'POST') {
      assert.equal(init.headers.Authorization, 'Bearer own'); const body = JSON.parse(init.body), path = url.split('/authentication-methods')[1]; (auth0.adds ||= []).push([path, body]);
      if (auth0.addLost?.(path)) { if (path) auth0.methods[1].push(auth0.newKey); throw new DOMException('timed out', 'TimeoutError'); }
      if (auth0.addStatus) return Response.json({ type: 'https://auth0.com/api-errors#A0E-400', title: 'Bad\nRequest' }, { status: auth0.addStatus });
      if (!path) return Response.json({ auth_session: 'as-' + auth0.adds.length, authn_params_public_key: { challenge: 'Y2hhbGxlbmdl', rp: { id: 'auth.tk.st', name: 'auth.tk.st' }, user: { id: 'dXNlcg', name: 'me@example.com', displayName: 'me' }, pubKeyCredParams: [{ type: 'public-key', alg: -7 }], authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' }, timeout: 60000 } }, { status: 200 });
      auth0.methods[1].push(auth0.newKey); return Response.json({ id: auth0.newKey.id, type: 'passkey', created_at: auth0.newKey.created_at }, { status: 201 });
    }
    if (url === `https://${TENANT}/oauth/token`) {
      assert.deepEqual(JSON.parse(init.body), { grant_type: 'client_credentials', client_id: 'm', client_secret: 'ms', audience: `https://${TENANT}/api/v2/` });
      return Response.json({ access_token: 'mgmt', scope: auth0.scope });
    }
    if (auth0.full && url.startsWith(`https://${TENANT}/api/v2/`)) { auth0.refused = (auth0.refused || 0) + 1; return Response.json({ message: 'Global limit has been reached' }, { status: 429 }); }
    if (init?.method === 'DELETE' && url.startsWith(`https://${TENANT}/api/v2/users/`) && !url.includes('/authentication-methods/')) {
      assert.equal(init.headers.Authorization, 'Bearer mgmt');
      if (auth0.status < 300) removed.push(decodeURIComponent(url.split('/users/')[1]));
      return new Response(null, { status: auth0.status });
    }
    if (init?.method === 'DELETE' && url.includes('/authentication-methods/')) {
      assert.equal(init.headers.Authorization, 'Bearer mgmt');
      if (auth0.passkeyStatus) return new Response(null, { status: auth0.passkeyStatus });
      const id = decodeURIComponent(url.split('/authentication-methods/')[1]); assert.ok(auth0.methods[1].some(row => row.id === id));
      auth0.methods = [200, auth0.methods[1].filter(row => row.id !== id)]; return new Response(null, { status: 204 });
    }
    if (init?.method === 'GET' && url === `https://${TENANT}/api/v2/users/${encodeURIComponent('auth0|1')}/authentication-methods`) {
      assert.equal(init.headers.Authorization, 'Bearer mgmt');
      if (auth0.busy-- > 0) return Response.json({ message: 'Global limit has been reached' }, { status: 429 }); // 無料プランは1秒に2回まで
      return Response.json(auth0.methods[1], { status: auth0.methods[0] });
    }
    if (init?.method === 'PATCH' && url.startsWith(`https://${TENANT}/api/v2/users/`)) {
      assert.equal(init.headers.Authorization, 'Bearer mgmt');
      const body = JSON.parse(init.body); assert.deepEqual([Object.keys(body), body.email_verified, body.connection], [['email', 'email_verified', 'connection'], true, 'db']);
      if (Object.values(auth0.emails).includes(body.email)) return Response.json({ message: 'The specified new email already exists' }, { status: 400 });
      if (auth0.patchBlind) auth0.emailStatus = 500;
      if (auth0.patchApplied) auth0.emails[decodeURIComponent(url.split('/users/')[1])] = body.email;
      if (auth0.patchStatus) return Response.json({ message: 'x' }, { status: auth0.patchStatus });
      auth0.emails[decodeURIComponent(url.split('/users/')[1])] = body.email; return Response.json({});
    }
    if (String(url) === `https://${DOMAIN}/dbconnections/change_password`) {
      if (auth0.resetLost) throw new DOMException('timed out', 'TimeoutError');
      if (auth0.resetStatus) return new Response('x', { status: auth0.resetStatus });
      auth0.resets.push(JSON.parse(init.body)); return new Response('ok');
    }
    if (url === 'https://api.resend.com/emails') {
      assert.equal(init.headers.Authorization, 'Bearer re_test');
      if (auth0.mailLost) { auth0.mails.push(JSON.parse(init.body)); throw new DOMException('timed out', 'TimeoutError'); }
      if (auth0.mailStatus) return Response.json({}, { status: auth0.mailStatus });
      auth0.mails.push(JSON.parse(init.body)); return Response.json({ id: 'x' });
    }
    // 1日1回の確認で聞く、その人の今の状態。states に入れた人だけ
    const whose = init?.method === 'GET' && url.startsWith(`https://${TENANT}/api/v2/users/`) && decodeURIComponent(url.split('/users/')[1]);
    if (whose && auth0.states && whose in auth0.states) {
      auth0.seen = [...auth0.seen || [], whose]; const one = auth0.states[whose];
      return typeof one === 'number' ? Response.json({}, { status: one }) : Response.json({ user_id: whose, ...one });
    }
    // 登録が作られた時刻。created に入れた人だけ答える
    const made = init?.method === 'GET' && Object.keys(auth0.created || {}).find(sub => url === `https://${TENANT}/api/v2/users/${encodeURIComponent(sub)}`);
    if (made) return typeof auth0.created[made] === 'number' && auth0.created[made] < 600 ? Response.json({}, { status: auth0.created[made] }) : Response.json({ user_id: made, created_at: auth0.created[made] });
    // fields で絞る聞き方に戻さないため。絞っていたときは、本物で変更に気付けなかった（設計書の 7）
    if (init?.method === 'GET' && url === `https://${TENANT}/api/v2/users/${encodeURIComponent('auth0|1')}?fields=last_password_reset&include_fields=true`) return Response.json({});
    if (init?.method === 'GET' && url === `https://${TENANT}/api/v2/users/${encodeURIComponent('auth0|1')}`) {
      assert.equal(init.headers.Authorization, 'Bearer mgmt'); if (auth0.changed === null) return Response.json({}, { status: 404 });
      const whole = { user_id: 'auth0|1', email: 'me@example.com', created_at: '2026-01-01T00:00:00.000Z', updated_at: new Date().toISOString(), last_login: new Date().toISOString(), logins_count: 3 };
      return Response.json(auth0.changed ? { ...whole, last_password_reset: auth0.changed } : whole, { status: auth0.changed === '' ? 500 : 200 });
    }
    // 投げ銭の持ち主とメール認証の接続を探す。unsure に入れた人のアドレスは、確かめ済みではない
    const sure = sub => ({ user_id: sub, email: auth0.emails[sub], email_verified: !auth0.unsure?.includes(sub) });
    if (url.startsWith(`https://${TENANT}/api/v2/users-by-email?`)) {
      assert.equal(init.headers.Authorization, 'Bearer mgmt'); const wanted = new URL(url).searchParams.get('email'); (auth0.searched ||= []).push(wanted);
      if (auth0.searchStatus) return Response.json({}, { status: auth0.searchStatus });
      const rows = Object.keys(auth0.emails).filter(sub => auth0.emails[sub] === wanted);
      if (new URL(url).searchParams.get('fields') === 'identities') return Response.json(rows.map(sub => ({
        identities: [{ connection: auth0.connections?.[sub] ?? (sub.startsWith('auth0|') ? 'db' : sub.split('|')[0]) }]
      })));
      return Response.json(rows.map(sure));
    }
    const checked = init?.method === 'GET' && url.match(new RegExp(`^https://${TENANT}/api/v2/users/([^/?]+)\\?fields=email,email_verified&include_fields=true$`));
    if (checked) { const sub = decodeURIComponent(checked[1]); (auth0.checked ||= []).push(sub); return auth0.emailStatus ? Response.json({}, { status: auth0.emailStatus }) : Response.json(sure(sub)); }
    const email = init?.method === 'GET' && url.match(new RegExp(`^https://${TENANT}/api/v2/users/([^/?]+)\\?fields=email&include_fields=true$`));
    if (email) {
      assert.equal(init.headers.Authorization, 'Bearer mgmt');
      const sub = decodeURIComponent(email[1]); auth0.asked.push(sub);
      if (auth0.emailStatus && (!auth0.emailFails || auth0.emailFails === sub)) return Response.json({}, { status: auth0.emailStatus });
      return sub in auth0.emails ? Response.json(auth0.emails[sub] ? { email: auth0.emails[sub] } : {}) : Response.json({}, { status: 404 });
    }
    throw new Error('unexpected fetch ' + url);
  };
  return { env, codes, exchanges, removed, auth0 };
}
// Cookie を持つブラウザ
function browser(ctx, ip = '192.0.2.1') {
  const jar = new Map();
  const self = {
    jar, csrf: '', ref: '', epoch: 1,
    async send(method, path, { body, raw, headers = {}, origin = ORIGIN, site = 'same-origin' } = {}) {
      const response = await worker.fetch(new Request(ORIGIN + path, {
        method, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
        headers: { 'CF-Connecting-IP': ip, 'Sec-Fetch-Site': site, ...(method === 'POST' ? { Origin: origin, 'Content-Type': 'application/json', 'X-ST-CSRF': self.csrf } : {}), ...(self.ref ? { 'X-ST-Account': self.ref } : {}),
          ...(jar.size ? { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {}), ...headers },
      }), ctx.env);
      for (const line of response.headers.getSetCookie()) {
        assert.match(line, /^__Host-[a-z_]+=[A-Za-z0-9_-]*; Path=\/; Max-Age=\d+; Secure; HttpOnly; SameSite=Lax$/);
        const [, name, value] = /^([^=]+)=([^;]*)/.exec(line);
        if (/Max-Age=0;/.test(line)) jar.delete(name); else jar.set(name, value);
      }
      assert.equal(response.headers.get('Cache-Control'), 'no-store');
      assert.equal(response.headers.get('Access-Control-Allow-Origin'), null);
      // リカバリーコードを見せるページが挟まったら、コードを控えて、「続ける」で進む先へ戻ったことにする
      if (response.status === 200 && (path.startsWith('/user/api/callback') || path === '/user/api/passkey/new/done' || method === 'POST' && path.startsWith('/user/code'))) {
        self.page = await response.text(); self.saved = /<output[^>]*>([a-z2-7-]{19})<\/output>/.exec(self.page)[1];
        return new Response(null, { status: 303, headers: { Location: /class="button next"[^>]* href="([^"]+)"/.exec(self.page)[1].replaceAll('&#38;', '&') } });
      }
      return response;
    },
    async session() { const data = await (await self.send('GET', '/user/api/session')).json(); self.csrf = data.csrf || ''; self.ref = data.user?.ref || ''; self.epoch = data.user?.epoch; return data; },
    async start(body = { intent: 'login' }) {
      const response = await self.send('POST', '/user/api/login', { body });
      return response.ok ? new URL((await response.json()).url) : response;
    },
    async finish(url, claims, code = 'code-' + Math.random()) {
      ctx.codes.set(code, { nonce: url.searchParams.get('nonce'), auth_time: nowSeconds(), ...claims });
      const response = await self.send('GET', `/user/api/callback?code=${code}&state=${url.searchParams.get('state')}`, { site: 'cross-site' });
      assert.equal(response.status, 303);
      return response.headers.get('Location').replace(ORIGIN + '/#account=', '').replace(ORIGIN + '/user/code', '/user/code');
    },
    // 本人確認から戻り、最後の確認も押す（方法・パスキーを外すとき）
    async through(url, claims) {
      const result = await self.finish(url, claims);
      if (!/^confirm-(unlink-[a-z]+|passkey-remove)$/.test(result)) return result;
      await self.session(); return self.remove(result.slice('confirm-'.length));
    },
    async remove(what) { const response = await self.send('POST', '/user/api/remove', { body: { what } }); if (!response.ok) return response.status; const { result, codes } = await response.json(); self.codes = codes; return result; },
    async signIn(claims, body) { const result = await self.finish(await self.start(body), claims); await self.session(); return result; },
  };
  return self;
}
const google = { sub: 'google-oauth2|1', name: 'Shinya T', nickname: 'shinya' };
const passkey = { sub: 'auth0|1', name: 'someone@example.com', nickname: 'someone' };
// 本物と同じ形の入り方の印（設計書の 7）
const VIA = 'https://tk.st/via', CODE = { ...MANAGEMENT, PASSWORD_CODE: '2026-01-01T00:00:00Z', RESEND_API_KEY: 're_test' };
// メールのコードのページから送る
const codeAnswer = (who, body, options = {}) => who.send('POST', '/user/code' + (options.query || ''), { ...options, raw: new URLSearchParams(body).toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
// 画面から入り、メールで届いたコードを入れて、サインインを済ませる。届いたメールは取り除く
const signInByMail = async (ctx, who, claims) => {
  assert.equal(await who.finish(await who.start(), claims), '/user/code?s=sent');
  return where(await codeAnswer(who, { code: /\n(\d{6})\n/.exec(ctx.auth0.mails.pop().text)[1] })).replace('/#account=', '');
};
const where = response => { assert.equal(response.status, 303); return response.headers.get('Location').replace(ORIGIN, ''); };
const plain = ({ passkeys, codes, gate, left, closed, totp, adding, ...rest }) => rest;
// 端末の名前（app = 'device'）とサインインの状態（app = 'session'）は、サインインのたびに1行できるので数えない
const count = (ctx, table) => ctx.env.DB.db.prepare(`SELECT COUNT(*) AS n FROM ${table}${table === 'sync_items' ? " WHERE app NOT IN ('device', 'session')" : ''}`).get().n;

test('サインイン: PKCE・state・nonce を付けて送り、戻ると HttpOnly の Cookie だけを渡す', async () => {
  const ctx = setup(), me = browser(ctx);
  assert.deepEqual(await me.session(), { enabled: true, methods: ['google', 'passkey'], user: null });
  const url = await me.start({ intent: 'signup' });
  assert.equal(url.origin, `https://${DOMAIN}`);
  const q = Object.fromEntries(url.searchParams);
  assert.equal(q.redirect_uri, ORIGIN + '/user/api/callback'); assert.equal(q.code_challenge_method, 'S256');
  assert.equal(q.prompt, 'login'); assert.equal(q.screen_hint, 'signup'); assert.equal(q.scope, 'openid profile');
  assert.equal(await me.finish(url, google), 'created');
  const challenge = Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(ctx.exchanges[0].code_verifier))).toString('base64url');
  assert.equal(challenge, q.code_challenge);
  const { user, csrf } = await me.session();
  assert.deepEqual(user.methods, ['google']); assert.equal(user.name, 'Shinya T'); assert.ok(csrf);
  // DB には合い鍵そのものを置かない
  const stored = JSON.stringify(ctx.env.DB.db.prepare('SELECT * FROM web_sessions').all());
  assert.ok(!stored.includes(me.jar.get('__Host-st_session')) && !JSON.stringify(user).includes(ctx.env.DB.db.prepare('SELECT id FROM users').get().id));
  assert.equal(await browser(ctx).signIn(google), 'signed-in'); assert.equal(count(ctx, 'users'), 1);
});

test('サインイン: state の使い回し・別のブラウザ・期限切れ・途中の取り消しを断る', async () => {
  const ctx = setup(), me = browser(ctx), other = browser(ctx);
  const url = await me.start(), kept = me.jar.get('__Host-st_signin');
  assert.equal(url.searchParams.has('screen_hint'), false);
  assert.equal(await other.finish(url, google), 'expired');
  await other.start(); assert.equal(await other.finish(url, google), 'expired');
  assert.equal(await me.finish(url, google), 'created');
  me.jar.set('__Host-st_signin', kept); assert.equal(await me.finish(url, google), 'expired');
  const late = await other.start(); ctx.env.DB.db.exec('UPDATE login_transactions SET expires_at = 1');
  assert.equal(await other.finish(late, google), 'expired');
  const denied = await other.start();
  const response = await other.send('GET', `/user/api/callback?error=access_denied&error_description=x&state=${denied.searchParams.get('state')}`, { site: 'cross-site' });
  assert.equal(response.headers.get('Location'), ORIGIN + '/#account=denied');
  assert.equal(count(ctx, 'users'), 1);
});

test('サインイン: 署名・発行者・宛先・nonce・期限・知らない接続が合わないトークンを断る', async () => {
  const ctx = setup(), bad = (await generateKeyPair('RS256')).privateKey;
  for (const claims of [{ key: bad }, { iss: 'https://evil.test/' }, { aud: 'other' }, { nonce: 'x' }, { exp: '-10m' }, { sub: 'github|1' }, { sub: undefined }]) {
    const me = browser(ctx);
    assert.equal(await me.signIn({ ...google, ...claims }), 'failed', JSON.stringify(Object.keys(claims)));
    assert.equal(me.jar.has('__Host-st_session'), false);
  }
  assert.equal(count(ctx, 'users'), 0);
});

test('サインイン: 画面で選んだ方法へ直接進み、GitHub は接続の名前を入れたときだけ使える', async () => {
  const connection = async (ctx, body) => { const url = await browser(ctx).start(body); return url.status ?? [url.searchParams.get('connection'), url.searchParams.get('screen_hint')]; };
  const off = setup(), line = setup({ AUTH0_LINE_CONNECTION: 'line' }), on = setup({ ...MANAGEMENT, AUTH0_GITHUB_CONNECTION: 'gh' });
  assert.deepEqual(await connection(off, { intent: 'login', method: 'google' }), ['google-oauth2', null]);
  assert.deepEqual(await connection(off, { intent: 'login', method: 'passkey' }), ['db', null]);
  assert.deepEqual(await connection(off, { intent: 'signup', method: 'passkey' }), ['db', 'signup']);
  assert.deepEqual(await connection(off, { intent: 'login' }), [null, null]);
  for (const method of ['github', 'line', 'other', 'toString', null, '']) assert.equal(await connection(off, { intent: 'login', method }), 400, String(method));
  assert.equal(await connection(off, { intent: 'link' }), 400);
  assert.deepEqual(await connection(on, { intent: 'login', method: 'github' }), ['gh', null]);
  assert.deepEqual(await connection(line, { intent: 'signup', method: 'line' }), ['line', 'signup']);
  const me = browser(on), github = { sub: 'github|7', name: 'octo@example.com', nickname: 'octo' };
  assert.equal(await me.signIn(github, { intent: 'login', method: 'github' }), 'created');
  const { user, methods } = await me.session();
  assert.deepEqual([user.name, user.methods, methods], ['octo', ['github'], ['google', 'github', 'passkey']]);
  assert.equal(await me.finish(await me.start({ intent: 'link', method: 'google' }), google), 'linked');
  assert.equal(await browser(on).signIn(google), 'signed-in'); assert.equal(count(on, 'users'), 1);
  // 出すのをやめると、その方法では入れないが、アカウントの削除はできる
  on.env.AUTH0_GITHUB_CONNECTION = '';
  assert.equal(await browser(on).signIn(github), 'failed');
  assert.equal(await confirmDelete(me, github), 'confirm-delete');
  const dj = browser(setup({ AUTH0_LINE_CONNECTION: 'line' })); // 名前に @ が入っていても、メールアドレスでなければそのまま使う
  assert.equal(await dj.signIn({ sub: 'line|U1', name: 'しんや@DJ' }, { intent: 'login', method: 'line' }), 'created');
  assert.equal((await dj.session()).user.name, 'しんや@DJ');
});

test('メール認証の再接続: 確認後にだけ本人のアドレスで調べ、古い登録にサインインするまで接続しない', async () => {
  const ctx = setup(MANAGEMENT), me = browser(ctx), db = ctx.env.DB.db;
  const addr = 'test+link@example.com';
  ctx.auth0.emails = { [google.sub]: 'Test+Link@example.com', [passkey.sub]: addr };
  await me.signIn(google);
  db.exec('UPDATE users SET created_at = 1');
  const link = () => me.start({ intent: 'link', method: 'passkey', email: 'ignored@example.com', page: 'account', lang: 'ja' });
  assert.equal((await link()).status, 403);
  assert.equal(ctx.auth0.searched, undefined);
  assert.equal(await me.finish(await me.start({ intent: 'add', method: 'passkey' }), passkey), 'mismatch');
  assert.deepEqual(ctx.removed, []);
  assert.equal(await me.finish(await me.start({ intent: 'add', method: 'passkey' }), google), 'confirm-add-passkey');
  const start = await link(), q = start.searchParams;
  assert.deepEqual(ctx.auth0.searched, [addr]);
  assert.deepEqual(['screen_hint', 'login_hint', 'connection', 'prompt', 'max_age', 'ui_locales'].map(k => q.get(k)), [null, null, 'db', 'login', '0', 'ja']);
  assert.deepEqual((await me.session()).user.methods, ['google']);
  assert.equal((await link()).status, 403);
  assert.match(await me.finish(start, { ...passkey, [VIA]: 'passkey' }), /#account=linked$/);
  assert.deepEqual((await me.session()).user.methods, ['google', 'passkey']);
  assert.deepEqual(ctx.removed, []);
});

test('管理画面の接続結果は既存パスキー・新規作成・方法不明・外部サービスを区別する', async () => {
  for (const [keys, expected] of [
    [[OLDKEY()], 'linked-passkey'], [[NEWKEY()], 'passkey-added'],
    [[OLDKEY(), NEWKEY()], 'linked'], [[{ id: 'passkey|a', type: 'passkey' }], 'linked'], [[], 'linked']
  ]) {
    const ctx = setup(RESCUE), me = browser(ctx);
    await me.signIn(google);
    const start = await me.start({ intent: 'link', method: 'passkey', page: 'account' });
    ctx.auth0.methods = [200, keys];
    assert.equal((await me.finish(start, KEYED)).split('#account=')[1].replace(/-shut$/, ''), expected);
  }
  for (const [method, identity] of [['google', google], ['github', github], ['line', { sub: 'line|U1' }]]) {
    const ctx = setup({ ...MANAGEMENT, AUTH0_LINE_CONNECTION: 'line', AUTH0_GITHUB_CONNECTION: 'github' }), me = browser(ctx);
    await me.signIn(passkey);
    assert.equal(await me.finish(await me.start({ intent: 'link', method, page: 'account' }), identity), ORIGIN + '/account/#account=linked-' + method);
  }
});

test('メール認証の再接続: 未登録なら新規作成。未確認のアドレスは検索せず、照会失敗でも登録や削除を決めつけない', async () => {
  const ctx = setup(MANAGEMENT), me = browser(ctx), addr = 'first@example.com';
  ctx.auth0.emails = { [google.sub]: addr, 'auth0|else': addr };
  ctx.auth0.connections = { 'auth0|else': 'other-db' };
  await me.signIn(google);
  const link = () => me.start({ intent: 'link', method: 'passkey' });
  const hints = url => ['screen_hint', 'login_hint'].map(key => url.searchParams.get(key));
  ctx.auth0.unsure = [google.sub];
  assert.deepEqual(hints(await link()), [null, null]);
  assert.equal(ctx.auth0.searched, undefined);
  ctx.auth0.unsure = [];
  assert.deepEqual(hints(await link()), ['signup', addr]);
  ctx.auth0.searchStatus = 500;
  const unknown = await link();
  assert.deepEqual(hints(unknown), [null, null]);
  ctx.auth0.emailStatus = 500;
  assert.equal(await me.finish(unknown, passkey), 'failed');
  assert.deepEqual((await me.session()).user.methods, ['google']);
  assert.deepEqual(ctx.removed, []);
});

test('メール認証の再接続: 以前の登録と違うアドレスに切り替えたときも、セッションが切れたときも削除しない', async () => {
  const ctx = setup(MANAGEMENT), me = browser(ctx);
  ctx.auth0.emails = { [google.sub]: 'me@example.com', [passkey.sub]: 'me@example.com', 'auth0|other': 'other@example.com' };
  await me.signIn(google);
  const link = () => me.start({ intent: 'link', method: 'passkey' });
  assert.equal(await me.finish(await link(), { sub: 'auth0|other' }), 'other-email');
  const start = await link();
  me.jar.delete('__Host-st_session');
  assert.equal(await me.finish(start, passkey), 'expired');
  assert.equal(count(ctx, 'identities'), 1);
  assert.deepEqual(ctx.removed, []);
});

test('メール認証の再接続: 断ったとき、その操作で作られた登録だけを Auth0 から消す。前からの登録と、時刻や照合が分からないときは残す', async () => {
  const ctx = setup(MANAGEMENT), me = browser(ctx), other = 'auth0|other', iso = ms => new Date(ms).toISOString();
  ctx.auth0.emails = { [google.sub]: 'me@example.com', [other]: 'other@example.com' };
  await me.signIn(google);
  const finish = async (intent, made, as = { sub: other }) => {
    const start = await me.start({ intent, method: 'passkey' });
    ctx.auth0.created = { [other]: made() };
    return [await me.finish(start, as), ctx.removed.splice(0)];
  };
  const before = () => iso(Date.now() - 60_000), after = () => iso(Date.now() + 5);
  assert.deepEqual(await finish('link', before), ['other-email', []]);
  assert.deepEqual(await finish('link', () => undefined), ['other-email', []]);
  assert.deepEqual(await finish('link', () => 500), ['other-email', []]);
  assert.deepEqual(await finish('link', after), ['other-email', [other]]);
  // 照合の通信に失敗しただけなら、作ったばかりの登録も残し、やり直せる
  ctx.auth0.emailStatus = 500;
  assert.deepEqual(await finish('link', after), ['failed', []]);
  ctx.auth0.emailStatus = 0;
  // 足す前の本人確認で、別のメール認証を選んだとき
  ctx.env.DB.db.exec('UPDATE users SET created_at = 1; UPDATE identities SET created_at = 1');
  const now = { sub: other, auth_time: nowSeconds() };
  assert.deepEqual(await finish('add', before, now), ['mismatch', []]);
  assert.deepEqual(await finish('add', after, now), ['mismatch', [other]]);
  // Auth0 に聞いている間に、別のタブでその登録が tk.st のアカウントになったら消さない
  const start = await me.start({ intent: 'add', method: 'passkey' });
  ctx.auth0.created = { get [other]() { ctx.env.DB.db.prepare("INSERT OR IGNORE INTO identities (issuer, sub, user_id, method, created_at) SELECT issuer, ?, 'someone', 'passkey', 1 FROM identities LIMIT 1").run(other); return after(); } };
  assert.equal(await me.finish(start, { sub: other, auth_time: nowSeconds() }), 'mismatch');
  assert.equal(count(ctx, 'identities'), 2);
  assert.deepEqual(ctx.removed, []);
  assert.deepEqual((await me.session()).user.methods, ['google']);
});

test('メール認証の再接続: 同じメールでも別の tk.st アカウントとは統合しない', async () => {
  const ctx = setup(MANAGEMENT), me = browser(ctx), other = browser(ctx);
  ctx.auth0.emails = { [google.sub]: 'two@example.com', [passkey.sub]: 'two@example.com' };
  await other.signIn(passkey); await me.signIn(google);
  const start = await me.start({ intent: 'link', method: 'passkey' });
  assert.equal(start.searchParams.has('screen_hint'), false);
  assert.equal(await me.finish(start, passkey), 'in-use');
  assert.deepEqual((await me.session()).user.methods, ['google']);
  assert.deepEqual((await other.session()).user.methods, ['passkey']);
  assert.deepEqual(ctx.removed, []);
});

test('方法の追加: パスキーと Google を1人に束ね、別の人の方法は奪わない', async () => {
  const ctx = setup(), me = browser(ctx);
  await me.signIn(google);
  const url = await me.start({ intent: 'link', method: 'passkey' });
  assert.equal(url.searchParams.get('connection'), 'db'); assert.equal(url.searchParams.get('screen_hint'), 'signup');
  assert.equal(await me.finish(url, passkey), 'linked');
  assert.deepEqual((await me.session()).user.methods, ['google', 'passkey']);
  const phone = browser(ctx); assert.equal(await phone.signIn(passkey), 'signed-in');
  assert.equal((await phone.session()).user.ref, (await me.session()).user.ref);
  // 入った方法は、同じ人でもサインインごとに答える。方法を足しただけでは変わらない
  assert.deepEqual([(await me.session()).user.by, (await phone.session()).user.by], ['google', 'passkey']);
  // 名前にメールアドレスを使わない
  const third = browser(ctx); await third.signIn({ sub: 'auth0|2', name: 'x@example.com', nickname: 'x' });
  assert.equal((await third.session()).user.name, 'x');
  assert.equal(await third.finish(await third.start({ intent: 'link', method: 'google' }), google), 'in-use');
  assert.deepEqual((await third.session()).user.methods, ['passkey']);
  // 始めた後に別の人へ替わっていたら、足さない
  const pending = await third.start({ intent: 'link', method: 'google' });
  assert.equal(pending.searchParams.has('screen_hint'), false);
  third.jar.set('__Host-st_session', me.jar.get('__Host-st_session'));
  assert.equal(await third.finish(pending, { sub: 'google-oauth2|9' }), 'expired');
  assert.equal((await browser(ctx).start({ intent: 'link', method: 'google' })).status, 401);
});

test('更新: 別のオリジン・CSRF の無い要求・サインアウト後・無効な利用者を断る', async () => {
  const ctx = setup(), me = browser(ctx); await me.signIn(google);
  const body = { epoch: 1, items: [{ id: 'chat:a', base: 0, body: { a: 1 } }] }, path = '/user/api/magi/sync?epoch=1';
  assert.equal((await me.send('POST', path, { body, origin: 'https://evil.test' })).status, 403);
  assert.equal((await me.send('POST', path, { body, site: 'same-site' })).status, 403);
  assert.equal((await me.send('POST', path, { body, headers: { 'X-ST-CSRF': 'x' } })).status, 403);
  assert.equal((await me.send('GET', path, { site: 'cross-site' })).status, 403);
  assert.equal((await me.send('POST', '/user/api/login', { body: { intent: 'login' }, origin: 'null' })).status, 403);
  assert.equal((await me.send('POST', path, { body })).status, 200);
  const copy = browser(ctx); await copy.signIn(google);
  assert.equal((await me.send('POST', '/user/api/logout', { body: { all: true } })).status, 200);
  assert.equal((await copy.send('GET', path)).status, 401);
  await copy.signIn(google); ctx.env.DB.db.exec("UPDATE users SET status = 'blocked'");
  assert.equal((await copy.send('GET', path)).status, 401);
  assert.equal(await copy.signIn(google), 'blocked');
  assert.equal((await me.send('GET', '/user/api/toString')).status, 404);
});

test('止めているとき・回数の上限・セッションの期限と片付け', async () => {
  const off = setup({ LOGIN_ENABLED: 'false' });
  assert.deepEqual(await browser(off).session(), { enabled: false, methods: ['google', 'passkey'], user: null });
  assert.equal((await browser(off).start()).status, 503);
  assert.equal((await setup({ AUTH0_CLIENT_SECRET: '' }) && await browser(setup({ AUTH0_CLIENT_SECRET: '' })).session()).enabled, false);

  const ctx = setup();
  for (let i = 0; i < 10; i++) assert.equal(await browser(ctx, `2001:db8:1:2::${i + 1}`).signIn({ sub: `auth0|n${i}` }), 'created');
  assert.equal(await browser(ctx, '2001:db8:1:2:ffff::1').signIn({ sub: 'auth0|n10' }), 'limited');
  const me = browser(ctx, '192.0.2.9'); await me.signIn(google);
  ctx.env.DB.db.prepare('UPDATE web_sessions SET used_at = ?').run(Date.now() - 31 * 864e5);
  assert.equal((await me.session()).user, null); assert.equal(me.jar.has('__Host-st_session'), false);
  await worker.scheduled({}, ctx.env); assert.equal(count(ctx, 'web_sessions'), 0);
  assert.equal(ipGroup('::ffff:192.0.2.1'), '192.0.2.1'); assert.equal(ipGroup('2001:db8::1'), '2001:db8:0:0::/64');
});

const nowSeconds = () => Math.floor(Date.now() / 1000);
const confirmDelete = async (me, claims) => me.finish(await me.start({ intent: 'delete' }), { auth_time: nowSeconds(), ...claims });
const deleteAccount = me => me.send('POST', '/user/api/delete', { body: {} });

test('瞑想はサインインした本人だけが順に進め、MAGI 同期とは別に保存する', async () => {
  const ctx = setup(MANAGEMENT), me = browser(ctx), phone = browser(ctx), other = browser(ctx);
  const post = (who, stage, headers) => who.send('POST', '/user/api/meditation', { body: { stage }, headers });
  assert.equal((await post(me, 1)).status, 401);
  await me.signIn(google); await phone.signIn(google); await other.signIn(passkey);
  assert.equal((await me.session()).user.meditation, 0);
  assert.equal((await post(me, 1, { 'X-ST-CSRF': 'bad' })).status, 403);
  assert.equal((await post(me, 1, { 'X-ST-Account': other.ref })).status, 409);
  for (const bad of [0, '1', 1.5, 6]) assert.equal((await post(me, bad)).status, 400);
  assert.equal((await post(me, 5)).status, 409);
  assert.deepEqual(await (await post(me, 1)).json(), { stage: 1 });
  assert.equal((await post(me, 3)).status, 409);
  for (const stage of [2, 3, 4, 5]) assert.deepEqual(await (await post(phone, stage)).json(), { stage });
  assert.deepEqual(await (await post(me, 2)).json(), { stage: 5 });
  assert.equal((await me.session()).user.meditation, 5);
  assert.equal((await other.session()).user.meditation, 0);
  assert.equal(await confirmDelete(me, google), 'confirm-delete');
  assert.equal((await deleteAccount(me)).status, 200);
  assert.equal(count(ctx, 'sync_items'), 0);
});

test('実績は本人の分だけを足し合わせ、減らさず、アカウントの削除で消える', async () => {
  const ctx = setup(MANAGEMENT), me = browser(ctx), phone = browser(ctx), other = browser(ctx), empty = { got: {}, parts: {} };
  const post = (who, body, headers) => who.send('POST', '/user/api/achievements', { body, headers });
  const saved = async (who, body) => { const res = await post(who, body); assert.equal(res.status, 200); return (await res.json()).achievements; };
  assert.equal((await post(me, empty)).status, 401);
  await me.signIn(google); await phone.signIn(google); await other.signIn(passkey);
  assert.deepEqual((await me.session()).user.achievements, empty);
  assert.equal((await post(me, empty, { 'X-ST-CSRF': 'bad' })).status, 403);
  assert.equal((await post(me, empty, { 'X-ST-Account': other.ref })).status, 409);
  for (const bad of [{}, { got: [], parts: {} }, { got: { mat: '1' }, parts: {} }, { got: { mat: -1 }, parts: {} }, { got: { 'a b': 1 }, parts: {} }, { got: { ['x'.repeat(13)]: 1 }, parts: {} },
    { got: {}, parts: { id: '2.0' } }, { got: {}, parts: { id: ['<b>'] } }, { got: {}, parts: { id: [1] } }]) assert.equal((await post(me, bad)).status, 400, JSON.stringify(bad));
  assert.deepEqual(await saved(me, { got: { mat: 1000 }, parts: { file: ['about'], id: ['2.0'] } }), { got: { mat: 1000 }, parts: { file: ['about'], id: ['2.0'] } });
  assert.deepEqual((await saved(other, { got: {}, parts: { time: ['flânerie'] } })).parts, { time: ['flânerie'] }); // 年表の分類は、英字だけではない
  // 別の端末の分を足す。取った時刻は先の方を残し、取れたものは途中の分から外す
  assert.deepEqual(await saved(phone, { got: { mat: 2000, id: 3000 }, parts: { file: ['pages', 'about'] } }), { got: { mat: 1000, id: 3000 }, parts: { file: ['about', 'pages'] } });
  // 古い端末が前の記録を送っても減らない。端末の時計が進んでいても、先の日付にしない
  const { got } = await saved(me, { got: { mat: 1000, constructor: Date.now() + 864e5 }, parts: { id: ['2.0'] } });
  assert.deepEqual(Object.keys(got), ['mat', 'id', 'constructor']); assert.ok(got.constructor <= Date.now());
  assert.deepEqual((await phone.session()).user.achievements, { got, parts: { file: ['about', 'pages'] } });
  assert.deepEqual((await other.session()).user.achievements.got, {});
  const many = n => ({ got: {}, parts: Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`p${n}${i}`, Array.from({ length: 20 }, (_, j) => 'x'.repeat(20) + n + String(j).padStart(2, '0'))])) });
  await saved(me, many(1));
  assert.equal((await post(me, many(2))).status, 413); // 1人分の大きさには上限がある
  const [one, two] = await Promise.all([saved(me, { got: { a1: 1 }, parts: {} }), saved(phone, { got: { a2: 2 }, parts: {} })]);
  assert.ok(one.got.a1 && two.got.a2);
  const all = (await me.session()).user.achievements.got; assert.ok(all.a1 && all.a2);
  assert.equal(await confirmDelete(me, google), 'confirm-delete');
  assert.equal((await deleteAccount(me)).status, 200);
  assert.equal(count(ctx, 'sync_items'), 1); // 別の人の分だけが残る
});

test('名前とアイコン: 本人が変えられ、方法を外しても残り、アカウントの削除で消える', async () => {
  const ctx = setup(MANAGEMENT), me = browser(ctx), phone = browser(ctx), other = browser(ctx);
  const post = (who, body, headers) => who.send('POST', '/user/api/profile', { body, headers });
  const webp = 'data:image/webp;base64,UklGRiQAAABXRUJQ', jpeg = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
  assert.equal((await post(me, { name: 'A' })).status, 401);
  await me.signIn(google); await phone.signIn(google); await other.signIn({ sub: 'auth0|2', nickname: 'x' });
  const first = (await me.session()).user.name; assert.ok(first); assert.equal((await me.session()).user.icon, '');
  assert.equal((await post(me, { name: 'A' }, { 'X-ST-CSRF': 'bad' })).status, 403);
  assert.equal((await post(me, { name: 'A' }, { 'X-ST-Account': other.ref })).status, 409);
  for (const bad of [{}, { name: '' }, { name: ' \n ' }, { name: '\u200b' }, { name: null }, { name: 1 }, { name: 'あ'.repeat(51) }, { icon: '' }, { icon: 1 }, { icon: 'https://example.com/a.png' },
    { icon: 'data:image/svg+xml;base64,PHN2Zz4=' }, { icon: 'data:image/webp;base64,PHN2Zz4=' }, { icon: jpeg + '"onerror=' }, { name: 'B', icon: 'x' }]) assert.equal((await post(me, bad)).status, 400, JSON.stringify(bad));
  assert.equal((await post(me, { icon: webp + 'A'.repeat(24000) })).status, 400);
  assert.equal((await post(me, { icon: webp + 'A'.repeat(40000) })).status, 413);
  assert.equal((await me.session()).user.name, first);
  assert.deepEqual(await (await post(me, { name: '  武田\n 伸也👩‍💻 ', icon: webp })).json(), { name: '武田 伸也👩‍💻', called: true, icon: webp });
  assert.deepEqual(await (await post(phone, { icon: jpeg })).json(), { name: '武田 伸也👩‍💻', called: true, icon: jpeg });
  const { user } = await me.session(); assert.equal(user.name, '武田 伸也👩‍💻'); assert.equal(user.icon, jpeg);
  assert.notEqual((await other.session()).user.name, user.name); assert.equal((await other.session()).user.icon, '');
  // MAGI に置くのは呼び方だけ
  assert.equal((await me.send('POST', '/user/api/magi/sync', { body: { epoch: 1, items: [{ id: 'chat:a', base: 0, body: { a: 1 } }] } })).status, 200);
  assert.deepEqual((await (await me.send('GET', '/user/api/magi/sync?epoch=1')).json()).items.map(row => row.id), ['set:magi_personalization_v1', 'chat:a']);
  // 名前の出どころだった方法を外しても、決めた名前は変わらない
  await me.finish(await me.start({ intent: 'link', method: 'passkey' }), passkey);
  assert.equal(await me.through(await me.start({ intent: 'unlink', method: 'google' }), { ...google, auth_time: nowSeconds() }), 'unlinked');
  assert.equal((await me.session()).user.name, '武田 伸也👩‍💻');
  assert.deepEqual(await (await post(me, { icon: null })).json(), { name: '武田 伸也👩‍💻', called: true, icon: '' });
  let status; for (let i = 0; i < 60 && status !== 429; i++) status = (await post(me, { name: 'n' + i })).status;
  assert.equal(status, 429);
  assert.equal(await confirmDelete(me, passkey), 'confirm-delete');
  assert.equal((await deleteAccount(me)).status, 200);
  assert.equal(count(ctx, 'sync_items'), 0);
  assert.equal(ctx.env.DB.db.prepare("SELECT COUNT(*) AS n FROM counters WHERE key LIKE 'profile:%'").get().n, 0);
});

test('名前と MAGI の呼び方: 1つの名前として扱い、どちらで変えても両方が変わる', async () => {
  const ctx = setup(), me = browser(ctx), db = ctx.env.DB.db; await me.signIn(google);
  const KEY = 'set:magi_personalization_v1', setting = (name, text = '', enabled = true) => JSON.stringify({ version: 1, enabled, preferred_name: name, custom_instructions: text });
  const items = async (epoch = 1) => (await (await me.send('GET', '/user/api/magi/sync?epoch=' + epoch)).json()).items;
  const push = async (base, body, epoch = 1) => (await (await me.send('POST', '/user/api/magi/sync', { body: { epoch, items: [{ id: KEY, base, body }] } })).json()).results[0];
  const user = async () => { const { name, called } = (await me.session()).user; return [name, called]; };
  const row = name => db.prepare("UPDATE sync_items SET body = ? WHERE app = 'profile' AND id = 'name'").run(name);
  // サインインの方法から取っただけの名前は、MAGI に渡さない
  assert.deepEqual(await user(), ['Shinya T', false]); assert.deepEqual(await items(), []);
  // MAGI の設定で決めた呼び方が、プロフィールの名前になる
  const first = await push(0, setting('たけださん', '短く')); assert.equal(first.status, 'ok'); assert.deepEqual(await user(), ['たけださん', true]);
  // プロフィールで変えると、カスタム指示を残して呼び方だけが変わり、ふつうの同期で届く
  assert.equal((await me.send('POST', '/user/api/profile', { body: { name: '\u200f伸也' } })).status, 200);
  let [item] = await items(); assert.equal(item.body, setting('伸也', '短く')); assert.ok(item.rev > first.rev); assert.deepEqual(await user(), ['伸也', true]);
  assert.equal((await push(first.rev, setting('古い'))).status, 'conflict');
  // 変わっていなければ書かない
  await user(); assert.equal((await items())[0].rev, item.rev);
  // MAGI の設定で変えた名前は、プロフィールにも入る。カスタム指示だけの変更では触らない
  let done = await push(item.rev, setting('Shin')); assert.deepEqual(await user(), ['Shin', true]); assert.equal((await items())[0].rev, done.rev);
  done = await push(done.rev, setting('Shin', '短く')); assert.deepEqual(await user(), ['Shin', true]); assert.equal((await items())[0].body, setting('Shin', '短く'));
  // MAGI のデータが無くなっても、最後に決めた名前が残る
  clear(db); assert.deepEqual(await user(), ['Shin', true]);
  assert.deepEqual((await items(2)).map(one => one.body), [setting('Shin')]);
  // 空にしたら呼ばず、サインインの方法から取った名前に戻る。データが無くなっても、前の名前は戻らない
  assert.equal((await push((await items(2))[0].rev, setting('', '短く'), 2)).status, 'ok'); assert.deepEqual(await user(), ['Shinya T', false]);
  clear(db); assert.deepEqual(await user(), ['Shinya T', false]); assert.deepEqual(await items(3), []);
  // この変更より前に決めた名前は、開いたときに写す。書く向きを変える文字は落とし、オフの指示や壊れた中身は引き継がない
  assert.equal((await me.send('POST', '/user/api/profile', { body: { name: 'A' } })).status, 200);
  assert.equal((await push((await items(3))[0].rev, setting('A', '使わない指示', false), 3)).status, 'ok'); assert.deepEqual(await user(), ['Shinya T', false]);
  assert.equal((await me.send('POST', '/user/api/profile', { body: { name: 'B' } })).status, 200); row('\u200fC'); assert.deepEqual(await user(), ['C', true]); assert.equal((await items(3))[0].body, setting('C'));
  // 続いた空白は、画面の書き方のまま残す
  const spaced = await push((await items(3))[0].rev, setting('武田　 伸也'), 3); assert.deepEqual(await user(), ['武田 伸也', true]); assert.equal((await items(3))[0].rev, spaced.rev);
  assert.equal((await push(spaced.rev, setting('C'), 3)).status, 'ok');
  // 照合で負けた書き込みは、名前も変えない
  assert.equal((await push(1, setting('D'), 3)).status, 'conflict'); assert.deepEqual(await user(), ['C', true]);
});

test('アカウントの削除: 本人確認のあと、tk.st と Auth0 の両方から消し、ほかの人は残す', async () => {
  const ctx = setup(MANAGEMENT), me = browser(ctx), phone = browser(ctx), other = browser(ctx);
  await me.signIn(google); await me.finish(await me.start({ intent: 'link', method: 'passkey' }), passkey);
  await phone.signIn(passkey); await other.signIn({ sub: 'auth0|2', nickname: 'x' });
  for (const one of [me, other]) assert.equal((await one.send('POST', '/user/api/magi/sync', { body: { epoch: 1, items: [{ id: 'chat:a', base: 0, body: { a: 1 } }] } })).status, 200);
  assert.equal((await me.session()).deletable, true);
  // 開いたままの画面を使った他人が、自分の方法を足して、それで消せないように
  assert.equal(await me.finish(await me.start({ intent: 'delete' }), { ...passkey, auth_time: nowSeconds() }), 'too-new'); assert.equal((await deleteAccount(me)).status, 403);
  ctx.env.DB.db.exec(`UPDATE identities SET created_at = created_at - ${8 * 864e5}`);
  const url = await me.start({ intent: 'delete' });
  assert.equal(url.searchParams.get('max_age'), '0'); assert.equal(url.searchParams.get('prompt'), 'login');
  assert.equal(await me.finish(url, { ...passkey, auth_time: nowSeconds() }), 'confirm-delete');
  // 本人確認だけでは消さない
  assert.equal(count(ctx, 'users'), 2); assert.equal((await me.session()).user.methods.length, 2);
  const response = await deleteAccount(me);
  assert.deepEqual(await response.json(), { deleted: true, pending: false }); assert.equal(me.jar.size, 0);
  assert.deepEqual(ctx.removed.sort(), ['auth0|1', 'google-oauth2|1']);
  for (const table of ['users', 'identities', 'web_sessions', 'sync_items']) assert.equal(count(ctx, table), 1, table);
  assert.equal(ctx.env.DB.db.prepare('SELECT COUNT(DISTINCT user_id) AS n FROM sync_items').get().n, 1); // サインインの状態や端末の名前も残さない
  assert.equal(ctx.env.DB.db.prepare("SELECT COUNT(*) AS n FROM counters WHERE key LIKE 'sync:%'").get().n, 1);
  assert.equal((await phone.send('GET', '/user/api/magi/sync?epoch=1')).status, 401);
  assert.ok((await other.session()).user);
  assert.equal(await me.signIn(google), 'created');
});

test('どのサインインも、始めた後に Auth0 で入ったものだけを受け取る', async () => {
  const ctx = setup(MANAGEMENT), me = browser(ctx);
  assert.equal(await me.signIn(google), 'created');
  for (const body of [{ intent: 'login' }, { intent: 'signup' }, { intent: 'login', method: 'google' }]) {
    const url = await me.start(body); assert.deepEqual(['prompt', 'max_age'].map(key => url.searchParams.get(key)), ['login', '0'], JSON.stringify(body));
  }
  const other = browser(ctx), sessions = () => ctx.env.DB.db.prepare('SELECT COUNT(*) AS n FROM web_sessions').get().n, before = sessions();
  for (const auth_time of [undefined, null, String(nowSeconds()), 0, nowSeconds() - 60, nowSeconds() - 86400]) assert.equal(await other.signIn({ ...google, auth_time }), 'failed', String(auth_time));
  assert.equal(sessions(), before); assert.equal((await other.session()).user, null);
  assert.equal(await me.finish(await me.start({ intent: 'link', method: 'passkey' }), { ...passkey, auth_time: nowSeconds() - 60 }), 'failed');
  assert.equal(await other.signIn({ ...google, auth_time: nowSeconds() - 5 }), 'signed-in'); // 時計の少しのずれは通す
  // 止めたときも、本人確認では確かめる
  ctx.env.SIGN_IN_TIME = 'false'; const off = browser(ctx); assert.equal(await off.signIn({ ...google, auth_time: undefined }), 'signed-in');
  assert.equal(await confirmDelete(off, { ...google, auth_time: undefined }), 'failed'); delete ctx.env.SIGN_IN_TIME;
  // 画面で時間がかかっても、始めた後に入っていれば通す
  const slow = browser(ctx), url = await slow.start(); ctx.env.DB.db.exec('UPDATE login_transactions SET expires_at = expires_at - 500000 WHERE used = 0');
  assert.equal(await slow.finish(url, { ...google, auth_time: nowSeconds() - 400 }), 'signed-in');
  // 本人確認は、始めた後でも5分より前なら断る
  assert.equal(await slow.signIn(google), 'signed-in'); const check = await slow.start({ intent: 'delete' });
  ctx.env.DB.db.exec('UPDATE login_transactions SET expires_at = expires_at - 500000 WHERE used = 0');
  assert.equal(await slow.finish(check, { ...google, auth_time: nowSeconds() - 400 }), 'failed');
});

test('アカウントの削除: 本人確認が無い・古い・別の人・期限切れ・使い回し・ほかのブラウザなら消さない', async () => {
  const ctx = setup(MANAGEMENT), me = browser(ctx), other = browser(ctx);
  await me.signIn(google); await other.signIn({ sub: 'auth0|2', nickname: 'x' });
  const refused = async (one = me) => { const r = await deleteAccount(one); assert.deepEqual([r.status, (await r.json()).error], [403, 'confirm_required']); };
  await refused();
  assert.equal(await confirmDelete(me, { ...google, auth_time: nowSeconds() - 400 }), 'failed'); await refused();
  assert.equal(await confirmDelete(me, { ...google, auth_time: undefined }), 'failed'); await refused();
  assert.equal(await confirmDelete(me, { sub: 'auth0|2' }), 'mismatch'); await refused();
  assert.equal(await confirmDelete(me, { sub: 'auth0|77' }), 'mismatch'); await refused();
  // ふつうのサインインを、本人確認の代わりにはできない
  await me.signIn(google); await refused();
  assert.equal(await confirmDelete(me, google), 'confirm-delete');
  const twin = browser(ctx); await twin.signIn(google); await refused(twin);
  other.jar.set('__Host-st_signin', me.jar.get('__Host-st_signin')); await refused(other);
  assert.equal((await me.send('POST', '/user/api/delete', { body: {}, headers: { 'X-ST-CSRF': 'x' } })).status, 403);
  assert.equal((await me.send('POST', '/user/api/delete', { body: {}, origin: 'https://evil.test' })).status, 403);
  ctx.env.DB.db.exec('UPDATE login_transactions SET expires_at = 1'); await refused();
  assert.equal(count(ctx, 'users'), 2);
  // だれのものでもない方法で確かめたら、Auth0 に残ったその利用者だけを消す
  assert.deepEqual(ctx.removed.splice(0), ['auth0|77']);
  assert.equal(await me.finish(await me.start({ intent: 'link', method: 'passkey' }), { sub: 'google-oauth2|8' }), 'failed'); assert.deepEqual(ctx.removed.splice(0), ['google-oauth2|8']);
  assert.equal(await me.finish(await me.start({ intent: 'link', method: 'passkey' }), { sub: 'auth0|2' }), 'in-use'); assert.deepEqual(ctx.removed, []);
  assert.equal((await browser(ctx).start({ intent: 'delete' })).status, 401);
  // サインインを止めている間も削除はでき、鍵がそろうまでは受け付けない
  ctx.env.LOGIN_ENABLED = 'false';
  assert.equal(await confirmDelete(me, google), 'confirm-delete'); assert.equal((await deleteAccount(me)).status, 200); assert.deepEqual(ctx.removed, ['google-oauth2|1']);
  const none = setup(), her = browser(none); await her.signIn(google);
  assert.equal((await her.session()).deletable, false); assert.equal((await her.start({ intent: 'delete' })).status, 503); assert.equal((await deleteAccount(her)).status, 503);
});

test('アカウントの削除: Auth0 が失敗しても tk.st のデータはすぐ消え、残りは後で片付く', async () => {
  for (const later of ['cron', 'sign-in']) {
    const ctx = setup(MANAGEMENT), me = browser(ctx); await me.signIn(google);
    await me.send('POST', '/user/api/magi/sync', { body: { epoch: 1, items: [{ id: 'chat:a', base: 0, body: { a: 1 } }] } });
    ctx.auth0.status = 500; await confirmDelete(me, google);
    assert.deepEqual(await (await deleteAccount(me)).json(), { deleted: true, pending: true });
    assert.equal(count(ctx, 'sync_items'), 0); assert.equal(count(ctx, 'web_sessions'), 0);
    assert.deepEqual({ ...ctx.env.DB.db.prepare('SELECT status, name FROM users').get() }, { status: 'deleting', name: '' });
    assert.equal(await me.signIn(google), 'deleting'); assert.equal(me.jar.has('__Host-st_session'), false);
    ctx.auth0.status = 404; // もう居ない人も、消えたものとして扱う
    if (later === 'cron') await worker.scheduled({}, ctx.env); else assert.equal(await me.signIn(google), 'delete-finished');
    assert.equal(count(ctx, 'users') + count(ctx, 'identities'), 0);
    assert.equal(await me.signIn(google), 'created');
  }
});

test('方法を外す: 本人確認のあと1つだけ外し、Auth0 からも消す。最後の1つは外せない', async () => {
  const ctx = setup(MANAGEMENT), me = browser(ctx), other = browser(ctx);
  const unlink = async (method, claims) => { const url = await me.start({ intent: 'unlink', method }); return url.status ?? me.through(url, { auth_time: nowSeconds(), ...claims }); };
  await me.signIn(google); await other.signIn({ sub: 'auth0|2', nickname: 'x' });
  assert.equal(await unlink('google', google), 409); // ほかに無い
  await me.finish(await me.start({ intent: 'link', method: 'passkey' }), passkey);
  for (const bad of ['github', 'toString', undefined, null]) assert.equal(await unlink(bad, google), 409);
  const url = await me.start({ intent: 'unlink', method: 'google' });
  assert.deepEqual(['connection', 'max_age', 'prompt'].map(key => url.searchParams.get(key)), [null, '0', 'login']);
  // 古い確認・別の人の確認・ログインしていない人では外れない
  ctx.env.DB.db.exec("UPDATE identities SET created_at = created_at - 1000 WHERE method = 'google'");
  assert.equal(await unlink('google', { ...google, auth_time: nowSeconds() - 400 }), 'failed');
  assert.equal(await unlink('google', { sub: 'auth0|2' }), 'mismatch');
  assert.equal(await unlink('google', { sub: 'auth0|77' }), 'mismatch'); assert.deepEqual(ctx.removed.splice(0), ['auth0|77']);
  assert.equal((await browser(ctx).start({ intent: 'unlink', method: 'google' })).status, 401);
  assert.equal((await me.send('POST', '/user/api/login', { body: { intent: 'unlink', method: 'google' }, headers: { 'X-ST-CSRF': 'x' } })).status, 403);
  // 本人確認から戻っただけでは外れない。削除の確認には使えず、時間がたつと使えない
  assert.equal(await me.finish(await me.start({ intent: 'unlink', method: 'google' }), { ...google, auth_time: nowSeconds() }), 'confirm-unlink-google');
  assert.equal((await me.send('POST', '/user/api/delete', { body: {} })).status, 403);
  ctx.env.DB.db.exec('UPDATE login_transactions SET expires_at = 1 WHERE used = 2'); assert.equal(await me.remove('unlink-google'), 403);
  assert.deepEqual((await me.session()).user.methods, ['google', 'passkey']);
  // 2つの画面で、最後の2つを同時に外そうとしても、1つは残る
  const second = await me.start({ intent: 'unlink', method: 'passkey' }), kept = me.jar.get('__Host-st_signin');
  // 足したばかりの方法で、前からある方法は外せない（7日たつか、外す方法そのものなら外せる）
  assert.equal(await unlink('google', passkey), 'too-new');
  ctx.env.DB.db.exec(`UPDATE identities SET created_at = created_at - ${8 * 864e5}`);
  const phone = browser(ctx); await phone.signIn(google);
  // アプリへ渡す途中だった合図も使えなくなる
  ctx.env.DB.db.exec("UPDATE login_transactions SET used = 3 WHERE state_hash = (SELECT state_hash FROM login_transactions WHERE used = 1 AND user_id IS NOT NULL LIMIT 1)");
  assert.equal(await unlink('google', passkey), 'unlinked');
  assert.equal(ctx.env.DB.db.prepare('SELECT COUNT(*) AS n FROM login_transactions WHERE used = 3').get().n, 0);
  assert.deepEqual(ctx.removed.splice(0), ['google-oauth2|1']);
  // ほかの端末はサインアウトし、名前は確かめた方法のものになる
  assert.equal((await phone.session()).user, null); assert.equal((await me.session()).user.name, 'someone');
  me.jar.set('__Host-st_signin', kept);
  assert.equal(await me.through(second, { ...passkey, auth_time: nowSeconds() }), 'last-method');
  assert.deepEqual([(await me.session()).user.methods, count(ctx, 'users'), count(ctx, 'identities'), ctx.removed], [['passkey'], 2, 2, []]);
  // 外した方法で入ると、別の新しいアカウントになる
  const { ref } = (await me.session()).user, again = browser(ctx);
  assert.equal(await again.signIn(google), 'created'); assert.notEqual((await again.session()).user.ref, ref);
});

test('方法を外す: Auth0 が失敗したら後で片付け、出すのをやめた方法しか残らないときは外さない', async () => {
  const ctx = setup({ ...MANAGEMENT, AUTH0_GITHUB_CONNECTION: 'gh' }), me = browser(ctx), github = { sub: 'github|7', name: 'octo' };
  await me.signIn(google); await me.finish(await me.start({ intent: 'link', method: 'github' }), github);
  ctx.env.AUTH0_GITHUB_CONNECTION = '';
  assert.equal((await me.start({ intent: 'unlink', method: 'google' })).status, 409);
  ctx.auth0.status = 500;
  assert.equal(await me.through(await me.start({ intent: 'unlink', method: 'github' }), { ...google, auth_time: nowSeconds() }), 'unlinked-pending');
  assert.deepEqual([(await me.session()).user.methods, count(ctx, 'identities')], [['google'], 2]);
  // 片付けが残っている間に、外した方法で入る・もう一度足す
  ctx.env.AUTH0_GITHUB_CONNECTION = 'gh';
  assert.equal(await browser(ctx).signIn(github), 'method-removed');
  const add = async () => me.finish(await me.start({ intent: 'link', method: 'github' }), github);
  assert.equal(await add(), 'link-pending');
  ctx.auth0.status = 204; assert.equal(await add(), 'link-again'); assert.deepEqual(ctx.removed.splice(0), ['github|7']); assert.equal(await add(), 'linked');
  // 2つの画面で同じ方法を外しても、外れたと伝える。外す方法の名前は残さず、次に入ったときに付け直す
  const twice = await me.start({ intent: 'unlink', method: 'github' }), kept = me.jar.get('__Host-st_signin');
  ctx.auth0.status = 500; ctx.env.DB.db.exec("UPDATE users SET name = 'octo' WHERE status = 'active'");
  assert.equal(await me.through(await me.start({ intent: 'unlink', method: 'github' }), { ...github, auth_time: nowSeconds() }), 'unlinked-pending');
  assert.equal((await me.session()).user.name, '');
  me.jar.set('__Host-st_signin', kept); assert.equal(await me.through(twice, { ...google, auth_time: nowSeconds() }), 'unlinked');
  const later = browser(ctx); await later.signIn(google); assert.equal((await later.session()).user.name, 'Shinya T');
  ctx.auth0.status = 204; await worker.scheduled({}, ctx.env);
  assert.deepEqual([ctx.removed, count(ctx, 'identities'), count(ctx, 'users')], [['github|7'], 1, 1]);
  ctx.env.LOGIN_ENABLED = 'false'; assert.equal((await me.start({ intent: 'unlink', method: 'google' })).status, 503);
  const none = setup(), her = browser(none); await her.signIn(google); assert.equal((await her.start({ intent: 'unlink', method: 'google' })).status, 503);
});

test('パスキーを足す: メールアドレスの接続で入り直し、本人のときだけ済んだと伝える', async () => {
  const ctx = setup(MANAGEMENT), me = browser(ctx), start = () => me.start({ intent: 'passkey' });
  await me.signIn(google); assert.equal((await start()).status, 409); // メールアドレスの登録が無い
  assert.equal((await browser(ctx).start({ intent: 'passkey' })).status, 401);
  await me.finish(await me.start({ intent: 'link', method: 'passkey' }), passkey);
  const url = await start(), session = me.jar.get('__Host-st_session');
  assert.deepEqual(['connection', 'prompt', 'screen_hint'].map(key => url.searchParams.get(key)), ['db', 'login', null]);
  assert.equal(await me.finish(url, passkey), 'passkey-done');
  assert.equal(me.jar.get(NAME), session); // 方法を足して替えたばかりなので、1分は待つ
  shiftSeats(ctx, 2 * MINUTE); await me.session(); assert.equal(me.jar.get(NAME).slice(0, 43), session.slice(0, 43)); assert.notEqual(me.jar.get(NAME), session); // 同じサインインのまま、後ろ半分だけが替わる
  assert.equal(await me.finish(await start(), { sub: 'auth0|77' }), 'mismatch'); assert.deepEqual(ctx.removed, ['auth0|77']);
  assert.deepEqual((await me.session()).user.methods, ['google', 'passkey']);
});

test('パスキーの有無: 本人の分だけを Auth0 に聞き、権限が無いときは分からないと答える', async () => {
  const ctx = setup(MANAGEMENT), me = browser(ctx), ask = async (options) => { const response = await me.send('GET', '/user/api/passkey', options); return response.ok ? (await response.json()).passkey : response.status; };
  assert.equal(await ask(), 401);
  await me.signIn(google); ctx.auth0.methods = [500, {}]; assert.equal(await ask(), false); // メールアドレスの登録が無ければ、聞かない
  await me.finish(await me.start({ intent: 'link', method: 'passkey' }), passkey);
  assert.equal(await ask(), null);
  ctx.auth0.methods = [403, { error: 'insufficient_scope' }]; assert.equal(await ask(), null);
  ctx.auth0.methods = [200, [{ type: 'password' }]]; assert.equal(await ask(), false);
  ctx.auth0.methods = [200, [{ type: 'password' }, { type: 'passkey', id: 'passkey|x', user_agent: 'x' }]]; assert.equal(await ask(), true);
  assert.equal(await ask({ headers: { 'X-ST-Account': 'other' } }), 409); assert.equal(await ask({ site: 'cross-site' }), 403);
  ctx.env.DB.db.prepare("UPDATE counters SET count = 100 WHERE key LIKE 'passkey:%'").run(); assert.equal(await ask(), null);
});

test('メールアドレス: 本人の分だけを Auth0 から読み、メールアドレスで登録した方法を先に見て、保存しない', async () => {
  const ctx = setup(MANAGEMENT), me = browser(ctx), ask = async () => { ctx.auth0.asked.length = 0; const { totp, adding, ...rest } = await (await me.send('GET', '/user/api/passkey')).json(); return rest; };
  await me.signIn(google); const [first] = ctx.env.DB.db.prepare('SELECT sub FROM identities').all().map(row => row.sub);
  assert.deepEqual(await ask(), { passkey: false, email: '', emails: {}, mail: false }); // Auth0 に居ない人
  ctx.auth0.emails = { [first]: 'g@example.com', 'auth0|1': 'G@example.com', 'auth0|3': 'other@example.com' };
  assert.deepEqual(await ask(), { passkey: false, email: 'g@example.com', emails: { google: 'g@example.com' }, mail: false }); assert.deepEqual(ctx.auth0.asked, [first]);
  // 初めてならアドレスを入れておく。違うアドレスの登録は接続も削除もしない
  const add = async () => me.start({ intent: 'link', method: 'passkey' });
  assert.equal((await add()).searchParams.get('login_hint'), 'g@example.com');
  assert.equal((await me.start({ intent: 'link', method: 'google' })).status, 409);
  ctx.env.AUTH0_GITHUB_CONNECTION = 'gh';
  assert.equal((await me.start({ intent: 'link', method: 'github' })).searchParams.get('login_hint'), null);
  delete ctx.env.AUTH0_GITHUB_CONNECTION;
  Object.assign(ctx.auth0, { emailStatus: 500, emailFails: first }); assert.equal((await add()).searchParams.get('login_hint'), null); Object.assign(ctx.auth0, { emailStatus: 0, emailFails: '' });
  assert.equal(await me.finish(await add(), { sub: 'auth0|3' }), 'other-email'); assert.deepEqual(ctx.removed, []);
  assert.deepEqual((await me.session()).user.methods, ['google']);
  assert.equal(await me.finish(await add(), passkey), 'linked');
  assert.equal((await me.start({ intent: 'passkey' })).searchParams.get('login_hint'), 'G@example.com');
  ctx.auth0.methods = [200, [{ type: 'passkey', id: 'a' }]];
  assert.deepEqual(plain(await ask()), { passkey: true, password: null, removable: true, email: 'G@example.com', emails: { google: 'g@example.com', passkey: 'G@example.com' }, mail: false }); assert.deepEqual(ctx.auth0.asked, ['auth0|1', first]);
  ctx.auth0.emails['auth0|1'] = ''; assert.equal((await ask()).email, 'g@example.com'); // 無い方法は飛ばす
  ctx.auth0.methods = [403, {}]; assert.deepEqual(await ask(), { passkey: null, email: 'g@example.com', emails: { google: 'g@example.com' }, mail: false });
  Object.assign(ctx.auth0, { emailStatus: 500, emailFails: 'auth0|1' }); assert.equal((await ask()).email, 'g@example.com'); ctx.auth0.emailFails = ''; // 1つだけ失敗しても、ほかで分かれば出す
  ctx.auth0.emailStatus = 403; ctx.auth0.methods = [200, []]; assert.deepEqual(plain(await ask()), { passkey: false, password: null, removable: false, email: null, emails: {}, mail: false }); // 権限が無くても、パスキーは分かる
  assert.equal((await me.start({ intent: 'passkey' })).searchParams.get('login_hint'), null);
  const dump = JSON.stringify(['users', 'identities', 'sync_items', 'web_sessions'].map(table => ctx.env.DB.db.prepare('SELECT * FROM ' + table).all())); assert.ok(!dump.includes('example.com'));
});

test('パスキーだけを外す: 本人確認のあとに全部消し、メールアドレスは残し、ほかの端末をサインアウトする', async () => {
  const ctx = setup(MANAGEMENT), me = browser(ctx), phone = browser(ctx), start = () => me.start({ intent: 'passkey-remove' }), now = { auth_time: nowSeconds() };
  const two = () => [200, [{ type: 'passkey', id: 'passkey|a' }, { type: 'totp', id: 't' }, { type: 'passkey', id: 'passkey|b' }]], state = async () => { const { passkey, password, removable, email } = await (await me.send('GET', '/user/api/passkey')).json(); return { passkey, password, removable, email }; };
  await me.signIn(google); assert.equal((await start()).status, 409); // メールアドレスの登録が無い
  await me.finish(await me.start({ intent: 'link', method: 'passkey' }), passkey); await phone.signIn(passkey);
  ctx.auth0.methods = two(); assert.deepEqual(await state(), { passkey: true, password: null, removable: true, email: '' });
  assert.equal(await me.finish(await start(), { ...google, auth_time: nowSeconds() - 400 }), 'failed'); // 前のサインインのままでは外せない
  ctx.auth0.scope = 'delete:users read:authentication_methods'; assert.deepEqual(await state(), { passkey: true, password: null, removable: false, email: '' }); // 消す権限が無ければ、ボタンを出さない
  ctx.auth0.scope += ' delete:authentication_methods';
  // 本人確認だけでは何も消えず、最後の確認は1回だけ、そのブラウザだけで使える
  assert.equal(await me.finish(await start(), { ...google, ...now }), 'confirm-passkey-remove'); assert.equal(ctx.auth0.methods[1].length, 3);
  await phone.session(); assert.equal(await phone.remove('passkey-remove'), 403); await me.session(); assert.equal(await me.remove('unlink-passkey'), 403); // 画面と違う操作は通さない
  await me.session();
  ctx.auth0.passkeyStatus = 403; assert.equal(await me.through(await start(), { ...google, ...now }), 'passkey-kept'); assert.equal((await phone.session()).user, null); // 途中で失敗しても、ほかの端末は先にサインアウトする
  ctx.auth0.passkeyStatus = 0; assert.equal(await me.through(await start(), { ...google, ...now }), 'passkey-removed');
  assert.deepEqual(ctx.auth0.methods[1], [{ type: 'totp', id: 't' }]); assert.deepEqual(ctx.removed, []);
  assert.deepEqual((await me.session()).user.methods, ['google', 'passkey']); assert.equal((await phone.session()).user, null);
  assert.deepEqual(await state(), { passkey: false, password: null, removable: false, email: '' });
});

test('パスキーだけを外す: ただ1つの入り方と、足したばかりの方法での確認では外さない', async () => {
  const ctx = setup(MANAGEMENT), me = browser(ctx), now = { auth_time: nowSeconds() }, start = () => me.start({ intent: 'passkey-remove' }), one = { type: 'passkey', id: 'passkey|a' };
  await me.signIn(passkey); ctx.auth0.methods = [200, [one]];
  assert.deepEqual(plain(await (await me.send('GET', '/user/api/passkey')).json()), { passkey: true, password: null, removable: false, email: '', emails: {}, mail: false });
  assert.equal(await me.through(await start(), { ...passkey, ...now }), 'last-method'); assert.equal(ctx.auth0.methods[1].length, 1);
  ctx.env.DB.db.prepare('UPDATE identities SET created_at = created_at - 1000').run();
  await me.finish(await me.start({ intent: 'link', method: 'google' }), google);
  assert.equal(await me.through(await start(), { ...google, ...now }), 'too-new'); assert.equal(ctx.auth0.methods[1].length, 1);
  ctx.auth0.methods = [200, [one, { type: 'password', id: 'p' }]];
  assert.equal(await me.through(await start(), { ...passkey, ...now }), 'passkey-removed');
  const none = setup(), her = browser(none); await her.signIn(passkey); assert.equal((await her.start({ intent: 'passkey-remove' })).status, 503);
});

const by = name => ({ ...passkey, [VIA]: name });
const GUARD = { ...MANAGEMENT, PASSWORD_GUARD: 'true' };
const KEY = (id = 'passkey|a', created = Date.now() - 86400000) => ({ type: 'passkey', id, created_at: new Date(created).toISOString() }), PASSWORD = { type: 'password', id: 'p' };
const gateRow = ctx => ctx.env.DB.db.prepare("SELECT body FROM sync_items WHERE app = 'password' AND id = 'gate'").get()?.body.split(':')[0];
test('パスワードの入口: パスキーがある人はパスワードで入れず、本人確認にも使えない', async () => {
  const ctx = setup(GUARD), me = browser(ctx), gate = async () => (await (await me.send('GET', '/user/api/passkey')).json()).gate; noCodes(ctx);
  assert.equal(await me.signIn(by('pwd')), 'created'); ctx.auth0.methods = [200, [PASSWORD]];
  assert.equal(await gate(), 'none'); assert.equal(gateRow(ctx), undefined);
  // パスキーが無いうちに開けておくことは、できない（あとで作っても閉じなくなる）
  await me.finish(await me.start({ intent: 'password-open' }), { ...by('pwd'), auth_time: nowSeconds() }); assert.equal((await me.send('POST', '/user/api/password', { body: { open: true } })).status, 409);
  assert.equal(await browser(ctx).signIn(by('pwd')), 'signed-in'); // パスキーが無い間は、これまでどおり
  // 1つでもあれば閉じる。同期しないパスキーでも同じ
  ctx.auth0.methods = [200, [PASSWORD, { ...KEY(), credential_device_type: 'single_device' }]];
  const other = browser(ctx);
  assert.equal(await other.signIn(by('pwd')), 'password-off'); assert.equal(gateRow(ctx), 'seen'); assert.ok((await me.session()).user); assert.equal((await other.session()).user, null); assert.equal(other.jar.size, 0);
  assert.equal(await other.signIn(by('passkey')), 'signed-in-shut'); assert.equal(gateRow(ctx), 'shut'); assert.equal((await me.session()).user, null); // 本人がパスキーで来たときに知らせ、前からのサインインを終わらせる
  assert.equal(await me.signIn(by('passkey')), 'signed-in'); assert.equal(await gate(), 'shut');
  const now = { auth_time: nowSeconds() };
  for (const intent of ['delete', 'email', 'passkey-remove', 'password-open']) {
    const start = await me.start({ intent }); if (intent === 'email') { assert.equal(start.status, 503); continue; }
    assert.equal(await me.finish(start, { ...by('pwd'), ...now }), 'password-off');
  }
  assert.equal((await me.send('POST', '/user/api/delete', { body: {} })).status, 403);
  // アプリからのサインインも同じ
  ctx.env.APP_SIGN_IN = 'true';
  const start = await me.send('GET', '/user/api/app/start?' + new URLSearchParams({ intent: 'login', method: 'passkey', challenge: 'a'.repeat(43) }), { headers: { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' } });
  assert.equal(await me.finish(new URL(start.headers.get('Location')), by('pwd')), ORIGIN + '/user/app#account=password-off');
  // ほかの人の決めた状態や、ほかの方法には影響しない
  assert.equal(await browser(ctx).signIn(google), 'created');
});

test('パスワードの入口: 本人確認をすれば開けられ、閉じるのはそのまま。最後のパスキーを外すと、また入れる', async () => {
  const ctx = setup(GUARD), me = browser(ctx), now = { auth_time: nowSeconds() }, set = async (open, options) => { const response = await me.send('POST', '/user/api/password', { body: { open }, ...options }); return response.ok ? (await response.json()).gate : response.status; }; noCodes(ctx);
  await me.signIn(by('passkey')); ctx.auth0.methods = [200, [PASSWORD, KEY()]];
  assert.equal(await set(true), 403); assert.equal(await set('yes'), 400); assert.equal(await set(true, { origin: 'https://evil.example' }), 403);
  assert.equal(await me.finish(await me.start({ intent: 'delete' }), { ...by('passkey'), ...now }), 'confirm-delete'); assert.equal(await set(true), 403); // ほかの操作の本人確認では開けない
  assert.equal(await me.finish(await me.start({ intent: 'password-open' }), { ...by('passkey'), ...now }), 'confirm-password-open');
  assert.equal(await browser(ctx).signIn(by('pwd')), 'password-off'); // 最後の確認までは、閉じたまま
  assert.equal(await set(true), 'open'); assert.equal(await set(true), 403);
  assert.equal(await browser(ctx).signIn(by('pwd')), 'signed-in');
  assert.equal((await (await me.send('GET', '/user/api/passkey')).json()).gate, 'open'); assert.equal(gateRow(ctx), 'open');
  assert.equal(await me.finish(await me.start({ intent: 'passkey' }), by('pwd')), 'passkey-done'); assert.equal(gateRow(ctx), 'open'); // 本人の選択は、勝手に戻さない
  const phone = browser(ctx); await phone.signIn(by('pwd'));
  assert.equal(await set(false), 'shut'); assert.equal((await phone.session()).user, null); assert.ok((await me.session()).user); assert.equal(await browser(ctx).signIn(by('pwd')), 'password-off');
  await me.finish(await me.start({ intent: 'passkey-remove', passkey: 'passkey|a' }), { ...by('passkey'), ...now }); assert.equal(await me.remove('passkey-remove-passkey|a'), 'passkey-removed');
  assert.equal(gateRow(ctx), undefined); assert.equal(await set(false), 409); assert.equal(await browser(ctx).signIn(by('pwd')), 'signed-in');
  // 1時間で、自動で閉じる。その間に入った端末は、サインインしたまま
  ctx.auth0.methods = [200, [PASSWORD, KEY()]]; await me.session();
  assert.equal(await me.finish(await me.start({ intent: 'password-open' }), { ...by('passkey'), ...now }), 'confirm-password-open'); assert.equal(await set(true), 'open');
  const state = async () => (await me.send('GET', '/user/api/passkey')).json(), tv = browser(ctx); assert.equal(await tv.signIn(by('pwd')), 'signed-in');
  const { left } = await state(); assert.ok(left > 3590000 && left <= 3600000);
  ctx.env.DB.db.prepare("UPDATE sync_items SET body = 'open:' || (substr(body, 6) - 3600000) WHERE id = 'gate'").run();
  const after = await state(); assert.equal(after.gate, 'shut'); assert.equal(after.left, 0); assert.equal(after.closed, false);
  assert.equal(await browser(ctx).signIn(by('pwd')), 'password-off'); assert.ok((await tv.session()).user); assert.equal(await browser(ctx).signIn(by('passkey')), 'signed-in');
  ctx.auth0.methods = [500, {}]; assert.equal(await browser(ctx).signIn(by('pwd')), 'password-off');
  // 足したばかりのほかの方法では、開けられない
  ctx.auth0.methods = [200, [PASSWORD, KEY()]]; ctx.env.DB.db.prepare('UPDATE identities SET created_at = created_at - 1000').run(); await me.session();
  await me.finish(await me.start({ intent: 'link', method: 'google' }), google);
  assert.equal(await me.finish(await me.start({ intent: 'password-open' }), { ...google, ...now }), 'too-new-password');
  // 仕組みを動かす前は、何も変えない
  const off = setup(MANAGEMENT), her = browser(off); await her.signIn(passkey); off.auth0.methods = [200, [PASSWORD, KEY()]];
  assert.equal(await browser(off).signIn(by('pwd')), 'signed-in'); assert.equal((await her.start({ intent: 'password-open' })).status, 503);
  assert.equal((await her.send('POST', '/user/api/password', { body: { open: false } })).status, 503); assert.equal((await (await her.send('GET', '/user/api/passkey')).json()).gate, null);
});

test('パスワードの入口: 作ったその場では断らずに知らせ、Auth0 に聞けないときは最後に見たとおりにする', async () => {
  const ctx = setup(GUARD), me = browser(ctx);
  await me.signIn(by('pwd')); ctx.auth0.methods = [200, [PASSWORD]];
  // パスワードで入った直後に、Auth0 の画面でパスキーを作った
  const phone = browser(ctx); await phone.signIn(by('pwd'));
  let url = await me.start(); ctx.auth0.methods = [200, [PASSWORD, KEY('passkey|a', Date.now() + 1000)]];
  assert.equal(await me.finish(url, by('pwd')), 'signed-in-shut'); assert.equal(gateRow(ctx), 'shut'); assert.ok((await me.session()).user); assert.equal((await phone.session()).user, null); // 前からのサインインは終わる
  ctx.env.DB.db.exec("DELETE FROM sync_items WHERE id LIKE 'code:%'"); // リカバリーコードの無い人として続ける
  // 閉じて知らせたあとは、その前に始めていたパスワードのサインインも断る
  url = await phone.start(); ctx.auth0.methods = [200, [PASSWORD, KEY('passkey|a', Date.now() + 1000)]]; assert.equal(await phone.finish(url, by('pwd')), 'password-off');
  ctx.auth0.methods = [200, [PASSWORD, KEY()]]; assert.equal(await browser(ctx).signIn(by('pwd')), 'password-off'); // 次からは断る
  ctx.auth0.methods = [500, {}]; assert.equal(await browser(ctx).signIn(by('pwd')), 'password-off'); assert.equal(await browser(ctx).signIn(by('passkey')), 'signed-in');
  ctx.env.DB.db.prepare("DELETE FROM sync_items WHERE app = 'password'").run(); assert.equal(await browser(ctx).signIn(by('pwd')), 'signed-in'); // 見たことが無ければ、入れなくしない
  // 何で入ったかの印が無いとき（Auth0 の Action を外した）も、入れなくしない
  ctx.auth0.methods = [200, [PASSWORD, KEY()]]; assert.equal(await browser(ctx).signIn(passkey), 'signed-in');
  // 「パスキーを追加」から作ったときも知らせる。パスワードの有無は分からないので、だれにでも1回だけ
  assert.equal(await me.finish(await me.start({ intent: 'passkey' }), by('pwd')), 'passkey-done-shut'); assert.equal(await me.finish(await me.start({ intent: 'passkey' }), by('pwd')), 'passkey-done');
  ctx.env.DB.db.prepare("DELETE FROM sync_items WHERE app = 'password'").run(); ctx.auth0.methods = [200, [KEY()]];
  assert.equal(await me.finish(await me.start({ intent: 'link', method: 'google' }), google), 'linked-shut'); assert.equal(gateRow(ctx), 'shut');
  // アカウントを消すと、選択も消える
  assert.equal(await me.finish(await me.start({ intent: 'delete' }), { ...by('passkey'), auth_time: nowSeconds() }), 'confirm-delete');
  assert.equal((await me.send('POST', '/user/api/delete', { body: {} })).status, 200); assert.equal(gateRow(ctx), undefined);
});

test('パスワードの有無: 本人のトークンで聞いて「無い」と言い、あとで決めたことにも気付く。聞けなくても入れる', async () => {
  const OWN = { ...GUARD, AUTH0_ACCOUNT_API: 'true' }, ctx = setup(OWN), me = browser(ctx), db = ctx.env.DB.db, email = { intent: 'login', method: 'passkey' }; noCodes(ctx);
  const state = async () => { const { password, removable } = await (await me.send('GET', '/user/api/passkey')).json(); return [password, removable]; }, has = (...rows) => { ctx.auth0.own = [200, { authentication_methods: rows }]; };
  ctx.auth0.methods = [200, [KEY()]];
  // メールアドレスかパスキーの画面へ進むときだけ頼む
  const ask = (await me.start(email)).searchParams; assert.deepEqual([ask.get('audience'), ask.get('scope')], [`https://${DOMAIN}/me/`, 'openid profile read:me:authentication_methods']);
  for (const body of [{ intent: 'login', method: 'google' }, { intent: 'login' }]) { const query = (await me.start(body)).searchParams; assert.deepEqual([query.has('audience'), query.get('scope')], [false, 'openid profile']); }
  assert.equal(await me.signIn(google), 'created'); assert.equal(await me.finish(await me.start({ intent: 'delete' }), { ...google, auth_time: nowSeconds() }), 'confirm-delete'); assert.equal(ctx.auth0.owned, undefined);
  assert.equal((await me.send('POST', '/user/api/delete', { body: {} })).status, 200);
  // パスキーだけで登録した人
  assert.equal(await me.signIn(by('passkey'), { intent: 'signup', method: 'passkey' }), 'created'); assert.equal(ctx.auth0.owned, 1); assert.deepEqual(await state(), [false, false]);
  ctx.auth0.changed = '2020-01-01T00:00:00.000Z'; assert.deepEqual(await state(), [false, false]); // 聞く前の記録は、聞いた答えのほうが新しい
  ctx.auth0.changed = ''; assert.deepEqual(await state(), [null, false]);
  ctx.auth0.changed = new Date(Date.now() + 1000).toISOString(); assert.deepEqual(await state(), [true, true]);
  ctx.auth0.changed = undefined; assert.deepEqual(await state(), [false, false]);
  has({ type: 'password', id: 'p' }); assert.equal(await me.signIn(by('passkey'), email), 'signed-in'); assert.deepEqual(await state(), [true, true]);
  // 聞けないときと、知らない形のときは、前に分かったことを残して入れる
  for (const own of [[500, {}], [403, {}], [429, {}], [200, {}], [200, { authentication_methods: null }]]) { ctx.auth0.own = own; assert.equal(await me.signIn(by('passkey'), email), 'signed-in'); assert.deepEqual(await state(), [true, true]); }
  db.prepare("DELETE FROM sync_items WHERE app = 'password' AND id IN ('set', 'none')").run(); assert.equal(await me.signIn(by('passkey'), email), 'signed-in'); assert.deepEqual(await state(), [null, false]);
  has({ type: 'passkey' }); await me.signIn(by('passkey'), email); assert.deepEqual(await state(), [false, false]); // 絞り込みが効かなくても、取り違えない
  assert.equal(await browser(ctx).signIn(by('pwd'), email), 'password-off'); assert.deepEqual(await state(), [true, true]);
  // 無いと分かっている人は、閉じるだけで、「パスワードをオフにした」とは知らせず、ほかの端末もそのまま
  const phone = browser(ctx); await phone.signIn(by('passkey')); db.prepare("DELETE FROM sync_items WHERE app = 'password'").run(); has();
  assert.equal(await me.signIn(by('passkey'), email), 'signed-in'); assert.equal(gateRow(ctx), 'shut'); assert.ok((await phone.session()).user);
  assert.deepEqual(db.prepare("SELECT id FROM sync_items WHERE app = 'password' ORDER BY id").all().map(row => row.id), ['gate', 'none']);
  // 無かった人があとで決めていたら、記録を読んで気付き、いつもどおり知らせてサインアウトする
  db.prepare("DELETE FROM sync_items WHERE app = 'password' AND id = 'gate'").run(); ctx.auth0.changed = new Date(Date.now() + 1000).toISOString(); assert.equal((await (await me.send('GET', '/user/api/passkey')).json()).closed, true); assert.equal((await phone.session()).user, null); ctx.auth0.changed = undefined;
  // 聞いている間に「ある」と分かったら、そちらを残す
  db.prepare("DELETE FROM sync_items WHERE app = 'password' AND id = 'none'").run(); db.prepare("INSERT INTO sync_items (user_id, app, id, rev, body, size, updated_at) SELECT id, 'password', 'set', 2, '1', 1, ? FROM users").run(Date.now() + 60000); assert.deepEqual(await state(), [true, true]);
  assert.equal(await me.signIn(by('passkey'), email), 'signed-in'); assert.deepEqual(await state(), [true, true]);
  assert.deepEqual(db.prepare("SELECT id FROM sync_items WHERE app = 'password' AND id IN ('set', 'none')").all().map(row => row.id), ['set']);
  // トークンは残さない
  assert.ok(!JSON.stringify(['login_transactions', 'sync_items', 'web_sessions', 'identities'].map(table => db.prepare(`SELECT * FROM ${table}`).all())).includes('own"'));
});

test('パスワードの有無: Auth0 がトークンごと断ったら、頼まずに1回だけやり直す', async () => {
  const ctx = setup({ ...GUARD, AUTH0_ACCOUNT_API: 'true' }), me = browser(ctx); ctx.auth0.methods = [200, [KEY()]];
  const refuse = async url => { const response = await me.send('GET', `/user/api/callback?error=access_denied&state=${url.searchParams.get('state')}`, { site: 'cross-site' }); assert.equal(response.status, 303); return response.headers.get('Location'); };
  let again = new URL(await refuse(await me.start({ intent: 'signup', method: 'passkey', page: 'magi' })));
  assert.deepEqual([again.origin, again.searchParams.has('audience'), again.searchParams.get('scope'), again.searchParams.get('screen_hint'), again.searchParams.get('connection')], [`https://${DOMAIN}`, false, 'openid profile', 'signup', 'db']);
  assert.match(again.searchParams.get('state'), /\.magi$/); assert.match(await me.finish(again, by('passkey')), /#account=created$/); assert.equal(ctx.auth0.owned, undefined); await me.session();
  again = new URL(await refuse(await me.start({ intent: 'login', method: 'passkey' }))); assert.equal(again.searchParams.has('screen_hint'), false); assert.equal(await refuse(again), ORIGIN + '/#account=denied');
  // 本人が画面で進んだあとの断りは、やり直さずに知らせる
  const late = await me.start({ intent: 'login', method: 'passkey' }); ctx.env.DB.db.prepare('UPDATE login_transactions SET expires_at = expires_at - 31000 WHERE used = 0').run(); assert.equal(await refuse(late), ORIGIN + '/#account=denied');
  const slow = await me.start({ intent: 'login', method: 'passkey' }); ctx.env.DB.db.prepare('UPDATE login_transactions SET expires_at = expires_at - 31000 WHERE used = 0').run();
  assert.equal(new URL((await me.send('GET', `/user/api/callback?error=unauthorized_client&state=${slow.searchParams.get('state')}`, { site: 'cross-site' })).headers.get('Location')).searchParams.has('audience'), false);
  // ほかの方法を足す途中でも、だれの操作かは引き継ぐ
  const more = setup({ ...GUARD, AUTH0_ACCOUNT_API: 'true' }), her = browser(more); await her.signIn(google); more.auth0.scope += ' read:users'; more.auth0.emails = { 'google-oauth2|1': 'g@example.com', 'auth0|1': 'g@example.com' }; more.auth0.methods = [200, [KEY()]];
  const url = await her.start({ intent: 'link', method: 'passkey' }), retry = new URL((await her.send('GET', `/user/api/callback?error=unauthorized_client&state=${url.searchParams.get('state')}`, { site: 'cross-site' })).headers.get('Location'));
  for (const next of [url, retry]) assert.deepEqual([next.searchParams.get('login_hint'), next.searchParams.get('screen_hint')], [null, null]);
  assert.equal(await her.finish(retry, { ...by('passkey'), name: 'g@example.com' }), 'linked');
});

test('パスワードの有無: Auth0 の一覧に載らなくても、入った印か決め直した記録で分かり、無いとは言わない', async () => {
  const ctx = setup(GUARD), me = browser(ctx), state = async (who = me) => (await who.send('GET', '/user/api/passkey')).json(); noCodes(ctx);
  ctx.auth0.methods = [200, [KEY()]];
  assert.equal(await me.signIn(by('passkey')), 'created'); assert.equal(gateRow(ctx), 'shut'); // パスキーで登録した人は、知らせずに閉じておく
  let now = await state(); assert.deepEqual([now.password, now.gate, now.closed, now.removable], [null, 'shut', false, false]);
  ctx.auth0.changed = ''; assert.equal((await state()).password, null); // 記録を読めなければ、分からないまま
  ctx.auth0.changed = '2026-12-25T00:25:00.000Z'; now = await state(); assert.deepEqual([now.password, now.removable], [true, true]);
  ctx.auth0.changed = undefined; assert.equal((await state()).password, null);
  assert.equal(await browser(ctx).signIn(by('pwd')), 'password-off'); now = await state(); assert.deepEqual([now.password, now.gate], [true, 'shut']); // 断ったときも、あることは分かる
  // 最後のパスキーを外しても、印は残る。次に作ると、また閉じて知らせる
  await me.finish(await me.start({ intent: 'passkey-remove', passkey: 'passkey|a' }), { ...by('passkey'), auth_time: nowSeconds() }); assert.equal(await me.remove('passkey-remove-passkey|a'), 'passkey-removed');
  assert.equal(gateRow(ctx), undefined); now = await state(); assert.deepEqual([now.password, now.gate], [true, 'none']);
  ctx.auth0.methods = [200, [KEY('passkey|b')]]; assert.equal((await state()).closed, true);
  // パスワードで登録した人
  const other = setup(GUARD), her = browser(other); assert.equal(await her.signIn(by('pwd')), 'created'); assert.deepEqual([(await state(her)).password, (await state(her)).gate], [true, 'none']);
  // ほかの方法で登録した人が、あとから足したとき。パスキーで足した人には「オフにした」と知らせず、ほかの端末もそのまま
  for (const [name, result] of [['passkey', 'linked'], ['pwd', 'linked-shut']]) {
    const more = setup(GUARD), pc = browser(more), phone = browser(more); await pc.signIn(google); await phone.signIn(google); more.auth0.methods = [200, [KEY()]];
    assert.equal(await pc.finish(await pc.start({ intent: 'link', method: 'passkey' }), by(name)), result);
    assert.equal(!!(await phone.session()).user, name === 'passkey'); await pc.session(); assert.equal((await state(pc)).password, name === 'pwd' ? true : null); assert.equal(gateRow(more), 'shut');
  }
});

test('パスワードを決め直すメール: 本人の登録したアドレスにだけ送り、送れなかった分は数えない', async () => {
  const ctx = setup(GUARD), me = browser(ctx), count = kind => ctx.env.DB.db.prepare('SELECT SUM(count) AS n FROM counters WHERE key LIKE ?').get(kind + ':%').n;
  const mail = async (options = {}) => { const response = await me.send('POST', '/user/api/password/mail', { body: { email: 'evil@example.com' }, ...options }), { error, sent, unsure } = await response.json(); return error || (unsure ? 'unsure' : sent && 'sent'); };
  await me.signIn(by('pwd')); await me.session(); ctx.auth0.emails['auth0|1'] = 'me@example.com';
  assert.equal(await mail({ origin: 'https://evil.example' }), 'forbidden_origin'); assert.deepEqual(ctx.auth0.resets, []);
  assert.equal(await mail(), 'sent'); assert.deepEqual(ctx.auth0.resets, [{ client_id: ctx.env.AUTH0_CLIENT_ID, email: 'me@example.com', connection: 'db' }]);
  ctx.auth0.resetStatus = 429; for (let i = 0; i < 6; i++) assert.equal(await mail(), 'mail_failed'); ctx.auth0.resetStatus = 0;
  ctx.auth0.emails = {}; assert.equal(await mail(), 'mail_failed'); ctx.auth0.emails['auth0|1'] = 'me@example.com'; assert.equal(count('password-mail'), 1);
  ctx.auth0.resetLost = true; assert.equal(await mail(), 'unsure'); ctx.auth0.resetLost = false; assert.equal(count('password-mail'), 2); // 届いているかもしれない分は数える
  for (let i = 0; i < 3; i++) assert.equal(await mail(), 'sent'); assert.equal(await mail(), 'too_many_mails'); assert.equal(count('password-mail'), 5);
  ctx.env.DB.db.prepare("UPDATE counters SET count = 20 WHERE key LIKE 'password-try:%'").run(); assert.equal(await mail(), 'too_many_mails'); assert.equal(count('password-try'), 20);
  // パスワードがオフの間は、決めても入れないので送らない
  ctx.env.DB.db.prepare('DELETE FROM counters').run(); ctx.auth0.methods = [200, [KEY()]]; await me.send('GET', '/user/api/passkey'); assert.equal(gateRow(ctx), 'shut');
  assert.equal(await mail(), 'password_off'); assert.equal(count('password-mail'), null);
  // アカウントを消すと、数えた分も消える
  ctx.env.DB.db.prepare("INSERT INTO counters SELECT 'password-mail:' || id, '2026-12-25', 1 FROM users UNION SELECT 'password-try:' || id, '2026-12-25', 1 FROM users").run();
  assert.equal(await me.finish(await me.start({ intent: 'delete' }), { ...by('passkey'), auth_time: nowSeconds() }), 'confirm-delete'); assert.equal((await me.send('POST', '/user/api/delete', { body: {} })).status, 200);
  assert.equal(count('password'), null); assert.equal(count('password-mail'), null); assert.equal(count('password-try'), null);
  // メールアドレスの登録が無い人
  const other = setup(GUARD), her = browser(other); await her.signIn(google); await her.session();
  assert.equal((await her.send('POST', '/user/api/password/mail', { body: {} })).status, 409); assert.deepEqual(other.auth0.resets, []);
});

test('パスワードを変えたら、変える前からのサインインを、頼んだ画面も含めて終わらせる', async () => {
  const ctx = setup(GUARD), [me, thief, late] = [browser(ctx), browser(ctx), browser(ctx)], db = ctx.env.DB.db, ID = "app = 'password' AND id = 'reset'";
  const later = (by = 30000) => db.prepare(`UPDATE sync_items SET updated_at = updated_at - ? WHERE ${ID}`).run(by), row = () => db.prepare(`SELECT body, updated_at FROM sync_items WHERE ${ID}`).get();
  const ask = async who => { db.prepare('DELETE FROM counters').run(); assert.equal((await who.send('POST', '/user/api/password/mail', { body: {} })).status, 200); }, soon = () => { ctx.auth0.changed = new Date(Date.now() + 5).toISOString(); return new Promise(done => setTimeout(done, 10)); };
  ctx.auth0.emails['auth0|1'] = 'me@example.com';
  for (const who of [me, thief]) { await who.signIn(by('pwd')); await who.session(); }
  await ask(me); await ask(thief); // あとから頼んだ人も残さない
  // まだ変えていない。聞くのは20秒に1回まで
  assert.ok((await me.session()).user); later(); assert.ok((await me.session()).user); assert.ok(row());
  await soon(); assert.ok((await thief.session()).user); later();
  const now = await me.session(); assert.deepEqual([now.user, now.ended], [null, true]); assert.equal(row(), undefined); assert.deepEqual([(await thief.session()).user, (await thief.session()).ended], [null, undefined]);
  // 変えたあとに入った画面は残る。時間がたつほど、聞く間を空ける（長くて5分）
  const set = (asked, checked) => db.prepare(`UPDATE sync_items SET body = ?, updated_at = ? WHERE ${ID}`).run(String(Date.now() - asked), Date.now() - checked), hourly = () => worker.scheduled({ cron: '7 * * * *' }, ctx.env);
  await me.signIn(by('pwd')); await me.session(); await ask(me); assert.ok((await me.session()).user);
  set(7200_000, 240_000); const kept = row(); await me.session(); assert.deepEqual(row(), kept); set(7200_000, 301_000); await me.session(); assert.equal(row(), undefined); assert.ok((await me.session()).user);
  // 聞けないときは、だれも終わらせずに待つ。7日たった印も、最後に一度聞いてから消す。聞けないままでも8日で消す
  await ask(me); ctx.auth0.changed = ''; later(); assert.ok((await me.session()).user); set(7.5 * 86400000, 0); await hourly(); assert.ok(row());
  await worker.scheduled({ cron: '27 15 * * *' }, ctx.env); assert.ok(row()); // 毎日の片付けでは聞かない
  await soon(); await hourly(); assert.equal(row(), undefined); assert.equal((await me.session()).user, null);
  await me.signIn(by('pwd')); await me.session(); await ask(me); ctx.auth0.changed = undefined; set(7.5 * 86400000, 0); await hourly(); assert.equal(row(), undefined); assert.ok((await me.session()).user);
  await ask(me); ctx.auth0.changed = ''; set(8.5 * 86400000, 0); await hourly(); assert.equal(row(), undefined); assert.ok((await me.session()).user);
  // 「忘れたとき」から決め直した人は、新しいパスワードで入ったときに
  await soon(); assert.equal(await late.signIn(by('pwd')), 'signed-in'); assert.ok((await late.session()).user); assert.equal((await me.session()).user, null);
  // 聞けなければ、印を付けてあとで。頼んだ印があれば、付け直さない
  await soon(); const at = ctx.auth0.changed; ctx.auth0.changed = ''; assert.equal(await me.signIn(by('pwd')), 'signed-in'); assert.match(row().body, /^\d{13}:once$/); assert.ok((await late.session()).user);
  ctx.auth0.changed = at; set(60_000, 30_000); db.prepare(`UPDATE sync_items SET body = body || ':once' WHERE ${ID}`).run(); assert.ok((await me.session()).user); assert.equal((await late.session()).user, null); assert.equal(row(), undefined);
  await ask(me); set(3600_000, 0); ctx.auth0.changed = ''; const old = row().body; assert.equal(await late.signIn(by('pwd')), 'signed-in'); assert.equal(row().body, old);
  // Auth0 にもう居ない人の印は、すぐ消す
  ctx.auth0.changed = null; await hourly(); assert.equal(row(), undefined);
});

test('パスワードを決めて戻ってきた画面では、変わったかをすぐに聞く', async () => {
  const ctx = setup(GUARD), me = browser(ctx), db = ctx.env.DB.db, row = () => db.prepare("SELECT body FROM sync_items WHERE app = 'password' AND id = 'reset'").get();
  const back = async () => (await me.send('GET', '/user/api/session?after=new-password')).json(), soon = () => { ctx.auth0.changed = new Date(Date.now() + 5).toISOString(); return new Promise(done => setTimeout(done, 10)); };
  const mail = async () => { db.prepare('DELETE FROM counters').run(); assert.equal((await me.send('POST', '/user/api/password/mail', { body: {} })).status, 200); };
  ctx.auth0.emails['auth0|1'] = 'me@example.com';
  assert.equal((await back()).user, null); // サインインしていない人
  // メールを頼んだ直後に聞いたばかりでも、待たせない
  await me.signIn(by('pwd')); await me.session(); await mail(); await soon(); assert.ok((await me.session()).user);
  let now = await back(); assert.deepEqual([now.user, now.ended], [null, true]); assert.equal(row(), undefined);
  // 「忘れたとき」から決めた人は、印が無くても気付く。変わっていなければ、そのまま残し、印は次に聞いたときに消す
  const later = () => db.prepare("UPDATE sync_items SET updated_at = updated_at - 30000 WHERE app = 'password' AND id = 'reset'").run();
  ctx.auth0.changed = new Date(Date.now() - 86400000).toISOString(); await me.signIn(by('pwd')); await me.session(); db.prepare("DELETE FROM sync_items WHERE app = 'password' AND id = 'reset'").run(); assert.ok((await back()).user); assert.match(row().body, /:once$/); later(); assert.ok((await me.session()).user); assert.equal(row(), undefined);
  // Auth0 がまだ前の時刻を返しても、次に聞いたときに終わらせる
  assert.ok((await back()).user); await soon(); later(); now = await me.session(); assert.deepEqual([now.user, now.ended], [null, true]); assert.equal(row(), undefined); await me.signIn(by('pwd')); await me.session();
  await soon(); now = await back(); assert.deepEqual([now.user, now.ended], [null, true]);
  // 聞けなければ、印を残してあとで
  await me.signIn(by('pwd')); await me.session(); await soon(); const at = ctx.auth0.changed; ctx.auth0.changed = ''; assert.ok((await back()).user); assert.match(row().body, /:once$/);
  ctx.auth0.changed = at; assert.equal((await back()).user, null);
  // だれでも開ける URL なので、聞くのは1日20回まで
  await me.signIn(by('pwd')); await me.session(); db.prepare("UPDATE counters SET count = 20 WHERE key LIKE 'password-back:%'").run(); await soon(); assert.ok((await back()).user); assert.equal(row(), undefined);
  assert.match(home, /account\.ended \? tr\(/); assert.match(home, /if \(note && !accountDialog\.open\) showToast\(note/); assert.match(home, /'\?after=new-password'/);
});

const AGENTS = { pc: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36', edge: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
  phone: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36', iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1',
  mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:138.0) Gecko/20100101 Firefox/138.0', linux: 'Mozilla/5.0 (X11; Linux x86_64; rv:138.0) Gecko/20100101 Firefox/138.0' };
const using = (who, agent) => { const send = who.send; who.send = (method, path, options = {}) => send(method, path, { ...options, headers: { ...options.headers, 'User-Agent': agent } }); return who; };
const devicesOf = async who => (await (await who.send('GET', '/user/api/devices')).json()).devices;
const signOut = (who, body, options) => who.send('POST', '/user/api/devices/sign-out', { body, ...options });

test('端末の一覧: 種類だけを出し、選んだ1台か、ほかの全部だけをサインアウトする', async () => {
  const ctx = setup({ ...CODE }), on = async (agent, claims = google) => { const who = using(browser(ctx), agent); await who.signIn(claims); return who; }, db = ctx.env.DB.db;
  const pc = await on(AGENTS.pc), phone = await on(AGENTS.phone), other = await on(AGENTS.mac, { sub: 'google-oauth2|2' });
  const list = await devicesOf(pc);
  assert.deepEqual(list.map(({ device, browser: name, here }) => [device, name, here]), [['Windows', 'Chrome', true], ['Android', 'Chrome', false]]);
  // 合い鍵の hash、名乗りの全文、IP は、画面にも DB にも出さない
  const hashes = db.prepare('SELECT secret_hash FROM web_sessions').all().map(row => row.secret_hash); assert.ok(!hashes.some(hash => JSON.stringify(list).includes(hash)));
  assert.doesNotMatch(JSON.stringify(db.prepare("SELECT body FROM sync_items WHERE app = 'device'").all()), /143|Mozilla|192\.0/);
  for (const [name, expected] of Object.entries({ edge: 'Windows Edge', iphone: 'iPhone Safari', mac: 'Mac Firefox', linux: 'Linux Firefox' })) { const who = await on(AGENTS[name]), [{ device, browser: seen }] = await devicesOf(who); assert.equal(device + ' ' + seen, expected); await who.send('POST', '/user/api/logout', { body: {} }); }
  assert.equal((await devicesOf(pc)).length, 2);
  // この端末、ほかの人の端末、知らない ID、CSRF や送信元の違う要求では、何も変わらない
  assert.equal((await signOut(pc, { id: list[0].id })).status, 400);
  assert.equal((await signOut(pc, { id: (await devicesOf(other))[0].id })).status, 200); assert.equal((await signOut(pc, {})).status, 200);
  assert.equal((await signOut(pc, { others: true }, { origin: 'https://evil.example' })).status, 403);
  assert.ok((await other.session()).user && (await phone.session()).user && (await pc.session()).user);
  // 選んだ端末だけ
  const third = await on(AGENTS.edge);
  assert.equal((await signOut(pc, { id: list[1].id })).status, 200); assert.equal((await phone.session()).user, null); assert.ok((await third.session()).user);
  assert.equal((await signOut(pc, { others: true })).status, 200); assert.equal((await third.session()).user, null); assert.equal((await devicesOf(pc)).length, 1); assert.ok((await other.session()).user);
  // 前からのサインインには名前が無く、使われたときに付く。終わったサインインの名前は、毎日の片付けで消える
  const old = await on(AGENTS.phone); db.exec("DELETE FROM sync_items WHERE app = 'device'");
  assert.deepEqual((await devicesOf(pc)).map(row => row.device), ['Windows', '']);
  db.exec('UPDATE web_sessions SET used_at = used_at - 2 * 86400000'); await old.session(); assert.deepEqual((await devicesOf(pc)).map(row => row.device).sort(), ['Android', 'Windows']);
  await old.send('POST', '/user/api/logout', { body: {} }); await worker.scheduled({}, ctx.env);
  assert.deepEqual(db.prepare("SELECT COUNT(*) AS n FROM sync_items WHERE app = 'device' AND id NOT IN (SELECT secret_hash FROM web_sessions)").get().n, 0);
});

test('知らせのメール: パスキー・方法・パスワードが変わったら、前からあるアドレスに1回だけ送る', async () => {
  const ctx = setup({ ...CODE }), me = browser(ctx), mails = ctx.auth0.mails, told = () => mails.splice(0).map(mail => [mail.to[0], mail.subject.replace('tk.st の', '')]), now = nowSeconds; noCodes(ctx);
  ctx.auth0.emails = { 'google-oauth2|1': 'g@example.com', 'auth0|1': 'me@example.com' };
  const pwd = { ...passkey, [VIA]: 'pwd' }, soon = async () => { ctx.auth0.changed = new Date(Date.now() + 20).toISOString(); }, wait = () => new Promise(done => setTimeout(done, 40));
  assert.equal(await me.signIn(google), 'created'); assert.deepEqual(told(), []);
  assert.equal(await me.finish(await me.start({ intent: 'link', method: 'passkey' }), pwd), 'other-email'); assert.deepEqual(told(), []);
  ctx.auth0.emails['google-oauth2|1'] = 'me@example.com';
  assert.equal(await me.finish(await me.start({ intent: 'link', method: 'passkey' }), pwd), 'linked'); assert.match(mails[0].text, /メールアドレス でのサインインが追加/); assert.deepEqual(told(), [['me@example.com', 'サインインの方法が追加されました']]);
  // パスワードで入った途中でできたパスキーだけを知らせる
  let nth = 0; const made = at => { ctx.auth0.methods = [200, [{ type: 'passkey', id: 'passkey|' + ++nth, created_at: new Date(at).toISOString() }]]; };
  made(Date.parse('2025-12-01')); assert.equal(await me.finish(await me.start({ intent: 'passkey' }), pwd), 'passkey-done'); assert.deepEqual(told(), []);
  let url = await me.start({ intent: 'passkey' }); made(Date.now() + 1000); assert.equal(await me.finish(url, pwd), '/user/code?s=sent');
  const addedCode = /\n(\d{6})\n/.exec(mails.at(-1).text)[1];
  assert.deepEqual(told().map(([to, subject]) => [to, subject.replace(/: \d+/, '')]), [['me@example.com', 'パスキーが追加されました'], ['me@example.com', '本人確認のコード']]);
  assert.equal(where(await codeAnswer(me, { code: addedCode })), '/#account=passkey-done');
  // 他人がコードを入れる前に作ったときも、コードとは別に知らせる
  const thief = browser(ctx); url = await thief.start(); made(Date.now() + 1000); assert.equal(await thief.finish(url, pwd), '/user/code?s=sent'); assert.deepEqual(told().map(row => row[1].replace(/: \d+/, '')), ['パスキーが追加されました', 'サインインのコード']);
  // tk.st に戻らずに作ったものも、「アカウントの管理」を開いたときに分かる。送れなければ、次にもう一度
  const open = () => me.send('GET', '/user/api/passkey'); made(Date.now() - 60_000); ctx.auth0.mailStatus = 500; await open(); assert.deepEqual(told(), []); ctx.auth0.mailStatus = 0; await open(); assert.deepEqual(told(), [['me@example.com', 'パスキーが追加されました']]); await open(); assert.deepEqual(told(), []);
  ctx.env.DB.db.exec('DELETE FROM counters');
  assert.equal(await me.through(await me.start({ intent: 'passkey-remove' }), { ...google, auth_time: now() }), 'passkey-removed'); assert.deepEqual(told(), [['me@example.com', 'パスキーが外されました']]);
  // 決め直しは、気付いた道が2つあっても1回だけ
  await me.session(); assert.equal((await me.send('POST', '/user/api/password/mail', { body: {} })).status, 200); await soon();
  ctx.env.DB.db.exec("UPDATE sync_items SET updated_at = updated_at - 60000 WHERE app = 'password' AND id = 'reset'");
  assert.equal((await me.session()).user, null); assert.deepEqual(told(), [['me@example.com', '新しいパスワードが設定されました']]);
  ctx.env.DB.db.exec("DELETE FROM counters"); await wait(); assert.equal(await me.signIn(google), 'signed-in'); assert.equal(await signInByMail(ctx, me, pwd), 'signed-in'); assert.deepEqual(told(), []);
  // だれもサインインしていないときの決め直しも、新しいパスワードで入ったところで知らせる。Auth0 に聞けなかったときは、あとで
  ctx.env.DB.db.exec('DELETE FROM web_sessions'); await soon(); await wait(); assert.equal(await signInByMail(ctx, me, pwd), 'signed-in'); assert.deepEqual(told(), [['me@example.com', '新しいパスワードが設定されました']]);
  const later = new Date(Date.now() - 1000).toISOString(); ctx.env.DB.db.exec("DELETE FROM sync_items WHERE app = 'password' AND id = 'told'"); ctx.auth0.changed = ''; assert.equal(await signInByMail(ctx, me, pwd), 'signed-in'); assert.deepEqual(told(), []);
  ctx.auth0.changed = later; ctx.env.DB.db.exec("UPDATE sync_items SET updated_at = updated_at - 60000 WHERE app = 'password' AND id = 'reset'"); await me.session(); assert.deepEqual(told(), [['me@example.com', '新しいパスワードが設定されました']]);
  // 外した方法のアドレスに知らせる
  ctx.auth0.emails['google-oauth2|1'] = 'g@example.com';
  assert.equal(await me.through(await me.start({ intent: 'unlink', method: 'google' }), { ...google, auth_time: now() }), 'unlinked'); assert.match(mails[0].text, /Google でのサインインが外されました/); assert.deepEqual(told(), [['g@example.com', 'サインインの方法が外されました']]);
  // 送れなくても、操作は止めない
  ctx.auth0.mailStatus = 500; ctx.env.DB.db.exec("DELETE FROM counters"); assert.equal(await me.finish(await me.start({ intent: 'link', method: 'google' }), google), 'linked'); assert.deepEqual(told(), []);
  // パスワードの入口が閉じている人で、断られた他人が作っていたパスキーも知らせる
  const shut = setup({ ...CODE, PASSWORD_GUARD: 'true' }), owner = browser(shut), row = (id, at) => ({ type: 'passkey', id, created_at: new Date(at).toISOString() }); noCodes(shut);
  shut.auth0.methods = [200, [row('passkey|own', Date.parse('2025-12-01'))]]; assert.equal(await owner.signIn({ ...passkey, [VIA]: 'passkey' }), 'created'); assert.equal(shut.auth0.mails.length, 0);
  // 初めて見る人でも、確かめていないパスキーは知らせる
  shut.env.DB.db.exec("DELETE FROM sync_items WHERE app = 'passkey-told'"); shut.auth0.methods[1].push(row('passkey|left', Date.now() - 60_000)); await owner.send('GET', '/user/api/passkey'); assert.equal(shut.auth0.mails.splice(0).length, 1);
  const other = browser(shut), start = await other.start(); shut.auth0.methods[1].push(row('passkey|bad', Date.now() + 1000)); assert.equal(await other.finish(start, pwd), 'password-off'); assert.match(shut.auth0.mails[0].subject, /パスキーが追加/); assert.match(shut.auth0.mails[0].text, /決め直して/);
});

test('パスキーの一覧: 確かに分かる保存先だけに名前を出し、分からない印は分からないと答える', async () => {
  const ctx = setup(MANAGEMENT), me = browser(ctx), list = async () => (await (await me.send('GET', '/user/api/passkey')).json()).passkeys.map(({ sure, ...row }) => (assert.equal(sure, true), row));
  await me.signIn(passkey);
  const at = '2026-12-24T01:02:03.000Z', row = more => ({ type: 'passkey', created_at: at, ...more });
  ctx.auth0.methods = [200, [
    row({ id: 'passkey|a', aaguid: 'EA9B8D66-4d01-1d21-3ce4-b6b48cb575d4', user_agent: 'Chrome 159.0.0 / Windows 10.0.0', last_auth_at: at, credential_device_type: 'multi_device', public_key: 'x' }),
    row({ id: 'passkey|b', aaguid: '00000000-0000-0000-0000-000000000000', user_agent: 'Mobile Safari 26.0.0 / iOS 18.6.0', credential_device_type: 'single_device' }),
    { type: 'passkey', id: 'passkey|c' }, { type: 'password', id: 'p' }]];
  const time = Date.parse(at);
  assert.deepEqual(await list(), [
    { id: 'passkey|a', store: 'Google Password Manager', device: 'Windows', created: time, used: time, synced: true, name: '' },
    { id: 'passkey|b', store: '', device: 'iOS', created: time, used: null, synced: false, name: '' },
    { id: 'passkey|c', store: '', device: '', created: null, used: null, synced: null, name: '' }]);
  // Auth0 の短い名乗りから分かる端末。iPhone と iPad は見分けられない
  const known = ctx.auth0.methods; ctx.auth0.methods = [200, ['Safari 26.0.0 / Mac OS X 10.15.7', 'Chrome 159.0.0 / Chrome OS 14541.0.0', 'Chrome Mobile 159.0.0 / Android 10.0.0', 'Chrome Mobile iOS 159.0.0 / iOS 18.6.0', 'Other 0.0.0 / Other 0.0.0'].map((user_agent, at) => row({ id: 'passkey|' + at, user_agent }))];
  assert.deepEqual((await list()).map(({ device }) => device), ['Mac', 'Chromebook', 'Android', 'iOS', '']); ctx.auth0.methods = known;
  // 番号の分かる保存先は、大文字で届いても名前を出す。知らない番号には出さない
  const NAMED = { '53414D53-554E-4700-0000-000000000000': 'Samsung Pass', 'd3452668-01fd-4c12-926c-83a4204853aa': 'Microsoft Password Manager', '771b48fd-d3d4-4f74-9232-fc157ab0507a': 'Edge on Mac', '50726f74-6f6e-5061-7373-50726f746f6e': 'Proton Pass', '53414d53-554e-4700-0000-000000000001': '' };
  assert.equal(Object.keys(STORES).length, 61); for (const [number, store] of Object.entries(STORES)) { assert.match(number, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/); assert.ok(store); }
  ctx.auth0.methods = [200, Object.keys(NAMED).map((aaguid, at) => row({ id: 'passkey|' + at, aaguid, transports: ['internal', 'hybrid'] }))];
  assert.deepEqual((await list()).map(({ store }) => store), Object.values(NAMED));
  // USB などのキーは、番号が分かる会社のものでも、セキュリティキーと出す（AAL の目安が変わらないように）
  ctx.auth0.methods = [200, [row({ id: 'passkey|k', aaguid: '39a5647e-1853-446c-a1f6-a79bae9f5bc7', transports: ['usb'] })]]; assert.deepEqual((await list()).map(({ store }) => store), ['Security key']); ctx.auth0.methods = known;
  // 呼びすぎと断られたら、間を空けてやり直す
  ctx.auth0.busy = 2; assert.equal((await list()).length, 3); assert.ok(ctx.auth0.busy <= 0);
  ctx.auth0.full = true; assert.equal((await me.send('POST', '/user/api/passkey/name', { body: { id: 'passkey|a', name: 'x' } })).status, 500); assert.ok(ctx.auth0.refused > 1 && ctx.auth0.refused < 6); ctx.auth0.full = false; // 断られ続けたら、あきらめる
  // 名前は、本人のパスキーにだけ付けられ、空にすると消える
  const name = async (id, value) => { const response = await me.send('POST', '/user/api/passkey/name', { body: { id, name: value } }); return response.ok ? (await response.json()).name : response.status; };
  assert.equal(await name('passkey|b', '  仕事の\niPhone '), '仕事の iPhone'); assert.equal(await name('passkey|a', 'PC'), 'PC');
  assert.deepEqual((await list()).map(row => row.name), ['PC', '仕事の iPhone', '']);
  assert.equal(await name('passkey|z', 'x'), 404); assert.equal(await name('a b', 'x'), 400); assert.equal(await name('passkey|a', 'x'.repeat(51)), 400); assert.equal(await name('passkey|a', '\u200b'), 400);
  assert.equal(await name('passkey|a', ''), ''); assert.deepEqual((await list()).map(row => row.name), ['', '仕事の iPhone', '']);
  assert.equal((await me.send('POST', '/user/api/passkey/name', { body: { id: 'passkey|a', name: 'x' }, origin: 'https://evil.example' })).status, 403);
  assert.deepEqual((await me.session()).user.name, 'someone'); // 画面に出す名前とは別のもの
});

test('パスキーを1つだけ外す: 選んだものと確かめたものが同じときだけ消し、ほかと、その名前は残す', async () => {
  const ctx = setup(MANAGEMENT), me = browser(ctx), phone = browser(ctx), now = { auth_time: nowSeconds() }, keys = ['passkey|a', 'passkey|b'], left = () => ctx.auth0.methods[1].map(row => row.id);
  const start = passkey => me.start({ intent: 'passkey-remove', passkey });
  await me.signIn(passkey); await phone.signIn(passkey); ctx.auth0.methods = [200, keys.map(id => ({ type: 'passkey', id }))];
  for (const id of keys) await me.send('POST', '/user/api/passkey/name', { body: { id, name: 'n' } });
  assert.equal((await start('a b')).status, 400); assert.equal((await start(5)).status, 400);
  assert.equal(await me.finish(await start(keys[0]), { ...passkey, ...now }), 'confirm-passkey-remove');
  assert.equal(await me.remove('passkey-remove'), 403); assert.equal(await me.remove('passkey-remove-' + keys[1]), 403); assert.deepEqual(left(), keys);
  assert.equal(await me.remove('passkey-remove-' + keys[0]), 'passkey-removed'); assert.deepEqual(left(), [keys[1]]); assert.equal((await phone.session()).user, null);
  assert.deepEqual(ctx.env.DB.db.prepare("SELECT id FROM sync_items WHERE app = 'passkey'").all().map(row => row.id), [keys[1]]);
  // 残りの1つは、ほかに入り方が無いので外さない
  await me.finish(await start(keys[1]), { ...passkey, ...now }); assert.equal(await me.remove('passkey-remove-' + keys[1]), 'last-method'); assert.deepEqual(left(), [keys[1]]);
});

test('メールアドレスの変更: 本人確認と、新しいアドレスに届いたコードがそろうまで変えない', async () => {
  let me; const ctx = setup({ ...MANAGEMENT, RESEND_API_KEY: 're_test' }), now = { auth_time: nowSeconds() }, own = () => ctx.auth0.emails['auth0|1'];
  ctx.auth0.scope += ' read:users update:users'; ctx.auth0.emails = { 'auth0|1': 'old@example.com', 'auth0|9': 'taken@example.com' };
  const post = async (path, body) => { const response = await me.send('POST', path, { body }), data = await response.json(); return data.error || data; };
  const send = email => post('/user/api/email', { email }), verify = (email, code) => post('/user/api/email/verify', { email, code }), code = () => /\n(\d{6})\n/.exec(ctx.auth0.mails.at(-1).text)[1];
  me = browser(ctx); await me.signIn(google); assert.equal((await me.start({ intent: 'email' })).status, 409); // パスワードもパスキーも無い人のアドレスは、Google などのもの
  me = browser(ctx); await me.signIn(passkey);
  assert.equal((await (await me.send('GET', '/user/api/passkey')).json()).mail, true);
  assert.equal(await send('new@example.com'), 'confirm_required'); // 本人確認の前
  assert.equal(await me.finish(await me.start({ intent: 'email' }), { ...passkey, auth_time: nowSeconds() - 400 }), 'failed');
  assert.equal(await me.finish(await me.start({ intent: 'email' }), { ...passkey, ...now }), 'confirm-email');
  assert.equal(await verify('new@example.com', '000000'), 'confirm_required'); // コードを送る前
  for (const bad of ['', 'x', 'a@b', 'a b@example.com', 'a@example.com,b@example.com', 'a@example.com\nBcc: b@example.com', 5]) assert.equal(await send(bad), 'invalid_email');
  assert.equal(await send('OLD@example.com'), 'same_email'); assert.equal(ctx.auth0.mails.length, 0);
  assert.deepEqual(await send(' New@Example.com '), { sent: true });
  assert.deepEqual(ctx.auth0.mails.map(mail => [mail.from, mail.to]), [['tk.st <no-reply@tk.st>', ['new@example.com']]]);
  const right = code(), wrong = right === '111111' ? '222222' : '111111';
  assert.equal(await verify('new@example.com', wrong), 'wrong_code'); assert.equal(await verify('other@example.com', right), 'wrong_code'); // コードは、送ったアドレスにだけ使える
  assert.ok(!JSON.stringify(ctx.env.DB.db.prepare('SELECT * FROM login_transactions').all()).includes('new@example.com')); assert.equal(own(), 'old@example.com');
  assert.deepEqual(await verify('new@example.com', right), { changed: true }); assert.equal(own(), 'new@example.com');
  assert.deepEqual(ctx.auth0.mails.at(-1).to, ['old@example.com']); assert.ok(!ctx.auth0.mails.at(-1).text.includes('new@example.com'));
  assert.equal(await verify('new@example.com', right), 'confirm_required'); // 1回だけ
  // 5回まちがえると、正しいコードでも通らない。送り直した後は、新しいコードだけが使える
  await me.finish(await me.start({ intent: 'email' }), { ...passkey, ...now }); await send('next@example.com');
  for (let i = 0; i < 5; i++) assert.equal(await verify('next@example.com', code() === wrong ? '333333' : wrong), 'wrong_code');
  assert.equal(await verify('next@example.com', code()), 'confirm_required');
  const before = code(); await send('taken@example.com'); assert.equal(await verify('next@example.com', before), 'wrong_code');
  assert.equal(await verify('taken@example.com', code()), 'email_in_use'); assert.equal(own(), 'new@example.com');
  ctx.auth0.mailStatus = 500; for (let i = 0; i < 6; i++) assert.equal(await send('next@example.com'), 'mail_failed'); ctx.auth0.mailStatus = 0; // 届かなかった分は、回数に数えない
  await send('next@example.com'); await send('next@example.com'); assert.equal(await send('next@example.com'), 'too_many_mails'); // 1日5通まで
  const last = code(); ctx.auth0.patchStatus = 500; assert.equal(await verify('next@example.com', last), 'internal'); assert.equal(own(), 'new@example.com'); assert.deepEqual(ctx.auth0.mails.at(-1).to, ['new@example.com']); // あとから変わることもあるので、知らせる
  // 変えたあとの返事だけが届かなくても、変わったものとして、前のアドレスに知らせる
  ctx.auth0.patchApplied = true;
  assert.deepEqual(await verify('next@example.com', last), { changed: true }); assert.equal(own(), 'next@example.com'); assert.deepEqual(ctx.auth0.mails.at(-1).to, ['new@example.com']);
});

test('メールアドレスの変更: 返事が届かなくても、届いたコードは使え、前のアドレスへの知らせは抜けない', async () => {
  const ctx = setup({ ...MANAGEMENT, RESEND_API_KEY: 're_test' }), me = browser(ctx), now = { auth_time: nowSeconds() };
  ctx.auth0.scope += ' update:users'; ctx.auth0.emails = { 'auth0|1': 'old@example.com' }; await me.signIn(passkey);
  const post = async (path, body) => { const response = await me.send('POST', path, { body }), result = await response.json(); return result.error || result; };
  const send = email => post('/user/api/email', { email }), verify = (email, code) => post('/user/api/email/verify', { email, code }), code = at => /\n(\d{6})\n/.exec(ctx.auth0.mails.at(at).text)[1];
  await me.finish(await me.start({ intent: 'email' }), { ...passkey, ...now }); await send('new@example.com');
  // はっきり断られたら、前のコードと試した回数はそのまま。送れたか分からないときは、送ったものとして扱う
  const right = code(-1), wrong = right === '111111' ? '222222' : '111111'; ctx.auth0.mailStatus = 500;
  for (let i = 0; i < 2; i++) { assert.equal(await verify('new@example.com', wrong), 'wrong_code'); assert.equal(await send('new@example.com'), 'mail_failed'); } ctx.auth0.mailStatus = 0;
  assert.equal(JSON.parse(ctx.env.DB.db.prepare("SELECT verifier FROM login_transactions WHERE intent = 'email'").get().verifier).tries, 2);
  ctx.auth0.patchStatus = 400; assert.equal(await verify('new@example.com', right), 'internal'); assert.equal(ctx.auth0.mails.length, 1); // 断られた変更は、知らせない
  ctx.auth0.patchStatus = 429; assert.equal(await verify('new@example.com', right), 'internal'); assert.equal(ctx.auth0.mails.length, 1); // やり直しても断られた
  ctx.auth0.patchStatus = 0; ctx.auth0.mailLost = true; assert.deepEqual(await send('new@example.com'), { sent: true, unsure: true }); ctx.auth0.mailLost = false;
  assert.ok(right === code(-1) || await verify('new@example.com', right) === 'wrong_code');
  const sent = code(-1); // 変わったかを確かめられなければ、そう書いて知らせる
  Object.assign(ctx.auth0, { patchStatus: 500, patchApplied: true, patchBlind: true });
  assert.equal(await verify('new@example.com', sent), 'internal'); assert.deepEqual(ctx.auth0.mails.at(-1).to, ['old@example.com']); assert.match(ctx.auth0.mails.at(-1).text, /変わっていないこともあります/);
  Object.assign(ctx.auth0, { patchStatus: 0, emailStatus: 0, patchBlind: false }); ctx.auth0.emails['auth0|1'] = 'old@example.com';
  assert.deepEqual(await verify('new@example.com', sent), { changed: true });
  // はっきり断られた分は数えないが、試せるのは1日20回まで
  await me.finish(await me.start({ intent: 'email' }), { ...passkey, ...now }); ctx.auth0.mailStatus = 429;
  for (let i = 0; i < 16; i++) assert.equal(await send('next@example.com'), 'mail_failed');
  assert.equal(await send('next@example.com'), 'too_many_mails');
});

test('メールアドレスの変更: 足したばかりの方法では確かめられず、送る鍵か権限が無ければ出さない', async () => {
  const ctx = setup({ ...MANAGEMENT, RESEND_API_KEY: 're_test' }), me = browser(ctx), mail = async () => (await (await me.send('GET', '/user/api/passkey')).json()).mail;
  ctx.auth0.emails = { 'auth0|1': 'old@example.com' }; await me.signIn(passkey);
  assert.equal(await mail(), false); ctx.auth0.scope += ' update:users'; assert.equal(await mail(), true);
  ctx.env.DB.db.prepare('UPDATE identities SET created_at = created_at - 1000').run();
  await me.finish(await me.start({ intent: 'link', method: 'google' }), google);
  assert.equal(await me.finish(await me.start({ intent: 'email' }), { ...google, auth_time: nowSeconds() }), 'too-new-email');
  assert.equal(await me.finish(await me.start({ intent: 'email' }), { sub: 'auth0|2', auth_time: nowSeconds() }), 'mismatch');
  delete ctx.env.RESEND_API_KEY; assert.equal(await mail(), false); assert.equal((await me.start({ intent: 'email' })).status, 503);
  assert.equal((await me.send('POST', '/user/api/email', { body: { email: 'a@example.com' } })).status, 503);
});

// ── 同期 ── トップページの区画をそのまま取り出し、本物の Worker につないで2台の端末を動かす
const home = read('index.html');
const block = home.slice(home.indexOf('// ACCOUNT_SYNC_BEGIN'), home.indexOf('// ACCOUNT_SYNC_END'));
const cyrb = text => { let h = 5381; for (const c of text) h = (h * 33 ^ c.codePointAt(0)) >>> 0; return h.toString(16) + text.length; };
const chat = (id, texts, timestamp = 1, extra = {}) => ({ id, title: texts[0], timestamp, history: texts.map(content => ({ role: 'user', content })), ...extra });
// 画面の accountCleanChat のうち、同期に要るところだけ（元の写真の名前は送らない）
const withoutFiles = row => JSON.parse(JSON.stringify(row, (key, value) => key === 'file' ? undefined : value));
function device(net, { max = 50, merge, take } = {}) {
  const store = new Map(), context = vm.createContext({ TextEncoder, Error, Promise });
  vm.runInContext(block + '\nthis.create = createAccountSync;', context);
  const self = { chats: [], settings: {}, busy: false, copies: 0, requests: [], store };
  let n = 0;
  const sync = context.create({
    storage: { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, String(value)) },
    hash: cyrb, now: () => 123, newId: () => 'copy_' + Math.random().toString(36).slice(2) + n++, busy: () => self.busy,
    cleanChat: row => row?.history && !(self.old && /"type":"image_url"|"shared":\{/.test(JSON.stringify(row))) ? withoutFiles(row) : null,
    cleanSetting: (_name, value) => typeof value === 'string' ? value : null, takeSetting: take || ((_name, _own, theirs) => theirs),
    mergeSetting: merge || ((name, own, theirs) => name === 'memory' ? [...new Set([...theirs.split(','), ...own.split(',')])].join(',') : name === 'me' ? null : theirs),
    readChats: () => self.chats, readSettings: () => ({ ...self.settings }),
    writeChats: async (list, _touched, synced) => {
      list = list.slice().sort((a, b) => b.timestamp - a.timestamp);
      for (let i = list.length - 1; i > 0 && list.length > max; i--) if (synced(list[i])) list.splice(i, 1);
      self.chats = list;
      if (self.afterWriteChats) await self.afterWriteChats();
    },
    writeSettings: values => Object.assign(self.settings, values), onCopies: many => { self.copies += many; }, startSettings: () => { self.started = (self.started || 0) + 1; },
    lock: work => work(), schedule: () => {},
    request: async (method, path, body) => {
      if (self.old && body) delete body.v; self.requests.push(method + ' ' + path); if (self.before) await self.before(method);
      const response = await net.send(method, '/user/api/' + path, { body }), data = await response.json();
      if (!response.ok) throw Object.assign(new Error(data.error), { status: response.status, code: data.error });
      return data;
    },
  });
  self.sync = sync; self.on = async (owner = 'me') => { sync.turnOn(owner, (await net.session()).user.epoch); return sync.run(owner); }; self.run = (owner = 'me') => sync.run(owner);
  self.texts = id => self.chats.find(row => row.id === id)?.history.map(row => row.content);
  self.drop = id => { sync.deleted(id); self.chats = self.chats.filter(row => row.id !== id); };
  return self;
}
// 世代を進めて、アカウントの MAGI のデータを消す（2026-12-25 までは「同期したデータを削除」の操作があった）
const clear = db => db.exec("UPDATE users SET sync_epoch = sync_epoch + 1; DELETE FROM sync_items WHERE app = 'magi'");
async function pair() {
  const ctx = setup(), one = browser(ctx), two = browser(ctx);
  await one.signIn(google); await two.signIn(google);
  return { ctx, one, a: device(one), b: device(two) };
}
const ids = d => d.chats.map(row => row.id).sort();

test('メールのコード: パスワードで入る人に毎回聞き、合うまでサインインさせない', async () => {
  const ctx = setup(CODE), me = browser(ctx), pwd = { ...passkey, [VIA]: 'pwd' }, code = () => /\n(\d{6})\n/.exec(ctx.auth0.mails.at(-1).text)[1];
  const answer = codeAnswer;
  assert.equal(await me.signIn(pwd), 'created'); assert.equal(ctx.auth0.mails.length, 0); // 登録したばかりの人には聞かない
  assert.equal(await signInByMail(ctx, me, pwd), 'signed-in'); // 前に入ったブラウザでも聞く
  assert.match((await me.send('GET', '/user/code')).headers.get('Content-Type'), /html/);

  const pc = browser(ctx); assert.equal(await pc.finish(await pc.start(), pwd), '/user/code?s=sent');
  assert.deepEqual([ctx.auth0.mails.length, ctx.auth0.mails[0].to, ctx.auth0.mails[0].from], [1, ['me@example.com'], 'tk.st <no-reply@tk.st>']);
  assert.equal((await pc.session()).user, null);
  const page = await pc.send('GET', '/user/code?s=sent', { headers: { 'Accept-Language': 'ja,en;q=0.5' } }), html = await page.text();
  assert.equal(page.status, 200); assert.match(html, /メールのコードを入力/); assert.match(html, /コードを送りました/); assert.doesNotMatch(html, /src=|https?:|me@example/);
  assert.equal(page.headers.get('Referrer-Policy'), 'same-origin'); assert.match(page.headers.get('Content-Security-Policy'), /default-src 'none'.*form-action 'self'/);
  assert.match(await (await pc.send('GET', '/user/code?s=__proto__&p="><script>', {})).text(), /action="\/user\/code"/);
  const stored = JSON.stringify(ctx.env.DB.db.prepare('SELECT * FROM login_transactions').all()); assert.ok(!stored.includes(code())); assert.ok(!stored.includes('me@example.com'));

  // よそのページ・ほかのブラウザからは進めない
  for (const outside of [{ origin: 'https://evil.test' }, { origin: 'null' }, { site: 'cross-site' }]) assert.equal(await answer(pc, { code: code() }, outside).then(where), '/user/code?s=failed');
  assert.equal(await answer(browser(ctx), { code: code() }).then(where), '/user/code?s=expired');
  const wrong = code() === '111111' ? '222222' : '111111';
  for (const bad of [wrong, '', '1', code() + '1']) assert.equal(await answer(pc, { code: bad }).then(where), '/user/code?s=wrong');
  assert.equal((await pc.session()).user, null);
  const full = ` ${code().slice(0, 3)} ${code().slice(3)} `.replace(/\d/g, digit => String.fromCharCode(digit.charCodeAt(0) + 0xfee0)); // 全角や空白が入っても通す
  assert.equal(await answer(pc, { code: full }).then(where), '/#account=signed-in');
  assert.ok((await pc.session()).user);
  assert.equal(await answer(pc, { code: code() }).then(where), '/user/code?s=expired'); assert.equal((await pc.send('GET', '/user/code')).status, 410); // 1回だけ
  // ブラウザは覚えない。サインインしたままでも、サインアウトしたあとでも、また聞く
  assert.equal(await signInByMail(ctx, pc, pwd), 'signed-in'); await pc.session();
  await pc.send('POST', '/user/api/logout', { body: {} }); assert.equal(await signInByMail(ctx, pc, pwd), 'signed-in');
  assert.equal(ctx.env.DB.db.prepare("SELECT COUNT(*) AS n FROM sync_items WHERE app = 'browser'").get().n, 0); assert.ok(!pc.jar.has('__Host-st_known'));
});

test('メールのコード: パスキーと Google の人、動かしていないとき、何で入ったか分からないとき、前の印の片付け', async () => {
  const pwd = { ...passkey, [VIA]: 'pwd' };
  for (const [off, asked] of [[{ PASSWORD_CODE: '' }, 0], [{ RESEND_API_KEY: '' }, 0], [{}, 1]]) {
    const ctx = setup({ ...CODE, ...off }); await browser(ctx).signIn(pwd);
    const pc = browser(ctx); assert.equal(await pc.finish(await pc.start(), pwd), asked ? '/user/code?s=sent' : 'signed-in');
  }
  const ctx = setup(CODE), me = browser(ctx), enter = (who, claims) => who.start().then(url => who.finish(url, claims));
  await me.signIn(google); assert.equal(await me.finish(await me.start({ intent: 'link', method: 'passkey' }), pwd), 'linked');
  for (const claims of [google, { ...passkey, [VIA]: 'passkey' }]) assert.equal(await enter(browser(ctx), claims), 'signed-in');
  assert.equal(ctx.auth0.mails.length, 0);
  assert.equal(await enter(me, pwd), '/user/code?s=sent'); // Google で入ったことのあるブラウザでも聞く
  assert.equal(await enter(browser(ctx), passkey), '/user/code?s=sent'); // Action が外れている
  // 2026-12-28 までの「入ったことのあるブラウザ」の印が残っていても、聞く。Cookie は入ったときかサインアウトで、行は毎日の片付けで消える
  const left = () => ctx.env.DB.db.prepare("SELECT COUNT(*) AS n FROM sync_items WHERE app = 'browser'").get().n, old = 'k'.repeat(43), { sha256 } = await import(new URL('workers/accounts/src/util.js', root));
  ctx.env.DB.db.prepare("INSERT INTO sync_items (user_id, app, id, rev, body, size, updated_at) SELECT id, 'browser', ?, 1, '1', 1, ? FROM users").run(await sha256(old), Date.now());
  me.jar.set('__Host-st_known', old); ctx.auth0.mails.length = 0; assert.equal(await signInByMail(ctx, me, pwd), 'signed-in'); assert.ok(!me.jar.get('__Host-st_known'));
  me.jar.set('__Host-st_known', old); await me.session(); assert.ok(!me.jar.get('__Host-st_known')); me.jar.set('__Host-st_known', old); await me.send('POST', '/user/api/logout', { body: {} }); assert.ok(!me.jar.get('__Host-st_known'));
  assert.equal(left(), 1); await worker.scheduled({}, ctx.env); assert.equal(left(), 0);
});

test('メールのコード: 待つ間にパスワードが決め直されたか、全端末をサインアウトしたら、合っていても通さない', async () => {
  const ctx = setup(CODE), me = browser(ctx), pwd = { ...passkey, [VIA]: 'pwd' }, code = () => /\n(\d{6})\n/.exec(ctx.auth0.mails.at(-1).text)[1];
  const wait = async () => { const pc = browser(ctx); assert.equal(await pc.finish(await pc.start(), pwd), '/user/code?s=sent'); return pc; };
  await me.signIn(pwd);
  let pc = await wait(); assert.match(ctx.auth0.mails.at(-1).text, /パスワードを知っています/); ctx.auth0.changed = new Date(Date.now() + 1000).toISOString();
  assert.equal(where(await codeAnswer(pc, { code: code() })), '/user/code?s=expired'); assert.equal((await pc.session()).user, null); assert.equal((await pc.send('GET', '/user/code?s=expired')).status, 410);
  ctx.auth0.changed = new Date(Date.now() - 60000).toISOString(); pc = await wait(); assert.equal(where(await codeAnswer(pc, { code: code() })), '/#account=signed-in');
  await me.signIn(pwd); pc = await wait(); await me.send('POST', '/user/api/logout', { body: { all: true } }); assert.equal(where(await codeAnswer(pc, { code: code() })), '/user/code?s=expired');
  // 途中で失敗したら、同じコードでもう一度試せる
  pc = await wait(); const db = ctx.env.DB, prepare = db.prepare; db.prepare = sql => { if (sql.startsWith('INSERT INTO web_sessions') || sql.startsWith('DELETE FROM web_sessions')) throw new Error('d1'); return prepare(sql); };
  assert.equal(where(await codeAnswer(pc, { code: code() })), '/user/code?s=failed'); db.prepare = sql => { if (sql.includes('UPDATE counters SET count = 0')) throw new Error('d1'); return prepare(sql); };
  assert.equal(where(await codeAnswer(pc, { code: code() })), '/#account=signed-in'); assert.ok((await pc.session()).user); db.prepare = prepare; // 数を戻せなくても入れる
  const unknown = browser(ctx); await unknown.finish(await unknown.start(), passkey); assert.doesNotMatch(ctx.auth0.mails.at(-1).text, /知っています/);
});

test('途中の Cookie: 2つのタブで始めても後のタブは入れ、古い戻りがコードの入力待ちを消さない', async () => {
  const ctx = setup(), me = browser(ctx), first = await me.start(), second = await me.start();
  assert.equal(await me.finish(first, google), 'expired'); assert.equal((await me.session()).user, null);
  assert.equal(await me.finish(second, google), 'created'); assert.ok((await me.session()).user); assert.equal(me.jar.has('__Host-st_signin'), false); // 済んだら消す
  assert.equal(await me.finish(second, google), 'expired'); // 同じ戻りは、2度は使えない
  const mail = setup(CODE), pc = browser(mail); mail.auth0.methods = [200, [PASSWORD]]; await browser(mail).signIn(PWD);
  const old = await pc.start(), url = await pc.start(); assert.equal(await pc.finish(url, PWD), '/user/code?s=sent'); const code = /\n(\d{6})\n/.exec(mail.auth0.mails.at(-1).text)[1];
  for (const stale of [old, url]) assert.equal(await pc.finish(stale, PWD), 'expired');
  await pc.send('GET', '/user/api/callback', { site: 'cross-site' }); // state の無い戻り
  assert.equal(where(await codeAnswer(pc, { code })), '/#account=signed-in'); assert.ok((await pc.session()).user);
});

test('メールのコード: コードを入れずに作ったパスキーでは抜けられず、本人のパスワードも閉じない', async () => {
  const ctx = setup({ ...CODE, PASSWORD_GUARD: 'true' }), me = browser(ctx), thief = browser(ctx), by = via => ({ ...passkey, [VIA]: via }), code = () => /\n(\d{6})\n/.exec(ctx.auth0.mails.at(-1).text)[1]; noCodes(ctx);
  const enter = async (who, via, meanwhile) => { const url = await who.start(); meanwhile?.(); return who.finish(url, by(via)); }, keys = () => ctx.auth0.methods[1], ok = () => ctx.env.DB.db.prepare("SELECT id FROM sync_items WHERE app = 'passkey-ok'").all().map(row => row.id);
  const key = (id, used) => ({ type: 'passkey', id, created_at: new Date().toISOString(), last_auth_at: used && new Date().toISOString() });
  const finish = async (who, via, meanwhile) => { assert.equal(await enter(who, via, meanwhile), '/user/code?s=sent'); return where(await codeAnswer(who, { code: code() })).replace('/#account=', ''); };
  await me.signIn(by('pwd'));
  // 他人が、パスワードで入った画面で自分のパスキーを作る。戻って来ても、来なくても、そのパスキーで入ると聞かれる
  assert.equal(await enter(thief, 'pwd', () => keys().push(key('bad'))), '/user/code?s=sent'); assert.deepEqual(ok(), []);
  assert.equal(await enter(browser(ctx), 'passkey'), '/user/code?s=sent'); assert.doesNotMatch(ctx.auth0.mails.at(-1).text, /知っています/);
  // 本人は、メールのコードを入れて入れる。知らないパスキーは確かめたことにならない
  await new Promise(done => setTimeout(done, 5)); assert.equal(await finish(me, 'pwd'), 'signed-in'); assert.deepEqual(ok(), []);
  // 確かめていないものが残っていれば、途中で作ったものも確かめない（他人が何度も試しているかもしれない）
  assert.equal(await finish(me, 'pwd', () => keys().push(key('unsure'))), 'signed-in'); assert.deepEqual(ok(), []);
  await me.session(); assert.deepEqual((await (await me.send('GET', '/user/api/passkey')).json()).passkeys.map(({ id, sure }) => [id, sure]), [['bad', false], ['unsure', false]]); keys().length = 0;
  // 本人がサインインの途中で作ったものは確かめたことになり、パスワードを閉じる
  assert.equal(await finish(me, 'pwd', () => keys().push(key('good'))), 'signed-in-shut'); assert.deepEqual(ok(), ['good']);
  ctx.env.DB.db.exec("DELETE FROM sync_items WHERE id LIKE 'code:%'"); // リカバリーコードの無い人として続ける
  keys().push(key('bad2')); assert.equal(await enter(browser(ctx), 'pwd'), 'password-off'); // 閉じたあとは、コードも聞かずに断る
  assert.equal(await enter(browser(ctx), 'passkey'), '/user/code?s=sent'); // 知らないパスキーが残っている間は聞く
  ctx.auth0.methods = [200, keys().filter(({ id }) => id !== 'bad2')]; const phone = browser(ctx); assert.equal(await enter(phone, 'passkey'), 'signed-in');
  ctx.auth0.methods[0] = 500; assert.match(await enter(browser(ctx), 'passkey'), /^\/user\/code/); ctx.auth0.methods[0] = 200; // 聞けないときは、確かめる
  // コードを入れたら、そのとき使ったパスキーを確かめたことにする。2つ使われていたら、どちらも確かめない
  ctx.env.DB.db.exec("DELETE FROM sync_items WHERE app = 'passkey-ok'; DELETE FROM counters"); const pc = browser(ctx);
  assert.equal(await enter(pc, 'passkey', () => { keys()[0].last_auth_at = new Date().toISOString(); keys().push(key('two', true)); keys()[1].created_at = '2026-03-01T00:00:00Z'; }), '/user/code?s=sent');
  assert.match(where(await codeAnswer(pc, { code: code() })), /^\/#account=signed-in/); assert.deepEqual(ok(), []);
  const last = browser(ctx); assert.equal(await enter(last, 'passkey', () => { keys().pop(); keys()[0].last_auth_at = new Date(Date.now() + 1).toISOString(); }), '/user/code?s=sent');
  await codeAnswer(last, { code: code() }); assert.deepEqual(ok(), ['good']);
  // コードを待つ間に他人が作ったパスキーは、本人のものと取り違えない
  ctx.env.DB.db.exec("DELETE FROM sync_items WHERE app IN ('passkey-ok', 'password')"); ctx.auth0.methods = [200, []]; const slow = browser(ctx); assert.equal(await enter(slow, 'pwd'), '/user/code?s=sent');
  const mine = code(); ctx.auth0.methods = [200, [key('late')]]; assert.equal(where(await codeAnswer(slow, { code: mine })), '/#account=signed-in'); assert.deepEqual(ok(), []);
  // 確かめていないものだけになっても、閉じてある入口は開けない
  ctx.env.DB.db.exec("INSERT INTO sync_items (user_id, app, id, rev, body, size, updated_at) SELECT id, 'password', 'gate', 1, 'shut', 4, 1 FROM users"); keys()[0].created_at = '2026-03-01T00:00:00Z'; assert.equal(await enter(browser(ctx), 'pwd'), 'password-off');
  // 始める前からあるパスキーは、確かめたものとして扱う
  ctx.env.DB.db.exec("DELETE FROM sync_items WHERE app = 'passkey-ok'"); keys()[0].created_at = '2025-12-01T00:00:00Z'; assert.equal(await enter(browser(ctx), 'passkey'), 'signed-in');
  // 日時が来るまでは、動かさない
  const soon = setup({ ...CODE, PASSWORD_CODE: new Date(Date.now() + 60000).toISOString() }); await browser(soon).signIn(by('pwd')); assert.equal(await browser(soon).signIn(by('pwd')), 'signed-in');
});

test('メールのコード: 同じ回線と全員の上限で止め、延ばせる時間にも終わりがある', async () => {
  const ctx = setup(CODE), pwd = { ...passkey, [VIA]: 'pwd' }, used = key => ctx.env.DB.db.prepare('SELECT count FROM counters WHERE key LIKE ?').get(key)?.count; await browser(ctx).signIn(pwd);
  const pc = browser(ctx); await pc.finish(await pc.start(), pwd); assert.deepEqual([used('code:%'), used('code-line:%'), used('code-all')], [1, 1, 1]);
  ctx.env.DB.db.exec("UPDATE counters SET count = 50 WHERE key = 'code-all'"); assert.equal(where(await codeAnswer(pc, { send: '1' })), '/user/code?s=many'); assert.deepEqual([used('code:%'), used('code-line:%')], [1, 1]);
  const late = browser(ctx); assert.equal(await late.finish(await late.start(), pwd), '/user/code?s=many');
  const html = await (await late.send('GET', '/user/code?s=many', { headers: { 'Accept-Language': 'ja' } })).text(); assert.doesNotMatch(html, /id="code"/); assert.match(html, /明日お試しください/);
  assert.match(await (await pc.send('GET', '/user/code?s=many', { headers: { 'Accept-Language': 'ja' } })).text(), /id="code"/);
  ctx.env.DB.db.exec("UPDATE counters SET count = 20 WHERE key LIKE 'code-line:%'; UPDATE counters SET count = 1 WHERE key = 'code-all'"); assert.equal(where(await codeAnswer(pc, { send: '1' })), '/user/code?s=many');
  // 作ったばかりのアカウントは、まとめて20通まで
  ctx.env.DB.db.exec("UPDATE counters SET count = 1; UPDATE counters SET count = 20 WHERE key = 'code-young'"); assert.equal(where(await codeAnswer(pc, { send: '1' })), '/user/code?s=many');
  ctx.env.DB.db.exec('UPDATE users SET created_at = 1'); assert.equal(where(await codeAnswer(pc, { send: '1' })), '/user/code?s=sent');
  // 終わりが近ければ、短い時間を伝える。3分も無ければ送らない
  const until = left => ctx.env.DB.db.prepare("UPDATE login_transactions SET verifier = json_set(verifier, '$.until', ?) WHERE used = 5").run(Date.now() + left), sent = () => ctx.auth0.mails.length;
  until(5 * 60000 + 500); assert.equal(where(await codeAnswer(pc, { send: '1' })), '/user/code?s=sent'); assert.match(ctx.auth0.mails.at(-1).text, /\n5分以内に/);
  assert.match(await (await pc.send('GET', '/user/code?s=sent', { headers: { 'Accept-Language': 'ja' } })).text(), /5分以内に/);
  const before = sent(); until(170000); assert.equal(where(await codeAnswer(pc, { send: '1' })), '/user/code?s=late'); assert.equal(sent(), before);
});

test('メールのコード: 5回まちがえると使えず、送り直すと新しいものだけが使え、送れないときは入れない', async () => {
  const ctx = setup(CODE), pwd = { ...passkey, [VIA]: 'pwd' }, code = () => /\n(\d{6})\n/.exec(ctx.auth0.mails.at(-1).text)[1], pc = browser(ctx);
  const answer = async body => where(await codeAnswer(pc, body)), wrong = () => code() === '111111' ? '222222' : '111111';
  await browser(ctx).signIn(pwd); await pc.finish(await pc.start(), pwd);
  for (let i = 0; i < 4; i++) assert.equal(await answer({ code: wrong() }), '/user/code?s=wrong');
  assert.equal(await answer({ code: wrong() }), '/user/code?s=spent'); assert.equal(await answer({ code: code() }), '/user/code?s=spent');
  const old = code(); assert.equal(await answer({ send: '1' }), '/user/code?s=sent'); if (old !== code()) assert.equal(await answer({ code: old }), '/user/code?s=wrong');
  // 断られた分は数えず、前のコードはそのまま使える
  const kept = code(); ctx.auth0.mailStatus = 500; for (let i = 0; i < 12; i++) assert.equal(await answer({ send: '1' }), '/user/code?s=unsent'); ctx.auth0.mailStatus = 0;
  ctx.auth0.emailStatus = 500; assert.equal(await answer({ send: '1' }), '/user/code?s=unsent'); ctx.auth0.emailStatus = 0;
  for (let i = 0; i < 3; i++) assert.equal(await answer({ send: '1' }), '/user/code?s=sent');
  assert.equal(await answer({ send: '1' }), '/user/code?s=own'); // 入れないままなら、1日5通まで
  const next = browser(ctx); assert.equal(await next.finish(await next.start(), pwd), '/user/code?s=own'); assert.equal((await next.session()).user, null);
  // 本人が入れたら数え直すので、1日に何度入り直しても、入れなかった分では止まらない。入れた分も合わせて10通まで
  assert.equal(await answer({ code: code() }), '/#account=signed-in');
  ctx.env.DB.db.exec("DELETE FROM counters WHERE key LIKE 'code-tr%'");
  const total = () => ctx.env.DB.db.prepare("SELECT count FROM counters WHERE key LIKE 'code-day:%'").get().count; assert.ok(total() < 9); while (total() < 10) assert.equal(await signInByMail(ctx, next, pwd), 'signed-in');
  assert.equal(await next.finish(await next.start(), pwd), '/user/code?s=own');
  // 期限が切れたら、始めからやり直す
  ctx.env.DB.db.exec("DELETE FROM counters"); await answer({ send: '1' }); const late = browser(ctx); await late.finish(await late.start(), pwd);
  ctx.env.DB.db.exec('UPDATE login_transactions SET expires_at = 1'); assert.equal(where(await codeAnswer(late, { code: code() })), '/user/code?s=expired');
  assert.ok(kept);
});

test('メールのコード: パスワードを知った他人が枠を使い切っても、本人はほかの回線か、決め直したあとに入れる', async () => {
  const ctx = setup(CODE), pwd = { ...passkey, [VIA]: 'pwd' }, me = browser(ctx, '192.0.2.1'), drain = async (ip, times) => { let last; for (let i = 0; i < times; i++) { const who = browser(ctx, ip); last = await who.finish(await who.start(), pwd); } return last; };
  await me.signIn(pwd); ctx.auth0.changed = new Date(Date.now() - 60_000).toISOString(); assert.equal(await signInByMail(ctx, me, pwd), 'signed-in'); ctx.env.DB.db.exec('DELETE FROM counters');
  assert.equal(await drain('198.51.100.1', 20), '/user/code?s=own'); ctx.auth0.mails.length = 0; assert.equal(await signInByMail(ctx, me, pwd), 'signed-in');
  // いくつもの回線から使い切られたら止まる。コードの欄が無いので、入れるようには言わない
  await drain('198.51.100.2', 5); assert.equal(await me.finish(await me.start(), pwd), '/user/code?s=own');
  const page = await (await me.send('GET', '/user/code?s=own', { headers: { 'Accept-Language': 'ja' } })).text(); assert.doesNotMatch(page, /コードを入れてください/); assert.match(page, /ご本人か確かめる必要があります/); assert.match(page, /<h1>ご本人の確認/); assert.match(page, /パスワードを決め直すと、すぐに送れます/); assert.doesNotMatch(page, /迷惑メール/);
  // 決め直したパスワードで入り直せば、すぐに届く。前のパスワードで待っていた他人は、もう送れない。知らせのメールが送れなくても、戻すのは1回だけ
  ctx.env.DB.db.exec("DELETE FROM counters WHERE key LIKE 'code%'"); const thief = browser(ctx, '198.51.100.3'); assert.equal(await thief.finish(await thief.start(), pwd), '/user/code?s=sent'); await new Promise(done => setTimeout(done, 5));
  ctx.env.DB.db.exec("INSERT INTO counters (key, day, count) SELECT 'code-day:' || id, strftime('%Y-%m-%d', 'now'), 10 FROM users WHERE true ON CONFLICT (key, day) DO UPDATE SET count = 10");
  ctx.auth0.changed = new Date().toISOString(); await new Promise(done => setTimeout(done, 5)); ctx.auth0.mails.length = 0;
  assert.equal(await me.finish(await me.start(), pwd), '/user/code?s=sent'); assert.deepEqual(ctx.auth0.mails.map(mail => mail.subject.replace(/: \d+/, '')).sort(), ['tk.st のサインインのコード', 'tk.st の新しいパスワードが設定されました']);
  const text = ctx.auth0.mails.find(mail => /サインインのコード/.test(mail.subject)).text; assert.equal(where(await codeAnswer(me, { code: /\n(\d{6})\n/.exec(text)[1] })), '/#account=signed-in');
  assert.equal(where(await codeAnswer(thief, { send: '1' })), '/user/code?s=expired');
  const day = () => ctx.env.DB.db.prepare("SELECT count FROM counters WHERE key LIKE 'code-day:%'").get()?.count; ctx.env.DB.db.exec("DELETE FROM sync_items WHERE app = 'password' AND id = 'told'");
  ctx.env.DB.db.exec("UPDATE counters SET count = 9 WHERE key LIKE 'code-day:%'"); assert.equal(await me.finish(await me.start(), pwd), '/user/code?s=sent'); assert.equal(day(), 10);
});

test('メールのコード: 送ったときと入れたときの回線が違っても、入れたら数え直す', async () => {
  const ctx = setup(CODE), pwd = { ...passkey, [VIA]: 'pwd' }, wifi = browser(ctx, '192.0.2.1'), mobile = browser(ctx, '203.0.113.9'), left = () => ctx.env.DB.db.prepare("SELECT key, count FROM counters WHERE key LIKE 'code:%' OR key LIKE 'code-day:%'").all().map(row => row.count);
  await wifi.signIn(pwd); assert.equal(await wifi.finish(await wifi.start(), pwd), '/user/code?s=sent'); assert.deepEqual(left(), [1, 1]);
  for (const [name, value] of wifi.jar) mobile.jar.set(name, value);
  assert.equal(where(await codeAnswer(mobile, { code: /\n(\d{6})\n/.exec(ctx.auth0.mails.at(-1).text)[1] })), '/#account=signed-in'); assert.deepEqual(left(), [0, 1]);
});

// 認証アプリの代わり。secret から、いま（shift 番あと）のコードを作る。matchStep とは別に、node の crypto で計算する
const { createHmac } = await import('node:crypto');
const appCode = (secret, shift = 0, now = Date.now()) => {
  const bits = [...secret].map(letter => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(letter).toString(2).padStart(5, '0')).join('');
  const counter = Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(Math.floor(now / 30000) + shift));
  const mac = createHmac('sha1', Buffer.from(bits.match(/.{8}/g).map(byte => parseInt(byte, 2)))).update(counter).digest();
  return String((mac.readUInt32BE(mac[19] & 15) & 0x7fffffff) % 1e6).padStart(6, '0');
};
const TOTP = { ...CODE, TOTP_KEY: 'k'.repeat(40) }, PWD = { ...passkey, [VIA]: 'pwd' };
const post = async (who, path, body = {}) => { const response = await who.send('POST', '/user/api/totp' + path, { body }), data = await response.json(); return response.ok ? data : response.status + ' ' + data.error; };
const appOf = async who => (await (await who.send('GET', '/user/api/passkey')).json()).totp;
// 登録まで済ませる。時刻をまたいでも揺れないように、登録には1つ前のコードを使う
async function withApp(ctx, who, claims = PWD) {
  await who.signIn(claims); assert.equal(await who.finish(await who.start({ intent: 'totp-add' }), { ...claims, auth_time: nowSeconds() }), 'confirm-totp-add'); await who.session();
  const { secret, uri } = await post(who, ''), { codes } = await post(who, '/verify', { code: appCode(secret, -1) });
  return { secret, uri, codes };
}
const stuck = async ctx => { const pc = browser(ctx); assert.equal(await pc.finish(await pc.start(), PWD), '/user/code?s=app'); return pc; };

test('認証アプリ: コードの計算は RFC 6238 の見本と合い、ずれは前後1つまで', async () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // 付録 B の "12345678901234567890"。6桁は、見本の8桁の下6桁
  for (const [seconds, code] of [[59, '287082'], [1111111109, '081804'], [1111111111, '050471'], [1234567890, '005924'], [2000000000, '279037'], [20000000000, '353130']]) {
    const step = Math.floor(seconds / 30); assert.equal(await totp.matchStep(secret, code, seconds * 1000), step);
    assert.deepEqual([await totp.matchStep(secret, code, seconds * 1000 + 30000), await totp.matchStep(secret, code, seconds * 1000 - 30000)], [step, step]);
    for (const far of [60000, -60000]) if (seconds > 60) assert.equal(await totp.matchStep(secret, code, seconds * 1000 + far), null);
  }
  const env = { TOTP_KEY: 'x'.repeat(32) }, sealed = await totp.seal(env, 'me', secret); assert.ok(!sealed.includes(secret)); assert.notEqual(sealed, await totp.seal(env, 'me', secret));
  assert.equal(await totp.unseal(env, 'me', sealed), secret);
  await assert.rejects(totp.unseal(env, 'other', sealed)); await assert.rejects(totp.unseal({ TOTP_KEY: 'y'.repeat(32) }, 'me', sealed));
});

test('認証アプリ: 本人確認のあとに登録し、メールの代わりに聞き、同じコードは1回しか通さない', async () => {
  const ctx = setup(TOTP), me = browser(ctx), rows = () => ctx.env.DB.db.prepare("SELECT * FROM sync_items WHERE app = 'totp'").all();
  await me.signIn(PWD); assert.deepEqual(await appOf(me), { on: false, ready: true });
  assert.equal(await post(me, ''), '403 confirm_required'); assert.equal(await post(me, '/verify', { code: '123456' }), '403 confirm_required');
  for (const path of ['/codes', '/remove']) assert.equal(await post(me, path, { code: '123456' }), '409 totp_off');
  assert.equal(await me.finish(await me.start({ intent: 'totp-add' }), { ...PWD, auth_time: nowSeconds() }), 'confirm-totp-add'); await me.session();
  const { secret, uri } = await post(me, ''); assert.equal(uri, `otpauth://totp/tk.st:me%40example.com?secret=${secret}&issuer=tk.st&algorithm=SHA1&digits=6&period=30`); assert.match(secret, /^[A-Z2-7]{32}$/);
  assert.equal((await post(me, '')).secret, secret); // ページが読み直されても、同じ鍵
  assert.equal(await post(me, '/verify', { code: appCode(secret, 5) }), '400 wrong_code'); assert.deepEqual(rows(), []);
  assert.ok(!JSON.stringify(ctx.env.DB.db.prepare('SELECT * FROM login_transactions').all()).includes(secret));
  const { codes } = await post(me, '/verify', { code: appCode(secret, -1) }); assert.equal(codes.length, 10); assert.equal(new Set(codes).size, 10); for (const code of codes) assert.match(code, /^[a-z2-7]{4}(-[a-z2-7]{4}){3}$/);
  const stored = JSON.stringify(rows()); assert.equal(rows().length, 11); for (const plain of [secret, ...codes, ...codes.map(code => code.replaceAll('-', ''))]) assert.ok(!stored.includes(plain));
  assert.deepEqual([(await appOf(me)).on, (await appOf(me)).left], [true, 10]); assert.match(ctx.auth0.mails.at(-1).subject, /認証アプリを登録/); assert.equal(ctx.auth0.mails.length, 1);
  assert.equal((await me.start({ intent: 'totp-add' })).status, 409); // 2つ目は、いまのコードで確かめてから

  assert.equal(await me.signIn(PWD), 'signed-in'); // 登録したブラウザは、初めてではない
  const pc = await stuck(ctx), page = await (await pc.send('GET', '/user/code?s=app', { headers: { 'Accept-Language': 'ja' } })).text();
  assert.match(page, /認証アプリのコードを入力/); assert.match(page, /リカバリーコードを使う/); assert.doesNotMatch(page, /name="send"|メールのコード/);
  assert.equal(where(await codeAnswer(pc, { send: '1' })), '/user/code?s=app'); assert.equal(ctx.auth0.mails.length, 1); // メールには切り替えられない
  assert.equal(where(await codeAnswer(pc, { code: appCode(secret, -1) })), '/user/code?s=badapp'); // 登録に使ったコード
  const code = appCode(secret); assert.equal(where(await codeAnswer(pc, { code })), '/#account=signed-in'); assert.ok((await pc.session()).user);
  const again = await stuck(ctx); assert.equal(where(await codeAnswer(again, { code })), '/user/code?s=badapp'); assert.equal(where(await codeAnswer(again, { code: appCode(secret, 1) })), '/#account=signed-in');
  // 確かめてあるパスキーの人には聞かない
  ctx.auth0.methods = [200, [{ type: 'passkey', id: 'old', created_at: '2025-12-01T00:00:00Z' }]]; assert.equal(await browser(ctx).signIn({ ...passkey, [VIA]: 'passkey' }), 'signed-in');
});

test('認証アプリ: リカバリーコードは1つ1回だけ使え、使うと知らせ、アプリの欄と取り違えない', async () => {
  const ctx = setup(TOTP), me = browser(ctx), { secret, codes } = await withApp(ctx, me), pc = await stuck(ctx), mails = () => ctx.auth0.mails.length, before = mails();
  assert.equal(where(await codeAnswer(pc, { code: codes[0] })), '/user/code?s=badapp'); assert.equal(where(await codeAnswer(pc, { recovery: appCode(secret) })), '/user/code?s=badrecovery&r=1');
  assert.equal(where(await codeAnswer(pc, { recovery: 'aaaa-aaaa-aaaa-aaaa' }, { query: '?r=1' })), '/user/code?s=badrecovery&r=1');
  const page = await (await pc.send('GET', '/user/code?s=badrecovery&r=1', { headers: { 'Accept-Language': 'ja' } })).text(); assert.match(page, /name="recovery"/); assert.match(page, /別のコードを入れてください/);
  assert.equal(where(await codeAnswer(pc, { recovery: ' ' + codes[0].toUpperCase().replaceAll('-', ' ') })), '/#account=signed-in');
  assert.equal(mails(), before + 1); assert.match(ctx.auth0.mails.at(-1).text, /残りは9個/); await pc.session(); assert.equal((await appOf(pc)).left, 9);
  const next = await stuck(ctx); assert.equal(where(await codeAnswer(next, { recovery: codes[0] })), '/user/code?s=badrecovery&r=1');
  // 途中で失敗したら、使わなかったことに戻す
  const db = ctx.env.DB, prepare = db.prepare; db.prepare = sql => { if (sql.startsWith('DELETE FROM web_sessions')) throw new Error('d1'); return prepare(sql); };
  assert.equal(where(await codeAnswer(next, { recovery: codes[1] })), '/user/code?s=failed&r=1'); db.prepare = prepare; assert.equal(where(await codeAnswer(next, { recovery: codes[1] })), '/#account=signed-in');
  const third = await stuck(ctx), now = appCode(secret); db.prepare = sql => { if (sql.startsWith('DELETE FROM web_sessions')) throw new Error('d1'); return prepare(sql); };
  assert.equal(where(await codeAnswer(third, { code: now })), '/user/code?s=failed'); db.prepare = prepare; assert.equal(where(await codeAnswer(third, { code: now })), '/#account=signed-in');
  // 同時に2か所で使っても、通るのは1つだけ
  const [a, b] = [await stuck(ctx), await stuck(ctx)], both = (await Promise.all([a, b].map(who => codeAnswer(who, { recovery: codes[2] })))).map(where).sort(); assert.deepEqual(both, ['/#account=signed-in', '/user/code?s=badrecovery&r=1']);
});

test('認証アプリ: 5回まちがえると始めからで、本人に知らせ、1日の回数を使い切ってもリカバリーコードでは入れる', async () => {
  const ctx = setup(TOTP), me = browser(ctx), { secret, codes } = await withApp(ctx, me), mails = ctx.auth0.mails, bad = appCode(secret, 9);
  const pc = await stuck(ctx), before = mails.length; for (let i = 0; i < 4; i++) assert.equal(where(await codeAnswer(pc, { code: bad })), '/user/code?s=badapp'); assert.equal(mails.length, before);
  assert.equal(where(await codeAnswer(pc, { code: bad })), '/user/code?s=spent'); assert.equal(where(await codeAnswer(pc, { code: appCode(secret) })), '/user/code?s=spent'); assert.equal(mails.length, before + 1); assert.match(mails.at(-1).text, /パスワードを知っています/);
  const html = await (await pc.send('GET', '/user/code?s=spent', { headers: { 'Accept-Language': 'ja' } })).text(); assert.match(html, /まちがいが続きました/); assert.doesNotMatch(html, /<form/);
  ctx.env.DB.db.exec("UPDATE counters SET count = 30 WHERE key LIKE 'totp-app:%'"); const late = await stuck(ctx);
  assert.equal(where(await codeAnswer(late, { code: appCode(secret) })), '/user/code?s=limit'); assert.match(await (await late.send('GET', '/user/code?s=limit', { headers: { 'Accept-Language': 'ja' } })).text(), /リカバリーコードを使うか/);
  assert.equal(mails.length, before + 1); // 知らせは1日1通
  assert.equal(where(await codeAnswer(late, { recovery: codes[0] })), '/#account=signed-in');
});

test('認証アプリ: 替える・作り直す・外すには、いまのコードかリカバリーコードが要り、前のものは使えなくなる', async () => {
  const ctx = setup(TOTP), me = browser(ctx), first = await withApp(ctx, me), rows = () => ctx.env.DB.db.prepare("SELECT COUNT(*) AS n FROM sync_items WHERE app = 'totp'").get().n;
  ctx.env.DB.db.exec('UPDATE users SET created_at = 1'); // 作ったばかりのアカウントは、知らせの数が少ない
  for (const path of ['', '/codes', '/remove']) assert.equal(await post(me, path, { code: '000000' === appCode(first.secret) ? '000001' : '000000' }), '400 wrong_code');
  assert.equal(await post(me, ''), '403 confirm_required'); assert.equal(await post(browser(ctx), '/remove', { code: first.codes[0] }), '401 signed_out');
  // 替えるときは、新しいアプリのコードが合うまで、前のものが使える
  const next = await post(me, '', { code: appCode(first.secret) }); assert.notEqual(next.secret, first.secret);
  assert.equal(where(await codeAnswer(await stuck(ctx), { recovery: first.codes[1] })), '/#account=signed-in');
  const waiting = await stuck(ctx), { codes } = await post(me, '/verify', { code: appCode(next.secret, -1) }); assert.equal(rows(), 11);
  assert.equal(where(await codeAnswer(waiting, { recovery: codes[0] })), '/user/code?s=expired'); // 待っていたサインインは、やり直し
  const pc = await stuck(ctx); assert.equal(where(await codeAnswer(pc, { recovery: first.codes[2] })), '/user/code?s=badrecovery&r=1'); assert.equal(where(await codeAnswer(pc, { code: appCode(first.secret, 1) })), '/user/code?s=badapp');
  assert.equal(where(await codeAnswer(pc, { code: appCode(next.secret) })), '/#account=signed-in');
  const fresh = await post(me, '/codes', { code: codes[0] }); assert.equal(fresh.codes.length, 10); assert.equal(rows(), 11); assert.equal(await post(me, '/remove', { code: codes[1] }), '400 wrong_code');
  assert.deepEqual(await post(me, '/remove', { code: fresh.codes[0] }), { removed: true }); assert.equal(rows(), 0); assert.deepEqual(await appOf(me), { on: false, ready: true });
  assert.deepEqual(ctx.auth0.mails.map(mail => mail.subject.replace('tk.st の', '')), ['認証アプリを登録しました', 'リカバリーコードでサインインしました', '認証アプリを登録し直しました', 'リカバリーコードを作り直しました', '認証アプリを外しました']);
  const plain = browser(ctx); assert.equal(await plain.finish(await plain.start(), PWD), '/user/code?s=sent'); // メールのコードに戻る
  // 知らせは、サインインのコードの枠を減らさない
  const used = Object.fromEntries(ctx.env.DB.db.prepare("SELECT key, count FROM counters WHERE key IN ('code-all', 'notice-all', 'notice-young')").all().map(row => [row.key, row.count])); assert.deepEqual(used, { 'code-all': 1, 'notice-all': 5, 'notice-young': 1 });
});

test('認証アプリ: 登録はどれか1つだけが済み、途中で失敗しても同じ鍵でやり直せ、ほかの端末と待っているサインインを残さない', async () => {
  const ctx = setup(TOTP), one = browser(ctx), db = ctx.env.DB, batch = db.batch; await one.signIn(PWD); const old = browser(ctx); await old.finish(await old.start(), PWD);
  const code = /\n(\d{6})\n/.exec(ctx.auth0.mails.at(-1).text)[1]; assert.equal(where(await codeAnswer(old, { code })), '/#account=signed-in'); await old.session();
  const ready = async who => { assert.equal(await who.finish(await who.start({ intent: 'totp-add' }), { ...PWD, auth_time: nowSeconds() }), 'confirm-totp-add'); await who.session(); return (await post(who, '')).secret; };
  const [a, b] = [await ready(one), await ready(old)], late = browser(ctx); assert.equal(await late.finish(await late.start(), PWD), '/user/code?s=sent'); const mailed = /\n(\d{6})\n/.exec(ctx.auth0.mails.at(-1).text)[1];
  db.batch = async () => { throw new Error('d1'); }; assert.equal(await post(one, '/verify', { code: appCode(a, -1) }), '500 internal'); db.batch = batch;
  const kept = db.db.prepare('SELECT * FROM login_transactions WHERE used = 5').get();
  const { codes } = await post(one, '/verify', { code: appCode(a, -1) }); assert.equal(codes.length, 10);
  assert.equal((await old.session()).user, null); assert.ok((await one.session()).user); assert.equal(await one.signIn(PWD), 'signed-in'); assert.equal(await old.finish(await old.start(), PWD), '/user/code?s=app'); // 聞かないのは、登録したこの画面のブラウザだけ
  // 登録と入れ違いに残った、メールのコードの行
  db.db.prepare(`INSERT INTO login_transactions (${Object.keys(kept)}) VALUES (${Object.keys(kept).map(() => '?')})`).run(...Object.values(kept)); assert.equal(where(await codeAnswer(late, { code: mailed })), '/user/code?s=expired'); assert.equal((await late.session()).user, null);
  // コードが合ったあと、サインインを書く直前に登録が済んだとき
  const race = setup(TOTP), owner = browser(race); await owner.signIn(PWD); const thief = browser(race); assert.equal(await thief.finish(await thief.start(), PWD), '/user/code?s=sent'); const digits = /\n(\d{6})\n/.exec(race.auth0.mails.at(-1).text)[1], secret = await ready(owner), send = race.env.DB.batch;
  race.env.DB.batch = async list => { if (list.length !== 4) return send(list); race.env.DB.batch = send; assert.equal((await post(owner, '/verify', { code: appCode(secret, -1) })).codes.length, 10); return send(list); };
  assert.equal(where(await codeAnswer(thief, { code: digits })), '/user/code?s=expired'); assert.equal(race.env.DB.batch, send); assert.equal((await thief.session()).user, null);
  // 2つの画面で同時に登録しても、済むのは1つ
  const both = setup(TOTP), x = browser(both), y = browser(both); await x.signIn(PWD); for (const [name, value] of x.jar) y.jar.set(name, value); await y.session();
  const make = async who => { assert.equal(await who.finish(await who.start({ intent: 'totp-add' }), { ...PWD, auth_time: nowSeconds() }), 'confirm-totp-add'); await who.session(); return (await post(who, '')).secret; };
  const p = await make(x), q = await make(y), results = [await post(x, '/verify', { code: appCode(p, -1) }), await post(y, '/verify', { code: appCode(q, -1) })]; assert.equal(results[0].codes.length, 10); assert.equal(results[1], '409 totp_on');
  assert.equal(where(await codeAnswer(await stuck(both), { recovery: results[0].codes[0] })), '/#account=signed-in'); assert.ok(b);
});

test('認証アプリ: 足したばかりの方法・別の人では登録できず、鍵の secret が無ければ使えないと伝え、消えてもリカバリーコードで入れる', async () => {
  for (const off of [{ TOTP_KEY: '' }, { TOTP_KEY: 'short' }, { PASSWORD_CODE: '' }]) { const ctx = setup({ ...TOTP, ...off }), me = browser(ctx); await me.signIn(PWD); assert.deepEqual(await appOf(me), 'PASSWORD_CODE' in off ? null : { on: false, ready: false }); assert.equal((await me.start({ intent: 'totp-add' })).status, 503); assert.equal(await post(me, ''), '503 login_disabled'); }
  const ctx = setup(TOTP), me = browser(ctx); await me.signIn(PWD);
  assert.equal(await me.finish(await me.start({ intent: 'link', method: 'google' }), google), 'linked'); assert.equal(await me.finish(await me.start({ intent: 'totp-add' }), { ...google, auth_time: nowSeconds() }), 'too-new-totp');
  assert.equal(await me.finish(await me.start({ intent: 'totp-add' }), { sub: 'google-oauth2|2', auth_time: nowSeconds() }), 'mismatch');
  // Google から始めた人が足したばかりのメールアドレスの登録でも、確かめたことにしない
  { const ctx = setup(TOTP), who = browser(ctx); await who.signIn(google); ctx.env.DB.db.exec('UPDATE identities SET created_at = created_at - 1000'); await who.finish(await who.start({ intent: 'link', method: 'passkey' }), PWD); assert.equal(await who.finish(await who.start({ intent: 'totp-add' }), { ...PWD, auth_time: nowSeconds() }), 'too-new-totp'); }
  const lost = setup(TOTP), him = browser(lost), { secret, codes } = await withApp(lost, him); lost.env.TOTP_KEY = ''; { const { on, ready, left } = await appOf(him); assert.deepEqual([on, ready, left], [true, false, 10]); } const pc = await stuck(lost);
  assert.equal(where(await codeAnswer(pc, { code: appCode(secret) })), '/user/code?s=badapp'); assert.equal(where(await codeAnswer(pc, { recovery: codes[0] })), '/#account=signed-in');
  // メールアドレスの登録を外しても残り、残した方法で入るときに聞く。アカウントを消すと、鍵もリカバリーコードも残さない
  const left = () => lost.env.DB.db.prepare("SELECT COUNT(*) AS n FROM sync_items WHERE app = 'totp'").get().n;
  lost.env.TOTP_KEY = TOTP.TOTP_KEY; assert.equal(await him.finish(await him.start({ intent: 'link', method: 'google', code: codes[1] }), google), 'linked');
  assert.equal(await him.finish(await him.start({ intent: 'unlink', method: 'passkey' }), { ...PWD, auth_time: nowSeconds() }), '/user/code?s=app');
  assert.equal(where(await codeAnswer(him, { code: appCode(secret) })), '/#account=confirm-unlink-passkey'); await him.session(); assert.equal(await him.remove('unlink-passkey'), 'unlinked');
  assert.equal(left(), 9); const after = browser(lost); assert.equal(await after.finish(await after.start(), google), '/user/code?s=app'); assert.equal(where(await codeAnswer(after, { recovery: codes[2] })), '/#account=signed-in');
  await him.session(); assert.equal(await him.finish(await him.start({ intent: 'delete' }), { ...google, auth_time: nowSeconds() }), '/user/code?s=app');
  assert.equal(where(await codeAnswer(him, { code: appCode(secret, 1) })), '/#account=confirm-delete'); await him.session(); assert.equal((await deleteAccount(him)).status, 200); assert.equal(left(), 0);
});

// 登録するとほかの端末がサインアウトされるので、登録したブラウザだけが残る
async function withGoogleApp(ctx, who, claims = google) {
  await who.signIn(claims); assert.equal(await who.finish(await who.start({ intent: 'totp-add' }), { ...claims, auth_time: nowSeconds() }), 'confirm-totp-add'); await who.session();
  const { secret, uri } = await post(who, ''), { codes } = await post(who, '/verify', { code: appCode(secret, -1) });
  return { secret, uri, codes };
}
test('認証アプリ: パスワードが無くても登録でき、登録した人には、Google などでも、初めてのブラウザのときに聞く', async () => {
  const ctx = setup(TOTP), me = browser(ctx), mails = ctx.auth0.mails, asked = async (claims = google) => { const pc = browser(ctx); return [pc, await pc.finish(await pc.start(), claims)]; };
  ctx.auth0.emails['google-oauth2|1'] = 'g@example.com';
  await me.signIn(google); assert.deepEqual(await appOf(me), { on: false, ready: true });
  assert.equal((await asked())[1], 'signed-in'); assert.equal(mails.length, 0); // 登録していない人には、これまでどおり聞かない
  const { secret, uri, codes } = await withGoogleApp(ctx, me); assert.match(uri, /tk\.st:g%40example\.com\?/); assert.deepEqual(mails.map(mail => [mail.to[0], mail.subject]), [['g@example.com', 'tk.st の認証アプリを登録しました']]);
  assert.equal(await me.signIn(google), 'signed-in'); // 登録したブラウザは、初めてではない
  const [pc, to] = await asked(); assert.equal(to, '/user/code?s=app'); assert.equal((await pc.session()).user, null);
  assert.equal(where(await codeAnswer(pc, { send: '1' })), '/user/code?s=app'); assert.equal(mails.length, 1);
  assert.equal(where(await codeAnswer(pc, { code: appCode(secret) })), '/#account=signed-in'); assert.ok((await pc.session()).user);
  assert.equal(await pc.signIn(google), 'signed-in'); // 次からは聞かない
  // アカウントの切り替え。登録した人のアカウントへ、初めて替えるときに聞く。入れるまでは今の人のまま。別の人が同じブラウザで入っても、覚えたまま
  const two = browser(ctx), other = { sub: 'google-oauth2|7', name: 'B' }; await two.signIn(other); const first = (await two.session()).user.ref;
  assert.equal(await two.finish(await two.start(), google), '/user/code?s=app'); assert.equal((await two.session()).user.ref, first);
  assert.equal(where(await codeAnswer(two, { code: appCode(secret, 1) })), '/#account=signed-in'); const second = (await two.session()).user.ref; assert.notEqual(second, first);
  assert.equal(await two.finish(await two.start(), other), 'signed-in'); assert.equal((await two.session()).user.ref, first);
  assert.equal(await two.finish(await two.start(), google), 'signed-in'); assert.equal((await two.session()).user.ref, second);
  const [far] = await asked(); assert.equal(where(await codeAnswer(far, { recovery: codes[0] })), '/#account=signed-in'); assert.match(mails.at(-1).subject, /リカバリーコードでサインイン/); assert.equal(mails.at(-1).to[0], 'g@example.com');
  // まちがいが続いたら、パスワードではなく、その方法のことを知らせる
  const [bad] = await asked(); for (let i = 0; i < 5; i++) await codeAnswer(bad, { code: appCode(secret, 9) });
  assert.match(mails.at(-1).text, /Google で、初めてのブラウザから tk\.st に/); assert.doesNotMatch(mails.at(-1).text, /パスワードを知/);
  // 外せば、また聞かない。アドレスの分からない人（LINE など）は、名前で見分ける
  assert.deepEqual(await post(me, '/remove', { code: codes[1] }), { removed: true }); assert.equal((await asked())[1], 'signed-in');
  const bare = setup(TOTP), nobody = browser(bare); assert.match((await withGoogleApp(bare, nobody)).uri, /tk\.st:Shinya%20T\?/); assert.equal(bare.auth0.mails.length, 0);
  // アプリから始めたときも聞き、済むとアプリへ戻す
  const app = setup({ ...TOTP, APP_SIGN_IN: 'true' }), owner = browser(app), kept = await withGoogleApp(app, owner), phone = browser(app);
  const start = await phone.send('GET', `/user/api/app/start?intent=login&method=google&challenge=${'c'.repeat(43)}`, { site: 'none', headers: { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' } });
  assert.equal(await phone.finish(new URL(start.headers.get('Location')), google), '/user/code?s=app&p=app'); assert.match(where(await codeAnswer(phone, { recovery: kept.codes[0] }, { query: '?p=app' })), /^\/user\/app#account=signed-in&code=/);
});

test('認証アプリ: 覚えるのはコードを入れたブラウザだけで、サインアウトしても忘れず、全端末のサインアウト・外したとき・新しいパスワード・180日で忘れる', async () => {
  const ctx = setup(TOTP), me = browser(ctx), db = ctx.env.DB.db, { secret, codes } = await withApp(ctx, me), to = async (who, claims = PWD) => who.finish(await who.start(), claims), rows = () => db.prepare("SELECT * FROM sync_items WHERE app = 'app-browser'").all(), out = async (who, body) => { await who.session(); return who.send('POST', '/user/api/logout', { body }); };
  assert.equal(rows().length, 1); assert.ok(!JSON.stringify(rows()).includes(me.jar.get('__Host-st_app_known')));
  // コードを入れずに入れたブラウザ（確かめてあるパスキー）は覚えない
  ctx.auth0.methods = [200, [{ type: 'passkey', id: 'old', created_at: '2025-12-01T00:00:00Z' }]]; const by = browser(ctx); assert.equal(await to(by, { ...passkey, [VIA]: 'passkey' }), 'signed-in'); assert.ok(!by.jar.get('__Host-st_app_known')); assert.equal(rows().length, 1); ctx.auth0.methods = [200, []];
  db.exec("DELETE FROM sync_items WHERE app = 'password'");
  const pc = browser(ctx); assert.equal(await to(pc), '/user/code?s=app'); assert.ok(!pc.jar.get('__Host-st_app_known')); assert.equal(where(await codeAnswer(pc, { code: appCode(secret) })), '/#account=signed-in'); assert.equal(rows().length, 2);
  await out(pc, {}); assert.equal(await to(pc), 'signed-in'); await out(pc, { forget: true }); assert.equal(await to(pc), 'signed-in'); // 前の画面が送る forget は読まない
  // ほかの端末をサインアウトすると、この画面のブラウザのほかを忘れる
  await pc.session(); assert.equal((await pc.send('POST', '/user/api/devices/sign-out', { body: { others: true } })).status, 200); assert.equal(rows().length, 1); assert.equal(await to(pc), 'signed-in'); assert.equal(await to(me), '/user/code?s=app');
  await out(pc, { all: true }); assert.equal(rows().length, 0); assert.equal(await to(pc), '/user/code?s=app'); assert.equal(where(await codeAnswer(pc, { recovery: codes[0] })), '/#account=signed-in');
  // 日付は、入るたびに新しくなる。180日で忘れ、毎日の片付けで消える
  db.prepare("UPDATE sync_items SET updated_at = ? WHERE app = 'app-browser'").run(Date.now() - 179 * 864e5); assert.equal(await to(pc), 'signed-in'); assert.ok(rows()[0].updated_at > Date.now() - 60_000);
  db.prepare("UPDATE sync_items SET updated_at = ? WHERE app = 'app-browser'").run(Date.now() - 181 * 864e5); assert.equal(await to(pc), '/user/code?s=app'); await worker.scheduled({}, ctx.env); assert.equal(rows().length, 0);
  assert.equal(where(await codeAnswer(pc, { recovery: codes[1] })), '/#account=signed-in'); assert.equal(await to(pc), 'signed-in');
  // 新しいパスワード
  await new Promise(done => setTimeout(done, 5)); ctx.auth0.changed = new Date().toISOString(); await new Promise(done => setTimeout(done, 5)); assert.equal(await to(pc), '/user/code?s=app'); assert.equal(rows().length, 0); assert.equal(where(await codeAnswer(pc, { recovery: codes[2] })), '/#account=signed-in'); assert.equal(await to(pc), 'signed-in');
  // 外すと忘れ、メールのコードを毎回聞く
  await pc.session(); assert.deepEqual(await post(pc, '/remove', { code: codes[3] }), { removed: true }); assert.equal(rows().length, 0); assert.equal(await signInByMail(ctx, pc, PWD), 'signed-in'); assert.equal(await to(pc), '/user/code?s=sent');
  // 途中でパスキーを作ってパスワードの入口が閉じても、このブラウザは覚えておく
  { const ctx = setup({ ...TOTP, PASSWORD_GUARD: 'true' }), me = browser(ctx), { codes } = await withApp(ctx, me), pc = browser(ctx); const url = await pc.start(); ctx.auth0.methods[1].push({ type: 'passkey', id: 'new', created_at: new Date().toISOString() });
    assert.equal(await pc.finish(url, PWD), '/user/code?s=app'); assert.equal(where(await codeAnswer(pc, { recovery: codes[0] })), '/#account=signed-in-shut'); assert.equal(ctx.env.DB.db.prepare("SELECT COUNT(*) AS n FROM sync_items WHERE app = 'app-browser'").get().n, 1); assert.ok(pc.jar.get('__Host-st_app_known')); }
});

// パスキーを失くした人。パスキーで登録すると、リカバリーコードが1つ出る。あとでパスワードを決めて入ろうとする
const RESCUE = { ...TOTP, PASSWORD_GUARD: 'true' }, KEYED = { ...passkey, [VIA]: 'passkey' };
const OLDKEY = (id = 'passkey|a') => KEY(id, Date.parse('2025-06-01T00:00:00Z')), NEWKEY = (id = 'passkey|new') => KEY(id, Date.now() + 1000); // 確かめたものとして扱うものと、いまの1回で作ったもの
const makeCodes = async who => { const response = await who.send('POST', '/user/api/codes', { body: {} }), data = await response.json(); return response.ok ? data.codes : response.status + ' ' + data.error; };
const proveCodes = async (who, claims = KEYED) => { const result = await who.finish(await who.start({ intent: 'codes' }), { ...claims, auth_time: nowSeconds() }); await who.session(); return result; };
// リカバリーコードが渡らなかった人（前からパスワードの入口だけを試す）
function noCodes(ctx) { ctx.env.DB.db.exec("CREATE TRIGGER no_codes BEFORE INSERT ON sync_items WHEN NEW.app = 'totp' AND NEW.id LIKE 'code:%' BEGIN SELECT RAISE(IGNORE); END"); }
const codeRows = ctx => ctx.env.DB.db.prepare("SELECT COUNT(*) AS n FROM sync_items WHERE app = 'totp' AND id LIKE 'code:%'").get().n;
const gateIn = ctx => ctx.env.DB.db.prepare("SELECT body FROM sync_items WHERE id = 'gate'").get()?.body;
const shutAgain = ctx => ctx.env.DB.db.exec("UPDATE sync_items SET body = 'shut' WHERE id = 'gate'");
const blocked = async ctx => { const pc = browser(ctx); assert.equal(await pc.finish(await pc.start(), PWD), '/user/code?s=rescue'); return pc; };
const pause = () => new Promise(done => setTimeout(done, 5));
// パスキーで登録し、渡された1つを返す
async function withCode(ctx, who) {
  ctx.auth0.methods = [200, [NEWKEY('passkey|a')]]; assert.equal(await who.signIn(KEYED), 'created'); assert.ok(who.saved); assert.equal(codeRows(ctx), 1);
  ctx.auth0.methods[1][0].created_at = '2025-06-01T00:00:00.000Z'; return who.saved;
}

// 試用終了時の障害を手元だけで再現する。passkey は via のない同じ利用者、KEYED と PWD は Action 復旧後の応答。
test('Auth0 試用終了: via 欠落と送信拒否、復旧後のパスワード制限と既存コード', async () => {
  const ctx = setup(RESCUE), original = await withCode(ctx, browser(ctx));
  assert.equal(gateIn(ctx), 'shut');
  ctx.auth0.mailStatus = 403;
  const pc = browser(ctx);
  assert.equal(await pc.signIn(passkey), '/user/code?s=unsent');
  assert.equal((await pc.session()).user, null);
  assert.equal(ctx.env.PASSWORD_GUARD, 'true');
  // メールだけ復旧すると、方法不明のままでは「オフ」でもメール確認で入れる。
  ctx.auth0.mailStatus = 0;
  assert.equal(await signInByMail(ctx, browser(ctx), passkey), 'signed-in');
  assert.equal(gateIn(ctx), 'shut');
  ctx.auth0.mailStatus = 403;
  assert.equal(await browser(ctx).signIn(KEYED), 'signed-in');
  const rescue = await blocked(ctx);
  assert.equal(where(await codeAnswer(rescue, { recovery: original })), '/#account=signed-in-rescued');
  assert.ok(rescue.saved && rescue.saved !== original);
});

test('Auth0 試用終了: 緊急設定でもメール確認は残り、設定復帰後に発行・再作成と復旧ができる', async () => {
  const ctx = setup({ ...RESCUE, PASSWORD_GUARD: 'false' }), me = browser(ctx);
  ctx.auth0.methods = [200, [OLDKEY()]];
  assert.equal(await me.signIn(KEYED), 'created');
  assert.equal(codeRows(ctx), 0);
  assert.equal((await me.start({ intent: 'codes' })).status, 503);
  assert.equal(await makeCodes(me), '503 login_disabled');
  assert.equal(await signInByMail(ctx, browser(ctx), PWD), 'signed-in');
  ctx.env.PASSWORD_GUARD = 'true';
  assert.equal(await me.signIn(KEYED), 'signed-in-shut');
  assert.ok(me.saved);
  assert.equal(await proveCodes(me), 'confirm-codes');
  const [next] = await makeCodes(me);
  assert.ok(next && next !== me.saved);
  ctx.env.PASSWORD_GUARD = 'false';
  assert.equal(await signInByMail(ctx, browser(ctx), PWD), 'signed-in');
  assert.equal(codeRows(ctx), 1);
  ctx.env.PASSWORD_GUARD = 'true';
  const rescue = await blocked(ctx);
  assert.equal(where(await codeAnswer(rescue, { recovery: me.saved })), '/user/code?s=badrecovery&r=1');
  assert.equal(where(await codeAnswer(rescue, { recovery: next })), '/#account=signed-in-rescued');
});

test('Auth0 試用終了: via とメールが止まっても、認証アプリとそのリカバリーコードを使える', async () => {
  const ctx = setup(RESCUE), me = browser(ctx);
  const { secret, codes } = await withApp(ctx, me);
  ctx.auth0.methods = [200, [PASSWORD, OLDKEY()]];
  await me.signIn(KEYED);
  assert.equal(gateIn(ctx), 'shut');
  ctx.auth0.mailStatus = 403;
  const pc = browser(ctx);
  assert.equal(await pc.signIn(passkey), '/user/code?s=app');
  assert.equal((await pc.session()).user, null);
  assert.equal(where(await codeAnswer(pc, { code: appCode(secret) })), '/#account=signed-in');
  ctx.env.PASSWORD_GUARD = 'false';
  const other = await stuck(ctx);
  assert.equal(where(await codeAnswer(other, { recovery: codes[0] })), '/#account=signed-in');
  ctx.env.PASSWORD_GUARD = 'true';
  ctx.auth0.mailStatus = 0;
  assert.equal(await browser(ctx).signIn(KEYED), 'signed-in');
  const rescue = await blocked(ctx);
  assert.equal(where(await codeAnswer(rescue, { recovery: codes[1] })), '/#account=signed-in-rescued');
  assert.equal(codeRows(ctx), 8);
});

test('本人確認の途中で作ったか使ったパスキーは、確かめたことにせず、次に入るときにコードを聞く', async () => {
  const ok = ctx => ctx.env.DB.db.prepare("SELECT id FROM sync_items WHERE app = 'passkey-ok'").all().map(row => row.id), fresh = claims => ({ ...claims, auth_time: nowSeconds() });
  const far = async ctx => { await pause(); const who = browser(ctx, '203.0.113.9'); return who.finish(await who.start(), KEYED); };
  // パスワードがオフの人の、開いたままの画面で、パスワードで入ってパスキーを作る。操作は断られ、パスキーは未確認のまま、本人には知らせる
  for (const [intent, result] of [['email', 'password-off'], ['codes', 'password-off'], ['add', 'password-off'], ['passkey', 'passkey-done']]) {
    const ctx = setup(RESCUE), me = browser(ctx); await withCode(ctx, me);
    const url = await me.start({ intent, ...intent === 'add' && { method: 'google' } }); ctx.auth0.methods[1].push(NEWKEY('passkey|bad'));
    assert.equal(gateIn(ctx), 'shut'); assert.equal(await me.finish(url, fresh(PWD)), result, intent); assert.ok(!ok(ctx).includes('passkey|bad'), intent);
    assert.match(ctx.auth0.mails.at(-1).subject, /パスキーが追加/); assert.equal(await far(ctx), '/user/code?s=sent', intent);
  }
  // 認証アプリを登録した人は、パスキーがまだ無くても、作ったパスキーでアプリのコードを抜けられず、本人確認でも認証アプリのコードが要る
  const app = setup(RESCUE), her = browser(app); app.auth0.methods = [200, [PASSWORD]]; const { secret } = await withApp(app, her); await her.session();
  const url = await her.start({ intent: 'email' }); app.auth0.methods[1].push(NEWKEY('passkey|bad'));
  assert.equal(await her.finish(url, fresh(PWD)), '/user/code?s=app'); assert.deepEqual(ok(app), []);
  assert.equal(where(await codeAnswer(her, { code: appCode(secret) })), '/#account=confirm-email'); assert.deepEqual(ok(app), []); assert.equal(await far(app), '/user/code?s=app');
  // 前に作られた未確認のパスキーを使っても、確かめたことにしない
  for (const intent of ['email', 'passkey']) {
    const ctx = setup(RESCUE), me = browser(ctx); await withCode(ctx, me); const start = await me.start({ intent });
    ctx.auth0.methods[1].push({ ...KEY('passkey|bad', Date.now() - 60000), last_auth_at: new Date(Date.now() + 500).toISOString() });
    assert.equal(await me.finish(start, fresh(KEYED)), '/user/code?s=sent', intent); assert.ok(!ok(ctx).includes('passkey|bad'), intent); assert.equal(await far(ctx), '/user/code?s=sent', intent);
  }
  // パスワードの人が「パスキーを追加」で作ったものは、メールのコードを入れて初めて確かめたことにする
  const own = setup(RESCUE), him = browser(own); own.auth0.methods = [200, [PASSWORD]]; await him.signIn(PWD);
  const add = await him.start({ intent: 'passkey' }); own.auth0.methods[1].push(NEWKEY('passkey|mine'));
  assert.equal(await him.finish(add, PWD), '/user/code?s=sent'); assert.deepEqual(ok(own), []);
  assert.equal(where(await codeAnswer(him, { code: /\n(\d{6})\n/.exec(own.auth0.mails.at(-1).text)[1] })), '/#account=passkey-done-shut');
  assert.deepEqual(ok(own), ['passkey|mine']); assert.equal(await far(own), 'signed-in');
});

test('本人確認: 未確認のパスキーが残っている間は、サインインと同じコードを入れるまで、どの操作にも進めない', async () => {
  const fresh = claims => ({ ...claims, auth_time: nowSeconds() }), mailed = ctx => /\n(\d{6})\n/.exec(ctx.auth0.mails.at(-1).text)[1], proved = ctx => ctx.env.DB.db.prepare('SELECT COUNT(*) AS n FROM login_transactions WHERE used = 2').get().n;
  const bad = () => ({ ...KEY('passkey|bad', Date.now() - 60000), last_auth_at: new Date(Date.now() + 500).toISOString() }), call = async (who, path, body = {}) => (await who.send('POST', '/user/api/' + path, { body })).status;
  const view = async (who, query = '') => (await who.send('GET', '/user/code?l=ja' + query)).text();
  const ready = async (extra = {}) => { const ctx = setup({ ...RESCUE, ...extra }), me = browser(ctx); await withCode(ctx, me); return { ctx, me }; };
  const ask = async (ctx, me, body, claims = KEYED) => { const url = await me.start({ page: 'account', ...body }); if (!ctx.auth0.methods[1].some(row => row.id === 'passkey|bad')) ctx.auth0.methods[1].push(bad()); return (await me.finish(url, fresh(claims))).replace(ORIGIN + '/account/#account=', ''); };
  const LAST = { delete: who => call(who, 'delete'), unlink: who => call(who, 'remove', { what: 'unlink-google' }), 'passkey-remove': who => call(who, 'remove', { what: 'passkey-remove' }), email: who => call(who, 'email', { email: 'new@example.com' }),
    'password-open': who => call(who, 'password', { open: true }), 'totp-add': who => call(who, 'totp'), codes: who => call(who, 'codes'), add: who => call(who, 'login', { intent: 'link', method: 'google' }) };
  for (const [intent, last] of Object.entries(LAST)) {
    const { ctx, me } = await ready(), method = ['unlink', 'add'].includes(intent) ? { method: 'google' } : {};
    if (intent === 'unlink') { assert.equal(await me.finish(await me.start({ intent: 'link', method: 'google' }), google), 'linked'); await me.session(); }
    if (intent === 'add') ctx.env.DB.db.exec('UPDATE users SET created_at = 1; UPDATE identities SET created_at = 1'); // 作ったばかりの人は、足すときの本人確認が要らない
    assert.equal(await ask(ctx, me, { intent, ...method }), '/user/code?s=sent&p=account', intent); assert.match(ctx.auth0.mails.at(-1).subject, /本人確認のコード/); assert.doesNotMatch(ctx.auth0.mails.at(-1).text, /サインインしようと/);
    assert.equal(proved(ctx), 0, intent); assert.equal(await last(me), 403, intent); // コードの前に、最後の操作だけを送っても進めない
    assert.equal(where(await codeAnswer(me, { code: mailed(ctx) === '000000' ? '000001' : '000000' })), '/user/code?s=wrong&p=account'); assert.equal(proved(ctx), 0, intent);
    const seat = me.jar.get('__Host-st_session'), code = mailed(ctx);
    assert.equal(where(await codeAnswer(me, { code })), '/account/#account=confirm-' + intent + (method.method ? '-google' : ''), intent); assert.equal(me.jar.get('__Host-st_session'), seat); // 新しくはサインインさせない
    assert.equal(where(await codeAnswer(me, { code })), '/user/code?s=expired', intent); await me.session(); assert.equal(await last(me), 200, intent);
  }
  // コードを入れたら、使ったパスキーは確かめたことになり、次からは聞かない
  const { ctx, me } = await ready(); assert.equal(await ask(ctx, me, { intent: 'email' }), '/user/code?s=sent&p=account');
  const html = await view(me, '&p=account'); assert.match(html, /未確認のパスキーがあるので/); assert.match(html, />やめる</); assert.doesNotMatch(html, /サインイン/);
  await codeAnswer(me, { code: mailed(ctx) }); await pause(); assert.equal(await ask(ctx, me, { intent: 'email' }), 'confirm-email'); assert.match(await view(me, '&p=account'), /始めからやり直して/);
  // 確かめたパスキーだけの人、Google で確かめた人、この仕組みを動かしていないときは、これまでどおり
  const calm = await ready(); assert.equal(await calm.me.finish(await calm.me.start({ intent: 'email' }), fresh(KEYED)), 'confirm-email');
  const both = await ready(); await both.me.finish(await both.me.start({ intent: 'link', method: 'google' }), google); await both.me.session(); both.ctx.env.DB.db.exec("UPDATE identities SET created_at = 1 WHERE method = 'google'"); assert.equal(await ask(both.ctx, both.me, { intent: 'email' }, google), 'confirm-email');
  const off = await ready(); off.ctx.env.PASSWORD_CODE = ''; assert.equal(await ask(off.ctx, off.me, { intent: 'email' }), 'confirm-email');
  // 一覧を聞けないとき、メールを送れないときは、通さない
  const deaf = await ready(); deaf.ctx.auth0.methods[0] = 500; assert.equal(await ask(deaf.ctx, deaf.me, { intent: 'delete' }), '/user/code?s=sent&p=account'); assert.equal(proved(deaf.ctx), 0);
  assert.doesNotMatch(await view(deaf.me, '&p=account'), /未確認/); assert.equal(where(await codeAnswer(deaf.me, { code: mailed(deaf.ctx) })), '/account/#account=confirm-delete');
  const mute = await ready(); mute.ctx.auth0.mailStatus = 500; assert.equal(await ask(mute.ctx, mute.me, { intent: 'delete' }), '/user/code?s=unsent&p=account'); assert.equal(await call(mute.me, 'delete'), 403);
  // コードを待つ間にサインアウトしたか、別の人に替わったら、合っていても通さない
  for (const leave of [who => call(who, 'logout'), who => who.signIn(google)]) {
    const { ctx, me } = await ready(); await ask(ctx, me, { intent: 'delete' }); const code = mailed(ctx), kept = me.jar.get('__Host-st_signin'); await leave(me); me.jar.set('__Host-st_signin', kept);
    assert.equal(where(await codeAnswer(me, { code })), '/user/code?s=expired&p=account'); assert.equal(proved(ctx), 0);
  }
  // 認証アプリの人には、コードを入れたことのあるブラウザでも、メールではなくアプリのコードを聞く。リカバリーコードでもよい
  const app = setup(RESCUE), her = browser(app); app.auth0.methods = [200, [PASSWORD]]; const { secret, codes } = await withApp(app, her); await her.session();
  assert.equal(await ask(app, her, { intent: 'email' }), '/user/code?s=app&p=account'); assert.doesNotMatch(await view(her, '&p=account'), /初めてのブラウザ|サインイン/); assert.equal(await call(her, 'email', { email: 'new@example.com' }), 403);
  const mails = app.auth0.mails.length; assert.equal(where(await codeAnswer(her, { code: appCode(secret) })), '/account/#account=confirm-email'); assert.equal(app.auth0.mails.length, mails);
  app.env.DB.db.exec("DELETE FROM sync_items WHERE app = 'passkey-ok'"); assert.equal(await ask(app, her, { intent: 'email' }), '/user/code?s=app&p=account');
  assert.equal(where(await codeAnswer(her, { recovery: codes[0] }, { query: '?p=account' })), '/account/#account=confirm-email'); assert.match(app.auth0.mails.at(-1).subject, /リカバリーコードが使われました/); assert.match(app.auth0.mails.at(-1).text, /本人確認のために[^]*残りは9個/);
  app.env.DB.db.exec("DELETE FROM sync_items WHERE app = 'passkey-ok'"); await ask(app, her, { intent: 'email' }); for (let at = 0; at < 5; at++) await codeAnswer(her, { code: '1' });
  assert.match(app.auth0.mails.at(-1).subject, /本人確認のコードが続けて/); assert.equal(where(await codeAnswer(her, { code: appCode(secret, 1) })), '/user/code?s=spent&p=account'); assert.match(await view(her, '&p=account&s=spent'), /始めからやり直して/);
});

test('パスキーのリカバリーコード: パスキーを作って戻ったところで1つだけ見せ、2つ目のパスキーでは替えない', async () => {
  const ctx = setup(RESCUE), me = browser(ctx), code = await withCode(ctx, me); assert.match(code, /^[a-z2-7]{4}(-[a-z2-7]{4}){3}$/);
  assert.match(me.page, /続ける|Continue/); assert.doesNotMatch(me.page, /<script[^>]+src=|https?:\/\/(?!tk\.st)/); assert.ok((await me.session()).user);
  assert.doesNotMatch(JSON.stringify(ctx.env.DB.db.prepare('SELECT * FROM sync_items').all()), new RegExp(code.replaceAll('-', ''))); // hash だけを残す
  const again = await me.send('GET', '/user/recovery', { headers: { 'Accept-Language': 'ja' } }), text = await again.text(); assert.equal(again.status, 200); assert.match(text, /もう<wbr>表示できません/); assert.doesNotMatch(text, /<output/);
  // 入り直しても、もう1つパスキーを足しても、出さない
  me.saved = ''; assert.equal(await me.signIn(KEYED), 'signed-in'); ctx.auth0.methods[1].push(NEWKEY()); assert.match(await me.finish(await me.start({ intent: 'passkey' }), PWD), /^passkey-done/); assert.equal(me.saved, ''); assert.equal(codeRows(ctx), 1);
  // パスワードの人が、入ったあとにパスキーを足したときと、サインインの途中で作ったとき
  const old = setup(RESCUE), her = browser(old); old.auth0.methods = [200, [PASSWORD]]; await her.signIn(PWD); assert.equal(her.saved, undefined);
  const start = await her.start({ intent: 'passkey' }); old.auth0.methods[1].push(NEWKEY()); assert.equal(await her.finish(start, PWD), '/user/code?s=sent'); assert.equal(her.saved, undefined); assert.equal(codeRows(old), 0);
  assert.equal(where(await codeAnswer(her, { code: /\n(\d{6})\n/.exec(old.auth0.mails.at(-1).text)[1] })), '/#account=passkey-done-shut'); assert.ok(her.saved);
  const mid = setup(RESCUE), him = browser(mid); mid.auth0.methods = [200, [PASSWORD]]; await him.signIn(PWD); mid.auth0.mails.length = 0;
  const pc = browser(mid), url = await pc.start(); mid.auth0.methods[1].push(NEWKEY()); assert.equal(await pc.finish(url, PWD), '/user/code?s=sent'); assert.equal(codeRows(mid), 0); // メールのコードが合うまでは渡さない
  const answered = await codeAnswer(pc, { code: /\n(\d{6})\n/.exec(mid.auth0.mails.find(mail => /サインインのコード/.test(mail.subject)).text)[1] }); assert.equal(where(answered), '/#account=signed-in-shut'); assert.ok(pc.saved);
  // Google の人が、メールアドレスとパスキーを足したとき
  const g = setup(RESCUE), it = browser(g); await it.signIn(google); assert.equal(it.saved, undefined); const link = await it.start({ intent: 'link', method: 'passkey' }); g.auth0.methods = [200, [NEWKEY()]]; assert.match(await it.finish(link, KEYED), /^linked/); assert.ok(it.saved);
  // 最後のパスキーを外すと、自動で渡したコードも消え、次に作ると新しいものを渡す
  g.auth0.methods = [200, [OLDKEY('passkey|new')]]; await it.session(); g.env.DB.db.exec('UPDATE identities SET created_at = created_at - 1000000000'); assert.equal(codeRows(g), 1); const first = it.saved;
  assert.equal(await it.through(await it.start({ intent: 'passkey-remove' }), { ...KEYED, auth_time: nowSeconds() }), 'passkey-removed'); assert.equal(codeRows(g), 0); assert.equal(it.codes, undefined);
  const more = await it.start({ intent: 'passkey' }); g.auth0.methods[1].push(NEWKEY('passkey|2')); assert.equal(await it.finish(more, KEYED), '/user/code?s=sent'); assert.equal(codeRows(g), 0);
  assert.match(where(await codeAnswer(it, { code: /\n(\d{6})\n/.exec(g.auth0.mails.at(-1).text)[1] })), /^\/#account=passkey-done/); assert.ok(it.saved !== first); assert.equal(codeRows(g), 1);
  // 2つ持っていてもコードは1つ。片方を外すと、どちらを外しても替わり、新しいものを返事で渡す
  g.auth0.methods = [200, [OLDKEY('passkey|2'), OLDKEY('passkey|3'), OLDKEY('passkey|4')]]; g.env.DB.db.exec('UPDATE identities SET created_at = created_at - 1000000000');
  const drop = async id => { await it.finish(await it.start({ intent: 'passkey-remove', passkey: id }), { ...KEYED, auth_time: nowSeconds() }); return it.remove('passkey-remove-' + id); }, hash = () => g.env.DB.db.prepare("SELECT id FROM sync_items WHERE id LIKE 'code:%'").all().map(row => row.id).join();
  for (const id of ['passkey|3', 'passkey|2']) { const before = hash(); assert.equal(await drop(id), 'passkey-removed'); assert.equal(codeRows(g), 1); assert.notEqual(hash(), before); assert.equal(it.codes.length, 1); g.auth0.methods = [200, g.auth0.methods[1].filter(key => key.id !== id)]; }
  assert.match(g.auth0.mails.findLast(mail => /パスキーが外され/.test(mail.subject)).text, /前のリカバリーコードは、もう使えません。代わりの新しいコード/);
  // 消えたのに返事が届かなくても、前のコードは使えない。足したばかりの方法で確かめた人には、いまは渡さない
  g.auth0.methods[1].push(OLDKEY('passkey|5')); const kept = hash(); g.auth0.passkeyStatus = 99; assert.equal(await drop('passkey|4'), 'passkey-kept'); g.auth0.passkeyStatus = 0; assert.equal(it.codes.length, 1); assert.equal(codeRows(g), 1); assert.notEqual(hash(), kept);
  // 返事が失敗でも、代わりを渡す。やり直しで一覧にもう無いとき、全部を外す途中で止まったときも同じ
  g.env.DB.db.exec('DELETE FROM counters'); g.auth0.passkeyStatus = 502; const was = hash(); assert.equal(await drop('passkey|4'), 'passkey-kept'); assert.equal(it.codes.length, 1); assert.notEqual(hash(), was); assert.match(g.auth0.mails.at(-1).subject, /リカバリーコードを作り直しました/);
  await it.finish(await it.start({ intent: 'passkey-remove' }), { ...KEYED, auth_time: nowSeconds() }); assert.equal(await it.remove('passkey-remove'), 'passkey-kept'); assert.equal(it.codes.length, 1); g.auth0.passkeyStatus = 0;
  // 消している間に、外す端末でコードを受け取られても、残さない
  const slip = globalThis.fetch; globalThis.fetch = async (url, init) => { if (init?.method === 'DELETE') { g.env.DB.db.exec("INSERT OR IGNORE INTO sync_items (user_id, app, id, rev, body, size, updated_at) SELECT id, 'totp', 'code:slip', 2, '1', 1, 1 FROM users"); } return slip(url, init); };
  g.auth0.passkeyStatus = 502; assert.equal(await drop('passkey|4'), 'passkey-kept'); globalThis.fetch = slip; g.auth0.passkeyStatus = 0; assert.equal(it.codes.length, 1); assert.equal(codeRows(g), 1); assert.ok(!hash().includes('slip'));
  // ただ1つのパスキーで、返事が届かず外れたか分からないときも、コードが消えたことは伝える
  const all = g.auth0.methods; g.auth0.methods = [200, all[1].filter(key => key.id === 'passkey|4')]; g.auth0.passkeyStatus = 99; assert.equal(await drop('passkey|4'), 'passkey-kept'); assert.deepEqual(it.codes, []); assert.equal(codeRows(g), 0); g.auth0.passkeyStatus = 0; g.auth0.methods = all; g.env.DB.db.exec("INSERT INTO sync_items (user_id, app, id, rev, body, size, updated_at) SELECT id, 'totp', 'code:old', 2, '1', 1, 1 FROM users");
  g.env.DB.db.exec(`UPDATE identities SET created_at = ${Date.now() - 1000} WHERE method = 'passkey'; UPDATE identities SET created_at = 1 WHERE method = 'google'`); assert.equal(await drop('passkey|4'), 'passkey-removed'); assert.deepEqual(it.codes, []); assert.equal(codeRows(g), 0);
});

test('パスキーのリカバリーコード: 前からパスキーがある人には次にパスキーで入ったときに渡し、認証アプリを外した人には代わりの1つを渡す', async () => {
  const ctx = setup({ ...RESCUE, APP_SIGN_IN: 'true' }), me = browser(ctx); ctx.auth0.methods = [200, [PASSWORD, OLDKEY()]]; noCodes(ctx); await me.signIn(KEYED); assert.equal(me.saved, undefined); ctx.env.DB.db.exec('DROP TRIGGER no_codes');
  assert.equal(await me.signIn(KEYED), 'signed-in'); assert.ok(me.saved); assert.equal(codeRows(ctx), 1); me.saved = ''; await me.signIn(KEYED); assert.equal(me.saved, '');
  // パスワードや Google で入った人には、出さない
  const g = setup(RESCUE), it = browser(g); await it.signIn(google); g.auth0.methods = [200, [OLDKEY()]]; await it.signIn(google); assert.equal(it.saved, undefined);
  // 確かめていないパスキーでは、メールのコードが合うまで渡さない
  const shy = setup(RESCUE), she = browser(shy); shy.auth0.methods = [200, [PASSWORD]]; await she.signIn(PWD); shy.auth0.methods[1].push(NEWKEY('passkey|z')); shy.auth0.mails.length = 0; const tab = browser(shy); assert.equal(await tab.finish(await tab.start(), KEYED), '/user/code?s=sent'); assert.equal(codeRows(shy), 0);
  // 認証アプリを外すと、パスキーがある人だけに1つ
  for (const keyed of [true, false]) {
    const app = setup(RESCUE), who = browser(app); app.auth0.methods = [200, [PASSWORD]]; const { secret } = await withApp(app, who); if (keyed) app.auth0.methods[1].push(OLDKEY()); assert.equal(codeRows(app), 10);
    const { removed, codes } = await post(who, '/remove', { code: appCode(secret, 1) }); assert.equal(removed, true); assert.equal(codes?.length, keyed ? 1 : undefined); assert.equal(codeRows(app), keyed ? 1 : 0);
  }
  // 認証アプリの10個は、パスキーを外しても残り、使えないとも知らせない
  const ten = setup(RESCUE), her = browser(ten); ten.auth0.methods = [200, [PASSWORD]]; await withApp(ten, her); ten.auth0.methods[1].push(OLDKEY('passkey|a'), OLDKEY('passkey|b')); await her.session();
  assert.equal(await her.finish(await her.start({ intent: 'passkey-remove', passkey: 'passkey|a' }), { ...KEYED, auth_time: nowSeconds() }), 'confirm-passkey-remove'); assert.equal(await her.remove('passkey-remove-passkey|a'), 'passkey-removed'); assert.equal(her.codes, undefined); assert.equal(codeRows(ten), 10);
  assert.doesNotMatch(ten.auth0.mails.findLast(mail => /パスキーが外され/.test(mail.subject)).text, /リカバリーコード|ecovery code/);
});

test('パスキーのリカバリーコード: 回線を変えても、アカウント全体で連続100回まちがえたら止めて知らせ、合えば数え直す', async () => {
  const ctx = setup(RESCUE), me = browser(ctx), code = await withCode(ctx, me), db = ctx.env.DB.db, at = () => Number(db.prepare("SELECT body FROM sync_items WHERE id LIKE 'code:%'").get()?.body);
  const wrong = async () => { const pc = await blocked(ctx); assert.equal(where(await codeAnswer(pc, { recovery: 'aaaa-aaaa-aaaa-aaaa' })), '/user/code?s=badrecovery&r=1'); return pc; };
  await wrong(); assert.equal(at(), 2); db.exec("UPDATE sync_items SET body = '100' WHERE id LIKE 'code:%'"); // 99回まちがえたところ
  const pc = await blocked(ctx); assert.equal(where(await codeAnswer(pc, { recovery: code })), '/#account=signed-in-rescued'); assert.equal(at(), 1); // 合えば、新しいコードは 1 から
  shutAgain(ctx); db.exec("UPDATE sync_items SET body = '100' WHERE id LIKE 'code:%'"); ctx.auth0.mails.length = 0; ctx.env.DB.db.exec("INSERT OR REPLACE INTO counters (key, day, count) VALUES ('notice-all', date('now'), 15)"); { const pc = await blocked(ctx); assert.equal(where(await codeAnswer(pc, { recovery: 'aaaa-aaaa-aaaa-aaaa' })), '/user/code?s=blocked&r=1'); } assert.equal(codeRows(ctx), 0); assert.equal(ctx.auth0.mails.length, 1); assert.doesNotMatch(ctx.auth0.mails.at(-1).text, /何もしなくて/); assert.match(ctx.auth0.mails.at(-1).subject, /リカバリーコードを止めました/);
  shutAgain(ctx); assert.equal(await browser(ctx).signIn(PWD), 'password-off'); me.saved = ''; await me.signIn(KEYED); assert.ok(me.saved); assert.equal(at(), 1); // パスキーで入ると、新しいものが渡る
  // 5回目のまちがいで止まっても、止めたことを画面に出す。専用の枠が一杯でも、ほかの枠で知らせる
  shutAgain(ctx); db.exec("UPDATE sync_items SET body = '96' WHERE id LIKE 'code:%'"); db.exec('DELETE FROM counters'); db.exec("INSERT INTO counters (key, day, count) VALUES ('notice-blocked', date('now'), 5)"); ctx.auth0.mails.length = 0;
  const last = await blocked(ctx); let end; for (let i = 0; i < 5; i++) end = where(await codeAnswer(last, { recovery: 'aaaa-aaaa-aaaa-aaaa' })); assert.equal(end, '/user/code?s=blocked&r=1'); assert.equal(codeRows(ctx), 0); assert.match(ctx.auth0.mails[0].subject, /リカバリーコードを止めました/);
  assert.match(await (await last.send('GET', end, { headers: { 'Accept-Language': 'ja' } })).text(), /リカバリーコードを止めました/);
});

test('パスキーのリカバリーコード: 作れなくてもサインインは済み、Android アプリへの合図は保存する間も使える', async () => {
  const ctx = setup(RESCUE), me = browser(ctx), prepare = ctx.env.DB.prepare; ctx.auth0.methods = [200, [NEWKEY()]];
  ctx.env.DB.prepare = sql => { if (/'totp', \?2/.test(sql)) throw new Error('down'); return prepare(sql); }; assert.equal(await me.signIn(KEYED), 'created'); ctx.env.DB.prepare = prepare; assert.equal(me.saved, undefined); assert.ok((await me.session()).user);
  // 確かめてから書くまでの間に、別の画面でコードか認証アプリができていたら、使えないコードを見せない
  const race = setup(RESCUE), two = browser(race), run = race.env.DB.batch; race.auth0.methods = [200, [NEWKEY()]];
  race.env.DB.batch = async list => { if (list.length === 1) race.env.DB.db.exec("INSERT OR IGNORE INTO sync_items (user_id, app, id, rev, body, size, updated_at) SELECT id, 'totp', 'code:other', 2, 'auto', 4, 1 FROM users"); return run.call(race.env.DB, list); };
  assert.equal(await two.signIn(KEYED), 'created'); assert.equal(two.saved, undefined); assert.equal(codeRows(race), 1);
  const app = setup({ ...RESCUE, APP_SIGN_IN: 'true' }), phone = browser(app); app.auth0.methods = [200, [NEWKEY()]];
  const start = await phone.send('GET', '/user/api/app/start?' + new URLSearchParams({ intent: 'signup', method: 'passkey', challenge: 'a'.repeat(43), lang: 'en' }), { headers: { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' } });
  assert.match(await phone.finish(new URL(start.headers.get('Location')), KEYED), /\/user\/app#account=created&code=[A-Za-z0-9_-]{43}$/); assert.ok(phone.saved); assert.match(phone.page, /Your recovery code/);
  const left = app.env.DB.db.prepare('SELECT expires_at FROM login_transactions WHERE used = 3').get().expires_at - Date.now(); assert.ok(left > 9 * 60000 && left <= 10 * 60000); assert.match(phone.page, /class="lead limit" role="status"/);
  // 合図を延ばしていても、渡したあとにパスワードが決め直されたら使えない
  const { user_id: id } = app.env.DB.db.prepare('SELECT user_id FROM login_transactions WHERE used = 3').get(), signals = () => app.env.DB.db.prepare('SELECT COUNT(*) AS n FROM login_transactions WHERE used = 3').get().n; assert.ok(id);
  await pause(); app.auth0.changed = new Date(Date.now() - 3600000).toISOString(); app.env.DB.db.exec("DELETE FROM sync_items WHERE id = 'gate'"); await browser(app).signIn(PWD); assert.equal(signals(), 1); // 前からの決め直しでは消さない
  app.auth0.changed = new Date().toISOString(); await pause(); await browser(app).signIn(PWD); assert.equal(signals(), 0);
  // 渡したあとに決め直され、そのあとでアプリが受け取っても、サインインした時刻は渡したときのまま（決め直しで終わらせられる）
  const kept = setup({ ...RESCUE, APP_SIGN_IN: 'true' }), hand = browser(kept), proof = 'v'.repeat(43); kept.auth0.methods = [200, [NEWKEY()]];
  const go = await hand.send('GET', '/user/api/app/start?' + new URLSearchParams({ intent: 'signup', method: 'passkey', challenge: Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(proof))).toString('base64url') }), { headers: { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' } });
  const signal = /&code=(.+)$/.exec(await hand.finish(new URL(go.headers.get('Location')), KEYED))[1], gave = Number(kept.env.DB.db.prepare('SELECT nonce FROM login_transactions WHERE used = 3').get().nonce.slice(7)); await pause();
  assert.equal((await appCall(kept, 'POST', '/user/api/app/token', { body: { code: signal, verifier: proof } })).status, 200); assert.equal(kept.env.DB.db.prepare('SELECT created_at FROM web_sessions').get().created_at, gave);
  // アプリが戻りを受け取る時間が残っていなければ、コードを出さずに戻す
  const slow = setup({ ...RESCUE, APP_SIGN_IN: 'true' }), tab = browser(slow); await tab.signIn(PWD); slow.auth0.methods = [200, [PASSWORD, OLDKEY('passkey|x')]]; slow.auth0.methods = [200, [PASSWORD]];
  const begun = await tab.send('GET', '/user/api/app/start?' + new URLSearchParams({ intent: 'login', method: 'passkey', challenge: 'a'.repeat(43) }), { headers: { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' } }); slow.auth0.methods[1].push(NEWKEY());
  assert.equal(await tab.finish(new URL(begun.headers.get('Location')), PWD), '/user/code?s=sent&p=app'); slow.env.DB.db.exec("UPDATE login_transactions SET verifier = json_set(verifier, '$.started', json_extract(verifier, '$.started') - 720000) WHERE used = 5");
  assert.match(where(await codeAnswer(tab, { code: /\n(\d{6})\n/.exec(slow.auth0.mails.find(mail => /サインインのコード/.test(mail.subject)).text)[1] }, { query: '?p=app' })), /^\/user\/app#account=signed-in&code=/); assert.equal(tab.saved, undefined); assert.equal(codeRows(slow), 0);
});

test('パスキーのリカバリーコード: 前からパスキーがある人は、本人確認のあとに作れ、作り直すと前のものは使えない', async () => {
  const ctx = setup(RESCUE), me = browser(ctx), state = async () => (await (await me.send('GET', '/user/api/passkey')).json()).codes;
  await me.signIn(KEYED); assert.equal(await state(), null); assert.equal(await proveCodes(me), 'confirm-codes'); assert.equal(await makeCodes(me), '409 no_passkey');
  ctx.auth0.methods = [200, [OLDKEY()]]; assert.equal(await state(), 1); assert.ok(me.saved); assert.doesNotMatch(ctx.auth0.mails.map(mail => mail.subject).join(), /リカバリーコード/); // パスキーで入ったときに渡っている
  ctx.env.DB.db.exec("DELETE FROM sync_items WHERE id LIKE 'code:%'"); assert.equal(await state(), 0);
  const codes = await makeCodes(me); assert.equal(codes.length, 1); assert.equal(await state(), 1); assert.match(ctx.auth0.mails.at(-1).subject, /リカバリーコードを作りました/);
  assert.equal(await makeCodes(me), '403 confirm_required'); // 本人確認は1回分
  await me.finish(await me.start({ intent: 'delete' }), { ...KEYED, auth_time: nowSeconds() }); assert.equal(await makeCodes(me), '403 confirm_required');
  assert.equal(await proveCodes(me, PWD), 'password-off'); assert.equal(await makeCodes(me), '403 confirm_required'); // パスワードでは確かめられない
  await proveCodes(me); const next = await makeCodes(me); assert.equal(codeRows(ctx), 1); assert.match(ctx.auth0.mails.at(-1).subject, /作り直しました/);
  const pc = await blocked(ctx); assert.equal(where(await codeAnswer(pc, { recovery: codes[0] })), '/user/code?s=badrecovery&r=1'); assert.equal(where(await codeAnswer(pc, { recovery: next[0] })), '/#account=signed-in-rescued');
  // 足したばかりの方法では作れない。仕組みを動かしていなければ、出さない
  await me.session(); ctx.env.DB.db.exec('UPDATE identities SET created_at = created_at - 1000000'); await me.signIn(KEYED);
  const add = await me.start({ intent: 'add', method: 'google' }); await me.finish(add, { ...KEYED, auth_time: nowSeconds() }); await me.finish(await me.start({ intent: 'link', method: 'google' }), google);
  assert.equal(await proveCodes(me, google), 'too-new-totp');
  const off = setup(CODE), her = browser(off); off.auth0.methods = [200, [NEWKEY()]]; await her.signIn(KEYED); assert.equal(her.saved, undefined); assert.equal((await her.start({ intent: 'codes' })).status, 503); assert.equal((await (await her.send('GET', '/user/api/passkey')).json()).codes, null);
});

test('パスキーのリカバリーコード: パスワードと合わせて入れ、新しい1つに替わり、その画面でだけパスキーを外して作り直せる。パスワードの入口は開かない', async () => {
  const ctx = setup(RESCUE), me = browser(ctx), code = await withCode(ctx, me);
  ctx.auth0.methods[1].push(PASSWORD); await pause(); ctx.auth0.changed = new Date().toISOString(); await pause();
  const pc = await blocked(ctx); assert.equal((await pc.session()).user, null); assert.equal(gateIn(ctx), 'shut');
  assert.ok(ctx.env.DB.db.prepare('SELECT 1 FROM web_sessions').get()); // コードが合うまでは、本人のサインインを終わらせない
  // 先にパスキーをすすめ、「リカバリーコードを使う」を押した人にだけ、コードの欄を出す
  const first = await (await pc.send('GET', '/user/code?s=rescue', { headers: { 'Accept-Language': 'ja' } })).text(); assert.match(first, /<h1>本人確認<\/h1>/); assert.match(first, /name="passkey"[^>]*>パスキーで続ける</); assert.match(first, /href="\/user\/code\?r=1">リカバリーコードを使う</); assert.doesNotMatch(first, /<input|認証アプリ|class="note/);
  const page = await (await pc.send('GET', '/user/code?r=1', { headers: { 'Accept-Language': 'ja' } })).text(); assert.match(page, /パスキーを作ったときに保存したコードを/); assert.match(page, /href="\/user\/code">パスキーを使う</); assert.match(page, /name="recovery"/); assert.doesNotMatch(page, /認証アプリ|name="send"/);
  // 6桁のコードや、送り直しでは進めない
  assert.equal(where(await codeAnswer(pc, { code: '123456' })), '/user/code?s=badrecovery&r=1'); assert.equal(where(await codeAnswer(pc, { send: '1' })), '/user/code?s=app&r=1'); assert.equal(ctx.auth0.mails.filter(mail => /サインインのコード:/.test(mail.subject)).length, 0);
  assert.equal(where(await codeAnswer(pc, { recovery: code.toUpperCase() })), '/#account=signed-in-rescued'); assert.ok((await pc.session()).user); assert.equal((await me.session()).user, null); // 決め直す前からの端末は、ここで終わる
  assert.ok(pc.saved && pc.saved !== code); assert.match(pc.page, /replaces the code|代わりです/); assert.equal(codeRows(ctx), 1);
  // 入口は閉じたまま。ほかの画面では、パスワードを知っていても、コードが要る。この画面でも、パスキーを外すほかには使えず、1時間で終わる
  assert.equal(gateIn(ctx), 'shut'); await blocked(ctx); const saved = pc.saved, side = await blocked(ctx); assert.equal(where(await codeAnswer(side, { recovery: saved })), '/#account=signed-in-rescued'); pc.saved = side.saved;
  const mark = () => ctx.env.DB.db.prepare("SELECT body, updated_at FROM sync_items WHERE id = 'rescue'").get(), fresh = { ...PWD, auth_time: nowSeconds() }, held = mark(), use = (body, at) => ctx.env.DB.db.prepare("UPDATE sync_items SET body = ?, updated_at = ? WHERE id = 'rescue'").run(body, at);
  await pc.session(); assert.equal(await pc.finish(await pc.start({ intent: 'passkey-remove' }), fresh), 'use-code'); // 印は、あとからコードで入った画面に移った
  await side.session(); for (const intent of ['password-open', 'delete', 'codes', 'email']) assert.equal(await side.finish(await side.start({ intent }), { ...fresh, auth_time: nowSeconds() }), 'password-off', intent);
  use(held.body, held.updated_at - 3600001); assert.equal(await side.finish(await side.start({ intent: 'passkey-remove' }), { ...fresh, auth_time: nowSeconds() }), 'use-code'); use(held.body, held.updated_at);
  assert.equal(await side.finish(await side.start({ intent: 'passkey-remove' }), { ...fresh, auth_time: nowSeconds() }), 'confirm-passkey-remove');
  use([...ctx.env.DB.db.prepare('SELECT secret_hash FROM web_sessions').all()].map(row => row.secret_hash).find(hash => hash !== held.body), Date.now()); assert.equal(gateIn(ctx), 'shut'); assert.match(ctx.auth0.mails.find(mail => /パスキーの代わりに/.test(mail.text)).text, /新しいコードを1つ/);
  // 失くしたパスキーを、パスワードで確かめて外す。替わった1つも一緒に消え、次のパスキーで新しいものを渡す
  const next = pc.saved; pc.saved = '';
  assert.equal(await pc.through(await pc.start({ intent: 'passkey-remove' }), { ...PWD, auth_time: nowSeconds() }), 'passkey-removed'); assert.equal(gateIn(ctx), undefined); assert.equal(mark(), undefined); assert.equal(codeRows(ctx), 0);
  const add = await pc.start({ intent: 'passkey' }); ctx.auth0.methods[1].push(NEWKEY()); assert.equal(await pc.finish(add, PWD), '/user/code?s=sent'); assert.equal(pc.saved, '');
  assert.equal(where(await codeAnswer(pc, { code: /\n(\d{6})\n/.exec(ctx.auth0.mails.at(-1).text)[1] })), '/#account=passkey-done-shut'); assert.ok(pc.saved && pc.saved !== next);
  const again = await blocked(ctx); for (const old of [code, next]) assert.equal(where(await codeAnswer(again, { recovery: old })), '/user/code?s=badrecovery&r=1'); assert.equal(where(await codeAnswer(again, { recovery: pc.saved })), '/#account=signed-in-rescued');
});

test('パスキーのリカバリーコード: アプリで入るときは、次のコードを渡せないなら使わせない。入った印は1時間で片付ける', async () => {
  const go = async (ctx, tab) => { const start = await tab.send('GET', '/user/api/app/start?' + new URLSearchParams({ intent: 'login', method: 'passkey', challenge: 'a'.repeat(43) }), { headers: { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' } }); assert.equal(await tab.finish(new URL(start.headers.get('Location')), PWD), '/user/code?s=rescue&p=app'); };
  const ctx = setup({ ...RESCUE, APP_SIGN_IN: 'true' }), me = browser(ctx), code = await withCode(ctx, me), db = ctx.env.DB.db; ctx.auth0.methods[1].push(PASSWORD);
  const slow = browser(ctx); await go(ctx, slow); db.exec("UPDATE login_transactions SET verifier = json_set(verifier, '$.until', json_extract(verifier, '$.until') - 720000) WHERE used = 5");
  assert.equal(where(await codeAnswer(slow, { recovery: code }, { query: '?p=app' })), '/user/code?s=late&p=app'); assert.equal(codeRows(ctx), 1);
  const phone = browser(ctx); await go(ctx, phone); assert.match(where(await codeAnswer(phone, { recovery: code }, { query: '?p=app' })), /^\/user\/app#account=signed-in&code=/); assert.ok(phone.saved); assert.equal(gateIn(ctx), 'shut'); assert.equal(db.prepare("SELECT 1 FROM sync_items WHERE id = 'rescue'").get(), undefined);
  // 渡したコードで、ブラウザから入り直すと外せる
  const pc = await blocked(ctx); assert.equal(where(await codeAnswer(pc, { recovery: phone.saved })), '/#account=signed-in-rescued'); await pc.session(); assert.equal(await pc.finish(await pc.start({ intent: 'passkey-remove' }), { ...PWD, auth_time: nowSeconds() }), 'confirm-passkey-remove');
  const left = () => db.prepare("SELECT 1 FROM sync_items WHERE id = 'rescue'").get(), clean = () => worker.scheduled({ cron: '27 15 * * *' }, ctx.env); await clean(); assert.ok(left()); db.exec("UPDATE sync_items SET updated_at = updated_at - 3600001 WHERE id = 'rescue'"); await clean(); assert.equal(left(), undefined);
  // 認証アプリの10個の最後の1つは、ブラウザで使ってもらう
  const ten = setup({ ...RESCUE, APP_SIGN_IN: 'true' }), her = browser(ten); ten.auth0.methods = [200, [PASSWORD]]; const { codes } = await withApp(ten, her); ten.auth0.methods[1].push(OLDKEY()); await her.signIn(KEYED);
  while (codeRows(ten) > 1) { ten.env.DB.db.exec("DELETE FROM counters"); shutAgain(ten); const tab = await blocked(ten); assert.equal(where(await codeAnswer(tab, { recovery: codes.shift() })), '/#account=signed-in-rescued'); }
  const app = browser(ten); await go(ten, app); assert.equal(where(await codeAnswer(app, { recovery: codes[0] }, { query: '?p=app' })), '/user/code?s=lastcode&p=app&r=1'); assert.equal(codeRows(ten), 1);
  assert.match(await (await app.send('GET', '/user/code?s=lastcode&p=app&r=1&l=ja')).text(), /残りのコードは1つです/);
});

test('パスキーのリカバリーコード: パスキーを忘れていた人は「パスキーで続ける」で入り、コードは減らない。戻れば、コードも入れられる', async () => {
  const ctx = setup({ ...RESCUE, APP_SIGN_IN: 'true' }), me = browser(ctx), code = await withCode(ctx, me); ctx.auth0.methods[1].push(PASSWORD);
  const go = async (who, query = '') => { const response = await codeAnswer(who, { passkey: '1' }, { query }); assert.equal(response.status, 303); return new URL(response.headers.get('Location')); };
  const rows = () => ctx.env.DB.db.prepare('SELECT used, COUNT(*) AS n FROM login_transactions WHERE used IN (0, 5) GROUP BY used ORDER BY used').all().map(row => [row.used, row.n]);
  const pc = await blocked(ctx), shown = await pc.send('GET', '/user/code?s=rescue&l=ja');
  assert.match(shown.headers.get('Content-Security-Policy'), new RegExp(`form-action 'self' https://${ctx.env.AUTH0_DOMAIN.replaceAll('.', '\\.')};`)); // Chrome は、無い先への移動を止める
  const url = await go(pc, '?l=ja'); assert.equal(url.host, ctx.env.AUTH0_DOMAIN); assert.equal(url.pathname, '/authorize'); assert.equal(url.searchParams.get('login_hint'), null); assert.equal(url.searchParams.get('prompt'), 'login'); // メールアドレスを渡すと、Auth0 はパスワードの画面へ飛ばす（2026-12-29 に本物で起きた）
  assert.equal(url.searchParams.get('ui_locales'), 'ja'); assert.equal(url.searchParams.get('connection'), ctx.env.AUTH0_PASSKEY_CONNECTION);
  assert.match(await (await pc.send('GET', '/user/code?r=1')).text(), /name="recovery"/); // Auth0 の画面から戻っても、使える
  assert.equal(await pc.finish(url, KEYED), 'signed-in'); assert.ok((await pc.session()).user); assert.equal(codeRows(ctx), 1); assert.equal(gateIn(ctx), 'shut');
  assert.equal((await pc.send('GET', '/user/code?r=1')).status, 410); // 入ったあとに、前の分は使えない
  // また、パスワードで入ってきたら、前の分は捨てて聞き直す。コードはそのまま使える
  ctx.env.DB.db.exec('DELETE FROM login_transactions'); const tab = await blocked(ctx);
  assert.equal(await tab.finish(await go(tab), PWD), '/user/code?s=rescue'); assert.deepEqual(rows(), [[5, 1]]); assert.equal(where(await codeAnswer(tab, { recovery: code })), '/#account=signed-in-rescued');
  // アプリから始めた人は、パスキーで入っても、アプリへ戻る
  shutAgain(ctx); const phone = browser(ctx), start = await phone.send('GET', '/user/api/app/start?' + new URLSearchParams({ intent: 'login', method: 'passkey', challenge: 'a'.repeat(43) }), { headers: { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' } });
  assert.equal(await phone.finish(new URL(start.headers.get('Location')), PWD), '/user/code?s=rescue&p=app'); const app = await go(phone, '?p=app'); assert.match(app.searchParams.get('state'), /\.app\.a{43}$/); assert.match(await phone.finish(app, KEYED), /signed-in/);
  // 回数を使い切ったら、同じ画面で知らせる
  const last = await blocked(ctx); ctx.env.DB.db.exec("UPDATE counters SET count = 1000 WHERE key LIKE 'login:%'"); assert.equal(where(await codeAnswer(last, { passkey: '1' })), '/user/code?s=limit');
  assert.match(await (await last.send('GET', '/user/code?s=limit&l=ja')).text(), /リカバリーコードを使うか、明日お試しください/); ctx.env.DB.db.exec("UPDATE counters SET count = 0 WHERE key LIKE 'login:%'");
  // よそのサイトからと、サインインを止めている間は、始められない
  assert.doesNotMatch((await codeAnswer(last, { passkey: '1' }, { origin: 'https://evil.example', site: 'cross-site' })).headers.get('Location') || '', /authorize/);
  ctx.env.LOGIN_ENABLED = 'false'; assert.equal(where(await codeAnswer(last, { passkey: '1' })), '/user/code?s=failed'); ctx.env.LOGIN_ENABLED = 'true';
  // コードを入れて途中で失敗しても、コードの欄に戻す
  const db = ctx.env.DB, prepare = db.prepare; db.prepare = sql => { if (/'\$\.tries'\) \+ 1/.test(sql)) throw new Error('D1'); return prepare.call(db, sql); };
  assert.match(await (await last.send('GET', '/user/code?r=1')).text(), /action="\/user\/code\?r=1"/); assert.equal(where(await codeAnswer(last, { recovery: code }, { query: '?r=1' })), '/user/code?s=failed&r=1'); db.prepare = prepare;
  // メールのコードを待つ人には効かない
  const mail = setup(CODE), her = browser(mail); await her.signIn(PWD); const him = browser(mail); assert.equal(await him.finish(await him.start(), PWD), '/user/code?s=sent'); assert.equal(where(await codeAnswer(him, { passkey: '1' })), '/user/code?s=wrong');
});

test('パスキーのリカバリーコード: 「パスキーで続ける」でも、最初に始めたときからの期限は延ばさず、待つ間は戻れる', async () => {
  const ctx = setup({ ...RESCUE, APP_SIGN_IN: 'true' }), me = browser(ctx), code = await withCode(ctx, me); ctx.auth0.methods[1].push(PASSWORD);
  const row = () => ctx.env.DB.db.prepare('SELECT state_hash, verifier, expires_at FROM login_transactions WHERE used = 5').get(), go = async (who, query) => new URL((await codeAnswer(who, { passkey: '1' }, { query })).headers.get('Location'));
  // 待つ時間は、押したところから10分に延びる
  const pc = await blocked(ctx); ctx.env.DB.db.exec('UPDATE login_transactions SET expires_at = expires_at - 400000 WHERE used = 5'); await go(pc); assert.ok(row().expires_at > Date.now() + 590_000);
  // Auth0 が My Account API のトークンを断ってやり直すときも、戻れる印を引き継ぐ
  ctx.env.AUTH0_ACCOUNT_API = 'true'; const url = await go(pc), refused = await pc.send('GET', '/user/api/callback?' + new URLSearchParams({ state: url.searchParams.get('state'), error: 'access_denied' })), again = new URL(refused.headers.get('Location'));
  assert.equal(again.pathname, '/authorize'); assert.equal(again.searchParams.get('login_hint'), null); assert.match(await (await pc.send('GET', '/user/code?r=1')).text(), /name="recovery"/); assert.equal(await pc.finish(again, KEYED), 'signed-in'); ctx.env.AUTH0_ACCOUNT_API = undefined;
  // アプリの14分を過ぎたら、合図を渡さず、期限切れと知らせる
  ctx.env.DB.db.exec('DELETE FROM login_transactions'); const phone = browser(ctx), start = await phone.send('GET', '/user/api/app/start?' + new URLSearchParams({ intent: 'login', method: 'passkey', challenge: 'a'.repeat(43) }), { headers: { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' } });
  assert.equal(await phone.finish(new URL(start.headers.get('Location')), PWD), '/user/code?s=rescue&p=app');
  const app = await go(phone, '?p=app'); assert.equal(ctx.env.DB.db.prepare("UPDATE login_transactions SET method = '1' WHERE used = 0 AND length(method) = 13").run().changes, 1); assert.match(await phone.finish(app, KEYED), /expired/);
  // 残りが1分を切っていたら、Auth0 へ進ませずに、始め直してもらう
  const tab = await blocked(ctx); ctx.env.DB.db.prepare("UPDATE login_transactions SET verifier = json_set(verifier, '$.until', ?) WHERE used = 5 AND expires_at > 0").run(Date.now() + 50_000);
  assert.equal(where(await codeAnswer(tab, { passkey: '1' })), '/user/code?s=expired'); assert.equal((await tab.send('GET', '/user/code')).status, 410);
  // Auth0 で取り消したか失敗したら、前の画面に戻る。リカバリーコードも入れられる
  const last = await blocked(ctx), stop = async query => where(await last.send('GET', '/user/api/callback?' + new URLSearchParams({ ...query, state: (await go(last)).searchParams.get('state') })));
  assert.equal(await stop({ error: 'access_denied' }), '/user/code?s=rescue'); assert.equal(await stop({ code: 'unknown' }), '/user/code?s=failed'); assert.equal(where(await codeAnswer(last, { recovery: code })), '/#account=signed-in-rescued');
});

test('パスキーのリカバリーコード: 無い人とまちがいが続いた人は入れず、失敗したら元に戻す', async () => {
  const ctx = setup(RESCUE), me = browser(ctx), code = await withCode(ctx, me), db = ctx.env.DB, prepare = db.prepare;
  const pc = await blocked(ctx); for (let i = 1; i <= 5; i++) assert.equal(where(await codeAnswer(pc, { recovery: 'aaaa-aaaa-aaaa-aaaa' })), i < 5 ? '/user/code?s=badrecovery&r=1' : '/user/code?s=spent&r=1');
  assert.equal(where(await codeAnswer(pc, { recovery: code })), '/user/code?s=spent'); assert.match(ctx.auth0.mails.at(-1).subject, /続けて違いました/); assert.equal(codeRows(ctx), 1);
  // 途中で失敗したら、コードも入口も元のまま
  const broken = await blocked(ctx); db.prepare = sql => { if (/INSERT INTO web_sessions/.test(sql)) throw new Error('down'); return prepare(sql); };
  assert.equal(where(await codeAnswer(broken, { recovery: code })), '/user/code?s=failed&r=1'); db.prepare = prepare; assert.equal(gateIn(ctx), 'shut'); assert.equal(codeRows(ctx), 1);
  assert.equal(where(await codeAnswer(broken, { recovery: code })), '/#account=signed-in-rescued');
  // 待っている間にパスワードが決め直されたら、通さない。コードも減らない
  shutAgain(ctx); const late = await blocked(ctx); await pause(); ctx.auth0.changed = new Date().toISOString();
  assert.equal(where(await codeAnswer(late, { recovery: broken.saved })), '/user/code?s=expired'); assert.equal(codeRows(ctx), 1); assert.equal(gateIn(ctx), 'shut');
  // 入口を開けられなくても、サインインはできる
  await pause(); const plainly = await blocked(ctx); db.prepare = sql => { if (/'gate', 1, \?2/.test(sql)) throw new Error('down'); return prepare(sql); };
  assert.equal(where(await codeAnswer(plainly, { recovery: broken.saved })), '/#account=signed-in-rescued'); db.prepare = prepare; assert.equal(gateIn(ctx), 'shut'); assert.ok((await plainly.session()).user);
  // コードを確かめている間に、別のタブで認証アプリの登録が済んだら、入れず、入口も開けず、入ったとも知らせない
  const stopped = await blocked(ctx), told = ctx.auth0.mails.length; db.prepare = sql => { if (/INSERT INTO web_sessions/.test(sql)) db.db.exec('DELETE FROM login_transactions'); return prepare(sql); };
  assert.equal(where(await codeAnswer(stopped, { recovery: plainly.saved })), '/user/code?s=expired'); db.prepare = prepare; assert.equal(gateIn(ctx), 'shut'); assert.equal((await stopped.session()).user, null); assert.equal(ctx.auth0.mails.length, told);
  db.db.exec("DELETE FROM sync_items WHERE id LIKE 'code:%'"); assert.equal(await browser(ctx).signIn(PWD), 'password-off');
});

test('パスキーのリカバリーコード: 認証アプリのある人は、そちらの10個を使い、パスキーを作っても別のものは出さない', async () => {
  const ctx = setup({ ...RESCUE, APP_SIGN_IN: 'true' }), me = browser(ctx), { secret, codes } = await withApp(ctx, me); ctx.auth0.methods = [200, [PASSWORD]];
  const add = await me.start({ intent: 'passkey', code: appCode(secret, 1) }); ctx.auth0.methods[1].push(NEWKEY()); assert.match(await me.finish(add, PWD), /^passkey-done/); assert.equal(me.saved, undefined); assert.equal(codeRows(ctx), 10); ctx.auth0.methods[1][1] = OLDKEY();
  await me.signIn(KEYED); assert.equal(await proveCodes(me), 'confirm-codes'); assert.equal(await makeCodes(me), '409 totp_on');
  const phone = browser(ctx), start = await phone.send('GET', '/user/api/app/start?' + new URLSearchParams({ intent: 'login', method: 'passkey', challenge: 'a'.repeat(43) }), { headers: { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' } });
  assert.equal(await phone.finish(new URL(start.headers.get('Location')), PWD), '/user/code?s=rescue&p=app');
  assert.equal(where(await codeAnswer(phone, { code: appCode(secret) }, { query: '?p=app' })), '/user/code?s=badrecovery&p=app&r=1'); assert.match(await (await phone.send('GET', '/user/code?p=app&r=1&l=ja')).text(), /認証アプリの登録時に保存したコード/); assert.match(await (await phone.send('GET', '/user/code?s=badrecovery&p=app&r=1&l=ja')).text(), /別のコードを入れて/);
  assert.match(where(await codeAnswer(phone, { recovery: codes[0] }, { query: '?p=app' })), /^\/user\/app#account=signed-in&code=/); assert.equal(codeRows(ctx), 9); assert.equal(phone.saved, undefined); assert.match(ctx.auth0.mails.at(-1).text, /残りは9個/);
  // 認証アプリのある人は、リカバリーコードを入れたブラウザを覚える。次に同じブラウザから入っても、コードを使わない
  assert.equal(gateIn(ctx), 'shut'); ctx.env.DB.db.exec(`UPDATE sync_items SET body = 'open:${Date.now() + 3600000}' WHERE id = 'gate'`); // 「アカウントの管理」で、パスワードを1時間だけ開けたとき
  const pc = browser(ctx); assert.equal(await pc.finish(await pc.start(), PWD), '/user/code?s=app'); assert.equal(where(await codeAnswer(pc, { recovery: codes[1] })), '/#account=signed-in'); assert.equal(await pc.signIn(PWD), 'signed-in');
  shutAgain(ctx); const tab = await blocked(ctx); assert.equal(where(await codeAnswer(tab, { recovery: codes[2] })), '/#account=signed-in-rescued'); assert.equal(await tab.finish(await tab.start(), PWD), '/user/code?s=rescue');
  // リカバリーコードを作っている間に認証アプリを登録したら、そちらのコードを消さない
  const both = setup(RESCUE), a = browser(both); both.auth0.methods = [200, [OLDKEY()]]; await a.signIn(KEYED); await proveCodes(a); both.env.DB.db.exec("DELETE FROM sync_items WHERE id LIKE 'code:%'"); const run = both.env.DB.batch;
  both.env.DB.batch = async list => { both.env.DB.batch = run; both.env.DB.db.exec("INSERT INTO sync_items (user_id, app, id, rev, body, size, updated_at) SELECT id, 'totp', 'key', 1, '{}', 2, 1 FROM users UNION ALL SELECT id, 'totp', 'code:app', 2, '1', 1, 1 FROM users"); return run.call(both.env.DB, list); };
  assert.equal(await makeCodes(a), '409 totp_on'); assert.equal(codeRows(both), 1);
  // メールアドレスの登録を外したら、認証アプリの無い人のリカバリーコードは残さない
  const other = setup(RESCUE), her = browser(other); await withCode(other, her); other.env.DB.db.exec('UPDATE identities SET created_at = created_at - 1000');
  await her.finish(await her.start({ intent: 'link', method: 'google' }), google); assert.equal(codeRows(other), 1);
  assert.equal(await her.through(await her.start({ intent: 'unlink', method: 'passkey' }), { ...KEYED, auth_time: nowSeconds() }), 'unlinked'); assert.equal(codeRows(other), 0);
});

test('方法の追加: 作ったばかりのアカウントのほかは本人確認が要り、認証アプリの人はコードが要る', async () => {
  const ctx = setup(TOTP), me = browser(ctx), db = ctx.env.DB.db, old = () => db.exec('UPDATE users SET created_at = created_at - 700000'), adding = async () => (await (await me.send('GET', '/user/api/passkey')).json()).adding;
  const link = (method, more) => me.start({ intent: 'link', method, ...more }), refusal = async response => response.status + ' ' + (await response.json()).error, now = () => ({ auth_time: nowSeconds() });
  await me.signIn(google); assert.equal(await adding(), 'open'); assert.ok((await link('passkey')).searchParams); // 作ったばかりなら聞かない
  old(); assert.equal(await adding(), 'confirm'); assert.equal(await refusal(await link('passkey')), '403 confirm_required');
  for (const method of [undefined, 'nothing']) assert.equal((await me.start({ intent: 'add', method })).status, 400);
  const url = await me.start({ intent: 'add', method: 'passkey' }); assert.equal(url.searchParams.get('max_age'), '0'); assert.deepEqual([url.searchParams.get('connection'), url.searchParams.has('login_hint')], ['google-oauth2', false]); // 全部の方法が並ぶ画面だと、足す方法を選んでしまう
  assert.equal(await me.finish(await me.start({ intent: 'add', method: 'passkey' }), { sub: 'google-oauth2|7', ...now() }), 'mismatch');
  assert.equal(await me.finish(await me.start({ intent: 'add', method: 'passkey' }), { ...google, ...now() }), 'confirm-add-passkey');
  assert.equal(await refusal(await browser(ctx).start({ intent: 'link', method: 'passkey' })), '401 signed_out');
  const next = await link('passkey'); assert.equal(next.searchParams.get('screen_hint'), 'signup'); assert.equal(await me.finish(next, PWD), 'linked');
  assert.equal(await refusal(await link('passkey')), '409 already_linked'); // 追加済みの方法は重複して始められない
  ctx.env.AUTH0_GITHUB_CONNECTION = 'gh';
  assert.equal(await refusal(await link('github')), '403 confirm_required'); // 1つの確認で足せるのは1回だけ
  // 入り直しただけでは、確かめたことにしない
  assert.equal(await me.signIn(google), 'signed-in'); assert.equal(await adding(), 'confirm');
  // 確かめた方法と違うものは足せず、時間が切れた確認も使えない
  db.exec("DELETE FROM identities WHERE method = 'passkey'"); await me.finish(await me.start({ intent: 'add', method: 'github' }), { ...google, ...now() }); assert.equal(await refusal(await link('passkey')), '403 confirm_required');
  await me.finish(await me.start({ intent: 'add', method: 'passkey' }), { ...google, ...now() }); db.exec('UPDATE login_transactions SET expires_at = 1'); assert.equal(await refusal(await link('passkey')), '403 confirm_required');
  // 進めなかったら、確かめたことに戻す
  const real = ctx.env.DB.prepare; await me.finish(await me.start({ intent: 'add', method: 'passkey' }), { ...google, ...now() }); ctx.env.DB.prepare = sql => { if (sql.includes('INSERT INTO login_transactions')) throw new Error('d1'); return real(sql); };
  assert.equal((await link('passkey')).status, 500); ctx.env.DB.prepare = real; assert.ok((await link('passkey')).searchParams);
  // 認証アプリの人は、入ったばかりでも、本人確認をしても、コードが無ければ足せない
  const app = setup({ ...TOTP, AUTH0_GITHUB_CONNECTION: 'gh' }), him = browser(app), { secret, codes } = await withApp(app, him), ask = (more, method = 'google') => him.start({ intent: 'link', method, ...more });
  assert.equal((await (await him.send('GET', '/user/api/passkey')).json()).adding, 'code');
  assert.equal(await him.finish(await him.start({ intent: 'add', method: 'google' }), { ...PWD, ...now() }), '/user/code?s=app');
  assert.equal(where(await codeAnswer(him, { code: appCode(secret) })), '/#account=confirm-add-google'); assert.equal(await refusal(await ask()), '403 code_required');
  for (const intent of ['link', 'passkey']) assert.equal(await refusal(await him.start({ intent, method: 'google', code: '000000' === appCode(secret, 1) ? '000001' : '000000' })), '400 wrong_code');
  assert.equal(await refusal(await him.start({ intent: 'passkey' })), '403 code_required'); assert.ok((await him.start({ intent: 'passkey', code: codes[0] })).searchParams);
  assert.equal(await him.finish(await ask({ code: appCode(secret, 1) }), google), 'linked'); assert.equal(await refusal(await ask({ code: appCode(secret, 1) })), '409 already_linked');
  assert.equal(await refusal(await ask({ code: appCode(secret, 1) }, 'github')), '400 wrong_code');
  // 進めなかったら、使わなかったことに戻す
  assert.match(app.auth0.mails.findLast(mail => /リカバリーコードが使われ/.test(mail.subject)).text, /残りは9個/);
  const prepare = app.env.DB.prepare; app.env.DB.prepare = sql => { if (sql.includes('INSERT INTO login_transactions')) throw new Error('d1'); return prepare(sql); };
  assert.equal((await ask({ code: codes[1] }, 'github')).status, 500); app.env.DB.prepare = prepare; assert.ok((await ask({ code: codes[1] }, 'github')).searchParams);
});

// 「パスキーを追加」の、パスキーを作るページ（passkey-page.js）
const PLACE = 'https://passkey.auth.example.test', ADDS = { ...RESCUE, AUTH0_ACCOUNT_API: 'true', PASSKEY_ADD: 'true', PASSKEY_ORIGIN: PLACE };
const MADE = { credential: { id: 'bmV3LWNyZWRlbnRpYWw', rawId: 'bmV3LWNyZWRlbnRpYWw', type: 'x', extra: 1, authenticatorAttachment: 'cross-platform', response: { clientDataJSON: 'e30', attestationObject: 'o2M', publicKey: 'x' } } };
const okKeys = ctx => ctx.env.DB.db.prepare("SELECT id FROM sync_items WHERE app = 'passkey-ok'").all().map(row => row.id);
// そのページから呼ぶ。CORS のヘッダーは、そのページにだけ付く
const place = async (who, path = '', body = {}, { origin = PLACE, site = 'same-site', method = 'POST' } = {}) => {
  const response = await worker.fetch(new Request(ORIGIN + '/user/api/passkey/new' + path, { method, ...method === 'POST' && { body: JSON.stringify(body) }, headers: { Origin: origin, 'Sec-Fetch-Site': site, 'Content-Type': 'application/json', 'CF-Connecting-IP': '192.0.2.1', Cookie: [...who.jar].map(([k, v]) => `${k}=${v}`).join('; ') } }), who.env);
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), origin === PLACE ? PLACE : null);
  for (const line of response.headers.getSetCookie()) { const [, name, value] = /^([^=]+)=([^;]*)/.exec(line); who.jar.set(name, value); }
  return method === 'POST' ? { status: response.status, ...await response.json() } : response;
};
const addUser = async (more = {}, keys = [{ ...OLDKEY(), key_id: 'b2xkLWNyZWRlbnRpYWw=', transports: ['internal', 'hybrid'] }]) => {
  const ctx = setup({ ...ADDS, ...more }), me = Object.assign(browser(ctx), { env: ctx.env });
  ctx.auth0.methods = [200, [...keys]]; ctx.auth0.own = [200, { authentication_methods: keys.length ? [] : [PASSWORD] }];
  assert.match(await me.signIn({ ...google }), /^(created|signed-in)$/); assert.match(await me.finish(await me.start({ intent: 'link', method: 'passkey' }), keys.length ? KEYED : PWD), /^linked/); await me.session();
  ctx.env.DB.db.exec('UPDATE users SET created_at = created_at - 700000'); ctx.auth0.newKey = { ...NEWKEY('passkey|usb'), key_id: 'bmV3LWNyZWRlbnRpYWw', credential_device_type: 'single_device' };
  return { ctx, me, begin: async (claims = KEYED, body = {}) => me.finish(await me.start({ intent: 'passkey', page: 'account', lang: 'ja', ...body }), claims), done: async () => where(await me.send('GET', '/user/api/passkey/new/done', { site: 'same-site' })) };
};

test('パスキーを追加: 本人確認のあとにパスキーを作るページへ進み、前のパスキーを残したまま足す', async () => {
  const { ctx, me, begin, done } = await addUser(), rows = () => ctx.env.DB.db.prepare("SELECT * FROM login_transactions WHERE intent = 'passkey'").all();
  assert.equal((await (await me.send('GET', '/user/api/passkey')).json()).adds, true); me.saved = '';
  const url = await me.start({ intent: 'passkey', page: 'account' });
  assert.equal(url.searchParams.get('scope'), 'openid profile read:me:authentication_methods create:me:authentication_methods');
  assert.equal(url.searchParams.has('login_hint'), false); // パスキーがある人に渡すと、Auth0 がパスワードを聞く
  assert.equal((await me.start({ intent: 'login', method: 'passkey' })).searchParams.get('scope'), 'openid profile read:me:authentication_methods'); // ほかでは頼まない
  assert.equal(await begin(), PLACE + '/?l=ja');
  // トークンは、暗号にした形でだけ置く
  assert.equal(rows().filter(row => row.used === 2).length, 1); assert.ok(!/"own"/.test(JSON.stringify(rows())) && JSON.parse(rows().find(row => row.used === 2).verifier).token.startsWith('1.'));
  const { options, status } = await place(me); assert.equal(status, 200); assert.equal(options.rp.id, 'auth.tk.st');
  assert.deepEqual(options.excludeCredentials, [{ type: 'public-key', id: 'b2xkLWNyZWRlbnRpYWw', transports: ['internal', 'hybrid'] }]);
  assert.ok(!JSON.stringify(options).includes('as-1'));
  assert.deepEqual(await place(me, '/verify', { ...MADE, transports: ['nfc', 'usb'] }), { status: 200, made: true }); // 通信の仕方は、Auth0 には渡さない
  assert.deepEqual(ctx.auth0.adds, [['', { type: 'passkey', connection: 'db' }], ['/passkey%7Cnew/verify', { auth_session: 'as-1', authn_response: { id: 'bmV3LWNyZWRlbnRpYWw', rawId: 'bmV3LWNyZWRlbnRpYWw', type: 'public-key', authenticatorAttachment: 'cross-platform', response: { clientDataJSON: 'e30', attestationObject: 'o2M' } } }]]);
  assert.ok(!('token' in JSON.parse(rows().find(row => row.used === 2).verifier))); assert.ok(okKeys(ctx).includes('passkey|usb'));
  assert.deepEqual(await place(me), { status: 200, made: true }); // 開き直しても、もう1つは作らない
  const before = ctx.auth0.mails.length; assert.equal(await done(), '/account/#account=passkey-added'); assert.equal(ctx.auth0.mails.length, before); assert.match(ctx.auth0.mails.at(-1).subject, /パスキーが追加/); assert.ok(me.saved); // リカバリーコードをまだ持っていなかった人
  assert.equal(rows().filter(row => row.used === 2).length, 0); assert.equal(await done(), '/account/#account=manage');
  assert.equal((await place(me)).error, 'confirm_required'); // 1つの本人確認で足せるのは1つ
  const { passkeys } = await (await me.send('GET', '/user/api/passkey')).json(); assert.deepEqual(passkeys.map(({ id, sure, synced, store }) => [id, sure, synced, store]), [['passkey|a', true, null, ''], ['passkey|usb', true, false, 'Security key']]); assert.ok(!('key_id' in passkeys[0]));
  // もう1つ足しても、前からのリカバリーコードは替えない
  me.saved = ''; ctx.auth0.methods[1].at(-1).created_at = new Date(Date.now() - 5000).toISOString(); ctx.auth0.newKey = { ...ctx.auth0.newKey, ...NEWKEY('passkey|usb2'), key_id: 'c2Vjb25kLWNyZWRlbnRpYWw' }; await begin(); assert.equal((await place(me)).options.excludeCredentials.length, 2); await place(me, '/verify', { ...MADE, transports: ['hybrid', 'usb'] }); assert.equal(await done(), '/account/#account=passkey-added'); assert.equal(me.saved, ''); assert.equal(codeRows(ctx), 1);
  // スマートフォンは、セキュリティキーと呼ばない。YubiKey の番号が届くブラウザでは、名前を出す
  const stores = async () => (await (await me.send('GET', '/user/api/passkey')).json()).passkeys.map(({ store }) => store); assert.deepEqual(await stores(), ['', 'Security key', '']);
  ctx.auth0.methods[1].at(-1).aaguid = '2FC0579F-8113-47EA-B116-BB5A8DB9202A'; ctx.auth0.methods[1][0].transports = ['usb', 'nfc']; assert.deepEqual(await stores(), ['Security key', 'Security key', 'YubiKey']);
});

test('パスキーを追加: パスキーが無い人もメールコード確認のあとに進め、Auth0 の画面で作ってきた人も確認後に終わり、初めての人にはリカバリーコードを渡す', async () => {
  const { ctx, me, begin, done } = await addUser({}, []);
  assert.equal((await me.start({ intent: 'passkey', page: 'account' })).searchParams.get('login_hint'), 'me@example.com');
  assert.equal(await begin(PWD), '/user/code?s=sent&p=account&l=ja'); assert.equal((await place(me)).error, 'confirm_required');
  const code1 = /\n(\d{6})\n/.exec(ctx.auth0.mails.at(-1).text)[1];
  assert.equal((await codeAnswer(me, { code: code1 })).headers.get('Location'), PLACE + '/?l=ja');
  assert.deepEqual((await place(me)).options.excludeCredentials, []);
  assert.deepEqual(await place(me, '/verify', MADE), { status: 200, made: true });
  assert.match(await done(), /^\/account\/#account=passkey-added/); assert.ok(me.saved); // コードを見せるページが挟まる
  assert.equal(codeRows(ctx), 1); assert.equal(gateRow(ctx), 'shut');
  const other = await addUser({}, []), start = await other.me.start({ intent: 'passkey' }); other.ctx.auth0.methods[1].push(NEWKEY('passkey|auth0'));
  assert.equal(await other.me.finish(start, PWD), '/user/code?s=sent&p=account'); assert.equal(other.me.saved, undefined); assert.deepEqual(okKeys(other.ctx), []);
  const code2 = /\n(\d{6})\n/.exec(other.ctx.auth0.mails.at(-1).text)[1];
  assert.equal(where(await codeAnswer(other.me, { code: code2 })), '/account/#account=passkey-added-shut'); assert.ok(other.me.saved); assert.deepEqual(okKeys(other.ctx), ['passkey|auth0']);
});

test('パスキーを追加: よそのページ・別の人・時間切れ・閉じたパスワードでは足せず、別のホストには API を出さない', async () => {
  const { ctx, me, begin, done } = await addUser(), db = ctx.env.DB.db; await begin();
  for (const [origin, site] of [[ORIGIN, 'same-origin'], ['https://evil.test', 'cross-site'], ['https://auth.example.test', 'same-site'], [PLACE, 'cross-site']]) assert.equal((await place(me, '', {}, { origin, site })).error, 'forbidden_origin', origin);
  const preflight = await place(me, '', {}, { method: 'OPTIONS' }); assert.equal(preflight.status, 204); assert.equal(preflight.headers.get('Access-Control-Allow-Methods'), 'POST');
  assert.equal((await place(me, '', {}, { method: 'OPTIONS', origin: 'https://evil.test' })).status, 404);
  const elsewhere = (path, init) => worker.fetch(new Request(PLACE + path, init), ctx.env); assert.equal((await elsewhere('/user/api/session')).status, 404); assert.equal((await elsewhere('/', { method: 'POST' })).status, 404);
  const page = await elsewhere('/?l=ja'), html = await page.text(); assert.match(html, /パスキーを作成</); assert.match(page.headers.get('Content-Security-Policy'), /connect-src https:\/\/tk\.st;.*form-action 'self';.*frame-ancestors 'none'/); assert.ok(!page.headers.getSetCookie().length);
  const scripts = [...html.matchAll(/<script nonce="([^"]+)">([\s\S]*?)<\/script>/g)];
  assert.ok(scripts.length >= 1);
  for (const [, , code] of scripts) assert.doesNotThrow(() => new vm.Script(code));
  assert.match(read('workers/accounts/src/passkey-page.js'), /const RUN = String\.raw`/); assert.match(await (await elsewhere('/?l=en')).text(), /Create a passkey</);
  const guest = Object.assign(browser(ctx), { env: ctx.env }); assert.equal((await place(guest)).error, 'signed_out');
  assert.equal((await place(me, '/verify', MADE)).error, 'busy'); assert.equal((await place(me, '/verify', { credential: { ...MADE.credential, id: '<' } })).error, 'invalid_credential'); // 値を取る前と、形の違うもの
  assert.equal((await place(me)).status, 200); db.exec("UPDATE login_transactions SET expires_at = 1 WHERE intent = 'passkey'"); assert.equal((await place(me)).error, 'confirm_required'); assert.equal((await place(me, '/verify', MADE)).error, 'confirm_required'); assert.equal(ctx.auth0.adds.length, 1);
  await worker.scheduled({ cron: '7 * * * *' }, ctx.env); assert.equal(db.prepare("SELECT COUNT(*) AS n FROM login_transactions WHERE intent = 'passkey'").get().n, 0); // 預かったトークンを残さない
  await begin(); assert.equal(await done(), '/account/#account=manage'); assert.equal((await place(me)).error, 'confirm_required'); // やめた
  // 終わり近くに選んだら、端末の操作の分を延ばす。延ばせる時間が無ければ、作らせない
  await begin(); const left = ms => db.prepare("UPDATE login_transactions SET expires_at = ? WHERE intent = 'passkey' AND used = 2").run(Date.now() + ms), rest = () => db.prepare("SELECT expires_at - ? AS n FROM login_transactions WHERE intent = 'passkey' AND used = 2").get(Date.now()).n;
  left(5000); assert.equal((await place(me)).status, 200); assert.ok(rest() > 110000 && rest() <= 120000);
  left(5000); db.exec("UPDATE login_transactions SET verifier = json_set(verifier, '$.until', 0) WHERE intent = 'passkey' AND used = 2"); assert.equal((await place(me)).error, 'confirm_required');
  assert.equal((await begin(PWD)).replace(ORIGIN, ''), '/account/#account=password-off'); assert.equal((await begin({ sub: 'auth0|77' })).replace(ORIGIN, ''), '/account/#account=mismatch');
});

test('パスキーを追加: 未確認のパスキーが残っていれば、先にコードを聞く。権限が無い・Auth0 が断る・返事が届かないとき', async () => {
  const { ctx, me, begin, done } = await addUser(); ctx.auth0.methods[1].push(KEY('passkey|odd', Date.now() - 60000));
  assert.match(await begin(), /^\/user\/code\?s=sent/); assert.equal((await place(me)).error, 'confirm_required');
  assert.match((await (await me.send('GET', '/user/code?p=account')).text()), /./); assert.match((await me.send('GET', '/user/code?p=account')).headers.get('Content-Security-Policy'), /form-action 'self' https:\/\/passkey\.auth\.example\.test;/);
  const answer = await codeAnswer(me, { code: /\n(\d{6})\n/.exec(ctx.auth0.mails.at(-1).text)[1] }); assert.equal(answer.headers.get('Location'), PLACE + '/?l=ja'); assert.equal((await place(me)).status, 200);
  // 断られたら、もう一度選べる
  ctx.auth0.addStatus = 400; assert.deepEqual(await place(me, '/verify', MADE), { status: 400, error: 'not_added', reason: 'A0E-400' }); assert.equal((await place(me)).error, 'passkey_unavailable'); delete ctx.auth0.addStatus;
  // 返事だけが届かなくても、できていれば足したことにする
  assert.equal((await place(me)).status, 200); ctx.auth0.addLost = path => !!path; assert.deepEqual(await place(me, '/verify', MADE), { status: 200, made: true }); assert.ok(okKeys(ctx).includes('passkey|usb') && !okKeys(ctx).includes('passkey|odd')); assert.equal(await done(), '/account/#account=passkey-added');
  // パスワードで確かめた人にも、未確認のパスキーが残っていれば聞く。入った時刻が古ければ、SIGN_IN_TIME を止めていても断る
  const odd = await addUser({ SIGN_IN_TIME: 'false' }, []); odd.ctx.auth0.methods[1].push(KEY('passkey|odd', Date.now() - 60000)); assert.match(await odd.begin(PWD), /^\/user\/code\?s=sent/);
  assert.match(await odd.begin({ ...KEYED, auth_time: nowSeconds() - 60 }), /account=failed$/);
  const slow = await addUser(), late = await slow.me.start({ intent: 'passkey', page: 'account' }); slow.ctx.env.DB.db.exec('UPDATE login_transactions SET expires_at = expires_at - 360000'); assert.equal((await slow.me.finish(late, { ...KEYED, auth_time: nowSeconds() - 350 })), PLACE + '/');
  // 足す権限が無いと分かったら、始めない
  const bare = await addUser(); bare.ctx.auth0.granted = 'openid profile read:me:authentication_methods'; assert.equal((await bare.begin()).replace(ORIGIN, ''), '/account/#account=passkey-unavailable');
  const url = await bare.me.start({ intent: 'passkey', page: 'account' }), refused = await bare.me.send('GET', `/user/api/callback?error=access_denied&state=${url.searchParams.get('state')}`, { site: 'cross-site' });
  assert.equal(refused.headers.get('Location').replace(ORIGIN, ''), '/account/#account=passkey-unavailable');
  // 止めている間と、上限
  await bare.begin(); bare.ctx.env.PASSKEY_ADD = 'false'; assert.equal((await place(bare.me)).error, 'login_disabled'); assert.equal((await (await bare.me.send('GET', '/user/api/passkey')).json()).adds, undefined); assert.match(await bare.begin(), /account=passkey-done$/);
  const full = await addUser({}, Array.from({ length: 20 }, (_, at) => OLDKEY('passkey|' + at))); await full.begin(); assert.equal((await place(full.me)).error, 'too_many_passkeys');
});

test('パスキーを追加: 認証アプリの人にも、確かめたパスキーで本人確認が済めばコードを聞かず、ほかの方法か分からないときは聞く', async () => {
  const older = one => { one.ctx.env.DB.db.exec('UPDATE identities SET created_at = 1'); return one; }; // 足したばかりの方法では、認証アプリを登録できない
  const { ctx, me, begin } = older(await addUser()), { secret, codes } = await withApp(ctx, me, KEYED), { sub, [VIA]: _, ...unknown } = KEYED;
  assert.equal((await (await me.send('GET', '/user/api/passkey')).json()).adding, 'code'); assert.equal(await begin(), PLACE + '/?l=ja'); assert.equal((await place(me)).status, 200);
  // 何で確かめたか分からない（Action が外れている）
  assert.match(await begin({ sub, ...unknown }), /^\/user\/code\?s=app/); assert.equal((await place(me)).error, 'confirm_required');
  assert.equal((await codeAnswer(me, { code: '000000' === appCode(secret) ? '000001' : '000000' })).headers.get('Location').includes('s=badapp'), true); assert.equal((await place(me)).error, 'confirm_required');
  assert.equal((await codeAnswer(me, { recovery: codes[0] })).headers.get('Location'), PLACE + '/?l=ja'); assert.equal((await place(me)).status, 200);
  // 未確認のパスキーが残っていれば、パスキーでも聞く
  ctx.auth0.methods[1].push(KEY('passkey|odd', Date.now() - 60000)); assert.match(await begin(), /^\/user\/code\?s=app/); ctx.auth0.methods[1].pop();
  // 戻ったときに一覧を聞けなくても、もう一度は聞かない
  const list = ctx.auth0.methods; ctx.auth0.methods = [500, {}]; assert.equal(await begin(KEYED, { code: codes[1] }), PLACE + '/?l=ja'); ctx.auth0.methods = list;
  // 始めたあとにパスキーが無くなり、Auth0 の画面で、パスワードで入って作った。コードを入れていないので、確かめたことにしない
  const start = await me.start({ intent: 'passkey', page: 'account' }); ctx.auth0.methods[1] = [NEWKEY('passkey|auth0')]; ctx.env.DB.db.prepare("UPDATE sync_items SET body = ? WHERE app = 'password' AND id = 'gate'").run('open:' + (Date.now() + 600000)); assert.equal(gateRow(ctx), 'open'); await me.finish(start, PWD); assert.ok(!okKeys(ctx).includes('passkey|auth0'));
  // まだパスキーが無い人と、一覧を聞けないときは、始める前に聞く。同じコードを、戻ったあとにもう一度は聞かない
  const none = older(await addUser({}, [])), app = await withApp(none.ctx, none.me, PWD); assert.equal((await (await none.me.send('POST', '/user/api/login', { body: { intent: 'passkey', page: 'account' } })).json()).error, 'code_required');
  assert.equal(await none.begin(PWD, { code: app.codes[0] }), PLACE + '/?l=ja'); assert.equal((await place(none.me)).status, 200);
});

test('同期: 2台の会話と設定が合わさり、続き・名前の変更・削除が伝わる', async () => {
  const { a, b } = await pair();
  a.chats = [chat('a1', ['A'])]; b.chats = [chat('b1', ['B'])]; a.settings = { mode: 'fast', memory: 'x,y' }; b.settings = { memory: 'y,z' };
  await a.on(); await b.on(); await a.run();
  assert.deepEqual(ids(a), ['a1', 'b1']); assert.deepEqual(ids(b), ['a1', 'b1']);
  assert.equal(b.settings.mode, 'fast'); assert.equal(a.settings.memory, 'x,y,z'); assert.equal(b.settings.memory, 'x,y,z');
  a.chats = [chat('a1', ['A', 'A2'], 5), a.chats.find(row => row.id === 'b1')]; await a.run(); await b.run();
  assert.deepEqual(b.texts('a1'), ['A', 'A2']);
  b.chats = b.chats.map(row => row.id === 'a1' ? { ...row, title: '新しい名前', timestamp: 6 } : row); await b.run(); await a.run();
  assert.equal(a.chats.find(row => row.id === 'a1').title, '新しい名前');
  a.drop('b1'); await a.run(); await b.run();
  assert.deepEqual(ids(b), ['a1']); assert.equal(a.copies + b.copies, 0);
  // 何も変わっていなければ、確かめる1回だけ
  a.requests.length = 0; await a.run(); assert.equal(a.requests.length, 1);
});

test('同期: 両方で続きを書いた会話は両方残し、片方が先に進んだだけなら1つにまとめる', async () => {
  const { a, b } = await pair();
  a.chats = [chat('c', ['Q']), chat('d', ['D'])]; await a.on(); await b.on();
  a.chats = [chat('c', ['Q', 'from a'], 2), chat('d', ['D', '1'], 2)]; b.chats = [chat('c', ['Q', 'from b'], 3), chat('d', ['D', '1', '2'], 3)];
  await a.run(); await b.run(); await a.run();
  assert.deepEqual(b.texts('c'), ['Q', 'from a']); assert.equal(b.copies, 1);
  assert.deepEqual(a.chats.map(row => row.history.map(m => m.content).join()).sort(), ['D,1,2', 'Q,from a', 'Q,from b']);
  assert.deepEqual(ids(a), ids(b));
  // 消した会話に、別の端末で続きが書かれていたら残す
  a.drop('d'); b.chats = b.chats.map(row => row.id === 'd' ? chat('d', ['D', '1', '2', '3'], 9) : row);
  await b.run(); await a.run(); await b.run();
  assert.deepEqual(a.texts('d'), ['D', '1', '2', '3']); assert.deepEqual(b.texts('d'), ['D', '1', '2', '3']);
});

test('同期: 上限で外れた会話・ブラウザが消した保存・履歴の全削除を、ほかの端末へ広げない', async () => {
  const { a, b } = await pair();
  a.chats = [chat('x', ['X'], 1), chat('y', ['Y'], 2)]; await a.on(); await b.on();
  a.chats = [a.chats[1]]; await a.run(); await b.run();
  assert.deepEqual(ids(b), ['x', 'y']); assert.deepEqual(ids(a), ['y']);
  a.chats = []; await a.run(); assert.deepEqual(ids(a), ['x', 'y']);
  a.store.set('magi_history_cleared', '1'); a.chats = [];
  await assert.rejects(a.run(), { code: 'cleared' }); assert.equal(a.sync.state().on, false);
  await b.run(); assert.deepEqual(ids(b), ['x', 'y']);
  await a.on(); assert.deepEqual(ids(a), ['x', 'y']);
  // 受け取っている間に消しても、消した会話を戻さない
  b.chats.push(chat('w', ['W'], 9)); await b.run();
  a.before = async method => { if (method === 'GET') { a.before = null; a.store.set('magi_history_cleared', '2'); a.chats = []; } };
  await assert.rejects(a.run(), { code: 'cleared' }); assert.deepEqual(ids(a), []); assert.equal(a.sync.state().on, false);
});

test('同期: サインアウトから同じ人が戻ると、続きから合わせる', async () => {
  const { a, b } = await pair();
  a.chats = [chat('x', ['X'], 1), chat('y', ['Y'], 2), chat('z', ['Z'], 3)]; a.settings = { mode: 'old' }; await a.on(); await b.on();
  a.drop('x'); a.sync.leave('other'); assert.equal(a.sync.state().on, true);
  a.sync.leave('me'); assert.equal(a.sync.state().on, false); assert.equal(await a.run(), null);
  // サインアウト中に設定を変え、会話を1つ消す
  a.settings = { mode: 'new' }; a.drop('y');
  await a.on(); await b.run();
  assert.equal(a.settings.mode, 'new'); assert.equal(b.settings.mode, 'new');
  assert.deepEqual(ids(a), ['z']); assert.deepEqual(ids(b), ['y', 'z']);
  // 止めた後や、別の人の後は、最初から合わせる。止めたままサインアウトしても、入り直せば始まる印を残す
  a.sync.leave('me'); a.sync.turnOff(); a.sync.leave('me'); assert.equal(a.sync.state().left, true);
  a.sync.turnOff(); await a.on(); assert.deepEqual(ids(a), ['y', 'z']);
  a.sync.leave('me'); a.sync.turnOn('you', 1); assert.deepEqual({ ...a.sync.state().items }, {});
});

test('同期: 画像つきの会話も送る。元の写真の名前は端末にだけ残し、回答中は待ち、途中でオフにした状態を書き戻さない', async () => {
  const { ctx, a, b } = await pair(), part = file => ({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' }, ...file && { file } }), image = chat('p', ['P'], 1);
  image.history[0].content = [part('abc.jpg')];
  a.chats = [image, chat('q', ['Q'])]; const report = await a.on(); assert.equal(report.skipped, 0);
  await b.on(); assert.deepEqual(ids(b), ['p', 'q']); assert.deepEqual({ ...b.texts('p')[0][0] }, part());
  assert.ok(!ctx.env.DB.db.prepare("SELECT body FROM sync_items WHERE id = 'chat:p'").get().body.includes('abc.jpg'));
  // ほかの端末で続きを書いても、元の写真とのつながりを失わない
  b.chats = b.chats.map(row => row.id === 'p' ? { ...row, timestamp: 2, history: [...row.history, { role: 'assistant', content: 'cat' }] } : row); await b.run(); await a.run();
  assert.equal(a.texts('p').length, 2); assert.equal(a.texts('p')[0][0].file, 'abc.jpg');
  const count = a.requests.length; await a.run(); assert.ok(!a.requests.slice(count).some(row => row.startsWith('POST')));
  a.busy = true; await assert.rejects(a.run(), { code: 'busy' }); a.busy = false;
  b.chats.push(chat('r', ['R'])); b.before = async method => { if (method === 'POST') b.sync.turnOff(); };
  await assert.rejects(b.run(), { code: 'off' }); assert.equal(b.sync.state().on, false);
  assert.equal(await b.run(), null);
});

test('同期: 画像や記事を読めない前の画面が、落とした写しで上書きしない。新しくなったら受け取り直す', async () => {
  for (const add of [row => { row.history[0].content = [{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' } }]; }, row => { row.shared = { title: 'T', url: '', text: 'body' }; }]) {
    const { ctx, a, b } = await pair(), stored = id => JSON.parse(ctx.env.DB.db.prepare('SELECT body FROM sync_items WHERE id = ?').get('chat:' + id).body), media = row => /image_url|"shared"/.test(JSON.stringify(row));
    b.old = true;
    a.chats = [chat('q', ['Q'], 1)]; await a.on(); await b.on();
    const more = chat('q', ['Q', 'A'], 5), only = chat('n', ['N'], 3); add(more); add(only); a.chats = [more, only]; await a.run();
    await b.run(); assert.deepEqual(ids(b), ['q']);
    b.chats = [chat('q', ['Q', 'B'], 9)]; b.sync.state(); await b.run();
    assert.ok(media(stored('q')) && stored('q').history.length === 2); assert.deepEqual(b.texts('q'), ['Q', 'B']); // 端末の内容は残る
    const count = b.requests.length; await b.run(); assert.ok(!b.requests.slice(count).some(row => row.startsWith('POST'))); // 送り直しを繰り返さない
    // 前の画面でも、本人が消した会話は消える
    b.old = false; const state = JSON.parse(b.store.get('magi_sync_v1')); delete state.media; b.store.set('magi_sync_v1', JSON.stringify(state));
    await b.run(); await a.run();
    assert.equal(b.chats.length, 3); assert.equal(a.chats.length, 3); assert.equal(b.copies, 1); // 枝分かれした会話は両方残す
    assert.equal(b.chats.filter(media).length, 2);
  }
});

test('同期: サインアウト・利用者の変更・同じ人の再開後に以前の応答や競合を反映しない', async () => {
  for (const method of ['GET', 'POST']) for (const next of [null, 'other', 'me']) {
    const { a, b } = await pair();
    a.chats = [chat('x', ['remote'])]; a.settings.mode = 'fast';
    await a.on();
    if (method === 'POST') {
      b.chats = [chat('x', ['local'])]; b.settings.mode = 'debate';
    }
    b.before = async verb => {
      assert.equal(verb, method);
      b.sync.leave('me');
      if (next) b.sync.turnOn(next, 1);
    };
    await assert.rejects(b.on(), { code: 'off' });
    assert.deepEqual(b.texts('x'), method === 'POST' ? ['local'] : undefined);
    assert.equal(b.settings.mode, method === 'POST' ? 'debate' : undefined);
    assert.equal(b.copies, 0);
    assert.equal(b.sync.state().owner, next || 'me');
    assert.equal(b.sync.state().on, !!next);
  }
});

test('同期: 会話の保存を待つ間にサインアウトしたら設定を上書きしない', async () => {
  const { a, b } = await pair();
  a.chats = [chat('x', ['remote'])]; a.settings.mode = 'fast';
  await a.on();
  b.afterWriteChats = () => b.sync.leave('me');
  await assert.rejects(b.on(), { code: 'off' });
  assert.deepEqual(b.texts('x'), ['remote']);
  assert.equal(b.settings.mode, undefined);
  assert.equal(b.sync.state().on, false);
  await b.on();
  assert.equal(b.settings.mode, 'fast');
});

test('同期: 多くの会話を分けて受け取り、アカウント側を消しても端末の会話は残る', async () => {
  const { ctx, one, a, b } = await pair();
  a.chats = Array.from({ length: 30 }, (_, i) => chat('m' + i, ['M' + i], i + 1)); await a.on(); await b.on();
  assert.equal(b.chats.length, 30); assert.ok(b.requests.length >= 4);
  const small = device(one, { max: 5 }); await small.on(); assert.equal(small.chats.length, 5);
  await small.run(); await b.run(); assert.equal(b.chats.length, 30);
  // 送っている途中で消しても、残りが後から入らない。同期していた端末はそこで止まり、会話は残る
  a.chats.push(chat('late', ['L'], 99));
  a.before = async method => { if (method === 'POST') { a.before = null; clear(ctx.env.DB.db); } };
  await assert.rejects(a.run(), { code: 'sync_cleared' }); await assert.rejects(b.run(), { code: 'sync_cleared' });
  assert.equal(count(ctx, 'sync_items'), 0); assert.equal(b.chats.length, 30);
  await b.on(); assert.equal(b.chats.length, 30); assert.equal(count(ctx, 'sync_items'), 30);
});

test('同期の API: 他人のデータを混ぜず、版の合わない書き込み・大きすぎるもの・形の違うものを断る', async () => {
  const ctx = setup(), me = browser(ctx), you = browser(ctx), path = '/user/api/magi/sync?epoch=1';
  await me.signIn(google); await you.signIn(passkey);
  const post = async (who, items) => who.send('POST', path, { body: { epoch: 1, items } });
  const first = await (await post(me, [{ id: 'chat:a', base: 0, body: { v: 1 } }])).json();
  assert.equal(first.results[0].status, 'ok');
  assert.deepEqual((await (await you.send('GET', path)).json()).items, []);
  const stale = await (await post(me, [{ id: 'chat:a', base: 0, body: { v: 2 } }])).json();
  assert.equal(stale.results[0].status, 'conflict'); assert.deepEqual(stale.results[0].body, { v: 1 });
  for (const items of [[], [{ id: 'other:a', base: 0, body: {} }], [{ id: 'chat:a/b', base: 0, body: {} }], [{ id: 'chat:a', base: -1, body: {} }], [{ id: 'chat:a', base: 0 }], [{ id: 'chat:a', base: 0, body: 1 }, { id: 'chat:a', base: 0, body: 1 }]])
    assert.equal((await post(me, items)).status, 400);
  assert.equal((await post(me, [{ id: 'chat:big', base: 0, body: 'あ'.repeat(640000) }])).status, 413);
  assert.equal((await post(me, [{ id: 'chat:big', base: 0, body: 'a'.repeat(2200000) }])).status, 413);
  // 大きい会話は、1回の受け取りを小さく分ける
  assert.deepEqual((await (await post(me, [{ id: 'chat:l1', base: 0, body: 'a'.repeat(1800000) }])).json()).results.map(row => row.status), ['ok']);
  assert.deepEqual((await (await post(me, [{ id: 'chat:l2', base: 0, body: 'b'.repeat(1800000) }])).json()).results.map(row => row.status), ['ok']);
  const got = []; let since = 0, more = true, pages = 0;
  while (more) { const page = await (await me.send('GET', path + '&since=' + since)).json(); assert.ok(JSON.stringify(page).length < 3_000_000); got.push(...page.items.map(row => row.id)); since = page.cursor; more = page.more; pages++; }
  assert.deepEqual(got.slice(-2), ['chat:l1', 'chat:l2']); assert.ok(pages > 1); assert.equal(new Set(got).size, got.length);
  ctx.env.DB.db.exec("UPDATE sync_items SET size = 50000000");
  assert.equal((await (await post(me, [{ id: 'chat:b', base: 0, body: 1 }])).json()).results[0].status, 'full');
  assert.equal((await me.send('GET', path + '&since=x')).status, 400);
});

test('同期: 上限いっぱいの端末でも、この端末にしか無い会話を送る前に外さない', async () => {
  const { ctx, a, b } = await pair();
  a.chats = Array.from({ length: 50 }, (_, i) => chat('new' + i, ['N' + i], 1000 + i)); await a.on();
  const image = chat('image', ['I'.repeat(1900000)], 1); // 大きすぎて送れない
  b.chats = [...Array.from({ length: 49 }, (_, i) => chat('old' + i, ['O' + i], 10 + i)), image]; await b.on();
  assert.equal(ctx.env.DB.db.prepare('SELECT COUNT(body) AS n FROM sync_items WHERE app = \'magi\'').get().n, 99);
  assert.equal(b.chats.length, 50); assert.ok(ids(b).includes('image')); assert.equal(ids(b).filter(id => id.startsWith('new')).length, 49);
});

test('同期: 呼び方などが両方で違えば、選ぶまでどちらも変えない', async () => {
  for (const useAccount of [true, false]) {
    const { a, b } = await pair();
    a.settings = { me: 'A' }; b.settings = { me: 'B' }; await a.on(); await b.on(); await b.run(); await a.run();
    assert.equal(a.settings.me, 'A'); assert.equal(b.settings.me, 'B'); assert.deepEqual([...b.sync.choices()], ['me']);
    b.sync.choose('me', useAccount); await b.run(); await a.run();
    assert.equal(a.settings.me, useAccount ? 'A' : 'B'); assert.equal(b.settings.me, useAccount ? 'A' : 'B'); assert.equal(b.sync.choices().length, 0);
  }
});

test('同期: 呼び方はアカウントの方にそろえ、カスタム指示は両方で変えたときだけ聞く', () => {
  const merge = new Function('accountCleanSetting', home.slice(home.indexOf('function accountMergeSetting('), home.indexOf('function accountReadSettings(')) + '; return accountMergeSetting;')((_name, value) => value);
  const set = (name, text) => JSON.stringify({ version: 1, enabled: true, preferred_name: name, custom_instructions: text });
  for (const [own, theirs, base, want] of [
    [['', ''], ['A', 'x'], null, ['A', 'x']], [['B', 'y'], ['', ''], null, ['B', 'y']], [['B', ''], ['A', 'x'], null, ['A', 'x']], [['B', 'y'], ['A', ''], null, ['A', 'y']],
    [['B', 'y'], ['A', 'x'], null, [['A', 'y']]], [['B', 'x'], ['A', 'x'], null, ['A', 'x']],
    [['O', 'y'], ['A', 'x'], ['O', 'x'], ['A', 'y']], [['B', 'x'], ['O', 'z'], ['O', 'x'], ['B', 'z']], [['O', ''], ['A', 'x'], ['O', 'x'], ['A', '']], [['O', 'y'], ['A', 'z'], ['O', 'x'], [['A', 'y']]], [['B', 'x'], ['A', 'x'], ['O', 'x'], ['A', 'x']],
  ]) assert.deepEqual(merge('magi_personalization_v1', set(...own), set(...theirs), base && set(...base)), typeof want[0] === 'string' ? set(...want) : { own: set(...want[0]) }, JSON.stringify([own, theirs, base]));
});

test('同期: カスタム指示を選んでもらう間に名前が変わっても、どちらを選んでも新しい名前のまま', async () => {
  const { merge, take } = new Function('accountCleanSetting', home.slice(home.indexOf('function accountMergeSetting('), home.indexOf('function accountReadSettings(')) + '; return { merge: accountMergeSetting, take: accountTakeSetting };')((_name, value) => value);
  const KEY = 'magi_personalization_v1', set = (name, text) => JSON.stringify({ version: 1, enabled: true, preferred_name: name, custom_instructions: text });
  for (const useAccount of [true, false]) for (const change of ['profile', 'cleared', 'here']) {
    const { ctx, one } = await pair(), two = browser(ctx); await two.signIn(google);
    const a = device(one, { merge, take }), b = device(two, { merge, take });
    a.settings = { [KEY]: set('O', 'x') }; await a.on(); await b.on(); await b.run(); assert.equal(b.settings[KEY], set('O', 'x'));
    a.settings[KEY] = set('A', 'z'); await a.run(); b.settings[KEY] = set('O', 'y'); await b.run();
    assert.equal(b.settings[KEY], set('A', 'y')); assert.deepEqual([...b.sync.choices()], [KEY]);
    const name = { profile: 'B', cleared: '', here: 'C' }[change];
    if (change === 'profile') assert.equal((await one.send('POST', '/user/api/profile', { body: { name } })).status, 200);
    if (change === 'cleared') { a.settings[KEY] = set('', 'z'); await a.run(); }
    if (change === 'here') { b.settings[KEY] = set('C', 'y'); a.settings[KEY] = set('A', 'w'); await a.run(); }
    await b.run(); assert.equal(b.settings[KEY], set(name, 'y')); assert.deepEqual([...b.sync.choices()], [KEY]);
    b.sync.choose(KEY, useAccount); await b.run(); await a.run();
    const want = set(name, !useAccount ? 'y' : change === 'here' ? 'w' : 'z'); assert.equal(b.settings[KEY], want); assert.equal(a.settings[KEY], want);
    assert.equal((await one.session()).user.name, name || 'Shinya T');
  }
});

test('同期: 片方で消した記憶は、もう片方で増えた記憶と混ざっても戻らない', async () => {
  const merge = new Function('agentMemoryKey', 'agentMemoryLength', 'AGENT_MEMORY_MAX', 'AGENT_MEMORY_TOTAL_MAX', 'accountCleanSetting',
    home.slice(home.indexOf('function accountMergeSetting('), home.indexOf('function accountReadSettings(')) + '; return accountMergeSetting;')(
    text => text, items => items.reduce((sum, item) => sum + item.text.length, 0), 30, 4000, (_name, value) => value);
  const key = 'magi_memory_v1', memory = (enabled, ...texts) => JSON.stringify({ version: 1, enabled, items: texts.map(text => ({ text, at: 1 })) });
  const seen = d => { const value = JSON.parse(d.settings[key]); return [value.enabled, ...value.items.map(item => item.text).sort()]; };
  const { ctx, one } = await pair(), two = browser(ctx); await two.signIn(google);
  const a = device(one, { merge }), b = device(two, { merge });
  // 初めて合わせるときは、両方の項目を残す
  a.settings = { [key]: memory(true, 'x', 'y') }; b.settings = { [key]: memory(true, 'y', 'w') };
  await a.on(); await b.on(); await a.run(); assert.deepEqual(seen(a), [true, 'w', 'x', 'y']); assert.deepEqual(seen(b), seen(a));
  // a で x を消してオフに、b で w を消して z を追加
  a.settings[key] = memory(false, 'w', 'y'); b.settings[key] = memory(true, 'x', 'y', 'z');
  await b.run(); await a.run(); await b.run();
  assert.deepEqual(seen(a), [false, 'y', 'z']); assert.deepEqual(seen(b), [false, 'y', 'z']);
});

test('同期: 保存量の上限で断られた会話は、空きができるまで送り直さない', async () => {
  const { ctx, a, b } = await pair(), db = ctx.env.DB.db, posts = () => a.requests.filter(row => row.startsWith('POST')).length;
  a.chats = [chat('one', ['1'])]; await a.on(); await b.on();
  db.exec('UPDATE sync_items SET size = 50000000');
  a.chats.push(chat('two', ['2'], 2)); a.requests.length = 0;
  assert.equal((await a.run()).full, true); assert.equal(posts(), 1);
  assert.equal((await a.run()).full, true); assert.equal(posts(), 1);
  // 中身が変わった会話は、一度だけ試す
  a.chats = a.chats.map(row => row.id === 'two' ? chat('two', ['2', '3'], 3) : row); await a.run(); await a.run(); assert.equal(posts(), 2);
  // ほかの端末で消して空きができたら、送り直す
  b.drop('one'); await b.run(); assert.equal((await a.run()).full, true); assert.equal((await a.run()).full, false);
  await b.run(); assert.deepEqual(ids(b), ['two']);
});

test('同期: 別のタブで人が替わったら混ぜず、回答中は通信もしない', async () => {
  const { ctx, a, b } = await pair(); a.chats = [chat('a', ['A'])]; await a.on();
  const other = browser(ctx); await other.signIn(passkey); const theirs = device(other); theirs.chats = [chat('z', ['Z'])]; await theirs.on();
  const me = browser(ctx); await me.signIn(google); const tab = device(me); await tab.on(); assert.deepEqual(ids(tab), ['a']);
  me.jar.set('__Host-st_session', other.jar.get('__Host-st_session'));
  await assert.rejects(tab.run(), { code: 'account_changed' }); assert.deepEqual(ids(tab), ['a']);
  b.busy = true; b.requests.length = 0; b.sync.turnOn('me', 1); await assert.rejects(b.run(), { code: 'busy' }); assert.equal(b.requests.length, 0);
});

test('トップページ: ボタンは全員に見せ、止めたときは試すブラウザにだけ出し、tk.st 以外では動かさない', () => {
  assert.match(home, /const ACCOUNT_PUBLIC = true;/);
  assert.match(home, /data-act="account"[^>]*\n[^>]* hidden>/);
  const init = home.slice(home.indexOf('if (accountAllowed) {'), home.indexOf('else restoreMeditation();', home.indexOf('if (accountAllowed) {')));
  assert.match(init, /initAccount\(\)\.then\(/);
  assert.match(init, /returning && account\?\.user/);
  assert.match(home, /const panelEnabled = location\.origin === 'https:\/\/tk\.st';/);
  // Auth0 の Action が返す先を、トップページが受け取る
  assert.match(readFileSync(new URL('../../workers/accounts/auth0-reset-action.js', import.meta.url), 'utf8'), /setResultUrl\('https:\/\/tk\.st\/#account=new-password'\)/); assert.match(home, /\['sign-in', 'new-password'\]\.includes\(result\)/);
  // 公開の印を false にして止めたときは、#account=preview を開いたブラウザにだけ出す
  const block = home.slice(home.indexOf('const ACCOUNT_PUBLIC'), home.indexOf('// ACCOUNT_SYNC_BEGIN'));
  const open = (hash, store, hostname = 'tk.st', live = false) => new Function('location', 'history', 'localStorage', 'safeGet', block.replace('ACCOUNT_PUBLIC = true', 'ACCOUNT_PUBLIC = ' + live) + '; return accountAllowed;')(
    { protocol: 'https:', hostname, hash, pathname: '/', search: '' }, { replaceState() {} },
    { getItem: k => { if (!store) throw new Error('blocked'); return store.get(k) ?? null; }, setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k) }, k => store?.get(k) ?? null);
  const store = new Map();
  assert.equal(open('', store), false);
  assert.equal(open('#account=preview', store), true);
  assert.equal(open('', store), true);
  assert.equal(open('', store, 'example.com'), false);
  assert.equal(open('#account=preview-off', store), false);
  assert.equal(open('#account=signed-in', store), false);
  assert.equal(open('', store, 'tk.st', true), true);
  assert.equal(open('', null, 'tk.st', true), false); // 保存を止めているブラウザ
  assert.equal(open('', store, 'example.com', true), false);
  assert.ok(home.indexOf('data-act="account"') < home.indexOf('data-act="settings" title'));
  assert.ok(!/https?:\/\/[^'"`]*auth0/i.test(home));
});

test('MAGI のアプリの同期は、トップページと同じ中身を使う', () => {
  const app = read('magi-app/www/account.js');
  for (const name of ['ACCOUNT_SYNC', 'ACCOUNT_DATA']) {
    const cut = text => text.slice(text.indexOf(`// ${name}_BEGIN`), text.indexOf(`// ${name}_END`));
    assert.ok(cut(home).length > 500); assert.equal(cut(app), cut(home));
  }
});

// --- MAGI のアプリ ---
const APP = { APP_SIGN_IN: 'true' }, VERIFIER = 'v'.repeat(43);
const digest = async text => Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(text))).toString('base64url');
const appCall = (ctx, method, path, { token, body, ref, cookie } = {}) => worker.fetch(new Request(ORIGIN + path, { method,
  headers: { 'CF-Connecting-IP': '192.0.2.9', ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(ref ? { 'X-ST-Account': ref } : {}),
    ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body) }), ctx.env);
// 端末のブラウザで始めて、アプリへ戻る URL を受け取る
async function appSignIn(ctx, claims, query = {}) {
  const web = browser(ctx), challenge = await digest(VERIFIER);
  const response = await web.send('GET', '/user/api/app/start?' + new URLSearchParams({ intent: 'login', method: 'google', challenge, ...query }), { site: 'none' });
  assert.equal(response.status, 303);
  const url = new URL(response.headers.get('Location'));
  if (url.origin === ORIGIN) return { back: url, web };
  const code = 'c' + Math.random(); ctx.codes.set(code, { nonce: url.searchParams.get('nonce'), auth_time: nowSeconds(), ...claims });
  const done = await web.send('GET', `/user/api/callback?code=${code}&state=${encodeURIComponent(url.searchParams.get('state'))}`, { site: 'cross-site' });
  return { url, web, back: new URL(done.headers.get('Location')) };
}

test('Android の復旧: 照合中の時間切れと、コードの入れ替えに失敗したときは合図を出さず、前のコードでやり直せる', async t => {
  const ctx = setup({ ...RESCUE, ...APP }), code = await withCode(ctx, browser(ctx)), db = ctx.env.DB.db;
  ctx.auth0.methods[1].push(PASSWORD);
  const begin = async () => {
    const { web, back } = await appSignIn(ctx, PWD, { method: 'passkey' });
    assert.equal(back.search, '?s=rescue&p=app');
    return () => codeAnswer(web, { recovery: code }, { query: '?p=app&r=1' });
  };
  const grants = () => db.prepare('SELECT COUNT(*) AS n FROM login_transactions WHERE used = 3').get().n;
  const slow = await begin();
  const now = Date.now(), fetch = globalThis.fetch;
  db.prepare("UPDATE login_transactions SET verifier = json_set(verifier, '$.until', ?) WHERE used = 5").run(now + 181000);
  t.mock.method(Date, 'now', () => now);
  const delayed = t.mock.method(globalThis, 'fetch', (...args) => {
    Date.now.mock.mockImplementation(() => now + 2000);
    return fetch(...args);
  });
  assert.equal(where(await slow()), '/user/code?s=late&p=app');
  delayed.mock.restore();
  Date.now.mock.restore();
  assert.equal(grants(), 0);
  assert.equal(codeRows(ctx), 1);

  const retry = await begin();
  db.exec("CREATE TRIGGER fail_swap BEFORE UPDATE OF id ON sync_items WHEN OLD.app = 'totp' BEGIN SELECT RAISE(ABORT, 'down'); END");
  assert.equal(where(await retry()), '/user/code?s=failed&p=app&r=1');
  assert.equal(grants(), 0);
  assert.equal(codeRows(ctx), 1);
  db.exec('DROP TRIGGER fail_swap');
  const signal = where(await retry()).split('&code=')[1];
  assert.equal(grants(), 1);
  assert.equal(codeRows(ctx), 1);
  assert.equal((await appCall(ctx, 'POST', '/user/api/app/token', { body: { code: signal, verifier: VERIFIER } })).status, 200);
  assert.equal(where(await codeAnswer(await blocked(ctx), { recovery: code })), '/user/code?s=badrecovery&r=1');
});

test('Android の復旧: 照合中に別の端末が共用コードを使っても最後の1つを残す', async () => {
  const ctx = setup({ ...RESCUE, ...APP }), me = browser(ctx), db = ctx.env.DB.db;
  ctx.auth0.methods = [200, [PASSWORD]];
  const { codes } = await withApp(ctx, me);
  ctx.auth0.methods[1].push(OLDKEY());
  await me.signIn(KEYED);
  const { web, back } = await appSignIn(ctx, PWD, { method: 'passkey' });
  assert.equal(back.search, '?s=rescue&p=app');
  // 2つ残した状態で、最初の残数確認と確定の間に片方が使われる。
  db.exec("DELETE FROM sync_items WHERE app = 'totp' AND id != 'key' AND rev > 3");
  assert.equal(codeRows(ctx), 2);
  const batch = ctx.env.DB.batch;
  ctx.env.DB.batch = function (statements) {
    db.exec("DELETE FROM sync_items WHERE app = 'totp' AND rev = 3");
    this.batch = batch;
    return batch.call(this, statements);
  };
  assert.equal(where(await codeAnswer(web, { recovery: codes[0] })), '/user/code?s=lastcode&p=app&r=1');
  assert.equal(codeRows(ctx), 1);
  assert.equal(db.prepare('SELECT 1 FROM login_transactions WHERE used = 3').get(), undefined);
  assert.equal(where(await codeAnswer(await blocked(ctx), { recovery: codes[0] })), '/#account=signed-in-rescued');
});

test('サインインの停止: コード待ち・アプリへ戻る途中でも新しいセッションは作らず、既存の同期は続く', async () => {
  const ctx = setup({ ...CODE, ...APP }), me = browser(ctx), pending = browser(ctx);
  await me.signIn(PWD);
  assert.equal(await pending.finish(await pending.start(), PWD), '/user/code?s=sent');
  const code = /\n(\d{6})\n/.exec(ctx.auth0.mails.at(-1).text)[1];
  const { back } = await appSignIn(ctx, google);
  const signal = new URLSearchParams(back.hash.slice(1)).get('code');
  assert.ok(signal);
  ctx.env.LOGIN_ENABLED = 'false';
  assert.equal(where(await codeAnswer(pending, { send: '1' })), '/user/code?s=failed');
  assert.equal(where(await codeAnswer(pending, { code })), '/user/code?s=failed');
  assert.equal((await appCall(ctx, 'POST', '/user/api/app/token', { body: { code: signal, verifier: VERIFIER } })).status, 503);
  assert.equal(count(ctx, 'web_sessions'), 1);
  assert.ok((await me.session()).user);
  assert.equal((await pending.session()).user, null);
  ctx.env.LOGIN_ENABLED = 'true';
  assert.equal(where(await codeAnswer(pending, { code })), '/#account=signed-in');
});

test('アプリ: ブラウザで入り、1回限りの合図を合い鍵に替えて同期する', async () => {
  const ctx = setup(APP), { url, web, back } = await appSignIn(ctx, google);
  assert.equal(url.searchParams.get('connection'), 'google-oauth2'); assert.equal(back.pathname, '/user/app');
  const [, result, code] = /^#account=([a-z-]+)&code=([A-Za-z0-9_-]{43})$/.exec(back.hash);
  assert.equal(result, 'created');
  // ブラウザの方はサインインさせず、DB にも合図と合い鍵そのものを置かない
  assert.equal((await web.session()).user, null); assert.ok(!web.jar.get('__Host-st_session'));
  assert.ok(!JSON.stringify(ctx.env.DB.db.prepare('SELECT * FROM login_transactions').all()).includes(code));
  const exchange = body => appCall(ctx, 'POST', '/user/api/app/token', { body });
  for (const bad of [{ code, verifier: 'w'.repeat(43) }, { code: 'x'.repeat(43), verifier: VERIFIER }]) assert.equal((await exchange(bad)).status, 403);
  for (const bad of [{ code }, { code: 1, verifier: VERIFIER }, {}]) assert.equal((await exchange(bad)).status, 400);
  const response = await exchange({ code, verifier: VERIFIER }), data = await response.json();
  assert.deepEqual([data.user.name, data.user.by], ['Shinya T', 'google']); assert.equal(count(ctx, 'web_sessions'), 1);
  // 返事だけが届かなかったアプリの送り直しには、同じ合い鍵を返す。増やしはしない
  assert.equal((await (await exchange({ code, verifier: VERIFIER })).json()).token, data.token); assert.equal(count(ctx, 'web_sessions'), 1);
  assert.equal((await exchange({ code, verifier: 'w'.repeat(43) })).status, 403);
  const { token, user } = data, path = '/user/api/magi/sync?epoch=1';
  assert.equal((await (await appCall(ctx, 'GET', '/user/api/session', { token })).json()).user.ref, user.ref);
  const sent = await appCall(ctx, 'POST', path, { token, ref: user.ref, body: { epoch: 1, items: [{ id: 'chat:a', base: 0, body: { v: 1 } }] } });
  assert.equal((await sent.json()).results[0].status, 'ok');
  assert.equal((await appCall(ctx, 'GET', path, { token, ref: 'other' })).status, 409);
  assert.equal((await appCall(ctx, 'GET', path, { ref: user.ref })).status, 401);
  // 同じ人のブラウザから、すべての端末でサインアウトするとアプリも止まる
  await web.signIn(google); assert.equal((await web.send('POST', '/user/api/logout', { body: { all: true } })).status, 200);
  assert.equal((await appCall(ctx, 'GET', path, { token, ref: user.ref })).status, 401);
});

test('アプリ: 入ったときにパスワードの入口が閉じたら知らせ、返事が届かなくても送り直せる', async () => {
  const ctx = setup({ ...APP, ...GUARD }), old = browser(ctx); await old.signIn(by('pwd')); ctx.auth0.methods = [200, [PASSWORD, KEY()]];
  const { back } = await appSignIn(ctx, by('passkey')), code = /code=([A-Za-z0-9_-]{43})$/.exec(back.hash)[1];
  const exchange = async () => { const response = await appCall(ctx, 'POST', '/user/api/app/token', { body: { code, verifier: VERIFIER } }); assert.equal(response.status, 200); return response.json(); };
  const first = await exchange(); assert.equal(first.shut, true); assert.equal((await old.session()).user, null);
  const again = await exchange(); assert.equal(again.token, first.token); assert.equal(again.shut, true);
});

test('アプリ: サインアウト・期限切れの合図・取り消し・受け付けない始め方', async () => {
  const ctx = setup(APP), first = await appSignIn(ctx, google), code = new URLSearchParams(first.back.hash.slice(1)).get('code');
  ctx.env.DB.db.exec('UPDATE login_transactions SET expires_at = 1');
  assert.equal((await appCall(ctx, 'POST', '/user/api/app/token', { body: { code, verifier: VERIFIER } })).status, 403);
  const again = new URLSearchParams((await appSignIn(ctx, google)).back.hash.slice(1)); assert.equal(again.get('account'), 'signed-in');
  const { token } = await (await appCall(ctx, 'POST', '/user/api/app/token', { body: { code: again.get('code'), verifier: VERIFIER } })).json();
  assert.equal((await appCall(ctx, 'POST', '/user/api/logout', { token, body: {} })).status, 200);
  assert.equal((await appCall(ctx, 'POST', '/user/api/app/token', { body: { code: again.get('code'), verifier: VERIFIER } })).status, 403); // サインアウトした後の送り直し
  assert.equal((await (await appCall(ctx, 'GET', '/user/api/session', { token })).json()).user, null);
  for (const query of [{ intent: 'link' }, { method: 'other' }, { challenge: 'short' }]) assert.equal((await appSignIn(ctx, google, query)).back.hash, '#account=failed');
  const web = browser(ctx), start = await web.send('GET', `/user/api/app/start?intent=login&method=google&challenge=${await digest(VERIFIER)}`, { site: 'none' });
  const state = new URL(start.headers.get('Location')).searchParams.get('state');
  const denied = await web.send('GET', `/user/api/callback?error=access_denied&state=${state}`, { site: 'cross-site' });
  assert.equal(denied.headers.get('Location'), ORIGIN + '/user/app#account=denied');
});

test('アプリ: 合い鍵で呼べる API を絞り、Cookie では名乗れず、CORS は開けない', async () => {
  const ctx = setup(APP), web = browser(ctx); await web.signIn(google); const { user } = await web.session();
  const cookie = '__Host-st_session=' + web.jar.get('__Host-st_session');
  const { back } = await appSignIn(ctx, google), code = new URLSearchParams(back.hash.slice(1)).get('code');
  const { token } = await (await appCall(ctx, 'POST', '/user/api/app/token', { body: { code, verifier: VERIFIER } })).json();
  for (const path of ['/user/api/delete', '/user/api/login', '/user/api/meditation', '/user/api/achievements', '/user/api/profile']) assert.equal((await appCall(ctx, 'POST', path, { token, ref: user.ref, body: {} })).status, 403, path);
  // 形の違う合い鍵を付けても、Cookie には戻らない
  assert.equal((await appCall(ctx, 'GET', '/user/api/magi/sync?epoch=1', { cookie, ref: user.ref, token: 'x' })).status, 401);
  const preflight = await worker.fetch(new Request(ORIGIN + '/user/api/magi/sync', { method: 'OPTIONS', headers: { Origin: 'https://localhost', 'Access-Control-Request-Method': 'POST' } }), ctx.env);
  assert.equal(preflight.status, 404); assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), null);
  // 止めている間も、サインアウトさせない
  ctx.env.APP_SIGN_IN = 'false';
  assert.equal((await appCall(ctx, 'GET', '/user/api/session', { token })).status, 503); assert.equal((await appCall(ctx, 'POST', '/user/api/app/token', { body: { code, verifier: VERIFIER } })).status, 503);
  assert.equal((await appSignIn(ctx, google)).back.hash, '#account=failed');
  ctx.env.APP_SIGN_IN = 'true'; assert.equal((await (await appCall(ctx, 'GET', '/user/api/session', { token })).json()).user.ref, user.ref);
});

test('アプリ: 使っている限り続き、1年使わないと終わる。ブラウザは30日・90日のまま', async () => {
  const ctx = setup(APP), db = ctx.env.DB.db, DAY = 864e5, web = browser(ctx); await web.signIn(google);
  const { back } = await appSignIn(ctx, google), code = new URLSearchParams(back.hash.slice(1)).get('code');
  const { token } = await (await appCall(ctx, 'POST', '/user/api/app/token', { body: { code, verifier: VERIFIER } })).json(), hash = await sha256(token);
  const user = async () => (await (await appCall(ctx, 'GET', '/user/api/session', { token })).json()).user;
  const row = () => db.prepare('SELECT used_at, expires_at FROM web_sessions WHERE secret_hash = ?').get(hash);
  // 日を進める代わりに、行の時刻をすべて前にずらす
  const pass = days => db.prepare('UPDATE web_sessions SET created_at = created_at - ?1, used_at = used_at - ?1, expires_at = expires_at - ?1').run(days * DAY);
  const left = () => Math.round((row().expires_at - Date.now()) / DAY);
  assert.equal(left(), 365);
  // 300日あいても続き、使うとまた1年。掃除でも消えない。3年使い続けても同じ
  pass(31); await worker.scheduled({}, ctx.env); assert.equal(count(ctx, 'web_sessions'), 1); assert.equal((await web.session()).user, null);
  for (let i = 0; i < 4; i++) { pass(300); await worker.scheduled({}, ctx.env); assert.ok(await user()); assert.equal(left(), 365); }
  // 1時間以内は書かない
  const before = row(); await user(); assert.deepEqual(row(), before);
  // 端末の一覧にも出て、そこから終わらせられる
  await web.signIn(google); pass(29); const list = await devicesOf(web); assert.equal(list.length, 2); assert.equal((await signOut(web, { id: list.find(item => item.browser === 'app').id })).status, 200); assert.equal(await user(), null);
  // 1年使わないと終わり、掃除で消える
  const again = new URLSearchParams((await appSignIn(ctx, google)).back.hash.slice(1)).get('code'), next = (await (await appCall(ctx, 'POST', '/user/api/app/token', { body: { code: again, verifier: VERIFIER } })).json()).token;
  pass(364); assert.equal((await appCall(ctx, 'GET', '/user/api/magi/sync?epoch=1', { token: next, ref: list && (await (await appCall(ctx, 'GET', '/user/api/session', { token: next })).json()).user.ref })).status, 200);
  pass(365); assert.equal((await (await appCall(ctx, 'GET', '/user/api/session', { token: next })).json()).user, null);
  await pause(); await worker.scheduled({}, ctx.env); assert.equal(count(ctx, 'web_sessions'), 0);
  // 消した会話の印は、アプリの期限と同じ1年残す。認証アプリのコードを入れたブラウザの記録は180日のまま
  const { id } = db.prepare('SELECT id FROM users').get(), put = (app, name, days) => db.prepare('INSERT INTO sync_items (user_id, app, id, rev, body, size, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?)').run(id, app, name, 1000 + days, app === 'magi' ? null : '1', Date.now() - days * DAY);
  put('magi', 'chat:kept', 364); put('magi', 'chat:old', 366); put('app-browser', 'kept', 179); put('app-browser', 'old', 181); await worker.scheduled({}, ctx.env);
  assert.deepEqual(db.prepare("SELECT app, id FROM sync_items WHERE app IN ('magi', 'app-browser') ORDER BY app").all().map(row => [row.app, row.id]), [['app-browser', 'kept'], ['magi', 'chat:kept']]);
  // ブラウザは、使っていても90日
  await web.signIn(google); for (const days of [29, 29, 29]) { pass(days); assert.ok((await web.session()).user); } pass(4); assert.equal((await web.session()).user, null);
});

test('アプリ: 前からの合い鍵は、入り直さずに延びる形へ移る。ブラウザの Cookie とは互いに使えない', async () => {
  const ctx = setup(APP), db = ctx.env.DB.db, DAY = 864e5, web = browser(ctx); await web.signIn(google); const cookie = '__Host-st_session=' + web.jar.get('__Host-st_session');
  const { back } = await appSignIn(ctx, google), code = new URLSearchParams(back.hash.slice(1)).get('code');
  const { token } = await (await appCall(ctx, 'POST', '/user/api/app/token', { body: { code, verifier: VERIFIER } })).json(), hash = await sha256(token);
  const user = async options => (await (await appCall(ctx, 'GET', '/user/api/session', options)).json()).user, left = () => Math.round((db.prepare('SELECT expires_at FROM web_sessions WHERE secret_hash = ?').get(hash).expires_at - Date.now()) / DAY);
  const old = () => db.prepare('UPDATE web_sessions SET created_at = ?1, used_at = ?2, expires_at = ?1 + 90 * 86400000 WHERE secret_hash = ?3').run(Date.now() - 80 * DAY, Date.now(), hash);
  // いま使ったばかりでも、次の1回で移る。端末の名前が無い行も同じ
  for (const named of [true, false]) {
    old(); assert.equal(left(), 10);
    if (named) assert.equal(await user({ cookie: '__Host-st_session=' + token }), null); else db.prepare("DELETE FROM sync_items WHERE app = 'device' AND id = ?").run(hash);
    assert.equal(left(), 10);
    assert.ok(await user({ token })); assert.equal(left(), 365); assert.equal(await user({ cookie: '__Host-st_session=' + token }), null);
  }
  // 開かないままの分も、毎日の片付けで移る。使った日から1年。ブラウザの分は変えない
  old(); db.prepare('UPDATE web_sessions SET used_at = used_at - ? WHERE secret_hash = ?').run(20 * DAY, hash); await worker.scheduled({}, ctx.env); assert.equal(left(), 345);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM web_sessions WHERE expires_at - created_at = 90 * 86400000').get().n, 1);
  // ブラウザの Cookie の値を合い鍵として送っても通らず、期限も延びない
  const secret = web.jar.get('__Host-st_session'), row = () => db.prepare('SELECT used_at, expires_at FROM web_sessions WHERE secret_hash = ?').get(secretHash), secretHash = await sha256(secret), before = row();
  assert.equal(await user({ token: secret }), null); assert.deepEqual(row(), before); assert.ok(await user({ cookie }));
  // 前半だけ（サインインを表すほう）を取り出しても同じ。端末の名前の行が無くても、アプリとは見なさない
  db.exec("DELETE FROM sync_items WHERE app = 'device'"); assert.equal(await user({ token: secret.slice(0, 43) }), null); assert.ok(await user({ cookie })); assert.equal(await user({ cookie: '__Host-st_session=' + secret.slice(0, 43) }), null);
});

const NAME = '__Host-st_session';
// サインイン1つごとの状態（sync_items の app = 'session'）を見て、時刻を前にずらす
const seatOf = async (ctx, value) => { const row = ctx.env.DB.db.prepare("SELECT body FROM sync_items WHERE app = 'session' AND id = ?").get(await sha256(value.slice(0, 43))); return row && JSON.parse(row.body); };
const shiftSeats = (ctx, ms, keys = ['at', 'nextAt', 'until', 'seen']) => { for (const key of keys) ctx.env.DB.db.prepare(`UPDATE sync_items SET body = json_set(body, '$.${key}', json_extract(body, '$.${key}') - ?1) WHERE app = 'session' AND json_extract(body, '$.${key}') IS NOT NULL`).run(ms); };
const eventsOf = async run => { const lines = [], log = console.log; console.log = line => lines.push(line); try { await run(); } finally { console.log = log; } return lines.map(line => { try { return JSON.parse(line); } catch (_) { return {}; } }).filter(row => row.action === 'auto').map(row => row.result); };
const MINUTE = 60_000, HOUR = 60 * MINUTE;

test('Cookie の入れ替え: 1日たつと後ろ半分だけが替わり、期限と CSRF は変わらず、前の値が使われたらサインインを終わらせる', async () => {
  const ctx = setup(), me = browser(ctx), at = who => who.jar.get(NAME), db = ctx.env.DB.db; await me.signIn(google);
  const row = () => ({ ...db.prepare('SELECT secret_hash, created_at, expires_at FROM web_sessions').get() }), before = row(), first = at(me), { csrf } = me; assert.equal(first.length, 86);
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM sync_items').all()).includes(first.slice(43)));
  // 1日たつまでは替えない
  shiftSeats(ctx, 23 * HOUR); await me.session(); assert.equal(at(me), first);
  // 替える。Cookie の期限は、作った日からの残り
  db.prepare('UPDATE web_sessions SET created_at = created_at - ?1, expires_at = expires_at - ?1').run(24 * HOUR); shiftSeats(ctx, 2 * HOUR); const moved = row(), old = browser(ctx); old.jar.set(NAME, first);
  const response = await me.send('GET', '/user/api/session'), second = at(me), left = Number(/Max-Age=(\d+)/.exec(response.headers.getSetCookie()[0])[1]);
  assert.equal(second.slice(0, 43), first.slice(0, 43)); assert.notEqual(second, first); assert.ok(Math.abs(left - 89 * 86400) < 5, String(left)); assert.equal((await response.json()).csrf, csrf);
  assert.deepEqual(row(), moved); assert.equal(moved.secret_hash, before.secret_hash);
  // 渡して1分は、使われても切り替えず、前の値も通す（同時に出た通信や、ディスクに書く前にブラウザが落ちた人。渡し直さない）
  assert.ok((await me.session()).user); await old.session(); assert.equal(at(old), first); assert.ok(old.csrf);
  // 1分たってから使われたら切り替わり、前の値はもう1分だけ通る。開いたままのタブの CSRF も通る
  shiftSeats(ctx, 1.5 * MINUTE); assert.ok((await me.session()).user); assert.equal(at(me), second); assert.ok((await old.session()).user); assert.equal(at(old), first);
  assert.equal((await me.send('POST', '/user/api/magi/sync', { body: { epoch: 1, items: [{ id: 'chat:a', base: 0, body: { a: 1 } }] } })).status, 200);
  shiftSeats(ctx, 2 * MINUTE); assert.ok((await me.session()).user);
  // 1分より後に前の値が来たら、どちらも終わる
  assert.deepEqual(await eventsOf(async () => assert.equal((await old.session()).user, null)), ['old-cookie-out']); assert.equal(old.jar.has(NAME), false);
  const told = await me.session(); assert.deepEqual([told.user, told.why, told.ended], [null, 'safety', undefined]); assert.equal((await me.session()).why, undefined); // 理由を1回だけ知らせる
  // 印だけが、最後に使ってから7日残る。状態と端末の名前は、その日のうちに消える
  const kept = () => [count(ctx, 'web_sessions'), db.prepare("SELECT COUNT(*) AS n FROM sync_items WHERE app IN ('session', 'device')").get().n]; await worker.scheduled({}, ctx.env); assert.deepEqual(kept(), [1, 0]);
  db.prepare('UPDATE web_sessions SET used_at = used_at - ?').run(8 * 24 * HOUR); await worker.scheduled({}, ctx.env); assert.deepEqual(kept(), [0, 0]);
  // 入り直せる。残った状態は、毎日の片付けで消える
  assert.equal(await me.signIn(google), 'signed-in'); await worker.scheduled({}, ctx.env); assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sync_items WHERE app = 'session'").get().n, 1); assert.ok((await me.session()).user);
});

test('Cookie の入れ替え: 返事が届かなくても締め出さず、同時の通信には1つだけ渡し、知らない値は断る', async () => {
  const ctx = setup(), me = browser(ctx), at = who => who.jar.get(NAME); await me.signIn(google); const first = at(me), keep = value => { const one = browser(ctx); one.jar.set(NAME, value); return one; };
  // 返事が届かなかった人は、前の値のまま使い続け、1分たつと別の値を受け取る
  shiftSeats(ctx, 25 * HOUR); const lost = keep(first); assert.ok((await lost.session()).user); const never = at(lost); assert.notEqual(never, first);
  assert.ok((await me.session()).user); assert.equal(at(me), first); shiftSeats(ctx, 2 * MINUTE); assert.ok((await me.session()).user); const second = at(me); assert.ok(second !== first && second !== never);
  // 新しい値を使ったあとに、前の値に戻っても続く（ブラウザが落ちて、新しい値が残らなかったとき）
  { const back = keep(first); assert.ok((await back.session()).user); assert.equal(at(back), first); }
  // 替えたすぐあとなら、前に渡した値が遅れて届いて使われても、終わらせない
  assert.ok((await keep(never).session()).user); assert.ok((await me.session()).user); shiftSeats(ctx, 2 * MINUTE); assert.ok((await me.session()).user); assert.equal(at(me), second);
  // 何日も届かなくても続く
  shiftSeats(ctx, 25 * HOUR); const slow = keep(second); for (let i = 0; i < 3; i++) { const one = keep(second); assert.ok((await one.session()).user); assert.notEqual(at(one), second); shiftSeats(ctx, 26 * HOUR); }
  // 同時に5つ届いたら、新しい値を受け取るのは1つ。どれも通る
  const many = Array.from({ length: 5 }, () => keep(second)), users = await Promise.all(many.map(one => one.session())); assert.ok(users.every(one => one.user)); const got = many.map(at).filter(value => value !== second); assert.equal(got.length, 1);
  const wins = Array.from({ length: 5 }, () => keep(got[0])); assert.ok((await Promise.all(wins.map(one => one.session()))).every(one => one.user)); assert.ok((await slow.session()).user);
  // 後ろ半分が違う値・長さが違う値
  for (const value of [got[0] + 'x', got[0].slice(0, 60)]) assert.equal((await keep(value).session()).user, null); assert.ok((await keep(got[0]).session()).user);
  assert.equal((await keep(got[0].slice(0, 43) + 'x'.repeat(43)).session()).user, null); assert.equal((await keep(got[0]).session()).user, null);
});

test('Cookie の入れ替え: 入れ替えを始める前の Cookie も、入り直さずに新しい形へ移る', async () => {
  const ctx = setup(), me = browser(ctx); await me.signIn(google); const first = me.jar.get(NAME).slice(0, 43), { csrf } = me;
  ctx.env.DB.db.exec("DELETE FROM sync_items WHERE app = 'session'"); me.jar.set(NAME, first);
  const other = browser(ctx); other.jar.set(NAME, first); const [a, b] = await Promise.all([me.session(), other.session()]); assert.ok(a.user && b.user);
  assert.deepEqual([me, other].map(one => one.jar.get(NAME).length).sort(), [43, 86]); const [ahead, behind] = me.jar.get(NAME).length === 86 ? [me, other] : [other, me];
  shiftSeats(ctx, 1.5 * MINUTE); assert.ok((await ahead.session()).user); assert.equal(ahead.csrf, csrf); assert.ok((await behind.session()).user); // 切り替えてすぐは、前の形も通る
  shiftSeats(ctx, 2 * MINUTE); assert.equal((await behind.session()).user, null); assert.equal((await ahead.session()).user, null);
});

test('Cookie の入れ替え: 守りに関わる変更のあとは1日を待たずに替え、裏の同期の返事では替えず、続けて替えても遅れた通信を締め出さない', async () => {
  const ctx = setup(MANAGEMENT), me = browser(ctx), at = () => me.jar.get(NAME), db = ctx.env.DB; await me.signIn(google); let value = at();
  const moved = () => { const now = at() !== value; value = at(); return now; }, link = async (method, claims) => assert.equal(await me.finish(await me.start({ intent: 'link', method }), claims), 'linked');
  shiftSeats(ctx, 25 * HOUR, ['at']); assert.equal((await me.send('GET', '/user/api/magi/sync?epoch=1')).status, 200); assert.equal(moved(), false); await me.session(); assert.equal(moved(), true);
  // 替えてすぐの変更では、2つ前の値が残らないように、1分待ってから替える
  const early = browser(ctx); early.jar.set(NAME, value); await me.session(); await link('passkey', passkey); assert.equal(moved(), false); await me.session(); assert.equal(moved(), false); assert.ok((await early.session()).user);
  shiftSeats(ctx, 2 * MINUTE); await me.session(); assert.equal(moved(), true); await me.session(); shiftSeats(ctx, 2 * MINUTE);
  // 変更している間に、裏の確認が状態を書き換えていても替える
  assert.equal((await me.start({ intent: 'link', method: 'passkey' })).status, 409);
  const prepare = db.prepare; let once = true; ctx.env.AUTH0_GITHUB_CONNECTION = 'gh'; value = at();
  db.prepare = sql => { if (once && sql.startsWith('INSERT INTO identities')) { once = false; db.db.exec("UPDATE sync_items SET body = json_set(body, '$.seen', 1 + json_extract(body, '$.seen')) WHERE app = 'session'"); } return prepare(sql); };
  await link('github', { sub: 'github|7', name: 'x' }); db.prepare = prepare; assert.equal(once, false); assert.equal(moved(), true); assert.ok((await me.session()).user);
  // 新しい値を初めて使う通信が変更で、切り替えを書く前に状態が変わっても替える
  shiftSeats(ctx, 25 * HOUR); await me.session(); value = at(); once = true; shiftSeats(ctx, 2 * MINUTE);
  db.prepare = sql => { if (once && sql.startsWith('UPDATE sync_items SET body = ?3')) { once = false; db.db.exec("UPDATE sync_items SET body = json_set(body, '$.seen', 1 + json_extract(body, '$.seen')) WHERE app = 'session'"); } return prepare(sql); };
  assert.equal((await me.send('POST', '/user/api/devices/sign-out', { body: { all: true } })).status, 200); db.prepare = prepare; assert.equal(once, false); assert.equal(moved(), true); assert.ok((await me.session()).user); assert.ok((await me.session()).user);
});

test('Cookie の入れ替え: リカバリーコードを見せるページでも、リカバリーコードを作ったあとでも替える', async () => {
  const ctx = setup(RESCUE), me = browser(ctx), at = () => me.jar.get(NAME); await me.signIn(google); shiftSeats(ctx, 2 * MINUTE); let value = at();
  ctx.auth0.methods = [200, [NEWKEY()]]; assert.match(await me.finish(await me.start({ intent: 'link', method: 'passkey' }), KEYED), /^linked/); assert.ok(me.saved); assert.notEqual(at(), value); assert.ok((await me.session()).user);
  shiftSeats(ctx, 2 * MINUTE); await me.session(); shiftSeats(ctx, 2 * MINUTE); value = at(); await proveCodes(me, google); assert.equal(at(), value); await makeCodes(me); assert.notEqual(at(), value); assert.ok((await me.session()).user);
});

test('Cookie の入れ替え: 止めると、替えず、前の値でも終わらせない。戻せば続きから', async () => {
  const ctx = setup(), me = browser(ctx); await me.signIn(google); const first = me.jar.get(NAME), old = browser(ctx); old.jar.set(NAME, first);
  shiftSeats(ctx, 25 * HOUR); await me.session(); shiftSeats(ctx, 1.5 * MINUTE); await me.session(); const second = me.jar.get(NAME); assert.notEqual(second, first); shiftSeats(ctx, 25 * HOUR);
  ctx.env.COOKIE_TURN = 'false'; assert.ok((await old.session()).user); assert.ok((await me.session()).user); assert.equal(me.jar.get(NAME), second); assert.equal(old.jar.get(NAME), first);
  delete ctx.env.COOKIE_TURN; assert.ok((await me.session()).user); assert.notEqual(me.jar.get(NAME), second); assert.equal((await old.session()).user, null);
  // 止めている間に入った人は、前の版でも読める形。動かすと、入り直さずに移る
  ctx.env.COOKIE_TURN = 'false'; const plain = browser(ctx); await plain.signIn(google); const value = plain.jar.get(NAME); assert.equal(value.length, 43); assert.ok((await plain.session()).user); assert.equal(plain.jar.get(NAME), value);
  delete ctx.env.COOKIE_TURN; assert.ok((await plain.session()).user); assert.equal(plain.jar.get(NAME).length, 86); assert.ok((await plain.session()).user);
});

test('Cookie の入れ替え: 30日・90日の期限は延びず、アプリの合い鍵は入れ替えない', async () => {
  const ctx = setup(APP), db = ctx.env.DB.db, me = browser(ctx); await me.signIn(google);
  const pass = days => { db.prepare('UPDATE web_sessions SET created_at = created_at - ?1, used_at = used_at - ?1, expires_at = expires_at - ?1').run(days * 24 * HOUR); shiftSeats(ctx, days * 24 * HOUR); };
  for (let i = 0, value = ''; i < 8; i++) { pass(11); assert.ok((await me.session()).user, String(i)); assert.notEqual(me.jar.get(NAME), value); value = me.jar.get(NAME); }
  pass(3); assert.equal((await me.session()).user, null);
  await me.signIn(google); pass(31); assert.equal((await me.session()).user, null);
  const { back } = await appSignIn(ctx, google), code = new URLSearchParams(back.hash.slice(1)).get('code'), { token } = await (await appCall(ctx, 'POST', '/user/api/app/token', { body: { code, verifier: VERIFIER } })).json();
  assert.equal((await seatOf(ctx, token)).by, 'google'); shiftSeats(ctx, 48 * HOUR); const response = await appCall(ctx, 'GET', '/user/api/session', { token }); assert.ok((await response.json()).user); assert.deepEqual(response.headers.getSetCookie(), []); assert.equal((await seatOf(ctx, token)).cur, undefined);
});

test('Auth0 への1日1回の確認: 止めた人・消えた人のサインインを終わらせ、入った方法だけを見て、聞けなければ終わらせない', async () => {
  const start = async (claims = google) => { const ctx = setup({ ...MANAGEMENT, ...APP }), me = browser(ctx); await me.signIn(google); await me.finish(await me.start({ intent: 'link', method: 'passkey' }), passkey); const pc = browser(ctx); await pc.signIn(claims); ctx.auth0.states = { 'google-oauth2|1': {}, 'auth0|1': {} }; ctx.auth0.seen = []; return [ctx, pc, me]; };
  const user = async who => (await who.session()).user;
  { // 1日たつまで聞かず、たったら1回だけ聞く
    const [ctx, pc] = await start(); assert.ok(await user(pc)); shiftSeats(ctx, 23 * HOUR, ['seen']); assert.ok(await user(pc)); assert.deepEqual(ctx.auth0.seen, []);
    shiftSeats(ctx, 2 * HOUR, ['seen']); assert.ok(await user(pc)); assert.ok(await user(pc)); assert.deepEqual(ctx.auth0.seen, ['google-oauth2|1']);
    shiftSeats(ctx, 25 * HOUR, ['seen']); const others = Array.from({ length: 4 }, () => { const one = browser(ctx); one.jar.set(NAME, pc.jar.get(NAME)); return one; }); await Promise.all(others.map(user)); assert.equal(ctx.auth0.seen.length, 2); // 同時に開いても1回
  }
  for (const [state, result] of [[{ blocked: true }, 'auth0-blocked-out'], [404, 'auth0-gone-out']]) { // その方法で入った端末だけが終わる
    const [ctx, pc, me] = await start(passkey), other = browser(ctx); await other.signIn(passkey); ctx.auth0.states['auth0|1'] = state; shiftSeats(ctx, 25 * HOUR, ['seen']);
    assert.ok(await user(me)); assert.deepEqual(ctx.auth0.seen, ['google-oauth2|1']); // Google で入った画面は、そのまま
    assert.deepEqual(await eventsOf(() => user(pc)), [result]); { const { user: now, why } = await pc.session(); assert.deepEqual([now, why], [null, 'safety']); } assert.equal(await user(other), null); assert.ok(await user(me)); assert.equal(count(ctx, 'users'), 1); assert.equal(count(ctx, 'identities'), 2);
  }
  { // アプリも同じ
    const [ctx] = await start(), { back } = await appSignIn(ctx, google), code = new URLSearchParams(back.hash.slice(1)).get('code'), { token } = await (await appCall(ctx, 'POST', '/user/api/app/token', { body: { code, verifier: VERIFIER } })).json(), ask = async () => (await (await appCall(ctx, 'GET', '/user/api/session', { token })).json()).user;
    assert.ok(await ask()); assert.deepEqual(ctx.auth0.seen, []); ctx.auth0.states['google-oauth2|1'] = { blocked: true }; shiftSeats(ctx, 25 * HOUR, ['seen']); await ask(); assert.equal(await ask(), null);
  }
  for (const failed of [500, 429, 401]) { // 聞けなければ、そのまま。1時間たってから、もう一度聞く
    const [ctx, pc] = await start(); ctx.auth0.states['google-oauth2|1'] = failed; shiftSeats(ctx, 25 * HOUR, ['seen']); assert.ok(await user(pc)); const asked = ctx.auth0.seen.length; assert.ok(asked > 0); assert.ok(await user(pc)); assert.equal(ctx.auth0.seen.length, asked);
    ctx.auth0.states['google-oauth2|1'] = { blocked: true }; shiftSeats(ctx, 59 * MINUTE, ['seen']); assert.ok(await user(pc)); assert.equal(ctx.auth0.seen.length, asked); shiftSeats(ctx, 2 * MINUTE, ['seen']); await user(pc); assert.equal(await user(pc), null);
  }
  { // 聞いている間に本人が外した方法の404では、終わらせない
    const [ctx, pc] = await start(), real = globalThis.fetch; shiftSeats(ctx, 25 * HOUR, ['seen']); ctx.auth0.states['google-oauth2|1'] = 404;
    globalThis.fetch = async (...args) => { const response = await real(...args); if (String(args[0]).includes('/users/google')) ctx.env.DB.db.exec("DELETE FROM identities WHERE method = 'google'"); return response; };
    assert.ok(await user(pc)); globalThis.fetch = real; assert.deepEqual(ctx.auth0.seen, ['google-oauth2|1']); assert.ok(await user(pc));
  }
  { // どれで入ったか分からない前からの分は、どの方法も止まっているときだけ
    const [ctx, pc] = await start(), forget = () => ctx.env.DB.db.exec("UPDATE sync_items SET body = json_remove(body, '$.by', '$.seen') WHERE app = 'session'");
    ctx.auth0.states['google-oauth2|1'] = { blocked: true }; forget(); assert.ok(await user(pc)); assert.ok(await user(pc)); assert.deepEqual(ctx.auth0.seen.sort(), ['auth0|1', 'google-oauth2|1']);
    ctx.auth0.states['auth0|1'] = 404; forget(); await user(pc); assert.equal(await user(pc), null);
  }
  { // パスワードを変えていれば、変える前からのサインインが終わる。変えたあとに入った分は残る
    const [ctx, pc] = await start(passkey), changed = Date.now() - HOUR, old = browser(ctx); await old.signIn(passkey); ctx.env.DB.db.prepare('UPDATE web_sessions SET created_at = created_at - ?1, expires_at = expires_at - ?1 WHERE secret_hash = ?2').run(2 * HOUR, await sha256(old.jar.get(NAME).slice(0, 43)));
    ctx.auth0.states['auth0|1'] = { last_password_reset: new Date(changed).toISOString() }; shiftSeats(ctx, 25 * HOUR, ['seen']); assert.ok(await user(pc)); assert.ok(await user(pc));
    ctx.env.DB.db.exec("UPDATE sync_items SET updated_at = updated_at - 60000 WHERE app = 'password' AND id = 'reset'"); assert.deepEqual(await old.session().then(({ user, ended }) => [user, ended]), [null, true]); assert.ok(await user(pc)); // 画面で理由を知らせる
    const marks = () => ctx.env.DB.db.prepare("SELECT COUNT(*) AS n FROM sync_items WHERE app = 'password' AND id = 'reset'").get().n; assert.equal(marks(), 0); shiftSeats(ctx, 25 * HOUR, ['seen']); await user(pc); assert.equal(marks(), 0); // 済んだら、もう聞き直さない
  }
  { // 止めた人が、コードを待っている途中の分からも入れない
    const ctx = setup({ ...CODE, TOTP_KEY: '1'.repeat(64) }), me = browser(ctx), half = async () => { const one = browser(ctx); assert.equal(await one.finish(await one.start(), PWD), '/user/code?s=sent'); return [one, { code: /\n(\d{6})\n/.exec(ctx.auth0.mails.at(-1).text)[1] }]; }; await me.signIn(PWD);
    const [a, first] = await half(); ctx.auth0.states = { 'auth0|1': { blocked: true } }; assert.equal(where(await codeAnswer(a, first)), '/user/code?s=expired');
    ctx.auth0.states = null; const [b, second] = await half(); ctx.auth0.states = { 'auth0|1': { blocked: true } }; shiftSeats(ctx, 25 * HOUR, ['seen']); await user(me); assert.equal(await user(me), null); ctx.auth0.states = null; assert.equal(where(await codeAnswer(b, second)), '/user/code?s=expired');
    // 認証アプリを登録した、Google の人も同じ
    const app = setup(TOTP), him = browser(app); app.auth0.emails['google-oauth2|1'] = 'g@example.com'; const { secret } = await withGoogleApp(app, him), pc = browser(app); assert.equal(await pc.finish(await pc.start(), google), '/user/code?s=app');
    app.auth0.states = { 'google-oauth2|1': { blocked: true } }; assert.equal(where(await codeAnswer(pc, { code: appCode(secret) })), '/user/code?s=expired'); assert.equal((await pc.session()).user, null);
  }
  { // Management API の鍵が無ければ聞かない。画面は、返事を待たない
    const plain = setup(), one = browser(plain); await one.signIn(google); shiftSeats(plain, 25 * HOUR, ['seen']); assert.ok(await user(one));
    const [ctx, pc] = await start(), waits = []; shiftSeats(ctx, 25 * HOUR, ['seen']); let free; const gate = new Promise(done => { free = done; }), real = globalThis.fetch; globalThis.fetch = async (...args) => { await gate; return real(...args); };
    const response = await worker.fetch(new Request(ORIGIN + '/user/api/session', { headers: { Cookie: `${NAME}=${pc.jar.get(NAME)}`, 'Sec-Fetch-Site': 'same-origin' } }), ctx.env, { waitUntil: work => waits.push(work) });
    assert.ok((await response.json()).user); assert.ok(waits.length); assert.deepEqual(ctx.auth0.seen, []); free(); await Promise.all(waits); assert.deepEqual(ctx.auth0.seen, ['google-oauth2|1']); globalThis.fetch = real;
  }
});

test('Management API のトークンは、メモリで使い回し、使えなくなっていたら1回だけ取り直す', async () => {
  const env = { AUTH0_TENANT_DOMAIN: 'kept.example.test', AUTH0_MGMT_CLIENT_ID: 'k', AUTH0_MGMT_CLIENT_SECRET: 's' }, real = globalThis.fetch; let made = 0, good = 1; const used = [];
  globalThis.fetch = async (url, init) => { if (String(url).endsWith('/oauth/token')) return Response.json({ access_token: 't' + ++made, scope: 'read:users', expires_in: 86400 }); used.push(init.headers.Authorization); return init.headers.Authorization === 'Bearer t' + good ? Response.json({}) : new Response('x', { status: 401 }); };
  try {
    for (let i = 0; i < 3; i++) { const call = await management(env); assert.ok(call.can('read:users')); assert.deepEqual(await userState(call, 'a|1'), { blocked: false, reset: 0, created: 0, email: '' }); } assert.equal(made, 1);
    good = 2; assert.equal((await (await management(env))('GET', 'a|1')).status, 200); assert.equal(made, 2); assert.equal((await (await management(env))('GET', 'a|1')).status, 200); assert.equal(made, 2);
    good = 3; const call = await management(env); assert.deepEqual((await Promise.all([1, 2, 3].map(n => call('GET', 'a|' + n)))).map(one => one.status), [200, 200, 200]); assert.equal(made, 3); // 同時に断られても、取り直すのは1回
    used.length = 0; good = 9; assert.equal((await (await management(env))('GET', 'a|1')).status, 401); assert.equal(made, 4); assert.equal(used.length, 2); // 取り直しても断られたら、そのまま返す
  } finally { globalThis.fetch = real; }
});

test('アプリ: 始める入口は、ページの移動だけで開き、回数はブラウザのサインインと分ける', async () => {
  const ctx = setup(APP), path = `/user/api/app/start?intent=login&method=google&challenge=${await digest(VERIFIER)}`;
  const open = headers => worker.fetch(new Request(ORIGIN + path, { headers: { 'CF-Connecting-IP': '192.0.2.9', ...headers } }), ctx.env);
  for (const [mode, dest] of [['no-cors', 'image'], ['cors', 'empty'], ['navigate', 'iframe']]) assert.equal((await open({ 'Sec-Fetch-Mode': mode, 'Sec-Fetch-Dest': dest })).status, 403);
  assert.equal(count(ctx, 'login_transactions'), 0);
  assert.equal((await open({ 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' })).status, 303);
  assert.deepEqual(ctx.env.DB.db.prepare('SELECT key FROM counters').all().map(row => row.key.split(':')[0]), ['app-login']);
});

test('MAGI の Web アプリから始めたサインインは、MAGI の画面へ戻す', async () => {
  const ctx = setup(), me = browser(ctx);
  const finish = async (body, change = state => state) => {
    const url = await me.start(body), code = 'c' + Math.random(); ctx.codes.set(code, { nonce: url.searchParams.get('nonce'), auth_time: nowSeconds(), ...google });
    return (await me.send('GET', `/user/api/callback?code=${code}&state=${change(url.searchParams.get('state'))}`, { site: 'cross-site' })).headers.get('Location');
  };
  assert.equal(await finish({ intent: 'login', method: 'google', page: 'magi' }), ORIGIN + '/magi-app/www/#account=created');
  assert.equal(await finish({ intent: 'login', method: 'google' }), ORIGIN + '/#account=signed-in');
  // 印を書き換えた state は通らない
  assert.equal(await finish({ intent: 'login', method: 'google' }, state => state + '.app.' + 'x'.repeat(43)), ORIGIN + '/user/app#account=expired');
  assert.equal(await finish({ intent: 'login', method: 'google' }, state => state + '.toString'), ORIGIN + '/#account=expired');
  assert.equal((await me.start({ intent: 'login', page: 'toString' })).status, 400);
});

test('アプリとWebアプリ: メールのコードのあとは、始めた画面へ戻す', async () => {
  const ctx = setup({ ...CODE, ...APP }), pwd = { ...passkey, [VIA]: 'pwd' }, code = () => /\n(\d{6})\n/.exec(ctx.auth0.mails.at(-1).text)[1];
  await browser(ctx).signIn(pwd);
  const { web, back } = await appSignIn(ctx, pwd, { method: 'passkey' });
  assert.equal(back.pathname + back.search, '/user/code?s=sent&p=app');
  assert.match(await (await web.send('GET', '/user/code?s=sent&p=app')).text(), /action="\/user\/code\?p=app"[\s\S]*href="\/user\/app#account=denied"/);
  assert.equal(where(await codeAnswer(web, { code: 'x' }, { query: '?p=app' })), '/user/code?s=wrong&p=app');
  const [, ticket] = /^\/user\/app#account=signed-in&code=([A-Za-z0-9_-]{43})$/.exec(where(await codeAnswer(web, { code: code() }, { query: '?p=app' })));
  assert.equal((await web.session()).user, null); // ブラウザはサインインさせない
  const response = await appCall(ctx, 'POST', '/user/api/app/token', { body: { code: ticket, verifier: VERIFIER } }); assert.equal(response.status, 200); assert.ok((await response.json()).token);
  assert.equal((await appSignIn(ctx, pwd, { method: 'passkey' })).back.pathname, '/user/code'); // ほかのブラウザ
  const magi = browser(ctx); await magi.finish(await magi.start({ intent: 'login', page: 'magi' }), pwd);
  assert.equal(where(await codeAnswer(magi, { code: code() })), '/magi-app/www/#account=signed-in');
});

test('アプリへ戻るページは、外の資産を読まず、アプリを名指しで開く', async () => {
  const ctx = setup(), response = await browser(ctx).send('GET', '/user/app', { site: 'none' }), html = await response.text();
  assert.match(response.headers.get('Content-Security-Policy'), /default-src 'none'[\s\S]*form-action 'none'/);
  assert.equal(response.headers.get('Cross-Origin-Opener-Policy'), 'same-origin');
  assert.doesNotMatch(html, /src=|https?:|#15803d|999px/);
  const scripts = [...html.matchAll(/<script nonce="([^"]+)">([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 2);
  const script = scripts[1][2], link = { href: '' }, code = 'c'.repeat(43);
  const run = hash => { link.href = 'old'; vm.runInNewContext(script, { navigator: { language: 'ja' }, history: { replaceState() {} }, location: { hash, host: 'tk.st', pathname: '/user/app' }, document: { querySelector: () => link } }); return link.href; };
  assert.equal(run('#account=signed-in&code=' + code), 'intent://tk.st/user/app?account=signed-in&code=' + code + '#Intent;scheme=https;package=st.tk.magi;end');
  assert.equal(run('#account=signed-in;package=evil'), 'old');
});

test('記録: サインインと変える操作だけを、個人情報を書かずに残す', async () => {
  const config = read('workers/accounts/wrangler.toml');
  assert.match(config, /\[observability\]\nenabled = true\nredact_query_string = true /);
  assert.match(config, /\[observability\.logs\]\nenabled = true\nhead_sampling_rate = 1\ninvocation_logs = false\n/); // 通信ごとの記録には、IP アドレスと code が入る
  const lines = [], before = console.log; console.log = (...words) => lines.push(words.join(' '));
  const events = () => lines.splice(0).filter(line => line.startsWith('{')).map(line => JSON.parse(line));
  try {
    const ctx = setup(), me = browser(ctx, '192.0.2.77'), other = browser(ctx, '192.0.2.78');
    assert.equal(await me.finish(await me.start({ intent: 'signup' }), google), 'created'); await me.session();
    const id = ctx.env.DB.db.prepare('SELECT id FROM users').get().id, all = lines.join('\n');
    const list = events(), last = list.at(-1);
    assert.deepEqual(list.map(row => row.action), ['POST /user/api/login', 'GET /user/api/callback']);
    assert.deepEqual([last.event, last.result, last.status, last.user, last.app], ['account', 'created', 303, id, false]);
    assert.match(last.from, /^[A-Za-z0-9_-]{43}$/); assert.equal(list[0].from, last.from); assert.equal(list[0].user, null);
    for (const secret of ['192.0.2.77', 'code=', 'state=', google.name, me.jar.get('__Host-st_session')]) assert.ok(!all.includes(secret), secret);
    // 開くだけの操作は書かない
    await me.send('GET', '/user/api/session'); assert.deepEqual(events(), []);
    // 断ったときは、理由の名前が残る
    await me.send('POST', '/user/api/logout', { body: {}, headers: { 'X-ST-CSRF': 'x' } }); assert.deepEqual(events().map(row => [row.result, row.status, row.user]), [['invalid_csrf', 403, id]]);
    await other.send('POST', '/user/api/logout', { body: {} }); const [stranger] = events(); assert.deepEqual([stranger.result, stranger.user], ['signed_out', null]); assert.notEqual(stranger.from, last.from);
    await me.send('POST', '/user/api/logout', { body: {} }); assert.deepEqual(events().map(row => [row.result, row.user]), [['this-out', id]]);
    // 結果を本文だけで返す操作も、したことが分かる語で残す
    await me.finish(await me.start({ intent: 'login' }), google); await me.session(); lines.length = 0;
    await me.send('POST', '/user/api/devices/sign-out', { body: { others: true } }); await me.send('POST', '/user/api/devices/sign-out', { body: { id: 'none' } });
    assert.deepEqual(events().map(row => row.result), ['others-out', 'already-out']);
    // 本人確認を途中でやめたときも、誰の、何のためのものかが残る
    const asked = await me.start({ intent: 'link', method: 'passkey' }); await me.send('GET', `/user/api/callback?error=access_denied&state=${asked.searchParams.get('state')}`, { site: 'cross-site' });
    assert.deepEqual(events().map(row => [row.intent, row.result, row.user]), [['link', 'ok', id], ['link', 'denied', id]]);
    await me.send('POST', '/user/api/logout', { body: { all: true } }); assert.deepEqual(events().map(row => row.result), ['all-out']);
    // 残せなくても、操作は止めない
    console.log = () => { throw new Error('full'); };
    assert.equal((await other.send('POST', '/user/api/logout', { body: {} })).status, 401);
  } finally { console.log = before; }
});

test('管理画面は共通 CSS を使い、配色の重複と読みづらい警告を検出する', () => {
  const html = read('index.html'), css = read('account/account.css'), common = sampleCss(html);
  assert.match(read('account/index.html'), /theme\.js\?v=\d+_\d+"><\/script>\s*<link rel="stylesheet" href="\/design\/system\.css">\s*<link rel="stylesheet" href="\/account\/account\.css\?v=/);
  assert.match(read('_headers').split('/account/*')[1].split(/\r?\n\S/)[0], /Cross-Origin-Opener-Policy: same-origin/);
  for (const [key, vars] of Object.entries(palettes(html))) {
    const [mode, accent] = key.split('・');
    if (accent === 'green') continue;
    const selector = `[data-theme="${mode === '暗' ? 'dark' : 'light'}"][data-accent="${accent}"]`;
    const rule = common.split(selector)[1]?.split('}')[0];
    for (const prop of ['--primary-color', '--primary-bg', '--primary-bg-hover']) assert.ok(rule?.includes(prop + ': ' + vars[prop]), key + prop);
  }
  assert.deepEqual(accountFindings(html, css), []);
  for (const extra of [':root { --focus-ring: none }', '[data-accent="red"] { display: block }', '.x { --local: #fff }',
    '#account-options .account-alert.is-error { color: var(--error-color) }',
    '#account-options .account-button.danger { color: var(--on-error); background: var(--error-color) }']) {
    assert.ok(accountFindings(html, css + extra).length, extra);
  }
});

test('管理画面の初期描画: ZEN はタブの印だけで決まり、保存禁止でも端末の明暗と言語に従う', () => {
  const script = new vm.Script(read('account/theme.js'));
  function initial(local, tab, dark) {
    const root = { dataset: {} }, meta = {};
    const storage = values => ({ getItem: key => values[key] ?? null });
    script.runInNewContext({
      document: { documentElement: root, querySelector: () => meta }, navigator: { language: 'ja-JP' },
      localStorage: storage(local), sessionStorage: storage(tab),
      matchMedia: () => ({ matches: dark, addEventListener() {} }), addEventListener() {},
    });
    return [root.lang, root.dataset, meta.content];
  }
  assert.deepEqual(initial(null, null, true), ['ja', { theme: 'dark', accent: 'green' }, '#181d21']);
  assert.deepEqual(initial({ 'tk.accent': 'zen' }, { 'tk.zen': '0' }, false), ['ja', { theme: 'light', accent: 'green' }, '#f5f7f8']);
  assert.deepEqual(initial({ 'tk.language': 'en', magi_color_mode: 'light', 'tk.accent': 'pink' }, { 'tk.zen': '1' }, true),
    ['en', { theme: 'light', accent: 'zen', zen: '' }, '#f3efe5']);
});

test('アカウント管理ページ（/account/）: 認証アプリ操作の 401・未保存確認・リカバリーコード画面の再描画抑止と計測非搭載を守る', () => {
  const manageHtml = read('account/index.html');
  const manageJs = read('account/account.js');
  // 計測スクリプト・外部スクリプト・インラインスクリプト・インラインスタイルを一切持たない（厳格 CSP 準拠）
  const scripts = [...manageHtml.matchAll(/<script\b[^>]*>/gi)].map(m => m[0]);
  assert.ok(scripts.length > 0 && scripts.every(tag => /src="\/account\//.test(tag)), JSON.stringify(scripts));
  assert.doesNotMatch(manageHtml, /https?:\/\//i);
  assert.doesNotMatch(manageHtml, /<style\b|\bstyle=/i);
  const pair = manageJs.slice(manageJs.indexOf('async function accountPair('), manageJs.indexOf('async function accountReceive('));
  const codes = manageJs.slice(manageJs.indexOf('const accountNewCodes ='), manageJs.indexOf('const accountRemoveApp ='));
  const remove = manageJs.slice(manageJs.indexOf('const accountRemoveApp ='), manageJs.indexOf('const removedNotes ='));
  assert.match(pair, /catch \(error\) \{\s*if \(error\.status === 401\) throw error;/);
  assert.match(codes, /if \(error\.status === 401\) throw error;/);
  assert.match(remove, /if \(error\.status === 401\) throw error;/);
  assert.match(remove, /if \(!error\.status\)[\s\S]*accountRequest\('GET', 'passkey'\)/);
  const unsaved = manageJs.slice(manageJs.indexOf('const accountUnsaved ='), manageJs.indexOf('const accountLeave ='));
  assert.match(unsaved, /accountApp\?\.secret && !accountBusy && accountView === 'confirm-totp-add'/);
  const render = manageJs.slice(manageJs.indexOf('function renderAccount('), manageJs.indexOf('const refocus ='));
  assert.match(render, /'totp-saved'[\s\S]*\.account-codes/);
});

test('認証ハードニング: ui_locales と /user/code の言語同期・/account/ 戻り先・定数時間比較', async () => {
  const ctx = setup({ ...CODE, ...APP }), me = browser(ctx);
  // 無効な言語は 400
  assert.equal((await me.start({ intent: 'login', method: 'google', lang: 'fr' })).status, 400);
  // /account/ 戻り先 + ui_locales=ja
  const url = await me.start({ intent: 'login', method: 'google', page: 'account', lang: 'ja' });
  assert.equal(url.searchParams.get('ui_locales'), 'ja');
  const code = 'c' + Math.random(); ctx.codes.set(code, { nonce: url.searchParams.get('nonce'), auth_time: nowSeconds(), ...google });
  const done = await me.send('GET', `/user/api/callback?code=${code}&state=${encodeURIComponent(url.searchParams.get('state'))}`, { site: 'cross-site' });
  assert.equal(done.headers.get('Location'), ORIGIN + '/account/#account=created');
  // パスワードログイン時の /user/code にも選んだ言語（lang=en）を引き継ぐ（Accept-Language が ja でも英語になる）
  const pwd = { ...passkey, [VIA]: 'pwd' };
  const first = browser(ctx); await first.signIn(pwd);
  const second = browser(ctx);
  const u2 = await second.start({ intent: 'login', method: 'passkey', page: 'account', lang: 'en' });
  assert.equal(u2.searchParams.get('ui_locales'), 'en');
  const c2 = 'c' + Math.random(); ctx.codes.set(c2, { nonce: u2.searchParams.get('nonce'), auth_time: nowSeconds(), ...pwd });
  const asked = await second.send('GET', `/user/api/callback?code=${c2}&state=${encodeURIComponent(u2.searchParams.get('state'))}`, { site: 'cross-site' });
  assert.equal(asked.headers.get('Location'), ORIGIN + '/user/code?s=sent&p=account&l=en');
  const viewHtml = await (await second.send('GET', '/user/code?s=sent&p=account&l=en', { headers: { 'Accept-Language': 'ja' } })).text();
  assert.match(viewHtml, /<html lang="en">[\s\S]*Enter the code from your email/);
  // timingSafeEqual の基本動作
  const { timingSafeEqual } = await import(new URL('workers/accounts/src/util.js', root));
  assert.equal(timingSafeEqual('abc123', 'abc123'), true);
  assert.equal(timingSafeEqual('abc123', 'abc124'), false);
  assert.equal(timingSafeEqual('abc123', 'abc12'), false);
  assert.equal(timingSafeEqual(null, 'abc'), false);
});

test('静的セキュリティヘッダー（_headers）と英語規約ページが存在し計測を含まない', () => {
  const headers = read('_headers');
  assert.match(headers, /X-Frame-Options: DENY/);
  assert.match(headers, /Content-Security-Policy: frame-ancestors 'none'/);
  assert.match(headers, /\/account\/\*[\s\S]*script-src 'self'; style-src 'self'/);
  for (const p of ['terms/en/index.html', 'privacy/en/index.html']) {
    const html = read(p);
    assert.match(html, /<html lang="en">/);
    assert.doesNotMatch(html, /<script\b/i);
  }
});

test('サインインの期限: ブラウザは1時間、アプリと本人確認は10分。終わり近くに戻っても、コードは10分使える', async () => {
  const ctx = setup({ ...CODE, APP_SIGN_IN: 'true' }), db = ctx.env.DB.db, me = browser(ctx);
  const left = used => Math.round((db.prepare('SELECT expires_at FROM login_transactions WHERE used = ?').get(used).expires_at - Date.now()) / 60000);
  const pass = minutes => db.prepare('UPDATE login_transactions SET expires_at = expires_at - ?').run(minutes * 60000);
  const PWD = { ...passkey, [VIA]: 'password' };
  // 登録に手間取って、55分たってから戻る
  const first = await me.start({ intent: 'signup' }); assert.equal(left(0), 60); pass(55);
  assert.equal(await me.finish(first, PWD), 'created');
  // 59分たって戻っても、メールのコードは10分使える
  db.exec('DELETE FROM login_transactions'); const late = browser(ctx), url = await late.start(); pass(59);
  assert.equal(await late.finish(url, PWD), '/user/code?s=sent'); assert.equal(left(5), 10);
  // 始める前に Auth0 に入ったままだった分は、長くしても受け取らない
  db.exec('DELETE FROM login_transactions'); const stale = browser(ctx);
  assert.equal(await stale.finish(await stale.start(), { ...google, auth_time: nowSeconds() - 600 }), 'failed');
  // 1時間を過ぎたら断る
  const gone = browser(ctx), old = await gone.start(); pass(61); assert.equal(await gone.finish(old, google), 'expired');
  db.exec('DELETE FROM login_transactions');
  await browser(ctx).send('GET', '/user/api/app/start?' + new URLSearchParams({ intent: 'login', method: 'google', challenge: 'a'.repeat(43) }), { headers: { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' } });
  assert.equal(left(0), 10); db.exec('DELETE FROM login_transactions');
  await me.session(); await me.start({ intent: 'delete' }); assert.equal(left(0), 10);
});

test('サインインの間に控える書きかけの扱いは、トップページとアプリで同一', () => {
  const block = file => read(file).split('// ACCOUNT_KEEP_BEGIN')[1].split('// ACCOUNT_KEEP_END')[0].replaceAll('\r', '');
  assert.equal(block('index.html'), block('magi-app/www/account.js'));
});

test('サインアウトの判断はトップページとアプリで同一', () => {
  const block = file => read(file).split('// ACCOUNT_LOGOUT_BEGIN')[1].split('// ACCOUNT_LOGOUT_END')[0].replaceAll('\r', '');
  assert.equal(block('index.html'), block('magi-app/www/account.js'));
});

test('レビュー修正 High #1: 既に連携済みの方法に対する link/add は 409 で拒否し、並行 link でも未確認パスキーを信頼・リカバリー発行しない', async () => {
  const ctx = setup(RESCUE), me = browser(ctx);
  await me.signIn(google);
  for (const intent of ['link', 'add']) {
    const res = await me.start({ intent, method: 'google' });
    assert.equal(res.status, 409, intent);
    assert.equal((await res.json()).error, 'already_linked', intent);
  }
  // 2つのタブで同時に link(passkey) を開始し、先着が紐づけた後に2つ目が未確認パスキーを作って戻ってきた場合
  const first = await me.start({ intent: 'link', method: 'passkey' });
  const tab2 = browser(ctx);
  tab2.jar.set(NAME, me.jar.get(NAME));
  await tab2.session();
  const concurrent = await tab2.start({ intent: 'link', method: 'passkey' });
  ctx.auth0.methods = [200, [PASSWORD]];
  assert.equal(await me.finish(first, PWD), 'linked');
  assert.equal(codeRows(ctx), 0);
  // 2つ目のタブの完了時点で passkey は既に known（紐づけ済み）。途中で作られたパスキーを信頼せず、入口も閉じず、リカバリーコードも発行しない
  ctx.auth0.methods = [200, [PASSWORD, NEWKEY('passkey|sneak')]];
  assert.equal(await tab2.finish(concurrent, PWD), 'linked');
  assert.equal(gateIn(ctx), undefined);
  assert.equal(tab2.saved, undefined);
  assert.equal(codeRows(ctx), 0);
  assert.deepEqual(ctx.env.DB.db.prepare("SELECT id FROM sync_items WHERE app = 'passkey-ok'").all(), []);
  const third = browser(ctx, '203.0.113.40');
  assert.equal(await third.finish(await third.start(), KEYED), '/user/code?s=sent');
});

test('レビュー修正 High #2: intent=passkey は TOTP 無しならメールコード確認まで信頼・閉鎖・リカバリー発行せず、TOTP 有りは事前確認済みで二重入力しない', async () => {
  // TOTP 無し: パスキー追加直後は /user/code?s=sent で保留され、コード未入力のままではパスキー未信頼・入口未閉鎖・他端末継続・リカバリー未発行
  const ctx = setup(RESCUE), me = browser(ctx), other = browser(ctx);
  ctx.auth0.methods = [200, [PASSWORD]];
  await me.signIn(PWD);
  assert.equal(await signInByMail(ctx, other, PWD), 'signed-in');
  await other.session();
  await me.session();
  const start = await me.start({ intent: 'passkey' });
  ctx.auth0.methods[1].push(NEWKEY('passkey|added'));
  assert.equal(await me.finish(start, PWD), '/user/code?s=sent');
  assert.deepEqual(ctx.env.DB.db.prepare("SELECT id FROM sync_items WHERE app = 'passkey-ok'").all(), []);
  assert.equal(gateIn(ctx), undefined);
  assert.equal(codeRows(ctx), 0);
  assert.ok((await other.session()).user);
  // メールコード確認後に初めて信頼・閉鎖・他端末サインアウト・Cookie ローテーション・リカバリーコード発行が行われる
  shiftSeats(ctx, 2 * MINUTE);
  await me.session();
  shiftSeats(ctx, 2 * MINUTE);
  const beforeCookie = me.jar.get(NAME);
  const code = /\n(\d{6})\n/.exec(ctx.auth0.mails.at(-1).text)[1];
  assert.equal(where(await codeAnswer(me, { code })), '/#account=passkey-done-shut');
  assert.ok(me.saved);
  assert.notEqual(me.jar.get(NAME), beforeCookie);
  assert.deepEqual(ctx.env.DB.db.prepare("SELECT id FROM sync_items WHERE app = 'passkey-ok'").all().map(r => r.id), ['passkey|added']);
  assert.equal(gateIn(ctx), 'shut');
  assert.equal((await other.session()).user, null);

  // TOTP 有り: 開始時に TOTP を検証済みなので、Auth0 が via=passkey で返しても二重に /user/code へ送らない
  const appCtx = setup(RESCUE), appUser = browser(appCtx);
  appCtx.auth0.methods = [200, [PASSWORD]];
  const { secret } = await withApp(appCtx, appUser);
  const addUrl = await appUser.start({ intent: 'passkey', code: appCode(secret) });
  appCtx.auth0.methods[1].push(NEWKEY('passkey|totp1'));
  assert.match(await appUser.finish(addUrl, KEYED), /^passkey-done/);
  assert.deepEqual(appCtx.env.DB.db.prepare("SELECT id FROM sync_items WHERE app = 'passkey-ok'").all().map(r => r.id), ['passkey|totp1']);

  // 競合: TOTP 有効化前に開始した intent=passkey は、完了前に TOTP が有効化されていたら /user/code?s=app を要求する
  const raceCtx = setup(RESCUE), tabA = browser(raceCtx), tabB = browser(raceCtx);
  raceCtx.auth0.methods = [200, [PASSWORD]];
  await tabA.signIn(PWD);
  tabB.jar.set(NAME, tabA.jar.get(NAME));
  await tabB.session();
  const earlyAdd = await tabB.start({ intent: 'passkey' });
  await tabA.finish(await tabA.start({ intent: 'totp-add' }), { ...PWD, auth_time: nowSeconds() });
  await tabA.session();
  const { secret: raceSecret } = await post(tabA, '');
  await post(tabA, '/verify', { code: appCode(raceSecret, -1) });
  raceCtx.auth0.methods[1].push(NEWKEY('passkey|raced'));
  assert.equal(await tabB.finish(earlyAdd, PWD), '/user/code?s=app');
  assert.deepEqual(raceCtx.env.DB.db.prepare("SELECT id FROM sync_items WHERE app = 'passkey-ok'").all(), []);
});

test('レビュー修正 High #3: 認証アプリ登録済みの高権限本人確認は既知ブラウザでも TOTP を要求し、確認済みパスキーのみスキップする', async () => {
  const ctx = setup({ ...RESCUE, AUTH0_GITHUB_CONNECTION: 'gh' }), me = browser(ctx);
  ctx.auth0.methods = [200, [PASSWORD]];
  const { secret, codes } = await withApp(ctx, me);
  // 登録したブラウザには __Host-st_app_known が付いている（通常サインインは TOTP 省略される）
  assert.ok(me.jar.get('__Host-st_app_known'));
  await me.finish(await me.start({ intent: 'link', method: 'google', code: appCode(secret) }), google);
  ctx.env.DB.db.exec('UPDATE identities SET created_at = created_at - 1000000000');
  await me.session();
  // Google での高権限本人確認は既知ブラウザでも /user/code?s=app を要求する
  const intents = [
    { intent: 'delete' },
    { intent: 'email' },
    { intent: 'password-open' },
    { intent: 'codes' },
    { intent: 'add', method: 'github' },
    { intent: 'unlink', method: 'google' },
  ];
  for (const body of intents) {
    assert.equal(await me.finish(await me.start(body), { ...google, auth_time: nowSeconds() }), '/user/code?s=app', body.intent);
  }
  // パスワードでも /user/code?s=app を要求し、リカバリーコードで完了すると confirm-email へ進める
  assert.equal(await me.finish(await me.start({ intent: 'email' }), { ...PWD, auth_time: nowSeconds() }), '/user/code?s=app');
  assert.equal(where(await codeAnswer(me, { recovery: codes[0] })), '/#account=confirm-email');
  // 確認済みパスキーなら TOTP 不要でそのまま確認完了する
  ctx.auth0.methods = [200, [PASSWORD, OLDKEY('passkey|verified')]];
  await me.session();
  assert.equal(await me.finish(await me.start({ intent: 'delete' }), { ...KEYED, auth_time: nowSeconds() }), 'confirm-delete');
});

test('レビュー修正 High #4: メール変更・パスワード再設定の回線/新規/全体上限と失敗ロールバック・Auth0 前の試行上限', async () => {
  // メール変更: email-try が上限なら Management API を呼ばずに 429
  const ctx = setup(CODE), me = browser(ctx);
  await me.signIn(PWD);
  await me.finish(await me.start({ intent: 'email' }), { ...PWD, auth_time: nowSeconds() });
  await me.session();
  const uid = ctx.env.DB.db.prepare('SELECT id FROM users').get().id;
  const day = new Date().toISOString().slice(0, 10);
  ctx.env.DB.db.prepare('INSERT INTO counters (key, day, count) VALUES (?1, ?2, 20)').run('email-try:' + uid, day);
  ctx.auth0.asked.length = 0;
  const blockedTry = await me.send('POST', '/user/api/email', { body: { email: 'next@example.com' } });
  assert.equal(blockedTry.status, 429);
  assert.deepEqual(ctx.auth0.asked, []);

  // email-all / email-young / email-line 上限と、Resend 500 時のカウンタロールバック
  ctx.env.DB.db.exec('DELETE FROM counters');
  ctx.auth0.mailStatus = 500;
  assert.equal((await me.send('POST', '/user/api/email', { body: { email: 'next@example.com' } })).status, 502);
  assert.equal(ctx.env.DB.db.prepare("SELECT COALESCE(SUM(count), 0) AS n FROM counters WHERE key IN ('email-all', 'email-young') OR key LIKE 'email:%' OR key LIKE 'email-line:%'").get().n, 0);
  ctx.auth0.mailStatus = 0;
  for (const [key, limit] of [['email-all', 10], ['email-young', 5]]) {
    ctx.env.DB.db.exec('DELETE FROM counters');
    ctx.env.DB.db.prepare('INSERT INTO counters (key, day, count) VALUES (?1, ?2, ?3)').run(key, day, limit);
    assert.equal((await me.send('POST', '/user/api/email', { body: { email: 'next@example.com' } })).status, 429, key);
    // 手前で加算された email:<uid> 等がロールバックされていること
    assert.equal(ctx.env.DB.db.prepare("SELECT COALESCE(SUM(count), 0) AS n FROM counters WHERE key LIKE 'email:%'").get().n, 0, key);
  }

  // パスワード再設定メール: password-all / password-young 上限とロールバック
  const pCtx = setup(GUARD), pUser = browser(pCtx);
  pCtx.auth0.emails['auth0|1'] = 'me@example.com';
  await pUser.signIn(PWD);
  await pUser.session();
  for (const [key, limit] of [['password-all', 10], ['password-young', 5]]) {
    pCtx.env.DB.db.exec('DELETE FROM counters');
    pCtx.env.DB.db.prepare('INSERT INTO counters (key, day, count) VALUES (?1, ?2, ?3)').run(key, day, limit);
    assert.equal((await pUser.send('POST', '/user/api/password/mail', { body: {} })).status, 429, key);
    assert.equal(pCtx.env.DB.db.prepare("SELECT COALESCE(SUM(count), 0) AS n FROM counters WHERE key LIKE 'password-mail:%'").get().n, 0, key);
  }
  pCtx.env.DB.db.exec('DELETE FROM counters');
  pCtx.auth0.resetStatus = 429;
  assert.equal((await pUser.send('POST', '/user/api/password/mail', { body: {} })).status, 502);
  assert.equal(pCtx.env.DB.db.prepare("SELECT COALESCE(SUM(count), 0) AS n FROM counters WHERE key IN ('password-all', 'password-young') OR key LIKE 'password-mail:%' OR key LIKE 'password-line:%'").get().n, 0);
});

test('レビュー修正 Medium #5: auth0-action.js は passkey/pwd のみ対象とし他手段や不正 timestamp を安全に扱う', async () => {
  const code = read('workers/accounts/auth0-action.js');
  const mod = { exports: {} };
  vm.runInNewContext(code, { exports: mod.exports, module: mod });
  const run = async methods => {
    const claims = {};
    await mod.exports.onExecutePostLogin(
      { authentication: { methods } },
      { idToken: { setCustomClaim: (k, v) => { claims[k] = v; } } },
    );
    return claims[VIA];
  };
  // mfa や email がより新しい timestamp を持っていても上書きされない
  assert.equal(await run([
    { name: 'pwd', timestamp: '2026-12-30T00:00:00Z' },
    { name: 'mfa', timestamp: '2026-12-30T00:01:00Z' },
    { name: 'email', timestamp: '2026-12-30T00:02:00Z' },
  ]), 'pwd');
  // passkey と pwd が両方あるときは新しい方を選ぶ
  assert.equal(await run([
    { name: 'pwd', timestamp: '2026-12-30T00:00:00Z' },
    { name: 'passkey', timestamp: '2026-12-30T00:00:10Z' },
    { name: 'federated', timestamp: '2026-12-30T00:05:00Z' },
  ]), 'passkey');
  // timestamp 欠損・不正でも NaN にならず有効な timestamp を優先する
  assert.equal(await run([
    { name: 'pwd' },
    { name: 'passkey', timestamp: '2026-12-30T00:00:01Z' },
  ]), 'passkey');
  // passkey/pwd が無ければ claim を設定しない
  assert.equal(await run([{ name: 'federated', timestamp: '2026-12-30T00:00:00Z' }]), undefined);
  assert.equal(await run(undefined), undefined);
});

test('レビュー修正 Medium #7: Android appExchange は Google/via無し/復旧で shut せず、閉鎖時は再送でも shut=true を返す', async () => {
  // Google でのアプリサインインはパスワード入口を閉じない
  const gCtx = setup({ ...APP, ...GUARD }), gOld = browser(gCtx);
  await gOld.signIn(PWD);
  await gOld.finish(await gOld.start({ intent: 'link', method: 'google' }), google);
  gCtx.auth0.methods = [200, [PASSWORD, KEY()]];
  const { back: gBack } = await appSignIn(gCtx, google);
  const gCode = /code=([A-Za-z0-9_-]{43})$/.exec(gBack.hash)[1];
  const gRes = await (await appCall(gCtx, 'POST', '/user/api/app/token', { body: { code: gCode, verifier: VERIFIER } })).json();
  assert.equal(gRes.shut, false);
  assert.equal(gateIn(gCtx), undefined);
  assert.ok((await gOld.session()).user);

  // via クレーム無し（Action 未適用相当）でも shut しない
  const noViaCtx = setup({ ...APP, ...GUARD }), nvOld = browser(noViaCtx);
  await nvOld.signIn(passkey);
  noViaCtx.auth0.methods = [200, [PASSWORD, KEY()]];
  const { back: nvBack } = await appSignIn(noViaCtx, passkey, { method: 'passkey' });
  const nvCode = /code=([A-Za-z0-9_-]{43})$/.exec(nvBack.hash)[1];
  const nvRes = await (await appCall(noViaCtx, 'POST', '/user/api/app/token', { body: { code: nvCode, verifier: VERIFIER } })).json();
  assert.equal(nvRes.shut, false);
  assert.ok((await nvOld.session()).user);

  // パスキーログイン時は shut=true を返し、リトライ再送でも shut=true を維持する
  const pCtx = setup({ ...APP, ...GUARD }), pOld = browser(pCtx);
  await pOld.signIn(PWD);
  pCtx.auth0.methods = [200, [PASSWORD, KEY()]];
  const { back: pBack } = await appSignIn(pCtx, KEYED, { method: 'passkey' });
  const pCode = /code=([A-Za-z0-9_-]{43})$/.exec(pBack.hash)[1];
  const first = await (await appCall(pCtx, 'POST', '/user/api/app/token', { body: { code: pCode, verifier: VERIFIER } })).json();
  const retry = await (await appCall(pCtx, 'POST', '/user/api/app/token', { body: { code: pCode, verifier: VERIFIER } })).json();
  assert.equal(first.shut, true);
  assert.equal(retry.shut, true);
  assert.equal(retry.token, first.token);
});

test('レビュー修正 Medium #8: TOTP リカバリー競合防止・変更開始時通知・メール変更の 30 分上限/NFKC/並行更新ロック', async () => {
  // 1. totpCodes が totpRemove と競合したら 409 totp_off で孤児コードを残さない
  const tCtx = setup(TOTP), me = browser(tCtx);
  const { secret, codes } = await withApp(tCtx, me);
  const origBatch = tCtx.env.DB.batch;
  tCtx.env.DB.batch = function (list) {
    tCtx.env.DB.db.exec("DELETE FROM sync_items WHERE app = 'totp'");
    tCtx.env.DB.batch = origBatch;
    return origBatch.call(this, list);
  };
  assert.equal(await post(me, '/codes', { code: appCode(secret) }), '409 totp_off');
  assert.equal(codeRows(tCtx), 0);

  // 2. totpStart(change=true) でリカバリーコードを使った場合、登録を中断しても recovery-verify メールが飛ぶ
  const cCtx = setup(TOTP), cUser = browser(cCtx);
  const { codes: cCodes } = await withApp(cCtx, cUser);
  cCtx.auth0.mails.length = 0;
  const started = await post(cUser, '', { code: cCodes[0] });
  assert.ok(started.secret);
  assert.equal(cCtx.auth0.mails.length, 1);
  assert.match(cCtx.auth0.mails[0].subject, /リカバリーコードが使われました/);

  // 3. mailCode の 30 分合計上限（EMAIL_UNTIL）
  const eCtx = setup(CODE), eUser = browser(eCtx);
  await eUser.signIn(PWD);
  await eUser.finish(await eUser.start({ intent: 'email' }), { ...PWD, auth_time: nowSeconds() });
  await eUser.session();
  assert.equal((await eUser.send('POST', '/user/api/email', { body: { email: 'new1@example.com' } })).status, 200);
  eCtx.env.DB.db.prepare("UPDATE login_transactions SET verifier = json_set(verifier, '$.until', ?) WHERE intent = 'email'").run(Date.now() + 30_000);
  assert.equal((await eUser.send('POST', '/user/api/email', { body: { email: 'new1@example.com' } })).status, 403);

  // 4. mailVerify の NFKC 全角数字対応 & 並行更新ロック（二重 PATCH/通知防止 + 失敗後の逐次リトライ可）
  const mCtx = setup(CODE), mUser = browser(mCtx);
  await mUser.signIn(PWD);
  await mUser.finish(await mUser.start({ intent: 'email' }), { ...PWD, auth_time: nowSeconds() });
  await mUser.session();
  assert.equal((await mUser.send('POST', '/user/api/email', { body: { email: 'next@example.com' } })).status, 200);
  const sentCode = /\n(\d{6})\n/.exec(mCtx.auth0.mails.at(-1).text)[1];
  const fullWidth = [...sentCode].map(d => String.fromCharCode(d.charCodeAt(0) + 0xFEE0)).join('').replace(/(.{3})/, '$1 ');
  // 並行で2発送り、Auth0 PATCH を一瞬止めて片方が 409 busy になり PATCH と通知が1回だけであることを確認
  let patchCount = 0, releasePatch;
  const patchGate = new Promise(done => { releasePatch = done; });
  const baseFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (init?.method === 'PATCH' && String(url).includes('/api/v2/users/')) {
      patchCount++;
      await patchGate;
    }
    return baseFetch(url, init);
  };
  mCtx.auth0.mails.length = 0;
  const p1 = mUser.send('POST', '/user/api/email/verify', { body: { email: 'next@example.com', code: fullWidth } });
  await pause();
  const p2 = mUser.send('POST', '/user/api/email/verify', { body: { email: 'next@example.com', code: sentCode } });
  await pause();
  releasePatch();
  const [r1, r2] = await Promise.all([p1, p2]);
  globalThis.fetch = baseFetch;
  assert.deepEqual([r1.status, r2.status].sort(), [200, 409]);
  assert.equal(patchCount, 1);
  assert.equal(mCtx.auth0.mails.length, 1);
  void codes;
});

test('レビュー修正 Low: callback 例外時の Cookie 保持・codeView DB page 優先・endBefore 非破壊・既削除パスキーの早期復帰', async () => {
  // 1. callback で予期せぬ例外が起きても __Host-st_signin Cookie を消さない
  const cCtx = setup(), cUser = browser(cCtx);
  const url = await cUser.start();
  const kept = cUser.jar.get('__Host-st_signin');
  const origPrepare = cCtx.env.DB.prepare;
  cCtx.env.DB.prepare = sql => { if (sql.includes('UPDATE login_transactions SET used = 1')) throw new Error('boom'); return origPrepare(sql); };
  const errRes = await cUser.send('GET', `/user/api/callback?code=x&state=${url.searchParams.get('state')}`, { site: 'cross-site' });
  cCtx.env.DB.prepare = origPrepare;
  assert.equal(errRes.status, 303);
  assert.equal(errRes.headers.get('Location'), ORIGIN + '/#account=failed');
  assert.equal(cUser.jar.get('__Host-st_signin'), kept);

  // 2. codeView は ?p= が省略されても DB に保存された page を使う
  const vCtx = setup(CODE), vFirst = browser(vCtx), vSecond = browser(vCtx);
  await vFirst.signIn(PWD);
  const vUrl = await vSecond.start({ intent: 'login', method: 'passkey', page: 'account', lang: 'ja' });
  assert.equal(await vSecond.finish(vUrl, PWD), '/user/code?s=sent&p=account&l=ja');
  const html = await (await vSecond.send('GET', '/user/code?s=sent&l=ja')).text();
  assert.match(html, /action="\/user\/code\?p=account&l=ja"/);
  assert.match(html, /href="\/account\/"/);

  // 3. endBefore は Google+TOTP の used=5 待ち行を消さない
  const eCtx = setup(TOTP), eOwner = browser(eCtx), eTab = browser(eCtx);
  const { secret } = await withApp(eCtx, eOwner);
  await eOwner.finish(await eOwner.start({ intent: 'link', method: 'google', code: appCode(secret) }), google);
  assert.equal(await eTab.finish(await eTab.start(), google), '/user/code?s=app');
  // Google+TOTP 待ち行の expires_at を過去寄りにして (expires_at - APP_CODE) < now にしても、used=5 の Google 行は残る
  eCtx.env.DB.db.prepare('UPDATE login_transactions SET expires_at = ? WHERE used = 5').run(Date.now() + 30_000);
  await pause();
  eCtx.auth0.changed = new Date().toISOString();
  await pause();
  // パスワード変更による endBefore を発火させる
  const pLogin = browser(eCtx);
  assert.equal(await pLogin.finish(await pLogin.start(), PWD), '/user/code?s=app');
  assert.equal(where(await codeAnswer(eTab, { code: appCode(secret, 1) })), '/#account=signed-in');

  // 4. removePasskeys で既に Auth0 側で消えているパスキー (count === 0) を外しても他端末をサインアウトせずリカバリーコードも替えない
  const rCtx = setup(RESCUE), rOwner = browser(rCtx), rOther = browser(rCtx);
  const savedCode = await withCode(rCtx, rOwner);
  await rOther.signIn(KEYED);
  rCtx.auth0.methods = [200, [OLDKEY('passkey|stay')]];
  const beforeCodeId = rCtx.env.DB.db.prepare("SELECT id FROM sync_items WHERE id LIKE 'code:%'").get().id;
  await rOwner.session();
  assert.equal(await rOwner.finish(await rOwner.start({ intent: 'passkey-remove', passkey: 'passkey|gone' }), { ...KEYED, auth_time: nowSeconds() }), 'confirm-passkey-remove');
  await rOwner.session();
  assert.equal(await rOwner.remove('passkey-remove-passkey|gone'), 'passkey-removed');
  assert.ok((await rOther.session()).user);
  assert.equal(rCtx.env.DB.db.prepare("SELECT id FROM sync_items WHERE id LIKE 'code:%'").get().id, beforeCodeId);
  void savedCode;
});

test('レビュー修正 フロントエンド: アカウント切替の ended 復帰と /account/ のタブ同期・logout 安全化・NFKC・csrf 非露出', () => {
  // index.html: accountPrepareSwitch が synced.why === 'ended' で signin 画面へ抜ける
  const prep = home.slice(home.indexOf('async function accountPrepareSwitch('), home.indexOf('function accountClearStorage('));
  assert.match(prep, /if \(synced\.why === 'ended'\)/);
  assert.match(prep, /accountView = 'signin'/);
  assert.match(prep, /restoreMeditation\(\)/);

  // account/account.js: BroadcastChannel, tk.logout try/catch, NFKC, maxlength=12, csrf 非露出
  const manageJs = read('account/account.js');
  assert.match(manageJs, /new BroadcastChannel\('magi-tabs'\)/);
  assert.match(manageJs, /accountTabs\?\.postMessage\(\{ signedOut: owner \}\)/);
  assert.match(manageJs, /accountTabs\?\.postMessage\(\{ account: account\.user\.ref \}\)/);
  const signOutFn = manageJs.slice(manageJs.indexOf('function accountSignOut('), manageJs.indexOf('const addingMethod ='));
  assert.match(signOutFn, /try \{\s*sessionStorage\.setItem\('tk\.logout'/);
  assert.doesNotMatch(signOutFn, /accountAction\(/);
  assert.match(manageJs, /\.normalize\('NFKC'\)\.replace\(\/\\s\+\/g,\s*''\)/);
  assert.match(manageJs, /data-value="email-code"[^>]*maxlength="12"/);
  const debugBlock = manageJs.slice(manageJs.indexOf('window.__tkAccount ='));
  assert.match(debugBlock, /\(\(\{ csrf, \.\.\.rest \}\) => rest\)\(account\)/);
});

// ── 段階2: Worker 4画面のテーマ統一・COOP・CSP、パスキー追加の表示引き継ぎ、メール共通枠 ──
test('段階2: Worker 4画面のトークンがトップの DS_TOKENS・THEME_COLORS と一致し、COOP・応答ごとの nonce・CSP を満たす', async () => {
  const topHtml = read('index.html'), codePageSrc = read('workers/accounts/src/code-page.js'), appPageSrc = read('workers/accounts/src/app-page.js');
  assert.deepEqual(workerFindings(topHtml, WORKER_STYLE, { codePageSrc, appPageSrc }), []);
  // わざと値をずらす・トークン削除・生色混入・theme-color ずれのすべてで検査が落ちること
  assert.ok(workerFindings(topHtml, WORKER_STYLE.replace('#08734f', '#15803d')).length > 0);
  assert.ok(workerFindings(topHtml, WORKER_STYLE.replace('#60a5fa', '#3b82f6')).length > 0);
  assert.ok(workerFindings(topHtml, WORKER_STYLE.replace('#121b30', '#111111')).length > 0);
  assert.ok(workerFindings(topHtml, WORKER_STYLE.replace('1px solid var(--primary-color)', '3px solid #08734f')).length > 0);
  assert.ok(workerFindings(topHtml, WORKER_STYLE.replace('  --focus-ring: 1px solid var(--primary-color);\n', '')).length > 0);
  assert.ok(workerFindings(topHtml, WORKER_STYLE + '\n.bad { background: #15803d }').length > 0);
  assert.ok(workerFindings(topHtml, WORKER_STYLE, { codePageSrc: codePageSrc.replace('#121b30', '#000000') }).length > 0);
  assert.ok(workerFindings(topHtml, WORKER_STYLE, { appPageSrc: appPageSrc.replace('#f5f7f8', '#ffffff') }).length > 0);

  const ctx = setup({ ...ADDS }), me = browser(ctx);
  const pages = [
    ['/user/code', () => me.send('GET', '/user/code?l=ja'), { connect: false, form: /^'self'$/ }],
    ['/user/recovery', () => me.send('GET', '/user/recovery?l=ja'), { connect: false, form: /^'self'$/ }],
    ['/user/app', () => me.send('GET', '/user/app', { site: 'none' }), { connect: false, form: /^'none'$/ }],
    ['passkey.auth.tk.st', () => worker.fetch(new Request(PLACE + '/?l=ja&t=dark&a=blue'), ctx.env), { connect: true, form: /^'self'$/ }],
  ];
  for (const [label, fetchPage, expect] of pages) {
    const r1 = await fetchPage(), r2 = await fetchPage();
    assert.equal(r1.headers.get('Cross-Origin-Opener-Policy'), 'same-origin', label);
    assert.equal(r1.headers.get('Cache-Control'), 'no-store', label);
    const csp1 = r1.headers.get('Content-Security-Policy'), csp2 = r2.headers.get('Content-Security-Policy');
    assert.match(csp1, /default-src 'none'/, label);
    assert.match(csp1, /base-uri 'none'/, label);
    assert.match(csp1, /frame-ancestors 'none'/, label);
    assert.doesNotMatch(csp1, /unsafe-inline/i, label);
    const nonce1 = /script-src 'nonce-([^']+)'/.exec(csp1)?.[1], nonce2 = /script-src 'nonce-([^']+)'/.exec(csp2)?.[1];
    assert.ok(nonce1 && nonce2 && nonce1 !== nonce2, label + ' per-response nonce');
    assert.equal(/style-src 'nonce-([^']+)'/.exec(csp1)?.[1], nonce1, label);
    const connectSrc = /connect-src ([^;]+)/.exec(csp1)?.[1] || '';
    assert.equal(connectSrc, expect.connect ? ORIGIN : '', label);
    assert.match(/form-action ([^;]+)/.exec(csp1)?.[1] || '', expect.form, label);
    const html = await r1.text();
    const styles = [...html.matchAll(/<style nonce="([^"]+)">([\s\S]*?)<\/style>/g)];
    const scripts = [...html.matchAll(/<script nonce="([^"]+)">([\s\S]*?)<\/script>/g)];
    assert.equal(styles.length, 1, label);
    assert.equal(styles[0][1], nonce1, label);
    assert.deepEqual(workerFindings(topHtml, styles[0][2]), [], label);
    assert.ok(scripts.length >= 1, label);
    for (const [, n, code] of scripts) {
      assert.equal(n, nonce1, label);
      assert.doesNotThrow(() => new vm.Script(code), label);
    }
    assert.doesNotMatch(html, /\sstyle=|\son[a-z]+=/i, label);
    assert.doesNotMatch(html, /googletagmanager|ahrefs|clarity|<script[^>]+src=/i, label);
  }

  // 同一オリジン用の描画前テーマスクリプト: localStorage/sessionStorage と保存禁止フォールバック
  const runTheme = (local, tab, dark) => {
    const root = { dataset: {}, hasAttribute: k => k === 'data-zen' && 'zen' in root.dataset };
    const meta = { content: '' };
    const storage = values => values === null ? { getItem() { throw new Error('blocked'); } } : { getItem: k => values[k] ?? null };
    vm.runInNewContext(WORKER_THEME_SCRIPT, {
      document: { documentElement: root, querySelector: () => meta },
      localStorage: storage(local), sessionStorage: storage(tab),
      matchMedia: () => ({ matches: dark, addEventListener() {} }), addEventListener() {},
    });
    return [root.dataset, meta.content];
  };
  assert.deepEqual(runTheme(null, null, true), [{ theme: 'dark', accent: 'green' }, '#181d21']);
  assert.deepEqual(runTheme(null, null, false), [{ theme: 'light', accent: 'green' }, '#f5f7f8']);
  assert.deepEqual(runTheme({ magi_color_mode: 'dark', 'tk.accent': 'blue' }, {}, false), [{ theme: 'dark', accent: 'blue' }, '#181d21']);
  assert.deepEqual(runTheme({ magi_color_mode: 'light', 'tk.accent': 'zen' }, { 'tk.zen': '0' }, true), [{ theme: 'light', accent: 'green' }, '#f5f7f8']);
  assert.deepEqual(runTheme({ magi_color_mode: 'dark', 'tk.accent': 'pink' }, { 'tk.zen': '1' }, false), [{ theme: 'dark', accent: 'zen', zen: '' }, '#121b30']);
  assert.deepEqual(runTheme({ magi_color_mode: 'light', 'tk.accent': 'pink' }, { 'tk.zen': '1' }, true), [{ theme: 'light', accent: 'zen', zen: '' }, '#f3efe5']);
});

test('段階2: パスキー追加の表示設定引き継ぎ（切戻し版・新旧形式・コード確認/再送・直接アクセス・破損拒否）', async () => {
  // 0. wrangler.toml は段階2Bとして PASSKEY_DISPLAY="true"（切戻し版の先行公開と法務文書公開・Resend照合の完了後に有効化）
  assert.match(read('workers/accounts/wrangler.toml'), /^PASSKEY_DISPLAY\s*=\s*"true"/m);
  // 1. PASSKEY_DISPLAY="false": 表示設定を送っても旧形式（43文字）で書き、既存の JSON 新形式はそのまま読める
  {
    const { ctx, me, begin } = await addUser({ PASSKEY_DISPLAY: 'false' });
    const url = await me.start({ intent: 'passkey', page: 'account', lang: 'ja', theme: 'dark', accent: 'blue' });
    const row = ctx.env.DB.db.prepare("SELECT verifier FROM login_transactions WHERE intent = 'passkey' AND used = 0").get();
    assert.match(row.verifier, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(await me.finish(url, KEYED), PLACE + '/?l=ja');
    // 手動で新形式 JSON の取引（used=0）を置いても PASSKEY_DISPLAY="false" のまま正常に読んで引き継げる
    const url2 = await me.start({ intent: 'passkey', page: 'account', lang: 'ja' });
    const row2 = ctx.env.DB.db.prepare("SELECT state_hash, verifier FROM login_transactions WHERE intent = 'passkey' AND used = 0").get();
    ctx.env.DB.db.prepare('UPDATE login_transactions SET verifier = ? WHERE state_hash = ?')
      .run(JSON.stringify({ v: 1, pkce: row2.verifier, display: { theme: 'dark', accent: 'zen' } }), row2.state_hash);
    assert.equal(await me.finish(url2, KEYED), PLACE + '/?l=ja&t=dark&a=zen');
    const saved2 = JSON.parse(ctx.env.DB.db.prepare("SELECT verifier FROM login_transactions WHERE intent = 'passkey' AND used = 2").get().verifier);
    assert.equal('display' in saved2, false);
    assert.equal(ctx.exchanges.at(-1).code_verifier, row2.verifier);
    void begin;
  }

  // 2. PASSKEY_DISPLAY="true": 直接遷移・部分不正の個別破棄・旧画面・他用途・ログ/DB非保存
  {
    const lines = [], origLog = console.log;
    console.log = (...w) => lines.push(w.join(' '));
    try {
      const { ctx, me } = await addUser({ PASSKEY_DISPLAY: 'true' });
      const u1 = await me.start({ intent: 'passkey', page: 'account', lang: 'ja', theme: 'dark', accent: 'blue' });
      const r1 = ctx.env.DB.db.prepare("SELECT verifier, nonce FROM login_transactions WHERE intent = 'passkey' AND used = 0").get();
      const parsed1 = JSON.parse(r1.verifier);
      assert.deepEqual([parsed1.v, parsed1.display], [1, { theme: 'dark', accent: 'blue' }]);
      assert.match(parsed1.pkce, /^[A-Za-z0-9_-]{43}$/);
      assert.equal(await sha256(parsed1.pkce), u1.searchParams.get('code_challenge'));
      assert.equal(u1.searchParams.get('nonce'), r1.nonce);
      assert.equal(await me.finish(u1, KEYED), PLACE + '/?l=ja&t=dark&a=blue');
      assert.equal(ctx.exchanges.at(-1).code_verifier, parsed1.pkce);
      const u2row = JSON.parse(ctx.env.DB.db.prepare("SELECT verifier FROM login_transactions WHERE intent = 'passkey' AND used = 2").get().verifier);
      assert.equal('display' in u2row, false);
      assert.doesNotMatch(lines.join('\n'), /t=dark|a=blue|"display"/);

      // 不正な項目は個別に捨て、両方不正または省略なら旧形式文字列のまま
      const uPart1 = await me.start({ intent: 'passkey', page: 'account', lang: 'en', theme: 'evil', accent: 'zen' });
      assert.equal(await me.finish(uPart1, KEYED), PLACE + '/?l=en&a=zen');
      const uPart2 = await me.start({ intent: 'passkey', page: 'account', lang: 'ja', theme: 'light', accent: 'toString' });
      assert.equal(await me.finish(uPart2, KEYED), PLACE + '/?l=ja&t=light');
      const uOld = await me.start({ intent: 'passkey', page: 'account', lang: 'ja' });
      assert.match(ctx.env.DB.db.prepare("SELECT verifier FROM login_transactions WHERE used = 0").get().verifier, /^[A-Za-z0-9_-]{43}$/);
      assert.equal(await me.finish(uOld, KEYED), PLACE + '/?l=ja');
      const uBadBoth = await me.start({ intent: 'passkey', page: 'account', theme: ['dark'], accent: 'bad' });
      assert.match(ctx.env.DB.db.prepare("SELECT verifier FROM login_transactions WHERE used = 0").get().verifier, /^[A-Za-z0-9_-]{43}$/);
      assert.equal(await me.finish(uBadBoth, KEYED), PLACE + '/');
      // ほかの intent では常に旧形式文字列
      await me.start({ intent: 'delete', page: 'account', theme: 'dark', accent: 'blue' });
      assert.match(ctx.env.DB.db.prepare("SELECT verifier FROM login_transactions WHERE intent = 'delete' AND used = 0").get().verifier, /^[A-Za-z0-9_-]{43}$/);
    } finally { console.log = origLog; }
  }

  // 3. メールコード確認＋再送を経由しても表示設定が引き継がれる
  {
    const { ctx, me } = await addUser({ PASSKEY_DISPLAY: 'true' }, []);
    const u = await me.start({ intent: 'passkey', page: 'account', lang: 'ja', theme: 'dark', accent: 'pink' });
    assert.equal(await me.finish(u, PWD), '/user/code?s=sent&p=account&l=ja');
    assert.equal(where(await codeAnswer(me, { send: '1' })), '/user/code?s=sent&p=account&l=ja');
    const code = /\n(\d{6})\n/.exec(ctx.auth0.mails.at(-1).text)[1];
    assert.equal((await codeAnswer(me, { code })).headers.get('Location'), PLACE + '/?l=ja&t=dark&a=pink');
    const u2row = JSON.parse(ctx.env.DB.db.prepare("SELECT verifier FROM login_transactions WHERE intent = 'passkey' AND used = 2").get().verifier);
    assert.equal('display' in u2row, false);
  }

  // 4. TOTP コード・リカバリーコード確認を経由しても表示設定が引き継がれる
  {
    const { ctx, me } = await addUser({ PASSKEY_DISPLAY: 'true' });
    ctx.env.DB.db.exec('UPDATE identities SET created_at = 1');
    const { secret, codes } = await withApp(ctx, me, KEYED), { sub, [VIA]: _, ...unknown } = KEYED;
    const u1 = await me.start({ intent: 'passkey', page: 'account', lang: 'ja', theme: 'dark', accent: 'zen' });
    assert.match(await me.finish(u1, { sub, ...unknown }), /^\/user\/code\?s=app/);
    assert.equal((await codeAnswer(me, { code: appCode(secret) })).headers.get('Location'), PLACE + '/?l=ja&t=dark&a=zen');
    const u2 = await me.start({ intent: 'passkey', page: 'account', lang: 'en', theme: 'light', accent: 'cyan' });
    assert.match(await me.finish(u2, { sub, ...unknown }), /^\/user\/code\?s=app/);
    assert.equal((await codeAnswer(me, { recovery: codes[0] })).headers.get('Location'), PLACE + '/?l=en&t=light&a=cyan');
  }

  // 5. 期限切れ・PASSKEY_ADD 途中切替・破損取引・display だけ破損
  {
    const { ctx, me } = await addUser({ PASSKEY_DISPLAY: 'true' });
    // 期限切れ
    const uExp = await me.start({ intent: 'passkey', page: 'account', theme: 'dark', accent: 'blue' });
    ctx.env.DB.db.exec("UPDATE login_transactions SET expires_at = 1 WHERE used = 0");
    assert.equal((await me.finish(uExp, KEYED)).replace(ORIGIN, ''), '/account/#account=expired');
    // PASSKEY_ADD が途中で false になっても新形式の pkce を復元して完了できる
    const uMid = await me.start({ intent: 'passkey', page: 'account', theme: 'dark', accent: 'blue' });
    ctx.env.PASSKEY_ADD = 'false';
    assert.equal((await me.finish(uMid, KEYED)).replace(ORIGIN, ''), '/account/#account=passkey-done');
    ctx.env.PASSKEY_ADD = 'true';
    // display だけが壊れていても pkce が正常なら表示設定を捨てて続行
    const uBadDisplay = await me.start({ intent: 'passkey', page: 'account', lang: 'ja', theme: 'dark', accent: 'blue' });
    const badDisplayHash = await sha256(uBadDisplay.searchParams.get('state'));
    const rowGood = ctx.env.DB.db.prepare('SELECT verifier FROM login_transactions WHERE state_hash = ?').get(badDisplayHash);
    const { pkce } = JSON.parse(rowGood.verifier);
    ctx.env.DB.db.prepare('UPDATE login_transactions SET verifier = ? WHERE state_hash = ?')
      .run(JSON.stringify({ v: 1, pkce, display: 'corrupt' }), badDisplayHash);
    assert.equal(await me.finish(uBadDisplay, KEYED), PLACE + '/?l=ja');
    // 破損した verifier（未知の v・不正 pkce・壊れた JSON・短縮文字列・非オブジェクト）は Auth0 交換前に失敗
    for (const bad of [JSON.stringify({ v: 2, pkce }), JSON.stringify({ v: 1, pkce: 'short' }), '{broken', '"just-string"', 'short']) {
      const uBad = await me.start({ intent: 'passkey', page: 'account', theme: 'dark', accent: 'blue' });
      const badHash = await sha256(uBad.searchParams.get('state'));
      ctx.env.DB.db.prepare('UPDATE login_transactions SET verifier = ? WHERE state_hash = ?').run(bad, badHash);
      const beforeEx = ctx.exchanges.length;
      assert.equal((await me.finish(uBad, KEYED)).replace(ORIGIN, ''), '/account/#account=failed', bad);
      assert.equal(ctx.exchanges.length, beforeEx, bad);
    }
  }

  // 6. elsewhere() の直接アクセス検証: 許可値・zen・重複・空・未知・インジェクション
  {
    const { ctx } = await addUser({ PASSKEY_DISPLAY: 'true' });
    const get = async path => (await worker.fetch(new Request(PLACE + path), ctx.env)).text();
    const darkBlue = await get('/?l=ja&t=dark&a=blue');
    const darkBlueTag = darkBlue.match(/<html[^>]*>/)?.[0] || '';
    assert.equal(darkBlueTag, '<html lang="ja" data-theme="dark" data-accent="blue">');
    assert.equal([...darkBlue.matchAll(/<script\b/g)].length, 1); // 明暗指定ありなら fallback スクリプト不要
    const zenLight = await get('/?l=en&t=light&a=zen');
    assert.match(zenLight, /<html lang="en" data-theme="light" data-accent="zen" data-zen="">/);
    const zenMissingTheme = await get('/?a=zen');
    assert.match(zenMissingTheme, /<html lang="en" data-accent="zen" data-zen="">/);
    assert.equal([...zenMissingTheme.matchAll(/<script\b/g)].length, 2); // 明暗欠落時は prefers-color-scheme フォールバック
    // 重複・空・未知・インジェクションはすべて無視され、生のクエリは HTML に出ない
    for (const q of ['/?t=dark&t=light&a=blue&a=pink', '/?t=&a=', '/?t=evil&a=constructor', '/?t=dark"><script>alert(1)</script>&a=zen"onload=1']) {
      const html = await get(q);
      const htmlTag = html.match(/<html[^>]*>/)?.[0] || '';
      assert.equal(htmlTag, '<html lang="en" data-accent="green">', q);
      assert.doesNotMatch(html, /alert\(1\)|onload=1|constructor/, q);
    }
  }
});

test('メール枠の最初の予約が失敗しても元のDBエラーを記録する', async t => {
  const ctx = setup(GUARD), me = browser(ctx);
  ctx.auth0.emails['auth0|1'] = 'me@example.com';
  await me.signIn(PWD);
  await me.session();
  ctx.env.DB.db.exec(`CREATE TRIGGER fail_reservation BEFORE INSERT ON counters
    WHEN NEW.key LIKE 'password-mail:%' BEGIN SELECT RAISE(ABORT, 'reservation_failed'); END`);
  const errors = t.mock.method(console, 'error', () => {});
  assert.equal((await me.send('POST', '/user/api/password/mail', { body: {} })).status, 500);
  assert.equal(errors.mock.calls.at(-1).arguments[2], 'reservation_failed');
  assert.equal(ctx.auth0.resets.length, 0);
});

test('メール枠の取消し後に応答を失っても再度取り消さず、先に送った分を残す', async () => {
  const ctx = setup(GUARD), me = browser(ctx), { DB } = ctx.env;
  ctx.auth0.emails['auth0|1'] = 'me@example.com';
  await me.signIn(PWD);
  await me.session();
  const mail = () => me.send('POST', '/user/api/password/mail', { body: {} });
  assert.equal((await mail()).status, 200);
  DB.db.exec("UPDATE counters SET count = 10 WHERE key = 'password-all'");
  const batch = DB.batch.bind(DB);
  let attempts = 0;
  DB.batch = async list => {
    const result = await batch(list);
    if (++attempts === 1) throw new Error('rollback_response_lost');
    return result;
  };
  assert.equal((await mail()).status, 500);
  assert.equal(attempts, 1);
  assert.equal(DB.db.prepare("SELECT count FROM counters WHERE key LIKE 'password-mail:%'").get().count, 1);
  assert.equal(ctx.auth0.resets.length, 1);
});

test('段階2: メール共通枠（60通）の並行予約・個別枠・導入前超過・UTC日付またぎ・通知2枠の独立性', async () => {
  const day = new Date().toISOString().slice(0, 10);
  const setupThree = async (startCounts = {}) => {
    const ctx = setup({ ...CODE }), db = ctx.env.DB.db;
    ctx.auth0.scope += ' read:users update:users';
    ctx.auth0.emails = { 'auth0|1': 'u1@example.com', 'auth0|2': 'u2@example.com', 'auth0|3': 'u3@example.com' };
    const u1 = browser(ctx, '198.51.100.1'), u2 = browser(ctx, '198.51.100.2'), u3 = browser(ctx, '198.51.100.3');
    const c1 = { sub: 'auth0|1', nickname: 'u1', [VIA]: 'pwd' }, c2 = { sub: 'auth0|2', nickname: 'u2', [VIA]: 'pwd' }, c3 = { sub: 'auth0|3', nickname: 'u3', [VIA]: 'pwd' };
    await u1.signIn(c1); await u2.signIn(c2); await u3.signIn(c3);
    // 7日以上前のアカウントにして young 制限を分離する
    db.exec(`UPDATE users SET created_at = ${Date.now() - 10 * 864e5}`);
    // u2 はメールアドレス変更の本人確認済み状態にする
    await u2.finish(await u2.start({ intent: 'email' }), { ...c2, auth_time: nowSeconds() });
    await u2.session();
    // u1 は /user/code 待ち状態を作る
    const u1Wait = browser(ctx, '198.51.100.11');
    assert.equal(await u1Wait.finish(await u1Wait.start(), c1), '/user/code?s=sent');
    db.exec('DELETE FROM counters');
    for (const [k, v] of Object.entries(startCounts)) db.prepare('INSERT INTO counters (key, day, count) VALUES (?1, ?2, ?3)').run(k, day, v);
    ctx.auth0.mails.length = 0; ctx.auth0.resets.length = 0;
    return { ctx, db, u1Wait, u2, u3 };
  };

  // 1. 共通枠が 59 通の状態で3経路（code・email・password）から並行予約 → 成功は1件だけ、合計60、落ちた2件は個人/回線枠を戻す
  {
    const logs = [], origLog = console.log; console.log = (...w) => logs.push(w.join(' '));
    try {
      const { ctx, db, u1Wait, u2, u3 } = await setupThree({ 'code-all': 49, 'email-all': 5, 'password-all': 5 });
      const [rCode, rEmail, rReset] = await Promise.all([
        codeAnswer(u1Wait, { send: '1' }).then(r => where(r) === '/user/code?s=sent'),
        u2.send('POST', '/user/api/email', { body: { email: 'new2@example.com' } }).then(r => r.status === 200),
        u3.send('POST', '/user/api/password/mail', { body: {} }).then(r => r.status === 200),
      ]);
      assert.equal([rCode, rEmail, rReset].filter(Boolean).length, 1);
      const sum = db.prepare("SELECT SUM(count) AS n FROM counters WHERE day = ? AND key IN ('code-all', 'email-all', 'password-all')").get(day).n;
      assert.equal(sum, 60);
      assert.equal(ctx.auth0.mails.length + ctx.auth0.resets.length, 1);
      // 落ちた2経路は mail-all で止められ、個人枠・回線枠がロールバックされている
      assert.equal(logs.filter(l => l.includes('code_limit mail-all')).length, 2);
      if (!rCode) assert.equal(db.prepare("SELECT COALESCE(SUM(count), 0) AS n FROM counters WHERE key LIKE 'code:%' OR key LIKE 'code-day:%' OR key LIKE 'code-line:%'").get().n, 0);
      if (!rEmail) assert.equal(db.prepare("SELECT COALESCE(SUM(count), 0) AS n FROM counters WHERE key LIKE 'email:%' OR key LIKE 'email-line:%'").get().n, 0);
      if (!rReset) assert.equal(db.prepare("SELECT COALESCE(SUM(count), 0) AS n FROM counters WHERE key LIKE 'password-mail:%' OR key LIKE 'password-line:%'").get().n, 0);
    } finally { console.log = origLog; }
  }

  // 2. 個別枠（code-all=50, email-line=5, password-line=5）と導入前超過（>=60 / >=50）
  {
    const logs = [], origLog = console.log; console.log = (...w) => logs.push(w.join(' '));
    try {
      const { db, u1Wait, u2, u3 } = await setupThree({ 'code-all': 50 });
      // code-all は50で止まる（code_limit code-all）が、共通枠に10残るので email と reset は通る
      assert.equal(where(await codeAnswer(u1Wait, { send: '1' })), '/user/code?s=many');
      assert.ok(logs.some(l => l.includes('code_limit code-all')));
      assert.equal((await u2.send('POST', '/user/api/email', { body: { email: 'new2@example.com' } })).status, 200);
      assert.equal((await u3.send('POST', '/user/api/password/mail', { body: {} })).status, 200);

      // 導入前の超過分（code-all=65）は消さずに保持し、全3経路を止める
      db.prepare("UPDATE counters SET count = 65 WHERE key = 'code-all' AND day = ?").run(day);
      assert.equal(where(await codeAnswer(u1Wait, { send: '1' })), '/user/code?s=many');
      assert.equal((await u2.send('POST', '/user/api/email', { body: { email: 'new2b@example.com' } })).status, 429);
      assert.equal((await u3.send('POST', '/user/api/password/mail', { body: {} })).status, 429);
      assert.equal(db.prepare("SELECT count FROM counters WHERE key = 'code-all' AND day = ?").get(day).count, 65);
      // 1回線の上限（email-line=5, password-line=5）で10通を使い切れない
      db.exec('DELETE FROM counters');
      for (const [prefix, run] of [['email-line', () => u2.send('POST', '/user/api/email', { body: { email: 'new2c@example.com' } })],
        ['password-line', () => u3.send('POST', '/user/api/password/mail', { body: {} })]]) {
        db.exec('DELETE FROM counters');
        const key = `${prefix}:${await hmacHash(prefix === 'email-line' ? '198.51.100.2' : '198.51.100.3')}`;
        db.prepare('INSERT INTO counters (key, day, count) VALUES (?1, ?2, 5)').run(key, day);
        assert.equal((await run()).status, 429, prefix);
      }
    } finally { console.log = origLog; }
  }

  // 3. 明確な拒否は戻し（共通枠も戻る）、成否不明（タイムアウト）は予約を残す
  {
    const { ctx, db, u2, u3 } = await setupThree({ 'code-all': 50, 'email-all': 9 });
    // 残り1枠で email が Resend 500 → ロールバックされるので次の password reset が成功する
    ctx.auth0.mailStatus = 500;
    assert.equal((await u2.send('POST', '/user/api/email', { body: { email: 'new2@example.com' } })).status, 502);
    ctx.auth0.mailStatus = 0;
    assert.equal(db.prepare("SELECT SUM(count) AS n FROM counters WHERE day = ? AND key IN ('code-all', 'email-all', 'password-all')").get(day).n, 59);
    // password reset がタイムアウト（成否不明） → 予約60通目が残るので次の email は 429
    ctx.auth0.resetLost = true;
    const res = await u3.send('POST', '/user/api/password/mail', { body: {} });
    assert.equal(res.status, 200); assert.equal((await res.json()).unsure, true);
    ctx.auth0.resetLost = false;
    assert.equal(db.prepare("SELECT SUM(count) AS n FROM counters WHERE day = ? AND key IN ('code-all', 'email-all', 'password-all')").get(day).n, 60);
    assert.equal((await u2.send('POST', '/user/api/email', { body: { email: 'new2@example.com' } })).status, 429);
  }

  // 4. UTC 日付変更をまたぐ予約と取消しで同じ UTC 日を使う（mailCode・notify）
  {
    const { ctx, db, u2 } = await setupThree();
    const u1 = browser(ctx, '198.51.100.21');
    await u1.signIn({ sub: 'auth0|1', nickname: 'u1', [VIA]: 'passkey' });
    const RealDate = Date;
    let fakeNow = Date.parse('2026-12-30T23:59:59.900Z');
    db.prepare('UPDATE login_transactions SET expires_at = ?').run(fakeNow + 600_000);
    db.prepare('UPDATE web_sessions SET used_at = ?, expires_at = ?').run(fakeNow, fakeNow + 864e5);
    class ShiftDate extends RealDate {
      constructor(...a) { super(...(a.length ? a : [fakeNow])); }
      static now() { return fakeNow; }
    }
    const baseFetch = globalThis.fetch;
    globalThis.Date = ShiftDate;
    globalThis.fetch = async (url, init) => {
      if (url === 'https://api.resend.com/emails') { fakeNow = RealDate.parse('2026-12-31T00:00:00.100Z'); return Response.json({}, { status: 500 }); }
      return baseFetch(url, init);
    };
    try {
      assert.equal((await u2.send('POST', '/user/api/email', { body: { email: 'cross@example.com' } })).status, 502);
      // 12-30 で加算し 12-30 で戻されていること（12-31 に誤って減算・加算されない）
      const rows = db.prepare("SELECT key, day, count FROM counters WHERE key IN ('email-all') OR key LIKE 'email:%' OR key LIKE 'email-line:%'").all();
      assert.ok(rows.length > 0 && rows.every(r => r.day === '2026-12-30' && r.count === 0), JSON.stringify(rows));
      // notify() でも UTC 日付変更をまたいで同じ UTC 日でロールバックされること
      fakeNow = RealDate.parse('2026-12-30T23:59:59.900Z');
      ctx.auth0.methods = [200, [{ type: 'passkey', id: 'passkey|cross-utc', created_at: new RealDate(fakeNow - 1000).toISOString() }]];
      await u1.send('GET', '/user/api/passkey');
      const noticeRows = db.prepare("SELECT key, day, count FROM counters WHERE key LIKE 'notice%'").all();
      assert.ok(noticeRows.length > 0 && noticeRows.every(r => r.day === '2026-12-30' && r.count === 0), JSON.stringify(noticeRows));
    } finally { globalThis.Date = RealDate; globalThis.fetch = baseFetch; }
  }

  // 5. 共通枠（60通）を使い切っても、通知2枠（notice-all=15・notice-blocked=5）は独立して動く
  {
    const ctx = setup(RESCUE), me = browser(ctx), db = ctx.env.DB.db;
    const code = await withCode(ctx, me);
    ctx.auth0.methods[1].push(PASSWORD);
    db.exec('DELETE FROM counters');
    db.prepare("INSERT INTO counters (key, day, count) VALUES ('code-all', ?1, 50), ('email-all', ?1, 10)").run(day);
    ctx.auth0.mails.length = 0;
    // パスキー追加通知（notice-all）が共通枠60満杯でも送信される
    ctx.auth0.methods[1].push(NEWKEY('passkey|notice1'));
    await me.send('GET', '/user/api/passkey');
    assert.equal(ctx.auth0.mails.filter(m => /パスキーが追加/.test(m.subject)).length, 1);
    // リカバリーコード停止通知（notice-blocked）も共通枠60・notice-all=15 満杯でも送信される
    db.prepare("INSERT OR REPLACE INTO counters (key, day, count) VALUES ('notice-all', ?1, 15)").run(day);
    db.exec("UPDATE sync_items SET body = '100' WHERE id LIKE 'code:%'");
    ctx.auth0.mails.length = 0;
    const pc = await blocked(ctx);
    assert.equal(where(await codeAnswer(pc, { recovery: 'aaaa-aaaa-aaaa-aaaa' })), '/user/code?s=blocked&r=1');
    assert.equal(ctx.auth0.mails.filter(m => /リカバリーコードを止めました/.test(m.subject)).length, 1);
    // 共通枠（60通）を使い切っても、通知2枠（notice-all=15・notice-blocked=5）は独立して動く
    void code;
  }

  // 6. mailSignIn: Auth0 照合中に取引行が消えたら Resend 送信せず予約枠を戻す。mail_500 戻し時の DB 例外でも quota.forget() を実行する
  {
    const { ctx, db, u1Wait, u2 } = await setupThree({ 'code-all': 49, 'email-all': 9, 'password-all': 1 });
    // Auth0 への email 問い合わせ中に別タブで used=5 の取引が消える競合を再現
    const origFetch = globalThis.fetch;
    let deletedMidflight = false;
    globalThis.fetch = async (url, init) => {
      if (!deletedMidflight && String(url).includes('/api/v2/users/')) {
        deletedMidflight = true;
        db.exec("DELETE FROM login_transactions WHERE used = 5");
      }
      return origFetch(url, init);
    };
    try {
      assert.equal(where(await codeAnswer(u1Wait, { send: '1' })), '/user/code?s=failed');
    } finally { globalThis.fetch = origFetch; }
    assert.equal(ctx.auth0.mails.length, 0);
    assert.equal(db.prepare("SELECT SUM(count) AS n FROM counters WHERE day = ? AND key IN ('code-all', 'email-all', 'password-all')").get(day).n, 59);

    // mailCode の mail_500 戻しで UPDATE login_transactions が例外を投げても、finally で共通枠が戻る
    ctx.auth0.mailStatus = 500;
    const origPrepare = ctx.env.DB.prepare.bind(ctx.env.DB);
    let failRollbackOnce = true;
    ctx.env.DB.prepare = sql => {
      if (failRollbackOnce && sql.includes("UPDATE login_transactions SET expires_at = ?4, verifier = ?5")) {
        failRollbackOnce = false;
        return { bind: () => ({ run: async () => { throw new Error('d1_transient'); } }) };
      }
      return origPrepare(sql);
    };
    try {
      assert.equal((await u2.send('POST', '/user/api/email', { body: { email: 'rb@example.com' } })).status, 500);
    } finally {
      ctx.env.DB.prepare = origPrepare;
      ctx.auth0.mailStatus = 0;
    }
    assert.equal(db.prepare("SELECT SUM(count) AS n FROM counters WHERE day = ? AND key IN ('code-all', 'email-all', 'password-all')").get(day).n, 59);
  }

  async function hmacHash(ip) {
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('salt'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return Buffer.from(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(ip))).toString('base64url');
  }
});

// 投げ銭の実績（README「投げ銭の実績」）
const TIPS = { ...CODE, KOFI_TOKEN: 'kofi-token', SPONSORS_SECRET: "It's a Secret to Everybody", AUTH0_GITHUB_CONNECTION: 'github' };
const github = { sub: 'github|42', name: 'Octo', nickname: 'octo' };
const tipCount = ctx => count(ctx, 'tips');
const hook = async (ctx, path, body, headers) => { const response = await worker.fetch(new Request(ORIGIN + path, { method: 'POST', body, headers: { 'CF-Connecting-IP': '198.51.100.9', ...headers } }), ctx.env); return [response.status, await response.json()]; };
// 公式の見本（https://help.ko-fi.com/hc/en-us/articles/360004162298 ）と同じ形
const kofi = (ctx, over = {}, raw) => hook(ctx, '/user/api/kofi', new URLSearchParams({ data: raw ?? JSON.stringify({ verification_token: 'kofi-token', message_id: 'm-1', timestamp: '2026-12-30T00:00:00Z', type: 'Donation', is_public: true, from_name: 'Jo Tipper', message: 'Good luck', amount: '3.00',
  url: 'https://ko-fi.com/x', email: 'payer@tips.test', currency: 'JPY', is_subscription_payment: false, is_first_subscription_payment: false, kofi_transaction_id: 't-1', shop_items: null, tier_name: null, shipping: null, ...over }) }).toString(), { 'Content-Type': 'application/x-www-form-urlencoded' });
const sign = async (secret, text) => { const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']); return 'sha256=' + Buffer.from(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text))).toString('hex'); };
const sponsor = async (ctx, over = {}, { event = 'sponsorship', signature } = {}) => { const text = JSON.stringify({ action: 'created', sponsorship: { sponsor: { login: 'octo', id: 42, type: 'User' }, privacy_level: 'private', tier: { is_one_time: true } }, ...over }); return hook(ctx, '/user/api/sponsors', text, { 'Content-Type': 'application/json', 'X-GitHub-Event': event, 'X-Hub-Signature-256': signature ?? await sign(TIPS.SPONSORS_SECRET, text) }); };
const tipped = async who => { const { got, parts } = (await who.session()).user.achievements; return !!(got.oil || parts.oil); };

test('投げ銭: 同じアドレスの人にすぐ付け、二重の知らせと毎月の支払いでも1回だけ。名前もアドレスも金額も残さない', async () => {
  const ctx = setup(TIPS), me = browser(ctx); ctx.auth0.emails['google-oauth2|1'] = 'payer@tips.test'; await me.signIn(google);
  assert.deepEqual(await kofi(ctx, { email: 'Payer@Tips.test' }), [200, { ok: true }]); assert.equal(await tipped(me), true); assert.equal(tipCount(ctx), 0);
  assert.deepEqual(ctx.auth0.searched, ['payer@tips.test', 'Payer@Tips.test']); // 探す所は大文字と小文字を区別する
  const before = JSON.stringify((await me.session()).user.achievements);
  await kofi(ctx); await kofi(ctx, { type: 'Subscription', is_subscription_payment: true }); assert.equal(JSON.stringify((await me.session()).user.achievements), before); assert.equal(tipCount(ctx), 0);
  const all = JSON.stringify(['users', 'sync_items', 'tips', 'counters'].map(table => ctx.env.DB.db.prepare('SELECT * FROM ' + table).all())); assert.doesNotMatch(all, /payer|tips\.test|Tipper|Good luck|3\.00/);
  // 画面が獲得にすると、取った時刻が残る。消えたり、戻ったりしない
  const at = Date.now() - 1000; await me.send('POST', '/user/api/achievements', { body: { got: { oil: at }, parts: {} } }); await kofi(ctx);
  assert.deepEqual((await me.session()).user.achievements, { got: { oil: at }, parts: {} });
});

test('投げ銭: 画面から送っただけでは付かない。ほかの実績は、そのまま保存する', async () => {
  const ctx = setup(TIPS), me = browser(ctx); await me.signIn(google);
  const { achievements } = await (await me.send('POST', '/user/api/achievements', { body: { got: { oil: 1, mat: 1700000000000 }, parts: { oil: ['on'], file: ['about'] } } })).json();
  assert.deepEqual(achievements, { got: { mat: 1700000000000 }, parts: { file: ['about'] } });
});

test('投げ銭: 偽の知らせ、鍵が無いとき、投げ銭ではないもの、テスト送信は、何も残さない', async () => {
  const ctx = setup(TIPS), me = browser(ctx); ctx.auth0.emails['google-oauth2|1'] = 'payer@tips.test'; await me.signIn(google);
  assert.equal((await kofi(ctx, { verification_token: 'x' }))[0], 403); assert.equal((await kofi(ctx, { verification_token: undefined }))[0], 403); assert.equal((await kofi(ctx, {}, 'null'))[0], 400); assert.equal((await kofi(ctx, {}, '{'))[0], 400);
  assert.equal((await hook(ctx, '/user/api/kofi', '{}', { 'Content-Type': 'application/json' }))[0], 415);
  for (const over of [{ type: 'Shop Order' }, { type: 'Commission' }, { email: null }, { email: 'jo.example@example.com' }]) assert.equal((await kofi(ctx, over))[0], 200);
  assert.equal((await sponsor(ctx, {}, { signature: 'sha256=' + '0'.repeat(64) }))[0], 403); assert.equal((await sponsor(ctx, {}, { signature: '' }))[0], 403);
  for (const [over, options] of [[{ action: 'cancelled' }], [{ action: 'edited' }], [{ zen: 'x' }, { event: 'ping' }], [{ sponsorship: { sponsor: { id: 7, type: 'Organization' } } }], [{ sponsorship: { sponsor: null } }]]) assert.deepEqual(await sponsor(ctx, over, options), [200, { ok: true }]);
  assert.equal(tipCount(ctx), 0); assert.equal(await tipped(me), false);
  for (const [path, off] of [['/user/api/kofi', { KOFI_TOKEN: '' }], ['/user/api/kofi', { KOFI_TOKEN: undefined }], ['/user/api/sponsors', { SPONSORS_SECRET: ' ' }]]) { const shut = setup({ ...TIPS, ...off }); assert.equal((path.endsWith('kofi') ? await kofi(shut, { verification_token: '' }) : await sponsor(shut))[0], 503); assert.equal(tipCount(shut), 0); }
  // GitHub の資料にある、署名の見本
  assert.equal(await sign("It's a Secret to Everybody", 'Hello, World!'), 'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17');
  const { hmacHex } = await import(new URL('workers/accounts/src/util.js', root)); assert.equal('sha256=' + await hmacHex("It's a Secret to Everybody", 'Hello, World!'), 'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17');
});

test('投げ銭: まだアカウントが無い人は、同じアドレスでサインインしたときに付く。待っている投げ銭が無ければ、Auth0 には聞かない', async () => {
  const ctx = setup(TIPS), me = browser(ctx); await kofi(ctx); await kofi(ctx); assert.equal(tipCount(ctx), 1);
  ctx.auth0.emails['google-oauth2|1'] = 'payer@tips.test'; ctx.auth0.unsure = ['google-oauth2|1']; await me.signIn(google); assert.equal(await tipped(me), false); assert.equal(tipCount(ctx), 1); // 確かめていないアドレスでは付けない
  ctx.auth0.unsure = []; await me.signIn(google); assert.equal(await tipped(me), true); assert.equal(tipCount(ctx), 0);
  const asked = ctx.auth0.checked.length; await me.signIn(google); assert.equal(ctx.auth0.checked.length, asked);
  // Auth0 に聞けなくても、サインインはできる
  const down = setup(TIPS), you = browser(down); await kofi(down); down.auth0.emailStatus = 500; assert.equal(await you.signIn(google), 'created'); assert.equal(await tipped(you), false); assert.equal(tipCount(down), 1);
  // 表がまだ無くても、サインインはできる
  const bare = setup(TIPS), they = browser(bare); bare.env.DB.db.exec('DROP TABLE tips'); assert.equal(await they.signIn(google), 'created');
});

test('投げ銭: 方法を足したとき、1日1回の確認のときにも付く。知らせのときに Auth0 に聞けなければ、もう一度届くようにする', async () => {
  const ctx = setup(TIPS), me = browser(ctx); await me.signIn(google); ctx.auth0.searchStatus = 500; assert.equal((await kofi(ctx))[0], 500); assert.equal(tipCount(ctx), 1);
  ctx.auth0.states = { 'google-oauth2|1': { email: 'Payer@tips.test', email_verified: true } }; shiftSeats(ctx, 25 * HOUR, ['seen']); await me.session(); assert.equal(await tipped(me), true); assert.equal(tipCount(ctx), 0);
  const hub = setup(TIPS), you = browser(hub); await you.signIn(google); await sponsor(hub); assert.equal(tipCount(hub), 1); assert.equal(await tipped(you), false);
  assert.equal(await you.finish(await you.start({ intent: 'link', method: 'github' }), github), 'linked'); assert.equal(await tipped(you), true); assert.equal(tipCount(hub), 0);
  await sponsor(hub); assert.equal(tipCount(hub), 0); // もうつないである人には、すぐに付く
});

test('投げ銭: 同じアドレスのアカウントが2つあれば両方に付き、消したアカウントには付けない', async () => {
  const ctx = setup(TIPS), a = browser(ctx), b = browser(ctx); await a.signIn(google); await b.signIn(github);
  ctx.auth0.emails['google-oauth2|1'] = ctx.auth0.emails['github|42'] = 'payer@tips.test'; await kofi(ctx); assert.deepEqual([await tipped(a), await tipped(b)], [true, true]);
  const gone = setup(TIPS), me = browser(gone); await me.signIn(google); gone.auth0.emails['google-oauth2|1'] = 'payer@tips.test'; gone.env.DB.db.exec("UPDATE users SET status = 'deleting'"); await kofi(gone); assert.equal(tipCount(gone), 1);
});

test('投げ銭: アドレスが違う人は、届いたコードで受け取る。投げ銭が無いアドレスには送らず、同じ返事をする', async () => {
  const ctx = setup(TIPS), me = browser(ctx); await me.signIn(google); await kofi(ctx);
  const send = async (who, path, body) => { const response = await who.send('POST', path, { body }); return [response.status, await response.json()]; }, mailed = () => /\n(\d{6})\n/.exec(ctx.auth0.mails.at(-1).text)[1];
  assert.deepEqual(await send(me, '/user/api/tip', {}), [200, { got: false }]); assert.equal((await send(me, '/user/api/tip', { email: 'x' }))[0], 400);
  const none = await send(me, '/user/api/tip', { email: 'other@tips.test' }); assert.equal(ctx.auth0.mails.length, 0); assert.equal((await send(me, '/user/api/tip/verify', { code: '000000' }))[1].error, 'wrong_code');
  assert.deepEqual(await send(me, '/user/api/tip', { email: ' Payer@tips.test ' }), none); assert.deepEqual(none, [200, { sent: true }]); assert.deepEqual(ctx.auth0.mails.at(-1).to, ['payer@tips.test']);
  assert.doesNotMatch(JSON.stringify(ctx.env.DB.db.prepare("SELECT * FROM sync_items WHERE app = 'tip'").all()), new RegExp('payer|' + mailed()));
  const wrong = mailed() === '111111' ? '222222' : '111111'; assert.equal((await send(me, '/user/api/tip/verify', { code: wrong }))[1].error, 'wrong_code');
  // コードは、頼んだ人のものだけ
  const you = browser(ctx); await you.signIn(github); assert.equal((await send(you, '/user/api/tip/verify', { code: mailed() }))[1].error, 'code_expired');
  assert.deepEqual(await send(me, '/user/api/tip/verify', { code: ' ' + mailed() }), [200, { got: true }]); assert.equal(await tipped(me), true); assert.equal(tipCount(ctx), 0); assert.equal(ctx.env.DB.db.prepare("SELECT COUNT(*) AS n FROM sync_items WHERE app = 'tip'").get().n, 0);
  assert.deepEqual(await send(me, '/user/api/tip', {}), [200, { got: true }]);
  assert.equal(ctx.env.DB.db.prepare("SELECT COUNT(*) AS n FROM counters WHERE key LIKE 'tip-to:%'").get().n, 0);
  // 確かめられなければ、そう返す
  await kofi(ctx, { email: 'else@tips.test' }); ctx.auth0.emailStatus = 500; assert.deepEqual(await send(you, '/user/api/tip', {}), [200, { got: false, unsure: true }]); ctx.auth0.emailStatus = 0;
  // 自分のアドレスで見つかれば、何も聞かない
  await kofi(ctx, { email: 'you@tips.test' }); ctx.auth0.emails['github|42'] = 'you@tips.test'; assert.deepEqual(await send(you, '/user/api/tip', {}), [200, { got: true }]);
});

test('投げ銭: コードは5回まで、10分まで。送るのは1人1日5通、1つのアドレスに5通、全員で10通まで。残ったものは片付ける', async () => {
  const ctx = setup(TIPS), db = ctx.env.DB.db, me = browser(ctx); await me.signIn(google); await kofi(ctx);
  const ask = (who = me) => who.send('POST', '/user/api/tip', { body: { email: 'payer@tips.test' } }), answer = async code => { const response = await me.send('POST', '/user/api/tip/verify', { body: { code } }); return response.ok ? 'got' : (await response.json()).error; }, mailed = () => /\n(\d{6})\n/.exec(ctx.auth0.mails.at(-1).text)[1];
  assert.equal((await ask()).status, 200); const code = mailed(), wrong = code === '111111' ? '222222' : '111111';
  for (let i = 0; i < 5; i++) assert.equal(await answer(wrong), 'wrong_code'); assert.equal(await answer(code), 'code_expired');
  assert.equal((await ask()).status, 200); db.exec("UPDATE sync_items SET body = json_set(body, '$.until', 1) WHERE app = 'tip'"); assert.equal(await answer(mailed()), 'code_expired');
  for (let i = 0; i < 3; i++) assert.equal((await ask()).status, 200); assert.equal(ctx.auth0.mails.length, 5); assert.equal((await ask()).status, 429);
  const you = browser(ctx, '192.0.2.77'); await you.signIn(github); assert.equal((await ask(you)).status, 200); assert.equal(ctx.auth0.mails.length, 5); // 同じアドレスには、別の人からも送らない。返事は変えない（投げ銭があると分かってしまう）
  // 送れなかった分は数えない
  db.exec("DELETE FROM counters"); ctx.auth0.mailStatus = 500; assert.equal((await ask()).status, 200); assert.equal(db.prepare("SELECT count FROM counters WHERE key = 'tip-all'").get().count, 0); ctx.auth0.mailStatus = 0;
  // 共通の60通にも入る
  db.exec("DELETE FROM counters"); db.prepare("INSERT INTO counters (key, day, count) VALUES ('code-all', ?, 60)").run(new Date().toISOString().slice(0, 10)); const sent = ctx.auth0.mails.length; assert.equal((await ask()).status, 200); assert.equal(ctx.auth0.mails.length, sent);
  db.exec("UPDATE sync_items SET updated_at = 1 WHERE app = 'tip'; INSERT INTO tips VALUES ('old', 1)"); await worker.scheduled({ cron: '27 15 * * *' }, ctx.env); assert.equal(tipCount(ctx), 1); assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sync_items WHERE app = 'tip'").get().n, 0);
  // 送り直しても、先に届いたコードは使える。送れなかったときも同じ。5回まちがえたあとに送り直したら、前の分は使えない
  db.exec("DELETE FROM counters; DELETE FROM sync_items WHERE app = 'tip'"); await ask(); const first = mailed(); await ask(); const second = mailed(), miss = ['111111', '222222', '333333'].find(one => one !== first && one !== second);
  for (let i = 0; i < 5; i++) await answer(miss); ctx.auth0.mailStatus = 500; await ask(); assert.equal(await answer(first), 'wrong_code'); ctx.auth0.mailStatus = 0;
  db.exec("DELETE FROM sync_items WHERE app = 'tip'"); await ask(); const early = mailed(); ctx.auth0.mailStatus = 500; await ask(); ctx.auth0.mailStatus = 0; assert.equal(await answer(early), 'got');
  // サインインしていなければ、受け付けない
  assert.equal((await browser(ctx).send('POST', '/user/api/tip', { body: {} })).status, 401);
});

test('段階3: サインイン3か所の結果案内（日英）とアプリ復帰の扱い', () => {
  const manage = read('account/account.js'), app = read('magi-app/www/account.js');
  const note = (src, key) => {
    const line = src.split('\n').map(s => s.trim()).find(s => s.startsWith(key + ': tr('));
    assert.ok(line, key);
    return line.replace(/,$/, '');
  };
  for (const key of ['denied', 'limited', 'blocked', "'password-off'", "'method-removed'", 'deleting', "'delete-finished'"]) {
    for (const src of [manage, app]) assert.equal(note(src, key), note(home, key));
  }
  // 「メールアドレスで続ける」の下の説明も、トップを正本に3か所でそろえる
  const email = src => src.slice(src.indexOf("tr('Continue with email'")).match(/tr\('Continue with email', 'メールアドレスで続ける'\)[\s\S]*?(tr\('[^']+', '[^']+'\))/)[1];
  assert.equal(email(home), "tr('Existing passkey or password', '登録済みのパスキーまたはパスワード')");
  for (const src of [manage, app]) assert.equal(email(src), email(home));
  // 端末の合い鍵が違うときもアプリは expired。busy はブラウザの開始時の 429 と同じ案内。
  assert.equal(note(manage, 'expired'), note(home, 'expired'));
  assert.match(note(app, 'expired'), /started elsewhere.*別の画面/);
  for (const src of [home, manage]) assert.ok(src.includes('error.status === 429 ? ' + note(app, 'busy').slice(6)));
  for (const src of [home, manage, app]) {
    assert.ok(src.includes("result === 'password-off'"));
    for (const reason of ['The password was changed, so you were signed out.', 'You were signed out for security.']) {
      const at = home.indexOf(reason);
      assert.ok(at > 0 && src.includes(home.slice(at, home.indexOf("')", at))));
    }
  }
  // 管理から戻っただけで、途中の Android サインインを失敗扱いにしない。
  const receive = app.slice(app.indexOf('function accountReceive('), app.indexOf('const accountPending ='));
  const calls = [];
  const open = new Function('accountExchange', 'const ACCOUNT_SITE="https://tk.st", ACCOUNT_RETURN="/user/app", accountSync=true, accountCode=null, accountPending=()=>({at:Date.now()});' + receive + ';return accountReceive;')((...args) => calls.push(args));
  for (const sep of ['#', '?']) assert.equal(open('https://tk.st/user/app' + sep + 'account=manage'), true);
  assert.equal(calls.length, 0);
  open('https://tk.st/user/app#account=denied');
  assert.equal(calls[0][0], 'denied');
});

test('/account/ でアカウントを消しても、同じブラウザに残る別の人の同期は止めない', () => {
  const src = read('account/account.js');
  const stop = src.slice(src.indexOf('function stopSync('), src.indexOf('async function accountRequest('));
  const run = (owner, raw) => {
    const storage = new Map(raw === undefined ? [] : [['magi_sync_v1', raw]]);
    const localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) };
    new Function('localStorage', stop + ';return stopSync;')(localStorage)(owner);
    return storage.get('magi_sync_v1');
  };
  const state = JSON.stringify({ v: 1, owner: 'A', epoch: 1, on: true, left: 1, items: { 'chat:c1': { rev: 3 } } });
  assert.equal(run('B', state), state);
  assert.deepEqual(JSON.parse(run('A', state)), { v: 1, owner: 'A', epoch: 1, on: false, items: { 'chat:c1': { rev: 3 } } });
  assert.equal(run('A', undefined), undefined);
  assert.equal(run('A', '{'), '{');
  assert.ok(src.includes('stopSync(owner);'));
});

test('Auth0 へ進む行は、押す前に再サインインすることを伝える', () => {
  const src = read('account/account.js');
  assert.match(src, /tr\('Add a passkey', 'パスキーを追加'\), tr\('Sign in again to confirm it’s you, then [^']+', '本人確認のため再サインインし、[^']+'\), '', 'passkey', \(\) => accountStart\('passkey'/);
});

test('段階3: パスキー作成とコード入力のキャンセル後も管理の開始元を保つ', () => {
  const src = read('account/account.js');
  const source = src.slice(src.indexOf('function managementSource('), src.indexOf('async function initAccount('));
  const storage = new Map(), location = { hash: '#account=manage', origin: 'https://tk.st' }, history = { state: null };
  const doc = { referrer: 'https://tk.st/user/recovery' };
  const from = new Function('sessionStorage', 'location', 'history', 'document', "const accountFlowKey='tk.account.flow',accountManageKey='tk.account.manage';" + source + ';return managementSource;')(
    { getItem: key => storage.get(key) ?? null }, location, history, doc);
  // トップで認証を始め、再表示できないリカバリーコードの画面から管理を開く。
  storage.set('tk.account.start', String(Date.now()));
  assert.ok(!from('manage', null, true));
  doc.referrer = 'https://other.example/magi-app/www/';
  assert.ok(!from('manage'));
  doc.referrer = 'https://tk.st/magi-app/www/';
  assert.equal(from('manage'), '1'); // 更新前から開いていた Web 版
  doc.referrer = '';
  assert.equal(from('manage', null, false, 'magi'), '1');
  assert.equal(from('manage', 'alice'), 'alice');
  storage.set('tk.account.flow', '1');
  assert.equal(from('manage', null, true), null);
  storage.set('tk.account.manage', 'alice');
  assert.equal(from('manage', null, true), 'alice');
  assert.equal(from('denied', null, true), 'alice');
  assert.ok(!from('manage', null, false));
  assert.equal(from('manage', null, true, 'magi'), '1'); // 新しく始めた経路を優先
  location.hash = '';
  assert.equal(from('', null, true), 'alice');
  assert.ok(!from('', null, false));
  history.state = { magi: '1' };
  assert.equal(from(''), '1');
});

test('管理モーダル専用ホストは固定の API と送信元だけを許可し、削除には本人確認と最後の確定が必要', async () => {
  const panel = 'https://account.tk.st', ctx = setup({ ...MANAGEMENT, PANEL_ORIGIN: panel }), me = browser(ctx);
  await me.signIn(google);
  const ask = (method, key, headers = {}, body) => worker.fetch(new Request(ORIGIN + '/user/api/' + key, {
    method, headers: { Origin: panel, 'Sec-Fetch-Site': 'same-site', 'CF-Connecting-IP': '192.0.2.1',
      Cookie: [...me.jar].map(([k,v]) => k + '=' + v).join('; '), 'Content-Type': 'application/json',
      'X-ST-CSRF': me.csrf, 'X-ST-Account': me.ref, ...headers }, body: JSON.stringify(body),
  }), ctx.env);
  const pre = await ask('OPTIONS', 'delete', { 'Access-Control-Request-Method': 'POST' });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('Access-Control-Allow-Origin'), panel);
  assert.equal(pre.headers.get('Access-Control-Allow-Credentials'), 'true');
  for (const [key, headers] of [['magi/sync', {}], ['session', { Origin: 'https://other.tk.st' }], ['session', { 'Sec-Fetch-Site': 'cross-site' }]]) {
    assert.equal((await ask('GET', key, headers)).headers.get('Access-Control-Allow-Origin'), null);
  }
  const profile = await ask('GET', 'session');
  assert.equal((await profile.json()).user.ref, me.ref);
  assert.equal(profile.headers.get('Access-Control-Allow-Origin'), panel);
  assert.equal((await ask('POST', 'delete', { 'X-ST-CSRF': 'wrong' }, {})).status, 403);
  const denied = await ask('POST', 'delete', {}, {});
  assert.equal((await denied.json()).error, 'confirm_required');
  const login = await ask('POST', 'login', {}, { intent: 'delete', page: 'panel', lang: 'ja' });
  const auth = new URL((await login.json()).url);
  for (const line of login.headers.getSetCookie()) {
    const [k,v] = line.split(';')[0].split('=');
    me.jar.set(k, v);
  }
  assert.equal(await me.finish(auth, google), panel + '/return#account=confirm-delete');
  assert.ok((await me.session()).user);
  assert.equal((await ask('POST', 'delete', {}, {})).status, 200);
  assert.equal((await me.session()).user, null);
});

test('管理モーダルからのパスキー追加でコード確認を挟むとき、CSP form-action に passkey と account の両方を許可する', async () => {
  const panel = 'https://account.tk.st', passkeyOrigin = 'https://passkey.auth.tk.st';
  const ctx = setup({
    ...MANAGEMENT, PANEL_ORIGIN: panel, PASSKEY_ORIGIN: passkeyOrigin, PASSKEY_ADD: 'true',
    PASSWORD_CODE: '2026-12-26T00:00:00+09:00', RESEND_API_KEY: 're_test',
  });
  ctx.auth0.methods = [200, [{ id: 'passkey|old', type: 'passkey', created_at: '2026-12-25T00:00:00.000Z' }]];
  const me = browser(ctx);
  await me.signIn({ sub: 'auth0|1', name: 'Me', 'https://tk.st/via': 'passkey' });
  const ask = (method, key, body) => worker.fetch(new Request(ORIGIN + '/user/api/' + key, {
    method, headers: { Origin: panel, 'Sec-Fetch-Site': 'same-site', 'CF-Connecting-IP': '192.0.2.1',
      Cookie: [...me.jar].map(([k, v]) => k + '=' + v).join('; '), 'Content-Type': 'application/json',
      'X-ST-CSRF': me.csrf, 'X-ST-Account': me.ref }, body: JSON.stringify(body),
  }), ctx.env);
  const login = await ask('POST', 'login', { intent: 'passkey', page: 'panel', lang: 'ja' });
  assert.equal(login.status, 200);
  const auth = new URL((await login.json()).url);
  for (const line of login.headers.getSetCookie()) {
    const [k, v] = line.split(';')[0].split('=');
    me.jar.set(k, v);
  }
  // Auth0 側で新しいパスキーが既に作成された経路（!entry.proven → コード確認後に account.tk.st/return へ戻る）
  ctx.auth0.methods = [200, [
    { id: 'passkey|old', type: 'passkey', created_at: '2026-12-25T00:00:00.000Z' },
    { id: 'passkey|new', type: 'passkey', created_at: new Date(Date.now() + 5000).toISOString() },
  ]];
  const toCodeUrl = await me.finish(auth, { sub: 'auth0|1', name: 'Me', 'https://tk.st/via': 'password' });
  assert.match(toCodeUrl, /\/user\/code\?.*p=panel/);
  const codeRes = await worker.fetch(new Request(new URL(toCodeUrl, ORIGIN), {
    headers: { Cookie: [...me.jar].map(([k, v]) => k + '=' + v).join('; ') },
  }), ctx.env);
  assert.equal(codeRes.status, 200);
  const csp = codeRes.headers.get('Content-Security-Policy') || '';
  assert.match(csp, /form-action 'self' https:\/\/passkey\.auth\.tk\.st https:\/\/account\.tk\.st;/);
});

test('パスワード再設定メールの送信失敗後に枠の取消しが失敗しても502 mail_failedを返す', async () => {
  const ctx = setup(GUARD), me = browser(ctx), { DB } = ctx.env;
  ctx.auth0.emails['auth0|1'] = 'me@example.com';
  await me.signIn(PWD);
  await me.session();
  ctx.auth0.resetStatus = 500;
  const batch = DB.batch.bind(DB);
  DB.batch = async list => {
    if (list.some(s => String(s?.sql || '').includes('SET count = count - 1'))) throw new Error('forget_failed');
    return batch(list);
  };
  const res = await me.send('POST', '/user/api/password/mail', { body: {} });
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { error: 'mail_failed' });
});

test('PANEL_ORIGIN無効時は/user/code?p=panelの戻り先とform-actionを/account/へフォールバックする', async () => {
  const ctx = setup({ ...MANAGEMENT, PANEL_ORIGIN: '' }), me = browser(ctx);
  const res = await me.send('GET', '/user/code?p=panel', { site: 'none' });
  assert.equal(res.status, 410);
  const html = await res.text();
  assert.match(html, /href="\/account\/"/);
  assert.doesNotMatch(html, /account\.tk\.st/);
  assert.doesNotMatch(res.headers.get('Content-Security-Policy') || '', /account\.tk\.st/);
});
