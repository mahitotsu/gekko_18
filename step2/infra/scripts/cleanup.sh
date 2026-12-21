#!/bin/bash
# スタックを消す前に、CloudFormation の外で Lambda が作ったものを片付ける（段階 2）。
# - 起動の Lambda が起動した VM（タグ project=gekko18-poc と Owner）を終了する
# - 上限時間の終了の予定（EventBridge Scheduler の gekko18-*）を消す
# - 中継の ASG を 0 台にする
# - 登録の Lambda が作った Cloud Map のサービスと、中継の名前のレコード（gekko18-relay.<hostedZone>）を消す
# これをしないと、Front スタックの削除が Cloud Map の名前空間で止まる。何度実行してもよい。
#
# 使い方: scripts/cleanup.sh
set -euo pipefail
cd "$(dirname "$0")/.."
export AWS_DEFAULT_REGION=ap-northeast-1
ctx() { node -e "console.log(require('./cdk.json').context['gekko:$1'])"; }
ZONE_NAME=$(ctx hostedZone)

echo "== VM を終了する"
IDS=$(aws ec2 describe-instances \
  --filters Name=tag:project,Values=gekko18-poc Name=tag-key,Values=Owner Name=instance-state-name,Values=pending,running,stopping,stopped \
  --query 'Reservations[].Instances[].InstanceId' --output text)
if [ -n "$IDS" ]; then
  aws ec2 terminate-instances --instance-ids $IDS > /dev/null
  aws ec2 wait instance-terminated --instance-ids $IDS
  echo "終了した: $IDS"
fi

echo "== 上限時間の予定を消す"
for name in $(aws scheduler list-schedules --name-prefix gekko18- --query 'Schedules[].Name' --output text); do
  aws scheduler delete-schedule --name "$name" && echo "消した: $name"
done

echo "== 中継を 0 台にする"
if aws autoscaling describe-auto-scaling-groups --auto-scaling-group-names gekko18-relay --query 'AutoScalingGroups[0]' --output text | grep -q gekko18-relay; then
  aws autoscaling set-desired-capacity --auto-scaling-group-name gekko18-relay --desired-capacity 0
fi

echo "== Cloud Map のサービスを消す"
NS=$(aws servicediscovery list-namespaces --query "Namespaces[?Name=='vm.gekko18.internal'].Id" --output text)
if [ -n "$NS" ]; then
  for sid in $(aws servicediscovery list-services --filters "Name=NAMESPACE_ID,Values=$NS,Condition=EQ" --query 'Services[].Id' --output text); do
    for iid in $(aws servicediscovery list-instances --service-id "$sid" --query 'Instances[].Id' --output text); do
      aws servicediscovery deregister-instance --service-id "$sid" --instance-id "$iid" > /dev/null
    done
    for i in $(seq 1 12); do aws servicediscovery delete-service --id "$sid" 2>/dev/null && break; sleep 5; done
    echo "消した: $sid"
  done
fi

echo "== 中継の名前のレコードを消す"
ZONE=$(aws route53 list-hosted-zones-by-name --dns-name "$ZONE_NAME" --query 'HostedZones[0].Id' --output text)
REC=$(aws route53 list-resource-record-sets --hosted-zone-id "$ZONE" \
  --query "ResourceRecordSets[?Name=='gekko18-relay.$ZONE_NAME.' && Type=='A'] | [0]" --output json)
if [ "$REC" != "null" ]; then
  aws route53 change-resource-record-sets --hosted-zone-id "$ZONE" \
    --change-batch "{\"Changes\":[{\"Action\":\"DELETE\",\"ResourceRecordSet\":$REC}]}" > /dev/null
  echo "消した: gekko18-relay.$ZONE_NAME"
fi
echo "片付けた。続けて cdk destroy でスタックを消す"
