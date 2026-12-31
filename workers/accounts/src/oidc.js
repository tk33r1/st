// Auth0 とのやりとり（OpenID Connect の認可コード + PKCE）。
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { randomToken, sha256 } from './util.js';

const VIA = 'https://tk.st/via';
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

// パスワードの有無を、本人のトークンで聞く先（My Account API）。Management API の一覧には、決めてある人でも載らなかった（設計書の 7）。
// メールアドレスかパスキーの画面へ直接進むときだけ、このトークンも頼む
const accountApi = env => env.AUTH0_ACCOUNT_API === 'true' ? issuerOf(env) + 'me/' : null;
// パスキーを足す権限。頼むのは「パスキーを追加」の1回だけ（adding）
const ADD_SCOPE = 'create:me:authentication_methods';
export const ASKED = /^(?:(?:ja|en)\.)?me(-signup)?\./; // このトークンも頼んだ1回分の nonce の印。断られたら、頼まずにやり直す（index.js の callback）
export const langOfNonce = nonce => /^(ja|en)\./.exec(String(nonce || ''))?.[1] || '';
export async function authorizeRequest(env, { signup = false, connection = null, mark = '', hint = '', ask = true, adding = false, lang = '' } = {}) {
  // mark は、戻るページの印（index.js の pageOf）
  const audience = ask && connection && connection === env.AUTH0_PASSKEY_CONNECTION ? accountApi(env) : null;
  const locale = lang === 'ja' || lang === 'en' ? lang : '';
  const state = randomToken() + mark, nonce = (locale ? locale + '.' : '') + (audience ? signup ? 'me-signup.' : 'me.' : '') + randomToken(), verifier = randomToken();
  const url = new URL('authorize', issuerOf(env));
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: env.AUTH0_CLIENT_ID,
    redirect_uri: env.PUBLIC_ORIGIN + CALLBACK_PATH,
    scope: 'openid profile' + (audience ? ' read:me:authentication_methods' + (adding ? ' ' + ADD_SCOPE : '') : ''),
    ...(audience ? { audience } : {}),
    state, nonce,
    code_challenge: await sha256(verifier),
    code_challenge_method: 'S256',
    // Auth0 側に残ったセッションで、確認なしにサインインさせない（アプリ間の SSO はしない）
    prompt: 'login',
    // いま入ったこと（auth_time）を ID トークンに入れてもらい、戻ったところで確かめる（redeemCode）
    max_age: '0',
    ...(signup ? { screen_hint: 'signup' } : {}),
    ...(connection ? { connection } : {}),
    // メールアドレスの欄に、最初から入れておく
    ...(hint ? { login_hint: hint } : {}),
    // Auth0 の画面の言語を、tk.st で選んでいる言語に合わせる
    ...(locale ? { ui_locales: locale } : {}),
  }).toString();
  return { url: url.toString(), state, nonce, verifier };
}

// started は、このサインインを始めた時刻。それより前に入ったままのものは受け取らない（Auth0 の Force Reauthentication の資料の形）。
// 時計のずれは10秒まで許す
const CLOCK = 10_000;
// 認可コードを ID トークンに替えて検証する。トークンは確かめたら捨て、どこにも保存しない。token は、パスワードの有無を1回聞くためだけに返す
export async function redeemCode(env, { code, nonce, verifier, started, fresh = false }) {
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
  const { id_token: idToken, access_token: token, scope } = await response.json();
  const { payload } = await jwtVerify(idToken, keySet(issuer), {
    issuer, audience: env.AUTH0_CLIENT_ID, algorithms: ['RS256'], clockTolerance: 60, maxTokenAge: '10m',
    requiredClaims: ['sub', 'nonce', 'exp'],
  });
  if (payload.nonce !== nonce) throw new Error('nonce_mismatch');
  // SIGN_IN_TIME を "false" にすると、本人確認（fresh）とパスキーの追加だけで確かめる。認証先が時刻を返さず、だれも入れなくなったときの戻し方（README）
  if (fresh || env.SIGN_IN_TIME !== 'false') {
    if (typeof payload.auth_time !== 'number') throw new Error('no_auth_time');
    if (!(payload.auth_time * 1000 >= started - CLOCK)) throw new Error('stale_auth');
    // 本人確認は、始めた後でも5分より前なら受け取らない。パスキーを足すとき（'started'）は、入ったあとに Auth0 の画面でも作れるので、5分では切らない（始めてから戻るまでの期限は同じ）
    if (fresh === true && !(payload.auth_time > Date.now() / 1000 - 300)) throw new Error('stale_auth');
  }
  const method = methodOf(payload.sub);
  // 出すのをやめた方法の人も、アカウントの削除（fresh）はできるようにする
  if (!method || !fresh && !connectionOf(env, method)) throw new Error('unknown_connection');
  // データベース接続の name はメールアドレスなので使わない（nickname は @ の前だけ）
  // GitHub などで名前を決めていない人の name も、メールアドレスになることがある（LINE の名前に入る @ はそのまま使う）
  const label = method === 'passkey' || !payload.name || /^\S+@\S+\.\S+$/.test(payload.name) ? payload.nickname : payload.name;
  // 何で入ったか。Auth0 の標準の印には無いので、Action が足す（README）。パスワードの人とパスキーの人は、sub では見分けられない
  // 知らない名前は、分からないものとして扱う（Auth0 が呼び方を変えても、パスキーの人を断らない）。データベース接続に別の入り方を足したら、ここにも足す
  const via = method === 'passkey' && { passkey: 'passkey', pwd: 'password' }[payload[VIA]] || null;
  return { issuer, sub: payload.sub, method, via, token: ASKED.test(nonce) && method === 'passkey' ? token : null,
    // 頼んだとおりなら scope は省かれることがある（RFC 6749 の 5.1）。減らされたときは、足す権限が無い
    mayAdd: typeof scope !== 'string' || scope.split(' ').includes(ADD_SCOPE), name: String(label || '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 40) };
}

// パスワードがあれば true、無ければ false。どちらとも言えない答えなら例外にする
export async function passwordOf(env, token) {
  const response = await fetch(accountApi(env) + 'v1/authentication-methods?type=password', { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3000) });
  if (!response.ok) throw new Error('me_' + response.status);
  const { authentication_methods: rows } = await response.json();
  if (!Array.isArray(rows)) throw new Error('me_shape');
  return rows.some(row => row.type === 'password');
}

// パスキーを、本人のトークンで足す（My Account API。資料は設計書の「パスキーを足す」）。begin が作り方（ブラウザに渡すもの）と、Auth0 側の1回分の印（session）を返し、finish で登録する。
// session は60秒ほどで切れ、1回しか使えない。断られたら、Auth0 が返した名前を error に付ける
async function addingCall(env, token, path, body) {
  const response = await fetch(accountApi(env) + 'v1/authentication-methods' + path, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10_000), body: JSON.stringify(body),
  });
  if (response.ok) return response.json();
  const { type = '', title = '' } = await response.json().catch(() => ({}));
  throw Object.assign(new Error(`me_add_${response.status}`), { status: response.status, reason: `${type} ${title}`.replace(/[^\w:/. -]/g, '').slice(0, 100) });
}
export async function beginPasskey(env, token) {
  const { auth_session: session, authn_params_public_key: options } = await addingCall(env, token, '', { type: 'passkey', connection: env.AUTH0_PASSKEY_CONNECTION });
  if (typeof session !== 'string' || !options?.challenge || !options.user?.id) throw new Error('me_shape');
  return { session, options };
}
// 足したパスキーの ID を返す
export const finishPasskey = async (env, token, session, credential) => String((await addingCall(env, token, '/passkey%7Cnew/verify', { auth_session: session, authn_response: credential }))?.id || '');

// sub の先頭は接続の種類。passkey は Auth0 のデータベース接続で、パスワードの人も含む。ほかの接続を Auth0 で消し忘れても、ここで断る
function methodOf(sub) {
  return { 'google-oauth2': 'google', github: 'github', line: 'line', auth0: 'passkey' }[/^([a-z0-9-]+)\|/.exec(sub)?.[1]] ?? null;
}
// 使える方法（画面に出す順）と、Auth0 の接続の名前を入れる変数。名前を入れるまで、その方法は出さず、受け付けない
const CONNECTIONS = { google: 'AUTH0_GOOGLE_CONNECTION', github: 'AUTH0_GITHUB_CONNECTION', line: 'AUTH0_LINE_CONNECTION', passkey: 'AUTH0_PASSKEY_CONNECTION' };
export const connectionOf = (env, method) => Object.hasOwn(CONNECTIONS, method) && env[CONNECTIONS[method]] || null;
export const offered = env => Object.keys(CONNECTIONS).filter(method => connectionOf(env, method));

// Management API。独自ドメインではなく、テナントのドメインで呼ぶ。トークンはこの Worker のメモリにだけ置いて使い回し、保存しない
// 無料プランで呼べるのは、全員分を合わせて1秒に2回まで（続けて2回まで。Auth0 の Rate Limit Configurations）。断られた（429）ら、間を空けてやり直す。
// wait は、1つの用事の中で、やり直しを待ってよい時間の合計（ミリ秒）。通信そのものの時間は数えない
// 使い回すのは長くて1時間（Auth0 の期限は24時間）。Auth0 で権限を足したときや、鍵を替えたときに、早く効くように
const tokens = new Map(), KEEP = 3600;
export async function management(env, { wait = 2000 } = {}) {
  const origin = `https://${env.AUTH0_TENANT_DOMAIN}`;
  let left = wait;
  const patient = async (url, options) => {
    for (let tries = 1; ; tries++) {
      const response = await fetch(url, { ...options, signal: AbortSignal.timeout(8000) });
      const pause = tries * 500 + Math.random() * 200;
      if (response.status !== 429 || pause > left) return response;
      left -= pause;
      await response.body?.cancel();
      await new Promise(done => setTimeout(done, pause));
    }
  };
  const key = `${origin} ${env.AUTH0_MGMT_CLIENT_ID}`;
  const take = async () => {
    const response = await patient(`${origin}/oauth/token`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'client_credentials', client_id: env.AUTH0_MGMT_CLIENT_ID, client_secret: env.AUTH0_MGMT_CLIENT_SECRET,
        audience: `${origin}/api/v2/`,
      }),
    });
    if (!response.ok) throw new Error('mgmt_token_' + response.status);
    const { access_token: token, scope = '', expires_in: left = 0 } = await response.json(), got = { token, scope, until: Date.now() + Math.min(left - 60, KEEP) * 1000 };
    if (got.until > Date.now()) tokens.set(key, got);
    return got;
  };
  const kept = tokens.get(key), reused = kept?.until > Date.now();
  let held = reused ? kept : await take(), renewed;
  const ask = async (method, path, body) => {
    const send = () => patient(`${origin}/api/v2/${path}`, {
      method, headers: { Authorization: `Bearer ${held.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const sent = held, response = await send();
    if (response.status !== 401 || !reused || sent !== kept) return response;
    // 使い回したトークンが、もう使えなかった。1回だけ取り直す。同時に断られた分は、同じ1回を待つ
    await response.body?.cancel();
    if (tokens.get(key) === kept) tokens.delete(key);
    held = await (renewed ||= take());
    return send();
  };
  const call = (method, sub, path = '', body) => ask(method, `users/${encodeURIComponent(sub)}${path}`, body);
  return Object.assign(call, {
    can: name => held.scope.split(' ').includes(name),
    byEmail: (email, fields = 'user_id,email,email_verified') => ask('GET', `users-by-email?fields=${fields}&include_fields=true&email=${encodeURIComponent(email)}`),
  });
}
// 本人の確認済みアドレスで、最初に開く画面だけを決める。検索結果からログインや接続はしない。
// Auth0 のデータベース接続は小文字で保存される。Google など同じアドレスの別の接続は数えない。
export async function emailLinkScreen(env, subs) {
  if (!deletable(env)) return { signup: true };
  const call = await management(env);
  const hint = firstEmail(await emailsOf(call, subs, { requireVerified: true }), true);
  if (!hint) return { signup: true };
  const res = await call.byEmail(hint.toLowerCase(), 'identities');
  if (!res.ok) throw new Error('mgmt_by_email_' + res.status);
  const users = await res.json();
  // login_hint を付けるとパスキー選択を飛ばすため、既存登録や判別不能のときは両方外す。
  if (!Array.isArray(users)) return {};
  for (const { identities } of users) {
    if (!Array.isArray(identities) || !identities.length) return {};
    if (identities.some(id => !id.connection || id.connection === connectionOf(env, 'passkey'))) return {};
  }
  return { signup: true, hint };
}
// Auth0 側の利用者を消す。もう居ない人（404）は、消えたものとして扱う
export async function deleteAuth0Users(env, subs) {
  const call = await management(env);
  for (const sub of subs) {
    const { ok, status } = await call('DELETE', sub);
    if (!ok && status !== 404) throw new Error('mgmt_delete_' + status);
  }
}
// 登録したメールアドレスを、方法ごとに読む。権限（read:users）が無いと 403 になる
export const emailsOf = (call, subs, { requireVerified = false } = {}) => Promise.allSettled(subs.map(async sub => {
  const response = await call('GET', sub, requireVerified ? '?fields=email,email_verified&include_fields=true' : '?fields=email&include_fields=true');
  if (response.status === 404) return '';
  if (!response.ok) throw new Error('mgmt_email_' + response.status);
  const { email, email_verified: verified } = await response.json();
  if (requireVerified && email && verified !== true) throw new Error('unverified_email');
  return typeof email === 'string' ? email : '';
}));
// 投げ銭の持ち主を探すとき用。Auth0 で確かめ済みのアドレスだけを、小文字にそろえて使う
const verified = ({ email, email_verified: sure }) => sure === true && typeof email === 'string' ? email.toLowerCase() : '';
// そのアドレスの人。探す所は大文字と小文字を区別する（Search Users by Email の資料）ので、届いたままの形でも探す
export async function subsOfEmail(call, email) {
  const found = [];
  for (const one of new Set([email.toLowerCase(), email])) {
    const response = await call.byEmail(one);
    if (!response.ok) throw new Error('mgmt_by_email_' + response.status);
    found.push(...await response.json());
  }
  return [...new Set(found.filter(user => verified(user) === email.toLowerCase()).map(user => String(user.user_id)))];
}
export async function verifiedEmail(call, sub) {
  const response = await call('GET', sub, '?fields=email,email_verified&include_fields=true');
  if (response.status === 404) return '';
  if (!response.ok) throw new Error('mgmt_email_' + response.status);
  return verified(await response.json());
}
// 並びの早いものを選ぶ。どの方法にも無ければ空
export function firstEmail(found, sure = false) {
  const email = found.find(({ value }) => value)?.value, failed = found.find(({ reason }) => reason);
  if (failed && (sure || !email)) throw failed.reason; // 1つだけ失敗しても、ほかで分かれば出す。sure は、取り違えると困るとき
  return email || '';
}
export const emailOf = async (call, subs, { sure = false } = {}) => firstEmail(await emailsOf(call, subs), sure);
// 確かめ終わったメールアドレスに替える（権限は update:users）。ほかの人が使っているときは false
export async function changeEmail(env, call, sub, email) {
  const response = await call('PATCH', sub, '', { email, email_verified: true, connection: env.AUTH0_PASSKEY_CONNECTION });
  if (response.ok) return true;
  const { message } = await response.json().catch(() => ({}));
  if ([400, 409].includes(response.status) && /already exists/i.test(message)) return false;
  throw new Error('mgmt_change_' + response.status);
}

// パスワードを決め直した時刻（無ければ 0、もう居ない人は null）。登録のときに決めただけなら、記録は付かない
export const resetAt = async (call, sub) => { const user = await userState(call, sub); return user && user.reset; };
// Auth0 側の今の状態。もう居ない人は null。blocked は、管理画面で止めた人（Get a User の資料）
export async function userState(call, sub) {
  // 資料（Get a User）では、fields を付けなければ全部の項目が返り、その中に last_password_reset がある。fields で絞っていたときは、本物で変更に気付けず、付けずに聞くと気付けた（2026-12-25）。絞ると返らないことは、資料には無い。
  // email は、待っている投げ銭と合わせるためだけに使う（index.js の claimTips）。created は、いまの操作で作られた登録かを見分けるためだけに使う（index.js の dropStranger）。ほかの項目は使わない。どれも保存も記録もしない
  const response = await call('GET', sub);
  if (response.status === 404) return null; // Auth0 から消えた人
  if (!response.ok) throw new Error('mgmt_reset_' + response.status);
  const user = await response.json();
  return { blocked: user.blocked === true, reset: Date.parse(user.last_password_reset) || 0, created: Date.parse(user.created_at) || 0, email: verified(user) };
}
// パスワードを決め直すためのメールを、Auth0 に送ってもらう（サインインの画面の「アカウントにサインインできませんか？」と同じもの）
export async function mailReset(env, email) {
  const response = await fetch(new URL('dbconnections/change_password', issuerOf(env)), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000),
    body: JSON.stringify({ client_id: env.AUTH0_CLIENT_ID, email, connection: env.AUTH0_PASSKEY_CONNECTION }),
  });
  if (!response.ok) throw new Error('reset_' + response.status);
}

// パスキーの保存先の名前。番号（AAGUID）から確かに分かるものだけ。保存先の会社などが番号を届け出た一覧（passkeydeveloper/passkey-authenticator-aaguids の aaguid.json）から写した61個（2027-01-01）。開発用の部品（Thales の SDK）と検査の道具の6つは、名前を出しても分からないので除いた。
// この一覧は2027-01-06に空になるので、読みに行かず、ここに持つ。その後に増えた保存先は、FIDO の一覧（https://c-mds.fidoalliance.org）で確かめて足す。
// 知らない番号と、空の番号（iPhone と Mac で多い）は、名前を出さない。番号は本人が偽れるので、見分ける助けにだけ使う
export const STORES = {
  'ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4': 'Google Password Manager', 'adce0002-35bc-c60a-648b-0b25f1f05503': 'Chrome on Mac',
  'fbfc3007-154e-4ecc-8c0b-6e020557d7bd': 'Apple Passwords', 'dd4ec289-e01d-41c9-bb89-70fa845d4bf2': 'Apple Passwords',
  '08987058-cadc-4b81-b6e1-30de50dcbe96': 'Windows Hello', '9ddd1817-af5a-4672-a2b9-3e3dd95000a9': 'Windows Hello', '6028b017-b1d4-4c02-b4b3-afcdafc96bb2': 'Windows Hello',
  'bada5566-a7aa-401f-bd96-45619a55120d': '1Password', 'd548826e-79b4-db40-a3d8-11116f7e8349': 'Bitwarden', '531126d6-e717-415c-9320-3d9aa6981239': 'Dashlane',
  'b84e4048-15dc-4dd0-8640-f4f60813c8af': 'NordPass', '0ea242b4-43c4-4a1b-8b17-dd6d0b6baec6': 'Keeper',
  '53414d53-554e-4700-0000-000000000000': 'Samsung Pass', 'd3452668-01fd-4c12-926c-83a4204853aa': 'Microsoft Password Manager', '771b48fd-d3d4-4f74-9232-fc157ab0507a': 'Edge on Mac', 'b5397666-4885-aa6b-cebf-e52262a439a2': 'Chromium Browser',
  '50726f74-6f6e-5061-7373-50726f746f6e': 'Proton Pass', 'b78a0a55-6ef8-d246-a042-ba0f6d55050c': 'LastPass', 'fdb141b2-5d84-443e-8a35-4698c205a502': 'KeePassXC', 'eaecdef2-1c31-5634-8639-f1cbd9c00a08': 'KeePassDX',
  'f3809540-7f14-49c1-a8b3-8f813b225541': 'Enpass', 'a11a5faa-9f32-4b8c-8c5d-2f7d13e8c942': 'AliasVault', 'c4ed941c-86d3-4532-a6a9-bc42b80d5c38': 'Authn8', 'a4a2d88e-9796-4356-9164-e2a5a8bd019c': 'Avast Password Manager',
  '6bb49926-160a-4306-a100-4eb39ba6ac45': 'AVG Password Manager', 'e7db2bd3-f2fe-4d71-ad78-7e7aa166cfd1': 'Avira Password Manager', '35d5ea15-ab24-4416-bdd1-f204c9bce1b6': 'CyberFOX Password Manager',
  '7c596f1a-3e42-4b8d-9a0f-5d2ce1b84493': 'Cyclop Passkey', 'de503f9c-21a4-4f76-b4b7-558eb55c6f89': 'Devolutions', 'd2717a32-9851-48a8-9961-b264c97a411a': 'Fenko Vault',
  '441f5bad-a8ec-4572-8094-ee73a1c7cec7': 'Fobb Security', 'd49b2120-b865-4191-8cea-be84a52b0485': 'Heimlane Vault', 'da583154-ce16-4cdf-9fe6-1dba788c0998': 'Hey Be Safe', '9c1f2b6e-4d3a-4f7c-8b21-5e6a7d8c9f01': 'Idira',
  '39a5647e-1853-446c-a1f6-a79bae9f5bc7': 'IDmelon', '6d212b28-a2c1-4638-b375-5932070f62e9': 'initial', 'cb6f6666-38ea-4873-9161-ff456a82d316': 'iPass Secure Auth', 'bfc748bb-3429-4faa-b9f9-7cfa9f3b76d0': 'iPasswords',
  'a10c6dd9-465e-4226-8198-c7c44b91c555': 'Kaspersky Password Manager', '9addb28c-b46f-4402-808f-019651441ff3': 'KeePassPasskey', '69840def-9dcf-4632-bf87-6ac2e451b4f5': 'Keyholm', '22248c4c-7a12-46e2-9a41-44291b373a4d': 'LogMeOnce',
  '6d6f6e69-6361-4d33-a001-706173736b79': 'Monica Pass', 'fa37f553-f9b6-4adb-ac53-8bbb57ebdf0d': 'Norton Password Manager', '5ca471bb-a56d-46ad-a496-67e70e9ed9fb': 'Parcel', '87f5ec51-f721-4feb-9fe4-be18c4971894': 'PassCard',
  '70617373-7761-6c6c-6669-646f32303236': 'Passwall', '53e7a7a5-e75f-4d3d-9483-12fc779cdf23': 'Password Depot', '16a5a15d-7244-4563-856d-a5167d8b9783': 'Pleasant Password Server', 'd350af52-0351-4ba2-acd3-dfeeadc3f764': 'pwSafe',
  '65c97700-f5ef-4d5c-8a42-f30e45ac94b7': 'Royal Vault', '93fea28e-9b08-41d0-b663-20c36b008e70': 'Share Credentials', 'e8b7f4a2-c3d5-e6f7-890a-b1c2d3e4f567': 'Sherlocked', 'd9be9d39-e6a6-4c28-a581-32b044d986e4': 'Sticky Password Manager',
  '891494da-2c90-4d31-a9cd-4eab0aed1309': 'Sésame', '7c30bcef-f035-4e21-9175-5c985b4b239c': 'TeamPass',
  'cc45f64e-52a2-451b-831a-4edd8022a202': 'ToothPic Passkey Provider', '9f8a3b2c-1d4e-4f6a-8b0c-2e1d3c4b5a69': 'U2 Secured',
  '45e3057e-b2f9-48ed-912f-9b901e153b16': 'Uniqkey', '477b05cd-7f78-4fe7-b629-27247f296138': 'WALLIX Vault', 'b35a26b2-8f6e-4697-ab1d-d44db4da28c6': 'Zoho Vault',
};
// YubiKey の番号（Microsoft の一覧で確かめた、2026-12-29。https://learn.microsoft.com/entra/identity/authentication/concept-fido2-hardware-vendor）。
// 証明（attestation）を求めないと、Chrome はセキュリティキーの番号だけを 0 に替える（158 で確認）。WebAuthn Level 3 は替えない決まりなので、替えないブラウザでだけ名前が出る。
// 求めると、足すたびに許可の画面が増えるので、求めない
const YUBIKEYS = new Set(`
  3aa78eb1-ddd8-46a8-a821-8f8ec57a7bd5 eb7ef748-cbe0-4b40-b8f6-07bd2d592d35 3ec9c8d3-a5a7-415b-a7b5-f1d606368d3f 4fc84f16-2545-4e53-b8fc-7bf4d7282a10 57f7de54-c807-4eab-b1c6-1c9be7984e92 73bb0cd4-e502-49b8-9c6f-b59445bf720b
  905b4cb4-ed6f-4da9-92fc-45e0d4e9b5c7 7b96457d-e3cd-432b-9ceb-c9fdd7ef7432 85203421-48f9-4355-9bc8-8a53846e5083 3a662962-c6d4-4023-bebb-98ae92e78e20 c1f9a0bc-1dd2-404a-b27f-8e29047a43fd fcc0118f-cd45-435b-8da1-9782b2da0715
  79f3c8ba-9e35-484b-8f47-53a5a0f5c630 19083c3d-8383-4b18-bc03-8f1c9ab2fd1b cb69481e-8ff7-4039-93ec-0a2729a154a8 ee882879-721c-4913-9775-3dfcce97072a ff4dac45-ede8-4ec2-aced-cf66103f4335 0a357157-9b18-4c8a-920e-d156e972b2f8
  20ac7a17-c814-4833-93fe-539f0d5e3389 4599062e-6926-4fe7-9566-9e8fb1aedaa0 524de2de-982f-49b4-a769-2b5e3b73ad79 24673149-6c86-42e7-98d9-433fb5b73296 a02167b9-ae71-4ac7-9a07-06432ebb6f1c c5ef55ff-ad9a-4b9f-b580-adebafe026d0
  03012cb7-4fb2-42e7-9e8d-a81f10e2a5e9 3b24bf49-1d45-4484-a917-13175df0867b b90e7dc1-316e-4fee-a25a-56a666a670fe c3479970-e58a-4f70-836f-853bf42fb063 2fc0579f-8113-47ea-b116-bb5a8db9202a a25342c0-3cdc-4414-8e46-f4807fca511c
  d7781e5d-e353-46aa-afe2-3ca49f13332a fa2b99dc-9e39-4257-8f92-4a30d23c4118 662ef48a-95e2-4aaa-a6c1-5b9c40375824 b2c1a50b-dad8-4dc7-ba4d-0ce9597904bc f4ce5fc0-57d3-46f5-a736-efb7d5bc63b5 7dab85a5-d16d-4eaf-a7ef-4c1385b151c5
  1ac71f64-468d-4fe0-bef1-0e5f2f551f18 41e39911-c669-4811-b860-c6ad0b411b96 6ab56fad-881f-4a43-acb2-0be065924522 0ebd9f2c-f685-441c-8c3e-a02a234a840a 9a3f2abd-a73d-439c-9ee7-1b53a857eaa7 9eb7eabc-9db5-49a1-b6c3-555a802093f4
  9dd8d593-2213-438a-97f8-d6b813d51c27 add92433-0d69-4026-8166-29b25bce64e9 ba0a9266-40d8-4048-9786-d710b5474752 9806a2c8-c0da-478e-b4ca-620005d34182 dc5e949d-f939-43b3-9877-a85c7186b753 7409272d-1ff9-4e10-9fc9-ac0019c124fd
  d8522d9f-575b-4866-88a9-ba99fa02f35b dd86a2da-86a0-4cbe-b462-4bd31f57bc6f 83c47309-aabb-4108-8470-8be838b573cb 8c39ee86-7f9a-4a95-9ba3-f6b097e5c2ee ad08c78a-4e41-49b9-86a2-ac15b06899e2 34744913-4f57-4e6e-a527-e9ec3c4b94e6
  7d1351a6-e097-4852-b8bf-c9ac5c9ce4a3 90636e1f-ef82-43bf-bdcf-5255f139d12f 6ec5cff2-a0f9-4169-945b-f33b563f7b99 97e6a830-c952-4740-95fc-7c78dc97ce47 58276709-bb4b-4bb3-baf1-60eea99282a7
`.trim().split(/\s+/));
// 番号が無くても、通信の仕方（transports）が USB・NFC などだけなら、セキュリティキーだと分かる。スマートフォンには hybrid が、この端末には internal が付く。
// AAL の目安がこの名前を見るので、保存先の名前より先に決める（IDmelon のように、USB などのキーを作る会社も STORES にある）
export const SECURITY_KEY = 'Security key';
export const isSecurityKey = transports => Array.isArray(transports) && transports.length > 0 && transports.every(name => ['usb', 'nfc', 'ble', 'smart-card'].includes(name));
const storeOf = ({ aaguid, transports }) => { const number = String(aaguid).toLowerCase(); return YUBIKEYS.has(number) ? 'YubiKey' : isSecurityKey(transports) ? SECURITY_KEY : STORES[number] || ''; };
// 足したときに開いていたブラウザの端末。Auth0 は、ブラウザの名乗りを「Chrome Mobile 159.0.0 / Android 10.0.0」のように短くして返す（2026-12-25 に本物で確認）。
// iPhone と iPad は、どちらも iOS になる。iPad は Mac と名乗ることもある
export const deviceOf = agent => [[/iPhone/, 'iPhone'], [/iPad/, 'iPad'], [/\/ iOS\b/, 'iOS'], [/Android/, 'Android'], [/Windows/, 'Windows'], [/CrOS|Chrome OS/, 'Chromebook'], [/Macintosh|Mac OS X/, 'Mac']].find(([word]) => word.test(agent))?.[1] || '';
const passkeyRow = row => ({
  id: String(row.id), store: storeOf(row), device: deviceOf(String(row.user_agent || '')),
  created: Date.parse(row.created_at) || null, used: Date.parse(row.last_auth_at) || null,
  // 同期できるかは、パスキー自身が作られたときに出す印。印が無いときは、分からない
  synced: { multi_device: true, single_device: false }[row.credential_device_type] ?? null,
});
// 作ってあるパスキー。権限（read:authentication_methods）が無いと 403 になる。
// password は、あると分かったときだけ true。資料（Get authentication methods）には password という種類があるが、2026-12-25 に本物で確かめると、決めてある人の一覧にも無かった。
// 載っていなくても、無いとは言わない。載るようになれば、そのまま使える
export async function passkeysOf(env, sub, call) {
  call ||= await management(env);
  const response = await call('GET', sub, '/authentication-methods');
  if (!response.ok) throw new Error('mgmt_methods_' + response.status);
  const rows = await response.json(), list = rows.filter(row => row.type === 'passkey').map(passkeyRow);
  return {
    // 同じ保存先に2つ目を作ると、前のものが上書きされる。作るときに、もうあるものをブラウザに伝えるための番号（資料では webauthn の項目。無ければ伝えられない）
    keys: rows.filter(row => row.type === 'passkey' && /^[\w+/=-]{16,1400}$/.test(row.key_id)).map(row => ({ id: String(row.id), key: row.key_id.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''), transports: Array.isArray(row.transports) ? row.transports.filter(name => /^[a-z-]{1,20}$/.test(name)) : [] })),
    list, password: rows.some(row => row.type === 'password'), deletable: call.can('delete:authentication_methods'),
    changed: () => resetAt(call, sub),
    // only だけか、無ければ全部を消す（権限は delete:authentication_methods）。もう無いもの（404）は、消えたものとして扱う
    async remove(only, gone = () => {}) {
      for (const { id } of list) if (!only || id === only) {
        // 返事だけが届かなかったときは、消えていることがあるので、消えたほうに数える
        const { ok, status } = await call('DELETE', sub, '/authentication-methods/' + encodeURIComponent(id)).catch(error => { gone(); throw error; });
        if (!ok && status !== 404) throw new Error('mgmt_passkey_' + status);
        if (ok) gone();
      }
    },
  };
}
