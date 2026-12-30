// node --test .github/scripts/test-achievements.mjs
// トップページの実績と、アカウントへの保存。外部通信を遮断し、サーバーの代わりに記録を足し合わせて返す。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { sampleCss } from './check-design-system.mjs';

const file = fileURLToPath(new URL('../../index.html', import.meta.url));
const accountRoot = fileURLToPath(new URL('../../account/', import.meta.url));
const home = 'http://localhost/';
const manageUrl = 'http://localhost/account/';
const KEY = 'tk.achievements.v1';

async function start(t, api = {}) {
  Object.assign(api, { ref: null, records: {}, writes: [], fail: false, wait: null, ...api });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1100, height: 720 }, locale: 'ja-JP' });
  const errors = [];
  t.after(() => assert.deepEqual(errors, []));
  await context.route('**/*', route => {
    const u = new URL(route.request().url());
    if (u.origin !== 'http://localhost') return route.abort();
    if (u.pathname === '/design/system.css') return route.fulfill({ body: sampleCss(), contentType: 'text/css' });
    if (u.pathname === '/') return route.fulfill({ path: file, contentType: 'text/html; charset=utf-8' });
    if (u.pathname === '/account/' || u.pathname === '/account/index.html') return route.fulfill({ path: accountRoot + 'index.html', contentType: 'text/html; charset=utf-8' });
    if (u.pathname.startsWith('/account/')) {
      const name = u.pathname.slice('/account/'.length);
      return route.fulfill({ path: accountRoot + name, contentType: name.endsWith('.css') ? 'text/css; charset=utf-8' : 'application/javascript; charset=utf-8' });
    }
    return route.abort();
  });
  await context.route('http://localhost/user/api/**', async route => {
    const req = route.request(), path = req.url().split('/user/api/')[1];
    const empty = { got: {}, parts: {} };
    if (path === 'session') {
      await api.wait;
      if (api.down) return route.abort();
      const user = api.ref && { ref: api.ref, name: api.ref, methods: api.methods || ['google'], meditation: 0, epoch: 1, icon: api.icon || '', called: !!api.called, ...!api.old && { achievements: api.records[api.ref] || empty } };
      return route.fulfill({ json: { enabled: true, deletable: true, csrf: 'test', user } });
    }
    if (path === 'logout') { api.ref = null; return route.fulfill({ json: { ok: true } }); }
    if (path === 'achievements') {
      const sent = req.postDataJSON(), owner = req.headers()['x-st-account'];
      api.writes.push(owner);
      if (api.fail) return route.abort();
      await api.slow;
      const saved = api.records[owner] || empty, got = { ...sent.got, ...saved.got }, parts = {};
      for (const id of new Set([...Object.keys(saved.parts), ...Object.keys(sent.parts)])) if (!got[id]) parts[id] = [...new Set([...(saved.parts[id] || []), ...(sent.parts[id] || [])])];
      return route.fulfill({ json: { achievements: api.records[owner] = { got, parts } } });
    }
    if (path === 'tip' || path === 'tip/verify') { (api.tips ||= []).push([path, req.postDataJSON()]); const [status, json] = api.tip(path, req.postDataJSON()); return route.fulfill({ status, json }); }
    if (path === 'passkey' && api.passkey) return route.fulfill({ json: api.passkey });
    return route.abort();
  });
  await context.addInitScript(() => localStorage.setItem('tk.account.preview', '1'));
  const open = async () => {
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(home);
    await page.waitForFunction(() => booted && achReady);
    return page;
  };
  return { api, context, open };
}
// サインインすると必ず取れる in と、訪れた日は、ほかの実績を確かめるときには除いて比べる
const ids = record => Object.keys(record?.got || {}).filter(id => id !== 'in').sort();
const parts = record => { const { day, ...rest } = record.parts; return rest; };
const got = async page => ids(await page.evaluate(() => achState));
const stored = (page, key) => page.evaluate(k => localStorage.getItem(k), key);

test('サインインする前の実績をアカウントへ引き継ぎ、サインアウトすると画面から消し、入り直すと戻す', async t => {
  const { api, open } = await start(t);
  const page = await open();
  await page.evaluate(() => { earn('mat'); earn('file', 'about'); });
  assert.deepEqual(await got(page), ['mat']);
  assert.ok(await stored(page, KEY));
  assert.deepEqual(api.writes, []); // サインインしていなければ送らない
  api.ref = 'alice';
  await page.evaluate(() => refreshAccount());
  await page.waitForFunction(() => !!achSaved?.got.mat);
  assert.deepEqual(ids(api.records.alice), ['mat']);
  assert.deepEqual(parts(api.records.alice), { file: ['about'] });
  assert.equal(await stored(page, KEY), null);
  api.ref = null;
  await page.evaluate(() => refreshAccount());
  assert.deepEqual(await got(page), []);
  assert.equal(await stored(page, KEY + '.alice'), null);
  // 同じブラウザで別の人が入っても、前の人の実績は渡らない
  api.ref = 'bob';
  await page.evaluate(() => refreshAccount());
  assert.deepEqual(await got(page), []);
  api.ref = 'alice';
  await page.evaluate(() => refreshAccount());
  assert.deepEqual(await got(page), ['mat']);
  assert.deepEqual(ids(api.records.bob), []);
});

test('別の端末の分と合わせてそろったら、その場で獲得にする', async t => {
  const { api, open } = await start(t);
  api.ref = 'alice';
  api.records.alice = { got: { chat: 1700000000000 }, parts: { id: ['1.0'] } };
  const page = await open();
  assert.deepEqual(await got(page), ['chat']);
  await page.evaluate(() => earn('id', '2.0'));
  assert.deepEqual(await got(page), ['chat', 'id']);
  await page.waitForFunction(() => !!achSaved.got.id);
  assert.equal(api.records.alice.got.chat, 1700000000000); // 取った日は、先に保存した方
  assert.deepEqual(parts(api.records.alice), {});
});

test('送れなかった分はブラウザに残し、開き直したときに送る', async t => {
  const { api, open } = await start(t);
  api.ref = 'alice'; api.fail = true;
  api.records.alice = { got: { in: 1700000000000 }, parts: { day: [new Date().toLocaleDateString('sv')] } };
  const page = await open();
  await page.evaluate(() => earn('mat'));
  await page.waitForTimeout(1800);
  assert.deepEqual(api.writes, ['alice']); // 失敗しても、続けて送り直さない
  api.ref = null;
  await page.evaluate(() => refreshAccount());
  assert.deepEqual(await got(page), []);
  assert.ok(await stored(page, KEY + '.alice'));
  api.fail = false; api.ref = 'alice';
  await page.reload();
  await page.waitForFunction(() => achReady && !!achSaved?.got.mat);
  assert.deepEqual(ids(api.records.alice), ['mat']);
});

test('サインインの確認が済むまで知らせず、もう取ってあった実績は二度知らせない', async t => {
  const { api, context } = await start(t);
  let go;
  api.ref = 'alice'; api.wait = new Promise(done => { go = done; });
  api.records.alice = { got: { mat: 1700000000000, in: 1700000000000 }, parts: {} };
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  await page.goto(home);
  await page.waitForFunction(() => booted);
  await page.evaluate(() => { earn('mat'); earn('hrt'); });
  await page.waitForTimeout(1500);
  assert.equal(await page.locator('.ach-toast-open').count(), 0);
  go();
  await page.locator('.ach-toast-open').waitFor();
  assert.match(await page.locator('.ach-toast-open').innerText(), /自分の鼓動/);
  assert.equal(await page.evaluate(() => achToasts.length), 0);
  await page.waitForFunction(() => !!achSaved.got.hrt);
  assert.equal(api.records.alice.got.mat, 1700000000000);
});

test('サインインの状態を読めない間は、前の人の記録のまま見せ、サインアウトするときは待っている分を送る', async t => {
  const { api, open } = await start(t);
  api.ref = 'alice';
  const page = await open();
  await page.evaluate(() => earn('mat'));
  await page.waitForFunction(() => !!achSaved.got.mat);
  api.down = true;
  await page.reload();
  await page.waitForFunction(() => booted && achReady);
  assert.deepEqual(await got(page), ['mat']);
  await page.evaluate(() => earn('time', 'flânerie'));
  api.down = false;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForFunction(() => !!achSaved?.parts.time);
  await page.evaluate(() => { earn('hrt'); openAccount(); });
  await page.locator('#account-dialog [data-value="logout"], [data-value="logout"]').first().click();
  await page.waitForFunction(() => !account.user);
  assert.deepEqual(ids(api.records.alice), ['hrt', 'mat']);
  assert.deepEqual(await got(page), []);
  assert.deepEqual(await page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('tk.achievements'))), []);
});

test('閉じている間にサインアウトした人の記録は残さず、送っている途中に取った分もサインアウトの前に送る', async t => {
  const { api, open } = await start(t);
  api.ref = 'alice';
  const page = await open();
  await page.evaluate(() => earn('mat'));
  await page.waitForFunction(() => !!achSaved.got.mat);
  api.ref = null;
  await page.reload();
  await page.waitForFunction(() => booted && achReady);
  assert.deepEqual(await page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('tk.achievements'))), []);
  api.ref = 'alice';
  await page.evaluate(() => refreshAccount());
  assert.deepEqual(await got(page), ['mat']);
  let go;
  api.slow = new Promise(done => { go = done; });
  await page.evaluate(() => { earn('hrt'); sendAchievements(); });
  await page.waitForFunction(() => achUnsaved());
  await page.evaluate(() => { earn('pal'); openAccount(); });
  await page.locator('[data-value="logout"]').click();
  go();
  await page.waitForFunction(() => !account.user);
  assert.deepEqual(ids(api.records.alice), ['hrt', 'mat', 'pal']);
  // 入口はアカウントのメニューだけ。補完やコマンドパレットには並べない
  assert.equal(await page.evaluate(() => availableCmdKeys().includes('achievements')), false);
});

test('管理の画面でサインアウトする前にサインインが終わっていても端末を片付け、送れていない記録は黙って消さない', async t => {
  const { api, open } = await start(t), keys = page => page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('tk.achievements')));
  const leave = async page => { await page.goto(manageUrl); const out = page.locator('[data-value="logout"]'); await out.waitFor(); api.ref = null; await out.click(); await page.waitForURL(home); };
  api.ref = 'alice';
  const page = await open();
  await page.evaluate(() => earn('mat')); await page.waitForFunction(() => !!achSaved.got.mat && !achUnsaved());
  await leave(page);
  await page.waitForFunction(() => /サインアウトしました/.test(document.getElementById('toast-container').textContent));
  assert.deepEqual([await keys(page), await got(page), await page.evaluate(() => [account.user, localStorage.getItem('magi_sync_v1'), accountDialog.open])], [[], [], [null, null, false]]);
  // 送れていない実績があるときは止まる。やめれば残り、次のサインインで送る
  api.ref = 'alice'; api.fail = true;
  await page.reload(); await page.waitForFunction(() => booted && achReady && account?.user);
  await page.evaluate(() => earn('hrt'));
  await leave(page);
  await page.locator('[data-value="force-logout"]').waitFor();
  assert.deepEqual([await keys(page), !!api.records.alice.got.hrt], [['tk.achievements.v1.alice'], false]);
  await page.locator('[data-value="cancel-logout"]').click();
  await page.waitForFunction(() => !account.user);
  assert.deepEqual([await keys(page), await got(page)], [['tk.achievements.v1.alice'], []]);
  api.ref = 'alice'; api.fail = false;
  await page.reload(); await page.waitForFunction(() => booted && achReady && achSaved?.got.hrt);
  assert.ok(api.records.alice.got.hrt);
});

test('サーバーがまだ対応していなければ送らず、サインアウトしても記録を消さない', async t => {
  const { api, open } = await start(t, { old: true });
  api.ref = 'alice';
  const page = await open();
  await page.evaluate(() => earn('mat'));
  await page.waitForTimeout(1500);
  assert.deepEqual(api.writes, []);
  api.ref = null;
  await page.evaluate(() => refreshAccount());
  assert.ok(await stored(page, KEY + '.alice'));
});

test('別のタブで引き継いだ記録を、開いたままのタブが書き戻さない', async t => {
  const { api, open } = await start(t);
  const one = await open(), two = await open();
  await one.evaluate(() => earn('mat'));
  await two.waitForFunction(() => !!achState.got.mat);
  api.ref = 'alice';
  await two.evaluate(() => refreshAccount());
  await two.waitForFunction(() => !!achSaved?.got.mat);
  await one.waitForFunction(() => !achState.got.mat);
  await one.evaluate(() => { if (!achOwner) earn('hrt'); });
  assert.equal(JSON.parse(await stored(one, KEY) || '{"got":{}}').got.mat, undefined);
});

test('なくした拡張機能の記録は「全部入り」に数えず、残りがそろっていれば開いたときに取れる', async t => {
  const { api, open } = await start(t);
  const page = await open();
  const all = await page.evaluate(() => achExtensions);
  assert.ok(!all.includes('web3'));
  api.ref = 'alice';
  api.records.alice = { got: {}, parts: { all: ['web3', ...all.slice(1)] } };
  await page.evaluate(() => refreshAccount());
  await page.waitForFunction(() => !!achSaved?.parts.all);
  assert.equal(await page.evaluate(() => achDone(achById('all'))), all.length - 1);
  await page.evaluate(c => earn('all', c), all[0]);
  assert.ok((await got(page)).includes('all'));
  // web3 があったころに残りを全部入れていた人は、開いたときに取れる
  api.ref = null;
  await page.evaluate(() => refreshAccount());
  await page.evaluate(([key, parts]) => localStorage.setItem(key, JSON.stringify({ got: {}, parts: { all: parts } })), [KEY, all]);
  assert.ok((await got(await open())).includes('all'));
});

test('33個あり、どれにもアイコンがある。見ただけのブラウザには何も残さない', async t => {
  const { open } = await start(t);
  const page = await open();
  assert.equal(await page.evaluate(() => ACHIEVEMENTS.length), 33);
  assert.deepEqual(await page.evaluate(() => ACHIEVEMENTS.filter(a => !document.getElementById('ic-ach-' + a.id)).map(a => a.id)), []);
  assert.equal(await stored(page, KEY), null);
  // 取るまで名前と条件を隠すのは、ダイヤモンドだけ（2026-12-30 に本人が決定）
  assert.deepEqual(await page.evaluate(() => ACHIEVEMENTS.filter(a => (a.tier === 'd') !== !!a.secret).map(a => a.id)), []);
});

test('一覧の区分には数を出さず、途中の実績だけに進み具合を出す', async t => {
  const { open } = await start(t);
  const page = await open();
  await page.evaluate(() => { earn('mat'); earn('file', 'about'); earn('zen', 'forest'); });
  const view = await page.evaluate(() => {
    const box = document.createElement('div'); box.innerHTML = achievementsHTML();
    const text = id => box.querySelector(`[data-ach="${id}"]`).textContent;
    return { heads: [...box.querySelectorAll('h2')].map(e => e.textContent).join(''),
      file: text('file'), zen: text('zen'), aal: text('aal'), on: [...box.querySelectorAll('.ach-row.on')].map(e => e.dataset.ach),
      groups: ACH_GROUPS.map(g => g.items.map(a => !!a.secret)) };
  });
  assert.doesNotMatch(view.heads, /\d/);
  assert.match(view.file, /1 \/ 5/);
  assert.match(view.zen, /静かな場所\s*5つの場所で瞑想を続ける/); assert.match(view.zen, /1 \/ 5/); // ゴールドは見せる
  assert.match(view.aal, /？？？/); assert.doesNotMatch(view.aal, /難攻不落|AAL3|\d/); // 隠した実績は、進み具合も見せない
  assert.deepEqual(view.on, ['mat']);
  // 隠した実績は、中身に合う区分の最後に置く
  for (const g of view.groups) assert.deepEqual(g, [...g].sort((a, b) => a - b));
});

test('ポートの Buy Me Oil の番号は、最新のハイオクの価格になる', async t => {
  const { context, open } = await start(t);
  let price = { price: 201.4 };
  await context.route('http://localhost/data/oil-price.json', route => price ? route.fulfill({ json: price }) : route.abort());
  const page = await open();
  const cell = page.locator('#panel-ports .port-oil');
  const tab = name => page.click(`#panel-tabs [data-panel="${name}"]`);
  await tab('ports');
  await page.waitForFunction(() => document.querySelector('.port-oil').textContent === '201');
  assert.equal(await page.locator('#panel-ports .port-link', { hasText: 'buy-me-oil / ko-fi' }).getAttribute('href'), 'https://ko-fi.com/shinyatakeda');
  // 開き直すと読み直す。読めないとき・おかしな値のときは、前の番号のまま
  for (const [next, shown] of [[{ price: 192.4 }, '192'], [null, '192'], [{ price: 'x' }, '192'], [{ price: 18.46 }, '192'], [{ price: 189.5 }, '190']]) {
    price = next;
    await tab('terminal');
    const done = page.waitForEvent(next ? 'requestfinished' : 'requestfailed', r => r.url().endsWith('/data/oil-price.json'));
    await tab('ports');
    await done;
    await page.waitForTimeout(50);
    assert.equal(await cell.textContent(), shown);
  }
  // 言語を替えても番号は残る
  await page.evaluate(() => setLanguage('en'));
  assert.equal(await cell.textContent(), '190');
});

test('質問、ポート、明暗の切り替え、肩書き、choreomania で取れる', async t => {
  const { open } = await start(t);
  const page = await open();
  await page.evaluate(() => handleCommand('help'));
  await page.locator('.faq-item summary').first().click();
  await page.waitForFunction(() => !!achState.got.faq);
  // 外へ出ないように、開く動きだけを止めて押す
  await page.evaluate(() => {
    document.addEventListener('click', e => { if (e.target.closest('.port-link')) e.preventDefault(); });
    DOM.panelPorts.querySelector('.port-link').click();
  });
  assert.ok((await got(page)).includes('prt'));
  // 同じ明るさを選んだだけでは取れない
  const mode = await page.evaluate(() => { setAgentColorMode('light'); achState.got = {}; localStorage.removeItem(achKey()); setAgentColorMode('light'); return !!achState.got.thm; });
  assert.equal(mode, false);
  await page.evaluate(() => handleCommand('about'));
  assert.deepEqual(await page.evaluate(() => achState.parts.who), ['light']);
  await page.evaluate(() => setAgentColorMode('dark'));
  const now = await got(page);
  assert.ok(now.includes('thm') && now.includes('who'));
  // 1分続けたときだけ。途中でやめると、数え直す
  await page.clock.install();
  await page.evaluate(() => { installedExtensions.add('choreomania'); return handleCommand('choreomania'); });
  await page.clock.runFor(40000);
  await page.evaluate(() => stopExtensionEffect('choreomania'));
  await page.clock.runFor(40000);
  assert.equal((await got(page)).includes('dnc'), false);
  await page.evaluate(() => handleCommand('choreomania'));
  await page.clock.runFor(61000);
  assert.ok((await got(page)).includes('dnc'));
});

test('採決で3人とも反対したときと、プロフィールを編集したときに取れる', async t => {
  const { api, open } = await start(t);
  const page = await open();
  await page.evaluate(() => { earnFromReply(null, { mode: 'vote', against: 2 }); earnFromReply(null, { mode: 'debate' }); });
  assert.equal((await got(page)).includes('rej'), false);
  await page.evaluate(() => earnFromReply(null, { mode: 'vote', against: 3 }));
  assert.ok((await got(page)).includes('rej'));
  api.ref = 'alice';
  await page.evaluate(() => refreshAccount());
  assert.equal((await got(page)).includes('pic'), false);
  // 写真だけでも、名前だけでも取れる
  for (const [ref, edit] of [['alice', { icon: 'data:image/png;base64,iVBORw0KGgo=' }], ['bob', { icon: '', called: true }]]) {
    Object.assign(api, { ref }, edit);
    await page.evaluate(() => refreshAccount());
    assert.ok((await got(page)).includes('pic'), ref);
  }
});

test('タブの名前は、日本語の画面でも英語で出す', async t => {
  const { open } = await start(t);
  const page = await open();
  await page.evaluate(() => openAchievements());
  assert.equal(await page.evaluate(() => currentLang), 'ja');
  assert.match(await page.locator('[role="tab"][aria-selected="true"]').first().textContent(), /Achievements/);
});

test('中身を入れ替える前にそろえた印は引き継がず、今の33個をそろえたときに知らせる', async t => {
  const { api, open } = await start(t);
  const page = await open();
  const all = await page.evaluate(() => ACHIEVEMENTS.map(a => a.id));
  api.ref = 'alice';
  api.records.alice = { got: Object.fromEntries([...all.filter(id => id !== 'faq'), 'all20', 'all30', 'look8'].map(id => [id, 1700000000000])), parts: {} };
  await page.evaluate(() => refreshAccount());
  assert.deepEqual(await page.evaluate(() => ACH_ALL.filter(a => a.tier === 'p' && !achGot(a)).map(a => a.id)), ['look8', 'all30']);
  await page.evaluate(() => earn('faq'));
  assert.equal(await page.evaluate(() => achGot(ACH_PLATINUM)), true);
});

test('区分を全部取ると、区分のトロフィーが出て、知らせは1回だけ', async t => {
  const { open } = await start(t);
  const page = await open();
  // 取るまでも薄く出しておき、そろった区分だけ on になる
  const done = () => page.evaluate(() => {
    const box = document.createElement('div'); box.innerHTML = achievementsHTML();
    const heads = [...box.querySelectorAll('h2')];
    return heads.every(e => e.textContent.endsWith('🏆')) && heads.filter(e => e.classList.contains('on')).map(e => e.firstChild.textContent);
  });
  // 遊ぶ の、最後の1つを残して取る
  await page.evaluate(() => {
    const play = ACH_GROUPS.find(g => g.id === 'play7').items.filter(a => a.id !== 'mat');
    for (const a of play) for (let i = 0; i < (a.need || 1); i++) earn(a.id, 'p' + i);
  });
  assert.deepEqual(await done(), []);
  await page.evaluate(() => { achToasts = []; earn('mat'); earn('mat'); });
  assert.deepEqual(await done(), ['遊ぶ']);
  assert.deepEqual(await page.evaluate(() => achToasts.map(a => a.name[1])), ['中をのぞく', '「遊ぶ」をコンプリート']);
  // 開き直しても残り、もう知らせない
  await page.reload();
  await page.waitForFunction(() => booted && achReady);
  assert.deepEqual(await done(), ['遊ぶ']);
  assert.deepEqual(await page.evaluate(() => { earn('hrt'); return achToasts.length; }), 0);
  // トロフィーができる前にそろえていた人には、開いたときに渡す
  await page.evaluate(key => {
    const record = JSON.parse(localStorage.getItem(key));
    delete record.got[ACH_GROUPS.find(g => g.id === 'play7').trophy.id];
    localStorage.setItem(key, JSON.stringify(record));
  }, KEY);
  await page.reload();
  await page.waitForFunction(() => booted && achReady);
  assert.deepEqual(await done(), ['遊ぶ']);
  // 知らせから、その区分まで送る
  await page.evaluate(() => openAchievements(ACH_GROUPS.find(g => g.id === 'play7').trophy.id));
  assert.equal(await page.evaluate(() => document.activeElement.firstChild.textContent), '遊ぶ');
});

test('別々の日に7日で取れる。同じ日は1日に数える', async t => {
  const { api, open } = await start(t);
  api.ref = 'alice';
  api.records.alice = { got: { in: 1700000000000 }, parts: { day: ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04', '2026-01-05'] } };
  const page = await open();
  await page.evaluate(() => { earn('mat'); earn('hrt'); });
  assert.equal(await page.evaluate(() => achState.parts.day.length), 6);
  await page.evaluate(() => earn('day', '2026-01-06'));
  assert.ok((await got(page)).includes('day'));
});

test('サインイン、2つの方法、認証アプリ、2つのパスキー、AAL3', async t => {
  const { api, open } = await start(t);
  api.ref = 'alice';
  api.passkey = { passkey: true, password: true, passkeys: [{ id: 'k1' }], emails: {}, totp: { on: false } };
  const page = await open();
  assert.deepEqual(await page.evaluate(() => Object.keys(achState.got)), ['in']);
  api.methods = ['google', 'passkey'];
  await page.evaluate(() => refreshAccount());
  assert.deepEqual(await got(page), ['two']);
  const checkManage = async () => {
    await page.goto(manageUrl);
    await page.waitForFunction(() => window.__tkAccount?.state.account?.user?.ref === 'alice');
    await page.waitForTimeout(200);
    await page.goto(home);
    await page.waitForFunction(() => booted && achReady);
  };
  await checkManage();
  assert.deepEqual(await got(page), ['two']); // 同期するか分からないパスキーが1つだけでは、何も取れない
  api.passkey.totp = { on: true, at: 1, left: 10 };
  api.passkey.passkeys = [{ id: 'k1', synced: true }, { id: 'k2', synced: true }];
  await checkManage();
  await page.waitForFunction(() => achState.got.app && achState.got.dup);
  assert.deepEqual(await got(page), ['app', 'dup', 'two']);
  api.passkey.passkeys = [{ id: 'k3', synced: false, sure: false }]; // 未確認のものでは取れない
  await checkManage();
  assert.deepEqual(await got(page), ['app', 'dup', 'two']);
  api.passkey.passkeys = [{ id: 'k3', synced: false, sure: true }]; // Google が残っている間は、全体が AAL1 なので取れない
  await checkManage();
  assert.deepEqual(await got(page), ['app', 'dup', 'two']);
  Object.assign(api, { methods: ['passkey'] }); api.passkey.gate = 'shut';
  await checkManage();
  await page.waitForFunction(() => !!achState.got.aal);
  assert.ok(await page.evaluate(() => achToasts.some(a => a.id === 'aal') || document.querySelector('.ach-toast-open')?.textContent.includes('難攻不落')));
  // 外しても、取った実績は残る
  api.passkey.passkeys = []; api.passkey.totp = { on: false };
  await checkManage();
  assert.deepEqual(await got(page), ['aal', 'app', 'dup', 'two']);
});

test('なくした「戸締まり」の記録は「二重の扉」に替えて黙って引き継ぎ、「アカウント」のそろった印は外れる', async t => {
  const { api, open } = await start(t);
  api.ref = 'alice';
  api.records.alice = { got: Object.fromEntries(['in', 'pic', 'two', 'key', 'acct3'].map(id => [id, 1700000000000])), parts: {} };
  const page = await open();
  assert.deepEqual(await got(page), ['app', 'pic', 'two']);
  assert.deepEqual(await page.evaluate(() => [achCount(), achState.got.app, achToasts.length]), [4, 1700000000000, 0]);
  assert.doesNotMatch(await page.evaluate(() => achievementsHTML()), /戸締まり/);
});

test('アカウントの管理は、いちばん弱い方法に合わせたセキュリティレベルと、使える方法ごとの AAL を出す', async t => {
  const { api, context } = await start(t);
  api.ref = 'alice';
  const page = await context.newPage();
  const levels = async (methods, passkey) => {
    api.methods = methods;
    api.passkey = passkey && { passkey: passkey.passkeys.length > 0, emails: {}, totp: { on: false }, ...passkey };
    await page.goto('about:blank');
    await page.goto(manageUrl);
    await page.waitForFunction(() => document.querySelectorAll('.account-item').length > 3 && !document.body.textContent.includes('確認しています'));
    return page.evaluate(() => {
      const whole = document.querySelector('.account-aal-info .account-aal')?.textContent;
      return [whole || '', Object.fromEntries([...document.querySelectorAll('button.account-item:has(.account-aal)')].map(item => [item.querySelector('strong').textContent, item.querySelector('.account-aal').textContent]))];
    });
  };
  const [synced, unknown, hard, usb] = [{ id: 'a', name: '同期', synced: true }, { id: 'b', name: '不明', synced: null }, { id: 'c', name: '非同期', synced: false }, { id: 'd', name: '鍵', synced: null, store: 'Security key' }];
  assert.deepEqual(await levels(['google', 'passkey'], { password: true, gate: null, passkeys: [] }), ['AAL1', { Google: 'AAL1', パスワード: 'AAL1' }]);
  assert.deepEqual(await levels(['google', 'passkey'], { password: true, gate: 'shut', passkeys: [synced, hard] }), ['AAL1', { Google: 'AAL1', 同期: 'AAL2', 非同期: 'AAL3' }]);
  // オフのパスワードは数えない。オンの間は AAL1 に下がる
  assert.deepEqual(await levels(['passkey'], { password: true, gate: 'shut', passkeys: [synced, unknown, hard, usb] }), ['AAL2', { 同期: 'AAL2', 不明: 'AAL2', 非同期: 'AAL3', 鍵: 'AAL3' }]);
  assert.deepEqual(await levels(['passkey'], { password: true, gate: 'shut', passkeys: [hard, usb] }), ['AAL3', { 非同期: 'AAL3', 鍵: 'AAL3' }]);
  assert.deepEqual(await levels(['passkey'], { password: true, gate: 'open', left: 60000, passkeys: [hard] }), ['AAL1', { パスワード: 'AAL1', 非同期: 'AAL3' }]);
  // 認証アプリのコードも聞くなら、AAL1 の方法は AAL2 になる。アプリを使えない間は AAL1 のまま
  assert.deepEqual(await levels(['google', 'passkey'], { password: true, gate: 'open', left: 60000, passkeys: [hard], totp: { on: true, at: 1, left: 10 } }), ['AAL2', { Google: 'AAL2', パスワード: 'AAL2', 非同期: 'AAL3' }]);
  assert.deepEqual(await levels(['google'], { passkeys: [], totp: { on: true, ready: false, at: 1, left: 10 } }), ['AAL1', { Google: 'AAL1' }]);
  // リカバリーコードを持っていても、レベルは下げない
  assert.deepEqual(await levels(['passkey'], { password: true, gate: 'shut', codes: 1, passkeys: [hard] }), ['AAL3', { 非同期: 'AAL3' }]);
  // パスワードがあるか分からないときと、一覧を読めないときは、不明とする
  assert.deepEqual(await levels(['passkey'], { password: null, gate: null, passkeys: [hard] }), ['不明', { 非同期: 'AAL3' }]);
  assert.deepEqual(await levels(['passkey'], null), ['不明', {}]);
  assert.deepEqual(await levels(['google'], null), ['不明', {}]);
  // 説明は、押すかキーボードで開くまで隠す。描き直しても開いたまま
  const guide = page.getByText('最も弱い輪に、全体の強さは引きずられます');
  assert.equal(await guide.isVisible(), false);
  await page.locator('.account-aal-info summary').click();
  await guide.waitFor({ state: 'visible' });
  await page.evaluate(() => window.__tkAccount.renderAccount(true, 'aal'));
  assert.equal(await guide.isVisible(), true);
  assert.doesNotMatch(await page.locator('.account-aal-info').textContent(), /リカバリーコード/);
  assert.equal(await page.locator('.account-aal-info a').getAttribute('href'), 'https://pages.nist.gov/800-63-4/sp800-63b.html');
  assert.equal(await page.evaluate(() => document.activeElement.dataset.value), 'aal');
  await page.keyboard.press('Enter');
  await guide.waitFor({ state: 'hidden' });
});

test('認証アプリのコードをいつ聞くかは、登録前は本人確認後の画面に、登録済みは詳細に書く', async t => {
  const { api, context } = await start(t);
  Object.assign(api, { ref: 'alice', methods: ['google', 'passkey'] });
  const page = await context.newPage(), when = page.getByText('初めてのブラウザからサインインするときに');
  const logins = [];
  await page.route('**/user/api/login', route => {
    logins.push(route.request().postDataJSON());
    return route.fulfill({ json: { url: manageUrl + '?verified#account=confirm-totp-add' } });
  });
  await page.route('**/user/api/totp', route => route.fulfill({ json: { secret: 'TESTTEST', uri: 'otpauth://totp/test' } }));
  for (const [totp, password, mail] of [[{ on: true, at: 1, left: 10 }, true, 0], [{ on: false }, true, 1], [{ on: false }, false, 0]]) {
    api.passkey = { passkey: false, password, passkeys: [], emails: {}, totp };
    await page.goto('about:blank');
    await page.goto(manageUrl);
    await page.locator('[data-value="totp"]').waitFor();
    assert.equal(await when.count(), 0);
    const before = logins.length;
    await page.locator('[data-value="totp"]').click();
    if (totp.on) {
      await page.locator('[data-value="totp-change"]').waitFor();
      assert.equal(logins.length, before);
    } else {
      await page.locator('[data-value="totp-verify"]').waitFor();
      assert.equal(logins.length, before + 1);
      assert.deepEqual(logins.at(-1), { intent: 'totp-add', page: 'account', lang: 'ja' });
    }
    assert.equal(await when.count(), 1);
    assert.equal(await page.getByText('メールのコードの代わりに').count(), mail); // メールのコードを使っている人にだけ
    if (!totp.on) await page.click('[data-value="cancel"]');
  }
});

test('投げ銭の実績は、取るまで名前と条件を隠し、「つながる」に置く。その区分とコンプリートのトロフィーに要る', async t => {
  const { api, open } = await start(t);
  const page = await open();
  const view = () => page.evaluate(() => { const box = document.createElement('div'); box.innerHTML = achievementsHTML(); return { row: box.querySelector('[data-ach="oil"]').textContent.replace(/\s+/g, ' ').trim(), sum: box.querySelector('.ach-sum').textContent, rows: box.querySelectorAll('.ach-row').length }; });
  const before = await view(); assert.match(before.row, /？？？/); assert.doesNotMatch(before.row, /満タン|Buy Me Oil/); assert.equal(before.sum, '0 / 33'); assert.equal(before.rows, 33);
  assert.deepEqual(await page.evaluate(() => { const box = document.createElement('div'); box.innerHTML = achievementsHTML(); const h = [...box.querySelectorAll('h2')].at(-1); return [h.firstChild.textContent, [...h.nextElementSibling.children].map(e => e.dataset.ach)]; }), ['つながる', ['prt', 'let', 'day', 'oil']]);
  assert.deepEqual(await page.evaluate(() => ACH_GROUPS.map(g => g.items.length)), [5, 6, 5, 6, 7, 4]);
  api.ref = 'alice'; api.records.alice = { got: {}, parts: { oil: ['on'] } }; // サーバーが付けた形
  await page.evaluate(() => refreshAccount());
  await page.locator('.ach-toast-open', { hasText: '満タン' }).waitFor({ timeout: 20000 });
  const { row, sum } = await view(); assert.match(row, /満タン ?Buy Me Oil で支援する/); assert.match(row, /💎/); assert.match(sum, /^2 \/ 33/); assert.match(sum, /💎 1/);
  await page.waitForFunction(() => !!achSaved?.got.oil); assert.ok(api.records.alice.got.oil); // 取った時刻を保存する
  // 足す前に全部そろえた人の 🏆 は、投げ銭の実績が付くまで外れる。付くと戻って知らせる。ほかの区分の 🏆 は変わらない
  const old = Object.fromEntries((await page.evaluate(() => ACH_ALL.map(a => a.id))).filter(id => !['oil', 'link4'].includes(id)).map(id => [id, 1700000000000]));
  const cups = () => page.evaluate(() => ACH_ALL.filter(a => a.tier === 'p' && !achGot(a)).map(a => a.id));
  api.ref = 'bob'; api.records.bob = { got: { ...old }, parts: {} };
  await page.evaluate(() => refreshAccount()); assert.deepEqual(await cups(), ['link4', 'all30']);
  await page.waitForTimeout(1500); assert.ok(!api.writes.includes('bob')); // 外れても、送り直さない
  api.records.bob.parts.oil = ['on'];
  await page.evaluate(() => refreshAccount()); assert.deepEqual(await cups(), []);
  assert.deepEqual((await page.evaluate(() => achToasts.map(a => a.id))).filter(id => /^(look8|magi6|mine6|acct3|play7|link4|all30)$/.test(id)), ['link4', 'all30']);
});

test('アカウントに無い投げ銭の実績がブラウザに残っていても、消して、送り続けない', async t => {
  const { api, open } = await start(t);
  api.ref = 'alice'; api.records.alice = { got: { in: 1700000000000 }, parts: { day: [new Date().toLocaleDateString('sv')] } };
  const page = await open();
  await page.evaluate(key => localStorage.setItem(key + '.alice', JSON.stringify({ got: { oil: 1700000000000 }, parts: {} })), KEY);
  await page.reload(); await page.waitForFunction(() => booted && achReady);
  assert.deepEqual(await got(page), []); assert.doesNotMatch(await stored(page, KEY + '.alice') || '', /oil/);
  await page.waitForTimeout(1500); assert.deepEqual(api.writes, []);
  // それで全部そろっていても、コンプリートのトロフィーごと消す
  await page.evaluate(key => localStorage.setItem(key + '.alice', JSON.stringify({ got: Object.fromEntries(ACH_ALL.map(a => a.id).map(id => [id, 1700000000000])), parts: {} })), KEY);
  assert.deepEqual(await page.evaluate(() => { readAchievements(); return [achGot(ACH_PLATINUM), !!achState.got.oil]; }), [false, false]);
  await page.evaluate(key => { localStorage.removeItem(key + '.alice'); achState = { got: {}, parts: {} }; readAchievements(); }, KEY);
  // 開いている間に紛れ込んでも同じ
  await page.evaluate(key => localStorage.setItem(key + '.alice', JSON.stringify({ got: { in: 1700000000000, oil: 1700000000000 }, parts: {} })), KEY);
  await page.evaluate(() => earn('mat')); await page.waitForTimeout(2800); assert.equal(api.writes.length, 1); assert.deepEqual(await got(page), ['mat']);
});

const manage = async (context, url) => { const page = await context.newPage(); page.setDefaultTimeout(8000); await page.goto(url); return page; };
test('投げ銭の実績の受け取り: 見つかれば、何も聞かずに付いたことを出す', async t => {
  const { api, context } = await start(t); api.ref = 'alice'; api.tip = () => [200, { got: true }];
  const page = await manage(context, manageUrl + '#tip');
  await page.getByText('実績「満タン」が付いています').waitFor(); assert.equal(page.url(), manageUrl); assert.deepEqual(api.tips, [['tip', {}]]);
  await page.getByRole('button', { name: '実績を見る' }).waitFor(); await page.getByRole('button', { name: '閉じる' }).click(); await page.getByRole('heading', { name: 'アカウントの管理' }).waitFor();
  // 開いたままのページでリンクを開いたとき。確かめられなければ、そう知らせる
  api.tip = () => [200, { got: false, unsure: true }]; await page.evaluate(() => { location.hash = 'tip'; });
  await page.getByText('確かめられませんでした').waitFor(); await page.locator('[data-value="tip-to"]').waitFor(); assert.equal(page.url(), manageUrl);
});

test('投げ銭の実績の受け取り: アドレスが違う人は、アドレスとコードを入れる。直しとまちがいもできる', async t => {
  const { api, context } = await start(t); api.ref = 'alice';
  api.tip = (path, body) => path === 'tip' ? body.email ? [200, { sent: true }] : [200, { got: false }] : body.code === '123456' ? [200, { got: true }] : [400, { error: 'wrong_code' }];
  const page = await manage(context, manageUrl + '#tip'), to = page.locator('[data-value="tip-to"]'), code = page.locator('[data-value="tip-code"]'), alert = page.locator('.account-alert');
  await to.fill('x'); await to.press('Enter'); assert.match(await alert.innerText(), /メールアドレスを確かめて/);
  await to.fill('a@b.test'); await page.getByRole('button', { name: 'コードを送る' }).click(); await page.waitForFunction(() => document.activeElement?.dataset.value === 'tip-code');
  assert.match(await alert.innerText(), /投げ銭があれば、コードが届きます/);
  await page.getByRole('button', { name: '直す' }).click(); assert.equal(await to.inputValue(), 'a@b.test'); await to.fill('payer@tips.test'); await to.press('Enter'); await code.waitFor();
  await code.fill('12'); await code.press('Enter'); assert.match(await alert.innerText(), /6桁/);
  await code.fill('111111'); await code.press('Enter'); await page.getByText('コードが違います').waitFor(); assert.equal(await code.inputValue(), '111111');
  await code.fill('１２３ 456'); await code.press('Enter'); await page.getByText('実績「満タン」が付いています').waitFor();
  assert.deepEqual(api.tips.map(([path, body]) => [path, body.email || body.code]), [['tip', undefined], ['tip', 'a@b.test'], ['tip', 'payer@tips.test'], ['tip/verify', '111111'], ['tip/verify', '123456']]);
});

test('投げ銭の実績の受け取り: サインインしていなければ、サインインしてから続ける', async t => {
  const { api, context } = await start(t); api.tip = () => [200, { got: false }];
  const page = await manage(context, manageUrl + '#tip');
  await page.getByText('サインインすると、投げ銭の実績を受け取れます').waitFor(); assert.equal(api.tips, undefined);
  api.ref = 'alice'; await page.goto(manageUrl + '?x#account=signed-in');
  await page.locator('[data-value="tip-to"]').waitFor(); await page.getByRole('button', { name: 'キャンセル' }).click(); await page.getByRole('heading', { name: 'アカウントの管理' }).waitFor();
  await page.reload(); await page.getByRole('heading', { name: 'アカウントの管理' }).waitFor(); assert.equal(api.tips.length, 1); // もう一度は出さない
});

test('投げ銭の実績の受け取り: コードを待つ間に読み直されても続きから。開いたままのページでも、大事な知らせのあとでも、受け取れる', async t => {
  const { api, context } = await start(t); api.ref = 'alice';
  api.tip = (path, body) => path === 'tip' ? [200, body.email ? { sent: true } : { got: false }] : [200, { got: true }];
  const page = await manage(context, manageUrl + '#tip'), code = page.locator('[data-value="tip-code"]');
  await page.locator('[data-value="tip-to"]').fill('payer@tips.test'); await page.getByRole('button', { name: 'コードを送る' }).click(); await code.waitFor();
  await page.reload(); await code.waitFor(); assert.equal(await page.locator('[data-value="tip-to"]').inputValue(), 'payer@tips.test');
  await code.fill('123456'); await code.press('Enter'); await page.getByText('実績「満タン」が付いています').waitFor();
  await page.reload(); await page.getByRole('heading', { name: 'アカウントの管理' }).waitFor(); // 受け取ったあとは、もう出さない
  // リカバリーコードで入った人には、失くしたパスキーの知らせを先に見せ、次に開いたときに出す
  await page.evaluate(() => { sessionStorage.setItem('tk.account.tip', '1'); sessionStorage.setItem('tk.account.flow', String(Date.now())); }); const asked = api.tips.length;
  await page.goto('about:blank'); await page.goto(manageUrl + '#account=signed-in-rescued');
  await page.getByText('失くしたパスキー').first().waitFor(); assert.equal(api.tips.length, asked);
  await page.reload(); await page.getByRole('heading', { name: '投げ銭の実績' }).waitFor();
  // サインインしていない人が、開いたままのページで #tip のリンクを開いたとき
  api.ref = null; await page.evaluate(() => sessionStorage.clear()); await page.goto('about:blank'); await page.goto(manageUrl); await page.getByRole('button', { name: /Google/ }).first().waitFor();
  await page.evaluate(() => { location.hash = 'tip'; }); await page.getByText('サインインすると、投げ銭の実績を受け取れます').waitFor(); assert.equal(page.url(), manageUrl);
  api.ref = 'alice'; await page.goto('about:blank'); await page.goto(manageUrl + '#account=signed-in'); await page.getByRole('heading', { name: '投げ銭の実績' }).waitFor();
});
