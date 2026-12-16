#!/usr/bin/env python3
"""
トークンの代理（設計書 4-12、5 章）。開発者と別の OS ユーザー tokenproxy で動く。

- 127.0.0.1:4259 → 推論用 Gateway の /inference（Claude Code の ANTHROPIC_BASE_URL）
- 127.0.0.1:4260 → MCP 用 Gateway（/mcp）
Box の中からは host.box.internal:4259/4260 で届く。

受けた要求の Authorization と x-api-key を捨て、Cognito のアクセストークンを付けて送る。
期限の 2 分前にリフレッシュトークンで取り直し、取り直したトークンはメモリーにだけ持つ（C17）。
開発者がサインインし直して tokens.json が変わったら、読み直す。応答はストリームのまま返す（SSE）。
"""
from __future__ import annotations
import base64
import http.client
import http.server
import json
import os
import threading
import time
import urllib.parse
import urllib.request

CLIENT = json.load(open("/etc/tokenproxy/client.json"))
TOKENS_FILE = "/etc/tokenproxy/tokens.json"
HOP = {"connection", "keep-alive", "proxy-connection", "transfer-encoding", "te", "trailer", "upgrade",
       "host", "authorization", "x-api-key", "content-length"}
_lock = threading.Lock()
_tok = {"access": None, "refresh": None, "exp": 0, "mtime": 0}


def _token() -> str | None:
    with _lock:
        try:
            m = os.stat(TOKENS_FILE).st_mtime
        except FileNotFoundError:
            return None
        if m != _tok["mtime"]:
            d = json.load(open(TOKENS_FILE))
            _tok.update(access=d["access_token"], refresh=d.get("refresh_token"), exp=d["expires_at"], mtime=m)
        if _tok["exp"] - 120 < time.time() and _tok["refresh"]:
            basic = base64.b64encode(f"{CLIENT['client_id']}:{CLIENT['client_secret']}".encode()).decode()
            req = urllib.request.Request(
                CLIENT["token_endpoint"],
                data=urllib.parse.urlencode({"grant_type": "refresh_token", "refresh_token": _tok["refresh"],
                                             "client_id": CLIENT["client_id"]}).encode(),
                headers={"Authorization": f"Basic {basic}", "Content-Type": "application/x-www-form-urlencoded"})
            try:
                with urllib.request.urlopen(req, timeout=10) as r:
                    d = json.load(r)
                _tok.update(access=d["access_token"], exp=int(time.time()) + int(d.get("expires_in", 3600)))
                print(f"refreshed access token, valid for {d.get('expires_in')} s", flush=True)
            except Exception as e:  # 取り直せなければ古いトークンで送り、Gateway の 401 を返す
                print(f"refresh failed: {type(e).__name__}", flush=True)
        return _tok["access"]


def handler_for(base_url: str):
    base = urllib.parse.urlparse(base_url)

    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.0"  # 応答の終わりで接続を閉じる。ストリームをそのまま流せる

        def _forward(self):
            token = _token()
            if not token:
                self.send_error(503, "Not signed in: open the IDE in the browser first")
                return
            length = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(length) if length else None
            headers = {k: v for k, v in self.headers.items() if k.lower() not in HOP}
            headers["Authorization"] = f"Bearer {token}"
            if body is not None:
                headers["Content-Length"] = str(len(body))
            conn = http.client.HTTPSConnection(base.hostname, base.port or 443, timeout=600)
            try:
                conn.request(self.command, base.path.rstrip("/") + self.path, body=body, headers=headers)
                resp = conn.getresponse()
                self.send_response(resp.status, resp.reason)
                for k, v in resp.getheaders():
                    if k.lower() not in ("connection", "transfer-encoding", "keep-alive"):
                        self.send_header(k, v)
                self.end_headers()
                while chunk := resp.read1(65536):
                    self.wfile.write(chunk)
                    self.wfile.flush()
            finally:
                conn.close()

        do_GET = do_POST = do_PUT = do_DELETE = do_PATCH = _forward

        def log_message(self, fmt, *args):  # パスと状態だけ。ヘッダーは出さない
            print(f"{self.command} {self.path.split('?')[0]} {args[1] if len(args) > 1 else ''}", flush=True)

    return Handler


if __name__ == "__main__":
    servers = [
        http.server.ThreadingHTTPServer(("127.0.0.1", 4259), handler_for(CLIENT["inference_base"])),
        http.server.ThreadingHTTPServer(("127.0.0.1", 4260), handler_for(CLIENT["mcp_base"])),
    ]
    for s in servers[1:]:
        threading.Thread(target=s.serve_forever, daemon=True).start()
    servers[0].serve_forever()
