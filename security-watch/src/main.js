// 起動。設定（鍵でないもの）は環境変数、鍵と記録は /data（ボリューム）に置く。
import fs from 'node:fs';
import { createStore } from './store.js';
import { createAccessVerifier } from './access.js';
import { createWatcher } from './watcher.js';
import { createServer } from './server.js';
import { generateVapidKeys } from './webpush.js';

const env = process.env;
const list = v => String(v ?? '').split(',').map(s => s.trim()).filter(Boolean);
const config = {
  dataDir: env.DATA_DIR || '/data',
  port: Number(env.PORT || 8080),
  publicOrigin: env.PUBLIC_ORIGIN || 'https://vuln.tk.st',
  umbrelUrl: env.UMBREL_MCP_URL || 'https://umbrel.local/mcp',
  repo: env.GITHUB_REPO || 'tk33r1/st',
  branch: env.GITHUB_BRANCH || 'main',
  pushSubject: env.PUSH_SUBJECT || 'mailto:vuln@tk.st',
};

fs.mkdirSync(config.dataDir, { recursive: true });
const store = createStore(config.dataDir);
if (!store.loadVapid()) {
  store.saveVapid(generateVapidKeys());
  console.log('VAPID の鍵を作った');
}

const verify = createAccessVerifier({
  teamDomain: env.ACCESS_TEAM_DOMAIN,
  aud: env.ACCESS_AUD,
  emails: list(env.ACCESS_EMAILS || 'vuln@tk.st'),
  healthTokens: list(env.ACCESS_HEALTH_TOKENS),
});
const watcher = createWatcher({ store, config });
createServer({ store, config, verify, watcher }).listen(config.port, () => console.log(`security-watch: :${config.port}`));

// 5分ごとに見て、頻度の来た情報源だけ集める（sources.js の SCHEDULE）。
const tick = () => watcher.run().catch(error => console.error(`集める処理が落ちた: ${error.stack || error.message}`));
tick();
setInterval(tick, 5 * 60_000);
