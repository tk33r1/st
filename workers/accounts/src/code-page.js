// メールのコード（認証アプリを登録した人は、アプリのコードか回復コード）を入れるページ。パスワードで入った人が、初めてのブラウザのときだけ通る。
// サイトからも、MAGI の Web アプリからも、Android アプリ（端末のブラウザ）からも、同じこのページを使う。
// Auth0 の画面の続きなので、色と形はそちら（tk.st のライト）に合わせる。アクセス解析も外部の資産も読まない。
import { randomToken } from './util.js';

// 知らせ。[英語, 日本語, 色]
const NOTES = {
  sent: ['We sent a code to your email address. It works for {m} minutes.', '登録したメールアドレスに、コードを送りました。{m}分以内に入れてください。', 'ok'],
  unsure: ['We could not check whether the code was sent. If it does not arrive, send it again.', 'コードを送れたかを確かめられませんでした。届かなければ、送り直してください。', 'bad'],
  unsent: ['The code could not be sent. Wait a moment and send it again.', 'コードを送れませんでした。少し待って、送り直してください。', 'bad'],
  many: ['No more codes can be sent today. The newest code you received still works for {m} minutes.', '今日はもうコードを送れません。前に届いた、いちばん新しいコードは、あと{m}分使えます。', 'bad'],
  late: ['There is not enough time left to send a new code. Go back and sign in again.', '残り時間が少ないので、新しいコードは送れません。戻って、もう一度サインインしてください。', 'bad'],
  none: ['No codes can be sent today. Use another sign-in method, or try again tomorrow.', '今日はもうコードを送れません。ほかの方法で入るか、明日お試しください。', 'bad'],
  wrong: ['That code is not right. Use the newest email.', 'コードが違います。いちばん新しいメールのコードを入れてください。', 'bad'],
  spent: ['Too many wrong codes. Send a new one.', 'まちがいが続いたので、このコードは使えなくなりました。新しいコードを送ってください。', 'bad'],
  badapp: ['That code is wrong or already used. Enter the one your app shows now, or wait for the next one.', 'コードが違うか、もう使ったものです。いまアプリに出ているコードか、次に変わったコードを入れてください。', 'bad'],
  badrecovery: ['That recovery code is wrong or already used. Enter another one.', '回復コードが違うか、もう使ったものです。別の回復コードを入れてください。', 'bad'],
  limit: ['Too many codes were tried today. Use another sign-in method, or try again tomorrow.', '今日はもう試せません。ほかの方法で入るか、明日お試しください。', 'bad'],
  applimit: ['Too many app codes were tried today. Use a recovery code, or try again tomorrow.', '認証アプリのコードは、今日はもう試せません。回復コードを使うか、明日お試しください。', 'bad'],
  failed: ['Something went wrong. Wait a moment and try again.', 'うまくいきませんでした。少し待って、もう一度お試しください。', 'bad'],
};

const STYLE = `
:root { color-scheme: light }
* { box-sizing: border-box }
body { display: grid; place-items: center; min-height: 100vh; min-height: 100dvh; margin: 0; padding: 24px 16px; background: #f5f7f8; color: #172331; font: 15px/1.7 system-ui, -apple-system, "Hiragino Sans", "Noto Sans JP", sans-serif }
main { width: 100%; max-width: 400px; padding: 36px 32px 28px; border-radius: 14px; background: #fff; box-shadow: 0 12px 40px rgba(23, 35, 49, .1) }
h1 { margin: 0 0 8px; font-size: 22px; line-height: 1.4; text-align: center; text-wrap: balance }
p { margin: 0 0 16px }
.lead { color: #505f70; text-align: center }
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
.quit { margin: 14px 0 0; text-align: center; font-size: 14px }
.quit a { color: #505f70 }`;
// 2度押しで、使い終わったコードをもう一度送らない（1度目の答えが捨てられ、期限切れに見える）。戻るで開き直したときは、また押せる
const SCRIPT = `
var busy = false;
addEventListener('submit', function (event) { if (busy) { event.preventDefault(); return; } busy = true; document.querySelectorAll('button').forEach(function (el) { el.setAttribute('aria-disabled', 'true'); }); });
addEventListener('pageshow', function () { busy = false; document.querySelectorAll('button').forEach(function (el) { el.removeAttribute('aria-disabled'); }); });`;

// app は、認証アプリを登録した人。recovery は、その人が回復コードを入れるとき。spent は、まちがいが続いて、もう試せないとき
// notice は NOTES の名前。waiting は、コードを待っているか（無ければ、期限切れの案内だけを出す）。coded は、使えるコードをもう送ってあるか、minutes は、それが使える残りの分。back は、やめたときに戻る先。broken は、開けなかったとき
export function codePage(headers, { ja, path, app, recovery, spent, waiting, coded, minutes, notice, broken, back, status = 200 }) {
  const nonce = randomToken(16), tr = (en, text) => ja ? text : en, note = waiting && !(app && spent) && Object.hasOwn(NOTES, notice) ? NOTES[notice === 'many' && !coded ? 'none' : notice === 'limit' && !recovery ? 'applimit' : notice] : null;
  const title = broken ? tr('This page could not be opened', 'この画面を開けませんでした') : waiting ? app ? spent ? tr('Too many wrong codes', 'まちがいが続きました') : recovery ? tr('Enter a recovery code', '回復コードを入力') : tr('Enter the code from your authenticator app', '認証アプリのコードを入力') : tr('Enter the code from your email', 'メールのコードを入れてください') : tr('This page is no longer valid', 'この画面は使えなくなりました');
  // 同じページを、認証アプリの欄と回復コードの欄で切り替える。戻る先の印（p）は残す
  const other = path + (recovery ? '' : (path.includes('?') ? '&' : '?') + 'r=1');
  const body = waiting && app ? appBody({ tr, path, other, recovery, spent, note, back }) : waiting ? `
<p class="lead">${tr('This is your first time signing in from this browser, so we need to check it is you.', 'このブラウザからは初めてのサインインなので、ご本人かを確かめます。')}</p>
${note ? `<p class="note ${note[2]}" role="${note[2] === 'bad' ? 'alert' : 'status'}">${tr(note[0], note[1]).replace('{m}', minutes)}</p>` : ''}
${coded ? `<form method="post" action="${path}">
<label for="code">${tr('6-digit code', '6桁のコード')}</label>
<input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="20" required autofocus>
<button>${tr('Continue', '続ける')}</button>
</form>` : ''}
<form method="post" action="${path}"><input type="hidden" name="send" value="1"><button class="plain">${coded ? tr('Send a new code', 'コードを送り直す') : tr('Send a code', 'コードを送る')}</button></form>
<p class="foot">${tr('If it does not arrive, check your spam folder. If you cannot open that mailbox, go back and use another sign-in method, or <a href="/contact/">contact us</a>.',
    '届かないときは、迷惑メールも確かめてください。メールを見られないときは、戻ってほかの方法で入るか、<a href="/contact/">お問い合わせ</a>ください。')}</p>
<p class="quit"><a href="${back}">${tr('Cancel', 'サインインをやめる')}</a></p>` : `
<p class="lead">${broken ? tr('Wait a moment and try again.', '少し待って、もう一度お試しください。') : tr('Too much time passed, your password was changed, or another sign-in was started. Sign in again.', '時間がたったか、パスワードを変えたか、別のサインインを始めたためです。もう一度サインインしてください。')}</p>
<a class="button" href="${back}">${broken ? tr('Try again', 'もう一度開く') : tr('Go back', '戻る')}</a>`;
  return new Response(`<!doctype html>
<html lang="${ja ? 'ja' : 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} - tk.st</title>
<style nonce="${nonce}">${STYLE}</style></head><body><main>
<h1>${title}</h1>${body}
</main><script nonce="${nonce}">${SCRIPT}</script></body></html>`, { status, headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8',
    // no-referrer のままだと、このフォームの Origin が null になり、送信元を確かめられない
    'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'` } });
}

const appBody = ({ tr, path, other, recovery, spent, note, back }) => spent ? `
<p class="lead">${tr('Go back and sign in again.', '戻って、もう一度サインインしてください。')}</p>
<a class="button" href="${back}">${tr('Go back', '戻る')}</a>` : `
<p class="lead">${recovery ? tr('Use one of the codes you saved when you added your authenticator app. Each code works once.', '認証アプリを登録したときに保存したコードの1つです。1つのコードは、1回だけ使えます。')
    : tr('This is your first time signing in from this browser, so we need to check it is you.', 'このブラウザからは初めてのサインインなので、ご本人かを確かめます。')}</p>
${note ? `<p class="note ${note[2]}" role="${note[2] === 'bad' ? 'alert' : 'status'}">${tr(note[0], note[1])}</p>` : ''}
<form method="post" action="${path}">
${recovery ? `<label for="code">${tr('Recovery code', '回復コード')}</label>
<input id="code" class="long" name="recovery" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="40" placeholder="xxxx-xxxx-xxxx-xxxx" required autofocus>` : `<label for="code">${tr('6-digit code', '6桁のコード')}</label>
<input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="20" required autofocus>`}
<button>${tr('Continue', '続ける')}</button>
</form>
<p class="more"><a href="${other}">${recovery ? tr('Use your authenticator app', '認証アプリのコードを入れる') : tr('Can’t use your app? Enter a recovery code', 'アプリを使えないときは、回復コードを入れる')}</a></p>
<p class="foot">${recovery ? tr('If you lost your phone, switch to a new app from Manage account after you sign in (this uses one more recovery code). Without a recovery code, go back and use another sign-in method, or <a href="/contact/">contact us</a>.',
    'スマートフォンをなくしたときは、サインインしたあとに「アカウントの管理」で、新しいアプリに替えてください（回復コードを、もう1つ使います）。回復コードも無いときは、戻ってほかの方法で入るか、<a href="/contact/">お問い合わせ</a>ください。')
    : tr('Open the app you added to your tk.st account. If the code keeps failing, check that your phone sets its time automatically.', 'tk.st を登録したアプリを開いてください。何度入れても違うと出るときは、端末の時刻が自動になっているかを確かめてください。')}</p>
<p class="quit"><a href="${back}">${tr('Cancel', 'サインインをやめる')}</a></p>`;
