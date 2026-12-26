"""トークンプロキシの試験（Codex の要求と応答の書き換え、proxy への接続、サインインの戻り先）。python3 -m unittest discover -s tests"""
import importlib.util
import json
import os
import pathlib
import socket
import sys
import tempfile
import threading
import unittest
from unittest import mock

sys.dont_write_bytecode = True  # vm/ は S3 に配るので、__pycache__ を作らない
with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
    f.write("{}")
os.environ["TOKENPROXY_CONFIG"] = f.name
spec = importlib.util.spec_from_file_location("tokenproxy", pathlib.Path(__file__).parents[1] / "vm" / "tokenproxy.py")
tp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tp)
os.unlink(f.name)

REQUEST = {
    "model": "openai.gpt-oss-120b",
    "tools": [
        {"type": "function", "name": "exec_command"},
        {"type": "namespace", "name": "mcp__gekko", "tools": [{"type": "function", "name": "github___get_me"}]},
    ],
    "input": [
        {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hi"}]},
        {"type": "message", "role": "assistant", "id": "m1", "content": [{"type": "output_text", "text": "a"}, {"type": "output_text", "text": "b"}]},
        {"type": "function_call", "namespace": "mcp__gekko", "name": "github___get_me", "call_id": "c1", "arguments": "{}"},
        {"type": "function_call_output", "call_id": "c1", "output": [{"type": "input_text", "text": "me"}]},
    ],
}


class AdaptResponses(unittest.TestCase):
    def setUp(self):
        body, self.names = tp._adapt_responses(json.dumps(REQUEST).encode())
        self.req = json.loads(body)

    def test_namespace_tools_become_functions(self):
        self.assertEqual([(t["type"], t["name"]) for t in self.req["tools"]],
                         [("function", "exec_command"), ("function", "mcp__gekko__github___get_me")])

    def test_history_is_flattened(self):
        user, assistant, call, output = self.req["input"]
        self.assertEqual(user, REQUEST["input"][0])
        self.assertEqual(assistant, {"type": "message", "role": "assistant", "content": "ab"})
        self.assertEqual((call["name"], "namespace" in call), ("mcp__gekko__github___get_me", False))
        self.assertEqual(output["output"], "me")

    def test_calls_are_restored(self):
        item = {"type": "function_call", "name": "mcp__gekko__github___get_me"}
        for event in ({"item": item}, {"response": {"output": [item]}}):
            line = tp._restore_calls(b"data: " + json.dumps(event).encode() + b"\n", self.names)
            got = json.loads(line[5:])
            got = got.get("item") or got["response"]["output"][0]
            self.assertEqual((got["namespace"], got["name"]), ("mcp__gekko", "github___get_me"))

    def test_other_lines_and_bodies_pass_through(self):
        for line in (b"event: response.created\n", b"\n", b"data: [DONE]\n", b'data: {"item": {"type": "function_call", "name": "exec_command"}}\n'):
            self.assertEqual(tp._restore_calls(line, self.names).split(), json.dumps(json.loads(line[5:])).encode().join([b"data: ", b""]).split() if b"exec" in line else line.split())
        self.assertEqual(tp._adapt_responses(b"not json"), (b"not json", {}))


class Connect(unittest.TestCase):
    def test_gateway_is_reached_through_the_proxy(self):
        """HTTPS_PROXY があれば、Gateway への通り道を proxy に頼む。"""
        got = []
        with socket.create_server(("127.0.0.1", 0)) as srv:
            def serve():
                c, _ = srv.accept()
                with c:
                    got.append(c.recv(4096).split(b"\r\n")[0])
                    c.sendall(b"HTTP/1.1 403 Forbidden\r\n\r\n")
            t = threading.Thread(target=serve)
            t.start()
            env = {"https_proxy": f"http://127.0.0.1:{srv.getsockname()[1]}", "no_proxy": "localhost,.s3.example.com"}
            with mock.patch.dict(os.environ, env, clear=True):
                with self.assertRaises(OSError):  # 断られたら、502 になる例外
                    tp._connect("gw.example.com", 443).request("GET", "/")
                self.assertEqual(tp._connect("a.s3.example.com", 443).host, "a.s3.example.com")
            t.join(5)
        self.assertRegex(got[0], rb"^CONNECT gw\.example\.com:443 HTTP/1\.[01]$")

    def test_without_a_proxy_it_connects_directly(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertEqual(tp._connect("gw.example.com", 443).host, "gw.example.com")


class SafePath(unittest.TestCase):
    """サインインの後の戻り先。別のサイトへ飛ばす形と、ヘッダーを足す形を断る。"""

    def test_paths_in_this_vm_are_kept(self):
        for rd in ("/", "/?folder=/home/dev/work"):
            self.assertEqual(tp._safe_path(rd), rd)

    def test_other_sites_and_control_characters_go_to_the_top(self):
        for rd in ("https://example.com/", "//example.com/", "/\\example.com/", "/\t/example.com/", "/x\r\nX-Injected: yes", ""):
            self.assertEqual(tp._safe_path(rd), "/", repr(rd))


if __name__ == "__main__":
    unittest.main()
