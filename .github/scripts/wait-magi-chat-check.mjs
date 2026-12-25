// Pagesの公開前に、同じSHAの合成検査が完了したことをGitHubから読む。欠落時も成功扱いにしない。
// botのpush（GITHUB_TOKEN）はpushの実行を起こさないので、push-with-retry.shが起動するworkflow_dispatchの実行も受け付ける。
// どちらもmainのそのSHAを検査する（pull_requestやフォークの結果は数えない）。
// マージ前のブランチと中身が同じなら、そのブランチの合格も使う（sameTreePassed）。
const EVENTS = ['push', 'workflow_dispatch'];
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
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

// 新しく始まった順
function gateRuns(data, matches) {
  assert(Array.isArray(data.workflow_runs), 'GitHub応答の形式が不正');
  return data.workflow_runs.filter(r => matches(r) && r.path === '.github/workflows/magi-chat-validation.yml'
    && EVENTS.includes(r.event) && r.repository?.full_name === 'tk33r1/st').sort((a, b) => b.id - a.id);
}
const latestRun = (data, sha) => gateRuns(data, r => checkedSha(r) === sha)[0];
// PRをsquashしたmainのコミットは、SHAは違っても中身（Gitのtree。検査の定義も含む）がブランチの先頭と同じことが多い。
// 同じ中身のpushの検査のうち最後に終わったものが24時間以内に合格していれば、新しいSHAの検査の終わりを待たない。
// 古い検査をやり直すと、後から始まった検査より後に終わる。どちらの順で見ても合格のときだけ使う。
// dispatchのhead_commitは検査対象ではなく起動時のmainを指すので使わない。
// やり直し中の検査（run_attemptが2以上）は、前の回が不合格だったとみなし、終わるまで古い合格に戻らない。
// mainの合格は数えない。同じ中身の合格を使って検査を省いただけの実行（--merged）もあり、数えると24時間の期限が延び続ける。mainの不合格は数える。
const TREE_MAX_AGE = 24 * 60 * 60 * 1000;
export function sameTreePassed(data, tree, now = Date.now()) {
  if (!/^[a-f0-9]{40}$/.test(tree || '')) return false;
  const runs = gateRuns(data, r => r.event === 'push' && r.head_commit?.tree_id === tree && (r.status === 'completed' || r.run_attempt > 1)
    && !(r.head_branch === 'main' && r.status === 'completed' && r.conclusion === 'success'));
  if (!runs.length || runs.some(r => r.status !== 'completed')) return false;
  const ended = r => Date.parse(r.updated_at);
  const last = runs.reduce((a, b) => ended(b) > ended(a) ? b : a);
  return [runs[0], last].every(r => r.conclusion === 'success' && now - ended(r) <= TREE_MAX_AGE);
}
// 手元に無いコミットなど、中身を確かめられないときは使わない（いつもどおりSHAの検査を待つ）
function treeOf(sha) {
  try { return execFileSync('git', ['rev-parse', '--verify', sha + '^{tree}'], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}).trim(); }
  catch { return undefined; }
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
async function poll(sha, reuse, {tree, fetcher = fetch, pause = ms => new Promise(r => setTimeout(r, ms)), timeout = 900000} = {}) {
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
      // そのSHAの結果が出ていれば、それを優先する（不合格なら、同じ中身の合格があっても止める）
      if (run?.status === 'completed') return reuse ? run.conclusion === 'success' : passed(run);
      if (!(run?.run_attempt > 1) && sameTreePassed(result.data, tree)) {
        console.error('同じ中身のコミットが検査に合格済みなので、その結果を使います');
        return true;
      }
      if (reuse && !run) return false;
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
// mainのGateが、マージ前のブランチの合格で検査を省けるかを1回だけ読む。読めない・確かめられないときは省かない。
// 自分の実行をやり直したとき（run_attemptが2以上）は、sameTreePassedが「やり直し中」とみなすので、全部検査する。
export async function mergedCheckPassed(tree, {fetcher = fetch} = {}) {
  try {
    const {data} = await readRuns(fetcher);
    return Boolean(data) && sameTreePassed(data, tree);
  } catch { return false; }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const task = process.argv.includes('--merged')
    ? mergedCheckPassed(treeOf(process.env.CHECK_SHA)).then(passed => {
      console.error(passed ? '同じ中身のブランチが検査に合格済みなので、ここでは検査を省きます' : '同じ中身の合格を確かめられないので、検査します');
      console.log('passed=' + passed);
    })
    : process.argv.includes('--reuse')
    ? reuseCheck(process.env.CHECK_SHA, {tree: treeOf(process.env.CHECK_SHA)}).then(passed => {
      console.error(passed ? '同じコミットか同じ中身の検査が合格済みなので、その結果を使います' : '使える合格の結果が無いので、公開の前に検査します');
      console.log('passed=' + passed);
    })
    : waitForCheck(process.env.CF_PAGES_COMMIT_SHA, {tree: treeOf(process.env.CF_PAGES_COMMIT_SHA)});
  task.catch(e => { console.error(e.message); process.exitCode = 1; });
}
