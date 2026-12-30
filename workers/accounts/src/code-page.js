// メールのコード（認証アプリを登録した人は、アプリのコードかリカバリーコード。パスキーを使えない人は、リカバリーコード）を入れるページ。パスワードで入った人と、認証アプリを登録した人と、未確認のパスキーが残っている人（本人確認でも）が通る。
// サイトからも、MAGI の Web アプリからも、Android アプリ（端末のブラウザ）からも、同じこのページを使う。
// トップページの DS_TOKENS・THEME_COLORS にそろえ、ブラウザで選んだ明暗とアクセント色に従う。アクセス解析も外部の資産も読まない。
import { randomToken } from './util.js';

export const SAVE_PATH = '/user/recovery';
export const FIXED_THEMES = { light: 'light', dark: 'dark' };
export const FIXED_ACCENTS = {
  green: 'green', blue: 'blue', pink: 'pink', orange: 'orange', purple: 'purple',
  white: 'white', red: 'red', yellow: 'yellow', cyan: 'cyan', zen: 'zen',
};
const themeColor = (dark, zen) => zen ? (dark ? '#121b30' : '#f3efe5') : (dark ? '#181d21' : '#f5f7f8');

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

// トップページの DS_TOKENS・THEME_COLORS と同じトークン値（test-accounts.mjs が一致を検査する）
export const THEME_STYLE = `
:root {
  color-scheme: light;
  --bg-color: #ffffff;
  --surface-color: #f5f7f8;
  --surface-alt: #f9fafb;
  --surface-hover: #e5e7eb;
  --text-color: #172331;
  --secondary-color: #505f70;
  --dim-color: #5f6c7b;
  --primary-color: #08734f;
  --primary-bg: #dcf4e8;
  --primary-bg-hover: #c2ecda;
  --on-primary: var(--bg-color);
  --border-color: #dfe4e8;
  --error-color: #b91c1c;
  --on-error: #ffffff;
  --font-sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "Hiragino Sans", "Yu Gothic UI", sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace;
  --fs-xs: 0.75rem;
  --fs-sm: 0.8125rem;
  --fs-md: 0.875rem;
  --fs-lg: 1rem;
  --fs-xl: 1.125rem;
  --fs-2xl: 1.625rem;
  --leading-tight: 1.3;
  --leading-ui: 1.5;
  --leading-body: 1.7;
  --tracking-mono: 0.04em;
  --space-4: 4px;
  --space-6: 6px;
  --space-8: 8px;
  --space-10: 10px;
  --space-12: 12px;
  --space-16: 16px;
  --space-20: 20px;
  --space-24: 24px;
  --space-28: 28px;
  --control-touch: 44px;
  --radius-sm: 4px;
  --radius-md: 6px;
  --radius-xl: 12px;
  --shadow-lg: 0 18px 50px rgba(0, 0, 0, 0.14), 0 4px 12px rgba(0, 0, 0, 0.06);
  --phi: 1.618;
  --duration-fast: calc(0.1s * var(--phi));
  --focus-ring: 1px solid var(--primary-color);
  --opacity-disabled: 0.4;
}
[data-theme="dark"] {
  color-scheme: dark;
  --bg-color: #111518;
  --surface-color: #181d21;
  --surface-alt: #14191d;
  --surface-hover: #232b31;
  --text-color: #e5edf3;
  --secondary-color: #a1afbb;
  --dim-color: #97a6b4;
  --primary-color: #63e6ae;
  --primary-bg: #1a352d;
  --primary-bg-hover: #20483b;
  --border-color: #2b3238;
  --error-color: #ef4444;
  --shadow-lg: 0 18px 54px rgba(0, 0, 0, 0.62);
}
html[data-zen][data-theme="dark"] {
  --bg-color: #0b1121;
  --surface-color: #121b30;
  --surface-alt: #10182a;
  --surface-hover: #212c43;
  --border-color: #2c3750;
  --text-color: #f2eee4;
}
html[data-zen][data-theme="light"] {
  --bg-color: #fcfaf4;
  --surface-color: #f3efe5;
  --surface-alt: #f8f5ec;
  --surface-hover: #e9e3d6;
  --border-color: #ded8c9;
  --text-color: #18243c;
}
[data-theme="light"][data-accent="blue"] { --primary-color: #1d4ed8; --primary-bg: #1d4ed81a; --primary-bg-hover: #1d4ed833 }
[data-theme="dark"][data-accent="blue"] { --primary-color: #60a5fa; --primary-bg: #60a5fa26; --primary-bg-hover: #60a5fa40 }
[data-theme="light"][data-accent="pink"] { --primary-color: #be185d; --primary-bg: #be185d1a; --primary-bg-hover: #be185d33 }
[data-theme="dark"][data-accent="pink"] { --primary-color: #f472b6; --primary-bg: #f472b626; --primary-bg-hover: #f472b640 }
[data-theme="light"][data-accent="orange"] { --primary-color: #c2410c; --primary-bg: #c2410c1a; --primary-bg-hover: #c2410c33 }
[data-theme="dark"][data-accent="orange"] { --primary-color: #fb923c; --primary-bg: #fb923c26; --primary-bg-hover: #fb923c40 }
[data-theme="light"][data-accent="purple"] { --primary-color: #7e22ce; --primary-bg: #7e22ce1a; --primary-bg-hover: #7e22ce33 }
[data-theme="dark"][data-accent="purple"] { --primary-color: #c084fc; --primary-bg: #c084fc26; --primary-bg-hover: #c084fc40 }
[data-theme="light"][data-accent="white"] { --primary-color: #374151; --primary-bg: #3741511a; --primary-bg-hover: #37415133 }
[data-theme="dark"][data-accent="white"] { --primary-color: #ffffff; --primary-bg: #ffffff26; --primary-bg-hover: #ffffff40 }
[data-theme="light"][data-accent="red"] { --primary-color: #b91c1c; --primary-bg: #b91c1c1a; --primary-bg-hover: #b91c1c33 }
[data-theme="dark"][data-accent="red"] { --primary-color: #f87171; --primary-bg: #f8717126; --primary-bg-hover: #f8717140 }
[data-theme="light"][data-accent="yellow"] { --primary-color: #a16207; --primary-bg: #a162071a; --primary-bg-hover: #a1620733 }
[data-theme="dark"][data-accent="yellow"] { --primary-color: #fbbf24; --primary-bg: #fbbf2426; --primary-bg-hover: #fbbf2440 }
[data-theme="light"][data-accent="cyan"] { --primary-color: #0e7490; --primary-bg: #0e74901a; --primary-bg-hover: #0e749033 }
[data-theme="dark"][data-accent="cyan"] { --primary-color: #22d3ee; --primary-bg: #22d3ee26; --primary-bg-hover: #22d3ee40 }
[data-theme="light"][data-accent="zen"] { --primary-color: #72521d; --primary-bg: #72521d1a; --primary-bg-hover: #72521d33 }
[data-theme="dark"][data-accent="zen"] { --primary-color: #e7d5a9; --primary-bg: #e7d5a926; --primary-bg-hover: #e7d5a940 }`;

export const STYLE = `${THEME_STYLE}
* { box-sizing: border-box }
body { display: grid; place-items: center; min-height: 100vh; min-height: 100dvh; margin: 0; padding: var(--space-24) var(--space-16); background: var(--bg-color); color: var(--text-color); font: var(--fs-md)/var(--leading-body) var(--font-sans); -webkit-text-size-adjust: 100%; text-size-adjust: 100% }
main { width: 100%; max-width: 400px; padding: var(--space-28) var(--space-24) var(--space-24); border: 1px solid var(--border-color); border-radius: var(--radius-xl); background: var(--surface-color); box-shadow: var(--shadow-lg) }
h1 { word-break: keep-all; overflow-wrap: anywhere; margin: 0 0 var(--space-8); font-size: var(--fs-xl); line-height: var(--leading-tight); font-weight: 600; text-align: center; text-wrap: balance }
p { margin: 0 0 var(--space-16) }
.lead { color: var(--secondary-color); font-size: var(--fs-sm); text-align: center; word-break: keep-all; overflow-wrap: anywhere }
.note { padding: var(--space-10) var(--space-12); border: 1px solid color-mix(in srgb, var(--primary-color) 28%, transparent); border-radius: var(--radius-sm); background: var(--primary-bg); color: var(--text-color); font-size: var(--fs-xs); line-height: var(--leading-body); overflow-wrap: anywhere }
.note.bad { border-color: var(--error-color); background: color-mix(in srgb, var(--error-color) 14%, transparent); color: var(--text-color) }
label { display: block; margin-bottom: var(--space-6); color: var(--secondary-color); font-size: var(--fs-xs); font-weight: 600 }
input { display: block; width: 100%; height: 52px; margin-bottom: var(--space-16); border: 1px solid var(--border-color); border-radius: var(--radius-sm); background: var(--bg-color); color: var(--text-color); font: 600 var(--fs-2xl)/1 var(--font-mono); text-align: center;
  letter-spacing: 0.3em; /* ds-ok: 6桁コードの字間 */ }
input:focus-visible { border-color: var(--primary-color) }
button, .button { display: flex; align-items: center; justify-content: center; width: 100%; min-height: var(--control-touch); padding: var(--space-8) var(--space-16); border: 1px solid var(--primary-color); border-radius: var(--radius-sm); background: var(--primary-color); color: var(--on-primary); font: 600 var(--fs-md)/var(--leading-ui) var(--font-sans); text-align: center; text-decoration: none; cursor: pointer; transition: background-color var(--duration-fast), border-color var(--duration-fast) }
button:hover:not([aria-disabled="true"]), .button:hover { text-decoration: underline; text-underline-offset: 2px }
button.plain { margin-top: var(--space-10); border-color: var(--border-color); background: var(--bg-color); color: var(--text-color) }
button.plain:hover:not([aria-disabled="true"]) { background: var(--surface-hover); border-color: color-mix(in srgb, var(--primary-color) 45%, var(--border-color)); text-decoration: none }
button[aria-disabled="true"] { opacity: var(--opacity-disabled); cursor: default }
:focus-visible { outline: var(--focus-ring); outline-offset: 2px }
.foot { margin: var(--space-20) 0 0; color: var(--secondary-color); font-size: var(--fs-xs); line-height: var(--leading-body); overflow-wrap: anywhere }
.foot a, .more a { color: var(--primary-color); text-underline-offset: 2px }
.more { margin: var(--space-16) 0 0; text-align: center; font-size: var(--fs-sm) }
input.long { padding: 0 var(--space-8); font-size: var(--fs-lg); letter-spacing: var(--tracking-mono) }
.code { display: flex; align-items: center; border: 1px solid var(--border-color); border-radius: var(--radius-md); background: var(--bg-color) }
output { flex: 1; min-width: 0; padding: var(--space-12) 0 var(--space-12) var(--space-16); color: var(--text-color); font: 600 var(--fs-lg)/var(--leading-ui) var(--font-mono); user-select: all; overflow-wrap: anywhere }
.copy { flex: none; width: var(--control-touch); height: var(--control-touch); padding: 0; border: 0; border-radius: var(--radius-md); background: none; color: var(--secondary-color) }
.copy:hover:not([aria-disabled="true"]) { background: var(--surface-hover); color: var(--text-color); text-decoration: none }
.copy svg { display: block; width: 20px; height: 20px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round }
.copy .ok, .copy[data-state="done"] .off { display: none }
.copy[data-state="done"] .ok { display: block; color: var(--primary-color) }
.told { margin: var(--space-6) 0 0; min-height: 20px; color: var(--secondary-color); font-size: var(--fs-xs); line-height: 20px; text-align: center }
.next { margin-top: var(--space-10) }
h1:has(+ .lead[hidden]) { margin-bottom: var(--space-20) }
.quit { margin: var(--space-12) 0 0; text-align: center; font-size: var(--fs-sm) }
.quit a { color: var(--secondary-color); text-underline-offset: 2px }
@media (max-width: 767px), (pointer: coarse) {
  .more a, .quit a { display: inline-flex; align-items: center; min-height: var(--control-touch); padding: 0 var(--space-8) }
}
@media (max-width: 360px) {
  body { padding: var(--space-16) var(--space-12) }
  main { padding: var(--space-24) var(--space-16) var(--space-20) }
}
[hidden] { display: none !important }`;

// 同一オリジン（tk.st）用。描画前に明暗・アクセント・同じタブの ZEN を反映し、保存禁止ブラウザでも端末の明暗にフォールバックする
export const THEME_SCRIPT = `(function(){var r=document.documentElement,d=matchMedia('(prefers-color-scheme: dark)'),A={green:1,blue:1,pink:1,orange:1,purple:1,white:1,red:1,yellow:1,cyan:1};function g(k){try{return localStorage.getItem(k);}catch(_){return null;}}function p(){var m=g('magi_color_mode'),k=m==='dark'||(m!=='light'&&d.matches),a=g('tk.accent'),z=false;try{z=sessionStorage.getItem('tk.zen')==='1';}catch(_){}r.dataset.theme=k?'dark':'light';if(z)r.dataset.zen='';else delete r.dataset.zen;r.dataset.accent=z?'zen':Object.prototype.hasOwnProperty.call(A,a)?a:'green';var t=document.querySelector('meta[name="theme-color"]');if(t)t.content=z?(k?'#121b30':'#f3efe5'):(k?'#181d21':'#f5f7f8');}p();try{d.addEventListener('change',p);}catch(_){}addEventListener('pageshow',function(e){if(e.persisted)p();});})();`;
// 別オリジン（passkey.auth.tk.st）で明暗の指定が無いときだけ、端末の明暗に合わせる
const FALLBACK_THEME_SCRIPT = `(function(){var r=document.documentElement,d=matchMedia('(prefers-color-scheme: dark)');function p(){var k=d.matches;r.dataset.theme=k?'dark':'light';var t=document.querySelector('meta[name="theme-color"]');if(t)t.content=r.hasAttribute('data-zen')?(k?'#121b30':'#f3efe5'):(k?'#181d21':'#f5f7f8');}p();try{d.addEventListener('change',p);}catch(_){}})();`;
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
  return shell(headers, { ja, nonce, title, body, script: SCRIPT, status, to: waiting ? [rescue && auth && new URL(auth).origin, next].filter(Boolean).map(one => ' ' + one).join('') : '' });
}
// to は、フォームのあとに移る先。Chrome は、form-action に無い先への移動を止める。calls は、スクリプトが呼ぶ先。fixed は別オリジン（passkey.auth.tk.st）向けの許可済み表示設定
export const shell = (headers, { ja, nonce, title, heading = title, body, script, status = 200, to = '', calls = '', fixed = null }) => {
  const t = fixed && Object.hasOwn(FIXED_THEMES, fixed.theme) ? FIXED_THEMES[fixed.theme] : '';
  const a = fixed && Object.hasOwn(FIXED_ACCENTS, fixed.accent) ? FIXED_ACCENTS[fixed.accent] : 'green';
  const attrs = fixed ? `lang="${ja ? 'ja' : 'en'}"${t ? ` data-theme="${t}"` : ''} data-accent="${a}"${a === 'zen' ? ' data-zen=""' : ''}` : `lang="${ja ? 'ja' : 'en'}"`;
  const headScript = fixed ? (t ? '' : `<script nonce="${nonce}">${FALLBACK_THEME_SCRIPT}</script>`) : `<script nonce="${nonce}">${THEME_SCRIPT}</script>`;
  const color = fixed ? themeColor(t === 'dark', a === 'zen') : '#f5f7f8';
  return new Response(`<!doctype html>
<html ${attrs}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name="theme-color" content="${color}"><title>${title} - tk.st</title>
<style nonce="${nonce}">${STYLE}</style>${headScript}</head><body><main>
<h1>${heading}</h1>${body}
</main><script nonce="${nonce}">${script}</script></body></html>`, { status, headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8',
    // no-referrer のままだと、このフォームの Origin が null になり、送信元を確かめられない
    'Referrer-Policy': 'same-origin',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Content-Security-Policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; ${calls ? `connect-src ${calls}; ` : ''}base-uri 'none'; form-action 'self'${to}; frame-ancestors 'none'` } });
};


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
  var kept = JSON.parse(sessionStorage.getItem(key)), on = document.querySelector('.on'), target = kept && Date.now() < kept.until ? new URL(kept.url) : null;
  if (target && target.protocol === location.protocol && (target.host === location.host || target.host === 'account.' + location.host)) { on.href = target.href; on.hidden = false; on.addEventListener('click', function () { sessionStorage.removeItem(key); }); }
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
