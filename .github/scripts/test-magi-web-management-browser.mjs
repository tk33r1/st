// Web/PWAの管理機能。会話は固定SSE、通知はOSへ送らない模擬APIを使う。
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import {readFileSync,mkdirSync,existsSync} from 'node:fs';
import {resolve,extname,sep} from 'node:path';
import {chromium} from 'playwright';
const root=process.cwd(),out=resolve(root,'workers/.wrangler/magi-web-management-browser');mkdirSync(out,{recursive:true});
const ev=(name,data)=>`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const browser=await chromium.launch({headless:true});
try{
 for(const mobile of [true,false]){
  const context=await browser.newContext({viewport:{width:mobile?390:1600,height:900},acceptDownloads:true,serviceWorkers:'block'});
  await context.addInitScript(()=>{
   sessionStorage.setItem('magi_transport','sse');localStorage.setItem('lang','ja');localStorage.setItem('magi_lang','ja');
   if(!localStorage.getItem('web-management-seeded')){
    const history=[{role:'user',content:[{type:'text',text:'NORMAL-A'},{type:'image_url',image_url:{url:'data:image/png;base64,BASE64CANARY'},file:'image-ref'}]},{role:'assistant',content:'NORMAL-ANSWER',mode:'fact'}];
    localStorage.setItem('magi_saved_sessions',JSON.stringify([{id:'session_A',title:'NORMAL-TITLE',timestamp:1,history}]));
    localStorage.setItem('magi_current_history',JSON.stringify(history));localStorage.setItem('magi_current_session_id','session_A');localStorage.setItem('magi_current_title','NORMAL-TITLE');
    localStorage.setItem('magi_personalization_v1',JSON.stringify({version:1,enabled:false,preferred_name:'KEEP-NAME',custom_instructions:'KEEP-CUSTOM'}));localStorage.setItem('magi_location_enabled','1');localStorage.setItem('unrelated-setting','KEEP');localStorage.setItem('web-management-seeded','1');
   }
   window.fakeFocused=true;window.fakeHidden=false;window.noticeCalls=[];window.swNotices=[];window.closedNotices=0;window.permissionRequests=0;window.useSw=false;window.managementWrites=[];
   Object.defineProperty(document,'hidden',{get:()=>window.fakeHidden});document.hasFocus=()=>window.fakeFocused;
   class Notice{static permission='default';static async requestPermission(){permissionRequests++;return this.permission='granted';}constructor(title,options){noticeCalls.push({title,options});}close(){closedNotices++;}}
   window.Notification=Notice;window.MockNotice=Notice;
   const registration={active:true,showNotification:async(title,options)=>{swNotices.push({title,options});},getNotifications:async()=>[{close(){closedNotices++;}}]};
   Object.defineProperty(navigator,'serviceWorker',{value:{getRegistration:async()=>useSw?registration:undefined,register:async()=>registration,getRegistrations:async()=>[]}});
   const set=Storage.prototype.setItem,remove=Storage.prototype.removeItem,get=Storage.prototype.getItem;
   Storage.prototype.setItem=function(key,value){managementWrites.push(key);if(window.failPreference&&key==='magi_location_enabled')throw new Error('synthetic_write');return set.call(this,key,value);};
   Storage.prototype.removeItem=function(key){if(window.failClear&&key==='magi_current_title'){window.failClear=false;throw new Error('synthetic_delete');}return remove.call(this,key);};
   Storage.prototype.getItem=function(key){if(window.failHistoryRead&&(key==='magi_saved_sessions'||key==='magi_current_history'))throw new Error('synthetic_read');return get.call(this,key);};
  });
  const requests=[],errors=[];
  await context.route('**/*',async route=>{
   const url=new URL(route.request().url());
   if(url.protocol==='blob:')return route.continue();
   if(url.pathname==='/magi2/models')return route.fulfill({json:{features:{privacy_contract:1,temporary_chat:true,personalization:true,temporary_personalization:true,speech:false}}});
   if(url.pathname==='/magi2/usage')return route.fulfill({json:{used:0,limit:60}});
   if(url.pathname==='/magi2/chat'){
    const body=JSON.parse(route.request().postData());requests.push(body);
    const stream=(body.privacy_contract?ev('session',{conversation_mode:body.conversation_mode,personalization_applied:!!body.personalization}):'')+ev('classification',{version:1,intent:'research',mode:'fact',fresh:'no',votable:'no',site_pages:'no',magi_candidate:false,reply_language:{version:1,code:'ja',source:'ui'}})+ev('integrated',{delta:'SYNTHETIC-ANSWER'})+ev('done',{});
    return route.fulfill({contentType:'text/event-stream',body:stream});
   }
   if(url.hostname==='tk.st'){
    const file=resolve(root,'.'+(url.pathname.endsWith('/')?url.pathname+'index.html':url.pathname));
    if(file.startsWith(root+sep)&&existsSync(file))return route.fulfill({body:readFileSync(file),contentType:({'.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.png':'image/png'})[extname(file)]||'application/octet-stream'});
   }
   return route.abort();
  });
  const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));
  const url='https://tk.st/'+(mobile?'magi-app/www/':'');await page.goto(url);
  async function openSettings(){await page.locator('#btn-more-agent').click();await page.locator('#btn-settings-agent').click();await page.locator('#history-export').waitFor();}
  async function closeSettings(){await page.locator('#agent-settings-panel .agent-page-back').click();}
  async function chooseMode(mode) {
    await page.locator('#agent-input').click();
    await page.locator('#agent-mode').click();
    await page.locator('#agent-mode-menu [data-mode="' + mode + '"]').click();
  }
  async function send(text){
    const count=requests.length, replies=await page.locator('#agent-log .agent-reply').count();
    await page.locator('#agent-input').fill(text);
    await page.locator('#agent-send').click();
    await page.waitForFunction(previous=>{
      const answers=document.querySelectorAll('#agent-log .agent-reply:not(.streaming)');
      return answers.length===previous+1 && answers[previous].textContent.includes('SYNTHETIC-ANSWER') && !document.querySelector('#btn-temporary-agent').disabled;
    },replies);
    assert.equal(requests.length,count+1);
  }
  await page.locator('#btn-more-agent').click();
  const order=await page.locator('#agent-more-dropdown :is(button, a)').evaluateAll(list=>list.map(b=>b.id));
  assert.deepEqual(order,['btn-share-agent','btn-settings-agent','btn-about-agent']);
  await page.locator('#btn-settings-agent').click();
  assert.equal(await page.locator('#magi-mode-toggle').count(), 0);
  assert.deepEqual(await page.locator('#agent-settings-panel h3').allTextContents(), (await page.locator('html').getAttribute('lang')) === 'ja' ? ['外観', '回答', 'パーソナライズ', 'データ管理', '端末の設定'] : ['Appearance', 'Replies', 'Personalization', 'Data management', 'Device settings']);
  await closeSettings();await send('MODE-DEFAULT-OFF');assert.equal(requests.at(-1).magi_panel,false);
  await chooseMode('vote');await openSettings();
  const location=page.locator('#native-location-toggle'),notification=page.locator('#native-notification-toggle');await page.waitForFunction(()=>!document.querySelector('#native-notification-toggle').disabled);
  assert.equal(await page.evaluate(()=>permissionRequests),0);
  await location.click();assert.equal(await location.getAttribute('aria-checked'),'false');
  await notification.click();assert.equal(await page.evaluate(()=>permissionRequests),1);assert.equal(await notification.getAttribute('aria-checked'),'true');
  await page.screenshot({path:resolve(out,(mobile?'app':'home')+'-settings.png'),animations:'disabled'});await closeSettings();
  await page.evaluate(()=>{fakeFocused=false;fakeHidden=true;});await send('PRIVATE-NOTIFICATION-CANARY');await page.waitForFunction(()=>noticeCalls.length===1);
  assert.equal(requests.at(-1).location_enabled,false);assert.equal(JSON.stringify(await page.evaluate(()=>noticeCalls)).includes('PRIVATE'),false);
  assert.equal(requests.at(-1).magi_panel,true);
  await page.evaluate(()=>{fakeFocused=true;fakeHidden=false;});await send('VISIBLE-NO-NOTICE');assert.equal(await page.evaluate(()=>noticeCalls.length),1);
  await page.evaluate(()=>{useSw=true;fakeFocused=false;fakeHidden=true;});await send('PWA-NOTICE');await page.waitForFunction(()=>swNotices.length===1);
  await page.evaluate(()=>{fakeFocused=true;fakeHidden=false;});await openSettings();await notification.click();assert.equal(await notification.getAttribute('aria-checked'),'false');assert.ok(await page.evaluate(()=>closedNotices)>0);
  await closeSettings();await chooseMode('debate');await page.evaluate(()=>{fakeFocused=false;fakeHidden=true;});await send('DISABLED-NO-NOTICE');assert.equal(await page.evaluate(()=>swNotices.length),1);
  await page.evaluate(()=>{fakeFocused=true;fakeHidden=false;Notification.permission='denied';});await openSettings();assert.match(await page.locator('#native-notification-status').innerText(),/blocked|ブロック/);await notification.click();assert.equal(await page.evaluate(()=>permissionRequests),1);assert.equal(await notification.getAttribute('aria-checked'),'false');
  await page.evaluate(()=>{Notification.permission='granted';failPreference=true;});await location.click();assert.equal(await location.getAttribute('aria-checked'),'false');assert.match(await page.locator('#native-location-status').innerText(),/Could not save|保存できません/);
  await page.evaluate(()=>{failPreference=false;});await notification.click();assert.equal(await notification.getAttribute('aria-checked'),'true');await closeSettings();
  await page.locator('#btn-temporary-agent').click();await page.evaluate(()=>{fakeFocused=false;fakeHidden=true;});await send('TEMP-PRIVATE-NOT-EXPORTED');assert.equal(await page.evaluate(()=>swNotices.length),1);await page.evaluate(()=>{fakeFocused=true;fakeHidden=false;});
  assert.equal(requests.at(-1).magi_panel,false);
  await chooseMode('vote');await send('TEMP-MODE-ON');assert.equal(requests.at(-1).magi_panel,true);
  await openSettings();const savedSettings=await page.evaluate(()=>localStorage.getItem('magi_personalization_v1'));
  const beforeExport=await page.evaluate(()=>JSON.stringify(Object.fromEntries(Object.keys(localStorage).map(k=>[k,localStorage.getItem(k)]))));
  const downloadPromise=page.waitForEvent('download');await page.locator('#history-export').click();const download=await downloadPromise;const exported=JSON.parse(readFileSync(await download.path(),'utf8'));
  assert.ok(exported.sessions.length>=1);assert.equal(JSON.stringify(exported).includes('BASE64CANARY'),false);assert.equal(JSON.stringify(exported).includes('"file"'),false);assert.equal(JSON.stringify(exported).includes('TEMP-PRIVATE-NOT-EXPORTED'),false);
  assert.equal(await page.evaluate(()=>JSON.stringify(Object.fromEntries(Object.keys(localStorage).map(k=>[k,localStorage.getItem(k)])))),beforeExport);
  await page.evaluate(()=>{failHistoryRead=true;});await page.locator('#history-export').click();assert.match(await page.locator('#history-storage-status').innerText(),/Could not export|書き出せません/);await page.evaluate(()=>{failHistoryRead=false;});
  page.once('dialog',d=>d.dismiss());await page.locator('#history-clear').click();assert.notEqual(await page.evaluate(()=>localStorage.getItem('magi_saved_sessions')),null);
  const snapshot=await page.evaluate(()=>Object.fromEntries(['magi_saved_sessions','magi_current_history','magi_current_session_id','magi_current_title','magi_current_language','magi_current_shared'].map(k=>[k,localStorage.getItem(k)])));
  await page.evaluate(()=>{failClear=true;});page.once('dialog',d=>d.accept());await page.locator('#history-clear').click();assert.match(await page.locator('#history-storage-status').innerText(),/Could not delete|削除できません/);
  assert.deepEqual(await page.evaluate(()=>Object.fromEntries(['magi_saved_sessions','magi_current_history','magi_current_session_id','magi_current_title','magi_current_language','magi_current_shared'].map(k=>[k,localStorage.getItem(k)]))),snapshot);
  const other=await context.newPage();await other.goto(url);await other.locator('#btn-temporary-agent').waitFor();
  assert.equal(await other.evaluate(()=>magiModeEnabled()),true);
  page.once('dialog',d=>d.accept());await page.locator('#history-clear').click();
  await other.waitForFunction(()=>!document.querySelector('#agent-log').textContent.includes('NORMAL-ANSWER'));
  assert.equal(await page.evaluate(()=>localStorage.getItem('magi_saved_sessions')),null);assert.equal(await page.evaluate(()=>localStorage.getItem('magi_personalization_v1')),savedSettings);assert.equal(await page.evaluate(()=>localStorage.getItem('unrelated-setting')),'KEEP');
  await closeSettings();assert.equal(await page.locator('#btn-temporary-agent').getAttribute('aria-pressed'),'true');await page.locator('#btn-temporary-agent').click();assert.equal((await page.locator('#agent-log').innerText()).includes('NORMAL-A'),false);
  await page.evaluate(()=>{window.Notification=undefined;});await openSettings();assert.equal(await notification.isDisabled(),true);assert.match(await page.locator('#native-notification-status').innerText(),/cannot show|使えません/);
  assert.deepEqual(errors,[]);await context.close();console.log((mobile?'PWA':'home')+': menu parity, location, notification permission/delivery, export privacy, deletion rollback, temp isolation and cross-tab clear PASS');
 }
 await accountShellUpdate(browser);
}finally{await browser.close();}
// 旧版が制御するタブで実際の sw.js を更新し、回線を切ってから開き直す。
async function accountShellUpdate(browser) {
  const read = name => readFileSync(resolve(root, 'magi-app/www', name));
  const sw = read('sw.js').toString(), cache = sw.match(/var CACHE = '([^']+)'/)[1];
  const accountUrl = sw.match(/\.\/(account\.js\?v=[^']+)/)[1];
  const files = new Set([...sw.matchAll(/'\.\/([\w.-]+)(?:\?[^']*)?'/g)].map(m => m[1]));
  const directory = '/magi-app/www/', requests = [];
  let old = true;
  const server = createServer((req, res) => {
    const request = new URL(req.url, 'http://localhost');
    if (request.pathname === '/user/api/session') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ enabled: true, methods: ['google', 'passkey'], user: null }));
    }
    const name = request.pathname.slice(directory.length) || 'index.html';
    if (!request.pathname.startsWith(directory) || name !== 'sw.js' && !files.has(name)) { res.writeHead(404); return res.end(); }
    const type = { '.js': 'text/javascript', '.html': 'text/html', '.png': 'image/png' }[extname(name)] || 'application/json';
    if (['index.html', 'sw.js', 'account.js'].includes(name)) requests.push([old ? 'before' : 'after', req.url]);
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': name === 'sw.js' ? 'no-cache' : 'public, max-age=14400' });
    let body = read(name);
    if (name === 'account.js' && request.search === '?v=old') body = body.toString().replace('Your password is off.', 'OLD PASSWORD MESSAGE');
    if (old && ['sw.js', 'index.html'].includes(name)) body = body.toString().replace(cache, 'magi-shell-old').replace(accountUrl, 'account.js?v=old');
    res.end(body);
  });
  await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
  const ctx = await browser.newContext({ locale: 'en-US' });
  try {
    const url = 'http://localhost:' + server.address().port + directory;
    await ctx.route(u => u.origin !== new URL(url).origin, r => r.abort());
    const page = await ctx.newPage();
    page.setDefaultTimeout(12000);
    // 非同期の確認結果を必ず待ってから真偽を判定する。初回の制御開始を更新と取り違えない。
    const waitForShell = async (name, script, obsolete) => {
      const until = Date.now() + 15000;
      let state;
      do {
        state = await page.evaluate(async ({ name, script, obsolete, url }) => {
          const registration = await navigator.serviceWorker.getRegistration();
          const keys = await caches.keys();
          const active = registration?.active;
          const controls = !!active && active.state === 'activated' && navigator.serviceWorker.controller === active;
          const ready = controls && keys.includes(name) && !keys.includes(obsolete) &&
            !!await caches.match(url, { cacheName: name }) && !!await caches.match(new URL(script, url).href, { cacheName: name });
          return { ready, keys, controls };
        }, { name, script, obsolete, url });
        if (state.ready) return;
        await new Promise(resolve => setTimeout(resolve, 100));
      } while (Date.now() < until);
      assert.fail(JSON.stringify({ name, state, requests }));
    };
    await page.goto(url);
    await waitForShell('magi-shell-old', 'account.js?v=old', cache);
    await page.waitForFunction(() => account && !account.user);
    await page.evaluate(() => accountArrived('password-off'));
    assert.match(await page.innerText('#agent-account-panel'), /OLD PASSWORD MESSAGE/);
    old = false;
    await page.evaluate(async () => { await (await navigator.serviceWorker.ready).update(); });
    await waitForShell(cache, accountUrl, 'magi-shell-old');
    const installed = await page.evaluate(async ({ cache, accountUrl, url }) => {
      const shell = await caches.open(cache);
      const html = await shell.match(url);
      const script = await shell.match(new URL(accountUrl, url).href);
      return {
        files: (await shell.keys()).map(r => r.url),
        entry: !!html && (await html.text()).includes('src="' + accountUrl + '"'),
        guide: !!script && (await script.text()).includes('Your password is off. Use your passkey or another method.')
      };
    }, { cache, accountUrl, url });
    console.log('PWA shell update', JSON.stringify({ requests, installed }));
    assert.ok(installed.entry && installed.guide, '新しいキャッシュの HTML とアカウント画面');
    const loaded = tab => tab.evaluate(() => [...document.scripts].find(s => s.src.includes('/account.js?'))?.src);
    assert.equal(await loaded(page), url + 'account.js?v=old');
    await page.reload();
    assert.equal(await loaded(page), url + accountUrl);
    await page.waitForFunction(() => account && !account.user);
    await page.evaluate(() => accountArrived('password-off'));
    assert.match(await page.innerText('#agent-account-panel'), /Your password is off\. Use your passkey or another method\./);
    await page.close();
    await ctx.setOffline(true);
    const offline = await ctx.newPage();
    const response = await offline.goto(url);
    assert.equal(response.fromServiceWorker(), true);
    assert.equal(await loaded(offline), url + accountUrl);
    assert.equal(await offline.evaluate(() => typeof accountArrived), 'function');
  } finally {
    await ctx.close();
    server.closeAllConnections();
    server.close();
  }
}
