// magi2 の手動公開で `wrangler deploy --message` に渡す値を作る。
// 公開したコミットを Cloudflare の版に残し、本番の依存に未コミットの変更があれば `-dirty` を付ける。
// 使い方（リポジトリのルートで）: node .github/scripts/magi2-deploy-message.mjs
import {execFileSync} from 'node:child_process';
import {resolve,join,relative,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';

const repo=fileURLToPath(new URL('../../',import.meta.url));
// 本番エントリの依存だけを宣言する。eval専用src/eval.jsは含めない。
// 依存を足したらここにも足す（test-magi2-deploy-message.mjs が src/index.js の import と照合する）。
export const workerInputs=Object.freeze([
  'workers/magi2/src/index.js',
  ...['bytes','classification','languages','magi-mode','personas','privacy','qa-budget','reactions','research','search-scope',
    'secret','site-rank','site-search','speech','usage-cost','versions','version-history'].map(name=>'workers/magi2/'+name+'.js'),
  'config/ai-models.json','data/magi-context.json','data/magi-usage-pricing.json','data/magi-versions.json','workers/magi2/wrangler.toml',
]);
export const isWorkerInput=path=>workerInputs.includes(path);
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);

function git(root,args) {
  return execFileSync('git',['-c','core.hooksPath='+join(tmpdir(),'magi2-no-hooks'),'-c','core.fsmonitor=false',...args],
    {cwd:root,encoding:'utf8',maxBuffer:16*1024*1024,stdio:['ignore','pipe','pipe']});
}
export function deploymentMessage(root=repo) {
  const sha=git(root,['rev-parse','--verify','--end-of-options','HEAD^{commit}']).trim();
  const dirty=git(root,['diff','--name-only','-z','HEAD','--',...workerInputs])
    +git(root,['ls-files','--others','--exclude-standard','-z','--',...workerInputs]);
  return sha+(dirty?'-dirty':'');
}
// wrangler の --metafile の入力一覧と宣言を照合する。
export function assertBundleInputs(metadata,root=repo) {
  const actual=Object.keys(metadata.inputs).map(p=>relative(root,resolve(root,'workers/magi2',p)).split(sep).join('/'))
    .filter(p=>/^(?:workers\/magi2\/|config\/|data\/)/.test(p)).sort();
  const expected=workerInputs.filter(p=>!p.endsWith('wrangler.toml')).sort();
  if(!equal(actual,expected))throw new Error('worker_dependency_drift: '+JSON.stringify({actual,expected}));
}

function main(args) {
  const i=args.indexOf('--root');
  const usage='Usage: magi2-deploy-message.mjs [--root <dir>]';
  if(i>=0&&(i+1>=args.length||args[i+1].startsWith('--')))throw new Error(usage);
  // 旧名の --deployment-message は受け付けて無視する（手元の手順書の書き方を壊さない）。
  if(args.some((a,j)=>a!=='--deployment-message'&&a!=='--root'&&!(i>=0&&j===i+1)))throw new Error(usage);
  console.log(deploymentMessage(resolve(i>=0?args[i+1]:repo)));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){try{main(process.argv.slice(2));}catch(error){console.error(error.message);process.exitCode=1;}}
