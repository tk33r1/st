// node --test .github/scripts/test-meditation.mjs
// トップページ単体を開き、外部通信を遮断して検査する。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const file = fileURLToPath(new URL('../../index.html', import.meta.url));
const url = 'http://localhost/?cmd=meditation';

async function start(t, options = {}) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 720 }, ...options });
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
