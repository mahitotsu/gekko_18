"""proxy/git-token.py の単体テスト。GitHub と AWS は呼ばない。python3 -m unittest discover -s tests"""
import base64
import importlib.util
import json
import os
import pathlib
import subprocess
import tempfile
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location("git_token", pathlib.Path(__file__).parents[1] / "proxy/git-token.py")
G = importlib.util.module_from_spec(spec)
spec.loader.exec_module(G)


def unb64(s):
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


class GitToken(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.dir = d.name
        self.key = f"{d.name}/k.pem"
        subprocess.run(["openssl", "genrsa", "-out", self.key, "2048"], check=True, capture_output=True)

    def test_jwt_is_signed_and_short_lived(self):
        head, claims, sig = G.app_jwt("Iv1", self.key, 1000).split(".")
        self.assertEqual(json.loads(unb64(head))["alg"], "RS256")
        self.assertEqual(json.loads(unb64(claims)), {"iat": 940, "exp": 1300, "iss": "Iv1"})
        pathlib.Path(self.dir, "sig").write_bytes(unb64(sig))
        subprocess.run(["openssl", "rsa", "-in", self.key, "-pubout", "-out", f"{self.dir}/pub"], check=True, capture_output=True)
        subprocess.run(["openssl", "dgst", "-sha256", "-verify", f"{self.dir}/pub", "-signature", f"{self.dir}/sig"],
                       input=f"{head}.{claims}".encode(), check=True, capture_output=True)

    def test_token_is_limited_to_the_allowed_repositories(self):
        with mock.patch.object(G, "github", side_effect=[{"id": 7}, {"token": "t"}]) as gh:
            G.issue("Iv1", self.key, ["o/a", "o/b.c"])
        self.assertEqual(gh.call_args.args[1], "/app/installations/7/access_tokens")
        self.assertEqual(gh.call_args.args[3], {"repositories": ["a", "b.c"], "permissions": {"contents": "write"}})

    def test_repositories_of_two_owners_are_refused(self):
        with self.assertRaises(SystemExit):
            G.issue("Iv1", self.key, ["o/a", "p/b"])

    def test_token_file_is_not_world_readable(self):
        path = f"{self.dir}/auth"
        with mock.patch.object(G, "SQUID_AUTH", path):
            G.write_auth("tok")
        self.assertEqual(os.stat(path).st_mode & 0o777, 0o640)
        value = pathlib.Path(path).read_text()
        self.assertEqual(base64.b64decode(value), b"x-access-token:tok")

    def test_without_the_app_it_does_nothing(self):
        with mock.patch.object(G, "param", return_value=None), mock.patch.object(G, "write_auth") as w:
            G.renew("/g", ["o/a"])
        w.assert_not_called()

    def test_failure_keeps_the_old_token_and_fails(self):
        with mock.patch.object(G, "param", return_value="x"), mock.patch.object(G, "KEY_DIR", self.dir), mock.patch.object(G, "write_auth") as w, \
                mock.patch.object(G, "issue", side_effect=SystemExit("500")), self.assertRaises(SystemExit):
            G.renew("/g", ["o/a"])
        w.assert_not_called()


if __name__ == "__main__":
    unittest.main()
