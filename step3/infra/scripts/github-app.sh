#!/bin/bash
# Squid が git に付けるトークンの元になる GitHub App を登録する。管理者が、自分の端末で 1 回だけ実行する。鍵を替えるときも、同じように実行する。
#
#   scripts/github-app.sh <Client ID> <秘密鍵の .pem のパス>
#
# 先に GitHub で App が使えるかを確かめ、通ったときだけ SSM に置く（秘密鍵は SecureString）。鍵の中身は表示しない。
# proxy は、起動のときと 30 分ごとに読む。終わったら、手元の .pem を消す。
set -euo pipefail
cd "$(dirname "$0")/.."
export AWS_DEFAULT_REGION=ap-northeast-1
[ $# -eq 2 ] || { sed -n '2,7s/^# \{0,1\}//p' "$0" >&2; exit 2; }
id=$1; pem=$(cd "$OLDPWD" && realpath -e "$2")
openssl rsa -in "$pem" -noout -check -passin pass: >/dev/null 2>&1 || { echo "$2 は、RSA の秘密鍵ではない" >&2; exit 1; }
mapfile -t repos < <(python3 -c 'import json; print(*[r.strip() for r in json.load(open("cdk.json"))["context"]["gekko:githubRepos"].split(",") if r.strip()], sep="\n")')
python3 proxy/git-token.py check "$id" "$pem" "${repos[@]}"
aws ssm put-parameter --overwrite --type String --name /gekko18/github-app/client-id --value "$id" >/dev/null
aws ssm put-parameter --overwrite --type SecureString --name /gekko18/github-app/private-key --value "file://$pem" >/dev/null
echo "SSM に登録した。手元の $2 は消してよい"
