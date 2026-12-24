// node --test .github/scripts/test-meltdown.mjs
// 単一HTMLをローカルで検証し、計測やAPIへの通信は遮断する。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const html = fileURLToPath(new URL('../../index.html', import.meta.url));

async function start(t, { cmd = 'rebuild', beforeCommand, ...options } = {}) {
  const url = 'http://localhost/?cmd=' + cmd;
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, locale: 'en-US', ...options });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route('**/*', r => r.request().url() === url
    ? r.fulfill({ path: html, contentType: 'text/html; charset=utf-8' }) : r.abort());
  await page.clock.install();
  await page.goto(url);
  if (beforeCommand) {
    await page.waitForFunction(() => booted);
    await beforeCommand(page);
  }
  await page.waitForFunction(cmd => inputHistory.includes(cmd), cmd);
  const input = page.locator('#cmd-input');
  const run = async command => { await input.fill(command); await input.press('Enter'); };
  const advance = ms => page.clock.fastForward(ms);
  async function restored(version) {
    assert.equal(await page.locator('.system-meltdown, .rescue-mode, .rescue-strip, .rescue-offline, .rescue-hint, .rescue-start').count(), 0);
    assert.equal(await page.evaluate(() => currentVersion), version);
    assert.equal(await page.locator('#input-line > span').textContent(), 'ST@portfolio:~$');
    assert.equal(await page.locator('#editor-group, #panel-tabs, #titlebar').evaluateAll(nodes => nodes.some(n => n.inert)), false);
    assert.equal(await input.getAttribute('aria-description'), null);
  }
  return { page, input, run, advance, restored };
}

test('3タブ、読み位置、BPM、以前の問題を保ち、復旧の連打でも版を1回だけ進める', async t => {
  const { page, run, advance, restored } = await start(t);
  await page.evaluate(() => EXT_ACTIONS.install.apply('bpm'));
  await run('unknown-before-meltdown');
  await run('bpm 128');
  await run('about');
  await run('timeline');
  const position = await page.evaluate(() => {
    DOM.editor.scrollTo({ top: 180, behavior: 'instant' });
    return DOM.editor.scrollTop;
  });
  assert.ok(position > 0);
  await run('meltdown');
  const heart = () => page.locator('#status-bpm > span').first().evaluate(el => getComputedStyle(el).animationPlayState);
  assert.equal(await heart(), 'paused');
  await advance(2700);
  assert.equal(await page.locator('#input-line > span').textContent(), 'rescue$');
  assert.equal(await page.locator('#editor-content').isVisible(), false);
  assert.equal(await page.evaluate(() => problems.length), 2);
  await run('about');
  assert.ok(await page.locator('.rescue-hint').isVisible());
  await run('rebuild');
  await run('rebuild');
  await advance(6000);
  await restored(3);
  assert.equal(await heart(), 'running');
  assert.deepEqual(await page.evaluate(() => [tabOrder, activeTab, DOM.editor.scrollTop, getBpm()]),
    [['welcome', 'about', 'timeline'], 'timeline', position, 128]);
  assert.equal(await page.evaluate(() => problems.length), 1);
  assert.match(await page.evaluate(() => problems[0].msg), /unknown-before/);
  await page.locator('#paneltab-output').click();
  const output = await page.locator('#panel-output').innerText();
  assert.match(output, /timeout[\s\S]*tabs 3\/3[\s\S]*timeline.json[\s\S]*128 BPM/);
  await page.locator('#edtab-about').click();
  assert.equal(await page.locator('#about-version-el .version-badge').innerText(), 'ver.3.0');
});

test('再接続中の補完で救済でき、タイムアウトせず、落下中は本文だけを戻す', async t => {
  const { page, input, run, advance, restored } = await start(t);
  await page.evaluate(() => EXT_ACTIONS.install.apply('bpm'));
  await run('bpm 1');
  await run('meltdown');
  await advance(1000);
  await input.fill('re');
  await input.press('Tab');
  assert.equal(await input.inputValue(), 'rebuild');
  await input.press('Enter');
  await advance(6000);
  await restored(3);
  assert.doesNotMatch(await page.locator('#terminal-log').innerText(), /timeout|\[ok\] layout|\[ok\] tabs/);
  await run('bpm 999');
  await run('meltdown');
  await advance(1550);
  assert.ok(await page.locator('.rescue-strip').count() > 0);
  await run('rebuild');
  await advance(1100);
  await restored(4);
  const log = await page.locator('#terminal-log').innerText();
  assert.match(log, /\[ok\] welcome[\s\S]*999 BPM/);
  assert.doesNotMatch(log, /\[ok\] layout|\[ok\] tabs/);
});

test('日本語のスマホでURLから起動し、動きを減らしてタップだけで復旧する', async t => {
  const { page, advance, restored } = await start(t, { cmd: 'meltdown', locale: 'ja-JP', reducedMotion: 'reduce',
    isMobile: true, hasTouch: true, viewport: { width: 320, height: 568 } });
  await advance(1600);
  assert.equal(await page.locator('.rescue-strip').count(), 0);
  assert.equal(await page.locator('#custom-caret').evaluate(el => getComputedStyle(el).animationName), 'none');
  await advance(1100);
  await advance(3100);
  const hint = page.getByRole('button', { name: 'rebuild でエディターを復旧' });
  for (const el of [hint, page.locator('#input-line')]) {
    const box = await el.boundingBox();
    assert.ok(box && box.y >= 0 && box.y + box.height <= 568 && box.x >= 0 && box.x + box.width <= 320);
  }
  await hint.tap();
  await advance(3000);
  await restored(3);
  assert.match(await page.locator('#terminal-log').innerText(), /心拍 · 60 BPM/);
});

test('スマホで補完中も復旧ボタンを直接タップできる', async t => {
  const { page, input, advance, restored } = await start(t, { cmd: 'meltdown', locale: 'ja-JP',
    isMobile: true, hasTouch: true, viewport: { width: 320, height: 568 } });
  await advance(2700);
  await input.fill('reb');
  await advance(3100);
  const hint = page.locator('.rescue-hint');
  const candidate = page.locator('#cmd-suggest .sg-item');
  const box = await hint.boundingBox();
  assert.ok(box.y + box.height <= (await candidate.boundingBox()).y);
  await candidate.tap();
  assert.equal(await input.inputValue(), 'rebuild');
  await input.fill('reb');
  await hint.tap();
  await advance(2500);
  await restored(3);
});

test('過去のZENボタンと遅れて届いたBPMボタンは復旧まで操作できない', async t => {
  const { page, run, advance, restored } = await start(t);
  await page.evaluate(() => applyMeditationStage(1));
  await run('meditation status');
  await advance(300);
  const zen = page.locator('[data-med-mode]');
  const bpm = page.locator('[data-bpm-adj="5"]');
  assert.ok(await zen.isVisible());
  await page.evaluate(() => {
    handleCommand('bpm');
    handleCommand('meltdown');
  });
  await advance(200);
  for (const button of [zen, bpm]) {
    assert.equal(await button.evaluate(el => {
      el.focus();
      return document.activeElement === el || !el.closest('[inert]');
    }), false);
  }
  assert.equal(await page.locator('#terminal-log').evaluate(el => el.inert), false);
  await advance(2600);
  await run('rebuild');
  assert.ok(await bpm.evaluate(el => !!el.closest('[inert]')));
  await advance(2500);
  await restored(3);
  assert.ok(await zen.evaluate(el => !el.closest('[inert]')));
  await bpm.click();
  assert.equal(await page.evaluate(() => getBpm()), 65);
});

test('自動実行と復旧完了をまたいで開いたパレットの候補も切り替わる', async t => {
  const { page, advance, restored } = await start(t, { cmd: 'meltdown', beforeCommand: async p => {
    await p.keyboard.press('Control+Shift+p');
    assert.ok(await p.locator('#cmd-palette-list .cp-item').count() > 1);
  } });
  const labels = page.locator('#cmd-palette-list .cp-label');
  assert.deepEqual(await labels.allTextContents(), ['rebuild']);
  await advance(2700);
  await page.locator('#cmd-palette-input').press('Enter');
  await page.keyboard.press('Control+Shift+p');
  assert.deepEqual(await labels.allTextContents(), ['rebuild']);
  await advance(2500);
  await restored(3);
  assert.ok((await labels.allTextContents()).includes('View: Toggle Panel'));
  assert.equal(await page.evaluate(() => document.activeElement === paletteInput), true);
});

test('PROBLEMS が上限でも復旧と拡張削除で以前の問題をすべて残す', async t => {
  const { page, run, advance, restored } = await start(t);
  const before = await page.evaluate(() => {
    for (let i = 0; i < MAX_HISTORY; i++) addProblem('warn', 'before ' + i);
    return problems;
  });
  for (const action of ['rebuild', 'uninstall']) {
    await run('meltdown');
    await advance(1200);
    assert.equal(await page.locator('#panel-problems-badge').textContent(), String(before.length + 1));
    if (action === 'rebuild') await run('rebuild');
    else await page.evaluate(() => EXT_ACTIONS.uninstall.apply('meltdown'));
    await advance(3000);
    await restored(3);
    assert.deepEqual(await page.evaluate(() => problems), before);
    assert.equal(await page.locator('#panel-problems-badge').textContent(), String(before.length));
  }
});

test('長い履歴を残し、ヒントが出ても入力中の文字とフォーカスを保つ。復旧後に rampage も使える', async t => {
  const { page, input, advance, run, restored } = await start(t);
  await page.evaluate(() => {
    for (let i = 0; i < 180; i++) echoPrompt('previous-' + i);
    EXT_ACTIONS.install.apply('rampage');
  });
  await run('meltdown');
  await advance(2800);
  assert.equal(await page.locator('#input-line > span').textContent(), 'rescue$');
  assert.doesNotMatch(await page.locator('#terminal-log').innerText(), /previous-/);
  await input.fill('reb');
  await advance(3100);
  assert.equal(await input.inputValue(), 'reb');
  assert.equal(await page.evaluate(() => document.activeElement === DOM.input), true);
  assert.ok(await page.locator('.rescue-hint').isVisible());
  await input.press('Tab');
  await input.press('Enter');
  await advance(2500);
  await restored(3);
  assert.match(await page.locator('#terminal-log').innerText(), /previous-179/);
  await run('rampage');
  await page.locator('#rampage-panel').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('#rampage-panel').waitFor({ state: 'detached' });
  await restored(3);
});

test('タブなし・端末を閉じた状態からパレットで復旧し、拡張削除・再読み込みでも予約を破棄する', async t => {
  const { page, run, advance, restored } = await start(t);
  await page.evaluate(() => {
    closeTab('welcome');
    togglePanel();
    handleCommand('meltdown');
  });
  await advance(3000);
  await page.keyboard.press('Control+Shift+p');
  await page.locator('#cmd-palette-input').press('Enter');
  await advance(3000);
  await restored(3);
  assert.match(await page.locator('#terminal-log').innerText(), /tabs 0\/0/);
  await run('meltdown');
  await advance(2800);
  await run('rebuild');
  await advance(500);
  await page.evaluate(() => EXT_ACTIONS.uninstall.apply('meltdown'));
  await advance(6000);
  await restored(3);
  await page.evaluate(() => EXT_ACTIONS.install.apply('meltdown'));
  await run('meltdown');
  await advance(1600);
  await run('rebuild');
  await page.evaluate(() => { softReload(); });
  await page.clock.runFor(3000);
  await restored(2);
  assert.doesNotMatch(await page.locator('#terminal-log').innerText(), /heartbeat|timeout/);
});
