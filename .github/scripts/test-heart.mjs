// 下の帯のハートに出す本物の心拍数の試験。Worker（workers/heart）と、トップページの表示（index.html）を確かめる。
//   node --test .github/scripts/test-heart.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const read = path => fs.readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
const code = read('workers/heart/src/index.js');
const load = () => import('data:text/javascript,' + encodeURIComponent(code + `\n// ${Math.random()}`)); // トークンの控えを試験ごとに空にする
const NOW = Date.parse('2026-12-26T04:00:00Z');
const point = (minutes, bpm) => ({ heartRate: { sampleTime: { physicalTime: new Date(NOW - minutes * 60000).toISOString() }, beatsPerMinute: bpm } });
const env = { HEART_ENABLED: 'true', HEART_MAX_AGE_MINUTES: '60', HEALTH_CLIENT_ID: 'id', HEALTH_CLIENT_SECRET: 'secret', HEALTH_REFRESH_TOKEN: 'refresh' };

function google(t, answers) {
  const calls = [], real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const answer = String(url).includes('oauth2') ? answers.token?.shift() ?? { access_token: 'a' + calls.length, expires_in: 3599 } : answers.data.shift();
    if (answer instanceof Error) throw answer;
    return Response.json(answer.status ? {} : answer, { status: answer.status || 200 });
  };
  t.after(() => { globalThis.fetch = real; });
  return calls;
}
function edge(t) {
  const kept = new Map(), waits = [], logs = [], error = console.error;
  globalThis.caches = { default: { match: async key => kept.get(key)?.clone(), put: async (key, res) => { kept.set(key, res); } } };
  console.error = (...args) => logs.push(args.join(' '));
  t.after(() => { delete globalThis.caches; console.error = error; });
  return { logs, kept, ctx: { waitUntil: p => waits.push(p) }, settle: () => Promise.all(waits) };
}
const get = (path = '/heart/api/latest', init) => new Request('https://tk.st' + path, init);

test('いちばん新しい値を選び、古い値・範囲の外・先の時刻は使わない', async () => {
  const { newest } = await load(), hour = 3600000;
  assert.equal(newest([point(20, '70'), point(3, '82'), point(9, '75')], NOW, hour), 82);
  assert.equal(newest([point(61, '70')], NOW, hour), null);
  assert.equal(newest([point(-30, '70'), point(5, '0'), point(5, '301'), point(5, 'x'), {}, null], NOW, hour), null);
  assert.equal(newest(undefined, NOW, hour), null);
});

test('公式の仕様の形で、時計の心拍数だけを聞く。トークンは使い回す', async t => {
  const { latest } = await load(), calls = google(t, { data: [{ dataPoints: [point(2, '72')] }, { dataPoints: [] }] });
  assert.equal(await latest(env, NOW), 72);
  assert.equal(await latest(env, NOW), null);
  assert.equal(calls.filter(c => c.url.includes('oauth2')).length, 1);
  assert.equal(calls[0].init.body.get('grant_type'), 'refresh_token');
  const url = new URL(calls[1].url);
  assert.equal(url.origin + url.pathname, 'https://health.googleapis.com/v4/users/me/dataTypes/heart-rate/dataPoints');
  assert.equal(url.searchParams.get('filter'), 'heart_rate.sample_time.physical_time >= "2026-12-26T03:00:00.000Z"');
  assert.equal(url.searchParams.get('dataSourceFamily'), 'users/me/dataSourceFamilies/google-wearables');
  assert.match(calls[1].init.headers.Authorization, /^Bearer a/);
});

test('トークンが切れていたら、取り直して1回だけやり直す', async t => {
  const { latest } = await load();
  let calls = google(t, { data: [{ status: 401 }, { dataPoints: [point(1, '64')] }] });
  assert.equal(await latest(env, NOW), 64);
  assert.equal(calls.length, 4);
  calls = google(t, { data: [{ status: 401 }, { status: 401 }] });
  await assert.rejects(latest(env, NOW), /health 401/);
});

test('返すのは数字1つだけで、1分は控えを返す', async t => {
  const { default: worker } = await load(), { ctx, settle } = edge(t);
  const at = Date.now(), fresh = { heartRate: { sampleTime: { physicalTime: new Date(at - 60000).toISOString() }, beatsPerMinute: '91' } };
  const calls = google(t, { data: [{ dataPoints: [fresh] }] });
  const res = await worker.fetch(get('/heart/api/latest?x=1'), env, ctx);
  assert.deepEqual(await res.json(), { bpm: 91 });
  assert.equal(res.headers.get('Cache-Control'), 'public, max-age=60');
  await settle();
  assert.deepEqual(await (await worker.fetch(get('/heart/api/latest?x=2'), env, ctx)).json(), { bpm: 91 });
  assert.equal(calls.length, 2);
});

test('取れないときは null。鍵が無い・止めたときは Google に聞かず、記録に鍵も心拍数も残さない', async t => {
  for (const [name, settings, data, asked, status = 200] of [
    ['鍵が無い', { ...env, HEALTH_REFRESH_TOKEN: '' }, [], 0], ['止めた', { ...env, HEART_ENABLED: 'false' }, [], 0], ['新しい値が無い', env, [{}], 2],
    ['Google の障害', env, [{ status: 503 }], 2, 503], ['通信の失敗', env, [new Error('network')], 2, 503],
  ]) {
    const { default: worker } = await load(), { ctx, logs } = edge(t), calls = google(t, { data });
    const res = await worker.fetch(get(), settings, ctx);
    assert.equal(res.status, status, name);
    assert.equal(res.headers.get('Cache-Control'), `public, max-age=${status === 200 ? 60 : 15}`, name);
    assert.deepEqual(await res.json(), { bpm: null }, name);
    assert.equal(calls.length, asked, name);
    assert.doesNotMatch(logs.join('\n'), /refresh|secret|Bearer/, name);
  }
  const { default: worker } = await load(), { ctx, logs } = edge(t);
  google(t, { token: [{ status: 400 }], data: [] });
  assert.deepEqual(await (await worker.fetch(get(), env, ctx)).json(), { bpm: null });
  assert.match(logs[0], /token 400/);
});

test('ほかの道と、読む以外は断る', async t => {
  const { default: worker } = await load(), { ctx } = edge(t);
  assert.equal((await worker.fetch(get('/heart/api/history'), env, ctx)).status, 404);
  assert.equal((await worker.fetch(get(undefined, { method: 'POST' }), env, ctx)).status, 405);
});

// --- 画面。index.html の心拍の区画を、最小の DOM で動かす
function page({ host = 'tk.st', answers = [] } = {}) {
  const html = read('index.html');
  const from = html.indexOf('    let liveBpm = 0;'), to = html.indexOf('    const bpmTapHTML = ', from);
  assert.ok(from > 0 && to > from, 'index.html に心拍の区画がある');
  const own = {}, classes = new Set(['is-off']), body = new Set(), on = {}, asked = [];
  const root = { dataset: {}, style: {
    setProperty: (k, v) => { own[k] = v; }, removeProperty: k => { delete own[k]; }, getPropertyValue: k => own[k] || '' } };
  const clock = { now: 1e12 };
  const context = vm.createContext({
    DOM: { statusBpm: { classList: { toggle: (k, v) => v ? classes.add(k) : classes.delete(k) }, firstElementChild: { textContent: '♥' }, lastElementChild: { textContent: '-' } } },
    document: { documentElement: root, hidden: false, body: { classList: { contains: k => body.has(k) } }, querySelectorAll: () => [],
      addEventListener: (k, f) => { on[k] = f; } },
    location: { protocol: 'https:', hostname: host }, Date: { now: () => clock.now }, AbortSignal, meditationTeardown: null,
    bpmMark: () => '♥', setTimeout: (f, ms) => { on.tick = f; on.wait = ms; }, clearTimeout: () => { on.tick = null; },
    getBpm: () => Number(own['--bpm'] || { calm: 48, floor: 128 }[root.dataset.pulse] || own['--bpm-normal'] || 64),
    fetch: async url => { asked.push(url); const a = answers.shift(); if (a instanceof Error) throw a; return Response.json({ bpm: a }); },
  });
  vm.runInContext(html.slice(from, to) + '\nObject.assign(globalThis, { setBpm, resetBpm, syncPulse });', context);
  const settle = () => new Promise(r => setTimeout(r, 5));
  return { context, body, on, asked, own, clock, settle, tick: async () => { clock.now += on.wait; on.tick(); await settle(); },
    shown: () => [`${context.DOM.statusBpm.firstElementChild.textContent} ${context.DOM.statusBpm.lastElementChild.textContent}`, classes.has('is-off')] };
}

test('画面: 取れた数字をそのまま出し、取れなくなったらグレーのハートと「-」に戻る', async () => {
  const off = new Error('offline'), p = page({ answers: [72, 131, null, 80, off, 81, off, off, 82, off] });
  await p.settle();
  assert.deepEqual(p.shown(), ['♥ 72', false]);
  await p.tick(); assert.deepEqual(p.shown(), ['♥ 131', false]);
  await p.tick(); assert.deepEqual(p.shown(), ['♥ -', true]);
  assert.equal(p.own['--bpm-normal'], undefined);
  await p.tick(); assert.deepEqual(p.shown(), ['♥ 80', false]);
  // 通信の失敗は、一度だけ20秒後に読み直す。続けて失敗したら「-」にする
  await p.tick(); assert.deepEqual(p.shown(), ['♥ 80', false]); assert.equal(p.on.wait, 20000);
  await p.tick(); assert.deepEqual(p.shown(), ['♥ 81', false]); assert.equal(p.on.wait, 300000);
  await p.tick(); await p.tick(); assert.deepEqual(p.shown(), ['♥ -', true]); assert.equal(p.on.wait, 300000);
  await p.tick(); assert.deepEqual(p.shown(), ['♥ 82', false]);
  // 長く読めていなかった後の失敗では、古い数字を残さない
  p.clock.now += 8 * 3600000; p.on.visibilitychange(); await p.settle();
  assert.deepEqual(p.shown(), ['♥ -', true]); assert.equal(p.on.wait, 20000);
});

test('画面: bpm で決めた値と演出が優先で、終わったら本物の心拍に戻る', async () => {
  const p = page({ answers: [72, 90, null] }), { setBpm, resetBpm, syncPulse } = p.context;
  await p.settle();
  syncPulse(true); assert.deepEqual(p.shown(), ['♥ 48', false]);
  await p.tick(); assert.deepEqual(p.shown(), ['♥ 48', false]);
  syncPulse(false); assert.deepEqual(p.shown(), ['♥ 90', false]);
  setBpm(100); await p.tick(); assert.deepEqual(p.shown(), ['♥ 100', false]);
  resetBpm(); assert.deepEqual(p.shown(), ['♥ -', true]);
  p.body.add('choreomania-active'); syncPulse(); assert.deepEqual(p.shown(), ['♥ 128', false]);
  p.body.clear(); syncPulse(); assert.deepEqual(p.shown(), ['♥ -', true]);
});

test('画面: tk.st 以外（インスクリプション版など）では通信しない。隠れている間も聞かない', async () => {
  const away = page({ host: 'ordinals.com' });
  await away.settle();
  assert.equal(away.asked.length, 0);
  assert.equal(away.on.tick, undefined);
  const p = page({ answers: [72, 75] });
  await p.settle();
  p.context.document.hidden = true; await p.tick(); assert.equal(p.asked.length, 1);
  p.context.document.hidden = false; p.on.visibilitychange(); await p.settle();
  assert.deepEqual(p.shown(), ['♥ 75', false]);
  p.on.visibilitychange(); await p.settle(); assert.equal(p.asked.length, 2);
});

test('最初の HTML は、取れないときの表示になっている', () => {
  assert.match(read('index.html'), /<span id="status-bpm" class="is-off"[^>]*><span>♥<\/span> <span>-<\/span><\/span>/);
});
