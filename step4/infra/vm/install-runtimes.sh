#!/bin/bash
# 作業領域に残っているリポジトリのランタイムを入れる。gekko-runtimes.service が、VM の起動時に開発者の権限で動かす。
# Web サイトのチェックを外して起動したときは動かない。mise.toml に書かれたコマンドも、確認なしで動くため。
# モノレポの下のフォルダーは、上の mise.toml と違う分だけを書く。上で入れても下の分は入らないので、フォルダーごとに入れる
log=~/.local/state/gekko-runtimes.log
mkdir -p ~/.local/state
exec > "$log" 2>&1
echo "$(date +%T) 開始"
find ~/work \( -name node_modules -o -name .git -o -name .venv \) -prune -o -type f -name mise.toml -print0 | sort -z |
  while IFS= read -r -d '' f; do
    d=$(dirname "$f")
    echo "$(date +%T) $d"
    # 1 つが失敗しても、残りは続ける
    (cd "$d" && timeout 600 mise install --yes < /dev/null) || echo "$(date +%T) 失敗: $d"
  done
echo "$(date +%T) 終了"
