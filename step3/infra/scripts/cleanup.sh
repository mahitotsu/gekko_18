#!/bin/bash
# スタックを消す前に、CloudFormation の外にあるものを片付ける（段階 3）。段階 3 を終えるときだけ使う。
#
#   scripts/cleanup.sh                    消すものの一覧を出すだけ。何も変えない
#   scripts/cleanup.sh --yes              開発者を全員外し、VM と proxy が止まるのを待ち、SSM の記録を消す
#   scripts/cleanup.sh --yes --with-ami   あわせて、VM の AMI とスナップショットも消す（作り直しに 20〜30 分かかる）
#
# 登録用の Lambda が作ったもの（ロール、アクセスポイント、クライアント、DNS のレコード）が残っていると、
# スタックの削除が途中で止まる見込みなので、先に開発者を外す。途中で失敗したら、同じコマンドをもう一度実行する。
# スタック、GitHub の OAuth アプリ、credential provider（gekko18-github）は消さない。
set -euo pipefail
cd "$(dirname "$0")/.."
export AWS_DEFAULT_REGION=ap-northeast-1

YES= AMI=
for a in "$@"; do
  case $a in
    --yes) YES=1 ;;
    --with-ami) AMI=1 ;;
    *) sed -n '2,11s/^# \{0,1\}//p' "$0" >&2; exit 2 ;;
  esac
done
PARKED=192.0.2.1
ZONE_NAME=$(node -p "require('./cdk.json').context['gekko:hostedZone']")
ZONE=$(aws route53 list-hosted-zones-by-name --dns-name "$ZONE_NAME" --query 'HostedZones[0].Id' --output text)

vms() {
  aws ec2 describe-instances --filters Name=tag:project,Values=gekko18-poc Name=tag-key,Values=Owner \
    Name=instance-state-name,Values=pending,running,shutting-down,stopping,stopped \
    --query 'Reservations[].Instances[].[InstanceId,State.Name]' --output text
}
proxy() {
  aws ec2 describe-instances --filters Name=tag:project,Values=gekko18-poc Name=tag:gekko18-role,Values=proxy \
    Name=instance-state-name,Values=pending,running,stopping,stopped \
    --query 'Reservations[].Instances[].State.Name' --output text
}
record() {
  aws route53 list-resource-record-sets --hosted-zone-id "$ZONE" \
    --query "ResourceRecordSets[?Name=='gekko18-proxy.$ZONE_NAME.' && Type=='A'].ResourceRecords[0].Value" --output text
}
params() { aws ssm get-parameters-by-path --path "$1" --recursive --query 'Parameters[].Name' --output text | tr '\t' '\n' | sed '/^$/d'; }
amis() { aws ec2 describe-images --owners self --filters 'Name=name,Values=gekko18-vm-*' --query 'Images[].ImageId' --output text | tr '\t' '\n' | sed '/^$/d'; }

USERS=$(params /gekko18/users | sed -n 's|^/gekko18/users/\([^/]*\)/.*|\1|p' | sort -u)
echo "== 外す開発者";            echo "${USERS:-（なし）}"
echo "== 終了する VM";           v=$(vms); echo "${v:-（なし）}"
echo "== proxy の EC2 と名前";   echo "$(proxy) $(record)"
echo "== 消す SSM の記録";       { params /gekko18/users | grep '/owner-sub$'; params /gekko18/_landing | grep '/session-key$'; } || true
echo "== VM の AMI";             a=$(amis); echo "${a:-（なし）}"
[ -n "$AMI" ] || echo "（AMI は残す。消すときは --with-ami を付ける）"
if [ -z "$YES" ]; then
  echo; echo "何も変えていない。消すときは --yes を付ける"
  exit 0
fi

echo; echo "== 開発者を外す"
for u in $USERS; do
  scripts/user.sh remove "$u"
done

echo "== VM が消え、proxy が止まり、名前が $PARKED に戻るのを待つ"
for i in $(seq 1 60); do
  [ -z "$(vms)" ] && [ "$(record)" = "$PARKED" ] && [[ "$(proxy)" =~ ^(stopped)?$ ]] && break
  [ "$i" -lt 60 ] || { echo "10 分待っても終わらない。終了時の Lambda のログを見る" >&2; exit 1; }
  sleep 10
done

echo "== SSM の記録を消す"
for p in $(params /gekko18/users) $(params /gekko18/_landing | grep '/session-key$' || true); do
  aws ssm delete-parameter --name "$p" && echo "消した: $p"
done

if [ -n "$AMI" ]; then
  echo "== VM の AMI とスナップショットを消す"
  ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
  for img in $(aws imagebuilder list-image-build-versions --query 'imageSummaryList[].arn' --output text \
      --image-version-arn "arn:aws:imagebuilder:$AWS_DEFAULT_REGION:$ACCOUNT:image/gekko18-vm/1.0.0"); do
    aws imagebuilder delete-image --image-build-version-arn "$img" > /dev/null && echo "消した: $img"
  done
  for ami in $(amis); do
    snaps=$(aws ec2 describe-images --image-ids "$ami" --query 'Images[0].BlockDeviceMappings[].Ebs.SnapshotId' --output text)
    aws ec2 deregister-image --image-id "$ami" > /dev/null && echo "消した: $ami"
    for s in $snaps; do aws ec2 delete-snapshot --snapshot-id "$s" && echo "消した: $s"; done
  done
  aws ssm delete-parameter --name /imagebuilder/gekko18/vm-ami && echo "消した: /imagebuilder/gekko18/vm-ami"
fi
echo "片付けた。続けて npx cdk destroy --all でスタックを消す"
