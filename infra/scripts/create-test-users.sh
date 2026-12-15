#!/bin/bash
# 検証用の利用者（cdk.json の gekko:users、既定は dev-a と dev-b）を Cognito に作る。
# パスワードは表示せず、Secrets Manager の gekko18/<利用者>/password に入れる。
# 何度実行してもよい。すでにいる利用者は作らず、パスワードも変えない。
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

for u in "${USERS[@]}"; do
  if aws cognito-idp admin-get-user --user-pool-id "$POOL" --username "$u" >/dev/null 2>&1; then
    echo "$u: すでにいる（変えない）"; continue
  fi
  # 記号を含む 24 文字。Cognito の既定のパスワード規則を満たす
  pw=$(aws secretsmanager get-random-password --password-length 24 --require-each-included-type \
    --exclude-characters '"'"'"'\`$' --query RandomPassword --output text)
  name="gekko18/$u/password"
  if aws secretsmanager describe-secret --secret-id "$name" >/dev/null 2>&1; then
    aws secretsmanager put-secret-value --secret-id "$name" --secret-string "$pw" >/dev/null
  else
    aws secretsmanager create-secret --name "$name" --secret-string "$pw" \
      --tags Key=project,Value=gekko18-poc >/dev/null
  fi
  aws cognito-idp admin-create-user --user-pool-id "$POOL" --username "$u" --message-action SUPPRESS >/dev/null
  aws cognito-idp admin-set-user-password --user-pool-id "$POOL" --username "$u" --password "$pw" --permanent
  unset pw
  echo "$u: 作った。パスワードは Secrets Manager の $name"
done
