// node --test .github/scripts/test-rampage.mjs
// ローカルの単一HTMLを検査。計測・APIを含め、ページの外部通信は遮断する。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const html = fileURLToPath(new URL('../../index.html', import.meta.url));
const url = 'http://localhost/?cmd=rampage';

async function start(t, options = {}) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 }, ...options });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', r => r.request().url() === url
    ? r.fulfill({ path: html, contentType: 'text/html; charset=utf-8' }) : r.abort());
  await page.goto(url);
  await page.locator('#rampage-panel').waitFor();
  const arm = async key => {
    const input = page.locator('#cmd-input');
    await input.fill('rampage ' + key);
    await input.press('Enter');
    await page.locator('[data-weapon="' + key + '"][aria-pressed=true]').waitFor({ state: 'attached' });
  };
  const hp = () => page.locator('.rampage-hpbar i').evaluate(el => parseFloat(el.style.width));
  const stop = async () => {
    await page.keyboard.press('Escape');
    await page.locator('#rampage-panel').waitFor({ state: 'detached' });
    assert.equal(await page.locator('#rampage-fx,#rampage-canvas,.rampage-hpbar,.meltdown-element,.rebuilding-element,body.rampage-active').count(), 0);
    assert.deepEqual(errors, []);
  };
  return { page, arm, hp, stop };
}

// 指定位置の小領域が透明かどうか。ランダムな亀裂の個々の形には依存しない。
async function marked(page, x, y) {
  return page.locator('#rampage-panel').evaluate(async (el, [x, y]) => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const dx = el.width / innerWidth, dy = el.height / innerHeight;
    return el.getContext('2d').getImageData((x - 12) * dx, (y - 12) * dy, 24 * dx, 24 * dy)
      .data.some((v, i) => i % 4 === 3 && v > 0);
  }, [x, y]);
}

test('ハンマーの局所破壊、無傷の場所と損傷箇所での修復、停戦', async t => {
  const { page, arm, hp, stop } = await start(t);
  await page.locator('#act-arsenal').click();
  const slider = page.locator('#rampage-volume');
  assert.equal(await slider.inputValue(), '0');
  await slider.press('ArrowRight');
  assert.equal(await slider.inputValue(), '5');
  await page.locator('[data-weapon=hammer]').click();
  assert.equal(await page.locator('.rampage-hpbar').count(), 0);
  await page.mouse.click(490, 265);
  await page.waitForTimeout(330);
  await page.mouse.click(880, 320);
  assert.equal(await hp(), 70);
  assert.ok(await marked(page, 490, 265));
  await arm('repair');
  await page.mouse.click(690, 445);
  assert.equal(await hp(), 70);
  await page.mouse.move(490, 265);
  await page.mouse.down();
  await page.waitForFunction(() => document.querySelector('.rampage-hpbar i')?.style.width === '85%');
  await page.mouse.up();
  assert.equal(await marked(page, 490, 265), false);
  assert.ok(await marked(page, 880, 320));
  await stop();
});

test('崩壊後の跡地から復旧でき、停戦時に飛散処理も解放する', async t => {
  const { page, arm, stop } = await start(t);
  await arm('hammer');
  await page.mouse.move(720, 260);
  await page.mouse.down();
  await page.locator('#editor.meltdown-element').waitFor({ state: 'attached' });
  await page.mouse.up();
  await arm('repair');
  await page.mouse.move(840, 375);
  await page.mouse.down();
  await page.locator('#editor.rebuilding-element').waitFor({ state: 'attached' });
  await page.mouse.up();
  await stop();
});

test('停戦時はその回の崩壊だけをPROBLEMSから除く', async t => {
  const { page, arm, stop } = await start(t);
  const badge = page.locator('#panel-problems-badge');
  const ip = page.locator('#cmd-input');
  await ip.fill('unknown-rampage-test');
  await ip.press('Enter');
  assert.equal(await badge.textContent(), '1');
  for (let round = 0; round < 2; round++) {
    await arm('hammer');
    for (let i = 0; i < 7; i++) {
      await page.mouse.click(650, 275);
      await page.waitForTimeout(300);
    }
    assert.equal(await badge.textContent(), '2');
    await stop();
    assert.equal(await badge.textContent(), '1');
  }
});

test('表面の擦り傷の近くを初めて叩いても液晶は断線しない', async t => {
  const { page, arm, stop } = await start(t);
  await arm('coin');
  await page.mouse.move(590, 380);
  await page.mouse.down();
  await page.mouse.move(604, 380);
  await page.mouse.up();
  await arm('hammer');
  const disconnected = () => page.locator('#rampage-panel').evaluate(async el => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const g = el.getContext('2d');
    // 着弾点から上下どちらかの端まで続く断線を調べる。
    return [0, el.height - 1].some(y => g.getImageData(625, y, 90, 1).data.some(v => v));
  });
  await page.mouse.click(670, 380);
  assert.equal(await disconnected(), false);
  await page.waitForTimeout(310);
  await page.mouse.click(670, 380);
  assert.equal(await disconnected(), true);
  await stop();
});

test('火炎の外周とグレネードの爆心を修復するとHPと表面の傷跡が一緒に戻る', async t => {
  const { page, arm, hp, stop } = await start(t);
  const painted = () => page.locator('#rampage-canvas').evaluate(async el => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return el.getContext('2d').getImageData(0, 0, el.width, el.height).data.some(v => v);
  });
  for (const key of ['flame', 'grenade']) {
    await arm(key);
    await page.mouse.move(680, 302);
    await page.mouse.down();
    if (key === 'flame') await page.waitForTimeout(640);
    await page.mouse.up();
    if (key === 'grenade') await page.waitForTimeout(1350);
    assert.ok(await painted());
    assert.ok(await hp() < 100);
    await arm('repair');
    await page.mouse.move(key === 'flame' ? 725 : 680, 302);
    await page.mouse.down();
    await page.waitForFunction(() => document.querySelector('.rampage-hpbar i')?.style.width === '100%');
    await page.mouse.up();
    assert.equal(await painted(), false);
    assert.equal(await marked(page, 680, 302), false);
  }
  await stop();
});

test('モバイルの右端への爆風と散弾が画面外のMAGIを壊さない', async t => {
  const { page, arm, stop } = await start(t, {
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce',
  });
  await arm('grenade');
  await page.touchscreen.tap(350, 295);
  await page.waitForTimeout(1350);
  await arm('sg');
  await page.touchscreen.tap(380, 295);
  await page.waitForTimeout(200);
  assert.equal(await page.locator('.rampage-hpbar').count(), 1);
  await stop();
});

test('タブレットで MAGI に重なったエディターとターミナルは被弾しない', async t => {
  const { page, arm, stop } = await start(t, { viewport: { width: 820, height: 800 }, reducedMotion: 'reduce' });
  await arm('hammer');
  // ポインターで開くとアクティビティバーにも着弾するので、キーで開く。
  await page.locator('[data-act="agent"]').press('Enter');
  await page.locator('#agentdock.open').waitFor();
  for (const [width, behind] of [[820, '#editor'], [1024, '#panel']]) {
    await page.setViewportSize({ width, height: 800 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const dock = await page.locator('#agentdock').boundingBox();
    const area = await page.locator(behind).boundingBox();
    const x = width - 115, y = area.y + area.height / 2;
    assert.ok(await page.evaluate(([x, y]) => !!document.elementFromPoint(x, y).closest('#agentdock'), [x, y]));
    await page.mouse.click(x, y);
    const bars = page.locator('.rampage-hpbar');
    assert.equal(await bars.count(), 1);
    const bar = await bars.boundingBox();
    assert.ok(bar.x >= dock.x && bar.x + bar.width <= dock.x + dock.width, behind);
    assert.equal(await bars.locator('i').evaluate(el => el.style.width), width === 820 ? '85%' : '70%');
    await page.waitForTimeout(300); // ハンマーの次の一撃まで待つ
  }
  await stop();
});

test('タッチ操作、縦横回転と動きを減らす設定', async t => {
  const { page, stop } = await start(t, {
    viewport: { width: 844, height: 390 }, isMobile: true, hasTouch: true,
    deviceScaleFactor: 3, reducedMotion: 'reduce',
  });
  await page.touchscreen.tap(662, 204);
  assert.ok(await marked(page, 662, 204));
  assert.equal(await page.locator('body[class*="rampage-shake"]').count(), 0);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await marked(page, 306, 441));
  await page.setViewportSize({ width: 844, height: 390 });
  assert.ok(await marked(page, 662, 204));
  await stop();
});

test('Arsenalは毎秒の更新でボタンを作り直さず、フォーカスを保つ', async t => {
  const { page, stop } = await start(t);
  await page.locator('#act-arsenal').click();
  const active = () => page.evaluate(() => document.activeElement?.dataset.weapon ?? null);
  const reserve = page.locator('[data-weapon=shock] .arsenal-tag');
  const before = await reserve.textContent();
  assert.match(before, /^\d+s$/);
  const grenade = await page.locator('[data-weapon=grenade]').elementHandle();
  await grenade.focus();
  await page.waitForFunction(text => document.querySelector('[data-weapon=shock] .arsenal-tag').textContent !== text, before);
  assert.equal(await grenade.evaluate(el => el.isConnected), true);
  assert.equal(await active(), 'grenade');
  await page.keyboard.press('Enter');
  await page.locator('[data-weapon=grenade][aria-pressed=true]').waitFor();
  assert.equal(await active(), 'grenade');
  // 言語の切り替えは、次の毎秒の更新で同じボタンのまま一覧に反映される。
  await page.evaluate(() => setLanguage('ja'));
  await page.locator('[data-weapon=grenade]', { hasText: 'グレネードランチャー' }).waitFor();
  assert.equal(await grenade.evaluate(el => el.isConnected), true);
  await stop();
});
