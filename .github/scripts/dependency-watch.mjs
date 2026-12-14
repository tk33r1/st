#!/usr/bin/env node
// 外部パッケージをインストールせず、固定した版と公開アドバイザリを照合する。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { judge, crons } from './automation-watch.mjs';

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const NPM_DIRS = ['workers', 'magi-app', 'game/reverse-recaptcha', '.github/scripts'];
// 版を固定した Python の依存（Dependabot の pip も同じファイルを見る）。
const PYTHON_REQUIREMENTS = ['.github/scripts/search-reading-requirements.txt', '.github/scripts/x-post-requirements.txt'];
// Android（Gradle）。GitHub の依存グラフは Groovy の build.gradle を読まないので（Maven は0件）、ここで直接 OSV へ照合する。
// 読めるのは build.gradle に書いた直接の依存と、Capacitor の Android 本体が variables.gradle の版で読む依存だけ（間接依存は対象外）。
// cordovaAndroidVersion は Capacitor 9 で APK に入らなくなったので照合しない（Cordova のプラグインを足したら戻す）。
const GRADLE_FILES = ['magi-app/android/build.gradle', 'magi-app/android/app/build.gradle'];
const GRADLE_VARS = 'magi-app/android/variables.gradle';
const CAPACITOR_GRADLE_VARS = {
  androidxActivityVersion: 'androidx.activity:activity',
  androidxCoreVersion: 'androidx.core:core',
  androidxFragmentVersion: 'androidx.fragment:fragment',
  androidxWebkitVersion: 'androidx.webkit:webkit',
};
const RELEASES = 'https://nodejs.org/dist/index.json';
const SCHEDULE = 'https://raw.githubusercontent.com/nodejs/Release/main/schedule.json';
const OSV = 'https://api.osv.dev/v1/';
const readJSON = file => JSON.parse(fs.readFileSync(file, 'utf8'));

function versionParts(value) {
  if (!/^v?\d+\.\d+\.\d+$/.test(value)) throw new Error(`不正な Node.js の版: ${value}`);
  return value.replace(/^v/, '').split('.').map(Number);
}

function compare(a, b) {
  const av = versionParts(a), bv = versionParts(b);
  for (let i = 0; i < 3; i++) if (av[i] !== bv[i]) return av[i] - bv[i];
  return 0;
}

export function nodeFindings(current, releases, schedule, today = new Date().toISOString().slice(0, 10)) {
  const major = versionParts(current)[0];
  const line = schedule[`v${major}`];
  if (!line?.end || !Array.isArray(releases)) throw new Error('Node.js 公式データの形式を確認してください');
  // 公式一覧には v27.0.0-alpha.0.2.0 のようなプレリリースも載る。安定版だけを比べ、それ以外の不正な版はエラーにする。
  const stable = releases.filter(r => !/^v\d+\.\d+\.\d+-[0-9A-Za-z.-]+$/.test(r?.version ?? ''));
  const available = stable.filter(r => r.date <= today && versionParts(r.version)[0] === major);
  if (!available.some(r => compare(r.version, current) === 0)) throw new Error(`公式一覧に Node.js ${current} がありません`);
  available.sort((a, b) => compare(b.version, a.version));
  const findings = [];
  const newer = available.filter(r => compare(r.version, current) > 0);
  if (newer.length) {
    const security = newer.some(r => r.security === true);
    findings.push(`Node.js に${security ? 'セキュリティ修正を含む' : ''}新しい版が出ています: ${current} → ${available[0].version.slice(1)}（同じ系列の小さな更新）。[公式の案内](https://nodejs.org/en/blog/release/${available[0].version})`);
  }
  const days = Math.ceil((Date.parse(line.end) - Date.parse(today)) / 86400000);
  if (!Number.isFinite(days)) throw new Error('Node.js のサポート期限が不正です');
  if (days <= 90) findings.push(`Node.js ${major} の公式サポートが${days <= 0 ? '終了しました' : '90日以内に終わります'}（${line.end}）。新しい系列への移行が必要です。[移行先を確認](https://nodejs.org/en/about/previous-releases)`);
  return findings;
}

// build.gradle の 'group:artifact:version' と "group:artifact:$変数" を読む。読めない書き方は止める（黙って落とさない）。
export function gradleDependencies(root = ROOT) {
  const vars = {};
  for (const m of fs.readFileSync(path.join(root, GRADLE_VARS), 'utf8').matchAll(/^\s*(\w+)\s*=\s*['"]([^'"]+)['"]/gm)) vars[m[1]] = m[2];
  const deps = [];
  for (const file of GRADLE_FILES) {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    for (const m of text.matchAll(/^\s*(?:classpath|implementation|api|testImplementation|androidTestImplementation)\s*\(?\s*['"]([^'"]+)['"]/gm)) {
      const parts = m[1].split(':');
      if (parts.length !== 3) throw new Error(`Gradle の依存の書き方を読めません: ${file}: ${m[1]}`);
      const version = parts[2].replace(/^\$\{?(\w+)\}?$/, (_, v) => vars[v] ?? '');
      if (!/^[\w.+-]+$/.test(version)) throw new Error(`Gradle の依存の版を特定できません: ${file}: ${m[1]}`);
      deps.push({ name: `${parts[0]}:${parts[1]}`, version, source: file });
    }
  }
  for (const [variable, name] of Object.entries(CAPACITOR_GRADLE_VARS)) {
    if (!vars[variable]) throw new Error(`${GRADLE_VARS} に ${variable} がありません`);
    deps.push({ name, version: vars[variable], source: GRADLE_VARS });
  }
  if (deps.length < 5) throw new Error('Gradle の依存が少なすぎます（読み方が壊れていないか確かめる）');
  return deps;
}

export function inventory(root = ROOT) {
  const entries = new Map();
  const add = (ecosystem, name, version, source) => {
    if (!name || typeof version !== 'string' || !version) throw new Error(`版を特定できません: ${source}`);
    const key = JSON.stringify([ecosystem, name, version]);
    if (!entries.has(key)) entries.set(key, { ecosystem, name, version, sources: [] });
    if (!entries.get(key).sources.includes(source)) entries.get(key).sources.push(source);
  };
  for (const dir of NPM_DIRS) {
    const lock = readJSON(path.join(root, dir, 'package-lock.json'));
    if (!lock.packages || lock.lockfileVersion < 2) throw new Error(`未対応の lockfile: ${dir}`);
    for (const [location, pkg] of Object.entries(lock.packages)) {
      if (!location) continue; // アプリ自身は照合しない。
      if (pkg.link) throw new Error(`リンク依存の監視を追加してください: ${dir}/${location}`);
      add('npm', pkg.name || location.split('node_modules/').at(-1), pkg.version, `${dir}/package-lock.json`);
    }
  }
  const vendorFile = 'assets/vendor/SOURCES.json';
  const vendor = readJSON(path.join(root, vendorFile));
  if (!vendor.files || !Object.keys(vendor.files).length) throw new Error('同梱ライブラリの一覧が空です');
  for (const location of [...Object.keys(vendor.files), ...Object.keys(vendor.split || {})]) {
    // Unicode/CLDRはnpmパッケージではない。生バイトの照合はvendorの--checkで行う。
    if (vendor.files[location]?.kind === 'unicode-data') continue;
    const match = location.match(/^((?:@[^/]+\/)?[^/@]+)@([^/]+)\//);
    if (!match) throw new Error(`同梱ライブラリの版を特定できません: ${location}`);
    add('npm', match[1], match[2], vendorFile);
  }
  // MAGI アプリ（PWA・APK）に写して同梱しているもの。assets/vendor と版がずれても見落とさないよう、それぞれ照合する。
  for (const appFile of ['magi-app/www/vendor/SOURCES.json', 'magi-app/www/vendor/pdfjs/SOURCES.json']) {
    const lib = readJSON(path.join(root, appFile));
    add('npm', lib.name, lib.version, appFile);
  }
  for (const requirementsFile of PYTHON_REQUIREMENTS) {
    const requirements = fs.readFileSync(path.join(root, requirementsFile), 'utf8');
    let count = 0;
    for (const line of requirements.split(/\r?\n/)) {
      if (!line.trim() || /^\s*(#|--hash=)/.test(line)) continue;
      const match = line.match(/^([\w.-]+)==([\w.+-]+)\s*(?:\\)?$/);
      if (!match) throw new Error(`Python依存の書式を確認してください: ${line}`);
      add('PyPI', match[1], match[2], requirementsFile);
      count++;
    }
    if (!count) throw new Error(`Python依存の一覧が空です: ${requirementsFile}`);
  }
  for (const dep of gradleDependencies(root)) add('Maven', dep.name, dep.version, dep.source);
  return [...entries.values()].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

export async function requestJSON(url, body) {
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: { 'User-Agent': 'tk.st-dependency-watch', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(45000),
  });
  if (!response.ok) throw new Error(`${new URL(url).host}: HTTP ${response.status}`);
  return response.json();
}

function validateResult(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result) || result.error) throw new Error('OSV の応答が不正です');
  if (result.vulns !== undefined && (!Array.isArray(result.vulns) || result.vulns.some(v => !/^[\w.-]+$/.test(v.id)))) throw new Error('OSV の脆弱性一覧が不正です');
  return result.vulns || [];
}

export async function vulnerabilityFindings(packages, request = requestJSON) {
  const findings = [];
  // バッチ応答の続きも読む。途中の通信失敗を「問題なし」と扱わない。
  for (let offset = 0; offset < packages.length; offset += 100) {
    const batch = packages.slice(offset, offset + 100);
    const queries = batch.map(p => ({ package: { ecosystem: p.ecosystem, name: p.name }, version: p.version }));
    const response = await request(`${OSV}querybatch`, { queries });
    if (!Array.isArray(response.results) || response.results.length !== batch.length) throw new Error('OSV のバッチ結果が不足しています');
    for (let i = 0; i < batch.length; i++) {
      let result = response.results[i];
      const ids = new Set(validateResult(result).filter(v => !v.withdrawn).map(v => v.id));
      const tokens = new Set();
      while (result.next_page_token) {
        if (tokens.has(result.next_page_token)) throw new Error('OSV のページ送りが繰り返されています');
        tokens.add(result.next_page_token);
        result = await request(`${OSV}query`, { ...queries[i], page_token: result.next_page_token });
        for (const vuln of validateResult(result)) if (!vuln.withdrawn) ids.add(vuln.id);
      }
      if (ids.size) {
        const pkg = batch[i];
        const links = [...ids].sort().map(id => `[${id}](https://osv.dev/vulnerability/${id})`).join(', ');
        findings.push(`${pkg.name} ${pkg.version}（使っている場所: ${placesOf(pkg.sources)}）— 問題の説明（英語）: ${links}`);
      }
    }
  }
  return findings.sort();
}

// 部品を使っている場所を、ファイル名ではなく何の場所かで書く（受け取る本人が読めるように）。前から順に照合する。
const PLACES = [
  ['magi-app/android/', 'MAGI アプリ（Android）'],
  ['magi-app/www/vendor/', 'MAGI アプリ（同梱の部品）'],
  ['magi-app/', 'MAGI アプリ'],
  ['game/reverse-recaptcha/', 'ゲーム「Reverse reCAPTCHA」'],
  ['workers/', 'サーバー（Workers）'],
  ['assets/vendor/', 'サイト（同梱の部品）'],
  ['.github/scripts/search-reading-requirements.txt', 'サイト内検索の読み仮名づくり（サイトを公開するたびに動く）'],
  ['.github/scripts/x-post-requirements.txt', '日刊の X への投稿と画像づくり'],
  ['.github/workflows/', '自動作業（日刊の発行・サイトの公開など）'],
  ['.github/', '自動チェックの道具'],
];
export function placesOf(sources) {
  const names = sources.map(source => PLACES.find(([prefix]) => source.startsWith(prefix))?.[1] ?? source);
  return [...new Set(names)].join('、');
}

// GitHub の Dependabot の警告。日次の OSV 照合の対象外（GitHub Actions・Android Gradle など）は、
// 修正版が無い・Dependabot が上げられないと PR にならず気づけないので、警告の一覧から拾う。
// OSV で照合しているファイル（npm 4か所と固定 Python 依存）の警告は重ねて書かない。ほかの場所に依存のファイルが増えたら、警告から拾う。
export const OSV_MANIFESTS = new Set([...NPM_DIRS.flatMap(d => [`${d}/package.json`, `${d}/package-lock.json`]), ...PYTHON_REQUIREMENTS]);
const SEVERITY = { critical: '緊急', high: '高', medium: '中', moderate: '中', low: '低' };
export function alertFindings(alerts) {
  return alerts.filter(a => a.state === 'open' && !OSV_MANIFESTS.has(a.dependency?.manifest_path)).map(a => {
    const pkg = a.dependency.package;
    const fixed = a.security_vulnerability?.first_patched_version?.identifier;
    const kind = a.dependency.relationship === 'transitive' ? '間接的に使う部品' : a.dependency.relationship === 'direct' ? '直接使う部品' : '部品';
    const severity = a.security_advisory?.severity;
    return `${pkg.name}（使っている場所: ${placesOf([a.dependency.manifest_path])}、${kind}）— 深刻度 ${SEVERITY[severity] ?? severity ?? '不明'}、${fixed ? `修正版 ${fixed} あり` : '修正版はまだ無い'} — GitHub の警告 #${a.number}: [${a.security_advisory?.ghsa_id ?? '詳細'}](${a.html_url})`;
  }).sort();
}

// 開いている警告をすべて読む。GITHUB_TOKEN では読めない（403）ので、Dependabot alerts を読める token を使う。
// 手元では token が無ければ読まない（null）。Actions の毎日の照合（required）では、無いことを検査エラーにする
// （英語の警告のメールを切っているので、Secret が消えても黙って監視が外れないように）。
export async function fetchAlerts({ token = process.env.DEPENDABOT_ALERTS_TOKEN, repo = process.env.GITHUB_REPOSITORY, fetcher = fetch, required = process.env.DEPENDABOT_ALERTS_REQUIRED === 'true' } = {}) {
  if (!token || !repo) {
    if (required) throw new Error('Secret DEPENDABOT_ALERTS_TOKEN が無い（作り方は DEPENDENCIES.md）');
    return null;
  }
  const alerts = [];
  let url = `https://api.github.com/repos/${repo}/dependabot/alerts?state=open&per_page=100`;
  for (let page = 0; url; page++) {
    if (page >= 20) throw new Error('ページが多すぎます');
    const response = await fetcher(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'tk.st-dependency-watch' },
      signal: AbortSignal.timeout(45000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const list = await response.json();
    if (!Array.isArray(list)) throw new Error('応答が不正です');
    alerts.push(...list);
    url = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get('link') ?? '')?.[1] ?? null;
    // 次のページにも token を付けて送るので、GitHub の API 以外へは送らない。
    if (url && new URL(url).origin !== 'https://api.github.com') throw new Error('次のページの送り先が GitHub の API ではありません');
  }
  return alerts;
}

// 見張りの見張り（automation-watch）は自分が止まったことを書けないので、この毎日の照合が代わりに見る。
// 定期実行が2日と3時間より古い・失敗・無効なら指摘にする。token が無い（手元）なら見ない。
export async function watcherFindings({ token = process.env.GH_TOKEN, repo = process.env.GITHUB_REPOSITORY, fetcher = fetch, now = Date.now(), root = ROOT } = {}) {
  if (!token || !repo) return null;
  const get = async url => {
    const res = await fetcher(`https://api.github.com/repos/${repo}/${url}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'tk.st-dependency-watch' }, signal: AbortSignal.timeout(45000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };
  // 判定は automation-watch 自身の judge にそろえる（作ったばかりの猶予、遅れの余裕、失敗の後の main での手動実行による回復）。
  const file = 'automation-watch.yml';
  const wf = await get(`actions/workflows/${file}`);
  const runs = (await get(`actions/workflows/${file}/runs?event=schedule&per_page=5`)).workflow_runs ?? [];
  const manual = (await get(`actions/workflows/${file}/runs?event=workflow_dispatch&branch=main&per_page=5`)).workflow_runs ?? [];
  const cronList = crons(fs.readFileSync(path.join(root, '.github/workflows', file), 'utf8'));
  if (!cronList.length) throw new Error(`${file} に cron が見つからない`);
  const row = judge({ file, name: wf.name, cronList, state: wf.state, runs, manual, createdAt: wf.created_at, now, outside: true });
  if (!row.problem) return [];
  const url = row.done?.html_url ?? row.latest?.html_url;
  return [`自動チェックの見張り役（${file}）に問題があります: ${row.problem.text}${url ? `（[実行の記録](${url})）` : ''}`];
}

export async function scan({ root = ROOT, request = requestJSON, alerts = fetchAlerts, watcher = watcherFindings } = {}) {
  const report = { findings: [], errors: [], checked: [] };
  try {
    const current = fs.readFileSync(path.join(root, '.node-version'), 'utf8').trim();
    const [releases, schedule] = await Promise.all([request(RELEASES), request(SCHEDULE)]);
    report.findings.push(...nodeFindings(current, releases, schedule));
    for (const dir of NPM_DIRS) {
      for (const file of ['package.json', 'package-lock.json']) {
        const pkg = readJSON(path.join(root, dir, file));
        const engines = file === 'package.json' ? pkg.engines : pkg.packages?.['']?.engines;
        if (engines?.node !== `>=${current}`) report.findings.push(`設定の食い違い: ${placesOf([`${dir}/`])}で指定している Node.js の版が、全体の指定（${current} 以上）と合っていません（\`${dir}/${file}\` の engines.node）。`);
      }
    }
    report.checked.push('Node.js（土台）の新しい版・サポート期限・設定の食い違い');
  } catch (error) { report.errors.push(`Node.js: ${error.message}`); }
  try {
    const packages = inventory(root);
    report.findings.push(...await vulnerabilityFindings(packages, request));
    report.checked.push(`外部の部品 ${packages.length} 件の安全上の問題（照合先: OSV）`);
  } catch (error) { report.errors.push(`脆弱性照合: ${error.message}`); }
  try {
    const list = await alerts();
    if (list) {
      report.findings.push(...alertFindings(list));
      report.checked.push('GitHub のセキュリティ警告（上の照合の対象外の GitHub Actions・Android など）');
    }
  } catch (error) { report.errors.push(`Dependabot の警告: ${error.message}`); }
  try {
    const list = await watcher();
    if (list) { report.findings.push(...list); report.checked.push('自動チェックの見張り役が動いているか'); }
  } catch (error) { report.errors.push(`自動チェックの見張り役が動いているか: ${error.message}`); }
  report.findings.sort();
  return report;
}

// Issue はメールで本人に届くので、技術に詳しくない人にも分かる言葉で書く。指摘は種類ごとに見出しを分ける。
const SECTIONS = [
  ['セキュリティ上の問題が報告された部品', x => /^[^（]+（使っている場所: /.test(x)],
  ['Node.js（サイトやアプリを作る道具の土台）の更新・サポート期限', x => /^Node\.js/.test(x)],
  ['自動チェックの停止', x => /^自動チェックの見張り役/.test(x)],
  ['そのほか', () => true],
];

export function markdown(report) {
  const { findings, errors } = report;
  const groups = SECTIONS.map(([title, test]) => [title, []]);
  for (const x of findings) groups[SECTIONS.findIndex(([, test]) => test(x))][1].push(x);
  const summary = findings.length
    ? `今回、対応が必要なものが ${findings.length} 件見つかりました${errors.length ? `。また、点検の一部（${errors.length} 件）が途中で失敗しました` : ''}。`
    : errors.length ? `今回、対応が必要なものは見つかりませんでした。ただし、点検の一部（${errors.length} 件）が途中で失敗したため、問題が無いとは言い切れません。` : '今回、対応が必要なものは見つかりませんでした。';
  return [
    '## 外部の部品の定期点検', '',
    'サイトやアプリが使っている外部の部品（ライブラリ）と、それを動かす土台（Node.js）に、セキュリティ上の問題や古くなったものが無いかを毎日点検しています。',
    summary, '',
    '**お願いしたいこと**: Claude に「部品のお知らせを片付けて」と伝えてください。Claude が1件ずつ調べて直します。修正版がまだ無いものは、影響があるかを調べてここに書き残します。アプリ（APK）を配布し直すときだけ、事前にあなたに確認します。', '',
    ...groups.filter(([, list]) => list.length).flatMap(([title, list]) => [`### ${title}`, '', ...(list.some(x => x.includes('深刻度')) ? ['深刻度は 低・中・高・緊急 の4段階です。', ''] : []), ...list.map(x => `- ${x}`), '']),
    ...(errors.length ? ['### 点検できなかったもの', '', '次の点検は途中で失敗しました（点検の仕組みや通信の不具合）。この部分は確かめられていません。', '', ...errors.map(x => `- ${x}`), ''] : []),
    '<details><summary>今回点検した範囲</summary>', '',
    ...(report.checked.length ? report.checked.map(x => `- ${x}`) : ['- 完了した点検はありません。']), '',
    '</details>', '',
    '点検の範囲と更新の手順（Claude 用の資料）は `.github/DEPENDENCIES.md` にあります。対応が必要なものと点検の失敗がなくなると、このお知らせは自動で閉じます。',
  ].join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = await scan();
  const body = markdown(report);
  console.log(body);
  if (process.env.DEPENDENCY_REPORT) fs.writeFileSync(process.env.DEPENDENCY_REPORT, JSON.stringify(report, null, 2) + '\n');
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, body + '\n');
  // 発見事項はIssueで管理。検査自体の失敗はActionsも失敗にする。
  if (report.errors.length) process.exitCode = 1;
}
