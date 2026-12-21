import bundledUsagePricing from '../../data/magi-usage-pricing.json';
import aiModels from '../../config/ai-models.json';
import { readLimited } from './site-search.js';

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

let pricing = bundledUsagePricing, pending, refreshAfter = 0;
export async function usagePricing(log) {
  if (Date.now() < refreshAfter) return pricing;
  pending ??= (async () => {
    try {
      const signal = AbortSignal.timeout(1500);
      const response = await fetch(pricingUrl, { signal, redirect: 'error', cf: { cacheTtl: 3600 } });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new Error('pricing_http');
      }
      const value = JSON.parse(await readLimited(response, 16384, signal, 1500));
      if (!validUsagePricing(value) || value.checked < pricing.checked || value.fxDate < pricing.fxDate) throw new Error('pricing_invalid_or_older');
      pricing = value;
      refreshAfter = Date.now() + 3600000;
    } catch (error) {
      log('usage_pricing', error.name, 'using last verified prices');
      refreshAfter = Date.now() + 60000;
    } finally {
      pending = null;
    }
    return pricing;
  })();
  return pending;
}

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

function searchLimit(body) {
  if (!body.tools?.length) return 0;
  return body.max_tool_calls ?? body.tools.reduce((sum, tool) => sum + (tool.max_uses ?? 1), 0);
}

// 入力は UTF-8 の長さ・画像上限・検索結果の余裕から予約し、観測できた使用量へ合わせる。
export function reserveUsageCost(snapshot, provider, body, at) {
  let images = 0;
  const payload = JSON.stringify(body, (_name, value) => {
    if (value?.type === 'image_url' || value?.type === 'input_image' || value?.type === 'image') {
      images++;
      return { type: 'image' };
    }
    return value;
  });
  const searches = searchLimit(body);
  const input = enc.encode(payload).length * 2 + 2048 + images * 8192 + searches * 16384;
  const output = body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens ?? 0;
  const rates = ratesFor(snapshot, provider, body, at, input);
  const perMillion = input * Math.max(rates.input, rates.write) + output * rates.output;
  return Math.max(1, Math.ceil(snapshot.jpyPerUsd * (perMillion + searches * rates.search * MICRO_YEN)));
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

export async function readCostUsage(response, stream) {
  const bytes = 2 * 1024 * 1024, timeout = 300000;
  if (!stream) {
    const data = JSON.parse(await readLimited(response, bytes, null, timeout));
    return { usage: data.usage, searches: searchCalls(data.output) };
  }
  let usage = null, searches = null;
  const reader = response.body?.getReader();
  if (!reader) return { usage, searches };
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
    const next = event.message?.usage ?? event.response?.usage ?? event.usage;
    if (next) usage = { ...usage, ...next };
    if (event.type === 'message_stop' || event.type === 'response.completed' || event.type === 'response.incomplete' || event.type === 'response.failed') {
      searches = searchCalls(event.response?.output);
      return true;
    }
    return false;
  };
  try {
    while (size < bytes) {
      const chunk = await Promise.race([reader.read(), stopped]);
      if (!chunk) break;
      if (chunk.done) {
        if (frame(buffer + decoder.decode())) return { usage, searches };
        break;
      }
      size += chunk.value.byteLength;
      if (size > bytes) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let end;
      while ((end = buffer.indexOf('\n')) !== -1) {
        if (frame(buffer.slice(0, end))) return { usage, searches };
        buffer = buffer.slice(end + 1);
      }
    }
    return { usage: null, searches: null };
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

export function createUsageMeter({ snapshot, reserve, settle, log }) {
  const pending = [];
  let limited = null;
  return {
    get limited() { return limited; },
    finish() { return Promise.allSettled(pending); },
    async fetch(provider, body, stream, send, signal) {
      const at = Date.now();
      const estimate = reserveUsageCost(snapshot, provider, body, at);
      const result = await reserve(estimate);
      if (result.limited) {
        limited = result.limited;
        throw new Error('magi_cost_limit');
      }
      if (signal?.aborted) {
        await settle(-estimate);
        throw signal.reason;
      }
      const response = await send();
      if (response.ok) {
        pending.push((async () => {
          try {
            const { usage, searches } = await readCostUsage(response.clone(), stream);
            const measured = measuredUsageCost(snapshot, provider, body, at, usage, searches);
            if (measured !== null && measured !== estimate) await settle(measured - estimate);
            if (measured === null) log('usage_cost', provider, 'estimate');
          } catch (error) {
            log('usage_cost', provider, error.name, 'estimate');
          }
        })());
      }
      return response;
    },
  };
}
