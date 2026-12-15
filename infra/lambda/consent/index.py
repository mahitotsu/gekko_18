"""3LO の同意の戻り先（設計書 4-9）。GitHub で同意した開発者のブラウザが、最後にここへ来る。

1. Identity がブラウザをここへ戻す（クエリに session_id）。
2. Cognito の Managed Login で、戻ってきた人が誰かを確かめる（state に session_id を入れる）。
3. その人のトークンで CompleteResourceTokenAuth を呼ぶ。Identity は、同意を始めた人と同じときだけ結び付ける（C9）。
"""
import base64
import json
import os
import urllib.parse
import urllib.request

import boto3

DOMAIN = os.environ["COGNITO_DOMAIN"]
CLIENT_ID = os.environ["CLIENT_ID"]
SECRET_ARN = os.environ["CLIENT_SECRET_ARN"]
_secret = {}


def _client_secret() -> str:
    if "v" not in _secret:
        _secret["v"] = json.loads(boto3.client("secretsmanager").get_secret_value(SecretId=SECRET_ARN)["SecretString"])["client_secret"]
    return _secret["v"]


def _page(status: int, text: str):
    return {"statusCode": status, "headers": {"Content-Type": "text/plain; charset=utf-8"}, "body": text}


def handler(event, _context):
    ctx = event.get("requestContext", {})
    base = f"https://{ctx.get('domainName')}"
    path = ctx.get("http", {}).get("path", "/")
    q = event.get("queryStringParameters") or {}
    redirect_uri = f"{base}/callback"

    if path == "/callback":
        if "code" not in q or "state" not in q:
            return _page(400, "missing code or state")
        basic = base64.b64encode(f"{CLIENT_ID}:{_client_secret()}".encode()).decode()
        data = urllib.parse.urlencode({"grant_type": "authorization_code", "code": q["code"],
                                       "client_id": CLIENT_ID, "redirect_uri": redirect_uri}).encode()
        req = urllib.request.Request(f"{DOMAIN}/oauth2/token", data=data,
                                     headers={"Authorization": f"Basic {basic}", "Content-Type": "application/x-www-form-urlencoded"})
        with urllib.request.urlopen(req, timeout=10) as r:
            tokens = json.load(r)
        try:
            boto3.client("bedrock-agentcore").complete_resource_token_auth(
                sessionUri=q["state"], userIdentifier={"userToken": tokens["access_token"]})
        except Exception as e:  # 他人の同意は Identity が拒む（C9）。理由をそのまま返す
            return _page(403, f"binding refused: {type(e).__name__}: {e}")
        return _page(200, "同意を結び付けました。このタブを閉じて、AI の作業に戻ってください。")

    session = q.get("session_id") or q.get("sessionUri")
    if not session:
        return _page(400, "missing session_id")
    auth = f"{DOMAIN}/oauth2/authorize?" + urllib.parse.urlencode({
        "response_type": "code", "client_id": CLIENT_ID, "redirect_uri": redirect_uri,
        "scope": "openid", "state": session})
    return {"statusCode": 302, "headers": {"Location": auth}, "body": ""}
