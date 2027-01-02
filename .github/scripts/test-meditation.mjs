// node --test .github/scripts/test-meditation.mjs
// トップページ単体を開き、外部通信を遮断して検査する。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { contrast, sampleCss } from './check-design-system.mjs';
import { codePage, savePage } from '../../workers/accounts/src/code-page.js';
import { passkeyPage } from '../../workers/accounts/src/passkey-page.js';
import { appPage } from '../../workers/accounts/src/app-page.js';

const file = fileURLToPath(new URL('../../index.html', import.meta.url));
const accountRoot = fileURLToPath(new URL('../../account/', import.meta.url));
const url = 'http://localhost/?cmd=meditation';
const ACCOUNT_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

async function start(t, options = {}) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1100, height: 720 }, ...options });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route('**/*', route => route.request().url() === url
    ? route.fulfill({ path: file, contentType: 'text/html; charset=utf-8' }) : route.abort());
  await page.addInitScript(() => {
    window.contexts = [];
    const show = HTMLDialogElement.prototype.showModal;
    HTMLDialogElement.prototype.showModal = function () {
      if (this.matches('.meditation-overlay')) window.startedAt = performance.now();
      return show.call(this);
    };
    // 出力直前で波形を測る。検査中はブラウザが消音していてもよい。
    window.AudioContext = class extends AudioContext {
      constructor() {
        super();
        window.contexts.push(this);
        const out = this.createAnalyser();
        out.connect(super.destination);
        this.probe = out;
      }
      get destination() { return this.probe; }
      createBiquadFilter() { return this.filter = super.createBiquadFilter(); }
    };
  });
  await page.clock.install();
  await page.goto(url);
  const modal = page.locator('.meditation-overlay'), input = page.locator('#cmd-input');
  await modal.waitFor();
  async function run(cmd) {
    await input.fill(cmd);
    await input.press('Enter');
    await modal.waitFor();
  }
  const advance = ms => page.clock.fastForward(ms);
  const cue = text => page.locator('.meditation-cue').getByText(text, { exact: true }).waitFor();
  return { page, modal, input, run, advance, cue };
}

test('途中終了・段飛ばしは不可。通常、雨、森、海、虚空で順に解放し、同じタブで復元する', async t => {
  const { page, input, run, modal, advance } = await start(t);
  const status = () => page.evaluate(() => ({
    stage: meditationStage, satori: hasCmd('satori'), zen: settingGroups().find(g => g.key === 'accent').choices.some(([k]) => k === 'zen'),
    icon: DOM.statusBpm.firstElementChild.textContent, count: installedExtensions.size
  }));
  const initial = { stage: 0, satori: false, zen: false, icon: '♥', count: 1 };
  await advance(179000);
  await page.keyboard.press('Escape');
  assert.deepEqual(await status(), initial);
  const type = async text => { await input.fill(text); await input.press('Enter'); await advance(300); };
  for (const text of ['satori', 'meditation void silent', 'meditation rain', 'meditation silent silent']) {
    await type(text);
    assert.equal(await modal.count(), 0);
  }
  await run('meditation 3 silent');
  const result = page.locator('.meditation-result').last();
  for (const [i, next] of ['rain', 'forest', 'ocean', 'void', 'satori'].entries()) {
    await advance(181000);
    await modal.waitFor({ state: 'detached' });
    await advance(250);
    assert.deepEqual(await status(), { stage: i + 1, satori: i === 4, zen: i === 4, icon: '♥', count: 7 });
    assert.equal(await page.evaluate(() => installedExtensions.has('rebuild') || availableCmdKeys().includes('satori')), false);
    assert.equal((await result.innerText()).includes('oshitanka'), i === 4);
    assert.equal(await result.locator('[data-med-zen]').count(), i === 4 ? 1 : 0);
    if (!i) {
      await result.locator('[data-med-mode]').click();
      await page.locator('#zen-exit').click();
      await page.evaluate(() => chooseAccent('zen'));
      assert.notEqual(await page.evaluate(() => themeAccent), 'zen');
      await type('meditation ocean');
      assert.equal(await modal.count(), 0);
    }
    if (i === 4) {
      await result.locator('[data-med-zen]').click();
      assert.equal((await status()).icon, '○');
    }
    await result.locator('[data-med-run]').first().click();
    await modal.waitFor();
    if (i < 4) assert.equal(await modal.getAttribute('data-scene'), next);
    if (next === 'void') assert.equal(await modal.locator('[data-sound]').count(), 0);
    if (i < 3) {
      await page.keyboard.press('Space');
      await advance(1000);
      assert.equal(await modal.locator('[data-sound]').getAttribute('aria-pressed'), 'true');
    }
  }
  assert.equal(await modal.locator('.satori-field').count(), 1);
  await advance(8000);
  await modal.waitFor({ state: 'detached' });
  await type('bpm 88');
  assert.equal((await status()).icon, '○');
  await page.goto(url);
  await modal.waitFor();
  assert.equal((await status()).stage, 5);
  assert.equal(await page.evaluate(() => themeAccent), 'zen');
  assert.equal(await page.evaluate(() => sessionStorage.getItem('tk.zen')), '1');
  await page.keyboard.press('Escape');
  for (const [color, icon] of [['blue', '♥'], ['zen', '○'], ['green', '♥']]) {
    await page.keyboard.press('Control+k');
    await page.keyboard.press('t');
    await page.locator('#settings-options [data-value="' + color + '"]').click();
    assert.equal((await status()).icon, icon);
    assert.equal(await page.evaluate(() => sessionStorage.getItem('tk.zen')), color === 'zen' ? '1' : null);
    assert.equal((await status()).satori, true);
  }
  await type('meditation status');
  assert.match(await result.innerText(), /sudo akutagawa/);
  await page.evaluate(() => sessionStorage.clear());
  await page.goto(url);
  await modal.waitFor();
  assert.deepEqual(await status(), initial);
  assert.notEqual(await page.evaluate(() => themeAccent), 'zen');
});

test('ZENモードは初回完遂でレイアウトに追加。本文だけを中央に置き、Esc 2回で元に戻す', async t => {
  const { page, run, advance } = await start(t);
  await page.keyboard.press('Escape');
  const menu = page.locator('#btn-customize-layout');
  const zen = page.locator('#layout-options [data-group=mode][data-value=zen]');
  const exit = page.locator('#zen-exit');
  const chord = async () => { await page.keyboard.press('Control+k'); await page.keyboard.press('z'); };
  await menu.click();
  assert.equal(await zen.count(), 0);
  await page.locator('#layout-close').click();
  await chord();
  assert.equal(await exit.isVisible(), false);
  await run('meditation silent');
  await advance(181000);
  await menu.click();
  await page.locator('#layout-options [data-group=side][data-value=right]').click();
  const before = await page.evaluate(() => JSON.stringify(layout));
  await zen.click();
  await exit.waitFor();
  await page.waitForFunction(() => !document.fullscreenEnabled || document.fullscreenElement === document.documentElement);
  for (const id of ['titlebar', 'activitybar', 'sidebar', 'panel', 'agentdock', 'terminal-footer', 'tabbar', 'breadcrumb', 'editor-gutter']) {
    assert.equal(await page.locator('#' + id).isVisible(), false, id);
  }
  const rect = await page.locator('#editor-scroll').boundingBox();
  assert.ok(rect.x > 0 && Math.abs(2 * rect.x + rect.width - page.viewportSize().width) < 2);
  assert.equal(await page.evaluate(() => DOM.statusBpm.firstElementChild.textContent), '♥');
  await page.evaluate(() => showToast('test'));
  assert.equal(await page.locator('#toast-container .toast').count(), 0);
  await page.keyboard.press('Control+Shift+p');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  assert.equal(await exit.isVisible(), true);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.fullscreenElement && !zenMode);
  assert.equal(await page.evaluate(() => JSON.stringify(layout)), before);
  assert.equal(await menu.isVisible(), true);
  assert.equal(await page.locator('#panel').isVisible(), true);
  // ブラウザで全画面が無効でもショートカットとパレットで切り替えられる。
  await page.evaluate(() => Object.defineProperty(document, 'fullscreenEnabled', { value: false }));
  await chord();
  await exit.waitFor();
  await page.keyboard.press('Control+Shift+p');
  await page.locator('#cmd-palette-input').fill('>ZEN');
  await page.keyboard.press('Enter');
  assert.equal(await exit.isVisible(), false);
});

test('スマホのZENモードはタップで終了でき、開始前からの全画面は維持する', async t => {
  const { page, advance } = await start(t, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, locale: 'ja-JP' });
  await advance(181000);
  await page.evaluate(async () => { if (document.fullscreenEnabled) await document.documentElement.requestFullscreen(); });
  await page.tap('#btn-customize-layout');
  await page.tap('#layout-options [data-value=zen]');
  assert.equal(await page.locator('#editor').isVisible(), true);
  await page.tap('#zen-exit');
  assert.equal(await page.locator('#terminal-footer').isVisible(), true);
  assert.equal(await page.evaluate(() => !document.fullscreenEnabled || !!document.fullscreenElement), true);
});

test('無期限の瞑想は10分で1回だけ完遂扱い。繰り返しても先の場所は開かない', async t => {
  const { page, run, advance } = await start(t);
  await page.keyboard.press('Escape');
  await run('meditation infinity silent');
  await advance(599000);
  assert.equal(await page.evaluate(() => meditationStage), 0);
  await advance(1500);
  assert.equal(await page.evaluate(() => meditationStage), 1);
  await advance(600000);
  await page.keyboard.press('Escape');
  await run('meditation 5 silent');
  await advance(301000);
  assert.equal(await page.evaluate(() => meditationStage), 1);
});

test('サインイン中は MAGI 同期なしで進捗を読み書きし、別人やゲストへ引き継がない', async t => {
  const { page, run, modal, advance } = await start(t);
  let user = { ref: 'alice', name: 'Alice', methods: [], meditation: 4 };
  const writes = [];
  await page.route('**/user/api/**', route => {
    const req = route.request();
    if (req.url().endsWith('/session')) return route.fulfill({ json: { enabled: true, user, csrf: 'test' } });
    if (req.url().endsWith('/meditation')) {
      writes.push([req.headers()['x-st-account'], req.headers()['x-st-csrf'], req.postDataJSON()]);
      return route.fulfill({ json: { stage: 5 } });
    }
    return route.abort();
  });
  await page.evaluate(() => localStorage.setItem('tk.account.preview', '1'));
  await page.reload();
  await modal.waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => meditationStage), 4);
  await run('meditation void');
  await advance(181000);
  await page.waitForFunction(() => account.user.meditation === 5);
  assert.deepEqual(writes, [['alice', 'test', { stage: 5 }]]);
  await page.evaluate(() => chooseAccent('zen'));
  user = { ref: 'bob', name: 'Bob', methods: [], meditation: 0 };
  await page.evaluate(() => refreshAccount());
  await advance(500);
  assert.deepEqual(await page.evaluate(() => [meditationStage, hasCmd('satori'), themeAccent, DOM.statusBpm.firstElementChild.textContent]), [0, false, 'green', '♥']);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('tk.zen')), null);
  assert.doesNotMatch(await page.locator('#terminal-log').innerText(), /oshitanka/);
  await page.evaluate(() => accountSignedOut());
  assert.equal(await page.evaluate(() => meditationStage), 0);
  assert.equal(writes.length, 1);
});

test('ゲストの完遂を同じタブでサインインした本人へ移し、通信失敗後も順に再送する', async t => {
  const { page, advance, run } = await start(t);
  await advance(181000);
  await run('meditation rain silent');
  await advance(181000);
  // 旧版で通常の瞑想だけで選べた ZEN を保存していても、void 完遂までは使えない。
  await page.evaluate(() => { sessionStorage.setItem(meditationKey() + '.zen', '1'); localStorage.setItem('tk.account.preview', '1'); });
  const writes = [];
  await page.route('**/user/api/**', route => {
    const req = route.request();
    if (req.url().endsWith('/session')) return route.fulfill({ json: { enabled: true, csrf: 'token',
      user: { ref: 'member', methods: ['google'], meditation: 0 } } });
    if (!req.url().endsWith('/meditation')) return route.abort();
    const { stage } = req.postDataJSON();
    writes.push(stage);
    if (writes.length === 1) return route.abort();
    return route.fulfill({ json: { stage } });
  });
  await page.goto(url + '#account=signed-in');
  // 再接続（online）を見張り始めるのは、同期が始まるのと同時
  await page.waitForFunction(() => meditationOwner === 'member' && !meditationSaving.size && accountSyncing());
  assert.deepEqual(writes, [1]);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForFunction(() => account.user.meditation === 2);
  assert.deepEqual(writes, [1, 1, 2]);
  assert.notEqual(await page.evaluate(() => themeAccent), 'zen');
  await page.evaluate(() => accountSignedOut());
  assert.equal(await page.evaluate(() => meditationStage), 0);
});

async function accountPage(t) {
  const { page } = await start(t, { locale: 'en-US' });
  const api = { ref: 'alice', epoch: 1, stage: 0, offline: false, writes: [], cspViolations: [] };
  page.on('console', msg => { if (/Content Security Policy/i.test(msg.text())) api.cspViolations.push(msg.text()); });
  await page.context().route('**/*', route => {
    const reqUrl = new URL(route.request().url());
    if (reqUrl.origin !== 'http://localhost') return route.abort();
    if (reqUrl.pathname === '/design/system.css') return route.fulfill({ body: sampleCss(), contentType: 'text/css' });
    if (reqUrl.pathname === '/') return route.fulfill({ path: file, contentType: 'text/html; charset=utf-8' });
    if (reqUrl.pathname === '/account/' || reqUrl.pathname === '/account/index.html') {
      return route.fulfill({ path: accountRoot + 'index.html', contentType: 'text/html; charset=utf-8', headers: { 'Content-Security-Policy': ACCOUNT_CSP, 'Cross-Origin-Opener-Policy': 'same-origin' } });
    }
    if (reqUrl.pathname.startsWith('/account/')) {
      const name = reqUrl.pathname.slice('/account/'.length);
      const type = name.endsWith('.css') ? 'text/css; charset=utf-8' : 'application/javascript; charset=utf-8';
      return route.fulfill({ path: accountRoot + name, contentType: type });
    }
    return route.abort();
  });
  await page.unroute('**/*');
  await page.context().route('http://localhost/user/api/**', route => {
    const req = route.request(), path = req.url().split('/user/api/')[1];
    if (path === 'session') {
      if (api.offline) return route.abort();
      const user = api.ref && { ref: api.ref, name: api.ref, methods: ['google'], meditation: api.stage, epoch: api.epoch };
      return route.fulfill({ json: { enabled: true, deletable: true, csrf: 'test', user } });
    }
    if (path.startsWith('magi/sync')) { // MAGI は、サインインしている間いつも同期する
      api.synced = req.headers()['x-st-account'];
      return route.fulfill({ json: req.method() === 'GET' ? { items: [], cursor: 0, more: false } : { results: req.postDataJSON().items.map((item, i) => ({ id: item.id, rev: i + 1, status: 'ok' })) } });
    }
    if (path === 'passkey') return route.fulfill({ json: { passkey: false, email: 'a@example.com', adding: 'confirm' } });
    if (path === 'login') {
      api.login = req.postDataJSON();
      if (api.login.intent === 'add') return route.fulfill({ json: { url: '/account/?checked#account=confirm-add-passkey' } });
      return route.fulfill({ status: 429, json: { error: 'too_many' } });
    }
    api.writes.push([path, req.headers()['x-st-account'], req.postDataJSON().stage]);
    if (path === 'delete') { api.ref = null; return route.abort(); } // 削除後に応答だけ失われる
    if (path === 'meditation') api.stage = req.postDataJSON().stage;
    return route.fulfill({ json: { stage: api.stage } });
  });
  await page.evaluate(() => localStorage.setItem('tk.account.preview', '1'));
  return { page, api, home: 'http://localhost/', manage: 'http://localhost/account/' };
}

test('管理画面の大きいボタンは文が中央にあり、サインインの印と重ならない', async t => {
  const { page, api, manage } = await accountPage(t);
  const looks = () => page.evaluate(() => [...document.querySelectorAll('#account-options .account-button')].map(button => {
    const box = button.getBoundingClientRect(), icon = button.querySelector('svg')?.getBoundingClientRect(), range = document.createRange();
    range.selectNodeContents(button.querySelector('.setting-name').firstChild);
    const text = range.getBoundingClientRect();
    return { name: button.dataset.value, apart: !icon || icon.right < text.left, off: Math.round(Math.abs((text.left + text.right) - (box.left + box.right)) / 2) };
  }));
  const check = async names => {
    const seen = await looks();
    assert.deepEqual(seen.map(one => one.name), names);
    for (const { name, apart, off } of seen) assert.ok(apart && off <= 2, name + ' ' + apart + ' ' + off);
  };
  api.ref = null;
  await page.setViewportSize({ width: 320, height: 660 });
  await page.route('**/user/api/session', route => route.fulfill({ json: { enabled: true, methods: ['google', 'github', 'line', 'passkey'], user: null } }));
  await page.goto(manage);
  await page.locator('[data-value=google]').waitFor();
  await check(['google', 'github', 'line', 'email', 'email-signup']);
  await page.unroute('**/user/api/session');
  api.ref = 'alice';
  await page.reload();
  await page.locator('[data-value=profile]').waitFor();
  await page.evaluate(() => __tkAccount.showAccountView('all-out'));
  await check(['cancel', 'all-out-confirm']);
});

test('管理画面で追加を直接始め、10分経過・コード必須・従来の手順にも対応する', async t => {
  const { page, api, manage } = await accountPage(t);
  await page.setViewportSize({ width: 320, height: 660 });
  const user = { ref: 'alice', methods: ['passkey'], name: 'Alice' };
  const state = { passkey: false, password: true, gate: 'none', adds: true, adding: 'open', email: 'a@example.com', mail: true, totp: { on: false, ready: true } };
  let error = 'confirm_required', turn = 0;
  const posts = [], button = key => page.locator('[data-value="' + key + '"]');
  await page.route('**/user/api/session', route => route.fulfill({ json: { user, methods: ['google', 'github', 'line', 'passkey'], enabled: true, deletable: true, csrf: 'test' } }));
  await page.route('**/user/api/passkey', route => route.fulfill({ json: state }));
  await page.route('**/user/api/login', route => {
    posts.push(route.request().postDataJSON());
    return route.fulfill({ status: 403, json: { error } });
  });
  const open = async () => {
    await page.goto(manage + '?test=' + ++turn);
    await page.waitForFunction(() => document.body.innerText.includes('Authenticator app'));
  };
  const send = async key => {
    const count = posts.length;
    await button(key).click();
    await page.waitForFunction(() => !window.__tkAccount.state.accountBusy);
    assert.equal(posts.length, count + 1);
    return posts.at(-1);
  };
  await open();
  assert.match(await button('passkey').innerText(), /turns off your password.*Sign in again/s);
  assert.match(await button('delete').innerText(), /Sign in again/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.deepEqual(await send('link-google'), { intent: 'link', method: 'google', page: 'account', lang: 'en' });
  assert.equal((await send('add-confirm')).intent, 'add');
  error = 'code_required';
  await open();
  assert.equal((await send('link-line')).method, 'line');
  await button('totp-proof').fill('123456');
  assert.deepEqual(await send('totp-next'), { intent: 'link', method: 'line', code: '123456', page: 'account', lang: 'en' });
  await open();
  await page.evaluate(() => {
    sessionStorage.setItem('tk.zen', '1');
    dispatchEvent(new CustomEvent('tk-account-colors', { detail: 'dark' }));
  });
  const key = { intent: 'passkey', page: 'account', lang: 'en', theme: 'dark', accent: 'zen' };
  assert.deepEqual(await send('passkey'), key);
  await button('totp-proof').fill('345678');
  assert.deepEqual(await send('totp-next'), { ...key, code: '345678' });
  state.adding = 'code';
  await open();
  await button('passkey').click();
  await button('totp-proof').waitFor();
  state.adding = 'confirm';
  state.adds = false;
  state.totp.ready = false;
  await open();
  assert.match(await page.locator('.account-section-note').innerText(), /sign in again/);
  assert.equal(await button('totp').count(), 0);
  await button('passkey').click();
  await button('passkey-start').waitFor();
  user.methods = ['google'];
  state.adding = 'open';
  await open();
  await button('passkey').click();
  await button('add-start').waitFor();
  assert.match(await page.innerText('main'), /a@example.com/);
  assert.equal(posts.length, 6);
  assert.deepEqual(api.cspViolations, []);
});

test('管理画面で既存パスキーの接続と新規作成を区別し、作成できないときはQRでの追加を案内しない', async t => {
  const { page, manage } = await accountPage(t);
  await page.setViewportSize({ width: 320, height: 660 });
  await page.evaluate(() => localStorage.setItem('tk.language', 'ja'));
  await page.goto(manage);
  const key = page.locator('[data-value=passkey]');
  await page.locator('.account-section-note').waitFor();
  assert.match(await key.innerText(), /既存のパスキーを接続/);
  await key.click();
  await page.locator('[data-value=add-start]').waitFor();
  await page.waitForFunction(() => document.body.innerText.includes('a@example.com'));
  assert.match(await page.innerText('main'), /パスキーを使用して続行する.*初めて.*新規登録/s);
  const state = { adds: true, passkey: true, passkeys: [{ id: 'k1', store: 'Windows Hello' }] };
  await page.route('**/user/api/passkey', r => r.fulfill({ json: state }));
  await page.route('**/user/api/session', r => r.fulfill({ json: { user: { ref: 'alice', methods: ['google', 'passkey'] }, methods: ['google', 'passkey'], enabled: true } }));
  for (const [result, message] of [['linked-passkey', '既存のパスキーを接続しました。'], ['passkey-added-shut', '新しいパスキーを作成しました。'], ['linked-google', 'Googleを接続しました。'], ['linked', 'サインイン方法を接続しました。']]) {
    await page.evaluate(() => sessionStorage.setItem('tk.account.flow', String(Date.now())));
    await page.goto(manage + '?' + result + '#account=' + result);
    await page.getByText(message, { exact: false }).waitFor();
    await key.waitFor();
    assert.match(await key.innerText(), /新しいパスキーの保存先/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  }
  state.adds = false;
  await page.goto(manage + '?disabled');
  await page.getByText('Windows Hello').waitFor();
  assert.equal(await key.count(), 0);
});

// 本体で行った設定変更が管理画面にも伝わる。
const changePreference = (page, key, value) => page.evaluate(([key, value]) => {
  localStorage.setItem(key, value);
  dispatchEvent(new StorageEvent('storage', { key, newValue: value }));
}, [key, value]);

test('管理画面の開始元を本人確認後も保ち、認証アプリの登録前に失効の影響を示す', async t => {
  const { page, api, manage } = await accountPage(t);
  await page.route('**/user/api/passkey', r => r.fulfill({ json: { passkey: false, totp: { on: false, ready: true } } }));
  await page.route('**/user/api/login', r => {
    api.login = r.request().postDataJSON();
    return r.fulfill({ json: { url: manage + '?qr#account=confirm-totp-add' } });
  });
  await page.route('**/user/api/totp', r => r.fulfill({ json: { secret: 'TESTTEST', uri: 'otpauth://totp/test' } }));
  const back = () => page.locator('#acc-home').getAttribute('href');
  for (const [start, href] of [['?top', '/'], ['?web#account=manage&from=magi', '/magi-app/www/'], ['?recovery#account=manage', '/'], ['?android#account=manage&ref=alice', '/user/app#account=manage']]) {
    await page.goto(manage + start);
    await page.waitForSelector('[data-value=totp]');
    assert.equal(await back(), href);
    assert.equal(await page.locator('#acc-home-label, #acc-lang, #acc-theme, .acc-top').count(), 0);
  }
  await page.reload();
  await changePreference(page, 'tk.language', 'ja');
  assert.match(await page.innerText('[data-value=totp]'), /再サインイン/);
  await page.click('[data-value=totp]');
  await page.waitForSelector('[data-value=totp-verify]');
  assert.deepEqual(api.login, { intent: 'totp-add', page: 'account', lang: 'ja' });
  assert.equal(await back(), '/user/app#account=manage');
  assert.match(await page.innerText('main'), /初めてのブラウザ.*ほかの端末はサインアウト.*リカバリーコードは使えなく.*10個/s);
  await changePreference(page, 'tk.language', 'en');
  assert.match(await page.innerText('main'), /other devices will be signed out.*recovery codes will stop working.*10 new/s);
  assert.deepEqual(api.cspViolations, []);
});

test('管理画面は同じタブだけ ZEN 色を引き継ぎ、明暗の切り替えとサインアウトで面色も更新する', async t => {
  const { page, api, home, manage } = await accountPage(t);
  api.stage = 5;
  await page.goto(home);
  await page.waitForFunction(() => meditationStage === 5);
  await page.evaluate(() => { chooseAccent('blue'); chooseAccent('zen'); localStorage.setItem('magi_color_mode', 'dark'); });
  await page.goto(manage);
  const colors = p => p.evaluate(() => {
    const root = document.documentElement, style = getComputedStyle(root);
    return [root.dataset.accent, root.hasAttribute('data-zen'), document.querySelector('meta[name=theme-color]').content,
      style.getPropertyValue('--surface-color').trim(), style.getPropertyValue('--primary-color').trim()];
  });
  assert.deepEqual(await colors(page), ['zen', true, '#121b30', '#121b30', '#e7d5a9']);
  const other = await page.context().newPage();
  await other.goto(manage);
  assert.deepEqual(await colors(other), ['blue', false, '#181d21', '#181d21', '#60a5fa']);
  await other.close();
  await changePreference(page, 'magi_color_mode', 'light');
  assert.deepEqual(await colors(page), ['zen', true, '#f3efe5', '#f3efe5', '#72521d']);
  await page.route(home, r => r.fulfill({ body: '<!doctype html>', contentType: 'text/html' }));
  await page.click('[data-value=logout]');
  await page.waitForURL(home + '#account=sign-out');
  assert.equal(await page.evaluate(() => sessionStorage.getItem('tk.zen')), null);
  assert.deepEqual(api.cspViolations, []);
});

test('管理画面の再読み込みで本人とゲストの ZEN を区別し、前の利用者の色を残さない', async t => {
  const { page, api, home, manage } = await accountPage(t);
  api.stage = 5;
  await page.goto(home);
  await page.waitForFunction(() => meditationStage === 5);
  await page.evaluate(() => { chooseAccent('blue'); chooseAccent('zen'); });
  const check = async (ref, expected) => {
    await page.waitForFunction(ref => (window.__tkAccount?.state.account?.user?.ref ?? null) === ref &&
      window.__tkAccount?.state.account?.enabled, ref);
    assert.deepEqual(await page.evaluate(() => [document.documentElement.dataset.accent, sessionStorage.getItem('tk.zen')]),
      [expected, expected === 'zen' ? '1' : null]);
  };
  await page.goto(manage);
  await check('alice', 'zen');
  api.ref = 'bob';
  await page.reload();
  await check('bob', 'blue');
  api.ref = 'alice';
  await page.goto(home);
  await page.waitForFunction(() => themeAccent === 'zen');
  await page.goto(manage);
  await check('alice', 'zen');
  api.ref = null;
  await page.reload();
  await check(null, 'blue');
  await page.goto(home);
  await page.waitForFunction(() => account?.enabled && !account.user);
  await page.evaluate(() => { applyMeditationStage(5); chooseAccent('zen'); });
  await page.goto(manage);
  await check(null, 'zen');
  assert.deepEqual(api.cspViolations, []);
});

test('管理画面の幅320pxで削除確認とエラーの実際の文字色を全配色で調べる', async t => {
  const { page, api, manage } = await accountPage(t);
  await page.setViewportSize({ width: 320, height: 640 });
  const accents = await page.evaluate(() => Object.keys(THEME_COLORS));
  for (const error of [false, true]) {
    if (error) {
      api.ref = null;
      await page.evaluate(() => sessionStorage.setItem('tk.account.start', String(Date.now())));
    }
    await page.goto(manage + (error ? '?error#account=denied' : '#account=confirm-delete'));
    const target = page.locator(error ? '.account-alert.is-error' : '.account-button.danger');
    await target.waitFor();
    // セレクターの詳細度と継承を含め、ブラウザが実際に選んだ色を測る。
    const measure = () => target.evaluate((el, accents) => {
      const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
      const paint = color => { ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); return [...ctx.getImageData(0, 0, 1, 1).data]; };
      const results = [];
      for (const mode of ['light', 'dark']) for (const name of accents) {
        localStorage.setItem('magi_color_mode', mode);
        localStorage.setItem('tk.accent', name);
        if (name === 'zen') sessionStorage.setItem('tk.zen', '1');
        else sessionStorage.removeItem('tk.zen');
        dispatchEvent(new CustomEvent('tk-account-colors', { detail: mode }));
        const style = getComputedStyle(el);
        for (const a of el.getAnimations()) a.finish();
        paint(getComputedStyle(document.getElementById('site-account')).backgroundColor);
        results.push([mode, name, document.documentElement.dataset.accent, paint(style.backgroundColor), paint(style.color)]);
      }
      return results;
    }, accents);
    const check = async (state, focus, hover) => {
      assert.deepEqual(await target.evaluate(el => [el.matches(':focus-visible'), el.matches(':hover')]), [focus, hover], state);
      for (const [mode, name, applied, bg, text] of await measure()) {
        assert.equal(applied, name);
        assert.ok(contrast(bg, text) >= 4.5, [state, mode, name, bg, text].join(' '));
      }
    };
    await page.mouse.move(1, 1);
    await check(error ? 'エラー' : '通常', false, false);
    if (!error) {
      const cancel = page.locator('[data-value=cancel]');
      await cancel.focus();
      await page.keyboard.press('Tab');
      await check('キーボード', true, false);
      assert.equal(await target.evaluate(el => getComputedStyle(el).outlineWidth), '1px');
      await cancel.focus();
      await target.hover();
      await check('ホバー', false, true);
      // 通常時だけ古い配色に戻す強い指定も検出できることを確認する。
      await page.mouse.move(1, 1);
      await page.evaluate(() => {
        const sheet = document.querySelector('link[href^="/account/account.css"]').sheet;
        sheet.insertRule('#site-account #account-options .account-button.danger:not(:hover) { color: var(--on-error); background: var(--error-color) }', sheet.cssRules.length);
      });
      assert.ok((await measure()).some(([mode, , , bg, text]) => mode === 'dark' && contrast(bg, text) < 4.5));
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  }
  assert.deepEqual(api.cspViolations, []);
});

test('管理画面のWorker4ページは全配色・幅320pxでコントラスト4.5以上とキーボード操作・CSPを満たす', async t => {
  const { page, api } = await accountPage(t);
  await page.setViewportSize({ width: 320, height: 640 });
  const baseHeaders = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
  const accents = await page.evaluate(() => Object.keys(THEME_COLORS));
  const externalRequests = [];
  await page.context().route('http://localhost/user/**', async route => {
    const reqUrl = new URL(route.request().url());
    let res;
    if (reqUrl.pathname === '/user/code') {
      res = codePage(baseHeaders, { ja: true, path: '/user/code', waiting: true, coded: true, minutes: 10, notice: 'wrong', back: '/account/' });
    } else if (reqUrl.pathname === '/user/recovery') {
      res = savePage(baseHeaders, { ja: true, code: 'abcd-efgh-ijkl-mnop', next: '/account/' });
    } else if (reqUrl.pathname === '/user/app') {
      res = appPage(baseHeaders);
    } else if (reqUrl.pathname === '/user/passkey-preview') {
      res = passkeyPage(baseHeaders, { ja: true, home: 'http://localhost', theme: reqUrl.searchParams.get('t') || '', accent: reqUrl.searchParams.get('a') || '' });
    } else if (reqUrl.pathname === '/user/api/passkey/new') {
      return route.fulfill({ status: 500, json: { error: 'busy' } });
    } else return route.fallback();
    const headers = Object.fromEntries(res.headers.entries());
    return route.fulfill({ status: res.status, headers, body: await res.text() });
  });
  page.on('request', req => { if (!req.url().startsWith('http://localhost/')) externalRequests.push(req.url()); });

  const measureContrast = async (selectors, mode, accent) => page.evaluate(({ selectors, mode, accent }) => {
    const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    const paint = color => { ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); return [...ctx.getImageData(0, 0, 1, 1).data]; };
    const cardBg = getComputedStyle(document.querySelector('main')).backgroundColor;
    return selectors.map(sel => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const style = getComputedStyle(el);
      paint(cardBg);
      const bg = paint(style.backgroundColor);
      const fg = paint(style.color);
      return { sel, mode, accent, bg, fg, h: el.getBoundingClientRect().height, r: style.borderRadius };
    }).filter(Boolean);
  }, { selectors, mode, accent });

  const setPrefs = (mode, accent) => page.evaluate(({ mode, accent }) => {
    localStorage.setItem('magi_color_mode', mode);
    localStorage.setItem('tk.accent', accent === 'zen' ? 'blue' : accent);
    if (accent === 'zen') sessionStorage.setItem('tk.zen', '1');
    else sessionStorage.removeItem('tk.zen');
  }, { mode, accent });

  // 1. /user/code（エラー通知含む）: 全20配色で 4.5:1 以上、幅320px、ボタン高さ>=44px、角丸4px、キーボードTabでフォーカス枠1px
  for (const mode of ['light', 'dark']) {
    for (const accent of accents) {
      await setPrefs(mode, accent);
      await page.goto('http://localhost/user/code');
      assert.deepEqual(await page.evaluate(() => [document.documentElement.dataset.theme, document.documentElement.dataset.accent, document.documentElement.hasAttribute('data-zen')]),
        [mode, accent, accent === 'zen']);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
      for (const m of await measureContrast(['h1', '.lead', '.note.bad', 'label', 'input', 'form button:not(.plain)', 'button.plain', '.foot', '.foot a', '.quit a'], mode, accent)) {
        assert.ok(contrast(m.bg, m.fg) >= 4.5, JSON.stringify(m));
        if (m.sel.includes('button')) { assert.ok(m.h >= 44, m.sel); assert.equal(m.r, '4px', m.sel); }
      }
      if (mode === 'dark' && accent === 'zen') {
        await page.locator('input#code').focus();
        await page.keyboard.press('Tab');
        const [focused, outlineW] = await page.locator('form button:not(.plain)').evaluate(el => [el.matches(':focus-visible'), getComputedStyle(el).outlineWidth]);
        assert.deepEqual([focused, outlineW], [true, '1px']);
      }
    }
  }

  // 2. /user/recovery・/user/app・passkey-page: ダーク・ZEN・通常色で配色・角丸4px・幅320pxを確認
  await setPrefs('dark', 'blue');
  await page.goto('http://localhost/user/recovery');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  for (const m of await measureContrast(['h1', '.lead', 'output', '.button.next'], 'dark', 'blue')) {
    assert.ok(contrast(m.bg, m.fg) >= 4.5, JSON.stringify(m));
  }
  await page.goto('http://localhost/user/app');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  for (const m of await measureContrast(['h1', '.lead', 'a.button'], 'dark', 'blue')) {
    assert.ok(contrast(m.bg, m.fg) >= 4.5, JSON.stringify(m));
    if (m.sel === 'a.button') { assert.ok(m.h >= 44); assert.equal(m.r, '4px'); }
  }
  for (const [t, a] of [['dark', 'zen'], ['light', 'red'], ['', 'blue']]) {
    await page.goto(`http://localhost/user/passkey-preview?t=${t}&a=${a}`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
    assert.equal(await page.evaluate(() => document.documentElement.dataset.accent), a);
    assert.equal(await page.evaluate(() => document.documentElement.hasAttribute('data-zen')), a === 'zen');
    for (const m of await measureContrast(['h1', '.note.bad', 'button', '.quit a'], t || 'os', a)) {
      assert.ok(contrast(m.bg, m.fg) >= 4.5, JSON.stringify(m));
    }
  }
  assert.deepEqual(api.cspViolations, []);
  assert.deepEqual(externalRequests, []);
});

test('パスキーを作るページは、開いたらすぐ端末の画面を出し、取りやめ・登録中・失敗を伝える', async t => {
  const { page } = await accountPage(t), cdp = await page.context().newCDPSession(page), PLACE = 'https://passkey.auth.tk.st', b64 = text => Buffer.from(text).toString('base64url');
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  let answer;
  const cors = { 'Access-Control-Allow-Origin': PLACE, 'Access-Control-Allow-Credentials': 'true', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'POST' };
  await page.route(PLACE + '/**', async route => { const made = passkeyPage({}, { ja: true, home: 'https://tk.st', panel: true }); await route.fulfill({ headers: Object.fromEntries(made.headers), body: await made.text() }); });
  await page.route('https://tk.st/user/api/passkey/new**', async route => {
    const path = new URL(route.request().url()).pathname, say = (status, body) => route.fulfill({ status, headers: cors, contentType: 'application/json', body: JSON.stringify(body) });
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (path.endsWith('/done')) return route.fulfill({ contentType: 'text/html', body: '<p>done' });
    if (path.endsWith('/verify')) { const { status, body } = await new Promise(done => { answer = (status, body) => done({ status, body }); }); return say(status, body); }
    return say(200, { options: { challenge: b64('0123456789abcdef'), rp: { id: 'auth.tk.st', name: 'tk.st' }, user: { id: b64(String(Math.random())), name: 'a', displayName: 'a' }, pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }], excludeCredentials: [] } });
  });
  const button = page.getByRole('button', { name: 'パスキーを作成' }), saving = page.getByText('パスキーを登録しています…');
  await page.addInitScript(() => { const create = navigator.credentials.create.bind(navigator.credentials); let first = true; navigator.credentials.create = async options => { if (first) { first = false; await new Promise(done => setTimeout(done, 1500)); throw new DOMException('', 'NotAllowedError'); } return create(options); }; });
  let hold = 3400; const card = page.locator('main'), waits = () => new Promise(done => setTimeout(done, hold));
  await page.route('https://tk.st/user/api/passkey/new', async route => { if (route.request().method() === 'POST') await waits(); await route.fallback(); });
  await page.goto(PLACE + '/?panel=1');
  assert.equal(await card.isVisible(), false); await page.getByText('準備しています…').waitFor(); assert.equal(await button.isVisible(), false); // 通信が遅いとき
  await card.waitFor({ state: 'hidden' }); hold = 0; // 端末の画面が出ている間は、後ろに何も見せない
  const stopped = page.getByText('パスキーは、まだ追加されていません。'); await stopped.waitFor(); assert.equal(await page.getByText('キャンセル').isVisible(), true); // 押さなくても出し、取りやめた
  await button.click();
  await saving.waitFor(); assert.equal(await stopped.isVisible(), false); assert.equal(await button.isVisible(), false); assert.equal(await page.getByText('キャンセル').isVisible(), false);
  answer(400, { error: 'not_added', reason: 'A0E-400-0003' });
  await page.getByText('登録できませんでした。もう一度お試しください。 (A0E-400-0003)').waitFor(); assert.equal(await saving.isVisible(), false); assert.equal(await page.getByText('キャンセル').isVisible(), true);
  await button.click(); await saving.waitFor(); assert.equal(await page.getByText('登録できませんでした。').isVisible(), false);
  answer(200, { made: true });
  await page.waitForURL('https://tk.st/user/api/passkey/new/done?panel=1');
  // 開いてすぐの1回でも、端末で作ったあとの失敗は、黙って戻さずに知らせる
  const other = await page.context().newPage(), key = await page.context().newCDPSession(other); await key.send('WebAuthn.enable');
  await key.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'usb', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  await other.route('**/*', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/') { const made = passkeyPage({}, { ja: true, home: 'https://tk.st' }); return route.fulfill({ headers: Object.fromEntries(made.headers), body: await made.text() }); }
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (path.endsWith('/verify')) return route.fulfill({ status: 403, headers: cors, json: { error: 'confirm_required' } });
    return route.fulfill({ headers: cors, json: { options: { challenge: b64('0123456789abcdef'), rp: { id: 'auth.tk.st', name: 'tk.st' }, user: { id: b64('b'), name: 'b', displayName: 'b' }, pubKeyCredParams: [{ type: 'public-key', alg: -7 }], excludeCredentials: [] } } });
  });
  await other.goto(PLACE + '/'); await other.getByText('時間が切れました。もう一度始めてください。').waitFor(); await other.close();
});

test('ZENモードは同じタブで復元し、別の利用者への切り替えで解除する', async t => {
  const { page, api, home } = await accountPage(t);
  api.stage = 1;
  await page.goto(home);
  await page.waitForFunction(() => meditationStage === 1 && booted);
  await page.evaluate(() => setZenMode(true));
  await page.reload();
  await page.waitForFunction(() => zenMode && booted);
  assert.equal(await page.evaluate(() => !!document.fullscreenElement), false);
  const welcome = await page.locator('.gs-wrap').boundingBox();
  assert.ok(Math.abs(2 * welcome.x + welcome.width - page.viewportSize().width) < 2);
  await page.evaluate(() => runFromPalette('bpm 80'));
  assert.equal(await page.locator('#panel').isVisible(), true);
  await page.evaluate(() => setZenMode(true));
  api.ref = 'bob';
  api.stage = 0;
  await page.evaluate(() => refreshAccount());
  assert.equal(await page.locator('#zen-exit').isVisible(), false);
  await page.click('#btn-customize-layout');
  assert.equal(await page.locator('#layout-options [data-value=zen]').count(), 0);
});

test('別タブでアカウントが替わったら旧メニューと /account/ の削除確認を無効にする', async t => {
  const { page, api, home, manage } = await accountPage(t);
  await page.goto(home);
  // 利用者が分かっても、会話の保存先が開くまではタブに戻ったことを見張っていない。同期が始まるまで待つ
  await page.waitForFunction(() => account?.user?.ref === 'alice' && accountSyncing());
  await page.evaluate(() => {
    openAccount();
    window.oldLogout = accountOptions.querySelector('[data-value=logout]');
  });
  api.ref = 'bob';
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForFunction(() => account?.user?.ref === 'bob');
  assert.equal(await page.evaluate(() => accountDialog.open), false);
  await page.evaluate(() => { oldLogout.click(); openAccount(); });
  assert.equal(await page.locator('#account-options .account-name').textContent(), 'bob');
  // /account/ での削除確認も、別タブでアカウントが替わったら無効にする
  await page.goto(manage + '#account=confirm-delete');
  await page.waitForFunction(() => window.__tkAccount?.state.accountDeleting === true);
  api.ref = 'carol';
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForFunction(() => window.__tkAccount?.state.account?.user?.ref === 'carol');
  assert.equal(await page.evaluate(() => window.__tkAccount.state.accountDeleting), false);
  assert.deepEqual(api.writes, []);
});

test('サインイン中の同期・別アカウント切替時のデータ混入防止・外部ハッシュ偽装抑止', async t => {
  const { page, api, home } = await accountPage(t);
  const syncing = ref => page.waitForFunction(ref => account?.user?.ref === ref && accountSyncing() && accountSync.state().at, ref);
  await page.goto(home);
  await syncing('alice');
  assert.equal(api.synced, 'alice');
  assert.equal(await page.locator('[data-act=account].attention').count(), 0);
  // 端末にローカル会話が無いなら、別アカウントに切り替わってもそのまま同期する
  api.ref = 'bob';
  await page.evaluate(() => sessionStorage.setItem('tk.account.start', String(Date.now())));
  await page.goto(home + '?b#account=signed-in');
  await syncing('bob');
  assert.equal(api.synced, 'bob');
  assert.equal(await page.evaluate(() => accountDialog.open), false);
  assert.match(await page.textContent('#toast-container'), /Syncing your MAGI chats has started/);
  // 端末にカスタム指示が残っている状態で別アカウント（carol）に切り替わると、確認なしで同期しない
  await page.evaluate(() => {
    saveAgentPersonalization({ version: 1, enabled: true, preferred_name: '', custom_instructions: 'Bob secret note' });
    sessionStorage.setItem('tk.account.start', String(Date.now()));
  });
  api.ref = 'carol';
  api.synced = null;
  await page.goto(home + '?c1#account=signed-in');
  await page.waitForFunction(() => account?.user?.ref === 'carol' && accountOtherOwner && accountDialog.open);
  assert.equal(api.synced, null);
  assert.equal(await page.evaluate(() => accountSyncing()), false);
  assert.equal(await page.locator('[data-act=account].attention').count(), 1);
  // 「この端末の履歴を消して同期（推奨）」を選ぶと、前の人の設定を消去してから同期を開始する
  await page.click('#account-options [data-value="switch-clear"]');
  await syncing('carol');
  assert.equal(api.synced, 'carol');
  assert.equal(await page.evaluate(() => refreshAgentPersonalization()?.custom_instructions || ''), '');
  // 前の世代のまま止まっていた端末も、同じ人なら聞かずに合わせ直す
  await page.evaluate(() => accountSync.turnOff());
  api.epoch = 2;
  await page.reload();
  await syncing('carol');
  // 履歴をすべて削除したときは止まったままで、本人が再開する
  await page.evaluate(() => { localStorage.setItem('magi_history_cleared', 'x'); accountTouch(0); });
  await page.waitForFunction(() => !accountSyncing());
  await page.reload();
  await page.waitForFunction(() => account?.user);
  assert.equal(await page.evaluate(() => accountSyncing()), false);
  assert.equal(await page.locator('[data-act=account].attention').count(), 1);
  await page.click('[data-act=account]');
  await page.click('#account-options [data-value=sync]');
  await syncing('carol');
  // 止まったまま期限が切れても、サインインから戻れば始まる（開始印なしの URL 偽装では始めずモーダルも開かない）
  await page.evaluate(() => { accountDialog.close(); localStorage.setItem('magi_history_cleared', 'y'); accountTouch(0); });
  await page.waitForFunction(() => !accountSyncing());
  await page.goto(home + '?c2#account=signed-in');
  await page.waitForFunction(() => account?.user);
  assert.equal(await page.evaluate(() => accountSyncing()), false);
  api.ref = null;
  await page.goto(home + '?spoof#account=blocked');
  await page.waitForFunction(() => account && account.user === null);
  assert.equal(await page.evaluate(() => accountDialog.open), false);
  // 開始印がある正規の password-off エラーは、赤エラーとお問い合わせリンク付きで表示する
  await page.evaluate(() => sessionStorage.setItem('tk.account.start', String(Date.now())));
  await page.goto(home + '?pw#account=password-off');
  await page.waitForFunction(() => accountDialog.open);
  assert.equal(await page.locator('#account-options .account-alert.is-error[role="alert"] a[href="/contact/"]').count(), 1);
  api.ref = 'carol';
  await page.evaluate(() => sessionStorage.setItem('tk.account.start', String(Date.now())));
  await page.goto(home + '?d#account=signed-in');
  await syncing('carol');
});

test('/account/ で厳格 CSP のままプロフィール写真を切り抜いて保存し、パスキーをメールアドレス登録から足せる', async t => {
  const { page, api, manage } = await accountPage(t);
  await page.goto(manage);
  await page.waitForFunction(() => window.__tkAccount?.state.account?.user?.ref === 'alice');
  await page.evaluate(() => window.__tkAccount.showAccountView('profile'));
  // 左半分が赤、右半分が透明の、横長の画像
  const image = Buffer.from(await page.evaluate(() => {
    const canvas = Object.assign(document.createElement('canvas'), { width: 400, height: 200 }), draw = canvas.getContext('2d');
    draw.fillStyle = '#f00'; draw.fillRect(0, 0, 200, 200);
    return canvas.toDataURL('image/png').split(',')[1];
  }), 'base64');
  const pick = async () => { await page.setInputFiles('#account-options input[type=file]', { name: 'a.png', mimeType: 'image/png', buffer: image }); await page.waitForSelector('.account-crop canvas'); };
  await pick();
  assert.equal(await page.textContent('#account-title'), 'Adjust image');
  assert.equal(await page.locator('#account-options [data-value="no-photo"]').count(), 0);
  // 途中の描き直しでは壊れない。やめると元のまま
  await page.evaluate(() => window.__tkAccount.renderAccount());
  assert.equal(await page.locator('.account-crop').count(), 1);
  await page.click('#account-options [data-value=cancel]');
  assert.equal(await page.evaluate(() => window.__tkAccount.state.accountDraft.icon), '');
  await pick();
  // 左の端まで動かし、それ以上は動かない
  const box = await page.locator('.account-crop').boundingBox(), x = box.x + box.width / 2, y = box.y + box.height / 2;
  await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + 150, y + 40, { steps: 4 }); await page.mouse.move(x + 180, y + 40); await page.mouse.up();
  assert.deepEqual(await page.evaluate(() => [window.__tkAccount.state.accountDraft.crop.x, window.__tkAccount.state.accountDraft.crop.y]), [.5, 0]);
  await page.click('#account-options [data-value=zoom-out]'); // もう縮まないので、動かない
  assert.deepEqual(await page.evaluate(() => [window.__tkAccount.state.accountDraft.crop.x, window.__tkAccount.state.accountDraft.crop.zoom]), [.5, 1]);
  await page.click('#account-options [data-value=zoom-in]');
  assert.ok(Math.abs(await page.evaluate(() => window.__tkAccount.state.accountDraft.crop.zoom) - 1.2) < 1e-6);
  await page.focus('.account-crop'); for (let i = 0; i < 30; i++) await page.keyboard.press('ArrowRight');
  await page.click('#account-options [data-value=crop-save]');
  assert.equal(await page.textContent('#account-title'), 'Edit profile');
  // 編集中の言語切替で本文も日本語に変わり、入力途中の名前は保持される。未保存のまま × を押すと確認で離脱を止められる
  await page.fill('#account-name', 'Alice Draft');
  await changePreference(page, 'tk.language', 'ja');
  assert.equal(await page.textContent('#account-title'), 'プロフィールを編集');
  assert.equal(await page.inputValue('#account-name'), 'Alice Draft');
  let leaveDialog = '';
  page.once('dialog', d => { leaveDialog = d.message(); d.dismiss(); });
  await page.click('#acc-home');
  assert.match(leaveDialog, /破棄/);
  assert.equal(new URL(page.url()).pathname, '/account/');
  await changePreference(page, 'tk.language', 'en');
  assert.equal(await page.textContent('#account-title'), 'Edit profile');
  await page.fill('#account-name', 'alice');
  const pixel = await page.evaluate(async () => {
    const image = new Image(); image.src = window.__tkAccount.state.accountDraft.icon; await image.decode();
    const canvas = Object.assign(document.createElement('canvas'), { width: 192, height: 192 }), draw = canvas.getContext('2d');
    draw.drawImage(image, 0, 0); return [...draw.getImageData(180, 96, 1, 1).data];
  });
  assert.ok(pixel[0] > 200 && pixel[1] < 40 && pixel[3] === 255, String(pixel)); // 右の端まで赤い左半分
  await page.click('#account-options [data-value=save]');
  await page.waitForFunction(() => window.__tkAccount.state.accountView === 'manage');
  assert.deepEqual(api.writes.map(row => row[0]), ['profile']);
  // Google だけの人にもパスキーの行を出し、confirm なら直接本人確認へ進む。
  await page.click('#account-options [data-value=passkey]');
  await page.waitForURL(manage + '?checked');
  assert.deepEqual(api.login, { intent: 'add', method: 'passkey', page: 'account', lang: 'en' });
  await page.waitForFunction(() => document.querySelector('#account-options').textContent.includes('a@example.com'));
  assert.match(await page.innerText('#account-options'), /Continue with a passkey.*connect it.*Choose the passkey for a@example\.com.*Sign up/);
  const help = page.locator('#account-options .account-help');
  assert.equal(await help.locator('p').first().isVisible(), false);
  await help.locator('summary').click();
  assert.match(await help.innerText(), /choose Sign in.*passkey[\s\S]*recovery code/);
  assert.equal(await help.locator('a').getAttribute('href'), '/contact/');
  await page.click('#account-options [data-value=add-start]');
  await page.waitForFunction(() => !window.__tkAccount.state.accountBusy);
  assert.deepEqual(api.login, { intent: 'link', method: 'passkey', page: 'account', lang: 'en' });
  // 失敗結果で tk.account.start も消費され、直後の外部 #account=blocked 偽装を無視する
  api.ref = null;
  await page.evaluate(() => sessionStorage.setItem('tk.account.start', String(Date.now())));
  await page.goto(manage + '?d1#account=denied');
  await page.waitForFunction(() => window.__tkAccount?.state.account?.user === null);
  assert.equal(await page.locator('#account-options .account-alert.is-error').count(), 1);
  await page.goto(manage + '?d2#account=blocked');
  await page.waitForFunction(() => window.__tkAccount?.state.account?.user === null);
  assert.equal(await page.locator('#account-options .account-alert.is-error').count(), 0);
  assert.deepEqual(api.cspViolations, []);
});

test('同期を再開する直前の再確認で別のアカウントになったら、その人として同期する', async t => {
  const { page, api, home } = await accountPage(t);
  await page.goto(home);
  await page.waitForFunction(() => accountSyncing());
  await page.evaluate(() => accountSync.turnOff());
  api.ref = 'bob';
  await page.evaluate(() => accountAction(accountTurnOn));
  assert.equal(await page.evaluate(() => accountSync.state().owner), 'bob');
});

for (const result of ['signed-in', 'created']) {
  test('サインイン直後のセッション取得失敗から進捗を移せる ' + result, async t => {
    const { page, api, home } = await accountPage(t);
    await page.evaluate(() => { applyMeditationStage(5); chooseAccent('zen'); });
    api.offline = true;
    await page.goto(home + '#account=' + result);
    await page.waitForFunction(() => meditationStage === 5);
    api.offline = false;
    if (result === 'created') await page.reload();
    else await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.waitForFunction(() => account?.user?.meditation === 5);
    assert.deepEqual(api.writes, [1, 2, 3, 4, 5].map(n => ['meditation', 'alice', n]));
    assert.deepEqual(await page.evaluate(() => [themeAccent, sessionStorage.getItem('tk.meditation.v1.guest')]), ['zen', null]);
  });
}

test('セッション取得失敗の後、別タブでサインインした人には引き継がない', async t => {
  const { page, api, home } = await accountPage(t);
  await page.evaluate(() => applyMeditationStage(2));
  api.offline = true;
  await page.goto(home + '#account=signed-in');
  await page.waitForFunction(() => meditationStage === 2);
  api.offline = false;
  api.ref = 'bob';
  const other = await page.context().newPage();
  await other.goto(home + '#account=signed-in');
  await other.waitForFunction(() => account?.user?.ref === 'bob');
  await page.reload();
  await page.waitForFunction(() => account?.user?.ref === 'bob');
  assert.deepEqual(await page.evaluate(() => [meditationStage, sessionStorage.getItem('tk.meditation.v1.guest')]), [0, '2']);
  assert.deepEqual(api.writes, []);
});

test('アカウント削除の応答が失われても本人の進捗とZENだけを消す', async t => {
  const { page, api, home } = await accountPage(t);
  api.stage = 5;
  // トップページで進捗と ZEN を保存した後、旧 URL の #account=confirm-delete から /account/ へ引き継いで削除する
  await page.goto(home);
  await page.waitForFunction(() => meditationStage === 5);
  await page.evaluate(() => {
    chooseAccent('zen');
    localStorage.setItem('tk.account.last_method', 'google');
    sessionStorage.setItem('tk.meditation.v1.guest', '5');
    sessionStorage.setItem('tk.meditation.v1.guest.zen', '1');
  });
  await page.goto(home + '?del#account=confirm-delete');
  await page.waitForURL(u => u.pathname === '/account/');
  await page.waitForFunction(() => window.__tkAccount?.state.accountDeleting === true);
  assert.deepEqual(await page.evaluate(() => [document.documentElement.dataset.accent, sessionStorage.getItem('tk.zen')]), ['zen', '1']);
  await page.locator('#account-options [data-value=delete-confirm]').click();
  await page.waitForFunction(() => !window.__tkAccount.state.accountBusy && !window.__tkAccount.state.account.user);
  assert.deepEqual(await page.evaluate(() => ['alice', 'alice.zen', 'guest', 'guest.zen']
    .map(key => sessionStorage.getItem('tk.meditation.v1.' + key))), [null, null, '5', '1']);
  assert.equal(await page.evaluate(() => localStorage.getItem('tk.account.last_method')), null);
  assert.deepEqual(api.writes, [['delete', 'alice', undefined]]);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('tk.zen')), null);
});

test('黄金螺旋は導入だけ。最初の操作、10秒経過、動きを減らす設定で消える', async t => {
  const { page, modal, advance, run } = await start(t);
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 300)));
  // 螺旋だけが保存した Path2D を描く。毎フレーム描き直す呼吸の輪と区別する。
  await page.evaluate(() => {
    const ctx = CanvasRenderingContext2D.prototype;
    const stroke = ctx.stroke;
    ctx.stroke = function (path) {
      if (this.canvas.closest('.meditation-field') && path instanceof Path2D) window.spiralAlpha = this.globalAlpha;
      return stroke.apply(this, arguments);
    };
  });
  const opacityAfter = async ms => {
    await page.evaluate(() => { window.spiralAlpha = 0; });
    await advance(ms);
    return page.evaluate(() => window.spiralAlpha);
  };
  const intro = await opacityAfter(6000);
  assert.ok(intro > 0 && intro <= .13);
  await page.keyboard.down('Space');
  assert.equal(await opacityAfter(300), 0);
  await page.keyboard.up('Space');
  assert.equal(await opacityAfter(300), 0);
  await page.keyboard.press('Escape');
  await run('meditation silent');
  assert.ok(await opacityAfter(6000) > 0);
  assert.equal(await opacityAfter(4200), 0);
  assert.equal(await opacityAfter(125000), 0);
  await page.keyboard.press('Escape');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await run('meditation silent');
  assert.equal(await opacityAfter(6000), 0);
  assert.equal(await modal.locator('canvas').count(), 1);
});

async function trackRing({ page, modal, advance }) {
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 300)));
  // 輪の描画と中央の光点の描画、それぞれの原点を記録する。
  await modal.locator('canvas').evaluate(canvas => {
    const ctx = canvas.getContext('2d'), stroke = ctx.stroke, arc = ctx.arc;
    const origin = () => {
      const { e, f } = ctx.getTransform();
      return [e, f];
    };
    ctx.stroke = function (...args) {
      window.ring = origin();
      return stroke.apply(this, args);
    };
    ctx.arc = function (...args) {
      window.core = origin();
      return arc.apply(this, args);
    };
  });
  return async seconds => {
    const elapsed = await page.evaluate(() => performance.now() - window.startedAt);
    await advance(seconds * 1000 - Math.round(elapsed));
    const { core, ring } = await page.evaluate(() => ({ core: window.core, ring: window.ring }));
    assert.ok(Math.abs(core[0] - 550) < 1 && Math.abs(core[1] - 720 * .44) < 1);
    return Math.hypot(ring[0] - core[0], ring[1] - core[1]);
  };
}

test('光点を固定したまま輪が漂い、自動の呼気で戻る。動きを減らす設定では漂わない', async t => {
  const session = await start(t);
  const { page, modal } = session;
  const offsetAt = await trackRing(session);
  // 2回の吸気の頂点を比べ、拡大縮小以外の移動もあることを確かめる。
  assert.ok(Math.abs(await offsetAt(14) - await offsetAt(54)) > 3);
  await offsetAt(72);
  const cue = modal.locator('.meditation-cue');
  assert.equal(await cue.textContent(), 'It’s okay if your mind wanders.');
  assert.ok(await offsetAt(74.1) > 25);
  assert.equal(await cue.textContent(), 'Notice your exhale.');
  assert.ok(await offsetAt(80.1) < .01);
  assert.equal(await cue.textContent(), '');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal(await offsetAt(84), 0);
  assert.equal(await offsetAt(90), 0);
});

test('操作バーは7秒で隠れ、マウス移動やキーボードのフォーカスで再表示できる', async t => {
  const { page, modal, advance } = await start(t);
  const bar = modal.locator('.meditation-bar');
  const pointer = () => bar.evaluate(el => getComputedStyle(el).pointerEvents);
  await advance(8000);
  assert.equal(await pointer(), 'none');
  await page.mouse.move(540, 360);
  assert.equal(await pointer(), 'auto');
  await advance(5000);
  assert.equal(await pointer(), 'none');
  await page.keyboard.press('Tab');
  assert.equal(await pointer(), 'auto');
  assert.equal(await bar.locator('button:focus').count(), 1);
});

test('直リンクは無音で開始し、押す・離す・静寂・呼吸への誘導・帰還が続く', async t => {
  const { page, modal, input, advance, cue } = await start(t);
  await advance(9000);
  await cue('Notice your breath.');
  assert.match(await modal.innerText(), /Hold Space/);
  assert.equal(await page.evaluate(() => window.contexts.length), 0);
  await page.keyboard.down('Space');
  await advance(2200);
  await cue('Breathe in');
  assert.equal(await modal.locator('.meditation-help').textContent(), '');
  await page.waitForFunction(() => {
    const probe = window.contexts[0]?.probe;
    if (!probe) return false;
    const samples = new Float32Array(probe.fftSize);
    probe.getFloatTimeDomainData(samples);
    return samples.some(x => Math.abs(x) > .001);
  });
  await page.keyboard.up('Space');
  await cue('Breathe out');
  assert.equal(await input.inputValue(), '');
  await advance(34000);
  assert.equal(await modal.locator('.meditation-caption').innerText(), '');
  await advance(26000);
  assert.match(await modal.locator('.meditation-cue').textContent(), /mind wanders|your exhale/);
  await page.keyboard.down('Space');
  await advance(3000);
  await page.keyboard.up('Space');
  await advance(4300);
  assert.equal(await modal.locator('.meditation-cue').textContent(), '');
  await advance(57000);
  await page.locator('.meditation-overlay[data-quiet]').waitFor();
  assert.equal(await modal.locator('.meditation-caption').innerText(), '');
  await advance(33000);
  await cue('Notice the sounds around you.');
  await advance(13000);
  await modal.waitFor({ state: 'detached' });
  await page.waitForFunction(() => window.contexts[0].state === 'closed');
  assert.equal(await page.locator('#terminal-log').getByText('Welcome back.').count(), 1);
  assert.equal(await input.evaluate(el => el === document.activeElement), true);
});

test('自動吸気の頂点でも長押しで光と音が変化し、離した時だけ呼気に移る', async t => {
  const { page, modal, advance } = await start(t);
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 300)));
  const elapsed = await page.evaluate(() => performance.now() - window.startedAt);
  await advance(14000 - Math.round(elapsed));
  const label = () => modal.locator('.meditation-cue').textContent();
  const frequency = () => page.evaluate(() => window.contexts[0].filter.frequency.value);
  // 呼吸に同期しているか、中央の光点の半径で確認する。
  await modal.locator('canvas').evaluate(canvas => {
    const ctx = canvas.getContext('2d'), arc = ctx.arc;
    ctx.arc = function (x, y, r, ...args) {
      if (x === 0 && y === 0 && r < 10) window.coreRadius = r;
      return arc.call(this, x, y, r, ...args);
    };
  });
  const radius = () => page.evaluate(() => window.coreRadius);
  await page.keyboard.down('Space');
  await advance(100);
  assert.equal(await label(), 'Breathe in');
  const first = await radius();
  await page.waitForFunction(() => window.contexts[0].filter.frequency.value > 1000, null, { polling: 30 });
  const low = await frequency();
  await advance(4300);
  assert.equal(await label(), 'Release gently');
  const peak = await radius();
  assert.ok(peak > first);
  await page.waitForFunction(hz => window.contexts[0].filter.frequency.value > hz + 100, low, { polling: 30 });
  await page.keyboard.up('Space');
  await advance(100);
  assert.equal(await label(), 'Breathe out');
  await advance(4200);
  assert.ok(await radius() < peak);
  await page.waitForFunction(() => window.contexts[0].filter.frequency.value < 900, null, { polling: 30 });
});

test('71秒で手を離すと、呼気の間は輪が中央に近づき続ける', async t => {
  const session = await start(t);
  const { page, modal } = session;
  const offsetAt = await trackRing(session);
  const cue = modal.locator('.meditation-cue');
  await offsetAt(66.9);
  await page.keyboard.down('Space');
  let distance = await offsetAt(71);
  assert.equal(await cue.textContent(), 'It’s okay if your mind wanders.');
  await page.keyboard.up('Space');
  for (let second = 72; second <= 77; second++) {
    const next = await offsetAt(second);
    assert.ok(next < distance, `${second}秒で ${distance} → ${next}`);
    if (second === 72) assert.equal(await cue.textContent(), 'Notice your exhale.');
    distance = next;
  }
  assert.ok(distance < .01);
  assert.equal(await modal.locator('.meditation-caption').innerText(), '');
});

test('音声の取得中に無音で瞑想を始めると、MAGIの読み上げを中止する', async t => {
  const { page, run } = await start(t);
  await page.keyboard.press('Escape');
  await page.evaluate(() => {
    const original = window.fetch;
    window.fetch = (_, { signal }) => new Promise((_, reject) => {
      window.speechRequest = signal;
      signal.addEventListener('abort', () => reject(signal.reason));
    });
    try {
      agentSpeech().toggle(document.createElement('button'), 'test', 'test', 'en');
    } finally { window.fetch = original; }
  });
  assert.equal(await page.evaluate(() => agentSpeechPlayer.active().dataset.state), 'loading');
  await run('meditation silent');
  assert.ok(await page.evaluate(() => window.speechRequest.aborted && !agentSpeechPlayer.active()));
});

test('Space長押しでの自動終了と途中終了で空白が漏れず、次のSpaceは入力できる', async t => {
  const { page, modal, input, advance, run } = await start(t);
  for (const automatic of [true, false]) {
    if (!automatic) await run('meditation silent');
    await advance(160000);
    await page.keyboard.down('Space');
    if (automatic) await advance(21000);
    else await page.keyboard.press('Escape');
    await modal.waitFor({ state: 'detached' });
    await page.keyboard.down('Space');
    await page.keyboard.up('Space');
    assert.equal(await input.inputValue(), '');
    await page.keyboard.press('Space');
    assert.equal(await input.inputValue(), ' ');
  }
});

test('短い呼吸を繰り返して手を離すと、そのテンポで自動の呼吸を続ける', async t => {
  const { page, modal, advance, cue } = await start(t);
  await advance(16000);
  for (let i = 0; i < 2; i++) {
    await page.keyboard.down('Space');
    await advance(1600);
    await page.keyboard.up('Space');
    await advance(2000);
  }
  // 直前の呼気は約4.2秒。初期値の6秒のままなら、5秒後はまだ「吐いて」。
  await advance(3000);
  assert.equal(await modal.locator('.meditation-cue').textContent(), 'Breathe in');
  await advance(2400);
  await cue('Breathe out');
  await page.keyboard.press('Escape');
  await modal.waitFor({ state: 'detached' });
});

test('5分・10分・無期限、消音、Esc、再読み込みと引数エラー', async t => {
  const { page, modal, input, advance, run } = await start(t, { reducedMotion: 'reduce' });
  await page.keyboard.press('Escape');
  await input.fill('meditation 3 5');
  await input.press('Enter');
  await page.getByText('Usage: meditation', { exact: false }).first().waitFor();
  assert.equal(await modal.count(), 0);
  for (const minutes of [5, 10]) {
    await run('meditation ' + minutes + ' silent');
    assert.equal(await modal.locator('[data-sound]').count(), 0);
    await page.keyboard.press('Space');
    await advance(minutes * 60000 - 9000);
    assert.equal(await modal.count(), 1);
    await advance(10000);
    await modal.waitFor({ state: 'detached' });
  }
  assert.equal(await page.evaluate(() => window.contexts.length), 0);
  await run('meditation infinity');
  await advance(3600000);
  await page.locator('.meditation-overlay[data-quiet]').waitFor();
  await page.keyboard.press('Space');
  await page.evaluate(() => softReload());
  assert.equal(await modal.count(), 0);
  assert.equal(await page.evaluate(() => window.contexts.at(-1).state), 'closed');
  assert.doesNotMatch(await page.locator('#terminal-log').innerText(), /Welcome back/);
});

test('隠れた音・終了ボタンの位置をタップしてもバーの再表示だけに留める', async t => {
  const { page, modal, advance } = await start(t, {
    viewport: { width: 375, height: 780 }, hasTouch: true, isMobile: true
  });
  const sound = modal.locator('[data-sound]'), exit = modal.locator('[data-exit]');
  for (const button of [sound, exit]) {
    await advance(9000);
    assert.equal(await button.evaluate(el => getComputedStyle(el).pointerEvents), 'none');
    const { x, y, width, height } = await button.boundingBox();
    await page.touchscreen.tap(x + width / 2, y + height / 2);
    assert.equal(await modal.count(), 1);
    assert.equal(await modal.getAttribute('data-quiet'), null);
    assert.equal(await sound.getAttribute('aria-pressed'), 'false');
    assert.equal(await page.evaluate(() => window.contexts.length), 0);
  }
  await exit.tap();
  await modal.waitFor({ state: 'detached' });
});

test('スマホでの長押し、キャンセル、タブ非表示での一時停止、音の切り替えと終了', async t => {
  const { page, modal, run, advance, cue } = await start(t, {
    viewport: { width: 375, height: 780 }, hasTouch: true, isMobile: true
  });
  await modal.locator('[data-exit]').tap();
  await page.evaluate(() => setLanguage('ja'));
  await run('meditation');
  await advance(8000);
  await cue('呼吸に意識を向けてみましょう。');
  assert.match(await modal.innerText(), /画面に指を置いて/);
  const sound = modal.locator('[data-sound]');
  assert.equal(await sound.evaluate(el => getComputedStyle(el).pointerEvents), 'none');
  await page.touchscreen.tap(180, 32);
  assert.equal(await modal.getAttribute('data-quiet'), null);
  await sound.tap();
  assert.equal(await sound.getAttribute('aria-pressed'), 'false');
  await sound.tap();
  assert.equal(await sound.getAttribute('aria-pressed'), 'true');
  const session = await page.context().newCDPSession(page);
  const touch = type => session.send('Input.dispatchTouchEvent', { type,
    touchPoints: type === 'touchStart' ? [{ x: 190, y: 340 }] : [] });
  await touch('touchStart');
  await advance(2000);
  await cue('息を吸って');
  await touch('touchCancel');
  await cue('ゆっくり吐いて');
  const hide = value => page.evaluate(hidden => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
    document.dispatchEvent(new Event('visibilitychange'));
  }, value);
  await hide(true);
  await page.waitForFunction(() => window.contexts.at(-1).state === 'suspended');
  await advance(240000);
  await hide(false);
  await page.waitForFunction(() => window.contexts.at(-1).state === 'running');
  await cue('ゆっくり吐いて');
  await page.touchscreen.tap(180, 32);
  await modal.locator('[data-exit]').tap();
  await modal.waitFor({ state: 'detached' });
  await page.locator('#terminal-log').getByText('おかえりなさい。').waitFor();
});

test('管理画面の見出しで階層を戻り、削除の確認を Esc で閉じても実行しない', async t => {
  const { page, api, home, manage } = await accountPage(t);
  await page.route('**/user/api/devices', r => r.fulfill({ json: { devices: [] } }));
  await page.setViewportSize({ width: 320, height: 560 });
  await page.goto(manage);
  await page.click('[data-value=devices]');
  await page.waitForSelector('#acc-back');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  await page.click('#acc-back');
  await page.waitForSelector('[data-value=devices]');
  assert.equal(await page.evaluate(() => document.activeElement.dataset.value), 'devices');
  assert.ok(await page.isHidden('#acc-back'));
  await page.goto(manage + '?verify#account=confirm-delete');
  await page.waitForSelector('[data-value=delete-confirm]');
  await page.keyboard.press('Escape');
  await page.waitForURL(home);
  assert.equal(api.ref, 'alice');
  assert.ok(!api.writes.some(([name]) => name === 'delete'));
  assert.deepEqual(api.cspViolations, []);
});

async function panelFixture(t, options = {}) {
  const { panelPage, PANEL, allowPanel, preflight } = await import('../../workers/accounts/src/panel.js');
  const home = 'https://tk.st', env = { PUBLIC_ORIGIN: home, PANEL_ORIGIN: PANEL };
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'ja-JP', ...options });
  page.setDefaultTimeout(10000);
  let user = { ref: 'alice', name: 'Alice', methods: ['google'], epoch: 1, meditation: 5, achievements: { got: {}, parts: {} } };
  let noPanelSession = false, panelSession = null, authDelay = 0;
  let achFailOnce = true, logoutBlockOnce = true, beforeReply;
  const errors = [], deleted = [], analytics = [], achPosts = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', async route => {
    const req = route.request(), u = new URL(req.url());
    const send = async res => route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() });
    if (u.origin === home && u.pathname === '/') return route.fulfill({ path: file, contentType: 'text/html; charset=utf-8' });
    if (u.origin === PANEL) {
      if (u.pathname === '/return' || u.pathname === '/resume.js') return send(await panelPage(new Request(u), u, {}));
      if (u.pathname === '/design/system.css') return route.fulfill({ body: sampleCss(), contentType: 'text/css' });
      if (u.pathname === '/') return route.fulfill({ path: accountRoot + 'index.html', contentType: 'text/html; charset=utf-8',
        headers: { 'Content-Security-Policy': ACCOUNT_CSP.replace("connect-src 'self'", 'connect-src ' + home).replace("frame-ancestors 'none'", 'frame-ancestors ' + home) } });
      if (/^\/account\/(theme\.js|account\.(js|css))$/.test(u.pathname)) return route.fulfill({ path: accountRoot + u.pathname.slice(9) });
    }
    if (u.origin === 'https://auth.tk.st' && authDelay) await new Promise(done => setTimeout(done, authDelay));
    if (u.origin === 'https://auth.tk.st') return route.fulfill({ contentType: 'text/html', body: '<a href="' + PANEL + '/return#account=confirm-delete">Verify</a>' });
    if (u.origin === home && u.pathname.startsWith('/user/api/')) {
      const headers = new Headers(), key = u.pathname.slice(10);
      if (req.method() === 'OPTIONS') return send(preflight(new Request(u, { method: 'OPTIONS', headers: await req.allHeaders() }), env));
      if ((await req.allHeaders()).origin === PANEL) allowPanel(headers);
      if (key === 'session' && noPanelSession && (await req.allHeaders()).origin === PANEL) {
        return route.fulfill({ headers: Object.fromEntries(headers), json: { user: null, enabled: true } });
      }
      if (key === 'session' && panelSession && (await req.allHeaders()).origin === PANEL) {
        // サーバーは、終わらせた理由を最初の1回だけ返す
        const json = panelSession;
        panelSession = null;
        user = json.user;
        return route.fulfill({ headers: Object.fromEntries(headers), json });
      }
      if (key === 'profile' && !user) return route.fulfill({ status: 401, headers: Object.fromEntries(headers), json: { error: 'signed_out' } });
      if (key === 'achievements') {
        const body = req.postDataJSON(), fromPanel = (await req.allHeaders()).origin === PANEL;
        if (fromPanel) achPosts.push(body);
        if (fromPanel && achFailOnce) { achFailOnce = false; return route.fulfill({ status: 500, headers: Object.fromEntries(headers), json: { error: 'internal' } }); }
        if (user) user = { ...user, achievements: body };
        return route.fulfill({ headers: Object.fromEntries(headers), json: { achievements: body } });
      }
      if (key === 'magi/sync' && logoutBlockOnce && req.method() === 'POST') {
        logoutBlockOnce = false;
        return route.fulfill({ status: 500, headers: Object.fromEntries(headers), json: { error: 'internal' } });
      }
      if (key === 'delete') { deleted.push(key); user = null; }
      if (beforeReply && req.method() === 'POST' && await beforeReply(key) === 'abort') return route.abort();
      if (key === 'login') assert.deepEqual(req.postDataJSON(), { intent: 'delete', page: 'panel', lang: 'ja' });
      return route.fulfill({ headers: Object.fromEntries(headers), json: key === 'session' ? { user, enabled: true, csrf: 'test', deletable: true }
        : key === 'login' ? { url: 'https://auth.tk.st/authorize' }
        : key === 'passkey' ? { passkey: false, email: 'private@example.com', totp: { on: true, ready: true, left: 5 } }
        : key === 'totp/codes' ? { codes: ['sample-recovery'] }
        : { items: [], results: [], cursor: 0, more: false } });
    }
    if (req.frame() !== page.mainFrame() && /ahrefs|googletagmanager|clarity/.test(u.hostname)) analytics.push(u.hostname);
    return route.abort();
  });
  await page.goto(home);
  await page.waitForFunction(() => booted && account?.user?.ref === 'alice');
  const open = async () => {
    await page.evaluate(() => openAccount());
    await page.click('#account-options [data-value=manage]');
  };
  const panel = page.frameLocator('#manage-panel iframe');
  const verify = async () => {
    await open();
    await panel.locator('[data-value=delete]').click();
    await page.getByText('Verify').click();
    await panel.locator('[data-value=delete-confirm]').waitFor();
  };
  return { page, home, open, panel, errors, deleted, analytics, achPosts, verify,
    onPost(fn) { beforeReply = fn; },
    omitPanelSession(value) { noPanelSession = value; }, answerPanel(json) { panelSession = json; },
    signOut() { user = null; }, signIn(value) { user = value; }, delayAuth(ms) { authDelay = ms; } };
}

test('管理画面を別オリジンのまま開閉し、本人確認から削除の最終確認に戻る', async t => {
  const { page, home, open, panel, errors, deleted, analytics, achPosts, verify } = await panelFixture(t);
  // テーマ（ダーク・青）と ZEN アクセントが子フレームに引き継がれ、実績の初回送信失敗も開き直しで再送される
  await page.evaluate(async () => {
    applyTheme(true);
    chooseAccent('blue');
    window.stillHere = true;
    agentInput.value = 'draft';
    if (webHistory) await webHistory.ready;
    const sample = [{ id: 'keep-1', title: 'Saved chat', timestamp: Date.now(), history: [{ role: 'user', text: 'hello' }] }];
    if (webHistory?.active) { webHistory.setSessions(sample); await webHistory.flush(); }
    else localStorage.setItem('magi_saved_sessions', JSON.stringify(sample));
  });
  await open();
  await panel.locator('[data-value=profile]').waitFor();
  assert.deepEqual(await panel.locator(':root').evaluate(el => [el.dataset.theme, el.dataset.accent, el.hasAttribute('data-zen')]), ['dark', 'blue', false]);
  assert.equal(achPosts.length, 1);
  assert.equal(await page.evaluate(() => document.querySelector('#manage-panel iframe').contentDocument), null);
  await panel.locator('[data-value=profile]').click();
  await panel.locator('#account-name').fill('New');
  await panel.locator('#acc-home').click();
  await panel.locator('dialog button').first().click();
  assert.equal(await panel.locator('#account-name').inputValue(), 'New');
  await panel.locator('#acc-home').click();
  await panel.locator('dialog button').last().click();
  await page.locator('#manage-panel').waitFor({ state: 'detached' });
  assert.deepEqual(await page.evaluate(() => [window.stillHere, agentInput.value, location.pathname]), [true, 'draft', '/']);
  // ZEN アクセントで開き直すと ZEN が反映され、前回失敗した実績（app）が再送される
  await page.evaluate(() => chooseAccent('zen'));
  await open();
  await panel.locator('[data-value=profile]').waitFor();
  assert.deepEqual(await panel.locator(':root').evaluate(el => [el.dataset.theme, el.dataset.accent, el.hasAttribute('data-zen')]), ['dark', 'zen', true]);
  await page.waitForFunction(() => true);
  assert.ok(achPosts.length >= 2 && achPosts.at(-1).parts?.app?.includes('on'));
  // 管理モーダルからサインアウトすると親のサインアウトダイアログが開き、失敗時はキャンセルでアカウントメニューに戻る
  await panel.locator('[data-value=logout]').click();
  await page.locator('#site-account[open] [data-value=cancel-logout]').waitFor();
  await page.click('#site-account[open] [data-value=cancel-logout]');
  await page.locator('#account-options [data-value=manage]').waitFor();
  await page.evaluate(() => accountDialog.close());
  // クロスオリジン iframe からの自動遷移が止められたときは、1クリックで進めるフォールバックリンクを出す
  await page.evaluate(() => {
    const orig = document.createElement.bind(document);
    document.createElement = function (tag, opts) {
      const el = orig(tag, opts);
      if (String(tag).toLowerCase() === 'iframe') {
        el.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-modals');
        document.createElement = orig;
      }
      return el;
    };
  });
  await open();
  await panel.locator('[data-value=delete]').waitFor();
  await panel.locator('[data-value=delete]').evaluate(el => el.click());
  const cont = panel.locator('[data-value=panel-continue]');
  await cont.waitFor();
  assert.equal(await cont.getAttribute('href'), 'https://auth.tk.st/authorize');
  assert.equal(await cont.getAttribute('target'), '_top');
  await panel.locator('[data-value=cancel]').click();
  await panel.locator('[data-value=profile]').waitFor();
  await panel.locator('#acc-home').click();
  await page.locator('#manage-panel').waitFor({ state: 'detached' });
  // 削除の本人確認 → キャンセル
  await verify();
  assert.equal(page.url(), home + '/');
  await panel.locator('[data-value=cancel]').click();
  await panel.locator('[data-value=profile]').waitFor();
  await panel.locator('#acc-home').click();
  await page.waitForFunction(() => !document.querySelector('#manage-panel') && agentInput.value === 'draft');
  assert.deepEqual([errors, deleted, analytics], [[], [], []]);
  // 最終確定時に親側が先に未サインイン（user: null）になっていても、削除完了メッセージでモーダルを閉じて同期を止め、端末の保存済み会話を残す
  await verify();
  await page.evaluate(() => { account = { ...account, user: null }; });
  await panel.locator('[data-value=delete-confirm]').click();
  await page.waitForFunction(() => !document.querySelector('#manage-panel') && account && !account.user);
  assert.equal(await page.evaluate(() => accountSync.state().on === true), false);
  assert.equal(await page.evaluate(() => agentStoredSessions().some(item => item.id === 'keep-1')), true);
  assert.deepEqual([errors, deleted, analytics], [[], ['delete'], []]);
});

for (const action of ['profile', 'delete', 'login']) {
  test('管理画面の応答待ちに別タブで利用者が替わったら前の人の表示を閉じ、新しい人の同期を保つ ' + action, { timeout: 30000 }, async t => {
    const { page, open, panel, verify, signIn, onPost, deleted, errors } = await panelFixture(t);
    if (action === 'delete') await verify();
    else {
      await open();
      if (action === 'profile') {
        await panel.locator('[data-value=profile]').click();
        await panel.locator('#account-name').fill('Alice edited');
      }
    }
    // 親から子に確認要求が届いて、前の人の情報が隠れてから応答を返す。
    const sent = Promise.withResolvers(), reply = Promise.withResolvers();
    onPost(key => { if (key === action) { sent.resolve(); return reply.promise; } });
    const button = { profile: 'save', delete: 'delete-confirm', login: 'delete' }[action];
    await panel.locator(`[data-value=${button}]`).click();
    await sent.promise;
    signIn({ ref: 'bob', name: 'Bob', methods: ['github'], epoch: 1, meditation: 0, achievements: { got: {}, parts: {} } });
    await page.evaluate(() => {
      localStorage.setItem('tk.account.last_method', 'github');
      sessionStorage.setItem('tk.meditation.v1.alice.zen', '1');
      const tabs = new BroadcastChannel('magi-tabs');
      tabs.postMessage({ account: 'bob' });
      tabs.close();
    });
    try {
      await page.waitForFunction(() => account.user?.ref === 'bob' && accountSyncing());
      await panel.locator('#account-options[hidden]').waitFor({ state: 'attached' });
      assert.equal(await panel.locator(':root').evaluate(() => window.__tkAccount.state.accountBusy), true);
    } finally { reply.resolve(); }
    await page.locator('#manage-panel').waitFor({ state: 'detached' });
    assert.deepEqual(await page.evaluate(() => [account.user?.ref, accountSync.state().owner, accountSyncing()]), ['bob', 'bob', true]);
    assert.equal(await page.evaluate(() => localStorage.getItem('tk.account.last_method')), 'github');
    if (action === 'delete') assert.equal(await page.evaluate(() => sessionStorage.getItem('tk.meditation.v1.alice.zen')), null);
    assert.deepEqual(deleted, action === 'delete' ? ['delete'] : []);
    assert.deepEqual(errors, []);
  });
}

test('管理画面の本人再確認に失敗したら未保存のコードを隠し、同じ人と確認してからもう一度表示する', async t => {
  const { page, home, panel, open, errors } = await panelFixture(t);
  await open();
  await panel.locator('[data-value=totp]').click();
  await panel.locator('[data-value=totp-codes]').click();
  await panel.locator('[data-value=totp-proof]').fill('123456');
  await panel.locator('[data-value=totp-next]').click();
  const codes = panel.locator('.account-codes');
  assert.match(await codes.innerText(), /sample-recovery/);
  await page.route(home + '/user/api/session', route => route.abort(), { times: 1 });
  await page.evaluate(() => openPanel.check());
  const retry = panel.getByRole('button', { name: 'もう一度試す' });
  await retry.waitFor();
  assert.equal(await codes.isVisible(), false);
  await retry.click();
  assert.match(await codes.innerText(), /sample-recovery/);
  await panel.locator('#acc-home').click();
  await panel.locator('dialog button').first().click();
  assert.equal(await codes.isVisible(), true);
  assert.deepEqual(errors, []);
});

test('管理画面の削除応答だけが失われても親で本人の同期と端末の設定を片付ける', async t => {
  const { page, panel, verify, onPost, deleted, errors } = await panelFixture(t);
  await verify();
  await page.evaluate(() => {
    localStorage.setItem('tk.account.last_method', 'google');
    sessionStorage.setItem('tk.meditation.v1.alice.zen', '1');
    sessionStorage.setItem('tk.meditation.v1.bob.zen', '1');
  });
  onPost(key => key === 'delete' ? 'abort' : null);
  await panel.locator('[data-value=delete-confirm]').click();
  await page.waitForFunction(() => !document.querySelector('#manage-panel') && !account.user);
  assert.deepEqual(await page.evaluate(() => [accountSync.state().on, localStorage.getItem('tk.account.last_method'),
    sessionStorage.getItem('tk.meditation.v1.alice.zen'), sessionStorage.getItem('tk.meditation.v1.bob.zen')]), [false, null, null, '1']);
  assert.deepEqual([deleted, errors], [['delete'], []]);
});

for (const same of [true, false]) {
  test('管理画面の本人確認から戻った直後の通信失敗は再接続で本人だけ最終確認に戻る ' + (same ? '本人' : '別の人'), async t => {
    const { page, home, open, panel, signIn, deleted, errors } = await panelFixture(t);
    // セッション取得の失敗を処理し終えたことをゲストの進捗の復元で見分ける。
    await page.evaluate(() => sessionStorage.setItem('tk.meditation.v1.guest', '2'));
    await open();
    await panel.locator('[data-value=delete]').click();
    await page.route(home + '/user/api/session', route => route.abort(), { times: 1 });
    await page.getByText('Verify').click();
    await page.waitForURL(home + '/');
    await page.waitForFunction(() => !account && meditationStage === 2);
    if (!same) signIn({ ref: 'bob', name: 'Bob', methods: ['github'], epoch: 1 });
    await page.evaluate(() => dispatchEvent(new Event('online')));
    if (same) {
      await panel.locator('[data-value=delete-confirm]').waitFor();
      await panel.locator('[data-value=cancel]').click();
      await panel.locator('#acc-home').click();
      await page.locator('#manage-panel').waitFor({ state: 'detached' });
      await open();
    }
    const profile = panel.locator('[data-value=profile]');
    await profile.waitFor();
    assert.match(await profile.innerText(), same ? /Alice/ : /Bob/);
    assert.deepEqual([deleted, errors], [[], []]);
  });
}

for (const [width, height, locale, dark] of [[320, 568, 'ja-JP', true], [390, 844, 'en-US', false]]) {
  test('管理画面のスマホ幅 ' + width + 'px で表示と離脱を確認し、子だけ未認証でも再試行できる', async t => {
    // Chromium の画面寸法とタッチ入力。実機のキーボードと Cookie 設定は別途確認する。
    const { page, home, open, panel, errors, deleted, analytics, omitPanelSession } =
      await panelFixture(t, { viewport: { width, height }, locale, isMobile: true, hasTouch: true });
    const frame = page.locator('#manage-panel iframe');
    const profile = panel.locator('[data-value=profile]');
    const closed = async () => {
      await frame.waitFor({ state: 'detached' });
      assert.equal(page.url(), home + '/');
      assert.deepEqual(await page.evaluate(() => [window.samePage, agentInput.value]), [true, 'draft']);
    };
    await page.evaluate(dark => {
      applyTheme(dark);
      chooseAccent(dark ? 'zen' : 'blue');
      agentInput.value = 'draft';
      window.samePage = true;
    }, dark);
    await open();
    await profile.waitFor();
    assert.deepEqual(await panel.locator(':root').evaluate(el =>
      [el.lang, el.dataset.theme, el.dataset.accent, el.scrollWidth]),
      [locale.slice(0, 2), dark ? 'dark' : 'light', dark ? 'zen' : 'blue', width]);
    assert.equal(await panel.locator('#site-account').evaluate(el => el.offsetWidth), width);
    await profile.tap();
    const name = panel.locator('#account-name');
    await name.fill('Unsent');
    await page.setViewportSize({ width, height: 310 });
    const close = panel.locator('#acc-home');
    await close.tap();
    const buttons = panel.locator('dialog[open] button');
    await buttons.first().tap();
    assert.equal(await name.inputValue(), 'Unsent');
    await close.tap();
    await buttons.last().tap();
    await closed();
    await page.setViewportSize({ width, height });
    // 親にはセッションがあり子の取得だけ未認証となった場合を模擬。
    omitPanelSession(true);
    const missing = page.waitForResponse(res => res.url() === home + '/user/api/session' &&
      res.request().method() === 'GET' && res.request().frame() !== page.mainFrame());
    await open();
    await missing;
    await closed();
    omitPanelSession(false);
    await open();
    await profile.waitFor();
    await close.tap();
    await closed();
    assert.deepEqual([errors, deleted, analytics], [[], [], []]);
  });
}

test('管理画面がサインインの終わりで閉じたら、理由をトップで1回だけ知らせる', async t => {
  const { page, open, panel, errors, answerPanel, omitPanelSession, signOut, signIn } = await panelFixture(t);
  await page.evaluate(() => { window.told = []; const show = showToast; showToast = (text, type) => { told.push(type + ':' + text); show(text, type); }; });
  const told = async wanted => {
    await page.locator('#manage-panel').waitFor({ state: 'detached' });
    await page.waitForFunction(text => told.some(one => one.includes(text)), wanted);
    assert.equal(await page.evaluate(() => told.splice(0).filter(one => /サインイン|アカウントの管理|アカウントに/.test(one)).length), 1, wanted);
  };
  const back = () => page.evaluate(async () => { await refreshAccount(); return account.user?.ref; });
  const alice = { ref: 'alice', name: 'Alice', methods: ['google'], epoch: 1, meditation: 5, achievements: { got: {}, parts: {} } };
  const again = async () => { signIn(alice); assert.equal(await back(), 'alice'); await page.evaluate(() => told.splice(0)); };
  await page.evaluate(() => told.splice(0));
  // 子だけがサインインを確かめられない（Cookie が届かない）
  omitPanelSession(true);
  await open();
  await told('warn:管理画面でサインインを確認できませんでした');
  omitPanelSession(false);
  // パスワードの変更と、安全のためのサインアウト
  answerPanel({ user: null, enabled: true, ended: true });
  await open();
  await told('パスワードが変更されたため');
  await again();
  answerPanel({ user: null, enabled: true, why: 'safety' });
  await open();
  await told('安全のため');
  await again();
  // 名前の保存で切れていた
  await open();
  await panel.locator('[data-value=profile]').click();
  await panel.locator('#account-name').fill('Unsent');
  signOut();
  await panel.locator('#account-options .primary').click();
  await told('サインアウトしているため');
  assert.deepEqual(errors, []);
});

test('管理画面は、ブラウザに続けて閉じられても入力を残し、破棄を選ぶと閉じてもう一度開ける', async t => {
  const { page, open, panel, errors } = await panelFixture(t);
  await open();
  await panel.locator('[data-value=profile]').click();
  await panel.locator('#account-name').fill('Unsent');
  // 焦点を親の枠に保ち、操作を挟まない閉じる要求を続けて送る（Android の「戻る」にあたる）
  await page.evaluate(() => {
    const dialog = document.querySelector('#manage-panel');
    window.closes = [];
    for (const name of ['cancel', 'close']) dialog.addEventListener(name, event => closes.push([name, event.cancelable]));
    dialog.tabIndex = -1;
    window.hold = setInterval(() => dialog.focus(), 20);
  });
  for (let i = 0; i < 3; i++) { await new Promise(done => setTimeout(done, 200)); await page.keyboard.press('Escape'); }
  await new Promise(done => setTimeout(done, 200));
  const closes = await page.evaluate(() => { clearInterval(hold); return window.closes; });
  assert.deepEqual(closes[0], ['cancel', true]);
  assert.ok(closes.some(([name]) => name === 'close'), JSON.stringify(closes));
  assert.equal(await page.evaluate(() => document.querySelector('#manage-panel')?.open), true);
  assert.equal(await panel.locator('#account-name').inputValue(), 'Unsent');
  assert.equal(await panel.locator('dialog[open]').count(), 1);
  await panel.locator('dialog[open] button').last().click();
  await page.locator('#manage-panel').waitFor({ state: 'detached' });
  await open();
  await panel.locator('[data-value=profile]').waitFor();
  assert.deepEqual(errors, []);
});

test('管理画面からの本人確認は、認証の画面が遅いだけなら案内を出さず、長く待ったら進むボタンを出す', async t => {
  const { page, open, panel, delayAuth } = await panelFixture(t);
  const seen = [], since = () => Date.now() - pressed;
  let pressed = 0;
  page.on('console', message => { if (message.text().startsWith('continue:')) seen.push([since(), message.text()]); });
  delayAuth(7500);
  await open();
  await panel.locator('[data-value=delete]').waitFor();
  await panel.locator(':root').evaluate(() => { new MutationObserver((_, watch) => {
    if (!document.querySelector('[data-value=panel-continue]')) return;
    watch.disconnect(); console.log('continue:' + document.querySelector('#account-options .account-lead').textContent);
  }).observe(document.body, { childList: true, subtree: true }); });
  pressed = Date.now();
  await panel.locator('[data-value=delete]').click({ noWaitAfter: true });
  await page.waitForURL('https://auth.tk.st/**', { timeout: 15000 });
  assert.equal(seen.length, 1);
  assert.ok(seen[0][0] >= 5500, String(seen[0][0]));
  assert.equal(seen[0][1], 'continue:サインイン画面が開かないときは、「続ける」を押してください。');
});

test('管理画面からの移動が黙って止められ、待つ間に別のタブを見ていても、戻ると進むボタンが出る', async t => {
  const { page, open, panel } = await panelFixture(t);
  await open();
  await panel.locator('[data-value=delete]').waitFor();
  // 応答の無い移動で、ブラウザが何も言わずに止めた場合を作る
  await page.route('https://auth.tk.st/**', route => route.fulfill({ status: 204 }));
  const hide = value => panel.locator(':root').evaluate((_, state) => Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state }), value);
  await hide('hidden');
  await panel.locator('[data-value=delete]').click({ noWaitAfter: true });
  await new Promise(done => setTimeout(done, 6500));
  assert.equal(await panel.locator('[data-value=panel-continue]').count(), 0);
  await hide('visible');
  await panel.locator('[data-value=panel-continue]').waitFor({ timeout: 3000 });
});

test('管理画面の別タブサインアウトがオフラインでもモーダルを閉じ、利用者不一致のlogout/prepareで固まらない', async t => {
  const { page, home, open, panel, signOut, errors } = await panelFixture(t);
  await open();
  await panel.locator('[data-value=profile]').waitFor();
  // オフラインのまま別タブでサインアウトが起きた場合でも、親が即座に check を送りモーダルが閉じる
  await page.route(home + '/user/api/session', route => route.abort());
  await page.evaluate(() => {
    const tabs = new BroadcastChannel('magi-tabs');
    tabs.postMessage({ signedOut: 'alice' });
    tabs.close();
  });
  await page.locator('#manage-panel').waitFor({ state: 'detached' });
  await page.unroute(home + '/user/api/session');

  // 親側が先に未サインインへ変わった直後に子から logout / prepare が届いても、黙殺で固まらず閉じる
  await page.evaluate(() => refreshAccount());
  await page.waitForFunction(() => account?.user?.ref === 'alice');
  await open();
  await panel.locator('[data-value=logout]').waitFor();
  await page.evaluate(() => { account = { ...account, user: null }; });
  await panel.locator('[data-value=logout]').click();
  await page.locator('#manage-panel').waitFor({ state: 'detached' });

  await page.evaluate(() => refreshAccount());
  await page.waitForFunction(() => account?.user?.ref === 'alice');
  await open();
  await panel.locator('[data-value=delete]').waitFor();
  signOut();
  await page.evaluate(() => { account = { ...account, user: null }; });
  await panel.locator('[data-value=delete]').click();
  await page.locator('#manage-panel').waitFor({ state: 'detached', timeout: 5000 });
  assert.deepEqual(errors, []);
});

test('管理画面でlocalStorageが制限されていても本人確認を開始できる', async t => {
  const { page, open, panel, errors } = await panelFixture(t);
  await open();
  await panel.locator('[data-value=delete]').waitFor();
  await panel.locator(':root').evaluate(() => {
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() { throw new DOMException('Blocked', 'SecurityError'); },
    });
  });
  await panel.locator('[data-value=delete]').click();
  await page.getByText('Verify').waitFor();
  assert.deepEqual(errors, []);
});
