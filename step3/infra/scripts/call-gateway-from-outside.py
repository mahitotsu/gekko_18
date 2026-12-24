#!/usr/bin/env python3
"""
C47 用（検証計画）: VM の外（手元の PC）で開発者としてサインインし、そのアクセストークンで両方の Gateway を呼ぶ。
盗まれたトークンを VM の外で使えるかを確かめる。トークンは画面にもファイルにも出さず、状態コードだけを表示する。

前提:
- 検証の担当者が、自分の端末で実行する。ブラウザでのサインインが要る。
- 利用者の web クライアントに、戻り先 http://localhost:8765/callback が一時的に足してある。
  ふだんは足さない。C47 が終わったら外す。
- AWS CLI の認証情報で、SSM の /gekko18/common、/gekko18/users/<利用者>/config、 /gekko18/gateway/* を読める。

使い方: scripts/call-gateway-from-outside.py [利用者]   （既定は dev-a）
"""
import base64
import hashlib
import http.server
import json
import secrets
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request

USER = sys.argv[1] if len(sys.argv) > 1 else "dev-a"
REGION = "ap-northeast-1"
PORT = 8765
REDIRECT = f"http://localhost:{PORT}/callback"
MODEL = "jp.anthropic.claude-haiku-4-5-20251001-v1:0"


def param(name: str) -> str:
    return subprocess.run(["aws", "ssm", "get-parameter", "--region", REGION, "--name", name,
                           "--query", "Parameter.Value", "--output", "text"],
                          check=True, capture_output=True, text=True).stdout.strip()


conf = {**json.loads(param("/gekko18/common")), **json.loads(param(f"/gekko18/users/{USER}/config"))}
inference = urllib.parse.urlparse(param("/gekko18/gateway/inference-url"))
mcp = urllib.parse.urlparse(param("/gekko18/gateway/mcp-url"))

state = secrets.token_urlsafe(24)
verifier = secrets.token_urlsafe(64)
challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
code_box: dict = {}


class Callback(http.server.BaseHTTPRequestHandler):
    def do_GET(self):  # noqa: N802
        q = dict(urllib.parse.parse_qsl(urllib.parse.urlparse(self.path).query))
        ok = q.get("state") == state and "code" in q
        if ok:
            code_box["code"] = q["code"]
        body = ("サインインできた。この画面は閉じてよい。" if ok else "サインインに失敗した。").encode()
        self.send_response(200 if ok else 400)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):  # パスにコードが入るので出さない
        pass


url = f"{conf['cognito_domain']}/oauth2/authorize?" + urllib.parse.urlencode({
    "response_type": "code", "client_id": conf["client_id"], "redirect_uri": REDIRECT, "scope": conf["scopes"],
    "state": state, "code_challenge": challenge, "code_challenge_method": "S256"})
print(f"ブラウザで次の URL を開き、{USER} でサインインする（プライベートウィンドウを勧める）:\n\n{url}\n", flush=True)
server = http.server.HTTPServer(("127.0.0.1", PORT), Callback)
while "code" not in code_box:
    server.handle_request()

req = urllib.request.Request(f"{conf['cognito_domain']}/oauth2/token", data=urllib.parse.urlencode({
    "grant_type": "authorization_code", "client_id": conf["client_id"], "code": code_box.pop("code"),
    "redirect_uri": REDIRECT, "code_verifier": verifier}).encode(),
    headers={"Content-Type": "application/x-www-form-urlencoded"})
with urllib.request.urlopen(req, timeout=10) as r:
    token = json.load(r)["access_token"]
print("トークンを得た（表示しない）", flush=True)


def call(name: str, url: str, body: dict, extra: dict | None = None) -> dict:
    headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json",
               "Accept": "application/json, text/event-stream", **(extra or {})}
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            print(f"{name}: {r.status}", flush=True)
            return dict(r.headers)
    except urllib.error.HTTPError as e:
        print(f"{name}: {e.code} {e.read()[:200].decode(errors='replace')}", flush=True)
        return {}


ip = urllib.request.urlopen("https://checkip.amazonaws.com", timeout=10).read().decode().strip()
print(f"呼び出し元の公開 IP: {ip}（VM の外）", flush=True)
call("推論 /v1/messages", f"https://{inference.netloc}/inference/v1/messages",
     {"model": MODEL, "max_tokens": 5, "messages": [{"role": "user", "content": "hi"}]},
     {"anthropic-version": "2023-06-01"})
h = call("MCP initialize", f"https://{mcp.netloc}/mcp", {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
    "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "c47", "version": "1"}}})
sid = {k.lower(): v for k, v in h.items()}.get("mcp-session-id")
call("MCP tools/list", f"https://{mcp.netloc}/mcp", {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
     {"Mcp-Session-Id": sid} if sid else None)
del token
