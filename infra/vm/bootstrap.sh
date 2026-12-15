#!/bin/bash
# VM の起動時に root で 1 回動く（user data から呼ぶ）。設計書の 4-3、4-4、4-10〜4-12 を VM の中に作る。
# 入力（環境変数）: GEKKO_USER, GEKKO_REGION, GEKKO_PARAM, GEKKO_GATEWAY_PARAMS, GEKKO_BUCKET
# ソフトは s3://$GEKKO_BUCKET/artifacts/ から取る（scripts/stage-artifacts.sh が置く）。
set -euxo pipefail
VM=/opt/gekko/vm
export AWS_DEFAULT_REGION=$GEKKO_REGION

retry() { for i in $(seq 1 60); do "$@" && return 0; sleep 10; done; return 1; }
# 設定のパラメーターと VM の読み取り権限は、同じスタックの CloudFront（約 15 分）の後にできる。VM はその前に起動するので、長く待つ
wait_long() { for i in $(seq 1 270); do "$@" && return 0; sleep 10; done; return 1; }
param() { aws ssm get-parameter --name "$1" --query Parameter.Value --output text; }
json() { python3 -c "import json,sys; print(json.load(sys.stdin)[sys.argv[1]])" "$1"; }

# ---- 設定（devenv と gateway のスタックが SSM に置く）
CONF=$(wait_long param "$GEKKO_PARAM")
INFERENCE_URL=$(retry param "$GEKKO_GATEWAY_PARAMS/inference-url")
MCP_URL=$(retry param "$GEKKO_GATEWAY_PARAMS/mcp-url")
c() { echo "$CONF" | json "$1"; }
SECRET_JSON=$(wait_long aws secretsmanager get-secret-value --secret-id "$(c client_secret_arn)" --query SecretString --output text)
CLIENT_SECRET=$(echo "$SECRET_JSON" | json client_secret)

# ---- スワップ 2 GB（t3a.small はメモリ 2 GB。code-server、Claude Code、Docker を同時に動かすため）
if [ ! -f /swapfile ]; then
  dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none && chmod 600 /swapfile && mkswap /swapfile
  echo '/swapfile none swap defaults 0 0' >> /etc/fstab
fi
swapon -a

# ---- パッケージ（AL2023 のリポジトリは S3 にあり、ゲートウェイ型の endpoint で届く）
dnf install -y nginx amazon-efs-utils nodejs22 git iptables-nft shadow-utils fuse-overlayfs slirp4netns || \
  dnf install -y nginx amazon-efs-utils nodejs22 git iptables-nft shadow-utils
ln -sf /usr/bin/node-22 /usr/local/bin/node 2>/dev/null || true

# ---- OS ユーザー（4-12）: dev は sudo なし、tokenproxy はログインなし
getent group dev >/dev/null || groupadd -g 2000 dev
id dev >/dev/null 2>&1 || useradd -u 2000 -g 2000 -m -s /bin/bash dev
id tokenproxy >/dev/null 2>&1 || useradd -r -M -s /sbin/nologin tokenproxy
grep -q '^dev:' /etc/subuid || echo 'dev:100000:65536' >> /etc/subuid
grep -q '^dev:' /etc/subgid || echo 'dev:100000:65536' >> /etc/subgid

# ---- 作業領域: 自分の EFS アクセスポイントだけ（4-4、C22）
install -d -o dev -g dev -m 750 /home/dev/work
grep -q ' /home/dev/work ' /etc/fstab || \
  echo "$(c efs_id):/ /home/dev/work efs _netdev,tls,iam,accesspoint=$(c efs_ap_id) 0 0" >> /etc/fstab
retry mount /home/dev/work

# ---- ソフト
fetch() { retry aws s3 cp --only-show-errors "s3://$GEKKO_BUCKET/artifacts/$1" "/tmp/$1"; }
fetch code-server.tar.gz && install -d /opt/code-server && tar -xzf /tmp/code-server.tar.gz -C /opt/code-server --strip-components=1
install -d -o root -g root -m 755 /opt/code-server-ext   # 拡張機能は管理者だけが入れる（C21）
fetch claude-code.tar.gz && install -d /opt/claude-code && tar -xzf /tmp/claude-code.tar.gz -C /opt/claude-code
fetch box-packages.tar.gz && install -d /opt/box && tar -xzf /tmp/box-packages.tar.gz -C /opt/box
ln -sf /opt/box/packages/current/box /usr/local/bin/box
# Box が既定の置き場所（~/.strands/box/packages）を見るときのために、root の持ち物へのリンクを置く
install -d -o dev -g dev -m 700 /home/dev/.strands /home/dev/.strands/box
ln -sfn /opt/box/packages /home/dev/.strands/box/packages
fetch docker.tgz && tar -xzf /tmp/docker.tgz -C /usr/local/bin --strip-components=1
fetch docker-rootless-extras.tgz && tar -xzf /tmp/docker-rootless-extras.tgz -C /usr/local/bin --strip-components=1
chown -R root:root /opt/code-server /opt/claude-code /opt/box
# Box のインストーラーは packages を 700 で作る。dev が実行できるよう、読み取りと実行だけを開ける
chmod -R go+rX,go-w /opt/box
echo 'export PATH=/opt/claude-code/bin:$PATH' > /etc/profile.d/gekko.sh

# ---- 管理者の持ち物（C20）: Box のプロファイル、Claude Code の接続先、Git フックの置き場所
install -d -m 755 /etc/gekko /etc/gekko/box /etc/gekko/git-hooks /etc/claude-code
install -m 644 $VM/box/profile.toml $VM/box/policy.dw /etc/gekko/box/
install -m 644 $VM/claude/managed-settings.json $VM/claude/managed-mcp.json /etc/claude-code/
install -m 755 $VM/ai /usr/local/bin/ai
git config --system core.hooksPath /etc/gekko/git-hooks

# ---- トークンの代理（5 章）: トークンとクライアントの秘密は tokenproxy だけが読める
install -d -o root -g tokenproxy -m 750 /etc/tokenproxy
GW_HOST=$(python3 -c "import sys,urllib.parse as u; print(u.urlparse(sys.argv[1]).netloc)" "$INFERENCE_URL")
MCP_HOST=$(python3 -c "import sys,urllib.parse as u; print(u.urlparse(sys.argv[1]).netloc)" "$MCP_URL")
umask 077
python3 - "$(c client_id)" "$CLIENT_SECRET" "$(c cognito_domain)" "$GW_HOST" "$MCP_HOST" <<'PY' > /etc/tokenproxy/client.json
import json, sys
cid, sec, dom, gw, mcp = sys.argv[1:]
print(json.dumps({"client_id": cid, "client_secret": sec, "token_endpoint": f"{dom}/oauth2/token",
                  "inference_base": f"https://{gw}/inference", "mcp_base": f"https://{mcp}"}))
PY
python3 - "$CONF" "$CLIENT_SECRET" "$(getent group tokenproxy | cut -d: -f3)" <<'PY' > /etc/gekko/authsvc.json
import json, sys
c = json.loads(sys.argv[1])
print(json.dumps({"owner": c["user"], "site_url": c["site_url"], "client_id": c["client_id"], "client_secret": sys.argv[2],
                  "cognito_domain": c["cognito_domain"], "scopes": c["scopes"], "tokenproxy_gid": sys.argv[3]}))
PY
umask 022
chown root:tokenproxy /etc/tokenproxy/client.json && chmod 640 /etc/tokenproxy/client.json
chown root:root /etc/gekko/authsvc.json && chmod 600 /etc/gekko/authsvc.json

# ---- サービス（/opt/gekko は 700 なので、サービスのスクリプトは誰でも読める場所に置く）
install -d -m 755 /usr/local/lib/gekko
install -m 644 $VM/authsvc.py $VM/tokenproxy.py /usr/local/lib/gekko/
install -m 644 $VM/nginx.conf /etc/nginx/nginx.conf
install -m 644 $VM/systemd/*.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now nginx gekko-authsvc gekko-tokenproxy gekko-code-server

# ---- rootless Docker（4-10）: 開発者だけが使う。データはローカルの EBS（~/.local/share/docker）
loginctl enable-linger dev
retry test -d /run/user/2000
sudo -iu dev env XDG_RUNTIME_DIR=/run/user/2000 DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/2000/bus /usr/local/bin/dockerd-rootless-setuptool.sh install --skip-iptables \
  || echo "WARN: rootless Docker の設定に失敗した（C14 で確かめる）"
if aws s3 ls "s3://$GEKKO_BUCKET/artifacts/test-image.tar" >/dev/null 2>&1; then
  fetch test-image.tar && install -o dev -g dev -m 644 /tmp/test-image.tar /home/dev/test-image.tar
fi

# ---- Box の利用状況の送信を止める（最初の box run の前に）
sudo -iu dev /usr/local/bin/box telemetry off || echo "WARN: box telemetry off に失敗した"

rm -f /tmp/*.tar.gz /tmp/*.tgz /tmp/*.tar
echo "gekko bootstrap done"
