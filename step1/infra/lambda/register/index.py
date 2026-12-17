"""VM の管理の、Cloud Map への登録（設計書 4-2、4-3）。

EC2 の状態が running か terminated になったイベントで呼ばれる。PoC の VM（タグ project=gekko18-poc）なら、
タグ Owner（利用者名）と同じ名前のサービスを Cloud Map の名前空間に用意し、
running では VM の private IP を登録し、terminated では外す。
中継の nginx は <利用者名>.<名前空間> を引いて、その利用者の VM に渡す。
CDK の外で起動した VM も、タグだけでつながる（将来の動的な割り当て）。
利用者 1 人に VM は 1 台なので、running では同じサービスにある別の VM の登録を外す。
"""
import os

import boto3

NAMESPACE_ID = os.environ["NAMESPACE_ID"]
PROJECT = os.environ["PROJECT_TAG"]
TTL = 10
ec2 = boto3.client("ec2")
sd = boto3.client("servicediscovery")


def _service_id(name: str, create: bool) -> str | None:
    pages = sd.get_paginator("list_services").paginate(
        Filters=[{"Name": "NAMESPACE_ID", "Values": [NAMESPACE_ID], "Condition": "EQ"}])
    for page in pages:
        for s in page["Services"]:
            if s["Name"] == name:
                return s["Id"]
    if not create:
        return None
    s = sd.create_service(
        Name=name, NamespaceId=NAMESPACE_ID,
        DnsConfig={"RoutingPolicy": "MULTIVALUE", "DnsRecords": [{"Type": "A", "TTL": TTL}]},
        Tags=[{"Key": "project", "Value": PROJECT}])
    print(f"created service {name}", flush=True)
    return s["Service"]["Id"]


def handler(event, _context):
    detail = event.get("detail", {})
    instance_id, state = detail.get("instance-id"), detail.get("state")
    if not instance_id or state not in ("running", "terminated"):
        return {"skipped": "not a running or terminated event"}
    res = ec2.describe_instances(InstanceIds=[instance_id])
    inst = next((i for r in res["Reservations"] for i in r["Instances"]), None)
    tags = {t["Key"]: t["Value"] for t in (inst or {}).get("Tags", [])}
    if tags.get("project") != PROJECT or not tags.get("Owner"):
        return {"skipped": f"{instance_id} is not a {PROJECT} VM"}
    owner = tags["Owner"]

    if state == "terminated":
        sid = _service_id(owner, create=False)
        if sid:
            try:
                sd.deregister_instance(ServiceId=sid, InstanceId=instance_id)
                print(f"deregistered {instance_id} from {owner}", flush=True)
            except sd.exceptions.InstanceNotFound:
                pass
        return {"deregistered": instance_id}

    ip = inst.get("PrivateIpAddress")
    if not ip:
        return {"skipped": f"{instance_id} has no private IP"}
    sid = _service_id(owner, create=True)
    for other in sd.list_instances(ServiceId=sid).get("Instances", []):
        if other["Id"] != instance_id:
            sd.deregister_instance(ServiceId=sid, InstanceId=other["Id"])
            print(f"deregistered stale {other['Id']} from {owner}", flush=True)
    sd.register_instance(ServiceId=sid, InstanceId=instance_id, Attributes={"AWS_INSTANCE_IPV4": ip})
    print(f"registered {instance_id} ({ip}) as {owner}", flush=True)
    return {"registered": instance_id}
