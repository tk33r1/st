// 集める → 照合する → 知らせる、の1周。情報源ごとの頻度は sources.js の SCHEDULE。
import * as sources from './sources.js';
import { classify, pushSummary } from './classify.js';
import { createMcpClient } from './mcp.js';
import { sendPush } from './webpush.js';

const ORDER = ['umbrel', 'dependabot', 'prs', 'kev', 'node', 'advisories', 'depwatch', 'osv'];
const NOTIFIED_KEEP_MS = 30 * 86400_000;

export function createWatcher({ store, config, fetchImpl = fetch, log = console, now = () => Date.now(), sourceImpl = sources, sendImpl = sendPush }) {
  let running = null, mcp = null, mcpKey = '';

  function mcpFor(settings) {
    const key = `${settings.umbrelToken}|${settings.umbrelCa}`;
    if (!mcp || key !== mcpKey) {
      mcp = createMcpClient({ url: config.umbrelUrl, token: settings.umbrelToken, ca: settings.umbrelCa || undefined });
      mcpKey = key;
    }
    return mcp;
  }

  // 送り先ごとに送り、端末側で消えていた登録は外す。1台にでも届いたら true。
  async function broadcast(payload, vapid) {
    const subs = store.loadSubs();
    const gone = new Set();
    let delivered = false;
    for (const sub of subs) {
      try {
        const r = await sendImpl(sub, payload, { vapid, subject: config.pushSubject, fetchImpl });
        if (r.gone) gone.add(sub.endpoint); else delivered = true;
      } catch (error) {
        log.warn(`通知を送れなかった: ${error.message}`);
      }
    }
    if (gone.size) store.saveSubs(store.loadSubs().filter(s => !gone.has(s.endpoint)));
    return delivered;
  }

  async function notify(state, items, vapid) {
    const fresh = items.filter(i => ['urgent', 'high'].includes(i.level) && !state.notified[`${i.key}|${i.level}`]);
    const summary = pushSummary(fresh);
    if (!summary || !vapid) return;
    // 1台にも届かなかったときは、次の周でまた送る（同じ件で2回送らないのは、届いたときだけ）。
    if (await broadcast(summary, vapid)) for (const i of fresh) state.notified[`${i.key}|${i.level}`] = now();
  }

  async function cycle({ force = false } = {}) {
    const state = store.loadState();
    const settings = store.loadSettings();
    const t = now();
    for (const name of ORDER) {
      const prev = state.sources[name];
      const due = force || !prev || t - prev.at >= sources.SCHEDULE[name] * 60_000 - 60_000;
      if (!due) continue;
      try {
        const ctx = { settings, config, state, fetchImpl, get mcp() { return mcpFor(settings); } };
        const data = await sourceImpl[name](ctx);
        state.sources[name] = { ok: true, at: t, data };
      } catch (error) {
        // 前に取れた分は残し、判定を続ける。失敗が続いた時刻は覚えておく。
        state.sources[name] = { ...prev, ok: false, at: t, error: error.message, failingSince: prev?.ok === false ? (prev.failingSince ?? prev.at) : t };
        log.warn(`${name}: ${error.message}`);
      }
    }
    state.lastCollectedAt = t;
    const items = classify(state, settings, t);
    for (const i of items) state.firstSeen[i.key] ??= t;
    const live = new Set(items.map(i => i.key));
    for (const key of Object.keys(state.firstSeen)) if (!live.has(key)) delete state.firstSeen[key];
    for (const [key, at] of Object.entries(state.notified)) if (t - at > NOTIFIED_KEEP_MS && !live.has(key.split('|')[0])) delete state.notified[key];
    state.items = items.map(i => ({ ...i, firstSeen: state.firstSeen[i.key] }));
    await notify(state, items, store.loadVapid());
    store.saveState(state);
    return state;
  }

  return {
    // 重ならないように1本ずつ回す。
    broadcast,
    run(opts) {
      if (!running) running = cycle(opts).finally(() => { running = null; });
      return running;
    },
  };
}
