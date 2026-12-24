#!/usr/bin/env node
// Dependabot の PR のうち、開発用の依存の patch / minor だけを自動でマージする（2026-11-05 本人承認）。
// 条件は毎回その場で確かめ直す。1回の実行で main に入れるのは1件だけ。
//
// 条件（すべて）:
//   1. Dependabot が作り、コミットもすべて Dependabot のもの。
//   2. 変わったのが workers・.github/scripts の package.json・package-lock.json だけ
//      （reverse-recaptcha と magi-app の道具はサイト・APK に出すファイルを作るので、開発用でも人が判断する）。
//   3. package.json は devDependencies だけが変わり、lockfile で変わった項目はすべて dev: true。
//   4. 版の上がり方が patch か minor（0.x は minor も、0.0.x は patch もメジャー扱い）。下げる・プレリリース・
//      複合の範囲（||・スペース区切りなど）・^ や ~ の付け外しは対象外。
//   5. lockfile で変わった版が、すべて公開から RELEASE_AGE_DAYS 日以上たっている（公開日は deps.dev で調べる。送るのは名前と版だけ）。
//      workers の wrangler は search-boost.yml・Worker の公開で Cloudflare の token と一緒に動くので、乗っ取られた版
//      （npm のワームのように patch で出る）が見つかって取り下げられるまで待つ。取る場所は npm の公式の置き場だけ。
//   6. PR の検査（pull_request の実行）がすべて成功。MAGI Chat Gate と Dependency Update Check は必須。
//   7. いまの main に PR を合わせた候補のコミット（ブランチ automerge/<番号>）で、同じ2つの検査が成功。
//      main がその候補の親のままのときだけ、main を候補へ早送りする（PR はマージ済みになる）。
//      main が先に進んだら候補を作り直す（PR の検査は古い main に対する結果なので、それだけでは入れない）。
//
// 対象外の PR と、検査が失敗・停止した PR は、日本語の Issue「外部の部品の更新: 確認が必要なもの」1件にまとめる
// （GitHub の通知メールは英語だけなので、Watch を Issues だけにすれば届くのは日本語の Issue になる）。
// Issue はメールで本人に届くので、見出し・理由・お願いは技術に詳しくない人にも分かる言葉で書く。
// 判定の生の理由と作業の目安（Claude が使う）は「技術的な詳細」に分けて置く。
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { checkedSha } from './wait-magi-chat-check.mjs';

export const REQUIRED_WORKFLOWS = ['.github/workflows/magi-chat-validation.yml', '.github/workflows/dependency-update-check.yml'];
const DEPENDABOT = 'dependabot[bot]';
// 自動マージの対象にする npm の場所。ほかの場所（reverse-recaptcha・magi-app）は SHIPPED の理由で人が判断する。
export const AUTO_DIRS = ['workers', '.github/scripts'];
export const SHIPPED = {
  'game/reverse-recaptcha': 'Vite・Tailwind などがサイトに出すファイルにコードを入れる',
  'magi-app': 'Capacitor・Readability などが APK に入る',
};
export const CANDIDATE_PREFIX = 'automerge/';
// 必須の検査がこれだけ待っても始まらない・終わらないなら、止まったとみなして人に知らせる。
export const WAIT_HOURS = 6;
// 公開からこの日数がたつまで自動で入れない（dependabot.yml の cooldown と同じ値）。
export const RELEASE_AGE_DAYS = 7;
const NPM_REGISTRY = 'https://registry.npmjs.org/';

// 「^1.2.3」「~1.2.3」「1.2.3」だけを読む（プレリリース・複合の範囲・x などは null）。
const spec = v => {
  const m = /^([\^~]?)(\d+)\.(\d+)\.(\d+)$/.exec(String(v ?? '').trim());
  return m ? { prefix: m[1], n: m.slice(2).map(Number) } : null;
};

// 書き方（^・~・固定）が同じで、下がらず、メジャーが同じ。0.x なら minor も、0.0.x なら patch も同じ
// （semver の「壊してよい」範囲を越えない）。
export function safeBump(from, to) {
  const a = spec(from), b = spec(to);
  if (!a || !b || a.prefix !== b.prefix) return false;
  const [x, y] = [a.n, b.n];
  if (y[0] < x[0] || (y[0] === x[0] && (y[1] < x[1] || (y[1] === x[1] && y[2] < x[2])))) return false;
  if (x[0] !== y[0]) return false;
  if (x[0] > 0) return true;
  return x[1] === y[1] && (x[1] > 0 || x[2] === y[2]);
}

// safeBump が false のときの理由（Issue に書く）。
export function bumpKind(from, to) {
  const a = spec(from), b = spec(to);
  if (!a || !b) return '自動では読めない版の書き方（プレリリース・複合の範囲など）';
  if (a.prefix !== b.prefix) return '^ や ~ の付け外し';
  const i = a.n.findIndex((v, k) => v !== b.n[k]); // 最初に違う桁
  if (i >= 0 && b.n[i] < a.n[i]) return '版が下がる';
  return 'メジャー';
}

const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
const without = (obj, key) => { const { [key]: _, ...rest } = obj ?? {}; return rest; };

export function checkPackageJson(file, base, head) {
  const reasons = [];
  if (!same(without(base, 'devDependencies'), without(head, 'devDependencies'))) reasons.push(`${file}: devDependencies 以外が変わった`);
  const b = base?.devDependencies ?? {}, h = head?.devDependencies ?? {};
  for (const name of new Set([...Object.keys(b), ...Object.keys(h)])) {
    if (b[name] === h[name]) continue;
    if (!(name in b) || !(name in h)) reasons.push(`${file}: 開発用の依存 ${name} が増減した`);
    else if (!safeBump(b[name], h[name])) reasons.push(`${file}: ${name} が ${b[name]} → ${h[name]}（${bumpKind(b[name], h[name])}）`);
  }
  return reasons;
}

export function checkLockfile(file, base, head) {
  const reasons = [];
  if (!same(without(base, 'packages'), without(head, 'packages'))) reasons.push(`${file}: lockfile の先頭の項目が変わった`);
  const bp = base?.packages ?? {}, hp = head?.packages ?? {};
  // 版の変わり方（メジャー・0.x の minor・プレリリース・下げる）を問うのは、package.json で直接指定した依存（lockfile 直下の項目）だけ。
  // 間接の依存は親の都合で -beta や 0.x を持つ（wrangler の miniflare は安定版でも毎回 -beta）ので、版の形では止めず、
  // 開発用・npm の公式の取得元とハッシュ・公開から7日・PR と候補の検査で守る。
  const DEP_FIELDS = ['devDependencies', 'dependencies', 'optionalDependencies', 'peerDependencies'];
  const direct = new Set([bp[''], hp['']].flatMap(root => DEP_FIELDS.flatMap(f => Object.keys(root?.[f] ?? {}))).map(n => `node_modules/${n}`));
  for (const key of new Set([...Object.keys(bp), ...Object.keys(hp)])) {
    const b = bp[key], h = hp[key];
    if (same(b, h)) continue;
    if (key === '') {
      if (!same(without(b, 'devDependencies'), without(h, 'devDependencies'))) reasons.push(`${file}: 本番の依存の指定が変わった`);
      continue;
    }
    const name = packageName(key, h ?? b);
    if ((b && b.dev !== true) || (h && h.dev !== true)) reasons.push(`${file}: ${name} は本番の依存（サイトか APK に入る）`);
    // 取得元は、そのパッケージ自身の npm の公式の tarball に限り、ハッシュも要る（別名・別の tarball・リンクは人が見る）。
    // 親の tarball に同梱される依存（inBundle）だけは取得元を持たない。
    if (h && !h.inBundle && (!String(h.resolved ?? '').startsWith(`${NPM_REGISTRY}${name}/-/`) || !/^sha512-/.test(h.integrity ?? ''))) reasons.push(`${file}: ${name} を npm の公式の置き場以外から取る、またはハッシュが無い`);
    if (!direct.has(key)) continue;
    if (b && h && b.version !== h.version && !safeBump(b.version, h.version)) reasons.push(`${file}: ${name} が ${b.version} → ${h.version}（${bumpKind(b.version, h.version)}）`);
    if (!b && h && !spec(h.version)) reasons.push(`${file}: 新しく入る ${name} ${h.version}（${bumpKind(h.version, h.version)}）`);
  }
  return reasons;
}

// lockfile の項目のパッケージ名。別名（"foo": "npm:bar@1"）では name が本当の名前になる。
const packageName = (key, entry) => entry?.name || key.split('node_modules/').at(-1);

// lockfile で新しく入る・版が変わる項目（公開からの日数を調べる対象）。
export function changedPackages(files) {
  const out = new Map();
  for (const [file, { base, head }] of Object.entries(files)) {
    if (!file.endsWith('package-lock.json')) continue;
    for (const [key, h] of Object.entries(head?.packages ?? {})) {
      const b = base?.packages?.[key];
      if (!key || !h?.version || h.link || (b && b.version === h.version)) continue;
      const name = packageName(key, h);
      out.set(`${name}@${h.version}`, { name, version: h.version });
    }
  }
  return [...out.values()];
}

// 公開から RELEASE_AGE_DAYS 日たっていない版（deps.dev にまだ無い版も、新しすぎるとみなす）。
export async function tooNew(packages, { fetcher = fetch, now = Date.now() } = {}) {
  const young = [];
  for (const { name, version } of packages) {
    const url = `https://api.deps.dev/v3/systems/npm/packages/${encodeURIComponent(name)}/versions/${encodeURIComponent(version)}`;
    const res = await fetcher(url, { headers: { 'User-Agent': 'tk.st-dependency-automerge' }, signal: AbortSignal.timeout(30000) });
    if (res.status === 404) { young.push(`${name}@${version}`); continue; }
    if (!res.ok) throw new Error(`deps.dev: HTTP ${res.status}`);
    const published = Date.parse((await res.json()).publishedAt ?? '');
    if (!Number.isFinite(published)) throw new Error(`deps.dev: ${name}@${version} の公開日が無い`);
    if (now - published < RELEASE_AGE_DAYS * 86400_000) young.push(`${name}@${version}`);
  }
  return young;
}

// 対象外の理由（空なら条件1〜4を満たす）。files は { path: { base, head } }（JSON を解析したもの）。
export function evaluate({ pr, repo, commits, files }) {
  const reasons = [];
  if (pr.user?.login !== DEPENDABOT) reasons.push('Dependabot の PR ではない');
  if (pr.draft || pr.state !== 'open' || pr.base?.ref !== 'main' || pr.head?.repo?.full_name !== repo) reasons.push('main への通常の PR ではない');
  if (!commits.length || commits.some(c => c.author?.login !== DEPENDABOT)) reasons.push('Dependabot 以外のコミットがある');
  const npmFile = f => [...AUTO_DIRS, ...Object.keys(SHIPPED)].find(d => f === `${d}/package.json` || f === `${d}/package-lock.json`);
  const changed = Object.keys(files);
  if (!changed.length) reasons.push('変更が無い');
  for (const file of changed) {
    const dir = npmFile(file);
    if (!dir) { reasons.push(`${file} は npm の依存のファイルではない`); continue; }
    if (SHIPPED[dir]) reasons.push(`${file}: サイトか APK に出すファイルを作る道具（${SHIPPED[dir]}）`);
    const { base, head } = files[file];
    if (!base || !head) { reasons.push(`${file} が増減した`); continue; }
    reasons.push(...(file.endsWith('package-lock.json') ? checkLockfile(file, base, head) : checkPackageJson(file, base, head)));
  }
  return reasons;
}

// 検査の状態。'success' | 'pending' | 'failure' | 'stale'（待ちすぎ）。event の実行だけを見て、同じ workflow の再実行は新しい方を見る。
// 確かめられた失敗は、ほかの検査を待たずに先に返す。since（検査の対象ができた時刻）から WAIT_HOURS を過ぎても
// 必須の検査がそろわない・終わらないときは 'stale'。
export function checksState(runs, { event = 'pull_request', targetSha, since = null, now = Date.now() } = {}) {
  const latest = new Map();
  for (const r of runs) {
    if (r.event !== event) continue;
    // head_sha は起動元。別のコミットを検査した実行で候補の成否を上書きしない。
    if (event === 'workflow_dispatch' && REQUIRED_WORKFLOWS.includes(r.path)
        && (!targetSha || checkedSha(r) !== targetSha)) continue;
    const prev = latest.get(r.path);
    if (!prev || r.run_number > prev.run_number || (r.run_number === prev.run_number && r.run_attempt > prev.run_attempt)) latest.set(r.path, r);
  }
  const list = [...latest.values()];
  // 必須の検査は success だけを合格にする（skipped・neutral は「流れていない」ので合格と扱わない）。
  const passed = r => r.conclusion === 'success' || (!REQUIRED_WORKFLOWS.includes(r.path) && ['skipped', 'neutral'].includes(r.conclusion));
  if (list.some(r => r.status === 'completed' && !passed(r))) return 'failure';
  if (REQUIRED_WORKFLOWS.every(p => latest.has(p)) && list.every(r => r.status === 'completed')) return 'success';
  // 人が再実行した検査が動いているなら、その開始から数える（古いコミットの再実行を「止まった」と誤らない）。
  const starts = [since, ...list.filter(r => r.status !== 'completed').map(r => r.run_started_at ?? r.created_at)].filter(Boolean).map(Date.parse);
  return starts.length && now - Math.max(...starts) > WAIT_HOURS * 3600_000 ? 'stale' : 'pending';
}

function client(token, repo) {
  const api = async (method, url, body, accept = 'application/vnd.github+json') => {
    const res = await fetch(`https://api.github.com/${url.replace('{repo}', `repos/${repo}`)}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: accept, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'tk.st-dependency-automerge', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) throw Object.assign(new Error(`${method} ${url}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`), { status: res.status });
    return res.status === 204 ? null : accept.includes('raw') ? res.text() : res.json();
  };
  return api;
}

// Dependabot の英語の題名を、日本語の「何の更新か」にする（読めない形はそのまま）。
// 場所の呼び名（Dependabot の題名の in /<場所>）。無いものはそのまま出す。
const PLACES = {
  'magi-app': 'MAGI アプリ',
  'magi-app/android': 'MAGI アプリ（Android）',
  'game/reverse-recaptcha': 'ゲーム「Reverse reCAPTCHA」',
  workers: 'サーバー（Workers）',
  '.github/scripts': 'サイトの自動作業（検査・日刊・検索の準備など）',
};

// Dependabot の英語の題名を、何をどう更新するかの日本語にする。
export function describeTitle(title) {
  const t = String(title ?? '').replace(/^update:\s*/i, '');
  const where = dir => {
    const d = String(dir ?? '').replace(/^\/|\/$/g, '');
    return d ? `${PLACES[d] ?? d}の` : '';
  };
  // 「in the <group> group across N directory」が後ろに付く題名もある（グループの中の1件だけの更新）。
  let m = /^bump (\S+) from (\S+) to (\S+)(?: in (\S+))?(?: in the \S+ group)?(?: across \d+ director(?:y|ies))?$/i.exec(t);
  if (m) return `${where(m[4]) ? `${where(m[4])} ` : ''}${m[1]} を ${m[2]} → ${m[3]} に更新`;
  m = /^bump the (\S+) group(?: in (\S+))?(?: across \d+ director(?:y|ies))? with (\d+) updates?/i.exec(t);
  if (m) return `${where(m[2])}部品 ${m[3]} 件をまとめて更新`;
  return t;
}

// 判断が要る理由の分類と、直し方の目安（定型文。外から取ってきた文章は使わない）。Issue を読んだ Claude が使う。
const CATEGORIES = [
  ['other', r => /Dependabot 以外|Dependabot の PR ではない|通常の PR|多すぎる|変更が無い/.test(r), '自動更新の仕組み（Dependabot）以外の変更が混ざっている', '中身を確かめてからマージする。'],
  ['android', r => /^magi-app\/android\//.test(r), 'Android アプリの部品の更新（次のアプリ配布に入る）', 'APK をビルドして実機で確かめてからマージする。急がない。'],
  ['actions', r => /^\.github\/workflows\//.test(r), '自動チェック（GitHub Actions）の部品の更新', 'リリースノートで破壊的変更を確かめ、検査が通ればマージする。'],
  // Python の部品は使い道ごとに分ける（読み仮名づくりはサイトの公開のたび、X 投稿は日刊の発行のたびに動く）。
  ['python-search', r => /search-reading-requirements\.txt/.test(r), 'サイト内検索の読み仮名づくりに使う部品（Python。サイトを公開するたびに動く）の更新', '`bash build.sh` で読みの生成が通るか確かめてマージする。辞書を上げたときは `japanese_search.py` の `DICT_HASH` も直す。'],
  ['python-x', r => /x-post-requirements\.txt/.test(r), '日刊の X への投稿と画像づくりに使う部品（Python）の更新', '`post-to-x.yml` を dry-run で実行し、本文と画像の生成が通るか確かめてマージする。'],
  ['python', r => /requirements[^/]*\.txt/.test(r), 'Python の部品の更新', 'その requirements を使う workflow を手動で実行し、通るか確かめてマージする。'],
  ['runtime', r => /本番の依存|devDependencies 以外/.test(r), 'サイトやアプリの中に組み込まれる部品の更新', '使っている場所（magi-app なら APK、reverse-recaptcha ならサイト）で動きを確かめてからマージする。'],
  ['shipped', r => /サイトか APK に出すファイルを作る道具/.test(r), 'サイトやアプリのファイルを作る道具の更新', 'reverse-recaptcha は `npm run build` の結果をサイトで、magi-app は APK で動きを確かめてからマージする。Capacitor は本体と同じ版に、Readability は vendor-readability.cjs でそろえる。'],
  ['major', r => /メジャー/.test(r), '大型の更新（これまでと互換性のない変更を含むことがある）', '変更点（破壊的変更）を確かめる。急がない。'],
  ['unusual', r => /版が下がる|付け外し|読めない版の書き方/.test(r), '版の変わり方がいつもと違う（版が下がる・試験版など）', '変わり方が意図どおりかを確かめてからマージする。'],
  ['registry', r => /公式の置き場以外|ハッシュが無い/.test(r), '公式以外の配布元から取る部品が含まれる', '取る場所（resolved）とハッシュ（integrity）が正しいかを確かめる。心当たりが無ければマージしない。'],
  ['added', r => /開発用の依存 .+ が増減した/.test(r), '開発用の部品が増えた・減った', '何のための依存かを確かめてからマージする。'],
  ['file', r => /依存のファイルではない|\.json が増減した/.test(r), '部品の一覧以外のファイルの変更が含まれる', '中身を確かめてからマージする。'],
  ['conflict', r => /main と衝突/.test(r), 'その後のサイトの変更と食い違いが出た', 'PR に「@dependabot rebase」とコメントする。作り直された PR は次の実行で自動マージの対象になる。'],
  ['error', r => /判定できなかった/.test(r), 'GitHub の応答エラーで判定できなかった', '次の実行で直ることが多い。続くなら GitHub の応答を調べる。'],
  ['stale', r => /検査が止まった/.test(r), '自動で取り込む予定だったが、検査が始まらない・終わらない', 'Actions の画面で検査が待ちのままになっていないか見て、再実行する。進めば次の実行で自動マージされる。'],
  ['checks', r => /検査が失敗/.test(r), '自動で取り込む予定だったが、検査が通らなかった', '検査のログを見る。不安定な試験なら再実行すれば、次の実行で自動マージされる。直らなければ PR に「@dependabot rebase」とコメントする。'],
];

export function summarize(pr, reasons) {
  let hit = CATEGORIES.filter(([, test]) => reasons.some(test));
  // Android・Actions・Python と分かったら、「npm 以外のファイル」は重ねて書かない。
  if (hit.some(c => ['android', 'actions', 'python-search', 'python-x', 'python'].includes(c[0]))) hit = hit.filter(c => c[0] !== 'file');
  // 使い道の分かった Python は、汎用の Python を重ねて書かない。
  if (hit.some(c => c[0].startsWith('python-'))) hit = hit.filter(c => c[0] !== 'python');
  const cats = hit.length ? hit : [CATEGORIES[0]];
  // メジャーかつ本番の依存なら、両方を書く。直し方の目安は最初の（いちばん手間の大きい）ものに、メジャーの注意を足す。
  const todo = cats[0][3] + (cats[0][0] !== 'major' && cats.some(c => c[0] === 'major') ? ' メジャー更新なので変更点（破壊的変更）も確かめる。急がない。' : '');
  return { number: pr.number, url: pr.html_url, what: describeTitle(pr.title), why: cats.map(c => c[2]), todo, reasons };
}

// 技術的な詳細の行。package.json と lockfile で同じ理由が並ぶので、ファイルを1行にまとめる。
export function detailLines(reasons) {
  const groups = new Map();
  for (const r of reasons) {
    const m = /^([^\s:]+): (.+)$/.exec(r);
    const [file, text] = m ? [m[1], m[2]] : ['', r];
    if (!groups.has(text)) groups.set(text, []);
    if (file && !groups.get(text).includes(file)) groups.get(text).push(file);
  }
  return [...groups].map(([text, files]) => `- ${files.length ? `${files.join('・')}: ` : ''}${text}`);
}

const ISSUE_MARKER = '<!-- dependency-automerge-issue -->';
export const ISSUE_TITLE = '外部の部品の更新: 確認が必要なもの';

export function issueBody(items) {
  const digest = createHash('sha256').update(JSON.stringify(items.map(i => [i.number, i.what, i.why]))).digest('hex');
  return [
    ISSUE_MARKER,
    `<!-- fingerprint:${digest} -->`,
    `<!-- items:${JSON.stringify(items.map(i => i.number))} -->`,
    // 片付いたときのコメントに名前を出すため、番号と名前の対応を残す（HTML のコメントを閉じる -- は JSON のエスケープにする）。
    `<!-- names:${JSON.stringify(Object.fromEntries(items.map(i => [i.number, i.what]))).replace(/--/g, '\\u002d\\u002d')} -->`,
    `サイトやアプリが使っている外部の部品（ライブラリ）に新しい版が出ています。小さな更新は自動で取り込んでいますが、次の ${items.length} 件は自動では取り込めませんでした。理由は項目ごとに書いてあります。`,
    '',
    '**お願いしたいこと**: Claude に「部品のお知らせを片付けて」と伝えてください。Claude が1件ずつ動作を確かめてから取り込みます。アプリ（APK）を配布し直すときだけ、事前にあなたに確認します。',
    '',
    ...items.flatMap(i => [
      `### ${i.what}`, '',
      `- 自動で取り込まなかった理由: ${i.why.join('、')}`,
      ...(/急がない/.test(i.todo) ? ['- 急ぎではありません（時間をとって確かめます）'] : []),
      `- [更新の提案を GitHub で見る](${i.url})`, '',
      '<details><summary>技術的な詳細（Claude が作業に使います）</summary>', '', ...detailLines(i.reasons), `- 作業の目安: ${i.todo}`, '', '</details>', '',
    ]),
    '自動で取り込む条件と手順（Claude 用の資料）は `.github/DEPENDENCIES.md` の「自動マージ」にあります。確認が必要な更新がなくなると、このお知らせは自動で閉じます。',
  ].join('\n');
}

const issueNumbers = body => { try { return JSON.parse(/<!-- items:(\[[^\]]*\]) -->/.exec(body ?? '')?.[1] ?? '[]'); } catch { return []; } };
const issueDigest = body => /<!-- fingerprint:([0-9a-f]+) -->/.exec(body ?? '')?.[1] ?? null;
// 前の本文から番号と名前の対応を読む。目印が無い古い本文は、見出しの「### #番号 名前」から読む。
export function issueNames(body) {
  const names = {};
  for (const m of (body ?? '').matchAll(/^### #(\d+) (.+)$/gm)) names[m[1]] = m[2];
  try { Object.assign(names, JSON.parse(/<!-- names:(\{.*?\}) -->/.exec(body ?? '')?.[1] ?? '{}')); } catch { /* 読めなければ番号で書く */ }
  return names;
}

// 変化を知らせるコメント。お知らせ自体の番号と紛らわしいので、提案は # の番号ではなく名前で書く。
export function changeComment(beforeBody, items) {
  const before = new Set(issueNumbers(beforeBody));
  const now = new Set(items.map(i => i.number));
  const names = issueNames(beforeBody);
  const added = items.filter(i => !before.has(i.number)).map(i => `- ${i.what}（[提案を見る](${i.url})）`);
  const gone = [...before].filter(n => !now.has(n)).map(n => `- ${names[n] ?? `以前の更新の提案（番号 ${n}）`}`);
  return [
    added.length ? `新しく確認が必要になったもの:\n${added.join('\n')}` : '',
    gone.length ? `片付いたもの（取り込み済み、または不要になったもの）:\n${gone.join('\n')}` : '',
    !added.length && !gone.length ? '内容を更新しました。' : '',
  ].filter(Boolean).join('\n\n');
}

// 判断が要る PR を Issue 1件にまとめる。中身が変わったときだけ書き、通知が届くよう変化をコメントする。
async function publishIssue(api, items, { dryRun, log }) {
  // bot が作った開いている Issue を全ページ探す（1ページだけだと、いずれ見失って重複して作る）。
  let issue = null;
  for (let page = 1; page <= 20 && !issue; page++) {
    const list = await api('GET', `{repo}/issues?state=open&creator=github-actions%5Bbot%5D&per_page=100&page=${page}`);
    issue = list.find(i => !i.pull_request && i.body?.includes(ISSUE_MARKER)) ?? null;
    if (list.length < 100) break;
  }
  const body = issueBody(items);
  if (dryRun) { log(`--- Issue（確認だけ。書き込まない）---\n${items.length ? body : '確認が必要な更新は無い'}`); return; }
  if (!items.length) {
    if (issue) {
      await api('POST', `{repo}/issues/${issue.number}/comments`, { body: '確認が必要な更新はなくなりました。' });
      await api('PATCH', `{repo}/issues/${issue.number}`, { state: 'closed', state_reason: 'completed' });
    }
    return;
  }
  if (!issue) { await api('POST', '{repo}/issues', { title: ISSUE_TITLE, body }); return; }
  if (issueDigest(issue.body) === issueDigest(body)) {
    // 中身が同じでも文面（言い回し）や題名を直したときは、通知せずに差し替える。
    if (issue.body !== body || issue.title !== ISSUE_TITLE) await api('PATCH', `{repo}/issues/${issue.number}`, { title: ISSUE_TITLE, body });
    return;
  }
  const comment = changeComment(issue.body, items);
  // 題名を変えたときに、開いている Issue の題名も追いつかせる。
  await api('PATCH', `{repo}/issues/${issue.number}`, { title: ISSUE_TITLE, body });
  await api('POST', `{repo}/issues/${issue.number}/comments`, { body: comment });
}

// dryRun は判定・検査の状態・Issue の本文を表示するだけで、書き込み・マージをしない。
export async function run({ token, repo, dryRun = false, log = console.log, now = Date.now() }) {
  const api = client(token, repo);
  const pulls = (await api('GET', '{repo}/pulls?state=open&per_page=100')).filter(p => p.user?.login === DEPENDABOT).sort((a, b) => a.number - b.number);
  const judge = [];
  const ready = []; // 条件1〜6を満たした PR
  const errored = new Set(); // 判定の途中で GitHub の応答がエラーだった PR（候補を消さずに次の実行へ回す）
  const attempt = async (pr, step) => {
    try { await step(); } catch (error) {
      errored.add(pr.number);
      // 1件の失敗で、残りの PR の判定と Issue の更新を止めない。失敗は workflow の結果にも出す。
      log(`#${pr.number}: 判定できなかった（${error.message}）`);
      judge.push(summarize(pr, [`判定できなかった: ${error.message.slice(0, 200)}`]));
      process.exitCode = 1;
    }
  };

  // 条件1〜6: PR そのもの・公開からの日数・PR の検査。
  for (const pr of pulls) await attempt(pr, async () => {
    const sha = pr.head.sha;
    const mergeBase = (await api('GET', `{repo}/compare/${pr.base.ref}...${sha}`)).merge_base_commit.sha;
    const prFiles = await api('GET', `{repo}/pulls/${pr.number}/files?per_page=100`);
    const commits = await api('GET', `{repo}/pulls/${pr.number}/commits?per_page=100`);
    const read = async (file, ref) => {
      try { return JSON.parse(await api('GET', `{repo}/contents/${file}?ref=${ref}`, null, 'application/vnd.github.raw')); } catch (e) { if (e.status === 404) return null; throw e; }
    };
    const files = {};
    for (const f of prFiles) {
      files[f.filename] = f.filename.endsWith('.json') ? { base: await read(f.filename, mergeBase), head: await read(f.filename, sha) } : {};
    }
    // 1ページ（100件）を超えると残りを見落とすので、その場合は人が見る。
    const reasons = prFiles.length >= 100 || commits.length >= 100 ? ['変更のファイルかコミットが多すぎる'] : evaluate({ pr, repo, commits, files });
    if (reasons.length) { log(`#${pr.number}: 対象外（${reasons.join(' / ')}）`); judge.push(summarize(pr, reasons)); return; }
    const young = await tooNew(changedPackages(files), { now });
    if (young.length) { log(`#${pr.number}: 公開から ${RELEASE_AGE_DAYS} 日たっていない版があるので待つ（${young.slice(0, 5).join('、')}${young.length > 5 ? ` ほか${young.length - 5}件` : ''}）`); return; }
    const runs = (await api('GET', `{repo}/actions/runs?head_sha=${sha}&per_page=100`)).workflow_runs;
    const state = checksState(runs, { since: commits.at(-1)?.commit?.committer?.date, now });
    if (state === 'failure') { log(`#${pr.number}: PR の検査が失敗`); judge.push(summarize(pr, ['PR の検査が失敗した（検査が失敗）'])); return; }
    if (state === 'stale') { log(`#${pr.number}: PR の検査が ${WAIT_HOURS} 時間たってもそろわない`); judge.push(summarize(pr, [`PR の検査が ${WAIT_HOURS} 時間たってもそろわない（検査が止まった）`])); return; }
    if (state === 'pending') { log(`#${pr.number}: PR の検査が未完了のため待つ`); return; }
    ready.push(pr);
  });

  // 条件7: いまの main と合わせた候補。候補のブランチは1件ずつ進め、失敗したものは PR が更新されるまで残して作り直さない。
  const mainSha = (await api('GET', '{repo}/git/ref/heads/main')).object.sha;
  const refs = await api('GET', `{repo}/git/matching-refs/heads/${CANDIDATE_PREFIX}`);
  const failed = new Set();
  let active = false, merged = null;
  const drop = async (branch, why) => { log(`${branch}: ${why}${dryRun ? '（確認だけ。消さない）' : '。候補を消す'}`); if (!dryRun) await api('DELETE', `{repo}/git/refs/heads/${branch}`); };
  for (const ref of refs) {
    const branch = ref.ref.replace(/^refs\/heads\//, '');
    const pr = ready.find(p => `${CANDIDATE_PREFIX}${p.number}` === branch);
    const number = Number(branch.slice(CANDIDATE_PREFIX.length));
    const step = async () => {
      // 判定がエラーだった PR の候補は、閉じたのか一時的な失敗かが分からないので消さない（検査中・失敗の記録を残す）。
      if (!pr && errored.has(number)) { active = true; log(`${branch}: PR の判定がエラーだったので、次の実行に回す`); return; }
      if (!pr) return drop(branch, 'PR が閉じたか、自動マージの対象でなくなった');
      const commit = await api('GET', `{repo}/git/commits/${ref.object.sha}`);
      const [base, head] = commit.parents.map(c => c.sha);
      if (head !== pr.head.sha) return drop(branch, 'PR が更新された');
      const runs = (await api('GET', `{repo}/actions/runs?head_sha=${ref.object.sha}&per_page=100`)).workflow_runs;
      const state = checksState(runs, { event: 'workflow_dispatch', targetSha: ref.object.sha, since: commit.committer.date, now });
      if (state === 'failure' || state === 'stale') {
        failed.add(pr.number);
        log(`#${pr.number}: 最新の main と合わせた検査が${state === 'failure' ? '失敗' : '止まった'}`);
        judge.push(summarize(pr, [state === 'failure' ? '最新の main と合わせた検査が失敗した（検査が失敗）' : `最新の main と合わせた検査が ${WAIT_HOURS} 時間たってもそろわない（検査が止まった）`]));
        return;
      }
      if (base !== mainSha) return drop(branch, 'main が先に進んだ（いまの main で作り直す）');
      if (state === 'pending' || merged || dryRun) { active = true; log(`#${pr.number}: ${state === 'pending' ? '最新の main と合わせた検査を待つ' : 'main に入れられる（確認だけ）'}`); return; }
      try {
        await api('PATCH', '{repo}/git/refs/heads/main', { sha: ref.object.sha, force: false });
      } catch (error) {
        // ここで手元の mainSha は古いので、同じ実行では作り直さない（次の実行で、いまの main から作る）。
        if (error.status === 422) { active = true; return drop(branch, 'main が先に進んだ（早送りできない。次の実行で作り直す）'); }
        throw error;
      }
      merged = pr.number;
      log(`#${pr.number}: main に入れた（${ref.object.sha}）`);
      await api('DELETE', `{repo}/git/refs/heads/${branch}`).catch(e => log(`候補のブランチを消せなかった: ${e.message}`));
      await api('DELETE', `{repo}/git/refs/heads/${pr.head.ref}`).catch(e => log(`PR のブランチを消せなかった: ${e.message}`));
    };
    if (pr) await attempt(pr, step); else await step().catch(e => { log(`${branch}: ${e.message}`); process.exitCode = 1; });
  }

  // 進めている候補が無ければ、次の PR の候補を作り、2つの検査をその SHA で起動する。
  // GITHUB_TOKEN の push は workflow を起こさないので dispatch する。Pages は同じ SHA の Gate の成功（dispatch の実行も可）を待つ。
  const next = ready.find(p => !failed.has(p.number));
  if (next && !active && !merged) await attempt(next, async () => {
    const branch = `${CANDIDATE_PREFIX}${next.number}`;
    if (dryRun) { log(`#${next.number}: 最新の main と合わせた候補 ${branch} を作る（確認だけ）`); return; }
    try { await api('POST', '{repo}/git/refs', { ref: `refs/heads/${branch}`, sha: mainSha }); } catch (e) {
      if (e.status !== 422) throw e;
      await api('PATCH', `{repo}/git/refs/heads/${branch}`, { sha: mainSha, force: true });
    }
    let commit;
    try {
      commit = await api('POST', '{repo}/merges', { base: branch, head: next.head.sha, commit_message: `${next.title} (#${next.number})` });
    } catch (e) {
      await api('DELETE', `{repo}/git/refs/heads/${branch}`).catch(() => {});
      if (e.status === 409) { log(`#${next.number}: main と衝突`); judge.push(summarize(next, ['最新の main と衝突した'])); return; }
      throw e;
    }
    if (!commit) { await api('DELETE', `{repo}/git/refs/heads/${branch}`); log(`#${next.number}: 取り込む変更が無い`); return; }
    try {
      for (const wf of REQUIRED_WORKFLOWS) await api('POST', `{repo}/actions/workflows/${path.basename(wf)}/dispatches`, { ref: branch, inputs: { sha: commit.sha } });
    } catch (e) {
      await api('DELETE', `{repo}/git/refs/heads/${branch}`).catch(() => {});
      throw e;
    }
    log(`#${next.number}: 候補 ${branch}（${commit.sha}）を作り、検査を起動した`);
  });

  await publishIssue(api, judge, { dryRun, log });
  return { merged, judge: judge.map(i => i.number) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const token = process.env.GH_TOKEN, repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) throw new Error('GH_TOKEN と GITHUB_REPOSITORY が要る');
  await run({ token, repo, dryRun: process.argv.includes('--dry-run') });
}
