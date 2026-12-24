// Pagesの公開前に、同じSHAの合成検査が完了したことをGitHubから読む。欠落時も成功扱いにしない。
// botのpush（GITHUB_TOKEN）はpushの実行を起こさないので、push-with-retry.shが起動するworkflow_dispatchの実行も受け付ける。
// どちらもmainのそのSHAを検査する（pull_requestやフォークの結果は数えない）。
const EVENTS = ['push', 'workflow_dispatch'];
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

// dispatch の head_sha は起動時のブランチを指すため、実行名から検査対象を確定できなければ使わない。
export function checkedSha(run) {
  if (run.event !== 'workflow_dispatch') return run.head_sha;
  if (typeof run.display_title !== 'string') return null;
  if (run.path === '.github/workflows/magi-chat-validation.yml') return /^MAGI Chat Gate ([a-f0-9]{40})$/.exec(run.display_title)?.[1] ?? null;
  if (run.path === '.github/workflows/dependency-update-check.yml') return /^Dependency Update Check ([a-f0-9]{40})$/.exec(run.display_title)?.[1] ?? null;
  return null;
}

function latestRun(data, sha) {
  assert(Array.isArray(data.workflow_runs), 'GitHub応答の形式が不正');
  return data.workflow_runs.filter(r => checkedSha(r) === sha && r.path === '.github/workflows/magi-chat-validation.yml'
    && EVENTS.includes(r.event) && r.repository?.full_name === 'tk33r1/st').sort((a, b) => b.id - a.id)[0];
}
function passed(run) {
  if (!run || run.status !== 'completed') return false;
  assert.equal(run.conclusion, 'success', 'チャット検査が不成功: ' + run.conclusion);
  return true;
}
export function checkRun(data, sha) {
  return passed(latestRun(data, sha));
}
async function readRuns(fetcher) {
  const headers = {Accept: 'application/vnd.github+json', 'User-Agent': 'tk-st-magi-chat-gate'};
  if (process.env.MAGI_CHECK_GITHUB_TOKEN) headers.Authorization = 'Bearer ' + process.env.MAGI_CHECK_GITHUB_TOKEN;
  const response = await fetcher('https://api.github.com/repos/tk33r1/st/actions/workflows/magi-chat-validation.yml/runs?per_page=100', {headers, signal: AbortSignal.timeout(15000)});
  return response.status === 200 ? {data: await response.json()} : {failure: 'HTTP ' + response.status};
}
// Pagesは起動前も待ち、成功を確認できなければ公開を止める。
// Workerは進行中だけ待ち、結果なし・不合格・連続3回の通信失敗・時間切れなら再検査する。
async function poll(sha, reuse, {fetcher = fetch, pause = ms => new Promise(r => setTimeout(r, ms)), timeout = 900000} = {}) {
  assert.match(sha || '', /^[a-f0-9]{40}$/, '完全なコミットSHAが必要');
  const deadline = Date.now() + timeout;
  let failures = 0, readFailure;
  do {
    let result;
    try { result = await readRuns(fetcher); } catch (error) { result = {failure: error?.name || 'failed'}; }
    readFailure = result.data ? null : result.failure || 'empty';
    if (result.data) {
      failures = 0;
      const run = latestRun(result.data, sha);
      if (reuse && !run) return false;
      if (run?.status === 'completed') return reuse ? run.conclusion === 'success' : passed(run);
    } else if (reuse && ++failures >= 3) return false;
    if (Date.now() >= deadline) break;
    if (!reuse) console.log(readFailure ? 'GitHubの検査結果を読めないため読み直します（' + readFailure + '）' : '同じコミットのMAGI Chat Gate完了を待っています');
    await pause(Math.min(reuse ? 20000 : 60000, Math.max(0, deadline - Date.now())));
  } while (Date.now() < deadline);
  if (reuse) return false;
  if (readFailure) throw new Error('GitHubの検査結果を取得できないため公開を停止（' + readFailure + '）');
  throw new Error('チャット検査の成功を確認できないため公開を停止');
}
export const reuseCheck = (sha, options) => poll(sha, true, options);
export const waitForCheck = (sha, options) => poll(sha, false, options);
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const task = process.argv.includes('--reuse')
    ? reuseCheck(process.env.CHECK_SHA).then(passed => {
      console.error(passed ? '同じコミットの検査が合格済みなので、その結果を使います' : '使える合格の結果が無いので、公開の前に検査します');
      console.log('passed=' + passed);
    })
    : waitForCheck(process.env.CF_PAGES_COMMIT_SHA);
  task.catch(e => { console.error(e.message); process.exitCode = 1; });
}
