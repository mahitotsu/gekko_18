#!/bin/bash
# 検証用の利用者（cdk.json の gekko:users、既定は dev-a と dev-b）を Cognito に作る。
# パスワードは Cognito だけが持つ。このスクリプトはパスワードを作らず、どこにも保存しない。
# 所有者の照合と終了時の失効のために、利用者の sub を SSM の /gekko18/<利用者>/owner-sub に書く（設計書 4-2、5 章）。
# VM は起動時にこの値を待つので、Gekko18Dev-* をデプロイする前か、デプロイの直後に実行する。
# 何度実行してもよい。すでにいる利用者は作らない。sub は毎回書き直す。
#
# 使い方:
#   scripts/create-test-users.sh [利用者 ...]                 利用者を作り、sub を書く
#   scripts/create-test-users.sh --set-password [利用者 ...]  あわせて、パスワードを端末で入力して設定する
# --set-password は、検証の担当者が自分の端末で実行する。入力は画面に出ない。
# 新しく作った利用者は、パスワードを設定するまでサインインできない。
set -euo pipefail
cd "$(dirname "$0")/.."
REGION=ap-northeast-1
export AWS_DEFAULT_REGION=$REGION

SET_PASSWORD=false
if [ "${1:-}" = "--set-password" ]; then SET_PASSWORD=true; shift; fi
if [ $# -gt 0 ]; then USERS=("$@"); else
  IFS=, read -ra USERS <<< "$(node -e 'console.log(require("./cdk.json").context["gekko:users"].replace(/=[^,]*/g, ""))')"
fi
if $SET_PASSWORD && [ ! -t 0 ]; then
  echo "--set-password は、入力できる端末で実行する" >&2; exit 1
fi
POOL=$(aws cloudformation describe-stacks --stack-name Gekko18Identity \
  --query "Stacks[0].Outputs[?OutputKey=='UserPoolId'].OutputValue" --output text)

write_sub() {
  local sub
  sub=$(aws cognito-idp admin-get-user --user-pool-id "$POOL" --username "$1" \
    --query "UserAttributes[?Name=='sub'].Value | [0]" --output text)
  aws ssm put-parameter --name "/gekko18/$1/owner-sub" --type String --value "$sub" --overwrite >/dev/null
  echo "$1: sub を /gekko18/$1/owner-sub に書いた"
}

set_password() {
  local pw pw2
  while true; do
    read -rsp "$1 のパスワード（Cognito の規則: 8 文字以上、大文字、小文字、数字、記号）: " pw; echo
    read -rsp "$1 のパスワード（確認）: " pw2; echo
    [ "$pw" = "$pw2" ] && break
    echo "一致しない。もう一度入れる"
  done
  # 引数に渡すので、実行中は同じマシンの ps から見える。自分の端末で実行する前提
  aws cognito-idp admin-set-user-password --user-pool-id "$POOL" --username "$1" --password "$pw" --permanent
  unset pw pw2
  echo "$1: パスワードを設定した"
}

for u in "${USERS[@]}"; do
  if aws cognito-idp admin-get-user --user-pool-id "$POOL" --username "$u" >/dev/null 2>&1; then
    echo "$u: すでにいる"
  else
    aws cognito-idp admin-create-user --user-pool-id "$POOL" --username "$u" --message-action SUPPRESS >/dev/null
    echo "$u: 作った"
  fi
  if $SET_PASSWORD; then set_password "$u"; fi
  write_sub "$u"
done
