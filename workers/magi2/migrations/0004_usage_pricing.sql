-- モデルの組み合わせごとに最後に検証できた価格表を保持する。
CREATE TABLE IF NOT EXISTS magi_usage_pricing (
  model_key TEXT PRIMARY KEY,
  checked   TEXT NOT NULL,
  fx_date   TEXT NOT NULL,
  snapshot  TEXT NOT NULL
);
