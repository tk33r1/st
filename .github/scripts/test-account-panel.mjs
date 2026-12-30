import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { PANEL, active, panelRequest, preflight, panelPage } from '../../workers/accounts/src/panel.js';
import { savePage } from '../../workers/accounts/src/code-page.js';

const home = 'https://tk.st', env = { PUBLIC_ORIGIN: home, PANEL_ORIGIN: PANEL };
const request = (method, key, origin = PANEL, site = 'same-site') => new Request(home + '/user/api/' + key, {
  method, headers: { Origin: origin, 'Sec-Fetch-Site': site, 'Access-Control-Request-Method': 'POST' }
});
const page = (path, method = 'GET') => {
  const url = new URL(path, PANEL);
  return panelPage(new Request(url, { method, headers: { Cookie: 'synthetic=private' } }), url, { 'Cache-Control': 'no-store' });
};

test('管理モーダルの通信範囲は完全一致。別サイト、別ホスト、MAGI と管理外の経路を除外する', () => {
  assert.equal(active(env), true);
  for (const [method, path] of [['GET','session'],['POST','login'],['POST','delete'],['GET','passkey']]) {
    const req = request(method, path);
    assert.ok(panelRequest(req, env));
    assert.ok(!panelRequest(req, { ...env, PANEL_ORIGIN: '' }));
    assert.ok(!panelRequest(request(method, path, PANEL + '.example.org'), env));
    assert.ok(!panelRequest(request(method, path, PANEL, 'cross-site'), env));
  }
  for (const path of ['passkey/new', 'passkey/new/verify', 'magi/sync', 'kofi', 'sponsors', 'delete?other', 'login/']) {
    assert.equal(preflight(request('OPTIONS', path), env), null);
  }
  const res = preflight(request('OPTIONS','delete'), env);
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), PANEL);
  assert.equal(res.headers.get('access-control-allow-credentials'), 'true');
  assert.equal(res.headers.get('access-control-max-age'), '600');
});

test('配信元へ Cookie を転送せず、応答の Cookie や HTML をスクリプトとして取り込まない', async t => {
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url, opt) => {
    seen.push([url, opt]);
    const css = url.includes('.css');
    return new Response('test', { headers: { 'Content-Type': (css ? 'text/css' : 'text/html') + '; charset=utf-8', 'Set-Cookie': 'synthetic=private' } });
  });
  for (const path of ['/user/api/session', '/index.html', '/account/', '/sample.js']) assert.equal((await page(path)).status, 404);
  assert.equal((await page('/', 'POST')).status, 405);
  const res = await page('/?private=1');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('set-cookie'), null);
  assert.match(res.headers.get('content-security-policy'), /frame-ancestors https:\/\/tk\.st$/);
  const cssRes = await page('/design/system.css?v=2819471023');
  assert.equal(cssRes.status, 200);
  assert.deepEqual(seen, [
    [home + '/account/', { redirect: 'manual' }],
    [home + '/design/system.css?v=2819471023', { redirect: 'manual' }],
  ]);
  assert.equal((await page('/account/account.js?v=20261230_13')).status, 502);
  assert.equal(seen[2][0], home + '/account/account.js?v=20261230_13');
});

test('本人確認の結果は管理側だけで保持し、トップの URL に載せない', async () => {
  const script = await (await page('/resume.js')).text();
  const res = await page('/return');
  assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  for (const [hash, expected] of [['#account=confirm-delete','confirm-delete'],['#account=manage&code=123','manage'],['#account=confirm-email','confirm-email']]) {
    const top = {}, kept = new Map(), urls = [];
    vm.runInNewContext(script, { window: top, top, location: { origin: PANEL, hash, replace: url => urls.push(url) }, sessionStorage: { setItem: (k,v) => kept.set(k,v) } });
    assert.deepEqual(urls, [home + '/#account-panel']);
    assert.equal(JSON.parse(kept.get('tk.panel.result')).result, expected);
  }
});

test('リカバリーコード画面の再読込時に account.tk.st の戻り先を許可し、外部オリジンは拒否する', async () => {
  const html = await savePage({}, { ja: true }).text();
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)];
  const saveScript = scripts[scripts.length - 1][1];
  const run = url => {
    const on = { hidden: true, href: '', addEventListener() {} };
    vm.runInNewContext(saveScript, {
      history: { replaceState() {} },
      document: { documentElement: { lang: 'ja' }, querySelector: sel => sel === '.on' ? on : null },
      sessionStorage: { getItem: () => JSON.stringify({ url, until: Date.now() + 60000 }), removeItem() {} },
      location: { protocol: 'https:', host: 'tk.st', origin: home },
      URL, Date, Number, JSON, setInterval() {}, addEventListener() {},
    });
    return on;
  };
  const panelNext = run(PANEL + '/return#account=passkey-added');
  assert.equal(panelNext.hidden, false);
  assert.equal(panelNext.href, PANEL + '/return#account=passkey-added');
  for (const bad of ['https://evil.example/return#account=manage', 'http://account.tk.st/return#account=manage', 'https://account.tk.st.evil.example/return#account=manage']) {
    const blocked = run(bad);
    assert.equal(blocked.hidden, true);
    assert.equal(blocked.href, '');
  }
});
