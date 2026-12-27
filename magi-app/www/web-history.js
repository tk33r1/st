/* Web/PWAとトップページの「保存した会話」。画面には同期のメモリ窓口を渡し、IndexedDBへ会話ごとに書く。
 * トップページの MAGI_WEB_HISTORY の区画と同じ中身（test-magi2.mjs が照合する）。トップページは外部の資産を読まないので、そこへ写す。
 * 設計は magi-app/端末保存強化設計書.md。
 * - 移行は Web Locks の中で行い、書いた会話を読み戻して照合し、元の localStorage が変わっていないと確かめた同じ処理の中で切り替える。
 *   元の localStorage は消さない（古い版のタブが読み書きを続けうるため）。排他・IndexedDB を使えない環境は localStorage のまま動く。
 * - 切り替えた後は印（magi_history_store）を見て、どのタブも最初からこの窓口を使う。読み込み前に書いた会話は削除と扱わず、読み込んだ分に重ねる。
 * - 古い版のタブが元の localStorage に書いた分は、会話ごとの「取り込み済み」の印で差分だけ取り込む。同じ ID の取り込んでいない違う中身は
 *   別の ID で両方残す。新しい画面で消した会話は削除の印で、古いタブが書き戻しても復活させず、元の localStorage からも取り除く。
 * - 新しいタブ同士の競合は、書き込みの transaction の中で、この画面が最後に見た版（stored）と今の行を比べて決める。変更の知らせが届く前に
 *   別のタブが同じ会話を書いていたら、その版を別の ID で残してから書く。別のタブが変えた会話は、この画面で消しても消さない。
 *   削除の知らせが届く前に、別のタブが消した会話（全削除も）を保存しても書き戻さない（削除の印を確かめ、画面にはその会話の削除を知らせる）。
 * - この版の移行の試行（meta.migrating）が残した IndexedDB は正本ではないので、移行のたびに移行元と同じ中身に作り直す
 *   （前の試行で書いて移行元で消えた会話を残さない）。切り替えた後に印だけが消えた端末は、IndexedDB を正本のまま印を戻す（meta.switchedAt）。
 *   7.3〜7.3.2 は切り替えても migratedAt しか書かず、切り替えたかどうか判別できないので、消さずに正本として印を戻し、移行元の差分を取り込む。 */
(function (root) {
  'use strict';
  var DB_NAME = 'magi-history', DB_VERSION = 1, FLAG = 'magi_history_store', FLAG_VALUE = 'idb1';
  var LEGACY = 'magi_saved_sessions', SIGNAL = 'magi_history_signal', LOCK = 'magi-history-migrate';
  var KEEP_HASHES = 20;
  // 既存の会話を取りこぼさないよう、ID は文字列であることと長さだけを見る（Android はファイル名に使うので、読み込み側で絞る）。
  var sessionId = { test: function (id) { return typeof id === 'string' && id.length >= 1 && id.length <= 200; } };
  // 変化の検出だけに使う（暗号用ではない）。53ビットのcyrb53。
  function hash(text) {
    var h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (var i = 0; i < text.length; i++) {
      var ch = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
  }
  function done(req) { return new Promise(function (resolve, reject) { req.onsuccess = function () { resolve(req.result); }; req.onerror = function () { reject(req.error); }; }); }
  function finished(tx) {
    return new Promise(function (resolve, reject) {
      tx.oncomplete = function () { resolve(); };
      tx.onabort = tx.onerror = function () { reject(tx.error || new Error('transaction_aborted')); };
    });
  }
  // 会話 ID を鍵にする表は、プロトタイプの無い物にする（"toString" などの ID で継承した関数を引かない）
  function idTable(value) { return Object.assign(Object.create(null), value && typeof value === 'object' ? value : {}); }
  function emptyMeta() { return { version: 1, imported: idTable(), tombstones: idTable() }; }
  function create(options) {
    var legacy = options.legacy, clean = options.clean, idb = options.indexedDB, locks = options.locks;
    var mode = 'legacy', loaded = false, db = null, list = [], known = new Map(), pending = new Map();
    // stored: この画面が最後に見た IndexedDB の行（会話 ID → 行そのままの hash）。書く前に今の行と比べ、別のタブの書き込みを見つける。
    // inflight: 書いている最中の会話。その間に届いた別のタブの知らせは deferred に貯め、書き終えてから読み直す
    var stored = new Map(), inflight = null, deferred = new Set();
    var queued = false, tail = Promise.resolve(), lastError = null, channel = null, readyResolve, listening = false;
    var ready = new Promise(function (resolve) { readyResolve = resolve; });
    function persistent(rows) { return (Array.isArray(rows) ? rows : []).filter(function (s) { return s && typeof s === 'object' && s.mode !== 'temporary' && sessionId.test(s.id); }); }
    function text(session) { return JSON.stringify(session); }
    function sortRows(rows) { return rows.sort(function (a, b) { return (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0); }); }
    function flagSet() { try { return legacy.getItem(FLAG) === FLAG_VALUE; } catch (_) { return false; } }
    function fail(e) { lastError = e; if (options.onError) options.onError(e); }
    function changed(ids) { if (options.onChange) { try { options.onChange(ids); } catch (_) {} } }
    function open() {
      return new Promise(function (resolve, reject) {
        var req;
        try { req = idb.open(DB_NAME, DB_VERSION); } catch (e) { reject(e); return; }
        req.onupgradeneeded = function () {
          var d = req.result;
          if (!d.objectStoreNames.contains('sessions')) d.createObjectStore('sessions', { keyPath: 'id' });
          if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta');
        };
        req.onsuccess = function () {
          var d = req.result;
          // 別のタブが版を上げるときは閉じて譲る（この版より新しい画面が正本を持つ）。
          d.onversionchange = function () { d.close(); db = null; mode = 'failed'; fail(new Error('history_version_changed')); };
          resolve(d);
        };
        req.onerror = function () { reject(req.error); };
        req.onblocked = function () { reject(new Error('history_open_blocked')); };
      });
    }
    // 1つの読み書きの transaction の中で meta を読み、変えて書く（タブ同士で取り込み済みの印を食い違わせない）。
    async function transact(fn) {
      var tx = db.transaction(['sessions', 'meta'], 'readwrite'), sessions = tx.objectStore('sessions'), metaStore = tx.objectStore('meta');
      var end = finished(tx), result;
      try {
        var meta = (await done(metaStore.get('state'))) || emptyMeta();
        meta.imported = idTable(meta.imported); meta.tombstones = idTable(meta.tombstones); // 保存すると普通の物に戻るので、読むたびに作り直す
        result = await fn(sessions, meta);
        metaStore.put(meta, 'state');
      } catch (e) { try { tx.abort(); } catch (_) {} await end.catch(function () {}); throw e; }
      await end;
      return result;
    }
    function remember(meta, id, h) {
      var row = meta.imported[id] || (meta.imported[id] = []);
      if (row.indexOf(h) < 0) { row.push(h); if (row.length > KEEP_HASHES) row.splice(0, row.length - KEEP_HASHES); }
    }
    function readLegacy() {
      var raw = null;
      try { raw = legacy.getItem(LEGACY); } catch (_) { return { raw: null, rows: [] }; }
      var rows;
      try { rows = raw ? JSON.parse(raw) : []; } catch (_) { return { raw: raw, rows: null }; }
      return { raw: raw, rows: Array.isArray(rows) ? rows : null };
    }
    function cleanSession(s) {
      var c = clean(s);
      return c && sessionId.test(c.id) && c.mode !== 'temporary' ? c : null;
    }
    // 新しい画面で消した会話を、元の localStorage からも取り除く（古いタブの書き戻しは次の再取得で再び取り除く）。
    function dropFromLegacy(ids) {
      if (!ids.length) return;
      var data = readLegacy();
      if (!data.rows) return;
      var kept = data.rows.filter(function (s) { return !(s && ids.indexOf(s.id) >= 0); });
      if (kept.length === data.rows.length) return;
      try { legacy.setItem(LEGACY, JSON.stringify(kept)); } catch (_) {}
    }
    function signal(ids) {
      var message = { ids: ids, nonce: Math.random().toString(36).slice(2) };
      if (channel) { try { channel.postMessage(message); return; } catch (_) {} }
      try { legacy.setItem(SIGNAL, JSON.stringify(message)); } catch (_) {}
    }
    function newId() { return 'session_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8); }
    function conflict(info) { if (options.onConflict) { try { options.onConflict(info); } catch (_) {} } }
    function upsert(session) {
      var i = list.findIndex(function (s) { return s.id === session.id; });
      if (i >= 0) list[i] = session; else list.push(session);
    }
    // 古い版のタブが書いた会話を取り込む。取り込み済み・削除済みは飛ばし、同じ ID の違う中身は別の ID で残す。
    async function importLegacy() {
      if (mode !== 'idb' || !loaded) return;
      var data = readLegacy();
      if (!data.rows || !data.rows.length) return;
      var added = [], drop = [];
      await transact(async function (store, meta) {
        for (var s of data.rows) {
          if (!s || !sessionId.test(s.id) || s.mode === 'temporary') continue;
          if (meta.tombstones[s.id] || pending.get(s.id) === null) { drop.push(s.id); continue; }
          var h = hash(text(s));
          if ((meta.imported[s.id] || []).indexOf(h) >= 0) continue;
          var c = cleanSession(s);
          remember(meta, s.id, h);
          if (!c) continue;
          var ct = text(c), own = known.get(c.id);
          if (own === hash(ct) || pending.has(c.id) && text(pending.get(c.id)) === ct) continue;
          if (own != null || pending.has(c.id)) {
            var alt = (c.id.slice(0, 140) + '_legacy_' + h.slice(0, 8));
            if (known.has(alt) || meta.tombstones[alt]) continue;
            c = Object.assign({}, c, { id: alt, legacy_conflict: true }); ct = text(c);
          }
          store.put(c); added.push(c);
        }
      });
      added.forEach(function (c) { known.set(c.id, hash(text(c))); stored.set(c.id, hash(text(c))); upsert(c); });
      if (added.length) { sortRows(list); signal(added.map(function (c) { return c.id; })); changed(added.map(function (c) { return c.id; })); }
      dropFromLegacy(drop);
    }
    // 別の新しいタブが書いた会話を読み直す。この画面でまだ書いていない変更がある会話は、この画面の内容を優先する。
    async function reload(ids) {
      if (mode !== 'idb' || !loaded || !db) return;
      var tx = db.transaction('sessions', 'readonly'), store = tx.objectStore('sessions'), rows = {};
      for (var id of ids) { if (typeof id === 'string' && sessionId.test(id)) rows[id] = await done(store.get(id)); }
      var touched = [];
      Object.keys(rows).forEach(function (id) {
        // 書いている最中の会話は、書き終えてから読み直す（書く前の版で一覧を戻さない）。
        // まだ書いていない変更がある会話は、この画面の内容を優先し、stored も古いままにする（書くときに競合として両方残す）
        if (inflight && inflight.has(id)) { deferred.add(id); return; }
        if (pending.has(id)) return;
        var row = rows[id];
        if (row) { stored.set(id, hash(text(row))); var c = cleanSession(row); if (!c) return; known.set(id, hash(text(c))); upsert(c); }
        else { stored.delete(id); known.delete(id); list = list.filter(function (s) { return s.id !== id; }); }
        touched.push(id);
      });
      if (touched.length) { sortRows(list); changed(touched); }
    }
    function listen() {
      if (listening) return;
      listening = true;
      if (typeof root.BroadcastChannel === 'function') {
        try { channel = new root.BroadcastChannel('magi-history'); channel.onmessage = function (e) { if (e.data && Array.isArray(e.data.ids)) reload(e.data.ids).catch(fail); }; } catch (_) { channel = null; }
      }
      if (typeof root.addEventListener === 'function') {
        root.addEventListener('storage', function (e) {
          if (e.key === SIGNAL && !channel && e.newValue) { try { var m = JSON.parse(e.newValue); if (Array.isArray(m.ids)) reload(m.ids).catch(fail); } catch (_) {} }
          if (e.key === LEGACY || e.key === null) importLegacy().catch(fail);
        });
        root.addEventListener('pageshow', function () { importLegacy().catch(fail); });
      }
      if (root.document && typeof root.document.addEventListener === 'function') {
        root.document.addEventListener('visibilitychange', function () { if (root.document.visibilityState === 'visible') importLegacy().catch(fail); });
      }
    }
    async function load() {
      var tx = db.transaction(['sessions', 'meta'], 'readonly');
      var rows = await done(tx.objectStore('sessions').getAll()), meta = await done(tx.objectStore('meta').get('state'));
      var loadedRows = [];
      rows.forEach(function (row) {
        if (row && sessionId.test(row.id)) stored.set(row.id, hash(text(row)));
        var c = cleanSession(row); if (c) { known.set(c.id, hash(text(c))); loadedRows.push(c); }
      });
      // 読み込み前に画面が書いた会話（pending と list）は、この画面の内容を優先して重ねる。
      var byId = new Map(); loadedRows.forEach(function (c) { byId.set(c.id, c); });
      list.forEach(function (s) { byId.set(s.id, s); });
      pending.forEach(function (s, id) { if (s === null) byId.delete(id); });
      list = sortRows(Array.from(byId.values()));
      loaded = true;
      return !!(meta && meta.switchedAt);
    }
    // 切り替えた印を IndexedDB にも残す（localStorage の印だけが消えたとき、移行で正本を作り直さない）。失敗しても次の読み込みでまた書く
    function markSwitched() {
      return transact(async function (_store, meta) { meta.switchedAt = meta.switchedAt || new Date().toISOString(); }).catch(function () {});
    }
    async function migrate() {
      for (var attempt = 0; attempt < 5; attempt++) {
        var data = readLegacy();
        if (!data.rows) throw new Error('legacy_history_unreadable');
        var rows = [], seen = new Set();
        data.rows.forEach(function (s) {
          if (!s || !sessionId.test(s.id) || s.mode === 'temporary' || seen.has(s.id)) return;
          var c = cleanSession(s); if (!c) return;
          seen.add(c.id); rows.push({ original: s, session: c });
        });
        var switched = false;
        await transact(async function (store, meta) {
          // 切り替えた後に localStorage の印だけが消えた。IndexedDB が正本なので、古い localStorage で作り直さない。
          // migratedAt だけがあって migrating が無いのは 7.3〜7.3.2 の移行で、その版は切り替えても switchedAt を書かない。
          // 失敗の残りと区別できないので、消さずに正本として扱う（移行元の差分は切り替えた後の importLegacy が取り込む）
          if (meta.switchedAt || meta.migratedAt && !meta.migrating) { switched = true; return; }
          // この版の前の試行や失敗した移行の残り。移行元と同じ中身に作り直し、移行元で消えた会話を残さない
          store.clear(); meta.imported = idTable();
          rows.forEach(function (r) { store.put(r.session); remember(meta, r.session.id, hash(text(r.original))); });
          meta.migrating = true;
          meta.migratedAt = meta.migratedAt || new Date().toISOString();
        });
        if (!switched) {
          // 書いた会話を読み戻し、IndexedDB の一覧が移行元とちょうど同じだと照合してから切り替える。
          var tx = db.transaction('sessions', 'readonly'), store = tx.objectStore('sessions');
          var keys = await done(store.getAllKeys());
          if (keys.length !== rows.length || keys.some(function (k) { return !seen.has(k); })) throw new Error('migration_mismatch');
          for (var r of rows) {
            var back = await done(store.get(r.session.id));
            if (!back || text(back) !== text(r.session)) throw new Error('migration_mismatch');
          }
          // 読み戻しの間に元の localStorage が変わっていれば、取り込み直す。変わっていなければ、同じ処理の中で切り替える。
          var now = null; try { now = legacy.getItem(LEGACY); } catch (_) {}
          if (now !== data.raw) continue;
        }
        legacy.setItem(FLAG, FLAG_VALUE);
        if (!flagSet()) throw new Error('flag_not_saved');
        mode = 'idb';
        await load();
        await markSwitched();
        return true;
      }
      throw new Error('legacy_history_busy');
    }
    // 書き終えた（失敗も含む）。書いている間に届いた別のタブの知らせを、ここで読み直す
    function settle() {
      inflight = null;
      if (!deferred.size) return;
      var ids = Array.from(deferred); deferred.clear();
      reload(ids).catch(fail);
    }
    function enqueue() {
      if (queued) return;
      queued = true;
      tail = tail.then(async function () {
        queued = false;
        if (mode !== 'idb' || !loaded || !db || !pending.size) return;
        var batch = new Map(pending); pending.clear();
        // written: 書いた瞬間の中身の hash。画面は保存した会話の要素（評価など）をあとから直接書き換えることがあるので、
        // 書き終えてから計算すると IndexedDB の中身とずれ、自分の書き込みを別のタブの変更と取り違える
        // gone: この画面が最後に見た後で、別のタブが消した会話（削除の知らせが届く前に保存した）。書き戻さない
        var copies = [], kept = [], gone = [], written = new Map();
        inflight = batch;
        try {
          await transact(async function (store, meta) {
            for (var entry of batch) {
              var id = entry[0], s = entry[1], row = await done(store.get(id));
              // この画面が最後に見た後で、別のタブが同じ会話を書いた（変更の知らせが届く前に両方が保存した）。
              // 後の書き込みで丸ごと上書きすると片方の往復が消えるので、別のタブの版を別の ID で残してから書く
              var theirs = row && hash(text(row)) !== stored.get(id) ? row : null;
              // 最後に見たときはあった会話が、削除の印とともに消えている（別のタブの削除・全削除）。書き戻すと削除の印も消して復活させる
              if (!row && stored.has(id) && meta.tombstones[id]) { if (s !== null) gone.push(id); continue; }
              if (s === null) {
                // 消す前に別のタブが変えていた会話は消さない（その変更ごと消してしまう）
                if (theirs) { kept.push(theirs); continue; }
                store.delete(id); meta.tombstones[id] = Date.now();
              } else {
                var mine = text(s);
                if (theirs && text(theirs) !== mine) { var copy = Object.assign({}, theirs, { id: newId() }); store.put(copy); copies.push(copy); }
                store.put(s); written.set(id, hash(mine)); delete meta.tombstones[id];
              }
            }
          });
        } catch (e) {
          // 書けなかった変更は戻す（その後に画面が書いた同じ会話の新しい変更は残す）。
          batch.forEach(function (s, id) { if (!pending.has(id)) pending.set(id, s); });
          settle(); fail(e); return;
        }
        var removed = [], touched = [];
        gone.forEach(function (id) {
          // 書いている間に画面がもう一度保存した分も書き戻さない（画面は onChange でこの会話を閉じる）
          if (pending.has(id)) pending.delete(id);
          known.delete(id); stored.delete(id); list = list.filter(function (s) { return s.id !== id; }); touched.push(id);
        });
        batch.forEach(function (s, id) {
          if (gone.indexOf(id) >= 0) return;
          if (s === null) { if (kept.some(function (r) { return r.id === id; })) return; known.delete(id); stored.delete(id); removed.push(id); }
          else { known.set(id, written.get(id)); stored.set(id, written.get(id)); }
        });
        copies.concat(kept).forEach(function (row) {
          stored.set(row.id, hash(text(row)));
          var c = cleanSession(row); if (!c) return;
          known.set(c.id, hash(text(c))); upsert(c); touched.push(c.id);
        });
        lastError = null;
        dropFromLegacy(removed);
        signal(Array.from(batch.keys()).concat(copies.map(function (c) { return c.id; })));
        if (touched.length) { sortRows(list); changed(touched); }
        if (copies.length) conflict({ type: 'copied', ids: copies.map(function (c) { return c.id; }) });
        if (kept.length) conflict({ type: 'kept', ids: kept.map(function (r) { return r.id; }) });
        settle();
      }).catch(function (e) {
        // 書いた後の片付け（一覧・知らせ）で例外が出ても、待ち行列を止めない。止まると以後の保存がすべて黙って捨てられる
        try { settle(); } catch (_) {}
        try { fail(e); } catch (_) {}
      });
    }
    // 切り替え済みの端末は、作った時点から窓口を使う（画面は init の完了を待たずに一覧を読み書きする）。
    if (flagSet()) mode = 'idb';
    return {
      get active() { return mode !== 'legacy'; },
      get loaded() { return loaded; },
      get mode() { return mode; },
      ready: ready,
      async init() {
        try {
          var migrated = flagSet();
          // 切り替え済みなのに IndexedDB が無いときは、古い localStorage を正本とみなして書かない。
          if (!idb) { if (migrated) { mode = 'failed'; fail(new Error('history_store_unavailable')); } return false; }
          // 切り替え済みの端末は、読み込み前から窓口を使う（古い localStorage へは書かない）。
          if (migrated) mode = 'idb';
          try { db = await open(); }
          catch (e) { if (migrated) { mode = 'failed'; fail(e); } return false; }
          if (migrated) {
            if (!(await load())) await markSwitched();
            listen(); enqueue();
            await importLegacy();
            changed(null);
            return true;
          }
          // 排他を使えない環境では移行を延期し、今の保存を続ける。
          if (!locks || typeof locks.request !== 'function') return false;
          var result = await locks.request(LOCK, async function () {
            if (flagSet()) { mode = 'idb'; if (!(await load())) await markSwitched(); return true; }
            return migrate();
          });
          if (result) { listen(); enqueue(); await importLegacy(); changed(null); }
          return !!result;
        } catch (e) {
          // 移行の途中の失敗では切り替えず、元の localStorage のまま動く（次回に最初から取り込み直す）。
          if (mode === 'legacy') { list = []; known.clear(); stored.clear(); }
          else if (!loaded) mode = 'failed';
          fail(e); return false;
        } finally { readyResolve(); }
      },
      sessions() { return list.slice(); },
      setSessions(rows) {
        if (mode === 'legacy') return;
        var next = persistent(rows), ids = new Set();
        next.forEach(function (s) {
          ids.add(s.id);
          var h = hash(text(s));
          if (known.get(s.id) !== h || pending.has(s.id)) pending.set(s.id, s);
        });
        // 消したのは、この画面が知っていて新しい一覧に無い会話だけ（知らない会話を消したとみなさない）。
        list.forEach(function (s) { if (!ids.has(s.id)) pending.set(s.id, null); });
        list = next.slice();
        enqueue();
      },
      async flush() { await tail; if (pending.size && mode === 'idb' && loaded) { enqueue(); await tail; } if (lastError) throw lastError; },
      // 全削除。この端末で知っている会話をすべて削除の印にし、古いタブの書き戻しで復活させない。
      async clear(unchanged) {
        if (mode !== 'idb' || !db) return;
        await tail;
        var data = readLegacy(), ids = [];
        await transact(async function (store, meta) {
          // サインアウト直前に別タブが追加・変更した会話を巻き込まない。
          if (unchanged && !unchanged(await done(store.getAll()))) throw new Error('history_changed');
          var keys = await done(store.getAllKeys());
          keys.concat(Object.keys(meta.imported), (data.rows || []).map(function (s) { return s && s.id; })).forEach(function (id) {
            if (typeof id === 'string' && sessionId.test(id)) { meta.tombstones[id] = Date.now(); ids.push(id); }
          });
          store.clear();
        });
        list = []; known.clear(); stored.clear(); pending.clear(); lastError = null;
        signal(ids);
      },
      importLegacy: importLegacy
    };
  }
  root.MagiWebHistory = { create: create, hash: hash };
})(typeof window === 'undefined' ? globalThis : window);
