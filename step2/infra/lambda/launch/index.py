"""起動の Lambda（段階 2 の計画 2-1、段階 1 の設計書 4-3「起動のしかた」）。

CloudFront の /_launch/* だけを受ける（OAC 付きの関数 URL）。利用者は、CloudFront Function が
Host を写したヘッダー x-gekko-host の先頭のラベルで決める。関数 URL には Host を渡せないため。

- /_launch/          VM がないときに CloudFront がエラーの代わりに返す画面。/_launch/start に移るだけ。
- /_launch/start     その利用者の web クライアントで Cognito にサインインさせる（認可コードと PKCE）。
- /_launch/callback  ID トークンの sub が所有者の sub と一致するときだけ、起動テンプレートから VM を起動する。
- /_launch/wait      起動中の画面。/_launch/status と /_vm/health を聞き、準備ができたら元のパスへ移る。
- /_launch/status    その利用者の VM の状態。VM があれば、中継の台数を 1 に戻す。

対象の VM は、いつも Owner タグ（利用者名）で探す。呼び出し元は VM の ID を指定できない。
"""
import base64
import datetime
import hashlib
import json
import os
import re
import secrets
import time
import urllib.parse
import urllib.request

import boto3

PROJECT = os.environ.get("PROJECT_TAG", "gekko18-poc")
PARAM_PREFIX = os.environ.get("PARAM_PREFIX", "/gekko18")
DOMAIN = os.environ.get("DOMAIN", "")
RELAY_ASG = os.environ.get("RELAY_ASG", "")
MAX_HOURS = float(os.environ.get("MAX_HOURS", "10"))
SCHEDULER_ROLE = os.environ.get("SCHEDULER_ROLE_ARN", "")
COOKIE = "gekko_launch"
USER_RE = re.compile(r"^[a-z0-9-]{1,40}$")
STATES = ["pending", "running", "shutting-down"]
HERE = os.path.dirname(__file__)

ec2 = boto3.client("ec2")
ssm = boto3.client("ssm")
asg = boto3.client("autoscaling")
scheduler = boto3.client("scheduler")


# ---------------- 純粋な部分（tests で試す） ----------------
def user_of(host: str | None, domain: str = DOMAIN) -> str | None:
    """Host が <利用者>.<domain> のときだけ、利用者名を返す。"""
    if not host or not domain:
        return None
    host = host.lower().split(":")[0]
    suffix = "." + domain.lower()
    if not host.endswith(suffix):
        return None
    user = host[: -len(suffix)]
    return user if USER_RE.match(user) else None


def safe_rd(rd: str | None) -> str:
    """戻り先は、同じサイトの絶対パスだけを許す（開いたリダイレクトを防ぐ）。"""
    if not rd or not rd.startswith("/") or rd.startswith("//") or "\\" in rd or rd.startswith("/_launch"):
        return "/"
    return rd


def pkce_pair() -> tuple[str, str]:
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
    return verifier, challenge


def pack_cookie(state: str, verifier: str, rd: str) -> str:
    rd64 = base64.urlsafe_b64encode(rd.encode()).decode().rstrip("=")
    return f"{state}.{verifier}.{rd64}"


def unpack_cookie(value: str | None) -> tuple[str, str, str] | None:
    if not value or value.count(".") != 2:
        return None
    state, verifier, rd64 = value.split(".")
    try:
        rd = base64.urlsafe_b64decode(rd64 + "=" * (-len(rd64) % 4)).decode()
    except Exception:
        return None
    return state, verifier, safe_rd(rd)


def claims_of(id_token: str) -> dict:
    """ID トークンの中身。トークンエンドポイントから TLS で直接受けたものなので、署名は照らさない（OIDC Core 3.1.3.7）。"""
    payload = id_token.split(".")[1]
    return json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))


def check_claims(claims: dict, client_id: str, issuer: str, now: float | None = None) -> str | None:
    """問題があれば理由を、なければ None を返す。"""
    now = time.time() if now is None else now
    if claims.get("token_use") != "id":
        return "not an id token"
    if claims.get("aud") != client_id:
        return "aud mismatch"
    if claims.get("iss") != issuer:
        return "iss mismatch"
    if float(claims.get("exp", 0)) <= now:
        return "expired"
    if not claims.get("sub"):
        return "no sub"
    return None


# ---------------- AWS とのやりとり ----------------
def _param(name: str) -> str | None:
    try:
        return ssm.get_parameter(Name=name)["Parameter"]["Value"]
    except ssm.exceptions.ParameterNotFound:
        return None


def _find(user: str) -> list[dict]:
    pages = ec2.get_paginator("describe_instances").paginate(Filters=[
        {"Name": "tag:project", "Values": [PROJECT]},
        {"Name": "tag:Owner", "Values": [user]},
        {"Name": "instance-state-name", "Values": STATES},
    ])
    found = [i for p in pages for r in p["Reservations"] for i in r["Instances"]]
    return sorted(found, key=lambda i: i["State"]["Name"] == "shutting-down")


def _usable(found: list[dict]) -> list[dict]:
    return [i for i in found if i["State"]["Name"] != "shutting-down"]


def _relay_up() -> None:
    """VM があるときは、中継を 1 台にする。0 にする処理とのすれ違いも、状態を聞くたびにここで直す。"""
    g = asg.describe_auto_scaling_groups(AutoScalingGroupNames=[RELAY_ASG])["AutoScalingGroups"]
    if g and g[0]["DesiredCapacity"] < 1:
        asg.set_desired_capacity(AutoScalingGroupName=RELAY_ASG, DesiredCapacity=1, HonorCooldown=False)
        print(f"relay desired capacity set to 1", flush=True)


def _launch(user: str) -> dict:
    launch = json.loads(_param(f"{PARAM_PREFIX}/{user}/launch") or "{}")
    # 同じ 1 分の中で重なった依頼は、EC2 が同じ 1 台にまとめる（D3）
    minute = datetime.datetime.now(datetime.UTC).strftime("%Y%m%d%H%M")
    tags = [{"Key": "project", "Value": PROJECT}, {"Key": "Owner", "Value": user}, {"Key": "Name", "Value": f"gekko18-{user}"}]
    res = ec2.run_instances(
        MinCount=1, MaxCount=1,
        LaunchTemplate={"LaunchTemplateId": launch["template_id"], "Version": "$Latest"},
        NetworkInterfaces=[{"DeviceIndex": 0, "SubnetId": launch["subnet_id"], "Groups": [launch["sg_id"]],
                            "AssociatePublicIpAddress": True}],
        ClientToken=hashlib.sha256(f"{user}:{minute}".encode()).hexdigest(),
        TagSpecifications=[{"ResourceType": "instance", "Tags": tags}, {"ResourceType": "volume", "Tags": tags}])
    inst = res["Instances"][0]
    _schedule_end(inst["InstanceId"])
    return inst


def _schedule_end(instance_id: str) -> None:
    """上限時間の終了の予定を 1 件入れる。VM が先に終わったら、登録の Lambda が消す。"""
    at = datetime.datetime.now(datetime.UTC) + datetime.timedelta(hours=MAX_HOURS)
    try:
        scheduler.create_schedule(
            Name=f"gekko18-{instance_id}",
            ScheduleExpression=f"at({at.strftime('%Y-%m-%dT%H:%M:%S')})",
            ScheduleExpressionTimezone="UTC",
            FlexibleTimeWindow={"Mode": "OFF"},
            ActionAfterCompletion="DELETE",
            Target={"Arn": "arn:aws:scheduler:::aws-sdk:ec2:terminateInstances", "RoleArn": SCHEDULER_ROLE,
                    "Input": json.dumps({"InstanceIds": [instance_id]})})
    except scheduler.exceptions.ConflictException:
        pass  # 同じ VM に、すでに予定がある（ClientToken で同じ VM が返ったとき）


# ---------------- HTTP ----------------
def _page(name: str) -> str:
    with open(os.path.join(HERE, name), encoding="utf-8") as f:
        return f.read()


def _resp(status: int, body: str = "", ctype: str = "text/html; charset=utf-8", headers: dict | None = None,
          cookies: list[str] | None = None) -> dict:
    h = {"Content-Type": ctype, "Cache-Control": "no-store", **(headers or {})}
    return {"statusCode": status, "headers": h, "cookies": cookies or [], "body": body}


def _redirect(location: str, cookies: list[str] | None = None) -> dict:
    return _resp(302, headers={"Location": location}, cookies=cookies)


def _deny(reason: str) -> dict:
    print({"denied": reason}, flush=True)
    return _resp(403, _page("denied.html"))


def _cookie_value(event: dict) -> str | None:
    for c in event.get("cookies") or []:
        k, _, v = c.partition("=")
        if k.strip() == COOKIE:
            return v.strip()
    return None


def _start(user: str, host: str, query: dict, cfg: dict) -> dict:
    state = secrets.token_urlsafe(24)
    verifier, challenge = pkce_pair()
    rd = safe_rd(query.get("rd"))
    params = {
        "response_type": "code", "client_id": cfg["client_id"], "redirect_uri": f"https://{host}/_launch/callback",
        "scope": "openid", "state": state, "code_challenge": challenge, "code_challenge_method": "S256",
    }
    cookie = f"{COOKIE}={pack_cookie(state, verifier, rd)}; Path=/_launch/; Secure; HttpOnly; SameSite=Lax; Max-Age=600"
    return _redirect(f"{cfg['cognito_domain']}/oauth2/authorize?{urllib.parse.urlencode(params)}", [cookie])


def _callback(user: str, host: str, query: dict, cfg: dict, event: dict) -> dict:
    saved = unpack_cookie(_cookie_value(event))
    if not saved or not query.get("code") or not secrets.compare_digest(saved[0], query.get("state", "")):
        return _deny("state mismatch")
    _, verifier, rd = saved
    body = urllib.parse.urlencode({
        "grant_type": "authorization_code", "client_id": cfg["client_id"], "code": query["code"],
        "redirect_uri": f"https://{host}/_launch/callback", "code_verifier": verifier,
    }).encode()
    req = urllib.request.Request(f"{cfg['cognito_domain']}/oauth2/token", data=body,
                                 headers={"Content-Type": "application/x-www-form-urlencoded"})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            tokens = json.load(r)
    except urllib.error.HTTPError as e:
        return _deny(f"token endpoint {e.code}")
    claims = claims_of(tokens["id_token"])
    issuer = f"https://cognito-idp.{cfg['region']}.amazonaws.com/{cfg['user_pool_id']}"
    problem = check_claims(claims, cfg["client_id"], issuer)
    if problem:
        return _deny(problem)
    owner_sub = _param(f"{PARAM_PREFIX}/{user}/owner-sub")
    if not owner_sub or not secrets.compare_digest(claims["sub"], owner_sub):
        return _deny(f"sub is not the owner of {user}")  # D2
    usable = _usable(_find(user))
    created = not usable
    inst = usable[0] if usable else _launch(user)
    _relay_up()
    print({"action": "launch", "user": user, "instance": inst["InstanceId"], "created": created}, flush=True)
    clear = f"{COOKIE}=; Path=/_launch/; Secure; HttpOnly; SameSite=Lax; Max-Age=0"
    return _redirect(f"/_launch/wait?rd={urllib.parse.quote(rd)}", [clear])


def _status(user: str) -> dict:
    found = _find(user)
    usable = _usable(found)
    if usable:
        _relay_up()
    state = usable[0]["State"]["Name"] if usable else (found[0]["State"]["Name"] if found else "none")
    return _resp(200, json.dumps({"status": state}), "application/json")


def handler(event, _context):
    path = event.get("rawPath", "")
    headers = {k.lower(): v for k, v in (event.get("headers") or {}).items()}
    query = event.get("queryStringParameters") or {}
    if path in ("/_launch", "/_launch/"):
        return _resp(200, _page("launch.html"))
    if path == "/_launch/wait":
        return _resp(200, _page("wait.html"))
    host = headers.get("x-gekko-host", "")
    user = user_of(host)
    cfg = json.loads(_param(f"{PARAM_PREFIX}/{user}/config") or "null") if user else None
    if not user or not cfg:
        return _resp(404, "not found", "text/plain")
    if path == "/_launch/start":
        return _start(user, host, query, cfg)
    if path == "/_launch/callback":
        return _callback(user, host, query, cfg, event)
    if path == "/_launch/status":
        return _status(user)
    return _resp(404, "not found", "text/plain")
