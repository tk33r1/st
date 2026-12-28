// メールのコード（認証アプリを登録した人は、アプリのコードか回復コード。パスキーを使えない人は、回復コード）を入れるページ。パスワードで入った人と、認証アプリを登録した人が通る。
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
  applimit: ['No more tries today. Use a recovery code, or try again tomorrow.', '今日はもう試せません。回復コードを使うか、明日お試しください。', 'bad'],
  failed: ['Something went wrong. Wait a moment and try again.', 'うまくいきませんでした。少し待って、もう一度お試しください。', 'bad'],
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
output { display: block; margin: 0 0 14px; padding: 16px 8px; border: 1px solid #dfe4e8; border-radius: 8px; background: #f5f7f8; font: 600 19px/1.4 ui-monospace, Menlo, Consolas, monospace; text-align: center; user-select: all }
.pair { display: flex; gap: 10px }
.pair .plain { margin: 0; font-size: 14px }
.next { margin-top: 20px }
[hidden] { display: none }
.quit { margin: 14px 0 0; text-align: center; font-size: 14px }
.quit a { color: #505f70 }`;
// 2度押しで、使い終わったコードをもう一度送らない（1度目の答えが捨てられ、期限切れに見える）。戻るで開き直したときは、また押せる
const SCRIPT = `
var busy = false;
addEventListener('submit', function (event) { if (busy) { event.preventDefault(); return; } busy = true; document.querySelectorAll('button').forEach(function (el) { el.setAttribute('aria-disabled', 'true'); }); });
addEventListener('pageshow', function () { busy = false; document.querySelectorAll('button').forEach(function (el) { el.removeAttribute('aria-disabled'); }); });`;

// app は、認証アプリを登録した人。recovery は、その人が回復コードを入れるとき。rescue は、パスキーを使えず、パスワードと回復コードで入る人（app と recovery も付く）。spent は、まちがいが続いて、もう試せないとき
// notice は NOTES の名前。waiting は、コードを待っているか（無ければ、期限切れの案内だけを出す）。coded は、使えるコードをもう送ってあるか、minutes は、それが使える残りの分。back は、やめたときに戻る先。broken は、開けなかったとき
export function codePage(headers, { ja, path, app, recovery, rescue, spent, waiting, coded, minutes, notice, broken, back, status = 200 }) {
  const nonce = randomToken(16), tr = (en, text) => ja ? text : en, note = waiting && !(app && spent) && (notice === 'own' || Object.hasOwn(NOTES, notice)) ? NOTES[notice === 'own' ? coded ? 'many' : 'ownnone' : notice === 'many' && !coded ? 'none' : notice === 'limit' && !recovery ? 'applimit' : notice === 'badrecovery' && rescue ? 'badonly' : notice] : null;
  const title = broken ? tr('This page could not be opened', 'この画面を開けませんでした') : waiting ? app ? spent ? tr('Too many wrong codes', 'まちがいが続きました') : recovery ? tr('Enter a recovery code', '回復コードを入力') : tr('Enter the code from your authenticator app', '認証アプリのコードを入力') : coded ? tr('Enter the code from your email', 'メールのコードを入力') : tr('Confirm it is you', 'ご本人の確認') : tr('This page is no longer valid', 'この画面は使えなくなりました');
  // 同じページを、認証アプリの欄と回復コードの欄で切り替える。戻る先の印（p）は残す
  const other = path + (recovery ? '' : (path.includes('?') ? '&' : '?') + 'r=1');
  const body = waiting && app ? appBody({ tr, path, other, recovery, rescue, spent, note, back }) : waiting ? `
<p class="lead">${coded ? tr('Enter the code to confirm it is you.', 'ご本人か確かめるため、コードを入れてください。') : tr('We need to confirm it is you.', 'ご本人か確かめる必要があります。')}</p>
${note ? `<p class="note ${note[2]}" role="${note[2] === 'bad' ? 'alert' : 'status'}">${tr(note[0], note[1]).replace('{m}', minutes)}</p>` : ''}
${coded ? `<form method="post" action="${path}">
<label for="code">${tr('6-digit code', '6桁のコード')}</label>
<input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="20" required autofocus>
<button>${tr('Continue', '続ける')}</button>
</form>` : ''}
<form method="post" action="${path}"><input type="hidden" name="send" value="1"><button class="plain">${coded ? tr('Send a new code', 'コードを送り直す') : tr('Send a code', 'コードを送る')}</button></form>
<p class="foot">${coded ? tr('Not there? Check your spam folder. ', '届かないときは、迷惑メールを見てください。') : ''}${tr('Can’t open your email? <a href="/contact/">Contact us</a>.',
    'メールを開けないときは、<a href="/contact/">お問い合わせ</a>ください。')}</p>
<p class="quit"><a href="${back}">${tr('Cancel', 'サインインをやめる')}</a></p>` : `
<p class="lead">${broken ? tr('Wait a moment and try again.', '少し待って、もう一度お試しください。') : tr('Sign in again.', 'もう一度サインインしてください。')}</p>
<a class="button" href="${back}">${broken ? tr('Try again', 'もう一度開く') : tr('Go back', '戻る')}</a>`;
  return shell(headers, { ja, nonce, title, body, script: SCRIPT, status });
}
const shell = (headers, { ja, nonce, title, heading = title, body, script, status = 200 }) => new Response(`<!doctype html>
<html lang="${ja ? 'ja' : 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} - tk.st</title>
<style nonce="${nonce}">${STYLE}</style></head><body><main>
<h1>${heading}</h1>${body}
</main><script nonce="${nonce}">${script}</script></body></html>`, { status, headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8',
    // no-referrer のままだと、このフォームの Origin が null になり、送信元を確かめられない
    'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'` } });


// パスキーの回復コードを、1回だけ見せるページ。アクセス解析のあるトップページには出さない。コードはこの応答の中だけにあり、保存しないので、読み直すと出ない。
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
var code = document.querySelector('output'), copy = document.querySelector('.copy'), file = document.querySelector('.file');
if (copy) copy.addEventListener('click', function () { var tell = function (key) { copy.textContent = copy.dataset[key]; }; (navigator.clipboard ? navigator.clipboard.writeText(code.textContent) : Promise.reject()).then(function () { tell('done'); }, function () { tell('failed'); }); });
if (file) file.addEventListener('click', function () { var link = document.createElement('a'), url = URL.createObjectURL(new Blob([file.dataset.text], { type: 'text/plain;charset=utf-8' })); link.href = url; link.download = 'tk-st-recovery-codes.txt'; document.body.append(link); link.click(); link.remove(); setTimeout(function () { URL.revokeObjectURL(url); }, 10000); });`;
// left は、アプリへ戻れる残りの時間（ミリ秒）
export function savePage(headers, { ja, code, next, used, left }) {
  const minutes = left && Math.floor(left / 60_000);
  const nonce = randomToken(16), tr = (en, text) => ja ? text : en, title = code ? tr('Save your recovery code', '回復コードを保存してください') : tr('This code can’t be shown again', 'このコードは、もう表示できません');
  const how = tr('To use it, set a new password from “Can’t sign in to your account?”, sign in with it, then enter this code.', '使うときは、サインインの画面の「アカウントにサインインできませんか？」からパスワードを決め直して入り、このコードを入れます。');
  return shell(headers, { ja, nonce, title, heading: title.replace('コードを保存', 'コードを<wbr>保存').replace('コードは、もう', 'コードは、<wbr>もう').replace('もう表示', 'もう<wbr>表示'), script: SAVE_SCRIPT, body: code ? `
<p class="lead">${used ? tr('The code you just used no longer works. This is your new one.', 'いま使ったコードは、もう使えません。新しいコードに替えてください。') : tr('It gets you back in once if you lose your passkey.', 'パスキーを失くしたときに、1回だけ使えます。')}</p>
<output class="code" translate="no">${escaped(code)}</output>
<div class="pair"><button type="button" class="plain copy" data-done="${tr('Copied', 'コピーしました')}" data-failed="${tr('Could not copy', 'コピーできませんでした')}">${tr('Copy', 'コピー')}</button><button type="button" class="plain file" data-text="${escaped([tr('tk.st recovery code', 'tk.st の回復コード'), how, '', code, ''].join('\n'))}">${tr('Save as a file', 'ファイルに保存')}</button></div>
<p class="foot">${tr('It is shown only now. Keep it somewhere other than the device that has your passkey. ', '表示は今回だけです。パスキーのある端末とは別の場所に保存してください。')}${how}${minutes ? tr(` Return to the app within ${minutes} minutes.`, `アプリへは、${minutes}分以内に戻ってください。`) : ''}</p>
<a class="button next" data-left="${left || 600_000}" href="${escaped(next)}">${tr('I saved it', '保存しました')}</a>` : `
<p class="lead">${tr('If you did not save it, make a new one in Manage account.', '保存していなければ、「アカウントの管理」で作り直してください。')}</p>
<a class="button on" hidden>${tr('Continue signing in', 'サインインを続ける')}</a>
<p class="more"><a href="/account/#account=manage">${tr('Open Manage account', 'アカウントの管理を開く')}</a></p>` });
}

const appBody = ({ tr, path, other, recovery, rescue, spent, note, back }) => spent ? `
<p class="lead">${tr('Go back and sign in again.', '戻って、もう一度サインインしてください。')}</p>
<a class="button" href="${back}">${tr('Go back', '戻る')}</a>` : `
<p class="lead">${rescue ? tr('You have a passkey, so your password alone is not enough. Enter a recovery code you saved.', 'パスキーがあるので、パスワードだけでは入れません。保存した回復コードを入れてください。')
    : recovery ? tr('Use one of the codes you saved when you added your app.', '認証アプリの登録時に保存したコードを、1つ入れてください。')
    : tr('This browser is new to us, so please confirm it is you.', '初めてのブラウザなので、ご本人か確かめます。')}</p>
${note ? `<p class="note ${note[2]}" role="${note[2] === 'bad' ? 'alert' : 'status'}">${tr(note[0], note[1])}</p>` : ''}
<form method="post" action="${path}">
${recovery ? `<label for="code">${tr('Recovery code', '回復コード')}</label>
<input id="code" class="long" name="recovery" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="40" placeholder="xxxx-xxxx-xxxx-xxxx" required autofocus>` : `<label for="code">${tr('6-digit code', '6桁のコード')}</label>
<input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="20" required autofocus>`}
<button>${tr('Continue', '続ける')}</button>
</form>
${rescue ? '' : `<p class="more"><a href="${other}">${recovery ? tr('Use your authenticator app', '認証アプリを使う') : tr('Use a recovery code', '回復コードを使う')}</a></p>`}
${recovery ? `<p class="foot">${tr('No recovery code? <a href="/contact/">Contact us</a>.', '回復コードも無いときは、<a href="/contact/">お問い合わせ</a>ください。')}</p>`
    : note ? `<p class="foot">${tr('Still not working? Check that your phone sets its time automatically.', '続くときは、スマートフォンの時刻が自動設定かを確かめてください。')}</p>` : ''}
<p class="quit"><a href="${back}">${tr('Cancel', 'サインインをやめる')}</a></p>`;
