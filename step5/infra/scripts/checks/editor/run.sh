#!/bin/bash
# AI が書いた文書をエディターで開いても、外へ要求が出ないかを、手元のコンテナで確かめる（段階 4 の F18〜F20、F23、F24）。
# AWS は使わない。外の代わりに手元の受け口（receiver.cjs）を置き、届いた要求を数える。
# 前もって: scripts/stage-artifacts.sh を STAGE_ONLY=1 で動かし、infra/.staging を作る。
# 使い方: scripts/checks/editor/run.sh [結果を置くフォルダー]     初回はイメージ作りに数分、その後は約 2 分
# before は守りを外した設定、after は今の infra/vm/nginx.conf。
# 合格の条件: before の evil.md で要求が届き、after では 0 になる。before も 0 なら、プレビューが開いていないので試験が成り立たない。
set -euo pipefail
H=$(cd "$(dirname "$0")" && pwd); INFRA=$(cd "$H/../../.." && pwd); OUT=${1:-$(mktemp -d)}; mkdir -p "$OUT"; OUT=$(cd "$OUT" && pwd)
docker build -q -t gekko18-editor-check -f "$H/Dockerfile" "$INFRA/.staging" >/dev/null

conf() { # $1: before | after
  sed 's|__WEB_ORIGIN__|http://localhost|' "$INFRA/vm/nginx.conf" | { if [ "$1" = before ]; then grep -v -e 'add_header Content-Security-Policy' -e 'proxy_set_header Cookie ""'; else cat; fi; }
}
check() {
  local m=$1 d=$OUT/$1 n=gekko18-check-$1-$$ flag=--disable-proxy
  [ "$m" = after ] || flag=
  mkdir -p "$d"; chmod 777 "$d"; rm -f "$d"/hits.txt
  conf "$m" > "$d/nginx.conf"
  # Cookie の行き先を見るため、相手を embed.cjs の受け口に替えた写しを 81 番で動かす
  conf "$m" | sed -e 's/listen 80 /listen 81 /' -e 's/127.0.0.1:9000/127.0.0.1:9100/' -e 's/127.0.0.1:8080/127.0.0.1:3200/' -e 's|/run/nginx.pid|/run/nginx2.pid|' > "$d/nginx-cookie.conf"
  docker run -d --rm --name "$n" --network none -e OUT=/out -v "$H:/check:ro" -v "$d:/out" gekko18-editor-check sh -c \
    "node /check/receiver.cjs & exec /opt/code-server/bin/code-server --bind-addr 127.0.0.1:8080 --auth none --disable-file-downloads --disable-file-uploads --disable-telemetry --disable-update-check --disable-workspace-trust $flag --extensions-dir /opt/ext /check/ws" >/dev/null
  docker run -d --rm --name "$n-nginx" --network "container:$n" -v "$d/nginx.conf:/etc/nginx/nginx.conf:ro" -v "$d/nginx-cookie.conf:/etc/nginx/cookie.conf:ro" nginx:alpine \
    sh -c "nginx -c /etc/nginx/cookie.conf && exec nginx -g 'daemon off;'" >/dev/null
  sleep 5
  { timeout 230 docker exec "$n" node /check/screen.cjs; timeout 60 docker exec "$n" node /check/embed.cjs; } > "$d/log.txt" 2>&1 || echo "$m: 試験の途中で止まった" >> "$d/log.txt"
  docker stop -t 1 "$n-nginx" "$n" >/dev/null
}
check before & check after & wait
for m in before after; do echo "===== $m"; cat "$OUT/$m/log.txt"; done
echo "画面の写し: $OUT"
