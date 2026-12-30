import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { PANEL, active, panelRequest, preflight, panelPage } from '../../workers/accounts/src/panel.js';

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
});

test('配信元へ Cookie を転送せず、応答の Cookie や HTML をスクリプトとして取り込まない', async t => {
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url, opt) => {
    seen.push([url, opt]);
    return new Response('test', { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': 'synthetic=private' } });
  });
  for (const path of ['/user/api/session', '/index.html', '/account/', '/sample.js']) assert.equal((await page(path)).status, 404);
  assert.equal((await page('/', 'POST')).status, 405);
  const res = await page('/?private=1');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('set-cookie'), null);
  assert.match(res.headers.get('content-security-policy'), /frame-ancestors https:\/\/tk\.st$/);
  assert.deepEqual(seen, [[home + '/account/', { redirect: 'manual' }]]);
  assert.equal((await page('/account/account.js')).status, 502);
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
