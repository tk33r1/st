// tk.st のアカウント（route: tk.st/user/*）。設計は ログイン設計書.md。
//
//   GET  /user/api/session        いまの状態（未サインインなら user は null）
//   POST /user/api/login          サインイン・サインアップ・方法の追加・方法を外すかアカウントを削除する前の本人確認を始める。認証先の URL を返す
//   GET  /user/api/callback       Auth0 から戻る先
//   GET  /user/code              メールか認証アプリのコードか、リカバリーコードを入れるページ（パスワードで入る人と、認証アプリを登録した人と、未確認のパスキーが残っている人だけ）
//   POST /user/code              コードを確かめてサインインか本人確認を済ませるか（code、リカバリーコードは recovery）、メールを送り直す（send）か、パスキーで入り直す（passkey）
//   GET  /user/recovery           リカバリーコードを見せたページを、読み直したとき（コードはもう出さない）
//   GET  /user/api/app/start      Android アプリのサインインを始める（アプリが端末のブラウザで開く）
//   GET  /user/app                アプリへ戻るページ。ふだんはアプリがこの URL を受け取り、開かなかったときだけボタンを出す
//   POST /user/api/app/token      アプリが、戻ってきた1回限りの合図を、アプリ用の合い鍵に替える
//   POST /user/api/logout         サインアウト（all: true で全端末）
//   GET  /user/api/devices        サインイン中の端末の一覧
//   POST /user/api/devices/sign-out ほかの端末を1つ（id）か、全部（others: true）サインアウトする
//   POST /user/api/delete         アカウントを削除する（直前の本人確認が要る）
//   GET  /user/api/passkey        Auth0 だけが持つことと、残っているリカバリーコードの数。パスキーの一覧（分からなければ passkey が null）、外せるか、パスワードを決めてあるか、登録したメールアドレス（同じく null）と方法ごとのアドレス
//   POST /user/api/passkey/name   パスキーに、本人が見分けるための名前を付ける
//   POST /user/api/passkey/new    パスキーを作るための値を返す（PASSKEY_ORIGIN のページだけが呼ぶ。直前の本人確認が要る）
//   POST /user/api/passkey/new/verify できたパスキーを Auth0 に登録する（同上）
//   GET  /user/api/passkey/new/done   作り終わったか、やめて、「アカウントの管理」へ戻る
//   POST /user/api/password       パスキーがある人の、パスワードの入口を開ける（直前の本人確認が要る）か、閉じる
//   POST /user/api/password/mail  パスワードを決め直すためのメールを、登録したメールアドレスに送る（Auth0 が送る）
//   POST /user/api/email          新しいメールアドレスに確認のコードを送る（直前の本人確認が要る）
//   POST /user/api/email/verify   届いたコードを確かめ、メールアドレスを替える
//   POST /user/api/totp           認証アプリの登録を始める。新しい鍵を返す（初めては直前の本人確認、替えるときはいまのコードが要る）
//   POST /user/api/totp/verify    アプリに出たコードを確かめて登録を済ませ、リカバリーコードを返す
//   POST /user/api/totp/codes     リカバリーコードを作り直す（いまのコードが要る）
//   POST /user/api/totp/remove    認証アプリを外す（いまのコードが要る）
//   POST /user/api/codes          認証アプリの無い人が、パスキーを使えないときのためのリカバリーコードを作る（直前の本人確認が要る）
//   POST /user/api/remove         方法かパスキーを1つ外す（直前の本人確認が要る）
//   POST /user/api/profile        画面に出す名前とアイコンを変える（取得は session）
//   POST /user/api/meditation     完遂した瞑想の段階を保存する（取得は session）
//   POST /user/api/achievements   取った実績と途中までの分を足し合わせて保存する（取得は session）
//   POST /user/api/kofi           Ko-fi からの、支払いの知らせ（合い言葉は KOFI_TOKEN）
//   POST /user/api/sponsors       GitHub Sponsors からの、支援の知らせ（署名は SPONSORS_SECRET）
//   POST /user/api/tip            自分の投げ銭を探して実績を付ける。email を付けると、投げ銭に使ったそのアドレスへ確認のコードを送る
//   POST /user/api/tip/verify     届いたコードを確かめて、実績を付ける
//   GET  /user/api/magi/sync      ほかの端末の変更を受け取る
//   POST /user/api/magi/sync      この端末の変更を送る
//
// パスキーを作るページだけは、別のホスト（PASSKEY_ORIGIN）に出す（passkey-page.js）。パスキーは auth.tk.st のもので、その下のホストからしか作れないため。
//
// ブラウザに渡すのは HttpOnly の Cookie だけ。Auth0 のトークンは渡さず、保存もしない（パスキーを足す間だけ、暗号にして途中の記録に置く）。
// Android アプリは Cookie を使わず、Authorization の合い鍵で名乗る（画面からではなくアプリ本体が送るので、CORS は開けない）。APP_SIGN_IN が "true" のときだけ受け付ける。
import { HttpError, base64url, cookie, hmac, hmacHex, ipGroup, randomToken, readCookie, readForm, readJson, readText, sha256, timingSafeEqual } from './util.js';
import { appPage } from './app-page.js';
import { FIXED_ACCENTS, FIXED_THEMES, SAVE_PATH, codePage, savePage } from './code-page.js';
import { passkeyPage } from './passkey-page.js';
import { sendChanged, sendCode, sendNotice, sendSignInCode, sendTipCode, sendVerifyCode } from './mail.js';
import { PANEL, active as panelActive, panelRequest, allowPanel, preflight, panelPage } from './panel.js';
import { ASKED, CALLBACK_PATH, authorizeRequest, beginPasskey, changeEmail, configured, connectionOf, deletable, deleteAuth0Users, deviceOf, emailLinkScreen, emailOf, emailsOf, finishPasskey, firstEmail, issuerOf, langOfNonce, mailReset, management, offered, passkeysOf, passwordOf, redeemCode, resetAt, subsOfEmail, userState, verifiedEmail, isSecurityKey, SECURITY_KEY } from './oidc.js';
import { cleanCode, matchStep, newRecoveryCodes, newSecret, otpauth, RECOVERY, RECOVERY_CODES, seal, unseal } from './totp.js';
import { issue, judge, partsOf, turnDue } from './turn.js';
import { calledName, PERSONAL, pull, push, setCalledName } from './sync.js';

const SESSION = '__Host-st_session', BROWSER = '__Host-st_signin', KNOWN = '__Host-st_app_known', OLD_KNOWN = '__Host-st_known';
const DAY = 86_400_000;
const SESSION_IDLE = 30 * DAY, SESSION_MAX = 90 * DAY, TRANSACTION = 10 * 60_000, CONFIRM = 5 * 60_000, APP_CODE = 2 * 60_000, SAVING = 10 * 60_000, MAIL_CODE = 10 * 60_000, EMAIL_UNTIL = 30 * 60_000;
// メールのコードを待つ間は、送り直しても、サインインを始めてからここまで。アプリは、始めて15分を過ぎた戻りを受け取らない（magi-app/www/account.js）
const CODE_UNTIL = { app: 14 * 60_000, web: 60 * 60_000 };
// 認証の画面へ進んでから戻るまで。ブラウザのサインインと新規作成は、Auth0 が待つ最長（1時間）にそろえる（2026-12-29 の本人の決定）。先に切れると、Auth0 では登録まで済んだのに tk.st で断ることになる。
// アプリは15分を過ぎた戻りを受け取らず、本人確認と方法の追加は開いたままの画面から使われないように、短いまま
const spanOf = (intent, state) => intent === 'login' && markOf(state)[1] !== 'app' ? CODE_UNTIL.web : TRANSACTION;
// Android アプリの合い鍵は、使うたびに期限を延ばす（設計書 4 の「MAGI のアプリ」）。ブラウザは上の2つのまま。
// アプリの行は expires_at が created_at + SESSION_MAX より後になるので、列を足さずに見分けられる（APP_IDLE は SESSION_MAX より長くする）
const APP_IDLE = 365 * DAY;
const lasting = table => `${table}.expires_at > ${table}.created_at + ${SESSION_MAX}`;
const KNOWN_FOR = 180 * DAY; // 認証アプリのコードを入れたブラウザを、最後にサインインしてから覚えておく間。ブラウザのセッションの最長（90日）より長くする
const DELETED_FOR = 365 * DAY; // 消した会話の印を残す間。APP_IDLE より短くしない（サインインが続いているアプリに、消した会話が残る）
const TOLD_FOR = 7 * DAY; // 安全のために終わらせた印（expires_at = 0）を、理由を知らせるために残す間
const CHECK_EVERY = DAY, CHECK_AGAIN = 3600_000; // Auth0 側で止まっていないかを聞く間隔と、聞けなかったときに次に聞くまで
const SETTLED = 7 * DAY; // 足した方法を、前からある方法を外すときの本人確認に使えるまで
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const DAILY = { login: 60, create: 10 };
const MAIL_DAILY_ALL = 60;
const EMAIL_DAILY = { person: 5, line: 5, young: 5, all: 10 };
const RESET_DAILY = { person: 5, line: 5, young: 5, all: 10 };
const TIP_DAILY = { person: 5, line: 10, address: 5, all: 10 };
const HEADERS = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };

const json = (data, status = 200, cookies = []) => {
  const headers = new Headers({ ...HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
  cookies.forEach(value => headers.append('Set-Cookie', value));
  return new Response(JSON.stringify(data), { status, headers });
};
// 結果は # の後ろの短い語だけで伝える（クエリに載せるとアクセス解析に残る。code・state は渡さない）
// 戻るページは state の後ろに付けた印で決める（state は始めたときの hash と照合するので、書き換えると通らない）。印のない・知らないものはトップページ
const APP_PATH = '/user/app', CODE_PATH = '/user/code', PAGES = { magi: '/magi-app/www/', account: '/account/', panel: PANEL + '/return' };
const markOf = state => String(state || '').split('.');
const pageOf = state => { const [, page] = markOf(state); return page === 'app' ? APP_PATH : Object.hasOwn(PAGES, page) ? PAGES[page] : '/'; };
const backToPage = (env, state, result, cookies = [], code = '') => {
  const headers = new Headers({ ...HEADERS, Location: `${pageOf(state) === PAGES.panel ? PAGES.panel : env.PUBLIC_ORIGIN + pageOf(state)}#account=${result}${code && '&code=' + code}` });
  cookies.forEach(value => headers.append('Set-Cookie', value));
  return new Response(null, { status: 303, headers });
};

const utcDay = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);
const counter = (env, day = utcDay()) => async (key, limit, amount = 1) => {
  const row = await env.DB.prepare(
    `INSERT INTO counters (key, day, count) VALUES (?1, ?2, ?3)
     ON CONFLICT (key, day) DO UPDATE SET count = count + ?3 WHERE count + ?3 <= ?4 RETURNING count`
  ).bind(key, day, amount, limit).first();
  return !!row;
};
const ipKey = async (env, request, kind) =>
  `${kind}:${await hmac(env.IP_SALT, ipGroup(request.headers.get('CF-Connecting-IP')))}`;
// コード・メール変更・再設定・投げ銭の全体枠を1文で予約する。個別上限と共通上限（mail-all: 60通/日）の両方に空きがあるときだけ加算する
async function takeSharedMail(env, key, limit, day) {
  const row = await env.DB.prepare(
    `INSERT INTO counters (key, day, count)
     SELECT ?1, ?2, 1
     WHERE 1 <= ?3
       AND COALESCE((SELECT SUM(count) FROM counters WHERE day = ?2 AND key IN ('code-all', 'email-all', 'password-all', 'tip-all')), 0) + 1 <= ?4
     ON CONFLICT (key, day) DO UPDATE SET count = count + 1
     WHERE counters.count + 1 <= ?3
       AND COALESCE((SELECT SUM(count) FROM counters WHERE day = ?2 AND key IN ('code-all', 'email-all', 'password-all', 'tip-all')), 0) + 1 <= ?4
     RETURNING count`
  ).bind(key, day, limit, MAIL_DAILY_ALL).first();
  if (row) return { ok: true };
  const state = await env.DB.prepare(
    `SELECT COALESCE(SUM(CASE WHEN key = ?1 THEN count ELSE 0 END), 0) AS own,
            COALESCE(SUM(count), 0) AS total
     FROM counters WHERE day = ?2 AND key IN ('code-all', 'email-all', 'password-all', 'tip-all')`
  ).bind(key, day).first();
  return { ok: false, name: state && state.own < limit && state.total >= MAIL_DAILY_ALL ? 'mail-all' : key };
}
// 複数の日次上限を同じ UTC 日で順に数え、途中で超えたら手前までを戻す。送れなかった分も forget() で1回だけ戻せる
async function takeQuota(env, used, day, { shared = false } = {}) {
  const count = counter(env, day);
  const revert = names => names.length && env.DB.batch(names.map(([name]) => env.DB.prepare('UPDATE counters SET count = count - 1 WHERE key = ?1 AND day = ?2 AND count > 0').bind(name, day)));
  for (const [at, [name, limit]] of used.entries()) {
    try {
      if (shared && at === used.length - 1) {
        const res = await takeSharedMail(env, name, limit, day);
        if (!res.ok) { await revert(used.slice(0, at)); return { ok: false, at, name: res.name }; }
      } else if (!await count(name, limit)) {
        await revert(used.slice(0, at));
        return { ok: false, at, name };
      }
    } catch (error) {
      await revert(used.slice(0, at)).catch(() => {});
      throw error;
    }
  }
  let undone = false;
  return { ok: true, forget: () => { if (undone) return; undone = true; return revert(used); } };
}

// 画面からの更新だけを通す。tk.st のページ以外からは、Origin が合わないか、Cookie が付かない
function requireSameOrigin(request, env) {
  if (panelRequest(request, env)) return;
  const site = request.headers.get('Sec-Fetch-Site');
  if (request.headers.get('Origin') !== env.PUBLIC_ORIGIN || site && site !== 'same-origin') throw new HttpError(403, 'forbidden_origin');
}
const csrfOf = secret => sha256('csrf:' + secret);
// 端末と画面が「前と同じアカウントか」を見分けるための値。内部の ID は出さない
const refOf = async id => (await sha256('ref:' + id)).slice(0, 16);

// Android アプリの合い鍵。Authorization が付いていれば、形が違っても Cookie には戻らない
const fromApp = request => request.headers.has('Authorization');
// 合い鍵を受け取るとき（app/token）は、まだ Authorization が無い
const byApp = request => fromApp(request) || new URL(request.url).pathname === '/user/api/app/token';
const appToken = request => { const token = /^Bearer (.+)$/.exec(request.headers.get('Authorization'))?.[1]; return token && TOKEN.test(token) ? token : null; };

// もう一度サインインして、本人だと確かめてから行う操作
// add は、方法を足す前の本人確認（mayAdd）
const VERIFY = ['delete', 'unlink', 'passkey-remove', 'email', 'password-open', 'totp-add', 'codes', 'add'];
// メールアドレスの変更は、確認のコードを送れるときだけ。
// 方法を外すのは、Auth0 からも消せて、ほかの方法で入れるときだけ。アカウントの削除は、新しいサインインを止めている間も受け付ける
const allowed = (env, intent) => (intent === 'delete' || configured(env)) && (!VERIFY.includes(intent) || intent === 'add' || deletable(env)) && (intent !== 'email' || !!env.RESEND_API_KEY) && (!['password-open', 'codes'].includes(intent) || guarded(env)) && (intent !== 'totp-add' || totpOpen(env));
// パスキーがある人のパスワードを閉じるか。Auth0 の Action（README）が「何で入ったか」を伝えるようになってから "true" にする
const guarded = env => env.PASSWORD_GUARD === 'true' && deletable(env);
// パスワードで入った人に、メールのコードを聞くか。メールアドレスを読めて、送れるときだけ。
// PASSWORD_CODE は始めた日時。それより前に作ってあったパスキーは、確かめたものとして扱う（trustedKeys）
const askedFrom = env => Date.parse(env.PASSWORD_CODE);
const asksCode = env => Date.now() >= askedFrom(env) && deletable(env) && !!env.RESEND_API_KEY;
// 認証アプリを登録できるか。メールのコードと同じところで聞くので、そちらが動いていて、鍵を暗号にする secret があるときだけ
const totpOpen = env => asksCode(env) && (env.TOTP_KEY || '').length >= 32;
const appOpen = env => env.APP_SIGN_IN === 'true';
// 「パスキーを追加」で、2つ目のパスキーを作る自前のページを使うか（README「初回の準備」の15）。使わない間は、Auth0 の画面が作らせてくれるときだけ足せる
const adds = env => env.PASSKEY_ADD === 'true' && !!env.PASSKEY_ORIGIN && env.AUTH0_ACCOUNT_API === 'true' && totpOpen(env);
// パスキー追加時の表示設定（明暗・アクセント）を取引に一時保存するか。先に両形式を読める版（false）と日英の文書を公開してから true にする
const displays = env => adds(env) && env.PASSKEY_DISPLAY === 'true';
function cleanDisplay(input) {
  if (!plainObject(input)) return null;
  const out = {};
  if (typeof input.theme === 'string' && Object.hasOwn(FIXED_THEMES, input.theme)) out.theme = FIXED_THEMES[input.theme];
  if (typeof input.accent === 'string' && Object.hasOwn(FIXED_ACCENTS, input.accent)) out.accent = FIXED_ACCENTS[input.accent];
  return Object.keys(out).length ? out : null;
}
function unpackStart(intent, raw) {
  if (intent !== 'passkey') return { ok: true, verifier: raw, display: null };
  if (typeof raw !== 'string') return { ok: false };
  if (TOKEN.test(raw)) return { ok: true, verifier: raw, display: null };
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return { ok: false }; }
  if (!plainObject(parsed) || parsed.v !== 1 || typeof parsed.pkce !== 'string' || !TOKEN.test(parsed.pkce)) return { ok: false };
  return { ok: true, verifier: parsed.pkce, display: cleanDisplay(parsed.display) };
}
const onlyParam = (params, name, allowed) => {
  const values = params.getAll(name);
  return values.length === 1 && Object.hasOwn(allowed, values[0]) ? allowed[values[0]] : '';
};
// 事故のあとで調べるための記録（record）に足すこと。user は誰のものか、result は結果の名前、intent は本人確認の目的。入れてよいのは、決まった語と内部の ID だけ
const noted = new WeakMap();
const note = (request, facts) => noted.set(request, { ...noted.get(request), ...facts });
// 残せなくても、操作は止めない
const emit = facts => { try { console.log(JSON.stringify({ event: 'account', ...facts })); } catch (_) {} };

// 通信ごとに、確かめたサインインの状態を置く。返事を作ったあとで care が使う
const seats = new WeakMap();
async function currentUser(request, env, token = null) {
  seats.delete(request);
  const app = byApp(request), [secret, turn] = app ? [token || appToken(request), ''] : partsOf(readCookie(request, SESSION));
  if (!secret) return null;
  const hash = await sha256(secret), now = Date.now();
  const row = await env.DB.prepare(
    `SELECT u.id, u.name, u.sync_epoch, s.used_at, s.expires_at, ${lasting('s')} AS lasting, d.body AS device, t.body AS state
     FROM web_sessions s JOIN users u ON u.id = s.user_id LEFT JOIN sync_items d ON d.user_id = s.user_id AND d.app = 'device' AND d.id = s.secret_hash
       LEFT JOIN sync_items t ON t.user_id = s.user_id AND t.app = 'session' AND t.id = s.secret_hash
     WHERE s.secret_hash = ?1 AND s.expires_at > ?2 AND (s.used_at > ?3 OR ${lasting('s')}) AND u.status = 'active'`
  ).bind(hash, now, now - SESSION_IDLE).first();
  if (!row) return null;
  let raw = row.state, state = raw ? JSON.parse(raw) : {};
  // アプリの合い鍵とブラウザの Cookie は、互いに使えない（ブラウザのセッションを、長いほうの期限にさせない）。端末の名前が無い行は、一覧を作る前（2026-12-26 より前）からのもので、どちらか分からない。30日使わなければ終わるので、2027年2月からは、名前が無ければアプリとして通さない形（: false）にしてよい
  const named = row.device ? JSON.parse(row.device).browser === 'app' : app && !state.cur;
  if ((row.lasting ? true : named) !== app) return null;
  if (!app && turning(env)) {
    // Cookie の後ろ半分を確かめる（turn.js）。どれとも合わなければ、同じ Cookie が2か所で使われているので、このサインインを終わらせる
    const { ok, state: next } = judge(state, turn && await sha256(turn), now);
    if (!ok) {
      await env.DB.prepare('UPDATE web_sessions SET expires_at = 0 WHERE secret_hash = ?1').bind(hash).run(); // 0 は、安全のために終わらせた印（outOf）
      emit({ action: 'auto', result: 'old-cookie-out', user: row.id });
      return null;
    }
    // 書けないのは、同時に届いた通信が先に書いたとき。この通信はそのまま通し、続きは次の通信に任せる
    if (next) { state = next; raw = await putState(env, row.id, hash, raw, state); }
  }
  if (!noted.get(request)?.user) note(request, { user: row.id }); // 途中の操作を始めた人のほうを残す（別のタブで人が替わっていることがある）
  // 使った時刻は1時間に1回だけ書く（開くたびに書き込まない）
  // 延びる形になる前からのアプリの合い鍵は、次に使ったときに延びる形にする（入り直しは要らない）
  if (now - row.used_at > 3600_000 || app && !row.lasting) await env.DB.batch([
    env.DB.prepare('UPDATE web_sessions SET used_at = ?1, expires_at = CASE WHEN ?3 THEN ?4 ELSE expires_at END WHERE secret_hash = ?2 AND expires_at > ?1').bind(now, hash, app ? 1 : 0, now + APP_IDLE),
    putDevice(env, row.id, hash, request),
  ]);
  seats.set(request, { user: row.id, hash, secret, app, raw, state, until: row.expires_at, late: raw === null && !!row.state });
  return { id: row.id, name: row.name, epoch: row.sync_epoch, secret, hash, by: state.by };
}
// サインイン1つごとの状態（sync_items の app = 'session'、id は web_sessions の secret_hash）。Cookie の後ろ半分の hash と、入った方法、Auth0 に聞いた時刻を置く。
// 読んだときの中身（from）のままのときだけ書き、書いた中身を返す。先に書かれていたか、サインインが終わっていれば null
async function putState(env, userId, hash, from, state) {
  const body = JSON.stringify(state), alive = 'EXISTS (SELECT 1 FROM web_sessions WHERE secret_hash = ?2 AND user_id = ?1 AND expires_at > 0)';
  const row = await (from
    ? env.DB.prepare(`UPDATE sync_items SET body = ?3, size = ?4, updated_at = ?5 WHERE user_id = ?1 AND app = 'session' AND id = ?2 AND body = ?6 AND ${alive} RETURNING 1`).bind(userId, hash, body, body.length, Date.now(), from)
    : newState(env, userId, hash, body)).first();
  return row ? body : null;
}
const newState = (env, userId, hash, body) => env.DB.prepare(
  `INSERT INTO sync_items (user_id, app, id, rev, body, size, updated_at)
   SELECT user_id, 'session', secret_hash, 1 + COALESCE((SELECT MAX(rev) FROM sync_items WHERE user_id = ?1 AND app = 'session'), 0), ?3, ?4, ?5 FROM web_sessions WHERE secret_hash = ?2 AND user_id = ?1
   ON CONFLICT (user_id, app, id) DO NOTHING RETURNING 1`
).bind(userId, hash, body, body.length, Date.now());

// 守りに関わる変更。済んだら、1日を待たずに Cookie を入れ替える（OWASP の Session Management Cheat Sheet）
const turning = env => env.COOKIE_TURN !== 'false';
const TURN_AFTER = ['POST /user/api/remove', 'POST /user/api/totp/verify', 'POST /user/api/totp/codes', 'POST /user/api/totp/remove', 'POST /user/api/codes', 'POST /user/api/password', 'POST /user/api/email/verify', 'POST /user/api/devices/sign-out'];
// 返事を作ったあとに、1日1回の2つをする。Cookie の後ろ半分の入れ替え（ブラウザだけ）と、Auth0 側で止まっていないかの確認（画面は待たせない）。
// Cookie を渡すのは、画面が開くときに待つ返事（session）と、守りに関わる変更の返事だけ。裏の同期の返事に付けると、遅れて届いたときに、別のタブで入り直した新しい Cookie を上書きしてしまう。
// 失敗しても、済んだ操作の返事は変えない
async function care(request, env, action, response, log, ctx) {
  const seat = seats.get(request);
  if (!seat || response.headers.getSetCookie().some(line => line.startsWith(SESSION + '='))) return; // サインインか、サインアウトをしたところ
  const changed = !seat.app && response.status < 400 && (TURN_AFTER.includes(action) || [`GET ${CALLBACK_PATH}`, `POST ${CODE_PATH}`, 'GET /user/api/passkey/new/done'].includes(action) && (/#account=(?:linked|passkey-done|passkey-added)/.test(response.headers.get('Location') || '') || /^code-made:(?:linked|passkey-done|passkey-added)/.test(noted.get(request)?.result))); // リカバリーコードを見せるページ（withCode）には Location が無い
  try {
    // 書けないのは、同時に届いた通信が先に書いたとき。入れ替えは次の通信に任せるが、変更のあとは、読み直してもう一度だけ
    if (!seat.late && await careOnce(request, env, seat, changed, action, response, log, ctx) || !changed) return;
    const row = await env.DB.prepare("SELECT body FROM sync_items WHERE user_id = ?1 AND app = 'session' AND id = ?2").bind(seat.user, seat.hash).first();
    if (row) await careOnce(request, env, { ...seat, raw: row.body, state: JSON.parse(row.body) }, changed, action, response, log, ctx);
  } catch (error) { log('care_failed', String(error?.message).slice(0, 80)); }
}
async function careOnce(request, env, seat, changed, action, response, log, ctx) {
  const now = Date.now();
  let state = { ...seat.state }, fresh = '';
  if (changed) state.at = 0; // 前の値をまだ通していて、いま替えられなくても、次に画面が開いたときに替える
  if (!seat.app && turning(env) && (changed || action === 'GET /user/api/session') && turnDue(state, now)) { fresh = randomToken(); state = issue(state, await sha256(fresh), now); }
  // 先に次に聞く時刻を書いておく。同時に届いた通信が重ねて聞かず、途中で切れても、また聞ける
  const check = deletable(env) && now - (state.seen || 0) >= CHECK_EVERY;
  if (check) state.seen = now - CHECK_EVERY + CHECK_AGAIN;
  if (!fresh && !check && !changed) return true;
  if (!await putState(env, seat.user, seat.hash, seat.raw, state)) return false;
  if (fresh) response.headers.append('Set-Cookie', cookie(SESSION, seat.secret + fresh, Math.max(1, Math.floor((seat.until - now) / 1000))));
  if (check) await later(ctx, checkAuth0(env, seat, log));
  return true;
}
// Auth0 で止めた人（blocked）と、消えた人（404）のサインインを、コードを待っている途中の分も含めて終わらせる。
// 見るのは入った方法だけ（1人が方法をいくつも持てる）。どれで入ったか分からない前からのものは、どの方法も止まっているときだけ終わらせる。
// パスワードを変えていて、変える前からのサインインがあれば、印を付ける。次に画面が開いたときか、1時間ごとの片付けで終わり、画面で理由を知らせる（settleReset）。
// 聞けなかったときは終わらせず、1時間たってから、次の通信でもう一度聞く
async function checkAuth0(env, { user, hash, state }, log) {
  try {
    const own = await methodsOf(env, user), entered = own.filter(row => row.method === state.by), asked = entered.length ? entered : own, call = await management(env), found = [];
    for (const { sub } of asked) found.push(await userState(call, sub));
    const reset = found.find((one, i) => asked[i].method === 'passkey')?.reset;
    if (reset && await env.DB.prepare('SELECT 1 FROM web_sessions WHERE user_id = ?1 AND created_at < ?2 LIMIT 1').bind(user, reset).first()) await markReset(env, user);
    // 聞いている間に本人が外した方法は、Auth0 からも消えて 404 になる。まだ本人の方法のときだけ終わらせる
    if (found.length && found.every(one => !one || one.blocked) && await (async subs => asked.every(row => subs.includes(row.sub)))(await subsOf(env, user))) {
      const by = entered.length ? state.by : null, [{ results }] = await env.DB.batch([
        env.DB.prepare("UPDATE web_sessions SET expires_at = 0 WHERE user_id = ?1 AND expires_at > 0 AND (secret_hash = ?2 OR ?3 IS NOT NULL AND secret_hash IN (SELECT id FROM sync_items WHERE user_id = ?1 AND app = 'session' AND json_extract(body, '$.by') = ?3)) RETURNING 1").bind(user, hash, by),
        env.DB.prepare("DELETE FROM login_transactions WHERE user_id = ?1 AND (used = 3 AND (?2 IS NULL OR method = ?2) OR used = 5 AND (?2 IS NULL OR json_extract(verifier, '$.method') = ?2))").bind(user, by),
      ]);
      if (results.length) emit({ action: 'auto', result: found.some(one => one) ? 'auth0-blocked-out' : 'auth0-gone-out', user });
    }
    await claimQuietly(env, user, log, new Map(asked.map((row, i) => [row.sub, found[i]?.email || '']))); // 聞いたばかりの分は、渡して使い回す
    await env.DB.prepare("UPDATE sync_items SET body = json_set(body, '$.seen', ?3) WHERE user_id = ?1 AND app = 'session' AND id = ?2").bind(user, hash, Date.now()).run();
  } catch (error) { log('auth0_unknown', String(error?.message).slice(0, 80)); }
}
// サインイン中の端末の名前（一覧に出す）。ブラウザの名乗りから分かる、端末とブラウザの種類だけを置く（sync_items の app = 'device'、id は web_sessions の secret_hash）。
// 名乗りの全文、版、IP アドレス、場所は残さない。名乗りは変えられるので、見分ける助けにだけ使う（MDN の Browser detection using the user agent）。
// サインインが終わったあとの行は、一覧に出ず、毎日の片付けで消える
const BROWSERS = [[/Edg(?:A|iOS)?\//, 'Edge'], [/OPR\/|OPT\//, 'Opera'], [/SamsungBrowser\//, 'Samsung Internet'], [/Firefox\/|FxiOS\//, 'Firefox'], [/Chrome\/|CriOS\//, 'Chrome'], [/Safari\//, 'Safari']];
const deviceIn = request => {
  if (byApp(request)) return { device: 'Android', browser: 'app' };
  const agent = request.headers.get('User-Agent') || '';
  return { device: deviceOf(agent) || (/Linux/.test(agent) ? 'Linux' : ''), browser: BROWSERS.find(([word]) => word.test(agent))?.[1] || '' };
};
const putDevice = (env, userId, hash, request) => {
  const body = JSON.stringify(deviceIn(request));
  return env.DB.prepare(
    `INSERT INTO sync_items (user_id, app, id, rev, body, size, updated_at)
     SELECT user_id, 'device', secret_hash, 1 + COALESCE((SELECT MAX(rev) FROM sync_items WHERE user_id = ?1 AND app = 'device'), 0), ?3, ?4, ?5 FROM web_sessions WHERE secret_hash = ?2 AND user_id = ?1
     ON CONFLICT (user_id, app, id) DO UPDATE SET body = excluded.body, size = excluded.size, updated_at = excluded.updated_at`
  ).bind(userId, hash, body, body.length, Date.now());
};
const deviceId = async hash => (await sha256('device:' + hash)).slice(0, 22);
const sessionsOf = async (env, userId, now = Date.now()) => (await env.DB.prepare(
  `SELECT s.secret_hash AS hash, s.used_at, d.body FROM web_sessions s LEFT JOIN sync_items d ON d.user_id = s.user_id AND d.app = 'device' AND d.id = s.secret_hash
   WHERE s.user_id = ?1 AND s.expires_at > ?2 AND (s.used_at > ?3 OR ${lasting('s')}) ORDER BY s.used_at DESC, s.created_at DESC`
).bind(userId, now, now - SESSION_IDLE).all()).results;
async function devices(request, env) {
  const user = await requireSyncUser(request, env);
  await putDevice(env, user.id, user.hash, request).run(); // 一覧を作る前からのサインインには、まだ名前が無い
  const rows = await sessionsOf(env, user.id);
  return json({ devices: (await Promise.all(rows.map(async ({ hash, used_at: used, body }) => ({ id: await deviceId(hash), ...body ? JSON.parse(body) : { device: '', browser: '' }, used, here: hash === user.hash })))).sort((a, b) => b.here - a.here) });
}
// 守りを強くする操作なので、本人確認は求めない（GitHub と Google も求めていない）。
async function signOutDevices(request, env) {
  const user = await requireSyncUser(request, env, { write: true }), { id, others } = await readJson(request, 1000);
  let one = null;
  if (others !== true) {
    for (const { hash } of await sessionsOf(env, user.id)) if (await deviceId(hash) === id) one = hash;
    if (one === user.hash) throw new HttpError(400, 'this_device');
    note(request, { result: one ? 'one-out' : 'already-out' });
    if (!one) return json({ done: true }); // もうサインアウトしていた
  }
  else note(request, { result: 'others-out' });
  // 失くした端末のことがあるので、この画面のほかの、認証アプリのコードを省くブラウザも忘れる
  const known = readCookie(request, KNOWN);
  await env.DB.batch([
    forgetBrowsers(env, user.id, known ? await sha256(known) : ''),
    env.DB.prepare('DELETE FROM web_sessions WHERE user_id = ?1 AND secret_hash != ?2 AND (?3 IS NULL OR secret_hash = ?3)').bind(user.id, user.hash, one),
    env.DB.prepare('DELETE FROM login_transactions WHERE user_id = ?1 AND used >= 3').bind(user.id),
  ]);
  return json({ done: true });
}
async function requireUser(request, env, { write = false } = {}) {
  const site = request.headers.get('Sec-Fetch-Site');
  // ブラウザが勝手に付ける Cookie と違い、アプリの合い鍵は知っている人しか付けられない。送信元と CSRF の確認は Cookie のときだけ要る
  if (fromApp(request)) {}
  else if (write) requireSameOrigin(request, env);
  else if (site && site !== 'same-origin' && !panelRequest(request, env)) throw new HttpError(403, 'forbidden_origin');
  const user = await currentUser(request, env);
  if (!user) throw new HttpError(401, 'signed_out');
  if (write && !fromApp(request) && !timingSafeEqual(request.headers.get('X-ST-CSRF') || '', await csrfOf(user.secret))) throw new HttpError(403, 'invalid_csrf');
  return user;
}
// 同期は、画面が思っているアカウントと Cookie のアカウントが同じときだけ通す（別のタブで人が替わっても、データを混ぜない）
async function requireSyncUser(request, env, options) {
  const user = await requireUser(request, env, options);
  if (request.headers.get('X-ST-Account') !== await refOf(user.id)) throw new HttpError(409, 'account_changed');
  return user;
}

async function outOf(env, request) {
  const [secret] = partsOf(readCookie(request, SESSION));
  return secret && await env.DB.prepare('SELECT 1 FROM web_sessions WHERE secret_hash = ?1 AND expires_at = 0').bind(await sha256(secret)).first() ? 'safety' : null;
}
async function session(request, env, log, ctx) {
  let user = await currentUser(request, env), ended = false;
  if (user) {
    // パスワードを決めて戻ってきた画面（after）では、間を空けずに聞く。あとでサインアウトすると、できたのかが分からない。だれでも開ける URL なので、回数に上限を置く
    let back = false;
    if (new URL(request.url).searchParams.get('after') === 'new-password' && deletable(env)) try {
      back = await counter(env)('password-back:' + user.id, 20);
      if (back) await markReset(env, user.id); // サインインの画面の「忘れたとき」から決めた人には、印が無い
    } catch (error) { log('reset_unknown', String(error?.message).slice(0, 80)); }
    // Auth0 が遅くても、画面は3秒（戻ってきた画面は8秒）までしか待たせない。残りは裏で済ませ、次に開いたときに効く
    const work = settleReset(env, user.id, log, back && 'back', ctx);
    ctx?.waitUntil(work);
    let timer;
    const settled = await Promise.race([work, new Promise(done => { timer = setTimeout(done, back ? 8000 : 3000); })]);
    clearTimeout(timer);
    if (settled || back) user = await currentUser(request, env); // 戻ってきた画面では、同時に開いた別の画面が先に終わらせていることもある
    ended = !user;
  }
  // ended は、パスワードを変えたので終わらせたとき。画面で理由を知らせる
  // why は、安全のために終わらせたとき（前の Cookie が使われた、Auth0 で止められたか消えた）
  const why = !user && !byApp(request) && await outOf(env, request);
  if (why) ended = false;
  if (!user) return json({ enabled: configured(env), methods: offered(env), user: null, ...ended && { ended }, ...why && { why } }, 200, readCookie(request, SESSION) ? [cookie(SESSION, '', 0)] : []);
  return json(await sessionOf(env, user), 200, dropKnown(request));
}
// 決めた名前は MAGI の呼び方にもなるので、上限（50文字）と使えない文字（書く向きを変える制御文字）を、画面の cleanAgentPersonalization に合わせる
const cleanName = name => typeof name === 'string' ? name.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ').trim() : '';
async function sessionOf(env, user, again = false) {
  const [own, progress, achieved, profile, personal] = await env.DB.batch([
    env.DB.prepare('SELECT method FROM identities WHERE user_id = ?1 ORDER BY created_at').bind(user.id),
    env.DB.prepare("SELECT rev FROM sync_items WHERE user_id = ?1 AND app = 'meditation' AND id = 'progress'").bind(user.id),
    achievementsRow(env, user.id),
    env.DB.prepare("SELECT id, body FROM sync_items WHERE user_id = ?1 AND app = 'profile'").bind(user.id),
    env.DB.prepare("SELECT rev, body FROM sync_items WHERE user_id = ?1 AND app = 'magi' AND id = ?2").bind(user.id, PERSONAL),
  ]);
  // 本人が決めた名前と、MAGI の設定の呼び方は、1つの名前として扱う（2026-12-24 の本人の希望）。端末が呼び方を変えると決めた名前も変わるので（sync.js）、
  // 違っているのは、名前を決めた直後か、MAGI のデータを消した後。ここで呼び方に写す。
  // サインインの方法から取った名前（user.name）は、本人が保存するまで MAGI には渡さない
  const { name: row, icon } = Object.fromEntries(profile.results.map(row => [row.id, row])), set = personal.results[0], chosen = cleanName(row?.body);
  let called = calledName(set?.body);
  if (chosen && chosen !== cleanName(called)) {
    if (await setCalledName(env, user, chosen, set)) called = chosen;
    else if (!again) return sessionOf(env, user, true); // 読んだ後に端末が書いていた
  }
  return {
    enabled: configured(env), methods: offered(env), deletable: deletable(env), csrf: await csrfOf(user.secret),
    user: { ref: await refOf(user.id), epoch: user.epoch, name: chosen || called || user.name, called: !!called, icon: icon?.body || '', methods: own.results.map(row => row.method), ...user.by && { by: user.by }, // by は、このサインインに使った方法
      meditation: progress.results[0]?.rev ?? 0, achievements: JSON.parse(achieved.results[0]?.body || NO_ACHIEVEMENTS) },
  };
}

// 本人が決めた名前とアイコン。サインインの方法から取った名前（users.name）とは別に置くので、方法を外しても残る。
// sync_items を使い、MAGI の同期とは app で分ける。rev は、同じ app の中で重ならないための決まった番号。
// アイコンは、画面が縮めて作り直した小さな画像（data URL）だけを受け取る。元の写真も、撮影場所などの付帯情報も届かない
const PROFILE = { name: 1, icon: 2 }, ICON_MAX = 24_000;
const ICON = /^data:image\/(?:webp;base64,UklGR|jpeg;base64,\/9j\/|png;base64,iVBORw0KGgo)[A-Za-z0-9+/]+={0,2}$/;
async function saveProfile(request, env) {
  const user = await requireSyncUser(request, env, { write: true });
  const body = await readJson(request, ICON_MAX + 2000), rows = [];
  if (body.name !== undefined) {
    const name = cleanName(body.name);
    if (!/[^\p{C}\p{Z}]/u.test(name) || Array.from(name).length > 50) throw new HttpError(400, 'invalid_name');
    rows.push(['name', name]);
  }
  if (body.icon !== undefined) {
    if (body.icon !== null && (typeof body.icon !== 'string' || body.icon.length > ICON_MAX || !ICON.test(body.icon))) throw new HttpError(400, 'invalid_icon');
    rows.push(['icon', body.icon]);
  }
  if (!rows.length) throw new HttpError(400, 'invalid_profile');
  if (!await counter(env)('profile:' + user.id, 50)) throw new HttpError(429, 'too_many_writes');
  await env.DB.batch(rows.map(([id, value]) => value === null
    ? env.DB.prepare("DELETE FROM sync_items WHERE user_id = ?1 AND app = 'profile' AND id = ?2").bind(user.id, id)
    : env.DB.prepare(
      `INSERT INTO sync_items (user_id, app, id, rev, body, size, updated_at) SELECT id, 'profile', ?2, ?3, ?4, ?5, ?6 FROM users WHERE id = ?1 AND status = 'active'
       ON CONFLICT (user_id, app, id) DO UPDATE SET body = excluded.body, size = excluded.size, updated_at = excluded.updated_at`
    ).bind(user.id, id, PROFILE[id], value, new TextEncoder().encode(value).byteLength, Date.now())));
  const { user: { name, called, icon } } = await sessionOf(env, user);
  return json({ name, called, icon });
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

// トップページの実績。1人1行で、body は { got: { 実績: 取った時刻 }, parts: { 実績: [集めたもの] } }。どの実績があるかは画面が決めるので、ここでは形と大きさだけを見る。
// 増えるだけなので、どの端末から届いても足し合わせる。取った時刻は、先に保存した方を残す
const ACH_ID = /^[a-z0-9]{1,12}$/, ACH_PART = /^[\p{L}\p{N}_.-]{1,24}$/u, ACH_MAX = 4000, NO_ACHIEVEMENTS = '{"got":{},"parts":{}}';
const achievementsRow = (env, userId) => env.DB.prepare("SELECT rev, body FROM sync_items WHERE user_id = ?1 AND app = 'achievements' AND id = 'record'").bind(userId);
const plainObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
function mergeAchievements(saved, sent, now) {
  const got = new Map(Object.entries(saved.got)), parts = new Map(Object.entries(saved.parts));
  for (const [id, at] of Object.entries(sent.got)) if (!got.has(id)) got.set(id, Math.min(at, now)); // 端末の時計が進んでいても、先の日付にしない
  for (const [id, list] of Object.entries(sent.parts)) parts.set(id, [...new Set([...(parts.get(id) || []), ...list])]);
  for (const id of got.keys()) parts.delete(id);
  return { got: Object.fromEntries(got), parts: Object.fromEntries(parts) };
}
async function achievements(request, env) {
  const user = await requireSyncUser(request, env, { write: true }), sent = await readJson(request, ACH_MAX);
  if (!plainObject(sent.got) || !plainObject(sent.parts)
    || ![...Object.keys(sent.got), ...Object.keys(sent.parts)].every(id => ACH_ID.test(id))
    || !Object.values(sent.got).every(at => Number.isSafeInteger(at) && at > 0)
    || !Object.values(sent.parts).every(list => Array.isArray(list) && list.every(part => typeof part === 'string' && ACH_PART.test(part)))) throw new HttpError(400, 'invalid_achievements');
  // 投げ銭の実績は、支払いの知らせを受けたサーバーだけが付ける。まだ付いていない人から届いた分は捨てる
  const { [TIP]: _got, ...got } = sent.got, { [TIP]: _parts, ...parts } = sent.parts;
  return json({ achievements: await putAchievements(env, user.id, (saved, now) => mergeAchievements(saved, hasTip(saved) ? sent : { got, parts }, now)) });
}
// 今の記録を change で変えて保存し、保存した記録を返す。読んでから書くまでに別の端末が書いていたら（rev が進む）、読み直してやり直す
async function putAchievements(env, userId, change) {
  for (let i = 0; i < 4; i++) {
    const row = await achievementsRow(env, userId).first(), now = Date.now();
    const next = change(JSON.parse(row?.body || NO_ACHIEVEMENTS), now), body = JSON.stringify(next);
    if (body === row?.body) return next;
    if (body.length > ACH_MAX) throw new HttpError(413, 'too_large');
    const done = await env.DB.prepare(
      `INSERT INTO sync_items (user_id, app, id, rev, body, size, updated_at)
       SELECT id, 'achievements', 'record', ?2 + 1, ?3, ?4, ?5 FROM users WHERE id = ?1 AND status = 'active'
       ON CONFLICT (user_id, app, id) DO UPDATE SET rev = excluded.rev, body = excluded.body, size = excluded.size, updated_at = excluded.updated_at
         WHERE sync_items.rev = ?2 RETURNING rev`
    ).bind(userId, row?.rev ?? 0, body, body.length, now).first();
    if (done) return next;
  }
  throw new HttpError(409, 'busy');
}

// 投げ銭の実績（README「投げ銭の実績」）。知らせが来たとき、同じアドレス（Ko-fi）か同じ GitHub の人がいればすぐに付ける。
// いなければ、だれの投げ銭かを見分ける hash だけを tips に置き、その人がサインインしたか、方法を足したか、1日1回の確認のときに付ける。
// アドレス、名前、金額、メッセージは、保存も記録もしない。返金の知らせは Ko-fi から来ないので、付けた実績は外さない
const TIP = 'oil', TIP_KEPT = 365 * DAY;
const tipKey = (env, who) => hmac(env.IP_SALT, 'tip:' + who); // who は、mail:アドレス か、GitHub の sub
const hasTip = saved => !!(saved.got[TIP] || saved.parts[TIP]);
// parts に入れておくと、次に画面が開いたときに、画面が獲得にして知らせる
const giveTip = (env, userId) => putAchievements(env, userId, saved => hasTip(saved) ? saved : { ...saved, parts: { ...saved.parts, [TIP]: ['on'] } });
async function receiveTip(env, who, findSubs) {
  const key = await tipKey(env, who);
  // 先に置く。この後で失敗しても、本人が次に入ったときに付く
  await env.DB.prepare('INSERT INTO tips (key, created_at) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET created_at = excluded.created_at').bind(key, Date.now()).run();
  // 同じアドレスのアカウントが2つあれば、どちらも本人のものなので、両方に付ける
  const { results } = await env.DB.prepare(
    "SELECT DISTINCT u.id FROM identities i JOIN users u ON u.id = i.user_id WHERE i.issuer = ?1 AND i.sub IN (SELECT value FROM json_each(?2)) AND u.status = 'active'"
  ).bind(issuerOf(env), JSON.stringify(await findSubs())).all();
  for (const { id } of results) await giveTip(env, id);
  if (results.length) await dropTips(env, [key]);
  return results.length ? 'given' : 'kept';
}
// 送った数を数えた行（tip-to）にも同じ hash が入っているので、一緒に消す
const dropTips = (env, keys) => env.DB.batch([
  env.DB.prepare('DELETE FROM tips WHERE key IN (SELECT value FROM json_each(?1))').bind(JSON.stringify(keys)),
  env.DB.prepare("DELETE FROM counters WHERE key IN (SELECT 'tip-to:' || value FROM json_each(?1))").bind(JSON.stringify(keys)),
]);
const tipOf = async (env, userId) => hasTip(JSON.parse((await achievementsRow(env, userId).first())?.body || NO_ACHIEVEMENTS));
// 待っている投げ銭の中に、この人の方法（subs）のものがあれば付ける。1つも待っていないか、もう付いている人なら、Auth0 には聞かない。
// GitHub は番号で分かるので先に見る。known は、もう分かっている確かめ済みのアドレス（方法の sub ごと。無ければ空）
async function claimTips(env, userId, known) {
  if (!await env.DB.prepare('SELECT 1 FROM tips LIMIT 1').first() || await tipOf(env, userId)) return false;
  const subs = await subsOf(env, userId), claim = async who => {
    const keys = await Promise.all(who.map(one => tipKey(env, one)));
    const { results } = await env.DB.prepare('SELECT key FROM tips WHERE key IN (SELECT value FROM json_each(?1))').bind(JSON.stringify(keys)).all();
    if (!results.length) return false;
    await giveTip(env, userId);
    await dropTips(env, results.map(row => row.key));
    return true;
  };
  if (await claim(subs.filter(sub => sub.startsWith('github|')))) return true;
  const emails = new Map(known), asked = subs.filter(sub => !emails.has(sub) && !sub.startsWith('line|')); // LINE からは、アドレスを受け取っていない
  if (asked.length && deletable(env)) { const call = await management(env); for (const sub of asked) emails.set(sub, await verifiedEmail(call, sub)); } // 1秒に聞ける数が少ないので、1つずつ
  return claim([...emails.values()].filter(Boolean).map(email => 'mail:' + email));
}
// 失敗しても止めない。分からなかったときは undefined
const claimQuietly = (env, userId, log, known) => claimTips(env, userId, known).catch(error => log('tip_unknown', String(error?.message).slice(0, 80)));

// Ko-fi の知らせ（https://help.ko-fi.com/hc/en-us/articles/360004162298 ）。フォームの data に JSON が入る。200 を返さないと、同じ中身でまた届く
async function kofi(request, env) {
  const token = (env.KOFI_TOKEN || '').trim();
  if (!token || !deletable(env)) throw new HttpError(503, 'tips_closed');
  const form = await readForm(request, 50_000);
  let data = null;
  try { data = JSON.parse(form.get('data')); } catch (_) {}
  if (!plainObject(data)) throw new HttpError(400, 'invalid_json');
  if (!timingSafeEqual(String(data.verification_token), token)) throw new HttpError(403, 'wrong_token');
  const email = typeof data.email === 'string' ? data.email.trim() : '';
  // 1回と毎月の投げ銭だけ。example.com は、Ko-fi のテスト送信の見本のアドレス（RFC 2606 で、だれのものにもならない）
  const result = !['Donation', 'Subscription'].includes(data.type) ? 'other' : /@example\.(?:com|net|org)$/i.test(email) ? 'test' : !EMAIL.test(email) ? 'no-address'
    : await receiveTip(env, 'mail:' + email.toLowerCase(), async () => subsOfEmail(await management(env), email));
  note(request, { result });
  return json({ ok: true });
}
// GitHub Sponsors の知らせ（https://docs.github.com/webhooks/webhook-events-and-payloads#sponsorship ）。アドレスは無く、GitHub の番号で見分ける
async function sponsors(request, env) {
  const secret = (env.SPONSORS_SECRET || '').trim();
  if (!secret) throw new HttpError(503, 'tips_closed');
  const text = await readText(request, 100_000);
  if (!timingSafeEqual(request.headers.get('X-Hub-Signature-256') || '', 'sha256=' + await hmacHex(secret, text))) throw new HttpError(403, 'wrong_signature');
  let data = null;
  try { data = JSON.parse(text); } catch (_) {}
  if (!plainObject(data)) throw new HttpError(400, 'invalid_json');
  const event = request.headers.get('X-GitHub-Event'), { id, type } = data.sponsorship?.sponsor || {};
  const result = event === 'ping' ? 'test' : event !== 'sponsorship' || data.action !== 'created' || type !== 'User' || !Number.isSafeInteger(id) || id < 1 ? 'other'
    : await receiveTip(env, 'github|' + id, async () => ['github|' + id]);
  note(request, { result });
  return json({ ok: true });
}

// 投げ銭に使ったアドレスが、サインインの方法のアドレスと違う人のために（/account/#tip）。
// アドレスは保存せず、hash とコードの hash だけを、本人の行（sync_items の app = 'tip'）に10分置く。投げ銭が見つからなくても同じ返事をし、だれが投げ銭をしたかを他人に教えない
const tipHash = (env, userId, key, code) => hmac(env.IP_SALT, `tip-code:${userId}:${key}:${code}`);
const tipWaits = (env, key) => env.DB.prepare('SELECT 1 FROM tips WHERE key = ?1').bind(key).first();
async function tip(request, env, log, ctx) {
  const user = await requireSyncUser(request, env, { write: true }), body = await readJson(request, 1000), day = utcDay(), count = counter(env, day);
  if (await tipOf(env, user.id)) return json({ got: true });
  if (body.email === undefined) {
    const got = await count('tip-look:' + user.id, 20) ? await claimQuietly(env, user.id, log) : undefined;
    return json({ got: !!got, ...got === undefined && { unsure: true } }); // unsure は、確かめられなかったとき
  }
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!EMAIL.test(email)) throw new HttpError(400, 'invalid_email');
  if (!env.RESEND_API_KEY) throw new HttpError(503, 'tips_closed');
  if (!await count('tip-try:' + user.id, TIP_DAILY.person) || !await count(await ipKey(env, request, 'tip-try-line'), TIP_DAILY.line)) throw new HttpError(429, 'too_many_mails');
  const key = await tipKey(env, 'mail:' + email), code = sixDigits();
  // 先に送ったコードも、10分の間は使えるままにする（メールが遅れて押し直したときや、もう送れなかったときのため）。5回まちがえたら、前の分は捨てる
  const last = JSON.parse((await env.DB.prepare("SELECT body FROM sync_items WHERE user_id = ?1 AND app = 'tip' AND id = 'code'").bind(user.id).first())?.body || '{}'), until = Date.now() + MAIL_CODE;
  const codes = [...(last.tries < 5 ? last.codes : []).filter(one => one.until > Date.now()), { key, hash: await tipHash(env, user.id, key, code), until }].slice(-TIP_DAILY.person);
  const saved = JSON.stringify({ codes, tries: 0, until });
  await env.DB.prepare(
    `INSERT INTO sync_items (user_id, app, id, rev, body, size, updated_at) SELECT id, 'tip', 'code', 1, ?2, ?3, ?4 FROM users WHERE id = ?1 AND status = 'active'
     ON CONFLICT (user_id, app, id) DO UPDATE SET body = excluded.body, size = excluded.size, updated_at = excluded.updated_at`
  ).bind(user.id, saved, saved.length, Date.now()).run();
  // 投げ銭があるかどうかで変わることは、返事をしたあとに行う。返事の中身からも、かかった時間からも、あるかは分からない
  await later(ctx, mailTip(env, email, key, code, day, log));
  return json({ sent: true });
}
async function mailTip(env, email, key, code, day, log) {
  let quota;
  try {
    if (!await tipWaits(env, key)) return;
    quota = await takeQuota(env, [['tip-to:' + key, TIP_DAILY.address], ['tip-all', TIP_DAILY.all]], day, { shared: true });
    if (!quota.ok) return log('code_limit', quota.name.split(':')[0]);
    await sendTipCode(env, email, code);
  } catch (error) {
    log('mail_failed', String(error?.message).slice(0, 80));
    if (/^mail_\d+$/.test(error?.message)) await quota.forget().catch(() => {});
  }
}
async function tipVerify(request, env) {
  const user = await requireSyncUser(request, env, { write: true }), body = await readJson(request, 200);
  // 数えてから比べる（同時に送っても、1つのコードに試せるのは5回まで）
  const row = await env.DB.prepare(
    `UPDATE sync_items SET body = json_set(body, '$.tries', json_extract(body, '$.tries') + 1)
     WHERE user_id = ?1 AND app = 'tip' AND id = 'code' AND json_extract(body, '$.tries') < 5 AND json_extract(body, '$.until') > ?2 RETURNING body`
  ).bind(user.id, Date.now()).first();
  if (!row) throw new HttpError(403, 'code_expired');
  const code = typeof body.code === 'string' ? body.code.normalize('NFKC').replace(/\s+/g, '') : '';
  let key = '';
  if (/^\d{6}$/.test(code)) for (const one of JSON.parse(row.body).codes) if (one.until > Date.now() && timingSafeEqual(one.hash, await tipHash(env, user.id, one.key, code))) key = one.key;
  if (!key) throw new HttpError(400, 'wrong_code');
  if (!await tipWaits(env, key)) throw new HttpError(409, 'tip_used'); // 待つ間に、別のアカウントに付いた
  await giveTip(env, user.id);
  await dropTips(env, [key]);
  await env.DB.prepare("DELETE FROM sync_items WHERE user_id = ?1 AND app = 'tip'").bind(user.id).run();
  return json({ got: true });
}

const PASSKEY_ID = /^[\w|.:+/=-]{1,200}$/;
// パスキーがある人（分からないときも）には、メールアドレスを入れておかない。入れておくと Auth0 は、パスキーのボタンがある画面を飛ばして、パスワードを聞く（設計書「パスキーを使えないときのリカバリーコード」）
const keysHeld = async (env, userId) => { // いくつあるか。分からなければ null
  const own = (await methodsOf(env, userId)).find(one => one.method === 'passkey');
  return own ? passkeysOf(env, own.sub).then(({ list }) => list.length, () => null) : null;
};
const hintOf = async (env, userId) => userId && deletable(env) ? management(env).then(call => emailOfUser(env, call, userId)).catch(() => '') : '';
async function login(request, env, log, ctx) {
  requireSameOrigin(request, env);
  const body = await readJson(request, 1000);
  const link = body.intent === 'link', unlink = body.intent === 'unlink', verify = VERIFY.includes(body.intent);
  // パスキーは、tk.st のページからは作れない（auth.tk.st のものなので）。本人の接続で入り直してもらい、パスキーを作るページへ進む（adds）。その仕組みを止めている間は、Auth0 の画面でパスワードで入った後にだけ作れる
  const passkey = body.intent === 'passkey', email = passkey || ['passkey-remove', 'email', 'password-open'].includes(body.intent);
  if (!allowed(env, body.intent)) throw new HttpError(503, 'login_disabled');
  // 画面で選んだ方法の画面へ直接進む。方法の無い login・signup（画面の更新前のページ）は、Auth0 の画面で選んでもらう
  const connection = passkey ? connectionOf(env, 'passkey') : !verify && body.method !== undefined ? connectionOf(env, String(body.method)) : null;
  if (!['login', 'signup', 'link', 'passkey', ...VERIFY].includes(body.intent) || !verify && !connection && (link || passkey || body.method !== undefined) || body.intent === 'add' && !connectionOf(env, String(body.method))) throw new HttpError(400, 'invalid_intent');
  note(request, { intent: body.intent });
  // 外すパスキー。無ければ全部（画面の更新前のページ）
  const one = body.intent === 'passkey-remove' && body.passkey !== undefined ? body.passkey : null;
  if (one !== null && (typeof one !== 'string' || !PASSKEY_ID.test(one))) throw new HttpError(400, 'invalid_passkey');
  const own = link || passkey || verify;
  const user = own ? await requireUser(request, env, { write: true }) : null;
  if (email && !await env.DB.prepare("SELECT 1 FROM identities WHERE user_id = ?1 AND method = 'passkey'").bind(user.id).first()) throw new HttpError(409, 'no_password');
  if ((link || body.intent === 'add') && await env.DB.prepare('SELECT 1 FROM identities WHERE user_id = ?1 AND method = ?2').bind(user.id, String(body.method)).first()) throw new HttpError(409, 'already_linked');
  if (unlink && !await spare(env, user, String(body.method))) throw new HttpError(409, 'last_method');
  if (body.intent === 'totp-add' && await hasTotp(env, user.id)) throw new HttpError(409, 'totp_on'); // 替えるときは、いまのコードで確かめる
  if (!await counter(env)(await ipKey(env, request, 'login'), DAILY.login)) throw new HttpError(429, 'too_many_logins');

  const adding = passkey && adds(env), page = body.page === undefined ? adding ? 'account' : '' : String(body.page);
  if ((page === 'panel') !== panelRequest(request, env) || page && !Object.hasOwn(PAGES, page)) throw new HttpError(400, 'invalid_page');
  const lang = body.lang === undefined ? '' : String(body.lang);
  if (lang && !['ja', 'en'].includes(lang)) throw new HttpError(400, 'invalid_lang');
  const held = adding ? await keysHeld(env, user.id) : 0;
  const proof = (link || passkey) && !(held && body.code === undefined) ? await mayAdd(request, env, user, body, log) : null;
  // 確認後にだけ、サーバーで取得した本人のアドレスを調べる。調べられないときはサインインから選べるようにする。
  const screen = link && body.method === 'passkey'
    ? await subsOf(env, user.id).then(subs => emailLinkScreen(env, subs)).catch(() => { log('link_screen_unknown'); return {}; })
    : { signup: body.intent === 'signup', hint: passkey && !held ? await hintOf(env, user.id) : '' };
  // 足す前の本人確認は、いまのサインインに使った方法の画面へ直接進む。全部の方法が並ぶ画面だと、これから足す方法を選んでしまい、別のアカウントになる
  const mine = body.intent === 'add' ? (own => own.find(one => one.method === seats.get(request)?.state.by) || own[0])(await methodsOf(env, user.id)) : null;
  const display = passkey && displays(env) ? cleanDisplay({ theme: body.theme, accent: body.accent }) : null;
  const { url, browser } = await begin(env, { ...screen, connection: mine ? connectionOf(env, mine.method) : connection, ...mine && { ask: false }, mark: page && '.' + page, adding, lang },
    { intent: own ? body.intent : 'login', userId: user?.id ?? null, method: link || unlink || body.intent === 'add' ? body.method : passkey && proof ? CODED : one, display }).catch(async error => { await proof?.undo(); throw error; });
  if (proof?.recovery) await later(ctx, notify(env, user.id, await subsOf(env, user.id), 'recovery-add', log));
  return json({ url }, 200, [browser]);
}
// 入る方法を足すと、次からはそれだけで入れる。開いたままの画面を使った他人が足せないように、先に本人だと確かめる（NIST SP 800-63B-4 の 4.1.2.1、800-63C-4 の 3.8.1）。
// code 認証アプリを登録した人は、いまのコードかリカバリーコード（パスキーがある人がパスキーを足すときは、先には聞かない。確かめたパスキーで本人確認が済めば、それだけで2要素になるので要らず、ほかの方法で済ませたときは callback が聞く）。confirm そのほかの人は、いまある方法でもう一度入る（add）。open 作ったばかりのアカウントなら、聞かない。
// 「サインインしたばかり」では決めない。ふつうのサインインは、どの方法で入ったかを問わない
const JUST_MADE = 10 * 60_000, CODED = 'code'; // CODED は、始める前にコードを確かめた印（パスキーを足すとき）。戻ったあとに、もう一度は聞かない
const askCode = async (env, userId) => asksCode(env) && await hasTotp(env, userId);
const addingNeeds = async (env, user) => await askCode(env, user.id) ? 'code'
  : await env.DB.prepare('SELECT 1 FROM users WHERE id = ?1 AND created_at > ?2').bind(user.id, Date.now() - JUST_MADE).first() ? 'open' : 'confirm';
async function mayAdd(request, env, user, { intent, method, code }, log) {
  const needs = await addingNeeds(env, user);
  if (needs === 'code') {
    if (typeof code !== 'string') throw new HttpError(403, 'code_required');
    return (await proven(request, env, { user, code }, log)).used;
  }
  // メールアドレスの登録がある人のパスキーは、Auth0 の画面で本人の接続に入り直さないと作れない
  if (needs === 'open' || intent === 'passkey') return null;
  const browser = readCookie(request, BROWSER);
  const confirmed = browser && await env.DB.prepare(
    "UPDATE login_transactions SET used = 1 WHERE browser_hash = ?1 AND user_id = ?2 AND intent = 'add' AND method = ?3 AND used = 2 AND expires_at > ?4 RETURNING state_hash"
  ).bind(await sha256(browser), user.id, String(method), Date.now()).first();
  if (!confirmed) throw new HttpError(403, 'confirm_required');
  return { undo: () => env.DB.prepare('UPDATE login_transactions SET used = 2 WHERE state_hash = ?1 AND used = 1').bind(confirmed.state_hash).run() };
}
// 途中の記録を置き、Auth0 の URL と、始めたブラウザに持たせる Cookie を返す
async function begin(env, options, { intent, userId = null, method = null, browser = randomToken(), display = null }) {
  const start = await authorizeRequest(env, options), span = spanOf(intent, start.state);
  const verifier = intent === 'passkey' && display ? JSON.stringify({ v: 1, pkce: start.verifier, display }) : start.verifier;
  await env.DB.prepare(
    `INSERT INTO login_transactions (state_hash, browser_hash, intent, user_id, method, nonce, verifier, expires_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`
  ).bind(await sha256(start.state), await sha256(browser), intent, userId, method, start.nonce, verifier, Date.now() + span).run();
  return { url: start.url, browser: cookie(BROWSER, browser, span / 1000) };
}

// Android アプリのサインイン。アプリの中の画面（WebView）では Google に入れないので、端末のブラウザで開く。
// アプリは手元で作った verifier を出さず、その hash（challenge）だけを渡す。戻りの合図は、verifier を知っているアプリしか合い鍵に替えられないので、
// 合図をほかのアプリに見られても、だれかの用意したサインインを利用者のアプリに渡されても、使えない（RFC 8252・PKCE と同じ考え方）
async function appStart(request, env) {
  const query = new URL(request.url).searchParams, intent = query.get('intent'), challenge = query.get('challenge');
  const connection = connectionOf(env, String(query.get('method')));
  const fail = result => backToPage(env, '.app', result);
  // よそのページが画像や iframe、fetch で叩いて、回数や途中の Cookie を使えないようにする
  const [mode, dest] = ['Sec-Fetch-Mode', 'Sec-Fetch-Dest'].map(name => request.headers.get(name));
  if (mode && mode !== 'navigate' || dest && dest !== 'document') throw new HttpError(403, 'forbidden_origin');
  if (!appOpen(env) || !configured(env) || !['login', 'signup'].includes(intent) || !connection || !TOKEN.test(challenge || '')) return fail('failed');
  note(request, { intent });
  const lang = ['ja', 'en'].includes(query.get('lang')) ? query.get('lang') : '';
  if (!await counter(env)(await ipKey(env, request, 'app-login'), DAILY.login)) return fail('busy');
  const { url, browser } = await begin(env, { signup: intent === 'signup', connection, mark: '.app.' + challenge, lang }, { intent: 'login' });
  return new Response(null, { status: 303, headers: { ...HEADERS, Location: url, 'Set-Cookie': browser } });
}
// アプリへの合図を渡した時刻。サインインした時刻はこれにする（受け取った時刻にすると、渡したあとのパスワードの決め直しで終わらせられない）
const ISSUED = `CASE WHEN nonce LIKE 'issued:%' THEN CAST(substr(nonce, 8) AS INTEGER) ELSE expires_at - ${APP_CODE} END`;
async function appExchange(request, env, log) {
  if (!appOpen(env) || !configured(env)) throw new HttpError(503, 'login_disabled');
  const { code, verifier } = await readJson(request, 1000);
  if (!TOKEN.test(code) || !TOKEN.test(verifier)) throw new HttpError(400, 'invalid_code');
  // 合い鍵は合図と verifier から決まる。返事だけが届かなかったアプリが送り直すと、期限内は同じ合い鍵を返す（作るのは1回だけなので、サインアウトした後には戻らない）
  const token = await hmac(env.IP_SALT, `app:${code}:${verifier}`), now = Date.now();
  const mine = "state_hash = ?1 AND verifier = ?2 AND intent IN ('login', 'login:told', 'login:shut') AND expires_at > ?3", keys = [await sha256(code), await sha256(verifier), now];
  const [, , found] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO web_sessions (secret_hash, user_id, created_at, used_at, expires_at)
       SELECT ?4, u.id, ${ISSUED}, ?3, ?5 FROM login_transactions t JOIN users u ON u.id = t.user_id WHERE ${mine} AND t.used = 3 AND u.status = 'active'`
    ).bind(...keys, await sha256(token), now + APP_IDLE),
    env.DB.prepare(`UPDATE login_transactions SET used = 4 WHERE ${mine} AND used = 3`).bind(...keys),
    env.DB.prepare(`SELECT method, intent FROM login_transactions WHERE ${mine} AND used = 4`).bind(...keys),
  ]);
  const user = found.results.length ? await currentUser(request, env, token) : null;
  if (!user) throw new HttpError(403, 'invalid_code');
  await env.DB.batch([putDevice(env, user.id, user.hash, request), newState(env, user.id, user.hash, JSON.stringify({ seen: now, by: found.results[0].method }))]);
  seats.delete(request); // 状態は、いま作ったところ
  // Web の enter と同じく、認証先が入り方を伝え、リカバリー復旧でないときだけパスワード入口の閉鎖を見る。閉じた結果は再送でも同じ値を返す
  const rowIntent = found.results[0].intent;
  let shut = rowIntent === 'login:shut';
  if (rowIntent === 'login:told') {
    shut = await shutsNow(env, user.id, user.hash, log, keys[0]);
    if (shut) await env.DB.prepare("UPDATE login_transactions SET intent = 'login:shut' WHERE state_hash = ?1 AND used = 4").bind(keys[0]).run();
  }
  // アプリのブラウザの画面でパスキーを作ったとき。古いアプリは知らない結果を失敗と出すので、結果の名前は変えない
  return json({ token, shut, ...await sessionOf(env, { ...user, by: found.results[0].method }) });
}
// 使っている人のセッションを1つ足し、Cookie の値と hash を返す。by は入った方法。同じブラウザの前のサインインは残さない
async function openSession(request, env, userId, by, key = null) {
  const secret = randomToken(), turn = turning(env) ? randomToken() : '', now = Date.now(), hash = await sha256(secret), [old] = partsOf(readCookie(request, SESSION));
  const [, opened] = await env.DB.batch([
    env.DB.prepare('DELETE FROM web_sessions WHERE secret_hash = ?1').bind(old ? await sha256(old) : ''),
    env.DB.prepare("INSERT INTO web_sessions (secret_hash, user_id, created_at, used_at, expires_at) SELECT ?1, id, ?3, ?3, ?4 FROM users WHERE id = ?2 AND status = 'active' AND (?5 IS NULL OR EXISTS (SELECT 1 FROM login_transactions WHERE state_hash = ?5)) RETURNING 1")
      .bind(hash, userId, now, now + SESSION_MAX, key),
    putDevice(env, userId, hash, request),
    newState(env, userId, hash, JSON.stringify({ ...turn && { cur: await sha256(turn), at: now }, seen: now, by })), // Auth0 には、いま入ったところ
  ]);
  return key && !opened.results.length ? null : { value: secret + turn, hash };
}

// パスワードの有無を聞くトークンのせいで断られたときの名前。本人の操作では出ない。許可が無いとき（access_denied のことがある）は、画面を出さずにすぐ断られる（2026-12-25 に本物で確認）
const API_REFUSALS = ['unauthorized_client', 'invalid_request', 'invalid_scope', 'invalid_target', 'consent_required', 'interaction_required'], REFUSED_AT_ONCE = 30_000;
// 管理画面に返す完了文だけを選ぶ。接続の可否や、どのパスキーを信用するかの判定には使わない。
function linkNotice({ method, via }, list, started) {
  if (['google', 'github', 'line'].includes(method)) return 'linked-' + method;
  if (method !== 'passkey') return 'linked';
  if (!list?.length) return via === 'password' ? 'linked-email' : 'linked';
  // 今回作られた鍵と、以前からある鍵を区別できるときだけ具体的に伝える。
  if (list.length === 1 && list[0].created >= started && list[0].created <= Date.now() + 5000) return 'passkey-added';
  if (via === 'passkey' && list.every(key => key.created && key.created < started)) return 'linked-passkey';
  return 'linked';
}

async function callback(request, env, log, ctx) {
  const params = new URL(request.url).searchParams;
  const done = [cookie(BROWSER, '', 0)];
  const state = params.get('state'), browser = readCookie(request, BROWSER);
  const back = (...args) => backToPage(env, state, ...args);
  // 途中の Cookie はブラウザに1つなので、照合に合わない戻り（先に始めたタブ、開き直した古い URL、よそのページが開かせたもの）では消さない。消すと、後から始めたサインインや、コードを待っている画面まで使えなくなる
  if (!state || !browser) return back('expired');
  // 始めたブラウザの、まだ使っていない1回分だけを受け取る
  const transaction = await env.DB.prepare(
    `UPDATE login_transactions SET used = 1 WHERE state_hash = ?1 AND browser_hash = ?2 AND used = 0 AND expires_at > ?3
     RETURNING intent, user_id, method, nonce, verifier, expires_at`
  ).bind(await sha256(state), await sha256(browser), Date.now()).first();
  if (!transaction) return back('expired');
  note(request, { intent: transaction.intent, ...transaction.user_id && { user: transaction.user_id } });
  // 「パスキーで続ける」から来た分には、最初に始めたときからの期限が付いている（toPasskey）
  const due = transaction.intent === 'login' && parseInt(transaction.method, 10), resumed = due > 0, limit = resumed ? due : Infinity;
  if (Date.now() > limit) return back('expired', done);
  // Auth0 で取り消したか失敗したら、残してある前の画面に戻す。リカバリーコードも入れられる
  const again = async (result, notice = 'failed') => resumed && await env.DB.prepare(`SELECT 1 FROM login_transactions WHERE ${WAITING}`).bind(...await waitingKeys(request)).first()
    ? toCode(env, notice, markOf(state)[1] || '', browser, false, langOfNonce(transaction.nonce)) : back(result, done);
  // そのトークンも頼んだ1回分なら、頼まずに1回だけやり直す。Auth0 で許可が外れていても、サインインは止めない。
  // ほかの名前の断りは、時間がたっていれば本人が画面で進んだあとなので、やり直さずに下で知らせる（短い間に本人が断られたときは、もう1回だけ画面が出る）
  const started = transaction.expires_at - spanOf(transaction.intent, state), refusal = params.get('error'), took = Date.now() - started;
  const lang = langOfNonce(transaction.nonce);
  const asked = refusal && (API_REFUSALS.includes(refusal) || took < REFUSED_AT_ONCE) && ASKED.exec(transaction.nonce);
  if (asked && allowed(env, transaction.intent)) {
    log('account_api_refused', [...API_REFUSALS, 'access_denied', 'server_error', 'temporarily_unavailable', 'login_required'].includes(refusal) ? refusal : 'other', Math.round(took / 1000));
    if (transaction.intent === 'passkey' && adds(env)) return back('passkey-unavailable', done); // 足す権限が目的なので、頼まずにやり直しても足せない
    const hint = transaction.intent === 'link' && !asked[1] ? '' : await hintOf(env, transaction.user_id);
    const { url, browser: fresh } = await begin(env, { signup: !!asked[1], connection: connectionOf(env, 'passkey'), mark: state.slice(state.split('.')[0].length), ask: false, hint, lang },
      { intent: transaction.intent, userId: transaction.user_id, method: transaction.method, ...resumed && { browser } });
    note(request, { result: 'retry' });
    return new Response(null, { status: 303, headers: { ...HEADERS, Location: url, 'Set-Cookie': fresh } });
  }
  if (params.get('error') || !params.get('code')) {
    log('denied', params.get('error') === 'access_denied' ? 'access_denied' : 'other');
    // access_denied は、本人が取り消したか、Auth0 が断ったとき
    return params.get('error') === 'access_denied' ? again('denied', 'rescue') : again('failed');
  }
  const verify = VERIFY.includes(transaction.intent);
  if (!allowed(env, transaction.intent) || pageOf(state) === APP_PATH && !appOpen(env)) return back('failed', done);

  const start = unpackStart(transaction.intent, transaction.verifier);
  if (!start.ok) { log('redeem_failed', 'invalid_verifier'); return again('failed'); }

  let identity;
  try { identity = await redeemCode(env, { code: params.get('code'), nonce: transaction.nonce, verifier: start.verifier, started, fresh: verify || transaction.intent === 'passkey' && adds(env) && 'started' }); }
  catch (error) { log('redeem_failed', String(error?.code || error?.message).slice(0, 80)); return again('failed'); }

  const known = await env.DB.prepare('SELECT user_id FROM identities WHERE issuer = ?1 AND sub = ?2').bind(identity.issuer, identity.sub).first();
  if (known) await learnPassword(env, known.user_id, identity, log);
  // この操作で、パスワードの入口が新しく閉じたら、画面で知らせる
  const told = async (userId, result, hash) => await shutsNow(env, userId, hash, log) ? result + '-shut' : result;
  const tellNew = (userId, list) => tellKeys(env, userId, identity.sub, list, log, ctx, started);
  if (transaction.intent === 'link') {
    const result = await link(request, env, transaction, identity, known, log);
    // メール認証は、本人が以前に作ったパスキーが残っていることがあるので、いまの操作で作られた登録だけを消す。照合できなかっただけなら、やり直せるように残す
    const unsure = result === 'failed' && identity.method === transaction.method;
    if (result !== 'linked' && !known && !unsure) await dropStranger(env, identity, log, identity.method === 'passkey' ? started : 0);
    if (result === 'linked' && !known) { await firstPassword(env, transaction.user_id, identity, log); await later(ctx, claimQuietly(env, transaction.user_id, log)); }
    const all = result === 'linked' && identity.method === 'passkey' ? await trustKeys(env, transaction.user_id, { sub: identity.sub, started, via: identity.via, sure: !known }, log) : null;
    // 足した人が本人とは限らないので、前からある方法のアドレスに知らせる
    if (result === 'linked') await (known ? tellNew(transaction.user_id, all) : later(ctx, notify(env, transaction.user_id, (await subsOf(env, transaction.user_id)).filter(sub => sub !== identity.sub), 'method-added', log, { method: identity.method })));
    const notice = result === 'linked' && [PAGES.account, PAGES.panel].includes(pageOf(state)) ? linkNotice(identity, all, started) : result;
    const response = back(result === 'linked' ? await told(transaction.user_id, notice, (await currentUser(request, env))?.hash) : result, done);
    return result === 'linked' && !known && identity.method === 'passkey' ? withCode(request, env, transaction.user_id, response, { started, lang }, log) : response;
  }

  if (verify || transaction.intent === 'passkey') {
    const user = await currentUser(request, env);
    if (!user || user.id !== transaction.user_id) return back('expired', done);
    if (known?.user_id !== user.id) {
      if (!known) await dropStranger(env, identity, log, transaction.intent === 'add' && identity.method === 'passkey' ? started : 0);
      return back('mismatch', done);
    }
    // パスキーを作るページへ進むか。Auth0 の画面で、もう作ってきた人は、そこで終わり（パスワードで入った人には、Auth0 も作る画面を出す）
    const adding = transaction.intent === 'passkey' && adds(env), own = await askedKeys(env, identity, log);
    const made = adding && !!own?.list.some(({ created }) => created >= started);
    // 認証アプリを登録した人が、コードを入れずに、パスキー以外（分からないときも）で確かめた
    const uncoded = adding && identity.via !== 'passkey' && transaction.method !== CODED && await askCode(env, user.id);
    // パスキーを作ったかどうかは、Auth0 からは伝わらない。メールのコードが有効なときは、新しく作ったパスキーもコード確認が終わるまで確かめたことにしない（直前に認証アプリで確認済みの人は除く）
    if (transaction.intent === 'passkey' && (!adding || made)) {
      const doneResult = made ? 'passkey-added' : 'passkey-done';
      if (identity.method === 'passkey') {
        await tellNew(user.id, own?.list);
        if (!await refused(env, user.id, identity, started, log, own)) {
          const unsure = own !== undefined && await unsureKeys(env, user.id, own);
          const totp = asksCode(env) && await hasTotp(env, user.id);
          if ((unsure || uncoded) && transaction.method !== CODED) {
            const page = markOf(state)[1] || '', key = await sha256(state);
            const entry = { page, started, at: Date.now(), method: identity.method, ...lang && { lang }, sub: identity.sub, via: identity.via, until: started + CODE_UNTIL.web, verify: unsure && own ? 'passkey' : 'unknown', result: doneResult };
            if (own) entry.keys = keysIn(own.list, entry, await trustedKeys(env, user.id, own.list));
            await holdCode(env, browser, key, user.id, { ...entry, ...totp && { totp } });
            const notice = totp ? 'app' : await mailSignIn(request, env, key, log); log('code_asked', notice);
            return toCode(env, notice, page, browser, false, lang);
          }
          await trustKeys(env, user.id, { sub: identity.sub, started }, log);
        }
      }
      return withCode(request, env, user.id, back(await told(user.id, doneResult, user.hash), done), { started, lang }, log);
    }
    // 本人確認の途中で作ったか使ったパスキーは、知らせるだけで、確かめたことにしない（下でコードを入れたときは別）
    if (transaction.intent !== 'delete') await tellNew(user.id, own?.list);
    // リカバリーコードで入ったばかりの画面では、失くしたパスキーを外すときだけ、パスワードでも確かめられる。過ぎていても、コードがあれば入り直せるので、そう伝える
    const removing = transaction.intent === 'passkey-remove';
    if (await refused(env, user.id, identity, started, log, own) && !(removing && await rescuedHere(env, user))) return back(removing && await recoveryLeft(env, user.id) ? 'use-code' : adding && await rescuedHere(env, user) ? 'remove-first' : 'password-off', done);
    // 足す権限の付いたトークンが無い（Auth0 で許可が外れている）
    if (adding && !(identity.token && identity.mayAdd)) { log('passkey_add_refused', identity.token ? 'scope' : 'token'); return back('passkey-unavailable', done); }
    if (!['add', 'passkey'].includes(transaction.intent)) {
      const unlinking = transaction.intent === 'unlink', email = transaction.intent === 'email', open = transaction.intent === 'password-open', totp = ['totp-add', 'codes'].includes(transaction.intent);
      const { results, target: chosen, proof } = await removal(env, user, unlinking ? transaction.method : 'passkey', identity);
      // 削除と認証アプリとリカバリーコードは、どの方法のものでもないので、いちばん前からある方法と比べる
      const target = totp || transaction.intent === 'delete' ? results.reduce((first, row) => row.created_at < first.created_at ? row : first) : chosen;
      if (!target) return back(unlinking ? 'unlinked' : email || open || totp ? 'failed' : 'passkey-removed', done); // ほかの画面で、もう外れていた
      if (tooNew(target, proof)) return back(email ? 'too-new-email' : open ? 'too-new-password' : totp ? 'too-new-totp' : 'too-new', done);
    }
    const page = markOf(state)[1] || '', key = await sha256(state), proven = { issuer: identity.issuer, sub: identity.sub, name: identity.name, ...adding && { token: await seal(env, user.id, identity.token, 'token'), started, ...lang && { lang }, ...start.display && { display: start.display } } };
    // パスワードを知った他人は、tk.st に戻らずに自分のパスキーを作れるので、開いたままの画面でも本人確認を通れてしまう。確かめていないパスキーが1つでもあれば（聞けないときも）、サインインと同じコードを聞く。
    // どのパスキーを使ったかは分からないので、確かめたものを使った本人にも聞く。認証アプリのコードは、覚えたブラウザでも聞く（開いたままの画面が、そのブラウザ）
    // パスキーを足すときは、足したものを確かめたことにするので、パスワードで確かめた人にもメール／認証アプリのコードを聞く。
    // また認証アプリを登録済みの人は、Google 等のワンクリックやパスワードでの本人確認でも、確認済みパスキー以外は認証アプリのコードを聞く（覚えたブラウザでも聞く）。
    const totp = asksCode(env) && await hasTotp(env, user.id);
    const unsure = transaction.method !== CODED && own !== undefined && (adding || identity.via !== 'password') && await unsureKeys(env, user.id, own);
    const needMail = adding && !totp && asksCode(env) && transaction.method !== CODED && identity.via !== 'passkey';
    const needTotp = totp && transaction.method !== CODED && (identity.via !== 'passkey' || unsure);
    if (unsure || uncoded || needMail || needTotp) {
      const verifyKind = unsure ? (own ? 'unsure' : 'unknown') : uncoded || needMail ? 'passkey' : 'totp';
      const entry = { page, started, at: Date.now(), method: identity.method, ...lang && { lang }, ...identity.method === 'passkey' && { sub: identity.sub, via: identity.via }, until: started + CODE_UNTIL.web, verify: verifyKind, proven };
      if (own && (adding || identity.via !== 'password')) entry.keys = keysIn(own.list, entry, await trustedKeys(env, user.id, own.list));
      await holdCode(env, browser, key, user.id, { ...entry, ...totp && { totp } });
      const notice = totp ? 'app' : await mailSignIn(request, env, key, log); log('code_asked', notice);
      return toCode(env, notice, page, browser, false, lang);
    }
    return finishVerify(request, env, key, browser, page, transaction, proven);
  }

  const userId = known?.user_id ?? await createUser(request, env, identity);
  if (!userId) return back('limited', done);
  if (!known) await firstPassword(env, userId, identity, log);
  note(request, { user: userId });
  const user = await env.DB.prepare('SELECT status, name FROM users WHERE id = ?1').bind(userId).first();
  if (user?.status === 'deleting') {
    // 前の削除が Auth0 側で残っていた。ここでもう一度進める
    return back(await finishDeletion(env, userId, log) ? 'delete-finished' : 'deleting', done);
  }
  if (user?.status === 'removing') { // 本人のアカウントは、残した方法のほうにある
    await finishDeletion(env, userId, log);
    return back('method-removed', done);
  }
  if (user?.status !== 'active') return back('blocked', done);
  // パスワードとパスキーの人だけ、作ってあるパスキーを先に聞いておく（下の3か所で使う）
  const own = await askedKeys(env, identity, log);
  // 断る前に。他人がパスワードで入って作ったパスキーのことがある。作ったばかりのアカウントのものは、知らせずに覚えるだけ
  await tellKeys(env, userId, identity.sub, own?.list, log, ctx, known ? started : Infinity);
  // パスキーがある人は、パスワードだけでは入れない。リカバリーコードを作ってある人には、それを聞く（パスキーを失くした本人が、メールでパスワードを決め直して戻れるように）
  const off = !!known && await refused(env, userId, identity, started, log, own), rescue = off && await recoveryLeft(env, userId) > 0;
  if (off && !rescue) return back('password-off', done);
  // リカバリーコードを聞く人の、前からのサインインは、コードが合うまで終わらせない（メールだけを開けた他人に、本人をサインアウトさせない）
  if (known && identity.via === 'password' && !rescue) await dropBeforeReset(env, userId, identity.sub, log, ctx);
  // 名前の出どころだった方法を外すと空になる。次に入った方法の名前を使う
  if (!user.name && identity.name) await env.DB.prepare("UPDATE users SET name = ?1 WHERE id = ?2 AND name = '' AND status = 'active'").bind(identity.name, userId).run();
  const [, page = '', challenge = ''] = markOf(state), key = await sha256(state), entry = { page, challenge, result: known ? 'signed-in' : 'created', told: !!identity.via, started, at: Date.now(), method: identity.method, ...lang && { lang }, ...identity.method === 'passkey' && { sub: identity.sub, via: identity.via } };
  if (own) entry.keys = keysIn(own.list, entry, await trustedKeys(env, userId, own.list)); // コードを待つ間に他人が作ったものを混ぜないように、いま決めておく
  // 登録したばかりの人は、いまメールのコードを入れて登録したところなので聞かない。何で入ったか分からない（Action が外れている）ときは、聞くほうにする
  // パスワードを知った他人は、Auth0 の画面で、コードを聞かれる前に自分のパスキーを作れる。確かめていないパスキーが1つでもあれば（聞けないときも）、パスキーで入った人にも聞く
  // メールのコードは、前に入ったブラウザでも毎回聞く。認証アプリのコードは、初めてのブラウザのときだけ聞く（2026-12-28 の本人の決定。設計書「2つのコードの聞き方」）
  // Google などで入る人には、認証アプリを登録したときだけ聞く（2026-12-28 の本人の希望）。登録していない人にメールで送っても、その Google のアドレスに届くことが多く、LINE にはアドレスが無いことがある
  // ブラウザでは、1時間の終わり近くに戻った人にも、コード1つ分（10分）は残す
  const until = Math.min(limit, page === 'app' ? started + CODE_UNTIL.app : Math.max(started + CODE_UNTIL.web, Date.now() + MAIL_CODE));
  // 「パスキーで続ける」から、またパスワードで入ってきた人の、前の分は残さない（toPasskey は、同じブラウザの印を使い続ける）
  const wait = extra => holdCode(env, browser, key, userId, { ...entry, until, ...extra });
  if (rescue) { await wait({ rescue, ten: await hasTotp(env, userId) }); log('code_asked', 'rescue'); return toCode(env, 'rescue', page, browser, false, lang); }
  const app = known && asksCode(env) && await hasTotp(env, userId), totp = !known || !asksCode(env) || app && await knownBrowser(request, env, userId) ? null : app; // null は、聞かない人
  if (totp !== null && (identity.method === 'passkey' ? identity.via !== 'passkey' || await unsureKeys(env, userId, own) : totp)) {
    await wait(totp && { totp });
    // 認証アプリを登録した人には、メールは送らない。メールだけで入れると、登録した意味が無くなる
    if (totp) { log('code_asked', 'app'); return toCode(env, 'app', page, browser, false, lang); }
    const notice = await mailSignIn(request, env, key, log); log('code_asked', notice);
    return toCode(env, notice, page, browser, false, lang);
  }
  const entered = await enter(request, env, userId, key, entry, log, own);
  if (!entered) return back('expired', done);
  await later(ctx, claimQuietly(env, userId, log)); // 待っている投げ銭があれば、実績を付ける。サインインは待たせない
  return entry.sub ? withCode(request, env, userId, entered, { started, limit, lang, own, via: identity.via }, log) : entered;
}

// コードを待つ印（used = 5）を付ける。同じブラウザの、前に待っていた分は残さない
const holdCode = async (env, browser, key, userId, entry) => env.DB.batch([
  env.DB.prepare('DELETE FROM login_transactions WHERE browser_hash = ?1 AND used = 5').bind(await sha256(browser)),
  env.DB.prepare('UPDATE login_transactions SET used = 5, user_id = ?1, verifier = ?2, expires_at = ?3 WHERE state_hash = ?4')
    .bind(userId, JSON.stringify({ ...entry, mail: null, tries: 0 }), Math.min(entry.until, Date.now() + MAIL_CODE), key)]);
// 本人確認を済ませる。確かめた印（used = 2）を、このブラウザの1回分だけ5分残す。消すのは、本人が最後の確認を押したとき。どの方法で確かめたか（proven）は、要らなくなった verifier に置き換えて残す
async function finishVerify(request, env, key, browser, page, { intent, method }, proven) {
  const { display, ...stored } = proven;
  if (intent === 'passkey') stored.until = Date.now() + TRANSACTION; // 選び直して延ばせるのは、ここまで
  await env.DB.prepare('UPDATE login_transactions SET used = 2, expires_at = ?1, verifier = ?3 WHERE state_hash = ?2').bind(Date.now() + CONFIRM, key, JSON.stringify(stored)).run();
  if (intent === 'passkey') {
    note(request, { result: 'passkey-choose' });
    const next = new URL('/', env.PASSKEY_ORIGIN), safe = cleanDisplay(display);
    if (page === 'panel') next.searchParams.set('panel', '1');
    if (stored.lang === 'ja' || stored.lang === 'en') next.searchParams.set('l', stored.lang);
    if (safe?.theme) next.searchParams.set('t', safe.theme);
    if (safe?.accent) next.searchParams.set('a', safe.accent);
    return new Response(null, { status: 303, headers: { ...HEADERS, Location: next.toString(), 'Set-Cookie': cookie(BROWSER, browser, CONFIRM / 1000) } });
  }
  return backToPage(env, '.' + page, 'confirm-' + intent + (['unlink', 'add'].includes(intent) ? '-' + method : ''), [cookie(BROWSER, browser, CONFIRM / 1000)]);
}

// サインインを済ませる。key は、途中の記録（login_transactions）の鍵。待つ間に、本人が認証アプリを登録して、途中のサインインを止めていたら null
async function enter(request, env, userId, key, { page, challenge, result, told, lang, rescue, ...entry }, log, own) {
  if (entry.sub) await trustKeys(env, userId, entry, log);
  const done = [cookie(BROWSER, '', 0), ...dropKnown(request)], known = await rememberBrowser(request, env, userId, log, key, !!entry.totp || !!rescue && await hasTotp(env, userId)), back = '.' + page;
  if (page === 'app') {
    // このブラウザはサインインさせず、アプリへの合図（2分・1回）だけを渡す。元の verifier はもう要らないので、アプリの challenge に置き換える
    const code = randomToken();
    const kept = await env.DB.prepare('UPDATE login_transactions SET used = 3, state_hash = ?1, user_id = ?2, verifier = ?3, expires_at = ?4, method = ?6, intent = ?7 WHERE state_hash = ?5 RETURNING 1')
      .bind(await sha256(code), userId, challenge, Date.now() + APP_CODE, key, entry.method, told && !rescue ? 'login:told' : 'login').first();
    return kept && backToPage(env, back, result, [...done, ...known], code);
  }
  const opened = await openSession(request, env, userId, entry.method, key);
  if (!opened) return null;
  // リカバリーコードで入った人。失くしたパスキーを外せるように印を付け、画面で、次にすることを伝える。付けられなくても、サインインは止めない
  if (rescue) await markRescue(env, userId, opened.hash).catch(error => log('rescue_unmarked', String(error?.message).slice(0, 80)));
  if (rescue) return backToPage(env, back, result + '-rescued', [...done, ...known, cookie(SESSION, opened.value, SESSION_MAX / 1000)]);
  // パスワードで入った直後に、Auth0 の画面でパスキーを作ったときや、前からパスキーがある人が初めて来たとき
  const shut = told && await shutsNow(env, userId, opened.hash, log, undefined, own);
  // 閉じたときは、ほかのサインインと一緒に、覚えたブラウザも消えている。いまコードを確かめたか、前から覚えているこのブラウザは、覚え直す
  return backToPage(env, back, shut ? result + '-shut' : result, [...done, ...shut && known.length ? await rememberBrowser(request, env, userId, log, null, true) : known, cookie(SESSION, opened.value, SESSION_MAX / 1000)]);
}

// 認証アプリのコード（かリカバリーコード）を入れたことのあるブラウザ。ブラウザにはランダムな値の Cookie だけを持たせ、その hash を sync_items に1行ずつ置く（app = 'app-browser'）。
// サインアウトしても覚えておく。すべての端末のサインアウト、ほかの端末のサインアウト、認証アプリの登録し直しと取り外し、新しいパスワード、アカウントの削除で忘れる
const knownBrowser = async (request, env, userId) => {
  const token = readCookie(request, KNOWN);
  return !!token && !!await env.DB.prepare("SELECT 1 FROM sync_items WHERE user_id = ?1 AND app = 'app-browser' AND id = ?2 AND updated_at > ?3").bind(userId, await sha256(token), Date.now() - KNOWN_FOR).first();
};
// proven は、いまコードを入れたところ。そうでなければ、もう覚えているブラウザの日付だけを新しくする。覚えられなくても、サインインは止めない（次に、もう一度聞くだけ）
async function rememberBrowser(request, env, userId, log, key, proven) {
  if (!asksCode(env)) return [];
  const old = readCookie(request, KNOWN);
  if (!old && !proven) return [];
  const token = old || randomToken(), alive = 'EXISTS (SELECT 1 FROM users WHERE id = ?1 AND status = \'active\') AND (?4 IS NULL OR EXISTS (SELECT 1 FROM login_transactions WHERE state_hash = ?4))';
  try {
    const row = await env.DB.prepare(proven
      ? `INSERT INTO sync_items (user_id, app, id, rev, body, size, updated_at)
         SELECT ?1, 'app-browser', ?2, 1 + COALESCE((SELECT MAX(rev) FROM sync_items WHERE user_id = ?1 AND app = 'app-browser'), 0), '1', 1, ?3 WHERE ${alive}
         ON CONFLICT (user_id, app, id) DO UPDATE SET updated_at = excluded.updated_at RETURNING 1`
      : `UPDATE sync_items SET updated_at = ?3 WHERE user_id = ?1 AND app = 'app-browser' AND id = ?2 AND updated_at > ?3 - ${KNOWN_FOR} AND ${alive} RETURNING 1`
    ).bind(userId, await sha256(token), Date.now(), key).first();
    return row ? [cookie(KNOWN, token, KNOWN_FOR / 1000)] : []; // 同じブラウザを使うほかの人の分があるので、無くても Cookie は消さない
  } catch (error) { log('browser_unknown', String(error?.message).slice(0, 80)); return []; }
}
const forgetBrowsers = (env, userId, but = '') => env.DB.prepare("DELETE FROM sync_items WHERE user_id = ?1 AND app = 'app-browser' AND id != ?2").bind(userId, but);
// 2026-12-28 まで、どの方法で入ったブラウザも見分けていた Cookie。もう読まないので、残っていれば消す（180日で切れるので、2027年7月を過ぎたら、この行と、毎日の片付けの app = 'browser' は要らない）
const dropKnown = request => readCookie(request, OLD_KNOWN) ? [cookie(OLD_KNOWN, '', 0)] : [];

// 確かめたパスキー（sync_items の app = 'passkey-ok'、id はパスキーの ID。body は、足したときにセキュリティキーだと分かれば 'key'、ほかは '1'）。サインインを最後まで済ませた人が、その途中で作ったか、使ったものだけ。
// パスワードを知った他人が、コードを入れずに作ったパスキーは、いつまでも確かめたことにならない（本人は「アカウントの管理」で外せる）
async function trustedKeys(env, userId, list) {
  if (!asksCode(env) || !list.length) return list;
  const { results } = await env.DB.prepare("SELECT id FROM sync_items WHERE user_id = ?1 AND app = 'passkey-ok'").bind(userId).all();
  return list.filter(({ id, created }) => created && created < askedFrom(env) || results.some(row => row.id === id));
}
// 作ってあるパスキーの一覧。undefined は聞かない人（ほかの方法で入ったか、この仕組みを動かしていない）、null は聞けなかったとき
const askedKeys = async (env, identity, log) => identity.method === 'passkey' && asksCode(env) ? management(env, { wait: 5000 }).then(call => passkeysOf(env, identity.sub, call)).catch(error => { log('passkey_unknown', String(error?.message).slice(0, 80)); return null; }) : undefined;
// 確かめていないパスキーが残っているか。一覧を聞けなかったときも、残っているとみなす
const unsureKeys = async (env, userId, own) => !own || (await trustedKeys(env, userId, own.list)).length < own.list.length;
const trustedOf = async (env, userId, sub, found) => { found ||= await passkeysOf(env, sub); return { ...found, all: found.list, list: await trustedKeys(env, userId, found.list) }; };
// started から at までの間に作ったものと、パスキーで入ったのなら、その間に使ったもの。2つあれば、どちらが本人のものか分からないので、確かめたことにしない。
// 作ったものは、だれが作ったかまでは分からない。確かめていないものがほかに残っているとき（他人が何度も試しているかもしれない）も、確かめたことにしない
function keysIn(list, { started, at, via }, sure) {
  const only = name => { const rows = list.filter(row => row[name] >= started && row[name] <= at + 5000); return rows.length === 1 ? [rows[0].id] : []; };
  return [...new Set([...only('created').filter(id => list.every(row => row.id === id || sure.includes(row))), ...via === 'passkey' ? only('used') : []])];
}
// 聞いたパスキーの一覧を返す（聞かなかったか、聞けなければ undefined）。sure が false なら、一覧を聞くだけで、どれも確かめたことにしない
async function trustKeys(env, userId, { sub, started, at = Date.now(), via, keys, body = '1', sure = true }, log) {
  if (!asksCode(env)) return;
  try {
    let all;
    if (!keys) { const found = await trustedOf(env, userId, sub); all = found.all; keys = sure ? keysIn(all, { started, at, via }, found.list) : []; }
    for (const id of keys) await env.DB.prepare(
      `INSERT INTO sync_items (user_id, app, id, rev, body, size, updated_at)
       SELECT id, 'passkey-ok', ?2, 1 + COALESCE((SELECT MAX(rev) FROM sync_items WHERE user_id = ?1 AND app = 'passkey-ok'), 0), ?4, length(?4), ?3 FROM users WHERE id = ?1 AND status = 'active'
       ON CONFLICT (user_id, app, id) DO NOTHING`
    ).bind(userId, id, Date.now(), body).run();
    return all;
  } catch (error) { log('passkey_unknown', String(error?.message).slice(0, 80)); } // 覚えられなければ、次に入るときに、もう一度コードを聞くだけ
}

// パスワードは合った人（と、未確認のパスキーが残っている人の本人確認）。login_transactions の used = 5 で待ち、メールのコードが合うまで先へ進ませない。
// パスワードは、よそから漏れたものや使い回しでも合ってしまう。メールも開けることを、ここで確かめる。送れないときも通さない（ほかの方法では入れる）
// 剰余の偏りを避けて 000000〜999999 を一様に選ぶ
const SIX_LIMIT = 0x1_0000_0000 - (0x1_0000_0000 % 1_000_000);
function sixDigits() {
  const buf = new Uint32Array(1);
  for (;;) {
    const value = crypto.getRandomValues(buf)[0];
    if (value < SIX_LIMIT) return String(value % 1_000_000).padStart(6, '0');
  }
}
const toCode = (env, notice, page, browser, recovery, lang = '') => {
  const headers = new Headers({ ...HEADERS, Location: `${env.PUBLIC_ORIGIN}${CODE_PATH}?s=${notice}${page ? '&p=' + page : ''}${recovery ? '&r=1' : ''}${lang ? '&l=' + lang : ''}` });
  if (browser) headers.append('Set-Cookie', cookie(BROWSER, browser, MAIL_CODE / 1000));
  return new Response(null, { status: 303, headers });
};
// 戻る先の印と言語。URL から来るので、知っているものだけを通す
const pageIn = request => { const page = new URL(request.url).searchParams.get('p'); return page === 'app' || Object.hasOwn(PAGES, String(page)) ? page : ''; };
const langIn = request => { const lang = new URL(request.url).searchParams.get('l'); return lang === 'ja' || lang === 'en' ? lang : ''; };
const signInHash = (env, key, code) => hmac(env.IP_SALT, `signin:${key}:${code}`);
const WAITING = 'browser_hash = ?1 AND used = 5 AND expires_at > ?2';
const waitingKeys = async request => { const browser = readCookie(request, BROWSER); return [browser ? await sha256(browser) : '', Date.now()]; };
// 送れるのは1日に、1人が同じ回線で入れないまま5通、どの回線からでも合わせて10通、同じ回線から20通、作って7日たたないアカウントを合わせて20通、全員で50通まで（メール変更・再設定との共通枠は60通）。
// 5通のほうは、入れたら数え直す。回線ごとに分けるのは、パスワードを知った他人が使い切っても、本人がほかの回線から入れるように。新しいパスワードを決めると、その人の分は全部数え直す（freshCodes）。
// Resend の無料プランは1日100通で、Auth0 の登録・再設定やほかの Worker も同じ枠を使うため、accounts 全体の受付上限を80通（共通60＋知らせ15＋停止通知5）に抑える
const CODE_DAILY = { person: 5, day: 10, line: 20, young: 20, all: 50 };
// コードを送り、画面に出す知らせの名前を返す
async function mailSignIn(request, env, key, log) {
  const before = await env.DB.prepare('SELECT t.user_id, t.verifier, t.expires_at, u.created_at FROM login_transactions t JOIN users u ON u.id = t.user_id WHERE t.state_hash = ?1 AND t.used = 5').bind(key).first();
  if (!before) return 'failed';
  const id = before.user_id, day = utcDay(), count = counter(env, day);
  // はっきり断られた分は数えないので、試す回数にも別の上限を置く
  const line = async kind => `${await ipKey(env, request, kind)}:${id}`;
  if (!await count(await line('code-try'), 30) || !await count('code-tries:' + id, 100)) { log('code_limit', 'code-try'); return 'many'; }
  const { sub, until, via, verify } = JSON.parse(before.verifier);
  if (until - Date.now() < 3 * 60_000) return 'late'; // 送っても、入れる時間が無い
  const used = [[await line('code'), CODE_DAILY.person], ['code-day:' + id, CODE_DAILY.day], [await ipKey(env, request, 'code-line'), CODE_DAILY.line],
    ...Date.now() - before.created_at < 7 * DAY ? [['code-young', CODE_DAILY.young]] : [], ['code-all', CODE_DAILY.all]];
  let email = '';
  try { email = await emailOf(await management(env), [sub]); } catch (error) { log('email_unknown', String(error?.message).slice(0, 80)); }
  if (!email) return 'unsent';
  const quota = await takeQuota(env, used, day, { shared: true });
  if (!quota.ok) { if (quota.at) log('code_limit', quota.name.split(':')[0]); return quota.at < 2 && via === 'password' ? 'own' : 'many'; } // own は、この人の分だけを使い切り、パスワードを決め直せば戻るとき
  // 送る前に置く。前のコードは、ここで使えなくなる
  const code = sixDigits(), hash = await signInHash(env, key, code), expires = Math.min(until, Date.now() + MAIL_CODE);
  let updated;
  try {
    updated = await env.DB.prepare("UPDATE login_transactions SET expires_at = ?2, verifier = json_set(verifier, '$.mail', ?3, '$.tries', 0) WHERE state_hash = ?1 AND used = 5 RETURNING 1").bind(key, expires, hash).first();
  } catch (error) {
    await quota.forget().catch(() => {});
    throw error;
  }
  if (!updated) { await quota.forget(); return 'failed'; }
  try { await (verify ? sendVerifyCode : sendSignInCode)(env, email, code, { minutes: Math.floor((expires - Date.now() + 1000) / 60_000), password: via === 'password' }); return 'sent'; }
  catch (error) {
    log('mail_failed', String(error?.message).slice(0, 80));
    if (!/^mail_\d+$/.test(error?.message)) return 'unsure'; // 返事だけが届かず、メールは届いていることがある
    // はっきり断られたら、送る前に戻す（前のコード、試した回数、期限も）。戻しの更新が失敗しても予約枠は必ず戻す
    try {
      await env.DB.prepare("UPDATE login_transactions SET verifier = ?2, expires_at = ?3 WHERE state_hash = ?1 AND used = 5 AND json_extract(verifier, '$.mail') = ?4").bind(key, before.verifier, before.expires_at, hash).run();
    } finally {
      await quota.forget().catch(() => {});
    }
    return 'unsent';
  }
}
const inJapanese = request => /^ja\b/i.test(request.headers.get('Accept-Language') || '');
async function codeView(request, env) {
  const queryPage = pageIn(request), query = new URL(request.url).searchParams, queryLang = langIn(request);
  const waiting = await env.DB.prepare(`SELECT intent, expires_at, json_extract(verifier, '$.page') AS page, json_extract(verifier, '$.mail') AS mail, json_extract(verifier, '$.tries') AS tries, json_extract(verifier, '$.totp') AS totp, json_extract(verifier, '$.rescue') AS rescue, json_extract(verifier, '$.ten') AS ten, json_extract(verifier, '$.lang') AS lang, json_extract(verifier, '$.verify') AS verify FROM login_transactions WHERE ${WAITING}`).bind(...await waitingKeys(request)).first();
  const page = waiting?.page === 'app' || Object.hasOwn(PAGES, String(waiting?.page)) ? waiting.page : queryPage;
  const lang = waiting?.lang === 'ja' || waiting?.lang === 'en' ? waiting.lang : queryLang;
  const params = new URLSearchParams();
  if (page) params.set('p', page);
  if (lang) params.set('l', lang);
  const qs = params.toString();
  return codePage(HEADERS, { ja: lang ? lang === 'ja' : inJapanese(request), path: CODE_PATH + (qs ? '?' + qs : ''), waiting: !!waiting, coded: !!waiting?.mail && waiting.tries < 5, minutes: waiting && Math.max(1, Math.floor((waiting.expires_at - Date.now() + 30_000) / 60_000)), notice: query.get('s'),
    app: !!(waiting?.totp || waiting?.rescue), rescue: !!waiting?.rescue, ten: !!waiting?.ten, recovery: query.has('r'), auth: issuerOf(env), next: [waiting?.intent === 'passkey' && env.PASSKEY_ORIGIN, page === 'panel' && PANEL].filter(Boolean).join(' '), spent: !!waiting && waiting.tries >= 5,
    // 待っている行が無ければ、何のコードだったか分からない。「アカウントの管理」から始めた人には、どちらでも通る言い方にする
    verify: waiting ? waiting.verify : ['account', 'panel'].includes(page) && 'unknown',
    // やめたら、アプリには取り消したことを伝え、サイトではサインインの画面（本人確認なら「アカウントの管理」）に戻して、ほかの方法を選べるようにする
    back: pageOf('.' + page) + (page === 'app' ? '#account=' + (waiting ? 'denied' : 'expired') : page ? '' : waiting?.verify ? '#account=manage' : '#account=sign-in'), status: waiting ? 200 : 410 });
}
// パスキーがあるのに、パスワードで入ってきた人の「パスキーで続ける」。Auth0 のサインインの画面を開き直す（パスキーの画面だけを直接開く方法は、Auth0 に無い）。
// メールアドレス（login_hint）は渡さない。渡すと Auth0 は、パスキーのボタンがある画面を飛ばして、パスワードの画面を出す
// パスワードで入ってきた分は残し、待つ時間も延ばすので、パスキーが使えずに前の画面へ戻っても、リカバリーコードを入れられる。
// until は、最初に始めたときからの期限。アプリは、始めて15分を過ぎた戻りを受け取らないので、入り直しても延ばさない
async function toPasskey(request, env, key, { page, challenge, until }, browser, lang) {
  if (!allowed(env, 'login') || page === 'app' && !appOpen(env)) return toCode(env, 'failed', page, null, false, lang);
  if (until - Date.now() < 60_000) { await env.DB.prepare('DELETE FROM login_transactions WHERE state_hash = ?1 AND used = 5').bind(key).run(); return toCode(env, 'expired', page, null, false, lang); } // 進んでも、戻るまでに切れる
  if (!await counter(env)(await ipKey(env, request, page === 'app' ? 'app-login' : 'login'), DAILY.login)) return toCode(env, 'limit', page, null, false, lang);
  const { url, browser: kept } = await begin(env, { connection: connectionOf(env, 'passkey'), mark: page && '.' + page + (challenge && '.' + challenge), lang }, { intent: 'login', method: String(until), browser });
  await env.DB.prepare('UPDATE login_transactions SET expires_at = ?2 WHERE state_hash = ?1 AND used = 5').bind(key, Math.min(until, Date.now() + MAIL_CODE)).run();
  return new Response(null, { status: 303, headers: { ...HEADERS, Location: url, 'Set-Cookie': kept } });
}
async function codeAnswer(request, env, log, ctx) {
  requireSameOrigin(request, env);
  const form = await readForm(request, 1000), keys = await waitingKeys(request), queryLang = langIn(request);
  const row = await env.DB.prepare(`SELECT state_hash, user_id, intent, verifier FROM login_transactions WHERE ${WAITING}`).bind(...keys).first();
  if (!row) return toCode(env, 'expired', pageIn(request), null, false, queryLang);
  note(request, { user: row.user_id });
  const key = row.state_hash, { page, totp, rescue, verify, lang: savedLang } = JSON.parse(row.verifier), lang = savedLang === 'ja' || savedLang === 'en' ? savedLang : queryLang, browser = readCookie(request, BROWSER), saved = !!(totp || rescue), recovery = !!rescue || !!totp && form.has('recovery'); // saved は、メールではなく、手元のコードで確かめる人
  // コードを待つ間に公開を止めた場合も、再送やコードの消費より先に止める。削除の本人確認は続けられる。
  if (!allowed(env, row.intent) || page === 'app' && !appOpen(env)) return toCode(env, 'failed', page, null, form.has('recovery'), lang);
  // 本人確認は、始めた人がこのブラウザでサインインしている間だけ
  const actor = verify ? await currentUser(request, env) : null;
  if (verify && actor?.id !== row.user_id) { await env.DB.prepare('DELETE FROM login_transactions WHERE state_hash = ?1 AND used = 5').bind(key).run(); return toCode(env, 'expired', page, null, false, lang); }
  if (rescue && form.has('passkey')) { note(request, { intent: 'passkey' }); return toPasskey(request, env, key, JSON.parse(row.verifier), browser, lang); }
  if (form.has('send')) return saved ? toCode(env, 'app', page, null, recovery, lang) : toCode(env, await mailSignIn(request, env, key, log), page, browser, false, lang);
  // アプリで入ると、パスキーを外すのはブラウザで入り直してからになり、もう1つコードが要る。渡す時間が無いか、認証アプリの10個の最後なら、使わせない
  if (rescue && page === 'app') {
    const { ten, until } = JSON.parse(row.verifier);
    if (!ten && until - Date.now() < 3 * 60_000) return toCode(env, 'late', page, null, false, lang);
    if (ten && await recoveryLeft(env, row.user_id) === 1) return toCode(env, 'lastcode', page, null, recovery, lang);
  }
  // 数えてから比べる（同時に送っても、1つのコードに試せるのは5回まで）
  const tried = await env.DB.prepare(
    `UPDATE login_transactions SET verifier = json_set(verifier, '$.tries', json_extract(verifier, '$.tries') + 1) WHERE ${WAITING} AND state_hash = ?3 AND json_extract(verifier, '$.tries') < 5 RETURNING verifier`
  ).bind(...keys, key).first();
  if (!tried) return toCode(env, 'spent', page, null, false, lang);
  // 待っている間に、本人が認証アプリを登録した。メールのコードだけでは入れない
  if (!saved && await hasTotp(env, row.user_id)) { await env.DB.prepare('DELETE FROM login_transactions WHERE state_hash = ?1').bind(key).run(); return toCode(env, 'expired', page, null, false, lang); }
  const entry = JSON.parse(tried.verifier), { mail, tries } = entry;
  let used = null;
  if (saved) {
    used = await useCode(request, env, row.user_id, form.get(recovery ? 'recovery' : 'code'), recovery ? 'recovery' : 'app', log, rescue && page === 'app');
    if (!used.ok) {
      // 入る方法は合っているのに、コードが続けて違う。本人でなければ、パスワードなどを知られている
      if (tries === 5 || used.why === 'limit') await later(ctx, notify(env, row.user_id, await subsOf(env, row.user_id), verify ? 'tries-verify' : entry.via === 'password' ? 'tries' : entry.sub ? 'tries-passkey' : 'tries-method', log, { limit: 1, method: entry.method }));
      return toCode(env, used.why !== 'wrong' ? used.why : tries < 5 ? recovery ? 'badrecovery' : 'badapp' : 'spent', page, null, recovery, lang);
    }
  } else {
    const code = String(form.get('code')).normalize('NFKC').replace(/\D/g, '');
    if (!mail || code.length !== 6 || !timingSafeEqual(mail, await signInHash(env, key, code))) return toCode(env, tries < 5 ? 'wrong' : 'spent', page, null, false, lang);
  }
  note(request, { intent: !saved ? 'mail' : rescue ? 'rescue' : recovery ? 'recovery' : 'app' }); // 何のコードで通ったか
  // 待っている間に、Auth0 で止められたか消えた。または、パスワードが決め直された（知らせのメールを見た本人など）。前のパスワードで始めた分は、ここで終わらせる。聞けないときは、メールを開けた人か、認証アプリを持っている人なので通す
  if (entry.sub || deletable(env)) try {
    const sub = entry.sub || (await methodsOf(env, row.user_id)).find(one => one.method === entry.method)?.sub, now = sub ? await userState(await management(env), sub) : {};
    if (!now || now.blocked || entry.sub && now.reset > entry.at) {
      await env.DB.prepare('UPDATE login_transactions SET used = 1 WHERE state_hash = ?1 AND used = 5').bind(key).run();
      await used?.undo?.();
      return toCode(env, 'expired', page, null, false, lang);
    }
  } catch (error) { log('reset_unknown', String(error?.message).slice(0, 80)); }
  // 同時に2つ届いても、進むのは1つだけ。待つ間にサインアウトされていたら、もう行が無い
  const mine = await env.DB.prepare('UPDATE login_transactions SET used = 1 WHERE state_hash = ?1 AND used = 5 RETURNING user_id, intent, method').bind(key).first();
  if (!mine) { await used?.undo?.(); return toCode(env, 'expired', page, null, false, lang); }
  let response;
  try {
    if (rescue) await dropBeforeReset(env, mine.user_id, entry.sub, log, ctx);
    // 本人確認では、新しくサインインさせない。コードが合ったので、パスキー確認待ちのときだけ使った／作ったパスキーを確かめたことにする
    if (verify) {
      if (entry.sub && entry.verify !== 'totp') await trustKeys(env, mine.user_id, entry, log);
      if (mine.intent === 'passkey' && !entry.proven) {
        const doneResult = entry.result || 'passkey-done';
        response = actor && actor.id === mine.user_id
          ? backToPage(env, '.' + page, await shutsNow(env, mine.user_id, actor.hash, log) ? doneResult + '-shut' : doneResult, [cookie(BROWSER, '', 0)])
          : null;
      } else {
        response = await finishVerify(request, env, key, readCookie(request, BROWSER), page, mine, entry.proven);
      }
    }
    else if (used?.pending) response = await recoverApp(request, env, mine.user_id, key, entry, used.pending, log);
    else {
      response = await enter(request, env, mine.user_id, key, entry, log);
      if (response) await later(ctx, claimQuietly(env, mine.user_id, log));
    }
  } catch (error) {
    await env.DB.prepare("UPDATE login_transactions SET used = 5, verifier = json_set(verifier, '$.tries', json_extract(verifier, '$.tries') - 1) WHERE state_hash = ?1 AND used = 1").bind(key).run(); // 同じコードで、もう一度試せるように戻す
    await used?.undo?.();
    if (error instanceof HttpError && ['late', 'lastcode'].includes(error.code)) return toCode(env, error.code, page, null, error.code === 'lastcode', lang);
    log('sign_in_failed', String(error?.message).slice(0, 80));
    return toCode(env, 'failed', page, null, recovery, lang);
  }
  if (!response) return toCode(env, 'expired', page, null, false, lang); // 新しいリカバリーコードに替わっているので、使ったコードは戻さない
  const shown = entry.sub && (!verify || mine.intent === 'passkey' && !entry.proven) && !used?.pending ? await withCode(request, env, mine.user_id, response, { started: entry.started, limit: entry.until, lang, via: entry.via, used: rescue }, log) : response;
  if (recovery) {
    const kind = verify ? 'recovery-verify' : !rescue ? 'recovery' : shown.status === 200 ? 'recovery-renewed' : 'recovery-passkey';
    // 通知先を読めなくても、確定した新しいコードは必ず画面へ返す。
    await later(ctx, subsOf(env, mine.user_id).then(subs => notify(env, mine.user_id, subs, kind, log)).catch(() => log('notice_failed', kind)));
  }
  // メールを開けた本人なので、入れないままの数を、どの回線の分も戻す（mailSignIn の上限）。合わせて10通のほうは戻さない。戻せなくても、サインインは止めない
  if (!saved) try { await env.DB.prepare("UPDATE counters SET count = 0 WHERE key LIKE 'code:%:' || ?1 AND day = ?2").bind(mine.user_id, utcDay()).run(); }
  catch (error) { log('count_failed', String(error?.message).slice(0, 80)); }
  return shown;
}

// 認証アプリ（TOTP）とリカバリーコード。登録するかは本人が選び、登録した人には、メールのコードを聞くところと、Google などで入るところで、こちらを聞く。
// sync_items の app = 'totp' に置く。id = 'key' は、暗号にした鍵と、最後に受け付けたコードの番号（step）。id = 'code:…' は、まだ使っていないリカバリーコードの hash（1行に1つ）。
// リカバリーコードは、パスキーを使えないときにも使う。認証アプリが無くても、パスキーがあれば作れるので、'key' の行が無いことがある（makeCodes）
const hasTotp = async (env, userId) => !!await env.DB.prepare("SELECT 1 FROM sync_items WHERE user_id = ?1 AND app = 'totp' AND id = 'key'").bind(userId).first();
const recoveryHash = (env, userId, code) => hmac(env.IP_SALT, `recovery:${userId}:${code}`);
const later = async (ctx, work) => ctx ? ctx.waitUntil(work) : work;

// Android では失くした鍵を外すために、ブラウザでもう一度コードが要る。
// 代わりのコードを見せる応答まで先に用意し、合図の発行と旧コードの入れ替えを同じ取引で行う。
// 認証アプリと共用のときも、ほかの端末と同時に最後の1つを使い切らないよう、この取引で残数を見る。
async function recoverApp(request, env, userId, key, entry, pending, log) {
  const { ten, challenge, method, result, lang } = entry;
  const signal = randomToken(), hash = await sha256(signal);
  const [code] = ten ? [] : newRecoveryCodes(1);
  const next = code && 'code:' + await recoveryHash(env, userId, cleanCode(code));
  const now = Date.now(), until = ten ? now + APP_CODE : Math.min(now + SAVING, entry.until, entry.started + CODE_UNTIL.app);
  if (!ten && until - now < 3 * 60_000) throw new HttpError(409, 'late');
  const back = backToPage(env, '.app', result, [], signal);
  const response = ten ? back : savePage(HEADERS, { ja: lang ? lang === 'ja' : inJapanese(request), code, next: back.headers.get('Location'), used: true, left: until - now });
  for (const line of [cookie(BROWSER, '', 0), ...dropKnown(request)]) response.headers.append('Set-Cookie', line);
  const issued = 'EXISTS (SELECT 1 FROM login_transactions WHERE user_id = ?1 AND state_hash = ?2 AND used = 3)';
  const [grant, changed] = await env.DB.batch([
    env.DB.prepare(`UPDATE login_transactions SET used = 3, state_hash = ?2, verifier = ?3, expires_at = ?4, method = ?5, nonce = ?6
      WHERE user_id = ?1 AND state_hash = ?7 AND used = 1 AND expires_at > ?8
        AND EXISTS (SELECT 1 FROM users WHERE id = ?1 AND status = 'active')
        AND EXISTS (SELECT 1 FROM sync_items WHERE user_id = ?1 AND app = 'totp' AND id = ?9)
        AND EXISTS (SELECT 1 FROM sync_items WHERE user_id = ?1 AND app = 'totp' AND id = 'key') = ?10
        AND (?10 = 0 OR EXISTS (SELECT 1 FROM sync_items WHERE user_id = ?1 AND app = 'totp' AND id NOT IN ('key', ?9))) RETURNING 1`)
      .bind(userId, hash, challenge, until, method, 'issued:' + now, key, now, pending, ten ? 1 : 0),
    ten ? env.DB.prepare(`DELETE FROM sync_items WHERE user_id = ?1 AND app = 'totp' AND id = ?3 AND ${issued} RETURNING 1`).bind(userId, hash, pending)
      : env.DB.prepare(`UPDATE sync_items SET id = ?4, body = '1', updated_at = ?5 WHERE user_id = ?1 AND app = 'totp' AND id = ?3 AND ${issued} RETURNING 1`).bind(userId, hash, pending, next, now),
    ...ten ? [env.DB.prepare(`UPDATE sync_items SET body = '1' WHERE user_id = ?1 AND app = 'totp' AND id != 'key' AND body != '1' AND ${issued}`).bind(userId, hash)] : [],
  ]);
  if (!grant.results.length) {
    if (ten && await recoveryLeft(env, userId) === 1) throw new HttpError(409, 'lastcode');
    return null;
  }
  if (!changed.results.length) return null;
  await trustKeys(env, userId, entry, log);
  if (ten) {
    for (const line of await rememberBrowser(request, env, userId, log, hash, true)) response.headers.append('Set-Cookie', line);
  } else note(request, { result: 'code-renewed:' + result });
  return response;
}
// 1日に試せるのは、認証アプリのコードが1人30回まで（1回に合うのは100万通りのうち3つ）。リカバリーコードは、同じ回線から20回まで（1つの回線だけで、アカウント全体の100回に1日では届かないように）。
// 1人の1日の合計で止めると、パスワードを知った他人が使い切って、本人を締め出せる。アカウント全体では、連続100回まで（missed）
const TOTP_DAILY = { app: 30, recovery: 20 };
// コードを1回分使う。合えば ok と、使わなかったことに戻す undo を返す。kind は、受け付ける種類（無ければ、どちらでも）
async function useCode(request, env, userId, text, kind, log, defer = false) {
  const code = cleanCode(text), recovery = RECOVERY.test(code), wrong = { ok: false, why: 'wrong' };
  if (kind === 'app' && recovery || kind === 'recovery' && !recovery || !recovery && !/^\d{6}$/.test(code)) return wrong;
  if (!await counter(env)(recovery ? `${await ipKey(env, request, 'totp-recovery')}:${userId}` : `totp-app:${userId}`, TOTP_DAILY[recovery ? 'recovery' : 'app'])) { log('code_limit', 'totp'); return { ok: false, why: 'limit', recovery }; }
  if (recovery) {
    // Android の復旧だけは、合図を渡すときに同じ行をもう一度照合して消費する（recoverApp）。
    const id = 'code:' + await recoveryHash(env, userId, code);
    const row = await env.DB.prepare(defer
      ? "SELECT 1 FROM sync_items WHERE user_id = ?1 AND app = 'totp' AND id = ?2"
      : "DELETE FROM sync_items WHERE user_id = ?1 AND app = 'totp' AND id = ?2 RETURNING rev, updated_at").bind(userId, id).first();
    if (!row) return await missed(env, userId, log) ? { ok: false, why: 'blocked' } : wrong;
    if (defer) return { ok: true, pending: id };
    await env.DB.prepare("UPDATE sync_items SET body = '1' WHERE user_id = ?1 AND app = 'totp' AND id != 'key' AND body != '1'").bind(userId).run(); // 合ったら、数え直す
    return { ok: true, recovery, undo: () => putRow(env, userId, id, row.rev, '1', row.updated_at).run() };
  }
  const row = await env.DB.prepare("SELECT body FROM sync_items WHERE user_id = ?1 AND app = 'totp' AND id = 'key'").bind(userId).first();
  if (!row) return wrong;
  let step;
  try { step = await matchStep(await unseal(env, userId, JSON.parse(row.body).key), code); }
  catch (error) { log('totp_key', String(error?.message).slice(0, 80)); return wrong; } // TOTP_KEY が無いか、変わっている。リカバリーコードでは入れる
  if (step === null) return wrong;
  // 同じコードは、1回しか受け付けない（RFC 6238 の 5.2）。読んだときの番号のまま、新しい番号に進められた1回だけが通る
  const { key: sealed, step: last } = JSON.parse(row.body);
  if (step <= last) return wrong;
  const mine = await env.DB.prepare("UPDATE sync_items SET body = json_set(body, '$.step', ?2) WHERE user_id = ?1 AND app = 'totp' AND id = 'key' AND json_extract(body, '$.key') = ?3 AND json_extract(body, '$.step') = ?4 RETURNING 1").bind(userId, step, sealed, last).first();
  // 使わなかったことに戻すのは、まだこのコードが最後のときだけ
  return mine ? { ok: true, recovery, undo: () => env.DB.prepare("UPDATE sync_items SET body = json_set(body, '$.step', ?2) WHERE user_id = ?1 AND app = 'totp' AND id = 'key' AND json_extract(body, '$.step') = ?3").bind(userId, last, step).run() } : wrong;
}
// リカバリーコードのまちがいを、アカウント全体で数える。続けて100回で、残りのコードを消して知らせる（NIST SP 800-63B-4 の 3.2.2 は、1つの認証手段の連続した失敗を100回までとし、超えたら使えなくするよう求める）。
// 数はコードの行の body に置く（渡したときが 1）。新しいコードは、また 1 から始まる。欄を出すのは、パスワードや Google などが合った人だけなので、他人が本人のコードを止めるには、それも要る
const MISSES = 100;
async function missed(env, userId, log) {
  const { results } = await env.DB.prepare("UPDATE sync_items SET body = CAST(CAST(body AS INTEGER) + 1 AS TEXT) WHERE user_id = ?1 AND app = 'totp' AND id != 'key' RETURNING body").bind(userId).all();
  if (!results.some(row => Number(row.body) > MISSES)) return false;
  const gone = await env.DB.prepare("DELETE FROM sync_items WHERE user_id = ?1 AND app = 'totp' AND id != 'key' AND CAST(body AS INTEGER) > ?2 RETURNING 1").bind(userId, MISSES).first();
  if (!gone) return true; // 同時に届いた、もう片方が消した
  log('codes_blocked', 'totp');
  // 専用の枠が一杯なら、ほかの知らせの枠で送る
  const subs = await subsOf(env, userId);
  if (!await notify(env, userId, subs, 'codes-blocked', log, { own: true })) await notify(env, userId, subs, 'codes-blocked', log);
  return true;
}
const putRow = (env, userId, id, rev, body, at = Date.now(), mark = null, needKey = false) => env.DB.prepare(
  `INSERT INTO sync_items (user_id, app, id, rev, body, size, updated_at) SELECT id, 'totp', ?2, ?3, ?4, ?5, ?6 FROM users WHERE id = ?1 AND status = 'active'
   AND (?7 IS NULL OR EXISTS (SELECT 1 FROM login_transactions WHERE state_hash = ?7 AND verifier = ?8))
   AND (?9 = 0 OR EXISTS (SELECT 1 FROM sync_items WHERE user_id = ?1 AND app = 'totp' AND id = 'key')) ON CONFLICT DO NOTHING RETURNING 1`
).bind(userId, id, rev, body, body.length, at, mark?.state ?? null, mark?.token ?? null, needKey ? 1 : 0);
// 新しいリカバリーコード（rev は 2 から）。前のものは全部消す
async function recoveryRows(env, userId, mark, count, needKey = false) {
  const codes = newRecoveryCodes(count), hashes = await Promise.all(codes.map(code => recoveryHash(env, userId, cleanCode(code))));
  return { codes, rows: hashes.map((hash, at) => putRow(env, userId, 'code:' + hash, at + 2, '1', undefined, mark, needKey)) };
}
// 本人への知らせ。だれかが本人になりすまして変えたときに、気付けるように送る。送れなくても、操作は止めない。送ったら true。
// メールの枠はサインインのコードと分ける（一緒にすると、登録と解除を繰り返すだけで、みんなのコードが止まる）。1人は合わせて5通、作って7日たたないアカウントは全部で5通まで
const NOTICE_DAILY = { person: 5, all: 15, young: 5, blocked: 5 };
// to は、アドレスを聞く方法（Auth0 の sub）を、先に見る順に。もう消えていて聞けないときは、先に聞いておいたアドレス（{ email }）
async function notify(env, userId, to, kind, log, { limit = NOTICE_DAILY.person, method, code, own } = {}) {
  if (!deletable(env) || !env.RESEND_API_KEY || !(to.email || to.length)) return;
  const day = utcDay();
  let sending = false, quota = null;
  try {
    const { created_at: created } = await env.DB.prepare('SELECT created_at FROM users WHERE id = ?1').bind(userId).first();
    // コードを止めた知らせは、ほかの知らせの枠に入れない（送れないと、本人が使えないコードを持ち続ける）。1人1日1通、全員で5通まで
    const used = own ? [[`notice-blocked:${userId}`, 1], ['notice-blocked', NOTICE_DAILY.blocked]] : [[`notice-${kind}:${userId}`, limit], [`notice:${userId}`, NOTICE_DAILY.person], ...Date.now() - created < 7 * DAY ? [['notice-young', NOTICE_DAILY.young]] : [], ['notice-all', NOTICE_DAILY.all]];
    quota = await takeQuota(env, used, day);
    if (!quota.ok) { log('code_limit', quota.name.split(':')[0]); return; }
    const email = to.email || await emailOf(await management(env), [].concat(to));
    if (!email) return void await quota.forget();
    const left = kind.startsWith('recovery') ? await recoveryLeft(env, userId) : 0;
    sending = true;
    await sendNotice(env, email, kind, { left, method, code });
    return true;
  } catch (error) {
    log('notice_failed', String(error?.message).slice(0, 80));
    if (!sending || /^mail_\d+$/.test(error?.message)) await quota?.forget()?.catch?.(() => {});
    else return true; // 返事だけが届かなかったときは、届いていることがある
  }
}
// パスキーが増えていたら、本人に知らせる。Auth0 は知らせてこないので、一覧を聞いたときに、前に見たもの（sync_items の app = 'passkey-told'、id はパスキーの ID）と比べる。
// 他人が Auth0 の画面で作り、tk.st に戻らなかったものも、次に聞いたときに分かる。初めて見る人（id = '' の行が無い）には、since より後に作られたものと、確かめていないもの（trustedKeys）だけを知らせ、あとは覚えるだけ。since が Infinity なら、どれも知らせない（作ったばかりのアカウント）
async function tellKeys(env, userId, sub, list, log, ctx, since = Date.now()) {
  if (!list || !deletable(env) || !env.RESEND_API_KEY) return;
  try {
    const { results } = await env.DB.prepare("SELECT id FROM sync_items WHERE user_id = ?1 AND app = 'passkey-told'").bind(userId).all(), seen = new Set(results.map(row => row.id)), first = !seen.has('');
    const fresh = list.filter(({ id }) => !seen.has(id));
    if (!first && !fresh.length) return;
    const wrote = await env.DB.batch(['', ...fresh.map(({ id }) => id)].map(id => env.DB.prepare(
      `INSERT INTO sync_items (user_id, app, id, rev, body, size, updated_at)
       SELECT id, 'passkey-told', ?2, 1 + COALESCE((SELECT MAX(rev) FROM sync_items WHERE user_id = ?1 AND app = 'passkey-told'), 0), '1', 1, ?3 FROM users WHERE id = ?1 AND status = 'active'
       ON CONFLICT (user_id, app, id) DO NOTHING RETURNING id`
    ).bind(userId, id, Date.now())));
    // 同時に2つの画面で気付いても、書けた方だけが知らせる
    const sure = first && since !== Infinity ? await trustedKeys(env, userId, list) : list;
    const mine = fresh.filter(row => (!first || row.created >= since || !sure.includes(row))).filter(({ id }) => wrote.some(({ results }) => results[0]?.id === id));
    if (mine.length) await later(ctx, notify(env, userId, [sub], 'passkey-added', log).then(sent => sent || env.DB.batch(mine.map(({ id }) => env.DB.prepare("DELETE FROM sync_items WHERE user_id = ?1 AND app = 'passkey-told' AND id = ?2").bind(userId, id))))
      .catch(error => log('notice_failed', String(error?.message).slice(0, 80)))); // 送れなければ、次に聞いたときに、もう一度
  } catch (error) { log('notice_failed', String(error?.message).slice(0, 80)); }
}
const recoveryLeft = async (env, userId) => (await env.DB.prepare("SELECT COUNT(*) AS n FROM sync_items WHERE user_id = ?1 AND app = 'totp' AND id != 'key'").bind(userId).first()).n;
// 画面に出す状態。null は、この仕組みを動かしていないとき
async function totpState(env, userId) {
  if (!asksCode(env)) return null;
  // 使えない人にも、画面で理由を出す。ready が false なのは、TOTP_KEY が無いか短いとき。登録した人には、そのときもリカバリーコードを聞くので、オンのまま伝える
  const ready = totpOpen(env);
  const row = await env.DB.prepare("SELECT updated_at FROM sync_items WHERE user_id = ?1 AND app = 'totp' AND id = 'key'").bind(userId).first();
  return row ? { on: true, at: row.updated_at, left: await recoveryLeft(env, userId), ready } : { on: false, ready };
}
const ADDING = "browser_hash = ?1 AND user_id = ?2 AND intent = 'totp-add' AND used = 2 AND expires_at > ?3";
async function totpUser(request, env) {
  const user = await requireSyncUser(request, env, { write: true });
  if (!totpOpen(env)) throw new HttpError(503, 'login_disabled');
  const { code } = await readJson(request, 1000), browser = readCookie(request, BROWSER);
  return { user, code, subs: await subsOf(env, user.id), browser, keys: [browser ? await sha256(browser) : '', user.id, Date.now()] };
}
// 登録を外すか替えるときと、リカバリーコードを作り直すときは、いまの認証アプリかリカバリーコードで確かめる。パスワードだけで外せると、2つ目の確認の意味が無くなる
async function proven(request, env, it, log) {
  if (!await hasTotp(env, it.user.id)) throw new HttpError(409, 'totp_off');
  const used = await useCode(request, env, it.user.id, it.code, null, log);
  if (!used.ok) throw new HttpError(used.why === 'limit' ? 429 : 400, used.why === 'limit' ? used.recovery ? 'too_many_recovery' : 'too_many_codes' : used.why === 'blocked' ? 'codes_blocked' : 'wrong_code');
  return { ...it, used };
}
// 鍵を作って画面に渡す。アプリに出たコードが合うまで（totpVerify）、前の登録のまま何も変えない。鍵は暗号にして、本人確認の印に最長10分置く
async function totpStart(request, env, log, ctx) {
  const it = await totpUser(request, env), { user, keys } = it, change = it.code !== undefined, used = change && (await proven(request, env, it, log)).used;
  let { browser } = it, secret = newSecret();
  const key = await seal(env, user.id, secret), expires = Date.now() + TRANSACTION;
  if (change) {
    browser = randomToken();
    await env.DB.prepare("INSERT INTO login_transactions (state_hash, browser_hash, intent, user_id, nonce, verifier, expires_at, used) VALUES (?1, ?2, 'totp-add', ?3, '', ?4, ?5, 2)")
      .bind(await sha256(randomToken()), await sha256(browser), user.id, JSON.stringify({ key, over: 1 }), expires).run().catch(async error => { await used.undo(); throw error; });
    if (used.recovery) await later(ctx, notify(env, user.id, it.subs, 'recovery-verify', log));
  } else {
    // アプリへ移っている間にページが読み直されることがあるので、登録が済むまでは、同じ鍵をもう一度渡す
    const row = await env.DB.prepare(`UPDATE login_transactions SET expires_at = CASE WHEN json_extract(verifier, '$.key') IS NULL THEN ?4 ELSE expires_at END, verifier = CASE WHEN json_extract(verifier, '$.key') IS NULL THEN ?5 ELSE verifier END WHERE ${ADDING} RETURNING verifier`).bind(...keys, expires, JSON.stringify({ key })).first();
    if (!row) throw new HttpError(403, 'confirm_required');
    secret = await unseal(env, user.id, JSON.parse(row.verifier).key);
  }
  const account = await hintOf(env, user.id);
  return json({ secret, uri: otpauth(secret, account || user.name || 'account') }, 200, [cookie(BROWSER, browser, TRANSACTION / 1000)]);
}
async function totpVerify(request, env, log, ctx) {
  const { user, code, keys, subs } = await totpUser(request, env);
  const row = await env.DB.prepare(`SELECT state_hash, verifier FROM login_transactions WHERE ${ADDING} AND json_extract(verifier, '$.key') IS NOT NULL`).bind(...keys).first();
  if (!row) throw new HttpError(403, 'confirm_required');
  const { key, over } = JSON.parse(row.verifier), step = await matchStep(await unseal(env, user.id, key), cleanCode(code));
  if (step === null) throw new HttpError(400, 'wrong_code'); // 鍵は本人の画面に出してあるので、試す回数は数えない
  // 全部を1回で行う。印（token）を付けられた1つだけが、残りの行を書ける。途中で失敗すれば、何も変わらず、同じ鍵でもう一度試せる
  const mark = { state: row.state_hash, token: randomToken() }, marked = 'EXISTS (SELECT 1 FROM login_transactions WHERE state_hash = ?2 AND verifier = ?3)', { codes, rows } = await recoveryRows(env, user.id, mark);
  const [mine] = await env.DB.batch([
    env.DB.prepare("UPDATE login_transactions SET used = 1, verifier = ?2 WHERE state_hash = ?1 AND used = 2 AND (?3 OR NOT EXISTS (SELECT 1 FROM sync_items WHERE user_id = ?4 AND app = 'totp' AND id = 'key')) RETURNING 1").bind(mark.state, mark.token, over ? 1 : 0, user.id),
    env.DB.prepare(`DELETE FROM sync_items WHERE user_id = ?1 AND app = 'totp' AND ${marked}`).bind(user.id, mark.state, mark.token),
    putRow(env, user.id, 'key', 1, JSON.stringify({ key, step }), undefined, mark), ...rows, // 登録に使ったコードも、もう使えない
    // 前に入った他人が残らないように、ほかの端末はサインアウトする
    env.DB.prepare(`DELETE FROM web_sessions WHERE user_id = ?1 AND secret_hash != ?4 AND ${marked}`).bind(user.id, mark.state, mark.token, user.hash),
    env.DB.prepare(`DELETE FROM login_transactions WHERE user_id = ?1 AND state_hash != ?2 AND used NOT IN (0, 2) AND ${marked}`).bind(user.id, mark.state, mark.token),
    env.DB.prepare(`DELETE FROM sync_items WHERE user_id = ?1 AND app = 'app-browser' AND ${marked}`).bind(user.id, mark.state, mark.token),
  ]);
  if (!mine.results.length) throw await hasTotp(env, user.id) && !over ? new HttpError(409, 'totp_on') : new HttpError(403, 'confirm_required'); // ほかの画面で、先に登録した
  await later(ctx, notify(env, user.id, subs, over ? 'replaced' : 'added', log));
  return json({ codes }, 200, [cookie(BROWSER, '', 0), ...await rememberBrowser(request, env, user.id, log, null, true)]); // このブラウザは、いまコードで確かめたところ
}
// メールか、前の認証アプリのコードを待っているサインインは、始めからやり直してもらう
const dropWaiting = (env, userId) => env.DB.prepare('DELETE FROM login_transactions WHERE user_id = ?1 AND used = 5').bind(userId);
async function totpCodes(request, env, log, ctx) {
  const { user, subs, used } = await proven(request, env, await totpUser(request, env), log);
  const { codes, rows } = await recoveryRows(env, user.id, null, RECOVERY_CODES, true);
  let results;
  try {
    results = await env.DB.batch([
      env.DB.prepare("DELETE FROM sync_items WHERE user_id = ?1 AND app = 'totp' AND id != 'key' AND EXISTS (SELECT 1 FROM sync_items WHERE user_id = ?1 AND app = 'totp' AND id = 'key')").bind(user.id),
      ...rows,
    ]);
  } catch (error) { await used.undo(); throw error; }
  if (!results[1]?.results?.length) throw new HttpError(409, 'totp_off');
  await later(ctx, notify(env, user.id, subs, 'codes', log));
  return json({ codes });
}
async function totpRemove(request, env, log, ctx) {
  const { user, subs, used } = await proven(request, env, await totpUser(request, env), log);
  try { await env.DB.batch([env.DB.prepare("DELETE FROM sync_items WHERE user_id = ?1 AND app = 'totp'").bind(user.id), forgetBrowsers(env, user.id), dropWaiting(env, user.id)]); }
  catch (error) { await used.undo(); throw error; }
  // パスキーがある人には、パスキー用の1つを渡す。聞けなくても、外したことは変わらない。次にパスキーで入ったときに渡る
  const next = !guarded(env) ? Promise.resolve({}) : methodsOf(env, user.id).then(([own]) => own?.method === 'passkey' && passkeysOf(env, own.sub)).then(found => found && found.list.length > 0).catch(() => false).then(keyed => keyed ? nextCode(env, user.id, log) : {});
  await later(ctx, next.then(({ codes }) => notify(env, user.id, subs, 'removed', log, { code: codes?.length ? 'new' : '' }))); // 途中で画面を閉じられても、知らせは送る
  return json({ removed: true, ...await next });
}

// 認証アプリの無い人のリカバリーコード。パスキーがあると、パスワードだけでは入れないので、パスキーを失くしたときに、パスワードと一緒に使う（callback の rescue）。
// 認証アプリのある人は、同じコードを両方に使い、作り直すのは totpCodes から
async function makeCodes(request, env, log, ctx) {
  const user = await requireSyncUser(request, env, { write: true });
  if (!guarded(env)) throw new HttpError(503, 'login_disabled');
  await readJson(request, 1000);
  if (await hasTotp(env, user.id)) throw new HttpError(409, 'totp_on');
  if (!await counter(env)('profile:' + user.id, 50)) throw new HttpError(429, 'too_many_writes');
  const [own] = await methodsOf(env, user.id), browser = readCookie(request, BROWSER);
  if (own?.method !== 'passkey' || !(await passkeysOf(env, own.sub)).list.length) throw new HttpError(409, 'no_passkey');
  const confirmed = browser && await env.DB.prepare(
    "SELECT state_hash FROM login_transactions WHERE browser_hash = ?1 AND user_id = ?2 AND intent = 'codes' AND used = 2 AND expires_at > ?3"
  ).bind(await sha256(browser), user.id, Date.now()).first();
  if (!confirmed) throw new HttpError(403, 'confirm_required');
  // totpVerify と同じく、印（token）を付けられた1つだけが書ける。その間に認証アプリを登録していたら、そちらで渡したコードを消さない
  const mark = { state: confirmed.state_hash, token: randomToken() }, again = await recoveryLeft(env, user.id) > 0, { codes, rows } = await recoveryRows(env, user.id, mark, 1);
  const [mine] = await env.DB.batch([
    env.DB.prepare("UPDATE login_transactions SET used = 1, verifier = ?2 WHERE state_hash = ?1 AND used = 2 AND NOT EXISTS (SELECT 1 FROM sync_items WHERE user_id = ?3 AND app = 'totp' AND id = 'key') RETURNING 1").bind(mark.state, mark.token, user.id),
    env.DB.prepare("DELETE FROM sync_items WHERE user_id = ?1 AND app = 'totp' AND EXISTS (SELECT 1 FROM login_transactions WHERE state_hash = ?2 AND verifier = ?3)").bind(user.id, mark.state, mark.token),
    ...rows,
  ]);
  if (!mine.results.length) throw await hasTotp(env, user.id) ? new HttpError(409, 'totp_on') : new HttpError(403, 'confirm_required');
  await later(ctx, notify(env, user.id, await subsOf(env, user.id), again ? 'codes' : 'codes-new', log));
  return json({ codes }, 200, [cookie(BROWSER, '', 0)]);
}

// リカバリーコードはアカウントに1つ。いま1つも無い人の行だけを足す
async function firstCode(env, userId) {
  const [code] = newRecoveryCodes(1), row = 'code:' + await recoveryHash(env, userId, cleanCode(code));
  return { code, row, insert: env.DB.prepare(`INSERT INTO sync_items (user_id, app, id, rev, body, size, updated_at) SELECT id, 'totp', ?2, 2, '1', 1, ?3 FROM users
    WHERE id = ?1 AND status = 'active' AND NOT EXISTS (SELECT 1 FROM sync_items WHERE user_id = ?1 AND app = 'totp') RETURNING 1`).bind(userId, row, Date.now()) };
}
// 前のコードを消した操作（パスキーを1つ外した、認証アプリを外した）の返事に、代わりの1つを載せる。渡せなければ空の並びを返し、画面で、次にパスキーで入ったときに渡る（withCode）と伝える
async function nextCode(env, userId, log) {
  if (!guarded(env)) return {};
  try {
    const { code, insert } = await firstCode(env, userId);
    return { codes: await insert.first() ? [code] : [] };
  } catch (error) { log('code_not_made', String(error?.message).slice(0, 80)); return { codes: [] }; }
}
// パスキーがある人は、いつもリカバリーコードを1つ持つ（設計書の「パスキーを使えないときのリカバリーコード」の表）。まだ無い人に、頼まれなくても渡す（2026-12-28 の本人の希望）。サインインか追加が済んで、画面へ戻すところ（response）に、コードを見せるページを挟む。
// いま Auth0 で確かめたばかりなので、本人確認はもう1回求めない。渡すのは、パスキーで入り終わったときと、この1回の途中で作ったパスキーが確かめたものになったとき（コードを入れずに他人が作ったものでは渡さない）。
// 前からあるコードは替えない（保存してあるものを、黙って使えなくしない）。認証アプリのある人は、そちらの10個を使う。used は、いま使ったコードの代わり。
// 作れなくても、サインインや追加は止めない。次にパスキーで入ったときに渡る
async function withCode(request, env, userId, response, { started, limit = Infinity, lang, own, via, used }, log) {
  try {
    if (!guarded(env) || await hasTotp(env, userId) || await recoveryLeft(env, userId)) return response;
    // パスキーで入った人は、確かめ終わっている（前からパスキーがある人にも、ここで渡る）。ほかの入り方では、この1回の途中で作ったパスキーがあるときだけ
    if (!used && via !== 'passkey') {
      const [mine] = await methodsOf(env, userId);
      if (mine?.method !== 'passkey') return response;
      const { list } = await trustedOf(env, userId, mine.sub, own || undefined);
      if (!list.some(({ created }) => created >= started)) return response;
    }
    // アプリへの合図は、ふだん2分で切れる。保存する間は待つ（合図だけでは使えず、始めたアプリの verifier が要る）。アプリが戻りを受け取る間（CODE_UNTIL）を過ぎそうなら、コードより先に戻ってもらう
    const next = response.headers.get('Location'), app = /&code=([A-Za-z0-9_-]{43})$/.exec(next)?.[1], now = Date.now(), until = Math.min(now + SAVING, limit, started + CODE_UNTIL.app);
    if (app && until - now < 3 * 60_000) return response;
    // 見せたのに残っていない（同時に2つ戻ってきた、間に認証アプリを登録した）ことも、残したのに見せていないことも無いように、書けたときだけ見せる
    const { code, row, insert } = await firstCode(env, userId), [made] = await env.DB.batch([
      insert,
      // いつ渡した合図かは、ふだんは期限から分かる（endBefore）。延ばすので、書いておく
      ...app ? [env.DB.prepare('UPDATE login_transactions SET expires_at = ?2, nonce = ?3 WHERE state_hash = ?1 AND used = 3 AND EXISTS (SELECT 1 FROM sync_items WHERE user_id = ?4 AND app = ?5 AND id = ?6)').bind(await sha256(app), until, 'issued:' + now, userId, 'totp', row)] : [],
    ]);
    if (!made.results.length) return response;
    note(request, { result: (used ? 'code-renewed:' : 'code-made:') + /#account=([a-z-]+)/.exec(next)?.[1] });
    const page = savePage(HEADERS, { ja: lang ? lang === 'ja' : inJapanese(request), code, next, used, left: app && until - now });
    for (const line of response.headers.getSetCookie()) page.headers.append('Set-Cookie', line);
    return page;
  } catch (error) { log('code_not_made', String(error?.message).slice(0, 80)); return response; }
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
async function link(request, env, transaction, identity, known, log) {
  const user = await currentUser(request, env);
  if (!user || user.id !== transaction.user_id) return 'expired';
  if (identity.method !== transaction.method) return 'failed';
  if (known) {
    if (known.user_id === user.id) return 'linked';
    // 前に外した（か、前のアカウントで消した）方法の片付けが残っていたら、ここで進める。Auth0 の登録も消えるので、足すのはもう一度入ってから
    const owner = await env.DB.prepare('SELECT status FROM users WHERE id = ?1').bind(known.user_id).first();
    if (!['deleting', 'removing'].includes(owner?.status)) return 'in-use';
    return await finishDeletion(env, known.user_id, log) ? 'link-again' : 'link-pending';
  }
  // Auth0 の入力欄は変更できる。戻ったところで照合し直し、通信失敗を「アドレスなし」と扱わない。
  if (identity.method === 'passkey' && deletable(env)) try {
    const call = await management(env), [own, added] = await Promise.all([emailOfUser(env, call, user.id), emailOf(call, [identity.sub])]);
    if (own && !added) return 'failed';
    if (own && own.toLowerCase() !== added.toLowerCase()) return 'other-email';
  } catch { log('email_unknown'); return 'failed'; }
  const row = await env.DB.prepare(
    // 並行して削除が始まっていたら足さない
    `INSERT INTO identities (issuer, sub, user_id, method, created_at) SELECT ?1, ?2, id, ?4, ?5 FROM users WHERE id = ?3 AND status = 'active'
     ON CONFLICT DO NOTHING RETURNING user_id`
  ).bind(identity.issuer, identity.sub, user.id, identity.method, Date.now()).first();
  return row ? 'linked' : 'in-use';
}

// 方法を1つ外せる条件: 本人の方法で、いま使える方法がほかに残ること（?1 利用者、?2 外す方法、?3 使える方法の一覧）
const SPARE = `i.user_id = ?1 AND i.method = ?2 AND EXISTS (
  SELECT 1 FROM identities o WHERE o.user_id = ?1 AND o.method != ?2 AND o.method IN (SELECT value FROM json_each(?3)))`;
// 外す方法（target）と、本人確認に使った方法（proof）
async function removal(env, user, method, identity) {
  const { results } = await env.DB.prepare('SELECT method, issuer, sub, created_at FROM identities WHERE user_id = ?1').bind(user.id).all();
  return { results, target: results.find(row => row.method === method), proof: results.find(row => row.issuer === identity.issuer && row.sub === identity.sub) };
}
// 開いたままの画面を使った他人が、自分の方法を足し、それで本人の方法を外して、アカウントを奪えないようにする
const tooNew = (target, proof) => !proof || proof.created_at > target.created_at && Date.now() - proof.created_at < SETTLED;
// 本人確認のあと、最後の確認が押されたら、方法を1つ外す。外した方法は、名前もデータも無い「取り外し中（removing）」の利用者に付け替え、アカウントの削除と同じ道で Auth0 から消す
// （失敗しても毎日の片付けがもう一度試す。済むまで、その方法で新しいアカウントは作らない）
async function unlink(env, user, method, identity, log) {
  const { results, target, proof } = await removal(env, user, method, identity);
  if (!target) return 'unlinked';
  if (tooNew(target, proof)) return 'too-new';
  // 名前は、ふつう最初の方法から取っている（パスキーとパスワードの人は、メールアドレスの一部）。それを外すときは残さず、確かめた方法か、次に入った方法の名前にする
  const first = results.every(row => row.created_at >= target.created_at);
  const name = !first && !(proof === target && identity.name === user.name) ? user.name : proof === target ? '' : identity.name;
  const id = crypto.randomUUID(), moved = 'EXISTS (SELECT 1 FROM users WHERE id = ?1)';
  const [made] = await env.DB.batch([
    env.DB.prepare(`INSERT INTO users (id, name, status, created_at) SELECT ?4, '', 'removing', ?5 FROM identities i WHERE ${SPARE} RETURNING id`)
      .bind(user.id, method, JSON.stringify(offered(env)), id, Date.now()),
    env.DB.prepare(`UPDATE identities SET user_id = ?1 WHERE user_id = ?2 AND method = ?3 AND ${moved}`).bind(id, user.id, method),
    env.DB.prepare(`UPDATE users SET name = ?3 WHERE id = ?2 AND ${moved}`).bind(id, user.id, name),
    // その方法で入ったほかの端末が残らないように、この画面のほかはサインアウトし、アプリへ渡す途中の合図も捨てる
    env.DB.prepare(`DELETE FROM web_sessions WHERE user_id = ?2 AND secret_hash != ?3 AND ${moved}`).bind(id, user.id, user.hash),
    env.DB.prepare(`DELETE FROM login_transactions WHERE user_id = ?2 AND used >= 3 AND ${moved}`).bind(id, user.id),
    env.DB.prepare(`DELETE FROM sync_items WHERE user_id = ?2 AND app = 'app-browser' AND ${moved}`).bind(id, user.id),
    ...(method === 'passkey' ? [env.DB.prepare(`DELETE FROM sync_items WHERE user_id = ?2 AND app IN ('passkey', 'passkey-ok', 'passkey-told', 'password') AND ${moved}`).bind(id, user.id),
      // 認証アプリの無い人のリカバリーコードは、パスワードと一緒にしか使えない
      env.DB.prepare(`DELETE FROM sync_items WHERE user_id = ?2 AND app = 'totp' AND NOT EXISTS (SELECT 1 FROM sync_items WHERE user_id = ?2 AND app = 'totp' AND id = 'key') AND ${moved}`).bind(id, user.id)] : []),
  ]);
  if (!made.results.length) return await env.DB.prepare('SELECT 1 FROM identities WHERE user_id = ?1 AND method = ?2').bind(user.id, method).first() ? 'last-method' : 'unlinked';
  return await finishDeletion(env, id, log) ? 'unlinked' : 'unlinked-pending';
}
const spare = async (env, user, method) =>
  !!await env.DB.prepare(`SELECT 1 FROM identities i WHERE ${SPARE}`).bind(user.id, method, JSON.stringify(offered(env))).first();
// 本人確認のあと、パスキーを1つ（only が無ければ全部）外す。メールアドレスとパスワードは残す。確かめる方法の条件と、ほかの端末のサインアウトは unlink と同じ
async function removePasskeys(env, user, only, identity, log, seen) {
  const { results, target, proof } = await removal(env, user, 'passkey', identity);
  if (!target) return 'passkey-removed';
  if (tooNew(target, proof)) return 'too-new';
  try {
    const found = await passkeysOf(env, target.sub, await management(env, { wait: 8000 })), { list, deletable: can, remove } = found; // 20個まであり、1つずつ消す
    const count = list.filter(({ id }) => !only || id === only).length;
    if (!count) {
      if (!list.length) await forgetGate(env, user.id);
      return 'passkey-removed';
    }
    if (!can) return 'passkey-kept';
    // パスワードがあると分からない人の、ただ1つの入り方は外さない
    if (count && count === list.length && !await hasPassword(env, user.id, found) && !await spare(env, user, 'passkey')) return 'last-method';
    // 途中で失敗しても、失くした端末のサインインが残らないように、先にサインアウトする。消している間に入り直した端末もあるので、後でもう一度
    await signOutOthers(env, user.id, user.hash);
    // リカバリーコードも先に消す。失くした端末にコードも入っていたり、他人が作ったパスキーと一緒にコードを見られていたりするので、前のものを使えるままにしない。認証アプリのコードは残す。
    // パスキーが残っていれば（途中で失敗したときも）、代わりの1つを返事で渡す（nextCode）。「作り直す」と同じく、いちばん前からある方法より新しい、足して7日以内の方法で確かめた人には、いまは渡さない
    // 消している間に、外す端末で入られると新しいコードが渡るので（withCode）、サインアウトと同じく後でもう一度
    const drop = async () => { const { results: old } = await env.DB.prepare("DELETE FROM sync_items WHERE user_id = ?1 AND app = 'totp' AND NOT EXISTS (SELECT 1 FROM sync_items WHERE user_id = ?1 AND app = 'totp' AND id = 'key') RETURNING 1").bind(user.id).all(); seen.dropped ||= old.length > 0; };
    await drop();
    Object.assign(seen, { proven: !tooNew(results.reduce((first, row) => row.created_at < first.created_at ? row : first), proof) });
    try { await remove(only, () => { seen.gone++; }); seen.left = list.length > count; }
    catch (error) { seen.left = list.length > seen.gone; throw error; }
    finally { try { await signOutOthers(env, user.id, user.hash); } finally { await drop(); } }
    await env.DB.prepare("DELETE FROM sync_items WHERE user_id = ?1 AND app IN ('passkey', 'passkey-ok', 'passkey-told') AND id != '' AND (?2 IS NULL OR id = ?2)").bind(user.id, only).run();
    // 1つも無くなったら、パスワードの入口の選択も忘れる。次にパスキーを作ると、また自動で閉じる
    if (count === list.length) await forgetGate(env, user.id);
    return 'passkey-removed';
  } catch (error) { log('passkey_kept', String(error?.message).slice(0, 80)); return 'passkey-kept'; }
}
// 最後の確認が押された。本人確認の印は1回だけ使える
async function removeMethod(request, env, log, ctx) {
  const user = await requireSyncUser(request, env, { write: true });
  if (!allowed(env, 'unlink')) throw new HttpError(503, 'login_disabled');
  // 画面に出している操作（unlink-google、passkey-remove-<パスキーの ID> など）と、確かめた操作が同じときだけ。別のタブで、ほかの方法を外し始めていることがある
  const { what } = await readJson(request, 1000);
  const browser = readCookie(request, BROWSER);
  const confirmed = browser && await env.DB.prepare(
    `DELETE FROM login_transactions WHERE browser_hash = ?1 AND user_id = ?2 AND intent IN ('unlink', 'passkey-remove') AND intent || COALESCE('-' || method, '') = ?4 AND used = 2 AND expires_at > ?3 RETURNING intent, method, verifier`
  ).bind(await sha256(browser), user.id, Date.now(), String(what)).first();
  if (!confirmed) throw new HttpError(403, 'confirm_required');
  const identity = JSON.parse(confirmed.verifier), unlinking = confirmed.intent === 'unlink', own = await methodsOf(env, user.id);
  // 外した方法は Auth0 から消えるので、アドレスは先に聞く。外す方法のアドレスに送り、無ければ、残る方法のもの
  const subs = unlinking ? [...own.filter(row => row.method === confirmed.method), ...own.filter(row => row.method !== confirmed.method)].map(row => row.sub) : own.filter(row => row.method === 'passkey').map(row => row.sub);
  const had = own.some(row => row.method === confirmed.method), email = unlinking && had && deletable(env) && env.RESEND_API_KEY ? await management(env).then(call => emailOf(call, subs)).catch(error => { log('email_unknown', String(error?.message).slice(0, 80)); return ''; }) : '';
  const seen = { gone: 0 }; // 途中で失敗しても、消えたものがあれば知らせる。ほかは、リカバリーコードのこと（removePasskeys）
  const result = unlinking ? await unlink(env, user, confirmed.method, identity, log) : await removePasskeys(env, user, confirmed.method, identity, log, seen);
  // 先に聞けなかったときは、残った方法のアドレスに
  if (unlinking && had && result.startsWith('unlinked')) await later(ctx, notify(env, user.id, email ? { email } : subs.slice(1), 'method-removed', log, { method: confirmed.method }));
  const next = !seen.left || await hasTotp(env, user.id).catch(() => true) ? {} : seen.proven ? await nextCode(env, user.id, log) : seen.dropped ? { codes: [] } : {};
  if (seen.dropped && result === 'passkey-kept') next.codes ||= []; // 外れたか分からないまま、コードだけが消えた。画面で伝える
  if (seen.gone) await later(ctx, notify(env, user.id, subs, 'passkey-removed', log, { code: next.codes?.length ? 'new' : seen.dropped ? 'old' : '' }));
  else if (seen.dropped || next.codes?.length) await later(ctx, notify(env, user.id, subs, !next.codes?.length ? 'codes-gone' : seen.dropped ? 'codes' : 'codes-new', log)); // パスキーは外れなかったが、コードは替わった
  note(request, { result: `${unlinking ? 'unlink-' + confirmed.method : 'passkey-remove'}:${seen.gone && result === 'passkey-kept' ? 'partly' : result}` });
  return json({ result, ...next }, 200, [cookie(BROWSER, '', 0)]);
}

async function logout(request, env) {
  const user = await requireUser(request, env, { write: true });
  const { all } = await readJson(request, 1000);
  await env.DB.batch(all === true
    ? [env.DB.prepare('DELETE FROM web_sessions WHERE user_id = ?1').bind(user.id), forgetBrowsers(env, user.id),
      env.DB.prepare('DELETE FROM login_transactions WHERE user_id = ?1 AND used >= 3').bind(user.id)]
    : [env.DB.prepare('DELETE FROM web_sessions WHERE secret_hash = ?1').bind(user.hash)]);
  note(request, { result: all === true ? 'all-out' : 'this-out' });
  return json({ user: null }, 200, [cookie(SESSION, '', 0), ...dropKnown(request)]);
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
    env.DB.prepare("DELETE FROM counters WHERE key LIKE '%:' || ?1").bind(user.id),
  ]);
  const finished = await finishDeletion(env, user.id, log);
  note(request, { result: finished ? 'deleted' : 'delete-pending' });
  return json({ deleted: true, pending: !finished }, 200, [cookie(SESSION, '', 0), cookie(BROWSER, '', 0)]);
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

// パスキーを作った人は、パスワードでは入れなくする（2026-12-25 の本人の希望）。パスキーだけ固めても、パスワードやメールからの決め直しで入れると、守りにならない。
// 1つでもあれば閉じ、本人は「アカウントの管理」で開けられる。入れなくなった人は、リカバリーコードがあれば自分で戻れ（makeCodes）、無ければ、問い合わせを受けて運営者が開ける（README）。
// Auth0 は、パスワードが合えば必ず通す。断るのは、戻ってきたここ
// 本人の選択と、最後に見た状態を、sync_items に1行だけ置く（app = 'password'、id = 'gate'）。
// open:時刻 本人が開けた（その時刻まで。過ぎたら shut と同じ）、shut 閉じた（ほかの端末をサインアウトし、本人に知らせた）、seen パスワードで来た人を断っただけで、本人にはまだ知らせていない
const OPEN_FOR = 60 * 60 * 1000;
const gateLeft = async (env, userId) => {
  const body = (await env.DB.prepare("SELECT body FROM sync_items WHERE user_id = ?1 AND app = 'password' AND id = 'gate'").bind(userId).first())?.body || '';
  if (!body.startsWith('open')) return { gate: body, left: 0 };
  const left = Number(body.slice(5)) - Date.now();
  return left > 0 ? { gate: 'open', left } : { gate: 'shut', left: 0 };
};
const gateOf = async (env, userId) => (await gateLeft(env, userId)).gate;
// 本人が開けた選択は、本人が閉じるまで上書きしない。読んでから書くまでの間に、別の画面で開けていることもある。変わったら true
const setGate = async (env, userId, value, own = false) => !!await env.DB.prepare(
  `INSERT INTO sync_items (user_id, app, id, rev, body, size, updated_at) SELECT id, 'password', 'gate', 1, ?2, ?3, ?4 FROM users WHERE id = ?1 AND status = 'active'
   ON CONFLICT (user_id, app, id) DO UPDATE SET body = excluded.body, size = excluded.size, updated_at = excluded.updated_at
     WHERE sync_items.body != excluded.body AND (?5 OR sync_items.body = 'seen') RETURNING 1`
).bind(userId, value, value.length, Date.now(), own ? 1 : 0).first();
// 失くしたパスキーを外し終わったので、リカバリーコードで入った印（rescue）も消す。残すと、次に作るパスキーまで、パスワードで外せる
const forgetGate = (env, userId) => env.DB.prepare("DELETE FROM sync_items WHERE user_id = ?1 AND app = 'password' AND id IN ('gate', 'rescue')").bind(userId).run();
// パスキーの代わりにリカバリーコードで入ったサインインの印（id = 'rescue'、body は web_sessions の secret_hash、updated_at は入った時刻）。1時間、失くしたパスキーを外すときの本人確認にだけ、パスワードを使える。
// パスワードの入口（gate）は開けない。開けると、その間、パスワードを知った他人や、メールで決め直した他人が、コード無しで入れる（2026-12-29 の本人の指摘）
const markRescue = (env, userId, hash) => env.DB.prepare(
  `INSERT INTO sync_items (user_id, app, id, rev, body, size, updated_at) SELECT id, 'password', 'rescue', 6, ?2, ?3, ?4 FROM users WHERE id = ?1 AND status = 'active'
   ON CONFLICT (user_id, app, id) DO UPDATE SET body = excluded.body, size = excluded.size, updated_at = excluded.updated_at`
).bind(userId, hash, hash.length, Date.now()).run();
const rescuedHere = async (env, user) => !!await env.DB.prepare("SELECT 1 FROM sync_items WHERE user_id = ?1 AND app = 'password' AND id = 'rescue' AND body = ?2 AND updated_at > ?3").bind(user.id, user.hash, Date.now() - OPEN_FOR).first();
// ほかのサインインと、アプリへ渡す途中の合図を終わらせる。hash はこの画面、code はいま合い鍵に替えた合図（返事が届かなかったアプリが、送り直せるように残す）
const signOutOthers = (env, userId, hash, code) => env.DB.batch([
  env.DB.prepare('DELETE FROM web_sessions WHERE user_id = ?1 AND secret_hash != ?2').bind(userId, hash || ''),
  env.DB.prepare('DELETE FROM login_transactions WHERE user_id = ?1 AND used >= 3 AND state_hash != ?2').bind(userId, code || ''),
  forgetBrowsers(env, userId), // この画面のブラウザも忘れるが、次に1回、認証アプリのコードを聞くだけ
]);
// 本人が見ている画面で、パスキーの有無が分かったとき。新しく閉じたら、パスワードを知った他人が残らないように、ほかのサインインを終わらせて true（画面で知らせる）。
// 無いと分かっている人は、閉じるだけで知らせない。分からない人には知らせる（パスキーで登録した人は、登録のときに閉じてある）
async function noteGate(env, userId, { list, all }, password, hash, code) {
  if (!all.length) await forgetGate(env, userId);
  if (!list.length) return false; // 確かめていないものしか無ければ、いまの選択のまま
  if (!await setGate(env, userId, 'shut') || password === false) return false;
  // サインアウトできなければ、閉じた印も戻す。残すと、次に来たときに、もう済んだと思ってしまう
  try { await signOutOthers(env, userId, hash, code); }
  catch (error) { await forgetGate(env, userId); throw error; }
  emit({ action: 'auto', result: 'password-shut', user: userId }); // ほかの端末もサインアウトした
  return true;
}
// パスワードの有無。id = 'set' はある、'none' は updated_at のときには無かった（どちらか1行。rev は、ほかの行と重ねられない）。
// 本人が入ってきたときにしか確かめられないので、ここで覚える。'none' を分けておくと、この版より前に戻しても、「ある」と取り違えない
const sawPassword = (env, userId, has = true, at = Date.now()) => env.DB.batch([
  // 聞いている間に「ある」と分かったら、そちらを残す
  env.DB.prepare("DELETE FROM sync_items WHERE user_id = ?1 AND app = 'password' AND id = ?2 AND (id = 'none' OR updated_at <= ?3)").bind(userId, has ? 'none' : 'set', at),
  env.DB.prepare(
    `INSERT INTO sync_items (user_id, app, id, rev, body, size, updated_at) SELECT id, 'password', ?2, ?3, '1', 1, ?4 FROM users WHERE id = ?1 AND status = 'active'
       AND (?2 = 'set' OR NOT EXISTS (SELECT 1 FROM sync_items WHERE user_id = ?1 AND app = 'password' AND id = 'set'))
     ON CONFLICT (user_id, app, id) DO UPDATE SET updated_at = excluded.updated_at`
  ).bind(userId, has ? 'set' : 'none', has ? 2 : 4, at),
]);
const passwordMark = (env, userId) => env.DB.prepare("SELECT id, updated_at FROM sync_items WHERE user_id = ?1 AND app = 'password' AND id IN ('set', 'none') ORDER BY id DESC").bind(userId).first(); // 両方あれば（前の版に戻していた間）、「ある」
// 聞けなくても、サインインは止めず、前に分かったことを残す
async function learnPassword(env, userId, { via, token }, log) {
  if (via === 'password') return sawPassword(env, userId);
  if (!token) return;
  const asked = Date.now();
  try { await sawPassword(env, userId, await passwordOf(env, token), asked); }
  catch (error) { log('password_unknown', String(error?.message).slice(0, 80)); }
}
// メールアドレスを登録したとき。パスキーで登録した人にはパスワードが無いので、知らせずに閉じておく
const firstPassword = async (env, userId, identity, log) => {
  await learnPassword(env, userId, identity, log);
  if (identity.via === 'passkey' && guarded(env)) await setGate(env, userId, 'shut');
};
// あれば true、無ければ false、分からなければ null。無かった人も、そのあとで決めれば、決め直した記録が付く
const hasPassword = async (env, userId, found) => {
  const mark = await passwordMark(env, userId);
  if (found.password || mark?.id === 'set') return true;
  const at = await found.changed().catch(() => null);
  if (at === null) return null;
  return mark ? at > mark.updated_at : at ? true : null;
};
async function shutsNow(env, userId, hash, log, code, own) {
  if (!guarded(env)) return false;
  try {
    const [first] = await methodsOf(env, userId);
    if (first?.method !== 'passkey' || ['open', 'shut'].includes(await gateOf(env, userId))) return false;
    const found = await trustedOf(env, userId, first.sub, own);
    return !!found.list.length && await noteGate(env, userId, found, await hasPassword(env, userId, found), hash, code);
  } catch (error) { log('gate_unknown', String(error?.message).slice(0, 80)); return false; }
}
// パスワードで入った人を断るか。まだ閉じていなければ、いまの1回の途中で作ったパスキーは数えない（作った本人を、その場で断らない）
async function refused(env, userId, identity, started, log, own) {
  if (!guarded(env) || identity.method !== 'passkey' || identity.via === 'passkey') return false;
  if (!identity.via) { log('via_missing'); return false; } // Action が外れている。全員が入れなくなるより、開けておく
  const gate = await gateOf(env, userId);
  if (gate === 'open') return false;
  try {
    if (own === null) throw new Error('passkey_unknown');
    const { list, all } = await trustedOf(env, userId, identity.sub, own); // 他人が作ったかもしれないパスキーで、本人のパスワードを閉じない
    if (!all.length) { await forgetGate(env, userId); return false; }
    if (!list.length) return gate === 'shut';
    if (gate !== 'shut' && list.every(({ created }) => created >= started)) return false;
    if (!gate) await setGate(env, userId, 'seen');
    return true;
  } catch (error) { log('gate_unknown', String(error?.message).slice(0, 80)); return !!gate; } // 聞けなければ、最後に見たとおりにする
}
// 開けるのは守りを弱める操作なので、本人確認の印が1回要る。閉じるのは、そのまま
async function setPassword(request, env) {
  const user = await requireSyncUser(request, env, { write: true });
  if (!guarded(env)) throw new HttpError(503, 'login_disabled');
  const { open } = await readJson(request, 1000);
  if (typeof open !== 'boolean') throw new HttpError(400, 'invalid_password');
  if (!await counter(env)('profile:' + user.id, 50)) throw new HttpError(429, 'too_many_writes');
  // パスキーがまだ無いうちに開けておくと、あとで作っても閉じない
  const [own] = await methodsOf(env, user.id);
  if (own?.method !== 'passkey' || !(await passkeysOf(env, own.sub)).list.length) throw new HttpError(409, 'no_passkey');
  if (open) {
    const browser = readCookie(request, BROWSER);
    const confirmed = browser && await env.DB.prepare(
      "DELETE FROM login_transactions WHERE browser_hash = ?1 AND user_id = ?2 AND intent = 'password-open' AND used = 2 AND expires_at > ?3 RETURNING 1"
    ).bind(await sha256(browser), user.id, Date.now()).first();
    if (!confirmed) throw new HttpError(403, 'confirm_required');
    await setGate(env, user.id, 'open:' + (Date.now() + OPEN_FOR), true);
    note(request, { result: 'password-open' });
    return json({ gate: 'open', left: OPEN_FOR }, 200, [cookie(BROWSER, '', 0)]);
  }
  await setGate(env, user.id, 'shut', true);
  await signOutOthers(env, user.id, user.hash);
  note(request, { result: 'password-shut' });
  return json({ gate: 'shut' });
}

// パスワードを変えるのも、忘れたときも、本人のアドレスに届くリンクから決める。サインインの画面からだれでも頼めるのと同じメールなので、本人確認は求めない
async function mailPassword(request, env, log) {
  const user = await requireSyncUser(request, env, { write: true });
  if (!configured(env) || !deletable(env)) throw new HttpError(503, 'login_disabled');
  const [own] = await methodsOf(env, user.id);
  if (own?.method !== 'passkey') throw new HttpError(409, 'no_password');
  if (guarded(env) && await gateOf(env, user.id) === 'shut') throw new HttpError(409, 'password_off'); // 決めても入れない
  // 送れたのは1日5通まで（回線・新規アカウント・全体・共通枠の上限も置く）。はっきり断られた分は数えないので、試す回数にも別の上限を置く
  const day = utcDay(), count = counter(env, day);
  if (!await count('password-try:' + user.id, 20) || !await count(await ipKey(env, request, 'password-try-line'), 40)) throw new HttpError(429, 'too_many_mails');
  const failed = error => { log('mail_failed', String(error?.message).slice(0, 80)); return new HttpError(502, 'mail_failed'); };
  const email = await management(env).then(call => emailOf(call, [own.sub])).catch(error => { throw failed(error); });
  if (!email) throw failed();
  const { created_at: created } = await env.DB.prepare('SELECT created_at FROM users WHERE id = ?1').bind(user.id).first();
  const used = [['password-mail:' + user.id, RESET_DAILY.person], [await ipKey(env, request, 'password-line'), RESET_DAILY.line], ...Date.now() - created < 7 * DAY ? [['password-young', RESET_DAILY.young]] : [], ['password-all', RESET_DAILY.all]];
  const quota = await takeQuota(env, used, day, { shared: true });
  if (!quota.ok) { if (quota.at) log('code_limit', quota.name.split(':')[0]); throw new HttpError(429, 'too_many_mails'); }
  try { await markReset(env, user.id, true); } // 送ったあとに書けないと、変わっても気付けない
  catch (error) { await quota.forget().catch(() => {}); throw error; }
  let unsure = false;
  try { await mailReset(env, email); }
  catch (error) {
    if (/^reset_\d+$/.test(error?.message)) {
      await quota.forget();
      throw failed(error);
    }
    failed(error); unsure = true; // 返事だけが届かず、メールは届いていることがある
  }
  return json({ sent: true, ...unsure && { unsure } });
}
// パスワードを変えても、それまでのサインインは Auth0 からは切れない。盗んだパスワードで入った人が残らないように、変える前からのサインインを、ここで全部終わらせる
// （メールを頼んだ画面も残さない。頼んだのが本人とは限らない）。変わったことは Auth0 から知らされないので、印（id = 'reset'、body は付けた時刻）がある間、本人の画面が開いたときと、1時間ごとの片付けで聞く。
// 印は、付けたあとに変わったと分かるか、7日たつまで残す。mailed は、メールを頼んだとき。前の印を、いまの時刻に付け直す。
// そうでない印（:once）は、もう変えたあとなので、一度聞ければ消す（決めた直後に戻ってきた画面（now = 'back'）では、まだ前の時刻が返ることに備えて残し、次に聞いたときに消す）。頼んだ印があれば、そちらに任せる
const RESET_FOR = 7 * DAY, RESET_EVERY = 20_000, RESET_LATEST = 5 * 60_000;
const markReset = (env, userId, mailed = false) => env.DB.prepare(
  `INSERT INTO sync_items (user_id, app, id, rev, body, size, updated_at) SELECT id, 'password', 'reset', 3, ?2, ?3, ?4 FROM users WHERE id = ?1 AND status = 'active'
   ON CONFLICT (user_id, app, id) DO UPDATE SET body = excluded.body, size = excluded.size, updated_at = excluded.updated_at WHERE ?5`
).bind(userId, Date.now() + (mailed ? '' : ':once'), mailed ? 13 : 18, Date.now(), mailed ? 1 : 0).run();
// 終わらせたら true。Auth0 に聞くのは、付けた直後は20秒に1回まで、時間がたつほど間を空ける（長くて5分）
async function settleReset(env, userId, log, now = false, ctx) {
  const row = await env.DB.prepare("SELECT body, updated_at FROM sync_items WHERE user_id = ?1 AND app = 'password' AND id = 'reset'").bind(userId).first();
  if (!row) return false;
  const [stamp, once] = row.body.split(':'), asked = Number(stamp), time = Date.now(), wait = Math.min(RESET_LATEST, Math.max(RESET_EVERY, (row.updated_at - asked) / 2));
  if (!now && time - row.updated_at < wait) return false;
  // 同時に開いた画面のうち、1つだけが聞く
  if (!await env.DB.prepare("UPDATE sync_items SET updated_at = ?2 WHERE user_id = ?1 AND app = 'password' AND id = 'reset' AND updated_at = ?3 RETURNING 1").bind(userId, time, row.updated_at).first()) return false;
  try {
    const [own] = await methodsOf(env, userId), at = own?.method === 'passkey' ? await resetAt(await management(env), own.sub) : null; // null は、もう Auth0 に居ない
    const ended = !!at && await endBefore(env, userId, at), changed = at >= asked - (once ? 600_000 : 5000); // once は、変えたあとに付けた印
    if (changed && at) { await sawPassword(env, userId); await freshCodes(env, userId, at, log); }
    if (changed || time - asked > RESET_FOR || once && now !== 'back' || at === null) await env.DB.prepare("DELETE FROM sync_items WHERE user_id = ?1 AND app = 'password' AND id = 'reset' AND body = ?2").bind(userId, row.body).run();
    if (at && (changed || once)) await tellPassword(env, userId, own.sub, at, log, ctx); // 送れなければ印を付け直すので、消したあとに
    return ended;
  } catch (error) { log('reset_unknown', String(error?.message).slice(0, 80)); return false; }
}
// at より前からのサインインを終わらせる。1つでもあれば true
const endBefore = async (env, userId, at) => {
  const [{ results }] = await env.DB.batch([
    env.DB.prepare('DELETE FROM web_sessions WHERE user_id = ?1 AND created_at < ?2 RETURNING 1').bind(userId, at),
    env.DB.prepare(`DELETE FROM login_transactions WHERE user_id = ?1 AND used IN (3, 4) AND ${ISSUED} < ?2`).bind(userId, at),
    // 前のパスワードで始めて、コードを待っている分。残すと、数え直したメールの枠をまた使える
    env.DB.prepare("DELETE FROM login_transactions WHERE user_id = ?1 AND used = 5 AND json_extract(verifier, '$.sub') IS NOT NULL AND json_extract(verifier, '$.at') < ?2").bind(userId, at),
    env.DB.prepare("DELETE FROM sync_items WHERE user_id = ?1 AND app = 'app-browser' AND updated_at < ?2").bind(userId, at),
  ]);
  if (results.length) emit({ action: 'auto', result: 'password-changed-out', user: userId });
  return results.length > 0;
};
// 前のパスワードを知っていた他人が、メールのコードの枠を使い切っていることがある。決め直した本人がすぐに入れるように、その人の分を数え直す。1回の決め直しにつき1日1回（印も counters に置く）
async function freshCodes(env, userId, at, log) {
  const day = utcDay(), done = `code-reset:${at}:${userId}`;
  if (at < Date.parse(day)) return; // 数は日ごとなので、昨日までの決め直しでは要らない
  try { await env.DB.batch([
    env.DB.prepare("DELETE FROM counters WHERE (key IN ('code-day:' || ?1, 'code-tries:' || ?1) OR key LIKE 'code:%:' || ?1 OR key LIKE 'code-try:%:' || ?1) AND NOT EXISTS (SELECT 1 FROM counters WHERE key = ?2 AND day = ?3)").bind(userId, done, day),
    env.DB.prepare('INSERT INTO counters (key, day, count) VALUES (?1, ?2, 1) ON CONFLICT (key, day) DO NOTHING').bind(done, day),
  ]); } catch (error) { log('count_failed', String(error?.message).slice(0, 80)); } // 知らせは止めない
}
// 新しいパスワードが決まったことを、1回だけ本人に知らせる（id = 'told'、body は知らせた分の時刻）。気付いたのが7日より後なら、もう知らせない
async function tellPassword(env, userId, sub, at, log, ctx) {
  if (!env.RESEND_API_KEY || at < Date.now() - RESET_FOR) return;
  try { const fresh = await env.DB.prepare(
    `INSERT INTO sync_items (user_id, app, id, rev, body, size, updated_at) SELECT id, 'password', 'told', 5, ?2, ?3, ?4 FROM users WHERE id = ?1 AND status = 'active'
     ON CONFLICT (user_id, app, id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at WHERE CAST(sync_items.body AS INTEGER) < CAST(excluded.body AS INTEGER) RETURNING 1`
  ).bind(userId, String(at), String(at).length, Date.now()).first();
  // 送れなければ、知らせた印を消して聞く印を付け直し、あとでもう一度（長くて7日）
  if (fresh) await later(ctx, notify(env, userId, [sub], 'password', log).then(async sent => {
    if (sent) return;
    await env.DB.prepare("DELETE FROM sync_items WHERE user_id = ?1 AND app = 'password' AND id = 'told' AND body = ?2").bind(userId, String(at)).run();
    await markReset(env, userId);
  }).catch(error => log('notice_failed', String(error?.message).slice(0, 80))));
  } catch (error) { log('notice_failed', String(error?.message).slice(0, 80)); } // ここで失敗しても、サインアウトの知らせは変えない
}
// サインインの画面の「忘れたとき」から決め直した人には、印が無い。新しいパスワードで入ったところで、同じように終わらせる。聞けなければ、印を付けてあとで
async function dropBeforeReset(env, userId, sub, log, ctx) {
  if (!deletable(env)) return;
  try { const at = await resetAt(await management(env), sub); if (at) { await endBefore(env, userId, at); await freshCodes(env, userId, at, log); await tellPassword(env, userId, sub, at, log, ctx); } }
  catch (error) { log('reset_unknown', String(error?.message).slice(0, 80)); await markReset(env, userId); }
}

// 1時間ごと。画面を開かないままの人にも、変える前からのサインインを残さない。1回の実行で呼べる数に上限があるので、長く聞いていない順に5人ずつ
const RESET_CRON = '7 * * * *';
async function settleResets(env, now) {
  // 会話の行を毎回すべて読まないように。無いときだけ作る
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_sync_items_reset ON sync_items (updated_at) WHERE app = 'password' AND id = 'reset'").run();
  if (deletable(env)) {
    const { results } = await env.DB.prepare("SELECT user_id FROM sync_items WHERE app = 'password' AND id = 'reset' ORDER BY updated_at LIMIT 5").all();
    for (const { user_id: id } of results) await settleReset(env, id, (...words) => console.error('scheduled', ...words), true).catch(error => console.error('scheduled', String(error?.message).slice(0, 80)));
  }
  // 聞けないままでも、8日で必ず消す（続くなら、Auth0 の権限か、1回の人数を見直す）
  const { results: lost } = await env.DB.prepare("DELETE FROM sync_items WHERE app = 'password' AND id = 'reset' AND CAST(body AS INTEGER) < ?1 RETURNING 1").bind(now - RESET_FOR - DAY).all();
  if (lost.length) console.error('scheduled', 'reset_dropped', lost.length);
}

// パスキーの有無とメールアドレスは Auth0 だけが持つ。「アカウントの管理」を開いたときに聞き、保存しない。分からないときは null（画面は、どちらでも通じる案内にするか、出さない）
// メールアドレスで登録した方法を先に見る
const methodsOf = async (env, userId) => (await env.DB.prepare("SELECT sub, method FROM identities WHERE user_id = ?1 ORDER BY method <> 'passkey', created_at").bind(userId).all()).results;
const subsOf = async (env, userId) => (await methodsOf(env, userId)).map(row => row.sub);
const emailOfUser = async (env, call, userId) => emailOf(call, await subsOf(env, userId), { sure: true });
async function passkeyState(request, env, log, ctx) {
  const user = await requireSyncUser(request, env);
  const results = await methodsOf(env, user.id);
  const own = results[0]?.method === 'passkey' ? results[0].sub : null, unknown = { passkey: own ? null : false }, totp = await totpState(env, user.id), adding = await addingNeeds(env, user), more = adds(env) && { adds: true }, off = { ...unknown, totp, adding, ...more, email: null };
  if (!deletable(env) || !await counter(env)('passkey:' + user.id, 100)) return json(off);
  const failed = (event, value) => error => { log(event, String(error?.message).slice(0, 80)); return value; };
  let call;
  try { call = await management(env, { wait: 5000 }); /* 一度に多くて7回呼ぶ */ } catch (error) { return json(failed('passkey_unknown', off)(error)); }
  const [passkey, { email, emails }] = await Promise.all([
    own ? passkeysOf(env, own, call).then(async found => {
      const { list, deletable: can } = found, other = await spare(env, user, 'passkey');
      await tellKeys(env, user.id, own, list, log, ctx);
      const password = await hasPassword(env, user.id, found);
      const { gate, left } = guarded(env) ? await gateLeft(env, user.id) : { gate: null, left: 0 };
      const sure = await trustedKeys(env, user.id, list), closed = gate !== null && await noteGate(env, user.id, { list: sure, all: list }, password, user.hash);
      const names = list.length ? (await env.DB.prepare("SELECT app, id, body FROM sync_items WHERE user_id = ?1 AND app IN ('passkey', 'passkey-ok')").bind(user.id).all()).results : [];
      return { passkey: list.length > 0, codes: guarded(env) && list.length && (asksCode(env) || !await hasTotp(env, user.id)) ? await recoveryLeft(env, user.id) : null, password, removable: can && list.length > 0 && (list.length > 1 || !!password || other),
        // パスワードの入口。shut 閉じている、open 本人が開けた（あと left ミリ秒で閉じる）、none パスキーがまだ無い、null この仕組みを動かしていない
        gate: gate === null ? null : !list.length || !sure.length && gate !== 'open' && gate !== 'shut' ? 'none' : gate === 'open' ? 'open' : 'shut', left, closed,
        // sure が false のものが残っている間は、パスキーで入るときもコードを聞く。画面で、どれなのかを伝える
        passkeys: list.map(row => ({ ...row, sure: sure.includes(row), store: row.store || (names.some(({ app, id, body }) => app === 'passkey-ok' && id === row.id && body === 'key') ? SECURITY_KEY : ''), name: names.find(({ app, id }) => app === 'passkey' && id === row.id)?.body || '' })) };
    }).catch(failed('passkey_unknown', unknown)) : unknown,
    emailsOf(call, results.map(row => row.sub)).then(found => ({ email: firstEmail(found), emails: Object.fromEntries(results.flatMap(({ method }, at) => found[at].value ? [[method, found[at].value]] : [])) }))
      .catch(failed('email_unknown', { email: null, emails: {} })),
  ]);
  return json({ ...passkey, totp, adding, ...more, email, emails, mail: !!own && !!email && allowed(env, 'email') && call.can('update:users') });
}

// パスキーに、本人が見分けるための名前を付ける。Auth0 には送らず、sync_items に置く（app = 'passkey'、id はパスキーの ID）。空なら、保存先の名前に戻す
async function namePasskey(request, env) {
  const user = await requireSyncUser(request, env, { write: true });
  const body = await readJson(request, 2000), name = cleanName(body.name);
  if (typeof body.id !== 'string' || !PASSKEY_ID.test(body.id)) throw new HttpError(400, 'invalid_passkey');
  if (Array.from(name).length > 50 || name && !/[^\p{C}\p{Z}]/u.test(name)) throw new HttpError(400, 'invalid_name');
  if (!deletable(env)) throw new HttpError(503, 'login_disabled');
  if (!await counter(env)('profile:' + user.id, 50)) throw new HttpError(429, 'too_many_writes');
  const [own] = await methodsOf(env, user.id);
  if (own?.method !== 'passkey' || !(await passkeysOf(env, own.sub)).list.some(({ id }) => id === body.id)) throw new HttpError(404, 'no_passkey');
  await (name
    ? env.DB.prepare(
      `INSERT INTO sync_items (user_id, app, id, rev, body, size, updated_at)
       SELECT id, 'passkey', ?2, 1 + COALESCE((SELECT MAX(rev) FROM sync_items WHERE user_id = ?1 AND app = 'passkey'), 0), ?3, ?4, ?5 FROM users WHERE id = ?1 AND status = 'active'
       ON CONFLICT (user_id, app, id) DO UPDATE SET body = excluded.body, size = excluded.size, updated_at = excluded.updated_at`
    ).bind(user.id, body.id, name, new TextEncoder().encode(name).byteLength, Date.now())
    : env.DB.prepare("DELETE FROM sync_items WHERE user_id = ?1 AND app = 'passkey' AND id = ?2").bind(user.id, body.id)).run();
  return json({ name });
}

// パスキーを、本人が選んだ保存先に足す。本人確認が済むと、途中の記録（login_transactions、used = 2）に、足す権限の付いた本人のトークンを暗号にして短い間だけ置き、PASSKEY_ORIGIN のページを開く。
// そのページは値を何も持たず、同じサイトなので届く tk.st の Cookie で、ここを呼ぶ。Origin がそのページのときだけ受け付け、CORS もその2つだけに開ける
const MAKING = "browser_hash = ?1 AND user_id = ?2 AND intent = 'passkey' AND used = 2 AND expires_at > ?3", MAX_PASSKEYS = 20;
const makingKeys = async (request, user) => { const browser = readCookie(request, BROWSER); return [browser ? await sha256(browser) : '', user.id, Date.now()]; };
async function making(request, env) {
  const site = request.headers.get('Sec-Fetch-Site');
  if (!env.PASSKEY_ORIGIN || request.headers.get('Origin') !== env.PASSKEY_ORIGIN || site && site !== 'same-site') throw new HttpError(403, 'forbidden_origin');
  if (!adds(env) || !configured(env)) throw new HttpError(503, 'login_disabled');
  const user = await currentUser(request, env);
  if (!user) throw new HttpError(401, 'signed_out');
  const keys = await makingKeys(request, user), row = await env.DB.prepare(`SELECT verifier, expires_at FROM login_transactions WHERE ${MAKING}`).bind(...keys).first();
  if (!row) throw new HttpError(403, 'confirm_required');
  return { user, keys, data: JSON.parse(row.verifier), expires: row.expires_at };
}
async function newPasskey(request, env, log) {
  const { user, keys, data, expires } = await making(request, env);
  if (data.made) return json({ made: true }); // 登録の返事だけが届かなかった
  // 端末の操作は1分かかることがある。終わる前に切れて、使えないパスキーだけが端末に残らないように、2分は残す。残せなければ、始めからやり直してもらう
  const until = Math.max(expires, Math.min(data.until, Date.now() + 2 * 60_000));
  if (until - Date.now() < 80_000) throw new HttpError(403, 'confirm_required');
  if (!await counter(env)('passkey-new:' + user.id, 30)) throw new HttpError(429, 'too_many_writes');
  let session, options, had;
  try {
    had = await passkeysOf(env, data.sub);
    if (had.list.length >= MAX_PASSKEYS) throw new HttpError(409, 'too_many_passkeys');
    if (had.list.length > had.keys.length) log('passkey_no_key', had.list.length - had.keys.length); // 同じ保存先を断れない
    ({ session, options } = await beginPasskey(env, await unseal(env, user.id, data.token, 'token')));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    log('passkey_add_failed', String(error?.message).slice(0, 80), error?.reason || '');
    throw new HttpError(503, 'passkey_unavailable');
  }
  const row = await env.DB.prepare(`UPDATE login_transactions SET verifier = json_set(verifier, '$.session', ?4, '$.asked', ?5), expires_at = ?6 WHERE ${MAKING} AND json_extract(verifier, '$.token') IS NOT NULL RETURNING 1`).bind(...keys, session, Date.now(), until).first();
  if (!row) throw new HttpError(403, 'confirm_required');
  return json({ options: { ...options, excludeCredentials: had.keys.map(({ key, transports }) => ({ type: 'public-key', id: key, transports })) } }, 200, [cookie(BROWSER, readCookie(request, BROWSER), Math.ceil((until - Date.now()) / 1000))]);
}
const B64 = /^[\w-]+$/;
// ブラウザが作ったものを、Auth0 の資料にある項目だけにする
function credentialOf({ credential }) {
  const { id, rawId, authenticatorAttachment: kind, response } = credential || {}, { clientDataJSON, attestationObject } = response || {};
  if (![id, rawId, clientDataJSON, attestationObject].every(value => typeof value === 'string' && B64.test(value))) throw new HttpError(400, 'invalid_credential');
  return { id, rawId, type: 'public-key', ...['platform', 'cross-platform'].includes(kind) && { authenticatorAttachment: kind }, response: { clientDataJSON, attestationObject } };
}
// 途中でページを閉じても、Auth0 への登録と、その記録は最後まで進める
const verifyPasskey = async (request, env, log, ctx) => { const work = registerPasskey(request, env, log, ctx); ctx?.waitUntil(work.catch(() => {})); return work; };
async function registerPasskey(request, env, log, ctx) {
  const { user, keys, data } = await making(request, env);
  if (data.made) return json({ made: true });
  const body = await readJson(request, 40_000), credential = credentialOf(body);
  // 同時に2つ届いても、登録するのは1つだけ
  const mine = data.session && await env.DB.prepare(`UPDATE login_transactions SET verifier = json_remove(verifier, '$.session') WHERE ${MAKING} AND json_extract(verifier, '$.session') = ?4 RETURNING 1`).bind(...keys, data.session).first();
  if (!mine) throw new HttpError(409, 'busy');
  let id = '';
  try { id = await finishPasskey(env, await unseal(env, user.id, data.token, 'token'), data.session, credential); }
  catch (error) {
    log('passkey_add_failed', String(error?.message).slice(0, 80), error?.reason || '');
    if (error?.status >= 400 && error.status < 500) { // 断った理由の番号（A0E-400-0003 など。無ければ HTTP の番号）を、画面に出す。本人が書いてくれれば、ログを見なくても調べられる
      note(request, { result: 'not_added' });
      return json({ error: 'not_added', reason: /A0E-[\w-]{1,20}/.exec(error.reason)?.[0] || String(error.status) }, 400);
    }
  }
  // 返事だけが届かなかったときは、できていることがある。一覧で確かめる。ID の形が一覧と違っても、作ったものを見つける
  const found = await passkeysOf(env, data.sub).catch(error => { log('passkey_unknown', String(error?.message).slice(0, 80)); return null; });
  const recent = found?.list.filter(({ created }) => created >= data.asked - 5000) ?? [];
  const added = found?.keys.find(({ key }) => key === credential.id)?.id || found?.list.find(row => row.id === id)?.id || (recent.length === 1 ? recent[0].id : '') || id;
  if (!PASSKEY_ID.test(added)) throw new HttpError(502, 'not_sure');
  await trustKeys(env, user.id, { sub: data.sub, keys: [added], body: isSecurityKey(body.transports) ? 'key' : '1' }, log); // 本人確認をしたばかりの人が、いま作った
  await tellKeys(env, user.id, data.sub, found?.list, log, ctx, data.started); // 戻らずに画面を閉じても、知らせる
  const { token, session, ...rest } = data;
  await env.DB.prepare(`UPDATE login_transactions SET verifier = ?4, expires_at = ?5 WHERE ${MAKING}`).bind(...keys, JSON.stringify({ ...rest, made: added }), Date.now() + CONFIRM).run();
  return json({ made: true }, 200, [cookie(BROWSER, readCookie(request, BROWSER), CONFIRM / 1000)]);
}
// 作り終わったあとの残り（パスワードの入口、初めての人のリカバリーコード）は、tk.st に戻ったここでする。戻らなかったときは、次に「アカウントの管理」を開いたときか、サインインで済む。
// 作っていなければ、やめたので、途中の記録を消して戻す
const panelReturn = (request, env) => panelActive(env) && new URL(request.url).searchParams.get('panel') === '1' ? '.panel' : '.account';
async function passkeyMade(request, env, log, ctx) {
  const back = (result, cookies) => backToPage(env, panelReturn(request, env), result, cookies), user = await currentUser(request, env);
  if (!user) return back('manage');
  if (request.headers.get('Sec-Fetch-Site') === 'cross-site') return back('manage');
  const row = await env.DB.prepare(`DELETE FROM login_transactions WHERE ${MAKING} RETURNING verifier`).bind(...await makingKeys(request, user)).first(), done = row ? [cookie(BROWSER, '', 0)] : [];
  const { made, sub, started, lang } = row ? JSON.parse(row.verifier) : {};
  if (!made) return back('manage', done);
  note(request, { intent: 'passkey' });
  const own = await passkeysOf(env, sub).catch(error => { log('passkey_unknown', String(error?.message).slice(0, 80)); return null; });
  await tellKeys(env, user.id, sub, own?.list, log, ctx, started);
  return withCode(request, env, user.id, back(await shutsNow(env, user.id, user.hash, log, undefined, own || undefined) ? 'passkey-added-shut' : 'passkey-added', done), { started, lang, own }, log);
}

// メールアドレスの変更。パスワードかパスキーの登録（Auth0 のデータベース接続）のアドレスだけを替える。Google などのアドレスは、それぞれのサービスのもの。
// 本人確認のあと、新しいアドレスに届いたコードを入れるまで、何も変えない。アドレスもコードも保存せず、2つを合わせた hash だけを、確かめた印（login_transactions）に最長10分置く
const EMAIL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@(?=.{4,190}$)[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;
const mailHash = (env, user, email, code) => hmac(env.IP_SALT, `email:${user.id}:${email}:${code}`);
const MAILING = "browser_hash = ?1 AND user_id = ?2 AND intent = 'email' AND used = 2 AND expires_at > ?3";
async function mailing(request, env) {
  const user = await requireSyncUser(request, env, { write: true });
  if (!allowed(env, 'email')) throw new HttpError(503, 'login_disabled');
  const body = await readJson(request, 1000), email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!EMAIL.test(email)) throw new HttpError(400, 'invalid_email');
  const browser = readCookie(request, BROWSER), keys = [browser ? await sha256(browser) : '', user.id, Date.now()];
  const before = await env.DB.prepare("SELECT verifier, expires_at, used FROM login_transactions WHERE browser_hash = ?1 AND user_id = ?2 AND intent = 'email' AND used IN (2, 6) AND expires_at > ?3").bind(...keys).first();
  if (!before) throw new HttpError(403, 'confirm_required');
  if (before.used === 6) throw new HttpError(409, 'busy');
  const [own] = await methodsOf(env, user.id);
  if (own?.method !== 'passkey') throw new HttpError(409, 'no_password');
  return { user, body, email, browser, keys, before, sub: own.sub };
}
async function mailCode(request, env, log) {
  const { user, email, browser, keys, before, sub } = await mailing(request, env);
  // 送れたのは1日5通まで（回線・新規アカウント・全体・共通枠の上限も置く）。はっきり断られた分は数えないので、試す回数にも別の上限を置き、Auth0 を呼ぶ前に見る
  const day = utcDay(), count = counter(env, day);
  if (!await count('email-try:' + user.id, 20) || !await count(await ipKey(env, request, 'email-try-line'), 40)) throw new HttpError(429, 'too_many_mails');
  if ((await emailOf(await management(env), [sub])).toLowerCase() === email) throw new HttpError(400, 'same_email');
  const saved = JSON.parse(before.verifier), until = saved.until || Date.now() + EMAIL_UNTIL;
  if (until - Date.now() < 60_000) throw new HttpError(403, 'confirm_required');
  const { created_at: created } = await env.DB.prepare('SELECT created_at FROM users WHERE id = ?1').bind(user.id).first();
  const used = [['email:' + user.id, EMAIL_DAILY.person], [await ipKey(env, request, 'email-line'), EMAIL_DAILY.line], ...Date.now() - created < 7 * DAY ? [['email-young', EMAIL_DAILY.young]] : [], ['email-all', EMAIL_DAILY.all]];
  const quota = await takeQuota(env, used, day, { shared: true });
  if (!quota.ok) { if (quota.at) log('code_limit', quota.name.split(':')[0]); throw new HttpError(429, 'too_many_mails'); }
  const code = sixDigits(), expires = Math.min(until, Date.now() + MAIL_CODE);
  // 送る前に置く。前のコードは、ここで使えなくなる
  const hash = await mailHash(env, user, email, code);
  let row;
  try {
    row = await env.DB.prepare(`UPDATE login_transactions SET expires_at = ?4, verifier = json_set(verifier, '$.mail', ?5, '$.tries', 0, '$.until', ?6) WHERE ${MAILING} RETURNING 1`)
      .bind(...keys, expires, hash, until).first();
  } catch (error) {
    await quota.forget().catch(() => {});
    throw error;
  }
  if (!row) { await quota.forget(); throw new HttpError(403, 'confirm_required'); }
  let unsure = false;
  try { await sendCode(env, email, code); }
  catch (error) {
    log('mail_failed', String(error?.message).slice(0, 80));
    // はっきり断られたら、送る前に戻す（前のコード、試した回数、期限も）。返事が届かないだけなら、届いていることがあるので、送ったものとして扱う
    if (/^mail_\d+$/.test(error?.message)) {
      try {
        await env.DB.prepare(`UPDATE login_transactions SET expires_at = ?4, verifier = ?5 WHERE ${MAILING} AND json_extract(verifier, '$.mail') = ?6`).bind(...keys, before.expires_at, before.verifier, hash).run();
      } finally {
        await quota.forget().catch(() => {});
      }
      throw new HttpError(502, 'mail_failed');
    }
    unsure = true;
  }
  return json({ sent: true, ...unsure && { unsure } }, 200, [cookie(BROWSER, browser, Math.max(1, Math.floor((expires - Date.now()) / 1000)))]);
}
async function mailVerify(request, env, log) {
  const { user, body, email, keys, sub } = await mailing(request, env);
  // 数えてから比べる（同時に送っても、1つのコードに試せるのは5回まで）
  const row = await env.DB.prepare(
    `UPDATE login_transactions SET verifier = json_set(verifier, '$.tries', json_extract(verifier, '$.tries') + 1) WHERE ${MAILING} AND json_extract(verifier, '$.tries') < 5 RETURNING verifier`
  ).bind(...keys).first();
  if (!row) throw new HttpError(403, 'confirm_required');
  const code = typeof body.code === 'string' ? body.code.normalize('NFKC').replace(/\s+/g, '') : '', expected = JSON.parse(row.verifier).mail || '';
  if (!/^\d{6}$/.test(code) || !timingSafeEqual(expected, await mailHash(env, user, email, code))) throw new HttpError(400, 'wrong_code');
  // 同時に届いた有効な要求で二重に PATCH・通知されないよう、更新中（used = 6）にロックする。失敗時は used = 2 に戻して再試行できる
  const claimed = await env.DB.prepare(`UPDATE login_transactions SET used = 6 WHERE ${MAILING} AND json_extract(verifier, '$.mail') = ?4 RETURNING state_hash`).bind(...keys, expected).first();
  if (!claimed) throw new HttpError(409, 'busy');
  const release = () => env.DB.prepare('UPDATE login_transactions SET used = 2 WHERE state_hash = ?1 AND used = 6').bind(claimed.state_hash).run();
  let changed = false, old = '';
  const tell = maybe => old && old.toLowerCase() !== email && sendChanged(env, old, maybe).catch(error => log('notice_failed', String(error?.message).slice(0, 80)));
  try {
    const call = await management(env);
    old = await emailOf(call, [sub]);
    try { changed = await changeEmail(env, call, sub, email); }
    catch (error) {
      // はっきり断られたのでなければ、変わっていることも、あとから変わることもある。変わっていれば続け、まだなら、そう書いて前のアドレスに知らせる
      if (/^mgmt_change_4/.test(error?.message)) throw error;
      if ((await emailOf(call, [sub]).catch(() => '')).toLowerCase() !== email) { await tell(true); throw error; }
      changed = true;
    }
    if (!changed) throw new HttpError(409, 'email_in_use');
  } catch (error) {
    await release().catch(() => {});
    throw error;
  }
  await env.DB.prepare('DELETE FROM login_transactions WHERE state_hash = ?1').bind(claimed.state_hash).run();
  await tell(); // 前のアドレスに知らせる。届かなくても、変更は済んでいる
  return json({ changed: true }, 200, [cookie(BROWSER, '', 0)]);
}

// 方法の追加や削除の確認で別の方法を選ぶと、Auth0 にだけ、だれのアカウントでもない利用者が残る。それを消す
// since があれば、それより後に Auth0 で作られた登録だけを消す。前からあるか、作られた時刻が分からなければ残す
async function dropStranger(env, identity, log, since = 0) {
  if (!deletable(env)) return;
  try {
    if (since && !((await userState(await management(env), identity.sub))?.created >= since)) return;
    // Auth0 に聞いている間に、別のタブでその登録が tk.st のアカウントになることがある。だれのものでもないことは、消す直前に確かめる
    const used = await env.DB.prepare('SELECT 1 FROM identities WHERE issuer = ?1 AND sub = ?2').bind(identity.issuer, identity.sub).first();
    if (!used) await deleteAuth0Users(env, [identity.sub]);
  } catch (error) { log('stranger_left', String(error?.message).slice(0, 80)); }
}

const ROUTES = {
  'GET /user/api/session': session,
  'POST /user/api/login': login,
  [`GET ${CALLBACK_PATH}`]: callback,
  'GET /user/api/app/start': appStart,
  [`GET ${APP_PATH}`]: () => appPage(HEADERS),
  [`GET ${CODE_PATH}`]: codeView,
  [`POST ${CODE_PATH}`]: codeAnswer,
  [`GET ${SAVE_PATH}`]: request => savePage(HEADERS, { ja: langIn(request) ? langIn(request) === 'ja' : inJapanese(request) }),
  'POST /user/api/app/token': appExchange,
  'POST /user/api/logout': logout,
  'GET /user/api/devices': devices,
  'POST /user/api/devices/sign-out': signOutDevices,
  'POST /user/api/delete': removeAccount,
  'POST /user/api/totp': totpStart,
  'POST /user/api/totp/verify': totpVerify,
  'POST /user/api/totp/codes': totpCodes,
  'POST /user/api/totp/remove': totpRemove,
  'POST /user/api/codes': makeCodes,
  'POST /user/api/remove': removeMethod,
  'GET /user/api/passkey': passkeyState,
  'POST /user/api/passkey/name': namePasskey,
  'POST /user/api/passkey/new': newPasskey,
  'POST /user/api/passkey/new/verify': verifyPasskey,
  'GET /user/api/passkey/new/done': passkeyMade,
  'POST /user/api/password': setPassword,
  'POST /user/api/password/mail': mailPassword,
  'POST /user/api/email': mailCode,
  'POST /user/api/email/verify': mailVerify,
  'POST /user/api/profile': saveProfile,
  'POST /user/api/meditation': meditation,
  'POST /user/api/achievements': achievements,
  'POST /user/api/kofi': kofi,
  'POST /user/api/sponsors': sponsors,
  'POST /user/api/tip': tip,
  'POST /user/api/tip/verify': tipVerify,
  'GET /user/api/magi/sync': async (request, env) => json(await pull(env, await requireSyncUser(request, env), new URL(request.url))),
  'POST /user/api/magi/sync': async (request, env) => json(await push(env, await requireSyncUser(request, env, { write: true }), request, counter(env))),
};

// アプリの合い鍵で呼べるもの。アカウントの削除などは、ブラウザで本人確認をしてから行う
const APP_ROUTES = ['GET /user/api/session', 'POST /user/api/logout', 'GET /user/api/magi/sync', 'POST /user/api/magi/sync'];

// 事故のあとで調べるための記録。サインインと、アカウントを変える操作の結果を1行ずつ残す（Workers Logs、最長7日）。
// 残すのは、操作と結果の名前、アカウントの内部の ID、接続元の IP アドレスを変えた値だけ。Cookie・URL の中身・コード・メールアドレス・名前・会話は書かない。
// 開くだけの操作と同期は、数が多いので書かない。そのついでに終わらせたサインインは、終わらせた所で書く（action は auto）
const QUIET = ['GET /user/api/session', 'GET /user/api/devices', 'GET /user/api/passkey', `GET ${APP_PATH}`, `GET ${CODE_PATH}`, `GET ${SAVE_PATH}`, 'POST /user/api/meditation', 'POST /user/api/achievements', 'GET /user/api/magi/sync', 'POST /user/api/magi/sync'];
async function record(request, env, requestId, action, response, code) {
  const { user = null, intent, result } = noted.get(request) || {};
  // 画面へ戻すときは、結果の語だけを読む（同じ URL に、アプリへの合図の code も載る）
  const back = /(?:#account=|\/user\/code\?s=)([a-z-]+)/.exec(response.headers.get('Location') || '')?.[1];
  const from = await ipKey(env, request, 'log').then(key => key.slice(4)).catch(() => null);
  emit({ id: requestId, action, intent, result: code || result || back || (response.status < 400 ? 'ok' : 'failed'), status: response.status, user, from, app: fromApp(request) || action === 'POST /user/api/app/token' });
}

// パスキーを作るページ（別のホスト）から呼べるもの。ほかのホストには CORS を開けない
const FROM_PASSKEY = ['/user/api/passkey/new', '/user/api/passkey/new/verify'];
const crossing = (request, env, pathname) => FROM_PASSKEY.includes(pathname) && !!env.PASSKEY_ORIGIN && request.headers.get('Origin') === env.PASSKEY_ORIGIN;
const CROSS = env => ({ 'Access-Control-Allow-Origin': env.PASSKEY_ORIGIN, 'Access-Control-Allow-Credentials': 'true', Vary: 'Origin' });

async function handle(request, env, pathname, ctx) {
  if (request.method === 'OPTIONS') {
    const accepted = preflight(request, env);
    if (accepted) return accepted;
  }
  if (request.headers.get('Origin') === PANEL && !panelRequest(request, env)) return json({ error: 'forbidden_origin' }, 403);
  if (request.method === 'OPTIONS' && crossing(request, env, pathname)) return new Response(null, { status: 204, headers: { ...HEADERS, ...CROSS(env), 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '600' } });
  const requestId = base64url(crypto.getRandomValues(new Uint8Array(9)));
  // 記録するのは段階の名前だけ。Cookie・URL・本文・名前は書かない
  const log = (...words) => console.log(requestId, ...words), action = `${request.method} ${pathname}`;
  const route = Object.hasOwn(ROUTES, action) ? ROUTES[action] : null;
  if (!route) return json({ error: 'not_found' }, 404);
  let response, code = '';
  try {
    // 止めている間は、サインアウト（401）ではなく 503 を返す。アプリは合い鍵を捨てずに待つ
    if (fromApp(request) && !appOpen(env)) throw new HttpError(503, 'login_disabled');
    if (fromApp(request) && !APP_ROUTES.includes(action)) throw new HttpError(403, 'forbidden_origin');
    response = await route(request, env, log, ctx);
  }
  catch (error) {
    const known = error instanceof HttpError;
    code = known ? error.code : 'internal';
    if (!known) console.error(requestId, pathname, String(error?.message).slice(0, 200));
    response = route === codeAnswer ? toCode(env, 'failed', pageIn(request), null, new URL(request.url).searchParams.has('r'), langIn(request))
      : known ? json({ error: code }, error.status)
      : route === codeView ? codePage(HEADERS, { ja: langIn(request) ? langIn(request) === 'ja' : inJapanese(request), broken: true, back: '', status: 500 })
      : route === passkeyMade ? backToPage(env, panelReturn(request, env), 'manage')
      : route === callback ? backToPage(env, new URL(request.url).searchParams.get('state'), 'failed')
      : json({ error: code }, 500);
  }
  if (panelRequest(request, env)) allowPanel(response.headers);
  if (crossing(request, env, pathname)) for (const [name, value] of Object.entries(CROSS(env))) response.headers.set(name, value);
  await care(request, env, action, response, log, ctx);
  if (!QUIET.includes(action)) await record(request, env, requestId, action, response, code);
  return response;
}

// 専用ホストには管理画面またはパスキーを作るページだけを出す。API は tk.st でしか答えない
function elsewhere(request, env, url) {
  if (panelActive(env) && url.origin === PANEL) return panelPage(request, url, HEADERS);
  if (url.origin !== env.PASSKEY_ORIGIN || request.method !== 'GET' || url.pathname !== '/') return json({ error: 'not_found' }, 404);
  return passkeyPage(HEADERS, {
    ja: langIn(request) ? langIn(request) === 'ja' : inJapanese(request),
    home: env.PUBLIC_ORIGIN, panel: panelActive(env) && url.searchParams.get('panel') === '1',
    theme: onlyParam(url.searchParams, 't', FIXED_THEMES),
    accent: onlyParam(url.searchParams, 'a', FIXED_ACCENTS),
  });
}

export default {
  fetch(request, env, ctx) {
    const url = new URL(request.url);
    return url.hostname === new URL(env.PUBLIC_ORIGIN).hostname ? handle(request, env, url.pathname, ctx) : elsewhere(request, env, url);
  },
  async scheduled(event, env) {
    const now = Date.now();
    if (event.cron === RESET_CRON) {
      // 途中でやめた「パスキーを追加」の、預かったトークンを残さない
      await env.DB.prepare("DELETE FROM login_transactions WHERE intent = 'passkey' AND expires_at < ?1").bind(now).run();
      return settleResets(env, now);
    }
    await env.DB.batch([
      env.DB.prepare('DELETE FROM login_transactions WHERE expires_at < ?1').bind(now),
      // 延びる形になる前からのアプリの合い鍵を、次に使うのを待たずに移す（2027年2月には残っていないので、この文は外してよい）
      env.DB.prepare(`UPDATE web_sessions SET expires_at = used_at + ${APP_IDLE} WHERE used_at > ?1 AND expires_at > ?2 AND NOT (${lasting('web_sessions')})
        AND EXISTS (SELECT 1 FROM sync_items d WHERE d.user_id = web_sessions.user_id AND d.app = 'device' AND d.id = web_sessions.secret_hash AND json_extract(d.body, '$.browser') = 'app')`).bind(now - SESSION_IDLE, now),
      env.DB.prepare(`DELETE FROM web_sessions WHERE expires_at < ?1 AND (expires_at > 0 OR used_at < ?3) OR used_at < ?2 AND NOT (${lasting('web_sessions')})`).bind(now, now - SESSION_IDLE, now - TOLD_FOR),
      env.DB.prepare('DELETE FROM counters WHERE day < ?1').bind(utcDay(now - 8 * DAY)),
      // 消した会話の印は、1年で片付ける。入ったことのあるブラウザは、2026-12-28 から覚えないので、残っていれば消す（表を読むのは1回で済ませる）
      // 端末の名前と、サインインの状態は、サインインが終わっていたら片付ける
      env.DB.prepare("DELETE FROM sync_items WHERE body IS NULL AND updated_at < ?1 OR app = 'app-browser' AND updated_at < ?2 OR app = 'browser' OR app IN ('device', 'session') AND NOT EXISTS (SELECT 1 FROM web_sessions WHERE secret_hash = sync_items.id AND expires_at > 0) OR app = 'password' AND id = 'rescue' AND updated_at < ?3 OR app = 'tip' AND updated_at < ?4").bind(now - DELETED_FOR, now - KNOWN_FOR, now - OPEN_FOR, now - MAIL_CODE),
      env.DB.prepare('DELETE FROM tips WHERE created_at < ?1').bind(now - TIP_KEPT),
    ]);
    // 1回の実行で呼べる数に上限がある（Workers の無料プランは、外への通信が50回まで）。1人に多くて5回と、やり直しが要る。いつも失敗する人で詰まらないように、順番は毎回変える
    const { results } = await env.DB.prepare("SELECT id FROM users WHERE status IN ('deleting', 'removing') ORDER BY RANDOM() LIMIT 5").all();
    for (const { id } of results) if (await finishDeletion(env, id, (...words) => console.error('scheduled', ...words))) emit({ action: 'auto', result: 'delete-finished', user: id });
  },
};
