import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {isWorkerInput,workerInputs,assertBundleInputs,deploymentMessage} from './magi2-deploy-message.mjs';

test('文書や eval 専用のファイルは本番の依存に数えない',()=>{
  assert.equal(isWorkerInput('workers/magi2/research.js'),true);
  assert.equal(isWorkerInput('workers/magi2/src/eval.js'),false);
  assert.equal(isWorkerInput('workers/magi2/README.md'),false);
});

test('公開の注記はコミットを指し、本番の依存に未コミットの変更があれば -dirty を付ける',()=>{
  const dir=mkdtempSync(join(tmpdir(),'magi2-deploy-message-'));
  const git=(...args)=>execFileSync('git',['-c','core.hooksPath='+join(dir,'no-hooks'),'-c','commit.gpgsign=false',...args],{cwd:dir,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  const write=(path,value)=>{mkdirSync(dirname(join(dir,path)),{recursive:true});writeFileSync(join(dir,path),value);};
  try {
    git('init','-b','main');git('config','user.name','Synthetic test');git('config','user.email','synthetic@example.test');
    write('workers/magi2/README.md','old\n');write('data/magi-versions.json','{}\n');git('add','.');git('commit','-m','initial');
    assert.equal(deploymentMessage(dir),git('rev-parse','HEAD'));
    write('workers/magi2/README.md','new\n');assert.equal(deploymentMessage(dir),git('rev-parse','HEAD'),'文書の変更は -dirty にしない');
    write('workers/magi2/research.js','var test=1;\n');assert.ok(deploymentMessage(dir).endsWith('-dirty'),'未追跡の依存');
    rmSync(join(dir,'workers/magi2/research.js'));
    write('data/magi-versions.json','{"x":1}\n');assert.ok(deploymentMessage(dir).endsWith('-dirty'),'変更した依存');
  } finally {assert.equal(dirname(dir),resolve(tmpdir()));rmSync(dir,{recursive:true,force:true});}
});

test('本番Workerの静的import一覧と宣言を照合する',()=>{
  const root=resolve('.'),seen=new Set(),visit=path=>{
    if(seen.has(path))return;seen.add(path);
    if(!path.endsWith('.js'))return;
    const source=readFileSync(join(root,path),'utf8');
    for(const m of source.matchAll(/^import .* from ['"]([^'"]+)['"];?$/gm)) {
      const target=resolve(root,dirname(path),m[1]).slice(root.length+1).replaceAll('\\','/');visit(target);
    }
  };visit('workers/magi2/src/index.js');
  assert.deepEqual([...seen].sort(),workerInputs.filter(p=>!p.endsWith('wrangler.toml')).sort());
  const metadata={inputs:Object.fromEntries([...seen].map(p=>[p.startsWith('workers/magi2/')?p.slice(14):'../../'+p,{}]))};
  assert.doesNotThrow(()=>assertBundleInputs(metadata));
  metadata.inputs['unused.js']={};assert.throws(()=>assertBundleInputs(metadata),/drift/);
});
