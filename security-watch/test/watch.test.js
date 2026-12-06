import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classify, pushSummary } from '../src/classify.js';
import { createWatcher } from '../src/watcher.js';
import { createStore } from '../src/store.js';
import { createServer } from '../src/server.js';
import { depwatch } from '../src/sources.js';

const T = 1_800_000_000_000;
const ok = data => ({ ok: true, at: T, data });
const settings = { apps: { cloudflared: { exposed: true, upstream: 'cloudflare/cloudflared' }, ollama: { upstream: 'ollama/ollama' } } };

function baseState(over = {}) {
  return {
    sources: {
      umbrel: ok({
        apps: [
          { id: 'cloudflared', name: 'Cloudflare Tunnel', version: '2026.11.2', updateAvailable: true },
          { id: 'ollama', name: 'Ollama', version: '0.40.19', updateAvailable: true },
          { id: 'bitcoin', name: 'Bitcoin Node', version: '1.5.0-patch.2', updateAvailable: false },
        ],
        os: { available: true, version: '2.0.2', name: 'umbrelOS 2.0.2', releaseNotes: 'Fixes CVE-2026-1111 in the kernel.' },
        store: { cloudflared: { version: '2026.12.0', releaseNotes: 'Security fix for the tunnel' }, ollama: { version: '0.41.0', releaseNotes: 'New models' } },
      }),
      kev: ok({ cves: ['CVE-2026-2222'] }),
      ...over,
    },
  };
}

const byKey = items => Object.fromEntries(items.map(i => [i.key, i]));

test('Umbrel: OS のセキュリティ更新と外部に開いたアプリのセキュリティ更新は緊急', () => {
  const items = byKey(classify(baseState(), settings, T));
  assert.equal(items['umbrel-os:2.0.2'].level, 'urgent');
  assert.equal(items['umbrel-app:cloudflared:2026.12.0'].level, 'urgent');
  assert.equal(items['umbrel-app:ollama:0.41.0'].level, 'low');
  assert.ok(!Object.keys(items).some(k => k.includes('bitcoin')));
});

test('上流の勧告: 版の範囲・KEV・読めない範囲', () => {
  const advisories = ok({
    ollama: [
      { ghsa: 'GHSA-hit', cve: 'CVE-2026-0001', severity: 'high', ranges: [{ range: '< 0.41.0', patched: '0.41.0' }], url: 'https://github.com/advisories/GHSA-hit' },
      { ghsa: 'GHSA-old', cve: null, severity: 'critical', ranges: [{ range: '< 0.30.0', patched: '0.30.0' }] },
      { ghsa: 'GHSA-odd', cve: null, severity: 'low', ranges: [{ range: 'all', patched: '' }] },
      // 系列ごとの範囲が食い違う（実例: Portainer の GHSA-jmr9-98g4-2phv）。
      { ghsa: 'GHSA-line', cve: null, severity: 'high', ranges: [{ range: '>= 0.40.0, < 0.40.10', patched: '0.40.10' }, { range: '>= 0.39.0', patched: '' }] },
      // 下限の無い範囲で直った後に、別の範囲で再発したものは当たりのまま。
      { ghsa: 'GHSA-regress', cve: null, severity: 'high', ranges: [{ range: '< 0.30.0', patched: '0.30.0' }, { range: '>= 0.40.0', patched: '' }] },
    ],
    cloudflared: [{ ghsa: 'GHSA-kev', cve: 'CVE-2026-2222', severity: 'medium', ranges: [{ range: '<= 2026.11.2', patched: '2026.12.0' }] }],
  });
  const items = byKey(classify(baseState({ advisories }), settings, T));
  assert.equal(items['umbrel-adv:ollama:GHSA-hit'].level, 'high');
  assert.ok(!items['umbrel-adv:ollama:GHSA-old'], '当たらない版の勧告は出さない');
  assert.equal(items['umbrel-adv:ollama:GHSA-odd'].level, 'medium');
  assert.equal(items['umbrel-adv:ollama:GHSA-line'].level, 'medium');
  assert.equal(items['umbrel-adv:ollama:GHSA-regress'].level, 'high');
  assert.equal(items['umbrel-adv:cloudflared:GHSA-kev'].level, 'urgent');
});

test('tk.st: 本番の依存の high は高、開発用は中、KEV は緊急、Dependabot と重複する OSV は出さない', () => {
  const dependabot = ok([
    { number: 1, package: 'react-dom', manifest: 'game/reverse-recaptcha/package-lock.json', scope: 'runtime', severity: 'high', ghsa: 'GHSA-a', cve: null, url: 'https://github.com/x/1' },
    { number: 2, package: 'tar', manifest: 'magi-app/package-lock.json', scope: 'development', severity: 'critical', ghsa: 'GHSA-b', cve: null, url: 'https://github.com/x/2' },
    { number: 3, package: 'undici', manifest: 'workers/package-lock.json', scope: 'runtime', severity: 'high', ghsa: 'GHSA-c', cve: 'CVE-2026-2222', url: 'https://github.com/x/3' },
  ]);
  const depwatchData = ok({
    vulnerabilities: [
      { ecosystem: 'npm', name: 'tar', version: '6.0.0', ids: ['GHSA-b'], sources: ['magi-app/package-lock.json'], runtime: false },
      { ecosystem: 'npm', name: 'pdfjs-dist', version: '6.4.299', ids: ['GHSA-p'], sources: ['assets/vendor/SOURCES.json'], runtime: true },
      { ecosystem: 'PyPI', name: 'SudachiPy', version: '0.7.0', ids: ['PYSEC-1'], sources: ['.github/scripts/search-reading-requirements.txt'], runtime: false },
    ],
    node: ['Node.js 24 のサポート終了まで90日以内（2027-04-30）。[移行先を確認](https://nodejs.org)'],
  });
  const osv = ok({ 'GHSA-p': { aliases: ['CVE-2026-9'], severity: 'HIGH' }, 'PYSEC-1': { aliases: [], severity: 'CRITICAL' } });
  const prs = ok([{ number: 9, title: 'update: bump react-dom', url: 'https://github.com/x/pull/9', checks: 'success' }]);
  const items = byKey(classify({ sources: { dependabot, depwatch: depwatchData, osv, prs, kev: ok({ cves: ['CVE-2026-2222'] }) } }, {}, T));
  assert.equal(items['dependabot:1'].level, 'high');
  assert.match(items['dependabot:1'].recommendation, /PR #9/);
  assert.equal(items['dependabot:2'].level, 'medium');
  assert.equal(items['dependabot:3'].level, 'urgent');
  assert.ok(!Object.keys(items).some(k => k.startsWith('osv:npm:tar')), 'Dependabot と重複');
  assert.equal(items['osv:npm:pdfjs-dist@6.4.299:GHSA-p'].level, 'high');
  assert.equal(items['osv:PyPI:SudachiPy@0.7.0:PYSEC-1'].level, 'medium');
  assert.equal(items['pr:9'].level, 'low');
  assert.doesNotMatch(Object.values(items).find(i => i.kind === 'Node.js').what, /\]\(/);
});

test('情報源の失敗は6時間で高に上がり、通知の文面に名前や版を書かない', () => {
  const failing = { ok: false, at: T, failingSince: T - 7 * 3600_000, error: 'HTTP 401' };
  const items = classify({ sources: { umbrel: failing } }, {}, T);
  assert.equal(items[0].level, 'high');
  const short = classify({ sources: { umbrel: { ...failing, failingSince: T - 3600_000 } } }, {}, T);
  assert.equal(short[0].level, 'medium');
  const summary = pushSummary(classify(baseState(), settings, T));
  assert.equal(summary.title, '緊急 2件');
  assert.doesNotMatch(JSON.stringify(summary), /2026|Cloudflare|cloudflared|2\.0\.2/);
});

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-test-'));
  return { store: createStore(dir), dir };
}

test('1周: 失敗した情報源は前の分を残し、同じ件で2回通知しない。届かなければ次の周で送る', async () => {
  const { store } = tmpStore();
  store.saveVapid({ publicKey: 'x', privateJwk: {} });
  store.saveSubs([{ endpoint: 'https://fcm.googleapis.com/a', keys: {} }]);
  store.saveSettings(settings);
  let t = T, fail = false, deliver = false;
  const sent = [];
  const data = baseState().sources;
  const sourceImpl = Object.fromEntries(['umbrel', 'dependabot', 'prs', 'kev', 'node', 'advisories', 'depwatch', 'osv'].map(n => [n, async () => {
    if (n === 'umbrel' && fail) throw new Error('down');
    return data[n]?.data ?? (n === 'dependabot' || n === 'prs' ? [] : {});
  }]));
  const watcher = createWatcher({ store, config: { pushSubject: 'mailto:x' }, now: () => t, sourceImpl, log: { warn() {} },
    sendImpl: async (sub, payload) => { sent.push(payload); if (!deliver) throw new Error('offline'); return { ok: true }; } });
  await watcher.run();
  assert.equal(sent.length, 1);
  assert.deepEqual(store.loadState().notified, {}, '届かなかったので記録しない');
  deliver = true;
  t += 31 * 60_000;
  await watcher.run();
  assert.equal(sent.length, 2);
  t += 31 * 60_000;
  fail = true;
  const state = await watcher.run();
  assert.equal(sent.length, 2, '同じ件は送らない');
  assert.equal(state.sources.umbrel.ok, false);
  assert.ok(state.sources.umbrel.data.apps.length, '前に取れた分を残す');
  assert.ok(state.items.some(i => i.key === 'umbrel-os:2.0.2'));
});

test('画面と API: JWT が無ければ拒否、health の token は health だけ、POST は Origin を確かめる', async () => {
  const { store } = tmpStore();
  store.saveState({ ...store.loadState(), lastCollectedAt: T, sources: { umbrel: { ok: false, at: T, error: 'x' } }, items: [{ key: 'secret-app' }] });
  const verify = async token => {
    if (token === 'user') return { kind: 'user', email: 'vuln@tk.st' };
    if (token === 'health') return { kind: 'health', token: 'cid' };
    throw new Error('no');
  };
  const server = createServer({ store, config: { publicOrigin: 'https://vuln.tk.st' }, verify, watcher: { run: async () => {}, broadcast: async () => true }, log: { warn() {} } });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (p, token) => fetch(base + p, { headers: token ? { 'Cf-Access-Jwt-Assertion': token } : {} });
  try {
    assert.equal((await get('/api/state')).status, 403);
    assert.equal((await get('/')).status, 403);
    const h = await get('/api/health', 'health');
    assert.equal(h.status, 200);
    const body = await h.json();
    assert.deepEqual(body, { lastCollectedAt: new Date(T).toISOString(), failedSources: 1 });
    assert.equal((await get('/api/state', 'health')).status, 403);
    assert.equal((await get('/', 'health')).status, 403);
    const s = await get('/api/state', 'user');
    assert.equal(s.status, 200);
    assert.match(s.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.equal((await get('/', 'user')).status, 200);
    const post = (origin, body = {}) => fetch(base + '/api/settings', { method: 'POST', headers: { 'Cf-Access-Jwt-Assertion': 'user', 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) }, body: JSON.stringify(body) });
    assert.equal((await post('https://evil.example')).status, 403);
    assert.equal((await post(null)).status, 403);
    const saved = await post('https://vuln.tk.st', { githubToken: 'ghp_secret' });
    assert.equal(saved.status, 200);
    assert.doesNotMatch(await saved.text(), /ghp_secret/, '鍵を返さない');
    assert.equal(store.loadSettings().githubToken, 'ghp_secret');
  } finally {
    server.close();
  }
});

test('dependency-watch: 権限を絞った別プロセスで流し、/data を読ませない', async () => {
  const repo = path.resolve(import.meta.dirname, '../..');
  const files = new Map();
  const fetchImpl = async url => {
    if (url.startsWith('https://api.github.com/')) return { ok: true, headers: new Headers(), json: async () => ({ sha: 'a'.repeat(40) }) };
    const p = url.replace(/^https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/[0-9a-f]{40}\//, '');
    files.set(p, true);
    let text = fs.readFileSync(path.join(repo, p), 'utf8');
    // 本物の通信をしないよう、照合の通信先を閉じたポートに向けた版を流す。権限で落ちないことと、通信の失敗を errors に出すことだけを見る。
    if (p.endsWith('dependency-watch.mjs')) text = text.replace(/https:\/\/(nodejs\.org|raw\.githubusercontent\.com|api\.osv\.dev)/g, 'http://127.0.0.1:9');
    return { ok: true, text: async () => text };
  };
  const result = await depwatch({ settings: {}, config: { repo: 'tk33r1/st', branch: 'main' }, fetchImpl });
  assert.ok(files.has('workers/package-lock.json'));
  assert.equal(result.sha, 'a'.repeat(40));
  assert.equal(result.errors.length, 2, result.errors.join('\n'));
  assert.doesNotMatch(result.errors.join('\n'), /ERR_ACCESS_DENIED|permission/i);
});
