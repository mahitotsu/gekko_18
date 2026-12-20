#!/bin/bash
# テスト用利用者のパスワードを入力して Cognito に設定する。自分の端末で実行する。どこにも保存しない。
# 使い方: scripts/set-password.sh [利用者]（省くと dev-a）
set -euo pipefail
export AWS_DEFAULT_REGION=ap-northeast-1
user=${1:-dev-a}
[ -t 0 ] || { echo "入力できる端末で実行する" >&2; exit 1; }
POOL=$(aws cloudformation describe-stacks --stack-name Gekko18Entry \
  --query "Stacks[0].Outputs[?OutputKey=='UserPoolId'].OutputValue" --output text)
while true; do
  read -rsp "$user のパスワード（8 文字以上、大文字、小文字、数字、記号）: " pw; echo
  read -rsp "$user のパスワード（確認）: " pw2; echo
  [ "$pw" = "$pw2" ] && break
  echo "一致しない。もう一度入れる"
done
# 引数に渡すので、実行中は同じマシンの ps から見える
aws cognito-idp admin-set-user-password --user-pool-id "$POOL" --username "$user" --password "$pw" --permanent
echo "$user: パスワードを設定した"
