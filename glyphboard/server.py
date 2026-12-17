"""HTTP API, static files and server-sent events. Loopback only.

SPDX-License-Identifier: GPL-2.0-or-later

One thread per connection; every thread, including the accept loop, sits in a blocking
system call while there is nothing to do. No engine lock is ever held during socket I/O.
"""

from __future__ import annotations

import json
import logging
import socket
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

from . import __version__
from .engine import Conflict, Engine, StorageError
from .state import NotFound, StateError

log = logging.getLogger(__name__)

HOST = "127.0.0.1"
DEFAULT_PORT = 7373
MAX_BODY = 256 * 1024
MAX_ANIM_BODY = 1024 * 1024
MAX_DRAIN = 2 * 1024 * 1024
MAX_SSE = 8
MAX_CONNECTIONS = 64
IDLE_TIMEOUT = 15.0        # idle keep-alive connections are closed once, after this long
SSE_WRITE_TIMEOUT = 10.0   # a client that does not read for this long is dropped

TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".webmanifest": "application/manifest+json",
    ".woff2": "font/woff2",
    ".txt": "text/plain; charset=utf-8",
}

SECURITY_HEADERS = (
    ("Content-Security-Policy",
     "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; "
     "object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"),
    ("X-Content-Type-Options", "nosniff"),
    ("X-Frame-Options", "DENY"),
    ("Referrer-Policy", "no-referrer"),
    ("Cross-Origin-Resource-Policy", "same-origin"),
)


class HttpError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


def _no_constant(name: str):
    raise ValueError(f"{name} is not JSON")


class _Listener:
    """One SSE client."""

    def __init__(self) -> None:
        self.dropped = False


class Server(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 32

    def __init__(self, engine: Engine, web_root: Path, port: int = DEFAULT_PORT):
        self.engine = engine
        self.web_root = web_root.resolve()
        self.layout = json.dumps(engine.schema.layout, ensure_ascii=False,
                                 separators=(",", ":")).encode()
        self._stopping = False
        self._slots = threading.BoundedSemaphore(MAX_CONNECTIONS)
        self._listeners: list[_Listener] = []
        self._listeners_lock = threading.Lock()
        super().__init__((HOST, port), Handler)
        port = self.server_address[1]
        self.allowed_hosts = frozenset((f"127.0.0.1:{port}", f"localhost:{port}"))

    def server_bind(self) -> None:
        # HTTPServer.server_bind would do a reverse DNS lookup.
        self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.socket.bind(self.server_address)
        self.server_address = self.socket.getsockname()
        self.server_name, self.server_port = self.server_address[:2]

    # -- accept loop: blocks in accept(), unlike socketserver's 0.5 s poll ----------------------

    def serve_forever(self, poll_interval=None) -> None:
        while not self._stopping:
            try:
                connection, address = self.socket.accept()
            except OSError as exc:
                if self._stopping:
                    break
                log.warning("accept failed: %s", exc)
                time.sleep(1)   # out of fds, for example; do not spin
                continue
            if not self._slots.acquire(blocking=False):
                log.warning("too many connections")
                self.shutdown_request(connection)
                continue
            try:
                self.process_request(connection, address)
            except Exception:  # noqa: BLE001 - could not start a thread
                self._slots.release()
                log.exception("cannot serve a connection")
                self.shutdown_request(connection)

    def process_request_thread(self, request, client_address) -> None:
        try:
            super().process_request_thread(request, client_address)
        finally:
            self._slots.release()

    def shutdown(self) -> None:
        """Make serve_forever return. Shutting a listening socket down wakes accept()."""
        self._stopping = True
        try:
            self.socket.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass

    def handle_error(self, request, client_address) -> None:
        log.debug("connection error", exc_info=True)

    # -- SSE bookkeeping ---------------------------------------------------------------------------

    def add_listener(self) -> _Listener:
        listener = _Listener()
        with self._listeners_lock:
            self._listeners.append(listener)
            excess = self._listeners[:-MAX_SSE]
            del self._listeners[:-MAX_SSE]
            for old in excess:
                old.dropped = True
        if excess:
            self.engine.wake_listeners()
        return listener

    def remove_listener(self, listener: _Listener) -> None:
        with self._listeners_lock:
            if listener in self._listeners:
                self._listeners.remove(listener)


class Handler(BaseHTTPRequestHandler):
    server: Server
    protocol_version = "HTTP/1.1"
    server_version = f"glyphboard/{__version__}"
    sys_version = ""
    timeout = IDLE_TIMEOUT
    disable_nagle_algorithm = True

    def do_GET(self) -> None:
        self._handle(self._get)

    def do_PATCH(self) -> None:
        self._handle(self._change)

    do_PUT = do_POST = do_DELETE = do_PATCH

    # -- plumbing ------------------------------------------------------------------------------------

    def _handle(self, action) -> None:
        self._body_left = 0
        try:
            try:
                self._check_origin()
                action()
            except HttpError as exc:
                self._error(exc.status, str(exc))
            except StateError as exc:
                self._error(400, str(exc))
            except NotFound as exc:
                self._error(404, str(exc))
            except Conflict as exc:
                self._error(409, str(exc))
            except StorageError as exc:
                self._error(500, str(exc))
        except (ConnectionError, TimeoutError):
            self.close_connection = True
        except Exception:  # noqa: BLE001
            log.exception("request failed: %s %s", self.command, self.path)
            self.close_connection = True
            try:
                self._error(500, "internal error, see the service log")
            except OSError:
                pass

    def _check_origin(self) -> None:
        """Runs before anything else, for every method and path."""
        length = self.headers.get_all("Content-Length") or ["0"]
        if self.headers.get("Transfer-Encoding") is not None:
            self.close_connection = True
            raise HttpError(411, "Content-Length is required")
        if len(length) != 1 or not (length[0].isascii() and length[0].isdigit()) \
                or len(length[0]) > 18:
            self.close_connection = True
            raise HttpError(400, "bad Content-Length")
        self._body_left = int(length[0])

        hosts = self.headers.get_all("Host") or []
        if len(hosts) != 1 or hosts[0].lower() not in self.server.allowed_hosts:
            raise HttpError(403, "unexpected Host header")
        origins = self.headers.get_all("Origin") or []
        if origins and origins != [f"http://{hosts[0].lower()}"]:
            raise HttpError(403, "cross-origin requests are not allowed")

    def _discard_body(self) -> None:
        """Consume an unread body so the client can read our answer; give up if large."""
        if self._body_left > MAX_DRAIN:
            self.close_connection = True
            return
        while self._body_left > 0:
            chunk = self.rfile.read(min(self._body_left, 65536))
            if not chunk:
                self.close_connection = True
                return
            self._body_left -= len(chunk)

    def _read_json(self, limit: int = MAX_BODY):
        if self._body_left > limit:
            raise HttpError(413, f"body is larger than {limit // 1024} KiB")
        wanted = self._body_left
        data = self.rfile.read(wanted)
        self._body_left -= len(data)
        if len(data) != wanted:
            raise ConnectionResetError("truncated body")
        try:
            return json.loads(data, parse_constant=_no_constant)
        except (ValueError, RecursionError):
            raise HttpError(400, "body is not valid JSON") from None

    def _send(self, status: int, content_type: str, body: bytes,
              cache: str = "no-store") -> None:
        self._discard_body()
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        if self.close_connection:
            self.send_header("Connection", "close")
        self._end(body)

    def _end(self, body: bytes = b"") -> None:
        for name, value in SECURITY_HEADERS:
            self.send_header(name, value)
        # Headers and body leave in a single write, hence a single packet and wakeup.
        self._headers_buffer.append(b"\r\n" + body)
        self.flush_headers()

    def _json(self, value, status: int = 200) -> None:
        self._send(status, "application/json",
                   json.dumps(value, separators=(",", ":")).encode())

    def _error(self, status: int, message: str) -> None:
        self._json({"error": message}, status)

    def send_error(self, code, message=None, explain=None) -> None:
        """Errors found by the base class (malformed request, unknown method)."""
        self.close_connection = True
        self._body_left = 0
        if not hasattr(self, "_headers_buffer"):
            self._headers_buffer = []
        self._error(int(code), message or HTTPStatus(code).phrase)

    def log_message(self, format, *args) -> None:  # noqa: A002
        log.debug("http: " + format, *args)

    # -- GET --------------------------------------------------------------------------------------------

    @staticmethod
    def _split(path: str) -> list[str]:
        # Split first, decode second: names may contain an encoded slash.
        try:
            return [unquote(part, errors="strict") for part in path.strip("/").split("/")]
        except UnicodeDecodeError:
            raise HttpError(400, "bad URL encoding") from None

    def _get(self) -> None:
        path = urlsplit(self.path).path
        if path == "/api/state":
            self._send(200, "application/json", self.server.engine.snapshot_json()[1])
        elif path == "/api/layout":
            self._send(200, "application/json", self.server.layout)
        elif path == "/api/events":
            self._events()
        elif path.startswith("/api/anim/"):
            name = self._split(path)[2:]
            if len(name) != 1:
                raise HttpError(404, "no such endpoint")
            self._send(200, "application/json", self.server.engine.read_animation(name[0]))
        elif path.startswith("/api/"):
            raise HttpError(404, "no such endpoint")
        else:
            self._static(path)

    def _static(self, path: str) -> None:
        relative = unquote(path).lstrip("/") or "index.html"
        parts = relative.split("/")
        if "\0" in relative or "\\" in relative or any(p.startswith(".") for p in parts):
            raise HttpError(404, "not found")
        root = self.server.web_root
        try:
            target = (root / relative).resolve()
            if not target.is_relative_to(root) or not target.is_file():
                raise HttpError(404, "not found")
            data = target.read_bytes()
        except (OSError, ValueError, RuntimeError):
            raise HttpError(404, "not found") from None
        self._send(200, TYPES.get(target.suffix.lower(), "application/octet-stream"),
                   data, cache="no-cache")

    def _events(self) -> None:
        self._discard_body()
        self.close_connection = True
        self.connection.settimeout(SSE_WRITE_TIMEOUT)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self._end()
        engine = self.server.engine
        listener = self.server.add_listener()
        try:
            while True:
                version, data = engine.snapshot_json()
                self.wfile.write(b"data: " + data + b"\n\n")
                # Closed clients are noticed by the next write; until then they cost a
                # sleeping thread, never a wakeup.
                if not engine.wait_change(version, lambda: listener.dropped):
                    break
            if listener.dropped:
                # Too many tabs. Tell EventSource to stay away, or the tabs would keep
                # evicting each other every few seconds.
                self.wfile.write(b"retry: 86400000\n\n")
        finally:
            self.server.remove_listener(listener)

    # -- changes -----------------------------------------------------------------------------------------

    def _change(self) -> None:
        if self.headers.get_content_type() != "application/json" \
                or "Content-Type" not in self.headers:
            raise HttpError(415, "Content-Type must be application/json")
        parts = self._split(urlsplit(self.path).path)
        engine = self.server.engine
        match self.command, parts:
            case "PATCH", ["api", "state"]:
                self._json(engine.patch(self._read_json()))
            case "PUT", ["api", "paint"]:
                self._json(engine.paint(self._read_json()))
            case "POST", ["api", "override"]:
                body = self._read_json()
                if not isinstance(body, dict) or not isinstance(body.get("on"), bool):
                    raise StateError('body must be {"on": true} or {"on": false}')
                self._json(engine.set_override(body["on"]))
            case "POST", ["api", "identify"]:
                body = self._read_json()
                if not isinstance(body, dict) or "led" not in body:
                    raise StateError('body must be {"led": "row,col"} or {"led": null}')
                engine.identify(body["led"])
                self._json({"led": body["led"]})
            case "PUT", ["api", "art", name]:
                self._json(engine.save_art(name, self._read_json()))
            case "DELETE", ["api", "art", name]:
                self._json(engine.delete_art(name))
            case "POST", ["api", "art", name, "load"]:
                self._json(engine.load_art(name))
            case "PUT", ["api", "anim", name]:
                self._json(engine.save_animation(name, self._read_json(MAX_ANIM_BODY)))
            case "DELETE", ["api", "anim", name]:
                self._json(engine.delete_animation(name))
            case "POST", ["api", "anim", name, "play"]:
                self._json(engine.play_animation(name))
            case _:
                raise HttpError(404, "no such endpoint")
