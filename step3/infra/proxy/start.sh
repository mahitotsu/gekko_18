#!/bin/bash
# proxy の EC2 が起動するたびに、root で動く（gekko-proxy.service から呼ばれる）。
# 設定と証明書を取り直してから nginx を動かす。入力は /etc/gekko/proxy.env の REGION、BUCKET、CERT_ARN。
set -euxo pipefail
aws s3 cp --region "$REGION" "s3://$BUCKET/proxy/nginx.conf" /etc/nginx/nginx.conf
# 証明書を書き出す。秘密鍵は乱数のパスフレーズで暗号化されて届くので、復号して root だけが読めるファイルに置く
umask 077
install -d -m 700 -o root -g root /etc/nginx/tls
T=$(mktemp -d -p /run)
trap 'rm -rf "$T"' EXIT
openssl rand -hex 24 | tr -d '\n' > "$T/pass"
aws acm export-certificate --region "$REGION" --certificate-arn "$CERT_ARN" --passphrase "fileb://$T/pass" > "$T/export.json"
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
