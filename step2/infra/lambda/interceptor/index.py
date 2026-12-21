"""MCP 用 Gateway の要求インターセプター（「2LO と利用者の文脈」）。

whoami-ctx ターゲットの tools/call だけを書き換える。Gateway が検証した受信 JWT から sub と username を取り、
引数 `user` と `_meta["gekko/user"]` を上書きする。AI が偽の `user` を送っても、ここで置き換わる（C17）。
JWT の署名は Gateway の受信認証が確かめ済みなので、ここでは中身を読むだけにする。
"""
import base64
import json

TARGET_PREFIX = "whoami-ctx___"


def _claims(auth: str) -> dict:
    try:
        payload = auth.split(" ", 1)[1].split(".")[1]
        return json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
    except Exception:
        return {}


def handler(event, _context):
    req = event.get("mcp", {}).get("gatewayRequest", {})
    body = req.get("body") or {}
    params = body.get("params") or {}
    if body.get("method") == "tools/call" and str(params.get("name", "")).startswith(TARGET_PREFIX):
        headers = {k.lower(): v for k, v in (req.get("headers") or {}).items()}
        c = _claims(headers.get("authorization", ""))
        user = {"sub": c.get("sub"), "username": c.get("username"), "set_by": "gateway-interceptor"}
        params.setdefault("arguments", {})["user"] = user
        params.setdefault("_meta", {})["gekko/user"] = user
        body["params"] = params
    return {"interceptorOutputVersion": "1.0", "mcp": {"transformedGatewayRequest": {"body": body}}}
