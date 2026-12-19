/* B2: 共有と音声入力。呼出し側がAndroidだけでcreateする。 */
(function (root) {
  'use strict';
  function cut(text, n) { return String(text || '').slice(0, n).replace(/[\uD800-\uDBFF]$/, ''); }
  function publicUrl(value) {
    try {
      var url = new URL(value), host = url.hostname.toLowerCase().replace(/\.$/, '');
      if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.href.length > 2000 || host === 'localhost' || host.endsWith('.localhost')) return null;
      function private4(ip) {
        var a = ip.split('.').map(Number);
        return a[0] === 0 || a[0] === 10 || a[0] === 127 || a[0] === 169 && a[1] === 254 || a[0] === 172 && a[1] >= 16 && a[1] <= 31 || a[0] === 192 && a[1] === 168 || a[0] >= 224;
      }
      if (/^\d+\.\d+\.\d+\.\d+$/.test(host) && private4(host)) return null;
      if (host.startsWith('[')) {
        var halves = host.slice(1, -1).split('::'), left = halves[0] ? halves[0].split(':') : [], right = halves[1] ? halves[1].split(':') : [];
        var words = halves.length === 2 ? left.concat(Array(8 - left.length - right.length).fill('0'), right) : left;
        var a = words.map(function (w) { return parseInt(w, 16); });
        if (a.length !== 8 || a.slice(0, 7).every(function (n) { return n === 0; }) && a[7] <= 1
          || (a[0] & 0xfe00) === 0xfc00 || (a[0] & 0xffc0) === 0xfe80 || (a[0] & 0xffc0) === 0xfec0 || (a[0] & 0xff00) === 0xff00) return null;
        if (a.slice(0, 5).every(function (n) { return n === 0; }) && a[5] === 0xffff
          && private4([a[6] >> 8, a[6] & 255, a[7] >> 8, a[7] & 255].join('.'))) return null;
      }
      return url.href;
    } catch (_) { return null; }
  }
  function decodePage(result) {
    var bytes = Uint8Array.from(atob(result.base64), function (ch) { return ch.charCodeAt(0); });
    if (bytes.byteLength > 2 * 1024 * 1024) throw new Error('article_too_large');
    var header = /charset\s*=\s*["']?([^\s;"']+)/i.exec(result.contentType || '');
    var prefix = new TextDecoder('windows-1252').decode(bytes.slice(0, 4096));
    var meta = /<meta\b[^>]*charset\s*=\s*["']?\s*([^\s;"'/>]+)/i.exec(prefix);
    var label = (header || meta || [null, 'utf-8'])[1];
    try { return new TextDecoder(label).decode(bytes); } catch (_) { return new TextDecoder('utf-8').decode(bytes); }
  }
  function article(result) {
    if (!publicUrl(result.url) || !/^(text\/html|application\/xhtml\+xml)(;|$)/i.test(result.contentType || '')) throw new Error('invalid_article');
    // template内は不活性。画像・iframeなどを取り除いてから、閲覧コンテキストの無い文書で抜き出す。
    var template = document.createElement('template'); template.innerHTML = decodePage(result);
    template.content.querySelectorAll('script,style,iframe,frame,img,video,audio,source,link,object,embed').forEach(function (el) { el.remove(); });
    var title = template.content.querySelector('title') || template.content.querySelector('h1');
    var sourceTitle = title ? title.textContent.trim() : '';
    var doc = document.implementation.createHTMLDocument('');
    doc.body.replaceChildren(template.content);
    if (sourceTitle) doc.title = sourceTitle;
    var parsed = new root.Readability(doc, { charThreshold: 0, maxElemsToParse: 20000 }).parse();
    if (!parsed || !parsed.textContent || !parsed.textContent.trim()) throw new Error('empty_article');
    return { title: cut(parsed.title || sourceTitle || result.url, 200), url: result.url, text: cut(parsed.textContent.trim(), 6000) };
  }
  function create(options) {
    var cap = options.cap, bridge = cap.Plugins.MagiShare, speech = cap.Plugins.SpeechRecognition;
    var draining = false, drainAgain = false, interimText = '', finishTimer = null, voiceGeneration = 0, recognitionId = 0, recording = false, starting = false, retried = false, language = '', voiceTimer = null;
    var retryTimer = null, waitUntil = 0, restarts = 0, reconnects = 0;
    var permissionNotice = 'Microphone permission is required. You can enable it in Android Settings. / マイクの許可が必要です（設定から許可できます）。';
    var articleNotice = 'Could not read the article (only the URL will be sent). / 本文を読めませんでした（URLだけ送ります）。';
    var unavailableNotice = 'Voice input is not available here (no speech recognition service). / この端末では音声入力を使えません（音声認識のサービスがありません）。';
    async function receive(payload) {
      options.beginShare();
      var token = options.generation(), text = String(payload.text || ''), long = text.length > 1000;
      var urls = text.match(/https?:\/\/[^\s<>"']+/gi) || [];
      options.setDraft(long ? '' : text);
      if (long) options.setShared({ title: 'Shared text / 共有された文章', url: '', text: cut(text, 6000) });
      try {
        // 長文は本人が選んだ抜き出しとして扱い、中のURLの記事で置き換えない（URLは資料の本文に残る）。
        if (!long && urls.length === 1) {
          var url = publicUrl(urls[0]);
          if (!url) options.notice(articleNotice);
          else {
            try {
              var result = await bridge.getArticle({ url: url });
              if (token !== options.generation()) return;
              options.setShared(article(result));
            } catch (_) { if (token === options.generation()) options.notice(articleNotice); }
          }
        }
        if (token !== options.generation()) return;
        var files = [];
        for (var image of (payload.images || []).slice(0, 4)) {
          var res = await fetch(cap.convertFileSrc(image.path));
          if (!res.ok) throw new Error('shared_image_unavailable');
          files.push(new File([await res.blob()], 'shared-image', { type: image.type }));
        }
        if (token !== options.generation()) return;
        if (files.length) await options.attach(files);
        if (payload.truncated) options.notice('Added the first 4 images only. / 最初の4枚だけ入れました。');
        else if (payload.imageError) options.notice('Some images could not be read. / 一部の画像を読めませんでした。');
      } finally {
        await bridge.releaseShare({ paths: (payload.images || []).map(function (img) { return img.path; }) }).catch(function () {});
        if (options.endShare) options.endShare(token);
      }
    }
    async function drain() {
      if (draining) { drainAgain = true; return; }
      draining = true;
      try {
        do {
          drainAgain = false;
          while (true) {
            var next = await bridge.takeShare(); if (!next.share) break;
            await receive(next.share).catch(function () { options.notice('Could not read shared data. / 共有された内容を読めませんでした。'); });
          }
        } while (drainAgain);
      } finally { draining = false; }
    }
    function endVoice() {
      clearTimeout(retryTimer); retryTimer = null;
      recording = false; starting = false; clearTimeout(voiceTimer); voiceTimer = null; clearTimeout(finishTimer); finishTimer = null; interimText = '';
      options.voiceState(false); options.interim('');
    }
    // 確定結果が来ないまま終わるときは、表示していた途中結果を入力欄へ入れる。
    function settle(text) {
      text = text || interimText;
      endVoice();
      if (text) options.appendDraft(text);
    }
    async function stopVoice() {
      voiceGeneration++;
      var wasRecording = recording;
      endVoice();
      if (speech && wasRecording) await speech.stop({ cancel: true }).catch(function () {});
    }
    // 送信・画面の切替・時間切れでは、認識を止めて確定結果を入力欄へ入れる（送らない）。結果を捨てるのはstopVoice。
    async function finishVoice() {
      if (!recording || retryTimer) { if (starting || retryTimer) await stopVoice(); return; }
      if (finishTimer) return;
      clearTimeout(voiceTimer); voiceTimer = null;
      options.voiceSignal('end');
      var token = voiceGeneration;
      finishTimer = setTimeout(function () { if (token === voiceGeneration && recording) settle(); }, 3000);
      try { await speech.stop(); } catch (_) { if (token === voiceGeneration && recording) settle(); }
    }
    async function listen() {
      var token = voiceGeneration, sessionId = String(++recognitionId);
      try {
        await speech.start({ language: language, maxResults: 1, partialResults: true, popup: false, sessionId: sessionId });
      } catch (_) {
        if (token !== voiceGeneration || sessionId !== String(recognitionId) || !recording) return;
        if (!finishTimer) options.notice('Could not start voice input. / 音声入力を開始できませんでした。');
        settle();
      }
    }
    // 発話前に端末が無音(6)・候補なし(7)で終了する場合だけ、開始から8秒間は聞き直す。
    // 起動競合(8)・認識サービスとの接続切れ(11)は合わせて2回まで（無音で聞き直した直後に前の回の後始末と重なることがある）。
    // 認識回を切り離し、停止・中止・画面切替や60秒上限をまたがせない。
    function resumeIfQuiet(code) {
      var reconnect = code === 8 || code === 11;
      if (finishTimer || retryTimer || interimText || Date.now() >= waitUntil || restarts >= 5
          || !(code === 6 || code === 7 || (reconnect && reconnects < 2))) return false;
      restarts++;
      if (reconnect) reconnects++;
      recognitionId++;
      options.voiceSignal('starting');
      var token = voiceGeneration;
      retryTimer = setTimeout(function () {
        if (token !== voiceGeneration || !recording || finishTimer) return;
        retryTimer = null;
        listen();
      }, reconnect ? 500 : 250);
      return true;
    }
    function useEnglish() {
      language = 'en-US'; retried = true;
      options.notice('This language is unavailable. Using English. / この言語には対応していないため英語で認識します。');
    }
    async function startVoice() {
      if (!speech) return;
      if (recording || starting) { await finishVoice(); return; }
      starting = true; var token = ++voiceGeneration;
      try {
        // セキュアフォルダなど、音声認識のサービスが無い環境がある。
        if (!(await speech.available()).available) { options.notice(unavailableNotice); return; }
        var permission = await speech.checkPermissions();
        if (token !== voiceGeneration) return;
        if (permission.speechRecognition !== 'granted') {
          options.notice('Voice input uses your device speech service. / 音声入力には端末の音声認識を使います。');
          permission = await speech.requestPermissions();
        }
        if (token !== voiceGeneration) return;
        if (permission.speechRecognition !== 'granted') { options.notice(permissionNotice); return; }
        // 言語一覧を待つ間（最長1.5秒）も準備中と表示し、もう一度押せば取り消せるようにする。
        options.voiceState(true);
        language = navigator.language || 'en-US'; retried = false;
        var languagesTimer;
        try {
          var supported = (await Promise.race([speech.getSupportedLanguages(), new Promise(function (_, reject) {
            languagesTimer = setTimeout(function () { reject(new Error('language_list_unavailable')); }, 1500);
          })])).languages;
          if (Array.isArray(supported) && supported.length && !supported.some(function (s) { return s.toLowerCase() === language.toLowerCase() || s.toLowerCase() === language.split('-')[0].toLowerCase(); })) {
            useEnglish();
          }
        } catch (_) { /* Android 13以降は認識時の言語エラーで判定する */ }
        finally { clearTimeout(languagesTimer); }
        if (token !== voiceGeneration) return;
        recording = true; restarts = 0; reconnects = 0; waitUntil = Date.now() + 8000;
        voiceTimer = setTimeout(function () {
          if (token !== voiceGeneration || !recording) return;
          finishVoice(); options.notice('Voice input timed out. / 音声入力を終了しました。');
        }, 60000);
        await listen();
      } catch (_) { if (token === voiceGeneration) { options.notice('Could not start voice input. / 音声入力を開始できませんでした。'); endVoice(); } }
      finally { if (token === voiceGeneration) starting = false; }
    }
    return {
      receive: receive, startVoice: startVoice, stopVoice: stopVoice, finishVoice: finishVoice,
      voiceAvailable: async function () { try { return !!speech && (await speech.available()).available === true; } catch (_) { return false; } },
      listening: function () { return recording || starting; },
      async init() {
        if (bridge) { await bridge.addListener('shareAvailable', drain); await drain(); }
        if (speech) {
          await speech.addListener('voiceSignal', function (event) {
            if (!recording || finishTimer || event.sessionId !== String(recognitionId)) return;
            options.voiceSignal(event.phase, event.rms);
          });
          await speech.addListener('partialResults', function (event) {
            if (!recording || event.sessionId !== String(recognitionId)) return;
            var text = (event.matches && event.matches[0] || '').trim();
            if (event.final) {
              if (!text && resumeIfQuiet(7)) return;
              settle(text);
            } else if (text) { interimText = text; options.interim(text); }
          });
          await speech.addListener('recognitionError', async function (event) {
            if (!recording || event.sessionId !== String(recognitionId)) return;
            if ((event.code === 12 || event.code === 13) && !retried && !finishTimer && !/^en\b/i.test(language)) {
              useEnglish(); options.voiceSignal('starting');
              await listen(); return;
            }
            if (resumeIfQuiet(event.code)) return;
            var quietStop = !!finishTimer || !!interimText;
            settle();
            if (!quietStop) options.notice(event.code === 9 ? permissionNotice : 'Voice input ended without a result. / 音声を認識できませんでした。');
          });
        }
      }
    };
  }
  root.MagiNativeInput = { create: create, publicUrl: publicUrl, decodePage: decodePage };
})(typeof window === 'undefined' ? globalThis : window);
