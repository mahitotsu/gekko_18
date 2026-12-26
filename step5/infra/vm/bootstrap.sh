#!/bin/bash
# VM の起動時に root で 1 回動く（user data から呼ぶ）。設計書の 4-2〜4-4、4-10〜4-12、5 章を VM の中に作る。
# 入力（環境変数）: GEKKO_REGION, GEKKO_PARAMS（SSM パラメーターの接頭辞）, GEKKO_BUCKET, GEKKO_PROXY（AI と開発者が使う Squid の host:port）, GEKKO_ADMIN_PROXY（管理用の Squid の host:port）
# 誰の環境かは、起動した Web function が付けた Owner タグを、インスタンスメタデータから読む。
# ソフトは AMI に焼いてある（vm/bake.sh、Image Builder）。焼いていない AMI なら、先に bake.sh を動かす。
# 段階ごとに GEKKO_TS の行で時刻を出す（起動の待ちの内訳を測るため）。
set -Eeuxo pipefail
# 失敗したら、コンソールの出力にも残す。Squid に届かないと、SSM でも入れないため
trap 'tail -n 20 /var/log/gekko-bootstrap.log > /dev/console' ERR
ts() { echo "GEKKO_TS $(date +%s.%N | cut -c1-14) $1"; }
ts start
VM=/opt/gekko/vm
export AWS_DEFAULT_REGION=$GEKKO_REGION

retry() { for i in $(seq 1 60); do "$@" && return 0; sleep 10; done; return 1; }
param() { aws ssm get-parameter --name "$1" --query Parameter.Value --output text; }
json() { python3 -c "import json,sys; print(json.load(sys.stdin)[sys.argv[1]])" "$1"; }

# ---- 管理用の Squid を使えるのは、root とトークンプロキシだけにする。その先（ssm、monitoring、Cognito、Gateway）は、AWS の全アカウントに
# 共用のホストで、AI が別の認証情報を持ち込むと、持ち出しの道になる。開発者のコンテナ（rootless）の通信も、開発者のユーザーで出る。
# 規則を入れられなければ、set -e で起動処理が止まり、code-server は始まらない
id tokenproxy >/dev/null 2>&1 || useradd -r -M -s /sbin/nologin tokenproxy   # 焼いていない AMI では、まだない
for u in 0 "$(id -u tokenproxy)"; do
  iptables -w -A OUTPUT -p tcp --dport "${GEKKO_ADMIN_PROXY#*:}" -m owner --uid-owner "$u" -j ACCEPT
done
iptables -w -A OUTPUT -p tcp --dport "${GEKKO_ADMIN_PROXY#*:}" -j REJECT --reject-with tcp-reset

# ---- 外への道は、proxy の EC2 の Squid だけ。S3 はエンドポイント、メタデータと自分自身へは直接つなぐ。
# この設定は道順を教えるだけで、守りではない。変えても、経路とセキュリティグループが止める
S3=s3.$GEKKO_REGION.amazonaws.com
NO_PROXY_HOSTS=localhost,127.0.0.1,169.254.169.254,$S3,.$S3,.s3.dualstack.$GEKKO_REGION.amazonaws.com
install -d -m 755 /etc/gekko
proxy_env() {
  cat <<EOF
HTTP_PROXY=http://$1
HTTPS_PROXY=http://$1
NO_PROXY=$NO_PROXY_HOSTS
http_proxy=http://$1
https_proxy=http://$1
no_proxy=$NO_PROXY_HOSTS
NODE_USE_ENV_PROXY=1
EOF
}
proxy_env "$GEKKO_ADMIN_PROXY" > /etc/gekko/admin-proxy.env   # 管理用のサービスと、この起動処理
CA=/etc/gekko/egress-ca.pem
BUNDLE=/etc/pki/tls/certs/ca-bundle.crt
{
  proxy_env "$GEKKO_PROXY"
  # Squid が TLS を解くので、その CA を信頼させる。OS の一覧を見ないソフトの分
  printf 'NODE_EXTRA_CA_CERTS=%s\nPIP_CERT=%s\nREQUESTS_CA_BUNDLE=%s\nSSL_CERT_FILE=%s\n' "$CA" "$BUNDLE" "$BUNDLE" "$BUNDLE"
  # GitHub の認証情報は Squid が付ける。VM で聞かれても、入れるものはない
  echo GIT_TERMINAL_PROMPT=0
  # npm install が自動で送る npm audit は POST で、Squid が断る。記録に混ざるので送らない
  echo npm_config_audit=false
} > /etc/gekko/proxy.env
chmod 644 /etc/gekko/proxy.env /etc/gekko/admin-proxy.env
# すでに proxy が決まっていれば変えない。Claude Code はサンドボックスの中で自分の proxy を設定するが、bash はその中でも
# このファイルを読むことがある（SHLVL が小さく標準入力がソケットのとき）。上書きすると、中から外へ出られなくなる
echo '[ -n "${HTTPS_PROXY:-}" ] || { set -a; . /etc/gekko/proxy.env; set +a; }' > /etc/profile.d/gekko-proxy.sh
set -a; . /etc/gekko/admin-proxy.env; set +a
# proxy は VM と並んで起動する。10 分待っても応えなければ、使えない VM を残さずに終了する
squid_up() { timeout 2 bash -c "exec 3<>/dev/tcp/${GEKKO_PROXY/://}" 2>/dev/null; }
for i in $(seq 1 600); do squid_up && break; sleep 1; done
squid_up || { echo "gekko: Squid ($GEKKO_PROXY) did not answer. Terminating." > /dev/console; systemctl poweroff; exit 1; }
ts egress
# Squid の CA。証明書だけで、秘密鍵は proxy の EC2 にある。Squid は証明書を置いてから応えるので、ここで読めば最新
retry param "$GEKKO_PARAMS/egress-ca" > $CA.new
openssl x509 -in $CA.new -noout
install -m 644 $CA.new $CA && rm $CA.new
install -m 644 $CA /etc/pki/ca-trust/source/anchors/gekko18-egress.pem
update-ca-trust
ts ca
# 管理者が入るための SSM Agent
install -d -m 755 /etc/systemd/system/amazon-ssm-agent.service.d
printf '[Service]\nEnvironmentFile=/etc/gekko/admin-proxy.env\n' > /etc/systemd/system/amazon-ssm-agent.service.d/gekko-proxy.conf
systemctl daemon-reload
systemctl restart --no-block amazon-ssm-agent

# ---- 誰の環境か。違う値を読んでも、ロールが他人の設定と EFS を拒む
instance_tag() {
  local token
  token=$(curl -sf -m 5 -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 300') &&
    curl -sf -m 5 -H "X-aws-ec2-metadata-token: $token" http://169.254.169.254/latest/meta-data/tags/instance/$1
}
GEKKO_USER=$(retry instance_tag Owner)
[[ $GEKKO_USER =~ ^[a-z][a-z0-9-]*$ ]]

# ---- 設定。共通の分は Users スタックが、1 人ずつの分と所有者の sub は登録用の Lambda が SSM に置く。1 人ずつの値を優先する
COMMON=$(retry param "$GEKKO_PARAMS/common")
OWN=$(retry param "$GEKKO_PARAMS/users/$GEKKO_USER/config")
CONF=$(python3 - "$COMMON" "$OWN" <<'PY'
import json, sys
c = {**json.loads(sys.argv[1]), **json.loads(sys.argv[2])}
c["site_url"] = f"https://{c['user']}.{c['domain']}"
c["web_origin"] = f"https://{c['domain']}"
print(json.dumps(c))
PY
)
OWNER_SUB=$(retry param "$GEKKO_PARAMS/users/$GEKKO_USER/owner-sub")
INFERENCE_URL=$(retry param "$GEKKO_PARAMS/gateway/inference-url")
MCP_URL=$(retry param "$GEKKO_PARAMS/gateway/mcp-url")
c() { echo "$CONF" | json "$1"; }
ts config

# ---- 焼いていない AMI（AL2023 のまま）なら、ここで焼く部分を入れる
if [ ! -f /etc/gekko/baked ]; then
  GEKKO_REGION=$GEKKO_REGION GEKKO_BUCKET=$GEKKO_BUCKET bash $VM/bake.sh
fi
ts baked

# ---- OS ユーザーの名前を、利用者名にそろえる。誰の環境かが、端末とファイルの所有者で分かる
# AMI には dev で焼いてある。名前だけを変え、番号（2000）とホーム（/home/dev）は変えない。EFS の所有者は番号で決まる。
# 使用済みの名前は usermod が断り、起動処理が止まる（登録用の Lambda が先に断る）
if [ "$GEKKO_USER" != dev ] && id dev >/dev/null 2>&1; then
  usermod -l "$GEKKO_USER" dev
  groupmod -n "$GEKKO_USER" dev
  sed -i "s/^dev:/$GEKKO_USER:/" /etc/subuid /etc/subgid
fi
[ "$(id -u "$GEKKO_USER")" = 2000 ]
ts user

# ---- スワップ 2 GB（t3a.small はメモリ 2 GB。code-server、Claude Code、Docker を同時に動かすため）
if [ ! -f /swapfile ]; then
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile
  echo '/swapfile none swap defaults 0 0' >> /etc/fstab
fi
swapon -a

# ---- 本人の EFS: 自分のアクセスポイントだけ（4-4、C20）。work/ が作業領域で、home/ に個人の設定と AI の会話を残す。
# home/ を ~/work の外に置くのは、AI がサンドボックスの中から書けないようにするため。
# 中身は開発者と AI が書いたものなので、root では触らない。リンクをたどって、VM のファイルを書き換えられるのを防ぐ
as_dev() { sudo -u "$GEKKO_USER" env HOME=/home/dev "$@"; }
install -d -o 2000 -g 2000 -m 750 /home/dev/.efs /home/dev/work
grep -q ' /home/dev/.efs ' /etc/fstab || cat >> /etc/fstab <<EOF
$(c efs_id):/ /home/dev/.efs efs _netdev,tls,iam,accesspoint=$(c efs_ap_id) 0 0
/home/dev/.efs/work /home/dev/work none bind,_netdev,x-systemd.requires-mounts-for=/home/dev/.efs 0 0
EOF
retry mount /home/dev/.efs
as_dev bash -s < $VM/persist-home.sh
[ ! -L /home/dev/.efs/work ]
mount /home/dev/work
ts efs

# ---- 開発者の code-server の設定
# code-server の端末で、選択した文字をクリップボードに写す（Claude Code の CLI の出力を持ち出すため）
install -d -o 2000 -g 2000 /home/dev/.local /home/dev/.local/share /home/dev/.local/share/code-server /home/dev/.local/share/code-server/Machine
# 誰の環境かを見分けられるように、タブの題名に利用者名を出し、画面の上の帯を利用者ごとの色にする。端末のプロンプトにも出す。
# 表示だけで、守りには使わない（開発者も AI も変えられる）
hostnamectl set-hostname "$GEKKO_USER"
python3 - "$GEKKO_USER" $VM/code-server/machine-settings.json <<'PY' > /run/machine-settings.json
import colorsys, hashlib, json, sys
user, path = sys.argv[1:]
hue = int(hashlib.sha256(user.encode()).hexdigest(), 16) % 360
color = "#" + "".join(f"{round(c * 255):02x}" for c in colorsys.hls_to_rgb(hue / 360, 0.3, 0.6))
s = json.load(open(path))
s["window.title"] = user + "${separator}${dirty}${activeEditorShort}${separator}gekko18"
s["workbench.colorCustomizations"] = {
    "titleBar.activeBackground": color, "titleBar.inactiveBackground": color,
    "titleBar.activeForeground": "#ffffff", "titleBar.inactiveForeground": "#ffffffcc",
    # 「Restricted Mode」などの帯も同じ色の上に出るので、文字を白にする
    "banner.background": color, "banner.foreground": "#ffffff", "banner.iconForeground": "#ffffff"}
print(json.dumps(s, indent=2))
PY
install -o 2000 -g 2000 -m 644 /run/machine-settings.json /home/dev/.local/share/code-server/Machine/settings.json

# ---- 管理者の持ち物（C23）: Claude Code と Codex の接続先、Git フックの置き場所
install -d -m 755 /etc/gekko/git-hooks /etc/claude-code /etc/codex
install -m 644 $VM/claude/managed-mcp.json /etc/claude-code/
install -D -m 644 $VM/mise/config.toml /etc/mise/config.toml
install -m 644 $VM/codex/requirements.toml $VM/codex/models.json /etc/codex/
# 通信のきまりとビルドの書き方を、両方の AI に同じ文で伝える
install -m 644 $VM/ai-instructions.md /etc/claude-code/CLAUDE.md
{ python3 -c 'import json, sys; print("developer_instructions =", json.dumps(open(sys.argv[1]).read(), ensure_ascii=False))' $VM/ai-instructions.md
  cat $VM/codex/managed_config.toml; } > /etc/codex/managed_config.toml
chmod 644 /etc/codex/managed_config.toml
# 開発者に渡す skill。同じものを、両方の AI の管理者の場所に置く。開発者は変えられない（段階 5 の検証計画 3-1）
install -d -m 755 /etc/claude-code/.claude/skills /etc/codex/skills
for d in /etc/claude-code/.claude/skills /etc/codex/skills; do cp -r $VM/skills/. $d/; chmod -R u=rwX,go=rX $d; done
# Claude Code の「フォルダーの信頼」の確認を、作業領域の分だけ済ませておく。記録は ~/.claude.json にあり、VM と一緒に消える。
# いつも同じフォルダーを開くので、毎回聞いても見分けには使えない。中の各リポジトリは、そこで直接始めたときに聞かれる
as_dev python3 - <<'PY'
import json, os
path = os.path.expanduser("~/.claude.json")
if not os.path.lexists(path):
    json.dump({"projects": {"/home/dev/work": {"hasTrustDialogAccepted": True}}}, open(path, "w"))
    os.chmod(path, 0o600)
PY
# 両方の AI のサンドボックスに書き込みを許す場所（codex/requirements.toml と claude/managed-settings.json）。先に作っておく
as_dev mkdir -p /home/dev/.local/share/mise /home/dev/.local/state/mise /home/dev/.cache /home/dev/.npm
# 利用の可視化（C48）: 開発者の名前を OTel の resource 属性に足す。値は AI が偽れるので、指標にだけ使う（C49）
OTEL_ATTRS="user.id=$GEKKO_USER,user.email=$GEKKO_USER@example.com,team.id=gekko18,department=poc,environment=poc"
python3 - "$OTEL_ATTRS" $VM/claude/managed-settings.json <<'PY' > /etc/claude-code/managed-settings.json
import json, sys
attrs, path = sys.argv[1:]
s = json.load(open(path))
s["env"]["OTEL_RESOURCE_ATTRIBUTES"] = attrs
print(json.dumps(s, indent=2))
PY
chmod 644 /etc/claude-code/managed-settings.json
git config --system core.hooksPath /etc/gekko/git-hooks
# 外に出られるのは HTTPS だけなので、SSH の書き方の URL を読み替える。GitHub の認証情報は Squid が付けるので、VM には要らない
for u in git@github.com: ssh://git@github.com/; do
  git config --system --add url.https://github.com/.insteadOf "$u"
done
# コミットの作者の既定値。開発者は ~/.gitconfig で変えられる
git config --system user.name "$GEKKO_USER"
git config --system user.email "$GEKKO_USER@example.com"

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
install -m 644 $VM/tokenproxy.py $VM/install-runtimes.sh /usr/local/lib/gekko/
install -m 644 $VM/nginx.conf /etc/nginx/nginx.conf
sed -i "s|__WEB_ORIGIN__|$(c web_origin)|" /etc/nginx/nginx.conf
install -m 644 $VM/systemd/*.service /etc/systemd/system/
# ブラウザの接続が切れてから、この秒数で code-server が終了し、VM も終了する（設計書 4-3）
echo "CODE_SERVER_IDLE_TIMEOUT_SECONDS=$(c idle_timeout_seconds)" > /etc/gekko/code-server.env
# Codex に渡す開発者の属性。この版の Codex は設定ファイルで受け付けないので、環境変数で渡す
echo "OTEL_RESOURCE_ATTRIBUTES=$OTEL_ATTRS" >> /etc/gekko/code-server.env
chmod 644 /etc/gekko/code-server.env
systemctl daemon-reload
systemctl enable --now nginx gekko-tokenproxy gekko-code-server
ts services

# ---- 作業領域のリポジトリのランタイムを、裏で入れる。本人が「開く」の横で選び、Web function がタグに書く。タグを読めなければ入れない。
# 入るまでは python3 で OS の版が動くので、残りの準備（Docker など）を待たずに始める
if [ "$(instance_tag gekko-runtimes || true)" = on ]; then
  systemctl start --no-block gekko-runtimes
fi

# ---- CloudWatch agent: Claude Code と Codex の OTel のメトリクスを 127.0.0.1:4318 で受け、インスタンスロールで署名して送る（C48）
# 可視化だけに使うので、失敗しても起動処理は続ける
if [ -x /opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl ]; then
  printf '[proxy]\nhttp_proxy = "%s"\nhttps_proxy = "%s"\nno_proxy = "%s"\n' "$HTTP_PROXY" "$HTTPS_PROXY" "$NO_PROXY" \
    > /opt/aws/amazon-cloudwatch-agent/etc/common-config.toml
  /opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl -a fetch-config -m ec2 -s -c file:$VM/cloudwatch-agent.json \
    || echo "WARN: CloudWatch agent を起動できなかった（C48）"
else
  echo "WARN: CloudWatch agent が入っていない（C48）"
fi
ts cwagent

# ---- rootless Docker（4-10）: 開発者だけが使う。データはローカルの EBS（~/.local/share/docker）
# iptables を有効にする。無効（--skip-iptables）だと、既定のブリッジに NAT ができず、コンテナが外へ出られない。
# setuptool は nf_tables が読み込まれているかを確かめ、なければ設定を止める
# イメージの取得（デーモン）と、コンテナとビルドの中からの通信を、Squid に向ける
# ここでは開発者と AI がもう動いている。root で書くと、先に置かれたリンクをたどるので、開発者の権限で書く
as_dev mkdir -p /home/dev/.config/docker /home/dev/.docker
as_dev python3 - "http://$GEKKO_PROXY" "$NO_PROXY" <<'PY'
import json, sys
proxy, no = sys.argv[1:]
json.dump({"proxies": {"http-proxy": proxy, "https-proxy": proxy, "no-proxy": no}}, open("/home/dev/.config/docker/daemon.json", "w"))
json.dump({"proxies": {"default": {"httpProxy": proxy, "httpsProxy": proxy, "noProxy": no}}}, open("/home/dev/.docker/config.json", "w"))
PY
modprobe nf_tables; modprobe ip_tables; modprobe iptable_nat
loginctl enable-linger "$GEKKO_USER"
retry test -d /run/user/2000
# ログインシェルを通さない。残っている .bashrc が壊れていても、止まらないようにする
as_dev PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin XDG_RUNTIME_DIR=/run/user/2000 DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/2000/bus /usr/local/bin/dockerd-rootless-setuptool.sh install \
  || echo "WARN: rootless Docker の設定に失敗した（C25、C32 で確かめる）"
ts docker
if aws s3 ls "s3://$GEKKO_BUCKET/artifacts/test-image.tar" >/dev/null 2>&1; then
  retry aws s3 cp --only-show-errors "s3://$GEKKO_BUCKET/artifacts/test-image.tar" /opt/gekko/test-image.tar && as_dev sh -c 'cat > /home/dev/test-image.tar' < /opt/gekko/test-image.tar
fi

rm -f /opt/gekko/test-image.tar
ts done
echo "gekko bootstrap done"
