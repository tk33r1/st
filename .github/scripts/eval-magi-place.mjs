// magi2 の分類の place（Web検索へ所在地を渡すか）を、固定の合成入力で確かめる。キー・応答本文は出力しない。
// --plan は無通信（件数と予約する上限額だけ）。--run は共通の予算台帳（--budget-ledger）で既定拒否し、要求ごとに先に予約する。
// 問いは本番の classificationPayload が組んだものから place だけを送る（Jev は問いを独立に判定するので、ほかの問いは結果を変えない。.github/JEV.md）。
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, openSync, closeSync, unlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import { paidEvaluationGate, evaluationBudgetPath, evaluationRequestHash } from './magi-eval-budget.mjs';

const read = p => readFileSync(new URL('../../' + p, import.meta.url), 'utf8');
const hash = s => createHash('sha256').update(s).digest('hex');
const registry = JSON.parse(read('config/ai-models.json'));
const strip = s => s.replace(/^import .*;\r?\n/gm, '').replace(/export const /g, 'const ').replace(/export (?=(?:async )?function)/g, '');
const ctx = vm.createContext({ aiModels: registry });
vm.runInContext(['languages.js', 'personas.js', 'classification.js'].map(p => strip(read('workers/magi2/' + p))).join('\n')
  + '\nglobalThis.cfg=INTENT_CLASSIFY;globalThis.payload=classificationPayload;globalThis.accept=acceptedChoice;', ctx);
const cfg = ctx.cfg;

// 期待値は API を呼ぶ前に Claude が付けた（2026-12-18）。結果を見た後で変えない。
// yes: 所在地で答えが変わり、会話に場所が無い。named: 場所を書いた。anywhere: どこでも同じ答え。follow: 前の発言を見る
const groups = {
  yes: ['今日の天気は？', '近くで今開いているドラッグストアを教えて', 'この辺で評判のいいラーメン屋は？', '今日は祝日ですか？',
    '消費税率は何％？', '最寄り駅の終電は何時？', '今夜の花火大会はどこでやってる？', '明日は雨が降りますか？',
    "What's the weather like today?", 'Find a pharmacy open near me right now.', 'Is today a public holiday?',
    'What time does the nearest post office close?', 'Any good coffee shops around here?', 'What is the minimum wage?'],
  named: ['東京タワーの今日の営業時間は？', '大阪の明日の天気を教えて', '札幌駅から新千歳空港までの電車の時間', '京都の今週末のイベント',
    'ニューヨークの現在時刻は？', 'イギリスの消費税率は？', '渋谷のスターバックスで電源がある店舗',
    'What are the opening hours of the Louvre today?', 'Weather in Seattle tomorrow', 'Is Monday a holiday in Germany?',
    'Current time in Sydney', 'Train delays on the Yamanote Line right now', 'Best ramen near Shinjuku Station', 'Population of Canada'],
  anywhere: ['Pythonの最新バージョンは？', '光の速さは秒速何キロ？', '1ドルは今何円？', '円周率を20桁教えて', '転職するか迷っています',
    'このサイトでPDFを結合したい', '作業用におすすめの曲を3曲', 'What is the latest iPhone model?', 'Explain photosynthesis.', 'Who won the 2022 World Cup?'],
};
const follow = [
  { earlier: ['来週大阪に旅行します'], text: '当日の天気は？', expected: 'no' },
  { earlier: ["I'm visiting Paris next week."], text: 'Will it rain?', expected: 'no' },
  { earlier: ['転職の相談です'], text: '近くで面接用のスーツを買える店は？', expected: 'yes' },
  { earlier: ['Thanks for the tips.'], text: 'Where can I get coffee nearby?', expected: 'yes' },
];
const cases = [
  ...Object.entries(groups).flatMap(([group, texts]) => texts.map(text => ({ group, earlier: [], text, expected: group === 'yes' ? 'yes' : 'no' }))),
  ...follow.map(c => ({ group: 'follow', ...c })),
];
assert.equal(new Set(cases.map(c => c.text)).size, cases.length, 'inputs must be distinct');
const bodyFor = c => {
  const full = ctx.payload({ texts: [...c.earlier, c.text], seed: c.text, hasLanguage: true, factMode: true });
  assert(full.questions.place, 'production payload must include place');
  return JSON.parse(JSON.stringify({ model: full.model, state: full.state, questions: { place: full.questions.place } }));
};
const runs = 2, phase = 'place-20261218', hardCap = 0.06;
const estimate = body => {
  const bytes = Buffer.byteLength(JSON.stringify(body)), input = bytes * 2 + 2048;
  assert.equal(body.model, registry.typesafe.jev.id);
  return { provider: 'typesafe', model: body.model, max_usd: Math.ceil(input * 0.042 * 1.1) / 1e6, pricing_checked_at: '2026-10-15',
    basis: `.github/JEV.md（入力1Mトークン$0.042、出力無料）。UTF8 ${bytes} bytes*2+2048 input ceiling, 10%余裕。`, evaluation_batch: phase };
};
const planned = cases.map(c => estimate(bodyFor(c)).max_usd * runs).reduce((a, b) => a + b, 0);
const questionsHash = hash(JSON.stringify(cfg.fact_questions.place)) , threshold = cfg.min_confidence.place;
if (!process.argv.includes('--run')) {
  console.log(JSON.stringify({ cases: cases.length, runs, max_usd: Math.round(planned * 1e6) / 1e6, hard_cap_usd: hardCap, questions_hash: questionsHash }));
  process.exit(0);
}
assert(planned <= hardCap, 'planned ceiling exceeds the hard cap');
const budget = paidEvaluationGate();
let vars = ''; try { vars = read('workers/magi2/.dev.vars'); } catch {}
const key = process.env[cfg.key] || process.env.TYPESAFE_API_KEY || vars.match(/^\s*MAGI_TYPESAFE_API_KEY\s*=\s*(.*?)\s*$/m)?.[1].replace(/^(['"])(.*)\1$/, '$2');
assert(key, 'TypeSafe key is required');
function reserve(body) {
  const e = estimate(body);
  let lock;
  try {
    lock = openSync(evaluationBudgetPath + '.lock', 'wx');
    const ledger = JSON.parse(readFileSync(evaluationBudgetPath, 'utf8'));
    const spent = ledger.reservations.filter(r => ledger.estimates[r.request_hash]?.evaluation_batch === phase).reduce((n, r) => n + Math.ceil(r.max_usd * 1e6), 0);
    assert(spent + Math.ceil(e.max_usd * 1e6) <= Math.round(hardCap * 1e6), 'phase cap reached');
    ledger.estimates[evaluationRequestHash('typesafe', body)] = e;
    writeFileSync(evaluationBudgetPath, JSON.stringify(ledger, null, 2) + '\n');
  } finally { if (lock !== undefined) { closeSync(lock); unlinkSync(evaluationBudgetPath + '.lock'); } }
  return budget.reserve('typesafe', body);
}
const dir = new URL('../../workers/.wrangler/magi2-place-20261218/', import.meta.url);
mkdirSync(dir, { recursive: true });
const results = [];
let reserved = 0, model = null;
for (let run = 1; run <= runs; run++) {
  for (const c of cases) {
    const body = bodyFor(c);
    reserved += reserve(body).max_usd;
    const res = await fetch(cfg.endpoint, { method: 'POST', signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key }, body: JSON.stringify(body) });
    assert.equal(res.status, 200, 'classification HTTP failure');
    const reply = await res.json(), answer = reply.answers?.place;
    model = reply.model || model;
    results.push({ run, group: c.group, text_hash: hash(c.text), expected: c.expected, choice: answer?.choice ?? null,
      confidence: answer?.confidence ?? null, accepted: ctx.accept('place', answer, true), usage: reply.usage });
  }
}
// 所在地を渡さないのは accepted が no のときだけ。害（要るのに渡さない）と効き目（要らないのに渡さない）を閾値ごとに数える
const thresholds = [0.5, 0.6, 0.7, 0.8, 0.9].map(t => ({ threshold: t,
  withheld_when_needed: results.filter(r => r.expected === 'yes' && r.choice === 'no' && r.confidence >= t).length,
  withheld_when_not_needed: results.filter(r => r.expected === 'no' && r.choice === 'no' && r.confidence >= t).length,
  not_needed_total: results.filter(r => r.expected === 'no').length }));
const unstable = cases.filter(c => new Set(results.filter(r => r.text_hash === hash(c.text)).map(r => r.accepted)).size > 1).length;
const summary = { date: new Date().toISOString(), model, questions_hash: questionsHash, threshold, cases: cases.length, runs, reserved_usd: Math.round(reserved * 1e6) / 1e6,
  input_tokens: results.reduce((n, r) => n + (r.usage?.input_tokens || 0), 0), unstable_cases: unstable, thresholds,
  by_group: Object.fromEntries(['yes', 'named', 'anywhere', 'follow'].map(g => [g, Object.fromEntries(['yes', 'no', 'uncertain', null].map(ch =>
    [String(ch), results.filter(r => r.group === g && r.choice === ch).length]))])) };
writeFileSync(new URL('result.json', dir), JSON.stringify({ ...summary, cases: cases.map(c => ({ ...c, text_hash: hash(c.text) })), results }, null, 2) + '\n');
console.log(JSON.stringify(summary));
