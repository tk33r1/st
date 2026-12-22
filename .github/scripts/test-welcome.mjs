// node --test .github/scripts/test-welcome.mjs
// ローカルのトップページだけを読み、計測・外部サイト・MAGI の通信を止めて検査する。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const file = fileURLToPath(new URL('../../index.html', import.meta.url));
// 動きを減らす設定でもトランジションの最終値が反映されるのは次の描画時。
const afterLayout = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
async function start(t, width, height, query = '') {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width, height }, reducedMotion: 'reduce', colorScheme: 'light',
    isMobile: width < 768, hasTouch: width < 768,
  });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  const url = 'http://localhost/' + query;
  await page.context().route('**/*', r => r.request().url() === url
    ? r.fulfill({ path: file, contentType: 'text/html; charset=utf-8' }) : r.abort());
  await page.goto(url);
  await page.waitForSelector('.gs-file', { state: 'attached' });
  return page;
}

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

test('スマホは日本語でも4ファイルとパレットをタップできる', async t => {
  const page = await start(t, 390, 844, '?cmd=japanese');
  await page.waitForSelector('html[lang="ja"] .gs-file');
  await page.tap('[data-act="settings"]');
  for (const [width, height] of [[390, 844], [360, 740], [320, 640]]) {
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
    const r = document.getElementById(id).getBoundingClientRect(), min = innerWidth < 768 ? document.getElementById('activitybar').getBoundingClientRect().right : 0;
    return r.width > 0 && r.height > 0 && r.left < innerWidth - 1 && r.right > min + 1;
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
  for (const width of [320, 360, 389, 390, 767, 768, 820, 906, 1024, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    await afterLayout(page);
    const boxes = await page.evaluate(() => ['#window-btns', '#title-palette', '#layout-toggles', '#btn-reload']
      .map(s => document.querySelector(s).getBoundingClientRect()).filter(r => r.width).map(r => [r.left, r.right]));
    boxes.forEach(([left, right], i) => assert.ok(left >= (i ? boxes[i - 1][1] : 0) && right <= width, width + ' ' + JSON.stringify(boxes)));
    assert.equal((await page.locator('#titlebar').boundingBox()).height, width < 768 ? 38 : 42, String(width));
  }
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
