#!/bin/bash
# 検証用の利用者（cdk.json の gekko:users、既定は dev-a と dev-b）を Cognito に作る。
# パスワードは表示せず、SSM Parameter Store の SecureString /gekko18/<利用者>/password に入れる（無料の標準パラメーター、鍵は aws/ssm）。
# VM のロールには、このパラメーターを読ませない。VM のロールの ssm:GetParameter を /gekko18/<利用者>/* に広げると、AI が読めるようになる。
# 所有者の照合と終了時の失効のために、利用者の sub を SSM の /gekko18/<利用者>/owner-sub に書く（設計書 4-2、5 章）。
# VM は起動時にこの値を待つので、Gekko18Dev-* をデプロイする前か、デプロイの直後に実行する。
# 何度実行してもよい。すでにいる利用者は作らない。パスワードのパラメーターがある利用者は、パスワードも変えない。
# パラメーターがない利用者（Secrets Manager に置いていた頃に作った利用者を含む）は、パスワードを作り直して書く。sub は毎回書き直す。
# 使い方: scripts/create-test-users.sh [利用者 ...]
set -euo pipefail
cd "$(dirname "$0")/.."
REGION=ap-northeast-1
export AWS_DEFAULT_REGION=$REGION

if [ $# -gt 0 ]; then USERS=("$@"); else
  IFS=, read -ra USERS <<< "$(node -e 'console.log(require("./cdk.json").context["gekko:users"])')"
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
  local pw name="/gekko18/$1/password"
  # 記号を含む 24 文字。Cognito の既定のパスワード規則を満たす（乱数を返す API で、シークレットは作らない）
  pw=$(aws secretsmanager get-random-password --password-length 24 --require-each-included-type \
    --exclude-characters '"'"'"'\`$' --query RandomPassword --output text)
  aws ssm put-parameter --name "$name" --type SecureString --value "$pw" --overwrite >/dev/null
  aws cognito-idp admin-set-user-password --user-pool-id "$POOL" --username "$1" --password "$pw" --permanent
  echo "$1: パスワードを Parameter Store の $name に書いた"
}

for u in "${USERS[@]}"; do
  if aws cognito-idp admin-get-user --user-pool-id "$POOL" --username "$u" >/dev/null 2>&1; then
    if aws ssm get-parameter --name "/gekko18/$u/password" >/dev/null 2>&1; then
      echo "$u: すでにいる（パスワードは変えない）"
    else
      set_password "$u"
    fi
    write_sub "$u"; continue
  fi
  aws cognito-idp admin-create-user --user-pool-id "$POOL" --username "$u" --message-action SUPPRESS >/dev/null
  echo "$u: 作った"
  set_password "$u"
  write_sub "$u"
done
