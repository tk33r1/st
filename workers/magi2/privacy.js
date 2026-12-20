// 一時会話と利用者設定の契約。本文・設定値をエラーに含めない。
import { MEMORY, PERSONALIZATION, TEXT_CONTROL_RE, LINE_CONTROL_RE } from './personas.js';

const invalid = () => {
  const error = new Error('invalid_privacy_request');
  error.envelope = { stage: 'bad_request', code: 'invalid_privacy_request', message: '会話モードまたはパーソナライズ設定が不正です', retryable: false };
  throw error;
};
export function privacyFeatures(env) {
  return { privacy_contract: 1, temporary_chat: env.TEMPORARY_CHAT_ENABLED !== 'false',
    personalization: env.PERSONALIZATION_ENABLED !== 'false',
    temporary_personalization: env.TEMPORARY_CHAT_ENABLED !== 'false' && env.PERSONALIZATION_ENABLED !== 'false', temporary_speech: env.TEMPORARY_CHAT_ENABLED !== 'false',
    // 会話をまたぐ記憶（MEMORY）とカレンダーに追加（CALENDAR）。止めたときは画面が送らない・メニューに出さない
    memory: env.MEMORY_ENABLED !== 'false', calendar: env.CALENDAR_ENABLED !== 'false' };
}
export function chatPrivacy(body) {
  const declared = ['privacy_contract', 'conversation_mode', 'personalization', 'temporary_personalization', 'memory'].some(key => Object.hasOwn(body, key));
  if (declared && (body.privacy_contract !== 1 || !['normal', 'temporary'].includes(body.conversation_mode))) invalid();
  const mode = declared ? body.conversation_mode : 'normal';
  if (Object.hasOwn(body, 'temporary_personalization') && (mode !== 'temporary' || typeof body.temporary_personalization !== 'boolean')) invalid();
  let personalization = null;
  // 旧画面の一時要求は従来どおり設定を破棄する。新画面の明示選択だけを受け付ける。
  if ((mode === 'normal' || body.temporary_personalization === true) && body.personalization != null) {
    const p = body.personalization;
    if (typeof p !== 'object' || Array.isArray(p) || typeof p.enabled !== 'boolean') invalid();
    if (p.enabled) {
      const name = p.preferred_name === undefined ? '' : p.preferred_name;
      const instructions = p.custom_instructions === undefined ? '' : p.custom_instructions;
      if (typeof name !== 'string' || typeof instructions !== 'string' || TEXT_CONTROL_RE.test(name) || LINE_CONTROL_RE.test(instructions)
        || Array.from(name.trim()).length > PERSONALIZATION.name_max_chars || Array.from(instructions).length > PERSONALIZATION.instructions_max_chars) invalid();
      if (name.trim() || instructions.trim()) personalization = { preferred_name: name.trim(), custom_instructions: instructions.trim() };
    }
  }
  // 会話をまたぐ記憶は通常チャットだけ。一時チャットでは使わず、覚えない（送られてきたら形の誤りとして断る）
  let memory = null, memoryLearn = false;
  if (Object.hasOwn(body, 'memory') && body.memory != null) {
    const m = body.memory;
    if (mode !== 'normal' || typeof m !== 'object' || Array.isArray(m) || !Array.isArray(m.items) || typeof m.learn !== 'boolean'
      || Object.keys(m).some(key => !['items', 'learn'].includes(key)) || m.items.length > MEMORY.max_items) invalid();
    let total = 0;
    for (const item of m.items) {
      if (typeof item !== 'string' || TEXT_CONTROL_RE.test(item) || !item.trim() || Array.from(item).length > MEMORY.item_max_chars) invalid();
      total += Array.from(item).length;
    }
    if (total > MEMORY.total_max_chars) invalid();
    memory = m.items.map(item => item.trim());
    memoryLearn = m.learn;
  }
  return { privacyContract: declared, conversationMode: mode, personalization,
    ...(body.temporary_personalization === true ? { temporaryPersonalization: true } : {}),
    ...(memory ? { memory, memoryLearn } : {}) };
}
// 記憶を足した設定。人格・統合・事実回答へ渡す personalization の値に memory を添える（どちらも無ければ null）。
// personalization_applied の照合には使わない（そちらは呼び方・指示だけを表す）
export function withMemory(personalization, memory) {
  if (!memory || !memory.length) return personalization;
  return { ...(personalization || {}), memory };
}
export function personalizationNote(settings) {
  if (!settings) return '';
  const { memory, ...rest } = settings;
  return (Object.keys(rest).length ? '\n\n' + PERSONALIZATION.prompt + '\n' + JSON.stringify(rest) : '')
    + (Array.isArray(memory) && memory.length ? '\n\n' + MEMORY.prompt + '\n' + JSON.stringify(memory) : '');
}
