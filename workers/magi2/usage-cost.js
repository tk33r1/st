import bundledUsagePricing from '../../data/magi-usage-pricing.json';
import aiModels from '../../config/ai-models.json';
import { keepShared, readLimited, searchDeadline } from './site-search.js';

const MICRO_YEN = 1000000;
export const MAGI_COST_UNIT = MICRO_YEN / 10;
export const MAGI_COST_IP_LIMIT = 100 * MAGI_COST_UNIT;
export const MAGI_COST_GLOBAL_LIMIT = 1000 * MAGI_COST_UNIT;
export const magiCostKey = ip => 'magi-cost:ip:' + ip;
export const MAGI_COST_GLOBAL = 'magi-cost:global';

const pricingUrl = 'https://tk.st/data/magi-usage-pricing.json';
const enc = new TextEncoder();
const count = value => Number.isSafeInteger(value) && value >= 0;
const price = value => Number.isFinite(value) && value >= 0 && value <= 250;
const date = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value));
const models = { openai: aiModels.openai.luna.id, anthropic: aiModels.anthropic.haiku.id, deepseek: aiModels.deepseek.flash.id, typesafe: aiModels.typesafe.jev.id };
const pricingKey = Object.values(models).join('|');

function validRates(value) {
  return value && ['input', 'cached', 'write', 'writeHour', 'output', 'search'].every(key => price(value[key])) && value.input > 0;
}

export function validUsagePricing(value) {
  if (value?.schema !== 1 || !date(value.fxDate) || !date(value.checked) || value.fxDate > value.checked
    || !Number.isFinite(value.jpyPerUsd) || value.jpyPerUsd < 10 || value.jpyPerUsd > 1000) return false;
  for (const [provider, model] of Object.entries(models)) {
    const row = value.models?.[provider];
    if (row?.id !== model || !validRates(row.standard)
      || (row.peak !== undefined && !validRates(row.peak))
      || (row.long !== undefined && (!count(row.long.above) || !validRates(row.long)))
      || (row.promotion !== undefined && (!date(row.promotion.through) || !price(row.promotion.input) || row.promotion.input > row.standard.input))) return false;
  }
  return true;
}

function comparePricing(candidate, current) {
  if (candidate.checked < current.checked || candidate.fxDate < current.fxDate) return -1;
  return candidate.checked === current.checked && candidate.fxDate === current.fxDate ? 0 : 1;
}

async function readSharedPricing(db) {
  const row = await db.prepare('SELECT snapshot FROM magi_usage_pricing WHERE model_key = ?1').bind(pricingKey).first();
  const value = row ? JSON.parse(row.snapshot) : null;
  return validUsagePricing(value) ? value : null;
}

async function writeSharedPricing(db, value) {
  return db.prepare(`INSERT INTO magi_usage_pricing (model_key, checked, fx_date, snapshot)
    VALUES (?1, ?2, ?3, ?4) ON CONFLICT(model_key) DO UPDATE
    SET checked = excluded.checked, fx_date = excluded.fx_date, snapshot = excluded.snapshot
    WHERE excluded.checked >= magi_usage_pricing.checked AND excluded.fx_date >= magi_usage_pricing.fx_date
      AND (excluded.checked > magi_usage_pricing.checked OR excluded.fx_date > magi_usage_pricing.fx_date)
    RETURNING model_key`)
    .bind(pricingKey, value.checked, value.fxDate, JSON.stringify(value)).first();
}

// 取得は要求をまたいで共有するので、始めた要求の ctx.waitUntil に載せる（keepShared）。載せないと、始めた要求が先に終わったときに
// 取得が打ち切られ、待っている別の要求まで決着しないまま残りうる。
let pricing = bundledUsagePricing, pending, refreshAfter = 0;
export async function usagePricing(db, log, ctx) {
  if (Date.now() < refreshAfter) return pricing;
  pending ??= keepShared(ctx, (async () => {
    let retryAfter = 3600000;
    let shared;
    try {
      shared = await readSharedPricing(db);
      if (shared && comparePricing(shared, pricing) >= 0) pricing = shared;
    } catch (error) {
      log('usage_pricing', 'storage_read_failed', error.name);
    }
    try {
      const signal = AbortSignal.timeout(1500);
      const response = await fetch(pricingUrl, { signal, redirect: 'error', cf: { cacheTtl: 3600 } });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new Error('pricing_http');
      }
      const value = JSON.parse(await readLimited(response, 16384, signal, 1500));
      if (!validUsagePricing(value) || comparePricing(value, pricing) < 0) throw new Error('pricing_invalid_or_older');
      let next = value;
      if (!shared || comparePricing(value, shared) > 0) {
        try {
          if (!await writeSharedPricing(db, value)) {
            // 別の Worker が先に同じ版以上を保存した場合は、保存済みの版でそろえる。
            const saved = await readSharedPricing(db);
            if (saved && comparePricing(saved, value) >= 0) next = saved;
          }
        } catch (error) {
          // 保存に失敗しても、検証済みの新しい価格表はこの Worker で使う。保存は1分後の取得でやり直す
          log('usage_pricing', 'storage_write_failed', error.name);
          retryAfter = 60000;
        }
      }
      if (comparePricing(next, pricing) >= 0) pricing = next;
    } catch (error) {
      log('usage_pricing', error.name, 'using last verified prices');
      retryAfter = 60000;
    } finally {
      refreshAfter = Date.now() + retryAfter;
      pending = null;
    }
    return pricing;
  })());
  // 取得が決着しなくても会話を止めず、手元の価格表で進める
  return searchDeadline(2500, () => pending).catch(() => pricing);
}

// input は長文料金の判定に使うトークン数。
function ratesFor(snapshot, provider, body, at, input) {
  const model = snapshot.models[provider];
  if (model.id !== body.model) throw new Error('usage_model_unpriced');
  const utcDate = new Date(at), hour = utcDate.getUTCHours(), weekday = utcDate.getUTCDay();
  const peak = model.peak && weekday >= 1 && weekday <= 5 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
  if (peak) return model.peak;
  if (model.long && input > model.long.above) return model.long;
  if (model.promotion && utcDate.toISOString().slice(0, 10) <= model.promotion.through) {
    return { ...model.standard, input: model.promotion.input };
  }
  return model.standard;
}

// 実績（usage）が届かなかった呼び出しの概算。日本語などは1文字、英数字は4文字を1トークンとみなし、
// 送った本文・届いた回答・始まった検索だけを数える（届いていない分は足さない）。
const ROUGH_IMAGE_TOKENS = 1500;
function roughTokens(text) {
  const wide = (text.match(/\P{ASCII}/gu) || []).length;
  return Math.ceil(wide + (text.length - wide) / 4);
}
export function roughUsageCost(snapshot, provider, body, at, { output = 0, searches = 0 } = {}) {
  let images = 0;
  const payload = JSON.stringify(body, (_name, value) => {
    if (value?.type === 'image_url' || value?.type === 'input_image' || value?.type === 'image') {
      images++;
      return { type: 'image' };
    }
    return value;
  });
  const input = roughTokens(payload) + images * ROUGH_IMAGE_TOKENS;
  const rates = ratesFor(snapshot, provider, body, at, input);
  return Math.ceil(snapshot.jpyPerUsd * (input * rates.input + output * rates.output + searches * rates.search * MICRO_YEN));
}

export function measuredUsageCost(snapshot, provider, body, at, usage, webSearchCalls) {
  if (!usage) return null;
  let input, output, cached = 0, written = 0, hour = 0, searches = 0;
  if (provider === 'openai') {
    input = usage.input_tokens ?? usage.prompt_tokens;
    output = usage.output_tokens ?? usage.completion_tokens;
    const detail = usage.input_tokens_details ?? usage.prompt_tokens_details;
    cached = detail?.cached_tokens ?? 0;
    written = detail?.cache_write_tokens ?? 0;
    input -= cached + written;
    searches = body.tools?.length ? webSearchCalls : 0;
  } else if (provider === 'anthropic') {
    input = usage.input_tokens;
    output = usage.output_tokens;
    cached = usage.cache_read_input_tokens ?? 0;
    hour = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
    written = (usage.cache_creation_input_tokens ?? 0) - hour;
    searches = usage.server_tool_use?.web_search_requests ?? 0;
  } else if (provider === 'deepseek') {
    cached = usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0;
    input = usage.prompt_cache_miss_tokens ?? usage.prompt_tokens - cached;
    output = usage.completion_tokens;
  } else {
    input = usage.input_tokens;
    output = 0; // Jev の課金対象は入力だけ。
  }
  if (body.tools?.length && provider === 'openai' && !count(searches)) return null;
  if (![input, output, cached, written, hour, searches].every(count)) return null;
  const rates = ratesFor(snapshot, provider, body, at, input + cached + written + hour);
  return Math.ceil(snapshot.jpyPerUsd * (input * rates.input + output * rates.output + cached * rates.cached
    + written * rates.write + hour * rates.writeHour + searches * rates.search * MICRO_YEN));
}

// 応答の複製から使用量を読む。最後まで届かなければ usage は null で、届いた回答の量（output）と検索の数だけを返す。
export async function readCostUsage(response, stream) {
  const bytes = 2 * 1024 * 1024, timeout = 300000;
  if (!stream) {
    const data = JSON.parse(await readLimited(response, bytes, null, timeout));
    return { usage: data.usage, searches: searchCalls(data.output) };
  }
  let usage = null, searches = null, output = 0, started = 0;
  const partial = () => ({ usage: null, searches: started, output });
  const reader = response.body?.getReader();
  if (!reader) return partial();
  const decoder = new TextDecoder();
  let stop, buffer = '', size = 0;
  const stopped = new Promise(resolve => { stop = resolve; });
  const timer = setTimeout(stop, timeout);
  const frame = line => {
    if (!line.startsWith('data:')) return false;
    const text = line.slice(5).trim();
    if (text === '[DONE]') return true;
    if (!text) return false;
    const event = JSON.parse(text);
    // ストリームの途中のエラー（Anthropic の error・Responses API の error）は終端。使用量は確定しないので、届いた分から概算する
    if (event.type === 'error') { usage = null; return true; }
    const next = event.message?.usage ?? event.response?.usage ?? event.usage;
    if (next) usage = { ...usage, ...next };
    const delta = event.choices?.[0]?.delta?.content ?? event.delta?.text ?? event.delta;
    if (typeof delta === 'string') output += roughTokens(delta);
    if (event.type === 'response.output_item.done' && event.item) started += searchCalls([event.item]);
    if (event.content_block?.type === 'server_tool_use' && event.content_block.name === 'web_search') started++;
    if (event.type === 'message_stop' || event.type === 'response.completed' || event.type === 'response.incomplete' || event.type === 'response.failed') {
      searches = searchCalls(event.response?.output);
      return true;
    }
    return false;
  };
  const done = () => usage ? { usage, searches, output } : partial();
  try {
    while (size < bytes) {
      const chunk = await Promise.race([reader.read(), stopped]);
      if (!chunk) break;
      if (chunk.done) {
        if (frame(buffer + decoder.decode())) return done();
        break;
      }
      size += chunk.value.byteLength;
      if (size > bytes) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let end;
      while ((end = buffer.indexOf('\n')) !== -1) {
        if (frame(buffer.slice(0, end))) return done();
        buffer = buffer.slice(end + 1);
      }
    }
    return partial();
  } catch (_) {
    return partial(); // 利用者が止めた・通信が切れた・形が崩れた
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function searchCalls(output) {
  if (!Array.isArray(output)) return null;
  return output.filter(item => item.type === 'web_search_call' && (!item.action?.type || item.action.type === 'search')).length;
}

// 実際に使った分だけを add で足す。上限は会話の初めに確かめ、始めた会話は最後まで答える。
export function createUsageMeter({ snapshot, add, log, ctx }) {
  const pending = [];
  const record = async (copy, { provider, body, stream, signal, at }) => {
    let received = false, seen = {};
    try {
      const response = await copy;
      if (!response) return; // HTTP エラーは課金されない
      received = true;
      seen = await readCostUsage(response, stream);
    } catch (_) {
      // 応答の前に利用者が止めた分は上流が受け取っているので入力だけを数える。送れなかった通信の失敗は数えない
      if (!received && !signal?.aborted) return;
    }
    try {
      const measured = measuredUsageCost(snapshot, provider, body, at, seen.usage, seen.searches);
      if (measured === null) log('usage_cost', provider, 'estimate');
      const cost = measured ?? roughUsageCost(snapshot, provider, body, at, { output: seen.output, searches: seen.searches ?? 0 });
      if (cost > 0) await add(cost);
    } catch (error) {
      log('usage_cost', provider, error.name, 'failed');
    }
  };
  return {
    finish() { return Promise.allSettled(pending); },
    async fetch(provider, body, stream, send, signal) {
      const at = Date.now(), sent = send();
      // 呼び出し側が本文を読み始める前に複製する（sent への登録はこちらが先）。切断されても書き終えるよう waitUntil に載せる
      const task = record(sent.then(response => response.ok ? response.clone() : null), { provider, body, stream, signal, at });
      pending.push(task);
      ctx?.waitUntil?.(task);
      return sent;
    },
  };
}
