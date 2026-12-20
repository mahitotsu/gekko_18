"""起動の Lambda。MCP の Lambda だけが呼び、sub は検証済みのトークンから渡される。

対象の VM は、いつも Owner タグ（sub）で探す。呼び出し元は VM の ID を指定できない。
"""
import datetime
import hashlib
import os

import boto3

PROJECT = os.environ["PROJECT_TAG"]
LIFETIME = datetime.timedelta(minutes=int(os.environ["LIFETIME_MINUTES"]))
STATUS = {"pending": "starting", "running": "running", "shutting-down": "stopping"}
ec2 = boto3.client("ec2")


def _find(sub: str) -> list[dict]:
    pages = ec2.get_paginator("describe_instances").paginate(Filters=[
        {"Name": "tag:project", "Values": [PROJECT]},
        {"Name": "tag:Owner", "Values": [sub]},
        {"Name": "instance-state-name", "Values": list(STATUS)},
    ])
    found = [i for p in pages for r in p["Reservations"] for i in r["Instances"]]
    # 終了中のものより、使えるものを先にする
    return sorted(found, key=lambda i: i["State"]["Name"] == "shutting-down")


def _view(instance: dict | None) -> dict:
    if not instance:
        return {"status": "none"}
    launched = instance["LaunchTime"]
    return {"status": STATUS.get(instance["State"]["Name"], "none"),
            "launchedAt": launched.isoformat(), "expiresAt": (launched + LIFETIME).isoformat()}


def _launch(sub: str) -> dict:
    # 同じ 1 分の中で重なった依頼は、EC2 が同じ 1 台にまとめる
    minute = datetime.datetime.now(datetime.UTC).strftime("%Y%m%d%H%M")
    tags = [{"Key": "project", "Value": PROJECT}, {"Key": "Owner", "Value": sub}, {"Key": "Name", "Value": f"{PROJECT}-vm"}]
    res = ec2.run_instances(
        MinCount=1, MaxCount=1,
        LaunchTemplate={"LaunchTemplateId": os.environ["TEMPLATE_ID"], "Version": os.environ["TEMPLATE_VERSION"]},
        ClientToken=hashlib.sha256(f"{sub}:{minute}".encode()).hexdigest(),
        TagSpecifications=[{"ResourceType": "instance", "Tags": tags}, {"ResourceType": "volume", "Tags": tags}])
    return res["Instances"][0]


def handler(event, _context):
    action, sub = event["action"], event["sub"]
    if not isinstance(sub, str) or not sub or "*" in sub or "?" in sub:  # フィルターのワイルドカードを通さない
        raise ValueError("invalid sub")
    found = _find(sub)
    usable = [i for i in found if i["State"]["Name"] != "shutting-down"]
    created = False
    if action == "prepare":
        if not usable:
            usable, created = [_launch(sub)], True
        result = {**_view(usable[0]), "created": created}
    elif action == "status":
        result = _view(found[0] if found else None)
    elif action == "terminate":
        if usable:
            ec2.terminate_instances(InstanceIds=[i["InstanceId"] for i in usable])
        result = {**_view(usable[0]), "status": "stopping"} if usable else _view(found[0] if found else None)
    else:
        raise ValueError("unknown action")
    print({"action": action, "sub": sub, "status": result["status"], "created": created,
           "instances": [i["InstanceId"] for i in usable]}, flush=True)
    return result
