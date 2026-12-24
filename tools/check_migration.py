"""Compatibility contracts for the Go migration, using only disposable data."""
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from threading import Thread
import unittest
from urllib.parse import parse_qsl, urlsplit

ROOT = Path(__file__).resolve().parents[1]
CONTRACT = ROOT / "tools" / "routes-v1.txt"


def routes():
    """Read actual mounted routes, including WebSockets and the page registry."""
    from app.application import create_app

    for outer in create_app().routes:
        for route in outer.original_router.routes if hasattr(outer, "original_router") else [outer]:
            if hasattr(route, "methods"):
                method = ",".join(sorted(route.methods))
            elif hasattr(route, "name") and route.path in ("/static", "/vendor", "/shared", "/css"):
                method = "MOUNT"
            else:
                method = "WS"
            yield f"{method} {route.path}"


def browser_proof(challenge):
    """Use the shipped browser solver to catch changes to the signed envelope."""
    script = """
global.self = globalThis;
require('./static/shared/pow-solver.js');
const challenge = JSON.parse(require('node:fs').readFileSync(0,'utf8'));
ScrcpyGatePow.solve(challenge).then(({solution}) =>
  process.stdout.write(btoa(JSON.stringify({challenge,solution}))));
"""
    return subprocess.check_output(["node", "-e", script], input=json.dumps(challenge), text=True, cwd=ROOT)


class NotificationSink(BaseHTTPRequestHandler):
    def do_POST(self):
        """Collect the real OnePush body and acknowledge it without sending messages."""
        parts = urlsplit(self.path)
        data = dict(parse_qsl(parts.query)) if self.command == "GET" else json.loads(
            self.rfile.read(int(self.headers["Content-Length"])))
        self.server.messages.append((parts.path, data))
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{"retcode":0,"status":"ok"}')

    do_GET = do_POST


def check_sender(send):
    """Exercise both providers against an explicitly allowed loopback endpoint."""
    with HTTPServer(("127.0.0.1", 0), NotificationSink) as server:
        server.messages = []
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            for provider in ("custom", "gocqhttp"):
                send({"url": f"http://127.0.0.1:{server.server_port}", "provider": provider,
                      "template": {"text": "{message}"}}, {"qq": "12345", "title": "Test", "message": "Hello"})
            assert server.messages[0] == ("/", {"text": "Hello"})
            assert server.messages[1][0] == "/send_msg"
            assert "Hello" in server.messages[1][1]["message"]
        finally:
            server.shutdown()
            thread.join()


def baseline():
    """Verify the original SQLite, Raw v2 and login boundaries in an isolated process."""
    from fastapi.testclient import TestClient
    from app import storage, login_guard, web_ui
    from app.application import create_app
    from app.services.push_service import _send
    from starlette.websockets import WebSocketDisconnect
    from app.mirror_runtime import pack_raw_v2_packet, RawV2Packet

    assert len(set(file for file, _ in web_ui.PAGE_ROUTES.values())) == 12
    assert len(web_ui.PAGE_ROUTES) == 13
    storage.init_db()
    with storage.db_connect() as db:
        assert db.execute("PRAGMA user_version").fetchone()[0] == 3
    client = TestClient(create_app(), base_url="http://localhost", client=("127.0.0.1", 9111), follow_redirects=False)
    assert client.get("/healthz").json() == {"ok": True}
    assert client.get("/admin").headers["location"] == "/login"
    assert client.get("/api/me").status_code == 401
    for path in ("/ws/events", "/ws/devices/demo/video", "/ws/devices/demo/control", "/alas/embed/proxy/ws"):
        try:
            with client.websocket_connect("ws://localhost" + path, headers={"Origin": "http://localhost"}):
                raise AssertionError(path)
        except WebSocketDisconnect as error:
            assert error.code == (1008 if path.startswith("/alas/") else 4401), (path, error.code)
    check_sender(_send)
    challenge = client.get("/api/auth/challenge?user=demo").json()["challenge"]
    assert challenge["provider"] == "builtin"
    proof = browser_proof(challenge)
    assert login_guard.verify_proof(proof, "127.0.0.1", "other")["reason"] == "challenge_binding_mismatch"
    assert login_guard.verify_proof(proof, "127.0.0.1", "demo")["ok"]
    assert login_guard.verify_proof(proof, "127.0.0.1", "demo")["reason"] == "challenge_reused"
    packet = RawV2Packet(1, 2, 3, 1280, 720, b"\x00\x00\x00\x01\x65", True, True, True)
    assert pack_raw_v2_packet(packet).hex() == "534756320107002000000001000000020000000000000003050002d0000000050000000165"


class MigrationContract(unittest.TestCase):
    @unittest.skipUnless(shutil.which("node"), "browser solver requires Node")
    def test_reference(self):
        """Use a clean interpreter so imports cannot point at operator data."""
        self.assertTrue(CONTRACT.is_file(), "missing route inventory")
        with tempfile.TemporaryDirectory() as root:
            env = dict(os.environ, WEB_SCRCPY_DATA_DIR=root, INITIAL_ADMIN_PASSWORD="test-only-screen-2026",
                       NOTIFICATION_ALLOWED_HOSTS="127.0.0.1", LOGIN_CAPTCHA_BITS_BASE="8", LOGIN_POW_PROVIDER="builtin")
            subprocess.run([sys.executable, "-m", "tools.check_migration"], env=env, cwd=ROOT, check=True)


if __name__ == "__main__":
    if sys.argv[1:] == ["routes"]:
        print("\n".join(routes()))
    else:
        assert set(CONTRACT.read_text().splitlines()).issubset(routes())
        baseline()
