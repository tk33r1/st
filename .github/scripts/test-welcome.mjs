// node --test .github/scripts/test-welcome.mjs
// ローカルのトップページだけを読み、計測・外部サイト・MAGI の通信を止めて検査する。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { sampleCss } from './check-design-system.mjs';

const file = fileURLToPath(new URL('../../index.html', import.meta.url));
// 動きを減らす設定でもトランジションの最終値が反映されるのは次の描画時。
const afterLayout = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
async function start(t, width, height, query = '', locale = 'en-US') {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({
    viewport: { width, height }, locale, reducedMotion: 'reduce', colorScheme: 'light',
    isMobile: width < 768, hasTouch: width < 768,
  });
  context.setDefaultTimeout(5000);
  const errors = [];
  context.on('weberror', e => errors.push(e.error().message));
  const page = await context.newPage();
  t.after(() => assert.deepEqual(errors, []));
  const url = 'http://localhost/' + query;
  await page.context().route('**/*', r => r.request().url() === url
    ? r.fulfill({ path: file, contentType: 'text/html; charset=utf-8' }) : r.abort());
  await context.route('http://localhost/design/system.css*', r => r.fulfill({ body: sampleCss(), contentType: 'text/css' }));
  await page.goto(url);
  await page.waitForSelector('.gs-file', { state: 'attached' });
  return page;
}

test('起動演出中に Explorer で開いた文書を Welcome で覆わない', async t => {
  const page = await start(t, 1440, 900);
  await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
    document.querySelector('#sidebar [data-cmd="about"]').click();
  }));
  await page.reload();
  await page.waitForFunction(() => booted);
  assert.equal(await page.locator('.ed-tab.active').getAttribute('data-tab'), 'about');
});

test('起動後に URL のコマンドを待つ間も Explorer での選択を優先する', async t => {
  const page = await start(t, 1440, 900, '?cmd=timeline');
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  await page.reload();
  await page.clock.runFor(1100);
  assert.equal(await page.evaluate(() => booted), true);
  await page.locator('#sidebar [data-cmd="about"]').evaluate(button => button.click());
  await page.clock.runFor(600);
  assert.equal(await page.locator('.ed-tab.active').getAttribute('data-tab'), 'about');
  assert.equal(await page.locator('#edtab-timeline').count(), 0);
});

test('Welcome から既存のタブと連絡先を開き、パレットとショートカットを使える', async t => {
  const page = await start(t, 1440, 900);
  await afterLayout(page);
  assert.ok(await page.locator('#editor').evaluate(el => el.scrollHeight === el.clientHeight));
  for (const cmd of ['about', 'pages', 'timeline']) {
    await page.locator(`.gs-file[data-cmd="${cmd}"]`).click();
    await page.waitForSelector(`#edtab-${cmd}[aria-selected="true"]`);
    assert.ok(await page.locator('#output-area').evaluate(el => document.activeElement === el));
    await page.click('#edtab-welcome');
  }
  await page.evaluate(() => { window.open = (...args) => { window.opened = args; }; });
  await page.click('.gs-file[data-cmd="contact"]');
  assert.deepEqual(await page.evaluate(() => window.opened), ['https://tk.st/contact/', '_blank', 'noopener,noreferrer']);
  await page.click('.gs-tips summary');
  assert.equal(await page.locator('.gs-tip-row:visible').count(), 5);
  await page.click('#title-palette');
  assert.equal(await page.inputValue('#cmd-palette-input'), '>');
  await page.fill('#cmd-palette-input', '>pages');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#edtab-pages.active');
  assert.equal(await page.locator('#edtab-pages').count(), 1);
});

test('PC のパレットはタイトルバーの入力欄に重ねて開き、候補はその直下に出る', async t => {
  const page = await start(t, 1440, 900);
  await afterLayout(page);
  for (const open of [() => page.click('#title-palette'), () => page.keyboard.press('Control+Shift+P')]) {
    const launcher = await page.locator('#title-palette').boundingBox();
    await open();
    await page.waitForSelector('#cmd-palette.anchored #cmd-palette-input:focus');
    const box = await page.locator('#cmd-palette-box').boundingBox();
    const input = await page.locator('#cmd-palette-input').boundingBox();
    const list = await page.locator('#cmd-palette-list').boundingBox();
    // 箱の上端・左右と入力欄の下端が起点のボタンと同じ（押しても入力欄がずれて見えない）
    assert.ok(Math.abs(box.x - launcher.x) < 1 && Math.abs(box.width - launcher.width) < 1, JSON.stringify([box, launcher]));
    assert.ok(Math.abs(box.y - launcher.y) < 1 && Math.abs(input.y + input.height - (launcher.y + launcher.height)) < 1, JSON.stringify([input, launcher]));
    assert.equal(await page.locator('#cmd-palette-input').evaluate(el => getComputedStyle(el).fontSize), '12px');
    assert.ok(Math.abs(list.y - (input.y + input.height)) < 2);
    assert.equal(await page.locator('#cmd-palette').evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)');
    await page.keyboard.press('Escape');
  }
  // 外を押すと閉じて、起点の入力欄にフォーカスが戻る（押した物は動かさない）
  await page.click('#title-palette');
  await page.waitForSelector('#cmd-palette.anchored #cmd-palette-input:focus');
  await page.mouse.click(720, 600);
  assert.ok(await page.locator('#cmd-palette').isHidden());
  assert.ok(await page.locator('#title-palette').evaluate(el => document.activeElement === el));
  // 入力欄が狭い幅でも、候補は入力欄の真下を中心に 360px まで広がり、画面からはみ出さない
  await page.setViewportSize({ width: 820, height: 700 });
  await afterLayout(page);
  const launcher = await page.locator('#title-palette').boundingBox();
  await page.click('#title-palette');
  const box = await page.locator('#cmd-palette-box').boundingBox();
  assert.ok(Math.abs(box.width - Math.max(launcher.width, 360)) < 1);
  assert.ok(Math.abs(box.x + box.width / 2 - (launcher.x + launcher.width / 2)) < 1 && box.x >= 8 && box.x + box.width <= 812);
});

test('スマホのパレットは入力欄に寄せず、従来どおり上から出る', async t => {
  const page = await start(t, 390, 844);
  await page.tap('.gs-wrap .palette-launch');
  await page.waitForSelector('#cmd-palette-input');
  assert.equal(await page.locator('#cmd-palette.anchored').count(), 0);
  assert.ok(Math.abs((await page.locator('#cmd-palette-box').boundingBox()).y - 844 * 0.08) < 1);
});

const gear = '[data-act="settings"]';
const setting = value => `#settings-options [data-value="${value}"]`;

async function switchLanguage(page, lang) {
  await page.click(gear);
  await page.click(setting('language'));
  await page.click(setting(lang));
}

test('未設定の明暗はシステムに追従し、日本語ブラウザでも手動で選んだ英語を保持する', async t => {
  const page = await start(t, 1280, 800, '', 'ja-JP');
  assert.equal(await page.getAttribute('html', 'lang'), 'ja');
  assert.equal(await page.getAttribute('html', 'data-theme'), 'light');
  await page.click(gear);
  assert.equal(await page.innerText('#settings-title'), '設定');
  assert.equal(await page.innerText(setting('mode') + ' .setting-value'), 'システム（既定）');
  await page.click(setting('mode'));
  assert.equal(await page.innerText(setting('system') + ' .setting-name'), 'システム（既定）');
  assert.equal(await page.getAttribute(setting('system'), 'aria-pressed'), 'true');
  await page.keyboard.press('Escape');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForSelector('html[data-theme="dark"]');
  assert.deepEqual(await page.evaluate(() => [localStorage.getItem('tk.language'), localStorage.getItem('magi_color_mode')]), [null, null]);
  await switchLanguage(page, 'en');
  await page.reload();
  await page.waitForSelector('html[lang="en"][data-theme="dark"] .gs-file');
  await page.click(gear);
  assert.equal(await page.innerText('#settings-title'), 'Settings');
  assert.equal(await page.innerText(setting('mode') + ' .setting-value'), 'System (default)');
  await page.click(setting('mode'));
  await page.click(setting('light'));
  await page.click(gear);
  assert.equal(await page.innerText(setting('mode') + ' .setting-value'), 'Light');
  await page.click(setting('mode'));
  assert.equal(await page.innerText(setting('system') + ' .setting-name'), 'System (default)');
  assert.equal(await page.getAttribute(setting('system'), 'aria-pressed'), 'false');
  assert.equal(await page.getAttribute(setting('light'), 'aria-pressed'), 'true');
});

test('地域指定のない日本語は日本語、それ以外の言語は英語で開く', async t => {
  for (const [locale, lang] of [['ja', 'ja'], ['fr-FR', 'en']]) {
    const page = await start(t, 390, 844, '', locale);
    assert.equal(await page.getAttribute('html', 'lang'), lang);
    await page.tap(gear);
    await page.tap(setting('language'));
    assert.equal(await page.getAttribute(setting(lang), 'aria-pressed'), 'true');
  }
});

test('歯車から言語を変更する前に、記憶の下書きと既存メモの変更を確認する', async t => {
  const page = await start(t, 1440, 900);
  await page.click('#btn-more-agent');
  await page.click('#btn-settings-agent');
  await page.click('#memory-editor summary');
  const confirmations = [];
  page.on('dialog', d => {
    confirmations.push(d.message());
    return confirmations.length === 3 ? d.accept() : d.dismiss();
  });
  await page.fill('#memory-new', 'Test note');
  await switchLanguage(page, 'ja');
  assert.equal(confirmations.length, 1);
  assert.equal(await page.inputValue('#memory-new'), 'Test note');
  await page.click('[data-memory="add"]');
  await page.click('[data-memory="edit"]');
  assert.equal(await page.inputValue('#memory-list textarea'), 'Test note');
  await page.fill('#memory-list textarea', '');
  await switchLanguage(page, 'ja');
  assert.equal(confirmations.length, 2);
  assert.equal(await page.getAttribute('html', 'lang'), 'en');
  assert.equal(await page.inputValue('#memory-list textarea'), '');
  await switchLanguage(page, 'ja');
  assert.equal(confirmations.length, 3);
  assert.equal(await page.getAttribute('html', 'lang'), 'ja');
  assert.equal(await page.textContent('#memory-list li > span'), 'Test note');
});

test('MAGIの情報画面と戻り先は言語に追従し、FAQの開閉と報告の本文・画像を保つ', async t => {
  const page = await start(t, 1440, 900);
  await page.click('#btn-more-agent');
  await page.click('#btn-about-agent');
  await page.click('[data-about="faq"]');
  await page.locator('#agent-faq-panel summary').first().click();
  await switchLanguage(page, 'ja');
  assert.equal(await page.textContent('#agent-faq-panel details[open] summary'), 'MAGIとは？');
  assert.equal(await page.getAttribute('#agent-faq-panel .agent-page-back', 'aria-label'), '戻る');
  assert.equal(await page.textContent('#agent-about-panel .agent-page-title'), 'MAGIについて');
  await page.click('#agent-faq-panel .agent-page-back');
  await page.waitForSelector('[data-about="faq"]:focus');
  await page.click('[data-about="bug"]');
  await page.fill('#agent-bug-message', 'Test report');
  const buffer = await page.locator('#agent-bug-attach').screenshot();
  await page.setInputFiles('#agent-bug-files', { name: 'test.png', mimeType: 'image/png', buffer });
  await page.waitForSelector('#agent-bug-images img');
  await switchLanguage(page, 'en');
  assert.equal(await page.inputValue('#agent-bug-message'), 'Test report');
  assert.equal(await page.textContent('#agent-bug-attach'), 'Attach images');
  assert.equal(await page.getAttribute('#agent-bug-images img', 'alt'), 'Attached image: test.png');
  await page.click('#agent-bug-images button');
  assert.equal(await page.locator('#agent-bug-images img').count(), 0);
  // 書きかけが残っているので、閉じる前に確かめる
  page.once('dialog', dialog => { assert.match(dialog.message(), /Discard/); dialog.accept(); });
  await page.click('#agent-bug-report-panel .agent-page-back');
  for (const [key, id, title] of [['terms', 'terms', '利用規約'], ['privacy', 'info', 'プライバシーポリシー'], ['version', 'version-info', 'バージョン情報']]) {
    await page.click(`[data-about="${key}"]`);
    await switchLanguage(page, 'ja');
    assert.equal(await page.textContent(`#agent-${id}-panel .agent-page-title`), title);
    await page.click(`#agent-${id}-panel .agent-page-back`);
    await switchLanguage(page, 'en');
  }
});

test('狭い画面で入力後にターミナルの文字を拡大してもカーソルを表示する', async t => {
  const page = await start(t, 320, 640);
  await page.fill('#cmd-input', 'identify 2.0');
  await page.tap(gear);
  await page.tap(setting('fonts'));
  await page.locator('#font-terminal').press('End');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+`');
  await afterLayout(page);
  assert.equal(await page.inputValue('#cmd-input'), 'identify 2.0');
  const caret = () => page.locator('#custom-caret').boundingBox();
  const input = await page.locator('#cmd-input').boundingBox();
  const end = await caret();
  assert.ok(await page.locator('#cmd-input').evaluate(el => el.scrollLeft > 0));
  assert.ok(end.x >= input.x && end.x + end.width <= input.x + input.width + 1);
  await page.keyboard.press('Home');
  await afterLayout(page);
  assert.ok(Math.abs((await caret()).x - input.x) <= 1);
});

test('別タブの文字サイズ変更を反映し、領域ごとの保存とリセットが干渉しない', async t => {
  const first = await start(t, 1280, 800);
  const second = await first.context().newPage();
  await second.goto(first.url());
  for (const page of [first, second]) {
    await page.click(gear);
    await page.click(setting('fonts'));
  }
  await first.locator('#font-editor').press('End');
  await second.waitForSelector('#font-editor[aria-valuetext="140%"]');
  await second.locator('#font-terminal').press('Home');
  await first.waitForSelector('#font-terminal[aria-valuetext="90%"]');
  assert.deepEqual(await first.evaluate(() => JSON.parse(localStorage.getItem('tk.fontSizes.v1'))), { editor: 140, terminal: 90 });
  await first.click(setting('reset-fonts'));
  await second.waitForSelector('#font-terminal[aria-valuetext="100%"]');
  assert.equal(await second.inputValue('#font-editor'), '100');
});

test('歯車は設定を開くだけ。言語・明暗・アクセントは独立し、再読み込み後も残る', async t => {
  const page = await start(t, 1280, 800);
  const theme = () => page.getAttribute('html', 'data-theme');
  const color = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--primary-color').trim());
  await page.click(gear);
  assert.equal(await theme(), 'light');
  assert.equal(await page.getAttribute(gear, 'aria-expanded'), 'true');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await page.waitForSelector('html[lang="ja"] .gs-file');
  const mod = await page.evaluate(() => navigator.platform.includes('Mac') ? 'Meta' : 'Control');
  await page.keyboard.press(mod + '+,');
  assert.equal(await page.innerText('#settings-title'), '設定');
  await page.click(setting('accent'));
  assert.equal(await page.locator('#settings-options button').count(), 9);
  await page.click(setting('blue'));
  assert.equal(await color(), '#1d4ed8');
  await page.click(gear);
  await page.click(setting('mode'));
  await page.click(setting('dark'));
  assert.equal(await theme(), 'dark');
  assert.equal(await color(), '#60a5fa');
  await page.reload();
  await page.waitForSelector('html[lang="ja"] .gs-file');
  assert.equal(await theme(), 'dark');
  assert.equal(await color(), '#60a5fa');
  assert.equal(await page.locator('[data-ext="japanese"], [data-ext="theme"]').count(), 0);
  await page.keyboard.press(mod + '+k');
  await page.keyboard.press(mod + '+t');
  assert.equal(await page.getAttribute(setting('blue'), 'aria-pressed'), 'true');
  await page.keyboard.press('ArrowLeft');
  await page.click(setting('mode'));
  await page.click(setting('system'));
  assert.equal(await theme(), 'light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForSelector('html[data-theme="dark"]');
  await page.click(gear);
  await page.keyboard.press('Escape');
  assert.ok(await page.locator(gear).evaluate(el => document.activeElement === el));
});

test('歯車の最初の一覧は見出しと×を見せず、名前と閉じ方は残す', async t => {
  const page = await start(t, 1280, 800, '', 'ja-JP');
  const head = page.locator('#site-settings .layout-head');
  await page.click(gear);
  await page.getByRole('dialog', { name: '設定', exact: true }).waitFor();
  await afterLayout(page);
  assert.equal((await head.boundingBox()).height, 1);
  await page.focus('#settings-close');
  await afterLayout(page);
  assert.ok((await head.boundingBox()).height > 28);
  await page.keyboard.press('Enter');
  await page.waitForSelector(gear + ':focus');
  await page.click(gear);
  await page.click(setting('mode'));
  await afterLayout(page);
  assert.ok((await head.boundingBox()).height > 28);
  await page.click('#settings-back');
  await afterLayout(page);
  assert.equal((await head.boundingBox()).height, 1);
  await page.mouse.click(900, 300);
  await page.waitForSelector('#site-settings', { state: 'hidden' });
});

test('歯車からレイアウトとショートカットを開け、閉じると操作元に戻る', async t => {
  const page = await start(t, 1280, 800);
  await page.click(gear);
  await page.click(setting('layout'));
  assert.ok(await page.isHidden('#site-settings'));
  await page.click(option('side', 'right'));
  await page.keyboard.press('Escape');
  await page.waitForSelector(gear + ':focus');
  await page.click(gear);
  await page.click(setting('shortcuts'));
  assert.equal(await page.innerText('#settings-title'), 'Keyboard Shortcuts');
  assert.equal(await page.locator('#settings-options h3').count(), 3);
  assert.match(await page.innerText('#settings-options'), /Accept suggestion/);
  await page.keyboard.press('ArrowLeft');
  assert.ok(await page.locator(setting('shortcuts') + ':focus').count());
  await page.click(setting('language'));
  await page.click(setting('ja'));
  const mod = await page.evaluate(() => navigator.platform.includes('Mac') ? 'Meta' : 'Control');
  await page.keyboard.press(mod + '+k');
  await page.keyboard.press(mod + '+s');
  assert.equal(await page.innerText('#settings-title'), 'キーボードショートカット');
  assert.match(await page.innerText('#settings-options'), /コマンドパレット/);
  await page.keyboard.press('Escape');
});

test('Ctrl+K の2打目は Ctrl を離して押せる。普段の T や S の入力は妨げない', async t => {
  const page = await start(t, 1440, 900);
  await page.locator('#agent-input').fill('');
  await page.keyboard.type('test');
  assert.equal(await page.inputValue('#agent-input'), 'test');
  for (const [key, group] of [['t', 'accent'], ['s', 'shortcuts']]) {
    await page.keyboard.press('Control+k');
    await page.keyboard.press(key);
    await page.waitForSelector(`#site-settings[open] [data-group="${group}"]`);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#site-settings[open]').count(), 0);
  }
  assert.equal(await page.inputValue('#agent-input'), 'test');
  // ほかの文字を挟んだら、待ち状態を解いて文字をそのまま入力する
  await page.locator('#agent-input').focus();
  await page.keyboard.press('Control+k');
  await page.keyboard.type('at');
  assert.equal(await page.inputValue('#agent-input'), 'testat');
});

test('アカウント: 描き直しは一覧の外のフォーカスを奪わず、済んでいるサインアウトを完了させる', async t => {
  const page = await start(t, 1440, 900);
  await page.route('**/user/api/**', route => route.request().url().endsWith('/session')
    ? route.fulfill({ json: { enabled: true, csrf: 'c', user: { ref: 'me', epoch: 1, name: 'T', methods: ['google'] } } })
    : route.fulfill({ status: 401, json: { error: 'signed_out' } }));
  await page.evaluate(() => localStorage.setItem('tk.account.preview', '1'));
  await page.reload();
  await page.click('[data-act="account"]');
  assert.ok(await page.locator('#account-options').evaluate(el => el.contains(document.activeElement)));
  await page.getByRole('dialog', { name: 'Account', exact: true }).waitFor();
  await afterLayout(page);
  assert.equal((await page.locator('#site-account .layout-head').boundingBox()).height, 1);
  await page.focus('#account-close');
  await afterLayout(page);
  assert.ok((await page.locator('#site-account .layout-head').boundingBox()).height > 28);
  await page.evaluate(() => renderAccount());
  assert.equal(await page.evaluate(() => document.activeElement.id), 'account-close');
  // 同期が停止しているときだけ、説明と再開ボタンを表示する。
  const resume = page.locator('#account-options [data-value="sync"]');
  assert.ok(await page.evaluate(() => accountSyncing()));
  assert.equal(await resume.count(), 0);
  await page.evaluate(() => { accountSync.turnOff(); renderAccount(true); });
  assert.match(await page.textContent('#account-options'), /Sync is stopped/);
  assert.equal(await resume.textContent(), 'Resume sync');
  await page.evaluate(() => { accountSync.turnOn(account.user.ref, account.user.epoch); renderAccount(true); });
  assert.equal(await resume.count(), 0);
  assert.equal(await page.locator('#account-options [data-value="manage"]').count(), 1);
  await page.click('#account-options [data-value="logout"]');
  await page.waitForFunction(() => !accountDialog.open && !account.user);
  assert.match(await page.textContent('#toast-container'), /Signed out/);
  assert.equal(await page.locator('[data-act="account"].signed-in').count(), 0);
});

for (const [width, height] of [[1440, 900], [320, 640]]) {
  test(`アカウント: 統合サインイン画面は中央に出て、選んだ方法・言語を送り、前回使用バッジと赤エラーを出す（${width}px）`, async t => {
    const page = await start(t, width, height), sent = [];
    let methods = ['google', 'github', 'line', 'passkey'];
    await page.route('**/user/api/**', route => {
      if (route.request().url().endsWith('/session')) return route.fulfill({ json: { enabled: true, methods, user: null } });
      sent.push(route.request().postDataJSON());
      return route.fulfill({ status: 503, json: { error: 'login_disabled' } });
    });
    await page.evaluate(() => { localStorage.setItem('tk.account.preview', '1'); localStorage.setItem('tk.account.last_method', 'google'); });
    await page.reload();
    await page.waitForFunction(() => account);
    await page.evaluate(() => openAccount('signin'));
    await afterLayout(page); // 動きを減らす設定では、幅が次の描画で決まる
    const box = await page.locator('#site-account').boundingBox();
    assert.ok(Math.abs(2 * box.x + box.width - width) < 2 && box.y >= 0 && box.y + box.height <= height);
    assert.equal(await page.locator('#site-account').evaluate(el => el.scrollWidth <= el.clientWidth), true);
    assert.equal(await page.textContent('#account-title'), 'Sign in');
    assert.match(await page.textContent('#account-options .account-lead'), /Save your AI chats and progress/);
    assert.equal(await page.locator('#account-options .account-divider').count(), 1);
    assert.equal(await page.locator('#account-options [data-value="google"] .account-last-badge').textContent(), 'Last used');
    // 「メールアドレスで続ける」だけ、パスワードも使えることを小さな行で伝える（新規作成には添えない）
    assert.deepEqual(await page.locator('#account-options :is([data-value="email"], [data-value="email-signup"]) .setting-name').evaluateAll(all => all.map(el => [...el.childNodes].map(node => node.textContent))), [['Continue with email', 'Existing passkey or password'], ['Create an account with email']]);
    for (const [value, intent, method] of [['google', 'login', 'google'], ['github', 'login', 'github'], ['line', 'login', 'line'], ['email', 'login', 'passkey'], ['email-signup', 'signup', 'passkey']]) {
      await page.click(`#account-options [data-value="${value}"]`);
      await page.waitForFunction(() => !accountBusy);
      assert.deepEqual(sent.at(-1), { intent, method, lang: 'en' });
    }
    assert.match(await page.textContent('#account-options .account-alert.is-error[role="alert"]'), /Could not open/);
    assert.deepEqual(await page.locator('#account-options .account-small a').evaluateAll(all => all.map(el => el.getAttribute('href'))), ['/terms/en/', '/privacy/en/']);
    // 接続を設定していない方法は出さない
    methods = ['google', 'passkey'];
    await page.reload();
    await page.waitForFunction(() => account);
    await page.evaluate(() => openAccount('signin'));
    assert.deepEqual(await page.locator('#account-options .account-button').evaluateAll(all => all.map(el => el.dataset.value)), ['google', 'email', 'email-signup']);
  });
}

test('アカウント: 未サインインでは、左下で小さなメニュー、タイトルバーのボタンで統合サインイン画面が開き、閉じたら元のボタンへ戻る', async t => {
  const page = await start(t, 390, 844);
  let user = null;
  await page.route('**/user/api/**', route => route.fulfill({ json: { enabled: true, csrf: 'c', methods: ['google', 'passkey'], user } }));
  await page.evaluate(() => localStorage.setItem('tk.account.preview', '1'));
  await page.reload();
  await page.click('[data-act="account"]');
  assert.deepEqual(await page.locator('#account-options button').evaluateAll(all => all.map(el => el.dataset.value)), ['signin', 'achievements', 'privacy', 'terms']);
  // 規約などの言葉と順番は、下の帯と同じ（日本語と英語）
  for (const lang of ['ja', 'en']) {
    await page.evaluate(lang => { setLanguage(lang); renderAccount(true); }, lang);
    const menu = await page.locator('#account-options button:is([data-value="privacy"], [data-value="terms"])').allInnerTexts();
    assert.deepEqual(menu, lang === 'ja' ? ['個人情報保護', '規約'] : ['Privacy', 'Terms']);
    assert.deepEqual(menu, (await page.locator('.copyright-text a').allInnerTexts()).slice(0, 2));
  }
  assert.equal(await page.locator('#site-account.centered').count(), 0);
  assert.equal(await page.getAttribute('[data-act="account"]', 'aria-expanded'), 'true');
  await page.click('#account-options [data-value="signin"]');
  assert.equal(await page.locator('#site-account.centered.sign-in').count(), 1);
  assert.equal(await page.getAttribute('[data-act="account"]', 'aria-expanded'), 'false');
  await page.keyboard.press('Escape');
  await page.click('#btn-toggle-agent');
  await page.click('#btn-more-agent');
  await page.click('#btn-settings-agent');
  await page.waitForSelector('#agent-settings-panel');
  await page.click('#btn-sign-in');
  assert.equal(await page.locator('#site-account.centered.sign-in').count(), 1);
  assert.equal(await page.locator('#agent-settings-panel').count(), 1);
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'btn-sign-in');
  user = { ref: 'me', epoch: 1, name: 'T', methods: ['google'] };
  await page.reload();
  await page.waitForFunction(() => account?.user);
  assert.equal(await page.locator('#btn-sign-in').isVisible(), false);
});

test('文字サイズは領域別に反映・保存でき、狭い画面でも入力欄とカーソルが追従する', async t => {
  const page = await start(t, 320, 640);
  const size = selector => page.locator(selector).first().evaluate(el => parseFloat(getComputedStyle(el).fontSize));
  const editor = '#output-area .gs-file', terminal = '#terminal-log .text-xs';
  const initial = await Promise.all([size(editor), size(terminal), size('#cmd-input')]);
  await page.tap(gear);
  await page.tap(setting('fonts'));
  await page.keyboard.press('End');
  await afterLayout(page);
  assert.equal(await page.inputValue('#font-editor'), '140');
  assert.ok(await size(editor) > initial[0]);
  assert.equal(await size(terminal), initial[1]);
  await page.locator('#font-terminal').press('End');
  await page.locator('#font-terminal').press('ArrowLeft');
  await afterLayout(page);
  assert.equal(await page.getAttribute('#font-terminal', 'aria-valuetext'), '130%');
  assert.ok(await size(terminal) > initial[1]);
  assert.equal(await size('#cmd-input'), await size('#cmd-mirror'));
  await page.keyboard.press('Escape');
  const visible = () => page.locator('#cmd-input').evaluate(el =>
    el.getBoundingClientRect().bottom <= el.closest('#terminal').getBoundingClientRect().bottom + 1);
  assert.ok(await visible());
  await page.reload();
  await page.waitForSelector('.gs-file');
  await afterLayout(page);
  assert.ok(await visible());
  assert.ok(await size(editor) > initial[0] && await size(terminal) > initial[1]);
  await page.tap('.gs-wrap .palette-launch');
  await page.fill('#cmd-palette-input', '>Font Size');
  await page.keyboard.press('Enter');
  assert.equal(await page.inputValue('#font-editor'), '140');
  assert.equal(await page.inputValue('#font-terminal'), '130');
  await page.tap(setting('reset-fonts'));
  await afterLayout(page);
  assert.deepEqual(await Promise.all([size(editor), size(terminal), size('#cmd-input')]), initial);
  assert.equal(await page.evaluate(() => localStorage.getItem('tk.fontSizes.v1')), null);
});

test('スマホは日本語でも4ファイルとパレットをタップできる', async t => {
  const page = await start(t, 390, 844);
  await page.tap('[data-act="settings"]');
  await page.tap(setting('language'));
  await page.tap(setting('ja'));
  await page.waitForSelector('html[lang="ja"] .gs-file');
  for (const [width, height] of [[390, 844], [360, 740], [360, 600], [320, 640]]) {
    await page.setViewportSize({ width, height });
    await afterLayout(page);
    const editor = await page.locator('#editor').boundingBox();
    const items = await page.locator('.gs-file, .gs-wrap .palette-launch').all();
    assert.equal(items.length, 5);
    for (const item of items) {
      const box = await item.boundingBox();
      assert.ok(box.height >= 44 && box.x + box.width <= width && box.y + box.height <= editor.y + editor.height, String(width));
    }
  }
  await page.tap('.gs-wrap .palette-launch');
  await page.waitForSelector('#cmd-palette-input');
  await page.keyboard.press('Escape');
  assert.ok(await page.locator('.gs-wrap .palette-launch').evaluate(el => document.activeElement === el));
  await page.tap('.gs-file[data-cmd="about"]');
  await page.waitForSelector('#edtab-about.active');
});

test('旧テーマリンクは色の一覧を開く。保存禁止でも既定色に戻せて、パレットから言語を選べる', async t => {
  const page = await start(t, 320, 640, '?cmd=theme');
  await page.waitForSelector(setting('green'));
  assert.equal(await page.getAttribute('html', 'data-theme'), 'light');
  const box = await page.locator('#site-settings').boundingBox();
  assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= 320 && box.y + box.height <= 640);
  await page.evaluate(() => { Storage.prototype.setItem = () => { throw new Error('blocked'); }; });
  await page.tap(setting('pink'));
  const accent = () => page.evaluate(() => document.documentElement.style.getPropertyValue('--primary-color'));
  assert.equal(await accent(), '#be185d');
  await page.tap(gear);
  await page.tap(setting('accent'));
  await page.tap(setting('green'));
  assert.equal(await accent(), '');
  await page.tap('.gs-wrap .palette-launch');
  await page.fill('#cmd-palette-input', '>Display Language');
  await page.keyboard.press('Enter');
  await page.tap(setting('ja'));
  await page.waitForSelector('html[lang="ja"] .gs-file');
  await page.tap(gear);
  await page.touchscreen.tap(5, 5);
  await page.waitForSelector('#site-settings', { state: 'hidden' });
});

test('タブレットは MAGI を本文に重ねて開け、全画面からも戻れる', async t => {
  const page = await start(t, 1024, 768);
  const dock = page.locator('#agentdock');
  const width = async () => (await page.locator('#editor').boundingBox()).width;
  assert.ok(await width() > 700);
  assert.ok(await dock.evaluate(el => el.inert));
  await page.click('#btn-toggle-agent');
  await page.waitForSelector('.agent-splash');
  assert.ok(await width() > 700);
  await page.click('#btn-expand-agent');
  await page.setViewportSize({ width: 1280, height: 800 });
  await afterLayout(page);
  await page.waitForSelector('#app.magi-expanded');
  assert.equal((await dock.boundingBox()).width, 1280);
  await page.click('#btn-expand-agent');
  await page.waitForSelector('#editor');
  assert.ok(await width() > 600 && await width() < 700);
});

test('MAGI を開き直した後は幅をまたいでも入力を続けられ、明示的に閉じた状態も保つ', async t => {
  const page = await start(t, 1024, 768);
  const toggle = page.locator('#btn-toggle-agent');
  const dock = page.locator('#agentdock');
  const input = page.locator('#agent-input');
  for (const width of [1024, 1156, 1155]) {
    await page.setViewportSize({ width, height: 768 });
    await afterLayout(page);
    const open = width >= 1156;
    assert.equal(await toggle.getAttribute('aria-expanded'), String(open));
    assert.deepEqual(await dock.evaluate(el => [el.classList.contains('open'), el.classList.contains('collapsed'), el.inert]), [open, !open, !open]);
  }
  await toggle.click();
  await page.click('#btn-close-agent');
  await toggle.click();
  await input.fill('書きかけ');
  for (const width of [1280, 1155, 1156]) {
    await page.setViewportSize({ width, height: 768 });
    await afterLayout(page);
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    assert.ok(await dock.evaluate(el => !el.inert && el.getBoundingClientRect().left < innerWidth));
    assert.ok(await input.evaluate(el => document.activeElement === el));
    assert.equal(await input.inputValue(), '書きかけ');
  }
  await page.click('#btn-close-agent');
  for (const width of [1024, 1280]) {
    await page.setViewportSize({ width, height: 768 });
    await afterLayout(page);
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.ok(await dock.evaluate(el => el.inert));
  }
});

const layoutState = page => page.evaluate(() => ({
  buttons: ['sidebar', 'panel', 'agent'].map(k => document.getElementById('btn-toggle-' + k).getAttribute('aria-expanded') === 'true'),
  // 実際に画面の中に見えているか（スライドで外に出たものは閉じている）
  shown: ['sidebar', 'panel', 'agentdock'].map(id => {
    const r = document.getElementById(id).getBoundingClientRect();
    const bar = document.getElementById('activitybar').getBoundingClientRect();
    const min = bar.left === 0 ? bar.right : 0;
    const max = bar.right === innerWidth ? bar.left : innerWidth;
    return r.width > 0 && r.height > 0 && r.left < max - 1 && r.right > min + 1;
  }),
}));
const expectLayout = async (page, expected, label) => {
  await afterLayout(page);
  assert.deepEqual(await layoutState(page), { buttons: expected, shown: expected }, label);
};

test('タイトルバーの3つのボタンでサイドバー・ターミナル・MAGI を別々に開閉し、ほかの操作の結果も映す', async t => {
  const page = await start(t, 1440, 900);
  assert.equal(await page.locator('#activitybar [data-act="agent"]').count(), 0);
  await expectLayout(page, [true, true, true], '初期');
  await page.click('#btn-toggle-sidebar'); await expectLayout(page, [false, true, true], 'サイドバーを閉じる');
  await page.click('#btn-toggle-panel'); await expectLayout(page, [false, false, true], 'ターミナルを閉じる');
  await page.click('#btn-toggle-agent'); await expectLayout(page, [false, false, false], 'MAGI を閉じる');
  await page.click('#btn-toggle-agent'); await page.click('#btn-toggle-panel'); await page.click('#btn-toggle-sidebar');
  await expectLayout(page, [true, true, true], '開き直す');
  await page.keyboard.press('Control+b'); await page.keyboard.press('Control+j'); await page.click('#btn-close-agent');
  await expectLayout(page, [false, false, false], 'ショートカットと ✕');
  await page.click('#activitybar [data-act="search"]'); await expectLayout(page, [true, false, false], 'アクティビティバー');
  // 重なって開く幅でも3つは独立している
  await page.setViewportSize({ width: 900, height: 800 });
  await page.click('#btn-toggle-agent'); await page.click('#btn-toggle-panel'); await expectLayout(page, [true, true, true], 'タブレット');
  await page.click('#btn-toggle-sidebar'); await expectLayout(page, [false, true, true], 'タブレットでサイドバーだけ');
});

test('スマホの3つのボタンは、重なる引き出しを1つだけ開く', async t => {
  const page = await start(t, 390, 844);
  await expectLayout(page, [false, true, false], '初期');
  await page.tap('#btn-toggle-sidebar'); await expectLayout(page, [true, true, false], 'サイドバー');
  await page.tap('#btn-toggle-agent'); await expectLayout(page, [false, true, true], 'MAGI に替える');
  await page.tap('#btn-toggle-sidebar'); await expectLayout(page, [true, true, false], 'サイドバーに替える');
  await page.tap('#btn-toggle-sidebar'); await expectLayout(page, [false, true, false], '閉じる');
  await page.tap('#btn-toggle-panel'); await expectLayout(page, [false, false, false], 'ターミナルを閉じる');
  await page.tap('#btn-toggle-agent'); await page.tap('#btn-toggle-agent'); await expectLayout(page, [false, false, false], 'MAGI を開いて閉じる');
});

test('タイトルバーの部品はどの幅でも重ならず、はみ出さない', async t => {
  const page = await start(t, 1440, 900);
  assert.equal(await page.locator('#layout-toggles button:first-child').getAttribute('id'), 'btn-customize-layout');
  // いちばん幅を取る、日本語の「サインイン」が出ている状態で確かめる
  await page.evaluate(() => Object.assign(document.getElementById('btn-sign-in'), { hidden: false, textContent: 'サインイン' }));
  for (const width of [320, 359, 360, 389, 390, 767, 768, 820, 906, 959, 960, 1024, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    await afterLayout(page);
    // reduce でも 0.01ms の遷移がある。幅を変えた直後に前の幅の余白を測らない。
    await page.locator('#titlebar').evaluate(bar => Promise.allSettled(
      bar.getAnimations({ subtree: true }).filter(a => a instanceof CSSTransition).map(a => a.finished)
    ).then(() => undefined));
    const boxes = await page.evaluate(() => ['#window-btns', '#title-palette', '#btn-sign-in', '#layout-toggles', '#btn-reload']
      .map(s => document.querySelector(s).getBoundingClientRect()).filter(r => r.width).map(r => [r.left, r.right]));
    boxes.forEach(([left, right], i) => assert.ok(left >= (i ? boxes[i - 1][1] : 0) && right <= width, width + ' ' + JSON.stringify(boxes)));
    assert.equal((await page.locator('#titlebar').boundingBox()).height, width < 768 ? 40 : 35, String(width));
  }
});

const option = (group, value) => `#layout-options [data-group="${group}"][data-value="${value}"]`;

test('メニューの左右を入れ替えても、下部パネルの左右は画面基準。アイコン列は残る', async t => {
  const page = await start(t, 1440, 900);
  await page.click('#btn-customize-layout');
  const box = id => page.locator('#' + id).boundingBox();
  for (const side of ['left', 'right']) {
    await page.click(option('side', side));
    for (const align of ['left', 'right', 'center', 'justify']) {
      await page.click(option('align', align));
      const [bar, sidebar, editor, magi, panel] = await Promise.all(['activitybar', 'sidebar', 'editor-group', 'agentdock', 'panel'].map(box));
      const [left, right] = side === 'left' ? [sidebar, magi] : [magi, sidebar];
      const coversLeft = align === 'left' || align === 'justify', coversRight = align === 'right' || align === 'justify';
      assert.equal(bar.x, side === 'left' ? 0 : 1440 - bar.width);
      assert.equal(panel.x, coversLeft ? left.x : editor.x);
      assert.equal(panel.x + panel.width, coversRight ? right.x + right.width : editor.x + editor.width);
      assert.equal(left.height, coversLeft ? editor.height : bar.height);
      assert.equal(right.height, coversRight ? editor.height : bar.height);
    }
  }
});

test('パレットから配置を開く。表示と位置を復元し、MAGI モードを閉じると元の配置と入力に戻る', async t => {
  const page = await start(t, 1280, 850);
  await page.click('#title-palette');
  await page.fill('#cmd-palette-input', '>Customize Layout');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#customize-layout[open]');
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.locator(':focus').getAttribute('data-value'), 'sidebar');
  await page.keyboard.press('Enter');
  for (const value of ['activity', 'agent', 'status', 'panel']) await page.click(option('visible', value));
  await page.click(option('side', 'right'));
  await page.click(option('quick', 'center'));
  await page.keyboard.press('Escape');
  await expectLayout(page, [false, false, false], '全閉');
  await page.reload();
  await page.waitForSelector('.gs-file');
  await expectLayout(page, [false, false, false], '再訪');
  for (const id of ['activitybar', 'terminal-footer']) assert.ok(await page.locator('#' + id).isHidden());
  assert.equal(await page.locator('html').getAttribute('data-side'), 'right');
  await page.click('#title-palette');
  const palette = await page.locator('#cmd-palette-box').boundingBox();
  assert.ok(Math.abs(palette.y + palette.height / 2 - 425) < 1);
  await page.keyboard.press('Escape');
  await page.click('#btn-customize-layout');
  await page.keyboard.press('End');
  assert.equal(await page.locator(':focus').innerText(), 'Centered Layout');
  await page.keyboard.press('ArrowUp');
  assert.equal(await page.locator(':focus').innerText(), 'MAGI Mode');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#app.magi-expanded');
  assert.equal((await page.locator('#agentdock').boundingBox()).width, 1280);
  await page.fill('#agent-input', '書きかけ');
  await page.click('#btn-expand-agent');
  await expectLayout(page, [false, false, false], 'モード終了');
  await page.click('#btn-customize-layout');
  await page.click('#layout-reset');
  await page.click('#layout-close');
  await expectLayout(page, [true, true, true], '初期値');
  assert.equal(await page.inputValue('#agent-input'), '書きかけ');
  assert.equal(await page.locator('html').getAttribute('data-side'), 'left');
  assert.equal(await page.evaluate(() => localStorage.getItem('tk.layout.v1')), null);
});

test('瞑想完遂前はZENモードを表示しない。全画面はブラウザと連動し、中央揃えは本文だけに効く', async t => {
  const page = await start(t, 1440, 900);
  const full = page.locator(option('mode', 'fullscreen'));
  const centered = page.locator(option('mode', 'centered'));
  const box = id => page.locator('#' + id).boundingBox();
  await page.click('#btn-customize-layout');
  assert.deepEqual(await page.locator('[data-group="mode"]').allTextContents(), ['Full Screen', 'MAGI Mode', 'Centered Layout']);
  await full.click();
  await page.waitForSelector('[data-value="fullscreen"][aria-pressed="true"]');
  assert.ok(await page.evaluate(() => document.fullscreenElement === document.documentElement));
  await full.click();
  await page.waitForSelector('[data-value="fullscreen"][aria-pressed="false"]');
  assert.ok(await page.evaluate(() => !document.fullscreenElement));
  const editor = await box('editor'), panel = await box('panel');
  await centered.click();
  const content = await box('editor-scroll');
  assert.ok(content.width < editor.width);
  assert.ok(Math.abs(content.x + content.width / 2 - editor.x - editor.width / 2) < 1);
  assert.deepEqual(await box('panel'), panel);
  await page.reload();
  await page.waitForSelector('.gs-file', { state: 'attached' });
  assert.equal((await box('editor-scroll')).width, content.width);
  await page.click('#btn-customize-layout');
  assert.equal(await centered.getAttribute('aria-pressed'), 'true');
  await page.click('#layout-reset');
  assert.equal((await box('editor-scroll')).width, editor.width);
  await page.click('#layout-close');
  await page.evaluate(() => setLanguage('ja'));
  await page.click('#btn-customize-layout');
  assert.deepEqual(await page.locator('[data-group="mode"]').allTextContents(), ['全画面表示', 'MAGI モード', '中央揃えのレイアウト']);
});

test('スマホの右配置で引き出しを切り替え、アイコン列を隠せる。保存禁止でも操作できる', async t => {
  const page = await start(t, 320, 640, '?cmd=japanese');
  await page.waitForSelector('html[lang="ja"] .gs-file');
  await page.evaluate(() => { Storage.prototype.setItem = () => { throw new Error('blocked'); }; });
  await page.tap('#btn-toggle-sidebar');
  await page.tap('#btn-customize-layout');
  assert.equal(await page.innerText('#layout-title'), 'レイアウトのカスタマイズ');
  await page.tap(option('side', 'right'));
  await expectLayout(page, [true, true, false], '設定を開いても閉じない');
  await page.tap(option('visible', 'activity'));
  const sidebar = await page.locator('#sidebar').boundingBox();
  assert.equal(sidebar.x + sidebar.width, 320);
  await page.tap(option('visible', 'agent'));
  await expectLayout(page, [false, true, true], '左の MAGI');
  assert.equal((await page.locator('#agentdock').boundingBox()).x, 0);
  await page.tap(option('visible', 'sidebar'));
  await page.tap(option('mode', 'magi'));
  await page.waitForSelector('#app.magi-expanded');
  await page.tap('#agent-input');
  await page.keyboard.type('draft');
  await page.tap('#btn-expand-agent');
  await expectLayout(page, [true, true, false], '右のメニュー');
  await page.tap('#btn-toggle-agent');
  await expectLayout(page, [false, true, true], 'ボタンでも切替');
  assert.equal(await page.inputValue('#agent-input'), 'draft');
});

test('閉じた右の引き出しに Tab が入らず、開閉と画面幅の変更にフォーカスが追従する', async t => {
  const page = await start(t, 1200, 800);
  await page.setViewportSize({ width: 600, height: 760 });
  await page.click('#btn-customize-layout');
  await page.click(option('side', 'right'));
  await page.click(option('visible', 'activity'));
  await page.click('#layout-close');
  await page.focus('#btn-reload');
  await page.keyboard.press('Tab');
  await afterLayout(page);
  assert.equal(await page.locator('#app').evaluate(el => el.scrollLeft), 0);
  assert.ok(!await page.locator('#sidebar').evaluate(el => el.contains(document.activeElement)));
  await page.click('#btn-toggle-sidebar');
  await page.focus('#tree-folder');
  assert.ok(await page.locator('#tree-folder:focus').count());
  await page.keyboard.press('Control+b');
  assert.ok(await page.locator('#btn-toggle-sidebar:focus').count());
  await page.setViewportSize({ width: 1024, height: 760 });
  await afterLayout(page);
  assert.ok(!await page.locator('#sidebar').evaluate(el => el.inert));
  await page.focus('#tree-folder');
  await page.setViewportSize({ width: 600, height: 760 });
  await afterLayout(page);
  assert.ok(await page.locator('#sidebar').evaluate(el => el.inert));
  assert.ok(await page.locator('#btn-toggle-sidebar:focus').count());
});

async function dragBoundary(page, id, x, y) {
  const r = await page.locator('#' + id + '-resizer').boundingBox();
  const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(x ?? cx, y ?? cy);
  await page.mouse.up();
  await afterLayout(page);
}

test('MAGI の下までパネルを広げても、入力中の拡大・閉じるボタンが押せる', async t => {
  const page = await start(t, 1440, 900);
  const box = id => page.locator('#' + id).boundingBox();
  const reachable = async () => {
    await afterLayout(page);
    const head = await box('agentdock-header'), composer = await box('agent-compose-area');
    assert.ok(head.y + head.height <= composer.y, JSON.stringify({ head, composer }));
    for (const id of ['btn-expand-agent', 'btn-close-agent']) {
      assert.ok(await page.locator('#' + id).evaluate(el => {
        const r = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }), id);
    }
  };
  await page.click('#btn-customize-layout');
  await page.click(option('align', 'justify'));
  await page.click('#layout-close');
  await dragBoundary(page, 'panel', null, 353);
  const savedHeight = (await box('panel')).height;
  await page.setViewportSize({ width: 1280, height: 680 });
  await page.click('#agent-input');
  await page.keyboard.type('draft');
  await reachable();
  await page.fill('#agent-input', 'line\n'.repeat(7));
  await reachable();
  await page.setViewportSize({ width: 1280, height: 390 });
  await reachable();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.fill('#agent-input', '');
  // 入力欄が縮んだ後、ResizeObserver が余白を戻し、グリッドの高さが元に戻るまで待つ。
  await afterLayout(page);
  await page.waitForFunction(height => document.getElementById('panel').getBoundingClientRect().height === height, savedHeight);
  assert.equal((await box('panel')).height, savedHeight);
  for (const [side, align] of [['left', 'right'], ['right', 'left']]) {
    await page.click('#btn-customize-layout');
    await page.click(option('side', side));
    await page.click(option('align', align));
    await page.click('#layout-close');
    await dragBoundary(page, 'panel', null, 110);
    await page.fill('#agent-input', 'draft');
    await reachable();
  }
});

test('サイドバーを隠して MAGI を最大幅までドラッグしたとき、見えている幅を保存する', async t => {
  const page = await start(t, 1156, 840);
  await page.click('#btn-toggle-sidebar');
  await dragBoundary(page, 'agentdock', 470, null);
  const width = async () => (await page.locator('#agentdock').boundingBox()).width;
  const actual = await width();
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('tk.layout.v1')).dockWidth);
  assert.ok(Math.abs(actual - saved) < 1, JSON.stringify({ actual, saved }));
  await page.setViewportSize({ width: 1400, height: 840 });
  await afterLayout(page);
  assert.equal(await width(), actual);
});

test('右配置で3本の境界をドラッグした寸法を復元し、狭い画面に移っても本文を残す', async t => {
  const page = await start(t, 1600, 960);
  await page.click('#btn-customize-layout');
  await page.click(option('side', 'right'));
  await page.click(option('align', 'justify'));
  await page.click('#layout-close');
  const box = id => page.locator('#' + id).boundingBox();
  const sizes = async () => [(await box('sidebar')).width, (await box('agentdock')).width, (await box('panel')).height];
  const before = await sizes();
  for (const [id, dx, dy] of [['sidebar', -160, 0], ['agentdock', 150, 0], ['panel', 0, -80]]) {
    const handle = await box(id + '-resizer');
    const x = handle.x + handle.width / 2, y = handle.y + handle.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy);
    await page.mouse.up();
    await afterLayout(page);
  }
  const moved = await sizes();
  [160, 150, 80].forEach((delta, i) => assert.ok(Math.abs(moved[i] - before[i] - delta) < 2));
  await page.reload();
  await page.waitForSelector('.gs-file', { state: 'attached' });
  assert.deepEqual(await sizes(), moved);
  await page.setViewportSize({ width: 1156, height: 560 });
  await afterLayout(page);
  const editor = await box('editor-group');
  assert.ok(editor.width >= 320 && editor.height >= 99);
});

test('MAGI のヘッダーの下端は隣のパンくずの中央にそろい、設定などの画面の見出しも同じ高さになる', async t => {
  const page = await start(t, 1440, 900);
  const box = selector => page.locator(selector).boundingBox();
  const header = await box('#agentdock-header'), crumb = await box('#breadcrumb');
  assert.ok(Math.abs(header.y + header.height - (crumb.y + crumb.height / 2)) <= 1, JSON.stringify({ header, crumb }));
  for (const id of ['settings', 'about']) {
    await page.click('#btn-more-agent');
    await page.click('#btn-' + id + '-agent');
    await page.locator('.agent-info-page:visible').evaluate(panel => Promise.all(panel.getAnimations().map(a => a.finished)));
    const head = await box('.agent-page-head:visible');
    assert.deepEqual([head.y, head.height], [header.y, header.height], id);
    await page.click('.agent-page-back:visible');
  }
});

test('黄金分割ガイドはドラッグ中だけ現れ、ガイドの近くでも指定した位置で止まる', async t => {
  const page = await start(t, 1440, 900);
  const grid = page.locator('#phi-grid');
  const lines = () => grid.evaluate(el => ['::before', '::after'].map(part => getComputedStyle(el, part).content));
  assert.deepEqual(await lines(), ['none', 'none']);
  const ide = await page.locator('#ide').boundingBox();
  for (const [id, axis, ratio] of [['sidebar', 'x', .382], ['agentdock', 'x', .618], ['panel', 'y', .618]]) {
    const handle = page.locator('#' + id + '-resizer');
    const box = await handle.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    const x = axis === 'x' ? ide.width * ratio + 5 : box.x + 20;
    const y = axis === 'y' ? ide.y + ide.height * ratio + 5 : box.y + 20;
    await page.mouse.move(x, y);
    const guide = '#phi-grid.near-' + axis;
    await page.waitForSelector(guide);
    assert.deepEqual((await lines()).map(v => v !== 'none'), [axis === 'x', axis === 'y']);
    await page.mouse.up();
    await page.waitForSelector(guide, { state: 'detached' });
    assert.deepEqual(await lines(), ['none', 'none']);
    await afterLayout(page);
    const moved = await handle.boundingBox();
    assert.ok(Math.abs(moved[axis] + 2.5 - (axis === 'x' ? x : y)) < 2);
  }
});

test('最初の画面の Web3 は、1回目で言葉が変わり、2回目で別タブに開く。web3 は拡張機能を入れなくても使える', async t => {
  for (const [width, lang] of [[1440, 'ja'], [390, 'ja'], [375, 'ja'], [375, 'en'], [360, 'ja'], [360, 'en'], [357, 'ja'], [356, 'en'], [340, 'ja'], [340, 'en'], [320, 'ja'], [320, 'en']]) {
    const page = await start(t, width, 900, '', lang === 'ja' ? 'ja-JP' : 'en-US');
    const press = el => width === 1440 ? el.click() : el.tap();
    const waitHidden = el => el.waitFor({ state: 'hidden' });
    await page.context().route('https://web3.tk.st/', r => r.fulfill({ contentType: 'text/html', body: 'web3' }));
    await page.waitForFunction(() => booted);
    const web2 = page.locator('.gs-net > button').first(), web3 = page.locator('.gs-net > button').last(), link = page.locator('.gs-kind > a');
    const kind = page.locator('.gs-kind > div');
    assert.ok(await kind.isVisible());
    // どの幅でも、切り替えと言葉は、ロゴの右、肩書きのすぐ下の1行に並ぶ
    const place = await page.evaluate(() => {
      const box = s => document.querySelector(s).getBoundingClientRect();
      const title = box('#header-job-title'), net = box('.gs-net'), kind = box('.gs-kind');
      return { left: net.left - title.left, gap: net.top - title.bottom, sameRow: kind.top < net.bottom, over: kind.right - box('.gs-files').right };
    });
    assert.ok(Math.abs(place.left) < 1 && place.gap >= 0 && place.gap < 12 && place.sameRow && place.over <= 0, `${width} ${lang} ${JSON.stringify(place)}`);
    assert.equal(await page.locator('[data-ext="web3"]').count(), 0);
    assert.ok(await page.evaluate(() => isCmdAvailable('web3')));
    // スマホでは、端末のフォントで幅が変わる罫線の字ではなく、図でロゴを出す
    assert.equal(await page.locator('svg.gs-logo').isVisible(), width !== 1440);
    assert.equal(await page.locator('pre.gs-logo').isVisible(), width === 1440);
    const listTop = () => page.locator('.gs-files').evaluate(el => el.getBoundingClientRect().top);
    const top = await listTop();
    await press(web3);
    assert.equal(await web3.getAttribute('aria-pressed'), 'true');
    assert.equal(await listTop(), top); // 言葉が変わっても、下の一覧はずれない
    await link.waitFor();
    const words = (await link.innerText()).replace(/\s/g, '');
    assert.equal(words, lang === 'ja' ? `自己完結型${width < 358 ? '' : 'システム'}起動（別タブで開く）` : `standalone${width < 358 ? '' : 'Launch'}(opensinanewtab)`);
    const box = await link.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= width);
    await waitHidden(kind);
    await press(web2);
    await waitHidden(link);
    assert.equal(page.url(), 'http://localhost/');
    // 文字を大きくして言葉が下の行に折れても、Web2 は Web2 のまま押せる
    await page.evaluate(() => applyFontSize('editor', 140));
    await press(web3);
    await press(web2);
    assert.equal(page.context().pages().length, 1);
    assert.equal(await web2.getAttribute('aria-pressed'), 'true');
    await page.evaluate(() => applyFontSize('editor', 100));
    for (const second of [web3, link]) {
      await press(web3);
      const [tab] = await Promise.all([page.context().waitForEvent('page'), press(second)]);
      await tab.waitForURL('https://web3.tk.st/');
      assert.equal(page.url(), 'http://localhost/');
      await tab.close();
      assert.equal(await web2.getAttribute('aria-pressed'), 'true'); // 戻ると Web2 を選んだ形
    }
  }
});

// 認証先・計測・同期サーバーを使わず、実際の IndexedDB とメニューで往復する。
const serveAccount = page => page.route('http://localhost/account/**', route => {
  const name = new URL(route.request().url()).pathname.split('/').at(-1) || 'index.html';
  return ['index.html', 'account.css', 'account.js', 'theme.js'].includes(name) ? route.fulfill({ path: fileURLToPath(new URL('../../account/' + name, import.meta.url)) }) : route.abort();
});
const serveMagi = page => page.context().route('http://localhost/magi-app/www/**', route => {
  const name = new URL(route.request().url()).pathname.split('/').at(-1) || 'index.html';
  if (!['index.html', 'app.js', 'account.js', 'app-theme.js', 'share-image.js', 'web-history.js'].includes(name)) return route.abort();
  return route.fulfill({ path: fileURLToPath(new URL('../../magi-app/www/' + name, import.meta.url)) });
});
async function logoutScreen(t) {
  const page = await start(t, 390, 844);
  const api = { logouts: [], saved: [], signed: true, ref: 'tester' };
  await page.context().route('**/user/api/**', async route => {
    const req = route.request(), url = new URL(req.url());
    const send = json => route.fulfill({ json });
    if (api.down) return route.abort(); // つながらない
    if (!api.signed && !url.pathname.endsWith('/session')) return route.fulfill({ status: 401, json: { error: 'signed_out' } });
    if (url.pathname.endsWith('/session')) return send({ enabled: true, csrf: 'token', user: api.signed ? { ref: api.ref, epoch: 1, name: 'T', methods: ['google'] } : null });
    if (url.pathname.endsWith('/logout')) {
      api.logouts.push(req.postDataJSON());
      if (api.pause) await api.pause;
      if (api.failed) return route.abort();
      api.signed = false;
      if (api.lost) return route.abort(); // サーバーでは終わったが、応答が届かない
      return send({ user: null });
    }
    if (url.pathname.endsWith('/magi/sync')) {
      if (api.offline) return route.abort();
      if (req.method() === 'POST') return send({ results: req.postDataJSON().items.map(({ id, base, body }) => {
        if (id === api.full) return { id, status: 'full' };
        const rev = api.saved.length + 1, now = api.saved.filter(item => item.id === id).at(-1);
        if (now && now.rev !== base) return { ...now, status: 'conflict' };
        api.saved.push({ id, body, rev });
        return { id, rev, status: 'ok' };
      }) });
      return send({ items: api.saved.slice(Number(url.searchParams.get('since'))), cursor: api.saved.length, more: false });
    }
    return send({});
  });
  await serveMagi(page);
  await page.reload();
  await page.waitForFunction(() => account?.user && accountSyncing() && webHistory.loaded);
  await page.evaluate(async () => {
    await agentStoreSessions([{ id: 'test1', timestamp: 42, title: 'Example', history: [{ role: 'user', content: 'hello' }] }]);
    localStorage.setItem('magi_reply_mode', 'fast');
    localStorage.setItem('magi_memory_v1', JSON.stringify({ version: 1, enabled: true, items: [{ text: 'test', at: 10 }] }));
    openAccount();
  });
  return { page, api, click: value => page.locator('#account-options [data-value="' + value + '"]').click() };
}

test('アカウント: 同期済みなら端末だけ消し、次のサインインで会話を戻す', async t => {
  const { page, api, click } = await logoutScreen(t);
  await click('logout');
  await page.waitForFunction(() => !accountBusy);
  assert.deepEqual(api.logouts, [{ all: false }], await page.locator('#site-account').innerText());
  assert.deepEqual(await page.evaluate(() => [account.user, agentStoredSessions(), localStorage.getItem('magi_memory_v1'), localStorage.getItem('magi_sync_v1')]), [null, [], null, null]);
  assert.ok(api.saved.some(item => item.id === 'chat:test1' && item.body));
  api.signed = true;
  await page.reload();
  await page.waitForFunction(() => account?.user && accountSyncing() && webHistory.loaded);
  await page.evaluate(() => runAccountSync());
  assert.equal(await page.evaluate(() => agentStoredSessions()[0]?.history[0].content), 'hello');
});

test('アカウント: アプリからの管理でサインインを取り消しても、新規登録は出さず再試行で別の人なら知らせる', async t => {
  const page = await start(t, 390, 840);
  await serveAccount(page);
  let attempt = 0;
  await page.route('**/user/api/**', route => {
    if (route.request().url().endsWith('/login')) {
      attempt++;
      return route.fulfill({ json: { url: '/account/?back=' + attempt + '#account=' + (attempt === 1 ? 'denied' : 'signed-in') } });
    }
    const user = attempt === 2 ? { ref: 'bob', epoch: 1, methods: ['google'], name: 'Bob' } : null;
    return route.fulfill({ json: { enabled: true, csrf: 'token', methods: ['google', 'passkey'], user } });
  });
  await page.goto('http://localhost/account/#account=manage&ref=alice');
  for (const n of [1, 2]) {
    await page.locator('[data-value=google]').waitFor();
    assert.equal(await page.locator('[data-value=email-signup]').count(), 0);
    assert.match(await page.innerText('main'), /Sign in with the account you use in the MAGI app/);
    await page.click('[data-value=google]');
    await page.waitForURL('**/?back=' + n);
    assert.equal(await page.getAttribute('#acc-home', 'href'), '/user/app#account=manage');
  }
  await page.locator('[data-value=logout]').waitFor();
  assert.match(await page.innerText('main'), /This is not the account you use in the MAGI app/);
});

test('アカウント: 管理画面で全端末を選んだときだけ全セッションを終了する', async t => {
  const { page, api } = await logoutScreen(t);
  await page.route('http://localhost/account/**', route => {
    const name = new URL(route.request().url()).pathname.split('/').at(-1) || 'index.html';
    if (!['index.html', 'account.css', 'account.js', 'theme.js'].includes(name)) return route.abort();
    return route.fulfill({ path: fileURLToPath(new URL('../../account/' + name, import.meta.url)) });
  });
  await page.goto('http://localhost/account/');
  await page.click('[data-value=devices]');
  await page.click('[data-value=all-out]');
  assert.equal(api.logouts.length, 0);
  await page.click('[data-value=all-out-confirm]');
  await page.waitForURL('http://localhost/');
  await page.waitForFunction(() => account && !account.user);
  assert.deepEqual(api.logouts, [{ all: true }]);
  assert.deepEqual(await page.evaluate(() => agentStoredSessions()), []);
  api.signed = true;
  await page.goto('about:blank');
  await page.goto('http://localhost/#account=sign-out');
  await page.waitForFunction(() => account?.user && webHistory.loaded);
  assert.equal(api.logouts.length, 1);
});

// 管理ページを開いている間に、ほかの端末から全端末をサインアウトしたか、期限が切れた
async function managedLogout(t, before) {
  const { page, api } = await logoutScreen(t);
  await before?.(page, api);
  await serveAccount(page);
  await page.goto('http://localhost/account/');
  await page.locator('[data-value=logout]').waitFor();
  return { page, api, leave: async (value = 'logout') => { api.signed = false; await page.click(`[data-value=${value}]`); await page.waitForURL('http://localhost/'); } };
}
test('アカウント: 管理画面のプロフィール画像は、写真が無いとき頭文字を丸の真ん中に置く', async t => {
  const { page } = await managedLogout(t);
  const gap = await page.evaluate(() => {
    const avatar = document.querySelector('.account-head .account-avatar'), range = document.createRange();
    range.selectNodeContents(avatar);
    const box = avatar.getBoundingClientRect(), text = range.getBoundingClientRect();
    return [text.x + text.width / 2 - box.x - box.width / 2, text.y + text.height / 2 - box.y - box.height / 2];
  });
  assert.ok(gap.every(n => Math.abs(n) <= 1), String(gap));
});

const synced = async page => { await page.evaluate(() => webHistory.flush()); await page.evaluate(() => runAccountSync()); };

test('アカウント: 管理画面でサインアウトする前にサインインが終わっていても、端末のデータを片付ける', async t => {
  const { page, leave } = await managedLogout(t, synced);
  await leave();
  await page.waitForFunction(() => account && !accountBusy && agentStoredSessions().length === 0);
  await signedOut(page);
  assert.deepEqual([await remains(page), await page.evaluate(() => [sessionStorage.getItem('tk.logout'), accountDialog.open, localStorage.getItem('tk.account.gone')])], [NOTHING, [null, false, null]]);
  assert.match(await page.textContent('#toast-container'), /Signed out\./);
  // 全端末を選んでいたら、ほかの端末までは確かめられていないと伝える
  const other = await managedLogout(t, synced);
  await other.page.click('[data-value=devices]'); await other.page.click('[data-value=all-out]'); await other.leave('all-out-confirm');
  await other.page.waitForFunction(() => account && !accountBusy && accountNote);
  assert.deepEqual(await remains(other.page), NOTHING);
  assert.match(await other.page.locator('#account-options').innerText(), /To check your other devices/);
});

test('アカウント: 管理画面でサインアウトする前にサインインが終わっていて、送れていない会話や記録があれば、止まって選んでもらう', async t => {
  const { page, leave } = await managedLogout(t, async (page, api) => { await synced(page); api.offline = true; await page.evaluate(PHOTO); });
  await leave();
  await page.waitForSelector('[data-value=force-logout]');
  assert.match(await page.locator('#site-account .account-alert').innerText(), /sign-in expired/);
  assert.deepEqual(await ids(page), ['photo1', 'test1']);
  // ほかのタブを見て戻っても、選ぶ画面は残る
  await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); accountSignedOut(); });
  await page.waitForTimeout(300);
  assert.equal(await page.locator('[data-value=force-logout]').count(), 1);
  // やめたら、会話は残り、サインインしているようには見せない
  await page.click('[data-value=cancel-logout]');
  await signedOut(page);
  assert.deepEqual(await ids(page), ['photo1', 'test1']);
  // 同期せずに終えれば、何も残さない
  const forced = await managedLogout(t, async (page, api) => { await synced(page); api.offline = true; await page.evaluate(PHOTO); });
  await forced.leave(); await forced.page.click('[data-value=force-logout]'); await signedOut(forced.page);
  assert.deepEqual(await remains(forced.page), NOTHING);
  // 送れていない瞑想の進みも、黙って消さない
  const zen = await managedLogout(t, synced);
  await zen.page.evaluate(() => sessionStorage.setItem('tk.meditation.v1.tester', '2'));
  await zen.leave(); await zen.page.waitForSelector('[data-value=force-logout]');
  assert.equal(await zen.page.evaluate(() => sessionStorage.getItem('tk.meditation.v1.tester')), '2');
});

test('アカウント: 管理画面からの引き継ぎでも、別の人のサインインと古い引き継ぎでは、何も消さない', async t => {
  const { page, api } = await managedLogout(t, synced);
  const handed = at => JSON.stringify({ owner: 'tester', at, all: false, user: { ref: 'tester', epoch: 1, name: 'T', methods: ['google'] } });
  for (const [signed, ref, age] of [[true, 'other', 0], [false, 'tester', 61000]]) {
    Object.assign(api, { signed, ref });
    await page.evaluate(value => sessionStorage.setItem('tk.logout', value), handed(Date.now() - age));
    await page.goto('about:blank'); await page.goto('http://localhost/#account=sign-out');
    await page.waitForFunction(() => account && webHistory.loaded && /Sign-out not confirmed/.test(document.getElementById('toast-container').textContent));
    assert.deepEqual([await ids(page), api.logouts], [['test1'], []]);
  }
});

test('アカウント: MAGI アプリでもサインアウト後に日本語でサインイン・新規作成できる', async t => {
  const { page, api } = await logoutScreen(t);
  const logins = [];
  await page.route('**/user/api/login', route => {
    logins.push(route.request().postDataJSON());
    return route.fulfill({ status: 503, json: { error: 'login_disabled' } });
  });
  await page.goto('http://localhost/magi-app/www/');
  await page.waitForFunction(() => account?.user && accountSyncing() && webHistory.loaded);
  await page.evaluate(() => { document.documentElement.lang = 'ja'; localStorage.setItem('tk.account.last_method', 'passkey'); showAccountPanel(); });
  await page.click('#agent-account-panel [data-value=logout]');
  await page.waitForFunction(() => !account.user);
  assert.equal(api.logouts.length, 1);
  assert.deepEqual(await page.evaluate(() => agentStoredSessions()), []);
  await page.evaluate(() => { if (!document.getElementById('agent-account-panel')) showAccountPanel(); });
  assert.equal(await page.locator('#agent-account-panel [data-value=email] .account-last-badge').textContent(), '前回使用');
  for (const key of ['email', 'email-signup']) {
    await page.click('#agent-account-panel [data-value=' + key + ']');
    await page.waitForFunction(() => !accountBusy);
  }
  assert.deepEqual(logins, ['login', 'signup'].map(intent => ({ intent, method: 'passkey', page: 'magi', lang: 'ja' })));
});

const PHOTO = `(async () => agentStoreSessions([...agentStoredSessions(), { id: 'photo' + agentStoredSessions().length, timestamp: 43, title: 'Photo',
  history: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' } }] }] }]).then(() => (webHistory || nativeHistory).flush()))()`;
const signedOut = page => page.waitForFunction(() => account && !account.user && !accountBusy);
const ids = page => page.evaluate(() => agentStoredSessions().map(row => row.id).sort());
// サインアウトした後の端末
const remains = page => page.evaluate(() => ({ chats: agentStoredSessions().length, talk: agentHistory.length, memory: localStorage.getItem('magi_memory_v1'), mode: localStorage.getItem('magi_reply_mode'), sync: localStorage.getItem('magi_sync_v1') }));
const NOTHING = { chats: 0, talk: 0, memory: null, mode: null, sync: null };
async function back(page, api, ref = 'tester') {
  api.signed = true; api.ref = ref;
  await page.reload();
  await page.waitForFunction(ref => account?.user?.ref === ref && accountSyncing() && webHistory.loaded, ref);
  await page.evaluate(() => runAccountSync());
}

for (const [name, url] of [['トップページ', 'http://localhost/'], ['MAGI アプリ', 'http://localhost/magi-app/www/']]) {
  test(`アカウント: 画像付きの会話も先に同期し、端末には何も残さず、次のサインインで戻す（${name}）`, async t => {
    const { page, api } = await logoutScreen(t);
    await page.evaluate(PHOTO);
    if (url !== page.url()) { await page.goto(url); await page.waitForFunction(() => account?.user && accountSyncing() && webHistory.loaded); }
    await page.evaluate(() => sessionStorage.setItem('tk.meditation.v1.tester', '3'));
    await page.evaluate(() => { localStorage.setItem('tk.account.last_method', 'google'); accountLogout(); });
    await signedOut(page);
    assert.equal(await page.evaluate(() => localStorage.getItem('tk.account.last_method')), 'google'); // 「前回使用」の印は、サインアウトしても残す
    assert.deepEqual(api.logouts, [{ all: false }]);
    assert.deepEqual([await remains(page), await page.evaluate(() => [sessionStorage.getItem('tk.meditation.v1.tester'), Object.values({ ...localStorage }).some(value => /hoto|hello/.test(value))])], [NOTHING, [null, false]]);
    assert.ok(api.saved.some(item => item.id === 'chat:photo1' && item.body.history[0].content[0].type === 'image_url'));
    await back(page, api);
    assert.deepEqual(await ids(page), ['photo1', 'test1']);
    assert.deepEqual(await page.evaluate(() => [localStorage.getItem('magi_reply_mode'), JSON.parse(localStorage.getItem('magi_memory_v1')).items.length]), ['fast', 1]);
    assert.ok(api.saved.every(item => item.body !== null));
  });

  test(`アカウント: 同期できない会話があるときだけ止まり、理由と、同期せずに終える出口を出す（${name}）`, async t => {
    const { page, api } = await logoutScreen(t);
    await page.evaluate(PHOTO);
    if (url !== page.url()) { await page.goto(url); await page.waitForFunction(() => account?.user && accountSyncing() && webHistory.loaded); await page.evaluate(() => { closeAgentPanels(); showAccountPanel(); }); }
    const box = name.startsWith('MAGI') ? '#agent-account-panel' : '#account-options', all = () => page.locator(box + ' button[data-value$=logout]').evaluateAll(all => all.map(one => one.dataset.value));
    api.full = 'chat:photo1';
    await page.click(box + ' [data-value=logout]');
    await page.waitForSelector('[data-value=force-logout]');
    assert.deepEqual(await all(), ['retry-logout', 'cancel-logout', 'force-logout']);
    assert.match(await page.locator(box + ' .account-alert').innerText(), /storage is full/);
    assert.match(await page.locator(box).innerText(), /only on this device will be deleted/);
    assert.equal(api.logouts.length, 0);
    // やめれば、何も変わらない
    await page.click(box + ' [data-value=cancel-logout]');
    assert.deepEqual([await ids(page), await page.evaluate(() => !!account.user)], [['photo1', 'test1'], true]);
    await page.click(box + ' [data-value=logout]');
    await page.waitForSelector('[data-value=force-logout]');
    await page.click('[data-value=force-logout]');
    await signedOut(page);
    assert.deepEqual([api.logouts.length, await remains(page)], [1, NOTHING]);
    api.full = '';
    await back(page, api);
    assert.deepEqual(await ids(page), ['test1']);
  });

  test(`アカウント: つながらなくても閉じ込めない。次につながったときに、サーバーのサインアウトを終わらせる（${name}）`, async t => {
    const { page, api } = await logoutScreen(t);
    await page.evaluate(() => webHistory.flush());
    if (url !== page.url()) { await page.goto(url); await page.waitForFunction(() => account?.user && accountSyncing() && webHistory.loaded); }
    api.down = true;
    await page.evaluate(async () => { agentInput.value = 'half-written'; accountLogout(); });
    await page.waitForFunction(() => accountExit?.phase === 'blocked' && !accountBusy);
    assert.deepEqual(await page.evaluate(() => [accountExit.why, agentInput.value]), ['offline', 'half-written']); // 書きかけにも触らない
    await page.evaluate(() => { accountLogout(false, true); });
    await signedOut(page);
    assert.deepEqual([await remains(page), api.signed, await page.evaluate(() => localStorage.getItem('tk.account.gone'))], [NOTHING, true, 'tester']);
    // つながっても、残りの手続きが届くまではサインインしていないものとして見せる
    api.down = false; api.failed = true;
    await page.reload();
    await page.waitForFunction(() => account && webHistory.loaded);
    assert.deepEqual(await page.evaluate(() => [account.user, localStorage.getItem('tk.account.gone')]), [null, 'tester']);
    api.failed = false;
    await page.evaluate(() => window.dispatchEvent(new Event('online'))); // 開いたままでも、つながったら終わらせる
    await page.waitForFunction(() => localStorage.getItem('tk.account.gone') === null);
    assert.deepEqual([api.signed, await page.evaluate(() => [account.user, localStorage.getItem('tk.account.gone'), agentStoredSessions().length])], [false, [null, null, 0]]);
    // 入り直したサインインは終わらせない
    await back(page, api);
    await page.evaluate(() => refreshAccount());
    assert.equal(api.signed, true);
  });
}

test('アカウント: 終わっていないサインアウトは、管理の画面で開いても終わらせる', async t => {
  const { page, api } = await logoutScreen(t);
  await page.evaluate(() => localStorage.setItem('tk.account.gone', 'tester'));
  await serveAccount(page);
  await page.goto('http://localhost/account/');
  await page.waitForFunction(() => localStorage.getItem('tk.account.gone') === null);
  assert.deepEqual([api.signed, api.logouts], [false, [{ all: false }]]);
  assert.equal(await page.locator('[data-value=devices]').count(), 0);
});

test('アカウント: 全部送れた後にサインアウトだけが届かなくても、端末を片付けて終える', async t => {
  const { page, api, click } = await logoutScreen(t);
  api.failed = true;
  await click('logout');
  await signedOut(page);
  assert.deepEqual([await remains(page), await page.evaluate(() => localStorage.getItem('tk.account.gone'))], [NOTHING, 'tester']);
  assert.match(await page.textContent('#toast-container'), /finish when you are back online/);
  api.failed = false;
  await page.evaluate(() => refreshAccount());
  assert.equal(api.signed, false);
  // すべての端末からのサインアウトは、届くまで終えたことにしない
  await back(page, api);
  api.failed = true;
  await page.evaluate(() => { accountLogout(true); });
  await page.waitForSelector('[data-value=retry-logout]');
  assert.deepEqual([await page.evaluate(() => !!account.user), await ids(page), await page.locator('[data-value=force-logout]').count()], [true, ['test1'], 0]);
});

test('アカウント: サインインの期限が切れていたら、送れていない会話を黙って消さない', async t => {
  const { page, api, click } = await logoutScreen(t);
  api.signed = false;
  await click('logout');
  await page.waitForSelector('[data-value=force-logout]');
  assert.match(await page.locator('#site-account .account-alert').innerText(), /sign-in expired/);
  assert.deepEqual(await ids(page), ['test1']);
  await click('force-logout');
  await signedOut(page);
  assert.deepEqual(await remains(page), NOTHING);
});

test('アカウント: 消した会話の印と、送る直前の変更も送ってから終える', async t => {
  const { page, api, click } = await logoutScreen(t);
  await page.evaluate(async () => { await agentStoreSessions([...agentStoredSessions(), { id: 'gone', timestamp: 41, title: 'Gone', history: [{ role: 'user', content: 'delete me' }] }]); await runAccountSync(); });
  assert.ok(api.saved.some(item => item.id === 'chat:gone'));
  await page.evaluate(async () => {
    accountSync.deleted('gone');
    await agentStoreSessions([...agentStoredSessions().filter(row => row.id === 'test1').map(row => ({ ...row, timestamp: 50, history: [...row.history, { role: 'assistant', content: 'hi' }] })),
      { id: 'late', timestamp: 60, title: 'Late', history: [{ role: 'user', content: 'just now' }] }]);
    localStorage.setItem('magi_reply_mode', 'debate');
  });
  await click('logout');
  await signedOut(page);
  assert.deepEqual(await remains(page), NOTHING);
  const last = id => api.saved.filter(item => item.id === id).at(-1).body;
  assert.equal(last('chat:gone'), null); assert.equal(last('chat:late').history[0].content, 'just now'); assert.equal(last('chat:test1').history.length, 2); assert.equal(last('set:magi_reply_mode'), 'debate');
});

test('アカウント: 履歴をすべて削除して同期が止まっていても、その後の会話を送ってから終える', async t => {
  const { page, api, click } = await logoutScreen(t);
  await page.evaluate(async () => { await runAccountSync(); await agentClearWebHistory(); await runAccountSync(); await agentStoreSessions([{ id: 'after', timestamp: 60, title: 'After', history: [{ role: 'user', content: 'after' }] }]); });
  assert.equal(await page.evaluate(() => accountSync.state().on), false);
  await click('logout');
  await signedOut(page);
  assert.deepEqual(await remains(page), NOTHING);
  assert.ok(api.saved.some(item => item.id === 'chat:after') && api.saved.every(item => item.body !== null)); // アカウントの会話は消さない
});

test('アカウント: 移行前の保存が残っていても、読めなくても、サインアウトを止めない', async t => {
  for (const kind of ['取り込み済み', '古い画面が後から書いた', '壊れている']) {
    const { page, api, click } = await logoutScreen(t);
    await page.evaluate(async kind => {
      await webHistory.flush();
      const rows = kind === '取り込み済み' ? agentStoredSessions() : [{ id: 'older', timestamp: 7, title: 'Older', history: [{ role: 'user', content: 'from an older tab' }] }];
      localStorage.setItem('magi_saved_sessions', kind === '壊れている' ? '[{"id":"x"' : JSON.stringify(rows));
    }, kind);
    await click('logout');
    await signedOut(page);
    assert.deepEqual([await remains(page), await page.evaluate(() => localStorage.getItem('magi_saved_sessions'))], [NOTHING, null], kind);
    assert.equal(api.saved.some(item => item.id === 'chat:older'), kind === '古い画面が後から書いた');
  }
});

test('アカウント: 送れないと分かっている会話があれば、一時チャットや書きかけに触る前に止まる', async t => {
  const { page, click, api } = await logoutScreen(t);
  await page.evaluate(async () => {
    await agentStoreSessions([...agentStoredSessions(), { id: 'huge', timestamp: 44, title: 'Huge', history: [{ role: 'user', content: 'x'.repeat(1900000) }] }]);
    accountDialog.close(); await toggleAgentTemporary(); agentHistory = [{ role: 'user', content: 'secret' }]; agentInput.value = 'draft'; openAccount();
  });
  await click('logout');
  await page.waitForSelector('[data-value=force-logout]');
  assert.match(await page.locator('#account-options .account-alert').innerText(), /too large to sync/);
  await click('cancel-logout');
  assert.deepEqual(await page.evaluate(() => [agentTemporary(), agentHistory.length, agentInput.value, !!account.user]), [true, 1, 'draft', true]);
  assert.equal(api.logouts.length, 0);
});

test('アカウント: ほかのタブで途中の質問も、止めて保存し、送ってから終える', async t => {
  const { page, api, click } = await logoutScreen(t);
  await page.evaluate(() => webHistory.flush());
  const tab = await page.context().newPage();
  await tab.goto('http://localhost/');
  await tab.waitForFunction(() => account?.user && accountSyncing() && webHistory.loaded && agentStoredSessions().length === 1);
  await tab.evaluate(() => { resetAgent(true); agentHistory = [{ role: 'user', content: 'asked in another tab' }]; agentBusy = true; });
  await page.bringToFront();
  await click('logout');
  await signedOut(page);
  assert.ok(JSON.stringify(api.saved).includes('asked in another tab'));
  await tab.waitForFunction(() => !account.user && !agentStoredSessions().length && !agentHistory.length && !agentBusy);
  assert.deepEqual(await remains(page), NOTHING);
});

test('アカウント: つながらないままサインアウトしても、ほかのタブに前の人を残さない。期限切れなら、送れていない進みを黙って消さない', async t => {
  const { page, api, click } = await logoutScreen(t);
  await page.evaluate(async () => { await webHistory.flush(); await runAccountSync(); });
  await page.evaluate(() => { meditationStage = 1; });
  api.signed = false;
  await click('logout');
  await page.waitForSelector('[data-value=force-logout]');
  assert.match(await page.locator('#account-options .account-alert').innerText(), /sign-in expired/);
  await click('cancel-logout');
  api.signed = true;
  const tab = await page.context().newPage();
  await tab.goto('http://localhost/magi-app/www/');
  await tab.waitForFunction(() => account?.user && accountSyncing() && webHistory.loaded);
  await page.bringToFront();
  api.down = true;
  await page.evaluate(() => { accountLogout(false, true); });
  await signedOut(page);
  await tab.waitForFunction(() => !account.user && !agentStoredSessions().length);
});

test('アカウント: 瞑想の進みと実績も送ってから消し、待つ間に別のタブが足した会話を、送ったものとして消さない', async t => {
  const { page, api, click } = await logoutScreen(t);
  await page.evaluate(() => webHistory.flush());
  const tab = await page.context().newPage();
  await tab.goto('http://localhost/');
  await tab.waitForFunction(() => account?.user && accountSyncing() && webHistory.loaded && agentStoredSessions().length === 1);
  await page.bringToFront();
  const calls = [];
  let release, gate = new Promise(done => { release = done; });
  for (const name of ['meditation', 'achievements']) await page.route('**/user/api/' + name, async route => { calls.push(name); if (name === 'meditation') await gate; return route.fulfill({ json: name === 'meditation' ? { stage: 1 } : { achievements: route.request().postDataJSON() } }); });
  await page.evaluate(() => { applyMeditationStage(1); });
  const asked = page.waitForRequest('**/user/api/meditation');
  await click('logout');
  await asked;
  await tab.evaluate(async () => { await agentStoreSessions([...agentStoredSessions(), { id: 'other', timestamp: 80, title: 'Other', history: [{ role: 'user', content: 'from another tab' }] }]); await webHistory.flush(); });
  release();
  await signedOut(page);
  assert.ok(calls.includes('meditation'));
  assert.ok(api.saved.some(item => item.id === 'chat:other'));
  assert.deepEqual(await remains(page), NOTHING);
});

test('アカウント: 開いた直後でも、保存した会話を確かめてから消す', async t => {
  const { page, api } = await logoutScreen(t);
  await page.evaluate(PHOTO);
  await page.evaluate(() => {
    let open; const ready = new Promise(done => { open = done; }), real = webHistory; let loaded = false;
    webHistory = new Proxy(real, { get: (one, key) => key === 'loaded' ? loaded : key === 'ready' ? ready : typeof one[key] === 'function' ? one[key].bind(one) : one[key] });
    accountLogout(); setTimeout(() => { loaded = true; open(); }, 200);
  });
  await signedOut(page);
  assert.ok(api.saved.some(item => item.id === 'chat:photo1'));
  assert.deepEqual(await remains(page), NOTHING);
});

test('アカウント: 間に使った人の会話は、持ち主へ送らず、残っていると知らせる', async t => {
  const { page, api } = await logoutScreen(t);
  // tester の内容が残った端末を別の人が同期せずに使い、tester が戻った（管理画面からのサインアウトは、扱いを聞く前に来る）
  await page.evaluate(async () => { localStorage.setItem('tk.account.left', accountMark(accountLocalCopy())); await agentStoreSessions([...agentStoredSessions(), { id: 'theirs', timestamp: 70, title: 'Theirs', history: [{ role: 'user', content: 'someone else' }] }]); });
  assert.equal(await page.evaluate(() => accountOtherOwner), false);
  await page.evaluate(() => { accountLogout(); });
  await signedOut(page);
  assert.ok((await ids(page)).includes('theirs') && !JSON.stringify(api.saved).includes('someone else'));
  assert.match(await page.locator('#site-account .account-alert').innerText(), /from another account is still on this device/);
  assert.equal(api.logouts.length, 1);
});

test('アカウント: 途中の回答、書きかけ、一時チャットがあっても聞かずに終え、ふつうの会話だけを送る', async t => {
  for (const kind of ['回答', '書きかけ', '一時チャット']) {
    const { page, api, click } = await logoutScreen(t);
    await page.evaluate(async kind => {
      if (kind === '一時チャット') { accountDialog.close(); await toggleAgentTemporary(); agentHistory = [{ role: 'user', content: 'secret' }]; openAccount(); }
      if (kind === '回答') { accountDialog.close(); resetAgent(true); agentHistory = [{ role: 'user', content: 'first question' }]; agentBusy = true; safeStore('magi_current_history', agentHistory); openAccount(); }
      agentInput.value = 'draft';
    }, kind);
    await click('logout');
    await signedOut(page);
    assert.equal(api.logouts.length, 1);
    assert.deepEqual(await remains(page), NOTHING, kind);
    assert.deepEqual(await page.evaluate(() => [agentBusy, agentTemporary(), agentInput.value]), [false, false, ''], kind);
    const sent = JSON.stringify(api.saved);
    assert.deepEqual([sent.includes('hello'), sent.includes('secret'), sent.includes('draft'), sent.includes('first question')], [true, false, false, kind === '回答'], kind);
  }
});

for (const [name, url] of [['トップページ', 'http://localhost/'], ['MAGI アプリ', 'http://localhost/magi-app/www/']]) for (const temporary of [false, true]) {
  test(`アカウント: 別タブ（${name}）の${temporary ? '一時チャット' : '書きかけ'}も一緒に片付ける`, async t => {
    const { page, click } = await logoutScreen(t);
    await page.evaluate(() => webHistory.flush());
    const tab = await page.context().newPage();
    await tab.goto(url);
    await tab.waitForFunction(() => account?.user && accountSyncing() && webHistory.loaded && agentStoredSessions().length === 1);
    await tab.evaluate(async temporary => {
      loadSavedSession('test1'); agentInput.value = 'half-written question';
      if (temporary) { await toggleAgentTemporary(); agentHistory = [{ role: 'user', content: 'secret' }]; agentInput.value = 'temporary words'; }
    }, temporary);
    await page.bringToFront();
    await click('logout');
    await signedOut(page);
    await tab.waitForFunction(() => !account.user && !agentStoredSessions().length);
    await tab.waitForTimeout(300);
    assert.deepEqual(await tab.evaluate(() => [agentTemporary(), agentHistory.length, agentInput.value, localStorage.getItem('magi_current_history')]), [false, 0, '', null]);
    assert.deepEqual(await ids(page), []);
  });
}

test('アカウント: 会話を消している間に書かれた記憶は残し、消し切れていないと知らせる', async t => {
  const { page, click } = await logoutScreen(t);
  const memory = JSON.stringify({ version: 1, enabled: true, items: [{ text: 'new', at: 20 }] });
  await page.evaluate(value => {
    const clear = webHistory.clear;
    webHistory.clear = async unchanged => { await clear(unchanged); localStorage.setItem('magi_memory_v1', value); };
  }, memory);
  await click('logout');
  await signedOut(page);
  await page.waitForTimeout(300);
  assert.match(await page.locator('#site-account .account-alert').innerText(), /MAGI data is still on this device/);
  // 変わっていない設定は消し、次に別の人が入ったときに確かめられるよう、持ち主の印は残す
  assert.deepEqual(await page.evaluate(() => [localStorage.getItem('magi_memory_v1'), localStorage.getItem('magi_reply_mode'), accountSync.state().owner, accountSync.state().on]), [memory, null, 'tester', false]);
});

for (const how of ['再試行', 'タブに戻る']) test(`アカウント: 全端末のサインアウトの応答だけが届かなくても、${how}で終えられる`, async t => {
  const { page, api } = await logoutScreen(t);
  api.lost = true;
  await page.evaluate(() => { accountLogout(true); });
  await page.waitForSelector('[data-value=retry-logout]');
  assert.equal(await page.evaluate(() => agentStoredSessions().length), 1);
  if (how === '再試行') await page.click('#account-options [data-value=retry-logout]');
  else await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await signedOut(page);
  await page.waitForTimeout(300);
  assert.match(await page.locator('#site-account .account-alert').innerText(), /^Signed out on this device\. To check your other devices, sign in again\.$/);
  assert.equal(await page.evaluate(() => agentStoredSessions().length), 0);
});

for (const url of ['http://localhost/', 'http://localhost/magi-app/www/']) for (const typed of ['', 'new question']) {
  test(`アカウント: 端末の消去中に書き始めた${typed ? '設定と入力' : '設定'}を残す（${new URL(url).pathname}）`, async t => {
    const { page } = await logoutScreen(t);
    await page.evaluate(() => webHistory.flush());
    await page.goto(url);
    await page.waitForFunction(() => account?.user && accountSyncing() && webHistory.loaded);
    await page.evaluate(typed => {
      const clear = webHistory.clear;
      webHistory.clear = async unchanged => {
        await clear(unchanged);
        showAgentSettings();
        const area = document.querySelector('#agent-settings-panel textarea');
        area.closest('details')?.setAttribute('open', '');
        area.value = 'my new instructions'; area.dispatchEvent(new Event('input', { bubbles: true }));
        agentInput.value = typed;
      };
      accountLogout();
    }, typed);
    await signedOut(page);
    assert.deepEqual(await page.evaluate(() => [document.querySelector('#agent-settings-panel textarea')?.value, agentInput.value]), ['my new instructions', typed]);
    assert.match(await page.locator('.account-alert').innerText(), /MAGI data is still on this device/);
  });
}

test('アカウント: 消している間に送った質問は、会話ごと画面に残す', async t => {
  const { page, click } = await logoutScreen(t);
  await page.evaluate(() => {
    const clear = webHistory.clear;
    webHistory.clear = async unchanged => { await clear(unchanged); agentHistory.push({ role: 'user', content: 'sent now' }); agentBusy = true; };
  });
  await click('logout');
  await signedOut(page);
  assert.deepEqual(await page.evaluate(() => [agentBusy, agentHistory.at(-1)?.content]), [true, 'sent now']);
  await page.waitForTimeout(300);
  assert.match(await page.locator('#site-account .account-alert').innerText(), /MAGI data is still on this device/);
});

// アカウントの切り替え。2人分の保存先を持つ偽のサーバーで、前の人の内容が次の人に混ざらないことを確かめる。
async function switchScreen(t) {
  const page = await start(t, 360, 740);
  const api = { ref: 'alice', next: 'bob', result: 'signed-in', saved: { alice: [], bob: [] }, logins: [], logouts: 0 };
  await page.context().route('http://localhost/?*', route => {
    if (new URL(route.request().url()).searchParams.has('auth') && api.result === 'signed-in') api.ref = api.next; // 認証から戻ったところで、サーバーがセッションを入れ替える
    return route.fulfill({ path: file, contentType: 'text/html; charset=utf-8' });
  });
  await page.context().route('**/user/api/**', async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname.split('/user/api/')[1], ref = req.headers()['x-st-account'];
    const send = (json, status = 200) => route.fulfill({ json, status });
    if (path === 'session') return send({ enabled: true, csrf: 'token', methods: ['google', 'github', 'passkey'], user: { ref: api.ref, epoch: 1, name: api.ref, methods: api.methods || ['google'], ...api.by && { by: api.by } } });
    if (path === 'login') { api.logins.push(req.postDataJSON()); return send({ url: '/?auth=' + api.logins.length + '#account=' + api.result }); }
    if (path === 'logout') { api.logouts++; return send({ user: null }); }
    if (ref !== api.ref) return send({ error: 'account_changed' }, 409);
    if (path !== 'magi/sync') return send({});
    await api.gate;
    if (api.offline) return route.abort();
    const rows = api.saved[ref];
    if (req.method() === 'POST') return send({ results: req.postDataJSON().items.map(({ id, body }) => { rows.push({ id, body, rev: rows.length + 1 }); return { id, rev: rows.length, status: 'ok' }; }) });
    return send({ items: rows.slice(Number(url.searchParams.get('since'))), cursor: rows.length, more: false });
  });
  const ready = (ref, tab = page) => tab.waitForFunction(ref => account?.user?.ref === ref && webHistory.loaded && accountSyncing(), ref);
  await page.reload();
  await ready('alice');
  await page.evaluate(async () => {
    await agentStoreSessions([{ id: 'hers', timestamp: 42, title: 'Hers', history: [{ role: 'user', content: 'alice only' }] }]);
    localStorage.setItem('magi_memory_v1', JSON.stringify({ version: 1, enabled: true, items: [{ text: 'alice memory', at: 10 }] }));
  });
  const press = value => page.locator(`#account-options [data-value="${value}"]`).click();
  return { page, api, ready, press, async open() {
    await page.waitForFunction(() => !accountDialog.open && !accountView); // 閉じた直後の後片付け（close イベント）まで待つ
    await page.evaluate(() => openAccount());
    await press('switch');
  } };
}
// サインインの画面へ進んで戻る。書きかけと開いていたタブを、このタブに控えて戻す
async function awayScreen(t, { user = null, url = 'http://localhost/' } = {}) {
  const page = await start(t, 1280, 800), api = { ref: user, result: 'signed-in', next: 'alice', count: 0 };
  await page.context().route('**/user/api/**', route => {
    const req = route.request(), path = new URL(req.url()).pathname.split('/user/api/')[1], send = json => route.fulfill({ json });
    if (path === 'session') return send({ enabled: true, csrf: 'token', methods: ['google', 'passkey'], user: api.ref ? { ref: api.ref, epoch: 1, name: api.ref, methods: ['google'] } : null });
    if (path === 'login') { const to = '/' + (req.postDataJSON().page === 'magi' ? 'magi-app/www/' : ''); if (api.result === 'signed-in') api.ref = api.next; return send({ url: to + '?auth=' + ++api.count + (api.query || '') + '#account=' + api.result }); }
    if (path === 'magi/sync') return send(req.method() === 'POST' ? { results: req.postDataJSON().items.map(({ id }) => ({ id, rev: 1, status: 'ok' })) } : { items: [], cursor: 0, more: false });
    return send({});
  });
  await page.context().route('http://localhost/?*', route => route.fulfill({ path: file, contentType: 'text/html; charset=utf-8' }));
  await serveMagi(page);
  await page.goto(url);
  await page.waitForFunction(() => account && webHistory.loaded);
  return { page, api };
}
const drafted = page => page.evaluate(() => [agentInput.value, attachments.map(a => a.name || a.thumb), sessionStorage.getItem('tk.signin.kept')]);
const FILES = [{ kind: 'attachment', name: 'memo.txt', text: 'memo', truncated: false }, { url: 'data:image/jpeg;base64,AAAA', thumb: 'data:image/jpeg;base64,BBBB' }];
const write = (page, text) => page.evaluate(([text, files]) => { agentInput.value = text; attachments = files; renderAttachTray(); }, [text, FILES]);
const go = page => Promise.all([page.waitForEvent('load'), page.evaluate(() => { accountStart('login', 'google'); })]);

for (const [name, url] of [['トップページ', 'http://localhost/'], ['MAGI アプリ', 'http://localhost/magi-app/www/']]) for (const result of ['signed-in', 'denied', 'expired'])
  test(`アカウント: サインインの画面から戻ると、書きかけと添付を1回だけ戻す（${name}・${result}）`, async t => {
    const { page, api } = await awayScreen(t, { url }); api.result = result;
    await write(page, 'half-written'); await go(page);
    await page.waitForFunction(() => agentInput.value);
    assert.deepEqual(await drafted(page), ['half-written', ['memo.txt', 'data:image/jpeg;base64,BBBB'], null]);
    await page.reload(); await page.waitForFunction(() => account && webHistory.loaded); await page.waitForTimeout(200);
    assert.deepEqual(await drafted(page), ['', [], null]);
  });

test('アカウント: サインイン中に書いたものは、別の人には戻さず、同じ人には戻す', async t => {
  const { page, api } = await awayScreen(t, { user: 'alice' });
  await write(page, 'for alice'); await go(page);
  await page.waitForFunction(() => agentInput.value === 'for alice');
  api.next = 'bob'; await go(page);
  await page.waitForFunction(() => account?.user?.ref === 'bob' && webHistory.loaded); await page.waitForTimeout(300);
  assert.deepEqual(await drafted(page), ['', [], null]);
  // 期限切れのあとに進んでも、書いた人のものとして扱う。取り消して戻っただけなら、離れる前と同じに戻す
  await write(page, 'for bob'); await page.evaluate(() => { localStorage.setItem('magi_sync_v1', JSON.stringify({ ...accountSync.state(), owner: 'alice', on: false })); accountSignedOut(); }); api.ref = null; api.result = 'denied'; await go(page);
  await page.waitForFunction(() => agentInput.value === 'for bob'); assert.equal(await page.evaluate(() => account.user), null);
  api.result = 'signed-in'; api.next = 'alice'; await go(page);
  await page.waitForFunction(() => account?.user?.ref === 'alice' && webHistory.loaded); await page.waitForTimeout(300);
  assert.deepEqual(await drafted(page), ['', [], null]);
});

test('アカウント: 一時チャットの中身は控えず、よけてある通常の書きかけは、ブラウザが画面ごと戻したときも戻す', async t => {
  const { page } = await awayScreen(t);
  await write(page, 'normal words'); await page.evaluate(async () => { await toggleAgentTemporary(); agentInput.value = 'secret words'; });
  assert.deepEqual(await page.evaluate(() => { accountKeepDraft(); const kept = sessionStorage.getItem('tk.signin.kept'); return [kept.includes('normal words'), kept.includes('secret words')]; }), [true, false]);
  await page.evaluate(() => { for (const type of ['pagehide', 'pageshow']) dispatchEvent(new PageTransitionEvent(type, { persisted: true })); });
  await page.waitForFunction(() => agentInput.value === 'normal words' && !agentTemporary());
  // 画面に残っていれば、控えは捨てるだけ
  await page.evaluate(() => { accountKeepDraft(); agentInput.value = 'newer words'; dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); }); await page.waitForTimeout(200);
  assert.deepEqual((await drafted(page)).toSpliced(1, 1), ['newer words', null]);
});

test('アカウント: 離れている間に別のタブが別の会話を開いていても、書きかけは元の会話か新しい会話に戻す', async t => {
  const { page } = await awayScreen(t); const talk = text => [{ role: 'user', content: text }, { role: 'assistant', content: 'ok' }];
  await page.evaluate(list => agentStoreSessions(list), [{ id: 'one', timestamp: 1, title: 'One', history: talk('one') }, { id: 'two', timestamp: 2, title: 'Two', history: talk('two') }]);
  const back = () => page.evaluate(async () => { loadSavedSession('two'); await accountRestoreDraft(); return [currentSessionId, agentHistory.length, agentInput.value]; });
  await page.evaluate(() => { loadSavedSession('one'); agentInput.value = 'about one'; accountKeepDraft(); });
  assert.deepEqual(await back(), ['one', 2, 'about one']);
  await page.evaluate(() => { resetAgent(true); agentInput.value = 'brand new'; accountKeepDraft(); });
  const [id, length, value] = await back(); assert.ok(id !== 'two'); assert.deepEqual([length, value], [0, 'brand new']);
});

test('アカウント: 控えられないほど大きければ、進む前に聞き、やめれば残る', async t => {
  const { page } = await awayScreen(t);
  await write(page, 'x'); await page.evaluate(() => { attachments = [{ kind: 'attachment', name: 'big', text: 'x'.repeat(12e6) }]; });
  let asked = ''; page.once('dialog', dialog => { asked = dialog.message(); dialog.dismiss(); });
  await page.evaluate(() => accountStart('login', 'google'));
  assert.match(asked, /too large to keep/); assert.equal(await page.evaluate(() => [agentInput.value, attachments.length, accountBusy].join()), 'x,1,false');
});

test('アカウント: サインインの画面から戻ると、開いていたタブと左右の分割と読んでいた位置を戻す', async t => {
  const { page, api } = await awayScreen(t); api.result = 'denied';
  await page.waitForFunction(() => booted);
  await page.evaluate(async () => { await handleCommand('pages'); await handleCommand('timeline'); splitEditor(); await handleCommand('about'); activateGroup(groups[0]); group.editor.scrollTo({ top: 1e6, behavior: 'instant' }); });
  const state = () => page.evaluate(() => ({ groups: groups.map(g => [g.tabs, g.active]), on: groups.indexOf(group), top: Math.round(groups[0].editor.scrollTop) }));
  const before = await state(); assert.equal(before.groups.length, 2); assert.ok(before.top > 200, String(before.top));
  // 「戻る」で ?cmd= のアドレスが読み直されても、開き直して位置を先頭へ戻さない
  api.query = '&cmd=timeline'; await go(page); await page.waitForFunction(() => booted); await page.waitForTimeout(800);
  assert.deepEqual(await state(), before);
  // 戻る前に幅が狭くなって分けられなければ、選んでいた方を前に出して1つにまとめる
  api.query = ''; await page.evaluate(() => activateGroup(groups[1])); await Promise.all([page.waitForEvent('load'), page.setViewportSize({ width: 390, height: 800 }), page.evaluate(() => { accountStart('login', 'google'); })]);
  await page.waitForFunction(() => booted); const narrow = await state();
  assert.deepEqual([narrow.groups.length, narrow.groups[0][1], before.groups.flatMap(g => g[0]).every(c => narrow.groups[0][0].includes(c))], [1, 'about', true]);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('tk.signin.tabs')), null);
  // 次に開いたときは、いつもの最初の画面
  await page.goto('http://localhost/'); await page.waitForFunction(() => booted);
  assert.deepEqual((await state()).groups, [[['welcome'], 'welcome']]);
});

const local = page => page.evaluate(() => [agentStoredSessions().map(row => row.id), localStorage.getItem('magi_memory_v1')]);
const holds = (rows, text) => JSON.stringify(rows).includes(text);

test('アカウントの切り替え: 送り切ってから入れ替え、前の人の内容を端末からも次の人からも外し、戻れば元どおりになる', async t => {
  const { page, api, ready, press, open } = await switchScreen(t);
  await open();
  assert.equal(await page.textContent('#account-title'), 'Switch account');
  // 説明は付けない（先に全部同期するので、知らせることがない）。下はサインインの画面と同じ「サインインできない場合」
  assert.equal(await page.locator('#account-options .account-lead').count(), 0);
  assert.equal(await page.locator('#account-options .account-help').count(), 1);
  assert.equal(await page.locator('#account-options .account-last-badge').count(), 0); // どの方法で入ったかの記録が無いブラウザ
  await afterLayout(page); // 動きを減らす設定では、幅が次の描画で決まる
  const box = await page.locator('#site-account').evaluate(el => ({ name: el.className, scroll: el.scrollWidth, client: el.clientWidth, width: el.offsetWidth, bottom: el.getBoundingClientRect().bottom, screen: [innerWidth, innerHeight] }));
  assert.ok(box.scroll <= box.client && box.width === 336 && box.bottom <= 740, JSON.stringify(box));
  await press('github');
  await page.waitForURL('**/?auth=1');
  await ready('bob');
  assert.deepEqual(api.logins, [{ intent: 'login', method: 'github', lang: 'en' }]);
  assert.ok(holds(api.saved.alice, 'alice only') && holds(api.saved.alice, 'alice memory'));
  assert.deepEqual(await local(page), [[], null]);
  assert.equal(await page.evaluate(() => accountDialog.open), false);
  assert.match(await page.textContent('#toast-container'), /Switched to bob/);
  await page.evaluate(() => agentStoreSessions([{ id: 'his', timestamp: 43, title: 'His', history: [{ role: 'user', content: 'bob only' }] }]));
  await page.evaluate(() => runAccountSync());
  api.next = 'alice';
  await open();
  await press('google');
  await page.waitForURL('**/?auth=2');
  await ready('alice');
  await page.waitForFunction(() => agentStoredSessions().some(row => row.id === 'hers'));
  assert.deepEqual((await local(page))[0], ['hers']);
  assert.match((await local(page))[1], /alice memory/);
  assert.ok(!holds(api.saved.bob, 'alice') && holds(api.saved.bob, 'bob only') && !holds(api.saved.alice, 'bob only'));
  assert.ok([...api.saved.alice, ...api.saved.bob].every(row => row.body !== null));
  assert.equal(api.logouts, 0);
});

test('アカウントの切り替え: 取りやめても断られても、今のアカウントと端末の内容は変わらない', async t => {
  const { page, api, ready, press, open } = await switchScreen(t);
  await open();
  api.result = 'denied';
  await press('google');
  await page.waitForURL('**/?auth=1');
  await ready('alice');
  await page.waitForFunction(() => accountDialog.open);
  assert.equal(await page.textContent('#account-title'), 'Switch account');
  assert.match(await page.textContent('#account-options .account-alert.is-error'), /canceled or refused/);
  assert.deepEqual((await local(page))[0], ['hers']);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('tk.account.switch')), null);
});

test('アカウントの切り替え: 同じアカウントで戻ったら、何も消さずに知らせる', async t => {
  const { page, api, ready, press, open } = await switchScreen(t);
  api.next = 'alice';
  await open();
  await press('github');
  await page.waitForURL('**/?auth=1');
  await ready('alice');
  await page.waitForFunction(() => /same account as before\..*GitHub first/.test(document.getElementById('toast-container').textContent));
  assert.deepEqual((await local(page))[0], ['hers']);
});

for (const kind of ['画像つきの会話', '別のタブの書きかけ']) test(`アカウントの切り替え: ${kind}があっても聞かずに進み、次の人に混ぜず、戻れば元どおりになる`, async t => {
  const { page, api, ready, press, open } = await switchScreen(t);
  if (kind === '画像つきの会話') await page.evaluate(PHOTO);
  let tab;
  if (kind === '別のタブの書きかけ') {
    await page.evaluate(() => webHistory.flush());
    tab = await page.context().newPage();
    await tab.goto('http://localhost/?tab');
    await tab.waitForFunction(() => account?.user && webHistory.loaded);
    await tab.evaluate(() => { agentInput.value = 'half-written question'; });
    await page.bringToFront();
  }
  const mine = await ids(page);
  await open();
  await press('google');
  await page.waitForURL('**/?auth=1');
  await ready('bob');
  await page.waitForFunction(() => accountSync.state().at);
  assert.deepEqual([await local(page), api.saved.bob, await page.evaluate(() => accountDialog.open)], [[[], null], [], false]);
  await tab?.waitForFunction(() => account.user.ref === 'bob' && agentInput.value === '' && !agentStoredSessions().length);
  api.next = 'alice';
  await open();
  await press('google');
  await page.waitForURL('**/?auth=2');
  await ready('alice');
  await page.evaluate(() => runAccountSync());
  assert.deepEqual(await ids(page), mine);
  assert.ok(holds(await local(page), 'alice memory') && !holds(api.saved.bob, 'alice'));
});

test('アカウントの切り替え: 同期できなければ進まず、理由を出す。つながれば、そのまま進める', async t => {
  const { page, api, ready, press, open } = await switchScreen(t);
  api.offline = true;
  await open();
  await press('google');
  await page.waitForFunction(() => !accountBusy);
  assert.match(await page.textContent('#account-options .account-alert.is-error'), /Could not sync/);
  assert.deepEqual([api.logins.length, (await local(page))[0], await page.evaluate(() => sessionStorage.getItem('tk.account.switch'))], [0, ['hers'], null]);
  api.offline = false;
  await press('google');
  await page.waitForURL('**/?auth=1');
  await ready('bob');
  assert.deepEqual(await local(page), [[], null]);
  assert.ok(holds(api.saved.alice, 'alice only') && !holds(api.saved.bob, 'alice'));
});

test('アカウントの切り替え: 認証の画面にいる間に別のタブで会話が増えたら、消さずに聞く。開いたままの別のタブも、次の人に混ぜない', async t => {
  const { page, api, press, open } = await switchScreen(t);
  await page.evaluate(() => webHistory.flush());
  const tab = await page.context().newPage();
  await tab.goto('http://localhost/?tab');
  await tab.waitForFunction(() => account?.user && webHistory.loaded && accountSyncing());
  let resume;
  const gate = new Promise(done => { resume = done; });
  await page.context().route('http://localhost/?auth=1', async route => { await gate; return route.fallback(); });
  await open();
  const started = page.waitForRequest('http://localhost/?auth=1');
  await press('google');
  await started;
  await tab.evaluate(async () => { await agentStoreSessions([...agentStoredSessions(), { id: 'late', timestamp: 44, title: 'Late', history: [{ role: 'user', content: 'alice late' }] }]); });
  resume();
  await page.waitForURL('**/?auth=1');
  await page.waitForFunction(() => account?.user?.ref === 'bob' && accountOtherOwner);
  assert.ok((await local(page))[0].includes('late'));
  await tab.evaluate(() => refreshAccount());
  await tab.evaluate(() => runAccountSync());
  await press('switch-clear');
  await page.waitForFunction(() => accountSyncing() && accountSync.state().at);
  await tab.waitForFunction(() => account.user.ref === 'bob' && !agentStoredSessions().length);
  await tab.evaluate(() => runAccountSync());
  assert.ok(!holds(api.saved.bob, 'alice'));
});

test('アカウントの切り替え: 今のサインインに使った方法だけに「現在使用」と付け、替えたら付け替え、取りやめたら変えない', async t => {
  const { page, api, ready, press, open } = await switchScreen(t); api.methods = ['google', 'github', 'passkey'];
  const badges = () => page.locator('#account-options .account-last-badge').evaluateAll(all => all.map(el => [el.closest('button').dataset.value, el.textContent]));
  const shown = async () => { await page.evaluate(() => { if (accountDialog.open) accountDialog.close(); }); await open(); return badges(); };
  await page.evaluate(() => localStorage.setItem('tk.account.last_method', 'google')); await page.reload(); await ready('alice');
  assert.deepEqual(await shown(), [['google', 'Current']]);
  await press('github'); await page.waitForURL('**/?auth=1'); await ready('bob');
  assert.deepEqual(await shown(), [['github', 'Current']]);
  // 「現在使用」の付いたボタンも、そのまま押せる（同じ方法の別のアカウントへ替える人）。取りやめたら、今の方法のまま
  api.result = 'denied'; await press('github'); await page.waitForURL('**/?auth=2'); await ready('bob'); await page.waitForFunction(() => accountDialog.open);
  assert.deepEqual(await badges(), [['github', 'Current']]); assert.equal(api.logins.length, 2);
  // メールアドレスで入った人。いちばん長いボタンでも、狭い画面で文と重ならず1行に収まる
  await page.evaluate(() => { localStorage.setItem('tk.account.last_method', 'passkey'); });
  for (const [lang, word] of [['en', 'Current'], ['ja', '現在使用']]) {
    await page.evaluate(lang => setLanguage(lang), lang); assert.deepEqual(await shown(), [['email', word]]); await afterLayout(page);
    const at = await page.locator('#account-options [data-value="email"]').evaluate(el => { const range = document.createRange(); range.selectNodeContents(el.querySelector('.setting-name').firstChild); const lines = [...range.getClientRects()], badge = el.querySelector('.account-last-badge').getBoundingClientRect(), box = el.getBoundingClientRect(); return { tops: new Set(lines.map(line => Math.round(line.top))).size, gap: badge.left - Math.max(...lines.map(line => line.right)), inside: badge.right <= box.right && badge.top >= box.top }; });
    assert.ok(at.tops === 1 && at.gap >= 0 && at.inside, lang + JSON.stringify(at));
  }
  // 端末の記録と違えば、サーバーの記録に合わせる（サインインから戻ったところで通信が切れると、端末には前の方法が残る）
  api.by = 'google'; await page.reload(); await ready('bob'); assert.deepEqual(await shown(), [['google', '現在使用']]); api.by = null;
  // このアカウントにつながっていない方法の記録には付けない
  api.methods = ['google']; await page.reload(); await ready('bob');
  assert.deepEqual(await shown(), []);
});

// 切り替えの控えに、確かめた中身の印が入らない（待つ間に中身が変わったときと同じく、前の人の内容が端末に残る）
const LEFT = () => { const set = Storage.prototype.setItem; Storage.prototype.setItem = function (key, value) { return set.call(this, key, key === 'tk.account.switch' ? JSON.stringify({ ...JSON.parse(value), mark: '' }) : value); }; };
test('アカウントの切り替え: 同期を止めたまま使った人の会話を、前の持ち主が戻っても確かめずに送らない', async t => {
  const { page, api, press, open } = await switchScreen(t);
  await page.addInitScript(LEFT); // 前の人の内容が残った
  await page.reload();
  await page.waitForFunction(() => account?.user && accountSyncing() && webHistory.loaded);
  const away = async (next, n) => {
    api.next = next;
    await open();
    await press('google');
    await page.waitForURL('**/?auth=' + n);
  };
  await page.evaluate(() => agentStoreSessions([...agentStoredSessions(), { id: 'photo', timestamp: 43, title: 'Photo', history: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' } }] }] }]));
  await away('bob', 1);
  await page.waitForFunction(() => account?.user?.ref === 'bob' && accountOtherOwner && accountDialog.open);
  await press('switch-off');
  // 何も変えずに戻れば、聞かずに続きから同期する
  await away('alice', 2);
  await page.waitForFunction(() => account?.user?.ref === 'alice' && accountSyncing());
  assert.equal(await page.evaluate(() => accountOtherOwner), false);
  await away('bob', 3);
  await page.waitForFunction(() => account?.user?.ref === 'bob' && accountOtherOwner && accountDialog.open);
  await press('switch-off');
  await page.evaluate(() => agentStoreSessions([...agentStoredSessions(), { id: 'his', timestamp: 44, title: 'His', history: [{ role: 'user', content: 'bob only' }] }]));
  await away('alice', 4);
  await page.waitForFunction(() => account?.user?.ref === 'alice' && accountOtherOwner && accountDialog.open);
  await page.reload();
  await page.waitForFunction(() => account?.user?.ref === 'alice' && accountOtherOwner);
  assert.ok(!holds(api.saved.alice, 'bob only') && !holds(api.saved.bob, 'alice'));
});

test('アカウントの切り替え: 印を残せない端末でも、間に使った人の会話を、戻った持ち主へ確かめずに送らない', async t => {
  const { page, api, press, open } = await switchScreen(t);
  await page.addInitScript(LEFT); // 前の人の内容が残った
  await page.reload();
  await page.waitForFunction(() => account?.user && accountSyncing() && webHistory.loaded);
  await page.addInitScript(() => { const set = Storage.prototype.setItem; Storage.prototype.setItem = function (key, value) { if (key === 'tk.account.left') throw new DOMException('full', 'QuotaExceededError'); return set.call(this, key, value); }; });
  for (const [i, next] of ['bob', 'alice'].entries()) {
    api.next = next;
    await open();
    await press('google');
    await page.waitForURL('**/?auth=' + (i + 1));
    await page.waitForFunction(ref => account?.user?.ref === ref && accountOtherOwner && accountDialog.open, next);
    if (next !== 'bob') break;
    await press('switch-off');
    await page.evaluate(() => agentStoreSessions([...agentStoredSessions(), { id: 'his', timestamp: 44, title: 'His', history: [{ role: 'user', content: 'bob only' }] }]));
  }
  assert.ok(!holds(api.saved.alice, 'bob only') && !holds(api.saved.bob, 'alice'));
});

test('アカウントの切り替え: 会話が無く細かな設定だけが残っていても、次の人に混ぜない', async t => {
  const { page, api, ready, press, open } = await switchScreen(t);
  await page.waitForFunction(() => accountSync.state().at);
  await page.addInitScript(LEFT);
  await page.evaluate(LEFT);
  await page.evaluate(async () => { await agentStoreSessions([]); accountSync.deleted('hers'); localStorage.removeItem('magi_memory_v1'); localStorage.setItem('magi_mode_enabled', '1'); localStorage.setItem('magi_debate_open', '1'); });
  await open();
  await press('google');
  await page.waitForURL('**/?auth=1');
  await ready('bob');
  await page.waitForFunction(() => accountSync.state().at);
  assert.deepEqual(await page.evaluate(() => [localStorage.getItem('magi_mode_enabled'), localStorage.getItem('magi_debate_open')]), [null, null]);
  assert.deepEqual(api.saved.bob, []);
});

for (const [name, url] of [['トップページ', 'http://localhost/?tab'], ['MAGI アプリ', 'http://localhost/magi-app/www/']]) test(`アカウントの切り替え: 見えたままの別のタブ（${name}）も次の人に替わり、途中で開いた別のタブは切り替えの控えを消さない`, async t => {
  const { page, api, ready, press, open } = await switchScreen(t);
  await page.context().route('http://localhost/magi-app/www/**', route => {
    const file = new URL(route.request().url()).pathname.split('/').at(-1) || 'index.html';
    if (!['index.html', 'app.js', 'account.js', 'app-theme.js', 'share-image.js', 'web-history.js'].includes(file)) return route.abort();
    return route.fulfill({ path: fileURLToPath(new URL('../../magi-app/www/' + file, import.meta.url)) });
  });
  let resume;
  const gate = new Promise(done => { resume = done; });
  await page.context().route('http://localhost/?auth=1', async route => { await gate; return route.fallback(); });
  await page.evaluate(() => webHistory.flush());
  await open();
  await press('google');
  while (!api.logins.length) await page.waitForTimeout(50); // 切り替えの控えが残ってから、別のタブを開く
  const tab = await page.context().newPage();
  // 古いタブへの期限切れの戻りが、切り替え中のタブの開始時刻や方法を消してはいけない。
  await tab.goto(url + '#account=expired');
  await tab.waitForFunction(() => account?.user?.ref === 'alice' && webHistory.loaded && accountSyncing() && accountSync.state().at);
  assert.deepEqual(await tab.evaluate(() => ['start', 'pending_method', 'switch'].map(k => localStorage.getItem('tk.account.' + k))), [null, null, null]);
  resume();
  await page.waitForURL('**/?auth=1');
  await ready('bob');
  assert.deepEqual(await local(page), [[], null]);
  assert.equal(await page.evaluate(() => localStorage.getItem('tk.account.last_method')), 'google');
  await tab.waitForFunction(() => account?.user?.ref === 'bob' && accountSyncing() && !agentStoredSessions().length);
});

test('アカウントの切り替え: 待つ間に閉じたら進まない。保存先がいっぱいでも進める', async t => {
  const { page, api, ready, press, open } = await switchScreen(t);
  await open();
  let release;
  api.gate = new Promise(done => { release = done; });
  await press('google');
  await page.evaluate(() => { accountDialog.close(); openAccount(); });
  release();
  await page.waitForFunction(() => !accountBusy);
  await page.waitForTimeout(300);
  assert.equal(new URL(page.url()).search, '');
  assert.equal(await page.evaluate(() => sessionStorage.getItem('tk.account.switch')), null);
  assert.equal(api.logins.length, 0);
  await page.evaluate(() => { accountDialog.close(); const set = Storage.prototype.setItem; Storage.prototype.setItem = function (key, value) { if (key === 'tk.account.switch') throw new DOMException('full', 'QuotaExceededError'); return set.call(this, key, value); }; });
  await open();
  await press('google');
  await page.waitForURL('**/?auth=1');
  await page.waitForFunction(() => account?.user?.ref === 'bob' && accountOtherOwner && accountDialog.open);
  assert.deepEqual(api.saved.bob, []);
});

const openManage = async page => {
  await page.evaluate(() => typeof openAccount === 'function' ? openAccount() : showAccountPanel());
  await page.click(':is(#agent-account-panel, #account-options) [data-value=manage]');
  await page.waitForURL(u => u.pathname === '/account/');
  await page.waitForSelector('#account-options [data-value=logout]');
};
for (const [name, path] of [['トップ', '/'], ['Web版MAGI', '/magi-app/www/']]) test(`管理画面から${name}に戻ると同じ人にだけ書きかけと添付を一度戻す`, async t => {
  const url = 'http://localhost' + path;
  const { page, api } = await awayScreen(t, { url, user: 'alice' });
  await serveAccount(page);
  const visit = async ref => {
    await write(page, 'for alice');
    await openManage(page);
    assert.equal(await page.getAttribute('#acc-home', 'href'), path);
    api.ref = ref;
    await page.click('#acc-home');
    await page.waitForURL(url);
    await page.waitForFunction(ref => account?.user?.ref === ref && webHistory.loaded && !sessionStorage.getItem('tk.signin.kept'), ref);
  };
  await visit('alice');
  await page.waitForFunction(() => agentInput.value === 'for alice');
  assert.deepEqual(await drafted(page), ['for alice', ['memo.txt', 'data:image/jpeg;base64,BBBB'], null]);
  await page.reload();
  await page.waitForFunction(() => account?.user?.ref === 'alice' && webHistory.loaded);
  assert.deepEqual(await drafted(page), ['', [], null]);
  await visit('bob');
  assert.deepEqual(await drafted(page), ['', [], null]);
});

test('管理画面からトップに戻ると開いていたタブを戻し、控えられない書きかけは進む前に聞く', async t => {
  const { page } = await awayScreen(t, { user: 'alice' });
  await serveAccount(page);
  await page.waitForFunction(() => booted);
  await page.evaluate(async () => { await handleCommand('pages'); await handleCommand('timeline'); });
  const tabs = () => page.evaluate(() => groups.map(g => [g.tabs, g.active])), before = await tabs();
  await openManage(page);
  await page.click('#acc-home');
  await page.waitForFunction(() => typeof booted !== 'undefined' && booted);
  assert.deepEqual(await tabs(), before);
  // やめれば、書きかけも画面もそのまま
  await page.evaluate(() => { agentInput.value = 'x'.repeat(6e6); openAccount(); });
  const asked = page.waitForEvent('dialog').then(d => d.dismiss());
  await page.click('#account-options [data-value=manage]'); await asked;
  assert.deepEqual([await page.evaluate(() => agentInput.value.length), new URL(page.url()).pathname], [6e6, '/']);
});

test('管理画面からMAGIの本人確認を途中でやめ、トップから開き直すと戻り先はトップになる', async t => {
  const { page } = await awayScreen(t, { url: 'http://localhost/magi-app/www/', user: 'alice' });
  await serveAccount(page);
  await page.route('**/user/api/login', r => r.fulfill({ json: { url: 'http://localhost/?left' } }));
  await page.route('**/user/api/passkey', r => r.fulfill({ json: { passkey: false, passkeys: [], emails: {}, adds: true, adding: 'confirm' } }));
  await openManage(page);
  assert.equal(await page.getAttribute('#acc-home', 'href'), '/magi-app/www/');
  await page.click('[data-value=link-passkey]');
  await page.waitForURL('http://localhost/?left');
  await page.waitForFunction(() => account?.user && webHistory.loaded);
  await openManage(page);
  assert.equal(await page.getAttribute('#acc-home', 'href'), '/');
});

for (const others of [false, true]) test(`管理画面からサインアウトすると、控えた書きかけをトップに戻さない（${others ? '別の人の会話が残る端末' : '本人だけの端末'}）`, async t => {
  const { page, api } = await awayScreen(t, { user: 'alice' });
  if (others) await page.evaluate(() => localStorage.setItem('magi_sync_v1', JSON.stringify({ ...accountSync.state(), owner: 'bob', on: false })));
  await serveAccount(page);
  await page.route('**/user/api/logout', r => { api.ref = null; return r.fulfill({ json: { ok: true } }); });
  await write(page, 'for alice');
  await openManage(page);
  await page.click('[data-value=logout]');
  await page.waitForURL('http://localhost/');
  await page.waitForFunction(() => account && !account.user && webHistory.loaded && !sessionStorage.getItem('tk.signin.kept'));
  await page.waitForTimeout(300);
  assert.deepEqual(await drafted(page), ['', [], null]);
});

test('管理画面からの方法の追加は、再サインインの予告を見出しの下に1回だけ出す', async t => {
  const page = await start(t, 320, 700, '', 'ja-JP');
  await serveAccount(page);
  let adding = 'confirm', methods = ['google'], bare = false;
  const all = ['google', 'github', 'line', 'passkey'];
  await page.route('**/user/api/**', r => r.fulfill({ json: r.request().url().endsWith('/session') ? { enabled: true, methods: all, csrf: 'token', user: { ref: 'alice', name: 'alice', methods } }
    : { passkey: !bare && methods.includes('passkey'), password: true, gate: bare ? 'none' : 'shut', passkeys: !bare && methods.includes('passkey') ? [{ id: 'k1', name: '鍵' }] : [], emails: {}, adds: true, adding } }));
  const note = '追加するときは、先にいまの方法で再サインインします。';
  for (const [need, own, count, key] of [['confirm', ['google'], 1], ['open', ['google'], 0], ['code', ['google'], 0], ['confirm', all, 0], ['confirm', ['passkey'], 1, 'none']]) {
    adding = need; methods = own; bare = !!key;
    await page.goto('http://localhost/account/');
    await page.waitForFunction(() => document.querySelectorAll('.account-item').length > 5 && !document.body.textContent.includes('確認しています'));
    assert.equal((await page.innerText('main')).split(note).length - 1, count, need + own);
    if (count) {
      assert.equal(await page.locator('.account-section-note').evaluate(p => p.previousElementSibling.textContent + p.nextElementSibling.className), 'サインインの方法account-card');
      assert.match(await page.innerText('[data-value=link-github]'), /^GitHub\s+未接続$/);
      if (key) assert.match(await page.innerText('[data-value=passkey]'), /^新しいパスキーを作成\s+未登録・作るとパスワードはオフになります。$/);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
  }
});

test('サインイン3か所で順序・規約・前回使用・パスワード停止時の連絡先をそろえる', async t => {
  const page = await start(t, 390, 844);
  await serveMagi(page);
  await serveAccount(page);
  const methods = ['google', 'github', 'line', 'passkey'];
  await page.route('**/user/api/session', r => r.fulfill({ json: { enabled: true, methods, user: null } }));
  for (const lang of ['en', 'ja']) {
    for (const path of ['/', '/account/', '/magi-app/www/']) {
      await page.evaluate(lang => {
        localStorage.setItem('tk.language', lang);
        localStorage.setItem('tk.account.last_method', 'passkey');
        sessionStorage.setItem('tk.account.start', String(Date.now()));
      }, lang);
      await page.goto('about:blank'); // 同じページ内のハッシュ移動では初期化されない
      await page.goto('http://localhost' + path + '#account=password-off');
      const app = path === '/magi-app/www/';
      const panel = page.locator(app ? '#agent-account-panel' : '#account-options');
      await panel.locator('.account-alert a').waitFor();
      if (app) await page.evaluate(lang => { document.documentElement.lang = lang; renderAccount(); }, lang);
      if (path === '/') await page.evaluate(lang => { setLanguage(lang); renderAccount(true); }, lang);
      assert.equal(await panel.locator('.account-alert a').evaluate(a => a.pathname), '/contact/');
      assert.deepEqual(await panel.locator('button[data-value], .account-divider, .account-help').evaluateAll(nodes =>
        nodes.map(n => n.dataset.value || n.className)), ['google', 'github', 'line', 'account-divider', 'email', 'email-signup', 'account-help']);
      assert.deepEqual(await panel.locator('.account-last-badge').evaluateAll(nodes => nodes.map(n => [n.closest('button').dataset.value, n.textContent])),
        [['email', lang === 'ja' ? '前回使用' : 'Last used']]);
      assert.deepEqual(await panel.locator('.account-small a').evaluateAll(nodes => nodes.map(a => a.pathname)),
        lang === 'ja' ? ['/terms/', '/privacy/'] : ['/terms/en/', '/privacy/en/']);
    }
  }
});

// MAGI の通信を合成する。push でイベントを送り、finish で回答を終える。
async function startMagi(t) {
  const page = await start(t, 1440, 900);
  await page.context().route('https://workers.tk.st/magi2/models*', r => r.fulfill({
    headers: { 'Access-Control-Allow-Origin': '*' },
    json: { features: { privacy_contract: 1, personalization: true, temporary_chat: true, temporary_personalization: true } },
  }));
  await page.addInitScript(() => {
    sessionStorage.setItem('magi_transport', 'sse');
    const original = window.fetch;
    window.fetch = function (url, options) {
      if (!String(url).endsWith('/magi2/chat')) return original.apply(this, arguments);
      window.magiRequests = (window.magiRequests || 0) + 1;
      let out;
      const body = new ReadableStream({ start(c) { out = c; } });
      options.signal?.addEventListener('abort', () => { try { out.error(new DOMException('aborted', 'AbortError')); } catch {} });
      const push = (event, data) => out.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      push('classification', { version: 1, intent: 'consult', mode: 'fact', fresh: 'no', votable: 'no', site_pages: 'no',
        magi_candidate: false, reply_language: { version: 1, code: 'en', source: 'ui' } });
      window.magiFinish = () => { push('integrated', { delta: 'Answer' }); push('done', {}); out.close(); };
      return Promise.resolve(new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }));
    };
  });
  await page.reload();
  await page.waitForFunction(() => booted);
  return page;
}
async function askMagi(page, text) {
  await page.fill('#agent-input', text);
  await page.press('#agent-input', 'Enter');
  await page.waitForFunction(() => window.magiFinish && agentCtrl?.sent);
}
async function finishMagi(page) {
  await page.evaluate(() => magiFinish());
  await page.waitForFunction(() => !agentBusy);
}

test('MAGI の回答が終わっても、ほかの場所で打っている文字を奪わない', async t => {
  const page = await startMagi(t);
  await askMagi(page, 'First');
  await page.click('#cmd-input');
  await page.keyboard.type('abo');
  await finishMagi(page);
  await page.keyboard.type('ut');
  assert.equal(await page.inputValue('#cmd-input'), 'about');
  assert.equal(await page.inputValue('#agent-input'), '');
  await page.fill('#cmd-input', '');

  await askMagi(page, 'Second');
  await page.keyboard.press('Control+Shift+P');
  await page.keyboard.type('abo');
  await finishMagi(page);
  await page.keyboard.type('ut');
  assert.equal(await page.inputValue('#cmd-palette-input'), '>about');
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => magiRequests), 2);

  // MAGI で待っていたときは、今までどおり続けて打てる
  await askMagi(page, 'Third');
  await page.evaluate(() => document.activeElement.blur());
  await finishMagi(page);
  assert.ok(await page.locator('#agent-input').evaluate(el => document.activeElement === el));
});

test('ターミナルの再読み込みで MAGI の書きかけと回答待ちの質問を残す', async t => {
  const page = await startMagi(t);
  const reload = async () => {
    await page.click('#btn-reload');
    await page.waitForFunction(() => reloading);
    await page.waitForFunction(() => !reloading);
  };
  await page.fill('#agent-input', 'Draft');
  await reload();
  assert.equal(await page.inputValue('#agent-input'), 'Draft');

  await askMagi(page, 'Question');
  await page.fill('#agent-input', 'Draft');
  await reload();
  assert.equal(await page.inputValue('#agent-input'), 'Question\n\nDraft');
  assert.deepEqual(await page.evaluate(() => [agentBusy, agentHistory.length, loadSavedSessions().length]), [false, 0, 0]);

  // 回答が済んだ会話の質問は、保存した会話にあるので戻さない
  await askMagi(page, 'Done');
  await finishMagi(page);
  await reload();
  assert.equal(await page.inputValue('#agent-input'), '');
  assert.equal(await page.evaluate(() => loadSavedSessions().length), 1);
});

test('パレットで表示を切り替えたあと、開く前の場所で続けて打てる', async t => {
  const page = await start(t, 1440, 900);
  const run = async (from, label) => {
    await page.focus(from);
    await page.keyboard.press('Control+Shift+P');
    await page.keyboard.type(label);
    await page.keyboard.press('Enter');
    return page.evaluate(() => '#' + document.activeElement.id);
  };
  for (const from of ['#cmd-input', '#agent-input']) {
    for (const label of ['Toggle Light/Dark', 'Toggle Primary Side Bar', 'Toggle Primary Side Bar']) assert.equal(await run(from, label), from);
  }
  // 元の場所ごと隠れる操作では、開き直すボタンに移る
  assert.equal(await run('#agent-input', 'Toggle MAGI'), '#btn-toggle-agent');
  assert.equal(await run('#cmd-input', 'Toggle Panel'), '#btn-toggle-panel');
  // 行き先のある操作はそのまま
  assert.equal(await run('#output-area', 'Toggle MAGI'), '#agent-input');
});

test('会話の共有でコピーに失敗したら知らせる', async t => {
  const page = await startMagi(t);
  await askMagi(page, 'Question');
  await finishMagi(page);
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'canShare', { value: () => false });
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('denied')) } });
  });
  await page.click('#btn-more-agent');
  await page.click('#btn-share-agent');
  await page.waitForFunction(() => document.querySelector('.agent-toast')?.textContent === 'Could not copy.');
});
