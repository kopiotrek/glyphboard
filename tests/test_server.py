import http.client
import json
import socket
import tempfile
import threading
import unittest
from pathlib import Path

from glyphboard import server as server_module
from glyphboard.engine import Engine
from glyphboard.server import MAX_SSE, Server
from glyphboard.state import Schema, Store, load_layout

from test_anim import BLUE, RED, animation

EFFECTS = {"wave": {"color": False, "direction": True, "speed": True}}
JSON = {"Content-Type": "application/json"}


class Device:
    def __getattr__(self, _name):
        return lambda *args, **kwargs: None


class ServerTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.web = root / "web"
        self.web.mkdir()
        (self.web / "index.html").write_text("<h1>hi</h1>")
        (self.web / "app.js").write_text("1")
        (self.web / ".hidden").write_text("secret")
        (root / "secret.txt").write_text("secret")
        (self.web / "link.txt").symlink_to(root / "secret.txt")
        schema = Schema(load_layout(), EFFECTS)
        self.engine = Engine(schema, Store(schema, root / "state.json"), Device, Device,
                             save_delay=0.05, close_delay=0.05)
        self.server = Server(self.engine, self.web, 0)
        self.port = self.server.server_port
        self.engine.start()
        self.thread = threading.Thread(target=self.server.serve_forever)
        self.thread.start()
        self.addCleanup(self.stop)

    def stop(self):
        self.server.shutdown()
        self.engine.stop()
        self.thread.join(3)
        self.assertFalse(self.thread.is_alive())
        self.server.server_close()

    def request(self, method, path, body=None, headers=None, raw=False):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        self.addCleanup(connection.close)
        if headers is None:
            headers = JSON if method != "GET" else {}
        data = body if raw or body is None else json.dumps(body)
        connection.request(method, path, data, headers)
        response = connection.getresponse()
        payload = response.read()
        self.headers = response.headers
        if response.getheader("Content-Type") == "application/json":
            payload = json.loads(payload)
        return response.status, payload

    def events(self):
        sock = socket.create_connection(("127.0.0.1", self.port), timeout=5)
        self.addCleanup(sock.close)
        sock.sendall(f"GET /api/events HTTP/1.1\r\nHost: localhost:{self.port}\r\n\r\n".encode())
        stream = sock.makefile("rb")
        self.addCleanup(stream.close)
        while stream.readline() != b"\r\n":
            pass
        return sock, stream

    def next_event(self, stream):
        line = stream.readline()
        self.assertTrue(line.startswith(b"data: "), line)
        self.assertEqual(stream.readline(), b"\n")
        return json.loads(line[6:])

    def test_static(self):
        status, body = self.request("GET", "/")
        self.assertEqual((status, body), (200, b"<h1>hi</h1>"))
        self.assertIn("frame-ancestors 'none'", self.headers["Content-Security-Policy"])
        self.assertEqual(self.request("GET", "/app.js?v=1")[0], 200)
        self.assertEqual(self.headers["Content-Type"], "text/javascript; charset=utf-8")
        for path in ("/../secret.txt", "/%2e%2e/secret.txt", "/..%2fsecret.txt", "/link.txt",
                     "//etc/passwd", "/.hidden", "/a%00b", "/nope", "/" + "x" * 5000):
            with self.subTest(path=path[:30]):
                self.assertEqual(self.request("GET", path)[0], 404)

    def test_get(self):
        status, body = self.request("GET", "/api/state")
        self.assertEqual(status, 200)
        self.assertEqual(set(body), {"state", "power", "hw", "effects", "animations", "anim"})
        self.assertEqual(body["effects"], EFFECTS)
        self.assertEqual(self.request("GET", "/api/layout")[1], load_layout())
        self.assertEqual(self.request("GET", "/api/nope")[0], 404)

    def test_changes(self):
        status, body = self.request("PATCH", "/api/state", {"colors": {"esc": "#ABCDEF"}})
        self.assertEqual((status, body["state"]["colors"]), (200, {"esc": "#abcdef"}))
        status, body = self.request("PUT", "/api/paint", {"colors": {}, "glyphs": {"f1": "@"}})
        self.assertEqual((status, body["state"]["colors"]), (200, {}))
        self.assertEqual(self.request("POST", "/api/override", {"on": True})[0], 200)
        self.assertEqual(self.request("POST", "/api/identify", {"led": "1,2"})[0], 200)
        self.assertEqual(self.request("POST", "/api/identify", {"led": None})[0], 200)
        for path, bad in (("/api/identify", {"led": "9,9"}), ("/api/identify", {}),
                          ("/api/identify", {"led": 3}), ("/api/override", {"on": 1}),
                          ("/api/override", [])):
            with self.subTest(path=path, bad=bad):
                self.assertEqual(self.request("POST", path, bad)[0], 400)

    def test_identify_asleep_conflicts(self):
        self.engine.set_power(True, "power-saver")
        status, body = self.request("POST", "/api/identify", {"led": "1,2"})
        self.assertEqual(status, 409)
        self.assertIn("error", body)

    def test_art(self):
        art = {"colors": {"esc": "#010203"}, "glyphs": {}}
        path = "/api/art/r%C3%A4v%2Fa"
        status, body = self.request("PUT", path, art)
        self.assertEqual((status, body["state"]["art"]), (200, {"räv/a": art}))
        self.assertEqual(self.request("POST", path + "/load", {})[1]["state"]["colors"],
                         art["colors"])
        self.assertEqual(self.request("DELETE", path)[0], 200)
        self.assertEqual(self.request("DELETE", path)[0], 404)
        self.assertEqual(self.request("POST", path + "/load")[0], 404)
        self.assertEqual(self.request("PUT", "/api/art/" + "x" * 61, art)[0], 400)
        self.assertEqual(self.request("PUT", "/api/art/%FF", art)[0], 400)

    def test_animations(self):
        body = animation([[RED, BLUE], [BLUE, RED]], fps=7, recipe={"t": "å"})
        path = "/api/anim/r%C3%A4v%2Fa"
        status, answer = self.request("PUT", path, body)
        self.assertEqual(status, 200)
        meta = answer["animations"]["räv/a"]
        self.assertEqual((meta["frames"], meta["fps"]), (2, 7))
        self.assertEqual(answer["state"]["mode"], "paint")
        self.assertEqual(self.request("GET", path), (200, body))
        status, answer = self.request("POST", path + "/play")
        self.assertEqual((status, answer["state"]["animation"]), (200, {"name": "räv/a", "fps": 7}))
        self.assertEqual(answer["anim"], {"playing": True, "paused": None, "fps": 7})
        status, answer = self.request("DELETE", path)
        self.assertEqual((status, answer["animations"], answer["state"]["mode"]), (200, {}, "paint"))
        for method, where in (("GET", path), ("DELETE", path), ("POST", path + "/play"),
                              ("GET", "/api/anim/"), ("GET", "/api/anim/a/b"),
                              ("POST", path), ("PUT", path + "/x")):
            with self.subTest(method=method, where=where):
                self.assertEqual(self.request(method, where)[0], 404)
        self.assertEqual(self.request("GET", "/api/anim/%FF")[0], 400)
        self.assertEqual(self.request("PUT", "/api/anim/" + "x" * 61, body)[0], 400)
        self.assertEqual(self.request("PUT", "/api/anim/x", {**body, "fps": 99})[0], 400)
        self.assertEqual(self.request("PUT", "/api/anim/x", body, {})[0], 415)
        self.assertEqual(self.request("PUT", "/api/anim/x", body,
                                      {**JSON, "Origin": "http://evil.example"})[0], 403)

    def test_animation_body_limit(self):
        big = json.dumps(animation([[RED, BLUE]])).encode()
        self.assertEqual(self.request("PUT", "/api/anim/x", big.ljust(1 << 20), raw=True)[0], 200)
        self.assertEqual(
            self.request("PUT", "/api/anim/x", big.ljust((1 << 20) + 1), raw=True)[0], 413)
        self.assertEqual(self.request("PUT", "/api/art/x", b"{}".ljust(300000), raw=True)[0], 413)
        self.assertEqual(self.request("PATCH", "/api/state", b'{"brightness":NaN}', raw=True)[0],
                         400)

    def test_security(self):
        good = f"127.0.0.1:{self.port}"
        cases = [
            ("GET", {"Host": "evil.example"}, 403),
            ("GET", {"Host": "127.0.0.1"}, 403),
            ("GET", {"Host": f"localhost:{self.port}"}, 200),
            ("GET", {"Origin": "http://evil.example"}, 403),
            ("PATCH", {**JSON, "Host": "evil.example"}, 403),
            ("PATCH", {**JSON, "Origin": "http://evil.example"}, 403),
            ("PATCH", {**JSON, "Origin": "null"}, 403),
            ("PATCH", {**JSON, "Origin": f"http://localhost:{self.port}"}, 403),
            ("PATCH", {**JSON, "Origin": f"https://{good}"}, 403),
            ("PATCH", {**JSON, "Origin": f"http://{good}"}, 200),
            ("PATCH", {"Content-Type": "text/plain"}, 415),
            ("PATCH", {"Content-Type": "application/json; charset=utf-8"}, 200),
            ("PATCH", {}, 415),
        ]
        for method, headers, expected in cases:
            with self.subTest(method=method, headers=headers):
                body = {} if method != "GET" else None
                status, answer = self.request(method, "/api/state", body, headers)
                self.assertEqual(status, expected)
                self.assertEqual("error" in answer, expected != 200)
        self.assertEqual(self.request("PATCH", "/api/state", b"{", raw=True)[0], 400)
        self.assertEqual(self.request("PATCH", "/api/state", b"[" * 200000, raw=True)[0], 400)
        self.assertEqual(self.request("PATCH", "/api/state", b" " * 262145, raw=True)[0], 413)
        self.assertEqual(self.request("BREW", "/api/state", {})[0], 501)

    def test_keep_alive_survives_errors(self):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        self.addCleanup(connection.close)
        for body, expected in (("{}", 200), ('{"x":1}', 400), ("{}", 200)):
            connection.request("PATCH", "/api/state", body, JSON)
            response = connection.getresponse()
            response.read()
            self.assertEqual(response.status, expected)
        connection.request("PATCH", "/api/state", "{}", {"Content-Type": "text/plain"})
        response = connection.getresponse()
        response.read()
        self.assertEqual(response.status, 415)
        connection.request("GET", "/api/state")
        self.assertEqual(connection.getresponse().status, 200)

    def test_bad_lengths(self):
        for header in ("Content-Length: -1", "Content-Length: x",
                       "Content-Length: 2\r\nContent-Length: 3",
                       "Transfer-Encoding: chunked"):
            with self.subTest(header=header):
                with socket.create_connection(("127.0.0.1", self.port), timeout=5) as sock:
                    sock.sendall(f"PATCH /api/state HTTP/1.1\r\nHost: localhost:{self.port}\r\n"
                                 f"Content-Type: application/json\r\n{header}\r\n\r\n".encode())
                    self.assertIn(sock.recv(100).split()[1], (b"400", b"411"))

    def test_events(self):
        _sock, stream = self.events()
        self.assertEqual(self.next_event(stream)["state"]["brightness"], 30)
        self.request("PATCH", "/api/state", {"brightness": 12})
        self.assertEqual(self.next_event(stream)["state"]["brightness"], 12)
        self.engine.set_power(True, "balanced")
        self.assertTrue(self.next_event(stream)["power"]["on_battery"])

    def test_oldest_event_client_is_dropped(self):
        clients = [self.events() for _ in range(MAX_SSE + 1)]
        for _sock, stream in clients:
            self.next_event(stream)
        self.assertEqual(clients[0][1].read(), b"retry: 86400000\n\n")
        self.request("PATCH", "/api/state", {"brightness": 12})
        for _sock, stream in clients[1:]:
            self.assertEqual(self.next_event(stream)["state"]["brightness"], 12)

    def test_closed_event_client_is_forgotten(self):
        sock, stream = self.events()
        self.next_event(stream)
        stream.close()
        sock.close()
        for brightness in range(1, 20):
            self.request("PATCH", "/api/state", {"brightness": brightness})
            if not self.server._listeners:
                return
        self.fail("listener still registered")

    def test_stalled_event_client_blocks_nobody(self):
        self.addCleanup(setattr, server_module, "SSE_WRITE_TIMEOUT",
                        server_module.SSE_WRITE_TIMEOUT)
        server_module.SSE_WRITE_TIMEOUT = 0.3
        sock = socket.socket()
        self.addCleanup(sock.close)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 2048)
        sock.connect(("127.0.0.1", self.port))
        sock.sendall(f"GET /api/events HTTP/1.1\r\nHost: localhost:{self.port}\r\n\r\n".encode())
        big = {"colors": {key: "#123456" for key in self.engine.schema.key_ids}}
        for i in range(60):
            self.assertEqual(self.request("PUT", f"/api/art/{i}", big)[0], 200)
        for _ in range(50):
            if not self.server._listeners:
                return
            threading.Event().wait(0.05)
        self.fail("stalled client was not dropped")


if __name__ == "__main__":
    unittest.main()
