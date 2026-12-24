#!/usr/bin/env bash
# 画面の検査の道具（Playwright と chromium）を CI に入れる。
#
# 文字とライブラリのパッケージは普段10秒ほどで入るが、GitHub のランナーが最初に使う配布元（azure.archive.ubuntu.com）が
# 遅いことがある（2026-12 の実測で108回中13回が1分を超え、12分の制限で打ち切られた回もあった）。
# 60秒で入らなければ打ち切り、その配布元を外して取り直す。
set -euo pipefail
cd "$(dirname "$0")"
npm ci --no-audit --no-fund

# root で動かす timeout なら、途中の apt まで止められる
deps() { sudo env "PATH=$PATH" timeout -k 5 "$1" node_modules/.bin/playwright install-deps chromium; }
if ! deps "${INSTALL_DEPS_SECONDS:-60}"; then
  echo '::warning::パッケージの取得が遅いか失敗したので、別の配布元から取り直します'
  # 打ち切っても、動き出した dpkg は止まらないことがある。終わるのを待って、途中の設定を済ませる
  for _ in $(seq 30); do sudo dpkg --configure -a && break; sleep 2; done
  echo 'DPkg::Lock::Timeout "120";' | sudo tee /etc/apt/apt.conf.d/99-lock-timeout >/dev/null
  if [ -f /etc/apt/apt-mirrors.txt ]; then sudo sed -i '/azure\.archive\.ubuntu\.com/d' /etc/apt/apt-mirrors.txt; fi
  deps 300
fi
node_modules/.bin/playwright install chromium
