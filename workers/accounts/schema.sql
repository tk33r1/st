-- tk.st のアカウント（workers/accounts）
-- npx wrangler d1 execute tk-st-accounts-db --remote --config accounts/wrangler.toml --file accounts/schema.sql
--
-- 秘密の値（セッション・サインインの途中の合い鍵）は SHA-256 だけを置く。Auth0 のトークンとメールアドレスは保存しない（パスキーを足す間だけ、本人のトークンを暗号にして login_transactions に置く）。

CREATE TABLE IF NOT EXISTS users (
  id         TEXT PRIMARY KEY,                 -- 乱数の UUID。Auth0 の ID とは分ける
  status     TEXT NOT NULL DEFAULT 'active',   -- active / blocked / deleting（Auth0 側の削除待ち。ほかのデータは消えている）/ removing（外した方法だけの、Auth0 側の削除待ち）
  name       TEXT NOT NULL DEFAULT '',         -- サインインの方法から取った名前。本人が決めた名前（sync_items の profile）があれば、そちらを出す
  sync_seq   INTEGER NOT NULL DEFAULT 0,       -- 同期の通し番号。sync_items.rev に配る
  sync_epoch INTEGER NOT NULL DEFAULT 1,       -- 同期の世代。アカウントの削除で進み、古い世代の書き込みを断る
  created_at INTEGER NOT NULL
);

-- サインインの方法。1人が複数の方法を持てる（Auth0 の無料プランは統合できないので、ここで束ねる）
CREATE TABLE IF NOT EXISTS identities (
  issuer     TEXT NOT NULL,
  sub        TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  method     TEXT NOT NULL,                    -- google / github / line / passkey（Auth0 のデータベース接続。パスワードの人も含む）
  created_at INTEGER NOT NULL,
  PRIMARY KEY (issuer, sub),
  UNIQUE (user_id, method)
);

CREATE TABLE IF NOT EXISTS web_sessions (
  secret_hash TEXT PRIMARY KEY,                -- ブラウザは Cookie の前半（変わらないほう）、アプリは合い鍵の SHA-256
  user_id     TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  used_at     INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL                 -- 期限。ブラウザは作った日の90日後のまま。アプリは使うたびに延ばし、90日後より後になることで見分ける（src/index.js の lasting）。0 は、安全のために終わらせた印（最後に使ってから7日で消す）
);
CREATE INDEX IF NOT EXISTS idx_web_sessions_user ON web_sessions (user_id);

CREATE TABLE IF NOT EXISTS login_transactions (
  state_hash   TEXT PRIMARY KEY,
  browser_hash TEXT NOT NULL,                  -- 始めたブラウザの Cookie
  intent       TEXT NOT NULL,                  -- login / link / unlink / passkey / passkey-remove / email / password-open / totp-add / codes / add / delete
  user_id      TEXT,                           -- login 以外のときの本人
  method       TEXT,                           -- link・add で足す方法、unlink で外す方法、passkey-remove で外すパスキーの ID。アプリへの合図（used = 3）では、入った方法。login で「パスキーで続ける」から来た分は、最初に始めたときからの期限
  nonce        TEXT NOT NULL,
  verifier     TEXT NOT NULL,                  -- 通常は PKCE の verifier 文字列（43文字）。intent = 'passkey'（used = 0）で表示設定を添えた場合のみ JSON {v: 1, pkce, display: {theme, accent}} を一時保持し、callback は旧形式（43文字）と新形式の両方を読み分ける
  expires_at   INTEGER NOT NULL,
  used         INTEGER NOT NULL DEFAULT 0      -- 1: 使った。2: delete・unlink・passkey-remove・email・password-open・totp-add・codes・add の本人確認が済み、最後の確認を待っている（verifier は、確かめた方法。email は、送ったコードの hash と試した回数も。totp-add は、暗号にした新しい鍵。passkey は、パスキーを作るページを開いている間の印で、暗号にした本人のトークンと Auth0 の1回分の印。表示設定は渡す前に除き、登録が済むとトークンも消して作ったパスキーの ID だけにする）。3: Android アプリへの合図（state_hash は合図、verifier はアプリの challenge）。4: 合い鍵に替えた。5: パスワードは合ったか、未確認のパスキーが残っている人の本人確認で、メールか認証アプリのコードを待っている（verifier は、メールのコードの hash、認証アプリの人かどうか、試した回数、戻るページ。本人確認なら verify と、確かめた方法 proven も。パスキー追加で表示設定があるときは proven.display に保持し、再送後も残す）。6: メールアドレス変更の Auth0 更新中ロック（並行更新を防ぎ、失敗時は 2 に戻して再試行できる）
);

-- 回数の制限（UTC の日ごと。IP はソルト付きのハッシュ）
CREATE TABLE IF NOT EXISTS counters (
  key   TEXT NOT NULL,
  day   TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (key, day)
);

-- 同期するデータ。app は magi、meditation（id は progress、rev と body は完遂段階）、achievements（id は record、body はトップページで取った実績の時刻と、途中まで集めたものの JSON。rev は書くたびに進む）、profile（id は name と icon。本人が決めた名前（magi の呼び方と同じものにそろえる）と、縮小したアイコンの data URL。rev は決まった番号）、passkey（id は Auth0 のパスキーの ID、body は本人が付けた名前）、password（id は gate。body は open:時刻 その時刻（ミリ秒）まではパスキーがあってもパスワードで入れると本人が決めた、shut 閉じて知らせた、seen 断っただけでまだ知らせていない。id が set の行はパスワードがある印、none の行は updated_at のときには無かった印（どちらか1行）。id が reset の行は、パスワードを変えるメールを頼んだ時刻か、変えたかを聞けなかった時刻。遅くとも約8日で消す。id が told の行は、新しいパスワードを本人に知らせた印で、body はその変わった時刻）、device（id は web_sessions の secret_hash、body はその端末とブラウザの種類の JSON。サインインが終わったら毎日の片付けで消す）、session（id は web_sessions の secret_hash、body はサインインの状態の JSON。Cookie の後半の hash と渡した時刻（src/turn.js）、入った方法 by、Auth0 に聞いた時刻 seen。サインインが終わったら毎日の片付けで消す）、passkey-told（id は、本人に知らせたか、前からあったと覚えたパスキーの ID。id が空の行は、一度でも一覧を見た印で、消すと初めて見る人として扱う）、passkey-ok（id は、本人がサインインを済ませて確かめたパスキーの ID）、app-browser（id は、認証アプリのコードを入れたことのあるブラウザの Cookie の hash、updated_at は最後に入った時刻。180日で消す）、totp（id が key の行は、認証アプリの暗号にした鍵と、最後に受け付けたコードの番号。id が code:… の行は、まだ使っていないリカバリーコードの hash。1行に1つ）、tip（id は code。投げ銭に使ったアドレスへ送った確認のコードの hash、投げ銭の key、試した回数、期限の JSON。確かめたら消し、残ったものは毎日の片付けで消す）
CREATE TABLE IF NOT EXISTS sync_items (
  user_id    TEXT NOT NULL,
  app        TEXT NOT NULL,
  id         TEXT NOT NULL,                    -- chat:<会話ID> / set:<設定名>
  rev        INTEGER NOT NULL,
  body       TEXT,                             -- JSON。消したものは NULL
  size       INTEGER NOT NULL DEFAULT 0,       -- UTF-8 のバイト数
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, app, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_items_rev ON sync_items (user_id, app, rev);
CREATE INDEX IF NOT EXISTS idx_sync_items_reset ON sync_items (updated_at) WHERE app = 'password' AND id = 'reset';

-- まだだれのアカウントにも付いていない投げ銭。key は、支払いのメールアドレスか GitHub の番号を、IP_SALT で元に戻しにくくした値。
-- 名前、金額、メッセージは置かない。付けたらすぐ消し、付かないまま1年たったものは毎日の片付けで消す
CREATE TABLE IF NOT EXISTS tips (
  key        TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL                  -- 最後に知らせが来た時刻
);
