"""起動の Lambda（段階 2 の計画 2-1、段階 1 の設計書 4-3「起動のしかた」）。

CloudFront の /_launch/* だけを受ける（OAC 付きの関数 URL）。利用者は、CloudFront Function が
Host を写したヘッダー x-gekko-host の先頭のラベルで決める。関数 URL には Host を渡せないため。

- /_launch/          VM がないときに CloudFront がエラーの代わりに返す画面。/_launch/start に移るだけ。
- /_launch/start     その利用者の web クライアントで Cognito にサインインさせる（認可コードと PKCE）。
- /_launch/callback  ID トークンの sub が所有者の sub と一致するときだけ、起動テンプレートから VM を起動する。
- /_launch/wait      起動中の画面。/_launch/status と /_vm/health を聞き、準備ができたら元のパスへ移る。
- /_launch/status    その利用者の VM の状態。VM があれば、中継の台数を 1 に戻す。

ランディングページ（段階 2 の計画 2-2）も受け持つ。x-gekko-host が LANDING_HOST のときは、そちらの経路に入る。

- /                  ランディングページ。セッションがなければ /signin へ。
- /signin, /callback landing クライアントで Cognito にサインインし、署名したセッションの Cookie を出す。
- /signout           セッションを消し、Cognito からもサインアウトする。
- /api/env           本人の VM の状態（GET）。
- /api/env/stop      本人の VM を終了する（POST だけ。Origin がランディングページのときだけ）。

Cookie はすべて __Host- を付ける。開発者のサブドメイン（AI が書いたコードが動く）から上書きされないようにするため。

対象の VM は、いつも Owner タグ（利用者名）で探す。呼び出し元は VM の ID を指定できない。
"""
import base64
import datetime
import hashlib
import hmac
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
LANDING_HOST = os.environ.get("LANDING_HOST", "")
COOKIE = "__Host-gekko_launch"
LANDING_AUTH_COOKIE = "__Host-gekko_signin"
SESSION_COOKIE = "__Host-gekko_session"
SESSION_SECONDS = 8 * 3600
USER_RE = re.compile(r"^[a-z0-9-]{1,40}$")
STATES = ["pending", "running", "shutting-down"]
HERE = os.path.dirname(__file__)

ec2 = boto3.client("ec2")
ssm = boto3.client("ssm")
asg = boto3.client("autoscaling")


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


def sign_session(user: str, key: bytes, now: float | None = None) -> str:
    """利用者名と期限に HMAC-SHA256 で署名した、セッションの Cookie の値。"""
    now = time.time() if now is None else now
    body = base64.urlsafe_b64encode(json.dumps({"u": user, "exp": int(now) + SESSION_SECONDS}).encode()).decode().rstrip("=")
    sig = base64.urlsafe_b64encode(hmac.new(key, body.encode(), hashlib.sha256).digest()).decode().rstrip("=")
    return f"{body}.{sig}"


def verify_session(value: str | None, key: bytes, now: float | None = None) -> str | None:
    """署名と期限が正しければ利用者名を、そうでなければ None を返す。"""
    now = time.time() if now is None else now
    if not value or value.count(".") != 1:
        return None
    body, sig = value.split(".")
    want = base64.urlsafe_b64encode(hmac.new(key, body.encode(), hashlib.sha256).digest()).decode().rstrip("=")
    if not hmac.compare_digest(sig, want):
        return None
    try:
        data = json.loads(base64.urlsafe_b64decode(body + "=" * (-len(body) % 4)))
    except Exception:
        return None
    user = data.get("u")
    if not isinstance(user, str) or not USER_RE.match(user) or float(data.get("exp", 0)) <= now:
        return None
    return user


def same_origin(headers: dict, host: str = LANDING_HOST) -> bool:
    """状態を変える要求は、ランディングページ自身から来たものだけを受ける。親子は同じサイトなので SameSite では防げない。"""
    return bool(host) and headers.get("origin") == f"https://{host}"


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
    return res["Instances"][0]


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


def _cookie_value(event: dict, name: str = COOKIE) -> str | None:
    for c in event.get("cookies") or []:
        k, _, v = c.partition("=")
        if k.strip() == name:
            return v.strip()
    return None


def _exchange(cfg: dict, code: str, redirect_uri: str, verifier: str) -> tuple[dict, str | None]:
    """認可コードを ID トークンに替え、中身を確かめる。問題があれば (空, 理由) を返す。"""
    body = urllib.parse.urlencode({
        "grant_type": "authorization_code", "client_id": cfg["client_id"], "code": code,
        "redirect_uri": redirect_uri, "code_verifier": verifier,
    }).encode()
    req = urllib.request.Request(f"{cfg['cognito_domain']}/oauth2/token", data=body,
                                 headers={"Content-Type": "application/x-www-form-urlencoded"})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            tokens = json.load(r)
    except urllib.error.HTTPError as e:
        return {}, f"token endpoint {e.code}"
    claims = claims_of(tokens["id_token"])
    issuer = f"https://cognito-idp.{cfg['region']}.amazonaws.com/{cfg['user_pool_id']}"
    return claims, check_claims(claims, cfg["client_id"], issuer)


def _start(user: str, host: str, query: dict, cfg: dict) -> dict:
    state = secrets.token_urlsafe(24)
    verifier, challenge = pkce_pair()
    rd = safe_rd(query.get("rd"))
    params = {
        "response_type": "code", "client_id": cfg["client_id"], "redirect_uri": f"https://{host}/_launch/callback",
        "scope": "openid", "state": state, "code_challenge": challenge, "code_challenge_method": "S256",
    }
    cookie = f"{COOKIE}={pack_cookie(state, verifier, rd)}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600"
    return _redirect(f"{cfg['cognito_domain']}/oauth2/authorize?{urllib.parse.urlencode(params)}", [cookie])


def _callback(user: str, host: str, query: dict, cfg: dict, event: dict) -> dict:
    saved = unpack_cookie(_cookie_value(event))
    if not saved or not query.get("code") or not secrets.compare_digest(saved[0], query.get("state", "")):
        return _deny("state mismatch")
    _, verifier, rd = saved
    claims, problem = _exchange(cfg, query["code"], f"https://{host}/_launch/callback", verifier)
    if problem:
        return _deny(problem)
    owner_sub = _param(f"{PARAM_PREFIX}/{user}/owner-sub")
    if not owner_sub or not secrets.compare_digest(claims["sub"], owner_sub):
        return _deny(f"sub is not the owner of {user}")  # D2
    usable = _usable(_find(user))
    created = not usable
    try:
        inst = usable[0] if usable else _launch(user)
    except Exception as e:  # noqa: BLE001
        # 落ちると関数 URL が 502 を返し、CloudFront が起動の画面に戻すので、サインインと失敗を繰り返す。画面を返して断つ
        print({"error": "launch failed", "user": user, "reason": str(e)}, flush=True)
        return _resp(500, _page("failed.html"))
    _relay_up()
    print({"action": "launch", "user": user, "instance": inst["InstanceId"], "created": created}, flush=True)
    clear = f"{COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0"
    return _redirect(f"/_launch/wait?rd={urllib.parse.quote(rd)}", [clear])


def _status(user: str) -> dict:
    found = _find(user)
    usable = _usable(found)
    if usable:
        _relay_up()
    state = usable[0]["State"]["Name"] if usable else (found[0]["State"]["Name"] if found else "none")
    return _resp(200, json.dumps({"status": state}), "application/json")


# ---------------- ランディングページ ----------------
_session_key: bytes | None = None


def _key() -> bytes:
    """セッションに署名する鍵。なければ作る（SecureString、AWS 管理の aws/ssm キー）。"""
    global _session_key
    if _session_key is None:
        name = f"{PARAM_PREFIX}/_landing/session-key"
        try:
            value = ssm.get_parameter(Name=name, WithDecryption=True)["Parameter"]["Value"]
        except ssm.exceptions.ParameterNotFound:
            try:
                ssm.put_parameter(Name=name, Value=secrets.token_urlsafe(48), Type="SecureString", Overwrite=False)
            except ssm.exceptions.ParameterAlreadyExists:
                pass  # 同時に作った別の実行に任せる
            value = ssm.get_parameter(Name=name, WithDecryption=True)["Parameter"]["Value"]
        _session_key = value.encode()
    return _session_key


def _session_cookie(value: str, max_age: int) -> str:
    return f"{SESSION_COOKIE}={value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age={max_age}"


def _landing(event: dict, path: str, headers: dict, query: dict) -> dict:
    method = event.get("requestContext", {}).get("http", {}).get("method", "GET")
    cfg = json.loads(_param(f"{PARAM_PREFIX}/_landing/config") or "null")
    if not cfg:
        return _resp(503, "not configured", "text/plain")
    host = LANDING_HOST
    if path == "/signin":
        state = secrets.token_urlsafe(24)
        verifier, challenge = pkce_pair()
        params = {
            "response_type": "code", "client_id": cfg["client_id"], "redirect_uri": f"https://{host}/callback",
            "scope": "openid", "state": state, "code_challenge": challenge, "code_challenge_method": "S256",
        }
        cookie = f"{LANDING_AUTH_COOKIE}={pack_cookie(state, verifier, '/')}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600"
        return _redirect(f"{cfg['cognito_domain']}/oauth2/authorize?{urllib.parse.urlencode(params)}", [cookie])
    if path == "/callback":
        saved = unpack_cookie(_cookie_value(event, LANDING_AUTH_COOKIE))
        if not saved or not query.get("code") or not secrets.compare_digest(saved[0], query.get("state", "")):
            return _deny("landing state mismatch")
        claims, problem = _exchange(cfg, query["code"], f"https://{host}/callback", saved[1])
        if problem:
            return _deny(f"landing {problem}")
        user = claims.get("cognito:username", "")
        owner_sub = _param(f"{PARAM_PREFIX}/{user}/owner-sub") if USER_RE.match(user) else None
        if not owner_sub or not secrets.compare_digest(claims["sub"], owner_sub):
            return _deny(f"landing: {user} has no environment")
        print({"action": "landing signin", "user": user}, flush=True)
        clear = f"{LANDING_AUTH_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0"
        return _redirect("/", [clear, _session_cookie(sign_session(user, _key()), SESSION_SECONDS)])
    if path == "/signout":
        logout = urllib.parse.urlencode({"client_id": cfg["client_id"], "logout_uri": f"https://{host}/"})
        return _redirect(f"{cfg['cognito_domain']}/logout?{logout}", [_session_cookie("", 0)])

    user = verify_session(_cookie_value(event, SESSION_COOKIE), _key())
    if path == "/":
        return _resp(200, _page("landing.html")) if user else _redirect("/signin")
    if not user:
        return _resp(401, json.dumps({"error": "signin required"}), "application/json")
    if path == "/api/env" and method == "GET":
        found = _find(user)
        usable = _usable(found)
        state = usable[0]["State"]["Name"] if usable else (found[0]["State"]["Name"] if found else "none")
        # 外部サービス（GitHub）の承認は Consent portal が受ける。使わない構成では null になる
        consent = _param(f"{PARAM_PREFIX}/_landing/consent-url")
        body = {"user": user, "status": state, "url": f"https://{user}.{DOMAIN}/", "consent_url": consent}
        return _resp(200, json.dumps(body), "application/json")
    if path == "/api/env/stop" and method == "POST":
        if not same_origin(headers):
            print({"denied": "landing stop: origin", "user": user, "origin": headers.get("origin")}, flush=True)
            return _resp(403, json.dumps({"error": "bad origin"}), "application/json")
        ids = [i["InstanceId"] for i in _usable(_find(user))]
        if ids:
            ec2.terminate_instances(InstanceIds=ids)
        print({"action": "landing stop", "user": user, "instances": ids}, flush=True)
        return _resp(200, json.dumps({"stopped": ids}), "application/json")
    return _resp(404, "not found", "text/plain")


def handler(event, _context):
    path = event.get("rawPath", "")
    headers = {k.lower(): v for k, v in (event.get("headers") or {}).items()}
    query = event.get("queryStringParameters") or {}
    if LANDING_HOST and headers.get("x-gekko-host", "").lower().split(":")[0] == LANDING_HOST:
        return _landing(event, path, headers, query)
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
