// 描画前にカラーモード（ライト・ダーク・システム）を反映する。設定で選んだモードは magi_color_mode に保存し、
// 無い・読めないときはシステム（端末のテーマに従い、変わったら追従）。端末がどちらとも答えないときは時刻で決める。
// 旧版が保存した magi_theme は使わずに消す（端末のテーマに従う既定へ移した後の名残）。
(function () {
  'use strict';
  var KEY = 'magi_color_mode', mode = 'system', dark, light;
  try { localStorage.removeItem('magi_theme'); } catch (_) {}
  try { var saved = localStorage.getItem(KEY); if (saved === 'light' || saved === 'dark' || saved === 'system') mode = saved; } catch (_) {}
  try {
    dark = window.matchMedia('(prefers-color-scheme: dark)');
    light = window.matchMedia('(prefers-color-scheme: light)');
  } catch (_) {}
  function systemTheme() {
    var hour = new Date().getHours();
    return dark && dark.matches ? 'dark' : light && light.matches ? 'light' : hour >= 6 && hour < 18 ? 'light' : 'dark';
  }
  function apply() {
    var theme = mode === 'system' ? systemTheme() : mode;
    document.documentElement.setAttribute('data-theme', theme);
    document.documentElement.style.colorScheme = theme;
  }
  // 開いている設定画面に、選択の印を付け直させる
  function announce() { try { window.dispatchEvent(new Event('agent-color-mode')); } catch (_) {} }
  [dark, light].forEach(function (media) {
    if (!media) return;
    var follow = function () { if (mode === 'system') { apply(); announce(); } };
    if (media.addEventListener) media.addEventListener('change', follow);
    else if (media.addListener) media.addListener(follow);
  });
  window.MagiTheme = {
    mode: function () { return mode; },
    // 保存できなくても、この起動中は選んだモードで表示する
    setMode: function (next) {
      mode = next === 'light' || next === 'dark' ? next : 'system';
      try { localStorage.setItem(KEY, mode); } catch (_) {}
      apply(); announce();
    }
  };
  // 別のタブ（トップページを含む同じサイト）で選び直したら、このタブも合わせる
  if (window.addEventListener) window.addEventListener('storage', function (e) {
    if (e.key !== KEY) return;
    mode = e.newValue === 'light' || e.newValue === 'dark' ? e.newValue : 'system';
    apply(); announce();
  });
  apply();
})();

// 描画前に画面の言語を決める。︙のメニューで選んだ言語は保存し、無ければ端末の言語（日本語以外は英語）。
(function () {
  'use strict';
  var saved = null;
  try { saved = localStorage.getItem('magi_lang'); } catch (_) {}
  if (location.hostname.endsWith('.pages.dev')) saved = 'ja'; // 見本だけ
  document.documentElement.lang = saved === 'ja' || saved === 'en' ? saved : /^ja(?:-|$)/i.test(navigator.language || '') ? 'ja' : 'en';
  window.MagiLanguage = { choose: function (lang) {
    document.documentElement.lang = lang === 'ja' ? 'ja' : 'en';
    try { localStorage.setItem('magi_lang', document.documentElement.lang); } catch (_) {}
  } };
})();
