// 見本だけの偽のサーバー。main には入れない。?who= google（Google だけ） / app（認証アプリを登録済み） / pwd（パスワード）で始める
(() => {
  if (new URLSearchParams(location.search).has('narrow')) sessionStorage.setItem('preview.narrow', '1');
  if (sessionStorage.getItem('preview.narrow')) document.body.style.cssText = 'width:360px;margin:0 auto'; // 500px までしか狭くできないブラウザで、幅360pxと同じ組み方を見る
  const KEY = 'preview.two-step', q = new URLSearchParams(location.search), who = q.get('who');
  const start = { google: { methods: ['google'] }, app: { methods: ['google'], totp: true }, pwd: { methods: ['passkey'], password: true } };
  if (who && start[who]) { sessionStorage.setItem(KEY, JSON.stringify(start[who])); }
  const read = () => JSON.parse(sessionStorage.getItem(KEY) || JSON.stringify(start.google)), write = next => sessionStorage.setItem(KEY, JSON.stringify(next));
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const go = result => reply({ url: `/account/?t=${Date.now()}#account=${result}` });
  const real = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const path = String(input).split('/user/api/')[1]; if (!path) return real(input, init);
    const me = read(), body = init.body ? JSON.parse(init.body) : {}, codes = Array.from({ length: 10 }, (_, i) => `mih${i % 8 || 2}-hon${i % 6 + 2}-code-test`.replace(/[01890]/g, 'x'));
    if (path === 'session') return reply({ enabled: true, deletable: true, methods: ['google', 'github', 'line', 'passkey'], csrf: 'x', user: { ref: 'preview', epoch: 1, name: '見本', called: true, icon: '', methods: me.methods, meditation: 0, achievements: { got: {}, parts: {} } } });
    if (path === 'passkey') return reply({ passkey: false, password: me.methods.includes('passkey') ? !!me.password : undefined, removable: false, gate: 'none', left: 0, closed: false, passkeys: [], totp: me.totp ? { on: true, at: 1, left: 10, ready: true } : { on: false, ready: true }, adding: me.totp ? 'code' : 'confirm', email: 'mihon@example.com', emails: {}, mail: false });
    if (path === 'login') {
      if (body.intent === 'add') return go('confirm-add-' + body.method);
      if (body.intent === 'totp-add') return go('confirm-totp-add');
      if (body.intent === 'link' || body.intent === 'passkey') {
        if (me.totp && !/^\d{6}$/.test(body.code || '')) return reply({ error: 'wrong_code' }, 400);
        if (body.intent === 'link') { me.methods = [...new Set([...me.methods, body.method])]; write(me); }
        return go(body.intent === 'link' ? 'linked' : 'passkey-done');
      }
      return go('confirm-' + body.intent + (body.method ? '-' + body.method : ''));
    }
    if (path === 'totp') return reply({ secret: 'MIHONMIHONMIHONMIHONMIHONMIHONMI', uri: 'otpauth://totp/tk.st:mihon%40example.com?secret=MIHONMIHONMIHONMIHONMIHONMIHONMI&issuer=tk.st&algorithm=SHA1&digits=6&period=30' });
    if (path === 'totp/verify') { me.totp = true; write(me); return reply({ codes }); }
    if (path === 'totp/codes') return reply({ codes });
    if (path === 'totp/remove') { me.totp = false; write(me); return reply({ removed: true }); }
    if (path === 'devices') return reply({ devices: [{ id: 'a', device: 'Android', browser: 'Chrome', used: Date.now(), here: true }] });
    return reply({ error: 'preview' }, 500);
  };
})();
