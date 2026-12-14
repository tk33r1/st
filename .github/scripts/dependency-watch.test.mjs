// APIへ送らず、検出漏れにつながる境界と通知の重複・誤解除を確認する。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inventory, nodeFindings, vulnerabilityFindings, scan, alertFindings, fetchAlerts, gradleDependencies, watcherFindings, placesOf } from './dependency-watch.mjs';

const schedule = { v24: { end: '2028-04-30' } };
const releases = [
  { version: 'v24.22.2', date: '2026-10-26', security: true },
  { version: 'v24.22.1', date: '2026-10-21', security: true },
  { version: 'v24.23.0', date: '2026-10-23', security: false },
  { version: 'v24.22.0', date: '2026-10-14', security: false },
  { version: 'v26.10.0', date: '2026-10-21', security: true },
];

test('同じメジャーの最新版と途中のセキュリティ修正を検出し、未来の日付は除く', () => {
  const findings = nodeFindings('24.22.0', releases, schedule, '2026-10-24');
  assert.equal(findings.length, 1);
  assert.match(findings[0], /セキュリティ修正.*24\.23\.0/);
  assert.doesNotMatch(findings[0], /26\.10|24\.22\.2/);
  assert.deepEqual(nodeFindings('24.23.0', releases, schedule, '2026-10-24'), []);
});

test('期限90日前・終了済み・公式一覧にない版・不正な応答を区別する', () => {
  assert.match(nodeFindings('24.23.0', releases, schedule, '2028-02-01')[0], /90日以内に終わります/);
  assert.match(nodeFindings('24.23.0', releases, schedule, '2028-05-01')[0], /終了しました/);
  assert.throws(() => nodeFindings('24.99.0', releases, schedule, '2026-10-24'), /公式一覧/);
  assert.throws(() => nodeFindings('24', releases, schedule), /不正/);
  assert.throws(() => nodeFindings('24.23.0', releases, {}), /公式データ/);
});

test('公式一覧のプレリリースは比較から外し、それ以外の不正な版はエラーにする', () => {
  const withPre = [...releases, { version: 'v27.0.0-alpha.0.2.0', date: '2026-10-20', security: false }, { version: 'v24.24.0-rc.1', date: '2026-10-22', security: true }];
  const findings = nodeFindings('24.22.0', withPre, schedule, '2026-10-24');
  assert.equal(findings.length, 1);
  assert.match(findings[0], /24\.23\.0/);
  assert.doesNotMatch(findings[0], /rc|alpha/);
  assert.throws(() => nodeFindings('24.22.0', [...releases, { version: 'v24.x', date: '2026-10-20' }], schedule, '2026-10-24'), /不正/);
});

test('実ファイルからnpm間接依存・scoped vendor・readability・Pythonを拾う', () => {
  const packages = inventory();
  assert.ok(packages.length > 100);
  assert.ok(packages.some(p => p.name.startsWith('@') && p.sources.includes('assets/vendor/SOURCES.json')));
  assert.ok(packages.some(p => p.name === '@mozilla/readability' && p.sources.includes('magi-app/www/vendor/SOURCES.json')));
  assert.ok(packages.some(p => p.ecosystem === 'PyPI' && p.name === 'SudachiPy'));
  assert.ok(packages.some(p => p.name === 'pdfjs-dist' && p.sources.includes('assets/vendor/SOURCES.json')));
  assert.ok(!packages.some(p => p.name === 'unicode-emoji'), 'Unicodeのデータを架空のnpmパッケージとして照会しない');
  assert.equal(new Set(packages.map(p => JSON.stringify([p.ecosystem, p.name, p.version]))).size, packages.length);
});

const packages = [{ ecosystem: 'npm', name: 'sample', version: '1.0.0', sources: ['fixture'] }];

test('OSVのページ送りと重複ID・取り下げ済み情報を扱う', async () => {
  let calls = 0;
  const result = await vulnerabilityFindings(packages, async (url, body) => {
    calls++;
    if (url.endsWith('querybatch')) return { results: [{ vulns: [{ id: 'GHSA-test' }], next_page_token: 'page2' }] };
    assert.equal(body.page_token, 'page2');
    return { vulns: [{ id: 'GHSA-test' }, { id: 'CVE-test' }, { id: 'withdrawn', withdrawn: '2026-01-01' }] };
  });
  assert.equal(calls, 2);
  assert.equal(result.length, 1);
  assert.match(result[0], /CVE-test/);
  assert.equal(result[0].match(/\[GHSA-test\]/g).length, 1);
  assert.doesNotMatch(result[0], /withdrawn/);
});

test('OSVの欠落・エラー・循環するページ・通信失敗を見逃さない', async () => {
  for (const response of [{}, { results: [] }, { results: [null] }, { results: [{ error: 'bad' }] }]) {
    await assert.rejects(vulnerabilityFindings(packages, async () => response));
  }
  await assert.rejects(vulnerabilityFindings(packages, async url => url.endsWith('querybatch')
    ? { results: [{ next_page_token: 'same' }] } : { next_page_token: 'same' }), /繰り返/);
  await assert.rejects(vulnerabilityFindings(packages, async () => { throw new Error('offline'); }), /offline/);
  const report = await scan({ request: async () => { throw new Error('offline'); }, alerts: async () => null, watcher: async () => null });
  assert.equal(report.errors.length, 2);
  assert.deepEqual(report.checked, []);
  const denied = await scan({ request: async () => { throw new Error('offline'); }, alerts: async () => { throw new Error('HTTP 403'); }, watcher: async () => null });
  assert.match(denied.errors.join(), /Dependabot の警告: HTTP 403/, '警告を読めないことを「問題なし」と扱わない');
});

test('Dependabot の警告: 日次照合の対象外だけを、修正版の有無と一緒に出す', async () => {
  const alert = (number, ecosystem, extra = {}) => ({ number, state: 'open', html_url: `https://github.com/x/security/dependabot/${number}`,
    dependency: { package: { ecosystem, name: `pkg${number}` }, manifest_path: 'magi-app/android/app/build.gradle', relationship: 'transitive' },
    security_advisory: { ghsa_id: `GHSA-${number}`, severity: 'high' }, security_vulnerability: { first_patched_version: null }, ...extra });
  const at = (a, manifest_path) => ({ ...a, dependency: { ...a.dependency, manifest_path } });
  const found = alertFindings([alert(1, 'maven'), at(alert(2, 'npm'), 'workers/package-lock.json'), at(alert(3, 'pip'), '.github/scripts/search-reading-requirements.txt'), alert(4, 'actions', { security_vulnerability: { first_patched_version: { identifier: '2.0.1' } } }), alert(5, 'maven', { state: 'fixed' })]);
  assert.equal(found.length, 2, 'OSV で照合しているファイルの警告は除く');
  assert.equal(alertFindings([at(alert(6, 'npm'), 'tools/new/package-lock.json')]).length, 1, 'OSV の照合に無い場所の npm は拾う');
  assert.match(found[0], /^pkg1（使っている場所: MAGI アプリ（Android）、間接的に使う部品）— 深刻度 高、修正版はまだ無い — \[GitHub の警告を見る\]\(https:\/\/github\.com\/x\/security\/dependabot\/1\)$/);
  assert.match(found[1], /^pkg4（.*修正版 2\.0\.1 あり — \[GitHub の警告を見る\]/);
  assert.equal(await fetchAlerts({ token: '', repo: 'x/y', required: false }), null, '手元ではトークンが無ければ読まない');
  await assert.rejects(fetchAlerts({ token: '', repo: 'x/y', required: true }), /DEPENDABOT_ALERTS_TOKEN が無い/, 'Actions では Secret が消えたら検査エラー');
  const pages = { a: { list: [alert(1, 'maven')], link: '<https://api.github.com/b>; rel="next"' }, b: { list: [alert(4, 'actions')], link: '' } };
  const fetcher = async url => { const p = pages[url.includes('/b') ? 'b' : 'a']; return { ok: true, json: async () => p.list, headers: { get: () => p.link } }; };
  assert.equal((await fetchAlerts({ token: 't', repo: 'x/y', fetcher })).length, 2, '次のページも読む');
  await assert.rejects(fetchAlerts({ token: 't', repo: 'x/y', fetcher: async () => ({ ok: false, status: 403 }) }), /HTTP 403/);
  const evil = async () => ({ ok: true, json: async () => [], headers: { get: () => '<https://evil.example/next>; rel="next"' } });
  await assert.rejects(fetchAlerts({ token: 't', repo: 'x/y', fetcher: evil }), /GitHub の API ではありません/, 'token を別の送り先へ送らない');
});

const publish = createRequire(import.meta.url)('./publish-dependency-watch.cjs');

test('通知は新規・変化時だけ。検査エラーがあればIssueを閉じず、完全解消で閉じる', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dependency-watch-'));
  const previous = process.env.DEPENDENCY_REPORT;
  process.env.DEPENDENCY_REPORT = path.join(temp, 'report.json');
  let issue;
  const events = [];
  const github = {
    paginate: async () => issue ? [issue] : [],
    rest: { issues: {
      listForRepo: {},
      create: async data => { issue = { ...data, number: 1, user: { login: 'github-actions[bot]' } }; events.push('create'); },
      update: async data => { issue = { ...issue, ...data }; events.push(data.state === 'closed' ? 'close' : 'update'); },
      createComment: async () => { events.push('comment'); },
    } },
  };
  const args = { github, context: { repo: { owner: 'sample', repo: 'test' }, serverUrl: 'https://github.com', runId: 1 }, core: { info() {} } };
  const write = report => fs.writeFileSync(process.env.DEPENDENCY_REPORT, JSON.stringify(report));
  try {
    write({ findings: ['finding'], errors: [], checked: ['check'] });
    await publish(args);
    await publish(args);
    assert.deepEqual(events, ['create']);
    write({ findings: [], errors: ['offline'], checked: [] });
    await publish(args);
    assert.deepEqual(events, ['create', 'update', 'comment']);
    fs.unlinkSync(process.env.DEPENDENCY_REPORT);
    await publish(args);
    assert.ok(!events.includes('close'));
    write({ findings: [], errors: [], checked: ['check'] });
    await publish(args);
    assert.equal(events.at(-1), 'close');
  } finally {
    if (previous === undefined) delete process.env.DEPENDENCY_REPORT;
    else process.env.DEPENDENCY_REPORT = previous;
    // 自分で作成したファイルだけを消す。ほかのファイルがあればフォルダは消さない。
    fs.unlinkSync(path.join(temp, 'report.json'));
    fs.rmdirSync(temp);
  }
});

test('Android: build.gradle の直接の依存と、Capacitor が variables.gradle で読む依存を OSV の Maven で照合する', () => {
  const deps = gradleDependencies();
  const names = deps.map(d => d.name);
  for (const name of ['com.squareup.okhttp3:okhttp', 'com.android.tools.build:gradle', 'androidx.appcompat:appcompat', 'androidx.webkit:webkit']) assert.ok(names.includes(name), name);
  assert.ok(!names.includes('org.apache.cordova:framework'), 'Capacitor 9 で APK に入らない Cordova は照合しない');
  assert.ok(deps.every(d => /^[\w.+-]+$/.test(d.version)), '変数は版に置き換わる');
  const all = inventory();
  assert.ok(all.some(p => p.ecosystem === 'Maven' && p.name === 'com.squareup.okhttp3:okhttp'));
  assert.ok(all.some(p => p.ecosystem === 'npm' && p.name === 'pdfjs-dist' && p.sources.includes('magi-app/www/vendor/pdfjs/SOURCES.json')), 'アプリに同梱した pdfjs も照合する');
  assert.ok(all.some(p => p.ecosystem === 'PyPI' && p.name.toLowerCase() === 'pillow'), '日刊・X 投稿の Pillow も照合する');
});

test('見張りの見張り: 止まっている・失敗・無効を指摘し、手元（token なし）では見ない', async () => {
  const now = Date.parse('2026-12-10T00:00:00Z');
  const ago = hours => new Date(now - hours * 3600_000).toISOString();
  const fake = (state, runs, manual = [], createdHoursAgo = 24 * 30) => async url => ({ ok: true, json: async () => (
    url.endsWith('automation-watch.yml') ? { state, name: 'Automation Watch', created_at: ago(createdHoursAgo) }
      : { workflow_runs: url.includes('workflow_dispatch') ? manual : runs }) });
  const run = (hoursAgo, conclusion = 'success') => ({ status: 'completed', conclusion, created_at: ago(hoursAgo), html_url: 'u' });
  const check = (state, runs, manual, created) => watcherFindings({ token: 't', repo: 'x/y', fetcher: fake(state, runs, manual, created), now });
  assert.deepEqual(await check('active', [run(20)]), []);
  assert.match((await check('active', [run(60)])).join(), /予定どおり動いていない/);
  assert.match((await check('active', [])).join(), /一度も予定どおりに動いていない/);
  // 作ったばかりで、最初の定期実行の時間がまだ来ていないものは問題にしない（本番の Issue #75 の誤検知）
  assert.deepEqual(await check('active', [], [], 5), []);
  assert.match((await check('active', [run(20, 'failure')])).join(), /失敗した/);
  // 失敗の後に main での手動実行が成功していれば直ったとみなす
  assert.deepEqual(await check('active', [run(20, 'failure')], [run(10)]), []);
  assert.match((await check('active', [run(20, 'failure')], [run(22)])).join(), /失敗した/);
  assert.match((await check('disabled_inactivity', [run(20)])).join(), /無効/);
  assert.equal(await watcherFindings({ token: '', repo: 'x/y' }), null);
});

test('部品を使っている場所は、ファイル名ではなく何の場所かで書く（重複はまとめる）', () => {
  assert.equal(placesOf(['magi-app/package-lock.json', 'magi-app/android/variables.gradle', 'magi-app/www/vendor/SOURCES.json']), 'MAGI アプリ、MAGI アプリ（Android）、MAGI アプリ（同梱の部品）');
  assert.equal(placesOf(['workers/package-lock.json', '.github/scripts/package-lock.json', 'assets/vendor/SOURCES.json']), 'サーバー（Workers）、自動チェックの道具、サイト（同梱の部品）');
  assert.equal(placesOf(['magi-app/package-lock.json', 'magi-app/package-lock.json']), 'MAGI アプリ');
  assert.equal(placesOf(['unknown/file']), 'unknown/file');
  assert.equal(placesOf(['.github/scripts/search-reading-requirements.txt']), 'サイト内検索の読み仮名づくり（サイトを公開するたびに動く）');
  assert.equal(placesOf(['.github/scripts/x-post-requirements.txt']), '日刊の X への投稿と画像づくり');
  assert.equal(placesOf(['.github/workflows/sitemap.yml']), '自動作業（日刊の発行・サイトの公開など）');
});
