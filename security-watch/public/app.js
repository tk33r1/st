// 見るだけの画面（段階2）。外から取ってきた文章は textContent でだけ描く。
const LABEL = { urgent: '緊急', high: '高', medium: '中', low: '低' };
const SOURCE = { umbrel: 'Umbrel の MCP', dependabot: 'Dependabot の警告', prs: '更新の PR', depwatch: 'dependency-watch', kev: 'CISA KEV', advisories: '上流の勧告', node: 'Node.js の公式一覧', osv: 'OSV の詳細' };
const $ = sel => document.querySelector(sel);
const fmt = t => (t ? new Date(t).toLocaleString('ja-JP') : '—');

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v; else if (k === 'text') node.textContent = v; else node.setAttribute(k, v);
  }
  for (const c of children) if (c) node.append(c);
  return node;
}

const safeUrl = u => { try { const x = new URL(u); return x.protocol === 'https:' ? x.href : null; } catch { return null; } };

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function renderItem(i) {
  const box = el('article', { class: `item ${i.level}` });
  box.append(el('h3', {}, el('span', { class: `badge ${i.level}`, text: LABEL[i.level] }), document.createTextNode(i.title)));
  box.append(el('p', { class: 'muted', text: `${i.kind}・${fmt(i.firstSeen)} から` }));
  box.append(el('p', { text: i.what }));
  if (i.evidence?.length) box.append(el('ul', {}, ...i.evidence.map(e => el('li', { text: e }))));
  if (i.recommendation) box.append(el('p', { text: `推奨: ${i.recommendation}` }));
  const links = (i.links || []).map(l => [l, safeUrl(l.url)]).filter(([, u]) => u);
  if (links.length) box.append(el('p', {}, ...links.flatMap(([l, u], n) => [n ? document.createTextNode('・') : null, el('a', { href: u, target: '_blank', rel: 'noopener noreferrer', text: l.label })])));
  const extra = i.summary || i.notes;
  if (extra) box.append(el('details', {}, el('summary', { text: '原文（外部の文章）' }), el('pre', { text: extra })));
  return box;
}

function render(state) {
  const counts = Object.keys(LABEL).map(l => [l, state.items.filter(i => i.level === l).length]);
  $('#status').textContent = `最後に集めた時刻: ${fmt(state.lastCollectedAt)}・取れなかった情報源: ${state.failedSources}・${counts.map(([l, n]) => `${LABEL[l]} ${n}`).join(' / ')}`;
  const items = $('#items');
  items.replaceChildren();
  for (const [level] of counts) {
    const list = state.items.filter(i => i.level === level);
    if (!list.length) continue;
    const box = level === 'low' ? el('details', {}, el('summary', { text: `低 ${list.length}件（通知しない）` })) : el('div');
    if (level !== 'low') box.append(el('h2', { text: `${LABEL[level]} ${list.length}件` }));
    box.append(...list.map(renderItem));
    items.append(box);
  }
  if (!state.items.length) items.append(el('p', { text: '対応が要るものは無い。' }));
  $('#sources').replaceChildren(...Object.entries(state.sources).map(([k, s]) =>
    el('li', { class: s.ok ? '' : 'ng', text: `${s.ok ? '✓' : '✗'} ${SOURCE[k] || k}: ${fmt(s.at)}${s.ok ? '' : `（${s.error}）`}` })));
  $('#push-status').textContent = `登録している端末: ${state.subscriptions}台`;
}

async function load() {
  try { render(await api('/api/state')); } catch (error) { $('#status').textContent = `読めなかった: ${error.message}`; }
}

async function pushSubscribe() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) throw new Error('このブラウザは通知に対応していない');
  if (await Notification.requestPermission() !== 'granted') throw new Error('通知が許可されなかった');
  const reg = await navigator.serviceWorker.register('/sw.js');
  await navigator.serviceWorker.ready;
  const { publicKey } = await api('/api/push/key');
  const key = Uint8Array.from(atob(publicKey.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
  const sub = (await reg.pushManager.getSubscription()) || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await api('/api/push/subscribe', sub.toJSON());
}

async function pushUnsubscribe() {
  const reg = await navigator.serviceWorker.getRegistration('/');
  const sub = reg && await reg.pushManager.getSubscription();
  if (sub) { await api('/api/push/unsubscribe', { endpoint: sub.endpoint }); await sub.unsubscribe(); }
}

function button(sel, fn) {
  $(sel).addEventListener('click', async () => {
    try { await fn(); $('#push-status').textContent = 'できた'; } catch (error) { $('#push-status').textContent = `できなかった: ${error.message}`; }
    setTimeout(load, 1500);
  });
}

async function loadSettings() {
  const s = await api('/api/settings');
  for (const span of document.querySelectorAll('[data-set]')) span.textContent = s[span.dataset.set] ? '（設定済み）' : '（未設定）';
  $('#settings').apps.value = JSON.stringify(s.apps || {}, null, 2);
}

$('#settings').addEventListener('submit', async event => {
  event.preventDefault();
  const f = event.target;
  try {
    await api('/api/settings', { umbrelToken: f.umbrelToken.value, githubToken: f.githubToken.value, umbrelCa: f.umbrelCa.value, apps: f.apps.value });
    f.umbrelToken.value = f.githubToken.value = f.umbrelCa.value = '';
    $('#settings-result').textContent = '保存した';
    await loadSettings();
  } catch (error) { $('#settings-result').textContent = `保存できなかった: ${error.message}`; }
});

button('#push-on', pushSubscribe);
button('#push-off', pushUnsubscribe);
button('#push-test', () => api('/api/push/test', {}));
button('#collect', () => api('/api/collect', {}));
load();
loadSettings().catch(() => {});
setInterval(load, 60_000);
