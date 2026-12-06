// Umbrel の MCP（Streamable HTTP）を呼ぶ。Watcher が使ってよい道具だけを許す（設計書 §7）。
// Umbrel の HTTPS は自前の CA で署名されているので、その CA だけを信頼して繋ぐ。
import https from 'node:https';
import http from 'node:http';

// 段階2は読むだけ。update_app・install_os_update は段階3で足す。
export const ALLOWED_TOOLS = new Set(['list_apps', 'get_app_status', 'get_app_details', 'get_app_store_details', 'check_os_update']);

function post(url, headers, body, { ca, timeout = 30000 }) {
  const u = new URL(url);
  const lib = u.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(u, { method: 'POST', headers: { ...headers, 'Content-Length': Buffer.byteLength(body) }, ca, timeout }, res => {
      const chunks = [];
      let size = 0;
      res.on('data', c => { size += c.length; if (size > 5_000_000) req.destroy(new Error('MCP の応答が大きすぎる')); else chunks.push(c); });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error('MCP が時間内に答えない')));
    req.on('error', reject);
    req.end(body);
  });
}

// 応答は JSON か SSE（event: message の data 行）のどちらか。
export function parseRpc(res, id) {
  const type = String(res.headers['content-type'] ?? '');
  const messages = [];
  if (type.includes('text/event-stream')) {
    for (const block of res.text.split(/\r?\n\r?\n/)) {
      const data = block.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
      if (data) messages.push(JSON.parse(data));
    }
  } else if (res.text.trim()) {
    const parsed = JSON.parse(res.text);
    messages.push(...(Array.isArray(parsed) ? parsed : [parsed]));
  }
  const msg = messages.find(m => m && m.id === id);
  if (!msg) throw new Error('MCP の応答に結果が無い');
  if (msg.error) throw new Error(`MCP のエラー: ${msg.error.message ?? msg.error.code}`);
  return msg.result;
}

export function createMcpClient({ url, token, ca, postImpl = post }) {
  if (!token) throw new Error('Umbrel の MCP の鍵が未設定');
  let session = null, nextId = 1;
  const base = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };

  async function rpc(method, params, notify = false) {
    const id = notify ? undefined : nextId++;
    const headers = { ...base, ...(session ? { 'Mcp-Session-Id': session } : {}), 'MCP-Protocol-Version': '2025-06-18' };
    const res = await postImpl(url, headers, JSON.stringify({ jsonrpc: '2.0', method, params, ...(notify ? {} : { id }) }), { ca });
    if (res.status === 404 && session) { session = null; throw new Error('MCP のセッションが切れた'); }
    if (res.status < 200 || res.status >= 300) throw new Error(`MCP: HTTP ${res.status}`);
    if (res.headers['mcp-session-id']) session = res.headers['mcp-session-id'];
    return notify ? null : parseRpc(res, id);
  }

  async function connect() {
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'tk.st-security-watch', version: '1' } });
    await rpc('notifications/initialized', {}, true);
  }

  // 道具の結果（text の JSON）を読んで返す。
  async function call(name, args = {}) {
    if (!ALLOWED_TOOLS.has(name)) throw new Error(`許していない道具: ${name}`);
    if (!session) await connect();
    let result;
    try {
      result = await rpc('tools/call', { name, arguments: args });
    } catch (error) {
      if (session) throw error;
      await connect(); // セッション切れは1回だけ繋ぎ直す
      result = await rpc('tools/call', { name, arguments: args });
    }
    const text = (result?.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('');
    if (result?.isError) throw new Error(`MCP の ${name}: ${text.slice(0, 200)}`);
    return JSON.parse(text);
  }

  return { call };
}
