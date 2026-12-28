"""Check a fresh Go preview privately on loopback, with or without Docker."""

import argparse
from contextlib import contextmanager
import http.cookiejar
import json
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess
import tempfile
import time
from urllib.error import URLError
from urllib.request import HTTPCookieProcessor, ProxyHandler, Request, build_opener


def check(port):
    """Exercise the installed pages, authenticated dashboard and configuration assignments."""
    base = f"http://127.0.0.1:{port}"
    client = build_opener(ProxyHandler({}), HTTPCookieProcessor(http.cookiejar.CookieJar()))
    headers = {"Origin": base, "Content-Type": "application/json"}

    def request(path, data=None, method=None):
        """Use the private cookie jar and a bounded HTTP timeout for every step."""
        body = None if data is None else json.dumps(data).encode()
        with client.open(Request(base + path, body, headers, method=method), timeout=4) as response:
            assert response.status == 200 and response.url == base + path
            return response.read()

    for _ in range(50):
        try:
            assert json.loads(request("/healthz"))["ok"]
            break
        except (URLError, ConnectionError):
            time.sleep(0.2)
    else:
        raise RuntimeError("Go preview did not start")
    page = request("/login")
    assert b"window.ScrcpyGateConfig" in page and b'id="app"' in page
    assets = re.findall(rb'(?:href|src)="(/static/assets/[^"]+)"', page)
    assert len(assets) >= 2
    for asset in assets:
        assert request(asset.decode("ascii"))
    assert json.loads(request("/api/auth/challenge?status=1"))["setup_required"]
    password = secrets.token_urlsafe(24)
    auth = json.loads(request("/api/auth/login", {"username": "admin", "password": password,
                                                "confirm_password": password}))
    assert not auth["user"]["must_change_password"]
    assert not json.loads(request("/api/auth/challenge?status=1"))["setup_required"]
    headers["X-CSRF-Token"] = auth["csrf_token"]
    assert headers["X-CSRF-Token"].encode() in request("/admin")
    assert json.loads(request("/api/admin/dashboard/snapshot"))["user"]["is_admin"]
    assert json.loads(request("/api/admin/login-guard"))["pow_provider"] == "builtin"
    assert "settings" in json.loads(request("/api/admin/settings"))
    records = json.loads(request("/api/admin/access/records"))
    assert records["enabled"] is False and records["items"] == []
    assert "stats" not in records and "hints" not in records
    assert "entries" in json.loads(request("/api/admin/runtime-logs"))
    assert "snapshot" in json.loads(request("/api/admin/logs/storage"))
    assert "bindings" in json.loads(request("/api/admin/alas/permissions"))
    request("/api/auth/logout", {})
    print("Go preview OK: health, login, admin, PoW, settings, logs, ALAS permissions, logout")


@contextmanager
def preview(exe):
    """Share a disposable loopback-only gateway between HTTP and browser smoke tests."""
    exe = exe.resolve()
    with tempfile.TemporaryDirectory() as tmp, socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        sock.close()
        env = {k: os.environ[k] for k in ("PATH", "SYSTEMROOT", "TEMP", "TMP") if k in os.environ}
        env.update(WEB_SCRCPY_DATA_DIR=tmp, WEB_SCRCPY_INTERNAL_PORT=str(port), WEB_SCRCPY_INTERNAL_BIND="127.0.0.1",
                   SCRCPYGATE_ROOT=str(Path(__file__).resolve().parents[1]))
        password_path = Path(tmp, "initial_admin_password.txt")
        proc = subprocess.Popen([str(exe), "serve"], env=env, cwd=exe.parent)
        try:
            yield port
            assert not password_path.exists()
        finally:
            proc.terminate()
            proc.wait(timeout=20)


def main():
    """Test a built gateway binary or a caller-provided container port."""
    parser = argparse.ArgumentParser()
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--binary", type=Path)
    source.add_argument("--container-port", type=int)
    args = parser.parse_args()
    if args.container_port:
        check(args.container_port)
        return
    with preview(args.binary) as port:
        check(port)


if __name__ == "__main__":
    main()
