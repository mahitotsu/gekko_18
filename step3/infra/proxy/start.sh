#!/bin/bash
# proxy の EC2 が起動するたびに、root で動く（gekko-proxy.service から呼ばれる）。
# 設定と証明書を取り直してから、Squid（VM の出口）、git proxy、nginx（VM の入口）を動かす。
# 入力は /etc/gekko/proxy.env の REGION、BUCKET、CERT_ARN。
set -euxo pipefail
export AWS_DEFAULT_REGION=$REGION
F=/run/gekko-proxy
aws s3 cp --recursive "s3://$BUCKET/proxy/" "$F/"
# 足りないソフトは、最初の起動のときだけ入れる。版は、AMI が指すリポジトリで決まる
rpm -q squid amazon-cloudwatch-agent socat || dnf install -y squid amazon-cloudwatch-agent socat

# ---- nginx と Squid を破られても、EC2 のロールの認証情報を取られないようにする（E12）。サービスの単位で効く
# 入口の nginx には localhost も断る。git proxy だけに許した GitHub 宛ての道を、使わせない（E21）
service_deny() {
  install -d -m 755 "/etc/systemd/system/$1.service.d"
  printf '[Service]\nIPAddressDeny=%s\nRestart=on-failure\nRestartSec=5\n' "$2" > "/etc/systemd/system/$1.service.d/gekko.conf"
}
service_deny squid 169.254.169.254
service_deny nginx '169.254.169.254 localhost'
systemctl daemon-reload

# ---- Squid。VM の起動処理が待っているので、先に動かす
host_of() { aws ssm get-parameter --name "$1" --query Parameter.Value --output text | sed -E 's|^https://([^/:]+).*|\1|'; }
INFERENCE_HOST=$(host_of @PARAM_PREFIX@/gateway/inference-url)
MCP_HOST=$(host_of @PARAM_PREFIX@/gateway/mcp-url)
{ cat $F/allow.txt; echo "$INFERENCE_HOST"; echo "$MCP_HOST"; } > /etc/squid/allow.txt
install -m 644 $F/blocked.txt $F/squid.conf /etc/squid/
# 断った接続にだけ見せる、仮の証明書。名前で、止めたのが誰かを知らせる
[ -f /etc/squid/blocked.key ] || openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj /CN=blocked-by-gekko18-egress \
  -keyout /etc/squid/blocked.key -out /etc/squid/blocked.pem
chown root:squid /etc/squid/blocked.key && chmod 640 /etc/squid/blocked.key
squid -k parse
systemctl restart squid
echo "gekko egress ready"

# ---- git proxy。VM の git に認証情報を持たせず、push 先を許可したリポジトリに絞る（E17、E18）
# つなげる相手は、localhost（Squid）と VM だけ。破られても、Squid を通らずに外へは出られない（E21）
id gitproxy || useradd --system --no-create-home --shell /sbin/nologin gitproxy
install -d -m 755 /etc/gekko-git /usr/local/lib/gekko
install -m 644 $F/git.conf /etc/gekko-git/nginx.conf
install -m 755 $F/git-token.py /usr/local/lib/gekko/
# トークンの置き場所。メモリーの上に置き、root と gitproxy だけが読める。まだなければ、トークンなしで始める
install -d -o root -g gitproxy -m 750 /run/gekko-git-token
[ -f /run/gekko-git-token/auth.map ] || echo 'default "";' > /run/gekko-git-token/auth.map
cat > /etc/systemd/system/gekko-git.service <<'UNIT'
[Unit]
Description=git proxy (nginx)
Wants=gekko-git-tunnel.service
[Service]
User=gitproxy
RuntimeDirectory=gekko-git
LogsDirectory=gekko-git
ExecStart=/usr/sbin/nginx -e stderr -c /etc/gekko-git/nginx.conf -g 'daemon off;'
ExecReload=/bin/kill -HUP $MAINPID
IPAddressDeny=any
IPAddressAllow=localhost @VM_CIDR@
NoNewPrivileges=yes
Restart=on-failure
RestartSec=5
UNIT
cat > /etc/systemd/system/gekko-git-tunnel.service <<'UNIT'
[Unit]
Description=Tunnel from the git proxy to GitHub through Squid
[Service]
User=gitproxy
ExecStart=/usr/bin/socat TCP-LISTEN:9443,bind=127.0.0.1,fork,reuseaddr PROXY:127.0.0.1:github.com:443,proxyport=3128
IPAddressDeny=any
IPAddressAllow=localhost
NoNewPrivileges=yes
Restart=always
RestartSec=5
UNIT
cat > /etc/systemd/system/gekko-git-token.service <<'UNIT'
[Unit]
Description=Renew the GitHub App token of the git proxy
[Service]
Type=oneshot
Environment=AWS_DEFAULT_REGION=@REGION@
ExecStart=/usr/bin/python3 /usr/local/lib/gekko/git-token.py renew @PARAM_PREFIX@ @REPOS@
Restart=on-failure
RestartSec=30
UNIT
cat > /etc/systemd/system/gekko-git-token.timer <<'UNIT'
[Timer]
OnCalendar=*:0/30
UNIT
systemctl daemon-reload
systemctl restart gekko-git-tunnel gekko-git gekko-git-token.timer
# 失敗しても、VM の入口と出口は動かす。取り直しは systemd が続ける
systemctl start --no-block gekko-git-token
echo "gekko git ready"

# ---- Squid の記録を CloudWatch Logs に送る。proxy が止まっても、VM が消えても残る（E14）
/opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl -a fetch-config -m ec2 -s -c file:$F/cloudwatch-agent.json

# ---- nginx
install -m 644 $F/nginx.conf /etc/nginx/nginx.conf
# 証明書を書き出す。秘密鍵は乱数のパスフレーズで暗号化されて届くので、復号して root だけが読めるファイルに置く
umask 077
install -d -m 700 -o root -g root /etc/nginx/tls
T=$(mktemp -d -p /run)
trap 'rm -rf "$T"' EXIT
openssl rand -hex 24 | tr -d '\n' > "$T/pass"
aws acm export-certificate --certificate-arn "$CERT_ARN" --passphrase "fileb://$T/pass" > "$T/export.json"
python3 - "$T" <<'PY'
import json, sys
t = sys.argv[1]
d = json.load(open(f"{t}/export.json"))
open("/etc/nginx/tls/fullchain.pem", "w").write(d["Certificate"].strip() + "\n" + d["CertificateChain"].strip() + "\n")
open(f"{t}/enc.pem", "w").write(d["PrivateKey"])
PY
openssl pkey -in "$T/enc.pem" -passin "file:$T/pass" -out /etc/nginx/tls/key.pem
nginx -t
systemctl restart nginx
echo "gekko proxy ready"
