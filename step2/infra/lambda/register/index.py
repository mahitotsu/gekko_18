"""VM の管理の、Cloud Map への登録（設計書 4-2、4-3）。

EC2 の状態が running か terminated になったイベントで呼ばれる。PoC の VM（タグ project=gekko18-poc）なら、
タグ Owner（利用者名）と同じ名前のサービスを Cloud Map の名前空間に用意し、
running では VM の private IP を登録し、terminated では外す。
中継の nginx は <利用者名>.<名前空間> を引いて、その利用者の VM に渡す。
CDK の外で起動した VM も、タグだけでつながる（将来の動的な割り当て）。
利用者 1 人に VM は 1 台なので、running では同じサービスにある別の VM の登録を外す。

中継（タグ gekko18-role=relay）は、ASG の「EC2 Instance Launch Successful」で、公開のホストゾーンの
中継の名前（RELAY_NAME）をその公開 IP に書き換える。中継は nginx の用意ができてからライフサイクルフックを
完了させるので、用意のできていない中継を指すことはない。CloudFront のオリジンはこの名前を指す。

VM が terminated になったら、上限時間の終了の予定を消す。起動中と実行中の VM が 0 台なら、中継も 0 台にする。
"""
import os

import boto3

NAMESPACE_ID = os.environ["NAMESPACE_ID"]
PROJECT = os.environ["PROJECT_TAG"]
TTL = 10
ZONE_ID = os.environ["ZONE_ID"]
RELAY_NAME = os.environ["RELAY_NAME"]
RELAY_TTL = 60
RELAY_ASG = os.environ["RELAY_ASG"]
route53 = boto3.client("route53")
asg = boto3.client("autoscaling")
scheduler = boto3.client("scheduler")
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


def _relay(instance_id: str) -> dict:
    res = ec2.describe_instances(InstanceIds=[instance_id])
    inst = next((i for r in res["Reservations"] for i in r["Instances"]), {})
    ip = inst.get("PublicIpAddress")
    if not ip:
        return {"skipped": f"relay {instance_id} has no public IP"}
    route53.change_resource_record_sets(HostedZoneId=ZONE_ID, ChangeBatch={"Changes": [{
        "Action": "UPSERT",
        "ResourceRecordSet": {"Name": RELAY_NAME, "Type": "A", "TTL": RELAY_TTL, "ResourceRecords": [{"Value": ip}]},
    }]})
    print(f"pointed {RELAY_NAME} to relay {instance_id} ({ip})", flush=True)
    return {"relay": instance_id, "ip": ip}


def _after_vm_end(instance_id: str) -> None:
    try:
        scheduler.delete_schedule(Name=f"gekko18-{instance_id}")
        print(f"deleted the end schedule of {instance_id}", flush=True)
    except scheduler.exceptions.ResourceNotFoundException:
        pass
    pages = ec2.get_paginator("describe_instances").paginate(Filters=[
        {"Name": "tag:project", "Values": [PROJECT]},
        {"Name": "tag-key", "Values": ["Owner"]},
        {"Name": "instance-state-name", "Values": ["pending", "running"]},
    ])
    if not any(r["Instances"] for p in pages for r in p["Reservations"]):
        asg.set_desired_capacity(AutoScalingGroupName=RELAY_ASG, DesiredCapacity=0, HonorCooldown=False)
        print("no VM is left; relay desired capacity set to 0", flush=True)


def handler(event, _context):
    if event.get("source") == "aws.autoscaling":
        instance_id = event.get("detail", {}).get("EC2InstanceId")
        return _relay(instance_id) if instance_id else {"skipped": "no instance id"}
    detail = event.get("detail", {})
    instance_id, state = detail.get("instance-id"), detail.get("state")
    if not instance_id or state not in ("running", "terminated"):
        return {"skipped": "not a running or terminated event"}
    res = ec2.describe_instances(InstanceIds=[instance_id])
    inst = next((i for r in res["Reservations"] for i in r["Instances"]), None)
    tags = {t["Key"]: t["Value"] for t in (inst or {}).get("Tags", [])}
    if tags.get("gekko18-role") == "relay":
        return {"skipped": f"relay {instance_id} is handled by the ASG event"}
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
        _after_vm_end(instance_id)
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
