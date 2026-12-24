// Auth0 とのやりとり（OpenID Connect の認可コード + PKCE）。
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { randomToken, sha256 } from './util.js';

export const CALLBACK_PATH = '/user/api/callback';
export const issuerOf = env => `https://${env.AUTH0_DOMAIN}/`;
const ready = env => !!env.AUTH0_DOMAIN && !!env.AUTH0_CLIENT_ID && !!env.AUTH0_CLIENT_SECRET && !!env.IP_SALT;
export const configured = env => env.LOGIN_ENABLED === 'true' && ready(env);
// アカウントの削除は、新しいサインインを止めている間も受け付ける
export const deletable = env => ready(env) && !!env.AUTH0_TENANT_DOMAIN && !!env.AUTH0_MGMT_CLIENT_ID && !!env.AUTH0_MGMT_CLIENT_SECRET;

// 公開鍵は isolate の中で使い回す（jose が期限と、知らない鍵が来たときの取り直しの間隔を見る）
const keySets = new Map();
function keySet(issuer) {
  if (!keySets.has(issuer)) keySets.set(issuer, createRemoteJWKSet(new URL('.well-known/jwks.json', issuer)));
  return keySets.get(issuer);
}

export async function authorizeRequest(env, { signup = false, connection = null, fresh = false, mark = '', hint = '' } = {}) {
  // mark は、戻るページの印（index.js の pageOf）
  const state = randomToken() + mark, nonce = randomToken(), verifier = randomToken();
  const url = new URL('authorize', issuerOf(env));
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: env.AUTH0_CLIENT_ID,
    redirect_uri: env.PUBLIC_ORIGIN + CALLBACK_PATH,
    scope: 'openid profile',
    state, nonce,
    code_challenge: await sha256(verifier),
    code_challenge_method: 'S256',
    // Auth0 側に残ったセッションで、確認なしにサインインさせない（アプリ間の SSO はしない）
    prompt: 'login',
    // いま確かめ直したこと（auth_time）を ID トークンに入れてもらう。prompt は、URL を書き換えれば外せてしまう
    ...(fresh ? { max_age: '0' } : {}),
    ...(signup ? { screen_hint: 'signup' } : {}),
    ...(connection ? { connection } : {}),
    // メールアドレスの欄に、最初から入れておく
    ...(hint ? { login_hint: hint } : {}),
  }).toString();
  return { url: url.toString(), state, nonce, verifier };
}

// 認可コードを ID トークンに替えて検証する。トークンは確かめたら捨て、どこにも保存しない
export async function redeemCode(env, { code, nonce, verifier, fresh = false }) {
  const issuer = issuerOf(env);
  const response = await fetch(new URL('oauth/token', issuer), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({
      grant_type: 'authorization_code', client_id: env.AUTH0_CLIENT_ID, client_secret: env.AUTH0_CLIENT_SECRET,
      code, code_verifier: verifier, redirect_uri: env.PUBLIC_ORIGIN + CALLBACK_PATH,
    }),
  });
  if (!response.ok) throw new Error('token_' + response.status);
  const { id_token: idToken } = await response.json();
  const { payload } = await jwtVerify(idToken, keySet(issuer), {
    issuer, audience: env.AUTH0_CLIENT_ID, algorithms: ['RS256'], clockTolerance: 60, maxTokenAge: '10m',
    requiredClaims: ['sub', 'nonce', 'exp'],
  });
  if (payload.nonce !== nonce) throw new Error('nonce_mismatch');
  if (fresh && !(payload.auth_time > Date.now() / 1000 - 300)) throw new Error('stale_auth');
  const method = methodOf(payload.sub);
  // 出すのをやめた方法の人も、アカウントの削除（fresh）はできるようにする
  if (!method || !fresh && !connectionOf(env, method)) throw new Error('unknown_connection');
  // データベース接続の name はメールアドレスなので使わない（nickname は @ の前だけ）
  // GitHub などで名前を決めていない人の name も、メールアドレスになることがある（LINE の名前に入る @ はそのまま使う）
  const label = method === 'passkey' || !payload.name || /^\S+@\S+\.\S+$/.test(payload.name) ? payload.nickname : payload.name;
  return { issuer, sub: payload.sub, method, name: String(label || '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 40) };
}

// sub の先頭は接続の種類。passkey は Auth0 のデータベース接続で、パスワードの人も含む。ほかの接続を Auth0 で消し忘れても、ここで断る
function methodOf(sub) {
  return { 'google-oauth2': 'google', github: 'github', line: 'line', auth0: 'passkey' }[/^([a-z0-9-]+)\|/.exec(sub)?.[1]] ?? null;
}
// 使える方法（画面に出す順）と、Auth0 の接続の名前を入れる変数。名前を入れるまで、その方法は出さず、受け付けない
const CONNECTIONS = { google: 'AUTH0_GOOGLE_CONNECTION', github: 'AUTH0_GITHUB_CONNECTION', line: 'AUTH0_LINE_CONNECTION', passkey: 'AUTH0_PASSKEY_CONNECTION' };
export const connectionOf = (env, method) => Object.hasOwn(CONNECTIONS, method) && env[CONNECTIONS[method]] || null;
export const offered = env => Object.keys(CONNECTIONS).filter(method => connectionOf(env, method));

// Management API。独自ドメインではなく、テナントのドメインで呼ぶ。トークンは使うたびに取り、保存しない
export async function management(env) {
  const origin = `https://${env.AUTH0_TENANT_DOMAIN}`;
  const response = await fetch(`${origin}/oauth/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000),
    body: JSON.stringify({
      grant_type: 'client_credentials', client_id: env.AUTH0_MGMT_CLIENT_ID, client_secret: env.AUTH0_MGMT_CLIENT_SECRET,
      audience: `${origin}/api/v2/`,
    }),
  });
  if (!response.ok) throw new Error('mgmt_token_' + response.status);
  const { access_token: token, scope = '' } = await response.json();
  const call = (method, sub, path = '') => fetch(`${origin}/api/v2/users/${encodeURIComponent(sub)}${path}`, {
    method, headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000),
  });
  return Object.assign(call, { can: name => scope.split(' ').includes(name) });
}
// Auth0 側の利用者を消す。もう居ない人（404）は、消えたものとして扱う
export async function deleteAuth0Users(env, subs) {
  const call = await management(env);
  for (const sub of subs) {
    const { ok, status } = await call('DELETE', sub);
    if (!ok && status !== 404) throw new Error('mgmt_delete_' + status);
  }
}
// 登録したメールアドレス。並びの早いものを返し、どの方法にも無ければ空。権限（read:users）が無いと 403 になる
export async function emailOf(call, subs, { sure = false } = {}) {
  const found = await Promise.allSettled(subs.map(async sub => {
    const response = await call('GET', sub, '?fields=email&include_fields=true');
    if (response.status === 404) return '';
    if (!response.ok) throw new Error('mgmt_email_' + response.status);
    const { email } = await response.json();
    return typeof email === 'string' ? email : '';
  }));
  const email = found.find(({ value }) => value)?.value, failed = found.find(({ reason }) => reason);
  if (failed && (sure || !email)) throw failed.reason; // 1つだけ失敗しても、ほかで分かれば出す。sure は、取り違えると困るとき
  return email || '';
}
// 作ってあるパスキーと、パスワードの有無。権限（read:authentication_methods）が無いと 403 になる
export async function passkeysOf(env, sub, call) {
  call ||= await management(env);
  const response = await call('GET', sub, '/authentication-methods');
  if (!response.ok) throw new Error('mgmt_methods_' + response.status);
  const rows = await response.json(), ids = rows.filter(row => row.type === 'passkey').map(row => row.id);
  return {
    count: ids.length, password: rows.some(row => row.type === 'password'), deletable: call.can('delete:authentication_methods'),
    // 全部消す（権限は delete:authentication_methods）。もう無いもの（404）は、消えたものとして扱う
    async remove() {
      for (const id of ids) {
        const { ok, status } = await call('DELETE', sub, '/authentication-methods/' + encodeURIComponent(id));
        if (!ok && status !== 404) throw new Error('mgmt_passkey_' + status);
      }
    },
  };
}
