"""ScrcpyGate's authenticated companion, running in the ALAS WebUI process."""
import asyncio
import functools
import hmac
import json
import os
from pathlib import Path
import re
import shutil
import tempfile
import threading
import time
from urllib.parse import parse_qs

VERSION = "1.0.0"
PREFIX = "/api/gyre/"
BODY_LIMIT = 4 * 1024 * 1024


def install(path):
    """Wrap the active WebUI ASGI app, retaining its lifespan and its own WebSockets."""
    import uvicorn

    token = json.loads(Path(path).read_text(encoding="utf-8"))["api_token"]
    if not isinstance(token, str) or not token.strip() or not token.isascii():
        raise ValueError("Missing API token")
    load = uvicorn.Config.load
    if getattr(load, "_scrcpygate", False):
        return

    @functools.wraps(load)
    def attach(config):
        """Apply the companion after Uvicorn has resolved ALAS's application factory."""
        result = load(config)
        parent = Path(os.environ.get("ALAS_ROOT") or Path.cwd()).resolve()
        config.loaded_app = Companion(config.loaded_app, parent / "config", token)
        return result

    attach._scrcpygate = True
    uvicorn.Config.load = attach


class Conflict(Exception):
    """The native task or its configuration changed during the operation."""


def checked_name(name):
    """Accept a logical ALAS name, never a filesystem path or template."""
    if not isinstance(name, str) or not re.fullmatch(r"[\w -]{1,120}", name) or name != name.strip():
        raise ValueError("invalid_config")
    if name.lower().startswith("template"):
        raise ValueError("reserved_config")
    return name


def catalog(folder):
    """Resolve ordinary and submodule filenames, marking ambiguous matches unusable."""
    entries = {}
    for path in folder.glob("*.json"):
        if path.is_symlink() or not path.is_file():
            continue
        try:
            name = checked_name(path.stem.split(".", 1)[0])
        except ValueError:
            continue
        entries[name] = None if name in entries else path
    return entries


def save(path, data):
    """Back up the previous bytes and atomically publish complete JSON on the same filesystem."""
    if not isinstance(data, dict):
        raise ValueError("invalid_config")
    if path.is_symlink():
        raise Conflict
    if path.exists():
        backups = path.parent / ".scrcpygate-backups"
        backups.mkdir(mode=0o700, exist_ok=True)
        if backups.is_symlink():
            raise Conflict
        shutil.copy2(path, backups / f"{path.name}.{time.time_ns()}.bak")
    with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", encoding="utf-8", delete=False) as out:
        pending = Path(out.name)
        try:
            json.dump(data, out, ensure_ascii=False, allow_nan=False, indent=2)
            out.flush()
            os.fsync(out.fileno())
            out.close()
            if path.exists():
                shutil.copymode(path, pending)
            os.replace(pending, path)
        finally:
            out.close()
            if pending.exists():
                pending.unlink()


def manager_for(name):
    """Resolve ALAS's own singleton lazily, after the WebUI has started."""
    from module.webui.process_manager import ProcessManager

    return ProcessManager.get_manager(name)


def switch(manager, action):
    """Wait for the native process to stop before starting a replacement."""
    event = None
    if action != "stop":
        try:
            from module.webui.updater import updater
        except ImportError:
            updater = None
        event = getattr(updater, "event", None)
        if (event and event.is_set()) or getattr(updater, "state", None) in ("checking", "start", "wait", "run update", "reload"):
            raise Conflict
    if action in ("stop", "restart") and manager.alive:
        manager.stop()
        wait_state(manager, False)
    if action != "stop" and not manager.alive:
        try:
            from module.submodule.utils import list_mod_instance
        except ImportError:
            pass
        else:
            list_mod_instance()
        manager.start(None, ev=event)
        wait_state(manager, True)


def wait_state(manager, expected):
    """Bound native process transitions even if ALAS does not reach the target."""
    deadline = time.monotonic() + 3
    while bool(manager.alive) != expected:
        if time.monotonic() >= deadline:
            raise TimeoutError
        time.sleep(.05)


class Companion:
    def __init__(self, native, folder, token):
        """Keep credentials and operation locks local to this WebUI process."""
        self.native = native
        self.folder = folder
        self.token = token.encode("ascii")
        self.locks = {}
        self.registry = threading.Lock()

    def dispatch(self, method, op, query, payload):
        """Serialize changes to a configuration while letting other configurations run."""
        configs = catalog(self.folder)
        if method == "GET" and op in ("health", "configs"):
            names = sorted(k for k, path in configs.items() if path)
            return 200, dict(ok=True, overlay=True, version=VERSION, gyre_overlay_version=VERSION,
                             configs=names, default=next(iter(names), ""))
        if (method, op) not in {("GET", "config"), ("GET", "status"), ("PUT", "config"),
                                ("POST", "start"), ("POST", "stop"), ("POST", "restart")}:
            return 404, {"error": "unknown_operation"}
        name = checked_name(query.get("config", "alas"))
        if name not in configs:
            return 404, {"error": "unknown_configuration"}
        target = checked_name(query.get("target", name)) if method == "PUT" else name
        if configs[name] is None or (target in configs and configs[target] is None):
            raise Conflict
        with self.registry:
            lock = self.locks.setdefault(target.casefold(), threading.Lock())
        if not lock.acquire(False):
            raise Conflict
        try:
            if method == "PUT":
                if not isinstance(payload, dict):
                    raise ValueError
                if target in configs and manager_for(target).alive:
                    raise Conflict
                if target not in configs and any(k.casefold() == target.casefold() for k in configs):
                    raise Conflict
                dest = configs.get(target, self.folder / (target + configs[name].name[len(name):]))
                if target not in configs and dest.exists():
                    raise Conflict
                save(dest, payload.get("data"))
                return 200, dict(ok=True, config=target)
            if op == "config":
                return 200, dict(config=name, data=json.loads(configs[name].read_text(encoding="utf-8-sig")))
            manager = manager_for(name)
            if method == "POST":
                switch(manager, op)
            state = "running" if manager.alive else {3: "error", 4: "update"}.get(manager.state, "idle")
            task = next((getattr(manager, key, "") for key in ("task", "current_task", "running_task")
                         if isinstance(getattr(manager, key, None), str) and getattr(manager, key)), "")
            return 200, dict(ok=True, config=name, status=state, task=task if manager.alive else "")
        finally:
            lock.release()

    async def __call__(self, scope, receive, send):
        """Authenticate before body parsing, forwarding only non-management requests to ALAS."""
        path = scope.get("path", "")
        if not (path.startswith(PREFIX) or path == PREFIX.rstrip("/")):
            return await self.native(scope, receive, send)
        if scope["type"] != "http":
            await send({"type": "websocket.close", "code": 1008})
            return
        tokens = [v for k, v in scope["headers"] if k.lower() == b"x-alas-gyre-token"]
        if len(tokens) != 1 or not hmac.compare_digest(tokens[0], self.token):
            return await respond(send, 401, {"ok": False, "error": "unauthorized"})
        try:
            query = parse_qs(scope["query_string"].decode(), keep_blank_values=True, max_num_fields=8)
            if any(len(v) != 1 for v in query.values()):
                raise ValueError
            data = bytearray()
            if scope["method"] == "PUT":
                while True:
                    chunk = await receive()
                    if chunk["type"] == "http.disconnect":
                        return
                    data.extend(chunk.get("body", b""))
                    if len(data) > BODY_LIMIT:
                        return await respond(send, 413, {"error": "oversized"})
                    if not chunk.get("more_body"):
                        break
            args = (scope["method"], path[len(PREFIX):], {k: v[0] for k, v in query.items()},
                    json.loads(data) if data else None)
            code, result = await asyncio.get_running_loop().run_in_executor(None, self.dispatch, *args)
        except Conflict:
            code, result = 409, {"error": "config_busy"}
        except (ValueError, UnicodeError):
            code, result = 400, {"error": "invalid_request"}
        except TimeoutError:
            code, result = 504, {"error": "operation_timeout"}
        except Exception:
            code, result = 500, {"error": "alas_unavailable"}
        await respond(send, code, result)


async def respond(send, code, data):
    """Return private JSON without disclosing credentials or local exception details."""
    raw = json.dumps(data, ensure_ascii=False).encode("utf-8")
    await send({"type": "http.response.start", "status": code,
                "headers": [(b"content-type", b"application/json"), (b"cache-control", b"no-store")]})
    await send({"type": "http.response.body", "body": raw})
