// Auth0 とのやりとり（OpenID Connect の認可コード + PKCE）。
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { randomToken, sha256 } from './util.js';

export const CALLBACK_PATH = '/user/api/callback';
export const issuerOf = env => `https://${env.AUTH0_DOMAIN}/`;
export const configured = env => env.LOGIN_ENABLED === 'true' && !!env.AUTH0_DOMAIN && !!env.AUTH0_CLIENT_ID
  && !!env.AUTH0_CLIENT_SECRET && !!env.IP_SALT;

// 公開鍵は isolate の中で使い回す（jose が期限と、知らない鍵が来たときの取り直しの間隔を見る）
const keySets = new Map();
function keySet(issuer) {
  if (!keySets.has(issuer)) keySets.set(issuer, createRemoteJWKSet(new URL('.well-known/jwks.json', issuer)));
  return keySets.get(issuer);
}

export async function authorizeRequest(env, { signup = false, connection = null } = {}) {
  const state = randomToken(), nonce = randomToken(), verifier = randomToken();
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
    ...(signup ? { screen_hint: 'signup' } : {}),
    ...(connection ? { connection } : {}),
  }).toString();
  return { url: url.toString(), state, nonce, verifier };
}

// 認可コードを ID トークンに替えて検証する。トークンは確かめたら捨て、どこにも保存しない
export async function redeemCode(env, { code, nonce, verifier }) {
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
  const method = methodOf(payload.sub);
  if (!method) throw new Error('unknown_connection');
  // データベース接続の name はメールアドレスなので使わない（nickname は @ の前だけ）
  const label = method === 'google' ? payload.name || payload.nickname : payload.nickname;
  return { issuer, sub: payload.sub, method, name: String(label || '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 40) };
}

// sub の先頭は接続の種類。ほかの接続を Auth0 で消し忘れても、ここで断る
function methodOf(sub) {
  return sub.startsWith('google-oauth2|') ? 'google' : sub.startsWith('auth0|') ? 'passkey' : null;
}
export const connectionOf = (env, method) => method === 'google' ? env.AUTH0_GOOGLE_CONNECTION : env.AUTH0_PASSKEY_CONNECTION;
