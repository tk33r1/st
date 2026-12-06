import test from 'node:test';
import assert from 'node:assert/strict';
import { safeBump, checkPackageJson, checkLockfile, evaluate, checksState } from './dependency-automerge.mjs';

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
