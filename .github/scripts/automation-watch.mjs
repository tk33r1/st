#!/usr/bin/env node
// 見張りの見張り。定期実行（schedule）の workflow の最新の結果を毎日調べ、固定の Issue「自動チェックの状態」に一覧で書く。
// 失敗・止まっているものが増えたり減ったりしたときだけコメントする（本文の書き換えでは通知が飛ばない）。
// 対象は .github/workflows の cron を持つ workflow をすべて自動で拾う。説明は DESCRIPTIONS に書き足す（無ければ workflow 名を出す）。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SELF = 'automation-watch.yml';
const MARKER = '<!-- automation-watch -->';
export const TITLE = '自動チェックの状態';
// GitHub の定期実行は混雑で遅れる（このリポジトリでは6〜7.5時間の遅れを実測）。予定の間隔の2倍に余裕を足し、
// 少なくとも24時間は待ってから「止まっている」とみなす（毎時の workflow が遅れのたびに ⚠ にならないように）。
// 毎時の dependency-automerge は、GitHub が実際には12〜18時間に1回しか起こさない（2026-12-06〜16 の実測。
// 間隔は 5.6〜18.0 時間）。12時間では間引きだけで ⚠ と ✓ を繰り返したので、24時間に上げた（2026-12-16）。
const SLACK_HOURS = 3;
const MIN_LIMIT_HOURS = 24;

export const DESCRIPTIONS = {
  'dependency-watch.yml': '外部の部品のセキュリティ・Node.js の点検',
  'dependency-automerge.yml': '開発用の部品の更新の自動取り込み',
  'ai-model-watch.yml': 'AI モデルの新しい版と動作の確認',
  'magi-usage-pricing.yml': 'MAGI の換算に使う為替と AI モデルの単価を更新',
  'retail-tech-daily.yml': '日刊リテールテック',
  'nitori-daily.yml': '日刊ニトリ',
  'nitori-tiktok-fetch.yml': 'TikTok の人気動画の取得（日刊ニトリ用）',
  'search-boost.yml': 'サイト内検索でよく選ばれるページの集計',
  'magi-x-posts.yml': 'X の投稿の取り込み（MAGI の性格づけの材料）',
  'oil-price.yml': 'ガソリン価格の更新',
  [SELF]: 'この一覧の更新（自動チェックの見張り役）',
};

// workflow の YAML から cron の式を拾う（on.schedule の `- cron: '...'`）。
export function crons(yaml) {
  return [...yaml.matchAll(/^\s*-\s*cron:\s*['"]([^'"]+)['"]/gm)].map(m => m[1].trim());
}

// cron 1本の間隔（時間）。毎時・毎日・毎週・毎月だけを読む（ほかの書き方は null）。
export function intervalHours(cron) {
  const [min, hour, dom, month, dow] = cron.split(/\s+/);
  if (!/^\d+$/.test(min) || month !== '*') return null;
  if (hour === '*' && dom === '*' && dow === '*') return 1;
  if (!/^\d+$/.test(hour)) return null;
  if (dom === '*' && dow === '*') return 24;
  if (dom === '*' && /^\d$/.test(dow)) return 24 * 7;
  if (/^\d+$/.test(dom) && dow === '*') return 24 * 31;
  return null;
}

// 人が読む頻度（日本時間）。読めない書き方と、日本時間で月をまたぐ日付（UTC の28日以降の15時以降）は cron のまま出す。
export function scheduleLabel(cron) {
  if (intervalHours(cron) === null) return `cron ${cron}（UTC）`;
  const [min, hour, dom, , dow] = cron.split(/\s+/);
  if (/^\d+$/.test(dom) && Number(dom) >= 28 && Number(hour) + 9 >= 24) return `cron ${cron}（UTC）`;
  if (hour === '*') return `毎時 ${min.padStart(2, '0')}分`;
  const h = (Number(hour) + 9) % 24, nextDay = Number(hour) + 9 >= 24;
  const time = `${String(h).padStart(2, '0')}:${min.padStart(2, '0')}`;
  if (dom === '*' && dow === '*') return `毎日 ${time}`;
  if (dom === '*') return `毎週${'日月火水木金土'[(Number(dow) + (nextDay ? 1 : 0)) % 7]}曜 ${time}`;
  return `毎月${Number(dom) + (nextDay ? 1 : 0)}日 ${time}`;
}

const jst = iso => new Date(iso).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

// 1本の workflow の状態。runs は定期実行（新しい順）、manual は main での手動実行（新しい順）、state は workflow の状態（active / disabled_*）。
// 定期実行が失敗しても、その後の手動実行が成功していれば直ったとみなす（週1・月1のものが次の定期実行まで ✗ のまま残らないように）。
// outside: dependency-watch が外からこの workflow 自身を見るときに true（自分の行も判定する）。
export function judge({ file, name, cronList, state, runs, manual = [], createdAt = null, now = Date.now(), outside = false }) {
  const hours = Math.min(...cronList.map(intervalHours).map(h => h ?? Infinity));
  const latest = runs[0] ?? null;
  const limit = Math.max(hours * 2 + SLACK_HOURS, MIN_LIMIT_HOURS) * 3600_000;
  // 作ったばかりで、まだ最初の定期実行の時間が来ていないものは問題にしない。
  const young = createdAt && now - Date.parse(createdAt) < limit;
  const done = runs.find(r => r.status === 'completed') ?? null;
  const row = { file, name, what: DESCRIPTIONS[file] ?? name, schedule: cronList.map(scheduleLabel).join('・'), latest, done, problem: null };
  if (state !== 'active') {
    row.problem = { kind: 'disabled', text: `GitHub 側で無効にされている（${state}）`, todo: 'Actions の画面でこの workflow を開き「Enable workflow」を押す。' };
  } else if ((!latest && !young) || (latest && Number.isFinite(hours) && now - Date.parse(latest.created_at) > limit)) {
    row.problem = { kind: 'stale', text: latest ? `予定どおり動いていない（最後に動いたのは ${jst(latest.created_at)}）` : 'まだ一度も予定どおりに動いていない', todo: 'Actions の画面で無効になっていないか、cron の書き方が正しいかを確かめる。' };
  } else if (done && !['success', 'skipped', 'neutral'].includes(done.conclusion)
    && !manual.some(r => r.status === 'completed' && r.conclusion === 'success' && Date.parse(r.created_at) > Date.parse(done.created_at))) {
    row.problem = { kind: 'failed', text: `最新の実行が${done.conclusion === 'cancelled' ? '途中で取り消された' : '失敗した'}（${jst(done.created_at)}）`, todo: 'ログを開いて原因を見て直す。' };
  }
  if (file === SELF && !outside) row.problem = null; // 自分が止まったことは自分では書けない（dependency-watch が見る）
  return row;
}

const icon = row => (!row.problem ? '✓' : row.problem.kind === 'failed' ? '✗' : '⚠');
const problemKey = row => `${row.file}|${row.problem.kind}`;

export function issueBody(rows, now = Date.now()) {
  const problems = rows.filter(r => r.problem);
  const digest = createHash('sha256').update(JSON.stringify(problems.map(problemKey).sort())).digest('hex');
  const link = (label, url) => (url ? `[${label}](${url})` : label);
  return [
    MARKER,
    `<!-- problems:${digest} -->`,
    `<!-- keys:${JSON.stringify(problems.map(problemKey).sort())} -->`,
    `サイトの裏側で決まった時刻に動いている自動作業（日刊の発行、価格の更新、部品の点検など）が、予定どおり動いているかの一覧です。毎日 08:50 ごろに更新します（最終更新: ${jst(new Date(now).toISOString())}）。`,
    '止まったり失敗したりしたものが出たとき、またはそれが直ったときだけ、コメントでお知らせします。',
    '',
    problems.length ? `## 対応が必要なもの（${problems.length}件）` : '## 対応が必要なもの: ありません（すべて予定どおり動いています）',
    '',
    ...(problems.length ? ['**お願いしたいこと**: Claude に「自動チェックのお知らせを直して」と伝えてください。Claude が原因を調べて直します。', ''] : []),
    ...problems.flatMap(r => {
      const url = r.done?.html_url ?? r.latest?.html_url;
      return [`- ${icon(r)} **${r.what}**: ${r.problem.text}${url ? `。${link('実行の記録', url)}` : ''}`, `  - Claude の作業の目安: ${r.problem.todo}`];
    }),
    ...(problems.length ? [''] : []),
    '## すべての自動作業',
    '',
    '| 状態 | 内容 | 頻度（日本時間） | 最近の実行 | 設定ファイル（Claude 用） |',
    '| --- | --- | --- | --- | --- |',
    ...rows.map(r => `| ${icon(r)} | ${r.what} | ${r.schedule} | ${r.latest ? link(`${jst(r.latest.created_at)}${r.latest.status === 'completed' ? '' : '（実行中）'}`, r.latest.html_url) : '—'} | \`${r.file}\` |`),
    '',
    '✓ 正常 ／ ✗ 失敗 ／ ⚠ 止まっている・無効にされている。失敗のあとに手動でやり直して成功していれば ✓ にしています。サイトを更新するたびに動く検査はこの一覧に入れていません（結果はその都度 GitHub に出ます）。',
    'このお知らせは閉じずに置いておきます。仕組みの置き場所（Claude 用）: `.github/scripts/automation-watch.mjs`。',
  ].join('\n');
}

const keysOf = body => { try { return JSON.parse(/<!-- keys:(\[[^\]]*\]) -->/.exec(body ?? '')?.[1] ?? '[]'); } catch { return []; } };
const digestOf = body => /<!-- problems:([0-9a-f]+) -->/.exec(body ?? '')?.[1] ?? null;

async function api(token, repo, method, url, body) {
  const res = await fetch(`https://api.github.com/repos/${repo}/${url}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'tk.st-automation-watch', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`${method} ${url}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

export async function run({ token, repo, dryRun = false, log = console.log, now = Date.now() }) {
  const dir = path.join(ROOT, '.github/workflows');
  const rows = [];
  for (const file of fs.readdirSync(dir).filter(f => /\.ya?ml$/.test(f)).sort()) {
    const yaml = fs.readFileSync(path.join(dir, file), 'utf8');
    const cronList = crons(yaml);
    if (!cronList.length) continue;
    const wf = await api(token, repo, 'GET', `actions/workflows/${file}`);
    const runs = (await api(token, repo, 'GET', `actions/workflows/${file}/runs?event=schedule&per_page=5`)).workflow_runs;
    const manual = (await api(token, repo, 'GET', `actions/workflows/${file}/runs?event=workflow_dispatch&branch=main&per_page=5`)).workflow_runs;
    rows.push(judge({ file, name: wf.name, cronList, state: wf.state, runs, manual, createdAt: wf.created_at, now }));
  }
  const body = issueBody(rows, now);
  if (dryRun) { log(body); return { rows }; }
  // ふだんは開いている Issue から探し、無ければ閉じたものも含めて全ページ探す
  // （1ページだけだと、bot の Issue が増えたときに見つからず、毎日新しく作ってしまう）。
  let issue = null;
  for (const state of ['open', 'all']) {
    for (let page = 1; page <= 50 && !issue; page++) {
      const list = await api(token, repo, 'GET', `issues?state=${state}&per_page=100&page=${page}&creator=github-actions%5Bbot%5D`);
      issue = list.find(i => !i.pull_request && i.body?.includes(MARKER)) ?? null;
      if (list.length < 100) break;
    }
    if (issue) break;
  }
  if (!issue) {
    const created = await api(token, repo, 'POST', 'issues', { title: TITLE, body });
    log(`Issue #${created.number} を作った`);
    return { rows, issue: created.number };
  }
  const before = keysOf(issue.body);
  await api(token, repo, 'PATCH', `issues/${issue.number}`, { body, state: 'open' });
  if (digestOf(issue.body) !== digestOf(body)) {
    const now2 = rows.filter(r => r.problem);
    const added = now2.filter(r => !before.includes(problemKey(r))).map(r => `${icon(r)} ${r.what}: ${r.problem.text}`);
    const fixed = before.filter(k => !now2.some(r => problemKey(r) === k)).map(k => DESCRIPTIONS[k.split('|')[0]] ?? k.split('|')[0]);
    await api(token, repo, 'POST', `issues/${issue.number}/comments`, {
      body: [added.length ? `新しく対応が必要になったもの:\n${added.map(a => `- ${a}`).join('\n')}` : '', fixed.length ? `直ったもの: ${fixed.join('、')}` : ''].filter(Boolean).join('\n\n') || '状態が変わりました。',
    });
  }
  return { rows, issue: issue.number };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const token = process.env.GH_TOKEN, repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) throw new Error('GH_TOKEN と GITHUB_REPOSITORY が要る');
  await run({ token, repo, dryRun: process.argv.includes('--dry-run') });
}
