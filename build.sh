#!/usr/bin/env bash
# Cloudflare Pages のビルド。Pages の設定は「ビルドコマンド: bash build.sh」「ビルドの出力先: _site」。
#
# サイトはビルド工程のない静的ファイルだが、リポジトリ直下をそのまま出すと、Worker のコード・
# workflow・AGENTS.md など、サイトでないものまで公開される。ここで公開するファイルだけを _site/ に写し、
# reverse-recaptcha（Vite + React）だけはビルドした結果を置く。URL はリポジトリのパスのまま変わらない。
#
# 手元でも同じものを作って確かめられる（bash build.sh → python3 -m http.server --directory _site）。
# リポジトリのファイルは書き換えない。
set -euo pipefail
cd "$(dirname "$0")"
OUT=_site
SEARCH_BUILD_PYTHON="${SEARCH_BUILD_PYTHON:-python3}"

# 最重要の会話契約を先に検査し、Pagesの本番（main）では実ブラウザ・Java検査の合格も待つ。
# main 以外は見本（*.st-dmt.pages.dev）なので待たない。ブランチ名が分からないときは本番とみなして待つ。
node .github/scripts/magi-chat-contract.mjs
if [ "${CF_PAGES:-}" = "1" ] && [ "${CF_PAGES_BRANCH:-main}" = "main" ]; then
  node .github/scripts/wait-magi-chat-check.mjs
fi

# 公開しないもの。当たったファイルは _site/ に写さない。
# 新しく足すものも、ここに当たらなければ公開される（ページを増やすたびに書き足さなくてよい）。
private() {
  case "$1" in
    .well-known/*) return 1 ;;              # 置く場合は公開する（security.txt など）
    .*|*/.*) return 0 ;;                    # ドットファイル（.github/・.claude/・.gitignore など）
    build.sh|AGENTS.md) return 0 ;;
    workers/*|config/*) return 0 ;;         # Worker のコードと設定（config はデプロイ時に Worker が取り込む）
    magi-app/www/*) return 1 ;;             # MAGI の PWA（出荷物）は公開する
    magi-app/*) return 0 ;;                 # Capacitor の設定・アイコンの元絵・README
    game/reverse-recaptcha/*) return 0 ;;   # ソース。下でビルドした結果を置く
    assets/vendor/*) return 1 ;;            # 同梱ライブラリのライセンス文（LICENSE.*.md を含む）は公開する
    *.md) return 0 ;;                       # README・企画書などの手元の資料
  esac
  return 1
}

# 写す元の一覧。Git が管理しているものだけにする（node_modules や手元の作業ファイルを拾わない）
list() {
  if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    git ls-files -z
  else
    find . -type f -not -path './.git/*' -not -path "./$OUT/*" -not -path '*/node_modules/*' -print0 | sed -z 's#^\./##'
  fi
}

rm -rf "$OUT"
mkdir -p "$OUT"

# 1. 公開するファイルを写す
n=0
while IFS= read -r -d '' f; do
  [ -f "$f" ] || continue                   # 手元で消したがまだコミットしていないもの
  private "$f" && continue
  mkdir -p "$OUT/$(dirname "$f")"
  cp -p "$f" "$OUT/$f"
  n=$((n + 1))
done < <(list)

# 2. reverse-recaptcha をビルドして、ソースのあった場所（/game/reverse-recaptcha/）に置く。
#    vite などは devDependencies なので、NODE_ENV=production の環境でも入るよう --include=dev を付ける
(cd game/reverse-recaptcha && npm ci --include=dev --no-audit --no-fund && npm run build -- --outDir "../../$OUT/game/reverse-recaptcha" --emptyOutDir)

# 公開するHTMLそのものから作る。noindex・転送・重複ページをAIの検索対象から外す。
"$SEARCH_BUILD_PYTHON" .github/scripts/site-search-index.py --root "$OUT"

# 読みは固定wheelと辞書から生成する。辞書・依存・設定は出荷しない。
SEARCH_ENV=.github/scripts/.search-reading-env
"$SEARCH_BUILD_PYTHON" -m venv "$SEARCH_ENV"
SEARCH_PY="$SEARCH_ENV/bin/python"
[ -f "$SEARCH_PY" ] || SEARCH_PY="$SEARCH_ENV/Scripts/python.exe"
"$SEARCH_PY" -m pip install --disable-pip-version-check --require-hashes --only-binary=:all: \
  -r .github/scripts/search-reading-requirements.txt
"$SEARCH_PY" -B .github/scripts/search-reading-index.py --root "$OUT" --output "$OUT"
"$SEARCH_BUILD_PYTHON" -B .github/scripts/search-tree.py --root "$OUT"

# 見本とアカウント管理の共通 CSS をトップページから切り出す
node .github/scripts/check-design-system.mjs --css > "$OUT/design/system.css"
# 中身が変わったら URL も変える（前の CSS がブラウザに残ると、新しい色だけ抜けて見える）
CSS_VERSION="$(cksum < "$OUT/design/system.css" | cut -d ' ' -f 1)"
for section in design account; do
  sed "s/system\\.css\\(['\"]\\)/system.css?v=$CSS_VERSION\\1/g" "$OUT/$section/index.html" > "$OUT/$section/index.tmp"
  grep -Fq "system.css?v=$CSS_VERSION" "$OUT/$section/index.tmp"
  mv "$OUT/$section/index.tmp" "$OUT/$section/index.html"
done

# いま本番に出ている版。進捗ページ（/status/）が、公開が終わったかどうかをこれで見分ける
printf '{"commit":"%s","built_at":"%s"}\n' "${CF_PAGES_COMMIT_SHA:-$(git rev-parse HEAD 2>/dev/null || true)}" \
  "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$OUT/data/deploy.json"

# 3. 出来上がりを確かめる（足りない・余計なものがあれば、デプロイさせずに止める）
fail() { echo "build.sh: $*" >&2; exit 1; }
for f in index.html 404.html 404-game.js _redirects _headers robots.txt sitemap.xml favicon.ico \
         account/index.html account/theme.js account/account.css account/account.js \
         terms/en/index.html privacy/en/index.html \
         game/reverse-recaptcha/index.html magi-app/www/index.html assets/vendor/SOURCES.json \
         assets/japanese-search.js assets/search-ui.js assets/search-ui.css assets/search-data.js assets/search-json-worker.js \
         data/deploy.json status/index.html design/index.html design/system.css data/site-keyword.json data/site-readings.json data/tools-readings.json data/game-readings.json \
         job/nitoridaily/search-readings.json job/retailtechdaily/search-readings.json; do
  [ -f "$OUT/$f" ] || fail "$f が無い"
done
grep -q '/game/reverse-recaptcha/assets/' "$OUT/game/reverse-recaptcha/index.html" \
  || fail 'reverse-recaptcha の index.html がビルド結果になっていない'
for f in AGENTS.md build.sh workers config .github .claude magi-app/package.json game/reverse-recaptcha/src; do
  [ ! -e "$OUT/$f" ] || fail "公開しないはずの $f が入っている"
done
# Cloudflare Pages の上限（1ファイル 25MiB、全体 20,000 ファイル）。超えるとデプロイが通らない
big=$(find "$OUT" -type f -size +25M)
[ -z "$big" ] || fail "25MiB を超えるファイルがある（分けて置く。assets/vendor の split を参照）: $big"
total=$(find "$OUT" -type f | wc -l)
[ "$total" -le 20000 ] || fail "ファイルが $total 件あり、Pages の上限（20,000）を超えている"

echo "build.sh: $n 件を写し、reverse-recaptcha をビルドした（計 $total 件）→ $OUT/"
