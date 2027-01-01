// tk.st アカウント管理ページ（/account/）。
// アクセス解析（GTM・Ahrefs・Clarity）の無い専用ページとして、高権限操作（2段階認証・リカバリーコード・
// メールアドレス変更・パスキー管理・端末管理・アカウント削除）をトップページから分離する。
(function () {
  'use strict';

  const embedded = location.origin === 'https://account.tk.st';
  const host = 'https://tk.st';
  if (embedded && (parent === window || parent !== top)) {
    document.body.replaceChildren();
    if (parent === window) location.replace(host + '/');
    return;
  }
  const signal = (type, fields = {}) => parent.postMessage({ type: 'tk-panel:' + type, ...fields }, host);
  let prepared = null, panelOwner = '', initialized = false, panelClosing = false, panelContinue = null, panelJumpTimer = 0;
  const closePanel = (type = 'close', fields = {}) => {
    panelClosing = true;
    clearTimeout(panelJumpTimer);
    panelJumpTimer = 0;
    signal(type, fields);
  };
  const prepare = () => new Promise(resolve => {
    const timer = setTimeout(() => { prepared = null; signal('abort'); resolve(false); }, 60000);
    prepared = yes => { clearTimeout(timer); prepared = null; resolve(yes); };
    signal('prepare');
  });

  // クロスオリジンのフレームではブラウザの confirm が使えない。確認も子の中に閉じる。
  async function leavePanel() {
    if (accountHold || accountBusy || document.querySelector('dialog[open]')) return false;
    const codes = accountCodes && accountView === 'totp-saved';
    if (!codes && !accountUnsaved()) return true;
    const dialog = document.createElement('dialog'), message = document.createElement('p');
    message.id = 'discard-message';
    message.textContent = codes
      ? tr('Did you save your recovery codes? They can’t be shown again.', 'リカバリーコードを保存しましたか？閉じると、もう一度は出せません。')
      : tr('Discard what you entered and leave?', '入力した内容を破棄しますか？');
    dialog.setAttribute('aria-labelledby', message.id);
    dialog.append(message);
    for (const [value, label] of [['stay', tr('Cancel', 'キャンセル')], ['leave', codes ? tr('Saved', '保存しました') : tr('Discard', '破棄する')]]) {
      const button = document.createElement('button');
      button.className = 'ds-btn'; button.textContent = label;
      button.onclick = () => dialog.close(value);
      dialog.append(button);
    }
    document.body.append(dialog);
    dialog.showModal();
    const ok = await new Promise(resolve => dialog.onclose = () => resolve(dialog.returnValue === 'leave'));
    dialog.remove();
    return ok && !accountBusy && !accountHold;
  }

  async function startPanel(data) {
    const root = document.documentElement;
    root.classList.add('embedded');
    currentLang = data.lang === 'ja' ? 'ja' : 'en';
    root.dataset.theme = data.theme === 'dark' ? 'dark' : 'light';
    root.dataset.accent = ['green','blue','pink','orange','purple','white','red','yellow','cyan','zen'].includes(data.accent) ? data.accent : 'green';
    root.toggleAttribute('data-zen', root.dataset.accent === 'zen');
    panelOwner = data.owner;
    let result = '';
    try {
      const saved = JSON.parse(sessionStorage.getItem('tk.panel.result'));
      sessionStorage.removeItem('tk.panel.result');
      if (data.resume === true && saved && Date.now() - saved.at >= 0 && Date.now() - saved.at < 60000 &&
          /^[a-z-]{1,64}$/.test(saved.result) && hasRecentFlow()) result = saved.result;
    } catch (_) {}
    await initAccount(result ? ['', result] : null);
    if (!panelClosing) signal('ready');
  }

  const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
  const safeGet = key => { try { return localStorage.getItem(key); } catch (_) { return null; } };
  const safeSet = (key, val) => { try { val === null ? localStorage.removeItem(key) : localStorage.setItem(key, val); } catch (_) {} };
  const accountStartKey = 'tk.account.start', accountFlowKey = 'tk.account.flow', accountManageKey = 'tk.account.manage';
  const accountLastMethodKey = 'tk.account.last_method', accountPendingMethodKey = 'tk.account.pending_method';
  const accountKeyKey = 'tk.account.key', accountBareKey = 'tk.account.bare', accountMailKey = 'tk.account.mail', accountAppKey = 'tk.account.totp', accountAddKey = 'tk.account.add', accountTipKey = 'tk.account.tip';
  const ACH_KEY = 'tk.achievements.v1';
  const coarsePointer = matchMedia('(pointer: coarse)');

  let currentLang = document.documentElement.lang === 'ja' ? 'ja' : 'en';
  const tr = (en, ja) => currentLang === 'ja' && ja != null ? ja : en;
  const isImeKey = e => e.isComposing || e.keyCode === 229;
  const confirmDiscard = () => confirm(tr('Discard what you entered and leave?', '入力した内容を破棄しますか？'));

  const panel = document.getElementById('site-account');
  const titleEl = document.getElementById('account-title');
  const accountOptions = document.getElementById('account-options');
  const backButton = document.getElementById('acc-back');
  const homeLink = document.getElementById('acc-home');
  const toastEl = document.getElementById('acc-toast');
  let toastTimer = 0;

  function showToast(message) {
    clearTimeout(toastTimer);
    toastEl.textContent = message;
    toastEl.hidden = false;
    toastTimer = setTimeout(() => { toastEl.hidden = true; }, 5000);
  }

  // 戻り先は3つに限定する。アプリから受け取った ref や外部の URL はリンクに使わない。
  function paintChrome() {
    document.documentElement.lang = currentLang;
    document.title = tr('Account | tk.st', 'アカウント | tk.st');
    backButton.setAttribute('aria-label', tr('Back', '戻る'));
    homeLink.setAttribute('aria-label', tr('Close', '閉じる'));
    homeLink.href = embedded ? host + '/' : !fromMagi ? '/' : accountAppRef ? '/user/app#account=manage' : '/magi-app/www/';
  }

  addEventListener('tk-prefs-change', () => {
    const nextLang = document.documentElement.lang === 'ja' ? 'ja' : 'en';
    const langChanged = nextLang !== currentLang;
    currentLang = nextLang;
    paintChrome();
    renderAccount(false, '', langChanged);
  });

  const ACCOUNT_METHODS = { google: 'Google', github: 'GitHub', line: 'LINE', passkey: ['Email', 'メールアドレス'] };
  const methodName = method => Array.isArray(ACCOUNT_METHODS[method]) ? tr(...ACCOUNT_METHODS[method]) : ACCOUNT_METHODS[method] || method;
  const rowName = method => method === 'passkey' ? tr('Password', 'パスワード') : methodName(method);
  const accountOffered = () => (account?.methods || ['google', 'passkey']).filter(method => hasOwn(ACCOUNT_METHODS, method));
  const PASSKEY_STORES = { 'Google Password Manager': 'Google パスワードマネージャー', 'Apple Passwords': 'Apple のパスワード', 'Chrome on Mac': 'Mac の Chrome', 'Edge on Mac': 'Mac の Edge', 'Security key': 'セキュリティキー' };
  const passkeyStore = key => key.store ? tr(key.store, PASSKEY_STORES[key.store] || key.store) : tr('Passkey', 'パスキー');
  const passkeyName = key => key.name || passkeyStore(key);
  const accountDay = time => {
    const day = new Date(time);
    return day.toLocaleDateString(tr('en-US', 'ja-JP'), { month: 'short', day: 'numeric', ...(day.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }) })
      .replace(/(\d)([年月日])/g, '$1\u2060$2').replace(/([年月])/g, '$1\u2060');
  };
  const passkeyFacts = key => {
    const day = key.created && accountDay(key.created);
    const device = key.device === 'Mac' ? tr('a Mac or iPad', 'Mac か iPad') : key.device === 'iOS' ? tr('an iPhone or iPad', 'iPhone か iPad') : key.device;
    return [day ? tr(`Added ${day}${device ? ' on ' + device : ''}`, `${day}に${device ? ' ' + device + ' で' : ''}追加`) : '', key.used ? tr('Last used ' + accountDay(key.used), '最終使用 ' + accountDay(key.used)) : '',
      key.synced === false ? tr('Not synced', '同期なし') : ''].filter(Boolean).join(tr(' · ', '・'));
  };
  // NIST SP 800-63B-4 の認証保証レベル（AAL）の目安。割り当ては本人の決定（2026-12-29）。同期できるパスキーは、AAL3 には使えない（2.3.2）。
  // 同期できるか分からないときは、低いほうの2にする。セキュリティキーは、作りとして同期しない
  const passkeyAal = key => key.synced === false || key.synced !== true && ['Security key', 'YubiKey'].includes(key.store) ? 3 : 2;
  // 外部のアカウントとパスワードは1。認証アプリのコードも聞くなら2。登録してあるか分からないときは undefined
  const baseAal = () => typeof accountPasskey !== 'boolean' ? undefined : accountTotp?.on && accountTotp.ready !== false ? 2 : 1;
  // パスワードの目安。オフか無いときは null（数えない）、あるか分からないときは undefined
  const passwordAal = () => accountGate === 'open' || accountPassword && accountGate !== 'shut' ? baseAal() : accountGate === 'shut' || accountPassword === false ? null : undefined;
  // セキュリティレベル。入れる方法のうち、いちばん弱いものに合わせる（2026-12-29 の本人の決定）。確かめられないときは undefined。
  // リカバリーコードは、認証ではなくアカウントの復旧なので数えない（4.2）
  const accountAal = () => {
    const { methods } = account.user, levels = [...methods.includes('passkey') ? [passwordAal()] : [], ...methods.some(method => method !== 'passkey') ? [baseAal()] : [], ...accountPasskeys.map(passkeyAal)].filter(level => level !== null);
    return levels.includes(1) ? 1 : typeof accountPasskey === 'boolean' && levels.length && !levels.includes(undefined) ? Math.min(...levels) : undefined;
  };
  const passkeyDetail = key => [key.sure === false ? tr('Not confirmed', '未確認') : '', key.name && key.store ? passkeyStore(key) : '', key.used ? tr('Last used ' + accountDay(key.used), '最終使用 ' + accountDay(key.used)) : ''].filter(Boolean).join(tr(' · ', '・'));
  const deviceName = ({ device, browser }) => {
    const place = device === 'Mac' ? tr('Mac or iPad', 'Mac か iPad') : device, app = browser === 'app' ? tr('MAGI app', 'MAGI アプリ') : browser;
    return place && app ? tr(`${app} on ${place}`, `${place} の ${app}`) : place || app || tr('Unknown device', '不明な端末');
  };

  let account = null, accountBusy = false, accountBusyValue = '', accountNote = '', accountNoteKind = 'info', accountNoteContact = false;
  let accountDeleting = false, accountView = 'manage', fromMagi = false, accountAppRef = '';
  let accountPasskey, accountPasskeyRemovable = false, accountGate = null, accountGateEnds = 0, accountGateTimer, accountGateTurn = 0, accountPassword, accountEmail = { ref: '', value: '' };
  let accountAdding; // 方法を足す前に要ること。open そのまま、confirm 本人確認、code 認証アプリのコード
  let accountAdds; // パスキーを作るページ（サーバー側）が使えるか。聞けないときは前に聞いたとおり、まだ聞けていなければ undefined。使えない間（false）は、Auth0 の画面が作らせてくれるときだけ足せる
  let accountTotp, accountCodesLeft = null, accountPasskeys = [], accountEmails = {}, accountMailable = false;
  let accountDevices, accountDevice = null, accountKeyDraft = null;
  let accountMail = null, accountApp = null, accountCodes = null, accountCodesFor = '', accountAppCode = '', accountHold = false, accountDraft = null;
  let accountQr = null, accountTip = null; // 投げ銭の実績を受け取る画面。at は looking 探している、form アドレスを聞く、got 付いている
  const accountTabs = (() => { try { return new BroadcastChannel('magi-tabs'); } catch (_) { return null; } })();
  accountTabs?.addEventListener('message', ({ data }) => {
    if (accountBusy || accountHold || !account || accountView === 'totp-saved' && accountCodes) return;
    if (data?.signedOut && account.user?.ref === data.signedOut || data?.account && account.user?.ref !== data.account) {
      refreshAccount().then(() => renderAccount(), () => {});
    }
  });

  function setNote(message, kind = 'info', contact = false) {
    accountNote = message || '';
    accountNoteKind = kind;
    accountNoteContact = !!contact;
  }

  const savedPasskey = () => { try { return JSON.parse(sessionStorage.getItem(accountKeyKey)); } catch (_) { return null; } };
  const savePasskey = key => { try { key ? sessionStorage.setItem(accountKeyKey, JSON.stringify(key)) : sessionStorage.removeItem(accountKeyKey); } catch (_) {} };
  const passwordless = () => { try { return accountPassword === false || accountPassword === undefined && !!account?.user && sessionStorage.getItem(accountBareKey) === account.user.ref; } catch (_) { return false; } };
  const keepMail = mail => {
    accountMail = mail;
    try { mail ? sessionStorage.setItem(accountMailKey, JSON.stringify({ ref: account.user.ref, to: mail.to, sentTo: mail.sentTo, until: mail.until })) : sessionStorage.removeItem(accountMailKey); } catch (_) {}
  };
  const keptMail = () => {
    try {
      const mail = JSON.parse(sessionStorage.getItem(accountMailKey));
      return mail && mail.ref === account?.user?.ref && mail.sentTo && mail.until > Date.now() ? { to: mail.sentTo, sentTo: mail.sentTo, until: mail.until, sent: true, code: '' } : null;
    } catch (_) { return null; }
  };
  const keepApp = app => {
    accountApp = app;
    try { app ? sessionStorage.setItem(accountAppKey, JSON.stringify({ ref: account.user.ref, until: app.until, at: app.at })) : sessionStorage.removeItem(accountAppKey); } catch (_) {}
  };
  const keptApp = () => { try { const app = JSON.parse(sessionStorage.getItem(accountAppKey)); return app && app.ref === account?.user?.ref && app.until > Date.now() ? app : null; } catch (_) { return null; } };

  const loadQr = () => accountQr ||= new Promise((done, failed) => {
    if (window.QRCore) return done(window.QRCore);
    const script = document.createElement('script');
    script.src = '/tools/qr-palette/qr-core.js?v=20260918_1';
    script.onload = () => window.QRCore ? done(window.QRCore) : failed();
    script.onerror = failed;
    document.head.append(script);
  }).catch(error => { accountQr = null; throw error; });

  function forgetAuth0() {
    accountDevices = undefined;
    accountPasskey = accountPassword = undefined;
    setGate(null);
    accountPasskeys = [];
    accountEmails = {};
    accountMailable = false;
    accountTotp = accountAdding = undefined; accountCodesLeft = null;
    accountEmail = { ref: '', value: '' };
  }
  const shutNote = () => tr('You now sign in with your passkey. Your password is off, and other devices were signed out.', 'これからはパスキーで入ります。パスワードはオフになり、ほかの端末はサインアウトしました。');
  function setGate(gate, left = 0) {
    clearTimeout(accountGateTimer);
    accountGate = gate;
    accountGateEnds = Date.now() + left;
    if (gate === 'open') accountGateTimer = setTimeout(() => {
      accountGate = 'shut';
      if (accountView === 'password-reset') accountView = 'password-settings';
      if (['manage', 'password-settings'].includes(accountView)) renderAccount();
    }, left);
  }

  function recordAccountAchievements(owner, entries) {
    if (!owner || account?.user?.ref !== owner || !entries.length) return;
    const key = ACH_KEY + '.' + owner;
    const base = account.user.achievements;
    const rec = { got: {}, parts: {} };
    const mergeFrom = src => {
      if (!src || typeof src !== 'object') return;
      if (src.got && typeof src.got === 'object' && !Array.isArray(src.got)) {
        for (const [k, v] of Object.entries(src.got)) if (!rec.got[k] && Number.isSafeInteger(v) && v > 0) rec.got[k] = v;
      }
      if (src.parts && typeof src.parts === 'object' && !Array.isArray(src.parts)) {
        for (const [k, list] of Object.entries(src.parts)) {
          if (rec.got[k] || !Array.isArray(list)) continue;
          rec.parts[k] = [...new Set([...(rec.parts[k] || []), ...list.filter(v => typeof v === 'string')])];
        }
      }
    };
    mergeFrom(base);
    if (!embedded) try { mergeFrom(JSON.parse(localStorage.getItem(key) || 'null')); } catch (_) {}
    let changed = false;
    for (const [id, part] of entries) {
      if (part) {
        if (!rec.got[id]) {
          const list = rec.parts[id] || [];
          if (!list.includes(part)) { rec.parts[id] = [...list, part]; changed = true; }
        }
      } else if (!rec.got[id]) {
        rec.got[id] = Date.now();
        delete rec.parts[id];
        changed = true;
      }
    }
    if (!changed) return;
    if (!embedded) try { localStorage.setItem(key, JSON.stringify({ ...rec, saved: false })); } catch (_) {}
    if (base !== undefined) {
      accountRequest('POST', 'achievements', rec, false, { keepalive: true }).then(({ achievements }) => {
        if (account?.user?.ref !== owner || !achievements) return;
        account.user.achievements = achievements;
        if (!embedded) try { localStorage.setItem(key, JSON.stringify({ ...achievements, saved: true })); } catch (_) {}
      }).catch(() => {});
    }
  }

  function clearAccountAchievements(owner, deleted = false) {
    try {
      const key = ACH_KEY + '.' + owner;
      if (deleted) localStorage.removeItem(key);
      else {
        const stored = JSON.parse(localStorage.getItem(key) || 'null');
        if (stored?.saved) localStorage.removeItem(key);
      }
      if (localStorage.getItem(ACH_KEY + '.owner') === owner) localStorage.removeItem(ACH_KEY + '.owner');
    } catch (_) {}
  }

  function markSyncLeft(owner, deleted = false) {
    try {
      const raw = localStorage.getItem('magi_sync_v1');
      if (!raw) return;
      const state = JSON.parse(raw);
      if (!state || state.v !== 1) return;
      if (deleted) {
        state.on = false;
        delete state.left;
      } else if (state.owner === owner) {
        state.on = false;
        state.left = true;
      }
      localStorage.setItem('magi_sync_v1', JSON.stringify(state));
    } catch (_) {}
  }

  async function accountRequest(method, path, body, retried = false, { keepalive = false } = {}) {
    const ref = account?.user?.ref, text = body ? JSON.stringify(body) : undefined;
    const response = await fetch((embedded ? host : '') + '/user/api/' + path, {
      method, credentials: embedded ? 'include' : 'same-origin', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(30000), keepalive,
      headers: { ...(ref ? { 'X-ST-Account': ref } : {}), ...(body ? { 'Content-Type': 'application/json', ...(account?.csrf ? { 'X-ST-CSRF': account.csrf } : {}) } : {}) },
      body: text,
    });
    const data = await response.json().catch(() => null);
    if (response.ok && data) return data;
    if (data?.error === 'invalid_csrf' && !retried && (await refreshAccount()).user?.ref === ref) return accountRequest(method, path, body, true, { keepalive });
    const error = new Error(data?.error || 'http_' + response.status);
    error.code = data?.error;
    error.status = response.status;
    throw error;
  }

  function clearZen() {
    try { sessionStorage.removeItem('tk.zen'); } catch (_) {}
    dispatchEvent(new CustomEvent('tk-account-colors', { detail: document.documentElement.dataset.theme }));
  }

  // 再読み込みや認証からの戻りでは、前に表示していた利用者が分からない。
  // 描画前の印を、セッション取得後に本人（未サインインならゲスト）の選択と照合する。
  function checkZen(user) {
    if (!document.documentElement.hasAttribute('data-zen')) return;
    try {
      if (sessionStorage.getItem('tk.meditation.v1.' + (user?.ref || 'guest') + '.zen') === '1') return;
    } catch (_) {}
    clearZen();
  }

  function accountSignedOut() {
    if (embedded) { closePanel('close', { why: 'session' }); return; }
    clearZen();
    account = { ...(account || {}), user: null };
    accountDeleting = false;
    accountView = 'signin';
    setNote(tr('You were signed out. Sign in again to continue.', 'サインインの期限が切れました。続けるにはもう一度サインインしてください。'), 'error');
    renderAccount(true);
  }

  // トップページや MAGI で、つながらないままサインアウトした（ACCOUNT_LOGOUT の accountFinishGone と同じ）。残りを終わらせ、サインインしていないものとして見せる
  async function accountFinishGone(current) {
    const key = 'tk.account.gone';
    let gone = null;
    try { gone = localStorage.getItem(key); } catch (_) {}
    if (gone === null) return current;
    if (current.user?.ref === gone) {
      clearZen();
      const before = account;
      account = current;
      const sent = accountRequest('POST', 'logout', { all: false }, true);
      account = before;
      try { await sent; } catch (error) { if (error.status !== 401) return { ...current, user: null }; }
      current = { ...current, user: null };
    }
    if (localStorage.getItem(key) === gone) localStorage.removeItem(key);
    return current;
  }
  async function refreshAccount() {
    const before = account;
    const current = await accountFinishGone(await accountRequest('GET', 'session'));
    if (account !== before) return account;
    if (current.ended || current.why === 'safety' || (before?.user && before.user.ref !== current.user?.ref)) clearZen();
    else if (!embedded) checkZen(current.user);
    if (before && before.user?.ref !== current.user?.ref) {
      accountDeleting = false; panelContinue = null;
      forgetAuth0(); keepMail(null); keepApp(null); accountCodes = null; accountAppCode = ''; accountKeyDraft = null; accountDraft = null; accountTip = null; keepTip(null);
      setNote('');
      accountView = current.user ? 'manage' : 'signin';
    } else if (String(before?.user?.methods) !== String(current.user?.methods)) forgetAuth0();
    account = current;
    if (embedded && current.user?.ref !== panelOwner && !(accountDeleting === 'sent' && !current.user)) {
      // 理由はサーバーが1回しか返さないので、トップに渡して知らせてもらう
      closePanel('close', { why: current.ended ? 'ended' : current.why === 'safety' ? 'safety' : 'session' });
      throw new Error('account_changed');
    }
    if (current.ended) setNote(tr('The password was changed, so you were signed out. Sign in again.', 'パスワードが変更されたため、サインアウトしました。もう一度サインインしてください。'), 'info');
    else if (current.why === 'safety') setNote(tr('You were signed out for security. Sign in again.', '安全のため、サインアウトしました。もう一度サインインしてください。'), 'info');
    return account;
  }

  async function askPasskey() {
    const owner = account.user.ref, turn = ++accountGateTurn;
    accountPasskey = 'asking';
    const { passkey, removable, password, email, passkeys, emails, mail, gate, left, closed, totp, codes, adding, adds } = await accountRequest('GET', 'passkey').catch(() => ({}));
    if (account?.user?.ref !== owner) return;
    if (typeof email === 'string') accountEmail = { ref: owner, value: email };
    if (closed) setNote([accountNote, shutNote()].filter(Boolean).join(' '), accountNoteKind === 'error' ? 'error' : 'info', accountNoteContact);
    if (turn === accountGateTurn) setGate(gate || null, left);
    accountPasskeys = Array.isArray(passkeys) ? passkeys : [];
    accountEmails = emails || {};
    accountMailable = !!mail;
    accountTotp = totp || null;
    accountCodesLeft = codes ?? null;
    accountAdding = adding;
    if (passkey !== undefined) accountAdds = !!adds;
    accountPasskey = passkey ?? null;
    accountPasskeyRemovable = !!removable;
    accountPassword = password;
    const earned = [];
    if (accountTotp?.on) earned.push(['app', 'on']);
    const own = accountPasskeys.filter(key => key.sure !== false); // 未確認のものは、本人のものか分からないので数えない
    if (own.length > 1) earned.push(['dup', 'on']);
    if (own.length === accountPasskeys.length && accountAal() === 3) earned.push(['aal', 'on']);
    recordAccountAchievements(owner, earned);
    renderAccount();
    paintEmail();
  }

  function paintEmail() {
    const value = accountEmail.ref === account?.user?.ref ? accountEmail.value : '';
    for (const item of accountOptions.querySelectorAll('[data-value="email"], .account-email-guide')) item.hidden = !accountMailable;
    for (const place of accountOptions.querySelectorAll('.account-email')) {
      place.textContent = value;
      (place.closest('.account-field') || place).hidden = !value;
    }
  }

  async function askDevices() {
    const owner = account.user.ref, asking = accountDevices = 'asking';
    const { devices } = await accountRequest('GET', 'devices').catch(error => { if (error.status === 401 && account?.user?.ref === owner) accountSignedOut(); return {}; });
    if (account?.user?.ref !== owner || accountDevices !== asking) return;
    accountDevices = Array.isArray(devices) ? devices : null;
    renderAccount();
  }
  const showDevices = focusKey => { accountDevices = undefined; showAccountView('devices', focusKey); };
  const accountSignOutDevices = id => accountAction(async () => {
    const owner = account.user.ref;
    try { await accountRequest('POST', 'devices/sign-out', id ? { id } : { others: true }); }
    finally { accountDevices = undefined; if (account?.user?.ref === owner) accountView = 'devices'; }
    if (account?.user?.ref === owner) setNote(tr('Signed out.', 'サインアウトしました。'), 'info');
  });

  const accountInitial = () => (Array.from((account.user.name || '').trim())[0] || '•').toUpperCase();
  function paintAvatar(avatar, icon = account.user.icon, old = avatar.firstElementChild) {
    if (!icon) { avatar.textContent = accountInitial(); return; }
    avatar.replaceChildren(old?.src === icon ? old : Object.assign(new Image(), { alt: '', src: icon }));
  }
  async function accountImage(file) {
    const image = new Image(), url = URL.createObjectURL(file);
    try {
      image.src = url;
      await image.decode();
      if (!image.naturalWidth || !image.naturalHeight) throw new Error('icon_empty');
      image.alt = '';
      return image;
    } finally { URL.revokeObjectURL(url); }
  }
  function accountIcon({ image, zoom, x, y }) {
    const { naturalWidth: width, naturalHeight: height } = image, side = Math.min(width, height) / zoom, size = 192;
    const canvas = document.createElement('canvas'), draw = canvas.getContext('2d');
    canvas.width = canvas.height = size;
    draw.imageSmoothingQuality = 'high';
    const paint = () => draw.drawImage(image, (width - side) / 2 - x * side, (height - side) / 2 - y * side, side, side, 0, 0, size, size);
    paint();
    for (const [type, quality] of [['image/webp', .86], ['image/webp', .7], ['image/jpeg', .86], ['image/jpeg', .7], ['image/jpeg', .5]]) {
      if (type === 'image/jpeg') { draw.fillStyle = '#fff'; draw.fillRect(0, 0, size, size); paint(); }
      const data = canvas.toDataURL(type, quality);
      if (data.startsWith(`data:${type};`) && data.length <= 24000) return data;
    }
    throw new Error('icon_too_large');
  }

  async function accountStart(intent, method, more, buttonValue = '') {
    if (accountBusy) return;
    accountBusy = true; accountBusyValue = buttonValue; setNote(''); renderAccount();
    try { passwordless() ? sessionStorage.setItem(accountBareKey, account.user.ref) : sessionStorage.removeItem(accountBareKey); } catch (_) {}
    try {
      if (!account?.user) await refreshAccount(); // 終わっていないサインアウトを、先に終わらせる
      if (localStorage.getItem('tk.account.gone') !== null) throw new Error('sign_out_pending');
      if (embedded && !await prepare()) {
        accountBusy = false; accountBusyValue = ''; renderAccount(true, buttonValue);
        return;
      }
      const body = { intent, method, page: embedded ? 'panel' : 'account', lang: currentLang, ...more };
      if (intent === 'passkey') {
        const { theme, accent } = document.documentElement.dataset;
        Object.assign(body, { theme, accent });
      }
      const { url } = await accountRequest('POST', 'login', body);
      try {
        sessionStorage.setItem(accountFlowKey, String(Date.now()));
        if (fromMagi) sessionStorage.setItem(accountManageKey, accountAppRef || '1');
        else sessionStorage.removeItem(accountManageKey);
        if (intent === 'login' || intent === 'signup') {
          sessionStorage.setItem(accountStartKey, String(Date.now()));
          if (method) sessionStorage.setItem(accountPendingMethodKey, method);
        }
      } catch (_) {}
      if (embedded) {
        const destination = new URL(url);
        if (destination.origin !== 'https://auth.tk.st' || destination.pathname !== '/authorize') throw new Error('invalid_destination');
        // Auth0 の URL・state は親の JavaScript に渡さない。
        let blocked = false;
        try { top.location.href = destination.href; } catch (_) { blocked = true; }
        // iframe からの移動は、ブラウザに黙って止められることがある（操作から時間がたったとき）。止められたのか遅いだけなのかは分からないので、しばらく待ってから出口を出す
        const showContinue = () => {
          panelJumpTimer = 0;
          if (panelClosing) return;
          // 別のタブを見ている間に出しそびれると、ボタンが押せないまま残る。戻るまで待つ
          if (document.visibilityState === 'hidden') { panelJumpTimer = setTimeout(showContinue, 1000); return; }
          accountBusy = false; accountBusyValue = '';
          panelContinue = { href: destination.href, back: accountView };
          accountView = 'panel-continue';
          renderAccount(true, 'panel-continue');
        };
        if (blocked) showContinue();
        else {
          clearTimeout(panelJumpTimer);
          panelJumpTimer = setTimeout(showContinue, 6000);
        }
      } else location.assign(url);
    } catch (error) {
      if (embedded) signal('abort');
      accountBusy = false; accountBusyValue = '';
      if (error.status === 401) accountSignedOut();
      else if (['confirm_required', 'code_required'].includes(error.code)) {
        // 画面を開いてから時間がたったか、ほかの画面で認証アプリを登録した。要るものに合わせて、同じ画面を出し直す
        accountAdding = error.code === 'code_required' ? 'code' : 'confirm'; accountAppCode = '';
        accountView = accountView.replace(/^confirm-add-/, 'add-');
        if (intent === 'passkey') accountView = 'passkey';
        if (intent === 'link' && accountView === 'manage') accountView = 'add-' + method;
        setNote(accountAdding === 'code' ? tr('Enter a code to continue.', '進むには、コードが要ります。') : tr('Confirm it’s you once more.', 'もう一度、本人確認をしてください。'), 'error');
      } else if (['wrong_code', 'too_many_codes', 'too_many_recovery', 'codes_blocked'].includes(error.code)) return accountAppFailed(error, 'totp-proof');
      else if (error.status === 409) {
        forgetAuth0();
        await refreshAccount().catch(() => {});
        if (account?.user) { accountView = 'manage'; setNote(tr('Your account had changed, so this screen was refreshed.', 'アカウントの内容が変わったので、表示を更新しました。'), 'info'); }
      } else setNote(error.status === 429 ? tr('Too many attempts today. Try again tomorrow.', '今日の回数の上限に達しました。明日もう一度お試しください。')
        : tr('Could not open the sign-in page. Try again later.', 'サインインの画面を開けませんでした。時間をおいてお試しください。'), 'error');
      renderAccount();
    }
  }

  async function accountAction(work) {
    if (accountBusy) return;
    const owner = account?.user?.ref;
    accountBusy = true; renderAccount();
    try { await work(); }
    catch (error) {
      if (account?.user?.ref !== owner) return;
      if (error.status === 401) accountSignedOut();
      else setNote(tr('That did not finish. Try again later.', '完了しませんでした。時間をおいてお試しください。'), 'error');
    } finally { accountBusy = false; accountBusyValue = ''; renderAccount(); }
  }

  const accountCopy = (button, value) => (navigator.clipboard ? navigator.clipboard.writeText(value) : Promise.reject())
    .then(() => tr('Copied', 'コピーしました'), () => tr('Could not copy', 'コピーできませんでした'))
    .then(told => {
      const label = button.querySelector('.setting-name'), before = label.textContent;
      if (before === told) return;
      label.textContent = told;
      setTimeout(() => { label.textContent = before; }, 2000);
    });

  function accountAppFailed(error, focusKey) {
    if (error.status === 401) throw error;
    const fixable = {
      wrong_code: accountView === 'confirm-totp-add' ? tr('That code is not right. Enter the one shown now.', 'コードが違います。いま出ているコードを入れてください。') : tr('That code is wrong or already used. Enter the next one.', 'コードが違うか、使用済みです。次のコードを入れてください。'),
      codes_blocked: tr('Your recovery codes were turned off after too many wrong entries. Use the app code.', 'まちがいが続いたため、リカバリーコードを止めました。アプリのコードを入れてください。'),
      too_many_recovery: tr('Too many recovery codes were tried today. Try again tomorrow.', '今日はもう試せません。明日お試しください。'),
      too_many_codes: tr('Too many codes were tried today. Use a recovery code, or try again tomorrow.', '今日はもう試せません。リカバリーコードを使うか、明日お試しください。')
    }[error.code];
    if (fixable) { setNote(fixable, 'error'); accountBusy = false; renderAccount(true, focusKey); return; }
    forgetAuth0(); keepApp(null); accountAppCode = ''; accountView = 'manage';
    setNote(error.code === 'confirm_required' ? tr('Too much time passed. Start again.', '時間が切れました。もう一度やり直してください。')
      : error.status === 409 ? tr('Your account had changed, so this screen was refreshed.', 'アカウントの内容が変わったので、表示を更新しました。')
      : tr('That did not finish. Try again later.', '完了しませんでした。時間をおいてお試しください。'), error.status === 409 ? 'info' : 'error');
  }

  async function accountPair(code) {
    if (accountBusy) return;
    const owner = account.user.ref, change = typeof code === 'string', app = { code: '', at: accountTotp?.at ?? keptApp()?.at, until: Date.now() + 600000 };
    if (!change) accountApp = app;
    await accountAction(async () => {
      try { Object.assign(app, await accountRequest('POST', 'totp', change ? { code: code.trim() } : {})); }
      catch (error) { if (error.status === 401) throw error; if (account?.user?.ref === owner) accountAppFailed(error, 'totp-proof'); return; }
      if (account?.user?.ref !== owner || !change && accountApp !== app) return;
      await loadQr().then(core => { app.qr = core.encode(app.uri, { ec: 'M' }); }).catch(() => {});
      accountAppCode = ''; keepApp(app); accountView = 'confirm-totp-add'; setNote('');
    });
    if (accountApp === app && app.secret) renderAccount(true, coarsePointer.matches ? 'totp-copy' : 'totp-code');
  }

  async function accountReceive(path, body) {
    const owner = account.user.ref;
    accountHold = true;
    let codes;
    try { ({ codes } = await accountRequest('POST', path, body)); } finally { accountHold = false; }
    if (account?.user && account.user.ref !== owner) return;
    if (account?.user && path !== 'codes') recordAccountAchievements(owner, [['app', 'on']]);
    forgetAuth0(); keepApp(null); accountAppCode = '';
    if (!account?.user) { showToast(tr('Could not show your recovery codes. Make new ones from Manage account.', 'リカバリーコードを出せませんでした。「アカウントの管理」で作り直してください。')); return; }
    accountCodes = codes; accountCodesFor = path === 'codes' ? 'passkey' : 'app'; accountView = 'totp-saved'; setNote('');
  }

  const accountVerifyApp = app => accountAction(async () => {
    try { await accountReceive('totp/verify', { code: app.code }); }
    catch (error) {
      const lost = !error.status || error.status >= 500;
      if (lost) app.lost = true;
      else if (!app.lost || error.code !== 'confirm_required') return accountAppFailed(error, 'totp-code');
      const now = (await accountRequest('GET', 'passkey').catch(() => ({}))).totp;
      if (accountApp !== app) return;
      const added = now?.on && now.at !== app.at;
      if (!lost && !added) return accountAppFailed(error, 'totp-code');
      if (added) { forgetAuth0(); keepApp(null); accountView = 'totp'; setNote(tr('Your app was added, but your recovery codes could not be shown. Make new ones.', '登録できましたが、リカバリーコードを出せませんでした。作り直してください。'), 'error'); return; }
      setNote(tr('That did not finish. Enter the code again.', '完了しませんでした。もう一度コードを入れてください。'), 'error'); accountBusy = false; renderAccount(true, 'totp-code');
    }
  });

  const accountNewCodes = code => accountAction(async () => {
    try { await accountReceive('totp/codes', { code: code.trim() }); }
    catch (error) {
      if (error.status === 401) throw error;
      if (error.status) { accountAppFailed(error, 'totp-proof'); return; }
      forgetAuth0(); accountAppCode = ''; accountView = 'totp'; setNote(tr('The connection was lost. Make new recovery codes again.', '通信が切れました。リカバリーコードを、もう一度作り直してください。'), 'error');
    }
  });

  const accountMakeCodes = () => accountAction(async () => {
    const owner = account.user.ref;
    try { await accountReceive('codes', {}); }
    catch (error) {
      if (error.status === 401) throw error;
      if (account?.user?.ref !== owner) return;
      forgetAuth0(); accountView = 'manage';
      setNote(!error.status ? tr('The connection was lost. Make a new recovery code again.', '通信が切れました。リカバリーコードを、もう一度作り直してください。')
        : error.code === 'confirm_required' ? tr('Too much time passed. Start again.', '時間が切れました。もう一度やり直してください。')
        : error.status === 409 ? tr('Your account had changed, so this screen was refreshed.', 'アカウントの内容が変わったので、表示を更新しました。')
        : tr('That did not finish. Try again later.', '完了しませんでした。時間をおいてお試しください。'), error.status === 409 ? 'info' : 'error');
    }
  });

  const accountRemoveApp = code => accountAction(async () => {
    const owner = account.user.ref;
    let codes;
    accountHold = true;
    try { ({ codes } = await accountRequest('POST', 'totp/remove', { code: code.trim() })); }
    catch (error) {
      if (error.status === 401) throw error;
      if (!error.status) {
        const now = await accountRequest('GET', 'passkey').catch(() => ({}));
        if (account?.user?.ref !== owner) return;
        if (now.totp?.on === false) { forgetAuth0(); accountAppCode = ''; accountView = 'manage'; setNote(tr('Your authenticator app was removed.', '認証アプリを外しました。'), 'info'); showNextCode(null, now); return; }
      }
      if (account?.user?.ref === owner) accountAppFailed(error, 'totp-proof');
      else forgetAuth0();
      return;
    } finally { accountHold = false; }
    if (account?.user?.ref !== owner) return;
    forgetAuth0(); accountAppCode = ''; accountView = 'manage'; setNote(tr('Your authenticator app was removed.', '認証アプリを外しました。'), 'info'); showNextCode(codes);
  });

  const removedNotes = () => ({
    unlinked: tr('Sign-in method removed.', 'サインインの方法を外しました。'),
    'passkey-removed': tr('Passkey removed. Delete it from your device too.', 'パスキーを外しました。端末に残っている分も消してください。'),
    'unlinked-pending': tr('Sign-in method removed. Its record at Auth0 will be deleted automatically later.', 'サインインの方法を外しました。Auth0 に残った登録は、あとで自動で消します。')
  });
  const keptNotes = () => ({
    'too-new': tr('You can’t confirm with a method added in the last 7 days. Use an older one.', '追加して7日以内の方法では確認できません。前からある方法を使ってください。'),
    'passkey-kept': tr('Could not remove your passkey. Try again later.', 'パスキーを外せませんでした。時間をおいてお試しください。'),
    'last-method': tr('Not removed. It is your only way to sign in.', 'ほかに入る方法が無いので、外していません。')
  });

  async function accountSetPassword(open) {
    const owner = account.user.ref;
    let gate, left;
    try { ({ gate, left } = await accountRequest('POST', 'password', { open })); }
    catch (error) {
      if (error.status === 401) throw error;
      if (!error.status) ({ gate, left } = await accountRequest('GET', 'passkey').catch(() => ({})));
      else if (error.code === 'confirm_required') gate = 'again';
    }
    if (account?.user?.ref !== owner) return;
    const done = gate === (open ? 'open' : 'shut');
    accountView = !done ? 'manage' : open && passwordless() ? 'password-reset' : 'password-settings'; // 無い人は、そのまま決める画面へ
    accountGateTurn++;
    if (done) setGate(gate, left); else forgetAuth0();
    setNote(done ? open ? passwordless() ? '' : tr('Your password is on for 1 hour.', '1時間だけ、パスワードでも入れます。') : tr('Your password is off, and your other devices were signed out.', 'パスワードをオフにし、ほかの端末をサインアウトしました。')
      : gate === 'again' ? tr('This confirmation is no longer valid. Start again.', '本人確認が使えなくなりました。もう一度やり直してください。') : tr('That did not finish. Try again later.', '完了しませんでした。時間をおいてお試しください。'), done ? 'info' : 'error');
  }

  async function accountMailPassword() {
    const owner = account.user.ref, email = accountEmails.passkey;
    let failed = '';
    try { if ((await accountRequest('POST', 'password/mail', {})).unsure) failed = 'unsure'; }
    catch (error) {
      if (error.status === 401) throw error;
      failed = error.status ? error.code || 'failed' : 'unsure';
      if (error.status === 409 && failed !== 'password_off') {
        await refreshAccount().catch(() => {});
        if (account?.user?.ref === owner) { forgetAuth0(); accountView = 'manage'; setNote(tr('Your account had changed, so this screen was refreshed.', 'アカウントの内容が変わったので、表示を更新しました。'), 'info'); }
        return;
      }
    }
    if (account?.user?.ref !== owner) return;
    accountView = 'password-settings';
    if (failed === 'password_off') setGate('shut');
    setNote(failed === 'password_off' ? tr('Turn your password on first.', '先にパスワードをオンにしてください。')
      : failed === 'too_many_mails' ? tr('No more emails today. Use the last one, or try again tomorrow.', '今日はもう送れません。最後に届いたメールを使うか、明日お試しください。')
      : failed === 'unsure' ? tr('The email may not have been sent. If it does not arrive, try again.', 'メールを送れなかったかもしれません。届かなければ、もう一度お試しください。')
      : failed ? tr('The email could not be sent. Try again later.', 'メールを送れませんでした。時間をおいてお試しください。')
      : email ? tr(`Email sent to ${email}. Open its link to set your password.`, `${email} にメールを送りました。リンクからパスワードを決めてください。`)
      : tr('Email sent. Open its link to set your password.', 'メールを送りました。リンクからパスワードを決めてください。'), failed ? 'error' : 'info');
  }

  // パスキーか認証アプリを外して、前のリカバリーコードが消えたあと。代わりの1つがあれば見せ（何が済んだかの知らせは、同じ画面に残す）、見せられなければ、次にどうなるかを知らせに足す。
  // codes は返事。返事が届かなかったときは、見直した状態（now）で、見せていないコードが残ったかを見分ける
  function showNextCode(codes, now, sure = true) {
    if (codes?.length) { accountCodes = codes; accountCodesFor = 'passkey'; accountView = 'totp-saved'; return; }
    const mine = now?.passkey && !now.totp?.on;
    if (mine && now.codes > 0) setNote(accountNote + (sure ? tr(' Your recovery code changed but could not be shown. Make a new one below.', 'リカバリーコードが替わりましたが、表示できませんでした。「リカバリーコードを作り直す」から作ってください。')
      : tr(' Your saved recovery code may no longer work. Make a new one below.', '保存したリカバリーコードは、使えなくなっていることがあります。「リカバリーコードを作り直す」から作ってください。')), accountNoteKind);
    else if (codes || mine && now.codes === 0) setNote(accountNote + tr(' Any old recovery code no longer works. You get a new one the next time you sign in with a passkey.', '前のリカバリーコードがあれば、もう使えません。新しいコードは、次にパスキーで入ったときに出ます。'), accountNoteKind);
  }

  async function accountRemove() {
    const owner = account.user.ref, what = accountView.slice('confirm-'.length), key = accountView === 'confirm-passkey-remove' ? savedPasskey() : null, again = tr('This confirmation is no longer valid. Start again.', '本人確認が使えなくなりました。もう一度やり直してください。');
    let result = '', codes, now;
    accountHold = true; // コードを見せるまで、画面を離れさせない
    try { ({ result, codes } = await accountRequest('POST', 'remove', { what: key?.id ? what + '-' + key.id : what })); }
    catch (error) {
      if (error.status === 401) throw error;
      if (!error.status) result = what === 'passkey-remove'
        ? await accountRequest('GET', 'passkey').then(state => { now = state; const { passkey, passkeys } = state; return (key?.id && passkeys ? !passkeys.some(one => one.id === key.id) : passkey === false) && 'passkey-removed'; })
        : !(await refreshAccount()).user?.methods.some(method => what === 'unlink-' + method) && 'unlinked';
      if (!result && error.code !== 'confirm_required') result = 'unfinished';
    } finally { if (!codes?.length) accountHold = false; }
    savePasskey(null);
    await refreshAccount().catch(() => {});
    accountHold = false;
    if (account?.user?.ref !== owner) return;
    accountView = 'manage';
    forgetAuth0();
    const ok = hasOwn(removedNotes(), result);
    setNote({ ...removedNotes(), ...keptNotes(), unfinished: tr('That did not finish. Start again.', '完了しませんでした。もう一度やり直してください。') }[result] || again, ok ? 'info' : 'error');
    if (what === 'passkey-remove') showNextCode(codes, now, ok);
  }

  async function accountDelete() {
    const owner = account?.user?.ref;
    if (!owner) return;
    const done = pending => {
      try {
        for (const key of ['tk.meditation.v1.' + owner, 'tk.meditation.v1.' + owner + '.zen', 'tk.meditation.v1.' + owner + '.mode']) sessionStorage.removeItem(key);
      } catch (_) {}
      clearAccountAchievements(owner, true);
      if (account?.user && account.user.ref !== owner) return;
      clearZen();
      markSyncLeft(owner, true);
      safeSet(accountLastMethodKey, null);
      if (embedded) {
        closePanel('deleted', { pending: !!pending });
        account = { ...account, user: null }; accountDeleting = false;
        return;
      }
      accountTabs?.postMessage({ signedOut: owner });
      account = { ...account, user: null }; accountDeleting = false; accountView = 'signin';
      setNote(pending ? tr('Your account data was deleted. Removing your sign-in from the sign-in service (Auth0) has not finished and will be retried automatically. Chats on this device are kept.',
          'アカウントのデータを削除しました。サインインに使う外部サービス（Auth0）の登録はまだ残っていて、自動でもう一度削除します。この端末の会話は残っています。')
        : tr('Your account was deleted. Chats on this device are kept.', 'アカウントを削除しました。この端末の会話は残っています。'), 'info');
    };
    const sent = accountDeleting === 'sent';
    try {
      accountDeleting = 'sent';
      done((await accountRequest('POST', 'delete', {})).pending);
    } catch (error) {
      if (!error.status && !(await refreshAccount()).user || sent && error.status === 401) return done(false);
      if (error.code !== 'confirm_required') throw error;
      accountDeleting = false; accountView = 'manage';
      setNote(tr('The confirmation has expired, so nothing was deleted. Choose Delete account again.', '本人確認の期限が切れたので、何も削除していません。もう一度「アカウントを削除」を選んでください。'), 'error');
    }
  }

  // 履歴の保存・同期を担当する画面で、ほかの入口と同じ手順でサインアウトする。
  function accountSignOut(all = false) {
    if (accountBusy || !account?.user) return;
    if (embedded) { closePanel('logout', { all }); return; }
    accountBusy = true;
    // サインインが先に終わっていると、トップページではだれのものか分からないので、最後に分かっていた状態も渡す（写真は大きいので除く）
    const { icon, ...user } = account.user;
    // 管理画面を開く前に控えた書きかけと添付は、サインアウトでは残さない（トップが先に入力欄へ戻すと、次の人に見える）
    try { sessionStorage.removeItem('tk.signin.kept'); } catch (_) {}
    try {
      sessionStorage.setItem('tk.logout', JSON.stringify({ owner: user.ref, at: Date.now(), all, user }));
    } catch (_) {
      accountBusy = false;
      setNote(tr('That did not finish. Try again later.', '完了しませんでした。時間をおいてお試しください。'), 'error');
      renderAccount();
      return;
    }
    clearZen();
    setNote(tr('Signing out…', 'サインアウトしています…'), 'info');
    renderAccount();
    location.assign('/#account=sign-out');
  }

  // 足す方法。メールアドレスの登録は、パスワードとパスキーの2つの入口があるので、押したほうを覚えておく
  const addingMethod = () => /^(?:confirm-)?add-([a-z]+)$/.exec(accountView)?.[1] || '';
  const accountUnsaved = () => !!accountMail?.to && !accountBusy && accountView === 'confirm-email'
    || !!accountApp?.secret && !accountBusy && accountView === 'confirm-totp-add'
    || !!accountKeyDraft && !accountBusy && accountView === 'passkey-edit' && accountKeyDraft.name.trim() !== accountKeyDraft.first
    || !!accountDraft && !accountBusy && ['profile', 'photo'].includes(accountView) && (!!accountDraft.crop || accountDraft.name.trim() !== accountDraft.first || accountDraft.icon !== accountDraft.firstIcon || !!accountDraft.loading);
  const accountLeave = () => accountHold ? false : accountCodes && accountView === 'totp-saved'
    ? confirm(tr('Did you save your recovery codes? They can’t be shown again.', 'リカバリーコードを保存しましたか？閉じると、もう一度は出せません。'))
    : !accountUnsaved() || confirmDiscard();

  let leavingConfirmed = false;
  homeLink.addEventListener('click', event => {
    if (embedded) {
      event.preventDefault();
      leavePanel().then(ok => { if (ok) { keepApp(null); keepMail(null); closePanel('close'); } });
      return;
    }
    if (accountBusy || !accountLeave()) { event.preventDefault(); return; }
    leavingConfirmed = true;
    setTimeout(() => { leavingConfirmed = false; }, 1000);
  });

  document.addEventListener('keydown', event => {
    if (document.querySelector('dialog[open]') || event.key !== 'Escape' || event.defaultPrevented || isImeKey(event)) return;
    event.preventDefault();
    homeLink.click();
  });
  const backdrop = document.querySelector('.acc-main');
  let outside = false;
  backdrop.addEventListener('pointerdown', event => { outside = event.target === backdrop && event.button === 0; });
  backdrop.addEventListener('pointercancel', () => { outside = false; });
  backdrop.addEventListener('click', event => {
    if (outside && event.target === backdrop) homeLink.click();
    outside = false;
  });

  window.addEventListener('beforeunload', event => {
    if (leavingConfirmed) return;
    if (accountHold || (accountCodes && accountView === 'totp-saved') || accountUnsaved()) {
      event.preventDefault();
      event.returnValue = '';
    }
  });

  // 投げ銭の実績（/account/#tip。Ko-fi のお礼の文と、特定商取引法に基づく表記から来る）。サインインの方法のアドレスか GitHub で見つかれば、何も聞かずに付ける
  const tipNeeded = () => { try { return sessionStorage.getItem(accountTipKey) === '1'; } catch (_) { return false; } };
  const tipSignIn = () => tr('Sign in to get the achievement for your tip.', 'サインインすると、投げ銭の実績を受け取れます。');
  const needTip = on => { try { on ? sessionStorage.setItem(accountTipKey, '1') : sessionStorage.removeItem(accountTipKey); } catch (_) {} };
  // コードを送ったあと。メールのアプリを見に行く間にページが読み直されても、コードを入れるところから続ける
  const keepTip = tip => { try { tip ? sessionStorage.setItem(accountTipKey + '.sent', JSON.stringify({ ref: account.user.ref, to: tip.to, until: tip.until })) : sessionStorage.removeItem(accountTipKey + '.sent'); } catch (_) {} };
  const keptTip = () => {
    try {
      const tip = JSON.parse(sessionStorage.getItem(accountTipKey + '.sent'));
      return tip && tip.ref === account?.user?.ref && tip.to && tip.until > Date.now() ? { at: 'form', to: tip.to, until: tip.until, code: '', sent: true } : null;
    } catch (_) { return null; }
  };
  async function openTip() {
    const tip = accountTip = { at: 'looking', to: '', code: '', sent: false }, owner = account.user.ref;
    needTip(false); keepTip(null); accountView = 'tip'; setNote('');
    let got = false, unsure = true;
    try { ({ got, unsure } = await accountRequest('POST', 'tip', {})); }
    catch (error) { if (error.status === 401 && account?.user?.ref === owner) { needTip(true); accountSignedOut(); return; } }
    if (accountTip !== tip) return;
    tip.at = got ? 'got' : 'form';
    if (unsure && accountView === 'tip') setNote(tr('We could not check your account right now. Try again later.', 'いまは、アカウントの投げ銭を確かめられませんでした。時間をおいてお試しください。'), 'error');
    if (accountView === 'tip') renderAccount(true, got ? 'tip-see' : 'tip-to');
  }

  function showAccountView(view, focusKey = accountView) {
    accountView = view;
    setNote('');
    renderAccount(true, focusKey);
  }

  function contactLink() {
    const a = document.createElement('a');
    a.href = (embedded ? host : '') + '/contact/';
    if (embedded) { a.target = '_blank'; a.rel = 'noopener'; }
    a.textContent = tr('Contact us', 'お問い合わせページへ');
    return a;
  }
  function appendNote(name) {
    if (!accountNote) return;
    const p = document.createElement('p');
    p.className = name + (accountNoteKind === 'error' ? ' is-error' : '');
    p.setAttribute('role', accountNoteKind === 'error' ? 'alert' : 'status');
    p.textContent = accountNote;
    if (accountNoteContact) p.append(' ', contactLink());
    accountOptions.append(p);
    return p;
  }

  function accountHelp(container, linking = false) {
    const details = document.createElement('details'), summary = document.createElement('summary');
    details.className = 'account-help';
    summary.textContent = linking ? tr('Used this email before?', '以前にこのアドレスで登録した場合') : tr('Trouble signing in?', 'サインインできない場合');
    details.append(summary);
    for (const message of linking ? [
      tr('On the sign-up page, choose Sign in. If your passkey is on your phone, choose another device and scan the QR code. You can also sign in with your password and create a passkey here later.', '新規登録画面が出たら「サインイン」を選びます。スマホに保存したパスキーを使うには、別の端末を選び、スマホでQRコードを読み取ります。パスワードで接続してから、ここでパスキーを作ることもできます。'),
      tr('Lost your passkey? Choose “Can’t sign in to your account?” to set a password if needed. You may also need a recovery code. If the method belongs to another account, the two accounts stay separate.', 'パスキーを失くしてパスワードもない場合は「アカウントにサインインできませんか？」からパスワードを設定します。リカバリーコードが必要な場合もあります。別のアカウントの登録は統合されません。')
    ] : [
      tr('Use the same provider as before. Another method may create a separate account.', '前回と同じ方法をお試しください。別の方法では新しいアカウントが作られる場合があります。'),
      tr('Can’t use your passkey? Try another device that has it or a linked sign-in method. You can also continue with your password and use a recovery code. No password? Set one from “Can’t sign in to your account?”.', 'パスキーが使えないときは、保存した別の端末か、連携済みの方法でお試しください。パスワードで進むと、リカバリーコードも使えます。パスワードが無いか忘れたときは、「アカウントにサインインできませんか？」から決められます。'),
      tr('For a missing email, check spam and your address. Without your authenticator, use a recovery code.', 'メールが届かない場合は宛先と迷惑メールを確認してください。認証アプリが使えないときはリカバリーコードを使えます。')
    ]) {
      const p = document.createElement('p'); p.textContent = message; details.append(p);
    }
    if (linking) details.append(contactLink());
    container.append(details);
  }
  function renderAccount(opened = false, focusKey = '', force = false) {
    if (panelClosing) return;
    const user = account?.user, owner = user?.ref;
    if (accountView !== 'panel-continue') panelContinue = null;
    if (accountView === 'panel-continue' && (!user || !panelContinue)) accountView = user ? 'manage' : 'signin';
    if (accountView === 'password-settings' && !user?.methods.includes('passkey')) accountView = 'manage';
    const linked = user?.methods.find(method => accountView === 'method-' + method);
    if (accountView.startsWith('method-') && !linked) accountView = 'manage';
    if (accountView === 'tip' && (!user || !accountTip)) accountView = user ? 'manage' : 'signin';
    if (!force && ['profile', 'photo', 'confirm-email', 'tip', 'passkey-edit', 'confirm-totp-add', 'totp-change', 'totp-codes', 'totp-remove', 'totp-saved'].concat(accountAdding === 'code' ? ['passkey', 'add-' + addingMethod()] : []).includes(accountView) && user && !opened && !accountBusy && accountOptions.querySelector('#account-name:enabled, .account-crop, .account-input:enabled, .account-codes')) return;
    const refocus = opened || accountOptions.contains(document.activeElement), focus = focusKey || (refocus ? document.activeElement?.dataset?.value : null);
    const removing = user?.methods.find(method => accountView === 'confirm-unlink-' + method), confirmed = accountView.startsWith('confirm-');
    const adding = user && hasOwn(ACCOUNT_METHODS, addingMethod()) ? addingMethod() : '', coding = !!user && !confirmed && accountAdding === 'code' && (!!adding || accountView === 'passkey' && (accountAdds !== false || !accountPasskeys.length));
    const confirming = user && !coding && (accountDeleting || removing || adding || ['panel-continue', 'password-reset', 'passkey', 'confirm-passkey-remove', 'confirm-password-open', 'confirm-codes', 'device-out', 'devices-out', 'all-out'].includes(accountView));
    const managing = !!user && !confirming && (!!linked || ['manage', 'password-settings', 'totp', 'devices'].includes(accountView));
    const adjusting = !!user && !confirming && accountView === 'photo' && !!accountDraft?.crop;
    const mailing = !!user && !confirming && accountView === 'confirm-email', tipping = !!user && !confirming && accountView === 'tip';
    const naming = !!user && !confirming && accountView === 'passkey-edit' && !!savedPasskey()?.id;
    const pairing = !!user && !confirming && accountView === 'confirm-totp-add', proving = coding || !!user && !confirming && ['totp-change', 'totp-codes', 'totp-remove'].includes(accountView), saving = !!user && !confirming && accountView === 'totp-saved' && !!accountCodes;
    const editing = adjusting || mailing || tipping || naming || pairing || proving || saving || !!user && !confirming && accountView === 'profile';

    panel.classList.toggle('managing', managing);
    backButton.hidden = !managing || accountView === 'manage';
    backButton.disabled = accountBusy;
    backButton.onclick = () => {
      if (!backButton.hidden && !accountBusy && account?.user?.ref === owner) showAccountView('manage', accountView);
    };
    if (opened && panel.dataset.view !== accountView) accountOptions.scrollTop = 0;
    panel.dataset.view = accountView;
    panel.classList.toggle('editing', editing);
    panel.classList.toggle('sign-in', !user);

    const oldImage = accountOptions.querySelector('.account-avatar img'), aalOpen = !!accountOptions.querySelector('.account-aal-info')?.open; // 描き直しても、開いた説明を閉じない
    accountOptions.replaceChildren();
    const title = value => { titleEl.textContent = value; };
    const text = (value, name) => { const p = document.createElement('p'); p.textContent = value; if (name) p.className = name; accountOptions.append(p); return p; };
    const note = name => appendNote(name);

    function row(value, label, run, state, icon) {
      const button = document.createElement('button');
      button.type = 'button'; button.dataset.value = value; button.disabled = accountBusy;
      button.innerHTML = (icon ? `<svg aria-hidden="true"><use href="#ic-${icon}" /></svg>` : '') + '<span class="setting-name"></span>' + (state === undefined ? '' : '<span class="setting-value"></span>');
      button.querySelector('.setting-name').textContent = label;
      if (state !== undefined) button.lastChild.textContent = state;
      if (accountBusy && accountBusyValue === value) {
        button.setAttribute('aria-busy', 'true');
        button.insertAdjacentHTML('beforeend', '<span class="account-spinner" aria-hidden="true"></span>');
      }
      button.addEventListener('click', () => {
        if (accountOptions.contains(button) && account?.user?.ref === owner) run();
      });
      accountOptions.append(button);
      return button;
    }

    const gateFact = () => accountGate === 'open' ? (until => tr(`On until ${until}`, `${until} までオン`))(new Date(accountGateEnds).toLocaleTimeString(currentLang, { hour: 'numeric', minute: '2-digit' })) : tr('Off', 'オフ');
    const passwordTitle = () => accountPassword ? tr('Change password', 'パスワードを変更') : passwordless() ? tr('Set a password', 'パスワードを決める') : tr('Set a new password', '新しいパスワードを決める');
    const removeTitle = () => passwordless() ? tr('Remove email', 'メールアドレスを外す') : tr('Remove password', 'パスワードを外す');
    const mailTo = () => accountEmail.ref === owner && accountEmails.passkey;
    const removableMethod = method => user.methods.includes(method) && account.enabled && account.deletable && user.methods.some(other => other !== method && accountOffered().includes(other));
    // 方法の追加。確かめる前と後と、コードを入れるときで、同じ題と案内を使う
    const addKind = () => { try { return sessionStorage.getItem(accountAddKey) === 'password' ? 'password' : 'passkey'; } catch (_) { return 'passkey'; } };
    const signAgain = tr('Sign in again to confirm it’s you.', '本人確認のため再サインインします。');
    const withSignIn = detail => detail + tr(' · ', '・') + signAgain;
    const openAdd = (method, value, kind) => {
      try { kind ? sessionStorage.setItem(accountAddKey, kind) : sessionStorage.removeItem(accountAddKey); } catch (_) {}
      accountAppCode = '';
      if (accountAdding === 'confirm') return accountStart('add', method, undefined, value);
      // メールアドレスを足すときは、プロフィールと同じものを使う案内を残す。
      if (accountAdding === 'open' && method !== 'passkey') return accountStart('link', method, undefined, value);
      showAccountView('add-' + method);
    };
    const createTitle = tr('Create a new passkey', '新しいパスキーを作成');
    const addTitle = () => {
      if (!adding) return createTitle;
      if (adding !== 'passkey') return tr(`Connect ${rowName(adding)}`, `${rowName(adding)} を接続`);
      return addKind() === 'password' ? tr('Add a password', 'パスワードを追加') : tr('Connect or create a passkey', 'パスキーの接続・新規作成');
    };
    // 本人確認は、パスキーがあればパスキー、無ければメールアドレスとパスワード。分からないときは、どちらでも通じる言い方にする
    const passkeyGuide = () => accountAdds === undefined ? signAgain : accountAdds ? (accountPasskey === false ? (coding ? tr('Then sign in again with your email and password.', '次に、メールアドレスとパスワードで再サインインします。') : tr('Sign in again with your email and password.', 'メールアドレスとパスワードで再サインインします。'))
        + (accountPassword ? '' : tr(' No password yet? Set one from “Can’t sign in to your account?”.', 'パスワードが無いときは、「アカウントにサインインできませんか？」から決めます。'))
        + (accountGate === 'none' ? tr(' Once you create it, your password turns off.', '作ると、パスワードはオフになります。') : '')
      : coding ? tr('Then sign in again with your passkey.', '次に、いまのパスキーで再サインインします。') : signAgain)
      : tr('On the next page, sign in with your email and password, not with “Continue with a passkey”.', '次の画面で、メールアドレスとパスワードを入れてください。「パスキーを使用して続行する」は押しません。')
      + (accountPassword ? '' : tr(' No password yet? Set one from “Can’t sign in to your account?”.', 'パスワードが無いときは、「アカウントにサインインできませんか？」から決めます。'))
      + (accountGate === 'none' ? tr(' Once you create it, your password turns off.', '作ると、パスワードはオフになります。') : '');
    const addGuide = () => {
      if (!adding) return passkeyGuide();
      if (adding !== 'passkey') return tr(`On the next page, choose the ${rowName(adding)} account to add.`, `次の画面で、追加する ${rowName(adding)} のアカウントでサインインしてください。`);
      const email = accountEmail.ref === owner && accountEmail.value;
      if (addKind() === 'passkey') {
        const target = email ? tr(`Choose the passkey for ${email}. `, `${email} 用のパスキーを選んでください。`) : '';
        return tr('Already have a passkey? Choose “Continue with a passkey” to connect it. ', '以前作ったパスキーは「パスキーを使用して続行する」で接続できます。')
          + target + tr('If this is your first time registering this email, choose Sign up.', 'このメールアドレスでの登録が初めてなら「新規登録」に進みます。');
      }
      return (email ? tr(`Use ${email}. `, `${email} を使ってください。`) : '')
        + tr('If you’ve registered this email before, sign in. Otherwise, choose Sign up.', '登録したことがある場合は「サインイン」、初めての場合は「新規登録」に進みます。')
        + tr(' To set a password during sign-up, continue without a passkey.', '新規登録でパスワードを設定するときは、パスキーなしで進みます。');
    };
    const accountName = () => [user.name || tr('Signed in', 'サインイン中'), ...user.methods.map(methodName)].join(' · ');
    const big = (...args) => { const button = row(...args); button.className = 'account-button'; return button; };
    // ボタンの文の下に小さく添える説明
    const hint = (button, value) => { const small = document.createElement('small'); small.textContent = value; button.querySelector('.setting-name').append(small); return button; };
    const enterPresses = (input, button) => input.addEventListener('keydown', event => { if (event.key === 'Enter' && !isImeKey(event)) { event.preventDefault(); button.click(); } });
    const remove = ['remove-confirm', tr('Remove', '外す'), () => accountAction(accountRemove)];
    // 何が起きるかの画面は、本人確認から戻ったところで1回だけ出す。押した行から、そのまま本人確認へ進む
    const removeKey = passkey => { savePasskey(passkey); accountStart('passkey-remove', undefined, passkey.id ? { passkey: passkey.id } : undefined, 'passkey-remove'); };
    const confirmView = (heading, body, back, value, label, run, danger = true, cancel = tr('Cancel', 'キャンセル')) => {
      title(heading); if (value.startsWith('delete')) text(accountName()); if (body) text(body, 'account-lead'); note('account-alert');
      big('cancel', cancel, back); big(value, label, run).classList.toggle('danger', danger);
    };
    const bare = !user?.methods.includes('passkey') || accountPassword === false; // パスワードで入ることが無い人
    const appCodes = () => accountTotp.left ? tr(`${accountTotp.left} recovery ${accountTotp.left === 1 ? 'code' : 'codes'} left`, `残り${accountTotp.left}個`) : tr('No recovery codes left', '残っていません');
    const accountGo = '<svg class="account-go" aria-hidden="true" viewBox="0 0 24 24"><path d="m9 6 6 6-6 6" /></svg>';
    const aal = (item, level) => { if (level) item.querySelector('.account-words').after(Object.assign(document.createElement('span'), { className: 'account-aal', textContent: level > 0 ? 'AAL' + level : level })); };
    const section = heading => {
      accountOptions.insertAdjacentHTML('beforeend', '<h3></h3><div class="account-card"></div>');
      const card = accountOptions.lastChild;
      card.previousSibling.textContent = heading;
      return (name, detail, icon, value, run, danger) => {
        const item = value ? row(value, '', run) : document.createElement('div');
        item.className = 'account-item'; if (icon) item.dataset.icon = icon;
        item.classList.toggle('danger', !!danger);
        item.innerHTML = (icon ? `<svg aria-hidden="true"><use href="#ic-${icon}" /></svg>` : '') + '<span class="account-words"><strong></strong><span></span></span>' + (value ? accountBusy && accountBusyValue === value ? '<span class="account-spinner" aria-hidden="true"></span>' : accountGo : '');
        item.querySelector('strong').textContent = name; if (detail) item.querySelector('strong + span').textContent = detail; else item.querySelector('strong + span').remove();
        card.append(item);
        return item;
      };
    };

    if (!account) {
      title(tr('Account', 'アカウント'));
      text(tr('Loading…', '読み込み中…'), 'account-lead');
      return;
    }

    if (!user) {
      if (embedded) {
        title(tr('Account', 'アカウント'));
        note('account-alert');
        return;
      }
      title(fromMagi ? tr('Manage account', 'アカウントの管理') : tr('Sign in', 'サインイン'));
      text(fromMagi
        ? tr('Sign in with the account you use in the MAGI app. MAGI in this browser syncs with it too.', 'MAGI のアプリと同じアカウントでサインインしてください。このブラウザの MAGI も同期します。')
        : tr('Save your AI chats and progress, and sync across devices.', 'AIとの会話や進捗を保存し、他端末と同期できます'), 'account-lead');
      note('account-alert');
      if (!account.enabled) {
        text(tr('Sign-in is currently unavailable. Try again later.', '現在サインインを受け付けていません。時間をおいてお試しください。'), 'account-alert');
        return;
      }
      const lastMethod = safeGet(accountLastMethodKey);
      const addBadge = (btn, method) => {
        if (lastMethod !== method || accountBusyValue === btn.dataset.value) return;
        btn.classList.add('has-last');
        const badge = document.createElement('span');
        badge.className = 'account-last-badge';
        badge.textContent = tr('Last used', '前回使用');
        btn.append(badge);
      };
      const socials = accountOffered().filter(method => method !== 'passkey');
      for (const method of socials) {
        const btn = big(method, tr('Continue with ' + methodName(method), methodName(method) + ' で続ける'), () => accountStart('login', method, undefined, method), undefined, method);
        addBadge(btn, method);
      }
      if (accountOffered().includes('passkey')) {
        if (socials.length) {
          const divider = document.createElement('div');
          divider.className = 'account-divider';
          divider.setAttribute('aria-hidden', 'true');
          divider.append(Object.assign(document.createElement('span'), { textContent: tr('or', 'または') }));
          accountOptions.append(divider);
        }
        const btn = hint(big('email', tr('Continue with email', 'メールアドレスで続ける'), () => accountStart('login', 'passkey', undefined, 'email'), undefined, 'key'), tr('Existing passkey or password', '登録済みのパスキーまたはパスワード'));
        addBadge(btn, 'passkey');
        if (!fromMagi) big('email-signup', tr('Create an account with email', 'メールアドレスで新規作成'), () => accountStart('signup', 'passkey', undefined, 'email-signup'));
      }
      accountHelp(accountOptions);
      const terms = text('', 'account-small');
      terms.innerHTML = tr('By creating an account, you agree to the <a>Terms of Use</a> and <a>Privacy Policy</a>.', 'アカウントを作成すると、<a>利用規約</a>と<a>個人情報保護方針</a>に同意したことになります。');
      const legalUrls = currentLang === 'ja' ? ['/terms/', '/privacy/'] : ['/terms/en/', '/privacy/en/'];
      terms.querySelectorAll('a').forEach((link, i) => { link.href = (embedded ? host : '') + legalUrls[i]; link.target = '_blank'; link.rel = 'noopener'; });
    } else if (accountView === 'panel-continue' && panelContinue) {
      const next = panelContinue;
      title(tr('Continue to sign in', '本人確認に進む'));
      text(tr('If the sign-in screen doesn’t open, select Continue.', 'サインイン画面が開かないときは、「続ける」を押してください。'), 'account-lead');
      const link = document.createElement('a');
      link.className = 'account-button primary'; link.dataset.value = 'panel-continue';
      link.href = next.href; link.target = '_top';
      link.textContent = tr('Continue', '続ける');
      accountOptions.append(link);
      big('cancel', tr('Cancel', 'キャンセル'), () => {
        panelContinue = null;
        signal('abort');
        showAccountView(next.back || 'manage');
      });
    } else if (accountDeleting) {
      confirmView(tr('Delete your account?', 'アカウントを削除しますか？'),
        tr('Your account and its saved data will be deleted. This cannot be undone. Chats on your devices are kept.', 'アカウントと保存したデータを削除します。元に戻せません。端末にある会話は残ります。'),
        () => { accountDeleting = false; setNote(''); renderAccount(true); },
        'delete-confirm', tr('Delete account', 'アカウントを削除する'), () => accountAction(accountDelete), true, tr('Keep account', '削除しない'));
    } else if (removing) {
      const name = removing === 'passkey' && passwordless() ? methodName(removing) : rowName(removing), ja = name + (removing === 'passkey' ? '' : ' ');
      confirmView(tr(`Remove ${name}?`, `${ja}を外しますか？`),
        tr(`You can’t sign in with ${name} anymore.${removing === 'passkey' ? accountTotp?.on ? ' Any passkey is deleted too.' : ' Any passkey and recovery code are deleted too.' : ''} Your other devices are signed out.`,
          `${ja}では入れなくなります。${removing === 'passkey' ? accountTotp?.on ? 'パスキーがあれば、それも消えます。' : 'パスキーとリカバリーコードがあれば、それも消えます。' : ''}ほかの端末はサインアウトします。`),
        () => showAccountView(removing === 'passkey' ? 'password-settings' : 'method-' + removing, 'unlink-' + removing),
        ...remove);
    } else if (accountView === 'confirm-password-open') {
      confirmView(passwordless() ? tr('Set a password?', 'パスワードを決めますか？') : tr('Turn on your password for 1 hour?', 'パスワードを1時間だけオンにしますか？'),
        passwordless() ? tr('This turns your password on for 1 hour. On the next page, we email you a link to set it.', 'パスワードを1時間だけオンにします。次の画面で、決めるためのメールを送ります。') : '',
        () => showAccountView('password-settings'),
        'password-open-confirm', tr('Turn on', 'オンにする'), () => accountAction(() => accountSetPassword(true)));
    } else if (accountView === 'confirm-codes') {
      if (accountPasskey === undefined) askPasskey();
      confirmView(tr('Make a new recovery code?', 'リカバリーコードを作り直しますか？'),
        tr('Your current recovery code will stop working.', 'いまのリカバリーコードは使えなくなります。'),
        () => showAccountView('manage', 'codes'),
        'codes-make', tr('Show code', 'コードを表示'), accountMakeCodes, false);
    } else if (accountView === 'password-reset') {
      if (accountPasskey === undefined) askPasskey(); // 本人確認から続けて来たときは、まだメールアドレスを知らない
      const after = passwordless() ? tr('Setting it signs you out everywhere.', '決めると、すべての端末でサインアウトします。') : tr('Changing it signs you out everywhere.', '変えると、すべての端末でサインアウトします。');
      confirmView(passwordTitle(),
        mailTo() ? tr(`We will email a link to ${mailTo()}. ${after}`, `${mailTo()} にリンクを送ります。${after}`)
          : tr('We will email you a link. ' + after, '登録したメールアドレスにリンクを送ります。' + after),
        () => showAccountView('password-settings'),
        'password-mail', tr('Send email', 'メールを送る'), () => accountAction(accountMailPassword), false);
    } else if (adding && !coding) {
      if (accountPasskey === undefined) askPasskey(); // 本人確認から戻ったときは、まだメールアドレスを知らない
      const ready = confirmed || accountAdding === 'open';
      confirmView(addTitle(), ready ? (confirmed ? tr('Thanks, that’s confirmed. ', '本人確認ができました。') : '') + addGuide() : tr('First, sign in again with a method you already use, so we know it’s you.', '先に、いま使っている方法でもう一度サインインして、本人確認をします。'), () => showAccountView('manage'),
        ...ready ? ['add-start', tr('Continue', '進む'), () => accountStart('link', adding, undefined, 'add-start')]
          : ['add-confirm', tr('Continue', '本人確認に進む'), () => accountStart('add', adding, undefined, 'add-confirm')], false);
      if (ready && adding === 'passkey') accountHelp(accountOptions, true);
    } else if (accountView === 'all-out') {
      confirmView(tr('Sign out everywhere?', 'すべての端末からサインアウトしますか？'),
        tr('This includes this browser and all MAGI apps. ' + (accountTotp?.on ? 'Every browser will need an authenticator code next time. ' : '') + 'Data on other devices and sign-ins with providers like Google stay there.',
          'このブラウザと MAGI アプリを含む全端末でサインアウトします。' + (accountTotp?.on ? '次は、どのブラウザでも認証アプリのコードを聞きます。' : '') + '他の端末内のデータや Google などのサインイン状態は残ります。'),
        () => showDevices(), 'all-out-confirm', tr('Sign out everywhere', 'すべての端末からサインアウト'), () => accountSignOut(true), false);
    } else if (accountView === 'device-out' || accountView === 'devices-out') {
      const one = accountView === 'device-out';
      confirmView(one ? tr(`Sign out ${deviceName(accountDevice)}?`, `「${deviceName(accountDevice)}」をサインアウトしますか？`) : tr('Sign out all other devices?', 'ほかの端末をすべてサインアウトしますか？'),
        tr('Local chats stay on the device.' + (accountTotp?.on ? ' Every other browser will need an authenticator code next time.' : ''), '端末内の会話は残ります。' + (accountTotp?.on ? '次は、このブラウザのほかでは、認証アプリのコードを聞きます。' : '')),
        () => showDevices(),
        'device-out-confirm', tr('Sign out', 'サインアウト'), () => accountSignOutDevices(one && accountDevice.id));
    } else if (accountView === 'passkey' && !coding) {
      confirmView(createTitle,
        passkeyGuide(),
        () => showAccountView('manage'),
        'passkey-start', tr('Continue', accountAdds === false ? '進む' : '本人確認に進む'), () => accountStart('passkey', undefined, undefined, 'passkey-start'), false);
    } else if (accountView === 'confirm-passkey-remove') {
      const key = savedPasskey(), code = !accountCodesLeft || accountTotp?.on ? '' : tr(' Your recovery code stops working too.', 'リカバリーコードも、使えなくなります。');
      if (accountPasskey === undefined) askPasskey(); // 本人確認から戻ったときは、まだリカバリーコードの有無を知らない
      if (key?.id) confirmView(tr('Remove this passkey?', 'このパスキーを外しますか？'),
        tr(`You can’t sign in with ${passkeyName(key)} anymore.`, `「${passkeyName(key)}」では入れなくなります。`)
          + (code && key.others ? tr(' You get a new recovery code.', 'リカバリーコードは、新しいものに替わります。') : code) + (key.others ? '' : key.reopens ? accountPassword ? tr(' Your password turns back on.', 'パスワードは、オンに戻ります。') : passwordless() ? '' : tr(' If you have a password, it turns back on.', 'パスワードがあれば、オンに戻ります。') : '') + tr(' Your other devices are signed out.', 'ほかの端末はサインアウトします。'),
        () => showAccountView('manage'),
        ...remove);
      else confirmView(tr('Remove your passkey?', 'パスキーを外しますか？'),
        tr('You sign in with your email and password instead. Your other devices are signed out.', 'メールアドレスとパスワードで入るようになります。ほかの端末はサインアウトします。') + code
          + (accountPassword ? '' : tr(' No password yet? Set one from “Can’t sign in to your account?” on the sign-in page.', 'パスワードが無いときは、サインインの画面の「アカウントにサインインできませんか？」から決めます。')),
        () => showAccountView('manage'),
        ...remove);
    } else if (adjusting) {
      // インラインスタイルを使わず Canvas でプレビュー描画（厳格 CSP style-src 'self' 準拠）
      const draft = accountDraft, crop = draft.crop, { image } = crop, MAX = 4, FRAME = 224;
      title(tr('Adjust image', '画像を調整'));
      note('account-alert');
      accountOptions.insertAdjacentHTML('beforeend', '<div class="account-crop" tabindex="0" role="group"><canvas></canvas></div><div class="account-zoom"><input type="range" min="1" step="0.01" data-value="zoom" /></div><div class="account-actions"></div>');
      const stage = accountOptions.querySelector('.account-crop'), canvas = stage.firstChild, slider = accountOptions.querySelector('.account-zoom input'), actions = accountOptions.lastChild, pointers = new Map();
      stage.setAttribute('aria-label', tr('Drag, or use the arrow keys, to move the image', 'ドラッグか矢印キーで、画像を動かします'));
      slider.setAttribute('aria-label', tr('Zoom', '拡大')); slider.max = MAX;
      const short = Math.min(image.naturalWidth, image.naturalHeight);
      const drawPreview = () => {
        const w = stage.clientWidth || 400, h = stage.clientHeight || 300, dpr = Math.min(window.devicePixelRatio || 1, 2);
        if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
          canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
        }
        const ctx = canvas.getContext('2d');
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);
        const scale = FRAME / short * crop.zoom;
        const dw = image.naturalWidth * scale, dh = image.naturalHeight * scale;
        const cx = w / 2 + crop.x * FRAME, cy = h / 2 + crop.y * FRAME;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(image, cx - dw / 2, cy - dh / 2, dw, dh);
      };
      const place = (zoom = crop.zoom, dx = 0, dy = 0) => {
        zoom = Math.min(MAX, Math.max(1, zoom));
        const x = crop.x * zoom / crop.zoom + dx, y = crop.y * zoom / crop.zoom + dy;
        const limit = (value, length) => { const room = (length / short * zoom - 1) / 2; return Math.min(room, Math.max(-room, value)); };
        Object.assign(crop, { zoom, x: limit(x, image.naturalWidth), y: limit(y, image.naturalHeight) });
        slider.value = zoom;
        drawPreview();
      };
      const step = (value, label, sign, by) => { const button = row(value, sign, () => place(crop.zoom + by)); button.setAttribute('aria-label', label); return button; };
      slider.before(step('zoom-out', tr('Zoom out', '縮小'), '−', -.2)); slider.after(step('zoom-in', tr('Zoom in', '拡大'), '+', .2));
      slider.addEventListener('input', () => place(+slider.value));
      const spread = () => { const [a, b] = [...pointers.values()]; return b ? Math.hypot(a.x - b.x, a.y - b.y) : 0; };
      stage.addEventListener('pointerdown', event => { if (event.button) return; stage.setPointerCapture(event.pointerId); pointers.set(event.pointerId, { x: event.clientX, y: event.clientY }); });
      stage.addEventListener('pointermove', event => {
        const last = pointers.get(event.pointerId);
        if (!last) return;
        const before = spread(), many = pointers.size;
        pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
        if (before) place(crop.zoom * spread() / before);
        place(crop.zoom, (event.clientX - last.x) / FRAME / many, (event.clientY - last.y) / FRAME / many);
      });
      for (const type of ['pointerup', 'pointercancel']) stage.addEventListener(type, event => pointers.delete(event.pointerId));
      stage.addEventListener('wheel', event => { event.preventDefault(); place(crop.zoom * Math.exp(-event.deltaY / 500)); }, { passive: false });
      stage.addEventListener('keydown', event => {
        const move = { ArrowLeft: [-.05, 0], ArrowRight: [.05, 0], ArrowUp: [0, -.05], ArrowDown: [0, .05] }[event.key];
        if (!move) return;
        event.preventDefault(); event.stopPropagation(); place(crop.zoom, ...move);
      });
      place();
      requestAnimationFrame(drawPreview);
      const leave = () => { draft.crop = null; showAccountView('profile', 'photo'); };
      const save = big('crop-save', tr('Save', '保存'), () => {
        let icon;
        try { icon = accountIcon(crop); } catch (_) {}
        leave();
        if (icon) draft.icon = icon; else setNote(tr('This image could not be opened. Choose a JPEG or PNG photo.', 'この画像は開けませんでした。JPEG か PNG の写真を選んでください。'), 'error');
        renderAccount(true, 'photo');
      });
      save.classList.add('primary');
      actions.append(big('cancel', tr('Cancel', 'キャンセル'), leave), save);
    } else if (naming) {
      const key = savedPasskey(), draft = accountKeyDraft ||= { first: passkeyName(key), name: passkeyName(key) }, actions = document.createElement('div');
      title(tr('Edit passkey', 'パスキーを編集'));
      note('account-alert');
      accountOptions.insertAdjacentHTML('beforeend', '<label class="account-field account-first"><span></span><input type="text" class="account-input" data-value="passkey-name" maxlength="50" autocomplete="off" /></label>');
      const input = accountOptions.lastChild.lastChild;
      input.previousElementSibling.textContent = tr('Name', '名前'); input.value = draft.name; input.disabled = accountBusy;
      input.addEventListener('input', () => { draft.name = input.value; });
      text([key.store ? passkeyStore(key) : '', passkeyFacts(key)].filter(Boolean).join(tr(' · ', '・')));
      if (key.sure === false) text(accountTotp?.on ? tr('Not confirmed yet. Until it is, we ask for a code when you confirm it is you with a passkey, and when you sign in with one on a new browser. If it is yours, sign in with it once to confirm it. If you do not recognize it, remove it.', '未確認のパスキーです。残っている間は、パスキーで本人確認をするときと、初めてのブラウザで入るときに、コードを聞きます。ご自分のものなら、これで1回サインインすると、確認が済みます。覚えがなければ、外してください。') : tr('Not confirmed yet. Until it is, we ask for a code when you sign in or confirm it is you with a passkey. If it is yours, sign in with it once and enter the code. If you do not recognize it, remove it.', '未確認のパスキーです。残っている間は、パスキーで入るときと、本人確認をするときに、コードを聞きます。ご自分のものなら、これで1回サインインして、コードを入れてください。覚えがなければ、外してください。'));
      if (!accountPasskeyRemovable && accountPasskey === true && !accountPassword && user.methods.length === 1) text(tr('To remove it, add another method first.', '外すには、先にほかの方法を追加してください。'));
      if (accountPasskeyRemovable) {
        text(signAgain, 'account-guide');
        row('passkey-remove', tr('Remove this passkey', 'このパスキーを外す'), async () => {
          if ((embedded ? await leavePanel() : accountLeave()) && account?.user?.ref === owner) {
            accountKeyDraft = null;
            removeKey(savedPasskey());
          }
        }).classList.add('account-remove');
      }
      actions.className = 'account-actions';
      const leave = () => { accountKeyDraft = null; showAccountView('manage'); };
      const save = big('save', tr('Save', '保存'), () => {
        const name = draft.name.trim();
        if (name === draft.first) { leave(); return; }
        setNote('');
        accountAction(async () => {
          try { await accountRequest('POST', 'passkey/name', { id: key.id, name }); }
          catch (error) {
            const notes = { invalid_name: tr('Use up to 50 characters.', '50文字までで入れてください。'), too_many_writes: tr('You have changed this too many times today. Try again tomorrow.', '今日はもう変えられません。明日お試しください。'), no_passkey: tr('This passkey has already been removed.', 'このパスキーは、もう外れています。') };
            if (!hasOwn(notes, error.code)) throw error;
            setNote(notes[error.code], 'error');
            if (error.code === 'no_passkey') { forgetAuth0(); accountKeyDraft = null; accountView = 'manage'; }
            return;
          }
          forgetAuth0(); accountKeyDraft = null; accountView = 'manage';
        });
      });
      save.classList.add('primary');
      enterPresses(input, save);
      actions.append(big('cancel', tr('Cancel', 'キャンセル'), leave), save); accountOptions.append(actions);
    } else if (mailing) {
      const mail = accountMail ||= { to: '', sentTo: '', sent: false, code: '' };
      title(tr('Change your email address', 'メールアドレスを変更'));
      note('account-alert');
      accountOptions.insertAdjacentHTML('beforeend', '<label class="account-field account-first"><span></span><input type="email" class="account-input" data-value="email-new" maxlength="254" autocomplete="email" /></label><label class="account-field" hidden><span></span><input type="text" class="account-input" data-value="email-code" inputmode="numeric" maxlength="12" autocomplete="one-time-code" /></label>');
      const [to, code] = accountOptions.querySelectorAll('.account-input'), actions = document.createElement('div');
      const fail = (message, value) => { setNote(message, 'error'); accountBusy = false; renderAccount(true, value); };
      to.previousElementSibling.textContent = tr('New email address', '新しいメールアドレス'); to.value = mail.to; to.disabled = accountBusy; to.readOnly = mail.sent;
      code.previousElementSibling.textContent = tr('6-digit code from the email', 'メールに届いた6桁のコード'); code.value = mail.code; code.disabled = accountBusy; code.parentElement.hidden = !mail.sent;
      to.addEventListener('input', () => { mail.to = to.value; }); code.addEventListener('input', () => { mail.code = code.value; });
      const mailFailed = (error, unsure = false) => {
        const usable = !!mail.sentTo && mail.sentTo === mail.to.trim() && mail.until > Date.now();
        const notes = {
          invalid_email: tr('Enter a valid email address.', 'メールアドレスを確かめてください。'), same_email: tr('That is already your email address.', 'いまと同じメールアドレスです。'),
          too_many_mails: usable ? tr('No more codes today. The last one works for 10 minutes.', '今日はもう送れません。前に届いたコードは、10分以内なら使えます。') : tr('No more codes can be sent today. Try again tomorrow.', '今日はもうコードを送れません。明日お試しください。'), mail_failed: tr('The code could not be sent. Try again later.', 'コードを送れませんでした。時間をおいてお試しください。'),
          wrong_code: tr('That code is not right.', 'コードが違います。'), email_in_use: tr('That address is used by another account.', 'そのアドレスは、別のアカウントで使われています。'),
          confirm_required: unsure ? tr('We could not check whether it was changed. Open this screen again later to see your address.', '変わったかを確かめられませんでした。時間をおいて、この画面のアドレスを見てください。') : tr('Nothing was changed. Start again from “Edit”.', '変更できませんでした。「編集」からやり直してください。')
        }, msg = hasOwn(notes, error.code) && notes[error.code];
        if (!msg) return false;
        if (error.code === 'confirm_required') { forgetAuth0(); keepMail(null); accountView = 'manage'; setNote(msg, 'error'); }
        else {
          if (error.code === 'email_in_use') mail.sent = false;
          else if (usable) mail.sent = true;
          fail(msg, mail.sent ? 'email-code' : 'email-new');
        }
        return true;
      };
      const send = () => {
        if (!to.value.trim() || !to.checkValidity()) { fail(tr('Enter a valid email address.', 'メールアドレスを確かめてください。'), 'email-new'); return; }
        setNote('');
        accountAction(async () => {
          let unsure;
          try { ({ unsure } = await accountRequest('POST', 'email', { email: mail.to.trim() })); }
          catch (error) {
            if (error.status) { if (error.status === 401 || accountMail === mail && !mailFailed(error)) throw error; return; }
            unsure = true;
          }
          if (accountMail !== mail) return;
          Object.assign(mail, { sent: true, sentTo: mail.to.trim(), until: Date.now() + 600000, code: '' }); keepMail(mail);
          setNote(unsure ? tr('The code may not have been sent. If it does not arrive, choose Edit and send it again.', 'コードを送れなかったかもしれません。届かなければ、「直す」から送り直してください。')
            : tr('We sent a code. It works for 10 minutes.', 'コードを送りました。10分以内に入れてください。'), unsure ? 'error' : 'info');
        }).then(() => { if (mail.sent) renderAccount(true, 'email-code'); });
      };
      const change = () => {
        const clean = mail.code.normalize('NFKC').replace(/\s+/g, '');
        if (!/^[0-9]{6}$/.test(clean)) { fail(tr('Enter the 6-digit code from the email.', 'メールに届いた6桁のコードを入れてください。'), 'email-code'); return; }
        setNote('');
        accountAction(async () => {
          try { await accountRequest('POST', 'email/verify', { email: mail.to.trim(), code: clean }); }
          catch (error) {
            const lost = !error.status || error.status >= 500 || error.code === 'confirm_required';
            const now = lost && (await accountRequest('GET', 'passkey').catch(() => ({}))).emails?.passkey;
            if (!now || now.toLowerCase() !== mail.to.trim().toLowerCase()) { if (error.status === 401 || accountMail === mail && !mailFailed(error, lost && !now)) throw error; return; }
          }
          if (accountMail !== mail) return forgetAuth0();
          forgetAuth0(); keepMail(null); accountView = 'manage'; setNote(tr('Your email address was changed.', 'メールアドレスを変更しました。'), 'info');
        });
      };
      actions.className = 'account-actions';
      if (mail.sent) {
        const fix = row('again', tr('Edit', '直す'), () => { mail.sent = false; showAccountView('confirm-email', 'email-new'); });
        to.parentElement.classList.add('fixed'); to.parentElement.append(fix);
      }
      const next = mail.sent ? big('email-verify', tr('Change', '変更する'), change) : big('email-send', tr('Send code', 'コードを送る'), send);
      next.classList.add('primary');
      for (const input of [to, code]) enterPresses(input, next);
      actions.prepend(big('cancel', tr('Cancel', 'キャンセル'), () => { keepMail(null); showAccountView('manage'); }));
      actions.append(next); accountOptions.append(actions);
    } else if (tipping) {
      const tip = accountTip, back = big => { const button = big('cancel', tip.at === 'got' ? tr('Close', '閉じる') : tr('Cancel', 'キャンセル'), () => { accountTip = null; keepTip(null); showAccountView('manage'); }); return button; };
      title(tr('Achievement for your tip', '投げ銭の実績'));
      if (tip.at === 'looking') text(tr('Checking…', '確認しています…'), 'account-guide');
      else if (tip.at === 'got') {
        text(tr('You have the “Full tank” achievement. Thank you!', '実績「満タン」が付いています。ありがとうございます。'), 'account-guide');
        const actions = document.createElement('div'); actions.className = 'account-actions';
        const see = big('tip-see', tr('View achievements', '実績を見る'), () => location.assign('/?cmd=achievements')); see.classList.add('primary');
        actions.append(back(big), see); accountOptions.append(actions);
      } else {
        if (!tip.sent) text(tr('Enter the email address you used on Ko-fi. For GitHub Sponsors, add GitHub as a sign-in method.', 'Ko-fi の支払いに使ったメールアドレスを入れてください。GitHub Sponsors の方は、サインインの方法に GitHub を追加してください。'), 'account-guide');
        note('account-alert');
        accountOptions.insertAdjacentHTML('beforeend', '<label class="account-field account-first"><span></span><input type="email" class="account-input" data-value="tip-to" maxlength="254" autocomplete="email" /></label><label class="account-field" hidden><span></span><input type="text" class="account-input" data-value="tip-code" inputmode="numeric" maxlength="12" autocomplete="one-time-code" /></label>');
        const [to, code] = accountOptions.querySelectorAll('.account-input'), actions = document.createElement('div');
        to.previousElementSibling.textContent = tr('Email address used on Ko-fi', 'Ko-fi で使ったメールアドレス'); to.value = tip.to; to.disabled = accountBusy; to.readOnly = tip.sent;
        code.previousElementSibling.textContent = tr('6-digit code from the email', 'メールに届いた6桁のコード'); code.value = tip.code; code.disabled = accountBusy; code.parentElement.hidden = !tip.sent;
        to.addEventListener('input', () => { tip.to = to.value; }); code.addEventListener('input', () => { tip.code = code.value; });
        const fail = (message, value) => { setNote(message, 'error'); accountBusy = false; renderAccount(true, value); };
        const run = (path, body, done, value) => {
          setNote('');
          accountAction(async () => {
            try { await accountRequest('POST', path, body); }
            catch (error) {
              const notes = {
                invalid_email: tr('Enter a valid email address.', 'メールアドレスを確かめてください。'), too_many_mails: tr('No more codes can be sent today. Try again tomorrow.', '今日はもうコードを送れません。明日お試しください。'),
                wrong_code: tr('That code is not right.', 'コードが違います。'), code_expired: tr('That code no longer works. Send a new one from “Edit”.', 'このコードはもう使えません。「直す」から送り直してください。'),
                tip_used: tr('This tip was already added to another account.', 'この投げ銭の実績は、別のアカウントに付いています。')
              };
              if (accountTip !== tip || !hasOwn(notes, error.code)) throw error;
              fail(notes[error.code], value); return;
            }
            if (accountTip === tip) done();
          }).then(() => { if (accountTip === tip && accountView === 'tip') renderAccount(true, tip.at === 'got' ? 'tip-see' : tip.sent ? 'tip-code' : 'tip-to'); });
        };
        const send = () => to.value.trim() && to.checkValidity()
          ? run('tip', { email: tip.to.trim() }, () => { Object.assign(tip, { sent: true, code: '', to: tip.to.trim(), until: Date.now() + 600000 }); keepTip(tip); setNote(tr('If there is a tip from this address, a code will arrive. It works for 10 minutes.', 'このアドレスの投げ銭があれば、コードが届きます。10分以内に入れてください。'), 'info'); }, 'tip-to')
          : fail(tr('Enter a valid email address.', 'メールアドレスを確かめてください。'), 'tip-to');
        const check = () => {
          const clean = tip.code.normalize('NFKC').replace(/\s+/g, '');
          if (/^[0-9]{6}$/.test(clean)) run('tip/verify', { code: clean }, () => { tip.at = 'got'; keepTip(null); }, 'tip-code');
          else fail(tr('Enter the 6-digit code from the email.', 'メールに届いた6桁のコードを入れてください。'), 'tip-code');
        };
        actions.className = 'account-actions';
        if (tip.sent) { to.parentElement.classList.add('fixed'); to.parentElement.append(row('again', tr('Edit', '直す'), () => { tip.sent = false; showAccountView('tip', 'tip-to'); })); }
        const next = tip.sent ? big('tip-check', tr('Confirm', '確認する'), check) : big('tip-send', tr('Send code', 'コードを送る'), send);
        next.classList.add('primary');
        for (const input of [to, code]) enterPresses(input, next);
        actions.append(back(big), next); accountOptions.append(actions);
      }
    } else if (pairing) {
      title(tr('Add your authenticator app', '認証アプリを登録'));
      note('account-alert');
      const app = accountApp;
      if (!app?.secret) {
        text(tr('Getting ready…', '準備しています…'), 'account-guide');
        if (!app) accountPair();
      } else {
        text(tr('Scan this with your authenticator app.', '認証アプリで読み取ってください。'), 'account-guide');
        accountOptions.insertAdjacentHTML('beforeend', '<canvas class="account-qr" role="img" hidden></canvas><div class="account-tools" hidden></div><p></p><p class="account-key" translate="no"></p><div class="account-tools"></div><label class="account-field account-first"><span></span><input type="text" class="account-input" data-value="totp-code" inputmode="numeric" maxlength="7" autocomplete="off" /></label>');
        const [qr, open, , key, tools, field] = [...accountOptions.children].slice(-6), code = field.lastChild;
        qr.setAttribute('aria-label', tr('QR code for your authenticator app', '認証アプリに読み取らせる QR コード'));
        if (app.qr) {
          const size = app.qr.size + 8, ink = (qr.width = qr.height = size * 8, qr.getContext('2d')); ink.scale(8, 8);
          ink.fillStyle = '#fff'; ink.fillRect(0, 0, size, size); ink.fillStyle = '#000';
          for (let y = 0; y < app.qr.size; y++) for (let x = 0; x < app.qr.size; x++) if (app.qr.at(x, y)) ink.fillRect(x + 4, y + 4, 1, 1);
          qr.hidden = false;
        }
        open.append(row('totp-open', tr('Open in an app on this device', 'この端末のアプリで開く'), () => { location.href = app.uri; })); open.hidden = !coarsePointer.matches;
        key.previousElementSibling.textContent = tr('Can’t scan it? Enter this key.', '読み取れないときは、このキーを入れます。');
        key.textContent = app.secret.match(/.{4}/g).join(' ');
        const copy = row('totp-copy', tr('Copy key', 'キーをコピー'), () => accountCopy(copy, app.secret)); tools.append(copy);
        field.firstChild.textContent = tr('6-digit code from the app', 'アプリに出た6桁'); code.value = app.code; code.disabled = accountBusy;
        code.addEventListener('input', () => { app.code = code.value; });
        const replacesMail = !app.at && user.methods.includes('passkey') && !passwordless();
        text(tr('On new browsers, we’ll ask for a code from the app' + (replacesMail ? ' instead of an email code' : '') + ', usually only if you don’t use a passkey. Your other devices will be signed out. Any current recovery codes will stop working and you’ll get 10 new ones.',
          '登録すると、初めてのブラウザからサインインするときに、' + (replacesMail ? 'メールのコードの代わりに、' : '') + 'アプリのコードを聞きます。パスキーで入るときは、ふだんは聞きません。ほかの端末はサインアウトします。いまのリカバリーコードは使えなくなり、新しいコードを10個発行します。'), 'account-guide');
        const actions = document.createElement('div'), next = big('totp-verify', tr('Add', '登録する'), () => {
          if (!/^\d{6}$/.test(app.code.normalize('NFKC').replace(/\s/g, ''))) { setNote(tr('Enter the 6-digit code.', '6桁のコードを入れてください。'), 'error'); renderAccount(true, 'totp-code'); return; }
          accountVerifyApp(app);
        });
        next.classList.add('primary'); enterPresses(code, next); actions.className = 'account-actions';
        actions.append(big('cancel', tr('Cancel', 'キャンセル'), () => { keepApp(null); showAccountView('manage', 'totp'); }), next); accountOptions.append(actions);
      }
    } else if (proving) {
      const [heading, lead, label, run, back = 'totp'] = coding ? [addTitle(), tr('Enter a code to confirm it’s you. ', '本人確認のコードを入れてください。') + addGuide(), tr('Continue', '進む'), code => accountStart(adding ? 'link' : 'passkey', adding || undefined, { code: code.trim() }, 'totp-next'), 'manage'] : {
        'totp-change': [tr('Set up your authenticator app again', '認証アプリを登録し直す'), tr('Once you finish, your old codes and recovery codes stop working, and your other devices are signed out.', '登録し直すと、前の登録とリカバリーコードは使えなくなり、ほかの端末はサインアウトします。'), tr('Continue', '進む'), accountPair],
        'totp-codes': [tr('Make new recovery codes', 'リカバリーコードを作り直す'), tr('Your current codes will stop working.', 'いまのコードは使えなくなります。'), tr('Make new codes', '作り直す'), accountNewCodes],
        'totp-remove': [tr('Remove your authenticator app', '認証アプリを外す'), (bare ? tr('We will no longer ask for a code when you sign in.', 'サインインのときに、コードを聞かなくなります。') : tr('We will ask for a code by email, and only when you sign in with your password.', 'コードを聞くのは、パスワードでサインインするときだけになり、メールで送ります。')) + tr(' Your recovery codes are deleted too.', 'リカバリーコードも消えます。'), tr('Remove', '外す'), accountRemoveApp]
      }[accountView];
      title(heading); note('account-alert'); text(lead, 'account-guide');
      accountOptions.insertAdjacentHTML('beforeend', '<label class="account-field account-first"><span></span><input type="text" class="account-input" data-value="totp-proof" maxlength="40" autocomplete="one-time-code" autocapitalize="none" spellcheck="false" /></label>');
      const field = accountOptions.lastChild, code = field.lastChild, actions = document.createElement('div');
      field.firstChild.textContent = tr('App code or recovery code', 'アプリのコードかリカバリーコード'); code.value = accountAppCode; code.disabled = accountBusy;
      code.addEventListener('input', () => { accountAppCode = code.value; });
      const next = big('totp-next', label, () => {
        if (!accountAppCode.trim()) { setNote(tr('Enter a code.', 'コードを入れてください。'), 'error'); renderAccount(true, 'totp-proof'); return; }
        run(accountAppCode);
      });
      next.classList.add(accountView === 'totp-remove' ? 'danger' : 'primary'); enterPresses(code, next); actions.className = 'account-actions';
      actions.append(big('cancel', tr('Cancel', 'キャンセル'), () => { accountAppCode = ''; showAccountView(back); }), next); accountOptions.append(actions);
      if (coding && adding === 'passkey') accountHelp(accountOptions, true);
    } else if (saving) {
      const bareCodes = accountCodesFor === 'passkey', both = !bareCodes && user.methods.includes('passkey');
      title(bareCodes ? tr('Your recovery code', 'リカバリーコード') : tr('Your recovery codes', 'リカバリーコード'));
      note('account-alert');
      text(bareCodes ? tr('Use it if you lose your passkey. It won’t be shown again, so save it somewhere safe.', 'パスキーを失くしたときに使います。再表示できないので、安全な場所に保存してください。')
        : tr(`Use one when you can’t use your ${both ? 'app or passkey' : 'app'}. They won’t be shown again, so save them somewhere safe.`,
        `${both ? 'アプリやパスキー' : 'アプリ'}を使えないときに、1つずつ使います。再表示できないので、安全な場所に保存してください。`), 'account-guide');
      const box = document.createElement('div'), list = document.createElement('ul'), actions = document.createElement('div');
      box.className = 'account-codes'; list.translate = false; actions.className = 'account-actions';
      for (const code of accountCodes) list.append(Object.assign(document.createElement('li'), { textContent: code }));
      // コピーは、コードの横のアイコン。できたら2秒だけチェックに替える
      const copy = document.createElement('button'), face = name => { copy.innerHTML = `<svg aria-hidden="true"><use href="#ic-${name}" /></svg>`; };
      copy.type = 'button'; copy.className = 'account-copy'; copy.dataset.value = 'totp-copy'; copy.setAttribute('aria-label', bareCodes ? tr('Copy recovery code', 'リカバリーコードをコピー') : tr('Copy recovery codes', 'リカバリーコードをコピー')); face('copy');
      copy.addEventListener('click', () => (navigator.clipboard ? navigator.clipboard.writeText(accountCodes.join('\n')) : Promise.reject())
        .then(() => { face('check'); setTimeout(() => face('copy'), 2000); showToast(tr('Copied', 'コピーしました')); }, () => { getSelection().selectAllChildren(list); showToast(tr('Could not copy. Select the code to copy it.', 'コピーできませんでした。コードを選んでコピーしてください。')); }));
      box.append(list, copy);
      actions.append(big('totp-done', tr('Done', '完了'), () => { accountCodes = null; showAccountView('manage', accountCodesFor === 'passkey' ? 'codes' : 'totp'); })); actions.lastChild.classList.add('primary');
      accountOptions.append(box, actions);
    } else if (accountView === 'totp') {
      if (accountPasskey === undefined) askPasskey();
      title(tr('Authenticator app', '認証アプリ'));
      note('account-alert');
      if (accountTotp?.on) text(tr('We ask for a code when you sign in on a new browser. We normally don’t ask when you use a passkey.', '初めてのブラウザからサインインするときに、コードを聞きます。パスキーで入るときは、ふだんは聞きません。'), 'account-guide');
      const card = section(''); accountOptions.querySelector('h3').remove();
      if (!accountTotp?.on) card(accountPasskey === 'asking' ? tr('Checking…', '確認しています…') : tr('Could not check your app', '登録の状態を確かめられませんでした'), accountPasskey === 'asking' ? '' : tr('Reload and try again later.', '時間をおいて、開き直してください。'));
      else {
        card(tr('New phone or app', '機種やアプリの変更'), '', '', 'totp-change', () => showAccountView('totp-change', 'totp-proof'));
        card(tr('Make new recovery codes', 'リカバリーコードを作り直す'), appCodes(), '', 'totp-codes', () => showAccountView('totp-codes', 'totp-proof')).classList.toggle('account-warn', accountTotp.left < 3);
        card(tr('Remove your authenticator app', '認証アプリを外す'), '', '', 'totp-remove', () => showAccountView('totp-remove', 'totp-proof'), true);
      }
    } else if (editing) {
      const first = Array.from(user.name || '').slice(0, 50).join('').trim();
      const draft = accountDraft ||= { first, name: first, firstIcon: user.icon || '', icon: user.icon || '', loading: null };
      title(tr('Edit profile', 'プロフィールを編集'));
      note('account-alert');
      accountOptions.insertAdjacentHTML('beforeend', '<div class="account-photo"></div><input type="file" accept="image/*" hidden /><label class="account-field"><span></span><input type="text" id="account-name" data-value="name" maxlength="200" autocomplete="off" enterkeyhint="done" /></label><div class="account-field fixed" hidden><span></span><span class="account-email"></span></div>');
      const photo = accountOptions.querySelector('.account-photo'), file = photo.nextElementSibling, name = accountOptions.querySelector('#account-name');
      const fail = message => { setNote(message, 'error'); renderAccount(true, 'name'); };
      name.previousElementSibling.textContent = tr('Name', '名前');
      const place = name.closest('label').nextElementSibling;
      place.firstChild.textContent = tr('Email', 'メールアドレス');
      place.append(row('email', tr('Change', '変更'), async () => { if ((embedded ? await leavePanel() : accountLeave()) && account?.user?.ref === owner) { accountDraft = null; accountStart('email', undefined, undefined, 'email'); } }));
      text(tr('To change your email, sign in again to confirm it’s you.', 'メールアドレスの変更には、本人確認のため再サインインします。'), 'account-email-guide');
      paintEmail();
      name.value = draft.name; name.disabled = accountBusy;
      name.addEventListener('input', () => { draft.name = name.value; });
      text(user.called === false ? tr('Save it and MAGI will call you by this name.', '保存すると、MAGI もこの名前で呼びます。') : tr('MAGI calls you by this name.', 'MAGI もこの名前で呼びます。'));
      const actions = document.createElement('div');
      actions.className = 'account-actions';
      actions.append(big('cancel', tr('Cancel', 'キャンセル'), () => { accountDraft = null; showAccountView('manage'); }));
      const save = big('save', tr('Save', '保存'), () => {
        const chosen = draft.name.trim(), changed = chosen !== draft.first, named = changed || !!chosen && user.called === false && draft.icon === draft.firstIcon;
        if (changed && !chosen) { fail(tr('Enter a name.', '名前を入力してください。')); return; }
        if (named && Array.from(chosen).length > 50) { fail(tr('Use up to 50 characters for your name.', '名前は50文字までにしてください。')); return; }
        const change = { ...(named ? { name: chosen } : {}), ...(draft.icon !== draft.firstIcon ? { icon: draft.icon } : {}) };
        setNote('');
        if (!Object.keys(change).length) { accountDraft = null; showAccountView('manage'); return; }
        const refused = (message, value) => { setNote(message, 'error'); accountBusy = false; renderAccount(accountView === 'profile', value); };
        accountAction(async () => {
          let saved;
          try { saved = await accountRequest('POST', 'profile', change); }
          catch (error) {
            if (account?.user?.ref !== owner || error.status === 401) throw error;
            if (error.code === 'account_changed') { await refreshAccount(); return; }
            if (error.code === 'invalid_name') refused(tr('This name cannot be used.', 'この名前は使えません。'), 'name');
            else refused(error.status === 429 ? tr('You have changed your profile too many times today. Try again tomorrow.', '今日の変更の上限に達しました。明日もう一度お試しください。')
              : tr('That did not finish. Try again later.', '完了しませんでした。時間をおいてお試しください。'), 'save');
            return;
          }
          if (account?.user?.ref !== owner) return;
          account = { ...account, user: { ...account.user, ...saved } };
          recordAccountAchievements(owner, [['pic']]);
          accountDraft = null;
          if (accountView === 'profile') accountView = 'manage';
          setNote(tr('Your profile was updated.', 'プロフィールを更新しました。'), 'info');
        });
      });
      save.classList.add('primary');
      actions.append(save); accountOptions.append(actions);
      const pick = row('photo', '', () => file.click());
      pick.innerHTML = '<span class="account-avatar" aria-hidden="true"></span><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 8h3.2L9 5.5h6L16.8 8H20a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1Z"/><circle cx="12" cy="13" r="3.2"/></svg>';
      photo.prepend(pick);
      enterPresses(name, save);
      const paintPhoto = () => {
        pick.setAttribute('aria-label', draft.icon ? tr('Change photo', '写真を変える') : tr('Choose photo', '写真を選ぶ'));
        paintAvatar(pick.firstChild, draft.icon, pick.querySelector('img') || oldImage);
        save.disabled = accountBusy || !!draft.loading;
      };
      file.addEventListener('change', async () => {
        const chosen = file.files[0], current = {};
        if (!chosen) return;
        file.value = '';
        draft.loading = current; paintPhoto();
        const image = await accountImage(chosen).catch(() => null);
        if (accountDraft !== draft || draft.loading !== current) return;
        draft.loading = null;
        if (accountView !== 'profile') return;
        if (image) { draft.crop = { image, zoom: 1, x: 0, y: 0 }; showAccountView('photo', 'zoom'); return; }
        accountOptions.querySelector('.account-alert')?.remove();
        setNote(tr('This image could not be opened. Choose a JPEG or PNG photo.', 'この画像は開けませんでした。JPEG か PNG の写真を選んでください。'), 'error');
        const alertEl = appendNote('account-alert'); if (alertEl) accountOptions.prepend(alertEl);
        paintPhoto();
      });
      paintPhoto();
    } else if (accountView === 'password-settings') {
      if (accountPasskey === undefined) askPasskey();
      title(tr('Password', 'パスワード'));
      note('account-alert');
      const card = section(''), on = accountGate === 'open', gated = on || accountGate === 'shut', none = accountPassword === false && !on && gated, asking = accountPasskey === 'asking', unknown = accountPasskey === null; accountOptions.querySelector('h3').remove();
      if (asking && !gated) card(tr('Checking…', '確認しています…'), '');
      if (unknown) card(tr('Could not check your password', 'パスワードの状態を確かめられませんでした'), tr('Reload and try again later.', '時間をおいて、開き直してください。'));
      if (none) card(tr('Set a password', 'パスワードを決める'), tr('Only needed on devices that can’t use passkeys. ', 'パスキーを使えない端末で入るときだけ必要です。') + signAgain, '', 'password-open', () => accountStart('password-open', undefined, undefined, 'password-open'));
      else if (gated) {
        const toggle = row('password-gate', '', () => accountGate === 'open' ? accountAction(() => accountSetPassword(false)) : accountStart('password-open', undefined, undefined, 'password-gate'));
        toggle.className = 'account-toggle'; toggle.setAttribute('role', 'switch'); toggle.setAttribute('aria-checked', String(on)); toggle.setAttribute('aria-label', tr('Sign in with password', 'パスワードでのサインイン'));
        card(tr('Sign in with password', 'パスワードでのサインイン'), on ? gateFact() : tr('Sign in again to turn it on for 1 hour.', 'オンにするには本人確認のため再サインインします。1時間でオフに戻ります。')).append(toggle);
      }
      if (!asking && !unknown && (on || !gated)) card(passwordTitle(), '', '', 'password-reset', () => showAccountView('password-reset'));
      if (!asking && !unknown && !gated && removableMethod('passkey')) card(removeTitle(), signAgain, '', 'unlink-passkey', () => accountStart('unlink', 'passkey', undefined, 'unlink-passkey'), true);
    } else if (accountView === 'devices') {
      if (accountDevices === undefined && !accountBusy) askDevices();
      title(tr('Signed-in devices', 'サインイン中の端末')); note('account-alert');
      const card = section(''), list = Array.isArray(accountDevices) ? accountDevices : []; accountOptions.querySelector('h3').remove();
      if (accountDevices === null) card(tr('Could not load your devices', '端末を読み込めませんでした'), tr('Reload and try again later.', '時間をおいて、開き直してください。'));
      else if (!list.length) card(tr('Checking…', '確認しています…'), '');
      for (const device of list) card(deviceName(device), device.here ? tr('This device', 'この端末') : tr('Last active around ', '最終通信の目安 ') + accountDay(device.used) + ' ' + new Date(device.used).toLocaleTimeString(currentLang, { hour: '2-digit', minute: '2-digit' }), '',
        !device.here && 'device-' + device.id, () => { accountDevice = device; showAccountView('device-out'); });
      if (list.length > 2) card(tr('Sign out all other devices', 'ほかの端末をすべてサインアウト'), '', '', 'devices-out', () => showAccountView('devices-out'), true);
      card(tr('Sign out everywhere', 'すべての端末からサインアウト'), tr('Includes this browser', 'このブラウザも含みます'), '', 'all-out', () => showAccountView('all-out'));
    } else if (linked) {
      title(rowName(linked)); note('account-alert');
      const card = section(''); accountOptions.querySelector('h3').remove();
      card(tr('Connected', '接続済み'), accountEmails[linked] || '', linked);
      if (removableMethod(linked)) card(tr('Remove ' + rowName(linked), rowName(linked) + ' を外す'), signAgain, '', 'unlink-' + linked, () => accountStart('unlink', linked, undefined, 'unlink-' + linked), true);
      else if (account.enabled && account.deletable) text(tr('To remove it, add another method first.', '外すには、先にほかの方法を追加してください。'), 'account-guide');
    } else {
      if (accountPasskey === undefined) askPasskey();
      title(tr('Manage account', 'アカウントの管理'));
      const head = row('profile', '', () => { accountDraft = null; showAccountView('profile', 'photo'); }); head.className = 'account-item account-head';
      head.innerHTML = '<span class="account-name"></span>' + accountGo;
      const name = head.firstChild;
      name.innerHTML = '<span class="account-avatar" aria-hidden="true"></span><span><span></span><span class="account-email"></span></span>';
      name.lastChild.firstChild.textContent = user.name || tr('Signed in', 'サインイン中');
      paintAvatar(name.firstChild, user.icon, oldImage);
      paintEmail();
      note('account-alert');
      if (accountAppRef && accountAppRef !== user.ref) text(tr('This is not the account you use in the MAGI app. To manage that one, sign out and sign in with it.',
        'MAGI のアプリとは別のアカウントです。アプリの方を管理するには、サインアウトして入り直してください。'), 'account-alert is-error');
      // セキュリティレベル。押すと、AAL の説明が開く
      const whole = accountAal(), info = document.createElement('details');
      info.className = 'account-card account-aal-info'; info.open = aalOpen;
      info.innerHTML = `<summary class="account-item" data-value="aal"><span class="account-words"><strong></strong></span>${accountGo}</summary><p></p><dl></dl>`;
      info.querySelector('strong').textContent = tr('Security level', 'セキュリティレベル');
      aal(info.firstChild, whole || !['asking', undefined].includes(accountPasskey) && tr('Unknown', '不明'));
      info.querySelector('p').innerHTML = tr('The weakest link drags down your overall strength. Based on <a>NIST&nbsp;SP&nbsp;800&#8288;-&#8288;63B&#8288;-&#8288;4</a>.', '最も弱い輪に、全体の強さは引きずられます。<a>NIST&nbsp;SP&nbsp;800&#8288;-&#8288;63B&#8288;-&#8288;4</a> をもとにしています。');
      Object.assign(info.querySelector('a'), { href: 'https://pages.nist.gov/800-63-4/sp800-63b.html', target: '_blank', rel: 'noopener' });
      for (const [level, what] of [['AAL1', tr('Social sign-in, password', 'ソーシャルログイン、パスワード')], ['AAL2', tr('Synced passkey, authenticator app + AAL1', '同期パスキー、認証アプリ+AAL1')], ['AAL3', tr('Non-synced passkey, hardware authenticator', '非同期パスキー、ハードウェア認証器')]])
        info.lastChild.append(Object.assign(document.createElement('dt'), { textContent: level }), Object.assign(document.createElement('dd'), { textContent: what }));
      accountOptions.append(info);
      const methods = section(tr('Sign-in methods', 'サインインの方法')), offered = accountOffered();
      // 追加できる行ごとに繰り返さず、見出しの下で1回だけ伝える
      const told = accountAdding === 'confirm' && offered.some(method => !user.methods.includes(method));
      if (told)
        accountOptions.lastChild.before(text(tr('To add one, first sign in again with a method you already use.', '追加するときは、先にいまの方法で再サインインします。'), 'account-section-note'));
      for (const method of [...new Set([...offered, ...user.methods])]) {
        const own = user.methods.includes(method), email = method === 'passkey', label = rowName(method);
        if (email && own) {
          aal(methods(label, accountPasskey === 'asking' ? tr('Checking…', '確認しています…') : accountGate !== 'open' && accountPassword === false ? tr('Not set', '未設定') : ['shut', 'open'].includes(accountGate) ? gateFact() : accountPassword ? tr('Set', '設定済み') : tr('Email registered', 'メールアドレスを登録済み'), 'lock', 'password-settings', () => showAccountView('password-settings')), passwordAal());
        } else aal(methods(label, own ? tr('Connected', '接続済み') + (accountEmails[method] && accountEmails[method].toLowerCase() !== accountEmail.value.toLowerCase() ? ' · ' + accountEmails[method] : '') : email ? tr('Not set', '未設定') : tr('Not connected', '未接続'), email ? 'lock' : method,
          own ? 'method-' + method : 'link-' + method, () => own ? showAccountView('method-' + method) : openAdd(method, 'link-' + method, email && 'password')), own && baseAal());
        if (!email || !offered.includes(method) || accountPasskeys.length) continue;
        const key = tr('Passkey', 'パスキー'), missing = tr('Not added', '未登録');
        if (!own) methods(key, tr('Connect an existing passkey or create one', '既存のパスキーを接続、または新規作成'), 'key', 'passkey', () => openAdd('passkey', 'passkey', 'passkey'));
        else if (accountPasskey === 'asking') methods(key, tr('Checking…', '確認しています…'), 'key');
        else if (accountPasskey === true) {
          const canRemove = accountPasskeyRemovable && account.enabled, added = tr('Added', '登録済み');
          methods(key, canRemove ? withSignIn(added) : added, 'key', canRemove && 'passkey-remove', () => removeKey({ all: true }));
        } else if (accountPasskey === false && accountAdds && accountAdding !== 'code') {
          const detail = accountGate === 'none' ? tr('Not added · Creating one turns off your password. ', '未登録・作るとパスワードはオフになります。') + (told ? '' : signAgain) : told ? missing : withSignIn(missing);
          methods(createTitle, detail, 'key', 'passkey', () => accountStart('passkey', undefined, undefined, 'passkey'));
        } else methods(accountPasskey === false ? createTitle : key, accountPasskey === null ? '' : missing, 'key', 'passkey', () => showAccountView('passkey'));
      }
      if (accountPasskeys.length) {
        const keys = section(tr('Passkeys', 'パスキー'));
        for (const key of accountPasskeys) {
          const label = passkeyName(key);
          aal(keys(label, passkeyDetail(key), 'key',
            account.enabled && account.deletable && 'passkey-edit-' + key.id, () => { savePasskey({ ...key, others: accountPasskeys.length > 1, reopens: ['shut', 'open'].includes(accountGate) }); accountKeyDraft = { first: label, name: label }; showAccountView('passkey-edit', 'passkey-name'); }), passkeyAal(key));
        }
        if (accountGate === 'shut' && accountPasskeys.length === 1 && user.methods.length === 1) keys(tr('This is your only way to sign in', '入る方法がこれだけです'), tr('Add another in case you lose it.', 'なくしたときのために、もう1つ追加してください。')).classList.add('account-warn');
        // パスキーがあれば、説明の画面をはさまずに、本人確認へ進む
        if (accountAdds) keys(tr('Add a passkey', 'パスキーを追加'), tr('Verify your identity, then choose where to save a new passkey.', '本人確認のあと、新しいパスキーの保存先を選びます。'), '', 'passkey', () => accountStart('passkey', undefined, undefined, 'passkey'));
        // リカバリーコードはアカウントに1つなので、パスキーがいくつあっても1行だけ。無い人には、次にパスキーで入ったときに渡るので出さない。認証アプリのある人は、認証アプリの欄で作り直す
        if (accountCodesLeft && !accountTotp?.on) keys(tr('Make a new recovery code', 'リカバリーコードを作り直す'), withSignIn(tr('If you lost it', 'コードを失くしたとき')), '', account.enabled && 'codes', () => accountStart('codes', undefined, undefined, 'codes'));
      }
      if (accountTotp) {
        const second = section(tr('Two-step verification', '2段階認証')), on = accountTotp.on;
        if (!on && !bare) second(tr('Email code', 'メールのコード'), tr('In use', '使用中'));
        second(tr('Authenticator app', '認証アプリ'), on ? accountTotp.ready === false ? tr('Only recovery codes work · ', 'リカバリーコードだけ使えます・') + appCodes() : tr('Added', '登録済み') + (accountTotp.left < 3 ? tr(' · ', '・リカバリーコードは') + appCodes() : '') : accountTotp.ready === false ? tr('Not available right now', 'いまは使えません')
          : withSignIn(tr('Not added', '未登録')), '',
          accountTotp.ready !== false && 'totp', () => on ? showAccountView('totp') : accountStart('totp-add', undefined, undefined, 'totp')).classList.toggle('account-warn', on && accountTotp.left < 3);
      }
      const rest = section(tr('Account', 'アカウント'));
      rest(tr('Signed-in devices', 'サインイン中の端末'), '', '', 'devices', () => showDevices('back'));
      rest(tr('Sign out', 'サインアウト'), '', '', 'logout', () => accountSignOut());
      if (account.deletable) rest(tr('Delete account', 'アカウントを削除'), signAgain, '', 'delete', () => accountStart('delete', undefined, undefined, 'delete'), true);
    }

    if (refocus) {
      const target = focus === 'back' && !backButton.hidden && backButton || focus && accountOptions.querySelector(`[data-value="${focus}"]:not(:disabled)`)
        || mailing && accountOptions.querySelector(`[data-value="${accountMail.sent ? 'email-code' : 'email-new'}"]:not(:disabled)`)
        || !managing && accountOptions.querySelector('button:not(:disabled)')
        || accountOptions;
      target?.focus();
    }
  }

  function hasRecentFlow() {
    const now = Date.now();
    try {
      return [accountFlowKey, accountStartKey].some(key => now - Number(sessionStorage.getItem(key) || 0) < 75 * 60000); // 認証の画面で最長1時間と、そのあとのコードの10分
    } catch (_) {}
    return false;
  }

  // 新しい入口は明示する。旧版の Web 版 MAGI だけ、同一サイトの遷移元で見分ける。
  // パスキー作成の取り消し、コード入力の取り消しは直前の管理操作の開始元に戻す。
  function managementSource(result, ref, recent, from) {
    if (result === 'manage' && ref) return ref;
    if (result === 'manage') {
      if (from === 'magi') return '1';
      if (document.referrer) {
        const previous = new URL(document.referrer);
        if (previous.origin === location.origin && previous.pathname.startsWith('/magi-app/www/')) return '1';
      }
    }
    if (recent && result !== 'sign-in' && (result || !location.hash)) {
      try {
        if (sessionStorage.getItem(accountFlowKey)) return sessionStorage.getItem(accountManageKey);
      } catch (_) {}
    }
    return !location.hash && history.state?.magi;
  }

  async function initAccount(hash = /^#account=([a-z-]+)(?:&ref=([A-Za-z0-9_-]+)|&from=(magi))?$/.exec(location.hash)) {
    const shut = /-shut$/.test(hash?.[1]), rescued = /-rescued$/.test(hash?.[1]), result = hash?.[1]?.replace(/-(shut|rescued)$/, '') || '';
    const recent = hasRecentFlow();
    const source = managementSource(result, hash?.[2], recent, hash?.[3]);
    fromMagi = !!source;
    accountAppRef = fromMagi && source !== '1' ? source : '';
    paintChrome();
    const tipNow = location.hash === '#tip';
    if (tipNow) { needTip(true); history.replaceState(history.state, '', location.pathname + location.search); }
    if (result || source) history.replaceState({ ...history.state, magi: source || null }, '', location.pathname + (result === 'sign-in' ? '' : location.search));
    renderAccount(false);
    try { await refreshAccount(); }
    catch (_) {
      if (panelClosing) return;
      account = { enabled: false, methods: [], user: null };
      setNote(tr('Could not load your account right now. Reload and try again.', 'アカウント情報を読み込めませんでした。再読み込みしてお試しください。'), 'error');
      renderAccount(true);
      return;
    }
    try {
      sessionStorage.removeItem(accountFlowKey);
      const pending = sessionStorage.getItem(accountPendingMethodKey);
      sessionStorage.removeItem(accountPendingMethodKey);
      sessionStorage.removeItem(accountStartKey);
      if (recent && ['signed-in', 'created'].includes(result) && account.user) {
        if (pending && hasOwn(ACCOUNT_METHODS, pending)) safeSet(accountLastMethodKey, pending);
        accountTabs?.postMessage({ account: account.user.ref });
      }
      sessionStorage.removeItem(accountManageKey);
    } catch (_) {}

    if (result && !['sign-in', 'manage'].includes(result) && (recent || (account.user && result.startsWith('confirm-')))) {
      const own = (table, key) => hasOwn(table, key) ? table[key] : undefined;
      const good = account.user && own({
        'signed-in': tr('Signed in.', 'サインインしました。'),
        created: tr('Your account is ready.', 'アカウントを作成しました。'),
        linked: tr('Sign-in method connected.', 'サインイン方法を接続しました。'),
        'linked-google': tr('Google connected.', 'Googleを接続しました。'),
        'linked-github': tr('GitHub connected.', 'GitHubを接続しました。'),
        'linked-line': tr('LINE connected.', 'LINEを接続しました。'),
        'linked-passkey': tr('Existing passkey connected.', '既存のパスキーを接続しました。'),
        'linked-email': tr('Email sign-in connected.', 'メールアドレスでのサインインを設定しました。'),
        ...removedNotes(),
        'passkey-added': tr('New passkey created.', '新しいパスキーを作成しました。'),
        'passkey-done': shut ? tr('Done.', '完了しました。') : tr('Done. If you weren’t asked to create a passkey, try again in about 30 days.', '完了しました。パスキーを作る画面が出なかったときは、30日ほどあとにお試しください。')
      }, result);
      const confirmViewName = !!account.user && /^confirm-(unlink-[a-z]+|add-[a-z]+|passkey-remove|email|password-open|totp-add|codes)$/.test(result) && (result !== 'confirm-passkey-remove' || !!savedPasskey());
      const told = shut ? ' ' + shutNote() : rescued ? tr(' Within 1 hour, remove the passkey you lost and create a new one.', '1時間以内に、失くしたパスキーを外して、新しいパスキーを作ってください。') : '';
      const errors = {
        'in-use': tr('That method belongs to another tk.st account. Nothing was linked. Switch accounts to manage it there.', '別の tk.st アカウントで使われているため、接続できませんでした。「アカウントの切り替え」から、登録したアカウントで管理してください。'),
        denied: tr('Sign-in was canceled or refused.', 'サインインが取り消されたか、断られました。'),
        'confirm-passkey-remove': tr('This confirmation is no longer valid. Start again.', '本人確認が使えなくなりました。もう一度やり直してください。'),
        expired: tr('Sign-in took too long. Try again.', 'サインインの時間が切れました。もう一度お試しください。'),
        limited: tr('No more accounts can be created from this network today.', 'このネットワークからは、今日はもうアカウントを作れません。'),
        blocked: tr('This account cannot be used.', 'このアカウントは使えません。'),
        'confirm-delete': '',
        mismatch: tr('You signed in with a different account, so nothing was changed.', '別のアカウントでサインインしたので、何も変えていません。'),
        ...keptNotes(),
        'too-new-email': tr('You can’t confirm with a method added in the last 7 days. Use an older one.', '追加して7日以内の方法では確認できません。前からある方法を使ってください。'),
        'too-new-password': tr('You can’t confirm with a method added in the last 7 days. Use your passkey or an older one.', '追加して7日以内の方法では確認できません。パスキーか、前からある方法を使ってください。'),
        'too-new-totp': tr('You can’t confirm with a method added in the last 7 days. Use an older one.', '追加して7日以内の方法では確認できません。前からある方法を使ってください。'),
        'use-code': tr('Use your passkey to remove one. If you lost it, sign out, then sign in again with your password and a recovery code.', 'パスキーを外すには、パスキーで確かめてください。失くしたときは、サインアウトして、パスワードとリカバリーコードで入り直してください。'),
        'remove-first': tr('Remove the passkey you lost first. Then you can add a new one.', '先に、失くしたパスキーを外してください。そのあと、新しいパスキーを追加できます。'),
        'passkey-unavailable': tr('Passkeys can’t be added right now. Try again later.', 'いまはパスキーを追加できません。時間をおいてお試しください。'),
        'password-off': tr('Your password is off. Use your passkey or another method. If none works, contact us.', 'パスワードはオフです。パスキーか、ほかの方法で入ってください。入れないときは、お問い合わせください。'),
        'other-email': tr('Not added. Use the same email address as on your profile.', '追加していません。プロフィールと同じメールアドレスでお試しください。'),
        'method-removed': tr('You removed this sign-in method. Use another one.', 'この方法は外してあります。ほかの方法でサインインしてください。'),
        'link-again': tr('An old registration was cleaned up. Add it once more.', '前の登録を片付けました。もう一度追加してください。'),
        'link-pending': tr('The old registration is still being deleted. Try again later.', '前の登録を削除しています。時間をおいてお試しください。'),
        deleting: tr('Your old account is still being deleted. Try again later.', '前のアカウントを削除しています。時間をおいてお試しください。'),
        'delete-finished': tr('Your old account was deleted. You can create a new one.', '前のアカウントの削除が終わりました。新しく作成できます。')
      };
      if (good) setNote(good + told, 'info');
      else if (confirmViewName || result === 'confirm-delete') setNote('');
      else {
        const msg = own(errors, result) ?? tr('Could not sign in. Try again later.', 'サインインできませんでした。時間をおいてお試しください。');
        const infoOnly = ['link-again', 'delete-finished'].includes(result);
        setNote(msg, infoOnly ? 'info' : 'error', result === 'password-off');
      }
      accountDeleting = result === 'confirm-delete' && !!account.user;
      accountView = confirmViewName ? result : account.user ? 'manage' : 'signin';
    } else if (result === 'manage') {
      accountView = account.user ? 'manage' : 'signin';
    } else if (account.user && keptMail()) {
      accountMail = keptMail();
      accountView = 'confirm-email';
    } else if (account.user && keptApp()) {
      accountView = 'confirm-totp-add';
    } else if (account.user && !tipNow && keptTip()) {
      accountTip = keptTip();
      accountView = 'tip';
    } else {
      accountView = account.user ? 'manage' : 'signin';
    }

    if (tipNeeded()) {
      // パスキーを失くした人と、パスワードの入口が閉じた人には、その知らせを先に見せる。次にこのページを開いたときに出す
      const told = shut || rescued;
      if (account.user) { if (told) needTip(true); else if (tipNow || accountView === 'manage') openTip(); else needTip(false); }
      else if (!accountNote) setNote(tipSignIn(), 'info');
    }
    renderAccount(true);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && account && !accountBusy) {
        refreshAccount().then(() => renderAccount(), () => {});
      }
    });
  }

  // 開いたままのこのページで、#tip のリンクを開いたとき
  window.addEventListener('hashchange', () => {
    if (embedded || location.hash !== '#tip') return;
    history.replaceState(history.state, '', location.pathname + location.search);
    if (account?.user && !accountBusy) { if (accountLeave()) { openTip(); renderAccount(true); } return; }
    needTip(true); // まだ読み込んでいるか、サインインしていない。initAccount か、サインインのあとに出す
    if (account && !account.user && !accountBusy) { setNote(tipSignIn(), 'info'); renderAccount(true); }
  });

  window.addEventListener('pagehide', () => { clearTimeout(panelJumpTimer); panelJumpTimer = 0; });
  window.addEventListener('pageshow', event => {
    if (!event.persisted || !account) return;
    accountBusy = false; accountBusyValue = '';
    refreshAccount().catch(() => {}).then(() => renderAccount());
  });

  // テスト用フック（内部状態の確認にのみ利用。CSRF トークンは露出しない）
  window.__tkAccount = {
    get state() { return { account: account ? (({ csrf, ...rest }) => rest)(account) : account, accountView, accountBusy, accountDeleting, accountDraft }; },
    showAccountView, refreshAccount, renderAccount,
  };

  if (embedded) {
    window.addEventListener('message', event => {
      if (event.origin !== host || event.source !== parent) return;
      const data = event.data;
      if (!initialized) {
        if (data?.type !== 'tk-panel:init' || !data.owner || typeof data.owner !== 'string') return;
        initialized = true;
        startPanel(data).catch(() => closePanel('close'));
      } else if (data?.type === 'tk-panel:dismiss') homeLink.click();
      else if (data?.type === 'tk-panel:go' || data?.type === 'tk-panel:stay') prepared?.(data.type === 'tk-panel:go');
      else if (data?.type === 'tk-panel:check' && !accountBusy && !accountHold && !accountCodes) {
        refreshAccount().then(() => renderAccount(), () => {});
      }
    });
    signal('hello');
  } else initAccount();
})();
