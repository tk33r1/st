/* MAGI の画面（iPhone・PC の Web アプリと Android アプリ）の、tk.st のアカウントと同期。設計は workers/accounts/ログイン設計書.md。
 * - Web アプリは、同じ tk.st の Cookie でサインインする。iPhone のホーム画面のアプリは Safari と保存が別なので、ここでサインインする。
 * - Android アプリは、端末のブラウザでサインインし、アプリへ戻ったときの1回限りの合図を、アプリ用の合い鍵に替える（accountReceive）。
 * - 方法の追加とアカウントの削除は、トップページの「アカウントの管理」でする。
 * app.js の後に読む。app.js からは accountDeleted・accountTouch・accountReceive・paintAccount・showAccountPanel を呼ぶ。 */
// ACCOUNT_SYNC_BEGIN（会話と設定の同期。画面・通信・保存先は外から渡す。test-accounts.mjs がここだけを取り出して確かめる）
/* - 端末の保存はそのまま使い、アカウントの内容と両方向に合わせる。どちらかを黙って捨てない。
 * - 会話ごとに「最後に合わせた版」（rev と中身の hash）を覚え、片方だけが変わっていればそちらを採る。両方で変わっていれば、
 *   続きになっている方（長い方）を採り、枝分かれしていれば両方を別の会話として残す。
 * - ほかの端末から消すのは、本人が消した会話だけ。上限で一覧から外れた会話や、ブラウザが消した保存は、削除とみなさない。
 * - 設定は、最後に合わせた中身（body）も覚える。記憶を両方の端末で変えたとき、消した項目と増えた項目を見分けるため。
 * - 保存量の上限で断られた分（full）は、中身が変わるか、何かが消えて空きができるか、1日たつまで送り直さない。
 * - 呼び方は、プロフィールの名前と同じもの（accounts Worker がそろえる）。カスタム指示が両方で違うときは、どちらを使うかを本人に選んでもらうまで、どちらも変えない。
 * - 画像と共有した記事の付いた会話も送る（2026-12-28 から。画像は履歴に残す小さいもの）。それより前の画面はこの2つを読めないので、
 *   サーバーが、画像や記事を落とした写しでの上書きを断る（v: 2 を付けない送り方）。一時チャットは扱わない。 */
function createAccountSync(io) {
  var STATE = 'magi_sync_v1', DELETED = 'magi_sync_deleted_v1', CHOICES = 'magi_sync_choices_v1', CLEARED = 'magi_history_cleared';
  var MAX_BYTES = 1850000, BATCH_BYTES = 1200000, BATCH_ITEMS = 10;
  var running = null, again = false;
  function read(key, fallback) { try { return JSON.parse(io.storage.getItem(key)) || fallback; } catch (_) { return fallback; } }
  function write(key, value) { io.storage.setItem(key, JSON.stringify(value)); }
  function table(value) { return Object.assign(Object.create(null), value); }
  function state() {
    var s = read(STATE, null);
    if (!s || s.v !== 1) return { v: 1, owner: null, on: false, cursor: 0, items: table(), full: table() };
    s.items = table(s.items); s.full = table(s.full);
    return s;
  }
  // 通信・保存を待つ間に同期を止めたり始め直したりしたら、古い応答を端末に反映しない。
  function checkActive(s) {
    var now = state();
    if (!now.on || now.owner !== s.owner || now.epoch !== s.epoch || now.generation !== s.generation) throw stop('off');
    checkCleared(s);
  }
  function save(s) { checkActive(s); write(STATE, s); }
  function choices() { return table(read(CHOICES, {})); }
  function deletions() { return table(read(DELETED, {})); }
  function forget(key) { var d = deletions(); if (key in d) { delete d[key]; write(DELETED, d); } }
  function stop(reason) { var error = new Error(reason); error.code = reason; return error; }
  // 受け取った会話に、この端末にある元の写真の名前（file）を付け直す
  function keepFiles(remote, local) {
    var files = {}, found = false;
    function each(row, run) { row.history.forEach(function (message) { if (Array.isArray(message.content)) message.content.forEach(function (part) { if (part && part.type === 'image_url') run(part); }); }); }
    each(local, function (part) { if (part.file) { files[part.image_url.url] = part.file; found = true; } });
    if (!found) return remote;
    var copy = JSON.parse(JSON.stringify(remote));
    each(copy, function (part) { if (files[part.image_url.url]) part.file = files[part.image_url.url]; });
    return copy;
  }
  function starts(short, long) {
    return short.length <= long.length && short.every(function (row, i) { return JSON.stringify(row) === JSON.stringify(long[i]); });
  }
  // 「履歴をすべて削除」はこの端末だけの操作。アカウントの会話を巻き込まず、通信の途中で消しても戻さないように、同期を止める
  function checkCleared(s) { if (s.cleared !== io.storage.getItem(CLEARED)) { turnOff(); throw stop('cleared'); } }
  // 受け取った変更を端末に重ねる。読むところから書くところまで待たない（間に会話が進むと、古い一覧で上書きする）
  async function apply(s, items) {
    checkActive(s);
    if (io.busy()) throw stop('busy');
    var chats = io.readChats();
    if (!chats) throw stop('storage');
    var list = chats.slice(), touched = [], copies = 0, settings = io.readSettings(), changed = {}, asked = choices(), dropped = deletions();
    items.forEach(function (item) {
      var known = s.items[item.id];
      if (item.body === null) s.full = table(); // 空きができた。断られた分も送り直す
      if (item.id.indexOf('set:') === 0) {
        var name = item.id.slice(4), own = settings[name], theirs = item.body === null ? null : io.cleanSetting(name, item.body);
        if (theirs === null) { s.items[item.id] = { rev: item.rev, hash: own === undefined ? '' : io.hash(own) }; return; }
        s.items[item.id] = { rev: item.rev, hash: io.hash(theirs), body: theirs };
        var pending = name in asked;
        if (own === theirs) { if (pending) { delete asked[name]; write(CHOICES, asked); } return; }
        // 両方で変わっていれば、混ぜ方は mergeSetting が決める。文字列でなければ、本人に選んでもらうもの（{ own } は、選んでもらう間この端末で使う中身）
        var both = own !== undefined && !(known && known.hash === io.hash(own));
        var value = both ? io.mergeSetting(name, own, theirs, known && known.body, pending) : theirs, ask = typeof value !== 'string';
        if (ask) { asked[name] = theirs; value = value ? value.own : own; }
        else if (pending) delete asked[name];
        if (ask || pending) write(CHOICES, asked);
        if (value !== own) settings[name] = changed[name] = value;
        return;
      }
      if (item.id.indexOf('chat:') !== 0) return;
      var id = item.id.slice(5), at = list.findIndex(function (row) { return row.id === id; }), local = at < 0 ? null : list[at];
      var mine = local && io.cleanChat(local), mineHash = mine ? io.hash(JSON.stringify(mine)) : '';
      if (item.body === null) {
        if (item.id in dropped) forget(item.id);
        if (mine && known && known.hash === mineHash) { list.splice(at, 1); touched.push(id); delete s.items[item.id]; }
        else if (local) s.items[item.id] = { rev: item.rev, hash: '' }; // この端末で続きを書いていた。消さずに送り直す
        else delete s.items[item.id];
        return;
      }
      var remote = io.cleanChat(item.body);
      if (!remote || remote.id !== id) { s.items[item.id] = { rev: item.rev, hash: mineHash, skip: true }; return; }
      var remoteHash = io.hash(JSON.stringify(remote));
      if (item.id in dropped) {
        if (known && known.rev === item.rev) return;
        forget(item.id); // 消した後に、ほかの端末で続きが書かれていた。その続きを残す
      }
      if (local && !mine) { s.items[item.id] = { rev: item.rev, hash: '', skip: true }; return; } // この端末の版を読めない。端末の内容を残す
      var before = known && known.hash;
      s.items[item.id] = { rev: item.rev, hash: remoteHash };
      if (!local) { if (known && known.rev === item.rev) return; list.push(remote); touched.push(id); return; }
      if (mineHash === remoteHash) return;
      if (before !== mineHash) {
        var same = starts(mine.history, remote.history) && starts(remote.history, mine.history);
        if (same ? mine.timestamp > remote.timestamp : starts(remote.history, mine.history)) return; // 端末の方が先に進んでいる。このあと送る
        if (!starts(mine.history, remote.history)) { list.push(Object.assign({}, local, { id: io.newId() })); copies++; }
      }
      list[at] = keepFiles(remote, local); touched.push(id);
    });
    // 一覧の上限で外してよいのは、アカウントと同じ中身だと確かめた会話だけ
    if (touched.length || copies) {
      await io.writeChats(list, touched, function (row) {
        var chat = io.cleanChat(row), known = chat && s.items['chat:' + chat.id];
        return !!known && known.hash === io.hash(JSON.stringify(chat));
      });
      checkActive(s);
    }
    if (Object.keys(changed).length) io.writeSettings(changed);
    if (copies) io.onCopies(copies);
  }
  async function pull(s) {
    for (;;) {
      checkActive(s);
      var page = await io.request('GET', 'magi/sync?epoch=' + s.epoch + '&since=' + s.cursor);
      if (page.items.length) await apply(s, page.items);
      s.cursor = page.cursor;
      save(s);
      if (!page.more) return;
    }
  }
  // この端末の変更を送る。ほかの端末が先に書いていたら混ぜて、もう一度送る（戻り値 true）
  async function push(s, report) {
    checkActive(s);
    if (io.busy()) throw stop('busy');
    var chats = io.readChats(), queue = [], dropped = deletions(), settings = io.readSettings(), asked = choices(), retry = false;
    if (!chats) throw stop('storage');
    report.skipped = 0;
    Object.keys(dropped).forEach(function (key) {
      if (s.items[key]) queue.push({ id: key, base: s.items[key].rev, body: null, bytes: 0 });
      else forget(key); // まだ送っていない会話だった
    });
    function add(key, body, hash) {
      var known = s.items[key];
      if (known && known.hash === hash) return;
      if (s.full[key] === hash) { report.full = true; return; }
      var bytes = new TextEncoder().encode(JSON.stringify(body)).length;
      if (bytes > MAX_BYTES) { report.skipped++; return; }
      queue.push({ id: key, base: known ? known.rev : 0, body: body, hash: hash, bytes: bytes });
    }
    chats.forEach(function (row) {
      if (('chat:' + row.id) in dropped) return;
      var chat = io.cleanChat(row);
      if (chat) add('chat:' + chat.id, chat, io.hash(JSON.stringify(chat))); else report.skipped++;
    });
    Object.keys(settings).forEach(function (name) { if (!(name in asked)) add('set:' + name, settings[name], io.hash(settings[name])); });
    while (queue.length) {
      var batch = [], bytes = 0;
      while (queue.length && batch.length < BATCH_ITEMS && (!batch.length || bytes + queue[0].bytes <= BATCH_BYTES)) { bytes += queue[0].bytes; batch.push(queue.shift()); }
      var answer = await io.request('POST', 'magi/sync', { v: 2, epoch: s.epoch, items: batch.map(function (row) { return { id: row.id, base: row.base, body: row.body }; }) });
      checkActive(s); // 削除の印を消す前に、送信時の同期が続いていることを確かめる
      var conflicts = [];
      answer.results.forEach(function (result) {
        var sent = batch.find(function (row) { return row.id === result.id; });
        if (result.status === 'ok') {
          delete s.full[sent.id];
          if (sent.body === null) { forget(sent.id); delete s.items[sent.id]; s.full = table(); }
          else { s.items[sent.id] = { rev: result.rev, hash: sent.hash }; if (sent.id.indexOf('set:') === 0) s.items[sent.id].body = sent.body; }
          if (result.rev === s.cursor + 1) s.cursor = result.rev; // 自分の書き込みだけなら、受け取り直さない
        }
        else if (result.status === 'conflict') { conflicts.push(result); retry = true; }
        else if (result.status === 'full') { report.full = true; s.full[sent.id] = sent.hash; }
        else retry = true;
      });
      if (conflicts.length) await apply(s, conflicts);
      save(s);
    }
    return retry;
  }
  async function run(owner) {
    var s = state(), report = { skipped: 0, full: false };
    if (!s.on || s.owner !== owner) return null;
    if (io.busy()) throw stop('busy');
    checkCleared(s);
    // 画像と記事を同期する前の版が飛ばした会話を、最初から受け取り直す
    if (!s.media) {
      Object.keys(s.items).forEach(function (key) { if (s.items[key].skip) delete s.items[key]; });
      s.cursor = 0; s.media = true; save(s);
    }
    var chats = io.readChats();
    // 会話の保存だけがブラウザに消された。最初から受け取り直す
    if (chats && !chats.length && Object.keys(s.items).some(function (key) { return key.indexOf('chat:') === 0 && !s.items[key].skip; })
      && !Object.keys(deletions()).length) {
      Object.keys(s.items).forEach(function (key) { if (key.indexOf('chat:') === 0) delete s.items[key]; });
      s.cursor = 0;
    }
    if (!(io.now() - s.fullAt < 86400000)) { s.full = table(); s.fullAt = io.now(); }
    // 送ってから受け取る。先に受け取ると、この端末にしか無い会話が、送る前に一覧の上限で外れる
    var more = await push(s, report);
    await pull(s);
    for (var i = 0; i < 4 && (more || i === 0); i++) { more = await push(s, report); if (more) await pull(s); }
    s.at = io.now(); save(s);
    return report;
  }
  function turnOff() { var s = state(); s.on = false; delete s.left; write(STATE, s); }
  return {
    maxBytes: MAX_BYTES,
    state: state,
    turnOn: function (owner, epoch) {
      var s = state();
      s.generation = (s.generation || 0) + 1;
      // 同じ人が戻ったら、続きから始める。サインアウト中の設定の変更を、アカウントの古い内容で上書きしないため
      if (s.left && s.owner === owner && s.epoch === epoch && s.cleared === io.storage.getItem(CLEARED)) { s.on = true; delete s.left; write(STATE, s); return; }
      io.startSettings();
      write(STATE, { v: 1, owner: owner, epoch: epoch, generation: s.generation, on: true, media: true, cursor: 0, items: {}, cleared: io.storage.getItem(CLEARED), at: s.owner === owner ? s.at : undefined });
      write(DELETED, {}); write(CHOICES, {});
    },
    turnOff: turnOff,
    // サインアウト。最後に合わせた版と、まだ送っていない削除の印を残して止める。別のアカウントの続きには触らない
    leave: function (owner) { var s = state(); if (s.owner !== owner) return; s.on = false; s.left = true; write(STATE, s); },
    deleted: function (id) { if (!state().on) return; var d = deletions(); d['chat:' + id] = 1; try { write(DELETED, d); } catch (_) {} }, // 容量が足りず印を残せなくても、この端末の削除は止めない
    choices: function () { return Object.keys(choices()); },
    choose: function (name, account) {
      var asked = choices(), theirs = asked[name];
      delete asked[name]; write(CHOICES, asked);
      if (account && theirs !== undefined) { var values = {}; values[name] = io.takeSetting(name, io.readSettings()[name], theirs); io.writeSettings(values); }
    },
    // 重なった呼び出しは1つにまとめ、終わってからもう一度だけ動かす
    run: function (owner) {
      if (running) { again = true; return running; }
      running = Promise.resolve(io.lock(function () { return run(owner); })).finally(function () { running = null; if (again) { again = false; io.schedule(); } });
      return running;
    }
  };
}
// ACCOUNT_SYNC_END
// ACCOUNT_DATA_BEGIN（同期する会話と設定の検査。MAGI のアプリの account.js と同じ中身。test-accounts.mjs が一致を確かめる）
const ACCOUNT_SETTINGS = ['magi_personalization_v1', 'magi_memory_v1', 'magi_reply_mode', 'magi_debate_open', 'magi_mode_enabled', 'magi_emoji_recent'];
// 共有した記事の検査。上限は app.js の cleanAgentShared と同じ
function accountCleanShared(value) {
  if (!value || !['title', 'url', 'text'].every(key => typeof value[key] === 'string') || value.title.length > 200 || value.url.length > 2000 || value.text.length > 6000 || !value.title.trim() || !value.text.trim()) return null;
  if (value.url) { try { if (!/^https?:$/.test(new URL(value.url).protocol)) return null; } catch (_) { return null; } }
  return { title: value.title, url: value.url, text: value.text };
}
// 会話と設定の検査は、書き出し・読み込みと同じものを通す（壊れた値や、知らない設定を入れない）
function accountCleanChat(row) {
  try {
    const chat = agentImportSession(row, 0);
    if (!chat) return null;
    // 画像は、履歴に残す小さいものを送る。file は、その端末だけにある元の写真の名前（Android）なので送らない
    chat.history = chat.history.map(message => !Array.isArray(message.content) || !message.content.some(part => 'file' in part) ? message
      : { ...message, content: message.content.map(({ file, ...part }) => part) });
    // 共有した記事を使うのは Android だけ。ほかの画面も、受け取ったまま返す
    const shared = accountCleanShared(row.shared);
    if (shared) chat.shared = shared; else delete chat.shared;
    return chat;
  } catch (_) { return null; }
}
function accountCleanSetting(name, value) {
  if (!ACCOUNT_SETTINGS.includes(name)) return null;
  try { return agentParseImport(JSON.stringify({ schema: AGENT_EXPORT_SCHEMA, version: 2, sessions: [], settings: { [name]: value } })).settings[name] ?? null; }
  catch (_) { return null; }
}
// base は、この端末が最後にアカウントと合わせた中身（初めて合わせるときは無い）
function accountMergeSetting(name, own, theirs, base, pending) {
  if (name === 'magi_personalization_v1') {
    // 片方だけが変えた項目は、変えた方を採る。両方で変わっていれば、呼び方はアカウントの方（プロフィールの名前と同じもの）、カスタム指示は空でない方
    const mine = JSON.parse(own), account = JSON.parse(theirs), before = base ? JSON.parse(base) : {};
    const pick = (key, last = before[key]) => {
      const a = mine[key], b = account[key];
      return b === last ? a : a === last || a === b || !a.trim() ? b : !b.trim() ? a : null;
    };
    const called = pick('preferred_name') ?? account.preferred_name, instructions = pick('custom_instructions', pending ? null : before.custom_instructions); // 選んでもらっている間は、前に合わせた版が無いものとして比べる
    const merged = accountCleanSetting(name, JSON.stringify({ version: 1, enabled: true, preferred_name: called, custom_instructions: instructions ?? mine.custom_instructions })) ?? theirs;
    return instructions === null ? { own: merged } : merged; // 指示は本人に選んでもらう。呼び方は、選ぶ前からそろえておく
  }
  if (name !== 'magi_memory_v1') return theirs;
  // 記憶は両方の項目を合わせる。ただし、前回は両方にあって片方から消えた項目は、消したものとして戻さない
  const mine = JSON.parse(own), merged = JSON.parse(theirs), before = base ? JSON.parse(base) : null;
  const keysOf = value => new Set(value.items.map(item => agentMemoryKey(item.text)));
  const synced = before ? keysOf(before) : new Set(), kept = keysOf(mine), keys = keysOf(merged);
  if (before && mine.enabled !== before.enabled) merged.enabled = mine.enabled;
  merged.items = merged.items.filter(item => kept.has(agentMemoryKey(item.text)) || !synced.has(agentMemoryKey(item.text)));
  for (const item of mine.items) {
    if (keys.has(agentMemoryKey(item.text)) || synced.has(agentMemoryKey(item.text)) || merged.items.length >= AGENT_MEMORY_MAX
      || agentMemoryLength(merged.items) + Array.from(item.text).length > AGENT_MEMORY_TOTAL_MAX) continue;
    keys.add(agentMemoryKey(item.text)); merged.items.push(item);
  }
  return accountCleanSetting(name, JSON.stringify(merged)) ?? theirs;
}
// 本人がアカウントの内容を選んだとき。選ぶのはカスタム指示だけで、呼び方はこの端末の今のものを残す
function accountTakeSetting(name, own, theirs) {
  if (name !== 'magi_personalization_v1' || own === undefined) return theirs;
  return accountCleanSetting(name, JSON.stringify({ ...JSON.parse(theirs), enabled: true, preferred_name: JSON.parse(own).preferred_name })) ?? theirs;
}
function accountReadSettings() {
  const out = {};
  for (const name of ACCOUNT_SETTINGS) {
    const value = safeGet(name), clean = value === null ? null : accountCleanSetting(name, value);
    if (clean !== null) out[name] = clean;
  }
  return out;
}
// ACCOUNT_DATA_END
// ACCOUNT_LOGOUT_BEGIN（トップページとアプリで共通。同期の時刻だけで消さず、最後に保存できた内容と比較する）
let accountExit = null, accountSyncRunning = 0;
const accountNative = () => typeof nativeAndroid !== 'undefined' && nativeAndroid;
const accountLogoutKeys = ['magi_sync_v1', 'magi_sync_deleted_v1', 'magi_sync_choices_v1'];
const accountTabs = (() => { try { return accountNative() ? null : new BroadcastChannel('magi-tabs'); } catch (_) { return null; } })();
function accountEditing() {
  return !!document.querySelector('#agent-settings-panel .personal-actions:not([hidden])')
    || [...document.querySelectorAll('#memory-editor textarea')].some(area => area.value !== area.defaultValue);
}
// このタブの書きかけの印。一時チャットの間よけてある通常チャットの書きかけも数える
function accountUnsent() {
  const temporary = agentTemporary(), editing = accountEditing();
  const drafts = [agentPrivacyState.suspended, agentPrivacyState.recovery].filter(saved => saved && !saved.deleted).map(saved => [saved.draft, saved.attachments]);
  if (!temporary) drafts.push([agentInput.value, attachments]);
  const written = drafts.filter(([draft, files]) => draft || files.length);
  if (!written.length && !editing && (temporary || !agentBusy && !agentPrivacyState.preparing)) return '';
  const edits = editing ? [...document.querySelectorAll('#agent-settings-panel textarea')].map(area => area.value) : [];
  return window.MagiWebHistory.hash(JSON.stringify([written, edits]));
}
// 消すのを待つ間に変わったかを比べる、この画面の内容。一時チャットも含む。最後に確かめた直後、最初に待つ前に取る
function accountScreen() {
  return { talk: JSON.stringify([currentSessionId, agentHistory, agentBusy, agentPrivacyState.preparing]),
    words: JSON.stringify([accountUnsent(), agentTemporary(), agentInput.value, attachments, typeof agentShared === 'undefined' ? null : agentShared]) };
}
// 保存先を消し終えた後、画面も空にする。待つ間に書き足したものがあれば残し、true を返す（会話が進んでいれば、画面ごと残す）
function accountResetCleared(before) {
  const now = accountScreen(), talked = now.talk !== before.talk, changed = talked || now.words !== before.words;
  agentInvalidateSuspended(null, changed);
  if (!changed) resetAgent(true);
  else if (!talked && !agentTemporary()) resetAgent(true, true);
  return changed;
}
accountTabs?.addEventListener('message', ({ data }) => {
  // 別のタブで人が替わったか、残っていた内容の扱いを選んだ。見えたままのタブも読み直し、前の人のつもりで書いた会話を次の人に混ぜない
  if (data?.account) { if (account && (account.user?.ref !== data.account || accountOtherOwner)) refreshAccount().then(() => renderAccount(), () => {}); return; }
  // 別のタブでサインアウトした。書きかけと一時チャットも残さない。保存した会話は、そのタブが片付ける
  if (data?.settle && account?.user?.ref === data.owner) {
    const tab = Math.random();
    accountTabs.postMessage({ settling: data.settle, tab });
    (agentTemporary() ? Promise.resolve() : accountStopReply()).then(() => webHistory?.flush()).catch(() => {}).then(() => accountTabs.postMessage({ settled: data.settle, tab }));
    return;
  }
  if (data?.signedOut && account?.user?.ref === data.signedOut) {
    agentInvalidateSuspended(null); agentHistory = []; resetAgent(true); accountForget(data.signedOut);
    // つながっていなくても、この後に書いた会話を前の人のものとして見せない
    clearTimeout(accountTimer); accountTimer = 0; accountExit = null; accountOtherOwner = false;
    account = { ...account, user: null };
    if (typeof restoreMeditation === 'function') restoreMeditation();
    renderAccount();
    refreshAccount().then(() => renderAccount(), () => {});
  }
});
// 端末の内容
function accountLocalCopy() {
  const chats = agentStoredSessions(), settings = ACCOUNT_SETTINGS.map(key => localStorage.getItem(key));
  const current = ['magi_current_history', 'magi_current_history_id', 'magi_current_session_id', 'magi_current_shared'].map(key => safeGet(key));
  return { chats, settings, current };
}
// 端末の会話と設定の中身の印。一覧の並びは、開き直すと変わることがあるので問わない
const accountMark = ({ chats, settings, current }, sort = true) => window.MagiWebHistory.hash(JSON.stringify([sort ? chats.slice().sort((a, b) => a.id < b.id ? -1 : 1) : chats, settings,
  chats.some(chat => JSON.stringify(chat.history) === current[0]) ? null : current[0]]));
// 端末に残っている内容が、いまの人のものだと言えないか。別の人のものが残っていると分かったときに印を付け、その後に中身が変わっていれば、
// 前の持ち主が戻っても確かめる（間に使った人の会話を、持ち主のアカウントへ送らない）
const accountLeftKey = 'tk.account.left';
function accountForeign(state, ref) {
  if (!state.owner || state.owner !== ref) return !!state.owner;
  const left = localStorage.getItem(accountLeftKey);
  if (left === null) return false;
  const copy = accountLocalCopy();
  return left !== accountMark(copy) && left !== accountMark(copy, false); // 後ろは、2026-12-28 までの印
}
function accountMarkLeft() {
  if (localStorage.getItem(accountLeftKey) !== null) return;
  try { localStorage.setItem(accountLeftKey, accountMark(accountLocalCopy())); }
  catch (_) { // 容量が足りず印を残せない。だれのものか分からない端末として、持ち主が戻っても聞く
    localStorage.setItem('magi_sync_v1', JSON.stringify({ v: 1, owner: '?', on: false, generation: accountSync.state().generation }));
  }
}
// 端末の設定を消す。settings（消してよいと確かめた値）から変わっていたものは残し、true を返す
function accountClearSettings(settings, typed) {
  let left = false;
  ACCOUNT_SETTINGS.forEach((key, i) => {
    const now = localStorage.getItem(key);
    if (settings && now !== null && now !== settings[i]) left = true; else localStorage.removeItem(key);
  });
  refreshAgentPersonalization();
  const panel = document.getElementById('agent-settings-panel');
  if (!panel) { agentReplyModeValue = undefined; renderAgentReplyMode(); }
  else if (!typed) agentRefreshImportedSettings(panel, ACCOUNT_SETTINGS); // 書き始めた設定の欄は、空の値で上書きしない
  return left;
}
// 同期を始める前に、別の人の内容が残っていないかを確かめる。残っていれば true（扱いを本人に聞く）、まだ読めなければ null。
// 会話も記憶もなく、細かな設定だけが残っているときは、次の人に混ぜないように消す
function accountLeftover(ref, waited) {
  if (!accountForeign(accountSync.state(), ref)) return false;
  const local = accountHasLocalData(waited);
  if (local === null) return null;
  if (local) accountMarkLeft();
  const s = accountSync.state();
  if (s.on || s.left && s.owner === ref) accountSync.turnOff(); // 間に使った人の変更を、持ち主の変更として続きから送らない
  if (!local) accountClearSettings(null, accountEditing());
  return local;
}
// アカウントにあると確かめられないものが、端末に残っていないか。無ければ ''。あれば、その理由を返す
function accountUnsaved({ chats, settings, current }, owner) {
  const s = accountSync.state(), parse = value => JSON.parse(value || 'null');
  if (accountNative() ? !nativeHistory?.active || agentCurrentRestore || sharedLoading || historyLoading : !webHistory?.loaded || webHistory.mode !== 'idb') return 'storage';
  const live = s.owner === owner && s.epoch === account.user.epoch && s.cleared === localStorage.getItem('magi_history_cleared');
  const saved = (key, value) => { const item = live && s.items[key]; return !!item && !item.skip && item.hash === window.MagiWebHistory.hash(value); };
  const [deleted, choices] = accountLogoutKeys.slice(1).map(key => live && parse(localStorage.getItem(key)) || {});
  if (Object.keys(choices).length) return 'choice';
  const all = chats.filter(row => row && row.mode !== 'temporary'), talk = parse(current[0]);
  const talkId = !accountNative() && current[1] || current[2]; // current[1] は Web の組の印。アプリには、前の保存先の古い値が残ることがある
  if (Array.isArray(talk) && talk.length && !all.some(row => row.id === talkId)) return 'chats';
  if (Object.keys(deleted).length || all.some(row => { const chat = accountCleanChat(row); return !chat || !saved('chat:' + chat.id, JSON.stringify(chat)); })) return 'chats';
  return ACCOUNT_SETTINGS.some((name, i) => { const value = settings[i] === null ? null : accountCleanSetting(name, settings[i]); return value !== null && !saved('set:' + name, value); }) ? 'chats' : '';
}
const accountPause = ms => new Promise(done => setTimeout(done, ms));
// 端末に、いまの人のものだと言えない内容があるか。サインアウトや切り替えでは、同期も削除もしない
const accountOthers = owner => accountOtherOwner || accountForeign(accountSync.state(), owner);
// 途中の回答を止め、ふつうの会話を保存する。ほかのタブから頼まれたときも使う（accountSettleTabs）
async function accountStopReply() {
  const waiting = () => agentBusy || agentPrivacyState.preparing;
  for (let i = 0; i < 20 && waiting(); i++) {
    if (agentPrivacyState.preparing) cancelAgentPrivacyPreparation(); // 送る前の確認中。止めると、書いた文は入力欄に戻る
    agentStop();
    await accountPause(100);
  }
  if (waiting()) {
    const talk = agentHistory; // 止まらなければ手を離す。質問は会話に残す
    dropAgentRequest(); agentBusy = false;
    if (!agentTemporary()) { agentHistory = talk; safeStore('magi_current_history', agentHistory); }
  }
  syncCurrentToSaved();
}
// 途中のことを終わらせて、送れる形にする。一時チャットと設定の書きかけは閉じる（端末に残さない）
async function accountSettle() {
  await accountStopReply();
  if (agentTemporary()) await toggleAgentTemporary().catch(() => {});
  if (agentTemporary()) agentEndTemporary();
  if (accountEditing()) closeAgentPanels();
  syncCurrentToSaved();
}
// ほかのタブで途中の回答も止めて保存してもらい、終わるのを待つ。書きかけと一時チャットは、サインアウトが済むまで触らない
async function accountSettleTabs(owner) {
  if (!accountTabs) return true;
  const settle = Math.random().toString(36).slice(2), tabs = new Set();
  let heard = false;
  const listen = ({ data }) => { if (data?.settling === settle) { heard = true; tabs.add(data.tab); } else if (data?.settled === settle) tabs.delete(data.tab); };
  accountTabs.addEventListener('message', listen);
  accountTabs.postMessage({ settle, owner });
  await accountPause(200);
  for (let i = 0; i < 250 && tabs.size; i++) await accountPause(100); // 見えていないタブは、待ち時間が延びる
  accountTabs.removeEventListener('message', listen);
  if (heard) await accountPause(100); // 保存した会話がこのタブに届くのを待つ
  return !tabs.size;
}
// 前の同期で送れないと分かっているもの。途中の回答や一時チャットに触る前にやめる
function accountKnownBlock({ chats }) {
  const s = accountSync.state(), rows = chats.filter(row => row && row.mode !== 'temporary').map(accountCleanChat);
  if (rows.some(chat => !chat || new TextEncoder().encode(JSON.stringify(chat)).length > accountSync.maxBytes)) return 'large';
  if (Object.keys(JSON.parse(localStorage.getItem(accountLogoutKeys[1]) || '{}')).length) return ''; // 消した分を送れば、空きができる
  return rows.some(chat => s.full['chat:' + chat.id] === window.MagiWebHistory.hash(JSON.stringify(chat))) && Date.now() - s.fullAt < 86400000 ? 'full' : '';
}
// サインアウトや切り替えの前に、端末の内容を全部アカウントへ送り、あると確かめる。送り切れたら { copy }、送れないものがあれば { why }、待つ間に人が替わったら null
async function accountSyncAll(owner) {
  clearTimeout(accountTimer); accountTimer = 0;
  const gone = () => account?.user?.ref !== owner, lost = error => error?.status ? 'failed' : 'offline';
  if (!accountNative() && webHistory && !webHistory.loaded) await webHistory.ready.catch(() => {}); // 開いた直後でも、保存した会話を確かめてから
  let now;
  try { now = await accountRequest('GET', 'session'); } catch (error) { return gone() ? null : { why: lost(error) }; } // つながらなければ、途中の回答や一時チャットに触る前にやめる
  if (gone()) return null;
  const ended = now.user?.ref !== owner; // セッションが先に終わっていると送れない。もう全部送ってあれば、そのまま進める
  if (!ended && now.user.epoch !== account.user.epoch) account = now;
  // 移行前の保存（localStorage）は消さずに残っている。古い画面が後から書いた分があれば、先に取り込む
  if (!accountNative()) await webHistory?.importLegacy().catch(() => {});
  const known = ended ? '' : ['choice', 'storage'].find(why => why === accountUnsaved(accountLocalCopy(), owner)) || accountKnownBlock(accountLocalCopy());
  if (known) return { why: known };
  if (!await accountSettleTabs(owner)) return gone() ? null : { why: 'failed' };
  await accountSettle();
  if (!ended && !await accountSendRest(owner)) return gone() ? null : { why: 'failed' };
  if (gone()) return null;
  let why = '', copy = null;
  for (let i = 0; i < 60; i++) {
    let report = null, error = null;
    if (!ended) {
      if (!accountSyncing()) accountSync.turnOn(owner, account.user.epoch); // 「履歴をすべて削除」などで止まっていた
      try { report = await accountSync.run(owner); } catch (e) { error = e; }
      if (gone()) return null;
      syncCurrentToSaved();
    }
    copy = accountLocalCopy(); // ここで確かめた中身を、そのまま返す。後から増えたものを、送ったものとして消さない
    why = accountUnsaved(copy, owner);
    if (!why && ended && accountRestLeft()) return { why: 'ended' };
    if (!why) break;
    if (ended) return { why: 'ended' };
    if (why === 'choice') return { why };
    if (report?.full) return { why: 'full' };
    if (report?.skipped) return { why: 'large' };
    if (error && !['busy', 'cleared', 'off'].includes(error.code)) return { why: error.code === 'storage' ? 'storage' : error.status === 401 ? 'ended' : lost(error) };
    await accountPause(report ? 50 : 500); // ほかのタブが同期しているか、会話を開いている途中
    if (gone()) return null;
  }
  return why ? { why: why === 'storage' ? why : 'failed' } : { copy };
}
// MAGI のほかに送るもの（トップページの実績と瞑想の進み）。全部送れたら true
async function accountSendRest(owner) {
  if (typeof sendAchievements !== 'function') return true;
  await sendAchievements(true);
  for (let i = 0; i < 50 && meditationSaving.has(owner); i++) await accountPause(100);
  await saveMeditation();
  return account?.user?.ref === owner && !accountRestLeft();
}
const accountRestLeft = () => typeof sendAchievements === 'function' && !!account?.user && (achUnsaved() || (account.user.meditation || 0) < meditationStage);
// 確かめた中身と同じときだけ、端末から消す
async function accountClearCopy(copy) {
  const rows = new Map(copy.chats.map(row => [row.id, JSON.stringify(row)]));
  await accountClearLocalMagi(stored => stored.length === rows.size && stored.every(row => rows.get(row.id) === JSON.stringify(row)), copy.settings);
  for (const key of accountLogoutKeys) localStorage.removeItem(key);
}
function accountSyncLabel() {
  if (!navigator.onLine) return tr('Offline', 'オフライン');
  if (!accountSyncing()) return tr('Sync stopped', '同期停止中');
  if (accountSyncRunning) return tr('Syncing…', '同期中…');
  if (accountChoice() || accountSyncNote) return tr('Check sync status', '同期状況を確認してください');
  if (accountTimer) return tr('Waiting to sync', '同期待ち');
  const at = accountSync.state().at, day = new Date(at).toDateString() === new Date().toDateString() ? {} : { month: 'short', day: 'numeric' };
  return at ? tr('Synced at ', '同期済み · ') + new Date(at).toLocaleString(tr('en', 'ja'), { ...day, hour: '2-digit', minute: '2-digit' })
    : tr('Waiting to sync', '同期待ち');
}
const accountWhy = why => ({
  offline: tr('Could not sync. Check your connection and retry.', '同期できませんでした。接続を確認して再試行してください。'),
  ended: tr('Your sign-in expired, so this device could not sync. Sign in again to sync.', 'サインインの期限が切れていて、同期できません。もう一度サインインすると同期できます。'),
  full: tr('Your account storage is full, so some chats could not sync. Delete chats you no longer need and retry.', 'アカウントの保存量が上限で、同期できない会話があります。要らない会話を削除して再試行してください。'),
  large: tr('Some chats are too large to sync.', '大きすぎて同期できない会話があります。'),
  choice: tr('Your custom instructions differ between this device and your account. Choose which to use first.', 'カスタム指示が、この端末とアカウントで違います。先に、どちらを使うか選んでください。'),
  storage: tr('Saved chats could not be opened, so they could not sync.', '保存した会話を開けないので、同期できません。')
})[why] || tr('Could not sync. Try again later.', '同期できませんでした。時間をおいて再試行してください。');
function accountExitText() {
  const { phase, why } = accountExit;
  return phase === 'blocked' ? accountWhy(why) : phase === 'saving' ? tr('Syncing…', '同期しています…')
    : phase === 'failed' ? tr('Could not confirm sign-out. Check your connection and retry.', 'サインアウトを確認できませんでした。接続を確認して再試行してください。') : tr('Signing out…', 'サインアウトしています…');
}
// 端末を片付けたが、サーバーに届いていないサインアウト。次につながったときに終わらせ、それまではサインインしていないものとして見せる
const accountGoneKey = 'tk.account.gone';
async function accountFinishGone(current) {
  const gone = localStorage.getItem(accountGoneKey);
  if (gone === null) return current;
  // アプリでは、合い鍵を一時的に読めないだけでも、サインインしていないと返る。あとで読めた合い鍵で戻らないように、そのときも終わらせる
  if (current.user?.ref === gone || accountNative() && !current.user) {
    const before = account;
    account = current; // 送る印は、このサインインのもの
    const sent = accountRequest('POST', 'logout', { all: false }, true);
    account = before;
    try { await sent; } catch (error) { if (error.status !== 401) { accountGoneSoon(30000); return { ...current, user: null }; } }
    current = { ...current, user: null };
  }
  if (localStorage.getItem(accountGoneKey) === gone) localStorage.removeItem(accountGoneKey);
  return current;
}
// 画面を開いたままでも、つながったら終わらせる
let accountGoneTimer = 0;
function accountGoneSoon(wait = 0) {
  clearTimeout(accountGoneTimer);
  if (localStorage.getItem(accountGoneKey) !== null) accountGoneTimer = setTimeout(() => refreshAccount().catch(() => accountGoneSoon(30000)), wait);
}
// 終わっていないサインアウトがあれば、新しいサインインの前に終わらせる（後からだと、新しい方を終わらせてしまう）
async function accountBeforeStart() {
  if (localStorage.getItem(accountGoneKey) === null) return;
  await refreshAccount();
  if (localStorage.getItem(accountGoneKey) !== null) throw new Error('sign_out_pending');
}
// 先に全部同期し、端末には何も残さない（2026-12-28 の本人の希望）。「前回使用」の印（方法の名前だけ）は残す（2026-12-29 の本人の希望）。送れないものがあるときだけ止まって理由を出し、force（同期せずにサインアウト）を選べるようにする
async function accountLogout(all = false, force = false) {
  if (accountBusy || !account?.user) return;
  const owner = account.user.ref;
  const phase = (value, why) => { accountExit = { owner, all, force, others, phase: value, why }; renderAccount(); };
  accountBusy = true; setAccountNote('');
  let sending = false, signedOut = false, failedClear = false, unconfirmed = false, pending = false, others = false;
  try {
    phase('saving');
    others = accountOthers(owner);
    let copy = null;
    if (!others && !force) {
      const synced = await accountSyncAll(owner);
      if (!synced) return;
      if (synced.why) { phase('blocked', synced.why); return; }
      copy = synced.copy;
    } else if (!force && !await accountSendRest(owner)) { if (account?.user?.ref === owner) phase('blocked', navigator.onLine ? 'failed' : 'offline'); return; }
    phase('sending');
    sending = true;
    await accountRequest('POST', 'logout', { all }).catch(error => {
      if (error.status === 401) { unconfirmed = all; return; } // この端末は終わっている。ほかの端末まで終わったかは、ここからは分からない
      if (all) throw error;
      localStorage.setItem(accountGoneKey, owner);
      pending = true;
    });
    if (account?.user?.ref !== owner) return;
    signedOut = true;
    clearTimeout(accountTimer); accountTimer = 0;
    accountTabs?.postMessage({ signedOut: owner }); // ほかのタブの書きかけと一時チャットも片付ける
    if (force) await accountSettle();
    accountSync.leave(owner);
    if (!others) {
      // 同期せずに終えるときは、消している間に変わったものも消す
      for (let i = 0; ; i++) {
        try { await accountClearCopy(copy || accountLocalCopy()); break; }
        catch (error) { if (!force || i >= 2) throw error; }
      }
    }
    accountForget(owner);
  } catch (_) {
    if (account?.user?.ref !== owner) return;
    if (!signedOut) { if (sending) phase('failed'); else phase('blocked', 'storage'); return; } // 送る前の失敗は、端末の保存を読めないとき
    failedClear = true;
  } finally {
    accountBusy = false;
    if (account?.user?.ref !== owner) accountExit = null;
    else if (signedOut) {
      accountExit = null;
      const result = unconfirmed ? tr('Signed out on this device. To check your other devices, sign in again.', 'この端末ではサインアウトしました。ほかの端末の状態を確認するには、もう一度サインインしてください。')
        : all ? tr('Signed out on all devices.', 'すべての端末でサインアウトしました。')
        : pending ? tr('Signed out on this device. It will finish when you are back online.', 'この端末からサインアウトしました。残りの手続きは、次につながったときに終わります。') : tr('Signed out.', 'サインアウトしました。');
      const stays = failedClear || others && accountHasLocalData(true) !== false;
      if (pending) accountGoneSoon(30000);
      accountExitDone(result + (!stays ? '' : others ? tr(' MAGI data from another account is still on this device.', '別のアカウントの MAGI のデータが、この端末に残っています。')
        : tr(' MAGI data is still on this device.', 'この端末に MAGI のデータが残っています。')), stays || unconfirmed);
    } else accountExitShow();
    renderAccount();
  }
}
// MAGI のほかに、この人のものとして端末に置いているもの（瞑想の進みと、トップページの実績の写し）
function accountForget(owner) {
  if (accountWas === owner) accountWas = ''; // 書きかけも片付けた
  try {
    for (const end of ['', '.zen', '.mode']) sessionStorage.removeItem('tk.meditation.v1.' + owner + end);
    if (typeof ACH_KEY !== 'undefined') localStorage.removeItem(ACH_KEY + '.' + owner);
  } catch (_) {}
}
// サーバーでは終わっていて、応答だけが届かなかったサインアウト。期限切れとして扱わず、端末の片付けまで済ませる
function accountExitFinish() {
  if (accountBusy || accountExit?.phase !== 'failed' || accountExit.owner !== account?.user?.ref) return false;
  accountLogout(accountExit.all, accountExit.force);
  return true;
}
function accountExitControls(container, addButton, cancel) {
  const { all, force, others, phase } = accountExit, blocked = phase === 'blocked', stopped = blocked || phase === 'failed';
  const say = (text, name, role) => { const p = document.createElement('p'); p.className = name; if (role) p.setAttribute('role', role); p.textContent = text; container.append(p); };
  say(accountExitText(), stopped ? 'account-alert is-error' : 'account-lead', stopped ? 'alert' : 'status');
  if (accountBusy) return;
  addButton('retry-logout', tr('Retry', '再試行'), () => accountLogout(all, force));
  addButton('cancel-logout', tr('Cancel', 'キャンセル'), () => { accountExit = null; setAccountNote(''); cancel(); });
  if (!blocked) return;
  addButton('force-logout', tr('Sign out without syncing', '同期せずにサインアウト'), () => accountLogout(all, true));
  if (!others) say(tr('Chats that are only on this device will be deleted.', 'この端末にしかない会話は消えます。'), 'account-small');
}
// ACCOUNT_LOGOUT_END
// ACCOUNT_KEEP_BEGIN（トップページと MAGI のウェブ版で共通。サインインの画面へ進むとページごと離れるので、MAGI の書きかけをこのタブに控え、戻ったところで1回だけ戻す）
const accountKeptKey = 'tk.signin.kept';
let accountWas = ''; // この画面で、最後にサインインしていた人（ref）
const ACCOUNT_AWAY = 75 * 60000; // 認証の画面で最長1時間と、そのあとのコードの10分
function accountForgetKept() { try { sessionStorage.removeItem(accountKeptKey); } catch (_) {} }
// 控えられたら true。一時チャットの中身は控えず（離れると消える約束）、よけてある通常チャットの書きかけだけを控える
function accountKeepDraft() {
  accountForgetKept();
  const saved = agentTemporary() ? agentPrivacyState.suspended : null;
  if (agentTemporary() && (!saved || saved.deleted)) return true;
  const draft = saved ? saved.draft : agentInput.value, list = saved ? saved.attachments : attachments;
  if (!draft.trim() && !list.length) return true;
  const files = list.map(a => a.kind === 'attachment' ? a : { url: a.url, thumb: a.thumb });
  try {
    const ref = account?.user?.ref || accountWas; // この画面でサインインの期限が切れたなら、書いたのは前の人
    sessionStorage.setItem(accountKeptKey, JSON.stringify({ at: Date.now(), ref, out: !account?.user, id: saved ? saved.id : currentSessionId, draft, files }));
    return true;
  } catch (_) { return false; } // 添付が大きくて入らないか、保存できないブラウザ
}
const accountDropDraft = () => confirm(tr('Your unsent message or attachments are too large to keep while you sign in. Continue without them?', '書きかけの質問か添付が大きいため、サインインの間は残せません。破棄して進みますか？'));
// サインインする前に書いたものは、すぐに戻して続けてもらう。サインイン中に書いたものは、いまの人が分かってから（known）、同じ人のときだけ戻し、別の人には見せない
async function accountRestoreDraft(known = false) {
  let kept = null;
  try { kept = JSON.parse(sessionStorage.getItem(accountKeptKey)); } catch (_) {}
  if (kept?.ref && !known) return;
  accountForgetKept();
  const theirs = () => kept.ref && kept.ref !== account?.user?.ref && !(kept.out && !account?.user); // 終わったサインインのまま戻ったなら、離れる前と同じ画面
  if (!kept || !(Date.now() - kept.at < ACCOUNT_AWAY) || theirs()) return;
  if (webHistory && !webHistory.loaded) await webHistory.ready.catch(() => {});
  if (theirs() || agentTemporary() || agentBusy || agentInput.value || attachments.length) return; // 待つ間に始めた操作を上書きしない
  if (kept.id && kept.id !== currentSessionId) loadSavedSession(kept.id); // 離れている間に、別のタブが別の会話を開いていた
  if ((kept.id || null) !== (currentSessionId || null)) resetAgent(true, true); // 新しい会話に書いていたか、その会話が消えていた。ほかの会話の続きにしない
  if (kept.ref) accountWas = kept.ref; // 取り消して、サインインしていないまま戻っても、書いた人は変わらない
  agentInput.value = String(kept.draft || '');
  attachments = Array.isArray(kept.files) ? kept.files : [];
  renderAttachTray(); fitAgentInput(); renderAgentSuggest();
}
// ACCOUNT_KEEP_END
// サインインのボタンのマーク（Iconify の logos と simple-icons、CC0）
const ACCOUNT_ICONS = {
  google: '<svg aria-hidden="true" viewBox="0 0 256 262"><path fill="#4285f4" d="M255.878 133.451c0-10.734-.871-18.567-2.756-26.69H130.55v48.448h71.947c-1.45 12.04-9.283 30.172-26.69 42.356l-.244 1.622l38.755 30.023l2.685.268c24.659-22.774 38.875-56.282 38.875-96.027"/><path fill="#34a853" d="M130.55 261.1c35.248 0 64.839-11.605 86.453-31.622l-41.196-31.913c-11.024 7.688-25.82 13.055-45.257 13.055c-34.523 0-63.824-22.773-74.269-54.25l-1.531.13l-40.298 31.187l-.527 1.465C35.393 231.798 79.49 261.1 130.55 261.1"/><path fill="#fbbc05" d="M56.281 156.37c-2.756-8.123-4.351-16.827-4.351-25.82c0-8.994 1.595-17.697 4.206-25.82l-.073-1.73L15.26 71.312l-1.335.635C5.077 89.644 0 109.517 0 130.55s5.077 40.905 13.925 58.602z"/><path fill="#eb4335" d="M130.55 50.479c24.514 0 41.05 10.589 50.479 19.438l36.844-35.974C195.245 12.91 165.798 0 130.55 0C79.49 0 35.393 29.301 13.925 71.947l42.211 32.783c10.59-31.477 39.891-54.251 74.414-54.251"/></svg>',
  github: '<svg aria-hidden="true" viewBox="0 0 256 250"><path fill="currentColor" d="M128.001 0C57.317 0 0 57.307 0 128.001c0 56.554 36.676 104.535 87.535 121.46c6.397 1.185 8.746-2.777 8.746-6.158c0-3.052-.12-13.135-.174-23.83c-35.61 7.742-43.124-15.103-43.124-15.103c-5.823-14.795-14.213-18.73-14.213-18.73c-11.613-7.944.876-7.78.876-7.78c12.853.902 19.621 13.19 19.621 13.19c11.417 19.568 29.945 13.911 37.249 10.64c1.149-8.272 4.466-13.92 8.127-17.116c-28.431-3.236-58.318-14.212-58.318-63.258c0-13.975 5-25.394 13.188-34.358c-1.329-3.224-5.71-16.242 1.24-33.874c0 0 10.749-3.44 35.21 13.121c10.21-2.836 21.16-4.258 32.038-4.307c10.878.049 21.837 1.47 32.066 4.307c24.431-16.56 35.165-13.12 35.165-13.12c6.967 17.63 2.584 30.65 1.255 33.873c8.207 8.964 13.173 20.383 13.173 34.358c0 49.163-29.944 59.988-58.447 63.157c4.591 3.972 8.682 11.762 8.682 23.704c0 17.126-.148 30.91-.148 35.126c0 3.407 2.304 7.398 8.792 6.14C219.37 232.5 256 184.537 256 128.002C256 57.307 198.691 0 128.001 0m-80.06 182.34c-.282.636-1.283.827-2.194.39c-.929-.417-1.45-1.284-1.15-1.922c.276-.655 1.279-.838 2.205-.399c.93.418 1.46 1.293 1.139 1.931m6.296 5.618c-.61.566-1.804.303-2.614-.591c-.837-.892-.994-2.086-.375-2.66c.63-.566 1.787-.301 2.626.591c.838.903 1 2.088.363 2.66m4.32 7.188c-.785.545-2.067.034-2.86-1.104c-.784-1.138-.784-2.503.017-3.05c.795-.547 2.058-.055 2.861 1.075c.782 1.157.782 2.522-.019 3.08m7.304 8.325c-.701.774-2.196.566-3.29-.49c-1.119-1.032-1.43-2.496-.726-3.27c.71-.776 2.213-.558 3.315.49c1.11 1.03 1.45 2.505.701 3.27m9.442 2.81c-.31 1.003-1.75 1.459-3.199 1.033c-1.448-.439-2.395-1.613-2.103-2.626c.301-1.01 1.747-1.484 3.207-1.028c1.446.436 2.396 1.602 2.095 2.622m10.744 1.193c.036 1.055-1.193 1.93-2.715 1.95c-1.53.034-2.769-.82-2.786-1.86c0-1.065 1.202-1.932 2.733-1.958c1.522-.03 2.768.818 2.768 1.868m10.555-.405c.182 1.03-.875 2.088-2.387 2.37c-1.485.271-2.861-.365-3.05-1.386c-.184-1.056.893-2.114 2.376-2.387c1.514-.263 2.868.356 3.061 1.403"/></svg>',
  line: '<svg aria-hidden="true" viewBox="0 0 24 24"><rect x="3.4" y="6.2" width="17.2" height="8.6" rx="2" fill="#ffffff"/><path fill="#06c755" d="M19.365 9.863a.631.631 0 0 1 0 1.261H17.61v1.125h1.755a.63.63 0 1 1 0 1.259h-2.386a.63.63 0 0 1-.627-.629V8.108c0-.345.282-.63.63-.63h2.386a.63.63 0 0 1-.003 1.26H17.61v1.125zm-3.855 3.016a.63.63 0 0 1-.631.627a.62.62 0 0 1-.51-.25l-2.443-3.317v2.94a.63.63 0 0 1-1.257 0V8.108a.627.627 0 0 1 .624-.628c.195 0 .375.104.495.254l2.462 3.33V8.108c0-.345.282-.63.63-.63c.345 0 .63.285.63.63zm-5.741 0a.63.63 0 0 1-.631.629a.63.63 0 0 1-.627-.629V8.108c0-.345.282-.63.63-.63c.346 0 .628.285.628.63zm-2.466.629H4.917a.634.634 0 0 1-.63-.629V8.108c0-.345.285-.63.63-.63c.348 0 .63.285.63.63v4.141h1.756a.63.63 0 0 1 0 1.259M24 10.314C24 4.943 18.615.572 12 .572S0 4.943 0 10.314c0 4.811 4.27 8.842 10.035 9.608c.391.082.923.258 1.058.59c.12.301.079.766.038 1.08l-.164 1.02c-.045.301-.24 1.186 1.049.645c1.291-.539 6.916-4.078 9.436-6.975C23.176 14.393 24 12.458 24 10.314"/></svg>',
  key: '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="7" r="3.5"/><path d="M13 20H2v-2a6 6 0 0 1 10-4"/><circle cx="18" cy="10" r="3.5"/><path d="M18 14v7l2-2-1-2 1-2-1-2"/></svg>'
};
const ACCOUNT_SITE = 'https://tk.st', ACCOUNT_RETURN = '/user/app';
const accountStartKey = 'tk.account.start', accountPendingKey = 'magi_account_pending', accountLastMethodKey = 'tk.account.last_method', accountPendingMethodKey = 'tk.account.pending_method';
const ACCOUNT_METHODS = { google: 'Google', github: 'GitHub', line: 'LINE', passkey: ['Email', 'メールアドレス'] };
const accountMethodName = method => Array.isArray(ACCOUNT_METHODS[method]) ? tr(...ACCOUNT_METHODS[method]) : ACCOUNT_METHODS[method] || method;
// 保存を止めているブラウザでは使えない（読むだけで例外になる）
const accountStorage = (() => { try { localStorage.getItem('magi_sync_v1'); return !!window.MagiWebHistory; } catch (_) { return false; } })();
const accountAllowed = accountStorage && (nativeAndroid || location.protocol === 'https:' && location.hostname === 'tk.st' || location.hostname === 'localhost');
// accountTold は、画面を閉じていても1回だけ知らせた、同期が続けられない理由。直るまで印を付ける
let account = null, accountBusy = false, accountBusyValue = '', accountNote = '', accountNoteKind = 'info', accountNoteContact = false, accountOtherOwner = false, accountSyncNote = '', accountTold = '', accountTimer = 0, accountRanAt = 0, accountCode = null;
function setAccountNote(message, kind = 'info', contact = false) { accountNote = message || ''; accountNoteKind = kind; accountNoteContact = !!contact; }

// Web の認証途中の情報だけをタブに閉じる。Android はブラウザから戻るまでにアプリが起動し直すことがある。
const accountStorageFor = key => !nativeAndroid && (key === accountStartKey || key === accountPendingMethodKey) ? sessionStorage : localStorage;
const accountStored = key => { try { return accountStorageFor(key).getItem(key); } catch (_) { return null; } };
const accountStore = (key, value) => { try { const store = accountStorageFor(key); value === null ? store.removeItem(key) : store.setItem(key, value); } catch (_) {} };

// 画面を閉じる・離れるときの送信は、小さければブラウザに最後まで送らせる（keepalive で送れるのは合わせて 64KB まで）
const accountLeaving = text => document.visibilityState === 'hidden' && (!text || text.length < 20000);
async function accountRequest(method, path, body, retried = false) {
  const ref = account?.user?.ref, text = body ? JSON.stringify(body) : undefined;
  let response, data;
  if (nativeAndroid) {
    // 合い鍵はアプリ（MagiAccountPlugin）だけが持ち、この画面には渡さない
    const answer = await accountPlugin().request({ method, path, ...(ref ? { ref } : {}), ...(text ? { body: text } : {}) });
    response = { ok: answer.status >= 200 && answer.status < 300, status: answer.status };
    data = safeParse(answer.body, null);
  } else {
    response = await fetch('/user/api/' + path, {
      method, credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(30000),
      headers: { ...(ref ? { 'X-ST-Account': ref } : {}), ...(body ? { 'Content-Type': 'application/json', ...(account?.csrf ? { 'X-ST-CSRF': account.csrf } : {}) } : {}) },
      body: text, keepalive: accountLeaving(text)
    });
    data = await response.json().catch(() => null);
  }
  if (response.ok && data) return data;
  // 別のタブで入り直すと合い鍵が替わる。同じアカウントのままなら、取り直して1回だけやり直す
  if (data?.error === 'invalid_csrf' && !retried && (await refreshAccount()).user?.ref === ref) return accountRequest(method, path, body, true);
  const error = new Error(data?.error || 'http_' + response.status);
  error.code = data?.error; error.status = response.status;
  throw error;
}
async function refreshAccount() {
  // 戻ってきたときの読み込みが、直後に行ったサインアウトを巻き戻さないようにする
  const before = account, current = await accountFinishGone(await accountRequest('GET', 'session'));
  if (account !== before) return account;
  if (!current.user && (accountExitFinish() || accountExit?.phase === 'blocked')) return account; // 止まって選んでもらっている間に閉じると、片付けないまま終わる
  if (before && before.user?.ref !== current.user?.ref) { accountExit = null; clearTimeout(accountTimer); accountTimer = 0; accountOtherOwner = false; setAccountNote(''); accountSyncNote = accountTold = ''; }
  account = current;
  if (current.ended) agentToast(tr('The password was changed, so you were signed out. Sign in again.', 'パスワードが変更されたため、サインアウトしました。もう一度サインインしてください。'));
  else if (current.why === 'safety') agentToast(tr('You were signed out for security. Sign in again.', '安全のため、サインアウトしました。もう一度サインインしてください。')); // 前の Cookie が使われたか、Auth0 で止まっていた
  if (before) accountAutoSync(); // 開いたときは initAccount が始める
  renderAccount();
  return account;
}

// 開いている会話を、受け取った内容に合わせる。Web アプリは、別のタブが書いたときと同じ処理に任せる。
// Android では、一覧を読む直前に accountSettleCurrent が画面の内容を保存し、そこからここまで待たないので、保存分をそのまま開き直してよい
function accountFollow(touched) {
  if (!nativeAndroid) { agentSavedSessionsChanged(touched); return; }
  if (currentSessionId && touched.includes(currentSessionId) && !agentTemporary()) {
    const stored = readSavedSessions().find(row => row.id === currentSessionId);
    if (!stored) { // 書きかけと添付は残す。共有した記事は、消えた会話のものなので外す
      agentShared = null; resetAgent(true, true);
      accountNotice(tr('This chat was deleted on another device.', 'この会話は別の端末で削除されました'));
    } else {
      agentHistory = cleanHistory(stored.history);
      agentSavedBase = { id: stored.id, stamp: stored.timestamp, text: JSON.stringify(agentHistory) };
      safeStore('magi_current_history', agentHistory);
      agentShared = cleanAgentShared(stored.shared); persistSharedDocument();
      setAgentTitle(stored.title || '', stored.custom_title === true);
      saveAgentLanguage(stored.reply_language, true);
      agentLastSend = null; setAgentSuggestion('');
      renderHistoryToLog(agentHistory); updateAgentActionButtons();
    }
  }
  if (document.getElementById('agent-history-panel')) renderSavedSessionsList();
}
function accountSettleCurrent() {
  if (!nativeAndroid || agentTemporary() || !currentSessionId || !agentHistory.length) return;
  const stored = readSavedSessions().find(row => row.id === currentSessionId), text = JSON.stringify(agentHistory);
  // 起動して開き直しただけの会話を、変わったものとして書き直さない（更新時刻と並びを変えない）
  if (stored && agentSavedBase?.id !== stored.id && JSON.stringify(cleanHistory(stored.history)) === text) agentSavedBase = { id: stored.id, stamp: stored.timestamp, text };
  syncCurrentToSaved();
}
// 画面を離れている間の同期で知らせることができたら、戻ったときに出す（すぐ消える知らせを見落とさせない）
function accountNotice(message) {
  if (document.visibilityState === 'visible') { agentToast(message); return; }
  document.addEventListener('visibilitychange', () => accountNotice(message), { once: true });
}
var accountSync = !accountAllowed ? null : createAccountSync({
  storage: localStorage, hash: window.MagiWebHistory.hash, now: () => Date.now(), request: accountRequest,
  newId: () => 'session_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
  // 設定を書いている途中も待つ（受け取った設定で入力欄を書き直すと、下書きが消える）
  busy: () => agentBusy || nativeAndroid && !!agentCurrentRestore || sharedLoading || historyLoading || agentPrivacyState.preparing || agentTemporary() || accountEditing(),
  cleanChat: accountCleanChat, cleanSetting: accountCleanSetting, mergeSetting: accountMergeSetting, takeSetting: accountTakeSetting, startSettings: accountOwnName, readSettings: accountReadSettings,
  readChats() {
    // 保存した会話を開けていない間の空の一覧を、本物の一覧とみなさない
    if (nativeAndroid ? !(nativeHistory && nativeHistory.active) : !webHistory || !webHistory.loaded || webHistory.mode !== 'idb') return null;
    accountSettleCurrent(); // 通信を待つ間に進んだ会話を、保存してから読む
    try { return agentStoredSessions().filter(row => row && row.mode !== 'temporary'); } catch (_) { return null; }
  },
  async writeChats(list, touched, synced) {
    list.sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0));
    // 50件の上限は Web だけ。アカウントと同じ中身だと確かめた古い会話から外す
    if (!nativeAndroid) for (let i = list.length - 1; i > 0 && list.length > 50; i--) {
      if (!list[i].pinned && list[i].id !== currentSessionId && list[i].id !== agentBranchOrigin && synced(list[i])) list.splice(i, 1);
    }
    // Android では、書き込みが終わるのを待つ間に次の質問を送れる。待たずに、開いている会話を先に合わせる
    const stored = agentStoreSessions(list);
    if (nativeAndroid) accountFollow(touched);
    await stored;
    if (!nativeAndroid) accountFollow(touched);
  },
  writeSettings(values) {
    const keys = Object.keys(values);
    keys.forEach(key => localStorage.setItem(key, values[key]));
    refreshAgentPersonalization();
    const panel = document.getElementById('agent-settings-panel');
    if (panel) agentRefreshImportedSettings(panel, keys);
    else { agentReplyModeValue = undefined; renderAgentReplyMode(); }
  },
  onCopies: () => accountNotice(tr('A chat changed on two devices. Both were kept.', '2つの端末で変わった会話を両方残しました')),
  // 複数のタブが同時に動かさない。ほかのタブが動いていれば任せる
  lock: work => navigator.locks ? navigator.locks.request('st-account-sync', { ifAvailable: true }, lock => lock ? work() : null) : work(),
  schedule: () => accountTouch()
});
const accountSyncing = () => !!(account?.user && accountSync.state().on && accountSync.state().owner === account.user.ref);
const accountChoice = () => accountSyncing() && accountSync.choices().includes('magi_personalization_v1');
const accountAttention = () => !!account?.user && (!accountSyncing() || !!accountTold || accountChoice() || accountOtherOwner);
// 同期のきっかけは、会話や設定の変化（app.js の agentSyncSoon）、画面に戻ったとき、画面を触ったとき。手で始める操作は置かない
function accountTouch(wait = 2000) {
  clearTimeout(accountTimer); accountTimer = 0;
  if (accountSync && accountSyncing()) accountTimer = setTimeout(runAccountSync, wait);
}
// 本人が消した会話だけを、ほかの端末からも消す
function accountDeleted(id) { if (accountSync) accountSync.deleted(id); }
function accountSignedOut(note, kind = 'info') {
  clearTimeout(accountTimer); accountTimer = 0;
  accountOtherOwner = false;
  account = { ...account, user: null }; accountSyncNote = accountTold = '';
  setAccountNote(note, kind);
  renderAccount();
}
const accountExpired = () => accountExitFinish() || accountExit?.phase === 'blocked' || accountSignedOut(tr('You were signed out. Sign in again to continue.', 'サインインの期限が切れました。続けるにはもう一度サインインしてください。'), 'error');
// MAGI が呼ぶ名前。決めるのはアカウントのプロフィールだけなので、サインインしていなければ、この端末に前から残っている名前は使わない。
// アカウントの状態がまだ分からない間は、保存してあるもの（最後に同期で受け取った名前）を使う
function accountCalledName(stored) {
  if (!account || account.user && account.user.called === undefined) return stored;
  return account.user?.called ? account.user.name : '';
}
// 同期を新しく始める前に、この端末に残っている名前（前の設定の「呼び方」や、ほかの人の名前）を、アカウントの名前にそろえる。そろえないと、最初の同期でプロフィールの名前になってしまう
function accountOwnName() {
  const now = refreshAgentPersonalization(), name = now && accountCalledName(now.preferred_name);
  if (now && name !== now.preferred_name) saveAgentPersonalization({ version: 1, enabled: true, preferred_name: name, custom_instructions: now.custom_instructions });
}
// 呼び方とプロフィールの名前は同じもの。同期で合わせた名前を、この画面のアカウントにも出す
function accountRename() {
  const name = refreshAgentPersonalization()?.preferred_name;
  if (name && name !== account.user.name) account = { ...account, user: { ...account.user, name, called: true } };
  else if (name === '' && account.user.called) { account = { ...account, user: { ...account.user, called: false } }; refreshAccount().catch(() => {}); } // 空にした。出す名前を取り直す
}
async function runAccountSync() {
  accountTimer = 0; accountRanAt = Date.now();
  if (!accountSyncing() || accountExit && accountBusy) return;
  const owner = account.user.ref;
  if (!nativeAndroid && webHistory && !webHistory.loaded) { // 保存した会話を開いている途中
    await webHistory.ready;
    if (!accountSyncing() || account.user.ref !== owner) return;
  }
  const tell = (message, short) => {
    accountSyncNote = message;
    if (accountTold !== message && !document.getElementById('agent-account-panel')) accountNotice(short);
    accountTold = message;
  };
  const stopped = tr('Sync has stopped. See Account.', '同期が止まりました。「アカウント」を確認してください');
  try {
    accountSyncRunning++; renderAccount();
    const report = await accountSync.run(owner);
    if (account.user?.ref !== owner) return;
    if (!report) accountTouch(); // 別のタブが同期していた。この画面の変化が入っていないことがあるので、あとでもう一度
    if (report && !report.full) accountTold = '';
    if (report && !accountChoice()) accountRename();
    if (report?.full) tell(tr('Your account storage is full. Newer chats stay on this device only.', 'アカウントの保存量が上限です。新しい会話はこの端末だけに残ります。'), tr('Your account storage is full.', 'アカウントの保存量が上限です'));
    else if (report) accountSyncNote = report.skipped ? tr('Some chats stay on this device only.', 'この端末にだけ保存される会話があります。') : '';
  } catch (error) {
    if (account.user?.ref !== owner) return;
    if (error.code === 'busy') {
      accountSyncNote = tr('Sync will start after the reply, the temporary chat or your unsaved settings are finished.', '回答、一時チャット、保存前の設定の編集が終わったら同期します。');
      accountTouch(15000); return;
    }
    if (error.code === 'off') return;
    if (error.status === 401) accountExpired();
    else if (['account_changed', 'sync_cleared'].includes(error.code)) await refreshAccount().catch(() => {}); // 人が替わったか、アカウントの世代が進んだ。読み直して合わせ直す
    else if (error.code === 'storage') tell(tr('Saved chats could not be opened on this device, so they cannot sync.', 'この端末に保存した会話を開けないので、同期できません。'), stopped);
    else if (error.code === 'cleared') tell(tr('Sync stopped because you deleted all chats on this device. Chats in your account are kept.', 'この端末の履歴をすべて削除したので、同期を止めました。アカウントの会話は残っています。'), stopped);
    else {
      accountSyncNote = tr('Could not sync. It will be tried again.', '同期できませんでした。あとでもう一度試します。');
      if (document.visibilityState === 'visible') accountTouch(60000);
    }
  } finally {
    accountSyncRunning--; renderAccount();
  }
}
// 共用端末で別のアカウントに切り替えたとき、前の人の会話・記憶・カスタム指示が残っているかを調べる
function accountHasLocalData(waited = false) {
  try {
    if (nativeAndroid) { if (!(nativeHistory && nativeHistory.active)) return null; }
    else if (webHistory && !webHistory.loaded) {
      if (!waited) return null;
      if (webHistory.mode === 'failed') return true; // 読み込み失敗時は安全側に倒し、無断で混ぜない
    }
    if (agentStoredSessions().some(row => row && row.mode !== 'temporary')) return true;
    if (typeof agentTemporary === 'function' && !agentTemporary() && Array.isArray(agentHistory) && agentHistory.length) return true;
    const cur = JSON.parse(localStorage.getItem('magi_current_history') || 'null');
    if (Array.isArray(cur) && cur.length) return true;
    if (localStorage.getItem('magi_current_shared')) return true;
    const personal = refreshAgentPersonalization();
    if (personal?.custom_instructions?.trim()) return true;
    const mem = JSON.parse(localStorage.getItem('magi_memory_v1') || 'null');
    if (Array.isArray(mem?.items) && mem.items.length) return true;
  } catch (_) { return true; } // 読めないものは、無いとみなさず本人に聞く
  return false;
}
async function accountClearLocalMagi(unchanged, settings) {
  let left = false, copies = true;
  if (nativeAndroid) {
    const before = unchanged ? accountScreen() : null; // 待つ前に取る
    if (nativeConversation) await nativeConversation.clear();
    if (unchanged && !unchanged(agentStoredSessions())) throw new Error('history_changed');
    if (!before) agentInvalidateSuspended(null);
    localStorage.setItem('magi_history_cleared', String(Date.now()) + '_' + Math.random().toString(36).slice(2));
    await nativeHistory.clear();
    copies = await agentRemoveNativeCopies().then(() => true, () => false); // 消せなくても、残りの片付けは続ける
    if (before) left = accountResetCleared(before);
    else if (!agentTemporary()) resetAgent();
  } else {
    left = await agentClearWebHistory(unchanged);
  }
  const typed = left && accountEditing();
  left = accountClearSettings(settings, typed) || left; // 会話を消すのを待つ間に、別のタブが書いた設定は残す
  if (nativeAndroid) await nativeHistory.flush(); // 画面を空にした分の書き込みまで確かめる。設定の欄を直した後なので、待つ間に書き始めても上書きしない
  if (left) throw new Error('settings_changed');
  if (!copies) { accountLogoutKeys.forEach(key => localStorage.removeItem(key)); throw new Error('copies_left'); } // 同期の控え（カスタム指示と記憶も入っている）は残さない
}
async function accountResolveOtherOwner(clearLocal) {
  if (accountBusy) return;
  const owner = account?.user?.ref;
  if (!owner || !accountOtherOwner) return; // 別のタブで選び終わっていた
  accountBusy = true; setAccountNote(''); renderAccount();
  try {
    if (accountSyncing()) { accountOtherOwner = false; agentToast(tr('Another tab already chose. Sync has started and nothing was cleared.', 'ほかのタブで先に選んだので、同期を始めています。ここでは何も消していません。')); return; } // 別のタブが先に始めていた。混ぜ終えた会話を消さない
    if (clearLocal) await accountClearLocalMagi();
    if (account?.user?.ref !== owner) return;
    accountOtherOwner = false;
    localStorage.removeItem(accountLeftKey);
    accountSync.turnOn(account.user.ref, account.user.epoch);
    accountTabs?.postMessage({ account: owner });
    accountSyncNote = accountTold = '';
    accountTouch(0);
    agentToast(clearLocal ? tr('Local chats cleared and sync started.', 'この端末の履歴を消して同期を始めました') : tr('Syncing your MAGI chats has started.', 'MAGI の会話の同期を始めました'));
  } catch (_) {
    if (account?.user?.ref === owner) setAccountNote(tr('That did not finish. Try again later.', '完了しませんでした。時間をおいてお試しください。'), 'error');
  } finally { accountBusy = false; renderAccount(); }
}
// サインイン中は同じ人または初回の端末なら自動で同期する。前に別のアカウントで使っていた端末に
// 会話・記憶・カスタム指示が残っているときは、確認なしで混ぜずに本人へ確認する。
function accountAutoSync(arrived = false, waited = false) {
  if (!account?.user) return;
  try {
    const { ref, epoch } = account.user, leftover = accountLeftover(ref, waited);
    if (leftover === null) {
      if (!nativeAndroid && webHistory?.ready) webHistory.ready.then(() => accountAutoSync(arrived, true));
      return;
    }
    if (leftover) {
      const firstNotice = !accountOtherOwner;
      accountOtherOwner = true;
      renderAccount();
      if (arrived && !document.getElementById('agent-account-panel')) { closeAgentPanels(); showAccountPanel(); }
      else if (firstNotice && !document.getElementById('agent-account-panel')) accountNotice(tr('Previous account data found. Open Account to choose how to sync.', '別アカウントの履歴が残っています。「アカウント」で同期方法を選んでください'));
      return;
    }
    accountOtherOwner = false;
    localStorage.removeItem(accountLeftKey);
    const state = accountSync.state(), cleared = state.cleared !== localStorage.getItem('magi_history_cleared');
    if (state.owner === ref && state.epoch === epoch && !state.left && (state.on ? !(arrived && cleared) : cleared && !arrived)) return;
    accountSync.turnOn(ref, epoch);
    accountSyncNote = accountTold = '';
    accountTouch(500);
    if (!arrived && !state.left) accountNotice(tr('Syncing your MAGI chats has started.', 'MAGI の会話の同期を始めました。'));
  } catch (_) {} // 保存できないブラウザでは同期しない（メニューに「同期を再開」が出る）
}
// サインインの結果を知らせる
// started は、この画面からサインインに進んだとき。止めた同期を始め直すのは、そのときだけ（だれでも作れる URL の #account=signed-in だけでは始めない）
async function accountArrived(result, started = true) {
  const shut = /-shut$/.test(result), rescued = /-rescued$/.test(result); // このサインインで、パスワードの入口が閉じた印と、パスキーの代わりにリカバリーコードで入った印
  result = String(result).replace(/-(shut|rescued)$/, '');
  const signedIn = ['signed-in', 'created'].includes(result) && !!account?.user;
  if (signedIn && started) {
    const pending = accountStored(accountPendingMethodKey);
    if (pending && Object.hasOwn(ACCOUNT_METHODS, pending)) accountStore(accountLastMethodKey, pending);
    accountStore(accountPendingMethodKey, null);
  } else if (started) {
    accountStore(accountPendingMethodKey, null);
  }
  const ref = account?.user?.ref;
  await accountAutoSync(signedIn && started, true);
  if (signedIn && account?.user?.ref !== ref) { renderAccount(); return; } // 待つ間に、ほかのタブでサインアウトした
  if (signedIn && started) accountTabs?.postMessage({ account: account.user.ref });
  accountTouch(500);
  setAccountNote('');
  if (signedIn) {
    if (!accountOtherOwner) {
      agentToast((result === 'created' ? tr('Your account is ready.', 'アカウントを作成しました') : tr('Signed in.', 'サインインしました'))
        + (shut ? tr(' You now sign in with your passkey. Your password is off, and your other devices were signed out.', '。これからはパスキーで入ります。パスワードはオフにし、ほかの端末はサインアウトしました')
          : rescued ? tr(' Within 1 hour, remove the passkey you lost and create a new one in Manage account.', '。1時間以内に、「アカウントの管理」で失くしたパスキーを外して、新しいパスキーを作ってください') : ''));
    }
    renderAccount(); return;
  }
  if (!started) { renderAccount(); return; } // 外部リンクからの #account=... 偽装は無視する
  const notes = {
    denied: tr('Sign-in was canceled or refused.', 'サインインが取り消されたか、断られました。'),
    expired: tr('Sign-in took too long or was started elsewhere. Try again.', 'サインインの時間が切れたか、別の画面で始めたものでした。もう一度お試しください。'),
    limited: tr('No more accounts can be created from this network today.', 'このネットワークからは、今日はもうアカウントを作れません。'),
    busy: tr('Too many attempts today. Try again tomorrow.', '今日の回数の上限に達しました。明日もう一度お試しください。'),
    blocked: tr('This account cannot be used.', 'このアカウントは使えません。'),
    'password-off': tr('Your password is off. Use your passkey or another method. If none works, contact us.', 'パスワードはオフです。パスキーか、ほかの方法で入ってください。入れないときは、お問い合わせください。'),
    'method-removed': tr('You removed this sign-in method. Use another one.', 'この方法は外してあります。ほかの方法でサインインしてください。'),
    deleting: tr('Your old account is still being deleted. Try again later.', '前のアカウントを削除しています。時間をおいてお試しください。'),
    'delete-finished': tr('Your old account was deleted. You can create a new one.', '前のアカウントの削除が終わりました。新しく作成できます。')
  };
  setAccountNote(Object.hasOwn(notes, result) ? notes[result] : tr('Could not sign in. Try again later.', 'サインインできませんでした。時間をおいてお試しください。'), result === 'delete-finished' ? 'info' : 'error', result === 'password-off');
  if (!account) { agentToast(accountNote); return; } // つながっておらず、画面に出すものがまだない（initAccount があとでやり直す）
  if (!document.getElementById('agent-account-panel')) { closeAgentPanels(); showAccountPanel(); } else renderAccount();
}

const accountBase64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const accountPlugin = () => window.Capacitor?.Plugins?.MagiAccount;
async function accountStart(intent, method, buttonValue = '') {
  if (accountBusy) return;
  const fits = nativeAndroid || accountKeepDraft();
  if (!fits && !accountDropDraft()) return; // アプリの画面は残るので、控えない
  accountBusy = true; accountBusyValue = buttonValue; setAccountNote(''); renderAccount();
  try {
    if (!agentTemporary()) syncCurrentToSaved(); // 画面を離れるので、今の会話を保存しておく
    const lang = isJa() ? 'ja' : 'en';
    await accountBeforeStart();
    if (nativeAndroid) {
      // verifier はアプリの外へ出さない。戻ってきた合図は、これを知っているこのアプリだけが合い鍵に替えられる
      const verifier = accountBase64url(crypto.getRandomValues(new Uint8Array(32)));
      const challenge = accountBase64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
      localStorage.setItem(accountPendingKey, JSON.stringify({ verifier, at: Date.now() }));
      if (method) accountStore(accountPendingMethodKey, method);
      await accountPlugin().open({ url: ACCOUNT_SITE + '/user/api/app/start?' + new URLSearchParams({ intent, method, challenge, lang }) });
      accountBusy = false; accountBusyValue = ''; renderAccount(); // ブラウザを閉じて戻ったら、もう一度押せる
      return;
    }
    const { url } = await accountRequest('POST', 'login', { intent, method, page: 'magi', lang });
    accountStore(accountStartKey, String(Date.now()));
    if (method) accountStore(accountPendingMethodKey, method);
    if (!accountKeepDraft() && fits && !accountDropDraft()) { accountForgetKept(); accountBusy = false; accountBusyValue = ''; renderAccount(); return; }
    location.assign(url);
  } catch (error) {
    accountForgetKept();
    accountBusy = false; accountBusyValue = '';
    setAccountNote(error.status === 429 ? tr('Too many attempts today. Try again tomorrow.', '今日の回数の上限に達しました。明日もう一度お試しください。')
      : tr('Could not open the sign-in page. Try again later.', 'サインインの画面を開けませんでした。時間をおいてお試しください。'), 'error');
    renderAccount();
  }
}
// Android アプリへ戻る URL（https://tk.st/user/app）を受け取る。アカウントの URL なら true。
// このアプリが始めたサインインの途中でなければ、何もしない（だれでも作れる URL なので）
function accountReceive(value) {
  let url;
  try { url = new URL(value); } catch (_) { return false; }
  if (url.origin !== ACCOUNT_SITE || url.pathname !== ACCOUNT_RETURN) return false;
  const params = new URLSearchParams(url.hash.slice(1) || url.search), pending = accountPending(), code = params.get('code');
  // 管理画面から戻っただけなら、途中のサインインの結果として扱わない。
  if (params.get('account') === 'manage' && code === null) return true;
  if (!accountSync || !pending || !(Date.now() - pending.at < 15 * 60000)) return true;
  if (code !== null && (!/^[A-Za-z0-9_-]{43}$/.test(code) || code === accountCode)) return true; // 起動のしかたによって、同じ URL が2回届く
  accountExchange(params.get('account'), code, pending.verifier);
  return true;
}
const accountPending = () => safeParse(accountStored(accountPendingKey), null);
// 途中の印は、サインインできるまで残す（にせの URL を先に開かせて、本物の戻りを無効にできないように）。15分たてば使えない
async function accountExchange(result, code, verifier) {
  if (!code) { accountArrived(result === 'signed-in' || result === 'created' ? 'failed' : result); return; }
  accountBusy = true; accountCode = code; renderAccount();
  try {
    let data;
    for (let i = 0; !data; i++) {
      // アプリに戻った直後は、通信がまだ使えないことがある。サーバーは、同じ合図の送り直しに同じ結果を返す
      try { data = await accountRequest('POST', 'app/token', { code, verifier }); }
      catch (error) { if (error.status || i >= 2) throw error; await new Promise(done => setTimeout(done, 1500)); }
    }
    accountStore(accountPendingKey, null);
    account = data;
    if (data.shut) result += '-shut';
  } catch (_) {
    result = 'failed'; accountCode = null;
  }
  accountBusy = false;
  accountArrived(result);
}
function accountExitShow() {
  if (!document.getElementById('agent-account-panel')) {
    showAccountPanel();
    if (!document.getElementById('agent-account-panel')) accountNotice(tr('Check Account to finish signing out.', 'アカウントでサインアウトをご確認ください。'));
  }
}
function accountExitDone(message, warning) {
  accountSignedOut(message, warning ? 'error' : 'info');
  if (!document.getElementById('agent-account-panel')) {
    if (warning) showAccountPanel();
    else accountNotice(message);
  }
}
async function accountResume() {
  const owner = account.user?.ref;
  setAccountNote('');
  try {
    await refreshAccount();
    if (!owner || account.user?.ref !== owner) return renderAccount();
    if (!nativeAndroid && webHistory && !webHistory.loaded) await webHistory.ready.catch(() => {});
    if (account.user?.ref !== owner) return renderAccount();
    const leftover = accountLeftover(account.user.ref, true);
    if (leftover === null) throw new Error('loading');
    if (leftover) {
      accountOtherOwner = true;
      renderAccount();
      return;
    }
    
    if (account.user?.ref !== owner) return renderAccount();
    accountOtherOwner = false;
    accountSync.turnOn(owner, account.user.epoch); accountSyncNote = accountTold = '';
    accountTouch(0);
  } catch (_) { setAccountNote(tr('That did not finish. Try again later.', '完了しませんでした。時間をおいてお試しください。'), 'error'); }
  renderAccount();
}
function accountManage() {
  // ブラウザが別のアカウントでサインインしていたら、開いた画面で知らせる（計測無しの /account/ を開く）
  if (nativeAndroid) accountPlugin().open({ url: ACCOUNT_SITE + '/account/#account=manage&ref=' + account.user.ref }).catch(() => {
    setAccountNote(tr('Could not open your browser. Open tk.st/account/ in a browser.', 'ブラウザを開けませんでした。ブラウザで tk.st/account/ を開いてください。'), 'error'); renderAccount();
  });
  else {
    // 管理画面の「MAGI に戻る」は新規の読み込みになる。通常チャットの書きかけだけを同じタブに控える。
    syncCurrentToSaved();
    if (!accountKeepDraft() && !confirm(tr('Could not keep your unsent message or attachments. Open Manage account without them?',
      '書きかけの質問か添付を保存できませんでした。破棄してアカウントの管理を開きますか？'))) return;
    location.assign('/account/#account=manage&from=magi');
  }
}

const accountInitial = () => (Array.from((account.user.name || '').trim())[0] || '•').toUpperCase();
// トップページの「アカウントの管理」で選んだアイコン。無ければ名前の頭文字
function paintAvatar(avatar, old = null) {
  if (!account.user.icon) { avatar.textContent = accountInitial(); return; }
  // 描き直すたびに読み直すとちらつくので、同じ画像はそのまま使う
  const image = old?.src === account.user.icon ? old : Object.assign(new Image(), { alt: '', src: account.user.icon });
  avatar.replaceChildren(image);
}
// 左から出る一覧の下と、設定の入口。サインインを受け付けていないとき・読めないときは出さない
function paintAccount() {
  if (!accountSync) return;
  document.querySelectorAll('.account-entry').forEach(button => {
    const user = account?.user;
    button.hidden = !(account?.enabled || user);
    button.classList.toggle('attention', accountAttention());
    const old = button.querySelector('.account-avatar img');
    button.innerHTML = '<span class="account-avatar" aria-hidden="true"></span><span><b></b><small></small></span>';
    if (user) paintAvatar(button.querySelector('.account-avatar'), old);
    button.querySelector('b').textContent = user ? user.name || tr('Signed in', 'サインイン中') : tr('Sign in', 'サインイン');
    // 同期が動いている間は、何も添えない
    const small = button.querySelector('small'), note = !user ? tr('Use your chats on your other devices', '会話の続きをほかの端末でも使えます')
      : accountAttention() ? tr('Needs your attention', '確認することがあります') : '';
    if (note) small.textContent = note; else small.remove();
  });
}
function showAccountPanel() {
  const panel = makeAboutPanel('agent-account-panel', tr('Account', 'アカウント'), aboutBody(''));
  if (!panel) return;
  if (!accountBusy && account?.user) refreshAccount().then(() => renderAccount(), () => {});
  renderAccount();
}
function accountHelp(container) {
  const details = document.createElement('details'), summary = document.createElement('summary');
  details.className = 'account-help';
  summary.textContent = tr('Trouble signing in?', 'サインインできない場合');
  details.append(summary);
  for (const message of [
    tr('Use the same provider as before. Another method may create a separate account.', '前回と同じ方法をお試しください。別の方法では新しいアカウントが作られる場合があります。'),
    tr('Can’t use your passkey? Try another device that has it or a linked sign-in method. You can also continue with your password and use a recovery code. No password? Set one from “Can’t sign in to your account?”.', 'パスキーが使えないときは、保存した別の端末か、連携済みの方法でお試しください。パスワードで進むと、リカバリーコードも使えます。パスワードが無いか忘れたときは、「アカウントにサインインできませんか？」から決められます。'),
    tr('For a missing email, check spam and your address. Without your authenticator, use a recovery code.', 'メールが届かない場合は宛先と迷惑メールを確認してください。認証アプリが使えないときはリカバリーコードを使えます。')
  ]) {
    const p = document.createElement('p'); p.textContent = message; details.append(p);
  }
  container.append(details);
}
function renderAccount() {
  if (account?.user) accountWas = account.user.ref;
  paintAccount();
  const panel = document.getElementById('agent-account-panel');
  if (!panel || !account) return;
  const box = panel.querySelector('.agent-about-content'), user = account.user, focus = box.contains(document.activeElement) ? document.activeElement.dataset.value : null;
  const oldImage = box.querySelector('.account-avatar img');
  box.replaceChildren();
  const add = (tag, name, value, parent = box) => { const el = document.createElement(tag); if (name) el.className = name; if (value) el.textContent = value; parent.append(el); return el; };
  const button = (value, label, run, parent, icon) => {
    const el = add('button', icon ? 'account-method' : '', '', parent);
    el.type = 'button'; el.dataset.value = value; el.disabled = accountBusy;
    if (icon) el.innerHTML = ACCOUNT_ICONS[icon];
    add('span', '', label, el);
    if (accountBusy && accountBusyValue === value) {
      el.setAttribute('aria-busy', 'true');
      add('span', 'account-spinner', '', el).setAttribute('aria-hidden', 'true');
    }
    if (value === 'manage' || value === 'logout') {
      const path = value === 'logout' ? 'M10 3H4v18h6m4-14 5 5-5 5m-6-5h11' : 'M4 21v-2a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v2M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0';
      el.firstElementChild.insertAdjacentHTML('afterbegin', '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="' + path + '"/></svg>');
    }
    el.addEventListener('click', () => { if (box.contains(el) && account.user?.ref === user?.ref) run(); });
    return el;
  };
  const alert = (parent = box) => {
    if (!accountNote) return;
    const p = add('p', 'account-alert' + (accountNoteKind === 'error' ? ' is-error' : ''), accountNote, parent);
    p.setAttribute('role', accountNoteKind === 'error' ? 'alert' : 'status');
    if (accountNoteContact) {
      p.append(' ');
      const a = document.createElement('a');
      a.href = ACCOUNT_SITE + '/contact/';
      a.target = '_blank'; a.rel = 'noopener';
      a.textContent = tr('Contact us', 'お問い合わせページへ');
      p.append(a);
    }
  };
  if (user && accountExit?.owner === user.ref) {
    const view = add('div', 'account-sign-in');
    add('h3', '', tr('Sign out', 'サインアウト'), view);
    alert(view);
    accountExitControls(view, (key, label, run) => { button(key, label, run, view).className = 'account-method'; }, () => { renderAccount(); refreshAccount().catch(() => {}); }); // やめたとき、サインインが先に終わっていれば、サインインしているように見せ続けない
  } else if (!user) {
    const view = add('div', 'account-sign-in');
    add('h3', '', tr('Sign in', 'サインイン'), view);
    add('p', '', tr('Save your AI chats and progress, and sync across devices.', 'AIとの会話や進捗を保存し、他端末と同期できます'), view);
    alert(view);
    if (!account.enabled) {
      add('p', 'account-alert', tr('Sign-in is currently unavailable. Try again later.', '現在サインインを受け付けていません。時間をおいてお試しください。'), view);
      return;
    }
    const lastMethod = accountStored(accountLastMethodKey);
    const addBadge = (btn, method) => {
      if (lastMethod !== method || accountBusyValue === btn.dataset.value) return;
      btn.classList.add('has-last');
      add('span', 'account-last-badge', tr('Last used', '前回使用'), btn);
    };
    const socials = (account.methods || []).filter(method => method !== 'passkey' && Object.hasOwn(ACCOUNT_METHODS, method));
    for (const method of socials) {
      const btn = button(method, tr('Continue with ' + accountMethodName(method), accountMethodName(method) + ' で続ける'), () => accountStart('login', method, method), view, method);
      addBadge(btn, method);
    }
    if ((account.methods || ['passkey']).includes('passkey')) {
      if (socials.length) {
        const divider = add('div', 'account-divider', '', view);
        divider.setAttribute('aria-hidden', 'true');
        add('span', '', tr('or', 'または'), divider);
      }
      const btn = button('email', tr('Continue with email', 'メールアドレスで続ける'), () => accountStart('login', 'passkey', 'email'), view, 'key');
      add('small', '', tr('Existing passkey or password', '登録済みのパスキーまたはパスワード'), btn.querySelector('span'));
      addBadge(btn, 'passkey');
      button('email-signup', tr('Create an account with email', 'メールアドレスで新規作成'), () => accountStart('signup', 'passkey', 'email-signup'), view);
    }
    accountHelp(view);
    add('p', 'account-small', tr('Your chats, name, custom instructions, memory and settings on this device are also saved to your account and synced. Images are saved at a reduced size. Temporary chats are not saved.',
      'この端末の会話、名前、カスタム指示、記憶、設定もアカウントに保存し、同期します。画像は縮小したものを保存します。一時チャットは保存しません。'), view);
    const legalBase = isJa() ? [ACCOUNT_SITE + '/terms/', ACCOUNT_SITE + '/privacy/'] : [ACCOUNT_SITE + '/terms/en/', ACCOUNT_SITE + '/privacy/en/'];
    const legalP = add('p', 'account-small', '', view);
    legalP.innerHTML = tr('By creating an account, you agree to the <a>Terms of Use</a> and <a>Privacy Policy</a>.',
      'アカウントを作成すると、<a>利用規約</a>と<a>個人情報保護方針</a>に同意したことになります。');
    legalP.querySelectorAll('a').forEach((a, i) => { a.href = legalBase[i]; a.target = '_blank'; a.rel = 'noopener'; });
  } else {
    const head = add('div', 'agent-about-card account-user');
    const avatar = add('span', 'account-avatar', '', head);
    avatar.setAttribute('aria-hidden', 'true'); paintAvatar(avatar, oldImage);
    const name = add('div', '', '', head);
    add('span', 'agent-about-title', user.name || tr('Signed in', 'サインイン中'), name);
    add('small', '', user.methods.map(accountMethodName).join(' · '), name);
    alert();
    if (accountSyncing()) add('small', 'account-sync', accountSyncLabel(), name).setAttribute('role', 'status');
    if (accountOtherOwner || !accountSyncing() || accountSyncNote || accountChoice()) {
      const sync = add('div', 'agent-about-card');
      add('span', 'agent-about-title', tr('Sync', '同期'), sync);
      if (accountOtherOwner) {
        const left = accountSync.state().owner, mixed = left === user.ref; // 同期を止めている間に、ほかの人が使っていた。本人の未同期の会話も残っているので、消すのを勧めない
        add('p', '', mixed ? tr('Chats or settings on this device were changed while another account was in use. Clearing also removes your chats that are not saved to your account.', '別のアカウントで使っていた間に、この端末の会話や設定が変わっています。消すと、アカウントに保存していないあなたの会話も消えます。') : left === '?' ? tr('It is not certain whose MAGI chats or settings these are. Clearing also removes your chats that are not saved to your account.', 'この端末に残っている会話や設定が、だれのものか確かめられません。消すと、アカウントに保存していないあなたの会話も消えます。')
          : tr('This device still has MAGI chats or settings from a different account. Choose how to proceed before syncing.', 'この端末に別のアカウントの会話や設定が残っています。同期を始める前に扱いを選んでください。'), sync);
        const pick = add('div', 'agent-about-actions', '', sync);
        button('switch-clear', mixed || left === '?' ? tr('Clear local data and sync', 'この端末の履歴を消して同期') : tr('Clear local data and sync (Recommended)', 'この端末の履歴を消して同期（推奨）'), () => accountResolveOtherOwner(true), pick);
        button('switch-merge', tr('Merge local data', 'この端末の履歴も取り込んで同期'), () => accountResolveOtherOwner(false), pick);
      } else {
        if (!accountSyncing()) add('p', '', tr('Sync is stopped.', '同期は停止中です。'), sync);
        if (accountSyncNote) add('p', '', accountSyncNote, sync).setAttribute('role', 'status');
        if (!accountSyncing()) button('sync', tr('Resume sync', '同期を再開'), accountResume, add('div', 'agent-about-actions', '', sync));
        else if (accountChoice()) {
          add('p', '', tr('Your custom instructions differ between this device and your account. Which should be used?', 'カスタム指示が、この端末とアカウントで違います。どちらを使いますか？'), sync);
          const pick = add('div', 'agent-about-actions', '', sync);
          for (const [value, label] of [['use-device', tr('Use this device’s', 'この端末の内容')], ['use-account', tr('Use the account’s', 'アカウントの内容')]])
            button(value, label, () => { accountSync.choose('magi_personalization_v1', value === 'use-account'); renderAccount(); accountTouch(0); }, pick);
        }
      }
    }
    const rows = add('div', 'agent-about-card agent-about-rows');
    add('small', '', tr('Opens tk.st', 'tk.st が開きます'),
      button('manage', tr('Manage account', 'アカウントの管理'), accountManage, rows));
    button('logout', tr('Sign out', 'サインアウト'), () => accountLogout(), rows);
  }
  if (focus) (box.querySelector(`[data-value="${focus}"]:not(:disabled)`) || panel.querySelector('.agent-page-back')).focus({ preventScroll: true });
}

async function initAccount(result = nativeAndroid ? null : /^#account=([a-z-]+)$/.exec(location.hash)?.[1], retried = false) {
  if (result && !retried) history.replaceState(history.state, '', location.pathname + location.search);
  if (!nativeAndroid && !retried) accountRestoreDraft();
  try { await refreshAccount(); }
  catch (_) {
    // つながらなければ入口を出さず、つながったときか、画面に戻ったときにやり直す
    const retry = () => {
      if (document.visibilityState !== 'visible') return;
      window.removeEventListener('online', retry);
      document.removeEventListener('visibilitychange', retry);
      initAccount(result, true);
    };
    window.addEventListener('online', retry);
    document.addEventListener('visibilitychange', retry);
    return;
  }
  if (!nativeAndroid) await accountRestoreDraft(true);
  if (!nativeAndroid && webHistory && !webHistory.loaded) await webHistory.ready.catch(() => {});
  if (result) { const started = Date.now() - accountStored(accountStartKey) < ACCOUNT_AWAY; accountStore(accountStartKey, null); accountArrived(result, started); } else { accountAutoSync(false, true); renderAccount(); }
  accountTouch(1500);
  // 開いたままで何もしていない間は、通信しない。ほかの端末の変更は、画面を触ったときに受け取る（続けて使っている間は、多くても1分に1回）
  for (const type of ['pointerdown', 'keydown', 'focusin']) document.addEventListener(type, () => {
    if (!accountTimer && Date.now() - accountRanAt > 60000) accountTouch(); // すぐに始めると、押している途中のボタンを描き直してしまう
  }, { capture: true, passive: true });
  window.addEventListener('offline', () => { if (account?.user) renderAccount(); });
  window.addEventListener('online', () => { accountTouch(500); accountGoneSoon(); });
  document.addEventListener('visibilitychange', () => {
    // 変えた直後に別のアプリやタブへ移っても、待っていた分をその場で送る。すぐに閉じて間に合わなかった分は、次に開いたときに送る
    if (document.visibilityState !== 'visible') { if (accountTimer) { clearTimeout(accountTimer); runAccountSync(); } return; }
    accountTouch(500); accountGoneSoon();
    if (account?.user && !accountBusy) refreshAccount().catch(() => {});
  });
}
// 認証の画面から「戻る」で復元されたページは、押せないままの状態で止まっている
window.addEventListener('pageshow', event => {
  if (!event.persisted || !account) return;
  accountBusy = false; accountBusyValue = '';
  if (nativeAndroid || agentInput.value || attachments.length) accountForgetKept(); // 一時チャットは離れたときに終わり、よけてあった書きかけも画面には残っていない
  refreshAccount().catch(() => {}).then(() => { accountRestoreDraft(true); renderAccount(); });
});
if (accountSync) initAccount();
