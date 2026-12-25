import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {checkRun, mergedCheckPassed, reuseCheck, sameTreePassed, waitForCheck} from './wait-magi-chat-check.mjs';
import {readdirSync, readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {root} from './magi-chat-contract.mjs';
const sha = 'a'.repeat(40);
const run = (overrides = {}) => ({id: 1, head_sha: sha, path: '.github/workflows/magi-chat-validation.yml', event: 'push',
  repository: {full_name: 'tk33r1/st'}, status: 'completed', conclusion: 'success', ...overrides});
test('Pages: 同じSHAの成功だけを受け付ける', () => assert.equal(checkRun({workflow_runs: [run()]}, sha), true));
test('Pages: botのpushで起動した同じSHAの検査も受け付ける', () => {
  assert.equal(checkRun({workflow_runs: [run({event: 'workflow_dispatch', display_title: 'MAGI Chat Gate ' + sha})]}, sha), true);
});

test('PagesとWorker: pushだけがhead_shaを使い、検査対象が不明なdispatchは使わない', async () => {
  assert.equal(checkRun({workflow_runs:[run({display_title:'MAGI Chat Gate '+'b'.repeat(40)})]},sha),true);
  const invalid = ['main', sha.slice(1), sha + 'a', sha.toUpperCase(), sha + ' suffix'].map(s => 'MAGI Chat Gate ' + s);
  for (const display_title of [undefined, null, '', 'unknown', 'MAGI Chat Gate', ['MAGI Chat Gate ' + sha], ...invalid]) {
    const data = {workflow_runs: [run({event: 'workflow_dispatch', display_title})]};
    assert.equal(checkRun(data, sha), false);
    assert.equal(await reuseCheck(sha, {fetcher: async () => ({status: 200, json: async () => data}), timeout: 0}), false);
  }
});

test('bot: pushをやり直した後は成功したSHAに固定して検査を起動する', () => {
  const bash = process.platform === 'win32' ? resolve(process.env.ProgramFiles, 'Git/bin/bash.exe') : 'bash';
  // 外部のGit・GitHubへ接続しない。1回目のpushは失敗、2回目のpush直後にもHEADが進む。
  const mock = `
    head=${sha}
    git() {
      case "$1" in
        pull|rebase) return 0 ;;
        rev-parse) echo "$head" ;;
        push)
          echo "push $3"
          if [ "$head" = "${sha}" ]; then head=${'b'.repeat(40)}; return 1; fi
          head=${'c'.repeat(40)} ;;
        log) echo "update" ;;
        *) exit 2 ;;
      esac
    }
    gh() { echo "gh $*"; }
    sleep() { :; }
    source .github/scripts/push-with-retry.sh
  `;
  const result = spawnSync(bash, ['--noprofile', '--norc', '-c', mock], {cwd: root, encoding: 'utf8'});
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  const pushed = 'b'.repeat(40);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
    'push ' + sha + ':refs/heads/main', 'push ' + pushed + ':refs/heads/main',
    'gh workflow run magi-chat-validation.yml --ref main -f sha=' + pushed
  ]);
});

test('Pages: mainが進んだ後のdispatchも、実際の検査SHAだけに適用する', () => {
  const other='b'.repeat(40), dispatched=run({event:'workflow_dispatch',head_sha:other,display_title:'MAGI Chat Gate '+sha});
  assert.equal(checkRun({workflow_runs:[dispatched]},sha),true);
  assert.equal(checkRun({workflow_runs:[dispatched]},other),false);
  assert.equal(checkRun({workflow_runs:[run({event:'issue_comment',display_title:'MAGI Chat Gate '+sha})]},sha),false);
  assert.equal(checkRun({workflow_runs:[run({event:'workflow_dispatch',display_title:'MAGI Chat Gate main'})]},sha),false);
});

test('Pages: dispatchの起動SHAで絞らず、固定した検査SHAの結果を読む', async () => {
  await waitForCheck(sha,{fetcher:async url=>{
    assert.equal(new URL(url).searchParams.has('head_sha'),false);
    return {status:200,json:async()=>({workflow_runs:[run({event:'workflow_dispatch',head_sha:'b'.repeat(40),display_title:'MAGI Chat Gate '+sha})]})};
  }});
  const workflow=readFileSync(resolve(root,'.github/workflows/magi-chat-validation.yml'),'utf8');
  assert.match(workflow,/run-name: MAGI Chat Gate \$\{\{ inputs.sha \|\| github.sha \}\}/);
  assert.match(workflow,/workflow_dispatch:\n    inputs:\n      sha:/);
  assert.match(workflow,/CHECK_SHA: \$\{\{ inputs.sha \}\}/);
  assert.match(workflow,/\^\[a-f0-9\]\{40\}\$/);
  for(const job of ['browser','android'])assert.ok(workflow.includes(job+':\n    needs: [target, merged]\n'));
});
for (const overrides of [{head_sha: 'b'.repeat(40)}, {path: '.github/workflows/ai-models.yml'}, {event: 'pull_request'}, {status: 'queued'}, {repository: {full_name: 'fork/st'}}]) {
  test('Pages: 別の結果や未完了を合格にしない ' + JSON.stringify(overrides), () => assert.equal(checkRun({workflow_runs: [run(overrides)]}, sha), false));
}
for (const conclusion of ['failure', 'cancelled', 'skipped', 'neutral', 'timed_out']) test('Pages: ' + conclusion + 'で公開を停止', () => assert.throws(() => checkRun({workflow_runs: [run({conclusion})]}, sha)));
test('Pages: 古い成功があっても最新の失敗で止める', () => assert.throws(() => checkRun({workflow_runs: [run(), run({id: 2, conclusion: 'failure'})]}, sha)));
test('Pages: 結果がなければ期限後に拒否する', async () => {
  await assert.rejects(waitForCheck(sha, {timeout: 0, fetcher: async () => ({status: 200, json: async () => ({workflow_runs: []})})}), /停止/);
});
test('Pages: 通信エラーも公開拒否（期限まで読めなければ止める）', async () => {
  await assert.rejects(waitForCheck(sha, {timeout: 0, fetcher: async () => ({status: 403})}), /取得できない/);
  await assert.rejects(waitForCheck(sha, {timeout: 0, fetcher: async () => { throw new TypeError('network'); }}), /取得できない/);
});
test('Pages: GitHubを1回読めなくても、期限内に読み直して同じSHAの成功を待つ', async () => {
  const replies = [{status: 403}, null, {status: 200, json: async () => ({workflow_runs: [run({status: 'in_progress', conclusion: null})]})},
    {status: 200, json: async () => ({workflow_runs: [run()]})}];
  let calls = 0, pauses = 0;
  await waitForCheck(sha, {pause: async () => { pauses++; }, fetcher: async () => {
    const reply = replies[calls++]; if (!reply) throw new TypeError('network'); return reply;
  }});
  assert.equal(calls, 4); assert.equal(pauses, 3);
  // 読み直した後でも、検査の失敗は合格にしない
  let n = 0;
  await assert.rejects(waitForCheck(sha, {pause: async () => {}, fetcher: async () => n++ ? {status: 200, json: async () => ({workflow_runs: [run({conclusion: 'failure'})]})} : {status: 500}}), /不成功/);
});
const tree = 'd'.repeat(40), HOUR = 60 * 60 * 1000;
const branchRun = (overrides = {}) => run({id: 5, head_sha: 'b'.repeat(40), head_commit: {tree_id: tree}, updated_at: new Date(Date.now() - HOUR).toISOString(), ...overrides});
const replyWith = (...runs) => ({fetcher: async () => ({status: 200, json: async () => ({workflow_runs: runs})}), pause: async () => {}, timeout: 0});
test('同じ中身: ブランチの合格を使い、マージ後のSHAの検査を待たない', async () => {
  const pending = run({id: 9, status: 'in_progress', conclusion: null, head_commit: {tree_id: tree}});
  await waitForCheck(sha, {...replyWith(branchRun()), tree});
  await waitForCheck(sha, {...replyWith(pending, branchRun()), tree});
  assert.equal(await reuseCheck(sha, {...replyWith(branchRun()), tree}), true);
  // 中身が分からない・違うときは、いつもどおりSHAの検査を待つ
  for (const other of [undefined, '', 'e'.repeat(40)]) await assert.rejects(waitForCheck(sha, {...replyWith(pending, branchRun()), tree: other}), /停止/);
});
test('同じ中身: そのSHAの不合格・新しい不合格・古い合格・別の種類の結果では使わない', async () => {
  await assert.rejects(waitForCheck(sha, {...replyWith(run({conclusion: 'failure'}), branchRun()), tree}), /不成功/);
  assert.equal(await reuseCheck(sha, {...replyWith(run({conclusion: 'failure'}), branchRun()), tree}), false);
  assert.equal(sameTreePassed({workflow_runs: [branchRun()]}, tree), true);
  for (const conclusion of ['failure', 'cancelled', 'timed_out']) assert.equal(sameTreePassed({workflow_runs: [branchRun(), branchRun({id: 6, conclusion})]}, tree), false);
  for (const overrides of [{updated_at: new Date(Date.now() - 25 * HOUR).toISOString()}, {updated_at: undefined}, {event: 'pull_request'}, {event: 'workflow_dispatch'},
    {status: 'in_progress', conclusion: null}, {repository: {full_name: 'fork/st'}}, {path: '.github/workflows/ai-models.yml'}, {head_commit: null}]) {
    assert.equal(sameTreePassed({workflow_runs: [branchRun(overrides)]}, tree), false, JSON.stringify(overrides));
  }
});
test('同じ中身: 検査をやり直している間は、古い合格で公開しない', async () => {
  for (const event of ['push', 'workflow_dispatch']) {
    const rerun = run({id: 9, event, display_title: 'MAGI Chat Gate ' + sha, status: 'in_progress', conclusion: null, run_attempt: 2, head_commit: {tree_id: event === 'push' ? tree : 'e'.repeat(40)}});
    await assert.rejects(waitForCheck(sha, {...replyWith(rerun, branchRun()), tree}), /停止/);
  }
  assert.equal(sameTreePassed({workflow_runs: [branchRun(), branchRun({id: 6, status: 'queued', conclusion: null, run_attempt: 2})]}, tree), false);
});
test('同じ中身: 古い検査をやり直して後から不合格になったら、間に始まった合格を使わない', () => {
  const at = minutes => new Date(Date.now() - minutes * 60000).toISOString();
  const newer = branchRun({id: 6, updated_at: at(60)}), rerun = overrides => branchRun({id: 5, run_attempt: 2, updated_at: at(1), ...overrides});
  assert.equal(sameTreePassed({workflow_runs: [newer, rerun({conclusion: 'failure'})]}, tree), false);
  assert.equal(sameTreePassed({workflow_runs: [newer, rerun({status: 'in_progress', conclusion: null})]}, tree), false);
  assert.equal(sameTreePassed({workflow_runs: [newer, rerun()]}, tree), true);
  // 先に終わった不合格は、後から始まって合格した検査を妨げない。後から始まった不合格は、終わった順によらず止める
  assert.equal(sameTreePassed({workflow_runs: [newer, rerun({conclusion: 'failure', updated_at: at(120)})]}, tree), true);
  assert.equal(sameTreePassed({workflow_runs: [branchRun({id: 6, conclusion: 'failure', updated_at: at(60)}), rerun()]}, tree), false);
});
test('同じ中身: mainの合格は、検査を省いただけのことがあるので元にしない。mainの不合格は数える', () => {
  const main = overrides => branchRun({id: 7, head_branch: 'main', ...overrides}), old = branchRun({updated_at: new Date(Date.now() - 25 * HOUR).toISOString()});
  assert.equal(sameTreePassed({workflow_runs: [main()]}, tree), false);
  assert.equal(sameTreePassed({workflow_runs: [main(), old]}, tree), false, '省いた合格で期限を延ばさない');
  assert.equal(sameTreePassed({workflow_runs: [main(), branchRun()]}, tree), true);
  assert.equal(sameTreePassed({workflow_runs: [main({conclusion: 'failure', updated_at: new Date().toISOString()}), branchRun()]}, tree), false);
});
test('mainの検査: マージ前のブランチの合格を確かめたときだけ省く', async () => {
  const own = run({id: 9, head_branch: 'main', status: 'in_progress', conclusion: null, run_attempt: 1, head_commit: {tree_id: tree}});
  const ask = (...runs) => mergedCheckPassed(tree, replyWith(...runs));
  assert.equal(await ask(own, branchRun()), true);
  assert.equal(await ask(own), false);
  assert.equal(await ask(own, branchRun({status: 'in_progress', conclusion: null, run_attempt: 1})), false, 'ブランチの検査が終わっていない');
  assert.equal(await ask(own, branchRun({conclusion: 'failure'})), false);
  assert.equal(await ask({...own, run_attempt: 2}, branchRun()), false, 'やり直しでは全部検査する');
  assert.equal(await mergedCheckPassed(undefined, replyWith(own, branchRun())), false);
  // 読めない・形が違うときも、落とさずに検査へ進む
  assert.equal(await mergedCheckPassed(tree, {fetcher: async () => ({status: 403})}), false);
  assert.equal(await mergedCheckPassed(tree, {fetcher: async () => { throw new TypeError('network'); }}), false);
  assert.equal(await mergedCheckPassed(tree, {fetcher: async () => ({status: 200, json: async () => ({})})}), false);
});
test('mainの検査: 省く判定はmainのpushだけで行い、手動の起動と、ほかのworkflowからの呼び出しでは省かない', () => {
  const text = readFileSync(resolve(root, '.github/workflows/magi-chat-validation.yml'), 'utf8').replace(/\r\n/g, '\n');
  const merged = text.slice(text.indexOf('\n  merged:\n'), text.indexOf('\n  browser:\n'));
  assert.ok(merged.includes("    if: github.event_name == 'push' && github.ref == 'refs/heads/main' && !inputs.sha\n"));
  assert.match(merged, /    outputs:\n      passed: \$\{\{ steps.result.outputs.passed \}\}\n/);
  assert.match(merged, /        id: result\n/);
  assert.match(merged, /run: node .github\/scripts\/wait-magi-chat-check.mjs --merged >> "\$GITHUB_OUTPUT"\n/);
  // 判定の job が落ちても、Gate を不合格にせずに全部検査する。検査の job には付けない
  assert.ok(merged.includes('    continue-on-error: true\n'));
  assert.equal(text.match(/continue-on-error:/g).length, 1);
  for (const job of ['browser', 'android']) assert.ok(text.includes(`  ${job}:\n    needs: [target, merged]\n    if: \${{ !cancelled() && needs.target.result == 'success' && needs.merged.outputs.passed != 'true' }}\n`));
  assert.match(text, /      - name: Missing or unsuccessful jobs block publication\n(?: +#.*\n)* +if: needs.target.result != 'success' \|\| needs.merged.outputs.passed != 'true'\n/);
  // 呼び出し元（deploy-worker-core.yml）は contents: read だけを渡す。ここで足りない権限を求めると、magi2 の公開が始まらない
  assert.doesNotMatch(text, /^ +actions: (?:read|write)/m);
});
test('公開経路: Pagesは出力開始より前にゲートを実行する', () => {
  const text = readFileSync(resolve(root, 'build.sh'), 'utf8').replaceAll('\r\n', '\n');
  const gate = '  node .github/scripts/wait-magi-chat-check.mjs';
  const output = 'rm -rf "$OUT"';
  const guarded = source => {
    const lines = source.split('\n');
    const start = lines.indexOf(output);
    const call = lines.indexOf(gate);
    // main 以外の見本だけは待たない。ブランチ名が無いときは待つ
    return call > 0 && start > call && lines[call - 1] === 'if [ "${CF_PAGES:-}" = "1" ] && [ "${CF_PAGES_BRANCH:-main}" = "main" ]; then' && lines[call + 1] === 'fi';
  };
  assert(guarded(text));
  assert(!guarded(text.replace(gate, '')));
  assert(!guarded(text.replace(output, '')));
  assert(!guarded(output + '\n' + text));
});
test('公開経路: magi2の検査がキー同期・デプロイに先行する', () => {
  const text = readFileSync(resolve(root, '.github/workflows/deploy-worker-core.yml'), 'utf8');
  // 合格済みの結果が確かめられないときは、必ず検査を走らせる（読む処理が落ちたときも passed は空）
  assert.match(text, /magi-chat-check:\n\s+needs: \[magi-chat-result\]\n\s+if: \$\{\{ !cancelled\(\) && inputs.worker == 'magi2' && needs.magi-chat-result.outputs.passed != 'true' \}\}\n\s+uses: .*magi-chat-validation.yml/);
  assert.match(text, /deploy:\n\s+needs: \[magi-chat-result, magi-chat-check\]\n\s+(?: +#.*\n)* +if: \$\{\{ !cancelled\(\) && \(inputs.worker != 'magi2' \|\| needs.magi-chat-result.outputs.passed == 'true' \|\| needs.magi-chat-check.result == 'success'\) \}\}\n/);
  // always() の job は、実行を取り消しても始まる
  assert.doesNotMatch(text, /if:.*always\(\)/);
  assert.match(text, /CHECK_SHA: \$\{\{ inputs.sha \}\}/);
  assert.doesNotMatch(text, /continue-on-error/);
  // 呼び出し側の権限が足りないと、GitHub は公開の workflow を始めない
  assert.match(readFileSync(resolve(root, '.github/workflows/deploy-worker.yml'), 'utf8'), /\n  actions: read/);
  assert.match(readFileSync(resolve(root, '.github/workflows/ai-model-watch.yml'), 'utf8'), /actions: read[^\n]*\n    uses: \.\/\.github\/workflows\/deploy-worker-core\.yml/);
});
test('magi2の公開: 同じSHAの合格だけを使い回し、それ以外は検査をやり直す', async () => {
  const reply = (...runs) => ({status: 200, json: async () => ({workflow_runs: runs})});
  const ask = (replies, options = {}) => { let n = 0; return reuseCheck(sha, {pause: async () => {}, fetcher: async () => {
    const r = replies[Math.min(n++, replies.length - 1)]; if (!r) throw new TypeError('network'); return r;
  }, ...options}); };
  assert.equal(await ask([reply(run())]), true);
  assert.equal(await ask([reply(run({status: 'in_progress', conclusion: null})), null, reply(run())]), true, '進行中の検査は終わりを待つ');
  assert.equal(await ask([reply()]), false);
  assert.equal(await ask([reply(run({head_sha: 'b'.repeat(40)}))]), false);
  assert.equal(await ask([reply(run({event: 'pull_request'}))]), false);
  assert.equal(await ask([reply(run(), run({id: 2, conclusion: 'failure'}))]), false, '古い合格より新しい失敗を見る');
  assert.equal(await ask([reply(run({conclusion: 'cancelled'}))]), false);
  assert.equal(await ask([{status: 403}]), false);
  assert.equal(await ask([reply(run({status: 'in_progress', conclusion: null}))], {timeout: 0}), false);
});
test('検査の分担: 画面の試験は漏れも重複もなく、どれか1組に入る', () => {
  const text = readFileSync(resolve(root, '.github/workflows/magi-chat-validation.yml'), 'utf8').replace(/\r\n/g, '\n');
  const groups = [...text.matchAll(/^          - group: [^\n]*\n((?:            [^\n]*\n)+)/gm)].map(m => m[1]);
  const names = groups.flatMap(g => g.slice(g.indexOf('tests:') + 6).replace('>-', '').trim().split(/\s+/));
  // Playwright を読む test-magi-*.mjs は、すべてどれかの組で流す。流さない試験は古くなっても気づけない
  const scripts = resolve(root, '.github/scripts');
  const browser = readdirSync(scripts).filter(f => /^test-magi-.*\.mjs$/.test(f) && f !== 'test-magi-chat-publication.mjs'
    && /(?:from|import|require)\s*\(?\s*['"]playwright['"]/.test(readFileSync(resolve(scripts, f), 'utf8')))
    .map(f => f.slice('test-magi-'.length, -'.mjs'.length));
  assert(browser.includes('chat-matrix'));
  assert.deepEqual([...names].sort(), browser.sort());
  const only = flag => groups.filter(g => new RegExp('^            ' + flag + ': true$', 'm').test(g));
  assert.equal(only('units').length, 1);
  // 配布の検査が読む browser.json は chat-matrix の組が残す
  assert.deepEqual(only('report'), groups.filter(g => /\bchat-matrix\b/.test(g)));
  // 404 の会話は、組み立てたサイト（_site）の索引を読む
  assert.deepEqual(only('site'), groups.filter(g => /\ba5-browser\b/.test(g)));
  assert.match(text, /if: matrix.site\n(?: +#.*\n)* +run: bash build.sh /);
});
test('検査の分担: サインインと同期の試験と、履歴を見る試験を省かない', () => {
  const text = readFileSync(resolve(root, '.github/workflows/magi-chat-validation.yml'), 'utf8').replace(/\r\n/g, '\n');
  assert.equal([...text.matchAll(/^            accounts: true$/gm)].length, 1);
  assert.match(text, /if: matrix.accounts\n +run: \|\n +npm --prefix workers ci [^\n]*\n +node --test .github\/scripts\/test-accounts.mjs\n/);
  // 履歴が1件だけだと、PWA の版の上げ忘れを見つけられない
  assert.match(text, /fetch-depth: \$\{\{ matrix.units && '0' \|\| '1' \}\}/);
});
test('公開経路: Webと実Javaの両方が成功しなければCIを合格にしない', () => {
  const text = readFileSync(resolve(root, '.github/workflows/magi-chat-validation.yml'), 'utf8');
  assert.match(text, /if: always\(\) && needs.target.result != 'skipped'\n    needs: \[target, merged, browser, android\]/);
  assert.match(text, /test "\$BROWSER_RESULT" = success && test "\$ANDROID_RESULT" = success/);
  // タグの push で同じコミットを検査し直すと、Pages がその終了を待って時間切れになる（7.7.5 で発生）
  // PR で省くのは、push で同じコミットを検査しているリポジトリ内のブランチだけ
  assert.match(text, /if: github.event_name != 'pull_request' \|\| github.event.pull_request.head.repo.full_name != github.repository \|\| github.event.pull_request.user.login == 'dependabot\[bot\]' \|\| contains\(github.head_ref, 'preview'\)\n/);
  assert.match(text, /  push:\n(?: +#.*\n)* +branches: \['\*\*', '!\*\*\[Pp\]review\*\*'\]\n/);
});
