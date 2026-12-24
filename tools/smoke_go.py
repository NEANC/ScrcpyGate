"""Check a fresh Go preview privately on loopback, with or without Docker."""

import argparse
import http.cookiejar
import io
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import tempfile
import time
from urllib.error import URLError
from urllib.request import HTTPCookieProcessor, ProxyHandler, Request, build_opener
import zipfile


def check(port, password):
    """Exercise the installed pages, authenticated dashboard and offline package."""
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
    assert b"pow-solver.js" in request("/login")
    auth = json.loads(request("/api/auth/login", {"username": "admin", "password": password()}))
    headers["X-CSRF-Token"] = auth["csrf_token"]
    if auth["user"]["must_change_password"]:
        new = secrets.token_urlsafe(24)
        request("/api/account/password", {"current_password": password(), "new_password": new,
                                          "confirm_password": new}, "PUT")
        headers["X-CSRF-Token"] = json.loads(request("/api/me"))["csrf_token"]
    assert headers["X-CSRF-Token"].encode() in request("/admin")
    assert json.loads(request("/api/admin/dashboard/snapshot"))["user"]["is_admin"]
    assert json.loads(request("/api/admin/login-guard"))["pow_provider"] == "builtin"
    assert "settings" in json.loads(request("/api/admin/settings"))
    assert "database" in json.loads(request("/api/admin/geo/status"))
    assert "entries" in json.loads(request("/api/admin/runtime-logs"))
    assert "snapshot" in json.loads(request("/api/admin/logs/storage"))
    bundle = request("/api/admin/alas/runtime-package", {})
    with zipfile.ZipFile(io.BytesIO(bundle)) as z:
        assert z.testzip() is None and any(name.endswith("sitecustomize.py") for name in z.namelist())
    request("/api/auth/logout", {})
    print("Go preview OK: health, login, admin, PoW, settings, GeoIP, logs, offline ALAS package, logout")


def main():
    """Always launch binaries against new disposable data and never use a production password."""
    parser = argparse.ArgumentParser()
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--binary", type=Path)
    source.add_argument("--container-port", type=int)
    args = parser.parse_args()
    if args.container_port:
        check(args.container_port, lambda: os.environ["PREVIEW_TEST_PASSWORD"])
        return
    exe = args.binary.resolve()
    with tempfile.TemporaryDirectory() as tmp, socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        sock.close()
        env = {k: os.environ[k] for k in ("PATH", "SYSTEMROOT", "TEMP", "TMP") if k in os.environ}
        env.update(WEB_SCRCPY_DATA_DIR=tmp, WEB_SCRCPY_INTERNAL_PORT=str(port), WEB_SCRCPY_INTERNAL_BIND="127.0.0.1")
        password_path = Path(tmp, "initial_admin_password.txt")
        proc = subprocess.Popen([str(exe), "serve"], env=env, cwd=exe.parent)
        try:
            check(port, lambda: password_path.read_text(encoding="utf-8").strip())
            assert not password_path.exists()
        finally:
            proc.terminate()
            proc.wait(timeout=20)


if __name__ == "__main__":
    main()
