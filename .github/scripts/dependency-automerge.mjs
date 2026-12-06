#!/usr/bin/env node
// Dependabot の PR のうち、開発用の依存の patch / minor だけを自動でマージする（2026-11-05 本人承認）。
// 条件は毎回その場で確かめ直す。1回の実行でマージするのは1件だけ（残りは次の実行で、新しい main に対する検査の後に）。
//
// 条件（すべて）:
//   1. Dependabot が作り、コミットもすべて Dependabot のもの。
//   2. 変わったのが npm の4か所の package.json・package-lock.json だけ。
//   3. package.json は devDependencies だけが変わり、lockfile で変わった項目はすべて dev: true（サイト・APK に入らない）。
//   4. 版の上がり方が patch か minor（0.x は minor もメジャー扱い）。
//   5. PR の検査（pull_request の実行）がすべて成功。MAGI Chat Gate と Dependency Update Check は必須。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NPM_DIRS } from './dependency-watch.mjs';

export const REQUIRED_WORKFLOWS = ['.github/workflows/magi-chat-validation.yml', '.github/workflows/dependency-update-check.yml'];
const MARKER = '<!-- dependency-automerge -->';
const DEPENDABOT = 'dependabot[bot]';

const parts = v => (/(\d+)\.(\d+)\.(\d+)/.exec(String(v ?? '')) ?? []).slice(1).map(Number);

// メジャーが同じで、0.x なら minor も同じ（semver の「壊してよい」範囲を越えない）。
export function safeBump(from, to) {
  const a = parts(from), b = parts(to);
  if (a.length !== 3 || b.length !== 3) return false;
  return a[0] === b[0] && (a[0] > 0 || a[1] === b[1]);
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
    else if (!safeBump(b[name], h[name])) reasons.push(`${file}: ${name} が ${b[name]} → ${h[name]}（メジャー）`);
  }
  return reasons;
}

export function checkLockfile(file, base, head) {
  const reasons = [];
  if (!same(without(base, 'packages'), without(head, 'packages'))) reasons.push(`${file}: lockfile の先頭の項目が変わった`);
  const bp = base?.packages ?? {}, hp = head?.packages ?? {};
  for (const key of new Set([...Object.keys(bp), ...Object.keys(hp)])) {
    const b = bp[key], h = hp[key];
    if (same(b, h)) continue;
    if (key === '') {
      if (!same(without(b, 'devDependencies'), without(h, 'devDependencies'))) reasons.push(`${file}: 本番の依存の指定が変わった`);
      continue;
    }
    const name = key.split('node_modules/').at(-1);
    if ((b && b.dev !== true) || (h && h.dev !== true)) { reasons.push(`${file}: ${name} は本番の依存（サイトか APK に入る）`); continue; }
    if (b && h && b.version !== h.version && !safeBump(b.version, h.version)) reasons.push(`${file}: ${name} が ${b.version} → ${h.version}（メジャー）`);
  }
  return reasons;
}

// 対象外の理由（空なら条件1〜4を満たす）。files は { path: { base, head } }（JSON を解析したもの）。
export function evaluate({ pr, repo, commits, files }) {
  const reasons = [];
  if (pr.user?.login !== DEPENDABOT) reasons.push('Dependabot の PR ではない');
  if (pr.draft || pr.state !== 'open' || pr.base?.ref !== 'main' || pr.head?.repo?.full_name !== repo) reasons.push('main への通常の PR ではない');
  if (!commits.length || commits.some(c => c.author?.login !== DEPENDABOT)) reasons.push('Dependabot 以外のコミットがある');
  const allowed = new Set(NPM_DIRS.flatMap(d => [`${d}/package.json`, `${d}/package-lock.json`]));
  const changed = Object.keys(files);
  if (!changed.length) reasons.push('変更が無い');
  for (const file of changed) {
    if (!allowed.has(file)) { reasons.push(`${file} は npm の依存のファイルではない`); continue; }
    const { base, head } = files[file];
    if (!base || !head) { reasons.push(`${file} が増減した`); continue; }
    reasons.push(...(file.endsWith('package-lock.json') ? checkLockfile(file, base, head) : checkPackageJson(file, base, head)));
  }
  return reasons;
}

// PR の検査の状態。'success' | 'pending' | 'failure'。同じ workflow の再実行は新しい方を見る。
export function checksState(runs) {
  const latest = new Map();
  for (const r of runs) {
    if (r.event !== 'pull_request') continue;
    const prev = latest.get(r.path);
    if (!prev || r.run_number > prev.run_number || (r.run_number === prev.run_number && r.run_attempt > prev.run_attempt)) latest.set(r.path, r);
  }
  if (REQUIRED_WORKFLOWS.some(p => !latest.has(p))) return 'pending';
  const list = [...latest.values()];
  if (list.some(r => r.status === 'completed' && !['success', 'skipped', 'neutral'].includes(r.conclusion))) return 'failure';
  if (list.some(r => r.status !== 'completed')) return 'pending';
  return 'success';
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

// dryRun は判定と検査の状態を表示するだけで、コメント・マージをしない。
export async function run({ token, repo, dryRun = false, log = console.log }) {
  const api = client(token, repo);
  const pulls = (await api('GET', '{repo}/pulls?state=open&per_page=100')).filter(p => p.user?.login === DEPENDABOT);
  for (const pr of pulls.sort((a, b) => a.number - b.number)) {
    const sha = pr.head.sha;
    const compare = await api('GET', `{repo}/compare/${pr.base.ref}...${sha}`);
    const mergeBase = compare.merge_base_commit.sha;
    const prFiles = await api('GET', `{repo}/pulls/${pr.number}/files?per_page=100`);
    const commits = await api('GET', `{repo}/pulls/${pr.number}/commits?per_page=100`);
    const read = async (file, ref) => {
      try { return JSON.parse(await api('GET', `{repo}/contents/${file}?ref=${ref}`, null, 'application/vnd.github.raw')); } catch (e) { if (e.status === 404) return null; throw e; }
    };
    const files = {};
    for (const f of prFiles) {
      files[f.filename] = f.filename.endsWith('.json') ? { base: await read(f.filename, mergeBase), head: await read(f.filename, sha) } : {};
    }
    const reasons = prFiles.length >= 100 ? ['変更のファイルが多すぎる'] : evaluate({ pr, repo, commits, files });
    if (reasons.length) {
      log(`#${pr.number}: 対象外（${reasons.join(' / ')}）`);
      const comments = await api('GET', `{repo}/issues/${pr.number}/comments?per_page=100`);
      if (!dryRun && !comments.some(c => c.body?.includes(MARKER))) {
        await api('POST', `{repo}/issues/${pr.number}/comments`, { body: `${MARKER}\nこの PR は自動マージの対象外です（判断が要ります）。\n\n${reasons.map(r => `- ${r}`).join('\n')}\n\n自動マージの条件: \`.github/DEPENDENCIES.md\`「自動マージ」。` });
      }
      continue;
    }
    const runs = (await api('GET', `{repo}/actions/runs?head_sha=${sha}&per_page=100`)).workflow_runs;
    const state = checksState(runs);
    if (state !== 'success') { log(`#${pr.number}: 検査が${state === 'pending' ? '未完了' : '失敗'}のため待つ`); continue; }
    if (dryRun) { log(`#${pr.number}: マージできる（確認だけ）`); continue; }
    let merged;
    try {
      merged = await api('PUT', `{repo}/pulls/${pr.number}/merge`, { sha, merge_method: 'squash', commit_title: `${pr.title} (#${pr.number})` });
    } catch (error) {
      log(`#${pr.number}: マージできなかった（${error.message}）`);
      continue;
    }
    log(`#${pr.number}: マージした（${merged.sha}）`);
    await api('DELETE', `{repo}/git/refs/heads/${pr.head.ref}`).catch(e => log(`ブランチを消せなかった: ${e.message}`));
    // GITHUB_TOKEN のマージは push の workflow を起こさない。Pages は同じ SHA の MAGI Chat Gate の成功を待つので起動する。
    await api('POST', '{repo}/actions/workflows/magi-chat-validation.yml/dispatches', { ref: 'main', inputs: { sha: merged.sha } });
    return { merged: pr.number };
  }
  return { merged: null };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const token = process.env.GH_TOKEN, repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) throw new Error('GH_TOKEN と GITHUB_REPOSITORY が要る');
  await run({ token, repo, dryRun: process.argv.includes('--dry-run') });
}
