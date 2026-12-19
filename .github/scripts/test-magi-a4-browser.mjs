// A4の更新履歴を本物の画面で確認。上流AIと解析はすべて模擬する。
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFileSync,existsSync,mkdirSync,writeFileSync} from 'node:fs';
import {resolve,sep,extname} from 'node:path';
import {execFileSync} from 'node:child_process';
import {chromium} from 'playwright';
const remote=process.argv.find(v=>v.startsWith('--base='))?.slice(7);
if(remote && remote!=='https://tk.st')throw new Error('publication_base_not_allowed');
const root=resolve('.'),out=resolve('workers/.wrangler/magi2-dialogue-a4/'+(remote?'public-browser':'browser'));mkdirSync(out,{recursive:true});
const data=JSON.parse(readFileSync('data/magi-versions.json','utf8'));
const modelsFile=resolve(out,'models.json');
execFileSync(process.execPath,['.github/scripts/eval-magi-models.mjs','--check','--models-output='+modelsFile]);
const models=JSON.parse(readFileSync(modelsFile,'utf8'));
const server=createServer((req,res)=>{let path=new URL(req.url,'http://localhost').pathname;if(path.endsWith('/'))path+='index.html';
 const f=resolve(root,'.'+path);if(!f.startsWith(root+sep)||!existsSync(f)){res.writeHead(404);res.end();return;}
 res.writeHead(200,{'Content-Type':({'.html':'text/html; charset=utf-8','.js':'application/javascript','.json':'application/json'})[extname(f)]||'application/octet-stream'});res.end(readFileSync(f));});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin=remote || 'http://localhost:'+server.address().port;
async function closePages(page) { while (await page.locator('.agent-page-back:visible').count()) await page.locator('.agent-page-back:visible').click(); }
const browser=await chromium.launch(),results=[];
try {
 for(const [label,path,width,lang,theme] of [['home-ja-light','/',1280,'ja','light'],['home-en-dark','/',390,'en','dark'],['app-ja-dark','/magi-app/www/',390,'ja','dark'],['app-en-light','/magi-app/www/',1280,'en','light']]){
  const page=await browser.newPage({viewport:{width,height:900},serviceWorkers:'block'}),errors=[],formats=[];let mode='normal',calls=0;
  await page.routeWebSocket('**/*',socket=>socket.close());
  page.on('pageerror',e=>errors.push(e.message));await page.addInitScript(()=>(localStorage.setItem('st-analytics','off'),sessionStorage.setItem('magi_transport','sse')));
  await page.route('**/*',async route=>{const url=new URL(route.request().url());
   if(url.pathname==='/magi2/versions'){calls++;formats.push(url.searchParams.get('format'));const payload=structuredClone(data);if(mode==='xss')payload.versions[0].changes[lang][0]='<img src=x onerror=alert(1)> & <確認>';
    if(mode==='micro')payload.versions=['7.3.1','7.3','7.2.6','7.25','6.1','6.09','6.01','6.0','5.99','5.91','5.9'].map(version=>({...structuredClone(data.versions[0]),version}));
    if(mode==='invalid')payload.versions[0].version='6.00';
    return route.fulfill(mode==='failure'?{status:503,body:''}:{json:payload,headers:{'Access-Control-Allow-Origin':origin}});}
   if(url.pathname==='/magi2/models')return route.fulfill({json:models});
   if(url.pathname==='/magi2/chat'){const event=(name,data)=>`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
    const body=route.request().postDataJSON();
    return route.fulfill({contentType:'text/event-stream',headers:{'Access-Control-Allow-Origin':origin},body:
      (body.privacy_contract?event('session',{conversation_mode:body.conversation_mode,personalization_applied:!!body.personalization}):'')
      +event('classification',{version:1,intent:'research',mode:'fact',fresh:'no',votable:'no',site_pages:'no',magi_candidate:false,reply_language:{version:1,code:lang,source:'ui'}})
      +event('integrated',{delta:'回答しました。'})+event('done',{})});}
   if(url.origin!==origin)return route.fulfill({body:''});return route.continue();});
  async function open(){await page.goto(origin+path,{waitUntil:'domcontentloaded'});await page.locator('#agent-input').waitFor({state:'attached'}); if(path==='/'){await page.waitForFunction(()=>!document.getElementById('input-line').classList.contains('hidden'));await page.evaluate(()=>openAgentDock());} await page.locator('#btn-versions-agent').waitFor();
   await page.evaluate(({lang,theme})=>{if(typeof setLanguage==='function')setLanguage(lang);document.documentElement.lang=lang;document.documentElement.setAttribute('data-theme',theme);},{lang,theme});}
  await open();assert.equal(calls,0);
  await page.screenshot({path:resolve(out,label+'-splash.png'),animations:'disabled'});
  assert.equal(await page.locator('#btn-info-agent').count(),0);
  await page.locator('#btn-more-agent').click(); await page.locator('#btn-about-agent').click();
  assert.deepEqual(await page.locator('[data-about]').evaluateAll(list=>list.map(b=>b.dataset.about)),['faq','bug','terms','privacy','version']);
  assert.equal(await page.locator('#btn-about-agent .menu-next').count(),1);
  assert.equal(await page.locator('.agent-info-page .agent-panel-close').count(),0);
  await page.screenshot({path:resolve(out,label+'-about.png'),animations:'disabled'});
  for (const section of ['faq','terms','version']) {
    await page.locator('[data-about="'+section+'"]').click();
    await page.locator('.agent-page-back:visible').click();
    assert.equal(await page.locator('#agent-about-panel').count(),1);
  }
  await page.locator('[data-about="privacy"]').click();await page.locator('#agent-info-panel').waitFor();
  await page.screenshot({path:resolve(out,label+'-privacy.png'),animations:'disabled'});
  await closePages(page);
  await page.locator('#btn-versions-agent').click();assert.equal(await page.locator('#agent-version-info-panel').count(),1);await page.locator('.agent-open-versions').click();await page.locator('.agent-versions-list section').first().waitFor();
  assert.equal(await page.locator('.agent-versions-list section').count(),data.versions.length);
  assert.equal(await page.locator('.agent-versions-list h3').first().textContent(),'ver '+data.versions[0].version);
  assert.equal(await page.locator('.agent-versions-title').textContent(),lang==='ja'?'更新履歴':'Release History');
  const list=page.locator('.agent-versions-list');assert.equal(await list.getAttribute('lang'),lang);
  assert.equal(await list.evaluate(e=>e.scrollHeight>e.clientHeight),true);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await page.screenshot({path:resolve(out,label+'.png'),animations:'disabled'});
  await list.evaluate(e=>e.scrollTop=e.scrollHeight);
  assert.equal(await list.locator('h3').last().textContent(),lang==='ja'?'初期のWeb版':'Initial web releases');
  const headings=await list.locator('h3').allTextContents();
  for(const version of ['3.4','3.3','3.2','3.1','3.0','2.4','2.3','2.2','2.1'])assert(headings.includes('ver '+version),version+' remains a separate release');
  await list.locator('h3').filter({hasText:/^ver 3\.4$/}).scrollIntoViewIfNeeded();
  await page.screenshot({path:resolve(out,label+'-older-releases.png'),animations:'disabled'});
  if(path==='/'){await page.evaluate(()=>setLanguage('en'));assert.equal(await list.getAttribute('lang'),'en');assert.equal(await page.locator('.agent-versions-title').textContent(),'Release History');}
  await closePages(page);await page.locator('#btn-versions-agent').click();assert.equal(await page.locator('#agent-version-info-panel').count(),1);await page.locator('.agent-open-versions').click();assert.equal(calls,1);
  mode='xss';await open();await page.locator('#btn-versions-agent').click();assert.equal(await page.locator('#agent-version-info-panel').count(),1);await page.locator('.agent-open-versions').click();await list.locator('section').first().waitFor();assert.equal(await list.locator('img').count(),0);assert.ok((await list.textContent()).includes('<img src=x onerror=alert(1)>'));
  mode='micro';await open();await page.locator('#btn-versions-agent').click();assert.equal(await page.locator('#agent-version-info-panel').count(),1);await page.locator('.agent-open-versions').click();await list.locator('section').first().waitFor();
  assert.deepEqual(await list.locator('h3').allTextContents(),['7.3.1','7.3','7.2.6','7.25','6.1','6.09','6.01','6.0','5.99','5.91','5.9'].map(v=>'ver '+v));
  mode='invalid';await open();await page.locator('#btn-versions-agent').click();assert.equal(await page.locator('#agent-version-info-panel').count(),1);await page.locator('.agent-open-versions').click();await list.locator('[role=status]').filter({hasText:/取得できませんでした|Could not load/}).waitFor();
  mode='failure';await open();await page.locator('#btn-versions-agent').click();assert.equal(await page.locator('#agent-version-info-panel').count(),1);await page.locator('.agent-open-versions').click();await list.locator('[role=status]').filter({hasText:/取得できませんでした|Could not load/}).waitFor();
  await closePages(page);await page.locator('#agent-input').fill('履歴取得の失敗後の確認');await page.locator('#agent-send').click();await page.locator('.agent-turn .agent-reply').filter({hasText:'回答しました。'}).waitFor();
  assert.deepEqual(errors,[]);assert.ok(formats.length && formats.every(v=>v==='4'));results.push({label,pass:true,microVersions:true,completeHistory:true,format:4});console.log(label+' OK');await page.close();
 }
 writeFileSync(resolve(out,'results.json'),JSON.stringify(results,null,2));
}finally{await browser.close();await new Promise(r=>server.close(r));}
