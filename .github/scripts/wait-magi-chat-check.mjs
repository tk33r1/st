// Pagesの公開前に、同じSHAの合成検査が完了したことをGitHubから読む。欠落時も成功扱いにしない。
// botのpush（GITHUB_TOKEN）はpushの実行を起こさないので、push-with-retry.shが起動するworkflow_dispatchの実行も受け付ける。
// どちらもmainのそのSHAを検査する（pull_requestやフォークの結果は数えない）。
const EVENTS = ['push', 'workflow_dispatch'];
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

// dispatch の head_sha は起動時の main。名前に固定SHAがあればそれを使い、未知の形式は拒否する。
function checkedSha(run) {
  if (run.event !== 'workflow_dispatch') return run.head_sha;
  const title = run.display_title || '';
  if (!title.startsWith('MAGI Chat Gate ')) return run.head_sha; // SHA指定の無い旧形式
  const match = /^MAGI Chat Gate ([a-f0-9]{40})$/.exec(title);
  return match ? match[1] : null;
}

function latestRun(data, sha) {
  assert(Array.isArray(data.workflow_runs), 'GitHub応答の形式が不正');
  return data.workflow_runs.filter(r => checkedSha(r) === sha && r.path === '.github/workflows/magi-chat-validation.yml'
    && EVENTS.includes(r.event) && r.repository?.full_name === 'tk33r1/st').sort((a, b) => b.id - a.id)[0];
}
export function checkRun(data, sha) {
  const run = latestRun(data, sha);
  if (!run || run.status !== 'completed') return false;
  assert.equal(run.conclusion, 'success', 'チャット検査が不成功: ' + run.conclusion);
  return true;
}
async function readRuns(fetcher) {
  const headers = {Accept: 'application/vnd.github+json', 'User-Agent': 'tk-st-magi-chat-gate'};
  if (process.env.MAGI_CHECK_GITHUB_TOKEN) headers.Authorization = 'Bearer ' + process.env.MAGI_CHECK_GITHUB_TOKEN;
  const response = await fetcher('https://api.github.com/repos/tk33r1/st/actions/workflows/magi-chat-validation.yml/runs?per_page=100', {headers, signal: AbortSignal.timeout(15000)});
  return response.status === 200 ? {data: await response.json()} : {failure: 'HTTP ' + response.status};
}
// magi2のWorkerの公開用。同じSHAの検査が合格済みならtrue。進行中なら終わりを待つ。
// 検査が無い・不成功・読めない・終わらないときはfalse（呼び出し側が検査をやり直す）。
export async function reuseCheck(sha, {fetcher = fetch, pause = ms => new Promise(r => setTimeout(r, ms)), timeout = 900000} = {}) {
  assert.match(sha || '', /^[a-f0-9]{40}$/, '完全なコミットSHAが必要');
  const deadline = Date.now() + timeout;
  for (let failures = 0; ;) {
    let result;
    try { result = await readRuns(fetcher); } catch (error) { result = {failure: error?.name || 'failed'}; }
    if (result.data) {
      failures = 0;
      const run = latestRun(result.data, sha);
      if (!run) return false;
      if (run.status === 'completed') return run.conclusion === 'success';
    } else if (++failures >= 3) return false;
    if (Date.now() >= deadline) return false;
    await pause(Math.min(20000, Math.max(0, deadline - Date.now())));
  }
}
export async function waitForCheck(sha, {fetcher = fetch, pause = ms => new Promise(r => setTimeout(r, ms)), timeout = 900000} = {}) {
  assert.match(sha || '', /^[a-f0-9]{40}$/, 'Pagesの完全なコミットSHAが必要');
  const deadline = Date.now() + timeout;
  let readFailure = null;
  do {
    // GitHubを読めない1回（読み取りの制限・通信の失敗）では止めず、期限まで読み直す。読めないまま期限が来たら公開しない
    let data = null;
    try {
      const result = await readRuns(fetcher);
      if (result.data) data = result.data; else readFailure = result.failure || 'empty';
    } catch (error) { readFailure = error?.name || 'failed'; }
    if (data) { readFailure = null; if (checkRun(data, sha)) return; }
    if (Date.now() >= deadline) break;
    console.log(readFailure ? 'GitHubの検査結果を読めないため読み直します（' + readFailure + '）' : '同じコミットのMAGI Chat Gate完了を待っています');
    await pause(Math.min(60000, Math.max(0, deadline - Date.now())));
  } while (Date.now() < deadline);
  if (readFailure) throw new Error('GitHubの検査結果を取得できないため公開を停止（' + readFailure + '）');
  throw new Error('チャット検査の成功を確認できないため公開を停止');
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const task = process.argv.includes('--reuse')
    ? reuseCheck(process.env.CHECK_SHA).then(passed => {
      console.error(passed ? '同じコミットの検査が合格済みなので、その結果を使います' : '使える合格の結果が無いので、公開の前に検査します');
      console.log('passed=' + passed);
    })
    : waitForCheck(process.env.CF_PAGES_COMMIT_SHA);
  task.catch(e => { console.error(e.message); process.exitCode = 1; });
}
