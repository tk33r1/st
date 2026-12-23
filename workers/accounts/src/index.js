// tk.st のアカウント（route: tk.st/user/*）。設計は ログイン設計書.md。
//
//   GET  /user/api/session        いまの状態（未サインインなら user は null）
//   POST /user/api/login          サインイン・サインアップ・方法の追加・削除の前の本人確認を始める。認証先の URL を返す
//   GET  /user/api/callback       Auth0 から戻る先
//   POST /user/api/logout         サインアウト（all: true で全端末）
//   POST /user/api/delete         アカウントを削除する（直前の本人確認が要る）
//   POST /user/api/meditation     完遂した瞑想の段階を保存する（取得は session）
//   GET  /user/api/magi/sync      ほかの端末の変更を受け取る
//   POST /user/api/magi/sync      この端末の変更を送る
//   POST /user/api/magi/clear     アカウントに置いた同期データを消す
//
// ブラウザに渡すのは HttpOnly の Cookie だけ。Auth0 のトークンは渡さず、保存もしない。CORS はどこにも許可しない。
import { HttpError, base64url, cookie, hmac, ipGroup, randomToken, readCookie, readJson, sha256 } from './util.js';
import { CALLBACK_PATH, authorizeRequest, configured, connectionOf, offered, deletable, deleteAuth0Users, redeemCode } from './oidc.js';
import { clear, pull, push } from './sync.js';

const SESSION = '__Host-st_session', BROWSER = '__Host-st_signin';
const DAY = 86_400_000;
const SESSION_IDLE = 30 * DAY, SESSION_MAX = 90 * DAY, TRANSACTION = 10 * 60_000, CONFIRM = 5 * 60_000;
const DAILY = { login: 60, create: 10 };
const HEADERS = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };

const json = (data, status = 200, cookies = []) => {
  const headers = new Headers({ ...HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
  cookies.forEach(value => headers.append('Set-Cookie', value));
  return new Response(JSON.stringify(data), { status, headers });
};
// 結果は # の後ろの短い語だけで伝える（クエリに載せるとアクセス解析に残る。code・state は渡さない）
const backToPage = (env, result, cookies = []) => {
  const headers = new Headers({ ...HEADERS, Location: `${env.PUBLIC_ORIGIN}/#account=${result}` });
  cookies.forEach(value => headers.append('Set-Cookie', value));
  return new Response(null, { status: 303, headers });
};

const counter = env => async (key, limit, amount = 1) => {
  const row = await env.DB.prepare(
    `INSERT INTO counters (key, day, count) VALUES (?1, ?2, ?3)
     ON CONFLICT (key, day) DO UPDATE SET count = count + ?3 WHERE count + ?3 <= ?4 RETURNING count`
  ).bind(key, new Date().toISOString().slice(0, 10), amount, limit).first();
  return !!row;
};
const ipKey = async (env, request, kind) =>
  `${kind}:${await hmac(env.IP_SALT, ipGroup(request.headers.get('CF-Connecting-IP')))}`;

// 画面からの更新だけを通す。tk.st のページ以外からは、Origin が合わないか、Cookie が付かない
function requireSameOrigin(request, env) {
  const site = request.headers.get('Sec-Fetch-Site');
  if (request.headers.get('Origin') !== env.PUBLIC_ORIGIN || site && site !== 'same-origin') throw new HttpError(403, 'forbidden_origin');
}
const csrfOf = secret => sha256('csrf:' + secret);
// 端末と画面が「前と同じアカウントか」を見分けるための値。内部の ID は出さない
const refOf = async id => (await sha256('ref:' + id)).slice(0, 16);

async function currentUser(request, env) {
  const secret = readCookie(request, SESSION);
  if (!secret) return null;
  const hash = await sha256(secret), now = Date.now();
  const row = await env.DB.prepare(
    `SELECT u.id, u.name, u.sync_epoch, s.used_at FROM web_sessions s JOIN users u ON u.id = s.user_id
     WHERE s.secret_hash = ?1 AND s.expires_at > ?2 AND s.used_at > ?3 AND u.status = 'active'`
  ).bind(hash, now, now - SESSION_IDLE).first();
  if (!row) return null;
  // 使った時刻は1日1回だけ書く（開くたびに書き込まない）
  if (now - row.used_at > DAY) await env.DB.prepare('UPDATE web_sessions SET used_at = ?1 WHERE secret_hash = ?2').bind(now, hash).run();
  return { id: row.id, name: row.name, epoch: row.sync_epoch, secret, hash };
}
async function requireUser(request, env, { write = false } = {}) {
  const site = request.headers.get('Sec-Fetch-Site');
  if (write) requireSameOrigin(request, env);
  else if (site && site !== 'same-origin') throw new HttpError(403, 'forbidden_origin');
  const user = await currentUser(request, env);
  if (!user) throw new HttpError(401, 'signed_out');
  if (write && request.headers.get('X-ST-CSRF') !== await csrfOf(user.secret)) throw new HttpError(403, 'invalid_csrf');
  return user;
}
// 同期は、画面が思っているアカウントと Cookie のアカウントが同じときだけ通す（別のタブで人が替わっても、データを混ぜない）
async function requireSyncUser(request, env, options) {
  const user = await requireUser(request, env, options);
  if (request.headers.get('X-ST-Account') !== await refOf(user.id)) throw new HttpError(409, 'account_changed');
  return user;
}

async function session(request, env) {
  const user = await currentUser(request, env);
  const enabled = configured(env);
  const methods = offered(env);
  if (!user) return json({ enabled, methods, user: null }, 200, readCookie(request, SESSION) ? [cookie(SESSION, '', 0)] : []);
  const [own, progress] = await env.DB.batch([
    env.DB.prepare('SELECT method FROM identities WHERE user_id = ?1 ORDER BY created_at').bind(user.id),
    env.DB.prepare("SELECT rev FROM sync_items WHERE user_id = ?1 AND app = 'meditation' AND id = 'progress'").bind(user.id),
  ]);
  return json({
    enabled, methods, deletable: deletable(env), csrf: await csrfOf(user.secret),
    user: { ref: await refOf(user.id), epoch: user.epoch, name: user.name, methods: own.results.map(row => row.method),
      meditation: progress.results[0]?.rev ?? 0 },
  });
}

// 通常、雨、森、海、虚空の順。1人1行の rev を完遂段階として使い、MAGI の同期とは分ける。
// 段飛ばしと削除中の追加を SQL でも防ぎ、重複・別端末からの古い報告は現在値を返す。
async function meditation(request, env) {
  const user = await requireSyncUser(request, env, { write: true });
  const { stage } = await readJson(request, 128);
  if (!Number.isInteger(stage) || stage < 1 || stage > 5) throw new HttpError(400, 'invalid_stage');
  const row = await env.DB.prepare(
    `INSERT INTO sync_items (user_id, app, id, rev, body, size, updated_at)
     SELECT id, 'meditation', 'progress', ?2, ?4, 1, ?3 FROM users
     WHERE id = ?1 AND status = 'active' AND (?2 = 1 OR EXISTS (
       SELECT 1 FROM sync_items WHERE user_id = ?1 AND app = 'meditation' AND id = 'progress' AND rev >= ?2 - 1))
     ON CONFLICT (user_id, app, id) DO UPDATE SET rev = excluded.rev, body = excluded.body, updated_at = excluded.updated_at
       WHERE sync_items.rev < excluded.rev RETURNING rev`
  ).bind(user.id, stage, Date.now(), String(stage)).first();
  const saved = row || await env.DB.prepare("SELECT rev FROM sync_items WHERE user_id = ?1 AND app = 'meditation' AND id = 'progress'").bind(user.id).first();
  if (!saved || saved.rev < stage) throw new HttpError(409, 'stage_locked');
  return json({ stage: saved.rev });
}

async function login(request, env) {
  requireSameOrigin(request, env);
  const body = await readJson(request, 1000);
  const link = body.intent === 'link', remove = body.intent === 'delete';
  if (!(remove ? deletable(env) : configured(env))) throw new HttpError(503, 'login_disabled');
  // 画面で選んだ方法の画面へ直接進む。方法の無い login・signup（画面の更新前のページ）は、Auth0 の画面で選んでもらう
  const connection = !remove && body.method !== undefined ? connectionOf(env, String(body.method)) : null;
  if (!['login', 'signup', 'link', 'delete'].includes(body.intent) || !remove && !connection && (link || body.method !== undefined)) throw new HttpError(400, 'invalid_intent');
  const user = link || remove ? await requireUser(request, env, { write: true }) : null;
  if (!await counter(env)(await ipKey(env, request, 'login'), DAILY.login)) throw new HttpError(429, 'too_many_logins');

  // 「パスキーかパスワードを追加」は新しく作る操作なので、登録の画面を直接開く（もう持っている人は、その画面の「ログイン」から進める）
  const signup = body.intent === 'signup' || link && body.method === 'passkey';
  const start = await authorizeRequest(env, { signup, connection, fresh: remove });
  const browser = randomToken();
  await env.DB.prepare(
    `INSERT INTO login_transactions (state_hash, browser_hash, intent, user_id, method, nonce, verifier, expires_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`
  ).bind(await sha256(start.state), await sha256(browser), link || remove ? body.intent : 'login', user?.id ?? null, link ? body.method : null,
    start.nonce, start.verifier, Date.now() + TRANSACTION).run();
  return json({ url: start.url }, 200, [cookie(BROWSER, browser, TRANSACTION / 1000)]);
}

async function callback(request, env, log) {
  const params = new URL(request.url).searchParams;
  const done = [cookie(BROWSER, '', 0)];
  const state = params.get('state'), browser = readCookie(request, BROWSER);
  if (!state || !browser) return backToPage(env, 'expired', done);
  // 始めたブラウザの、まだ使っていない1回分だけを受け取る
  const transaction = await env.DB.prepare(
    `UPDATE login_transactions SET used = 1 WHERE state_hash = ?1 AND browser_hash = ?2 AND used = 0 AND expires_at > ?3
     RETURNING intent, user_id, method, nonce, verifier`
  ).bind(await sha256(state), await sha256(browser), Date.now()).first();
  if (!transaction) return backToPage(env, 'expired', done);
  if (params.get('error') || !params.get('code')) {
    log('denied', params.get('error') === 'access_denied' ? 'access_denied' : 'other');
    // access_denied は、本人が取り消したか、Auth0 が断ったとき
    return backToPage(env, params.get('error') === 'access_denied' ? 'denied' : 'failed', done);
  }
  const remove = transaction.intent === 'delete';
  if (!(remove ? deletable(env) : configured(env))) return backToPage(env, 'failed', done);

  let identity;
  try { identity = await redeemCode(env, { code: params.get('code'), nonce: transaction.nonce, verifier: transaction.verifier, fresh: remove }); }
  catch (error) { log('redeem_failed', String(error?.code || error?.message).slice(0, 80)); return backToPage(env, 'failed', done); }

  const known = await env.DB.prepare('SELECT user_id FROM identities WHERE issuer = ?1 AND sub = ?2').bind(identity.issuer, identity.sub).first();
  if (transaction.intent === 'link') {
    const result = await link(request, env, transaction, identity, known);
    if (result !== 'linked' && !known) await dropStranger(env, identity, log);
    return backToPage(env, result, done);
  }

  if (remove) {
    const user = await currentUser(request, env);
    if (!user || user.id !== transaction.user_id) return backToPage(env, 'expired', done);
    if (known?.user_id !== user.id) {
      if (!known) await dropStranger(env, identity, log);
      return backToPage(env, 'mismatch', done);
    }
    // 確かめた印（used = 2）を、このブラウザの1回分だけ5分残す。消すのは、本人が最後の確認を押したとき
    await env.DB.prepare('UPDATE login_transactions SET used = 2, expires_at = ?1 WHERE state_hash = ?2')
      .bind(Date.now() + CONFIRM, await sha256(state)).run();
    return backToPage(env, 'confirm-delete', [cookie(BROWSER, browser, CONFIRM / 1000)]);
  }

  const userId = known?.user_id ?? await createUser(request, env, identity);
  if (!userId) return backToPage(env, 'limited', done);
  const user = await env.DB.prepare('SELECT status FROM users WHERE id = ?1').bind(userId).first();
  if (user?.status === 'deleting') {
    // 前の削除が Auth0 側で残っていた。ここでもう一度進める
    return backToPage(env, await finishDeletion(env, userId, log) ? 'delete-finished' : 'deleting', done);
  }
  if (user?.status !== 'active') return backToPage(env, 'blocked', done);
  const secret = randomToken(), now = Date.now(), old = readCookie(request, SESSION);
  await env.DB.batch([
    // 同じブラウザの前のセッションは残さない
    env.DB.prepare('DELETE FROM web_sessions WHERE secret_hash = ?1').bind(old ? await sha256(old) : ''),
    env.DB.prepare("INSERT INTO web_sessions (secret_hash, user_id, created_at, used_at, expires_at) SELECT ?1, id, ?3, ?3, ?4 FROM users WHERE id = ?2 AND status = 'active'")
      .bind(await sha256(secret), userId, now, now + SESSION_MAX),
  ]);
  return backToPage(env, known ? 'signed-in' : 'created', [...done, cookie(SESSION, secret, SESSION_MAX / 1000)]);
}

async function createUser(request, env, identity) {
  if (!await counter(env)(await ipKey(env, request, 'create'), DAILY.create)) return null;
  const id = crypto.randomUUID(), now = Date.now();
  // 同じ人の最初のサインインが2つ重なっても、identities の主キーで1人になる
  await env.DB.batch([
    env.DB.prepare('INSERT INTO identities (issuer, sub, user_id, method, created_at) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT DO NOTHING')
      .bind(identity.issuer, identity.sub, id, identity.method, now),
    env.DB.prepare('INSERT INTO users (id, name, created_at) SELECT ?1, ?2, ?3 WHERE EXISTS (SELECT 1 FROM identities WHERE user_id = ?1)')
      .bind(id, identity.name, now),
  ]);
  return (await env.DB.prepare('SELECT user_id FROM identities WHERE issuer = ?1 AND sub = ?2').bind(identity.issuer, identity.sub).first()).user_id;
}

// サインイン中の本人に、もう1つの方法を足す。ほかのアカウントで使っている方法は足せない（黙って統合しない）
async function link(request, env, transaction, identity, known) {
  const user = await currentUser(request, env);
  if (!user || user.id !== transaction.user_id) return 'expired';
  if (identity.method !== transaction.method) return 'failed';
  if (known) return known.user_id === user.id ? 'linked' : 'in-use';
  const row = await env.DB.prepare(
    // 並行して削除が始まっていたら足さない
    `INSERT INTO identities (issuer, sub, user_id, method, created_at) SELECT ?1, ?2, id, ?4, ?5 FROM users WHERE id = ?3 AND status = 'active'
     ON CONFLICT DO NOTHING RETURNING user_id`
  ).bind(identity.issuer, identity.sub, user.id, identity.method, Date.now()).first();
  return row ? 'linked' : 'in-use';
}

async function logout(request, env) {
  const user = await requireUser(request, env, { write: true });
  const { all } = await readJson(request, 1000);
  await (all === true
    ? env.DB.prepare('DELETE FROM web_sessions WHERE user_id = ?1').bind(user.id)
    : env.DB.prepare('DELETE FROM web_sessions WHERE secret_hash = ?1').bind(user.hash)).run();
  return json({ user: null }, 200, [cookie(SESSION, '', 0)]);
}

// アカウントの削除。tk.st 側のデータはその場で消し、Auth0 側が片付くまで identities と空の users だけを残す（済むまで、同じ人を新しく作らない）
async function removeAccount(request, env, log) {
  const user = await requireSyncUser(request, env, { write: true });
  if (!deletable(env)) throw new HttpError(503, 'login_disabled');
  await readJson(request, 1000);
  const browser = readCookie(request, BROWSER);
  const confirmed = browser && await env.DB.prepare(
    `UPDATE login_transactions SET used = 1 WHERE browser_hash = ?1 AND user_id = ?2 AND intent = 'delete' AND used = 2 AND expires_at > ?3 RETURNING user_id`
  ).bind(await sha256(browser), user.id, Date.now()).first();
  if (!confirmed) throw new HttpError(403, 'confirm_required');
  await env.DB.batch([
    env.DB.prepare("UPDATE users SET status = 'deleting', name = '', sync_epoch = sync_epoch + 1 WHERE id = ?1").bind(user.id),
    ...['sync_items', 'web_sessions', 'login_transactions'].map(table => env.DB.prepare(`DELETE FROM ${table} WHERE user_id = ?1`).bind(user.id)),
    env.DB.prepare('DELETE FROM counters WHERE key = ?1').bind('sync:' + user.id),
  ]);
  return json({ deleted: true, pending: !await finishDeletion(env, user.id, log) }, 200, [cookie(SESSION, '', 0), cookie(BROWSER, '', 0)]);
}
// Auth0 側の利用者を消し、済んだら残りの行も消す。失敗したら、毎日の片付けがもう一度試す
async function finishDeletion(env, userId, log) {
  try {
    const { results } = await env.DB.prepare('SELECT sub FROM identities WHERE user_id = ?1').bind(userId).all();
    if (results.length) await deleteAuth0Users(env, results.map(row => row.sub));
    await env.DB.batch(['identities', 'users'].map(table =>
      env.DB.prepare(`DELETE FROM ${table} WHERE ${table === 'users' ? 'id' : 'user_id'} = ?1`).bind(userId)));
    return true;
  } catch (error) { log('delete_pending', String(error?.message).slice(0, 80)); return false; }
}

// 方法の追加や削除の確認で別の方法を選ぶと、Auth0 にだけ、だれのアカウントでもない利用者が残る。それを消す
async function dropStranger(env, identity, log) {
  if (!deletable(env)) return;
  try {
    const used = await env.DB.prepare('SELECT 1 FROM identities WHERE issuer = ?1 AND sub = ?2').bind(identity.issuer, identity.sub).first();
    if (!used) await deleteAuth0Users(env, [identity.sub]);
  } catch (error) { log('stranger_left', String(error?.message).slice(0, 80)); }
}

const ROUTES = {
  'GET /user/api/session': session,
  'POST /user/api/login': login,
  [`GET ${CALLBACK_PATH}`]: callback,
  'POST /user/api/logout': logout,
  'POST /user/api/delete': removeAccount,
  'POST /user/api/meditation': meditation,
  'GET /user/api/magi/sync': async (request, env) => json(await pull(env, await requireSyncUser(request, env), new URL(request.url))),
  'POST /user/api/magi/sync': async (request, env) => json(await push(env, await requireSyncUser(request, env, { write: true }), request, counter(env))),
  'POST /user/api/magi/clear': async (request, env) => json(await clear(env, await requireSyncUser(request, env, { write: true }))),
};

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    const requestId = base64url(crypto.getRandomValues(new Uint8Array(9)));
    // 記録するのは段階の名前だけ。Cookie・URL・本文・名前は書かない
    const log = (...words) => console.log(requestId, ...words);
    const route = Object.hasOwn(ROUTES, `${request.method} ${pathname}`) ? ROUTES[`${request.method} ${pathname}`] : null;
    if (!route) return json({ error: 'not_found' }, 404);
    try { return await route(request, env, log); }
    catch (error) {
      if (error instanceof HttpError) return json({ error: error.code }, error.status);
      console.error(requestId, pathname, String(error?.message).slice(0, 200));
      return route === callback ? backToPage(env, 'failed', [cookie(BROWSER, '', 0)]) : json({ error: 'internal' }, 500);
    }
  },
  async scheduled(_event, env) {
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare('DELETE FROM login_transactions WHERE expires_at < ?1').bind(now),
      env.DB.prepare('DELETE FROM web_sessions WHERE expires_at < ?1 OR used_at < ?2').bind(now, now - SESSION_IDLE),
      env.DB.prepare('DELETE FROM counters WHERE day < ?1').bind(new Date(now - 8 * DAY).toISOString().slice(0, 10)),
      // 消した会話の印は半年で片付ける
      env.DB.prepare('DELETE FROM sync_items WHERE body IS NULL AND updated_at < ?1').bind(now - 180 * DAY),
    ]);
    // 1回の実行で呼べる数に上限がある。いつも失敗する人で詰まらないように、順番は毎回変える
    const { results } = await env.DB.prepare("SELECT id FROM users WHERE status = 'deleting' ORDER BY RANDOM() LIMIT 10").all();
    for (const { id } of results) await finishDeletion(env, id, (...words) => console.error('scheduled', ...words));
  },
};
