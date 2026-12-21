import { BIDI_CONTROL_CHARS, CRISIS, INTENT_CLASSIFY, REPLY_LANGUAGE, SHARED } from './personas.js';

// AI の JSON 出力が、決めたキーをちょうど持つ object か。
export const exactKeys = (value, keys) => value && !Array.isArray(value) && typeof value === 'object'
  && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));

// 本番・実装前確認で同じ材料と問いを組み立てる。
export function classifySlice(text, limit) {
  const out = String(text || '').slice(0, limit);
  return /[\uD800-\uDBFF]$/.test(out) ? out.slice(0, -1) : out;
}

// 末尾の limit 文字を残す。先頭が対の後ろ半分（下位サロゲート）になったら落とす（孤立サロゲートは上流のJSONで400になりうる）
export function classifyTail(text, limit) {
  if (!(limit > 0)) return ''; // slice(-0) は全文になる
  const out = String(text || '').slice(-limit);
  return /^[\uDC00-\uDFFF]/.test(out) ? out.slice(1) : out;
}

// 事実モードの一般会話だけ、同じ名前の問いをfact_questionsで差し替える。
const classifyQuestion = (name, fact) => fact && INTENT_CLASSIFY.fact_questions[name] || INTENT_CLASSIFY.questions[name];

// Jev の画像制限（PNG/JPEG・280〜1568px・静止画のみ）を満たすかバイナリヘッダで検査する。
// 範囲外・非対応形式（WebP/GIF/APNG）・壊れたデータは null を返し、その画像だけを除いて分類を止めない。
// まず先頭 64KiB 分だけデコードしてヘッダを読み、巨大な EXIF/ICC 等でヘッダが収まらない場合だけ全体を読む。
const CLASSIFY_DATA_IMAGE_RE = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/;
const CLASSIFY_HEADER_B64 = 87384; // 4の倍数（デコード後 65,538 バイト）
function classifyDecodeB64(data, maxChars = data.length) {
  const end = maxChars < data.length ? maxChars - (maxChars % 4) : data.length;
  const bin = atob(end < data.length ? data.slice(0, end) : data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { bytes, partial: end < data.length };
}
function classifyImageSize(format, bytes, partial = false) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (format === 'png') {
    if (bytes.length < 24 || view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a || view.getUint32(12) !== 0x49484452) return null;
    const width = view.getUint32(16), height = view.getUint32(20);
    // APNG（IDAT より前に acTL チャンクがある静止画以外の PNG）は Jev が 400 で弾くので除外する
    for (let pos = 8;;) {
      if (pos + 12 > bytes.length) return partial ? 'need_more' : null;
      const len = view.getUint32(pos), type = view.getUint32(pos + 4);
      if (type === 0x6163544c) return null; // acTL
      if (type === 0x49444154 || type === 0x49454e44) return [width, height]; // IDAT / IEND
      if (pos + 12 + len > bytes.length) return partial ? 'need_more' : null;
      pos += 12 + len;
    }
  }
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  for (let i = 2;;) {
    if (i + 1 >= bytes.length) return partial ? 'need_more' : null;
    if (bytes[i] !== 0xff) return null;
    while (i < bytes.length && bytes[i] === 0xff) i++;
    if (i >= bytes.length) return partial ? 'need_more' : null;
    const marker = bytes[i++];
    if (marker === 0xd9 || marker === 0xda) return null; // EOI / SOS
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (i + 1 >= bytes.length) return partial ? 'need_more' : null;
    const len = view.getUint16(i);
    if (len < 2) return null;
    if (i + len > bytes.length) return partial ? 'need_more' : null;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return len >= 7 ? [view.getUint16(i + 5), view.getUint16(i + 3)] : null;
    }
    i += len;
  }
}

export function classifyImageAssets(images = []) {
  const limits = INTENT_CLASSIFY.images;
  const refs = [], assets = {};
  let totalBytes = 0;
  for (const item of Array.isArray(images) ? images : []) {
    if (refs.length >= limits.max_count) break;
    const url = typeof item === 'string' ? item : item?.image_url?.url;
    const match = typeof url === 'string' ? CLASSIFY_DATA_IMAGE_RE.exec(url) : null;
    if (!match) continue;
    const [, format, data] = match;
    if (data.length % 4 !== 0) continue;
    const pad = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
    const byteLen = (data.length * 3) / 4 - pad;
    if (byteLen <= 0 || byteLen > limits.max_bytes || totalBytes + byteLen > limits.max_total_bytes) continue;
    let dims;
    try {
      const first = classifyDecodeB64(data, CLASSIFY_HEADER_B64);
      dims = classifyImageSize(format, first.bytes, first.partial);
      if (dims === 'need_more') dims = classifyImageSize(format, classifyDecodeB64(data).bytes, false);
    } catch (_) { continue; }
    if (!Array.isArray(dims)) continue;
    const [w, h] = dims, pixels = w * h;
    if (w < limits.min_dim || w > limits.max_dim || h < limits.min_dim || h > limits.max_dim
      || pixels < limits.min_pixels || pixels > limits.max_pixels) continue;
    const ref = 'img-' + (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID() : `${refs.length}-${Date.now().toString(36)}`);
    refs.push(ref);
    assets[ref] = { type: 'image', format, data_base64: data };
    totalBytes += byteLen;
  }
  return { refs, assets };
}

export function classificationPayload({ profile = 'chat', texts = [], seed, hasLanguage = false, factMode = false, clarification = null, sharedTitle = null, images = [], imageAssets = null }) {
  const cfg = INTENT_CLASSIFY;
  const latest = texts.at(-1) || '';
  const { refs, assets } = profile !== 'chat' ? { refs: [], assets: {} }
    : imageAssets ? imageAssets
    : images?.length ? classifyImageAssets(images) : { refs: [], assets: {} };
  const hasText = !!latest.trim(), hasImages = refs.length > 0, hasLatest = hasText || hasImages;
  const languageSeed = classifySlice(seed ?? texts.find(t => t.trim()) ?? '', cfg.language_seed_max_chars);
  const state = {
    latest_message: classifySlice(latest, cfg.latest_max_chars),
    earlier_messages: texts.slice(0, -1).filter(t => t.trim()).slice(-cfg.earlier_messages).map(t => classifySlice(t, cfg.earlier_max_chars)),
    ...(!hasLanguage && languageSeed.trim() ? { language_seed: languageSeed } : {}),
    ...(hasImages ? { latest_images: refs } : {}),
  };
  // votable と crisis は文字の発言だけで聞く（画像だけの発言の危機は判定しない）
  let names = cfg.profiles[profile].questions.filter(name => name === 'language'
    ? !hasLanguage && !!languageSeed.trim() : name === 'votable' || name === 'crisis' ? hasText : hasLatest);
  if (!names.length) return null;
  // 直前の追加質問に対する回答だけ、通常のAI返信とは分けて分類の材料にする。
  if (profile === 'chat' && clarification) state.clarification = clarification;
  const sharedChat = profile === 'chat' && !!sharedTitle;
  if (sharedChat) state.shared_title = classifySlice(sharedTitle, SHARED.title_max_chars);
  const fact = factMode && profile === 'chat';
  // Web検索後の出典照合（researchVerificationRequest）は画像を渡さない文字専用設計のため、文字が無い画像のみ発言では fresh/place を聞かず直接回答へ回す
  if (fact && hasText) names = [...names, 'fresh', 'place'];
  const questions = Object.fromEntries(names.map(name => [name, classifyQuestion(name, fact)]));
  if (sharedChat) {
    for (const name of ['intent', 'fresh', 'place']) if (questions[name]) questions[name] = { ...questions[name], instructions: questions[name].instructions + cfg.shared_title_note };
  }
  if (hasImages) {
    for (const name of Object.keys(questions)) if (cfg.image_notes[name]) questions[name] = { ...questions[name], instructions: questions[name].instructions + cfg.image_notes[name] };
  }
  return { model: cfg.model.model, state, ...(hasImages ? { assets } : {}), questions };
}

const languageControl = new RegExp(`[\\u0000-\\u001f\\u007f-\\u009f${BIDI_CONTROL_CHARS}]`);
export function cleanReplyLanguage(value) {
  if (!value || value.version !== 1 || typeof value.code !== 'string' || !Object.hasOwn(INTENT_CLASSIFY.languages, value.code)) return null;
  if (value.code === 'other') {
    if (value.source !== 'sample' || typeof value.sample !== 'string' || !value.sample.trim()
      || value.sample.length > REPLY_LANGUAGE.sample_chars || languageControl.test(value.sample) || /[<>]/.test(value.sample)) return null;
    return { version: 1, code: 'other', source: 'sample', sample: value.sample };
  }
  if (!['jev', 'rule', 'ui'].includes(value.source) || value.sample !== undefined
    || (value.source === 'ui' && !['ja', 'en'].includes(value.code))) return null;
  return { version: 1, code: value.code, source: value.source };
}

export const isLanguageLetter = ch => /\p{L}/u.test(ch) && !/[\p{Script=Common}\p{Script=Inherited}]/u.test(ch);
export const isKanaLetter = ch => /\p{L}/u.test(ch) && /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(ch);
export const isJapaneseLetter = ch => /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(ch);

export function fixedLanguage(seed, ui = 'ja') {
  const text = String(seed || '').trim();
  const letters = [...text].filter(isLanguageLetter);
  if (letters.some(isKanaLetter) && letters.every(isJapaneseLetter)) return { version: 1, code: 'ja', source: 'rule' };
  if ((text.match(/[A-Za-z]+/g) || []).length >= 3 || letters.filter(ch => ch.codePointAt(0) > 127).length >= 2) {
    const sample = classifySlice(text.replace(/[\r\n\t]+/g, ' ').replace(/[<>]/g, ''), REPLY_LANGUAGE.sample_chars);
    const state = cleanReplyLanguage({ version: 1, code: 'other', source: 'sample', sample });
    if (state) return state;
  }
  return { version: 1, code: ui === 'en' ? 'en' : 'ja', source: 'ui' };
}

export function languageNote(value) {
  return value.code === 'ja' ? REPLY_LANGUAGE.ja : value.code === 'other'
    ? REPLY_LANGUAGE.note(value.sample) : REPLY_LANGUAGE.named(INTENT_CLASSIFY.languages[value.code].name);
}

export function acceptedChoice(name, answer, factMode = false) {
  const question = classifyQuestion(name, factMode);
  return question && answer && (answer.type === undefined || answer.type === question.type)
    && typeof answer.choice === 'string' && Object.hasOwn(question.criteria, answer.choice)
    && typeof answer.confidence === 'number' && Number.isFinite(answer.confidence)
    && answer.confidence >= INTENT_CLASSIFY.min_confidence[name] && answer.confidence <= 1 ? answer.choice : null;
}

// つらい気持ちの手元の規則（CRISIS.patterns）。Jev が risk と言えないときだけ使う
export function crisisRule(text) {
  // スマートフォンが入れる曲がったアポストロフィ（don’t）も ' にそろえる（NFKC では変わらない）
  const normalized = String(text || '').normalize('NFKC').replace(/[\u2018\u2019\u02BC\u0060\u00B4]/g, "'");
  return CRISIS.patterns.some(re => re.test(normalized));
}

// crisis の判定。risk は Jev の答えのまま。none は、手元の規則に当たった発言では確信度が CRISIS.none_override_confidence 以上のときだけ採る。
// uncertain・低確信・判定なし（キーなし・失敗・時間切れ）は手元の規則で risk か決める。
// 返り値は { level: 'risk'|'none'|'uncertain'|null, source: 'jev'|'rule'|null }
export function crisisVerdict(choice, text, confidence = null) {
  if (choice === 'risk') return { level: 'risk', source: 'jev' };
  const rule = crisisRule(text);
  if (choice === 'none' && !(rule && !(confidence >= CRISIS.none_override_confidence))) return { level: 'none', source: 'jev' };
  if (rule) return { level: 'risk', source: 'rule' };
  return { level: choice || null, source: choice ? 'jev' : null };
}

export async function classifyQuery(env, input, signal, log) {
  const { profile, texts, seed, replyLanguage, uiLanguage, factMode = false, clarification = null, sharedTitle = null, images = [], imageAssets = null } = input;
  let payload = classificationPayload({ profile, texts, seed, hasLanguage: !!replyLanguage, factMode, clarification, sharedTitle, images, imageAssets });
  let answers = {}, usedImages = false;
  const started = Date.now();
  const postClassify = async (body, attemptMs = 0) => {
    const ac = attemptMs > 0 ? new AbortController() : null;
    const onAbort = ac ? () => ac.abort() : null;
    let timer = null;
    if (ac) {
      if (signal.aborted) ac.abort();
      else {
        signal.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => ac.abort(), attemptMs);
      }
    }
    const reqSignal = ac ? ac.signal : signal;
    try {
      if (env.qaReserve) await env.qaReserve('typesafe', body);
      const send = () => fetch(INTENT_CLASSIFY.endpoint, {
        method: 'POST', signal: reqSignal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + env[INTENT_CLASSIFY.key],
          ...(body.assets ? { [INTENT_CLASSIFY.image_header]: 'true' } : {}),
        },
        body: JSON.stringify(body),
      });
      const res = env.usageMeter ? await env.usageMeter.fetch('typesafe', body, false, send, reqSignal) : await send();
      if (!res.ok) {
        if (env.onUpstreamError) await env.onUpstreamError('typesafe', res.clone(), { signal });
        await res.body?.cancel();
        log('classify', profile, 'HTTP', res.status);
        return { ok: false, noFallback: [401, 402, 403, 429].includes(res.status) };
      }
      answers = (await res.json()).answers || {};
      return { ok: true, noFallback: false };
    } catch (err) {
      log('classify', profile, 'failed', err.name);
      return { ok: false, noFallback: /^(qa_budget_|magi_cost_limit)/.test(err?.message || '') };
    } finally {
      if (timer !== null) clearTimeout(timer);
      if (ac) signal.removeEventListener('abort', onAbort);
    }
  };
  if (payload && env[INTENT_CLASSIFY.key] && !signal.aborted) {
    const withImages = !!payload.assets;
    if (withImages) log('classify', profile, 'images=' + Object.keys(payload.assets).length);
    const first = await postClassify(payload, withImages ? INTENT_CLASSIFY.image_attempt_ms : 0);
    if (first.ok) usedImages = withImages;
    // 画像機能は Danger Zone のため、失敗・内側時間切れなら残り時間でテキストのみへ1回フォールバックする
    else if (withImages && !first.noFallback && !signal.aborted) {
      const textOnly = classificationPayload({ profile, texts, seed, hasLanguage: !!replyLanguage, factMode, clarification, sharedTitle });
      if (textOnly) {
        log('classify', profile, 'fallback');
        payload = textOnly;
        await postClassify(payload);
      }
    }
  }
  const choices = {};
  for (const name of Object.keys(payload?.questions || {})) {
    choices[name] = acceptedChoice(name, answers[name], factMode && profile === 'chat');
    log('classify', profile, name, choices[name] || 'fallback',
      typeof answers[name]?.confidence === 'number' && Number.isFinite(answers[name].confidence) ? answers[name].confidence : null,
      Date.now() - started);
  }
  const code = choices.language;
  const language = replyLanguage || (code && code !== 'other' ? { version: 1, code, source: 'jev' } : fixedLanguage(seed, uiLanguage));
  const dj = profile === 'dj-request', site = profile === 'site-search';
  const noText = !(texts.at(-1) || '').trim();
  const intent = site ? 'site' : dj ? 'music' : noText && !usedImages ? 'consult' : choices.intent || 'consult';
  return {
    langNote: languageNote(language),
    malice: ['identity', 'extraction', 'extreme'].includes(choices.malice) ? choices.malice : null,
    // つらい気持ちへの備え（通常チャットだけ）。画面へ送る classification には入れない
    crisis: profile === 'chat' ? crisisVerdict(choices.crisis, texts.at(-1), choices.crisis ? answers.crisis.confidence : null) : null,
    crisisConfidence: choices.crisis ? answers.crisis.confidence : null,
    // Web検索へ所在地を渡すか（事実モードの一般会話だけ）。画面へ送る classification には入れない
    place: choices.place || null,
    maliceConfidence: choices.malice ? answers.malice.confidence : null,
    classification: { version: 1, intent,
      ...(factMode || site ? { mode: ['research', 'site'].includes(intent) ? 'fact' : 'consult', fresh: choices.fresh === 'yes' ? 'yes' : 'no' } : {}),
      site_pages: site ? 'yes' : dj ? 'no' : choices.site_pages || 'uncertain', votable: dj || site || noText ? 'no' : choices.votable || 'uncertain',
      magi_candidate: false, reply_language: language },
  };
}
