#!/bin/bash
# VM に入れるソフトを手元で取り、版を固定して S3 のソフト置き場（artifacts/）に上げる。
# VM は起動時に vm/bootstrap.sh がここから取る。版を固定し、取得元のサイトに起動のたびに頼らないため。
# 使い方: scripts/stage-artifacts.sh [バケット名]
#   バケット名を省くと、Gekko18Network の出力 ArtifactBucketName を使う。
#   STAGE_ONLY=1 のときは、infra/.staging に作るだけで上げない。
#   TEST_IMAGE=<イメージ名> を付けると、docker save した tar も上げる（C32 用。ECR は置いていない）。
set -euo pipefail
cd "$(dirname "$0")/.."

CODE_SERVER_VERSION=4.150.0
DOCKER_VERSION=29.10.2
CWAGENT_VERSION=1.300075.0b2061   # OTLP の受信には 1.300070.0 以上が要る
CWAGENT_KEY=937616F3450B7D806CBD9725D58167303B789C72   # AWS の文書にある公開鍵の指紋
CLAUDE_CODE_VERSION=2.1.351   # CLI と VS Code の拡張機能で同じ版にそろえる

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

echo "CloudWatch agent $CWAGENT_VERSION（署名を確かめる）"
CWA=https://amazoncloudwatch-agent.s3.amazonaws.com
curl -fsSL -o "$OUT/cloudwatch-agent.rpm" "$CWA/amazon_linux/amd64/$CWAGENT_VERSION/amazon-cloudwatch-agent.rpm"
curl -fsSL -o "$W/cwagent.sig" "$CWA/amazon_linux/amd64/$CWAGENT_VERSION/amazon-cloudwatch-agent.rpm.sig"
curl -fsSL -o "$W/cwagent.gpg" "$CWA/assets/amazon-cloudwatch-agent.gpg"
mkdir -m 700 "$W/gnupg"
gpg --homedir "$W/gnupg" -q --import "$W/cwagent.gpg"
gpg --homedir "$W/gnupg" --status-fd 1 --verify "$W/cwagent.sig" "$OUT/cloudwatch-agent.rpm" 2>/dev/null \
  | grep -q "VALIDSIG $CWAGENT_KEY" || { echo "CloudWatch agent の署名が合わない"; exit 1; }

echo "Claude Code $CLAUDE_CODE_VERSION"
npm install -g --prefix "$W/claude" --no-fund --no-audit "@anthropic-ai/claude-code@$CLAUDE_CODE_VERSION" >/dev/null
"$W/claude/bin/claude" --version
tar -czf "$OUT/claude-code.tar.gz" -C "$W/claude" .

echo "Claude Code for VS Code $CLAUDE_CODE_VERSION（linux-x64）"
# code-server は VS Code Marketplace を使えない（利用規約）ので、Open VSX から取る
curl -fsSL -o "$OUT/claude-code.vsix" \
  "https://open-vsx.org/api/Anthropic/claude-code/linux-x64/$CLAUDE_CODE_VERSION/file/Anthropic.claude-code-$CLAUDE_CODE_VERSION@linux-x64.vsix"
unzip -p "$OUT/claude-code.vsix" extension/package.json | grep -q "\"version\": \"$CLAUDE_CODE_VERSION\""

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
