"""Black-box integration of the extracted package with an ALAS-shaped ASGI host."""
import asyncio
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
import zipfile

import httpx
import websockets

ROOT = Path(__file__).resolve().parents[1]
BUNDLE = ROOT / "server/internal/alas/bundle"
GUI = """
import uvicorn
import sys
from fastapi import FastAPI, WebSocket
app = FastAPI()

@app.get("/")
def panel():
    '''Original panel remains reachable.'''
    return {"native": True}

@app.websocket("/ws")
async def native(socket: WebSocket):
    '''Echo native panel traffic.'''
    await socket.accept()
    await socket.send_text(await socket.receive_text())
    await socket.close()

uvicorn.run(app, host="127.0.0.1", port=int(sys.argv[sys.argv.index("--port")+1]))
"""
MANAGER = """
class ProcessManager:
    instances = {}
    alive = False
    state = 2
    task = "Exercise"

    @classmethod
    def get_manager(cls, name):
        '''Share the task object like the real host.'''
        return cls.instances.setdefault(name, cls())

    def start(self, _, ev=None):
        '''Mark an active task.'''
        self.alive, self.state = True, 1

    def stop(self):
        '''Mark an idle task.'''
        self.alive, self.state = False, 2
"""


class CompanionTests(unittest.TestCase):
    def test_extracted_host(self):
        """Start an isolated native app and verify management, conflicts, rollback data and WS."""
        import socket
        self.assertTrue((BUNDLE / "launcher.py").is_file(), "missing companion launcher")
        folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        root, package = folder / "alas", folder / "package"
        if os.getenv("SG_BUNDLE_ZIP"):
            with zipfile.ZipFile(os.environ["SG_BUNDLE_ZIP"]) as archive:
                archive.extractall(package)
        else:
            for file in BUNDLE.rglob("*"):
                if file.is_file() and "__pycache__" not in file.parts:
                    dest = package / file.relative_to(BUNDLE)
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    dest.write_bytes(file.read_bytes())
        (root / "module/webui").mkdir(parents=True)
        (root / "module/webui/process_manager.py").write_text(MANAGER, encoding="utf8")
        (root / "module/webui/app.py").touch()
        (root / "alas.py").touch()
        (root / "gui.py").write_text(GUI, encoding="utf8")
        (root / "config").mkdir()
        config = root / "config/demo.json"
        config.write_text('{"old":true}', encoding="utf8")
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        command = [sys.executable, str(package / "launcher.py")]
        subprocess.run([*command, "init", str(root), "--port", str(port)], check=True, capture_output=True)
        token = json.loads((package / "config.json").read_text())["api_token"]
        self.assertGreaterEqual(len(token), 32)
        proc = subprocess.Popen([*command, "start"], cwd=folder, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        try:
            base = f"http://127.0.0.1:{port}"
            with httpx.Client(base_url=base, timeout=4, trust_env=False) as client:
                for _ in range(150):
                    if proc.poll() is not None:
                        self.fail(proc.stderr.read().decode(errors="replace"))
                    try:
                        response = client.get("/")
                        break
                    except httpx.ConnectError:
                        time.sleep(.05)
                else:
                    self.fail("native panel not started")
                self.assertEqual(response.json(), {"native": True})
                self.assertEqual(client.get("/api/gyre/health").status_code, 401)
                from app import alas, runtime_setup
                self.assertEqual(runtime_setup.probe(base), "auth")
                result, done = alas._probe_connection_candidate(base, token, True)
                self.assertTrue(done)
                self.assertEqual(result["runtime_version"], "1.0.0")
                self.assertNotIn(token, json.dumps(result))
                client.headers["X-Alas-Gyre-Token"] = token
                self.assertTrue(client.get("/api/gyre/health").json()["overlay"])
                self.assertEqual(client.get("/api/gyre/configs").json()["configs"], ["demo"])
                self.assertEqual(client.get("/api/gyre/config?config=demo").json()["data"], {"old": True})
                self.assertTrue(client.post("/api/gyre/start?config=demo").json()["ok"])
                self.assertEqual(client.get("/api/gyre/status?config=demo").json()["task"], "Exercise")
                self.assertTrue(client.post("/api/gyre/restart?config=demo").json()["ok"])
                url = "/api/gyre/config?config=demo&target=demo"
                self.assertEqual(client.put(url, json={"data": {"x": 1}}).status_code, 409)
                self.assertTrue(client.post("/api/gyre/stop?config=demo").json()["ok"])
                self.assertEqual(client.put(url, json={"data": {"x": 1}}).status_code, 200)
                self.assertEqual(json.loads(config.read_text()), {"x": 1})
                self.assertTrue(any(json.loads(f.read_text()) == {"old": True} for f in root.rglob("*.bak")))
                self.assertEqual(client.get("/api/gyre/config?config=../test").status_code, 400)
                asyncio.run(self.native(port))
        finally:
            proc.terminate()
            proc.wait(timeout=10)
            proc.stderr.close()

    async def native(self, port):
        """Ensure native WebSocket frames are untouched."""
        async with websockets.connect(f"ws://127.0.0.1:{port}/ws") as ws:
            await ws.send("native")
            self.assertEqual(await ws.recv(), "native")
