import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { crons, intervalHours, scheduleLabel, judge, issueBody, DESCRIPTIONS } from './automation-watch.mjs';

test('cron の間隔と、日本時間の頻度の表記', () => {
  assert.deepEqual(crons("on:\n  schedule:\n    - cron: '0 18 * * 0'\n    - cron: \"30 18 1 * *\"\n"), ['0 18 * * 0', '30 18 1 * *']);
  assert.equal(intervalHours('23 * * * *'), 1);
  assert.equal(intervalHours('17 0 * * *'), 24);
  assert.equal(intervalHours('23 0 * * 1'), 168);
  assert.equal(intervalHours('30 18 1 * *'), 744);
  assert.equal(intervalHours('*/5 * * * *'), null);
  assert.equal(scheduleLabel('17 0 * * *'), '毎日 09:17');
  assert.equal(scheduleLabel('5 17 * * *'), '毎日 02:05');
  assert.equal(scheduleLabel('0 18 * * 0'), '毎週月曜 03:00');
  assert.equal(scheduleLabel('30 18 1 * *'), '毎月2日 03:30');
  assert.equal(scheduleLabel('23 * * * *'), '毎時 23分');
  assert.equal(scheduleLabel('0 20 31 * *'), 'cron 0 20 31 * *（UTC）', '日本時間で「毎月32日」にしない');
  assert.equal(scheduleLabel('0 20 27 * *'), '毎月28日 05:00');
  assert.equal(scheduleLabel('*/5 * * * *'), 'cron */5 * * * *（UTC）', '読めない書き方は cron のまま');
});

test('定期実行の workflow には、すべて日本語の説明がある', () => {
  const dir = new URL('../workflows/', import.meta.url);
  for (const file of fs.readdirSync(dir)) {
    if (crons(fs.readFileSync(new URL(file, dir), 'utf8')).length) assert.ok(DESCRIPTIONS[file], `${file} の説明を DESCRIPTIONS に足す`);
  }
});

const NOW = Date.parse('2026-12-07T00:00:00Z');
const run = (hoursAgo, conclusion = 'success', status = 'completed') => ({ created_at: new Date(NOW - hoursAgo * 3600_000).toISOString(), conclusion, status, html_url: 'https://github.com/x/runs/1' });
const base = { file: 'dependency-watch.yml', name: 'Dependency Security Watch', cronList: ['17 0 * * *'], state: 'active', now: NOW };

test('判定: 正常・失敗・止まっている・無効', () => {
  assert.equal(judge({ ...base, runs: [run(10)] }).problem, null);
  assert.equal(judge({ ...base, runs: [run(10, 'failure')] }).problem.kind, 'failed');
  assert.equal(judge({ ...base, runs: [run(1, null, 'in_progress'), run(25, 'failure')] }).problem.kind, 'failed', '実行中なら1つ前の完了を見る');
  assert.equal(judge({ ...base, runs: [run(50)] }).problem, null, '毎日の2倍＋3時間（51時間）までは待つ');
  assert.equal(judge({ ...base, runs: [run(52)] }).problem.kind, 'stale');
  assert.equal(judge({ ...base, runs: [] }).problem.kind, 'stale');
  assert.equal(judge({ ...base, runs: [], createdAt: new Date(NOW - 5 * 3600_000).toISOString() }).problem, null, '作ったばかり');
  assert.equal(judge({ ...base, runs: [], createdAt: new Date(NOW - 60 * 3600_000).toISOString() }).problem.kind, 'stale');
  assert.equal(judge({ ...base, state: 'disabled_inactivity', runs: [run(1)] }).problem.kind, 'disabled');
  assert.equal(judge({ ...base, file: 'automation-watch.yml', runs: [run(10, 'failure')] }).problem, null, '自分のことは書かない');
  assert.equal(judge({ ...base, cronList: ['0 18 * * 0', '30 18 1 * *'], runs: [run(24 * 10)] }).problem, null, '週1と月1なら短い方（週1）の2倍で見る');
  const hourly = { ...base, file: 'dependency-automerge.yml', cronList: ['23 * * * *'] };
  assert.equal(judge({ ...hourly, runs: [run(18)] }).problem, null, '毎時でも24時間までは待つ（GitHub の間引きで12〜18時間おき）');
  assert.equal(judge({ ...hourly, runs: [run(25)] }).problem.kind, 'stale');
  const weekly = { ...base, cronList: ['0 18 * * 0'] };
  assert.equal(judge({ ...weekly, runs: [run(30, 'failure')], manual: [run(5)] }).problem, null, '失敗の後の手動実行が成功していれば直った');
  assert.equal(judge({ ...weekly, runs: [run(30, 'failure')], manual: [run(40)] }).problem.kind, 'failed', '失敗より前の手動実行は数えない');
  assert.equal(judge({ ...weekly, runs: [run(30, 'failure')], manual: [run(5, 'failure')] }).problem.kind, 'failed');
});

test('Issue の本文: 一覧と、問題の組が変わったときだけ変わる指紋', () => {
  const ok = judge({ ...base, runs: [run(10)] });
  const ng = judge({ ...base, runs: [run(10, 'failure')] });
  const ngLater = judge({ ...base, runs: [run(2, 'failure')] });
  const digest = b => /problems:(\w+)/.exec(b)[1];
  assert.match(issueBody([ok], NOW), /対応が必要なもの: ありません/);
  assert.match(issueBody([ng], NOW), /✗ \*\*外部の部品のセキュリティ・Node\.js の点検\*\*: 最新の実行が失敗した/);
  assert.match(issueBody([ok], NOW), /\| ✓ \| 外部の部品のセキュリティ・Node\.js の点検 \| 毎日 09:17 \|/);
  assert.notEqual(digest(issueBody([ok], NOW)), digest(issueBody([ng], NOW)));
  assert.equal(digest(issueBody([ng], NOW)), digest(issueBody([ngLater], NOW)), '同じ workflow の同じ種類の問題なら通知しない');
  const never = judge({ ...base, runs: [] });
  assert.doesNotMatch(issueBody([never], NOW), /（実行の記録。/, '記録が無いときはリンクの文言を出さない');
});
