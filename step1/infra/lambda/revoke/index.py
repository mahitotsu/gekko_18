"""VM の管理の、終了時の失効（設計書 5 章、検証計画 C37）。

EC2 が terminated になったイベントで呼ばれる。PoC の VM（タグ project=gekko18-poc）なら、
タグ Owner（Cognito のユーザー名）から、利用者を作るときに SSM に書いた所有者の sub を引き、
AdminUserGlobalSignOut で、その利用者のリフレッシュトークンをすべて失効させる。
発行済みのアクセストークンは、期限まで残る（C38）。トークンそのものは扱わない。
"""
import os

import boto3

POOL_ID = os.environ["USER_POOL_ID"]
PARAM_PREFIX = os.environ["PARAM_PREFIX"]
PROJECT = os.environ["PROJECT_TAG"]
ec2 = boto3.client("ec2")
ssm = boto3.client("ssm")
idp = boto3.client("cognito-idp")


def handler(event, _context):
    instance_id = event.get("detail", {}).get("instance-id")
    if not instance_id:
        return {"skipped": "no instance id"}
    res = ec2.describe_instances(InstanceIds=[instance_id])
    tags = {t["Key"]: t["Value"]
            for r in res["Reservations"] for i in r["Instances"] for t in i.get("Tags", [])}
    if tags.get("project") != PROJECT or not tags.get("Owner"):
        return {"skipped": f"{instance_id} is not a {PROJECT} VM"}
    owner = tags["Owner"]
    sub = ssm.get_parameter(Name=f"{PARAM_PREFIX}/{owner}/owner-sub")["Parameter"]["Value"]
    # Username には sub も指定できる。ユーザー名は作り直すと別人でも同じ値になるので、sub で指定する
    idp.admin_user_global_sign_out(UserPoolId=POOL_ID, Username=sub)
    print(f"revoked refresh tokens of the owner of {instance_id} ({owner})", flush=True)
    return {"revoked": owner}
