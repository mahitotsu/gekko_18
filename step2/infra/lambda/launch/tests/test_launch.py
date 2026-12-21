"""起動の Lambda の、AWS を呼ばない部分の試験。boto3 は偽物に替えて読み込む。"""
import base64
import json
import os
import sys
import types
import unittest

sys.modules.setdefault("boto3", types.SimpleNamespace(client=lambda *_a, **_k: None))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
os.environ.setdefault("DOMAIN", "gekko18.example.com")
import index  # noqa: E402

ISS = "https://cognito-idp.ap-northeast-1.amazonaws.com/pool"


def token(claims: dict) -> str:
    enc = lambda d: base64.urlsafe_b64encode(json.dumps(d).encode()).decode().rstrip("=")  # noqa: E731
    return f"{enc({'alg': 'RS256'})}.{enc(claims)}.sig"


class UserOf(unittest.TestCase):
    def test_own_subdomain(self):
        self.assertEqual(index.user_of("dev-a.gekko18.example.com"), "dev-a")
        self.assertEqual(index.user_of("DEV-A.gekko18.example.com:443"), "dev-a")

    def test_rejects_other_hosts(self):
        for host in ["gekko18.example.com", "a.b.gekko18.example.com", "dev-a.gekko18.example.com.evil.com",
                     "dev_a.gekko18.example.com", "", None]:
            self.assertIsNone(index.user_of(host), host)


class SafeRd(unittest.TestCase):
    def test_paths(self):
        self.assertEqual(index.safe_rd("/?folder=/home/dev"), "/?folder=/home/dev")
        for bad in ["https://evil.com/", "//evil.com", "/\\evil.com", "/_launch/start", "", None]:
            self.assertEqual(index.safe_rd(bad), "/", bad)


class Cookie(unittest.TestCase):
    def test_round_trip(self):
        v = index.pack_cookie("st", "ver", "/x?y=1")
        self.assertEqual(index.unpack_cookie(v), ("st", "ver", "/x?y=1"))

    def test_broken(self):
        self.assertIsNone(index.unpack_cookie("a.b"))
        self.assertIsNone(index.unpack_cookie(None))

    def test_rd_is_sanitized(self):
        v = index.pack_cookie("st", "ver", "//evil.com")
        self.assertEqual(index.unpack_cookie(v)[2], "/")


class Claims(unittest.TestCase):
    good = {"token_use": "id", "aud": "client", "iss": ISS, "exp": 2000, "sub": "s-1"}

    def test_ok(self):
        c = index.claims_of(token(self.good))
        self.assertIsNone(index.check_claims(c, "client", ISS, now=1000))

    def test_each_problem(self):
        cases = {"token_use": "access", "aud": "other", "iss": ISS + "x", "exp": 999, "sub": ""}
        for k, v in cases.items():
            self.assertIsNotNone(index.check_claims({**self.good, k: v}, "client", ISS, now=1000), k)


class Pkce(unittest.TestCase):
    def test_challenge_is_s256(self):
        import hashlib
        verifier, challenge = index.pkce_pair()
        expect = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
        self.assertEqual(challenge, expect)


if __name__ == "__main__":
    unittest.main()
