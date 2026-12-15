#!/usr/bin/env python3
"""
from __future__ import annotations
認証プロキシの認証サービス（root で動き、127.0.0.1:9000 だけで待つ）。nginx の auth_request から呼ばれる。

- /_auth/login     Cognito の Managed Login へ送る（認可コードフロー）
- /_auth/callback  コードをトークンに換え、ユーザー名が VM の所有者と一致するときだけセッションを作る（C16）。
                   トークンはトークンの代理だけが読めるファイルに置く（root:tokenproxy 640）
- /_auth/check     セッションの確認（nginx の auth_request）
- /_auth/logout    セッションを消す

設定は /etc/gekko/authsvc.json（root 600）。トークンもクライアントの秘密もログに出さない。
"""
import base64
import http.server
import json
import os
import secrets
import tempfile
import time
import urllib.parse
import urllib.request

CONF = json.load(open("/etc/gekko/authsvc.json"))
TOKENS_FILE = "/etc/tokenproxy/tokens.json"
TOKENPROXY_GID = int(CONF["tokenproxy_gid"])
SESSION_SECONDS = 12 * 3600
_states: dict[str, tuple[str, float]] = {}
_sessions: dict[str, tuple[str, float]] = {}


def _claims(jwt: str) -> dict:
    p = jwt.split(".")[1]
    return json.loads(base64.urlsafe_b64decode(p + "=" * (-len(p) % 4)))


def _write_tokens(tokens: dict) -> None:
    data = {"access_token": tokens["access_token"], "refresh_token": tokens.get("refresh_token", ""),
            "expires_at": int(time.time()) + int(tokens.get("expires_in", 3600))}
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(TOKENS_FILE))
    with os.fdopen(fd, "w") as f:
        json.dump(data, f)
    os.chown(tmp, 0, TOKENPROXY_GID)
    os.chmod(tmp, 0o640)
    os.replace(tmp, TOKENS_FILE)


class Handler(http.server.BaseHTTPRequestHandler):
    def _send(self, code: int, body: str = "", headers: dict | None = None) -> None:
        b = body.encode()
        self.send_response(code)
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def _session(self):
        for part in self.headers.get("Cookie", "").split(";"):
            k, _, v = part.strip().partition("=")
            if k == "gekko_sid" and v in _sessions and _sessions[v][1] > time.time():
                return v
        return None

    def do_GET(self):  # noqa: N802
        url = urllib.parse.urlparse(self.path)
        q = dict(urllib.parse.parse_qsl(url.query))
        site = CONF["site_url"]
        redirect_uri = f"{site}/_auth/callback"
        if url.path == "/_auth/check":
            return self._send(200 if self._session() else 401)
        if url.path == "/_auth/login":
            state = secrets.token_urlsafe(24)
            rd = q.get("rd", "/")
            _states[state] = (rd if rd.startswith("/") else "/", time.time() + 600)
            loc = f"{CONF['cognito_domain']}/oauth2/authorize?" + urllib.parse.urlencode({
                "response_type": "code", "client_id": CONF["client_id"], "redirect_uri": redirect_uri,
                "scope": CONF["scopes"], "state": state})
            return self._send(302, "", {"Location": loc})
        if url.path == "/_auth/callback":
            st = _states.pop(q.get("state", ""), None)
            if not st or st[1] < time.time() or "code" not in q:
                return self._send(400, "サインインをやり直してください。")
            basic = base64.b64encode(f"{CONF['client_id']}:{CONF['client_secret']}".encode()).decode()
            req = urllib.request.Request(
                f"{CONF['cognito_domain']}/oauth2/token",
                data=urllib.parse.urlencode({"grant_type": "authorization_code", "code": q["code"],
                                             "client_id": CONF["client_id"], "redirect_uri": redirect_uri}).encode(),
                headers={"Authorization": f"Basic {basic}", "Content-Type": "application/x-www-form-urlencoded"})
            with urllib.request.urlopen(req, timeout=10) as r:
                tokens = json.load(r)
            username = _claims(tokens["access_token"]).get("username")
            if username != CONF["owner"]:
                self.log_message("refused sign-in of %s (owner is %s)", username, CONF["owner"])
                return self._send(403, "この VM の所有者ではありません。")
            _write_tokens(tokens)
            sid = secrets.token_urlsafe(32)
            _sessions[sid] = (username, time.time() + SESSION_SECONDS)
            cookie = f"gekko_sid={sid}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age={SESSION_SECONDS}"
            return self._send(302, "", {"Location": st[0], "Set-Cookie": cookie})
        if url.path == "/_auth/logout":
            sid = self._session()
            if sid:
                _sessions.pop(sid, None)
            return self._send(302, "", {"Location": f"{CONF['cognito_domain']}/logout?" + urllib.parse.urlencode(
                {"client_id": CONF["client_id"], "logout_uri": f"{site}/"}),
                "Set-Cookie": "gekko_sid=; Path=/; Max-Age=0"})
        return self._send(404)

    def log_message(self, fmt, *args):  # パスにコードが入るので、パスは出さない
        if "refused" in fmt:
            super().log_message(fmt, *args)


if __name__ == "__main__":
    http.server.ThreadingHTTPServer(("127.0.0.1", 9000), Handler).serve_forever()
