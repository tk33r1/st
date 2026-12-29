'use strict';
/*
 * MAGI mobile — standalone client extracted from tk.st/index.html
 * The AI lives entirely server-side; this app only renders the chat and
 * streams from the existing Cloudflare Worker backend.
 *
 * NOTE ON CORS: the backend must allow this app's origin. In a Capacitor
 * build the origin is capacitor://localhost (iOS) / http://localhost (Android);
 * for a hosted PWA it is your served origin. See README.md.
 */

// ---- Config -----------------------------------------------------------------
// Defaults to the production backend so the standalone app (served locally, as a
// hosted PWA, or inside a Capacitor shell) works out of the box. To point at a
// local `wrangler dev` worker, pass ?api=http://localhost:8787 or set
// window.MAGI_API_BASE before this script loads.
// 本番ページとネイティブアプリは接続先を固定する。
// ローカル HTTP サーバーでの開発時だけ、ループバックの Worker を指定できる。
var API_BASE = (function () {
  var production = 'https://workers.tk.st';
  if (!/^https?:$/.test(location.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)
      || (window.Capacitor && window.Capacitor.isNativePlatform())) return production;
  var candidate = new URLSearchParams(location.search).get('api') || window.MAGI_API_BASE;
  if (!candidate) return production;
  try {
    var url = new URL(String(candidate));
    if (!/^https?:$/.test(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
        || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return production;
    return url.origin;
  } catch (_) { return production; }
})();
var AGENT_API = API_BASE + '/magi2/chat';
var REACT_API = API_BASE + '/magi2/react';
var AGENT_MAX_HISTORY = 12;
var APP_VERSION = '7.8.4';

// 画面の言語（en / ja）。app-theme.js が描画前に <html lang> を決め、︙のメニューで切り替える（applyLanguage）。
function isJa() { return document.documentElement.lang === 'ja'; }
function tr(en, ja) { return isJa() ? ja : en; }
// ネイティブの部品は「English / 日本語」の1文で知らせる。画面の言語の側だけを出す（日本語の側が無ければそのまま）。
function pickLang(text) {
  text = String(text || '');
  var at = text.indexOf(' / ');
  if (at < 0) return text;
  var ja = text.slice(at + 3);
  if (!Array.from(ja).some(function (c) { return c.charCodeAt(0) >= 0x3000; })) return text;
  return isJa() ? ja : text.slice(0, at);
}

// AGENT_CLASSIFY_BEGIN
var MAGI_LANGUAGE_CODES = ' aa ab ae af ak am an ar as av ay az ba be bg bi bm bn bo br bs ca ce ch co cr cs cu cv cy da de dv dz ee el en eo es et eu fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz ia id ie ig ii ik io is it iu ja jv ka kg ki kj kk kl km kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv mg mh mi mk ml mn mr ms mt my na nb nd ne ng nl nn no nr nv ny oc oj om or os pa pi pl ps pt qu rm rn ro ru rw sa sc sd se sg si sk sl sm sn so sq sr ss st su sv sw ta te tg th ti tk tl tn to tr ts tt tw ty ug uk ur uz ve vi vo wa wo xh yi yo za zh zu ';
function cleanReplyLanguage(v) {
  if (!v || v.version !== 1 || typeof v.code !== 'string') return null;
  if (v.code === 'other') {
    if (v.source !== 'sample' || typeof v.sample !== 'string' || !v.sample.trim() || v.sample.length > 120
      || /[<>\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(v.sample)) return null;
    return { version: 1, code: 'other', source: 'sample', sample: v.sample };
  }
  if (v.code.length !== 2 || MAGI_LANGUAGE_CODES.indexOf(' ' + v.code + ' ') < 0 || ['jev','rule','ui'].indexOf(v.source) < 0
    || v.sample !== undefined || (v.source === 'ui' && ['ja','en'].indexOf(v.code) < 0)) return null;
  return { version: 1, code: v.code, source: v.source };
}
function classificationFields(history, language, ui, entry, panel) {
  var first = history.filter(function (m) { return m && m.role === 'user'; })[0];
  var text = first ? (typeof first.content === 'string' ? first.content : (first.content || []).filter(function (p) { return p.type === 'text'; }).map(function (p) { return p.text; }).join('\n')) : '';
  var seed = text.slice(0, 500);
  if (/[\uD800-\uDBFF]$/.test(seed)) seed = seed.slice(0, -1);
  var state = cleanReplyLanguage(language);
  return Object.assign({ entry: entry || 'chat', classification_state: true, fact_mode: true, ui_language: ui },
    entry === 'dj-request' ? {} : { magi_panel: panel === true, close_on_malice: true, clarify: true },
    state ? { reply_language: state } : { language_seed: seed });
}
function cleanAgentClarify(v) {
  if (!v || Object.keys(v).length !== 3 || ['questions','intent','fresh'].some(function (k) { return !Object.prototype.hasOwnProperty.call(v,k); }) || ['consult','music','site','research'].indexOf(v.intent) < 0 || ['yes','no'].indexOf(v.fresh) < 0
    || !Array.isArray(v.questions) || !v.questions.length || v.questions.length > 3) return null;
  var seen = new Set(), questions = [];
  function text(s, max) { return typeof s === 'string' && s.trim() && s.length <= max
    && !/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(s); }
  for (var q of v.questions) {
    if (!q || Object.keys(q).length !== 2 || !Object.prototype.hasOwnProperty.call(q,'question') || !Object.prototype.hasOwnProperty.call(q,'options') || !text(q.question, 60) || seen.has(q.question.trim()) || !Array.isArray(q.options) || q.options.length !== 3
      || q.options.some(function (s) { return !text(s, 30); }) || new Set(q.options.map(function (s) { return s.trim(); })).size !== 3) return null;
    seen.add(q.question.trim()); questions.push({question:q.question.trim(), options:q.options.map(function (s) { return s.trim(); })});
  }
  return {questions:questions, intent:v.intent, fresh:v.fresh};
}
function receiveClassification(state, ev, d) {
  // 題と記憶の候補（memory）は本流と並列に作るので、届く順序を検査しない
  if (ev === 'title' || ev === 'memory' || ev === 'error') return;
  if (ev === 'classification') {
    var language = cleanReplyLanguage(d && d.reply_language);
    if (state.started || state.classified || !d || d.version !== 1 || ['consult','site','music','research'].indexOf(d.intent) < 0
      || ['yes','no','uncertain'].indexOf(d.site_pages) < 0 || ['yes','no','uncertain'].indexOf(d.votable) < 0
      || typeof d.magi_candidate !== 'boolean' || d.magi_candidate && (!state.panel || d.votable !== 'yes') || !language
      || (state.language && JSON.stringify(language) !== JSON.stringify(state.language))) throw new Error('invalid_classification');
    if (d.mode !== undefined && (['fact','consult'].indexOf(d.mode) < 0 || d.mode === 'fact' && d.magi_candidate)
      || d.fresh !== undefined && ['yes','no'].indexOf(d.fresh) < 0) throw new Error('invalid_fact_classification');
    state.intent = d.intent; state.fresh = d.fresh || 'no'; state.mode = d.mode; state.classified = true; state.language = language; state.candidate = d.magi_candidate;
  } else {
    if (state.clarified && ev !== 'done') throw new Error('event_after_clarify');
    if (ev === 'clarify') {
      if (!state.classified || state.mode === 'fact' || state.candidate || state.reply || state.closed || !cleanAgentClarify(d) || d.intent !== state.intent || d.fresh !== state.fresh) throw new Error('invalid_clarify');
      state.clarified = true;
    }
    if (ev === 'sources') {
      if (state.mode !== 'fact' || state.candidate || !state.reply || state.sources) throw new Error('invalid_sources');
      state.sources = true;
    }
    if (ev === 'closed') {
      if (!state.classified || state.candidate || state.closed || !state.reply || !d || d.reason !== 'malice') throw new Error('invalid_closed');
      state.closed = true;
    } else if (state.closed && ev !== 'done') throw new Error('event_after_closed');
    if (ev === 'integrated' && d && typeof d.delta === 'string' && d.delta.trim()) state.reply = true;
    if (state.panel && typeof magiReceive === 'function') magiReceive(state, ev, d);
    else if (['motion','verdict','integrated_end'].indexOf(ev) >= 0) throw new Error('unexpected_magi_event');
    state.started = true;
  }
}
// AGENT_CLASSIFY_END

// AGENT_CLARIFY_BEGIN
// 確認質問も履歴に残す。HTMLとして解釈せず、古い質問は読み取り専用で再現する。
function cleanAgentClarifyItem(item) {
  var copy = Object.assign({}, item); delete copy.clarify;
  var clarify = item.role === 'assistant' && !item.closed && !item.mode ? cleanAgentClarify(item.clarify) : null;
  if (clarify) copy.clarify = clarify;
  return copy;
}
function agentClarifyText(v) {
  return v.questions.map(function (q, i) { return (i + 1) + '. ' + q.question; }).join('\n');
}
function agentClarifyPlaceholder(on) {
  var ja = document.documentElement.lang === 'ja';
  agentInput.placeholder = on ? (ja ? '補足があれば入力' : 'Add details if needed') : typeof agentAskPlaceholder === 'function' ? agentAskPlaceholder(ja) : ja ? 'MAGIに質問' : 'Ask MAGI';
}
function lastAgentTurn() {
  return Array.from(agentLog.querySelectorAll('.agent-turn')).at(-1) || null;
}
function freezeAgentClarify() {
  var turn = lastAgentTurn(), draft = turn && turn._clarify;
  if (draft) {
    turn.querySelectorAll('.agent-clarify button,.agent-clarify input').forEach(function (el) { el.disabled = true; });
    turn._clarify = null;
  }
  agentClarifyPlaceholder(false);
  return draft;
}
function restoreAgentClarify(draft) {
  var item = agentHistory.at(-1), turn = lastAgentTurn();
  if (!item || !item.clarify || !turn) return;
  if (draft && turn.querySelector('.agent-clarify')) {
    turn._clarify = draft;
    turn.querySelectorAll('.agent-clarify button,.agent-clarify input').forEach(function (el) { el.disabled = false; });
    agentClarifyPlaceholder(true);
  } else renderAgentClarify(turn, item.clarify, true);
}
function agentClarifyAnswer(turn, extra) {
  var state = turn && turn._clarify;
  if (!state) return extra;
  var lines = [], missing = false;
  state.value.questions.forEach(function (q, i) {
    var pick = state.picks[i];
    if (pick === undefined) return;
    var answer = pick === 3 ? state.other[i].value.trim() : q.options[pick];
    if (pick === 3 && answer.length > 100) missing = true;
    else if (answer) lines.push(state.value.questions.length === 1 && pick < 3 ? answer : q.question + ': ' + answer);
  });
  if (missing) return null;
  if (extra) lines.push(extra);
  var text = lines.join('\n\n');
  return text.length <= 1000 ? text : null;
}
function renderAgentClarify(turn, raw, interactive) {
  var value = cleanAgentClarify(raw);
  if (!value) return;
  var old = turn.querySelector('.agent-clarify'); if (old) old.remove();
  var panel = document.createElement('div'); panel.className = 'agent-clarify';
  var state = {value:value, picks:[], other:[]}; turn._clarify = interactive ? state : null;
  var ja = document.documentElement.lang === 'ja';
  var active = function () { return interactive && !agentBusy && !agentClosed && lastAgentTurn() === turn; };
  value.questions.forEach(function (q, i) {
    var group = document.createElement('fieldset'), legend = document.createElement('legend');
    legend.textContent = (i + 1) + '. ' + q.question; group.appendChild(legend);
    var input = document.createElement('input'); input.type = 'text'; input.maxLength = 100;
    input.dataset.jaPh = '100文字以内で入力'; input.dataset.enPh = 'Up to 100 characters';
    input.placeholder = ja ? input.dataset.jaPh : input.dataset.enPh; input.hidden = true; input.disabled = !interactive;
    input.setAttribute('aria-label', q.question + ' — ' + (ja ? 'その他' : 'Other')); state.other[i] = input;
    var buttons = [];
    q.options.concat([ja ? 'その他（入力する）' : 'Other (type your own)']).forEach(function (option, n) {
      var button = document.createElement('button'); button.type = 'button'; button.textContent = (n + 1) + '. ' + option;
      if (n === 3) { button.dataset.ja = '4. その他（入力する）'; button.dataset.en = '4. Other (type your own)'; }
      button.disabled = !interactive; button.setAttribute('aria-pressed', 'false'); buttons.push(button); group.appendChild(button);
      button.addEventListener('click', function () {
        if (!active()) return;
        state.picks[i] = n; buttons.forEach(function (b, k) { b.setAttribute('aria-pressed', k === n ? 'true' : 'false'); });
        input.hidden = n !== 3;
        if (n === 3) input.focus();
        else if (value.questions.length === 1) agentSend();
      });
    });
    group.appendChild(input); panel.appendChild(group);
  });
  var send = document.createElement('button'); send.type = 'button'; send.textContent = ja ? '回答する' : 'Send answers'; send.disabled = !interactive;
  send.dataset.ja = '回答する'; send.dataset.en = 'Send answers';
  send.addEventListener('click', function () { if (active()) agentSend(); }); panel.appendChild(send);
  turn.querySelector('.agent-reply-body').textContent = '';
  turn.querySelector('.agent-reply').appendChild(panel);
  if (interactive) {
    agentClarifyPlaceholder(true);
    agentInput.classList.remove('has-suggest');
  }
}
// AGENT_CLARIFY_END

// AGENT_FACT_BEGIN
// 保存・表示・引用位置は全文のまま、上流へ送り直すすべての回答の履歴を上限に収める。
function agentFactHistoryMessage(item) {
  if (item.role !== 'assistant' || typeof item.content !== 'string' || item.content.length <= 4000) return item;
  var text = item.content.slice(0, 4000);
  if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
  return Object.assign({}, item, {content:text});
}
function cleanAgentSources(value, text) {
  if (!value || !Array.isArray(value.items) || !Array.isArray(value.marks) || typeof text !== 'string') return null;
  var items = [], numbers = new Set(), urls = new Set();
  value.items.slice(0, 5).forEach(function (item) {
    if (!item || !Number.isInteger(item.n) || item.n < 1 || item.n > 5 || numbers.has(item.n)
      || typeof item.url !== 'string' || item.url.length > 4096) return;
    try {
      var u = new URL(item.url);
      if (!['http:','https:'].includes(u.protocol) || urls.has(u.href)) return;
      numbers.add(item.n); urls.add(u.href);
      var row = { n: item.n, url: u.href, title: typeof item.title === 'string' && item.title.trim() ? item.title.slice(0, 300) : u.href };
      // 出典のアイコンは Worker が取った data: URL の画像だけを通し、<img src> にだけ入れる（読み上げ設計§4.4）
      if (typeof item.icon === 'string' && item.icon.length <= 11000 && /^data:image\/(?:png|x-icon|vnd\.microsoft\.icon|jpeg|webp|gif);base64,[A-Za-z0-9+\/]+=*$/.test(item.icon)) row.icon = item.icon;
      items.push(row);
    } catch (_) {}
  });
  var marks = [], seen = new Set();
  value.marks.slice(0, 200).forEach(function (m) {
    if (!m || !Number.isInteger(m.at) || m.at < 0 || m.at > text.length || !numbers.has(m.n)) return;
    if (m.at > 0 && /[\uD800-\uDBFF]/.test(text[m.at - 1]) && /[\uDC00-\uDFFF]/.test(text[m.at])) return;
    var key = m.at + ':' + m.n;
    if (!seen.has(key)) { seen.add(key); marks.push({ at: m.at, n: m.n }); }
  });
  marks.sort(function (a, b) { return a.at - b.at || a.n - b.n; });
  return items.length && marks.length ? { items: items, marks: marks } : null;
}
// 本文の出典番号 [n] のリンク。URL は cleanAgentSources で http(s) と確かめたものだけ
function agentCiteLink(item, n, ja) {
  var a = document.createElement('a'); a.textContent = '[' + n + ']';
  if (item) { a.href = item.url; a.setAttribute('aria-label', (ja ? '出典 ' : 'Source ') + n + ': ' + item.title); }
  a.target = '_blank'; a.rel = 'noopener noreferrer'; a.style.cssText = 'margin-inline:2px;text-decoration:underline';
  return a;
}
// 検査済みの引用位置に出典番号を挿入する（Markdown 書き出し・共有の本文・回答の表示で共用）。mark(n) で差し込む文字を変えられる
function agentCitedText(text, marks, mark) {
  var out = '', last = 0;
  marks.forEach(function (m) { out += text.slice(last, m.at) + (mark ? mark(m.n) : '[' + m.n + ']'); last = m.at; });
  return out + text.slice(last);
}
function agentFactMarkdown(text, raw) {
  var data = cleanAgentSources(raw, text); if (!data) return text;
  var out = agentCitedText(text, data.marks) + '\n\n### Sources\n';
  data.items.forEach(function (item) {
    var title = item.title.replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/([\\\[\]<>*`_])/g, '\\$1');
    out += '[' + item.n + '] ' + title + ' (<'+ item.url +'>)\n';
  });
  return out;
}
// AGENT_FACT_END
// AGENT_RICH_BEGIN（トップページと同じ中身。test-magi2.mjs が一致を確かめる）
// 統合人格の答え（rich_reply を送った画面では Markdown）を DOM で組み立てる。HTML 文字列は作らず、文字はすべて
// textContent で入れる。描くのは段落・改行・太字・インラインコード・見出し・箇条書き・番号付き・表・区切り線・引用だけで、
// リンク・画像・HTML はそのまま文字として出す。出典の番号は本文の位置に目印の文字を差し込んでから組み立てる（位置がずれない）
var AGENT_RICH_MARK_OPEN = String.fromCharCode(0xE000), AGENT_RICH_MARK_CLOSE = String.fromCharCode(0xE001);
function agentRichInline(parent, text, cite) {
  var parts = String(text).split(/(\*\*[^*\n]+?\*\*|`[^`\n]+`)/);
  parts.forEach(function (part, i) {
    if (!part) return;
    if (i % 2) {
      var el = document.createElement(part.charAt(0) === '`' ? 'code' : 'strong'), code = '', marks = [];
      if (el.tagName !== 'CODE') agentRichInline(el, part.slice(2, -2), cite);
      // コードの中に入った出典の目印は文字から外し、リンクはコードの直後に置く（私用領域の文字を見せない）
      else {
        agentRichMarks(part.slice(1, -1), function (seg) { code += seg; }, function (n) { marks.push(n); });
        el.textContent = code;
      }
      parent.appendChild(el);
      if (cite) marks.forEach(function (n) { parent.appendChild(cite(n)); });
      return;
    }
    agentRichMarks(part, function (seg) { parent.appendChild(document.createTextNode(seg)); },
      function (n) { if (cite) parent.appendChild(cite(n)); });
  });
}
// 出典の目印（OPEN 番号 CLOSE）で文字を区切り、文字は onText、番号は onMark へ出てきた順に渡す。目印の文字は渡さない
function agentRichMarks(text, onText, onMark) {
  String(text).split(AGENT_RICH_MARK_OPEN).forEach(function (seg, j) {
    var end = j ? seg.indexOf(AGENT_RICH_MARK_CLOSE) : -1;
    if (end > 0) onMark(Number(seg.slice(0, end)));
    if (end >= 0) seg = seg.slice(end + 1);
    if (seg) onText(seg);
  });
}
// 表の行をセルに分ける。エスケープした「\|」は区切りにせず、セルの中の「|」に戻す。行頭・行末の「|」は外枠として外す
var AGENT_RICH_BACKSLASH = String.fromCharCode(92);
function agentRichCells(line) {
  var s = line.trim(), cells = [], cell = '', closed = false;
  for (var i = 0; i < s.length; i++) {
    var ch = s.charAt(i);
    if (ch === AGENT_RICH_BACKSLASH && s.charAt(i + 1) === '|') { cell += '|'; i++; closed = false; continue; }
    if (ch === '|') { cells.push(cell); cell = ''; closed = true; continue; }
    cell += ch; closed = false;
  }
  if (!closed) cells.push(cell);
  if (s.charAt(0) === '|') cells.shift();
  return cells.length ? cells.map(function (c) { return c.trim(); }) : [''];
}
// 表の区切り行。「|」を1つ以上含むものだけ（単独の --- は区切り線として扱う）
var AGENT_RICH_TABLE_RULE = /^(?=[^|]*\|)\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
var AGENT_RICH_LIST = /^\s*(?:([-*+・•])|(\d{1,3})[.)])\s+(.*)$/;
// ブロックの形の判定。段落を終える判定（agentRichBlockStart）と描画（agentRichFragment）で同じものを使う
var AGENT_RICH_HEADING = /^(#{1,4})\s+(\S.*)$/, AGENT_RICH_HR = /^\s*([-*_])(\s*\1){2,}\s*$/, AGENT_RICH_QUOTE = /^\s*>/;
// CommonMark のコード囲み（先頭スペース 0〜3 個、``` または ~~~ の 3 連以上。``` の info string に ` は含めない）
var AGENT_RICH_FENCE_TICK = /^ {0,3}(`{3,})([^`\n]*)$/, AGENT_RICH_FENCE_TILDE = /^ {0,3}(~{3,})([^\n]*)$/;
function agentRichFenceOpen(line) {
  var m = AGENT_RICH_FENCE_TICK.exec(line) || AGENT_RICH_FENCE_TILDE.exec(line);
  if (!m) return null;
  var info = (m[2] || '').trim();
  return { ch: m[1].charAt(0), len: m[1].length, lang: info ? info.split(/\s+/)[0] : '' };
}
function agentRichFenceClose(line, fence) {
  var m = (fence.ch === '~' ? /^ {0,3}(~{3,})\s*$/ : /^ {0,3}(`{3,})\s*$/).exec(line);
  return !!(m && m[1].length >= fence.len);
}
function agentRichTableStart(line, next) { return line.indexOf('|') >= 0 && next != null && AGENT_RICH_TABLE_RULE.test(next); }
function agentRichBlockStart(line, next) {
  return !!agentRichFenceOpen(line) || AGENT_RICH_HEADING.test(line) || AGENT_RICH_HR.test(line) || AGENT_RICH_QUOTE.test(line)
    || AGENT_RICH_LIST.test(line) || agentRichTableStart(line, next);
}
// 引用（>）の入れ子はこの深さまで。それより深い > は外して本文として描く（読み込んだ長い履歴の多段の > で再帰が尽きない）
var AGENT_RICH_QUOTE_DEPTH = 8;
function agentRichFragment(text, cite, depth) {
  depth = depth || 0;
  var frag = document.createDocumentFragment(), lines = String(text || '').replace(/\r\n?/g, '\n').split('\n'), i = 0;
  function add(tag, cls) { var el = document.createElement(tag); if (cls) el.className = cls; frag.appendChild(el); return el; }
  while (i < lines.length) {
    var line = lines[i], next = lines[i + 1], m;
    if (!line.trim()) { i++; continue; }
    if ((m = agentRichFenceOpen(line))) {
      var fence = m, lang = m.lang, clines = []; i++;
      while (i < lines.length) {
        if (agentRichFenceClose(lines[i], fence)) { i++; break; }
        clines.push(lines[i++]);
      }
      var box = add('div', 'md-code'), head = document.createElement('div'); head.className = 'md-code-head';
      var langEl = document.createElement('span'); langEl.className = 'md-code-lang'; langEl.textContent = lang || 'code';
      var copyBtn = document.createElement('button'); copyBtn.type = 'button'; copyBtn.className = 'md-code-copy'; copyBtn.textContent = 'Copy';
      head.appendChild(langEl); head.appendChild(copyBtn); box.appendChild(head);
      var pre = document.createElement('pre'), codeEl = document.createElement('code'), rawCode = '', cmarks = [];
      agentRichMarks(clines.join('\n'), function (seg) { rawCode += seg; }, function (n) { cmarks.push(n); });
      codeEl.textContent = rawCode; pre.appendChild(codeEl); box.appendChild(pre);
      if (cite && cmarks.length) {
        var citeRow = document.createElement('div'); citeRow.className = 'md-code-cites';
        cmarks.forEach(function (n) { citeRow.appendChild(cite(n)); });
        box.appendChild(citeRow);
      }
      continue;
    }
    if ((m = AGENT_RICH_HEADING.exec(line))) { agentRichInline(add(m[1].length <= 2 ? 'h3' : 'h4', 'md-h'), m[2].replace(/\s+#+\s*$/, ''), cite); i++; continue; }
    if (AGENT_RICH_HR.test(line)) { add('hr', 'md-hr'); i++; continue; }
    if (agentRichTableStart(line, next)) {
      var wrap = add('div', 'md-table'), table = document.createElement('table'), head = agentRichCells(line);
      var thead = table.createTHead().insertRow();
      head.forEach(function (c) { var th = document.createElement('th'); agentRichInline(th, c, cite); thead.appendChild(th); });
      var tbody = table.createTBody(); i += 2;
      while (i < lines.length && lines[i].indexOf('|') >= 0 && lines[i].trim()) {
        var row = tbody.insertRow(), cells = agentRichCells(lines[i]);
        head.forEach(function (_, k) { agentRichInline(row.insertCell(), cells[k] || '', cite); });
        i++;
      }
      wrap.appendChild(table); continue;
    }
    if (AGENT_RICH_QUOTE.test(line)) {
      var quote = add('blockquote', 'md-quote'), qlines = [];
      var deepest = depth + 1 >= AGENT_RICH_QUOTE_DEPTH;
      while (i < lines.length && AGENT_RICH_QUOTE.test(lines[i])) qlines.push(lines[i++].replace(deepest ? /^(?:\s*>)+\s?/ : /^\s*>\s?/, ''));
      quote.appendChild(agentRichFragment(qlines.join('\n'), cite, depth + 1)); continue;
    }
    if ((m = AGENT_RICH_LIST.exec(line))) {
      var ordered = !!m[2], list = add(ordered ? 'ol' : 'ul', 'md-list'), item = null;
      if (ordered && m[2] !== '1') list.start = Number(m[2]);
      while (i < lines.length) {
        var lm = AGENT_RICH_LIST.exec(lines[i]);
        if (lm && !!lm[2] === ordered) { item = document.createElement('li'); agentRichInline(item, lm[3], cite); list.appendChild(item); i++; continue; }
        // 字下げした続きの行は直前の項目に改行で足す。空行・別の形の行で一覧を終える
        if (item && lines[i].trim() && /^\s{2,}\S/.test(lines[i]) && !lm) { item.appendChild(document.createElement('br')); agentRichInline(item, lines[i].trim(), cite); i++; continue; }
        break;
      }
      continue;
    }
    var p = add('p', 'md-p'), first = true;
    while (i < lines.length && lines[i].trim() && (first || !agentRichBlockStart(lines[i], lines[i + 1]))) {
      if (!first) p.appendChild(document.createElement('br'));
      agentRichInline(p, lines[i], cite); first = false; i++;
    }
  }
  return frag;
}
// 本文の要素に答えを描く。raw は出典（cleanAgentSources で検査する）。出典の番号は agentCiteLink のリンクにする
function renderAgentRich(body, text, raw, ja) {
  if (!body) return;
  if (body.agentRichTimer) { clearTimeout(body.agentRichTimer); body.agentRichTimer = 0; }
  // 出典の目印に使う私用領域の2文字が本文にあれば、同じ長さの置換文字にしておく（出典の位置を保ち、偽の [1]・文字の欠落を作らない）
  var data = raw ? cleanAgentSources(raw, text) : null, src = String(text || '').split(AGENT_RICH_MARK_OPEN).join(String.fromCharCode(0xFFFD)).split(AGENT_RICH_MARK_CLOSE).join(String.fromCharCode(0xFFFD));
  if (data) src = agentCitedText(src, data.marks, function (n) { return AGENT_RICH_MARK_OPEN + n + AGENT_RICH_MARK_CLOSE; });
  var cite = data ? function (n) {
    var a = agentCiteLink(data.items.find(function (row) { return row.n === n; }), n, ja);
    a.className = 'md-cite'; return a;
  } : null;
  body.classList.add('md');
  body.replaceChildren(agentRichFragment(src, cite));
  if (body.querySelectorAll) {
    body.querySelectorAll('.md-code-copy').forEach(function (btn) { btn.textContent = ja ? 'コピー' : 'Copy'; });
  }
}
// 受信中は描き直しを間引く（届くたびに全文を組み直すと、長い回答で重くなり、本文の選択も外れる）。
// 最後に届いた全文だけを AGENT_RICH_STREAM_MS ごとに描く。完了時の renderAgentRich が待ちを取り消す
var AGENT_RICH_STREAM_MS = 120;
function renderAgentRichSoon(body, text, ja) {
  if (!body) return;
  body.agentRichText = text;
  if (body.agentRichTimer) return;
  body.agentRichTimer = setTimeout(function () { body.agentRichTimer = 0; renderAgentRich(body, body.agentRichText, null, ja); }, AGENT_RICH_STREAM_MS);
}
// 共有画像・読み上げの通知に使う平文（記号を外し、表は「｜」で区切った行にする。フェンスコードの中身は記号を保つ）
function agentRichPlain(text) {
  var lines = String(text || '').replace(/\r\n?/g, '\n').split('\n'), out = [], inFence = null;
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i], m;
    if (inFence) {
      if (agentRichFenceClose(line, inFence)) { inFence = null; continue; }
      out.push(line);
      continue;
    }
    if ((m = agentRichFenceOpen(line))) { inFence = m; continue; }
    if (AGENT_RICH_TABLE_RULE.test(line)) continue;
    if (line.indexOf('|') >= 0 && /^\s*\|/.test(line)) line = agentRichCells(line).join(' ｜ ');
    out.push(line.replace(/^#{1,4}\s+/, '').replace(AGENT_RICH_HR, '').replace(/^(\s*)[-*+]\s+/, '$1・')
      .replace(/\*\*([^*\n]+?)\*\*/g, '$1').replace(/`([^`\n]+)`/g, '$1').replace(/^\s*>\s?/, ''));
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
// 共有用の本文と画像用の平文は、同じ出典付き本文から作る。
function agentReplyShare(item, ja) {
  var text = agentShareText(item.content, item.sources, ja);
  return { text: text, image: agentRichPlain(text) };
}
function agentShareCancelled(err) { return !!(err && (err.name === 'AbortError' || /cancel/i.test(String(err.message || '')))); }
// 共有画像は作るのに時間がかかり、その間に「押した直後」の扱いが切れると共有シートを開けない（NotAllowedError）。
// そのときは作った画像を取っておき、もう一度押してもらう（次は待たずに渡せる）。取っておくのは最後の1枚だけ
var agentShareReady = null;
function agentShareNeedsTap(err) { return !!(err && err.name === 'ShareNeedsTap'); }
function agentShareLater(text, file) {
  agentShareReady = { text: text, file: file };
  var err = new Error('share_needs_tap'); err.name = 'ShareNeedsTap'; return err;
}
function agentShareReadyFile(text) {
  var ready = agentShareReady;
  if (!ready || ready.text !== text) return null;
  agentShareReady = null; return ready.file;
}
// AGENT_RICH_END

// AGENT_SPEECH_BEGIN
// 統合人格の回答の操作列の共通部分（読み上げ設計書 4・5章）。トップページとアプリで同じ中身にする（テストで照合）。
function cleanSpeechSig(value) { return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) ? value : null; }
function cleanSpeechLang(value) { return typeof value === 'string' && /^[a-z]{2}$/.test(value) ? value : null; }
// 保存した回答の署名を確かめる。確認質問・短い返答で閉じた回答と、形の違う値は落とす
function cleanAgentSpeechItem(item) {
  if (!item || item.role !== 'assistant' || !('speech_sig' in item || 'speech_lang' in item)) return item;
  var out = Object.assign({}, item), sig = cleanSpeechSig(item.speech_sig), lang = cleanSpeechLang(item.speech_lang);
  delete out.speech_sig; delete out.speech_lang; delete out.speech_version; delete out.speech_mode;
  if (item.speech_version !== undefined && (item.speech_version !== 2 || !['normal', 'temporary'].includes(item.speech_mode))) return out;
  if (sig && item.closed !== true && !item.clarify) {
    out.speech_sig = sig; if (lang) out.speech_lang = lang;
    if (item.speech_version === 2) { out.speech_version = 2; out.speech_mode = item.speech_mode; }
  }
  return out;
}
// 新契約の音声はv2と宣言したモードが一致するときだけ使う。v1へ落としてキャッシュさせない。
function cleanAgentSpeechEvent(data, expectedMode) {
  if (!data || expectedMode && (data.sig_version !== 2 || data.conversation_mode !== expectedMode)) return {};
  if (data.sig_version === undefined && data.conversation_mode !== undefined) return {};
  return cleanAgentSpeechItem({ role: 'assistant', content: '', speech_sig: data.sig, speech_lang: data.lang,
    ...(data.sig_version !== undefined ? { speech_version: data.sig_version, speech_mode: data.conversation_mode } : {}) });
}
// AI の回答への絵文字のリアクション（以前の Good / Bad の評価を置き換えた）。Worker へは同じ形で絵文字を送る。
// よく使う6つを並べ、＋で全絵文字のカテゴリと検索を開く。統合人格の候補は固定の小さな一覧。
// 保存した値は文字列（旧データ）か { em, id, delete_token }。単一の絵文字だけを描く。good / bad は以前の評価の呼び名
// AGENT_EMOJI_CATALOG_BEGIN
// Generated by generate-magi-emoji.mjs. 一覧は「＋」を開いたときだけ読む。
var AGENT_EMOJI_ASSET = {"file":"magi-emoji-18.0-cldr49.json","unicode":"18.0","cldr":"49","count":3972,"sha256":"8046325c5ed3b0f4318365a4b9ce571cb3cc57dc2f241316ff501e00a0f51959"};
var AGENT_EMOJI_CATALOG = null;
// AGENT_EMOJI_CATALOG_END
var AGENT_REACTIONS_QUICK = ['👍', '❤️', '😂', '😮', '😢', '🙏'];
// 統合人格がプロンプトに付ける候補。利用者が選べる全一覧は別JSON。
var AGENT_REACTIONS = AGENT_REACTIONS_QUICK.concat(['🔥', '👏', '🤔', '😊', '🎉', '👀', '🙌', '✨', '💡', '💯', '😍', '😅', '🤯', '☕', '🎵', '💪', '👎']);
var AGENT_RATINGS = { good: '\u{1F44D}', bad: '\u{1F44E}' };
// 保存済みの札は一覧の通信を待たずに描く。文字列は単一の絵文字クラスタだけ受け付ける。
var agentEmojiSegmenter;
function agentEmojiValid(em) {
  if (typeof em !== 'string' || !em || em.length > 64) return false;
  if (!/^(?=[\s\S]*[\p{Extended_Pictographic}\p{Regional_Indicator}\u20E3\u{1F3FB}-\u{1F3FF}])[\p{Extended_Pictographic}\p{Emoji_Component}\uFE0F\u200D]+$/u.test(em)) return false;
  if (typeof Intl.Segmenter !== 'function') return AGENT_REACTIONS.indexOf(em) >= 0;
  if (!agentEmojiSegmenter) agentEmojiSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  return Array.from(agentEmojiSegmenter.segment(em)).length === 1;
}
function agentRatingOf(stored) {
  var em = typeof stored === 'string' ? stored : stored && stored.em;
  return agentEmojiValid(em) ? em : null;
}
// 絵文字の札（回答・カード・プロンプトの角）。文字は CSS で出し、本文の textContent（コピー・リアクションの送信）に混ぜない。
// animate なら弾むアニメーション（付けた・付けられた瞬間だけ。履歴の復元では動かさない）
function agentReactionBadge(host, cls, em, animate, label, own) {
  if (!host || !host.querySelector) return;
  own = own === undefined ? cls !== 'prompt-reaction' : own;
  host[own ? 'agentOwnReaction' : 'agentPromptReaction'] = agentRatingOf(em);
  host.querySelectorAll(':scope > .' + cls).forEach(function (badge) { badge.remove(); });
  var mine = host.agentOwnReaction, theirs = host.agentPromptReaction;
  var emojis = mine ? [mine] : [];
  if (theirs && theirs !== mine) emojis.push(theirs);
  emojis.forEach(function (emoji, index) {
    var selected = emoji === mine, count = selected && emoji === theirs ? 2 : 1;
    var badge = document.createElement('button'); badge.type = 'button'; badge.className = cls;
    badge.dataset.emoji = emoji; badge.dataset.count = count > 1 ? ' ' + count : '';
    badge.style.setProperty('--reaction-offset', (index * 52) + 'px');
    // Shinya Takeda だけの札（質問の角）も押せる。押すと同じ絵文字を自分のリアクションとして付け（「🤔 2」）、もう一度押すと取り消す
    badge.disabled = !selected && cls !== 'prompt-reaction';
    var names = selected ? tr('You', 'あなた') : '';
    if (emoji === theirs) names += (names ? '・' : '') + 'Shinya Takeda';
    var text = names + ' ' + emoji + (count > 1 ? ' ' + count : '');
    if (selected) {
      badge.setAttribute('aria-pressed', 'true');
      text += tr(' (click to remove)', '（クリック／タップで取り消し）');
    } else if (!badge.disabled) {
      badge.setAttribute('aria-pressed', 'false');
      text += tr(' (click to add the same reaction)', '（クリック／タップで同じリアクション）');
    }
    badge.title = text; badge.setAttribute('aria-label', text);
    if (animate && emoji === em) badge.classList.add('pop');
    host.appendChild(badge);
  });
  host.classList.toggle('has-reaction', !!emojis.length);
  if (animate && em) agentHaptic();
}
// プロンプトに続く回答を探す（旧形式のリアクション保存先との対応付け）。
function agentReactionTurn(bar) {
  var turn = bar.closest('.agent-turn'), user = bar.closest('.agent-user');
  if (!turn && user && user.nextElementSibling && user.nextElementSibling.classList.contains('agent-turn')) turn = user.nextElementSibling;
  return turn;
}
// スマホ（指の端末）だけ、軽く振動させる（絵文字が付いた瞬間・長押しのメニュー）。振動できない端末（iPhone の Web など）では何もしない
function agentHaptic(ms) {
  try {
    if (navigator.vibrate && window.matchMedia && window.matchMedia('(pointer: coarse)').matches) navigator.vibrate(ms || 12);
  } catch (_) {}
}
// 端末の「動きを減らす」設定がオンか
function agentReducedMotion() {
  return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}
// 回答の日時は、保存した at（agentValidAt）か、送ったときの時刻が入った mid の先頭（agentMidAt）から読む（使うのは agentPromptAt）
// 日時の下限（2024年）。読み込みの途中で呼ばれても使えるよう、変数ではなく関数で返す
function agentTimeFloor() { return Date.UTC(2024, 0, 1); }
// 保存した日時（ミリ秒）として使える値か。下限より前と、端末の時刻より1日以上先は捨てる
function agentValidAt(at) { return Number.isSafeInteger(at) && at > agentTimeFloor() && at < Date.now() + 864e5 ? at : null; }
// mid の先頭（m と36進8桁）から読んだ送信時刻。before 以降の時刻は捨てる
function agentMidAt(mid, before) {
  var m = typeof mid === 'string' ? /^m([0-9a-z]{8})/.exec(mid) : null, t = m ? parseInt(m[1], 36) : NaN;
  return t > agentTimeFloor() && t < before ? t : null;
}
// 操作列に収まる短い書き方（端末の時刻）。「今日 15:38」「昨日 15:38」「10/22(木) 15:38」「2025/10/22 15:38」、
// 英語は「Today 15:38」「Yesterday 15:38」「Oct 22, 15:38」「Oct 22, 2025, 15:38」。曜日まで書いた日時は title に出す
function agentReplyTimeText(at, ja, now) {
  var d = new Date(at), n = new Date(now), hm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  var days = Math.round((new Date(n.getFullYear(), n.getMonth(), n.getDate()) - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 864e5);
  if (days === 0) return (ja ? '今日 ' : 'Today ') + hm;
  if (days === 1) return (ja ? '昨日 ' : 'Yesterday ') + hm;
  var month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()] + ' ' + d.getDate();
  if (d.getFullYear() !== n.getFullYear()) return ja ? d.getFullYear() + '/' + (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hm : month + ', ' + d.getFullYear() + ', ' + hm;
  return ja ? (d.getMonth() + 1) + '/' + d.getDate() + '(' + '日月火水木金土'.charAt(d.getDay()) + ') ' + hm : month + ', ' + hm;
}
// ［もう一度］で送り直す質問（{ text, atts }）。文字と添付ファイルだけの質問は保存した本文から作る。画像付きの質問は保存したのが縮小版なので、
// この画面で送った原寸（lastSend = { mid, atts }。その回答の mid のときだけ）があるときに限る。送れなければ null
function agentRetryInput(user, mid, lastSend) {
  if (!user || user.role !== 'user') return null;
  var c = user.content, parts = typeof c === 'string' ? [{ type: 'text', text: c }] : Array.isArray(c) ? c : [];
  var text = parts.filter(function (p) { return p && p.type === 'text'; }).map(function (p) { return p.text; }).join('\n');
  // 添付ファイルは保存した文字から作り直す（送信時に本文を省いた古い添付は保存側に無い）
  var files = agentAttachDraftItems(parts);
  if (!parts.some(function (p) { return p && p.type === 'image_url'; })) return text.trim() || files.length ? { text: text, atts: files } : null;
  return lastSend && lastSend.mid === mid && lastSend.atts.length ? { text: text, atts: lastSend.atts.slice() } : null;
}
// 以下は統合人格の回答の操作列（評価のメニュー・［もう一度］・日時）。画面の agentLog・agentHistory・ICON_*・agentItemFor・
// reactionStoreFor・getReactionContext・(un)registerReaction・agentLastSend・agentClosed などを使う
// 評価・リアクションの見た目（value = 旧形式の 'good' | 'bad'、絵文字、又は null）
function showRating(bar, value, animate) {
  var em = value && (AGENT_RATINGS[value] || value);
  var btn = bar.querySelector('[data-act="rate"]');
  if (!btn) return;
  btn.classList.toggle('rated', !!em);
  var label = em ? tr('Reaction ' + em + ' (press to change)', 'リアクション ' + em + '（押すと変更）') : tr('React', 'リアクション');
  btn.title = label; btn.setAttribute('aria-label', label);
  var prompt = bar.dataset.target === 'prompt';
  agentReactionBadge(bar.closest && bar.closest('.agent-user, .agent-reply, .persona-card'), prompt ? 'prompt-reaction' : 'msg-reaction', em, animate, tr('Your reaction', 'あなたのリアクション'), true);
}
function closeRatePops(focus) {
  closeAgentHoverReactions(false);
  agentLog.querySelectorAll('.rate-pop').forEach(function (pop) {
    var btn = pop.parentElement.querySelector('[data-act="rate"]');
    pop.remove();
    if (btn) { btn.setAttribute('aria-expanded', 'false'); if (focus) btn.focus({ preventScroll: true }); }
  });
}
// リアクションのボタンの上に絵文字の候補を開く。いまのリアクションに印を付け、同じものを選ぶと取り消す
function openRatePop(btn, bar) {
  if (agentTemporary()) return;
  var open = bar.querySelector('.rate-pop');
  closeRatePops(false);
  if (open) return;
  var store = reactionStoreFor(bar), current = agentRatingOf(store && store[bar.dataset.target]);
  var pop = agentReactionPicker(current, bar);
  pop.classList.add('rate-pop');
  pop.style.left = btn.offsetLeft + 'px';
  bar.appendChild(pop); btn.setAttribute('aria-expanded', 'true');
  agentRevealReactionPicker(pop);
  pop.querySelector('button').focus({ preventScroll: true });
}
// PCは質問・回答を指すと6候補・＋・操作メニューを表示する。本文の位置は変えない。
var agentHoverReactions = null;
function closeAgentHoverReactions(focus) {
  var state = agentHoverReactions;
  if (!state) return false;
  agentHoverReactions = null; clearTimeout(state.timer);
  if (state.observer) state.observer.disconnect();
  if (state.button) state.button.setAttribute('aria-expanded', 'false');
  if (promptMenu && state.pop.contains(promptMenu.agentAnchor)) closePromptMenu();
  state.pop.remove();
  if (focus && state.button && state.button.isConnected) state.button.focus({ preventScroll: true });
  return true;
}
function deferAgentHoverReactionsClose() {
  var state = agentHoverReactions;
  if (!state) return;
  clearTimeout(state.timer);
  state.timer = setTimeout(function () {
    if (agentHoverReactions !== state || state.host.matches(':hover') || state.pop.matches(':hover') || state.pop.contains(document.activeElement) || promptMenu && state.pop.contains(promptMenu.agentAnchor)) return;
    closeAgentHoverReactions(false);
  }, 180);
}
function showAgentHoverReactions(host) {
  if (!host || !host.isConnected || host.matches('.streaming, .thinking') || agentEmojiDialog) return;
  // 開いたメニューまでの隙間で別の吹き出しを通っても、選んでいる操作を閉じない。
  if (promptMenu && agentHoverReactions && agentHoverReactions.pop.contains(promptMenu.agentAnchor)) return;
  var keyboardPop = agentLog.querySelector('.rate-pop');
  if (keyboardPop && keyboardPop.contains(document.activeElement)) return;
  if (agentHoverReactions && agentHoverReactions.host === host) { clearTimeout(agentHoverReactions.timer); return; }
  var bar = host.querySelector(':scope > .reaction-bar'), button = bar && bar.querySelector('[data-act="rate"]');
  // 一時チャットは評価を保存しないので絵文字は出さず、操作（コピー・モードを選んだ再生成など）の … だけを出す。
  // PC の回答は長押しで開かないので、ここで出さないと一時チャットで操作のメニューに届かない
  var temporary = agentTemporary();
  if (temporary ? !bar || !agentMenuItems(host, true).length : !button || button.hidden) return;
  if (temporary) button = null;
  closeRatePops(false);
  var pop;
  if (button) { var store = reactionStoreFor(bar); pop = agentReactionPicker(agentRatingOf(store && store[bar.dataset.target]), bar); }
  else { pop = document.createElement('div'); pop.className = 'react-picker'; pop.setAttribute('role', 'menu'); pop.setAttribute('aria-label', tr('Message actions', 'メッセージの操作')); }
  pop.classList.add('agent-hover-reactions');
  var divider = document.createElement('span'); divider.className = 'reaction-divider'; divider.setAttribute('role', 'separator');
  var actions = document.createElement('button'); actions.type = 'button'; actions.dataset.actions = 'true'; actions.innerHTML = ICON_PROMPT_MORE;
  actions.setAttribute('role', 'menuitem'); actions.setAttribute('aria-label', tr('Message actions', 'メッセージの操作')); actions.setAttribute('aria-haspopup', 'menu'); actions.setAttribute('aria-expanded', 'false');
  if (button) pop.append(divider);
  pop.append(actions);
  var state = { host: host, bar: bar, button: button, pop: pop, timer: 0 };
  agentHoverReactions = state;
  if (button) button.setAttribute('aria-expanded', 'true');
  function position() {
    if (!host.isConnected) { closeAgentHoverReactions(false); return; }
    // 会話欄の見えている範囲に収める。回答の上端が上に隠れていても、枠をヘッダーの操作（一時チャットなど）に重ねない
    var r = host.getBoundingClientRect(), log = agentLog.getBoundingClientRect(), view = magiLogViewport(agentLog);
    var left = Math.max(8, log.left + 4), right = Math.min(window.innerWidth - 8, log.right - 4);
    var top = Math.max(8, view.top + 4), bottom = Math.min(window.innerHeight - 8, view.bottom - 4);
    pop.style.maxWidth = Math.max(1, right - left) + 'px';
    var p = pop.getBoundingClientRect();
    pop.style.left = Math.max(left, Math.min(r.right - p.width - 4, right - p.width)) + 'px';
    var y = r.top - p.height + 10;
    if (host.classList.contains('agent-user') && y < top) y = r.bottom + 18;
    pop.style.top = Math.max(top, Math.min(y, bottom - p.height)) + 'px';
  }
  pop.addEventListener('pointerenter', function () { clearTimeout(state.timer); });
  pop.addEventListener('pointerleave', deferAgentHoverReactionsClose);
  pop.addEventListener('focusout', deferAgentHoverReactionsClose);
  pop.addEventListener('click', function (e) {
    e.stopPropagation(); var item = e.target.closest('button'); if (!item) return;
    if (item.dataset.actions) {
      if (promptMenu && promptMenu.agentAnchor === item) closePromptMenu();
      else openPromptMenu(host, item, e.detail === 0 ? 'key-toolbar' : 'toolbar');
      return;
    }
    if (item.dataset.more) { toggleReactionMore(item); return; }
    closeAgentHoverReactions(false);
    if (bar.isConnected) rateReply(bar, item.dataset.rate);
  });
  pop.addEventListener('keydown', function (e) {
    var list = Array.from(pop.querySelectorAll('button')), i = list.indexOf(document.activeElement);
    if (e.key === 'Escape') { e.preventDefault(); closeAgentHoverReactions(true); }
    else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault(); list[(i + (e.key === 'ArrowRight' ? 1 : list.length - 1)) % list.length].focus();
    }
  });
  document.body.appendChild(pop); position();
  if (typeof ResizeObserver === 'function') { state.observer = new ResizeObserver(position); state.observer.observe(host.closest('.agent-turn') || host); }
}
// 絵文字を選ぶ枠（PC の評価のメニューと、スマホの長押しのメニューで共用）。いまの絵文字に印を付ける。
// ＋ はカテゴリ・検索付きの全絵文字の選択画面を開く（送信先の操作列を保持する）。
function agentReactionPicker(current, bar) {
  var pop = document.createElement('div'); pop.className = 'react-picker'; pop.setAttribute('role', 'menu');
  pop.agentBar = bar; pop.agentCurrent = current;
  pop.setAttribute('aria-label', tr('React', 'リアクション'));
  function add(em, parent) {
    var item = document.createElement('button'); item.type = 'button'; item.dataset.rate = em; item.textContent = em;
    item.setAttribute('role', 'menuitemradio'); item.setAttribute('aria-checked', String(current === em));
    parent.appendChild(item);
  }
  AGENT_REACTIONS_QUICK.forEach(function (em) { add(em, pop); });
  var more = document.createElement('button'); more.type = 'button'; more.dataset.more = 'true'; more.textContent = '+';
  more.setAttribute('aria-label', tr('More reactions', 'ほかの絵文字')); more.setAttribute('aria-expanded', 'false');
  more.setAttribute('aria-haspopup', 'dialog');
  pop.appendChild(more);
  return pop;
}
function toggleReactionMore(btn) {
  var picker = btn.closest('.react-picker');
  if (picker && picker.agentBar) openAgentEmojiPicker(picker.agentBar, btn, picker.agentCurrent);
}
// 選択欄を見える位置に寄せる。操作列の欄は会話へスクロールし、上下もログの表示範囲に収める。
function agentRevealReactionPicker(box) {
  if (!box) return;
  if (box.classList.contains('prompt-menu')) {
    var r = box.getBoundingClientRect();
    if (r.bottom > window.innerHeight - 8) box.style.top = Math.max(8, window.innerHeight - 8 - r.height) + 'px';
  } else if (box.scrollIntoView) {
    box.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    if (box.classList.contains('rate-pop')) {
      var log = agentLog.getBoundingClientRect();
      var top = Math.max(8, log.top + 4), bottom = Math.min(window.innerHeight - 8, log.bottom - 4);
      box.style.maxHeight = Math.max(1, bottom - top) + 'px'; box.style.overflowY = 'auto';
      var r = box.getBoundingClientRect();
      box.style.top = (box.offsetTop + Math.max(top, Math.min(r.top, bottom - r.height)) - r.top) + 'px';
      box.style.bottom = 'auto';
    }
  }
}
// 全絵文字は必要時に静的JSONを取得する。検索・最近の履歴は端末内で処理し、検索語を通信へ渡さない。
var agentEmojiLoading = null;
function agentEmojiURL() {
  if (typeof APP_VERSION === 'string') return new URL('data/' + AGENT_EMOJI_ASSET.file, document.baseURI).href;
  var site = /^(?:tk\.st|www\.tk\.st|localhost|127\.0\.0\.1)$/.test(window.location.hostname) ? window.location.href : 'https://tk.st/';
  return new URL('/data/' + AGENT_EMOJI_ASSET.file, site).href;
}
async function agentEmojiDecode(text) {
  var bytes = new TextEncoder().encode(text);
  if (bytes.length > 2 * 1024 * 1024) throw new Error('emoji_data_size');
  var digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))).map(function (n) { return n.toString(16).padStart(2, '0'); }).join('');
  if (digest !== AGENT_EMOJI_ASSET.sha256) throw new Error('emoji_data_hash');
  var data = JSON.parse(text), seen = new Set();
  if (!data || data.schema !== 1 || data.unicode !== AGENT_EMOJI_ASSET.unicode || data.cldr !== AGENT_EMOJI_ASSET.cldr
      || !Array.isArray(data.emojis) || data.emojis.length !== AGENT_EMOJI_ASSET.count) throw new Error('emoji_data_version');
  data.emojis.forEach(function (row) {
    if (!Array.isArray(row) || row.length !== 5 || !agentEmojiValid(row[0]) || seen.has(row[0])
        || !Number.isInteger(row[1]) || row[1] < 0 || row[1] > 8
        || row.slice(2).some(function (s) { return typeof s !== 'string' || !s || s.length > 2000; })) throw new Error('emoji_data_row');
    seen.add(row[0]);
  });
  return data.emojis;
}
function loadAgentEmoji() {
  if (AGENT_EMOJI_CATALOG) return Promise.resolve(AGENT_EMOJI_CATALOG);
  if (agentEmojiLoading) return agentEmojiLoading;
  agentEmojiLoading = (async function () {
    var url = agentEmojiURL(), cache;
    try { if (typeof caches !== 'undefined') cache = await caches.open('magi-emoji-v1'); } catch (_) {}
    if (cache) {
      try {
        var hit = await cache.match(url);
        if (hit) { AGENT_EMOJI_CATALOG = await agentEmojiDecode(await hit.text()); return AGENT_EMOJI_CATALOG; }
      } catch (_) { try { await cache.delete(url); } catch (_) {} }
    }
    var ctrl = new AbortController(), timer = setTimeout(function () { ctrl.abort(); }, 10000);
    try {
      var response = await fetch(url, { signal: ctrl.signal, cache: 'no-cache', credentials: 'omit', redirect: 'error' });
      if (!response.ok) throw new Error('emoji_data_http');
      var text = await response.text(), rows = await agentEmojiDecode(text);
      if (cache) { try { await cache.put(url, new Response(text, { headers: { 'Content-Type': 'application/json; charset=utf-8' } })); } catch (_) {} }
      AGENT_EMOJI_CATALOG = rows; agentEmojiSearchRows = null;
      return rows;
    } finally { clearTimeout(timer); }
  })().finally(function () { agentEmojiLoading = null; });
  return agentEmojiLoading;
}
var AGENT_EMOJI_GROUPS = [
  ['Smileys & emotion', 'スマイル・気持ち', 'M8 14s1.5 2 4 2 4-2 4-2M8 9h.01M16 9h.01', true],
  ['People', '人', 'M7 21v-3a5 5 0 0 1 10 0v3M12 3a4 4 0 1 0 0 8 4 4 0 0 0 0-8'],
  ['Animals & nature', '動物・自然', 'M5 8C0 7 2 1 6 3l2 2a10 10 0 0 1 8 0l2-2c4-2 6 4 1 5a8 8 0 1 1-14 0ZM8 11h.01M16 11h.01M10 15q2-2 4 0l-2 2-2-2ZM12 17v2'],
  ['Food & drink', '食べ物・飲み物', 'M4 3v6a3 3 0 0 0 6 0V3M7 3v18M20 21V3c-5 2-5 9 0 9'],
  ['Travel & places', '旅行・場所', 'M4 21V5h10v16M8 9h2M8 13h2M8 17h2M14 11h6v10M2 21h20'],
  ['Activities', 'アクティビティ', 'm5 5 14 14M5 19 19 5M12 2v20M2 12h20', true],
  ['Objects', 'もの', 'M9 18h6M9 22h6M8 14a6 6 0 1 1 8 0c-1 1-1 2-1 4H9c0-2 0-3-1-4'],
  ['Symbols', '記号', 'M5 9h15M4 15h15M11 3 7 21M17 3l-4 18'],
  ['Flags', '旗', 'M5 22V3c5-3 9 3 14 0v12c-5 3-9-3-14 0'],
  ['Gestures', '手ぶり', 'M8 13V5a1.5 1.5 0 0 1 3 0v7-9a1.5 1.5 0 0 1 3 0v9-7a1.5 1.5 0 0 1 3 0v8-5a1.5 1.5 0 0 1 3 0v7c0 5-3 7-6 7-3 0-5-2-7-5l-3-4c-1-2 1-3 2-2l2 2']
];
// 肌色・表示用異体字を除いたキーで束ねる。複数人の別表現も黄色の親に戻す。
function agentEmojiBaseKey(em) {
  var key = em.replace(/[\u{1F3FB}-\u{1F3FF}\uFE0F]/gu, '');
  var aliases = { '🫱‍🫲': '🤝', '👩‍🤝‍👨': '👫', '👩‍🤝‍👩': '👭', '👨‍🤝‍👨': '👬', '🧑‍❤‍🧑': '💑', '🧑‍❤‍💋‍🧑': '💏',
    '🧑‍🐰‍🧑': '👯', '👩‍🐰‍👩': '👯‍♀', '👨‍🐰‍👨': '👯‍♂', '🧑‍🫯‍🧑': '🤼', '👩‍🫯‍👩': '🤼‍♀', '👨‍🫯‍👨': '🤼‍♂' };
  return aliases[key] || key;
}
function agentEmojiGestures(row) {
  // Unicodeの手・腕・からだ。人物のポーズや職業は「人」に残す。
  return row[1] === 1 && /^[\u{1F446}-\u{1F450}\u{1F590}\u{1F595}\u{1F596}\u{1F64C}\u{1F64F}\u{1F918}-\u{1F91F}\u{1F932}\u{1F933}\u{1F90C}\u{1F90F}\u{1FAF0}-\u{1FAFA}\u270A-\u270D\u261D\u{1F485}\u{1F4AA}\u{1F9B4}-\u{1F9B7}\u{1F9BB}\u{1F9BE}\u{1F9BF}\u{1F442}\u{1F443}\u{1F440}\u{1F441}\u{1F444}\u{1F445}\u{1F9E0}\u{1FAC0}-\u{1FAC1}\u{1FAE6}]/u.test(row[0]);
}
// 絵文字の索引。一覧を読み込んだ後に1回だけ作る（描画・検索の1打鍵ごと、最近・肌の色の表示のたびに全一覧を探さない）
// rows: 絵文字→行、bases: 黄色の親、families: 親のキー→肌の色を含む候補（一覧の順）、tones: 肌の色を選べる親のキー
var agentEmojiIndex = null;
function agentEmojiFamilyIndex() {
  if (agentEmojiIndex && agentEmojiIndex.catalog === AGENT_EMOJI_CATALOG) return agentEmojiIndex;
  var rows = new Map(), bases = new Map(), families = new Map(), tones = new Set();
  AGENT_EMOJI_CATALOG.forEach(function (row) {
    var key = agentEmojiBaseKey(row[0]);
    rows.set(row[0], row);
    if (families.has(key)) families.get(key).push(row); else families.set(key, [row]);
    if (!/[\u{1F3FB}-\u{1F3FF}]/u.test(row[0])) bases.set(key, row);
  });
  families.forEach(function (list, key) { if (list.length > 1) tones.add(key); });
  agentEmojiIndex = { catalog: AGENT_EMOJI_CATALOG, rows: rows, bases: bases, families: families, tones: tones };
  return agentEmojiIndex;
}
function agentEmojiFamilies(rows) {
  var bases = agentEmojiFamilyIndex().bases, families = new Map();
  rows.forEach(function (row) { var key = agentEmojiBaseKey(row[0]); if (bases.has(key)) families.set(key, bases.get(key)); });
  return Array.from(families.values());
}
var agentEmojiDialog = null, agentEmojiSearchRows = null;
function agentEmojiNormalize(text) {
  return String(text || '').normalize('NFKC').toLowerCase().replace(/\uFE0F/g, '')
    .replace(/[ァ-ヶ]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0x60); }).trim();
}
function agentEmojiSearch(query) {
  if (!agentEmojiSearchRows) agentEmojiSearchRows = AGENT_EMOJI_CATALOG.map(function (row) { return agentEmojiNormalize(row[0] + ' ' + row.slice(2).join(' ')); });
  var words = agentEmojiNormalize(query).split(/\s+/).filter(Boolean);
  return AGENT_EMOJI_CATALOG.filter(function (_, i) { return words.every(function (word) { return agentEmojiSearchRows[i].indexOf(word) >= 0; }); });
}
// 一覧に出す絵文字を選ぶ。検索とカテゴリは黄色の親に束ね、最近は選んだ形（肌の色を含む）のまま出す
function agentEmojiRows(query, selected, recent) {
  if (query) return agentEmojiFamilies(agentEmojiSearch(query));
  if (selected === 'recent') { var rows = agentEmojiFamilyIndex().rows; return recent.map(function (em) { return rows.get(em); }).filter(Boolean); }
  return agentEmojiFamilies(AGENT_EMOJI_CATALOG.filter(function (row) { return selected === '9' ? agentEmojiGestures(row) : row[1] === Number(selected) && (selected !== '1' || !agentEmojiGestures(row)); }));
}
function agentEmojiRecent() {
  try {
    var list = JSON.parse(localStorage.getItem('magi_emoji_recent') || '[]');
    return Array.isArray(list) ? list.filter(function (em, i) { return agentEmojiValid(em) && list.indexOf(em) === i; }).slice(0, 42) : [];
  } catch (_) { return []; }
}
function rememberAgentEmoji(em) {
  try { localStorage.setItem('magi_emoji_recent', JSON.stringify([em].concat(agentEmojiRecent().filter(function (old) { return old !== em; })).slice(0, 42))); agentSyncSoon(); } catch (_) {}
}
function closeAgentEmojiPicker(focus) {
  closeAgentHoverReactions(false);
  var state = agentEmojiDialog;
  if (!state) return false;
  agentEmojiDialog = null; state.cleanup(); state.dialog.close(); state.dialog.remove();
  if (focus) {
    var back = state.opener.isConnected ? state.opener : state.bar.querySelector('[data-act="rate"]');
    if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) {
      back = state.bar.closest('.agent-user, .agent-reply, .persona-card');
      if (back) back.tabIndex = -1;
    }
    if (back && back.isConnected) back.focus({ preventScroll: true });
  }
  return true;
}
function openAgentEmojiPicker(bar, opener, current) {
  if (agentTemporary() || !bar || !bar.isConnected) return;
  closeAgentEmojiPicker(false);
  var owner = reactionOwner(bar), recent = agentEmojiRecent(), selected = recent.length ? 'recent' : '0';
  var dialog = document.createElement('dialog'); dialog.className = 'emoji-dialog';
  dialog.setAttribute('aria-label', tr('Choose a reaction', '絵文字を選ぶ'));
  dialog.innerHTML = '<div class="emoji-handle" aria-hidden="true"></div><div class="emoji-search-row">'
    + '<label class="emoji-search-box"><svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/></svg>'
    + '<input type="search" class="emoji-search" maxlength="100" autocomplete="off" spellcheck="false"></label>'
    + '<button type="button" class="emoji-close" autofocus></button></div><div class="emoji-tabs" role="tablist"></div>'
    + '<div class="emoji-results" id="magi-emoji-results" role="tabpanel"><div class="emoji-result-head"><h2 id="magi-emoji-heading"></h2><span role="status" aria-live="polite" aria-atomic="true"></span></div>'
    + '<div class="emoji-grid" role="group"></div><p class="emoji-empty" hidden></p><button type="button" class="emoji-retry" hidden></button></div>';
  var search = dialog.querySelector('.emoji-search'), tabs = dialog.querySelector('.emoji-tabs'), grid = dialog.querySelector('.emoji-grid');
  var results = dialog.querySelector('.emoji-results'), heading = dialog.querySelector('h2'), count = dialog.querySelector('[role="status"]'), empty = dialog.querySelector('.emoji-empty');
  var retry = dialog.querySelector('.emoji-retry'); retry.textContent = tr('Try again', '再読み込み');
  search.setAttribute('aria-controls', 'magi-emoji-results'); results.setAttribute('aria-labelledby', 'magi-emoji-heading');
  search.placeholder = tr('Search', '検索'); search.setAttribute('aria-label', tr('Search all emoji', 'すべての絵文字を検索'));
  dialog.querySelector('.emoji-close').textContent = tr('Cancel', 'キャンセル');
  tabs.setAttribute('aria-label', tr('Emoji categories', '絵文字のカテゴリ'));
  function icon(path, circle) { return '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' + (circle ? '<circle cx="12" cy="12" r="9"/>' : '') + '<path d="' + path + '"/></svg>'; }
  function tab(id, en, ja, path, circle) {
    var b = document.createElement('button'); b.type = 'button'; b.dataset.category = id; b.setAttribute('role', 'tab');
    b.setAttribute('aria-controls', 'magi-emoji-results'); b.title = tr(en, ja); b.setAttribute('aria-label', b.title); b.innerHTML = icon(path, circle); tabs.appendChild(b);
  }
  tab('recent', 'Recent', '最近', 'M12 7v5l3 2', true);
  [0, 9, 1, 2, 3, 4, 5, 6, 7, 8].forEach(function (i) { var g = AGENT_EMOJI_GROUPS[i]; tab(String(i), g[0], g[1], g[2], g[3]); });
  function render() {
    if (!AGENT_EMOJI_CATALOG) return;
    var toneKeys = agentEmojiFamilyIndex().tones;
    closeTones(false);
    var query = search.value.trim(), rows = agentEmojiRows(query, selected, recent);
    heading.textContent = query ? tr('Search results', '検索結果') : selected === 'recent' ? tr('Recent', '最近') : tr(AGENT_EMOJI_GROUPS[Number(selected)][0], AGENT_EMOJI_GROUPS[Number(selected)][1]);
    count.textContent = tr(rows.length + ' emoji', rows.length + '件'); grid.setAttribute('aria-label', heading.textContent);
    tabs.querySelectorAll('button').forEach(function (b) { var active = b.dataset.category === selected; b.setAttribute('aria-selected', String(active)); b.tabIndex = active ? 0 : -1; });
    var frag = document.createDocumentFragment();
    // 検索とカテゴリは黄色の親に束ねて並べるので、肌の色を選んでいても親を選択中にする。最近は選んだ形のまま比べる
    var grouped = !!query || selected !== 'recent', currentKey = current ? agentEmojiBaseKey(current) : null;
    rows.forEach(function (row, i) {
      var b = document.createElement('button'); b.type = 'button'; b.className = 'emoji-option'; b.dataset.emoji = row[0]; b.textContent = row[0];
      b.title = tr(row[2], row[3]);
      if (toneKeys.has(agentEmojiBaseKey(row[0]))) { b.dataset.tones = 'true'; b.setAttribute('aria-haspopup', 'dialog'); b.title += tr(' — hold or right-click for skin tone', ' — 長押し・右クリックで肌の色'); }
      var pressed = grouped ? currentKey !== null && agentEmojiBaseKey(row[0]) === currentKey : current === row[0];
      b.setAttribute('aria-label', b.title); b.setAttribute('aria-pressed', String(pressed)); b.tabIndex = i ? -1 : 0; frag.appendChild(b);
    });
    grid.replaceChildren(frag); results.scrollTop = 0; empty.hidden = !!rows.length;
    empty.textContent = query ? tr('No emoji found. Try another word.', '絵文字が見つかりません。別の言葉で検索してください。') : tr('No recently used emoji yet.', '最近使った絵文字はまだありません。');
  }
  tabs.addEventListener('click', function (e) { var b = e.target.closest('button'); if (!b) return; selected = b.dataset.category; search.value = ''; render(); });
  tabs.addEventListener('keydown', function (e) {
    var list = Array.from(tabs.children), i = list.indexOf(document.activeElement), next;
    if (e.key === 'ArrowRight') next = (i + 1) % list.length;
    else if (e.key === 'ArrowLeft') next = (i + list.length - 1) % list.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = list.length - 1;
    if (next !== undefined) { e.preventDefault(); list[next].click(); list[next].focus(); list[next].scrollIntoView({ block: 'nearest', inline: 'nearest' }); }
  });
  grid.addEventListener('keydown', function (e) {
    var list = Array.from(grid.children), i = list.indexOf(document.activeElement), cols = getComputedStyle(grid).gridTemplateColumns.split(' ').length, next;
    if (e.key === 'ArrowRight') next = i + 1;
    else if (e.key === 'ArrowLeft') next = i - 1;
    else if (e.key === 'ArrowDown') next = i + cols;
    else if (e.key === 'ArrowUp') next = i - cols;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = list.length - 1;
    if (next !== undefined && list.length) { e.preventDefault(); next = Math.max(0, Math.min(list.length - 1, next)); list[i].tabIndex = -1; list[next].tabIndex = 0; list[next].focus(); }
  });
  var tonePanel = null, toneAnchor = null, holdTimer, holdStart, suppressClick = false;
  function closeTones(focus) {
    clearTimeout(holdTimer);
    if (tonePanel) { tonePanel.remove(); tonePanel = null; }
    if (toneAnchor) { toneAnchor.setAttribute('aria-expanded', 'false'); if (focus && toneAnchor.isConnected) toneAnchor.focus(); }
    toneAnchor = null;
  }
  function choose(em) {
    closeAgentEmojiPicker(true);
    if (!bar.isConnected || currentSessionId !== owner.sessionId || reactionOwner(bar).mid !== owner.mid) return;
    rateReply(bar, em);
  }
  function showTones(button, keyboard) {
    if (!button || !button.dataset.tones) return;
    closeTones(false); toneAnchor = button; button.setAttribute('aria-expanded', 'true');
    tonePanel = document.createElement('div'); tonePanel.className = 'emoji-tones'; tonePanel.setAttribute('role', 'dialog');
    tonePanel.setAttribute('aria-label', tr('Skin tone', '肌の色'));
    (agentEmojiFamilyIndex().families.get(agentEmojiBaseKey(button.dataset.emoji)) || []).forEach(function (row) {
      var option = document.createElement('button'); option.type = 'button'; option.className = 'emoji-option'; option.textContent = row[0];
      option.setAttribute('aria-label', tr(row[2], row[3])); option.setAttribute('aria-pressed', String(current === row[0]));
      option.addEventListener('click', function () { choose(row[0]); }); tonePanel.appendChild(option);
    });
    dialog.appendChild(tonePanel);
    var r = button.getBoundingClientRect(), d = dialog.getBoundingClientRect(), h = tonePanel.offsetHeight;
    tonePanel.style.left = Math.max(8, Math.min(r.left - d.left - 12, dialog.clientWidth - tonePanel.offsetWidth - 8)) + 'px';
    tonePanel.style.top = Math.max(8, Math.min(r.top - d.top - h - 8 < 8 ? r.bottom - d.top + 8 : r.top - d.top - h - 8, dialog.clientHeight - h - 8)) + 'px';
    if (keyboard) tonePanel.firstElementChild.focus();
  }
  grid.addEventListener('contextmenu', function (e) { var b = e.target.closest('[data-tones]'); if (b) { e.preventDefault(); showTones(b, false); } });
  grid.addEventListener('pointerdown', function (e) {
    suppressClick = false; clearTimeout(holdTimer);
    var b = e.target.closest('[data-tones]'); if (!b || e.button !== 0) return;
    holdStart = { x: e.clientX, y: e.clientY };
    holdTimer = setTimeout(function () { suppressClick = true; showTones(b, false); }, 450);
  });
  grid.addEventListener('pointermove', function (e) { if (holdStart && Math.hypot(e.clientX - holdStart.x, e.clientY - holdStart.y) > 10) clearTimeout(holdTimer); });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach(function (name) { grid.addEventListener(name, function () { clearTimeout(holdTimer); }); });
  grid.addEventListener('keydown', function (e) { if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) { e.preventDefault(); showTones(e.target.closest('[data-tones]'), true); } });
  var toneClosedByDown = false, handle = dialog.querySelector('.emoji-handle'), sheetDrag = null, suppressSheetClick = false;
  function isEmojiSheet() { return !!(handle && getComputedStyle(handle).display !== 'none'); }
  function emojiTouchEnded(e, id) { return !e.changedTouches || Array.prototype.some.call(e.changedTouches, function (t) { return t.identifier === id; }); }
  function endEmojiDrag(timeStamp, cancelled) {
    var state = sheetDrag; sheetDrag = null;
    if (!state || state.axis !== 'y') return;
    suppressSheetClick = true; setTimeout(function () { suppressSheetClick = false; }, 350);
    var recent = ((timeStamp || Date.now()) - state.lastT) < 100;
    if (!cancelled && (state.dy > Math.min(80, state.h * 0.25) || (recent && state.vy > 0.35 && state.dy > 24))) {
      closeAgentEmojiPicker(true); return;
    }
    if (agentReducedMotion()) { dialog.style.transition = ''; dialog.style.transform = ''; return; }
    dialog.style.transition = 'transform 180ms cubic-bezier(0.22, 1, 0.36, 1)';
    dialog.style.transform = '';
    setTimeout(function () { if (!sheetDrag) dialog.style.transition = ''; }, 200);
  }
  dialog.addEventListener('pointerdown', function (e) {
    toneClosedByDown = false;
    if (tonePanel && !tonePanel.contains(e.target) && e.target !== toneAnchor) { closeTones(false); toneClosedByDown = true; return; }
    if (sheetDrag || e.pointerType === 'mouse' || e.isPrimary === false || e.button > 0 || !isEmojiSheet() || tonePanel) return;
    if (results.contains(e.target) || (e.target.closest && e.target.closest('input, button'))) return;
    var r = dialog.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) return;
    sheetDrag = { mode: 'pointer', id: e.pointerId, x0: e.clientX, y0: e.clientY, lastY: e.clientY, lastT: e.timeStamp || Date.now(), vy: 0, dy: 0, h: dialog.offsetHeight || 400, axis: null };
  });
  dialog.addEventListener('pointermove', function (e) {
    if (!sheetDrag || sheetDrag.mode !== 'pointer' || e.pointerId !== sheetDrag.id) return;
    var dx = e.clientX - sheetDrag.x0, dy = e.clientY - sheetDrag.y0;
    if (!sheetDrag.axis) {
      if (Math.hypot(dx, dy) < 10) return;
      if (Math.abs(dx) >= Math.abs(dy) || dy <= 0) { sheetDrag = null; return; }
      sheetDrag.axis = 'y'; dialog.style.transition = 'none';
      if (dialog.setPointerCapture) { try { dialog.setPointerCapture(e.pointerId); } catch (_) {} }
    }
    var now = e.timeStamp || Date.now(), dt = Math.max(1, now - sheetDrag.lastT);
    sheetDrag.vy = (e.clientY - sheetDrag.lastY) / dt; sheetDrag.lastY = e.clientY; sheetDrag.lastT = now;
    sheetDrag.dy = Math.max(0, dy);
    dialog.style.transform = 'translateY(' + sheetDrag.dy + 'px)';
  });
  dialog.addEventListener('pointerup', function (e) { if (sheetDrag && sheetDrag.mode === 'pointer' && e.pointerId === sheetDrag.id) endEmojiDrag(e.timeStamp, false); });
  dialog.addEventListener('pointercancel', function (e) { if (sheetDrag && sheetDrag.mode === 'pointer' && e.pointerId === sheetDrag.id) endEmojiDrag(e.timeStamp, true); });
  results.addEventListener('touchstart', function (e) {
    if (sheetDrag || !isEmojiSheet() || tonePanel || e.touches.length !== 1 || results.scrollTop > 0) return;
    var t = e.touches[0];
    sheetDrag = { mode: 'touch', id: t.identifier, x0: t.clientX, y0: t.clientY, lastY: t.clientY, lastT: e.timeStamp || Date.now(), vy: 0, dy: 0, h: dialog.offsetHeight || 400, axis: null };
  }, { passive: true });
  results.addEventListener('touchmove', function (e) {
    if (!sheetDrag || sheetDrag.mode !== 'touch') return;
    var t = Array.prototype.find.call(e.touches, function (x) { return x.identifier === sheetDrag.id; });
    if (!t) return;
    var dx = t.clientX - sheetDrag.x0, dy = t.clientY - sheetDrag.y0;
    if (!sheetDrag.axis) {
      if (Math.hypot(dx, dy) < 10) return;
      if (Math.abs(dx) >= Math.abs(dy) || dy <= 0 || results.scrollTop > 0) { sheetDrag = null; return; }
      sheetDrag.axis = 'y'; dialog.style.transition = 'none';
    }
    if (e.cancelable) e.preventDefault();
    var now = e.timeStamp || Date.now(), dt = Math.max(1, now - sheetDrag.lastT);
    sheetDrag.vy = (t.clientY - sheetDrag.lastY) / dt; sheetDrag.lastY = t.clientY; sheetDrag.lastT = now;
    sheetDrag.dy = Math.max(0, dy);
    dialog.style.transform = 'translateY(' + sheetDrag.dy + 'px)';
  }, { passive: false });
  results.addEventListener('touchend', function (e) { if (sheetDrag && sheetDrag.mode === 'touch' && emojiTouchEnded(e, sheetDrag.id)) endEmojiDrag(e.timeStamp, false); }, { passive: true });
  results.addEventListener('touchcancel', function (e) { if (sheetDrag && sheetDrag.mode === 'touch' && emojiTouchEnded(e, sheetDrag.id)) endEmojiDrag(e.timeStamp, true); }, { passive: true });
  results.addEventListener('scroll', function () { closeTones(false); });
  grid.addEventListener('click', function (e) {
    if (suppressClick) { suppressClick = false; return; }
    var b = e.target.closest('[data-emoji]'); if (b) choose(b.dataset.emoji);
  });
  var timer;
  search.addEventListener('input', function () { clearTimeout(timer); timer = setTimeout(render, 70); });
  dialog.querySelector('.emoji-close').addEventListener('click', function () { closeAgentEmojiPicker(true); });
  dialog.addEventListener('cancel', function (e) { e.preventDefault(); if (tonePanel) closeTones(true); else closeAgentEmojiPicker(true); });
  dialog.addEventListener('click', function (e) {
    e.stopPropagation();
    if (suppressSheetClick) { suppressSheetClick = false; return; }
    if (toneClosedByDown) { toneClosedByDown = false; return; }
    if (e.target !== dialog) return;
    var r = dialog.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) closeAgentEmojiPicker(true);
  });
  function load() {
    results.setAttribute('aria-busy', 'true'); retry.hidden = true;
    heading.textContent = tr('Emoji', '絵文字'); count.textContent = tr('Loading…', '読み込み中…');
    empty.hidden = false; empty.textContent = tr('Loading emoji…', '絵文字を読み込んでいます…');
    tabs.querySelectorAll('button').forEach(function (b) { b.disabled = true; });
    loadAgentEmoji().then(function () {
      if (!agentEmojiDialog || agentEmojiDialog.dialog !== dialog) return;
      results.setAttribute('aria-busy', 'false');
      tabs.querySelectorAll('button').forEach(function (b) { b.disabled = false; });
      render();
    }).catch(function () {
      if (!agentEmojiDialog || agentEmojiDialog.dialog !== dialog) return;
      results.setAttribute('aria-busy', 'false'); count.textContent = ''; retry.hidden = false;
      empty.textContent = tr('Could not load emoji. Check your connection and try again.', '絵文字を読み込めませんでした。通信状態を確認して再読み込みしてください。');
    });
  }
  retry.addEventListener('click', load);
  function viewport() {
    var v = window.visualViewport;
    dialog.style.setProperty('--emoji-available', (v ? v.height : window.innerHeight) + 'px');
    dialog.style.setProperty('--emoji-bottom', Math.max(0, window.innerHeight - (v ? v.height + v.offsetTop : window.innerHeight)) + 'px');
  }
  closePromptMenu(); closeRatePops(false);
  agentEmojiDialog = { dialog: dialog, opener: opener, bar: bar, cleanup: function () {
    clearTimeout(timer); closeTones(false); if (window.visualViewport) window.visualViewport.removeEventListener('resize', viewport); window.removeEventListener('resize', viewport);
  } };
  if (window.visualViewport) window.visualViewport.addEventListener('resize', viewport);
  window.addEventListener('resize', viewport); viewport(); document.body.appendChild(dialog); dialog.showModal(); load();
  if (!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches)) search.focus({ preventScroll: true });
}
// リアクションを付ける・付け替える・取り消す。付いているもの（以前の評価を含む）は消せてから次を付ける。
// value は絵文字（以前の呼び名 good / bad も受ける）。同じものを選ぶと取り消す
async function rateReply(bar, value) {
  value = AGENT_RATINGS[value] || value;
  if (!agentEmojiValid(value)) return;
  if (agentTemporary()) return;
  // 生成中の回答・人格の意見は評価しない（途中の本文のまま送られる。操作列はマウスでは押せないが、キーボードでは届く）
  var rated = bar.closest('.agent-reply, .persona-card');
  if (rated && rated.matches('.streaming, .thinking')) return;
  if (bar.dataset.target === 'prompt') {
    // 自分の質問への反応は会話とともに端末に保存する。回答の評価APIには送らない。
    var prompts = reactionStoreFor(bar);
    if (!prompts) return;
    var next = agentRatingOf(prompts.prompt) === value ? null : value;
    if (next) { prompts.prompt = { em: next }; rememberAgentEmoji(next); }
    else delete prompts.prompt;
    showRating(bar, next, !!next); persistReactions(); return;
  }
  if (bar.dataset.removing === 'true') return;
  var ctx = getReactionContext(bar), store = reactionStoreFor(bar), current = store && store[ctx.target], owner = reactionOwner(bar);
  if (current) {
    bar.dataset.removing = 'true';
    try {
      if (!await unregisterReaction(bar, ctx.target)) { renderAgentError({ message: tr('Could not change the reaction. Please try again.', 'リアクションを変更できませんでした。もう一度お試しください。'), code: 'reaction_remove_failed' }); return; }
    } finally { delete bar.dataset.removing; }
    if (agentTemporary() || currentSessionId !== owner.sessionId || bar.isConnected === false) return;
    showRating(bar, null);
    if (agentRatingOf(current) === value) return;
  }
  rememberAgentEmoji(value);
  showRating(bar, value, true);
  registerReaction(bar, ctx.target, value, ctx);
}
// 日時の欄を書く。「今日」「昨日」は日付が変わると変わるので、画面に戻ったときと新しい回答が届いたときにも書き直す
function writeReplyTime(time, at) {
  var ja = document.documentElement.lang === 'ja';
  time.textContent = agentReplyTimeText(at, ja, Date.now());
  time.title = new Date(at).toLocaleString(ja ? 'ja-JP' : 'en-US', { dateStyle: 'full', timeStyle: 'short' });
}
function refreshReplyTimes() {
  agentLog.querySelectorAll('.agent-started time[datetime]').forEach(function (t) { var at = Date.parse(t.dateTime); if (at) writeReplyTime(t, at); });
}
// ［もう一度］で送る内容（{ text, atts, mid（置き換える回答） }）。会話の最後の回答で、閉じていない会話のときだけ。送れなければ null
function agentRetryFor(btn) {
  var item = agentItemFor(btn);
  if (!item || item !== agentHistory[agentHistory.length - 1] || item.closed || item.clarify || agentClosed) return null;
  var again = agentRetryInput(agentHistory[agentHistory.length - 2], item.mid, agentLastSend);
  return again && { text: again.text, atts: again.atts, mid: item.mid };
}
function syncRetryButtons() {
  agentLog.querySelectorAll('.reply-bar [data-act="retry"]').forEach(function (btn) { btn.hidden = !agentRetryFor(btn); });
}
// ［もう一度］で置き換える往復（回答の mid と、その直前の質問）。履歴の項目と画面の要素を、そのときの状態から探す
function agentRetryPair(mid) {
  var at = mid ? agentHistory.findIndex(function (it) { return it.role === 'assistant' && it.mid === mid; }) : -1;
  return at > 0 && agentHistory[at - 1].role === 'user' ? [agentHistory[at - 1], agentHistory[at]] : [];
}
function agentRetryEls(mid) {
  var turn = mid ? Array.prototype.find.call(agentLog.querySelectorAll('.agent-turn'), function (t) { return t.dataset.mid === mid; }) : null;
  var user = turn && turn.previousElementSibling;
  return turn ? (user && user.classList.contains('agent-user') ? [user, turn] : [turn]) : [];
}
// 出典のドメイン（www. を除く）と、アイコンの無い出典に出す頭文字の丸。色はドメインから決める
function agentSourceDomain(url) { try { return new URL(url).hostname.replace(/^www\./, ''); } catch (_) { return ''; } }
function agentSourceBadge(item) {
  var domain = agentSourceDomain(item.url), hue = 0;
  for (var i = 0; i < domain.length; i++) hue = (hue * 31 + domain.charCodeAt(i)) % 360;
  // 国際化ドメイン（xn--）は表示用の文字に戻せないので、題名の頭文字を使う
  var seed = domain && domain.indexOf('xn--') !== 0 ? domain : String(item.title || '?');
  return { letter: (Array.from(seed.trim())[0] || '?').toUpperCase(), color: 'hsl(' + hue + ' 42% 40%)' };
}
function agentSourceIconEl(item) {
  if (item.icon) {
    var img = document.createElement('img');
    img.className = 'src-icon'; img.src = item.icon; img.alt = ''; img.width = 16; img.height = 16;
    return img;
  }
  var badge = agentSourceBadge(item), span = document.createElement('span');
  span.className = 'src-icon src-letter'; span.textContent = badge.letter; span.style.background = badge.color;
  span.setAttribute('aria-hidden', 'true');
  return span;
}
// 出典の一覧の1行（アイコン・題名・ドメイン）。新しいタブで開く
function agentSourceRowEl(item) {
  var a = document.createElement('a');
  a.className = 'src-row'; a.href = item.url; a.target = '_blank'; a.rel = 'noopener noreferrer';
  var text = document.createElement('span'); text.className = 'src-text';
  var title = document.createElement('span'); title.className = 'src-title'; title.textContent = item.title;
  var domain = document.createElement('span'); domain.className = 'src-domain'; domain.textContent = agentSourceDomain(item.url);
  text.appendChild(title); text.appendChild(domain);
  a.appendChild(agentSourceIconEl(item)); a.appendChild(text);
  return a;
}
// 操作列の［出典］の中身（アイコンを最大3つ重ね、「出典」と書く）。出典が無ければ隠す
function renderAgentSourceButton(btn, text, raw, ja) {
  var data = cleanAgentSources(raw, text);
  btn.hidden = !data; btn.replaceChildren();
  if (!data) return null;
  var icons = document.createElement('span'); icons.className = 'src-icons';
  data.items.slice(0, 3).forEach(function (item) { icons.appendChild(agentSourceIconEl(item)); });
  var label = document.createElement('span'); label.textContent = ja ? '出典' : 'Sources';
  btn.appendChild(icons); btn.appendChild(label);
  btn.setAttribute('aria-expanded', 'false');
  btn.setAttribute('aria-label', (ja ? '出典（' : 'Sources (') + data.items.length + (ja ? '件）' : ')'));
  return data;
}
// 共有する文。本文（出典の [n] 入り。コピーと同じ）と出典の一覧で、会話の URL は付けない
function agentShareText(text, raw, ja) {
  var data = cleanAgentSources(raw, text);
  if (!data) return text;
  var out = agentCitedText(text, data.marks) + '\n\n' + (ja ? '出典' : 'Sources');
  data.items.forEach(function (item) { out += '\n[' + item.n + '] ' + item.title + '\n' + item.url; });
  return out;
}
// 読み上げ（設計§5.6）。<audio> は画面に1つだけで、区切りを順に取り、鳴らしている間に次を取る。
// 音声は Blob の URL で鳴らし、使い終わったら解放する（端末に保存しない）。hooks.state(btn, 'idle'|'loading'|'playing')、
// hooks.notice(btn, code) で画面に知らせる
function createAgentSpeech(api, hooks) {
  var audio = null, run = null;
  // 1サンプルの無音の WAV。iPhone は利用者の操作の中で一度鳴らした要素なら、その後も続けて鳴らせる
  function silence() {
    var b = new ArrayBuffer(46), v = new DataView(b);
    var put = function (at, t) { for (var i = 0; i < t.length; i++) v.setUint8(at + i, t.charCodeAt(i)); };
    put(0, 'RIFF'); v.setUint32(4, 38, true); put(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, 8000, true); v.setUint32(28, 16000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); put(36, 'data'); v.setUint32(40, 2, true);
    return URL.createObjectURL(new Blob([b], { type: 'audio/wav' }));
  }
  function drop(r, url) { var at = r.urls.indexOf(url); if (at >= 0) { r.urls.splice(at, 1); URL.revokeObjectURL(url); } }
  function stop() {
    var r = run;
    if (!r) return;
    run = null; r.ctrl.abort();
    if (audio) { audio.pause(); audio.removeAttribute('src'); }
    r.urls.splice(0).forEach(function (url) { URL.revokeObjectURL(url); });
    hooks.state(r.btn, 'idle');
  }
  // 1つの区切りの取得はこの時間で打ち切る（応答が止まると、読み込み中のまま押し直すまで戻らない）
  var SPEECH_PART_MS = 45000;
  function fetchPart(r, i) {
    var ctrl = new AbortController(), timedOut = false;
    var timer = setTimeout(function () { timedOut = true; ctrl.abort(); }, SPEECH_PART_MS);
    function relay() { ctrl.abort(); }
    if (r.ctrl.signal.aborted) ctrl.abort(); else r.ctrl.signal.addEventListener('abort', relay, { once: true });
    function settle() { clearTimeout(timer); r.ctrl.signal.removeEventListener('abort', relay); }
    return fetch(api, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ctrl.signal,
      body: JSON.stringify(Object.assign({ text: r.text, sig: r.sig, part: i }, r.lang ? { lang: r.lang } : {}, r.contract)) })
      .then(function (res) {
        if (!res.ok) return res.json().catch(function () { return null; }).then(function (j) {
          var err = new Error('speech_failed'); err.code = j && j.error && typeof j.error.code === 'string' ? j.error.code : 'http_' + res.status; throw err;
        });
        var n = Number(res.headers.get('X-Speech-Parts'));
        if (Number.isInteger(n) && n > 0 && n <= 30) r.total = n;
        return res.blob();
      })
      .then(function (blob) {
        if (run !== r) throw new Error('speech_stopped');
        var url = URL.createObjectURL(blob); r.urls.push(url); return url;
      })
      .then(function (url) { settle(); return url; }, function (err) {
        settle();
        if (timedOut) { var late = new Error('speech_timeout'); late.code = 'speech_timeout'; throw late; }
        throw err;
      });
  }
  // url の再生の終わりを待つ。前の音（最初に鳴らす無音）の遅れて届いた ended では終わりにしない
  function ended(r, url) {
    return new Promise(function (resolve, reject) {
      function done() { if (audio.currentSrc && audio.currentSrc !== url) return; off(); resolve(); }
      function abort() { off(); resolve(); }
      function fail() { if (audio.currentSrc && audio.currentSrc !== url) return; off(); var err = new Error('speech_audio'); err.code = 'speech_audio'; reject(err); }
      function off() { audio.removeEventListener('ended', done); audio.removeEventListener('error', fail); r.ctrl.signal.removeEventListener('abort', abort); }
      audio.addEventListener('ended', done); audio.addEventListener('error', fail); r.ctrl.signal.addEventListener('abort', abort);
    });
  }
  async function play(r) {
    var next = fetchPart(r, 0), i = 0;
    try {
      while (run === r) {
        var url = await next;
        if (run !== r) return;
        // 鳴らしている間に次の区切りを取る（取り終わっていれば途切れずにつながる）
        next = i + 1 < r.total ? fetchPart(r, i + 1) : null;
        if (next) next.catch(function () {});
        audio.src = url;
        var playing = ended(r, url);
        await audio.play();
        if (run !== r) return;
        hooks.state(r.btn, 'playing');
        await playing;
        if (run !== r) return;
        drop(r, url);
        if (!next) { stop(); return; }
        i++;
      }
    } catch (err) {
      if (run !== r) return;
      var btn = r.btn;
      stop();
      hooks.notice(btn, err && err.code || 'speech_failed');
    }
  }
  return {
    // 同じボタンをもう一度押すと止める。別の回答を押したら前を止めて、新しい回答を区切り 0 から読む
    toggle: function (btn, text, sig, lang, contract) {
      var same = run && run.btn === btn;
      stop();
      if (same) return;
      if (!audio) audio = new Audio();
      var r = run = { btn: btn, text: text, sig: sig, lang: lang, contract: contract || {}, ctrl: new AbortController(), urls: [], total: 1 };
      var unlock = silence(); r.urls.push(unlock);
      audio.src = unlock;
      var p = audio.play(); if (p && p.catch) p.catch(function () {});
      hooks.state(btn, 'loading');
      play(r);
    },
    stop: stop,
    active: function () { return run ? run.btn : null; },
  };
}
// AGENT_SPEECH_END

// AGENT_TRANSPORT_BEGIN
// 回答の受信（読み上げ設計§6.3）。通信を溜めるプロキシの下でも少しずつ届くよう WebSocket で受け、開く前に失敗したら SSE に切り替える。
// 受けたイベントは SSE の文字列に組み直して Response の本文にし、今の parseSSE・まとめて届いたときの再生・保存をそのまま使う。
// 開いて要求を送った後に切れたら SSE で送り直さない（Worker が回数を数えて AI を呼び始めているかもしれない）。トップページとアプリで同じ中身
var AGENT_WS_OPEN_MS = 5000;
// 開く前の失敗が1回あったら、その画面を閉じるまで SSE を使う
var agentSSEOnly = false; // 保存が禁止されていても、この画面では切り替えを保持する
function agentPreferSSE(remember) {
  if (remember) agentSSEOnly = true;
  try {
    if (remember) sessionStorage.setItem('magi_transport', 'sse');
    agentSSEOnly = agentSSEOnly || sessionStorage.getItem('magi_transport') === 'sse';
  } catch (_) {}
  return agentSSEOnly;
}
function agentSocketUrl(api) { return api.replace(/^http/, 'ws').replace(/\/magi2\/chat$/, '/magi2/ws'); }
function openAgentChat(api, body, signal) {
  function sse() { return fetch(api, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body, signal: signal }); }
  if (typeof WebSocket !== 'function' || agentPreferSSE(false)) return sse();
  if (signal && signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  return new Promise(function (resolve, reject) {
    var ws, opened = false, settled = false, timer = null, controller = null;
    function aborted() { return new DOMException('Aborted', 'AbortError'); }
    function stop() {
      try { if (ws.readyState === 1) ws.send('{"type":"stop"}'); } catch (_) {}
      try { ws.close(1000); } catch (_) {}
    }
    function onAbort() {
      stop();
      if (!settled) { settled = true; clearTimeout(timer); reject(aborted()); }
      else if (controller) { try { controller.error(aborted()); } catch (_) {} }
    }
    function fallback() {
      if (settled) return;
      settled = true; clearTimeout(timer);
      try { ws.close(); } catch (_) {}
      if (signal) signal.removeEventListener('abort', onAbort);
      agentPreferSSE(true);
      resolve(sse());
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    try { ws = new WebSocket(agentSocketUrl(api)); } catch (_) { fallback(); return; }
    timer = setTimeout(fallback, AGENT_WS_OPEN_MS);
    ws.onerror = function () { if (!opened) fallback(); };
    ws.onclose = function () { if (!opened) fallback(); };
    ws.onopen = function () {
      if (settled) { try { ws.close(); } catch (_) {} return; }
      opened = true; settled = true; clearTimeout(timer);
      var enc = new TextEncoder();
      var stream = new ReadableStream({ start: function (c) { controller = c; }, cancel: function () { stop(); } });
      ws.onmessage = function (event) {
        var m; try { m = JSON.parse(event.data); } catch (_) { return; }
        if (!m || typeof m.event !== 'string' || !/^[a-z_]+$/.test(m.event)) return;
        try { controller.enqueue(enc.encode(m.event === 'ping' ? ': ping\n\n' : 'event: ' + m.event + '\ndata: ' + JSON.stringify(m.data === undefined ? {} : m.data) + '\n\n')); } catch (_) {}
      };
      ws.onclose = function () { if (signal) signal.removeEventListener('abort', onAbort); try { controller.close(); } catch (_) {} };
      ws.onerror = function () { try { controller.error(new Error('ws_error')); } catch (_) {} };
      // 送れなければ要求は届いていない。settled を立てた後なので、ここで断らないと停止・時間切れでも決着せず送信中のまま固まる
      try { ws.send('{"type":"chat","v":1,"body":' + body + '}'); }
      catch (error) { if (signal) signal.removeEventListener('abort', onAbort); ws.onclose = ws.onerror = ws.onmessage = null; stop(); reject(error); return; }
      resolve(new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } }));
    };
  });
}
// AGENT_TRANSPORT_END


// AGENT_CLOSED_BEGIN
// 予測の描画・フォーカスは呼び出し元が行う。ここでは3つの操作の状態だけを揃える。
function setAgentControlsEnabled(on) {
  agentInput.disabled = agentSendBtn.disabled = attachBtn.disabled = !on;
}
// 終了状態は会話ごとの履歴から復元する。古い送信はaliveの検査でここへ来ない。
function closeAgentConversation(turn) {
  agentClosed = true;
  setAgentControlsEnabled(false);
  setAgentSuggestion('');
  var cam = typeof document !== 'undefined' && document.getElementById && document.getElementById('agent-camera-panel');
  if (cam && typeof removeAgentPanel === 'function') removeAgentPanel(cam);
  if (!turn || turn.querySelector('.agent-closed')) return;
  var ja = document.documentElement.lang === 'ja';
  var box = document.createElement('div'); box.className = 'agent-closed';
  var text = document.createElement('p');
  text.dataset.en = 'This conversation has ended. Please start a new conversation.';
  text.dataset.ja = 'この会話はここまでです。新しい会話を始めてください。';
  text.textContent = ja ? text.dataset.ja : text.dataset.en;
  var button = document.createElement('button'); button.type = 'button';
  button.dataset.en = 'New conversation'; button.dataset.ja = '新しい会話';
  button.textContent = ja ? button.dataset.ja : button.dataset.en;
  button.addEventListener('click', function () { resetAgent(true); });
  box.appendChild(text); box.appendChild(button); turn.appendChild(box);
}
// AGENT_CLOSED_END

// Persona names (shown on the debate cards and the splash buttons). The descriptions (temperament, context,
// theme) and the LLM behind each persona are not written here: they come from the Worker's /magi2/models
// (source of truth: PERSONA_GUIDE in workers/magi2/personas.js, shared with tk.st), so they can change
// without an app release.
var AGENT_PERSONAS = [
  { codename: 'MELCHIOR-1', name: 'ENTHUSIAST' },
  { codename: 'BALTHASAR-2', name: 'HUMANIST' },
  { codename: 'CASPER-3', name: 'STRATEGIST' },
];
// The integrated persona that writes the final answer, shown next to the three on the splash.
var AGENT_SYNTH = { codename: 'Shinya Takeda', name: 'INTEGRATED', synth: true };
// Fetched once, the first time a persona is opened on the splash (retried on the next open if it fails).
// undefined = loading, null = unavailable.
var MODELS_API = API_BASE + '/magi2/models';
var USAGE_API = API_BASE + '/magi2/usage';
var PROVIDER_LABEL = { openai: 'OpenAI', deepseek: 'DeepSeek', anthropic: 'Anthropic' };
var agentModels;
var agentModelsPromise = null;
var agentModelsExpires = 0;
function loadAgentModels() {
  if (Date.now() >= agentModelsExpires && agentModels) { agentModelsPromise = null; agentModels = undefined; }
  if (!agentModelsPromise) {
    agentModelsPromise = fetch(MODELS_API)
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (j) { agentModelsExpires = Date.now() + 600000; agentModels = j; return j; })
      .catch(function () { agentModelsPromise = null; agentModels = null; return null; });
  }
  return agentModelsPromise;
}
function personaDescHTML(p) {
  var m = agentModels && (p.synth ? agentModels.synthesizer : agentModels.personas && agentModels.personas[p.codename]);
  var head = '<span class="magi-desc-name">' + esc(p.codename) + ' · ' + esc(p.name) + '</span>';
  if (!m) return head + esc(agentModels === undefined ? '…' : tr('Could not load the description.', '説明を取得できませんでした。'));
  function text(o) { return esc(o ? (isJa() && o.ja) || o.en || '' : ''); }
  return head + text(m.desc)
    + '<dl class="magi-desc-meta">'
    + '<dt>LLM</dt><dd>' + (p.synth && agentModels.themes && agentModels.themes.light && agentModels.themes.dark
      ? ['light', 'dark'].map(function (theme) { var model = agentModels.themes[theme]; return esc((model.provider_label || PROVIDER_LABEL[model.provider] || model.provider) + ' · ' + model.model + (theme === 'light' ? tr(' (Light)', '（ライト）') : tr(' (Dark)', '（ダーク）'))); }).join('<br>')
      : esc((m.provider_label || PROVIDER_LABEL[m.provider] || m.provider) + ' · ' + m.model)) + '</dd>'
    + '<dt>' + tr('Context', '素材') + '</dt><dd>' + text(m.context) + '</dd>'
    + '<dt>' + tr('Theme', 'テーマ') + '</dt><dd>' + text(m.theme) + '</dd>'
    + '</dl>';
}

// ---- DOM / state ------------------------------------------------------------
var agentLog = document.getElementById('agent-log');
var agentInput = document.getElementById('agent-input');
var agentSendBtn = document.getElementById('agent-send');
var barTitle = document.getElementById('bar-title');
var agentHistory = [], agentBusy = false, agentTitle = '', agentTitleManual = false;
var agentClosed = false;
var pendingReactions = {};

// 次の質問の予測（Worker の suggest イベント）。入力欄が空で送れる状態のときだけ薄く重ね、
// › で入力欄に入れる（送信はしない）。会話を切り替える・送る・使うと消える。
var agentSuggestEl = document.getElementById('agent-suggest');
var agentSuggestText = document.getElementById('agent-suggest-text');
var agentSuggestUse = document.getElementById('agent-suggest-use');
var agentSuggestion = '';
function renderAgentSuggest() {
  var show = !!agentSuggestion && !agentInput.value && !agentInput.disabled;
  agentSuggestEl.hidden = !show;
  agentInput.classList.toggle('has-suggest', show);
  if (!show) return;
  agentSuggestText.textContent = agentSuggestion;
  agentSuggestUse.setAttribute('aria-label', tr('Use the suggested question: ', '予測した質問を入れる：') + agentSuggestion);
}
function setAgentSuggestion(text) { agentSuggestion = String(text || '').trim(); renderAgentSuggest(); }
agentSuggestUse.addEventListener('click', function () {
  if (!agentSuggestion || agentInput.disabled) return;
  agentInput.value = agentSuggestion.slice(0, 1000);
  setAgentSuggestion('');
  fitAgentInput();
  agentInput.focus({ preventScroll: true });
  agentInput.setSelectionRange(agentInput.value.length, agentInput.value.length);
});
// 打ち始めたら隠し、全部消したらまた出す（予測は直前の答えに対するものなので、残しておいてよい）
agentInput.addEventListener('input', renderAgentSuggest);
// 入力欄は内容に合わせて伸び縮みさせる（上限は CSS の max-height。超えたら欄の中でスクロール）。
// コードから値を入れたとき（予測の › ・送信後の空欄・リセット）も呼ぶ。
// 送るもの（文字・画像・確認質問の選択）が無いときは送信ボタンを薄くする。停止ボタンのときは常に濃く出す。
function updateSendState() {
  var turn = lastAgentTurn(), clarify = turn && turn._clarify;
  var ready = !!agentInput.value.trim() || !!(attachments && attachments.length) || !!(clarify && clarify.picks.some(function (p) { return p !== undefined; }));
  agentSendBtn.classList.toggle('is-empty', (!ready || agentBareMention(agentInput.value)) && !agentSendBtn.dataset.stop);
  syncAgentRethinkButton(!!agentInput.value.trim() || !!(attachments && attachments.length));
}
function fitAgentInput() {
  renderAgentReplyMode();
  updateSendState();
  agentInput.style.height = 'auto';
  // 1段のときは1行の高さのまま（rows=1）。打った量に合わせて伸ばすのは2段のときだけ
  if (!document.getElementById('agent-composer').classList.contains('is-expanded')) {
    agentInput.style.overflowY = 'hidden';
    agentLog.style.setProperty('--agent-compose-height', document.getElementById('agent-compose-area').offsetHeight + 'px');
    return;
  }
  var border = agentInput.offsetHeight - agentInput.clientHeight; // box-sizing: border-box なので枠を足す
  var max = parseFloat(getComputedStyle(agentInput).maxHeight) || Infinity;
  var want = agentInput.scrollHeight + border;
  agentInput.style.height = Math.min(want, max) + 'px';
  agentInput.style.overflowY = want > max ? 'auto' : 'hidden';
  // 下端の余白（--agent-compose-height）も同じ時点で合わせる。ResizeObserver の更新を待つと、送信で入力欄が縮んだ直後の
  // スクロール（agentScroll・採決の表示の追従）が古い余白で計算され、追従が外れる（複数行の質問を送ったとき）
  agentLog.style.setProperty('--agent-compose-height', document.getElementById('agent-compose-area').offsetHeight + 'px');
}
agentInput.addEventListener('input', fitAgentInput);
// 入力欄の形。タップする前は1段（返答のモードは隠す）、入力欄に焦点が来たら2段にして、入力欄を横いっぱいに使う。
// 入力欄から焦点が離れたら1段に戻す。メニューを開いている間と、キーボードで枠の中のボタンに移ったとき（:focus-visible）は2段のまま。
// 押している間は形を変えない（指の下のボタンが動いて、押した物と違う物が押されるのを防ぐ）。押し終わったら次の処理で合わせ、
// 送信だけは押した時点で1段に戻す（回答の表示と追従が始まってから入力欄の高さを変えない）。
// 形を変えるときに会話の末尾を見ていたら、末尾が入力欄の上に見えたままになるようスクロールを合わせる
var agentComposer = document.getElementById('agent-composer');
var agentComposerPressing = false, agentComposerRelease = 0;
function syncAgentComposer() {
  var open = agentComposer.classList.contains('is-expanded');
  var menuOpen = !document.getElementById('agent-mode-menu').hidden || !document.getElementById('agent-attach-menu').hidden;
  var want = document.activeElement === agentInput || (open && (agentComposerPressing || menuOpen || !!agentComposer.querySelector(':focus-visible')));
  if (want !== open) setAgentComposer(want);
}
function setAgentComposer(want) {
  var gap = agentLog.scrollHeight - agentLog.clientHeight - agentLog.scrollTop;
  agentComposer.classList.toggle('is-expanded', want);
  fitAgentInput();
  if (gap < 24) agentLog.scrollTo({ top: agentLog.scrollHeight - agentLog.clientHeight - gap, behavior: 'instant' });
}
function settleAgentComposer() { clearTimeout(agentComposerRelease); agentComposerPressing = false; syncAgentComposer(); }
// 会話の中のメニューを開く前に、入力欄を先に1段へ戻す（AGENT_MSG_MENU）。形を変えたら true。
// takesFocus はメニューが焦点を取るか。取らず入力欄に焦点が残るなら2段のままで、後から形が変わらないので何もしない
function yieldAgentComposer(takesFocus) {
  clearTimeout(agentComposerRelease); agentComposerPressing = false;
  if (!agentComposer.classList.contains('is-expanded')) return false;
  if (document.activeElement === agentInput) { if (!takesFocus) return false; agentInput.blur(); }
  setAgentComposer(false);
  return true;
}
agentInput.addEventListener('focus', syncAgentComposer);
document.addEventListener('focusin', syncAgentComposer);
agentComposer.addEventListener('focusout', function () { setTimeout(syncAgentComposer, 0); });
// 押している間の判定は画面全体で見る。入力欄の高さが変わると、上に並ぶ添付の札（×）や会話の中のボタンも動くため
document.addEventListener('pointerdown', function () { agentComposerPressing = true; clearTimeout(agentComposerRelease); }, true);
// 送信は、ボタンの処理（回答の枠を足す）より先に1段に戻す。ほかのボタンは、メニューを開くなどの処理の後で合わせる
agentSendBtn.addEventListener('click', settleAgentComposer, true);
document.addEventListener('click', function () { setTimeout(settleAgentComposer, 0); }, true);
function releaseAgentComposer() {
  if (!agentComposerPressing) return;
  clearTimeout(agentComposerRelease);
  agentComposerRelease = setTimeout(settleAgentComposer, 300);
}
document.addEventListener('pointerup', releaseAgentComposer, true);
document.addEventListener('pointercancel', releaseAgentComposer, true);
syncAgentComposer();
// 末尾から十分離れたときだけ案内を出す。表示/非表示の閾値を分け、境目でちらつかせない。
var agentScrollBottom = document.getElementById('agent-scroll-bottom');
var agentScrollBottomFrame = 0;
function queueAgentScrollBottom() {
  if (agentScrollBottomFrame) return;
  agentScrollBottomFrame = requestAnimationFrame(function () {
    agentScrollBottomFrame = 0;
    var gap = agentLog.scrollHeight - agentLog.clientHeight - agentLog.scrollTop;
    agentScrollBottom.hidden = gap <= (agentScrollBottom.hidden ? 160 : 48);
  });
}
agentScrollBottom.addEventListener('click', function () {
  agentLog.scrollTo({ top: agentLog.scrollHeight, behavior: agentReducedMotion() ? 'instant' : 'smooth' });
});
agentLog.addEventListener('scroll', queueAgentScrollBottom, { passive: true });
agentLog.addEventListener('load', queueAgentScrollBottom, true);
new ResizeObserver(queueAgentScrollBottom).observe(agentLog);
new MutationObserver(queueAgentScrollBottom).observe(agentLog, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'hidden', 'open'] });
// 複数行・添付・セーフエリアの高さに合わせ、最後の回答を入力欄の上までスクロールできる余白を確保する。
new ResizeObserver(function (entries) {
  agentLog.style.setProperty('--agent-compose-height', entries[0].target.offsetHeight + 'px');
  queueAgentScrollBottom();
}).observe(document.getElementById('agent-compose-area'));
// 幅が変わると折り返しも変わる（画面の回転など）。高さの変化では呼ばないよう幅だけを見る
var agentInputWidth = 0;
new ResizeObserver(function (entries) {
  var w = Math.round(entries[0].contentRect.width);
  if (w !== agentInputWidth) { agentInputWidth = w; fitAgentInput(); }
}).observe(agentInput);

// ---- Helpers ----------------------------------------------------------------
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function safeParse(raw, fallback) { try { return raw ? JSON.parse(raw) : fallback; } catch (_) { return fallback; } }
var nativeHistory = null;
// Web/PWA の保存した会話の新しい保存先（web-history.js）。Android はファイル（nativeHistory）に保存する。
var webHistory = null;
var nativeAndroid = !!(window.Capacitor && window.Capacitor.isNativePlatform() && window.Capacitor.getPlatform() === 'android');
var historyLoading = nativeAndroid;
var agentShared = null, nativeInput = null, sharedLoading = false;
var nativeConversation = null;
var nativeWidget = null, nativeInputReady = Promise.resolve();
// 共有資料はAndroidだけ。ほかの画面では常にnullにする。
function cleanAgentShared(value) {
  if (!nativeAndroid || !value || typeof value.title !== 'string' || typeof value.url !== 'string' || typeof value.text !== 'string'
    || value.title.length > 200 || value.url.length > 2000 || value.text.length > 6000 || !value.title.trim() || !value.text.trim()) return null;
  if (value.url) { try { if (!/^https?:$/.test(new URL(value.url).protocol)) return null; } catch (_) { return null; } }
  return { title: value.title, url: value.url, text: value.text };
}
function renderSharedDocument() {
  var tray = document.getElementById('agent-shared-tray'); if (!tray) return;
  tray.replaceChildren(); tray.hidden = !agentShared;
  if (tray.hidden) return;
  var open = document.createElement('button'); open.type = 'button';
  open.textContent = tr('Shared document: ', '共有資料: ') + agentShared.title + ' (' + agentShared.text.length.toLocaleString() + ')';
  open.addEventListener('click', function () {
    var panel = makeAgentPanel('agent-shared-panel', tr('Shared document', '共有資料'), '<pre class="shared-document-text"></pre>');
    if (panel) panel.querySelector('pre').textContent = agentShared.title + '\n' + agentShared.url + '\n\n' + agentShared.text;
  });
  var remove = document.createElement('button'); remove.type = 'button'; remove.textContent = '×'; remove.ariaLabel = tr('Remove shared document', '共有資料を外す');
  remove.addEventListener('click', function () { setSharedDocument(null); });
  tray.append(open, remove);
}
function persistSharedDocument() {
  if (agentShared) safeStore('magi_current_shared', agentShared); else safeRemove('magi_current_shared');
  renderSharedDocument();
}
function setSharedDocument(value) {
  agentShared = cleanAgentShared(value);
  persistSharedDocument(); syncCurrentToSaved();
}
function safeGet(key) {
  if (nativeHistory && nativeHistory.active && nativeHistory.owns(key)) return nativeHistory.get(key);
  if (key === 'magi_saved_sessions' && webHistory && webHistory.active) return JSON.stringify(webHistory.sessions());
  try { return localStorage.getItem(key); } catch (_) { return null; }
}
function safeRemove(key) {
  if (agentPrivateStorage(key)) return;
  if (nativeHistory && nativeHistory.active && nativeHistory.owns(key)) { nativeHistory.remove(key); return; }
  if (key === 'magi_saved_sessions' && webHistory && webHistory.active) { webHistory.setSessions([]); return; }
  try { localStorage.removeItem(key); } catch (_) {}
}
// 画像サムネを持つ履歴は容量を食う。あふれたら古い保存セッションを捨てて1回だけ再試行する。
function safeStore(key, val) {
  if (agentPrivateStorage(key)) return;
  if (key === 'magi_saved_sessions' && Array.isArray(val)) val = val.filter(function (session) { return session && session.mode !== 'temporary'; });
  if (key === 'magi_saved_sessions') {
    agentAfterSaveSessions();
    if (webHistory && webHistory.active) { webHistory.setSessions(Array.isArray(val) ? val : safeParse(val, [])); return; }
  }
  var str = typeof val === 'string' ? val : JSON.stringify(val);
  if (nativeHistory && nativeHistory.active && nativeHistory.owns(key)) { nativeHistory.set(key, str); return; }
  try { localStorage.setItem(key, str); } catch (_) {
    // Androidの移行に失敗している間も、古い会話を容量で捨てない。
    if (nativeAndroid) { announceAgent(tr('Could not save this conversation. Free some device storage and reopen MAGI.', 'この会話を保存できませんでした。端末の空き容量を増やして、MAGIを開き直してください。')); return; }
    // 新しい保存先へ切り替えた後は、localStorage に残した互換の原本を容量のために削らない（会話は IndexedDB にある）。
    // 書けなかった進行中の会話は古い中身を消しておき、再読み込みでは IndexedDB の保存分から開く（agentRestoreCurrentFromWebHistory）
    if (webHistory && webHistory.active) { if (key === 'magi_current_history') { try { localStorage.removeItem(key); } catch (__) {} } return; }
    try {
      var ss = safeParse(localStorage.getItem('magi_saved_sessions'), []);
      while (ss.length > 5) ss.pop();
      localStorage.setItem('magi_saved_sessions', JSON.stringify(ss));
      localStorage.setItem(key, str);
    } catch (__) { /* どうにもならない場合は黙って諦める */ return; }
  }
  if (key === 'magi_current_history') pairCurrentHistory();
}
// 進行中の会話の本文は、書いたときの会話 ID（magi_current_history_id）と組で置く（トップページの saveCurrentHistory と同じ）。
// localStorage は別のタブと共有なので、別の会話を開いたタブが本文だけを書き換えた後に読み込むと、ID と本文が食い違う（initAgent が組を確かめる）。
// 本文を書けたときだけ組を書き、組を書けなければ本文を消す。Androidは1画面だけで、本文をアプリの保存先に置くので組を使わない
function pairCurrentHistory() {
  try { localStorage.setItem('magi_current_history_id', currentSessionId || ''); } catch (_) { try { localStorage.removeItem('magi_current_history'); } catch (__) {} }
}
// Androidの履歴は会話を物のまま渡し、変わった会話だけを書き直させる（中の会話は書き換えず、新しい物で置き換える）。
function readSavedSessions() {
  var sessions = nativeHistory && nativeHistory.active ? nativeHistory.sessions() : webHistory && webHistory.active ? webHistory.sessions() : safeParse(safeGet('magi_saved_sessions'), []);
  return Array.isArray(sessions) ? sessions.filter(function (session) { return session && session.mode !== 'temporary'; }) : [];
}
function writeSavedSessions(sessions) {
  if (nativeHistory && nativeHistory.active) nativeHistory.setSessions(sessions);
  else if (webHistory && webHistory.active) { agentAfterSaveSessions(); webHistory.setSessions(sessions); }
  else safeStore('magi_saved_sessions', sessions);
  agentSyncSoon();
}
var genMid = function () { return 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); };
var agentScroll = function () { agentLog.scrollTop = agentLog.scrollHeight; };
// 終わった往復とエラーを1回だけ読み上げる（#agent-log は読み上げ領域にしない。index.html の注記）。
// 保存した会話を開き直したときは読み上げない（自分で開いたものなので、ログを順にたどれる）。
var agentStatusEl = document.getElementById('agent-status');
var announceAgent = function (text) { agentStatusEl.textContent = text || ''; };

var ICON_COPY = '<svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
// 回答へのリアクション（絵文字）のボタン。笑顔に＋
var ICON_RATE = '<svg aria-hidden="true" class="rate-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.6 12.5A8.6 8.6 0 1 1 11.5 3.4"/><path d="M8.3 14.2a4.4 4.4 0 0 0 7 0"/><path d="M9 9.6h.01M14.8 9.6h.01"/><path d="M19 1.8v6M16 4.8h6"/></svg>';
var ICON_RETRY = '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 0 0-14.8-4.2L3 9"/><polyline points="3 4 3 9 8 9"/><path d="M4 13a8 8 0 0 0 14.8 4.2L21 15"/><polyline points="21 20 21 15 16 15"/></svg>';
function rateBtnHTML() { return '<button type="button" class="react-btn agent-reaction-access" data-act="rate" title="' + tr('React', 'リアクション') + '" aria-label="' + tr('React', 'リアクション') + '" aria-haspopup="menu" aria-expanded="false">' + ICON_RATE + '</button>'; }

// 各人格のリアクション用の目印。下部に操作列やコピーを出さない。
function reactionBarHTML(target) {
  return '<div class="reaction-bar" data-target="' + esc(target) + '">'
    + rateBtnHTML()
    + '</div>';
}

// 統合人格の回答の操作列（読み上げ設計§4.1）。［コピー］［共有］［🔊］［もう一度］［評価］と日時、右寄せの［出典］。
// 共有はアプリと、共有シートを開ける端末だけ（PC ではコピーと同じになるので出さない）。
// 🔊・［もう一度］・日時・［出典］は回答がそろってから setupReplyBar で出す
var SPEECH_API = API_BASE + '/magi2/speech';
var ICON_SPEAK = '<svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H3v6h3l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/></svg>';
var ICON_SPEAK_STOP = '<svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="1.5"/></svg>';
var ICON_SPEAK_WAIT = '<svg aria-hidden="true" class="speak-wait" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 3a9 9 0 1 0 9 9"/></svg>';
var ICON_SHARE = '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12v7a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7"/><polyline points="16 6 12 2 8 6"/><line x1="12" y1="2" x2="12" y2="15"/></svg>';
function nativeShare() { return window.Capacitor && window.Capacitor.isNativePlatform() && window.Capacitor.Plugins && window.Capacitor.Plugins.Share; }
function agentCanShare() { return !!(nativeShare() || navigator.share && window.matchMedia && window.matchMedia('(pointer: coarse)').matches); }
function replyBarHTML() {
  function b(act, label, icon, extra) { return '<button type="button" class="react-btn" data-act="' + act + '" title="' + label + '" aria-label="' + label + '"' + (extra || '') + '>' + icon + '</button>'; }
  return '<div class="reaction-bar reply-bar" data-target="integrated">'
    + b('copy', tr('Copy', 'コピー'), ICON_COPY)
    + b('speak', tr('Read aloud', '読み上げ'), ICON_SPEAK, ' aria-pressed="false" hidden')
    + b('retry', tr('Try again', 'もう一度試す'), ICON_RETRY, ' hidden')
    + (agentCanShare() ? b('share', tr('Share', '共有'), ICON_SHARE) : '')
    + b('more', tr('More reply actions', '回答のその他の操作'), ICON_PROMPT_MORE, ' aria-haspopup="menu" aria-expanded="false"')
    + rateBtnHTML()
    + '<button type="button" class="react-btn reply-src" data-act="sources" hidden></button>'
    + '</div>';
}
var agentSpeechOn = false, agentSpeechPlayer = null;
var AGENT_OPENED_AT = Date.now(); // これより後に付けた mid は送った時刻を表さない（agentMidAt）
var agentLastSend = null; // 画像付きの質問を送り直すための原寸。この画面で最後に送った質問の分だけ持つ
function agentSpeech() {
  return agentSpeechPlayer || (agentSpeechPlayer = createAgentSpeech(SPEECH_API, {
    state: function (btn, s) {
      btn.dataset.state = s; btn.setAttribute('aria-pressed', String(s !== 'idle'));
      btn.innerHTML = s === 'idle' ? ICON_SPEAK : s === 'loading' ? ICON_SPEAK_WAIT : ICON_SPEAK_STOP;
      var label = s === 'idle' ? tr('Read aloud', '読み上げ') : s === 'loading' ? tr('Loading audio (press to stop)', '読み込み中（押すと止まります）') : tr('Stop reading', '読み上げを止める');
      btn.title = label; btn.setAttribute('aria-label', label);
    },
    notice: function (btn, code) {
      var bar = btn.closest('.reaction-bar');
      if (bar) showReplyNote(bar, code === 'speech_unsigned' ? tr('This reply cannot be read aloud.', 'この回答は読み上げできません')
        : /limit_exceeded$/.test(code) ? tr("Today's read-aloud limit has been reached.", '本日の読み上げの上限に達しました')
        : tr('Could not read the reply aloud.', '読み上げできませんでした'));
    },
  }));
}
function showReplyNote(bar, text) {
  if (!bar || !bar.parentElement) return; // 非同期の完了を待つ間に会話を替えて、操作列が外れている
  bar.parentElement.querySelectorAll('.reply-note').forEach(function (n) { n.remove(); });
  var note = document.createElement('div'); note.className = 'reply-note'; note.setAttribute('role', 'status'); note.textContent = text;
  bar.after(note); setTimeout(function () { note.remove(); }, 4000);
}
function agentItemFor(el) {
  var turn = el.closest('.agent-turn'), mid = turn && turn.dataset.mid;
  return mid ? agentHistory.find(function (it) { return it.mid === mid && it.role === 'assistant'; }) : null;
}
function setupReplyBar(turn, item) {
  setupDebateToggle(turn, item);
  setupAnswerVersions(turn, item);
  setupPersonaActions(turn, item);
  var bar = turn.querySelector('.agent-reply .reply-bar');
  if (!bar || !item) return;
  var speak = bar.querySelector('[data-act="speak"]'); if (speak) speak.hidden = !(agentSpeechOn && item.speech_sig);
  var src = bar.querySelector('[data-act="sources"]'); if (src) renderAgentSourceButton(src, item.content, item.sources, isJa());
}
function syncSpeakButtons() {
  if (!agentSpeechOn && agentSpeechPlayer) agentSpeechPlayer.stop();
  agentLog.querySelectorAll('.reply-bar [data-act="speak"]').forEach(function (btn) { var item = agentItemFor(btn); btn.hidden = !(agentSpeechOn && item && item.speech_sig); });
}
// 🔊 を出すかは Worker の /magi2/models の features.speech で決める（Worker の設定だけで全画面から出し入れできる）
function refreshSpeechFeature() {
  loadAgentModels().then(function (j) { var on = !!(j && j.features && j.features.speech); if (on !== agentSpeechOn) { agentSpeechOn = on; syncSpeakButtons(); } });
}
// 共有は回答の本文と出典だけ。会話は公開しないので URL は付けない。Android の WebView は navigator.share を持たないので
// 公式の Share プラグインで OS の共有シートへ渡す。ブラウザの共有シートは指で操作する端末だけで使い、
// PC（マウス・トラックパッド）には［共有］を出さない（Windows の共有画面は送り先のアプリによって本文が入らない・下に入る。
// コピーで足りる）。共有シートが開けなかったときはコピーする
async function shareAgentReply(btn, bar, item, download) {
  if (agentTemporary()) return;
  var content = agentReplyShare(item, isJa()), text = content.text, title = agentTitle || 'MAGI';
  var native = nativeShare();
  // まず回答を画像（share-image.js）にして渡す。画像を作れない・渡せない端末では、従来どおり文で共有する
  try { if (await shareAgentReplyImage(item, content, download)) return; }
  catch (err) {
    if (agentShareCancelled(err)) return;
    if (agentShareNeedsTap(err)) { showReplyNote(bar, tr('The image is ready. Press Share again to share it.', '画像を用意しました。もう一度押すと共有します')); return; }
  }
  try {
    if (native) { await native.share({ title: title, text: text, dialogTitle: tr('Share reply', '回答を共有') }); return; }
    if (agentCanShare()) { await navigator.share({ title: title, text: text }); return; }
  } catch (err) {
    if (agentShareCancelled(err)) return;
  }
  try { await navigator.clipboard.writeText(text); flashReactBtn(btn, '✓'); showReplyNote(bar, tr('Copied.', 'コピーしました')); }
  catch (_) { showReplyNote(bar, tr('Could not share the reply.', '共有できませんでした')); }
}
// 回答1つを画像にして共有シートへ渡す。画像は端末の中で作り、Android は cache 領域の同じファイルを毎回置き換える
// （共有先が後から読むことがあるので、渡した直後には消さない）。渡せたら true、画像で共有できない端末は false
function agentShareFooter() {
  var app = nativeAndroid || navigator.standalone || window.matchMedia && window.matchMedia('(display-mode: standalone)').matches;
  return app ? tr('From the MAGI app', 'MAGIアプリから') : tr('From MAGI', 'MAGIから');
}
function blobToBase64(blob) {
  return new Promise(function (resolve, reject) {
    var r = new FileReader();
    r.onload = function () { resolve(String(r.result).split(',')[1] || ''); };
    r.onerror = function () { reject(r.error); };
    r.readAsDataURL(blob);
  });
}
function shareAgentReplyImage(item, prepared, download) {
  return item && typeof item.content === 'string' ? agentShareImage((prepared || agentReplyShare(item, isJa())).image,
    { dialogTitle: tr('Share reply', '回答を共有'), complete: true, download: !!download }) : Promise.resolve(false);
}
// 共有のために置いた写し（書き出したファイルと回答の画像）を消す。Android で会話を全部消すとき
async function agentRemoveNativeCopies() {
  var failed = null;
  for (var path of ['magi-export.json', 'magi-share.png']) {
    try { await window.Capacitor.Plugins.Filesystem.deleteFile({ directory: 'CACHE', path: path }); }
    catch (error) { if (error.code !== 'OS-PLUG-FILE-0008' && error.code !== 'ENOENT') failed = error; } // 片方で失敗しても、もう片方は消す
  }
  if (failed) throw failed;
}
// 文を共有画像にして渡す。共有シートが無い PC で download が真なら PNG を保存する（プロンプトの共有）
async function agentShareImage(text, options) {
  options = options || {};
  if (!window.MagiShareImage || typeof text !== 'string' || !text.trim()) return false;
  var native = nativeShare(), webShare = !native && navigator.share && navigator.canShare;
  if (!native && !webShare && !options.download) return false;
  // 前回、画像を作っている間に押した扱いが切れたなら、取っておいた画像を待たずに渡す
  var ready = webShare ? agentShareReadyFile(text) : null;
  if (ready && navigator.canShare({ files: [ready] })) { await navigator.share({ files: [ready] }); return true; }
  var blob = await window.MagiShareImage.render({
    text: text, footer: agentShareFooter(), lang: isJa() ? 'ja' : 'en', truncate: !options.complete,
    theme: document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light'
  });
  if (native) {
    var fs = window.Capacitor.Plugins.Filesystem;
    if (!fs) return false;
    await fs.writeFile({ directory: 'CACHE', path: 'magi-share.png', data: await blobToBase64(blob), recursive: true });
    var uri = (await fs.getUri({ directory: 'CACHE', path: 'magi-share.png' })).uri;
    await native.share({ files: [uri], dialogTitle: options.dialogTitle });
    return true;
  }
  var file = new File([blob], 'magi.png', { type: 'image/png' });
  if (webShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file] }); }
    catch (err) { if (err && err.name === 'NotAllowedError') throw agentShareLater(text, file); throw err; }
    return true;
  }
  if (!options.download) return false;
  var url = URL.createObjectURL(blob), a = document.createElement('a');
  a.href = url; a.download = 'magi_' + new Date().toISOString().slice(0, 10) + '.png';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  return true;
}

// スクリーンショットを撮ったら、上に「この回答を画像で共有しますか？」のカードを出す（Android 14 以降のアプリだけ。
// MagiScreenshotPlugin は撮ったことだけを知らせ、撮った画像は読まない）。対象は画面に一番大きく見えている回答。
// 一時チャット・パネルを開いている間・回答が無いときは出さない。8秒で消え、カードの文を押しても消える
var shotCard = null, shotTimer = 0;
function visibleAgentReplyTurn() {
  var view = agentLog.getBoundingClientRect(), best = null, bestArea = 0;
  agentLog.querySelectorAll('.agent-turn').forEach(function (turn) {
    var reply = turn.querySelector('.agent-reply:not(.streaming)'), item = reply && agentItemFor(reply);
    if (!item || typeof item.content !== 'string' || !item.content.trim()) return;
    var r = reply.getBoundingClientRect(), area = Math.max(0, Math.min(r.bottom, view.bottom) - Math.max(r.top, view.top));
    if (area > bestArea) { bestArea = area; best = item; }
  });
  return best;
}
function hideShotCard() {
  clearTimeout(shotTimer);
  if (!shotCard) return;
  var card = shotCard; shotCard = null;
  card.classList.add('is-leaving');
  setTimeout(function () { card.remove(); }, 200);
}
function showShotCard() {
  if (agentTemporary() || historyLoading || document.querySelector('.agent-panel, dialog[open]')) return;
  var item = visibleAgentReplyTurn();
  if (!item) return;
  if (shotCard) { shotCard.remove(); shotCard = null; }
  var card = document.createElement('div');
  card.className = 'shot-share'; card.setAttribute('role', 'region'); card.setAttribute('aria-label', tr('Share suggestion', '共有の提案'));
  var text = document.createElement('button'); text.type = 'button'; text.className = 'shot-share-text';
  var title = document.createElement('strong'); title.textContent = tr('Share this reply as an image?', 'この回答を画像で共有しますか？');
  var sub = document.createElement('span'); sub.textContent = tr('The image is made on your device.', '画像は端末の中で作ります');
  text.append(title, sub);
  text.addEventListener('click', hideShotCard);
  var go = document.createElement('button'); go.type = 'button'; go.className = 'shot-share-go';
  go.setAttribute('aria-label', tr('Share', '共有')); go.innerHTML = ICON_SHARE;
  go.addEventListener('click', function () {
    hideShotCard();
    shareAgentReplyImage(item).then(function (ok) { if (!ok) announceAgent(tr('Could not share the reply.', '共有できませんでした')); })
      .catch(function (err) { if (!agentShareCancelled(err)) announceAgent(tr('Could not share the reply.', '共有できませんでした')); });
  });
  card.append(text, go);
  document.getElementById('app').appendChild(card);
  shotCard = card; clearTimeout(shotTimer); shotTimer = setTimeout(hideShotCard, 8000);
}
// ---- 吹き出しの操作メニュー（アプリの部品。共通の動きは AGENT_MSG_MENU） ----------------------------
function agentMenuJa() { return isJa(); }
// プロンプトの共有は共有画像（PC で共有シートが無ければ PNG を保存する）
function agentSharePrompt(text) { return agentShareImage(text, { dialogTitle: tr('Share', '共有'), download: true }); }
function agentUserEl(content, at) {
  var u = document.createElement('div'); u.className = 'agent-user';
  u.innerHTML = '<button type="button" class="prompt-more" aria-haspopup="menu" aria-expanded="false" aria-label="' + tr('Message actions', 'メッセージの操作') + '">' + ICON_PROMPT_MORE + '</button>'
    + '<span>' + userContentHTML(content) + '</span>';
  u.agentContent = content;
  u.insertAdjacentHTML('beforeend', reactionBarHTML('prompt'));
  if (at) u.dataset.at = String(at);
  return u;
}
function agentToast(text) {
  document.querySelectorAll('.agent-toast').forEach(function (el) { el.remove(); });
  var t = document.createElement('div'); t.className = 'agent-toast'; t.setAttribute('role', 'status'); t.textContent = text;
  document.getElementById('app').appendChild(t);
  setTimeout(function () { t.remove(); }, 2200);
}
// 選択のシート。閉じたらフォーカスを吹き出し opener（無ければ直前の場所）へ戻す
function showPromptTextSheet(text, setup, opener) {
  closeAgentPanels();
  var back = agentSheetReturn(opener);
  var panel = document.createElement('div');
  panel.id = 'agent-prompt-text-panel'; panel.className = 'agent-panel agent-sheet fade-in';
  panel.innerHTML = '<div class="agent-sheet-body" role="dialog" aria-modal="true" tabindex="-1" aria-label="' + tr('Select', '選択') + '">'
    + '<div class="agent-panel-head"><span class="t">' + tr('Select', '選択') + '</span><button type="button" class="agent-panel-close" aria-label="' + tr('Close', '閉じる') + '">✕</button></div>'
    + '<div class="prompt-select-text" tabindex="0"></div></div>';
  var box = panel.querySelector('.prompt-select-text'); box.textContent = text;
  function done() { removeAgentPanel(panel); }
  addQuoteButton(box, done);
  if (typeof setup === 'function') setup(box, done);
  panel.addEventListener('click', function (e) { if (e.target === panel) done(); });
  panel.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { e.preventDefault(); done(); }
    else if (e.key === 'Tab') trapPanelTab(panel.querySelector('.agent-sheet-body'), e);
  });
  panel.onAgentClose = back;
  bindSheetSwipe(panel, panel.querySelector('.agent-sheet-body'), null, true);
  panel.querySelector('.agent-panel-close').addEventListener('click', done);
  document.getElementById('app').appendChild(panel);
  panel.querySelector('.agent-panel-close').focus({ preventScroll: true });
  try { window.getSelection().selectAllChildren(box); } catch (_) {}
}
// AGENT_CLOUD_BEGIN
// 塗りと枠線を同じ閉じた輪郭で描く。寸法が変わってもマスクの位相差や四隅の切れ目を作らない。
function agentCloudPath(width, height) {
  var w = Math.max(64, width), h = Math.max(64, height), r = Math.min(28, (Math.min(w, h) - 2) / 3);
  var edge = r + 1, nx = Math.max(1, Math.ceil((w - edge * 2) / 50)), ny = Math.max(1, Math.ceil((h - edge * 2) / 50));
  var dx = (w - edge * 2) / nx, dy = (h - edge * 2) / ny, centers = [];
  for (var i = 0; i <= nx; i++) centers.push([edge + i * dx, edge]);
  for (var j = 1; j <= ny; j++) centers.push([w - edge, edge + j * dy]);
  for (var k = nx - 1; k >= 0; k--) centers.push([edge + k * dx, h - edge]);
  for (var m = ny - 1; m > 0; m--) centers.push([edge, edge + m * dy]);
  // 隣り合う丸の外側の交点を、同じ円弧でつなぐ。四隅も丸の輪郭の一部になる。
  var joins = centers.map(function (a, index) {
    var b = centers[(index + 1) % centers.length], x = b[0] - a[0], y = b[1] - a[1];
    var d = Math.hypot(x, y), offset = Math.sqrt(Math.max(0, r * r - d * d / 4));
    return [(a[0] + b[0]) / 2 + y / d * offset, (a[1] + b[1]) / 2 - x / d * offset];
  });
  function n(value) { return Math.round(value * 100) / 100; }
  var start = joins[joins.length - 1], path = 'M ' + start.map(n).join(' ');
  centers.forEach(function (center, index) {
    var from = joins[(index + joins.length - 1) % joins.length], to = joins[index];
    var angle = (Math.atan2(to[1] - center[1], to[0] - center[0]) - Math.atan2(from[1] - center[1], from[0] - center[0]) + Math.PI * 2) % (Math.PI * 2);
    path += ' A ' + n(r) + ' ' + n(r) + ' 0 ' + (angle > Math.PI ? '1' : '0') + ' 1 ' + to.map(n).join(' ');
  });
  return path + ' Z';
}
(function () {
  var ns = 'http://www.w3.org/2000/svg', watched = new WeakSet();
  function draw(card) {
    var w = card.clientWidth, h = card.clientHeight;
    if (!w || !h) return;
    var svg = card.querySelector(':scope > .persona-cloud');
    if (!svg) {
      svg = document.createElementNS(ns, 'svg'); svg.classList.add('persona-cloud');
      svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('focusable', 'false');
      svg.appendChild(document.createElementNS(ns, 'path')); card.prepend(svg);
    }
    var size = w + ' ' + h;
    if (svg.dataset.size === size) return;
    svg.dataset.size = size; svg.setAttribute('viewBox', '0 0 ' + size);
    svg.firstElementChild.setAttribute('d', agentCloudPath(w, h));
  }
  var resize = typeof ResizeObserver === 'function' ? new ResizeObserver(function (entries) {
    entries.forEach(function (entry) { draw(entry.target); });
  }) : null;
  function cards(node, run) {
    if (!node || node.nodeType !== 1) return;
    if (node.matches('.persona-card')) run(node);
    node.querySelectorAll('.persona-card').forEach(run);
  }
  function watch(card) {
    if (!watched.has(card)) { watched.add(card); if (resize) resize.observe(card); }
    draw(card);
  }
  new MutationObserver(function (records) {
    records.forEach(function (record) {
      record.addedNodes.forEach(function (node) { cards(node, watch); });
      record.removedNodes.forEach(function (node) { cards(node, function (card) {
        if (!card.isConnected) { if (resize) resize.unobserve(card); watched.delete(card); }
      }); });
      if (!resize) { var card = record.target.closest && record.target.closest('.persona-card'); if (card) draw(card); }
    });
  }).observe(agentLog, { childList: true, subtree: true });
  cards(agentLog, watch);
  if (!resize) window.addEventListener('resize', function () { cards(agentLog, draw); });
})();
// AGENT_CLOUD_END

// AGENT_MSG_MENU_BEGIN（トップページと同じ中身。test-magi2.mjs が一致を確かめる）
// 吹き出しの操作メニュー。Shinya Takeda 個人とのチャットに見せるため、画面に出す操作と情報を減らし、縦に伸ばさない。
// - 自分のプロンプト：送った時刻と「コピー」「選択」「共有」。スマホは吹き出しの長押し、PC はマウスオーバーで出る ⋯ から開く
// - AIのリアクション：PCはホバーで右上に6候補と＋、スマホは長押し。3人格にコピーや下部の操作列を出さない。
// - 統合人格のコピー・読み上げなどはPCの操作列とスマホの長押しに残す。
//   メニューの項目は隠した操作列のボタンを押すので、評価以外の処理は操作列と同じものを使う
// 時刻は各プロンプトを送った時刻（保存した at、無ければ直後の回答の mid の先頭＝送った時刻）。PC は会話の最上部に最初の
// プロンプトの時刻（会話を始めた時刻）を出す。画面ごとの agentMenuJa・agentToast・showPromptTextSheet・agentSharePrompt を使う
var ICON_PROMPT_MORE = '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>';
var ICON_MENU_COPY = '<svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><rect x="8" y="8" width="12" height="12" rx="3"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>';
var ICON_MENU_SELECT = '<svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="3" width="16" height="18" rx="3"/><path d="M8 9h8M8 13h5"/></svg>';
var ICON_MENU_SHARE = '<svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="18" cy="5.5" r="2.5"/><circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="18.5" r="2.5"/><path d="m8.2 10.8 7.6-4.1M8.2 13.2l7.6 4.1"/></svg>';
var ICON_MENU_SPEAK = '<svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H3v6h3l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/></svg>';
var ICON_MENU_RETRY = '<svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/></svg>';
var ICON_MENU_SOURCES = '<svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/></svg>';
function agentPromptAt(user, next) {
  var at = agentValidAt(user && user.at);
  if (at !== null) return at;
  if (!next || next.role !== 'assistant') return null;
  // 質問の時刻は、続く回答の mid（送ったとき）を先に使い、無ければ回答の日時
  var sent = agentMidAt(next.mid, AGENT_OPENED_AT);
  return sent !== null ? sent : agentValidAt(next.at);
}
function markAgentStarted() {
  agentLog.querySelectorAll('.agent-started').forEach(function (el) { el.remove(); });
  var first = agentLog.querySelector('.agent-user'), at = first && Number(first.dataset.at);
  if (!at) return;
  var row = document.createElement('div'); row.className = 'agent-started';
  var time = document.createElement('time'); time.dateTime = new Date(at).toISOString(); writeReplyTime(time, at);
  row.appendChild(time); first.before(row);
}
var promptMenu = null, promptMenuClose = 0, promptPress = null, promptSuppressClick = false;
function closePromptMenu() {
  clearTimeout(promptMenuClose);
  if (!promptMenu) return false;
  var menu = promptMenu, anchor = menu.agentAnchor; promptMenu = null;
  if (anchor) { anchor.classList.remove('is-pressed'); if (anchor.hasAttribute('aria-expanded')) anchor.setAttribute('aria-expanded', 'false'); }
  menu.remove();
  return true;
}
// 隠した操作列（スマホ）のボタンを押す。押せない（無い・隠れている）ボタンは項目にしない
function agentBarButton(bar, act) {
  var btn = bar && bar.querySelector('[data-act="' + act + '"]');
  return btn && !btn.hidden ? btn : null;
}
// AI の回答をコピーし、結果が出てから知らせる（操作列のボタンとメニューで共通）。成功の文はメニュー（toast）のときだけ出し、ボタンは ✓ に替える
function copyAgentReply(bar, toast) {
  var text = getReactionContext(bar).response, btn = agentBarButton(bar, 'copy');
  return (text && navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject(new Error('copy_unavailable'))).then(function () {
    if (btn) flashReactBtn(btn, '✓');
    if (toast) agentToast(tr('Copied.', 'コピーしました'));
  }, function () { agentToast(tr('Could not copy.', 'コピーできませんでした')); });
}
// 「選択」のシートを閉じた後にフォーカスを戻す関数を返す。開いたメニューは先に消えているので、吹き出し el の操作のボタンへ、
// 見えなければ（指の端末など）吹き出しそのものへ戻す。メニューを通らないとき（el なし）は、開く直前にフォーカスのあった場所へ
function agentSheetReturn(el) {
  var before = el ? null : document.activeElement;
  return function () {
    if (document.activeElement && document.activeElement !== document.body) return;
    var back = before;
    if (el) {
      back = window.matchMedia && window.matchMedia('(pointer: coarse)').matches ? null : el.querySelector(':scope > .prompt-more, :scope > .reply-bar [data-act="more"]');
      if (!back || !back.getClientRects().length) { back = el; if (!el.hasAttribute('tabindex')) el.tabIndex = -1; }
    }
    if (back && back.isConnected) back.focus({ preventScroll: true });
  };
}
// 項目：{ act, icon, label, run } と、評価の行 { rate: bar }
function agentMenuItems(el, compact, replyMore) {
  var ja = agentMenuJa(), items = [];
  var label = function (en, jp) { return ja ? jp : en; };
  var user = el.classList.contains('agent-user');
  if (!agentTemporary() && !agentBusy && el.classList.contains('agent-reply') && !agentItemFor(el)?.closed) {
    items.push({ act: 'branch', icon: '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.7" fill="none" stroke-linejoin="round" stroke-linecap="round"><path d="M6 4v16m0-7h6a6 6 0 0 0 6-6V4m-4 4 4-4 4 4"/></svg>', label: label('Branch in new chat', 'ここから会話を分岐'), run: function () { agentBranchItem(el); } });
  }
  if (!agentBusy && el.classList.contains('agent-reply')) {
    var answer = agentItemFor(el);
    // @人格名 の質問は個別対話として送り直すのでモードを選べない（実行側の agentRetryModes と同じ条件。旧版が通常回答を返した履歴にも出さない）
    var modeRetry = answer && answer.mode !== 'fact' && !agentSpeaker(answer) && agentRetryFor(el);
    if (modeRetry && !agentMention(modeRetry.text)) {
      items.push({ act: 'retry-mode', icon: ICON_MENU_RETRY, label: label('Regenerate in…', 'モードを選んで再生成…') });
    }
  }
  if (user || compact) {
    var content = el.agentContent, userBar = el.querySelector(':scope > .reaction-bar');
    var text = user ? (content == null ? '' : contentText(content).trim()) : userBar ? agentRichPlain(getReactionContext(userBar).response) : '';
    if (user && !compact && userBar && !agentTemporary()) items.push({ rate: userBar });
    if (user && !agentTemporary() && !agentBusy && el.nextElementSibling?.dataset.mid) {
      items.push({ act: 'edit', icon: '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.7" fill="none" stroke-linejoin="round" stroke-linecap="round"><path d="m4 16 12-12 4 4-12 12H4zM14 6l4 4"/></svg>', label: label('Edit in new chat', '別の会話で編集'), run: function () { agentEditPrompt(el); } });
    }
    if (!text) return items;
    if (compact) items.push({ act: 'quote', icon: '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.7" fill="none" stroke-linejoin="round" stroke-linecap="round"><path d="M5 6h5v6H5zM10 12q0 5-5 6M14 6h5v6h-5zM19 12q0 5-5 6"/></svg>', label: label('Quote a passage', '一部を引用'), run: function () { showPromptTextSheet(text, null, el); } });
    if (replyMore) return items;
    items.push({ act: 'copy', icon: ICON_MENU_COPY, label: label('Copy', 'コピー'), run: function () {
      if (navigator.clipboard) navigator.clipboard.writeText(text).then(function () { agentToast(label('Copied.', 'コピーしました')); }, function () { agentToast(label('Could not copy.', 'コピーできませんでした')); });
    } });
    items.push({ act: 'select', icon: ICON_MENU_SELECT, label: label('Select', '選択'), run: function () {
      // 指の端末は長押しをメニューに使うので、選べる文を下からのシートに出す。PC はその場の吹き出しを選ぶ
      if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) showPromptTextSheet(text, null, el);
      else { var span = el.querySelector(user ? ':scope > span' : '.agent-reply-body') || el, sel = window.getSelection(); if (sel) sel.selectAllChildren(span); }
    } });
    if (!agentTemporary()) items.push({ act: 'share', icon: ICON_MENU_SHARE, label: label('Share', '共有'), run: function () {
      if (!user && el.classList.contains('agent-reply')) {
        var item = agentItemFor(userBar), trigger = agentBarButton(userBar, 'share') || agentBarButton(userBar, 'copy');
        if (item && trigger) return shareAgentReply(trigger, userBar, item, true);
      }
      agentSharePrompt(text).then(function (ok) { if (!ok) agentToast(label('Could not share.', '共有できませんでした')); })
        .catch(function (err) {
          if (agentShareNeedsTap(err)) agentToast(label('The image is ready. Choose Share again.', '画像を用意しました。もう一度「共有」を押してください'));
          else if (!agentShareCancelled(err)) agentToast(label('Could not share.', '共有できませんでした'));
        });
    } });
    return items;
  }
  // AI の回答（統合人格は .agent-reply、3人格は .persona-card）
  var bar = el.querySelector(el.classList.contains('agent-reply') ? ':scope > .reaction-bar' : '.reaction-bar');
  if (!bar) return items;
  var press = function (act) { return function () { var b = agentBarButton(bar, act); if (b) b.click(); }; };
  if (agentBarButton(bar, 'copy')) items.push({ act: 'copy', icon: ICON_MENU_COPY, label: label('Copy', 'コピー'), run: function () { copyAgentReply(bar, true); } });
  items.push({ act: 'select', icon: ICON_MENU_SELECT, label: label('Select', '選択'), run: function () {
    var ctx = getReactionContext(bar);
    showPromptTextSheet(el.classList.contains('agent-reply') ? agentRichPlain(ctx.response) : ctx.response, null, el);
  } });
  if (agentBarButton(bar, 'share')) items.push({ act: 'share', icon: ICON_MENU_SHARE, label: label('Share', '共有'), run: press('share') });
  var speak = agentBarButton(bar, 'speak');
  if (speak) items.push({ act: 'speak', icon: ICON_MENU_SPEAK, label: speak.dataset.state && speak.dataset.state !== 'idle' ? label('Stop reading', '読み上げを止める') : label('Read aloud', '読み上げ'), run: press('speak') });
  if (agentBarButton(bar, 'retry')) items.push({ act: 'retry', icon: ICON_MENU_RETRY, label: label('Try again', 'もう一度'), run: press('retry') });
  var src = agentBarButton(bar, 'sources');
  if (src) items.push({ act: 'sources', icon: ICON_MENU_SOURCES, label: src.getAttribute('aria-label') || label('Sources', '出典'), run: press('sources') });
  if (agentBarButton(bar, 'rate') && !agentTemporary()) items.push({ rate: bar });
  return items;
}
// 再生成の指定はこの1回だけ。入力中の下書きと通常送信のモードは変えない。
function agentRetryModes(el) {
  return [['debate', tr('Debate', '討議')], ['fast', tr('Fast', '高速')], ['vote', tr('MAGI', '採決')]].map(function (choice) {
    return { act: 'retry-' + choice[0], icon: ICON_MENU_RETRY, label: choice[1], run: function () {
      if (agentBusy || agentPrivacyState.preparing || !el.isConnected) return;
      var retry = agentRetryFor(el);
      if (retry && !agentMention(retry.text)) {
        retry.mode = choice[0];
        sendAgentRetry(retry);
      }
    } };
  });
}
// custom（{ label, items }）を渡すと、吹き出し以外（保存した会話の行）の項目で開く。how の 'context' は右クリックの位置に出す
function openPromptMenu(el, anchor, how, point, retryModes, custom) {
  var replyMore = how === 'reply-more';
  var compact = replyMore || how === 'toolbar' || how === 'key-toolbar';
  var user = el.classList.contains('agent-user'), at = user && !compact ? Number(el.dataset.at) : 0;
  var items = custom ? custom.items : retryModes ? agentRetryModes(el) : agentMenuItems(el, compact, replyMore);
  if (!items.length && !at) return;
  closePromptMenu();
  var ja = agentMenuJa();
  var menu = document.createElement('div'); menu.className = 'prompt-menu'; menu.setAttribute('role', 'menu');
  if (compact) menu.classList.add('message-actions-menu');
  menu.setAttribute('aria-label', custom ? custom.label : retryModes ? tr('Regenerate in', '再生成するモード') : ja ? 'メッセージの操作' : 'Message actions');
  if (at) { var head = document.createElement('div'); head.className = 'prompt-menu-time'; head.textContent = agentReplyTimeText(at, ja, Date.now()); head.title = new Date(at).toLocaleString(ja ? 'ja-JP' : 'en-US', { dateStyle: 'full', timeStyle: 'short' }); menu.appendChild(head); }
  items.forEach(function (it) {
    if (it.rate) {
      // 絵文字のリアクションはメニューの上端に1列で並べ、＋でほかを開く（agentReactionPicker）。同じものを選ぶと取り消す（rateReply）
      var store = reactionStoreFor(it.rate), picker = agentReactionPicker(agentRatingOf(store && store[it.rate.dataset.target]), it.rate);
      picker.classList.add('prompt-menu-rate'); picker.setAttribute('role', 'group');
      picker.addEventListener('click', function (e) {
        var b = e.target.closest('button');
        if (!b) return;
        if (b.dataset.more) { e.stopPropagation(); toggleReactionMore(b); return; }
        closePromptMenu(); rateReply(it.rate, b.dataset.rate);
      });
      menu.insertBefore(picker, menu.firstChild); return;
    }
    var b = document.createElement('button'); b.type = 'button'; b.setAttribute('role', 'menuitem'); b.dataset.menu = it.act;
    b.innerHTML = it.icon; var s = document.createElement('span'); s.textContent = it.label; b.appendChild(s);
    if (it.act === 'retry-mode') b.setAttribute('aria-haspopup', 'menu');
    if (it.danger) b.classList.add('is-danger');
    b.addEventListener('click', function (e) {
      e.stopPropagation();
      if (it.act === 'retry-mode') { openPromptMenu(el, anchor, how, point, true); return; }
      // 取り消せない項目（confirm がある）は、1回目で確認の文に替え、同じ項目をもう一度押したときだけ実行する
      if (it.confirm && b.dataset.armed !== '1') { b.dataset.armed = '1'; b.classList.add('is-armed'); s.textContent = it.confirm; announceAgent(it.confirm); return; }
      closePromptMenu(); it.run();
    });
    menu.appendChild(b);
  });
  menu.addEventListener('keydown', function (e) {
    var list = Array.from(menu.querySelectorAll('button')), i = list.indexOf(document.activeElement);
    // Esc と Tab はメニューを閉じて開いた元へフォーカスを返す。メニューは body の末尾にあり、Tab で進めると引き出しなどのフォーカスの囲いの外へ出てしまう
    if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); e.stopPropagation(); var back = anchor; closePromptMenu(); if (back && back.focus) back.focus({ preventScroll: true }); }
    // 文字の無い質問は時刻だけで項目が無い（いまは中に入れないが、項目が無ければ矢印で動かさない）
    else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && list.length) { e.preventDefault(); list[(i + (e.key === 'ArrowDown' ? 1 : list.length - 1)) % list.length].focus(); }
  });
  menu.addEventListener('mouseenter', function () { clearTimeout(promptMenuClose); });
  menu.addEventListener('mouseleave', function () { if (how === 'hover') promptMenuClose = setTimeout(closePromptMenu, 250); });
  document.body.appendChild(menu);
  menu.agentAnchor = anchor; menu.agentHost = el; menu.agentHow = how; promptMenu = menu;
  if (how === 'press') { anchor.classList.add('is-pressed'); agentHaptic(8); }
  if (anchor.hasAttribute('aria-expanded')) anchor.setAttribute('aria-expanded', 'true');
  // 吹き出し（長押し）なら下に右寄せ、⋯（PC）なら下に左寄せ。背の高い回答は指の位置の下に出す。下に入らなければ上へ
  var r = anchor.getBoundingClientRect(), w = menu.offsetWidth, h = menu.offsetHeight, vw = window.innerWidth, vh = window.innerHeight;
  var rootStyle = getComputedStyle(document.documentElement);
  var safeTop = parseFloat(rootStyle.getPropertyValue('--safe-area-inset-top')) || 0;
  var safeBottom = parseFloat(rootStyle.getPropertyValue('--safe-area-inset-bottom')) || 0;
  if (!safeTop && !safeBottom) {
    var barEl = document.getElementById('bar'), inputLine = document.getElementById('agent-inputline');
    if (barEl) safeTop = Math.max(0, (parseFloat(getComputedStyle(barEl).paddingTop) || 0) - 8);
    if (inputLine) safeBottom = Math.max(0, (parseFloat(getComputedStyle(inputLine).paddingBottom) || 0) - 8);
  }
  var minTop = 8 + safeTop, maxBottom = vh - 8 - safeBottom;
  var byPoint = how === 'press' && point && r.height > vh * 0.3, atPoint = how === 'context' && point;
  var below = atPoint ? point.y + 2 : byPoint ? point.y + 16 : r.bottom + 8, above = atPoint ? point.y - 2 - h : byPoint ? point.y - 16 - h : r.top - 8 - h;
  var top = below + h > maxBottom ? Math.max(minTop, Math.min(above, maxBottom - h)) : Math.max(minTop, below);
  var left = atPoint ? point.x + 2 : byPoint ? point.x - w / 2 : how === 'press' || compact ? r.right - w : r.left;
  menu.style.top = top + 'px'; menu.style.left = Math.min(Math.max(8, left), vw - w - 8) + 'px';
  if (replyMore || retryModes || how === 'key' || how === 'key-toolbar') { var first = menu.querySelector('button'); if (first) first.focus({ preventScroll: true }); }
}
(function () {
  var fine = window.matchMedia && window.matchMedia('(hover: hover) and (pointer: fine)');
  var coarse = window.matchMedia && window.matchMedia('(pointer: coarse)');
  var promptDismissClick = false, promptDismissTimer = 0, promptSkipPress = false;
  // マウスで回答を指したら候補を出す。入ったとき（pointerover）と、中で動いたとき（pointermove）の両方で見る
  ['pointerover', 'pointermove'].forEach(function (t) {
    agentLog.addEventListener(t, function (e) {
      if (e.pointerType !== 'mouse' || !(fine && fine.matches)) return;
      if (e.target.closest('.rate-pop')) return;
      var host = e.target.closest('.agent-user, .agent-reply, .persona-card');
      if (host) showAgentHoverReactions(host);
    });
  });
  agentLog.addEventListener('pointerout', function (e) {
    var state = agentHoverReactions;
    if (state && !(e.relatedTarget && (state.host.contains(e.relatedTarget) || state.pop.contains(e.relatedTarget)))) deferAgentHoverReactionsClose();
  });
  agentLog.addEventListener('scroll', function () { closeAgentHoverReactions(false); }, { passive: true });
  window.addEventListener('resize', function () { closeAgentHoverReactions(false); });
  document.addEventListener('pointerdown', function (e) {
    if (agentHoverReactions && !agentHoverReactions.pop.contains(e.target) && !agentHoverReactions.host.contains(e.target) && !(promptMenu && promptMenu.contains(e.target))) closeAgentHoverReactions(false);
  });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeAgentHoverReactions(false); });
  document.addEventListener('visibilitychange', function () { if (document.hidden) closeAgentHoverReactions(false); });
  // 長押しで開く吹き出し。AI の回答はスマホだけ（PC は操作列がある）。リンク・ボタン・入力・確認質問・採決の表示の上では開かない
  function pressTarget(target) {
    if (!target || !target.closest || target.closest('a, button, input, textarea, select, label, summary, .agent-clarify, .magi-panel, .src-list, .agent-pages, .rate-pop')) return null;
    var span = target.closest('.agent-user > span');
    if (span) return { el: span.parentElement, anchor: span };
    if (!(coarse && coarse.matches)) return null;
    var reply = target.closest('.agent-reply:not(.streaming), .persona-card:not(.thinking)');
    return reply ? { el: reply, anchor: reply } : null;
  }
  agentLog.addEventListener('click', function (e) {
    if (promptSuppressClick) { promptSuppressClick = false; e.preventDefault(); e.stopPropagation(); return; }
    var badge = e.target.closest('button.msg-reaction, button.prompt-reaction');
    if (badge) {
      e.stopPropagation();
      if (!badge.disabled) {
        var bar = badge.parentElement.querySelector(':scope > .reaction-bar');
        closeRatePops(false); closePromptMenu();
        if (bar) rateReply(bar, badge.dataset.emoji);
      }
      return;
    }
    var replyMore = e.target.closest('.reply-bar [data-act="more"]');
    if (replyMore) {
      if (promptMenu && promptMenu.agentAnchor === replyMore) closePromptMenu();
      else openAfterComposer(replyMore.closest('.agent-reply'), replyMore, 'reply-more');
      return;
    }
    var more = e.target.closest('.prompt-more');
    if (!more) return;
    if (promptMenu && promptMenu.agentAnchor === more) { closePromptMenu(); return; }
    openAfterComposer(more.closest('.agent-user'), more, e.detail === 0 ? 'key' : 'click');
  }, true);
  // 入力欄から焦点が離れると入力欄が1段に縮み、末尾を合わせるスクロールが起きる。下のスクロールの見張りがそれでメニューを閉じないよう、
  // 先に縮めてから、そのスクロールが届いた後（次の描画）で開く。縮めなかったときはすぐ開く
  function openAfterComposer(el, anchor, how) {
    if (!yieldAgentComposer(how !== 'click')) { openPromptMenu(el, anchor, how); return; }
    requestAnimationFrame(function () { if (anchor.isConnected) openPromptMenu(el, anchor, how); });
  }
  // 長押し：指が 0.45 秒動かなければメニューを開く。動いたら（スクロール）やめる。離したときの click は捨てる
  agentLog.addEventListener('pointerdown', function (e) {
    if (e.pointerType === 'mouse' || promptSkipPress) return;
    // 2本目の指（ピンチなど）は長押しではない。前の指のタイマーも止める（上書きすると止められずに開いていた）
    if (promptPress) { clearTimeout(promptPress.timer); promptPress = null; return; }
    var hit = pressTarget(e.target);
    if (!hit) return;
    var point = { x: e.clientX, y: e.clientY };
    promptPress = { x: e.clientX, y: e.clientY, timer: setTimeout(function () {
      promptPress = null; promptSuppressClick = true;
      openPromptMenu(hit.el, hit.anchor, 'press', point);
    }, 450) };
  });
  function cancelPress(e) {
    if (!promptPress) return;
    if (e && e.type === 'pointermove' && Math.hypot(e.clientX - promptPress.x, e.clientY - promptPress.y) < 10) return;
    clearTimeout(promptPress.timer); promptPress = null;
  }
  ['pointermove', 'pointerup', 'pointercancel'].forEach(function (t) { agentLog.addEventListener(t, cancelPress); });
  // 離した（pointerup）ときも、スクロールに移って取り消された（pointercancel）ときも、捨てる印を戻す。戻さないと次のタップが効かない
  ['pointerup', 'pointercancel'].forEach(function (t) { agentLog.addEventListener(t, function () { setTimeout(function () { promptSuppressClick = false; }, 400); }); });
  agentLog.addEventListener('contextmenu', function (e) { if (pressTarget(e.target) && !(fine && fine.matches)) e.preventDefault(); });
  // ログが動いたら、ログの中の吹き出しに付いたメニューだけを閉じる（保存した会話の行のメニューは、ログのスクロールと関係がない）
  agentLog.addEventListener('scroll', function () { cancelPress(); if (promptMenu && !(promptMenu.agentAnchor && !agentLog.contains(promptMenu.agentAnchor))) closePromptMenu(); }, { passive: true });
  // 領域外タップでメニューを閉じる。トグルボタン（⋯ 等）起点だけボタン自身の再押下を click に任せ、長押し（press）は本文上を含め領域外すべてで閉じる
  document.addEventListener('pointerdown', function (e) {
    clearTimeout(promptDismissTimer);
    promptDismissClick = false;
    promptSkipPress = false;
    if (!promptMenu || promptMenu.contains(e.target)) return;
    // 長押し・右クリックで開いたメニューは、元の行・吹き出しの上を押しても閉じ、その click（会話を開くなど）を捨てる
    var fromPress = promptMenu.agentHow === 'press' || promptMenu.agentHow === 'context';
    if (!fromPress && promptMenu.agentAnchor && promptMenu.agentAnchor.contains(e.target)) return;
    cancelPress();
    closePromptMenu();
    if (fromPress) {
      promptSkipPress = true;
      promptDismissClick = true;
      if (e.target && e.target.closest && e.target.closest('input, textarea, select')) e.preventDefault();
    }
  }, true);
  document.addEventListener('click', function (e) {
    if (!promptDismissClick) return;
    clearTimeout(promptDismissTimer);
    promptDismissClick = false;
    e.preventDefault(); e.stopPropagation();
  }, true);
  ['pointerup', 'pointercancel'].forEach(function (t) {
    document.addEventListener(t, function () {
      promptSkipPress = false;
      if (!promptDismissClick) return;
      clearTimeout(promptDismissTimer);
      promptDismissTimer = setTimeout(function () { promptDismissClick = false; }, 400);
    }, true);
  });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && promptMenu && !promptMenu.contains(document.activeElement)) closePromptMenu(); });
  window.addEventListener('resize', function () { closePromptMenu(); });
})();
// AGENT_MSG_MENU_END

(function () {
  var plugin = nativeAndroid && window.Capacitor.Plugins && window.Capacitor.Plugins.MagiScreenshot;
  // ネイティブのプラグインの addListener は Promise を返さない（戻り値に .catch が無い）。Promise.resolve で包み、
  // 登録の失敗で以降の初期化（履歴・ネイティブ受信の準備）を止めない
  if (plugin && plugin.addListener) {
    try { Promise.resolve(plugin.addListener('screenshot', showShotCard)).catch(function () {}); } catch (_) {}
  }
})();
// ［出典］の一覧は下からのシート。アイコンは Worker が付けたものだけで、画面から出典のサイトへ取りに行かない
function showAgentSourcesSheet(btn, item) {
  var open = document.getElementById('agent-sources-panel');
  if (open) { removeAgentPanel(open); return; }
  var data = cleanAgentSources(item.sources, item.content);
  if (!data) return;
  closeAgentPanels();
  var panel = document.createElement('div');
  panel.id = 'agent-sources-panel'; panel.className = 'agent-panel agent-sheet fade-in';
  panel.innerHTML = '<div class="agent-sheet-body" role="dialog" aria-modal="true" aria-label="' + tr('Sources', '出典') + '">'
    + '<div class="agent-panel-head"><span class="t">' + tr('Sources', '出典') + '</span><button type="button" class="agent-panel-close" aria-label="' + tr('Close', '閉じる') + '">✕</button></div>'
    + '<div class="src-list"></div></div>';
  var list = panel.querySelector('.src-list');
  data.items.forEach(function (it) { list.appendChild(agentSourceRowEl(it)); });
  panel.onAgentClose = function () { btn.setAttribute('aria-expanded', 'false'); if (btn.isConnected) btn.focus({ preventScroll: true }); };
  panel.addEventListener('click', function (e) { if (e.target === panel) removeAgentPanel(panel); });
  panel.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { e.preventDefault(); removeAgentPanel(panel); return; }
    if (e.key !== 'Tab') return;
    var items = panel.querySelectorAll('button:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])');
    var first = items[0], last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });
  bindSheetSwipe(panel, panel.querySelector('.agent-sheet-body'), list, false);
  panel.querySelector('.agent-panel-close').addEventListener('click', function () { removeAgentPanel(panel); });
  document.getElementById('app').appendChild(panel);
  btn.setAttribute('aria-expanded', 'true');
  panel.querySelector('.agent-panel-close').focus({ preventScroll: true });
}

// インストール済みのPWA・ネイティブアプリには追加の案内を出さない。
var WEB_INSTALL = !(window.Capacitor && window.Capacitor.isNativePlatform())
  && !navigator.standalone && !window.matchMedia('(display-mode: standalone)').matches;
// 言語を切り替えたら描き直すので、毎回組み立てる
// AGENT_MANAGEMENT_BEGIN
function agentSettingsSection(title, content) {
  return '<section class="agent-settings-section"><h3>' + title + '</h3>' + content + '</section>';
}
// 説明は表に出す1〜2文だけにする。細かい扱いは「MAGIについて」の FAQ かプライバシーポリシーに書く
function agentSettingCard(id, title, hint, options) {
  options = options || {};
  return '<div class="agent-settings-card"' + (options.id ? ' id="' + options.id + '"' : '') + (options.hidden ? ' hidden' : '') + '>'
    + '<div class="agent-setting"><div class="agent-setting-copy"><span class="agent-setting-title" id="' + id + '-label">' + title + '</span><p id="' + id + '-note">' + hint + '</p></div>'
    + '<button type="button" role="switch" id="' + id + '-toggle" aria-labelledby="' + id + '-label" aria-describedby="' + id + '-note" aria-checked="false"' + (options.disabled ? ' disabled' : '') + '><span></span></button></div>'
    + (options.more || '') + '<p id="' + id + '-status" role="status"></p></div>';
}
// 外観: カラーモードは Claude と同じく絵の3択（ライト・ダーク・システム。既定はシステム）、言語は行を押して English／Japanese から選ぶ。
// 反映は画面ごとの agentColorMode()・setAgentColorMode()・setLanguage() に任せる。絵は自前の簡単な画面の図。
var AGENT_COLOR_MODES = [['light', 'Light', 'ライト'], ['dark', 'Dark', 'ダーク'], ['system', 'System', 'システム']];
var AGENT_LANGUAGES = [['en', 'English'], ['ja', '日本語']];
function agentColorArt(c) {
  return '<rect width="88" height="56" rx="8" fill="' + c[0] + '"/><rect x="10" y="10" width="40" height="6" rx="3" fill="' + c[1] + '"/>'
    + '<rect x="10" y="22" width="68" height="5" rx="2.5" fill="' + c[2] + '"/><rect x="10" y="31" width="54" height="5" rx="2.5" fill="' + c[2] + '"/>'
    + '<rect x="10.5" y="42.5" width="67" height="8" rx="4" fill="' + c[3] + '" stroke="' + c[1] + '"/>';
}
function agentColorModeArt(mode) {
  var light = ['#f3f4f6', '#c7cbd1', '#e2e5e9', '#ffffff'], dark = ['#0c0c0e', '#52525b', '#27272a', '#18181b'];
  // システムは左がライト、右がダーク（右半分だけを内側の svg で切り出す）
  var body = mode === 'dark' ? agentColorArt(dark) : mode === 'light' ? agentColorArt(light)
    : agentColorArt(light) + '<svg x="44" width="44" height="56" viewBox="44 0 44 56">' + agentColorArt(dark) + '</svg>';
  return '<svg class="agent-color-art" viewBox="0 0 88 56" aria-hidden="true" focusable="false">' + body + '</svg>';
}
function agentAppearanceHTML() {
  return '<div class="agent-settings-card agent-appearance-card"><span class="agent-setting-title" id="color-mode-label">' + tr('Color mode', 'カラーモード') + '</span>'
    + '<div class="agent-color-modes" role="radiogroup" aria-labelledby="color-mode-label">' + AGENT_COLOR_MODES.map(function (m) {
      return '<button type="button" role="radio" class="agent-color-mode" data-color-mode="' + m[0] + '" data-value="' + m[0] + '" aria-checked="false" tabindex="-1">' + agentColorModeArt(m[0]) + '<span>' + tr(m[1], m[2]) + '</span></button>';
    }).join('') + '</div>'
    + '<div class="agent-language"><button type="button" id="btn-lang" aria-expanded="false" aria-controls="agent-language-options"><span class="agent-setting-title" id="language-label">' + tr('Language', '言語') + '</span><span id="btn-lang-value"></span></button>'
    + '<div id="agent-language-options" role="radiogroup" aria-labelledby="language-label" hidden>' + AGENT_LANGUAGES.map(function (l) {
      // 選択肢は各言語の名前で書くので、読み上げもその言語で読むよう lang を付ける
      return '<button type="button" role="radio" data-lang="' + l[0] + '" data-value="' + l[0] + '" lang="' + l[0] + '" aria-checked="false" tabindex="-1">' + l[1] + '</button>';
    }).join('') + '</div></div></div>';
}
// 選択中の1つだけを Tab で選べる。矢印キーで隣へ移り、selectOnMove ならそのまま選ぶ（ラジオボタンと同じ操作）。
// 選び直すと画面ごと描き直す言語は、矢印では移るだけにして、押す・Enter・Space で選ぶ
function bindAgentRadioGroup(group, value, choose, selectOnMove) {
  var items = Array.from(group.querySelectorAll('[role="radio"]'));
  function mark(current) {
    items.forEach(function (item) { var on = item.dataset.value === current; item.setAttribute('aria-checked', String(on)); item.tabIndex = on ? 0 : -1; });
  }
  items.forEach(function (item, i) {
    item.addEventListener('click', function () { choose(item.dataset.value); });
    item.addEventListener('keydown', function (e) {
      var step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
      if (!step) return;
      e.preventDefault();
      var next = items[(i + step + items.length) % items.length];
      items.forEach(function (other) { other.tabIndex = other === next ? 0 : -1; });
      next.focus();
      if (selectOnMove) choose(next.dataset.value);
    });
  });
  mark(value);
  return mark;
}
// 端末・別のタブ・トップページの歯車でモードが変わったら、開いている設定画面の印を付け直す（見張りは1つだけ）
var agentAppearanceRemark = null;
if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('agent-color-mode', function () { if (agentAppearanceRemark) agentAppearanceRemark(); });
function bindAgentAppearance(panel, chooseLanguage) {
  var markMode = bindAgentRadioGroup(panel.querySelector('.agent-color-modes'), agentColorMode(), function (mode) { setAgentColorMode(mode); markMode(agentColorMode()); }, true);
  agentAppearanceRemark = function () { if (panel.isConnected) markMode(agentColorMode()); else agentAppearanceRemark = null; };
  var current = agentMenuJa() ? 'ja' : 'en', row = panel.querySelector('#btn-lang'), options = panel.querySelector('#agent-language-options');
  panel.querySelector('#btn-lang-value').textContent = AGENT_LANGUAGES.filter(function (l) { return l[0] === current; })[0][1];
  // 閉じるときは、矢印で移った Tab の行き先を選択中の言語に戻す
  function expand(open) { row.setAttribute('aria-expanded', String(open)); options.hidden = !open; if (!open) markLanguage(current); }
  row.addEventListener('click', function () {
    var open = row.getAttribute('aria-expanded') !== 'true';
    expand(open);
    if (open) options.querySelector('[aria-checked="true"]').focus({ preventScroll: true });
  });
  options.addEventListener('keydown', function (e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); expand(false); row.focus(); } });
  var markLanguage = bindAgentRadioGroup(options, current, function (lang) {
    if (lang === current) { expand(false); row.focus(); return; }
    chooseLanguage(lang);
    // 破棄の確認で取り消したときは、今の言語の印とフォーカスに戻す
    if (panel.isConnected) { markLanguage(current); options.querySelector('[aria-checked="true"]').focus({ preventScroll: true }); }
  });
}
function agentPersonalizationFormHTML() {
  return '<form class="agent-personalization-form agent-settings-card"><div class="agent-settings-fields">'
    + '<label for="personal-instructions" id="personal-instructions-label">' + tr('Custom instructions', 'カスタム指示') + '<small id="personal-instructions-count"></small></label><textarea id="personal-instructions" rows="3" autocomplete="off" placeholder="' + tr('How would you like MAGI to respond?', '例：簡潔に、結論から回答') + '"></textarea></div>'
    + '<div class="personal-actions" hidden><button type="submit">' + tr('Save', '保存') + '</button><button type="button" data-personal="cancel">' + tr('Cancel', 'キャンセル') + '</button></div><p id="personal-status" role="status"></p></form>';
}
function agentHistorySettingHTML(native) {
  return '<div class="agent-settings-card"><p id="history-storage-status" class="agent-settings-meta" role="status"></p>' + (native ? '' : '<p id="history-persist-status" class="agent-settings-meta" role="status"></p>')
    + '<div class="native-settings-actions" id="history-actions"><button type="button" id="history-export">' + tr('Export all chats', '全会話を書き出す') + '<small>' + tr('JSON · without images', 'JSON形式・画像を除く') + '</small></button>'
    + '<button type="button" id="history-import">' + tr('Import chats', '会話を読み込む') + '<small>' + tr('From an exported JSON file', '書き出したJSONファイルから') + '</small></button>'
    + (native ? '' : '<button type="button" id="history-persist" hidden>' + tr('Protect saved chats', '会話を保護する') + '<small>' + tr('Ask the browser to keep them', 'ブラウザに保持を求める') + '</small></button>')
    + '<button type="button" id="history-clear" class="agent-setting-danger">' + tr('Delete all chats', '全会話を削除') + '<small>' + tr('Clear history on this device', 'この端末の履歴を削除') + '</small></button></div>'
    + '<input type="file" id="history-import-file" hidden' + (native ? '' : ' accept=".json,application/json"') + '></div>';
}
// 端末に保存するオン・オフの設定。onByDefault なら明示的にオフ（'0'）にしない限りオン、違えば '1' のときだけオン。
// 設定を読めなければオフに倒す
function agentFlag(key, onByDefault) {
  try { var value = localStorage.getItem(key); return onByDefault ? value !== '0' : value === '1'; }
  catch (_) { return false; }
}
// 会話や、アカウントに保存する設定を変えたら、少し待ってまとめて同期する（サインインしていなければ何もしない）
function agentSyncSoon() { if (typeof accountSync !== 'undefined' && accountSync) accountTouch(); }
// agentSettingCard のスイッチ（#<id>-toggle・#<id>-status）を agentFlag の設定につなぐ。保存できなければ状態の行に出す
function bindAgentFlagSetting(panel, id, key, onByDefault) {
  var toggle = panel.querySelector('#' + id + '-toggle'), status = panel.querySelector('#' + id + '-status');
  if (!toggle) return;
  // 会話の読み込みで設定を置き換えたときに表示を合わせ直す（agentRefreshImportedSettings）
  toggle.dataset.flagKey = key; toggle.dataset.flagDefault = onByDefault ? '1' : '0';
  toggle.setAttribute('aria-checked', String(agentFlag(key, onByDefault)));
  toggle.addEventListener('click', function () {
    try {
      localStorage.setItem(key, agentFlag(key, onByDefault) ? '0' : '1'); agentSyncSoon();
      toggle.setAttribute('aria-checked', String(agentFlag(key, onByDefault))); if (status) status.textContent = '';
    } catch (_) { if (status) status.textContent = tr('Could not save this setting.', '設定を保存できませんでした。'); }
  });
}
// MAGIモードは明示的にオンにした端末だけで許可する。高速モード中はオフとして扱い、設定を読めなければオフ。
function magiModeEnabled() {
  try { return agentFlag('magi_mode_enabled', false) && localStorage.getItem('magi_reply_mode') !== 'fast'; }
  catch (_) { return false; }
}
function locationServiceEnabled() { return agentFlag('magi_location_enabled', true); }
// 会話をサイト（D1）に保存するか。明示的にオフにしない限り保存する。設定を読めないときは保存しない側に倒す
function conversationStorageEnabled() { return agentFlag('magi_conversation_storage', true); }
// 送信の本文に足す印。一時チャットと設定オフでは送らない（Worker は印が無ければ保存しない）
function conversationStorageFields(conversationId) {
  return conversationStorageEnabled() && !agentTemporary() ? { conversation_storage: true, conversation_id: conversationId } : {};
}
function conversationStorageSettingHTML() {
  return agentSettingCard('conversation-storage', tr('Save chats on the site', '会話をサイトに保存'),
    tr('To improve MAGI, your questions and its replies are saved with your IP address for up to one year. Turning this off keeps what is already saved, and exchanges you react to are still saved.', 'MAGIの改善のため、質問と回答をIPアドレスと一緒に最長1年保存します。オフにしても保存済みの分は残り、リアクションを付けたやり取りは保存します。'));
}
function bindConversationStorageSetting(panel) { bindAgentFlagSetting(panel, 'conversation-storage', 'magi_conversation_storage', true); }
function agentManagementNative() { return typeof nativeAndroid !== 'undefined' && nativeAndroid; }
function agentWebNotificationsEnabled() { return agentFlag('magi_notifications_enabled', false); }
async function agentWebNotificationSupport() {
  if (!window.isSecureContext || !window.Notification || typeof window.Notification.requestPermission !== 'function') return { supported: false };
  var registration = null;
  try { if (navigator.serviceWorker) registration = await navigator.serviceWorker.getRegistration(); } catch (_) {}
  var mobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || /Macintosh/i.test(navigator.userAgent) && navigator.maxTouchPoints > 1;
  return { supported: !!(registration && registration.active && registration.showNotification) || !mobile, registration: registration };
}
var agentWebNotice = null;
async function agentNotifyWebReply() {
  if (agentManagementNative() || agentTemporary() || !agentWebNotificationsEnabled()
    || !document.hidden && (!document.hasFocus || document.hasFocus())) return;
  try {
    var support = await agentWebNotificationSupport();
    if (!support.supported || !agentWebNotificationsEnabled() || agentTemporary() || window.Notification.permission !== 'granted'
      || !document.hidden && (!document.hasFocus || document.hasFocus())) return;
    var options = { body: tr('Your reply is ready.', '回答が届きました。'), tag: 'magi-reply' };
    if (support.registration && support.registration.active) await support.registration.showNotification('MAGI', options);
    else {
      if (agentWebNotice) agentWebNotice.close();
      agentWebNotice = new window.Notification('MAGI', options);
      agentWebNotice.onclick = function () { this.close(); window.focus(); if (typeof openAgentDock === 'function') openAgentDock(); };
    }
  } catch (_) { announceAgent(tr('Could not show the notification. Check browser permissions.', '通知を表示できませんでした。ブラウザの許可を確認してください。')); }
}
function agentWebHistoryData() {
  var saved = agentStoredSessions();
  if (!Array.isArray(saved)) throw new Error('invalid_history');
  var id = localStorage.getItem('magi_current_session_id');
  // 進行中の会話の本文は、同じ会話 ID と組のときだけ使う（別のタブが別の会話の本文を書いた後は、保存した会話の分を使う）。
  // 壊れていても、保存した会話の書き出しまで止めない
  var owner = localStorage.getItem('magi_current_history_id'), row = saved.find(function (s) { return s && s.id === id; });
  var history = owner !== null && owner !== (id || '') ? null : safeParse(localStorage.getItem('magi_current_history'), null);
  if (!Array.isArray(history)) history = row && Array.isArray(row.history) ? row.history : [];
  // 言語と共有文書は付随の情報なので、壊れていても件数表示・書き出しを止めずに捨てる（会話を開くときと同じ扱い）
  var current = id && !id.startsWith('temporary_') ? { id: id, title: localStorage.getItem('magi_current_title') || '', history: history,
    language: safeParse(localStorage.getItem('magi_current_language'), null), shared: safeParse(localStorage.getItem('magi_current_shared'), null) } : null;
  // サムネ・元画像の参照も除外し、通常会話の保存済みデータだけを書き出す。
  function withoutImages(value) {
    if (Array.isArray(value)) return value.map(withoutImages);
    if (!value || typeof value !== 'object') return value;
    if (value.type === 'image_url') return { type: 'text', text: '[Image omitted]' };
    var result = Object.create(null);
    Object.keys(value).forEach(function (key) { if (key !== 'file') result[key] = withoutImages(value[key]); });
    return result;
  }
  return agentExportDocument({ exportedAt: new Date().toISOString(), sessions: withoutImages(saved.filter(function (row) { return row && row.mode !== 'temporary' && !(typeof row.id === 'string' && row.id.startsWith('temporary_')); })), current: withoutImages(current) });
}
// 全削除。localStorage の項目を消してから（失敗したら元に戻す）、新しい保存先を消す。途中で失敗しても正本を先に消さない。
async function agentClearWebHistory(unchanged) {
  var before = unchanged ? accountScreen() : null, kept = false; // 待つ前に取る
  await agentWebHistoryReady();
  var keys = ['magi_saved_sessions', 'magi_current_history', 'magi_current_history_id', 'magi_current_session_id', 'magi_current_title', 'magi_current_language', 'magi_current_shared'];
  var previous = keys.map(function (key) { return localStorage.getItem(key); });
  // 新しい保存先（IndexedDB）を消せなかったときも元に戻す。別のタブへの知らせ（magi_history_cleared）は両方を消せてから出す
  try {
    keys.forEach(function (key) { localStorage.removeItem(key); });
    if (keys.some(function (key) { return localStorage.getItem(key) !== null; })) throw new Error('history_not_deleted');
    if (typeof webHistory !== 'undefined' && webHistory && webHistory.active) await webHistory.clear(unchanged);
    localStorage.setItem('magi_history_cleared', String(Date.now()) + '_' + Math.random().toString(36).slice(2));
  } catch (error) {
    keys.forEach(function (key, i) { try { if (previous[i] !== null) localStorage.setItem(key, previous[i]); } catch (_) {} });
    throw error;
  }
  if (before) kept = accountResetCleared(before); // サインアウト。待つ間に書いたものは残し、呼び出し側に知らせる
  else { agentInvalidateSuspended(null); if (!agentTemporary()) resetAgent(true); }
  if (typeof renderSavedSessionsList === 'function') renderSavedSessionsList();
  return kept;
}
// 書き出しファイルの形（Web・PWA・Androidで共通）。version 1 は設定を持たない旧形式で、読み込みは両方を受け付ける。
// 所有者・端末を表す ID は書かない。画像は含めず、除いた数を omitted に書く。
var AGENT_EXPORT_SCHEMA = 'magi-history', AGENT_IMPORT_MAX_BYTES = 20 * 1048576, AGENT_IMPORT_MAX_ROWS = 1000, AGENT_IMAGE_OMITTED = '[Image omitted]';
// 書き出し・読み込みする設定。通知（端末の許可）・受信方式・画面の状態は端末ごとのものなので含めない。
var AGENT_EXPORT_SETTINGS = ['magi_personalization_v1', 'magi_memory_v1', 'magi_reply_mode', 'magi_debate_open', 'magi_conversation_storage', 'magi_mode_enabled', 'magi_location_enabled', 'magi_emoji_recent'];
// Android はファイル名に会話 ID を使うので、読み込む ID はその形に絞る。
var AGENT_IMPORT_ID = /^[a-zA-Z0-9_-]{1,160}$/;
function agentAppVersion() { return typeof APP_VERSION === 'string' ? APP_VERSION : typeof AGENT_SCREEN_VERSION === 'string' ? AGENT_SCREEN_VERSION : ''; }
function agentCountOmittedImages(value) {
  if (Array.isArray(value)) return value.reduce(function (n, v) { return n + agentCountOmittedImages(v); }, 0);
  if (!value || typeof value !== 'object') return 0;
  if (value.type === 'text' && value.text === AGENT_IMAGE_OMITTED) return 1;
  return Object.keys(value).reduce(function (n, key) { return n + agentCountOmittedImages(value[key]); }, 0);
}
// パーソナライズは使うときと同じ形に整えてから書き出す（前の版でオフにしていた呼び方・指示は使わないので、書き出しにも含めない）。
// 形の違う値は書き出さない
function agentExportSettings() {
  var out = {};
  AGENT_EXPORT_SETTINGS.forEach(function (key) {
    try {
      var value = localStorage.getItem(key);
      if (value !== null) out[key] = key === 'magi_personalization_v1' ? JSON.stringify(cleanAgentPersonalization(JSON.parse(value))) : value;
    } catch (_) {}
  });
  return out;
}
// 画像を除いた会話（version 1 の形）に、版・設定・除いた画像の数を足す。
function agentExportDocument(data) {
  return { schema: AGENT_EXPORT_SCHEMA, version: 2, app: agentAppVersion(), exportedAt: data.exportedAt || new Date().toISOString(),
    sessions: data.sessions, current: data.current || null, settings: agentExportSettings(),
    omitted: { images: agentCountOmittedImages([data.sessions, data.current]) } };
}
function agentImportError(code) { var error = new Error('import_' + code); error.code = code; return error; }
function agentImportSession(row, fallbackTime) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) throw agentImportError('invalid');
  if (row.mode === 'temporary' || typeof row.id === 'string' && row.id.indexOf('temporary_') === 0) return null;
  if (typeof row.id !== 'string' || !AGENT_IMPORT_ID.test(row.id) || !Array.isArray(row.history) || row.title != null && (typeof row.title !== 'string' || row.title.length > 500)) throw agentImportError('invalid');
  var time = row.timestamp == null ? fallbackTime : row.timestamp;
  if (typeof time !== 'number' || !isFinite(time) || time < 0) throw agentImportError('invalid');
  // 画面の検査を通らない発言が1つでもあれば、ファイル全体を断る（黙って欠けた会話を作らない）。
  var history = cleanHistory(row.history);
  if (history.length !== row.history.length) throw agentImportError('invalid');
  var session = { id: row.id, timestamp: time, title: row.title || '', history: history };
  if (row.pinned === true) session.pinned = true;
  if (row.unread === true) session.unread = true;
  if (row.custom_title === true) session.custom_title = true;
  if (row.reply_language != null && typeof cleanReplyLanguage === 'function') { var language = cleanReplyLanguage(row.reply_language); if (language) session.reply_language = language; }
  if (row.shared != null && typeof cleanAgentShared === 'function') { var shared = cleanAgentShared(row.shared); if (shared) session.shared = shared; }
  return session;
}
// ファイルを検査して、会話と設定を取り出す。どこかが壊れていれば、何も変えずに断る。
function agentParseImport(text) {
  var doc;
  try { doc = JSON.parse(text); } catch (_) { throw agentImportError('invalid'); }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw agentImportError('invalid');
  if (!(doc.version === 1 || doc.version === 2 && doc.schema === AGENT_EXPORT_SCHEMA)) throw agentImportError('version');
  if (!Array.isArray(doc.sessions)) throw agentImportError('invalid');
  if (doc.sessions.length > AGENT_IMPORT_MAX_ROWS) throw agentImportError('too_many');
  var fallback = Date.parse(doc.exportedAt); if (!isFinite(fallback)) fallback = 0;
  var sessions = [], ids = new Set();
  doc.sessions.forEach(function (row) {
    var session = agentImportSession(row, fallback); if (!session) return;
    if (ids.has(session.id)) throw agentImportError('invalid');
    ids.add(session.id); sessions.push(session);
  });
  var current = doc.current;
  if (current != null) {
    if (typeof current !== 'object' || Array.isArray(current)) throw agentImportError('invalid');
    // 現在の会話は、保存一覧に無いときだけ1件の会話として足す。
    if (current.id && !ids.has(current.id) && Array.isArray(current.history) && current.history.length) {
      var session = agentImportSession({ id: current.id, title: current.title, history: current.history, timestamp: fallback, shared: current.shared,
        reply_language: current.language && current.language.reply_language }, fallback);
      if (session) { ids.add(session.id); sessions.push(session); }
    }
  }
  var settings = null;
  if (doc.version === 2 && doc.settings != null) {
    if (typeof doc.settings !== 'object' || Array.isArray(doc.settings)) throw agentImportError('invalid');
    settings = {};
    Object.keys(doc.settings).forEach(function (key) {
      if (AGENT_EXPORT_SETTINGS.indexOf(key) < 0) return; // 新しい版で増えた、この画面の知らない設定は読まない
      var value = doc.settings[key];
      if (typeof value !== 'string' || value.length > 20000) throw agentImportError('invalid');
      if (key === 'magi_personalization_v1' || key === 'magi_memory_v1' || key === 'magi_emoji_recent') {
        var parsed; try { parsed = JSON.parse(value); } catch (_) { throw agentImportError('invalid'); }
        if (!parsed || typeof parsed !== 'object') throw agentImportError('invalid');
        // 形の違う値で上書きすると、読むときに既定値（オフ・空）へ落ちて、今のパーソナライズを黙って失う。読む側と同じ検査を通し、整えた値を書く
        if (key === 'magi_personalization_v1') { try { value = JSON.stringify(cleanAgentPersonalization(parsed)); } catch (_) { throw agentImportError('invalid'); } }
        else if (key === 'magi_memory_v1') { try { value = JSON.stringify(cleanAgentMemory(parsed)); } catch (_) { throw agentImportError('invalid'); } }
        else if (!Array.isArray(parsed) || !parsed.every(function (em) { return typeof em === 'string' && em.length <= 64; })) throw agentImportError('invalid');
      }
      // スイッチは '1'/'0'、返答のモードは 'debate'/'fast' だけ（agentFlag・agentReplyMode が読む形）
      else if (key === 'magi_reply_mode' ? ['debate', 'fast'].indexOf(value) < 0 : ['0', '1'].indexOf(value) < 0) throw agentImportError('invalid');
      settings[key] = value;
    });
  }
  return { sessions: sessions, settings: settings, images: agentCountOmittedImages([doc.sessions, doc.current]) };
}
// 手元の会話に重ねる。同じ ID は新しい方を残し、開いている会話は置き換えない（画面の中身で上書きし直すため）。
// 上限を超える分は、手元の会話ではなく読み込む側の古い会話を読まない。
function agentPlanImport(parsed, local, max, openId) {
  function newer(a, b) { return (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0); }
  var mine = new Map(), add = [], replace = [], kept = 0;
  local.forEach(function (session) { if (session && session.id) mine.set(session.id, session); });
  parsed.sessions.forEach(function (session) {
    var own = mine.get(session.id);
    if (!own) add.push(session);
    else if (session.id !== openId && JSON.stringify(own) !== JSON.stringify(session) && session.timestamp > (Number(own.timestamp) || 0)) replace.push(session);
    else kept++;
  });
  add.sort(newer);
  var room = Math.max(0, max - local.length), skipped = Math.max(0, add.length - room);
  add = add.slice(0, room);
  var merged = new Map(mine);
  replace.concat(add).forEach(function (session) { merged.set(session.id, session); });
  return { list: Array.from(merged.values()).sort(newer), add: add.length, replace: replace.length, kept: kept, skipped: skipped };
}
async function agentStoreSessions(list) {
  if (typeof nativeHistory !== 'undefined' && nativeHistory && nativeHistory.active) { nativeHistory.setSessions(list); await nativeHistory.flush(); return; }
  if (typeof webHistory !== 'undefined' && webHistory && webHistory.active) { webHistory.setSessions(list); await webHistory.flush(); return; }
  // 容量を超えたら投げる（古い会話を黙って捨てて入れない）。
  localStorage.setItem('magi_saved_sessions', JSON.stringify(list));
}
function agentImportMessage(error) {
  var code = error && error.code;
  return code === 'too_large' ? tr('The file is too large (20 MB max). Nothing was changed.', 'ファイルが大きすぎます（20MBまで）。何も変更していません。')
    : code === 'version' ? tr('This file is not a MAGI export this app can read. Nothing was changed.', 'この画面で読めない形式・版のファイルです。何も変更していません。')
    : code === 'too_many' ? tr('The file has too many chats (1,000 max). Nothing was changed.', '会話が多すぎるファイルです（1,000件まで）。何も変更していません。')
    : code === 'invalid' ? tr('The file is damaged or is not a MAGI export. Nothing was changed.', '壊れているか、MAGIの書き出しではないファイルです。何も変更していません。')
    : code === 'storage' ? tr('Saved chats are not open yet, so nothing was imported. Reopen and try again.', '保存した会話を開けていないため、読み込みませんでした。開き直してから試してください。')
    : code === 'busy' ? tr('Cannot import during a reply or a temporary chat. Nothing was changed.', '回答中・一時チャット中は読み込めません。何も変更していません。')
    : tr('Could not import chats. Existing chats are kept.', '会話を読み込めませんでした。既存の会話は保持しています。');
}
// 読み込んだ設定に、開いている設定画面のスイッチ・パーソナライズの入力欄と、入力欄の返答モードを合わせる。
// 合わせないと画面は古い値のまま残り、パーソナライズの保存が「別のタブで設定が変更されました」で止まる。
function agentRefreshImportedSettings(panel, keys) {
  panel.querySelectorAll('[data-flag-key]').forEach(function (toggle) {
    toggle.setAttribute('aria-checked', String(agentFlag(toggle.dataset.flagKey, toggle.dataset.flagDefault === '1')));
  });
  if ((keys.indexOf('magi_reply_mode') >= 0 || keys.indexOf('magi_mode_enabled') >= 0) && typeof renderAgentReplyMode === 'function') { agentReplyModeValue = undefined; renderAgentReplyMode(); }
  if (keys.indexOf('magi_personalization_v1') >= 0) panel.dispatchEvent(new CustomEvent('agent-personalization-imported'));
  if (keys.indexOf('magi_memory_v1') >= 0) panel.dispatchEvent(new CustomEvent('agent-memory-imported'));
}
// 「会話を読み込む」。検査・確認・保存の順で進め、確認の前には何も変えない。
function bindAgentHistoryImport(panel, status, refresh) {
  var input = panel.querySelector('#history-import-file'), button = panel.querySelector('#history-import');
  if (!input || !button) return;
  button.addEventListener('click', function () {
    if (agentBusy || agentPrivacyState.preparing || agentTemporary()) { status.textContent = agentImportMessage(agentImportError('busy')); return; }
    input.value = ''; input.click();
  });
  input.addEventListener('change', async function () {
    var file = input.files && input.files[0]; input.value = '';
    if (!file) return;
    var plan, parsed, keys;
    try {
      if (file.size > AGENT_IMPORT_MAX_BYTES) throw agentImportError('too_large');
      parsed = agentParseImport(await file.text());
      if (typeof webHistory !== 'undefined' && webHistory && webHistory.active) { await webHistory.ready; if (!webHistory.loaded) throw agentImportError('storage'); }
      var max = typeof nativeAndroid !== 'undefined' && nativeAndroid ? Infinity : typeof MAX_SAVED_SESSIONS === 'number' ? MAX_SAVED_SESSIONS : 50;
      plan = agentPlanImport(parsed, agentStoredSessions(), max, typeof currentSessionId === 'string' ? currentSessionId : null);
      // 名前はアカウントのプロフィールで決めるので、ファイルの古い名前は読み込まない（この端末の今のものを残す）
      if (parsed.settings && parsed.settings.magi_personalization_v1) {
        var personal = JSON.parse(parsed.settings.magi_personalization_v1);
        parsed.settings.magi_personalization_v1 = JSON.stringify(cleanAgentPersonalization({ version: 1, enabled: true, preferred_name: readAgentPersonalization().preferred_name, custom_instructions: personal.enabled ? personal.custom_instructions : '' }));
      }
      // 値が今と同じ設定は置き換えに数えない。
      keys = parsed.settings ? Object.keys(parsed.settings).filter(function (key) { try { return localStorage.getItem(key) !== parsed.settings[key]; } catch (_) { return true; } }) : [];
    } catch (error) { status.textContent = agentImportMessage(error); return; }
    if (!plan.add && !plan.replace && !keys.length) { status.textContent = tr('No new chats or settings to import.', '読み込む新しい会話・設定はありませんでした。'); return; }
    var lines = [tr('Import this file?', 'このファイルを読み込みますか？'),
      tr('New chats: ', '追加する会話：') + plan.add, tr('Chats replaced with newer versions: ', '新しい内容で置き換える会話：') + plan.replace];
    if (plan.kept) lines.push(tr('Kept as they are (same, newer here, or open now): ', 'そのまま残す会話（同じ・手元が新しい・開いている）：') + plan.kept);
    if (plan.skipped) lines.push(tr('Older chats not imported because of the limit: ', '上限のため読み込まない古い会話：') + plan.skipped);
    if (keys.length) lines.push(tr('Settings replaced (custom instructions, etc.): ', '置き換える設定（カスタム指示など）：') + keys.length);
    if (parsed.images) lines.push(tr('Images are not in the file.', '画像はファイルに含まれていません。'));
    if (!window.confirm(lines.join(String.fromCharCode(10)))) return;
    if (agentBusy || agentPrivacyState.preparing || agentTemporary()) { status.textContent = agentImportMessage(agentImportError('busy')); return; }
    try { await agentStoreSessions(plan.list); }
    catch (error) { status.textContent = agentImportMessage(error); return; }
    agentSyncSoon();
    var settingsSaved = true;
    keys.forEach(function (key) { try { localStorage.setItem(key, parsed.settings[key]); } catch (_) { settingsSaved = false; } });
    if (keys.length && typeof refreshAgentPersonalization === 'function') refreshAgentPersonalization();
    if (keys.length) agentRefreshImportedSettings(panel, keys);
    if (typeof renderSavedSessionsList === 'function' && document.getElementById('agent-history-panel')) renderSavedSessionsList();
    // 件数・使用量の表示を先に描き直し、読み込みの結果で上書きされないようにする。
    if (refresh) { try { await refresh(); } catch (_) {} }
    status.textContent = tr('Imported: ', '読み込みました：') + tr(plan.add + ' new, ' + plan.replace + ' replaced.', '追加 ' + plan.add + '件、置き換え ' + plan.replace + '件。')
      + (keys.length ? (settingsSaved ? tr(' Some settings apply after reopening.', ' 一部の設定は開き直すと反映されます。') : tr(' Settings could not be saved.', ' 設定は保存できませんでした。')) : '');
  });
}
// 消されにくい保存（navigator.storage.persist）。読み込み直後には呼ばず、会話の保存・設定画面を開く操作の後に自動で1回だけ求める。
// 結果は設定画面に出し、許可されないときは書き出しを勧める。Android のアプリはファイルに保存するので使わない。
var agentPersistAsked = false, agentPersistChecked = false;
async function agentStoragePersistence(mode) {
  var storage = typeof navigator !== 'undefined' && navigator.storage;
  if (!storage || typeof storage.persist !== 'function' || typeof storage.persisted !== 'function') return 'unsupported';
  try { if (await storage.persisted()) return 'granted'; } catch (_) { return 'unsupported'; }
  var asked = agentPersistAsked;
  try { asked = asked || !!localStorage.getItem('magi_storage_persist_asked'); } catch (_) {}
  if (mode === 'check' || mode === 'auto' && asked) return asked ? 'denied' : 'unasked';
  agentPersistAsked = true;
  try { localStorage.setItem('magi_storage_persist_asked', new Date().toISOString()); } catch (_) {}
  try { return (await storage.persist()) ? 'granted' : 'denied'; } catch (_) { return 'denied'; }
}
function agentAfterSaveSessions() {
  if (agentPersistChecked || typeof nativeAndroid !== 'undefined' && nativeAndroid) return;
  agentPersistChecked = true;
  agentStoragePersistence('auto').catch(function () {});
}
// iPhone・iPad の Safari のタブ（ホーム画面に追加したアプリではない）。7日開かないと保存を消されうる。
function agentIosBrowserTab() {
  if (typeof navigator === 'undefined') return false;
  var ios = /iP(hone|ad|od)/.test(navigator.userAgent || '') || navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
  var standalone = navigator.standalone === true || !!(window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
  return ios && !standalone;
}
async function refreshAgentPersistence(panel, mode) {
  var line = panel.querySelector('#history-persist-status'), button = panel.querySelector('#history-persist');
  if (!line) return;
  var state = await agentStoragePersistence(mode);
  if (!panel.isConnected) return;
  var text = state === 'granted' ? tr('Protected storage: on. The browser will not clear saved chats to free up space.', '会話の保護：オン。ブラウザが空き容量の確保のために会話を消さない設定です。')
    : state === 'unsupported' ? tr('This browser cannot protect saved chats from being cleared. Export them from time to time.', 'このブラウザは会話の保護に対応していません。ときどき書き出して控えを取ってください。')
    : tr('Protected storage: off. The browser may clear saved chats to free up space. Export them from time to time.', '会話の保護：オフ。ブラウザが空き容量の確保のために会話を消すことがあります。ときどき書き出して控えを取ってください。');
  if (agentIosBrowserTab()) text += ' ' + tr('In Safari on iPhone and iPad, saved chats may be cleared after 7 days without a visit. MAGI added to your Home Screen keeps them longer.', 'iPhone・iPadのSafariでは、7日間開かないと保存が消されることがあります。ホーム画面に追加したMAGIは消されにくくなります。');
  line.textContent = text;
  if (button) button.hidden = state === 'granted' || state === 'unsupported';
}
// 保存した会話の数。Web で新しい保存先の読み込みが済む前は「読み込み中」、開けなければその旨を出す。
function agentWebHistoryStatus(panel, status) {
  var store = typeof webHistory !== 'undefined' && webHistory && webHistory.active ? webHistory : null;
  if (store && store.mode === 'failed') { status.textContent = tr('Could not open saved chats. Reopen the page. No chats were deleted.', '保存した会話を開けませんでした。ページを開き直してください。会話は削除していません。'); return; }
  if (store && !store.loaded) {
    status.textContent = tr('Loading saved chats…', '保存した会話を読み込んでいます…');
    store.ready.then(function () { if (panel.isConnected) agentWebHistoryStatus(panel, status); });
    return;
  }
  try {
    var data = agentWebHistoryData(), count = data.sessions.length;
    if (data.current && data.current.history.length && !data.sessions.some(function (row) { return row.id === data.current.id; })) count++;
    status.textContent = tr('Saved chats: ', '保存された会話：') + count;
  } catch (_) { status.textContent = tr('Could not read saved chats. Your existing data is kept.', '保存された会話を読み込めませんでした。既存のデータは保持しています。'); }
}
async function agentWebHistoryReady() {
  if (typeof webHistory === 'undefined' || !webHistory || !webHistory.active) return;
  await webHistory.ready;
  if (!webHistory.loaded) throw new Error('history_unavailable');
  await webHistory.flush();
}
async function initAgentManagement(panel) {
  if (agentManagementNative()) { await initNativeSettings(panel); return; }
  panel.querySelector('#agent-native-settings').innerHTML = agentSettingsSection(tr('Device settings', '端末の設定'),
    agentSettingCard('native-location', tr('Location services', '位置情報サービス'),
      tr('Searches use the city and region estimated from your IP address, not GPS.', 'IPアドレスから推定した市・地域を検索に使います。GPSは使いません。'))
    + agentSettingCard('native-notification', tr('Notifications', '通知'),
      tr('Notify when a reply is ready while this page is open in the background.', 'この画面を開いたまま別のタブやアプリを見ているとき、回答の完了を知らせます。'), { disabled: true }));
  bindConversationStorageSetting(panel);
  bindAgentFlagSetting(panel, 'native-location', 'magi_location_enabled', true);
  var status = panel.querySelector('#history-storage-status');
  function refreshHistory() { agentWebHistoryStatus(panel, status); }
  refreshHistory();
  panel.querySelector('#history-export').addEventListener('click', async function () {
    if (agentBusy || agentPrivacyState.preparing) { status.textContent = tr('Export after the reply finishes.', '回答が終わってから書き出してください。'); return; }
    var url;
    try {
      await agentWebHistoryReady();
      var payload = agentWebHistoryData();
      url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
      var link = document.createElement('a'); link.href = url; link.download = 'magi-chats-' + new Date().toISOString().slice(0, 10) + '.json'; document.body.appendChild(link); link.click(); link.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000); refreshHistory();
    } catch (_) { if (url) URL.revokeObjectURL(url); status.textContent = tr('Could not export chats. Existing chats are kept.', '会話を書き出せませんでした。既存の会話は保持しています。'); }
  });
  panel.querySelector('#history-clear').addEventListener('click', async function () {
    if (agentBusy || agentPrivacyState.preparing) { status.textContent = tr('Stop the reply before deleting.', '回答を停止してから削除してください。'); return; }
    if (!window.confirm(tr('Delete all chats saved in this browser? This cannot be undone. Temporary chats and settings are kept.', 'このブラウザに保存された全会話を削除しますか？ 元には戻せません。一時チャットと設定は保持します。'))) return;
    try { await agentClearWebHistory(); refreshHistory(); }
    catch (_) { status.textContent = tr('Could not delete all chats. Check browser storage and try again.', '全会話を削除できませんでした。ブラウザの保存先を確認して再試行してください。'); }
  });
  bindAgentHistoryImport(panel, status, refreshHistory);
  // 設定画面を開いた操作の後に、消されにくい保存を1回だけ求める（読み込み直後には求めない）。
  refreshAgentPersistence(panel, 'auto');
  panel.querySelector('#history-persist').addEventListener('click', function () { refreshAgentPersistence(panel, 'ask'); });
  var toggle = panel.querySelector('#native-notification-toggle'), note = panel.querySelector('#native-notification-status');
  var support = await agentWebNotificationSupport(); if (!panel.isConnected) return;
  function refreshNotifications() {
    var supported = support.supported;
    toggle.disabled = !supported;
    toggle.setAttribute('aria-checked', String(supported && window.Notification.permission === 'granted' && agentWebNotificationsEnabled()));
    note.textContent = !supported ? tr('This browser cannot show notifications. Try the installed PWA.', 'このブラウザでは通知を使えません。PWAをご利用ください。')
      : window.Notification.permission === 'denied' ? tr('Notifications are blocked in browser settings.', 'ブラウザの設定で通知がブロックされています。')
      : '';
  }
  refreshNotifications();
  function onFocus() { if (panel.isConnected) refreshNotifications(); }
  window.addEventListener('focus', onFocus);
  panel.onAgentClose = function () { window.removeEventListener('focus', onFocus); };
  toggle.addEventListener('click', async function () {
    toggle.disabled = true;
    try {
      if (toggle.getAttribute('aria-checked') === 'true') {
        localStorage.setItem('magi_notifications_enabled', '0');
        if (agentWebNotice) { agentWebNotice.close(); agentWebNotice = null; }
        if (support.registration && support.registration.getNotifications) (await support.registration.getNotifications({ tag: 'magi-reply' })).forEach(function (item) { item.close(); });
      } else {
        var permission = window.Notification.permission === 'default' ? await window.Notification.requestPermission() : window.Notification.permission;
        if (permission === 'granted') localStorage.setItem('magi_notifications_enabled', '1');
      }
      if (panel.isConnected) refreshNotifications();
    } catch (_) { if (panel.isConnected) { refreshNotifications(); note.textContent = tr('Could not change notification settings.', '通知の設定を変更できませんでした。'); } }
  });
}
// AGENT_MANAGEMENT_END

// AGENT_MEMORY_BEGIN（トップページと同じ中身。test-magi2.mjs が一致を確かめる）
// 会話をまたぐ記憶。覚えたことはこの端末（localStorage の magi_memory_v1）にだけ保存し、オンの間は通常チャットの送信に付ける。
// Worker（MEMORY・MEMORIZER）は保存しない。一時チャットでは送らず、覚えない。上限と使えない文字は Worker の MEMORY と同じ。
// 設定の「記憶」で、覚えていることを見る・直す・消す・自分で足すことができる
var AGENT_MEMORY_KEY = 'magi_memory_v1', AGENT_MEMORY_MAX = 30, AGENT_MEMORY_ITEM_MAX = 200, AGENT_MEMORY_TOTAL_MAX = 4000;
var AGENT_MEMORY_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
// 改行や連続する空白は1つの空白にまとめる（1件は1行のメモ）
function agentMemoryText(value) { return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''; }
function agentMemoryLength(items) { return items.reduce(function (sum, item) { return sum + Array.from(item.text).length; }, 0); }
// 同じことを二度覚えない。大文字小文字・空白・文の区切りの句読点と括弧・引用符の違いは同じとみなす。
// それ以外の記号と数字の間の点は意味を持つので残す（C と C++ と C#、3.5 と 35 は別）。Worker の memoryKey と同じ
function agentMemoryKey(text) {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/g, '').replace(/[。、,!?…・「」『』()\[\]【】"'“”‘’]/g, '').replace(/\.(?!\d)/g, '');
}
function agentMemoryValid(text) { return !!text && !AGENT_MEMORY_CONTROL_RE.test(text) && Array.from(text).length <= AGENT_MEMORY_ITEM_MAX && !!agentMemoryKey(text); }
function cleanAgentMemory(value) {
  if (!value || value.version !== 1 || typeof value.enabled !== 'boolean' || !Array.isArray(value.items) || value.items.length > AGENT_MEMORY_MAX) throw new Error('invalid_memory');
  var items = value.items.map(function (item) {
    var text = agentMemoryText(item && item.text), at = item && Number(item.at);
    if (!agentMemoryValid(text)) throw new Error('invalid_memory');
    return { text: text, at: Number.isFinite(at) && at > 0 ? Math.floor(at) : 0 };
  });
  if (agentMemoryLength(items) > AGENT_MEMORY_TOTAL_MAX) throw new Error('invalid_memory');
  return { version: 1, enabled: value.enabled, items: items };
}
// 読めない（保存先の障害）ときは null。壊れた値・未設定は、オフで何も覚えていない状態として扱う
function readAgentMemory() {
  var raw;
  try { raw = localStorage.getItem(AGENT_MEMORY_KEY); } catch (_) { return null; }
  if (raw == null) return { version: 1, enabled: false, items: [] };
  try { return cleanAgentMemory(JSON.parse(raw)); } catch (_) { return { version: 1, enabled: false, items: [] }; }
}
// 書き込みに成功するまで記憶を変えたことにしない（容量不足は例外のまま呼び出し元へ返す）
function saveAgentMemory(value) {
  var next = cleanAgentMemory(value);
  localStorage.setItem(AGENT_MEMORY_KEY, JSON.stringify(next)); agentSyncSoon();
  return next;
}
// 覚える候補を足す。同じことは足さない。上限を超えたら古いものから消す
function agentMemoryAdd(current, texts, now) {
  var items = current.items.slice(), seen = new Set(items.map(function (item) { return agentMemoryKey(item.text); })), added = 0;
  texts.forEach(function (value) {
    var text = agentMemoryText(value);
    if (!agentMemoryValid(text) || seen.has(agentMemoryKey(text))) return;
    seen.add(agentMemoryKey(text)); items.push({ text: text, at: now }); added++;
  });
  while (items.length > AGENT_MEMORY_MAX || agentMemoryLength(items) > AGENT_MEMORY_TOTAL_MAX) items.shift();
  return { next: { version: 1, enabled: current.enabled, items: items }, added: added };
}
function agentMemoryOn() { var current = readAgentMemory(); return !!(current && current.enabled); }
// 送信に付ける記憶（通常チャットで記憶がオンのときだけ）。記憶を受け付けない Worker（features.memory が無い）には送らない
function agentMemoryForRequest(features) {
  if (!features || !features.memory) return null;
  var current = readAgentMemory();
  if (!current || !current.enabled) return null;
  return { items: current.items.map(function (item) { return item.text; }), learn: true };
}
// Worker の memory イベント（{ add: [文字列] }）を、記憶がオンのままなら保存する。保存した件数を返す
function agentLearnMemory(data) {
  if (!data || !Array.isArray(data.add) || !data.add.length || data.add.length > 3) return 0;
  var current = readAgentMemory();
  if (!current || !current.enabled) return 0;
  var result = agentMemoryAdd(current, data.add.filter(function (text) { return typeof text === 'string'; }), Date.now());
  if (!result.added) return 0;
  try { saveAgentMemory(result.next); } catch (_) { return 0; }
  return result.added;
}
function agentMemoryFormHTML() {
  return '<div class="agent-memory-form agent-settings-card"><div class="agent-setting"><div class="agent-setting-copy"><span class="agent-setting-title" id="memory-enabled-label">' + tr('Memory', '記憶') + '</span><p id="memory-note">' + tr('What MAGI learns from your chats is sent to the AI in later ones. When it is full, the oldest notes go first.', '会話から覚えたことを、次からの会話でAIに伝えます。いっぱいになると、古いものから消えます。') + '</p></div><button id="memory-enabled" type="button" role="switch" aria-checked="false" aria-labelledby="memory-enabled-label" aria-describedby="memory-note"><span></span></button></div>'
    + '<details id="memory-editor" class="agent-settings-editor"><summary>' + tr('What MAGI remembers', '覚えていること') + '<span id="memory-count"></span></summary><div class="agent-settings-fields">'
    + '<p id="memory-empty" class="agent-settings-meta"></p><ul id="memory-list" class="agent-memory-list"></ul>'
    + '<label for="memory-new">' + tr('Add a note', '自分で追加') + '<small id="memory-new-count"></small></label><textarea id="memory-new" rows="2" autocomplete="off" placeholder="' + tr('e.g. I have two cats', '例：猫を2匹飼っている') + '"></textarea>'
    + '<div class="agent-memory-actions"><button type="button" data-memory="add">' + tr('Add', '追加') + '</button><button type="button" data-memory="clear">' + tr('Delete all', 'すべて削除') + '</button></div></div></details>'
    + '<p id="memory-status" role="status"></p></div>';
}
// 設定の「記憶」。変えるたびに保存先を読み直してから書く（別のタブや受信中の会話が足した分を消さない）
function bindAgentMemorySettings(panel) {
  var box = panel.querySelector('.agent-memory-form');
  if (!box) return;
  var toggle = box.querySelector('#memory-enabled'), list = box.querySelector('#memory-list'), empty = box.querySelector('#memory-empty');
  var input = box.querySelector('#memory-new'), status = box.querySelector('#memory-status'), current = readAgentMemory();
  var editing = []; // 直している途中の行 { item, li }。一覧を描き直しても、書きかけの文を消さずに残す
  if (!current) {
    status.textContent = tr('Could not read memory. Check storage and try again.', '記憶を読み込めませんでした。保存先を確認して再試行してください。');
    box.querySelectorAll('button, textarea').forEach(function (control) { control.disabled = true; });
    return;
  }
  function fail() { status.textContent = tr('Could not save. Your notes were kept as they were.', '保存できませんでした。覚えていることはそのままです。'); }
  // done は、保存できたときに、描き直す前に呼ぶ
  function update(change, done) {
    var latest = readAgentMemory();
    if (!latest) { fail(); return false; }
    var next = change(latest);
    if (!next) return false;
    try { current = saveAgentMemory(next); } catch (_) { fail(); return false; }
    if (done) done();
    status.textContent = ''; render(); return true;
  }
  function stopEditing(li) { editing = editing.filter(function (row) { return row.li !== li; }); }
  function button(name, text, aria) {
    var b = document.createElement('button'); b.type = 'button'; b.dataset.memory = name; b.textContent = text;
    if (aria) b.setAttribute('aria-label', aria);
    return b;
  }
  function same(a, b) { return a.text === b.text && a.at === b.at; }
  function edit(li, item) {
    var area = document.createElement('textarea'), tools = document.createElement('div');
    area.rows = 2; area.defaultValue = item.text; area.setAttribute('aria-label', tr('Edit note', '覚えていることを直す'));
    tools.className = 'agent-memory-tools';
    var save = button('save', tr('Save', '保存')), cancel = button('cancel', tr('Cancel', 'キャンセル'));
    save.addEventListener('click', function () {
      var text = agentMemoryText(area.value);
      if (!agentMemoryValid(text)) { status.textContent = tr('Notes need 1–200 characters.', '1〜200文字で入力してください。'); return; }
      if (update(function (latest) {
        var found = false, items = latest.items.map(function (it) { if (!found && same(it, item)) { found = true; return { text: text, at: it.at }; } return it; });
        if (!found) { status.textContent = tr('This note changed elsewhere. Check the list again.', '別の画面で変わっていました。一覧を確かめてください。'); stopEditing(li); render(); return null; }
        if (agentMemoryLength(items) > AGENT_MEMORY_TOTAL_MAX) { status.textContent = tr('Notes can total 4,000 characters. Shorten or delete some first.', '覚えていることは合計4,000文字までです。ほかを短くするか消してください。'); return null; }
        return { version: 1, enabled: latest.enabled, items: items };
      }, function () { stopEditing(li); })) announceAgent(tr('Note saved.', '保存しました。'));
    });
    cancel.addEventListener('click', function () { stopEditing(li); render(); });
    tools.appendChild(save); tools.appendChild(cancel);
    li.replaceChildren(area, tools); editing.push({ item: item, li: li }); area.focus();
  }
  function row(item) {
    var li = document.createElement('li'), text = document.createElement('span'), tools = document.createElement('div');
    text.textContent = item.text; tools.className = 'agent-memory-tools';
    var fix = button('edit', tr('Edit', '直す'), tr('Edit: ', '直す：') + item.text), del = button('delete', tr('Delete', '削除'), tr('Delete: ', '削除：') + item.text);
    fix.addEventListener('click', function () { edit(li, item); });
    del.addEventListener('click', function () {
      if (update(function (latest) { return { version: 1, enabled: latest.enabled, items: latest.items.filter(function (it) { return !same(it, item); }) }; }))
        announceAgent(tr('Note deleted.', '削除しました。'));
    });
    tools.appendChild(fix); tools.appendChild(del); li.appendChild(text); li.appendChild(tools);
    return li;
  }
  function count() { box.querySelector('#memory-new-count').textContent = Array.from(agentMemoryText(input.value)).length + ' / ' + AGENT_MEMORY_ITEM_MAX; }
  function renderToggle() {
    toggle.setAttribute('aria-checked', String(current.enabled));
    box.querySelector('#memory-enabled-label').textContent = current.enabled ? tr('Memory: on', '記憶: オン') : tr('Memory: off', '記憶: オフ');
    var n = current.items.length;
    box.querySelector('#memory-count').textContent = tr(n + (n === 1 ? ' note' : ' notes'), n + '件');
  }
  function render() {
    renderToggle();
    var n = current.items.length;
    empty.textContent = tr('Nothing yet.', 'まだ何も覚えていません。'); empty.hidden = n > 0 || editing.length > 0;
    var drafts = editing.slice();
    // 新しく覚えたものを上に出す。直している途中の行は、書きかけの文ごとそのまま使う
    var rows = current.items.slice().reverse().map(function (item) {
      var at = drafts.findIndex(function (draft) { return same(draft.item, item); });
      return at < 0 ? row(item) : drafts.splice(at, 1)[0].li;
    });
    // 直している間に別の画面で消えた・変わった項目の書きかけも、黙って消さずに一番上に残す
    list.replaceChildren.apply(list, drafts.map(function (draft) { return draft.li; }).concat(rows));
    box.querySelector('[data-memory="clear"]').disabled = !n;
    count();
  }
  // 画面に出ている状態の反対へ切り替える（保存値を反転すると、別のタブで切り替えた後に押したとき、表示と逆の状態になる）
  toggle.addEventListener('click', function () {
    var want = !current.enabled;
    update(function (latest) { return { version: 1, enabled: want, items: latest.items }; });
  });
  box.querySelector('[data-memory="add"]').addEventListener('click', function () {
    var text = agentMemoryText(input.value);
    if (!agentMemoryValid(text)) { status.textContent = tr('Notes need 1–200 characters.', '1〜200文字で入力してください。'); return; }
    var duplicate = false;
    if (update(function (latest) { var result = agentMemoryAdd(latest, [text], Date.now()); duplicate = !result.added; return duplicate ? null : result.next; })) {
      input.value = ''; count(); announceAgent(tr('Note added.', '追加しました。'));
    } else if (duplicate) status.textContent = tr('MAGI already remembers this.', 'すでに覚えています。');
  });
  box.querySelector('[data-memory="clear"]').addEventListener('click', function () {
    if (!confirm(tr('Delete everything MAGI remembers on this device?', 'この端末で覚えていることをすべて削除しますか？'))) return;
    if (update(function (latest) { return { version: 1, enabled: latest.enabled, items: [] }; }, function () { editing = []; })) announceAgent(tr('All notes deleted.', 'すべて削除しました。'));
  });
  input.addEventListener('input', count);
  // 会話の読み込みで記憶を置き換えたら、一覧を読み直す
  panel.addEventListener('agent-memory-imported', function () { var next = readAgentMemory(); if (next) { current = next; status.textContent = ''; render(); } });
  // 別のタブで変えたら、表示を読み直す（直している途中の項目があるときは、一覧を描き直さずに切り替えと件数だけ）。設定を閉じたら聞くのをやめる
  function synced(e) {
    if (!box.isConnected) { window.removeEventListener('storage', synced); return; }
    if (e.key !== AGENT_MEMORY_KEY && e.key !== null) return;
    var next = readAgentMemory();
    if (!next) return;
    current = next;
    if (list.querySelector('textarea')) renderToggle(); else render();
  }
  if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('storage', synced);
  render();
  // 記憶を受け付けない Worker（止めている・古い）なら、オンにできても使われないので切り替えを止めて知らせる
  if (typeof loadAgentModels === 'function') loadAgentModels().then(function (j) {
    if (!box.isConnected || !j || !j.features || j.features.memory) return;
    toggle.disabled = true;
    status.textContent = tr('Memory is unavailable right now. Saved notes stay on this device.', '記憶は現在使えません。覚えていることはこの端末に残しています。');
  });
}
// AGENT_MEMORY_END

// AGENT_EPHEMERAL_BEGIN
// トップとアプリで同じ契約を使う。会話の保存と設定の保存を分離する。
var agentPrivacyState = { mode: 'normal', temporaryPersonalization: false, preparing: false, preflight: null, background: false, switching: false, attachmentJobs: 0, suspended: null, normalWrite: false, features: null };
function agentTemporary() { return !!agentPrivacyState && agentPrivacyState.mode === 'temporary'; }
function cancelAgentPrivacyPreparation() { if (agentPrivacyState.preflight) agentPrivacyState.preflight.abort(); }
function agentPrivateStorage(key) { return !!agentPrivacyState && (agentPrivacyState.renderOnly || agentTemporary() && !agentPrivacyState.normalWrite) && /^(magi_current_|magi_saved_sessions$)/.test(key); }
function agentNormalStorage(fn) {
  agentPrivacyState.normalWrite = true;
  var store = typeof nativeHistory !== 'undefined' && nativeHistory && agentTemporary() ? nativeHistory : null;
  if (store) store.resumeWrites();
  try { return fn(); } finally { agentPrivacyState.normalWrite = false; if (store) store.suspendWrites(); }
}
function cleanAgentPersonalization(value) {
  if (!value || value.version !== 1 || typeof value.enabled !== 'boolean') throw new Error('invalid_personalization');
  var name = value.preferred_name === undefined ? '' : value.preferred_name, instructions = value.custom_instructions;
  if (typeof name !== 'string' || typeof instructions !== 'string'
    || /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(name)
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(instructions)
    || Array.from(name.trim()).length > 50 || Array.from(instructions).length > 2000) throw new Error('invalid_personalization');
  // オン・オフの切り替えをやめた（2026-12-20）。前にオフにしていた呼び方・指示は使わない（空として扱う）。
  // 入力があるときだけ enabled にする（旧版へ書き出したときも同じ意味で読める）
  if (!value.enabled) return { version: 1, enabled: false, preferred_name: '', custom_instructions: '' };
  return { version: 1, enabled: !!(name.trim() || instructions.trim()), preferred_name: name.trim(), custom_instructions: instructions };
}
function readAgentPersonalization() {
  // 読めない場合は不正値と区別し、送信元に例外を返す。オンの設定を黙って外さない。
  var raw;
  try { raw = localStorage.getItem('magi_personalization_v1'); }
  catch (_) { throw new Error('personalization_read_unavailable'); }
  try { return cleanAgentPersonalization(JSON.parse(raw)); }
  catch (_) { return { version: 1, enabled: false, preferred_name: '', custom_instructions: '' }; }
}
function refreshAgentPersonalization() {
  try { return readAgentPersonalization(); }
  // 履歴のロック中は「アプリを開き直して」の案内を残す（ロックした画面では再試行できない）
  catch (_) { if (typeof historyLoading === 'undefined' || !historyLoading) announceAgent(tr('Could not read personalization settings. Check storage and try again.', 'パーソナライズ設定を読み込めませんでした。保存先を確認して再試行してください。')); return null; }
}
// 送るときの形。MAGI が呼ぶ名前は、アカウントのプロフィールの名前だけ（accountCalledName）
function agentPersonalizationToSend() {
  var settings = readAgentPersonalization(), name = typeof accountCalledName === 'function' ? accountCalledName(settings.preferred_name) : settings.preferred_name;
  return name === settings.preferred_name ? settings
    : cleanAgentPersonalization({ version: 1, enabled: true, preferred_name: name, custom_instructions: settings.custom_instructions });
}
function saveAgentPersonalization(value) {
  var next = cleanAgentPersonalization(value);
  // 容量不足時も履歴を削減しない。書き込み成功までは有効設定を変更しない。
  localStorage.setItem('magi_personalization_v1', JSON.stringify(next)); agentSyncSoon();
}
function showAgentSettings() {
  var panel = makeAgentPanel('agent-settings-panel', tr('Settings', '設定'),
    '<div class="agent-settings-content"><button type="button" id="settings-account" class="account-entry" hidden></button>' + agentSettingsSection(tr('Appearance', '外観'), agentAppearanceHTML())
    + agentSettingsSection(tr('Replies', '回答'), agentSettingCard('debate-open', tr('Keep debates open', '討議を常に表示'), tr('Show all three opinions after each reply.', '回答後も3人格の意見を開いたままにします。')))
    + agentSettingsSection(tr('Personalization', 'パーソナライズ'), agentPersonalizationFormHTML() + agentMemoryFormHTML())
    + agentSettingsSection(tr('Data management', 'データ管理'), conversationStorageSettingHTML() + agentHistorySettingHTML(agentManagementNative()))
    + '<div id="agent-native-settings"></div></div>');
  if (!panel) return;
  panel.querySelector('#settings-account').addEventListener('click', function () { showAccountPanel(); });
  if (typeof paintAccount === 'function') paintAccount();
  panel.agentUnsaved = function () {
    var instructionsInput = panel.querySelector('#personal-instructions');
    var personalDirty = instructionsInput && !instructionsInput.disabled && !panel.querySelector('.personal-actions').hidden;
    // 新規の下書きと既存の記憶の編集は、カスタム指示とは別に保存する。
    var memoryDirty = Array.from(panel.querySelectorAll('#memory-editor textarea')).some(function (area) {
      return area.value !== area.defaultValue;
    });
    return personalDirty || memoryDirty;
  };
  bindAgentAppearance(panel, function (lang) {
    if (panel.agentUnsaved()
      && !confirm(tr('Discard unsaved edits and switch languages?', '保存していない編集を破棄して言語を切り替えますか？'))) return;
    // 設定を新しい言語で開き直し、言語の行に戻る（戻るボタンは︙のメニューへ戻す）
    closeAgentPanels();
    setLanguage(lang);
    document.getElementById('btn-more-agent').focus();
    showAgentSettings();
    var row = document.getElementById('btn-lang');
    if (row) row.focus({ preventScroll: true });
  });
  bindAgentFlagSetting(panel, 'debate-open', 'magi_debate_open', true);
  panel.querySelector('#debate-open-toggle').addEventListener('click', function () {
    agentLog.querySelectorAll('.debate-toggle').forEach(function (btn) { setDebateOpen(btn, agentFlag('magi_debate_open', true)); });
  });
  initAgentManagement(panel).catch(function () { announceAgent(tr('Could not open app settings.', 'アプリの設定を開けませんでした。')); });
  bindAgentMemorySettings(panel);
  var form = panel.querySelector('form'), instructions = panel.querySelector('#personal-instructions'), status = panel.querySelector('#personal-status');
  var current = refreshAgentPersonalization();
  function leave() { closeAgentPanels(); document.getElementById('btn-more-agent').focus(); }
  if (!current) {
    panel.querySelector('.personal-actions').hidden = false;
    status.textContent = tr('Could not read personalization settings. Close this screen, check storage and try again.', 'パーソナライズ設定を読み込めませんでした。この画面を閉じて保存先を確認し、再試行してください。');
    form.querySelectorAll('input, textarea, button:not([data-personal="cancel"])').forEach(function (control) { control.disabled = true; });
    panel.querySelector('[data-personal="cancel"]').addEventListener('click', leave);
    return;
  }
  // カスタム指示にオン・オフは無い。入力したものだけを使い、空なら使わない（本人指定 2026-12-20）
  // 呼び方の欄は置かない。MAGI が呼ぶ名前は、アカウントのプロフィールだけで決める（本人指定 2026-12-24）
  instructions.value = current.custom_instructions;
  function count() {
    panel.querySelector('#personal-instructions-count').textContent = Array.from(instructions.value).length + ' / 2000';
    panel.querySelector('.personal-actions').hidden = instructions.value === current.custom_instructions;
  }
  function save() {
    try {
      // 別タブの更新を未確認のまま上書きしない。読込失敗も入力を残して知らせる。
      var stored = readAgentPersonalization();
      if (stored.custom_instructions !== current.custom_instructions) { status.textContent = tr('Settings changed in another tab. Reopen this panel.', '別のタブで設定が変更されました。この画面を開き直してください。'); return; }
      saveAgentPersonalization({ version: 1, enabled: !!(stored.preferred_name || instructions.value.trim()), preferred_name: stored.preferred_name, custom_instructions: instructions.value }); // 名前は、同期で受け取ったものを残す
      leave();
      announceAgent(tr('Personalization saved.', 'パーソナライズを保存しました。'));
    } catch (error) { status.textContent = error.message === 'invalid_personalization' ? tr('Check the length and characters of your settings.', '設定の文字数と使用できる文字を確認してください。') : tr('Could not save settings. Existing chats and settings were kept.', '設定を保存できませんでした。既存の会話と設定は保持しています。'); }
  }
  // 会話の読み込みでパーソナライズを置き換えたら、入力欄と保存前の照合に使う値を読み直す
  panel.addEventListener('agent-personalization-imported', function () {
    var next; try { next = readAgentPersonalization(); } catch (_) { return; }
    current = next;
    instructions.value = current.custom_instructions; status.textContent = ''; count();
  });
  form.addEventListener('input', count); count();
  form.addEventListener('submit', function (event) { event.preventDefault(); save(); });
  panel.querySelector('[data-personal="cancel"]').addEventListener('click', leave);
}
function agentTemporaryPersonalizationLabel() {
  return agentPrivacyState.temporaryPersonalization ? tr('Personalized', 'パーソナライズあり') : tr('Without personalization', 'パーソナライズなし');
}
function agentTemporaryHintHTML() {
  return '<div class="agent-splash agent-temporary-splash"><h2>' + tr('Temporary chat', '一時チャット') + '</h2>'
    + '<p>' + tr('This chat is not saved in your history.', 'このチャットは履歴に保存されません。') + '</p>'
    + '<button type="button" data-temporary-details>' + tr('Learn more', '詳細を見る') + '</button>'
    + '<button type="button" data-temporary-personalization aria-haspopup="dialog">' + agentTemporaryPersonalizationLabel() + ' ⌄</button></div>';
}
function closeAgentPrivacyDialog(immediate) {
  var dialog = document.getElementById('agent-privacy-dialog');
  if (!dialog) return false;
  if (immediate !== true && dialog.open && dialog.classList.contains('agent-temporary-settings-dialog')
    && !agentReducedMotion()) {
    if (dialog.classList.contains('is-closing')) return true;
    dialog.classList.add('is-closing');
    var timer = setTimeout(finish, 220);
    function finish() { clearTimeout(timer); dialog.close(); dialog.remove(); }
    dialog.addEventListener('animationend', function (event) {
      if (event.target === dialog && event.animationName === 'agent-settings-out') finish();
    }, { once: true });
    return true;
  }
  dialog.close(); dialog.remove(); return true;
}
function makeAgentPrivacyDialog(title, content, sheet) {
  closeAgentPrivacyDialog(true);
  var opener = document.activeElement, dialog = document.createElement('dialog');
  dialog.id = 'agent-privacy-dialog'; dialog.className = 'agent-privacy-dialog' + (sheet ? ' agent-temporary-settings-dialog' : ''); dialog.setAttribute('aria-labelledby', 'agent-privacy-dialog-title');
  dialog.innerHTML = '<div class="agent-privacy-dialog-head"><h2 id="agent-privacy-dialog-title">' + title + '</h2>'
    + '<button type="button" data-privacy-close aria-label="' + tr('Close', '閉じる') + '">✕</button></div>' + content;
  dialog.querySelector('[data-privacy-close]').addEventListener('click', closeAgentPrivacyDialog);
  dialog.addEventListener('click', function (event) {
    if (event.target !== dialog) return;
    var r = dialog.getBoundingClientRect();
    if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) closeAgentPrivacyDialog();
  });
  dialog.addEventListener('cancel', function (event) { event.preventDefault(); closeAgentPrivacyDialog(); });
  dialog.addEventListener('close', function () {
    dialog.remove();
    if (document.getElementById('agent-privacy-dialog')) return;
    var focus = opener && opener.isConnected && opener.getClientRects().length ? opener : document.getElementById('btn-temporary-agent');
    if (focus) focus.focus({ preventScroll: true });
  });
  document.body.appendChild(dialog); dialog.showModal();
  return dialog;
}
function showAgentTemporaryDetails() {
  if (!agentTemporary()) return;
  var dialog = makeAgentPrivacyDialog(tr('About temporary chats', '一時チャットについて'),
    '<div class="agent-temporary-details"><h3>' + tr('Not saved in MAGI', 'MAGIには会話を保存しません') + '</h3><p>'
    + tr('Messages and images stay only in this open chat. They are not saved to MAGI history, device files or its database. Ending the chat or reloading discards them. Daily usage counters remain.', 'メッセージと画像は、開いているチャットの中だけに保持します。MAGIの履歴・端末ファイル・データベースには保存せず、終了や再読み込みで破棄します。利用制限用の日ごとの回数などは記録します。') + '</p>'
    + '<h3>' + tr('Model training and external providers', 'モデル学習と外部サービス') + '</h3><p>'
    + tr('MAGI does not store these conversations for model training. Conversations still go to external AI providers under their own retention and training policies. MAGI cannot guarantee that all providers exclude training.', 'MAGIでは、この会話をモデル学習用に保存しません。ただし会話は外部AIへ送られ、各社の保存・学習方針が適用されます。すべての送信先で学習に使われないとは保証できません。') + '</p>'
    + '<p>' + tr('Read aloud sends the reply to Fish Audio, whose terms permit training use. Temporary audio is not cached by MAGI. Copying leaves text on the clipboard. Ratings and sharing are unavailable.', '読み上げでは回答本文をFish Audioに送ります。同社の規約は学習利用を認めています。一時チャットの音声はMAGIでキャッシュしません。コピー先には内容が残ります。評価・共有は利用できません。') + '</p>'
    + '<h3>' + tr('Your personalization choice', 'パーソナライズを選べます') + '</h3><p>'
    + tr('Choose whether this chat uses your account name and the custom instructions saved in Settings. This choice lasts only for this temporary chat and does not change normal-chat settings. Changes apply to the next message; messages already sent are not recalled.', 'アカウントの名前と、設定に保存したカスタム指示を、このチャットで使うか選べます。この選択は一時チャットの間だけ有効で、通常チャットの設定は変えません。変更は次の送信から反映し、すでに送った内容は取り消しません。') + '</p></div>');
  dialog.querySelector('[data-privacy-close]').focus();
}
function showAgentTemporarySettings() {
  if (!agentTemporary() || agentBusy || agentPrivacyState.preparing || agentPrivacyState.switching) return;
  var dialog = makeAgentPrivacyDialog(tr('Temporary chat settings', '一時チャットの設定'),
    '<form id="agent-temporary-settings-form"><fieldset><legend>' + tr('Personalization for this chat', 'このチャットのパーソナライズ') + '</legend>'
    + '<label><input type="radio" name="temporary-personalization" value="on"><span><strong>' + tr('Personalized', 'パーソナライズあり') + '</strong><small>'
    + tr('Use your account name and the custom instructions saved in Settings.', 'アカウントの名前と、設定に保存したカスタム指示を参照します。') + '</small></span></label>'
    + '<label><input type="radio" name="temporary-personalization" value="off"><span><strong>' + tr('Without personalization', 'パーソナライズなし') + '</strong><small>'
    + tr('Do not use your account name or custom instructions in the next request.', '次の送信ではアカウントの名前とカスタム指示を使用しません。') + '</small></span></label></fieldset>'
    + '<p>' + tr('Only for this chat, from your next message. Normal-chat settings stay unchanged.', 'このチャットの次の送信から適用します。通常チャットの設定は変わりません。') + '</p>'
    + '<button type="submit">' + tr('Done', '完了') + '</button></form>', true);
  var selected = dialog.querySelector('input[value="' + (agentPrivacyState.temporaryPersonalization ? 'on' : 'off') + '"]');
  selected.checked = true; selected.focus();
  dialog.querySelector('form').addEventListener('submit', function (event) {
    event.preventDefault();
    if (!agentTemporary() || agentBusy || agentPrivacyState.preparing) return;
    agentPrivacyState.temporaryPersonalization = dialog.querySelector('input:checked').value === 'on';
    syncAgentPrivacyUI(); closeAgentPrivacyDialog(); announceAgent(agentTemporaryPersonalizationLabel());
  });
}
async function agentPrivacyRequest() {
  var temporary = agentTemporary(), useSettings = !temporary || agentPrivacyState.temporaryPersonalization;
  var settings = useSettings ? agentPersonalizationToSend() : null;
  // 会話をまたぐ記憶（AGENT_MEMORY）は通常チャットだけ。パーソナライズがオフでも、記憶がオンなら契約を付けて送る
  var memoryOn = !temporary && typeof agentMemoryOn === 'function' && agentMemoryOn();
  if (!temporary && !settings.enabled && !memoryOn) return null;
  var ctrl = new AbortController(); agentPrivacyState.preflight = ctrl;
  var timer = setTimeout(function () { ctrl.abort(); }, 10000);
  try {
    var response = await fetch(AGENT_API.replace(/\/chat$/, '/models?capabilities=1'), { cache: 'no-store', signal: ctrl.signal });
    if (!response.ok) throw new Error('privacy_unavailable');
    var features = (await response.json()).features;
    if (ctrl.signal.aborted) throw new Error('privacy_cancelled');
    if (!features || features.privacy_contract !== 1 || !(temporary ? features.temporary_chat : !settings.enabled || features.personalization)) throw new Error('privacy_unavailable');
    if (temporary && agentPrivacyState.temporaryPersonalization && (!features.temporary_personalization || !features.personalization)) throw new Error('privacy_unavailable');
    agentPrivacyState.features = features;
    var body = { privacy_contract: 1, conversation_mode: temporary ? 'temporary' : 'normal' };
    if (temporary && agentPrivacyState.temporaryPersonalization) body.temporary_personalization = true;
    if (temporary ? agentPrivacyState.temporaryPersonalization : settings.enabled) body.personalization = { enabled: true, preferred_name: settings.preferred_name, custom_instructions: settings.custom_instructions };
    var memory = memoryOn ? agentMemoryForRequest(features) : null;
    if (memory) body.memory = memory;
    return body;
  } finally {
    clearTimeout(timer);
    if (agentPrivacyState.preflight === ctrl) agentPrivacyState.preflight = null;
  }
}
function agentPrivacyExpected(body) {
  return body ? { conversation_mode: body.conversation_mode,
    personalization_applied: !!(body.personalization && (body.personalization.preferred_name.trim() || body.personalization.custom_instructions.trim())) } : null;
}
function agentStoredSessions() {
  if (typeof nativeHistory !== 'undefined' && nativeHistory && nativeHistory.active) return nativeHistory.sessions();
  if (typeof webHistory !== 'undefined' && webHistory && webHistory.active) return webHistory.sessions();
  var raw = localStorage.getItem('magi_saved_sessions');
  var sessions = raw ? JSON.parse(raw) : [];
  if (!Array.isArray(sessions)) throw new Error('invalid_history');
  return sessions;
}
// keepDraft は、別のタブの操作で会話が消えたとき。よけてある通常チャットの書きかけは、新しい会話の入力として残す（resetAgent と同じ）
function agentInvalidateSuspended(id, keepDraft) {
  [agentPrivacyState.suspended, agentPrivacyState.recovery].forEach(function (saved) {
    if (!saved || id && saved.id !== id) return;
    var keep = !!keepDraft && !saved.deleted && !!(saved.draft || saved.attachments.length);
    saved.history = []; saved.shared = null; saved.lastSend = null;
    if (!keep) { saved.deleted = true; saved.attachments = []; saved.draft = ''; }
    // 一時中のcurrentSessionIdは別ID。保存先に残る通常会話の現在値も削除する。
    if (saved.id && safeGet('magi_current_session_id') === saved.id) agentNormalStorage(function () {
      ['magi_current_history','magi_current_history_id','magi_current_title','magi_current_language','magi_current_session_id','magi_current_shared'].forEach(safeRemove);
    });
    if (keep) { saved.id = null; saved.persisted = false; saved.revision = null; saved.title = ''; saved.customTitle = false; saved.language = null; saved.closed = false; }
  });
}
// 一時中の通常履歴の明示削除。保存失敗を隠さず、容量回復用の履歴削減も使わない。
async function agentDeleteSavedDuringTemporary(id) {
  agentInvalidateSuspended(id);
  try {
    var list = agentStoredSessions().filter(function (session) { return session.id !== id && session.mode !== 'temporary'; });
    agentNormalStorage(function () {
      if (typeof nativeHistory !== 'undefined' && nativeHistory && nativeHistory.active) nativeHistory.setSessions(list);
      else if (typeof webHistory !== 'undefined' && webHistory && webHistory.active) webHistory.setSessions(list);
      else localStorage.setItem('magi_saved_sessions', JSON.stringify(list));
    });
    agentSyncSoon();
    if (typeof nativeHistory !== 'undefined' && nativeHistory && nativeHistory.active) await nativeHistory.flush();
    if (typeof webHistory !== 'undefined' && webHistory && webHistory.active) await webHistory.flush();
    if (typeof nativeConversation !== 'undefined' && nativeConversation) await nativeConversation.clear(id);
  } catch (_) { announceAgent(tr('Could not finish deleting the saved chat. Check storage and try again.', '保存した会話の削除が完了しませんでした。保存先を確認して再試行してください。')); }
  renderSavedSessionsList();
}
function closeAgentTransientOverlays() {
  var cam = typeof document !== 'undefined' && document.getElementById && document.getElementById('agent-camera-panel');
  if (cam && typeof removeAgentPanel === 'function') removeAgentPanel(cam);
  if (typeof document !== 'undefined' && document.querySelectorAll) document.querySelectorAll('.prompt-sheet').forEach(function (el) { el.remove(); });
  if (typeof closePromptMenu === 'function') closePromptMenu();
  if (typeof closeRatePops === 'function') closeRatePops(false);
  if (typeof closeAgentEmojiPicker === 'function') closeAgentEmojiPicker(false);
}
function agentEndTemporary() {
  if (!agentTemporary()) return;
  cancelAgentPrivacyPreparation();
  closeAgentTransientOverlays();
  dropAgentRequest(); if (agentSpeechPlayer) agentSpeechPlayer.stop();
  Object.keys(pendingReactions).forEach(function (key) { delete pendingReactions[key]; });
  agentLastSend = null; attachments = []; agentHistory = []; agentReplyLanguage = null; currentSessionId = null;
  if (typeof agentTitleManual !== 'undefined') agentTitleManual = false;
  agentInput.value = ''; agentBusy = false; agentClosed = false;
  if (typeof agentShared !== 'undefined') { agentShared = null; renderSharedDocument(); }
  closeAgentPrivacyDialog(true);
  agentLog.replaceChildren(); agentPrivacyState.mode = 'normal'; agentPrivacyState.temporaryPersonalization = false;
  if (typeof nativeHistory !== 'undefined' && nativeHistory) nativeHistory.resumeWrites();
  syncAgentPrivacyUI();
  // 通常へ戻す場合は呼び出し側が先に退避を受け取る。破棄は終了処理に集約する。
  agentPrivacyState.suspended = null;
}
// 一時チャットを切り替えられる状態か（toggleAgentTemporary と、未保存の会話の再確認ボタンが同じ条件で確かめる）
function agentCanToggleTemporary() {
  if (agentBusy || agentPrivacyState.preparing || agentPrivacyState.switching || agentPrivacyState.attachmentJobs) return false;
  return !(typeof historyLoading !== 'undefined' && historyLoading || typeof nativeAndroid !== 'undefined' && nativeAndroid && !(nativeHistory && nativeHistory.active));
}
async function toggleAgentTemporary() {
  if (!agentCanToggleTemporary()) return;
  agentPrivacyState.switching = true;
  try {
    if (agentTemporary()) {
      var saved = agentPrivacyState.suspended, latest = null;
      agentEndTemporary();
      if (saved && !saved.deleted) {
        try {
          latest = agentStoredSessions().find(function (session) { return session.id === saved.id; }) || null;
          if (saved.persisted && !latest) saved.deleted = true;
          else if (latest && JSON.stringify(latest) !== saved.revision) {
            saved.history = latest.history; saved.title = latest.title; saved.language = latest.reply_language; saved.shared = latest.shared || null; saved.customTitle = latest.custom_title === true;
          }
        } catch (_) {
          agentPrivacyState.recovery = saved; saved = null; latest = null;
          announceAgent(tr('Could not verify saved chats. Unsaved data remains in memory; reopen after storage is available.', '保存履歴を確認できません。未保存分はメモリに保持しています。保存先を確認後、通常会話を再開してください。'));
        }
      }
      // 描画の間だけ保存を止める。描画が例外で終わっても必ず戻す（戻さないと以後の通常会話を黙って保存しなくなる）
      agentPrivacyState.renderOnly = true;
      try {
        if (saved && !saved.deleted) {
          agentHistory = cleanHistory(saved.history); currentSessionId = saved.id; agentReplyLanguage = saved.language;
          agentClosed = saved.closed; agentInput.value = saved.draft; attachments = saved.attachments; agentLastSend = saved.lastSend;
          if (typeof agentShared !== 'undefined') { agentShared = saved.shared; renderSharedDocument(); }
          setAgentTitle(saved.title, saved.customTitle === true); renderHistoryToLog(agentHistory);
          if (typeof agentSavedBase !== 'undefined') agentSavedBase = latest ? { id: latest.id, stamp: latest.timestamp, text: JSON.stringify(agentHistory) } : null;
        } else {
          setAgentTitle('', false); renderHistoryToLog([]);
          if (typeof agentSavedBase !== 'undefined') agentSavedBase = null;
        }
      } finally { agentPrivacyState.renderOnly = false; }
      // 新しいチャット（履歴なし）から入った・戻り先が消えていた場合は履歴を描いても空のままなので、スプラッシュを描き直す
      if (!agentLog.children.length) renderAgentSplash();
    } else {
      if (typeof nativeInput !== 'undefined' && nativeInput) await nativeInput.stopVoice();
      var warning = false;
      if (typeof nativeHistory !== 'undefined' && nativeHistory && nativeHistory.active) {
        try { await nativeHistory.flush(); } catch (_) { warning = true; }
        nativeHistory.suspendWrites();
      }
      var row = null;
      try { row = agentStoredSessions().find(function (session) { return session.id === currentSessionId; }); } catch (_) { warning = true; }
      agentPrivacyState.suspended = { id: currentSessionId, history: agentHistory.slice(), title: agentTitle, customTitle: typeof agentTitleManual !== 'undefined' ? agentTitleManual : false, language: agentReplyLanguage,
        closed: agentClosed, draft: agentInput.value, attachments: attachments.slice(), lastSend: agentLastSend, persisted: !!row, revision: row ? JSON.stringify(row) : null,
        shared: typeof agentShared !== 'undefined' ? agentShared : null };
      closeAgentTransientOverlays();
      dropAgentRequest(); if (agentSpeechPlayer) agentSpeechPlayer.stop();
      agentPrivacyState.mode = 'temporary'; agentPrivacyState.temporaryPersonalization = false; currentSessionId = 'temporary_' + Date.now();
      agentHistory = []; attachments = []; agentReplyLanguage = null; agentBusy = false; agentClosed = false; agentLastSend = null;
      if (typeof agentShared !== 'undefined') { agentShared = null; renderSharedDocument(); }
      agentInput.value = ''; agentLog.replaceChildren(); setAgentTitle(''); renderHistoryToLog([]);
      if (warning) announceAgent(tr('Normal chat has unsaved changes held in memory. Reloading will discard them.', '通常会話の未保存分はメモリに保持しています。再読み込みすると失われます。'));
    }
    renderAttachTray(); fitAgentInput(); setAgentControlsEnabled(!agentClosed); updateAgentActionButtons();
  } finally { agentPrivacyState.switching = false; syncAgentPrivacyUI(); }
}
function syncAgentPrivacyUI() {
  if (!agentPrivacyState) return;
  var temporary = agentTemporary(), button = document.getElementById('btn-temporary-agent');
  if (!agentBusy && !agentInput.disabled) agentSendBtn.disabled = agentPrivacyState.attachmentJobs > 0;
  if (button) {
    button.setAttribute('aria-pressed', String(temporary)); button.title = temporary ? tr('Return to normal chat', '通常チャットに戻る') : tr('Temporary chat', '一時チャット');
    button.setAttribute('aria-label', button.title); button.disabled = !!(agentBusy || agentPrivacyState.preparing || agentPrivacyState.switching || agentPrivacyState.attachmentJobs);
  }
  var host = agentLog.parentNode;
  host.classList.toggle('agent-temporary', temporary);
  if (temporary && !agentBusy && !agentLog.children.length) agentLog.innerHTML = agentTemporaryHintHTML();
  var recovery = document.getElementById('agent-normal-recovery');
  if (!recovery) {
    recovery = document.createElement('p'); recovery.id = 'agent-normal-recovery';
    var retry = document.createElement('button'); retry.type = 'button';
    retry.textContent = tr('Recheck unsaved chat', '未保存の通常会話の復元を再確認');
    retry.addEventListener('click', function () {
      // 切り替えられないときに先に状態を書き換えると、一時チャットのまま戻れず、復元の元も失う
      if (!agentCanToggleTemporary() || !agentPrivacyState.recovery) return;
      agentPrivacyState.suspended = agentPrivacyState.recovery; agentPrivacyState.recovery = null;
      agentPrivacyState.mode = 'temporary'; toggleAgentTemporary().catch(function () { announceAgent(tr('Could not restore the chat.', '会話を復元できませんでした。')); });
    });
    recovery.appendChild(retry); agentLog.before(recovery);
  }
  recovery.hidden = temporary || !agentPrivacyState.recovery || agentPrivacyState.recovery.deleted;
  var choice = agentLog.querySelector('[data-temporary-personalization]');
  if (choice) {
    var label = agentTemporaryPersonalizationLabel() + ' ⌄';
    if (choice.textContent !== label) choice.textContent = label;
    choice.disabled = !!(button && button.disabled);
  }
  document.getElementById('btn-share-agent').hidden = temporary;
  var voice = document.getElementById('agent-voice'); if (voice) { if (temporary) { if (!voice.hidden) voice.dataset.privacyAvailable = 'true'; voice.hidden = true; } else if (voice.dataset.privacyAvailable === 'true') voice.hidden = false; }
  var camera = document.querySelector('#agent-attach-menu [data-source="camera"]'); if (camera) camera.hidden = temporary || !(typeof nativeAndroid !== 'undefined' && nativeAndroid || agentCameraAvailable());
  if (temporary) {
    agentLog.querySelectorAll('[data-act="rate"], [data-act="share"]').forEach(function (el) { el.remove(); });
    agentLog.querySelectorAll('[data-act="speak"]').forEach(function (el) { el.hidden = !(agentPrivacyState.features && agentPrivacyState.features.temporary_speech && agentItemFor(el)?.speech_sig); });
  }
}
// 保存の窓口（web-history.js）が、別のタブと同時に書いた会話を両方残したときの知らせ。
// copied: 別のタブの版を別の保存済みの会話として残した。kept: 消そうとした会話が別のタブで変えられていたので、消さずに残した
function agentHistoryConflictText(info) {
  return info && info.type === 'kept'
    ? tr('A chat you deleted had been changed in another tab, so it was kept.', '削除した会話は別のタブで変更されていたので、削除せずに残しました。')
    : tr('This chat was also changed in another tab. That version was kept as a separate saved chat.', 'この会話は別のタブでも変更されていました。別のタブの内容は、別の保存済みの会話として残しました。');
}
// 新しい保存先（web-history.js）で、別のタブの変更や読み込みの完了を受けたとき。一時チャット中に戻り先の通常会話が消えていれば、戻り先も消す。
function agentSavedSessionsChanged(ids) {
  var saved = typeof agentPrivacyState !== 'undefined' && agentPrivacyState && agentPrivacyState.suspended;
  if (saved && saved.persisted && typeof webHistory !== 'undefined' && webHistory && webHistory.loaded) {
    try { if (!agentStoredSessions().some(function (s) { return s.id === saved.id; })) agentInvalidateSuspended(saved.id, true); } catch (_) {}
  }
  // 別のタブで、いま開いている会話が削除された（ids はそのタブが変えた会話）。開いたままだと次の送信で、削除したやり取りごと
  // 同じ ID に書き戻すので、送信中の回答も止めて新しい会話にする。まだ保存していない会話（ID だけ先に作る）は ids に入らない
  if (Array.isArray(ids) && typeof currentSessionId === 'string' && ids.indexOf(currentSessionId) >= 0 && !agentTemporary()
    && typeof webHistory !== 'undefined' && webHistory && webHistory.loaded) {
    try {
      if (!agentStoredSessions().some(function (s) { return s.id === currentSessionId; })) {
        resetAgent(true, true); announceAgent(tr('This chat was deleted in another tab.', 'この会話は別のタブで削除されました。'));
      }
      // 別のタブで書き換えられたなら、変更の無い画面は表示をそちらに合わせる
      else agentFollowStoredCurrent();
    } catch (_) {}
  }
  if (typeof renderSavedSessionsList === 'function' && document.getElementById('agent-history-panel')) renderSavedSessionsList();
}
function initAgentPrivacy() {
  refreshAgentPersonalization();
  document.getElementById('btn-temporary-agent').addEventListener('click', function () { toggleAgentTemporary().catch(function () { announceAgent(tr('Could not switch chats safely.', '会話を安全に切り替えられませんでした。')); }); });
  document.getElementById('btn-settings-agent').addEventListener('click', showAgentSettings);
  agentLog.addEventListener('click', function (event) {
    if (event.target.closest('[data-temporary-details]')) showAgentTemporaryDetails();
    else if (event.target.closest('[data-temporary-personalization]')) showAgentTemporarySettings();
  });
  window.addEventListener('storage', function (event) {
    if (event.key === 'magi_personalization_v1' || event.key === null) refreshAgentPersonalization();
    if (event.key === 'magi_history_cleared') { agentInvalidateSuspended(null, true); if (!agentTemporary()) resetAgent(true, true); }
    var saved = agentPrivacyState.suspended;
    // 新しい保存先へ切り替えた後は、古い localStorage の変更ではなく agentSavedSessionsChanged で確かめる。
    if (saved && saved.persisted && (event.key === 'magi_saved_sessions' || event.key === null) && !(typeof webHistory !== 'undefined' && webHistory && webHistory.active)) {
      try { if (!agentStoredSessions().some(function (s) { return s.id === saved.id; })) agentInvalidateSuspended(saved.id, true); } catch (_) {}
    }
  });
  window.addEventListener('pagehide', function () { if (agentTemporary()) { agentEndTemporary(); agentPrivacyState.recovery = null; } });
  window.addEventListener('pageshow', function (event) {
    if (!event.persisted) return;
    if (typeof loadCurrentSessionMeta === 'function') loadCurrentSessionMeta();
    else {
      currentSessionId = safeGet('magi_current_session_id') || null;
      var meta = safeParse(safeGet('magi_current_language'), {}) || {};
      agentReplyLanguage = meta.id === currentSessionId ? cleanReplyLanguage(meta.reply_language) : null;
    }
    if (typeof initAgent === 'function') initAgent(); else agentInitialState(true);
    syncAgentPrivacyUI();
  });
  if (typeof nativeAndroid !== 'undefined' && nativeAndroid && window.Capacitor.Plugins.App) {
    window.Capacitor.Plugins.App.addListener('appStateChange', function (state) {
      magiAcronymSetActive(state.isActive);
      agentPrivacyState.background = !state.isActive;
      if (!agentPrivacyState.background || !agentTemporary()) return;
      if (agentPrivacyState.preparing) { cancelAgentPrivacyPreparation(); dropAgentRequest(); }
      if (agentCtrl) { agentCtrl.userStopped = true; agentCtrl.abort(); }
      if (agentSpeechPlayer) agentSpeechPlayer.stop();
    });
  }
  new MutationObserver(syncAgentPrivacyUI).observe(agentLog, { childList: true, subtree: true });
  syncAgentPrivacyUI();
}
setTimeout(initAgentPrivacy, 0);
// AGENT_EPHEMERAL_END

// MAGI_ACRONYM_BEGIN（トップページと同じ中身。test-magi2.mjs が一致を確かめる）
// スプラッシュの MAGI の下で、同じ頭字語の二つの読み（工学と芸術）を切り替える。設計は magi-app/archive/magi-dual-acronym-prd.md。
// 見出しの MAGI と中央の Generating は動かさず、前後の語句の組だけを opacity で入れ替える（両面の語句は同じセルに重ねて幅を確保する）。
// 切り替わったと分かるよう、前の語句を消す → Generating だけの間を置く → 次の語句を出す、の3段にする（7.13）。
// fadeOut・fadeIn は CSS の .magi-acr-slot > span の transition と同じ値にする。
// 操作部は持たない（7.12 で状態表示と停止ボタンを外した）。フレーズを押すと切り替わり、自動の切り替えはそこから数え直す。
// スプラッシュは同時に一つしかないので、制御器もページに一つだけ置く。HTML の生成（magiAcronymHTML）ではタイマーもイベントも登録しない。
var MAGI_ACRONYM = { faces: { a: ['Multiple Agents', 'Intelligence'], b: ['Modern Art', 'Interiority'] }, pivot: 'Generating', hold: 6000, fadeOut: 1000, blank: 800, fadeIn: 1000 };
var magiAcronymCtl = null;
var magiAcronymAppActive = true;
function magiAcronymPhrase(face) {
  var words = MAGI_ACRONYM.faces[face];
  return words[0] + ' ' + MAGI_ACRONYM.pivot + ' ' + words[1];
}
// 二つの読みの説明。FAQ の「MAGIとは？」と、スプラッシュのボタンの説明（aria-describedby）に同じ文を使う
function magiAcronymAbout() {
  var a = '<span lang="en">' + magiAcronymPhrase('a') + '</span>', b = '<span lang="en">' + magiAcronymPhrase('b') + '</span>';
  return tr('MAGI has two readings. ' + a + ': a system in which multiple agents generate intelligence. And ' + b + ': an attempt, as art, to bring forth human interiority, contradictions and conflicts included. Both describe the same MAGI.',
    'MAGIには、二つの読みがあります。複数のエージェントが知性を生成する仕組みとしての「' + a + '」。そして、矛盾や葛藤を含む人間の内面を、芸術として立ち上げようとする「' + b + '」。どちらも、同じMAGIを表しています。');
}
function magiAcronymHTML() {
  var lang = tr('en', 'ja');
  var slot = function (i) {
    return '<span class="magi-acr-slot magi-acr-' + (i ? 'suf' : 'pre') + '"><span class="magi-acr-a">' + MAGI_ACRONYM.faces.a[i] + '</span><span class="magi-acr-b">' + MAGI_ACRONYM.faces.b[i] + '</span></span>';
  };
  return '<div class="magi-sub magi-acronym" data-face="a">'
    + '<button type="button" class="magi-acr-phrase" aria-labelledby="magi-acr-name magi-acr-act" aria-describedby="magi-acr-desc">'
    + '<span class="magi-acr-line" aria-hidden="true">' + slot(0) + '<span class="magi-acr-pivot">' + MAGI_ACRONYM.pivot + '</span>' + slot(1) + '</span></button>'
    + '<span class="magi-acr-sr" id="magi-acr-name" lang="en">' + magiAcronymPhrase('a') + '</span>'
    + '<span class="magi-acr-sr" id="magi-acr-act" lang="' + lang + '">' + tr('(switch to the other meaning)', '（もう一つの意味へ切り替える）') + '</span>'
    + '<span class="magi-acr-sr" id="magi-acr-desc" lang="' + lang + '">' + magiAcronymAbout() + '</span>'
    + '</div>';
}
// スプラッシュを DOM に入れた後に呼ぶ。前のスプラッシュの制御器は必ず捨てる。失敗しても A 面の完成フレーズが残る
function mountMagiAcronym(root) {
  if (magiAcronymCtl) magiAcronymCtl.dispose();
  magiAcronymCtl = null;
  var el = root && root.querySelector('.magi-acronym');
  if (!el) return null;
  try { magiAcronymCtl = magiAcronymController(el); } catch (e) { el.setAttribute('data-face', 'a'); }
  return magiAcronymCtl;
}
// Android のアプリ状態（バックグラウンドでは切り替えない）
function magiAcronymSetActive(active) {
  magiAcronymAppActive = !!active;
  if (magiAcronymCtl) magiAcronymCtl.sync();
}
function magiAcronymController(el) {
  var phrase = el.querySelector('.magi-acr-phrase'), name = el.querySelector('#magi-acr-name');
  var media = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  var face = 'a', hold = null, fading = null, hover = false, seen = true, dead = false, io = null;
  var ctl = { el: el, dispose: dispose, sync: sync };
  // 動きを減らす設定の間は自動で切り替えず、押したときも遷移を省く
  function reduced() { return !!media.matches; }
  function alive() {
    if (!dead && !el.isConnected) dispose();
    return !dead;
  }
  function running() { return !reduced() && !hover && seen && magiAcronymAppActive && !document.hidden; }
  // 遷移を省いて、指定した面の完成形を即時に出す
  function show(next) {
    face = next;
    el.classList.add('is-instant');
    el.classList.remove('is-out');
    el.setAttribute('data-face', face);
    void el.offsetWidth;
    el.classList.remove('is-instant');
  }
  // 読み上げの名前は完成面の確定時だけ替える（遷移の途中では替えない）
  function done() {
    fading = null;
    name.textContent = magiAcronymPhrase(face);
    schedule();
  }
  // 前の語句を消し（is-out）、Generating だけの間を置いてから次の面を出す。face は遷移先を指す
  function flip(animate) {
    if (fading) return false;
    var next = face === 'a' ? 'b' : 'a';
    if (!animate) {
      show(next);
      done();
      return true;
    }
    face = next;
    el.classList.add('is-out');
    fading = setTimeout(function () {
      if (!alive()) return;
      el.setAttribute('data-face', next);
      el.classList.remove('is-out');
      fading = setTimeout(function () { if (alive()) done(); }, MAGI_ACRONYM.fadeIn);
    }, MAGI_ACRONYM.fadeOut + MAGI_ACRONYM.blank);
    return true;
  }
  // 遷移中なら遷移先の完成形で止める
  function settle() {
    if (!fading) return;
    clearTimeout(fading);
    fading = null;
    show(face);
    name.textContent = magiAcronymPhrase(face);
  }
  function halt() {
    clearTimeout(hold);
    hold = null;
  }
  // 現在面を hold の間見せてから次へ。経過した分をまとめて進めることはしない
  function schedule() {
    halt();
    if (!dead && !fading && running()) hold = setTimeout(function () { hold = null; if (alive() && running()) flip(true); }, MAGI_ACRONYM.hold);
  }
  // 見えなくなったら待機をやめ、戻ったら現在面の静止時間から数え直す
  function sync() {
    if (!alive()) return;
    if (!running()) {
      halt();
      if (!seen || document.hidden || !magiAcronymAppActive || reduced()) settle();
    } else if (!hold && !fading) schedule();
  }
  // 押すと反対の面へ。遷移中の入力は受け付けず、予約もしない
  function onPhrase() {
    if (!alive() || fading) return;
    halt();
    flip(!reduced());
  }
  // マウスを乗せている間だけ一時停止する
  function onEnter(e) { if (e.pointerType === 'mouse') { hover = true; sync(); } }
  function onLeave(e) { if (e.pointerType === 'mouse') { hover = false; sync(); } }
  function dispose() {
    if (dead) return;
    dead = true;
    halt();
    clearTimeout(fading);
    fading = null;
    document.removeEventListener('visibilitychange', sync);
    if (typeof media.removeEventListener === 'function') media.removeEventListener('change', sync);
    if (io) io.disconnect();
    if (magiAcronymCtl === ctl) magiAcronymCtl = null;
  }
  phrase.addEventListener('click', onPhrase);
  el.addEventListener('pointerenter', onEnter);
  el.addEventListener('pointerleave', onLeave);
  document.addEventListener('visibilitychange', sync);
  if (typeof media.addEventListener === 'function') media.addEventListener('change', sync);
  // 閉じたドック（幅0・画面外）やスクロールの外では切り替えない
  if (typeof IntersectionObserver === 'function') {
    io = new IntersectionObserver(function (entries) {
      seen = entries[entries.length - 1].isIntersecting;
      sync();
    });
    io.observe(el);
  }
  el.classList.add('is-ready');
  schedule();
  return ctl;
}
// MAGI_ACRONYM_END
function agentHintHTML() { return agentTemporary() ? agentTemporaryHintHTML() : '<div class="agent-splash">'
  + '<svg aria-hidden="true" class="magi-emblem" viewBox="0 0 120 120" xmlns="http://www.w3.org/2000/svg">'
  // 枠の形は表示とマスクで共用し、線と発光を半透明の枠の外だけに描く。
  + '<defs><g id="magi-emblem-frames"><polygon points="43,14 77,14 77,44 68,54 52,54 43,44"/><polygon points="18,58 40,58 52,68 52,98 18,98"/><polygon points="80,58 102,58 102,98 68,98 68,68"/></g><mask id="magi-emblem-links-mask" maskUnits="userSpaceOnUse" x="0" y="0" width="120" height="120"><rect width="120" height="120" fill="white"/><use href="#magi-emblem-frames" fill="black" stroke="black" stroke-width="2"/></mask></defs>'
  + '<g mask="url(#magi-emblem-links-mask)">'
  + '<line class="hl-bg" x1="51.5" y1="49" x2="43.5" y2="63"/><line class="hl-bg" x1="76.5" y1="63" x2="68.5" y2="49"/><line class="hl-bg" x1="52" y1="78" x2="68" y2="78"/>'
  + '<line class="hl-flow" x1="51.5" y1="49" x2="43.5" y2="63"/><line class="hl-flow" x1="76.5" y1="63" x2="68.5" y2="49"/><line class="hl-flow" x1="52" y1="78" x2="68" y2="78"/>'
  + '</g>'
  + '<use class="hx" href="#magi-emblem-frames"/>'
  + '<text class="hn" x="60" y="39" text-anchor="middle">2</text>'
  + '<text class="hn" x="35" y="83" text-anchor="middle">3</text>'
  + '<text class="hn" x="85" y="83" text-anchor="middle">1</text>'
  + '</svg>'
  + '<div class="magi-title">MAGI</div>'
  + magiAcronymHTML()
      + '<button type="button" id="btn-versions-agent" class="magi-ver" title="' + tr('Version information', 'バージョン情報') + '">ver ' + APP_VERSION + '</button>'
  + '<div class="magi-nodes">' + AGENT_PERSONAS.map(function (p) { return '<button type="button" class="magi-node" data-codename="' + p.codename + '">' + p.codename.replace('-', '·') + '</button>'; }).join('')
  + '<button type="button" class="magi-node" data-codename="' + AGENT_SYNTH.codename + '">✦ ' + AGENT_SYNTH.codename.toUpperCase() + '</button>' + '</div>'
  + '<div class="magi-desc hidden" aria-live="polite"></div>' + agentStartersHTML()
  + (WEB_INSTALL ? '<div class="magi-nodes"><button type="button" class="magi-node" data-install-agent>' + tr('Add to Home Screen', 'ホーム画面に追加') + '</button></div>' : '')
  + '</div>'; }

// ---- Title ------------------------------------------------------------------
function setAgentTitle(text, manual) {
  if (manual !== undefined && typeof agentTitleManual !== 'undefined') agentTitleManual = !!manual;
  agentTitle = agentTemporary() ? tr('Temporary chat', '一時チャット') : (text || '').trim();
  barTitle.textContent = agentTitle || 'MAGI';
  barTitle.parentNode.title = agentTitle;
  if (agentTitle) safeStore('magi_current_title', agentTitle);
  else safeRemove('magi_current_title');
}

// ---- Reactions persistence --------------------------------------------------
function reactionStoreFor(bar) {
  if (bar.dataset.target === 'prompt') {
    var user = bar.closest('.agent-user'), index = Array.from(agentLog.querySelectorAll('.agent-user')).indexOf(user);
    var prompt = agentHistory.filter(function (it) { return it.role === 'user'; })[index];
    if (!prompt) return null;
    if (!prompt.reactions) prompt.reactions = {};
    // 以前は回答に保存していたプロンプトへの反応を、質問そのものへ移す。
    var priorTurn = agentReactionTurn(bar), prior = priorTurn && agentHistory.find(function (it) { return it.mid === priorTurn.dataset.mid; });
    if (prior && prior.reactions && prior.reactions.prompt) {
      if (!prompt.reactions.prompt) prompt.reactions.prompt = prior.reactions.prompt;
      delete prior.reactions.prompt;
    }
    return prompt.reactions;
  }
  var turn = agentReactionTurn(bar);
  var mid = turn && turn.dataset.mid;
  if (!mid) return null;
  var item = agentHistory.find(function (it) { return it.mid === mid; });
  if (item) { if (!item.reactions) item.reactions = {}; return item.reactions; }
  if (!pendingReactions[mid]) pendingReactions[mid] = {};
  return pendingReactions[mid];
}
function persistReactions() { safeStore('magi_current_history', agentHistory); syncCurrentToSaved(); }

// ---- Saved sessions (history) ----------------------------------------------
// One id per active conversation (reset on New conversation). The current
// conversation is synced into magi_saved_sessions in real time.
var currentSessionId = null;
var agentLanguageMeta = {}, agentReplyLanguage = null;
// Androidは履歴ファイルを開いた後に読み直す。
function loadCurrentSessionMeta() {
  currentSessionId = safeGet('magi_current_session_id') || null;
  agentLanguageMeta = safeParse(safeGet('magi_current_language'), {}) || {};
  agentReplyLanguage = currentSessionId && agentLanguageMeta.id === currentSessionId ? cleanReplyLanguage(agentLanguageMeta.reply_language) : null;
}
loadCurrentSessionMeta();
function ensureAgentConversation() {
  if (!currentSessionId) {
    currentSessionId = 'session_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8); safeStore('magi_current_session_id', currentSessionId);
    if (agentHistory.length) safeStore('magi_current_history', agentHistory); // ID より先に書いた本文（最初の質問）を、この ID と組にし直す
  }
  return currentSessionId;
}
// noSync は保存した会話を開く・取り込むときの言語の復元（会話は変わっていないので保存し直さない）
function saveAgentLanguage(value, noSync) {
  agentReplyLanguage = cleanReplyLanguage(value);
  safeStore('magi_current_language', { id: currentSessionId, reply_language: agentReplyLanguage });
  if (!noSync) syncCurrentToSaved();
}

function archiveCurrentHistory() {
  currentSessionId = null; agentReplyLanguage = null; safeRemove('magi_current_language');
  safeRemove('magi_current_session_id');
}
// 進行中の会話は localStorage（magi_current_history）にも置くが、容量不足で書けないと古いまま残るか消える（トップページと同じ）。
// 保存した会話（IndexedDB）の読み込みが済んだら、同じ会話の保存分が手元より長いときはそちらで開き直す
// （古い履歴のまま送ると、syncCurrentToSaved が保存分を古い履歴で上書きする）。読み込みの間に手元が動いたら何もしない。
// foreign は手元の本文が別の会話のもの（initAgent）で、長さを比べずに保存分で開く（保存分が無ければ空のまま）。
// 復元の待ち（agentSend が待ち、syncCurrentToSaved は済むまで保存を遅らせる）。済めば null に戻す。Androidは使わない
var agentCurrentRestore = null;
function agentRestoreCurrentFromWebHistory(foreign) {
  if (nativeHistory && nativeHistory.active || agentTemporary() || !currentSessionId) return;
  var id = currentSessionId, shown = agentHistory, length = agentHistory.length;
  function apply() {
    if (agentTemporary() || agentBusy || currentSessionId !== id || agentHistory !== shown || agentHistory.length !== length) return;
    var saved = readSavedSessions().find(function (s) { return s.id === id; });
    var history = saved ? cleanHistory(saved.history) : [];
    if (saved) {
      agentSavedBase = { id: id, stamp: saved.timestamp, text: JSON.stringify(history) };
      agentTitleManual = saved.custom_title === true;
    }
    if (!foreign && history.length <= length) return;
    agentHistory = history;
    safeStore('magi_current_history', agentHistory);
    agentShared = saved ? cleanAgentShared(saved.shared) : null; persistSharedDocument();
    setAgentTitle(saved && saved.title || '', !!(saved && saved.custom_title === true));
    if (saved) saveAgentLanguage(saved.reply_language, true);
    if (agentHistory.length) renderHistoryToLog(agentHistory);
    updateAgentActionButtons();
  }
  // 古い保存先（localStorage）の一覧はすぐ読める
  if (!webHistory || !webHistory.active) { apply(); return; }
  var job = agentCurrentRestore = webHistory.ready.then(function () { if (webHistory.loaded) apply(); })
    .catch(function () {}).finally(function () { if (agentCurrentRestore === job) agentCurrentRestore = null; });
}
// この画面の会話が、保存した会話のどの版から来たか（会話 ID・保存分の timestamp・そのときの履歴の JSON）。
// 保存分の timestamp が違えば、別のタブが後から書いている。分からないとき（null・別の ID）・古い保存先・Androidでは、従来どおり保存する
var agentSavedBase = null;
function agentStoredConflict(stored) {
  return !!(stored && webHistory && webHistory.active && !(nativeHistory && nativeHistory.active) && agentSavedBase && agentSavedBase.id === stored.id && stored.timestamp !== agentSavedBase.stamp);
}
function agentSavedUnchanged(stored, title) {
  return !!(stored && agentSavedBase && agentSavedBase.id === stored.id && stored.timestamp === agentSavedBase.stamp && stored.title === title
    && Boolean(stored.custom_title) === !!(typeof agentTitleManual !== 'undefined' && agentTitleManual)
    && JSON.stringify(stored.reply_language || null) === JSON.stringify(cleanReplyLanguage(agentReplyLanguage) || null) && JSON.stringify(agentHistory) === agentSavedBase.text);
}
// 別のタブが、いま開いている会話を書き換えた（agentSavedSessionsChanged）。この画面で何も変えていなければ表示をそちらに合わせる
// （古い表示のまま送ると、欠けた履歴で答えさせる）。送信中・送信の準備中・この画面にも変更があるときは syncCurrentToSaved に任せる
function agentFollowStoredCurrent() {
  if (agentTemporary() || agentBusy || sharedLoading || agentPrivacyState.preparing || agentCurrentRestore || !currentSessionId) return;
  var stored = readSavedSessions().find(function (s) { return s.id === currentSessionId; });
  if (!agentStoredConflict(stored) || JSON.stringify(agentHistory) !== agentSavedBase.text) return;
  agentHistory = cleanHistory(stored.history);
  agentSavedBase = { id: stored.id, stamp: stored.timestamp, text: JSON.stringify(agentHistory) };
  safeStore('magi_current_history', agentHistory);
  agentShared = cleanAgentShared(stored.shared); persistSharedDocument();
  setAgentTitle(stored.title || '', stored.custom_title === true);
  saveAgentLanguage(stored.reply_language, true);
  agentLastSend = null; setAgentSuggestion('');
  if (agentHistory.length) renderHistoryToLog(agentHistory);
  updateAgentActionButtons();
}
function syncCurrentToSaved() {
  if (agentTemporary()) return;
  // 復元の前に保存すると、欠けた履歴で保存分を上書きする（評価など送信以外の保存も）。済んでから今の会話で保存する
  if (agentCurrentRestore) { agentCurrentRestore.then(function () { syncCurrentToSaved(); }); return; }
  if (!agentHistory || agentHistory.length === 0) return;
  var firstUserMsg = agentHistory.find(function (m) { return m.role === 'user'; });
  if (!firstUserMsg) return;
  var firstText = contentText(firstUserMsg.content) || tr('Image', '画像');
  var title = agentTitle || (firstText.slice(0, 30) + (firstText.length > 30 ? '...' : ''));
  var sessions = readSavedSessions();
  if (currentSessionId) {
    // 別のタブが後からこの会話を書いていたら（agentStoredConflict）、古い履歴で上書きしない。この画面で何も変えていなければ
    // 書かない（古いタブで別の会話を開くだけで、別のタブの往復を消さない）。両方で変えていれば、別のタブの版を別の会話として残す
    var stored = sessions.find(function (s) { return s.id === currentSessionId; });
    if (agentStoredConflict(stored)) {
      if (JSON.stringify(agentHistory) === agentSavedBase.text) return;
      var copy = Object.assign({}, stored, { id: 'session_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8) });
      sessions = sessions.map(function (s) { return s === stored ? copy : s; });
      announceAgent(tr('This chat was also changed in another tab. That version was kept as a separate saved chat.', 'この会話は別のタブでも変更されていました。別のタブの内容は、別の保存済みの会話として残しました。'));
    }
    // 読んだ版から何も変わっていなければ（開いただけ・離れるだけ）書かない。更新時刻と一覧の並びを変えず、別のタブの競合判定も誤らせない
    else if (agentSavedUnchanged(stored, title) && (!nativeAndroid || JSON.stringify(stored.shared || null) === JSON.stringify(agentShared || null))) return;
    sessions = sessions.filter(function (s) { return s.id !== currentSessionId; });
  } else {
    currentSessionId = 'session_' + Date.now();
    safeStore('magi_current_session_id', currentSessionId);
    safeStore('magi_current_history', agentHistory); // 本文を、この ID と組にし直す
  }
  var stamp = Date.now(), customTitle = !!(typeof agentTitleManual !== 'undefined' && agentTitleManual) || !!(stored && stored.custom_title === true);
  sessions.unshift({ ...(stored && stored.pinned === true ? { pinned: true } : {}), ...(stored && stored.unread === true && agentReadLater !== currentSessionId ? { unread: true } : {}), ...(customTitle ? { custom_title: true } : {}), id: currentSessionId, timestamp: stamp, title: title, history: agentHistory.slice(), reply_language: cleanReplyLanguage(agentReplyLanguage), ...(agentShared ? { shared: agentShared } : !nativeAndroid && stored && stored.shared ? { shared: stored.shared } : {}) });
  if (agentReadLater === currentSessionId) agentReadLater = null;
  if (!nativeAndroid) trimAgentChats(sessions, 50);
  writeSavedSessions(sessions);
  agentSavedBase = { id: currentSessionId, stamp: stamp, text: JSON.stringify(agentHistory) };
  if (document.getElementById('agent-history-list')) renderSavedSessionsList();
}
// 復元：保存済みの評価をターン内のバーに反映（以前の絵文字のリアクションは出さない）
function applyReactionsToTurn(turn, reactions) {
  if (!reactions) return;
  Object.keys(reactions).forEach(function (target) {
    var value = agentRatingOf(reactions[target]);
    var sel = (window.CSS && CSS.escape) ? CSS.escape(target) : target;
    var host = target === 'prompt' ? turn.previousElementSibling : turn;
    var bar = value && host && host.querySelector('.reaction-bar[data-target="' + sel + '"]');
    if (bar) showRating(bar, value);
  });
}

// 第3回以降の枠。統合人格がこの人格に聞き返した回だけ出す（debate の followups: [{ round, ask, text }]）
function followupHTML(f) {
  var n = Number(f.round) || 0;
  return '<div class="persona-round" data-round="' + n + '"><span class="persona-round-label">' + tr('Round ' + (n || ''), '第' + (n || '') + '回') + '</span>'
    + '<div class="persona-ask">✦ ' + esc(f.ask || '') + '</div><div class="persona-text">' + esc(magiBody(f.text, f.vote, isJa()) || '…') + '</div></div>';
}

// 新規送信と履歴復元で同じカードを使う。debate 未指定なら考え中として描画する。
function personaCardsHTML(debate) {
  var personas = AGENT_PERSONAS.map(function (p) {
    var d = (debate && debate[p.codename]) || { round1: '…', round2: '…' };
    var r2has = typeof d.round2 === 'string' && d.round2 !== '…';
    return '<div class="persona-card' + (debate ? '' : ' thinking') + '" data-codename="' + p.codename + '">'
      + '<div class="persona-head"><span class="persona-hex">⬡</span><span class="persona-code">' + p.codename + '</span><span class="persona-name">' + p.name + '</span></div>'
      + '<div class="persona-round" data-round="1"><span class="persona-round-label">' + tr('Initial', '初回') + '</span><div class="persona-text">' + esc(magiBody(d.round1, d.round1Vote, isJa()) || '…') + '</div></div>'
      + '<div class="persona-round" data-round="2"' + (r2has ? '' : ' hidden') + '><span class="persona-round-label">' + tr('After debate', '討議後') + '</span><div class="persona-text">' + esc(magiBody(d.round2, d.round2Vote, isJa()) || '…') + '</div></div>'
      + (Array.isArray(d.followups) ? d.followups : []).map(followupHTML).join('')
      + reactionBarHTML(p.codename)
      + '</div>';
  }).join('');
  return '<div class="agent-personas">' + personas + '</div>';
}

// トップのインスクリプションとアプリ単体配布のため、4画面に同じ計時処理を内包する。
function setMagiThinkingLabel(el, seconds, finished) {
  el.className = 'magi-thinking' + (finished ? '' : ' is-thinking');
  el.dataset.en = finished ? 'Thought for ' + seconds + 's' : 'Thinking for ' + seconds + 's';
  el.dataset.ja = seconds + (finished ? '秒考えました' : '秒考え中');
  el.textContent = document.documentElement.lang === 'ja' ? el.dataset.ja : el.dataset.en;
}
function magiThinkingHTML(seconds) {
  if (!Number.isInteger(seconds) || seconds < 0) return '';
  var el = document.createElement('span');
  setMagiThinkingLabel(el, seconds, true);
  return el.outerHTML;
}
function startMagiThinking(target, startedAt) {
  var el = document.createElement('span'), seconds = null;
  target.appendChild(el);
  // 端末のスリープも待ち時間に含め、更新が間引かれても実時刻の差分で秒数を保つ。
  var elapsed = function () { return Math.max(0, Math.floor((Date.now() - startedAt) / 1000)); };
  var tick = function () { setMagiThinkingLabel(el, elapsed(), false); };
  tick();
  var timer = setInterval(tick, 1000);
  return {
    finish: function () {
      if (seconds === null) {
        clearInterval(timer);
        seconds = elapsed();
        setMagiThinkingLabel(el, seconds, true);
      }
      return seconds;
    },
    cancel: function () { clearInterval(timer); el.remove(); },
  };
}

// ---- Render persisted history ----------------------------------------------
function turnHTML(item) {
  return (item.closed === true || item.mode === 'fact' || item.mode === 'fast' ? '' : personaCardsHTML(item.debate || {}))
    + '<div class="agent-reply"><span class="agent-who">✦ Shinya Takeda' + magiThinkingHTML(item.thinkingSeconds) + '</span><span class="agent-reply-body">' + esc(item.content || '') + '</span>' + replyBarHTML() + '</div>';
}
function renderHistoryToLog(history) {
  if (agentSpeechPlayer) agentSpeechPlayer.stop();
  agentClosed = false;
  setAgentControlsEnabled(true);
  agentLog.innerHTML = '';
  agentClarifyPlaceholder(false);
  if (typeof renderAgentReplyMode === 'function' && typeof document !== 'undefined' && typeof document.getElementById === 'function') renderAgentReplyMode();
  // 旧データには mid を遅延付与する。cleanHistory は写しを返すので、写しではなく元の履歴（agentHistory）に付ける。
  // 写しに付けると、［もう一度］・評価が agentItemFor で項目を見つけられない
  if (Array.isArray(history)) history.forEach(function (it) { if (it && it.role === 'assistant' && !it.mid) it.mid = genMid(); });
  var cleanHistoryItems = cleanHistory(history), cleanHistoryLast = cleanHistoryItems.at(-1);
  cleanHistoryItems.forEach(function (item, i) {
    if (item.role === 'user') {
      var userEl = agentUserEl(item.content, agentPromptAt(item, cleanHistoryItems[i + 1])), next = cleanHistoryItems[i + 1];
      if (item.reactions && agentRatingOf(item.reactions.prompt)) showRating(userEl.querySelector('.reaction-bar'), agentRatingOf(item.reactions.prompt));
      if (next && next.role === 'assistant' && agentRatingOf(next.prompt_reaction)) agentReactionBadge(userEl, 'prompt-reaction', next.prompt_reaction, false, tr('Reaction from Shinya Takeda', 'Shinya Takeda のリアクション'));
      agentLog.appendChild(userEl);
    } else if (item.role === 'assistant') {
      var turn = document.createElement('div'); turn.className = 'agent-turn';
      turn.dataset.mid = item.mid;
      turn.innerHTML = turnHTML(item);
      agentLog.appendChild(turn);
      // 採決の説明（MAGI）は受信中と同じ平文のまま。Worker も採決には書式の指示を付けない
      if (item.mode !== 'magi') renderAgentRich(turn.querySelector(".agent-reply-body"), item.content, item.sources, document.documentElement.lang === "ja");
      if (item.clarify) { renderAgentClarify(turn, item.clarify, item === cleanHistoryLast); turn.querySelector('.agent-reply .reaction-bar')?.remove(); }
      if (item.magi) magiReplay(turn, item, { ja: document.documentElement.lang === 'ja', id: item.mid, log: agentLog });
      setupReplyBar(turn, item);
      applyReactionsToTurn(turn, item.reactions);
      if (item.closed === true) closeAgentConversation(turn);
    }
  });
  markAgentStarted();
  syncRetryButtons();
  agentScroll();
  refreshSpeechFeature();
}

// ---- Lifecycle --------------------------------------------------------------
// スプラッシュを描き直す唯一の入口。描いた後に二つの読みの切り替え（MAGI_ACRONYM）を付ける
function renderAgentSplash() {
  agentLog.innerHTML = agentHintHTML();
  mountMagiAcronym(agentLog);
}
function showSplashIfEmpty() {
  if (!agentLog.children.length) renderAgentSplash();
}
function cleanHistory(history) {
  return Array.isArray(history) ? history.filter(function (m) {
    return m && (m.role === 'assistant' ? typeof m.content === 'string' : m.role === 'user'
      && (typeof m.content === 'string' || Array.isArray(m.content) && m.content.every(function (p) {
        return p && (p.type === 'text' ? typeof p.text === 'string'
          : p.type === 'attachment' ? typeof p.name === 'string' && typeof p.text === 'string'
          // 画像はこの画面が作る data: の URL だけ（トップページの isContentPart と同じ）。外部の URL は表示時に第三者へ通信し、Worker も断る
          : p.type === 'image_url' && p.image_url && typeof p.image_url.url === 'string' && /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+\/]+=*$/.test(p.image_url.url));
      })));
  }).map(magiCleanItem).map(cleanAgentClarifyItem).map(cleanAgentSpeechItem).map(cleanReactionsItem).map(cleanAgentDebateItem).map(cleanAgentAlternativesItem) : [];
}
// 再生成前の回答（alternatives）も読み込み・インポート時に1段だけ洗浄し、重複 mid と件数超過を抑える。
function cleanAgentAlternativesItem(item) {
  if (item.alternatives === undefined && item.selectedAnswer === undefined) return item;
  var out = Object.assign({}, item);
  if (item.role !== 'assistant' || item.closed || !Array.isArray(item.alternatives)) {
    delete out.alternatives; delete out.selectedAnswer; return out;
  }
  var seen = new Set(typeof item.mid === 'string' ? [item.mid] : []), cleaned = [];
  item.alternatives.forEach(function (a) {
    if (!a || a.role !== 'assistant' || typeof a.content !== 'string' || typeof a.mid !== 'string' || a.closed || a.alternatives || seen.has(a.mid)) return;
    seen.add(a.mid);
    var one = cleanAgentDebateItem(cleanReactionsItem(cleanAgentSpeechItem(cleanAgentClarifyItem(magiCleanItem(a)))));
    delete one.alternatives; delete one.selectedAnswer;
    cleaned.push(one);
  });
  if (!cleaned.length) { delete out.alternatives; delete out.selectedAnswer; return out; }
  if (cleaned.length > 10) cleaned = cleaned.slice(-10);
  out.alternatives = cleaned;
  if (!Number.isInteger(out.selectedAnswer)) delete out.selectedAnswer;
  else out.selectedAnswer = Math.max(0, Math.min(out.selectedAnswer, cleaned.length));
  return out;
}
// 討議（debate）は3人格の名前の項目だけを残し、各回の本文は文字列、第3回以降（followups）は回が3〜5の整数で本文が文字列のものだけにする。
// 読み込んだファイル・古い保存の形が違うと、討議の枠の描画（null の項目）や回の番号を入れたセレクタで例外になる（トップページとアプリで同じ規則）
function cleanAgentDebateItem(item) {
  if (item.debate === undefined) return item;
  var out = Object.assign({}, item), d = item.debate;
  if (!d || typeof d !== 'object' || Array.isArray(d)) { delete out.debate; return out; }
  // 項目の並びは保存したときのまま（同じ履歴を何度整えても同じ JSON になる）
  var debate = {};
  Object.keys(d).filter(function (name) { return ['MELCHIOR-1', 'BALTHASAR-2', 'CASPER-3'].indexOf(name) >= 0; }).forEach(function (name) {
    var p = d[name];
    if (!p || typeof p !== 'object' || Array.isArray(p)) return;
    var c = Object.assign({}, p);
    ['round1', 'round2'].forEach(function (key) { if (c[key] !== undefined && typeof c[key] !== 'string') delete c[key]; });
    c.followups = Array.isArray(p.followups) ? p.followups.filter(function (f) {
      return f && typeof f === 'object' && Number.isInteger(f.round) && f.round >= 3 && f.round <= 5 && typeof f.text === 'string' && (f.ask === undefined || typeof f.ask === 'string');
    }) : [];
    debate[name] = c;
  });
  out.debate = debate;
  return out;
}
// 評価（reactions）は target → 値のオブジェクトだけを残す。文字列などのままだと、押した評価が黙って保存されない
function cleanReactionsItem(item) {
  var r = item.reactions;
  if (r == null || typeof r === 'object' && !Array.isArray(r)) return item;
  var out = Object.assign({}, item); delete out.reactions; return out;
}
function initAgent() {
  if (agentTemporary()) return;
  agentSavedBase = null;
  // 本文が別の会話 ID と組なら（別のタブが別の会話を書いた後）、ここでは開かず、保存した会話から今の ID の分を開く。
  // 開くと、その本文を今の ID で保存して別の会話を上書きする。組の無い古い保存・Androidは従来どおり開く
  var historyOwner = null;
  if (!(nativeHistory && nativeHistory.active)) { try { historyOwner = localStorage.getItem('magi_current_history_id'); } catch (_) {} }
  var foreignHistory = historyOwner !== null && historyOwner !== (currentSessionId || '');
  agentHistory = foreignHistory ? [] : cleanHistory(safeParse(safeGet('magi_current_history'), []));
  agentShared = foreignHistory ? null : cleanAgentShared(safeParse(safeGet('magi_current_shared'), null));
  renderSharedDocument();
  var storedCurrent = !foreignHistory && currentSessionId ? readSavedSessions().find(function (s) { return s.id === currentSessionId; }) : null;
  setAgentTitle(foreignHistory ? '' : safeGet('magi_current_title') || '', !!(storedCurrent && storedCurrent.custom_title === true));
  if (agentHistory && agentHistory.length > 0) renderHistoryToLog(agentHistory);
  else showSplashIfEmpty();
  updateAgentActionButtons();
  agentRestoreCurrentFromWebHistory(foreignHistory);
}
var agentGen = 0, agentCtrl = null;
function dropAgentRequest() {
  agentGen++;
  if (agentCtrl) {
    if (agentCtrl.pendingUser && agentHistory[agentHistory.length - 1] === agentCtrl.pendingUser) agentHistory.pop();
    agentCtrl.abort(); agentCtrl = null;
  }
  setAgentStopMode(false);
  setAgentSuggestion('');
}
// keepDraft は、別のタブの操作で会話が消えたとき。このタブの書きかけ（入力・添付・共有記事・設定）は残す
function resetAgent(_keepOpen, keepDraft) {
  closeAgentEmojiPicker(false);
      agentEndTemporary();
  dropAgentRequest();
  if (agentSpeechPlayer) agentSpeechPlayer.stop();
  if (nativeInput) nativeInput.stopVoice();
  if (!keepDraft) { sharedLoading = false; agentShared = null; }
  persistSharedDocument();
  archiveCurrentHistory();
  agentHistory = []; agentBusy = false; agentClosed = false;
  safeRemove('magi_current_history');
  safeRemove('magi_current_title');
  agentLog.innerHTML = '';
  agentClarifyPlaceholder(false);
  announceAgent('');
  setAgentControlsEnabled(true);
  if (!keepDraft) {
    agentInput.value = '';
    if (nativeHistory && nativeHistory.active) attachments.forEach(function (a) { if (a.file) nativeHistory.releaseImage(a.file); });
    attachments = []; attachNotice = '';
  }
  fitAgentInput(); renderAttachTray();
  setAgentSuggestion('');
  if (!keepDraft || !accountEditing()) closeAgentPanels();
  agentSavedBase = null;
  setAgentTitle('', false);
  showSplashIfEmpty();
  updateAgentActionButtons();
}
function renderAgentError(env) {
  env = env || {};
  var div = document.createElement('div'); div.className = 'agent-err fade-in';
  var meta = [env.stage, env.code].filter(Boolean).join(' / ');
  var lines = [];
  if (meta) lines.push('<div class="agent-rid">' + esc(meta) + '</div>');
  if (env.request_id) lines.push('<div class="agent-rid">request_id: ' + esc(env.request_id) + '</div>');
  div.innerHTML = '⚠ ' + esc(env.message || tr('An error occurred', 'エラーが発生しました')) + lines.join('');
  agentLog.appendChild(div);
  announceAgent(env.message || tr('An error occurred', 'エラーが発生しました'));
  agentScroll();
}

// ---- SSE --------------------------------------------------------------------
// MAGI_PRESENTATION_CORE_BEGIN
var MAGI_IDS=["MELCHIOR-1","BALTHASAR-2","CASPER-3"],MAGI_TIME={slot:600,pulse:300,pause:600,catchup:2e3,flicker:[240,300,360],phase:60,tick:30,character:18},MAGI_COLORS={ground:"#000000",orange:"#c8662a",teal:"#5fa8a0",blue:"#4f7aaa",off:"#000000",approve:"#4f7aaa",reject:"#d96a70",approveCarried:"#8ba4be",rejectCarried:"#e5a0a4",gray:"#888888",hatch:"#b5b5b5",ink:"#000000"};
function magiBody(text,vote,ja){return text===""&&vote?ja?"（理由なし）":"(no reason given)":text}
function magiMotion(text){if(typeof text!="string"||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(text))return null;var s=text.trim().replace(/[\r\n\t]+/g," ");return s&&s.length<=120?s:null}
function magiClean(v){if(!v||typeof v!="object")return null;if(v.votable===!1){var reason=v.reason===void 0?"not_votable":v.reason;return v.motion===""&&["not_votable","failed"].indexOf(reason)>=0?{motion:"",votable:!1,reason}:null}var motion=magiMotion(v.motion),t=v.tally,count={approve:0,reject:0,none:0},votes={};if(!motion||!t||!Number.isInteger(v.rounds)||v.rounds<1||v.rounds>5||typeof v.reason_missing!="boolean"||!v.votes)return null;for(var i=0;i<3;i++){var k=MAGI_IDS[i],x=v.votes[k];if(!x||["voted","carried","unreadable","absent"].indexOf(x.state)<0)return null;if(x.state==="voted"||x.state==="carried"){if(["approve","reject"].indexOf(x.vote)<0||!Number.isInteger(x.round)||x.round<1||x.round>v.rounds||(x.state==="carried"?x.round>=v.rounds||["no_response","unreadable"].indexOf(x.issue)<0:x.issue!==void 0))return null}else if(x.vote!==null||x.round!==null||x.issue!==void 0)return null;votes[k]={vote:x.vote,round:x.round,state:x.state},x.issue&&(votes[k].issue=x.issue),count[x.vote||"none"]++}return!["approve","reject","none"].every(function(k2){return Number.isInteger(t[k2])&&t[k2]===count[k2]})||v.result!==(count.approve>=2?"approve":count.reject>=2?"reject":"hold")?null:{motion,result:v.result,tally:count,rounds:v.rounds,votes,reason_missing:v.reason_missing}}
function magiCleanItem(item){var out=Object.assign({},item);delete out.mode,delete out.magi;delete out.sources;if(item.role==="assistant"&&item.mode==="fact"){out.mode="fact";delete out.debate;var sources=cleanAgentSources(item.sources,item.content);if(sources)out.sources=sources;return out}if(item.role==="assistant"&&item.mode==="fast"){out.mode="fast";delete out.debate;return out}var m=item.mode==="magi"?magiClean(item.magi):null;return m&&(out.mode="magi",out.magi=m),out}
function magiMarkdown(m,debate){if(!m)return"";function escape(s){return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/[\\`*_{}\[\]()#+.!|~-]/g,"\\$&")}if(m.votable===!1)return"**Motion dismissed:** "+m.reason+`

`;var out="**Motion:** "+escape(m.motion)+`

**Resolution:** `+m.result+" ("+m.tally.approve+" approve / "+m.tally.reject+" reject / "+m.tally.none+` no vote)

`;return MAGI_IDS.forEach(function(k){var x=m.votes[k],d=debate&&debate[k];if(out+="- "+k+": "+(x.vote||"no vote")+" / "+x.state+(x.round?" / round "+x.round:"")+(x.issue?" / "+x.issue:"")+`
`,d){var vs=[1,2].filter(function(r){return d["round"+r]!==void 0}).map(function(r){return d["round"+r+"Vote"]}).concat((d.followups||[]).map(function(f){return f.vote}));out+="  Votes: "+vs.map(function(v){return["approve","reject"].indexOf(v)>=0?v:"no vote"}).join(" → ")+`
`}}),out+`
`}
function magiReceive(s,ev,d){function fail(){throw new Error("invalid_magi_sequence")}if(ev==="classification"||ev==="title"||ev==="error")return;if(!s.motion){if(ev==="motion"){(s.started||!s.classified||!s.candidate||!d||typeof d.votable!="boolean")&&fail(),(d.votable?!magiMotion(d.text):["not_votable","failed"].indexOf(d.reason)<0)&&fail(),s.motion=d,s.records={},s.requested={},MAGI_IDS.forEach(function(k){s.requested[k]=1});return}(s.candidate||ev==="verdict"||ev==="integrated_end")&&fail();return}if(ev==="motion"&&fail(),!s.motion.votable){(ev==="verdict"||ev==="integrated_end")&&fail();return}var pending=Object.keys(s.records).some(function(k){return s.records[k].vote_state==="pending"});function allFinal(){return MAGI_IDS.every(function(k){var v2=s.records[s.requested[k]+":"+k];return v2&&v2.vote_state==="final"})}if((ev==="pages"||s.verdict&&["persona","ask","judge","verdict"].indexOf(ev)>=0)&&fail(),ev==="persona"){(!d||MAGI_IDS.indexOf(d.codename)<0||!Number.isInteger(d.round)||d.round<1||d.round>5||typeof d.text!="string"||["pending","final"].indexOf(d.vote_state)<0||[null,"approve","reject"].indexOf(d.vote)<0||d.vote_state==="pending"&&d.vote!==null||d.absent===!0&&(d.vote!==null||d.vote_state!=="final"))&&fail();var key=d.round+":"+d.codename,old=s.records[key];if(old){if((old.text!==d.text||!!old.absent!=!!d.absent)&&fail(),old.vote_state===d.vote_state&&old.vote===d.vote)return;(old.vote_state!=="pending"||d.vote_state!=="final")&&fail()}else d.round===2?(s.round2||((pending||!allFinal())&&fail(),s.round2=!0,MAGI_IDS.forEach(function(k){s.records["1:"+k].absent||(s.requested[k]=2)})),s.requested[d.codename]!==2&&fail()):s.requested[d.codename]!==d.round&&fail();s.records[key]=Object.assign({},d);return}if(ev==="ask"){(pending||!allFinal()||!d||d.round!==Math.max.apply(null,Object.values(s.requested))+1||d.round<3||d.round>5||!Array.isArray(d.questions)||!d.questions.length)&&fail();var seen={};d.questions.forEach(function(q){(!q||MAGI_IDS.indexOf(q.codename)<0||seen[q.codename]||typeof q.text!="string"||!q.text.trim()||d.round<=s.requested[q.codename])&&fail(),seen[q.codename]=!0,s.requested[q.codename]=d.round});return}if(ev==="judge"){(pending||!allFinal()||!d||d.round<2||d.round!==Math.max.apply(null,Object.values(s.requested)))&&fail();return}if(ev==="verdict"){(pending||!allFinal()||!d||d.rounds!==Math.max.apply(null,Object.values(s.requested)))&&fail();var v=magiClean(Object.assign({},d,{motion:s.motion.text,reason_missing:!1}));v||fail(),s.verdict=v;return}if(ev==="integrated"){(!s.verdict||s.integratedEnd||!d||typeof d.delta!="string")&&fail(),s.reason=(s.reason||"")+d.delta;return}if(ev==="integrated_end"){(!s.verdict||s.integratedEnd||!(s.reason||"").trim())&&fail(),s.integratedEnd=!0;return}if(ev==="suggest"||ev==="done"){s.integratedEnd||fail();return}}
function magiNode(d,old){return d.absent?old&&old.vote?{state:"carried",vote:old.vote,round:old.round,issue:"no_response"}:{state:"absent",vote:null,round:null}:d.vote_state==="pending"?{state:"debating",vote:old&&old.vote||null,round:old&&old.round||null,pending:!0}:d.round===1&&d.vote?{state:"debating",vote:d.vote,round:d.round}:d.vote?{state:"voted",vote:d.vote,round:d.round}:old&&old.vote?{state:"carried",vote:old.vote,round:old.round,issue:"unreadable"}:{state:"unreadable",vote:null,round:null}}
function magiStep(previous,input,now,visible,reduced){var s=previous?JSON.parse(JSON.stringify(previous)):{nodes:{},latest:{},queue:[],nextSlot:0,round:1,finalAt:null,verdictAt:null,result:null,serial:0,awaiting:!1,resumeAfter:0},instant=!visible||reduced,wasInstant=s.instant;if(s.instant=instant,input&&input.event==="applied"&&s.awaiting&&(s.finalAt=now,s.awaiting=!1),input&&input.event==="persona"){var d=input.data,k=d.codename,key=d.round+":"+k,stamp=JSON.stringify([d.text,d.vote,d.vote_state,!!d.absent]);if(s.seen=s.seen||{},s.seen[key]===stamp)input=null;else{s.seen[key]=stamp,s.round=Math.max(s.round,d.round),s.latest[k]=magiNode(d,s.latest[k]);var q=s.queue.filter(function(x){return x.key===key})[0];q?q.node=s.latest[k]:s.queue.push({key,id:k,node:s.latest[k],at:now})}}if(input&&input.event==="ask"&&(s.round=input.data.round,input.data.questions.forEach(function(q2){var k2=q2.codename,old=s.latest[k2]||{};s.latest[k2]={state:"debating",vote:old.vote||null,round:old.round||null},s.queue.push({key:s.round+":"+k2,id:k2,node:s.latest[k2],at:now})})),input&&input.event==="motion"&&(MAGI_IDS.forEach(function(k2){s.latest[k2]=s.nodes[k2]={state:"debating",vote:null,round:null}}),s.motionStart=now,s.motionLength=input.data.text.length,s.resumeAfter=now+MAGI_TIME.slot),input&&input.event==="verdict"&&(s.result=input.data,s.round=input.data.rounds,s.queue=[],MAGI_IDS.forEach(function(k2){s.latest[k2]=input.data.votes[k2],s.queue.push({key:"final:"+k2,id:k2,node:s.latest[k2],at:now})})),input&&input.event==="finish"&&(s.fast=!0),instant||s.fast)s.nodes=JSON.parse(JSON.stringify(s.latest)),s.queue=[],s.result&&(s.finalAt=now,s.verdictAt=now-MAGI_TIME.pulse),s.awaiting=!1;else{if(wasInstant&&(s.resumeAfter=now+MAGI_TIME.slot,s.nextSlot=Math.max(s.nextSlot,now+MAGI_TIME.slot)),s.queue.length&&now-s.queue[0].at>MAGI_TIME.catchup){var latest={};s.queue.forEach(function(q2){latest[q2.id]=q2}),s.queue=Object.keys(latest).map(function(k2){return latest[k2]})}if(s.queue.length&&now>=s.nextSlot){var q=s.queue.shift();s.nodes[q.id]=q.node,s.serial++,s.emphasis=q.id,s.emphasisAt=now,s.nextSlot=now+MAGI_TIME.slot,s.result&&!s.queue.length&&s.finalAt===null&&(s.awaiting=!0)}s.result&&s.finalAt!==null&&s.verdictAt===null&&now>=s.finalAt+MAGI_TIME.pause&&(s.verdictAt=now,s.emphasis="verdict",s.emphasisAt=now)}var frame={nodes:{},result:s.verdictAt!==null?s.result:null,round:s.round,explanation:s.verdictAt!==null&&(instant||s.fast||now>=s.verdictAt+MAGI_TIME.pulse),ack:s.awaiting,emphasis:null,motionChars:instant||s.fast||s.result?s.motionLength:Math.min(s.motionLength||0,Math.floor((now-(s.motionStart||0))/MAGI_TIME.character)+1)};!instant&&!s.fast&&s.emphasisAt!==void 0&&now-s.emphasisAt<MAGI_TIME.pulse&&(frame.emphasis=s.emphasis);var blinking=!instant&&!s.fast&&!s.result&&!s.queue.length&&!frame.emphasis&&now>=s.resumeAfter,t=now-(s.motionStart||0);MAGI_IDS.forEach(function(k2,i){var n=s.nodes[k2]||{state:"debating",vote:null,round:null},color=n.vote?MAGI_COLORS[n.vote+(n.state==="carried"?"Carried":"")]:n.state==="debating"?MAGI_COLORS.blue:MAGI_COLORS.gray;(n.state==="debating"||n.vote)&&blinking&&(t+i*MAGI_TIME.phase)%MAGI_TIME.flicker[i]<MAGI_TIME.flicker[i]/2&&(color=MAGI_COLORS.off),frame.nodes[k2]=Object.assign({},n,{color,ink:color===MAGI_COLORS.off?MAGI_COLORS.orange:MAGI_COLORS.ink})}),blinking&&t%MAGI_TIME.slot<MAGI_TIME.pulse&&(frame.emphasis="verdict");var next=instant||s.fast?null:Math.floor(now/MAGI_TIME.tick+1)*MAGI_TIME.tick;return s.queue.length&&(next=Math.min(next===null?1/0:next,Math.max(now+1,s.nextSlot))),s.result&&!s.queue.length&&s.finalAt!==null&&s.verdictAt===null&&(next=Math.min(next===null?1/0:next,s.finalAt+MAGI_TIME.pause)),frame.explanation?next=null:frame.motionChars<s.motionLength&&!instant&&!s.fast&&(next=Math.min(next,now+MAGI_TIME.character)),{state:s,frame,next}}
// MAGI_PRESENTATION_CORE_END

// MAGI_VIEW_BEGIN

// 入力欄とフェードを除く範囲。CSSのscroll-padding-bottomを表示境界の正本にする。
function magiLogViewport(log) {
  var rect = log.getBoundingClientRect();
  var inset = typeof getComputedStyle === "function" ? parseFloat(getComputedStyle(log).scrollPaddingBottom) || 0 : 0;
  return { top: rect.top, bottom: Math.max(rect.top, rect.bottom - inset) };
}

// 自動移動は即時に確定する。描画時の丸めで1pxずれた通知は手動の読み戻しに数えない。
// 人格の更新後は検討内容の末尾と回答を追い、手動の読み戻しで停止、下矢印で再開する。
function createMagiView(turn,options){options=Object.assign({},options,{id:String(options.id||"panel").replace(/[^a-z0-9_-]/gi,"")||"panel"});var ja=!!options.ja,alive=options.alive||function(){return!0},status=options.announce||function(){},log=options.log,box=document.createElement("section");box.className="magi-panel";var shapes=["M43 258H190L290 342V439H43Z","M226 50H440V250L374 303H291L226 250Z","M475 258H623V439H375V342Z"],centers=[[167,367],[333,222],[499,367]],order=["CASPER-3","BALTHASAR-2","MELCHIOR-1"],svg='<svg viewBox="0 0 700 470" role="img" xmlns="http://www.w3.org/2000/svg"><title></title><defs><pattern id="magi-hatch-'+options.id+'" width="12" height="12" patternUnits="userSpaceOnUse"><rect width="12" height="12" fill="var(--magi-gray)"/><path d="M-3 3L3-3M0 12L12 0M9 15L15 9" stroke="var(--magi-hatch)" stroke-width="4"/></pattern></defs><path class="magi-rule" d="M24 50H224V59H24ZM24 54.5H224M24 124H224V133H24ZM24 128.5H224M443 50H643V59H443ZM443 54.5H643M443 124H643V133H443ZM443 128.5H643"/><g class="magi-mincho"><text x="40" y="112" font-size="62" textLength="174" lengthAdjust="spacingAndGlyphs">提訴</text><text x="456" y="112" font-size="62" textLength="174" lengthAdjust="spacingAndGlyphs">決議</text></g><g class="magi-meta"><text x="40" y="163" font-size="30" textLength="146" lengthAdjust="spacingAndGlyphs">CODE : '+("000"+Math.floor(Math.random()*1e3)).slice(-3)+'</text><text x="68" y="187">FILE:MAGI_SYS</text><text x="68" y="203">EXTENTION:6008</text><text x="68" y="219">EX_MODE:OFF</text><text x="68" y="235">PRIORITY:AAA</text></g><path class="magi-link" d="M263 280L238 302M404 280L427 302M290 370H375"/><text class="magi-mincho" x="333" y="336" text-anchor="middle" font-size="34">MAGI</text>';order.forEach(function(k,i){var c=centers[i];svg+='<g data-magi-node="'+k+'"><path class="magi-node" d="'+shapes[i]+'"/><g text-anchor="middle"><text class="magi-code" textLength="'+[174,201,218][i]+'" lengthAdjust="spacingAndGlyphs" x="'+c[0]+'" y="'+c[1]+'">'+k.replace("-","·")+"</text></g></g>"}),svg+='<g data-magi-verdict=""><rect x="496" y="182" width="125" height="54"/><rect x="500" y="186" width="117" height="46"/><text class="magi-mincho" x="558.5" y="223" font-size="36" text-anchor="middle"></text></g></svg>',box.innerHTML=svg,Object.keys(MAGI_COLORS).forEach(function(k){box.style.setProperty("--magi-"+k,MAGI_COLORS[k])});var motionBox=document.createElement("div");motionBox.className="magi-motion";var motionText=document.createElement("span");motionBox.appendChild(motionText);var full=document.createElement("button");full.type="button",full.textContent=ja?"全文":"Full text",full.setAttribute("aria-expanded","false"),motionBox.appendChild(full),full.addEventListener("click",function(){var on=full.getAttribute("aria-expanded")!=="true";full.setAttribute("aria-expanded",String(on)),motionBox.classList.toggle("expanded",on)});var roundEl=document.createElement("span");roundEl.className="magi-round",motionBox.appendChild(roundEl);var cards=turn.querySelector(".agent-personas"),reply=turn.querySelector(".agent-reply"),anchor=cards||reply;turn.insertBefore(box,anchor),turn.insertBefore(motionBox,anchor);var state=null,timer=null,motion="",latestFrame=null,announced=!1,closed=!1,waiters=[],tracking=!0,followingPanel=!0,lastScroll=log?log.scrollTop:0,jump=log&&log.parentElement&&log.parentElement.querySelector("#agent-scroll-bottom"),media=window.matchMedia("(prefers-reduced-motion: reduce)");function now(){return performance.now()}function move(delta){log.scrollTo({top:log.scrollTop+delta,behavior:"instant"});lastScroll=log.scrollTop}function scroll(){followingPanel=!1;if(!(!log||!tracking||document.hidden)){var r=reply.getBoundingClientRect(),v=magiLogViewport(log);r.bottom>v.bottom&&move(Math.min(r.bottom-v.bottom,Math.max(0,r.top-v.top)))}}function pin(){if(log&&tracking&&!document.hidden)move(box.getBoundingClientRect().top-log.getBoundingClientRect().top)}function onScroll(){if(Math.abs(log.scrollTop-lastScroll)<=1)return;tracking=log.scrollHeight-log.scrollTop-log.clientHeight<24;lastScroll=log.scrollTop}function resume(){tracking=!0;followingPanel=!1;log&&!document.hidden&&move(log.scrollHeight-log.clientHeight-log.scrollTop)}function resize(){var viewport=window.visualViewport?window.visualViewport.height:window.innerHeight,bounds=log&&magiLogViewport(log);box.style.maxHeight="min(60vh,"+Math.max(0,Math.min(viewport,bounds?bounds.bottom-bounds.top:viewport)*.6)+"px)",state&&!latestFrame.explanation&&(followingPanel?pin():scroll())}function note(n){return n.issue==="no_response"?ja?"応答なし":"No response":n.issue==="unreadable"?ja?"票を判定できない":"Unreadable vote":""}function label(n){return n.state==="debating"?n.pending?ja?"票を確認中":"Checking vote":n.vote?(n.round===1?ja?"初回: ":"Initial: ":ja?"第"+n.round+"回の票: ":"Round "+n.round+": ")+magiWord(n.vote,ja):ja?"審議中":"Deliberating":n.state==="absent"?"NO RESPONSE":n.state==="unreadable"?ja?"票を判定できない":"Unreadable vote":magiWord(n.vote,ja)+(n.state==="carried"?ja?"（第"+n.round+"回の票）":" (round "+n.round+")":"")}function render(frame){latestFrame=frame,motionText.textContent=motion.slice(0,full.getAttribute("aria-expanded")==="true"?motion.length:frame.motionChars),MAGI_IDS.forEach(function(k){var el=box.querySelector('[data-magi-node="'+k+'"]'),n=frame.nodes[k];el.querySelector(".magi-node").style.fill=n.state==="unreadable"?"url(#magi-hatch-"+options.id+")":n.color,el.style.color=n.ink,el.querySelector(".magi-node").style.strokeWidth=frame.emphasis===k?"4":"1.2"});var v=frame.result,r=v?v.result:null,ver=box.querySelector("[data-magi-verdict]"),fill=r==="hold"?MAGI_COLORS.orange:r?MAGI_COLORS[r]:MAGI_COLORS.ground;ver.style.color=r?MAGI_COLORS.ink:MAGI_COLORS.orange,ver.querySelectorAll("rect").forEach(function(el){el.style.fill=fill,el.style.strokeWidth=frame.emphasis==="verdict"?"3":"1.2"});var word=r==="approve"?"承認":r==="reject"?"否決":r==="hold"?"保留":"審議中";ver.querySelector(".magi-mincho").textContent=word;var desc=motion+" / "+(r?magiWord(r,ja):ja?word:"Deliberating")+" / "+MAGI_IDS.map(function(k){var n=frame.nodes[k],issue=note(n);return k+": "+label(n)+(issue&&n.state==="carried"?", "+issue:"")}).join(", ");box.querySelector("svg").setAttribute("aria-label",desc),box.querySelector("title").textContent=desc,roundEl.textContent=frame.round>=3?ja?"第"+frame.round+"回審議 "+frame.round+"/5":"Round "+frame.round+"/5":"",v&&!announced&&(announced=!0,status((ja?"MAGI の":"MAGI ")+magiSummary(v,ja))),frame.explanation&&options.explain&&(options.explain(),scroll())}function settle(){latestFrame&&latestFrame.explanation&&waiters.splice(0).forEach(function(resolve){resolve()})}function advance(input){if(closed||!alive()){dispose();return}clearTimeout(timer);var t=now(),out=magiStep(state,input,t,!document.hidden,media.matches);state=out.state,render(out.frame),out.frame.ack&&(out=magiStep(state,{event:"applied"},now(),!document.hidden,media.matches),state=out.state,render(out.frame)),settle(),out.next!==null&&(timer=setTimeout(function(){advance(null)},Math.max(1,out.next-now())))}function dispose(){closed||(closed=!0,clearTimeout(timer),document.removeEventListener("visibilitychange",changed),media.removeEventListener("change",changed),window.removeEventListener("resize",resize),window.visualViewport&&window.visualViewport.removeEventListener("resize",resize),log&&log.removeEventListener("scroll",onScroll),jump&&jump.removeEventListener("click",resume),waiters.splice(0).forEach(function(resolve){resolve()}))}function changed(){advance(null)}return document.addEventListener("visibilitychange",changed),media.addEventListener("change",changed),window.addEventListener("resize",resize),window.visualViewport&&window.visualViewport.addEventListener("resize",resize),log&&log.addEventListener("scroll",onScroll,{passive:!0}),jump&&jump.addEventListener("click",resume),resize(),{push:function(ev,d){ev==="motion"&&(motion=d.text,motionText.textContent=motion),advance({event:ev,data:d}),(ev==="persona"||ev==="ask")&&scroll()},wait:function(){return latestFrame&&latestFrame.explanation?Promise.resolve():new Promise(function(resolve){waiters.push(resolve)})},finish:function(){advance({event:"finish"})},dispose,ready:function(){return!!(latestFrame&&latestFrame.explanation)},explanationChanged:scroll,start:pin}}
function magiDismiss(turn,reason,ja){var row=document.createElement("div");row.className="magi-dismiss",row.textContent=reason==="failed"?ja?"議題を整えられませんでした — 通常の回答に切り替えます":"Could not prepare the motion — answering normally":ja?"提訴却下 — 通常の回答に切り替えます":"Motion dismissed — answering normally",turn.insertBefore(row,turn.firstChild)}
function magiBadge(turn,d,ja){var card=turn.querySelector('.persona-card[data-codename="'+d.codename+'"]'),slot=card&&card.querySelector('.persona-round[data-round="'+d.round+'"]');if(!slot)return;var prev="",round=0;card.querySelectorAll(".persona-round").forEach(function(x){var r=+x.dataset.round;if(r<d.round&&r>round&&x.dataset.magiVote){prev=x.dataset.magiVote;round=r}});slot.dataset.magiVote=d.vote_state==="final"?d.vote||"":"";var b=slot.querySelector(".magi-vote-badge");b||(b=document.createElement("span"),b.className="magi-vote-badge",slot.appendChild(b));b.textContent=d.vote_state==="pending"?"…":d.vote?(prev&&prev!==d.vote?magiWord(prev,ja)+"→":"")+magiWord(d.vote,ja):d.absent?"NO RESPONSE":ja?"票なし":"NO VOTE"}
function magiWord(v,ja){return(ja?{approve:"承認",reject:"否決",hold:"保留"}:{approve:"APPROVED",reject:"REJECTED",hold:"HOLD"})[v]}
function magiSummary(m,ja){var t=m.tally,w=magiWord(m.result,ja);return(ja?"決議: ":"Resolution: ")+w+(ja?"（賛成"+t.approve+"・反対"+t.reject+"・票なし"+t.none+"）":" ("+t.approve+" approve / "+t.reject+" reject / "+t.none+" no vote)")}
function magiMissing(turn,ja){turn.querySelector(".agent-reply-body").textContent=ja?"決議の説明を取得できませんでした":"Could not retrieve the resolution explanation",turn.querySelector(".agent-reply .reaction-bar")?.remove()}
function magiReplay(turn,item,options){var m=magiClean(item.magi);if(m){if(m.votable===!1){magiDismiss(turn,m.reason,options.ja);return}var v=createMagiView(turn,options);if(v.push("motion",{text:m.motion}),v.push("verdict",m),v.finish(),v.dispose(),MAGI_IDS.forEach(function(k){var d=item.debate&&item.debate[k];d&&([1,2].forEach(function(r){d["round"+r]!==void 0&&magiBadge(turn,{codename:k,round:r,vote:d["round"+r+"Vote"],vote_state:"final",absent:d["round"+r]==="[NO RESPONSE]"},options.ja)}),(d.followups||[]).forEach(function(f){magiBadge(turn,{codename:k,round:f.round,vote:f.vote,vote_state:"final",absent:f.text==="[NO RESPONSE]"},options.ja)}))}),m.reason_missing)magiMissing(turn,options.ja)}}
// MAGI_VIEW_END

var agentSendSequence = 0;

async function parseSSE(body, handlers, onChunk) {
      const reader = body.getReader(), dec = new TextDecoder();
      let buf = '', skipLF = false, receivedEnd = false, playback = null, playbackError = null;
      let timer = null, wake = null, privacySeen = false, errorSeen = false;
      const queue = [], settings = magiStreamSettings();
      const alive = () => !handlers.alive || handlers.alive();
      const classificationState = { started: false, classified: false, language: handlers.replyLanguage || null, panel: handlers.magiPanel === true };
      const dispatch = item => { if (alive() && handlers[item.ev]) handlers[item.ev](item.data); };
      // 停止・期限・切断は受信済みの列を先に反映する。会話切り替えだけは古い列を捨てる。
      const flush = () => {
        clearTimeout(timer); timer = null;
        try { while (queue.length) dispatch(queue.shift()); }
        finally {
          queue.length = 0;
          if (wake) { const resolve = wake; wake = null; resolve(); }
        }
      };
      const abort = () => {
        try { flush(); } catch (err) { playbackError = err; }
        reader.cancel().catch(() => {});
      };
      const check = () => {
        if (playbackError) throw playbackError;
        if (!alive()) throw new Error('stale_stream');
        if (!receivedEnd) handlers.signal?.throwIfAborted();
      };
      const pump = () => {
        if (playback || !queue.length) return;
        playback = (async () => {
          while (queue.length) {
            check();
            const item = queue[0];
            if (item.wait) await new Promise(resolve => { wake = resolve; timer = setTimeout(resolve, item.wait); });
            timer = null; wake = null;
            check();
            // 待つ間の停止で flush されたものを二重に渡さない。
            if (queue[0] === item) { queue.shift(); dispatch(item); }
          }
        })().catch(err => { playbackError = err; reader.cancel().catch(() => {}); })
          .finally(() => { playback = null; if (queue.length && !playbackError) pump(); });
      };
      const block = text => {
        check();
        let ev = 'message', data = '';
        text.split('\n').forEach(line => {
          if (line.startsWith('event:')) ev = line.slice(6).trim();
          else if (line.startsWith('data:')) data += line.slice(5).replace(/^ /, '') + '\n';
        });
        if (!data || ['session','classification','title','memory','error','motion','persona','ask','judge','verdict','integrated','integrated_end','closed','clarify','sources','pages','suggest','prompt_reaction','decision_point','speech','done'].indexOf(ev) < 0) return false;
        const parsed = JSON.parse(data.replace(/\n$/, ''));
        if (ev === 'session') {
          if (handlers.privacy && (privacySeen || parsed.conversation_mode !== handlers.privacy.conversation_mode || parsed.personalization_applied !== handlers.privacy.personalization_applied)) throw new Error('privacy_contract_mismatch');
          privacySeen = true; return false;
        }
        if (handlers.privacy && !privacySeen && ev !== 'error') throw new Error('privacy_contract_missing');
        if (ev === 'error') errorSeen = true;

        // 契約の検査は受信時に行い、表示の遅延で終端や決議の検査を遅らせない。
        receiveClassification(classificationState, ev, parsed);
        const terminal = ev === 'done' || ev === 'error';
        if (terminal) { receivedEnd = true; if (handlers.streamWatch) handlers.streamWatch.end(); }
        if (!handlers.streamWatch?.isBuffered() || ev === 'classification' || ev === 'title') dispatch({ ev, data: parsed });
        else if (ev === 'integrated' && typeof parsed.delta === 'string') {
          const chars = Array.from(parsed.delta);
          for (let i = 0; i < chars.length; i += settings.text_chars) {
            queue.push({ ev, data: { ...parsed, delta: chars.slice(i, i + settings.text_chars).join('') }, wait: settings.text_ms });
          }
        } else queue.push({ ev, data: parsed, wait: ['motion','persona','ask','judge','verdict'].includes(ev) ? settings.event_ms : 0 });
        return terminal;
      };
      handlers.signal?.addEventListener('abort', abort, { once: true });
      try {
        check();
        while (true) {
          const { done, value } = await reader.read();
          check();
          if (done) break;
          if (onChunk) onChunk();
          if (handlers.streamWatch) handlers.streamWatch.chunk();
          check();
          let chunk = dec.decode(value, { stream: true });
          if (!chunk) continue;
          if (skipLF && chunk[0] === '\n') chunk = chunk.slice(1);
          skipLF = chunk.endsWith('\r');
          buf += chunk.replace(/\r\n?/g, '\n');
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const text = buf.slice(0, i); buf = buf.slice(i + 2);
            if (block(text)) break;
          }
          // 塊の再生を20秒以内に収める。読み取りは再生と並行して進める。
          const duration = queue.reduce((sum, item) => sum + item.wait, 0);
          if (duration > settings.batch_ms) queue.forEach(item => { item.wait *= settings.batch_ms / duration; });
          pump();
          if (receivedEnd) break;
        }
        if (handlers.privacy && !privacySeen && !errorSeen) throw new Error('privacy_contract_missing');
        if (!receivedEnd) flush(); // EOF でも受信済みの決議は残す（done の欠落は呼び出し側が扱う）。
        while (playback) await playback;
        check();
      } catch (err) {
        flush();
        throw err;
      } finally {
        handlers.signal?.removeEventListener('abort', abort);
        clearTimeout(timer);
        await reader.cancel().catch(() => {}); reader.releaseLock();
      }
    }

    // 3画面で同じ値を使う。トップページのインスクリプション版のため外部資産へ分離しない。
    function magiStreamSettings() {
      return { deadline_ms: 300000, gap_ms: 15000, event_ms: 700, text_chars: 12, text_ms: 30, batch_ms: 20000 };
    }
    function createMagiStreamWatch(ctrl, startedAt, options) {
      const settings = magiStreamSettings();
      let buffered = false, ended = false, lastChunk = startedAt, gapTimer = null;
      const deadlineTimer = setTimeout(() => { options.timeout(); ctrl.abort(); }, Math.max(0, settings.deadline_ms - (Date.now() - startedAt)));
      const show = value => { if (options.alive()) options.notice(value); };
      const gap = () => {
        clearTimeout(gapTimer);
        gapTimer = setTimeout(() => { buffered = true; show(true); }, settings.gap_ms);
      };
      const finish = () => { clearTimeout(deadlineTimer); clearTimeout(gapTimer); show(false); };
      gap();
      return {
        chunk() {
          if (Date.now() - lastChunk >= settings.gap_ms) buffered = true;
          lastChunk = Date.now(); show(false); if (!ended) gap();
        },
        end() { ended = true; finish(); if (buffered && options.alive()) options.replaying(); },
        finish,
        isBuffered() { return buffered; },
      };
    }
    function magiStreamNotice(target, visible, ja) {
      let note = target.querySelector('.magi-stream-note');
      if (!visible) { if (note) note.remove(); return; }
      if (!note) {
        note = document.createElement('div'); note.className = 'magi-stream-note';
        note.style.cssText = 'font-size:12px;line-height:1.6;opacity:.75;margin-top:8px';
        note.setAttribute('role', 'status'); target.appendChild(note);
      }
      note.textContent = ja ? 'この環境では途中経過がまとめて届くようです。最後まで待って表示します（最大5分）'
        : 'Progress seems to arrive all at once on this network. Waiting for the full reply (up to 5 minutes).';
    }

// ---- 画像添付（マルチモーダル入力）------------------------------------------
// 画像は data URL のまま Worker → 各人格の API（OpenAI・DeepSeek・Anthropic）へ送る。送信用（長辺1024）と保存用
// サムネ（長辺320）を分けて作り、localStorage には軽いサムネだけを残す。
var ATTACH_MAX = 4;
var ATTACH_SEND_DIM = 1024;
var ATTACH_THUMB_DIM = 320;
// 添付の PDF を読む pdf.js は出荷物に同梱する（magi-app/scripts/vendor-pdfjs.cjs）。Web 版も同じ相対パスで読む
var AGENT_PDFJS_BASE = 'vendor/pdfjs/';
// 受け入れは MIME で絞らず「ブラウザがデコードできる画像か」で判断する。
// どの形式でも送信前に JPEG へ再エンコードするので、iOS の HEIC も WebView が
// 読めればそのまま通る（読めなければ addAttachments の catch で弾かれる）。
var attachTray = document.getElementById('agent-attach-tray');
var attachBtn = document.getElementById('agent-attach');
var attachFile = document.getElementById('agent-file');
var attachments = []; // 画像 { url, thumb, file }、ファイル { kind: 'attachment', name, text, truncated }
var attachNotice = '';

// content（文字列 or パート配列）からテキスト / 画像を取り出す
function contentText(c) {
  if (typeof c === 'string') return c;
  return c.filter(function (p) { return p.type === 'text'; }).map(function (p) { return p.text; }).join('\n');
}
function contentImages(c) {
  return typeof c === 'string' ? [] : c.filter(function (p) { return p.type === 'image_url'; });
}
function downscaleImage(img, max, quality) {
  // img は画像のほか、PDF のページを描いた canvas も受ける
  var iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
  var scale = Math.min(1, max / Math.max(iw, ih));
  var w = Math.max(1, Math.round(iw * scale));
  var h = Math.max(1, Math.round(ih * scale));
  var cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  var cx = cv.getContext('2d');
  cx.fillStyle = '#ffffff'; cx.fillRect(0, 0, w, h);
  cx.drawImage(img, 0, 0, w, h);
  return cv.toDataURL('image/jpeg', quality);
}
function loadImageFile(file) {
  return new Promise(function (resolve, reject) {
    var fr = new FileReader();
    fr.onerror = function () { reject(new Error('read failed')); };
    fr.onload = function () {
      var img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = function () { reject(new Error('decode failed')); };
      img.src = fr.result;
    };
    fr.readAsDataURL(file);
  });
}
function renderAttachTray() {
  updateSendState();
  if (!attachments.length && !attachNotice) { attachTray.classList.add('hidden'); attachTray.innerHTML = ''; return; }
  attachTray.classList.remove('hidden');
  attachTray.innerHTML = attachments.map(function (a, i) {
    return '<span class="attach-chip">' + (a.kind === 'attachment' ? agentAttachDocHTML(a) : '<img src="' + esc(a.thumb) + '" alt="">')
      + '<button type="button" class="attach-x" data-i="' + i + '" aria-label="Remove attachment"><span aria-hidden="true">×</span></button></span>';
  }).join('') + (attachNotice ? '<span class="attach-note">' + esc(attachNotice) + '</span>' : '');
}
function noticeAttach(msg) {
  attachNotice = msg; renderAttachTray();
  setTimeout(function () { attachNotice = ''; renderAttachTray(); }, 2500);
}
async function addAttachments(files) {
  if (agentPrivacyState.switching || agentPrivacyState.preparing) return;
  agentPrivacyState.attachmentJobs++; syncAgentPrivacyUI();
  try { return await addAgentAttachments(files); }
  finally { agentPrivacyState.attachmentJobs--; syncAgentPrivacyUI(); }
}
async function addAgentAttachments(files) {
  if (agentClosed) return;
  var generation = agentGen;
  var list = Array.prototype.slice.call(files || []);
  var stale = function () { return generation !== agentGen; };
  // 画像は縮小して、テキスト・コード・PDF は文字を取り出して添付する（AGENT_ATTACH）。ほかの形式は黙って捨てずに知らせる
  for (var i = 0; i < list.length; i++) {
    var kind = agentAttachKind(list[i]);
    if (kind !== 'image') {
      var notice = await agentAttachFile(attachments, list[i], kind, stale);
      if (stale()) return;
      renderAttachTray(); if (notice) noticeAttach(notice);
      continue;
    }
    if (agentAttachCount(attachments, 'image') >= ATTACH_MAX) { noticeAttach(tr('Up to ' + ATTACH_MAX + ' images', '画像は' + ATTACH_MAX + '枚までです')); continue; }
    try {
      var img = await loadImageFile(list[i]);
      if (generation !== agentGen) return;
      var original = !agentTemporary() && nativeHistory && nativeHistory.active ? await nativeHistory.storeImage(list[i]) : null;
      if (generation !== agentGen) { if (original) nativeHistory.releaseImage(original); return; }
      // 別の選択・貼り付けがawait中に完了していても4枚を超えない。
      if (agentAttachCount(attachments, 'image') >= ATTACH_MAX) {
        if (original && !attachments.some(function (a) { return a.file === original; })) nativeHistory.releaseImage(original);
        noticeAttach(tr('Up to ' + ATTACH_MAX + ' images', '画像は' + ATTACH_MAX + '枚までです')); continue;
      }
      if (original) nativeHistory.retainImage(original);
      attachments.push({ url: downscaleImage(img, ATTACH_SEND_DIM, 0.82), thumb: downscaleImage(img, ATTACH_THUMB_DIM, 0.7), file: original });
      renderAttachTray();
    } catch (_) { noticeAttach(tr('Could not read that image', 'その画像を読み込めませんでした')); }
  }
}
// ユーザー発言の吹き出し中身（サムネ＋本文）
function userContentHTML(content) {
  if (typeof content === 'string') return esc(content);
  var imgs = contentImages(content).map(function (p) {
    return '<img src="' + esc(p.image_url.url) + '"' + (nativeAndroid && p.file ? ' data-original="' + esc(p.file) + '" role="button" tabindex="0" aria-label="Open original image"' : '') + ' alt="Attached image" loading="lazy">';
  }).join('');
  return (imgs ? '<span class="agent-imgs">' + imgs + '</span>' : '') + agentAttachChipsHTML(content) + esc(contentText(content));
}

// CAMERA_BEGIN
// capture属性をファイル選択として扱うブラウザでも、Webの撮影は同じ画面で行う。
// トップページは外部資産を読めないので、PWAにもこの処理を内包する。
// タッチ端末はページ内で開けなくてもカメラアプリへ逃がせるので常に出す。PCはカメラが見つかったときだけ出す。
var agentCameraSeen = null;
function agentCameraAvailable() {
  if (matchMedia('(pointer: coarse)').matches) return true;
  if (!(window.isSecureContext && navigator.mediaDevices && navigator.mediaDevices.getUserMedia)) return false;
  refreshAgentCameraSeen();
  return agentCameraSeen !== false;
}
// 許可の前でも機器の種類は数えられる。見つからなければ、開いているメニューからもカメラを外す。
function refreshAgentCameraSeen() {
  if (!navigator.mediaDevices.enumerateDevices) return;
  navigator.mediaDevices.enumerateDevices().then(function (devices) {
    agentCameraSeen = devices.some(function (device) { return device.kind === 'videoinput'; });
    var item = document.querySelector('#agent-attach-menu [data-source="camera"]');
    if (!item || agentCameraSeen) return;
    var focused = document.activeElement === item; item.hidden = true;
    var next = focused && item.parentElement.querySelector('[data-source]:not([hidden])'); if (next) next.focus();
  }, function () {});
}
// 撮った1枚を、映像の位置から入力欄の上のサムネイルへ縮めて移す。動きを控える設定では移さない。
function flyToTray(frozen, from) {
  var chips = attachTray.querySelectorAll('.attach-chip'), chip = chips[chips.length - 1];
  var to = chip && chip.getBoundingClientRect();
  if (!to || !to.width || !from.width || !frozen.animate || agentReducedMotion()) { frozen.width = frozen.height = 0; frozen.remove(); return; }
  frozen.className = 'agent-camera-fly'; frozen.setAttribute('aria-hidden', 'true');
  frozen.style.cssText = 'left:' + from.left + 'px;top:' + from.top + 'px;width:' + from.width + 'px;height:' + from.height + 'px';
  document.body.appendChild(frozen);
  var motion = frozen.animate([
    { left: from.left + 'px', top: from.top + 'px', width: from.width + 'px', height: from.height + 'px', borderRadius: '0px', opacity: 1 },
    { left: to.left + 'px', top: to.top + 'px', width: to.width + 'px', height: to.height + 'px', borderRadius: '6px', opacity: 0.4 }
  ], { duration: 320, easing: 'cubic-bezier(0.2, 0.7, 0.3, 1)', fill: 'forwards' });
  motion.onfinish = motion.oncancel = function () { frozen.width = frozen.height = 0; frozen.remove(); };
}
function showAgentCamera() {
  if (agentTemporary() || agentClosed || attachBtn.disabled) return;
  if (agentAttachCount(attachments, 'image') >= ATTACH_MAX) { noticeAttach(tr('Up to ' + ATTACH_MAX + ' images', '画像は最大' + ATTACH_MAX + '枚までです')); return; }
  // 映像を主役にし、操作はカメラアプリと同じ形で見せる。文言はaria-labelと読み上げ用の状態に置き、画面に文を出すのはエラーのときだけ。
  var icon = function (body) { return '<svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + body + '</svg>'; };
  var panel = makeAgentPanel('agent-camera-panel', tr('Camera', 'カメラ'),
    '<div class="agent-camera-body"><video autoplay muted playsinline aria-label="' + tr('Camera preview', 'カメラの映像') + '"></video>'
    + '<div class="agent-camera-message">' + icon('<path d="m2 2 20 20"/><path d="M7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16"/><path d="M9.5 4h5L17 7h3a2 2 0 0 1 2 2v7.34"/><path d="M14.12 15.12a3 3 0 1 1-4.24-4.24"/>')
    + '<p class="agent-camera-status" role="status" aria-live="polite"></p></div>'
    + '<div class="agent-camera-actions"><button type="button" data-camera="shoot" aria-label="' + tr('Take photo', '撮影する') + '" disabled></button>'
    + '<button type="button" data-camera="switch" aria-label="' + tr('Switch camera', 'カメラを切り替える') + '" disabled>' + icon('<path d="M11 19H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h5"/><path d="M13 5h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-5"/><circle cx="12" cy="12" r="3"/><path d="m18 22-3-3 3-3"/><path d="m6 2 3 3-3 3"/>') + '</button>'
    + '<button type="button" data-camera="native" aria-label="' + tr('Use the camera app', 'カメラアプリで撮る') + '" hidden>' + icon('<path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/>') + '</button>'
    + '<button type="button" data-camera="retry" aria-label="' + tr('Try again', '再試行') + '" hidden>' + icon('<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>') + '</button>'
    + '<button type="button" data-camera="photo" aria-label="' + tr('Choose a photo', '写真を選ぶ') + '">' + icon('<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/>') + '</button></div></div>');
  if (!panel) return;
  panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-label', tr('Camera', 'カメラ'));
  // 見出しの行は使わず、閉じるボタンだけを映像の左上へ移す（クリックとEscの後始末は共通パネルのまま）。
  var body = panel.querySelector('.agent-camera-body'), closer = panel.querySelector('.agent-panel-close'), head = closer.parentElement;
  closer.classList.add('agent-camera-close'); closer.setAttribute('aria-label', tr('Close camera', 'カメラを閉じる'));
  closer.innerHTML = icon('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>');
  body.insertBefore(closer, body.firstChild); head.remove();
  var video = panel.querySelector('video'), status = panel.querySelector('.agent-camera-status');
  var shoot = panel.querySelector('[data-camera="shoot"]'), flip = panel.querySelector('[data-camera="switch"]');
  var retry = panel.querySelector('[data-camera="retry"]'), photos = panel.querySelector('[data-camera="photo"]'), native = panel.querySelector('[data-camera="native"]');
  var generation = agentGen, session = currentSessionId, stream = null, request = 0, timer = null, closed = false, taking = false;
  // facing は利用者が選んだ向き、shown は実際に映っている向き（鏡像の判断にだけ使う）。
  var touch = matchMedia('(pointer: coarse)').matches, facing = 'environment', shown = 'environment', switched = false;
  function setState(state) { panel.dataset.state = state; panel.dataset.facing = shown; }
  var originalClose = panel.onAgentClose;
  function valid() {
    return !closed && panel.isConnected && generation === agentGen && session === currentSessionId
      && !agentTemporary() && !agentPrivacyState.switching && !agentPrivacyState.preparing && !agentClosed;
  }
  function stop() {
    request++; clearTimeout(timer); timer = null;
    if (stream) stream.getTracks().forEach(function (track) { track.stop(); });
    stream = null; video.pause(); video.srcObject = null; shoot.disabled = flip.disabled = true;
  }
  function close() { if (panel.isConnected) removeAgentPanel(panel); }
  function hidden() { if (document.hidden) close(); }
  panel.onAgentClose = function (hadFocus) {
    closed = true; stop();
    document.removeEventListener('visibilitychange', hidden); window.removeEventListener('pagehide', close);
    if (originalClose) originalClose(hadFocus);
    if (hadFocus && attachBtn.isConnected && !attachBtn.disabled) attachBtn.focus({ preventScroll: true });
  };
  document.addEventListener('visibilitychange', hidden); window.addEventListener('pagehide', close);
  // どの画面でもEscとTabを撮影パネルの中で扱う。PWAの戻るも通常のパネルの後始末を通る。
  panel.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return; }
    if (event.key !== 'Tab') return;
    var items = Array.from(panel.querySelectorAll('button:not(:disabled):not([hidden])')).filter(function (item) { return item.getClientRects().length; });
    if (!items.length) { event.preventDefault(); return; }
    // 押せる項目の外（映像や余白を押した後）にフォーカスがあっても、パネルの外へ出さない
    var at = items.indexOf(document.activeElement), first = items[0], last = items[items.length - 1];
    var target = at < 0 ? (event.shiftKey ? last : first) : event.shiftKey ? at === 0 && last : at === items.length - 1 && first;
    if (target) { event.preventDefault(); target.focus(); }
  });
  function failed(error) {
    stop(); if (!valid()) { close(); return; }
    retry.hidden = false; retry.disabled = false; native.hidden = !touch; setState('error');
    var name = error && error.name;
    // アプリ内ブラウザなどはページ内のカメラを拒んでも、カメラアプリでは撮れることがある。タッチ端末ではそちらを中央に出す。
    status.textContent = name === 'NotAllowedError' || name === 'SecurityError'
      ? touch ? tr('Camera access is blocked here. Take a photo with the camera app, or allow camera access in this browser’s site settings and try again.', 'ここではカメラの利用が許可されていません。カメラアプリで撮るか、ブラウザのサイト設定でカメラを許可してから再試行してください。')
        : tr('Allow camera access in this browser’s site settings, then try again. You can also choose a photo.', 'ブラウザのサイト設定でカメラを許可し、再試行してください。写真を選んで添付することもできます。')
      : name === 'NotFoundError' || name === 'OverconstrainedError'
        ? touch ? tr('No available camera was found here. Try the camera app, or choose a photo.', '利用できるカメラが見つかりません。カメラアプリで撮るか、写真を選んでください。')
          : tr('No available camera was found. You can choose a photo instead.', '利用できるカメラが見つかりません。写真を選んで添付できます。')
        : touch ? tr('Could not start the camera. Close other apps using it and try again, or use the camera app.', 'カメラを起動できませんでした。使用中の別のアプリを閉じて再試行するか、カメラアプリで撮ってください。')
          : tr('Could not start the camera. Close other apps using it and try again, or choose a photo.', 'カメラを起動できませんでした。使用中の別のアプリを閉じて再試行するか、写真を選んでください。');
  }
  function ready() {
    if (!valid() || !stream || taking || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
    clearTimeout(timer); timer = null; shoot.disabled = flip.disabled = false; setState('ready');
    status.textContent = tr('Take a photo to attach it. It will be sent when you send your message.', '撮影すると画像を添付します。メッセージを送信すると画像も送られます。');
  }
  video.addEventListener('loadeddata', ready); video.addEventListener('playing', ready);
  // 前後の切り替えは、カメラが2台以上あるときだけ出す（数えられないブラウザでは出したまま）。
  function countCameras() {
    if (!navigator.mediaDevices.enumerateDevices) return;
    navigator.mediaDevices.enumerateDevices().then(function (devices) {
      if (valid()) flip.hidden = devices.filter(function (device) { return device.kind === 'videoinput'; }).length < 2;
    }, function () {});
  }
  async function start() {
    stop(); taking = false; retry.hidden = native.hidden = true; setState('starting'); body.classList.remove('agent-camera-flash');
    if (!valid()) { close(); return; }
    if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      native.hidden = !touch; flip.hidden = true; setState('error');
      status.textContent = touch ? tr('This browser cannot open the camera here. Take a photo with the camera app instead.', 'このブラウザではここでカメラを開けません。カメラアプリで撮ってください。')
        : tr('This browser cannot open the camera here. Open this page over HTTPS in a supported browser, or choose a photo.', 'このブラウザではカメラを開けません。対応ブラウザでHTTPSのページを開くか、写真を選んでください。');
      return;
    }
    status.textContent = tr('Starting camera… Allow access if your browser asks.', 'カメラを起動しています。確認が出たらカメラの利用を許可してください。');
    var ticket = request;
    var media = function (mode) { return navigator.mediaDevices.getUserMedia({ video: { facingMode: mode, width: { ideal: 1280 }, height: { ideal: 1280 } }, audio: false }); };
    try {
      // 切り替えたときは向きを必須にして、同じカメラが返って切り替わらないのを防ぐ。満たせない端末だけ希望に落とす。
      var acquired;
      try { acquired = await media(switched ? { exact: facing } : { ideal: facing }); }
      catch (error) { if (!switched || error.name !== 'OverconstrainedError' || ticket !== request) throw error; acquired = await media({ ideal: facing }); }
      // 許可待ちの間に閉じたり会話を替えたりした場合も、遅れて届いたカメラを確実に解放する。
      if (ticket !== request || !valid()) { acquired.getTracks().forEach(function (track) { track.stop(); }); if (!valid()) close(); return; }
      stream = acquired; countCameras();
      var track = stream.getVideoTracks()[0];
      if (!track || track.readyState !== 'live') throw new Error('camera-ended');
      // 向きを返さないPCのWebカメラは自分を映すものとして鏡像にする。
      shown = track.getSettings && track.getSettings().facingMode || (touch ? facing : 'user');
      track.addEventListener('ended', function () { if (stream === acquired && valid()) failed(new Error('camera-ended')); });
      video.muted = true; video.srcObject = stream;
      timer = setTimeout(function () { if (ticket === request && valid()) failed(new Error('camera-frame-timeout')); }, 15000);
      await video.play();
      if (ticket === request) ready();
    } catch (error) { if (ticket === request) failed(error); }
  }
  shoot.addEventListener('click', function () {
    if (!valid()) { close(); return; }
    if (!stream || shoot.disabled || taking) return;
    taking = true; shoot.disabled = flip.disabled = true;
    // 映像はパネルいっぱいに広げて端を切っているので、画面に見えている範囲だけを画像にする（見えていないものを送らない）。
    var vw = video.videoWidth, vh = video.videoHeight, box = video.getBoundingClientRect();
    var fit = box.width && box.height ? Math.max(box.width / vw, box.height / vh) : 0;
    var sw = fit ? Math.min(vw, box.width / fit) : vw, sh = fit ? Math.min(vh, box.height / fit) : vh;
    var canvas = document.createElement('canvas'), scale = Math.min(1, ATTACH_SEND_DIM / Math.max(sw, sh));
    canvas.width = Math.max(1, Math.round(sw * scale)); canvas.height = Math.max(1, Math.round(sh * scale));
    try {
      canvas.getContext('2d').drawImage(video, (vw - sw) / 2, (vh - sh) / 2, sw, sh, 0, 0, canvas.width, canvas.height);
      // 止めた1枚を映像の位置に残して光らせ、撮れたことを文ではなく見た目で伝える。
      var frozen = document.createElement('canvas'); frozen.className = 'agent-camera-frozen'; frozen.width = canvas.width; frozen.height = canvas.height;
      frozen.getContext('2d').drawImage(canvas, 0, 0); body.insertBefore(frozen, video.nextSibling); body.classList.add('agent-camera-flash');
      stop(); status.textContent = tr('Attaching photo…', '画像を添付しています…');
      // 劣化しないPNGで渡し、JPEGへの圧縮は添付処理の1回だけにする。
      canvas.toBlob(async function (blob) {
        canvas.width = canvas.height = 0;
        if (!valid()) { frozen.width = frozen.height = 0; frozen.remove(); close(); return; }
        if (!blob || !blob.size) { taking = false; frozen.width = frozen.height = 0; frozen.remove(); failed(new Error('camera-image-empty')); return; }
        try {
          var from = video.getBoundingClientRect(), before = attachments.length;
          await addAttachments([new File([blob], 'camera-' + Date.now() + '.png', { type: 'image/png' })]);
          if (!valid()) { frozen.width = frozen.height = 0; frozen.remove(); close(); return; }
          // 上限や会話の切り替えで今回の1枚が入らなかったときは、別の画像へ飛んで見えないよう動かさない。
          var added = attachments.length > before;
          close(); if (added) flyToTray(frozen, from); else { frozen.width = frozen.height = 0; frozen.remove(); }
        } catch (error) { taking = false; frozen.width = frozen.height = 0; frozen.remove(); failed(error); }
      }, 'image/png');
    } catch (error) { canvas.width = canvas.height = 0; taking = false; failed(error); }
  });
  flip.addEventListener('click', function () { facing = facing === 'environment' ? 'user' : 'environment'; switched = true; start(); });
  retry.addEventListener('click', start);
  // ページ内で開けないときの逃げ道。従来どおり capture 付きの入力でOSのカメラアプリを開く。
  native.addEventListener('click', function () {
    if (!valid()) { close(); return; }
    close(); attachFile.accept = 'image/*'; attachFile.multiple = false; attachFile.setAttribute('capture', 'environment'); attachFile.click();
  });
  photos.addEventListener('click', function () {
    if (!valid()) { close(); return; }
    close(); attachFile.accept = 'image/*'; attachFile.multiple = true; attachFile.removeAttribute('capture'); attachFile.click();
  });
  panel.querySelector('.agent-panel-close').focus({ preventScroll: true });
  start();
}
// CAMERA_END

// ＋ から添付元を選ぶ。Web/PWAはページ内で撮影し、Androidは従来どおりCapacitorが撮影アプリを開く。
// 写真は画像の選択画面、ファイルは端末のファイル一覧から選ぶ。addAttachments が画像・テキスト・コード・PDF だけを受け付ける。
var attachMenu = document.getElementById('agent-attach-menu');
var ATTACH_SOURCES = {
  camera: { accept: 'image/*', capture: 'environment', multiple: false },
  photo: { accept: 'image/*', multiple: true },
  file: { accept: '*/*', multiple: true },
};
function setAttachMenu(open) {
  attachMenu.hidden = !open;
  attachBtn.setAttribute('aria-expanded', String(open));
  if (!open) return;
  // 撮影できない PC ではカメラを出さない
  attachMenu.querySelector('[data-source="camera"]').hidden = agentTemporary() || !nativeAndroid && !agentCameraAvailable();
  attachMenu.querySelector('[data-source]:not([hidden])').focus();
}
// 開いていたら閉じて true を返す（Android の戻るボタンも使う）
function closeAttachMenu() {
  if (attachMenu.hidden) return false;
  setAttachMenu(false); return true;
}
attachBtn.addEventListener('click', function () { setAttachMenu(attachMenu.hidden); });
attachMenu.addEventListener('click', function (e) {
  var item = e.target.closest('[data-source]'); if (!item) return;
  if (agentTemporary() && item.dataset.source === 'camera') return;
      if (item.dataset.source === 'camera' && !nativeAndroid) { setAttachMenu(false); showAgentCamera(); return; }
  var source = ATTACH_SOURCES[item.dataset.source];
  attachFile.accept = source.accept; attachFile.multiple = source.multiple;
  if (source.capture) attachFile.setAttribute('capture', source.capture); else attachFile.removeAttribute('capture');
  setAttachMenu(false); attachFile.click();
});
attachMenu.addEventListener('keydown', function (e) {
  if (e.key === 'Escape') { setAttachMenu(false); attachBtn.focus(); return; }
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  var items = Array.prototype.filter.call(attachMenu.querySelectorAll('[data-source]'), function (item) { return !item.hidden; });
  var next = items.indexOf(document.activeElement) + (e.key === 'ArrowDown' ? 1 : -1);
  e.preventDefault(); items[(next + items.length) % items.length].focus();
});
document.addEventListener('pointerdown', function (e) {
  if (!attachMenu.hidden && !e.target.closest('#agent-attach-menu, #agent-attach')) setAttachMenu(false);
});
setupAgentReplyMode();
attachFile.addEventListener('change', function () { addAttachments(attachFile.files); attachFile.value = ''; });
attachTray.addEventListener('click', function (e) {
  var x = e.target.closest('.attach-x'); if (!x) return;
  agentAttachRemove(attachments, Number(x.dataset.i)).forEach(function (removed) {
    if (removed.file && nativeHistory && nativeHistory.active && !attachments.some(function (a) { return a.file === removed.file; })) nativeHistory.releaseImage(removed.file);
  });
  renderAttachTray();
});
// 画像はクリップボードからの貼り付けでも添付できる
agentInput.addEventListener('paste', function (e) {
  var files = Array.prototype.slice.call((e.clipboardData && e.clipboardData.files) || []);
  if (!files.length) return;
  e.preventDefault(); addAttachments(files);
});
// 確認質問の選択肢を押したあと、送信ボタンの濃さを見直す
agentLog.addEventListener('click', updateSendState);
// 送信済みサムネはタップで拡大／縮小（Android の元画像ビューア対象はそちらだけに任せる）
agentLog.addEventListener('click', function (e) {
  var img = e.target.closest('.agent-imgs img');
  if (img && !(nativeHistory && nativeHistory.active && img.dataset.original)) img.classList.toggle('expanded');
});

// ---- Send -------------------------------------------------------------------
function renderAgentPages(replyEl, data) {
  // リンクはこの回答の表示だけ。履歴・次の質問・保存会話へは入れない。
  if (!data || !Array.isArray(data.pages) || data.pages.length > 3) return;
  var panel = document.createElement('div'); panel.className = 'agent-pages';
  function add(title, description, raw) {
    if (typeof title !== 'string' || typeof description !== 'string' || typeof raw !== 'string') return;
    try {
      var u = new URL(raw);
      if (u.origin !== 'https://tk.st' || u.username || u.password || u.search || u.hash) return;
      var a = document.createElement('a'); a.className = 'agent-page'; a.href = u.href;
      a.target = '_blank'; a.rel = 'noopener noreferrer';
      var name = document.createElement('strong'); name.textContent = title; a.appendChild(name);
      if (description) { var desc = document.createElement('span'); desc.textContent = description; a.appendChild(desc); }
      panel.appendChild(a);
    } catch (_) {}
  }
  data.pages.forEach(function (p) { if (p && ['tool', 'game', 'article', 'page'].includes(p.kind)) add(p.title, p.description, p.url); });
  if (panel.children.length) replyEl.appendChild(panel);
}

function prepareAgentMessages(history, lastContent) {
  // 次の質問の API へは、Worker の normaliseMessage が履歴から読む項目（keys）だけを送る。評価の削除用の鍵・出典のアイコン・
  // 考えた秒数・受信の印・読み上げの署名などは画面のためのもので、送らない（除く項目を数える方式だと、足した項目が漏れる）。トップページと同じ
  const keys = ['role', 'content', 'mode', 'debate', 'magi', 'clarify'];
  const messages = cleanHistory(history).slice(-AGENT_MAX_HISTORY).map(item => {
    const message = Object.fromEntries(keys.filter(k => item[k] !== undefined).map(k => [k, item[k]]));
    if (item.role === 'assistant' && agentSpeaker(item)) message.speaker = item.speaker;
    return agentFactHistoryMessage(message);
  });
  while (messages[0] && messages[0].role === 'assistant') messages.shift();
  messages[messages.length - 1].content = lastContent;
  let remaining = 8;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!Array.isArray(m.content)) continue;
    const kept = [];
    for (const part of m.content) {
      if (part.type !== 'image_url') kept.push(part);
      else if (remaining > 0) { var imagePart = Object.assign({}, part); delete imagePart.file; kept.push(imagePart); remaining--; }
    }
    // 画像だけだった古い質問も、会話上の位置は残す。
    m.content = kept.length ? kept : '[Earlier images omitted]';
  }
  return agentTrimAttachments(messages);
}

// AGENT_ATTACH_BEGIN
// テキスト・コード・PDF の添付。端末で文字だけを取り出し、{type:'attachment'} のパートで送る。PDF は先頭のページの画像も添える。トップページとアプリで同じ中身にする
// （テストで一致を確かめる）。画面ごとに違うのは pdf.js の置き場所 AGENT_PDFJS_BASE（読めない環境は null）だけ。
// 文字は1回の送信（履歴に残った添付を含む）で合計 AGENT_ATTACH_TEXT_MAX まで。件数・名前の長さと合わせて Worker の ATTACHMENTS と同じ値にする。
var AGENT_ATTACH_TEXT_MAX = 10000;
var AGENT_ATTACH_FILE_MAX = 4;
var AGENT_ATTACH_NAME_MAX = 200;
var AGENT_ATTACH_TEXT_BYTES = 2 * 1024 * 1024;
var AGENT_ATTACH_PDF_BYTES = 30 * 1024 * 1024;
// PDF は文字と一緒に、先頭のページを画像でも添付する（表・図・段組み・スキャンを読ませるため）。画像は写真と同じ枠
// （画面の ATTACH_MAX）の空いている枚数だけ、写真と同じ downscaleImage・寸法で描き、写真と同じ項目 { url, thumb } にする
// 先頭からこのページ数に文字が無ければ（スキャン）、残りのページの文字は探さない
var AGENT_ATTACH_BLANK_PAGES = 10;
// PDF の札とそのページ画像を結ぶ番号（× で札を外したら画像も外す）
var agentAttachPdfSeq = 0;
var AGENT_ATTACH_TEXT_EXT = /\.(?:txt|text|md|markdown|rst|log|csv|tsv|json|jsonl|ndjson|xml|ya?ml|toml|ini|cfg|conf|properties|html?|css|scss|sass|less|[mc]?js|jsx|[mc]?ts|tsx|vue|svelte|astro|py|rb|php|java|kts?|swift|go|rs|c|h|cc|cpp|cxx|hpp|hh|cs|dart|lua|r|pl|pm|scala|sh|bash|zsh|fish|ps1|bat|cmd|sql|graphql|gql|gradle|tex|srt|vtt|diff|patch)$/i;
var AGENT_ATTACH_TEXT_NAMES = /^(?:dockerfile|makefile|readme|license|\.gitignore|\.editorconfig|\.env\.example)$/i;
// 画像は従来の縮小処理へ、PDF と文字のファイルはこの区画で読む。どれでもなければ null（添付しない）。
// 拡張子を先に見る（.ts を動画の MIME にする端末がある）。中身が文字かどうかは読むときに確かめる
function agentAttachKind(file) {
  var type = file && file.type || '', name = file && file.name || '';
  if (/^image\//.test(type)) return 'image';
  if (type === 'application/pdf' || /\.pdf$/i.test(name)) return 'pdf';
  if (AGENT_ATTACH_TEXT_EXT.test(name) || AGENT_ATTACH_TEXT_NAMES.test(name) || /^text\//.test(type)
    || /^application\/(?:json|xml|javascript|x-sh|sql|x-yaml|yaml|toml)\b/.test(type)) return 'text';
  return null;
}
// 文字列を UTF-16 の長さで切る。サロゲートペアの片割れを残さない
function agentAttachCut(text, max) {
  var out = text.slice(0, max), last = out.charCodeAt(out.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? out.slice(0, -1) : out;
}
function agentAttachName(file) {
  var name = String(file && file.name || '').trim() || 'file';
  return name.length > AGENT_ATTACH_NAME_MAX ? agentAttachCut(name, AGENT_ATTACH_NAME_MAX - 1) + '…' : name;
}
function agentAttachExt(name) {
  var m = /\.([a-z0-9]{1,5})$/i.exec(name);
  return m ? m[1].toUpperCase() : 'TXT';
}
// UTF-8 → Shift_JIS → EUC-JP の順に、壊れずに読めたものを使う。NUL を含むものはバイナリとして断る。
// UTF-16 は BOM があるときだけ読む（Windows PowerShell の出力やメモ帳の「Unicode」で保存したもの）
function agentDecodeText(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe || bytes[0] === 0xfe && bytes[1] === 0xff) {
    var wide;
    try { wide = new TextDecoder(bytes[0] === 0xff ? 'utf-16le' : 'utf-16be', { fatal: true }).decode(bytes); } catch (_) { throw new Error('attach_encoding'); }
    if (wide.indexOf(String.fromCharCode(0)) >= 0) throw new Error('attach_binary');
    return wide;
  }
  if (bytes.indexOf(0) >= 0) throw new Error('attach_binary');
  var encodings = ['utf-8', 'shift_jis', 'euc-jp'];
  for (var i = 0; i < encodings.length; i++) {
    try { return new TextDecoder(encodings[i], { fatal: true }).decode(bytes); } catch (_) {}
  }
  throw new Error('attach_encoding');
}
// pdf.js（ES モジュール）は PDF を初めて添付したときにだけ読む。失敗したら次の PDF でもう一度読みに行く。
// pdf.js は Worker の中からも cmaps などを読むので、置き場所は絶対 URL にして渡す（import() も相対の名前を受けない）
var agentPdfjs = null;
function agentPdfjsUrl(name) { return new URL(AGENT_PDFJS_BASE + name, location.href).href; }
function agentLoadPdfjs() {
  if (!AGENT_PDFJS_BASE) return Promise.reject(new Error('attach_pdf_unavailable'));
  if (!agentPdfjs) {
    agentPdfjs = import(agentPdfjsUrl('pdf.min.js')).then(function (lib) {
      lib.GlobalWorkerOptions.workerSrc = agentPdfjsUrl('pdf.worker.min.js');
      return lib;
    }, function () { agentPdfjs = null; throw new Error('attach_pdf_unavailable'); });
  }
  return agentPdfjs;
}
// ページ1枚を写真と同じ送信用とサムネの JPEG にする
async function agentRenderPdfPage(page) {
  var base = page.getViewport({ scale: 1 });
  var viewport = page.getViewport({ scale: ATTACH_SEND_DIM / Math.max(base.width, base.height) });
  var canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(viewport.width)); canvas.height = Math.max(1, Math.round(viewport.height));
  await page.render({ canvasContext: canvas.getContext('2d'), viewport: viewport }).promise;
  var image = { url: downscaleImage(canvas, ATTACH_SEND_DIM, 0.82), thumb: downscaleImage(canvas, ATTACH_THUMB_DIM, 0.7) };
  canvas.width = canvas.height = 0;
  return image;
}
// PDF はページ順に文字を取り出し、budget を超えたところか、先頭 AGENT_ATTACH_BLANK_PAGES ページに文字が無かったところで止める。
// 先頭の pages ページは画像にも描く（どちらも済めば残りのページは読まない）。開けなかったときも pdf.js の Worker を片付ける。
// フォントを埋め込まない日本語などの PDF は文字コードの対応表（cmaps/）を使い、pdf.js が要る表だけを読む。
// 文字の層の無い PDF（スキャン）は文字が空になり、画像だけが残る。PDF の中のフォントはブラウザのフォント処理へ渡さず
// （disableFontFace）、pdf.js が自分で輪郭を描く。埋め込まれていない標準フォントは standard_fonts で描くが、
// 埋め込まれていない日本語などのフォントはページ画像に出ない（文字は本文で送る）。スキャンに多い JPEG2000・JBIG2 は wasm で読む
async function agentReadPdf(file, budget, pages) {
  var lib = await agentLoadPdfjs();
  var task = lib.getDocument({ data: new Uint8Array(await file.arrayBuffer()), disableFontFace: true,
    cMapUrl: agentPdfjsUrl('cmaps/'), standardFontDataUrl: agentPdfjsUrl('standard_fonts/'),
    wasmUrl: agentPdfjsUrl('wasm/'), iccUrl: agentPdfjsUrl('iccs/') });
  try {
    var doc = await task.promise, out = '', images = [];
    var wanted = function (n) { return budget > 0 && out.length <= budget && (out || n <= AGENT_ATTACH_BLANK_PAGES); };
    for (var n = 1; n <= doc.numPages && (n <= pages || wanted(n)); n++) {
      var page = await doc.getPage(n);
      if (wanted(n)) {
        var content = await page.getTextContent();
        var text = content.items.map(function (item) { return (item.str || '') + (item.hasEOL ? '\n' : ''); }).join('').trim();
        if (text) out += (out ? '\n\n' : '') + text;
      }
      if (n <= pages) images.push(await agentRenderPdfPage(page));
      page.cleanup();
    }
    return { text: out, images: images };
  } finally { task.destroy(); }
}
// ファイル1件を読み、文字 text と PDF のページ画像 images を返す（文字が空でも画像があれば返す）。
// budget は PDF の文字をどこまで読むか、pages は描くページ数（PDF だけ）。切り詰めは agentAttachFile が行う
async function agentReadAttachment(file, kind, budget, pages) {
  if (file.size > (kind === 'pdf' ? AGENT_ATTACH_PDF_BYTES : AGENT_ATTACH_TEXT_BYTES)) throw new Error('attach_too_large');
  var read = kind === 'pdf' ? await agentReadPdf(file, budget, pages || 0)
    : { text: agentDecodeText(new Uint8Array(await file.arrayBuffer())).replace(/\r\n?/g, '\n'), images: [] };
  if (!read.text.trim() && !read.images.length) throw new Error(kind === 'pdf' ? 'attach_pdf_empty' : 'attach_empty');
  return read;
}
function agentAttachError(error, name) {
  var code = error && error.name === 'PasswordException' ? 'attach_pdf_password' : error && error.message;
  if (code === 'attach_too_large') return tr(name + ' is too large (text files up to 2MB, PDF up to 30MB)', name + 'は大きすぎます（文字のファイルは2MB、PDFは30MBまで）');
  if (code === 'attach_pdf_unavailable') return tr('PDF files cannot be read here', 'この環境ではPDFを読めません');
  if (code === 'attach_pdf_empty') return tr('No text found in ' + name + ', and all ' + ATTACH_MAX + ' image slots are in use', name + 'から文字を取り出せず、画像の枠（' + ATTACH_MAX + '枚）も埋まっています');
  if (code === 'attach_pdf_password') return tr(name + ' is password-protected', name + 'はパスワード付きのため読めません');
  if (code === 'attach_empty') return tr(name + ' is empty', name + 'は空です');
  return tr('Could not read ' + name + ' as text', name + 'を文字のファイルとして読めませんでした');
}
function agentAttachCount(list, kind) {
  return list.filter(function (a) { return (a.kind === 'attachment') === (kind === 'attachment'); }).length;
}
function agentAttachCapacity(list, kind) {
  var files = 0, images = 0, used = 0;
  list.forEach(function (a) { if (a.kind === 'attachment') { files++; used += a.text.length; } else images++; });
  return { fileSlots: AGENT_ATTACH_FILE_MAX - files, textLeft: AGENT_ATTACH_TEXT_MAX - used,
    imageSlots: kind === 'pdf' ? Math.max(0, ATTACH_MAX - images) : 0 };
}
function agentAttachLimit(capacity) {
  if (capacity.fileSlots <= 0) return tr('Up to ' + AGENT_ATTACH_FILE_MAX + ' files', 'ファイルは' + AGENT_ATTACH_FILE_MAX + '件までです');
  return capacity.textLeft <= 0 && !capacity.imageSlots ? tr('Attachments are limited to 10,000 characters in total', '添付の文字は合計1万字までです') : '';
}
// 下書きの添付 list にファイル1件を読んで足す（PDF はページ画像も写真と同じ項目で足す）。足せなかった・一部だけ足したときは知らせる文を返す。
// stale() が真なら（読んでいる間に会話が替わった）何もしない
async function agentAttachFile(list, file, kind, stale) {
  var name = String(file && file.name || '') || tr('This file', 'このファイル');
  if (!kind) return tr(name + ' cannot be attached (images, text, code and PDF only)', name + 'は添付できません（画像・テキスト・コード・PDFのみ）');
  var capacity = agentAttachCapacity(list, kind), notice = agentAttachLimit(capacity);
  if (notice) return notice;
  try {
    var read = await agentReadAttachment(file, kind, capacity.textLeft, capacity.imageSlots);
    // 読んでいる間にほかの添付が増えていても、件数・合計の文字数・画像の枚数の上限を超えない
    if (stale()) return '';
    capacity = agentAttachCapacity(list, kind);
    if ((notice = agentAttachLimit(capacity))) return notice;
    var images = read.images.slice(0, capacity.imageSlots), left = capacity.textLeft;
    var hasText = !!read.text.trim() && left > 0, pdf = images.length ? ++agentAttachPdfSeq : 0, item = null;
    if (!hasText && !images.length) return agentAttachError(new Error('attach_pdf_empty'), name);
    if (hasText) {
      var truncated = read.text.length > left;
      list.push(item = { kind: 'attachment', name: agentAttachName(file), text: truncated ? agentAttachCut(read.text, left) : read.text, truncated: truncated, pdf: pdf });
    }
    images.forEach(function (image) { list.push({ url: image.url, thumb: image.thumb, pdf: pdf }); });
    if (!item) return tr(agentAttachName(file) + ' is attached as page images only', agentAttachName(file) + 'はページの画像だけを添付しました');
    return item.truncated ? tr('Only the first ' + item.text.length.toLocaleString('en') + ' characters of ' + item.name + ' are attached', item.name + 'は先頭の' + item.text.length.toLocaleString('ja') + '字だけを添付しました') : '';
  } catch (error) { return stale() ? '' : agentAttachError(error, name); }
}
// トレイの × で list[i] を外し、外した項目を返す。PDF の札を外したら、そのページの画像も一緒に外す（画像だけを外すのは自由）
function agentAttachRemove(list, i) {
  var target = list[i], removed = [];
  for (var j = list.length - 1; j >= 0; j--) {
    if (j === i || target && target.kind === 'attachment' && target.pdf && list[j].pdf === target.pdf) removed.unshift(list.splice(j, 1)[0]);
  }
  return removed;
}
// 保存した発言の添付パートを下書きの項目に戻す（もう一度送るとき。本文を省いた古い添付は戻さない）
function agentAttachDraftItems(content) {
  return (Array.isArray(content) ? content : []).filter(function (p) {
    return p && p.type === 'attachment' && typeof p.name === 'string' && typeof p.text === 'string' && p.text.trim();
  }).map(function (p) { return { kind: 'attachment', name: p.name, text: p.text, truncated: p.truncated === true }; });
}
// 送信・保存するパート（下書きの項目から作る。キーは Worker が受け付けるものだけ）
function agentAttachPart(a) {
  var part = { type: 'attachment', name: a.name, text: a.text };
  if (a.truncated) part.truncated = true;
  return part;
}
// 送る会話の添付を新しい順に合計 AGENT_ATTACH_TEXT_MAX まで残し、超えた古い添付は名前だけ（omitted）にする
function agentTrimAttachments(messages) {
  var used = 0;
  for (var i = messages.length - 1; i >= 0; i--) {
    if (!Array.isArray(messages[i].content)) continue;
    messages[i].content = messages[i].content.map(function (p) {
      if (p.type !== 'attachment') return p;
      var name = agentAttachCut(p.name.trim(), AGENT_ATTACH_NAME_MAX) || 'file';
      if (p.text.trim() && used + p.text.length <= AGENT_ATTACH_TEXT_MAX) {
        used += p.text.length;
        return agentAttachPart({ name: name, text: p.text, truncated: p.truncated === true });
      }
      return { type: 'attachment', name: name, text: '', omitted: true };
    });
  }
  return messages;
}
// 吹き出しの添付（名前だけ）と、下書きのトレイの札
function agentAttachChipsHTML(content) {
  var files = Array.isArray(content) ? content.filter(function (p) { return p && p.type === 'attachment'; }) : [];
  return files.length ? '<span class="agent-files">' + files.map(function (p) {
    return '<span class="agent-file" title="' + esc(p.name) + '"><b>' + esc(agentAttachExt(p.name)) + '</b><span>' + esc(p.name) + '</span></span>';
  }).join('') + '</span>' : '';
}
function agentAttachDocHTML(a) {
  var size = a.text.length.toLocaleString(tr('en', 'ja'));
  return '<span class="attach-doc" title="' + esc(a.name) + '"><b>' + esc(agentAttachExt(a.name)) + '</b><span>' + esc(a.name) + '</span><small>'
    + esc(a.truncated ? tr(size + ' chars (start)', '先頭' + size + '字') : tr(size + ' chars', size + '字')) + '</small></span>';
}
// AGENT_ATTACH_END
// MAGI_CHAT_TOOLS_BEGIN
function agentStartersHTML() {
  var examples = [
    { mode: 'debate', label: tr('Compare three perspectives', '3人格の意見を比べる'),
      prompt: tr('We’re looking for a new use for a former school. Would you start with a library, a play space for children, or a shared workshop?', '廃校の活用を考えています。図書室、子どもの遊び場、地域の工房なら、どれから始めるのがよさそう？') },
    { mode: 'vote', label: tr('Put a proposal to a vote', '3人格に賛否を聞く'),
      prompt: tr('AI transcription would make meeting notes easier, but some people might feel less comfortable speaking if they’re being recorded. Should we use it for every meeting?', 'AIで会議を文字起こしすれば議事録は作りやすくなりますが、録音されると話しづらい人もいそうです。毎回使った方がいい？') },
    { label: tr('Search tk.st', 'サイト内を探す'),
      prompt: tr('Find a tool on tk.st that can merge PDFs and give me the link.', 'tk.stでPDFを結合できるツールを探して、リンクを教えて。') },
    { label: tr('Ask the persona who focuses on people', '人の気持ちを重視する人格に聞く'),
      prompt: tr('@BALTHASAR-2 A close friend asked for a favor I can only do by overextending myself. How can I say no while showing that I care about them?', '@BALTHASAR-2 親しい友人から、無理をしないと引き受けられない頼みごとをされた。相手を大切に思っていることも伝えながら、どう断る？') },
    { mode: 'fast', label: tr('Prepare for a debate in Fast mode', '高速で討議の準備をする'),
      prompt: tr('I am considering replacing a weekly meeting with written updates. Ask me three questions that would help the personas debate it.', '毎週の定例会議を文章での報告に替えるか迷っている。3人格が討議する前に、私に確認したいことを3つ聞いて。') },
    { mode: 'debate', label: tr('Attach a document to debate it', '資料を添付して討議する'),
      prompt: tr('Read the attached proposal. Have each persona identify a different risk and suggest one way to test it before we commit.', '添付した企画書を読んで、3人格がそれぞれ気になるリスクと、実施前に確かめる方法を1つずつ挙げて。') },
    { mode: 'debate', label: tr('Attach an image for three perspectives', '画像を添付して3人格に聞く'),
      prompt: tr('Look at the attached event flyer. What would each persona notice first, and what single change would they make?', '添付したイベントのチラシを見て、3人格それぞれが最初に目に留めた点と、1か所だけ変えるならどこかを教えて。') }
  ];
  function button(example) {
    return '<button type="button" class="magi-starter"' + (example.mode ? ' data-starter-mode="' + example.mode + '"' : '') + '>'
      + '<span><strong class="magi-starter-label">' + esc(example.label) + '</strong>'
      + '<span class="magi-starter-prompt">' + esc(example.prompt) + '</span></span></button>';
  }
  return '<div class="magi-starters">' + examples.slice(0, 2).map(button).join('')
    + '<details class="magi-starter-more"><summary>' + tr('More examples', 'ほかの質問例') + '</summary>'
    + '<div class="magi-starter-list">' + examples.slice(2).map(button).join('') + '</div></details></div>';
}
function insertAgentDraft(text) {
  var value = (agentInput.value ? agentInput.value + '\n' : '') + text;
  if (value.length > agentInput.maxLength) { agentToast(tr('The message is too long.', '入力できる文字数を超えています。')); return; }
  setAgentSuggestion(''); agentInput.value = value;
  agentInput.dispatchEvent(new Event('input', { bubbles: true })); agentInput.focus(); fitAgentInput();
}
function setDebateOpen(button, open) {
  button.setAttribute('aria-expanded', String(open));
  button.nextElementSibling.hidden = !open;
}
function setupDebateToggle(turn, item) {
  var cards = turn.querySelector(':scope > .agent-personas');
  if (!cards || !item.debate || turn.querySelector('.debate-toggle')) return;
  var button = document.createElement('button');
  button.type = 'button'; button.className = 'debate-toggle';
  button.textContent = item.magi?.votes ? tr('Votes and reasons', '各回の票と理由') : tr('Three perspectives', '3人格の意見');
  cards.before(button);
  setDebateOpen(button, agentFlag('magi_debate_open', true) || cards.contains(document.activeElement));
  button.addEventListener('click', function () { setDebateOpen(button, cards.hidden); });
}

// 一覧の並べ替えは表示用の写しだけ。検索語は保存・送信しない。
function filterAgentChats(list, sessions) {
  var search = list.parentNode.querySelector('#magi-chat-search');
  if (!search) {
    search = document.createElement('input'); search.type = 'search'; search.id = 'magi-chat-search';
    search.autocomplete = 'off'; search.spellcheck = false;
    search.placeholder = tr('Search chats on this device', '端末内のチャットを検索');
    search.setAttribute('aria-label', search.placeholder);
    list.before(search);
    search.addEventListener('input', renderSavedSessionsList);
  }
  function normalize(s) { return String(s || '').normalize('NFKC').toLowerCase(); }
  var key = normalize(search.value.trim());
  function debateMatches(debate) {
    return !!debate && typeof debate === 'object' && Object.values(debate).some(function (d) {
      return d && typeof d === 'object' && [d.round1, d.round2].concat(Array.isArray(d.followups) ? d.followups.map(function (f) { return f && f.text; }) : []).some(function (s) { return normalize(s).includes(key); });
    });
  }
  function matches(m) {
    if (!m || (typeof m.content !== 'string' && !Array.isArray(m.content))) return false;
    if (normalize(contentText(m.content)).includes(key)) return true;
    if (debateMatches(m.debate)) return true;
    return Array.isArray(m.alternatives) && m.alternatives.some(function (a) {
      return a && (typeof a.content === 'string' && normalize(a.content).includes(key) || debateMatches(a.debate));
    });
  }
  return sessions.filter(function (s) {
    return s.mode !== 'temporary' && (!key || normalize(s.title).includes(key) || (s.history || []).some(matches));
  }).sort(function (a, b) {
    return Number(b.pinned === true) - Number(a.pinned === true) || (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0);
  });
}
// 端末の暦日で区切る。夏時間の切り替えでも「昨日」がずれないよう日付だけを比較する。
function agentChatGroup(session, today) {
  if (session.pinned === true) return tr('Pinned', 'ピン留め');
  function day(d) { return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()); }
  var age = (day(today) - day(new Date(session.timestamp))) / 86400000;
  if (age === 0) return tr('Today', '今日');
  if (age === 1) return tr('Yesterday', '昨日');
  if (age >= 2 && age <= 7) return tr('2–7 days ago', '2〜7日前');
  return age < 0 ? tr('Future dates', '未来の日付') : tr('Older', 'それ以前');
}
// 保存した会話の行の操作。行に ⋯ やゴミ箱は置かず、スマホは長押し、PC は右クリック（キーボードはコンテキストメニューキー・Shift+F10）で
// 吹き出しと同じメニュー（openPromptMenu）を開き、ピン留め・名前を変更・未読にする・削除を選ぶ。削除は同じ項目をもう一度押して確かめる
var ICON_CHAT_PIN = '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.7" fill="none" stroke-linejoin="round" stroke-linecap="round"><path d="M9 4h6l-1 5 3 3v2H7v-2l3-3zM12 14v6"/></svg>';
var ICON_CHAT_RENAME = '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.7" fill="none" stroke-linejoin="round" stroke-linecap="round"><path d="m4 16 12-12 4 4-12 12H4zM14 6l4 4"/></svg>';
var ICON_CHAT_UNREAD = '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.7" fill="none" stroke-linejoin="round" stroke-linecap="round"><path d="M20 12a8 8 0 1 1-4-6.9"/><circle cx="19" cy="5" r="2.5" fill="currentColor" stroke="none"/></svg>';
var ICON_CHAT_DELETE = '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.7" fill="none" stroke-linejoin="round" stroke-linecap="round"><path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>';
// 保存した会話の1行を書き換える。更新時刻は +1ms だけ進め、一覧の並び・表示日時を動かさずに競合検知とインポート優先を保つ。
// quiet なら失敗を知らせず、一覧も描き直さない（開いたときに未読を外すだけの書き込み）
function agentChatUpdate(session, change, quiet) {
  var rows;
  try { rows = agentStoredSessions().filter(function (row) { return row && row.mode !== 'temporary'; }); }
  catch (_) { if (!quiet) agentToast(tr('Could not save this change.', '変更を保存できませんでした。')); return false; }
  var n = rows.findIndex(function (s) { return session.id === s.id; });
  if (n < 0 || rows[n].timestamp !== session.timestamp || agentBusy && session.id === currentSessionId) {
    if (!quiet) agentToast(tr('Chat changed or still replying. Try again.', '会話の更新後にもう一度お試しください。'));
    return false;
  }
  var record = Object.assign({}, rows[n], change, { timestamp: (Number(session.timestamp) || 0) + 1 });
  Object.keys(change).forEach(function (key) { if (change[key] === false && key !== 'custom_title') delete record[key]; });
  rows[n] = record;
  if ('unread' in change && agentReadLater === record.id) agentReadLater = null;
  // 一時チャットからでも、明示的に変更した通常履歴の行だけを書き戻す。
  try {
    agentNormalStorage(function () {
      if (typeof writeSavedSessions === 'function') writeSavedSessions(rows);
      else safeStore('magi_saved_sessions', rows);
      if (change.title && safeGet('magi_current_session_id') === record.id) safeStore('magi_current_title', record.title);
    });
  } catch (_) { if (!quiet) agentToast(tr('Could not save this change.', '変更を保存できませんでした。')); return false; }
  if (!agentTemporary() && currentSessionId === record.id) {
    if (change.title) setAgentTitle(record.title, record.custom_title === true);
  }
  if (typeof agentSavedBase !== 'undefined' && agentSavedBase && agentSavedBase.id === record.id && agentSavedBase.stamp === session.timestamp) {
    agentSavedBase.stamp = record.timestamp;
  }
  if (!quiet) renderSavedSessionsList();
  return true;
}
// 開いた会話の未読の印を外す（loadSavedSession が開く前に呼ぶ）
// 回答中は保存した行を書き換えられない。いま開いている会話なら、回答を保存するとき（syncCurrentToSaved）に未読の印を外す
var agentReadLater = null;
function agentChatMarkRead(id) {
  var row;
  if (agentBusy && id === currentSessionId) { agentReadLater = id; return; }
  try { row = agentStoredSessions().find(function (s) { return s && s.id === id; }); } catch (_) { return; }
  if (row && row.unread === true) agentChatUpdate(row, { unread: false }, true);
}
function agentChatRowFor(list, id) {
  return Array.from(list.querySelectorAll('.session-item, .agent-history-row')).find(function (el) { return el.dataset.id === id; }) || null;
}
// 名前の変更は行の下に入力欄を開く。Enter・保存で確定、Esc・キャンセルで閉じる
function agentChatRename(list, row, session) {
  list.querySelectorAll('.chat-editor').forEach(function (el) { el.remove(); });
  // メニューを開いた後で一覧が描き直されていれば、いまの行に開く（古い行は画面から外れている）
  row = agentChatRowFor(list, session.id) || row;
  if (!row.isConnected) return;
  var editor = document.createElement('div'); editor.className = 'chat-editor';
  var name = document.createElement('input'); name.value = session.title; name.maxLength = 100;
  name.setAttribute('aria-label', tr('Chat name', 'チャット名')); name.autocomplete = 'off';
  editor.appendChild(name);
  function back() {
    var target = agentChatRowFor(list, session.id), load = target && target.querySelector('.session-load, .btn-load-session');
    (load || document.getElementById('magi-chat-search')).focus({ preventScroll: true });
  }
  function save() {
    if (!name.value.trim()) { name.focus(); return; }
    // 保存中の描き直しでは入力欄を残さない（一覧は描き直しても開いている入力欄を残す）
    editor.setAttribute('data-saving', '');
    if (agentChatUpdate(session, { title: name.value.trim(), custom_title: true })) { editor.remove(); back(); }
    else editor.removeAttribute('data-saving');
  }
  function button(label, click) {
    var btn = document.createElement('button'); btn.type = 'button'; btn.textContent = label;
    btn.addEventListener('click', click); editor.appendChild(btn);
  }
  button(tr('Save', '保存'), save);
  button(tr('Cancel', 'キャンセル'), function () { editor.remove(); back(); });
  editor.addEventListener('keydown', function (e) {
    if (e.isComposing) return;
    if (e.key === 'Enter' && e.target === name) { e.preventDefault(); save(); }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); editor.remove(); back(); }
  });
  row.after(editor);
  if (editor.scrollIntoView) editor.scrollIntoView({ block: 'nearest' });
  name.focus(); name.select();
}
function agentChatMenuItems(list, row, session) {
  // 一覧の再描画で元の行が消える。並べ替え後も同じ会話へフォーカスを戻す。
  function update(change) {
    agentChatUpdate(session, change);
    var target = agentChatRowFor(list, session.id);
    var button = target && target.querySelector('.session-load, .btn-load-session');
    if (button) button.focus();
  }
  return [
    { act: 'chat-pin', icon: ICON_CHAT_PIN, label: session.pinned ? tr('Unpin', 'ピン留めを外す') : tr('Pin', 'ピン留め'), run: function () { update({ pinned: !session.pinned }); } },
    { act: 'chat-rename', icon: ICON_CHAT_RENAME, label: tr('Rename', '名前を変更'), run: function () { agentChatRename(list, row, session); } },
    { act: 'chat-unread', icon: ICON_CHAT_UNREAD, label: session.unread ? tr('Mark as read', '既読にする') : tr('Mark as unread', '未読にする'), run: function () { update({ unread: !session.unread }); } },
    { act: 'chat-delete', icon: ICON_CHAT_DELETE, label: tr('Delete', '削除'), confirm: tr('Press again to delete', 'もう一度押して削除'), danger: true, run: function () {
      deleteSavedSession(session.id);
      var panel = list.closest('#agent-history-panel');
      if (panel && panel.isConnected && !panel.contains(document.activeElement)) {
        var first = panel.querySelector('.session-load, .btn-load-session, #magi-chat-search'); if (first) first.focus({ preventScroll: true });
      }
    } }
  ];
}
// 一覧の入れ物ごとに1回だけ付ける（行は描き直しのたびに替わる）
function agentBindChatMenu(list) {
  if (list.agentChatMenu) return;
  list.agentChatMenu = true;
  var press = null, suppress = false, pointed = 0, keyed = 0;
  function rowOf(target) { return target && target.closest && !target.closest('input, textarea, .chat-editor') ? target.closest('.session-item, .agent-history-row') : null; }
  function open(row, how, point) {
    if (!row.agentSession) return;
    list.querySelectorAll('.chat-editor').forEach(function (el) { el.remove(); });
    // 開いた元は行の「会話を開く」ボタン。Esc・Tab で閉じたとき、フォーカスがそこへ戻る（引き出しの中に留まる）
    var load = row.querySelector('.session-load, .btn-load-session') || row;
    openPromptMenu(row, load, how, point, false, { label: tr('Chat actions', 'チャットの操作'), items: agentChatMenuItems(list, row, row.agentSession) });
  }
  // 右クリック・長押しの直前には pointerdown が来る。来ていない contextmenu はキーボード（メニューキー・Shift+F10）とみなす
  // （Chrome はキーボードのときも要素の位置を clientX/Y に入れるので、座標では見分けられない）
  // メニューキー・Shift+F10 は keydown で直接見る。直前に一覧の行以外を右クリック・タップしていても、キーボードとして開く
  list.addEventListener('pointerdown', function (e) { keyed = 0; if (e.button === 2 || e.pointerType !== 'mouse') pointed = Date.now(); }, true);
  list.addEventListener('keydown', function (e) { if (e.key === 'ContextMenu' || e.key === 'F10' && e.shiftKey) keyed = Date.now(); }, true);
  // 長押し：指が 0.45 秒動かなければ開く。動いたら（スクロール）やめる。離したときの click（会話を開く）は捨てる
  list.addEventListener('pointerdown', function (e) {
    if (e.pointerType === 'mouse') return;
    if (press) { clearTimeout(press.timer); press = null; return; }
    var row = rowOf(e.target);
    if (!row) return;
    var point = { x: e.clientX, y: e.clientY };
    press = { x: e.clientX, y: e.clientY, timer: setTimeout(function () { press = null; suppress = true; open(row, 'press', point); }, 450) };
  });
  function cancel(e) {
    if (!press) return;
    if (e && e.type === 'pointermove' && Math.hypot(e.clientX - press.x, e.clientY - press.y) < 10) return;
    clearTimeout(press.timer); press = null;
  }
  ['pointermove', 'pointerup', 'pointercancel'].forEach(function (t) { list.addEventListener(t, cancel); });
  ['pointerup', 'pointercancel'].forEach(function (t) { list.addEventListener(t, function () { setTimeout(function () { suppress = false; }, 400); }); });
  list.addEventListener('click', function (e) { if (suppress) { suppress = false; e.preventDefault(); e.stopPropagation(); } }, true);
  // メニューを開いたまま Esc を押したら、引き出し（Esc で閉じる）より先にメニューだけを閉じる。長押しではフォーカスが一覧に無いので、文書全体で1回だけ受ける
  if (!agentBindChatMenu.escape) {
    agentBindChatMenu.escape = true;
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape' || !promptMenu || !promptMenu.agentAnchor || !promptMenu.agentAnchor.closest || !promptMenu.agentAnchor.closest('#agent-history-list')) return;
      // フォーカスがメニューの中なら、メニュー自身が閉じてフォーカスを開いた元へ返す
      if (promptMenu.contains(document.activeElement)) return;
      e.preventDefault(); e.stopPropagation(); closePromptMenu();
    }, true);
  }
  // 右クリック・コンテキストメニューキー。端末の長押しでも来るので、長押しで開いた後は既定のメニューだけ止める
  list.addEventListener('contextmenu', function (e) {
    var row = rowOf(e.target);
    if (!row) return;
    e.preventDefault();
    if (promptMenu && promptMenu.agentHost === row) return;
    var key = Date.now() - keyed < 1500 || Date.now() - pointed > 1500 || !e.clientX && !e.clientY;
    pointed = keyed = 0;
    open(row, key ? 'key' : 'context', { x: e.clientX, y: e.clientY });
  });
}
function agentChatTools(list, sessions) {
  var today = new Date(), lastGroup;
  agentBindChatMenu(list);
  list.querySelectorAll('.session-item, .agent-history-row').forEach(function (row, i) {
    var group = agentChatGroup(sessions[i], today);
    if (group !== lastGroup) {
      var heading = document.createElement('h3');
      heading.className = 'chat-history-group'; heading.textContent = group;
      row.before(heading); lastGroup = group;
    }
    var session = sessions[i], title = row.querySelector('.session-title, .agent-history-title');
    row.agentSession = session;
    if (session.pinned === true) title.prepend('📌 ');
    if (session.unread === true) {
      row.classList.add('is-unread');
      var dot = document.createElement('span'); dot.className = 'chat-unread-dot';
      dot.setAttribute('role', 'img'); dot.setAttribute('aria-label', tr('Unread', '未読'));
      title.prepend(dot);
    }
  });
}
function trimAgentChats(rows, limit) {
  while (rows.length > limit) {
    var drop = -1;
    for (var i = rows.length - 1; i > 0; i--) {
      if (!rows[i].pinned && rows[i].id !== agentBranchOrigin) { drop = i; break; }
    }
    // 元の会話以外がすべて固定済みなら、元の会話を優先する。
    if (drop < 0) drop = rows.at(-1).id === agentBranchOrigin ? rows.length - 2 : rows.length - 1;
    rows.splice(drop, 1);
  }
}

// 元の会話を残し、選んだ位置までを別IDで開く。評価の取り消しや受信の再開は元の会話だけで扱う。
var agentBranchOrigin = null;
function startAgentBranch(end, draft, overrideAnswer) {
  if (agentTemporary() || agentBusy || agentPrivacyState.preparing || agentPrivacyState.switching || agentPrivacyState.attachmentJobs || end < 0) return false;
  if (agentInput.value.trim() || attachments.length) {
    agentToast(tr('Finish your draft first.', '先に入力中のメッセージを送るか、下書きを消してください。')); return false;
  }
  syncCurrentToSaved();
  var language = agentReplyLanguage, name = agentTitle || Array.from(contentText(agentHistory[0].content)).slice(0, 30).join('');
  var slice = agentHistory.slice(0, end);
  if (overrideAnswer && slice.length && slice[slice.length - 1].role === 'assistant') slice[slice.length - 1] = overrideAnswer;
  var prefix = cleanHistory(slice).map(function (m) {
    var copy = Object.assign({}, m);
    delete copy.native_request; delete copy.retry_of; delete copy.reactions; delete copy.alternatives; delete copy.selectedAnswer;
    if (copy.role === 'assistant') copy.mid = genMid();
    return copy;
  });
  dropAgentRequest(); closeAgentPanels(); closeAgentEmojiPicker(false);
  if (typeof nativeInput !== 'undefined' && nativeInput) nativeInput.stopVoice();
  agentBranchOrigin = currentSessionId;
  agentHistory = prefix; currentSessionId = null; agentSavedBase = null; agentLastSend = null;
  agentClosed = false;
  ensureAgentConversation();
  // 1問目の編集（履歴が空）では元会話の言語を固定せず、編集後の初回発言から再判定させる。
  saveAgentLanguage(prefix.length ? language : null, true);
  setAgentTitle(Array.from(tr('Branch · ', '分岐 · ') + name).slice(0, 100).join(''), false);
  renderHistoryToLog(agentHistory);
  if (!agentHistory.length && typeof renderAgentSplash === 'function') renderAgentSplash();
  persistReactions(); updateAgentActionButtons();
  agentInput.value = '';
  if (draft) {
    attachments = draft.atts;
    if (typeof nativeHistory !== 'undefined' && nativeHistory && nativeHistory.active) {
      attachments.forEach(function (a) { if (a.file) nativeHistory.retainImage(a.file); });
    }
    renderAttachTray(); insertAgentDraft(draft.text);
  } else agentInput.focus();
  agentToast(tr('Original chat kept in history.', '元の会話は履歴に残っています。'));
  return true;
}
function agentEditPrompt(el) {
  var turn = el.nextElementSibling;
  if (!el.isConnected || !turn || !turn.dataset.mid) return;
  var i = agentHistory.findIndex(function (m) { return m.role === 'assistant' && m.mid === turn.dataset.mid; });
  if (i < 1) return;
  var draft = agentRetryInput(agentHistory[i - 1], turn.dataset.mid, agentLastSend);
  if (!draft) { agentToast(tr('The original image is unavailable.', '元の画像を取得できないため編集できません。')); return; }
  startAgentBranch(i - 1, draft);
}
function addQuoteButton(box, close) {
  var button = document.createElement('button');
  button.type = 'button'; button.className = 'chat-inline-action'; button.textContent = tr('Quote selection', '選択部分を引用');
  if (agentClosed || agentInput.disabled) button.disabled = true;
  button.addEventListener('pointerdown', function (event) { event.preventDefault(); });
  button.addEventListener('click', function () {
    if (agentClosed || agentInput.disabled) return;
    var sel = window.getSelection();
    if (!sel || !sel.rangeCount || !box.contains(sel.getRangeAt(0).commonAncestorContainer) || !sel.toString().trim()) return;
    var quote = sel.toString().trim().split('\n').map(function (s) { return '> ' + s; }).join('\n') + '\n';
    if (agentInput.value.length + quote.length + (agentInput.value ? 1 : 0) > agentInput.maxLength) {
      button.textContent = tr('Choose a shorter passage', '引用範囲を短くしてください'); return;
    }
    close(); insertAgentDraft(quote);
  });
  box.after(button);
}
// 再生成前の回答は画面専用。prepareAgentMessages の許可項目には含めない。
var AGENT_MAX_ALTERNATIVES = 10;
function agentAnswerVersions(item) {
  var current = Object.assign({}, item);
  delete current.alternatives; delete current.selectedAnswer;
  var seen = new Set(typeof item.mid === 'string' ? [item.mid] : []);
  var others = Array.isArray(item.alternatives) ? item.alternatives.filter(function (a) {
    if (!a || a.role !== 'assistant' || typeof a.content !== 'string' || typeof a.mid !== 'string' || a.closed || a.alternatives || seen.has(a.mid)) return false;
    seen.add(a.mid); return true;
  }) : [];
  var pos = Number.isInteger(item.selectedAnswer) ? Math.max(0, Math.min(item.selectedAnswer, others.length)) : others.length;
  others.splice(pos, 0, current);
  return { all: others, pos: pos };
}
function keepAgentAnswer(pair, user, answer) {
  if (!pair.length || answer.closed) return;
  function promptKey(c) {
    if (typeof c === 'string') return JSON.stringify([c, 0, []]);
    if (!Array.isArray(c)) return '';
    var imgs = c.filter(function (p) { return p && p.type === 'image_url'; }).length;
    var files = c.filter(function (p) { return p && p.type === 'attachment'; }).map(function (p) { return [p.name, p.text]; });
    return JSON.stringify([contentText(c), imgs, files]);
  }
  if (promptKey(pair[0].content) !== promptKey(user.content)) return;
  answer.alternatives = agentAnswerVersions(pair[1]).all.slice(-AGENT_MAX_ALTERNATIVES);
  if (pair[0].reactions) user.reactions = pair[0].reactions;
}
function setupAnswerVersions(turn, item) {
  if (!Array.isArray(item.alternatives) || item.closed) return;
  var versions = agentAnswerVersions(item), count = versions.all.length;
  if (count < 2) return;
  var nav = document.createElement('div'); nav.className = 'chat-versions';
  function versionText(v) {
    var src = v.sources && typeof cleanAgentSources === 'function' ? cleanAgentSources(v.sources, v.content) : null;
    var raw = src && typeof agentCitedText === 'function' ? agentCitedText(v.content, src.marks) : v.content;
    return typeof agentRichPlain === 'function' ? agentRichPlain(raw) : raw;
  }
  function openVersionSheet(pos) {
    showPromptTextSheet(versionText(versions.all[pos]), function (box, close) {
      var sheetNav = document.createElement('div'); sheetNav.className = 'chat-versions';
      sheetNav.style.marginBottom = '8px';
      var countText = document.createTextNode('');
      function sync() {
        var current = versions.all[pos];
        box.textContent = versionText(current);
        countText.textContent = (pos + 1) + ' / ' + count;
        prev.disabled = !pos; next.disabled = pos === count - 1;
        if (branch) branch.hidden = !!current.closed;
        try { window.getSelection().selectAllChildren(box); } catch (_) {}
      }
      function sheetStep(delta, label) {
        var b = document.createElement('button'); b.type = 'button'; b.className = 'chat-inline-action';
        b.textContent = delta < 0 ? '‹' : '›'; b.setAttribute('aria-label', label);
        b.addEventListener('click', function () {
          var nextPos = pos + delta;
          if (nextPos < 0 || nextPos >= count) return;
          pos = nextPos; sync();
        });
        return b;
      }
      var prev = sheetStep(-1, tr('Previous answer', '前の回答'));
      var next = sheetStep(1, tr('Next answer', '次の回答'));
      sheetNav.append(prev, countText, next);
      box.before(sheetNav);
      var branch = null;
      if (!agentTemporary()) {
        branch = document.createElement('button'); branch.type = 'button'; branch.className = 'chat-inline-action';
        branch.style.marginTop = '8px';
        branch.textContent = tr('Branch from this answer', 'この回答から分岐');
        branch.addEventListener('click', function () {
          if (agentBusy || agentPrivacyState.preparing || !turn.isConnected) return;
          var index = agentHistory.findIndex(function (m) { return m.role === 'assistant' && m.mid === item.mid; });
          if (index < 0 || versions.all[pos].closed) return;
          close();
          startAgentBranch(index + 1, null, versions.all[pos]);
        });
        (box.nextElementSibling || box).after(branch);
      }
      sync();
    });
  }
  function move(delta) {
    var pos = versions.pos + delta;
    if (agentBusy || agentPrivacyState.preparing || !turn.isConnected || pos < 0 || pos >= count) return;
    var last = agentHistory.at(-1);
    if (!last || item.mid !== last.mid) {
      // 途中の回答は吹き出しの表示と版番号を保ったまま、シート内で読み比べ・分岐する。
      openVersionSheet(pos); return;
    }
    // 選んだ版だけを会話の続きに使用。読み込み時と同じ検査を通す。
    var choices = agentAnswerVersions(last).all;
    if (!choices[pos]) return;
    var choice = cleanHistory([choices.splice(pos, 1)[0]])[0];
    if (!choice) return;
    choice.selectedAnswer = pos; choice.alternatives = choices;
    if (agentLastSend && agentLastSend.mid === last.mid) agentLastSend.mid = choice.mid;
    agentHistory[agentHistory.length - 1] = choice;
    setAgentSuggestion(''); renderHistoryToLog(agentHistory); updateSendState(); persistReactions();
  }
  function step(delta, label) {
    var b = document.createElement('button'); b.type = 'button'; b.className = 'chat-inline-action';
    b.textContent = delta < 0 ? '‹' : '›'; b.setAttribute('aria-label', label);
    b.disabled = versions.pos + delta < 0 || versions.pos + delta >= count;
    b.addEventListener('click', function () { move(delta); }); nav.appendChild(b);
  }
  step(-1, tr('Previous answer', '前の回答'));
  nav.append((versions.pos + 1) + ' / ' + count);
  step(1, tr('Next answer', '次の回答'));
  turn.querySelector('.agent-reply').appendChild(nav);
}

function agentBranchItem(el) {
  var turn = el.closest('.agent-turn');
  if (!turn || !turn.isConnected || agentTemporary() || agentBusy) return;
  var index = agentHistory.findIndex(function (m) { return m.role === 'assistant' && m.mid === turn.dataset.mid; });
  if (index >= 0 && !agentHistory[index].closed) startAgentBranch(index + 1);
}

function agentBareMention(text) { return /^@(MELCHIOR-1|BALTHASAR-2|CASPER-3)$/.test(text.trim()); }
function agentMention(text) {
  var match = /^@(MELCHIOR-1|BALTHASAR-2|CASPER-3)\s+\S/u.exec(text.trim());
  return match ? match[1] : null;
}
// 入力欄の先頭で @ を打つと人格の候補を出し、選ぶと「@人格名 」を入れる（agentMention が読むのは先頭の @人格名 だけなので、先頭でだけ出す）。
// ↑↓ で選び、Enter・Tab で入れ、Esc で閉じる（文字を変えるとまた出す）。タップ・クリックでも入れる。どれも送信はしない
var AGENT_MENTION_PERSONAS = [
  { codename: 'MELCHIOR-1', en: 'Enthusiast', ja: '熱狂者' },
  { codename: 'BALTHASAR-2', en: 'Humanist', ja: '人間主義者' },
  { codename: 'CASPER-3', en: 'Strategist', ja: '戦略家' }
];
// 先頭からカーソルまでが「@ と名前の打ちかけ」のときだけ、名前か役割の頭が合う候補を返す（大文字小文字は区別しない）
function agentMentionCandidates(value, caret) {
  var head = /^@([^\s@]*)$/.exec(String(value).slice(0, caret));
  if (!head) return [];
  var q = head[1].toLowerCase();
  return AGENT_MENTION_PERSONAS.filter(function (p) {
    return p.codename.toLowerCase().indexOf(q) === 0 || p.en.toLowerCase().indexOf(q) === 0 || p.ja.indexOf(head[1]) === 0;
  });
}
// 打ちかけの名前を「@人格名 」に置き換えた入力と、置き換えた後のカーソル位置。カーソルの後ろの語は、同じ人格名・役割名の続き
// （@MEL|CHIOR・@Enth|usiast・@熱狂|者 など）のときだけ置き換える。それ以外（先頭に @ を足した既存の文）は消さずに後ろへ残す
function agentMentionApply(value, caret, codename) {
  var text = '@' + codename + ' ', head = String(value).slice(1, caret), rest = String(value).slice(caret);
  var word = /^\S*/.exec(rest)[0], full = head + word, lower = full.toLowerCase();
  var persona = AGENT_MENTION_PERSONAS.find(function (p) { return p.codename === codename; });
  if (word && persona && (persona.codename.toLowerCase().indexOf(lower) === 0
    || persona.en.toLowerCase().indexOf(lower) === 0 || persona.ja.indexOf(full) === 0)) rest = rest.slice(word.length);
  return { value: text + rest.replace(/^\s+/, ''), caret: text.length };
}
function mountAgentMention() {
  var input = document.getElementById('agent-input'), composer = document.getElementById('agent-composer');
  if (!input || !composer || document.getElementById('agent-mention')) return;
  var list = document.createElement('div'), items = [], active = 0, dismissed = null, blurTimer = 0, picking = false, lastLang = '';
  list.id = 'agent-mention'; list.setAttribute('role', 'listbox'); list.setAttribute('aria-label', tr('Personas', '人格')); list.hidden = true;
  composer.appendChild(list);
  input.setAttribute('aria-autocomplete', 'list'); input.setAttribute('aria-controls', list.id); input.setAttribute('aria-expanded', 'false');
  function close() {
    picking = false;
    if (list.hidden && !items.length) return;
    list.hidden = true; list.replaceChildren(); items = [];
    input.setAttribute('aria-expanded', 'false'); input.removeAttribute('aria-activedescendant');
  }
  function paint() {
    Array.prototype.forEach.call(list.children, function (el, i) { el.setAttribute('aria-selected', String(i === active)); });
    input.setAttribute('aria-activedescendant', 'agent-mention-' + active);
  }
  function refresh() {
    var caret = input.selectionStart === input.selectionEnd ? input.selectionStart : -1;
    var key = caret < 0 ? null : input.value.slice(0, caret);
    if (dismissed !== null && dismissed !== key) dismissed = null;
    var next = input.disabled || document.activeElement !== input || caret < 0 || dismissed !== null ? [] : agentMentionCandidates(input.value, caret);
    if (!next.length) { close(); return; }
    var lang = tr('en', 'ja');
    list.setAttribute('aria-label', tr('Personas', '人格'));
    if (lang !== lastLang || next.length !== items.length || next.some(function (p, i) { return items[i] !== p; })) {
      items = next; active = 0; lastLang = lang;
      list.replaceChildren.apply(list, items.map(function (p, i) {
        var option = document.createElement('div'), name = document.createElement('span'), role = document.createElement('span');
        option.id = 'agent-mention-' + i; option.setAttribute('role', 'option'); option.dataset.codename = p.codename;
        name.className = 'agent-mention-name'; name.textContent = '@' + p.codename;
        role.className = 'agent-mention-role'; role.textContent = tr(p.en, p.ja);
        option.append(name, role); return option;
      }));
    }
    list.hidden = false; input.setAttribute('aria-expanded', 'true'); paint();
  }
  function choose(p) {
    picking = false;
    var next = agentMentionApply(input.value, input.selectionStart, p.codename);
    close(); input.value = next.value; input.focus({ preventScroll: true }); input.setSelectionRange(next.caret, next.caret);
    // 入力欄の高さ・モードの表示・送信ボタンは、手で打ったときと同じ input の受け口で合わせる
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  // 送信の Enter より先に受けるため、捕捉の段階で聞く
  input.addEventListener('keydown', function (e) {
    if (list.hidden || !items.length || e.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); active = (active + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length; paint(); }
    else if (e.key === 'Enter' && !e.shiftKey || e.key === 'Tab' && !e.shiftKey) { e.preventDefault(); e.stopImmediatePropagation(); choose(items[active]); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); dismissed = input.value.slice(0, input.selectionStart); close(); }
  }, true);
  ['input', 'focus', 'click', 'keyup'].forEach(function (type) { input.addEventListener(type, function (e) {
    if (type === 'keyup' && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) return;
    clearTimeout(blurTimer); refresh();
  }); });
  // 候補を押す間に入力欄のフォーカスが外れても、押している間（タッチの200ms超を含む）は閉じずに候補を入れてから閉じる
  input.addEventListener('blur', function () { clearTimeout(blurTimer); blurTimer = setTimeout(function () { if (!picking && document.activeElement !== input) close(); }, 200); });
  list.addEventListener('mousedown', function (e) { e.preventDefault(); });
  list.addEventListener('pointerdown', function (e) { e.preventDefault(); picking = true; clearTimeout(blurTimer); });
  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('pointerup', function () {
      if (!picking) return;
      picking = false; clearTimeout(blurTimer);
      blurTimer = setTimeout(function () { if (!picking && document.activeElement !== input) close(); }, 200);
    });
    window.addEventListener('pointercancel', function () {
      if (!picking) return;
      picking = false; if (document.activeElement !== input) close();
    });
  }
  list.addEventListener('pointermove', function (e) {
    var option = e.target.closest('[role="option"]'), i = option ? Array.prototype.indexOf.call(list.children, option) : -1;
    if (i >= 0 && i !== active) { active = i; paint(); }
  });
  list.addEventListener('click', function (e) {
    var option = e.target.closest('[role="option"]'), i = option ? Array.prototype.indexOf.call(list.children, option) : -1;
    if (i >= 0 && items[i]) choose(items[i]);
  });
  var send = document.getElementById('agent-send');
  if (send) send.addEventListener('click', close);
}
function agentSpeaker(item) {
  return item.mode === 'fast' && ['MELCHIOR-1', 'BALTHASAR-2', 'CASPER-3'].includes(item.speaker) ? item.speaker : null;
}
function setupPersonaActions(turn, item) {
  function button(host, title, run) {
    var action = document.createElement('button'); action.type = 'button'; action.className = 'chat-inline-action ask-persona';
    action.textContent = title; action.addEventListener('click', function () {
      if (agentBusy || agentClosed || !turn.isConnected) return;
      if (agentInput.value.trim()) { agentToast(tr('Finish your draft first.', '先に入力中のメッセージを送るか、下書きを消してください。')); return; }
      agentInput.value = '';
      run();
    });
    host.appendChild(action);
  }
  function ask(host, name, opinion) {
    button(host, tr('Ask ' + name, name + ' に聞く'), function () {
      var text = '@' + name + ' ';
      if (turn !== lastAgentTurn() && opinion) text += '“' + Array.from(opinion).slice(0, 120).join('') + '”\n';
      insertAgentDraft(text);
    });
  }
  turn.querySelectorAll('.persona-card').forEach(function (card) {
    var name = card.dataset.codename, d = item.debate && item.debate[name];
    if (!d) return;
    var opinion = [d.round1, d.round2].concat((d.followups || []).map(function (r) { return r.text; }))
      .reverse().find(function (t) { return t && t !== '…' && t !== '[NO RESPONSE]'; });
    if (opinion) ask(card, name, opinion);
  });
  var speaker = agentSpeaker(item);
  if (!speaker) return;
  turn.querySelector('.agent-who').firstChild.nodeValue = '⬡ ' + speaker;
  var bar = turn.querySelector('.reply-bar');
  if (bar) bar.dataset.target = speaker;
  var actions = document.createElement('div'); actions.className = 'persona-actions';
  ask(actions, speaker, item.content);
  button(actions, tr('Discuss with all three', '3人格で再討議'), function () {
    var quote = Array.from(item.content).slice(0, 320).join('');
    setAgentReplyMode('debate');
    insertAgentDraft(tr('Discuss this opinion from ' + speaker, speaker + ' の次の意見を3人格で再討議して。') + '\n“' + quote + '”');
  });
  turn.querySelector('.agent-reply').appendChild(actions);
}
// MAGI_CHAT_TOOLS_END

// AGENT_REPLY_MODE_BEGIN
// 返答のモード（入力欄の「討議 ∨」）。討議＝3人格が討議してから統合人格が答える、高速＝討議を省いて統合人格が直接答える
// （Worker の reply_mode:'fast'、FAST_REPLY）。選んだモードは端末に保存し、次の送信から使う（送信中の回答は変えない）。
// 文言は HTML の data-ja で訳し、ここでは表示する方と選択の印だけを切り替える。トップページとアプリで同じ中身。
// 入力欄の準備（setupAgentReplyMode）はこの区画より前の行から呼ぶので、値は使うたびに端末の保存から読む
// （タブごとに覚えると、別のタブで選び直したモードと、表示・送信先が食い違う）。読めないときだけ、このタブで選んだ値を使う
var AGENT_REPLY_MODES = ['debate', 'fast', 'vote'];
var agentReplyModeValue;
function agentReplyMode() {
  try { agentReplyModeValue = localStorage.getItem('magi_reply_mode') === 'fast' ? 'fast' : 'debate'; } catch (_) { }
  return agentReplyModeValue === 'fast' ? 'fast' : magiModeEnabled() ? 'vote' : 'debate';
}
function renderAgentReplyMode() {
  var btn = document.getElementById('agent-mode'), menu = document.getElementById('agent-mode-menu');
  if (!btn || !menu) return;
  var direct = agentMention(agentInput.value) || agentBareMention(agentInput.value) || agentStickySpeaker();
  var active = direct ? 'direct' : agentReplyMode(), activeText = '';
  btn.querySelectorAll('[data-mode-label]').forEach(function (el) {
    var show = el.dataset.modeLabel === active;
    el.hidden = !show;
    if (show) activeText = (el.textContent || '').trim();
  });
  menu.querySelectorAll('[data-mode]').forEach(function (el) { el.setAttribute('aria-checked', String(el.dataset.mode === agentReplyMode())); });
  var composer = document.getElementById('agent-composer');
  var showPill = active !== 'debate' && !!activeText;
  if (composer && composer.dataset) {
    if (showPill) composer.dataset.modeIndicator = activeText;
    else delete composer.dataset.modeIndicator;
  }
  var pill = document.getElementById('agent-mode-pill');
  if (pill) {
    pill.hidden = !showPill;
    if (showPill) {
      (pill.querySelector('.mode-pill-label') || pill).textContent = '✦ ' + activeText + ' ▾';
      var prefix = btn.getAttribute('title') || tr('Reply mode', '返答のモード');
      pill.setAttribute('aria-label', prefix + ': ' + activeText);
    }
  }
  agentSyncAskPlaceholder();
}
// 1人格と話したあとは、@ を付けなくても同じ人格に続けて聞く（本人指定 2026-12-20）。直前の回答が個別対話で、
// その後にモードを選び直していなければ、その人格を返す。送るときは本文の頭に「@人格名 」を足す（Worker は本文の頭の宛先だけを読む）
// 選び直した印は端末に残す（再読み込みで、やめたはずの人格へ送らない）。印は会話ごとに要るので、選び直したときの最後の回答の mid を
// 一覧で持つ（1つだけだと、別の会話で選び直したときに上書きされ、前の会話に戻ると、やめたはずの人格へまた送ってしまう）。
// 一覧は使うたびに端末から読み直す（タブごとに覚えた一覧で書き戻すと、ほかのタブで選び直した印を消してしまう）。
// このタブで選び直した印は、端末の一覧に加えて別にも持つ（容量不足などで書き込みだけ失敗しても、読み直したときに印が消えない）
var AGENT_STICKY_RELEASED_MAX = 200, agentStickyReleased = [], agentStickyReleasedHere = [];
function agentStickyReleasedMids() {
  try {
    var raw = localStorage.getItem('magi_sticky_released'), list = raw && raw.charAt(0) === '[' ? JSON.parse(raw) : raw ? [raw] : [];
    agentStickyReleased = Array.isArray(list) ? list.filter(function (mid) { return typeof mid === 'string' && mid; }).slice(-AGENT_STICKY_RELEASED_MAX) : [];
  } catch (_) {}
  return agentStickyReleased.concat(agentStickyReleasedHere.filter(function (mid) { return agentStickyReleased.indexOf(mid) < 0; }));
}
// ほかのタブで返答のモードを選び直したら、モードの表示と入力欄の宛先をそろえる（送信先は使うたびに端末から読む）
if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('storage', function (e) {
    if (['magi_sticky_released', 'magi_reply_mode', 'magi_mode_enabled'].indexOf(e.key) < 0 && e.key !== null) return;
    renderAgentReplyMode(); agentSyncAskPlaceholder();
  });
}
function agentLastAnswer() {
  if (typeof agentHistory === 'undefined' || !Array.isArray(agentHistory)) return null;
  for (var i = agentHistory.length - 1; i >= 0; i--) if (agentHistory[i] && agentHistory[i].role === 'assistant') return agentHistory[i];
  return null;
}
function agentStickySpeaker() {
  var last = agentLastAnswer(), speaker = last && typeof agentSpeaker === 'function' ? agentSpeaker(last) : null;
  return speaker && !last.closed && agentStickyReleasedMids().indexOf(last.mid) < 0 ? speaker : null;
}
// モードを選び直したら（「3人格で再討議」も含む）、続けて聞くのをやめる
function agentReleaseSticky() {
  var last = agentLastAnswer();
  if (!last || !agentStickySpeaker()) return;
  if (typeof last.mid !== 'string' || !last.mid) return;
  agentStickyReleasedHere = agentStickyReleasedHere.filter(function (mid) { return mid !== last.mid; }).concat([last.mid]).slice(-AGENT_STICKY_RELEASED_MAX);
  agentStickyReleased = agentStickyReleasedMids().filter(function (mid) { return mid !== last.mid; }).concat([last.mid]).slice(-AGENT_STICKY_RELEASED_MAX);
  try { localStorage.setItem('magi_sticky_released', JSON.stringify(agentStickyReleased)); } catch (_) {}
}
// 送る本文。続けて聞いている人格があり、本文が @ で始まらなければ、頭に「@人格名 」を足す（文字の無い送信は足さない）
function agentStickyText(text) {
  var speaker = agentStickySpeaker();
  return speaker && text && text.trim() && !agentMention(text) && !agentBareMention(text) ? '@' + speaker + ' ' + text : text;
}
// 入力欄の「Ask MAGI」を、次の送信に答える相手に合わせる（討議・採決は MAGI、高速は統合人格の SHINYA TAKEDA、
// 1人格と続けて話しているときはその人格）。確認質問への補足を待つ間の「補足があれば入力」は変えない
function agentAskPlaceholder(ja) {
  var sticky = agentStickySpeaker(), who = sticky ? sticky.replace('-', '·') : agentReplyMode() === 'fast' ? 'SHINYA TAKEDA' : 'MAGI';
  return ja ? who + 'に質問' : 'Ask ' + who;
}
function agentSyncAskPlaceholder() {
  if (typeof agentInput === 'undefined' || !agentInput || ['補足があれば入力', 'Add details if needed'].indexOf(agentInput.placeholder) >= 0) return;
  agentInput.placeholder = agentAskPlaceholder(document.documentElement.lang === 'ja');
}
function setAgentReplyMode(mode) {
  if (AGENT_REPLY_MODES.indexOf(mode) < 0) return;
  agentReleaseSticky();
  // 既存の2つの設定を正本にして、旧版への書き出しにも対応する。
  var next = mode === 'fast' ? 'fast' : 'debate', prevMode = null, prevMagi = null;
  try { prevMode = localStorage.getItem('magi_reply_mode'); prevMagi = localStorage.getItem('magi_mode_enabled'); } catch (_) {}
  try {
    localStorage.setItem('magi_mode_enabled', mode === 'vote' ? '1' : '0');
    localStorage.setItem('magi_reply_mode', next);
    agentReplyModeValue = next; agentSyncSoon();
  } catch (_) {
    try {
      if (prevMagi === null) localStorage.removeItem('magi_mode_enabled'); else localStorage.setItem('magi_mode_enabled', prevMagi);
      if (prevMode === null) localStorage.removeItem('magi_reply_mode'); else localStorage.setItem('magi_reply_mode', prevMode);
    } catch (__) {}
    agentToast(tr('Could not save the mode.', 'モードを保存できませんでした。'));
  }
  renderAgentReplyMode();
}
function setAgentModeMenu(open) {
  var btn = document.getElementById('agent-mode'), pill = document.getElementById('agent-mode-pill'), menu = document.getElementById('agent-mode-menu');
  if (!btn || !menu) return false;
  var was = !menu.hidden;
  menu.hidden = !open; btn.setAttribute('aria-expanded', String(open));
  if (pill) pill.setAttribute('aria-expanded', String(open));
  if (open) (menu.querySelector('[aria-checked="true"]') || menu.querySelector('[data-mode]')).focus();
  return was;
}
function setupAgentReplyMode() {
  agentLog.addEventListener('click', function (event) {
    var starter = event.target.closest('.magi-starter');
    if (!starter || agentBusy || agentInput.disabled) return;
    var draft = agentInput.value.trim();
    var prompts = starter.closest('.magi-starters').querySelectorAll('.magi-starter-prompt');
    if (draft && !Array.from(prompts).some(function (prompt) { return prompt.textContent === draft; })) {
      agentToast(tr('Finish your draft first.', '先に入力中のメッセージを送るか、下書きを消してください。'));
      return;
    }
    agentInput.value = '';
    if (starter.dataset.starterMode) setAgentReplyMode(starter.dataset.starterMode);
    insertAgentDraft(starter.querySelector('.magi-starter-prompt').textContent);
  });
  var btn = document.getElementById('agent-mode'), pill = document.getElementById('agent-mode-pill'), menu = document.getElementById('agent-mode-menu');
  if (!btn || !menu) return;
  function focusModeTrigger(fallbackInput) {
    if (btn.offsetParent) btn.focus();
    else if (pill && !pill.hidden && pill.offsetParent) pill.focus();
    else if (fallbackInput && agentInput && agentInput.focus) agentInput.focus({ preventScroll: true });
  }
  btn.addEventListener('click', function () { setAgentModeMenu(menu.hidden); });
  if (pill) pill.addEventListener('click', function () { setAgentModeMenu(menu.hidden); });
  menu.addEventListener('click', function (e) {
    var item = e.target.closest('[data-mode]'); if (!item) return;
    if (agentMention(agentInput.value) || agentBareMention(agentInput.value)) { agentInput.value = agentInput.value.trimStart().replace(/^@\S+\s*/, ''); fitAgentInput(); }
    setAgentReplyMode(item.dataset.mode); setAgentModeMenu(false); focusModeTrigger(e.detail === 0);
  });
  menu.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { setAgentModeMenu(false); focusModeTrigger(true); return; }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    var items = Array.prototype.slice.call(menu.querySelectorAll('[data-mode]'));
    var next = items.indexOf(document.activeElement) + (e.key === 'ArrowDown' ? 1 : -1);
    e.preventDefault(); items[(next + items.length) % items.length].focus();
  });
  document.addEventListener('pointerdown', function (e) {
    if (!menu.hidden && !e.target.closest('#agent-mode-menu, #agent-mode, #agent-mode-pill')) setAgentModeMenu(false);
  });
  renderAgentReplyMode();
}
// AGENT_REPLY_MODE_END

// AGENT_RETHINK_BEGIN
// 回答を待つ間に打った文で考え直す。送信中の質問と、待つ間に入力欄へ書いた文・添付を1つの質問にまとめて送り直す（文は空行でつなぐ）。
// 1回の上限（本文1000字・画像 ATTACH_MAX 枚・ファイル AGENT_ATTACH_FILE_MAX 件・添付の文字の合計）を超えるなら
// まとめずに error を返す。呼び出し側はそのとき今の回答を止めず、入力も残す。トップページとアプリで同じ中身
var AGENT_RETHINK_TEXT_MAX = 1000;
function agentRethinkMerge(text, atts, draft, drafts) {
  var merged = [String(text || '').trim(), String(draft || '').trim()].filter(Boolean).join('\n\n');
  var all = (atts || []).concat(drafts || []);
  if (!merged && !all.length) return { error: 'empty' };
  if (merged.length > AGENT_RETHINK_TEXT_MAX) return { error: 'text' };
  var capacity = agentAttachCapacity(all, 'pdf');
  if (agentAttachCount(all, 'image') > ATTACH_MAX || capacity.fileSlots < 0 || capacity.textLeft < 0) return { error: 'attachments' };
  return { text: merged, atts: all };
}
// 考え直しの送り直しが送信前に止まったら（設定の確認の失敗など）、［もう一度］で隠した前の往復を見せ直す。
// 送れたときは、成功なら消え、失敗なら agentSend が見せ直すので、ここに来るのは送信前に止まったときだけ（トップページとアプリで同じ中身）
function agentRethinkSend(sending, mid) {
  if (!mid) return;
  Promise.resolve(sending).catch(function () {}).then(function () {
    if (agentBusy || agentPrivacyState.preparing) return; // さらに考え直しを送っている
    var els = agentRetryEls(mid);
    if (!els.some(function (el) { return el.hidden; })) return;
    els.forEach(function (el) { el.hidden = false; });
    syncRetryButtons();
  });
}
function agentRethinkError(code) {
  return code === 'text'
    ? tr('To rethink, keep the earlier question and your addition within 1,000 characters in total.', '考え直すには、送信中の質問と追加の文を合わせて1000文字以内にしてください。')
    : tr('To rethink, keep the attachments of the earlier question and your addition within the per-message limit.', '考え直すには、送信中の質問と追加の添付を合わせて1回の上限以内にしてください。');
}
// ［もう一度］の回答を待つ間に考え直すと、質問が変わる。前の往復を置き換えると、前の回答（再生成前の版を含む）が消える。
// そこで元の会話はそのまま保存に残し、前の質問の手前から新しい会話に分けて、まとめた質問を送る（質問の編集と同じ）。
// 一時チャットは保存しないので分けず、前の往復を見せ直して続きとして送る。入力欄のまとめた質問と添付は保つ。
// 戻り値は送り直しで置き換える回答の mid（前の往復が無ければ元の mid、残したなら null、分岐できなかったなら false）。トップページとアプリで同じ中身
function agentRethinkKeep(mid) {
  var pair = agentRetryPair(mid);
  if (!pair.length) return mid;
  agentRetryEls(mid).forEach(function (el) { el.hidden = false; });
  if (!agentTemporary()) {
    var text = agentInput.value, atts = attachments;
    agentInput.value = ''; attachments = [];
    var branched = startAgentBranch(agentHistory.indexOf(pair[0]));
    agentInput.value = text; attachments = atts; renderAttachTray(); fitAgentInput();
    if (!branched) { syncRetryButtons(); return false; }
  }
  syncRetryButtons();
  return null;
}
// AGENT_RETHINK_END

// 復元・設定の確認を待つ前に、送信した本文と回答モードを確定する。
// 待つ間の入力は次の下書き。添付を外したり確認質問の選択を変えたりしたら、再確認してもらう。
function agentSubmission(retry) {
  var fromInput = !retry || retry.rethink;
  var draftText = fromInput ? agentInput.value : retry.text;
  var text = retry ? (retry.rethink ? draftText.trim() : draftText) : agentClarifyAnswer(lastAgentTurn(), draftText.trim());
  var atts = fromInput ? attachments.slice() : retry.atts;
  return {
    draftText, text, atts, replyMode: retry?.mode || agentReplyMode(),
    changed() {
      return fromInput && (atts.length !== attachments.length || atts.some((a, i) => a !== attachments[i])
        || !retry && agentClarifyAnswer(lastAgentTurn(), draftText.trim()) !== text);
    }
  };
}

function sendAgentRetry(retry) { agentSend(null, retry); }

// While a reply is being generated the send button becomes a stop button (■). Pressing it drops the
// connection, and the Worker stops its remaining upstream calls too.
var AGENT_SEND_ICON = '<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>';
var AGENT_STOP_ICON = '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24"><rect x="5" y="5" width="14" height="14" rx="2" fill="currentColor"/></svg>';
function labelSendButton() {
  agentSendBtn.title = agentSendBtn.ariaLabel = agentSendBtn.dataset.stop ? (agentSendBtn.dataset.rethink ? tr('Send and rethink', '送信して考え直す') : tr('Stop', '停止')) : tr('Send', '送信');
}
function setAgentStopMode(on) {
  if (agentPrivacyState) queueMicrotask(syncAgentPrivacyUI);
  agentSendBtn.innerHTML = on ? AGENT_STOP_ICON : AGENT_SEND_ICON;
  agentSendBtn.dataset.stop = on ? '1' : '';
  labelSendButton();
  if (on) agentSendBtn.disabled = false;
  updateSendState();
}
// 回答を待つ間に入力欄へ文字・添付があれば、■の代わりに送信ボタンを出す（押すと考え直す。agentRethink）
function syncAgentRethinkButton(ready) {
  if (!agentSendBtn.dataset.stop) { agentSendBtn.dataset.rethink = ''; return; }
  var on = ready ? '1' : '';
  if (agentSendBtn.dataset.rethink === on) return;
  agentSendBtn.dataset.rethink = on;
  agentSendBtn.innerHTML = on ? AGENT_SEND_ICON : AGENT_STOP_ICON;
  labelSendButton();
}
function agentStop() {
  if (!agentCtrl) return;
  agentCtrl.userStopped = true;
  agentCtrl.abort();
}
// 回答を待つ間に打った文で考え直す（AGENT_RETHINK）。今の回答を止め、止めた送信の後始末の中で、
// 送信中の質問と入力欄の文・添付をまとめて送り直す（agentSend の末尾）。まとめると上限を超えるなら止めずに知らせる
function agentRethink() {
  var ctrl = agentCtrl;
  if (!agentBusy || !ctrl || !ctrl.sent || ctrl.rethink || agentPrivacyState.attachmentJobs) return;
  if (nativeInput && nativeInput.listening()) { nativeInput.finishVoice(); return; }
  if (!agentInput.value.trim() && !attachments.length) return;
  var merged = agentRethinkMerge(ctrl.sent.text, ctrl.sent.atts, agentInput.value, attachments);
  if (merged.error) { announceAgent(agentRethinkError(merged.error)); return; }
  ctrl.rethink = true;
  agentStop();
}
// 保存する回答の項目（トップページの agentReplyItem と同じ形。アプリは受信を引き継いだ native_request も持つ）
function agentReplyItem(r) {
  var item = { role: 'assistant', content: r.reply, thinkingSeconds: r.thinkingSeconds };
  if (r.closed) item.closed = true;
  else if (r.fact) { item.mode = 'fact'; item.sources = cleanAgentSources(r.sources, r.reply); }
  else if (r.fast) { item.mode = 'fast'; if (r.speaker) item.speaker = r.speaker; }
  else item.debate = r.debate;
  if (r.magi) { item.mode = 'magi'; item.magi = r.magi; }
  if (r.clarify) item.clarify = r.clarify;
  if (r.nativeRunId) item.native_request = r.nativeRunId;
  var speech = r.speech;
  if (speech.speech_sig && !r.closed && !r.clarify && r.completed) {
    item.speech_sig = speech.speech_sig;
    if (speech.speech_version === 2) { item.speech_version = 2; item.speech_mode = speech.speech_mode; }
    if (speech.speech_lang) item.speech_lang = speech.speech_lang;
  }
  item.mid = r.mid; item.at = Date.now(); item.reactions = r.reactions;
  if (r.promptReaction) item.prompt_reaction = r.promptReaction;
  return item;
}

// retry: ［もう一度］のときの { text, atts, mid（置き換える回答） }。入力欄には触れない。
// 古い往復は隠して、送る履歴からだけ外す。新しい回答が届いたら履歴からも消し、届かなければ見せ直す
// （途中で開き直す・会話を切り替えても、古い回答は保存した履歴に残る）。質問に retry_of を付けて保存するので、
// 送り直しの最中にアプリが閉じても、受信の復元（recovered）で同じように置き換える
async function agentSend(recovered, retry) {
      if (agentPrivacyState.preparing || agentPrivacyState.switching || agentTemporary() && agentPrivacyState.background) return;
      if (agentPrivacyState.attachmentJobs) return;
      if (agentBusy || agentClosed) return;
      var submitted = recovered ? null : agentSubmission(retry);
      var requestPrivacy = null, privacyGeneration = agentGen;
      agentPrivacyState.preparing = true; syncAgentPrivacyUI();
      // 保存した会話（IndexedDB）からの復元を待ってから送る。待たずに送ると、欠けた履歴で組み立てて保存分を上書きする
      if (typeof agentCurrentRestore !== 'undefined' && agentCurrentRestore) { // テストは agentSend だけを切り出して動かす
        await agentCurrentRestore;
        // 待つ間に会話を替えた・新しい会話にしたなら、その会話の送信として確認・送信を始めない
        if (privacyGeneration !== agentGen) { agentPrivacyState.preparing = false; syncAgentPrivacyUI(); return; }
      }
      try { requestPrivacy = recovered ? null : await agentPrivacyRequest(); }
      catch (error) {
        if (privacyGeneration !== agentGen) return;
        announceAgent(error && error.message === 'personalization_read_unavailable'
          ? tr('Could not read personalization settings, so nothing was sent. Your draft is kept. Check storage and try again.', 'パーソナライズ設定を読み込めないため送信しませんでした。入力は保持しています。保存先を確認して再試行してください。')
          : tr('This feature is unavailable. Your draft and settings are kept. Retry, or check this chat’s personalization setting.', 'この機能を確認できません。入力と設定は保持しています。再試行するか、このチャットのパーソナライズ設定を確認してください。'));
        return;
      }
      finally { agentPrivacyState.preparing = false; syncAgentPrivacyUI(); }
      if (privacyGeneration !== agentGen) return;

  if (agentSpeechPlayer) agentSpeechPlayer.stop();
  if (historyLoading || sharedLoading || agentBusy || agentClosed) return;
  // 音声入力中の送信は確定だけにする。保存列の復元は新規送信と区別する。
  if (!recovered && !retry && nativeInput && nativeInput.listening()) { nativeInput.finishVoice(); return; }
  var savedUser = recovered ? agentHistory.at(-1) : null;
  if (recovered && (!nativeConversation || !savedUser || savedUser.role !== 'user' || savedUser.native_request !== recovered.id)) return;
  if (submitted && submitted.changed()) { agentToast(tr('Attachments or answers changed. Review and send again.', '添付か回答が変わりました。確認してもう一度送信してください。')); return; }
  var draftText = recovered ? contentText(savedUser.content) : submitted.draftText;
  var text = recovered ? draftText : submitted.text;
  if (text === null) { announceAgent(document.documentElement.lang === 'ja' ? '回答全体を1000文字以内、その他を100文字以内にしてください。' : 'Keep the full answer within 1,000 characters and Other within 100.'); return; }
  if (!recovered && !retry && typeof agentStickyText === 'function') {
    // 続けて聞いている人格へは、宛先を足しても1000文字に収まる本文だけを送る。文字の無い送信（画像だけ）は宛先を付けられないので断る
    if (!text.trim() && agentStickySpeaker()) { agentToast(tr('Add a question for ' + agentStickySpeaker() + '.', agentStickySpeaker() + ' への質問を書いてください。')); return; }
    text = agentStickyText(text);
    if (text.length > 1000) { announceAgent(tr('Keep your message within 1,000 characters, including the persona name.', '人格名を含めて1000文字以内にしてください。')); return; }
  }
  // 復元は送信時の選択に従い、旧版の質問を個別対話として読み替えない。
  var directPersona = recovered ? savedUser.direct_persona : agentMention(text), speaker = null;
  var replyMode = recovered ? null : submitted.replyMode;
  var fastReply = recovered ? savedUser.reply_mode === 'fast' : !!directPersona || replyMode === 'fast';
  var requestMagiPanel = !fastReply && (recovered ? savedUser.magi_panel !== false : replyMode === 'vote');
  var atts = recovered ? contentImages(savedUser.content).map(function (p) { return { url: p.image_url.url, thumb: p.image_url.url, file: p.file }; })
    .concat(agentAttachDraftItems(savedUser.content)) : submitted.atts;
  if (!text && !atts.length) return;
  if (!recovered && agentBareMention(text)) { agentToast(tr('Add a question after the name.', '人格名のあとに質問を書いてください。')); return; }
  var retryOf = retry ? retry.mid : recovered && typeof savedUser.retry_of === 'string' ? savedUser.retry_of : null;
  agentRetryEls(retryOf).forEach(function (el) { el.hidden = true; });
  var sendHistory = function () { var pair = agentRetryPair(retryOf); return pair.length ? agentHistory.filter(function (it) { return pair.indexOf(it) < 0; }) : agentHistory; };
  var clarifyDraft = retry ? null : freezeAgentClarify();
  var startedAt = recovered ? recovered.startedAt : Date.now();
  setAgentSuggestion('');
  if (!retry || retry.rethink) {
    if (recovered || agentInput.value === draftText) { agentInput.value = ''; fitAgentInput(); }
    attachments = []; renderAttachTray();
  }
  // 送信は長辺1024、履歴に残すのはサムネ（端末のストレージを食い潰さないため）。添付ファイルの文字はどちらも同じ
  var partsOf = function (key) {
    return (text ? [{ type: 'text', text: text }] : []).concat(atts.map(function (a) {
      if (a.kind === 'attachment') return agentAttachPart(a);
      var part = { type: 'image_url', image_url: { url: a[key] } };
      if (key === 'thumb' && a.file) part.file = a.file;
      return part;
    }));
  };
  var sendContent = atts.length ? partsOf('url') : text;
  var storeContent = recovered ? savedUser.content : atts.length ? partsOf('thumb') : text;
  if (agentLog.children.length === 1 && agentLog.firstElementChild.classList.contains('agent-splash')) agentLog.innerHTML = '';
  agentClarifyPlaceholder(false);

  var sentAt = Date.now();
  var u = recovered ? agentLog.lastElementChild : agentUserEl(storeContent, sentAt);
  if (!recovered) { u.classList.add('fade-in'); agentLog.appendChild(u); markAgentStarted(); }

  var turn = document.createElement('div'); turn.className = 'fade-in agent-turn';
  var mid = recovered ? recovered.mid : genMid(); turn.dataset.mid = mid; pendingReactions[mid] = {};
  var nativeRunId = recovered ? recovered.id : !agentTemporary() && nativeConversation ? nativeConversation.id() : null;
  turn.innerHTML = fastReply ? '' : personaCardsHTML();
  var replyEl = document.createElement('div'); replyEl.className = 'agent-reply streaming';
  replyEl.innerHTML = '<span class="agent-who">✦ Shinya Takeda</span><span class="agent-reply-body"></span>' + replyBarHTML();
  turn.appendChild(replyEl);
  agentLog.appendChild(turn); agentScroll();
  var replyBody = replyEl.querySelector('.agent-reply-body');
  var thinking = startMagiThinking(replyEl.querySelector('.agent-who'), startedAt);

  var userItem = recovered ? savedUser : { role: 'user', content: storeContent, at: sentAt, ...(nativeRunId ? { native_request: nativeRunId, magi_panel: requestMagiPanel } : {}), ...(nativeRunId && fastReply ? { reply_mode: 'fast' } : {}), ...(nativeRunId && directPersona ? { direct_persona: directPersona } : {}), ...(retryOf ? { retry_of: retryOf } : {}) };
  if (!recovered) agentHistory.push(userItem);
  safeStore('magi_current_history', agentHistory);
  syncRetryButtons();
  if (!recovered && nativeHistory && nativeHistory.active) atts.forEach(function (a) { if (a.file) nativeHistory.releaseImage(a.file); });

  // 回答を待つ間も入力欄は開けておく（打った文で考え直せる。agentRethink）
  agentBusy = true;
  setAgentStopMode(true);
  var reply = '', errored = false, timedOut = false, suggestion = '', completed = false, sitePages = null, classified = false, promptReaction = null, memoryLearned = null;
      var magiMeta = null, magiView = null, integratedEnd = false, magiRetained = false;
      var closedReply = false, factReply = false, replySources = null, clarifyReply = null, speechMeta = {};
      var sendId = ++agentSendSequence;
  var debateData = {};
  AGENT_PERSONAS.forEach(function (p) { debateData[p.codename] = { round1: '…', round2: '…', followups: [] }; });

  var ctrl = new AbortController();
  ctrl.sent = { text: text, atts: atts }; // 考え直すときに、入力欄の文とまとめる元（agentRethink）
  if (!nativeRunId) ctrl.pendingUser = userItem; // Web/PWA は回答前に会話を離れるとき未回答のユーザー発言を巻き戻す
  var conversationId = ensureAgentConversation();
  var gen = agentGen; agentCtrl = ctrl;

  var dropped = function () { return gen !== agentGen || conversationId !== currentSessionId || sendId !== agentSendSequence; };
      const streamWatch = nativeRunId && nativeConversation ? nativeConversation.watch() : createMagiStreamWatch(ctrl, startedAt, {
        alive: () => !dropped(), timeout: () => { timedOut = true; },
        notice: visible => magiStreamNotice(replyEl, visible, document.documentElement.lang === 'ja'),
        replaying: () => { agentSendBtn.title = agentSendBtn.ariaLabel = document.documentElement.lang === 'ja' ? 'すぐに全部表示' : 'Show all now'; },
      });
      // MAGI_SEND_BEGIN
      function isMagiJa() { return document.documentElement.lang === 'ja'; }
      function presentMagiReply() { if (!dropped() && magiView && magiView.ready()) { replyBody.textContent = reply; if (reply.trim()) thinking.finish(); } }
      function keepMagi() {
        if (!magiMeta || !magiMeta.result || dropped()) return false;
        turn.querySelectorAll('.persona-card.thinking').forEach(function (c) { c.classList.remove('thinking'); });
        magiRetained = true; magiMeta.reason_missing = !integratedEnd; if (magiView) magiView.finish();
        if (!integratedEnd) { reply = magiSummary(magiMeta, isMagiJa()); magiMissing(turn, isMagiJa()); } else replyBody.textContent = reply;
        return true;
      }
      // parser の同期 flush が済んでから、表示の演出も最終状態へ進める。
      ctrl.signal.addEventListener('abort', function () {
        Promise.resolve().then(function () {
          if (magiView) { if (dropped()) magiView.dispose(); else magiView.finish(); }
          if (!completed) thinking.cancel();
        });
      }, { once: true });
      // MAGI_SEND_END

  try {
    if (dropped()) return;
    if (ctrl.signal.aborted) throw new DOMException('stopped', 'AbortError');
    var theme = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
    var history = sendHistory();
    var outbound = prepareAgentMessages(history, sendContent);
    var deviceLocation = !recovered ? await locationForMessage(ctrl.signal, turn) : null;
    if (dropped() || ctrl.signal.aborted) throw new DOMException('stopped', 'AbortError');
    var requestBody = JSON.stringify(Object.assign({ messages: outbound, theme, suggest: true, site_pages: true, page: 'app', adaptive_debate: true, rich_reply: true, code_blocks: true, prompt_reaction: true, prompt_reaction_open: true, location_enabled: locationServiceEnabled() }, typeof agentTitleManual !== 'undefined' && agentTitleManual ? { title: false } : {}, fastReply ? { reply_mode: 'fast' } : {}, directPersona ? { direct_persona: directPersona } : {}, conversationStorageFields(conversationId), locationServiceEnabled() && deviceLocation ? { device_location: deviceLocation } : {}, classificationFields(history, agentReplyLanguage, isJa() ? 'ja' : 'en', 'chat', requestMagiPanel), nativeAndroid && agentShared ? { shared: agentShared } : {}, requestPrivacy || {}));
    if (nativeRunId && nativeConversation && !recovered) { syncCurrentToSaved(); await nativeHistory.flush(); }
    if (dropped() || ctrl.signal.aborted) throw new DOMException('stopped', 'AbortError');
    var res = nativeRunId && nativeConversation ? await nativeConversation.open(requestBody, { id: nativeRunId, sessionId: conversationId, mid: mid, title: agentTitle || text.slice(0, 80), ctrl: ctrl, resume: !!recovered }) : await openAgentChat(AGENT_API, requestBody, ctrl.signal); // Android はネイティブ受信の SSE のまま、ブラウザは WebSocket（読み上げ設計§6.3）
    if (dropped()) return;
    if (!res.ok || !res.body) {
      var raw = await res.text().catch(function () { return ''; });
      if (dropped()) return;
      var env = null; try { env = JSON.parse(raw).error; } catch (_) { }
      if (!env) env = { message: ('HTTP ' + res.status + ' ' + (res.statusText || '')).trim(), code: 'http_' + res.status };
      console.error('[agent] request failed', AGENT_API, res.status, requestPrivacy ? 'privacy_request' : raw.slice(0, 800));
      turn.remove(); renderAgentError(env); errored = true;
    } else {
      await parseSSE(res.body, {
        privacy: agentPrivacyExpected(requestPrivacy), replyLanguage: agentReplyLanguage, magiPanel: requestMagiPanel, signal: ctrl.signal, streamWatch, alive: () => !dropped(),
            // MAGI_EVENTS_BEGIN
            motion: function (d) {
              if (dropped()) return;
              if (!d.votable) { magiMeta = { motion: '', votable: false, reason: d.reason }; magiDismiss(turn, d.reason, isMagiJa()); return; }
              magiMeta = { motion: d.text };
              magiView = createMagiView(turn, { ja: isMagiJa(), id: mid, log: agentLog, alive: function () { return !dropped(); }, announce: announceAgent, explain: presentMagiReply });
              magiView.push('motion', d); magiView.start();
            },
            verdict: function (d) { if (dropped()) return; magiMeta = Object.assign({}, d, { motion: magiMeta.motion, reason_missing: false }); magiView.push('verdict', d); },
            integrated_end: function () { if (!dropped()) integratedEnd = true; },
            closed: function () { if (!dropped()) { closedReply = true; turn.querySelector('.agent-personas')?.remove(); } },
            // MAGI_EVENTS_END
        classification: function (d) { if (!dropped()) { classified = true; saveAgentLanguage(d.reply_language, !nativeRunId); factReply = d.mode === "fact";
              if (directPersona && d.speaker === directPersona && !factReply) {
                speaker = directPersona; replyEl.querySelector('.agent-who').firstChild.nodeValue = '⬡ ' + speaker;
                var rb = replyEl.querySelector('.reply-bar'); if (rb) rb.dataset.target = speaker;
              }
              if (factReply) turn.querySelector(".agent-personas")?.remove(); } },
        title: function (d) { if (d && d.text && !dropped() && !(typeof agentTitleManual !== 'undefined' && agentTitleManual)) setAgentTitle(d.text); },

        persona: function (d) {
          if (dropped()) return;
          var cn = (window.CSS && CSS.escape) ? CSS.escape(d.codename) : d.codename;
          var card = turn.querySelector('.persona-card[data-codename="' + cn + '"]');
          if (!card) return;
          var slot = card.querySelector('.persona-round[data-round="' + (Number(d.round) || 1) + '"]');
          if (slot) { slot.hidden = false; slot.querySelector('.persona-text').textContent = magiBody(d.text, d.vote, isMagiJa()); }
          if (d.round >= 2 || d.absent) card.classList.remove('thinking');
          if (classified && d.absent && d.round === 1) card.querySelector('.persona-round[data-round="2"]')?.remove();
          if (!magiView) agentScroll();
          var deb = debateData[d.codename];
          if (!deb) return;
          var later = d.round >= 3, key = later ? 'text' : d.round === 2 ? 'round2' : 'round1';
          var record = later ? deb.followups.find(function (x) { return x.round === d.round; }) : deb;
          if (record) { record[key] = d.text; if (magiView) record[later ? 'vote' : key + 'Vote'] = d.vote; }
          if (magiView) { magiBadge(turn, d, isMagiJa()); magiView.push('persona', d); }
        },
        // 統合人格が聞き返した（第3回以降）。問いを向けた人格のカードに枠を足し、考え中に戻す
        ask: function (d) {
          if (dropped() || !d || !Array.isArray(d.questions)) return;
          d.questions.forEach(function (q) {
            var qcn = (window.CSS && CSS.escape) ? CSS.escape(q.codename) : q.codename;
            var qcard = turn.querySelector('.persona-card[data-codename="' + qcn + '"]');
            var deb = debateData[q.codename];
            if (!qcard || !deb) return;
            var f = { round: Number(d.round) || 0, ask: String(q.text || ''), text: '…' };
            deb.followups.push(f);
            qcard.querySelector('.reaction-bar').insertAdjacentHTML('beforebegin', followupHTML(f));
            qcard.classList.add('thinking');
          });
          if (magiView) magiView.push('ask', d); else agentScroll();
        },
        clarify: function (d) { if (!dropped()) { clarifyReply = cleanAgentClarify(d); reply = agentClarifyText(clarifyReply); thinking.finish(); } },
        integrated: function (d) {
              if (dropped()) return;
              turn.querySelectorAll('.persona-card.thinking').forEach(function (c) { c.classList.remove('thinking'); });
              reply += d.delta || '';
              if (magiView) { presentMagiReply(); if (magiView.ready()) magiView.explanationChanged(); }
              else { if (reply.trim()) thinking.finish(); renderAgentRichSoon(replyBody, reply, isJa()); agentScroll(); }
            },
            error: function (d) {
              if (dropped()) return; errored = true;
              if (keepMagi()) return;
              thinking.cancel(); turn.querySelectorAll('.persona-card.thinking').forEach(function (c) { c.classList.remove('thinking'); });
              replyEl.remove(); renderAgentError(d);
            },
            // 次の質問の予測。答えが最後まで届いたときだけ、下で入力欄に出す
        suggest: function (d) { suggestion = (d && typeof d.text === 'string') ? d.text : ''; },
        // 覚える候補（AGENT_MEMORY）。回答が最後まで届いたときだけ、下で端末の記憶に足す
        memory: function (d) { if (!dropped()) memoryLearned = d; },
        // 統合人格がプロンプトに付けた絵文字（話題に合わせて一覧の外からも選ぶ。絵文字1つだけ受け付ける）。届いた瞬間に吹き出しの角へ弾ませて出す
        prompt_reaction: function (d) {
          var em = d && agentEmojiValid(d.emoji) ? d.emoji : null;
          if (!em || dropped()) return;
          promptReaction = em; agentReactionBadge(u, 'prompt-reaction', em, true, tr('Reaction from Shinya Takeda', 'Shinya Takeda のリアクション'));
        },
        // 判断の分かれ目（統合人格が答えの最後の印に書いたもの。比較の欄に出す）
        pages: function (d) { if (!dropped()) sitePages = d; },
        sources: function (d) { if (!dropped()) replySources = d; },
        // 読み上げの署名（読み上げ設計§5.2）。Worker が書いた回答の本文に対するもので、履歴に保存する
        speech: function (d) { if (!dropped()) speechMeta = cleanAgentSpeechEvent(d, requestPrivacy && requestPrivacy.conversation_mode); },
        done: function () { completed = true; streamWatch.finish(); },
      });
          if (magiView && completed && !errored && !dropped()) await magiView.wait();
      if (!dropped() && !errored && (!completed || !reply.trim())) {
        errored = true; if (!keepMagi()) turn.remove();
        if (!magiRetained) renderAgentError({ message: tr('The complete reply was not received. Please try again.', '回答を最後まで受け取れませんでした。もう一度お試しください。'), code: 'incomplete_reply' });
      }
    }
  } catch (err) {
    errored = true;
    if (err.code === 'timeout') timedOut = true;
    if (dropped()) return;
    if (!keepMagi()) turn.remove();
    // Stopped with the stop button: no error; the question goes back into the input below.
    if (!magiRetained && !ctrl.userStopped) {
      if (timedOut || err.name === 'AbortError') { renderAgentError({ message: tr('Request timed out. Please try again.', 'リクエストがタイムアウトしました。もう一度お試しください。'), code: 'timeout' }); }
      else if (err.code === 'interrupted') { renderAgentError({ message: document.documentElement.lang === 'ja' ? '前の接続が終了し、回答を受け取れませんでした。質問を確認して再送してください。' : 'The previous connection ended before the reply was received. Review your question and send it again.', code: 'interrupted' }); }
      else { console.error('[agent] fetch failed', AGENT_API, requestPrivacy ? 'privacy_request' : err); renderAgentError({ message: tr('Could not receive the reply. Check your connection and try again.', '回答を受け取れませんでした。接続を確認して、もう一度お試しください。'), code: 'network_error' }); }
    }
  } finally {
    if (nativeConversation && nativeRunId && (!completed || errored || dropped())) await nativeConversation.cancel(nativeRunId).catch(function () {});
    streamWatch.finish();
    if (magiView) magiView.dispose();
    if (!completed || errored || dropped()) thinking.cancel();
    if (agentCtrl === ctrl) agentCtrl = null;
    // A dropped request restores the button too, unless a newer send has already taken it over.
    if (!dropped() || !agentBusy) setAgentStopMode(false);
    if (dropped()) delete pendingReactions[mid];
    if (!dropped()) {
      // 送信中は回答の操作列を隠している。外すと列の高さだけ末尾が伸びるので、末尾を見ていたら末尾が見えたままになるよう合わせる
      // （合わせないと、続く入力欄の2段化で末尾から24px以内の判定を外れ、回答の末尾が入力欄の下に隠れる）
      var tailGap = agentLog.scrollHeight - agentLog.clientHeight - agentLog.scrollTop;
      replyEl.classList.remove('streaming');
      if (tailGap < 24) agentLog.scrollTo({ top: agentLog.scrollHeight - agentLog.clientHeight - tailGap, behavior: 'instant' });
      agentBusy = false;
      loadUsage();
      // 短い返しで閉じる会話は、下の closeAgentConversation が閉じる。ここで開けてフォーカスすると
      // スマホでキーボードが一瞬開く
      if (!(closedReply && completed && !errored)) { setAgentControlsEnabled(true); if (!document.hidden) agentInput.focus({ preventScroll: true }); }
    }
  }
  if (dropped()) return; // 予約したリアクションは finally で消してある
  // 考え直しは、停止時に採決や完成済みの回答を残す処理より先に扱う。受信を復元した質問も送り直せる。
  var rethink = ctrl.rethink && !agentClosed ? agentRethinkMerge(text, atts, agentInput.value, attachments) : null;
  // 送り直しは、モードを選んだ再生成ならそのモードのまま（入力欄のモードに戻さない）
  // 受信を復元した送信には retry が無いので、保存した送信時のモード（reply_mode・magi_panel から決めたもの）を引き継ぐ
  var sentMode = retry && retry.mode || (recovered ? (fastReply ? 'fast' : requestMagiPanel ? 'vote' : 'debate') : undefined);
  var rethinkNext = rethink && !rethink.error ? { rethink: true, mid: retryOf, mode: sentMode } : null;
  if (!rethinkNext && (completed && reply.trim() && !errored || magiRetained)) {
    renderAgentPages(replyEl, sitePages);
    if (!magiView) renderAgentRich(replyBody, reply, replySources, document.documentElement.lang === "ja");
    if (!magiView) announceAgent(tr('MAGI replied. ', 'MAGIが回答しました。') + agentRichPlain(reply));
    // この送信だけのオブジェクトで、ストリーム終了後は更新しないので、そのまま保存する。
    Object.keys(debateData).forEach(function (cn) { if (debateData[cn].round2 === '…') delete debateData[cn].round2; });
    if (closedReply) closeAgentConversation(turn);
    if (clarifyReply) { renderAgentClarify(turn, clarifyReply, true); replyEl.querySelector('.reaction-bar')?.remove(); }
    var previousPair = retryOf ? agentRetryPair(retryOf) : [];
    if (retryOf) { agentHistory = sendHistory(); agentRetryEls(retryOf).forEach(function (el) { el.remove(); }); delete userItem.retry_of; }
    agentHistory.push(agentReplyItem({
      reply: reply, thinkingSeconds: thinking.finish(), closed: closedReply, fact: factReply, fast: fastReply, speaker: speaker, sources: replySources, debate: debateData,
      magi: magiMeta, clarify: clarifyReply, nativeRunId: nativeRunId, speech: speechMeta, completed: completed, mid: mid,
      reactions: pendingReactions[mid] || {}, promptReaction: promptReaction,
    }));
    if (previousPair.length) {
      keepAgentAnswer(previousPair, agentHistory.at(-2), agentHistory.at(-1));
      var restoredPrompt = agentHistory.at(-2)?.reactions?.prompt, promptBar = u && u.querySelector('.reaction-bar');
      if (promptBar && restoredPrompt && typeof agentRatingOf === 'function' && agentRatingOf(restoredPrompt) && typeof showRating === 'function') {
        showRating(promptBar, agentRatingOf(restoredPrompt));
      }
    }
    delete pendingReactions[mid];
    // 受信復元のattsは保存用サムネイルなので、画像の再送には使わない。
    agentLastSend = !recovered && atts.length ? { mid: mid, atts: atts } : null;
    setupReplyBar(turn, agentHistory[agentHistory.length - 1]);
    syncRetryButtons(); refreshReplyTimes();
    refreshSpeechFeature();
    safeStore('magi_current_history', agentHistory);
    syncCurrentToSaved();
    updateAgentActionButtons();
    setAgentSuggestion(completed && !clarifyReply && !closedReply && !magiMeta?.reason_missing ? suggestion : '');
    if (completed && !errored && memoryLearned && !clarifyReply && !closedReply && agentLearnMemory(memoryLearned)) agentToast(tr('Memory updated.', '記憶を更新しました'));
    // 回答のあとは、入力欄の表示を次の送信の宛先に合わせる（個別対話なら続けて聞く人格、事実の回答などで終わったら元のモード）
    if (typeof renderAgentReplyMode === 'function' && typeof document !== 'undefined' && typeof document.getElementById === 'function') renderAgentReplyMode();
    // 討議を展開したまま開閉ボタンや各人格の操作が増えても、末尾を見ていた人だけ追従する。
    if (tailGap < 24) agentLog.scrollTo({ top: agentLog.scrollHeight - agentLog.clientHeight - tailGap, behavior: 'instant' });
    if (completed && !errored) agentNotifyWebReply();
  } else {
    // 考え直す（agentRethink）なら、送信中の質問と入力欄の文・添付をまとめて、この後すぐ送り直す。
    // ［もう一度］の送り直しなら置き換える回答もそのまま引き継ぐ。まとめられないときは通常の停止と同じに戻す
    thinking.cancel(); turn.remove(); u.remove(); delete pendingReactions[mid]; // 経過秒数の更新も止める（演出を待つ間に考え直すと finally では止まらない）
    markAgentStarted(); // 最初の発言だったなら、会話を始めた時刻の行も消す（残すとスプラッシュも戻らない）
    // 中断・通信失敗でも、質問と画像を入力欄へ戻す。待つ間に打った文・添付があれば、質問の後ろにつなぐ（1回の上限を超えるなら打った方だけを残す）
    var sentText = clarifyDraft ? draftText : text;
    var back = rethinkNext ? rethink : !retry || retry.rethink
      ? (agentInput.value.trim() || attachments.length ? agentRethinkMerge(sentText, atts, agentInput.value, attachments) : { text: sentText, atts: atts }) : null;
    if (back && back.error) back = null;
    // 送信時に手放した画像は、質問を履歴から外して保存する前に持ち直す（外した後の片付けで消さない）
    if (back && nativeHistory && nativeHistory.active) atts.forEach(function (a) { if (a.file) nativeHistory.retainImage(a.file); });
    if (rethinkNext) {
      var lastItem = agentHistory[agentHistory.length - 1];
      if (lastItem && lastItem.role === 'user' && lastItem.content === storeContent) agentHistory.pop();
      syncRetryButtons(); safeStore('magi_current_history', agentHistory);
      // まとめた質問は入力欄に置く。待つ間に別の送信が始まっても、まとめた質問は入力欄に残る
      agentInput.value = back.text; attachments = back.atts; renderAttachTray(); fitAgentInput();
      // 復元中の画像は保存用サムネイルなので、元画像を開き直してから送る。後始末の間に別の送信を始めない。
      sharedLoading = true;
      try {
        if (recovered && back.atts.some(function (a) { return a.file; })) {
          var rethinkImages = await restoreNativeRequestImages(back.atts);
          if (dropped()) return;
          if (attachments === back.atts) { attachments = rethinkImages; renderAttachTray(); }
        }
        if (nativeConversation && nativeRunId) { try { await nativeHistory.flush(); await nativeConversation.acknowledge(nativeRunId); } catch (_) { } }
      } finally { if (!dropped()) sharedLoading = false; }
      if (dropped()) return;
      // ［もう一度］の前の往復は置き換えずに残す（agentRethinkKeep。保存した会話は分けて残す）。分けると世代が進むので、上の後始末の後で呼ぶ
      var keptMid = agentRethinkKeep(retryOf);
      if (keptMid === false) { if (agentHistory.length) safeStore('magi_current_history', agentHistory); return; }
      rethinkNext.mid = keptMid;
      if (agentHistory.length) safeStore('magi_current_history', agentHistory);
      agentRethinkSend(agentSend(undefined, rethinkNext), rethinkNext.mid); return;
    }
    var last = agentHistory[agentHistory.length - 1];
    if (last && last.role === 'user' && last.content === storeContent) agentHistory.pop();
    // ［もう一度］が届かなければ前の往復を見せ直す（質問は入力欄に戻さない）。最後の回答の［もう一度］も出し直す
    agentRetryEls(retryOf).forEach(function (el) { el.hidden = false; });
    syncRetryButtons();
    // 初回の送信の失敗。分類などで仮保存した保存済みの会話も消す（syncCurrentToSaved は空の履歴を書かない）
    if (!agentHistory.length && !agentTemporary() && currentSessionId) { writeSavedSessions(readSavedSessions().filter(function (s) { return s.id !== currentSessionId; })); renderSavedSessionsList(); }
    safeStore('magi_current_history', agentHistory); syncCurrentToSaved(); updateAgentActionButtons();
    if (back) { agentInput.value = back.text; attachments = back.atts; renderAttachTray(); fitAgentInput(); }
    restoreAgentClarify(clarifyDraft);
    if (recovered && attachments === atts && atts.some(function (a) { return a.file; })) {
      sharedLoading = true;
      var restored = await restoreNativeRequestImages(atts);
      if (!dropped()) {
        sharedLoading = false;
        if (attachments === atts) { attachments = restored; renderAttachTray(); }
      }
    }
  }
  if (nativeConversation && nativeRunId) {
    try { await nativeHistory.flush(); await nativeConversation.acknowledge(nativeRunId); }
    catch (_) { announceAgent(tr('Could not finish saving the reply. Reopen MAGI to recover it.', '保存を完了できませんでした。開き直すと受信データから復元します。')); }
  }
}

async function restoreNativeRequestImages(items) {
  var restored = [];
  for (var item of items) {
    if (!item.file) { restored.push(item); continue; }
    try {
      if (!/^[a-f0-9]{64}\.(?:jpg|png|gif|webp|heic|heif|avif)$/.test(item.file)) throw new Error('invalid_image');
      var raw = await window.Capacitor.Plugins.Filesystem.readFile({ directory: 'DATA', path: 'magi/images/' + item.file });
      var bytes = Uint8Array.from(atob(raw.data), function (ch) { return ch.charCodeAt(0); });
      var img = await loadImageFile(new Blob([bytes], { type: 'image/' + item.file.split('.').pop().replace('jpg', 'jpeg') }));
      restored.push({ url: downscaleImage(img, ATTACH_SEND_DIM, 0.82), thumb: item.thumb, file: item.file });
    } catch (_) { restored.push(item); announceAgent(tr('Could not reopen an original image; the saved preview is available.', '元画像を開けないため、保存したプレビューを使います。')); }
  }
  return restored;
}

// ---- Reaction network -------------------------------------------------------
function getReactionContext(bar) {
  var target = bar.getAttribute('data-target');
  var turn = bar.closest('.agent-turn');
  var userEl = turn && turn.previousElementSibling;
  // 質問は送った本文から取る。吹き出しの textContent だと添付の拡張子・名前が区切りなしで本文に付く
  var request = (userEl && userEl.classList.contains('agent-user')) ? (userEl.agentContent != null ? contentText(userEl.agentContent) : userEl.textContent).trim() : '';
  var response = '';
  if (target === 'integrated' || bar.classList.contains('reply-bar')) {
    var body = turn && turn.querySelector('.agent-reply-body');
    // 答えは保存した本文（Markdown のまま。出典の番号は差し込む）。表を描いた後の textContent はセルの区切りが消える
    var replyItem = agentItemFor(bar), replySrc = replyItem && replyItem.sources ? cleanAgentSources(replyItem.sources, replyItem.content) : null;
    response = replyItem && typeof replyItem.content === 'string' ? (replySrc ? agentCitedText(replyItem.content, replySrc.marks) : replyItem.content).trim() : body ? body.textContent.trim() : '';
  } else {
    var card = bar.closest('.persona-card');
    // いちばん新しい回の意見（届いていない回は飛ばす。無ければ初回）
    if (card) {
      var texts = Array.prototype.map.call(card.querySelectorAll('.persona-round:not([hidden]) .persona-text'), function (el) { return el.textContent.trim(); });
      response = texts.slice(1).reverse().filter(function (t) { return t && t !== '…'; })[0] || texts[0] || '';
    }
  }
  return { target: target, request: request, response: response };
}
async function sendReaction(target, reaction, request, response) {
  if (agentTemporary()) return null;
  if (!response) return undefined;
  // 取り消し・付け替えはこの完了を待つので、応答が来なくても期限で打ち切って未登録として扱う。
  // 打ち切った後にサーバーへ届いていた登録はトークンが無く消せない（通信が途中で切れたときと同じ）
  const j = await postReaction({ target, reaction, request, response }, false);
  return j && j.id && typeof j.delete_token === 'string' ? { id: j.id, delete_token: j.delete_token } : undefined;
}
// トークンを持たない旧データは、連番だけでの削除を試みない。取り消しは画面を閉じても届くよう keepalive で送る
async function deleteReaction(target, receipt) {
  if (!receipt || !receipt.id || !receipt.delete_token) return true;
  const j = await postReaction({ op: 'remove', target, id: receipt.id, delete_token: receipt.delete_token }, true);
  return !!j && j.ok === true;
}
// リアクションの POST。10秒（本文の読み取りまで）で打ち切る。返すのは 2xx の JSON だけで、失敗・時間切れ・壊れた本文は null
async function postReaction(body, keepalive) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const res = await fetch(REACT_API, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), keepalive, signal: ctrl.signal });
    return res.ok ? await res.json() : null;
  } catch (_) { return null; }
  finally { clearTimeout(timer); }
}
// 登録の識別子は保存し、通信中のPromiseだけをメモリに持つ。復元した同じ評価からも完了を待てる。
const reactionRegistrations = new Map();
const reactionRemovals = new WeakSet();
function reactionOwner(bar) {
  var turn = bar.closest('.agent-turn');
  return { sessionId: currentSessionId, mid: turn && turn.dataset.mid };
}
function persistOwnedReaction(owner, target, cell, remove) {
  if (!owner.sessionId || !owner.mid) return false;
  var matched = false;
  function same(value) {
    return value && (value === cell || cell.registration_id && value.registration_id === cell.registration_id
      || cell.id && value.id === cell.id && value.delete_token === cell.delete_token);
  }
  function update(item) {
    if (item.role !== 'assistant' || item.mid !== owner.mid || !same(item.reactions && item.reactions[target])) return item;
    matched = true;
    var reactions = item.reactions;
    if (remove) delete reactions[target]; else reactions[target] = cell;
    return Object.assign({}, item, { reactions: reactions });
  }
  if (!agentTemporary() && currentSessionId === owner.sessionId) {
    agentHistory = agentHistory.map(update);
    var pending = pendingReactions[owner.mid];
    if (!matched && pending && same(pending[target])) {
      matched = true;
      if (remove) delete pending[target]; else pending[target] = cell;
    }
    if (matched) persistReactions();
    return matched;
  }
  // 別の会話や一時チャットを開いていても、元の会話だけを更新する。削除済みなら復活させない。
  var sessions = agentStoredSessions().map(function (session) {
    if (session.id !== owner.sessionId) return session;
    var history = session.history.map(update);
    return matched ? Object.assign({}, session, { history: history }) : session;
  });
  if (matched) agentNormalStorage(function () {
    if (typeof nativeHistory !== 'undefined' && nativeHistory && nativeHistory.active) nativeHistory.setSessions(sessions);
    else safeStore('magi_saved_sessions', sessions);
  });
  return matched;
}
function registerReaction(bar, target, em, ctx) {
  const store = reactionStoreFor(bar), owner = reactionOwner(bar);
  const cell = { em, registration_id: genMid() };
  if (store) { store[target] = cell; persistReactions(); }
  const pending = sendReaction(target, em, ctx.request, ctx.response).then(async receipt => {
    if (!receipt) return;
    cell.id = receipt.id; cell.delete_token = receipt.delete_token;
    var saved = false;
    try { saved = persistOwnedReaction(owner, target, cell, false); } catch (_) {}
    if (!saved) await deleteReaction(target, receipt);
    return receipt;
  }).finally(() => reactionRegistrations.delete(cell.registration_id));
  reactionRegistrations.set(cell.registration_id, pending);
}
async function unregisterReaction(bar, target) {
  const store = reactionStoreFor(bar), owner = reactionOwner(bar);
  const receipt = store && store[target];
  if (!receipt) return true;
  if (typeof receipt === 'object') {
    if (reactionRemovals.has(receipt)) return false;
    reactionRemovals.add(receipt);
  }
  try {
    var registered = await reactionRegistrations.get(receipt.registration_id);
    if (registered) { receipt.id = registered.id; receipt.delete_token = registered.delete_token; }
    if (!await deleteReaction(target, receipt)) return false;
    persistOwnedReaction(owner, target, receipt, true);
    if (store[target] === receipt) delete store[target];
    return true;
  } finally { if (typeof receipt === 'object') reactionRemovals.delete(receipt); }
}
// 連打しても元の中身は最初の1回だけ退避する（2回目に '✓' を退避すると、元のアイコンに戻らなくなる）
function flashReactBtn(btn, sym) {
  if (btn.flashOrig === undefined) btn.flashOrig = btn.innerHTML;
  clearTimeout(btn.flashTimer);
  btn.innerHTML = sym;
  btn.flashTimer = setTimeout(function () { btn.innerHTML = btn.flashOrig; btn.flashOrig = undefined; }, 1200);
}

// ---- Click delegation -------------------------------------------------------
agentLog.addEventListener('click', function (e) {
  var codeCopy = e.target.closest('.md-code-copy');
  if (codeCopy) {
    var codeEl = codeCopy.closest('.md-code')?.querySelector('pre code');
    if (codeEl && navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(codeEl.textContent || '').then(function () {
        codeCopy.textContent = isJa() ? '✓ コピー済み' : '✓ Copied';
        clearTimeout(codeCopy._copyTimer);
        codeCopy._copyTimer = setTimeout(function () { codeCopy.textContent = isJa() ? 'コピー' : 'Copy'; }, 1400);
      }).catch(function () { agentToast(tr('Could not copy.', 'コピーできませんでした。')); });
    } else if (codeEl) {
      agentToast(tr('Could not copy.', 'コピーできませんでした。'));
    }
    return;
  }
  if (e.target.closest('[data-install-agent]')) { showInstallPanel(); return; }
  // スプラッシュの版番号から更新履歴を開く
  if (e.target.closest('#btn-versions-agent')) { e.preventDefault(); showVersionInfoPanel(); return; }
  // splash persona node
  var node = e.target.closest('.magi-node');
  if (node) {
    var splash = node.closest('.agent-splash'); if (!splash) return;
    var desc = splash.querySelector('.magi-desc');
    var wasActive = node.classList.contains('active');
    splash.querySelectorAll('.magi-node').forEach(function (n) { n.classList.remove('active'); });
    if (wasActive) { desc.classList.add('hidden'); return; }
    var p = AGENT_PERSONAS.concat([AGENT_SYNTH]).find(function (x) { return x.codename === node.dataset.codename; });
    node.classList.add('active');
    desc.innerHTML = personaDescHTML(p);
    desc.classList.remove('hidden');
    // fetch the LLM names if not loaded yet, then redraw if the same persona is still open
    if (!agentModels || Date.now() >= agentModelsExpires) loadAgentModels().then(function () { if (node.classList.contains('active')) desc.innerHTML = personaDescHTML(p); });
    return;
  }
  // リアクションのメニューから絵文字を選ぶ（＋ はほかの絵文字を開くだけ）
  var pick = e.target.closest('.rate-pop button');
  if (pick) {
    if (pick.dataset.more) { e.stopPropagation(); toggleReactionMore(pick); return; }
    var bar = pick.closest('.reaction-bar');
    closeRatePops(true);
    rateReply(bar, pick.dataset.rate);
    return;
  }
  var btn = e.target.closest('.react-btn');
  if (!btn) return;
  var bar2 = btn.closest('.reaction-bar');
  var act = btn.getAttribute('data-act');
  if (agentTemporary() && ['rate','share'].includes(act)) return;

  if (act === 'rate') { openRatePop(btn, bar2); return; }
  if (act === 'retry') { var retry = agentRetryFor(btn); if (retry) sendAgentRetry(retry); return; }
  if (act === 'speak' || act === 'share' || act === 'sources') {
    var item = agentItemFor(bar2);
    if (!item) return;
    if (act === 'speak') { if (item.speech_sig) agentSpeech().toggle(btn, item.content, item.speech_sig, item.speech_lang || null, item.speech_version === 2 ? { sig_version: 2, conversation_mode: item.speech_mode } : {}); }
    else if (act === 'share') shareAgentReply(btn, bar2, item);
    else showAgentSourcesSheet(btn, item);
    return;
  }
  if (act === 'copy') {
    copyAgentReply(bar2);
  }
});
// 評価のメニューは、外を押したら閉じる。Esc でも閉じて評価のボタンへ戻る
document.addEventListener('click', function (e) { if (!e.target.closest('.rate-pop, [data-act="rate"]')) closeRatePops(false); });
agentLog.addEventListener('keydown', function (e) { if (e.key === 'Escape' && agentLog.querySelector('.rate-pop')) { e.preventDefault(); closeRatePops(true); } });
// 画面を離れたら読み上げを止める（バックグラウンドでは鳴らさない）
document.addEventListener('visibilitychange', function () { if (document.hidden) { if (agentSpeechPlayer) agentSpeechPlayer.stop(); } else refreshReplyTimes(); });

// ---- Overlay panels (saved chats / info) -----------------------------------
// 情報画面（一段ずつ戻れるページ）と、それ以外のパネル。閉じるときはすべてを見る
var AGENT_PAGE_IDS = ['agent-bug-report-panel', 'agent-about-panel', 'agent-faq-panel', 'agent-terms-panel', 'agent-info-panel', 'agent-version-info-panel', 'agent-update-panel', 'agent-settings-panel', 'agent-account-panel', 'agent-versions-panel', 'agent-install-panel', 'agent-history-panel'];
var AGENT_PANEL_IDS = ['agent-camera-panel'].concat(AGENT_PAGE_IDS, ['agent-image-panel', 'agent-shared-panel', 'agent-sources-panel', 'agent-prompt-text-panel']);
// パネルはどの閉じ方（✕・暗幕・Esc・戻る・別のパネル）でもここを通す。後始末は panel.onAgentClose が受け持つ。
function removeAgentPanel(panel) {
  if (!panel.isConnected) return;
  var hadFocus = panel.contains(document.activeElement);
  // パネルの中の行に付いたメニュー（会話履歴の操作）は、パネルと一緒に閉じる（会話を開いた後に残さない）
  if (promptMenu && promptMenu.agentAnchor && panel.contains(promptMenu.agentAnchor)) closePromptMenu();
  panel.remove();
  if (panel.onAgentClose) panel.onAgentClose(hadFocus);
}
function closeAgentPanels(keepPageStack) { if (!keepPageStack) agentPageStack = []; AGENT_PANEL_IDS.forEach(function (id) { var p = document.getElementById(id); if (p && !(keepPageStack && agentPageStack.indexOf(p) >= 0)) removeAgentPanel(p); }); }
// 情報画面は親を隠して保持し、画面左上・Esc・Androidの戻るで同じ一段を戻る（AGENT_PAGE_IDS は上で定義）。
var agentPageStack = [];
function prepareAgentPage(id) {
  // メニューやヘッダーから直接開く画面は一番上の階層として開く（アプリの履歴はドロワーで、ここを通らない）。
  if (['agent-about-panel', 'agent-settings-panel', 'agent-install-panel', 'agent-history-panel'].indexOf(id) >= 0) { closeAgentPanels(); return; }
  var parent = document.querySelector('.agent-info-page:not([hidden])');
  if (parent) { parent.hidden = true; parent.inert = true; agentPageStack.push(parent); }
  closeAgentPanels(true);
}
// confirmUnsaved は、本人が閉じる操作（戻る矢印・Esc・Androidの戻る）のとき。書きかけがあれば確かめ、やめたら閉じない。
function backAgentPage(confirmUnsaved) {
  var panel = document.querySelector('.agent-info-page:not([hidden])');
  if (!panel) return false;
  if (confirmUnsaved && panel.agentUnsaved && panel.agentUnsaved()
    && !confirm(tr('Discard what you entered and close?', '入力した内容を破棄して閉じますか？'))) return true;
  var returnFocus = panel.agentReturnFocus;
  closeAgentPanels(true);
  var parent = agentPageStack.pop();
  if (parent) { parent.hidden = false; parent.inert = false; }
  var target = returnFocus && returnFocus.isConnected && returnFocus.getClientRects().length ? returnFocus
    : parent ? parent.querySelector('.agent-page-back') : document.getElementById('btn-more-agent');
  if (target) target.focus({ preventScroll: true });
  return true;
}
function agentPageHeader(title) {
  return '<div class="agent-panel-head agent-page-head"><button type="button" class="agent-page-back" aria-label="' + tr('Back', '戻る') + '">'
    + '<svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="m12 8-4 4 4 4m-4-4h9"/></svg></button>'
    + '<h2 class="t agent-page-title">' + title + '</h2><span aria-hidden="true"></span></div>';
}
function trapPanelTab(panel, event) {
  // 無効・非表示の項目と、隠して保持している親画面はTabの対象にしない。
  var items = Array.from(panel.querySelectorAll('button, a[href], input, textarea, select, summary, [tabindex]')).filter(function (el) {
    return el.tabIndex >= 0 && !el.disabled && !el.closest('[hidden], [inert]') && el.getClientRects().length;
  });
  var first = items[0], last = items[items.length - 1];
  if (!first) { event.preventDefault(); return; }
  // 本文の余白を押した後など、項目の外にフォーカスがあるときも画面の中へ戻す
  var at = items.indexOf(document.activeElement);
  var target = at < 0 ? (event.shiftKey ? last : first) : event.shiftKey ? at === 0 && last : at === items.length - 1 && first;
  if (target) { event.preventDefault(); target.focus({ preventScroll: true }); }
}
function bindAgentPage(panel, opener) {
  panel.agentReturnFocus = opener;
  panel.querySelector('.agent-page-back').addEventListener('click', function () { backAgentPage(true); });
  panel.addEventListener('keydown', function (event) {
    if (event.isComposing || event.keyCode === 229) return; // 変換の取り消しの Esc で画面を閉じない
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); backAgentPage(true); return; }
    if (event.key === 'Tab') trapPanelTab(panel, event);
  });
  panel.querySelector('.agent-page-back').focus({ preventScroll: true });
}

// サイドバー（.agent-drawer）を左スワイプで閉じる。縦スクロールや入力欄の操作を妨げず、指に追従して閉じる
function bindDrawerSwipe(panel, sheet) {
  if (!panel || !sheet) return;
  var drag = null, suppressClick = false, closing = false;
  function clearStyles() {
    sheet.style.transition = ''; sheet.style.transform = '';
    panel.style.transition = ''; panel.style.backgroundColor = '';
  }
  function closeAnimated() {
    if (closing || !panel.isConnected) return;
    closing = true;
    if (agentReducedMotion()) { removeAgentPanel(panel); return; }
    panel.style.pointerEvents = 'none';
    sheet.style.animation = 'none';
    sheet.style.transition = 'transform 180ms cubic-bezier(0.4, 0, 1, 1)';
    sheet.style.transform = 'translateX(-100%)';
    panel.style.transition = 'background-color 180ms ease';
    panel.style.backgroundColor = 'rgba(0,0,0,0)';
    var timer = setTimeout(finish, 220);
    function finish() { clearTimeout(timer); removeAgentPanel(panel); }
    sheet.addEventListener('transitionend', function (e) { if (e.target === sheet && e.propertyName === 'transform') finish(); }, { once: true });
  }
  panel.addEventListener('pointerdown', function (e) {
    if (closing || e.pointerType === 'mouse' || e.isPrimary === false || e.button > 0) return;
    if (drag) { drag = null; clearStyles(); return; }
    if (e.target && e.target.closest && e.target.closest('input, textarea')) return;
    drag = { id: e.pointerId, x0: e.clientX, y0: e.clientY, lastX: e.clientX, lastT: e.timeStamp || Date.now(), vx: 0, dx: 0, w: sheet.offsetWidth || 300, axis: null };
  });
  panel.addEventListener('pointermove', function (e) {
    if (!drag || e.pointerId !== drag.id) return;
    var dx = e.clientX - drag.x0, dy = e.clientY - drag.y0;
    if (!drag.axis) {
      if (Math.hypot(dx, dy) < 10) return;
      if (Math.abs(dy) >= Math.abs(dx) || dx >= 0) { drag = null; return; }
      drag.axis = 'x';
      sheet.style.animation = 'none';
      sheet.style.transition = 'none';
      panel.style.transition = 'none';
      if (panel.setPointerCapture) { try { panel.setPointerCapture(e.pointerId); } catch (_) {} }
    }
    var now = e.timeStamp || Date.now(), dt = Math.max(1, now - drag.lastT);
    drag.vx = (e.clientX - drag.lastX) / dt;
    drag.lastX = e.clientX; drag.lastT = now;
    drag.dx = Math.max(-drag.w, Math.min(0, dx));
    sheet.style.transform = 'translateX(' + drag.dx + 'px)';
    var ratio = Math.max(0, 1 + drag.dx / drag.w);
    panel.style.backgroundColor = 'rgba(0,0,0,' + (0.45 * ratio).toFixed(3) + ')';
  });
  function endDrag(e, cancelled) {
    if (!drag || e.pointerId !== drag.id) return;
    var state = drag; drag = null;
    if (state.axis !== 'x') return;
    suppressClick = true; setTimeout(function () { suppressClick = false; }, 350);
    var recent = ((e.timeStamp || Date.now()) - state.lastT) < 100;
    if (!cancelled && (-state.dx > Math.min(80, state.w * 0.28) || (recent && state.vx < -0.35 && -state.dx > 24))) {
      closeAnimated();
      return;
    }
    if (agentReducedMotion()) { clearStyles(); return; }
    sheet.style.transition = 'transform 200ms var(--ease-spring)';
    sheet.style.transform = 'translateX(0)';
    panel.style.transition = 'background-color 200ms ease';
    panel.style.backgroundColor = '';
    setTimeout(function () { if (!drag && !closing && panel.isConnected) clearStyles(); }, 220);
  }
  panel.addEventListener('pointerup', function (e) { endDrag(e, false); });
  panel.addEventListener('pointercancel', function (e) { endDrag(e, true); });
  panel.addEventListener('click', function (e) {
    if (suppressClick) { suppressClick = false; e.preventDefault(); e.stopPropagation(); }
  }, true);
}
// 下からのシート（ソース・選択）をハンドル／ヘッダー（または一覧の最上端）から下スワイプで閉じる
function bindSheetSwipe(panel, body, scrollEl, headerOnly) {
  if (!panel || !body) return;
  var drag = null, suppressClick = false, closing = false;
  function clearStyles() {
    body.style.transition = ''; body.style.transform = '';
    panel.style.transition = ''; panel.style.backgroundColor = '';
  }
  function closeAnimated() {
    if (closing || !panel.isConnected) return;
    closing = true;
    if (agentReducedMotion()) { removeAgentPanel(panel); return; }
    panel.style.pointerEvents = 'none';
    body.style.animation = 'none';
    body.style.transition = 'transform 180ms cubic-bezier(0.4, 0, 1, 1)';
    body.style.transform = 'translateY(100%)';
    panel.style.transition = 'background-color 180ms ease';
    panel.style.backgroundColor = 'rgba(0,0,0,0)';
    var timer = setTimeout(finish, 220);
    function finish() { clearTimeout(timer); removeAgentPanel(panel); }
    body.addEventListener('transitionend', function (e) { if (e.target === body && e.propertyName === 'transform') finish(); }, { once: true });
  }
  function canStart(target) {
    if (!target || !target.closest) return false;
    if (target.closest('input, textarea, button, a')) return target === body;
    if (headerOnly) return target === body || !!target.closest('.agent-panel-head');
    if (scrollEl && scrollEl.contains(target)) return scrollEl.scrollTop <= 0;
    return body.contains(target);
  }
  body.addEventListener('pointerdown', function (e) {
    if (closing || drag || e.pointerType === 'mouse' || e.isPrimary === false || e.button > 0) return;
    if (scrollEl && scrollEl.contains(e.target)) return; // 一覧内は下の touch ハンドラに任せる
    if (!canStart(e.target)) return;
    drag = { mode: 'pointer', id: e.pointerId, x0: e.clientX, y0: e.clientY, lastY: e.clientY, lastT: e.timeStamp || Date.now(), vy: 0, dy: 0, h: body.offsetHeight || 300, axis: null };
  });
  body.addEventListener('pointermove', function (e) {
    if (!drag || drag.mode !== 'pointer' || e.pointerId !== drag.id) return;
    var dx = e.clientX - drag.x0, dy = e.clientY - drag.y0;
    if (!drag.axis) {
      if (Math.hypot(dx, dy) < 10) return;
      if (Math.abs(dx) >= Math.abs(dy) || dy <= 0) { drag = null; return; }
      drag.axis = 'y';
      body.style.animation = 'none'; body.style.transition = 'none'; panel.style.transition = 'none';
      if (body.setPointerCapture) { try { body.setPointerCapture(e.pointerId); } catch (_) {} }
    }
    var now = e.timeStamp || Date.now(), dt = Math.max(1, now - drag.lastT);
    drag.vy = (e.clientY - drag.lastY) / dt; drag.lastY = e.clientY; drag.lastT = now;
    drag.dy = Math.max(0, dy);
    body.style.transform = 'translateY(' + drag.dy + 'px)';
    var ratio = Math.max(0, 1 - drag.dy / drag.h);
    panel.style.backgroundColor = 'rgba(0,0,0,' + (0.45 * ratio).toFixed(3) + ')';
  });
  function finishDrag(timeStamp, cancelled) {
    var state = drag; drag = null;
    if (!state || state.axis !== 'y') return;
    suppressClick = true; setTimeout(function () { suppressClick = false; }, 350);
    var recent = ((timeStamp || Date.now()) - state.lastT) < 100;
    if (!cancelled && (state.dy > Math.min(80, state.h * 0.25) || (recent && state.vy > 0.35 && state.dy > 24))) {
      closeAnimated(); return;
    }
    if (agentReducedMotion()) { clearStyles(); return; }
    body.style.transition = 'transform 200ms var(--ease-spring)';
    body.style.transform = 'translateY(0)';
    panel.style.transition = 'background-color 200ms ease';
    panel.style.backgroundColor = '';
    setTimeout(function () { if (!drag && !closing && panel.isConnected) clearStyles(); }, 220);
  }
  body.addEventListener('pointerup', function (e) { if (drag && drag.mode === 'pointer' && e.pointerId === drag.id) finishDrag(e.timeStamp, false); });
  body.addEventListener('pointercancel', function (e) { if (drag && drag.mode === 'pointer' && e.pointerId === drag.id) finishDrag(e.timeStamp, true); });
  if (!headerOnly && scrollEl) {
    scrollEl.addEventListener('touchstart', function (e) {
      if (closing || drag || e.touches.length !== 1 || scrollEl.scrollTop > 0) return;
      var t = e.touches[0];
      drag = { mode: 'touch', id: t.identifier, x0: t.clientX, y0: t.clientY, lastY: t.clientY, lastT: e.timeStamp || Date.now(), vy: 0, dy: 0, h: body.offsetHeight || 300, axis: null };
    }, { passive: true });
    scrollEl.addEventListener('touchmove', function (e) {
      if (!drag || drag.mode !== 'touch') return;
      var t = Array.prototype.find.call(e.touches, function (x) { return x.identifier === drag.id; });
      if (!t) return;
      var dx = t.clientX - drag.x0, dy = t.clientY - drag.y0;
      if (!drag.axis) {
        if (Math.hypot(dx, dy) < 10) return;
        if (Math.abs(dx) >= Math.abs(dy) || dy <= 0 || scrollEl.scrollTop > 0) { drag = null; return; }
        drag.axis = 'y';
        body.style.animation = 'none'; body.style.transition = 'none'; panel.style.transition = 'none';
      }
      if (e.cancelable) e.preventDefault();
      var now = e.timeStamp || Date.now(), dt = Math.max(1, now - drag.lastT);
      drag.vy = (t.clientY - drag.lastY) / dt; drag.lastY = t.clientY; drag.lastT = now;
      drag.dy = Math.max(0, dy);
      body.style.transform = 'translateY(' + drag.dy + 'px)';
      var ratio = Math.max(0, 1 - drag.dy / drag.h);
      panel.style.backgroundColor = 'rgba(0,0,0,' + (0.45 * ratio).toFixed(3) + ')';
    }, { passive: false });
    var touchEnded = function (e, id) { return !e.changedTouches || Array.prototype.some.call(e.changedTouches, function (t) { return t.identifier === id; }); };
    scrollEl.addEventListener('touchend', function (e) { if (drag && drag.mode === 'touch' && touchEnded(e, drag.id)) finishDrag(e.timeStamp, false); }, { passive: true });
    scrollEl.addEventListener('touchcancel', function (e) { if (drag && drag.mode === 'touch' && touchEnded(e, drag.id)) finishDrag(e.timeStamp, true); }, { passive: true });
  }
  panel.addEventListener('click', function (e) {
    if (suppressClick) { suppressClick = false; e.preventDefault(); e.stopPropagation(); }
  }, true);
}

function makeAgentPanel(id, title, bodyHTML) {
  var existing = document.getElementById(id), isPage = AGENT_PAGE_IDS.indexOf(id) >= 0;
  if (existing) {
    if (!isPage) removeAgentPanel(existing);
    else if (!existing.hidden) backAgentPage();
    else { while (existing.hidden && backAgentPage()) {} }
    return null;
  }
  var opener = document.activeElement;
  if (isPage) prepareAgentPage(id); else closeAgentPanels();
  var panel = document.createElement('div');
  panel.id = id; panel.className = 'agent-panel fade-in' + (isPage ? ' agent-info-page' : '');
  panel.innerHTML = (isPage ? agentPageHeader(title) : '<div class="agent-panel-head"><span class="t">' + title + '</span>'
    + '<button type="button" class="agent-panel-close">' + tr('✕ CLOSE', '✕ 閉じる') + '</button></div>')
    + '<div class="agent-panel-body">' + bodyHTML + '</div>';
  document.getElementById('app').appendChild(panel);
  if (isPage) bindAgentPage(panel, opener);
  else {
    var closeBtn = panel.querySelector('.agent-panel-close');
    panel.onAgentClose = function (hadFocus) {
      if (hadFocus && opener && opener.isConnected && opener.getClientRects().length) opener.focus({ preventScroll: true });
    };
    closeBtn.addEventListener('click', function () { removeAgentPanel(panel); });
    panel.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); e.stopPropagation(); removeAgentPanel(panel); } });
    closeBtn.focus({ preventScroll: true });
  }
  return panel;
}
// ☰ で左から出す。新しい会話と保存した会話の一覧を並べ、外側の暗幕・左スワイプ・✕・Esc・戻るで閉じる。
// 開いている間は Tab をシートの中で回し、閉じたらフォーカスを ☰ に戻す。
function showHistoryPanel() {
  var menuBtn = document.getElementById('btn-history-agent');
  var open = document.getElementById('agent-history-panel');
  if (open) { removeAgentPanel(open); return; }
  closeAgentPanels();
  var panel = document.createElement('div');
  panel.id = 'agent-history-panel'; panel.className = 'agent-panel agent-drawer fade-in';
  panel.innerHTML = '<div class="agent-drawer-sheet" tabindex="-1" role="dialog" aria-modal="true" aria-label="' + tr('Chats', 'チャット') + '">'
    + '<div class="agent-panel-head"><span class="t glow">✦ MAGI</span><button type="button" class="agent-panel-close" aria-label="' + tr('Close', '閉じる') + '">✕</button></div>'
    + '<button type="button" id="btn-reset" class="drawer-new">'
    // 新しい会話は四角とペン（画像の追加の「＋」と見分ける。トップページと同じ形）
    + '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.4 2.6a2.1 2.1 0 0 1 3 3L12 15l-4 1 1-4z"/></svg>'
    + '<span>' + tr('New chat', '新しい会話') + '</span></button><div class="drawer-label">' + tr('Chats', 'チャット') + '</div><div id="agent-history-list"></div>'
    + '<button type="button" id="btn-account" class="account-entry" hidden></button></div>';
  // 行が非同期で消えて body にフォーカスが戻った直後も、Esc と Tab はシートが受け取る。
  function onBodyKey(e) {
    if (e.target === document.body && !promptMenu) onDrawerKey(e);
  }
  document.addEventListener('keydown', onBodyKey);
  panel.onAgentClose = function (hadFocus) {
    document.removeEventListener('keydown', onBodyKey);
    menuBtn.setAttribute('aria-expanded', 'false');
    if (hadFocus || document.activeElement === document.body) menuBtn.focus({ preventScroll: true });
  };
  panel.addEventListener('click', function (e) { if (e.target === panel) removeAgentPanel(panel); });
  function onDrawerKey(e) {
    if (e.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation();
      removeAgentPanel(panel); return;
    }
    if (e.key !== 'Tab') return;
    var items = panel.querySelectorAll('button:not(:disabled):not([hidden]), input:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])');
    var first = items[0], last = items[items.length - 1];
    if (!Array.from(items).includes(document.activeElement)) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
    else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }
  panel.addEventListener('keydown', onDrawerKey);
  bindDrawerSwipe(panel, panel.querySelector('.agent-drawer-sheet'));
  panel.querySelector('.agent-panel-close').addEventListener('click', function () { removeAgentPanel(panel); });
  panel.querySelector('#btn-reset').addEventListener('click', function () { resetAgent(); closeAgentPanels(); });
  panel.querySelector('#btn-account').addEventListener('click', function () { closeAgentPanels(); showAccountPanel(); });
  document.getElementById('app').appendChild(panel);
  menuBtn.setAttribute('aria-expanded', 'true');
  if (typeof paintAccount === 'function') paintAccount();
  renderSavedSessionsList();
  panel.querySelector('#btn-reset').focus({ preventScroll: true });
}
function showInstallPanel() {
  var steps = [
    ['Open <strong>tk.st/magi-app/www/</strong> in <strong>Safari</strong> on your iPhone.', 'iPhoneの<strong>Safari</strong>で<strong>tk.st/magi-app/www/</strong>を開きます。'],
    ['Tap <strong>Share</strong> (the square with an upward arrow). Depending on the Safari layout, open the page menu first.', '<strong>共有</strong>（上向きの矢印の付いた四角）を押します。Safariのレイアウトによっては、先にページのメニューを開きます。'],
    ['Choose <strong>Add to Home Screen</strong>. If it is missing, find it under <strong>Edit Actions</strong>.', '<strong>ホーム画面に追加</strong>を選びます。見当たらなければ<strong>アクションを編集</strong>の中を探します。'],
    ['If shown, turn on <strong>Open as Web App</strong>, then tap <strong>Add</strong>.', '表示されたら<strong>Webアプリとして開く</strong>をオンにして、<strong>追加</strong>を押します。'],
    ['Launch MAGI from its new Home Screen icon. Chat requires an internet connection.', 'ホーム画面の新しいアイコンからMAGIを開きます。チャットにはインターネット接続が必要です。'],
  ];
  // ほかの情報画面と同じ形（戻る矢印・中央の見出し）で、手順を番号付きの行に並べる。
  makeAboutPanel('agent-install-panel', tr('Use MAGI on iPhone', 'iPhoneでMAGIを使う'), aboutBody(
    '<ol class="agent-about-card agent-install-steps">' + steps.map(function (step) { return '<li>' + tr(step[0], step[1]) + '</li>'; }).join('') + '</ol>'));
}
function renderSavedSessionsList() {
  var list = document.getElementById('agent-history-list');
  if (!list) return;
  var sessions = filterAgentChats(list, readSavedSessions());
  if (!sessions.length) { list.innerHTML = '<div class="agent-panel-empty">' + (document.getElementById('magi-chat-search').value.trim() ? tr('No matches', '一致する会話がありません') : tr('No saved conversations.', '保存したチャットはありません。')) + '</div>'; return; }
  list.innerHTML = sessions.map(function (s) {
    var active = !agentTemporary() && currentSessionId && s.id === currentSessionId;
    return '<div class="session-item' + (active ? ' is-active' : '') + '" data-id="' + esc(s.id) + '">'
      + '<button type="button" class="session-load" data-id="' + esc(s.id) + '"' + (active ? ' aria-current="true"' : '') + '>'
      + '<span class="session-title">' + esc(s.title) + '</span>'
      + '<span class="session-time">' + esc(new Date(s.timestamp).toLocaleString()) + '</span></button>'
      + '</div>';
  }).join('');
  agentChatTools(list, sessions);
  list.querySelectorAll('.session-load').forEach(function (el) {
    el.addEventListener('click', function () { loadSavedSession(el.dataset.id); closeAgentPanels(); });
  });
}
function loadSavedSession(id) {
  // いま開いている会話を選び直しただけなら、入力中の文・添付・受信中の回答をそのままにする。別のタブで変わっていたときだけ読み直す
  var reopened = !agentTemporary() && id === currentSessionId && agentHistory.length > 0;
  if (reopened && (agentBusy || !agentStoredConflict(readSavedSessions().find(function (s) { return s.id === id; })))) {
    agentChatMarkRead(id);
    recoverOpenedSession(id);
    return;
  }
  if (!readSavedSessions().some(function (s) { return s.id === id; })) return;
  agentEndTemporary();
  dropAgentRequest();
  agentBusy = false;
  syncCurrentToSaved(); // keep the current conversation before switching
  agentChatMarkRead(id); // 開いた会話は既読にする（未読にするはメニューから）
  var sessions = readSavedSessions();
  var session = sessions.find(function (s) { return s.id === id; });
  if (!session) return;
  if (nativeInput) nativeInput.stopVoice();
  sharedLoading = false;
  // 本文より先に ID を替え、本文を新しい ID と組で書く（pairCurrentHistory）
  currentSessionId = session.id;
  safeStore('magi_current_session_id', currentSessionId);
  agentHistory = cleanHistory(session.history);
  agentSavedBase = { id: session.id, stamp: session.timestamp, text: JSON.stringify(agentHistory) };
  agentShared = cleanAgentShared(session.shared);
  persistSharedDocument();
  safeStore('magi_current_history', agentHistory);
  setAgentTitle(session.title || '', session.custom_title === true);
  saveAgentLanguage(session.reply_language, true); // 開いただけでは保存し直さない（更新時刻と一覧の並びを変えない）
  setAgentSuggestion('');
  // 入力中の文と添付は、離れた会話へ向けたもの。開いた会話の次の質問に付けない（新しい会話と同じく空にする）
  if (!reopened) {
    agentInput.value = ''; fitAgentInput();
    if (nativeHistory && nativeHistory.active) attachments.forEach(function (a) { if (a.file) nativeHistory.releaseImage(a.file); });
    attachments = []; attachNotice = ''; renderAttachTray();
  }
  renderHistoryToLog(agentHistory);
  updateAgentActionButtons();
  recoverOpenedSession(id);
}
function recoverOpenedSession(id) {
  if (nativeConversation) recoverNativeConversation(id).catch(function () { announceAgent('Could not recover the pending reply. / 未保存の回答を復元できませんでした。'); });
}
function deleteSavedSession(id) {
  if (typeof accountDeleted === 'function') accountDeleted(id); // 本人が消した会話だけを、ほかの端末からも消す（account.js）
  if (agentTemporary()) return agentDeleteSavedDuringTemporary(id);
  agentInvalidateSuspended(id);
  if (currentSessionId === id) resetAgent();
  agentNormalStorage(function () { writeSavedSessions(readSavedSessions().filter(function (s) { return s.id !== id; })); });
  if (nativeConversation) nativeConversation.clear(id).catch(function () { announceAgent(tr('Could not remove pending reply data.', '受信データを削除できませんでした。')); });
  renderSavedSessionsList();
}
// AGENT_PRIVACY_BEGIN
// 未対応・未知の機能の段落は表示しない。APIの文章はHTMLとして解釈しない。
// data が undefined のときは取得中。null や形の違う応答は取得の失敗として案内を出す。
var AGENT_PRIVACY_FEATURES = ['classification_state', 'magi_panel', 'site_pages', 'close_on_malice', 'fact_mode', 'clarify', 'speech', 'temporary_chat', 'personalization', 'attachments', 'conversation_storage', 'prompt_reaction', 'reply_mode', 'direct_persona', 'memory'];
function renderAgentPrivacy(list, lang, data, nativeRows = []) {
  if (!list || !list.isConnected) return;
  var fallback = lang === 'ja'
    ? '入力は回答のため、外部のAIのAPIに送られます。送り先の最新の説明を取得できませんでした。接続を確かめて開き直してください。最新の説明は https://tk.st/ のMAGIのFAQにもあります。'
    : 'Inputs are sent to external AI APIs to answer you. Could not load the latest description of the recipients. Check your connection and reopen this panel. The latest description is also in the MAGI FAQ at https://tk.st/.';
  var rows = data && data.privacy && data.privacy[lang];
  rows = Array.isArray(rows) ? rows.filter(function (row) {
    return row && !(row.id === 'history' && nativeRows.length) && typeof row.text === 'string' && row.text.trim() && (row.requires === undefined
      || Array.isArray(row.requires) && row.requires.every(function (name) { return typeof name === 'string' && AGENT_PRIVACY_FEATURES.indexOf(name) >= 0; }))
      // excludes は、その機能に対応した画面では出さない説明（古い画面向けの約束を残すため）
      && !(Array.isArray(row.excludes) && row.excludes.some(function (name) { return AGENT_PRIVACY_FEATURES.indexOf(name) >= 0; }));
  }) : [];
  list.replaceChildren();
  (data === undefined ? [{ text: lang === 'ja' ? '読み込み中…' : 'Loading…' }] : rows.length ? rows : [{ text: fallback }]).concat(nativeRows).forEach(function (row) {
    var li = document.createElement('li');
    if (typeof row.title === 'string' && row.title.trim()) {
      var title = document.createElement('strong'); title.textContent = row.title; li.appendChild(title);
      var text = document.createElement('span'); text.textContent = row.text; li.appendChild(text);
    } else li.textContent = row.text;
    list.appendChild(li);
  });
}
// AGENT_PRIVACY_END

// AGENT_VERSIONS_BEGIN
// トップとアプリで同じ、文字だけの更新履歴。チャットの状態には触れない。
// agentVersionsTtl: 画面で持つ時間。Worker の max-age に合わせる（Worker が取得に失敗して同梱の版で答えた後は短い）
var agentVersionsCache = null, agentVersionsAt = 0, agentVersionsTtl = 600000, agentVersionsPending = null;
function validAgentVersions(data) {
  return data && Array.isArray(data.versions) && data.versions.length > 0
    && data.versions.every(function (row) { return row && typeof row.version === 'string'
      && (/^\d{1,2}\.\d(?:[1-9]|\.[1-9])?$/.test(row.version) || row.version === 'earlier')
      && (row.version === 'earlier' ? row.date === null : typeof row.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.date))
      && row.changes && ['ja','en'].every(function (lang) { return Array.isArray(row.changes[lang])
        && row.changes[lang].length >= 2 && row.changes[lang].length <= 4
        && row.changes[lang].every(function (text) { return typeof text === 'string' && text.length > 0 && Array.from(text).length <= 200; }); }); });
}
function loadAgentVersions() {
  if (agentVersionsCache && Date.now() - agentVersionsAt < agentVersionsTtl) return Promise.resolve(agentVersionsCache);
  if (agentVersionsPending) return agentVersionsPending;
  var controller = new AbortController(), timer = setTimeout(function () { controller.abort(); }, 6000), ttl = 600000;
  // format=4はX.Y・X.Y.Z・旧表記X.YZの全履歴（format=3はX.Y.Zを除く。配布済みの画面向け）
  agentVersionsPending = fetch(AGENT_API.replace(/\/chat$/, '/versions?format=4'), {signal:controller.signal})
    .then(async function (response) {
      if (!response.ok) throw new Error('versions_unavailable');
      var age = /(?:^|,)\s*max-age=(\d+)/i.exec(response.headers.get('Cache-Control') || '');
      ttl = age ? Math.min(600000, Number(age[1]) * 1000) : 600000;
      // 全履歴は件数で切らず、Workerと同じ512KiBのバイト上限で検査する。
      var reader = response.body.getReader(), chunks = [], size = 0;
      try {
        for (;;) {
          var part = await reader.read(); if (part.done) break;
          size += part.value.byteLength;
          if (size > 524288) { controller.abort(); throw new Error('versions_too_large'); }
          chunks.push(part.value);
        }
      } finally { reader.releaseLock(); }
      var bytes = new Uint8Array(size), offset = 0;
      chunks.forEach(function (chunk) { bytes.set(chunk, offset); offset += chunk.byteLength; });
      return JSON.parse(new TextDecoder().decode(bytes));
    })
    .then(function (data) { if (!validAgentVersions(data)) throw new Error('versions_invalid');
      agentVersionsCache = data; agentVersionsAt = Date.now(); agentVersionsTtl = ttl; return data; })
    .catch(function () { return null; }).finally(function () { clearTimeout(timer); agentVersionsPending = null; });
  return agentVersionsPending;
}
function renderAgentVersions(list, lang, data) {
  list.replaceChildren(); list.lang = lang;
  if (!data) {
    var status = document.createElement('p'); status.setAttribute('role', 'status');
    status.textContent = data === undefined ? (lang === 'ja' ? '読み込み中…' : 'Loading…')
      : (lang === 'ja' ? '更新履歴を取得できませんでした。閉じてから、もう一度お試しください。' : 'Could not load the release history. Close this panel and try again.');
    list.appendChild(status); return;
  }
  data.versions.forEach(function (row) {
    var section = document.createElement('section'), title = document.createElement('h3');
    title.textContent = row.version === 'earlier' ? (lang === 'ja' ? '初期のWeb版' : 'Initial web releases') : 'ver ' + row.version;
    section.appendChild(title);
    if (row.date) { var date = document.createElement('time'); date.dateTime = row.date; date.textContent = row.date; section.appendChild(date); }
    var changes = document.createElement('ul');
    row.changes[lang].forEach(function (text) { var li = document.createElement('li'); li.textContent = text; changes.appendChild(li); });
    section.appendChild(changes); list.appendChild(section);
  });
}
function fillAgentVersionsPanel(panel, lang) {
  panel.dataset.lang = lang;
  panel.querySelector('.agent-versions-title').textContent = lang === 'ja' ? '更新履歴' : 'Release History';
  var list = panel.querySelector('.agent-versions-list');
  renderAgentVersions(list, lang, agentVersionsCache || undefined);
  loadAgentVersions().then(function (data) { if (panel.isConnected) renderAgentVersions(list, panel.dataset.lang, data); });
}
function showVersionsPanel() {
  var panel = makeAboutPanel('agent-versions-panel', '', '<div class="agent-versions-list"></div>');
  if (!panel) return;
  var title = panel.querySelector('.agent-page-title');
  title.classList.add('agent-versions-title');
  fillAgentVersionsPanel(panel, document.documentElement.lang === 'ja' ? 'ja' : 'en');
}
// AGENT_VERSIONS_END


// アプリ情報の導線。本文は文字で描き、Workerのプライバシー説明は従来どおり取得する。
// 見た目はアプリ管理に合わせる（同じ字体・角丸のカード・›付きの行）。CSSは .agent-about-page。
function aboutBody(html) {
  return '<div class="agent-about-content">' + html + '</div>';
}
function makeAboutPanel(id, title, bodyHTML) {
  var panel = makeAgentPanel(id, title, bodyHTML);
  if (panel) panel.classList.add('agent-about-page');
  return panel;
}
function aboutVersionCard(label, extra) {
  return '<div class="agent-about-card"><span class="agent-about-title">MAGI</span><small>' + label + '</small>' + (extra || '') + '</div>';
}
function aboutHistoryRow() {
  return '<div class="agent-about-card agent-about-rows"><button type="button" class="agent-open-versions"><span>' + tr('Release History', '更新履歴') + '</span><small>' + tr('Changes in each version', '版ごとの変更点') + '</small></button></div>';
}
function showAboutPanel() {
  var panel = makeAboutPanel('agent-about-panel', tr('About MAGI', 'MAGIについて'), aboutBody(
    aboutVersionCard('ver ' + APP_VERSION) + '<div class="agent-about-card agent-about-rows">'
    + [['faq', 'FAQ', 'FAQ', tr('Usage, limits and troubleshooting', '使い方・上限・困ったとき')],
      ['bug', 'Report a bug', 'バグを報告', tr('Describe a problem and attach screenshots', '不具合の内容やスクリーンショットを送る')],
      ['terms', 'Terms of Use', '利用規約', tr('Conditions for using MAGI', '利用の条件')],
      ['privacy', 'Privacy Policy', 'プライバシーポリシー', tr('Where inputs are sent and how data is handled', '入力の送信先とデータの扱い')],
      ['version', 'Version information', 'バージョン情報', (nativeAndroid ? tr('Check for updates and release history', '更新の確認と更新履歴') : tr('Current version and release history', '現在の版と更新履歴'))]].map(function (item) {
      return '<button type="button" data-about="' + item[0] + '"><span>' + tr(item[1], item[2]) + '</span><small>' + item[3] + '</small></button>';
    }).join('') + '</div>'));
  if (!panel) return;
  var actions = { faq: showFAQPanel, bug: showBugReportPanel, terms: showTermsPanel, privacy: showInfoPanel, version: showVersionInfoPanel };
  panel.querySelectorAll('[data-about]').forEach(function (button) {
    button.addEventListener('click', actions[button.dataset.about]);
  });
  panel.querySelector('[data-about]').focus();
}
function showFAQPanel() {
  var rows = [
    [tr('What is MAGI?', 'MAGIとは？'), tr('An experimental parody inspired by Evangelion’s MAGI. Three personas draw on Shinya Takeda’s personality and tk.st to discuss questions and produce a final answer.', '「新世紀エヴァンゲリオン」のMAGIに着想を得た実験的なパロディです。武田伸也の人格とtk.stをもとにした3人格が討議し、回答をまとめます。') + '</p><p>' + magiAcronymAbout()],
    [tr('Does every question start a debate?', 'どの質問でも討議する？'), tr('Factual questions and site guidance can be answered without debate. Choose MAGI in the composer for eligible yes/no questions. Choose Debate to discuss without voting.', '事実の質問やサイト内の案内は、討議せず答えることがあります。入力欄で「採決」を選ぶと、賛否を問える相談で投票します。初期設定は「討議」です。')],
    [tr('Is MAGI free?', '無料で使える？'), tr('Yes, and there are no ads. The daily limit is the same for everyone.', '使えます。広告もありません。1日の利用上限はだれでも同じです。') + '</p><p>' + tr('If you would like to support it: ', '応援してもらえるなら、') + '<a href="https://ko-fi.com/shinyatakeda" target="_blank" rel="noopener noreferrer">Buy Me Oil</a>' + tr('', ' から。')],
    [tr('What are the limits?', '利用上限は？'), tr('Up to 1,000 characters and four images per message, and 100 MAGI tokens per IP address per day. Replies use the last 12 messages (about six exchanges). Additional search and voice limits are described in the Privacy Policy.', '入力は1回1,000文字・画像4枚まで、IPアドレスごとに1日100 MAGIトークンまでです。回答には直近12メッセージ（約6往復）を使います。検索や読み上げの追加上限はプライバシーポリシーで確認できます。')],
    [tr('How do I save a conversation?', '会話を残すには？'), tr('Use Share conversation in the more menu to share or copy this chat. To back up all saved chats without images, choose Export all chats in Settings.', '︙の「会話を共有」でこの会話を共有・コピーできます。保存済みの全会話をバックアップするには「設定」から「全会話を書き出す」を選びます。画像は含まれません。')],
    [tr('Can I trust the answers?', '回答は正しい？'), tr('AI can make mistakes, even when the answer sounds confident. Check sources and dates for important information. If your question is about a particular place or time, include those details.', 'AIは断定的に答えていても間違えることがあります。重要な情報は出典と日時を確認してください。特定の場所や時期について聞くときは、その条件も書くと伝わりやすくなります。')],
    [tr('What if a reply stops or never arrives?', '回答が止まった・届かないときは？'), tr('Check your connection and wait briefly. Use the stop button if needed, then try again. On Android, replies can continue arriving in the background; on the Web or PWA, return to the screen to check progress. Keep a copy of a long question before reopening the app.', '接続を確認し、少し待ってください。必要なら停止ボタンで止めてから、もう一度試してください。Androidは別のアプリを使っている間も受信を続けます。Web・PWAは画面に戻って進み具合を確認してください。開き直す場合は、長い質問を控えておくと安心です。')],
    [tr('Can I use MAGI offline?', 'オフラインでも使える？'), tr('You need an internet connection to send a question and receive an answer. Previously saved conversations may still be available on the same device.', '質問の送信と回答の受信にはインターネット接続が必要です。同じ端末に保存済みの会話は、オフラインでも確認できる場合があります。')],
    [tr('Does history transfer to another device?', '別の端末でも履歴を使える？'), tr('History is saved on the device. Sign in to your tk.st account, and chats without images sync with the browsers and apps on your other devices. Uninstalling the app or clearing browser data can erase it. Export important conversations before changing devices. Web, PWA and Android can export all saved chats from Settings; exports do not include images or temporary chats.', '履歴は端末ごとに保存されます。tk.st のアカウントにサインインすると、画像のない会話をほかの端末のブラウザやアプリでも使えます。アプリの削除やブラウザのデータ消去で失われることがあります。機種変更の前に大切な会話を書き出してください。Web・PWA・Androidの「設定」から保存された全会話を書き出せます。画像と一時チャットは含みません。')],
    [tr('What does Location services do?', '位置情報サービスは何に使う？'), tr('Android can use your device location when you send a message, with permission. Web and PWA use a city or region estimated from your connection. The location may be inaccurate, so specify a place when needed. Use Settings to turn location use off. Web/PWA can also disable IP-based estimates there; changes apply to your next message.', 'Androidは許可を得て、送信時にGPSを優先して端末の現在地を使います。Web・PWAは通信元から推定した市・地域を使います。場所がずれることもあるので、必要なら地名を指定してください。Androidは「設定」で両方をオフにできます。Web・PWAも同じ画面でIP推定の利用を切り替えられ、次の送信から反映します。')],
    [tr('How do I turn notifications on or off?', '通知をオン・オフにするには？'), tr('On Android, open Settings in the more menu and use the Notifications toggle. Android may also ask for permission. Turning alerts off does not stop receiving replies. The ongoing background task indicator is managed by Android. Web/PWA also offer a notification toggle for replies received while the page stays open in the background, subject to browser support and permission. Temporary chats are not notified.', 'Androidは︙の「設定」にある「通知」で切り替えます。Android側の許可が必要な場合もあります。通知をオフにしても回答の受信は続きます。バックグラウンド受信中の表示はAndroidが管理します。Web・PWAも対応ブラウザでは通知を切り替えられますが、画面を開いて受信している間に限ります。一時チャットは通知しません。')],
    [tr('How do I report a problem?', '不具合を見つけたら？'), tr('Choose Report a bug in About MAGI and describe what you did, what happened and what you expected, in up to 2,000 characters. You can attach up to three PNG, JPEG or WebP images (5 MB each, 10 MB total). Do not include passwords or other sensitive information.', '「MAGIについて」の「バグを報告」から、行った操作・起きたこと・期待していた動作を2000文字以内で教えてください。PNG・JPEG・WebPの画像を3枚まで（1枚5MB・合計10MB）添付できます。パスワードなどの機密情報は入力しないでください。')],
    [tr('Where can I check for updates?', '更新はどこで確認する？'), tr('Open “Version information” under “About MAGI”. Android checks for app updates there; the Web and PWA versions show the current version and release history.', '「MAGIについて」の「バージョン情報」を開いてください。Androidではアプリの更新を確認でき、Web・PWAでは現在の版と更新履歴を確認できます。')]
  ];
  var panel = makeAboutPanel('agent-faq-panel', 'FAQ', aboutBody('<div class="agent-about-card agent-about-faq">' + rows.map(function (row) {
    return '<details><summary>' + row[0] + '</summary><p>' + row[1] + '</p></details>';
  }).join('') + '</div>'));
}
function showTermsPanel() {
  var panel = makeAboutPanel('agent-terms-panel', tr('Terms of Use', '利用規約'), aboutBody(
    '<div class="agent-about-card"><p>' + tr('MAGI is an experimental parody operated by Shinya Takeda on tk.st. It is not intended for practical work.', 'MAGIは武田伸也がtk.stで運営する実験的なパロディです。実務での利用は想定していません。') + '</p>'
    + '<p>' + tr('AI answers may contain errors. Check important information yourself before using it.', 'AIの回答には誤りが含まれることがあります。重要な情報は、ご自身で確かめてから利用してください。') + '</p>'
    + '<p>' + tr('Do not enter confidential or personal information. Do not use the service for illegal activity, infringement of others’ rights, discrimination or violence.', '機密情報や個人情報を入力しないでください。違法行為、他者の権利の侵害、差別や暴力を助長する目的で利用しないでください。') + '</p>'
    + '<p>' + tr('Usage limits and reply restrictions apply. See the FAQ for usage and the Privacy Policy for recipients and data handling.', '利用回数や回答内容に制限があります。使い方はFAQ、入力の送信先やデータの扱いはプライバシーポリシーをご確認ください。') + '</p></div>'));
}
function showVersionInfoPanel() {
  if (nativeAndroid) { showAppUpdatePanel(); return; }
  var panel = makeAboutPanel('agent-version-info-panel', tr('Version information', 'バージョン情報'), aboutBody(
    aboutVersionCard('ver ' + APP_VERSION, '<p>' + tr('The Web and PWA versions fetch updates automatically. If a new version does not appear, finish your conversation and reopen the page or app. Updates may take time to appear.', 'Web・PWA版は自動で更新を取得します。新しい版が表示されない場合は、会話を終えてからページやアプリを開き直してください。反映に時間がかかることがあります。') + '</p>') + aboutHistoryRow()));
  if (!panel) return;
  panel.querySelector('.agent-open-versions').addEventListener('click', showVersionsPanel);
}

function showInfoPanel() {
  var panel = makeAboutPanel('agent-info-panel', tr('Privacy Policy', 'プライバシーポリシー'), aboutBody('<ul class="agent-privacy-list agent-about-card"></ul>'));
  if (!panel) return;
  var list = panel.querySelector('.agent-privacy-list'), lang = isJa() ? 'ja' : 'en';
  var nativeRows = nativeAndroid ? [
    { title: tr("Android storage", "Androidの保存"), text: tr("Conversations and original images are saved in this app. While sync is running with your tk.st account, conversations are also saved in the account, with images at a reduced size. Signing out removes them from this device, including the original images. Automatic backup is disabled; without sync, history does not transfer to a new device. Export a copy without images from Settings.", "会話と元の画像はアプリ内に保存します。tk.st のアカウントにサインインし、同期している間は、会話をアカウントにも保存します（画像は縮小したもの）。サインアウトすると、元の画像も含めて端末から消えます。自動バックアップは無効で、同期していなければ機種変更では引き継がれません。「設定」から画像を除く控えを書き出せます。") },
    { title: tr("URLs and voice input", "URLと音声入力"), text: tr("Your device fetches shared URLs without cookies. Voice input uses the device’s recognition service (often Google), which may receive audio if on-device recognition is unavailable. Audio is not sent to MAGI servers.", "共有URLは端末がCookieなしで読み込みます。音声入力は端末の認識サービス（多くはGoogle）を使い、端末内で認識できない場合は音声をそのサービスへ送ることがあります。音声はMAGIのサーバーに送りません。") },
    { title: tr("Replies and notifications", "受信と通知"), text: tr("Replies continue arriving while you use another app or turn off the display, and stay on your device until saved to the chat. If allowed, notifications show the chat title. Stop a request from its ongoing notification.", "別のアプリの使用中や画面消灯中も回答を受信し、会話へ保存するまで端末に残します。許可した通知には会話のタイトルが出ます。進行中の通知から送信を止められます。") },
    { title: tr("Widgets", "ウィジェット"), text: tr("Home widgets open MAGI. They show no chat contents and make no network requests themselves.", "ホーム画面からMAGIを開く入口です。会話の内容は表示せず、ウィジェット自体は通信しません。") }
  ] : [];
  renderAgentPrivacy(list, lang, undefined, nativeRows);
  loadAgentModels().then(function (data) { renderAgentPrivacy(list, lang, data, nativeRows); });
}

// 設定パネルの「ホーム画面に追加」を受け持つ。ウィジェットは入口だけで、設定は持たない。
function initNativeWidgetSettings(panel, ja) {
  if (!nativeWidget) return;
  var widgetBox = panel.querySelector('#native-widget-settings'), widgetStatus = panel.querySelector('#widget-status');
  widgetBox.hidden = false;
  nativeWidget.state().then(function (value) {
    if (panel.isConnected) panel.querySelector('#widget-pin').hidden = !value.canPin;
  }).catch(function () {});
  panel.querySelector('#widget-pin').addEventListener('click', function () {
    nativeWidget.pin().then(function (value) { if (!value.requested) widgetStatus.textContent = ja ? 'ホーム画面のウィジェット一覧から追加してください。' : 'Add it from your home screen’s widget picker.'; })
      .catch(function () { widgetStatus.textContent = 'Could not open the widget picker. / 追加画面を開けませんでした。'; });
  });
}

// Androidは送信時だけ測位する。オフなら端末・IPのどちらも検索に使わない。
async function locationForMessage(signal, turn) {
  if (!nativeAndroid || !locationServiceEnabled() || !window.MagiNativeLocation) return null;
  var value = await window.MagiNativeLocation.current(signal);
  if (signal.aborted || !locationServiceEnabled()) return null;
  if (!value) {
    var notice = tr('Device location unavailable. Searches will use the city and region estimated from your IP address.', '端末の現在地を取得できなかったため、検索にはIPアドレスから推定した市・地域を使います。');
    if (turn) {
      var note = document.createElement('p'); note.className = 'agent-location-notice'; note.textContent = notice;
      turn.appendChild(note);
    }
    announceAgent(notice);
  }
  return value;
}
function agentSettingDetails(text) {
  return '<details class="agent-setting-details"><summary>' + tr('Learn more', '詳細を見る') + '</summary><p>' + text + '</p></details>';
}
// 共通のアプリ管理にAndroid専用の設定と履歴操作を追加する。
async function initNativeSettings(panel) {
  if (!nativeAndroid) return;
  var ja = isJa();
  panel.querySelector('#agent-native-settings').innerHTML = agentSettingsSection(tr('Device settings', '端末の設定'),
    agentSettingCard('native-location', tr('Location services', '位置情報サービス'), tr('Search near your current location.', '現在地の近くを検索'),
      { more: agentSettingDetails(tr('Get your device location, preferring GPS, when sending a message. Android permission is required. Coordinates and city/region go to MAGI and the search provider for location-based searches. If unavailable, use your IP-estimated city/region and show a notice. Turning this off disables both. Changes apply to your next message.', '送信時にGPSを優先して端末の現在地を取得します。Androidの許可が必要です。場所に応じた検索のため、座標と市・地域をMAGIと検索する会社へ送ります。取得できなければIP由来の市・地域を使い、その旨を表示します。オフでは両方を使いません。変更は次の送信から反映します。')) })
    + agentSettingCard('native-notification', tr('Notifications', '通知'), tr('Notify when a reply is ready.', '回答の完了をお知らせ'),
      { more: agentSettingDetails(tr('Reply arrival alerts may require Android permission. The ongoing background task notification is managed by Android.', '回答の到着通知にはAndroidの許可が必要な場合があります。バックグラウンド受信中の表示はAndroidが管理します。')), id: 'native-notification-setting', hidden: true, disabled: true })
    + '<div id="native-widget-settings" class="agent-settings-card" hidden><div class="agent-setting"><div class="agent-setting-copy"><span class="agent-setting-title">' + tr('Home screen widget', 'ホーム画面ウィジェット') + '</span><p>' + tr('Open chat, camera or voice input.', 'チャットやカメラをすぐに起動') + '</p></div><button type="button" id="widget-pin" class="agent-setting-action" hidden>' + tr('Add', '追加') + '</button></div>'
    + agentSettingDetails(tr('Add “Ask MAGI” from your home screen’s widget picker to open chat, the camera, your album or voice input.', 'ホーム画面のウィジェット一覧から「MAGIに聞く」を追加できます。チャット・カメラ・アルバム・音声入力をすぐ開けます。')) + '<p id="widget-status" role="status"></p></div>');
  bindConversationStorageSetting(panel);
  initNativeWidgetSettings(panel, ja);
  var locationToggle = panel.querySelector('#native-location-toggle');
  locationToggle.setAttribute('aria-checked', String(locationServiceEnabled()));
  locationToggle.addEventListener('click', async function () {
    try {
      localStorage.setItem('magi_location_enabled', locationServiceEnabled() ? '0' : '1');
      locationToggle.setAttribute('aria-checked', String(locationServiceEnabled()));
      panel.querySelector('#native-location-status').textContent = '';
      if (window.MagiNativeLocation) {
        if (!locationServiceEnabled()) { await window.MagiNativeLocation.cancel(); return; }
        locationToggle.disabled = true;
        try {
          var permission = await window.MagiNativeLocation.permission(true);
          if (panel.isConnected) panel.querySelector('#native-location-status').textContent = permission.precision === 'precise'
            ? tr('Precise location is allowed.', '正確な位置情報の利用が許可されています。') : permission.precision === 'approximate'
            ? tr('Android allows approximate location only.', 'Androidでおおよその位置情報のみ許可されています。')
            : tr('Location permission is unavailable. Searches will use your IP-estimated city and region.', '位置情報が許可されていないため、検索にはIP由来の市・地域を使います。');
        } catch (_) {
          if (panel.isConnected) panel.querySelector('#native-location-status').textContent = tr('Could not check location permission. Searches will use your IP-estimated city and region.', '位置情報の許可を確認できなかったため、検索にはIP由来の市・地域を使います。');
        } finally { locationToggle.disabled = false; }
      }
    } catch (_) { announceAgent(tr('Could not save this setting.', '設定を保存できませんでした。')); }
  });
  if (nativeConversation) {
    var notifications = panel.querySelector('#native-notification-status'); notifications.hidden = false;
    panel.querySelector('#native-notification-setting').hidden = false;
    var notificationToggle = panel.querySelector('#native-notification-toggle');
    async function refreshNotifications() {
      try {
        var value = await nativeConversation.notificationState();
        if (!panel.isConnected) return;
        notificationToggle.setAttribute('aria-checked', String(value.enabled));
        notificationToggle.disabled = false;
        notifications.textContent = '';
      } catch (_) { notificationToggle.disabled = true; notifications.textContent = tr('Could not check notifications.', '通知の状態を確認できませんでした。'); }
    }
    notificationToggle.addEventListener('click', async function () {
      notificationToggle.disabled = true;
      try { await nativeConversation.setNotifications(notificationToggle.getAttribute('aria-checked') !== 'true'); }
      catch (_) { announceAgent(tr('Could not change notification settings.', '通知の設定を変更できませんでした。')); }
      await refreshNotifications();
    });
    function onVisible() {
      if (!document.hidden) refreshNotifications();
    }
    panel.onAgentClose = function () {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    refreshNotifications();
  }
  var status = panel.querySelector('#history-storage-status');
  var buttons = panel.querySelectorAll('#history-actions button');
  if (!nativeHistory || !nativeHistory.active) {
    status.textContent = tr('Moving your history has not finished. Check free storage and reopen the app. Your existing chats are kept.', '履歴の移し替えは未完了です。空き容量を確かめ、アプリを開き直してください。既存の会話は残しています。');
    buttons.forEach(function (b) { b.disabled = true; }); return;
  }
  async function refresh() {
    var bytes = await nativeHistory.usage();
    if (panel.isConnected) status.textContent = tr('Storage: ', '使用量: ') + (bytes / 1048576).toFixed(2) + ' MB';
  }
  async function action(task) {
    buttons.forEach(function (b) { b.disabled = true; });
    try { await task(); }
    catch (_) { status.textContent = tr('Could not finish. Check free storage and try again.', '操作を完了できませんでした。空き容量を確かめて再試行してください。'); }
    finally { buttons.forEach(function (b) { b.disabled = false; }); }
  }
  panel.querySelector('#history-export').addEventListener('click', function () {
    action(async function () {
      if (agentBusy) { status.textContent = tr('Export after the reply finishes.', '回答が終わってから書き出してください。'); return; }
      syncCurrentToSaved();
      var payload = agentExportDocument(await nativeHistory.exportData());
      var fs = window.Capacitor.Plugins.Filesystem, share = window.Capacitor.Plugins.Share;
      var path = 'magi-export.json';
      // Share公式プラグインで渡せるcache領域。毎回同じファイルを置き換える。
      await fs.writeFile({ directory: 'CACHE', path: path, encoding: 'utf8', data: JSON.stringify(payload), recursive: true });
      var uri = (await fs.getUri({ directory: 'CACHE', path: path })).uri;
      // 共有先が非同期に読む場合に備え、直後には消さない。次の書き出しで置き換える。
      await share.share({ title: 'MAGI conversations', files: [uri], dialogTitle: 'Export MAGI conversations' });
      await refresh();
    });
  });
  panel.querySelector('#history-clear').addEventListener('click', function () {
    action(async function () {
      if (agentBusy) { status.textContent = tr('Stop the reply before deleting.', '回答を停止してから削除してください。'); return; }
      if (!window.confirm(tr('Delete all conversations and saved images? This cannot be undone.', 'すべての会話と保存画像を削除します。元には戻せません。'))) return;
      if (nativeConversation) await nativeConversation.clear();
      agentInvalidateSuspended(null);
      // 「すべて削除」はこの端末だけの操作。同期はこの印を見て止まり、アカウントの会話を残す。消している間に受け取り直さないように、先に付ける
      localStorage.setItem('magi_history_cleared', String(Date.now()) + '_' + Math.random().toString(36).slice(2));
      await nativeHistory.clear();
      if (!agentTemporary()) resetAgent();
      await nativeHistory.flush();
      await agentRemoveNativeCopies();
    });
  });
  bindAgentHistoryImport(panel, status, refresh);
  try { await refresh(); } catch (_) { status.textContent = tr('Could not read storage usage. Check the saved data.', '使用量を読み込めませんでした。保存状態を確認してください。'); }
}

async function openOriginalImage(target) {
  if (!nativeHistory || !nativeHistory.active) return;
  try {
    var uri = await nativeHistory.imageUri(target.dataset.original);
    var panel = makeAgentPanel('agent-image-panel', tr('Original image', '元の画像'), '<img alt="' + tr('Original attachment', '添付した元の画像') + '" style="max-width:100%;height:auto">');
    if (panel) panel.querySelector('img').src = window.Capacitor.convertFileSrc(uri);
  } catch (_) { announceAgent(tr('Could not open the original image.', '元の画像を開けませんでした。')); }
}
agentLog.addEventListener('click', function (event) {
  var image = event.target.closest('[data-original]');
  if (image) openOriginalImage(image);
});
agentLog.addEventListener('keydown', function (event) {
  if ((event.key === 'Enter' || event.key === ' ') && event.target.matches('[data-original]')) { event.preventDefault(); openOriginalImage(event.target); }
});

// ---- Share conversation ---------------------------------------------------------
function updateAgentActionButtons() {
  var hasHistory = agentHistory && agentHistory.length > 0;
  var shareBtn = document.getElementById('btn-share-agent');
  if (shareBtn) shareBtn.disabled = !hasHistory;
}
// 書き出しの質問に添える添付の注記。画像は枚数、ファイルは名前だけ（どちらも中身は書き出さない）
function agentExportAttachNote(content, images) {
  var files = Array.isArray(content) ? content.filter(function (p) { return p && p.type === 'attachment' && typeof p.name === 'string'; })
    .map(function (p) { return p.name.replace(/\s+/g, ' ').trim().replace(/([\\\[\]<>*`_()#|])/g, '\\$1'); }) : [];
  var notes = [];
  if (images) notes.push(images + ' image attachment' + (images > 1 ? 's' : ''));
  if (files.length) notes.push((files.length > 1 ? 'files: ' : 'file: ') + files.join(', '));
  return notes.length ? '\n\n(' + notes.join('; ') + ')' : '';
}
function getAgentChatMarkdown() {
  if (agentTemporary()) return "";
  if (!agentHistory || agentHistory.length === 0) return '';
  var md = '# MAGI Chat Log\nGenerated on: ' + new Date().toLocaleString() + '\n\n---\n\n';
  cleanHistory(agentHistory).forEach(function (item) {
    if (item.role === 'user') {
      // 画像はサムネの data URL なので本文に埋め込まず、枚数だけ残す。ファイルは名前だけ残す
      md += '## 🧑‍💻 User\n' + contentText(item.content) + agentExportAttachNote(item.content, contentImages(item.content).length) + '\n\n';
      return;
    }
    md += '## ✦ ' + (agentSpeaker(item) || 'MAGI') + '\n' + agentFactMarkdown(item.content, item.sources) + '\n\n';
    if (item.debate) {
      md += '### 🌐 MAGI Deliberation Process\n\n' + magiMarkdown(item.magi, item.debate);
      AGENT_PERSONAS.forEach(function (p) {
        var deb = item.debate[p.codename];
        if (!deb) return;
        md += '#### 🧬 ' + p.codename + ' (' + p.name + ')\n';
        if (deb.round1 && deb.round1 !== '…') md += '* **Initial View:** ' + deb.round1 + '\n';
        if (deb.round2 && deb.round2 !== '…') md += '* **After Debate:** ' + deb.round2 + '\n';
        (Array.isArray(deb.followups) ? deb.followups : []).forEach(function (f) {
          if (f && typeof f.text === 'string' && f.text && f.text !== '…') md += '* **Round ' + f.round + '**' + (typeof f.ask === 'string' && f.ask ? ' (asked: ' + f.ask.replace(/\s+/g, ' ') + ')' : '') + ': ' + f.text + '\n';
        });
        md += '\n';
      });
      md += '---\n\n';
    }
  });
  md += '*Generated by MAGI (tk.st)*\n';
  return md;
}
async function shareAgentChat(btn) {
  var md = getAgentChatMarkdown();
  if (!md) return;
  var shareData = { title: 'MAGI Chat Log', text: md };
  if (navigator.share && navigator.canShare && navigator.canShare(shareData)) {
    try { await navigator.share(shareData); return; }
    catch (err) { if (err.name === 'AbortError') return; console.error('Share failed', err); } // 閉じただけならクリップボードを上書きしない
  }
  try {
    await navigator.clipboard.writeText(md);
    var orig = barTitle.textContent;
    barTitle.textContent = 'COPIED!';
    setTimeout(function () { barTitle.textContent = orig; }, 2000);
  } catch (err) { console.error('Clipboard copy failed', err); }
}

// ---- Wire up ----------------------------------------------------------------
// 回答を待つ間は、入力欄に文字・添付があれば考え直し、無ければ停止（ボタンの形は syncAgentRethinkButton）
agentSendBtn.addEventListener('click', function () { if (agentBusy) { if (agentSendBtn.dataset.rethink) agentRethink(); else agentStop(); } else agentSend(); });
// 物理キーボードのある環境（マウス・トラックパッドが主の入力）だけ Enter で送信、Shift+Enter で改行。
// スマホ・タブレットの Enter は改行のまま（チャットの一般的な動き）で、送信はボタン。Ctrl/⌘+Enter はどこでも送信。
// 日本語入力の変換を確定する Enter では送らない
agentInput.addEventListener('keydown', function (e) {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key !== 'Enter' || e.shiftKey) return;
  var fine = !!(window.matchMedia && window.matchMedia('(hover: hover) and (pointer: fine)').matches);
  if (fine || e.ctrlKey || e.metaKey) { e.preventDefault(); if (agentBusy) agentRethink(); else agentSend(); }
});
document.getElementById('btn-history-agent').addEventListener('click', showHistoryPanel);

// ---- 今日の利用量（MAGIトークン） ---------------------------------------------------
// Worker の上限（IP×UTC日）を読むだけで数えない。旧 Worker や通信の失敗では円グラフごと隠す。
// 新しい円建ての量を優先する。旧 Worker のトークンと回数も表示する。
var usageWrap = document.querySelector('.usage-wrap'), usagePop = document.getElementById('agent-usage-pop');
var usageBtn = document.getElementById('btn-usage'), agentUsage = null, usageLoadedAt = 0, usageRequest = null, usageAgain = false;
function renderUsage() {
  if (!agentUsage) { usageWrap.hidden = true; closeUsagePop(); return; }
  var ja = isJa(), used = agentUsage.used, limit = agentUsage.limit, globalFull = agentUsage.global_full;
  // 全体の上限に達した日は、自分の回数が残っていても送れないので満杯の赤で出す
  var ratio = globalFull ? 1 : Math.min(1, used / limit);
  usageWrap.hidden = false;
  usageWrap.dataset.level = used >= limit || globalFull ? 'full' : ratio >= 0.8 ? 'high' : '';
  usageWrap.querySelector('.usage-fill').setAttribute('stroke-dasharray', (ratio * 100).toFixed(1) + ' 100');
  var cost = agentUsage.unit === 'cost', tokens = cost || agentUsage.unit === 'token';
  var amount = cost ? (used > 0 && used < 0.01 ? '<0.01' : Number(used.toFixed(2)).toString()) : String(used);
  var label = (ja ? '今日の利用 ' + amount + ' / ' + limit + (tokens ? ' MAGIトークン' : '回')
    : "Today's usage: " + amount + ' of ' + limit + (tokens ? ' MAGI tokens' : ''))
    + (globalFull ? (ja ? '（全体の上限に達しました）' : ' (site-wide limit reached)') : '');
  usageBtn.title = label; usageBtn.setAttribute('aria-label', label);
  var reset = new Date(agentUsage.resets_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  usagePop.innerHTML = '<div class="usage-label">' + (ja ? '今日の利用' : "Today's usage") + '</div>'
    + '<div class="usage-count"><b>' + esc(amount) + '</b> / ' + limit + (tokens ? (ja ? ' トークン' : ' tokens') : ja ? ' 回' : '') + '</div>'
    + '<p>' + esc(cost
      ? (ja ? 'IPアドレスごとに1日' + limit + ' MAGIトークンまで使えます。毎日 ' + reset + ' にリセットされます。'
        : 'Each IP address can use ' + limit + ' MAGI tokens per day. Resets daily at ' + reset + '.')
      : tokens
      ? (ja ? 'IPアドレスごとに1日' + limit + ' MAGIトークンまで使えます。速い答えは1、ふつうの討議は8ほど、長い討議は最大20ほどです。毎日 ' + reset + ' に戻ります。'
        : 'Each IP address can use ' + limit + ' MAGI tokens a day. A quick reply uses about 1, a normal debate about 8 and a long debate up to about 20. Resets daily at ' + reset + '.')
      : (ja ? 'IPアドレスごとに1日' + limit + '回まで送れます。毎日 ' + reset + ' に戻ります。'
        : 'Each IP address can send ' + limit + ' messages a day. Resets daily at ' + reset + '.')) + '</p>'
    + (globalFull ? '<p class="usage-warn">' + esc(ja ? '今日は全利用者の合計の上限に達したため、' + reset + ' まで送れません。'
      : 'The site-wide daily limit has been reached. You can send again at ' + reset + '.') + '</p>' : '');
}
// 取得中に呼ばれたら（送信の直後など）、その取得は送信の前の回数かもしれないので、終わってからもう一度読む。
// Worker が応じない（旧版の404・形の違う応答）なら隠し、通信の失敗・6秒の打ち切りでは前の値を残す。
function loadUsage() {
  if (usageRequest) { usageAgain = true; return usageRequest; }
  var controller = new AbortController(), timer = setTimeout(function () { controller.abort(); }, 6000);
  usageRequest = fetch(USAGE_API + '?unit=cost', { cache: 'no-store', signal: controller.signal })
    .then(function (r) {
      if (!r.ok) { agentUsage = null; return; }
      return r.json().then(function (j) {
        var ok = j && Number.isFinite(j.used) && Number.isInteger(j.limit) && j.limit > 0 && j.used >= 0 && !isNaN(Date.parse(j.resets_at));
        agentUsage = ok ? { used: Math.min(j.used, j.limit), limit: j.limit, unit: j.unit === 'cost' || j.unit === 'token' ? j.unit : null, resets_at: j.resets_at, global_full: j.global_full === true } : null;
      });
    })
    .catch(function () {})
    .then(function () {
      clearTimeout(timer); usageLoadedAt = Date.now(); usageRequest = null; renderUsage();
      if (usageAgain) { usageAgain = false; loadUsage(); }
    });
  return usageRequest;
}
function closeUsagePop() {
  if (usagePop.classList.contains('hidden')) return false;
  usagePop.classList.add('hidden'); usageBtn.setAttribute('aria-expanded', 'false');
  return true;
}
usageBtn.addEventListener('click', function () {
  if (closeUsagePop()) return;
  usagePop.classList.remove('hidden'); usageBtn.setAttribute('aria-expanded', 'true');
  loadUsage();
});
document.addEventListener('pointerdown', function (e) { if (!e.target.closest('.usage-wrap')) closeUsagePop(); });
document.addEventListener('keydown', function (e) {
  if (e.key === 'Escape' && closeUsagePop()) { e.preventDefault(); usageBtn.focus({ preventScroll: true }); }
});
// 日をまたいだり、ほかの端末で使ったりした分は、画面に戻ったときに取り直す
document.addEventListener('visibilitychange', function () { if (!document.hidden && Date.now() - usageLoadedAt > 60000) loadUsage(); });
loadUsage();

// kebab dropdown
(function () {
  var moreBtn = document.getElementById('btn-more-agent');
  var moreDropdown = document.getElementById('agent-more-dropdown');
  if (!moreBtn || !moreDropdown) return;
  function setMoreOpen(open) {
    moreDropdown.classList.toggle('hidden', !open);
    moreBtn.setAttribute('aria-expanded', String(open));
  }
  moreBtn.addEventListener('click', function () { setMoreOpen(moreDropdown.classList.contains('hidden')); });
  document.addEventListener('pointerdown', function (e) {
    if (!moreDropdown.classList.contains('hidden') && !e.target.closest('.kebab-wrap')) setMoreOpen(false);
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && !moreDropdown.classList.contains('hidden')) {
      e.preventDefault(); setMoreOpen(false); moreBtn.focus({ preventScroll: true });
    }
  });
  moreDropdown.querySelectorAll('button').forEach(function (item) {
    item.addEventListener('click', function () { setMoreOpen(false); });
  });
})();
document.getElementById('btn-share-agent').addEventListener('click', function (e) { shareAgentChat(e.currentTarget); });
// BUG_REPORT_BEGIN
function showBugReportPanel() {
  // 見た目はアプリ管理に合わせる（本文のカードと画像のカード、丸いボタン）。
  var panel = makeAboutPanel('agent-bug-report-panel', tr('Report a bug', 'バグを報告'),
    '<form id="agent-bug-form" class="agent-about-content"><div class="agent-about-card">'
    + '<div class="agent-bug-label"><label for="agent-bug-message"></label><p id="agent-bug-count">0 / 2000</p></div>'
    + '<textarea id="agent-bug-message" rows="7" maxlength="4000" required aria-describedby="agent-bug-count agent-bug-note"></textarea>'
    + '<p id="agent-bug-note"></p></div>'
    + '<div class="agent-about-card"><div class="agent-bug-attach-row"><div><span class="agent-about-title"></span>'
    + '<p id="agent-bug-limits"></p></div>'
    + '<button type="button" id="agent-bug-attach"></button></div>'
    + '<input id="agent-bug-files" type="file" accept="image/png,image/jpeg,image/webp" multiple hidden>'
    + '<ul id="agent-bug-images"></ul></div>'
    + '<button type="submit" disabled></button><p id="agent-bug-status" role="status"></p></form>');
  if (!panel) return;
  var form = panel.querySelector('form'), input = panel.querySelector('textarea');
  var count = panel.querySelector('#agent-bug-count'), status = panel.querySelector('#agent-bug-status');
  var button = form.querySelector('[type="submit"]'), picker = panel.querySelector('#agent-bug-files');
  var attach = panel.querySelector('#agent-bug-attach'), list = panel.querySelector('#agent-bug-images');
  var pending = false, reading = false, closed = false, images = [], candidateImages = [], reader = null, request = null, retryId = null;
  function update(event) {
    // 超えたときだけ切り詰める（毎回代入すると、打つたびにカーソルが末尾へ飛ぶ）
    var chars = Array.from(input.value);
    if ((!event || !event.isComposing) && chars.length > 2000) { input.value = chars.slice(0, 2000).join(''); chars = chars.slice(0, 2000); }
    if (event) retryId = null;
    var length = chars.length;
    count.textContent = length + ' / 2000';
    button.disabled = pending || reading || !input.value.trim() || length > 2000;
    attach.disabled = pending || reading || images.length >= 3;
    picker.disabled = pending || reading;
    input.readOnly = pending;
    list.querySelectorAll('button').forEach(function (b) { b.disabled = pending || reading; });
  }
  function renderImages() {
    list.replaceChildren();
    images.forEach(function (item) {
      var row = document.createElement('li'), preview = document.createElement('img');
      preview.src = item.url; preview.alt = tr('Attached image: ', '添付画像: ') + item.file.name; preview.title = item.file.name;
      var remove = document.createElement('button'); remove.type = 'button';
      remove.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m6 6 12 12M18 6 6 18"/></svg>';
      remove.setAttribute('aria-label', tr('Remove image: ', '画像を削除: ') + item.file.name); remove.title = tr('Remove image', '画像を削除');
      remove.addEventListener('click', function () {
        if (pending || reading) return;
        images = images.filter(function (value) { return value !== item; });
        URL.revokeObjectURL(item.url); retryId = null; renderImages(); update(); attach.focus();
      });
      row.append(preview, remove); list.appendChild(row);
    });
  }
  var statusText = ['', ''];
  function setStatus(en, ja) {
    statusText = [en, ja];
    status.textContent = tr(en, ja);
  }
  // 言語を変えても、入力欄・添付ファイル・送信中の処理はそのまま残す。
  panel.refreshLanguage = function () {
    panel.querySelector('.agent-page-title').textContent = tr('Report a bug', 'バグを報告');
    form.querySelector('label').textContent = tr('What problem did you experience?', 'どのような問題が発生しましたか？');
    form.querySelector('#agent-bug-note').textContent = tr('Do not include passwords or other sensitive information.', 'パスワードなどの機密情報は入力しないでください。');
    form.querySelector('.agent-about-title').textContent = tr('Images (optional)', '画像（任意）');
    form.querySelector('#agent-bug-limits').textContent = tr('PNG, JPEG or WebP. Up to 3 images, 5 MB each, 10 MB total.', 'PNG・JPEG・WebP、3枚まで。1枚5MB・合計10MB以内。');
    attach.textContent = tr('Attach images', '画像を添付');
    list.setAttribute('aria-label', tr('Attached images', '添付画像'));
    button.textContent = tr('Send', '送信');
    status.textContent = tr(statusText[0], statusText[1]);
    renderImages();
    update();
  };
  panel.refreshLanguage();
  panel.agentUnsaved = function () { return !!input.value.trim() || images.length > 0; };
  var oldClose = panel.onAgentClose;
  panel.onAgentClose = function (hadFocus) {
    closed = true;
    if (reader && reader.readyState === 1) reader.abort();
    if (request) request.abort();
    images.concat(candidateImages).forEach(function (item) { URL.revokeObjectURL(item.url); }); images = []; candidateImages = [];
    if (oldClose) oldClose(hadFocus);
  };
  attach.addEventListener('click', function () { picker.click(); });
  picker.addEventListener('change', async function () {
    if (pending || reading || closed) return;
    var files = Array.from(picker.files || []); picker.value = '';
    if (!files.length) return;
    var candidates = candidateImages = [], size = images.reduce(function (sum, item) { return sum + item.file.size; }, 0);
    reading = true; update(); setStatus('Loading images…', '画像を読み込み中…');
    try {
      if (images.length + files.length > 3) throw new Error('limits');
      for (var file of files) {
        size += file.size;
        if (!file.size || file.size > 5 * 1048576 || size > 10 * 1048576) throw new Error('limits');
        var head = Array.from(new Uint8Array(await file.slice(0, 12).arrayBuffer())).map(function (v) { return String.fromCharCode(v); }).join('');
        if (closed) return;
        var type = head.startsWith('\x89PNG\r\n\x1a\n') ? 'image/png' : head.startsWith('\xff\xd8\xff') ? 'image/jpeg'
          : head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP' ? 'image/webp' : null;
        if (!type || (file.type && file.type !== type)) throw new Error('format');
        var item = { file: file, type: type, url: URL.createObjectURL(file) }; candidates.push(item);
        var preview = new Image(); preview.src = item.url; await preview.decode();
        if (closed) return;
      }
      images = images.concat(candidates); candidates = []; candidateImages = []; retryId = null;
      renderImages(); setStatus('', '');
    } catch (_) {
      if (!closed) setStatus('Could not attach images. Choose readable PNG, JPEG or WebP files within the limits.', '画像を添付できませんでした。上限内の読み込めるPNG・JPEG・WebPを選んでください。');
    } finally {
      candidates.forEach(function (item) { URL.revokeObjectURL(item.url); });
      candidateImages = []; reading = false; if (!closed) update();
    }
  });
  input.addEventListener('input', update);
  input.addEventListener('compositionend', update);
  function readImage(item) {
    return new Promise(function (resolve, reject) {
      var current = reader = new FileReader();
      // 読み終えたら参照を外す（画像の中身を画面を閉じるまで持たない）
      current.onload = function () { if (reader === current) reader = null; resolve({ type: item.type, content: String(current.result).split(',')[1] }); };
      current.onerror = current.onabort = function () { if (reader === current) reader = null; reject(new Error('read_failed')); };
      reader.readAsDataURL(item.file);
    });
  }
  form.addEventListener('submit', async function (event) {
    event.preventDefault();
    if (pending || reading || closed || !input.value.trim() || Array.from(input.value).length > 2000) return;
    pending = true; update(); setStatus('Sending…', '送信中…');
    var timer;
    try {
      if (!retryId) retryId = crypto.randomUUID();
      var payload = { message: input.value, report_id: retryId };
      if (images.length) {
        payload.images = [];
        for (var item of images) { payload.images.push(await readImage(item)); if (closed) return; }
      }
      request = new AbortController(); timer = setTimeout(function () { request.abort(); }, 30000);
      var response = await fetch(AGENT_API.replace(/\/chat$/, '/bug-report'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: request.signal
      });
      // 上限（429）や障害で JSON 以外が返っても、状態の判定まで進める
      var result = await response.json().catch(function () { return null; });
      if (closed) return;
      if (!response.ok || !result || result.ok !== true || (images.length && result.images !== images.length)) {
        if (response.status === 429) setStatus('Too many reports. Please try again later.', '送信の上限に達しました。時間を置いてお試しください。');
        else setStatus('Could not send. Your text and images are kept; please try again later.', '送信できませんでした。本文と画像は残っています。時間を置いて再試行してください。');
        return;
      }
      input.value = ''; retryId = null;
      images.forEach(function (item) { URL.revokeObjectURL(item.url); }); images = []; renderImages();
      setStatus('Thank you. Your report has been sent.', '報告を送信しました。ありがとうございます。');
    } catch (_) { if (!closed) setStatus('Could not send. Your text and images are kept; check your connection and try again.', '送信できませんでした。本文と画像は残っています。接続を確認して再試行してください。'); }
    finally { clearTimeout(timer); request = null; pending = false; if (!closed) update(); }
  });
  input.focus();
}
// BUG_REPORT_END

document.getElementById('btn-about-agent').addEventListener('click', showAboutPanel);

// カラーモードは app-theme.js が描画前に反映し、保存と端末のテーマへの追従も受け持つ
function agentColorMode() { return window.MagiTheme.mode(); }
function setAgentColorMode(mode) { window.MagiTheme.setMode(mode); }
function setLanguage(lang) {
  window.MagiLanguage.choose(lang);
  applyLanguage();
}
// 固定の文言は data-ja（文字）・data-ja-title・data-ja-aria・data-ja-ph（入力欄の例文）に日本語を持たせ、英語は最初の値を data-en* に控える。
// JavaScript が毎回決める名前（送信・音声・利用回数のボタン）は HTML に日本語を持たせず、ここで呼ぶ関数が決める。
// 描いた後の会話とスプラッシュは描き直す。回答の途中なら会話は描き直さず、これから出る分から切り替わる。
function applyStaticLanguage() {
  var ja = isJa();
  [['data-ja', 'ja', 'en', null], ['data-ja-title', 'jaTitle', 'enTitle', 'title'], ['data-ja-aria', 'jaAria', 'enAria', 'aria-label'], ['data-ja-ph', 'jaPh', 'enPh', 'placeholder']].forEach(function (row) {
    var jaKey = row[1], enKey = row[2], target = row[3];
    document.querySelectorAll('[' + row[0] + ']').forEach(function (el) {
      if (el.dataset[enKey] === undefined) el.dataset[enKey] = target ? el.getAttribute(target) || '' : el.textContent;
      var value = ja ? el.dataset[jaKey] : el.dataset[enKey];
      if (target) el.setAttribute(target, value); else el.textContent = value;
    });
  });
  agentClarifyPlaceholder(['補足があれば入力', 'Add details if needed'].indexOf(agentInput.placeholder) >= 0);
  labelSendButton();
  renderAgentSuggest(); renderUsage();
  renderAgentReplyMode();
  agentLog.querySelectorAll('.md-code-copy').forEach(function (b) { clearTimeout(b._copyTimer); b.textContent = ja ? 'コピー' : 'Copy'; });
  var mentionList = document.getElementById('agent-mention');
  if (mentionList) mentionList.setAttribute('aria-label', tr('Personas', '人格'));
  var banner = document.getElementById('app-update');
  if (banner && banner.dataset.version) labelAppUpdate(banner);
}
function applyLanguage() {
  applyStaticLanguage();
  if (!agentBusy) {
    closeAgentPanels(); closeAttachMenu(); setAgentModeMenu(false); closeRatePops(false);
    if (agentHistory.length) renderHistoryToLog(agentHistory);
    else if (agentLog.querySelector('.agent-splash')) renderAgentSplash();
  }
}

applyStaticLanguage();

// service worker (PWA)
if ('serviceWorker' in navigator) {
  if (!nativeAndroid) {
    window.addEventListener('load', function () { navigator.serviceWorker.register('sw.js').catch(function () { }); });
  } else {
    // APKのwwwを毎回使う。同版候補の上書きでもPWAキャッシュを引き継がない。
    navigator.serviceWorker.getRegistrations().then(function (registrations) {
      return Promise.all(registrations.map(function (registration) { return registration.unregister(); }));
    }).then(function () { return caches.keys(); }).then(function (keys) {
      return Promise.all(keys.filter(function (key) { return key.indexOf('magi-shell-') === 0; }).map(function (key) { return caches.delete(key); }));
    }).catch(function () {});
  }
}

// APP_UPDATE_BEGIN
// ネイティブだけが公開Releaseを確認する。自動は1日1回、「MAGIについて」の「バージョン情報」は押すたび。遅延・失敗は会話に影響させない。
// タグの版は X.Y・X.Y.Z・旧表記 X.YZ（Zは1〜9）。比べる値は versionCode と同じ X×100＋Y×10＋Z（7.25 と 7.2.5 は同じ）。
function releaseVersion(tag) {
  var match = typeof tag === 'string' && /^v(\d{1,2})\.(\d)(?:([1-9])|\.([1-9]))?$/.exec(tag);
  return !match ? null : match[4] ? [Number(match[1]), match[2], match[4]] : [Number(match[1]), match[2] + (match[3] || '')];
}
function releaseCode(parts) { return parts[0] * 100 + (parts.length === 3 ? Number(parts[1]) * 10 + Number(parts[2]) : Number(parts[1].padEnd(2, '0'))); }
function newerRelease(parts, current) {
  var installed = typeof current === 'string' ? releaseVersion('v' + current) : null;
  return !!parts && !!installed && releaseCode(parts) > releaseCode(installed);
}
function updateStore(key, value) { try { localStorage.setItem(key, value); } catch (_) {} }
// ネイティブが返す失敗の理由ごとに、利用者が次にできることを書く。知らない理由は従来の文言。
function updateFailureText(code) {
  if (code === 'busy') return tr('The update is already downloading. Wait a moment and try again.', 'アップデートをダウンロード中です。少し待ってから、もう一度お試しください。');
  if (code === 'probe_build') return tr('This is MAGI b3, a test build, so it does not update itself. Open the regular MAGI app to update, or get it from the download page.', 'このアプリは検査用の「MAGI b3」なので、アプリ内では更新しません。通常の「MAGI」を開いて更新するか、ダウンロードページから入手してください。');
  if (code === 'package_mismatch') return tr('The downloaded file is for a different app, so it cannot replace this one. Get MAGI from the download page.', 'ダウンロードしたファイルが、このアプリとは別のアプリ用でした。このアプリには入れられません。ダウンロードページから入手してください。');
  if (code === 'signature_mismatch') return tr('The update is signed differently from this app, so Android cannot install it over this copy. To switch, uninstall this app and install from the download page. Chats stored only on this device will be deleted.', 'このアプリと署名が違うため、上書きで更新できません。入れ替えるには、このアプリをアンインストールしてからダウンロードページで入れ直してください。この端末だけにある会話は消えます。');
  if (code === 'not_newer') return tr('The downloaded version is not newer than this app, so it cannot be installed over it.', 'ダウンロードした版が、入っている版より新しくないため入れられません。');
  return tr('Could not download or verify the update. Try again, or use the download page.', 'アップデートを取得・確認できませんでした。もう一度お試しいただくか、ダウンロードページから入手してください。');
}
// 公開中の最新Releaseを5秒で諦めて取る。APKの添付にGitHubが記録したSHA-256があれば返し、ネイティブはそれと照合してから入れる。
async function fetchLatestRelease() {
  var controller = new AbortController(), timer;
  try {
    var data = await Promise.race([
      fetch('https://api.github.com/repos/tk33r1/st/releases/latest', { signal: controller.signal, headers: { Accept: 'application/vnd.github+json' } })
        .then(function (res) { if (!res.ok) throw new Error('release unavailable'); return res.json(); }),
      new Promise(function (_, reject) { timer = setTimeout(function () { controller.abort(); reject(new Error('release timeout')); }, 5000); })
    ]);
    var parts = releaseVersion(data && data.tag_name);
    if (!parts || data.draft || data.prerelease) return null;
    var apk = (Array.isArray(data.assets) ? data.assets : []).filter(function (a) { return a && a.name === 'magi-android.apk'; })[0];
    var digest = apk && typeof apk.digest === 'string' && /^sha256:([0-9a-f]{64})$/.exec(apk.digest);
    return { version: parts.join('.'), newer: newerRelease(parts, APP_VERSION), sha256: digest ? digest[1] : '' };
  } finally { clearTimeout(timer); }
}
async function checkAppUpdate() {
  try {
    if (!window.Capacitor || !window.Capacitor.isNativePlatform()) return;
    var now = Date.now(), last = Number(safeGet('magi_update_checked'));
    if (last > 0 && now >= last && now - last < 86400000) return;
    updateStore('magi_update_checked', String(now));
    var release = await fetchLatestRelease();
    if (!release || !release.newer) return;
    var version = release.version;
    if (safeGet('magi_update_dismissed') === version) return;
    var banner = document.getElementById('app-update');
    if (!banner) return;
    banner.dataset.version = version;
    labelAppUpdate(banner);
    var close = banner.querySelector('button');
    close.onclick = function () { banner.hidden = true; updateStore('magi_update_dismissed', version); };
    // アプリ内で入れられる版は、ブラウザへ出さずに同じパネルを開く。
    banner.querySelector('a').onclick = function (event) {
      if (!window.Capacitor.Plugins || !window.Capacitor.Plugins.MagiUpdate) return;
      event.preventDefault(); showAppUpdatePanel();
    };
    banner.hidden = false;
  } catch (_) { /* 機内モード・保存不可・壊れた応答でも起動を続ける */ }
}
// 「MAGIについて」の「バージョン情報」。新しい版はネイティブがAPKを落とし、SHA-256・署名・versionCodeを照合してからAndroidのインストーラーを開く。
// 照合用のSHA-256が無い・プラグインが無いときは、ダウンロードページへの案内だけにする。
function showAppUpdatePanel() {
  var plugin = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.MagiUpdate;
  var panel = makeAboutPanel('agent-update-panel', tr('Version information', 'バージョン情報'), aboutBody(
    aboutVersionCard(tr('Installed: ', 'このアプリ: ') + 'ver ' + APP_VERSION, '<p id="app-update-status" role="status"></p>'
    + '<div class="agent-about-actions"><button type="button" id="app-update-action" hidden></button>'
    + '<a id="app-update-page" href="https://tk.st/magi-app/android/" target="_blank" rel="noopener noreferrer" hidden>' + tr('Open the download page', 'ダウンロードページを開く') + '</a></div>')
    + aboutHistoryRow()));
  if (!panel) return;
  panel.querySelector('.agent-open-versions').addEventListener('click', showVersionsPanel);
  var status = panel.querySelector('#app-update-status'), action = panel.querySelector('#app-update-action'), page = panel.querySelector('#app-update-page');
  var release = null;
  function show(text, button, onclick, fallback) {
    status.textContent = text;
    action.hidden = !button; action.disabled = false; action.textContent = button || ''; action.onclick = onclick || null;
    page.hidden = !fallback;
  }
  function showInstallPermissionHelp(profile) {
    show(profile
      ? tr('This copy of MAGI cannot install updates from this profile. Open MAGI in your main profile and update it there. You can also download the APK in your main profile from the link below. Your chats stay in each profile.', 'このプロファイルではアプリ内から更新できません。通常側のMAGIを開いて更新するか、通常側で下のリンクからAPKを入手してください。会話はそれぞれのプロファイルに残ります。')
      : tr('Install permission was not granted to this copy of MAGI. If it already looks allowed, you may be viewing settings for another profile. Update from MAGI or the download page in your main profile. This screen will not reopen permission settings automatically.', 'このMAGIにはインストールの許可が反映されていません。許可済みに見える場合は、別のプロファイルの設定を開いている可能性があります。通常側のMAGI、またはダウンロードページから更新してください。許可画面へは自動で戻りません。'), '', null, true);
  }
  async function check() {
    show(tr('Checking…', '確認しています…'));
    try { release = await fetchLatestRelease(); } catch (_) { release = null; }
    if (!panel.isConnected) return;
    if (!release) return show(tr('Could not check for updates. Check your connection and try again.', 'アップデートを確認できませんでした。通信を確かめて、もう一度お試しください。'), tr('Try again', '再試行'), check);
    if (!release.newer) return show(tr('You have the latest version.', '最新のバージョンです。'));
    var found = tr('Version ' + release.version + ' is available.', '新しいバージョン（' + release.version + '）があります。');
    if (!plugin || !release.sha256) return show(found + tr(' Get it from the download page.', 'ダウンロードページから入手してください。'), '', null, true);
    // 旧APKのプラグインにはinformationが無い。取得失敗でも従来の更新操作は残す。
    if (typeof plugin.information === 'function') {
      try {
        var info = await plugin.information();
        if (!panel.isConnected) return;
        if (info.probe) return show(found + updateFailureText('probe_build'), '', null, true);
        if (info.needsMainProfile) return showInstallPermissionHelp(true);
      } catch (_) { if (!panel.isConnected) return; }
    }
    show(found, tr('Update', 'アップデート'), install);
  }
  async function install() {
    // 入れ替えるとアプリが終了するので、回答の受信中は始めない。
    if (agentBusy) return show(tr('Update after the reply finishes.', '回答が終わってからアップデートしてください。'), tr('Update', 'アップデート'), install);
    action.disabled = true;
    status.textContent = tr('Downloading…', 'ダウンロードしています…');
    var listener = await plugin.addListener('progress', function (event) {
      if (!panel.isConnected) return;
      status.textContent = event.phase === 'permission'
        ? tr('Turn on “Allow from this source” for MAGI, then go back.', 'MAGIの「この提供元のアプリを許可」をオンにして、戻ってください。')
        : tr('Downloading… ', 'ダウンロードしています… ') + (event.total > 0 ? Math.min(100, Math.floor(event.received * 100 / event.total)) + '%' : (event.received / 1048576).toFixed(1) + ' MB');
    });
    try {
      var result = await plugin.install({ version: release.version, sha256: release.sha256 });
      if (!panel.isConnected) return;
      if (result.state === 'installer') show(tr('The installer is open. Follow the steps on screen, then reopen MAGI.', 'インストール画面を開きました。画面の案内に従って更新し、MAGIを開き直してください。'));
      else showInstallPermissionHelp(result.state === 'profile');
    } catch (error) {
      if (!panel.isConnected) return;
      // 入れ直しても結果が変わらない理由には「再試行」を出さない。
      var code = error && error.code, settled = /^(probe_build|package_mismatch|signature_mismatch|not_newer)$/.test(code || '');
      show(updateFailureText(code), settled ? '' : tr('Try again', '再試行'), settled ? null : install, true);
    } finally { listener.remove(); }
  }
  panel.querySelector('.agent-page-back').focus();
  check();
}
function labelAppUpdate(banner) {
  var ja = document.documentElement.lang === 'ja', version = banner.dataset.version;
  banner.querySelector('.app-update-text').textContent = ja ? '新しいバージョン（' + version + '）があります' : 'Version ' + version + ' is available';
  banner.querySelector('a').textContent = ja ? 'ダウンロード' : 'Download';
  banner.querySelector('button').setAttribute('aria-label', ja ? 'この版の通知を閉じる' : 'Dismiss this version');
}
// APP_UPDATE_END

// 認識器の音量を中央から左右へ流す。音量通知が途切れたら静かに戻し、発話の状態は文字でも伝える。
function createVoiceMeter() {
  var meter = document.getElementById('agent-voice-meter'), label = document.getElementById('agent-voice-state');
  var wave = document.getElementById('agent-voice-wave'), reduced = matchMedia('(prefers-reduced-motion: reduce)');
  var samples = new Array(21).fill(0), peak = 0, timer = null, phase = '';
  var floor = null, span = 6;
  // 認識器によって音量の基準と幅が違う。静かなときの値を基準に、直近の声の強さで感度を調整する。
  function relativeLevel(rms) {
    if (floor === null) floor = phase === 'speech' ? rms - 3 : rms;
    floor = Math.min(floor, rms);
    if (phase !== 'speech') floor += (rms - floor) * 0.02;
    var above = Math.max(0, rms - floor - 0.15);
    span = Math.max(0.75, span * 0.95 + above * 0.05, above * 0.6);
    return above / (above + span * 0.5);
  }
  for (var i = 0; i < samples.length * 2 - 1; i++) wave.appendChild(document.createElement('i'));
  function draw() {
    samples.pop(); samples.unshift(peak);
    peak *= 0.55;
    for (var i = 0; i < wave.children.length; i++) {
      var distance = Math.abs(i - samples.length + 1);
      var level = reduced.matches ? samples[0] : samples[distance];
      wave.children[i].style.height = (3 + Math.round(25 * level * (1 - distance / 28))) + 'px';
    }
    if (Math.max.apply(null, samples) < 0.01) { clearInterval(timer); timer = null; }
  }
  return function signal(next, rms) {
    if (next === 'level') {
      if (!Number.isFinite(rms) || !phase || phase === 'end') return;
      if (phase === 'starting') signal('ready');
      peak = Math.max(peak, relativeLevel(rms));
      if (!timer && peak > 0) { timer = setInterval(draw, 65); draw(); }
      return;
    }
    if (next === 'starting' || next === 'end' || !next) {
      clearInterval(timer); timer = null; peak = 0; floor = null; span = 6; samples.fill(0); draw();
    }
    phase = next;
    meter.hidden = !phase;
    wave.hidden = phase === 'starting' || phase === 'end';
    label.classList.toggle('sr-only', !wave.hidden);
    document.getElementById('agent-voice-stop').disabled = phase === 'end';
    label.textContent = !phase ? '' : phase === 'starting' ? tr('Starting…', '準備中…')
      : phase === 'end' ? tr('Processing…', '認識中…')
      : phase === 'speech' ? tr('Hearing you', '音声を検出') : tr('Listening', '聞き取り中');
  };
}
async function initNativeInputs() {
  if (!nativeAndroid || !window.MagiNativeInput) return;
  var cap = window.Capacitor, voice = document.getElementById('agent-voice');
  if (!cap.Plugins.MagiShare && !cap.Plugins.SpeechRecognition) return;
  if (cap.Plugins.MagiShare && AGENT_PRIVACY_FEATURES.indexOf('share') < 0) AGENT_PRIVACY_FEATURES.push('share');
  var readingShared = tr('Reading shared data…', '共有された内容を読み込み中…');
  var voiceSignal = createVoiceMeter(), composer = document.getElementById('agent-composer');
  var cancel = document.getElementById('agent-voice-cancel'), stop = document.getElementById('agent-voice-stop');
  nativeInput = window.MagiNativeInput.create({ cap: cap,
    generation: function () { return agentGen; },
    beginShare: function () { agentEndTemporary(); syncCurrentToSaved(); resetAgent(); sharedLoading = true; announceAgent(readingShared); },
    endShare: function (token) {
      if (token !== agentGen) return;
      sharedLoading = false;
      if (agentStatusEl.textContent === readingShared) announceAgent(tr('Shared content is ready.', '共有された内容を入力しました。'));
    },
    // コードから値を入れると input が起きないので、予測入力の表示（空欄のときだけ重ねる）もここで合わせる
    setDraft: function (text) { agentInput.value = text; fitAgentInput(); renderAgentSuggest(); },
    setShared: setSharedDocument,
    attach: addAttachments,
    // 読み上げだけでなく、添付の欄にも短く出して画面で分かるようにする。
    notice: function (text) { text = pickLang(text); announceAgent(text); noticeAttach(text); },
    appendDraft: function (text) { agentInput.value += (agentInput.value && text ? '\n' : '') + text; fitAgentInput(); renderAgentSuggest(); },
    interim: function (text) {
      var field = document.getElementById('agent-voice-interim');
      field.textContent = text; field.scrollTop = field.scrollHeight;
    },
    voiceSignal: voiceSignal,
    voiceState: function (on) {
      var focused = document.activeElement;
      composer.classList.toggle('is-recording', on);
      if (on) {
        voiceSignal('starting');
        if (focused === voice || focused === agentInput) cancel.focus({ preventScroll: true });
      } else {
        voiceSignal('');
        if (focused === cancel || focused === stop) voice.focus({ preventScroll: true });
        fitAgentInput();
      }
      voice.setAttribute('aria-pressed', String(on));
    }
  });
  await nativeInput.init();
  document.addEventListener('visibilitychange', function () { if (document.hidden) nativeInput.finishVoice(); });
  // 音声認識のサービスが無い環境（セキュアフォルダなど）ではマイクを出さない。
  if (cap.Plugins.SpeechRecognition && await nativeInput.voiceAvailable()) {
    voice.hidden = false;
    cancel.addEventListener('click', function () { nativeInput.stopVoice(); });
    stop.addEventListener('click', function () { nativeInput.finishVoice(); });
    voice.addEventListener('click', function () {
      if (!agentTemporary() && !agentBusy && !agentClosed && !sharedLoading) nativeInput.startVoice();
    });
  }
}
async function recoverNativeConversation(id) {
  if (!nativeConversation || agentBusy || historyLoading || id !== currentSessionId) return;
  var rows = await nativeConversation.pending();
  if (agentBusy || id !== currentSessionId) return;
  for (var row of rows.filter(function (r) { return r.sessionId === id; }).sort(function (a, b) { return a.startedAt - b.startedAt; })) {
    if (agentHistory.some(function (m) { return m.role === 'assistant' && m.native_request === row.id; })) {
      await nativeHistory.flush(); await nativeConversation.acknowledge(row.id); continue;
    }
    var last = agentHistory.at(-1);
    if (last && last.role === 'user' && last.native_request === row.id) { await agentSend(row); return; }
    // 削除・古い版からの変更で対応する往復が無い列を、新しい質問として送らない。
    announceAgent(tr('A pending reply could not be matched to this conversation.', '受信データと会話の対応を確認できませんでした。'));
  }
}
function openNativeConversationLink(value) {
  if (typeof accountReceive === 'function' && accountReceive(value)) return; // サインインから戻った（account.js）
  var target = window.MagiNativeWidget.link(value), id = target && target.id;
  // カメラ・アルバムはネイティブが開く。選ばれた画像は共有と同じく新しい会話に入るので、取り消したときは今の会話のまま。
  if (target && (target.action === 'camera' || target.action === 'album')) return;
  if (target && (target.action === 'new' || target.action === 'voice')) {
    syncCurrentToSaved(); resetAgent(); agentInput.focus({ preventScroll: true });
    if (target.action === 'voice') {
      var generation = agentGen;
      nativeInputReady.then(function () {
        function start() {
          if (generation === agentGen && nativeInput && !agentBusy && !agentClosed && !sharedLoading) nativeInput.startVoice();
        }
        if (!document.hidden) start();
        else document.addEventListener('visibilitychange', function visible() {
          if (!document.hidden) { document.removeEventListener('visibilitychange', visible); start(); }
        });
      });
    }
    return;
  }
  var sessions = readSavedSessions();
  if (!id || !sessions.some(function (s) { return s.id === id; })) { syncCurrentToSaved(); resetAgent(); return; }
  closeAgentPanels();
  if (id !== currentSessionId) loadSavedSession(id);
  else if (!agentBusy) recoverNativeConversation(id).catch(function () { announceAgent(tr('Could not recover the pending reply.', '未保存の回答を復元できませんでした。')); });
}
async function initNativeConversationLinks() {
  await initNativeLinks(openNativeConversationLink);
  await recoverNativeConversation(currentSessionId);
}
async function initNativeLinks(open) {
  var app = window.Capacitor.Plugins.App;
  if (!app) return;
  await app.addListener('appUrlOpen', function (event) { if (event && typeof event.url === 'string') open(event.url); });
  var launch = app.getLaunchUrl ? await app.getLaunchUrl() : null;
  if (launch && launch.url) open(launch.url);
}
// Web/PWA：保存した会話を IndexedDB へ移す。切り替え済みの端末では作った時点から使い、読み込みは裏で進める（web-history.js）。
function initWebHistory() {
  try {
    if (!window.MagiWebHistory || !window.indexedDB) return;
    webHistory = window.MagiWebHistory.create({ legacy: localStorage, indexedDB: window.indexedDB, locks: navigator.locks,
      clean: function (s) { return s && typeof s === 'object' ? Object.assign({}, s, { history: cleanHistory(s.history) }) : null; },
      onChange: function (ids) { agentSavedSessionsChanged(ids); },
      onConflict: function (info) { announceAgent(agentHistoryConflictText(info)); },
      onError: function () { announceAgent(tr('Could not save your chat history in this browser. Export your chats and reopen MAGI. No chats were deleted.', 'このブラウザに会話を保存できませんでした。会話を書き出してから、MAGIを開き直してください。会話は削除していません。')); } });
    webHistory.init();
  } catch (_) { webHistory = null; }
}
// APK に同梱した専用コードだけを、Android の履歴を開く前に読み込む。
function loadNativeScripts() {
  // 履歴以外は個別に利用可否を判定する。任意の機能の読み込み失敗で保存済みの会話を開けなくしない。
  return Promise.allSettled([
    'native-history.js?v=20261025_2', 'vendor/Readability.js?v=0.6.0',
    'native-input.js?v=20261220_3', 'native-widget.js?v=20261022_1',
    'native-background.js?v=20261229_1', 'native-location.js?v=20261025_2'
  ].map(function (src) {
    return new Promise(function (resolve, reject) {
      var script = document.createElement('script');
      script.onload = resolve; script.onerror = reject;
      script.src = src; document.head.appendChild(script);
    });
  }));
}
async function initHistoryStorage() {
  if (!nativeAndroid) { initWebHistory(); initAgent(); return; }
  var appRoot = document.getElementById('app');
  appRoot.inert = true;
  announceAgent(tr('Opening saved conversations…', '保存した会話を開いています…'));
  try {
    await loadNativeScripts();
    var fs = window.Capacitor.Plugins && window.Capacitor.Plugins.Filesystem;
    if (!fs || !window.MagiNativeHistory) throw new Error('history_plugin_unavailable');
    nativeHistory = window.MagiNativeHistory.create({
      fs: fs, legacy: localStorage, cleanHistory: cleanHistory,
      onError: function () { announceAgent(tr('Could not save your history. Check free storage and reopen the app. No existing chats were deleted.', '履歴を保存できませんでした。空き容量を確かめ、アプリを開き直してください。既存の会話は削除していません。')); }
    });
    var migrated = await nativeHistory.init();
    loadCurrentSessionMeta();
    initAgent();
    if (window.MagiNativeConversation && nativeHistory.active) {
      nativeConversation = await window.MagiNativeConversation.create({ cap: window.Capacitor, notice: function (text) { text = pickLang(text); announceAgent(text); noticeAttach(text); } });
    }
    historyLoading = false; appRoot.inert = false;
    if (typeof accountAutoSync === 'function') accountAutoSync(); // 先にサインインの状態が届いていたら、会話を開けたここで同期を始める
    announceAgent(migrated ? '' : tr('Could not move your history. Chats are opened from the previous storage. Check free storage and reopen the app.', '履歴を移し替えられませんでした。会話は元の保存先から開いています。空き容量を確かめ、アプリを開き直してください。'));
    nativeInputReady = initNativeInputs().catch(function () { announceAgent('Could not initialize sharing or voice input. / 共有・音声入力を準備できませんでした。'); });
    if (window.MagiNativeWidget && nativeHistory.active) {
      nativeWidget = await window.MagiNativeWidget.create({ cap: window.Capacitor });
    }
    if (nativeConversation) initNativeConversationLinks().catch(function () { announceAgent('Could not recover the pending reply. / 未保存の回答を復元できませんでした。'); });
    // 会話の受信を準備できなかったときも、サインインからは戻れるようにする
    else if (typeof accountReceive === 'function') initNativeLinks(accountReceive).catch(function () {});
  } catch (_) {
    // 移行済みファイルが読めないときは、新規データで上書きしない。
    announceAgent(tr('Could not open your saved history. Reopen the app.', '保存した履歴を開けませんでした。アプリを開き直してください。'));
  }
}
initHistoryStorage();
// 先頭の @ で人格の候補を出す（MAGI_CHAT_TOOLS の mountAgentMention。両画面で同じ区画なので、起動は各画面の初期化で呼ぶ）
mountAgentMention();
checkAppUpdate();
if (WEB_INSTALL && location.hash === '#install') showInstallPanel();

// NATIVE_SHELL_BEGIN
// Androidだけで、ビルド時に注入される橋渡しを使う。Web/PWAでは触らない。
(function () {
  var cap = window.Capacitor;
  if (!cap || !cap.isNativePlatform() || cap.getPlatform() !== 'android') return;
  var app = cap.Plugins && cap.Plugins.App, bars = cap.Plugins && cap.Plugins.SystemBars;
  if (!app || !bars) return;
  function syncBars() {
    var dark = document.documentElement.getAttribute('data-theme') === 'dark';
    bars.setStyle({ style: dark ? 'DARK' : 'LIGHT' }).catch(function () {});
  }
  new MutationObserver(syncBars).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  syncBars();
  app.addListener('backButton', function (event) {
    if (closeAgentEmojiPicker(true)) return;
    if (closeAgentPrivacyDialog()) return;
    // パネルやメニューを閉じる操作で、会話や入力中の文は消さない。
    if (closeAttachMenu()) return;
    if (setAgentModeMenu(false)) return;
    if (closePromptMenu()) return;
    if (backAgentPage(true)) return;
    if (document.querySelector('.agent-panel')) { closeAgentPanels(); return; }
    if (closeUsagePop()) return;
    var menu = document.getElementById('agent-more-dropdown');
    if (menu && !menu.classList.contains('hidden')) { menu.classList.add('hidden'); var moreBtn = document.getElementById('btn-more-agent'); if (moreBtn && moreBtn.setAttribute) moreBtn.setAttribute('aria-expanded', 'false'); return; }
    if (document.querySelector('.rate-pop')) { closeRatePops(true); return; }
    if (event.canGoBack) window.history.back();
    else app.exitApp().catch(function () {});
  });
})();
// NATIVE_SHELL_END
