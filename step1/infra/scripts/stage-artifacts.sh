#!/bin/bash
# VM に入れるソフトを手元で取り、版を固定して S3 のソフト置き場（artifacts/）に上げる。
# VM はインターネットに出られないので、起動時に vm/bootstrap.sh がここから取る。
# 使い方: scripts/stage-artifacts.sh [バケット名]
#   バケット名を省くと、Gekko18Network の出力 ArtifactBucketName を使う。
#   STAGE_ONLY=1 のときは、infra/.staging に作るだけで上げない。
#   TEST_IMAGE=<イメージ名> を付けると、docker save した tar も上げる（C14 用。ECR は置いていない）。
set -euo pipefail
cd "$(dirname "$0")/.."

CODE_SERVER_VERSION=4.150.0
BOX_VERSION=0.4.1
DOCKER_VERSION=29.10.2
CLAUDE_CODE_VERSION=2.1.347

OUT=$PWD/.staging
rm -rf "$OUT" && mkdir -p "$OUT/work"
W=$OUT/work

echo "code-server $CODE_SERVER_VERSION"
curl -fsSL -o "$OUT/code-server.tar.gz" \
  "https://github.com/coder/code-server/releases/download/v$CODE_SERVER_VERSION/code-server-$CODE_SERVER_VERSION-linux-amd64.tar.gz"

echo "Docker $DOCKER_VERSION（静的バイナリと rootless の追加分）"
curl -fsSL -o "$OUT/docker.tgz" "https://download.docker.com/linux/static/stable/x86_64/docker-$DOCKER_VERSION.tgz"
curl -fsSL -o "$OUT/docker-rootless-extras.tgz" \
  "https://download.docker.com/linux/static/stable/x86_64/docker-rootless-extras-$DOCKER_VERSION.tgz"

echo "Box $BOX_VERSION（公式のインストーラーで署名を確かめて入れ、packages を固める）"
[ "$(uname -sm)" = "Linux x86_64" ] || { echo "Box は Linux x86_64 の手元で取る" >&2; exit 1; }
curl -fsSL -o "$W/box-install.sh" https://raw.githubusercontent.com/strands-agents/box/v$BOX_VERSION/install.sh
mkdir -p "$W/boxhome"
HOME=$W/boxhome BOX_NO_MODIFY_PATH=1 BOX_VERSION=$BOX_VERSION sh "$W/box-install.sh"
PKG=$W/boxhome/.strands/box/packages
case "$(readlink "$PKG/current")" in /*) echo "current のリンクが絶対パス" >&2; exit 1 ;; esac
"$PKG/current/box" --version
tar -czf "$OUT/box-packages.tar.gz" -C "$W/boxhome/.strands/box" packages

echo "Claude Code $CLAUDE_CODE_VERSION"
npm install -g --prefix "$W/claude" --no-fund --no-audit "@anthropic-ai/claude-code@$CLAUDE_CODE_VERSION" >/dev/null
"$W/claude/bin/claude" --version
tar -czf "$OUT/claude-code.tar.gz" -C "$W/claude" .

if [ -n "${TEST_IMAGE:-}" ]; then
  echo "試験用のイメージ $TEST_IMAGE"
  docker pull "$TEST_IMAGE" && docker save -o "$OUT/test-image.tar" "$TEST_IMAGE"
fi

rm -rf "$W"
(cd "$OUT" && sha256sum * > SHA256SUMS && cat SHA256SUMS)

[ "${STAGE_ONLY:-0}" = 1 ] && { echo "STAGE_ONLY=1 なので上げない: $OUT"; exit 0; }
BUCKET=${1:-$(aws cloudformation describe-stacks --region ap-northeast-1 --stack-name Gekko18Network \
  --query "Stacks[0].Outputs[?OutputKey=='ArtifactBucketName'].OutputValue" --output text)}
aws s3 sync "$OUT" "s3://$BUCKET/artifacts/" --delete --region ap-northeast-1
echo "上げた: s3://$BUCKET/artifacts/"
