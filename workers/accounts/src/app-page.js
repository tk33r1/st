// Android アプリへ戻るページ。アプリが入っていれば、この URL（App Link）はアプリが受け取り、ページは表示されない。
// 受け取られなかったとき（既定で開く設定がオフなど）だけ、押すとアプリを名指しで開くボタンを出す。
// 合図（code）は # の後ろにあり、サーバーにも記録にも残らない。配色は code-page.js と共通化し、アクセス解析も外部の資産も読まない。
import { STYLE, THEME_SCRIPT } from './code-page.js';
import { randomToken } from './util.js';

const script = `
var ja = /^ja/.test(navigator.language || ''), found = /^#account=([a-z-]+)(?:&code=([A-Za-z0-9_-]{43}))?$/.exec(location.hash);
if (!ja) { document.documentElement.lang = 'en'; document.querySelectorAll('[data-en]').forEach(function (el) { el.textContent = el.dataset.en; }); }
if (found) {
  history.replaceState(null, '', location.pathname);
  document.querySelector('a').href = 'intent://' + location.host + location.pathname + '?account=' + found[1] + (found[2] ? '&code=' + found[2] : '')
    + '#Intent;scheme=https;package=st.tk.magi;end';
}`;
export function appPage(headers) {
  const nonce = randomToken(16);
  return new Response(`<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name="theme-color" content="#f5f7f8"><title>MAGI</title>
<style nonce="${nonce}">${STYLE}</style><script nonce="${nonce}">${THEME_SCRIPT}</script></head><body><main>
<h1 data-en="Return to the MAGI app">MAGI アプリに戻ります</h1>
<p class="lead" data-en="If the app does not open, press the button.">アプリが開かないときは、ボタンを押してください。</p>
<a class="button" href="/magi-app/www/" data-en="Open MAGI">MAGI を開く</a>
</main><script nonce="${nonce}">${script}</script>
</body></html>`, { headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Content-Security-Policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` } });
}
