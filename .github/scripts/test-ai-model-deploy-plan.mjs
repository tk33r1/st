// ai-model-deploy-plan.mjs（新しいAIモデルへの切り替えで Worker を自動で公開してよいか）を、外部へ送らずに試す。
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {ALLOWED_CHANGES, decide, deployedVersion, verifyUnchanged, workerName} from './ai-model-deploy-plan.mjs';

const SHA = 'a'.repeat(40), VERSION = '11111111-2222-3333-4444-555555555555';
const reply = body => new Response(JSON.stringify({success: true, result: body}), {status: 200});
const cloudflare = (deployments, version) => async url => url.endsWith('/deployments') ? reply(deployments) : reply(version);
const args = {accountId: 'f'.repeat(32), token: 't', name: 'tk-st-magi2-api'};

test('本番の版のIDと、注記にある公開したコミットを読む', async () => {
  const fetcher = cloudflare({deployments: [{versions: [{version_id: VERSION, percentage: 100}]}]}, {annotations: {'workers/message': SHA}});
  assert.deepEqual(await deployedVersion({...args, fetcher}), {id: VERSION, sha: SHA});
});

test('コミットが読めない版（注記なし・-dirty・2版に分けた公開）は null で、自動では公開しない', async () => {
  for (const [deployments, message] of [
    [{deployments: [{versions: [{version_id: VERSION, percentage: 100}]}]}, undefined],
    [{deployments: [{versions: [{version_id: VERSION, percentage: 100}]}]}, SHA + '-dirty'],
    [{deployments: [{versions: [{version_id: VERSION, percentage: 50}, {version_id: VERSION, percentage: 50}]}]}, SHA],
  ]) assert.equal((await deployedVersion({...args, fetcher: cloudflare(deployments, {annotations: {'workers/message': message}})}))?.sha ?? null, null);
});

test('公開の直前: 判断したときの版が本番のままのときだけ進む', async () => {
  const live = (id, percentage = 100) => cloudflare({deployments: [{versions: [{version_id: id, percentage}]}]}, {annotations: {'workers/message': SHA}});
  await verifyUnchanged({...args, fetcher: live(VERSION), expectedId: VERSION});
  // その間に手で別の版を出した・2版に分けた・読めない
  await assert.rejects(verifyUnchanged({...args, fetcher: live(VERSION.replace('1', '9')), expectedId: VERSION}), /production_changed/);
  await assert.rejects(verifyUnchanged({...args, fetcher: live(VERSION, 50), expectedId: VERSION}), /production_changed/);
  await assert.rejects(verifyUnchanged({...args, fetcher: async () => new Response('no', {status: 500}), expectedId: VERSION}), /cloudflare_http_500/);
  for (const expectedId of [undefined, '', 'x']) await assert.rejects(verifyUnchanged({...args, fetcher: live(VERSION), expectedId}), /usage/);
});

test('自動の公開: 判断した版を渡し、手動の公開と同じ組で1つずつ進める', () => {
  const read = name => readFileSync(new URL('../workflows/' + name, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const watch = read('ai-model-watch.yml'), core = read('deploy-worker-core.yml');
  assert.match(watch, /expected-version-id: \$\{\{ fromJSON\(needs.plan.outputs.versions\)\[matrix.worker\] \}\}/);
  assert.match(watch, /concurrency:\n +group: deploy-worker-\$\{\{ matrix.worker \}\}\n +cancel-in-progress: false\n +queue: max\n/);
  assert.match(read('deploy-worker.yml'), /group: deploy-worker-\$\{\{ inputs.worker \}\}\n +cancel-in-progress: false\n +queue: max\n/);
  // 版を作る手順（キーの設定）と公開より前に確かめる
  const verify = core.indexOf('ai-model-deploy-plan.mjs --verify');
  assert(verify > 0 && verify < core.indexOf('wrangler secret put') && verify < core.indexOf('- name: Deploy\n'));
});

test('Cloudflare の失敗は例外にする（公開しないまま知らせる）', async () => {
  await assert.rejects(deployedVersion({...args, fetcher: async () => new Response('no', {status: 403})}), /cloudflare_http_403/);
});

test('モデルの設定・人格カード・換算表だけの変更なら公開し、ほかの変更があれば見送る', () => {
  const git = changed => a => a[0] === 'cat-file' ? '' : changed.join('\n') + '\n';
  const allowed = ['config/ai-models.json', 'data/magi-context.json', 'data/magi-usage-pricing.json'];
  const inputs = ['workers/magi2/src/index.js', ...allowed, 'data/magi-versions.json'];
  assert.deepEqual(ALLOWED_CHANGES, allowed);
  assert.equal(decide({worker: 'magi2', deployed: SHA, target: 'b', inputs, git: git(allowed)}).ok, true);
  // 2026-12-15 の自動公開は、MAGI の更新履歴の追記も一緒に出していた
  const held = decide({worker: 'magi2', deployed: SHA, target: 'b', inputs, git: git(['config/ai-models.json', 'data/magi-versions.json'])});
  assert.deepEqual([held.ok, held.reason, held.files], [false, 'pending', ['data/magi-versions.json']]);
  assert.equal(decide({worker: 'magi2', deployed: null, target: 'b', inputs, git: git([])}).reason, 'unknown');
  const missing = a => { if (a[0] === 'cat-file') throw new Error('no commit'); return ''; };
  assert.equal(decide({worker: 'magi2', deployed: SHA, target: 'b', inputs, git: missing}).reason, 'unknown');
});

test('Worker の名前は wrangler.toml の先頭の name から読む（magi2 の評価用 env の name ではない）', () => {
  assert.equal(workerName('magi2'), 'tk-st-magi2-api');
  assert.equal(workerName('games'), 'st-games-api');
  assert.equal(workerName('dj-request'), 'tk-st-dj-request');
});
