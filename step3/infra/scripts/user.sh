#!/bin/bash
# 開発者を増やす、減らす、並べる。デプロイは要らない。管理者が、自分の端末で実行する。
#
#   scripts/user.sh add <利用者> [--idle-minutes N]   登録し、パスワードが未設定なら端末で入力して設定する
#   scripts/user.sh password <利用者>                 パスワードを設定し直す
#   scripts/user.sh remove <利用者>                   使えなくする。作業ファイル（EFS）と Cognito の利用者（無効）は残る
#   scripts/user.sh list
#
# どれも何度実行してもよい。途中で失敗したら、同じコマンドをもう一度実行する。
# --idle-minutes は、その人だけ、無操作で VM が終わるまでの分を変える（省くと共通の値に戻る。次の起動から効く）。
# パスワードは Cognito だけが持つ。登録用の Lambda には渡さず、どこにも保存しない。
set -euo pipefail
export AWS_DEFAULT_REGION=ap-northeast-1

usage() { sed -n '2,12s/^# \{0,1\}//p' "$0" >&2; exit 2; }
call() { # 登録用の Lambda を呼び、結果を表示する
  local out; out=$(mktemp); trap 'rm -f "$out"' RETURN
  local err
  err=$(aws lambda invoke --function-name gekko18-users --cli-binary-format raw-in-base64-out --cli-read-timeout 120 \
    --payload "$1" --query FunctionError --output text "$out")
  python3 -c 'import json,sys; print(json.dumps(json.load(open(sys.argv[1])), ensure_ascii=False, indent=2))' "$out" >&2
  [ "$err" = None ] || { echo "登録用の Lambda が失敗した。同じコマンドをもう一度実行する" >&2; return 1; }
  RESULT=$(cat "$out")
  python3 -c 'import json,sys; sys.exit(not json.loads(sys.argv[1])["ok"])' "$RESULT"
}
set_password() {
  local pool pw pw2
  [ -t 0 ] || { echo "$1: パスワードは未設定。端末で scripts/user.sh password $1 を実行する" >&2; return 0; }
  pool=$(aws cloudformation describe-stacks --stack-name Gekko18Identity \
    --query "Stacks[0].Outputs[?OutputKey=='UserPoolId'].OutputValue" --output text)
  while true; do
    read -rsp "$1 のパスワード（8 文字以上、大文字、小文字、数字、記号）: " pw; echo
    read -rsp "$1 のパスワード（確認）: " pw2; echo
    [ "$pw" = "$pw2" ] && break
    echo "一致しない。もう一度入れる"
  done
  # 引数に渡すので、実行中は同じマシンの ps から見える。自分の端末で実行する前提
  aws cognito-idp admin-set-user-password --user-pool-id "$pool" --username "$1" --password "$pw" --permanent
  echo "$1: パスワードを設定した"
}

cmd=${1:-}; user=${2:-}
[ "$cmd" = list ] || [[ $user =~ ^[a-z][a-z0-9-]{0,29}[a-z0-9]$ ]] || usage
case $cmd in
  add)
    idle=null
    if [ $# -gt 2 ]; then [ $# -eq 4 ] && [ "$3" = --idle-minutes ] && [[ $4 =~ ^[1-9][0-9]*$ ]] || usage; idle=$4; fi
    call "{\"action\":\"add\",\"user\":\"$user\",\"idle_minutes\":$idle}"
    if python3 -c 'import json,sys; sys.exit(not json.loads(sys.argv[1])["needs_password"])' "$RESULT"; then set_password "$user"; fi ;;
  password) set_password "$user" ;;
  remove) call "{\"action\":\"remove\",\"user\":\"$user\"}" ;;
  list) call '{"action":"list"}' ;;
  *) usage ;;
esac
