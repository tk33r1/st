# トップページのレイアウトをカスタマイズする

実装済み（2026-12-23）。正本はコード。対象は[トップページ](../../index.html)。

**VS Code の「Customize Layout」を操作の手本にする。** 右上の開閉ボタンの左に、分割した画面を描いたボタンを1つ加える。押すとコマンドパレットの位置に設定一覧が開く。新規訪問時の配置と既存3ボタンの役割は維持する。

## ボタンを押したときの表示

[VS Code の項目定義と表示順](https://github.com/microsoft/vscode/blob/main/src/vs/workbench/browser/actions/layoutActions.ts#L1347-L1512)に沿い、tk.st にある領域を対応させる。下図はデスクトップでの初期状態。実画面では1項目1行で配置図を添え、表示中の領域には目のアイコン、選択中の配置にはチェックを付ける。英語・日本語の切替に対応する。

```text
[Customize Layout] [Side Bar] [Panel] [MAGI]  ▸ ST@portfolio:~

             Customize Layout                ↶  ×
  Visibility ───────────────────────────────────
    Activity Bar                               ◉
    Primary Side Bar                  Ctrl+B   ◉
    Secondary Side Bar (MAGI)                  ◉
    Panel                             Ctrl+J   ◉
    Status Bar                                 ◉
  Primary Side Bar Position ────────────────────
    Left                                       ✓
    Right
  Panel Alignment ──────────────────────────────
    Left
    Right
    Center                                     ✓
    Justify
  Quick Input Position ─────────────────────────
    Top                                        ✓
    Center
  Modes ────────────────────────────────────────
    Full Screen
    MAGI Mode
    Centered Layout
```

- 選択すると即時反映し、同じ項目にフォーカスを残す。クリックまたは上下キーと Enter で続けて変更できる。検索欄は置かず、見出しの ↶ で初期設定に戻し、× または Esc で閉じる。[本家の操作処理](https://github.com/microsoft/vscode/blob/main/src/vs/workbench/browser/actions/layoutActions.ts#L1527-L1595)に合わせる。
- **Visibility** ではアイコン列、ファイルや検索を表示するサイドバー、MAGI、ターミナルを含むパネル、下端のステータスバーを個別に開閉する。tk.st に「ファイル」「編集」などのメニューバーはないため、その行は省く。左端のアイコン列は Activity Bar に当たる。
- **Primary Side Bar Position** で Right を選ぶと、アイコン列とサイドバーが右に移り、MAGI は左へ移る。タイトルバーの開閉ボタンは並べ替えず、アイコンの塗りを実際の位置と開閉に合わせる。
- **Panel Alignment** は下部パネルをどこまで横に広げるかを決める。Center は本文の幅、Left は左のサイドバーの下まで、Right は右のサイドバーの下まで、Justify は両側の下まで。アイコン列は常に外側に残す。左右はメニューを入れ替えても画面上の方向を表す。[公式ガイドの配置図](https://code.visualstudio.com/docs/configure/custom-layout#_panel-alignment)を参照。
- **Quick Input Position** はコマンドパレットと設定一覧が開く位置を上部・中央から選ぶ。タイトルバーの起動ボタンは動かさない。
- **Modes** の Full Screen は左上の緑ボタンと同じブラウザの全画面表示を切り替える。MAGI Mode は既存の MAGI 拡大表示を使い、縮小ボタンで元の配置に戻る。開く前に MAGI を閉じていた場合は、戻ると再び閉じる。Centered Layout は行番号を含む本文を中央に寄せる。幅が狭いときは本文に余白を足さない。

## 本家の機能との区別

| 項目 | VS Code の仕様と tk.st での扱い |
| --- | --- |
| 表示密度 | [Layout Density](https://code.visualstudio.com/docs/configure/custom-layout#_layout-density) は実験的な Modern UI が有効なときだけ表示される。通常の画面に合わせて省く。 |
| モード | [VS Code の標準モード](https://code.visualstudio.com/docs/configure/custom-layout#_customize-layout-control) のうち、Zen Mode だけを MAGI Mode に差し替えた。 |
| サイズ記憶 | [本家は保存時に各領域の寸法を記録する](https://github.com/microsoft/vscode/blob/main/src/vs/workbench/browser/layout.ts#L1682-L1704)。tk.st でもドラッグ後に自動保存し、設定一覧には出さない。 |
| ターミナルの上下左右・アイコン列の上下 | [Panel Position](https://code.visualstudio.com/docs/configure/custom-layout#_panel-position) と [Activity Bar Position](https://code.visualstudio.com/docs/configure/custom-layout#_activity-bar-position) は別メニューにある。今回の一覧から外す。 |
| 用途別プリセット、タブ、パンくず | 前案の独自プリセットと、標準の Customize Layout にないタブ・パンくずの個別操作は加えない。 |

## 画面幅ごとの動き

| 画面幅 | メニューを右にしたとき |
| --- | --- |
| 1156px 以上 | 左に MAGI、中央に本文、右にサイドバーとアイコン列を並べる。 |
| 768〜1155px | サイドバーとアイコン列は右に常設できる。MAGI は左から本文に重ねて開く。 |
| 767px 以下 | アイコン列が表示中なら右端に残し、その内側からサイドバーを開く。MAGI は左から開く。両方を同時に重ねない現行の操作を守る。 |

設定画面はコマンドパレットと同じ位置で開き、左右に最低8pxを確保する。スマホでは画面幅に収め、選択肢の高さを44px以上にする。横向きで高さが足りない場合は設定内をスクロールできるようにする。MAGI の全画面表示中は今と同じくタイトルバーを隠し、戻ると選んだ配置を復元する。

### タイトルバーの実測

調査時点の `d46092b0` を手元の Chromium で読み、外部通信を止めて既存と同じ大きさのボタンを一時的に追加した。下表の値は小数点以下を丸めたもの。タイトルバーの高さはスマホ38px、その他42pxを維持できた。

| 幅 | 1個追加しただけの場合 | 調整案と計測結果 |
| --- | --- | --- |
| 320px | 再読み込みボタンが右へ約6pxはみ出す | 359px 以下では表示名を `ST:~` に短縮。右余白は10px。再読み込み機能と読み上げ名は維持。 |
| 390px | 左のウィンドウボタンと約15pxの間隔 | 現状の余白で収まる。 |
| 768px・820px | 中央のコマンドパレットと約9px重なる | 768〜959px では左右の余白を10px、ボタン列と名前の間を8px、名前と三角印の間を4pxにする。約10pxの間隔が残る。 |
| 960px | パレットとの間隔が約20px | 現状の余白で収まる。 |

## 実装と確認項目

- [開閉ボタン列](../../index.html#L4666)の先頭に18pxのインラインSVGを追加。[コマンドパレット](../../index.html#L17327)からも設定を開ける。一覧は初回に作り、言語が変わるまで再利用する。
- 本文と左右の領域、パネル、境界を[同じグリッド](../../index.html#L1123)に置き、表示中の要素を作り直さずに配置を変える。スマホで重ねて開く領域はパネルの幅計算から外す。幅・高さを指定するCSS変数は必要な要素だけに設定し、本文やチャットには継承させない。
- パネルを MAGI の下まで広げる場合は、ヘッダーと入力欄の高さに合わせてパネルの上限を決める。画面が低くて収まらない間だけ MAGI の下を空ける。設定値は保ち、余裕ができたら元の配置に戻す。
- 閉じたサイドバーはキーボード操作の対象から外す。MAGI モードで入力しても背後の引き出しは閉じない。
- ドラッグした寸法、配置、常設領域の表示設定を端末内の `tk.layout.v1` に保存。スマホの引き出しの開閉や MAGI モードは再訪時に強制しない。保存拒否時もその画面では使える。↶ はレイアウトの設定だけを消し、会話と下書きを残す。
- [トップページのブラウザテスト](../../.github/scripts/test-welcome.mjs)で左右と4種類のパネル配置、画面幅の境目、日英表示、キーボード、サイズの復元、保存拒否、全画面の切替、中央揃え、MAGI モードからの復帰を検査する。
