"""登録用の Lambda。開発者の追加、削除、一覧（計画の「動的な登録」）。

管理者が IAM の権限で呼ぶ（scripts/user.sh）。URL はなく、Web function からも呼べない。
どの操作も、何度呼んでもよい。途中で失敗したら、同じ操作をもう一度呼ぶと、足りないものだけを進める。

add    {"action": "add", "user": "dev-c", "idle_minutes": 2（省くと共通の値）}
remove {"action": "remove", "user": "dev-c"}
list   {"action": "list"}

1 人ずつ作るもの: Cognito の利用者と web クライアント、private IP の割り当て、EFS のアクセスポイント、VM のロールと
インスタンスプロファイル、VM の名前（プライベート DNS）、SSM の設定。
削除で残すもの: Cognito の利用者（無効にする）、所有者の sub、EFS の中身。sub を残すので、同じ名前の別人は登録できず、
前の人のファイルに届かない。
"""
import ipaddress
import json
import os
import re
import time

import boto3
from botocore.exceptions import ClientError

E = os.environ
PROJECT = E["PROJECT_TAG"]
PREFIX = E["PARAM_PREFIX"]
POOL_ID = E["USER_POOL_ID"]
FS_ID = E["FILE_SYSTEM_ID"]
POLICY_ARN = E["VM_POLICY_ARN"]
ROLE_PATH = E["ROLE_PATH"]
NAME_PREFIX = E["NAME_PREFIX"]
ZONE_ID = E["VM_ZONE_ID"]
ZONE_NAME = E["VM_ZONE_NAME"]
DOMAIN = E["DOMAIN"]
BRANDING_ID = E["BRANDING_ID"]
SCOPES = E["SCOPES"].split()
TOKEN_MINUTES = int(E["ACCESS_TOKEN_MINUTES"])
IPS = [str(ipaddress.ip_address(E["IP_FIRST"]) + i)
       for i in range(int(ipaddress.ip_address(E["IP_LAST"])) - int(ipaddress.ip_address(E["IP_FIRST"])) + 1)]
USER_RE = re.compile(r"[a-z][a-z0-9-]{0,29}[a-z0-9]")
# VM の OS ユーザーも利用者名にするので、VM で使用済みのユーザーとグループの名前は断る（2026-12-24 に /etc/passwd と /etc/group で確かめた。
# ssm-user は、SSM Agent がセッションのときに作る）
RESERVED = set("""
adm audio bin cdrom chrony cwagent daemon dbus dialout disk ec2-instance-connect ec2-user floppy ftp games halt input kmem kvm
libstoragemgmt lock lp mail man mem nginx nobody operator render root rpc rpcuser screen sgx shutdown sshd ssm-user stapdev stapsys
stapunpriv stapusr sync sys systemd-coredump systemd-journal systemd-network systemd-oom systemd-resolve systemd-timesync tape
tcpdump tokenproxy tty users utempter utmp video wheel
""".split())

iam = boto3.client("iam")
efs = boto3.client("efs")
idp = boto3.client("cognito-idp")
ssm = boto3.client("ssm")
ec2 = boto3.client("ec2")
route53 = boto3.client("route53")


class Refused(Exception):
    """やり直しても通らない依頼。"""


def _missing_ok(call, *codes, **kw):
    """なければ None。"""
    try:
        return call(**kw)
    except ClientError as e:
        if e.response["Error"]["Code"] in codes:
            return None
        raise


def _param(name):
    r = _missing_ok(ssm.get_parameter, "ParameterNotFound", Name=name)
    return r and r["Parameter"]["Value"]


def _params(path):
    pages = ssm.get_paginator("get_parameters_by_path").paginate(Path=path, Recursive=True)
    return {p["Name"][len(path) + 1:]: p["Value"] for page in pages for p in page["Parameters"]}


# ---- 1 人ずつ作るもの
def _cognito_user(user):
    """(sub, パスワードが未設定か)。いなければ作る。通知は送らない。"""
    u = _missing_ok(idp.admin_get_user, "UserNotFoundException", UserPoolId=POOL_ID, Username=user)
    recorded = _param(f"{PREFIX}/users/{user}/owner-sub")
    if u is None:
        if recorded:
            raise Refused(f"{user} は前に使われた名前。前の人の作業ファイルが残っているので、別の名前にする")
        idp.admin_create_user(UserPoolId=POOL_ID, Username=user, MessageAction="SUPPRESS")
        u = idp.admin_get_user(UserPoolId=POOL_ID, Username=user)
    sub = next(a["Value"] for a in u["UserAttributes"] if a["Name"] == "sub")
    if recorded and recorded != sub:
        raise Refused(f"{user} の sub が記録と違う。同じ名前の別人なので、別の名前にする")
    if not recorded:
        ssm.put_parameter(Name=f"{PREFIX}/users/{user}/owner-sub", Value=sub, Type="String", Overwrite=False)
    return u["UserStatus"] != "CONFIRMED"


def _ip(user):
    taken = _params(f"{PREFIX}/ips")
    mine = sorted((ip for ip, u in taken.items() if u == user), key=ipaddress.ip_address)
    if mine:
        return mine[0]
    for ip in IPS:
        if ip in taken:
            continue
        try:
            # 上書きなしで書けた人が、その IP を取る
            ssm.put_parameter(Name=f"{PREFIX}/ips/{ip}", Value=user, Type="String", Overwrite=False)
            return ip
        except ClientError as e:
            if e.response["Error"]["Code"] != "ParameterAlreadyExists":
                raise
    raise Refused("空いている private IP がない")


def _access_points(user):
    pages = efs.get_paginator("describe_access_points").paginate(FileSystemId=FS_ID)
    return [a for p in pages for a in p["AccessPoints"]
            if {"Key": "gekko-user", "Value": user} in a.get("Tags", [])
            and a["LifeCycleState"] in ("creating", "available")]


def _access_point(user):
    found = _access_points(user)
    ap = found[0] if found else efs.create_access_point(
        FileSystemId=FS_ID,
        PosixUser={"Uid": 2000, "Gid": 2000},
        RootDirectory={"Path": f"/users/{user}",
                       "CreationInfo": {"OwnerUid": 2000, "OwnerGid": 2000, "Permissions": "750"}},
        Tags=[{"Key": "project", "Value": PROJECT}, {"Key": "gekko-user", "Value": user},
              {"Key": "Name", "Value": f"{NAME_PREFIX}-{user}"}])
    for _ in range(30):
        if ap["LifeCycleState"] == "available":
            return ap
        time.sleep(1)
        ap = efs.describe_access_points(AccessPointId=ap["AccessPointId"])["AccessPoints"][0]
    raise RuntimeError("アクセスポイントが使えるようにならない。もう一度実行する")


def _role(user, ap_arn):
    """ロールとインスタンスプロファイル。権限は共通のポリシーだけで、タグで自分の分に絞る。"""
    name = f"{NAME_PREFIX}-{user}"
    tags = [{"Key": "project", "Value": PROJECT}, {"Key": "gekko-user", "Value": user}, {"Key": "gekko-ap", "Value": ap_arn}]
    if _missing_ok(iam.get_role, "NoSuchEntity", RoleName=name):
        iam.tag_role(RoleName=name, Tags=tags)
    else:
        iam.create_role(
            RoleName=name, Path=ROLE_PATH, PermissionsBoundary=POLICY_ARN, Tags=tags,
            Description="Developer VM. Its tags limit the shared policy to the developer's own settings and files.",
            AssumeRolePolicyDocument=json.dumps({"Version": "2012-10-17", "Statement": [
                {"Effect": "Allow", "Principal": {"Service": "ec2.amazonaws.com"}, "Action": "sts:AssumeRole"}]}))
    iam.attach_role_policy(RoleName=name, PolicyArn=POLICY_ARN)
    profile = _missing_ok(iam.get_instance_profile, "NoSuchEntity", InstanceProfileName=name) or \
        iam.create_instance_profile(InstanceProfileName=name, Path=ROLE_PATH, Tags=tags[:2])
    if not profile["InstanceProfile"]["Roles"]:
        iam.add_role_to_instance_profile(InstanceProfileName=name, RoleName=name)
    return name


def _clients(user):
    pages = idp.get_paginator("list_user_pool_clients").paginate(UserPoolId=POOL_ID)
    return [c["ClientId"] for p in pages for c in p["UserPoolClients"] if c["ClientName"] == f"{NAME_PREFIX}-{user}"]


def _client(user):
    """トークンプロキシが使う公開クライアント（PKCE）。秘密は持たない（設計書 4-3）。"""
    found = sorted(_clients(user))
    site = f"https://{user}.{DOMAIN}"
    cid = found[0] if found else idp.create_user_pool_client(
        UserPoolId=POOL_ID, ClientName=f"{NAME_PREFIX}-{user}", GenerateSecret=False,
        ExplicitAuthFlows=["ALLOW_REFRESH_TOKEN_AUTH"],
        SupportedIdentityProviders=["COGNITO"],
        AllowedOAuthFlowsUserPoolClient=True, AllowedOAuthFlows=["code"], AllowedOAuthScopes=SCOPES,
        CallbackURLs=[f"{site}/_auth/callback"], LogoutURLs=[f"{site}/"],
        AccessTokenValidity=TOKEN_MINUTES, IdTokenValidity=TOKEN_MINUTES, RefreshTokenValidity=1,
        TokenValidityUnits={"AccessToken": "minutes", "IdToken": "minutes", "RefreshToken": "days"},
    )["UserPoolClient"]["ClientId"]
    # サインイン画面のスタイルは全員で共有する（1 プールに 20 個まで）。割り当て済みなら何も起きない
    idp.associate_managed_login_branding(UserPoolId=POOL_ID, ClientId=cid, ManagedLoginBrandingId=BRANDING_ID)
    return cid


def _record(user, ip, action):
    return {"HostedZoneId": ZONE_ID, "ChangeBatch": {"Changes": [{"Action": action, "ResourceRecordSet": {
        "Name": f"{user}.{ZONE_NAME}", "Type": "A", "TTL": 10, "ResourceRecords": [{"Value": ip}]}}]}}


# ---- 操作
def add(user, idle_minutes=None):
    if user in RESERVED:
        raise Refused(f"{user} は VM の OS が使う名前なので、別の名前にする")
    if idle_minutes is not None and not (isinstance(idle_minutes, int) and 2 <= idle_minutes <= 1440):
        raise Refused("idle_minutes は 2〜1440 の整数")  # code-server は 60 秒以下を受け付けない
    needs_password = _cognito_user(user)
    ip = _ip(user)
    ap = _access_point(user)
    conf = {"user": user, "private_ip": ip, "efs_ap_id": ap["AccessPointId"],
            "instance_profile": _role(user, ap["AccessPointArn"]), "client_id": _client(user)}
    if idle_minutes is not None:
        conf["idle_timeout_seconds"] = idle_minutes * 60
    route53.change_resource_record_sets(**_record(user, ip, "UPSERT"))
    # 設定があることが、登録が済んだ印。Web function は、設定がなければ起動しない
    ssm.put_parameter(Name=f"{PREFIX}/users/{user}/config", Value=json.dumps(conf), Type="String", Overwrite=True)
    idp.admin_enable_user(UserPoolId=POOL_ID, Username=user)
    return {**conf, "site": f"https://{DOMAIN}", "needs_password": needs_password}


def remove(user):
    if not _param(f"{PREFIX}/users/{user}/owner-sub"):
        raise Refused(f"{user} は登録されていない")
    # 先に、新しいサインインと起動を止める
    if _missing_ok(idp.admin_disable_user, "UserNotFoundException", UserPoolId=POOL_ID, Username=user) is not None:
        idp.admin_user_global_sign_out(UserPoolId=POOL_ID, Username=user)
    _missing_ok(ssm.delete_parameter, "ParameterNotFound", Name=f"{PREFIX}/users/{user}/config")
    pages = ec2.get_paginator("describe_instances").paginate(Filters=[
        {"Name": "tag:project", "Values": [PROJECT]}, {"Name": "tag:Owner", "Values": [user]},
        {"Name": "instance-state-name", "Values": ["pending", "running", "stopping", "stopped"]}])
    vms = [i["InstanceId"] for p in pages for r in p["Reservations"] for i in r["Instances"]]
    if vms:
        ec2.terminate_instances(InstanceIds=vms)
    name = f"{NAME_PREFIX}-{user}"
    # ないものを消そうとすると、NoSuchEntity ではなく AccessDenied になる（path なしの ARN で判定される）ので、先に調べる
    profile = _missing_ok(iam.get_instance_profile, "NoSuchEntity", InstanceProfileName=name)
    if profile:
        if profile["InstanceProfile"]["Roles"]:
            iam.remove_role_from_instance_profile(InstanceProfileName=name, RoleName=name)
        iam.delete_instance_profile(InstanceProfileName=name)
    if _missing_ok(iam.get_role, "NoSuchEntity", RoleName=name):
        _missing_ok(iam.detach_role_policy, "NoSuchEntity", RoleName=name, PolicyArn=POLICY_ARN)
        iam.delete_role(RoleName=name)
    # アクセスポイントは入口だけ。消しても、EFS のファイルは残る
    for a in _access_points(user):
        efs.delete_access_point(AccessPointId=a["AccessPointId"])
    for cid in _clients(user):
        idp.delete_user_pool_client(UserPoolId=POOL_ID, ClientId=cid)
    ips = [ip for ip, u in _params(f"{PREFIX}/ips").items() if u == user]
    for ip in ips:
        # レコードがないと InvalidChangeBatch になる
        _missing_ok(route53.change_resource_record_sets, "InvalidChangeBatch", **_record(user, ip, "DELETE"))
        ssm.delete_parameter(Name=f"{PREFIX}/ips/{ip}")
    return {"user": user, "terminated": vms, "released": ips, "kept": f"Cognito の利用者（無効）、sub、EFS の /users/{user}"}


def list_users():
    p = _params(f"{PREFIX}/users")
    return {"users": [{"user": u, "registered": f"{u}/config" in p,
                       "private_ip": json.loads(p.get(f"{u}/config", "{}")).get("private_ip")}
                      for u in sorted({k.split("/")[0] for k in p})]}


def handler(event, _context):
    action, user = event.get("action"), event.get("user")
    try:
        if action == "list":
            return {"ok": True, **list_users()}
        if action not in ("add", "remove"):
            raise Refused("action は add、remove、list のどれか")
        if not isinstance(user, str) or not USER_RE.fullmatch(user):
            raise Refused("利用者名は、小文字の英字で始まり、英小文字、数字、ハイフンで 2〜31 文字")
        done = add(user, event.get("idle_minutes")) if action == "add" else remove(user)
        # IP を残す。登録を外した後も、記録の IP を開発者と結び付けるため（scripts/find-anomalies.py）
        ips = [done["private_ip"]] if action == "add" else done["released"]
        print(json.dumps({"action": action, "user": user, "ips": ips}), flush=True)
        return {"ok": True, **done}
    except Refused as e:
        print(json.dumps({"refused": str(e), "action": action}, ensure_ascii=False), flush=True)
        return {"ok": False, "error": str(e)}
