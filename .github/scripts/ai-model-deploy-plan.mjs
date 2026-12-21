// 新しいAIモデルへ切り替えたとき、Worker を自動で公開してよいかを決める（ai-model-watch.yml の plan ジョブ）。
//
// 自動の公開は main の最新をそのまま出すので、まだ公開するつもりのない Worker の変更が main にあると一緒に出てしまう
// （2026-12-15、モデルの切り替えと一緒に MAGI の更新履歴の追記まで出た）。そこで、本番の版に残したコミット
// （`wrangler deploy --message`）から公開するコミットまでに、その Worker のバンドルに入るファイルが
// モデルの設定・価格表・人格カード以外で変わっていないときだけ公開する。
// 本番のコミットが読めない（手元から注記なしで出した・-dirty・履歴に無い）ときも、自動では公開しない。
//
// 使い方: node ai-model-deploy-plan.mjs --workers '["magi2"]' --sha <公開するコミット>
//   CLOUDFLARE_API_TOKEN・CLOUDFLARE_ACCOUNT_ID が要る（読み取りだけで、Cloudflare には書き込まない）。
//   GITHUB_OUTPUT に deploy（公開してよい Worker の JSON 配列）と held（見送った Worker と理由の JSON 配列）を書く。
import {execFileSync} from 'node:child_process';
import {appendFileSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, relative, resolve, sep} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {isCommitSha, isVersionId} from './magi2-deploy-contract.mjs';
import {limitedJSON} from './magi2-deploy-http.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
// 変わっていても公開してよいもの。モデルの設定、換算表、bot が作り直す人格カード。
export const ALLOWED_CHANGES = Object.freeze(['config/ai-models.json', 'data/magi-context.json', 'data/magi-usage-pricing.json']);

export function workerName(worker, root = repo) {
  const toml = readFileSync(join(root, 'workers', worker, 'wrangler.toml'), 'utf8');
  const name = toml.match(/^name\s*=\s*"([a-z][a-z0-9-]*)"/m)?.[1];
  if (!name) throw new Error('worker_name_missing: ' + worker);
  return name;
}

// 本番に出ている版（100% の1版だけ）の注記から、公開したコミットを読む。読めなければ null
export async function deployedSha({accountId, token, name, fetcher = fetch}) {
  if (!/^[a-f0-9]{32}$/i.test(accountId || '') || !token) throw new Error('cloudflare_configuration');
  const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/${name}`;
  const get = async path => {
    let res;
    try { res = await fetcher(base + path, {method: 'GET', headers: {Authorization: 'Bearer ' + token}, redirect: 'error', signal: AbortSignal.timeout(10000)}); }
    catch { throw new Error('cloudflare_transport_failed'); }
    if (!res.ok) { await res.body?.cancel().catch(() => {}); throw new Error('cloudflare_http_' + res.status); }
    const data = await limitedJSON(res, 1048576);
    if (data?.success !== true || !data.result) throw new Error('cloudflare_api_failed');
    return data.result;
  };
  const row = (await get('/deployments'))?.deployments?.[0];
  const versions = row?.versions;
  if (!Array.isArray(versions) || versions.length !== 1 || versions[0].percentage !== 100 || !isVersionId(versions[0].version_id)) return null;
  const message = (await get('/versions/' + versions[0].version_id))?.annotations?.['workers/message'];
  return isCommitSha(message) ? message : null;
}

// その Worker のバンドルに実際に入るファイル（wrangler の試し組み立ての metafile）と、設定・DB更新のファイル
export function bundleInputs(worker, root = repo) {
  const dir = mkdtempSync(join(tmpdir(), 'ai-model-plan-'));
  try {
    execFileSync('npx', ['wrangler', 'deploy', '--dry-run', '--outdir', join(dir, 'out'), '--metafile', join(dir, 'meta.json'),
      '--config', `${worker}/wrangler.toml`], {cwd: join(root, 'workers'), stdio: ['ignore', 'ignore', 'pipe'], shell: process.platform === 'win32'});
    const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'));
    const files = Object.keys(meta.inputs).map(p => relative(root, resolve(root, 'workers', worker, p)).split(sep).join('/'))
      .filter(p => !p.startsWith('..') && !p.includes('node_modules/'));
    return [...new Set([...files, `workers/${worker}/wrangler.toml`, `workers/${worker}/migrations`])].sort();
  } finally { rmSync(dir, {recursive: true, force: true}); }
}

const gitRun = (root, args) => execFileSync('git', args, {cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']});

export function decide({worker, deployed, target, inputs, git = args => gitRun(repo, args)}) {
  if (!deployed) return {worker, ok: false, reason: 'unknown', files: []};
  try { git(['cat-file', '-e', deployed + '^{commit}']); } catch { return {worker, ok: false, reason: 'unknown', files: []}; }
  const changed = git(['diff', '--name-only', deployed, target, '--', ...inputs]).split('\n').filter(Boolean);
  const files = changed.filter(f => !ALLOWED_CHANGES.includes(f));
  return files.length ? {worker, ok: false, reason: 'pending', files, deployed} : {worker, ok: true, reason: '', files: [], deployed};
}

async function main(args) {
  const value = name => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
  const workers = JSON.parse(value('--workers') || '[]'), sha = value('--sha');
  if (!Array.isArray(workers) || workers.some(w => !/^[a-z][a-z0-9-]*$/.test(w)) || !isCommitSha(sha)) throw new Error('usage: --workers <JSON> --sha <commit>');
  const results = [];
  for (const worker of workers) {
    const deployed = await deployedSha({accountId: process.env.CLOUDFLARE_ACCOUNT_ID, token: process.env.CLOUDFLARE_API_TOKEN, name: workerName(worker)});
    results.push(decide({worker, deployed, target: sha, inputs: bundleInputs(worker)}));
  }
  const deploy = results.filter(r => r.ok).map(r => r.worker);
  const held = results.filter(r => !r.ok).map(({worker, reason, files}) => ({worker, reason, files: files.slice(0, 20)}));
  console.log(JSON.stringify({deploy, held}, null, 2));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `deploy=${JSON.stringify(deploy)}\nheld=${JSON.stringify(held)}\n`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
