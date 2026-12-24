# AIモデルの更新管理

AI APIで使うモデルID・画面の表示名の正本は `config/ai-models.json`（プロバイダー → 用途チャネル → モデル設定）。
各設定はAPIに送るモデルID `id` と、画面用の名称 `display_name` を必ず持つ。
MAGIの3社の画面は `display_name` を使い、APIには `id` を送る。日刊の生成元バッジは実際に使ったプロバイダーとIDを記録する。
実運用で直接モデルを選ぶプロバイダーは Anthropic・OpenAI・DeepSeek の3社と、magi2 の言語の判定に使う
TypeSafe AI（Jev。magi2の発言分類・初回言語判定、日刊ニトリのSNS採否、日刊ニトリ・リテールテックのニュース採否に使う、文章を生成しない判定専用のモデル）で、旧MAGIの `magi.tk.st` は
外部バックエンドへの中継だけなので、この仕組みからは背後のモデルを確認・変更できない。
Jev は閾値を調整した判定が黙って変わらないよう、エイリアスではなくバージョン固定の ID（`jev-<版>`。2026-12-19 から LTSafe の `jev-1.16.0`）を使う。`GET /v1/models` はエイリアスしか返さないため、[公式のモデル一覧](https://docs.typesafe.ai/models.md)（Markdown 版）の `Current models` 表にある `Model ID` を一覧として読み、より新しい版があればスモークテストに通ったうえで自動で切り替える（`models_doc_url`・`models_doc_section`・`models_doc_table_key`）。
Jev の API の形・料金・規約・使い方の知見は [JEV.md](JEV.md) にまとめてある。
magi2 の読み上げには Fish Audio（`fishaudio.tts`）の無料版（`s<版>-pro-free`）のうち一番新しいものを使う（2026-12-15 に `s2.1-pro-free` が料金表から消え、`s3-pro-free` へ替えた）。
モデル一覧の API が無いので、[料金の文書](https://docs.fish.audio/developer-guide/models-pricing/pricing-and-rate-limits.md)（Markdown 版）に `ID` の形で載っているものを一覧として読み、より新しい無料版があれば候補にする（`models_doc_url`）。
有料版（`s3-pro` など）へは切り替えない（費用を 0 に保つ）。
週次のスモークテストで `personas.js` の `SPEECH.voice_id` の声を使って短い文を1回読み、MP3 が返ることを確かめる（費用 0）。
キーはリポジトリ Secret の `FISH_AUDIO_API_KEY`（Worker の secret `MAGI_FISH_AUDIO_API_KEY` と同じキーでよい）。未設定の間はスモークテストを飛ばし、新しい版への切り替えも検査できないので見送って Issue で知らせる（`key_optional`）。

## 仕組み

- Pythonの生成処理は `ai_model_registry.py` から正本を読む。`ANTHROPIC_MODEL` / `OPENAI_MODEL` /
  `DEEPSEEK_MODEL` はローカルで別モデルを試す場合だけの上書き手段で、GitHub Actionsの
  実運用workflowでは設定しない。日刊生成は正本を読めなくてもルールベースで号を出す。
- 日刊ニトリ・リテールテックの生成は **Claude Haiku 5.5 → GPT-6 Luna → DeepSeek V4.1 Flash → ルールベース** の順。
  キー未設定・API失敗・JSON不正・記事なしの場合は次へ進む。AnthropicはMessages APIを使い、
  適応的推論 medium・最大16,384出力トークンで呼ぶ。途中終了・拒否・本文なしも失敗として扱い、推論ブロックは本文に混ぜない。
  日刊生成と週次のモデル検査にはRepository Secretの `ANTHROPIC_API_KEY` を渡す。
- Cloudflare Worker（`workers/magi2`・`workers/games`・`workers/dj-request`）は正本のJSONを `import` する。
  wrangler がデプロイ時にバンドルへ取り込むので、正本を変えたら再デプロイで反映される。
- 正本にはモデルIDと表示名だけを置く。モデル一覧・公式のモデル詳細・生成APIのURL、APIキーの環境変数、
  版番号のパターン、スモークテストの中身といったプロバイダー固有の知識は `ai_models.py` の
  `PROVIDERS` にまとめてある。
- `ai-models.yml` は `config/`・`.github/`・`workers/` を触るpushとPRで、正本の形式と、
  管理対象コード（`.github/`・`workers/`・`magi-app/www/`）へのモデルIDの直書きがないことを
  検査する。YAMLのクォートなしの値も拾う。過去の日刊号や技術記事は生成・執筆時点の履歴なので対象外。

## 週次の監視（`ai-model-watch.yml`）

1. **現在のモデルのスモークテスト**。DeepSeekの `flash` チャネルはIDが固定のエイリアスで、
   中身はDeepSeek側で黙って差し替わるため、候補の有無にかかわらず毎週試す。
2. **更新候補の検知**。各社の `/models` APIを見て、OpenAIは同じLuna系列のより新しい世代番号
   （`6` と `6.0` は同じ版として扱う）を、AnthropicはHaiku系列のより新しい世代番号を探す。現在のモデルが一覧から消えていても後継は探す。
   候補はその場でスモークテストにかけ、**合格したものだけ**を正本に書く。
   Anthropic・OpenAIは限定した系列の公式表記（`Claude Haiku <版>`・`GPT-<版> Luna`）に合わせて
   `display_name` も同時に更新する。
   DeepSeekは公式の「Models & Pricing」のモデルID列と「MODEL VERSION」行を対応させ、
   使用中のエイリアスの実モデル名を取得する。表示名が変わった場合もスモークテストに通ったものだけを
   正本の `display_name` に書く。取得失敗・表の形式変更・対応が曖昧な場合は前回の表示名を保持し、Issueで知らせる。
   確認日時だけでは正本を更新しないので、版が同じなら毎週PRは増えない。
3. **確認なしで切り替える**（本人指定 2026-12-15。「基本的に新しいモデルを使う。新しいモデルがあれば確認不要で替える」）。
   正本が変わっていれば、PR を作らずに main へコミットする（`push-with-retry.sh`）。ほかの要確認事項（停止予定、一覧の取得失敗など）があっても切り替えは止めない。
   以前の運用のレビュー用PR（ブランチ `automation/ai-model-update`）が残っていれば閉じる。
   GitHub Actions の生成処理は main への反映の後から新しい設定を使う。
4. **関係する Worker を公開する**（`plan` → `deploy` ジョブ）。公開する Worker は会社 → Worker の表を手で持たず、
   `workers/<名前>/` の .js が `aiModels.<会社>` か `aiModels[…]`（会社を動的に選ぶ magi2）で読んでいるかから決める（`workers_using`）。
   いまは Anthropic・OpenAI が `magi2`・`games`・`dj-request`、TypeSafe が `magi2`・`dj-request`、DeepSeek・Fish Audio が `magi2`。
   main の最新をそのまま出すので、まだ公開するつもりのない変更が main にあると一緒に出てしまう（2026-12-15、MAGI の更新履歴の追記も出た）。
   そこで `ai-model-deploy-plan.mjs` が、本番の版に残したコミット（`wrangler deploy --message`。Cloudflare の API で読むだけ）から
   公開するコミットまでに、その Worker のバンドルに入るファイル（wrangler の試し組み立ての metafile）と `wrangler.toml`・`migrations/` が、
   モデルの設定と人格カード（`data/magi-context.json`）以外で変わっていないときだけ公開する。ほかの変更があるとき、本番のコミットが読めないとき
   （手元から注記なしで出した版・`-dirty`）は公開を見送って知らせる。見送った Worker は、その変更を出してよくなったときに「Deploy Worker」で出す
   （新しいモデルも一緒に出る。Actions から出せば記録が残り、次からは自動で公開できる）。
   公開は手動と同じ `deploy-worker-core.yml` なので、magi2 は同じ SHA の MAGI Chat Gate に通ってから出る。
   判断してから公開するまでに手で別の版を出していたら、古いコードで上書きしないように止めて知らせる（判断したときの版IDを `expected-version-id` で渡す）。
   同じ Worker の公開は、手動と自動を合わせて1つずつ進む。
   表示名だけの変更も `workers/magi2` の公開でトップページと配布済みのMAGIアプリに反映される。
   `/magi2/models` の `model` は3社共通で画面用の表示名、`model_id` は実際にAPIへ指定するIDを返す。
5. **知らせる**のは、人の判断か調査が要るときだけ。スモークテストの失敗、現在のモデルが一覧にない、停止予定日がある、公式ページから一覧を読み取れない、新しい版が検査に通らない、
   キーが無くて新しい版を検査できない、main への反映の失敗があれば、Issue「AIモデル更新監視で確認が必要」を作成または追記し、実行も失敗にする。
   Worker を本番に出せなかったとき（見送り・確かめる段階の失敗・公開の失敗・途中の取り消し）は Issue「AIモデルの切り替えの公開が止まった」を作る。
   **様子見だけ**（混雑・障害（HTTP 429・5xx・接続エラー）で確かめられなかった、DeepSeek の表示名が読めなかった）のときは知らせず、実行の概要に残して成功にする。
   実物のモデルの答えは揺れるので、応答の中身の検査が不合格なら同じ会社だけ1回やり直し、2回とも不合格のときだけ失敗にする（`run_smoke`。
   2026-12-14〜16 に、本番に関係ない揺れで3回知らせたため）。やり直しで合格したものは「参考」に残す。混雑・障害は `post_json` が再試行済みなので、やり直さない。
   本文は通知メールで最初の数行だけ読んでも分かるように、**結論 → やること → 様子見でよいもの → 自動で済んだこと → 参考 → 詳しい記録（折りたたみ）** の順に書く
   （`ai_models.py report`・`deploy-notice`。`update`・`smoke` が `--summary-out` で書き出した結果から組み立てる）。本人に向けた文では「Issue」と書かない。
   スモークテストの失敗には、本番で同じ呼び出しをしている機能を添える（`SMOKE_AREAS`）。
   判定と本文は `test-ai-model-watch.py`・`test-ai-model-deploy-plan.mjs` が外部へ送らずに確かめる（`ai-models.yml`）。

### スモークテストの中身

実運用の呼び出し方を最小の形でなぞる。呼び出し方を変えたら `ai_models.py` の `smoke_*` も合わせる。

| プロバイダー | 試すこと | なぞっている利用箇所 |
| --- | --- | --- |
| Anthropic | 本番と共通のMessages API・適応的推論 medium（sampling指定なし）・JSON本文・正常終了 | 日刊生成（一次プロバイダー） |
| OpenAI | 推論 medium（temperature なし）・JSON出力 | 日刊生成（Anthropic が失敗したときのフォールバック） |
| OpenAI | 非推論・sampling指定なし・本文出力 | 現行ゲームAPI（OpenAI採用中だけ） |
| Anthropic | 非推論・sampling指定なし・本文出力。DJは検索強制（high）→JSONスキーマの2段階で、実検索URLを既存のカード検査へ渡す | ゲーム・背景カードの移行候補。`wrangler.toml`でAnthropicを採用した箇所だけ週次実行し、未採用の候補を自動送信しない |
| OpenAI | 本番設定の人格、サイト候補を含む入力、画像なし／data URL画像あり | magi2 の Strategist。推論・トークン上限・揺らぎ・top_pを `DEFAULTS` と `PERSONA_TEMPERATURE` から読む |
| OpenAI | 本番設定の推論・上限・ストリーミング、サイト候補を含む入力 | magi2 のライトの統合。推論時にsamplingを送らない本番の組立てを使う |
| OpenAI | 推論 medium（temperature なし）・strictなJSONスキーマ（enum と配列） | magi2 の討議の判定の答え直し。本番の `DEBATE` を読む |
| OpenAI | Responses API・Web 検索の強制（`tool_choice: required`）・推論 high・strict な JSON スキーマ | DJ ブースの曲の背景カード（OpenAI採用中だけ）。検索が実行されたことまで確かめる |
| DeepSeek | temperature 0.2・JSON出力 | 日刊生成（Anthropic・OpenAI が失敗したときのフォールバック） |
| DeepSeek | 本番設定の推論・上限・揺らぎ・top_p、サイト候補を含む画像なし／画像あり入力 | magi2 の Enthusiast |
| Anthropic | 本番のMessages API・推論なし・effort low・samplingなし、画像なし／base64画像あり | magi2 の Humanist |
| Anthropic | adaptive・effort medium・出力上限8192・正常なtextと終端を持つstream | magi2 のダークの統合 |
| Anthropic | 非推論・effort low・出力上限4000・textのみ・正常終了 | MAGIの人格カードとX素材（共通API） |
| Anthropic | 本番の非推論・JSONスキーマ。true/falseと空の議題の整合を検査 | 議題化 |
| OpenAI | 本番の答え直し（`aux_fallback`）の非推論・strictなJSONスキーマ・元の役割の上限。議題化と同じ検査 | 議題化のLunaでの答え直し（Anthropicの失敗時） |
| OpenAI | 本番の非推論・strictなJSONスキーマ。選択なし／1件の固定JSONと実在候補の検査 | 404とチャットのページ選び。Haikuは上限3件を超えたため採用を見送った |
| TypeSafe | 本番`INTENT_CLASSIFY`と共通のchoice。A1初回5問・継続4問、A2初回7問・継続6問、DJ初回2問、旧画面1問、画像付き分類2組（固定のJPEG `.github/scripts/fixtures/magi-images/`＋`TypeSafe-Danger-Zone-Images: true`。看板の住所・営業時間で place/fresh=no、英語資料＋日本語の質問で language=ja。ほかの TypeSafe の検査の後に回し、失敗の知らせは「画像付き分類」として止め方（`CLASSIFY_IMAGES_ENABLED`）を案内する）。音楽説明research/no・最新research/yes・曲案内music/no、所在地を渡す/渡さない（place yes/no）を含め、形式と明確な例のchoiceを検査。確信度の閾値は品質評価で確認する | magi2の発言分類・初回言語判定と互換経路・画像付き分類 |
| OpenAI / Anthropic | 本番の`requestBody`によるlowの事実回答の正常stream。Webは本番`researchRequestBody`によるResponses / Messagesのmedium・検索・ネイティブ引用を、同じ`research.js`で検査。表示前のJSON照合も同じスキーマ・番号検査で試し、過去の開幕記事だけから現在の開催を断定しない固定例を使う。候補のIDだけ置換する | A2の事実回答とWeb確認（回答の正確さ・最新性は別の品質評価） |
| TypeSafe | System One APIのnoul質問を候補の数だけ1回に。`eval-site-rank.mjs --smoke-payload` が本番の `rankPayload` と手元の索引で組んだ決まった3問（日英。評価セットと重ねない）で、全候補の答えが有効で、期待するページが閾値以上か（npm の依存を読まない） | 404のサイト内検索の② |
| TypeSafe | System One APIのnoul質問。本番の `nitori_social_filter.py` の採否基準で、テレビ台・通常の贈り物を採用し、PR・株を除外できるか | 日刊ニトリのX・TikTok内容判定 |
| TypeSafe | System One APIのnoul質問。本番の `daily_news_filter.py` の採否基準で、食品売り場の技術導入と英語の店舗技術記事を採用し、食品紹介のみ・一般AI記事を除外できるか | 日刊リテールテックの国内・海外ニュース候補 |
| TypeSafe | System One APIのnoul質問。本番の `daily_news_filter.py` のニトリ用採否基準で、英語の出店・N＋を採用し、投資推奨・同名別物を除外できるか（ブランド名救済前の判定） | 日刊ニトリの国内・海外ニュース候補 |

Anthropicのモデル一覧は `ANTHROPIC_API_KEY`、OpenAIは `OPENAI_API_KEY`、DeepSeekは `DEEPSEEK_API_KEY`、TypeSafe は `TYPESAFE_API_KEY` を使う。
`TYPESAFE_API_KEY` は Worker の `MAGI_TYPESAFE_API_KEY` と同じキーでよい。
Actionsの日刊生成・TikTok取得・週次スモークテストでも、TypeSafeが401・402・403、または残高・枠不足の429を
返したら `typesafe_alert.py` がResendでメール通知する（通常の回数制限の429・通信障害・5xxは対象外）。
Repository Secretsに `RESEND_API_KEY`・`ALERT_FROM`・`ALERT_TO` が必要で、magi2と同じ値でよい。
`ALERT_TO` はカンマ区切りで複数可。宛先を公開リポジトリに書かず、WorkerのsecretもActionsには自動で引き継がれない。
同じPython実行中の同じHTTPステータスは1通にまとめ、送信失敗時は次のAPI失敗で再試行する。
キー・記事・投稿・上流の応答本文は通知に含めない。通知未設定・送信失敗でも従来の判定失敗時の処理を続ける。
OpenAI・DeepSeek・Anthropicは既存のRepository Secretを使う。Workerのsecretは別管理。Geminiの監視は撤去し、Workerの旧キーだけは公開後2週間のロールバック用に保持する。
レビュー用PRを自動作成するには、GitHubのリポジトリ設定で Actions にPull Requestの作成を
許可しておく。許可されていない場合も、workflowは失敗内容をIssueで通知する。
ボットが作ったPRでは `ai-models.yml` が走らない（GITHUB_TOKEN の push は workflow を起動しない）が、
`update` が書き込み後に同じ検査を実行している。

## 手元での操作

```bash
# 正本の形式と直書きの検査（APIキー不要）
python .github/scripts/ai_models.py check

# モデル一覧・公式のモデル詳細から新しい版や表示名を探し、スモークテストに通れば正本へ反映する（3社のAPIキーが必要）
python .github/scripts/ai_models.py update

# 正本のモデルで実APIの最小互換性テスト（3社のAPIキーが必要。少額のAPI利用が発生）
python .github/scripts/ai_models.py smoke
```

新しいAIプロバイダーを追加するときは、正本にモデルIDを、`ai_models.py` の `PROVIDERS` に
認証環境変数・URL・チャネルの版番号パターン・スモークテストを追加する。
モデル一覧を提供しない会社は、公式の変更履歴を機械取得できるか確認し、できなければ自動更新の
対象にせず、停止予定を人間が確認する運用にする。

MAGIのJev smokeは `magi-search-config.mjs` が本番と同じ `INTENT_CLASSIFY` と `classificationPayload` から初回4問・継続3問・DJと旧画面の言語1問を組み立てる。回答の形と明確なケースのchoiceを検査し、確信度の閾値は品質評価で確認する。404とチャットのページ選択はcommentを含まない共通スキーマを使う。

3人格・統合は `DEFAULTS.models.persona`／`synthesizer` と本番の `requestBody` からリクエストを作る。更新候補の確認ではモデルIDだけを置換する。人格は途中終了でも空でない本文を受け付け、統合は正常なストリーム終端を必須とする。Jevには賛否の問い（yes）と通常相談（no）を含め、回答のtypeを送った問いと照合する。`test-magi-smoke.py` は外部APIを呼ばず、設定の引継ぎ・サイト選択の両指示・Jevの両choiceとtype・人格と統合の完了条件を確認し、push／PRのCIでも実行する。

ページ選択は、本番の指示を使う4ケースで `daily` が全件nullでも失敗にしない。有効な日刊検索の有無はログに記録する。nullableの両側は、同じ本番スキーマ・推論・上限で指定JSONを返す2ケースとして独立に確認する。固定JSONの期待値を本番指示のケースへ適用しない。

MAGI採決の議題化は同じ抽出で本番のスキーマ・推論強度・上限を使い、Anthropicのsmokeで構造化応答と本文の形式を確認する。採否の一致はsmokeの合否に使わず、品質とタグ率を実API評価で別に測る。票の補助AIは30/30件の有効な札を確認したため撤去し、コードの票解析・前回票の引き継ぎを回帰検査する。
