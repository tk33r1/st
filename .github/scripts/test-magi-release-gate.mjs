// 公開を通す検査に加え、未実施・結果の使い回し・異なる配布物を必ず止める。
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {matrix} from './magi-chat-contract.mjs';
import {checkLatestApk, checkRemoteTag, syntheticReports, validateReports} from './magi-release-gate.mjs';

test('配布元: 最新の一般配布APKだけを比較元にし、別版・欠落・重複・取得失敗を拒否する', () => {
  const hash = 'a'.repeat(64), asset = {name: 'magi-android.apk', digest: 'sha256:' + hash};
  const check = patch => checkLatestApk(hash, (...args) => {
    assert.deepEqual(args, ['api', 'repos/tk33r1/st/releases/latest']);
    return JSON.stringify({draft: false, prerelease: false, assets: [asset], ...patch});
  });
  check({});
  for (const patch of [{draft: true}, {prerelease: true}, {assets: null}, {assets: []}, {assets: [asset, asset]},
    {assets: [{...asset, name: 'other.apk'}]}, {assets: [{...asset, digest: null}]},
    {assets: [{...asset, digest: 'sha256:' + 'b'.repeat(64)}]}]) assert.throws(() => check(patch));
  assert.throws(() => checkLatestApk(hash, () => { throw new Error('offline'); }), /offline/);
});

test('公開タグ: GitHubの軽量タグ・注釈付きタグの参照先を照合し、欠落・不一致・取得失敗で止める', () => {
  const tag = 'v7.2', ref = 'refs/tags/' + tag, commit = 'a'.repeat(40), other = 'b'.repeat(40);
  const check = output => checkRemoteTag(tag, commit, (...args) => {
    assert.deepEqual(args, ['ls-remote', '--exit-code', '--tags', 'https://github.com/tk33r1/st.git', ref, ref + '^{}']);
    return output;
  });
  check(commit + '\t' + ref);
  check(other + '\t' + ref + '\n' + commit + '\t' + ref + '^{}');
  check(other + '\t' + ref + '\r\n' + commit + '\t' + ref + '^{}');
  assert.throws(() => check(''), /公開タグがない/);
  assert.throws(() => check(other + '\t' + ref), /指していない/);
  assert.throws(() => check(commit + '\t' + ref + '\n' + other + '\t' + ref + '^{}'), /指していない/);
  assert.throws(() => checkRemoteTag(tag, commit, () => { throw new Error('offline'); }), /offline/);
});

function fixture() {
  const now = Date.parse('2026-10-25T12:00:00Z'), commit = 'a'.repeat(40), fingerprint = 'b'.repeat(64), apkSha256 = 'c'.repeat(64);
  const report = kind => ({schema: 1, kind, commit, fingerprint, pass: true, started: new Date(now - 10000).toISOString(), finished: new Date(now).toISOString(), paidRequests: 0});
  const cases = surfaces => surfaces.flatMap(surface => matrix.flatMap(id => [1, 2].map(turn => ({id: surface + '/' + id + '/' + turn,
    pass: true, newAnswer: true, rendered: true, complete: true, requests: 1})).concat(id.startsWith('temporary') ? [] : [{id: surface + '/' + id + '/saved', pass: true, restored: true}])));
  return {now, commit, fingerprint, apkSha256, referenceVersionCode: 702, apk: {pass: true, source: 'commit', commit, apkSha256, versionCode: 703, v1: true, v2: true},
    browser: {...report('browser'), cases: cases(['web', 'pwa'])}, android: {...report('android'), packagedWwwVerified: true, cases: [...cases(['android']),
      {id: 'android/background-restart', pass: true, restored: true, answers: 1, requests: 1, serviceStopped: true}]},
    production: {...report('production'), apkSha256, installedApkVerified: true, personalizationOn: true, normalMode: true, observedSending: true, newAnswer: true, complete: true}};
}
test('公開ゲート: 全必須検査と最終APKが一致すると合格', () => assert.equal(validateReports(fixture()).pass, true));
test('配布のCI照合: 起動時のmainと検査対象が異なるときも、検査対象の成果物だけを読む', t => {
  const f = fixture(), {commit} = f;
  const stage = mkdtempSync(join(tmpdir(), 'magi-ci-test-'));
  t.after(() => rmSync(stage, {recursive: true, force: true}));
  const options = {stage, reports: stage, commit, runId: '123'};
  const run = {id: 123, head_sha: 'b'.repeat(40), event: 'workflow_dispatch', display_title: 'MAGI Chat Gate ' + commit,
    path: '.github/workflows/magi-chat-validation.yml', repository: {full_name: 'tk33r1/st'}, status: 'completed', conclusion: 'success'};
  const ran = [{name: 'target', conclusion: 'success'}, {name: 'browser (a)', conclusion: 'success'}, {name: 'browser (b)', conclusion: 'success'},
    {name: 'android', conclusion: 'success'}, {name: 'release-readiness', conclusion: 'success'}];
  const answer = (value, jobs = ran) => (...args) => {
    assert.equal(args.length, 2); assert.equal(args[0], 'api');
    if (args[1] === 'repos/tk33r1/st/actions/runs/123/jobs?per_page=100') return JSON.stringify({jobs});
    assert.equal(args[1], 'repos/tk33r1/st/actions/runs/123');
    return JSON.stringify(value);
  };
  const lookup = answer(run);
  const dir = join(stage, 'ci'), browser = 'magi-chat-browser-' + commit, android = 'magi-chat-android-' + commit;
  const download = (...args) => {
    if (args[0] === 'api') return lookup(...args);
    assert.deepEqual(args, ['run', 'download', '123', '--repo', 'tk33r1/st', '--name', browser, '--name', android, '--dir', dir]);
  };
  const save = (folder, kind) => {
    mkdirSync(folder, {recursive: true});
    writeFileSync(join(folder, kind + '.json'), JSON.stringify(f[kind]));
  };
  save(stage, 'browser'); save(stage, 'android');
  assert.throws(() => syntheticReports({...options, commit: run.head_sha, local: true}, lookup), /合格/);
  for (const display_title of [undefined, 'MAGI Chat Gate', 'unexpected']) {
    assert.throws(() => syntheticReports({...options, local: true}, answer({...run, head_sha: commit, display_title})), /合格/);
  }
  assert.deepEqual(syntheticReports({...options, local: true}, lookup), {browser: f.browser, android: f.android});
  save(join(dir, browser), 'browser');
  // 手元に合格した結果があっても、取得先に片方しかなければ止める。
  assert.throws(() => syntheticReports(options, download), /android\.json/);
  save(join(dir, android, 'workers/.wrangler/magi-chat-gate'), 'android');
  const reports = syntheticReports(options, download);
  assert.equal(validateReports({...f, ...reports}).pass, true);
  assert.deepEqual(Object.keys(reports), ['browser', 'android']);
  for (const change of [{id: 124}, {status: 'queued'}, {event: 'pull_request'}, {conclusion: 'cancelled'},
    {display_title: 'MAGI Chat Gate main'}, {path: 'wrong.yml'}, {repository: {full_name: 'fork/st'}}]) {
    assert.throws(() => syntheticReports(options, answer({...run, ...change})));
  }
  // マージ前の合格を使って検査を省いた実行は、合格で終わっていても配布に使わない。手元の結果を使うときも同じ
  const skip = (...names) => ran.map(job => names.some(name => job.name.startsWith(name)) ? {...job, conclusion: 'skipped'} : job);
  for (const jobs of [skip('browser', 'android'), skip('android'), skip('browser (b)'), ran.filter(job => job.name !== 'android'), [], null]) {
    for (const local of [false, true]) assert.throws(() => syntheticReports({...options, local}, answer(run, jobs)), /検査を省いている/);
  }
});
for (const [name, mutate] of [
  ['本番の未実施', f => { delete f.production; }],
  ['Androidの失敗', f => { f.android.pass = false; }],
  ['必要な組み合わせの欠落', f => f.browser.cases.pop()],
  ['前の回答を成功と数える', f => { f.android.cases[0].newAnswer = false; }],
  ['別コミット', f => { f.android.commit = 'd'.repeat(40); }],
  ['検査後のソース変更', f => { f.android.fingerprint = 'd'.repeat(64); }],
  ['24時間を超えた結果', f => { f.production.started = '2026-10-23T00:00:00Z'; }],
  ['未来の結果', f => { f.production.finished = '2030-01-01T00:00:00Z'; }],
  ['異なるAPKで本番確認', f => { f.production.apkSha256 = 'd'.repeat(64); }],
  ['試作用APK照合だけ', f => { f.apk.source = 'working-tree'; }],
  ['復元時の二重送信', f => { f.android.cases.at(-1).requests = 2; }],
  ['条件名の重複', f => { f.android.cases[1] = f.android.cases[0]; }],
  ['実Java経路の未確認', f => { f.android.packagedWwwVerified = false; }],
  ['通常オンの本番確認なし', f => { f.production.personalizationOn = false; }],
  ['署名の未確認', f => { f.apk.v2 = false; }],
  ['版番号の据え置き', f => { f.apk.versionCode = 702; }],
]) test('公開ゲート: ' + name + 'を拒否する', () => { const f = fixture(); mutate(f); assert.throws(() => validateReports(f)); });
