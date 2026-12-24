import test from 'node:test';
import assert from 'node:assert/strict';
import { changedPackages, tooNew, bumpKind, safeBump, checkPackageJson, checkLockfile, evaluate, checksState, describeTitle, summarize, detailLines, issueBody, issueNames, changeComment, run as runAutomerge } from './dependency-automerge.mjs';

const repo = 'tk33r1/st';
const pr = { user: { login: 'dependabot[bot]' }, state: 'open', draft: false, base: { ref: 'main' }, head: { repo: { full_name: repo } } };
const commits = [{ author: { login: 'dependabot[bot]' } }];
// 実際の lockfile と同じく、各項目に npm の公式の置き場とハッシュを付ける（試験で個別に上書きできる）。
const withSource = (key, e) => ({ resolved: `https://registry.npmjs.org/${e.name || key.split('node_modules/').at(-1)}/-/x-${e.version}.tgz`, integrity: 'sha512-x', ...e });
const lock = (pkgs, root = { devDependencies: { vite: '^7.1.0' }, dependencies: { react: '^19.3.1' } }) => ({ name: 'x', lockfileVersion: 3, packages: { '': root, ...Object.fromEntries(Object.entries(pkgs).map(([k, e]) => [k, withSource(k, e)])) } });

test('版の上がり方: patch・minor だけ（0.x の minor はメジャー扱い）', () => {
  assert.ok(safeBump('7.1.0', '7.2.5'));
  assert.ok(safeBump('^7.1.0', '^7.1.3'));
  assert.ok(safeBump('0.3.1', '0.3.9'));
  assert.ok(!safeBump('0.3.1', '0.4.0'));
  assert.ok(!safeBump('7.1.0', '8.0.0'));
  assert.ok(!safeBump('latest', '7.1.0'));
});

test('版の上がり方: 下げる・プレリリース・複合の範囲・書き方の変更は通さない', () => {
  assert.ok(!safeBump('^7.1.0', '^7.2.0-beta.1'), 'プレリリース');
  assert.ok(!safeBump('^7.1.0', '^7.1.0 || ^8.0.0'), 'OR の範囲でメジャーを足す');
  assert.ok(!safeBump('>=7.1.0 <8', '>=7.2.0 <9'), 'スペース区切りの範囲');
  assert.ok(!safeBump('7.2.0', '7.1.0'), '下げる');
  assert.ok(!safeBump('0.3.9', '0.3.1'), '0.x で下げる');
  assert.ok(!safeBump('1.65.1', '^1.65.2'), '固定を外す');
  assert.ok(!safeBump('^1.65.1', '~1.65.2'));
  assert.ok(safeBump('1.65.1', '1.65.2'), '固定のまま上げる');
  assert.equal(bumpKind('7.2.0', '7.1.0'), '版が下がる');
  assert.equal(bumpKind('1.65.1', '^1.65.2'), '^ や ~ の付け外し');
  assert.match(bumpKind('^7.1.0', '^7.2.0-beta.1'), /プレリリース/);
  assert.equal(bumpKind('7.1.0', '8.0.0'), 'メジャー');
  assert.deepEqual(summarize({ number: 1, html_url: 'u', title: 't' }, ['a/package-lock.json: x が 7.2.0 → 7.1.0（版が下がる）']).why, ['版の変わり方がいつもと違う（版が下がる・試験版など）']);
});

test('lockfile: 開発用の項目の minor は通し、本番の依存・直接の依存のメジャー・先頭の変更は止める', () => {
  const base = lock({ 'node_modules/vite': { version: '7.1.0', dev: true }, 'node_modules/esbuild': { version: '0.25.1', dev: true }, 'node_modules/react': { version: '19.3.1' } });
  const ok = lock({ 'node_modules/vite': { version: '7.2.0', dev: true }, 'node_modules/esbuild': { version: '0.25.4', dev: true }, 'node_modules/new-dev': { version: '1.0.0', dev: true }, 'node_modules/react': { version: '19.3.1' } }, { devDependencies: { vite: '^7.2.0' }, dependencies: { react: '^19.3.1' } });
  assert.deepEqual(checkLockfile('a/package-lock.json', base, ok), []);
  const prod = structuredClone(ok);
  prod.packages['node_modules/react'].version = '19.3.2';
  assert.match(checkLockfile('a/package-lock.json', base, prod).join(), /react は本番の依存/);
  const devToProd = structuredClone(ok);
  delete devToProd.packages['node_modules/vite'].dev;
  assert.match(checkLockfile('a/package-lock.json', base, devToProd).join(), /vite は本番の依存/);
  const optional = structuredClone(ok);
  optional.packages['node_modules/new-dev'] = { version: '1.0.0', devOptional: true };
  assert.match(checkLockfile('a/package-lock.json', base, optional).join(), /new-dev は本番の依存/, 'devOptional は本番側にも入りうる');
  const major = structuredClone(ok);
  major.packages['node_modules/vite'].version = '8.0.0';
  assert.match(checkLockfile('a/package-lock.json', base, major).join(), /vite.*メジャー/);
  const indirect = structuredClone(ok);
  indirect.packages['node_modules/esbuild'].version = '0.26.0';
  assert.deepEqual(checkLockfile('a/package-lock.json', base, indirect), [], '間接の依存の 0.x の minor は版の形では止めない');
  const rootProd = structuredClone(ok);
  rootProd.packages[''].dependencies.react = '^19.4.0';
  assert.match(checkLockfile('a/package-lock.json', base, rootProd).join(), /本番の依存の指定/);
  assert.match(checkLockfile('a/package-lock.json', base, { ...ok, lockfileVersion: 2 }).join(), /先頭/);
});

test('package.json: devDependencies の minor だけを通す', () => {
  const base = { name: 'x', dependencies: { react: '^19.3.1' }, devDependencies: { vite: '^7.1.0' } };
  assert.deepEqual(checkPackageJson('p', base, { ...base, devDependencies: { vite: '^7.2.0' } }), []);
  assert.match(checkPackageJson('p', base, { ...base, devDependencies: { vite: '^8.0.0' } }).join(), /メジャー/);
  assert.match(checkPackageJson('p', base, { ...base, dependencies: { react: '^19.4.0' } }).join(), /devDependencies 以外/);
  assert.match(checkPackageJson('p', base, { ...base, devDependencies: { vite: '^7.1.0', evil: '1.0.0' } }).join(), /増減/);
});

test('PR: 作者・コミット・ファイルの範囲', () => {
  const files = { 'workers/package-lock.json': { base: lock({}), head: lock({}) } };
  files['workers/package-lock.json'].head.packages['node_modules/ws'] = withSource('node_modules/ws', { version: '8.23.1', dev: true });
  files['workers/package-lock.json'].base.packages['node_modules/ws'] = withSource('node_modules/ws', { version: '8.23.0', dev: true });
  assert.deepEqual(evaluate({ pr, repo, commits, files }), []);
  assert.match(evaluate({ pr: { ...pr, user: { login: 'someone' } }, repo, commits, files }).join(), /Dependabot の PR ではない/);
  assert.match(evaluate({ pr, repo, commits: [...commits, { author: { login: 'someone' } }], files }).join(), /以外のコミット/);
  assert.match(evaluate({ pr, repo, commits, files: { ...files, '.github/workflows/x.yml': {} } }).join(), /npm の依存のファイルではない/);
  assert.match(evaluate({ pr, repo, commits, files: { 'magi-app/android/build.gradle': {} } }).join(), /npm の依存のファイルではない/);
  assert.match(evaluate({ pr, repo, commits, files: { 'workers/package.json': { base: null, head: {} } } }).join(), /増減/);
  const rr = { 'game/reverse-recaptcha/package-lock.json': files['workers/package-lock.json'] };
  assert.match(evaluate({ pr, repo, commits, files: rr }).join(), /サイトか APK に出すファイルを作る道具（Vite/, 'Vite のポリフィルなどがサイトに入る');
  const app = { 'magi-app/package-lock.json': files['workers/package-lock.json'] };
  assert.match(evaluate({ pr, repo, commits, files: app }).join(), /APK に入る/);
  assert.deepEqual(summarize({ number: 1, html_url: 'u', title: 't' }, evaluate({ pr, repo, commits, files: rr })).why, ['サイトやアプリのファイルを作る道具の更新']);
  assert.deepEqual(evaluate({ pr, repo, commits, files: { '.github/scripts/package-lock.json': files['workers/package-lock.json'] } }), []);
  assert.match(evaluate({ pr: { ...pr, head: { repo: { full_name: 'fork/st' } } }, repo, commits, files }).join(), /通常の PR/);
});

test('検査: PR の実行だけを見て、確かめた失敗は先に返し、待ちすぎは止まったとみなす', () => {
  const r = (path, conclusion, extra = {}) => ({ path, event: 'pull_request', status: 'completed', conclusion, run_number: 1, run_attempt: 1, ...extra });
  const gate = '.github/workflows/magi-chat-validation.yml', check = '.github/workflows/dependency-update-check.yml';
  const now = Date.parse('2026-12-07T12:00:00Z');
  assert.equal(checksState([r(gate, 'success')], { since: '2026-12-07T11:00:00Z', now }), 'pending', '必須の workflow が無い');
  assert.equal(checksState([r(gate, 'success')], { since: '2026-12-07T05:00:00Z', now }), 'stale', '6時間たっても必須がそろわない');
  assert.equal(checksState([r(gate, 'failure')], { since: '2026-12-07T11:00:00Z', now }), 'failure', 'もう一方の記録が無くても、確かめた失敗を先に返す');
  assert.equal(checksState([r(gate, 'success'), r(check, null, { status: 'in_progress' }), r('.github/workflows/other.yml', 'failure')]), 'failure', '実行中があっても失敗を先に');
  assert.equal(checksState([r(gate, 'success'), r(check, 'success'), r(gate, 'failure', { event: 'push' })]), 'success', 'push の実行は見ない');
  assert.equal(checksState([r(gate, 'success'), r(check, 'failure')]), 'failure');
  assert.equal(checksState([r(gate, 'failure'), r(gate, 'success', { run_attempt: 2 }), r(check, 'success')]), 'success', '再実行の新しい方');
  assert.equal(checksState([r(gate, 'success'), r(check, null, { status: 'in_progress' })]), 'pending');
  assert.equal(checksState([r(gate, 'success'), r(check, 'success'), r('.github/workflows/other.yml', 'cancelled')]), 'failure');
  const targetSha = 'a'.repeat(40), options = { event: 'workflow_dispatch', targetSha };
  const d = (path, conclusion) => r(path, conclusion, { event: options.event, head_sha: targetSha,
    display_title: (path === gate ? 'MAGI Chat Gate ' : 'Dependency Update Check ') + targetSha });
  const good = [d(gate, 'success'), d(check, 'success')];
  assert.equal(checksState(good, options), 'success', '候補は dispatch の実行を見る');
  assert.equal(checksState(good, { event: options.event }), 'pending');
  for (const [run, other] of [good, [...good].reverse()]) {
    for (const display_title of [undefined, other.display_title, run.display_title.replace(targetSha, 'b'.repeat(40))]) {
      const unrelated = { ...run, display_title, run_number: 2 };
      assert.equal(checksState([unrelated, other], options), 'pending');
      assert.equal(checksState([d(run.path, 'failure'), unrelated, other], options), 'failure');
    }
  }
  assert.equal(checksState([r(gate, 'success'), r(check, 'success')], { event: 'workflow_dispatch' }), 'pending');
  const rerun = [r(gate, 'success'), r(check, null, { status: 'in_progress', run_started_at: '2026-12-07T11:30:00Z' })];
  assert.equal(checksState(rerun, { since: '2026-12-01T00:00:00Z', now }), 'pending', '古いコミットでも、再実行が動いている間は止まったとみなさない');
  const stuck = [r(gate, 'success'), r(check, null, { status: 'queued', run_started_at: '2026-12-07T05:00:00Z' })];
  assert.equal(checksState(stuck, { since: '2026-12-01T00:00:00Z', now }), 'stale', '再実行も6時間動かなければ止まった');
});

test('Issue: 題名を日本語にし、理由とすることを定型文で書く', () => {
  assert.equal(describeTitle('update: bump @capacitor/core from 8.5.3 to 9.0.0 in /magi-app'), 'MAGI アプリの @capacitor/core を 8.5.3 → 9.0.0 に更新');
  assert.equal(describeTitle('update: bump actions/checkout from 6 to 7'), 'actions/checkout を 6 → 7 に更新');
  assert.equal(describeTitle('update: bump the dev-minor-and-patch group in /workers with 3 updates'), 'サーバー（Workers）の部品 3 件をまとめて更新');
  assert.equal(describeTitle('update: bump the actions group across 1 directory with 6 updates'), '部品 6 件をまとめて更新');
  assert.equal(describeTitle('update: bump vite from 8.4.0 to 8.4.1 in /game/reverse-recaptcha in the minor-and-patch group across 1 directory'), 'ゲーム「Reverse reCAPTCHA」の vite を 8.4.0 → 8.4.1 に更新', 'グループの中の1件');
  assert.deepEqual(detailLines(['a/package.json: x', 'a/package-lock.json: x', 'a/package-lock.json: y', 'PR の検査が失敗した']), ['- a/package.json・a/package-lock.json: x', '- a/package-lock.json: y', '- PR の検査が失敗した']);
  const pr = n => ({ number: n, html_url: `https://github.com/tk33r1/st/pull/${n}`, title: 'update: bump x from 1.0.0 to 2.0.0 in /magi-app' });
  const android = summarize(pr(66), ['magi-app/android/build.gradle は npm の依存のファイルではない']);
  assert.deepEqual(android.why, ['Android アプリの部品の更新（次のアプリ配布に入る）']);
  assert.match(android.todo, /APK/);
  const prodMajor = summarize(pr(69), ['magi-app/package-lock.json: @capacitor/core は本番の依存（サイトか APK に入る）', 'magi-app/package-lock.json: @capacitor/core が 8.5.3 → 9.0.0（メジャー）']);
  assert.deepEqual(prodMajor.why, ['サイトやアプリの中に組み込まれる部品の更新', '大型の更新（これまでと互換性のない変更を含むことがある）']);
  assert.match(summarize(pr(70), ['PR の検査が失敗した（検査が失敗）']).todo, /再実行/);
  const body = issueBody([android, prodMajor]);
  assert.match(body, /### MAGI アプリの x を 1\.0\.0 → 2\.0\.0 に更新/);
  assert.doesNotMatch(body.replace(/<!--[\s\S]*?-->/g, ''), /#\d/, '見える文に # の番号を出さない');
  assert.match(body, /<!-- items:\[66,69\] -->/);
  assert.equal(/fingerprint:(\w+)/.exec(body)[1], /fingerprint:(\w+)/.exec(issueBody([android, prodMajor]))[1], '同じ中身なら同じ指紋');
  assert.notEqual(/fingerprint:(\w+)/.exec(body)[1], /fingerprint:(\w+)/.exec(issueBody([android]))[1]);
});

test('lockfile: 本番の依存のメジャーは両方の理由を出す', () => {
  const root = { dependencies: { '@capacitor/core': '^8.5.3' } };
  const base = lock({ 'node_modules/@capacitor/core': { version: '8.5.3' } }, root);
  const head = lock({ 'node_modules/@capacitor/core': { version: '9.0.0' } }, root);
  const reasons = checkLockfile('magi-app/package-lock.json', base, head);
  assert.equal(reasons.length, 2);
  assert.match(reasons.join(), /本番の依存.*メジャー/s);
});

test('レビューの指摘: 0.0.x・必須の検査の skipped・依存の増減の分類', () => {
  assert.ok(!safeBump('0.0.3', '0.0.4'), '0.0.x の patch は壊してよい範囲');
  assert.ok(safeBump('0.0.3', '0.0.3'));
  const gate = '.github/workflows/magi-chat-validation.yml', check = '.github/workflows/dependency-update-check.yml';
  const r = (path, conclusion) => ({ path, event: 'pull_request', status: 'completed', conclusion, run_number: 1, run_attempt: 1 });
  assert.equal(checksState([r(gate, 'skipped'), r(check, 'success')]), 'failure', '必須の検査が流れていない');
  assert.equal(checksState([r(gate, 'success'), r(check, 'success'), r('.github/workflows/other.yml', 'skipped')]), 'success');
  const pr = { number: 1, html_url: 'u', title: 't' };
  assert.deepEqual(summarize(pr, ['workers/package.json: 開発用の依存 x が増減した']).why, ['開発用の部品が増えた・減った']);
  assert.deepEqual(summarize(pr, ['workers/package.json が増減した']).why, ['部品の一覧以外のファイルの変更が含まれる']);
  assert.deepEqual(summarize(pr, ['最新の main と衝突した']).why, ['その後のサイトの変更と食い違いが出た']);
  assert.deepEqual(summarize(pr, ['最新の main と合わせた検査が 6 時間たってもそろわない（検査が止まった）']).why, ['自動で取り込む予定だったが、検査が始まらない・終わらない']);
});

// 偽の GitHub。候補のブランチ・マージ・検査の実行・main の早送りだけをまねる。
function fakeGitHub({ candidate = null, candidateRuns = [], main = 'm1', filesError = false, race = false, published = '2026-01-01T00:00:00Z' } = {}) {
  const sha = c => c.padEnd(40, '0');
  const prHead = sha('h5');
  const lockBase = lock({ 'node_modules/ws': { version: '8.23.0', dev: true } });
  const lockHead = lock({ 'node_modules/ws': { version: '8.23.1', dev: true } });
  const ok = (path, event) => ({ path, event, status: 'completed', conclusion: 'success', run_number: 1, run_attempt: 1 });
  const state = { main: sha(main), refs: {}, calls: [], issues: [], commits: {}, runs: { [prHead]: REQUIRED.map(p => ok(p, 'pull_request')) } };
  if (candidate) {
    state.refs['automerge/5'] = sha('c1');
    state.commits[sha('c1')] = { parents: [{ sha: sha(candidate.base) }, { sha: prHead }], committer: { date: candidate.date ?? new Date().toISOString() } };
    state.runs[sha('c1')] = candidateRuns.map(([p, conclusion, status = 'completed']) => ({ ...ok(p, 'workflow_dispatch'), conclusion, status,
      head_sha: sha('c1'), display_title: (p === REQUIRED[0] ? 'MAGI Chat Gate ' : 'Dependency Update Check ') + sha('c1') }));
  }
  const pr = { number: 5, title: 'update: bump ws from 8.23.0 to 8.23.1 in /workers', html_url: 'u5', user: { login: 'dependabot[bot]' }, state: 'open', draft: false, base: { ref: 'main' }, head: { sha: prHead, ref: 'dependabot/npm_and_yarn/workers/ws-8.23.1', repo: { full_name: repo } } };
  const routes = [
    ['GET', /\/pulls\?state=open/, () => [pr]],
    ['GET', /\/compare\//, () => ({ merge_base_commit: { sha: sha('b0') } })],
    ['GET', /\/pulls\/5\/files/, () => (filesError ? [502, { message: 'Bad Gateway' }] : [{ filename: 'workers/package-lock.json' }])],
    ['GET', /\/pulls\/5\/commits/, () => [{ author: { login: 'dependabot[bot]' }, commit: { committer: { date: new Date().toISOString() } } }]],
    ['GET', /\/contents\/.*\?ref=(\w+)/, (m) => JSON.stringify(m[1] === prHead ? lockHead : lockBase)],
    ['GET', /\/actions\/runs\?head_sha=(\w+)/, (m) => ({ workflow_runs: state.runs[m[1]] ?? [] })],
    ['GET', /\/git\/ref\/heads\/main$/, () => ({ object: { sha: state.main } })],
    ['GET', /\/git\/matching-refs\/heads\/automerge\//, () => Object.entries(state.refs).map(([b, s]) => ({ ref: `refs/heads/${b}`, object: { sha: s } }))],
    ['GET', /\/git\/commits\/(\w+)/, (m) => state.commits[m[1]]],
    ['PATCH', /\/git\/refs\/heads\/main$/, (m, body) => {
      if (race) state.main = sha('m9'); // 直前に bot が main へ push した
      if (state.commits[body.sha]?.parents[0].sha !== state.main) return [422, {}];
      state.main = body.sha; return {};
    }],
    ['POST', /\/git\/refs$/, (m, body) => { state.refs[body.ref.replace('refs/heads/', '')] = body.sha; return {}; }],
    ['DELETE', /\/git\/refs\/heads\/(.+)$/, (m) => { delete state.refs[decodeURIComponent(m[1])]; return null; }],
    ['POST', /\/merges$/, (m, body) => {
      const merged = sha('c2');
      state.commits[merged] = { parents: [{ sha: state.refs[body.base] }, { sha: body.head }], committer: { date: new Date().toISOString() } };
      state.refs[body.base] = merged; return { sha: merged };
    }],
    ['POST', /\/actions\/workflows\/(.+)\/dispatches$/, () => null],
    ['GET', /\/issues\?state=open/, () => state.issues],
    ['GET', /api\.deps\.dev\/v3\/systems\/npm\/packages\/[^/]+\/versions\/[^/]+$/, () => ({ publishedAt: published })],
    ['POST', /\/issues$/, (m, body) => { state.issues.push({ number: 70, user: { login: 'github-actions[bot]' }, ...body }); return {}; }],
  ];
  const fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET', body = init.body ? JSON.parse(init.body) : null;
    const route = routes.find(([m, re]) => m === method && re.test(url));
    assert.ok(route, `想定外の呼び出し: ${method} ${url}`);
    state.calls.push({ method, url, body });
    let out = route[2](route[1].exec(url), body);
    let status = out === null ? 204 : 200;
    if (Array.isArray(out) && typeof out[0] === 'number') [status, out] = out;
    return { ok: status < 300, status, json: async () => out, text: async () => (typeof out === 'string' ? out : JSON.stringify(out)) };
  };
  return { state, fetch, sha, prHead };
}
const REQUIRED = ['.github/workflows/magi-chat-validation.yml', '.github/workflows/dependency-update-check.yml'];

async function withFake(fake, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = fake.fetch;
  try { return await runAutomerge({ token: 't', repo, log: () => {} }); } finally { globalThis.fetch = original; }
}

test('候補: PR の検査が通ったら、いまの main に合わせた候補を作り、その SHA で必須の検査を起動する', async () => {
  const fake = fakeGitHub();
  const result = await withFake(fake);
  assert.equal(result.merged, null, 'PR の検査だけでは main に入れない');
  assert.equal(fake.state.refs['automerge/5'], fake.sha('c2'));
  assert.deepEqual(fake.state.commits[fake.sha('c2')].parents.map(p => p.sha), [fake.sha('m1'), fake.prHead]);
  const dispatched = fake.state.calls.filter(c => c.url.endsWith('/dispatches'));
  assert.deepEqual(dispatched.map(c => [c.url.split('/').at(-2), c.body.ref, c.body.inputs.sha]), REQUIRED.map(p => [p.split('/').at(-1), 'automerge/5', fake.sha('c2')]));
});

test('候補: 同じブランチから別のSHAを検査した成功ではmainを更新しない', async () => {
  for (const i of [0, 1]) {
    const fake = fakeGitHub({ candidate: { base: 'm1' }, candidateRuns: REQUIRED.map(p => [p, 'success']) });
    const run = fake.state.runs[fake.sha('c1')][i];
    run.display_title = run.display_title.replace(run.head_sha, fake.sha('c2'));
    assert.equal((await withFake(fake)).merged, null);
    assert.equal(fake.state.main, fake.sha('m1'));
  }
});

test('候補: 検査が通り、main が候補の親のままなら早送りする', async () => {
  const fake = fakeGitHub({ candidate: { base: 'm1' }, candidateRuns: REQUIRED.map(p => [p, 'success']) });
  const result = await withFake(fake);
  assert.equal(result.merged, 5);
  assert.equal(fake.state.main, fake.sha('c1'));
  assert.ok(!fake.state.refs['automerge/5']);
  assert.ok(!fake.state.calls.some(c => c.url.endsWith('/merges')), '同じ回に次の候補を作らない');
});

test('候補: main が先に進んでいたら、検査が通っていても入れずに作り直す', async () => {
  const fake = fakeGitHub({ main: 'm2', candidate: { base: 'm1' }, candidateRuns: REQUIRED.map(p => [p, 'success']) });
  const result = await withFake(fake);
  assert.equal(result.merged, null);
  assert.equal(fake.state.main, fake.sha('m2'));
  assert.deepEqual(fake.state.commits[fake.state.refs['automerge/5']].parents.map(p => p.sha), [fake.sha('m2'), fake.prHead]);
});

test('候補: 検査中は待ち、失敗・待ちすぎは Issue に出して作り直さない', async () => {
  const pending = fakeGitHub({ candidate: { base: 'm1' }, candidateRuns: [[REQUIRED[0], 'success']] });
  await withFake(pending);
  assert.equal(pending.state.refs['automerge/5'], pending.sha('c1'));
  assert.ok(!pending.state.calls.some(c => c.method !== 'GET'), '待つだけ');

  const failed = fakeGitHub({ main: 'm2', candidate: { base: 'm1' }, candidateRuns: [[REQUIRED[0], 'failure']] });
  const result = await withFake(failed);
  assert.deepEqual(result.judge, [5]);
  assert.equal(failed.state.refs['automerge/5'], failed.sha('c1'), 'PR が更新されるまで残す（bot のコミットのたびに検査し直さない）');
  assert.match(failed.state.issues[0].body, /最新の main と合わせた検査が失敗/);

  const stale = fakeGitHub({ candidate: { base: 'm1', date: '2026-01-01T00:00:00Z' }, candidateRuns: [[REQUIRED[0], 'success']] });
  assert.deepEqual((await withFake(stale)).judge, [5]);
  assert.match(stale.state.issues[0].body, /始まらない・終わらない/);
});

test('候補: PR の判定が一時的なエラーなら候補を消さず、早送りの競合では同じ実行で作り直さない', async () => {
  const flaky = fakeGitHub({ filesError: true, candidate: { base: 'm1' }, candidateRuns: [[REQUIRED[0], 'failure']] });
  const exit = process.exitCode;
  const result = await withFake(flaky);
  process.exitCode = exit;
  assert.equal(flaky.state.refs['automerge/5'], flaky.sha('c1'), '失敗の記録を残す');
  assert.deepEqual(result.judge, [5]);
  assert.match(flaky.state.issues[0].body, /判定できなかった/);

  const race = fakeGitHub({ race: true, candidate: { base: 'm1' }, candidateRuns: REQUIRED.map(p => [p, 'success']) });
  assert.equal((await withFake(race)).merged, null);
  assert.ok(!race.state.refs['automerge/5'], '古い候補は消す');
  assert.ok(!race.state.calls.some(c => c.url.endsWith('/merges') || c.url.endsWith('/dispatches')), '古い main で作り直して検査を無駄に起動しない');
});

test('公開から7日: lockfile で変わった版だけを調べ、新しすぎる版・deps.dev に無い版は待つ', async () => {
  const files = {
    'workers/package-lock.json': {
      base: lock({ 'node_modules/ws': { version: '8.23.0', dev: true }, 'node_modules/same': { version: '1.0.0', dev: true } }),
      head: lock({ 'node_modules/ws': { version: '8.23.1', dev: true }, 'node_modules/same': { version: '1.0.0', dev: true }, 'node_modules/@scope/new': { version: '2.0.0', dev: true } }),
    },
    'workers/package.json': { base: {}, head: {} },
  };
  assert.deepEqual(changedPackages(files), [{ name: 'ws', version: '8.23.1' }, { name: '@scope/new', version: '2.0.0' }]);
  const now = Date.parse('2026-12-10T00:00:00Z');
  const dates = { 'ws/versions/8.23.1': '2026-12-01T00:00:00Z', '%40scope%2Fnew/versions/2.0.0': '2026-12-08T00:00:00Z' };
  const fetcher = async url => { const key = Object.keys(dates).find(k => url.endsWith(k)); return key ? { ok: true, status: 200, json: async () => ({ publishedAt: dates[key] }) } : { ok: false, status: 404 }; };
  assert.deepEqual(await tooNew(changedPackages(files), { fetcher, now }), ['@scope/new@2.0.0']);
  assert.deepEqual(await tooNew([{ name: 'ghost', version: '1.0.0' }], { fetcher, now }), ['ghost@1.0.0'], 'まだ索引に無い版は新しすぎるとみなす');
  await assert.rejects(tooNew([{ name: 'ws', version: '8.23.1' }], { fetcher: async () => ({ ok: false, status: 503 }), now }), /HTTP 503/, '調べられないことを「古い」と扱わない');
});

test('取る場所: npm の公式の置き場以外・ハッシュ無しは止める', () => {
  const base = lock({ 'node_modules/ws': { version: '8.23.0', dev: true, resolved: 'https://registry.npmjs.org/ws/-/ws-8.23.0.tgz', integrity: 'sha512-a' } });
  const head = structuredClone(base);
  head.packages['node_modules/ws'] = { version: '8.23.1', dev: true, resolved: 'https://evil.example/ws-8.23.1.tgz', integrity: 'sha512-b' };
  assert.match(checkLockfile('workers/package-lock.json', base, head).join(), /公式の置き場以外/);
  head.packages['node_modules/ws'] = { version: '8.23.1', dev: true, resolved: 'https://registry.npmjs.org/ws/-/ws-8.23.1.tgz' };
  assert.match(checkLockfile('workers/package-lock.json', base, head).join(), /ハッシュが無い/);
  head.packages['node_modules/ws'].integrity = 'sha512-b';
  assert.deepEqual(checkLockfile('workers/package-lock.json', base, head), []);
});

test('候補: 公開から7日たっていない版があれば、候補を作らずに待つ', async () => {
  const fake = fakeGitHub({ published: new Date().toISOString() });
  await withFake(fake);
  assert.ok(!fake.state.calls.some(c => c.method !== 'GET'), '候補も Issue も作らない');
});

test('取る場所: 取得元が無い・別名の tarball・新しく入るプレリリースも止める', () => {
  const base = lock({ 'node_modules/ws': { version: '8.23.0', dev: true } });
  const head = lock({ 'node_modules/ws': { version: '8.23.1', dev: true } });
  assert.deepEqual(checkLockfile('workers/package-lock.json', base, head), []);
  const noSource = structuredClone(head);
  delete noSource.packages['node_modules/ws'].resolved;
  assert.match(checkLockfile('workers/package-lock.json', base, noSource).join(), /公式の置き場以外/, '取得元が無ければ通さない');
  const other = structuredClone(head);
  other.packages['node_modules/ws'].resolved = 'https://registry.npmjs.org/evil/-/evil-8.23.1.tgz';
  assert.match(checkLockfile('workers/package-lock.json', base, other).join(), /公式の置き場以外/, '別のパッケージの tarball');
  const bundled = structuredClone(head);
  bundled.packages['node_modules/ws/node_modules/inner'] = { version: '1.0.0', dev: true, inBundle: true };
  assert.deepEqual(checkLockfile('workers/package-lock.json', base, bundled), [], '同梱（inBundle）は取得元を持たない');
  const pre = structuredClone(head);
  pre.packages['node_modules/fresh'] = { version: '1.0.0-alpha.1', dev: true, resolved: 'https://registry.npmjs.org/fresh/-/fresh-1.0.0-alpha.1.tgz', integrity: 'sha512-x' };
  assert.deepEqual(checkLockfile('workers/package-lock.json', base, pre), [], '間接の依存で新しく入るプレリリースは、取得元・公開7日・検査で守る');
  pre.packages[''] = { ...pre.packages[''], devDependencies: { ...pre.packages[''].devDependencies, fresh: '1.0.0-alpha.1' } };
  assert.match(checkLockfile('workers/package-lock.json', base, pre).join(), /新しく入る fresh 1\.0\.0-alpha\.1（.*プレリリース/, '直接の依存なら止める');
  const alias = structuredClone(head);
  alias.packages['node_modules/foo'] = { name: 'bar', version: '1.0.0', dev: true, resolved: 'https://registry.npmjs.org/bar/-/bar-1.0.0.tgz', integrity: 'sha512-x' };
  assert.deepEqual(checkLockfile('workers/package-lock.json', base, alias), [], '別名は本当の名前の tarball なら通す');
  assert.deepEqual(changedPackages({ 'workers/package-lock.json': { base, head: alias } }).map(p => p.name), ['ws', 'bar'], '公開日は本当の名前で調べる');
});

test('wrangler: 直接の依存の minor と、間接の -beta・0.x の更新・新しく入るプレリリースは通す（本番の PR #76）', () => {
  const root = v => ({ devDependencies: { wrangler: `^${v}` } });
  const base = lock({ 'node_modules/wrangler': { version: '4.156.0', dev: true }, 'node_modules/miniflare': { version: '5.20261023.3-beta', dev: true }, 'node_modules/unenv': { version: '0.4.1', dev: true } }, root('4.156.0'));
  const head = lock({ 'node_modules/wrangler': { version: '4.169.1', dev: true }, 'node_modules/miniflare': { version: '5.20261127.1-beta', dev: true }, 'node_modules/unenv': { version: '0.5.0', dev: true }, 'node_modules/web-streams-polyfill': { version: '4.0.0-beta.3', dev: true } }, root('4.169.1'));
  assert.deepEqual(checkLockfile('workers/package-lock.json', base, head), []);
  assert.deepEqual(changedPackages({ 'workers/package-lock.json': { base, head } }).map(p => p.name).sort(), ['miniflare', 'unenv', 'wrangler', 'web-streams-polyfill'].sort(), '間接の依存も公開7日を調べる');
  const majorWrangler = structuredClone(head);
  majorWrangler.packages['node_modules/wrangler'].version = '5.0.0';
  assert.match(checkLockfile('workers/package-lock.json', base, majorWrangler).join(), /wrangler.*メジャー/);
});

test('Python の部品は使い道ごとに説明する（読み仮名づくりと X 投稿を取り違えない）', () => {
  const pr = n => ({ number: n, html_url: `u${n}`, title: 't' });
  const search = summarize(pr(1), ['.github/scripts/search-reading-requirements.txt は npm の依存のファイルではない']);
  assert.deepEqual(search.why, ['サイト内検索の読み仮名づくりに使う部品（Python。サイトを公開するたびに動く）の更新']);
  assert.match(search.todo, /DICT_HASH/);
  const x = summarize(pr(2), ['.github/scripts/x-post-requirements.txt は npm の依存のファイルではない']);
  assert.deepEqual(x.why, ['日刊の X への投稿と画像づくりに使う部品（Python）の更新']);
  assert.doesNotMatch(x.todo, /DICT_HASH/);
  assert.deepEqual(summarize(pr(3), ['tools/new-requirements.txt は npm の依存のファイルではない']).why, ['Python の部品の更新']);
});

test('お知らせの冒頭は理由を決めつけない（理由は項目ごと）', () => {
  const body = issueBody([summarize({ number: 9, html_url: 'u', title: 't' }, ['PR の検査が失敗した（検査が失敗）'])]);
  assert.match(body, /自動では取り込めませんでした。理由は項目ごとに書いてあります。/);
  assert.doesNotMatch(body, /影響するおそれがあるため/);
});

test('変化のコメントは、提案を # の番号ではなく名前で書く（お知らせの番号と取り違えない）', () => {
  const item = (number, what) => ({ number, what, url: `https://github.com/x/pull/${number}`, why: ['r'], todo: 't', reasons: [] });
  const old = [item(82, 'ゲーム「Reverse reCAPTCHA」の vite を 8.4.0 → 8.4.1 に更新'), item(83, 'MAGI アプリの @capacitor/cli を 8.6.3 → 9.1.0 に更新')];
  const next = [item(92, 'MAGI アプリ（Android）の gradle-wrapper を 9.8.2 → 9.9.3 に更新')];
  const comment = changeComment(issueBody(old), next);
  assert.match(comment, /新しく確認が必要になったもの:\n- MAGI アプリ（Android）の gradle-wrapper を 9\.8\.2 → 9\.9\.3 に更新（\[提案を見る\]\(https:\/\/github\.com\/x\/pull\/92\)）/);
  assert.match(comment, /片付いたもの（取り込み済み、または不要になったもの）:\n- ゲーム「Reverse reCAPTCHA」の vite を 8\.4\.0 → 8\.4\.1 に更新\n- MAGI アプリの @capacitor\/cli/);
  assert.doesNotMatch(comment.replace(/\]\([^)]*\)/g, ']'), /#\d/);
  // 目印の無い古い本文（見出しに番号）からも名前を読む。読めない番号は「番号 N」で書き、# は付けない
  assert.deepEqual(issueNames('### #85 MAGI アプリの @capacitor/core を更新\n<!-- items:[85,86] -->'), { 85: 'MAGI アプリの @capacitor/core を更新' });
  assert.match(changeComment('### #85 名前A\n<!-- items:[85,86] -->', []), /- 名前A\n- 以前の更新の提案（番号 86）/);
  // 名前に -- があっても HTML のコメントを閉じない
  const body = issueBody([item(5, 'a --> b')]);
  const namesLine = body.split('\n').find(l => l.startsWith('<!-- names:'));
  assert.equal(namesLine.indexOf('-->'), namesLine.length - 3, '名前の中の --> で目印が途中で閉じない');
  assert.equal(issueNames(body)[5], 'a --> b');
});
