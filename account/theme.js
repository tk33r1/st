// 初回描画前にテーマ・アクセント色・言語を反映する（インラインスクリプト不要・CSP style-src 'self' 準拠）
(function () {
  var root = document.documentElement;
  var device = matchMedia('(prefers-color-scheme: dark)');
  var ACCENTS = { green: 1, blue: 1, pink: 1, orange: 1, purple: 1, white: 1, red: 1, yellow: 1, cyan: 1 };
  function safeGet(k) { try { return localStorage.getItem(k); } catch (_) { return null; } }
  function applyColors(mode) {
    var dark = mode === 'dark' || (mode !== 'light' && device.matches);
    root.dataset.theme = dark ? 'dark' : 'light';
    var accent = safeGet('tk.accent'), zen = false;
    try { zen = sessionStorage.getItem('tk.zen') === '1'; } catch (_) {}
    if (zen) root.dataset.zen = '';
    else delete root.dataset.zen;
    root.dataset.accent = zen ? 'zen' : Object.prototype.hasOwnProperty.call(ACCENTS, accent) ? accent : 'green';
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = zen ? (dark ? '#121b30' : '#f3efe5') : (dark ? '#181d21' : '#f5f7f8');
  }
  function apply() {
    applyColors(safeGet('magi_color_mode'));
    var savedLang = safeGet('tk.language');
    root.lang = (savedLang === 'ja' || savedLang === 'en') ? savedLang : (/^ja(?:-|$)/i.test(navigator.language || '') ? 'ja' : 'en');
  }
  if (globalThis.location?.origin === 'https://account.tk.st') return;
  apply();
  // 同じ画面での設定変更は storage イベントが来ない。保存できない場合もその場で切り替える。
  addEventListener('tk-account-colors', function (e) { applyColors(e.detail); });
  addEventListener('pageshow', function (e) { if (e.persisted) apply(); });
  device.addEventListener('change', apply);
  addEventListener('storage', function (e) {
    if (e.key === null || e.key === 'magi_color_mode' || e.key === 'tk.accent' || e.key === 'tk.language') {
      apply();
      dispatchEvent(new Event('tk-prefs-change'));
    }
  });
})();
