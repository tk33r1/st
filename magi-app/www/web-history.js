/* Web/PWAとトップページの「保存した会話」。画面には同期のメモリ窓口を渡し、IndexedDBへ会話ごとに書く。
 * トップページの MAGI_WEB_HISTORY の区画と同じ中身（test-magi2.mjs が照合する）。トップページは外部の資産を読まないので、そこへ写す。
 * 設計は magi-app/端末保存強化設計書.md。
 * - 移行は Web Locks の中で行い、書いた会話を読み戻して照合し、元の localStorage が変わっていないと確かめた同じ処理の中で切り替える。
 *   元の localStorage は消さない（古い版のタブが読み書きを続けうるため）。排他・IndexedDB を使えない環境は localStorage のまま動く。
 * - 切り替えた後は印（magi_history_store）を見て、どのタブも最初からこの窓口を使う。読み込み前に書いた会話は削除と扱わず、読み込んだ分に重ねる。
 * - 古い版のタブが元の localStorage に書いた分は、会話ごとの「取り込み済み」の印で差分だけ取り込む。同じ ID の取り込んでいない違う中身は
 *   別の ID で両方残す。新しい画面で消した会話は削除の印で、古いタブが書き戻しても復活させず、元の localStorage からも取り除く。 */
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
      added.forEach(function (c) { known.set(c.id, hash(text(c))); upsert(c); });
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
        if (pending.has(id)) return;
        var row = rows[id];
        if (row) { var c = cleanSession(row); if (!c) return; known.set(id, hash(text(c))); upsert(c); }
        else { known.delete(id); list = list.filter(function (s) { return s.id !== id; }); }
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
      var tx = db.transaction('sessions', 'readonly');
      var rows = await done(tx.objectStore('sessions').getAll());
      var loadedRows = [];
      rows.forEach(function (row) { var c = cleanSession(row); if (c) { known.set(c.id, hash(text(c))); loadedRows.push(c); } });
      // 読み込み前に画面が書いた会話（pending と list）は、この画面の内容を優先して重ねる。
      var byId = new Map(); loadedRows.forEach(function (c) { byId.set(c.id, c); });
      list.forEach(function (s) { byId.set(s.id, s); });
      pending.forEach(function (s, id) { if (s === null) byId.delete(id); });
      list = sortRows(Array.from(byId.values()));
      loaded = true;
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
        await transact(async function (store, meta) {
          rows.forEach(function (r) { store.put(r.session); remember(meta, r.session.id, hash(text(r.original))); });
          meta.migratedAt = meta.migratedAt || new Date().toISOString();
        });
        // 書いた会話を読み戻して照合してから切り替える。
        var tx = db.transaction('sessions', 'readonly'), store = tx.objectStore('sessions');
        for (var r of rows) {
          var back = await done(store.get(r.session.id));
          if (!back || text(back) !== text(r.session)) throw new Error('migration_mismatch');
        }
        // 読み戻しの間に元の localStorage が変わっていれば、取り込み直す。変わっていなければ、同じ処理の中で切り替える。
        var now = null; try { now = legacy.getItem(LEGACY); } catch (_) {}
        if (now !== data.raw) continue;
        legacy.setItem(FLAG, FLAG_VALUE);
        if (!flagSet()) throw new Error('flag_not_saved');
        rows.forEach(function (r) { known.set(r.session.id, hash(text(r.session))); });
        list = sortRows(rows.map(function (r) { return r.session; }));
        mode = 'idb'; loaded = true;
        return true;
      }
      throw new Error('legacy_history_busy');
    }
    function enqueue() {
      if (queued) return;
      queued = true;
      tail = tail.then(async function () {
        queued = false;
        if (mode !== 'idb' || !db || !pending.size) return;
        var batch = new Map(pending); pending.clear();
        try {
          await transact(async function (store, meta) {
            batch.forEach(function (s, id) {
              if (s === null) { store.delete(id); meta.tombstones[id] = Date.now(); }
              else { store.put(s); delete meta.tombstones[id]; }
            });
          });
        } catch (e) {
          // 書けなかった変更は戻す（その後に画面が書いた同じ会話の新しい変更は残す）。
          batch.forEach(function (s, id) { if (!pending.has(id)) pending.set(id, s); });
          fail(e); return;
        }
        var removed = [];
        batch.forEach(function (s, id) { if (s === null) { known.delete(id); removed.push(id); } else known.set(id, hash(text(s))); });
        lastError = null;
        dropFromLegacy(removed);
        signal(Array.from(batch.keys()));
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
            await load(); listen(); enqueue();
            await importLegacy();
            changed(null);
            return true;
          }
          // 排他を使えない環境では移行を延期し、今の保存を続ける。
          if (!locks || typeof locks.request !== 'function') return false;
          var result = await locks.request(LOCK, async function () {
            if (flagSet()) { mode = 'idb'; await load(); return true; }
            return migrate();
          });
          if (result) { listen(); enqueue(); changed(null); }
          return !!result;
        } catch (e) {
          // 移行の途中の失敗では切り替えず、元の localStorage のまま動く（次回に最初から取り込み直す）。
          if (mode === 'legacy') { list = []; known.clear(); }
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
      async flush() { await tail; if (pending.size && mode === 'idb') { enqueue(); await tail; } if (lastError) throw lastError; },
      // 全削除。この端末で知っている会話をすべて削除の印にし、古いタブの書き戻しで復活させない。
      async clear() {
        if (mode !== 'idb' || !db) return;
        await tail;
        var data = readLegacy(), ids = [];
        await transact(async function (store, meta) {
          var keys = await done(store.getAllKeys());
          keys.concat(Object.keys(meta.imported), (data.rows || []).map(function (s) { return s && s.id; })).forEach(function (id) {
            if (typeof id === 'string' && sessionId.test(id)) { meta.tombstones[id] = Date.now(); ids.push(id); }
          });
          store.clear();
        });
        list = []; known.clear(); pending.clear(); lastError = null;
        signal(ids);
      },
      importLegacy: importLegacy
    };
  }
  root.MagiWebHistory = { create: create, hash: hash };
})(typeof window === 'undefined' ? globalThis : window);
