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


class Session(unittest.TestCase):
    KEY = b"k" * 32

    def test_round_trip(self):
        v = index.sign_session("dev-a", self.KEY, now=1000)
        self.assertEqual(index.verify_session(v, self.KEY, now=1001), "dev-a")

    def test_expired(self):
        v = index.sign_session("dev-a", self.KEY, now=1000)
        self.assertIsNone(index.verify_session(v, self.KEY, now=1000 + index.SESSION_SECONDS))

    def test_tampered_or_other_key(self):
        v = index.sign_session("dev-a", self.KEY, now=1000)
        body, sig = v.split(".")
        forged = base64.urlsafe_b64encode(json.dumps({"u": "dev-b", "exp": 9999999999}).encode()).decode().rstrip("=")
        self.assertIsNone(index.verify_session(f"{forged}.{sig}", self.KEY, now=1001))
        self.assertIsNone(index.verify_session(v, b"x" * 32, now=1001))
        for bad in ["", None, "a", "a.b.c"]:
            self.assertIsNone(index.verify_session(bad, self.KEY, now=1001), bad)


class SameOrigin(unittest.TestCase):
    def test_origin(self):
        host = "gekko18.example.com"
        self.assertTrue(index.same_origin({"origin": "https://gekko18.example.com"}, host))
        for bad in [{}, {"origin": "https://dev-a.gekko18.example.com"}, {"origin": "http://gekko18.example.com"},
                    {"origin": "null"}]:
            self.assertFalse(index.same_origin(bad, host), bad)
        self.assertFalse(index.same_origin({"origin": "https://"}, ""))


class Routing(unittest.TestCase):
    def test_landing_host_goes_to_landing(self):
        calls = []
        orig, index._landing = index._landing, lambda *a: calls.append(a) or {"statusCode": 200}
        old_host, index.LANDING_HOST = index.LANDING_HOST, "gekko18.example.com"
        try:
            index.handler({"rawPath": "/", "headers": {"x-gekko-host": "gekko18.example.com"}}, None)
            self.assertEqual(len(calls), 1)
            index.handler({"rawPath": "/_launch/", "headers": {"x-gekko-host": "dev-a.gekko18.example.com"}}, None)
            self.assertEqual(len(calls), 1)
        finally:
            index._landing, index.LANDING_HOST = orig, old_host
