#!/bin/bash
# VM の AMI に焼く部分（段階 2 の山 2）。利用者に関係なく、起動のたびに同じになるものだけを入れる。
# Image Builder が AMI を作るときに root で 1 回動かす。焼いていない AMI で起動したときは、bootstrap.sh が先にこれを動かす。
# 入力（環境変数）: GEKKO_REGION, GEKKO_BUCKET
# ソフトは s3://$GEKKO_BUCKET/artifacts/ から取る（scripts/stage-artifacts.sh が置く）。
set -euxo pipefail
export AWS_DEFAULT_REGION=$GEKKO_REGION
retry() { for i in $(seq 1 60); do "$@" && return 0; sleep 10; done; return 1; }

# ---- パッケージ（AL2023 のリポジトリは S3 にあり、ゲートウェイ型の VPC エンドポイントで届く）
dnf install -y nginx amazon-efs-utils nodejs22 git iptables-nft shadow-utils fuse-overlayfs slirp4netns || \
  dnf install -y nginx amazon-efs-utils nodejs22 git iptables-nft shadow-utils
ln -sf /usr/bin/node-22 /usr/local/bin/node 2>/dev/null || true
# AI がテストを VM で動かせるように、言語の道具を入れる（C25、C55）
dnf install -y python3-pip

# ---- OS ユーザー（4-11）: dev は sudo なし、tokenproxy はログインなし
getent group dev >/dev/null || groupadd -g 2000 dev
id dev >/dev/null 2>&1 || useradd -u 2000 -g 2000 -m -s /bin/bash dev
id tokenproxy >/dev/null 2>&1 || useradd -r -M -s /sbin/nologin tokenproxy
grep -q '^dev:' /etc/subuid || echo 'dev:100000:65536' >> /etc/subuid
grep -q '^dev:' /etc/subgid || echo 'dev:100000:65536' >> /etc/subgid

# ---- SSH は使わない（開発者は code-server、管理者は SSM で入る）。接続はセキュリティグループも受けないが、sshd も止める（C55）
systemctl mask --now sshd.service sshd.socket 2>/dev/null || systemctl mask --now sshd.service

# ---- ソフト
fetch() { retry aws s3 cp --only-show-errors "s3://$GEKKO_BUCKET/artifacts/$1" "/tmp/$1"; }
fetch code-server.tar.gz && install -d /opt/code-server && tar -xzf /tmp/code-server.tar.gz -C /opt/code-server --strip-components=1
install -d -o root -g root -m 755 /opt/code-server-ext   # 拡張機能は管理者だけが入れる（C24）
fetch claude-code.tar.gz && install -d /opt/claude-code && tar -xzf /tmp/claude-code.tar.gz -C /opt/claude-code
fetch docker.tgz && tar -xzf /tmp/docker.tgz -C /usr/local/bin --strip-components=1
fetch docker-rootless-extras.tgz && tar -xzf /tmp/docker-rootless-extras.tgz -C /usr/local/bin --strip-components=1
# Claude Code for VS Code。管理者だけが書ける拡張機能の置き場に入れる（C24）
fetch claude-code.vsix && HOME=/root /opt/code-server/bin/code-server --extensions-dir /opt/code-server-ext \
  --install-extension /tmp/claude-code.vsix --force
chown -R root:root /opt/code-server /opt/claude-code /opt/code-server-ext
echo 'export PATH=/opt/claude-code/bin:$PATH' > /etc/profile.d/gekko.sh

# ---- CloudWatch agent（C48）。設定と起動は bootstrap.sh で行う。可視化だけに使うので、失敗しても続ける
if fetch cloudwatch-agent.rpm; then
  rpm -q amazon-cloudwatch-agent >/dev/null 2>&1 || dnf install -y /tmp/cloudwatch-agent.rpm || echo "WARN: CloudWatch agent を入れられなかった（C48）"
fi

# ---- rootless Docker に要るカーネルのモジュール（4-10）。読み込みは bootstrap.sh で行う
printf 'nf_tables\nip_tables\niptable_nat\n' > /etc/modules-load.d/gekko-docker.conf

rm -f /tmp/*.tar.gz /tmp/*.tgz /tmp/*.vsix /tmp/*.rpm
install -d -m 755 /etc/gekko
date -u +%FT%TZ > /etc/gekko/baked
echo "gekko bake done"
