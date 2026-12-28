// 一時チャットのレビュー指摘をAndroidの橋渡し・保存先を模擬して再現する。外部通信なし。
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, extname, sep } from 'node:path';
import { chromium } from 'playwright';
import { nativeFilesystemFixture } from './magi-native-filesystem-fixture.mjs';

const root = process.cwd(), disk = nativeFilesystemFixture(), normalRequests = [], temporaryRequests = [];
const features = { privacy_contract: 1, temporary_chat: true, personalization: true, temporary_personalization: true, temporary_speech: false, speech: false };
const event = (name, data) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const classification = { version: 1, intent: 'research', mode: 'fact', fresh: 'no', votable: 'no', site_pages: 'no',
  magi_candidate: false, reply_language: { version: 1, code: 'ja', source: 'ui' } };
function stream(body) {
  return (body.privacy_contract ? event('session', { conversation_mode: body.conversation_mode, personalization_applied: !!body.personalization }) : '')
    + event('classification', classification) + event('integrated', { delta: 'SYNTHETIC-ANSWER' }) + event('done', {});
}
// Java側で落としたイベントを模擬側だけ通すと、通常チャットの失敗を見逃す。
const nativeService = readFileSync(resolve(root, 'magi-app/android/app/src/main/java/st/tk/magi/MagiConversationService.java'), 'utf8');
const nativeEvents = new RegExp('^(?:' + nativeService.match(/event\.matches\("([^"]+)"\)/)[1] + ')$');
function nativeStream(body) {
  return stream(body).split('\n\n').filter(block => nativeEvents.test(block.match(/^event: (\w+)/)?.[1] || '')).join('\n\n') + '\n\n';
}
const runs = new Map();
let dismissed = 0;
const methods = {
  information: async () => ({ test: false }), pending: async () => ({ runs: [] }),
  notificationPreference: async () => ({ enabled: false }),
  begin: async args => { const body = JSON.parse(args.body); normalRequests.push(body); runs.set(args.id, nativeStream(body)); },
  read: async ({ id, offset }) => {
    const text = runs.get(id), bytes = Buffer.from(text).subarray(offset);
    return { status: 'complete', offset: offset + bytes.length, length: Buffer.byteLength(text), base64: bytes.toString('base64') };
  },
  cancel: async () => {}, acknowledge: async ({ id }) => { runs.delete(id); }, dismiss: async () => { dismissed++; }
};
const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 900 }, serviceWorkers: 'block' });
  await context.exposeBinding('privacyNativeBridge', async (_, method, args) => {
    try { return { value: method.startsWith('fs:') ? await disk.fs[method.slice(3)](args) : await methods[method](args) }; }
    catch (error) { return { error: { message: error.message, code: error.code } }; }
  });
  await context.addInitScript(() => {
    localStorage.setItem('magi_personalization_v1', JSON.stringify({ version: 1, enabled: false, preferred_name: '', custom_instructions: '' }));
    localStorage.setItem('lang', 'ja'); sessionStorage.setItem('magi_transport', 'sse');
    window.privacyAppListeners = {}; window.privacyCapabilityAborts = 0;
    const call = async (method, args) => {
      const result = await window.privacyNativeBridge(method, args);
      if (result.error) throw Object.assign(new Error(result.error.message), result.error);
      return result.value;
    };
    const originalFetch = window.fetch;
    window.fetch = function (url, options) {
      if (String(url).includes('capabilities=1')) options.signal.addEventListener('abort', () => { window.privacyCapabilityAborts++; });
      return originalFetch.call(this, url, options);
    };
    window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android', Plugins: {
      Filesystem: Object.fromEntries(['stat', 'readFile', 'writeFile', 'rename', 'deleteFile', 'readdir', 'getUri'].map(name => [name, args => call('fs:' + name, args)])),
      MagiConversation: Object.fromEntries(['information', 'pending', 'notificationPreference', 'begin', 'read', 'cancel', 'acknowledge', 'dismiss'].map(name => [name, args => call(name, args)])),
      SystemBars: { setStyle: async () => {} },
      App: { addListener: async (name, callback) => { (window.privacyAppListeners[name] ||= []).push(callback); return { remove() {} }; }, getLaunchUrl: async () => null }
    } };
  });
  let holdFeatures = false, heldRoute = null;
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.pathname === '/magi2/models') {
      if (holdFeatures && url.searchParams.has('capabilities')) { heldRoute = route; return; }
      return route.fulfill({ json: { features } });
    }
    if (url.pathname === '/magi2/usage') return route.fulfill({ json: { used: 0, limit: 60 } });
    if (url.pathname === '/magi2/chat') { const body = JSON.parse(request.postData()); temporaryRequests.push(body); return route.fulfill({ contentType: 'text/event-stream', body: stream(body) }); }
    if (url.hostname === 'tk.st') {
      const file = resolve(root, '.' + (url.pathname.endsWith('/') ? url.pathname + 'index.html' : url.pathname));
      if (file.startsWith(root + sep) && existsSync(file) && extname(file)) return route.fulfill({ body: readFileSync(file),
        contentType: ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' })[extname(file)] || 'application/octet-stream' });
    }
    return route.abort();
  });
  const page = await context.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('https://tk.st/magi-app/www/');
  await page.waitForFunction(() => nativeHistory?.active && !historyLoading && nativeConversation && window.privacyAppListeners.appStateChange?.length);
  await page.evaluate(() => setSharedDocument({ title: 'SHARED-DOC', text: 'SYNTHETIC-DOCUMENT', url: '' }));
  await page.evaluate(() => nativeHistory.flush());
  assert.equal(await page.locator('#agent-shared-tray').isVisible(), true);
  await page.locator('#btn-temporary-agent').click();
  assert.equal(await page.locator('#agent-shared-tray').isVisible(), false);
  await page.locator('#btn-temporary-agent').click();
  assert.equal(await page.locator('#agent-shared-tray').isVisible(), true);
  assert.ok((await page.locator('#agent-shared-tray').innerText()).includes('SHARED-DOC'));
  async function send(text) {
    const before = await page.evaluate(() => ({ sequence: agentSendSequence, answers: agentHistory.filter(m => m.role === 'assistant').length }));
    await page.locator('#agent-input').fill(text); await page.locator('#agent-send').click();
    await page.waitForFunction(before => agentSendSequence > before.sequence && !agentPrivacyState.preparing && !agentBusy, before, { timeout: 5000 });
    assert.equal(await page.evaluate(() => agentHistory.filter(m => m.role === 'assistant').length), before.answers + 1, '今回の送信への新しい回答が必要');
  }
  await send('NORMAL-WITH-DOCUMENT');
  assert.equal(await page.locator('.agent-reply-body').last().innerText(), 'SYNTHETIC-ANSWER');
  assert.equal(normalRequests.at(-1).shared.title, 'SHARED-DOC');
  // 通常パーソナライズはsession照合を必須とする。空の通常送信だけでは欠落を検出できない（呼び方・指示は入力したときだけ使う）。
  await page.evaluate(() => { saveAgentPersonalization({ version: 1, enabled: true, preferred_name: 'NATIVE-NAME', custom_instructions: 'NATIVE-CUSTOM' }); });
  await send('PERSONALIZED-NORMAL');
  assert.equal(normalRequests.at(-1).privacy_contract, 1);
  assert.equal(normalRequests.at(-1).personalization.preferred_name, 'NATIVE-NAME');
  assert.equal(await page.locator('.agent-reply-body').last().innerText(), 'SYNTHETIC-ANSWER');
  await page.evaluate(() => nativeHistory.flush());
  const beforeTemporary = JSON.stringify([...disk.files]);
  await page.locator('#btn-temporary-agent').click(); holdFeatures = true;
  await page.locator('#agent-input').fill('KEEP-BACKGROUND-DRAFT'); await page.locator('#agent-send').click();
  await page.waitForFunction(() => agentPrivacyState.preparing && agentPrivacyState.preflight);
  await page.evaluate(() => window.privacyAppListeners.appStateChange.forEach(callback => callback({ isActive: false })));
  await page.waitForFunction(() => !agentPrivacyState.preparing);
  assert.equal(await page.evaluate(() => window.privacyCapabilityAborts), 1);
  assert.equal(await page.locator('#agent-input').inputValue(), 'KEEP-BACKGROUND-DRAFT');
  assert.equal(temporaryRequests.length, 0);
  holdFeatures = false;
  if (heldRoute) await heldRoute.fulfill({ json: { features } });
  await page.evaluate(() => window.privacyAppListeners.appStateChange.forEach(callback => callback({ isActive: true })));
  await page.waitForTimeout(100);
  assert.equal(temporaryRequests.length, 0, '復帰だけでは再送しない');
  assert.equal(await page.locator('#agent-input').inputValue(), 'KEEP-BACKGROUND-DRAFT');
  await send('EXPLICIT-RETRY');
  assert.equal(temporaryRequests.length, 1);
  assert.equal(temporaryRequests[0].conversation_mode, 'temporary');
  assert.equal('shared' in temporaryRequests[0], false);
  await page.locator('#btn-temporary-agent').click(); await page.locator('#btn-temporary-agent').click();
  await page.locator('[data-temporary-personalization]').click();
  await page.evaluate(() => window.privacyAppListeners.backButton.forEach(callback => callback({ canGoBack: false })));
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  assert.equal(await page.locator('#btn-temporary-agent').getAttribute('aria-pressed'), 'true');
  await page.locator('[data-temporary-personalization]').click();
  await page.locator('input[value="on"]').check(); await page.locator('#agent-temporary-settings-form button[type="submit"]').click(); await page.getByRole('dialog').waitFor({ state: 'detached' });
  await send('PERSONALIZED-TEMPORARY');
  assert.equal(temporaryRequests.at(-1).temporary_personalization, true);
  assert.equal(temporaryRequests.at(-1).personalization.preferred_name, 'NATIVE-NAME');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('magi_personalization_v1')).preferred_name), 'NATIVE-NAME', '一時の選択は保存した設定を変えない');
  await page.evaluate(() => nativeHistory.flush());
  assert.equal(JSON.stringify([...disk.files]), beforeTemporary, '一時は端末ファイルを変更しない');
  await page.locator('#btn-temporary-agent').click();
  assert.equal(await page.locator('#agent-shared-tray').isVisible(), true);
  await page.locator('#agent-shared-tray button').last().click();
  assert.equal(await page.locator('#agent-shared-tray').isVisible(), false);
  await send('NORMAL-WITHOUT-DOCUMENT');
  assert.equal('shared' in normalRequests.at(-1), false);
  // サインアウトで端末を消すのを待つ間に書いたものを残す。Android は Web と別の順で消すので、待つ所ごとに確かめる
  await page.evaluate(() => {
    let signed = true;
    window.syncItems = new Map(); window.syncRev = 0; // 偽の同期サーバー
    window.Capacitor.Plugins.MagiAccount = { request: async ({ path, body }) => {
      if (path === 'session') return { status: 200, body: JSON.stringify({ enabled: true, methods: ['google'], user: signed ? { ref: 'tester', epoch: 1, name: 'T', methods: ['google'] } : null }) };
      if (path === 'logout') { signed = false; return { status: 200, body: '{"user":null}' }; }
      if (path === 'magi/sync') return { status: 200, body: JSON.stringify({ results: JSON.parse(body).items.map(item => {
        const now = syncItems.get(item.id);
        if (now && now.rev !== item.base) return { ...now, status: 'conflict' };
        syncItems.set(item.id, { id: item.id, rev: ++syncRev, body: item.body });
        return { id: item.id, rev: syncRev, status: 'ok' };
      }) }) };
      if (path.startsWith('magi/sync?')) return { status: 200, body: JSON.stringify({ items: [...syncItems.values()].filter(item => item.rev > Number(new URLSearchParams(path.split('?')[1]).get('since'))).sort((a, b) => a.rev - b.rev), cursor: syncRev, more: false }) };
      return { status: 503, body: '{}' };
    } };
    window.signIn = async () => { signed = true; account = null; await refreshAccount(); };
    window.signOut = async (where, write) => {
      await signIn();
      agentHistory = [{ role: 'user', content: 'old question' }]; syncCurrentToSaved(); await nativeHistory.flush();
      const target = where === 'conversation' ? nativeConversation : nativeHistory, clear = target.clear;
      target.clear = async (...args) => { if (where === 'conversation') write(); const result = await clear.apply(target, args); if (where === 'history') write(); return result; };
      try {
        await accountLogout();
      } finally { target.clear = clear; }
      await nativeHistory.flush();
      return { user: account.user, saved: agentStoredSessions().length, talk: agentHistory.length, input: agentInput.value, shared: agentShared?.title || '',
        settings: document.querySelector('#agent-settings-panel textarea')?.value || '', temporary: agentTemporary(), note: accountNote };
    };
    window.writeSettings = () => {
      showAgentSettings();
      const area = document.querySelector('#agent-settings-panel textarea');
      area.value = 'new instructions'; area.dispatchEvent(new Event('input', { bubbles: true }));
    };
  });
  const empty = { user: null, saved: 0, talk: 0, input: '', shared: '', settings: '', temporary: false };
  const out = async (where, write, expected) => {
    const { note, ...rest } = await page.evaluate(`signOut(${JSON.stringify(where)}, ${write})`);
    assert.deepEqual(rest, { ...empty, ...expected }, where + ' ' + write);
    if (Object.keys(expected).length) assert.match(note, /MAGI data is still on this device/);
    else assert.equal(note, 'Signed out.');
    await page.evaluate(() => { closeAgentPanels(); resetAgent(); });
  };
  await out('history', '() => {}', {});
  for (const where of ['conversation', 'history']) {
    await out(where, "() => { agentInput.value = 'typed'; }", { input: 'typed' });
    await out(where, '() => window.writeSettings()', { settings: 'new instructions' });
  }
  await out('history', "() => { agentShared = cleanAgentShared({ title: 'ARTICLE', text: 'body', url: '' }); persistSharedDocument(); }", { shared: 'ARTICLE' });
  // 写真は、履歴の小さい画像と共有した記事だけを送り、元のファイルは名前も送らずに消す
  const photo = 'a'.repeat(64) + '.jpg';
  disk.files.set('DATA:magi/images/' + photo, Buffer.from([255, 216, 0, 1, 2, 250]).toString('base64'));
  const left = await page.evaluate(async photo => {
    await signIn();
    await agentStoreSessions([{ id: 'photo', timestamp: 43, title: 'Photo', shared: { title: 'ARTICLE', text: 'body', url: '' }, history: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' }, file: photo }] }] }]);
    await accountLogout(); await nativeHistory.flush();
    return [account.user, agentStoredSessions().length];
  }, photo);
  assert.deepEqual([left, disk.files.has('DATA:magi/images/' + photo)], [[null, 0], false]);
  const sent = await page.evaluate(() => syncItems.get('chat:photo').body);
  assert.deepEqual([sent.shared.title, sent.history[0].content[0]], ['ARTICLE', { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' } }]);
  // 同期で続きを受け取っても、元の写真とのつながりを失わない
  assert.deepEqual(await page.evaluate(async photo => {
    closeAgentPanels();
    await signIn(); await accountAutoSync(false, true); await runAccountSync();
    const row = agentStoredSessions().find(row => row.id === 'photo');
    await agentStoreSessions([{ ...row, history: [{ ...row.history[0], content: [{ ...row.history[0].content[0], file: photo }] }] }]);
    const at = syncItems.get('chat:photo');
    syncItems.set('chat:photo', { ...at, rev: ++syncRev, body: { ...at.body, timestamp: 90, history: [...at.body.history, { role: 'assistant', content: 'cat' }] } });
    await runAccountSync();
    const now = agentStoredSessions().find(row => row.id === 'photo');
    return [now.history.length, now.history[0].content[0].file, now.shared.title];
  }, photo), [2, photo, 'ARTICLE']);
  // 端末に置いた写しと通知も、サインアウトで残さない。前の保存先の古い組の印が残っていても、サインアウトを止めない
  for (const file of ['magi-export.json', 'magi-share.png']) disk.files.set('CACHE:' + file, 'AAAA');
  dismissed = 0;
  assert.deepEqual(await page.evaluate(async () => {
    await signIn();
    agentHistory = [{ role: 'user', content: 'stale pair' }]; syncCurrentToSaved(); await nativeHistory.flush();
    localStorage.setItem('magi_current_history_id', 'session_gone');
    try { await accountLogout(); } finally { localStorage.removeItem('magi_current_history_id'); }
    return [account.user, accountExit, accountNote, agentStoredSessions().length];
  }), [null, null, 'Signed out.', 0]);
  assert.deepEqual([...disk.files.keys()].filter(key => key.startsWith('CACHE:')), []);
  assert.equal(dismissed, 1);
  // 届いていないサインアウトは、合い鍵を読めずにサインインしていないと返ったときも、終わらせてから印を消す
  assert.deepEqual(await page.evaluate(async () => {
    const plugin = Capacitor.Plugins.MagiAccount, request = plugin.request, asked = [];
    plugin.request = async options => { asked.push(options.path);
      return options.path === 'session' ? { status: 200, body: JSON.stringify({ enabled: true, methods: ['google'], user: null }) } : { status: 401, body: '{"error":"signed_out"}' }; };
    localStorage.setItem('tk.account.gone', 'tester');
    try { await refreshAccount(); } finally { plugin.request = request; }
    return [asked, localStorage.getItem('tk.account.gone'), account.user];
  }), [['session', 'logout'], null, null]);
  // 開いている会話が別の端末で消えても、書きかけは残し、消えた会話の記事は外して知らせる
  assert.deepEqual(await page.evaluate(async () => {
    closeAgentPanels(); resetAgent(); await signIn(); await accountAutoSync(false, true);
    agentShared = cleanAgentShared({ title: 'ARTICLE', text: 'body', url: '' }); persistSharedDocument();
    agentHistory = [{ role: 'user', content: 'to be deleted' }]; syncCurrentToSaved(); await nativeHistory.flush();
    await runAccountSync();
    const id = currentSessionId, at = syncItems.get('chat:' + id);
    syncItems.set('chat:' + id, { id: 'chat:' + id, rev: ++syncRev, deleted: true, body: null });
    agentInput.value = 'still typing';
    await runAccountSync(); await nativeHistory.flush();
    return [!!at, agentStoredSessions().some(row => row.id === id), agentHistory.length, agentInput.value, agentShared, !!document.querySelector('.agent-toast')];
  }), [true, false, 0, 'still typing', null, true]);
  // サインインが先に終わっていて、送れていない会話があれば止まる。戻ってきたときの読み直しで閉じず、選ぶと片付け、やめるとサインアウトの表示にする
  const ended = choice => page.evaluate(async choice => {
    closeAgentPanels(); resetAgent(); await signIn(); await accountAutoSync(false, true); await runAccountSync();
    agentHistory = [{ role: 'user', content: 'not sent' }]; syncCurrentToSaved(); await nativeHistory.flush();
    const plugin = Capacitor.Plugins.MagiAccount, request = plugin.request;
    plugin.request = async ({ path }) => path === 'session' ? { status: 200, body: JSON.stringify({ enabled: true, methods: ['google'], user: null }) } : { status: 401, body: '{"error":"signed_out"}' };
    try {
      await accountLogout(); await refreshAccount();
      const held = [accountExit?.phase, accountExit?.why, !!account.user, agentStoredSessions().some(row => row.history[0].content === 'not sent')];
      if (!document.getElementById('agent-account-panel')) showAccountPanel();
      document.querySelector(`#agent-account-panel [data-value="${choice}"]`).click();
      for (let i = 0; i < 100 && account.user; i++) await new Promise(done => setTimeout(done, 50));
      await nativeHistory.flush();
      return [held, account.user, accountExit, agentStoredSessions().length > 0];
    } finally { plugin.request = request; }
  }, choice);
  assert.deepEqual(await ended('force-logout'), [['blocked', 'ended', true, true], null, null, false]);
  assert.deepEqual(await ended('cancel-logout'), [['blocked', 'ended', true, true], null, null, true]);
  // 「アカウントの管理」は、アプリが開ける URL を渡す。開けなければ知らせる
  const java = readFileSync(resolve(root, 'magi-app/android/app/src/main/java/st/tk/magi/MagiAccountPlugin.java'), 'utf8');
  const paths = [...java.match(/static boolean allowed[\s\S]*?\n    }/)[0].matchAll(/"(\/[^"]*)"\.equals\(path\)/g)].map(row => row[1]);
  assert.deepEqual(await page.evaluate(async paths => {
    const plugin = Capacitor.Plugins.MagiAccount, opened = [];
    await signIn();
    plugin.open = async ({ url }) => { opened.push(paths.includes(new URL(url).pathname) && new URL(url).origin === 'https://tk.st'); };
    accountManage(); await new Promise(done => setTimeout(done));
    plugin.open = async () => { throw new Error('no_browser'); };
    accountManage(); await new Promise(done => setTimeout(done));
    return [opened, /Could not open your browser/.test(accountNote)];
  }, paths), [[true], true]);
  assert.deepEqual(errors, []);
  console.log('Android mock: copies, notification, pending sign-out, remote deletion and account page PASS');
  console.log('Android mock: input, settings and shared article written while signing out are kept PASS');
  console.log('Android mock: document visibility/removal, background preflight cancellation, explicit retry and no temporary file writes PASS');
} finally { await browser.close(); }
