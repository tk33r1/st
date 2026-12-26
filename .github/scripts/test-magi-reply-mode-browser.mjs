// 返答のモード（討議 / 高速）・回答を待つ間の考え直し・話題の絵文字の実画面。トップページ（1280px）とアプリ（390px・320px）で、
// 固定のSSEとWorkerの模擬を使い、次を確かめる。AI・計測は呼ばない。
// - 入力欄はタップする前は1段（返答のモードは隠す）、タップすると2段で入力欄を横いっぱいに使う（長い質問も縦長にならない）
// - 入力欄の「討議 ∨」でモードを選べ、選んだモードを端末に保存する。高速の送信は reply_mode:'fast' を送り、人格の枠を出さず、
//   履歴に mode:'fast' を残す（開き直しても人格の枠を出さない）
// - 回答を待つ間も入力欄に打て、文字があれば■が送信ボタンに替わる。押すと今の回答を止め、送信中の質問と追加の文を1つにまとめて送り直す
// - 統合人格の絵文字は一覧の外（🎃）でも1つなら付く（prompt_reaction_open:true を送る）
// - トップページを ?magi=full で開くと、最初から MAGI だけの全画面になる
// node .github/scripts/test-magi-reply-mode-browser.mjs [リポジトリのパス] [--screenshots]
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, extname, sep } from 'node:path';
import { chromium } from 'playwright';

const root = resolve(process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : '.');
const shots = process.argv.includes('--screenshots');
const event = (ev, data) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`;
const classification = { version: 1, intent: 'consult', mode: 'consult', fresh: 'no', votable: 'no', site_pages: 'no', magi_candidate: false, reply_language: { version: 1, code: 'ja', source: 'ui' } };
const server = createServer((req, res) => {
  let path = new URL(req.url, 'http://localhost').pathname; if (path.endsWith('/')) path += 'index.html';
  const file = resolve(root, '.' + path);
  if (!file.startsWith(root + sep) || !existsSync(file)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': ({ '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json' })[extname(file)] || 'application/octet-stream' });
  res.end(readFileSync(file));
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const origin = 'http://127.0.0.1:' + server.address().port;
const browser = await chromium.launch({ headless: true });
const until = async (check, label) => { for (let i = 0; i < 300; i++) { if (await check()) return; await new Promise(r => setTimeout(r, 20)); } throw new Error('timeout: ' + label); };
const captures = resolve(root, 'workers/.wrangler/magi2-reply-mode/captures');
if (shots) mkdirSync(captures, { recursive: true });
let checked = 0;
try {
  for (const [name, path, width] of [['home', '/', 1280], ['app', '/magi-app/www/', 390], ['app-320', '/magi-app/www/', 320]]) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, locale: 'ja-JP', serviceWorkers: 'block' });
    const page = await context.newPage(), errors = [], bodies = [];
    let hold = null; // 次の /magi2/chat を止めておく（回答を待つ間の状態を作る）
    let fail = 0; // 次の /magi2/chat を通信エラーにする回数
    let customReply = null; // テスト用の個別応答（確認質問・識別付き討議など）
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(() => { localStorage.setItem('st-analytics', 'off'); sessionStorage.setItem('magi_transport', 'sse'); });
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      const headers = { 'Access-Control-Allow-Origin': origin };
      if (url.pathname === '/magi2/models') { await route.fulfill({ json: { personas: {}, synthesizer: {}, features: { privacy_contract: 1, temporary_chat: true, personalization: true, temporary_personalization: true, speech: false } }, headers }); return; }
      if (url.pathname === '/magi2/usage') { await route.fulfill({ json: { used: 1, limit: 60, day: '2026-11-06', resets_at: '2026-11-07T00:00:00Z', global_full: false }, headers }); return; }
      if (url.pathname === '/magi2/chat') {
        const body = JSON.parse(route.request().postData()); bodies.push(body);
        if (hold) { const wait = hold; hold = null; await wait; await route.fulfill({ contentType: 'text/event-stream', headers, body: event('done', {}) }).catch(() => {}); return; }
        if (fail) { fail--; await route.abort('failed').catch(() => {}); return; }
        if (customReply) {
          const reply = customReply; customReply = null;
          await route.fulfill({ contentType: 'text/event-stream', headers, body: ': padding\n\n' + reply(body) });
          return;
        }
        const fast = body.reply_mode === 'fast';
        const persona = fast ? '' : ['MELCHIOR-1', 'BALTHASAR-2', 'CASPER-3'].map(codename => event('persona', { round: 1, codename, name: codename, text: '意見' })
          + event('persona', { round: 2, codename, name: codename, text: '討議後' })).join('');
        await route.fulfill({ contentType: 'text/event-stream', headers, body: ': padding\n\n' + event('classification', { ...classification, speaker: body.direct_persona }) + persona
          + event('prompt_reaction', { emoji: '🎃' }) + event('integrated', { delta: fast ? '高速の答え' : '討議の答え' }) + event('done', {}) });
        return;
      }
      if (url.origin !== origin) { await route.fulfill({ status: 204, body: '' }); return; }
      await route.continue();
    });
    await page.goto(origin + path, { waitUntil: 'domcontentloaded' });
    if (name === 'home' && !(await page.locator('#agentdock:not(.collapsed)').count())) await page.locator('#btn-toggle-agent').click();
    const mode = page.locator('#agent-mode'), menu = page.locator('#agent-mode-menu');
    // 1段のときは「討議 ∨」を隠すので、表示中の名前は出している方の札から読む
    const modeLabel = async () => (await mode.locator('[data-mode-label]:not([hidden])').textContent()).trim();
    const done = async label => until(async () => (await page.locator('.agent-reply.streaming').count()) === 0 && !(await page.locator('#agent-send').getAttribute('data-stop')), label);

    // 入力欄の形（Claude のアプリと同じ）。タップする前は1段（＋・入力欄・音声・送信）で返答のモードは隠し、
    // 入力欄をタップすると2段（上に入力欄を横いっぱい、下に＋・返答のモードと音声・送信）。長い質問も＋と「討議 ∨」の間の
    // 狭い幅で折り返して縦長にならない（7.4のAndroidで報告、2026-12-15）。枠の外に焦点が移ると1段に戻る
    const input = page.locator('#agent-input');
    const composerShape = async () => page.evaluate(() => {
      const c = document.getElementById('agent-composer'), r = c.getBoundingClientRect(), i = document.getElementById('agent-input').getBoundingClientRect(), mEl = document.getElementById('agent-mode'), m = mEl.getBoundingClientRect(), s = document.getElementById('agent-send').getBoundingClientRect(), a = document.getElementById('agent-attach').getBoundingClientRect();
      return { expanded: c.classList.contains('is-expanded'), modeHidden: getComputedStyle(mEl).display === 'none', sameRow: i.top < s.bottom && i.bottom > s.top && i.left >= a.right - 1 && i.right <= s.left + 1,
        wide: i.width >= r.width * 0.85, above: i.bottom <= m.top + 1 && i.bottom <= s.top + 1, modeLeft: m.right <= r.left + r.width / 2, sendRight: s.right >= r.right - 12,
        height: Math.round(i.height), overflow: document.documentElement.scrollWidth > innerWidth };
    });
    await input.waitFor();
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    await until(async () => !(await composerShape()).expanded, name + ' collapsed');
    const flat = await composerShape();
    assert.deepEqual({ modeHidden: flat.modeHidden, sameRow: flat.sameRow, overflow: flat.overflow }, { modeHidden: true, sameRow: true, overflow: false }, name + ' flat ' + JSON.stringify(flat));
    if (shots) await page.locator('#agent-composer').screenshot({ path: resolve(captures, name + '-composer-flat.png') });
    await input.focus();
    await until(async () => (await composerShape()).expanded, name + ' expanded');
    const tapped = await composerShape();
    assert.deepEqual({ modeHidden: tapped.modeHidden, wide: tapped.wide, above: tapped.above, modeLeft: tapped.modeLeft, sendRight: tapped.sendRight, overflow: tapped.overflow },
      { modeHidden: false, wide: true, above: true, modeLeft: true, sendRight: true, overflow: false }, name + ' tapped ' + JSON.stringify(tapped));
    if (shots) await page.locator('#agent-composer').screenshot({ path: resolve(captures, name + '-composer-tapped.png') });

    // 既定は「討議」。入力欄の中に収まり、ページを横に溢れさせない（文言は画面の言語に従う）
    await mode.waitFor();
    const ja = (await page.evaluate(() => document.documentElement.lang)) === 'ja';
    const label = (jaText, en) => ja ? jaText : en;
    assert.equal(await modeLabel(), label('討議', 'Debate'), name);
    const box = await page.evaluate(() => {
      const c = document.getElementById('agent-composer').getBoundingClientRect(), m = document.getElementById('agent-mode').getBoundingClientRect(), s = document.getElementById('agent-send').getBoundingClientRect();
      return { inside: m.left >= c.left && m.right <= c.right && m.bottom <= c.bottom + 1, beforeSend: m.right <= s.left + 1, overflow: document.documentElement.scrollWidth > innerWidth };
    });
    assert.deepEqual(box, { inside: true, beforeSend: true, overflow: false }, name);

    await input.fill('1990年代のBurberrysのコットンギャバジンのトレンチコートの見分け方と、当時の値段や今の相場、手入れの仕方を詳しく教えてほしい');
    const long = await composerShape();
    assert.deepEqual({ expanded: long.expanded, wide: long.wide, above: long.above, grew: long.height > tapped.height, overflow: long.overflow },
      { expanded: true, wide: true, above: true, grew: true, overflow: false }, name + ' long ' + JSON.stringify(long));
    if (shots) await page.locator('#agent-composer').screenshot({ path: resolve(captures, name + '-composer-long.png') });
    await input.fill('');
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    await until(async () => !(await composerShape()).expanded, name + ' collapsed again');
    assert.equal((await composerShape()).height, flat.height, name + ' back to one line');

    // 討議：人格の枠を出し、reply_mode は送らない。絵文字は一覧の外（🎃）でも付く
    await page.locator('#agent-input').fill('ハロウィンの仮装を相談したい');
    await page.locator('#agent-send').click();
    await done(name + ' debate');
    assert.equal(bodies.at(-1).reply_mode, undefined); assert.equal(bodies.at(-1).prompt_reaction_open, true);
    assert.equal(await page.locator('.agent-turn').last().locator('.persona-card').count(), 3, name);
    const toggle = page.locator('.debate-toggle').last(), cards = page.locator('.agent-personas').last();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    assert.equal(await cards.locator('.persona-card:visible').count(), 3);
    assert.equal(await cards.locator('[data-debate-tab], .chat-comparison, .debate-view-bar').count(), 0);
    await toggle.click(); assert.equal(await cards.isVisible(), false, name);
    await toggle.click(); assert.equal(await cards.isVisible(), true, name);
    await toggle.click(); assert.equal(await cards.isVisible(), false, name);
    await until(async () => (await page.locator('.agent-user').last().locator('.prompt-reaction').count()) === 1, name + ' reaction');
    const badge = await page.locator('.agent-user').last().locator('.prompt-reaction').evaluate(el => el.outerHTML + getComputedStyle(el, '::before').content + getComputedStyle(el, '::after').content);
    assert.ok(badge.includes('🎃'), name + ' 🎃 ' + badge);

    // Shinya Takeda の絵文字を押すと同じ絵文字で重なり（「🎃 2」）、もう一度押すと取り消す。端末の履歴にだけ残し、送信しない
    const pr = page.locator('.agent-user').last().locator('.prompt-reaction');
    const prState = async () => pr.evaluate(el => ({ text: getComputedStyle(el, '::before').content.replaceAll(String.fromCharCode(160), ' '), pressed: el.getAttribute('aria-pressed'), joined: el.dataset.count === ' 2' ? '1' : null }));
    // 重ねた絵文字は、質問への自分のリアクション（質問の項目の reactions.prompt）として端末に保存する
    const savedJoined = async () => page.evaluate(() => JSON.parse(localStorage.getItem('magi_current_history')).find(m => m.role === 'user').reactions?.prompt?.em === '🎃');
    const sentBefore = bodies.length;
    assert.deepEqual(await prState(), { text: '"🎃"', pressed: 'false', joined: null }, name + ' badge before');
    await pr.click();
    assert.deepEqual(await prState(), { text: '"🎃 2"', pressed: 'true', joined: '1' }, name + ' joined');
    assert.equal(await savedJoined(), true, name + ' joined saved');
    if (shots) { // 弾むアニメーションが終わってから、吹き出しと札の周りだけを撮る
      await page.waitForTimeout(800);
      const b = await page.locator('.agent-user').last().boundingBox();
      await page.screenshot({ path: resolve(captures, name + '-joined.png'), clip: { x: Math.max(0, b.x - 20), y: Math.max(0, b.y - 10), width: Math.min(width - Math.max(0, b.x - 20), b.width + 40), height: b.height + 40 } });
    }
    await pr.click();
    assert.deepEqual(await prState(), { text: '"🎃"', pressed: 'false', joined: null }, name + ' undone');
    assert.equal(await savedJoined(), false, name + ' undone saved');
    await pr.focus(); await page.keyboard.press('Enter');
    assert.equal((await prState()).joined, '1', name + ' keyboard');
    assert.equal(await page.locator('.agent-msg-menu, .prompt-menu').count(), 0, name + ' no bubble menu');
    assert.equal(bodies.length, sentBefore, name + ' nothing sent');

    // 高速を選ぶ：メニューから選んで印が替わり、端末に保存する
    await input.focus(); await mode.click(); await menu.waitFor();
    if (shots) await page.screenshot({ path: resolve(captures, name + '-menu.png') });
    await menu.locator('[data-mode="fast"]').click();
    assert.equal(await menu.isHidden(), true); assert.equal(await modeLabel(), label('高速', 'Fast'), name);
    assert.equal(await page.locator('#agent-composer').getAttribute('data-mode-indicator'), label('高速', 'Fast'), name + ' mode indicator');
    // 折りたたみ時はモードピルをタップして直接モードメニューを開閉・切替できる
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    await page.waitForFunction(() => !document.getElementById('agent-composer').classList.contains('is-expanded'));
    const pill = page.locator('#agent-mode-pill');
    assert.equal(await pill.isVisible(), true, name + ' collapsed mode pill visible');
    assert.match(await pill.innerText(), new RegExp(label('高速', 'Fast')));
    await pill.click();
    assert.equal(await menu.isVisible(), true, name + ' mode menu opens from pill');
    assert.equal(await pill.getAttribute('aria-expanded'), 'true');
    await menu.locator('[data-mode="vote"]').click();
    assert.equal(await menu.isHidden(), true);
    assert.match(await pill.innerText(), new RegExp(label('採決', 'MAGI')));
    await pill.click();
    await menu.locator('[data-mode="fast"]').click();
    assert.equal(await menu.isHidden(), true);
    assert.equal(await page.evaluate(() => localStorage.getItem('magi_reply_mode')), 'fast');
    await page.locator('#agent-input').fill('ジャズを聴き始めたい');
    await page.locator('#agent-send').click();
    await done(name + ' fast');
    assert.equal(bodies.at(-1).reply_mode, 'fast'); assert.equal(bodies.at(-1).classification_state, true);
    assert.ok(!JSON.stringify(bodies.at(-1).messages).includes('prompt_reaction'), name + ' no reaction in history');
    assert.equal(await page.locator('.agent-turn').last().locator('.persona-card').count(), 0, name + ' no persona cards');
    assert.match(await page.locator('.agent-reply-body').last().innerText(), /高速の答え/);
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('magi_current_history')));
    assert.equal(saved.at(-1).mode, 'fast'); assert.equal(saved.at(-1).debate, undefined);
    if (shots) await page.screenshot({ path: resolve(captures, name + '-fast.png') });

    // 考え直し：回答を待つ間も打て、文字があれば■が送信ボタンに替わる。押すと止めて、まとめて送り直す
    let release; hold = new Promise(r => { release = r; });
    await page.locator('#agent-input').fill('京都で週末に行く場所');
    await page.locator('#agent-send').click();
    await until(async () => (await page.locator('#agent-send').getAttribute('data-stop')) === '1', name + ' busy');
    assert.equal(await page.locator('#agent-input').isDisabled(), false, name + ' input open while waiting');
    assert.equal(await page.locator('#agent-send').getAttribute('data-rethink'), '', name + ' stop while empty');
    await page.locator('#agent-input').fill('雨の日でも楽しめる所で');
    await until(async () => (await page.locator('#agent-send').getAttribute('data-rethink')) === '1', name + ' rethink button');
    assert.equal(await page.locator('#agent-send').getAttribute('title'), label('送信して考え直す', 'Send and rethink'));
    await page.mouse.move(1, 1); // 押した後のマウスがボタンに乗ったまま（:hover）だと薄く見える
    await until(async () => (await page.locator('#agent-send').evaluate(b => getComputedStyle(b).opacity)) === '1', name + ' opacity settled');
    assert.deepEqual(await page.locator('#agent-send').evaluate(b => [b.disabled, b.classList.contains('is-empty'), getComputedStyle(b).opacity]), [false, false, '1'], name + ' rethink button enabled');
    if (shots) await page.screenshot({ path: resolve(captures, name + '-rethink.png') });
    const before = bodies.length;
    await page.locator('#agent-send').click();
    await until(async () => bodies.length === before + 1, name + ' resent');
    release();
    await done(name + ' rethink');
    const merged = bodies.at(-1).messages.at(-1).content;
    assert.equal(merged, '京都で週末に行く場所\n\n雨の日でも楽しめる所で', name);
    assert.equal(bodies.at(-1).reply_mode, 'fast');
    assert.equal(await page.locator('#agent-input').inputValue(), '', name + ' input cleared');
    const users = await page.locator('.agent-user').allInnerTexts();
    assert.equal(users.length, 3, name + ' one bubble for the merged question');
    assert.match(users.at(-1), /京都で週末に行く場所[\s\S]*雨の日でも楽しめる所で/);
    const history = await page.evaluate(() => JSON.parse(localStorage.getItem('magi_current_history')));
    assert.deepEqual(history.map(m => m.role), ['user', 'assistant', 'user', 'assistant', 'user', 'assistant'], name);

    // 考え直しの送り直しが失敗しても、まとめた質問は入力欄に戻る（消えない）
    const failed = async label => until(async () => (await page.locator('#agent-send').getAttribute('data-stop')) !== '1' && (await page.locator('.agent-user').count()) === 3, label);
    hold = new Promise(r => { release = r; });
    await page.locator('#agent-input').fill('週末の予定');
    await page.locator('#agent-send').click();
    await until(async () => (await page.locator('#agent-send').getAttribute('data-stop')) === '1', name + ' busy 2');
    await page.locator('#agent-input').fill('雨なら室内で');
    await until(async () => (await page.locator('#agent-send').getAttribute('data-rethink')) === '1', name + ' rethink button 2');
    fail = 1;
    await page.locator('#agent-send').click();
    release();
    await failed(name + ' rethink failed');
    assert.equal(await page.locator('#agent-input').inputValue(), '週末の予定\n\n雨なら室内で', name + ' merged question kept after failure');
    await page.locator('.agent-err').evaluateAll(list => list.forEach(el => el.remove()));

    // 待つ間に打った下書きがあるときに送信が失敗したら、質問の後ろに下書きをつないで戻す
    await page.locator('#agent-input').fill('夕食の候補');
    hold = new Promise(r => { release = r; });
    await page.locator('#agent-send').click();
    await until(async () => (await page.locator('#agent-send').getAttribute('data-stop')) === '1', name + ' busy 3');
    await page.locator('#agent-input').fill('辛くないもの');
    await page.route('**/magi2/chat', route => route.abort('failed'));
    release();
    await failed(name + ' draft failure');
    await page.unroute('**/magi2/chat');
    assert.equal(await page.locator('#agent-input').inputValue(), '夕食の候補\n\n辛くないもの', name + ' question and draft kept');
    await page.locator('.agent-err').evaluateAll(list => list.forEach(el => el.remove()));
    await page.locator('#agent-input').fill('');

    // 開き直しても、高速の回答には人格の枠を出さず、討議の回答には出す
    await page.reload({ waitUntil: 'domcontentloaded' });
    if (name === 'home' && !(await page.locator('#agentdock:not(.collapsed)').count())) await page.locator('#btn-toggle-agent').click();
    await until(async () => (await page.locator('.agent-turn').count()) === 3, name + ' restored');
    assert.deepEqual(await page.locator('.agent-turn').evaluateAll(list => list.map(t => t.querySelectorAll('.persona-card').length)), [3, 0, 0], name);
    await input.focus();
    assert.equal(await modeLabel(), label('高速', 'Fast'), name + ' mode kept');
    // 重ねた絵文字は開き直しても「🎃 2」のまま
    assert.equal(await page.locator('.agent-user').first().locator('.prompt-reaction').evaluate(el => getComputedStyle(el, '::before').content.replaceAll(String.fromCharCode(160), ' ') + el.getAttribute('aria-pressed')), '"🎃 2"true', name + ' joined restored');
    await mode.click(); await menu.locator('[data-mode="vote"]').click();
    assert.equal(await modeLabel(), label('採決', 'MAGI'));
    await page.locator('#btn-history-agent').click();
    const search = page.locator('#magi-chat-search');
    const groups = page.locator('.chat-history-group');
    // 行の操作は ⋯ を置かず、右クリックで吹き出しと同じメニューを開く（スマホの長押しは test-magi-app-header-browser）
    const chatRows = page.locator('.session-item, .agent-history-row');
    const chatAction = async (act, row = chatRows.first()) => {
      await row.locator('.session-load, .btn-load-session').click({ button: 'right' });
      await page.locator('.prompt-menu [data-menu="chat-' + act + '"]').click();
    };
    assert.deepEqual(await groups.allTextContents(), [label('今日', 'Today')]);
    await search.fill('どこにもない語'); assert.equal(await chatRows.count(), 0);
    assert.equal(await groups.count(), 0);
    await search.fill('討議後'); await chatAction('rename');
    await page.locator('.chat-editor input').fill('予定 <test>');
    await page.locator('.chat-editor button').first().click();
    await search.fill('予定 <test>'); await chatAction('pin');
    assert.ok(await chatRows.first().evaluate(el => el.contains(document.activeElement)), name + ' pin restores focus');
    await page.keyboard.press('Tab');
    assert.ok(await page.evaluate(() => document.activeElement.closest('#agent-history-panel') !== null));
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#agent-history-panel').count(), 0);
    await page.locator('#btn-history-agent').click();
    await search.fill('予定 <test>');
    assert.deepEqual(await groups.allTextContents(), [label('ピン留め', 'Pinned')]);
    const title = page.locator('.agent-history-title, .session-title').first();
    assert.equal(await title.innerText(), '📌 予定 <test>');
    await title.click();
    const retryBtn = page.locator('.agent-turn').last().locator('[data-act="retry"]');
    await retryBtn.evaluate(b => b.click());
    await page.locator('.chat-versions').waitFor();
    assert.equal(bodies.at(-1).magi_panel, true);
    await page.locator('.chat-versions button').first().click();
    assert.equal(await page.locator('.agent-reply-body').last().innerText(), '高速の答え');
    await page.locator('.chat-versions button').last().click();
    assert.equal(await page.locator('.agent-reply-body').last().innerText(), '討議の答え');
    await page.evaluate(() => agentMenuItems(document.querySelector('.agent-reply'), true).find(x => x.act === 'quote').run());
    await page.locator('.prompt-select-text + button').click();
    assert.match(await input.inputValue(), /^> 討議の答え/); await input.fill('');
    await page.evaluate(() => agentMenuItems(document.querySelectorAll('.agent-user')[1], true).find(x => x.act === 'edit').run());
    assert.equal(await page.locator('.agent-turn').count(), 1);
    assert.ok(await input.inputValue()); await input.fill('');
    await page.evaluate(() => agentMenuItems(document.querySelector('.agent-reply'), true).find(x => x.act === 'branch').run());
    assert.equal(await page.locator('.agent-turn').count(), 1);
    await page.locator('#btn-history-agent').click();
    assert.equal(await chatRows.count(), 3);
    assert.deepEqual(await groups.allTextContents(), [label('ピン留め', 'Pinned'), label('今日', 'Today')]);
    assert.equal(await title.innerText(), '📌 予定 <test>');
    await title.click();
    assert.equal(await page.locator('.agent-turn').count(), 3);
    const last = page.locator('.agent-turn').last();
    assert.equal(await last.locator('.persona-card:visible').count(), 3, name + ' restored rounds');
    await last.locator('.persona-card .ask-persona').nth(1).click();
    assert.equal(await input.inputValue(), '@BALTHASAR-2 ');
    await input.pressSequentially('why?');
    await page.locator('#agent-send').click();
    await last.locator('.persona-actions').waitFor();
    assert.equal(bodies.at(-1).direct_persona, 'BALTHASAR-2');
    assert.equal(bodies.at(-1).magi_panel, false);
    assert.ok(!JSON.stringify(bodies.at(-1)).includes('alternatives'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    if (name === 'home' && !(await page.locator('#agentdock:not(.collapsed)').count())) await page.locator('#btn-toggle-agent').click();
    await last.locator('.persona-actions').waitFor();
    assert.match(await last.locator('.agent-who').innerText(), /BALTHASAR-2/);
    assert.equal(await last.locator('.reply-bar').getAttribute('data-target'), 'BALTHASAR-2');
    await last.locator('.persona-actions button').last().click();
    assert.equal(await modeLabel(), label('討議', 'Debate'));
    assert.doesNotMatch(await input.inputValue(), /。BALTHASAR-2/);
    await page.locator('#agent-send').click();
    await last.locator('.debate-toggle').waitFor();
    assert.equal(bodies.at(-1).messages.at(-2).speaker, 'BALTHASAR-2');
    assert.equal(bodies.at(-1).direct_persona, undefined);

    // 採決・高速は入力欄から選ぶ。設定画面には同じ切り替えを出さない。
    await done(name + ' renew debate');
    await input.click(); await until(async () => (await composerShape()).expanded, name + ' expanded for mode');
    await mode.click(); await menu.locator('[data-mode="vote"]').click();
    assert.equal(await modeLabel(), label('採決', 'MAGI'), name + ' vote before fast');
    await input.click(); await until(async () => (await composerShape()).expanded, name + ' expanded for fast');
    await mode.click(); await menu.locator('[data-mode="fast"]').click();
    assert.equal(await modeLabel(), label('高速', 'Fast'), name + ' fast after vote');
    await page.locator('#btn-more-agent').click(); await page.locator('#btn-settings-agent').click();
    const keepOpen = page.locator('#debate-open-toggle');
    await keepOpen.waitFor();
    assert.equal(await keepOpen.getAttribute('aria-checked'), 'true');
    await keepOpen.click();
    assert.equal(await last.locator('.debate-toggle').getAttribute('aria-expanded'), 'false');
    assert.equal(await page.evaluate(() => localStorage.getItem('magi_debate_open')), '0');
    await keepOpen.click();
    assert.equal(await last.locator('.debate-toggle').getAttribute('aria-expanded'), 'true');
    const insets = await page.evaluate(() => {
      const box = el => el.getBoundingClientRect();
      const top = el => box(el).top - box(el.closest('.agent-settings-card')).top;
      const theme = document.querySelector('#color-mode-label');
      const lang = document.querySelector('#btn-lang');
      return [top(theme), top(document.querySelector('#debate-open-label')), top(document.querySelector('#personal-instructions-label')),
        box(lang.closest('.agent-settings-card')).bottom - box(lang).bottom + parseFloat(getComputedStyle(lang).paddingBottom)];
    });
    // トップページはデザインシステムの余白（12px）、アプリは 14px。どちらも枠の 1px を足す
    assert.deepEqual(insets, Array(4).fill(name === 'home' ? 13 : 15), name + ' card insets');

    assert.equal(await page.locator('#magi-mode-toggle').count(), 0, name + ' no duplicate vote setting');
    await page.locator('#agent-settings-panel .agent-page-back').click();
    await input.click(); await until(async () => (await composerShape()).expanded, name + ' expanded after settings');
    assert.equal(await modeLabel(), label('高速', 'Fast'), name + ' fast retained after settings');
    await mode.click(); await menu.locator('[data-mode="debate"]').click();

    // 再生成のモードは1回だけ。入力中の文章・設定・元回答を維持し、メニューを開くだけでは送信しない。
    await input.fill('次の質問の下書き');
    if (name === 'home') {
      const expand = page.locator('#btn-expand-agent'), dock = page.locator('#agentdock');
      assert.equal(await page.locator('#agentdock-header .drawer-new, #btn-reset-agent').count(), 0);
      for (const width of [320, 390]) {
        await page.setViewportSize({ width, height: 700 });
        if (!await page.locator('#agentdock.open').count()) await page.locator('#btn-toggle-agent').click();
        await expand.click();
        for (const viewport of [{ width: 844, height: 390 }, { width, height: 700 }]) {
          await page.setViewportSize(viewport);
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          assert.equal(await expand.getAttribute('aria-pressed'), 'true');
          assert.deepEqual(await dock.boundingBox(), { x: 0, y: 0, ...viewport });
          assert.equal(await input.inputValue(), '次の質問の下書き');
        }
        await page.locator('#btn-history-agent').click();
        assert.ok(await page.locator('.agent-drawer-sheet .drawer-new').isVisible());
        await page.keyboard.press('Escape');
        assert.equal(await page.evaluate(() => document.activeElement.id), 'btn-history-agent');
        await expand.click();
        assert.ok((await dock.boundingBox()).width < width);
        assert.equal(await input.inputValue(), '次の質問の下書き');
      }
      await page.setViewportSize({ width, height: 900 });
      const before = await dock.boundingBox();
      await expand.click();
      assert.equal(await expand.getAttribute('aria-pressed'), 'true');
      assert.equal(await page.locator('#editor-group').isVisible(), false);
      assert.equal((await dock.boundingBox()).width, width);
      assert.equal((await dock.boundingBox()).height, 900);
      assert.equal(await input.inputValue(), '次の質問の下書き');
      await expand.click();
      assert.equal(await page.locator('#editor-group').isVisible(), true);
      assert.equal((await dock.boundingBox()).width, before.width);
    }
    const point = '判断の分かれ目は、費用を抑えるか、完成を急ぐかです。';
    const lead = '完成を急ぐなら、費用をかけて外注します。';
    for (const selected of ['fast', 'vote', 'debate']) {
      const count = bodies.length;
      // マウス・タッチでのメニューの開閉は test-magi-hover-reactions-browser が検査する。
      assert.deepEqual(await last.locator('.agent-reply').evaluate(el => agentRetryModes(el).map(it => it.label)),
        [label('討議', 'Debate'), label('高速', 'Fast'), label('採決', 'MAGI')]);
      assert.equal(bodies.length, count);
      if (selected === 'debate') customReply = () => event('classification', classification)
        + ['MELCHIOR-1', 'BALTHASAR-2', 'CASPER-3'].map((codename, i) => event('persona', {
          round: 1, codename, name: codename, text: i ? '予算を守るため内製します。' : lead + '細かい手順は後で決めます。',
        })).join('') + event('integrated', { delta: '私は外注を選びます。' }) + event('decision_point', { text: point }) + event('done', {});
      await last.locator('.agent-reply').evaluate((el, selected) => {
        openPromptMenu(el, el.querySelector('[data-act="retry"]'), 'key-toolbar');
        document.querySelector('[data-menu="retry-mode"]').click();
        document.querySelector('[data-menu="retry-' + selected + '"]').click();
      }, selected);
      await until(() => bodies.length > count, 'retry ' + selected); await done(name + ' retry ' + selected);
      assert.equal(bodies.at(-1).magi_panel, selected === 'vote');
      assert.equal(bodies.at(-1).decision_point, undefined);
      assert.equal(bodies.at(-1).reply_mode === 'fast', selected === 'fast');
      assert.equal(await modeLabel(), label('討議', 'Debate'));
      assert.equal(await input.inputValue(), '次の質問の下書き');
    }
    assert.equal(await last.locator('.chat-versions').textContent(), '‹4 / 4›');
    // 以前のサーバーから分かれ目が届いても、各人格の意見を全文のまま表示する。
    assert.ok((await last.locator('.persona-card').first().innerText()).includes(lead + '細かい手順は後で決めます。'));
    assert.equal(await last.locator('.chat-decision-point, .chat-comparison').count(), 0);
    assert.equal(await last.locator('.agent-reply-body').textContent(), '私は外注を選びます。');
    await input.fill('');

    // モードを選んだ再生成（採決）の回答を待つ間に追加送信する（7.5.2レビュー1・2）。採決のまま送り直し、前の回答（4つの版）は消さない。
    // 保存した会話では元の会話をそのまま残し、前の質問の手前から新しい会話に分けて、まとめた質問を送る
    {
      const before = await page.evaluate(() => ({ id: currentSessionId, length: agentHistory.length, versions: agentHistory.at(-1).alternatives.length + 1, question: agentHistory.at(-2).content }));
      let release; hold = new Promise(r => { release = r; });
      const count = bodies.length;
      await last.locator('.agent-reply').evaluate(el => {
        openPromptMenu(el, el.querySelector('[data-act="retry"]'), 'key-toolbar');
        document.querySelector('[data-menu="retry-mode"]').click();
        document.querySelector('[data-menu="retry-vote"]').click();
      });
      await until(() => bodies.length > count, name + ' held vote retry');
      assert.equal(bodies.at(-1).magi_panel, true);
      await input.fill('急ぎで');
      await until(async () => (await page.locator('#agent-send').getAttribute('data-rethink')) === '1', name + ' rethink button');
      await page.locator('#agent-send').click();
      await until(() => bodies.length > count + 1, name + ' rethink sent'); release();
      await done(name + ' rethink');
      const sent = bodies.at(-1);
      assert.equal(sent.magi_panel, true, name + ' rethink keeps the chosen mode');
      assert.equal(sent.reply_mode, undefined);
      assert.equal(sent.messages.at(-1).content, before.question + '\n\n急ぎで');
      assert.equal(sent.messages.length, bodies[count].messages.length, name + ' the replaced turn is not sent');
      const after = await page.evaluate(id => ({ id: currentSessionId, title: agentTitle, length: agentHistory.length,
        original: agentStoredSessions().find(s => s.id === id) }), before.id);
      assert.notEqual(after.id, before.id, name + ' branched');
      assert.match(after.title, new RegExp('^' + label('分岐 · ', 'Branch · ')));
      assert.equal(after.length, before.length, name + ' branch = prefix + new turn');
      assert.equal(after.original.history.length, before.length, name + ' original kept');
      assert.equal(after.original.history.at(-1).alternatives.length + 1, before.versions, name + ' original versions kept');
      assert.equal(await page.locator('.agent-turn').last().locator('.chat-versions').count(), 0);
    }

    // ①・②・③・④・⑥ 新規チャットで再生成(確認質問)・手動タイトル保護・一時チャット中の履歴変更・途中回答の比較と分岐・過去討議検索を検証
    await page.locator('#btn-history-agent').click(); await page.locator('#btn-reset').click();
    const makeReply = (replyText, debateWord, titleText) => () =>
      event('classification', classification)
      + (titleText ? event('title', { text: titleText }) : '')
      + ['MELCHIOR-1', 'BALTHASAR-2', 'CASPER-3'].map(codename => event('persona', { round: 1, codename, name: codename, text: debateWord })
        + event('persona', { round: 2, codename, name: codename, text: debateWord + '後' })).join('')
      + event('integrated', { delta: replyText }) + event('done', {});

    const sendCount = () => bodies.length;
    const waitReply = async (prev, label) => { await until(() => bodies.length > prev, label + ' req'); await done(label); };

    // 1問目→回答A→チャット名を手動変更→再生成で回答B（手動名維持＋title:false）→再生成で確認質問C（回答A・Bを保持）
    let prevBodies = sendCount();
    customReply = makeReply('最初の回答A', '初回討議キーワードA', 'AI自動タイトル1');
    await input.fill('レビュー検証の質問');
    await page.locator('#agent-send').click();
    await waitReply(prevBodies, name + ' rev-A');

    await page.locator('#btn-history-agent').click();
    await page.locator('#magi-chat-search').fill('AI自動タイトル1');
    const stampBeforeRename = await page.evaluate(() => agentStoredSessions().find(s => s.title === 'AI自動タイトル1').timestamp);
    await chatAction('rename');
    await page.locator('.chat-editor input').fill('手動のチャット名');
    await page.locator('.chat-editor button').first().click();
    assert.equal(await page.evaluate(() => agentStoredSessions().find(s => s.title === '手動のチャット名').timestamp), stampBeforeRename + 1, name + ' rename keeps chronological timestamp (+1ms)');
    await page.locator('#magi-chat-search').fill('');
    await page.locator('#agent-history-panel .agent-panel-close, #agent-history-panel .agent-page-back').click();

    // リロードしても手動設定の印が残り、再生成でAIタイトルに上書きされない
    await page.reload({ waitUntil: 'domcontentloaded' });
    if (name === 'home' && !(await page.locator('#agentdock:not(.collapsed)').count())) await page.locator('#btn-toggle-agent').click();
    await until(async () => (await page.locator('.agent-turn').count()) === 1, name + ' reload after manual rename');
    assert.equal(await page.evaluate(() => agentTitle), '手動のチャット名', name + ' manual title restored on reload');

    // 自分のプロンプトへリアクションを付けた状態で再生成しても、DOM のバッジが消えない
    await page.evaluate(() => {
      agentHistory[0].reactions = { prompt: '👍' };
      showRating(document.querySelector('.agent-user .reaction-bar'), '👍');
    });
    assert.equal(await page.locator('.agent-user').first().locator('.prompt-reaction').count(), 1, name + ' prompt reaction before retry');

    prevBodies = sendCount();
    customReply = makeReply('再生成の回答B', '再生成討議キーワードB', 'AI上書きタイトル2');
    await page.locator('.agent-turn').last().locator('[data-act="retry"]').evaluate(b => b.click());
    await waitReply(prevBodies, name + ' rev-B');
    assert.equal(bodies.at(-1).title, false, name + ' skip auto title on manual name');
    assert.equal(await page.evaluate(() => agentTitle), '手動のチャット名', name + ' manual title kept after retry');
    assert.equal(await page.locator('.agent-user').last().locator('.prompt-reaction').count(), 1, name + ' prompt reaction stays visible after retry');

    // 確認質問Cが返っても回答A・Bが消えず、‹ で回答B・Aに戻れる
    prevBodies = sendCount();
    customReply = () => event('classification', classification)
      + event('title', { text: 'AI上書きタイトル3' })
      + ['MELCHIOR-1', 'BALTHASAR-2', 'CASPER-3'].map(codename => event('persona', { round: 1, codename, name: codename, text: '確認前討議' })
        + event('persona', { round: 2, codename, name: codename, text: '確認前討議2' })).join('')
      + event('clarify', { questions: [{ question: '優先したいのは？', options: ['速度', '品質', '価格'] }], intent: 'consult', fresh: 'no' })
      + event('done', {});
    await page.locator('.agent-turn').last().locator('[data-act="retry"]').evaluate(b => b.click());
    await waitReply(prevBodies, name + ' rev-C-clarify');
    assert.equal(await page.evaluate(() => agentTitle), '手動のチャット名', name + ' manual title kept on clarify retry');
    assert.equal(await page.locator('.agent-turn').last().locator('.chat-versions').textContent(), '‹3 / 3›', name + ' clarify keeps 3 versions');
    await page.locator('.agent-turn').last().locator('.chat-versions button').first().click();
    assert.match(await page.locator('.agent-reply-body').last().innerText(), /再生成の回答B/, name + ' back to B from clarify');
    await page.locator('.agent-turn').last().locator('.chat-versions button').first().click();
    assert.match(await page.locator('.agent-reply-body').last().innerText(), /最初の回答A/, name + ' back to A');
    await page.locator('.agent-turn').last().locator('.chat-versions button').last().click();
    assert.match(await page.locator('.agent-reply-body').last().innerText(), /再生成の回答B/, name + ' forward to B');

    // ⑥ 再生成前の討議内容「初回討議キーワードA」が全文検索にヒットする
    await page.locator('#btn-history-agent').click();
    await page.locator('#magi-chat-search').fill('初回討議キーワードA');
    assert.equal(await chatRows.count(), 1, name + ' old debate hits search');
    await page.locator('#magi-chat-search').fill('');
    await page.locator('#agent-history-panel .agent-panel-close, #agent-history-panel .agent-page-back').click();

    // ③ 通常→一時チャット→履歴から元チャットをリネーム→通常に戻る→会話を続けても重複しない
    const countBeforeTemp = await page.evaluate(() => agentStoredSessions().length);
    await page.locator('#btn-temporary-agent').click();
    await until(async () => (await page.locator('#btn-temporary-agent').getAttribute('aria-pressed')) === 'true', name + ' enter temp');
    await page.locator('#btn-history-agent').click();
    await page.locator('#magi-chat-search').fill('手動のチャット名');
    await chatAction('rename');
    await page.locator('.chat-editor input').fill('一時中に変更した名前');
    await page.locator('.chat-editor button').first().click();
    await page.locator('#magi-chat-search').fill('');
    await page.locator('#agent-history-panel .agent-panel-close, #agent-history-panel .agent-page-back').click();
    await page.locator('#btn-temporary-agent').click();
    await until(async () => (await page.locator('#btn-temporary-agent').getAttribute('aria-pressed')) === 'false', name + ' exit temp');
    assert.equal(await page.evaluate(() => agentTitle), '一時中に変更した名前', name + ' restored renamed title');

    // 続きの2問目を送信（重複せず countBeforeTemp のまま。さらに1問目が途中回答になる）
    prevBodies = sendCount();
    customReply = makeReply('2問目の回答', '2問目討議', null);
    await input.fill('2問目の質問');
    await page.locator('#agent-send').click();
    await waitReply(prevBodies, name + ' rev-turn2');
    const afterTempTitles = await page.evaluate(() => agentStoredSessions().map(s => s.title));
    assert.equal(afterTempTitles.length, countBeforeTemp, name + ' no duplicate chat after temp rename');
    assert.equal(afterTempTitles.filter(t => t === '一時中に変更した名前').length, 1, name + ' single renamed chat');

    // ④ 途中回答(1問目: 2/3 が表示中)の ‹ でシートを開き、閉じても吹き出しと版番号(2/3)が一致し、シートから1番目(回答A)で直接分岐できる
    const firstTurn = page.locator('.agent-turn').first();
    assert.equal(await firstTurn.locator('.chat-versions').textContent(), '‹2 / 3›', name + ' mid-turn shows 2/3');
    await firstTurn.locator('.chat-versions button').first().click();
    const sheet = page.locator('#agent-prompt-text-panel, .prompt-sheet');
    await sheet.waitFor();
    assert.match(await sheet.locator('.prompt-select-text').innerText(), /最初の回答A/, name + ' sheet shows A');
    assert.equal(await sheet.locator('.chat-versions').textContent(), '‹1 / 3›', name + ' sheet shows 1/3');
    // シートを閉じても吹き出し側の版番号は吹き出しの内容(回答B = 2/3)と一致したまま
    await sheet.locator('.agent-panel-close, .prompt-sheet-head button').click();
    assert.equal(await sheet.count(), 0, name + ' sheet closed');
    assert.equal(await firstTurn.locator('.chat-versions').textContent(), '‹2 / 3›', name + ' turn version matches bubble after close');
    assert.match(await firstTurn.locator('.agent-reply-body').innerText(), /再生成の回答B/, name + ' bubble still B');
    // もう一度 ‹ を開いて「この回答から分岐」を押すと、1番目の回答Aで分岐される
    await firstTurn.locator('.chat-versions button').first().click();
    await sheet.waitFor();
    await sheet.locator('button', { hasText: /この回答から分岐|Branch from this answer/ }).click();
    assert.equal(await page.locator('.agent-turn').count(), 1, name + ' branched at turn 1');
    assert.match(await page.locator('.agent-reply-body').first().innerText(), /最初の回答A/, name + ' branched with selected answer A');

    // 1問目の「別の会話で編集」では元会話の言語を固定引き継ぎせず、空白のみの下書きでも本文が落ちない
    await input.fill('   ');
    await page.evaluate(() => agentMenuItems(document.querySelector('.agent-user'), true).find(x => x.act === 'edit').run());
    assert.equal(await page.locator('.agent-turn').count(), 0, name + ' edit first turn clears turns');
    assert.equal(await input.inputValue(), 'レビュー検証の質問', name + ' edit first turn keeps exact prompt despite whitespace draft');
    assert.equal(await page.evaluate(() => agentReplyLanguage), null, name + ' edit first turn resets reply_language');
    await input.fill('');

    // AI の回答のコピーは結果を待って知らせる（失敗を「コピーしました」と出さない）。操作列のボタンも失敗を知らせる
    for (const ok of [true, false]) for (const via of ['menu', 'bar']) {
      const shown = await page.evaluate(async ({ ok, via }) => {
        document.querySelectorAll('.agent-toast').forEach(el => el.remove());
        agentHistory = [{ role: 'user', content: '選択の質問' }, { role: 'assistant', content: '選択の回答', mid: 'sheet-1' }];
        renderHistoryToLog(agentHistory);
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.copiedText = text; if (!ok) throw new Error('denied'); } } });
        const reply = [...document.querySelectorAll('.agent-reply')].at(-1);
        if (via === 'menu') agentMenuItems(reply).find(it => it.act === 'copy').run(); else reply.querySelector('[data-act="copy"]').click();
        await new Promise(r => setTimeout(r, 30));
        return [window.copiedText, document.querySelector('.agent-toast')?.textContent || '', reply.querySelector('[data-act="copy"]').textContent.trim() === '✓'];
      }, { ok, via });
      assert.deepEqual(shown, ['選択の回答', ok ? (via === 'menu' ? 'コピーしました' : '') : 'コピーできませんでした', ok], `${name} copy ${via} ${ok}`);
    }

    // 「選択」のシートは、Tab を中で循環させ（余白を押した後も）、閉じたら吹き出しへフォーカスを戻す
    for (const close of ['Escape', 'button']) for (const target of ['.agent-user', '.agent-reply']) {
      await page.evaluate(target => { document.activeElement?.blur(); showPromptTextSheet('選ぶ文', null, [...document.querySelectorAll(target)].at(-1)); }, target);
      const inSheet = () => page.evaluate(() => !!document.activeElement.closest('.prompt-sheet, #agent-prompt-text-panel'));
      assert.equal(await inSheet(), true, name + ' sheet takes focus');
      for (const key of ['Tab', 'Tab', 'Tab', 'Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab']) { await page.keyboard.press(key); assert.equal(await inSheet(), true, `${name} ${key} stays in sheet`); }
      await sheet.locator('.prompt-sheet-head span, .agent-panel-head .t').click();
      await page.keyboard.press('Tab'); assert.equal(await inSheet(), true, name + ' Tab after blank click');
      if (close === 'Escape') await page.keyboard.press('Escape'); else await sheet.locator('.agent-panel-close, .prompt-sheet-head button').click();
      assert.equal(await sheet.count(), 0);
      assert.equal(await page.evaluate(target => !!document.activeElement.closest(target), target), true, `${name} ${close} returns focus to ${target}`);
    }
    // メニューを通らずに開いたときは、直前のボタンへ戻す
    await page.evaluate(() => { document.querySelector('#agent-send').focus(); showPromptTextSheet('選ぶ文'); });
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'agent-send', name + ' sheet returns focus to opener');
    assert.equal(await sheet.count(), 0);

    // 「覚えていること」を直している途中に、ほかの操作・取り込み・同期で一覧を描き直しても、書きかけの文が残る
    const items = [{ text: '猫を飼っている', at: 1 }, { text: 'コーヒーが好き', at: 2 }, { text: '朝が苦手', at: 3 }];
    for (const op of ['delete', 'add', 'toggle', 'save-other', 'import', 'import-gone', 'clear', 'clear-failed']) {
      const got = await page.evaluate(({ op, items }) => {
        const store = list => localStorage.setItem('magi_memory_v1', JSON.stringify({ version: 1, enabled: true, items: list }));
        window.confirm = () => true; closeAgentPanels(); store(items); showAgentSettings();
        const panel = document.getElementById('agent-settings-panel'), list = panel.querySelector('#memory-list');
        const row = text => [...list.children].find(li => li.textContent.includes(text)), press = (el, what) => el.querySelector(`[data-memory="${what}"]`).click();
        const mine = row('コーヒー'); press(mine, 'edit'); mine.querySelector('textarea').value = '書きかけ';
        if (op === 'delete') press(row('猫'), 'delete');
        if (op === 'add') { panel.querySelector('#memory-new').value = '新しいこと'; press(panel, 'add'); }
        if (op === 'toggle') panel.querySelector('#memory-enabled').click();
        if (op === 'save-other') { const other = row('猫'); press(other, 'edit'); other.querySelector('textarea').value = '猫が2匹'; press(other, 'save'); }
        if (op.startsWith('import')) { store(op === 'import' ? items.concat({ text: '同期で届いた', at: 4 }) : items.slice(0, 1)); panel.dispatchEvent(new CustomEvent('agent-memory-imported')); }
        const setItem = Storage.prototype.setItem;
        if (op === 'clear-failed') Storage.prototype.setItem = () => { throw new Error('quota'); };
        if (op.startsWith('clear')) press(panel, 'clear');
        Storage.prototype.setItem = setItem;
        if (op === 'clear-failed') panel.querySelector('#memory-enabled').click();
        const drafts = [...list.querySelectorAll('textarea')].map(t => t.value), rows = list.children.length, unsaved = panel.agentUnsaved();
        // 残った書きかけは、そのまま保存・キャンセルできる
        if (op === 'delete') press(mine, 'save'); else if (op === 'add') press(mine, 'cancel'); else if (op === 'import-gone') press(mine, 'save');
        const saved = JSON.parse(localStorage.getItem('magi_memory_v1')).items.map(it => it.text), left = list.querySelectorAll('textarea').length;
        closeAgentPanels(); localStorage.removeItem('magi_memory_v1');
        return { drafts, rows, unsaved, saved, left };
      }, { op, items });
      const kept = { drafts: ['書きかけ'], unsaved: true };
      assert.deepEqual(got, {
        delete: { ...kept, rows: 2, saved: ['書きかけ', '朝が苦手'], left: 0 },
        add: { ...kept, rows: 4, saved: ['猫を飼っている', 'コーヒーが好き', '朝が苦手', '新しいこと'], left: 0 },
        toggle: { ...kept, rows: 3, saved: ['猫を飼っている', 'コーヒーが好き', '朝が苦手'], left: 1 },
        'save-other': { ...kept, rows: 3, saved: ['猫が2匹', 'コーヒーが好き', '朝が苦手'], left: 1 },
        import: { ...kept, rows: 4, saved: ['猫を飼っている', 'コーヒーが好き', '朝が苦手', '同期で届いた'], left: 1 },
        'import-gone': { ...kept, rows: 2, saved: ['猫を飼っている'], left: 0 },
        clear: { drafts: [], unsaved: false, rows: 0, saved: [], left: 0 },
        'clear-failed': { ...kept, rows: 3, saved: ['猫を飼っている', 'コーヒーが好き', '朝が苦手'], left: 1 },
      }[op], `${name} memory draft: ${op}`);
    }

    // 旧Workerが @人格名 の質問に通常回答を返した履歴では、送れない「モードを選んで再生成」を出さない。［もう一度］は残す
    for (const [question, offered] of [['@MELCHIOR-1 旧版の質問', false], ['旧版の通常の質問', true]]) {
      const menu = await page.evaluate(question => {
        agentHistory = [{ role: 'user', content: question }, { role: 'assistant', content: '旧版の通常回答', mid: 'old-' + question.length }];
        renderHistoryToLog(agentHistory);
        const reply = [...document.querySelectorAll('.agent-turn')].at(-1).querySelector('.agent-reply');
        return { acts: agentMenuItems(reply, false).map(it => it.act), retry: !!agentRetryFor(reply) };
      }, question);
      assert.equal(menu.acts.includes('retry-mode'), offered, name + ' ' + question + ' ' + menu.acts);
      assert.equal(menu.retry, true, name + ' ' + question + ' try again');
    }

    // 先頭の @ で人格の候補を出す。名前・役割の頭で絞り、キー・クリックで「@人格名 」を入れる。どれも送信しない
    {
      const mention = page.locator('#agent-mention'), options = mention.locator('[role="option"]');
      const sentBefore = bodies.length;
      await input.fill(''); await input.focus(); await input.pressSequentially('@');
      assert.equal(await mention.isVisible(), true, name + ' mention list');
      assert.deepEqual(await options.evaluateAll(list => list.map(el => el.dataset.codename)), ['MELCHIOR-1', 'BALTHASAR-2', 'CASPER-3']);
      assert.equal(await input.getAttribute('aria-expanded'), 'true');
      assert.equal(await options.nth(1).locator('.agent-mention-role').textContent(), label('人間主義者', 'Humanist'));
      await input.pressSequentially('ba');
      assert.deepEqual(await options.evaluateAll(list => list.map(el => el.dataset.codename)), ['BALTHASAR-2'], name + ' filter by name');
      await input.press('Enter');
      assert.equal(await input.inputValue(), '@BALTHASAR-2 ', name + ' enter inserts');
      assert.equal(await mention.isVisible(), false);
      assert.equal(await modeLabel(), label('個別', 'Direct'), name + ' direct label after insert');
      // 役割の頭でも絞れ、↓ で選んで Tab で入れる。カーソルの後ろの打ちかけも置き換える
      await input.fill('@str'); await input.press('End'); await input.dispatchEvent('input');
      assert.deepEqual(await options.evaluateAll(list => list.map(el => el.dataset.codename)), ['CASPER-3'], name + ' filter by role');
      await input.fill('@ 相談'); await input.evaluate(el => { el.setSelectionRange(1, 1); el.dispatchEvent(new Event('input')); });
      await input.press('ArrowDown'); await input.press('Tab');
      assert.equal(await input.inputValue(), '@BALTHASAR-2 相談', name + ' arrow + tab keeps the rest');
      // Esc で閉じ、文字を変えるとまた出す。クリックでも入れる
      await input.fill(''); await input.pressSequentially('@m');
      await input.press('Escape');
      assert.equal(await mention.isVisible(), false, name + ' escape closes');
      assert.equal(await input.inputValue(), '@m');
      await input.pressSequentially('e');
      assert.equal(await mention.isVisible(), true, name + ' reopens after typing');
      await options.first().click();
      assert.equal(await input.inputValue(), '@MELCHIOR-1 ', name + ' click inserts');
      assert.equal(await input.evaluate(el => document.activeElement === el && el.selectionStart), '@MELCHIOR-1 '.length);
      // 書いてある文の先頭に @ を足して選んでも、後ろの文は消さない
      await input.fill('Hello there'); await input.evaluate(el => { el.focus(); el.setSelectionRange(0, 0); });
      await page.keyboard.type('@');
      assert.equal(await mention.isVisible(), true, name + ' list before existing text');
      await input.press('Enter');
      assert.equal(await input.inputValue(), '@MELCHIOR-1 Hello there', name + ' keeps existing text');
      // 先頭でない @・名前の後に空白がある・候補が無い名前では出さない
      for (const text of ['質問 @', '@MELCHIOR-1 質問', '@zzz']) {
        await input.fill(text); await input.dispatchEvent('input');
        assert.equal(await mention.isVisible(), false, name + ' no list for ' + text);
      }
      await input.fill(''); await input.blur();
      assert.equal(bodies.length, sentBefore, name + ' mention never sends');
    }

    // サイドメニューの行には ⋯・ゴミ箱を出さず、右クリックでピン留め・名前を変更・未読にする・削除を出す。
    // 未読は太字と点で示し、開くと外れる。削除は同じ項目をもう一度押したときだけ消す
    {
      await page.locator('#btn-history-agent').click();
      const rows = page.locator('.session-item, .agent-history-row');
      await rows.first().waitFor();
      assert.equal(await page.locator('#agent-history-list .session-item button, #agent-history-list .agent-history-row button').evaluateAll(list => list.filter(b => !b.matches('.session-load, .btn-load-session')).length), 0, name + ' no row buttons');
      assert.equal(await page.locator('.chat-options, .session-del, .btn-delete-session').count(), 0);
      const ids = await rows.evaluateAll(list => list.map(el => el.dataset.id));
      const current = await page.evaluate(() => currentSessionId);
      const other = ids.find(id => id !== current);
      assert.ok(other && ids.length >= 2, name + ' two saved chats');
      const row = id => page.locator('#agent-history-list [data-id="' + id + '"]').first();
      const originalSize = page.viewportSize();
      await page.setViewportSize({ width: name === 'home' ? width : 390, height: 270 });
      const sheet = page.locator('.agent-drawer-sheet');
      assert.ok(await sheet.evaluate(el => el.scrollHeight > el.clientHeight), name + ' short drawer scrolls');
      const bottomRow = rows.last().locator('button').first();
      await bottomRow.scrollIntoViewIfNeeded();
      assert.ok(await bottomRow.evaluate(el => {
        const r = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }), name + ' last chat reachable');
      await page.setViewportSize(originalSize);
      const openMenu = async id => { await row(id).locator('.session-load, .btn-load-session').click({ button: 'right' }); await page.locator('.prompt-menu').waitFor(); };
      const menuLabels = () => page.locator('.prompt-menu [data-menu]').evaluateAll(list => list.map(b => b.dataset.menu + ':' + b.textContent.trim()));
      await openMenu(other);
      const labels = await menuLabels();
      assert.deepEqual(labels.map(l => l.split(':')[0]), ['chat-pin', 'chat-rename', 'chat-unread', 'chat-delete'], name + ' chat menu');
      assert.deepEqual(labels.slice(1).map(l => l.split(':')[1]), [label('名前を変更', 'Rename'), label('未読にする', 'Mark as unread'), label('削除', 'Delete')]);
      assert.match(labels[0], ja ? /^chat-pin:ピン留め(を外す)?$/ : /^chat-pin:(Pin|Unpin)$/);
      await page.locator('.prompt-menu [data-menu="chat-unread"]').click();
      assert.ok(await row(other).evaluate(el => el.contains(document.activeElement)), name + ' unread restores focus');
      assert.equal(await page.locator('.prompt-menu').count(), 0);
      assert.equal(await row(other).evaluate(el => el.classList.contains('is-unread') && !!el.querySelector('.chat-unread-dot')), true, name + ' unread mark');
      assert.equal(await page.evaluate(id => agentStoredSessions().find(s => s.id === id).unread, other), true);
      await openMenu(other);
      assert.ok((await menuLabels()).includes('chat-unread:' + label('既読にする', 'Mark as read')));
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('.prompt-menu').count(), 0);
      // 開くと既読になる（一覧の並びは変えない）
      await row(other).locator('.session-load, .btn-load-session').click();
      await until(async () => (await page.evaluate(() => currentSessionId)) === other, name + ' opened unread chat');
      assert.equal(await page.evaluate(id => agentStoredSessions().find(s => s.id === id).unread, other), undefined, name + ' opening marks read');
      await page.locator('#btn-history-agent').click(); await rows.first().waitFor();
      // 開く前の会話が未保存なら、切り替えでそれが保存されて1行増える。元の行の並びは変えない
      const afterIds = await rows.evaluateAll(list => list.map(el => el.dataset.id));
      assert.deepEqual(afterIds.filter(id => ids.includes(id)), ids, name + ' order kept');
      assert.equal(await row(other).evaluate(el => el.classList.contains('is-unread')), false);
      // 削除は2段階。1回目は文言が替わるだけで消さない
      const victim = ids.find(id => id !== other);
      await openMenu(victim);
      const del = page.locator('.prompt-menu [data-menu="chat-delete"]');
      await del.click();
      assert.equal(await page.locator('.prompt-menu').count(), 1, name + ' first delete keeps menu');
      assert.equal((await del.textContent()).trim(), label('もう一度押して削除', 'Press again to delete'));
      assert.equal(await rows.count(), afterIds.length);
      await del.click();
      await until(async () => (await rows.count()) === afterIds.length - 1, name + ' deleted');
      assert.equal(await page.evaluate(id => agentStoredSessions().some(s => s.id === id), victim), false);
      // 右クリックで開いたメニューは、行の上を押しても閉じ、その押下で会話を開かない
      await openMenu(other);
      const before = await page.evaluate(() => currentSessionId);
      await row(other).locator('.session-load, .btn-load-session').click();
      assert.equal(await page.locator('.prompt-menu').count(), 0);
      assert.equal(await page.locator('#agent-history-panel').count(), 1, name + ' outside press only closes the menu');
      assert.equal(await page.evaluate(() => currentSessionId), before);
      // キーボード（メニューキー・Shift+F10）で開いたら先頭の項目へフォーカスする。Chrome は要素の位置を座標に入れるので、座標付きで送る。
      // Tab・Esc はメニューだけを閉じ、フォーカスを行へ返す（引き出しは開いたまま）
      const load = row(other).locator('.session-load, .btn-load-session');
      const keyMenu = async () => {
        await load.focus();
        await load.evaluate(el => { const r = el.getBoundingClientRect(); el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 12, clientY: r.top + 12 })); });
        await page.locator('.prompt-menu').waitFor();
      };
      const focusedMenu = () => page.evaluate(() => document.activeElement && document.activeElement.dataset.menu);
      for (const key of ['Tab', 'Escape']) {
        await keyMenu();
        assert.equal(await focusedMenu(), 'chat-pin', name + ' keyboard opens with focus (' + key + ')');
        await page.keyboard.press('ArrowDown');
        assert.equal(await focusedMenu(), 'chat-rename');
        await page.keyboard.press(key);
        assert.equal(await page.locator('.prompt-menu').count(), 0, name + ' ' + key + ' closes the menu');
        assert.equal(await load.evaluate(el => el === document.activeElement), true, name + ' ' + key + ' returns focus to the row');
        assert.equal(await page.locator('#agent-history-panel').count(), 1, name + ' ' + key + ' keeps the drawer');
      }
      await page.locator('#agent-history-panel .agent-panel-close, #agent-history-panel .agent-page-back').first().click();
    }

    await page.locator('#btn-history-agent').click(); await page.locator('#btn-reset').click();
    if (name === 'app-320') await page.setViewportSize({ width, height: 565 });
    const header = await page.locator('#agentdock-header, #bar').boundingBox();
    // PC のトップページは、下端が隣のパンくず（22px）の中央に来る 46px。スマホの幅とアプリは 48px
    assert.equal(header.height, name === 'home' && width >= 768 ? 46 : 48, name + ' header height');
    for (const id of ['settings', 'about']) {
      await page.locator('#btn-more-agent').click();
      await page.locator('#btn-' + id + '-agent').click();
      await page.locator('.agent-info-page:visible').evaluate(panel => Promise.all(panel.getAnimations().map(a => a.finished)));
      const head = await page.locator('.agent-page-head:visible').boundingBox();
      assert.equal(head.y, header.y);
      assert.equal(head.height, header.height);
      await page.locator('.agent-page-back:visible').click();
    }
    const starters = page.locator('.magi-starters');
    assert.equal(await starters.locator('.magi-starter:visible').count(), 2, name + ' main examples');
    const debate = starters.locator('.magi-starter:visible[data-starter-mode="debate"]');
    await debate.click();
    assert.equal(await input.inputValue(), await debate.locator('.magi-starter-prompt').textContent());
    assert.equal(await modeLabel(), label('討議', 'Debate'));
    const vote = starters.locator('.magi-starter:visible[data-starter-mode="vote"]');
    await vote.click();
    assert.equal(await input.inputValue(), await vote.locator('.magi-starter-prompt').textContent());
    assert.equal(await modeLabel(), label('採決', 'MAGI'));
    // 人格を指名する例（@BALTHASAR-2）は「ほかの質問例」の中に入れる
    const persona = starters.locator('.magi-starter').filter({ hasText: '@BALTHASAR-2' });
    assert.equal(await persona.isVisible(), false, name + ' persona example is under More examples');
    assert.equal(await starters.locator('details .magi-starter').count(), 5);
    await starters.locator('summary').click();
    assert.equal(await starters.locator('.magi-starter:visible').count(), 7);
    await persona.click();
    assert.match(await input.inputValue(), /^@BALTHASAR-2 /);
    const site = starters.locator('.magi-starter').filter({ hasText: /Search tk\.st|サイト内を探す/ });
    const sitePrompt = await site.locator('.magi-starter-prompt').textContent();
    assert.match(sitePrompt, /tk\.st.*PDF/);
    await site.click();
    assert.equal(await input.inputValue(), sitePrompt);
    await input.fill('Keep this draft');
    await site.click();
    assert.equal(await input.inputValue(), 'Keep this draft');
    assert.equal(bodies.length, prevBodies + 1, name + ' examples do not send');
    assert.deepEqual(errors, [], name);
    await context.close();
    checked++;
  }
  // ?magi=full で開くと、トップページでも最初から MAGI だけの全画面になる。ボタンで戻せ、URL の指定はターミナルの操作でも消えない
  for (const width of [1280, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 800 }, locale: 'ja-JP', serviceWorkers: 'block' });
    const page = await context.newPage(), errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(() => localStorage.setItem('st-analytics', 'off'));
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) { await route.fulfill({ status: 204, body: '' }); return; }
      await route.continue();
    });
    await page.goto(origin + '/?magi=full', { waitUntil: 'domcontentloaded' });
    const expand = page.locator('#btn-expand-agent'), dock = page.locator('#agentdock');
    await until(async () => (await expand.getAttribute('aria-pressed')) === 'true', width + ' full page on load');
    // スマホ幅はドックが横から滑り込むので、動きが止まってから測る
    await until(async () => { const box = await dock.boundingBox(); return box && Math.round(box.x) === 0; }, width + ' dock slid in');
    const box = await dock.boundingBox();
    assert.deepEqual([Math.round(box.x), Math.round(box.y), Math.round(box.width), Math.round(box.height)], [0, 0, width, 800], width + ' dock fills the page');
    assert.equal(await page.locator('#editor-group').isVisible(), false, width + ' editor hidden');
    assert.ok(await page.locator('#agent-input').isVisible(), width + ' input visible');
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 1500)));
    assert.equal(await expand.getAttribute('aria-pressed'), 'true', width + ' stays full after boot');
    assert.equal(new URL(page.url()).search, '?magi=full', width + ' param kept');
    await expand.click();
    assert.equal(await expand.getAttribute('aria-pressed'), 'false', width + ' restore');
    assert.deepEqual(errors, [], width + ' full page errors');
    await context.close();
    checked++;
  }
  console.log(`ok: ${checked} screens`);
} finally {
  await browser.close();
  server.close();
}
