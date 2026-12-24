// 端末内の保存の強化（magi-app/端末保存強化設計書.md）の実画面。トップページ（1280px、tk.st 以外の場所＝インスクリプション相当）とアプリ（390px）で確かめる。
// AI・計測・外部への通信はしない（/magi2 は模擬、外部は 204）。
// - 旧形式（localStorage）の会話を IndexedDB へ移し、元の localStorage を残す
// - 消されにくい保存は読み込み直後には求めず、設定画面を開いた後に1回だけ求める。結果を表示し、未許可なら再び求めるボタンを出す
// - 書き出しは version 2（schema・アプリの版・設定・除いた画像の数）。画像・一時チャット・内部の印を含めない
// - 別の環境で読み込むと会話と設定が戻る。同じファイルの再読み込みは何もしない。新しい方は確認して置き換え、確認を取り消すと何も変えない
// - 壊れた・未知の版・発言の欠けた・大きすぎるファイルは、確認を出さず何も変えずに断る
// node .github/scripts/test-magi-history-transfer-browser.mjs [リポジトリのパス]
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve, extname, sep } from 'node:path';
import { chromium } from 'playwright';

const root = resolve(process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : '.');
const out = resolve(root, 'workers/.wrangler/magi-history-transfer'); mkdirSync(out, { recursive: true });
const server = createServer((req, res) => {
  let path = new URL(req.url, 'http://localhost').pathname; if (path.endsWith('/')) path += 'index.html';
  const file = resolve(root, '.' + path);
  if (!file.startsWith(root + sep) || !existsSync(file)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': ({ '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css', '.json': 'application/json' })[extname(file)] || 'application/octet-stream' });
  res.end(readFileSync(file));
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const origin = 'http://127.0.0.1:' + server.address().port;
const browser = await chromium.launch({ headless: true });
let checked = 0;
const ok = (cond, label) => { assert.ok(cond, label); checked++; };
const eq = (a, b, label) => { assert.deepEqual(a, b, label); checked++; };
const personal = JSON.stringify({ version: 1, enabled: true, preferred_name: '転送さん', custom_instructions: '短く' });

async function open(name, path, width, seed) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, locale: 'ja-JP', serviceWorkers: 'block', acceptDownloads: true });
  await context.addInitScript(({ seed, personal }) => {
    localStorage.setItem('st-analytics', 'off'); localStorage.setItem('lang', 'ja'); sessionStorage.setItem('magi_transport', 'sse');
    if (seed && !localStorage.getItem('transfer-seeded')) {
      localStorage.setItem('transfer-seeded', '1');
      const image = [{ role: 'user', content: [{ type: 'text', text: '画像の質問' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,BASE64CANARY' } }] }, { role: 'assistant', content: '画像の答え' }];
      const plain = [{ role: 'user', content: '文字の質問' }, { role: 'assistant', content: '文字の答え' }];
      localStorage.setItem('magi_saved_sessions', JSON.stringify([{ id: 'session_Y', title: 'Y-TITLE', timestamp: 2000, history: plain }, { id: 'session_X', title: 'X-TITLE', timestamp: 1000, history: image }]));
      localStorage.setItem('magi_current_history', JSON.stringify(plain)); localStorage.setItem('magi_current_session_id', 'session_Y'); localStorage.setItem('magi_current_title', 'Y-TITLE');
      localStorage.setItem('magi_personalization_v1', personal); localStorage.setItem('magi_location_enabled', '0');
    }
    // 消されにくい保存の許可を模擬し、呼ばれた回数を数える
    window.persistCalls = 0; window.persistResult = false; window.persistGranted = false;
    Object.defineProperty(navigator.storage, 'persist', { configurable: true, value: async () => { window.persistCalls++; window.persistGranted = window.persistResult; return window.persistResult; } });
    Object.defineProperty(navigator.storage, 'persisted', { configurable: true, value: async () => window.persistGranted });
  }, { seed, personal });
  const page = await context.newPage(), errors = [], posts = [], dialogs = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => { dialogs.push(d.message()); if (page.dialogAnswer === false) d.dismiss(); else d.accept(); });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url()), headers = { 'Access-Control-Allow-Origin': origin };
    if (route.request().method() !== 'GET') posts.push(url.href);
    if (url.pathname === '/magi2/models') { await route.fulfill({ json: { personas: {}, synthesizer: {}, features: { speech: false } }, headers }); return; }
    if (url.pathname === '/magi2/usage') { await route.fulfill({ json: { used: 1, limit: 60, day: '2026-12-06', resets_at: '2026-12-07T00:00:00Z', global_full: false }, headers }); return; }
    if (url.origin !== origin) { await route.fulfill({ status: 204, body: '' }); return; }
    await route.continue();
  });
  await page.goto(origin + path, { waitUntil: 'domcontentloaded' });
  if (name === 'home' && !(await page.locator('#agentdock:not(.collapsed)').count())) await page.locator('#btn-toggle-agent').click();
  await page.waitForFunction(() => window.webHistory && webHistory.loaded);
  return { context, page, errors, posts, dialogs };
}
async function openSettings(page) {
  await page.locator('#btn-more-agent').click(); await page.locator('#btn-settings-agent').click(); await page.locator('#history-export').waitFor();
}
const stored = page => page.evaluate(() => agentStoredSessions().map(s => s.id + ':' + s.title + ':' + s.timestamp).sort());
const snapshot = page => page.evaluate(() => JSON.stringify({ sessions: agentStoredSessions(), local: Object.fromEntries(Object.keys(localStorage).sort().map(k => [k, localStorage.getItem(k)])) }));
async function importFile(page, name, body) {
  const before = (await page.locator('#history-storage-status').innerText());
  await page.locator('#history-import-file').setInputFiles({ name, mimeType: 'application/json', buffer: Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) });
  await page.waitForFunction(prev => document.querySelector('#history-storage-status').textContent !== prev, before);
  return page.locator('#history-storage-status').innerText();
}

try {
  for (const [name, path, width] of [['home', '/', 1280], ['app', '/magi-app/www/', 390]]) {
    // 1. 移行：IndexedDB へ移し、元の localStorage は残す。読み込み直後には消されにくい保存を求めない
    const a = await open(name, path, width, true);
    eq(await stored(a.page), ['session_X:X-TITLE:1000', 'session_Y:Y-TITLE:2000'], name + ': 旧形式の会話を開ける');
    eq(await a.page.evaluate(() => [webHistory.mode, localStorage.getItem('magi_history_store'), JSON.parse(localStorage.getItem('magi_saved_sessions')).length]), ['idb', 'idb1', 2], name + ': IndexedDB へ移し、原本を残す');
    eq(await a.page.evaluate(() => persistCalls), 0, name + ': 読み込み直後には求めない');

    // 2. 設定画面を開いた後に1回だけ求め、結果と再び求めるボタンを出す
    await openSettings(a.page);
    await a.page.waitForFunction(() => document.querySelector('#history-persist-status').textContent.length > 0);
    eq(await a.page.evaluate(() => persistCalls), 1, name + ': 設定画面を開いた後に1回求める');
    ok(/会話の保護：オフ|off/.test(await a.page.locator('#history-persist-status').innerText()), name + ': 未許可を表示し書き出しを勧める');
    ok(await a.page.locator('#history-persist').isVisible(), name + ': 未許可なら求め直すボタンを出す');
    await a.page.evaluate(() => { window.persistResult = true; });
    await a.page.locator('#history-persist').click();
    await a.page.waitForFunction(() => /会話の保護：オン|on\./.test(document.querySelector('#history-persist-status').textContent));
    ok(await a.page.locator('#history-persist').isHidden(), name + ': 許可されたらボタンを隠す');
    eq(await a.page.evaluate(() => persistCalls), 2, name + ': ボタンで求め直す');

    // 3. 書き出し：version 2。画像・内部の印を含めず、設定と除いた画像の数を書く
    const download = a.page.waitForEvent('download'); await a.page.locator('#history-export').click();
    const file = resolve(out, name + '-export.json'); await (await download).saveAs(file);
    const exported = JSON.parse(readFileSync(file, 'utf8')), text = JSON.stringify(exported);
    eq([exported.schema, exported.version, exported.app], ['magi-history', 2, await a.page.evaluate(() => agentAppVersion())], name + ': 形式・版・アプリの版');
    ok(exported.app.length > 0, name + ': アプリの版を書く');
    eq(exported.sessions.map(s => s.id).sort(), ['session_X', 'session_Y'], name + ': 会話をすべて書き出す');
    ok(!text.includes('BASE64CANARY') && !text.includes('image_url') && exported.omitted.images === 1, name + ': 画像を除き、数を書く');
    ok(exported.settings.magi_personalization_v1 === personal && exported.settings.magi_location_enabled === '0', name + ': 設定を書き出す');
    ok(!text.includes('magi_history_store') && !text.includes('persist') && !text.includes('transfer-seeded'), name + ': 内部の印・関係のない項目を書かない');
    eq(a.posts, [], name + ': 書き出しまでに送信しない');
    eq(a.errors, [], name + ': 画面のエラーなし');
    await a.context.close();

    // 4. 別の環境で読み込む：会話と設定が戻る
    const b = await open(name, path, width, false);
    eq(await stored(b.page), [], name + ': 読み込む前は空');
    await openSettings(b.page);
    ok(/読み込みました|Imported/.test(await importFile(b.page, 'export.json', readFileSync(file))), name + ': 読み込みを知らせる');
    ok(/追加する会話：2|New chats: 2/.test(b.dialogs.at(-1)) && /画像はファイルに含まれていません|Images are not/.test(b.dialogs.at(-1)), name + ': 確認に件数と画像の注記を出す');
    eq(await stored(b.page), ['session_X:X-TITLE:1000', 'session_Y:Y-TITLE:2000'], name + ': 会話が戻る');
    eq(await b.page.evaluate(() => JSON.parse(localStorage.getItem('magi_personalization_v1'))), { version: 1, enabled: true, preferred_name: '', custom_instructions: '短く' }, name + ': 設定が戻る（名前はアカウントで決めるので読み込まない）');
    ok(await b.page.evaluate(() => agentStoredSessions().find(s => s.id === 'session_X').history[0].content.some(p => p.text === '[Image omitted]')), name + ': 画像の位置は文字で残る');
    eq((await b.page.evaluate(() => new Promise(r => { const q = indexedDB.open('magi-history'); q.onsuccess = () => { const t = q.result.transaction('sessions').objectStore('sessions').getAllKeys(); t.onsuccess = () => r(t.result.sort()); }; }))), ['session_X', 'session_Y'], name + ': IndexedDB に保存する');

    // 5. 同じファイルをもう一度：確認を出さず、何もしない
    const dialogCount = b.dialogs.length;
    ok(/新しい会話・設定はありませんでした|No new chats/.test(await importFile(b.page, 'export.json', readFileSync(file))), name + ': 同じ内容は読み込まない');
    eq(b.dialogs.length, dialogCount, name + ': 確認を出さない');

    // 6. 新しい方は確認して置き換える。確認を取り消すと何も変えない
    const newer = structuredClone(exported);
    newer.sessions.find(s => s.id === 'session_X').timestamp = 5000; newer.sessions.find(s => s.id === 'session_X').title = 'X-NEW';
    newer.sessions.push({ id: 'session_Z', title: 'Z-TITLE', timestamp: 3000, history: [{ role: 'user', content: 'Z' }, { role: 'assistant', content: 'Z答' }] });
    const kept = await snapshot(b.page), asked = b.dialogs.length;
    b.page.dialogAnswer = false;
    await b.page.locator('#history-import-file').setInputFiles({ name: 'newer.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(newer)) });
    await b.page.waitForFunction(() => true).then(() => new Promise(r => { const t = setInterval(() => { if (b.dialogs.length > asked) { clearInterval(t); r(); } }, 20); }));
    await b.page.waitForTimeout(300);
    eq(await snapshot(b.page), kept, name + ': 確認を取り消すと何も変えない');
    b.page.dialogAnswer = true;
    await importFile(b.page, 'newer.json', newer);
    ok(/追加する会話：1|New chats: 1/.test(b.dialogs.at(-1)) && /新しい内容で置き換える会話：1|newer versions: 1/.test(b.dialogs.at(-1)), name + ': 確認に追加と置き換えの数を出す');
    eq(await stored(b.page), ['session_X:X-NEW:5000', 'session_Y:Y-TITLE:2000', 'session_Z:Z-TITLE:3000'], name + ': 新しい方で置き換え、追加する');
    const older = structuredClone(newer); older.sessions.find(s => s.id === 'session_X').timestamp = 10; older.sessions.find(s => s.id === 'session_X').title = 'X-OLD';
    ok(/新しい会話・設定はありませんでした|No new chats/.test(await importFile(b.page, 'older.json', older)), name + ': 古い方では置き換えない');

    // 7. 壊れた・未知の版・発言の欠けた・大きすぎるファイルは、確認を出さず何も変えずに断る
    const before = await snapshot(b.page), count = b.dialogs.length;
    const broken = structuredClone(exported); broken.sessions.push({ id: 'session_BAD', title: 'BAD', timestamp: 9, history: [{ role: 'hacker', content: 'x' }] });
    const badId = structuredClone(exported); badId.sessions.push({ id: '../escape', title: 'BAD', timestamp: 9, history: [] });
    for (const [label, body, pattern] of [['壊れた JSON', '{"version":2,', /壊れて|damaged/], ['未知の版', { schema: 'magi-history', version: 3, sessions: [] }, /読めない形式|this app can read/],
      ['発言の欠け', broken, /壊れて|damaged/], ['ID の形', badId, /壊れて|damaged/], ['大きすぎる', Buffer.alloc(20 * 1048576 + 1, 32), /大きすぎ|too large/],
      ['会話の数', { schema: 'magi-history', version: 2, sessions: Array.from({ length: 1001 }, (_, i) => ({ id: 's' + i, timestamp: i, title: '', history: [] })) }, /多すぎる|too many/]]) {
      { const got = await importFile(b.page, "bad.json", body); if (!pattern.test(got)) console.log(label, JSON.stringify(got)); ok(pattern.test(got), name + ": " + label + "を断る"); }
      await b.page.locator('#history-storage-status').evaluate(el => { el.textContent = ''; });
    }
    eq(await snapshot(b.page), before, name + ': 断ったファイルで何も変えない');
    eq(b.dialogs.length, count, name + ': 断るときは確認を出さない');
    eq(b.posts, [], name + ': 読み込みでも送信しない');
    eq(b.errors, [], name + ': 画面のエラーなし');
    await b.context.close();
  }
  console.log(`history transfer: ${checked} checks passed`);
} finally {
  await browser.close(); server.close();
}
