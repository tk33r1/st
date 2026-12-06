# security-watch

脆弱性・更新の見張り。Umbrel の Portainer で1つのコンテナとして動かし、`https://vuln.tk.st` で画面を出す。
考え方と区分は [設計書.md](設計書.md)。このファイルは導入と運用の手順。

- npm の依存は持たない（Node.js 24 の標準機能だけ）。ベースイメージの版は Dependabot（docker）が上げる。
- 鍵（Umbrel の MCP・GitHub・VAPID）と記録はボリューム `security-watch-data`（`/data`）にだけ置く。リポジトリにも環境変数にも書かない。
- **入れているアプリの一覧・外部に開いているか・上流の対応表は、画面の設定にだけ書く**（リポジトリは公開）。

## 中身

| ファイル | 内容 |
| --- | --- |
| `src/main.js` | 起動。環境変数の読み込み、VAPID の鍵の作成、5分ごとの周回 |
| `src/watcher.js` | 1周（集める → 照合 → 通知）。失敗した情報源は前の分で判定を続ける |
| `src/sources.js` | 情報源ごとの集め方と頻度（Umbrel の MCP・Dependabot・PR・dependency-watch・KEV・上流の勧告・Node.js・OSV） |
| `src/classify.js` | 危なさの区分（設計書 §4）と通知の文面 |
| `src/server.js` | 画面と API。全リクエストで Access の JWT を確かめる |
| `src/access.js` | Cloudflare Access の JWT の検証 |
| `src/mcp.js` | Umbrel の MCP の呼び出し（使ってよい道具の許可リスト） |
| `src/webpush.js` | Web Push（暗号化と VAPID） |
| `public/` | 画面（PWA）。外から取ってきた文章は `textContent` でだけ描く |

dependency-watch は、公開リポジトリから `dependency-watch.mjs` と照合に要るファイルだけを取り、Node の権限モデルで
作業用のディレクトリしか読み書きできない別プロセスとして流す（`/data` の鍵を読ませない）。

## 試験

```bash
cd security-watch && npm test
```

通信はしない。`main` への push と PR で `.github/workflows/security-watch.yml` も流す。

## 導入（初回）

### 1. Cloudflare Access

1. Zero Trust → Access → Applications → Add → Self-hosted。ドメインは `vuln.tk.st`、ポリシーは Allow・Emails に `vuln@tk.st`。
2. `vuln@tk.st` にワンタイム PIN のメールが届くよう、tk.st の Email Routing で `vuln@tk.st` を自分の受信箱へ転送する。
3. アプリの「Application Audience (AUD) Tag」と、チームのドメイン（`https://<チーム名>.cloudflareaccess.com`）を控える。

### 2. Portainer のスタック

1. `http://umbrel.local:9000` を開く（最初は admin / changeme。すぐに変える）。
2. Stacks → Add stack → Repository。
   - Repository URL: `https://github.com/tk33r1/st`、Reference: `refs/heads/main`、Compose path: `security-watch/compose.yaml`
   - Environment variables:

     | 名前 | 値 |
     | --- | --- |
     | `ACCESS_TEAM_DOMAIN` | 1-3 のチームのドメイン |
     | `ACCESS_AUD` | 1-3 の AUD タグ |
     | `UMBREL_IP` | Umbrel の LAN の IP |
     | `WATCH_PORT` | 省略時 3911 |
     | `ACCESS_HEALTH_TOKENS` | 段階4で GitHub 用の service token の Client ID（`….access`）。それまでは空 |

3. Deploy。コードを更新したら、スタックの「Pull and redeploy」（イメージの作り直しを選ぶ）。

### 3. Cloudflare Tunnel

Zero Trust → Networks → Tunnels → Umbrel のトンネル → Public Hostname を足す。
`vuln.tk.st` → `http://<UMBREL_IP>:3911`。

家の中から `http://<UMBREL_IP>:3911` へ直接来た通信は、JWT が無いので 403 になる。

### 4. 画面の設定

`https://vuln.tk.st` を開き、`vuln@tk.st` で入って「設定」に入れる。

- **Umbrel の MCP の鍵**: Umbrel で watcher 専用の鍵を作る。アプリの操作・App Store・システムの管理だけを許し、ファイルと仮想マシンは許さない。
- **Umbrel の CA**: Umbrel のローカル HTTPS の CA（`Umbrel Local HTTPS CA`）の PEM。サーバーは CA を送ってこないので貼る。
- **GitHub の鍵**: fine-grained token。対象は `tk33r1/st` だけ、権限は Dependabot alerts: Read と Pull requests: Read（段階4で Actions: Write を足す）。
- **アプリの設定（JSON）**: `{ "<アプリID>": { "exposed": true, "upstream": "owner/repo", "policy": "auto" } }`
  - `exposed`: Tunnel 本体と、Tunnel で外に出しているアプリだけ `true`（セキュリティ更新が緊急になる）。
  - `upstream`: 上流の GitHub のリポジトリ。その公開済みの勧告を、入っている版と照らす。
  - `policy`: 段階3の自動更新で使う（`auto` / `ask`。無ければ `ask`）。

保存したら「今すぐ集める」を押し、「見張りの状態」がすべて ✓ になることを確かめる。

### 5. スマホの通知

Galaxy の Chrome で `https://vuln.tk.st` を開き、「この端末で通知を受ける」→「試しに送る」。届けば完了。
ホーム画面に追加しておくと、通知から画面へすぐ戻れる。

## 運用

- 通知は緊急・高の新しい件だけ。文面は件数と区画（例: 「緊急 1件 / Umbrel のアプリ」）だけで、名前や版は画面でだけ見せる。
  同じ件は2回送らない（区分が上がったときはまた送る）。どの端末にも届かなかったときは、次の周で送り直す。
- 情報源が6時間取れないと「高」で通知する。
- `/data` を消すと VAPID の鍵が作り直され、登録した端末は登録し直しになる。
