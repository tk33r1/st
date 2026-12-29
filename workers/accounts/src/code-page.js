// メールのコード（認証アプリを登録した人は、アプリのコードかリカバリーコード。パスキーを使えない人は、リカバリーコード）を入れるページ。パスワードで入った人と、認証アプリを登録した人と、未確認のパスキーが残っている人（本人確認でも）が通る。
// サイトからも、MAGI の Web アプリからも、Android アプリ（端末のブラウザ）からも、同じこのページを使う。
// Auth0 の画面の続きなので、色と形はそちら（tk.st のライト）に合わせる。アクセス解析も外部の資産も読まない。
import { randomToken } from './util.js';

export const SAVE_PATH = '/user/recovery';

// 知らせ。[英語, 日本語, 色]
const NOTES = {
  sent: ['We sent a code to your email. It works for {m} minutes.', '登録したメールアドレスにコードを送りました。{m}分以内に入れてください。', 'ok'],
  unsure: ['The code may not have been sent. If it does not arrive, send it again.', 'コードを送れなかったかもしれません。届かなければ、送り直してください。', 'bad'],
  unsent: ['The code could not be sent. Wait a moment and send it again.', 'コードを送れませんでした。少し待って、送り直してください。', 'bad'],
  many: ['No more codes today. The last one works for {m} more minutes.', '今日はもう送れません。最後に届いたコードは、あと{m}分使えます。', 'bad'],
  late: ['Time is almost up. Go back and sign in again.', '時間切れが近いので、送れません。もう一度サインインしてください。', 'bad'],
  none: ['No more codes today. Use another method, or try again tomorrow.', '今日はもう送れません。ほかの方法で入るか、明日お試しください。', 'bad'],
  ownnone: ['No more codes today. Use another method, or try again tomorrow. If you did not ask for them, set a new password and you can get a code right away.', '今日はもう送れません。ほかの方法で入るか、明日お試しください。送った覚えがなければ、パスワードを決め直すと、すぐに送れます。', 'bad'],
  wrong: ['That code is not right. Use the newest email.', 'コードが違います。最後に届いたメールのコードを入れてください。', 'bad'],
  spent: ['Too many wrong codes. Send a new one.', 'まちがいが続きました。新しいコードを送ってください。', 'bad'],
  badapp: ['That code is wrong or already used. Enter the next one.', 'コードが違うか、使用済みです。次のコードを入れてください。', 'bad'],
  badrecovery: ['That recovery code is wrong or already used. Enter another one.', 'コードが違うか、使用済みです。別のコードを入れてください。', 'bad'],
  badonly: ['That recovery code is wrong or already used. Check it and enter it again.', 'コードが違うか、使用済みです。確かめて、もう一度入れてください。', 'bad'],
  limit: ['Too many codes were tried today. Use another sign-in method, or try again tomorrow.', '今日はもう試せません。ほかの方法で入るか、明日お試しください。', 'bad'],
  blocked: ['Recovery codes were turned off after too many wrong entries. Sign in another way.', 'まちがいが続いたため、リカバリーコードを止めました。ほかの方法で入ってください。', 'bad'],
  lastcode: ['This is your last recovery code. Use it at https://tk.st/ in your browser, not in the app, so you can remove the passkey you lost.', '残りのコードは1つです。失くしたパスキーを外せるように、アプリではなく、ブラウザで https://tk.st/ を開いて使ってください。', 'bad'],
  applimit: ['No more tries today. Use a recovery code, or try again tomorrow.', '今日はもう試せません。リカバリーコードを使うか、明日お試しください。', 'bad'],
  failed: ['Something went wrong. Wait a moment and try again.', 'うまくいきませんでした。少し待って、もう一度お試しください。', 'bad'],
};
// 本人確認の途中のとき。もうサインインしているので、「入る」「サインインする」と言わない
const VERIFY_NOTES = {
  late: ['Time is almost up. Go back and start again.', '時間切れが近いので、送れません。戻って、始めからやり直してください。', 'bad'],
  none: ['No more codes today. Confirm with another method, or try again tomorrow.', '今日はもう送れません。ほかの方法で確かめるか、明日お試しください。', 'bad'],
  limit: ['Too many codes were tried today. Confirm with another method, or try again tomorrow.', '今日はもう試せません。ほかの方法で確かめるか、明日お試しください。', 'bad'],
  blocked: ['Recovery codes were turned off after too many wrong entries. Confirm another way.', 'まちがいが続いたため、リカバリーコードを止めました。ほかの方法で確かめてください。', 'bad'],
};

const STYLE = `
:root { color-scheme: light }
* { box-sizing: border-box }
body { display: grid; place-items: center; min-height: 100vh; min-height: 100dvh; margin: 0; padding: 24px 16px; background: #f5f7f8; color: #172331; font: 15px/1.7 system-ui, -apple-system, "Hiragino Sans", "Noto Sans JP", sans-serif }
main { width: 100%; max-width: 400px; padding: 36px 32px 28px; border-radius: 14px; background: #fff; box-shadow: 0 12px 40px rgba(23, 35, 49, .1) }
h1 { word-break: keep-all; overflow-wrap: anywhere; margin: 0 0 8px; font-size: 22px; line-height: 1.4; text-align: center; text-wrap: balance }
p { margin: 0 0 16px }
.lead { color: #505f70; text-align: center; word-break: keep-all; overflow-wrap: anywhere }
.note { padding: 10px 14px; border-radius: 8px; background: #dcf4e8; font-size: 14px }
.note.bad { background: #fdecec; color: #991b1b }
label { display: block; margin-bottom: 6px; font-size: 14px; font-weight: 600 }
input { display: block; width: 100%; height: 52px; margin-bottom: 14px; border: 1px solid #7d8995; border-radius: 8px; background: #fff; color: inherit; font: 600 24px/1 ui-monospace, Menlo, Consolas, monospace; letter-spacing: .3em; text-align: center }
button, .button { display: block; width: 100%; padding: 12px; border: 0; border-radius: 8px; background: #08734f; color: #fff; font: inherit; font-size: 16px; font-weight: 600; text-align: center; text-decoration: none; cursor: pointer }
button.plain { margin-top: 10px; border: 1px solid #dfe4e8; background: #fff; color: #172331 }
button[aria-disabled="true"] { opacity: .6; cursor: default }
input:focus-visible, button:focus-visible, a:focus-visible { outline: 3px solid #08734f; outline-offset: 2px }
.foot { margin: 20px 0 0; color: #505f70; font-size: 13px }
.foot a { color: #08734f }
.more { margin: 16px 0 0; text-align: center; font-size: 14px }
.more a { color: #08734f }
input.long { padding: 0 8px; font-size: 16px; letter-spacing: .04em }
.code { display: flex; align-items: center; border: 1px solid #dfe4e8; border-radius: 8px; background: #f5f7f8 }
output { flex: 1; min-width: 0; padding: 14px 0 14px 16px; font: 600 18px/1.4 ui-monospace, Menlo, Consolas, monospace; user-select: all; overflow-wrap: anywhere }
.copy { flex: none; width: 48px; height: 48px; padding: 14px; background: none; color: #505f70 }
.copy svg { display: block; width: 20px; height: 20px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round }
.copy .ok, .copy[data-state="done"] .off { display: none }
.copy[data-state="done"] .ok { display: block; color: #08734f }
.told { margin: 6px 0 0; min-height: 20px; color: #505f70; font-size: 13px; line-height: 20px; text-align: center }
.next { margin-top: 10px }
.rows { border: 1px solid #dfe4e8; border-radius: 8px; overflow: hidden }
.rows button { display: flex; align-items: center; gap: 14px; min-height: 68px; padding: 10px 14px 10px 16px; border-radius: 0; background: none; color: inherit; text-align: left }
.rows button + button { border-top: 1px solid #dfe4e8 }
.rows button:focus-visible { outline-offset: -3px }
.rows span { flex: 1; min-width: 0; line-height: 1.45 }
.rows b { display: block; font-size: 15px; font-weight: 600 }
.rows small { display: block; color: #505f70; font-size: 13px; font-weight: 400 }
.rows svg { flex: none; width: 24px; height: 24px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round }
.rows .go { width: 18px; height: 18px; color: #7d8995 }
@media (hover: hover) { .rows button:hover { background: #f5f7f8 } }
[hidden] { display: none }
.quit { margin: 14px 0 0; text-align: center; font-size: 14px }
.quit a { color: #505f70 }`;
// 2度押しで、使い終わったコードをもう一度送らない（1度目の答えが捨てられ、期限切れに見える）。戻るで開き直したときは、また押せる
const SCRIPT = `
var busy = false;
addEventListener('submit', function (event) { if (busy) { event.preventDefault(); return; } busy = true; document.querySelectorAll('button').forEach(function (el) { el.setAttribute('aria-disabled', 'true'); }); });
addEventListener('pageshow', function () { busy = false; document.querySelectorAll('button').forEach(function (el) { el.removeAttribute('aria-disabled'); }); });`;

// app は、認証アプリを登録した人。recovery は、その人がリカバリーコードを入れるとき。rescue は、パスキーがあるのに、パスワードで入ってきた人（app も付く）。先にパスキーをすすめ、「リカバリーコードを使う」を押したら recovery も付く。ten は、認証アプリの10個を使う人。spent は、まちがいが続いて、もう試せないとき
// auth は、Auth0 のアドレス（「パスキーで続ける」の移る先）。next は、コードが合ったあとに移る別のホスト（パスキーを作るページ）。notice は NOTES の名前。waiting は、コードを待っているか（無ければ、期限切れの案内だけを出す）。coded は、使えるコードをもう送ってあるか、minutes は、それが使える残りの分。back は、やめたときに戻る先。broken は、開けなかったとき。
// verify は、サインインではなく、本人確認の途中のとき（unsure は未確認のパスキーがある、unknown はあるか分からない）
export function codePage(headers, { ja, path, app, recovery, rescue, ten, spent, waiting, coded, minutes, notice, broken, back, auth, next, verify, status = 200 }) {
  const nonce = randomToken(16), tr = (en, text) => ja ? text : en, named = waiting && (!(app && spent) || notice === 'blocked') && (notice === 'own' || Object.hasOwn(NOTES, notice)) ? notice === 'own' ? coded ? 'many' : 'ownnone' : notice === 'many' && !coded ? 'none' : notice === 'limit' && !recovery ? 'applimit' : notice === 'badrecovery' && rescue && !ten ? 'badonly' : notice : '';
  const note = named ? verify && VERIFY_NOTES[named] || NOTES[named] : null, quit = verify ? tr('Cancel', 'やめる') : tr('Cancel', 'サインインをやめる');
  const why = verify === 'unsure' ? tr('You have a passkey we haven’t confirmed. ', '未確認のパスキーがあるので、') : '';
  const title = broken ? tr('This page could not be opened', 'この画面を開けませんでした') : waiting ? app ? spent ? tr('Too many wrong codes', 'まちがいが続きました') : rescue && !recovery ? tr('Verify your identity', '本人確認') : recovery ? tr('Enter a recovery code', 'リカバリーコードを入力') : tr('Enter the code from your authenticator app', '認証アプリのコードを入力') : coded ? tr('Enter the code from your email', 'メールのコードを入力') : tr('Confirm it is you', 'ご本人の確認') : tr('This page is no longer valid', 'この画面は使えなくなりました');
  // 同じページを、認証アプリの欄とリカバリーコードの欄で切り替える。戻る先の印（p）は残す
  const coding = path + (path.includes('?') ? '&' : '?') + 'r=1', other = recovery ? path : coding;
  const body = waiting && app ? appBody({ tr, path: recovery ? coding : path, other, recovery, rescue, ten, spent, note, back, verify, why, quit }) : waiting ? `
<p class="lead">${why}${coded ? tr('Enter the code to confirm it is you.', 'ご本人か確かめるため、コードを入れてください。') : tr('We need to confirm it is you.', 'ご本人か確かめる必要があります。')}</p>
${note ? `<p class="note ${note[2]}" role="${note[2] === 'bad' ? 'alert' : 'status'}">${tr(note[0], note[1]).replace('{m}', minutes)}</p>` : ''}
${coded ? `<form method="post" action="${path}">
<label for="code">${tr('6-digit code', '6桁のコード')}</label>
<input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="20" required autofocus>
<button>${tr('Continue', '続ける')}</button>
</form>` : ''}
<form method="post" action="${path}"><input type="hidden" name="send" value="1"><button class="plain">${coded ? tr('Send a new code', 'コードを送り直す') : tr('Send a code', 'コードを送る')}</button></form>
<p class="foot">${coded ? tr('Not there? Check your spam folder. ', '届かないときは、迷惑メールを見てください。') : ''}${tr('Can’t open your email? <a href="/contact/">Contact us</a>.',
    'メールを開けないときは、<a href="/contact/">お問い合わせ</a>ください。')}</p>
<p class="quit"><a href="${back}">${quit}</a></p>` : `
<p class="lead">${broken ? tr('Wait a moment and try again.', '少し待って、もう一度お試しください。') : verify ? tr('Start again.', '始めからやり直してください。') : tr('Sign in again.', 'もう一度サインインしてください。')}</p>
<a class="button" href="${back}">${broken ? tr('Try again', 'もう一度開く') : tr('Go back', '戻る')}</a>`;
  return shell(headers, { ja, nonce, title, body, script: SCRIPT, status, to: waiting && rescue && auth ? ' ' + new URL(auth).origin : waiting && next ? ' ' + next : '' });
}
// to は、フォームのあとに移る先。Chrome は、form-action に無い先への移動を止める。calls は、スクリプトが呼ぶ先
export const shell = (headers, { ja, nonce, title, heading = title, body, script, status = 200, to = '', calls = '' }) => new Response(`<!doctype html>
<html lang="${ja ? 'ja' : 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} - tk.st</title>
<style nonce="${nonce}">${STYLE}</style></head><body><main>
<h1>${heading}</h1>${body}
</main><script nonce="${nonce}">${script}</script></body></html>`, { status, headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8',
    // no-referrer のままだと、このフォームの Origin が null になり、送信元を確かめられない
    'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; ${calls ? `connect-src ${calls}; ` : ''}base-uri 'none'; form-action 'self'${to}; frame-ancestors 'none'` } });


// パスキーのリカバリーコードを、1回だけ見せるページ。アクセス解析のあるトップページには出さない。コードはこの応答の中だけにあり、保存しないので、読み直すと出ない。
// next は、保存したあとに進む先（サインインを始めた画面。アプリなら、合図の付いた戻り先）。used は、いま使ったコードの代わりに出すとき。code が無ければ、もう出せないことを伝える
const escaped = text => text.replace(/[&<>"]/g, letter => `&#${letter.charCodeAt(0)};`);
// 読み直しても、サインインの続き（始めた画面への戻り先）は、このタブの中に、合図が切れるまで控えてあるので進める。コードは控えない
const SAVE_SCRIPT = `
history.replaceState(null, '', '${SAVE_PATH}?l=' + document.documentElement.lang);
var key = 'tk.recovery.next', next = document.querySelector('.next'), leaving = false;
if (next) {
  try { sessionStorage.setItem(key, JSON.stringify({ url: next.href, until: Date.now() + Number(next.dataset.left) })); } catch (_) {}
  next.addEventListener('click', function () { leaving = true; try { sessionStorage.removeItem(key); } catch (_) {} });
  addEventListener('beforeunload', function (event) { if (!leaving) event.preventDefault(); });
} else try {
  var kept = JSON.parse(sessionStorage.getItem(key)), on = document.querySelector('.on');
  if (kept && Date.now() < kept.until && new URL(kept.url).origin === location.origin) { on.href = kept.url; on.hidden = false; on.addEventListener('click', function () { sessionStorage.removeItem(key); }); }
} catch (_) {}
// アプリへ戻れる残りが3分になったら出す。裏にいる間はタイマーが止まることがあるので、戻ったときにも見直す
var limit = document.querySelector('.limit'), end = limit && Date.now() + Number(next.dataset.left);
function remain() { var left = end - Date.now(); limit.hidden = left > 180000; var text = left >= 60000 ? limit.dataset.left.replace('{m}', Math.floor(left / 60000)) : left > 0 ? limit.dataset.soon : limit.dataset.over; if (limit.textContent !== text) limit.textContent = text; }
if (limit) { remain(); setInterval(remain, 10000); addEventListener('visibilitychange', remain); addEventListener('pageshow', remain); }
var code = document.querySelector('output'), copy = document.querySelector('.copy'), told = document.querySelector('.told'), back;
if (copy) copy.addEventListener('click', function () {
  var tell = function (state) { clearTimeout(back); copy.dataset.state = state; told.textContent = copy.dataset[state]; if (state === 'done') back = setTimeout(function () { delete copy.dataset.state; told.textContent = ''; }, 2000); };
  (navigator.clipboard ? navigator.clipboard.writeText(code.textContent) : Promise.reject()).then(function () { tell('done'); }, function () { getSelection().selectAllChildren(code); tell('failed'); });
});`;
// left は、アプリへ戻れる残りの時間（ミリ秒）
export function savePage(headers, { ja, code, next, used, left }) {
  const nonce = randomToken(16), tr = (en, text) => ja ? text : en, title = code ? tr('Your recovery code', 'リカバリーコード') : tr('This code can’t be shown again', 'このコードは、もう表示できません');
  // 形は、Auth0 などのリカバリーコードの画面に合わせる。短い説明、コードと、その横のコピーのアイコン、続けるボタン
  return shell(headers, { ja, nonce, title, heading: title.replace('コードは、もう', 'コードは、<wbr>もう').replace('もう表示', 'もう<wbr>表示'), script: SAVE_SCRIPT, body: code ? `
<p class="lead">${used ? tr('This replaces the code you just used. It won’t be shown again, so save it somewhere safe.', '使ったコードの代わりです。<wbr>再表示できないので、<wbr>安全な場所に保存してください。')
    : tr('Use it if you lose your passkey. It won’t be shown again, so save it somewhere safe.', 'パスキーを失くしたときに使います。<wbr>再表示できないので、<wbr>安全な場所に保存してください。')}</p>
<div class="code"><output translate="no">${escaped(code)}</output><button type="button" class="copy" aria-label="${tr('Copy recovery code', 'リカバリーコードをコピー')}" data-done="${tr('Copied', 'コピーしました')}" data-failed="${tr('Could not copy. Select the code to copy it.', 'コピーできませんでした。コードを選んでコピーしてください。')}">
<svg class="off" aria-hidden="true" viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg><svg class="ok" aria-hidden="true" viewBox="0 0 24 24"><path d="m5 13 4 4L19 7"/></svg></button></div>
<p class="told" role="status"></p>${left ? `
<p class="lead limit" role="status" data-left="${tr('Continue within {m} min.', '{m}分以内に続けてください。')}" data-soon="${tr('Continue now. Less than 1 min left.', 'あと1分もありません。続けてください。')}" data-over="${tr('Time is up. Go back to the app and sign in again.', '時間切れです。アプリに戻って、もう一度サインインしてください。')}" hidden></p>` : ''}
<a class="button next" data-left="${left || 600_000}" href="${escaped(next)}">${tr('Continue', '続ける')}</a>` : `
<p class="lead">${tr('If you did not save it, make a new one in Manage account.', '保存していなければ、「アカウントの管理」で作り直してください。')}</p>
<a class="button on" hidden>${tr('Continue signing in', 'サインインを続ける')}</a>
<p class="more"><a href="/account/#account=manage">${tr('Open Manage account', 'アカウントの管理を開く')}</a></p>` });
}

const appBody = ({ tr, path, other, recovery, rescue, ten, spent, note, back, verify, why, quit }) => spent ? `
${note ? `<p class="note bad" role="alert">${tr(note[0], note[1])}</p>` : ''}
<p class="lead">${verify ? tr('Go back and start again.', '戻って、始めからやり直してください。') : tr('Go back and sign in again.', '戻って、もう一度サインインしてください。')}</p>
<a class="button" href="${back}">${tr('Go back', '戻る')}</a>` : rescue && !recovery ? `
<p class="lead">${tr('Use your passkey to verify your identity.', 'パスキーで本人確認をしてください。')}</p>
${note ? `<p class="note ${note[2]}" role="${note[2] === 'bad' ? 'alert' : 'status'}">${tr(note[0], note[1])}</p>` : ''}
<form method="post" action="${path}"><button name="passkey" value="1">${tr('Continue with a passkey', 'パスキーで続ける')}</button></form>
<p class="more"><a href="${other}">${tr('Use a recovery code', 'リカバリーコードを使う')}</a></p>
<p class="quit"><a href="${back}">${quit}</a></p>` : `
<p class="lead">${rescue && !ten ? tr('Enter the code you saved when you created your passkey.', 'パスキーを作ったときに保存したコードを<wbr>入力してください。')
    : recovery ? tr('Use one of the codes you saved when you added your app.', '認証アプリの登録時に保存したコードを、1つ入れてください。')
    : verify ? why + tr('Enter the code to confirm it is you.', 'ご本人か確かめるため、コードを入れてください。')
    : tr('This browser is new to us, so please confirm it is you.', '初めてのブラウザなので、ご本人か確かめます。')}</p>
${note ? `<p class="note ${note[2]}" role="${note[2] === 'bad' ? 'alert' : 'status'}">${tr(note[0], note[1])}</p>` : ''}
<form method="post" action="${path}">
${recovery ? `<label for="code">${tr('Recovery code', 'リカバリーコード')}</label>
<input id="code" class="long" name="recovery" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="40" placeholder="xxxx-xxxx-xxxx-xxxx" required autofocus>` : `<label for="code">${tr('6-digit code', '6桁のコード')}</label>
<input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="20" required autofocus>`}
<button>${tr('Continue', '続ける')}</button>
</form>
<p class="more"><a href="${other}">${rescue ? tr('Use a passkey', 'パスキーを使う') : recovery ? tr('Use your authenticator app', '認証アプリを使う') : tr('Use a recovery code', 'リカバリーコードを使う')}</a></p>
${recovery ? `<p class="foot">${tr('No recovery code? <a href="/contact/">Contact us</a>.', 'コードが無いときは、<a href="/contact/">お問い合わせ</a>ください。')}</p>`
    : note ? `<p class="foot">${tr('Still not working? Check that your phone sets its time automatically.', '続くときは、スマートフォンの時刻が自動設定かを確かめてください。')}</p>` : ''}
<p class="quit"><a href="${back}">${quit}</a></p>`;
