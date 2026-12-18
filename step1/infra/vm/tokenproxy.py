#!/usr/bin/env python3
"""
トークンプロキシ（設計書 4-11、5 章）。dev と別の OS ユーザー tokenproxy で動き、次の 3 つの口を 127.0.0.1 だけで待つ。

- 127.0.0.1:9000 → サインインの受け口。nginx の auth_request と /_auth/ から呼ばれる
    /_auth/login     Cognito の Managed Login へ送る（認可コードフローと PKCE。web クライアントは公開クライアントで、秘密を持たない）
    /_auth/callback  コードをトークンに換え、sub が VM の所有者の sub と一致するときだけセッションを作る（C19）
    /_auth/check     セッションの確認（nginx の auth_request）
    /_auth/logout    セッションを消す
- 127.0.0.1:4259 → 推論用 Gateway の /inference（Claude Code の ANTHROPIC_BASE_URL）
- 127.0.0.1:4260 → MCP 用 Gateway（/mcp）

トークンはファイルに置かず、このプロセスのメモリーにだけ持つ。サインインのたびに最後の 1 組で置き換え、
期限の 2 分前にリフレッシュトークンで取り直す（C6）。プロセスが止まるとトークンは消え、サインインし直しになる（C45）。
Gateway へは、受けた要求の Authorization と x-api-key を捨て、アクセストークンを付けて送る（C34）。応答はストリームのまま返す（SSE）。
設定は /etc/tokenproxy/client.json（root:tokenproxy 640。秘密は入っていない）。トークンもコードもログに出さない。
"""
from __future__ import annotations
import base64
import hashlib
import http.client
import http.server
import json
import os
import re
import secrets
import threading
import time
import urllib.parse
import urllib.request

CONF = json.load(open(os.environ.get("TOKENPROXY_CONFIG", "/etc/tokenproxy/client.json")))
SESSION_SECONDS = 12 * 3600
HOP = {"connection", "keep-alive", "proxy-connection", "transfer-encoding", "te", "trailer", "upgrade",
       "host", "authorization", "x-api-key", "content-length"}
_lock = threading.Lock()
_tok = {"access": None, "refresh": None, "exp": 0}
_states: dict[str, tuple[str, float, str]] = {}  # state → (戻り先, 期限, PKCE の code_verifier)
_sessions: dict[str, float] = {}


def _claims(jwt: str) -> dict:
    """署名は確かめない。トークンは今 Cognito のトークンエンドポイントから TLS で受け取ったものだけを読む。"""
    p = jwt.split(".")[1]
    return json.loads(base64.urlsafe_b64decode(p + "=" * (-len(p) % 4)))


def _token_request(form: dict) -> dict:
    # 公開クライアントなので、クライアントの認証はない。コードの交換は PKCE の code_verifier で、この要求の主を確かめる
    req = urllib.request.Request(
        f"{CONF['cognito_domain']}/oauth2/token",
        data=urllib.parse.urlencode({**form, "client_id": CONF["client_id"]}).encode(),
        headers={"Content-Type": "application/x-www-form-urlencoded"})
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.load(r)


def _keep(tokens: dict, refresh: str | None) -> None:
    _tok.update(access=tokens["access_token"], refresh=refresh,
                exp=int(time.time()) + int(tokens.get("expires_in", 3600)))


def _token() -> str | None:
    with _lock:
        if _tok["access"] and _tok["exp"] - 120 < time.time() and _tok["refresh"]:
            try:
                d = _token_request({"grant_type": "refresh_token", "refresh_token": _tok["refresh"]})
                # ローテーションは段階 1 では使わない。返ってきたら持ち替える（設計書 5 章）
                _keep(d, d.get("refresh_token") or _tok["refresh"])
                print(f"refreshed access token, valid for {d.get('expires_in')} s", flush=True)
            except Exception as e:  # 取り直せなければ古いトークンで送り、Gateway の 401 を返す
                print(f"refresh failed: {type(e).__name__}", flush=True)
        return _tok["access"]


class AuthHandler(http.server.BaseHTTPRequestHandler):
    """サインインの受け口（9000）。nginx を経て、ブラウザからだけ来る想定。"""

    def _send(self, code: int, body: str = "", headers: dict | None = None) -> None:
        b = body.encode()
        self.send_response(code)
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def _session(self) -> str | None:
        for part in self.headers.get("Cookie", "").split(";"):
            k, _, v = part.strip().partition("=")
            if k == "gekko_sid" and _sessions.get(v, 0) > time.time():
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
            verifier = secrets.token_urlsafe(64)  # 86 文字。RFC 7636 の 43〜128 文字に収まる
            challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
            rd = q.get("rd", "/")
            _states[state] = (rd if rd.startswith("/") and not rd.startswith("//") else "/", time.time() + 600, verifier)
            loc = f"{CONF['cognito_domain']}/oauth2/authorize?" + urllib.parse.urlencode({
                "response_type": "code", "client_id": CONF["client_id"], "redirect_uri": redirect_uri,
                "scope": CONF["scopes"], "state": state, "code_challenge": challenge, "code_challenge_method": "S256"})
            return self._send(302, "", {"Location": loc})
        if url.path == "/_auth/callback":
            st = _states.pop(q.get("state", ""), None)
            if not st or st[1] < time.time() or "code" not in q:
                return self._send(400, "サインインをやり直してください。")
            try:
                tokens = _token_request({"grant_type": "authorization_code", "code": q["code"], "redirect_uri": redirect_uri,
                                         "code_verifier": st[2]})
            except Exception as e:
                print(f"code exchange failed: {type(e).__name__}", flush=True)
                return self._send(502, "サインインに失敗しました。やり直してください。")
            sub = _claims(tokens["access_token"]).get("sub")
            if not sub or sub != CONF["owner_sub"]:
                print("refused sign-in: sub does not match the owner of this VM", flush=True)
                return self._send(403, "この VM の所有者ではありません。")
            with _lock:
                _keep(tokens, tokens.get("refresh_token"))
            sid = secrets.token_urlsafe(32)
            _sessions[sid] = time.time() + SESSION_SECONDS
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
        pass


def _session_of(user_id) -> str:
    """Claude Code が user_id に入れた JSON の文字列から、セッション ID を取り出す。取れなければ空。"""
    try:
        sid = json.loads(user_id).get("session_id", "") if isinstance(user_id, str) else ""
    except (ValueError, AttributeError):
        sid = ""
    return re.sub(r"[^A-Za-z0-9_.:-]", "", str(sid))[:64]


def _rewrite_metadata(body: bytes) -> bytes:
    """Messages API の metadata.user_id を、所有者の sub とセッション ID で作り直す。

    Claude Code は metadata.user_id に JSON の文字列を入れて送る。Gateway はこれを Bedrock の
    request metadata に写し、Bedrock は文字の制限に合わないとして 400 を返す。
    元の値は AI の側が付けるので信用せず、利用者は VM の所有者の sub で示す。
    セッションの追跡のため、セッション ID だけを、使える文字に絞って残す。
    """
    try:
        req = json.loads(body)
    except ValueError:
        return body
    if not isinstance(req, dict) or "metadata" not in req:
        return body
    meta = req["metadata"] if isinstance(req["metadata"], dict) else {}
    sid = _session_of(meta.get("user_id"))
    req["metadata"] = {"user_id": f"{CONF['owner_sub']}:{sid}" if sid else CONF["owner_sub"]}
    return json.dumps(req, ensure_ascii=False).encode()


def proxy_handler(base_url: str):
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
            if body and self.path.split("?")[0].endswith("/v1/messages"):
                body = _rewrite_metadata(body)
            headers = {k: v for k, v in self.headers.items() if k.lower() not in HOP}
            headers["Authorization"] = f"Bearer {token}"
            if body is not None:
                headers["Content-Length"] = str(len(body))
            conn = http.client.HTTPSConnection(base.hostname, base.port or 443, timeout=600)
            try:
                try:
                    conn.request(self.command, base.path.rstrip("/") + self.path, body=body, headers=headers)
                    resp = conn.getresponse()
                except OSError as e:  # 名前解決や接続の失敗。応答を返さずに切らず、502 で知らせる
                    print(f"gateway unreachable: {type(e).__name__}", flush=True)
                    self.send_error(502, "Gateway unreachable")
                    return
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
        http.server.ThreadingHTTPServer(("127.0.0.1", 9000), AuthHandler),
        http.server.ThreadingHTTPServer(("127.0.0.1", 4259), proxy_handler(CONF["inference_base"])),
        http.server.ThreadingHTTPServer(("127.0.0.1", 4260), proxy_handler(CONF["mcp_base"])),
    ]
    for s in servers[1:]:
        threading.Thread(target=s.serve_forever, daemon=True).start()
    servers[0].serve_forever()
