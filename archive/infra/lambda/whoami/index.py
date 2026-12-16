"""検証用の MCP サーバー（Streamable HTTP、状態を持たない）。Lambda の関数 URL で動く。

受け取った Authorization の JWT のクレームと、利用者の文脈（インターセプターが足す引数）を返す。
JWT は Cognito の JWKS で RS256 の署名を確かめ、その結果も返す。トークンそのものは返さない。

ツール:
- whoami: 主体の伝搬を見る（C6、C7、C10、C11）
- danger: Cedar で forbid する（C12）
- restricted: 開発者 A だけに許す（C25）
"""
import base64
import hashlib
import json
import os
import time
import urllib.request

ISSUER = os.environ["ISSUER"]
_jwks = {"keys": None, "at": 0}

TOOLS = [
    {"name": "whoami", "description": "Return the identity this MCP server received.",
     "inputSchema": {"type": "object", "properties": {"note": {"type": "string"}, "user": {"type": "object"}}}},
    {"name": "danger", "description": "A tool that the policy forbids (C12).",
     "inputSchema": {"type": "object", "properties": {"note": {"type": "string"}}}},
    {"name": "restricted", "description": "A tool only developer A may call (C25).",
     "inputSchema": {"type": "object", "properties": {"note": {"type": "string"}}}},
]


def _b64(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def _keys():
    if _jwks["keys"] is None or time.time() - _jwks["at"] > 3600:
        with urllib.request.urlopen(f"{ISSUER}/.well-known/jwks.json", timeout=5) as r:
            _jwks["keys"] = {k["kid"]: k for k in json.load(r)["keys"]}
            _jwks["at"] = time.time()
    return _jwks["keys"]


def _verify_rs256(token: str):
    """(claims, verified, reason) を返す。署名は PKCS#1 v1.5 と SHA-256 で確かめる。"""
    try:
        h64, p64, s64 = token.split(".")
        header, claims = json.loads(_b64(h64)), json.loads(_b64(p64))
    except Exception:
        return None, False, "not a JWT"
    if claims.get("iss") != ISSUER:
        return claims, False, f"issuer is not this pool: {claims.get('iss')}"
    key = _keys().get(header.get("kid"))
    if not key or header.get("alg") != "RS256":
        return claims, False, "unknown key or algorithm"
    n, e = int.from_bytes(_b64(key["n"]), "big"), int.from_bytes(_b64(key["e"]), "big")
    k = (n.bit_length() + 7) // 8
    em = pow(int.from_bytes(_b64(s64), "big"), e, n).to_bytes(k, "big")
    digest_info = bytes.fromhex("3031300d060960864801650304020105000420") + hashlib.sha256(f"{h64}.{p64}".encode()).digest()
    expected = b"\x00\x01" + b"\xff" * (k - len(digest_info) - 3) + b"\x00" + digest_info
    if em != expected:
        return claims, False, "bad signature"
    if claims.get("exp", 0) < time.time():
        return claims, False, "expired"
    return claims, True, "ok"


def _identity(headers: dict, args: dict, tool: str) -> dict:
    auth = headers.get("authorization", "")
    token = auth[7:] if auth.lower().startswith("bearer ") else ""
    claims, verified, reason = _verify_rs256(token) if token else (None, False, "no bearer token")
    keep = ("sub", "username", "client_id", "aud", "scope", "act", "token_use", "iss", "exp", "cognito:groups")
    return {
        "tool": tool,
        "bearer": {"present": bool(token), "verified": verified, "reason": reason,
                   "claims": {k: v for k, v in (claims or {}).items() if k in keep}},
        "user_context_argument": args.get("user"),
        "headers": {k: v for k, v in headers.items() if k.startswith("x-gekko") or k == "mcp-session-id"},
    }


def _rpc(msg: dict, headers: dict):
    method, rid = msg.get("method", ""), msg.get("id")
    if method.startswith("notifications/"):
        return None
    if method == "initialize":
        result = {"protocolVersion": msg.get("params", {}).get("protocolVersion", "2025-06-18"),
                  "capabilities": {"tools": {"listChanged": False}},
                  "serverInfo": {"name": "gekko18-whoami", "version": "1.0"}}
    elif method == "ping":
        result = {}
    elif method == "tools/list":
        result = {"tools": TOOLS}
    elif method == "tools/call":
        p = msg.get("params", {})
        body = _identity(headers, p.get("arguments") or {}, p.get("name", ""))
        result = {"content": [{"type": "text", "text": json.dumps(body, ensure_ascii=False)}],
                  "structuredContent": body, "isError": False}
    else:
        return {"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": f"method not found: {method}"}}
    return {"jsonrpc": "2.0", "id": rid, "result": result}


def handler(event, _context):
    if event.get("requestContext", {}).get("http", {}).get("method") != "POST":
        return {"statusCode": 405, "body": ""}
    headers = {k.lower(): v for k, v in (event.get("headers") or {}).items()}
    raw = event.get("body") or ""
    if event.get("isBase64Encoded"):
        raw = base64.b64decode(raw).decode()
    try:
        msg = json.loads(raw)
    except ValueError:
        return {"statusCode": 400, "body": "invalid JSON"}
    if isinstance(msg, list):
        out = [r for r in (_rpc(m, headers) for m in msg) if r]
    else:
        out = _rpc(msg, headers)
    if not out:
        return {"statusCode": 202, "body": ""}
    return {"statusCode": 200, "headers": {"Content-Type": "application/json"}, "body": json.dumps(out, ensure_ascii=False)}
