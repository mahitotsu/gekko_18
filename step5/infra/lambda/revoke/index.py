"""終了時の Lambda（設計書 5 章、検証計画 C37、E4）。

EC2 が terminated になったイベントで呼ばれる。PoC の VM（タグ project=gekko18-poc と Owner）なら、次の 2 つをする。
片方が失敗しても、もう片方は試す。どちらも何度しても同じ結果になるので、失敗したら例外にして EventBridge にやり直させる。

1. 失効: Owner（Cognito のユーザー名）から、登録のときに SSM に書いた所有者の sub を引き、
   AdminUserGlobalSignOut で、その利用者のリフレッシュトークンをすべて失効させる。
   発行済みのアクセストークンは、期限まで残る（C38）。トークンそのものは扱わない。
2. proxy の停止: 起動中と実行中の VM が 1 台もなければ、proxy の EC2 を止め、名前を文書用の IP に向ける。
   止めると公開 IP は手放され、他人に割り当てられうるので、名前に残さない。
   次の起動とすれ違ったときは、Web function が起動し直す。
"""
import os

import boto3

POOL_ID = os.environ["USER_POOL_ID"]
PARAM_PREFIX = os.environ["PARAM_PREFIX"]
PROJECT = os.environ["PROJECT_TAG"]
ZONE_ID = os.environ["ZONE_ID"]
PROXY_NAME = os.environ["PROXY_NAME"]
PARKED_IP = "192.0.2.1"
ec2 = boto3.client("ec2")
ssm = boto3.client("ssm")
idp = boto3.client("cognito-idp")
route53 = boto3.client("route53")


def _instances(filters: dict[str, list[str]]) -> list[dict]:
    pages = ec2.get_paginator("describe_instances").paginate(
        Filters=[{"Name": k, "Values": v} for k, v in {"tag:project": [PROJECT], **filters}.items()])
    return [i for p in pages for r in p["Reservations"] for i in r["Instances"]]


def revoke(owner: str) -> str:
    sub = ssm.get_parameter(Name=f"{PARAM_PREFIX}/users/{owner}/owner-sub")["Parameter"]["Value"]
    # 利用者は sub で特定する。ユーザー名は作り直すと別人でも同じ値になるので、タグの値をそのまま使わない。
    # Username に sub を直接渡せるのはプールの設定による（API リファレンス）ので、sub で今のユーザー名を引いてから呼ぶ
    users = idp.list_users(UserPoolId=POOL_ID, Filter=f'sub = "{sub}"', Limit=1)["Users"]
    if not users:
        return f"no user with the recorded sub of {owner}"
    idp.admin_user_global_sign_out(UserPoolId=POOL_ID, Username=users[0]["Username"])
    return f"revoked refresh tokens of {owner}"


def stop_proxy() -> str:
    left = _instances({"tag-key": ["Owner"], "instance-state-name": ["pending", "running"]})
    if left:
        return f"{len(left)} VM left; proxy stays"
    ids = [i["InstanceId"] for i in _instances({"tag:gekko18-role": ["proxy"], "instance-state-name": ["pending", "running"]})]
    if ids:
        ec2.stop_instances(InstanceIds=ids)
    route53.change_resource_record_sets(HostedZoneId=ZONE_ID, ChangeBatch={"Changes": [{
        "Action": "UPSERT",
        "ResourceRecordSet": {"Name": PROXY_NAME, "Type": "A", "TTL": 60, "ResourceRecords": [{"Value": PARKED_IP}]},
    }]})
    return f"no VM is left; stopped {ids}, parked {PROXY_NAME}"


def handler(event, _context):
    instance_id = event.get("detail", {}).get("instance-id")
    if not instance_id:
        return {"skipped": "no instance id"}
    res = ec2.describe_instances(InstanceIds=[instance_id])
    tags = {t["Key"]: t["Value"]
            for r in res["Reservations"] for i in r["Instances"] for t in i.get("Tags", [])}
    if tags.get("project") != PROJECT or not tags.get("Owner"):
        return {"skipped": f"{instance_id} is not a {PROJECT} VM"}
    done, failed = {}, []
    for name, job in (("revoke", lambda: revoke(tags["Owner"])), ("proxy", stop_proxy)):
        try:
            done[name] = job()
        except Exception as e:  # noqa: BLE001
            failed.append(f"{name}: {e}")
    print({"instance": instance_id, **done, "failed": failed}, flush=True)
    if failed:
        raise RuntimeError("; ".join(failed))
    return done
