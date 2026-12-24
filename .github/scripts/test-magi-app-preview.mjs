// 公開2の実画面検査。API/Releaseは固定応答で、端末の設定と保存禁止も再現する。
import assert from 'node:assert/strict';
import {magiAppVersion} from './magi-version.mjs';
import {nativeFilesystemFixture} from './magi-native-filesystem-fixture.mjs';
import {createServer} from 'node:http';
import {readFileSync, existsSync, mkdirSync, writeFileSync} from 'node:fs';
import {resolve, extname, sep} from 'node:path';
import {chromium} from 'playwright';
const root=resolve(process.argv[2]||'.'),out=resolve('workers/.wrangler/magi2-app47-eval');mkdirSync(out,{recursive:true});
const appVersion=magiAppVersion(root);
// 公開ReleaseはX.Y。自律のX.YZが入っても、次の本人の版を作る。
const releaseBase=Number(appVersion.split('.')[0])*10+Number(appVersion.split('.')[1][0]);
const releaseAfter=n=>Math.floor((releaseBase+n)/10)+'.'+((releaseBase+n)%10);
const nextVersion=releaseAfter(1),laterVersion=releaseAfter(2);
const server=createServer((req,res)=>{
  let path=new URL(req.url,'http://localhost').pathname;if(path.endsWith('/'))path+='index.html';
  const file=resolve(root,'.'+path);if(!file.startsWith(root+sep)||!existsSync(file)){res.writeHead(404);res.end();return;}
  res.writeHead(200,{'Content-Type':({'.html':'text/html; charset=utf-8','.js':'application/javascript','.css':'text/css','.json':'application/json','.png':'image/png'})[extname(file)]||'application/octet-stream'});res.end(readFileSync(file));
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+server.address().port;
async function closePanels(page) {
  while (await page.locator('.agent-page-back:visible').count()) await page.locator('.agent-page-back:visible').click();
  if (await page.locator('.agent-panel-close:visible').count()) await page.locator('.agent-panel-close:visible').click();
}
const browser=await chromium.launch({headless:true});const results=[];
const model={provider:'future',provider_label:'Future Co <literal>',model:'test model',desc:{en:'description',ja:'説明'},context:{en:'context',ja:'素材'},theme:{en:'theme',ja:'テーマ'}};
const paragraphs=[{text:'Shared text <strong>literal</strong>'},{text:'Site guidance',requires:['site_pages']},{text:'Web search',requires:['fact_mode']},{text:'Unknown hidden',requires:['future']},{text:'Partial hidden',requires:['site_pages','future']}];
const models={personas:{'MELCHIOR-1':model},synthesizer:model,themes:{light:model,dark:{...model,provider_label:'Dark Co'}},privacy:{en:paragraphs,ja:paragraphs}};
async function scenario(name,path,{native=false,scheme='light',api='ok',stored={},language='en',blocked=false}={}){
  const ctx=await browser.newContext({viewport:{width:path==='/'?1280:390,height:900},locale:language,colorScheme:scheme,serviceWorkers:'block'});
  const page=await ctx.newPage(),errors=[],releases=[],modelCalls=[];let modelMode=api,release='v'+nextVersion;
  page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript('window.makeNativeFilesystemFixture = '+nativeFilesystemFixture.toString());
  await page.addInitScript(({native,stored,blocked})=>{
    if(native)window.Capacitor={isNativePlatform:()=>true,getPlatform:()=> 'android',Plugins:{Filesystem:window.makeNativeFilesystemFixture().fs}};
    localStorage.setItem('magi_theme','dark');(localStorage.setItem('st-analytics','off'),sessionStorage.setItem('magi_transport','sse'));
    Object.entries(stored).forEach(([k,v])=>localStorage.setItem(k,v));
    if(blocked){Storage.prototype.getItem=()=>{throw new Error('blocked');};Storage.prototype.setItem=()=>{throw new Error('blocked');};Storage.prototype.removeItem=()=>{throw new Error('blocked');};}
  },{native,stored,blocked});
  await page.route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(url.host==='api.github.com'){releases.push(url.href);await route.fulfill({json:{tag_name:release}});return;}
    if(url.pathname==='/magi2/models'){modelCalls.push(url.href);if(modelMode==='failure'){await route.fulfill({status:503,json:{}});return;}
      await route.fulfill({json:modelMode==='legacy'?{personas:{'MELCHIOR-1':{...model,provider_label:undefined}},synthesizer:{...model,provider_label:undefined}}:models});return;}
    if(url.origin!==origin){await route.fulfill({status:200,body:''});return;}await route.continue();
  });
  try{
    await page.goto(origin+path,{waitUntil:'domcontentloaded'});
    if(native && blocked){
      // Androidの履歴移行は保存先を読めなければ画面をロックする。更新確認は独立して続く。
      await page.locator('#agent-status').filter({hasText:'Could not open your saved history.'}).waitFor();
      assert.equal(await page.locator('#app').evaluate(e=>e.inert),true);
      await page.locator('#app-update').waitFor({state:'visible'});assert.equal(releases.length,1);
      assert.ok((await page.locator('#app-update').innerText()).includes(nextVersion));
      await page.reload();await page.locator('#app-update').waitFor({state:'visible'});assert.equal(releases.length,2);
      assert.deepEqual(errors,[]);results.push({name,pass:true,historyLocked:true,releaseCalls:releases.length});console.log(name+' OK');return;
    }
    await page.locator('.magi-ver').waitFor();
    assert.ok((await page.locator('.magi-ver').textContent()).includes('ver '+appVersion));
    if(path!=='/'){
      assert.equal(await page.locator('html').getAttribute('data-theme'),scheme);
      if(!blocked)assert.equal(await page.evaluate(()=>localStorage.getItem('magi_theme')),null);
      await page.emulateMedia({colorScheme:scheme==='light'?'dark':'light'});await page.waitForTimeout(50);
      assert.equal(await page.locator('html').getAttribute('data-theme'),scheme==='light'?'dark':'light');
      // 設定のカラーモードは既定でシステム。ライト／ダークを選ぶと端末のテーマが変わってもそのまま
      await page.locator('#btn-more-agent').click();await page.locator('#btn-settings-agent').click();
      assert.equal(await page.locator('[data-color-mode="system"]').getAttribute('aria-checked'),'true');
      const chosen=scheme==='light'?'light':'dark';await page.locator(`[data-color-mode="${chosen}"]`).click();await page.locator('#agent-settings-panel .agent-page-back').click();
      assert.equal(await page.locator('html').getAttribute('data-theme'),chosen);
      await page.emulateMedia({colorScheme:scheme});await page.emulateMedia({colorScheme:scheme==='light'?'dark':'light'});await page.waitForTimeout(50);assert.equal(await page.locator('html').getAttribute('data-theme'),chosen);
      if(!blocked)assert.equal(await page.evaluate(()=>localStorage.getItem('magi_color_mode')),chosen);
    }else{
      // トップページも既定はシステム（端末のテーマ）に従い、変わったら追従する
      assert.equal(await page.locator('html').getAttribute('data-theme'),scheme);
      await page.emulateMedia({colorScheme:scheme==='light'?'dark':'light'});
      await page.waitForFunction(t=>document.documentElement.getAttribute('data-theme')===t,scheme==='light'?'dark':'light');
      await page.emulateMedia({colorScheme:scheme});await page.waitForFunction(t=>document.documentElement.getAttribute('data-theme')===t,scheme);
    }
    await page.locator('#btn-more-agent').click();await page.locator('#btn-about-agent').click();await page.locator('[data-about="privacy"]').click();const list=page.locator('.agent-privacy-list');await list.waitFor();
    if(api==='ok'){
      await list.getByText('Shared text <strong>literal</strong>',{exact:true}).waitFor();
      assert.equal(await list.locator('li').first().locator('strong').count(),0);assert.ok((await list.textContent()).includes('Site guidance'));assert.ok((await list.textContent()).includes('Web search'));assert.ok(!(await list.textContent()).includes('hidden'));
      assert.equal(modelCalls.length,1);await closePanels(page);await page.locator('#btn-more-agent').click();await page.locator('#btn-about-agent').click();await page.locator('[data-about="privacy"]').click();await page.waitForTimeout(50);assert.equal(modelCalls.length,1);
    }else{
      await page.waitForTimeout(100);const text=await list.textContent();assert.match(text,/Could not load|取得できません/);assert.doesNotMatch(text,/OpenAI|DeepSeek|Google|Gemini|Future Co/);
      if(api==='failure'){await closePanels(page);const before=modelCalls.length;assert.equal(before,path==='/'?1:2);modelMode='ok';await page.locator('#btn-more-agent').click();await page.locator('#btn-about-agent').click();await page.locator('[data-about="privacy"]').click();await list.getByText('Shared text <strong>literal</strong>',{exact:true}).waitFor();assert.equal(modelCalls.length,before+1);}
    }
    await closePanels(page);
    await page.locator('.magi-node[data-codename="Shinya Takeda"]').click();const desc=page.locator('.magi-desc');await desc.waitFor();await page.waitForTimeout(100);
    if(api!=='legacy'){assert.match(await desc.textContent(),/Future Co <literal>/);assert.match(await desc.textContent(),/Dark Co/);assert.equal(await desc.locator('literal').count(),0);}
    if(native){await page.locator('#app-update').waitFor({state:'visible'});assert.equal(releases.length,1);assert.ok((await page.locator('#app-update').innerText()).includes(nextVersion));assert.equal(await page.locator('#app-update a').getAttribute('href'),'https://tk.st/magi-app/android/');assert.equal(await page.locator('#app-update a').getAttribute('target'),'_blank');
      await page.screenshot({path:resolve(out,name+'.png')});await page.locator('#app-update button').click();await page.reload();await page.locator('.magi-ver').waitFor();await page.waitForTimeout(100);assert.equal(releases.length,blocked?2:1);
      if(!blocked){assert.equal(await page.locator('#app-update').isVisible(),false);await page.evaluate(()=>localStorage.setItem('magi_update_checked','1'));release='v'+laterVersion;await page.reload();await page.locator('#app-update').waitFor({state:'visible'});assert.ok((await page.locator('#app-update').innerText()).includes(laterVersion));}
    }else assert.equal(releases.length,0);
    assert.deepEqual(errors,[]);results.push({name,pass:true,modelCalls:modelCalls.length,releaseCalls:releases.length});console.log(name+' OK');
  }finally{await ctx.close();}
}
try{
  for(const [path,label]of[['/','top'],['/magi-app/www/','PWA']])for(const api of ['ok','failure','legacy'])await scenario(label+'-'+api,path,{api});
  await scenario('PWA-dark','/magi-app/www/',{scheme:'dark'});
  await scenario('PWA-storage-blocked','/magi-app/www/',{blocked:true});
  await scenario('native-ja','/magi-app/www/',{native:true,language:'ja-JP'});
  await scenario('native-en','/magi-app/www/',{native:true});
  await scenario('native-storage-blocked','/magi-app/www/',{native:true,blocked:true});
}finally{writeFileSync(resolve(out,'preview.json'),JSON.stringify(results,null,2)+'\n');await browser.close();await new Promise(r=>server.close(r));}
