import test from 'node:test';
import assert from 'node:assert/strict';
import { mainChangesRelated, safeBump, checkPackageJson, checkLockfile, evaluate, checksState, describeTitle, summarize, issueBody } from './dependency-automerge.mjs';

const repo = 'tk33r1/st';
const pr = { user: { login: 'dependabot[bot]' }, state: 'open', draft: false, base: { ref: 'main' }, head: { repo: { full_name: repo } } };
const commits = [{ author: { login: 'dependabot[bot]' } }];
const lock = (pkgs, root = { devDependencies: { vite: '^7.1.0' }, dependencies: { react: '^19.3.1' } }) => ({ name: 'x', lockfileVersion: 3, packages: { '': root, ...pkgs } });

test('版の上がり方: patch・minor だけ（0.x の minor はメジャー扱い）', () => {
  assert.ok(safeBump('7.1.0', '7.2.5'));
  assert.ok(safeBump('^7.1.0', '^7.1.3'));
  assert.ok(safeBump('0.3.1', '0.3.9'));
  assert.ok(!safeBump('0.3.1', '0.4.0'));
  assert.ok(!safeBump('7.1.0', '8.0.0'));
  assert.ok(!safeBump('latest', '7.1.0'));
});

test('lockfile: 開発用の項目の minor は通し、本番の依存・メジャー・先頭の変更は止める', () => {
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
  major.packages['node_modules/esbuild'].version = '0.26.0';
  assert.match(checkLockfile('a/package-lock.json', base, major).join(), /esbuild.*メジャー/);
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
  files['workers/package-lock.json'].head.packages['node_modules/ws'] = { version: '8.23.1', dev: true };
  files['workers/package-lock.json'].base.packages['node_modules/ws'] = { version: '8.23.0', dev: true };
  assert.deepEqual(evaluate({ pr, repo, commits, files }), []);
  assert.match(evaluate({ pr: { ...pr, user: { login: 'someone' } }, repo, commits, files }).join(), /Dependabot の PR ではない/);
  assert.match(evaluate({ pr, repo, commits: [...commits, { author: { login: 'someone' } }], files }).join(), /以外のコミット/);
  assert.match(evaluate({ pr, repo, commits, files: { ...files, '.github/workflows/x.yml': {} } }).join(), /npm の依存のファイルではない/);
  assert.match(evaluate({ pr, repo, commits, files: { 'magi-app/android/build.gradle': {} } }).join(), /npm の依存のファイルではない/);
  assert.match(evaluate({ pr, repo, commits, files: { 'workers/package.json': { base: null, head: {} } } }).join(), /増減/);
  assert.match(evaluate({ pr: { ...pr, head: { repo: { full_name: 'fork/st' } } }, repo, commits, files }).join(), /通常の PR/);
});

test('検査: PR の実行だけを見て、必須の2つがそろうまで待つ', () => {
  const r = (path, conclusion, extra = {}) => ({ path, event: 'pull_request', status: 'completed', conclusion, run_number: 1, run_attempt: 1, ...extra });
  const gate = '.github/workflows/magi-chat-validation.yml', check = '.github/workflows/dependency-update-check.yml';
  assert.equal(checksState([r(gate, 'success')]), 'pending', '必須の workflow が無い');
  assert.equal(checksState([r(gate, 'success'), r(check, 'success'), r(gate, 'failure', { event: 'push' })]), 'success', 'push の実行は見ない');
  assert.equal(checksState([r(gate, 'success'), r(check, 'failure')]), 'failure');
  assert.equal(checksState([r(gate, 'failure'), r(gate, 'success', { run_attempt: 2 }), r(check, 'success')]), 'success', '再実行の新しい方');
  assert.equal(checksState([r(gate, 'success'), r(check, null, { status: 'in_progress' })]), 'pending');
  assert.equal(checksState([r(gate, 'success'), r(check, 'success'), r('.github/workflows/other.yml', 'cancelled')]), 'failure');
});

test('Issue: 題名を日本語にし、理由とすることを定型文で書く', () => {
  assert.equal(describeTitle('update: bump @capacitor/core from 8.5.3 to 9.0.0 in /magi-app'), 'magi-app の @capacitor/core 8.5.3 → 9.0.0');
  assert.equal(describeTitle('update: bump actions/checkout from 6 to 7'), 'ルート の actions/checkout 6 → 7');
  assert.equal(describeTitle('update: bump the dev-minor-and-patch group in /workers with 3 updates'), 'workers のまとめた更新「dev-minor-and-patch」（3件）');
  assert.equal(describeTitle('update: bump the actions group across 1 directory with 6 updates'), 'まとめた更新「actions」（6件）');
  const pr = n => ({ number: n, html_url: `https://github.com/tk33r1/st/pull/${n}`, title: 'update: bump x from 1.0.0 to 2.0.0 in /magi-app' });
  const android = summarize(pr(66), ['magi-app/android/build.gradle は npm の依存のファイルではない']);
  assert.deepEqual(android.why, ['Android の更新（次の APK に入る）']);
  assert.match(android.todo, /APK/);
  const prodMajor = summarize(pr(69), ['magi-app/package-lock.json: @capacitor/core は本番の依存（サイトか APK に入る）', 'magi-app/package-lock.json: @capacitor/core が 8.5.3 → 9.0.0（メジャー）']);
  assert.deepEqual(prodMajor.why, ['サイトか APK に入る依存', 'メジャー更新（互換性が崩れうる）']);
  assert.match(summarize(pr(70), ['PR の検査が失敗した（検査が失敗）']).todo, /再実行/);
  const body = issueBody([android, prodMajor]);
  assert.match(body, /### #66 magi-app の x 1\.0\.0 → 2\.0\.0/);
  assert.match(body, /<!-- items:\[66,69\] -->/);
  assert.equal(/fingerprint:(\w+)/.exec(body)[1], /fingerprint:(\w+)/.exec(issueBody([android, prodMajor]))[1], '同じ中身なら同じ指紋');
  assert.notEqual(/fingerprint:(\w+)/.exec(body)[1], /fingerprint:(\w+)/.exec(issueBody([android]))[1]);
});

test('lockfile: 本番の依存のメジャーは両方の理由を出す', () => {
  const base = lock({ 'node_modules/@capacitor/core': { version: '8.5.3' } });
  const head = lock({ 'node_modules/@capacitor/core': { version: '9.0.0' } });
  const reasons = checkLockfile('magi-app/package-lock.json', base, head);
  assert.equal(reasons.length, 2);
  assert.match(reasons.join(), /本番の依存.*メジャー/s);
});

test('レビューの指摘: 0.0.x・手で上げる依存・必須の検査の skipped・依存の増減の分類', () => {
  assert.ok(!safeBump('0.0.3', '0.0.4'), '0.0.x の patch は壊してよい範囲');
  assert.ok(safeBump('0.0.3', '0.0.3'));
  const base = lock({ 'node_modules/@mozilla/readability': { version: '0.6.0', dev: true }, 'node_modules/@capacitor/cli': { version: '8.5.3', dev: true } });
  const head = lock({ 'node_modules/@mozilla/readability': { version: '0.6.1', dev: true }, 'node_modules/@capacitor/cli': { version: '8.6.0', dev: true } });
  const held = checkLockfile('magi-app/package-lock.json', base, head);
  assert.equal(held.length, 2);
  assert.ok(held.every(r => /手で上げる/.test(r)));
  const gate = '.github/workflows/magi-chat-validation.yml', check = '.github/workflows/dependency-update-check.yml';
  const r = (path, conclusion) => ({ path, event: 'pull_request', status: 'completed', conclusion, run_number: 1, run_attempt: 1 });
  assert.equal(checksState([r(gate, 'skipped'), r(check, 'success')]), 'failure', '必須の検査が流れていない');
  assert.equal(checksState([r(gate, 'success'), r(check, 'success'), r('.github/workflows/other.yml', 'skipped')]), 'success');
  const pr = { number: 1, html_url: 'u', title: 't' };
  assert.deepEqual(summarize(pr, ['workers/package.json: 開発用の依存 x が増減した']).why, ['開発用の依存が増えた・減った']);
  assert.deepEqual(summarize(pr, ['workers/package.json が増減した']).why, ['npm 以外のファイルの変更']);
  assert.deepEqual(summarize(pr, ['magi-app/package-lock.json: @capacitor/cli は手で上げる（Capacitor は本体（アプリに入る）と同じ版にそろえる）']).why, ['手で上げると決めている依存']);
  assert.deepEqual(summarize(pr, ['main が先に進み、最新の main で検査し直せていない']).why, ['最新の main で検査し直せていない']);
});

test('main の変更: bot の日刊などは関係なし、同じ場所・検査の定義・Node の版は関係あり', () => {
  const pr = ['workers/package.json', 'workers/package-lock.json'];
  assert.equal(mainChangesRelated(pr, ['job/nitoridaily/20261207/index.html', 'data/nitori-daily/2026.json', 'sitemap.xml', 'data/magi-context.json']), false);
  assert.equal(mainChangesRelated(pr, ['workers/magi2/src/index.js']), true);
  assert.equal(mainChangesRelated(pr, ['config/ai-models.json']), true);
  assert.equal(mainChangesRelated(pr, ['.node-version']), true);
  assert.equal(mainChangesRelated(pr, ['.github/workflows/dependency-update-check.yml']), true);
  assert.equal(mainChangesRelated(['game/reverse-recaptcha/package-lock.json'], ['workers/magi2/src/index.js']), false, '別の場所の変更');
  assert.equal(mainChangesRelated(pr, [], true), true, '一覧が切れていたら待つ');
});
