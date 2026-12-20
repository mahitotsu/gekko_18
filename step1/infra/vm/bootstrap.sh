#!/bin/bash
# VM の起動時に root で 1 回動く（user data から呼ぶ）。設計書の 4-2〜4-4、4-10〜4-12、5 章を VM の中に作る。
# 入力（環境変数）: GEKKO_USER, GEKKO_REGION, GEKKO_PARAM, GEKKO_OWNER_SUB_PARAM, GEKKO_GATEWAY_PARAMS, GEKKO_BUCKET
# ソフトは s3://$GEKKO_BUCKET/artifacts/ から取る（scripts/stage-artifacts.sh が置く）。
set -euxo pipefail
VM=/opt/gekko/vm
export AWS_DEFAULT_REGION=$GEKKO_REGION

retry() { for i in $(seq 1 60); do "$@" && return 0; sleep 10; done; return 1; }
# 設定のパラメーターは VM と並行して作られ、所有者の sub は利用者を作るまでできない。VM はその前に起動しうるので、長く待つ
wait_long() { for i in $(seq 1 270); do "$@" && return 0; sleep 10; done; return 1; }
param() { aws ssm get-parameter --name "$1" --query Parameter.Value --output text; }
json() { python3 -c "import json,sys; print(json.load(sys.stdin)[sys.argv[1]])" "$1"; }

# ---- 設定（devenv と gateway のスタックが SSM に置く）
CONF=$(wait_long param "$GEKKO_PARAM")
# 所有者の sub は、scripts/create-test-users.sh が利用者を作るときに書く（設計書 4-2）
OWNER_SUB=$(wait_long param "$GEKKO_OWNER_SUB_PARAM")
INFERENCE_URL=$(retry param "$GEKKO_GATEWAY_PARAMS/inference-url")
MCP_URL=$(retry param "$GEKKO_GATEWAY_PARAMS/mcp-url")
c() { echo "$CONF" | json "$1"; }

# ---- スワップ 2 GB（t3a.small はメモリ 2 GB。code-server、Claude Code、Docker を同時に動かすため）
if [ ! -f /swapfile ]; then
  dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none && chmod 600 /swapfile && mkswap /swapfile
  echo '/swapfile none swap defaults 0 0' >> /etc/fstab
fi
swapon -a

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

# ---- 作業領域: 自分の EFS アクセスポイントだけ（4-4、C20）
install -d -o dev -g dev -m 750 /home/dev/work
grep -q ' /home/dev/work ' /etc/fstab || \
  echo "$(c efs_id):/ /home/dev/work efs _netdev,tls,iam,accesspoint=$(c efs_ap_id) 0 0" >> /etc/fstab
retry mount /home/dev/work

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
chown -R root:root /opt/code-server /opt/claude-code
chown -R root:root /opt/code-server-ext
echo 'export PATH=/opt/claude-code/bin:$PATH' > /etc/profile.d/gekko.sh
# code-server の端末で、選択した文字をクリップボードに写す（Claude Code の CLI の出力を持ち出すため）
install -d -o dev -g dev /home/dev/.local /home/dev/.local/share /home/dev/.local/share/code-server /home/dev/.local/share/code-server/Machine
install -o dev -g dev -m 644 $VM/code-server/machine-settings.json /home/dev/.local/share/code-server/Machine/settings.json

# ---- 管理者の持ち物（C23）: Claude Code の接続先、Git フックの置き場所
install -d -m 755 /etc/gekko /etc/gekko/git-hooks /etc/claude-code
install -m 644 $VM/claude/managed-mcp.json /etc/claude-code/
# 利用の可視化（C48）: 開発者の名前を OTel の resource 属性に足す。値は AI が偽れるので、指標にだけ使う（C49）
python3 - "$GEKKO_USER" $VM/claude/managed-settings.json <<'PY' > /etc/claude-code/managed-settings.json
import json, sys
user, path = sys.argv[1:]
s = json.load(open(path))
s["env"]["OTEL_RESOURCE_ATTRIBUTES"] = (
    f"user.id={user},user.email={user}@example.com,team.id=gekko18,department=poc,environment=poc")
print(json.dumps(s, indent=2))
PY
chmod 644 /etc/claude-code/managed-settings.json
git config --system core.hooksPath /etc/gekko/git-hooks

# ---- トークンプロキシ（4-11、5 章）: 設定は root:tokenproxy 640。web クライアントは公開クライアント（PKCE）で、秘密はない。トークンはファイルに置かない
install -d -o root -g tokenproxy -m 750 /etc/tokenproxy
GW_HOST=$(python3 -c "import sys,urllib.parse as u; print(u.urlparse(sys.argv[1]).netloc)" "$INFERENCE_URL")
MCP_HOST=$(python3 -c "import sys,urllib.parse as u; print(u.urlparse(sys.argv[1]).netloc)" "$MCP_URL")
umask 077
python3 - "$CONF" "$OWNER_SUB" "$GW_HOST" "$MCP_HOST" <<'PY' > /etc/tokenproxy/client.json
import json, sys
c = json.loads(sys.argv[1])
owner_sub, gw, mcp = sys.argv[2:]
print(json.dumps({"owner_sub": owner_sub, "site_url": c["site_url"], "client_id": c["client_id"],
                  "cognito_domain": c["cognito_domain"], "scopes": c["scopes"],
                  "inference_base": f"https://{gw}/inference", "mcp_base": f"https://{mcp}"}))
PY
umask 022
chown root:tokenproxy /etc/tokenproxy/client.json && chmod 640 /etc/tokenproxy/client.json

# ---- サービス（/opt/gekko は 700 なので、サービスのスクリプトは誰でも読める場所に置く）
install -d -m 755 /usr/local/lib/gekko
install -m 644 $VM/tokenproxy.py /usr/local/lib/gekko/
install -m 644 $VM/nginx.conf /etc/nginx/nginx.conf
install -m 644 $VM/systemd/*.service /etc/systemd/system/
# ブラウザの接続が切れてから、この秒数で code-server が終了し、VM も終了する（設計書 4-3）
echo "CODE_SERVER_IDLE_TIMEOUT_SECONDS=$(c idle_timeout_seconds)" > /etc/gekko/code-server.env
chmod 644 /etc/gekko/code-server.env
systemctl daemon-reload
systemctl enable --now nginx gekko-tokenproxy gekko-code-server

# ---- CloudWatch agent: Claude Code の OTel のメトリクスを 127.0.0.1:4318 で受け、インスタンスロールで署名して送る（C48）
# 可視化だけに使うので、失敗しても起動処理は続ける
if fetch cloudwatch-agent.rpm && { rpm -q amazon-cloudwatch-agent >/dev/null 2>&1 || dnf install -y /tmp/cloudwatch-agent.rpm; }; then
  /opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl -a fetch-config -m ec2 -s -c file:$VM/cloudwatch-agent.json \
    || echo "WARN: CloudWatch agent を起動できなかった（C48）"
else
  echo "WARN: CloudWatch agent を入れられなかった（C48）"
fi

# ---- rootless Docker（4-10）: 開発者だけが使う。データはローカルの EBS（~/.local/share/docker）
# iptables を有効にする。無効（--skip-iptables）だと、既定のブリッジに NAT ができず、コンテナが外へ出られない。
# setuptool は nf_tables が読み込まれているかを確かめ、なければ設定を止める
printf 'nf_tables\nip_tables\niptable_nat\n' > /etc/modules-load.d/gekko-docker.conf
modprobe nf_tables; modprobe ip_tables; modprobe iptable_nat
loginctl enable-linger dev
retry test -d /run/user/2000
sudo -iu dev env XDG_RUNTIME_DIR=/run/user/2000 DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/2000/bus /usr/local/bin/dockerd-rootless-setuptool.sh install \
  || echo "WARN: rootless Docker の設定に失敗した（C25、C32 で確かめる）"
if aws s3 ls "s3://$GEKKO_BUCKET/artifacts/test-image.tar" >/dev/null 2>&1; then
  fetch test-image.tar && install -o dev -g dev -m 644 /tmp/test-image.tar /home/dev/test-image.tar
fi

rm -f /tmp/*.tar.gz /tmp/*.tgz /tmp/*.tar /tmp/*.rpm
echo "gekko bootstrap done"
