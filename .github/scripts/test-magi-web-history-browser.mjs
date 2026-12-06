// MAGI の Web/PWA・トップページの「保存した会話」の保存窓口（magi-app/www/web-history.js）を、本物の Chromium の IndexedDB で確かめる。
// 設計は magi-app/端末保存強化設計書.md。AI・計測・外部への通信はしない。
// - localStorage の旧形式を IndexedDB へ移し、元の localStorage は消さない。一時チャットは移さない
// - 切り替え後は読み込み前から窓口を使い、読み込み前に書いた会話を消したとみなさない
// - 古い版のタブが書いた会話は差分だけ取り込み、同じ ID の違う中身は別の ID で両方残す。削除した会話は書き戻しでも復活させない
// - 新しいタブ同士は会話ごとに書き、別のタブの変更を読み直す。全削除の後も古い会話を復活させない
// - 移行の途中で元の localStorage が変わったら取り込み直す。排他（Web Locks）が無い環境は移行を延期する。切り替え後に IndexedDB が無ければ古い保存へ書かない
// node .github/scripts/test-magi-web-history-browser.mjs [リポジトリのパス]
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from 'playwright';

const root = resolve(process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : '.');
const script = readFileSync(resolve(root, 'magi-app/www/web-history.js'), 'utf8');
const server = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<!DOCTYPE html><meta charset="utf-8"><title>wh</title><script>' + script.replaceAll('</script', '<\\/script') + '</script>');
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const origin = 'http://127.0.0.1:' + server.address().port;
const browser = await chromium.launch({ headless: true });
let checked = 0;
const ok = (cond, label) => { assert.ok(cond, label); checked++; };
const eq = (a, b, label) => { assert.deepEqual(a, b, label); checked++; };
// ページの中で窓口を作る。clean は画面の cleanHistory と同じく、物でなければ捨てる。
const setup = `window.made = (opts) => {
  window.changes = [];
  return MagiWebHistory.create(Object.assign({ legacy: localStorage, indexedDB: window.indexedDB, locks: navigator.locks,
    clean: s => (s && typeof s === 'object' && Array.isArray(s.history) ? Object.assign({}, s, { history: s.history.filter(h => h && typeof h.role === 'string') }) : null),
    onChange: ids => window.changes.push(ids), onError: e => (window.errors = window.errors || []).push(String(e && e.message || e)) }, opts || {}));
};
window.idbAll = () => new Promise((res, rej) => { const r = indexedDB.open('magi-history'); r.onsuccess = () => { const db = r.result;
  const tx = db.transaction(['sessions', 'meta'], 'readonly'); const a = tx.objectStore('sessions').getAll(); const m = tx.objectStore('meta').get('state');
  tx.oncomplete = () => { db.close(); res({ sessions: a.result.map(s => s.id).sort(), meta: m.result }); }; tx.onerror = () => rej(tx.error); }; r.onerror = () => rej(r.error); });`;
const s = (id, t, text) => ({ id, timestamp: t, title: id, history: [{ role: 'user', content: text || id }, { role: 'assistant', content: 'ok' }] });
const until = async (page, fn, label) => { for (let i = 0; i < 200; i++) { if (await page.evaluate(fn)) return; await new Promise(r => setTimeout(r, 20)); } throw new Error('timeout: ' + label); };

try {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(origin + '/');
  await page.evaluate(setup);

  // 1. 移行：一時チャットと壊れた行は移さず、元の localStorage はそのまま残す
  const legacy = [s('session_1', 3000, '画像つき'), s('session_2', 2000), { id: 'temporary_9', mode: 'temporary', timestamp: 1, history: [] }, 'broken', s('session_3', 1000)];
  legacy[0].history[0] = { role: 'user', content: [{ type: 'text', text: '見て' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] };
  await page.evaluate(rows => localStorage.setItem('magi_saved_sessions', JSON.stringify(rows)), legacy);
  const before = await page.evaluate(() => localStorage.getItem('magi_saved_sessions'));
  const r1 = await page.evaluate(async () => { window.h = made(); const r = await h.init(); return { r, mode: h.mode, ids: h.sessions().map(x => x.id), flag: localStorage.getItem('magi_history_store') }; });
  eq(r1, { r: true, mode: 'idb', ids: ['session_1', 'session_2', 'session_3'], flag: 'idb1' }, '移行して新しい順に並べる');
  eq(await page.evaluate(() => localStorage.getItem('magi_saved_sessions')), before, '元の localStorage を消さない');
  eq((await page.evaluate(() => idbAll())).sessions, ['session_1', 'session_2', 'session_3'], 'IndexedDB に会話ごとに書く');
  ok((await page.evaluate(() => h.sessions()[0].history[0].content[1].image_url.url)) === 'data:image/png;base64,AAAA', '画像の data URL も保つ');

  // 2. 開き直し：読み込み前から窓口を使い、読み込み前に書いた会話を消したとみなさない
  await page.reload(); await page.evaluate(setup);
  const r2 = await page.evaluate(async () => {
    window.h = made();
    const early = { active: h.active, loaded: h.loaded, count: h.sessions().length };
    const p = h.init();
    h.setSessions([{ id: 'session_4', timestamp: 4000, title: 'new', history: [{ role: 'user', content: 'early' }] }]);
    await p; await h.flush();
    return { early, ids: h.sessions().map(x => x.id), legacy: localStorage.getItem('magi_saved_sessions') };
  });
  eq(r2.early, { active: true, loaded: false, count: 0 }, '切り替え済みは読み込み前から窓口を使う');
  eq(r2.ids, ['session_4', 'session_1', 'session_2', 'session_3'], '読み込み前に書いた会話と読み込んだ会話を重ねる');
  eq(r2.legacy, before, '切り替え後は元の localStorage へ書かない');
  eq((await page.evaluate(() => idbAll())).sessions, ['session_1', 'session_2', 'session_3', 'session_4'], '読み込み前の会話も保存する');

  // 3. 古い版のタブの書き込み：新しい会話は取り込み、同じ ID の違う中身は別の ID で両方残す。取り込み済みは繰り返さない
  const oldTab = JSON.parse(before); oldTab.unshift(s('session_old', 5000)); oldTab[1] = s('session_1', 3500, '旧タブで続けた');
  await page.evaluate(rows => localStorage.setItem('magi_saved_sessions', JSON.stringify(rows)), oldTab);
  await page.evaluate(() => h.importLegacy());
  const r3 = await page.evaluate(() => h.sessions().map(x => x.id + (x.legacy_conflict ? '!' : '')));
  ok(r3.includes('session_old'), '古いタブの新しい会話を取り込む');
  ok(r3.includes('session_1') && r3.some(id => id.startsWith('session_1_legacy_') && id.endsWith('!')), '同じ ID の違う中身は両方残す');
  const count3 = r3.length;
  await page.evaluate(() => h.importLegacy());
  eq(await page.evaluate(() => h.sessions().length), count3, '取り込み済みの内容は再び取り込まない');

  // 4. 削除：削除の印を付け、元の localStorage からも取り除く。古いタブが書き戻しても復活させない
  await page.evaluate(async () => { h.setSessions(h.sessions().filter(x => x.id !== 'session_old')); await h.flush(); });
  ok(!(await page.evaluate(() => idbAll())).sessions.includes('session_old'), 'IndexedDB から消す');
  ok(!(await page.evaluate(() => JSON.parse(localStorage.getItem('magi_saved_sessions')).some(x => x && x.id === 'session_old'))), '元の localStorage からも取り除く');
  await page.evaluate(rows => localStorage.setItem('magi_saved_sessions', JSON.stringify(rows)), oldTab);
  await page.evaluate(() => h.importLegacy());
  ok(!(await page.evaluate(() => h.sessions().some(x => x.id === 'session_old'))), '書き戻しでも復活させない');
  ok(!(await page.evaluate(() => JSON.parse(localStorage.getItem('magi_saved_sessions')).some(x => x && x.id === 'session_old'))), '書き戻した分も取り除く');

  // 5. 新しいタブ同士：別のタブの追加・削除を読み直す。知らない会話を消したとみなさない
  const page2 = await context.newPage();
  await page2.goto(origin + '/'); await page2.evaluate(setup);
  await page2.evaluate(async () => { window.h = made(); await h.init(); });
  await page.evaluate(async () => { h.setSessions([{ id: 'session_tab1', timestamp: 9000, title: 't1', history: [] }].concat(h.sessions())); await h.flush(); });
  await until(page2, () => h.sessions().some(x => x.id === 'session_tab1'), '別のタブの追加を読み直す');
  checked++;
  await page2.evaluate(async () => { h.setSessions([{ id: 'session_tab2', timestamp: 9500, title: 't2', history: [] }].concat(h.sessions())); await h.flush(); });
  await until(page, () => h.sessions().some(x => x.id === 'session_tab2'), '逆向きも読み直す');
  checked++;
  await page.evaluate(async () => { h.setSessions(h.sessions().filter(x => x.id !== 'session_tab2')); await h.flush(); });
  await until(page2, () => !h.sessions().some(x => x.id === 'session_tab2'), '別のタブの削除も反映する');
  checked++;
  ok((await page.evaluate(() => idbAll())).sessions.includes('session_tab1'), '別のタブの会話を上書きで消さない');

  // 6. 全削除：古いタブが古い一覧を書き戻しても復活させず、新しい会話だけ取り込む
  await page.evaluate(async () => { await h.clear(); localStorage.removeItem('magi_saved_sessions'); });
  eq((await page.evaluate(() => idbAll())).sessions, [], '全削除で IndexedDB を空にする');
  await page.evaluate(rows => localStorage.setItem('magi_saved_sessions', JSON.stringify(rows)), oldTab.concat([s('session_after', 10000)]));
  await page.evaluate(() => h.importLegacy());
  // 書き込みは別のタブにも storage イベントで届き、そちらが先に取り込むことがある。そのときこのタブは
  // 取り込み済みとして飛ばし、別のタブの知らせ（BroadcastChannel）で読み直すので、知らせが届いた後の状態を見る。
  await until(page, () => JSON.stringify(h.sessions().map(x => x.id)) === '["session_after"]', '全削除の前の会話は復活させない');
  checked++;
  await until(page2, () => h.sessions().length === 1, '全削除と新しい会話を別のタブにも反映する');
  checked++;
  await context.close();

  // 7. 移行の途中で元の localStorage が変わったら、取り込み直してから切り替える
  const c2 = await browser.newContext(); const p2 = await c2.newPage();
  await p2.goto(origin + '/'); await p2.evaluate(setup);
  const r7 = await p2.evaluate(async rows => {
    localStorage.setItem('magi_saved_sessions', JSON.stringify(rows));
    let first = true;
    const h = made({ clean: x => { if (first) { first = false; localStorage.setItem('magi_saved_sessions', JSON.stringify(rows.concat([{ id: 'session_late', timestamp: 7, title: 'late', history: [] }]))); } return x && typeof x === 'object' ? x : null; } });
    await h.init();
    return h.sessions().map(x => x.id);
  }, [s('session_a', 2), s('session_b', 1)]);
  ok(r7.includes('session_late'), '移行中に増えた会話も取り込む');
  await c2.close();

  // 8. 排他が無い環境は移行を延期し、今の保存（localStorage）のまま動く
  const c3 = await browser.newContext(); const p3 = await c3.newPage();
  await p3.goto(origin + '/'); await p3.evaluate(setup);
  eq(await p3.evaluate(async () => { localStorage.setItem('magi_saved_sessions', '[]'); const h = made({ locks: undefined }); return [await h.init(), h.mode, h.active, localStorage.getItem('magi_history_store')]; }), [false, 'legacy', false, null], '排他が無ければ移行しない');
  // 9. 切り替え後に IndexedDB を使えなければ、古い localStorage を正本とみなして書かない
  eq(await p3.evaluate(async () => { localStorage.setItem('magi_history_store', 'idb1'); const h = made({ indexedDB: null }); return [await h.init(), h.mode, h.active]; }), [false, 'failed', true], '切り替え後の障害では古い保存へ戻らない');
  await c3.close();
  console.log(`web-history: ${checked} checks passed`);
} finally {
  await browser.close(); server.close();
}
