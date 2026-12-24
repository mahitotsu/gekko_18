#!/usr/bin/env python3
"""GitHub App のトークンを取り、git proxy（proxy/git.conf）に渡す。

proxy の EC2 では、root で 30 分ごとに動く（gekko-git-token.timer）。トークンは 1 時間で切れる。
  git-token.py renew <SSM の接頭辞> <owner/repo>...
管理者の端末では、scripts/github-app.sh が、鍵と設定が正しいかを確かめるために呼ぶ。トークンはすぐ無効にし、表示しない。
  git-token.py check <Client ID> <秘密鍵のファイル> <owner/repo>...

トークンは、許可したリポジトリの Contents の読み書きだけに絞って発行する。
"""
from __future__ import annotations  # proxy の EC2 の Python は 3.9

import base64
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

API = "https://api.github.com"
AUTH_MAP = "/run/gekko-git-token/auth.map"
KEY_DIR = "/run"  # 鍵を一時的に置く場所。メモリーの上


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def app_jwt(client_id: str, key_file: str, now: int) -> str:
    """App としての署名つきの証明。10 分以内に切れるものしか、GitHub は受けない。"""
    claims = {"iat": now - 60, "exp": now + 300, "iss": client_id}
    body = ".".join(b64url(json.dumps(x).encode()) for x in ({"alg": "RS256", "typ": "JWT"}, claims))
    sig = subprocess.run(["openssl", "dgst", "-sha256", "-sign", key_file], input=body.encode(), capture_output=True, check=True).stdout
    return f"{body}.{b64url(sig)}"


def github(method: str, path: str, bearer: str, body: dict | None = None) -> dict:
    req = urllib.request.Request(API + path, method=method, data=None if body is None else json.dumps(body).encode(), headers={
        "Authorization": f"Bearer {bearer}", "Accept": "application/vnd.github+json", "User-Agent": "git-proxy"})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            data = r.read()
            return json.loads(data) if data else {}
    except urllib.error.HTTPError as e:
        # 答えの本文に、秘密は入らない
        raise SystemExit(f"GitHub が {e.code} を返した（{method} {path}）: {e.read(300).decode(errors='replace')}") from None


def issue(client_id: str, key_file: str, repos: list[str]) -> dict:
    owners = {r.split("/")[0].lower() for r in repos}
    if len(owners) != 1:
        raise SystemExit("リポジトリは、1 つの組織のものだけを並べる")
    jwt = app_jwt(client_id, key_file, int(time.time()))
    installation = github("GET", f"/repos/{repos[0]}/installation", jwt)["id"]
    return github("POST", f"/app/installations/{installation}/access_tokens", jwt,
                  {"repositories": [r.split("/")[1] for r in repos], "permissions": {"contents": "write"}})


def write_auth(token: str, path: str = AUTH_MAP) -> None:
    """nginx の map の中身を、入れ替えで書く。読めるのは root と gitproxy だけ（ディレクトリの権限と所有者を引き継ぐ）。"""
    auth = "Basic " + base64.b64encode(f"x-access-token:{token}".encode()).decode()
    tmp = path + ".new"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o640)
    with os.fdopen(fd, "w") as f:
        f.write(f'default "";\n1 "{auth}";\n')
    os.chown(tmp, -1, os.stat(os.path.dirname(path)).st_gid)
    os.replace(tmp, path)


def param(name: str) -> str | None:
    r = subprocess.run(["aws", "ssm", "get-parameter", "--with-decryption", "--name", name, "--query", "Parameter.Value", "--output", "text"],
                       capture_output=True, text=True)
    if r.returncode == 0:
        return r.stdout
    if "ParameterNotFound" in r.stderr:
        return None
    raise SystemExit(f"{name} を読めない: {r.stderr.strip()}")


def renew(prefix: str, repos: list[str]) -> None:
    client_id, key = param(f"{prefix}/github-app/client-id"), param(f"{prefix}/github-app/private-key")
    if not client_id or not key:
        print("GitHub App の登録がまだない。公開リポジトリの読み取りだけで動く（scripts/github-app.sh で登録する）")
        return
    with tempfile.TemporaryDirectory(dir=KEY_DIR) as d:  # 権限は 700
        path = f"{d}/key.pem"
        with open(path, "w") as f:
            f.write(key)
        token = issue(client_id.strip(), path, repos)
    write_auth(token["token"])
    subprocess.run(["systemctl", "reload", "gekko-git"], check=True)
    print(f"トークンを取り直した。期限は {token['expires_at']}")


def check(client_id: str, key_file: str, repos: list[str]) -> None:
    token = issue(client_id, key_file, repos)
    github("DELETE", "/installation/token", token["token"])
    perms = token["permissions"]
    print("GitHub App を確かめた。権限:", ", ".join(f"{k}={v}" for k, v in sorted(perms.items())))
    print("届くリポジトリ:", ", ".join(r["full_name"] for r in token.get("repositories", [])))


def main(argv: list[str]) -> None:
    if len(argv) >= 3 and argv[0] == "renew":
        renew(argv[1], argv[2:])
    elif len(argv) >= 4 and argv[0] == "check":
        if not shutil.which("openssl"):
            raise SystemExit("openssl が要る")
        check(argv[1], argv[2], argv[3:])
    else:
        raise SystemExit(__doc__)


if __name__ == "__main__":
    main(sys.argv[1:])
