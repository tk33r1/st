-- MAGI (magi2) — IP×日次レート制限
-- 適用: wrangler d1 execute tk-st-magi2-db --file workers/magi2/schema.sql --remote
CREATE TABLE IF NOT EXISTS rate_limit (
  ip    TEXT    NOT NULL,
  day   TEXT    NOT NULL,           -- 'YYYY-MM-DD' (UTC)
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (ip, day)
);

-- 最後に検証できた価格表（migrations/0004_usage_pricing.sql と同じ）
CREATE TABLE IF NOT EXISTS magi_usage_pricing (
  model_key TEXT PRIMARY KEY,
  checked   TEXT NOT NULL,
  fx_date   TEXT NOT NULL,
  snapshot  TEXT NOT NULL
);

-- いいね/絵文字リアクションが付いた回答の request/response 記録
CREATE TABLE IF NOT EXISTS reactions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT    NOT NULL,      -- ISO8601 (UTC)
  ip         TEXT,
  target     TEXT    NOT NULL,      -- 人格コードネーム or 'integrated'
  reaction   TEXT    NOT NULL,      -- 絵文字（'👍' = いいね）
  request    TEXT    NOT NULL,      -- リアクション対象のユーザー発言
  response   TEXT    NOT NULL,      -- リアクション対象の回答内容
  delete_token_hash TEXT,           -- 削除トークンの SHA-256（トークン自体は保存しない）
  fingerprint TEXT                 -- IP と合わせて同じ登録の重複を抑止
);
CREATE INDEX IF NOT EXISTS idx_reactions_created ON reactions (created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_reactions_fingerprint ON reactions (ip, fingerprint);

-- 共通検索の候補クリック（migrations/0002_search_clicks.sql と同じ）
CREATE TABLE IF NOT EXISTS search_clicks (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  day      TEXT    NOT NULL,
  at       INTEGER NOT NULL,
  scope    TEXT    NOT NULL,
  query    TEXT    NOT NULL,
  href     TEXT    NOT NULL,
  list     TEXT    NOT NULL,
  position INTEGER NOT NULL,
  visitor  TEXT    NOT NULL
);

-- 会話の保存（migrations/0003_conversations.sql と同じ）
CREATE TABLE IF NOT EXISTS conversations (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at      TEXT    NOT NULL,
  ip              TEXT,
  conversation_id TEXT,
  theme           TEXT,
  intent          TEXT,
  mode            TEXT,
  request         TEXT    NOT NULL,
  response        TEXT    NOT NULL
);
