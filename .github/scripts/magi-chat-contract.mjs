// 依存なし。画面・Worker・Androidの契約が食い違った状態をPagesのビルドでも拒否する。
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

export const root = resolve(fileURLToPath(new URL('../../', import.meta.url)));
export const matrix = ['normal-off', 'normal-on', 'temporary-off', 'temporary-on'];
// 各条件は新しい会話から始める。画面の履歴が消えていても2問目の照合を省かない。
export function checkTurnMessages(messages, question, previousQuestion) {
  const expected = previousQuestion
    ? [['user', previousQuestion], ['assistant', 'ANSWER-' + previousQuestion]]
    : [];
  expected.push(['user', question]);
  assert.deepEqual(messages.map(m => [m.role, m.content]), expected, '送信した質問・直前の回答が検査中の会話と一致しない');
}

// 消えた履歴を基準にしないよう、検査で送った質問から全往復を組み立てる。
export function checkSavedChat(questions, history, rendered) {
  const expected = questions.flatMap(q => [['user', q], ['assistant', 'ANSWER-' + q]]);
  assert.deepEqual(history, expected, '保存した会話の履歴が一致しない');
  assert.deepEqual(rendered, expected, '保存した会話の表示が一致しない');
}

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const git = (...args) => execFileSync('git', args, {cwd: root, encoding: 'utf8'}).trim();
const input = p => p === 'index.html' || p === 'config/ai-models.json' || p === 'data/magi-context.json'
  || p === 'data/magi-usage-pricing.json' || p === 'data/magi-versions.json' || p === '.node-version' || p === 'build.sh' || p === 'AGENTS.md'
  || /^(magi-app\/(www\/|android\/|scripts\/|package|capacitor)|workers\/magi2\/|\.github\/(workflows\/|scripts\/.*magi.*\.(mjs|py)$))/.test(p) && !p.endsWith('.md');

// ファイルごとにgitを起動せず、Gitの返したサイズでバイナリを区切る。
function committedFiles(revision, paths) {
  const data = execFileSync('git', ['cat-file', '--batch=%(objecttype) %(objectsize)', '-Z'], {
    cwd: root, input: paths.map(p => revision + ':' + p + '\0').join(''), maxBuffer: 128 * 1024 * 1024
  });
  const files = new Map();
  let offset = 0;
  for (const p of paths) {
    const end = data.indexOf(0, offset);
    const header = end >= 0 && /^blob (\d+)$/.exec(data.toString('ascii', offset, end));
    assert(header, 'Gitから取得できない: ' + p);
    offset = end + 1 + Number(header[1]);
    assert.equal(data[offset], 0, 'Gitの応答が不完全: ' + p);
    files.set(p, data.subarray(end + 1, offset));
    offset++;
  }
  assert.equal(offset, data.length);
  return files;
}

export function sourceFingerprint(revision) {
  const paths = (revision ? git('ls-tree', '-r', '-z', '--name-only', revision) : git('ls-files', '-z', '--cached', '--others', '--exclude-standard'))
    .split('\0').filter(input).sort();
  const hash = createHash('sha256');
  const files = revision && committedFiles(revision, paths);
  for (const p of paths) {
    const bytes = revision ? files.get(p) : readFileSync(resolve(root, p));
    hash.update(p + '\0').update(sha256(bytes) + '\n');
  }
  return hash.digest('hex');
}

export function checkContract(read = p => readFileSync(resolve(root, p), 'utf8')) {
  const sets = ['index.html', 'magi-app/www/app.js'].map(p => {
    const list = read(p).match(/if \(!data \|\| (\[[^\]]+\])\.indexOf\(ev\) < 0\)/)?.[1];
    assert(list, '受信イベント一覧が見つからない: ' + p);
    return [...list.matchAll(/'([a-z_]+)'/g)].map(m => m[1]).sort();
  });
  const java = read('magi-app/android/app/src/main/java/st/tk/magi/MagiConversationService.java')
    .match(/event\.matches\("([a-z_|]+)"\)/)?.[1];
  assert(java, 'Androidのイベント選別が見つからない');
  const worker = [...new Set([...read('workers/magi2/src/index.js').matchAll(/\bsend\(\s*['"]([a-z_]+)['"]/g)].map(m => m[1]))].sort();
  assert(worker.includes('session') && worker.includes('done'), 'Workerの必須イベントがない');
  for (const names of [...sets, java.split('|').sort()]) {
    assert.equal(new Set(names).size, names.length, 'イベント重複');
    assert.deepEqual(names, worker, 'Worker・画面・Androidの受信イベントが不一致');
  }
  return worker;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(process.argv.includes('--fingerprint') ? {commit: git('rev-parse', 'HEAD'), fingerprint: sourceFingerprint()}
    : {pass: true, events: checkContract()}));
}
