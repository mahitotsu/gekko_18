#!/bin/bash
# proxy の EC2 が起動するたびに、root で動く（gekko-proxy.service から呼ばれる）。
# 設定と証明書を取り直してから、Squid（VM の出口）と nginx（VM の入口）を動かす。
# 入力は /etc/gekko/proxy.env の REGION、BUCKET、CERT_ARN。
set -euxo pipefail
export AWS_DEFAULT_REGION=$REGION
F=/run/gekko-proxy
aws s3 cp --recursive "s3://$BUCKET/proxy/" "$F/"
# Squid と CloudWatch agent は、最初の起動のときだけ入れる。版は、AMI が指すリポジトリで決まる
rpm -q squid amazon-cloudwatch-agent || dnf install -y squid amazon-cloudwatch-agent

# ---- nginx と Squid を破られても、EC2 のロールの認証情報を取られないようにする（E12）。サービスの単位で効く
for s in nginx squid; do
  install -d -m 755 /etc/systemd/system/$s.service.d
  printf '[Service]\nIPAddressDeny=169.254.169.254\nRestart=on-failure\nRestartSec=5\n' > /etc/systemd/system/$s.service.d/gekko.conf
done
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
