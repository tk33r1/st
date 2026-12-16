// ai-model-deploy-plan.mjs（新しいAIモデルへの切り替えで Worker を自動で公開してよいか）を、外部へ送らずに試す。
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ALLOWED_CHANGES, decide, deployedSha, workerName} from './ai-model-deploy-plan.mjs';

const SHA = 'a'.repeat(40), VERSION = '11111111-2222-3333-4444-555555555555';
const reply = body => new Response(JSON.stringify({success: true, result: body}), {status: 200});
const cloudflare = (deployments, version) => async url => url.endsWith('/deployments') ? reply(deployments) : reply(version);
const args = {accountId: 'f'.repeat(32), token: 't', name: 'tk-st-magi2-api'};

test('本番の版の注記から、公開したコミットを読む', async () => {
  const fetcher = cloudflare({deployments: [{versions: [{version_id: VERSION, percentage: 100}]}]}, {annotations: {'workers/message': SHA}});
  assert.equal(await deployedSha({...args, fetcher}), SHA);
});

test('コミットが読めない版（注記なし・-dirty・2版に分けた公開）は null で、自動では公開しない', async () => {
  for (const [deployments, message] of [
    [{deployments: [{versions: [{version_id: VERSION, percentage: 100}]}]}, undefined],
    [{deployments: [{versions: [{version_id: VERSION, percentage: 100}]}]}, SHA + '-dirty'],
    [{deployments: [{versions: [{version_id: VERSION, percentage: 50}, {version_id: VERSION, percentage: 50}]}]}, SHA],
  ]) assert.equal(await deployedSha({...args, fetcher: cloudflare(deployments, {annotations: {'workers/message': message}})}), null);
});

test('Cloudflare の失敗は例外にする（公開しないまま知らせる）', async () => {
  await assert.rejects(deployedSha({...args, fetcher: async () => new Response('no', {status: 403})}), /cloudflare_http_403/);
});

test('モデルの設定と人格カードだけの変更なら公開し、ほかの変更があれば見送る', () => {
  const git = changed => a => a[0] === 'cat-file' ? '' : changed.join('\n') + '\n';
  const inputs = ['workers/magi2/src/index.js', 'config/ai-models.json', 'data/magi-context.json', 'data/magi-versions.json'];
  assert.deepEqual(ALLOWED_CHANGES, ['config/ai-models.json', 'data/magi-context.json']);
  assert.equal(decide({worker: 'magi2', deployed: SHA, target: 'b', inputs, git: git(['config/ai-models.json', 'data/magi-context.json'])}).ok, true);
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
