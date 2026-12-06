// 情報源ごとの集め方。どれも「取ってきたものを小さく整えて返す」だけで、区分は classify.js が決める。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fetchJSON, fetchText, github, githubAll } from './http.js';
import { compareVersions } from './versions.js';

const run = promisify(execFile);
const KEV_URL = 'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json';
const NODE_RELEASES = 'https://nodejs.org/dist/index.json';
const short = (s, n = 600) => String(s ?? '').slice(0, n);

// 頻度（分）。設計書 §3。
export const SCHEDULE = { umbrel: 30, dependabot: 30, prs: 30, depwatch: 60, kev: 60, advisories: 60, node: 60, osv: 60 };

export async function umbrel({ mcp }) {
  const apps = await mcp.call('list_apps');
  if (!Array.isArray(apps)) throw new Error('list_apps の応答が一覧でない');
  const osUpdate = await mcp.call('check_os_update');
  const store = {};
  for (const app of apps.filter(a => a.updateAvailable)) {
    const d = await mcp.call('get_app_store_details', { appId: app.id });
    store[app.id] = { version: String(d.version ?? ''), releaseNotes: short(d.releaseNotes, 4000) };
  }
  return {
    apps: apps.map(a => ({ id: String(a.id), name: String(a.name ?? a.id), version: String(a.version ?? ''), state: String(a.state ?? ''), updateAvailable: a.updateAvailable === true, updateCompatible: a.updateCompatible })),
    os: { available: osUpdate.available === true, version: String(osUpdate.version ?? ''), name: String(osUpdate.name ?? ''), releaseNotes: short(osUpdate.releaseNotes, 4000) },
    store,
  };
}

export async function dependabot({ settings, config, fetchImpl }) {
  if (!settings.githubToken) throw new Error('GitHub の鍵が未設定');
  const alerts = await githubAll(`repos/${config.repo}/dependabot/alerts?state=open&per_page=100`, { token: settings.githubToken, fetchImpl });
  return alerts.map(a => ({
    number: a.number,
    url: a.html_url,
    package: a.dependency?.package?.name ?? a.security_vulnerability?.package?.name ?? '',
    ecosystem: a.dependency?.package?.ecosystem ?? '',
    manifest: a.dependency?.manifest_path ?? '',
    scope: a.dependency?.scope ?? null,
    severity: a.security_advisory?.severity ?? a.security_vulnerability?.severity ?? 'unknown',
    ghsa: a.security_advisory?.ghsa_id ?? '',
    cve: a.security_advisory?.cve_id ?? null,
    summary: short(a.security_advisory?.summary, 300),
    patched: a.security_vulnerability?.first_patched_version?.identifier ?? null,
    createdAt: a.created_at,
  }));
}

export async function prs({ settings, config, fetchImpl }) {
  const token = settings.githubToken;
  const pulls = (await githubAll(`repos/${config.repo}/pulls?state=open&per_page=100`, { token, fetchImpl }))
    .filter(p => p.user?.login === 'dependabot[bot]').slice(0, 20);
  const out = [];
  for (const p of pulls) {
    const runs = await github(`repos/${config.repo}/commits/${p.head.sha}/check-runs?per_page=100`, { token, fetchImpl });
    const list = runs.check_runs ?? [];
    const failed = list.filter(r => r.status === 'completed' && !['success', 'skipped', 'neutral'].includes(r.conclusion)).length;
    const pending = list.filter(r => r.status !== 'completed').length;
    out.push({ number: p.number, title: short(p.title, 200), url: p.html_url, createdAt: p.created_at, checks: failed ? 'failure' : pending || !list.length ? 'pending' : 'success' });
  }
  return out;
}

export async function kev({ fetchImpl }) {
  const { body } = await fetchJSON(KEV_URL, { fetchImpl, timeout: 60000 });
  const cves = (body.vulnerabilities ?? []).map(v => v.cveID).filter(id => /^CVE-\d{4}-\d+$/.test(id));
  if (cves.length < 500) throw new Error('KEV の一覧が少なすぎる（取り込みの失敗とみなす）');
  return { cves, catalogVersion: String(body.catalogVersion ?? '') };
}

export async function node({ fetchImpl, currentVersion = process.version }) {
  const { body } = await fetchJSON(NODE_RELEASES, { fetchImpl });
  const major = currentVersion.replace(/^v/, '').split('.')[0];
  const newer = body
    .filter(r => /^v\d+\.\d+\.\d+$/.test(r.version) && r.version.slice(1).split('.')[0] === major && compareVersions(r.version, currentVersion) > 0)
    .map(r => ({ version: r.version, date: r.date, security: r.security === true }));
  return { current: currentVersion, newer };
}

// 上流のリポジトリの公開済みの勧告。対応表（アプリ → 上流）は Umbrel 側の設定にだけ持つ。
export async function advisories({ settings, fetchImpl }) {
  const out = {};
  for (const [appId, app] of Object.entries(settings.apps ?? {})) {
    if (!app.upstream) continue;
    const list = await githubAll(`repos/${app.upstream}/security-advisories?state=published&per_page=100`, { token: settings.githubToken, fetchImpl });
    out[appId] = list.map(a => ({
      ghsa: a.ghsa_id, cve: a.cve_id ?? null, severity: a.severity ?? 'unknown', summary: short(a.summary, 300), url: a.html_url, publishedAt: a.published_at,
      ranges: (a.vulnerabilities ?? []).map(v => ({ range: v.vulnerable_version_range ?? '', patched: v.patched_versions ?? '' })),
    }));
  }
  return out;
}

// 公開リポジトリから dependency-watch.mjs と照合に要るファイルだけを取り、別のプロセスで流す。
// Node の権限モデルで、そのプロセスが読み書きできる場所を作業用のディレクトリだけにする（/data の鍵を読ませない）。
export async function depwatch({ settings, config, fetchImpl, tmpRoot = os.tmpdir() }) {
  const commit = await github(`repos/${config.repo}/commits/${config.branch}`, { token: settings.githubToken, fetchImpl });
  const sha = commit.sha;
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('コミットの SHA が不正');
  const raw = p => fetchText(`https://raw.githubusercontent.com/${config.repo}/${sha}/${p}`, { fetchImpl });
  const script = await raw('.github/scripts/dependency-watch.mjs');
  const dirs = JSON.parse((/export const NPM_DIRS = (\[[^\]]*\])/.exec(script)?.[1] ?? '').replaceAll("'", '"'));
  const files = ['.node-version', 'assets/vendor/SOURCES.json', 'magi-app/www/vendor/SOURCES.json', '.github/scripts/search-reading-requirements.txt',
    ...dirs.flatMap(d => [`${d}/package.json`, `${d}/package-lock.json`])];
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'depwatch-'));
  try {
    const write = (p, text) => { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), text); };
    write('.github/scripts/dependency-watch.mjs', script);
    for (const f of files) write(f, await raw(f));
    const report = path.join(dir, 'report.json');
    try {
      await run(process.execPath, ['--permission', `--allow-fs-read=${dir}`, `--allow-fs-write=${dir}`, path.join(dir, '.github/scripts/dependency-watch.mjs')],
        { env: { PATH: process.env.PATH ?? '', DEPENDENCY_REPORT: report }, cwd: dir, timeout: 300000, maxBuffer: 10_000_000 });
    } catch (error) {
      if (!fs.existsSync(report)) throw new Error(`dependency-watch が結果を出さなかった: ${short(error.stderr || error.message, 300)}`);
    }
    const result = JSON.parse(fs.readFileSync(report, 'utf8'));
    return { sha, vulnerabilities: result.vulnerabilities ?? [], node: result.node ?? [], errors: result.errors ?? [], checked: result.checked ?? [] };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// dependency-watch が見つけた ID の詳細（別名の CVE と重さ）。一度取ったものは7日使い回す。
export async function osv({ state, fetchImpl, now = Date.now() }) {
  const cache = { ...(state.sources.osv?.data ?? {}) };
  const ids = new Set((state.sources.depwatch?.data?.vulnerabilities ?? []).flatMap(v => v.ids));
  const out = {};
  for (const id of ids) {
    if (!/^[\w.-]+$/.test(id)) continue;
    const hit = cache[id];
    if (hit && now - hit.at < 7 * 86400_000) { out[id] = hit; continue; }
    const { body } = await fetchJSON(`https://api.osv.dev/v1/vulns/${id}`, { fetchImpl });
    out[id] = { at: now, aliases: (body.aliases ?? []).filter(a => typeof a === 'string'), severity: String(body.database_specific?.severity ?? '').toUpperCase() || null, summary: short(body.summary, 300) };
  }
  return out;
}
